import { publicJson } from '../contracts.mjs'
import { EAC_PAUSED, isPreviousEngine } from '../../../src/eac-compat.js'
import { createEacVoice } from '../engines/voice/eac-voice.mjs'
import { createSherpaVoice } from '../engines/voice/sherpa.mjs'
import { GPU_PACKS, createGpuVoice } from '../engines/voice/gpu.mjs'
import { aborted, digest, fail, id, language, text } from './validation.mjs'
import { createProfileStore, assertCanClone, validateConsent } from './profiles.mjs'
import { prepareReference } from './wav.mjs'
import { mapStyle, validateStyle } from './emotion.mjs'
import { createSpeechScheduler, createStreamTickets, writePcmStream } from './stream.mjs'
import { createVoiceAudioAdapter } from './audio-adapter.mjs'
import { profileTemplates } from './templates.mjs'

export function createVoiceModule(ctx, { expose = () => {}, profileStoreOptions = {} } = {}) {
  const scheduler = createSpeechScheduler(), tickets = createStreamTickets({ clock: ctx.clock ?? Date.now })
  const leases = new Map(), generations = new Map()
  const invalidate = profileId => { scheduler.cancelProfile(profileId); generations.set(profileId, (generations.get(profileId) ?? 0) + 1); for (const controller of leases.get(profileId) ?? []) controller.abort(new DOMException('Profile invalidated', 'AbortError')) }
  const store = createProfileStore({ dataDir: ctx.dataDir, signal: ctx.signal, onInvalidate: invalidate, ...profileStoreOptions })
  const providers = [createEacVoice(ctx), createSherpaVoice(ctx), ...GPU_PACKS.map(row => createGpuVoice(ctx, row))]
  let closed = false, bufferedRequests = 0
  const checkHosted = engineId => {
    if ((engineId === 'eac-hosted' || isPreviousEngine(engineId))
      && ctx.providers?.eacAudio?.capabilities?.()?.error?.code === EAC_PAUSED.code) fail(EAC_PAUSED.code, 503)
  }
  const provider = engineId => { const found = providers.find(p => p.id === engineId); if (!found) fail('LH_NOT_FOUND', 404); return found }
  const capabilities = [
    { id: 'voice.profiles', state: 'experimental', evidence: { level: 'TESTED' } },
    { id: 'voice.fetch-stream', state: 'experimental', evidence: { level: 'TESTED' } },
    ...providers.map(p => ({ id: `voice.engine.${p.id}`, engineId: p.id, state: 'experimental', evidence: { level: p.id === 'eac-hosted' || p.id === 'sherpa-onnx-cpu' ? 'TESTED' : 'SOURCE' } })),
  ]
  async function resolve({ profileId, engineId, signal, cloudAuthorized = false, trialAcknowledged = false, style = {}, speed, kind = 'tts' }) {
    if (closed) fail('LH_CLOSED', 503)
    checkHosted(engineId)
    const profile = await store.get(id(profileId))
    validateConsent(profile.consent, { clone: profile.kind === 'clone' })
    const binding = profile.bindings.find(b => (!engineId || b.engineId === engineId) && b.capabilities.includes(kind))
    if (!binding) fail('LH_NOT_READY', 409)
    checkHosted(binding.engineId)
    const engine = provider(binding.engineId)
    if (engine.cloud) validateConsent(profile.consent, { clone: profile.kind === 'clone', cloud: true })
    if (profile.kind === 'stock' && kind === 'tts') {
      const admitted = (await profileTemplates(ctx, providers)).templates.some(row => row.binding.engineId === binding.engineId && row.binding.modelId === binding.modelId && row.binding.modelDigest === binding.modelDigest && row.binding.voiceId === binding.voiceId)
      if (!admitted) fail('LH_NOT_READY', 503)
    }
    const requested = validateStyle({ ...style, ...(speed ? { speed } : {}) })
    const mapping = mapStyle(engine.id, requested, { voiceId: binding.voiceId, strict: true, checkpoint: binding.modelId.includes('CustomVoice') ? 'CustomVoice' : binding.modelId.includes('VoiceDesign') ? 'VoiceDesign' : 'Base', voices: (await engine.listVoices()).map(v => v.id) })
    const request = { voice: binding.voiceId, style: requested, parameters: { ...binding.parameters, ...mapping.parameters }, speed: requested.speed, trialAcknowledged }
    if (profile.kind === 'clone') {
      const { reference } = assertCanClone(profile, { engineId: engine.id, cloud: engine.cloud, cloudAuthorized })
      if (!(await engine.capabilities()).clone) fail('LH_NOT_SUPPORTED')
      request.reference = await store.readReference(profileId, reference.id); request.transcript = reference.transcript
    }
    if (engine.cloud && !cloudAuthorized) fail('LH_FORBIDDEN', 403)
    aborted(signal)
    const generation = generations.get(profile.id) ?? 0
    const guarded = {
      maxConcurrent: engine.maxConcurrent ?? 1,
      latency: engine.latency,
      async *synthesize(input) {
        if ((generations.get(profile.id) ?? 0) !== generation) fail('LH_FORBIDDEN', 403)
        const controller = new AbortController(), signals = [controller.signal, ...(input.signal ? [input.signal] : []), ...(ctx.signal ? [ctx.signal] : [])]
        const combined = AbortSignal.any(signals)
        if (!leases.has(profile.id)) leases.set(profile.id, new Set())
        leases.get(profile.id).add(controller)
        try { for await (const chunk of engine.synthesize({ ...input, signal: combined })) { aborted(combined); yield chunk } }
        finally { leases.get(profile.id)?.delete(controller); if (!leases.get(profile.id)?.size) leases.delete(profile.id) }
      },
      transcribe: input => engine.transcribe(input),
    }
    return { provider: guarded, request, profileId: profile.id }
  }
  function originSession(req) {
    // Management auth has already run. Bind the ticket to exact Origin and the
    // existing session cookie; do not serialize or log either private value.
    const origin = req?.headers?.origin, cookie = req?.headers?.cookie
    if (typeof origin !== 'string' || typeof cookie !== 'string' || !cookie) fail('LH_UNAUTHORIZED', 401)
    let address
    try { address = new URL(origin) } catch { fail('LH_FORBIDDEN', 403) }
    if (!['http:', 'https:'].includes(address.protocol) || !['127.0.0.1', 'localhost', '[::1]'].includes(address.hostname) || address.origin !== origin || address.host !== req.headers.host) fail('LH_FORBIDDEN', 403)
    return { origin, session: digest(cookie) }
  }
  const route = (method, path, bodyKeys, handle, maxBodyBytes) => ({ method, path, ...(bodyKeys ? { bodyKeys } : {}), ...(maxBodyBytes ? { maxBodyBytes } : {}), handle })
  const routes = [
    route('GET', '/voice/profile-templates', null, () => profileTemplates(ctx, providers)),
    route('POST', '/voice/profiles/default', ['id', 'name', 'engineId', 'voiceId', 'consent', 'trialAcknowledged'], async ({ body, signal }) => {
      checkHosted(body.engineId)
      id(body.id); text(body.name, 80)
      const template = (await profileTemplates(ctx, providers)).templates.find(row => row.engineId === body.engineId && row.voiceId === body.voiceId)
      if (!template) fail('LH_NOT_READY', 503)
      const cloud = provider(template.engineId).cloud
      const consent = validateConsent(body.consent, { cloud })
      if (consent.basis !== 'stock-license') fail('LH_INVALID_INPUT')
      if (cloud && (body.trialAcknowledged !== true || consent.purpose !== 'evaluation-only' || consent.allowRedistribution)) fail('LH_FORBIDDEN', 403)
      const profile = {
        schema: 'ofm.voice-profile/1', id: body.id, revision: 1, name: text(body.name, 80), kind: 'stock', languages: [template.language],
        bindings: [template.binding], references: [], consent, tags: [], emotionPresets: {},
        storage: { localOnly: true, encrypted: false, retentionDays: null, watermark: 'none' },
        verification: { implementation: 'TESTED', realRun: 'UNVERIFIED', evidenceId: null },
      }
      return { profile: await store.put(profile, { signal }) }
    }),
    route('GET', '/voice/profiles', null, async () => ({ profiles: await store.list() })),
    route('GET', '/voice/profiles/:id', null, async ({ params }) => ({ profile: await store.get(params.id) })),
    route('POST', '/voice/profiles', ['profile'], async ({ body, signal }) => ({ profile: await store.put(body.profile, { signal }) })),
    route('PUT', '/voice/profiles/:id', ['profile', 'expectedRevision'], async ({ params, body, signal }) => {
      if (body.profile?.id !== params.id) fail('LH_INVALID_INPUT')
      return { profile: await store.put(body.profile, { expectedRevision: body.expectedRevision, signal }) }
    }),
    route('DELETE', '/voice/profiles/:id', [], async ({ params, signal }) => store.remove(params.id, { signal })),
    route('POST', '/voice/profiles/:id/revoke', [], async ({ params, signal }) => ({ profile: await store.revoke(params.id, { signal }) })),
    route('POST', '/voice/profiles/:id/reference', ['referenceId', 'wavBase64', 'transcript', 'language', 'rights', 'provenance', 'expectedRevision', 'autoTranscript'], async ({ params, body }) => {
      id(body.referenceId); language(body.language)
      const profile = await store.get(params.id)
      validateConsent(profile.consent, { clone: profile.kind === 'clone' })
      if (typeof body.wavBase64 !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(body.wavBase64)) fail('LH_INVALID_INPUT')
      if (profile.revision !== body.expectedRevision) fail('LH_INVALID_TRANSITION', 409)
      const wav = Buffer.from(body.wavBase64, 'base64')
      if (wav.length > 720000) fail('LH_BODY_TOO_LARGE', 413)
      if (body.autoTranscript && typeof ctx.voice?.localTranscribe !== 'function') fail('LH_NOT_READY', 503)
      return { job: await ctx.jobs.run({ kind: 'voice.reference', phase: 'prepare' }, async job => {
        const prepared = await prepareReference(wav, { signal: job.signal, transcript: body.transcript ?? '', vad: ctx.voice?.vad ?? null, transcribe: body.autoTranscript ? ctx.voice.localTranscribe : null })
        const reference = { id: body.referenceId, file: `references/${prepared.metadata.sha256}.wav`, language: body.language, rights: body.rights, provenance: body.provenance ?? '', ...prepared.metadata }
        const updated = await store.addReference(params.id, reference, prepared.wav, { expectedRevision: body.expectedRevision, signal: job.signal })
        return { profileId: updated.id, revision: updated.revision, referenceId: reference.id, quality: reference.quality, warnings: reference.warnings }
      }) }
    }, 1024 * 1024),
    route('POST', '/voice/profiles/:id/clone', ['engineId'], async ({ params, body }) => {
      const profile = await store.get(params.id), engine = provider(body.engineId)
      const { reference } = assertCanClone(profile, { engineId: engine.id, cloud: engine.cloud })
      if (!(await engine.capabilities()).clone || engine.cloud) fail('LH_NOT_SUPPORTED')
      // Clone readiness is separate from audio inference. Real reusable embeddings
      // require a proven per-engine prepareClone API; never fake a completed clone.
      if (typeof engine.prepareClone !== 'function') fail('LH_NOT_READY', 503)
      return { job: await ctx.jobs.run({ kind: 'voice.clone', phase: 'prepare' }, async job => engine.prepareClone({ profile, reference, audio: await store.readReference(params.id, reference.id), signal: job.signal })) }
    }),
    route('POST', '/voice/emotion/preview', ['engineId', 'voiceId', 'style', 'strict', 'checkpoint'], async ({ body }) => {
      const engine = provider(body.engineId)
      return { mapping: mapStyle(engine.id, body.style, { voiceId: body.voiceId, strict: body.strict !== false, checkpoint: body.checkpoint, voices: (await engine.listVoices()).map(v => v.id) }) }
    }),
    route('GET', '/voice/providers', null, async () => ({ providers: await Promise.all(providers.map(async engine => ({ id: engine.id, descriptor: engine.describe(), status: await engine.status(), capabilities: await engine.capabilities(), voices: await engine.listVoices() }))) })),
    route('GET', '/voice/providers/:id/status', null, async ({ params }) => ({ id: params.id, status: await provider(params.id).status(), capabilities: await provider(params.id).capabilities() })),
    route('POST', '/voice/providers/:id/install', ['plan'], async ({ params, body }) => ({ job: await ctx.jobs.run({ kind: 'voice.install' }, job => provider(params.id).install(body.plan, job)) })),
    route('POST', '/voice/providers/:id/verify', [], async ({ params }) => ({ job: await ctx.jobs.run({ kind: 'voice.verify' }, job => provider(params.id).verify(job)) })),
    route('POST', '/voice/providers/:id/start', [], async ({ params }) => ({ job: await ctx.jobs.run({ kind: 'voice.start' }, job => provider(params.id).start({}, job)) })),
    route('POST', '/voice/providers/:id/stop', [], async ({ params }) => ({ job: await ctx.jobs.run({ kind: 'voice.stop' }, job => provider(params.id).stop(job)) })),
    route('POST', '/voice/speech', ['profileId', 'engineId', 'text', 'language', 'style', 'trialAcknowledged', 'cloudAuthorized'], async ({ body, res, signal }) => {
      id(body.profileId); text(body.text, 300); aborted(signal)
      if (bufferedRequests >= 2) fail('LH_BUSY', 429)
      bufferedRequests++
      try {
        const binding = await resolve({ ...body, signal })
        const service = createVoiceAudioAdapter({ resolve: async () => binding })
        const result = await service.speech({ model: `ofm_local/voice/${body.profileId}`, input: body.text, response_format: 'wav' }, { signal })
        aborted(signal)
        res.setHeader('Content-Type', 'audio/wav'); res.setHeader('Content-Length', String(result.bytes.length))
        res.setHeader('Cache-Control', 'no-store'); res.setHeader('X-Content-Type-Options', 'nosniff')
        res.end(result.bytes)
      } finally { bufferedRequests-- }
    }),
    route('POST', '/voice/stream/ticket', [], async ({ req }) => tickets.issue(originSession(req))),
    route('POST', '/voice/stream', ['ticket', 'sessionId', 'profileId', 'engineId', 'text', 'language', 'style', 'trialAcknowledged', 'cloudAuthorized'], async ({ body, req, res, signal }) => {
      tickets.consume({ ticket: body.ticket, ...originSession(req) })
      id(body.sessionId); text(body.text, 16000)
      const binding = await resolve({ ...body, signal })
      if (binding.provider.latency?.browserStreaming === false) fail('LH_NOT_SUPPORTED', 422)
      const stream = scheduler.start({ ...binding, sessionId: body.sessionId, input: body.text, language: body.language ?? 'en-US', signal })
      await writePcmStream(res, stream, { signal })
    }),
    route('POST', '/voice/stream/:id/cancel', [], async ({ params }) => scheduler.cancel(id(params.id))),
  ]
  expose({ resolve, scheduler, createAudioAdapter: fallback => createVoiceAudioAdapter({ fallback, resolve: ({ model, ...request }) => resolve({ ...request, profileId: model.slice('ofm_local/voice/'.length) }) }) })
  return {
    id: 'voice', routes, engines: providers, capabilities,
    snapshot: () => publicJson({ state: closed ? 'closed' : 'ready', providers: providers.map(engine => ({ id: engine.id, state: 'experimental' })), capabilities }),
    async close() { if (closed) return; closed = true; for (const profileId of leases.keys()) invalidate(profileId); scheduler.close(); tickets.close(); await Promise.all(providers.map(engine => engine.close())); await store.close() },
  }
}



