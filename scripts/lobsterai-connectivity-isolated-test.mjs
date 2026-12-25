import assert from 'node:assert/strict'
import fs from 'node:fs'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'
const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url).href
const kernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier.startsWith('@deepseek-ai/')) return { url: kernel, shortCircuit: true }
    if (context.parentURL?.startsWith(sourceRoot) && specifier.endsWith('.js')) {
      const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href
      if (fs.existsSync(fileURLToPath(url))) return { url, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (!url.startsWith(sourceRoot) || !url.endsWith('.ts')) return nextLoad(url, context)
    return { format: 'module', shortCircuit: true, source: ts.transpileModule(fs.readFileSync(fileURLToPath(url), 'utf8'), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 }, fileName: fileURLToPath(url),
    }).outputText }
  },
})
const localFetch = globalThis.fetch
globalThis.fetch = async () => { throw new Error('external network disabled') }
const { exchangeLobsteraiAuthCode, startLobsteraiLoginFlow } = await import('../vendor/channel-pack/src/lobsterai-oauth.ts')
const { LOBSTERAI } = await import('../vendor/channel-pack/src/lobsterai-product.ts')
const session = { uuid: 'fixture-uuid', firstKeyfrom: '123', latestKeyfrom: '123' }
const exchanged = await exchangeLobsteraiAuthCode('fixture-code', session, '1.0', LOBSTERAI, async (_url, init) => {
  assert.equal(JSON.parse(init.body).authCode, 'fixture-code')
  return Response.json({ code: 0, data: { accessToken: 'fixture-access', refreshToken: 'fixture-refresh', expiresIn: 7200, user: { id: 'fixture-user' } } })
})
assert.equal(exchanged.access_token, 'fixture-access')
await assert.rejects(exchangeLobsteraiAuthCode('fixture-code', session, '1.0', LOBSTERAI, async () => { throw new Error('offline') }), /网络失败/)
await assert.rejects(exchangeLobsteraiAuthCode('fixture-code', session, '1.0', LOBSTERAI,
  async () => Response.json({ code: 0, data: { accessToken: 'must-not-accept', refreshToken: 'fixture' } }, { status: 503 })), /503/)
console.log('ok LobsterAI login exchange and network failure')
const { createChannelFetch } = await import('../vendor/channel-pack/src/channel-fetch.ts')
const directRequests = []
const directNetwork = createChannelFetch({ environment: {}, platform: 'win32', readSystemProxy: async () => '', fetchImpl: async (url, init) => {
  directRequests.push({ url, init })
  return Response.json({ code: 0, data: { accessToken: 'direct-access', refreshToken: 'direct-refresh' } })
} })
try {
  const directCredential = await exchangeLobsteraiAuthCode('fixture-code', session, '1.0', LOBSTERAI, directNetwork.fetch)
  assert.equal(directCredential.access_token, 'direct-access')
  assert.equal(directRequests.length, 1)
  assert.equal(directRequests[0].init.dispatcher, undefined)
} finally { await directNetwork.close() }
console.log('ok LobsterAI login exchange takes the direct route without proxy configuration')
const flow = await startLobsteraiLoginFlow({ product: LOBSTERAI, clientVersion: '1.0', timeoutMs: 5000,
  fetcher: async () => Response.json({ code: 0, data: { accessToken: 'fixture-access', refreshToken: 'fixture-refresh' } }),
})
try {
  const query = new URLSearchParams(new URL(flow.loginUrl).hash.split('?')[1])
  const callback = new URL(query.get('redirect_uri'))
  callback.searchParams.set('code', 'fixture-code')
  callback.searchParams.set('state', query.get('state'))
  const wrongPath = new URL(callback); wrongPath.pathname += '-other'
  assert.equal((await localFetch(wrongPath)).status, 404, 'callback path must match exactly')
  assert.equal((await localFetch(callback, { method: 'POST' })).status, 405, 'callback must use GET')
  callback.searchParams.set('state', 'wrong')
  assert.equal((await localFetch(callback)).status, 400)
  callback.searchParams.set('state', query.get('state'))
  assert.equal((await localFetch(callback)).status, 200)
  assert.equal(JSON.parse((await flow.result).access).access_token, 'fixture-access')
} finally { await flow.close() }
console.log('ok LobsterAI local callback rejects incorrect state and accepts simulated login')
{
  const pendingFlow = await startLobsteraiLoginFlow({ product: LOBSTERAI, clientVersion: '1.0', timeoutMs: 5000, fetcher: async () => { throw new Error('unexpected network call') } })
  const rejected = assert.rejects(pendingFlow.result, /登录已取消/)
  await Promise.all([pendingFlow.close(), pendingFlow.close()])
  await rejected
  console.log('ok LobsterAI pending login closes idempotently before callback')
}

const { LobsteraiAdapter, parseLobsteraiModels } = await import('../vendor/channel-pack/src/lobsterai-adapter.ts')
const a = { access_token: 'account-a', expires_at: '4070908800000' }
const b = { access_token: 'account-b', expires_at: '4070908800000' }
const bNew = { access_token: 'account-b-new', expires_at: '4070908800000' }
let requestedAccount
const tokens = []
const adapter = new LobsteraiAdapter({
  credentialRef: 'fixture', resolveCredential: async () => b,
  resolveClientVersion: async () => '1.0',
  refresh: async id => { requestedAccount = id },
  accountPool: {
    findAccountIdByCredential: async (_provider, token) => token === 'account-b' ? 'b' : 'a',
    resolveCredentialForAccount: async id => id === 'b' ? bNew : a,
    findAccount: () => undefined,
  },
  fetchImpl: async (_url, init) => {
    const token = init.headers.get('authorization'); tokens.push(token)
    if (token === 'Bearer account-b') return new Response('unauthorized', { status: 401 })
    return new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  },
})
let caught
try { for await (const _chunk of adapter.stream({ model: 'fixture-model', messages: [{ role: 'user', content: [{ type: 'text', text: 'fixture' }] }] })) {} } catch (error) { caught = error }
assert.equal(requestedAccount, 'b', '401 must refresh the account that supplied the rejected token')
assert.equal(tokens.at(-1), 'Bearer account-b-new')
assert.equal(caught, undefined)
console.log('ok LobsterAI 401 refresh stays on the account that received it')
let deniedRefreshes = 0, deniedRequests = 0
const deniedAdapter = new LobsteraiAdapter({
  credentialRef: 'fixture', resolveCredential: async () => b, refresh: async () => { deniedRefreshes++ },
  resolveClientVersion: async () => '1.0', fetchImpl: async () => {
    deniedRequests++
    return Response.json({ error: { message: '账号异常行为，已被限制使用' } }, { status: 403 })
  },
})
await assert.rejects(async () => {
  for await (const _chunk of deniedAdapter.stream({ model: 'fixture', messages: [] })) {}
})
assert.equal(deniedRefreshes, 0, '403 permission/risk response does not prove expired credentials')
assert.equal(deniedRequests, 1)
console.log('ok LobsterAI does not refresh and repeat a forbidden request')

let expiredRefresh
const expiredTokens = []
const expiredAdapter = new LobsteraiAdapter({
  credentialRef: 'fixture', resolveCredential: async () => ({ ...b, expires_at: '2000-01-01T00:00:00Z' }),
  resolveClientVersion: async () => '1.0', refresh: async id => { expiredRefresh = id },
  accountPool: {
    findAccountIdByCredential: async () => 'b', resolveCredentialForAccount: async () => bNew,
    findAccount: () => undefined,
  },
  fetchImpl: async (_url, init) => { expiredTokens.push(init.headers.get('authorization')); return new Response('data: [DONE]\n\n') },
})
for await (const _chunk of expiredAdapter.stream({ model: 'fixture-model', messages: [{ role: 'user', content: [{ type: 'text', text: 'fixture' }] }] })) {}
assert.equal(expiredRefresh, 'b', 'expired token must refresh its own account')
assert.equal(expiredTokens.at(-1), 'Bearer account-b-new')
console.log('ok LobsterAI expired token refresh stays on the original account')

const { LobsteraiAuth } = await import('../vendor/channel-pack/src/lobsterai-auth.ts')
let value = JSON.stringify({ access_token: 'old', refresh_token: 'refresh', expires_at: '2000-01-01T00:00:00Z' })
let warnings = []
let writes = 0
const ctx = { provide() {}, logger: { warn: message => warnings.push(message) }, credentials: {
  resolve: async () => ({ value }), set: async (_ref, next) => { writes++; value = next },
} }
const row = { id: 'b', credentialRef: 'fixture-ref', refreshable: true }
const pool = { listAccounts: async () => [row], updateAccount: async (_id, patch) => Object.assign(row, patch) }
const versionResolver = { resolve: async () => ({ version: '1.0', source: 'cache' }) }
const failingAuth = new LobsteraiAuth(ctx, { versionResolver, fetcher: async () => { throw new Error('offline') } })
await failingAuth.refreshAll(pool)
assert.equal(row.refreshable, true)
assert.equal(writes, 0)
assert.equal(warnings.length, 1)
const successfulAuth = new LobsteraiAuth(ctx, { versionResolver, fetcher: async () => Response.json({ code: 0, data: { accessToken: 'new', refreshToken: 'rotated', expiresIn: 7200 } }) })
await successfulAuth.refreshAll(pool)
assert.equal(JSON.parse(value).refresh_token, 'rotated')
assert.equal(JSON.parse(value).access_token, 'new')
console.log('ok LobsterAI refresh rotates token and keeps account retryable after network failure')

// close() must stop an in-flight loopback exchange without waiting for a fetcher
// that ignores AbortSignal and must not persist its eventual late result.
{
  let enteredResolve, finishExchange
  const entered = new Promise(r => { enteredResolve = r })
  const waiting = new Promise(r => { finishExchange = r })
  let persisted = 0, exchangeSignal
  const loginCtx = { provide() {}, logger: { warn() {} }, credentials: {
    resolve: async () => undefined, set: async () => { persisted++ },
  } }
  const loginAuth = new LobsteraiAuth(loginCtx, { versionResolver, fetcher: async (_url, init) => {
    exchangeSignal = init.signal; enteredResolve(); await waiting
    return Response.json({ code: 0, data: { accessToken: 'late', refreshToken: 'late-refresh' } })
  } })
  const login = await loginAuth.startLogin({ refName: 'close-fixture', timeoutMs: 5000 })
  const loginResult = login.result.then(() => 'success', () => 'rejected')
  const query = new URLSearchParams(new URL(login.loginUrl).hash.split('?')[1])
  const callback = new URL(query.get('redirect_uri'))
  callback.searchParams.set('code', 'fixture-code'); callback.searchParams.set('state', query.get('state'))
  const browser = localFetch(callback).catch(() => undefined)
  await entered
  const duplicate = await localFetch(callback)
  assert.equal(duplicate.status, 409, 'a duplicate callback must not start a second exchange')
  await duplicate.text()
  const closing = login.close()
  let timer
  const closedPromptly = await Promise.race([closing.then(() => true), new Promise(r => { timer = setTimeout(() => r(false), 150) })])
  clearTimeout(timer)
  const abortedAtClose = exchangeSignal.aborted
  finishExchange()
  await Promise.allSettled([browser, closing, loginResult])
  loginAuth.stop()
  assert.equal(closedPromptly, true, 'closing should not wait for an uncooperative exchange')
  assert.equal(abortedAtClose, true, 'closing should abort the exchange signal')
  assert.equal(await loginResult, 'rejected')
  assert.equal(persisted, 0, 'a late exchange must not be persisted after close')
}
console.log('ok LobsterAI close cancels in-flight login and prevents late persistence')
{
  let startedWrite, finishWrite
  const writeStarted = new Promise(r => { startedWrite = r }), writeWait = new Promise(r => { finishWrite = r })
  let storedCredential
  const writeCtx = { provide() {}, logger: { warn() {} }, credentials: {
    resolve: async () => storedCredential === undefined ? undefined : { value: storedCredential },
    set: async (_ref, next) => { startedWrite(); await writeWait; storedCredential = next },
  } }
  const loginAuth = new LobsteraiAuth(writeCtx, { versionResolver, fetcher: async () => Response.json({ code: 0, data: { accessToken: 'fixture', refreshToken: 'fixture' } }) })
  const login = await loginAuth.startLogin({ refName: 'fixture-ref', timeoutMs: 5000 })
  const query = new URLSearchParams(new URL(login.loginUrl).hash.split('?')[1])
  const callback = new URL(query.get('redirect_uri'))
  callback.searchParams.set('code', 'fixture-code'); callback.searchParams.set('state', query.get('state'))
  const browser = localFetch(callback).catch(() => undefined)
  await writeStarted
  let closed = false
  const closing = login.close().then(() => { closed = true })
  await new Promise(r => setImmediate(r))
  assert.equal(closed, false, 'deletion should wait for a persistence write already in flight')
  finishWrite()
  await Promise.allSettled([browser, closing, login.result])
  storedCredential = undefined // the caller now deletes the ref
  await new Promise(r => setImmediate(r))
  assert.equal(storedCredential, undefined)
  loginAuth.stop()
}
console.log('ok LobsterAI close waits for already-started persistence before account deletion')

for (const [status, code, expected] of [[403, 40300, true], [503, 50300, true], [401, 40100, false]]) {
  const item = { id: 'fixture', credentialRef: 'fixture-ref', refreshable: true }
  const isolatedPool = { listAccounts: async () => [item], updateAccount: async (_id, patch) => Object.assign(item, patch) }
  const auth = new LobsteraiAuth({ ...ctx, credentials: { resolve: async () => ({ value: JSON.stringify({ access_token: 'old', refresh_token: 'fixture', expires_at: '2000-01-01T00:00:00Z' }) }), set: async () => { throw new Error('unexpected write') } } }, {
    versionResolver, fetcher: async () => Response.json({ code, msg: 'fixture response' }, { status }),
  })
  await auth.refreshAll(isolatedPool)
  assert.equal(item.refreshable, expected, `HTTP ${status} code ${code} refreshable`)
}
console.log('ok LobsterAI distinguishes permission errors from rejected refresh tokens')
const serviceErrorRow = { id: 'fixture', credentialRef: 'fixture-ref', refreshable: true }
let serviceErrorWrites = 0
const serviceErrorAuth = new LobsteraiAuth({ ...ctx, credentials: {
  resolve: async () => ({ value: JSON.stringify({ access_token: 'old', refresh_token: 'fixture', expires_at: '2000-01-01T00:00:00Z' }) }),
  set: async () => { serviceErrorWrites++ },
} }, { versionResolver, fetcher: async () => Response.json({ code: 0, data: { accessToken: 'must-not-accept' } }, { status: 503 }) })
await serviceErrorAuth.refreshAll({ listAccounts: async () => [serviceErrorRow], updateAccount: async (_id, patch) => Object.assign(serviceErrorRow, patch) })
assert.equal(serviceErrorWrites, 0, 'non-success HTTP status must not persist a token even if the response body says code=0')
assert.equal(serviceErrorRow.refreshable, true)
console.log('ok LobsterAI rejects HTTP failure even when body claims success')
const malformedRow = { id: 'fixture', credentialRef: 'fixture-ref', refreshable: true }
const malformedAuth = new LobsteraiAuth({ ...ctx, credentials: {
  resolve: async () => ({ value: JSON.stringify({ access_token: 'old', refresh_token: 'fixture', expires_at: '2000-01-01T00:00:00Z' }) }),
  set: async () => { throw new Error('unexpected write') },
} }, { versionResolver, fetcher: async () => Response.json({ code: 0, data: {} }) })
await malformedAuth.refreshAll({ listAccounts: async () => [malformedRow], updateAccount: async (_id, patch) => Object.assign(malformedRow, patch) })
assert.equal(malformedRow.refreshable, true, 'malformed success response does not prove refresh token is invalid')
console.log('ok LobsterAI malformed refresh response keeps account retryable')
const schedulerAuth = new LobsteraiAuth({ ...ctx, credentials: {
  resolve: async () => ({ value: JSON.stringify({ access_token: 'old', refresh_token: 'fixture', expires_at: '2000-01-01T00:00:00Z' }) }),
  set: async () => { throw new Error('unexpected write') },
} }, { versionResolver, fetcher: async () => Response.json({ code: 50300, msg: 'refresh token service temporarily unavailable' }, { status: 503 }) })
await schedulerAuth.scheduler.refreshOnce()
assert.ok(schedulerAuth.scheduler.timer, 'a transient failure mentioning refresh token must still schedule a retry')
schedulerAuth.stop()
console.log('ok LobsterAI transient refresh errors still schedule retry when upstream text mentions token')

const controller = new AbortController()
controller.abort()
const cancelAdapter = new LobsteraiAdapter({
  credentialRef: 'fixture', resolveCredential: async () => b, refresh: async () => {},
  resolveClientVersion: async () => '1.0', fetchImpl: async (_url, init) => { init.signal.throwIfAborted() },
})
await assert.rejects(async () => {
  for await (const _chunk of cancelAdapter.stream({ model: 'fixture', messages: [], signal: controller.signal })) {}
}, error => error.name === 'AbortError')
console.log('ok LobsterAI request cancellation propagates')

const parallelSeen = []
await Promise.all(['one', 'two'].map(async id => {
  const token = { access_token: `expired-${id}`, expires_at: '2000-01-01T00:00:00Z' }
  const testAdapter = new LobsteraiAdapter({
    credentialRef: id, resolveCredential: async () => token, resolveClientVersion: async () => '1.0',
    refresh: async accountId => { parallelSeen.push(accountId); await new Promise(r => setImmediate(r)) },
    accountPool: { findAccountIdByCredential: async () => id, resolveCredentialForAccount: async () => ({ access_token: `new-${id}` }), findAccount: () => undefined },
    fetchImpl: async (_url, init) => { assert.equal(init.headers.get('authorization'), `Bearer new-${id}`); return new Response('data: [DONE]\n\n') },
  })
  for await (const _chunk of testAdapter.stream({ model: 'fixture', messages: [] })) {}
}))
assert.deepEqual(parallelSeen.sort(), ['one', 'two'])
console.log('ok concurrent LobsterAI requests retain their own account identities')

// Contract fixture based on magpie-lobsterai-auth 0.4.0 test/request.test.mjs.
let kimiBody
const kimiAdapter = new LobsteraiAdapter({
  credentialRef: 'fixture', resolveCredential: async () => b, refresh: async () => {},
  resolveClientVersion: async () => '1.0',
  fetchImpl: async (_url, init) => { kimiBody = JSON.parse(init.body); return new Response('data: [DONE]\n\n') },
})
for await (const _chunk of kimiAdapter.stream({
  model: 'kimi-k3', temperature: 0.7, reasoningEffort: 'high',
  messages: [
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call-1', name: 'read', arguments: '{}' }] },
    { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call-1', content: [{ type: 'text', text: 'ok' }] }] },
  ],
})) {}
assert.equal(kimiBody.reasoning_effort, 'max')
assert.equal('temperature' in kimiBody, false)
assert.equal(kimiBody.messages.find(message => message.tool_calls)?.reasoning_content, '')
console.log('ok LobsterAI Kimi K3 request matches community contract fixture')
for await (const _chunk of kimiAdapter.stream({ model: 'deepseek-flash', temperature: 0.7, reasoningEffort: 'high', messages: [] })) {}
assert.equal(kimiBody.temperature, 0.7)
assert.equal(kimiBody.reasoning_effort, 'high')
console.log('ok LobsterAI non-Kimi sampling and reasoning parameters stay unchanged')
const [optionContext] = parseLobsteraiModels({ code: 0, data: [{ modelId: 'fixture-model', contextWindowOptions: [400000, 1000000, -1, 'bad'] }] })
assert.equal(optionContext.contextWindow, 1000000, 'model catalog should expose the largest available context window')
const [explicitContext] = parseLobsteraiModels({ code: 0, data: [{ modelId: 'fixture', contextWindow: 500000, contextWindowOptions: [1000000] }] })
assert.equal(explicitContext.contextWindow, 500000)
console.log('ok LobsterAI catalog recognizes context window options')
const streamed = [
  { choices: [{ delta: { tool_calls: [{ index: 0, id: 'call-1', function: { name: 'read', arguments: '{"path":' } }] } }] },
  { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '"fixture"}' } }] }, finish_reason: 'tool_calls' }] },
].map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') + 'data: [DONE]\n\n'
const streamAdapter = new LobsteraiAdapter({
  credentialRef: 'fixture', resolveCredential: async () => b, refresh: async () => {},
  resolveClientVersion: async () => '1.0', fetchImpl: async () => new Response(streamed),
})
const chunks = []
for await (const chunk of streamAdapter.stream({ model: 'fixture', messages: [] })) chunks.push(chunk)
const finalTool = chunks.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
assert.equal(finalTool.block.name, 'read')
assert.deepEqual(JSON.parse(finalTool.block.arguments), { path: 'fixture' })
assert.equal(chunks.at(-1).reason.kind, 'tool-calls')
console.log('ok LobsterAI stream assembles fragmented tool calls')

let unblockRefresh, refreshStarted
const refreshEntered = new Promise(r => { refreshStarted = r })
const refreshWait = new Promise(r => { unblockRefresh = r })
let refreshCount = 0
let concurrentValue = JSON.stringify({ access_token: 'old', refresh_token: 'one-time-refresh', expires_at: '2000-01-01T00:00:00Z' })
const concurrentCtx = { provide() {}, logger: { warn() {} }, credentials: {
  resolve: async () => ({ value: concurrentValue }), set: async (_ref, next) => { concurrentValue = next },
} }
const concurrentAuth = new LobsteraiAuth(concurrentCtx, { versionResolver, fetcher: async () => {
  refreshCount++
  if (refreshCount > 1) return Response.json({ code: 40100, msg: 'expired' }, { status: 401 })
  refreshStarted(); await refreshWait
  return Response.json({ code: 0, data: { accessToken: 'fresh', refreshToken: 'new-refresh', expiresIn: 7200 } })
} })
const firstRefresh = concurrentAuth.refreshAccountCredential('same-ref')
await refreshEntered
const secondRefresh = concurrentAuth.refreshAccountCredential('same-ref')
const bothRefreshes = Promise.allSettled([firstRefresh, secondRefresh])
await new Promise(r => setImmediate(r))
unblockRefresh()
const refreshResults = await bothRefreshes
assert.equal(refreshCount, 1, 'same credential refresh must be deduplicated while in flight')
assert.ok(refreshResults.every(result => result.status === 'fulfilled'))
assert.equal(JSON.parse(concurrentValue).refresh_token, 'new-refresh')
console.log('ok concurrent LobsterAI refreshes share a single token exchange')
let releaseOld, oldEntered
const oldStarted = new Promise(r => { oldEntered = r }), oldWait = new Promise(r => { releaseOld = r })
let switched = JSON.stringify({ access_token: 'old', refresh_token: 'old-refresh' })
const switchCtx = { provide() {}, logger: { warn() {} }, credentials: {
  resolve: async () => ({ value: switched }), set: async (_ref, next) => { switched = next },
} }
const switchAuth = new LobsteraiAuth(switchCtx, { versionResolver, fetcher: async (_url, init) => {
  const token = JSON.parse(init.body).refreshToken
  if (token === 'old-refresh') { oldEntered(); await oldWait }
  return Response.json({ code: 0, data: { accessToken: `result-${token}`, refreshToken: `${token}-new`, expiresIn: 7200 } })
} })
const oldRefresh = switchAuth.refreshAccountCredential('same-ref')
await oldStarted
switched = JSON.stringify({ access_token: 'login-new', refresh_token: 'new-refresh' })
await switchAuth.refreshAccountCredential('same-ref')
releaseOld()
await oldRefresh
assert.equal(JSON.parse(switched).access_token, 'result-new-refresh')
console.log('ok a replacement login does not join an older in-flight LobsterAI refresh')

if (process.argv.some(arg => ['--relogin-race', '--delete-race', '--scheduled-delete-race', '--scheduled-relogin-race'].includes(arg))) {
  let release, entered
  const inRequest = new Promise(r => { entered = r })
  const wait = new Promise(r => { release = r })
  let record = JSON.stringify({ access_token: 'old', refresh_token: 'old-refresh', expires_at: '2000-01-01T00:00:00Z' })
  const raceCtx = { provide() {}, logger: { warn() {} }, credentials: {
    resolve: async () => record === undefined ? undefined : { value: record },
    set: async (_ref, next) => { record = next },
  } }
  const raceAuth = new LobsteraiAuth(raceCtx, { versionResolver, fetcher: async () => {
    entered(); await wait
    return Response.json({ code: 0, data: { accessToken: 'refresh-from-old', refreshToken: 'old-rotated', expiresIn: 7200 } })
  } })
  const scheduled = process.argv.some(arg => arg.startsWith('--scheduled-'))
  const running = scheduled ? raceAuth.refreshAll({
    listAccounts: async () => [{ id: 'race', credentialRef: 'same-ref', refreshable: true }],
    updateAccount: async () => {},
  }) : raceAuth.refreshAccountCredential('same-ref')
  await inRequest
  const deleted = process.argv.some(arg => arg.endsWith('delete-race'))
  record = deleted ? undefined : JSON.stringify({ access_token: 'fresh-login', refresh_token: 'fresh-refresh', expires_at: '2099-01-01T00:00:00Z' })
  release()
  await running
  if (deleted) assert.equal(record, undefined, 'in-flight refresh must not recreate a deleted credential')
  else assert.equal(JSON.parse(record).access_token, 'fresh-login', 'in-flight refresh must not overwrite a newer login for the same reference')
}

if (process.argv.includes('--commit-race')) {
  let writing, release
  const inWrite = new Promise(r => { writing = r })
  const wait = new Promise(r => { release = r })
  let record = JSON.stringify({ access_token: 'old', refresh_token: 'old-refresh', expires_at: '2000-01-01T00:00:00Z' })
  const raceCtx = { provide() {}, logger: { warn() {} }, credentials: {
    resolve: async () => record === undefined ? undefined : { value: record },
    set: async (_ref, next) => { writing(); await wait; record = next },
  } }
  const raceAuth = new LobsteraiAuth(raceCtx, { versionResolver, fetcher: async () => Response.json({ code: 0, data: { accessToken: 'old-refresh-result', expiresIn: 7200 } }) })
  const running = raceAuth.refreshAccountCredential('same-ref')
  await inWrite
  const { withCredentialWriteLock } = await import('../vendor/channel-pack/src/credential-write-lock.ts')
  let removed = false
  const deleting = withCredentialWriteLock(raceCtx.credentials, 'same-ref', async () => { record = undefined; removed = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(removed, false, 'delete waits for an already-started refresh write')
  release()
  await Promise.all([running, deleting])
  if (record !== undefined) {
    console.error('FAIL coordinated deletion left stale credentials')
    process.exitCode = 1
  } else console.log('ok coordinated deletion wins after an in-flight LobsterAI refresh write')
}

// Delete a pending account while the browser callback's exchange is in flight.
if (process.argv.includes('--pending-login-delete-race')) {
  let persisted
  let enteredExchange, finishExchange
  const entered = new Promise(resolve => { enteredExchange = resolve })
  const finished = new Promise(resolve => { finishExchange = resolve })
  const pendingCtx = { provide() {}, logger: { warn() {} }, credentials: {
    resolve: async () => persisted === undefined ? undefined : { value: persisted },
    set: async (_ref, next) => { persisted = next }, unset: async () => { persisted = undefined },
  } }
  const pendingAuth = new LobsteraiAuth(pendingCtx, { versionResolver,
    fetcher: async () => { enteredExchange(); await finished; return Response.json({ code: 0, data: { accessToken: 'fixture-access', refreshToken: 'fixture-refresh' } }) },
  })
  const login = await pendingAuth.startLogin({ refName: 'pending-ref', timeoutMs: 5000 })
  try {
    const query = new URLSearchParams(new URL(login.loginUrl).hash.split('?')[1])
    const callback = new URL(query.get('redirect_uri'))
    callback.searchParams.set('code', 'fixture-code'); callback.searchParams.set('state', query.get('state'))
    const callbackResult = localFetch(callback).catch(() => undefined)
    await entered
    const closing = login.close()
    await pendingCtx.credentials.unset('pending-ref')
    finishExchange()
    await closing
    await callbackResult
    await assert.rejects(login.result, /登录已取消/)
    assert.equal(persisted, undefined, 'a deleted pending account must not write a credential after login finishes')
  } finally { await login.close(); pendingAuth.stop() }
}
