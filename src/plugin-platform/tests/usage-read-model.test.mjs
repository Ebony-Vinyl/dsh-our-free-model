// governance: not-registered Native usage-ledger host seam; run explicitly pending contributor timing and stability qualification.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createUsageReadModel } from '../usage-read-model.mjs'
import { dayKey } from '../../store.js'

test('usage periods preserve historical unknown accounts and separate currencies without disclosing saved fields', async () => {
  const now = new Date(2026, 10, 28, 12).getTime(), yesterday = new Date(2026, 10, 27, 12).getTime(), old = new Date(2026, 9, 1).getTime()
  const model = 'subscription:native:fixture:provider:upstream-model', ref = { packageId: 'fixture', providerId: 'provider', accountId: 'owner-account', secret: 'must-not-leak' }
  const today = { input: 10, output: 3, calls: 2, failed: 1, unknownTokenCalls: 1, costs: { USD: 1, EUR: 2 }, unknownCostCalls: 0, token: 'must-not-leak' }
  const stats = { get: () => ({ days: {
    [dayKey(now)]: { models: { [model]: today }, accountModels: { exact: { accountRef: ref, models: { [model]: { input: 7, output: 3, calls: 1, failed: 0, unknownTokenCalls: 0, costs: { USD: 1 }, unknownCostCalls: 0 } } } } },
    [dayKey(yesterday)]: { models: { legacy: { input: 2, output: 1, calls: 1, failed: 0 } } },
    [dayKey(old)]: { models: { old: { calls: 9 } } },
  } }) }
  const readModel = createUsageReadModel({ stats, clock: () => now })
  const todayResult = await readModel.query({ period: 'today' })
  assert.equal(todayResult.totals.calls, 2); assert.equal(todayResult.providers[0].accounts.length, 2)
  assert.deepEqual(todayResult.totals.costs, [{ currency: 'USD', amount: 1 }, { currency: 'EUR', amount: 2 }])
  assert.equal(todayResult.providers[0].accounts.find(row => row.accountRef === null).calls, 1)
  assert.equal(JSON.stringify(todayResult).includes('must-not-leak'), false)
  const week = await readModel.query({ period: '7d' })
  assert.equal(week.totals.calls, 3); assert.equal(week.totals.unknownCostCalls, 1); assert.equal(week.totals.tokens.unknownCalls, 2)
  assert.equal(week.range.to, now); assert.ok(week.range.from < yesterday)
  await assert.rejects(readModel.query({ period: 'all' }), { code: 'USAGE_QUERY_INVALID' })
  await assert.rejects(readModel.query({ period: 'today' }, { signal: AbortSignal.abort() }), { code: 'CANCELLED' })
})
