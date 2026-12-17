import assert from 'node:assert/strict'
import fs from 'node:fs'
import ts from 'typescript'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

const root = new URL('../vendor/channel-pack/src/', import.meta.url).href
const kernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('@deepseek-ai/')) return { url: kernel, shortCircuit: true }
    if (context.parentURL?.startsWith(root) && specifier.endsWith('.js')) {
      const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href
      if (fs.existsSync(fileURLToPath(url))) return { url, shortCircuit: true }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url.startsWith(root) && url.endsWith('.ts')) return {
      format: 'module', shortCircuit: true,
      source: ts.transpileModule(fs.readFileSync(fileURLToPath(url), 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText,
    }
    return next(url, context)
  },
})
try {
  const oauth = await import('../vendor/channel-pack/src/minimax-oauth.ts')
  const { MINIMAX, MINIMAX_INTL } = await import('../vendor/channel-pack/src/minimax-product.ts')
  const { MinimaxAuth, parseMinimaxModelsPayload } = await import('../vendor/channel-pack/src/minimax-auth.ts')
  const calls = []
  const fetcher = async (url, init) => {
    calls.push({ url, body: new URLSearchParams(init.body) })
    if (url.endsWith('/device/code')) return Response.json({ device_code: 'fixture-device', user_code: 'fixture-user', verification_uri: 'https://example.invalid/', expires_in: 60, interval: 1 })
    return Response.json({ access_token: 'fixture-access', refresh_token: 'fixture-refresh', token_type: 'Bearer', expires_in: 3600, scope: 'agent.default' })
  }
  const device = await oauth.startMinimaxDeviceAuthorization(fetcher, MINIMAX)
  const grant = await oauth.pollMinimaxDeviceToken(device, { fetcher, product: MINIMAX })
  assert.equal(grant.access_token, 'fixture-access')
  assert.equal(calls[0].url, 'https://account.minimax.cn/oauth2/device/code')
  assert.equal(calls[1].body.get('device_code'), 'fixture-device')
  assert.equal(calls[1].body.get('user_code'), null)
  const fixture = { providers: [{ providerId: 'minimax', config: {
    models: { 'MiniMax-M4': { name: 'M4', limit: { context: 400000, output: 128000 }, context_window_options: [400000, 1000000] }, 'MiniMax-M3': { name: 'M3' } },
    model_order: ['MiniMax-M4', 'MiniMax-M3'], whitelist: ['MiniMax-M4', 'MiniMax-M3'],
  } }] }
  const models = parseMinimaxModelsPayload(fixture)
  assert.equal(models[0].id, 'MiniMax-M4')
  assert.equal(models[0].contextWindow, 1_000_000)
  assert.ok(models.some(model => model.id === 'MiniMax-M3'))
  const alternative = oauth.parseMinimaxDeviceAuthorization({ user_code: 'fixture-user', verification_url: 'https://example.invalid/', expired_in: Date.now() + 60_000, interval: 10 })
  assert.ok(alternative, 'accept MiniMax user-code device flow')
  assert.equal(oauth.buildMinimaxPollBody(alternative, MINIMAX_INTL).get('user_code'), 'fixture-user')
  assert.equal(oauth.buildMinimaxPollBody(alternative, MINIMAX_INTL).get('device_code'), null)
  assert.equal(alternative.intervalSec, 0.01)
  assert.equal(oauth.parseMinimaxTokenGrant({ access_token: 'fixture-access', expires_in: 3600 }).access_token, 'fixture-access')
  assert.throws(() => oauth.parseMinimaxTokenGrant({ access_token: 'fixture-access', expires_in: 3600, token_type: 'Basic' }), /token_type/)
  assert.throws(() => oauth.parseMinimaxTokenGrant({ access_token: 'fixture-access' }), /expires_in/)
  let pollCount = 0
  const alternateGrant = await oauth.pollMinimaxDeviceToken(alternative, { product: MINIMAX_INTL, sleep: async () => {}, fetcher: async (_url, init) => {
    const body = new URLSearchParams(init.body)
    assert.equal(body.get('user_code'), 'fixture-user')
    assert.equal(body.get('device_code'), null)
    return ++pollCount === 1 ? Response.json({ status: 'pending' }) : Response.json({ access_token: 'fixture-alt', expires_in: 3600 })
  } })
  assert.equal(alternateGrant.access_token, 'fixture-alt')
  assert.equal(pollCount, 2)
  const modelUrls = []
  const auth = new MinimaxAuth({ provide() {}, logger: { warn() {} } }, { product: MINIMAX_INTL, fetchImpl: async url => { modelUrls.push(new URL(url)); return Response.json(fixture) } })
  await auth.fetchModelsWith({ access_token: 'fixture-access' })
  assert.equal(modelUrls[0].searchParams.get('region'), 'en')
  const { minimaxSiteFetch } = await import('../vendor/channel-pack/src/minimax-network.ts')
  const redirectCalls = []
  const siteFetch = minimaxSiteFetch(async (url, init) => {
    redirectCalls.push({ url, init })
    if (redirectCalls.length === 1) return new Response(null, { status: 307, headers: { location: '/next' } })
    return Response.json({ ok: true })
  })
  assert.equal((await siteFetch('https://agent.minimax.io/start', { method: 'POST', body: '{}', headers: { authorization: 'Bearer fixture' } })).status, 200)
  assert.equal(redirectCalls[1].init.method, 'POST')
  assert.equal(redirectCalls[1].init.body, '{}')
  assert.equal(redirectCalls[1].init.headers.get('authorization'), 'Bearer fixture')
  let crossCalls = 0
  const crossSite = minimaxSiteFetch(async () => { crossCalls++; return new Response(null, { status: 307, headers: { location: 'https://agent.minimaxi.com/redirect' } }) })
  await assert.rejects(crossSite('https://agent.minimax.io/start', { headers: { authorization: 'Bearer fixture' } }), /另一站点/)
  assert.equal(crossCalls, 1, 'regional redirects must never forward the login to the other host')
  const { consumeMinimaxSse } = await import('../vendor/channel-pack/src/minimax-messages.ts')
  let cancelled = false
  const controller = new AbortController()
  const hangingBody = new ReadableStream({ cancel() { cancelled = true } })
  const pending = (async () => { for await (const _ of consumeMinimaxSse({ body: hangingBody, signal: controller.signal })) {} })()
  controller.abort()
  await assert.rejects(pending, error => error.name === 'AbortError')
  assert.equal(cancelled, true, 'abort cancels the pending upstream read')
  const { MinimaxAdapter } = await import('../vendor/channel-pack/src/minimax-adapter.ts')
  let access = 'fixture-old', refreshTarget, refreshReason
  const sentTokens = []
  const mini = new MinimaxAdapter({ credentialRef: 'fixture', product: MINIMAX_INTL,
    resolveCredential: async () => ({ access_token: access, expires_at: String(Date.now() + 3600000) }),
    currentAccountId: () => 'account-b',
    accountPool: { resolveCredentialForAccount: async () => ({ access_token: access }) },
    refresh: async (id, reason) => { refreshTarget = id; refreshReason = reason; access = 'fixture-new' },
    fetchImpl: async (_url, init) => {
      sentTokens.push(new Headers(init.headers).get('authorization'))
      if (sentTokens.length === 1) return new Response('expired', { status: 401 })
      return new Response('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\nevent: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n')
    },
  })
  const miniChunks = []
  for await (const chunk of mini.stream({ model: mini.listAllModels()[0].id, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) miniChunks.push(chunk)
  assert.deepEqual(sentTokens, ['Bearer fixture-old', 'Bearer fixture-new'])
  assert.equal(refreshTarget, 'account-b')
  assert.equal(refreshReason, 'auth')
  assert.ok(miniChunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'ok'))
  console.log('MiniMax device variants and international model request: passed')
} finally { hooks.deregister() }
