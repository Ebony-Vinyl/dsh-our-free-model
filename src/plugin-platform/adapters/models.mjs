import { mapAdapterError } from './errors.mjs'

const OPERATION_KINDS = new Set(['chat', 'responses', 'messages', 'embedding', 'rerank', 'decision', 'image', 'video', 'audio', 'action', 'tool'])
const ownRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function listOf(input) {
  if (Array.isArray(input)) return input
  if (Array.isArray(input?.data)) return input.data
  if (Array.isArray(input?.models)) return input.models
  if (Array.isArray(input?.data?.models)) return input.data.models
  throw mapAdapterError(new Error('invalid model list'), { code: 'invalid_response' })
}

function positiveInteger(...values) {
  return values.find(value => Number.isSafeInteger(value) && value > 0) ?? null
}

function modelId(row) {
  if (typeof row === 'string') return row
  for (const key of ['id', 'model', 'modelId', 'model_id', 'name']) {
    if (typeof row?.[key] === 'string' && row[key].trim()) return row[key]
  }
  return null
}

function operationKindsOf(value, fallback) {
  const values = Array.isArray(value) ? value.filter(kind => OPERATION_KINDS.has(kind)) : fallback
  const unique = [...new Set(values)]
  return unique.length ? unique : ['chat']
}

/** Normalize provider catalog variants without losing the provider's original model ID. */
export function normalizeModels(input, {
  providerId,
  accountRef,
  operationKinds = ['chat'],
  source = { version: '1.0.0', source: 'provider-catalog' },
  idFor,
} = {}) {
  if (typeof idFor !== 'undefined' && typeof idFor !== 'function') throw new TypeError('idFor must be a function')
  const rows = listOf(input)
  const defaultProvider = typeof providerId === 'string' && providerId ? providerId : undefined
  const defaultKinds = operationKindsOf(operationKinds, ['chat'])
  const defaultSource = ownRecord(source) ? structuredClone(source) : { version: '1.0.0', source: 'provider-catalog' }
  const output = [], seen = new Set()

  for (const row of rows) {
    if (!ownRecord(row) && typeof row !== 'string') throw mapAdapterError(new Error('invalid model row'), { code: 'invalid_response' })
    const vendorId = modelId(row)
    if (vendorId === null || !vendorId.trim() || vendorId.length > 4096) throw mapAdapterError(new Error('model ID missing'), { code: 'invalid_response' })
    const id = idFor ? idFor(row, vendorId) : typeof row === 'string' ? vendorId : (typeof row.id === 'string' && row.id.trim() ? row.id : vendorId)
    const normalizedId = typeof id === 'string' ? id.trim() : ''
    if (!normalizedId || normalizedId.length > 256) throw mapAdapterError(new Error('normalized model ID invalid'), { code: 'invalid_response' })
    const rowProvider = typeof row === 'object' && typeof row.providerId === 'string' && row.providerId ? row.providerId : defaultProvider
    if (!rowProvider) throw mapAdapterError(new Error('provider ID missing'), { code: 'invalid_response' })
    if (seen.has(normalizedId)) continue
    seen.add(normalizedId)

    const name = typeof row === 'object'
      ? (typeof row.name === 'string' && row.name.trim() ? row.name : typeof row.display_name === 'string' && row.display_name.trim() ? row.display_name : normalizedId)
      : normalizedId
    const kinds = operationKindsOf(typeof row === 'object' ? row.operationKinds : undefined, defaultKinds)
    const originalId = typeof row === 'object' && typeof row.upstreamId === 'string' && row.upstreamId.trim() ? row.upstreamId : vendorId
    const descriptor = {
      id: normalizedId, name: name.slice(0, 200), providerId: rowProvider,
      operationKinds: kinds,
      contextWindow: typeof row === 'object' ? positiveInteger(row.contextWindow, row.context_length, row.context_window) : null,
      maxOutput: typeof row === 'object' ? positiveInteger(row.maxOutput, row.max_output_tokens, row.max_completion_tokens) : null,
      source: typeof row === 'object' && ownRecord(row.source) ? structuredClone(row.source) : structuredClone(defaultSource),
      upstreamId: originalId,
    }
    if (accountRef !== undefined || typeof row === 'object' && row.accountRef !== undefined) descriptor.accountRef = structuredClone(accountRef ?? row.accountRef)
    if (typeof row === 'object' && Array.isArray(row.inputModalities)) descriptor.inputModalities = [...new Set(row.inputModalities.filter(value => typeof value === 'string'))]
    if (typeof row === 'object' && Array.isArray(row.outputModalities)) descriptor.outputModalities = [...new Set(row.outputModalities.filter(value => typeof value === 'string'))]
    if (typeof row === 'object' && (typeof row.tools === 'boolean' || row.tools === null)) descriptor.tools = row.tools
    if (typeof row === 'object' && ownRecord(row.pricing)) descriptor.pricing = structuredClone(row.pricing)
    if (typeof row === 'object' && (typeof row.region === 'string' || row.region === null)) descriptor.region = row.region
    if (typeof row === 'object' && (typeof row.wire === 'string' || row.wire === null)) descriptor.wire = row.wire
    if (typeof row === 'object' && ownRecord(row.extensions)) descriptor.extensions = structuredClone(row.extensions)
    output.push(descriptor)
  }
  return output
}
