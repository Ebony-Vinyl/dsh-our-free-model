import { createHash } from 'node:crypto'

/** Pure final-turn parsers. Never open transcript_path or inspect tool payloads. */
export function parseFinalEvent(agent, input) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return null
  if (agent === 'claude') {
    const event = input.hook_event_name
    if (event === 'UserPromptSubmit' || event === 'Interrupt') return { kind: 'interrupt', session: input.session_id }
    if (event === 'Notification') return ['permission_prompt', 'elicitation_dialog'].includes(input.notification_type) ? { kind: 'notification', session: input.session_id, turn: input.turn_id, text: '需要你的确认，请查看代理窗口。' } : null
    if (event !== 'Stop' || input.stop_hook_active === true) return null
    return { kind: 'final', session: input.session_id, turn: input.turn_id, text: input.last_assistant_message }
  }
  if (agent === 'codex') {
    if (input.type !== 'agent-turn-complete') return null
    return { kind: 'final', session: input['thread-id'], turn: input['turn-id'], text: input['last-assistant-message'] }
  }
  return null
}

export function spokenLine(input) {
  if (typeof input !== 'string' || input.length > 64 * 1024) return null
  let source = input.trim()
  if (!source || /^[\[{]/.test(source)) return null // structured output/tool JSON is not speech
  const explicit = /^<speak(?:\s+emotion="(?:neutral|calm|happy|sad|excited)")?>([^<>]{1,500})<\/speak>/.exec(source)
  if (explicit) source = explicit[1]
  // Suppress an unclosed code/thought/private-key block to EOF as well.
  source = source.replace(/```[\s\S]*?(?:```|$)|~~~[\s\S]*?(?:~~~|$)/g, '\n')
    .replace(/<(?:think|analysis|reasoning)\b[^>]*>[\s\S]*?(?:<\/(?:think|analysis|reasoning)>|$)/gi, '\n')
    .replace(/-----BEGIN[^\n]*-----[\s\S]*?(?:-----END[^\n]*-----|$)/g, '\n')
    .replace(/`[^`]*(?:`|$)/g, ' ')
    .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
    .replace(/!?<[^>]+>/g, ' ')
  const lines = source.split(/\r?\n/).filter(line => line.trim() && !/^\s*(?:\||[>$]|[-+*]\s|\d+\.\s)/.test(line))
  for (let candidate of lines) {
    candidate = candidate.replace(/^#{1,6}\s+/, '').replace(/[*_~]/g, '').trim()
    const first = candidate.match(/^.*?[。！？!?](?:[”’"']|$)?|^.*?\.(?=\s|$)/)?.[0] ?? candidate
    // Drop a whole candidate with sensitive shapes; do not splice fragments of
    // a password/token/path into a fluent sentence that would leak their tail.
    if (/(?:https?:\/\/|www\.|\b\w+:\/\/|[A-Z]:[\\/]|(?:^|\s)\/(?:[\w.-]+\/)+|\\\\|\b[\w.+-]+@[\w.-]+\.\w+|\b(?:api[_ -]?key|password|passwd|secret|token|验证码|密码|密钥)\b\s*[:=：]|\bBearer\s+|\bsk-[A-Za-z0-9]|[A-Za-z0-9+/=_-]{28,}|\d{7,}|\$\(|\b(?:curl|wget|rm|sudo|powershell|cmd\.exe)\b)/i.test(first)) continue
    const clean = first.replace(/\s+/g, ' ').trim()
    if (!clean || !/[\p{L}]/u.test(clean)) continue
    const cjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(clean)
    if (cjk) {
      if ([...clean].length < 4) continue
      return [...clean].slice(0, 35).join('') + ([...clean].length > 35 ? '…' : '')
    }
    const words = clean.split(/\s+/)
    if (words.length < 3) continue
    return words.slice(0, 18).join(' ') + (words.length > 18 ? '…' : '')
  }
  return null
}

export function createSpokenHandler(ctx, { instanceId, summaryConsent = false, clock = ctx.clock ?? Date.now } = {}) {
  const ledger = new Map(), active = new Map(), ttl = 600_000
  const digest = input => createHash('sha256').update(input).digest('hex')
  const scopeOf = session => `${instanceId}:${digest(String(session ?? 'default')).slice(0, 32)}`
  async function interrupt(session) {
    const scope = scopeOf(session), current = active.get(scope)
    current?.controller.abort(); active.delete(scope)
    try { await ctx.voice?.stop?.({ scope }) } catch {}
  }
  async function handle(agent, payload, { signal } = {}) {
    const event = parseFinalEvent(agent, payload)
    if (!event) return { state: 'skipped', reason: 'NO_FINAL_EVENT' }
    if (typeof event.session !== 'string' || event.session.length > 256) return { state: 'skipped', reason: 'NO_SESSION' }
    if (event.kind === 'interrupt') { await interrupt(event.session); return { state: 'cancelled' } }
    if (event.kind !== 'notification' && !summaryConsent) return { state: 'skipped', reason: 'SUMMARY_DISABLED' }
    const text = spokenLine(event.text)
    if (!text) return { state: 'skipped', reason: 'NO_SAFE_LINE' }
    for (const [key, expires] of ledger) if (expires <= clock()) ledger.delete(key)
    const scope = scopeOf(event.session), turn = typeof event.turn === 'string' ? digest(event.turn) : digest(text)
    const key = digest(`${scope}:${turn}:${event.kind}`)
    if (ledger.has(key)) return { state: 'skipped', reason: 'DUPLICATE' }
    if (typeof ctx.voice?.speak !== 'function') return { state: 'skipped', reason: 'NOT_READY' }
    const prior = active.get(scope)
    if (prior?.turn !== turn) await interrupt(event.session)
    const controller = new AbortController(), combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    active.set(scope, { controller, turn }); ledger.set(key, clock() + ttl)
    while (active.size > 128) {
      const [oldScope, old] = active.entries().next().value
      old.controller.abort(); active.delete(oldScope)
      void Promise.resolve(ctx.voice?.stop?.({ scope: oldScope })).catch(() => {})
    }
    while (ledger.size > 512) ledger.delete(ledger.keys().next().value)
    try {
      combined.throwIfAborted(); await ctx.voice.speak({ text, scope, signal: combined })
      return { state: combined.aborted ? 'cancelled' : 'queued' }
    } catch { return { state: 'skipped', reason: combined.aborted ? 'CANCELLED' : 'NOT_READY' } }
  }
  return { handle, interrupt, async close() { for (const value of active.values()) value.controller.abort(); await Promise.allSettled([...active.keys()].map(scope => ctx.voice?.stop?.({ scope }))); active.clear(); ledger.clear() } }
}
