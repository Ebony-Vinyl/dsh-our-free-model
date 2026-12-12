import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createRegistry } from '../../registry.mjs'
import { publicJson, validateModelEntry } from '../../contracts.mjs'
import { createNvidiaAudioPort } from '../../shared/providers.mjs'
import { createNvidiaVoice } from '../../engines/voice/nvidia.mjs'
import { createSherpaVoice } from '../../engines/voice/sherpa.mjs'
import { VOICE_CATALOG_CANDIDATES } from '../../engines/voice/catalog.mjs'
import { createVoiceModule } from '../index.mjs'
import { createVoiceAudioAdapter } from '../audio-adapter.mjs'
import { encodeWav } from '../wav.mjs'
import { digest } from '../validation.mjs'
import { cleanVoiceEnv, ensureCatalogFiles } from '../../engines/voice/runtime.mjs'

const audio = encodeWav(Float64Array.from({ length: 1600 }, (_, i) => Math.sin(i / 8) * 0.1), 16000)
const descriptor = () => ({ speechModels: [{ id: 'nvidia/magpie-tts-multilingual', status: 'configured', voices: [{ id: 'Magpie-Multilingual.EN-US.Aria', language: 'en-US' }], formats: ['wav'], speeds: [1] }], asrModels: [{ id: 'nvidia/parakeet-ctc-1.1b-asr', status: 'configured' }] })
const fakeService = { describe: descriptor, speech: async (_req, { signal }) => { signal.throwIfAborted(); return { bytes: audio, mediaType: 'audio/wav' } }, transcribe: async () => ({ text: 'A test.' }) }

test('NVIDIA wrapper exercises the existing host port, terms gating and no clone', async () => {
  const engine = createNvidiaVoice({ providers: { nvidiaAudio: createNvidiaAudioPort(fakeService) } })
  assert.equal((await engine.capabilities()).configured, true)
  assert.equal((await engine.listVoices()).length, 1)
  await assert.rejects(async () => { for await (const _chunk of engine.synthesize({ text: 'Hello.' })) {} }, /LH_FORBIDDEN/)
  const blocks = []
  for await (const block of engine.synthesize({ text: 'Hello.', trialAcknowledged: true })) blocks.push(block)
  assert.ok(blocks.length > 0); assert.equal(blocks[0].sampleRate, 24000)
  assert.deepEqual(await engine.transcribe({ audio, trialAcknowledged: true }), { text: 'A test.' })
  await assert.rejects(async () => { for await (const _chunk of engine.synthesize({ text: 'Hello.', trialAcknowledged: true, reference: audio })) {} }, /LH_NOT_SUPPORTED/)
  await engine.close()
})
test('catalog SHA verification rehashes bytes from fake downloader; absent ports fail closed', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'voice-digest-'))
  try {
    const file = path.join(root, 'asset.bin'); await fs.writeFile(file, 'good bytes')
    const specification = { name: 'asset.bin', size: 10, sha256: digest('good bytes') }
    const ctx = { downloads: { ensure: async ({ entryId }) => { assert.equal(entryId, 'voice/test'); return { files: [{ path: file, ...specification }] } } } }
    assert.equal((await ensureCatalogFiles(ctx, 'voice/test', [specification], { signal: new AbortController().signal }))[0].sha256, specification.sha256)
    await fs.writeFile(file, 'evil bytes')
    await assert.rejects(ensureCatalogFiles(ctx, 'voice/test', [specification], { signal: new AbortController().signal }), /LH_STORAGE_UNSAFE/)
    await assert.rejects(ensureCatalogFiles({}, 'voice/test', [specification], { signal: new AbortController().signal }), /LH_NOT_READY/)
    for (const row of VOICE_CATALOG_CANDIDATES) assert.equal(validateModelEntry(row).id, row.id)
    assert.deepEqual(Object.keys(cleanVoiceEnv(root)).sort(), ['OMP_NUM_THREADS', 'PYTHONDONTWRITEBYTECODE', 'PYTHONNOUSERSITE', 'PYTHONUTF8'])
    const sherpa = createSherpaVoice({ dataDir: root })
    await assert.rejects(sherpa.install({ runtimeEntryId: VOICE_CATALOG_CANDIDATES[0].id, ttsEntryId: VOICE_CATALOG_CANDIDATES[1].id, licenseAccepted: true }, { signal: new AbortController().signal }), /LH_NOT_READY/)
    await sherpa.close()
  } finally { await fs.rm(root, { recursive: true }) }
})
test('failed and pre-aborted installs leave no staging or version and can retry', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'voice-rollback-'))
  const signal = new AbortController().signal
  const plan = { runtimeEntryId: VOICE_CATALOG_CANDIDATES[0].id, ttsEntryId: VOICE_CATALOG_CANDIDATES[1].id, licenseAccepted: true }
  let calls = 0
  const sherpa = createSherpaVoice({ dataDir: root, platform: 'win32', arch: 'x64',
    catalog: { get: async () => ({ reviewed: true }) },
    downloads: { ensure: async () => { calls++; throw new Error('injected_download_failure') } },
    archive: { extract: async () => { throw new Error('must_not_extract') } },
  })
  try {
    const cancelled = new AbortController(); cancelled.abort(new Error('already_cancelled'))
    await assert.rejects(sherpa.install(plan, { signal: cancelled.signal, update() {} }), /already_cancelled/)
    assert.equal(calls, 0)
    for (let attempt = 0; attempt < 2; attempt++) {
      await assert.rejects(sherpa.install(plan, { signal, update() {} }), /injected_download_failure/)
      const home = path.join(root, 'engines', 'voice', 'sherpa-onnx-1.12.17-win-x64')
      assert.deepEqual(await fs.readdir(path.join(home, 'staging')), [])
      assert.equal(await fs.lstat(path.join(home, 'versions')).catch(() => null), null)
      assert.equal((await sherpa.status()).state, 'error')
    }
    assert.equal(calls, 2)
  } finally { await sherpa.close(); await fs.rm(root, { recursive: true }) }
})
test('voice module validates in actual registry and routes stay bounded/private', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'voice-registry-'))
  const registry = await createRegistry({ dataDir: root, jobs: {}, signal: new AbortController().signal, clock: Date.now }, { factories: [createVoiceModule] })
  try {
    assert.deepEqual(registry.moduleIds(), ['voice'])
    assert.equal(registry.engines().length, 5)
    publicJson(await registry.snapshot())
    const routes = registry.routes()
    assert.ok(routes.length >= 18)
    assert.ok(routes.filter(row => row.method === 'POST' || row.method === 'PUT' || row.method === 'DELETE').every(row => Array.isArray(row.bodyKeys)))
    const ticket = routes.find(row => row.path === '/voice/stream/ticket')
    await assert.rejects(ticket.handle({ req: { headers: { origin: 'https://attacker.invalid', host: 'localhost:1', cookie: 'session=private' } } }), /LH_FORBIDDEN/)
    const result = await ticket.handle({ req: { headers: { origin: 'http://localhost:1', host: 'localhost:1', cookie: 'session=private' } } })
    assert.equal(result.ticket.length, 43); publicJson(result)
  } finally { await registry.close(); await fs.rm(root, { recursive: true }) }
})
test('existing audio service adapter preserves cloud routes and returns valid local WAV/PCM', async () => {
  let fallback = 0
  const service = createVoiceAudioAdapter({ fallback: { speech: async () => { fallback++; return 'legacy' } }, resolve: async () => ({ provider: { async *synthesize() { yield { pcm: Buffer.alloc(960), sampleRate: 24000, channels: 1 } } }, request: {} }) })
  const ctx = { signal: new AbortController().signal }
  assert.equal(await service.speech({ model: 'legacy' }, ctx), 'legacy')
  assert.equal(fallback, 1)
  const wav = await service.speech({ model: 'ofm_local/voice/test', input: 'Hello.' }, ctx)
  assert.equal(wav.mediaType, 'audio/wav'); assert.equal(wav.bytes.toString('ascii', 0, 4), 'RIFF')
  const pcm = await service.speech({ model: 'ofm_local/voice/test', input: 'Hello.', response_format: 'pcm' }, ctx)
  assert.equal(pcm.mediaType, 'audio/pcm'); assert.equal(pcm.bytes.length, 960)
})

test('profile revocation aborts an active resolved synthesis and blocks reuse', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'voice-revoke-'))
  let privatePort
  const module = createVoiceModule({ dataDir: root, providers: { nvidiaAudio: createNvidiaAudioPort(fakeService) }, signal: new AbortController().signal }, {
    expose: value => { privatePort = value },
    profileStoreOptions: { protect: async folder => { await fs.mkdir(folder, { recursive: true }); return folder } },
  })
  const invoke = (path, method, body, params = {}) => module.routes.find(row => row.path === path && row.method === method).handle({ body, params })
  try {
    const profile = {
      schema: 'ofm.voice-profile/1', id: 'stock', revision: 1, name: 'Stock', kind: 'stock', languages: ['en-US'],
      bindings: [{ engineId: 'nvidia', modelId: 'nvidia/magpie-tts-multilingual', modelDigest: null, voiceId: 'Magpie-Multilingual.EN-US.Aria', parameters: {}, capabilities: ['tts'] }], references: [],
      consent: { basis: 'stock-license', recordId: 'stock', acceptedAt: '2026-12-12T00:00:00Z', evidenceSha256: null, purpose: 'evaluation-only', allowsCloud: true, allowRedistribution: false, revokedAt: null },
      tags: [], emotionPresets: {}, storage: { localOnly: true, encrypted: false, retentionDays: null, watermark: 'none' }, verification: { implementation: 'SOURCE', realRun: 'UNVERIFIED', evidenceId: null },
    }
    await invoke('/voice/profiles', 'POST', { profile })
    const binding = await privatePort.resolve({ profileId: 'stock', cloudAuthorized: true, trialAcknowledged: true })
    const generator = binding.provider.synthesize({ ...binding.request, text: 'Hello.' })
    assert.equal((await generator.next()).done, false)
    await invoke('/voice/profiles/:id/revoke', 'POST', {}, { id: 'stock' })
    await assert.rejects(generator.next(), /Profile invalidated/)
    await assert.rejects(binding.provider.synthesize({ ...binding.request, text: 'Hello.' }).next(), /LH_FORBIDDEN/)
    await assert.rejects(privatePort.resolve({ profileId: 'stock', cloudAuthorized: true, trialAcknowledged: true }), /LH_FORBIDDEN/)
  } finally { await module.close(); await fs.rm(root, { recursive: true }) }
})
