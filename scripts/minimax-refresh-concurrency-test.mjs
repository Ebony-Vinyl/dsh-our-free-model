import * as path from 'node:path'
import { tmpdir } from 'node:os'
/** Offline behavior tests for the real MiniMax auth, OAuth and expiry modules. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import * as crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

// test-all and direct invocation use the same command on Node versions that gate VM modules.
if (!vm.SourceTextModule) {
  const child = spawnSync(process.execPath, ['--experimental-vm-modules', fileURLToPath(import.meta.url)], { stdio: 'inherit' })
  if (child.error) throw child.error
  process.exit(child.status ?? 1)
}

const isolated = fs.mkdtempSync(path.join(fs.realpathSync(tmpdir()), 'renew-'))
process.on('exit', () => fs.rmSync(isolated, { recursive: true, force: true }))
const NOW = 1_900_000_000_000
class FixtureDate extends Date { static now() { return NOW } }
const context = vm.createContext({
  process: { pid: process.pid, platform: process.platform, env: { DSH_HOME: isolated } }, console, Date: FixtureDate, Error, Buffer, URL, URLSearchParams, AbortController, AbortSignal,
  setTimeout, clearTimeout, fetch: async () => { throw new Error('network disabled in MiniMax fixtures') },
})
const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url)
const responseBody = new URL('../src/response-body.js', import.meta.url)
const modules = new Map()
const synthetic = (id, values) => new vm.SyntheticModule(Object.keys(values), function () {
  for (const [name, value] of Object.entries(values)) this.setExport(name, value)
}, { context, identifier: id })
function loadModule(url) {
  if (modules.has(url)) return modules.get(url)
  const source = fs.readFileSync(new URL(url), 'utf8')
  const module = new vm.SourceTextModule(ts.transpileModule(source, {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    fileName: fileURLToPath(url),
  }).outputText, { context, identifier: url })
  modules.set(url, module)
  return module
}
const host = synthetic('fixture:host', {
  Service: class { constructor(ctx) { this.ctx = ctx } },
  credentialRef: name => name,
})
const cryptoModule = synthetic('node:crypto', crypto)
const authModule = loadModule(new URL('minimax-auth.ts', sourceRoot).href)
await authModule.link((specifier, parent) => {
  if (specifier === '@deepseek-ai/cordis' || specifier === '@deepseek-ai/dsh-credentials') return host
  if (specifier === 'node:fs') return synthetic(specifier, fs)
  if (specifier === 'node:path') return synthetic(specifier, path)
  if (specifier === 'node:crypto') return cryptoModule
  assert.ok(specifier.startsWith('.'), `unexpected dependency ${specifier}`)
  // 唯一的包外纯函数依赖。仅允许这个确切的源码文件，仍在禁用网络的 VM 内执行。
  if (new URL(specifier, parent.identifier).href === responseBody.href) return loadModule(responseBody.href)
  const url = new URL(specifier.replace(/\.js$/, '.ts'), parent.identifier)
  assert.ok(url.href.startsWith(sourceRoot.href), 'source imports must remain inside channel-pack')
  return loadModule(url.href)
})
await authModule.evaluate()
const { MinimaxAuth } = authModule.namespace

const deferred = () => {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}
const nextTurn = () => new Promise(resolve => setImmediate(resolve))
const bounded = async promise => {
  let timer
  try {
    return await Promise.race([promise, new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('MiniMax fixture did not settle')), 1500)
    })])
  } finally { clearTimeout(timer) }
}
const credential = (id, remaining = -1000) => ({
  access_token: `mmoat_fixture_${id}`, refresh_token: `mmort_fixture_${id}`,
  token_type: 'Bearer', scope: 'agent.default', expires_at: String(NOW + remaining),
})
const grant = (id, seconds = 3600) => new Response(JSON.stringify({
  access_token: `mmoat_fixture_${id}`, refresh_token: `mmort_fixture_${id}`,
  token_type: 'Bearer', scope: 'agent.default', expires_in: seconds,
}), { headers: { 'content-type': 'application/json' } })
const refused = () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 400 })
const serverError = () => new Response(JSON.stringify({ error: 'upstream_unavailable' }), { status: 500 })
const observe = promise => promise.then(() => ({ ok: true }), error => ({ ok: false, error }))

function fixture(initial = credential('old')) {
  const values = new Map([['fixture', JSON.stringify(initial)]])
  const writes = [], calls = [], updates = [], warnings = []
  const rows = [{
    id: 'account', provider: 'minimax', credentialRef: 'fixture',
    enabled: false, refreshable: true, expiresAt: NOW - 1000,
  }]
  const f = { values, writes, calls, updates, rows, warnings }
  const pool = {
    findAccount: id => rows.find(row => row.id === id),
    listAccounts: async provider => rows.filter(row => row.provider === provider).map(row => ({ ...row })),
    findAccountIdByCredential: async (provider, token) => rows.find(row => {
      const value = values.get(row.credentialRef)
      return row.provider === provider && value && JSON.parse(value).access_token === token
    })?.id ?? '',
    updateAccount: async (id, patch) => {
      updates.push({ id, patch: { ...patch } })
      await f.beforeUpdate?.(id, patch)
      const row = rows.find(row => row.id === id)
      assert.ok(row, `unknown account ${id}`)
      Object.assign(row, patch)
    },
  }
  const ctx = {
    credentials: {
      resolve: async ref => values.has(ref) ? { value: values.get(ref) } : undefined,
      set: async (ref, value) => {
        await f.beforeSet?.(ref, JSON.parse(value))
        writes.push({ ref, value: JSON.parse(value) })
        values.set(ref, value)
      },
    },
    logger: { warn: message => warnings.push(message), info: () => {} },
  }
  const auth = new MinimaxAuth(ctx, { fetchImpl: async (url, init) => {
    assert.equal(new URL(url).pathname, '/oauth2/token')
    const body = new URLSearchParams(init.body)
    assert.equal(body.get('grant_type'), 'refresh_token')
    const call = { token: body.get('refresh_token') }
    calls.push(call)
    return f.respond ? f.respond(call, calls.length) : grant(`next_${calls.length}`)
  } })
  f.auth = auth
  f.pool = pool
  f.current = (ref = 'fixture') => JSON.parse(values.get(ref))
  f.replace = (value, ref = 'fixture') => values.set(ref, JSON.stringify(value))
  values.set(auth.credentialRefName, JSON.stringify(initial))
  return f
}
let passed = 0, failed = 0
async function test(name, run) {
  try { await bounded(run()); passed++; console.log(`ok ${name}`) }
  catch (error) { failed++; console.error(`FAIL ${name}: ${error.stack}`) }
}

await test('a usable replacement cannot replay the spent token after expiry', async () => {
  const f = fixture(credential('delayed'))
  f.respond = () => {
    f.replace({ ...f.current(), access_token: 'replacement', expires_at: String(NOW + 3600000) })
    return grant('rotated')
  }
  await f.auth.refreshAccountCredential('fixture', f.pool, 'account')
  assert.equal(f.current().access_token, 'replacement')
  f.replace({ ...f.current(), expires_at: String(NOW - 1) })
  await assert.rejects(f.auth.refreshAccountCredential('fixture', f.pool, 'account'), /重新登录/)
  assert.equal(f.calls.length, 1)
})

await test('an expired access-only replacement cannot replay the attempted refresh token', async () => {
  const f = fixture(credential('conflict'))
  f.respond = () => {
    f.replace({ ...f.current(), access_token: 'replacement' })
    return grant('rotated')
  }
  for (let i = 0; i < 2; i++) await assert.rejects(f.auth.refreshAccountCredential('fixture', f.pool, 'account'), /重新登录/)
  assert.equal(f.calls.length, 1)
  assert.equal(f.current().access_token, 'replacement')
  assert.equal(f.writes.length, 0)
})

await test('metadata changes preserve the new label without spending the same token twice', async () => {
  const f = fixture()
  f.respond = () => {
    f.replace({ ...f.current(), nickname: 'edited' })
    return grant('rotated')
  }
  await f.auth.refreshAccountCredential('fixture', f.pool, 'account')
  assert.equal(f.calls.length, 1)
  assert.equal(f.current().nickname, 'edited')
  assert.equal(f.current().access_token, 'mmoat_fixture_rotated')
})

await test('same-ref batch and manual calls reuse one newly issued 1h token, including disabled accounts', async () => {
  const f = fixture(), started = deferred(), release = deferred()
  f.respond = () => { started.resolve(); return release.promise.then(response => response.clone()) }
  const first = observe(f.auth.refreshAll(f.pool))
  await started.promise
  const others = [observe(f.auth.refreshAll(f.pool)), observe(f.auth.refreshAccountCredential('fixture', f.pool, 'account'))]
  await nextTurn()
  release.resolve(grant('rotated'))
  const outcomes = await Promise.all([first, ...others])
  assert.ok(outcomes.every(result => result.ok))
  assert.equal(f.calls.length, 1, 'concurrent consumers must not refresh the rotated 1h token again')
  assert.equal(f.writes.length, 1)
  assert.equal(f.current().access_token, 'mmoat_fixture_rotated')
  assert.equal(f.rows[0].expiresAt, NOW + 3_600_000)
  assert.equal(f.rows[0].refreshable, true)
  assert.ok(!f.updates.some(update => update.patch.refreshable === false))
})

for (const entry of ['default', 'without-pool']) {
  await test(`${entry} refresh stays forced but concurrent calls share the completed refresh`, async () => {
    const f = fixture(credential('valid', 10_800_000)), started = deferred(), release = deferred()
    const run = () => entry === 'default' ? f.auth.refresh() : f.auth.refreshAccountCredential('fixture')
    f.respond = (call, index) => {
      if (index === 1) { started.resolve(); return release.promise }
      return grant(`next_${index}`)
    }
    const first = observe(run())
    await started.promise
    const second = observe(run())
    await nextTurn()
    release.resolve(grant('forced'))
    assert.ok((await Promise.all([first, second])).every(result => result.ok))
    assert.equal(f.calls.length, 1, 'concurrent forced calls must reuse the new token')
    await run()
    assert.equal(f.calls.length, 2, 'a later explicit forced refresh must still call OAuth')
  })
}

await test('different refs reach OAuth concurrently while one ref is blocked', async () => {
  const f = fixture(), release = deferred(), started = deferred()
  f.replace(credential('other'), 'other')
  f.respond = call => {
    if (call.token === 'mmort_fixture_old') { started.resolve(); return release.promise }
    return grant('other_next')
  }
  const first = observe(f.auth.refreshAccountCredential('fixture'))
  await started.promise
  const second = observe(f.auth.refreshAccountCredential('other'))
  await nextTurn()
  const countWhileBlocked = f.calls.length
  release.resolve(grant('first_next'))
  assert.ok((await Promise.all([first, second])).every(result => result.ok))
  assert.equal(countWhileBlocked, 2, 'another ref must not wait behind the first ref')
})

for (const late of ['success', 'invalid_grant']) {
  await test(`late ${late} reuses an external valid 1h rotation and reconciles the pool`, async () => {
    const f = fixture(), started = deferred(), release = deferred()
    f.respond = () => { started.resolve(); return release.promise.then(response => response.clone()) }
    const work = observe(f.auth.refreshAll(f.pool))
    await started.promise
    f.replace(credential('external', 3_600_000))
    release.resolve(late === 'success' ? grant('stale') : refused())
    assert.equal((await work).ok, true)
    assert.equal(f.current().access_token, 'mmoat_fixture_external')
    assert.equal(f.writes.length, 0, 'late result must not overwrite the external rotation')
    assert.equal(f.calls.length, 1)
    assert.equal(f.rows[0].refreshable, true)
    assert.equal(f.rows[0].expiresAt, NOW + 3_600_000)
    assert.ok(!f.updates.some(update => update.patch.refreshable === false))
  })
}

await test('a genuine invalid_grant marks the account unrefreshable', async () => {
  const f = fixture()
  f.respond = refused
  await f.auth.refreshAll(f.pool)
  assert.equal(f.calls.length, 1)
  assert.equal(f.rows[0].refreshable, false)
  assert.equal(f.writes.length, 0)
})
await test('HTTP 500 leaves refreshable true and a subsequent attempt is not stuck', async () => {
  const f = fixture()
  f.respond = serverError
  await f.auth.refreshAll(f.pool)
  assert.equal(f.rows[0].refreshable, true)
  assert.equal(f.writes.length, 0)
  f.respond = () => grant('recovered')
  await f.auth.refreshAll(f.pool)
  assert.equal(f.calls.length, 2)
  assert.equal(f.current().access_token, 'mmoat_fixture_recovered')
  assert.equal(f.rows[0].refreshable, true)
})

for (const late of ['success', 'invalid_grant']) {
  await test(`an externally replaced expired token cannot be reused after late ${late}`, async () => {
    const f = fixture(), started = deferred(), release = deferred()
    f.respond = (call, index) => {
      if (index === 1) { started.resolve(); return release.promise }
      return grant('from_external')
    }
    const work = observe(f.auth.refreshAll(f.pool))
    await started.promise
    f.replace(credential('external_expired'))
    release.resolve(late === 'success' ? grant('stale') : refused())
    assert.equal((await work).ok, true)
    assert.deepEqual(f.calls.map(call => call.token), ['mmort_fixture_old', 'mmort_fixture_external_expired'])
    assert.equal(f.current().access_token, 'mmoat_fixture_from_external')
    assert.equal(f.rows[0].refreshable, true)
  })
}

for (const firstEntry of ['batch', 'manual']) {
  await test(`${firstEntry} save remains serialized through persistence for a short-lived token`, async () => {
    const f = fixture(), saving = deferred(), releaseSave = deferred()
    f.respond = () => grant('short', 60)
    f.beforeSet = async () => { saving.resolve(); await releaseSave.promise }
    const batch = () => f.auth.refreshAll(f.pool)
    const manual = () => f.auth.refreshAccountCredential('fixture', f.pool, 'account')
    const first = observe(firstEntry === 'batch' ? batch() : manual())
    await saving.promise
    const second = observe(firstEntry === 'batch' ? manual() : batch())
    await nextTurn()
    releaseSave.resolve()
    assert.ok((await Promise.all([first, second])).every(result => result.ok))
    assert.equal(f.calls.length, 1, 'waiters must reuse a committed token even inside the 1h lead window')
    assert.equal(f.writes.length, 1, 'the second public entry must not save a stale refresh result')
    assert.equal(f.rows[0].expiresAt, NOW + 60_000)
    assert.equal(f.rows[0].refreshable, true)
  })
}

await test('the same ref stays locked while account-pool reconciliation is pending', async () => {
  const f = fixture(), reconciling = deferred(), release = deferred()
  f.beforeUpdate = async () => { reconciling.resolve(); await release.promise }
  const first = observe(f.auth.refreshAll(f.pool))
  await reconciling.promise
  const second = observe(f.auth.refreshAccountCredential('fixture', f.pool, 'account'))
  await nextTurn()
  const callsDuringReconcile = f.calls.length
  release.resolve()
  assert.ok((await Promise.all([first, second])).every(result => result.ok))
  assert.equal(callsDuringReconcile, 1)
  assert.equal(f.calls.length, 1)
  assert.equal(f.rows[0].expiresAt, NOW + 3_600_000)
})

await test('persistLogin queues behind a pending refresh so late refresh cannot overwrite login', async () => {
  const f = fixture(), started = deferred(), release = deferred()
  f.respond = () => { started.resolve(); return release.promise.then(response => response.clone()) }
  const refresh = observe(f.auth.refreshAccountCredential('fixture'))
  await started.promise
  const login = observe(f.auth.persistLogin({ ...credential('login', 3_600_000), account_id: 'login-account' }, {
    refName: 'fixture', nickname: 'new login',
  }))
  await nextTurn()
  release.resolve(grant('old_refresh'))
  assert.ok((await Promise.all([refresh, login])).every(result => result.ok))
  assert.equal(f.current().access_token, 'mmoat_fixture_login')
  assert.equal(f.current().nickname, 'new login')
  assert.equal(f.writes.at(-1).value.access_token, 'mmoat_fixture_login')
})

await test('a refresh queued behind persistLogin reuses the new short-lived login', async () => {
  const f = fixture(), saving = deferred(), release = deferred()
  f.beforeSet = async (ref, value) => {
    if (value.access_token === 'mmoat_fixture_login') { saving.resolve(); await release.promise }
  }
  const login = observe(f.auth.persistLogin(credential('login', 60_000), { refName: 'fixture' }))
  await saving.promise
  const refresh = observe(f.auth.refreshAccountCredential('fixture'))
  await nextTurn()
  release.resolve()
  assert.ok((await Promise.all([login, refresh])).every(result => result.ok))
  assert.equal(f.calls.length, 0)
  assert.equal(f.current().access_token, 'mmoat_fixture_login')
})

for (const latest of ['removed', 'malformed']) {
  await test(`a ${latest} credential during refresh is not resurrected or marked terminal`, async () => {
    const f = fixture(), started = deferred(), release = deferred()
    f.respond = () => { started.resolve(); return release.promise.then(response => response.clone()) }
    const work = observe(f.auth.refreshAll(f.pool))
    await started.promise
    if (latest === 'removed') f.values.delete('fixture')
    else f.values.set('fixture', '{not-json')
    release.resolve(grant('stale'))
    await work
    assert.equal(f.writes.length, 0)
    assert.equal(f.rows[0].refreshable, true)
    assert.equal(f.values.get('fixture'), latest === 'removed' ? undefined : '{not-json')
  })
}

await test('a healthy long-lived pool credential is reconciled without OAuth', async () => {
  const f = fixture(credential('valid', 10_800_000))
  await f.auth.refreshAll(f.pool)
  await f.auth.refreshAccountCredential('fixture', f.pool, 'account')
  assert.equal(f.calls.length, 0)
  assert.equal(f.writes.length, 0)
  assert.equal(f.rows[0].expiresAt, NOW + 10_800_000)
  assert.equal(f.rows[0].refreshable, true)
})

await test('terminal refreshable=false persistence remains inside the same ref queue', async () => {
  const f = fixture(), writingFalse = deferred(), release = deferred()
  f.respond = refused
  f.beforeUpdate = async (id, patch) => {
    if (patch.refreshable === false) { writingFalse.resolve(); await release.promise }
  }
  const refresh = observe(f.auth.refreshAll(f.pool))
  await writingFalse.promise
  const login = observe(f.auth.persistLogin(credential('login', 3_600_000), { refName: 'fixture' }))
  await nextTurn()
  const writesWhileTerminalUpdatePending = f.writes.length
  release.resolve()
  assert.ok((await Promise.all([refresh, login])).every(result => result.ok))
  assert.equal(writesWhileTerminalUpdatePending, 0, 'login must wait until terminal pool persistence finishes')
  assert.equal(f.current().access_token, 'mmoat_fixture_login')
})

await test('repeated external expired rotations have a bounded retry and preserve the latest value', async () => {
  const f = fixture()
  f.respond = (call, index) => {
    f.replace(credential(`external_expired_${index}`))
    return grant(`stale_${index}`)
  }
  await f.auth.refreshAll(f.pool)
  assert.equal(f.calls.length, 2, 'credential churn must not cause an unbounded refresh loop')
  assert.equal(f.writes.length, 0)
  assert.equal(f.current().access_token, 'mmoat_fixture_external_expired_2')
  assert.equal(f.rows[0].refreshable, true)
})

for (const [name, response] of [
  ['transport', () => { throw new Error('certificate expired') }],
  ['server failure', () => new Response(JSON.stringify({ error: 'invalid_grant' }), { status: 503 })],
  ['other OAuth error', () => new Response(JSON.stringify({ error: 'client_secret_expired' }), { status: 400 })],
]) {
  await test(`${name} does not disable future renewals`, async () => {
    const f = fixture()
    f.respond = response
    await f.auth.refreshAll(f.pool)
    assert.equal(f.rows[0].refreshable, true)
    assert.equal(f.writes.length, 0)
    f.respond = () => grant('after_failure')
    await f.auth.refreshAll(f.pool)
    assert.equal(f.calls.length, 2)
    assert.equal(f.current().access_token, 'mmoat_fixture_after_failure')
  })
}

await test('an explicit revocation stops manual and already queued scheduled renewals', async () => {
  const f = fixture()
  f.respond = () => new Response(JSON.stringify({ error: 'refresh_token_revoked' }), { status: 401 })
  const manual = observe(f.auth.refreshAccountCredential('fixture', f.pool, 'account'))
  const scheduled = f.auth.refreshAll(f.pool)
  assert.equal((await manual).error?.name, 'RefreshTokenExpiredError')
  await scheduled
  await f.auth.refreshAll(f.pool)
  assert.equal(f.rows[0].refreshable, false)
  assert.equal(f.calls.length, 1)
})

await test('untrusted upstream text never reaches a refresh error or warning', async () => {
  const f = fixture()
  const marker = 'synthetic-private-value'
  f.respond = () => new Response(JSON.stringify({ error: marker }), { status: 400 })
  await f.auth.refreshAll(f.pool)
  const manual = await observe(f.auth.refreshAccountCredential('fixture'))
  assert.equal(manual.ok, false)
  assert.ok(f.warnings.length > 0)
  assert.ok(![...f.warnings, manual.error.message].some(message => message.includes(marker)))
})

await test('a failed credential write preserves the previous value and unlocks the ref', async () => {
  const f = fixture()
  const previous = f.values.get('fixture')
  f.beforeSet = async () => { throw new Error('synthetic-storage-details') }
  await f.auth.refreshAll(f.pool)
  const manual = await observe(f.auth.refreshAccountCredential('fixture'))
  assert.equal(manual.ok, false)
  assert.equal(f.values.get('fixture'), previous)
  assert.equal(f.updates.length, 0)
  assert.ok(![...f.warnings, manual.error.message].some(message => message.includes('synthetic-storage-details')))
  f.beforeSet = undefined
  await f.auth.refreshAll(f.pool)
  assert.equal(f.writes.length, 1)
  assert.equal(f.rows[0].expiresAt, NOW + 3_600_000)
})

await test('a pool failure does not roll back a committed rotation, and an unchanged batch skips disk', async () => {
  const f = fixture()
  f.beforeUpdate = async () => { throw new Error('synthetic-pool-details') }
  f.respond = () => grant('committed', 10800)
  await f.auth.refreshAll(f.pool)
  assert.equal(f.current().access_token, 'mmoat_fixture_committed')
  assert.ok(f.warnings.length > 0 && !f.warnings.join('').includes('synthetic-pool-details'))
  f.beforeUpdate = undefined
  await f.auth.refreshAll(f.pool)
  assert.equal(f.rows[0].expiresAt, NOW + 10_800_000)
  await f.auth.refreshAll(f.pool)
  assert.equal(f.updates.length, 2)
  assert.equal(f.calls.length, 1)
})

console.log(`MiniMax refresh concurrency: ${passed} passed, ${failed} failed`)
if (failed > 0) process.exitCode = 1
