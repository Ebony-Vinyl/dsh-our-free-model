import './lib/isolated-channel-home.mjs'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { createRequire } from 'node:module'
// This suite exercises the legacy llm_utils_chat route; the agent-v3 task
// transport defaults to off and is covered by trae-agent-v3-test.mjs.
process.env.DSH_TRAE_AGENT_V3 = '0'
process.env.DSH_TRAE_AGENT_V5 = '0'
const require = createRequire(import.meta.url)
async function load(channel, kind = 'adapter') {
  const result = await build({ entryPoints: [`vendor/channel-pack/src/${channel}-${kind}.ts`], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external', plugins: [{ name: 'test-host', setup(b) {
    b.onResolve({ filter: /^@deepseek-ai\/(cordis|dsh-credentials|dsh-llm)$/ }, x => ({ path: x.path, namespace: 'host' }))
    b.onLoad({ filter: /.*/, namespace: 'host' }, x => ({ loader: 'js', contents: x.path.endsWith('cordis') ? 'export class Service { constructor(ctx) { this.ctx = ctx } }' : x.path.endsWith('dsh-credentials') ? 'export const credentialRef = x => x' : 'export class LlmAdapter {}\nexport class LlmError extends Error { constructor(message, code) { super(message); this.code = code } }\nexport const EMPTY_RESPONSE_CODE = "EMPTY_RESPONSE"; export const ToolCallId = x => x; export const ReasoningEffortId = x => x;' }))
  } }] })
  const module = { exports: {} }
  new Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, require)
  return module.exports[`${channel === 'cline' ? 'Cline' : 'Trae'}${kind === 'auth' ? 'Auth' : 'Adapter'}`]
}
async function loadNetwork() {
  const result = await build({ entryPoints: ['vendor/channel-pack/src/channel-fetch.ts'], bundle: true, platform: 'node', format: 'cjs', write: false, packages: 'external' })
  const module = { exports: {} }
  new Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, require)
  return module.exports.createChannelFetch
}
const req = { model: 'fixture', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] }
for (const channel of (process.env.FIXTURE_CHANNEL ? [process.env.FIXTURE_CHANNEL] : ['cline', 'trae'])) {
  const Adapter = await load(channel)
  const cred = channel === 'cline' ? { access_token: 'workos:account-a', expire_time: Date.now() + 7200000 } : { access_token: 'account-a', uid: 'a', device_id: 'device', machine_id: 'machine' }
  let calls = 0, refreshAccount
  const pool = { findAccountIdByCredential: async (_provider, token) => token === cred.access_token ? 'account-a' : '', getAvailableAccount: async () => null }
  const adapter = new Adapter({ credentialRef: 'FIXTURE', accountPool: pool, currentAccountId: () => 'account-a', resolveCredential: async () => cred,
    refresh: async id => { refreshAccount = id }, fetchImpl: async () => ++calls === 1 ? new Response('unauthorized', { status: 401 }) : new Response(channel === 'cline' ? 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":null}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n' : 'event: output\ndata: {"response":"ok"}\n\nevent: done\ndata: {"finish_reason":"stop"}\n\n') })
  for await (const _ of adapter.stream(req)) {}
  assert.equal(refreshAccount, 'account-a', `${channel}: refresh the account that received the 401`)
  assert.equal(calls, 2)
  let expiredRefresh
  const old = channel === 'cline' ? { ...cred, expire_time: 1 } : { ...cred, expires_at: '1' }
  let refreshed = false
  const expiredAdapter = new Adapter({ credentialRef: 'FIXTURE', accountPool: pool, currentAccountId: () => 'account-a', resolveCredential: async () => refreshed ? cred : old,
    refresh: async id => { expiredRefresh = id; refreshed = true }, fetchImpl: async () => new Response(channel === 'cline' ? 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":null}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n' : 'event: output\ndata: {"response":"ok"}\n\nevent: done\ndata: {"finish_reason":"stop"}\n\n') })
  for await (const _ of expiredAdapter.stream(req)) {}
  assert.equal(expiredRefresh, 'account-a', `${channel}: refresh the account whose token expired`)
  const credB = { ...cred, access_token: channel === 'cline' ? 'workos:account-b' : 'account-b' }
  let round = 0
  const marked = []
  const switchingPool = {
    findAccountIdByCredential: async (_provider, token) => token === credB.access_token ? 'account-b' : 'account-a',
    updateModelRateLimit: async id => { marked.push(id) },
    getAvailableAccount: async (_provider, _model, excluded) => { assert.ok(excluded.has('account-b'), `${channel}: exclude the account actually used after switching`); return null },
  }
  const switching = new Adapter({ credentialRef: 'FIXTURE', accountPool: switchingPool, currentAccountId: () => 'account-a', resolveCredential: async () => round > 0 ? credB : cred,
    refresh: async () => { round++ }, fetchImpl: async () => round === 0 ? new Response('unauthorized', { status: 401 }) : new Response('rate limit', { status: 429 }) })
  await assert.rejects(async () => { for await (const _ of switching.stream(req)) {} })
  assert.deepEqual(marked, ['account-b'], `${channel}: record rate limit on the account actually used`)
  console.log(`ok ${channel}: 401 refreshes the account that made the request`)
}

{
  const Adapter = await load('trae')
  let calls = 0, renewals = 0
  const adapter = new Adapter({ credentialRef: 'FIXTURE', resolveCredential: async () => ({ access_token: 'fixture', uid: 'fixture', device_id: 'device', machine_id: 'machine' }), refresh: async () => { renewals++ },
    fetchImpl: async () => { calls++; return Response.json({ code: 1005, message: 'plan not available' }, { status: 403 }) } })
  let error
  try { for await (const _ of adapter.stream(req)) {} } catch (e) { error = e }
  assert.equal(renewals, 0, 'TRAE plan denial must not spend a refresh token')
  assert.equal(calls, 1)
  assert.equal(error?.code, 'PERMISSION_DENIED')
  console.log('ok trae: plan refusal stays a permission error')
}

{
  const createChannelFetch = await loadNetwork()
  const redirects = []
  const direct = createChannelFetch({ environment: {}, fetchImpl: async (_, init) => {
    redirects.push(init.redirect)
    return new Response(null, { status: 307 })
  } })
  try {
    await direct.fetch(new Request('https://example.invalid', { headers: { 'X-Ide-Token': 'fixture' } }))
    await direct.fetch('http://127.0.0.1', { redirect: 'follow', headers: { 'X-Cloudide-Token': 'fixture' } })
    await direct.fetch('https://example.invalid', { dispatcher: {}, headers: { Authorization: 'fixture' } })
    assert.deepEqual(redirects, ['manual', 'manual', 'manual'])
  } finally { await direct.close() }
  for (const channel of ['cline', 'trae']) {
    const Adapter = await load(channel), Auth = await load(channel, 'auth')
    const seen = []
    const network = createChannelFetch({ environment: {}, platform: 'win32', readSystemProxy: async () => '', fetchImpl: async (url, init) => {
      seen.push({ url: String(url), init })
      assert.equal(init.dispatcher, undefined, 'no proxy must use direct fetch')
      if (String(url).includes('/auth/refresh')) return Response.json({ accessToken: 'new-access', refreshToken: 'new-refresh', expiresAt: Date.now() + 7200000 })
      if (String(url).includes('ExchangeToken')) return Response.json({ Result: { Token: 'new-access', RefreshToken: 'new-refresh', TokenExpireAt: Math.floor(Date.now() / 1000) + 7200 } })
      return new Response(channel === 'cline' ? 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":null}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n' : 'event: output\ndata: {"response":"ok"}\n\nevent: done\ndata: {"finish_reason":"stop"}\n\n')
    } })
    let stored = JSON.stringify({ access_token: 'old', refresh_token: 'old-refresh', uid: 'fixture', device_id: 'device', machine_id: 'machine' })
    const ctx = { credentials: { resolve: async () => ({ value: stored }), set: async (_ref, value) => { stored = value } }, logger: { warn() {} } }
    const auth = new Auth(ctx, { fetcher: network.fetch })
    await auth.refreshAccountCredential('FIXTURE')
    const adapter = new Adapter({ credentialRef: 'FIXTURE', resolveCredential: async () => JSON.parse(stored), refresh: async () => assert.fail('unexpected refresh'), fetchImpl: network.fetch })
    for await (const _ of adapter.stream(req)) {}
    assert.equal(seen.length, 2, `${channel}: renewal and chat use the direct network fixture`)
    assert.equal(JSON.parse(stored).refresh_token, 'new-refresh')
    auth.stop(); await network.close()
    console.log(`ok ${channel}: no configured proxy uses direct transport for renewal and chat`)
  }
}
