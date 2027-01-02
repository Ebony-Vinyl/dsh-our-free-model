import { LEADERBOARD_PERIODS } from '../../../src/leaderboard-session.js'

export function readLeaderboardPeriod(search = '') {
  const period = new URLSearchParams(search).get('lb-period') ?? ''
  return LEADERBOARD_PERIODS.includes(period) ? period : 'today'
}

export function leaderboardPeriodUrl(href, period) {
  const url = new URL(href)
  if (period === 'today') url.searchParams.delete('lb-period')
  else url.searchParams.set('lb-period', period)
  url.searchParams.delete('lb-kind')
  return url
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

const known = value => typeof value === 'number' && Number.isFinite(value) && value >= 0

/** Missing days break the line. Drawing them at zero would invent a value. */
export function seriesGeometry(values, width = 320, height = 92, padding = 5) {
  if (!values.some(known)) return undefined
  const max = Math.max(1, ...values.filter(known))
  const step = values.length > 1 ? (width - padding * 2) / (values.length - 1) : 0
  const base = height - padding
  const runs = []
  values.forEach((value, index) => {
    if (!known(value)) return
    const point = [padding + index * step, base - (value / max) * (height - padding * 2)]
    if (index > 0 && known(values[index - 1])) runs[runs.length - 1].push(point)
    else runs.push([point])
  })
  const at = ([x, y]) => `${x.toFixed(2)} ${y.toFixed(2)}`
  const path = run => `M${run.map(at).join(' L')}`
  return {
    // A lone day has no segment. A tiny one makes the round cap draw a dot.
    line: runs.map(run => run.length > 1 ? path(run) : `${path(run)} h.01`).join(' '),
    area: runs.filter(run => run.length > 1)
      .map(run => `${path(run)} L${run[run.length - 1][0].toFixed(2)} ${base} L${run[0][0].toFixed(2)} ${base} Z`).join(' '),
    max,
  }
}

/** The service sends a 0–1 ratio. Unknown stays unknown. */
export function sharePercent(value) {
  return known(value) && value <= 1 ? value * 100 : null
}

export function safeHttpUrl(value) {
  try {
    const url = new URL(String(value ?? ''))
    return url.protocol === 'https:' || url.protocol === 'http:' ? url.href : undefined
  } catch {
    return undefined
  }
}
