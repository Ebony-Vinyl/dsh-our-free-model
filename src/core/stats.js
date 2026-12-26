import { MIN_DECODE_MS, isStoredRow, storedCount } from '../store.js'
import { describeSavingsTotal, emptySavings, savingsPercent } from '../token-saver.js'

const counterPresent = value => Number.isSafeInteger(value) && value >= 0

export function buildStats(stats, catalog) {
  const days = isStoredRow(stats.days) ? stats.days : {}
  const series = Object.keys(days).sort().filter(day => isStoredRow(days[day])).map(day => ({
    day,
    total: storedCount(days[day].total),
    models: Object.entries(isStoredRow(days[day].models) ? days[day].models : {})
      .filter(([, value]) => isStoredRow(value))
      .map(([model, value]) => ({ ...value, model })),
  }))
  const totals = Object.create(null)
  for (const entry of series) for (const row of entry.models) {
    const previous = totals[row.model] ?? {
      model: row.model, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, calls: 0, failed: 0,
      ttftMs: 0, ttftSamples: 0, decodeMs: 0, decodeTokens: 0,
    }
    totals[row.model] = {
      ...previous,
      input: previous.input + storedCount(row.input),
      output: previous.output + storedCount(row.output),
      reasoning: previous.reasoning + storedCount(row.reasoning),
      cacheRead: previous.cacheRead + storedCount(row.cacheRead),
      cacheWrite: previous.cacheWrite + storedCount(row.cacheWrite),
      calls: previous.calls + storedCount(row.calls),
      failed: previous.failed + storedCount(row.failed),
      ttftMs: previous.ttftMs + storedCount(row.ttftMs),
      ttftSamples: previous.ttftSamples + storedCount(row.ttftSamples),
      decodeMs: previous.decodeMs + storedCount(row.decodeMs),
      decodeTokens: previous.decodeTokens + storedCount(row.decodeTokens),
    }
  }
  const logical = isStoredRow(stats.logical) ? stats.logical : {}
  const logicalModels = isStoredRow(logical.models) ? logical.models : {}
  const logicalReady = counterPresent(logical.turns)
  const lifetimeModels = isStoredRow(stats.models) ? stats.models : {}
  const empty = model => ({
    model, input: 0, output: 0, reasoning: 0, cacheRead: 0, cacheWrite: 0, calls: 0, failed: 0,
    ttftMs: 0, ttftSamples: 0, decodeMs: 0, decodeTokens: 0,
  })
  // The logical map is part of the row set, not just a lookup table: a combo
  // records its turn under the chain's own id and its physical calls under each
  // link's, so a chain that never appears here would show its links in the panel
  // and be invisible itself — the one row a user configuring a chain looks for.
  const modelIds = new Set([...Object.keys(totals), ...Object.keys(lifetimeModels), ...Object.keys(logicalModels)])
  const named = [...modelIds].map(model => {
    const row = totals[model] ?? empty(model)
    const lifetime = lifetimeModels[model] ?? {}
    const physical = {
      ...row,
      input: counterPresent(lifetime.input) ? lifetime.input : row.input,
      output: counterPresent(lifetime.output) ? lifetime.output : row.output,
      reasoning: counterPresent(lifetime.reasoning) ? lifetime.reasoning : row.reasoning,
      cacheRead: counterPresent(lifetime.cacheRead) ? lifetime.cacheRead : row.cacheRead,
      cacheWrite: counterPresent(lifetime.cacheWrite) ? lifetime.cacheWrite : row.cacheWrite,
      calls: counterPresent(lifetime.calls) ? lifetime.calls : row.calls,
      failed: counterPresent(lifetime.failed) ? lifetime.failed : row.failed,
    }
    return {
      ...physical,
      turns: storedCount(logicalModels[model]?.turns, logicalReady ? 0 : row.calls),
      attempts: storedCount(logicalModels[model]?.attempts, row.calls),
      failedTurns: storedCount(logicalModels[model]?.failed, logicalReady ? 0 : row.failed),
      recoveredTurns: storedCount(logicalModels[model]?.recovered),
      name: catalog.find(entry => entry.id === model)?.name ?? model,
      // A rate over too few measurable calls is a rounding error with a unit on it.
      tps: row.decodeMs >= MIN_DECODE_MS ? Math.round(row.decodeTokens / (row.decodeMs / 1000)) : null,
      avgTtftMs: row.ttftSamples > 0 ? Math.round(row.ttftMs / row.ttftSamples) : null,
    }
  })
  const physicalFailed = named.reduce((sum, row) => sum + row.failed, 0)
  const turns = logicalReady ? logical.turns : named.reduce((sum, row) => sum + row.turns, 0)
  const failedTurns = counterPresent(logical.failed) ? logical.failed : named.reduce((sum, row) => sum + row.failedTurns, 0)
  const recoveredTurns = counterPresent(logical.recovered) ? logical.recovered : named.reduce((sum, row) => sum + row.recoveredTurns, 0)
  const hasLifetimeFailures = counterPresent(stats.failedRequests)
  const savings = { ...emptySavings(), ...(stats.savings ?? {}) }
  return {
    requests: storedCount(stats.requests),
    requestFailures: hasLifetimeFailures ? stats.failedRequests : physicalFailed,
    requestFailuresEstimated: stats.failedRequestsEstimated === true || !hasLifetimeFailures,
    logicalEstimated: logical.estimated === true,
    turns,
    failedTurns,
    recoveredTurns,
    days: series,
    models: named,
    samples: Array.isArray(stats.samples) ? stats.samples.filter(isStoredRow).slice(-200) : [],
    routeLog: Array.isArray(stats.routeLog) ? stats.routeLog.filter(isStoredRow).slice(-200) : [],
    // What the token savers measured. The percentage is computed here, from the
    // same bytes the rows above counted, so the panel never has to derive a rate
    // from two numbers that were rounded separately.
    savings: { ...savings, percent: savingsPercent(savings), summary: describeSavingsTotal(savings) },
    grand: {
      input: named.reduce((sum, row) => sum + row.input, 0),
      output: named.reduce((sum, row) => sum + row.output, 0),
      reasoning: named.reduce((sum, row) => sum + row.reasoning, 0),
      cacheRead: named.reduce((sum, row) => sum + (row.cacheRead ?? 0), 0),
      cacheWrite: named.reduce((sum, row) => sum + (row.cacheWrite ?? 0), 0),
      calls: named.reduce((sum, row) => sum + row.calls, 0),
      failed: hasLifetimeFailures ? stats.failedRequests : physicalFailed,
      turns,
      failedTurns,
      recoveredTurns,
    },
  }
}
