import { VOICE_CATALOG_CANDIDATES } from '../engines/voice/catalog.mjs'
import { NVIDIA_NOTICE } from '../engines/voice/nvidia.mjs'
import { publicJson } from '../contracts.mjs'
import { isDigest } from './validation.mjs'

// Only trusted local catalog bindings or the existing host's accepted cloud
// catalog may seed a stock profile. Candidate metadata is never admission.
export async function profileTemplates(ctx, providers) {
  const templates = []
  const cpu = providers.find(row => row.id === 'sherpa-onnx-cpu')
  const candidate = VOICE_CATALOG_CANDIDATES[1]
  const model = await ctx.catalog?.get?.(candidate.id)
  const bound = model ? await ctx.catalog?.resolveModel?.({ modelId: model.id, engineId: cpu.id }) : null
  const version = model?.release ?? model?.version
  const pin = candidate.files[0]
  if (model?.id === candidate.id && model.kind === 'model' && model.modelKind === 'tts' && model.capabilities?.includes('tts') && bound?.trusted === true && bound.entryId === candidate.id && version === 'v1_0' && bound.bindings?.engineId === cpu.id && bound.bindings.params?.weights === pin.name && Array.isArray(bound.files) && bound.files.length === 1 && bound.files[0].sha256 === pin.sha256 && bound.files[0].size === pin.size && isDigest(pin.sha256)) {
    for (const voice of await cpu.listVoices()) templates.push({
      engineId: cpu.id, voiceId: voice.id, language: voice.language,
      version, source: 'signed-catalog', state: 'experimental', latency: cpu.latency,
      binding: { engineId: cpu.id, modelId: model.id, modelDigest: pin.sha256, voiceId: voice.id, parameters: { speed: 1 }, capabilities: ['tts'] },
    })
  }
  const cloud = providers.find(row => row.id === 'nvidia'), port = ctx.providers?.nvidiaAudio
  if (port && (await cloud.capabilities()).configured && typeof port.capabilities === 'function') {
    const catalog = await port.capabilities()
    const model = catalog?.speechModels?.find(row => row.status === 'configured')
    if (typeof model?.id === 'string' && /^nvidia\/[a-z0-9._-]{1,120}$/.test(model.id) && Array.isArray(model.voices)) {
      for (const voice of await cloud.listVoices()) {
        if (!model.voices.some(row => row.id === voice.id && row.language === voice.language)) continue
        templates.push({
          engineId: cloud.id, voiceId: voice.id, language: voice.language,
          version: null, source: 'host-provider', state: 'experimental', latency: cloud.latency, notice: NVIDIA_NOTICE,
          binding: { engineId: cloud.id, modelId: model.id, modelDigest: null, voiceId: voice.id, parameters: {}, capabilities: ['tts'] },
        })
      }
    }
  }
  return publicJson({ templates })
}
