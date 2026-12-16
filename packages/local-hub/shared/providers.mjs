import { EAC_PAUSED } from '../../../src/eac-compat.js'
import { assertKeys, fail, publicJson } from '../contracts.mjs'

// Reuses the current configured EAC adapter. This port never exposes a key,
// auth resolver, aggregate settings object or arbitrary upstream URL.
export function createEacAudioPort(service) {
  // An absent or paused adapter never sends anything or selects another voice.
  if (!service || service.describe().error?.code === EAC_PAUSED.code) {
    const unavailable = async () => fail(EAC_PAUSED.code, 503)
    return Object.freeze({
      synthesize: unavailable, transcribe: unavailable, listVoices: unavailable,
      capabilities: () => ({ configured: false, speechModels: [], asrModels: [], error: EAC_PAUSED }),
    })
  }
  const context = input => {
    const signal = input.signal ?? new AbortController().signal
    signal.throwIfAborted()
    if (service.describe().speechModels[0]?.status !== 'configured') fail('LH_NOT_READY', 503)
    return { signal }
  }
  return Object.freeze({
    async synthesize(input) {
      assertKeys(input, ['text', 'voice', 'format', 'speed', 'emotion', 'signal'])
      if (input.emotion !== undefined && !['neutral', 'default'].includes(input.emotion)) fail('LH_NOT_SUPPORTED', 400)
      return service.speech({ model: service.describe().speechModels[0].id, input: input.text, ...(input.voice === undefined ? {} : { voice: input.voice }), speed: input.speed ?? 1, response_format: input.format ?? 'wav' }, context(input))
    },
    async transcribe(input) {
      assertKeys(input, ['audio', 'format', 'signal'])
      return service.transcribe({ model: service.describe().asrModels[0].id, file: input.audio, response_format: input.format ?? 'json' }, context(input))
    },
    listVoices({ signal } = {}) {
      signal?.throwIfAborted()
      const descriptor = service.describe()
      return publicJson({ configured: descriptor.speechModels[0]?.status === 'configured', clone: false, voices: descriptor.speechModels.flatMap(model => model.voices.map(voice => ({ id: voice.id, language: voice.language }))), tts: true, asr: true, formats: ['wav'], speeds: [1] })
    },
    capabilities() {
      const value = service.describe()
      return publicJson({ speechModels: value.speechModels, asrModels: value.asrModels, experimental: true, evidence: { level: 'SOURCE' }, notice: 'EAC speech is subject to the applicable service terms; trial access is not a production service.' })
    },
  })
}
