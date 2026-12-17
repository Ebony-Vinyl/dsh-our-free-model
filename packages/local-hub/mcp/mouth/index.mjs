import { createService, objectSchema, toolError } from '../service.mjs'

const idPattern = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,100}$/
const forbiddenText = /-----BEGIN|\b(?:Bearer\s+|sk-[A-Za-z0-9]|(?:api[_ -]?key|password|secret|token)\s*[:=])/i
export function createMouthServer(ctx, { instanceId, authenticate, allowedOrigins } = {}) {
  if (!idPattern.test(instanceId ?? '')) throw toolError('INVALID_INPUT')
  const sessions = new Map()
  const state = sessionId => {
    if (!sessions.has(sessionId)) {
      if (sessions.size >= 128) throw toolError('VOICE_UNAVAILABLE')
      sessions.set(sessionId, { scope: `${instanceId}:${sessionId}`, voiceId: undefined })
    }
    return sessions.get(sessionId)
  }
  const ready = method => { if (typeof ctx.voice?.[method] !== 'function') throw toolError('NOT_READY'); return ctx.voice }
  async function voices() {
    const result = await ready('listVoices').listVoices(), rows = Array.isArray(result) ? result : result?.voices
    if (!Array.isArray(rows) || rows.length > 256) throw toolError('VOICE_UNAVAILABLE')
    return { voices: rows.filter(row => idPattern.test(row.id ?? '')).map(row => ({ id: row.id,
      ...(typeof row.language === 'string' && /^[a-zA-Z-]{2,30}$/.test(row.language) ? { language: row.language } : {}), available: row.available !== false })) }
  }
  async function speak(input, { sessionId, signal }) {
    if ([...input.text].length > 1000) throw toolError('TEXT_TOO_LARGE')
    if (!input.text.trim() || /\0/.test(input.text) || forbiddenText.test(input.text)) throw toolError('INVALID_INPUT')
    const current = state(sessionId), port = ready('speak')
    const result = await port.speak({ text: input.text, voiceId: input.voiceId ?? current.voiceId, emotion: input.emotion, speed: input.speed, scope: current.scope, signal })
    if (signal?.aborted) { await ctx.voice?.stop?.({ scope: current.scope }).catch(() => {}); throw toolError('CANCELLED') }
    if (!idPattern.test(result?.utteranceId ?? '')) throw toolError('VOICE_UNAVAILABLE')
    return { utteranceId: result.utteranceId }
  }
  const tools = [
    { id: 'speak', description: 'Speak a short user-approved sentence. Respect mute and avoid sensitive content.', permission: 'voice.speak',
      inputSchema: objectSchema({ text: { type: 'string', minLength: 1, maxLength: 2000 }, voiceId: { type: 'string', pattern: idPattern.source }, emotion: { enum: ['neutral', 'calm', 'happy', 'sad', 'excited'] }, speed: { type: 'number', minimum: 0.5, maximum: 2 } }, ['text']), call: speak },
    { id: 'stop', description: 'Stop speech in this authenticated session.', permission: 'voice.speak', idempotent: true, inputSchema: objectSchema(),
      call: async (_, { sessionId, signal }) => { await ready('stop').stop({ scope: state(sessionId).scope, signal }); return { stopped: true } } },
    { id: 'list_voices', description: 'List allowed public voice ids and languages.', permission: 'voice.read', idempotent: true, inputSchema: objectSchema(), call: voices },
    { id: 'set_voice', description: 'Choose a voice for this session.', permission: 'voice.speak', inputSchema: objectSchema({ voiceId: { type: 'string', pattern: idPattern.source } }, ['voiceId']),
      call: async ({ voiceId }, { sessionId }) => { if (!(await voices()).voices.some(row => row.id === voiceId && row.available)) throw toolError('INVALID_INPUT'); state(sessionId).voiceId = voiceId; return { voiceId } } },
    { id: 'test_voice', description: 'Play a fixed test sentence only when explicitly requested.', permission: 'voice.speak', inputSchema: objectSchema(),
      call: async (_, context) => speak({ text: 'This is the OFM voice test.' }, context) },
  ]
  // Discovery must remain usable while a selected voice/backend is absent.
  // tools/list refreshes resources too; speech calls still fail NOT_READY.
  const resources = async () => { try { return await voices() } catch { return { voices: [], state: 'not-ready' } } }
  return createService({ id: 'ofm-mouth', tools, resources, authenticate, allowedOrigins,
    close: async () => { await Promise.allSettled([...sessions.values()].map(row => ctx.voice?.stop?.({ scope: row.scope }))); sessions.clear() } })
}
