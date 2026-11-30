import { classifyFailure } from '../../route/classify.js'

const DIRECT_CODES = new Map([
  ['aborted', 'CANCELLED'], ['abort_err', 'CANCELLED'], ['cancelled', 'CANCELLED'], ['canceled', 'CANCELLED'],
  ['timeout', 'TIMEOUT'], ['etimedout', 'TIMEOUT'],
  ['stream_cut', 'STREAM_TRUNCATED'], ['stream_truncated', 'STREAM_TRUNCATED'], ['truncated_stream', 'STREAM_TRUNCATED'], ['eof', 'STREAM_TRUNCATED'],
  ['network_denied', 'NETWORK_DENIED'], ['native_network_grant_required', 'NETWORK_DENIED'],
  ['content_blocked', 'CONTENT_BLOCKED'],
  ['invalid_protocol_frame', 'INVALID_RESPONSE'], ['invalid_response', 'INVALID_RESPONSE'], ['sse_jsonl_invalid', 'INVALID_RESPONSE'],
])

/** Stable, body-redacted adapter failure with the route classifier's verdict. */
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

function mappedCode(verdict) {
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

/**
 * Map HTTP, response-envelope, and interrupted-stream failures through the
 * same precedence rules used by route selection. Raw messages and bodies are
 * intentionally omitted from the returned error to avoid exposing secrets.
 */
export function mapAdapterError(error, context = {}) {
  if (error instanceof AdapterError) return error
  const source = error !== null && typeof error === 'object' ? error : { message: String(error ?? '') }
  const status = context.status ?? source.status
  const code = context.code ?? source.code
  const body = context.body ?? source.body
  const message = context.message ?? source.message ?? ''
  const rawCode = typeof code === 'string' ? code.trim().toLowerCase() : ''
  const verdict = classifyFailure({ status, code, message, body, retryAfterMs: context.retryAfterMs, backoffLevel: context.backoffLevel })
  const stableCode = context.interrupted === true
    ? 'STREAM_TRUNCATED'
    : DIRECT_CODES.get(rawCode) ?? mappedCode(verdict)
  return new AdapterError(stableCode, verdict, verdict.status ?? status)
}
