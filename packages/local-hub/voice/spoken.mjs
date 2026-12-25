import { digest, fail, id } from './validation.mjs'
import { chunkSpeech, normalizeSpeech } from './text.mjs'

const SENSITIVE = /(?:https?:\/\/|www\.|\b(?:sk|[a-z]{2}api|ghp|github_pat|xox[baprs])[-_][A-Za-z0-9_-]{8,}|-----BEGIN|\b(?:api[ _-]?key|password|secret|token|authorization)\s*[:=]|[A-Za-z]:[\\/]|\b[A-Za-z0-9_+/=-]{32,}\b|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,})/i
export function deriveSpokenLine(reply, { final = true, maxChars = 160, language = 'en-US', redact = value => value } = {}) {
  if (typeof reply !== 'string' || reply.length > 32000) return { text: null, reason: 'invalid_reply' }
  // Never consume thoughts/tool deltas; the caller supplies visible answer only.
  if (/<(?:think|analysis|reasoning|tool)\b/i.test(reply) || /<[^>]*$/.test(reply)) return { text: null, reason: final ? 'hidden_or_markup' : 'pending' }
  const explicit = /<speak(?: emotion="(neutral|calm|happy|sad|angry|excited|fearful|surprised)")?>([^<>]*)<\/speak>/i.exec(reply)
  if (/<speak\b/i.test(reply) && !explicit) return { text: null, reason: final ? 'invalid_speak' : 'pending' }
  let candidate
  if (explicit) candidate = explicit[2].trim()
  else {
    const { chunks } = chunkSpeech(reply, { final: false, first: false, firstMax: 240 })
    candidate = chunks[0]
    if (!candidate) return { text: null, reason: final ? 'no_safe_sentence' : 'pending' }
  }
  if (!candidate || candidate.length > maxChars) return { text: null, reason: 'too_long' }
  if (SENSITIVE.test(candidate) || /[`{}]|\b(?:curl|powershell|cmd\.exe|npm install)\b/i.test(candidate)) return { text: null, reason: 'sensitive_or_code' }
  const cleaned = redact(candidate)
  // Redaction is a veto; do not accidentally speak a partial credential.
  if (cleaned !== candidate || typeof cleaned !== 'string') return { text: null, reason: 'redacted' }
  candidate = normalizeSpeech(candidate, { language })
  if (!candidate || candidate.length > maxChars || SENSITIVE.test(candidate)) return { text: null, reason: 'no_safe_sentence' }
  return { text: candidate, style: { emotion: explicit?.[1]?.toLowerCase() ?? 'neutral' }, source: explicit ? 'speak' : 'first_sentence', reason: null }
}

export function createSpokenMiddleware({ scheduler, resolveSpeech, clock = Date.now, maxChars = 160, dedupeMs = 30000, maxSessions = 64 } = {}) {
  if (!scheduler?.start || typeof resolveSpeech !== 'function') fail('LH_INVALID_INPUT')
  const turns = new Map(), history = new Map()
  return {
    beginTurn(sessionId, turnId) {
      id(sessionId); id(turnId)
      scheduler.cancel(sessionId)
      if (!turns.has(sessionId) && turns.size >= maxSessions) turns.delete(turns.keys().next().value)
      turns.set(sessionId, { id: turnId, buffer: '', spoken: false })
    },
    async observe({ sessionId, turnId, delta = '', final = false, channel = 'answer', signal, language = 'en-US' }) {
      const turn = turns.get(sessionId)
      if (!turn || turn.id !== turnId) return { skipped: 'stale_turn' }
      if (channel !== 'answer' || turn.spoken) return { skipped: 'not_visible_or_already_spoken' }
      if (typeof delta !== 'string' || turn.buffer.length + delta.length > 32000) { turn.spoken = true; return { skipped: 'invalid_reply' } }
      turn.buffer += delta
      const line = deriveSpokenLine(turn.buffer, { final, maxChars, language })
      if (!line.text) { if (final) turn.spoken = true; return { skipped: line.reason } }
      const key = digest(line.text), previous = history.get(sessionId)
      if (previous?.hash === key && clock() - previous.at < dedupeMs) { turn.spoken = true; return { skipped: 'duplicate' } }
      const binding = await resolveSpeech({ sessionId, language, style: line.style, signal })
      if (turns.get(sessionId) !== turn || turn.id !== turnId) return { skipped: 'stale_turn' }
      signal?.throwIfAborted()
      const stream = scheduler.start({ ...binding, sessionId, input: line.text, language, signal })
      turn.spoken = true; turn.buffer = ''
      history.set(sessionId, { hash: key, at: clock() })
      if (history.size > maxSessions) history.delete(history.keys().next().value)
      // The host owns playback/consumption. Never tee or modify the chat deltas.
      return { stream, spoken: { source: line.source, chars: line.text.length } }
    },
    cancel(sessionId) { turns.delete(sessionId); return scheduler.cancel(sessionId) },
    close() { for (const sessionId of turns.keys()) scheduler.cancel(sessionId); turns.clear(); history.clear() },
  }
}

