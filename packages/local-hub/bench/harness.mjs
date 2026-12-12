import { randomUUID, createHash } from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { isAbsolute } from 'node:path'
import { LocalHubError } from '../contracts.mjs'
import { measureOpenAiStream } from './stream.mjs'

export const NVIDIA_MEMORY_ARGS = Object.freeze(['--query-gpu=index,memory.used', '--format=csv,noheader,nounits'])
export function parseNvidiaMemory(text) {
  const out = {}
  for (const line of text.trim().split(/\r?\n/)) {
    const m = /^(\d+)\s*,\s*(\d+(?:\.\d+)?)\s*$/.exec(line)
    if (m) out[m[1]] = Math.round(Number(m[2]) * 1024 ** 2)
  }
  return out
}
export function llamaBenchArgv({ executable, modelPath, gpuLayers = 0, batch = 512, ubatch = 128, cacheTypeK = 'f16', cacheTypeV = 'f16', flashAttention = 'off', tensorSplit, repetitions = 5 }) {
  if (!isAbsolute(executable) || !isAbsolute(modelPath) || ![gpuLayers, batch, ubatch, repetitions].every(n => Number.isSafeInteger(n) && n >= 0) || batch < 1 || ubatch < 1 || ubatch > batch || repetitions < 1 || repetitions > 100 || !['f16', 'q8_0', 'q4_0'].includes(cacheTypeK) || !['f16', 'q8_0', 'q4_0'].includes(cacheTypeV) || !['on', 'off', 'auto'].includes(flashAttention)) throw new LocalHubError('LH_INVALID_INPUT')
  const argv = [executable, '-m', modelPath, '-p', '512', '-n', '128', '-r', String(repetitions), '-o', 'json', '-ngl', String(gpuLayers), '-b', String(batch), '-ub', String(ubatch), '-ctk', cacheTypeK, '-ctv', cacheTypeV, '-fa', flashAttention]
  if (tensorSplit) {
    if (!/^\d+(?:\.\d+)?(?:,\d+(?:\.\d+)?)+$/.test(tensorSplit)) throw new LocalHubError('LH_INVALID_INPUT')
    argv.push('-ts', tensorSplit)
  }
  return argv
}
export async function runLlamaBench(ctx, config, job) {
  if (!ctx.process?.spawn) throw new LocalHubError('LH_NOT_READY', 503)
  const signal = AbortSignal.any([job.signal, AbortSignal.timeout(config.timeoutMs ?? 120000)])
  const argv = llamaBenchArgv(config)
  let stdout = '', overflow = false, finish
  const exited = new Promise(resolve => { finish = resolve })
  const owned = await ctx.process.spawn(argv, { cwd: config.cwd, env: {}, signal,
    onStdout: data => { if (Buffer.byteLength(stdout) + data.length > 4 * 1024 ** 2) overflow = true; else stdout += data.toString('utf8') },
    onStderr: () => job.log('BENCH_STDERR'), onExit: result => finish(result) })
  const abort = () => { void owned.stop(1000); finish({ code: -1 }) }
  signal.addEventListener('abort', abort, { once: true })
  try {
    const result = await exited
    signal.throwIfAborted()
    if (overflow || (typeof result === 'number' ? result : result?.code ?? result?.exitCode) !== 0) throw new LocalHubError('LH_OPERATION_FAILED', 500)
    const rows = JSON.parse(stdout)
    if (!Array.isArray(rows) || !rows.length || rows.some(r => !Number.isFinite(r.avg_ts) || r.avg_ts < 0 || !Number.isSafeInteger(r.n_prompt) || !Number.isSafeInteger(r.n_gen))) throw new LocalHubError('LH_OPERATION_FAILED', 500)
    return { kind: 'llama-bench', workload: 'pp512/tg128', rows, argvRedacted: argv.map((v, i) => i === 0 ? '<verified llama-bench>' : i === 2 ? '<gguf>' : v) }
  } finally { signal.removeEventListener('abort', abort); await owned.stop(1000) }
}

export function emptyTrial({ runId, engine, model, hardware, workload }) {
  return { schemaVersion: 1, runId, trialId: randomUUID(), timestamp: new Date().toISOString(), status: 'NOT_RUN', evidenceLevel: 'TESTED', engine, model, hardware, workload,
    timingMs: { load: null, queue: null, ttft: null, ttfc: null, prefill: null, decode: null, total: null, gateway: null },
    rates: { serverPrefillTokS: null, serverDecodeTokS: null, clientDecodeTokS: null, aggregateTokS: null },
    memory: { rssPeakBytes: null, privatePeakBytes: null, gpuSampledPeakBytes: {}, samplingPeriodMs: 200 },
    cache: { cachedTokens: null, draftProposed: null, draftAccepted: null }, quality: { complete: false, schemaValid: null, toolsValid: null, retrievalCorrect: null },
    raw: { serverCounters: {}, logPath: null, outputSha256: null }, error: null }
}
/** Harness controls identical request bodies and concurrency 1/2/4. Runner
 * provides a host-private endpoint callback, not a public URL in result JSON. */
export async function runStreamGrid({ withConnection, fetch, engine, model, hardware, prompt, context = 4096, outputLimit = 128, repetitions = 3, concurrency = [1, 2, 4], signal, sampleGpu, now = () => performance.now(), evidenceLevel = 'TESTED', loadMs = null, cacheState = 'resident' }) {
  if (!concurrency.every(n => [1, 2, 4].includes(n)) || !Number.isSafeInteger(repetitions) || repetitions < 1 || repetitions > 20) throw new LocalHubError('LH_INVALID_INPUT')
  const runId = randomUUID(), trials = []
  for (const count of concurrency) {
    for (let repetition = 0; repetition < repetitions; repetition++) {
      signal?.throwIfAborted()
      const gpuPeaks = {}, waveStarted = now()
      let sampling = false, stopped = false, timer
      const sample = async () => {
        if (!sampleGpu || stopped || sampling) return
        sampling = true
        try { for (const [id, bytes] of Object.entries(await sampleGpu())) if (Number.isFinite(bytes) && bytes >= 0) gpuPeaks[id] = Math.max(gpuPeaks[id] ?? 0, bytes) }
        catch { /* Missing system metrics remain unknown. */ } finally { sampling = false }
      }
      if (sampleGpu) { await sample(); timer = setInterval(() => { void sample() }, 200); timer.unref?.() }
      try {
        const rows = await Promise.all(Array.from({ length: count }, async (_, lane) => {
          const trial = emptyTrial({ runId, engine, model, hardware, workload: { id: `chat-${repetition}-${lane}`, promptSha256: createHash('sha256').update(prompt).digest('hex'), inputTokens: null, outputLimit, outputTokens: null, reasoningTokens: null, context, concurrency: count, cacheState, temperature: 0, seed: 42 } })
          trial.evidenceLevel = evidenceLevel
          try {
            const metrics = await withConnection(c => measureOpenAiStream({ fetch, url: `${c.baseUrl}/v1/chat/completions`, headers: c.headers, body: { model: model.id, messages: [{ role: 'user', content: prompt }], max_tokens: outputLimit, temperature: 0, seed: 42, cache_prompt: cacheState === 'prefix-hit' }, signal, now }))
            for (const group of ['timingMs', 'rates', 'quality', 'cache', 'raw']) Object.assign(trial[group], metrics[group])
            trial.status = 'ok'; trial.timingMs.load = loadMs
            trial.workload.inputTokens = metrics.usage?.prompt_tokens ?? null; trial.workload.outputTokens = metrics.usage?.completion_tokens ?? null
            trial.workload.reasoningTokens = metrics.usage?.completion_tokens_details?.reasoning_tokens ?? null
          } catch { trial.status = signal?.aborted ? 'cancelled' : 'error'; trial.error = signal?.aborted ? 'LH_CANCELLED' : 'BENCH_REQUEST_FAILED' }
          return trial
        }))
        await sample(); stopped = true
        const waveMs = now() - waveStarted
        const generated = rows.filter(r => r.status === 'ok').map(r => r.workload.outputTokens)
        const aggregate = generated.every(Number.isFinite) && generated.length === count && waveMs > 0 ? generated.reduce((s, n) => s + n, 0) * 1000 / waveMs : null
        for (const row of rows) { row.memory.gpuSampledPeakBytes = { ...gpuPeaks }; row.rates.aggregateTokS = aggregate; trials.push(row) }
      } finally { stopped = true; clearInterval(timer) }
    }
  }
  return { schemaVersion: 1, runId, trials, caveats: ['VRAM is a system-wide sampled peak, not a per-process allocation; short peaks can be missed.', 'Token counts come from the server. Unknown counts are null; SSE frame counts are never tokens.'] }
}
