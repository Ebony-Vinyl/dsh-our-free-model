import assert from 'node:assert/strict'
import { test } from 'node:test'
import { breakerThreshold, classifyAttempt, cooldownMs, createAccountHealth, healthId, retryHintMs } from '../src/account-health.js'
import { recordAccountHealth } from '../src/health-stats.js'
import { dayKey, migrateStats } from '../src/store.js'

test('subscription retry hints accept HTTP dates in GMT and reject normalized invalid days', () => {
  const now = Date.UTC(2026, 0, 1)
  assert.equal(retryHintMs('Thu Jan  1 00:00:07 2026', now), 7000)
  assert.equal(retryHintMs('Mon, 30 Feb 2026 00:00:00 GMT', now), undefined)
  assert.equal(retryHintMs('0', now), undefined)
  assert.equal(retryHintMs('Saturday, 01-Jan-50 00:00:00 GMT', now), Date.UTC(2050, 0, 1) - now)
})

const rows = [
  ['trae', { status: 429, business: 4011 }, 'identity'],
  ['trae', { business: 4008 }, 'quota'], ['trae', { kind: 'hard-plan' }, 'unavailable'],
  ['qoder', { code: 'QUEUE' }, 'queue'], ['qodercn', { code: 'QUOTA_EXCEEDED' }, 'quota'],
  ['raccoon', { code: 'RATE_LIMIT' }, 'rate_limit'], ['gemini', { status: 404 }, 'unavailable'],
  ['lobsterai', { kind: 'hard-credit', status: 429 }, 'quota'],
  ['loomy', { code: 'AUTH' }, 'auth'], ['cline', { status: 429 }, 'rate_limit'],
  ['minimax', { status: 402 }, 'quota'], ['zcode', { status: 503 }, 'upstream'],
  ['opencode', { code: 'TRANSPORT' }, 'upstream'], ['native', { code: 'AUTH_REQUIRED' }, 'auth'],
  ['subscriptions', { status: 413 }, 'client'], ['subscriptions', { code: 'NETWORK_ERROR' }, 'upstream'],
  ['raccoon', { status: 429, code: 'ACCOUNT_RESTRICTED' }, 'restricted'],
  ['raccoon', { status: 403, code: 'ACCOUNT_RESTRICTED' }, 'restricted'],
  ['raccoon', { kind: 'account-restricted' }, 'restricted'],
  ['raccoon', { code: 'ACCOUNT_RESTRICTED', retryAfterMs: 120000 }, 'restricted'],
  ['raccoon', { kind: 'banned' }, 'unavailable'], ['raccoon', { code: 'PERMISSION_DENIED' }, 'unavailable'],
]
for (const [provider, error, kind] of rows) test(provider + ' → ' + kind, () => {
  assert.equal(classifyAttempt(provider, error), kind)
})
test('Retry-After respects provider ceilings and quota stays distinct', () => {
  assert.equal(cooldownMs('raccoon', 'rate_limit', 4e6), 900000)
  assert.equal(cooldownMs('trae', 'rate_limit', 123000), 123000)
  assert.equal(cooldownMs('trae', 'rate_limit'), 60000)
  assert.equal(cooldownMs('trae', 'quota'), 3600000)
  assert.equal(cooldownMs('free', 'rate_limit', 9e6), 1800000)
  assert.equal(cooldownMs('trae', 'client', 90000), 0)
  assert.equal(cooldownMs('raccoon', 'restricted', 120000), 0)
})
test('account restrictions never invent cooldowns or trip the failure breaker', () => {
  let now = 1e12
  const samples = []
  const h = createAccountHealth({ now: () => now, emit: sample => samples.push(sample), threshold: 2 })
  for (let i = 0; i < 6; i++) {
    h.begin('channel', 'raccoon', 'a', 'm').finish({ status: 429, code: 'ACCOUNT_RESTRICTED', retryAfterMs: 60000 })
    now += 1000
  }
  assert.deepEqual(samples.map(s => [s.kind, s.cooldownUntil, s.openUntil, s.enforced]),
    Array.from({ length: 6 }, () => ['restricted', 0, 0, false]))
})
test('one probe only, late successes cannot reset a newer circuit, account/model isolation', () => {
  let now = 1e12
  const samples = []
  const h = createAccountHealth({ now: () => now, emit: s => samples.push(s), threshold: 2 })
  const begin = (account = 'a', model = 'm') => h.begin('channel', 'trae', account, model)
  const late = begin()
  begin().finish({ status: 503 })
  begin().finish({ status: 503, retryAfterMs: 7000 })
  late.finish()
  assert.throws(() => begin(), { code: 'ACCOUNT_CIRCUIT_OPEN' })
  begin('b').finish()
  begin('a', 'm2').finish()
  now += 7000
  const probe = begin()
  assert.throws(() => begin(), { code: 'ACCOUNT_CIRCUIT_OPEN' })
  probe.finish({ code: 'TRANSPORT' })
  assert.throws(() => begin(), { code: 'ACCOUNT_CIRCUIT_OPEN' })
  now = samples.at(-1).openUntil
  begin().finish()
  begin().finish()
  assert.equal(samples.at(-1).openUntil, 0)
})
test('breaker defaults to observation; invalid configured thresholds fall back to five', () => {
  assert.equal(breakerThreshold({}), 0)
  const config = { OFM_ACCOUNT_BREAKER: '1' }
  assert.equal(breakerThreshold(config), 5)
  assert.equal(breakerThreshold({ ...config, OFM_ACCOUNT_BREAKER_FAILURES: '1' }), 5)
  assert.equal(breakerThreshold({ ...config, OFM_ACCOUNT_BREAKER_FAILURES: '7' }), 7)
})
test('cancelled half-open probes release the probe slot and do not claim success', () => {
  let now = 100000
  const samples = []
  const h = createAccountHealth({ threshold: 2, now: () => now, emit: row => samples.push(row) })
  const begin = () => h.begin('subscription', 'api', 'a', 'm')
  begin().finish({ status: 503 })
  begin().finish({ status: 503 })
  now = samples.at(-1).openUntil
  begin().finish({ aborted: true })
  const probe = begin()
  assert.throws(() => begin(), { code: 'ACCOUNT_CIRCUIT_OPEN' })
  probe.finish()
  assert.deepEqual(samples.map(s => s.kind), ['upstream', 'upstream', 'cancelled', 'ok'])
})
test('observation mode never rejects and telemetry failures are non-fatal', () => {
  const h = createAccountHealth({ threshold: 0, emit: () => { throw Error('observer failed') } })
  for (let i = 0; i < 12; i++) h.begin('channel', 'qoder', 'a', 'm').finish({ status: 500 })
})
test('health is bounded and independent of billing, untrusted text cannot enter stats', () => {
  let now = 1736000000000
  let data = migrateStats({ version: 3, days: { [dayKey(now)]: { total: 123, models: {} } }, requests: 2 })
  const stats = { get: () => data, update: patch => { data = { ...data, ...patch } } }
  const h = createAccountHealth({ now: () => now, emit: s => recordAccountHealth(stats, { ...s, message: 'PRIVATE_SENTINEL' }) })
  const id = 'PRIVATE_SENTINEL'
  const a = h.begin('channel', 'trae', id, id)
  now += 37
  a.first()
  now += 103
  a.finish({ status: 429, code: id, retryAfterMs: 1500 })
  a.finish()
  const row = Object.values(data.days[dayKey(now)].health)[0]
  assert.equal(row.account, healthId('channel', 'trae', id))
  assert.equal(row.calls, 1)
  assert.equal(row.failures.rate_limit, 1)
  assert.equal(row.cooldownUntil, now + 1500)
  assert.equal(Object.values(row.first).reduce((a,b) => a+b), 1)
  assert.equal(Object.values(row.total).reduce((a,b) => a+b), 1)
  assert.equal(data.requests, 2)
  assert.equal(data.days[dayKey(now)].total, 123)
  for (let i = 0; i < 600; i++) h.begin('channel', 'trae', id, String(i)).finish({ code: id })
  assert.ok(Object.keys(data.days[dayKey(now)].health).length <= 256)
  assert.ok(!JSON.stringify(data).includes(id))
  now += 31 * 86400000
  const roundTrip = migrateStats(JSON.parse(JSON.stringify(data)))
  assert.equal(Object.values(Object.values(roundTrip.days)[0].health).length, 256)
  data = roundTrip
  h.begin('channel', 'trae', id, 'm').finish()
  const old = Object.values(data.days).find(row => row.total === 123)
  assert.equal(old.health, undefined)
  assert.equal(old.total, 123)
  assert.ok(JSON.stringify(data.days[dayKey(now)].health).length < 500)
})
