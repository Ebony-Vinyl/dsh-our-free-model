/**
 * The leaderboard's calendar is always Asia/Shanghai (UTC+8), independent of
 * the machine that produced the usage. China has no DST, so a fixed offset is
 * exact and avoids relying on the host's tz database.
 */

const DAY_MS = 86_400_000
const OFFSET_MS = 8 * 3_600_000

export const OFM_TIME_ZONE = 'Asia/Shanghai'
export const LEADERBOARD_PERIODS = Object.freeze(['today', 'yesterday', 'week', 'month', 'all'])

export function isDay(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false
  const parsed = Date.parse(`${value}T00:00:00Z`)
  return Number.isFinite(parsed) && new Date(parsed).toISOString().slice(0, 10) === value
}

export function utc8Day(at = Date.now()) {
  return new Date(at + OFFSET_MS).toISOString().slice(0, 10)
}

export function utc8DayStart(day) {
  if (!isDay(day)) return NaN
  return Date.parse(`${day}T00:00:00+08:00`)
}

export function shiftDay(day, count) {
  if (!isDay(day) || !Number.isSafeInteger(count)) return ''
  return new Date(Date.parse(`${day}T00:00:00Z`) + count * DAY_MS).toISOString().slice(0, 10)
}

export function weekday(day) {
  if (!isDay(day)) return -1
  return new Date(`${day}T00:00:00Z`).getUTCDay()
}

export function periodStartDay(period, now = Date.now()) {
  const today = utc8Day(now)
  if (period === 'today') return today
  if (period === 'yesterday') return shiftDay(today, -1)
  if (period === 'week') return shiftDay(today, -((weekday(today) + 6) % 7))
  if (period === 'month') return `${today.slice(0, 7)}-01`
  if (period === 'all') return null
  throw Object.assign(new Error(`unknown leaderboard period ${String(period)}`), { code: 'LEADERBOARD_PERIOD_INVALID' })
}

export function periodDays(period, now = Date.now()) {
  if (!LEADERBOARD_PERIODS.includes(period)) throw Object.assign(new Error('unknown leaderboard period'), { code: 'LEADERBOARD_PERIOD_INVALID' })
  if (period === 'all') return null
  const to = utc8Day(now)
  const from = periodStartDay(period, now)
  const days = []
  for (let day = from; day !== '' && day <= to; day = shiftDay(day, 1)) days.push(day)
  return days
}

export function periodRange(period, now = Date.now()) {
  const toDay = utc8Day(now)
  const fromDay = periodStartDay(period, now)
  return {
    fromDay,
    toDay,
    from: fromDay === null ? null : utc8DayStart(fromDay),
    to: utc8DayStart(toDay) + DAY_MS,
  }
}

export function daysInRange(fromDay, toDay) {
  if (!isDay(fromDay) || !isDay(toDay) || fromDay > toDay) return []
  const days = []
  for (let day = fromDay; day <= toDay; day = shiftDay(day, 1)) days.push(day)
  return days
}

/** Inclusive day count ending at `now`, used by the 30-day personal chart. */
export function trailingDays(count, now = Date.now()) {
  const to = utc8Day(now)
  const from = shiftDay(to, -(Math.max(1, count) - 1))
  return daysInRange(from, to)
}
