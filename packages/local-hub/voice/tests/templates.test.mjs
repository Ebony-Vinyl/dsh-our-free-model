import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createVoiceModule } from '../index.mjs'
import { validateProfile } from '../profiles.mjs'
import { VOICE_CATALOG_CANDIDATES } from '../../engines/voice/catalog.mjs'
import { createNvidiaAudioPort } from '../../shared/providers.mjs'
import { publicJson } from '../../contracts.mjs'
import { CPU_OFFLINE_LATENCY } from '../latency.mjs'
import { encodeWav } from '../wav.mjs'
import { createHubApi } from '../../api.mjs'
import { createRegistry } from '../../registry.mjs'
import { createEvents } from '../../events.mjs'
import { createJobs } from '../../jobs.mjs'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { removeOwned } from '../../../../src/plugin-platform/helpers/filesystem.mjs'

const consent = { basis: 'stock-license', recordId: 'evaluation', acceptedAt: '2026-12-12T00:00:00Z', evidenceSha256: null, purpose: 'evaluation-only', allowsCloud: true, allowRedistribution: false, revokedAt: null }
async function harness(ports = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'voice-templates-'))
  let privatePort
  const module = createVoiceModule({ dataDir: root, signal: new AbortController().signal, ...ports }, { expose: value => { privatePort = value }, profileStoreOptions: { protect: async folder => { await fs.mkdir(folder, { recursive: true }); return folder } } })
  return { module, privatePort, invoke: (route, method, body, extra = {}) => module.routes.find(row => row.path === route && row.method === method).handle({ body, ...extra }), async close() { await module.close(); await fs.rm(root, { recursive: true }) } }
}

test('profile templates require trusted exact Kokoro catalog binding and construct a valid stock profile', async () => {
  const candidate = VOICE_CATALOG_CANDIDATES[1]
  let trusted = false, file = candidate.files[0]
  const catalog = { get: async () => ({ ...candidate, kind: 'model', modelKind: 'tts', release: 'v1_0' }), resolveModel: async () => ({ trusted, entryId: candidate.id, bindings: { engineId: 'sherpa-onnx-cpu', component: 'tts', params: { weights: candidate.files[0].name } }, files: [file] }) }
  const h = await harness({ catalog })
  try {
    assert.deepEqual(await h.invoke('/voice/profile-templates', 'GET'), { templates: [] })
    const body = { id: 'cpu-stock', name: 'CPU voice', engineId: 'sherpa-onnx-cpu', voiceId: 'kokoro-0', consent }
    await assert.rejects(h.invoke('/voice/profiles/default', 'POST', body), /LH_NOT_READY/)
    trusted = true
    const result = await h.invoke('/voice/profile-templates', 'GET'); publicJson(result)
    assert.equal(result.templates.length, 2)
    assert.equal(result.templates[0].binding.modelDigest, candidate.files[0].sha256)
    assert.equal(result.templates[0].version, 'v1_0')
    assert.equal(result.templates[0].latency.browserStreaming, false)
    const { profile } = await h.invoke('/voice/profiles/default', 'POST', body)
    assert.deepEqual(validateProfile(profile), profile)
    assert.equal(profile.verification.realRun, 'UNVERIFIED')
    const binding = await h.privatePort.resolve({ profileId: profile.id })
    assert.deepEqual(binding.provider.latency, CPU_OFFLINE_LATENCY)
    const req = { headers: { origin: 'http://localhost:1', host: 'localhost:1', cookie: 'session=test' } }
    const ticket = await h.invoke('/voice/stream/ticket', 'POST', {}, { req })
    await assert.rejects(h.invoke('/voice/stream', 'POST', { ticket: ticket.ticket, sessionId: 's', profileId: profile.id, text: 'Ready.' }, { req, signal: new AbortController().signal }), /LH_NOT_SUPPORTED/)
    file = { ...file, sha256: '0'.repeat(64) }
    assert.deepEqual(await h.invoke('/voice/profile-templates', 'GET'), { templates: [] })
    await assert.rejects(h.privatePort.resolve({ profileId: profile.id }), /LH_NOT_READY/)
  } finally { await h.close() }
})

test('host cloud templates use accepted model/voice with explicit trial consent and buffered WAV route', async () => {
  const audio = encodeWav(new Float64Array(240), 24000)
  const service = { describe: () => ({ speechModels: [{ id: 'nvidia/magpie-tts-multilingual', status: 'configured', voices: [{ id: 'Magpie-Multilingual.EN-US.Aria', language: 'en-US' }], formats: ['wav'], speeds: [1] }], asrModels: [] }), speech: async () => ({ mediaType: 'audio/wav', bytes: audio }) }
  const h = await harness({ providers: { nvidiaAudio: createNvidiaAudioPort(service) } })
  try {
    const { templates } = await h.invoke('/voice/profile-templates', 'GET')
    assert.equal(templates.length, 1); assert.equal(templates[0].binding.modelId, 'nvidia/magpie-tts-multilingual')
    assert.equal(templates[0].binding.modelDigest, null); assert.equal(templates[0].source, 'host-provider')
    const body = { id: 'cloud-stock', name: 'Cloud voice', engineId: 'nvidia', voiceId: 'Magpie-Multilingual.EN-US.Aria', consent }
    await assert.rejects(h.invoke('/voice/profiles/default', 'POST', body), /LH_FORBIDDEN/)
    const { profile } = await h.invoke('/voice/profiles/default', 'POST', { ...body, trialAcknowledged: true })
    assert.deepEqual(validateProfile(profile), profile)
    await assert.rejects(h.invoke('/voice/profiles/default', 'POST', { ...body, id: 'bad', trialAcknowledged: true, consent: { ...consent, purpose: 'product-narration' } }), /LH_FORBIDDEN/)
    const headers = {}, res = { setHeader(key, value) { headers[key] = value }, end(bytes) { this.bytes = bytes } }
    await h.invoke('/voice/speech', 'POST', { profileId: profile.id, text: 'Ready.', cloudAuthorized: true, trialAcknowledged: true }, { res, signal: new AbortController().signal })
    assert.equal(headers['Content-Type'], 'audio/wav'); assert.equal(res.bytes.toString('ascii', 0, 4), 'RIFF')
    assert.equal(headers['X-OFM-Stream-Id'], undefined)
    const localOnly = { ...profile, id: 'no-cloud', consent: { ...consent, allowsCloud: false } }
    await h.invoke('/voice/profiles', 'POST', { profile: localOnly })
    await assert.rejects(h.privatePort.resolve({ profileId: localOnly.id, cloudAuthorized: true, trialAcknowledged: true }), /LH_FORBIDDEN/)
  } finally { await h.close() }
})

test('absent catalog and absent cloud host yield no default profiles', async () => {
  const h = await harness()
  try {
    assert.deepEqual(await h.invoke('/voice/profile-templates', 'GET'), { templates: [] })
    await assert.rejects(h.invoke('/voice/profiles/default', 'POST', { id: 'fake', name: 'Fake', engineId: 'cosyvoice3', voiceId: 'reference', consent }), /LH_NOT_READY/)
  } finally { await h.close() }
})

test('speech with a missing profile returns a safe 404 through the management API', async () => {
  const temp = path.resolve(os.tmpdir()), root = await fs.mkdtemp(path.join(temp, 'voice-missing-profile-'))
  const events = createEvents(), jobs = await createJobs({ events }), controller = new AbortController()
  const ctx = { dataDir: root, events, jobs, signal: controller.signal }
  const registry = await createRegistry(ctx, { factories: [context => createVoiceModule(context, {
    profileStoreOptions: { protect: async folder => { await fs.mkdir(folder, { recursive: true }); return folder } },
  })] })
  const handler = createHubApi({ ctx, registry, status: async () => ({ engines: [] }) })
  const server = createServer((req, res) => void handler(req, res, { authenticated: true, privileged: true }))
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const url = `http://127.0.0.1:${server.address().port}/api/management/local-hub/voice/speech`
  const speech = profileId => fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ profileId, engineId: 'sherpa-onnx-cpu', text: 'The local voice test is ready.' }) })
  try {
    // Both a missing directory and a directory without profile.json are absent profiles.
    await fs.mkdir(path.join(root, 'voices', 'empty-profile'), { recursive: true })
    for (const profileId of ['verify-stock', 'empty-profile']) {
      const response = await speech(profileId)
      assert.equal(response.status, 404)
      const body = await response.json()
      assert.equal(body.error.code, 'LH_NOT_FOUND')
      assert.doesNotMatch(JSON.stringify(body), /ENOENT|profile\.json|[A-Z]:\\/)
    }
    // A corrupt existing profile remains a storage failure, never a false 404.
    await fs.writeFile(path.join(root, 'voices', 'empty-profile', 'profile.json'), '{broken')
    const corrupt = await speech('empty-profile')
    assert.equal(corrupt.status, 500)
    assert.equal((await corrupt.json()).error.code, 'LH_STORAGE_FAILED')
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve))
    await registry.close(); await jobs.close(); events.close()
    await removeOwned(temp, root)
  }
})
