import { dayKey } from '../store.js'

const fail = code => { throw Object.assign(new Error(code), { code }) }
const count = value => Number.isFinite(value) && value >= 0 ? value : 0
const empty = () => ({ calls: 0, errors: 0, tokens: { input: 0, output: 0, reasoning: 0, total: 0, cacheRead: 0, cacheWrite: 0, unknownCalls: 0 }, costs: [], unknownCostCalls: 0 })
const refOf = value => value && ['packageId', 'providerId', 'accountId'].every(key => typeof value[key] === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value[key])) ? Object.fromEntries(['packageId', 'providerId', 'accountId'].map(key => [key, value[key]])) : null
function totalsOf(row) {
  const calls = count(row.calls), input = count(row.input), output = count(row.output)
  const costs = Object.entries(row.costs ?? {}).filter(([currency, amount]) => /^[A-Z]{3}$/.test(currency) && Number.isFinite(amount) && amount >= 0).map(([currency, amount]) => ({ currency, amount }))
  return { calls, errors: Math.min(calls, count(row.failed)), tokens: { input, output, reasoning: count(row.reasoning), total: input + output, cacheRead: count(row.cacheRead), cacheWrite: count(row.cacheWrite), unknownCalls: Math.min(calls, row.unknownTokenCalls === undefined ? calls : count(row.unknownTokenCalls)) }, costs, unknownCostCalls: Math.min(calls, row.unknownCostCalls === undefined ? calls : count(row.unknownCostCalls)) }
}
function add(target, row, factor = 1) {
  for (const key of ['calls', 'errors', 'unknownCostCalls']) target[key] = Math.max(0, target[key] + factor * row[key])
  for (const key of Object.keys(target.tokens)) target.tokens[key] = Math.max(0, target.tokens[key] + factor * row.tokens[key])
  for (const cost of row.costs) {
    const existing = target.costs.find(value => value.currency === cost.currency)
    if (existing) existing.amount = Math.max(0, existing.amount + factor * cost.amount)
    else if (factor > 0) target.costs.push({ ...cost })
  }
  return target
}
function identity(modelId, catalog) {
  const native = /^subscription:native:([^:]+):([^:]+):(.+)$/.exec(modelId)
  if (native) { try { return { providerId: decodeURIComponent(native[2]), modelId: decodeURIComponent(native[3]), name: catalog.get(modelId)?.name ?? decodeURIComponent(native[3]) } } catch {} }
  const row = catalog.get(modelId), provider = row?.providerId ?? row?.subscriptionProvider ?? row?.channel
  return { providerId: typeof provider === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(provider) ? provider : 'unknown', modelId, name: row?.name ?? modelId }
}

/** Read existing daily aggregates. Historical rows with no account remain
 * explicitly unassigned instead of being distributed across current accounts. */
export function createUsageReadModel({ stats, catalog = () => [], clock = Date.now } = {}) {
  return { async query(input, { signal } = {}) {
    if (signal?.aborted) fail('CANCELLED')
    if (!input || Object.keys(input).some(key => key !== 'period') || !['today', '7d', '30d'].includes(input.period)) fail('USAGE_QUERY_INVALID')
    if (typeof stats?.get !== 'function') fail('USAGE_READ_MODEL_UNAVAILABLE')
    const asOf = clock(), from = new Date(asOf)
    from.setHours(0, 0, 0, 0); from.setDate(from.getDate() - ({ today: 0, '7d': 6, '30d': 29 })[input.period])
    const firstDay = dayKey(from.getTime()), lastDay = dayKey(asOf), source = stats.get()
    const names = new Map((catalog() ?? []).map(row => [row.id, row])), providers = new Map(), models = new Map(), totals = empty()
    const append = (id, accountRef, value) => {
      const providerId = accountRef?.providerId ?? id.providerId
      let provider = providers.get(providerId)
      if (!provider) { provider = { providerId, name: providerId, ...empty(), accounts: new Map() }; providers.set(providerId, provider) }
      const key = accountRef ? JSON.stringify(accountRef) : 'unknown'
      let account = provider.accounts.get(key)
      if (!account) { account = { accountRef, label: accountRef ? accountRef.accountId : 'Unknown account', ...empty(), models: new Map() }; provider.accounts.set(key, account) }
      const modelKey = id.modelId
      let model = account.models.get(modelKey)
      if (!model) { model = { modelId: modelKey, name: id.name, ...empty() }; account.models.set(modelKey, model) }
      add(model, value); add(account, value); add(provider, value)
    }
    for (const [day, bucket] of Object.entries(source.days ?? {})) {
      if (day < firstDay || day > lastDay) continue
      if (signal?.aborted) fail('CANCELLED')
      const remaining = new Map()
      for (const [modelId, row] of Object.entries(bucket.models ?? {})) {
        const id = identity(modelId, names), value = totalsOf(row)
        remaining.set(modelId, structuredClone(value)); add(totals, value)
        let model = models.get(id.modelId)
        if (!model) { model = { modelId: id.modelId, name: id.name, ...empty() }; models.set(id.modelId, model) }
        add(model, value)
      }
      for (const entry of Object.values(bucket.accountModels ?? {})) {
        const ref = refOf(entry.accountRef)
        if (!ref) continue
        for (const [modelId, row] of Object.entries(entry.models ?? {})) {
          const rest = remaining.get(modelId), value = totalsOf(row)
          if (!rest || value.calls > rest.calls) continue
          append(identity(modelId, names), ref, value); add(rest, value, -1)
        }
      }
      for (const [modelId, value] of remaining) if (value.calls) append(identity(modelId, names), null, value)
    }
    const serialize = row => ({ ...row, ...(row.accounts ? { accounts: [...row.accounts.values()].map(serialize) } : {}), ...(row.models instanceof Map ? { models: [...row.models.values()] } : {}) })
    return { asOf, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, range: { from: from.getTime(), to: asOf }, totals, models: [...models.values()], providers: [...providers.values()].map(serialize) }
  } }
}
