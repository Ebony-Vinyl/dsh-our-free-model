import { Worker } from 'node:worker_threads'
import { fileURLToPath } from 'node:url'
import { LocalHubError } from '../contracts.mjs'

const WORKER = fileURLToPath(new URL('./sandbox-worker.mjs', import.meta.url))
const LOG_LEVELS = new Set(['log', 'info', 'warn', 'error'])

function normalizeLogs(value) {
  if (!Array.isArray(value)) return []
  const logs = []
  for (const row of value) {
    if (logs.length >= 100) break
    if (!row || typeof row !== 'object' || !LOG_LEVELS.has(row.level) || typeof row.text !== 'string') continue
    logs.push({ level: row.level, text: row.text.slice(0, 2000) })
  }
  return logs
}

/** Execute a user-authored workflow JavaScript transform in an isolated worker
 * with a clean VM realm. Host objects and functions are never injected, so the
 * script sees no require, process, filesystem or network capabilities. */
export function runWorkflowCode({ code, input, vars, steps, timeoutMs = 5000, signal }) {
  if (typeof code !== 'string' || !code.trim() || code.length > 32000) {
    throw new LocalHubError('LH_INVALID_INPUT', 400)
  }
  const limit = Number.isSafeInteger(timeoutMs) ? Math.min(30000, Math.max(100, timeoutMs)) : 5000
  return new Promise((resolve, reject) => {
    if (signal?.aborted) { reject(new LocalHubError('LH_CANCELLED', 499)); return }
    let settled = false, worker
    const cleanup = () => {
      clearTimeout(timer)
      signal?.removeEventListener('abort', onAbort)
    }
    const done = (error, value) => {
      if (settled) return
      settled = true
      cleanup()
      worker?.terminate().catch(() => {})
      if (error) reject(error); else resolve(value)
    }
    const onAbort = () => done(new LocalHubError('LH_CANCELLED', 499))
    const timer = setTimeout(() => done(Object.assign(new LocalHubError('LH_CANCELLED', 499), { reason: 'CODE_TIMEOUT' })), limit)
    try {
      worker = new Worker(WORKER, {
        workerData: { code, input: input ?? null, vars: vars ?? {}, steps: steps ?? null, timeoutMs: limit },
        resourceLimits: { maxOldGenerationSizeMb: 64, maxYoungGenerationSizeMb: 16 },
        env: {},
        argv: [],
        stdout: true,
        stderr: true,
      })
    } catch {
      done(new LocalHubError('LH_NOT_SUPPORTED', 500)); return
    }
    signal?.addEventListener('abort', onAbort, { once: true })
    worker.once('message', message => {
      if (message?.ok === true) done(null, { result: message.result ?? null, logs: normalizeLogs(message.logs) })
      else if (message?.error === 'CODE_TIMEOUT') done(Object.assign(new LocalHubError('LH_CANCELLED', 499), { reason: 'CODE_TIMEOUT' }))
      else done(Object.assign(new LocalHubError('LH_OPERATION_FAILED', 400), { reason: 'WORKFLOW_CODE_FAILED', detail: message?.error }))
    })
    worker.once('error', () => done(Object.assign(new LocalHubError('LH_OPERATION_FAILED', 500), { reason: 'WORKFLOW_CODE_FAILED' })))
    worker.once('exit', code => { if (!settled && code !== 0) done(Object.assign(new LocalHubError('LH_OPERATION_FAILED', 500), { reason: 'WORKFLOW_CODE_FAILED' })) })
  })
}
