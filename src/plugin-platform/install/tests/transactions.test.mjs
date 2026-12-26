import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { fork } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { fixture, invoke, code, sourcePort, verifyArtifact, mixedManifest, mixedSource, write, host, repo } from './fixtures.mjs'
import { openInstallStore } from '../index.mjs'
import { NativeRuntime } from '../../runtime.mjs'
import { PageHost } from '../../pages.mjs'
import { allow, TEST_ADMINISTRATORS_SID, TEST_STRANGER_SID, TEST_SYSTEM_SID, TEST_USER_SID, withWindowsAclStub } from '../../tests/fixtures/windows-private-acl-fixture.mjs'

const options = { timeout: 30_000 }
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const active = (store, id = 'fixture-package') => store.snapshot().active[id]
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))

test('actual signed F07 -> full F06 verification -> F02 install, invoke, close/reopen identity', options, async t => {
  const h = await fixture(t), { store, runtime } = await h.open()
  await store.install({ id: 'fixture-package', version: '1.0.0' })
  const row = active(store)
  assert.equal(row.artifactDigest, h.built[0].digest); assert.equal(row.provenance.trust, 'SIGNED_AUTHORITY')
  assert.equal(runtime.stats().workersCreated, 0)
  assert.deepEqual(await invoke(runtime), { version: '1.0.0', input: null })
  assert.equal(runtime.describe(row.id).artifactDigest, row.artifactDigest)
  assert.notEqual(row.artifactDigest, row.runtimeContentSha256)
  await store.writeData(row.id, 'nested/value.json', '{"counter":1}')
  await store.close()
  const reopened = await h.open()
  assert.equal(reopened.runtime.stats().workersCreated, 0)
  assert.equal(active(reopened.store).artifactDigest, row.artifactDigest)
  assert.equal((await reopened.store.readData(row.id, 'nested/value.json')).toString(), '{"counter":1}')
  assert.deepEqual(await invoke(reopened.runtime), { version: '1.0.0', input: null })
})

test('metadata install never executes failing top-level code; explicit preflight can reject', options, async t => {
  const h = await fixture(t, [{ main: "throw new Error('synthetic top-level'); export function createPlugin(){}" }]), { store, runtime } = await h.open()
  await store.install({ id: 'fixture-package' }); assert.equal(runtime.stats().workersCreated, 0)
  await assert.rejects(invoke(runtime)); await store.close()
  const rejected = await h.open({ directory: path.join(h.root, 'preflight'), preflight: async () => false })
  await assert.rejects(rejected.store.install({ id: 'fixture-package' }), code('INSTALL_PREFLIGHT_FAILED'))
  assert.equal(rejected.runtime.listInstalled().length, 0)
})

test('stable/preview, exact version, pin/unpin and batch update use existing version ordering', options, async t => {
  const h = await fixture(t, [{ version: '1.0.0' }, { version: '2.0.0' }, { version: '10.0.0' }, { version: '11.0.0-beta.2' }, { id: 'fixture-other', version: '1.0.0' }, { id: 'fixture-other', version: '2.0.0' }]), { store, runtime } = await h.open()
  await store.pin('fixture-package', '1.0.0'); await store.install({ id: 'fixture-package' })
  assert.equal(active(store).version, '1.0.0')
  await assert.rejects(store.install({ id: 'fixture-package', version: '2.0.0' }), code('INSTALL_PINNED'))
  await store.install({ id: 'fixture-other', version: '1.0.0' }); await store.update()
  assert.equal(active(store).version, '1.0.0'); assert.equal(active(store, 'fixture-other').version, '2.0.0')
  await store.pin('fixture-package', null); await store.update(['fixture-package']); assert.equal(active(store).version, '10.0.0')
  await store.setChannel('fixture-package', 'preview'); await store.update(['fixture-package']); assert.equal(active(store).version, '11.0.0-beta.2')
  assert.equal((await invoke(runtime)).version, '11.0.0-beta.2')
})

test('transitive exact package graph is topological and backtracks conflicting newest versions', options, async t => {
  const dep = (id, range) => ({ packageDependencies: [{ id, range }] })
  const h = await fixture(t, [{ id: 'fixture-leaf', version: '1.0.0' }, { id: 'fixture-leaf', version: '2.0.0' }, { id: 'fixture-mid', version: '1.0.0', install: dep('fixture-leaf', '^1.0.0') }, { id: 'fixture-mid', version: '2.0.0', install: dep('fixture-leaf', '^2.0.0') }, { id: 'fixture-package', install: { packageDependencies: [{ id: 'fixture-mid', range: '*' }, { id: 'fixture-leaf', range: '^1.0.0' }] } }]), { store } = await h.open()
  const plan = await store.plan([{ id: 'fixture-package' }])
  assert.deepEqual(plan.items.map(row => [row.resolution.id, row.resolution.version]), [['fixture-leaf', '1.0.0'], ['fixture-mid', '1.0.0'], ['fixture-package', '1.0.0']])
  await store.apply(plan); assert.equal(Object.keys(store.snapshot().active).length, 3)
  await store.update(['fixture-leaf']); assert.equal(active(store, 'fixture-leaf').version, '1.0.0')
  await assert.rejects(store.plan([{ id: 'fixture-leaf', version: '2.0.0' }]), code('INSTALL_DEPENDENCY_CONFLICT'))
  await assert.rejects(store.uninstall('fixture-leaf'), code('INSTALL_DEPENDENCY_IN_USE'))
  await assert.rejects(store.disable('fixture-leaf'), code('INSTALL_DEPENDENCY_IN_USE'))
})

test('cycles, unsupported range, exact digest and cross-source conflicts deny without activation', options, async t => {
  const h = await fixture(t, [{ id: 'fixture-cycle-a', install: { packageDependencies: [{ id: 'fixture-cycle-b', range: '*' }] } }, { id: 'fixture-cycle-b', install: { packageDependencies: [{ id: 'fixture-cycle-a', range: '*' }] } }, { id: 'fixture-leaf' }, { id: 'fixture-range', install: { packageDependencies: [{ id: 'fixture-leaf', range: '1.0.0 || 2.0.0' }] } }, { id: 'fixture-digest', install: { packageDependencies: [{ id: 'fixture-leaf', range: '*', artifactDigest: 'a'.repeat(64) }] } }, { id: 'fixture-source-conflict', install: { packageDependencies: [{ id: 'fixture-leaf', range: '*', sourceId: 'another-source' }] } }]), { store, runtime } = await h.open()
  await assert.rejects(store.plan([{ id: 'fixture-cycle-a' }]), code('INSTALL_DEPENDENCY_CYCLE'))
  for (const id of ['fixture-range', 'fixture-digest']) await assert.rejects(store.plan([{ id }]), code('INSTALL_DEPENDENCY_CONFLICT'))
  await assert.rejects(store.plan([{ id: 'fixture-source-conflict' }, { id: 'fixture-leaf', sourceId: 'fixture-source' }]), code('INSTALL_SOURCE_CONFLICT'))
  assert.equal(runtime.listInstalled().length, 0)
})

test('source identity stays fixed on update and incompatible/admission metadata cannot be selected', options, async t => {
  const h = await fixture(t), { store } = await h.open()
  await store.install({ id: 'fixture-package', version: '1.0.0' }); await store.close()
  const calls = [], port = sourcePort(h.catalog, { versions: async request => { calls.push(request.sourceId); return h.catalog.versions(request) } })
  const next = await h.open({ sources: port }); await next.store.update(['fixture-package']); assert.deepEqual(calls, ['fixture-source'])
  await next.store.close()
  for (const mutate of [manifest => { manifest.minHost = '99.0.0' }, manifest => { manifest.contributes.providers[0].id = 'workbuddy' }]) {
    const denied = await h.open({ directory: path.join(h.root, crypto.randomUUID().slice(0, 8)), sources: sourcePort(h.catalog, { versions: async request => { const result = await h.catalog.versions(request); for (const row of result.items) mutate(row.manifest); return result } }) })
    await assert.rejects(denied.store.plan([{ id: 'fixture-package' }]), code('INSTALL_DEPENDENCY_CONFLICT'))
    assert.equal(denied.runtime.listInstalled().length, 0)
  }
})

test('retained plans reject forgery, foreign copies, stale settings and revoked F07 lock', options, async t => {
  const h = await fixture(t), { store } = await h.open(), plan = await store.plan([{ id: 'fixture-package' }])
  const forged = structuredClone(plan); forged.items[0].resolution.version = '9.0.0'
  await assert.rejects(store.apply(forged), code('INSTALL_PLAN_INVALID'))
  const other = await h.open({ directory: path.join(h.root, 'other-store') })
  await assert.rejects(other.store.apply(plan), code('INSTALL_PLAN_INVALID'))
  await store.setChannel('fixture-package', 'preview'); await assert.rejects(store.apply(plan), code('INSTALL_PLAN_STALE'))
  const revoked = await store.plan([{ id: 'fixture-package' }]); h.catalog.release(revoked.items[0].resolution.lockId)
  await assert.rejects(store.apply(revoked)); assert.equal(Object.keys(store.snapshot().active).length, 0)
})

test('missing trusted verifier, nonempty runtime and live manager ownership refuse safely', options, async t => {
  const h = await fixture(t), runtime = new NativeRuntime({ host })
  await assert.rejects(openInstallStore({ directory: path.join(h.root, 'missing'), sources: h.catalog, runtime }), code('INSTALL_TRUSTED_PORT_REQUIRED'))
  const { store, runtime: occupied } = await h.open(); await store.install({ id: 'fixture-package' })
  await assert.rejects(h.open(), code('INSTALL_MANAGER_LOCKED'))
  await assert.rejects(h.open({ directory: path.join(h.root, 'occupied'), runtime: occupied }), code('INSTALL_RUNTIME_NOT_EMPTY'))
  await runtime.shutdown()
})

test('actual F06 byte corruption, truncation, extra files and path aliases reject before commit', options, async t => {
  const h = await fixture(t)
  const mutations = [file => ({ ...file, bytes: Buffer.concat([file.bytes, Buffer.from('x')]), expectedBytes: file.bytes.length + 1, sha256: hash(Buffer.concat([file.bytes, Buffer.from('x')])) }), file => ({ ...file, bytes: file.bytes.subarray(0, Math.max(0, file.bytes.length - 1)), expectedBytes: Math.max(0, file.bytes.length - 1), sha256: hash(file.bytes.subarray(0, Math.max(0, file.bytes.length - 1))) })]
  for (const mutate of mutations) {
    const port = sourcePort(h.catalog, { fetchArtifact: async function* (request) { for await (const file of h.catalog.fetchArtifact(request)) yield file.path === 'files/main.mjs' ? mutate(file) : file } })
    const pair = await h.open({ directory: path.join(h.root, crypto.randomUUID().slice(0, 8)), sources: port })
    await assert.rejects(pair.store.install({ id: 'fixture-package' }), code('INSTALL_VERIFY_FAILED')); assert.equal(pair.runtime.listInstalled().length, 0)
  }
  for (const relative of ['files/extra.mjs', '../escape', 'files/CON.txt', 'files/a:stream', 'files/../../escape']) {
    const port = sourcePort(h.catalog, { fetchArtifact: async function* (request) { yield* h.catalog.fetchArtifact(request); yield { path: relative, bytes: Buffer.from('x'), sha256: hash('x'), expectedBytes: 1 } } })
    const pair = await h.open({ directory: path.join(h.root, crypto.randomUUID().slice(0, 8)), sources: port })
    await assert.rejects(pair.store.install({ id: 'fixture-package' })); assert.equal(pair.runtime.listInstalled().length, 0)
  }
})

test('cached artifacts still require live source grant and trust at fetch time', options, async t => {
  const h = await fixture(t), { store } = await h.open()
  await store.install({ id: 'fixture-package', version: '1.0.0' })
  const plan = await store.plan([{ id: 'fixture-package', version: '1.0.0' }]); h.catalog.setGrant({ sourceId: 'fixture-source', enabled: false })
  await assert.rejects(store.apply(plan)); assert.equal(active(store).version, '1.0.0')
  h.catalog.setGrant({ sourceId: 'fixture-source', enabled: true })
  const trustPlan = await store.plan([{ id: 'fixture-package' }]); h.catalog.revokeTrust('fixture-authority', 'fixture-key')
  await assert.rejects(store.apply(trustPlan)); assert.equal(active(store).version, '1.0.0')
})

test('isolated migration changes data version, real rollback restores compatible historical data and code', options, async t => {
  let migrations = 0
  const h = await fixture(t, [{ version: '1.0.0' }, { version: '2.0.0', install: { dataVersion: 2, migrationId: 'one-to-two' } }]), { store, runtime } = await h.open({ migrations: { 'one-to-two': { from: 1, to: 2, run: async ({ data }) => { migrations++; const old = JSON.parse((await data.read('value.json')).toString()); await data.write('value.json', JSON.stringify({ ...old, migrated: true })) } } } })
  await store.install({ id: 'fixture-package', version: '1.0.0' }); await store.writeData('fixture-package', 'value.json', '{"value":7}')
  await store.install({ id: 'fixture-package', version: '2.0.0' }); assert.equal(active(store).dataVersion, 2); assert.equal(migrations, 1)
  assert.deepEqual(JSON.parse((await store.readData('fixture-package', 'value.json')).toString()), { value: 7, migrated: true })
  await store.writeData('fixture-package', 'value.json', '{"value":99,"migrated":true}')
  await store.rollback('fixture-package'); assert.equal(active(store).dataVersion, 1); assert.equal((await invoke(runtime)).version, '1.0.0')
  assert.deepEqual(JSON.parse((await store.readData('fixture-package', 'value.json')).toString()), { value: 7 })
  await store.close(); const reopened = await h.open({ migrations: { 'one-to-two': { from: 1, to: 2, run() { assert.fail('restart replayed migration') } } } })
  assert.equal(migrations, 1); assert.equal(active(reopened.store).version, '1.0.0')
})

test('migration failure, missing migration and timeout preserve original code/data and revoke late writes', options, async t => {
  const h = await fixture(t, [{ version: '1.0.0' }, { version: '2.0.0', install: { dataVersion: 2, migrationId: 'upgrade' } }])
  for (const mode of ['missing', 'throw', 'cancel']) {
    let port, late
    const pair = await h.open({ directory: path.join(h.root, mode), migrations: mode === 'missing' ? {} : { upgrade: { from: 1, to: 2, run: async ({ data }) => { port = data; await data.write('value', 'isolated'); if (mode === 'throw') throw Error('synthetic private detail'); await new Promise(resolve => { late = resolve }) } } } })
    await pair.store.install({ id: 'fixture-package', version: '1.0.0' }); await pair.store.writeData('fixture-package', 'value', 'original')
    await assert.rejects(pair.store.install({ id: 'fixture-package', version: '2.0.0' }, { timeoutMs: mode === 'cancel' ? 200 : 5000 }))
    assert.equal(active(pair.store).version, '1.0.0'); assert.equal((await pair.store.readData('fixture-package', 'value')).toString(), 'original')
    assert.equal((await invoke(pair.runtime)).version, '1.0.0')
    if (port) await assert.rejects(port.write('late', 'denied'), code('INSTALL_CANCELLED'))
    late?.()
  }
})

test('builtin overlay uninstall restores locked baseline; retained overlay data and delete mode are distinct', options, async t => {
  const h = await fixture(t), { store, runtime } = await h.open()
  await store.install({ id: 'fixture-package', version: '1.0.0', builtin: true }); const baseline = active(store).artifactDigest
  await store.writeData('fixture-package', 'value', 'baseline')
  await store.install({ id: 'fixture-package', version: '2.0.0' }); await store.writeData('fixture-package', 'value', 'overlay')
  await store.uninstall('fixture-package', { data: 'retain' })
  assert.equal(active(store).artifactDigest, baseline); assert.equal((await invoke(runtime)).version, '1.0.0')
  assert.equal((await store.readData('fixture-package', 'value')).toString(), 'baseline')
  await store.install({ id: 'fixture-package', version: '2.0.0' }); assert.equal((await store.readData('fixture-package', 'value')).toString(), 'overlay')
  await store.uninstall('fixture-package', { data: 'delete' }); assert.equal(active(store).artifactDigest, baseline)
  await assert.rejects(store.readData('fixture-package', 'value')); assert.deepEqual(store.history('fixture-package'), [])
})

test('rollback and removing an overlay preserve a package disabled after the upgrade', options, async t => {
  const id = 'market-state'
  const h = await fixture(t, [{ id, version: '1.0.0' }, { id, version: '2.0.0' }])
  const { store, runtime } = await h.open()
  await store.install({ id, version: '1.0.0', builtin: true })
  await store.install({ id, version: '2.0.0' })
  await store.disable(id)
  await store.rollback(id)
  assert.equal(active(store, id).version, '1.0.0')
  assert.equal(active(store, id).enabled, false)
  assert.equal(runtime.describe(id).enabled, false)

  await store.install({ id, version: '2.0.0' })
  await store.uninstall(id, { data: 'retain' })
  assert.equal(active(store, id).origin, 'builtin')
  assert.equal(active(store, id).enabled, false)
  assert.equal(runtime.describe(id).enabled, false)
  await store.close()
  const reopened = await h.open()
  assert.equal(reopened.runtime.describe(id).enabled, false)
})

test('all nine contribution kinds and active worker are revoked by disable/uninstall; generation always changes', options, async t => {
  const id = 'fixture-mixed', h = await fixture(t, [{ id, manifest: mixedManifest(id), main: mixedSource }]), { store, runtime } = await h.open()
  await store.install({ id }); assert.equal(runtime.registry.list().length, 9)
  const generation = runtime.describe(id).generation
  assert.equal(await invoke(runtime, id), '1.0.0')
  const pending = invoke(runtime, id, 'wait'); const rejected = assert.rejects(pending)
  await delay(30); await store.disable(id); await rejected
  assert.equal(runtime.registry.list().length, 0); assert.equal(runtime.stats().activeWorkers, 0); assert.ok(runtime.describe(id).generation > generation)
  await assert.rejects(invoke(runtime, id)); await store.enable(id); assert.equal(runtime.registry.list().length, 9)
  await store.uninstall(id, { data: 'delete' }); assert.equal(runtime.registry.list().length, 0); assert.equal(runtime.listInstalled().length, 0)
})

test('ordinary uninstall retain reuses data, delete removes all old generations, traversal and oversized data deny', options, async t => {
  const h = await fixture(t), { store } = await h.open()
  await store.install({ id: 'fixture-package', version: '1.0.0' }); await store.writeData('fixture-package', 'value', 'retained')
  for (const relative of ['../escape', 'a\\b', 'a:stream', 'NUL', 'a./file']) await assert.rejects(store.writeData('fixture-package', relative, 'x'))
  await assert.rejects(store.writeData('fixture-package', 'big', Buffer.alloc(4 * 1024 * 1024 + 1)), code('INSTALL_DATA_LIMIT'))
  await store.uninstall('fixture-package'); assert.equal((await store.readData('fixture-package', 'value')).toString(), 'retained')
  await store.install({ id: 'fixture-package', version: '1.0.0' }); assert.equal((await store.readData('fixture-package', 'value')).toString(), 'retained')
  await store.uninstall('fixture-package', { data: 'delete' }); assert.equal(fs.readdirSync(path.join(h.root, 'store/data/fixture-package')).length, 0)
  await store.install({ id: 'fixture-package', version: '1.0.0' }); await assert.rejects(store.readData('fixture-package', 'value'))
})

test('verified same id/version digest is immutable after uninstall and restart with a different approved source key', options, async t => {
  const h = await fixture(t, [{}]), changed = await fixture(t, [{ main: `export function createPlugin(ctx){return {providers:{[ctx.packageId]:{echo(){return 'changed signed bytes'}}}}}` }]), { store } = await h.open()
  await store.install({ id: 'fixture-package' }); const first = active(store).artifactDigest
  assert.notEqual(first, changed.built[0].digest)
  await store.uninstall('fixture-package', { data: 'delete' }); await store.close()
  const next = await h.open({ sources: changed.catalog })
  await assert.rejects(next.store.install({ id: 'fixture-package' }), code('INSTALL_IMMUTABLE_VERSION_CONFLICT'))
  assert.equal(next.runtime.listInstalled().length, 0)
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.root, 'store/identities.json'))).versions['fixture-package@1.0.0'], first)
})

test('F06 verifier adapter binds expected SDK, artifact id, runtime digest and signed manifest exactly', options, async t => {
  const h = await fixture(t, [{}])
  const invalid = [
    (directory, opts) => verifyArtifact(directory, { ...opts, expectedSdk: {} }),
    (directory, opts) => { const value = verifyArtifact(directory, opts); value.descriptor.id = 'fixture-foreign'; return value },
    (directory, opts) => { const value = verifyArtifact(directory, opts); value.runtime.runtimeContentSha256 = 'a'.repeat(64); return value },
    (directory, opts) => { const value = verifyArtifact(directory, opts); value.runtime.manifest.name = 'tampered'; return value },
  ]
  for (const verify of invalid) {
    const { store, runtime } = await h.open({ directory: path.join(h.root, crypto.randomUUID().slice(0, 8)), verifyArtifact: verify })
    await assert.rejects(store.install({ id: 'fixture-package' })); assert.equal(runtime.listInstalled().length, 0)
  }
})

test('actual partial HTTP body cancellation and bounded non-yielding source both preserve committed state', options, async t => {
  const h = await fixture(t), { store } = await h.open()
  await store.install({ id: 'fixture-package', version: '1.0.0' })
  let ready, finish
  const started = new Promise(resolve => { ready = resolve }), controller = new AbortController()
  h.routes.set('/one/artifacts/fixture-package/2.0.0/files/main.mjs', async (_request, response) => { response.write('partial'); ready(); await new Promise(resolve => { finish = resolve }); response.end() })
  const installing = store.install({ id: 'fixture-package', version: '2.0.0' }, { signal: controller.signal, timeoutMs: 4000 }), rejected = assert.rejects(installing, code('INSTALL_CANCELLED'))
  await started; controller.abort(); await rejected; finish(); assert.equal(active(store).version, '1.0.0')
  const frozen = sourcePort(h.catalog, { fetchArtifact: () => ({ [Symbol.asyncIterator]() { return this }, next() { return new Promise(() => {}) } }) })
  const stalled = await h.open({ directory: path.join(h.root, 'stalled'), sources: frozen }), plan = await stalled.store.plan([{ id: 'fixture-package', version: '1.0.0' }]), begin = Date.now()
  await assert.rejects(stalled.store.apply(plan, { timeoutMs: 100 }), code('INSTALL_CANCELLED')); assert.ok(Date.now() - begin < 2000)
  assert.equal(stalled.runtime.listInstalled().length, 0)
})

test('source revocation during preflight and denied host authorization prevent activation', options, async t => {
  const h = await fixture(t, [{}]), denied = await h.open({ authorize: async () => false })
  await assert.rejects(denied.store.install({ id: 'fixture-package' }), code('INSTALL_AUTHORIZATION_REQUIRED'))
  assert.equal(denied.runtime.listInstalled().length, 0); await denied.store.close()
  const revoked = await h.open({ preflight: async () => { h.catalog.setGrant({ sourceId: 'fixture-source', enabled: false }); return true } })
  await assert.rejects(revoked.store.install({ id: 'fixture-package' })); assert.equal(revoked.runtime.listInstalled().length, 0)
})

test('partial real-runtime batch mutation fails with compensation to previous code and data', options, async t => {
  const h = await fixture(t, [{ id: 'fixture-alpha', version: '1.0.0' }, { id: 'fixture-alpha', version: '2.0.0' }, { id: 'fixture-bravo', version: '1.0.0' }, { id: 'fixture-bravo', version: '2.0.0' }]), { store, runtime } = await h.open()
  await store.apply(await store.plan([{ id: 'fixture-alpha', version: '1.0.0' }, { id: 'fixture-bravo', version: '1.0.0' }]))
  await store.writeData('fixture-alpha', 'value', 'before')
  const before = store.snapshot(), nativeInstall = runtime.install.bind(runtime); let fail = true
  runtime.install = async (input, opts) => { const result = await nativeInstall(input, opts); if (fail && input.manifest.id === 'fixture-bravo' && input.manifest.version === '2.0.0') { fail = false; throw Error('synthetic post-mutation IO failure') } return result }
  await assert.rejects(store.update(), code('INSTALL_RUNTIME_FAILED'))
  assert.equal(store.snapshot().revision, before.revision)
  for (const id of ['fixture-alpha', 'fixture-bravo']) assert.equal((await invoke(runtime, id)).version, '1.0.0')
  assert.equal((await store.readData('fixture-alpha', 'value')).toString(), 'before')
  await store.update(); assert.equal((await invoke(runtime, 'fixture-alpha')).version, '2.0.0')
})

test('cancellation after durable decision completes runtime reconciliation and reports the committed version', options, async t => {
  const h = await fixture(t), controller = new AbortController(), { store, runtime } = await h.open({ onPhase: row => { if (row.phase === 'committed') controller.abort() } })
  await store.install({ id: 'fixture-package', version: '2.0.0' }, { signal: controller.signal })
  assert.equal(controller.signal.aborted, true); assert.equal((await invoke(runtime)).version, '2.0.0')
  assert.equal(JSON.parse(fs.readFileSync(path.join(h.root, 'store/journal.json'))).phase, 'done')
})

test('staging junction and cached hardlink tampering reject without modifying the linked target', options, async t => {
  const h = await fixture(t, [{}]), outside = path.join(h.root, 'outside'); fs.mkdirSync(outside); write(path.join(outside, 'marker'), 'untouched')
  const hostile = await h.open({ onPhase: row => { if (row.phase === 'fetching') { const stage = fs.readdirSync(path.join(h.root, 'store/staging'))[0]; fs.symlinkSync(outside, path.join(h.root, 'store/staging', stage, 'files'), process.platform === 'win32' ? 'junction' : 'dir') } } })
  await assert.rejects(hostile.store.install({ id: 'fixture-package' })); assert.equal(fs.readFileSync(path.join(outside, 'marker'), 'utf8'), 'untouched'); await hostile.store.close()
  const clean = await h.open({ directory: path.join(h.root, 'clean') }); await clean.store.install({ id: 'fixture-package' }); const row = active(clean.store)
  await clean.store.close()
  const target = path.join(h.root, 'clean/artifacts', row.artifactDigest, 'files/main.mjs'), link = path.join(h.root, 'same-bytes')
  fs.renameSync(target, link); fs.linkSync(link, target)
  await assert.rejects(h.open({ directory: path.join(h.root, 'clean') })); assert.equal(fs.lstatSync(link).nlink, 2)
})

test('unknown root/state/journal and abandoned lock guard preserve evidence and refuse recovery', options, async t => {
  const h = await fixture(t, [{}]), unknown = path.join(h.root, 'unknown'); write(path.join(unknown, 'user-file'), 'keep')
  await assert.rejects(h.open({ directory: unknown }), code('INSTALL_STORAGE_UNSAFE')); assert.equal(fs.readFileSync(path.join(unknown, 'user-file'), 'utf8'), 'keep')
  for (const kind of ['state', 'journal', 'guard']) {
    const directory = path.join(h.root, kind), pair = await h.open({ directory }); await pair.store.close()
    if (kind === 'state') write(path.join(directory, 'state.json'), '{"format":"future-state/9"}')
    if (kind === 'journal') write(path.join(directory, 'journal.json'), '{"format":"future-journal/9"}')
    if (kind === 'guard') write(path.join(directory, '.manager.guard'), 'abandoned')
    await assert.rejects(h.open({ directory }), code('INSTALL_RECOVERY_REQUIRED'))
    assert.ok(fs.existsSync(path.join(directory, kind === 'guard' ? '.manager.guard' : `${kind}.json`)))
  }
})

test('history record/ledger/data binding is rechecked on restore before any worker or contribution', options, async t => {
  const h = await fixture(t), { store } = await h.open()
  await store.install({ id: 'fixture-package', version: '1.0.0' }); await store.install({ id: 'fixture-package', version: '2.0.0' }); await store.close()
  const stateFile = path.join(h.root, 'store/state.json'), state = JSON.parse(fs.readFileSync(stateFile)); state.history['fixture-package'][0].runtimeContentSha256 = 'a'.repeat(64); write(stateFile, JSON.stringify(state)); fs.unlinkSync(path.join(h.root, 'store/journal.json'))
  const runtime = new NativeRuntime({ host })
  await assert.rejects(h.open({ runtime })); assert.equal(runtime.listInstalled().length, 0); assert.equal(runtime.stats().workersCreated, 0)
})

for (const phase of ['prepared', 'committed']) test(`real child process kill at ${phase} recovers one committed decision and never replays migration`, options, async t => {
  const h = await fixture(t, [{ version: '1.0.0' }, { version: '2.0.0', install: { dataVersion: 2, migrationId: 'upgrade' } }]), initial = await h.open()
  await initial.store.install({ id: 'fixture-package', version: '1.0.0' }); await initial.store.writeData('fixture-package', 'value', 'original'); await initial.store.close()
  const config = { directory: path.join(h.root, 'store'), catalog: { ...h.catalogOptions, directory: path.join(h.root, 'child-cache') }, verifier: path.resolve(process.env.OFM_EXTENSIONS_ROOT ?? path.join(repo, '../ofm-extensions'), 'scripts/artifact-lib/index.mjs'), phase, witness: path.join(h.root, 'migration-witness') }, configFile = path.join(h.root, 'crash-config.json')
  write(configFile, JSON.stringify(config))
  const output = [], child = fork(fileURLToPath(new URL('./crash-child.mjs', import.meta.url)), [configFile], { cwd: repo, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] })
  child.stdout.on('data', bytes => output.push(bytes)); child.stderr.on('data', bytes => output.push(bytes))
  const exited = new Promise(resolve => child.once('exit', (code, signal) => resolve({ code, signal })))
  let timer, killResult
  try {
    await new Promise((resolve, reject) => { timer = setTimeout(() => reject(Error('child readiness deadline')), 15_000); child.once('error', reject); child.once('message', value => { assert.equal(value.phase, phase); resolve() }); child.once('exit', code => reject(Error(`child exited early: ${code}`))) })
    child.kill('SIGKILL'); killResult = await exited; assert.notEqual(killResult.code, 0)
  } finally { clearTimeout(timer); if (child.exitCode === null && child.signalCode === null) { child.kill('SIGKILL'); await exited } write(path.join(repo, `.verify/F08-agent/crash-${phase}.log`), Buffer.concat(output)) }
  const reopened = await h.open({ migrations: { upgrade: { from: 1, to: 2, run() { assert.fail('restart replayed non-idempotent migration witness') } } } }), expected = phase === 'prepared' ? '1.0.0' : '2.0.0'
  assert.equal(active(reopened.store).version, expected); assert.equal(reopened.runtime.stats().workersCreated, 0); assert.equal((await invoke(reopened.runtime)).version, expected)
  assert.equal((await reopened.store.readData('fixture-package', 'value')).toString(), phase === 'prepared' ? 'original' : 'migrated')
  assert.equal(fs.readFileSync(config.witness, 'utf8'), 'migration\n')
  assert.equal(fs.readdirSync(path.join(h.root, 'store/staging')).length, 0)
  write(path.join(repo, `.verify/F08-agent/crash-${phase}.json`), JSON.stringify({ phase, killResult, expected, restored: active(reopened.store), migrationWitnessCalls: 1, workersBeforeInvoke: 0, stagingEmpty: true }, null, 2))
})

test('native disable remains available after identity policy tightens; forbidden enable compensates safely', options, async t => {
  const h = await fixture(t, [{}]), { store, runtime } = await h.open()
  await store.install({ id: 'fixture-package' }); runtime.identityPolicy.migrations = { 'fixture-package': ['workbuddy'] }
  await store.disable('fixture-package'); assert.equal(runtime.registry.list().length, 0); assert.equal(active(store).enabled, false)
  await assert.rejects(store.enable('fixture-package'), code('INSTALL_RUNTIME_FAILED'))
  assert.equal(active(store).enabled, false); assert.equal(store.snapshot().recoveryRequired, false)
  await store.uninstall('fixture-package', { data: 'delete' }); assert.equal(runtime.listInstalled().length, 0)
})

test('real F05 page capability never revives after disable/enable, rollback or uninstall/reinstall', options, async t => {
  const id = 'fixture-mixed', first = mixedManifest(id), second = { ...mixedManifest(id), version: '2.0.0' }, h = await fixture(t, [{ id, manifest: first, main: mixedSource }, { id, version: '2.0.0', manifest: second, main: mixedSource }]), { store, runtime } = await h.open()
  const pages = new PageHost({ runtime }), scope = { packageIds: [id], permissions: ['pages', 'rpc:config.get'] }
  t.after(() => pages.close())
  const open = () => pages.open({ packageId: id, id: 'settings', scope })
  const read = view => pages.readResource({ viewId: view.viewId, token: view.token, scope, resourcePath: 'ui/index.html' })
  await store.install({ id, version: '1.0.0' }); const original = open(); assert.match(read(original).bytes.toString(), /F08 fixture/)
  await store.disable(id); assert.throws(() => read(original)); await store.enable(id); assert.throws(() => read(original), code('PAGE_CAPABILITY_STALE'))
  const beforeUpdate = open(); await store.install({ id, version: '2.0.0' }); assert.throws(() => read(beforeUpdate)); await store.rollback(id); assert.throws(() => read(beforeUpdate), code('PAGE_CAPABILITY_STALE'))
  const beforeUninstall = open(); await store.uninstall(id); assert.throws(() => read(beforeUninstall)); await store.install({ id, version: '1.0.0' }); assert.throws(() => read(beforeUninstall), code('PAGE_CAPABILITY_STALE'))
  assert.throws(() => read(original), code('PAGE_CAPABILITY_STALE'))
  assert.match(read(open()).bytes.toString(), /F08 fixture/)
  // No capability token is copied to state, journal or evidence.
  assert.equal(JSON.stringify(store.snapshot()).includes(beforeUninstall.token), false)
})

test('actual state replacement IO failure leaves prior runtime and data intact and rejects unsafe reopen', options, async t => {
  const h = await fixture(t), { store, runtime } = await h.open()
  await store.install({ id: 'fixture-package', version: '1.0.0' }); await store.writeData('fixture-package', 'value', 'before-io-failure')
  const state = path.join(h.root, 'store/state.json'), saved = path.join(h.root, 'state-before-io.json'); fs.renameSync(state, saved); fs.mkdirSync(state)
  await assert.rejects(store.install({ id: 'fixture-package', version: '2.0.0' }))
  assert.equal(active(store).version, '1.0.0'); assert.equal((await invoke(runtime)).version, '1.0.0'); assert.equal((await store.readData('fixture-package', 'value')).toString(), 'before-io-failure')
  await store.close(); await assert.rejects(h.open())
  fs.rmdirSync(state); fs.renameSync(saved, state)
  const restored = await h.open(); assert.equal(active(restored.store).version, '1.0.0')
})

test('rollback cancellation after commit reconciles before releasing serialized transaction ownership', options, async t => {
  const h = await fixture(t), controller = new AbortController(); let cancel = false
  const { store, runtime } = await h.open({ onPhase: row => { if (cancel && row.kind === 'rollback' && row.phase === 'committed') controller.abort() } })
  await store.install({ id: 'fixture-package', version: '1.0.0' }); await store.install({ id: 'fixture-package', version: '2.0.0' })
  cancel = true; await store.rollback('fixture-package', { signal: controller.signal }); assert.equal(controller.signal.aborted, true)
  assert.equal((await invoke(runtime)).version, '1.0.0'); assert.equal(JSON.parse(fs.readFileSync(path.join(h.root, 'store/journal.json'))).phase, 'done')
})

test('late builtin registration isolates baseline data from active overlay and same-digest overlay reverts', options, async t => {
  const h = await fixture(t), { store } = await h.open()
  await store.install({ id: 'fixture-package', version: '2.0.0' }); await store.writeData('fixture-package', 'value', 'overlay')
  await store.install({ id: 'fixture-package', version: '1.0.0', builtin: true }); assert.equal(active(store).version, '2.0.0')
  assert.equal((await store.readData('fixture-package', 'value')).toString(), 'overlay')
  await store.uninstall('fixture-package', { data: 'delete' }); assert.equal(active(store).version, '1.0.0'); await assert.rejects(store.readData('fixture-package', 'value'))
  await store.install({ id: 'fixture-package', version: '1.0.0' }); assert.equal(active(store).origin, 'overlay')
  await store.uninstall('fixture-package'); assert.equal(active(store).origin, 'builtin')
})

test('data parent junction rejects writes and install copy without creating external generations', options, async t => {
  const h = await fixture(t), { store } = await h.open()
  await store.install({ id: 'fixture-package', version: '1.0.0' })
  const parent = path.join(h.root, 'store/data/fixture-package'), saved = path.join(h.root, 'saved-data'), outside = path.join(h.root, 'outside-data')
  fs.mkdirSync(outside); fs.renameSync(parent, saved); fs.symlinkSync(outside, parent, process.platform === 'win32' ? 'junction' : 'dir')
  await assert.rejects(store.writeData('fixture-package', 'escape', 'denied'))
  await assert.rejects(store.install({ id: 'fixture-package', version: '2.0.0' }))
  assert.deepEqual(fs.readdirSync(outside), [])
  fs.unlinkSync(parent); fs.renameSync(saved, parent)
})

test('missing committed state or immutable ledger never silently reinitializes an existing store', options, async t => {
  const h = await fixture(t, [{}])
  for (const missing of ['state.json', 'identities.json']) {
    const directory = path.join(h.root, missing.replace('.', '-')), { store } = await h.open({ directory })
    await store.install({ id: 'fixture-package' }); await store.writeData('fixture-package', 'value', 'preserve-me')
    const row = active(store), dataFile = path.join(directory, 'data/fixture-package', row.dataId, 'value')
    await store.uninstall('fixture-package'); await store.close(); fs.unlinkSync(path.join(directory, missing))
    await assert.rejects(h.open({ directory }), code('INSTALL_RECOVERY_REQUIRED'))
    assert.equal(fs.readFileSync(dataFile, 'utf8'), 'preserve-me')
  }
})

test('install protectDirectory accepts Administrators ownership only for members and rejects foreign or Deny ACEs', options, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-install-admin-acl-'))
  t.after(() => {
    assert.equal(path.dirname(directory), os.tmpdir()); assert.ok(path.basename(directory).startsWith('ofm-install-admin-acl-'))
    fs.rmSync(directory, { recursive: true, force: true })
  })
  const privateAcl = { owner: TEST_ADMINISTRATORS_SID, rules: [allow(TEST_USER_SID), allow(TEST_SYSTEM_SID)] }
  await withWindowsAclStub({ member: true, acl: privateAcl }, async ({ state, importFresh }) => {
    const { protectDirectory } = await importFresh(new URL('../disk.mjs', import.meta.url))
    assert.equal(await protectDirectory(directory), fs.realpathSync(directory))
    assert.ok(state.calls.whoami.some(args => args.includes('/groups')))
    assert.ok(state.calls.icacls.at(-1).includes(`*${TEST_USER_SID}:(OI)(CI)F`))
    assert.ok(state.calls.icacls.at(-1).includes('*S-1-5-18:(OI)(CI)F'))
    for (const rules of [undefined, null, [], allow(TEST_USER_SID), [null]]) {
      state.acl = { owner: TEST_USER_SID, rules }
      await assert.rejects(protectDirectory(directory), code('INSTALL_STORAGE_UNSAFE'))
    }
    state.acl = { owner: TEST_ADMINISTRATORS_SID, rules: [allow(TEST_ADMINISTRATORS_SID), allow(TEST_SYSTEM_SID)] }
    await assert.rejects(protectDirectory(directory), code('INSTALL_STORAGE_UNSAFE'))
    state.acl = { owner: TEST_ADMINISTRATORS_SID, rules: [allow(TEST_USER_SID), allow(TEST_ADMINISTRATORS_SID), allow(TEST_SYSTEM_SID)] }
    await assert.rejects(protectDirectory(directory), code('INSTALL_STORAGE_UNSAFE'))
    state.acl = { owner: TEST_ADMINISTRATORS_SID, rules: [allow(TEST_USER_SID), allow(TEST_SYSTEM_SID), allow('S-1-1-0')] }
    await assert.rejects(protectDirectory(directory), code('INSTALL_STORAGE_UNSAFE'))
    state.acl = { owner: TEST_ADMINISTRATORS_SID, rules: [allow(TEST_USER_SID), allow(TEST_SYSTEM_SID), { sid: 'S-1-5-32-545', type: 'Deny' }] }
    await assert.rejects(protectDirectory(directory), code('INSTALL_STORAGE_UNSAFE'))
    state.acl = { owner: TEST_STRANGER_SID, rules: [allow(TEST_STRANGER_SID), allow(TEST_SYSTEM_SID)] }
    await assert.rejects(protectDirectory(directory), code('INSTALL_STORAGE_UNSAFE'))
  })
  await withWindowsAclStub({ member: false, acl: privateAcl }, async ({ importFresh }) => {
    const { protectDirectory } = await importFresh(new URL('../disk.mjs', import.meta.url))
    await assert.rejects(protectDirectory(directory), code('INSTALL_STORAGE_UNSAFE'))
  })
})
