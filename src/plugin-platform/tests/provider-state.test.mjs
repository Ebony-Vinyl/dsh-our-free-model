// governance: not-registered Real private-directory ACL and authority-lock checks measured 61.9s on Windows, exceeding the 15s contributor budget.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { openProviderState } from '../provider-state.mjs'

const scope = { packageId: 'fixture-provider-state', providerId: 'fixture', accountId: 'account-1' }
function workspace(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-provider-state-')))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  return path.join(root, 'state')
}

test('bound state uses revisions and never accepts an invalid scope/key/value', async t => {
  const state = await openProviderState({ directory: workspace(t) }), bound = state.bind(scope)
  assert.deepEqual(await bound.read('models'), { revision: 0, value: null })
  const first = await bound.compareAndSwap('models', 0, { models: ['raccoon-1'] })
  assert.deepEqual(first, { revision: 1, value: { models: ['raccoon-1'] } })
  assert.deepEqual(await bound.read('models'), first)
  await assert.rejects(bound.compareAndSwap('models', 0, { models: [] }), { code: 'HOST_STATE_REVISION_CONFLICT' })
  await assert.rejects(() => bound.read('../outside'), { code: 'HOST_STATE_INVALID_KEY' })
  await assert.rejects(() => bound.read(1), { code: 'HOST_STATE_INVALID_KEY' })
  assert.throws(() => state.bind({ packageId: 'Bad', providerId: 'fixture', accountId: 'a' }), { code: 'HOST_STATE_INVALID_SCOPE' })
  assert.throws(() => bound.compareAndSwap('profile', 0, { auth: { refreshToken: 'must-not-persist' } }), { code: 'HOST_STATE_CREDENTIAL_FIELD_DENIED' })
  assert.throws(() => state.reconcilePackagePurges({ Bad: '11111111-1111-4111-8111-111111111111' }), { code: 'HOST_STATE_INVALID_SCOPE' })
  assert.throws(() => state.reconcilePackagePurges({ [scope.packageId]: 'not-an-epoch' }), { code: 'HOST_STATE_CORRUPT' })
  await state.close()
})

test('action leases serialize same account and persist only through bound CAS', async t => {
  const state = await openProviderState({ directory: workspace(t) }), bound = state.bind(scope), order = [], gate = Promise.withResolvers()
  const first = bound.withActionLease('checkin', async () => { order.push('first'); await gate.promise; order.push('first-done'); return 3 })
  const second = bound.withActionLease('checkin', async () => { order.push('second'); return 4 })
  await new Promise(resolve => setImmediate(resolve)); assert.deepEqual(order, ['first'])
  gate.resolve(); assert.equal(await first, 3); assert.equal(await second, 4); assert.deepEqual(order, ['first', 'first-done', 'second'])
  await state.close()
})

test('state survives close/reopen and package purge removes records by epoch', async t => {
  const directory = workspace(t), first = await openProviderState({ directory }), bound = first.bind(scope)
  await bound.compareAndSwap('usage', 0, { credits: 7 })
  const leaseStarted = Promise.withResolvers(), releaseLease = Promise.withResolvers()
  const action = bound.withActionLease('checkin', async ({ signal }) => {
    leaseStarted.resolve(signal)
    await releaseLease.promise
    return bound.compareAndSwap('receipt', 0, { claimed: true })
  })
  action.catch(() => {})
  const actionSignal = await leaseStarted.promise
  await first.reconcilePackagePurges({ [scope.packageId]: '11111111-1111-4111-8111-111111111111' })
  assert.equal(actionSignal.aborted, true)
  releaseLease.resolve()
  await assert.rejects(action, { code: 'HOST_STATE_EPOCH_REVOKED' })
  await assert.rejects(() => bound.read('usage'), { code: 'HOST_STATE_EPOCH_REVOKED' })
  await first.close()
  assert.equal(first.status().closed, true)
  await first.close()
  assert.throws(() => first.bind(scope), { code: 'HOST_STATE_CLOSED' })
  const second = await openProviderState({ directory }), again = second.bind(scope)
  assert.deepEqual(await again.read('usage'), { revision: 0, value: null })
  await assert.rejects(() => bound.read('usage'), { code: 'HOST_STATE_CLOSED' })
  await second.close()
})

test('caller cancellation reaches an active lease and blocks its late state write', async t => {
  const controller = new AbortController(), state = await openProviderState({ directory: workspace(t) }), bound = state.bind(scope, { signal: controller.signal }), entered = Promise.withResolvers(), release = Promise.withResolvers()
  const action = bound.withActionLease('cancel-me', async ({ signal }) => {
    entered.resolve(signal)
    await release.promise
    return bound.compareAndSwap('late-write', 0, { accepted: true })
  })
  const leaseSignal = await entered.promise
  controller.abort()
  assert.equal(leaseSignal.aborted, true)
  assert.equal(state.status().leases, 1)
  release.resolve()
  await assert.rejects(action, { code: 'HOST_STATE_CANCELLED' })
  assert.equal(state.status().leases, 0)
  assert.deepEqual(await state.bind(scope).read('late-write'), { revision: 0, value: null })
  await state.close()
})

