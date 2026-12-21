import { LocalHubError, fail, isRecord, publicJson } from '../contracts.mjs'
import { BODY_KEYS, createStructuredEnvelope, validateStructuredEnvelope } from './envelope.mjs'
import { MAX_STRUCTURED_BYTES, MODEL_IDS, TASKS } from './schema.mjs'

const reason = 'Hosted SDM requests and SDK materialization have not been verified against the real EAC service'
const models = () => MODEL_IDS.map(id => ({ id, tasks: [...TASKS], verified: false }))

function normalizeResult(value, request) {
  if (!isRecord(value)) throw new LocalHubError('LH_OPERATION_FAILED', 502)
  let rows = value.rows ?? value.predictions
  if (isRecord(rows) && rows.format === 'arrays' && Array.isArray(rows.columns) && rows.columns.every(column => typeof column === 'string') && new Set(rows.columns).size === rows.columns.length && Array.isArray(rows.rows)) {
    const table = rows
    if (table.rows.some(row => !Array.isArray(row) || row.length !== table.columns.length)) throw new LocalHubError('LH_OPERATION_FAILED', 502)
    rows = table.rows.map(row => Object.fromEntries(table.columns.map((column, index) => [column, row[index]])))
  }
  if (!Array.isArray(rows) || rows.length !== request.predict.instance_table.rows.length || rows.some(row => !isRecord(row) || request.output.fields.some(field => !Object.hasOwn(row, field)))) throw new LocalHubError('LH_OPERATION_FAILED', 502)
  if (rows.some(row => Object.hasOwn(row, 'row_index'))) {
    const ordered = new Array(rows.length)
    for (const row of rows) {
      const index = row.row_index
      if (!Number.isSafeInteger(index) || index < 0 || index >= rows.length || ordered[index]) fail('LH_OPERATION_FAILED', 502)
      ordered[index] = row
    }
    rows = ordered
  }
  const warnings = value.warnings ?? []
  if (!Array.isArray(warnings) || warnings.some(warning => typeof warning !== 'string')) throw new LocalHubError('LH_OPERATION_FAILED', 502)
  try {
    return publicJson({ rows: rows.map(row => Object.fromEntries(request.output.fields.map(field => [field, row[field]]))), warnings, modelInfo: { id: request.model, task: request.task.kind ?? request.task, verified: false } })
  } catch { throw new LocalHubError('LH_OPERATION_FAILED', 502) }
}

export function createStructuredModule(ctx, options = {}) {
  if (!isRecord(options) || options.invoke !== undefined && typeof options.invoke !== 'function') throw new LocalHubError('LH_INVALID_INPUT', 400)
  const controller = new AbortController()
  let closed = false
  const assertOpen = signal => {
    if (closed || ctx?.signal?.aborted) throw new LocalHubError('LH_CLOSED', 503)
    if (signal?.aborted) throw new LocalHubError('LH_CANCELLED', 400)
  }
  return {
    id: 'structured', engines: [], capabilities: [options.invoke && !options.paused
      ? { id: 'tabular.predict', state: 'experimental', evidence: { level: 'TESTED' } }
      : { id: 'tabular.predict', state: 'hidden', evidence: { level: 'SOURCE' } }],
    routes: [
      { method: 'GET', path: '/structured/models', handle: () => { assertOpen(); if (options.paused) fail('eac_service_unavailable', 503); return { models: models() } } },
      { method: 'POST', path: '/structured/validate', bodyKeys: [...BODY_KEYS], maxBodyBytes: MAX_STRUCTURED_BYTES, handle: ({ body }) => { assertOpen(); return validateStructuredEnvelope(body) } },
      { method: 'POST', path: '/structured/predict', bodyKeys: [...BODY_KEYS], maxBodyBytes: MAX_STRUCTURED_BYTES, handle: async ({ body, signal }) => {
        assertOpen(signal)
        if (options.paused) fail('eac_service_unavailable', 503)
        const request = createStructuredEnvelope(body)
        if (!options.invoke) fail('LH_NOT_READY', 503, { reason: 'verified:false', verified: false, model: request.model })
        const combined = AbortSignal.any([controller.signal, ...(ctx?.signal ? [ctx.signal] : []), ...(signal ? [signal] : [])])
        try {
          let value = await options.invoke(request, { signal: combined, model: request.model })
          if (value instanceof Response) {
            if (!value.ok) throw new LocalHubError('LH_OPERATION_FAILED', 502)
            value = await value.json()
          }
          assertOpen(combined)
          return normalizeResult(value, request)
        } catch (error) {
          assertOpen(combined)
          if (error instanceof LocalHubError) throw error
          throw new LocalHubError('LH_OPERATION_FAILED', 502)
        }
      } },
    ],
    snapshot: () => ({ state: closed ? 'closed' : 'unverified', verified: false, reason, invocationConfigured: !options.paused && typeof options.invoke === 'function' }),
    close() { if (closed) return; closed = true; controller.abort() },
  }
}
