import './lib/isolated-channel-home.mjs'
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
    if (url.startsWith(root) && url.endsWith('.ts')) return { format: 'module', shortCircuit: true,
      source: ts.transpileModule(fs.readFileSync(fileURLToPath(url), 'utf8'), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext } }).outputText }
    return next(url, context)
  },
})
try {
  const { MinimaxAuth } = await import('../vendor/channel-pack/src/minimax-auth.ts')
  const { pollMinimaxDeviceToken, parseMinimaxTokenGrant } = await import('../vendor/channel-pack/src/minimax-oauth.ts')
  const { MINIMAX, MINIMAX_INTL } = await import('../vendor/channel-pack/src/minimax-product.ts')
  const { normalizeMinimaxModel } = await import('../vendor/channel-pack/src/minimax.ts')
  const expSeconds = Math.floor(Date.now() / 1000) + 36_000
  const syntheticJwt = `${Buffer.from('{}').toString('base64url')}.${Buffer.from(JSON.stringify({ exp: expSeconds })).toString('base64url')}.fixture`
  const grantExpiry = Number(parseMinimaxTokenGrant({ access_token: syntheticJwt, expires_in: 60 }).expires_at)
  assert.ok(grantExpiry <= Date.now() + 61_000, 'JWT expiry must not extend the server expires_in lifetime')
  const { consumeMinimaxSse } = await import('../vendor/channel-pack/src/minimax-messages.ts')
  const emptyToolEvents = [
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'fixture-call', name: 'fixture_tool', input: {} } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' } },
    { type: 'message_stop' },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('')
  const toolChunks = []
  for await (const chunk of consumeMinimaxSse({ body: new Response(emptyToolEvents).body })) toolChunks.push(chunk)
  const toolDelta = toolChunks.find(chunk => chunk.type === 'tool-call-delta')
  assert.equal(toolDelta?.name, 'fixture_tool', 'empty-input tool needs a named delta for the host gateway')
  assert.equal(toolDelta?.argumentsDelta, '{}')
  const aliased = normalizeMinimaxModel({ id: 'fixture-model', limit: { context: 400_000, output: 128_000 }, contextWindowOptions: [400_000, 1_000_000], thinking: { effortOptions: ['default', 'low', 'high'], defaultEffort: 'default' }, modalities: { input: ['text', 'IMAGE'] } })
  assert.equal(aliased.contextWindow, 1_000_000)
  assert.deepEqual(aliased.effortOptions, ['default', 'low', 'high'])
  assert.equal(aliased.defaultEffort, 'default')
  assert.equal(aliased.supportsImage, true)
  const lowerOption = normalizeMinimaxModel({ id: 'fixture-model', limit: { context: 400_000 }, context_window_options: [200_000] })
  assert.equal(lowerOption.contextWindow, 400_000, 'offered context must not shrink below the normal limit')
  for (const product of [MINIMAX, MINIMAX_INTL]) for (const status of [401, 403]) {
    const calls = []
    const service = new MinimaxAuth({ provide() {}, logger: { warn() {} } }, { product, fetchImpl: async (url, init) => {
      calls.push({ url: String(url), authorization: new Headers(init.headers).get('authorization') })
      if (calls.length === 1) return new Response(null, { status })
      return Response.json({ providers: [{ providerId: 'minimax', config: { models: { 'fixture-live-model': { name: 'fixture', limit: { context: 500_000, output: 1000 } } } } }] })
    } })
    const models = await service.fetchModelsWith({ access_token: 'fixture-token' })
    assert.equal(models[0].id, 'fixture-live-model', `${product.id}: ${status} should try the anonymous model catalog`)
    assert.equal(calls.length, 2)
    assert.equal(calls[0].authorization, 'Bearer fixture-token')
    assert.equal(calls[1].authorization, null)
    assert.equal(new URL(calls[1].url).host, new URL(product.apiHost).host)
  }
  const { createChannelFetch } = await import('../vendor/channel-pack/src/channel-fetch.ts')
  const { minimaxSiteFetch } = await import('../vendor/channel-pack/src/minimax-network.ts')
  const { MinimaxAdapter } = await import('../vendor/channel-pack/src/minimax-adapter.ts')
  for (const product of [MINIMAX, MINIMAX_INTL]) {
    const directCalls = []
    let windowsChecks = 0
    const network = createChannelFetch({ platform: 'win32', environment: {}, readSystemProxy: async () => { windowsChecks++; return '' }, fetchImpl: async (url, init) => {
      const target = new URL(url)
      assert.equal(init.dispatcher, undefined)
      directCalls.push({ target, headers: new Headers(init.headers) })
      if (target.pathname === '/oauth2/device/code') return Response.json({ device_code: 'device', user_code: 'user', verification_uri: 'https://example.invalid/', expires_in: 60, interval: 1 })
      if (target.pathname === '/oauth2/token') return Response.json({ access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_in: 3600 })
      if (target.pathname.endsWith('/v1/messages')) return new Response([
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } },
        { type: 'content_block_stop', index: 0 }, { type: 'message_stop' },
      ].map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
      throw Error('unexpected direct fixture request')
    } })
    const channelFetch = minimaxSiteFetch(network.fetch)
    const auth = new MinimaxAuth({ provide() {} }, { product, fetchImpl: channelFetch })
    const login = await auth.startLogin()
    assert.equal((await login.result).access_token, 'fixture-access')
    const adapter = new MinimaxAdapter({ product, credentialRef: 'fixture', fetchImpl: channelFetch, refresh: async () => {}, resolveCredential: async () => ({ access_token: 'fixture-access', expires_at: String(Date.now() + 3_600_000) }) })
    const chunks = []
    for await (const chunk of adapter.stream({ model: 'MiniMax-M3', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] })) chunks.push(chunk)
    assert.ok(chunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'ok'))
    const message = directCalls.find(call => call.target.pathname.endsWith('/v1/messages'))
    assert.equal(message.headers.get('accept-encoding'), 'identity', 'streaming response must not be buffered by gzip')
    assert.equal(message.target.host, new URL(product.apiHost).host)
    assert.ok(windowsChecks > 0)
    await network.close()
  }
  const credential = name => ({ access_token: `access-${name}`, refresh_token: `refresh-${name}`, expires_at: String(Date.now() - 1000), token_type: 'Bearer', scope: 'agent.default' })
  for (const product of [MINIMAX, MINIMAX_INTL]) {
    const store = new Map([['fixture-ref', JSON.stringify(credential('old'))]])
    const spent = new Set(), calls = []
    let failWrite = true
    const service = new MinimaxAuth({ provide() {}, logger: { warn() {}, info() {} }, credentials: {
      resolve: async ref => store.has(ref) ? { value: store.get(ref) } : undefined,
      set: async (ref, value) => { if (failWrite) throw new Error('fixture storage unavailable'); store.set(ref, value) },
    } }, { product, fetchImpl: async (url, init) => {
      assert.equal(new URL(url).host, new URL(product.accountHost).host)
      const token = new URLSearchParams(init.body).get('refresh_token')
      calls.push(token)
      if (spent.has(token)) return Response.json({ error: 'invalid_grant' }, { status: 400 })
      spent.add(token)
      return Response.json({ access_token: 'access-new', refresh_token: 'refresh-new', expires_in: 3600 })
    } })
    await assert.rejects(service.refreshAccountCredential('fixture-ref'))
    assert.equal(JSON.parse(store.get('fixture-ref')).refresh_token, 'refresh-old')
    failWrite = false
    await service.refreshAccountCredential('fixture-ref')
    assert.deepEqual(calls, ['refresh-old'], `${product.id}: a spent token must not be sent again after a failed save`)
    assert.equal(JSON.parse(store.get('fixture-ref')).refresh_token, 'refresh-new')
  }
  for (const product of [MINIMAX, MINIMAX_INTL]) {
    const store = new Map([['removed', JSON.stringify(credential('removed'))]])
    let failWrite = true, calls = 0
    const service = new MinimaxAuth({ provide() {}, credentials: {
      resolve: async ref => store.has(ref) ? { value: store.get(ref) } : undefined,
      set: async (ref, value) => { if (failWrite) throw Error('fixture storage'); store.set(ref, value) },
    } }, { product, fetchImpl: async () => { calls++; return Response.json({ access_token: 'old-rotated', refresh_token: 'old-rotated-refresh', expires_in: 3600 }) } })
    await assert.rejects(service.refreshAccountCredential('removed'))
    store.delete('removed')
    failWrite = false
    await assert.rejects(service.refreshAccountCredential('removed'))
    assert.equal(store.has('removed'), false)
    const replacement = { ...credential('replacement'), expires_at: String(Date.now() + 3_600_000) }
    await service.persistLogin(replacement, { refName: 'removed' })
    assert.equal(JSON.parse(store.get('removed')).refresh_token, 'refresh-replacement')
    assert.equal(calls, 1, 'deletion and replacement must not resurrect the prior rotation')
  }
  const device = { deviceCode: 'd', userCode: 'u', codeVerifier: 'v', verificationUri: 'https://example.invalid/', verificationUriComplete: 'https://example.invalid/', expiresInSec: 60, intervalSec: 0.001 }
  for (const scenario of ['network', '503']) {
    let calls = 0
    const got = await pollMinimaxDeviceToken(device, { product: MINIMAX, sleep: async () => {}, fetcher: async () => {
      if (++calls === 1) {
        if (scenario === 'network') throw new TypeError('fetch failed')
        return Response.json({ error: 'temporarily_unavailable' }, { status: 503 })
      }
      return Response.json({ access_token: 'after-retry', expires_in: 3600 })
    } })
    assert.equal(got.access_token, 'after-retry')
    assert.equal(calls, 2)
  }
  const sleepAbort = new AbortController()
  let firstPoll
  const pollStarted = new Promise(resolve => { firstPoll = resolve })
  const sleeping = pollMinimaxDeviceToken({ ...device, intervalSec: 60 }, { signal: sleepAbort.signal, fetcher: async () => { firstPoll(); return Response.json({ status: 'pending' }) } })
  await pollStarted
  await new Promise(resolve => setImmediate(resolve))
  sleepAbort.abort()
  assert.equal(await Promise.race([sleeping.then(() => 'resolved', () => 'aborted'), new Promise(resolve => setTimeout(() => resolve('stalled'), 100))]), 'aborted', 'closing a login must interrupt its polling delay')
  const originalTimeout = AbortSignal.timeout
  const controller = new AbortController()
  try {
    AbortSignal.timeout = () => originalTimeout(15)
    let signalled = false
    const task = pollMinimaxDeviceToken(device, {
      signal: controller.signal, product: MINIMAX,
      sleep: async () => {},
      fetcher: async (_url, init) => new Promise((resolve, reject) => init.signal.addEventListener('abort', () => { signalled = true; reject(init.signal.reason) }, { once: true })),
    })
    const outcome = await Promise.race([task.then(() => 'resolved', () => 'rejected'), new Promise(resolve => setTimeout(() => resolve('stalled'), 120))])
    assert.equal(outcome, 'rejected', 'live cancellation signal must not disable per-request timeout')
    assert.equal(signalled, true)
  } finally { controller.abort(); AbortSignal.timeout = originalTimeout }
  console.log('MiniMax isolated rotation persistence and polling timeout: passed')
} finally { hooks.deregister() }
