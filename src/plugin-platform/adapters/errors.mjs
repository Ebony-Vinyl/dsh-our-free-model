import { classifyFailure } from '../../route/classify.js'

const ROUTE_CODE_ALIASES = new Map([
  ['aborted', 'aborted'], ['abort_err', 'aborted'], ['cancelled', 'aborted'], ['canceled', 'aborted'],
  ['timeout', 'timeout'], ['etimedout', 'timeout'],
  ['stream_cut', 'stream_cut'], ['stream_truncated', 'stream_cut'], ['truncated_stream', 'stream_cut'], ['eof', 'stream_cut'],
  ['network_denied', 'permission_denied'], ['native_network_grant_required', 'permission_denied'],
  ['invalid_request', 'client_error'], ['invalid_response', 'client_error'], ['invalid_protocol_frame', 'client_error'],
  ['invalid_json', 'client_error'], ['invalid_utf8', 'client_error'], ['sse_jsonl_invalid', 'client_error'], ['sse_invalid_utf8', 'client_error'],
  ['auth_expired', 'invalid_api_key'], ['rate_limited', 'rate_limit'], ['temporary_failure', 'transport'],
  ['model_unavailable', 'model_not_found'], ['permission_denied', 'permission_denied'],
])

const INVALID_RESPONSE_CODES = new Set(['invalid_response', 'invalid_protocol_frame', 'invalid_json', 'invalid_utf8', 'sse_jsonl_invalid', 'sse_invalid_utf8'])
const NETWORK_DENIED_CODES = new Set(['network_denied', 'native_network_grant_required'])

function record(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) }

function parseBody(body) {
  if (typeof body !== 'string') return body
  try { return JSON.parse(body) } catch { return body }
}

function normalizeCode(value) {
  if (typeof value !== 'string') return undefined
  const raw = value.trim().toLowerCase()
  return raw ? ROUTE_CODE_ALIASES.get(raw) ?? raw : undefined
}

function normalizeBody(body) {
  const parsed = parseBody(body)
  if (!record(parsed)) return parsed
  const copy = { ...parsed }
  for (const key of ['code', 'type']) {
    const normalized = normalizeCode(copy[key])
    if (normalized) copy[key] = normalized
  }
  for (const key of ['error']) {
    if (!record(copy[key])) continue
    copy[key] = { ...copy[key] }
    for (const field of ['code', 'type']) {
      const normalized = normalizeCode(copy[key][field])
      if (normalized) copy[key][field] = normalized
    }
  }
  if (record(copy.response) && record(copy.response.error)) {
    copy.response = { ...copy.response, error: { ...copy.response.error } }
    for (const field of ['code', 'type']) {
      const normalized = normalizeCode(copy.response.error[field])
      if (normalized) copy.response.error[field] = normalized
    }
  }
  return copy
}

function bodyFailureCode(body) {
  if (!record(body)) return undefined
  return body.code ?? body.error?.code ?? body.response?.error?.code ?? body.type ?? body.error?.type ?? body.response?.error?.type
}

function stableCode(normalizedCode, rawCode, verdict) {
  if (normalizedCode === 'stream_cut' && verdict.kind === 'upstream' && verdict.scope === 'transient') return 'STREAM_TRUNCATED'
  if (normalizedCode === 'content_blocked' && verdict.kind === 'invalid_request' && verdict.scope === 'request') return 'CONTENT_BLOCKED'
  if (NETWORK_DENIED_CODES.has(rawCode) && verdict.kind === 'permission') return 'NETWORK_DENIED'
  if (INVALID_RESPONSE_CODES.has(rawCode) && verdict.kind === 'invalid_request') return 'INVALID_RESPONSE'

  if (verdict.kind === 'auth') return 'AUTH_EXPIRED'
  if (verdict.kind === 'rate_limit') return 'RATE_LIMITED'
  if (verdict.kind === 'invalid_request' || verdict.kind === 'context_window') return 'INVALID_REQUEST'
  if (verdict.kind === 'permission') return 'PERMISSION_DENIED'
  if (verdict.kind === 'billing') return 'BILLING_REQUIRED'
  if (verdict.kind === 'aborted') return 'CANCELLED'
  if (verdict.kind === 'timeout') return 'TIMEOUT'
  if (verdict.kind === 'unavailable' && verdict.scope === 'account') return 'MODEL_UNAVAILABLE'
  if (['overloaded', 'upstream', 'unavailable'].includes(verdict.kind)) return 'TEMPORARY_FAILURE'
  return 'UPSTREAM_FAILURE'
}

/** Stable, body-redacted adapter failure with code and retry policy from one route verdict. */
export class AdapterError extends Error {
  constructor(code, verdict, status) {
    super(code)
    this.name = 'AdapterError'
    this.code = code
    this.kind = verdict.kind
    this.scope = verdict.scope
    this.retryable = verdict.retryable === true
    if (Number.isInteger(status) && status >= 100 && status <= 599) this.status = status
  }
}

/** Map host, HTTP, envelope, and stream failures through the route classifier. */
export function mapAdapterError(error, context = {}) {
  if (error instanceof AdapterError) return error
  const source = error !== null && typeof error === 'object' ? error : { message: String(error ?? '') }
  const status = context.status ?? source.status
  const rawCodeValue = context.code ?? source.code
  const rawCode = typeof rawCodeValue === 'string' ? rawCodeValue.trim().toLowerCase() : ''
  const rawBody = context.body ?? source.body
  const body = normalizeBody(rawBody)
  const rawBodyCode = bodyFailureCode(parseBody(rawBody))
  const bodyCode = bodyFailureCode(body)
  const sourceCode = rawCode || (typeof rawBodyCode === 'string' ? rawBodyCode.trim().toLowerCase() : '')
  const effectiveStatus = status ?? (sourceCode === 'billing_required' ? 402 : undefined)
  const normalizedCode = context.interrupted === true
    ? 'stream_cut'
    : normalizeCode(rawCodeValue) ?? normalizeCode(bodyCode)
  const verdict = classifyFailure({
    status: effectiveStatus,
    code: normalizedCode,
    message: context.message ?? source.message ?? '',
    body,
    retryAfterMs: context.retryAfterMs,
    backoffLevel: context.backoffLevel,
  })
  return new AdapterError(stableCode(normalizedCode, sourceCode, verdict), verdict, verdict.status ?? status)
}
