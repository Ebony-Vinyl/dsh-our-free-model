import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createInferenceRouter } from '../router.mjs'
import { createEvents } from '../../events.mjs'
import { publicJson } from '../../contracts.mjs'
const deferred = () => { let resolve; const promise = new Promise(r => { resolve = r }); return { promise, resolve } }
function setup({ idleMs = 10000, fail = false, loading } = {}) {
  let loaded = null
  const events = [], operations = []
  const engine = {
    start: async (r, job) => { operations.push(`start:${r.modelId}`); if (loading) await loading(job.signal); job.signal.throwIfAborted(); if (fail && r.modelId === 'b') throw new Error('load failed'); loaded = r.modelId; return { loadMs: 3 } },
    stop: async () => { operations.push(`stop:${loaded}`); loaded = null },
    withConnection: async fn => fn({}), close: async () => { loaded = null },
  }
  const router = createInferenceRouter({ events: { publish: (type, data) => events.push({ type, data }) } }, { engine, getModel: async id => ({ id, installed: true, modelPath: '/owned/model.gguf' }), idleMs })
  return { router, events, operations }
}

test('swap drains active request and queued next model unblocks in FIFO order', async () => {
  const { router: r, operations, events } = setup(), latch = deferred(), entered = deferred()
  try {
    const first = r.withModel('a', async () => { entered.resolve(); await latch.promise; return 'A' })
    await entered.promise
    const second = r.withModel('b', async () => 'B')
    await delay(5); assert.deepEqual(operations, ['start:a']); assert.equal(r.snapshot().queuedRequests, 1)
    latch.resolve(); assert.equal(await first, 'A'); assert.equal(await second, 'B')
    assert.deepEqual(operations, ['start:a', 'stop:a', 'start:b'])
    assert.equal(r.snapshot().counters[0].completed, 1)
    assert.ok(events.some(e => e.type === 'llm.unloaded' && e.data.modelId === 'a'))
  } finally { latch.resolve(); await r.close() }
})

test('VRAM lease grants only after idle stop, denies busy, blocks LLM until released', async () => {
  const events = createEvents(), observed = [], stop = deferred(), entered = deferred()
  events.subscribe(e => observed.push(e))
  const engine = { start: async () => ({}), stop: async () => { entered.resolve(); await stop.promise }, withConnection: fn => fn({}), close: async () => {} }
  const r = createInferenceRouter({ events }, { engine, getModel: async id => ({ id, modelPath: '/test', estimatedVramBytes: 1000 }) })
  try {
    await r.start('a')
    events.publish('vram.request', { leaseId: 'lease1', jobId: 'j1', engineId: 'image', kind: 'image', minimumBytes: 500 })
    await entered.promise
    assert.ok(!observed.some(e => e.type === 'vram.granted'))
    stop.resolve(); await delay(5)
    assert.ok(observed.some(e => e.type === 'vram.granted' && e.data.leaseId === 'lease1'))
    await assert.rejects(r.start('a'), { code: 'LH_BUSY' })
    events.publish('vram.released', { leaseId: 'lease1', jobId: 'j1' })
    const latch = deferred(), active = deferred(), first = r.withModel('a', async () => { active.resolve(); await latch.promise })
    await active.promise
    events.publish('vram.request', { leaseId: 'lease2', jobId: 'j2', engineId: 'image', kind: 'image', minimumBytes: 100 })
    assert.ok(observed.some(e => e.type === 'vram.denied' && e.data.reason === 'LLM_BUSY'))
    latch.resolve(); await first
  } finally { stop.resolve(); await r.close(); events.close() }
})
test('cancel while loading leaves none and later request can load', async () => {
  let once = true
  const { router: r } = setup({ loading: async signal => { if (once) { once = false; await delay(300, undefined, { signal }) } } })
  try {
    const c = new AbortController(), first = r.withModel('a', async () => 'bad', { signal: c.signal })
    setTimeout(() => c.abort(), 10)
    await assert.rejects(first); assert.equal(r.snapshot().state, 'unloaded')
    assert.equal(await r.withModel('b', async () => 'ok'), 'ok')
    assert.equal(r.snapshot().counters[0].cancelled, 1)
  } finally { await r.close() }
})
test('idle unload and failed swap never claim success', async () => {
  const { router: r } = setup({ idleMs: 15, fail: true })
  try {
    await r.start('a'); await assert.rejects(r.start('b'))
    assert.equal(r.snapshot().modelId, null); assert.equal(r.snapshot().state, 'unloaded')
    await r.start('a'); await delay(40)
    assert.equal(r.snapshot().modelId, null)
  } finally { await r.close() }
})
test('queued cancellation releases queue capacity and explicit unload waits for stream', async () => {
  const { router: r } = setup(), latch = deferred(), entered = deferred()
  try {
    const first = r.withModel('a', async () => { entered.resolve(); await latch.promise })
    await entered.promise
    const c = new AbortController(), second = r.withModel('b', () => 'never', { signal: c.signal })
    c.abort(); await assert.rejects(second, { code: 'LH_CANCELLED' })
    const unloaded = r.unload('a'); assert.equal(r.snapshot().activeRequests, 1)
    latch.resolve(); await first; await unloaded
    assert.equal(r.snapshot().state, 'unloaded')
  } finally { latch.resolve(); await r.close() }
})

test('loaded model identity and effective tuning stay in host lease, not public router snapshots', async () => {
  const spec = { id: 'a', installed: true, modelPath: '/owned/private-model.gguf', files: [{ sha256: 'a'.repeat(64) }] }
  const engine = { start: async () => ({ tuning: { resolved: { context: 2048, cacheTypeK: 'f16', cacheTypeV: 'q8_0' } } }),
    stop: async () => {}, withConnection: callback => callback({}), close: async () => {} }
  const r = createInferenceRouter({}, { engine, getModel: async () => spec })
  try {
    await r.withModel('a', async (_, lease) => {
      assert.equal(lease.model.modelPath, spec.modelPath); assert.equal(lease.effectiveConfig.context, 2048)
      lease.effectiveConfig.context = 999
      assert.equal(r.snapshot().activeRequests, 1)
      const snapshot = publicJson(r.snapshot())
      assert.doesNotMatch(JSON.stringify(snapshot), /private-model|modelPath|effectiveConfig/)
    })
    await r.withModel('a', (_, lease) => { assert.equal(lease.effectiveConfig.context, 2048) })
  } finally { await r.close() }
})
