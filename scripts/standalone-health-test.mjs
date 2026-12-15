import { test } from 'node:test'
import assert from 'node:assert/strict'
import { dayKey } from '../src/store.js'
import { healthId } from '../src/account-health.js'
import { recordAccountHealth } from '../src/health-stats.js'
import { summarizeHealth, quotaForecast, observeQuota, accountsWithHealth } from '../packages/standalone/account-health.mjs'

const now = new Date(2026, 7, 11, 12).valueOf()
const minute = 60000
const prior = days => new Date(2026, 7, 11 - days, 12).valueOf()
function store() {
  let data = { days: {} }
  return { get: () => data, update: patch => { data = { ...data, ...patch } } }
}
function account(at, remaining, reset = now + 60 * minute) {
  return {
    id: 'id-A', provider: 'api', label: 'private',
    quota: { status: 'ok', checkedAt: new Date(at).toISOString(),
      windows: [{ id: 'week', remainingPercent: remaining, resetsAt: new Date(reset).toISOString() }] },
  }
}

test('legacy totals, non-numeric counters and cancelled attempts do not become zero latency or success', () => {
  assert.equal(summarizeHealth({ days: { [dayKey(now)]: { total: 2 } } }, 7, now), null)
  const stats = store()
  const row = { account: healthId('a'), target: healthId('m'), at: now, elapsedMs: 10 }
  recordAccountHealth(stats, { ...row, kind: 'cancelled' })
  assert.equal(summarizeHealth(stats.get(), 7, now), null)
  recordAccountHealth(stats, { ...row, kind: 'ok' })
  const view = summarizeHealth(stats.get(), 7, now)
  assert.equal(view.firstP50, null)
  assert.equal(view.firstP95, null)
  assert.equal(view.totalP50, 10)
  assert.equal(view.calls, 1)
  assert.equal(view.successPercent, 100)
})

test('time windows merge sample counts before estimating percentiles; last result clears cooldown across midnight', () => {
  const stats = store()
  const id = healthId('subscription', 'api', 'id-A')
  const add = (days, kind, firstMs, elapsedMs, extra = {}) => recordAccountHealth(stats,
    { account: id, target: healthId('m'), at: prior(days), kind, firstMs, elapsedMs, ...extra })
  add(29, 'upstream', 2, 4)
  add(13, 'auth', 4, 9)
  for (let n = 0; n < 17; n++) add(6, 'ok', 1, 5)
  add(1, 'quota', 8, 10, { enforced: true, cooldownUntil: now + minute })
  add(0, 'rate_limit', 9, 10, { enforced: true, cooldownUntil: now + minute })
  add(0, 'ok', 1, 4)
  const view = summarizeHealth(stats.get(), 7, now)
  assert.equal(view.calls, 20)
  assert.equal(view.successPercent, 90)
  assert.equal(view.failures.rate_limit, 1)
  assert.equal(view.failures.quota, 1)
  assert.equal(view.failures.auth, undefined)
  assert.equal(view.firstP50, 1)
  assert.equal(view.firstP95, 8)
  assert.equal(view.totalP95, 10)
  assert.equal(view.cooldownUntil, null)
  assert.equal(summarizeHealth(stats.get(), 14, now).calls, 21)
  assert.equal(summarizeHealth(stats.get(), 30, now).calls, 22)
  add(0, 'identity', 2, 9, { enforced: true, cooldownUntil: now + minute })
  const a = account(now, 10)
  const [one, two] = accountsWithHealth([a, { ...a, id: 'id-B' }], stats.get(), now)
  assert.equal(one.health.cooldownUntil, now + minute)
  assert.equal(two.health, null)
  assert.equal(summarizeHealth(stats.get(), 7, now + minute).cooldownUntil, null)
  assert.ok(!JSON.stringify(view).includes(id))
})

test('estimate from two actual readings in the same window; stale, replenished, flat or missing data stays unknown', () => {
  const stats = store()
  const first = account(now - 5 * minute, 40)
  const second = account(now, 30)
  observeQuota(stats, first)
  assert.equal(quotaForecast(first, stats.get(), now), null)
  observeQuota(stats, second)
  assert.equal(quotaForecast(second, stats.get(), now).depletedAt, now + 15 * minute)
  assert.equal(quotaForecast(second, stats.get(), now + 16 * minute), null)
  assert.equal(quotaForecast({ ...second, id: 'id-B' }, stats.get(), now), null)
  assert.equal(quotaForecast({ ...second, quota: undefined }, stats.get(), now), null)
  assert.ok(!JSON.stringify(stats.get()).includes('private'))
  assert.ok(!JSON.stringify(stats.get()).includes('id-A'))
  for (const changed of [account(now + 2 * minute, 30), account(now + 2 * minute, 50),
    account(now + 2 * minute, 10, now + 90 * minute), account(now + 2 * minute, null)]) {
    const s = store()
    observeQuota(s, second)
    observeQuota(s, changed)
    assert.equal(quotaForecast(changed, s.get(), now + 2 * minute), null)
  }
})

test('frequent manual refreshes keep a usable baseline, and a recommendation is not an active block', () => {
  const stats = store()
  for (let i = 0; i <= 5; i++) observeQuota(stats, account(now - (5 - i) * 20_000, 90 - 5 * i))
  assert.equal(quotaForecast(account(now, 65), stats.get(), now).depletedAt, now + 260000)
  recordAccountHealth(stats, {
    account: healthId('a'), target: healthId('m'), at: now, kind: 'rate_limit', cooldownUntil: now + minute,
  })
  assert.equal(summarizeHealth(stats.get(), 7, now).cooldownUntil, null)
})

test('reset precedes estimated depletion, so do not present a fictitious depletion time', () => {
  const stats = store()
  observeQuota(stats, account(now - 5 * minute, 95))
  const latest = account(now, 94)
  observeQuota(stats, latest)
  const forecast = quotaForecast(latest, stats.get(), now)
  assert.equal(forecast.depletedAt, null)
  assert.equal(forecast.resetAt, now + 60 * minute)
})
test('readout labels in both locales, unknown latency, cooldown expiry and estimates', async () => {
  const { execFileSync } = await import('node:child_process')
  for (const lang of ['zh', 'en']) {
    execFileSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    const lang = '${lang}', now = Date.now(), minute = 60000
    Object.defineProperty(globalThis, 'localStorage', { value: { getItem: () => lang } })
    const { DICT, getLocale } = await import('./packages/standalone/frontend/i18n.mjs')
    const { healthView, forecastText } = await import('./packages/standalone/frontend/health-data.mjs')
    const { HEALTH_KINDS } = await import('./src/account-health.js')
    assert.equal(getLocale(), lang)
    const copy = DICT[lang]
    assert.equal(healthView(null), null)
    const sample = { calls: 10, successPercent: 10, failures: Object.fromEntries(HEALTH_KINDS.map(k => [k, 1])),
      cooling: 1, cooldownUntil: now + 1000, firstP50: null, firstP95: null, totalP50: 12, totalP95: 25 }
    const view = healthView(sample, now)
    assert.deepEqual(view.breakdown.map(([name]) => name), HEALTH_KINDS.map(k => copy['health.' + k]))
    assert.equal(view.metrics[3][1], '—')
    assert.equal(view.metrics[4][1], '12 / 25 ms')
    assert.ok(view.cooling)
    assert.equal(healthView(sample, now + 1000).status, copy['health.ready'])
    assert.equal(forecastText(null, now), copy['health.unknownEta'])
    const eta = { validUntil: now + 60000, depletedAt: now + 15 * minute }
    assert.match(forecastText(eta, now), /15/)
    assert.equal(forecastText(eta, now + minute), copy['health.unknownEta'])
    assert.equal(forecastText({ ...eta, depletedAt: null }, now), copy['health.later'])
    `], { cwd: new URL('../', import.meta.url) })
  }
})
