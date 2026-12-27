import assert from 'node:assert/strict'
import test from 'node:test'
import {
  buildQuotaView, createQuotaCenter, mergeQuotaAccount,
  normalizeLegacy, normalizeNative, normalizeSubscription,
} from '../../quota-center.mjs'

const at = Date.UTC(2026, 11, 26, 8, 0, 0)
const stats = initial => {
  let value = structuredClone(initial)
  return {
    get: () => value,
    update: patch => { value = { ...value, ...structuredClone(patch) }; return value },
    edit: mutate => { value = mutate(structuredClone(value)); return value },
  }
}
const store = () => stats({ quotaCenter: { version: 1, settings: { autoRefreshMinutes: 0, thresholds: [50, 20, 10], alerts: true }, accounts: {}, history: {} } })

test('normalizes official subscription windows and credits without inventing zero', () => {
  const account = normalizeSubscription({
    provider: 'codex', id: 'a', label: 'Codex A', enabled: true,
    quota: {
      status: 'ok', checkedAt: new Date(at).toISOString(), plan: 'Pro',
      windows: [{ id: 'five_hour', remainingPercent: 72, resetsAt: new Date(at + 3600_000).toISOString() }],
      balance: { amount: 11.5, unit: 'credits', available: true, unlimited: false },
    },
  }, at)
  assert.equal(account.provider.kind, 'subscription')
  assert.equal(account.windows.length, 1)
  assert.equal(account.windows[0].remainingPercent, 72)
  assert.equal(account.credits.amount, 11.5)
  assert.equal(account.source.kind, 'official')
})

test('native usage keeps unknown distinct from zero and preserves units', () => {
  const account = normalizeNative({ packageId: 'qoder', providerId: 'qoder', accountId: 'n1' }, {
    state: 'known', fetchedAt: at, credits: 0, plan: 'Free',
    windows: [
      { id: 'weekly', state: 'known', unit: 'percent', used: 80, limit: 100, remaining: 20, resetsAt: at + 86400_000 },
      { id: 'requests', state: 'unknown', unit: 'requests', used: null, limit: null, remaining: null, resetsAt: null },
    ],
  }, { name: 'Qoder' }, at)
  assert.equal(account.credits.amount, 0)
  assert.equal(account.windows[1].state, 'unknown')
  assert.equal(account.windows[1].remainingPercent, null)
  assert.equal(account.source.kind, 'official')
})

test('a failed refresh keeps the last official reading and marks it stale', () => {
  const good = normalizeSubscription({
    provider: 'claude', id: 'a', enabled: true,
    quota: { status: 'ok', checkedAt: new Date(at).toISOString(), windows: [{ id: 'seven_day', remainingPercent: 55, resetsAt: at + 86400_000 }] },
  }, at)
  const failure = normalizeNative({ packageId: 'p', providerId: 'q', accountId: 'x' }, {
    state: 'error', fetchedAt: null, windows: [], credits: null,
    error: { code: 'AUTH_REQUIRED', message: 'expired' },
  }, { name: 'Q' }, at + 1000)
  const merged = mergeQuotaAccount(good, { ...failure, key: good.key }, at + 1000)
  assert.equal(merged.windows[0].remainingPercent, 55)
  assert.equal(merged.source.stale, true)
  assert.equal(merged.source.error.code, 'AUTH_REQUIRED')
})

test('groups accounts by provider and never sums different units', () => {
  const first = normalizeSubscription({
    provider: 'codex', id: 'a', label: 'A', enabled: true,
    quota: { status: 'ok', checkedAt: new Date(at).toISOString(), windows: [{ id: 'five_hour', remainingPercent: 60, resetsAt: at + 3600_000 }] },
  }, at)
  const second = normalizeSubscription({
    provider: 'codex', id: 'b', label: 'B', enabled: true,
    quota: { status: 'ok', checkedAt: new Date(at).toISOString(), windows: [{ id: 'five_hour', remainingPercent: 15, resetsAt: at + 3600_000 }] },
  }, at)
  const native = normalizeNative({ packageId: 'p', providerId: 'q', accountId: 'n' }, {
    state: 'known', fetchedAt: at, credits: 4, windows: [{ id: 'requests', state: 'known', unit: 'requests', used: 4, limit: 10, remaining: 6, resetsAt: null }],
  }, { name: 'Q' }, at)
  const view = buildQuotaView({
    accounts: { [first.key]: first, [second.key]: second, [native.key]: native },
    usage: { providers: [] }, now: at,
  })
  assert.equal(view.providers.length, 2)
  assert.equal(view.providers.find(row => row.id === 'codex').accounts.length, 2)
  assert.equal(view.providers.find(row => row.id === 'codex').nearExhaustion, 1)
  assert.deepEqual(view.summary.availableQuota, [{ unit: 'requests', amount: 6 }])
  assert.deepEqual(view.summary.credits, [{ unit: 'credits', amount: 4 }])
})

test('refresh collects subscriptions, native usage and classic balances', async () => {
  const stores = store()
  const subscriptions = {
    list: () => [{ provider: 'codex', id: 'sub', label: 'Codex', enabled: true, quota: { status: 'ok', checkedAt: new Date(at).toISOString(), windows: [{ id: 'weekly', remainingPercent: 44 }] } }],
    refreshQuota: async () => {},
  }
  const candidate = {
    dispatch: async ({ method }) => {
      if (method === 'channels.list') return { channels: [{ packageId: 'qoder', providerId: 'qoder', name: 'Qoder', accounts: [{ accountRef: { packageId: 'qoder', providerId: 'qoder', accountId: 'n1' }, enabled: true, state: 'ready' }] }] }
      return { state: 'known', fetchedAt: at, plan: 'Free', credits: 9, windows: [{ id: 'weekly', state: 'known', unit: 'percent', used: 30, limit: 100, remaining: 70, resetsAt: null }] }
    },
  }
  const channels = {
    rpc: async ({ method, payload }) => {
      if (method !== 'credits.balances') throw new Error('unexpected')
      return { ok: true, value: { accounts: [{ accountId: 'legacy', nickname: 'Legacy', balance: { total: 7.5, packages: [{ name: 'Plan', unit: 'credits', remaining: 7.5, total: 10, used: 2.5, active: true }] } }], windowDays: 30 } }
    },
  }
  const quota = createQuotaCenter({
    stores, subscriptions, nativeCandidate: candidate, channels, now: () => at,
    usageReadModel: { query: async () => ({ providers: [] }) },
  })
  await quota.refresh()
  const view = await quota.view()
  assert.ok(view.providers.some(row => row.id === 'codex'))
  assert.ok(view.providers.some(row => row.id === 'qoder'))
  assert.ok(view.providers.some(row => row.id === 'lobsterai'))
  assert.ok(view.accounts.some(row => row.account.id === 'legacy' && row.credits.amount === 7.5))
  quota.close()
})

test('settings validate thresholds and schedule only bounded values', () => {
  const quota = createQuotaCenter({ stores: store(), now: () => at })
  quota.setSettings({ thresholds: [10, 500, 20, 20], autoRefreshMinutes: 15 })
  assert.deepEqual(quota.settings().thresholds, [20, 10])
  assert.equal(quota.settings().autoRefreshMinutes, 15)
  quota.setSettings({ autoRefreshMinutes: -1 })
  assert.equal(quota.settings().autoRefreshMinutes, 0)
  quota.close()
})
