import { mkdtempSync, realpathSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
const isolatedState = mkdtempSync(join(realpathSync(tmpdir()), 'channel-state-'))
process.env.DSH_CHANNEL_PACK_STATE_DIR = isolatedState
process.on('exit', () => rmSync(isolatedState, { recursive: true, force: true }))
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import { get as httpGet, request as httpRequest } from 'node:http'
import ts from 'typescript'

const root = new URL('../vendor/channel-pack/src/', import.meta.url).href
const kernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
const llm = `data:text/javascript,${encodeURIComponent(`export * from ${JSON.stringify(kernel)}; export class LlmError extends Error { constructor(message, code, options) { super(message); this.code = code; this.status = options?.status; this.failure = options || {} } }`)}`
registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/dsh-llm') return { url: llm, shortCircuit: true }
    if (specifier.startsWith('@deepseek-ai/')) return { url: kernel, shortCircuit: true }
    if (context.parentURL?.startsWith(root) && specifier.endsWith('.js')) {
      const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href
      if (fs.existsSync(fileURLToPath(url))) return { url, shortCircuit: true }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url.startsWith(root) && url.endsWith('.ts')) return { format: 'module', shortCircuit: true, source: ts.transpileModule(fs.readFileSync(fileURLToPath(url), 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 } }).outputText }
    return next(url, context)
  },
})

const { LoomyAdapter, registerLoomyLlm, parseLoomyRemoteModels } = await import('../vendor/channel-pack/src/loomy-adapter.ts')
const { RaccoonAdapter, registerRaccoonLlm } = await import('../vendor/channel-pack/src/raccoon-adapter.ts')
const { RaccoonAuth, parseRaccoonModelCatalog } = await import('../vendor/channel-pack/src/raccoon-auth.ts')
const { LoomyAuth } = await import('../vendor/channel-pack/src/loomy-auth.ts')
const { startLoomyWechatLoginFlow } = await import('../vendor/channel-pack/src/loomy-wechat-login.ts')
const { startRaccoonLoginFlow } = await import('../vendor/channel-pack/src/raccoon-login-page.ts')
const { LOOMY } = await import('../vendor/channel-pack/src/loomy-product.ts')
const { observeStream } = await import('../vendor/channel-pack/src/account-health.ts')
const { createAccountHealth } = await import('../src/account-health.js')
const credential = { access_token: 'fixture', refresh_token: 'fixture', office_identity: 'fixture' }
const options = { model: 'fixture', messages: [{ role: 'user', content: 'hello' }] }
const collect = async it => { for await (const _ of it) {} }
const sse = value => new Response(`data: ${JSON.stringify(value)}\n\ndata: [DONE]\n\n`, { headers: { 'content-type': 'text/event-stream' } })
let failures = 0
async function test(name, fn) { try { const outcome = await fn(); console.log(outcome === 'known' ? 'KNOWN' : 'PASS', name) } catch (e) { failures++; console.error('FAIL', name, e.message) } }

for (const code of ['100002', '020002']) {
  for (const kind of ['json', 'sse']) await test(`Loomy ${kind} ${code}`, async () => {
    let refreshes = 0
    const adapter = new LoomyAdapter({ credentialRef: 'FIXTURE', resolveCredential: async () => credential, refresh: async () => { refreshes++; return credential }, fetchImpl: async () => kind === 'json' ? Response.json({ code, desc: '登录失效' }) : sse({ code, message: '登录失效' }) })
    await assert.rejects(collect(adapter.stream(options)), { code: 'AUTH' })
    assert.equal(refreshes, 0)
  })
}
for (const status of [401, 403]) await test(`Loomy proxy HTTP ${status}`, async () => {
  let refreshes = 0, calls = 0
  const adapter = new LoomyAdapter({ credentialRef: 'FIXTURE', resolveCredential: async () => credential, refresh: async () => { refreshes++; return credential }, fetchImpl: async () => { calls++; return new Response('proxy denied', { status }) } })
  await assert.rejects(collect(adapter.stream(options)), error => error.code !== 'AUTH')
  assert.equal(refreshes, 0); assert.equal(calls, 1)
})
await test('Loomy proxy refusal stays upstream in account health', async () => {
  const events = []
  const health = createAccountHealth({ emit: event => events.push(event), threshold: 0 })
  const adapter = new LoomyAdapter({ credentialRef: 'FIXTURE', resolveCredential: async () => credential, accountPool: { findAccountIdByCredential: async () => 'fixture-account' }, refresh: async () => assert.fail('unexpected refresh'), fetchImpl: async () => new Response('proxy denied', { status: 403 }) })
  await assert.rejects(collect(observeStream(health, 'loomy', 'fixture', undefined, () => adapter.stream(options))), { code: 'SERVER' })
  assert.equal(events.length, 1); assert.equal(events[0].kind, 'upstream')
})
for (const status of [401, 403]) await test(`Loomy HTTP ${status} with business code`, async () => {
  let refreshes = 0
  const adapter = new LoomyAdapter({ credentialRef: 'FIXTURE', resolveCredential: async () => credential, refresh: async () => { refreshes++; return credential }, fetchImpl: async () => Response.json({ code: '100002', desc: '登录失效' }, { status }) })
  await assert.rejects(collect(adapter.stream(options)), { code: 'AUTH' }); assert.equal(refreshes, 0)
})
await test('Loomy ordinary response and other business failure', async () => {
  let reply = sse({ code: '100002', choices: [{ delta: { content: 'hello' }, finish_reason: 'stop' }] })
  const adapter = new LoomyAdapter({ credentialRef: 'FIXTURE', resolveCredential: async () => credential, refresh: async () => assert.fail('unexpected refresh'), fetchImpl: async () => reply })
  await collect(adapter.stream(options))
  reply = Response.json({ code: '900000', message: 'other failure' })
  await assert.rejects(collect(adapter.stream(options)), { code: 'SERVER' })
})
await test('Loomy UTF-8 request as required by community fixture', async () => {
  let contentType
  const adapter = new LoomyAdapter({ credentialRef: 'FIXTURE', resolveCredential: async () => credential, refresh: async () => assert.fail('unexpected refresh'), fetchImpl: async (_url, init) => {
    contentType = new Headers(init.headers).get('content-type')
    return sse({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })
  } })
  await collect(adapter.stream({ ...options, messages: [{ role: 'user', content: '中文' }] }))
  assert.match(contentType, /charset\s*=\s*utf-8/i)
})
for (const model of ['deepseek-v4-flash', 'deepseek-v4-flash-0731', 'deepseek-v4-flash-1017', 'DeepSeek-V4.1-Flash']) {
  await test(`Loomy ${model} image format`, async () => {
    let body
    const adapter = new LoomyAdapter({ credentialRef: 'FIXTURE', resolveCredential: async () => credential, refresh: async () => credential,
      fetchRemoteModels: async () => [{ id: model, name: model, contextWindow: 1000, supportsImage: true, supportsThinking: false }],
      readImage: async () => ({ data: Buffer.from('ABC'), mediaType: 'image/png' }),
      fetchImpl: async (_url, init) => { body = JSON.parse(init.body); return sse({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }) },
    })
    await collect(adapter.stream({ model, messages: [{ role: 'user', content: [{ type: 'text', text: '看图' }, { type: 'image', attachment: { attachmentId: 'img-fixture' } }] }] }))
    const parts = body.messages[0].content
    const isOld = model === 'deepseek-v4-flash' || model === 'deepseek-v4-flash-0731'
    if (isOld) assert.match(JSON.stringify(parts), /<image_base64>data:image\/png;base64,QUJD<\/image_base64>/)
    else assert.ok(parts.some(part => part.type === 'image_url' && part.image_url.url === 'data:image/png;base64,QUJD'))
  })
}
for (const status of [400, 413, 422]) await test(`Loomy explicit context overflow HTTP ${status}`, async () => {
  const adapter = new LoomyAdapter({ credentialRef: 'FIXTURE', resolveCredential: async () => credential, refresh: async () => assert.fail('unexpected refresh'), fetchImpl: async () => Response.json({ error: { message: '内容太长，请缩短后重试' } }, { status }) })
  await assert.rejects(collect(adapter.stream(options)), { code: 'CONTEXT_WINDOW_EXCEEDED' })
})
for (const status of [400, 413, 422]) await test(`Loomy ordinary HTTP ${status} is not context overflow`, async () => {
  const adapter = new LoomyAdapter({ credentialRef: 'FIXTURE', resolveCredential: async () => credential, refresh: async () => assert.fail('unexpected refresh'), fetchImpl: async () => Response.json({ error: { message: 'invalid tool schema' } }, { status }) })
  await assert.rejects(collect(adapter.stream(options)), error => error.code !== 'CONTEXT_WINDOW_EXCEEDED')
})
await test('Raccoon bracketed restriction', async () => {
  let refreshes = 0, rotations = 0
  const adapter = new RaccoonAdapter({ credentialRef: 'FIXTURE', resolveCredential: async () => credential, refresh: async () => { refreshes++; return credential }, nextAccount: async () => { rotations++; return undefined }, fetchImpl: async () => Response.json({ error: { message: '账号暂时受限 [200109]' } }, { status: 429 }) })
  await assert.rejects(collect(adapter.stream(options)), { code: 'ACCOUNT_RESTRICTED' })
  assert.equal(refreshes, 0); assert.equal(rotations, 0)
})
await test('Raccoon request, success, restriction and ordinary 429', async () => {
  let sent, mode = 'ok', rotations = 0
  const adapter = new RaccoonAdapter({ credentialRef: 'FIXTURE', resolveCredential: async () => credential, refresh: async () => assert.fail('unexpected refresh'), nextAccount: async () => { rotations++; return undefined }, fetchImpl: async (url, init) => {
    sent = { url, init }
    if (mode === 'restricted') return Response.json({ code: 200109 }, { status: 429 })
    if (mode === 'rate') return Response.json({ error: { message: 'reference 200109' } }, { status: 429 })
    return sse({ choices: [{ delta: { content: '[200109]' }, finish_reason: 'stop' }] })
  } })
  await collect(adapter.stream({ ...options, system: 'system', maxTokens: 42 }))
  const body = JSON.parse(sent.init.body)
  assert.match(sent.url, /\/chat\/completions$/)
  assert.equal(sent.init.method, 'POST'); assert.equal(sent.init.headers.Authorization, 'Bearer fixture')
  assert.equal(body.model, 'fixture'); assert.equal(body.stream, true); assert.equal(body.max_tokens, 42); assert.equal(body.messages[0].role, 'system')
  mode = 'restricted'; await assert.rejects(collect(adapter.stream(options)), { code: 'ACCOUNT_RESTRICTED' }); assert.equal(rotations, 0)
  mode = 'rate'; await assert.rejects(collect(adapter.stream(options)), { code: 'RATE_LIMIT' }); assert.equal(rotations, 1)
})
for (const action of ['relogin', 'delete']) await test(`Raccoon ${action} while refresh in flight`, async () => {
  const store = new Map([['ACCOUNT_A', JSON.stringify({ access_token: 'old-a', refresh_token: 'old-refresh-a' })], ['ACCOUNT_B', JSON.stringify({ access_token: 'old-b', refresh_token: 'old-refresh-b' })]])
  let release, started
  const requested = new Promise(resolve => { started = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const ctx = { provide() {}, credentials: { resolve: async ref => store.has(ref) ? { value: store.get(ref) } : undefined, set: async (ref, value) => store.set(ref, value), unset: async ref => store.delete(ref) } }
  const auth = new RaccoonAuth(ctx, { fetcher: async url => {
    if (String(url).endsWith('/refresh')) { started(); await gate; return Response.json({ code: 0, data: { access_token: 'stale-renewal', refresh_token: 'stale-refresh' } }) }
    return Response.json({ code: 0, data: {} })
  } })
  const pending = auth.refreshAccountCredential('ACCOUNT_A')
  await requested
  if (action === 'relogin') await auth.persistLogin({ access_token: 'new-login', refresh_token: 'new-login-refresh', nickname: 'fixture', user_id: 'fixture', phone: 'fixture' }, { refName: 'ACCOUNT_A' })
  else await ctx.credentials.unset('ACCOUNT_A')
  release()
  await pending.catch(() => {})
  assert.equal(store.get('ACCOUNT_B'), JSON.stringify({ access_token: 'old-b', refresh_token: 'old-refresh-b' }))
  if (action === 'relogin') assert.equal(JSON.parse(store.get('ACCOUNT_A')).access_token, 'new-login')
  else assert.equal(store.has('ACCOUNT_A'), false)
})
await test('Raccoon concurrent renewal uses one upstream request', async () => {
  const store = new Map([['ACCOUNT_A', JSON.stringify({ access_token: 'old-a', refresh_token: 'old-refresh-a' })]])
  let calls = 0, release, started
  const requested = new Promise(resolve => { started = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const ctx = { provide() {}, credentials: { resolve: async ref => store.has(ref) ? { value: store.get(ref) } : undefined, set: async (ref, value) => store.set(ref, value) } }
  const auth = new RaccoonAuth(ctx, { fetcher: async () => { calls++; started(); await gate; return Response.json({ code: 0, data: { access_token: 'renewed', refresh_token: 'renewed-refresh' } }) } })
  const a = auth.refreshAccountCredential('ACCOUNT_A'), b = auth.refreshAccountCredential('ACCOUNT_A')
  await requested; await new Promise(resolve => setImmediate(resolve)); release()
  await Promise.all([a, b]); assert.equal(calls, 1)
})
await test('Raccoon new login does not wait for old renewal', async () => {
  const store = new Map([['ACCOUNT_A', JSON.stringify({ access_token: 'old', refresh_token: 'old-refresh' })]])
  let calls = 0, release, started
  const requested = new Promise(resolve => { started = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const ctx = { provide() {}, credentials: { resolve: async ref => store.has(ref) ? { value: store.get(ref) } : undefined, set: async (ref, value) => store.set(ref, value) } }
  const auth = new RaccoonAuth(ctx, { fetcher: async (_url, init) => {
    calls++; const token = JSON.parse(init.body).refresh_token
    if (token === 'old-refresh') { started(); await gate }
    return Response.json({ code: 0, data: { access_token: token + '-new', refresh_token: token + '-next' } })
  } })
  const old = auth.refreshAccountCredential('ACCOUNT_A').catch(() => {})
  await requested
  store.set('ACCOUNT_A', JSON.stringify({ access_token: 'new-login', refresh_token: 'new-refresh' }))
  const fresh = auth.refreshAccountCredential('ACCOUNT_A').catch(() => {})
  await new Promise(resolve => setImmediate(resolve))
  const concurrent = calls
  release(); await Promise.all([old, fresh])
  assert.equal(concurrent, 2); assert.equal(JSON.parse(store.get('ACCOUNT_A')).access_token, 'new-refresh-new')
})
await test('Raccoon default relogin keeps status clean when old refresh completes', async () => {
  const store = new Map()
  let release, started
  const requested = new Promise(resolve => { started = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const ctx = { provide() {}, credentials: { resolve: async ref => store.has(ref) ? { value: store.get(ref) } : undefined, set: async (ref, value) => store.set(ref, value), unset: async ref => store.delete(ref) } }
  const auth = new RaccoonAuth(ctx, { fetcher: async url => {
    if (String(url).endsWith('/refresh')) { started(); await gate; return Response.json({ code: 0, data: { access_token: 'stale', refresh_token: 'stale' } }) }
    return Response.json({ code: 0, data: {} })
  } })
  store.set(auth.credentialRefName, JSON.stringify({ access_token: 'old', refresh_token: 'old-refresh' }))
  const pending = auth.refresh().catch(() => {})
  await requested
  await auth.persistLogin({ access_token: 'new', refresh_token: 'new-refresh', nickname: 'fixture', user_id: 'fixture', phone: 'fixture' })
  release(); await pending
  assert.equal((await auth.status()).refreshError, undefined)
  assert.equal(JSON.parse(store.get(auth.credentialRefName)).access_token, 'new')
})
await test('Loomy old probe cannot update new login expiry', async () => {
  const store = new Map([['ACCOUNT_A', JSON.stringify({ access_token: 'old', expires_at: '1000000000000' })]])
  let release, started
  const requested = new Promise(resolve => { started = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const updates = []
  const ctx = { provide() {}, credentials: { resolve: async ref => store.has(ref) ? { value: store.get(ref) } : undefined, set: async (ref, value) => store.set(ref, value) } }
  const auth = new LoomyAuth(ctx, { fetcher: async () => { started(); await gate; return Response.json({ code: '000000', data: {} }) } })
  const pool = { updateAccount: async (...args) => updates.push(args) }
  const pending = auth.refreshAccountCredential('ACCOUNT_A', pool, 'a').catch(() => {})
  await requested
  store.set('ACCOUNT_A', JSON.stringify({ access_token: 'new', expires_at: '2000000000000' }))
  release(); await pending
  assert.deepEqual(updates, [])
})
await test('Raccoon old nickname repair cannot overwrite relogin', async () => {
  const store = new Map([['ACCOUNT_A', JSON.stringify({ access_token: 'old', refresh_token: 'old-refresh' })]])
  let release, started
  const requested = new Promise(resolve => { started = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const updates = []
  const ctx = { provide() {}, credentials: { resolve: async ref => store.has(ref) ? { value: store.get(ref) } : undefined, set: async (ref, value) => store.set(ref, value) } }
  const auth = new RaccoonAuth(ctx, { fetcher: async () => { started(); await gate; return Response.json({ code: 0, data: { id: 'old-user', phone: 'old-phone' } }) } })
  const pool = { listAccounts: async () => [{ id: 'a', nickname: 'old', credentialRef: 'ACCOUNT_A' }], updateAccount: async (...args) => updates.push(args) }
  const pending = auth.repairAccountNicknames(pool, () => 'old-nickname')
  await requested
  store.set('ACCOUNT_A', JSON.stringify({ access_token: 'new', refresh_token: 'new-refresh' }))
  release(); await pending
  assert.equal(JSON.parse(store.get('ACCOUNT_A')).access_token, 'new'); assert.deepEqual(updates, [])
})
await test('Raccoon expiry sync skips a newer login after renewal', async () => {
  const store = new Map([['ACCOUNT_A', JSON.stringify({ access_token: 'old', refresh_token: 'old-refresh' })]])
  const updates = []
  const ctx = { provide() {}, credentials: { resolve: async ref => store.has(ref) ? { value: store.get(ref) } : undefined, set: async (ref, value) => { store.set(ref, value); store.set(ref, JSON.stringify({ access_token: 'new-login', refresh_token: 'new-refresh' })) } } }
  const auth = new RaccoonAuth(ctx, { fetcher: async () => Response.json({ code: 0, data: { access_token: 'renewed', refresh_token: 'renewed-refresh' } }) })
  await auth.refreshAccountCredential('ACCOUNT_A', { updateAccount: async (...args) => updates.push(args) }, 'a')
  assert.deepEqual(updates, [])
})
await test('Raccoon metadata update does not discard rotating token', async () => {
  const store = new Map([['ACCOUNT_A', JSON.stringify({ access_token: 'old', refresh_token: 'old-refresh' })]])
  let release, started
  const requested = new Promise(resolve => { started = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const ctx = { provide() {}, credentials: { resolve: async ref => store.has(ref) ? { value: store.get(ref) } : undefined, set: async (ref, value) => store.set(ref, value) } }
  const auth = new RaccoonAuth(ctx, { fetcher: async () => { started(); await gate; return Response.json({ code: 0, data: { access_token: 'rotated-access', refresh_token: 'rotated-refresh' } }) } })
  const pending = auth.refreshAccountCredential('ACCOUNT_A')
  await requested
  store.set('ACCOUNT_A', JSON.stringify({ access_token: 'old', refresh_token: 'old-refresh', phone: 'fixture-phone' }))
  release(); await pending
  const saved = JSON.parse(store.get('ACCOUNT_A'))
  assert.equal(saved.access_token, 'rotated-access'); assert.equal(saved.refresh_token, 'rotated-refresh'); assert.equal(saved.phone, 'fixture-phone')
})
await test('Raccoon same-token metadata change coalesces concurrent renewal', async () => {
  const store = new Map([['ACCOUNT_A', JSON.stringify({ access_token: 'old', refresh_token: 'old-refresh' })]])
  let release, started, calls = 0
  const requested = new Promise(resolve => { started = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const ctx = { provide() {}, credentials: { resolve: async ref => store.has(ref) ? { value: store.get(ref) } : undefined, set: async (ref, value) => store.set(ref, value) } }
  const auth = new RaccoonAuth(ctx, { fetcher: async () => { calls++; started(); await gate; return Response.json({ code: 0, data: { access_token: 'rotated', refresh_token: 'rotated-refresh' } }) } })
  const first = auth.refreshAccountCredential('ACCOUNT_A'); await requested
  store.set('ACCOUNT_A', JSON.stringify({ access_token: 'old', refresh_token: 'old-refresh', phone: 'fixture-phone' }))
  const second = auth.refreshAccountCredential('ACCOUNT_A'); await new Promise(resolve => setImmediate(resolve))
  release(); await Promise.all([first, second]); assert.equal(calls, 1)
  assert.equal(JSON.parse(store.get('ACCOUNT_A')).phone, 'fixture-phone')
})
await test('Raccoon retains a rotated token when credential storage temporarily fails', async () => {
  const store = new Map([['ACCOUNT_A', JSON.stringify({ access_token: 'old', refresh_token: 'old-refresh' })]])
  let writes = 0, calls = 0, failWrites = true
  const ctx = { provide() {}, credentials: { resolve: async ref => store.has(ref) ? { value: store.get(ref) } : undefined, set: async (ref, value) => { writes++; if (failWrites) throw new Error('fixture storage unavailable'); store.set(ref, value) } } }
  const auth = new RaccoonAuth(ctx, { fetcher: async () => { calls++; return calls === 1 ? Response.json({ code: 0, data: { access_token: 'rotated', refresh_token: 'rotated-refresh' } }) : Response.json({ code: 200003, message: 'spent token' }, { status: 401 }) } })
  await assert.rejects(auth.refreshAccountCredential('ACCOUNT_A'))
  failWrites = false
  await auth.refreshAccountCredential('ACCOUNT_A')
  assert.equal(calls, 1); assert.equal(JSON.parse(store.get('ACCOUNT_A')).refresh_token, 'rotated-refresh'); assert.ok(writes >= 2)
})
await test('Raccoon accepts a completed write whose acknowledgement failed', async () => {
  const store = new Map([['ACCOUNT_A', JSON.stringify({ access_token: 'old', refresh_token: 'old-refresh' })]])
  let writes = 0
  const ctx = { provide() {}, credentials: { resolve: async ref => store.has(ref) ? { value: store.get(ref) } : undefined, set: async (ref, value) => { writes++; store.set(ref, value); throw new Error('fixture acknowledgement lost') } } }
  const auth = new RaccoonAuth(ctx, { fetcher: async () => Response.json({ code: 0, data: { access_token: 'rotated', refresh_token: 'rotated-refresh' } }) })
  await auth.refreshAccountCredential('ACCOUNT_A')
  assert.equal(writes, 1); assert.equal(JSON.parse(store.get('ACCOUNT_A')).refresh_token, 'rotated-refresh')
})
await test('Raccoon retains rotated token when post-refresh credential read fails', async () => {
  const store = new Map([['ACCOUNT_A', JSON.stringify({ access_token: 'old', refresh_token: 'old-refresh' })]])
  let reads = 0, calls = 0
  const ctx = { provide() {}, credentials: { resolve: async ref => { reads++; if (reads === 2) throw new Error('fixture read unavailable'); return store.has(ref) ? { value: store.get(ref) } : undefined }, set: async (ref, value) => store.set(ref, value) } }
  const auth = new RaccoonAuth(ctx, { fetcher: async () => { calls++; return calls === 1 ? Response.json({ code: 0, data: { access_token: 'rotated', refresh_token: 'rotated-refresh' } }) : Response.json({ code: 200003 }, { status: 401 }) } })
  await assert.rejects(auth.refreshAccountCredential('ACCOUNT_A'))
  await auth.refreshAccountCredential('ACCOUNT_A')
  assert.equal(calls, 1); assert.equal(JSON.parse(store.get('ACCOUNT_A')).refresh_token, 'rotated-refresh')
})
for (const [name, Auth] of [['loomy', LoomyAuth], ['raccoon', RaccoonAuth]]) {
  await test(`${name} simulated login, add, logout and relogin isolate stored accounts`, async () => {
    const store = new Map()
    const ctx = { provide() {}, credentials: { resolve: async ref => store.has(ref) ? { value: store.get(ref) } : undefined, set: async (ref, value) => store.set(ref, value), unset: async ref => store.delete(ref) } }
    const auth = new Auth(ctx, { fetcher: async () => Response.json({ code: name === 'loomy' ? '000000' : 0, data: {} }) })
    const login = async (token, refName) => name === 'loomy'
      ? auth.persistWechatLogin({ session: token, userid: 'fixture', phone: 'fixture' }, refName ? { refName } : {})
      : auth.persistLogin({ access_token: token, refresh_token: 'refresh-' + token, nickname: 'fixture', user_id: 'fixture', phone: 'fixture' }, refName ? { refName } : {})
    await login('default-old'); await login('account-a', 'ACCOUNT_A'); await login('account-b', 'ACCOUNT_B')
    assert.equal((await auth.status()).configured, true)
    await auth.logout(); assert.equal((await auth.status()).configured, false)
    assert.equal(JSON.parse(store.get('ACCOUNT_A')).access_token, 'account-a')
    await ctx.credentials.unset('ACCOUNT_A')
    await login('default-new'); await login('account-a-new', 'ACCOUNT_A')
    assert.equal(JSON.parse(store.get('ACCOUNT_A')).access_token, 'account-a-new')
    assert.equal(JSON.parse(store.get('ACCOUNT_B')).access_token, 'account-b')
    assert.equal(JSON.parse(store.get(auth.credentialRefName)).access_token, 'default-new')
  })
}
await test('catalog shape and declared context and image capabilities', async () => {
  const loomy = parseLoomyRemoteModels({ data: [{ id: 'test-model', type: 'chat', context_length: 16000, capabilities: { input_modalities: ['text', 'image'], reasoning: true }, reasoning_efforts: ['low', 'high'] }, { id: 'image-model', type: 'image' }] })
  assert.equal(loomy.length, 1); assert.equal(loomy[0].contextWindow, 16000); assert.equal(loomy[0].supportsImage, true)
  const raccoon = parseRaccoonModelCatalog({ code: 0, data: { categories: [{ type: 'chat', models: [{ name: 'test-model', visible: true, tags: ['vision'], params: { context_window: 16000, max_tokens: 2000 } }, { name: 'hidden', visible: false }] }] } })
  assert.equal(raccoon.length, 1); assert.equal(raccoon[0].contextWindow, 16000); assert.equal(raccoon[0].maxTokens, 2000); assert.equal(raccoon[0].supportsImage, true)
})
await test('Loomy catalog explicit vision and alternate context', async () => {
  const entries = parseLoomyRemoteModels({ data: [{ id: 'vision', type: 'chat', context_window: 64000, capabilities: { vision: true } }, { id: 'no-vision', type: 'chat', capabilities: { vision: false, input_modalities: ['text', 'image'] } }] })
  assert.equal(entries[0].contextWindow, 64000); assert.equal(entries[0].supportsImage, true); assert.equal(entries[1].supportsImage, false)
  const adapter = new LoomyAdapter({ credentialRef: 'FIXTURE', resolveCredential: async () => credential, refresh: async () => credential, fetchRemoteModels: async () => entries })
  const model = await adapter.resolveModel('loomy', 'vision')
  assert.equal(model.context.contextWindow, 64000); assert.ok(model.inputModalities.includes('image'))
})
for (const [name, Adapter] of [['loomy', LoomyAdapter], ['raccoon', RaccoonAdapter]]) await test(`${name} catalog failure retains fallback`, async () => {
  const adapter = new Adapter({ credentialRef: 'FIXTURE', resolveCredential: async () => credential, refresh: async () => credential, fetchRemoteModels: async () => { throw new Error('fixture offline') } })
  assert.ok((await adapter.listModels(name)).length > 0)
})
for (const [name, register] of [['loomy', registerLoomyLlm], ['raccoon', registerRaccoonLlm]]) {
  await test(`${name} registered entry concurrent accounts and tool stream`, async () => {
    const sent = []
    let mounted
    const ctx = { llm: { registerAdapter: (_providers, adapter) => { mounted = adapter } } }
    const optionsForAdapter = {
      credentialRef: 'FIXTURE',
      resolveCredential: async model => ({ access_token: model === 'model-a' ? 'account-a' : 'account-b' }),
      refresh: async () => assert.fail('unexpected refresh'),
      fetchImpl: async (_url, init) => {
        const body = JSON.parse(init.body); sent.push({ authorization: init.headers.Authorization, body })
        await new Promise(resolve => setImmediate(resolve))
        return sse({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-1', function: { name: 'lookup', arguments: '{"x":1}' } }] }, finish_reason: 'tool_calls' }] })
      },
    }
    register(ctx, optionsForAdapter)
    assert.ok(mounted)
    const tools = [{ name: 'lookup', description: 'fixture', parameters: { type: 'object' } }]
    const run = async model => {
      const call = await mounted.prepareCall(name, model)
      const chunks = []; for await (const chunk of call.stream({ ...options, model, tools })) chunks.push(chunk)
      assert.ok(chunks.some(chunk => chunk.type === 'block-start' && chunk.blockType === 'tool-call'))
      assert.ok(chunks.some(chunk => chunk.type === 'finish' && chunk.reason?.kind === 'tool-calls'))
    }
    await Promise.all([run('model-a'), run('model-b')])
    assert.equal(sent.length, 2)
    for (const entry of sent) {
      assert.equal(entry.authorization, entry.body.model === 'model-a' ? 'Bearer account-a' : 'Bearer account-b')
      assert.equal(entry.body.tools[0].function.name, 'lookup')
    }
  })
  await test(`${name} registered entry cancellation`, async () => {
    let mounted, started, calls = 0
    const ready = new Promise(resolve => { started = resolve })
    const ctx = { llm: { registerAdapter: (_providers, adapter) => { mounted = adapter } } }
    register(ctx, { credentialRef: 'FIXTURE', resolveCredential: async () => credential, refresh: async () => assert.fail('unexpected refresh'), fetchImpl: async (_url, init) => {
      calls++; started(); return await new Promise((_, reject) => init.signal.addEventListener('abort', () => reject(init.signal.reason), { once: true }))
    } })
    const controller = new AbortController()
    const call = await mounted.prepareCall(name, 'fixture')
    const pending = collect(call.stream({ ...options, signal: controller.signal }))
    await ready; controller.abort(); await assert.rejects(pending, error => error.name === 'AbortError')
    assert.equal(calls, 1)
  })
  await test(`${name} fragmented SSE tool call`, async () => {
    let mounted
    const ctx = { llm: { registerAdapter: (_providers, adapter) => { mounted = adapter } } }
    const frames = [
      { choices: [{ delta: { reasoning_content: '思考' } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, id: 'tool-1', function: { name: 'lookup', arguments: '{"x":' } }] } }] },
      { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] }, finish_reason: 'tool_calls' }] },
    ]
    const bytes = new TextEncoder().encode(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n')
    register(ctx, { credentialRef: 'FIXTURE', resolveCredential: async () => credential, refresh: async () => assert.fail('unexpected refresh'), fetchImpl: async () => new Response(new ReadableStream({ start(controller) { for (let i = 0; i < bytes.length; i += 7) controller.enqueue(bytes.slice(i, i + 7)); controller.close() } }), { headers: { 'content-type': 'text/event-stream' } }) })
    const chunks = [], call = await mounted.prepareCall(name, 'fixture')
    for await (const chunk of call.stream(options)) chunks.push(chunk)
    assert.ok(chunks.some(chunk => chunk.type === 'block-start' && chunk.blockType === 'reasoning'))
    assert.ok(chunks.some(chunk => chunk.type === 'block-start' && chunk.blockType === 'tool-call'))
    assert.ok(chunks.some(chunk => chunk.type === 'finish' && chunk.reason?.kind === 'tool-calls'))
  })
}
for (const [name, Adapter] of [['loomy', LoomyAdapter], ['raccoon', RaccoonAdapter]]) await test(`${name} direct network without proxy`, async () => {
  const { createChannelFetch } = await import('../vendor/channel-pack/src/channel-fetch.ts')
  const sent = []
  const network = createChannelFetch({ environment: {}, platform: 'linux', outlet: { active: () => false, fetch: async () => assert.fail('inactive outlet used') }, fetchImpl: async (url, init) => {
    sent.push({ url: String(url), init }); return sse({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] })
  } })
  try {
    const adapter = new Adapter({ credentialRef: 'FIXTURE', resolveCredential: async () => credential, refresh: async () => assert.fail('unexpected refresh'), fetchImpl: network.fetch })
    await collect(adapter.stream(options)); assert.equal(sent.length, 1); assert.equal(sent[0].init.dispatcher, undefined)
    assert.equal(sent[0].init.headers.Authorization, 'Bearer fixture')
  } finally { await network.close() }
})
for (const [name, Auth] of [['loomy', LoomyAuth], ['raccoon', RaccoonAuth]]) await test(`${name} credential probe or renewal without proxy`, async () => {
  const { createChannelFetch } = await import('../vendor/channel-pack/src/channel-fetch.ts')
  const sent = [], store = new Map([['ACCOUNT_A', JSON.stringify({ access_token: 'fixture', refresh_token: 'fixture-refresh' })]])
  const network = createChannelFetch({ environment: {}, platform: 'linux', outlet: { active: () => false, fetch: async () => assert.fail('inactive outlet used') }, fetchImpl: async (url, init) => {
    sent.push({ url: String(url), init })
    return Response.json(name === 'loomy' ? { code: '000000', data: {} } : { code: 0, data: { access_token: 'renewed', refresh_token: 'renewed-refresh' } })
  } })
  try {
    const ctx = { provide() {}, credentials: { resolve: async ref => store.has(ref) ? { value: store.get(ref) } : undefined, set: async (ref, value) => store.set(ref, value) } }
    const auth = new Auth(ctx, { fetcher: network.fetch })
    await auth.refreshAccountCredential('ACCOUNT_A')
    assert.equal(sent.length, 1); assert.equal(sent[0].init.dispatcher, undefined)
    if (name === 'raccoon') assert.equal(JSON.parse(store.get('ACCOUNT_A')).access_token, 'renewed')
  } finally { await network.close() }
})
await test('shared SSE abort behavior with a non-cooperative response body', async () => {
  let bodyController, reading
  const ready = new Promise(resolve => { reading = resolve })
  const body = new ReadableStream({ start(controller) { bodyController = controller; controller.enqueue(new TextEncoder().encode('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n')) }, pull() { reading() } })
  const adapter = new LoomyAdapter({ credentialRef: 'FIXTURE', resolveCredential: async () => credential, refresh: async () => credential, fetchImpl: async () => new Response(body, { headers: { 'content-type': 'text/event-stream' } }) })
  const controller = new AbortController()
  const pending = collect(adapter.stream({ ...options, signal: controller.signal })).then(() => 'completed', () => 'rejected')
  await ready; await new Promise(resolve => setImmediate(resolve)); controller.abort()
  const result = await Promise.race([pending, new Promise(resolve => setTimeout(() => resolve('stalled'), 50))])
  if (result === 'stalled') bodyController.close()
  await pending
  if (result === 'stalled') return 'known'
})
for (const name of ['loomy', 'raccoon']) await test(`${name} close while login poll is in flight`, async () => {
  let started, release, calls = 0, requestSignal
  const requested = new Promise(resolve => { started = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const remote = async (url, init) => {
    calls++
    if (name === 'loomy' && String(url).includes('/connect/qrconnect')) return new Response('<img src="/connect/qrcode/fixture_uuid_1234567890">')
    requestSignal = init.signal; started(); await gate
    return name === 'loomy' ? new Response("window.wx_errcode=405;window.wx_code='fixture-code';") : Response.json({ code: 0, data: { status: 'success', access_token: 'late-token', refresh_token: 'late-refresh' } })
  }
  const flow = name === 'loomy' ? await startLoomyWechatLoginFlow({ product: LOOMY, fetcher: remote }) : await startRaccoonLoginFlow({ fetcher: remote })
  const result = flow.result.then(() => 'resolved', () => 'rejected')
  const poll = new URL(name === 'loomy' ? '/wechat/poll' : '/raccoon/poll', flow.loginUrl)
  const requestDone = new Promise(resolve => { const req = httpGet(poll, { agent: false, headers: { connection: 'close' } }, res => { res.resume(); res.on('end', resolve) }); req.on('error', resolve) })
  await requested
  const close = flow.close().then(() => 'closed')
  const outcome = await Promise.race([close, new Promise(resolve => setTimeout(() => resolve('stalled'), 100))])
  const resultBeforeRelease = await Promise.race([result, new Promise(resolve => setTimeout(() => resolve('pending'), 30))])
  release(); await Promise.allSettled([close, requestDone]); await new Promise(resolve => setImmediate(resolve)); const finalResult = await Promise.race([result, new Promise(resolve => setTimeout(() => resolve('pending'), 30))])
  assert.equal(outcome, 'closed'); assert.equal(resultBeforeRelease, 'rejected'); assert.equal(finalResult, 'rejected'); assert.equal(requestSignal.aborted, true)
  if (name === 'loomy') assert.equal(calls, 2)
})
for (const name of ['loomy', 'raccoon']) await test(`${name} normal login callback completes after graceful close`, async () => {
  const remote = async url => {
    const address = String(url)
    if (name === 'raccoon') return Response.json({ code: 0, data: { status: 'success', access_token: 'fixture-access', refresh_token: 'fixture-refresh' } })
    if (address.includes('/connect/qrconnect')) return new Response('<img src="/connect/qrcode/fixture_uuid_1234567890">')
    if (address.includes('/connect/l/qrconnect')) return new Response("window.wx_errcode=405;window.wx_code='fixture-code';")
    if (address.endsWith('/bind/auth')) return Response.json({ code: '000000', data: { rcode: 'fixture-rcode', bind: 1 } })
    if (address.endsWith('/bind/skip')) return Response.json({ code: '000000', data: { session: 'fixture-session', userid: 'fixture-user' } })
    throw new Error('unexpected fixture route')
  }
  const flow = name === 'loomy' ? await startLoomyWechatLoginFlow({ product: LOOMY, fetcher: remote }) : await startRaccoonLoginFlow({ fetcher: remote })
  const poll = new URL(name === 'loomy' ? '/wechat/poll' : '/raccoon/poll', flow.loginUrl)
  const reply = await new Promise((resolve, reject) => { const req = httpGet(poll, { agent: false, headers: { connection: 'close' } }, res => { let text = ''; res.setEncoding('utf8'); res.on('data', chunk => { text += chunk }); res.on('end', () => resolve(JSON.parse(text))) }); req.on('error', reject) })
  const login = await flow.result
  assert.equal(reply.status, name === 'loomy' ? 'done' : 'success')
  assert.equal(name === 'loomy' ? login.session : login.access_token, name === 'loomy' ? 'fixture-session' : 'fixture-access')
  await flow.close()
})
for (const name of ['loomy', 'raccoon']) await test(`${name} close during local SMS callback`, async () => {
  let release, started
  const requested = new Promise(resolve => { started = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const remote = async url => {
    const address = String(url)
    if (name === 'loomy' && address.includes('/connect/qrconnect')) return new Response('<img src="/connect/qrcode/fixture_uuid_1234567890">')
    if (name === 'raccoon' && address.endsWith('/send_sms')) return Response.json({ code: 0, data: {} })
    started(); await gate
    return name === 'loomy' ? Response.json({ code: '000000', data: { session: 'late', userid: 'fixture' } }) : Response.json({ code: 0, data: { access_token: 'late', refresh_token: 'late' } })
  }
  const flow = name === 'loomy' ? await startLoomyWechatLoginFlow({ product: LOOMY, fetcher: remote }) : await startRaccoonLoginFlow({ fetcher: remote })
  const result = flow.result.then(() => 'resolved', () => 'rejected')
  const post = (path, body) => new Promise(resolve => {
    const req = httpRequest(new URL(path, flow.loginUrl), { method: 'POST', agent: false, headers: { connection: 'close', 'content-type': 'application/json' } }, res => { res.resume(); res.on('end', resolve) })
    req.on('error', resolve); req.end(JSON.stringify(body))
  })
  if (name === 'raccoon') await post('/raccoon/sms/send', { phone: '13800138000', captchaParam: 'fixture' })
  const requestDone = name === 'loomy' ? post('/wechat/complete', { action: 'verify_sms', phone: '13800138000', code: '123456' }) : post('/raccoon/sms/verify', { smsCode: '123456' })
  await requested
  const close = flow.close().then(() => 'closed')
  const outcome = await Promise.race([close, new Promise(resolve => setTimeout(() => resolve('stalled'), 100))])
  const resultBeforeRelease = await Promise.race([result, new Promise(resolve => setTimeout(() => resolve('pending'), 30))])
  release(); await Promise.allSettled([close, requestDone]); await new Promise(resolve => setImmediate(resolve))
  assert.equal(outcome, 'closed'); assert.equal(resultBeforeRelease, 'rejected'); assert.equal(await result, 'rejected')
})
for (const name of ['loomy', 'raccoon']) await test(`${name} timeout settles and concurrent close is idempotent`, async () => {
  const remote = async () => new Response('<img src="/connect/qrcode/fixture_uuid_1234567890">')
  const flow = name === 'loomy' ? await startLoomyWechatLoginFlow({ product: LOOMY, fetcher: remote, timeoutMs: 20 }) : await startRaccoonLoginFlow({ fetcher: remote, timeoutMs: 20 })
  const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('fixture timeout did not settle')), 500))
  const outcome = flow.result.then(() => 'resolved', () => 'rejected')
  assert.equal(await Promise.race([outcome, timeout]), 'rejected')
  await Promise.all([flow.close(), flow.close()])
})
// This deliberately bypasses account.delete and removes the underlying store
// directly; the application RPC separately waits for login persistence.
await test('uncoordinated raw credential removal during Raccoon login persistence', async () => {
  const store = new Map()
  let release, started
  const requested = new Promise(resolve => { started = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const ctx = { provide() {}, credentials: { resolve: async ref => store.has(ref) ? { value: store.get(ref) } : undefined, set: async (ref, value) => store.set(ref, value), unset: async ref => store.delete(ref) } }
  const auth = new RaccoonAuth(ctx, { fetcher: async url => {
    if (String(url).endsWith('/user_info')) { started(); await gate }
    return Response.json({ code: 0, data: {} })
  } })
  const flow = await startRaccoonLoginFlow({ fetcher: async () => Response.json({ code: 0, data: { status: 'success', access_token: 'fixture', refresh_token: 'fixture-refresh' } }) })
  const requestDone = new Promise(resolve => { const req = httpGet(new URL('/raccoon/poll', flow.loginUrl), { agent: false, headers: { connection: 'close' } }, res => { res.resume(); res.on('end', resolve) }); req.on('error', resolve) })
  const credential = await flow.result
  const persist = auth.persistLogin(credential, { refName: 'ACCOUNT_A' })
  await requested; await flow.close(); await ctx.credentials.unset('ACCOUNT_A'); release()
  await Promise.all([persist, requestDone])
  if (store.has('ACCOUNT_A')) return 'known'
})
process.exitCode = failures ? 1 : 0
