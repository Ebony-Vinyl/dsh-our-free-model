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

test('channel rows aggregate only their own provider and scope, without internal identifiers', () => {
  const stats = store()
  const account = { provider: 'trae', id: 'shared-id', nickname: 'fixture' }
  function sample(scope, provider, model, kind) {
    recordAccountHealth(stats, {
      account: healthId(scope, provider, account.id), target: healthId(model), at: now, kind,
      firstMs: 5, elapsedMs: 10, enforced: kind === 'rate_limit', cooldownUntil: now + minute,
    })
  }
  sample('channel', 'trae', 'first', 'ok')
  sample('channel', 'trae', 'second', 'rate_limit')
  sample('channel', 'qoder', 'third', 'upstream')
  sample('subscription', 'trae', 'fourth', 'client')
  const rows = [account, { ...account, provider: 'qoder' }, { ...account, id: 'other' }]
  const [trae, qoder, other] = accountsWithHealth(rows, stats.get(), now, 'channel')
  assert.deepEqual(Object.keys(trae).sort(), [...Object.keys(account), 'health'].sort())
  assert.equal(trae.health.calls, 2)
  assert.equal(trae.health.successPercent, 50)
  assert.equal(trae.health.cooldownUntil, now + minute)
  assert.deepEqual(trae.health.failures, { rate_limit: 1 })
  assert.equal(trae.health.firstP50, 5)
  assert.equal(trae.health.totalP95, 10)
  assert.deepEqual(qoder.health.failures, { upstream: 1 })
  assert.equal(other.health, null)
  assert.deepEqual(accountsWithHealth([account], stats.get(), now)[0].health.failures, { client: 1 })
  assert.doesNotMatch(JSON.stringify(trae.health), /[a-f0-9]{32}|shared-id|fixture/)
  assert.ok(!Object.hasOwn(account, 'health'))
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

test('paused managed models are never quota candidates, even with stored readings', () => {
  const paused = 'eac_models/eac/nemotron-3-ultra'
  const shared = 'eac/nemotron-3-ultra'
  const stats = store()
  const reading = (at, remaining) => {
    const a = account(at, remaining)
    a.models = [paused]
    a.quota.windows[0].model = paused
    return a
  }
  const first = reading(now - 5 * minute, 40)
  const second = reading(now, 30)
  observeQuota(stats, first)
  observeQuota(stats, second)
  assert.equal(quotaForecast(second, stats.get(), now), null)
  assert.equal(stats.get().quotaHistory, undefined)

  // Even a pre-existing pair of readings cannot make a retired model usable.
  const old = healthId('window', second.provider, second.id, 'week', paused)
  stats.update({ quotaHistory: { [old]: { at: now, remaining: 30, resetAt: now + 60 * minute,
    previous: { at: now - 5 * minute, remaining: 40 } } } })
  for (const entry of [first, second]) {
    entry.models.push(shared)
    entry.quota.windows.push({ ...entry.quota.windows[0], id: 'live', model: shared, remainingPercent: entry === first ? 35 : 30 })
    observeQuota(stats, entry)
  }
  const [visible] = accountsWithHealth([second], stats.get(), now)
  assert.equal(visible.forecast.depletedAt, now + 30 * minute)
  assert.deepEqual(visible.models, [shared])
  assert.deepEqual(visible.quota.windows.map(row => row.model), [shared])
  assert.equal(second.quota.windows.length, 2)
  assert.equal(second.models.length, 2)
  const removed = { ...second, provider: 'eac_models' }
  assert.deepEqual(accountsWithHealth([removed], stats.get(), now, 'channel'), [])
  assert.deepEqual(accountsWithHealth([removed], stats.get(), now), [])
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
    assert.ok(copy['health.restricted'] && copy['health.restricted'] !== 'health.restricted')
    assert.notEqual(copy['health.restricted'], copy['health.unavailable'])
    assert.equal(view.metrics[3][1], '—')
    assert.equal(view.metrics[4][1], '12 / 25 ms')
    assert.ok(view.cooling)
    assert.equal(healthView(sample, now + 1000).status, copy['health.ready'])
    assert.equal(forecastText(null, now), copy['health.unknownEta'])
    const eta = { validUntil: now + 60000, depletedAt: now + 15 * minute }
    for (const [minutes, cn, en] of [[15, '15分钟', '15 minutes'], [59, '59分钟', '59 minutes'],
      [60, '1小时', '1 hour'], [90, '1.5小时', '1.5 hours'], [1440, '1天', '1 day'], [3600, '2.5天', '2.5 days']]) {
      const text = forecastText({ ...eta, depletedAt: now + minutes * minute }, now)
      assert.equal(text, lang === 'zh' ? '约 ' + cn + '后用完' : 'About ' + en + ' to depletion')
    }
    assert.equal(forecastText(eta, now + minute), copy['health.unknownEta'])
    assert.equal(forecastText({ ...eta, depletedAt: null }, now), copy['health.later'])
    `], { cwd: new URL('../', import.meta.url) })
  }
})

test('restricted failures are counted separately from unavailable models without active cooldowns', async () => {
  const stats = store()
  const id = healthId('channel', 'raccoon', 'acc-1')
  recordAccountHealth(stats, { account: id, target: healthId('m'), at: now, kind: 'restricted', cooldownUntil: 0, enforced: false })
  recordAccountHealth(stats, { account: id, target: healthId('m'), at: now + 1000, kind: 'restricted', cooldownUntil: 0, enforced: false })
  recordAccountHealth(stats, { account: id, target: healthId('m'), at: now + 2000, kind: 'rate_limit', cooldownUntil: 0, enforced: false })
  const summary = summarizeHealth(stats.get(), 7, now + 3000)
  assert.equal(summary.calls, 3)
  assert.deepEqual(summary.failures, { restricted: 2, rate_limit: 1 })
  assert.equal(summary.cooling, 0)
  assert.equal(summary.cooldownUntil, null)
})

// Mount the standalone build of the real shared account list. An anchor
// change, accidentally moving the readout outside its row, or indexing by
// position after a reorder must be visible even without a browser.
test('standalone channel rows keep health with their own balance and actions across reordering', async () => {
  const { standaloneSharedUi } = await import('./lib/standalone-shared-ui.mjs')
  const { transformSync } = await import('esbuild')
  const bundle = standaloneSharedUi().load('\0ofm-shared-client')
  const module = { exports: {} }
  const slots = []
  let i = 0
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children: children.flat() }),
    Fragment: 'fragment',
    useState(initial) {
      const n = i++
      if (!(n in slots)) slots[n] = typeof initial === 'function' ? initial() : initial
      return [slots[n], next => { slots[n] = typeof next === 'function' ? next(slots[n]) : next }]
    },
    useRef(initial) { return slots[i++] ??= { current: initial } },
    useEffect() {}, useCallback: fn => fn, useMemo: fn => fn(),
  }
  const code = transformSync(bundle, { format: 'cjs' }).code
  new Function('module', 'exports', 'require', code)(module, module.exports, () => react)
  const { ChannelCard, CHANNEL_PROVIDERS, DICT } = module.exports.shared
  const accounts = [{ id: 'a', health: { calls: 7 } }, { id: 'b', health: null }]
  const props = {
    channel: CHANNEL_PROVIDERS.find(row => row.id === 'trae'),
    status: { accounts: { total: 2, enabled: 2 }, models: { total: 0 } },
    t: key => DICT.zh[key], onError: (_channel, error) => { throw error }, onChanged() {},
    rpc: async method => {
      if (method === 'account.list') return { accounts }
      if (method === 'credits.status') return { accounts: [] }
      if (method === 'credits.balances') return { accounts: accounts.map(row => ({ accountId: row.id, balance: { total: 20 } })) }
      assert.fail('unexpected call ' + method)
    },
    renderAccountHealth: row => react.createElement('readout', { calls: row?.calls ?? null }),
  }
  const all = node => !node?.type ? [] : [node, ...node.children.flatMap(all)]
  const render = () => { i = 0; return all(ChannelCard(props)) }
  const toggle = () => render().find(node => node.props.className === 'ofm_foldtoggle' && node.children.includes(DICT.zh['chan.fold.accounts'])).props.onClick()
  for (const order of [accounts, [...accounts].reverse()]) {
    accounts.splice(0, accounts.length, ...order)
    toggle()
    await new Promise(resolve => setImmediate(resolve))
    const rows = render().filter(node => node.props.className?.split(' ').includes('ofm_acct'))
    assert.equal(rows.length, 2)
    for (const [index, row] of rows.entries()) {
      assert.equal(row.props.key, order[index].id)
      assert.ok(row.children.some(child => child?.props?.className === 'ofm_acctacts'))
      assert.ok(row.children.some(child => child?.props?.className === 'ofm_creditbadge strong'))
      assert.deepEqual(row.children.filter(child => child?.type === 'readout').map(child => child.props.calls),
        [order[index].health?.calls ?? null])
    }
    toggle()
  }
})
