import { healthId } from './account-health.js'

export const QUOTA_CENTER_VERSION = 1
export const QUOTA_SOURCES = Object.freeze({
  OFFICIAL: 'official',
  LOCAL: 'local-ledger',
  ESTIMATED: 'estimated',
  UNKNOWN: 'unknown',
})
export const QUOTA_WINDOW_LABELS = Object.freeze({
  '5h': '5 小时',
  five_hour: '5 小时',
  seven_day: '每周',
  seven_day_fable: '每周 Fable',
  seven_day_opus: '每周 Opus',
  seven_day_sonnet: '每周 Sonnet',
  seven_day_oauth_apps: '每周 OAuth',
  daily: '每日',
  weekly: '每周',
  monthly: '每月',
  credits: '积分',
  balance: '余额',
  requests: '请求次数',
})
export const LEGACY_QUOTA_PROVIDERS = Object.freeze([
  'lobsterai', 'qoder', 'qodercn', 'trae', 'cline', 'loomy', 'raccoon',
  'minimax', 'minimaxintl', 'zcode', 'gemini', 'opencode',
])

const text = value => typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined
const number = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined
const integer = value => Number.isSafeInteger(value) && value >= 0 ? value : undefined
const time = value => {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value > 0) return value
  if (typeof value !== 'string' || value.trim() === '') return undefined
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined
}
const percent = value => {
  const parsed = number(value)
  return parsed === undefined ? undefined : Math.max(0, Math.min(100, parsed))
}
const clone = value => value === undefined ? undefined : structuredClone(value)
const accountKey = (kind, providerId, accountId) => healthId('quota', kind, providerId, accountId)

function windowFromPercent(id, value, { resetsAt, startsAt, endsAt, state = 'known' } = {}) {
  const remaining = percent(value)
  if (remaining === undefined) return null
  return {
    id: text(id) ?? 'window',
    label: QUOTA_WINDOW_LABELS[id] ?? text(id) ?? 'quota',
    unit: 'percent',
    currency: null,
    used: Math.max(0, 100 - remaining),
    limit: 100,
    remaining,
    remainingPercent: remaining,
    resetsAt: time(resetsAt) ?? null,
    startsAt: time(startsAt) ?? null,
    endsAt: time(endsAt) ?? null,
    state,
  }
}

function windowFromUsage(window) {
  if (!window || typeof window !== 'object') return null
  const id = text(window.id) ?? 'window'
  const unit = text(window.unit) ?? 'unknown'
  const used = number(window.used) ?? null
  const limit = number(window.limit) ?? null
  const remaining = number(window.remaining) ?? null
  const computed = remaining !== null && limit !== null && limit > 0
    ? Math.max(0, Math.min(100, (remaining / limit) * 100))
    : used !== null && limit !== null && limit > 0 ? Math.max(0, Math.min(100, 100 - (used / limit) * 100)) : null
  return {
    id,
    label: QUOTA_WINDOW_LABELS[id] ?? id,
    unit,
    currency: text(window.currency) ?? null,
    used,
    limit,
    remaining,
    remainingPercent: computed,
    resetsAt: time(window.resetsAt) ?? null,
    startsAt: time(window.startsAt) ?? null,
    endsAt: time(window.endsAt) ?? null,
    state: ['known', 'unknown', 'error'].includes(window.state) ? window.state : 'unknown',
    ...(window.error ? { error: { code: text(window.error.code) ?? 'QUOTA_WINDOW_ERROR', message: text(window.error.message) ?? 'quota window unavailable' } } : {}),
  }
}

function creditWindows(balance, now) {
  if (!balance || typeof balance !== 'object') return []
  return (Array.isArray(balance.packages) ? balance.packages : []).flatMap((item, index) => {
    if (!item || typeof item !== 'object' || item.active === false) return []
    const remaining = number(item.remaining)
    const limit = number(item.total)
    if (remaining === undefined && limit === undefined) return []
    const used = number(item.used) ?? (remaining !== undefined && limit !== undefined ? Math.max(0, limit - remaining) : null)
    return [{
      id: `credits:${text(item.name) ?? index}`,
      label: text(item.name) ?? 'credits',
      unit: text(item.unit) ?? 'credits',
      currency: null,
      used,
      limit: limit ?? null,
      remaining: remaining ?? null,
      remainingPercent: remaining !== undefined && limit !== undefined && limit > 0 ? Math.max(0, Math.min(100, remaining / limit * 100)) : null,
      resetsAt: time(item.deductionEndTime) ?? time(item.cycleEndTime) ?? null,
      startsAt: time(item.cycleStartTime) ?? null,
      endsAt: time(item.cycleEndTime) ?? null,
      state: 'known',
    }]
  }).slice(0, 64)
}

function sourceOf(kind, label, { fetchedAt, stale = false, error } = {}) {
  return {
    kind,
    label,
    fetchedAt: fetchedAt ?? null,
    stale: stale === true,
    ...(error ? { error } : {}),
  }
}

function emptyAccount({ kind, providerId, providerName, accountId, accountName, plan, state, source }) {
  return {
    key: accountKey(kind, providerId, accountId),
    provider: { id: providerId, name: providerName ?? providerId, kind },
    account: { id: accountId, name: accountName ?? accountId, plan: plan ?? null, state: state ?? 'unknown' },
    source,
    windows: [],
    credits: null,
    usage: null,
    observedAt: source?.fetchedAt ?? null,
    lastAttemptAt: Date.now(),
  }
}

export function normalizeSubscription(account, now = Date.now()) {
  const providerId = text(account?.provider)
  const accountId = text(account?.id)
  if (!providerId || !accountId) return null
  const quota = account.quota && typeof account.quota === 'object' ? account.quota : {}
  const checkedAt = time(quota.checkedAt) ?? now
  const windows = (Array.isArray(quota.windows) ? quota.windows : []).flatMap(window => {
    const row = windowFromPercent(window.id ?? window.model, window.remainingPercent, {
      resetsAt: window.resetsAt, startsAt: window.startsAt, endsAt: window.endsAt,
      state: ['known', 'unknown', 'error'].includes(window.state) ? window.state : 'known',
    })
    return row ? [row] : []
  })
  const error = text(quota.error) ?? text(account.error)
  const status = text(quota.status)
  const hasCredits = quota.balance && (number(quota.balance.amount) !== undefined || quota.balance.unlimited === true)
  const official = (windows.length > 0 || hasCredits) && (!error || ['ok', 'available'].includes(status))
  const source = sourceOf(official ? QUOTA_SOURCES.OFFICIAL : QUOTA_SOURCES.UNKNOWN,
    official ? '供应商官方额度' : '未获得官方额度', { fetchedAt: checkedAt, stale: Boolean(error), ...(error ? { error } : {}) })
  return {
    ...emptyAccount({
      kind: 'subscription', providerId, providerName: account.providerName ?? account.provider,
      accountId, accountName: account.nickname ?? account.name ?? account.label,
      plan: quota.plan ?? account.plan, state: account.enabled === false ? 'disabled' : error ? 'error' : 'ready', source,
    }),
    windows,
    credits: quota.balance && (number(quota.balance.amount) !== undefined || quota.balance.unlimited === true) ? {
      amount: number(quota.balance.amount) ?? null,
      unit: text(quota.balance.unit) ?? 'credits',
      available: quota.balance.available ?? null,
      unlimited: quota.balance.unlimited === true,
      source: QUOTA_SOURCES.OFFICIAL,
    } : null,
    observedAt: official ? checkedAt : null,
    lastAttemptAt: now,
  }
}

export function normalizeNative(accountRef, usage, { name, plan, state } = {}, now = Date.now()) {
  const providerId = text(accountRef?.providerId)
  const accountId = text(accountRef?.accountId)
  const packageId = text(accountRef?.packageId)
  if (!providerId || !accountId) return null
  const snapshot = usage && typeof usage === 'object' ? usage : {}
  const fetchedAt = time(snapshot.fetchedAt) ?? now
  const windows = (Array.isArray(snapshot.windows) ? snapshot.windows : []).flatMap(window => {
    const row = windowFromUsage(window)
    return row ? [row] : []
  })
  const credits = number(snapshot.credits)
  const error = snapshot.error?.message ?? snapshot.error
  const unknown = snapshot.state === 'unknown' || snapshot.state === 'error' || Boolean(error)
  const source = sourceOf(unknown ? QUOTA_SOURCES.UNKNOWN : QUOTA_SOURCES.OFFICIAL,
    unknown ? '原生渠道未返回额度' : '原生渠道官方额度',
    { fetchedAt, stale: unknown, ...(error ? { error: { code: text(snapshot.error?.code) ?? 'QUOTA_UNAVAILABLE', message: String(error).slice(0, 300) } } : {}) })
  return {
    ...emptyAccount({
      kind: 'native', providerId, providerName: name ?? providerId,
      accountId, accountName: name ? `${name} / ${accountId}` : accountId,
      plan: snapshot.plan ?? plan, state: state ?? (unknown ? 'unknown' : 'ready'), source,
    }),
    key: accountKey('native', providerId, accountId),
    windows,
    credits: credits === undefined ? null : { amount: credits, unit: 'credits', source: QUOTA_SOURCES.OFFICIAL },
    observedAt: unknown ? null : fetchedAt,
    lastAttemptAt: now,
    packageId: packageId ?? null,
  }
}

export function normalizeLegacy(providerId, row, { now = Date.now(), windowDays } = {}) {
  const accountId = text(row?.accountId) ?? text(row?.id)
  if (!providerId || !accountId) return null
  const balance = row?.balance && typeof row.balance === 'object' ? row.balance : null
  const windows = creditWindows(balance, now)
  const error = text(row?.error)
  const credits = number(balance?.total)
  const source = sourceOf(error || !balance ? QUOTA_SOURCES.UNKNOWN : QUOTA_SOURCES.OFFICIAL,
    error || !balance ? '经典渠道未返回额度' : '经典渠道官方余额',
    { fetchedAt: now, stale: Boolean(error), ...(error ? { error: { code: 'QUOTA_UNAVAILABLE', message: error.slice(0, 300) } } : {}) })
  return {
    ...emptyAccount({
      kind: 'channel', providerId, providerName: providerId,
      accountId, accountName: row.nickname ?? accountId, plan: row?.extra?.accountTier?.label ?? null,
      state: error ? 'error' : 'ready', source,
    }),
    key: accountKey('channel', providerId, accountId),
    windows,
    credits: credits === undefined ? null : { amount: credits, unit: text(balance?.packages?.[0]?.unit) ?? 'credits', source: QUOTA_SOURCES.OFFICIAL, ...(windowDays ? { windowDays } : {}) },
    observedAt: error || !balance ? null : now,
    lastAttemptAt: now,
  }
}

function mergeError(previous, error, now) {
  return {
    ...previous,
    source: sourceOf(previous.source?.kind ?? QUOTA_SOURCES.UNKNOWN, previous.source?.label ?? '额度暂不可用',
      { fetchedAt: previous.observedAt ?? previous.source?.fetchedAt, stale: true, error: { code: text(error?.code) ?? 'QUOTA_REFRESH_FAILED', message: String(error?.message ?? error).slice(0, 300) } }),
    lastAttemptAt: now,
    lastErrorAt: now,
  }
}

function historyPoint(account, now) {
  const windows = {}
  for (const window of account.windows ?? []) {
    if (window.remainingPercent !== null && window.remainingPercent !== undefined) windows[window.id] = Math.round(window.remainingPercent * 100) / 100
    else if (window.remaining !== null && window.remaining !== undefined) windows[window.id] = window.remaining
  }
  return {
    at: now,
    windows,
    credits: account.credits?.amount ?? null,
  }
}

function appendHistory(history, account, now) {
  if (!account?.key || account.observedAt === null) return history
  const rows = Array.isArray(history[account.key]) ? history[account.key] : []
  const last = rows.at(-1)
  if (last && now - last.at < 60_000) return history
  return { ...history, [account.key]: [...rows, historyPoint(account, now)].slice(-720) }
}

export function mergeQuotaAccount(previous, incoming, now = Date.now()) {
  if (!incoming) return previous ?? null
  if (incoming.observedAt === null || incoming.source?.stale === true) {
    if (!previous) return incoming
    return mergeError(previous, incoming.source?.error ?? { code: 'QUOTA_UNAVAILABLE' }, now)
  }
  return incoming
}

export function quotaAccountKey(account) {
  return account?.key ?? accountKey(account?.provider?.kind ?? 'unknown', account?.provider?.id ?? 'unknown', account?.account?.id ?? 'unknown')
}

function usageMaps(usage) {
  const byAccount = new Map(), byProvider = new Map()
  for (const provider of usage?.providers ?? []) {
    byProvider.set(provider.providerId, provider)
    for (const account of provider.accounts ?? []) {
      const id = account.accountRef?.accountId
      if (id) byAccount.set(`${provider.providerId}:${id}`, account)
    }
  }
  return { byAccount, byProvider }
}

function attachUsage(account, maps) {
  if (!account) return account
  const usage = maps.byAccount.get(`${account.provider.id}:${account.account.id}`)
    ?? maps.byProvider.get(account.provider.id)
  if (!usage) return { ...account, usage: null }
  return {
    ...account,
    usage: {
      source: QUOTA_SOURCES.LOCAL,
      calls: integer(usage.calls) ?? 0,
      input: integer(usage.tokens?.input) ?? 0,
      output: integer(usage.tokens?.output) ?? 0,
      total: integer(usage.tokens?.total) ?? 0,
      cacheRead: integer(usage.tokens?.cacheRead) ?? 0,
      cacheWrite: integer(usage.tokens?.cacheWrite) ?? 0,
      errors: integer(usage.errors) ?? 0,
    },
  }
}

function sumBy(items, keyOf, valueOf) {
  const groups = {}
  for (const item of items) {
    const key = keyOf(item)
    const value = valueOf(item)
    if (!key || value === null || value === undefined || !Number.isFinite(value)) continue
    groups[key] = (groups[key] ?? 0) + value
  }
  return Object.entries(groups).sort(([left], [right]) => left.localeCompare(right)).map(([unit, amount]) => ({ unit, amount: Math.round(amount * 1000) / 1000 }))
}

function rounded(value) {
  return Math.round(value * 1000) / 1000
}

export function evaluateAlerts(accounts, settings, now = Date.now()) {
  const thresholds = Array.isArray(settings?.thresholds) ? settings.thresholds.filter(value => Number.isFinite(value) && value >= 1 && value <= 100).sort((a, b) => b - a) : [50, 20, 10]
  const alerts = []
  for (const account of accounts) {
    const label = account.account.name
    if (account.source?.stale === true || account.source?.error) {
      alerts.push({ id: `error:${account.key}`, kind: 'query-error', severity: 'warning', accountKey: account.key, providerId: account.provider.id, accountId: account.account.id, message: `${label} 的额度查询失败` })
    }
    if (account.account.state === 'error' || account.account.state === 'disabled') {
      alerts.push({ id: `account:${account.key}`, kind: 'account-invalid', severity: 'critical', accountKey: account.key, providerId: account.provider.id, accountId: account.account.id, message: `${label} 当前不可用` })
    }
    for (const window of account.windows ?? []) {
      const remaining = window.remainingPercent
      if (remaining === null || remaining === undefined) continue
      // Thresholds are sorted high→low. The smallest one the reading falls
      // under is the level it actually reached; picking the first would label
      // every low reading with the highest threshold and never reach critical.
      const matched = thresholds.filter(value => remaining <= value)
      const threshold = matched.length ? Math.min(...matched) : undefined
      if (threshold !== undefined) alerts.push({
        id: `low:${account.key}:${window.id}:${threshold}`, kind: 'low-quota', severity: threshold <= 10 ? 'critical' : 'warning',
        accountKey: account.key, providerId: account.provider.id, accountId: account.account.id, windowId: window.id,
        threshold, remaining, message: `${label} 的${window.label}额度仅剩 ${Math.round(remaining)}%`,
      })
      if (window.resetsAt && window.resetsAt > now && window.resetsAt - now <= 24 * 3600_000) alerts.push({
        id: `reset:${account.key}:${window.id}`, kind: 'upcoming-reset', severity: 'info',
        accountKey: account.key, providerId: account.provider.id, accountId: account.account.id, windowId: window.id,
        resetsAt: window.resetsAt, message: `${label} 的${window.label}额度将在 24 小时内重置`,
      })
    }
  }
  return alerts.sort((left, right) => ({ critical: 0, warning: 1, info: 2 })[left.severity] - ({ critical: 0, warning: 1, info: 2 })[right.severity] || left.id.localeCompare(right.id)).slice(0, 200)
}

export function buildQuotaView({ accounts, history = {}, settings = {}, usage, now = Date.now() }) {
  const maps = usageMaps(usage)
  const rows = Object.values(accounts ?? {}).map(account => attachUsage(account, maps)).sort((left, right) =>
    left.provider.name.localeCompare(right.provider.name) || left.account.name.localeCompare(right.account.name))
  const providers = [...rows.reduce((grouped, account) => {
    const key = `${account.provider.kind}:${account.provider.id}`
    let provider = grouped.get(key)
    if (!provider) {
      provider = {
        key, id: account.provider.id, name: account.provider.name, kind: account.provider.kind,
        accounts: [], healthy: 0, abnormal: 0, nearExhaustion: 0, upcomingResets: 0,
        lastObservedAt: null,
      }
      grouped.set(key, provider)
    }
    provider.accounts.push(account)
    const exhausted = (account.windows ?? []).some(window => window.remainingPercent !== null && window.remainingPercent !== undefined && window.remainingPercent <= 0)
    if (account.account.state === 'ready' && account.source?.stale !== true && !exhausted) provider.healthy += 1
    if (['error', 'disabled', 'dead'].includes(account.account.state) || account.source?.error) provider.abnormal += 1
    if ((account.windows ?? []).some(window => window.remainingPercent !== null && window.remainingPercent !== undefined && window.remainingPercent <= 20 && window.remainingPercent > 0)) provider.nearExhaustion += 1
    provider.upcomingResets += (account.windows ?? []).filter(window => window.resetsAt && window.resetsAt > now && window.resetsAt - now <= 24 * 3600_000).length
    provider.lastObservedAt = Math.max(provider.lastObservedAt ?? 0, account.observedAt ?? 0, account.lastAttemptAt ?? 0) || null
    return grouped
  }, new Map()).values()].sort((left, right) => left.name.localeCompare(right.name))
  const healthy = rows.filter(row => row.account.state === 'ready' && row.source?.stale !== true
    && !(row.windows ?? []).some(window => window.remainingPercent !== null && window.remainingPercent !== undefined && window.remainingPercent <= 0)).length
  const abnormal = rows.filter(row => ['error', 'disabled', 'dead'].includes(row.account.state) || row.source?.error).length
  const nearExhaustion = rows.filter(row => (row.windows ?? []).some(window => window.remainingPercent !== null && window.remainingPercent !== undefined && window.remainingPercent <= 20 && window.remainingPercent > 0)).length
  const upcomingResets = rows.reduce((total, row) => total + (row.windows ?? []).filter(window => window.resetsAt && window.resetsAt > now && window.resetsAt - now <= 24 * 3600_000).length, 0)
  const availableQuota = sumBy(rows.flatMap(row => (row.windows ?? []).filter(window => !['percent', 'credit', 'credits'].includes(window.unit))), window => `${window.unit}${window.currency ? `:${window.currency}` : ''}`, window => window.remaining)
  const creditBalance = sumBy(rows.flatMap(row => row.credits ? [{ unit: row.credits.unit ?? 'credits', amount: row.credits.amount }] : []), row => row.unit, row => row.amount)
  const usageTotals = rows.reduce((totals, row) => {
    if (!row.usage) return totals
    totals.calls += row.usage.calls
    totals.input += row.usage.input
    totals.output += row.usage.output
    totals.total += row.usage.total
    return totals
  }, { calls: 0, input: 0, output: 0, total: 0 })
  const sources = {
    official: rows.filter(row => row.source?.kind === QUOTA_SOURCES.OFFICIAL).length,
    local: rows.filter(row => row.usage).length,
    unknown: rows.filter(row => !row.source || row.source.kind === QUOTA_SOURCES.UNKNOWN).length,
    stale: rows.filter(row => row.source?.stale === true).length,
  }
  return {
    version: QUOTA_CENTER_VERSION,
    generatedAt: now,
    updatedAt: rows.reduce((latest, row) => Math.max(latest, row.observedAt ?? 0, row.lastAttemptAt ?? 0), 0) || null,
    summary: {
      providers: new Set(rows.map(row => `${row.provider.kind}:${row.provider.id}`)).size,
      accounts: rows.length,
      healthy,
      abnormal,
      nearExhaustion,
      upcomingResets,
      availableQuota,
      credits: creditBalance,
      localUsage: { ...usageTotals, source: QUOTA_SOURCES.LOCAL },
      sources,
    },
    settings: {
      autoRefreshMinutes: integer(settings.autoRefreshMinutes) ?? 0,
      thresholds: Array.isArray(settings.thresholds)
        ? [...new Set(settings.thresholds.map(Number).filter(value => Number.isFinite(value) && value >= 1 && value <= 100))].sort((a, b) => b - a)
        : [50, 20, 10],
      alerts: settings.alerts !== false,
    },
    accounts: rows.map(row => ({
      ...row,
      history: Array.isArray(history[row.key]) ? history[row.key] : [],
    })),
    providers,
    alerts: settings.alerts === false ? [] : evaluateAlerts(rows, settings, now),
  }
}

function boundSignal(signal, timeoutMs) {
  const timeout = AbortSignal.timeout(timeoutMs)
  return signal ? AbortSignal.any([signal, timeout]) : timeout
}

async function mapLimit(items, limit, task) {
  const results = new Array(items.length)
  let index = 0
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (true) {
      const current = index++
      if (current >= items.length) return
      results[current] = await task(items[current], current)
    }
  })
  await Promise.all(workers)
  return results
}

function rpcValue(result) {
  if (!result || result.ok !== true) throw Object.assign(new Error(result?.error?.message ?? 'CHANNEL_RPC_FAILED'), { code: result?.error?.code ?? 'CHANNEL_RPC_FAILED' })
  return result.value
}

export function createQuotaCenter({ stores, subscriptions, nativeCandidate, channels, usageReadModel, logger = console, now = Date.now } = {}) {
  let timer
  let running
  let memory = {
    quotaCenter: {
      version: QUOTA_CENTER_VERSION, updatedAt: 0, lastRefreshAt: 0,
      settings: { autoRefreshMinutes: 0, thresholds: [50, 20, 10], alerts: true },
      accounts: {}, history: {},
    },
  }
  const stats = stores?.stats && typeof stores.stats.get === 'function' ? stores.stats
    : stores && typeof stores.get === 'function' ? stores
      : {
          get: () => memory,
          update: patch => { memory = { ...memory, ...structuredClone(patch) }; return memory },
        }
  const state = () => stats.get().quotaCenter ?? {}
  const settings = () => state().settings ?? { autoRefreshMinutes: 0, thresholds: [50, 20, 10], alerts: true }
  const save = patch => {
    const current = state()
    stats.update({
      quotaCenter: {
        version: QUOTA_CENTER_VERSION,
        settings: settings(),
        accounts: current.accounts ?? {},
        history: current.history ?? {},
        updatedAt: current.updatedAt ?? 0,
        lastRefreshAt: current.lastRefreshAt ?? 0,
        ...patch,
      },
    })
  }
  const apply = (incoming, at) => {
    const current = state()
    const accounts = { ...(current.accounts ?? {}) }
    let history = { ...(current.history ?? {}) }
    for (const account of incoming) {
      if (!account?.key) continue
      accounts[account.key] = mergeQuotaAccount(accounts[account.key], account, at)
      history = appendHistory(history, accounts[account.key], at)
    }
    save({ accounts, history, updatedAt: at, lastRefreshAt: at })
  }
  const collectSubscriptions = async signal => {
    if (!subscriptions) return []
    let rows = subscriptions.list()
    if (typeof subscriptions.refreshQuota === 'function') {
      const candidates = rows.filter(row => row.enabled !== false && row.refreshable !== false && row.quota?.refreshable !== false)
      await mapLimit(candidates, 2, async row => {
        try { await subscriptions.refreshQuota({ id: row.id, signal: boundSignal(signal, 20_000) }) } catch (error) { logger.warn?.(`our-free-model: subscription quota refresh failed for ${row.id} (${error?.code ?? error?.message ?? 'QUOTA_REFRESH_FAILED'})`) }
      })
      rows = subscriptions.list()
    }
    return rows.map(row => normalizeSubscription(row, now())).filter(Boolean)
  }
  const collectNative = async signal => {
    if (!nativeCandidate) return []
    const candidate = await Promise.resolve(nativeCandidate)
    const listed = await candidate.dispatch({ method: 'channels.list', params: {} }, { signal: boundSignal(signal, 20_000) })
    const channels = Array.isArray(listed?.channels) ? listed.channels : []
    const jobs = channels.flatMap(channel => (Array.isArray(channel.accounts) ? channel.accounts : []).map(account => ({ channel, account })))
    return (await mapLimit(jobs, 4, async ({ channel, account }) => {
      if (account?.enabled === false || !['ready', 'expired'].includes(account?.state)) return null
      const accountRef = account.accountRef ?? { packageId: channel.packageId, providerId: channel.providerId, accountId: account.id }
      try {
        const usage = await candidate.dispatch({
          packageId: channel.packageId, providerId: channel.providerId,
          method: 'usage.read', params: { accountRef },
        }, { signal: boundSignal(signal, 25_000) })
        return normalizeNative(accountRef, usage, { name: channel.name, plan: account.plan, state: account.state }, now())
      } catch (error) {
        const previous = state().accounts?.[accountKey('native', channel.providerId, account.id)]
        return previous ? mergeError(previous, error, now()) : normalizeNative(accountRef, { state: 'error', error: { code: error?.code ?? 'USAGE_READ_FAILED', message: String(error?.message ?? error) } }, { name: channel.name, state: 'error' }, now())
      }
    })).filter(Boolean)
  }
  const collectLegacy = async signal => {
    if (!channels) return []
    return (await mapLimit(LEGACY_QUOTA_PROVIDERS, 2, async provider => {
      try {
        const value = rpcValue(await channels.rpc({ method: 'credits.balances', payload: { provider } }, boundSignal(signal, 25_000)))
        return (Array.isArray(value.accounts) ? value.accounts : []).map(row => normalizeLegacy(provider, row, { now: now(), windowDays: value.windowDays })).filter(Boolean)
      } catch (error) {
        logger.warn?.(`our-free-model: classic channel quota unavailable for ${provider} (${error?.code ?? 'QUOTA_UNAVAILABLE'})`)
        const known = Object.values(state().accounts ?? {}).filter(account => account?.provider?.kind === 'channel' && account?.provider?.id === provider)
        return known.map(previous => mergeError(previous, error, now()))
      }
    })).flat()
  }
  const refresh = async ({ signal, includeSubscriptions = true, includeNative = true, includeLegacy = true } = {}) => {
    if (running) return running
    const at = now()
    running = (async () => {
      const groups = await Promise.allSettled([
        includeSubscriptions ? collectSubscriptions(signal) : [],
        includeNative ? collectNative(signal) : [],
        includeLegacy ? collectLegacy(signal) : [],
      ])
      const incoming = groups.flatMap(result => result.status === 'fulfilled' ? result.value : [])
      apply(incoming, at)
      return incoming
    })().finally(() => { running = undefined })
    return running
  }
  const view = async () => {
    let usage
    try { usage = await usageReadModel?.query?.({ period: '30d' }) } catch { usage = undefined }
    const current = now()
    const day = date => {
      const value = new Date(date)
      return `${value.getFullYear()}-${String(value.getMonth() + 1).padStart(2, '0')}-${String(value.getDate()).padStart(2, '0')}`
    }
    const days = stats.get().days ?? {}
    const sum = count => {
      let total = 0
      for (let offset = 0; offset < count; offset += 1) {
        const key = day(current - offset * 86400000)
        total += Number(days[key]?.total) || 0
      }
      return total
    }
    const result = buildQuotaView({ accounts: state().accounts ?? {}, history: state().history ?? {}, settings: settings(), usage, now: current })
    result.summary.localUsage.week = sum(7)
    result.summary.localUsage.month = sum(30)
    return result
  }
  const setSettings = patch => {
    const current = settings()
    const next = { ...current }
    if (patch?.autoRefreshMinutes !== undefined) {
      const minutes = Number(patch.autoRefreshMinutes)
      next.autoRefreshMinutes = Number.isFinite(minutes) && minutes >= 0 && minutes <= 1440 ? Math.trunc(minutes) : 0
    }
    if (patch?.thresholds !== undefined) {
      if (!Array.isArray(patch.thresholds) || patch.thresholds.length > 8) throw Object.assign(new Error('thresholds must be an array of at most 8 percentages'), { code: 'QUOTA_SETTINGS_INVALID', statusCode: 400 })
      next.thresholds = [...new Set(patch.thresholds.map(Number).filter(value => Number.isFinite(value) && value >= 1 && value <= 100))].sort((a, b) => b - a)
    }
    if (patch?.alerts !== undefined) next.alerts = patch.alerts === true
    save({ settings: next })
    schedule()
    return next
  }
  const schedule = () => {
    clearInterval(timer)
    timer = undefined
    const minutes = settings().autoRefreshMinutes
    if (!Number.isFinite(minutes) || minutes <= 0) return
    timer = setInterval(() => { void refresh().catch(error => logger.warn?.(`our-free-model: automatic quota refresh failed (${error?.code ?? 'QUOTA_REFRESH_FAILED'})`)) }, Math.max(1, minutes) * 60_000)
    timer.unref?.()
  }
  schedule()
  return {
    view,
    refresh,
    settings: () => settings(),
    setSettings,
    close() { clearInterval(timer); timer = undefined },
  }
}
