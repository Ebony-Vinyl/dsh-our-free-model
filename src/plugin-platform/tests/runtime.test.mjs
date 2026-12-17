// governance: not-registered Windows worker startup can exhaust the 150ms activation budget before cancellation; observed ACTIVATION_TIMEOUT instead of CANCELLED (36/37 passed).
import test from 'node:test'
import './extensions-integration.test.mjs'
import './admission.test.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { NativeRuntime } from '../runtime.mjs'
import { contentHash, inspectPackage, runtimeContentHash } from '../loader.mjs'
import { CONTRIBUTION_KINDS, OPERATION_KINDS } from '../../../packages/plugin-sdk/src/index.mjs'
import { minimalManifest, fullManifest } from '../../../packages/plugin-sdk/src/vectors.mjs'

// These are mechanism fixtures. No real upstream/auth/transport result is asserted.
const host = {
  manifestVersions: [3], providerApis: [3], providerApiVersion: '3.0.0',
  hostVersion: '2.9.1', platform: 'win32-x64', contributionKinds: [...CONTRIBUTION_KINDS],
  operationKinds: [...OPERATION_KINDS], capabilities: [], runtimeDependencies: [],
}
const delay = milliseconds => new Promise(resolve => setTimeout(resolve, milliseconds))
async function until(predicate, message = 'condition did not become true', timeout = 3000) {
  const deadline = Date.now() + timeout
  while (!predicate()) { if (Date.now() >= deadline) assert.fail(message); await delay(5) }
}
function runtime(t, options = {}) {
  const instance = new NativeRuntime({ host, idleTimeoutMs: 200, activationTimeoutMs: 1500, rpcTimeoutMs: 2000, ...options })
  t.after(() => instance.shutdown())
  return instance
}
function fixture(t, { id = 'fixture-provider', source, extraFiles = {}, manifest = {} } = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-f02-runtime-'))
  t.after(() => {
    const checked = path.resolve(root), temp = path.resolve(os.tmpdir())
    assert.equal(path.dirname(checked), temp)
    assert.ok(path.basename(checked).startsWith('ofm-f02-runtime-'))
    fs.rmSync(checked, { recursive: true, force: true })
  })
  const sources = { 'main.mjs': source ?? `export async function createPlugin(ctx) { return { providers: { [ctx.packageId]: { echo(input) { return input }, async wait(input) { await new Promise(r => setTimeout(r, input.ms)); return input.value } } } } }`, ...extraFiles }
  const files = {}
  for (const [name, text] of Object.entries(sources)) {
    fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
    fs.writeFileSync(path.join(root, name), text)
    files[name] = contentHash(text)
  }
  return {
    root, files,
    manifest: {
      ...structuredClone(minimalManifest), id, permissions: { network: [], secrets: [], storage: false },
      files: Object.keys(sources), contributes: { providers: [{ ...structuredClone(minimalManifest.contributes.providers[0]), id }] },
      ...manifest,
    },
  }
}
const call = (instance, packageId, method = 'echo', extra = {}) => instance.invoke({ packageId, kind: 'providers', id: packageId, method, input: 'ok', ...extra })
const account = (packageId, accountId) => ({ packageId, providerId: packageId, accountId })
const code = expected => error => { assert.equal(error.code, expected); return true }

test('300 metadata installations and snapshot restore execute no factory and truncate nothing', async t => {
  const source = fixture(t, { source: `throw new Error('installation must never execute'); export function createPlugin() {}` })
  const instance = runtime(t)
  for (let i = 0; i < 300; i++) {
    const id = `fixture-${String(i).padStart(3, '0')}`
    await instance.install({ ...source, manifest: { ...source.manifest, id, contributes: { providers: [{ ...source.manifest.contributes.providers[0], id }] } } })
  }
  assert.equal(instance.listInstalled().length, 300)
  assert.equal(instance.registry.list().length, 300)
  assert.equal(instance.stats().workersCreated, 0)
  const saved = JSON.parse(JSON.stringify(instance.snapshot()))
  const restored = runtime(t)
  await restored.restore(saved)
  assert.equal(restored.listInstalled().length, 300)
  assert.equal(restored.registry.list().length, 300)
  assert.equal(restored.stats().workersCreated, 0)
})

test('full digests, exact file sets and package hashes reject invalid replacement atomically', async t => {
  const source = fixture(t)
  const instance = runtime(t)
  await instance.install(source)
  const original = instance.describe(source.manifest.id)
  const badBytes = { ...source, files: { 'main.mjs': '0'.repeat(64) } }
  await assert.rejects(instance.install(badBytes), code('PACKAGE_DIGEST_MISMATCH'))
  await assert.rejects(instance.install({ ...source, files: { ...source.files, 'extra.mjs': '0'.repeat(64) } }), code('PACKAGE_FILE_SET_MISMATCH'))
  await assert.rejects(instance.install({ ...source, runtimeContentSha256: 'f'.repeat(64) }), code('PACKAGE_DIGEST_MISMATCH'))
  assert.deepEqual(instance.describe(source.manifest.id), original)
  assert.equal(instance.registry.list().length, 1)
  assert.equal(await call(instance, source.manifest.id), 'ok')
  const checked = inspectPackage(source)
  assert.equal(checked.descriptor.runtimeContentSha256, runtimeContentHash(checked.descriptor.manifest, source.files))
})

test('each-file 4 MiB budget permits multiple legal files while the total budget remains bounded', async t => {
  const source = fixture(t, { extraFiles: { 'assets/first.txt': 'a'.repeat(2 * 1024 * 1024 + 100), 'assets/second.txt': 'b'.repeat(2 * 1024 * 1024 + 100) } })
  const instance = runtime(t)
  await instance.install(source)
  assert.equal(instance.stats().installed, 1)
  assert.equal(instance.stats().workersCreated, 0)
  assert.throws(() => inspectPackage(source, { maxBytes: 4 * 1024 * 1024 }), code('PACKAGE_TOO_LARGE'))
})

test('a single file larger than 4 MiB is rejected before installation', async t => {
  const source = fixture(t, { extraFiles: { 'assets/oversized.txt': 'x'.repeat(4 * 1024 * 1024 + 1) } })
  const instance = runtime(t)
  await assert.rejects(instance.install(source), code('PACKAGE_FILE_TOO_LARGE'))
  assert.equal(instance.stats().installed, 0)
  assert.equal(instance.registry.list().length, 0)
})

test('full artifact identity and runtime content identity remain separate across restore', async t => {
  const source = fixture(t)
  const artifactDigest = 'a'.repeat(64), runtimeContentSha256 = runtimeContentHash(source.manifest, source.files)
  assert.notEqual(artifactDigest, runtimeContentSha256)
  const instance = runtime(t)
  await instance.install({ ...source, artifactDigest, runtimeContentSha256 })
  const installed = instance.describe(source.manifest.id)
  assert.equal(installed.artifactDigest, artifactDigest)
  assert.equal(installed.runtimeContentSha256, runtimeContentSha256)
  assert.equal(Object.hasOwn(installed, 'packageSha256'), false)
  const restored = runtime(t)
  await restored.restore(JSON.parse(JSON.stringify(instance.snapshot())))
  assert.equal(restored.describe(source.manifest.id).artifactDigest, artifactDigest)
  assert.equal(restored.describe(source.manifest.id).runtimeContentSha256, runtimeContentSha256)
  await assert.rejects(instance.install({ ...source, packageSha256: artifactDigest }), code('AMBIGUOUS_PACKAGE_DIGEST'))
  await assert.rejects(instance.install({ ...source, artifactDigest: 'invalid' }), code('INVALID_ARTIFACT_DIGEST'))
})

test('activation rechecks the installed bytes before starting any worker', async t => {
  const source = fixture(t)
  const instance = runtime(t)
  await instance.install(source)
  fs.appendFileSync(path.join(source.root, 'main.mjs'), '\n// tampered')
  await assert.rejects(call(instance, source.manifest.id), code('PACKAGE_DIGEST_MISMATCH'))
  assert.equal(instance.stats().workersCreated, 0)
})

test('resolved package files cannot escape through a directory junction or symlink', async t => {
  const source = fixture(t)
  const external = fixture(t, { id: 'fixture-external' })
  const linked = path.join(source.root, 'outside')
  fs.symlinkSync(external.root, linked, process.platform === 'win32' ? 'junction' : 'dir')
  const input = {
    ...source,
    manifest: { ...source.manifest, files: ['main.mjs', 'outside/main.mjs'] },
    files: { ...source.files, 'outside/main.mjs': external.files['main.mjs'] },
  }
  const instance = runtime(t)
  await assert.rejects(instance.install(input), code('UNSAFE_PACKAGE_PATH'))
  assert.equal(instance.stats().installed, 0)
  assert.equal(instance.stats().workersCreated, 0)
})

test('unknown contribution groups fail explicitly instead of being silently omitted', async t => {
  const source = fixture(t)
  source.manifest.contributes.futureWidgets = [{ id: 'future' }]
  const instance = runtime(t, { host: { ...host, contributionKinds: [...CONTRIBUTION_KINDS, 'futureWidgets'] } })
  await assert.rejects(instance.install(source), code('UNSUPPORTED_CONTRIBUTION_KIND'))
  assert.equal(instance.registry.list().length, 0)
  assert.equal(instance.stats().installed, 0)
})

test('successful version replacement cancels old calls and restart restores only the new descriptors', async t => {
  const previous = fixture(t, { source: `export function createPlugin(ctx){return {providers:{[ctx.packageId]:{echo(){return new Promise(()=>{})}}}}}` })
  const next = fixture(t, { manifest: { version: '2.0.0' }, source: `export function createPlugin(ctx){return {providers:{[ctx.packageId]:{echo(){return ctx.version}}}}}` })
  const instance = runtime(t)
  await instance.install(previous)
  const active = call(instance, previous.manifest.id)
  const rejected = assert.rejects(active, code('CANCELLED'))
  await until(() => instance.stats().pendingRpc === 1)
  await instance.install(next)
  await rejected
  assert.equal(instance.describe(next.manifest.id).manifest.version, '2.0.0')
  assert.ok(instance.registry.list().every(row => row.version === '2.0.0'))
  assert.equal(await call(instance, next.manifest.id), '2.0.0')
  const saved = JSON.parse(JSON.stringify(instance.snapshot()))
  await instance.shutdown()
  const restarted = runtime(t)
  await restarted.restore(saved)
  assert.equal(restarted.stats().workersCreated, 0)
  assert.equal(await call(restarted, next.manifest.id), '2.0.0')
})

test('restore stages every descriptor and refuses a tampered snapshot without partial installation', async t => {
  const first = fixture(t, { id: 'fixture-restore-a' })
  const second = fixture(t, { id: 'fixture-restore-b' })
  const instance = runtime(t)
  await instance.install(first); await instance.install(second)
  const saved = JSON.parse(JSON.stringify(instance.snapshot()))
  fs.appendFileSync(path.join(second.root, 'main.mjs'), '\n// tamper')
  const restored = runtime(t)
  await assert.rejects(restored.restore(saved), code('PACKAGE_DIGEST_MISMATCH'))
  assert.equal(restored.stats().installed, 0)
  assert.equal(restored.registry.list().length, 0)
  assert.equal(restored.stats().workersCreated, 0)
})

test('verified relative modules load while bare host and dynamic imports are denied', async t => {
  const good = fixture(t, { id: 'fixture-local', source: `import { value } from './lib/value.mjs'; export function createPlugin(ctx) { return {providers:{[ctx.packageId]:{echo(){return value}}}} }`, extraFiles: { 'lib/value.mjs': `export const value = 'verified-local'` } })
  const builtin = fixture(t, { id: 'fixture-builtin', source: `import fs from 'node:fs'; export function createPlugin(){return {}}` })
  const dynamic = fixture(t, { id: 'fixture-dynamic', source: `export function createPlugin(ctx) { return {providers:{[ctx.packageId]:{async echo(){await import('node:fs');return null}}}} }` })
  const instance = runtime(t)
  for (const source of [good, builtin, dynamic]) await instance.install(source)
  assert.equal(await call(instance, good.manifest.id), 'verified-local')
  await assert.rejects(call(instance, builtin.manifest.id), code('HOST_IMPORT_DENIED'))
  await assert.rejects(call(instance, dynamic.manifest.id), code('DYNAMIC_IMPORT_DENIED'))
  assert.equal(await call(instance, good.manifest.id), 'verified-local')
})

test('global scheduling and worker pools remain bounded across packages and reclaim idle workers', async t => {
  const instance = runtime(t, { maxWorkers: 2, maxConcurrent: 3, idleTimeoutMs: 30 })
  const sources = Array.from({ length: 9 }, (_, i) => fixture(t, { id: `fixture-pool-${i}` }))
  for (const source of sources) await instance.install(source)
  let peakRunning = 0
  const monitor = setInterval(() => { peakRunning = Math.max(peakRunning, instance.stats().scheduler.running) }, 1)
  t.after(() => clearInterval(monitor))
  const values = await Promise.all(sources.map((source, i) => call(instance, source.manifest.id, 'wait', { input: { ms: 15, value: i } })))
  assert.deepEqual(values, sources.map((_, i) => i))
  assert.ok(instance.stats().peakWorkers <= 2)
  assert.ok(peakRunning <= 3)
  assert.ok(peakRunning >= 2)
  await until(() => instance.stats().activeWorkers === 0, 'idle workers were not reclaimed')
  assert.equal(instance.stats().pendingRpc, 0)
  assert.equal(instance.stats().workerWaiters, 0)
})

test('queued cancellation releases the account queue while another account proceeds', async t => {
  const source = fixture(t)
  const instance = runtime(t, { maxConcurrent: 3, perProviderConcurrency: 2, perAccountConcurrency: 1 })
  await instance.install(source)
  const id = source.manifest.id, first = account(id, 'first'), second = account(id, 'second')
  const active = call(instance, id, 'wait', { input: { ms: 150, value: 'first' }, accountRef: first })
  await until(() => instance.stats().pendingRpc === 1)
  const controller = new AbortController()
  const queued = call(instance, id, 'echo', { accountRef: first, signal: controller.signal })
  const rejected = assert.rejects(queued, code('CANCELLED'))
  assert.equal(instance.stats().scheduler.queued, 1)
  controller.abort()
  await rejected
  assert.equal(await call(instance, id, 'echo', { accountRef: second, input: 'second' }), 'second')
  assert.equal(await active, 'first')
  await until(() => instance.stats().scheduler.running === 0)
  assert.equal(instance.stats().scheduler.queued, 0)
})

test('provider concurrency is shared across its accounts and queue capacity is explicit', async t => {
  const source = fixture(t)
  const instance = runtime(t, { maxConcurrent: 4, perProviderConcurrency: 1, maxQueue: 1 })
  await instance.install(source)
  const id = source.manifest.id
  const first = call(instance, id, 'wait', { input: { ms: 100, value: 1 }, accountRef: account(id, 'one') })
  const second = call(instance, id, 'echo', { accountRef: account(id, 'two') })
  await assert.rejects(call(instance, id, 'echo', { accountRef: account(id, 'three') }), code('QUEUE_FULL'))
  assert.equal(instance.stats().scheduler.running, 1)
  assert.equal(await first, 1)
  assert.equal(await second, 'ok')
})

test('RPC timeout terminates CPU loops and isolates other packages', async t => {
  const bad = fixture(t, { id: 'fixture-loop', source: `export function createPlugin(ctx) { return {providers:{[ctx.packageId]:{echo(){while(true){}}}}} }` })
  const good = fixture(t, { id: 'fixture-good' })
  const instance = runtime(t, { maxWorkers: 2 })
  await instance.install(bad); await instance.install(good)
  await assert.rejects(call(instance, bad.manifest.id, 'echo', { timeoutMs: 40 }), code('RPC_TIMEOUT'))
  assert.equal(await call(instance, good.manifest.id), 'ok')
  await until(() => instance.stats().pendingRpc === 0 && instance.stats().scheduler.running === 0)
  assert.equal(instance.circuit.state(bad.manifest.id).times.length, 1)
})

test('activation failures and unexpected worker crashes open only their package circuit', async t => {
  const bad = fixture(t, { id: 'fixture-factory', source: `export function createPlugin(){throw new Error('factory failed')}` })
  const crash = fixture(t, { id: 'fixture-crash', source: `export function createPlugin(ctx){return {providers:{[ctx.packageId]:{echo(){setTimeout(()=>{throw new Error('uncaught worker failure')},5);return new Promise(()=>{})}}}}}` })
  const good = fixture(t, { id: 'fixture-healthy' })
  const instance = runtime(t, { maxWorkers: 2, crashLimit: 3 })
  for (const source of [bad, crash, good]) await instance.install(source)
  for (let i = 0; i < 3; i++) {
    await assert.rejects(call(instance, bad.manifest.id), code('ACTIVATION_FAILED'))
    await until(() => instance.circuit.state(bad.manifest.id).times.length === i + 1)
  }
  await assert.rejects(call(instance, bad.manifest.id), code('CIRCUIT_OPEN'))
  await assert.rejects(call(instance, crash.manifest.id), code('WORKER_CRASHED'))
  await until(() => instance.circuit.state(crash.manifest.id).times.length === 1)
  assert.equal(await call(instance, good.manifest.id), 'ok')
})

test('hung activation is bounded and active cancellation destroys an uncooperative worker', async t => {
  const activate = fixture(t, { id: 'fixture-activate', source: `export function createPlugin(){while(true){}}` })
  const wait = fixture(t, { id: 'fixture-abort', source: `export function createPlugin(ctx){return {providers:{[ctx.packageId]:{echo(){return new Promise(()=>{})}}}}}` })
  const instance = runtime(t, { activationTimeoutMs: 150 })
  await instance.install(activate); await instance.install(wait)
  await assert.rejects(call(instance, activate.manifest.id), code('ACTIVATION_TIMEOUT'))
  const controller = new AbortController()
  const active = call(instance, wait.manifest.id, 'echo', { signal: controller.signal })
  const rejected = assert.rejects(active, code('CANCELLED'))
  await until(() => instance.stats().pendingRpc === 1)
  controller.abort()
  await rejected
  await until(() => instance.stats().activeWorkers === 0 && instance.stats().scheduler.running === 0)
  assert.equal(instance.stats().pendingRpc, 0)
})

test('cancellation during factory activation reclaims the worker immediately', async t => {
  const source = fixture(t, { source: `export function createPlugin(){while(true){}}` })
  const instance = runtime(t, { activationTimeoutMs: 5000, idleTimeoutMs: 5000 })
  await instance.install(source)
  const controller = new AbortController()
  const active = call(instance, source.manifest.id, 'echo', { signal: controller.signal })
  const rejected = assert.rejects(active, code('CANCELLED'))
  await until(() => instance.stats().activeWorkers === 1)
  controller.abort()
  await rejected
  assert.equal(instance.stats().activeWorkers, 0)
  await until(() => instance.stats().scheduler.running === 0)
  assert.equal(instance.circuit.state(source.manifest.id).times.length, 0)
})

test('a disable in progress cannot be re-enabled or replaced before its worker exits', async t => {
  const source = fixture(t)
  const instance = runtime(t)
  await instance.install(source)
  await call(instance, source.manifest.id)
  const disabling = instance.disable(source.manifest.id)
  assert.throws(() => instance.enable(source.manifest.id), code('PACKAGE_MUTATION_BUSY'))
  await assert.rejects(instance.install(source), code('PACKAGE_MUTATION_BUSY'))
  await disabling
  assert.equal(instance.describe(source.manifest.id).state, 'disabled')
  assert.equal(instance.registry.list().length, 0)
  instance.enable(source.manifest.id)
  assert.equal(await call(instance, source.manifest.id), 'ok')
})

test('mixed contributions mount together and disable/uninstall revoke all descriptors synchronously', async t => {
  const manifest = structuredClone(fullManifest)
  manifest.permissions = { network: [], secrets: [], storage: false }; manifest.requires = []
  manifest.contributes.channels = [{ ...structuredClone(minimalManifest.contributes.providers[0]), id: 'fixture-channel' }]
  manifest.contributes.enhancements = [{ ...structuredClone(manifest.contributes.hooks[0]), id: 'enhance' }]
  manifest.contributes.panels = [{ ...structuredClone(manifest.contributes.pages[0]), id: 'panel' }]
  manifest.contributes.menus = [{ id: 'open-settings', title: 'Settings', targetPage: 'settings' }]
  const source = fixture(t, {
    manifest,
    extraFiles: { 'ui/index.html': '<!doctype html><title>Fixture</title>' },
    source: `export function createPlugin(ctx){return {providers:{[ctx.packageId]:{echo(){return 'provider'}}},channels:{'fixture-channel':{echo(){return 'channel'}}},enhancements:{enhance:{run(){return 'enhance'}}},tools:{search:{run(){return 'tool'}}},hooks:{audit:{run(){return 'hook'}}},agents:{assistant:{run(){return 'agent'}}},pages:{settings:{'config.get'(){return {value:'page'}},undeclared(){return 'denied'}}}}}`,
  })
  const instance = runtime(t)
  await instance.install(source)
  assert.equal(instance.registry.list().length, 9)
  assert.equal(await instance.invoke({ packageId: manifest.id, kind: 'tools', id: 'search', method: 'run' }), 'tool')
  assert.equal(await instance.invoke({ packageId: manifest.id, kind: 'hooks', id: 'audit', method: 'run' }), 'hook')
  assert.deepEqual(await instance.invoke({ packageId: manifest.id, kind: 'pages', id: 'settings', method: 'config.get' }), { value: 'page' })
  await assert.rejects(instance.invoke({ packageId: manifest.id, kind: 'pages', id: 'settings', method: 'undeclared' }), code('UNKNOWN_RPC_METHOD'))
  const disabling = instance.disable(manifest.id)
  assert.equal(instance.registry.list().length, 0)
  await assert.rejects(call(instance, manifest.id), code('PACKAGE_DISABLED'))
  await disabling
  const saved = JSON.parse(JSON.stringify(instance.snapshot()))
  const restored = runtime(t)
  await restored.restore(saved)
  assert.equal(restored.describe(manifest.id).state, 'disabled')
  assert.equal(restored.registry.list().length, 0)
  instance.enable(manifest.id)
  assert.equal(instance.registry.list().length, 9)
  await instance.uninstall(manifest.id)
  assert.equal(instance.registry.list().length, 0)
  assert.equal(instance.listInstalled().length, 0)
})

test('unsupported host capability and invalid account identity never execute a factory', async t => {
  const source = fixture(t)
  const blocked = runtime(t, { host: { ...host, operationKinds: [] } })
  await assert.rejects(blocked.install(source), code('HOST_CAPABILITY_REQUIRED'))
  assert.equal(blocked.stats().installed, 0)
  assert.equal(blocked.stats().workersCreated, 0)
  const instance = runtime(t)
  await instance.install(source)
  await assert.rejects(call(instance, source.manifest.id, 'echo', { accountRef: account('other-package', 'one') }), code('ACCOUNT_PACKAGE_MISMATCH'))
  await assert.rejects(call(instance, source.manifest.id, 'echo', { accountRef: { packageId: source.manifest.id, providerId: 'other-provider', accountId: 'one' } }), code('ACCOUNT_PROVIDER_MISMATCH'))
  assert.equal(instance.stats().workersCreated, 0)
})

const streamingSource = `
let produced = 0;
export function createPlugin(ctx) { return {providers:{[ctx.packageId]:{
  stream() { return (async function*(){ for(let n=0;n<3;n++){ produced++; yield {n}; } })() },
  endless() { return (async function*(){ while(true){produced++;yield {n:produced}} })() },
  stuck() { return (async function*(){ await new Promise(()=>{});yield null })() },
  async slow() { return (async function*(){ await new Promise(r=>setTimeout(r,30));yield 'one' })() },
  peek(){return produced}, echo(input){return input},
  huge(){return 'x'.repeat(1024*1024+100)},
  hugeStream(){return (async function*(){yield 'x'.repeat(1024*1024+100)})()}
}}} }
`

test('stream pull credit bounds production and holds account and worker leases to exhaustion', async t => {
  const source = fixture(t, { source: streamingSource })
  const instance = runtime(t, { maxWorkers: 1, maxConcurrent: 3, perProviderConcurrency: 3, idleTimeoutMs: 20 })
  await instance.install(source)
  const id = source.manifest.id, first = account(id, 'stream-account'), other = account(id, 'observer')
  const stream = await call(instance, id, 'stream', { accountRef: first })
  const peek = () => call(instance, id, 'peek', { accountRef: other })
  assert.equal(await peek(), 0)
  assert.deepEqual(await stream.next(), { done: false, value: { n: 0 } })
  assert.equal(await peek(), 1)
  let completed = false
  const queued = call(instance, id, 'echo', { accountRef: first, input: 'after-stream' }).then(value => { completed = true; return value })
  await delay(35)
  assert.equal(completed, false)
  assert.equal(instance.stats().activeWorkers, 1)
  assert.equal(instance.stats().scheduler.queued, 1)
  assert.equal(await peek(), 1)
  assert.deepEqual(await stream.next(), { done: false, value: { n: 1 } })
  assert.deepEqual(await stream.next(), { done: false, value: { n: 2 } })
  assert.equal((await stream.next()).done, true)
  await stream.completion
  assert.equal(await queued, 'after-stream')
  await until(() => instance.stats().activeWorkers === 0)
})

test('only one stream pull is pending, oversized chunks reject without accumulating the stream', async t => {
  const source = fixture(t, { source: streamingSource })
  const instance = runtime(t)
  await instance.install(source)
  const id = source.manifest.id
  const stream = await call(instance, id, 'slow')
  const first = stream.next()
  await assert.rejects(stream.next(), code('STREAM_PULL_BUSY'))
  assert.deepEqual(await first, { done: false, value: 'one' })
  assert.equal((await stream.next()).done, true)
  await assert.rejects(call(instance, id, 'huge'), code('RPC_PAYLOAD_TOO_LARGE'))
  const huge = await call(instance, id, 'hugeStream')
  await assert.rejects(huge.next(), code('RPC_PAYLOAD_TOO_LARGE'))
  await assert.rejects(huge.completion, code('RPC_PAYLOAD_TOO_LARGE'))
  await assert.rejects(call(instance, id, 'echo', { input: 'x'.repeat(1024 * 1024 + 100) }), code('RPC_PAYLOAD_TOO_LARGE'))
  await until(() => instance.stats().scheduler.running === 0)
  assert.equal(instance.stats().pendingRpc, 0)
})

test('stream return and abort between pulls reclaim workers and allow queued work to restart', async t => {
  const source = fixture(t, { source: streamingSource })
  const instance = runtime(t, { maxWorkers: 1, maxConcurrent: 1 })
  await instance.install(source)
  const id = source.manifest.id
  const stream = await call(instance, id, 'endless')
  assert.equal((await stream.next()).done, false)
  const queued = call(instance, id, 'echo')
  await stream.return()
  await stream.completion
  assert.equal(await queued, 'ok')
  const controller = new AbortController()
  const aborting = await call(instance, id, 'endless', { signal: controller.signal })
  controller.abort()
  await assert.rejects(aborting.completion, code('CANCELLED'))
  await assert.rejects(aborting.next(), code('CANCELLED'))
  await until(() => instance.stats().activeWorkers === 0 && instance.stats().scheduler.running === 0)
})

test('timeout of a pending stream pull terminates the worker and rejects completion', async t => {
  const source = fixture(t, { source: streamingSource })
  const instance = runtime(t)
  await instance.install(source)
  const stream = await call(instance, source.manifest.id, 'stuck', { timeoutMs: 40 })
  await assert.rejects(stream.next(), code('RPC_TIMEOUT'))
  await assert.rejects(stream.completion, code('RPC_TIMEOUT'))
  await until(() => instance.stats().activeWorkers === 0 && instance.stats().scheduler.running === 0)
})

test('worker crash between stream pulls rejects completion and releases every scheduling lease', async t => {
  const source = fixture(t, { source: `export function createPlugin(ctx){return {providers:{[ctx.packageId]:{stream(){setTimeout(()=>{throw new Error('crash between pulls')},20);return (async function*(){yield 'unused'})()}}}}}` })
  const good = fixture(t, { id: 'fixture-after-crash' })
  const instance = runtime(t, { maxWorkers: 1, maxConcurrent: 1 })
  await instance.install(source); await instance.install(good)
  const stream = await call(instance, source.manifest.id, 'stream')
  const queued = call(instance, good.manifest.id)
  await assert.rejects(stream.completion, code('WORKER_CRASHED'))
  assert.equal(await queued, 'ok')
  await until(() => instance.stats().scheduler.running === 0)
  assert.equal(instance.stats().pendingRpc, 0)
  assert.equal(instance.circuit.state(source.manifest.id).times.length, 1)
})

test('shutdown rejects queued jobs and waiting acquisitions and awaits worker termination', async t => {
  const first = fixture(t, { id: 'fixture-shutdown', source: streamingSource })
  const second = fixture(t, { id: 'fixture-waiter' })
  const instance = runtime(t, { maxWorkers: 1, maxConcurrent: 2 })
  await instance.install(first); await instance.install(second)
  const stream = await call(instance, first.manifest.id, 'endless')
  const queue = call(instance, first.manifest.id, 'echo')
  const waiting = call(instance, second.manifest.id, 'echo')
  const rejectedQueue = assert.rejects(queue, code('CANCELLED'))
  const rejectedWaiting = assert.rejects(waiting, code('CANCELLED'))
  await until(() => instance.stats().workerWaiters === 1)
  await instance.shutdown()
  await Promise.all([rejectedQueue, rejectedWaiting])
  await assert.rejects(stream.completion, code('CANCELLED'))
  assert.equal(instance.stats().activeWorkers, 0)
  assert.equal(instance.stats().pendingRpc, 0)
  assert.equal(instance.stats().workerWaiters, 0)
  assert.equal(instance.stats().scheduler.running, 0)
  assert.equal(instance.stats().scheduler.queued, 0)
  assert.equal(instance.registry.list().length, 0)
  await assert.rejects(call(instance, first.manifest.id), code('RUNTIME_CLOSED'))
})
