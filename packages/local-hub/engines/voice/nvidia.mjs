import { aborted, fail, text } from '../../voice/validation.mjs'
import { convertWav, readWav } from '../../voice/wav.mjs'
import { mapStyle } from '../../voice/emotion.mjs'
import { CLOUD_LATENCY } from '../../voice/latency.mjs'

export const NVIDIA_NOTICE = Object.freeze({
  id: 'nvidia-api-trial-terms',
  url: 'https://www.nvidia.com/en-us/agreements/enterprise-software/nvidia-api-trial-terms-of-service/',
  requiresAcknowledgement: true, productionAllowed: false,
  text: 'NVIDIA hosted API trial service and its generated content are for evaluation under NVIDIA API Trial Terms. Production use and redistribution require separate permission. Use your own authorized key.',
})
export function createNvidiaVoice(ctx) {
  const port = ctx.providers?.nvidiaAudio ?? null
  let closed = false
  const requirePort = () => { if (closed) fail('LH_CLOSED', 503); if (!port) fail('LH_NOT_READY', 503); return port }
  async function capabilities() {
    const info = port ? await port.listVoices() : null
    return { configured: info?.configured === true, tts: Boolean(info?.tts), asr: Boolean(info?.asr), clone: false, streamAudio: false, transport: 'buffered-nvcf-http', latency: CLOUD_LATENCY, maxTextChars: 1000, notice: NVIDIA_NOTICE, default: false, evidence: { level: 'TESTED' } }
  }
  async function listVoices() {
    if (!port) return []
    const result = await port.listVoices(); const list = result.voices
    if (!Array.isArray(list) || list.length > 500) fail('LH_OPERATION_FAILED')
    return list.map(row => {
      if (typeof row.id !== 'string' || !/^Magpie-Multilingual\.[A-Z]{2}-[A-Z]{2}\.[A-Za-z]+(?:\.[A-Za-z]+)?$/.test(row.id)) fail('LH_OPERATION_FAILED')
      return { id: row.id, language: text(row.language, 32), source: 'host-provider', clone: false, evidence: { level: 'SOURCE' } }
    })
  }
  return {
    id: 'nvidia', cloud: true, maxConcurrent: 2, latency: CLOUD_LATENCY,
    describe: () => ({ id: 'nvidia', kinds: ['tts', 'asr'], displayName: 'NVIDIA hosted speech (BYO key)', codeLicense: 'MIT (OFM adapter); NVIDIA service terms', platforms: [], distribution: 'external' }),
    status: async () => ({ state: (await capabilities()).configured ? 'ready' : 'not-installed', backend: 'cloud' }),
    capabilities, listVoices,
    async install() { fail('LH_NOT_SUPPORTED') }, async verify() { fail('LH_NOT_SUPPORTED') },
    async start() { requirePort(); return { state: 'ready' } }, async stop() { return { state: 'ready' } },
    health: async () => ({ state: (await capabilities()).configured ? 'configured' : 'not-configured', inferenceTested: false }),
    models: async () => (await capabilities()).configured ? [{ id: 'ofm_local/voice/nvidia-magpie', family: 'magpie', kind: 'tts', evidence: { level: 'SOURCE' } }] : [],
    async withConnection() { fail('LH_NOT_SUPPORTED') },
    logTail: () => ({ records: [], cursor: null }), async close() { closed = true },
    async *synthesize({ text: input, voice, style = {}, signal, trialAcknowledged = false, reference }) {
      const source = requirePort(); aborted(signal); text(input, 1000)
      if (!trialAcknowledged) fail('LH_FORBIDDEN', 403)
      if (reference) fail('LH_NOT_SUPPORTED') // ordinary Magpie is never zero-shot
      const voices = await listVoices(), selected = voice ?? voices[0]?.id
      if (!selected || !voices.some(row => row.id === selected)) fail('LH_NOT_SUPPORTED')
      const mapping = mapStyle('nvidia', style, { voiceId: selected, voices: voices.map(row => row.id), strict: true })
      const result = await source.synthesize({ text: input, voice: mapping.voiceId, format: 'wav', emotion: style.emotion ?? 'neutral', signal })
      aborted(signal)
      if (result.mediaType !== 'audio/wav') fail('LH_NOT_SUPPORTED')
      const wav = readWav(convertWav(result.bytes, 24000))
      for (let at = 0; at < wav.pcm.length; at += 1920) { aborted(signal); yield { pcm: wav.pcm.subarray(at, at + 1920), sampleRate: 24000, channels: 1 } }
    },
    async transcribe({ audio, format = 'wav', language = 'en-US', signal, trialAcknowledged = false }) {
      const source = requirePort(); aborted(signal)
      if (!trialAcknowledged) fail('LH_FORBIDDEN', 403)
      if (format !== 'wav' || !['en', 'en-US'].includes(language)) fail('LH_NOT_SUPPORTED')
      const wav = readWav(audio)
      if (wav.sampleRate !== 16000 || wav.channels !== 1) fail('LH_INVALID_INPUT')
      const result = await source.transcribe({ audio, format: 'json', signal }); aborted(signal)
      return { text: text(result.text, 16000, true) }
    },
  }
}


