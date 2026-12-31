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
const realNow = Date.now
try {
  const transport = await import('../vendor/channel-pack/src/zcode-transport.ts')
  const { ZcodeAdapter, isZcodeConcurrencyLimited } = await import('../vendor/channel-pack/src/zcode-adapter.ts')
  const { ZcodeAuth } = await import('../vendor/channel-pack/src/zcode-auth.ts')
  const { pollZcodeLogin } = await import('../vendor/channel-pack/src/zcode-login.ts')
  const account = (site, id) => ({ zcode_jwt: `jwt-${id}`, device_mid: `device-${id}`, [site === 'bigmodel' ? 'bigmodel_access_token' : 'zai_access_token']: `oauth-${id}` })
  for (const code of [0, '0', 200, '200']) {
    const response = await pollZcodeLogin({ flowId: 'fixture', flowSecret: 'fixture' }, async () => Response.json({ code, data: { status: 'ready', token: 'fixture-jwt', user: { user_id: 'fixture-user' }, bigmodel: { access_token: 'fixture-oauth' } } }))
    assert.equal(response.kind, 'ready', `successful envelope code ${code} should finish login`)
  }
  for (const invalid of [
    { token: '', user: { user_id: 'user' }, bigmodel: { access_token: 'token' } },
    { token: 'jwt', user: { user_id: ' ' }, bigmodel: { access_token: 'token' } },
    { token: 'jwt', user: { user_id: 'user' }, bigmodel: { access_token: '  ' } },
  ]) {
    const response = await pollZcodeLogin({ flowId: 'fixture', flowSecret: 'fixture' }, async () => Response.json({ code: 0, data: { status: 'ready', ...invalid } }))
    assert.equal(response.kind, 'failed', 'a ready response with empty credentials must not be stored')
  }
  const calls = []
  let refusal = 403, refusalHttp = true, mode = 'token', tokenCount = 0
  const fetcher = async (url, init = {}) => {
    const u = new URL(url), body = init.body ? JSON.parse(init.body) : undefined
    calls.push({ host: u.host, path: u.pathname, method: init.method, auth: init.headers?.Authorization, body })
    if (u.pathname === '/api/auth/z/login') return Response.json({ code: 200, data: { access_token: 'biz-fixture' } })
    if (u.pathname.endsWith('getCustomerInfo')) return Response.json({ code: 200, data: { organizations: [{ organizationId: 'org', projects: [{ projectId: 'project' }] }] } })
    if (u.pathname.endsWith('/api_keys')) return Response.json({ code: 200, data: [{ name: 'zcode-api-key', apiKey: 'key-id' }] })
    if (u.pathname.includes('/copy/')) {
      if (mode === 'copy') return Response.json({ code: 200, data: { secretKey: 'secret' } })
      if (mode === 'server') return Response.json({ code: 500 }, { status: 500 })
      return Response.json({ code: refusal, success: false }, { status: refusalHttp ? refusal : 200 })
    }
    if (u.pathname.endsWith('/access_tokens')) {
      tokenCount++
      if (mode === 'network') throw new Error('fixture-network')
      if (mode === 'disabled') return Response.json({ code: 200, data: { enable: false } })
      if (mode === 'bad') return Response.json({ code: 200, data: { accessToken: 'bad' } })
      return Response.json({ code: 200, data: { enable: true, accessToken: `project-${tokenCount}`, expiresIn: 3600, expiresAt: Math.floor(Date.now() / 1000) + 3600 } })
    }
    throw new Error(`unexpected fixture path ${u.pathname}`)
  }
  for (const site of ['bigmodel', 'zai']) for (const [status, http] of [[403, true], [404, true], [403, false], [404, false]]) {
    refusal = status; refusalHttp = http; mode = 'token'; calls.length = 0
    const raw = account(site, `${site}-${status}-${http}`)
    const found = await transport.fetchCodingPlanApiKey(raw, fetcher)
    assert.equal(found.location.site, site)
    assert.equal(found.location.apiKeyId, 'key-id')
    const saved = { ...raw, coding_plan_location: found.location, coding_plan_business_token: found.businessToken }
    const ready = await transport.resolveCodingPlanCredential(saved, fetcher)
    const request = transport.buildChannelRequest(ready, 'coding-plan', '{}')
    assert.equal(new URL(request.url).host, site === 'bigmodel' ? 'open.bigmodel.cn' : 'api.z.ai')
    assert.match(request.headers.Authorization, /^Bearer project-/)
    assert.equal(request.headers['x-api-key'], request.headers.Authorization.slice(7), 'subscription gateway receives both credentials as the community plugin does')
    assert.equal(calls.find(c => c.path.endsWith('/access_tokens')).host, site === 'bigmodel' ? 'bigmodel.cn' : 'api.z.ai')
    assert.equal(calls.find(c => c.path.endsWith('/access_tokens')).auth, site === 'bigmodel' ? `Bearer oauth-${site}-${status}-${http}` : 'Bearer biz-fixture')
    assert.equal(calls.filter(c => c.path.endsWith('/api_keys') && c.method === 'POST').length, 0)
    assert.equal(saved.coding_plan_key_bigmodel, undefined)
    assert.equal(saved.coding_plan_key_zai, undefined)
  }
  mode = 'copy'
  const copied = await transport.fetchCodingPlanApiKey(account('bigmodel', 'copy'), fetcher)
  assert.equal(copied.key, 'key-id.secret')
  assert.equal(copied.location, undefined)
  mode = 'server'
  assert.equal((await transport.fetchCodingPlanApiKey(account('bigmodel', 'server'), fetcher)).reason, 'http-error')
  const oldKey = { ...account('bigmodel', 'old-key'), coding_plan_key_bigmodel: 'existing-key' }
  assert.equal(await transport.discoverCodingPlan(oldKey, () => { throw Error('must not fetch') }), oldKey)
  assert.equal(transport.buildChannelRequest(oldKey, 'coding-plan', '{}').headers.Authorization, 'Bearer existing-key')
  assert.equal(transport.buildChannelRequest(oldKey, 'coding-plan', '{}').headers['x-api-key'], 'existing-key')
  assert.equal(transport.buildChannelRequest(oldKey, 'start-plan', '{}').headers['x-api-key'], undefined)

  let now = realNow(); Date.now = () => now; mode = 'token'; refusal = 403
  const found = await transport.fetchCodingPlanApiKey(account('bigmodel', 'renew'), fetcher)
  const renewal = { ...account('bigmodel', 'renew'), coding_plan_location: found.location, coding_plan_business_token: found.businessToken }
  let before = tokenCount
  const first = await transport.resolveCodingPlanCredential(renewal, fetcher)
  await transport.resolveCodingPlanCredential(renewal, fetcher)
  assert.equal(tokenCount, before + 1, 'valid token must be reused')
  now += 3_481_000
  const second = await transport.resolveCodingPlanCredential(renewal, fetcher)
  assert.notEqual(first.coding_plan_key_bigmodel, second.coding_plan_key_bigmodel)
  now += 3_481_000; mode = 'network'
  const offline = await transport.resolveCodingPlanCredential(renewal, fetcher)
  assert.equal(offline.coding_plan_key_bigmodel, second.coding_plan_key_bigmodel)
  now += 120_000
  await assert.rejects(transport.resolveCodingPlanCredential(renewal, fetcher), /无法连接/)
  for (const invalid of ['disabled', 'bad']) {
    mode = invalid
    const c = { ...renewal, bigmodel_access_token: `new-${invalid}`, coding_plan_business_token: `new-${invalid}` }
    await assert.rejects(transport.resolveCodingPlanCredential(c, fetcher), /令牌/)
  }
  Date.now = realNow; mode = 'token'

  // Same account shares in-flight renewal; cancelling one waiter does not cancel the other.
  let release, start
  const began = new Promise(r => { start = r })
  const held = new Promise(r => { release = r })
  const concurrent = { ...renewal, bigmodel_access_token: 'concurrent', coding_plan_business_token: 'concurrent' }
  let issued = 0
  const slow = async () => { issued++; start(); await held; return Response.json({ code: 200, data: { accessToken: 'joined', expiresIn: 3600 } }) }
  const controller = new AbortController()
  const cancelled = transport.resolveCodingPlanCredential(concurrent, slow, controller.signal)
  await began
  const joined = transport.resolveCodingPlanCredential(concurrent, slow)
  controller.abort(new Error('fixture cancelled'))
  await assert.rejects(cancelled, /fixture cancelled/)
  release()
  assert.equal((await joined).coding_plan_key_bigmodel, 'joined')
  assert.equal(issued, 1)

  // Actual adapter: old account discovers its location and uses the returned project token.
  mode = 'token'; calls.length = 0
  const sse = 'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\nevent: message_stop\ndata: {"type":"message_stop"}\n\n'
  const adapterCalls = []
  const active = account('bigmodel', 'adapter')
  const adapter = new ZcodeAdapter({ credentialRef: 'fixture', resolveCredential: async () => active, refresh: async () => {}, sleep: async () => {}, fetchImpl: async (url, init) => {
    if (String(url).includes('/v1/messages')) { adapterCalls.push({ url: String(url), auth: init.headers.Authorization }); return new Response(sse, { headers: { 'content-type': 'text/event-stream' } }) }
    return fetcher(url, init)
  } })
  const chunks = []
  for await (const chunk of adapter.stream({ model: 'GLM-5.3', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] })) chunks.push(chunk)
  assert.ok(chunks.some(c => c.type === 'text-delta' && c.text === 'ok'))
  assert.equal(new URL(adapterCalls[0].url).host, 'open.bigmodel.cn')
  assert.match(adapterCalls[0].auth, /^Bearer project-/)
  assert.equal(active.coding_plan_location, undefined, 'old credential is not mutated')
  let systemPayload
  const systemAdapter = new ZcodeAdapter({ credentialRef: 'fixture', resolveCredential: async () => account('bigmodel', 'system'), refresh: async () => {}, fetchImpl: async (url, init) => {
    systemPayload = JSON.parse(init.body)
    return new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
  } })
  for await (const _ of systemAdapter.stream({ model: 'GLM-5.4', system: 'caller rules', messages: [
    { role: 'system', content: [{ type: 'text', text: 'system only rules' }] },
    { role: 'user', content: [{ type: 'text', text: 'hello' }] },
  ] })) {}
  assert.ok(systemPayload.system.some(block => block.text.includes('caller rules') && block.text.includes('system only rules')))
  assert.ok(!systemPayload.messages.some(message => JSON.stringify(message.content).includes('system only rules')), 'system instructions must not become user messages')
  for await (const _ of systemAdapter.stream({ model: 'GLM-5.4', messages: [
    { role: 'user', content: [{ type: 'text', text: 'run tool' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call-error', name: 'fixture', arguments: '{}' }] },
    { role: 'tool', toolCallId: 'call-error', isError: true, content: [{ type: 'text', text: 'permission denied' }] },
  ] })) {}
  const toolResult = systemPayload.messages.flatMap(message => Array.isArray(message.content) ? message.content : []).find(block => block.type === 'tool_result')
  assert.equal(toolResult?.is_error, true, 'failed tool results need the Anthropic error flag')
  for await (const _ of systemAdapter.stream({ model: 'GLM-5.4', messages: [
    { role: 'user', content: [{ type: 'text', text: 'run tool' }] },
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call-legacy', name: 'fixture', arguments: '{}' }] },
    { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call-legacy', isError: true, content: [{ type: 'text', text: 'failed' }] }] },
  ] })) {}
  assert.equal(systemPayload.messages.flatMap(message => Array.isArray(message.content) ? message.content : []).find(block => block.type === 'tool_result')?.is_error, true)

  // Shared model starts on free quota, then falls back to the discovered plan on 429/1005.
  const fallbackUrls = []
  const fallbackAdapter = new ZcodeAdapter({ credentialRef: 'fixture', resolveCredential: async () => account('bigmodel', 'fallback'), refresh: async () => {}, sleep: async () => {}, fetchImpl: async (url, init) => {
    if (String(url).includes('/v1/messages')) {
      fallbackUrls.push(String(url))
      if (String(url).includes('zcode.z.ai')) return Response.json({ code: 1005, message: 'quota' }, { status: 429 })
      return new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
    }
    return fetcher(url, init)
  } })
  const fallbackChunks = []
  for await (const chunk of fallbackAdapter.stream({ model: 'GLM-5.3-Flash', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] })) fallbackChunks.push(chunk)
  assert.ok(fallbackChunks.some(c => c.type === 'text-delta' && c.text === 'ok'))
  assert.deepEqual(fallbackUrls.map(url => new URL(url).host), ['zcode.z.ai', 'open.bigmodel.cn'])
  const fallbackLimits = []
  const oneAccount = account('bigmodel', 'one-account')
  const oneAccountAdapter = new ZcodeAdapter({ credentialRef: 'fixture', resolveCredential: async () => oneAccount, currentAccountId: () => 'only-account', refresh: async () => {}, sleep: async () => {},
    accountPool: { updateModelRateLimit: async (...args) => fallbackLimits.push(args), getAvailableAccount: async () => null },
    fetchImpl: async (url, init) => {
      if (String(url).includes('/v1/messages')) {
        if (String(url).includes('zcode.z.ai')) return Response.json({ code: 1005, message: 'quota' }, { status: 429 })
        return new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
      }
      return fetcher(url, init)
    },
  })
  for await (const _ of oneAccountAdapter.stream({ model: 'GLM-5.3-Flash', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] })) {}
  assert.equal(fallbackLimits.length, 0, 'a successful paid fallback must not lock the whole account model for the day')

  const quotaCalls = [], limits = []
  const switched = account('bigmodel', 'quota-B')
  const switchQuotaAdapter = new ZcodeAdapter({
    credentialRef: 'fixture', resolveCredential: async () => account('bigmodel', 'quota-A'), currentAccountId: () => 'A', refresh: async () => {}, sleep: async () => {},
    accountPool: { updateModelRateLimit: async (...args) => limits.push(args), getAvailableAccount: async () => ({ entry: { id: 'B' }, credential: switched }) },
    fetchImpl: async (url, init) => {
      quotaCalls.push(init.headers.Authorization)
      if (init.headers.Authorization === 'Bearer jwt-quota-A') return Response.json({ code: 1005, message: 'quota' }, { status: 429 })
      assert.equal(init.headers.Authorization, 'Bearer jwt-quota-B')
      return new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
    },
  })
  for await (const _ of switchQuotaAdapter.stream({ model: 'GLM-5.3-Flash', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] })) {}
  assert.deepEqual(quotaCalls, ['Bearer jwt-quota-A', 'Bearer jwt-quota-B'])
  assert.equal(limits[0][0], 'A')
  const preservedLimits = []
  const paidAndFree = { ...account('bigmodel', 'has-paid'), coding_plan_key_bigmodel: 'fixture-existing-plan' }
  const paidSwitch = new ZcodeAdapter({ credentialRef: 'fixture', resolveCredential: async () => paidAndFree, currentAccountId: () => 'paid-A', refresh: async () => {}, sleep: async () => {},
    accountPool: { updateModelRateLimit: async (...args) => preservedLimits.push(args), getAvailableAccount: async () => ({ entry: { id: 'B' }, credential: switched }) },
    fetchImpl: async (url, init) => init.headers.Authorization === 'Bearer jwt-has-paid'
      ? Response.json({ code: 1005, message: 'quota' }, { status: 429 })
      : new Response(sse, { headers: { 'content-type': 'text/event-stream' } }),
  })
  for await (const _ of paidSwitch.stream({ model: 'GLM-5.3-Flash', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] })) {}
  assert.equal(preservedLimits.length, 0, 'free quota must not lock a paid-capable account while switching')
  for (const code of [3008, 3009, 3010]) {
    assert.equal(isZcodeConcurrencyLimited(429, JSON.stringify({ error: { code } })), true, `concurrency code ${code}`)
    let callsForCap = 0
    const capAdapter = new ZcodeAdapter({ credentialRef: 'fixture', resolveCredential: async () => account('bigmodel', `cap-${code}`), refresh: async () => {}, sleep: async () => {}, fetchImpl: async () => {
      if (++callsForCap === 1) return Response.json({ error: { code } }, { status: 429 })
      return new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
    } })
    for await (const _ of capAdapter.stream({ model: 'GLM-5.3-Flash', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] })) {}
    assert.equal(callsForCap, 2, `transient concurrency ${code} should retry`)
  }
  assert.equal(isZcodeConcurrencyLimited(429, '{"error":{"code":1005}}'), false)

  mode = 'disabled'
  const failedLimits = []
  const failedFallback = new ZcodeAdapter({ credentialRef: 'fixture', resolveCredential: async () => account('bigmodel', 'disabled-fallback'), currentAccountId: () => 'disabled-account', refresh: async () => {}, sleep: async () => {}, accountPool: { updateModelRateLimit: async (...args) => failedLimits.push(args), getAvailableAccount: async () => null }, fetchImpl: async (url, init) => {
    if (String(url).includes('/v1/messages')) {
      assert.ok(String(url).includes('zcode.z.ai'), 'disabled token must never reach model service')
      return Response.json({ code: 1005, message: 'quota' }, { status: 429 })
    }
    return fetcher(url, init)
  } })
  await assert.rejects(async () => { for await (const _ of failedFallback.stream({ model: 'GLM-5.3-Flash', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] })) {} })
  assert.equal(failedLimits.length, 1, 'an exhausted account is marked when fallback fails')
  mode = 'token'

  // Real login saves only location and business sign-in; no temporary token is requested on login.
  const store = new Map(), writes = []
  const auth = new ZcodeAuth({ provide() {}, credentials: { set: async (ref, value) => { store.set(ref, value); writes.push({ ref, value: JSON.parse(value) }) } } }, { fetchImpl: async (url, init) => {
    if (String(url).endsWith('/oauth/cli/init')) return Response.json({ data: { flow_id: 'f', authorize_url: 'https://example.invalid/', expires_at: 0, poll_interval_sec: 1 } })
    if (String(url).includes('/oauth/cli/poll/')) return Response.json({ code: 0, data: { status: 'ready', token: 'jwt-login', user: { user_id: 'fixture-user', name: 'fixture' }, bigmodel: { access_token: 'oauth-login' } } })
    return fetcher(url, init)
  } })
  before = tokenCount
  const login = await auth.startLogin({ refName: 'fixture-new' })
  const done = await login.result
  assert.equal(tokenCount, before)
  assert.equal(done.credential.coding_plan_location.site, 'bigmodel')
  assert.equal(writes[0].value.coding_plan_key_bigmodel, undefined)
  assert.equal(JSON.stringify(writes).includes('project-'), false)

  // Two separate account refs, switching, and deleting/re-adding while the old request is in flight.
  let serial = 0
  const multiStore = new Map(), multiWrites = []
  const multiAuth = new ZcodeAuth({ provide() {}, credentials: { set: async (ref, value) => { multiStore.set(ref, value); multiWrites.push(ref) } } }, { fetchImpl: async (url, init) => {
    const u = new URL(url)
    if (u.pathname.endsWith('/oauth/cli/init')) return Response.json({ data: { flow_id: `flow-${++serial}`, authorize_url: 'https://example.invalid/', expires_at: 0, poll_interval_sec: 1 } })
    if (u.pathname.includes('/oauth/cli/poll/')) {
      const id = u.pathname.split('/').at(-1)
      return Response.json({ code: 0, data: { status: 'ready', token: `jwt-${id}`, user: { user_id: id, name: id }, bigmodel: { access_token: `oauth-${id}` } } })
    }
    return fetcher(url, init)
  } })
  const [loginA, loginB] = await Promise.all([multiAuth.startLogin({ refName: 'account-a' }), multiAuth.startLogin({ refName: 'account-b' })])
  const [a, b] = await Promise.all([loginA.result, loginB.result])
  assert.notEqual(a.credential.zcode_jwt, b.credential.zcode_jwt)
  assert.equal(multiStore.size, 2)
  let releaseOld, startedOld
  const oldStarted = new Promise(r => { startedOld = r })
  const oldHeld = new Promise(r => { releaseOld = r })
  const oldPending = transport.resolveCodingPlanCredential(a.credential, async () => {
    startedOld(); await oldHeld
    return Response.json({ code: 200, data: { accessToken: 'old-in-flight', expiresIn: 3600 } })
  })
  await oldStarted
  multiStore.delete('account-a')
  const relogin = await multiAuth.startLogin({ refName: 'account-a' })
  const fresh = await relogin.result
  const storedAfterLogin = multiStore.get('account-a')
  const writesBeforeOldCompletes = multiWrites.length
  releaseOld(); await oldPending
  assert.equal(multiStore.get('account-a'), storedAfterLogin)
  assert.equal(multiWrites.length, writesBeforeOldCompletes, 'late token cannot write deleted or new account')
  assert.notEqual(fresh.credential.zcode_jwt, a.credential.zcode_jwt)
  assert.equal(JSON.parse(multiStore.get('account-b')).zcode_jwt, b.credential.zcode_jwt)

  let selected = a.credential
  const seen = []
  const switchAdapter = new ZcodeAdapter({ credentialRef: 'fixture', resolveCredential: async () => selected, refresh: async () => {}, sleep: async () => {}, fetchImpl: async (url, init) => {
    if (String(url).includes('/v1/messages')) { seen.push(init.headers.Authorization); return new Response(sse, { headers: { 'content-type': 'text/event-stream' } }) }
    return fetcher(url, init)
  } })
  const request = { model: 'GLM-5.3', messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] }
  for await (const _ of switchAdapter.stream(request)) { /* consume */ }
  selected = b.credential
  for await (const _ of switchAdapter.stream(request)) { /* consume */ }
  assert.notEqual(seen[0], seen[1], 'switching accounts uses each account token')

  // A stream cancelled while a token is in flight never sends the model request.
  let cancelStart, cancelRelease, sent = false
  const cancelBegan = new Promise(r => { cancelStart = r }), cancelHeld = new Promise(r => { cancelRelease = r })
  const cancelAccount = { ...fresh.credential, zcode_jwt: 'cancel-unique', coding_plan_business_token: 'cancel-unique' }
  const cancelAdapter = new ZcodeAdapter({ credentialRef: 'fixture', resolveCredential: async () => cancelAccount, refresh: async () => {}, fetchImpl: async url => {
    if (String(url).includes('/v1/messages')) { sent = true; throw Error('unexpected model request') }
    cancelStart(); await cancelHeld
    return Response.json({ code: 200, data: { accessToken: 'late', expiresIn: 3600 } })
  } })
  const abort = new AbortController()
  const work = (async () => { for await (const _ of cancelAdapter.stream({ ...request, signal: abort.signal })) {} })()
  await cancelBegan; abort.abort(new Error('cancelled stream'))
  await assert.rejects(work)
  cancelRelease()
  assert.equal(sent, false)
  const alreadyAborted = new AbortController()
  alreadyAborted.abort(new Error('cancelled before start'))
  let premature = 0
  const preCancelledAdapter = new ZcodeAdapter({ credentialRef: 'fixture', resolveCredential: async () => { premature++; return active }, refresh: async () => {}, fetchImpl: async () => { premature++; throw Error('unexpected request') } })
  await assert.rejects(async () => { for await (const _ of preCancelledAdapter.stream({ ...request, signal: alreadyAborted.signal })) {} })
  assert.equal(premature, 0, 'already cancelled request must not resolve an account or call the network')
  // A no-proxy outlet must keep login and inference on the injected direct fetch.
  const { createChannelFetch } = await import('../vendor/channel-pack/src/channel-fetch.ts')
  const directCalls = []
  let systemProxyReads = 0
  const direct = createChannelFetch({ environment: {}, platform: 'win32', readSystemProxy: async () => { systemProxyReads++; return '' }, fetchImpl: async (url, init) => {
    assert.equal(init.dispatcher, undefined, 'direct path must not require a proxy dispatcher')
    directCalls.push(String(url))
    if (String(url).endsWith('/oauth/cli/init')) return Response.json({ data: { flow_id: 'direct-flow', authorize_url: 'https://example.invalid/', expires_at: 0, poll_interval_sec: 1 } })
    if (String(url).includes('/oauth/cli/poll/')) return Response.json({ code: 0, data: { status: 'ready', token: 'jwt-direct-login', user: { user_id: 'fixture-direct', name: 'fixture' }, bigmodel: { access_token: 'oauth-direct-login' } } })
    if (String(url).includes('/v1/messages')) {
      assert.equal(init.headers['x-api-key'], init.headers.Authorization.slice(7))
      return new Response(sse, { headers: { 'content-type': 'text/event-stream' } })
    }
    return fetcher(url, init)
  } })
  const directAccount = account('bigmodel', 'direct')
  const directAdapter = new ZcodeAdapter({ credentialRef: 'fixture', resolveCredential: async () => directAccount, refresh: async () => {}, sleep: async () => {}, fetchImpl: direct.fetch })
  for await (const _ of directAdapter.stream(request)) {}
  assert.ok(directCalls.some(url => url.includes('bigmodel.cn/api/biz/')))
  assert.ok(directCalls.some(url => url.includes('open.bigmodel.cn/api/anthropic/v1/messages')))
  let directSaved = 0
  const directAuth = new ZcodeAuth({ provide() {}, credentials: { set: async () => { directSaved++ } } }, { fetchImpl: direct.fetch })
  const directLogin = await directAuth.startLogin({ refName: 'direct-ref' })
  await directLogin.result
  assert.equal(directSaved, 1)
  assert.ok(directCalls.some(url => url.includes('/oauth/cli/poll/')))
  assert.ok(systemProxyReads > 0, 'Windows direct-path test must inspect the no-proxy system setting')
  await direct.close()
  // Closing a pending login interrupts an in-flight poll and must not save credentials.
  let polling, writesAfterClose = 0
  const pollingStarted = new Promise(r => { polling = r })
  const closableAuth = new ZcodeAuth({ provide() {}, credentials: { set: async () => { writesAfterClose++ } } }, { fetchImpl: async (url, init) => {
    if (String(url).endsWith('/oauth/cli/init')) return Response.json({ data: { flow_id: 'cancel-flow', authorize_url: 'https://example.invalid/', expires_at: 0, poll_interval_sec: 1 } })
    polling()
    return await new Promise((resolve, reject) => {
      if (init.signal.aborted) reject(init.signal.reason)
      else init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
    })
  } })
  const closable = await closableAuth.startLogin({ refName: 'closed-login' })
  await pollingStarted
  assert.equal(typeof closable.close, 'function')
  closable.close()
  await assert.rejects(closable.result)
  assert.equal(writesAfterClose, 0)
  let planStarted, planWrites = 0
  const planBegan = new Promise(r => { planStarted = r })
  const planAuth = new ZcodeAuth({ provide() {}, credentials: { set: async () => { planWrites++ } } }, { fetchImpl: async (url, init) => {
    if (String(url).endsWith('/oauth/cli/init')) return Response.json({ data: { flow_id: 'plan-flow', authorize_url: 'https://example.invalid/', expires_at: 0, poll_interval_sec: 1 } })
    if (String(url).includes('/oauth/cli/poll/')) return Response.json({ code: 0, data: { status: 'ready', token: 'jwt-plan-close', user: { user_id: 'fixture-plan', name: 'fixture' }, bigmodel: { access_token: 'oauth-plan-close' } } })
    planStarted()
    return await new Promise((resolve, reject) => {
      if (init.signal.aborted) reject(init.signal.reason)
      else init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true })
    })
  } })
  const planLogin = await planAuth.startLogin({ refName: 'closed-plan-login' })
  await planBegan
  planLogin.close()
  await assert.rejects(planLogin.result)
  assert.equal(planWrites, 0)
  let releaseLatePoll, latePollStarted, lateWrites = 0
  const latePollBegan = new Promise(r => { latePollStarted = r }), latePoll = new Promise(r => { releaseLatePoll = r })
  const lateAuth = new ZcodeAuth({ provide() {}, credentials: { set: async () => { lateWrites++ } } }, { fetchImpl: async url => {
    if (String(url).endsWith('/oauth/cli/init')) return Response.json({ data: { flow_id: 'late-flow', authorize_url: 'https://example.invalid/', expires_at: 0, poll_interval_sec: 1 } })
    latePollStarted(); await latePoll
    return Response.json({ code: 0, data: { status: 'ready', token: 'late-jwt', user: { user_id: 'late-user' }, bigmodel: { access_token: 'late-oauth' } } })
  } })
  const lateLogin = await lateAuth.startLogin({ refName: 'late-login' })
  await latePollBegan
  await lateLogin.close()
  releaseLatePoll()
  await assert.rejects(lateLogin.result)
  assert.equal(lateWrites, 0, 'late network response after close must not save')
  // If cancellation races an already-started credential write, close waits for it.
  let releaseWrite, writeStarted
  const writeBegan = new Promise(r => { writeStarted = r }), heldWrite = new Promise(r => { releaseWrite = r })
  const savingAuth = new ZcodeAuth({ provide() {}, credentials: { set: async () => { writeStarted(); await heldWrite } } }, { fetchImpl: async (url, init) => {
    if (String(url).endsWith('/oauth/cli/init')) return Response.json({ data: { flow_id: 'write-flow', authorize_url: 'https://example.invalid/', expires_at: 0, poll_interval_sec: 1 } })
    if (String(url).includes('/oauth/cli/poll/')) return Response.json({ code: 0, data: { status: 'ready', token: 'jwt-write', user: { user_id: 'fixture-write', name: 'fixture' }, bigmodel: { access_token: 'oauth-write' } } })
    return fetcher(url, init)
  } })
  const savingLogin = await savingAuth.startLogin({ refName: 'saving-login' })
  await writeBegan
  let closed = false
  const closing = Promise.resolve(savingLogin.close()).then(() => { closed = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(closed, false, 'close must wait for an in-flight credential write')
  releaseWrite()
  await closing
  await assert.rejects(savingLogin.result)
  let releaseBlockedWrite, blockedStarted
  const blockedBegan = new Promise(r => { blockedStarted = r }), blockedWrite = new Promise(r => { releaseBlockedWrite = r })
  const blockedAuth = new ZcodeAuth({ provide() {}, credentials: { set: async () => { blockedStarted(); await blockedWrite } } }, { fetchImpl: async (url, init) => {
    if (String(url).endsWith('/oauth/cli/init')) return Response.json({ data: { flow_id: 'blocked-flow', authorize_url: 'https://example.invalid/', expires_at: 0, poll_interval_sec: 1 } })
    if (String(url).includes('/oauth/cli/poll/')) return Response.json({ code: 0, data: { status: 'ready', token: 'jwt-blocked', user: { user_id: 'fixture-blocked', name: 'fixture' }, bigmodel: { access_token: 'oauth-blocked' } } })
    return fetcher(url, init)
  } })
  const blockedLogin = await blockedAuth.startLogin({ refName: 'blocked-login' })
  await blockedBegan
  await assert.rejects(blockedLogin.close(), /尚未安全结束/, 'close must fail within a bounded interval if storage hangs')
  releaseBlockedWrite()
  await assert.rejects(blockedLogin.result)
  // Anthropic can finish a no-argument tool without any input_json_delta.
  const { consumeAnthropicSse } = await import('../vendor/channel-pack/src/zcode-anthropic.ts')
  const events = [
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool-empty', name: 'clock', input: {} } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 2 } },
    { type: 'message_stop' },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('')
  const toolChunks = []
  for await (const chunk of consumeAnthropicSse(new Response(events).body, { label: 'zcode', model: 'GLM-5.3' })) toolChunks.push(chunk)
  assert.ok(toolChunks.some(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call' && chunk.block.id === 'tool-empty' && chunk.block.name === 'clock'))
  assert.equal(toolChunks.find(chunk => chunk.type === 'block-end').block.arguments, '{}')
  const toolWithArgs = [
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tool-write', name: 'write', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '"demo"}' } },
    { type: 'content_block_stop', index: 0 },
    { type: 'message_stop' },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('')
  const completedTool = []
  for await (const chunk of consumeAnthropicSse(new Response(toolWithArgs).body, { label: 'zcode', model: 'GLM-5.3' })) completedTool.push(chunk)
  assert.equal(completedTool.find(chunk => chunk.type === 'block-end').block.arguments, '{"path":"demo"}')
  assert.equal(completedTool.filter(chunk => chunk.type === 'block-start').length, 1)
  const errorEvent = new Response('event: error\ndata: {"type":"error","error":{"type":"api_error","message":"fixture"}}\n\n').body
  await assert.rejects(async () => { for await (const _ of consumeAnthropicSse(errorEvent, { label: 'zcode', model: 'GLM-5.3' })) {} })
  const abortTool = new AbortController(), interrupted = []
  const unfinished = [
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 't', name: 'write', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"path":' } },
  ].map(event => `data: ${JSON.stringify(event)}\n\n`).join('')
  const neverFinishes = new ReadableStream({ start(c) { c.enqueue(new TextEncoder().encode(unfinished)) } })
  await assert.rejects(async () => {
    for await (const chunk of consumeAnthropicSse(neverFinishes, { label: 'zcode', model: 'GLM-5.3', signal: abortTool.signal })) {
      interrupted.push(chunk)
      if (chunk.type === 'tool-call-delta') abortTool.abort(new Error('tool interrupted'))
    }
  })
  assert.ok(!interrupted.some(chunk => chunk.type === 'block-end' || chunk.type === 'finish'), 'cancelled partial tool call must not finish')
  console.log('ZCode temporary tokens: two sites, refusal, copy, expiry, errors, concurrency, cancellation, old account and login passed')
} finally { Date.now = realNow; hooks.deregister() }
