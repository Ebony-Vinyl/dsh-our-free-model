/**
 * Contract checks for the native account selector. Everything here is in-memory:
 * no native host, no network, no timers and no credentials. `now` is a fixed
 * epoch so cooldown boundaries are asserted, not observed.
 *
 * Run: node --test scripts/account-selector-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_POLICY, POLICIES, SELECTION_REASON, SKIP_REASON, STICKY_LIMIT,
  accountKeyOf, normalizePolicy, selectAccount,
} from '../src/route/account-selector.mjs'

const NOW = 1_700_000_000_000

const account = (id, overrides = {}) => ({
  accountRef: { packageId: 'pack', providerId: 'prov', accountId: id },
  order: 0,
  priority: 0,
  weight: 1,
  enabled: true,
  state: 'ready',
  ...overrides,
})

const keyOf = id => `pack/prov/${id}`

const pickIds = (accounts, policy, steps = 1, options = {}) => {
  const picks = []
  let state
  for (let step = 0; step < steps; step += 1) {
    const result = selectAccount(accounts, { policy, now: NOW, state, ...options })
    state = result.state
    picks.push(result.selected === null ? null : result.selected.accountId)
  }
  return picks
}

const counts = picks => picks.reduce((totals, id) => ({ ...totals, [id]: (totals[id] ?? 0) + 1 }), {})

test('POLICIES names the six strategies and unknown names fall back to smart', () => {
  assert.deepEqual([...POLICIES], ['smart', 'order', 'rotate', 'usage', 'pace', 'weight'])
  assert.equal(DEFAULT_POLICY, 'smart')
  for (const policy of POLICIES) assert.equal(normalizePolicy(policy), policy)
  assert.equal(normalizePolicy(' Smart '), 'smart')
  assert.equal(normalizePolicy('WEIGHT'), 'weight')
  assert.equal(normalizePolicy('random'), 'smart')
  assert.equal(normalizePolicy(undefined), 'smart')
  assert.equal(normalizePolicy(7), 'smart')
})

test('accountKeyOf is stable across ref shapes and object key order', () => {
  assert.equal(accountKeyOf({ packageId: 'pack', providerId: 'prov', accountId: 'a' }), 'pack/prov/a')
  assert.equal(accountKeyOf({ accountId: 'a', providerId: 'prov', packageId: 'pack' }), 'pack/prov/a')
  assert.equal(accountKeyOf({ accountId: 'a' }), 'a')
  assert.equal(accountKeyOf({ zeta: 1, alpha: 'x' }), 'alpha=x&zeta=1')
  assert.equal(accountKeyOf('raw-ref'), 'raw-ref')
  assert.equal(accountKeyOf(null), '')
  assert.equal(accountKeyOf({}), '')
  assert.equal(accountKeyOf(42), '')
  assert.equal(accountKeyOf([]), '')
})

for (const policy of POLICIES) {
  test(`policy ${policy} picks the only eligible row and reports the rest`, () => {
    const rows = [account('spent', { order: 0, quotaRemainingPercent: 0 }), account('ok', { order: 1 })]
    const result = selectAccount(rows, { policy, now: NOW })
    assert.equal(result.policy, policy)
    assert.equal(result.reason, SELECTION_REASON.SELECTED)
    assert.equal(result.selected.accountId, 'ok')
    assert.equal(result.selectedKey, keyOf('ok'))
    assert.equal(result.selectedIndex, 0)
    assert.equal(result.selectedAccount, rows[1])
    assert.deepEqual(result.skipped.map(row => [row.key, row.reason]), [[keyOf('spent'), SKIP_REASON.EXHAUSTED]])
  })
}

// ── order ───────────────────────────────────────────────────────────────────
test('order policy sorts by order ascending and reports rows without an order last', () => {
  const rows = [
    account('late', { order: 2 }),
    account('first', { order: 0 }),
    account('missing', { order: undefined }),
    account('second', { order: 1 }),
  ]
  const result = selectAccount(rows, { policy: 'order', now: NOW })
  assert.deepEqual(result.candidates.map(row => row.accountRef.accountId), ['first', 'second', 'late', 'missing'])
  assert.equal(result.candidates.at(-1).order, null)
  assert.equal(result.selected.accountId, 'first')
  assert.equal(result.selectedIndex, 0)
})

test('order policy breaks order ties by priority, then by key', () => {
  const rows = [account('low', { order: 0, priority: 1 }), account('high', { order: 0, priority: 3 })]
  assert.deepEqual(selectAccount(rows, { policy: 'order', now: NOW }).candidates.map(row => row.accountRef.accountId), ['high', 'low'])
  const twins = [account('b', { order: 0 }), account('a', { order: 0 })]
  assert.deepEqual(selectAccount(twins, { policy: 'order', now: NOW }).candidates.map(row => row.accountRef.accountId), ['a', 'b'])
})

// ── smart ───────────────────────────────────────────────────────────────────
test('smart policy stays inside the highest priority tier and spreads by weight', () => {
  const rows = [
    account('fallback', { order: 1, priority: 0, usageCalls: 0 }),
    account('primary-b', { order: 2, priority: 2, usageCalls: 50 }),
    account('primary-a', { order: 3, priority: 2, usageCalls: 90 }),
  ]
  const result = selectAccount(rows, { policy: 'smart', now: NOW })
  assert.deepEqual(result.candidates.map(row => row.accountRef.accountId), ['primary-b', 'primary-a', 'fallback'])
  assert.equal(result.selected.accountId, 'primary-b')
  const picks = pickIds(rows, 'smart', 8)
  assert.deepEqual(new Set(picks), new Set(['primary-b', 'primary-a']))
  assert.deepEqual(counts(picks), { 'primary-b': 4, 'primary-a': 4 })
})

test('smart policy weights the top tier instead of ignoring weight', () => {
  const rows = [
    account('b', { order: 0, priority: 2, weight: 1 }),
    account('c', { order: 1, priority: 2, weight: 3 }),
    account('low', { order: 5, priority: 1, weight: 100 }),
  ]
  assert.deepEqual(pickIds(rows, 'smart', 8), ['c', 'b', 'c', 'c', 'c', 'b', 'c', 'c'])
})

// ── rotate ──────────────────────────────────────────────────────────────────
test('rotate policy walks every eligible account and wraps around', () => {
  const rows = [account('a', { order: 0 }), account('b', { order: 1 }), account('c', { order: 2 })]
  assert.deepEqual(pickIds(rows, 'rotate', 6), ['a', 'b', 'c', 'a', 'b', 'c'])
})

test('rotate policy skips ineligible rows without stalling the cursor', () => {
  const rows = [
    account('a', { order: 0 }),
    account('b', { order: 1, enabled: false }),
    account('c', { order: 2 }),
  ]
  assert.deepEqual(pickIds(rows, 'rotate', 4), ['a', 'c', 'a', 'c'])
})

test('rotate policy restarts at the first row when the cursor is gone', () => {
  const rows = [account('a', { order: 0 }), account('b', { order: 1 })]
  const result = selectAccount(rows, { policy: 'rotate', now: NOW, state: { last: keyOf('vanished') } })
  assert.equal(result.selected.accountId, 'a')
})

// ── usage ───────────────────────────────────────────────────────────────────
test('usage policy takes the fewest calls first', () => {
  const rows = [
    account('a', { order: 0, usageCalls: 5 }),
    account('b', { order: 1, usageCalls: 1 }),
    account('c', { order: 2, usageCalls: 3 }),
  ]
  const result = selectAccount(rows, { policy: 'usage', now: NOW })
  assert.deepEqual(result.candidates.map(row => row.accountRef.accountId), ['b', 'c', 'a'])
  assert.equal(result.selected.accountId, 'b')
})

test('usage policy breaks call ties by remaining quota, then priority', () => {
  const rows = [
    account('a', { order: 0, usageCalls: 2, quotaRemainingPercent: 10 }),
    account('b', { order: 1, usageCalls: 2, quotaRemainingPercent: 60 }),
    account('c', { order: 2, usageCalls: 2, quotaRemainingPercent: 60, priority: 4 }),
  ]
  assert.deepEqual(selectAccount(rows, { policy: 'usage', now: NOW }).candidates.map(row => row.accountRef.accountId), ['c', 'b', 'a'])
  const unknown = [
    account('unknown', { order: 0, usageCalls: 1, quotaRemainingPercent: null }),
    account('known', { order: 1, usageCalls: 1, quotaRemainingPercent: 5 }),
  ]
  assert.deepEqual(selectAccount(unknown, { policy: 'usage', now: NOW }).candidates.map(row => row.accountRef.accountId), ['known', 'unknown'])
})

// ── pace ────────────────────────────────────────────────────────────────────
test('pace policy prefers the most remaining quota and settles ties by calls', () => {
  const rows = [
    account('a', { order: 0, quotaRemainingPercent: 20 }),
    account('b', { order: 1, quotaRemainingPercent: 50 }),
    account('c', { order: 2, quotaRemainingPercent: 80 }),
  ]
  const result = selectAccount(rows, { policy: 'pace', now: NOW })
  assert.deepEqual(result.candidates.map(row => row.accountRef.accountId), ['c', 'b', 'a'])
  assert.equal(result.selected.accountId, 'c')
  const tied = [
    account('busy', { order: 0, quotaRemainingPercent: 50, usageCalls: 30 }),
    account('idle', { order: 1, quotaRemainingPercent: 50, usageCalls: 3 }),
  ]
  assert.deepEqual(selectAccount(tied, { policy: 'pace', now: NOW }).candidates.map(row => row.accountRef.accountId), ['idle', 'busy'])
})

test('pace policy ranks an unknown quota last instead of treating it as full', () => {
  const rows = [
    account('unknown', { order: 0, quotaRemainingPercent: null }),
    account('known', { order: 1, quotaRemainingPercent: 1 }),
  ]
  assert.deepEqual(selectAccount(rows, { policy: 'pace', now: NOW }).candidates.map(row => row.accountRef.accountId), ['known', 'unknown'])
})

// ── weight ──────────────────────────────────────────────────────────────────
test('weight policy is smooth weighted round-robin, not a block schedule', () => {
  const rows = [
    account('a', { order: 0, weight: 5 }),
    account('b', { order: 1, weight: 1 }),
    account('c', { order: 2, weight: 1 }),
  ]
  const picks = pickIds(rows, 'weight', 14)
  assert.deepEqual(picks, [...'aabacaa'.repeat(2)])
  assert.deepEqual(counts(picks), { a: 10, b: 2, c: 2 })
  const first = selectAccount(rows, { policy: 'weight', now: NOW })
  assert.equal(first.selected.accountId, 'a')
  assert.equal(first.selectedIndex, 0)
  assert.deepEqual(first.state.weights, { [keyOf('a')]: -2, [keyOf('b')]: 1, [keyOf('c')]: 1 })
})

test('weight policy rotates equally when every weight is zero', () => {
  const rows = [account('a', { order: 0, weight: 0 }), account('b', { order: 1, weight: 0 }), account('c', { order: 2, weight: 0 })]
  assert.deepEqual(pickIds(rows, 'weight', 6), ['a', 'b', 'c', 'a', 'b', 'c'])
})

test('weight state carries through JSON and repeats the same schedule', () => {
  const rows = [account('a', { order: 0, weight: 2 }), account('b', { order: 1, weight: 1 })]
  const first = selectAccount(rows, { policy: 'weight', now: NOW })
  const second = selectAccount(rows, { policy: 'weight', now: NOW, state: first.state })
  const roundTrip = selectAccount(rows, { policy: 'weight', now: NOW, state: JSON.parse(JSON.stringify(first.state)) })
  assert.equal(first.selected.accountId, 'a')
  assert.equal(second.selected.accountId, 'b')
  assert.equal(roundTrip.selected.accountId, 'b')
  assert.deepEqual(roundTrip.state, second.state)
  const third = selectAccount(rows, { policy: 'weight', now: NOW, state: second.state })
  assert.equal(third.selected.accountId, 'a')
  assert.deepEqual([first.selected.accountId, second.selected.accountId, third.selected.accountId], ['a', 'b', 'a'])
})

// ── cooldown, 429 and quota ─────────────────────────────────────────────────
test('an active cooldown is skipped with its remaining time and re-enters at the boundary', () => {
  const rows = [account('cooling', { order: 0, cooldownUntil: NOW + 2000 }), account('ready', { order: 1 })]
  const cooling = selectAccount(rows, { policy: 'order', now: NOW })
  assert.equal(cooling.reason, SELECTION_REASON.SELECTED)
  assert.equal(cooling.selected.accountId, 'ready')
  assert.deepEqual(cooling.skipped, [{
    key: keyOf('cooling'),
    accountRef: rows[0].accountRef,
    reason: SKIP_REASON.COOLDOWN,
    cooldownUntil: NOW + 2000,
    retryAfterMs: 2000,
  }])
  assert.equal(selectAccount(rows, { policy: 'order', now: NOW + 1999 }).selected.accountId, 'ready')
  const boundary = selectAccount(rows, { policy: 'order', now: NOW + 2000 })
  assert.deepEqual(boundary.candidates.map(row => row.accountRef.accountId), ['cooling', 'ready'])
  assert.deepEqual(boundary.skipped, [])
})

test('a 429-tagged state and an expired state are skipped as state, before cooldown', () => {
  const rows = [
    account('limited', { order: 0, state: 'rate_limited' }),
    account('expired', { order: 1, state: 'expired', cooldownUntil: NOW + 5000 }),
    account('ready', { order: 2 }),
  ]
  const result = selectAccount(rows, { policy: 'order', now: NOW })
  assert.equal(result.selected.accountId, 'ready')
  assert.deepEqual(result.skipped.map(row => [row.accountRef.accountId, row.reason, row.state]), [
    ['limited', SKIP_REASON.STATE, 'rate_limited'],
    ['expired', SKIP_REASON.STATE, 'expired'],
  ])
})

test('exhausted quota is filtered even when its weight is the largest', () => {
  const rows = [
    account('spent', { order: 0, weight: 9, quotaRemainingPercent: 0 }),
    account('negative', { order: 1, quotaRemainingPercent: -4 }),
    account('unknown', { order: 2, quotaRemainingPercent: null }),
    account('fresh', { order: 3, weight: 3, quotaRemainingPercent: 12 }),
  ]
  const result = selectAccount(rows, { policy: 'weight', now: NOW })
  assert.deepEqual(result.skipped.map(row => [row.accountRef.accountId, row.reason, row.quotaRemainingPercent]), [
    ['spent', SKIP_REASON.EXHAUSTED, 0],
    ['negative', SKIP_REASON.EXHAUSTED, -4],
  ])
  assert.deepEqual(result.candidates.map(row => row.accountRef.accountId), ['unknown', 'fresh'])
  assert.equal(result.selected.accountId, 'fresh')
})

test('a disabled row is skipped before its state or cooldown is read', () => {
  const rows = [account('off', { order: 0, enabled: false, state: 'expired', cooldownUntil: NOW + 1 }), account('on', { order: 1 })]
  const result = selectAccount(rows, { policy: 'order', now: NOW })
  assert.deepEqual(result.skipped, [{ key: keyOf('off'), accountRef: rows[0].accountRef, reason: SKIP_REASON.DISABLED }])
  assert.equal(result.selected.accountId, 'on')
})

test('a single account still passes every check', () => {
  const blocked = [
    { cooldownUntil: NOW + 1 },
    { quotaRemainingPercent: 0 },
    { enabled: false },
    { state: 'expired' },
  ]
  for (const overrides of blocked) {
    const result = selectAccount([account('only', overrides)], { policy: 'smart', now: NOW })
    assert.equal(result.selected, null, JSON.stringify(overrides))
    assert.equal(result.selectedAccount, null)
    assert.equal(result.selectedIndex, -1)
    assert.equal(result.reason, SELECTION_REASON.ALL_SKIPPED)
    assert.deepEqual(result.candidates, [])
    assert.equal(result.skipped.length, 1)
  }
  const healthy = selectAccount([account('only')], { policy: 'smart', now: NOW })
  assert.equal(healthy.selected.accountId, 'only')
  assert.equal(healthy.reason, SELECTION_REASON.SELECTED)
})

// ── sticky sessions ─────────────────────────────────────────────────────────
test('a sticky session keeps its account while it stays eligible', () => {
  const rows = [account('a', { order: 0 }), account('b', { order: 1 }), account('c', { order: 2 })]
  const first = selectAccount(rows, { policy: 'order', now: NOW, stickyKey: 'session-1' })
  assert.equal(first.selected.accountId, 'a')
  assert.equal(first.sticky.hit, false)
  assert.equal(first.state.sticky['session-1'], keyOf('a'))
  const again = selectAccount(rows, { policy: 'order', now: NOW, stickyKey: 'session-1', state: first.state })
  assert.equal(again.selected.accountId, 'a')
  assert.equal(again.sticky.hit, true)
  assert.equal(again.state.last, keyOf('a'))
})

test('a sticky session rebinds only after its account becomes ineligible', () => {
  const a = account('a', { order: 0 }), b = account('b', { order: 1 }), c = account('c', { order: 2 })
  const fresh = selectAccount([a, b, c], { policy: 'order', now: NOW, stickyKey: 'session-1' })
  const aOff = { ...a, enabled: false }
  const rebound = selectAccount([aOff, b, c], { policy: 'order', now: NOW, stickyKey: 'session-1', state: fresh.state })
  assert.equal(rebound.selected.accountId, 'b')
  assert.equal(rebound.sticky.hit, false)
  assert.equal(rebound.state.sticky['session-1'], keyOf('b'))
  const back = selectAccount([a, b, c], { policy: 'order', now: NOW, stickyKey: 'session-1', state: rebound.state })
  assert.equal(back.selected.accountId, 'b', 'a re-enabled account must not steal a bound session')
  assert.equal(back.sticky.hit, true)
})

test('sticky bindings are isolated per session key', () => {
  const a = account('a', { order: 0 }), b = account('b', { order: 1 }), c = account('c', { order: 2 })
  const first = selectAccount([a, b, c], { policy: 'order', now: NOW, stickyKey: 'session-1' })
  const other = selectAccount([a, b, c], { policy: 'order', now: NOW, stickyKey: 'session-2', state: first.state })
  assert.equal(other.selected.accountId, 'a')
  assert.equal(other.sticky.hit, false)
  assert.equal(first.state.sticky['session-2'], undefined)
  const rebound = selectAccount([{ ...a, enabled: false }, b, c], { policy: 'order', now: NOW, stickyKey: 'session-1', state: other.state })
  assert.equal(rebound.selected.accountId, 'b')
  assert.equal(rebound.state.sticky['session-1'], keyOf('b'))
  assert.equal(rebound.state.sticky['session-2'], keyOf('a'), 'rebinding one session must not move another')
})

test('a sticky hit does not advance the rotation cursor', () => {
  const rows = [account('a', { order: 0 }), account('b', { order: 1 }), account('c', { order: 2 })]
  const first = selectAccount(rows, { policy: 'rotate', now: NOW, stickyKey: 'session-1' })
  assert.equal(first.selected.accountId, 'a')
  const hit = selectAccount(rows, { policy: 'rotate', now: NOW, stickyKey: 'session-1', state: first.state })
  assert.equal(hit.selected.accountId, 'a')
  assert.equal(hit.sticky.hit, true)
  assert.equal(hit.state.last, keyOf('a'))
  const next = selectAccount(rows, { policy: 'rotate', now: NOW, state: hit.state })
  assert.equal(next.selected.accountId, 'b', 'the un-sticky caller resumes after a, not after the hit')
})

test('a sticky hit does not advance the weighted schedule', () => {
  const rows = [account('a', { order: 0, weight: 5 }), account('b', { order: 1, weight: 1 }), account('c', { order: 2, weight: 1 })]
  const first = selectAccount(rows, { policy: 'weight', now: NOW, stickyKey: 'session-1' })
  const hit = selectAccount(rows, { policy: 'weight', now: NOW, stickyKey: 'session-1', state: first.state })
  assert.equal(hit.selected.accountId, 'a')
  assert.equal(hit.sticky.hit, true)
  assert.deepEqual(hit.state.weights, first.state.weights)
})

test('sticky memory is bounded and evicts the oldest session first', () => {
  const rows = [account('a'), account('b', { order: 1 })]
  let state
  for (let index = 0; index < STICKY_LIMIT + 5; index += 1) {
    state = selectAccount(rows, { policy: 'order', now: NOW, stickyKey: `session-${index}`, state }).state
  }
  assert.equal(Object.keys(state.sticky).length, STICKY_LIMIT)
  assert.equal(Object.hasOwn(state.sticky, 'session-0'), false)
  assert.equal(Object.hasOwn(state.sticky, 'session-4'), false)
  assert.equal(Object.hasOwn(state.sticky, `session-${STICKY_LIMIT + 4}`), true)
})

test('malformed state values are ignored instead of failing the selection', () => {
  const rows = [account('a', { order: 0 }), account('b', { order: 1 })]
  const sticky = selectAccount(rows, { policy: 'order', now: NOW, stickyKey: 's', state: { sticky: { s: 9 }, last: 7, weights: { bad: Number.NaN } } })
  assert.equal(sticky.sticky.hit, false)
  assert.equal(sticky.selected.accountId, 'a')
  const rotated = selectAccount(rows, { policy: 'rotate', now: NOW, state: { last: 7 } })
  assert.equal(rotated.selected.accountId, 'a')
  const weighted = selectAccount(rows, { policy: 'weight', now: NOW, state: { weights: { [keyOf('a')]: 'x', [keyOf('b')]: 4 } } })
  assert.equal(weighted.selected.accountId, 'b')
  for (const value of Object.values(weighted.state.weights)) assert.ok(Number.isFinite(value))
})

// ── invalid input and reporting ─────────────────────────────────────────────
test('unidentifiable and duplicated rows are reported, not thrown', () => {
  const result = selectAccount([
    account('a'),
    { order: 1 },
    null,
    account('a', { order: 2 }),
  ], { policy: 'order', now: NOW })
  assert.deepEqual(result.candidates.map(row => row.accountRef.accountId), ['a'])
  assert.deepEqual(result.skipped.map(row => row.reason), [SKIP_REASON.INVALID, SKIP_REASON.INVALID, SKIP_REASON.DUPLICATE])
  assert.equal(result.selectedIndex, 0)
})

test('no accounts reports its own reason and a neutral state', () => {
  for (const input of [[], undefined, 'nope', { length: 0 }]) {
    const result = selectAccount(input, { policy: 'weight', now: NOW })
    assert.equal(result.reason, SELECTION_REASON.NO_ACCOUNTS)
    assert.equal(result.selected, null)
    assert.deepEqual(result.candidates, [])
    assert.deepEqual(result.skipped, [])
    assert.deepEqual(result.sticky, { key: null, hit: false })
    assert.deepEqual(result.state, { weights: {}, last: null, sticky: {} })
  }
})

test('the selector reports rather than mutates, and repeats its decisions', () => {
  const rows = [account('a', { order: 0, weight: 2 }), account('b', { order: 1, cooldownUntil: NOW + 10 })]
  const state = { weights: { [keyOf('a')]: 1, [keyOf('b')]: 4 }, last: keyOf('b'), sticky: { s: keyOf('b') } }
  const rowsSnapshot = structuredClone(rows)
  const stateSnapshot = structuredClone(state)
  const first = selectAccount(rows, { policy: 'weight', now: NOW, stickyKey: 's', state })
  const second = selectAccount(rows, { policy: 'weight', now: NOW, stickyKey: 's', state })
  assert.deepEqual(rows, rowsSnapshot)
  assert.deepEqual(state, stateSnapshot)
  assert.deepEqual(first, second)
})

test('selectedAccount is the caller row, so allowlists and metadata stay reachable', () => {
  const rows = [account('a', { order: 0, modelAllowlist: ['m'] })]
  const result = selectAccount(rows, { policy: 'order', now: NOW })
  assert.equal(result.selectedAccount, rows[0])
  assert.deepEqual(result.selectedAccount.modelAllowlist, ['m'])
})

test('the selector stays dependency-free, clock-free and network-free', () => {
  const here = path.dirname(fileURLToPath(import.meta.url))
  const source = fs.readFileSync(path.join(here, '../src/route/account-selector.mjs'), 'utf8')
  const imports = source.split('\n').filter(line => /^\s*import\s/.test(line) || /\brequire\s*\(/.test(line))
  assert.deepEqual(imports, [], 'the selector must not import anything')
  for (const forbidden of ['Date.now', 'Math.random', 'fetch(', 'process.env', 'node:fs', 'node:http']) {
    assert.equal(source.includes(forbidden), false, `the selector must not reference ${forbidden}`)
  }
  assert.match(source, /@module src\/route\/account-selector\.mjs/)
})
