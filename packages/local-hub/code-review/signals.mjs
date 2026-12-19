/** CodeRabbit command and availability signals carried by GitLab MR notes. */

export function commandOf(note) {
  if (!note || note.system || note.position || note.type === 'DiscussionNote' || note.internal) return undefined
  const match = /^@coderabbitai (pause|ignore|resume)$/i.exec(String(note.body ?? '').trim())
  if (!match) return undefined
  return match[1].toLowerCase() === 'resume' ? 'resume' : 'pause'
}

export function isBlocked(body) {
  return /## Review limit reached|<!-- This is an auto-generated comment: rate limited by coderabbit\.ai -->/i.test(String(body ?? ''))
}

/**
 * Latest availability notice and latest pause/resume request from a note list.
 * Numbers are only taken from CodeRabbit's own text; nothing is inferred.
 */
export function signals(notes) {
  const rows = Array.isArray(notes) ? notes : []
  let limit
  let latest
  for (const note of rows) {
    if (!note || typeof note !== 'object') continue
    const command = commandOf(note)
    if (command && (!latest || Number(note.id) > Number(latest.id))) latest = note
    if (note.author?.username !== 'coderabbitai' || note.system || note.position || note.resolvable) continue
    const at = Date.parse(note.updated_at || note.created_at)
    if (!Number.isFinite(at) || (limit && at <= limit.at)) continue
    const body = String(note.body ?? '')
    const blocked = isBlocked(body)
    const left = /(\d+) included reviews? remains? after this review/i.exec(body)
    if (!blocked && !left) continue
    const delay = blocked && /wait (\d+) (minute|second|hour)s? for your next included review/i.exec(body)
    const delayMs = delay
      ? Number(delay[1]) * (delay[2].toLowerCase() === 'hour' ? 3_600_000 : delay[2].toLowerCase() === 'minute' ? 60_000 : 1_000)
      : 0
    const rate = /allowance at (\d+) reviews? per hour/i.exec(body)
    limit = {
      at,
      remaining: blocked ? 0 : Number(left[1]),
      ...(rate ? { rate: Number(rate[1]) } : {}),
      ...(delayMs > 0 && delayMs <= 86_400_000 ? { retryAt: at + delayMs } : {}),
    }
  }
  const lastCommand = latest ? commandOf(latest) : undefined
  return {
    ...(limit ? { limit } : {}),
    ...(lastCommand ? { lastCommand } : {}),
  }
}

export function canResume(timer, notes, now) {
  const latest = (Array.isArray(notes) ? notes : []).filter(commandOf).sort((a, b) => Number(b.id) - Number(a.id))[0]
  const retry = signals(notes).limit?.retryAt
  return Number.isFinite(timer?.until) && now >= timer.until
    && now - timer.until < 600_000
    && latest?.id === timer.note
    && latest?.author?.id === timer.user
    && commandOf(latest) === 'pause'
    && !(retry && retry > now)
}
