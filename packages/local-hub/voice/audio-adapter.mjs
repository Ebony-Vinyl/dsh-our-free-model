import { audioFault } from '../../../src/multimodal.js'
import { pausedModel, eacUnavailable } from '../../../src/eac-compat.js'
import { encodeWav, readWav } from './wav.mjs'

// service is consumed by the EXISTING createAudioHttp parser/quota/cancellation
// authority. It adds models, never HTTP endpoints or a credential store.
export function createVoiceAudioAdapter({ fallback, resolve, maxDurationMs = 120000 }) {
  const local = model => typeof model === 'string' && model.startsWith('ofm_local/voice/')
  const error = value => {
    if (value?.name === 'AbortError') throw value
    const code = value?.code
    throw audioFault(code === 'LH_NOT_FOUND' ? 'model_not_found' : code === 'LH_BUSY' ? 'busy' : code === 'LH_NOT_SUPPORTED' ? 'unsupported_operation' : code === 'LH_INVALID_INPUT' ? 'invalid_request' : 'capability_disabled')
  }
  return {
    async speech(input, ctx) {
      if (pausedModel(input?.model)) throw eacUnavailable()
      if (!local(input?.model)) return fallback.speech(input, ctx)
      if (!input || Object.keys(input).some(key => !['model', 'input', 'voice', 'speed', 'response_format'].includes(key)) || typeof input.input !== 'string' || !input.input.trim() || input.input.length > 4000) throw audioFault('invalid_request')
      if (!['wav', 'pcm'].includes(input.response_format ?? 'wav')) throw audioFault('unsupported_response_format', 'response_format')
      const speed = input.speed ?? 1
      if (!Number.isFinite(speed) || speed < 0.5 || speed > 2) throw audioFault('unsupported_speed', 'speed')
      let firstChunkTimer
      try {
        const resolved = await resolve({ model: input.model, voice: input.voice, speed, signal: ctx.signal, kind: 'tts' })
        if (input.voice !== undefined && input.voice !== '') {
          if (typeof input.voice !== 'string') throw audioFault('unsupported_voice', 'voice')
          const profileId = input.model.slice('ofm_local/voice/'.length)
          const boundVoice = resolved.request?.voice
          const matches = input.voice === profileId || (typeof boundVoice === 'string' && boundVoice === input.voice)
          if (!matches) throw audioFault('unsupported_voice', 'voice')
        }
        const controller = new AbortController(), signal = AbortSignal.any([ctx.signal, controller.signal])
        firstChunkTimer = setTimeout(() => controller.abort(new DOMException('First audio deadline exceeded', 'AbortError')), resolved.provider.latency?.firstChunkBudgetMs ?? 3000)
        const blocks = []; let bytes = 0
        for await (const chunk of resolved.provider.synthesize({ ...resolved.request, text: input.input, signal, speed })) {
          signal.throwIfAborted()
          if (chunk.sampleRate !== 24000 || chunk.channels !== 1 || !(chunk.pcm instanceof Uint8Array) || chunk.pcm.length % 2) throw audioFault('upstream_invalid_response')
          if (!chunk.pcm.length) continue
          clearTimeout(firstChunkTimer)
          bytes += chunk.pcm.length
          if (bytes > 2 * 24000 * maxDurationMs / 1000) throw audioFault('request_too_large')
          blocks.push(chunk.pcm)
        }
        ctx.signal.throwIfAborted()
        if (!bytes) throw audioFault('upstream_invalid_response')
        const pcm = Buffer.concat(blocks)
        if (input.response_format === 'pcm') return { mediaType: 'audio/pcm', bytes: pcm }
        const samples = Float64Array.from({ length: pcm.length / 2 }, (_, i) => pcm.readInt16LE(i * 2) / 32768)
        return { mediaType: 'audio/wav', bytes: encodeWav(samples, 24000) }
      } catch (cause) { if (cause?.code && typeof cause.code === 'string' && !cause.code.startsWith('LH_')) throw cause; error(cause) }
      finally { clearTimeout(firstChunkTimer) }
    },
    async transcribe(input, ctx) {
      if (pausedModel(input?.model)) throw eacUnavailable()
      if (!local(input?.model)) return fallback.transcribe(input, ctx)
      if (Object.keys(input).some(key => !['model', 'file', 'language', 'response_format'].includes(key))) throw audioFault('invalid_request')
      if ((input.response_format ?? 'json') !== 'json') throw audioFault('unsupported_response_format')
      try {
        readWav(input.file)
        const resolved = await resolve({ model: input.model, signal: ctx.signal, kind: 'asr' })
        const result = await resolved.provider.transcribe({ ...resolved.request, audio: input.file, format: 'wav', language: input.language ?? 'en-US', signal: ctx.signal })
        return { text: result.text }
      } catch (cause) { error(cause) }
    },
  }
}
