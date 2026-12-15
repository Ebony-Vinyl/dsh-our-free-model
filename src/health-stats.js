import { dayKey } from './store.js'
import { createAccountHealth, HEALTH_KINDS } from './account-health.js'

// A bounded sparse latency histogram, never a list of requests. The bucket
// value is the inclusive upper bound in ms (within ~20% above 10 ms).
const DAY_ROWS = 256
const MAX_MS = 3600000
const validKey = value => typeof value === 'string' && /^[a-f0-9]{32}$/.test(value)
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : 0
const bins = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10]
while (bins.at(-1) < MAX_MS) bins.push(Math.min(MAX_MS, Math.ceil(bins.at(-1) * 1.2)))
function addTime(previous, ms) {
  const result = {}
  for (const bin of bins) if (count(previous?.[bin])) result[bin] = previous[bin]
  if (Number.isFinite(ms) && ms >= 0) {
    const bin = bins.find(n => n >= ms) ?? MAX_MS
    result[bin] = count(result[bin]) + 1
  }
  return result
}

export function recordAccountHealth(stats, sample) {
  if (!stats || !sample || !validKey(sample.account) || !validKey(sample.target)
    || !Number.isSafeInteger(sample.at) || sample.at < 0 || sample.at > 8640000000000000) return
  const { at, account, target } = sample
  const key = account + target
  const day = dayKey(at)
  const update = state => {
    const days = { ...state.days }
    const bucket = days[day] ?? {}
    const rows = { ...bucket.health }
    const old = rows[key]
    delete rows[key]
    const keys = Object.keys(rows)
    for (let i = 0; i <= keys.length - DAY_ROWS; i++) delete rows[keys[i]]
    const failures = {}
    for (const code of HEALTH_KINDS) if (count(old?.failures?.[code])) failures[code] = old.failures[code]
    const cancelled = sample.kind === 'cancelled'
    if (!cancelled && sample.kind !== 'ok') {
      const code = HEALTH_KINDS.includes(sample.kind) ? sample.kind : 'unknown'
      failures[code] = count(failures[code]) + 1
    }
    const recent = at >= count(old?.at) && !cancelled
    rows[key] = {
      account, target, at: recent ? at : count(old?.at), calls: count(old?.calls) + Number(!cancelled),
      cancelled: count(old?.cancelled) + Number(cancelled), failures,
      first: addTime(old?.first, cancelled ? undefined : sample.firstMs),
      total: addTime(old?.total, cancelled ? undefined : sample.elapsedMs),
      cooldownUntil: count(recent ? sample.cooldownUntil : old?.cooldownUntil),
      enforced: (recent ? sample.enforced : old?.enforced) === true,
      openUntil: count(recent ? sample.openUntil : old?.openUntil),
    }
    days[day] = { ...bucket, health: rows }
    const cutoff = new Date(at)
    cutoff.setDate(cutoff.getDate() - 29)
    const oldest = dayKey(cutoff)
    for (const [date, value] of Object.entries(days)) {
      if (date < oldest && value?.health) {
        days[date] = { ...value }
        delete days[date].health
      }
    }
    return { days }
  }
  // JsonStore.update coalesces writes without cloning the entire usage history.
  if (typeof stats.update === 'function' && typeof stats.get === 'function') stats.update(update(stats.get()))
  else stats.edit?.(state => ({ ...state, ...update(state) }))
}

export function healthForStats(stats, options) {
  return createAccountHealth({ ...options, emit: sample => recordAccountHealth(stats, sample) })
}
