import { aborted, fail, text } from '../../voice/validation.mjs'
import { EAC_PAUSED } from '../../../../src/eac-compat.js'
import { convertWav, readWav } from '../../voice/wav.mjs'
import { mapStyle } from '../../voice/emotion.mjs'
import { CLOUD_LATENCY } from '../../voice/latency.mjs'

export const EAC_NOTICE = Object.freeze({
  id: 'eac-api-trial-terms',
  requiresAcknowledgement: true, productionAllowed: false,
  text: 'The hosted speech trial and its generated content are subject to the upstream evaluation terms. Production use and redistribution require separate permission. Hosted speech is currently unavailable.',
})
export function createEacVoice(ctx) {
  const port = ctx.providers?.eacAudio ?? null
  let closed = false
  const requirePort = () => {
    if (closed) fail('LH_CLOSED', 503)
    if (!port) fail('LH_NOT_READY', 503)
    if (port.capabilities?.()?.error?.code === EAC_PAUSED.code) fail(EAC_PAUSED.code, 503)
    return port
  }
  async function capabilities() {
    const info = port?.capabilities?.()?.error ? null : port ? await port.listVoices() : null
    return { configured: info?.configured === true, tts: Boolean(info?.tts), asr: Boolean(info?.asr), clone: false, streamAudio: false, transport: 'buffered-http', latency: CLOUD_LATENCY, maxTextChars: 1000, notice: EAC_NOTICE, default: false, evidence: { level: 'TESTED' } }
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
    id: 'eac-hosted', cloud: true, maxConcurrent: 2, latency: CLOUD_LATENCY,
    describe: () => ({ id: 'eac-hosted', kinds: ['tts', 'asr'], displayName: 'EAC hosted speech', codeLicense: 'MIT (OFM adapter); EAC service terms', platforms: [], distribution: 'external' }),
    status: async () => ({ state: (await capabilities()).configured ? 'ready' : 'not-installed', backend: 'cloud' }),
    capabilities, listVoices,
    async install() { fail('LH_NOT_SUPPORTED') }, async verify() { fail('LH_NOT_SUPPORTED') },
    async start() { requirePort(); return { state: 'ready' } }, async stop() { return { state: 'ready' } },
    health: async () => ({ state: (await capabilities()).configured ? 'configured' : 'not-configured', inferenceTested: false }),
    models: async () => (await capabilities()).configured ? [{ id: 'ofm_local/voice/eac-magpie', family: 'magpie', kind: 'tts', evidence: { level: 'SOURCE' } }] : [],
    async withConnection() { fail('LH_NOT_SUPPORTED') },
    logTail: () => ({ records: [], cursor: null }), async close() { closed = true },
    async *synthesize({ text: input, voice, style = {}, signal, trialAcknowledged = false, reference }) {
      const source = requirePort(); aborted(signal); text(input, 1000)
      if (!trialAcknowledged) fail('LH_FORBIDDEN', 403)
      if (reference) fail('LH_NOT_SUPPORTED') // ordinary Magpie is never zero-shot
      const voices = await listVoices(), selected = voice ?? voices[0]?.id
      if (!selected || !voices.some(row => row.id === selected)) fail('LH_NOT_SUPPORTED')
      const mapping = mapStyle('eac-hosted', style, { voiceId: selected, voices: voices.map(row => row.id), strict: true })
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


