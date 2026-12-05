// governance: not-registered Worker lifecycle integration through the real extension entry; run explicitly with VM modules enabled.
// Mechanism fixtures through the module used by both actual OFM hosts.
// This does not assert real provider behavior or final installer acceptance.
import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createExtensionRuntime } from '../../extensions.js'
import { minimalManifest } from '../../../packages/plugin-sdk/src/vectors.mjs'

const host = {
  manifestVersions: [3], providerApis: [3], providerApiVersion: '3.0.0',
  contributionKinds: ['providers'], operationKinds: ['chat'], capabilities: [],
  runtimeDependencies: [], platform: `${process.platform}-${process.arch}`,
}
const hash = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-native-entry-'))
  const instances = []
  t.after(async () => {
    await Promise.all(instances.map(instance => instance.dispose()))
    const real = fs.realpathSync(root)
    assert.equal(path.dirname(real).toLowerCase(), fs.realpathSync(os.tmpdir()).toLowerCase())
    assert.match(path.basename(real), /^ofm-native-entry-/)
    fs.rmSync(real, { recursive: true, force: true })
  })
  return { root, open(options = {}) {
    const instance = createExtensionRuntime({ dataDir: path.join(root, 'data'), hostVersion: '2.9.1', logger: { warn() {} }, ...options })
    instances.push(instance)
    return instance
  } }
}
function fixture(root) {
  const bytes = Buffer.from('export function createPlugin() { return {providers:{"fixture-native":{echo(input){return input},async *stream(input){for(const value of input) yield value}}}} }\n')
  const directory = path.join(root, 'fixture-package')
  fs.mkdirSync(directory)
  fs.writeFileSync(path.join(directory, 'main.mjs'), bytes)
  const manifest = structuredClone(minimalManifest)
  manifest.id = 'fixture-native'
  manifest.permissions = { network: [], secrets: [], storage: false }
  manifest.contributes.providers[0].id = manifest.id
  return { root: directory, manifest, files: { 'main.mjs': hash(bytes) } }
}
const invoke = (instance, method, input) => instance.native.invoke({ packageId: 'fixture-native', kind: 'providers', id: 'fixture-native', method, input })

test('actual extension factory keeps API 3 opt-in and rejects an unbound snapshot', async t => {
  const space = workspace(t), legacy = space.open()
  assert.equal(legacy.native, null)
  await legacy.init()
  assert.deepEqual(legacy.listInstalled(), [])
  assert.throws(() => space.open({ nativeSnapshot: { packages: [] } }), /explicit host capabilities/)
})

test('actual extension entry mounts native bytes on demand, preserves streams and awaits disposal', async t => {
  const space = workspace(t), instance = space.open({ nativeHost: host }), source = fixture(space.root)
  await instance.init()
  await instance.native.install(source)
  assert.equal(instance.native.stats().activeWorkers, 0)
  assert.deepEqual(await invoke(instance, 'echo', { entrypoint: 'extensions.js' }), { entrypoint: 'extensions.js' })
  const stream = await invoke(instance, 'stream', ['one', 'two'])
  assert.equal(instance.native.stats().scheduler.running, 1)
  const chunks = []
  for await (const value of stream) chunks.push(value)
  await stream.completion
  assert.deepEqual(chunks, ['one', 'two'])
  await instance.dispose()
  assert.equal(instance.native.stats().activeWorkers, 0)
  await assert.rejects(invoke(instance, 'echo', null), { code: 'RUNTIME_CLOSED' })
})

test('actual extension initialization restores descriptors and rechecks bytes before executing', async t => {
  const space = workspace(t), first = space.open({ nativeHost: host }), source = fixture(space.root)
  await first.init()
  await first.native.install(source)
  const snapshot = JSON.parse(JSON.stringify(first.native.snapshot()))
  await first.dispose()
  const restored = space.open({ nativeHost: host, nativeSnapshot: snapshot })
  await restored.init()
  assert.equal(restored.native.stats().workersCreated, 0)
  assert.equal(await invoke(restored, 'echo', 'restored'), 'restored')
  await restored.dispose()
  fs.appendFileSync(path.join(source.root, 'main.mjs'), '// changed\n')
  const corrupted = space.open({ nativeHost: host, nativeSnapshot: snapshot })
  await assert.rejects(corrupted.init(), { code: 'PACKAGE_DIGEST_MISMATCH' })
  assert.equal(corrupted.native.stats().workersCreated, 0)
})

test('actual native entry rejects missing host capabilities before it starts any worker', async t => {
  const space = workspace(t), instance = space.open({ nativeHost: { ...host, providerApis: [] } })
  await instance.init()
  await assert.rejects(instance.native.install(fixture(space.root)), { code: 'HOST_CAPABILITY_REQUIRED' })
  assert.equal(instance.native.stats().workersCreated, 0)
})

test('actual native entry rejects non-JSON inputs before activating package code', async t => {
  const space = workspace(t), instance = space.open({ nativeHost: host })
  await instance.init()
  await instance.native.install(fixture(space.root))
  const cycle = {}; cycle.self = cycle
  for (const input of [new Date(), new Map(), 1n, () => {}, cycle]) {
    await assert.rejects(invoke(instance, 'echo', input), { code: 'CONTRACT_INVALID' })
    assert.equal(instance.native.stats().workersCreated, 0)
  }
  assert.equal(await instance.native.invoke({ packageId: 'fixture-native', kind: 'providers', id: 'fixture-native', method: 'echo' }), null)
})
