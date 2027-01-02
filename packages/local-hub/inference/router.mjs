import { performance } from 'node:perf_hooks'
import { LocalHubError, assertId } from '../contracts.mjs'

const error = (code, status = 503) => new LocalHubError(code, status)
const terminalJob = signal => ({ signal, update() {}, log() {} })

/** One model-loading authority. FIFO across model swaps, parallel within one
 * loaded model. A callback retains its lease until its stream is fully consumed. */
export function createInferenceRouter(ctx, { engine, getModel, idleMs = 5 * 60000, parallel = 1, maxQueue = 128, monotonic = () => performance.now() } = {}) {
  if (!engine || typeof getModel !== 'function' || !Number.isSafeInteger(parallel) || parallel < 1 || parallel > 32) throw error('LH_INVALID_INPUT', 400)
  let active = null, inFlight = 0, pumping = false, closed = false, state = 'unloaded', idleTimer, transition = null, closePromise
  const queue = [], counters = new Map(), swaps = []
  const shutdown = new AbortController()
  const publish = (type, data) => ctx.events?.publish?.(type, data)
  const counter = id => {
    if (!counters.has(id)) counters.set(id, { modelId: id, requests: 0, completed: 0, failed: 0, cancelled: 0, active: 0, loadCount: 0, lastLoadMs: null })
    return counters.get(id)
  }
  const clearIdle = () => { if (idleTimer) clearTimeout(idleTimer); idleTimer = null }
  function armIdle() {
    clearIdle()
    if (closed || !active || inFlight || queue.length || !Number.isFinite(active.idleMs) || active.idleMs < 0) return
    idleTimer = setTimeout(() => { void unload(undefined, { reason: 'idle' }).catch(() => {}) }, active.idleMs)
    idleTimer.unref?.()
  }
  function snapshot() {
    return { state, modelId: active?.id ?? null, activeRequests: inFlight, queuedRequests: queue.filter(q => !q.settled).length,
      expiresAt: active && !inFlight && !queue.length && active.idleMs >= 0 ? new Date(Date.now() + active.idleMs).toISOString() : null,
      counters: [...counters.values()].map(c => ({ ...c })), swaps: swaps.map(s => ({ ...s })) }
  }
  async function stopActive(reason) {
    const prior = active
    state = 'unloading'
    try {
      await engine.stop()
      active = null; state = 'unloaded'
      if (prior) publish('llm.unloaded', { modelId: prior.id, reason })
    } catch { state = 'error'; throw error('LH_OPERATION_FAILED') }
  }
  async function load(item) {
    if (leases.size) throw error('LH_BUSY', 409)
    const started = monotonic(), previous = active?.id ?? null
    item.signal.throwIfAborted()
    const spec = await getModel(item.id, { signal: item.signal })
    item.signal.throwIfAborted()
    if (!spec || spec.installed === false || spec.id !== item.id || !spec.modelPath) throw error('LH_NOT_FOUND', 404)
    if (spec.source === 'market' && (spec.userApproved !== true || spec.trusted !== false)) throw error('LH_FORBIDDEN', 403)
    if (active) await stopActive('swap')
    state = 'loading'; publish('llm.loading', { modelId: item.id, estimatedBytes: spec.estimatedVramBytes ?? null })
    try {
      const result = await engine.start({ ...spec, modelId: item.id }, terminalJob(item.signal))
      item.signal.throwIfAborted()
      const measured = Math.max(0, monotonic() - started)
      active = { id: item.id, spec, idleMs: spec.idleMs ?? idleMs, vision: !!spec.mmproj, loadMs: measured, effectiveConfig: result?.tuning?.resolved ?? null,
        warnings: structuredClone([...(spec.warnings ?? []), ...(result?.tuning?.warnings ?? [])]),
        vramBytes: result?.tuning?.estimates?.vram?.reduce((sum, device) => sum + device.bytes, 0) ?? spec.estimatedVramBytes ?? null }
      state = 'loaded'
      const c = counter(item.id); c.loadCount++; c.lastLoadMs = measured
      swaps.push({ from: previous, to: item.id, elapsedMs: measured, engineLoadMs: Number.isFinite(result?.loadMs) ? result.loadMs : null })
      if (swaps.length > 32) swaps.shift()
      publish('llm.loaded', { modelId: item.id, loadMs: measured, vision: active.vision })
    } catch (cause) {
      // No pretend rollback: failed load leaves none, after confirmed cleanup.
      try { await engine.stop(); active = null; state = 'unloaded' }
      catch { state = 'error' }
      publish('llm.unloaded', { modelId: item.id, reason: 'failed-load' })
      throw cause
    }
  }
  function finish(item, cause, value) {
    if (item.settled) return
    item.settled = true; item.signal.removeEventListener('abort', item.cancel)
    if (item.kind === 'request') {
      const c = counter(item.id)
      if (cause) { if (item.signal.aborted) c.cancelled++; else c.failed++ }
      else c.completed++
    }
    if (cause) item.reject(cause); else item.resolve(value)
  }
  function run(item) {
    item.started = true; inFlight++
    const c = counter(item.id); if (item.kind === 'request') c.active++
    void (async () => {
      try {
        item.signal.throwIfAborted()
        if (active.spec.source === 'market') {
          if (ctx.marketModels?.isApproved) {
            if (!await ctx.marketModels.isApproved(item.id)) throw error('LH_NOT_READY', 503)
          } else {
            const current = await getModel(item.id, { signal: item.signal })
            if (!current || current.source !== 'market' || current.userApproved !== true || current.trusted !== false || current.sha256 !== active.spec.sha256) throw error('LH_NOT_READY', 503)
          }
        }
        const result = item.kind === 'load' ? { modelId: active.id, loaded: true, loadMs: active.loadMs, context: active.effectiveConfig?.context ?? null, warnings: structuredClone(active.warnings),
          ...(active.spec.source === 'market' ? { source: 'market', trusted: false, userApproved: true } : {}) } : await engine.withConnection(conn => item.callback(conn, { signal: item.signal, modelId: active.id, model: active.spec, vision: active.vision, loadMs: active.loadMs, effectiveConfig: structuredClone(active.effectiveConfig) }))
        item.signal.throwIfAborted(); finish(item, null, result)
      } catch (cause) { finish(item, cause) }
      finally {
        inFlight--; if (item.kind === 'request') c.active--
        item.doneResolve(); void pump()
      }
    })()
  }
  async function pump() {
    if (pumping || closed) return
    pumping = true; clearIdle()
    try {
      while (queue.length && !closed) {
        const item = queue[0]
        if (item.settled) { queue.shift(); continue }
        if (item.kind === 'unload') {
          if (inFlight) break
          queue.shift(); item.started = true; transition = item
          try {
            if (item.id && active && item.id !== active.id) throw error('LH_INVALID_INPUT', 409)
            const stoppedId = active?.id ?? null
            if (stoppedId !== null) await stopActive(item.reason ?? 'explicit')
            finish(item, null, { unloaded: stoppedId !== null, modelId: stoppedId })
          }
          catch (cause) { finish(item, cause) }
          finally { item.doneResolve(); transition = null }
          continue
        }
        if (active?.id !== item.id) {
          if (inFlight) break
          queue.shift(); item.started = true; transition = item
          try { await load(item); if (closed) throw error('LH_CLOSED'); run(item) }
          catch (cause) { finish(item, cause); item.doneResolve() }
          finally { transition = null }
        } else {
          if (inFlight >= parallel) break
          queue.shift(); run(item)
        }
      }
    } finally { pumping = false; armIdle() }
  }
  function enqueue(kind, id, callback, { signal, timeoutMs, reason } = {}) {
    if (closed) return Promise.reject(error('LH_CLOSED'))
    if (id) assertId(id)
    if (queue.length >= maxQueue) return Promise.reject(error('LH_RATE_LIMITED', 429))
    const signals = [shutdown.signal, ...(signal ? [signal] : []), ...(timeoutMs ? [AbortSignal.timeout(timeoutMs)] : [])]
    const combined = AbortSignal.any(signals)
    if (combined.aborted) return Promise.reject(error('LH_CANCELLED', 499))
    clearIdle()
    if (kind === 'request') counter(id).requests++
    return new Promise((resolve, reject) => {
      const item = { kind, id, callback, signal: combined, resolve, reject, reason, settled: false, started: false }
      item.done = new Promise(r => { item.doneResolve = r })
      item.cancel = () => { if (!item.started) { finish(item, error('LH_CANCELLED', 499)); item.doneResolve(); void pump() } }
      combined.addEventListener('abort', item.cancel, { once: true })
      queue.push(item); void pump()
    })
  }
  const withModel = (id, callback, opts) => enqueue('request', id, callback, opts)
  const start = (id, opts) => enqueue('load', id, null, opts)
  const unload = (id, opts) => enqueue('unload', id, null, opts)
  function startJob(id) { if (!ctx.jobs?.run) throw error('LH_NOT_READY'); return ctx.jobs.run({ kind: 'llm.start', phase: 'loading' }, job => start(id, { signal: job.signal })) }
  function stopJob(id) { if (!ctx.jobs?.run) throw error('LH_NOT_READY'); return ctx.jobs.run({ kind: 'llm.stop', phase: 'draining' }, job => unload(id, { signal: job.signal })) }
  function setKeepAlive(id, ms) { if (!Number.isFinite(ms) || ms < -1 || ms > 86400000) throw error('LH_INVALID_INPUT', 400); if (active?.id === id) { active.idleMs = ms; armIdle() } }
  const leases = new Map()
  const unsubscribe = ctx.events?.subscribe?.(event => {
    if (event.type === 'vram.released') { leases.delete(event.data?.leaseId); return }
    if (event.type !== 'vram.request' || event.data?.engineId === 'llamacpp') return
    const r = event.data
    if (!r || typeof r.leaseId !== 'string' || typeof r.jobId !== 'string' || !Number.isFinite(r.minimumBytes) || r.minimumBytes < 0 || leases.has(r.leaseId)) return
    const base = { leaseId: r.leaseId, jobId: r.jobId }
    if (inFlight || transition || queue.length) { publish('vram.denied', { ...base, reason: 'LLM_BUSY' }); return }
    if (active && (active.vramBytes === null || active.vramBytes < r.minimumBytes)) { publish('vram.denied', { ...base, reason: active.vramBytes === null ? 'LLM_MEMORY_UNKNOWN' : 'LLM_INSUFFICIENT_MEMORY' }); return }
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 5000)
    leases.set(r.leaseId, base)
    void (async () => {
      try {
        if (active) await unload(undefined, { reason: 'resource-request', signal: controller.signal })
        if (controller.signal.aborted) { leases.delete(r.leaseId); publish('vram.denied', { ...base, reason: 'LLM_RELEASE_TIMEOUT' }) }
        else publish('vram.granted', { ...base, granted: true })
      } catch { leases.delete(r.leaseId); publish('vram.denied', { ...base, reason: 'LLM_RELEASE_FAILED' }) }
      finally { clearTimeout(timeout) }
    })()
  })
  function close() {
    closePromise ??= (async () => {
      closed = true; clearIdle(); shutdown.abort(); unsubscribe?.()
      for (const item of queue.splice(0)) { finish(item, error('LH_CLOSED')); item.doneResolve() }
      if (transition) await transition.done
      // Engine.close cancels active transports through the host shutdown signal.
      await engine.close(); active = null; state = 'unloaded'
    })()
    return closePromise
  }
  ctx.signal?.addEventListener('abort', () => { void close() }, { once: true })
  return { withModel, start, unload, startJob, stopJob, snapshot, setKeepAlive, close }
}
