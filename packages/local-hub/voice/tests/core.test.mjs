import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { fileURLToPath } from 'node:url'
import { chunkSpeech, chunkStatistics, normalizeSpeech, SentenceChunker } from '../text.mjs'
import { parseSpeechTags, mapStyle, validateParameters } from '../emotion.mjs'
import { encodeWav, readWav, prepareReference } from '../wav.mjs'
import { createProfileStore, validateProfile, assertCanClone } from '../profiles.mjs'
import { digest } from '../validation.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))
const readGolden = async name => JSON.parse((await fs.readFile(path.join(here, 'golden', name), 'utf8')).replace(/^\uFEFF/, ''))
const sine = (seconds = 3, rate = 24000) => Float64Array.from({ length: seconds * rate }, (_, i) => Math.sin(i * 2 * Math.PI * 220 / rate) * 0.1)
export const fixture = (kind = 'clone') => ({
  schema: 'ofm.voice-profile/1', id: 'test-voice', revision: 1, name: 'Test voice', kind, languages: ['en-US'], bindings: [], references: [],
  consent: { basis: kind === 'clone' ? 'self' : 'stock-license', recordId: 'test-record', acceptedAt: '2026-12-12T00:00:00Z', evidenceSha256: digest('consented recording and purpose'), purpose: 'personal-assistant', allowsCloud: false, allowRedistribution: false, revokedAt: null },
  tags: [], emotionPresets: {}, storage: { localOnly: true, encrypted: false, retentionDays: null, watermark: 'metadata-only' }, verification: { implementation: 'SOURCE', realRun: 'UNVERIFIED', evidenceId: null },
})
test('normalization and sentence golden corpus; observed P50/P90', async t => {
  for (const row of await readGolden('normalization.json')) assert.equal(normalizeSpeech(row.input, { language: row.language }), row.expected)
  const all = []
  for (const row of await readGolden('chunks.json')) {
    const { chunks } = chunkSpeech(row.input)
    assert.deepEqual(chunks, row.chunks); all.push(...chunks)
  }
  const stats = chunkStatistics(all)
  t.diagnostic(JSON.stringify(stats))
  assert.ok(stats.p50 > 0 && stats.p90 <= 60)
  const protectedText = 'Keep `a.b(); c.d()` together.\n| a.b | c.d |\nNext.'
  const chunks = chunkSpeech(protectedText, { stripCode: false, stripMarkdown: false }).chunks
  assert.ok(chunks.some(c => c.includes('`a.b(); c.d()`')))
  assert.ok(chunks.some(c => c.includes('| a.b | c.d |')))
  const incremental = new SentenceChunker()
  assert.deepEqual(incremental.push('Dr. '), [])
  assert.deepEqual(incremental.push('Smith is here. '), ['Dr. Smith is here.'])
})
test('emotion AST rejects arbitrary controls; mappings keep speaker identity', async () => {
  for (const row of await readGolden('emotions.json')) assert.deepEqual(mapStyle(row.engineId, row.style, row.options), row.expected)
  const ast = parseSpeechTags('[happy intensity=0.7]Ready.[pause ms=100][whisper]Quiet.')
  assert.equal(ast[0].style.emotion, 'happy'); assert.equal(ast[2].style.style, 'whisper')
  assert.throws(() => parseSpeechTags('[voice emotion=calm intensity=0.4]not closed'))
  assert.throws(() => parseSpeechTags('[audio src=https://bad]x'))
  assert.throws(() => validateParameters('chatterbox', { endpoint: 'bad' }))
  const mapped = mapStyle('nvidia', { emotion: 'happy' }, { voiceId: 'Magpie-Multilingual.ZH-CN.Siwei', voices: [], strict: false })
  assert.equal(mapped.voiceId, 'Magpie-Multilingual.ZH-CN.Siwei'); assert.deepEqual(mapped.degraded, ['emotion_unavailable'])
  assert.throws(() => mapStyle('nvidia', { emotion: 'happy' }, { voiceId: 'Magpie-Multilingual.EN-US.Aria' }))
  assert.equal(mapStyle('sherpa-onnx-cpu', { speed: 1.2 }).parameters.speed, 1.2)
})
test('PCM16 reference preparation measures format, bounds, hashes and injected local transcript', async () => {
  const wav = encodeWav(sine(4, 16000), 16000)
  const prepared = await prepareReference(wav, { vad: async () => [{ start: 0, end: 64000 }], transcribe: async ({ audio }) => { assert.equal(readWav(audio).sampleRate, 16000); return { text: 'A synthetic test.' } } })
  assert.equal(readWav(prepared.wav).sampleRate, 24000)
  assert.equal(prepared.metadata.transcriptSource, 'local-asr-draft')
  assert.equal(prepared.metadata.sha256, digest(prepared.wav))
  assert.equal(prepared.metadata.quality.score, null)
  assert.throws(() => readWav(Buffer.from('bad')))
  await assert.rejects(prepareReference(encodeWav(new Float64Array(72000))), /LH_INVALID_INPUT/)
  await assert.rejects(prepareReference(encodeWav(sine(2))), /LH_INVALID_INPUT/)
})
test('clone requires consent evidence, reviewed reference and explicit cloud permission', () => {
  const profile = fixture()
  assert.equal(validateProfile(profile).id, profile.id)
  assert.throws(() => assertCanClone(profile, { engineId: 'qwen3-tts' }))
  profile.consent.evidenceSha256 = null
  assert.throws(() => validateProfile(profile), /LH_FORBIDDEN/)
  profile.consent.evidenceSha256 = digest('ok'); profile.consent.revokedAt = '2026-12-12T01:00:00Z'
  assert.throws(() => validateProfile(profile), /LH_FORBIDDEN/)
})
test('local profile CAS persistence, revocation and audio/derived deletion', async () => {
  const tempRoot = os.tmpdir()
  assert.ok(tempRoot && path.isAbsolute(tempRoot) && tempRoot.startsWith('D:'))
  const dir = await fs.mkdtemp(path.join(tempRoot, 'voice-core-'))
  let invalidations = 0
  const store = createProfileStore({ dataDir: dir, onInvalidate: () => invalidations++, protect: async p => { await fs.mkdir(p, { recursive: true }); return p } })
  try {
    await store.put(fixture())
    await assert.rejects(store.put(fixture()), /LH_INVALID_TRANSITION/)
    const prepared = await prepareReference(encodeWav(sine()), { transcript: 'Synthetic voice.' })
    const reference = { id: 'ref-one', file: `references/${prepared.metadata.sha256}.wav`, language: 'en-US', rights: 'synthetic', provenance: 'Test sine, not a person', ...prepared.metadata }
    const updated = await store.addReference('test-voice', reference, prepared.wav, { expectedRevision: 1 })
    assert.equal(updated.revision, 2)
    assert.equal((await store.readReference('test-voice', 'ref-one')).length, prepared.wav.length)
    await store.revoke('test-voice')
    await assert.rejects(store.readReference('test-voice', 'ref-one'), /LH_FORBIDDEN/)
    assert.equal(await fs.stat(path.join(dir, 'voices/test-voice/references')).then(() => true, () => false), false)
    await store.remove('test-voice'); assert.deepEqual(await store.list(), [])
    assert.ok(invalidations >= 3)
  } finally { await store.close(); await fs.rm(dir, { recursive: true }) }
})

