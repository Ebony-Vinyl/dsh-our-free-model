// Standalone read model. Only the aggregate is exposed to the browser.
// In particular, these endpoints do not return hashed account/model keys.
import { HEALTH_KINDS, healthId } from '../../src/account-health.js'
import { dayKey } from '../../src/store.js'
import { buildStats } from '../../src/core/stats.js'
import { normalizeEacDisplayId, pausedModel, pausedProvider } from '../../src/eac-compat.js'

const valid = n => Number.isSafeInteger(n) && n > 0
function merge(hist, counts) {
  for (const [key, n] of Object.entries(counts ?? {})) {
    const ms = Number(key)
    if (Number.isInteger(ms) && ms >= 0 && ms <= 3600000 && valid(n)) hist.set(ms, (hist.get(ms) ?? 0) + n)
  }
}
function percentile(hist, p) {
  let rank = Math.ceil([...hist.values()].reduce((sum, n) => sum + n, 0) * p)
  for (const [ms, n] of [...hist].sort(([a], [b]) => a - b)) {
    rank -= n
    if (rank <= 0) return ms
  }
  return null
}
function* rows(stats, period, now) {
  const today = new Date(now)
  today.setHours(12, 0, 0, 0)
  for (let i = 0; i < period; i++) {
    const byKey = stats?.days?.[dayKey(today)]?.health ?? {}
    for (const row of Object.values(byKey)) {
      if (valid(row?.calls) && valid(row.at) && typeof row.account === 'string' && typeof row.target === 'string') yield row
    }
    today.setDate(today.getDate() - 1)
  }
}
function reduceRows(samples, now) {
  const failures = {}, latest = new Map(), first = new Map(), total = new Map()
  let calls = 0, failed = 0
  for (const row of samples) {
    calls += row.calls
    for (const code of HEALTH_KINDS) {
      const count = row.failures?.[code]
      if (!valid(count)) continue
      failed += count
      failures[code] = (failures[code] ?? 0) + count
    }
    merge(first, row.first)
    merge(total, row.total)
    const key = row.account + row.target
    if (!latest.has(key) || latest.get(key).at < row.at) latest.set(key, row)
  }
  if (!calls || failed > calls) return null
  // Do not confuse fallback advice with an actual pool mark or open circuit.
  const deadlines = [...latest.values()].filter(row => row.enforced === true && valid(row.cooldownUntil)
    && row.cooldownUntil > now && row.cooldownUntil <= 8640000000000000).map(row => row.cooldownUntil)
  return {
    calls, failed, failures, successPercent: Math.round(1000 * (calls - failed) / calls) / 10,
    firstP50: percentile(first, .5), firstP95: percentile(first, .95),
    totalP50: percentile(total, .5), totalP95: percentile(total, .95),
    cooling: deadlines.length, cooldownUntil: deadlines.length ? Math.max(...deadlines) : null,
  }
}

export function summarizeHealth(stats, period, now = Date.now()) {
  return reduceRows(rows(stats, period, now), now)
}

// A model can outlive its catalog entry in lifetime totals, day buckets
// and recent failures. Keep its counts without rewriting the stored history.
function historyRow(row) {
  const model = normalizeEacDisplayId(row.model)
  const paused = pausedModel(model)
  const name = paused ? model : normalizeEacDisplayId(row.name)
  if (!paused && model === row.model && name === row.name) return row
  const entry = { ...row, model }
  if (row.name !== undefined) entry.name = name
  if (paused) entry.paused = true
  return entry
}

export function usageWithHealth(stats, catalog, now = Date.now()) {
  const view = buildStats(stats, catalog)
  return {
    ...view,
    models: view.models.map(historyRow),
    samples: view.samples.map(historyRow),
    days: view.days.map(day => ({ ...day, models: day.models.map(historyRow) })),
    health: Object.fromEntries([7, 14, 30].map(days => [days, summarizeHealth(stats, days, now)])),
  }
}

// A quota-only subscription has no model list and is still eligible. Do not
// infer availability from a model basename shared with an independent lane.
const activeModel = model => !pausedModel(model)
function activeWindows(account) {
  const { models, quota } = account
  if (pausedProvider(account.provider) || !Array.isArray(quota?.windows)
    || (Array.isArray(models) && models.length && !models.some(activeModel))) return []
  return quota.windows.filter(window => activeModel(window?.model) && activeModel(window?.id))
}

export function visibleAccounts(accounts) {
  return accounts.filter(account => !pausedProvider(account.provider)).map(account => {
    const { models, quota } = account
    return {
      ...account,
      ...(Array.isArray(models) ? { models: models.filter(activeModel) } : {}),
      ...(Array.isArray(quota?.windows) ? { quota: { ...quota, windows: activeWindows(account) } } : {}),
    }
  })
}

const MINUTE = 60000
const HISTORY_MS = 60 * MINUTE
const FRESH_MS = 15 * MINUTE
function* readings(account) {
  const quota = account?.quota
  const at = Date.parse(quota?.checkedAt)
  if (!account?.id || !account.provider || !['ok', 'available'].includes(quota?.status)
    || !valid(at)) return
  for (const window of activeWindows(account)) {
    const remaining = window?.remainingPercent
    const resetAt = Date.parse(window?.resetsAt)
    if (!window?.id || !(remaining >= 0 && remaining <= 100) || !Number.isFinite(remaining) || !(resetAt > at)) continue
    yield { key: healthId('window', account.provider, account.id, window.id, window.model ?? ''), remaining, at, resetAt }
  }
}

// No new upstream polling. Retain just two numeric snapshots per window.
// A rapid series of manual refreshes must not displace the useful baseline.
export function observeQuota(stats, account) {
  const next = { ...stats.get().quotaHistory }
  let changed = false
  for (const { key, at, resetAt, remaining } of readings(account)) {
    const last = next[key]
    if (last?.at >= at) continue
    const previous = last && at - last.at <= HISTORY_MS && Math.abs(last.resetAt - resetAt) <= 1000
      && last.remaining >= remaining
      ? (at - last.at < MINUTE && last.previous && at - last.previous.at <= HISTORY_MS
          ? last.previous : { at: last.at, remaining: last.remaining })
      : undefined
    delete next[key]
    next[key] = { at, remaining, resetAt, previous }
    changed = true
  }
  if (changed) stats.update({ quotaHistory: Object.fromEntries(Object.entries(next).slice(-256)) })
}

// Use the earliest draining window. Never extrapolate beyond the reset or
// infer a subscription's quota from tokens or from a different account.
export function quotaForecast(account, stats, now = Date.now()) {
  let best
  for (const { key, at, remaining, resetAt } of readings(account)) {
    const row = stats?.quotaHistory?.[key]
    const prior = row?.previous
    if (row?.at !== at || row.remaining !== remaining || row.resetAt !== resetAt || !valid(prior?.at)
      || !Number.isFinite(prior.remaining) || prior.remaining > 100 || prior.remaining <= remaining
      || at > now || now - at > FRESH_MS || resetAt <= now || at - prior.at < MINUTE || at - prior.at > HISTORY_MS) continue
    const eta = at + Math.round(remaining * (at - prior.at) / (prior.remaining - remaining))
    if (eta < now && remaining > 0) continue
    const depletedAt = eta < resetAt ? eta : null
    const candidate = { depletedAt, resetAt, validUntil: Math.min(at + FRESH_MS, resetAt) }
    if (!best || (depletedAt ?? Infinity) < (best.depletedAt ?? Infinity)) best = candidate
  }
  return best ?? null
}

// Scope comes from the management route, never from request data. A
// channel account and a subscription can have the same provider and id.
export function accountsWithHealth(accounts, stats, now = Date.now(), scope = 'subscription') {
  const byAccount = new Map()
  for (const row of rows(stats, 7, now)) {
    if (!byAccount.has(row.account)) byAccount.set(row.account, [])
    byAccount.get(row.account).push(row)
  }
  return visibleAccounts(accounts).map(account => {
    const id = healthId(scope, account.provider, account.id)
    const health = reduceRows(byAccount.get(id) ?? [], now)
    if (scope === 'channel') return { ...account, health }
    return { ...account, health, forecast: quotaForecast(account, stats, now) }
  })
}
