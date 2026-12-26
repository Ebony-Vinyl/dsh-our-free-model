export const LEADERBOARD_PERIODS = ['today', 'yesterday', 'week', 'month', 'all']

const PERIOD_KEYS = new Set(LEADERBOARD_PERIODS)

export function readLeaderboardFilters(search = '') {
  const params = new URLSearchParams(search)
  const period = params.get('lb-period') ?? ''
  return {
    period: PERIOD_KEYS.has(period) ? period : 'today',
  }
}

export function leaderboardFilterUrl(href, filters) {
  const url = new URL(href)
  if (filters.period === 'today') url.searchParams.delete('lb-period')
  else url.searchParams.set('lb-period', filters.period)
  url.searchParams.delete('lb-kind')
  return url
}

export function nicknameIssue(value) {
  const nickname = String(value ?? '')
  const length = Array.from(nickname).length
  if (length === 0) return 'short'
  if (nickname !== nickname.trim()) return 'format'
  if (/[\u0000-\u001f\u007f-\u009f]/u.test(nickname) || nickname.includes('@')
    || nickname.includes('://') || /www\./iu.test(nickname)) return 'format'
  if (length < 2) return 'short'
  if (length > 24) return 'long'
  return null
}

export function monogram(value) {
  const text = String(value ?? '').trim()
  const chars = Array.from(text)
  if (chars.length === 0) return '?'
  if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(chars[0])) return chars[0]
  const words = text.split(/[\s._/-]+/u).filter(Boolean)
  if (words.length > 1) return `${Array.from(words[0])[0]}${Array.from(words[1])[0]}`.toUpperCase()
  return chars.filter(char => /[\p{L}\p{N}]/u.test(char)).slice(0, 2).join('').toUpperCase() || '?'
}

export function avatarTone(value) {
  let hash = 0
  for (const char of Array.from(String(value ?? ''))) hash = (Math.imul(hash, 31) + (char.codePointAt(0) ?? 0)) >>> 0
  return hash % 5
}

export function seriesGeometry(values, width = 320, height = 92, padding = 5) {
  const safe = values.map(value => Number.isFinite(value) ? Math.max(0, value) : 0)
  if (safe.length === 0) return undefined
  const max = Math.max(1, ...safe)
  const step = safe.length > 1 ? (width - padding * 2) / (safe.length - 1) : 0
  const points = safe.map((value, index) => {
    const x = padding + index * step
    const y = height - padding - (value / max) * (height - padding * 2)
    return [x, y]
  })
  const line = points.map(([x, y], index) => `${index ? 'L' : 'M'}${x.toFixed(2)} ${y.toFixed(2)}`).join(' ')
  const first = points[0]
  const last = points[points.length - 1]
  return {
    line,
    area: `${line} L${last[0].toFixed(2)} ${height - padding} L${first[0].toFixed(2)} ${height - padding} Z`,
    points,
    max,
  }
}

export function sharePercent(value) {
  const numeric = Number(value)
  return Number.isFinite(numeric) ? Math.max(0, Math.min(100, numeric * 100)) : 0
}

export function safeHttpUrl(value) {
  try {
    const url = new URL(String(value ?? ''))
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined
  } catch {
    return undefined
  }
}
