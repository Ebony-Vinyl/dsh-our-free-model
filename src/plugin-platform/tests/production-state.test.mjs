import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createProductionNativeCandidate } from '../production.mjs'

function fixture(context) {
  const temporaryRoot = fs.realpathSync(os.tmpdir())
  const root = fs.mkdtempSync(path.join(temporaryRoot, 'ofm-production-state-'))
  const candidates = []
  context.after(async () => {
    for (const candidate of candidates.reverse()) await candidate.close()
    const relative = path.relative(temporaryRoot, fs.realpathSync(root))
    assert.ok(relative.startsWith('ofm-production-state-') && !relative.includes(path.sep))
    fs.rmSync(root, { recursive: true, force: true })
  })
  const extensionsRoot = path.join(root, 'extensions')
  const sourceDirectory = path.join(extensionsRoot, 'packages', 'tools-calc')
  const libraryDirectory = path.join(extensionsRoot, 'scripts', 'artifact-lib')
  fs.mkdirSync(sourceDirectory, { recursive: true })
  fs.mkdirSync(libraryDirectory, { recursive: true })
  const builder = new URL('../artifacts/consumer/scripts/artifact-lib/index.mjs', import.meta.url).href
  fs.writeFileSync(path.join(libraryDirectory, 'index.mjs'), `export { buildPackage, verifyArtifact } from ${JSON.stringify(builder)}\n`)
  const files = ['main.mjs', 'host.mjs', 'ofm-plugin.json', 'ofm-build.json', 'LICENSE']
  const manifest = {
    schemaVersion: 3, providerApi: 3, id: 'tools-calc', version: '1.0.0',
    name: 'Synthetic state fixture', description: 'Offline state port fixture.', author: 'OFM', license: 'MIT',
    main: 'main.mjs', files: ['main.mjs', 'host.mjs'],
    permissions: { network: [], secrets: [], storage: false },
    contributes: { tools: [{ id: 'state', name: 'State fixture', description: 'Synthetic state fixture.',
      inputSchema: {}, permissions: [], accountRequired: false, idempotent: true }] },
  }
  fs.writeFileSync(path.join(sourceDirectory, 'ofm-plugin.json'), JSON.stringify(manifest))
  fs.writeFileSync(path.join(sourceDirectory, 'ofm-build.json'), JSON.stringify({ schemaVersion: 1, files, licenseFiles: ['LICENSE'], noticeFiles: [] }))
  fs.writeFileSync(path.join(sourceDirectory, 'LICENSE'), 'MIT synthetic fixture only\n')
  fs.writeFileSync(path.join(sourceDirectory, 'main.mjs'), 'export function createPlugin() { return {} }\n')
  fs.writeFileSync(path.join(sourceDirectory, 'host.mjs'), 'export function createCalcHostServices({ state }) { return { services: { state } } }\n')
  return {
    file: path.join(root, 'native-state.json'),
    async open() {
      const candidate = await createProductionNativeCandidate({ extensionsRoot, dataDir: path.join(root, 'native'), packageIds: ['tools-calc'], logger: {} })
      candidates.push(candidate)
      return candidate.trustedPackages[0].services.state
    },
  }
}

test('a missing production state file starts with empty state', async context => {
  const fixtureState = fixture(context), state = await fixtureState.open()
  assert.deepEqual(await state.read('usage'), { revision: 0, value: null })
  assert.equal(fs.existsSync(fixtureState.file), false)
})

test('successful CAS persists version 1 and survives reopening with detached values', async context => {
  const fixtureState = fixture(context), state = await fixtureState.open(), value = { items: ['first'] }
  const first = await state.compareAndSwap('usage', 0, value)
  value.items.push('caller mutation')
  first.value.items.push('result mutation')
  assert.deepEqual(await state.read('usage'), { revision: 1, value: { items: ['first'] } })
  const read = await state.read('usage'); read.value.items.push('read mutation')
  const next = await state.compareAndSwap('usage', 1, { items: ['second'] })
  assert.deepEqual(next, { revision: 2, value: { items: ['second'] } })
  assert.deepEqual(JSON.parse(fs.readFileSync(fixtureState.file, 'utf8')), { version: 1, values: { usage: next } })
  assert.deepEqual(await (await fixtureState.open()).read('usage'), next)
  assert.equal(fs.existsSync(`${fixtureState.file}.tmp`), false)
})

test('bad JSON is rejected without overwriting the existing state file', async context => {
  const fixtureState = fixture(context), original = '{broken synthetic JSON'
  fs.writeFileSync(fixtureState.file, original)
  await assert.rejects(fixtureState.open(), { code: 'HOST_STATE_CORRUPT' })
  assert.equal(fs.readFileSync(fixtureState.file, 'utf8'), original)
  assert.equal(fs.existsSync(`${fixtureState.file}.tmp`), false)
})

test('invalid persisted document and row shapes are rejected without overwriting', async context => {
  const fixtureState = fixture(context)
  for (const document of [null, [], {}, { version: 2, values: {} }, { version: 1 },
    { version: 1, values: null }, { version: 1, values: [] }, { version: 1, values: 'invalid' },
    ...[null, [], {}, { revision: 0, value: null }, { revision: -1, value: null },
      { revision: 1.5, value: null }, { revision: '1', value: null }, { revision: 1 }]
      .map(row => ({ version: 1, values: { usage: row } }))]) {
    const original = JSON.stringify(document)
    fs.writeFileSync(fixtureState.file, original)
    await assert.rejects(fixtureState.open(), { code: 'HOST_STATE_CORRUPT' }, original)
    assert.equal(fs.readFileSync(fixtureState.file, 'utf8'), original)
  }
})

test('a non-ENOENT read failure preserves the cause and an already open state', async context => {
  const fixtureState = fixture(context), state = await fixtureState.open()
  const first = await state.compareAndSwap('usage', 0, { count: 1 })
  const original = fs.readFileSync(fixtureState.file, 'utf8'), originalRead = fs.readFileSync
  const denied = Object.assign(new Error('synthetic state read denied'), { code: 'EACCES' })
  const mockedRead = context.mock.method(fs, 'readFileSync', function (file, ...args) {
    if (file === fixtureState.file) throw denied
    return originalRead.call(this, file, ...args)
  })
  try {
    await assert.rejects(fixtureState.open(), error => error.code === 'HOST_STATE_CORRUPT' && error.cause === denied)
  } finally { mockedRead.mock.restore() }
  assert.deepEqual(await state.read('usage'), first)
  assert.equal(fs.readFileSync(fixtureState.file, 'utf8'), original)
  assert.equal(fs.existsSync(`${fixtureState.file}.tmp`), false)
})

test('failed writes leave both existing and absent rows unchanged in memory and on disk', async context => {
  const fixtureState = fixture(context), state = await fixtureState.open()
  const first = await state.compareAndSwap('usage', 0, { count: 1 })
  const original = fs.readFileSync(fixtureState.file, 'utf8'), stage = `${fixtureState.file}.tmp`
  fs.mkdirSync(stage)
  await assert.rejects(state.compareAndSwap('usage', 1, { count: 2 }))
  await assert.rejects(state.compareAndSwap('settings', 0, { enabled: true }))
  assert.deepEqual(await state.read('usage'), first)
  assert.deepEqual(await state.read('settings'), { revision: 0, value: null })
  assert.equal(fs.readFileSync(fixtureState.file, 'utf8'), original)
  assert.ok(fs.statSync(stage).isDirectory())
  fs.rmdirSync(stage)
  assert.deepEqual(await state.compareAndSwap('usage', 1, { count: 3 }), { revision: 2, value: { count: 3 } })
  const restarted = await fixtureState.open()
  assert.deepEqual(await restarted.read('usage'), { revision: 2, value: { count: 3 } })
  assert.deepEqual(await restarted.read('settings'), { revision: 0, value: null })
})

test('a rename failure cleans its temporary file without advancing memory', async context => {
  const fixtureState = fixture(context), state = await fixtureState.open()
  const first = await state.compareAndSwap('usage', 0, { count: 1 })
  const original = fs.readFileSync(fixtureState.file, 'utf8'), originalRename = fs.renameSync
  const failure = Object.assign(new Error('synthetic rename denied'), { code: 'EACCES' })
  const mockedRename = context.mock.method(fs, 'renameSync', function (source, target) {
    if (target === fixtureState.file) throw failure
    return originalRename.call(this, source, target)
  })
  try { await assert.rejects(state.compareAndSwap('usage', 1, { count: 2 }), error => error === failure) }
  finally { mockedRename.mock.restore() }
  assert.deepEqual(await state.read('usage'), first)
  assert.equal(fs.readFileSync(fixtureState.file, 'utf8'), original)
  assert.equal(fs.existsSync(`${fixtureState.file}.tmp`), false)
})

test('revision conflicts do not attempt persistence and keys keep independent revisions', async context => {
  const fixtureState = fixture(context), state = await fixtureState.open()
  const usage = await state.compareAndSwap('usage', 0, { count: 1 })
  const settings = await state.compareAndSwap('settings', 0, { enabled: true })
  const original = fs.readFileSync(fixtureState.file, 'utf8'), stage = `${fixtureState.file}.tmp`
  fs.mkdirSync(stage)
  await assert.rejects(state.compareAndSwap('usage', 0, { count: 9 }), { code: 'HOST_STATE_REVISION_CONFLICT' })
  await assert.rejects(state.compareAndSwap('missing', 1, null), { code: 'HOST_STATE_REVISION_CONFLICT' })
  assert.equal(fs.readFileSync(fixtureState.file, 'utf8'), original)
  assert.ok(fs.statSync(stage).isDirectory())
  fs.rmdirSync(stage)
  assert.deepEqual(await state.read('usage'), usage)
  assert.deepEqual(await state.read('settings'), settings)
  await state.compareAndSwap('usage', 1, { count: 2 })
  assert.deepEqual(await state.read('settings'), settings)
  const restarted = await fixtureState.open()
  assert.deepEqual(await restarted.read('usage'), { revision: 2, value: { count: 2 } })
  assert.deepEqual(await restarted.read('settings'), settings)
})

test('same-instance concurrent CAS has one winner and action leases release after failure', async context => {
  const fixtureState = fixture(context), state = await fixtureState.open()
  const results = await Promise.allSettled([
    state.compareAndSwap('usage', 0, { count: 1 }), state.compareAndSwap('usage', 0, { count: 2 }),
  ])
  assert.equal(results.filter(row => row.status === 'fulfilled').length, 1)
  assert.equal(results.find(row => row.status === 'rejected').reason.code, 'HOST_STATE_REVISION_CONFLICT')
  assert.deepEqual(await state.read('usage'), results.find(row => row.status === 'fulfilled').value)
  const entered = Promise.withResolvers(), release = Promise.withResolvers(), order = []
  const failed = state.withActionLease('usage', async () => { order.push('first'); entered.resolve(); await release.promise; throw new Error('synthetic action failure') })
  const rejected = assert.rejects(failed, /synthetic action failure/)
  await entered.promise
  const following = state.withActionLease('usage', async () => { order.push('following'); return 'done' })
  assert.equal(await state.withActionLease('settings', async () => 'independent'), 'independent')
  assert.deepEqual(order, ['first'])
  release.resolve()
  await rejected
  assert.equal(await following, 'done')
  assert.deepEqual(order, ['first', 'following'])
})
