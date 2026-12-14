import test from 'node:test'
import assert from 'node:assert/strict'
import { generateKeyPairSync, sign } from 'node:crypto'
import { BUILTIN_CATALOG, createCatalogService, verifySignedCatalog, validateModelEntry, calculateFit } from './index.mjs'
import { GiB } from '../hardware/index.mjs'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createHash } from 'node:crypto'
import { createExecutableTrustVerifier } from './executable-trust.mjs'

const keys = generateKeyPairSync('ed25519')
const trust = [{ id: 'fixture', spki: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64') }]
const signed = doc => { const bytes = Buffer.from(JSON.stringify(doc)); return { bytes, signature: sign(null, bytes, keys.privateKey).toString('base64') } }
test('catalog goldens preserve whole sharded model, pinned engine and licenses', () => {
  assert.equal(BUILTIN_CATALOG.models.length, 22)
  assert.equal(BUILTIN_CATALOG.engines.length, 24)
  const qwen4 = BUILTIN_CATALOG.models.find(row => row.id === 'qwen4-moe-q4')
  assert.equal(qwen4.files.reduce((sum, row) => sum + row.size, 0), 32897838496)
  assert.equal(qwen4.files.length, 3)
  assert.equal(qwen4.params, 35e9)
  const cpu = BUILTIN_CATALOG.engines.find(row => row.id === 'llama-cpp-win-cpu-x64')
  assert.equal(cpu.files[0].sha256, '1c61e1b217253870cd32b1f8b066c8d9873776b30a3f26720f33468361dd78f8')
  assert.ok([...BUILTIN_CATALOG.models, ...BUILTIN_CATALOG.engines].every(row => row.experimental && row.license.noticesUrl))
  assert.equal(BUILTIN_CATALOG.models.find(row => row.id === 'qwen3-embedding-q8').license.commercialOk, null)
  assert.equal(BUILTIN_CATALOG.models.filter(row => row.license.commercialOk === true).length, 16)
  assert.equal(qwen4.license.weightsLicenseUrl, 'https://hf-mirror.com/Qwen/Qwen4-35B-A3B/raw/c93e56b88723044caa5fb44d752795e41f7a0cc8/LICENSE')
})
test('schema rejects traversal, unsafe URLs and permission guessed from code license', () => {
  const model = structuredClone(BUILTIN_CATALOG.models[0])
  for (const name of ['../x', 'C:x', 'nul.gguf', 'thing.', 'a/b', 'x\\y']) {
    const changed = structuredClone(model); changed.files[0].name = name
    assert.throws(() => validateModelEntry(changed))
  }
  const tiny = BUILTIN_CATALOG.models.find(row => row.id === 'smollm2-135m-instruct-q4-k-m')
  const file = validateModelEntry(tiny).files[0]
  for (const host of ['us.aws.cdn.hf.co', 'cas-bridge.xethub.hf.co', 'cdn-lfs.hf.co']) assert.ok(file.redirectHosts.includes(host))
  for (const host of ['unexpected.invalid', 'unlisted.hf.co', 'us.aws.cdn.hf.co.unexpected.invalid', '*.hf.co']) {
    const changed = structuredClone(tiny); changed.files[0].redirectHosts.push(host)
    assert.throws(() => validateModelEntry(changed), { code: 'LH_INVALID_INPUT' })
  }
  model.license.weights = 'unknown'; model.license.commercialOk = true
  assert.throws(() => validateModelEntry(model))
  model.license.weights = 'CC-BY-NC-4.0'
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
  assert.equal(catalog.list({ kind: 'model' }).length, 22)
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
test('modified builtin engine row fails closed until signed catalog admission', async () => {
  const builtin = structuredClone(BUILTIN_CATALOG)
  builtin.engines.find(row => row.id === 'llama-cpp-win-cpu-x64').reviewed = false
  const catalog = await createCatalogService({ builtin, trustKeys: trust, clock: () => Date.parse('2026-12-20') })
  const request = { engineId: 'llama.cpp', version: 'b12977', os: 'win32', arch: 'x64', backend: 'cpu' }
  assert.equal((await catalog.resolveEngine(request)).trusted, false)
  const next = structuredClone(BUILTIN_CATALOG)
  next.generatedAt = '2026-12-13T00:00:00.000Z'
  next.engines.find(row => row.id === 'llama-cpp-win-cpu-x64').executables = [{ path: 'llama-server.exe', size: 42, sha256: '0'.repeat(64), reviewed: true }]
  await catalog.refresh(signed(next))
  const resolved = await catalog.resolveEngine(request)
  assert.equal(resolved.trusted, true)
  assert.equal(resolved.entryId, 'llama-cpp-win-cpu-x64')
  assert.equal(resolved.version, 'b12977')
  assert.equal(resolved.executables[0].reviewed, true)
  assert.equal(resolved.file.url.length, 1)
  assert.equal((await catalog.resolveEngine({ ...request, version: 'latest' })).trusted, false)
  assert.equal((await catalog.resolveModel({ modelId: 'qwen35-2-q4', engineId: 'llama.cpp' })).trusted, true)
  assert.equal((await catalog.resolveModel({ modelId: 'qwen35-2-q4', engineId: 'comfyui' })).trusted, false)
  assert.equal((await catalog.listModels({ kind: 'embedding' })).length, 1)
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
test('executable trust requires a reviewed signed hash and exact installation path', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-b1-exetrust-'))
  t.after(async () => { assert.ok(path.basename(root).startsWith('ofm-b1-exetrust-')); await fs.rm(root, { recursive: true, force: true }) })
  const engine = structuredClone(BUILTIN_CATALOG.engines.find(row => row.id === 'llama-cpp-win-cpu-x64'))
  const bytes = Buffer.from('fixture executable bytes; never executed'), sha256 = createHash('sha256').update(bytes).digest('hex')
  engine.executables = [{ path: 'bin/llama-server.exe', sha256, size: bytes.length, reviewed: false }]
  const executable = path.join(root, 'engines', engine.id, 'versions', engine.release, 'bin', 'llama-server.exe')
  await fs.mkdir(path.dirname(executable), { recursive: true }); await fs.writeFile(executable, bytes, { mode: 0o700 })
  const verify = createExecutableTrustVerifier({ dataDir: root, catalog: { list: () => [engine], isTrusted: () => true } })
  assert.equal(await verify({ path: executable, sha256, size: bytes.length }), false)
  engine.executables[0].reviewed = true
  assert.equal(await verify({ path: executable, sha256, size: bytes.length }), true)
  await fs.writeFile(executable, Buffer.alloc(bytes.length, 120))
  assert.equal(await verify({ path: executable, sha256, size: bytes.length }), false)
})
test('installed model resolver requires every admitted digest and explicit binding', async () => {
  const catalog = await createCatalogService({ builtinTrusted: true })
  const model = await catalog.getModel('qwen35-2-q4'), first = model.files[0]
  assert.equal((await catalog.resolveInstalledModel(model.id)).trusted, false)
  let returned = null
  catalog.bindInstalledDownloads({ resolveInstalled: async ({ entryId }) => entryId === model.id ? returned : null })
  returned = { files: [{ name: first.name, sha256: first.sha256, size: first.size, path: path.join(os.tmpdir(), 'host-private-model') }] }
  const resolved = await catalog.resolveInstalledModel(model.id)
  assert.equal(resolved.trusted, true); assert.equal(resolved.engineId, 'llamacpp')
  const { installedModels } = catalog
  assert.equal((await installedModels()).length, 1)
  returned.files[0].sha256 = '0'.repeat(64)
  assert.equal((await catalog.resolveInstalledModel(model.id)).trusted, false)
  assert.deepEqual(await catalog.installedModels(), [])
  await catalog.close()
})
test('signed catalog accepted bytes and rollback floor survive restart', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-b1-catalog-'))
  const instances = []
  t.after(async () => {
    for (const instance of instances) await instance.close()
    assert.ok(path.basename(root).startsWith('ofm-b1-catalog-')); await fs.rm(root, { recursive: true, force: true })
  })
  const options = { dataDir: root, trustKeys: trust, clock: () => Date.parse('2026-12-20') }
  const catalog = await createCatalogService(options); instances.push(catalog)
  await catalog.refresh(signed({ ...BUILTIN_CATALOG, generatedAt: '2026-12-13T00:00:00.000Z' })); await catalog.close()
  const reopened = await createCatalogService(options); instances.push(reopened)
  assert.equal(reopened.snapshot().generatedAt, '2026-12-13T00:00:00.000Z')
  assert.equal(reopened.isTrusted('qwen35-2-q4'), true)
  await assert.rejects(reopened.refresh(signed({ ...BUILTIN_CATALOG, generatedAt: '2026-12-12T01:00:00.000Z' })))
})

test('voice admission projects signed trust and executable review without trusting registrations', async () => {
  const catalog = await createCatalogService({ trustKeys: trust, clock: () => Date.parse('2026-12-20') })
  try {
    const modelId = BUILTIN_CATALOG.models[0].id, engineId = 'llama-cpp-win-cpu-x64'
    assert.equal(catalog.getAdmitted(modelId).reviewed, false)
    assert.equal(catalog.getAdmitted('missing'), null)
    const row = { ...structuredClone(BUILTIN_CATALOG.models[0]), id: 'untrusted-voice-registration' }
    catalog.register(row)
    const next = structuredClone(BUILTIN_CATALOG)
    next.generatedAt = '2026-12-13T00:00:00.000Z'
    next.engines.find(entry => entry.id === engineId).executables = [{ path: 'llama-server.exe', size: 42, sha256: '0'.repeat(64), reviewed: false }]
    await catalog.refresh(signed(next))
    assert.equal(catalog.getAdmitted(modelId).reviewed, true)
    assert.equal(catalog.getAdmitted(engineId).reviewed, false)
    assert.equal(catalog.getAdmitted(row.id).reviewed, false)
    assert.equal(catalog.get(modelId).reviewed, undefined)
    next.generatedAt = '2026-12-14T00:00:00.000Z'
    next.engines.find(entry => entry.id === engineId).executables[0].reviewed = true
    await catalog.refresh(signed(next))
    assert.equal(catalog.getAdmitted(engineId).reviewed, true)
    const projected = catalog.getAdmitted(engineId)
    projected.executables[0].reviewed = false
    assert.equal(catalog.getAdmitted(engineId).reviewed, true)
  } finally { await catalog.close() }
})

test('reviewed tiny CPU engine/model resolve all llama spellings to the canonical reference', async t => {
  const catalog = await createCatalogService()
  t.after(() => catalog.close())
  const request = { version: 'b12977', os: 'win32', arch: 'x64', backend: 'cpu' }
  let expectedEngine, expectedModel
  for (const engineId of ['llamacpp', 'llama.cpp', 'llama-cpp']) {
    const engine = await catalog.resolveEngine({ ...request, engineId })
    const model = await catalog.resolveModel({ modelId: 'smollm2-135m-instruct-q4-k-m', engineId })
    assert.equal(engine.trusted, true); assert.equal(model.trusted, true)
    assert.equal(engine.entryId, 'llama-cpp-win-cpu-x64'); assert.equal(engine.version, 'b12977')
    assert.equal(model.bindings.engineId, 'llamacpp')
    expectedEngine ??= engine; expectedModel ??= model
    assert.deepEqual(engine, expectedEngine); assert.deepEqual(model, expectedModel)
  }
  assert.deepEqual(await catalog.resolveEngine({ ...request, engineId: 'llama-cpp-win-cpu-x64' }), expectedEngine)
  const signed = await createCatalogService({ builtinTrusted: true })
  try {
    // Existing model bindings written with llama.cpp also resolve through every alias.
    for (const engineId of ['llamacpp', 'llama.cpp', 'llama-cpp']) {
      const model = await signed.resolveModel({ modelId: 'qwen35-2-q4', engineId })
      assert.equal(model.trusted, true); assert.equal(model.bindings.engineId, 'llamacpp')
    }
  } finally { await signed.close() }
})

test('only the exact reviewed smoke rows have builtin admission; no catalog-wide trust promotion', async t => {
  const catalog = await createCatalogService()
  t.after(() => catalog.close())
  assert.equal(catalog.snapshot().trust.verified, false)
  assert.deepEqual(catalog.list().filter(row => catalog.isTrusted(row.id)).map(row => row.id).sort(), [
    'llama-cpp-win-cpu-x64', 'smollm2-135m-instruct-q4-k-m', 'voice/sherpa-onnx-1.12.17-win-x64',
  ])
  const llama = catalog.getAdmitted('llama-cpp-win-cpu-x64')
  assert.equal(llama.family, 'llamacpp')
  assert.deepEqual(llama.executables, [{ path: 'llama-server.exe', size: 10240,
    sha256: '7398415776427543d9c123a8473f20890f310d72cf6cc7500cf54266c6558ff6', reviewed: true, evidence: 'evidence/llm/smoke-executable-pin.json' }])
  const voice = catalog.getAdmitted('voice/sherpa-onnx-1.12.17-win-x64')
  assert.equal(voice.version, '1.12.17'); assert.equal(voice.reviewed, true)
  assert.deepEqual(voice.executables, [{ path: 'sherpa-onnx-v1.12.17-win-x64-shared/bin/sherpa-onnx-offline-tts.exe', size: 2904064,
    sha256: '29e655afcb285d0af8748cbdd645f7301726edc5a63322f3e65887a4df5a8a7e', reviewed: true, evidence: 'evidence/voice/cpu-executable-pin.json' }])
  assert.equal(voice.license.commercialOk, null)
  const tiny = catalog.getAdmitted('smollm2-135m-instruct-q4-k-m')
  assert.equal(tiny.reviewed, true); assert.equal(tiny.files[0].size, 105454432)
  assert.equal(tiny.files[0].sha256, '2e8040ceae7815abe0dcb3540b9995eaa1fa0d2ca9e797d0a635ae4433c68c2d')
  assert.equal(tiny.minRamGB, 1); assert.equal(tiny.ctxMax, 8192)
  assert.deepEqual(tiny.capabilities, ['text']); assert.deepEqual(tiny.tiers, ['tier0'])
  assert.equal(tiny.license.weights, 'unknown'); assert.equal(tiny.license.commercialOk, null)
  const changed = structuredClone(BUILTIN_CATALOG)
  changed.models.find(row => row.id === tiny.id).files[0].sha256 = 'f'.repeat(64)
  changed.engines.find(row => row.id === llama.id).executables[0].sha256 = 'f'.repeat(64)
  const tampered = await createCatalogService({ builtin: changed })
  try { assert.equal(tampered.isTrusted(tiny.id), false); assert.equal(tampered.getAdmitted(llama.id).reviewed, false) }
  finally { await tampered.close() }
  catalog.register({ ...tiny, id: 'untrusted-copy-of-reviewed-tiny' })
  assert.equal(catalog.isTrusted('untrusted-copy-of-reviewed-tiny'), false)
  assert.equal(catalog.getAdmitted('untrusted-copy-of-reviewed-tiny').reviewed, false)
})
