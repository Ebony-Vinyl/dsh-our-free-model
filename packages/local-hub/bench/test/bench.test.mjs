import test from 'node:test'
import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { measureOpenAiStream, computeStreamMetrics } from '../stream.mjs'
import { runStreamGrid, llamaBenchArgv, parseNvidiaMemory, emptyTrial } from '../harness.mjs'
import { verdict, ollamaTiming, compareWithInstalledOllama, markdownReport } from '../compare.mjs'
import { validateTrial } from '../results.mjs'

const h = 'a'.repeat(64)
const engine = { id: 'llama.cpp', version: 'test', effectiveConfig: { cacheTypeK: 'f16', cacheTypeV: 'f16' } }
const model = { id: 'tiny', quant: 'Q4_K_M', files: [{ name: 'tiny.gguf', bytes: 100, sha256: h }], templateSha256: h, tokenizerSha256: h }
const frames = [ { choices: [{ delta: { role: 'assistant' } }] }, { choices: [{ delta: { reasoning_content: 'think' } }] }, { choices: [{ delta: { content: '中' } }] }, { choices: [{ delta: { content: '文' }, finish_reason: 'stop' }] }, { choices: [], usage: { prompt_tokens: 512, completion_tokens: 3, total_tokens: 515 }, timings: { prompt_n: 512, prompt_ms: 200, predicted_n: 3, predicted_ms: 100 } } ]
const fakeFetch = async () => new Response(frames.map(f => `data: ${JSON.stringify(f)}\r\n\r\n`).join('') + 'data: [DONE]\r\n\r\n', { headers: { 'content-type': 'text/event-stream' } })

test('monotonic TTFT ignores role, first-content differs from reasoning, rates use server counts', async () => {
  let clock = 0
  const r = await measureOpenAiStream({ fetch: fakeFetch, url: 'http://127.0.0.1:1/v1/chat/completions', body: {}, now: () => clock += 10 })
  assert.equal(r.timingMs.ttft, 20); assert.equal(r.timingMs.ttfc, 30)
  assert.equal(r.rates.serverPrefillTokS, 2560); assert.equal(r.rates.serverDecodeTokS, 30)
  assert.equal(r.rates.clientDecodeTokS, 100)
  assert.equal(computeStreamMetrics({ sent: 0, firstSemantic: 1, firstContent: 1, lastSemantic: 1, ended: 2, usage: { completion_tokens: 1 } }).rates.clientDecodeTokS, null)
})
test('grid records all 1/2/4 lanes and unknown sampled memory, schema guards negative/secret data', async () => {
  const grid = await runStreamGrid({ withConnection: fn => fn({ baseUrl: 'http://127.0.0.1:1', headers: {} }), fetch: fakeFetch, engine, model, hardware: {}, prompt: 'fixed text', repetitions: 1 })
  assert.equal(grid.trials.length, 7); assert.deepEqual(grid.trials.map(t => t.workload.concurrency), [1, 2, 2, 4, 4, 4, 4])
  grid.trials.forEach(t => validateTrial(t))
  assert.equal(grid.trials[0].memory.rssPeakBytes, null)
  const t = structuredClone(grid.trials[0]); t.timingMs.total = -1
  assert.throws(() => validateTrial(t)); t.timingMs.total = 10; t.engine.argvRedacted = ['--api-key', 'sensitive']; assert.throws(() => validateTrial(t))
})
test('benchmark argv is fixed pp512/tg128 and GPU samples are MiB, not invented per-process VRAM', () => {
  const args = llamaBenchArgv({ executable: resolve('llama-bench'), modelPath: resolve('tiny.gguf') })
  assert.ok(args.includes('512')); assert.ok(args.includes('128')); assert.ok(!args.includes('--jinja'))
  assert.deepEqual(parseNvidiaMemory('0, 123\n1, 456\nunknown, N/A'), { 0: 123 * 1024 ** 2, 1: 456 * 1024 ** 2 })
  assert.throws(() => llamaBenchArgv({ executable: 'untrusted', modelPath: resolve('m') }))
})
function trial(decode = 10, ttft = 100) {
  const t = emptyTrial({ runId: 'r', engine: structuredClone(engine), model: structuredClone(model), hardware: { os: 'windows', cpu: 'test CPU' }, workload: { id: 'w', context: 4096, concurrency: 1, promptSha256: h, outputLimit: 128, outputTokens: 3, inputTokens: 512, reasoningTokens: null, cacheState: 'resident', temperature: 0, seed: 42 } })
  t.status = 'ok'; t.evidenceLevel = 'VERIFIED-REAL'; t.quality.complete = true; t.rates.serverDecodeTokS = decode; t.timingMs.ttft = ttft
  return t
}
test('verdict reports real wins/ties/losses, mismatches/errors/synthetic/TTFT regressions honestly', () => {
  const left = Array.from({ length: 3 }, () => trial(12)), right = Array.from({ length: 3 }, () => trial(10))
  assert.equal(verdict(left, right).winner, 'ofm')
  assert.ok(Math.abs(verdict(left, right).deltas.decodePercent - 20) < 1e-6)
  assert.equal(verdict(right, left).winner, 'ollama')
  assert.equal(verdict(right, right).winner, 'tie')
  const slow = left.map(t => ({ ...t, timingMs: { ...t.timingMs, ttft: 120 } }))
  assert.equal(verdict(slow, right).winner, 'tie')
  const wrong = structuredClone(right); wrong[0].model.files[0].sha256 = 'b'.repeat(64)
  assert.equal(verdict(left, wrong).winner, 'unknown')
  const fake = left.map(t => ({ ...t, evidenceLevel: 'TESTED' })); assert.equal(verdict(fake, right).winner, 'unknown')
  const error = structuredClone(left); error[0].status = 'error'; assert.equal(verdict(error, right).winner, 'unknown')
})
test('Ollama nanoseconds math, detection and equality failure never fabricate competitor wins', async () => {
  assert.equal(ollamaTiming({ eval_count: 100, eval_duration: 2e9, total_duration: 3e9 }).rates.serverDecodeTokS, 50)
  const r = await compareWithInstalledOllama({ fetch: async () => new Response('{"version":"1"}'), target: { context: 4096, cacheTypeK: 'q8_0', cacheTypeV: 'q8_0' }, runTarget: async () => ({ trials: [trial()] }), prepareOllama: async () => ({ sameGgufVerified: true, context: 4096, cacheTypeK: 'f16', cacheTypeV: 'f16' }), runOllama: async () => { throw Error('must not run') } })
  assert.equal(r.verdict.winner, 'unknown'); assert.equal(r.competitor, null)
  assert.match(markdownReport({ trials: [trial()], comparison: r.verdict }), /unknown/)
})
