import './lib/isolated-channel-home.mjs'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { createRequire } from 'node:module'
// This suite exercises the legacy llm_utils_chat route; the agent-v3 task
// transport defaults to off and is covered by trae-agent-v3-test.mjs.
process.env.DSH_TRAE_AGENT_V3 = '0'
process.env.DSH_TRAE_AGENT_V5 = '0'

const require = createRequire(import.meta.url)
async function load(channel, suffix = 'auth') {
  const result = await build({
    entryPoints: [`vendor/channel-pack/src/${channel}-${suffix}.ts`], bundle: true,
    platform: 'node', format: 'cjs', write: false, packages: 'external',
    plugins: [{ name: 'fixture-host', setup(b) {
      b.onResolve({ filter: /^@deepseek-ai\/(cordis|dsh-credentials|dsh-llm)$/ }, args => ({ path: args.path, namespace: 'fixture' }))
      b.onLoad({ filter: /.*/, namespace: 'fixture' }, args => ({ contents: args.path.endsWith('/cordis')
        ? 'export class Service { constructor(ctx) { this.ctx = ctx } }'
        : args.path.endsWith('/dsh-credentials') ? 'export const credentialRef = x => x'
        : 'export class LlmAdapter {}\nexport class LlmError extends Error { constructor(message, code) { super(message); this.code = code } }\nexport const EMPTY_RESPONSE_CODE = "EMPTY_RESPONSE"; export const ToolCallId = x => x; export const ReasoningEffortId = x => x;', loader: 'js' }))
    } }],
  })
  const module = { exports: {} }
  new Function('module', 'exports', 'require', result.outputFiles[0].text)(module, module.exports, require)
  return module.exports
}

// Check what the actual adapter sends, without assuming that a mock can establish
// whether the real upstream accepts a particular client identity.
{
  const { ClineAdapter } = await load('cline', 'adapter')
  let sent
  const adapter = new ClineAdapter({
    credentialRef: 'FIXTURE',
    resolveCredential: async () => ({ access_token: 'workos:fixture', account_id: 'usr-fixture', expire_time: Date.now() + 3600000 }),
    refresh: async () => assert.fail('unexpected refresh'),
    fetchImpl: async (url, init) => {
      sent = { url, headers: new Headers(init.headers), body: JSON.parse(init.body) }
      return new Response('data: {"choices":[{"delta":{"content":"hello"},"finish_reason":null}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  const chunks = []
  for await (const chunk of adapter.stream({ model: 'fixture-model', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] })) chunks.push(chunk)
  assert.match(sent.url, /\/api\/v1\/chat\/completions$/)
  assert.equal(sent.headers.get('authorization'), 'Bearer workos:fixture')
  assert.equal(sent.headers.get('x-client-type'), 'cline-sdk')
  assert.equal(sent.body.model, 'fixture-model')
  assert.ok(chunks.length > 0)
  console.log('ok cline: request structure and response through a simulated upstream')
}

{
  const { ClineAdapter } = await load('cline', 'adapter')
  const request = { model: 'fixture-model', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] }
  for (const [status, message, shouldRefresh] of [
    [403, 'The user is not subscribed to required model plan', false],
    [403, 'access forbidden: model is not available in your region', false],
    [403, 'token expired', true], [401, 'Unauthorized', true],
  ]) {
    let refreshes = 0, calls = 0
    const adapter = new ClineAdapter({ credentialRef: 'FIXTURE',
      resolveCredential: async () => ({ access_token: 'workos:fixture', expire_time: Date.now() + 3600000 }),
      refresh: async () => { refreshes++ },
      fetchImpl: async () => {
        calls++
        return calls === 1 ? Response.json({ error: { message } }, { status })
          : new Response('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":null}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
      },
    })
    let failure
    try { for await (const _ of adapter.stream(request)) {} } catch (e) { failure = e }
    assert.equal(refreshes, shouldRefresh ? 1 : 0, `cline ${status} ${message}: refresh only for authentication`)
    assert.equal(calls, shouldRefresh ? 2 : 1)
    if (!shouldRefresh) { assert.ok(failure); assert.equal(failure.code, 'PERMISSION_DENIED'); assert.match(failure.message, /model plan|region/) }
    else assert.equal(failure, undefined)
  }
  console.log('ok cline: plan and region refusals do not refresh credentials; authentication failures retry')
}

{
  const { fetchClineRemoteModels } = await load('cline', 'models')
  const { CLINE } = await load('cline', 'product')
  const remote = await fetchClineRemoteModels(CLINE, { credential: { access_token: 'workos:fixture' }, fetcher: async url =>
    url.endsWith('/recommended-models')
      ? Response.json({ free: [{ id: 'cline-free/example' }], recommended: [], clinePass: [{ id: 'cline-pass/example' }] })
      : Response.json({ data: [{ id: 'paid/example' }] }) })
  assert.deepEqual(remote.freeIds, ['cline-free/example'])
  assert.deepEqual(remote.remoteIds, ['paid/example'])
  const wrapped = await fetchClineRemoteModels(CLINE, { fetcher: async () => Response.json({ data: { free: [{ id: 'cline-free/wrapped' }], recommended: [], clinePass: [] } }) })
  assert.deepEqual(wrapped.freeIds, ['cline-free/wrapped'], 'Cline recommended feed can be wrapped in data')
  console.log('ok cline: recommended and authenticated model feeds')
}

{
  const { TraeAuth } = await load('trae')
  const credential = { access_token: 'fixture', refresh_token: 'fixture', uid: 'fixture', machine_id: 'fixture', device_id: 'fixture' }
  let request, catalogRequests = 0
  const ctx = { credentials: { resolve: async () => ({ value: JSON.stringify(credential) }) }, logger: { warn() {} } }
  const auth = new TraeAuth(ctx, { fetcher: async (url, init) => {
    catalogRequests++
    request = { url, body: JSON.parse(init.body) }
    return Response.json({ function_configs: [{ function: 'solo_agent', config_info_list: [
      { config_name: 'fixture-model', usage: 'chat_completion', display_config: { display_name: 'Fixture Model' } },
    ] }] })
  } })
  const models = await auth.fetchModels()
  assert.match(request.url, /batch_get_detail_param$/)
  assert.ok(request.body.functions.includes('solo_agent'))
  assert.ok(models.some(model => model.id === 'fixture-model'))
  await auth.fetchModels()
  assert.equal(catalogRequests, 1)
  await auth.fetchModels(undefined, true)
  assert.equal(catalogRequests, 2, 'explicit refresh bypasses the TRAE auth cache')
  auth.stop()
  const wrapped = new TraeAuth(ctx, { fetcher: async () => Response.json({ data: { function_configs: [{ function: 'solo_agent', config_info_list: [{ config_name: 'wrapped-model', usage: 'chat_completion' }] }] } }) })
  assert.ok((await wrapped.fetchModels()).some(model => model.id === 'wrapped-model'), 'TRAE batch feed can be wrapped in data')
  wrapped.stop()
  console.log('ok trae: account model feed through simulated upstream')
}

{
  const { TraeAdapter } = await load('trae', 'adapter')
  let sent
  const adapter = new TraeAdapter({
    credentialRef: 'FIXTURE',
    resolveCredential: async () => ({ access_token: 'fixture', uid: 'fixture', machine_id: 'fixture', device_id: 'fixture' }),
    refresh: async () => assert.fail('unexpected refresh'),
    fetchImpl: async (url, init) => {
      sent = { url, headers: new Headers(init.headers), body: JSON.parse(init.body) }
      return new Response('event: output\ndata: {"response":"hello"}\n\nevent: done\ndata: {"finish_reason":"stop"}\n\n')
    },
  })
  const chunks = []
  for await (const chunk of adapter.stream({ model: 'glm-5', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] })) chunks.push(chunk)
  assert.match(sent.headers.get('authorization'), /fixture/)
  assert.ok(sent.body && chunks.some(chunk => chunk.type === 'text-delta'))
  console.log('ok trae: request and response through a simulated upstream')
}

for (const channel of ['cline', 'trae']) {
  const mod = await load(channel, 'adapter')
  const Adapter = channel === 'cline' ? mod.ClineAdapter : mod.TraeAdapter
  const options = { model: 'fixture-model', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    tools: [{ name: 'read_file', description: 'fixture', parameters: { type: 'object', properties: { path: { type: 'string' } } } }] }
  const credentials = channel === 'cline' ? { access_token: 'workos:fixture', expire_time: Date.now() + 3600000 }
    : { access_token: 'fixture', uid: 'fixture', machine_id: 'fixture', device_id: 'fixture' }
  const call = { index: 0, id: 'call_1', function: { name: 'read_file', arguments: '{"path":"a"}' } }
  let body
  const adapter = new Adapter({ credentialRef: 'FIXTURE', resolveCredential: async () => credentials,
    refresh: async () => assert.fail('unexpected refresh'), fetchImpl: async (_url, init) => {
      body = JSON.parse(init.body)
      return new Response(channel === 'cline'
        ? `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [call] }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] })}\n\ndata: [DONE]\n\n`
        : `event: output\ndata: ${JSON.stringify({ tool_calls: [call] })}\n\nevent: done\ndata: ${JSON.stringify({ finish_reason: 'tool_calls' })}\n\n`)
    } })
  const chunks = []
  for await (const chunk of adapter.stream(options)) chunks.push(chunk)
  assert.match(JSON.stringify(body), /read_file/, `${channel}: tool definition sent`)
  assert.ok(chunks.some(chunk => chunk.type === 'tool-call-delta'), `${channel}: tool-call streamed`)
  const controller = new AbortController()
  controller.abort(new Error('fixture cancellation'))
  let attempts = 0
  const cancelled = new Adapter({ credentialRef: 'FIXTURE', resolveCredential: async () => credentials,
    refresh: async () => assert.fail('unexpected refresh'), fetchImpl: async (_url, init) => {
      attempts++; assert.equal(init.signal, controller.signal); init.signal.throwIfAborted()
    } })
  await assert.rejects(async () => { for await (const _ of cancelled.stream({ ...options, signal: controller.signal })) {} }, /fixture cancellation/)
  assert.equal(attempts, 1)
  console.log(`ok ${channel}: tool-call streaming and request cancellation`)
}

{
  const { startTraeLoginFlow } = await load('trae', 'oauth')
  const { TRAE } = await load('trae', 'product')
  const started = await startTraeLoginFlow({ product: TRAE, callbackPort: 0 })
  const settled = started.result.then(() => 'fulfilled', () => 'cancelled')
  await started.close()
  let timer
  try {
    assert.equal(await Promise.race([settled, new Promise(resolve => { timer = setTimeout(() => resolve('pending'), 500) })]), 'cancelled', 'closing TRAE login must settle the login result')
  } finally { clearTimeout(timer) }
  console.log('ok trae: closing login settles the waiting result')
}

for (const channel of (process.env.FIXTURE_CHANNEL ? [process.env.FIXTURE_CHANNEL] : ['cline', 'trae'])) {
  const mod = await load(channel)
  const Auth = channel === 'cline' ? mod.ClineAuth : mod.TraeAuth
  let stored = JSON.stringify({ access_token: 'old-access', refresh_token: 'old-refresh', uid: 'test', machine_id: 'test', device_id: 'test', expire_time: 1, legacy_marker: 'preserve' })
  let calls = 0
  let used = false
  const ctx = { credentials: { resolve: async () => ({ value: stored }), set: async (_ref, value) => { stored = value } }, logger: { warn() {} } }
  const fetcher = async (_url, init) => {
    calls++
    const body = JSON.parse(init.body)
    assert.equal(channel === 'cline' ? body.refreshToken : body.RefreshToken, 'old-refresh')
    await new Promise(resolve => setTimeout(resolve, 20))
    if (used) return new Response('{}', { status: 401 })
    used = true
    return Response.json(channel === 'cline'
      ? { accessToken: 'new-access', refreshToken: 'new-refresh', expiresAt: Date.now() + 3600000 }
      : { Result: { Token: 'new-access', RefreshToken: 'new-refresh', TokenExpireAt: Math.floor(Date.now() / 1000) + 3600 } })
  }
  const auth = new Auth(ctx, { fetcher })
  const results = await Promise.allSettled([auth.refreshAccountCredential('FIXTURE'), auth.refreshAccountCredential('FIXTURE')])
  assert.deepEqual(results.map(x => x.status), ['fulfilled', 'fulfilled'], `${channel}: simultaneous renewals should share their result`)
  assert.equal(calls, 1, `${channel}: one single-use refresh token must be exchanged once`)
  assert.equal(JSON.parse(stored).refresh_token, 'new-refresh')
  assert.equal(JSON.parse(stored).legacy_marker, 'preserve', `${channel}: preserve legacy credential fields`)

  // A successful exchange followed by a failed store must not spend the old token again.
  stored = JSON.stringify({ access_token: 'old-access', refresh_token: 'old-refresh', uid: 'test', machine_id: 'test', device_id: 'test', expire_time: 1 })
  calls = 0; used = false
  let rejectSave = true
  ctx.credentials.set = async (_ref, value) => {
    if (rejectSave) { rejectSave = false; throw new Error('simulated store failure') }
    stored = value
  }
  await assert.rejects(auth.refreshAccountCredential('FIXTURE'), /simulated store failure/)
  await auth.refreshAccountCredential('FIXTURE')
  assert.equal(calls, 1, `${channel}: retry saving the held result`)
  assert.equal(JSON.parse(stored).refresh_token, 'new-refresh')

  // A scheduled batch and an on-demand renewal share the same account.
  stored = JSON.stringify({ access_token: 'old-access', refresh_token: 'old-refresh', uid: 'test', machine_id: 'test', device_id: 'test', expire_time: 1 })
  calls = 0; used = false
  const updates = []
  const pool = {
    listAccounts: async () => [{ id: 'fixture-account', credentialRef: 'FIXTURE', refreshable: true, expiresAt: 1 }],
    updateAccount: async (id, patch) => updates.push({ id, ...patch }),
  }
  await Promise.all([auth.refreshAll(pool), auth.refreshAccountCredential('FIXTURE', pool, 'fixture-account')])
  assert.equal(calls, 1, `${channel}: batch and on-demand share renewal`)
  assert.equal(JSON.parse(stored).refresh_token, 'new-refresh')
  assert.ok(updates.length > 0 && updates.every(x => x.refreshable !== false), `${channel}: account must remain refreshable`)

  stored = JSON.stringify({ access_token: 'old-access', refresh_token: 'old-refresh', uid: 'test', machine_id: 'test', device_id: 'test', expire_time: 1 })
  calls = 0; used = false
  await Promise.all([auth.refresh(), auth.refreshAccountCredential(auth.credentialRefName)])
  assert.equal(calls, 1, `${channel}: default and account path share renewal`)
  assert.equal(JSON.parse(stored).refresh_token, 'new-refresh')
  auth.stop()
  console.log(`ok ${channel}: concurrent renewals, batch overlap and save failure recovery`)
}
