import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  autoComboDraft, buildComboCatalog, comboChain, explainCombo, listedComboMembers,
  normalizeCombos, previewCombo, resetRotation,
} from '../src/combos.js'
import { publicModelRows } from '../src/core/completion.js'
import { FreeModelAdapter } from '../src/adapter.js'

const now = 1_800_000_000_000
const rows = [
  { id: 'a/m1', providerId: 'a', channel: 'aggregate', modelId: 'm1', contextWindow: 128000, reasoning: true },
  { id: 'b/m1', providerId: 'b', channel: 'aggregate', modelId: 'm1', contextWindow: 128000, reasoning: true },
  { id: 'c/m2', providerId: 'c', channel: 'aggregate', modelId: 'm2', contextWindow: 128000, reasoning: true },
]
const [a, b, c] = rows.map(row => row.id)
const entry = (strategy, extra = {}) => ({
  id: 'combo:t', name: 't', channel: 'combo', combo: [a, b, c], strategy, stickyLimit: 1,
  stays: 'off', listed: true, ...extra,
})
const ids = list => list.map(row => row.id)
const quota = (remainingPercent, resetInMs = 60_000) => ({
  status: 'ok', checkedAt: new Date(now).toISOString(),
  windows: [{ remainingPercent, resetsAt: new Date(now + resetInMs).toISOString() }],
})

test('fast ranks by measured first-token latency and unknown latency last', () => {
  resetRotation()
  const fast = entry('fast')
  assert.deepEqual(ids(comboChain(fast, rows, { now, latency: { [a]: 900, [b]: 250 } })), [b, a, c])
  assert.deepEqual(ids(comboChain(fast, rows, {
    now, latency: { [a]: 900, [c]: 50, [b]: 250 }, health: { [b]: { blockedUntil: now + 1000 } },
  })), [c, a, b])
  assert.deepEqual(ids(comboChain(fast, rows, {
    now, latency: { [a]: 900, [b]: 250 }, quota: { [b]: quota(0) },
  })), [a, c])
})

test('stays=session keeps the member that answered and moves off a resting one; strict never moves', () => {
  resetRotation()
  const session = entry('fallback', { stays: 'session' })
  assert.deepEqual(ids(comboChain(session, rows, { now, sessionId: 's1' })), [a, b, c])
  const bench = { health: { [a]: { blockedUntil: now + 1000 } } }
  assert.equal(ids(comboChain(session, rows, { now, sessionId: 's1', ...bench }))[0], b)
  assert.equal(ids(comboChain(session, rows, { now, sessionId: 's1' }))[0], b)
  assert.equal(ids(comboChain(session, rows, { now, sessionId: 's2' }))[0], a)

  resetRotation()
  assert.deepEqual(ids(comboChain(session, rows, { now, sessionId: 's3', peek: true })), [a, b, c])
  assert.deepEqual(ids(comboChain(session, rows, { now, sessionId: 's3' })), [a, b, c])
  assert.equal(ids(comboChain(session, rows, { now, sessionId: 's3', peek: true }))[0], a)

  resetRotation()
  const strict = entry('fallback', { stays: 'strict' })
  assert.deepEqual(ids(comboChain(strict, rows, { now, sessionId: 's1' })), [a])
  assert.deepEqual(ids(comboChain(strict, rows, {
    now, sessionId: 's1', health: { [a]: { blockedUntil: now + 1000 } }, quota: { [a]: quota(0) },
  })), [a])
  assert.deepEqual(ids(comboChain(strict, rows, { now, sessionId: 's2' })), [a])
})

test('listed:false hides its member models from listings while the group stays listed', () => {
  const hiddenCombos = [{ id: 'combo:hidden', name: 'Hidden', models: [a, b], listed: false }]
  assert.deepEqual([...listedComboMembers(hiddenCombos)].sort(), [a, b].sort())
  assert.deepEqual([...listedComboMembers([
    { id: 'combo:hidden', name: 'Hidden', models: [a, b], listed: false },
    { id: 'combo:shown', name: 'Shown', models: [b] },
  ])], [a])
  assert.equal(listedComboMembers([{ id: 'combo:hidden', name: 'Hidden', models: [a], listed: false, enabled: false }]).size, 0)

  const catalog = [...rows, ...buildComboCatalog(normalizeCombos(hiddenCombos), rows)]
  const snapshot = {
    catalog,
    membership: { 'our-free-model': catalog.map(row => row.id) },
    settings: { combos: hiddenCombos },
  }
  const listedIds = publicModelRows(snapshot).map(row => row.id)
  assert.equal(listedIds.includes(a), false)
  assert.equal(listedIds.includes(b), false)
  assert.equal(listedIds.includes('combo:hidden'), true)
})

test('autoComboDraft prefers the same model name across providers', () => {
  const catalog = [
    { id: 'p1/model-x', providerId: 'p1', channel: 'aggregate', modelId: 'model-x', contextWindow: 128000, reasoning: true },
    { id: 'p2/model-x', providerId: 'p2', channel: 'aggregate', modelId: 'model-x', contextWindow: 128000, reasoning: true },
    { id: 'p3/model-y', providerId: 'p3', channel: 'aggregate', modelId: 'model-y', contextWindow: 256000, reasoning: true },
  ]
  const draft = autoComboDraft({ catalog, routing: { eligible: catalog.map(row => row.id) } }, [], now)
  assert.deepEqual(draft.models, ['p1/model-x', 'p2/model-x'])
})

test('explainCombo and previewCombo carry reasons without consuming cursors', () => {
  resetRotation()
  const smart = entry('smart')
  const order = explainCombo(smart, rows, { now, quota: { [a]: quota(80, 7_200_000), [b]: quota(60, 3_600_000) } })
  assert.equal(order[0].id, b)
  assert.equal(order[0].reason, 'reset-soonest')
  const unknown = explainCombo(smart, rows, { now })
  assert.equal(unknown[0].reason, 'quota-unknown')

  const fastOrder = explainCombo(entry('fast'), rows, { now, latency: { [a]: 900, [b]: 100 } })
  assert.deepEqual(fastOrder.map(row => row.reason), ['fastest', 'latency-order', 'latency-unknown'])

  const session = entry('fallback', { stays: 'session' })
  comboChain(session, rows, { now, sessionId: 's9' })
  assert.equal(explainCombo(session, rows, { now, sessionId: 's9' })[0].reason, 'sticky-session')

  const preview = previewCombo(normalizeCombos([]), [a, b], 'fast', { catalog: rows, routing: { now, latency: { [a]: 900, [b]: 100 } } })
  assert.deepEqual(preview.order.map(row => [row.id, row.reason]), [[b, 'fastest'], [a, 'latency-order']])
})

test('normalizeCombos keeps the new fields and stays idempotent', () => {
  const normalized = normalizeCombos([{
    id: 'combo:t', name: 't', models: [a, b], strategy: 'fast', stickyLimit: 2,
    stays: 'session', listed: false, context: 256000, compact: 200000,
  }])
  assert.deepEqual(normalized[0].stays, 'session')
  assert.equal(normalized[0].listed, false)
  assert.equal(normalized[0].context, 256000)
  assert.equal(normalized[0].compact, 200000)
  assert.deepEqual(normalizeCombos(JSON.parse(JSON.stringify(normalized))), normalized)
  const plain = normalizeCombos([{ id: 'combo:p', name: 'p', models: [a] }])[0]
  assert.equal('stays' in plain, false)
  assert.equal('listed' in plain, false)
})

test('runCombo passes the turn session id to the chain so session and strict stays stick on the dispatch path', async () => {
  const adapter = new FreeModelAdapter({ recordTurn() {}, warn() {} })
  const routing = { paused: new Set(), quota: {}, usage: {}, health: {}, latency: {} }
  const snapshot = { settings: { combos: [] }, catalog: rows, routing }
  let attempted = []
  let failFirst = false
  adapter.runSingle = async function* (_options, row) {
    attempted.push(row.id)
    if (failFirst) {
      yield { type: 'finish', reason: { kind: 'error', failure: { code: 'server_error', message: 'down' } } }
      return { advance: true, verdict: null, ok: false }
    }
    yield { type: 'text-delta', index: 0, text: 'OK' }
    yield { type: 'finish', reason: { kind: 'stop' } }
    return { ok: true }
  }
  const run = async (chain, sessionId = 'forward:conv-1') => {
    attempted = []
    for await (const _chunk of adapter.runCombo({ sessionId, messages: [{ role: 'user', content: 'hi' }] }, chain, snapshot)) { /* drain */ }
    return [...attempted]
  }

  resetRotation()
  const strict = entry('fallback', { stays: 'strict' })
  assert.deepEqual(await run(strict, 'forward:conv-strict'), [a])
  failFirst = true
  assert.deepEqual(await run(strict, 'forward:conv-strict'), [a], 'strict affinity never falls through to another member')
  failFirst = false

  resetRotation()
  const session = entry('smart', { stays: 'session' })
  assert.deepEqual(await run(session, 'forward:conv-session'), [a])
  routing.health = { [a]: { blockedUntil: Date.now() + 60_000 } }
  assert.deepEqual(await run(session, 'forward:conv-session'), [b])
  routing.health = {}
  assert.deepEqual(await run(session, 'forward:conv-session'), [b], 'a recovered member does not pull the conversation back')
})
