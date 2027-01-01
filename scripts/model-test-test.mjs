import assert from 'node:assert/strict'
import { test } from 'node:test'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { measureModelTest, runModelTest, modelAvailability, perfFrom, readPerf, MODEL_TEST_TIMEOUT_MS, PASSIVE_UNAVAILABLE_TTL_MS, AUTO_PROBE_UNAVAILABLE_TTL_MS, MODEL_GONE_TTL_MS } from '../src/model-test.js'
import { createRuntimeStores, createModelRuntime, computeMembership, probeTargetsFor } from '../src/core/runtime.js'
import { createApiRoutes } from '../index.js'
import { CODE } from '../src/http.js'

const text = value => ({ type: 'text-delta', text: value })
const stop = { type: 'finish', reason: { kind: 'stop' } }
async function* chunks(values) { yield* values }
const answer = () => chunks([text('OK'), stop, { type: 'usage', usage: { outputTokens: 7 } }])

test('perfFrom reads a quiet hour as no sample, not as a collapse', () => {
  const hour = rate => ({ success_rate: rate })
  const summary = rates => perfFrom({ success_rate: 96, recent_success_series: rates.map(hour) })
  const quiet = summary([96, 0, 40])
  assert.equal(quiet.settling, undefined)
  assert.deepEqual(quiet.ticks, [96, 0, 40])
  assert.equal(summary([0, 0]).settling, undefined)
  const drop = summary([96, 40, null, 0, 96])
  assert.equal(drop.settling, true)
  assert.equal(drop.newest, 40)
})

// Validation and elapsed-time cases are based on PR #491, extended to cover cancellation and durable results.
test('text test rejects empty, incomplete, reasoning-only and tool replies', async () => {
  for (const values of [[], [stop], [text('  '), stop],
    [{ type: 'reasoning-delta', text: 'thinking' }, stop], [text('OK')],
    [text('OK'), { type: 'finish', reason: { kind: 'max-tokens' } }],
    [{ type: 'tool-call-delta', name: 'bash' }, stop],
    [{ type: 'block-end', block: { type: 'tool-call', name: 'bash' } }, stop]]) {
    await assert.rejects(measureModelTest(chunks(values)))
  }
  const failure = new Error('transport ended')
  await assert.rejects(measureModelTest((async function* () { yield text('OK'); throw failure })()), e => e === failure)
})

test('text test uses an elapsed decode window and accepts usage after finish', async () => {
  const times = [1_790_000_000_000, 1_790_000_000_300, 1_790_000_002_300]
  const result = await measureModelTest(chunks([text('OK'), stop, { type: 'usage', usage: { outputTokens: 100 } }]), () => times.shift())
  assert.equal(result.text, 'OK'); assert.equal(result.sample, 'OK')
  assert.equal(result.totalMs, 2300); assert.equal(result.ttftMs, 300); assert.equal(result.tokensPerSecond, 50)
  assert.equal(MODEL_TEST_TIMEOUT_MS, 300_000)
})

test('test total budget aborts a pending upstream and closes the adapter iterator', async () => {
  let signal, closed = false
  await assert.rejects(runModelTest(current => {
    signal = current
    return { [Symbol.asyncIterator]() { return this }, next: () => new Promise(resolve => current.addEventListener('abort', () => resolve({ done: true }), { once: true })), return: async () => { closed = true; return { done: true } } }
  }, { timeoutMs: 12 }), e => e.code === CODE.timeout)
  assert.equal(signal.aborted, true); assert.equal(closed, true)
})

test('pre-cancelled test never creates a request', async () => {
  const controller = new AbortController(); controller.abort()
  let requested = false
  await assert.rejects(runModelTest(() => { requested = true; return answer() }, { signal: controller.signal }))
  assert.equal(requested, false)
})

function fixture() {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-manual-test-'))
  const stores = createRuntimeStores({ dataDir, logger: { warn() {} } })
  stores.settings.update({ enabled: true, combos: [] })
  const runtime = createModelRuntime({ ...stores, logger: { warn() {} } })
  const id = runtime.catalog[0].id
  return { dataDir, stores, runtime, id, close() { runtime.dispose(); stores.dispose(); fs.rmSync(dataDir, { recursive: true, force: true }) } }
}

test('successful manual sample survives disk reload and newer samples beat an older probe', async () => {
  const f = fixture()
  try {
    f.runtime.adapter.stream = answer
    const result = await f.runtime.testModel(f.id)
    assert.equal(result.ok, true); assert.equal(result.persisted, true)
    const saved = JSON.parse(fs.readFileSync(path.join(f.dataDir, 'availability.json')))
    assert.equal(saved.manualResults[f.id].state, 'available')
    assert.equal(saved.manualResults[f.id].sample, 'OK')
    assert.equal(modelAvailability(f.id, saved).sample, 'OK')
    const reopened = createRuntimeStores({ dataDir: f.dataDir })
    try { assert.deepEqual(reopened.availability.get().manualResults, saved.manualResults) } finally { reopened.dispose() }
    saved.results = { [f.id]: { state: 'unavailable', at: saved.manualResults[f.id].at - 1 } }
    assert.equal(modelAvailability(f.id, saved).availabilitySource, 'manual')
    assert.equal(modelAvailability(f.id, saved).availability, 'available')
    const membership = computeMembership([{ id: f.id }, { id: 'other-model' }], saved, {})
    assert.ok(Object.values(membership).flat().includes(f.id))
    saved.results[f.id].at += 2
    assert.equal(modelAvailability(f.id, saved).availabilitySource, 'probe')
    assert.equal(modelAvailability(f.id, saved).availability, 'unavailable')
  } finally { f.close() }
})

test('failed manual test replaces stale success with unknown and no invented speed', async () => {
  const f = fixture()
  try {
    f.runtime.adapter.stream = answer
    await f.runtime.testModel(f.id)
    f.runtime.adapter.stream = () => chunks([stop])
    await assert.rejects(f.runtime.testModel(f.id), e => e.code === CODE.empty)
    const row = f.stores.availability.get().manualResults[f.id]
    assert.equal(row.state, 'unknown'); assert.match(row.detail, /no response text/)
    assert.equal(row.ttftMs, undefined); assert.equal(row.latencyMs, undefined)
  } finally { f.close() }
})

test('a cancelled request does not erase an earlier measurement', async () => {
  const f = fixture()
  try {
    f.runtime.adapter.stream = answer
    await f.runtime.testModel(f.id)
    const saved = structuredClone(f.stores.availability.get().manualResults)
    let started
    const ready = new Promise(resolve => { started = resolve })
    f.runtime.adapter.stream = options => (async function* () {
      started()
      await new Promise(resolve => options.signal.addEventListener('abort', resolve, { once: true }))
    })()
    const controller = new AbortController()
    const running = f.runtime.testModel(f.id, undefined, { signal: controller.signal })
    await ready; controller.abort()
    await assert.rejects(running)
    assert.deepEqual(f.stores.availability.get().manualResults, saved)
  } finally { f.close() }
})

test('an older overlapping failed test cannot overwrite the newer successful result', async () => {
  const f = fixture()
  try {
    let rejectOld
    let started
    const ready = new Promise(resolve => { started = resolve })
    f.runtime.adapter.stream = () => (async function* () { started(); await new Promise((_, reject) => { rejectOld = reject }); yield stop })()
    const older = f.runtime.testModel(f.id)
    await ready
    f.runtime.adapter.stream = answer
    await f.runtime.testModel(f.id)
    const saved = structuredClone(f.stores.availability.get().manualResults)
    rejectOld(new Error('old failure'))
    await assert.rejects(older, /old failure/)
    assert.deepEqual(f.stores.availability.get().manualResults, saved)
  } finally { f.close() }
})

test('a listing alone is not reported as a successful test', () => {
  assert.equal(modelAvailability('eac/test', {}, true).availabilitySource, 'listing')
  assert.equal(modelAvailability('eac/test', {}, true).availability, 'unknown')
  assert.equal(modelAvailability('eac/test', {}, true).sample, undefined)
})

const BUN_MISSING_DETAIL = 'OpenCode 免费车道推理需要本机 Bun：请安装 Bun（https://bun.sh 或 npm i -g bun）后重试，或把 Bun 可执行文件路径写入 OUR_FREE_MODEL_BUN 环境变量。安装 Bun 后上游仍可能以 403 地区限制或 429 免费额度拒绝；这属于另一层状态。'

test('a cached "no Bun" result stops being reported once a Bun executable resolves', () => {
  const snapshot = { manualResults: { m: { state: 'unknown', source: 'manual', at: 1, detail: BUN_MISSING_DETAIL } } }
  const unavailable = modelAvailability('m', snapshot, false, { bunAvailable: false })
  assert.match(unavailable.detail, /需要本机 Bun/)
  assert.match(unavailable.detail, /403.*429/)
  assert.equal(unavailable.availabilityState, 'transport-unavailable')
  assert.equal(unavailable.availability, 'unknown')
  assert.equal(modelAvailability('m', snapshot, false, { bunAvailable: true }).detail, '')
  // A real model failure is not mistaken for the transport sentence.
  const failed = { manualResults: { m: { state: 'unknown', source: 'manual', at: 1, detail: 'Upstream request failed: model is unavailable' } } }
  assert.equal(modelAvailability('m', failed, false, { bunAvailable: true }).detail, 'Upstream request failed: model is unavailable')
})

test('the summary re-reads Bun on every request instead of replaying the boot value', async () => {
  let ready = false
  const deps = {
    state: () => ({
      catalog: [{ id: 'm', name: 'm', contextWindow: 1000, maxOutput: 100 }],
      settings: {},
      membership: {},
    }),
    availability: {
      get: () => ({
        at: 0, egress: null, lane: null, results: {},
        manualResults: { m: { state: 'unknown', source: 'manual', at: 1, detail: BUN_MISSING_DETAIL } },
      }),
    },
    forwardInfo: () => ({ running: false, port: 0, error: '', lan: {} }),
    update: { status: () => ({}) },
    announcements: { view: () => ({ unread: 0, fetchedAt: 0 }) },
    settings: { get: () => ({ defaultMaxTokens: 4096 }) },
    egressInfo: () => ({}),
    meta: () => ({ version: 'test', distribution: 'self' }),
    bunAvailable: () => ready,
    laneAvailable: () => false,
    channels: () => ({ state: 'unknown', error: '' }),
  }
  const handler = createApiRoutes(deps)
  const read = async () => {
    const res = { status: 0, body: '', writeHead(status) { this.status = status }, end(body) { this.body = body } }
    await handler({ url: '/api/our-free-model/summary', method: 'GET', headers: { host: '127.0.0.1' } }, res)
    assert.equal(res.status, 200)
    return JSON.parse(res.body)
  }
  const before = await read()
  assert.equal(before.bun, false)
  assert.match(before.catalog[0].detail, /需要本机 Bun/)
  ready = true
  const after = await read()
  assert.equal(after.bun, true)
  assert.equal(after.catalog[0].detail, '')
})

test('the transport state is distinct from an upstream model verdict', () => {
  const snapshot = { manualResults: { m: { state: 'unknown', source: 'manual', at: 1, detail: BUN_MISSING_DETAIL } } }
  const local = modelAvailability('m', snapshot, false, { bunAvailable: false })
  assert.deepEqual([local.availability, local.availabilityState], ['unknown', 'transport-unavailable'])
  const region = { manualResults: { m: { state: 'region-blocked', source: 'manual', at: 2, detail: 'HTTP 403 RegionError' } } }
  assert.deepEqual(modelAvailability('m', region, false, { bunAvailable: false }),
    { availabilitySource: 'manual', availability: 'region-blocked', detail: 'HTTP 403 RegionError', probedAt: 2,
      ttftMs: undefined, latencyMs: undefined })
})

test('readPerf keeps a __proto__ model id as its own map entry', async () => {
  const fetchImpl = async () => ({ ok: true, text: async () => JSON.stringify({ data: { models: [
    { model_name: '__proto__', success_rate: 95, avg_latency_ms: 100 },
    { model_name: 'normal-model', success_rate: 50 },
  ] } }) })
  const { models } = await readPerf({ root: 'http://metrics.invalid', fetch: fetchImpl })
  assert.deepEqual(Object.keys(models).sort(), ['__proto__', 'normal-model'])
  assert.equal(Object.hasOwn(models, '__proto__'), true)
  assert.equal(models['__proto__'].rate, 95)
  assert.equal(models['normal-model'].rate, 50)
  assert.equal(Object.getPrototypeOf(models), null)
})

test('text test rejects malformed text deltas instead of stringifying them', async () => {
  for (const value of [{ secret: 'x' }, 12345, ['a', 'b'], true]) {
    await assert.rejects(measureModelTest(chunks([text(value), stop])), /non-string text delta/)
  }
  await assert.rejects(measureModelTest(chunks([text('OK'), text({ bad: 1 }), stop])), /non-string text delta/)
  // A delta with no payload is still just an empty delta, not a malformed one.
  const result = await measureModelTest(chunks([text(null), text(undefined), text('OK'), stop]))
  assert.equal(result.text, 'OK')
})

test('a passive unavailable verdict expires instead of hiding the model forever', () => {
  const now = Date.now()
  const fresh = { results: { m: { state: 'unavailable', source: 'passive', at: now - 1000 } } }
  assert.equal(modelAvailability('m', fresh).availability, 'unavailable')

  const expiredAt = now - PASSIVE_UNAVAILABLE_TTL_MS - 1
  const expired = { results: { m: { state: 'unavailable', source: 'passive', at: expiredAt } } }
  assert.equal(modelAvailability('m', expired).availability, 'unknown')

  // A probe row carries no `source`; it is a measurement, not a transient
  // passive refusal, so the TTL does not apply to it.
  const probed = { results: { m: { state: 'unavailable', at: expiredAt } } }
  assert.equal(modelAvailability('m', probed).availability, 'unavailable')

  // The picker follows the same verdict: the expired model is offered again.
  const snapshot = {
    results: {
      m: { state: 'unavailable', source: 'passive', at: expiredAt },
      ok: { state: 'available', at: now },
    },
  }
  const membership = computeMembership([{ id: 'm' }, { id: 'ok' }], snapshot, {})
  assert.ok(Object.values(membership).flat().includes('m'))
})

test('an automatic probe unavailable verdict expires after six hours', () => {
  const now = Date.now()
  const fresh = { results: { m: { state: 'unavailable', source: 'auto', at: now - 1000 } } }
  assert.equal(modelAvailability('m', fresh).availability, 'unavailable')

  const expired = {
    results: { m: { state: 'unavailable', source: 'auto', at: now - AUTO_PROBE_UNAVAILABLE_TTL_MS - 1 } },
  }
  assert.equal(modelAvailability('m', expired).availability, 'unknown')

  const membership = computeMembership([{ id: 'm' }], expired, {})
  assert.ok(Object.values(membership).flat().includes('m'))
})

test('auto-probe selects every free row while the manual path selects one', () => {
  const catalog = [
    { id: 'free-a' }, { id: 'free-b', pinned: true }, { id: 'free-c' },
    { id: 'eac-a', channel: 'eac' }, { id: 'agg-a', channel: 'aggregate' },
    { id: 'combo-a', channel: 'combo' },
  ]
  assert.deepEqual(probeTargetsFor(catalog, undefined, true).map(row => row.id), ['free-a', 'free-b', 'free-c'])
  assert.deepEqual(probeTargetsFor(catalog, undefined, false).map(row => row.id), ['free-b'])
  assert.deepEqual(probeTargetsFor(catalog, 'free-c', false).map(row => row.id), ['free-c'])
  assert.deepEqual(probeTargetsFor(catalog, 'free-c', true).map(row => row.id), ['free-c'])
})

test('an explicit model-gone failure hides the row for six hours, not forever', () => {
  const now = Date.now()
  const gone = { manualResults: { m: { state: 'unknown', source: 'manual', at: now, detail: 'model "m" not found' } } }
  assert.equal(modelAvailability('m', gone).availability, 'unavailable')
  assert.equal(modelAvailability('m', gone).detail, 'model "m" not found')

  const stale = { manualResults: { m: { state: 'unknown', source: 'manual', at: now - MODEL_GONE_TTL_MS - 1, detail: 'model "m" not found' } } }
  assert.equal(modelAvailability('m', stale).availability, 'unknown')

  // A transient failure is not a model-gone verdict and stays visible.
  const transient = { manualResults: { m: { state: 'unknown', source: 'manual', at: now, detail: 'HTTP 503 upstream unavailable' } } }
  assert.equal(modelAvailability('m', transient).availability, 'unknown')
})
