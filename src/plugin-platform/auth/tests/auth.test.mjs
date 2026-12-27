import { describe, test } from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createHash, randomUUID } from 'node:crypto'
import { execFile, fork } from 'node:child_process'
import { inspect, promisify } from 'node:util'
import { openAuthAuthority } from '../index.mjs'
import { assertContract } from '../../../../packages/plugin-sdk/src/index.mjs'
import { preparePrivateDirectory, verifyPrivatePaths } from '../security.mjs'
import { allow, TEST_ADMINISTRATORS_SID, TEST_STRANGER_SID, TEST_SYSTEM_SID, TEST_USER_SID, withWindowsAclStub } from '../../tests/fixtures/windows-private-acl-fixture.mjs'

const execute = promisify(execFile)
const childScript = fileURLToPath(new URL('./fixtures/authority-child.mjs', import.meta.url))
const scope = { packageId: 'fixture-package', providerId: 'fixture-provider' }
const method = (kind = 'api-key', extra = {}) => ({ id: kind, label: `Fixture ${kind}`, kind, inputSchema: { type: 'object', properties: { arbitraryName: { type: 'string' } } }, resumable: true, ...extra })
const credential = (tag = randomUUID(), extra = {}) => ({ secrets: { unusualName: `fixture-private-${tag}`, secondUnusualName: `fixture-private-second-${tag}` }, ...extra })
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const defer = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b }); return { promise, resolve, reject } }
const errorCode = code => error => { assert.equal(error.code, code); return true }
const anyCode = codes => error => { assert.ok(codes.includes(error.code)); return true }
const correlation = session => ({ transactionId: session.transactionId, nonce: session.nonce, ...(session.callbackUri ? { callbackUri: session.callbackUri } : {}) })
const host = { network: { request: async () => ({ fixture: true }) }, browser: { open: async () => ({ fixture: true }) }, presentation: { present: async () => ({ fixture: true }) } }

function fakeClock(start = 1_700_000_000_000) {
  let now = start, next = 0
  const timers = new Map()
  return {
    now: () => now,
    setTimeout(fn, ms) { const id = ++next; timers.set(id, { fn, at: now + ms }); return id },
    clearTimeout(id) { timers.delete(id) },
    advance(ms) { now += ms; for (const [id, entry] of [...timers]) if (entry.at <= now) { timers.delete(id); entry.fn() } },
  }
}
async function fixture(t, options = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-auth-fixture-'))
  let authority
  t.after(async () => {
    await authority?.close().catch(() => {})
    assert.ok(directory.startsWith(path.join(os.tmpdir(), 'ofm-auth-fixture-')) && path.dirname(directory) === os.tmpdir())
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  authority = await openAuthAuthority({ directory, policy: () => true, ...options })
  return { directory, get a() { return authority }, async reopen(extra = {}) { await authority.close(); authority = await openAuthAuthority({ directory, policy: () => true, ...options, ...extra }); return authority } }
}
function register(a, adapter = {}, { methods = [method()], provider = scope, ...extra } = {}) {
  return a.registerProvider({ ...provider, methods, adapter: { begin: async () => ({ state: 'waiting', privateState: null }), step: async () => ({ state: 'completed', credential: credential() }), ...adapter }, ...extra })
}
async function login(a, value = credential(), provider = scope) {
  const marker = randomUUID()
  const methods = [method('api-key', { id: marker })]
  // Each helper login registers a separate provider only if not already registered.
  try { register(a, { begin: async ({ input }) => ({ state: 'completed', credential: input }) }, { provider, methods }) } catch (error) { if (error.code !== 'AUTH_INVALID_INPUT') throw error }
  const actual = a.auth.methods(provider)[0].method.id
  const session = await a.auth.begin({ ...provider, methodId: actual, input: value })
  return a.accounts.get(session.accountRef)
}
async function readCredential(a, ref) { return a.withCredential(ref, ({ credential: value }) => value) }
async function blockStaging(directory) { await fs.mkdir(path.join(directory, '.vault.next'), { mode: 0o700 }) }
async function unblockStaging(directory) { await fs.rmdir(path.join(directory, '.vault.next')) }

test('shared authentication adapters receive the registered package and provider before an account exists', async t => {
  const f = await fixture(t), seen = []
  const adapter = {
    async begin(context) { seen.push({ stage: 'begin', ...context }); return { state: 'waiting', privateState: { providerId: context.providerId } } },
    async step(context) { seen.push({ stage: 'step', ...context }); assert.equal(context.privateState.providerId, context.providerId); return { state: 'completed', credential: credential(context.providerId) } },
  }
  for (const providerId of ['fixture-cn', 'fixture-global']) {
    const provider = { packageId: scope.packageId, providerId }
    register(f.a, adapter, { provider })
    const session = await f.a.auth.begin({ ...provider, methodId: 'api-key', input: {} })
    const completed = await f.a.auth.step({ ...correlation(session), input: {} })
    assert.equal(completed.accountRef.providerId, providerId)
  }
  assert.deepEqual(seen.map(({ stage, packageId, providerId }) => ({ stage, packageId, providerId })), ['fixture-cn', 'fixture-global'].flatMap(providerId => ['begin', 'step'].map(stage => ({ stage, packageId: scope.packageId, providerId }))))
  assert.equal(seen[0].accountRef, undefined)
})

test('auth.begin rejects a missing required input field before the adapter runs', async t => {
  const f = await fixture(t), seen = []
  const methods = [method('form', { inputSchema: { type: 'object', properties: { userId: { type: 'string' } }, required: ['userId'] } })]
  register(f.a, { begin: async ({ input }) => { seen.push(input); return { state: 'waiting', privateState: null } } }, { methods })
  await assert.rejects(f.a.auth.begin({ ...scope, methodId: 'form', input: {} }), errorCode('AUTH_INVALID_INPUT'))
  await assert.rejects(f.a.auth.begin({ ...scope, methodId: 'form' }), errorCode('AUTH_INVALID_INPUT'))
  await assert.rejects(f.a.auth.begin({ ...scope, methodId: 'form', input: { userId: 7 } }), errorCode('AUTH_INVALID_INPUT'))
  assert.deepEqual(seen, [])
  const session = await f.a.auth.begin({ ...scope, methodId: 'form', input: { userId: 'fixture-user' } })
  assert.equal(session.state, 'waiting')
  assert.deepEqual(seen, [{ userId: 'fixture-user' }])
})

test('waiting adapter sessions release private resources on cancel, expiry and authority close', async t => {
  const clock = fakeClock(), f = await fixture(t, { clock }), cancelled = []
  register(f.a, { cancel: async input => { cancelled.push({ id: input.transactionId, state: input.privateState, reason: input.reason }) }, begin: async () => ({ state: 'waiting', privateState: { resource: 'private-session' } }) })
  const begin = () => f.a.auth.begin({ ...scope, methodId: 'api-key', input: { arbitraryName: 'test' }, timeoutMs: 1000 })
  const first = await begin(); await f.a.auth.cancel(correlation(first)); await f.a.auth.cancel(correlation(first))
  assert.equal(cancelled.length, 1); assert.equal(cancelled[0].reason, 'cancelled'); assert.deepEqual(cancelled[0].state, { resource: 'private-session' })
  const expired = await begin(); clock.advance(1001); await f.a.auth.expire()
  assert.equal((await f.a.auth.get(expired.transactionId)).state, 'expired')
  assert.equal(cancelled.filter(row => row.id === expired.transactionId).length, 1)
  const last = await begin(); await f.a.close()
  assert.equal(cancelled.find(row => row.id === last.transactionId).reason, 'closed')
})

test('auth private paths accept Administrators ownership only for members and reject foreign or Deny ACEs', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-auth-admin-acl-'))
  t.after(async () => {
    assert.ok(directory.startsWith(path.join(os.tmpdir(), 'ofm-auth-admin-acl-')) && path.dirname(directory) === os.tmpdir())
    await fs.rm(directory, { recursive: true, force: true })
  })
  const privateAcl = [{ owner: TEST_ADMINISTRATORS_SID, rules: [allow(TEST_USER_SID), allow(TEST_SYSTEM_SID)] }]
  await withWindowsAclStub({ member: true, acl: privateAcl }, async ({ state, importFresh }) => {
    const { preparePrivateDirectory: prepare, verifyPrivatePaths: verify } = await importFresh(new URL('../security.mjs', import.meta.url))
    assert.equal(await prepare(directory), await fs.realpath(directory))
    assert.ok(state.calls.whoami.some(args => args.includes('/groups')))
    assert.ok(state.calls.icacls.at(-1).includes(`*${TEST_USER_SID}:(OI)(CI)F`))
    assert.ok(state.calls.icacls.at(-1).includes('*S-1-5-18:(OI)(CI)F'))
    state.acl = [{ owner: TEST_ADMINISTRATORS_SID, rules: [allow(TEST_ADMINISTRATORS_SID), allow(TEST_SYSTEM_SID)] }]
    await assert.rejects(prepare(directory), errorCode('AUTH_STORAGE_UNSAFE'))
    state.acl = [{ owner: TEST_ADMINISTRATORS_SID, rules: [allow(TEST_USER_SID), allow(TEST_ADMINISTRATORS_SID), allow(TEST_SYSTEM_SID)] }]
    await assert.rejects(prepare(directory), errorCode('AUTH_STORAGE_UNSAFE'))
    state.acl = [{ owner: TEST_ADMINISTRATORS_SID, rules: [allow(TEST_USER_SID), allow(TEST_SYSTEM_SID), allow('S-1-1-0')] }]
    await assert.rejects(verify([directory]), errorCode('AUTH_STORAGE_UNSAFE'))
    state.acl = [{ owner: TEST_ADMINISTRATORS_SID, rules: [allow(TEST_USER_SID), allow(TEST_SYSTEM_SID), { sid: 'S-1-5-32-545', type: 'Deny' }] }]
    await assert.rejects(verify([directory]), errorCode('AUTH_STORAGE_UNSAFE'))
    state.acl = [{ owner: TEST_STRANGER_SID, rules: [allow(TEST_STRANGER_SID), allow(TEST_SYSTEM_SID)] }]
    await assert.rejects(verify([directory]), errorCode('AUTH_STORAGE_UNSAFE'))
  })
  await withWindowsAclStub({ member: false, acl: privateAcl }, async ({ importFresh }) => {
    const { preparePrivateDirectory: prepare } = await importFresh(new URL('../security.mjs', import.meta.url))
    await assert.rejects(prepare(directory), errorCode('AUTH_STORAGE_UNSAFE'))
  })
})
async function child(t, mode, directory) {
  const proc = fork(childScript, [mode, directory], { stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true, timeout: 20_000 })
  proc.stdout.resume(); proc.stderr.resume()
  t.after(() => { if (proc.exitCode === null && proc.signalCode === null) proc.kill() })
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('Fixture child startup deadline')), 15_000)
    proc.once('message', message => { clearTimeout(timer); message?.ready ? resolve() : reject(new Error('Fixture child not ready')) })
    proc.once('exit', () => { clearTimeout(timer); reject(new Error('Fixture child exited before readiness')) })
    proc.once('error', error => { clearTimeout(timer); reject(error) })
  })
  return proc
}
async function stopChild(proc, signal = false) {
  const exited = new Promise(resolve => proc.once('exit', resolve))
  if (signal) proc.kill(); else proc.send('close')
  await exited
}

describe('F03 authentication authority: fixture protocols, actual private filesystem and processes', { concurrency: 3, timeout: 400_000 }, () => {
  for (const stage of ['begin', 'step']) test(`host cancellation aborts ${stage} and rejects a late credential commit`, { timeout: 45_000 }, async t => {
    const f = await fixture(t), entered = defer(), completed = defer(), controller = new AbortController()
    let context
    register(f.a, { [stage]: async value => { context = value; entered.resolve(); return completed.promise } })
    const waiting = stage === 'step' ? await f.a.auth.begin({ ...scope, methodId: 'api-key' }) : null
    const pending = stage === 'begin'
      ? f.a.auth.begin({ ...scope, methodId: 'api-key' }, { signal: controller.signal })
      : f.a.auth.step({ ...correlation(waiting), input: {} }, { signal: controller.signal })
    const rejected = assert.rejects(pending, errorCode('AUTH_CANCELLED'))
    await entered.promise; assert.equal(context.signal.aborted, false)
    controller.abort(); await rejected
    assert.equal(context.signal.aborted, true)
    assert.equal((await f.a.auth.get(context.transactionId)).state, 'cancelled')
    completed.resolve({ state: 'completed', credential: credential() })
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(f.a.accounts.list().length, 0)
    await f.reopen()
    assert.equal(f.a.accounts.list().length, 0)
    assert.equal((await f.a.auth.get(context.transactionId)).state, 'cancelled')
  })

  test('pre-cancelled host authentication creates no transaction or adapter call', { timeout: 45_000 }, async t => {
    const f = await fixture(t), controller = new AbortController(); let calls = 0
    register(f.a, { begin: async () => { calls++; return { state: 'completed', credential: credential() } } })
    controller.abort()
    await assert.rejects(f.a.auth.begin({ ...scope, methodId: 'api-key' }, { signal: controller.signal }), errorCode('AUTH_CANCELLED'))
    assert.equal(calls, 0); assert.equal(f.a.health().sessions, 0)
  })

  test('durable package purge epochs remove only their credentials and do not replay after restart', { timeout: 45_000 }, async t => {
    const f = await fixture(t), first = await login(f.a), otherScope = { packageId: 'other-package', providerId: scope.providerId }, other = await login(f.a, credential(), otherScope)
    const epochs = { [scope.packageId]: randomUUID() }
    assert.deepEqual(await f.a.reconcilePackagePurges(epochs), { purgedPackages: 1 })
    assert.equal(f.a.accounts.list(scope).length, 0)
    assert.equal(f.a.accounts.get(other.accountRef).state, 'ready')
    await assert.rejects(f.a.withCredential(first.accountRef, () => true), errorCode('AUTH_ACCOUNT_NOT_FOUND'))
    const fresh = await login(f.a)
    await f.reopen()
    assert.deepEqual(await f.a.reconcilePackagePurges(epochs), { purgedPackages: 0 })
    assert.equal(f.a.accounts.list(scope).length, 1)
    register(f.a)
    assert.equal(f.a.accounts.get(fresh.accountRef).state, 'ready')
    await f.a.reconcilePackagePurges({ [scope.packageId]: randomUUID() })
    assert.equal(f.a.accounts.list(scope).length, 0)
    assert.equal(f.a.accounts.get(other.accountRef).state, 'ready')
  })

  test('AES-GCM vault is encrypted on disk and real platform permissions protect directory/key/vault', { timeout: 45_000 }, async t => {
    const f = await fixture(t), value = credential()
    await login(f.a, value)
    const raw = await fs.readFile(path.join(f.directory, 'vault.json'), 'utf8'), envelope = JSON.parse(raw)
    assert.equal(envelope.algorithm, 'aes-256-gcm')
    for (const secret of Object.values(value.secrets)) assert.ok(!raw.includes(secret))
    assert.ok(!raw.includes(scope.packageId)); assert.equal((await fs.readFile(path.join(f.directory, 'master.key'))).length, 32)
    await verifyPrivatePaths([f.directory, path.join(f.directory, 'master.key'), path.join(f.directory, 'vault.json')])
  })

  test('committed account and credential survive an authority restart with unchanged references/revision', { timeout: 45_000 }, async t => {
    const f = await fixture(t), value = credential(), account = await login(f.a, value)
    await f.reopen()
    assert.deepEqual(f.a.accounts.get(account.accountRef), account)
    assert.ok(digest(await readCredential(f.a, account.accountRef)) === digest(value))
  })

  test('multiple accounts, package/provider scopes, ordering and detached public metadata', { timeout: 45_000 }, async t => {
    const f = await fixture(t), first = await login(f.a), second = await login(f.a)
    const other = await login(f.a, credential(), { packageId: 'other-package', providerId: scope.providerId })
    assert.equal(f.a.accounts.list(scope).length, 2); assert.equal(f.a.accounts.list().length, 3)
    assert.notEqual(first.accountRef.accountId, second.accountRef.accountId)
    const updated = await f.a.accounts.update(second.accountRef, { expectedRevision: 1, order: 0, label: 'Renamed fixture account', modelAllowlist: ['model-one'] })
    assert.equal(updated.revision, 2); assert.deepEqual(updated.modelAllowlist, ['model-one'])
    updated.modelAllowlist.push('mutated-copy'); updated.accountRef.accountId = 'changed'
    assert.deepEqual(f.a.accounts.get(second.accountRef).modelAllowlist, ['model-one'])
    assert.equal(f.a.accounts.get(other.accountRef).revision, 1)
    await assert.rejects(f.a.accounts.update(first.accountRef, { expectedRevision: 1, credential: { token: 'never' } }), errorCode('AUTH_INVALID_INPUT'))
  })

  test('public sessions/accounts conform to SDK and contain no credential, private state, callback code or adapter text', { timeout: 45_000 }, async t => {
    const f = await fixture(t), value = credential(), hidden = `fixture-hidden-${randomUUID()}`
    register(f.a, { begin: async () => ({ state: 'waiting', privateState: { unusual: hidden }, presentation: { arbitrary: hidden }, prompt: { inventedField: hidden }, arbitraryField: hidden }), step: async () => ({ state: 'completed', credential: value, account: { label: hidden }, tokenUnderUnknownKey: hidden }) })
    const waiting = await f.a.auth.begin({ ...scope, methodId: 'api-key', input: { arbitraryName: hidden } })
    assertContract('AuthSession', waiting); assert.equal(waiting.accountRef, undefined)
    const completed = await f.a.auth.step({ ...correlation(waiting), input: { callbackCode: hidden } })
    assertContract('AuthSession', completed); assertContract('AccountSummary', f.a.accounts.get(completed.accountRef))
    const exports = JSON.stringify([waiting, completed, f.a.snapshot(), f.a.exportPublic(), f.a, inspect(f.a)])
    assert.ok(!exports.includes(hidden)); for (const secret of Object.values(value.secrets)) assert.ok(!exports.includes(secret))
  })

  test('redaction treats every private value as a secret regardless of key name', { timeout: 45_000 }, async t => {
    const f = await fixture(t), value = credential(), account = await login(f.a, value)
    await f.a.accounts.update(account.accountRef, { expectedRevision: 1, label: `prefix ${value.secrets.unusualName}` })
    assert.ok(!JSON.stringify(f.a.snapshot()).includes(value.secrets.unusualName))
    await assert.rejects(f.a.withCredential(account.accountRef, () => { throw new Error(value.secrets.secondUnusualName) }), error => {
      assert.equal(error.code, 'AUTH_ADAPTER_FAILED'); assert.ok(!String(error.stack).includes(value.secrets.secondUnusualName)); return true
    })
  })

  test('capability claims require connected request/open/present functions and an explicit adapter', { timeout: 45_000 }, async t => {
    const f = await fixture(t, { host: { network: {}, browser: {}, presentation: {} } })
    const results = register(f.a, {}, { methods: ['api-key', 'manual', 'form', 'oauth-pkce', 'device-code', 'qr', 'browser'].map(kind => method(kind)) })
    assert.deepEqual(results.filter(entry => entry.available).map(entry => entry.method.kind), ['api-key', 'manual', 'form'])
    await assert.rejects(f.a.auth.begin({ ...scope, methodId: 'browser', input: null }), errorCode('AUTH_METHOD_UNAVAILABLE'))
    const missing = f.a.registerProvider({ packageId: 'unconnected', providerId: 'unconnected', methods: [method()], adapter: {} })
    assert.equal(missing[0].available, false); assert.equal(missing[0].reason, 'AUTH_ADAPTER_NOT_CONNECTED')
  })

  for (const kind of ['api-key', 'manual', 'form', 'device-code', 'qr', 'browser']) test(`${kind} uses dynamic begin/step and a private presentation port`, { timeout: 45_000 }, async t => {
    const f = await fixture(t, { host }), hidden = `fixture-private-presentation-${randomUUID()}`, value = credential()
    register(f.a, { begin: async ({ input, host: injected }) => {
      assert.equal(input.arbitraryName, hidden)
      if (['device-code', 'qr', 'browser'].includes(kind)) assert.equal(typeof injected.network.request, 'function')
      return { state: 'waiting', privateState: { opaqueState: hidden }, presentation: { payloadUnderUnknownKey: hidden } }
    }, step: async ({ privateState }) => { assert.equal(privateState.opaqueState, hidden); return { state: 'completed', credential: value } } }, { methods: [method(kind)] })
    const session = await f.a.auth.begin({ ...scope, methodId: kind, input: { arbitraryName: hidden } })
    assert.equal(session.state, 'waiting'); assert.ok(!JSON.stringify(session).includes(hidden)); assert.equal(session.prompt.fields[0].sensitive, true)
    assert.equal(await f.a.withPresentation(correlation(session), presentation => presentation.payloadUnderUnknownKey === hidden), true)
    const completed = await f.a.auth.step({ ...correlation(session), input: {} })
    assert.equal(completed.state, 'completed'); assert.ok(digest(await readCredential(f.a, completed.accountRef)) === digest(value))
    await assert.rejects(f.a.withPresentation(correlation(session), () => null), errorCode('AUTH_SESSION_TERMINAL'))
  })

  test('OAuth PKCE uses random verifier, S256, strict callback/nonce/state correlation and hides callback code', { timeout: 45_000 }, async t => {
    const f = await fixture(t, { host }), callbackUri = 'http://127.0.0.1:51234/auth/callback', code = `fixture-code-${randomUUID()}`
    let pkce, steps = 0
    register(f.a, { begin: async context => { pkce = context.pkce; return { state: 'waiting', privateState: { opaque: 'fixture' } } }, step: async context => {
      steps++; assert.equal(context.input.code, code); assert.equal(context.pkce.verifier, pkce.verifier)
      return { state: 'completed', credential: credential() }
    } }, { methods: [method('oauth-pkce')], callbackUris: [callbackUri] })
    const session = await f.a.auth.begin({ ...scope, methodId: 'oauth-pkce', callbackUri, input: null })
    assert.equal(pkce.method, 'S256'); assert.ok(pkce.verifier.length >= 43 && pkce.verifier.length <= 128)
    assert.equal(createHash('sha256').update(pkce.verifier).digest('base64url'), pkce.challenge)
    for (const wrong of [{ nonce: 'wrong-fixture-nonce-00000' }, { callbackUri: 'http://127.0.0.1:51235/auth/callback' }, { input: { code, state: 'wrong-fixture-state' } }]) {
      await assert.rejects(f.a.auth.step({ ...correlation(session), input: { code, state: session.nonce }, ...wrong }), errorCode('AUTH_CORRELATION_FAILED'))
    }
    assert.equal(steps, 0)
    const done = await f.a.auth.step({ ...correlation(session), input: { code, state: session.nonce } })
    assert.equal(steps, 1); const exported = JSON.stringify([session, done, f.a.exportPublic()])
    assert.ok(!exported.includes(code) && !exported.includes(pkce.verifier))
  })

  test('callback allowlist rejects remote cleartext HTTP, query secrets and unregistered URIs', { timeout: 45_000 }, async t => {
    const f = await fixture(t, { host })
    for (const uri of ['http://example.org/auth', 'https://example.org/auth?credential=private', 'https://user:pass@example.org/auth', 'https://example.org/auth#private']) {
      assert.throws(() => register(f.a, {}, { provider: { packageId: randomUUID(), providerId: 'test' }, callbackUris: [uri] }), errorCode('AUTH_INVALID_INPUT'))
    }
    register(f.a, {}, { methods: [method('oauth-pkce')], callbackUris: ['ofm-fixture://auth/callback'] })
    await assert.rejects(f.a.auth.begin({ ...scope, methodId: 'oauth-pkce', callbackUri: 'ofm-fixture://other/callback', input: null }), errorCode('AUTH_CORRELATION_FAILED'))
  })

  test('nonce/session identifiers are unique and beginning authentication creates no artificial account', { timeout: 45_000 }, async t => {
    const f = await fixture(t); register(f.a)
    const sessions = await Promise.all(Array.from({ length: 8 }, () => f.a.auth.begin({ ...scope, methodId: 'api-key', input: null })))
    assert.equal(new Set(sessions.map(session => session.nonce)).size, 8); assert.equal(new Set(sessions.map(session => session.transactionId)).size, 8)
    assert.equal(f.a.accounts.list().length, 0)
  })

  for (const stage of ['begin', 'step']) test(`cancel during pending ${stage} aborts the operation and late success cannot create credentials`, { timeout: 45_000 }, async t => {
    const f = await fixture(t), entered = defer(), release = defer(); let signal
    register(f.a, { [stage]: async context => { signal = context.signal; entered.resolve(); await release.promise; return { state: 'completed', credential: credential() } } })
    let pending, session
    if (stage === 'begin') { pending = f.a.auth.begin({ ...scope, methodId: 'api-key', input: null }); pending.catch(() => {}); await entered.promise; session = f.a.snapshot().sessions[0] }
    else { session = await f.a.auth.begin({ ...scope, methodId: 'api-key', input: null }); pending = f.a.auth.step({ ...correlation(session), input: {} }); pending.catch(() => {}); await entered.promise }
    const cancelled = await f.a.auth.cancel(correlation(session))
    assert.equal(cancelled.state, 'cancelled'); assert.equal(signal.aborted, true)
    release.resolve(); await assert.rejects(pending, errorCode('AUTH_CANCELLED'))
    assert.equal(f.a.accounts.list().length, 0)
    assert.equal((await f.a.auth.cancel(correlation(session))).state, 'cancelled')
    await assert.rejects(f.a.auth.cancel({ ...correlation(session), nonce: 'wrong-fixture-nonce-000' }), errorCode('AUTH_CORRELATION_FAILED'))
  })

  test('expiry aborts an uncooperative pending adapter and rejects late authentication success', { timeout: 45_000 }, async t => {
    const clock = fakeClock(), f = await fixture(t, { clock }), entered = defer(), release = defer(); let signal
    register(f.a, { begin: async context => { signal = context.signal; entered.resolve(); await release.promise; return { state: 'completed', credential: credential() } } })
    const pending = f.a.auth.begin({ ...scope, methodId: 'api-key', input: null, timeoutMs: 50 }); pending.catch(() => {})
    await entered.promise; clock.advance(51)
    await assert.rejects(pending, errorCode('AUTH_EXPIRED')); assert.equal(signal.aborted, true)
    release.resolve(); assert.equal(f.a.accounts.list().length, 0); assert.equal((await f.a.auth.get(f.a.snapshot().sessions[0].transactionId)).state, 'expired')
  })

  test('expiry abort is independent of persisting the terminal state when actual IO is blocked', { timeout: 45_000 }, async t => {
    const clock = fakeClock(), f = await fixture(t, { clock }), entered = defer()
    register(f.a, { begin: async () => { entered.resolve(); return new Promise(() => {}) } })
    const pending = f.a.auth.begin({ ...scope, methodId: 'api-key', input: null, timeoutMs: 50 }); pending.catch(() => {})
    await entered.promise; await blockStaging(f.directory); clock.advance(51)
    await assert.rejects(pending, errorCode('AUTH_EXPIRED')); assert.equal(f.a.accounts.list().length, 0)
    await unblockStaging(f.directory); await f.a.auth.expire()
  })

  test('resumable waiting session restores encrypted private state after restart', { timeout: 45_000 }, async t => {
    const f = await fixture(t), hidden = `fixture-resume-${randomUUID()}`
    const adapter = { begin: async () => ({ state: 'waiting', privateState: { value: hidden } }), step: async ({ privateState }) => { assert.equal(privateState.value, hidden); return { state: 'completed', credential: credential() } } }
    register(f.a, adapter)
    const session = await f.a.auth.begin({ ...scope, methodId: 'api-key', input: null })
    await f.reopen(); register(f.a, adapter)
    assert.equal((await f.a.auth.get(session.transactionId)).state, 'waiting')
    assert.equal((await f.a.auth.step({ ...correlation(session), input: {} })).state, 'completed')
    assert.ok(!JSON.stringify(f.a.exportPublic()).includes(hidden))
  })

  test('nonresumable waiting authentication becomes a fixed restart-required error', { timeout: 45_000 }, async t => {
    const f = await fixture(t); register(f.a, {}, { methods: [method('api-key', { resumable: false })] })
    const session = await f.a.auth.begin({ ...scope, methodId: 'api-key', input: null })
    await f.reopen()
    const restored = await f.a.auth.get(session.transactionId)
    assert.equal(restored.state, 'failed'); assert.equal(restored.error.code, 'AUTH_RESTART_REQUIRED')
  })

  test('crashed pending begin never replays automatically after recovery', { timeout: 60_000 }, async t => {
    const f = await fixture(t); await f.a.close()
    const proc = await child(t, 'pending', f.directory); await stopChild(proc, true)
    await f.reopen()
    const sessions = f.a.snapshot().sessions
    assert.equal(sessions.length, 1); assert.equal(sessions[0].state, 'failed'); assert.equal(sessions[0].error.code, 'AUTH_RESTART_REQUIRED')
  })

  test('changed authentication method cannot resume a session under different semantics', { timeout: 45_000 }, async t => {
    const f = await fixture(t); register(f.a)
    const session = await f.a.auth.begin({ ...scope, methodId: 'api-key', input: null })
    await f.reopen(); register(f.a, {}, { methods: [method('api-key', { label: 'Changed fixture method' })] })
    await assert.rejects(f.a.auth.step({ ...correlation(session), input: {} }), errorCode('AUTH_METHOD_CHANGED'))
  })

  test('missing master key never resets or overwrites an existing credential vault', { timeout: 45_000 }, async t => {
    const f = await fixture(t); await login(f.a); await f.a.close()
    const before = digest(await fs.readFile(path.join(f.directory, 'vault.json')))
    await fs.unlink(path.join(f.directory, 'master.key'))
    await assert.rejects(f.reopen(), errorCode('AUTH_STORAGE_CORRUPT'))
    assert.equal(digest(await fs.readFile(path.join(f.directory, 'vault.json'))), before)
  })

  test('authenticated encryption rejects tampering without fallback or silent overwrite', { timeout: 45_000 }, async t => {
    const f = await fixture(t); await login(f.a); await f.a.close()
    const file = path.join(f.directory, 'vault.json'), envelope = JSON.parse(await fs.readFile(file, 'utf8'))
    envelope.tag = Buffer.alloc(16, 7).toString('base64'); await fs.writeFile(file, JSON.stringify(envelope))
    const before = digest(await fs.readFile(file))
    await assert.rejects(f.reopen(), errorCode('AUTH_STORAGE_CORRUPT')); assert.equal(digest(await fs.readFile(file)), before)
  })

  test('unknown vault version is rejected and preserved for migration by a compatible host', { timeout: 45_000 }, async t => {
    const f = await fixture(t); await f.a.close()
    const file = path.join(f.directory, 'vault.json'), envelope = JSON.parse(await fs.readFile(file, 'utf8'))
    envelope.version = 99; await fs.writeFile(file, JSON.stringify(envelope))
    await assert.rejects(f.reopen(), errorCode('AUTH_STORAGE_VERSION'))
    assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).version, 99)
  })

  test('second authority in the same process is rejected and cannot remove the live lock', { timeout: 45_000 }, async t => {
    const f = await fixture(t), file = path.join(f.directory, '.authority.lock'), before = await fs.readFile(file, 'utf8')
    await assert.rejects(openAuthAuthority({ directory: f.directory }), errorCode('AUTH_LOCKED'))
    assert.equal(await fs.readFile(file, 'utf8'), before)
    await login(f.a)
  })

  test('another process is refused while authority is live and may acquire after clean close', { timeout: 60_000 }, async t => {
    const f = await fixture(t)
    try { await execute(process.execPath, [childScript, 'probe', f.directory], { timeout: 20_000, windowsHide: true }); assert.fail('second process must be refused') }
    catch (error) { assert.ok(error.stdout.includes('AUTH_LOCKED')) }
    await f.a.close()
    const { stdout } = await execute(process.execPath, [childScript, 'probe', f.directory], { timeout: 20_000, windowsHide: true })
    assert.equal(stdout.trim(), 'OPENED')
  })

  test('dead process lock is recovered under an acquisition guard without stealing a live lock', { timeout: 60_000 }, async t => {
    const f = await fixture(t); await f.a.close()
    const proc = await child(t, 'hold', f.directory), before = JSON.parse(await fs.readFile(path.join(f.directory, '.authority.lock'), 'utf8'))
    await stopChild(proc, true); await f.reopen()
    const after = JSON.parse(await fs.readFile(path.join(f.directory, '.authority.lock'), 'utf8'))
    assert.notEqual(after.nonce, before.nonce); assert.equal(after.pid, process.pid)
  })

  test('abandoned recovery guard fails closed and is never deleted speculatively', { timeout: 45_000 }, async t => {
    const f = await fixture(t); await f.a.close()
    const file = path.join(f.directory, '.authority.guard')
    await fs.writeFile(file, 'fixture-abandoned-guard', { mode: 0o600 })
    await assert.rejects(f.reopen(), errorCode('AUTH_LOCK_RECOVERY_REQUIRED'))
    assert.equal(await fs.readFile(file, 'utf8'), 'fixture-abandoned-guard')
  })

  test('lock release checks owner nonce and refuses to delete a replaced lock', { timeout: 45_000 }, async t => {
    const f = await fixture(t), file = path.join(f.directory, '.authority.lock'), original = await fs.readFile(file, 'utf8'), changed = JSON.parse(original)
    changed.nonce = randomUUID(); await fs.writeFile(file, JSON.stringify(changed))
    await assert.rejects(f.a.close(), errorCode('AUTH_LOCK_RECOVERY_REQUIRED'))
    assert.equal(JSON.parse(await fs.readFile(file, 'utf8')).nonce, changed.nonce)
    // Explicit fixture cleanup only; production never removes a replaced lock.
    await fs.writeFile(file, original); await fs.unlink(file)
  })

  test('uncommitted staging file is discarded on restart without changing usable credentials', { timeout: 45_000 }, async t => {
    const f = await fixture(t), value = credential(), account = await login(f.a, value); await f.a.close()
    await fs.writeFile(path.join(f.directory, '.vault.next'), 'fixture-uncommitted-opaque-bytes', { mode: 0o600 })
    await f.reopen()
    assert.ok(digest(await readCredential(f.a, account.accountRef)) === digest(value))
    await assert.rejects(fs.access(path.join(f.directory, '.vault.next')))
  })

  test('hard-linked private key is rejected before reading credential bytes', { timeout: 45_000 }, async t => {
    const f = await fixture(t); await f.a.close()
    await fs.link(path.join(f.directory, 'master.key'), path.join(f.directory, 'fixture-hardlink'))
    await assert.rejects(f.reopen(), errorCode('AUTH_STORAGE_UNSAFE'))
  })

  test('real permissive file ACL/mode is rejected before decrypting the vault', { timeout: 45_000 }, async t => {
    const f = await fixture(t); await f.a.close()
    const file = path.join(f.directory, 'master.key')
    if (process.platform === 'win32') await execute('icacls.exe', [file, '/grant', '*S-1-1-0:R'], { timeout: 10_000, windowsHide: true })
    else await fs.chmod(file, 0o644)
    await assert.rejects(f.reopen(), errorCode('AUTH_STORAGE_UNSAFE'))
  })

  test('ACL revalidation rejects changed file permissions with unchanged directory identity and mtime', { timeout: 45_000 }, async t => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-auth-acl-fixture-'))
    t.after(async () => {
      assert.ok(directory.startsWith(path.join(os.tmpdir(), 'ofm-auth-acl-fixture-')) && path.dirname(directory) === os.tmpdir())
      await fs.rm(directory, { recursive: true, force: true })
    })
    await preparePrivateDirectory(directory)
    const file = path.join(directory, 'public-fixture.txt')
    await fs.writeFile(file, 'non-credential fixture', { mode: 0o600 })
    await verifyPrivatePaths([directory, file])
    const canonical = await fs.realpath(directory), before = await fs.stat(directory), fileBefore = await fs.stat(file)
    if (process.platform === 'win32') await execute('icacls.exe', [file, '/grant', '*S-1-1-0:R'], { timeout: 10_000, windowsHide: true })
    else await fs.chmod(file, 0o644)
    const after = await fs.stat(directory)
    assert.equal(await fs.realpath(directory), canonical)
    assert.equal(after.dev, before.dev)
    assert.equal(after.ino, before.ino)
    assert.equal(after.mtimeMs, before.mtimeMs)
    assert.equal((await fs.stat(file)).mtimeMs, fileBefore.mtimeMs)
    await assert.rejects(verifyPrivatePaths([directory, file]), errorCode('AUTH_STORAGE_UNSAFE'))
  })

  test('actual staging IO failure cannot create an account or expose an uncommitted credential', { timeout: 45_000 }, async t => {
    const f = await fixture(t); register(f.a, { begin: async () => ({ state: 'completed', credential: credential() }) })
    const before = f.a.snapshot(); await blockStaging(f.directory)
    await assert.rejects(f.a.auth.begin({ ...scope, methodId: 'api-key', input: null }), errorCode('AUTH_STORAGE_WRITE_FAILED'))
    assert.deepEqual(f.a.snapshot(), before); await unblockStaging(f.directory)
    assert.equal((await f.a.auth.begin({ ...scope, methodId: 'api-key', input: null })).state, 'completed')
  })

  test('singleflight coalesces twenty concurrent refreshes and commits one new revision', { timeout: 45_000 }, async t => {
    const f = await fixture(t), account = await login(f.a), gate = defer(), entered = defer(), refreshed = credential(); let calls = 0
    await f.reopen(); register(f.a, { refresh: async () => { calls++; entered.resolve(); await gate.promise; return refreshed } })
    const pending = Array.from({ length: 20 }, () => f.a.refresh(account.accountRef, { expectedRevision: 1 }))
    await entered.promise; gate.resolve(); const results = await Promise.all(pending)
    assert.equal(calls, 1); assert.ok(results.every(result => result.revision === 2))
    assert.ok(digest(await readCredential(f.a, account.accountRef)) === digest(refreshed))
  })

  test('expired credential is unusable until refresh persists a valid replacement', { timeout: 45_000 }, async t => {
    const clock = fakeClock(), f = await fixture(t, { clock }), old = credential('expired', { expiresAt: clock.now() + 100 }), account = await login(f.a, old)
    await f.reopen(); register(f.a, { refresh: async () => credential('renewed', { expiresAt: clock.now() + 10_000 }) })
    clock.advance(101)
    await assert.rejects(readCredential(f.a, account.accountRef), errorCode('AUTH_ACCOUNT_UNAVAILABLE'))
    assert.equal(f.a.accounts.get(account.accountRef).state, 'expired')
    const result = await f.a.refresh(account.accountRef, { expectedRevision: 1 }); assert.equal(result.state, 'ready')
  })

  test('stale refresh revision is rejected before invoking any adapter', { timeout: 45_000 }, async t => {
    const f = await fixture(t), account = await login(f.a); await f.reopen(); let calls = 0
    register(f.a, { refresh: async () => { calls++; return credential() } })
    await f.a.accounts.update(account.accountRef, { expectedRevision: 1, label: 'Changed fixture' })
    assert.throws(() => f.a.refresh(account.accountRef, { expectedRevision: 1 }), errorCode('AUTH_REVISION_CONFLICT')); assert.equal(calls, 0)
  })

  for (const action of ['disable', 'logout', 'remove', 'rename']) test(`${action} during parallel refresh cannot resurrect or overwrite credential authority`, { timeout: 45_000 }, async t => {
    const f = await fixture(t), old = credential(), account = await login(f.a, old), entered = defer(), gate = defer(); let signal
    await f.reopen(); register(f.a, { refresh: async context => { signal = context.signal; entered.resolve(); await gate.promise; return credential() } })
    const pending = f.a.refresh(account.accountRef, { expectedRevision: 1 }); pending.catch(() => {}); await entered.promise
    if (action === 'disable') await f.a.accounts.update(account.accountRef, { expectedRevision: 1, enabled: false })
    if (action === 'rename') await f.a.accounts.update(account.accountRef, { expectedRevision: 1, label: 'Concurrent fixture rename' })
    if (action === 'logout') await f.a.accounts.logout(account.accountRef, { expectedRevision: 1 })
    if (action === 'remove') await f.a.accounts.remove(account.accountRef, { expectedRevision: 1 })
    assert.equal(signal.aborted, true); gate.resolve()
    await assert.rejects(pending, anyCode(['AUTH_REVISION_CONFLICT', 'AUTH_ACCOUNT_NOT_FOUND', 'AUTH_ACCOUNT_UNAVAILABLE']))
    await f.reopen()
    if (action === 'remove') assert.equal(f.a.accounts.list().length, 0)
    else if (action === 'logout') { assert.equal(f.a.accounts.get(account.accountRef).credential, null); await assert.rejects(readCredential(f.a, account.accountRef), errorCode('AUTH_ACCOUNT_UNAVAILABLE')) }
    else if (action === 'disable') { assert.equal(f.a.accounts.get(account.accountRef).enabled, false); await assert.rejects(readCredential(f.a, account.accountRef), errorCode('AUTH_ACCOUNT_UNAVAILABLE')) }
    else assert.ok(digest(await readCredential(f.a, account.accountRef)) === digest(old))
  })

  test('disable then explicit re-enable still rejects an old uncooperative refresh', { timeout: 45_000 }, async t => {
    const f = await fixture(t), old = credential(), account = await login(f.a, old), entered = defer(), gate = defer()
    await f.reopen(); register(f.a, { refresh: async () => { entered.resolve(); await gate.promise; return credential() } })
    const pending = f.a.refresh(account.accountRef); pending.catch(() => {}); await entered.promise
    await f.a.accounts.update(account.accountRef, { expectedRevision: 1, enabled: false }); await f.a.accounts.update(account.accountRef, { expectedRevision: 2, enabled: true })
    gate.resolve(); await assert.rejects(pending, errorCode('AUTH_REVISION_CONFLICT'))
    assert.equal(f.a.accounts.get(account.accountRef).revision, 3); assert.ok(digest(await readCredential(f.a, account.accountRef)) === digest(old))
  })

  for (const action of ['disable', 'logout', 'remove']) test(`bound reauthentication cannot restore an account after ${action}`, { timeout: 45_000 }, async t => {
    const f = await fixture(t), account = await login(f.a), entered = defer(), gate = defer()
    await f.reopen(); register(f.a, { step: async () => { entered.resolve(); await gate.promise; return { state: 'completed', credential: credential() } } })
    const session = await f.a.auth.begin({ ...scope, methodId: 'api-key', input: null, accountRef: account.accountRef, expectedRevision: 1 })
    const pending = f.a.auth.step({ ...correlation(session), input: {} }); pending.catch(() => {}); await entered.promise
    if (action === 'disable') await f.a.accounts.update(account.accountRef, { expectedRevision: 1, enabled: false })
    else await f.a.accounts[action](account.accountRef, { expectedRevision: 1 })
    gate.resolve(); await assert.rejects(pending, anyCode(['AUTH_REVISION_CONFLICT', 'AUTH_CANCELLED']))
    assert.equal((await f.a.auth.get(session.transactionId)).state, 'cancelled')
    if (action === 'remove') assert.equal(f.a.accounts.list().length, 0)
    else assert.equal(f.a.accounts.get(account.accountRef).revision, 2)
  })

  test('actual refresh write failure retains old revision and token across a separate authority process', { timeout: 60_000 }, async t => {
    const f = await fixture(t), old = credential(), account = await login(f.a, old)
    await f.reopen(); register(f.a, { refresh: async () => credential() })
    await blockStaging(f.directory)
    await assert.rejects(f.a.refresh(account.accountRef, { expectedRevision: 1 }), errorCode('AUTH_STORAGE_WRITE_FAILED'))
    assert.equal(f.a.accounts.get(account.accountRef).revision, 1); assert.ok(digest(await readCredential(f.a, account.accountRef)) === digest(old))
    await unblockStaging(f.directory); await f.a.close()
    const { stdout } = await execute(process.execPath, [childScript, 'read', f.directory, JSON.stringify(account.accountRef)], { timeout: 20_000, windowsHide: true })
    const restored = JSON.parse(stdout)
    assert.equal(restored.revision, 1); assert.equal(restored.digest, digest(old))
    await f.reopen(); register(f.a, { refresh: async () => credential() })
    assert.equal((await f.a.refresh(account.accountRef, { expectedRevision: 1 })).revision, 2)
  })

  test('failed metadata commit changes neither public DTO nor usable credential reference', { timeout: 45_000 }, async t => {
    const f = await fixture(t), old = credential(), account = await login(f.a, old)
    await blockStaging(f.directory)
    await assert.rejects(f.a.accounts.update(account.accountRef, { expectedRevision: 1, enabled: false }), errorCode('AUTH_STORAGE_WRITE_FAILED'))
    assert.deepEqual(f.a.accounts.get(account.accountRef), account); assert.ok(digest(await readCredential(f.a, account.accountRef)) === digest(old))
    await unblockStaging(f.directory)
  })

  test('cancelled refresh waiter leaves a shared refresh available to other callers', { timeout: 45_000 }, async t => {
    const f = await fixture(t), account = await login(f.a), gate = defer(), entered = defer(); let calls = 0
    await f.reopen(); register(f.a, { refresh: async () => { calls++; entered.resolve(); await gate.promise; return credential() } })
    const controller = new AbortController(), cancelled = f.a.refresh(account.accountRef, { signal: controller.signal }); cancelled.catch(() => {})
    const other = f.a.refresh(account.accountRef)
    await entered.promise; controller.abort(); await assert.rejects(cancelled, errorCode('AUTH_CANCELLED')); gate.resolve()
    assert.equal((await other).revision, 2); assert.equal(calls, 1)
  })

  test('refresh deadline aborts an uncooperative adapter and preserves the previous credential', { timeout: 45_000 }, async t => {
    const clock = fakeClock(), f = await fixture(t, { clock }), old = credential(), account = await login(f.a, old), entered = defer(); let signal
    await f.reopen(); register(f.a, { refresh: async context => { signal = context.signal; entered.resolve(); return new Promise(() => {}) } })
    const pending = f.a.refresh(account.accountRef, { timeoutMs: 20 }); pending.catch(() => {}); await entered.promise; clock.advance(21)
    await assert.rejects(pending, errorCode('AUTH_EXPIRED')); assert.equal(signal.aborted, true)
    assert.equal(f.a.accounts.get(account.accountRef).revision, 1); assert.ok(digest(await readCredential(f.a, account.accountRef)) === digest(old))
  })

  for (const action of ['disable', 'logout', 'remove']) test(`${action} aborts a private credential lease and rejects a late callback result`, { timeout: 45_000 }, async t => {
    const f = await fixture(t), account = await login(f.a), gate = defer(), entered = defer(); let signal
    const pending = f.a.withCredential(account.accountRef, async context => { signal = context.signal; entered.resolve(); await gate.promise; return 'late-fixture-result' }); pending.catch(() => {})
    await entered.promise
    if (action === 'disable') await f.a.accounts.update(account.accountRef, { expectedRevision: 1, enabled: false })
    else await f.a.accounts[action](account.accountRef, { expectedRevision: 1 })
    assert.equal(signal.aborted, true); gate.resolve(); await assert.rejects(pending, anyCode(['AUTH_CANCELLED', 'AUTH_ACCOUNT_UNAVAILABLE', 'AUTH_ACCOUNT_NOT_FOUND', 'AUTH_REVISION_CONFLICT']))
  })

  test('stale credential references cannot be used after metadata revision advances', { timeout: 45_000 }, async t => {
    const f = await fixture(t), account = await login(f.a)
    await f.a.accounts.update(account.accountRef, { expectedRevision: 1, label: 'New fixture name' })
    await assert.rejects(f.a.withCredential(account.accountRef, () => true, { credentialRef: account.credential }), errorCode('AUTH_REVISION_CONFLICT'))
  })

  test('parallel account mutations are serialized without losing another account update after restart', { timeout: 45_000 }, async t => {
    const f = await fixture(t), first = await login(f.a), second = await login(f.a)
    await Promise.all([f.a.accounts.update(first.accountRef, { expectedRevision: 1, label: 'First fixture rename' }), f.a.accounts.update(second.accountRef, { expectedRevision: 1, enabled: false })])
    await f.reopen()
    assert.equal(f.a.accounts.get(first.accountRef).label, 'First fixture rename'); assert.equal(f.a.accounts.get(second.accountRef).enabled, false)
  })

  test('close aborts refresh, prevents late writes and permits reopening the last committed credential', { timeout: 45_000 }, async t => {
    const f = await fixture(t), old = credential(), account = await login(f.a, old), entered = defer(), gate = defer()
    await f.reopen(); register(f.a, { refresh: async () => { entered.resolve(); await gate.promise; return credential() } })
    const pending = f.a.refresh(account.accountRef); pending.catch(() => {}); await entered.promise; await f.a.close(); gate.resolve()
    await assert.rejects(pending, errorCode('AUTH_CLOSED')); await f.reopen()
    assert.equal(f.a.accounts.get(account.accountRef).revision, 1); assert.ok(digest(await readCredential(f.a, account.accountRef)) === digest(old))
  })

  test('adapter exceptions and malformed refresh data never disclose upstream text or change credential state', { timeout: 45_000 }, async t => {
    const f = await fixture(t), old = credential(), account = await login(f.a, old), hidden = `fixture-error-${randomUUID()}`
    await f.reopen(); register(f.a, { refresh: async () => { throw new Error(hidden) } })
    await assert.rejects(f.a.refresh(account.accountRef), error => { assert.equal(error.code, 'AUTH_ADAPTER_FAILED'); assert.ok(!JSON.stringify(error).includes(hidden) && !error.stack.includes(hidden)); return true })
    await f.reopen(); register(f.a, { refresh: async () => ({ secrets: { arbitrary: { nested: hidden } } }) })
    await assert.rejects(f.a.refresh(account.accountRef), errorCode('AUTH_ADAPTER_INVALID'))
    assert.equal(f.a.accounts.get(account.accountRef).revision, 1); assert.ok(digest(await readCredential(f.a, account.accountRef)) === digest(old))
  })

  test('missing policy fails closed for authentication and credential use while preserving old cleanup/export actions', { timeout: 45_000 }, async t => {
    const f = await fixture(t), first = await login(f.a), second = await login(f.a)
    await f.reopen({ policy: undefined }); register(f.a)
    assert.equal(f.a.auth.methods(scope)[0].reason, 'AUTH_POLICY_UNAVAILABLE')
    await assert.rejects(f.a.auth.begin({ ...scope, methodId: 'api-key', input: null }), errorCode('AUTH_POLICY_UNAVAILABLE'))
    await assert.rejects(readCredential(f.a, first.accountRef), errorCode('AUTH_POLICY_UNAVAILABLE'))
    assert.throws(() => f.a.refresh(first.accountRef), errorCode('AUTH_POLICY_UNAVAILABLE'))
    assert.equal(f.a.exportPublic().accounts.length, 2)
    assert.equal(f.a.accounts.get(first.accountRef).state, 'error')
    await f.a.accounts.update(first.accountRef, { expectedRevision: 1, enabled: false })
    await assert.rejects(f.a.accounts.update(first.accountRef, { expectedRevision: 2, enabled: true }), errorCode('AUTH_POLICY_UNAVAILABLE'))
    await f.a.accounts.logout(first.accountRef, { expectedRevision: 2 })
    await f.a.accounts.remove(second.accountRef, { expectedRevision: 1 })
    assert.equal(f.a.accounts.list().length, 1)
  })

  test('injected family policy blocks authentication before any adapter invocation', { timeout: 45_000 }, async t => {
    const deniedScope = { packageId: 'excluded-fixture-family', providerId: 'excluded-fixture-provider' }
    const f = await fixture(t, { policy: ref => ref.packageId !== deniedScope.packageId }); let calls = 0
    register(f.a, { begin: async () => { calls++; return { state: 'completed', credential: credential() } } }, { provider: deniedScope })
    await assert.rejects(f.a.auth.begin({ ...deniedScope, methodId: 'api-key', input: null }), errorCode('AUTH_POLICY_DENIED'))
    assert.equal(calls, 0); assert.equal(f.a.accounts.list().length, 0)
  })

  for (const action of ['create', 'import']) test(`policy independently gates ${action} before credential registration`, { timeout: 45_000 }, async t => {
    const observed = [], f = await fixture(t, { policy: (ref, operation) => { observed.push({ ref, operation }); return operation !== action } })
    register(f.a, { begin: async () => ({ state: 'completed', credential: credential() }) })
    await assert.rejects(f.a.auth.begin({ ...scope, methodId: 'api-key', input: null }), errorCode('AUTH_POLICY_DENIED'))
    assert.equal(f.a.accounts.list().length, 0)
    assert.ok(observed.some(entry => entry.operation === action))
    if (action === 'create') assert.ok(observed.find(entry => entry.operation === 'create').ref.accountId)
  })

  test('denied enable cannot revive an old account; disable, rename, logout and remove remain available', { timeout: 45_000 }, async t => {
    const f = await fixture(t), account = await login(f.a)
    await f.a.accounts.update(account.accountRef, { expectedRevision: 1, enabled: false })
    await f.reopen({ policy: () => false })
    await assert.rejects(f.a.accounts.update(account.accountRef, { expectedRevision: 2, enabled: true }), errorCode('AUTH_POLICY_DENIED'))
    assert.equal(f.a.accounts.get(account.accountRef).enabled, false)
    await f.a.accounts.update(account.accountRef, { expectedRevision: 2, label: 'Cleanup fixture' })
    await f.a.accounts.logout(account.accountRef, { expectedRevision: 3 })
    await f.a.accounts.remove(account.accountRef, { expectedRevision: 4 })
    assert.equal(f.a.accounts.list().length, 0)
  })

  test('policy is checked again after pending authentication and cannot be bypassed by an earlier allow', { timeout: 45_000 }, async t => {
    let allowed = true
    const f = await fixture(t, { policy: () => allowed }), entered = defer(), gate = defer()
    register(f.a, { begin: async () => { entered.resolve(); await gate.promise; return { state: 'completed', credential: credential() } } })
    const pending = f.a.auth.begin({ ...scope, methodId: 'api-key', input: null }); pending.catch(() => {})
    await entered.promise; allowed = false; gate.resolve()
    await assert.rejects(pending, errorCode('AUTH_POLICY_DENIED')); assert.equal(f.a.accounts.list().length, 0)
    assert.equal(f.a.snapshot().sessions[0].state, 'failed')
  })

  test('policy is checked again before refresh commit and existing denied data remains exportable and removable', { timeout: 45_000 }, async t => {
    let allowed = true
    const f = await fixture(t, { policy: () => allowed }), old = credential(), account = await login(f.a, old), entered = defer(), gate = defer()
    await f.reopen(); register(f.a, { refresh: async () => { entered.resolve(); await gate.promise; return credential() } })
    const pending = f.a.refresh(account.accountRef); pending.catch(() => {}); await entered.promise; allowed = false; gate.resolve()
    await assert.rejects(pending, errorCode('AUTH_POLICY_DENIED'))
    assert.equal(f.a.accounts.get(account.accountRef).revision, 1); assert.equal(f.a.exportPublic().accounts[0].state, 'error')
    allowed = true; assert.ok(digest(await readCredential(f.a, account.accountRef)) === digest(old)); allowed = false
    await f.a.accounts.remove(account.accountRef, { expectedRevision: 1 }); assert.equal(f.a.accounts.list().length, 0)
  })

  test('throwing or asynchronous policy cannot implicitly permit account creation or disclose policy errors', { timeout: 45_000 }, async t => {
    const hidden = `fixture-policy-error-${randomUUID()}`, f = await fixture(t, { policy: () => { throw new Error(hidden) } })
    register(f.a)
    await assert.rejects(f.a.auth.begin({ ...scope, methodId: 'api-key', input: null }), error => { assert.equal(error.code, 'AUTH_POLICY_DENIED'); assert.ok(!error.stack.includes(hidden)); return true })
    await f.reopen({ policy: async () => { throw new Error(hidden) } }); register(f.a)
    await assert.rejects(f.a.auth.begin({ ...scope, methodId: 'api-key', input: null }), errorCode('AUTH_POLICY_DENIED'))
    assert.equal(f.a.accounts.list().length, 0)
  })

  test('successful bound reauthentication persists a new credential and invalidates an older refresh and lease', { timeout: 45_000 }, async t => {
    const f = await fixture(t), account = await login(f.a), newValue = credential(), entered = defer(), gate = defer(), leaseEntered = defer(), leaseGate = defer()
    await f.reopen(); register(f.a, { refresh: async () => { entered.resolve(); await gate.promise; return credential() }, step: async () => ({ state: 'completed', credential: newValue }) })
    const refreshing = f.a.refresh(account.accountRef); refreshing.catch(() => {}); await entered.promise
    const lease = f.a.withCredential(account.accountRef, async () => { leaseEntered.resolve(); await leaseGate.promise; return true }); lease.catch(() => {}); await leaseEntered.promise
    const session = await f.a.auth.begin({ ...scope, methodId: 'api-key', input: null, accountRef: account.accountRef, expectedRevision: 1 })
    const complete = await f.a.auth.step({ ...correlation(session), input: {} })
    assert.equal(complete.state, 'completed'); assert.equal(f.a.accounts.get(account.accountRef).revision, 2)
    gate.resolve(); leaseGate.resolve()
    await assert.rejects(refreshing, errorCode('AUTH_REVISION_CONFLICT')); await assert.rejects(lease, anyCode(['AUTH_CANCELLED', 'AUTH_REVISION_CONFLICT']))
    await f.reopen(); assert.ok(digest(await readCredential(f.a, account.accountRef)) === digest(newValue))
  })

  test('actual IO failure after adapter success never installs an uncommitted login credential', { timeout: 45_000 }, async t => {
    const f = await fixture(t)
    register(f.a, { begin: async () => { await blockStaging(f.directory); return { state: 'completed', credential: credential() } } })
    await assert.rejects(f.a.auth.begin({ ...scope, methodId: 'api-key', input: null }), errorCode('AUTH_STORAGE_WRITE_FAILED'))
    assert.equal(f.a.accounts.list().length, 0); await unblockStaging(f.directory)
    await f.reopen(); assert.equal(f.a.accounts.list().length, 0); assert.equal(f.a.snapshot().sessions[0].state, 'failed')
  })

  test('failed cancellation persistence is reported; successful retry aborts the still-pending adapter', { timeout: 45_000 }, async t => {
    const f = await fixture(t), entered = defer(); let signal
    register(f.a, { begin: async context => { signal = context.signal; entered.resolve(); return new Promise(() => {}) } })
    const pending = f.a.auth.begin({ ...scope, methodId: 'api-key', input: null }); pending.catch(() => {}); await entered.promise
    const session = f.a.snapshot().sessions[0]; await blockStaging(f.directory)
    await assert.rejects(f.a.auth.cancel(correlation(session)), errorCode('AUTH_STORAGE_WRITE_FAILED')); assert.equal(signal.aborted, false)
    await unblockStaging(f.directory); await f.a.auth.cancel(correlation(session)); assert.equal(signal.aborted, true)
    await assert.rejects(pending, errorCode('AUTH_CANCELLED'))
  })

  test('resumable OAuth retains PKCE privately over restart and reuses the exact callback binding', { timeout: 45_000 }, async t => {
    const f = await fixture(t, { host }), callbackUri = 'ofm-fixture://auth/callback'; let verifier
    const adapter = { begin: async context => { verifier = context.pkce.verifier; return { state: 'waiting', privateState: { opaque: 'fixture' } } }, step: async context => {
      assert.ok(context.pkce.verifier === verifier); assert.equal(context.callbackUri, callbackUri); return { state: 'completed', credential: credential() }
    } }
    register(f.a, adapter, { methods: [method('oauth-pkce')], callbackUris: [callbackUri] })
    const session = await f.a.auth.begin({ ...scope, methodId: 'oauth-pkce', input: null, callbackUri })
    await f.reopen(); register(f.a, adapter, { methods: [method('oauth-pkce')], callbackUris: [callbackUri] })
    assert.ok(!JSON.stringify(f.a.snapshot()).includes(verifier))
    assert.equal((await f.a.auth.step({ ...correlation(session), input: { code: 'fixture-callback-code', state: session.nonce } })).state, 'completed')
  })

  test('concurrent close callers share lock release completion before another authority acquires', { timeout: 45_000 }, async t => {
    const f = await fixture(t), first = f.a.close(), second = f.a.close()
    assert.equal(first, second); await Promise.all([first, second]); await f.reopen(); assert.equal(f.a.health().closed, false)
  })
})
