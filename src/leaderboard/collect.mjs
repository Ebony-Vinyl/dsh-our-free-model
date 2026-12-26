/**
 * Local personal summary only. The leaderboard itself is counted server-side
 * from EAC/Sub2API keys; this module never uploads anything.
 */

import { channelFor, dimension, parseModelIdentity, providerFor } from './dimensions.mjs'
import { periodDays, trailingDays } from './time.mjs'

const count = value => Number.isFinite(value) && value >= 0 ? Math.trunc(value) : 0
const cloneRow = row => ({
  model: row.model,
  provider: row.provider,
  channel: row.channel,
  input: count(row.input),
  output: count(row.output),
  calls: count(row.calls),
  failed: Math.min(count(row.calls), count(row.failed)),
  unknownCalls: Math.min(count(row.calls), count(row.unknownCalls)),
})

function merge(rows, row) {
  const key = `${row.model}\u0000${row.provider}\u0000${row.channel}`
  const current = rows.get(key)
  if (current === undefined) rows.set(key, cloneRow(row))
  else {
    current.input += count(row.input)
    current.output += count(row.output)
    current.calls += count(row.calls)
    current.failed = Math.min(current.calls, current.failed + count(row.failed))
    current.unknownCalls = Math.min(current.calls, current.unknownCalls + count(row.unknownCalls))
  }
}

function breakdownRows(bucket) {
  const rows = new Map()
  for (const row of Object.values(bucket.breakdown ?? {})) {
    if (row === null || typeof row !== 'object' || count(row.calls) === 0) continue
    merge(rows, {
      model: dimension(row.model), provider: dimension(row.provider), channel: dimension(row.channel),
      input: row.input, output: row.output, calls: row.calls, failed: row.failed, unknownCalls: row.unknownCalls,
    })
  }
  return rows
}

/**
 * Older rows were written before the ledger carried a channel. Attribute the
 * account slice to its provider and leave the channel explicitly unknown; the
 * remainder keeps the model-id-derived channel (extension/subscription) when
 * there is one. Nothing is silently assigned to a guess.
 */
function derivedRows(bucket) {
  const rows = new Map()
  const remaining = new Map(Object.entries(bucket.models ?? {}).map(([model, row]) => [model, {
    input: count(row.input), output: count(row.output), calls: count(row.calls),
    failed: count(row.failed), unknownCalls: count(row.unknownTokenCalls),
  }]))
  for (const entry of Object.values(bucket.accountModels ?? {})) {
    const accountRef = entry?.accountRef
    if (accountRef === null || typeof accountRef !== 'object') continue
    for (const [model, row] of Object.entries(entry.models ?? {})) {
      const rest = remaining.get(model)
      const calls = count(row.calls)
      if (rest === undefined || calls === 0 || calls > rest.calls) continue
      merge(rows, {
        model: dimension(model), provider: providerFor(model, accountRef),
        channel: channelFor(model, row.channel),
        input: row.input, output: row.output, calls, failed: row.failed, unknownCalls: row.unknownTokenCalls,
      })
      rest.input = Math.max(0, rest.input - count(row.input))
      rest.output = Math.max(0, rest.output - count(row.output))
      rest.calls = Math.max(0, rest.calls - calls)
      rest.failed = Math.max(0, rest.failed - count(row.failed))
      rest.unknownCalls = Math.max(0, rest.unknownCalls - count(row.unknownTokenCalls))
    }
  }
  for (const [model, row] of remaining) {
    if (row.calls === 0) continue
    const identity = parseModelIdentity(model)
    merge(rows, {
      model: identity.model, provider: identity.provider, channel: identity.channel,
      input: row.input, output: row.output, calls: row.calls, failed: row.failed, unknownCalls: row.unknownCalls,
    })
  }
  return rows
}

function bucketRows(bucket) {
  const broken = breakdownRows(bucket)
  return broken.size > 0 ? broken : derivedRows(bucket)
}

export function ledgerDays(stats) {
  const local = stats?.days !== null && typeof stats?.days === 'object' ? stats.days : {}
  return {
    get(day) {
      const fallback = local[day]
      return fallback === undefined ? undefined : { bucket: fallback, trusted: false }
    },
  }
}

function totalsOf(rows) {
  let input = 0, output = 0, calls = 0, failed = 0, unknownCalls = 0
  for (const row of rows.values()) {
    input += row.input; output += row.output; calls += row.calls
    failed += row.failed; unknownCalls += row.unknownCalls
  }
  return { tokens: input + output, input, output, calls, failed, unknownCalls }
}

function add(target, row) {
  target.tokens += row.tokens
  target.input += row.input
  target.output += row.output
  target.calls += row.calls
  target.failed += row.failed
  target.unknownCalls += row.unknownCalls
  return target
}

function emptyTotals() {
  return { tokens: 0, input: 0, output: 0, calls: 0, failed: 0, unknownCalls: 0 }
}

/**
 * Personal history is read from the existing local usage ledger. It is
 * intentionally independent of consent: viewing one's own usage never requires
 * publishing it.
 */
export function personalStats(stats, now = Date.now()) {
  const source = ledgerDays(stats)
  const windowDays = trailingDays(30, now)
  const today = windowDays[windowDays.length - 1]
  const week = new Set(periodDays('week', now))
  const month = new Set(periodDays('month', now))
  const totals = { today: emptyTotals(), week: emptyTotals(), month: emptyTotals(), all: emptyTotals() }
  const daily = new Map(windowDays.map(day => [day, emptyTotals()]))
  const models = new Map()
  const channels = new Map()
  let trustedDays = true
  let any = false

  const allDays = Object.keys(stats?.days ?? {})
  for (const day of [...new Set(allDays)].sort()) {
    const entry = source.get(day)
    if (entry === undefined) continue
    if (!entry.trusted) trustedDays = false
    const rows = bucketRows(entry.bucket)
    if (rows.size === 0) continue
    any = true
    const value = totalsOf(rows)
    add(totals.all, value)
    if (day === today) add(totals.today, value)
    if (week.has(day)) add(totals.week, value)
    if (month.has(day)) add(totals.month, value)
    if (daily.has(day)) add(daily.get(day), value)
    if (windowDays.includes(day)) {
      for (const row of rows.values()) {
        const model = models.get(row.model) ?? { name: row.model, tokens: 0, input: 0, output: 0, calls: 0, failed: 0 }
        model.tokens += row.input + row.output; model.input += row.input; model.output += row.output
        model.calls += row.calls; model.failed += row.failed
        models.set(row.model, model)
        const channel = channels.get(row.channel) ?? { name: row.channel, tokens: 0, calls: 0 }
        channel.tokens += row.input + row.output; channel.calls += row.calls
        channels.set(row.channel, channel)
      }
    }
  }

  const modelRows = [...models.values()].sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name))
  const channelRows = [...channels.values()].sort((a, b) => b.tokens - a.tokens || a.name.localeCompare(b.name))
  const modelTotal = modelRows.reduce((sum, row) => sum + row.tokens, 0)
  const channelTotal = channelRows.reduce((sum, row) => sum + row.tokens, 0)
  const top = row => row === undefined ? null : { name: row.name, tokens: row.tokens, calls: row.calls }

  return {
    asOf: now,
    timeZone: 'Asia/Shanghai',
    trustedDays: trustedDays && any,
    totals: {
      today: { tokens: totals.today.tokens, requests: totals.today.calls },
      week: { tokens: totals.week.tokens, requests: totals.week.calls },
      month: { tokens: totals.month.tokens, requests: totals.month.calls },
      all: { tokens: totals.all.tokens, requests: totals.all.calls },
    },
    success: {
      calls: totals.all.calls,
      failed: totals.all.failed,
      rate: totals.all.calls === 0 ? null : Math.max(0, Math.min(1, (totals.all.calls - totals.all.failed) / totals.all.calls)),
    },
    topModel: top(modelRows[0]),
    topChannel: top(channelRows[0]),
    days: windowDays.map(day => {
      const row = daily.get(day)
      return { day, tokens: row.tokens, input: row.input, output: row.output, calls: row.calls }
    }),
    models: modelRows.slice(0, 12).map(row => ({
      ...row, share: modelTotal === 0 ? 0 : row.tokens / modelTotal,
    })),
    channels: channelRows.slice(0, 8).map(row => ({
      ...row, share: channelTotal === 0 ? 0 : row.tokens / channelTotal,
    })),
    unknownCalls: totals.all.unknownCalls,
  }
}
