import { randomUUID } from 'node:crypto'
import { ERROR_CODES, JOB_STATES, TERMINAL_JOB_STATES, LocalHubError, memoryBudgetDiagnostics, assertId, assertKeys, fail, publicJson, validateJob, validateEvidence, validateProgress } from './contracts.mjs'

const terminal = job => TERMINAL_JOB_STATES.includes(job.state)
const transitions = { queued: ['running', 'cancelled'], running: ['succeeded', 'failed', 'cancelled'] }

export async function createJobs({ store, events, clock = Date.now, maxJobs = 64, maxActive = 16, logLimit = 40 } = {}) {
  const rows = new Map(), controllers = new Map(), running = new Map()
  let closed = false, persistenceError = false, writes = Promise.resolve()
  const timestamp = () => new Date(clock()).toISOString()
  const view = job => structuredClone(job)
  const history = await store?.read('jobs', 'history.json', { schemaVersion: 1, jobs: [] }) ?? { schemaVersion: 1, jobs: [] }
  if (history.schemaVersion !== 1 || !Array.isArray(history.jobs) || history.jobs.length > maxJobs) fail('LH_STORAGE_UNSAFE', 500)
  for (const job of history.jobs) {
    if (!job || !JOB_STATES.includes(job.state)) fail('LH_STORAGE_UNSAFE', 500)
    assertId(job.id); assertId(job.kind)
    if (!terminal(job)) Object.assign(job, { state: 'failed', phase: 'interrupted', errorCode: 'LH_INTERRUPTED', updatedAt: timestamp() })
    if (rows.has(job.id)) fail('LH_STORAGE_UNSAFE', 500)
    rows.set(job.id, validateJob(job))
  }
  function trim() {
    while (rows.size > maxJobs) {
      const removable = [...rows].find(([, job]) => terminal(job))
      if (!removable) fail('LH_BUSY', 409)
      rows.delete(removable[0])
    }
  }
  function persist() {
    const snapshot = { schemaVersion: 1, jobs: [...rows.values()].map(view) }
    const next = writes.then(() => store?.write('jobs', 'history.json', snapshot))
    writes = next.catch(() => { persistenceError = true })
    return next
  }
  function notify(job) { try { events?.publish('job.updated', view(job)) } catch (error) { if (error?.code !== 'LH_CLOSED') throw error } }
  function change(job, state) {
    if (!transitions[job.state]?.includes(state)) fail('LH_INVALID_TRANSITION', 409)
    job.state = state
    job.updatedAt = timestamp()
  }
  async function execute(job, run) {
    const controller = controllers.get(job.id)
    try {
      if (controller.signal.aborted) { change(job, 'cancelled'); job.errorCode = 'LH_CANCELLED'; return }
      change(job, 'running'); notify(job)
      await persist()
      const context = Object.freeze({
        id: job.id, signal: controller.signal,
        update(patch) {
          controller.signal.throwIfAborted()
          assertKeys(patch, ['phase', 'progress'])
          if (patch.phase !== undefined) { assertId(patch.phase); job.phase = patch.phase }
          if (patch.progress !== undefined) job.progress = validateProgress(patch.progress)
          job.updatedAt = timestamp(); notify(job)
        },
        log(code) {
          if (typeof code !== 'string' || !/^[A-Z][A-Z0-9_]{0,79}$/.test(code)) fail('LH_INVALID_INPUT')
          if (terminal(job)) return
          job.logs.push({ at: timestamp(), code })
          if (job.logs.length > logLimit) job.logs.shift()
          job.updatedAt = timestamp(); notify(job)
        },
        evidence(evidence) { controller.signal.throwIfAborted(); job.evidence = validateEvidence(evidence) },
      })
      const result = await run(context)
      controller.signal.throwIfAborted()
      if (result !== undefined) job.result = publicJson(result, { maxBytes: 4096 })
      change(job, 'succeeded'); job.phase = 'complete'
    } catch (error) {
      const aborted = controller.signal.aborted
      if (!terminal(job)) change(job, aborted ? 'cancelled' : 'failed')
      job.errorCode = aborted ? 'LH_CANCELLED' : ERROR_CODES.includes(error?.code) ? error.code : 'LH_OPERATION_FAILED'
      job.phase = aborted ? 'cancelled' : 'failed'
      delete job.result
      const diagnostics = !aborted && error instanceof LocalHubError && error.code === 'LH_MEMORY_BUDGET' ? memoryBudgetDiagnostics(error.diagnostics) : null
      if (diagnostics) job.diagnostics = diagnostics
    } finally {
      job.updatedAt = timestamp()
      try { await persist() }
      catch { job.state = 'failed'; job.phase = 'failed'; job.errorCode = 'LH_STORAGE_FAILED'; delete job.result; delete job.diagnostics }
      notify(job)
      controllers.delete(job.id)
    }
  }
  const get = id => { const job = rows.get(id); if (!job) fail('LH_NOT_FOUND', 404); return view(job) }
  return Object.freeze({
    run(spec, run) {
      if (closed) fail('LH_CLOSED', 503)
      if (persistenceError) fail('LH_STORAGE_FAILED', 500)
      assertKeys(spec, ['kind', 'phase'])
      assertId(spec.kind)
      if (spec.phase !== undefined) assertId(spec.phase)
      if (typeof run !== 'function') fail('LH_INVALID_INPUT')
      if (controllers.size >= maxActive) fail('LH_BUSY', 409)
      const job = { id: randomUUID(), kind: spec.kind, state: 'queued', phase: spec.phase ?? 'queued', progress: null, createdAt: timestamp(), updatedAt: timestamp(), logs: [] }
      rows.set(job.id, job); trim()
      controllers.set(job.id, new AbortController())
      notify(job)
      const operation = Promise.resolve().then(() => execute(job, run))
      running.set(job.id, operation)
      operation.finally(() => running.delete(job.id)).catch(() => {})
      return view(job)
    },
    get,
    list: () => [...rows.values()].reverse().map(view),
    active: () => controllers.size,
    cancel(id) {
      const job = get(id)
      if (!terminal(job)) {
        controllers.get(id)?.abort()
        rows.get(id).phase = 'cancelling'
        rows.get(id).updatedAt = timestamp()
        notify(rows.get(id))
      }
      return get(id)
    },
    async wait(id) { get(id); await running.get(id); return get(id) },
    async close() {
      if (closed) return
      closed = true
      for (const controller of controllers.values()) controller.abort()
      await Promise.allSettled(running.values())
      await writes
    },
  })
}
