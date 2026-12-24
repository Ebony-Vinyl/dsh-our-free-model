import { dayKey } from './store.js'
import { pausedEntry, pausedProvider } from './eac-compat.js'
import { createAccountHealth, HEALTH_KINDS, healthId } from './account-health.js'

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

// Health is a hint, never a reason to discard an otherwise usable member.
// Only the last two local dates can contain a fresh observation. Group by
// public model id and ignore a removed account's history when selecting.
export function routingHealth(stats, catalog, accounts, now = Date.now()) {
  const byTarget = new Map()
  const yesterday = new Date(now)
  yesterday.setDate(yesterday.getDate() - 1)
  for (const date of [dayKey(yesterday), dayKey(now)]) {
    for (const row of Object.values(stats?.days?.[date]?.health ?? {})) {
      if (!validKey(row?.account) || !validKey(row.target) || !count(row.calls) || !count(row.at) || row.at > now + 60_000) continue
      if (now - row.at > 15 * 60_000 && !(row.enforced && count(row.cooldownUntil) > now)) continue
      if (!byTarget.has(row.target)) byTarget.set(row.target, new Map())
      const latest = byTarget.get(row.target)
      if ((latest.get(row.account)?.at ?? 0) <= row.at) latest.set(row.account, row)
    }
  }
  const result = Object.create(null)
  if (!byTarget.size) return result
  const eligible = new Map()
  for (const account of accounts ?? []) {
    if (!account?.enabled || account.needsReauth || pausedProvider(account.provider)) continue
    if (!eligible.has(account.provider)) eligible.set(account.provider, new Set())
    eligible.get(account.provider).add(healthId('channel', account.provider, account.id))
  }
  for (const entry of catalog) {
    if ((!entry.accountChannel && !entry.subscriptionId) || pausedEntry(entry)) continue
    const known = byTarget.get(healthId(entry.id))
    if (!known) continue
    const ids = entry.accountChannel ? eligible.get(entry.accountProvider)
      : entry.nativeProvider ? new Set(known.keys())
        : new Set([healthId('subscription', entry.subscriptionProvider, entry.subscriptionId)])
    if (!ids?.size) continue
    const first = {}
    let calls = 0, failures = 0, blockedUntil = Infinity
    for (const id of ids) {
      const row = known.get(id)
      // A single cooling account must not bench a multi-account provider.
      blockedUntil = Math.min(blockedUntil, row?.enforced === true ? count(row.cooldownUntil) : 0)
      if (!row || now - row.at > 15 * 60_000) continue
      calls += Math.max(0, row.calls - count(row.failures?.client) - count(row.failures?.queue))
      for (const kind of HEALTH_KINDS) if (kind !== 'client' && kind !== 'queue') failures += count(row.failures?.[kind])
      for (const bin of bins) if (count(row.first?.[bin])) first[bin] = count(first[bin]) + row.first[bin]
    }
    // Coarse bands keep a single slow request or a few ms of jitter from
    // reordering a conversation. Caller errors aren't upstream failures.
    const observations = Object.values(first).reduce((sum, n) => sum + n, 0)
    const slow = observations >= 5 && Object.entries(first)
      .reduce((sum, [ms, n]) => sum + (Number(ms) >= 3000 ? n : 0), 0) > observations / 2
    const penalty = (calls >= 5 && failures / calls >= .2 ? 2 : 0) + Number(slow)
    if (blockedUntil > now || penalty) result[entry.id] = { blockedUntil: blockedUntil > now ? blockedUntil : 0, penalty }
  }
  return result
}
