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
process.env.CMDC_PAK_GOOGLE_CLIENT_ID = 'fixture-client-id'
process.env.CMDC_PAK_GOOGLE_CLIENT_SECRET = 'fixture-client-secret'
const { GeminiAuth } = await import('../vendor/channel-pack/src/gemini-auth.ts')
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }
const saving = deferred(), release = deferred()
let stored = JSON.stringify({ access_token: 'old-access', refresh_token: 'old-refresh', expiry: '2000-01-01T00:00:00Z' })
let calls = 0
const warnings = []
const ctx = { provide() {}, logger: { info() {}, warn(message) { warnings.push(message) } }, credentials: {
  resolve: async () => ({ value: stored }),
  set: async (_ref, value) => { saving.resolve(); await release.promise; stored = value },
} }
const entry = { id: 'fixture', credentialRef: 'fixture-ref', refreshable: true, expiresAt: 1 }
const pool = { listAccounts: async () => [{ ...entry }], updateAccount: async (_id, patch) => Object.assign(entry, patch), findAccountIdByCredential: async () => entry.id }
const fetchImpl = async (_url, init) => {
  calls++
  const token = new URLSearchParams(init.body).get('refresh_token')
  if (calls > 1 || token !== 'old-refresh') return Response.json({ error: 'invalid_grant' }, { status: 400 })
  return Response.json({ access_token: 'new-access', refresh_token: 'new-refresh', expires_in: 7200 })
}
const auth = new GeminiAuth(ctx, { fetchImpl })
const first = auth.refreshAll(pool)
await saving.promise
const second = auth.refreshAll(pool)
await new Promise(r => setTimeout(r, 30))
release.resolve()
await Promise.all([first, second])
assert.equal(calls, 1, 'concurrent scheduled refresh must not reuse the old token while its replacement is being saved')
assert.equal(JSON.parse(stored).refresh_token, 'new-refresh')
assert.equal(entry.refreshable, true)
assert.equal(warnings.length, 0)
console.log('ok Gemini concurrent scheduled refresh saves before releasing the account queue')

let forcedCalls = 0
const forcedCtx = { provide() {}, logger: { info() {}, warn() {} }, credentials: {
  resolve: async () => ({ value: JSON.stringify({ access_token: 'rejected-access', refresh_token: 'refresh', expiry: '2099-01-01T00:00:00Z' }) }),
  set: async (_ref, value) => { stored = value },
} }
const forcedAuth = new GeminiAuth(forcedCtx, { fetchImpl: async () => {
  forcedCalls++
  return Response.json({ access_token: 'replacement', expires_in: 7200 })
} })
await forcedAuth.refreshAccountCredential('fixture-ref', pool, 'fixture')
assert.equal(forcedCalls, 1, 'explicit refresh after an upstream 401 must not skip a locally unexpired access token')
assert.equal(JSON.parse(stored).access_token, 'replacement')
console.log('ok Gemini explicit account refresh replaces a locally unexpired token')

const { GeminiAdapter } = await import('../vendor/channel-pack/src/gemini-adapter.ts')
let requestedAccount
const b = { access_token: 'account-b', expiry: '2099-01-01T00:00:00Z' }
const bNew = { access_token: 'account-b-new', expiry: '2099-01-01T00:00:00Z' }
const a = { access_token: 'account-a', expiry: '2099-01-01T00:00:00Z' }
const requestTokens = []
const adapter = new GeminiAdapter({
  credentialRef: 'fixture', project: 'fixture-project',
  resolveCredential: async () => a,
  refresh: async id => { requestedAccount = id },
  accountPool: {
    findAccountIdByCredential: async (_provider, token) => token === 'account-a' ? 'a' : 'b',
    getAvailableAccount: async (_provider, _model, tried) => tried.has('a') ? { entry: { id: 'b' }, credential: b } : null,
    resolveCredentialForAccount: async id => id === 'b' ? bNew : a,
    updateModelRateLimit: async () => {},
  },
  fetchImpl: async (_url, init) => {
    const token = init.headers.get('authorization')
    requestTokens.push(token)
    if (token === 'Bearer account-a') return new Response('quota exhausted', { status: 429 })
    if (token === 'Bearer account-b') return new Response('unauthorized', { status: 401 })
    return new Response('data: {"response":{"candidates":[{"content":{"parts":[{"text":"ok"}]},"finishReason":"STOP"}]}}\n\n', { headers: { 'content-type': 'text/event-stream' } })
  },
})
let requestError
try {
  for await (const _chunk of adapter.stream({ model: 'gemini-3.8-flash', messages: [{ role: 'user', content: [{ type: 'text', text: 'fixture' }] }] })) {}
} catch (error) { requestError = error }
assert.equal(requestedAccount, 'b', '401 after account rotation must refresh the account that was rejected')
assert.equal(requestTokens.at(-1), 'Bearer account-b-new')
assert.equal(requestError, undefined)
console.log('ok Gemini 401 refresh stays on the account that received it')

let failureWrites = 0, failureWarnings = []
const failureRow = { id: 'failure', credentialRef: 'failure-ref', refreshable: true }
const failureCtx = { provide() {}, logger: { info() {}, warn: message => failureWarnings.push(message) }, credentials: {
  resolve: async () => ({ value: JSON.stringify({ access_token: 'old', refresh_token: 'refresh', expiry: '2000-01-01T00:00:00Z' }) }),
  set: async () => { failureWrites++ },
} }
const failurePool = { listAccounts: async () => [failureRow], updateAccount: async (_id, patch) => Object.assign(failureRow, patch) }
const failureAuth = new GeminiAuth(failureCtx, { fetchImpl: async () => new Response('unavailable', { status: 503 }) })
await failureAuth.refreshAll(failurePool)
assert.equal(failureRow.refreshable, true)
assert.equal(failureWrites, 0)
assert.equal(failureWarnings.length, 1)
console.log('ok Gemini temporary upstream failure keeps account retryable')
for (const [status, body, expected] of [
  [503, { error: 'temporarily_unavailable', error_description: 'upstream certificate expired' }, true],
  [503, { error: 'invalid_grant', error_description: 'temporary upstream failure' }, true],
  [429, { error: 'temporarily_unavailable', error_description: 'upstream token expired' }, true],
  [400, { error: 'invalid_grant', error_description: 'Token has been expired or revoked' }, false],
  [400, { error: 'invalid_client', error_description: 'OAuth client misconfigured' }, true],
]) {
  const item = { id: 'fixture', credentialRef: 'fixture-ref', refreshable: true }
  const isolatedPool = { listAccounts: async () => [item], updateAccount: async (_id, patch) => Object.assign(item, patch) }
  const auth = new GeminiAuth(failureCtx, { fetchImpl: async () => Response.json(body, { status }) })
  await auth.refreshAll(isolatedPool)
  assert.equal(item.refreshable, expected, `OAuth HTTP ${status} ${body.error} refreshable`)
}
console.log('ok Gemini classifies OAuth token rejection separately from temporary or client errors')
const { refreshGeminiCredential, fetchGeminiUserInfo, startGeminiOAuthFlow } = await import('../vendor/channel-pack/src/gemini-oauth.ts')
const originalTimeout = AbortSignal.timeout
try {
  AbortSignal.timeout = () => AbortSignal.abort(new DOMException('fixture timeout', 'TimeoutError'))
  await assert.rejects(refreshGeminiCredential('fixture-refresh', { fetcher: async (_url, init) => {
    if (!init.signal) throw new Error('missing timeout signal')
    init.signal.throwIfAborted()
  } }), error => error.name === 'TimeoutError')
  let identityFailure = ''
  const identity = await fetchGeminiUserInfo('fixture-access', { fetcher: async (_url, init) => {
    if (!init.signal) throw new Error('missing timeout signal')
    init.signal.throwIfAborted()
  }, onFailure: reason => { identityFailure = reason } })
  assert.deepEqual(identity, {})
  assert.match(identityFailure, /fixture timeout/)
} finally { AbortSignal.timeout = originalTimeout }
console.log('ok Gemini token renewal and optional identity lookup have bounded network timeouts')
const { createChannelFetch } = await import('../vendor/channel-pack/src/channel-fetch.ts')
const directCalls = []
const directNetwork = createChannelFetch({ environment: {}, platform: 'win32', readSystemProxy: async () => '', fetchImpl: async (url, init) => {
  directCalls.push({ url, init })
  return Response.json({ access_token: 'fixture-direct', expires_in: 7200 })
} })
try {
  const directGrant = await refreshGeminiCredential('fixture-refresh', { fetcher: directNetwork.fetch })
  assert.equal(directGrant.access_token, 'fixture-direct')
  assert.equal(directCalls.length, 1)
  assert.equal(directCalls[0].init.dispatcher, undefined)
  assert.ok(directCalls[0].init.signal)
} finally { await directNetwork.close() }
console.log('ok Gemini token endpoint takes the direct route without proxy configuration')
for (const phase of ['exchange', 'userinfo']) {
  const entered = deferred(), release = deferred()
  let signal, saves = 0
  const flow = await startGeminiOAuthFlow({ timeoutMs: 5000, fetcher: async (url, init) => {
    if (phase === 'userinfo' && String(url).includes('/token')) return Response.json({ access_token: 'fixture-access', refresh_token: 'fixture-refresh', expires_in: 3600 })
    signal = init.signal
    entered.resolve(); await release.promise
    return phase === 'exchange' ? Response.json({ access_token: 'late', refresh_token: 'late-refresh', expires_in: 3600 }) : Response.json({ id: 'late', email: 'late@example.invalid' })
  } })
  const loginResult = flow.result.then(() => { saves++; return 'success' }, () => 'rejected')
  const loginUrl = new URL(flow.loginUrl)
  const callback = new URL(loginUrl.searchParams.get('redirect_uri'))
  callback.searchParams.set('state', loginUrl.searchParams.get('state')); callback.searchParams.set('code', 'fixture-code')
  const response = await localFetch(callback)
  assert.equal(response.status, 200)
  await response.text()
  await entered.promise
  const closing = flow.close()
  let timer
  const fast = await Promise.race([closing.then(() => true), new Promise(r => { timer = setTimeout(() => r(false), 150) })])
  clearTimeout(timer)
  const aborted = signal.aborted
  release.resolve()
  await closing
  assert.equal(fast, true, `${phase}: close should not wait for a stuck network request`)
  assert.equal(aborted, true)
  assert.equal(await loginResult, 'rejected')
  assert.equal(saves, 0)
}
console.log('ok Gemini close aborts in-flight exchange and identity lookups without late login')

const { consumeGeminiSse } = await import('../vendor/channel-pack/src/gemini-messages.ts')
for (const prefix of ['', 'data: {"response":{"candidates":[{"content":{"parts":[{"text":"partial"}]}}]}}\n\n']) {
  const response = new Response(prefix + 'data: {"error":{"code":400,"status":"INVALID_ARGUMENT","message":"fixture invalid argument"}}\n\n')
  await assert.rejects(async () => {
    for await (const _chunk of consumeGeminiSse({ body: response.body })) {}
  }, error => error.message.includes('fixture invalid argument') && error.status === 400)
}
console.log('ok Gemini stream preserves upstream errors even after partial output')
const namedStatus = new Response('data: {"error":{"status":"RESOURCE_EXHAUSTED","message":"fixture rate limited"}}\n\n')
await assert.rejects(async () => {
  for await (const _chunk of consumeGeminiSse({ body: namedStatus.body })) {}
}, error => error.status === 429 && error.message.includes('fixture rate limited'))
console.log('ok Gemini stream maps named upstream error status')

const { resolveGeminiProject, parseGeminiProject } = await import('../vendor/channel-pack/src/gemini-project.ts')
const projectProbe = await resolveGeminiProject({
  credential: { access_token: 'fixture' }, endpoints: ['https://fixture.invalid'],
  fetcher: async () => Response.json({ cloudaicompanionProject: { id: 'fixture-project', name: 'Fixture' } }),
})
assert.equal(projectProbe.project, 'fixture-project', 'Code Assist project objects must use their id')
assert.equal(parseGeminiProject({ cloudaicompanionProject: 'old-format' }), 'old-format')
assert.equal(parseGeminiProject({ currentTier: { cloudaicompanionProject: { id: 'tier-project' } } }), 'tier-project')
assert.equal(parseGeminiProject({ cloudaicompanionProject: { id: 7 } }), '')
const emptyProject = await resolveGeminiProject({ credential: { access_token: 'fixture' }, endpoints: ['https://fixture.invalid'], fetcher: async () => Response.json({}) })
assert.equal(emptyProject.project, 'aicode-consumers')
const failedProject = await resolveGeminiProject({ credential: { access_token: 'fixture' }, endpoints: ['https://fixture.invalid'], fetcher: async () => new Response('unavailable', { status: 503 }) })
assert.equal(failedProject.project, '')
assert.ok(failedProject.error.includes('503'))
console.log('ok Gemini project discovery accepts object-shaped project ids')
const projectAbort = new AbortController()
projectAbort.abort(new Error('fixture cancelled'))
let probeCalls = 0
await assert.rejects(resolveGeminiProject({
  credential: { access_token: 'fixture' }, signal: projectAbort.signal,
  endpoints: ['https://one.invalid', 'https://two.invalid'],
  fetcher: async (_url, init) => { probeCalls++; init.signal.throwIfAborted() },
}), /fixture cancelled/)
assert.ok(probeCalls <= 1, 'cancelled project discovery must not try remaining endpoints')
console.log('ok Gemini project discovery propagates caller cancellation')
const inferenceAbort = new AbortController()
const abortedFetch = new GeminiAdapter({
  credentialRef: 'fixture', resolveCredential: async () => b, refresh: async () => {}, project: 'fixture-project',
  fetchImpl: async () => { inferenceAbort.abort(new Error('fixture inference cancelled')); throw inferenceAbort.signal.reason },
})
await assert.rejects(async () => {
  for await (const _chunk of abortedFetch.stream({ model: 'gemini-3.8-flash', messages: [{ role: 'user', content: [{ type: 'text', text: 'fixture' }] }], signal: inferenceAbort.signal })) {}
}, error => error === inferenceAbort.signal.reason)
console.log('ok Gemini request cancellation propagates without transport reclassification')
const toolResponse = new Response('data: {"response":{"candidates":[{"content":{"parts":[{"functionCall":{"name":"read","args":{"path":"fixture"}},"thoughtSignature":"fixture-signature"}]},"finishReason":"STOP"}]}}\n\n')
const toolChunks = [], signatures = []
for await (const chunk of consumeGeminiSse({ body: toolResponse.body, onSignature: (...args) => signatures.push(args) })) toolChunks.push(chunk)
const toolEnd = toolChunks.find(chunk => chunk.type === 'block-end' && chunk.block.type === 'tool-call')
assert.equal(toolEnd.block.name, 'read')
assert.deepEqual(JSON.parse(toolEnd.block.arguments), { path: 'fixture' })
assert.equal(signatures[0][2], 'fixture-signature')
console.log('ok Gemini tool call and thought signature survive streamed response')
const partialTool = new Response('data: {"response":{"candidates":[{"content":{"parts":[{"functionCall":{"name":"write","partialArgs":[{"jsonPath":"$.content","stringValue":"partial","willContinue":true}],"willContinue":true}}]}}]}}\n\n')
let partialEmitted = false
await assert.rejects(async () => {
  for await (const chunk of consumeGeminiSse({ body: partialTool.body })) {
    if (chunk.type === 'tool-call-delta') partialEmitted = true
  }
}, /partial/i)
assert.equal(partialEmitted, false, 'incomplete arguments must never be emitted as an empty complete tool call')
console.log('ok Gemini rejects unrequested partial tool arguments instead of executing empty arguments')

// Optional diagnostic: a new login writes the same reference while an older refresh is in flight.
if (process.argv.some(arg => ['--relogin-race', '--delete-race', '--scheduled-delete-race', '--scheduled-relogin-race'].includes(arg))) {
  const entered = deferred(), finish = deferred()
  let record = JSON.stringify({ access_token: 'old', refresh_token: 'old-refresh', expiry: '2000-01-01T00:00:00Z' })
  const raceCtx = { provide() {}, logger: { info() {}, warn() {} }, credentials: {
    resolve: async () => record === undefined ? undefined : { value: record },
    set: async (_ref, next) => { record = next },
  } }
  const raceAuth = new GeminiAuth(raceCtx, { fetchImpl: async () => {
    entered.resolve(); await finish.promise
    return Response.json({ access_token: 'refresh-from-old', refresh_token: 'old-rotated', expires_in: 7200 })
  } })
  const scheduled = process.argv.some(arg => arg.startsWith('--scheduled-'))
  const running = scheduled ? raceAuth.refreshAll({
    listAccounts: async () => [{ id: 'race', credentialRef: 'same-ref', refreshable: true }],
    updateAccount: async () => {},
  }) : raceAuth.refreshAccountCredential('same-ref')
  await entered.promise
  const deleted = process.argv.some(arg => arg.endsWith('delete-race'))
  record = deleted ? undefined : JSON.stringify({ access_token: 'fresh-login', refresh_token: 'fresh-refresh', expiry: '2099-01-01T00:00:00Z' })
  finish.resolve()
  await running
  if (deleted) assert.equal(record, undefined, 'in-flight refresh must not recreate a deleted credential')
  else assert.equal(JSON.parse(record).access_token, 'fresh-login', 'in-flight refresh must not overwrite a newer login for the same reference')
}

// Diagnose the remaining check/write window in a store without atomic conditional writes.
if (process.argv.includes('--commit-race')) {
  const writing = deferred(), finish = deferred()
  let record = JSON.stringify({ access_token: 'old', refresh_token: 'old-refresh', expiry: '2000-01-01T00:00:00Z' })
  const raceCtx = { provide() {}, logger: { info() {}, warn() {} }, credentials: {
    resolve: async () => record === undefined ? undefined : { value: record },
    set: async (_ref, next) => { writing.resolve(); await finish.promise; record = next },
  } }
  const raceAuth = new GeminiAuth(raceCtx, { fetchImpl: async () => Response.json({ access_token: 'old-refresh-result', expires_in: 7200 }) })
  const running = raceAuth.refreshAccountCredential('same-ref')
  await writing.promise
  const { withCredentialWriteLock } = await import('../vendor/channel-pack/src/credential-write-lock.ts')
  let removed = false
  const deleting = withCredentialWriteLock(raceCtx.credentials, 'same-ref', async () => { record = undefined; removed = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(removed, false, 'delete waits for an already-started refresh write')
  finish.resolve()
  await Promise.all([running, deleting])
  if (record !== undefined) {
    console.error('FAIL coordinated deletion left stale credentials')
    process.exitCode = 1
  } else console.log('ok coordinated deletion wins after an in-flight Gemini refresh write')
}

// Models the shared RPC's current pending-write coordination during deletion.
if (process.argv.includes('--pending-persist-race')) {
  const writing = deferred(), finish = deferred()
  let stored
  const pending = new Map([['fixture-account', { close: async () => {} }]])
  const writes = new Map()
  const raceCtx = { provide() {}, credentials: { set: async (_ref, value) => { writing.resolve(); await finish.promise; stored = value } } }
  const auth = new GeminiAuth(raceCtx)
  const saving = auth.persistLogin({ access_token: 'fixture-access', refresh_token: 'fixture-refresh' }, { refName: 'fixture-ref' })
  writes.set('fixture-account', saving)
  await writing.promise
  const deleting = (async () => {
    const login = pending.get('fixture-account')
    pending.delete('fixture-account')
    await login?.close()
    await writes.get('fixture-account')?.catch(() => {})
    stored = undefined
  })()
  finish.resolve()
  await Promise.all([saving, deleting])
  if (stored !== undefined) {
    console.error('FAIL pending login can restore a credential after account deletion')
    process.exitCode = 1
  } else console.log('ok current RPC coordination waits for Gemini login persistence before deletion (simulated)')
}
