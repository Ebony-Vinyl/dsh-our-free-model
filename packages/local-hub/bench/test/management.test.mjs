import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { createHash } from 'node:crypto'
import { managementFixture, sse } from '../../inference/test/management-support.mjs'
import { createJobs } from '../../jobs.mjs'
import { emptyTrial } from '../harness.mjs'
import { LocalHubError } from '../../contracts.mjs'

const input = { modelId: 'tiny', prompt: 'management-only-private-prompt', repetitions: 1, concurrency: [1, 2, 4] }
async function run(f, path, body = input) {
  const response = await f.call(path, body)
  assert.equal(response.status, 200)
  const { job } = await response.json()
  assert.equal(job.state, 'queued')
  const done = await f.ctx.jobs.wait(job.id)
  const result = await (await f.call(`/llm/bench/${job.id}`)).json()
  return { job: done, ...result }
}

test('benchmark management runs actual stream grid with fake engine, bounded DTO and B0-persisted metrics', async () => {
  const f = await managementFixture()
  try {
    const { job, result } = await run(f, '/llm/bench/run')
    assert.equal(job.state, 'succeeded'); assert.equal(result.status, 'ok'); assert.equal(result.state, 'succeeded')
    assert.equal(result.metrics.trialCount, 7); assert.equal(result.metrics.ok, 7)
    assert.equal(result.metrics.decodeTokS, 200); assert.equal(result.metrics.prefillTokS, 5000)
    assert.equal(result.metrics.loadMs, 12); assert.equal(result.winner, 'unknown'); assert.equal(result.deltas.decodePercent, null)
    assert.ok(result.metrics.ttftMs.p95 >= 0); assert.equal(result.competitor, null)
    assert.equal(f.leases.active, 0); assert.equal(f.leases.released, 1)
    assert.ok(f.captured.every(row => row.init.headers.authorization === 'Bearer fixture-private-token'))
    assert.ok(f.captured.every(row => JSON.parse(row.init.body).max_tokens === 128))
    const persisted = JSON.stringify([...f.store.values.values()])
    assert.doesNotMatch(persisted, /management-only-private-prompt|fixture-private-token|127\.0\.0\.1|modelPath|authorization|\/private\//)
    assert.ok(Buffer.byteLength(JSON.stringify(job.result)) <= 4096)
    const restored = await createJobs({ store: f.store })
    assert.deepEqual(restored.get(job.id).result.metrics, result.metrics); await restored.close()
  } finally { await f.close() }
})

test('benchmark comparator reports unreachable/unverified Ollama and unsupported LM Studio as NOT_RUN', async () => {
  const f = await managementFixture({ fetch: async url => url.endsWith('/api/version') ? new Response('{}', { status: 503 }) : sse() })
  try {
    const { job, result } = await run(f, '/llm/bench/compare', { ...input, concurrency: [1] })
    assert.equal(job.state, 'succeeded'); assert.equal(result.status, 'partial')
    assert.equal(result.baseline.status, 'ok'); assert.equal(result.competitor.status, 'NOT_RUN')
    assert.equal(result.winner, 'unknown'); assert.equal(result.competitor.metrics.decodeTokS, null)
    assert.ok(result.caveats.some(text => text.includes('not reachable')))
    const unsupported = await run(f, '/llm/bench/compare', { ...input, concurrency: [1], competitor: 'lmstudio' })
    assert.equal(unsupported.result.competitor.status, 'NOT_RUN'); assert.equal(unsupported.result.competitor.reasonCode, 'LH_NOT_SUPPORTED')
    assert.ok(unsupported.result.caveats.some(text => text.includes('LM Studio')))
  } finally { await f.close() }
  const unverified = await managementFixture({ fetch: async url => url.endsWith('/api/version') ? new Response('{"version":"fixture"}') : sse() })
  try {
    const { result } = await run(unverified, '/llm/bench/compare', { ...input, concurrency: [1] })
    assert.equal(result.competitor.status, 'NOT_RUN'); assert.ok(result.caveats.some(text => text.includes('owner-authorized')))
  } finally { await unverified.close() }
})

test('benchmark comparison reuses equality verifier and verdict, fake evidence cannot become a real win', async () => {
  let targetSeen, signalSeen
  const f = await managementFixture({ fetch: async url => url.endsWith('/api/version') ? new Response('{"version":"fixture"}') : sse(), benchmarkOptions: {
    prepareOllama: async ({ target, signal }) => { targetSeen = target; signalSeen = signal; return { sameGgufVerified: true, context: 4096, cacheTypeK: 'f16', cacheTypeV: 'f16' } },
    runOllama: async (_, { input, signal }) => {
      assert.equal(signal, signalSeen)
      return { trials: Array.from({ length: input.repetitions }, () => {
        const t = emptyTrial({ runId: 'fake-run', engine: { id: 'ollama', effectiveConfig: { context: 4096, cacheTypeK: 'f16', cacheTypeV: 'f16' } },
          model: { id: 'tiny', quant: 'Q4_K_M', files: [{ name: 'tiny.gguf', sha256: 'a'.repeat(64), size: 100 }], templateSha256: 'b'.repeat(64), tokenizerSha256: 'c'.repeat(64) },
          hardware: { os: 'win32', arch: 'x64', cpu: 'fixture CPU' }, workload: { id: 'fake-workload', promptSha256: createHash('sha256').update(input.prompt).digest('hex'), context: 4096, concurrency: 1, outputLimit: 128, outputTokens: 2, inputTokens: 20, reasoningTokens: null, temperature: 0, seed: 42 } })
        t.status = 'ok'; t.evidenceLevel = 'VERIFIED-REAL'; t.quality.complete = true; t.rates.serverDecodeTokS = 1; t.timingMs.ttft = 1
        t.engine.headers = { authorization: 'must-not-persist' }; t.raw.serverCounters.baseUrl = 'http://127.0.0.1:59999'
        return t
      }) }
    },
  } })
  try {
    const { job, result } = await run(f, '/llm/bench/compare', { ...input, repetitions: 3, concurrency: [1] })
    assert.equal(job.state, 'succeeded'); assert.equal(result.competitor.status, 'ok'); assert.equal(result.competitor.metrics.ok, 3)
    assert.equal(result.pairs, 3); assert.ok(Math.abs(result.deltas.decodePercent - 19900) < 1e-6); assert.ok(result.confidence.low > 1)
    assert.equal(result.winner, 'unknown'); assert.equal(targetSeen.modelPath, '/private/tiny.gguf'); assert.equal(targetSeen.files[0].sha256, 'a'.repeat(64))
    assert.doesNotMatch(JSON.stringify(job.result), /must-not-persist|authorization|baseUrl|\/private\//)
  } finally { await f.close() }
})

test('unsupported competitor adapter keeps a measured baseline and precise NOT_RUN reason', async () => {
  const f = await managementFixture({ fetch: async url => url.endsWith('/api/version') ? new Response('{"version":"fixture"}') : sse(), benchmarkOptions: {
    prepareOllama: async () => { throw new LocalHubError('LH_NOT_SUPPORTED', 503) }, runOllama: async () => assert.fail('unsupported adapter must not run'),
  } })
  try {
    const { job, result } = await run(f, '/llm/bench/compare', { ...input, concurrency: [1] })
    assert.equal(job.state, 'succeeded'); assert.equal(result.status, 'partial'); assert.equal(result.baseline.status, 'ok')
    assert.equal(result.metrics.ok, 1); assert.equal(result.competitor.status, 'NOT_RUN'); assert.equal(result.competitor.reasonCode, 'LH_NOT_SUPPORTED')
    assert.ok(result.caveats.some(text => text.includes('baseline is retained')))
  } finally { await f.close() }
})

test('benchmark missing engine/config becomes explicit NOT_RUN and transport failures retain all failed lanes', async () => {
  for (const options of [{ notReady: true }, { effectiveConfig: null }]) {
    const f = await managementFixture(options)
    try {
      const { job, result } = await run(f, '/llm/bench/run')
      assert.equal(job.state, 'succeeded'); assert.equal(result.status, 'NOT_RUN'); assert.equal(result.baseline.reasonCode, 'LH_NOT_READY')
      assert.equal(result.metrics.decodeTokS, null); assert.equal(result.metrics.trialCount, 0)
    } finally { await f.close() }
  }
  const f = await managementFixture({ fetch: async () => { throw new Error('private failure with credential') } })
  try {
    const { job, result } = await run(f, '/llm/bench/run')
    assert.equal(job.state, 'succeeded'); assert.equal(result.status, 'error'); assert.equal(result.metrics.error, 7)
    assert.equal(result.failures.ofm, 7)
    assert.equal(result.metrics.decodeTokS, null); assert.doesNotMatch(JSON.stringify(result), /private failure/)
  } finally { await f.close() }
})

test('benchmark jobs cancel via B0 and GET reflects cancellation without fabricated measurements', async () => {
  let first, cancelled = false
  const started = new Promise(resolve => { first = resolve })
  const f = await managementFixture({ fetch: async () => {
    first()
    return new Response(new ReadableStream({ cancel() { cancelled = true } }), { headers: { 'content-type': 'text/event-stream' } })
  } })
  try {
    const submitted = await (await f.call('/llm/bench/run', { ...input, concurrency: [1] })).json()
    await started
    const pending = await (await f.call(`/llm/bench/${submitted.job.id}`)).json()
    assert.equal(pending.result.status, 'NOT_RUN'); assert.equal(pending.result.state, 'running')
    const cancel = await f.call(`/jobs/${submitted.job.id}/cancel`, {})
    assert.equal(cancel.status, 200)
    assert.equal((await f.ctx.jobs.wait(submitted.job.id)).state, 'cancelled')
    for (let i = 0; i < 20 && !cancelled; i++) await delay(5)
    assert.equal(cancelled, true); assert.equal(f.leases.active, 0)
    const final = await (await f.call(`/llm/bench/${submitted.job.id}`)).json()
    assert.equal(final.result.status, 'cancelled'); assert.equal(final.result.errorCode, 'LH_CANCELLED'); assert.equal(final.result.metrics.decodeTokS, null)
  } finally { await f.close() }
})

test('benchmark management validates capacity/config inputs and does not return unrelated jobs', async () => {
  const f = await managementFixture()
  try {
    for (const value of [{ ...input, url: 'http://127.0.0.1:1' }, { ...input, maxTokens: 4097 }, { ...input, repetitions: 0 }, { ...input, repetitions: 6 }, { ...input, concurrency: [8] }, { ...input, concurrency: [1, 1] }, { ...input, prompt: 'x'.repeat(8193) }]) {
      assert.equal((await f.call('/llm/bench/run', value)).status, 400)
    }
    assert.equal((await f.call('/llm/bench/compare', { ...input, competitor: 'https://example.invalid' })).status, 400)
    assert.equal((await f.call('/llm/bench/run', input, { headers: { 'x-fixture-session': 'basic' } })).status, 403)
    const other = f.ctx.jobs.run({ kind: 'unrelated' }, () => ({}))
    await f.ctx.jobs.wait(other.id)
    assert.equal((await f.call(`/llm/bench/${other.id}`)).status, 404)
    assert.equal((await f.call('/llm/bench/missing')).status, 404)
    assert.equal(f.captured.length, 0)
  } finally { await f.close() }
})
