import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { BUILTIN_CATALOG, createCatalogService, verifySignedCatalog, validateModelEntry, calculateFit } from './index.mjs'
import { GiB } from '../hardware/index.mjs'

const keys = generateKeyPairSync('ed25519')
const trust = [{ id: 'fixture', spki: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64') }]
const signed = doc => { const bytes = Buffer.from(JSON.stringify(doc)); return { bytes, signature: sign(null, bytes, keys.privateKey).toString('base64') } }
test('catalog goldens preserve whole sharded model, pinned engine and licenses', () => {
  assert.equal(BUILTIN_CATALOG.models.length, 21)
  assert.equal(BUILTIN_CATALOG.engines.length, 27)
  const qwen4 = BUILTIN_CATALOG.models.find(row => row.id === 'qwen4-moe-q4')
  assert.equal(qwen4.files.reduce((sum, row) => sum + row.size, 0), 32897838496)
  assert.equal(qwen4.files.length, 3)
  assert.equal(qwen4.params, 35e9)
  const cpu = BUILTIN_CATALOG.engines.find(row => row.id === 'llama-cpp-win-cpu-x64')
  assert.equal(cpu.files[0].sha256, '1c61e1b217253870cd32b1f8b066c8d9873776b30a3f26720f33468361dd78f8')
  assert.ok([...BUILTIN_CATALOG.models, ...BUILTIN_CATALOG.engines].every(row => row.experimental && row.license.noticesUrl))
  assert.equal(BUILTIN_CATALOG.models.find(row => row.id === 'qwen3-embedding-q8').license.commercialOk, null)
})
test('schema rejects traversal, unsafe URLs and permission guessed from code license', () => {
  const model = structuredClone(BUILTIN_CATALOG.models[0])
  for (const name of ['../x', 'C:x', 'nul.gguf', 'thing.', 'a/b', 'x\\y']) {
    const changed = structuredClone(model); changed.files[0].name = name
    assert.throws(() => validateModelEntry(changed))
  }
  model.license.weights = 'unknown'; model.license.commercialOk = true
  assert.throws(() => validateModelEntry(model))
})
test('signature is over exact UTF8 bytes and antirollback is transactional', async () => {
  const catalog = await createCatalogService({ trustKeys: trust, clock: () => Date.parse('2026-12-20') })
  const next = { ...BUILTIN_CATALOG, generatedAt: '2026-12-13T00:00:00.000Z' }
  const input = signed(next)
  verifySignedCatalog(input.bytes, input.signature, trust)
  assert.throws(() => verifySignedCatalog(Buffer.concat([input.bytes, Buffer.from('\n')]), input.signature, trust))
  await catalog.refresh(input)
  await assert.rejects(catalog.refresh(signed({ ...next, generatedAt: '2026-12-12T01:00:00.000Z' })))
  await assert.rejects(catalog.refresh(signed({ ...next, models: [] })))
  assert.equal(catalog.list({ kind: 'model' }).length, 21)
  await catalog.close()
})
test('refresh never runs without explicit invocation and transport; registrations are unique', async () => {
  let calls = 0
  const catalog = await createCatalogService({ network: { fetch() { calls++; throw new Error() } } })
  catalog.snapshot(); assert.equal(calls, 0)
  await assert.rejects(catalog.refresh(), { code: 'LH_NOT_READY' })
  const row = structuredClone(BUILTIN_CATALOG.models[0]); row.id = 'module-voice-fixture'
  const unregister = catalog.register(row)
  assert.ok(catalog.get(row.id)); assert.throws(() => catalog.register(row)); unregister()
  assert.equal(catalog.get(row.id), null)
})
test('engine resolver fails closed until signed catalog or verified release admission', async () => {
  const catalog = await createCatalogService({ trustKeys: trust, clock: () => Date.parse('2026-12-20') })
  const request = { engineId: 'llama.cpp', version: 'b12977', os: 'win32', arch: 'x64', backend: 'cpu' }
  assert.equal(catalog.resolveEngine(request).trusted, false)
  await catalog.refresh(signed({ ...BUILTIN_CATALOG, generatedAt: '2026-12-13T00:00:00.000Z' }))
  const resolved = catalog.resolveEngine(request)
  assert.equal(resolved.trusted, true)
  assert.equal(resolved.entryId, 'llama-cpp-win-cpu-x64')
  assert.equal(resolved.file.url.length, 1)
  assert.equal(catalog.resolveEngine({ ...request, version: 'latest' }).trusted, false)
})
test('fit budgets disk and shared host RAM once; MoE artifacts do not shrink to active count', () => {
  const hardware = { ram: { physicalBytes: 64 * GiB, availableBytes: 56 * GiB }, devices: [{ unified: true, dedicatedBytes: null }], modelVolume: { availableBytes: 100 * GiB } }
  const model = BUILTIN_CATALOG.models.find(row => row.id === 'qwen4-moe-q4')
  const fit = calculateFit(model, hardware)
  assert.equal(fit.tier, 'unified'); assert.equal(fit.estimated.vram, 0); assert.equal(fit.estimated.disk, 32897838496)
  assert.ok(fit.estimated.ram > 32897838496)
  assert.equal(calculateFit(model, hardware, { diskBytes: 20 * GiB }).fits, false)
  assert.equal(calculateFit(model, { ...hardware, ram: { ...hardware.ram, availableBytes: null } }).fits, false)
})
