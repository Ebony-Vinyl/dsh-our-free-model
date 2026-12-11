import { LocalHubError, assertId, assertKeys, publicJson } from '../contracts.mjs'
import { runStreamGrid } from './harness.mjs'
import { compareWithInstalledOllama, verdict } from './compare.mjs'
import { validateTrial } from './results.mjs'

const fields = ['modelId', 'prompt', 'maxTokens', 'repetitions', 'concurrency']
const defaults = { prompt: 'Explain what a local language model does in two short sentences.', maxTokens: 128, repetitions: 3, concurrency: [1, 2, 4] }
const hash = value => /^[a-f0-9]{64}$/.test(value ?? '') ? value : null
const number = value => Number.isFinite(value) && value >= 0 ? value : null
const text = value => typeof value === 'string' && value.length <= 160 && !/[\r\n\\]|:\/\//.test(value) && !value.startsWith('/') ? value : null
const metrics = (source, keys) => Object.fromEntries(keys.map(key => [key, number(source?.[key])]))
const delta = () => ({ decodePercent: null, prefillPercent: null, p95TtftPercent: null })
const unknown = () => ({ winner: 'unknown', pairs: 0, confidence: null, deltas: delta(), failures: { ofm: 0, ollama: 0 }, caveats: [] })
function request(body, compare) {
  assertKeys(body, compare ? [...fields, 'competitor'] : fields)
  const value = { ...defaults, ...body, modelId: assertId(body.modelId) }
  if (typeof value.prompt !== 'string' || !value.prompt.trim() || Buffer.byteLength(value.prompt) > 8192
    || !Number.isSafeInteger(value.maxTokens) || value.maxTokens < 1 || value.maxTokens > 4096
    || !Number.isSafeInteger(value.repetitions) || value.repetitions < 1 || value.repetitions > 5
    || !Array.isArray(value.concurrency) || !value.concurrency.length || value.concurrency.length > 3
    || new Set(value.concurrency).size !== value.concurrency.length || value.concurrency.some(n => ![1, 2, 4].includes(n))
    || (compare && value.competitor !== undefined && !['ollama', 'lmstudio'].includes(value.competitor))) throw new LocalHubError('LH_INVALID_INPUT', 400)
  if (compare) value.competitor ??= 'ollama'
  return value
}
function config(source) {
  return { ...metrics(source, ['context', 'gpuLayers', 'batch', 'ubatch', 'slots']),
    cacheTypeK: ['f16', 'q8_0', 'q4_0'].includes(source?.cacheTypeK) ? source.cacheTypeK : null,
    cacheTypeV: ['f16', 'q8_0', 'q4_0'].includes(source?.cacheTypeV) ? source.cacheTypeV : null,
    flashAttention: ['on', 'off', 'auto'].includes(source?.flashAttention) ? source.flashAttention : null }
}
function engineDto(source) {
  return { id: assertId(source.id), version: text(source.version), backend: text(source.backend), binarySha256: hash(source.binarySha256), effectiveConfig: config(source.effectiveConfig) }
}
function modelDto(source) {
  return { id: assertId(source.id), quant: text(source.quant), files: (source.files ?? []).slice(0, 256).map(file => ({
    name: text(file.name)?.replaceAll('/', '_') ?? 'gguf', sha256: hash(file.sha256), bytes: number(file.bytes ?? file.size),
  })).filter(file => file.sha256), templateSha256: hash(source.templateSha256), tokenizerSha256: hash(source.tokenizerSha256), projectorSha256: hash(source.projectorSha256) }
}
function hardwareDto(source = {}) {
  const cpu = typeof source.cpu === 'string' ? text(source.cpu) : text(source.cpu?.model ?? source.cpu?.name)
  return { os: text(source.os) ?? process.platform, arch: text(source.arch) ?? process.arch, cpu,
    gpus: (source.gpus ?? source.devices ?? []).slice(0, 16).map(device => ({ name: text(device.name), totalBytes: number(device.totalBytes ?? device.memoryBytes) })) }
}
// Only structured measurements and public artifact identities persist. In
// particular, raw daemon metadata, prompts, URLs and headers are not results.
function trialDto(source) {
  const dto = { schemaVersion: 1, runId: assertId(source.runId), trialId: assertId(source.trialId), timestamp: source.timestamp,
    status: source.status, evidenceLevel: 'TESTED', engine: engineDto(source.engine), model: modelDto(source.model), hardware: hardwareDto(source.hardware),
    workload: { id: assertId(source.workload.id), promptSha256: hash(source.workload.promptSha256),
      ...metrics(source.workload, ['inputTokens', 'outputTokens', 'reasoningTokens', 'context', 'outputLimit', 'concurrency', 'temperature', 'seed']), cacheState: 'resident' },
    timingMs: metrics(source.timingMs, ['load', 'queue', 'ttft', 'ttfc', 'prefill', 'decode', 'total', 'gateway']),
    rates: metrics(source.rates, ['serverPrefillTokS', 'serverDecodeTokS', 'clientDecodeTokS', 'aggregateTokS']),
    memory: { ...metrics(source.memory, ['rssPeakBytes', 'privatePeakBytes']), gpuSampledPeakBytes: {}, samplingPeriodMs: 200 },
    cache: metrics(source.cache, ['cachedTokens', 'draftProposed', 'draftAccepted']),
    quality: { complete: source.quality?.complete === true, finishReason: ['stop', 'length', 'tool_calls', 'content_filter'].includes(source.quality?.finishReason) ? source.quality.finishReason : null,
      schemaValid: null, toolsValid: null, retrievalCorrect: null },
    raw: { serverCounters: metrics(source.raw?.serverCounters, ['prompt_n', 'prompt_ms', 'predicted_n', 'predicted_ms']), logPath: null, outputSha256: hash(source.raw?.outputSha256) },
    error: source.status === 'cancelled' ? 'LH_CANCELLED' : source.status === 'error' ? 'BENCH_REQUEST_FAILED' : null }
  // This endpoint measures mechanisms with experimental engines. Reviewed real
  // benchmark evidence is a separate admission step; callbacks cannot promote it.
  return validateTrial(dto)
}
function summary(trials = []) {
  const ok = trials.filter(t => t.status === 'ok')
  const mean = values => values.length ? values.reduce((a, b) => a + b, 0) / values.length : null
  const values = (group, key) => ok.map(t => t[group][key]).filter(Number.isFinite)
  const percentile = (values, p) => values.length ? values.slice().sort((a, b) => a - b)[Math.ceil((values.length - 1) * p)] : null
  return { trialCount: trials.length, ok: ok.length, error: trials.filter(t => t.status === 'error').length, cancelled: trials.filter(t => t.status === 'cancelled').length,
    ttftMs: { median: percentile(values('timingMs', 'ttft'), .5), p95: percentile(values('timingMs', 'ttft'), .95) },
    ttfcMs: { median: percentile(values('timingMs', 'ttfc'), .5), p95: percentile(values('timingMs', 'ttfc'), .95) },
    prefillTokS: mean(values('rates', 'serverPrefillTokS')), decodeTokS: mean(values('rates', 'serverDecodeTokS')),
    clientDecodeTokS: mean(values('rates', 'clientDecodeTokS')), aggregateTokS: mean(values('rates', 'aggregateTokS')), loadMs: mean(values('timingMs', 'load')) }
}
const notRun = (engineId, reasonCode) => ({ engineId, status: 'NOT_RUN', reasonCode, metrics: summary(), trials: [] })
function measured(engineId, grid) {
  if (!Array.isArray(grid?.trials) || !grid.trials.length || grid.trials.length > 35) throw new LocalHubError('LH_OPERATION_FAILED', 500)
  const trials = grid.trials.map(trialDto)
  return { engineId, status: trials.every(t => t.status === 'ok') ? 'ok' : trials.some(t => t.status === 'ok') ? 'partial' : trials.some(t => t.status === 'cancelled') ? 'cancelled' : 'error', reasonCode: null, metrics: summary(trials), trials }
}
function emptyResult(id, kind, modelId = null, competitor = 'ollama') {
  return { schemaVersion: 1, id, jobId: id, kind, modelId, status: 'NOT_RUN', metrics: summary(),
    baseline: notRun('ofm', 'LH_NOT_READY'), competitor: kind === 'llm.bench.compare' ? notRun(competitor, 'LH_NOT_READY') : null,
    ...unknown(), caveats: ['Experimental benchmark measurements do not establish a real performance win.'] }
}

export function createBenchmarkRoutes(ctx, { engine, router, getModel, prepareOllama, runOllama, timeoutMs = 600000 } = {}) {
  const ready = () => { if (!ctx.jobs?.run || !ctx.jobs?.get) throw new LocalHubError('LH_NOT_READY', 503) }
  async function measure(input, signal) {
    if (!ctx.network?.loopbackFetch) throw new LocalHubError('LH_NOT_READY', 503)
    return router.withModel(input.modelId, async (connection, lease) => {
      const spec = lease.model ?? await getModel(input.modelId, { signal })
      if (!spec || spec.installed === false) throw new LocalHubError('LH_NOT_FOUND', 404)
      const effectiveConfig = config(lease.effectiveConfig)
      if (!Number.isSafeInteger(effectiveConfig.context) || effectiveConfig.context < 128) throw new LocalHubError('LH_NOT_READY', 503)
      const snapshot = await ctx.hardware?.snapshot?.({ refresh: true, signal }) ?? {}
      signal.throwIfAborted()
      const status = await engine.status()
      // Retain one model lease for the entire grid. Requested C=1/2/4 is
      // measured against that engine's existing slot/queue configuration.
      const grid = await runStreamGrid({ engine: engineDto({ id: engine.describe().id, version: status.version, backend: status.backend, effectiveConfig }),
        model: modelDto({ ...spec, id: input.modelId }), hardware: hardwareDto(snapshot), withConnection: fn => fn(connection), fetch: ctx.network.loopbackFetch.bind(ctx.network),
        prompt: input.prompt, outputLimit: input.maxTokens, repetitions: input.repetitions, concurrency: input.concurrency,
        context: effectiveConfig.context, loadMs: number(lease.loadMs), cacheState: 'resident', signal })
      signal.throwIfAborted()
      return { grid, target: { modelId: input.modelId, modelPath: spec.modelPath, files: spec.files, ...effectiveConfig } }
    }, { signal })
  }
  function start(body, compare) {
    ready()
    const input = request(body, compare), kind = compare ? 'llm.bench.compare' : 'llm.bench.run'
    const job = ctx.jobs.run({ kind, phase: 'benchmark' }, async job => {
      const signal = AbortSignal.any([job.signal, AbortSignal.timeout(timeoutMs), ...[ctx.signal].filter(Boolean)])
      const result = emptyResult(job.id, kind, input.modelId, input.competitor)
      try {
        const { grid, target } = await measure(input, signal)
        result.baseline = measured('ofm', grid); result.metrics = result.baseline.metrics; result.status = result.baseline.status
        result.failures.ofm = result.metrics.error + result.metrics.cancelled
        result.caveats.push(...grid.caveats, 'Metrics combine requested concurrency lanes against the existing engine slot/queue configuration.')
        if (compare && input.competitor === 'lmstudio') {
          result.competitor = notRun('lmstudio', 'LH_NOT_SUPPORTED'); result.status = 'partial'
          result.caveats.push('Automated LM Studio control is not implemented; no competitor run.')
        } else if (compare) {
          job.update({ phase: 'comparing' })
          const comparison = await compareWithInstalledOllama({ fetch: ctx.network.loopbackFetch.bind(ctx.network), target, signal,
            runTarget: async () => grid, prepareOllama,
            runOllama: runOllama ? prepared => runOllama(prepared, { input, target, signal, job }) : undefined })
          signal.throwIfAborted()
          if (comparison.competitor) result.competitor = measured('ollama', comparison.competitor)
          const decision = verdict(result.baseline.trials, result.competitor.trials)
          Object.assign(result, decision, { caveats: [...result.caveats, ...decision.caveats, ...(comparison.verdict.caveats ?? []), ...(comparison.caveats ?? [])] })
          if (result.competitor.status !== 'ok') result.status = 'partial'
        }
      } catch (error) {
        if (signal.aborted) throw new LocalHubError(job.signal.aborted || ctx.signal?.aborted ? 'LH_CANCELLED' : 'LH_INTERRUPTED', 503)
        if (!['LH_NOT_READY', 'LH_NOT_FOUND', 'LH_NOT_SUPPORTED'].includes(error?.code)) throw error
        if (result.baseline.status === 'NOT_RUN') {
          result.baseline.reasonCode = error.code
          result.caveats.push('The installed model, effective context or required host runtime is unavailable; no baseline run.')
        } else {
          result.status = 'partial'; result.competitor = notRun(input.competitor, error.code)
          result.caveats.push('The competitor adapter is unavailable or unsupported; the measured baseline is retained.')
        }
      }
      signal.throwIfAborted()
      // The authoritative bounded B0 job history owns result persistence and
      // retention. Raw trials use the separately exported bench harness; no
      // unbounded result files or prompt logs are created by management.
      const { trials: baselineTrials, ...baseline } = result.baseline
      const { trials: competitorTrials, ...competitor } = result.competitor ?? {}
      return publicJson({ ...result, baseline, competitor: result.competitor ? competitor : null,
        caveats: [...new Set(result.caveats)].slice(0, 9) }, { maxBytes: 4096 })
    })
    return { job }
  }
  return [
    { method: 'POST', path: '/llm/bench/run', bodyKeys: fields, handle: ({ body }) => start(body, false) },
    { method: 'POST', path: '/llm/bench/compare', bodyKeys: [...fields, 'competitor'], handle: ({ body }) => start(body, true) },
    { method: 'GET', path: '/llm/bench/:id', async handle({ params }) {
      ready()
      const job = ctx.jobs.get(assertId(params.id))
      if (!['llm.bench.run', 'llm.bench.compare'].includes(job.kind)) throw new LocalHubError('LH_NOT_FOUND', 404)
      const result = job.result ?? emptyResult(job.id, job.kind)
      if (job.state !== 'succeeded') {
        result.status = job.state === 'failed' ? 'error' : job.state === 'cancelled' ? 'cancelled' : 'NOT_RUN'
        result.winner = 'unknown'; result.deltas = delta(); result.confidence = null
      }
      const { trials: baselineTrials, ...baseline } = result.baseline
      const { trials: competitorTrials, ...competitor } = result.competitor ?? {}
      return { result: publicJson({ ...result, baseline, competitor: result.competitor ? competitor : null, state: job.state, errorCode: job.errorCode ?? null }) }
    } },
  ]
}
