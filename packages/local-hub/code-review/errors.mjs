import { LocalHubError } from '../contracts.mjs'

const SAFE_REASON = /^[A-Z][A-Z0-9_]{0,119}$/

export class CodeReviewError extends Error {
  constructor(code = 'OPERATION_FAILED', reason, cause) {
    super(SAFE_REASON.test(String(reason ?? code)) ? String(reason ?? code) : code)
    this.name = 'CodeReviewError'
    this.code = code
    this.reason = SAFE_REASON.test(String(reason ?? code)) ? String(reason ?? code) : undefined
    if (cause !== undefined) this.cause = cause
  }
}

export function reviewError(code, reason, cause) {
  throw new CodeReviewError(code, reason, cause)
}

export function invalid(reason = 'INVALID_INPUT') {
  reviewError('INVALID_INPUT', reason)
}

export function notFound(reason = 'NOT_FOUND') {
  reviewError('NOT_FOUND', reason)
}

export function notReady(reason = 'NOT_READY') {
  reviewError('NOT_READY', reason)
}

export function busy(reason = 'BUSY') {
  reviewError('BUSY', reason)
}

export function rateLimited(reason = 'RATE_LIMITED') {
  reviewError('RATE_LIMITED', reason)
}

export function cancelled(reason = 'CANCELLED') {
  reviewError('CANCELLED', reason)
}

export function mapError(error) {
  if (error instanceof LocalHubError) return error
  const code = error instanceof CodeReviewError || typeof error?.code === 'string' ? error.code : ''
  const reason = SAFE_REASON.test(String(error?.reason ?? '')) ? error.reason : undefined
  const details = reason ? { reason } : undefined
  switch (code) {
    case 'INVALID_INPUT':
    case 'INVALID_BASE':
    case 'INVALID_REVIEW':
      return new LocalHubError('LH_INVALID_INPUT', 400, undefined, details)
    case 'NOT_FOUND':
      return new LocalHubError('LH_NOT_FOUND', 404, undefined, details)
    case 'BUSY':
      return new LocalHubError('LH_BUSY', 409, undefined, details)
    case 'CANCELLED':
    case 'ABORT_ERR':
      return new LocalHubError('LH_CANCELLED', 499, undefined, details)
    case 'RATE_LIMITED':
      return new LocalHubError('LH_RATE_LIMITED', 429, undefined, details)
    case 'NOT_READY':
    case 'CLI_MISSING':
    case 'CLI_UNAVAILABLE':
    case 'GITLAB_NOT_CONFIGURED':
    case 'AUTH_REQUIRED':
    case 'GITLAB_UNAVAILABLE':
      return new LocalHubError('LH_NOT_READY', 503, undefined, details)
    case 'TIMEOUT':
      return new LocalHubError('LH_OPERATION_FAILED', 504, undefined, details ?? { reason: 'CLI_TIMEOUT' })
    case 'STORAGE_FAILED':
      return new LocalHubError('LH_STORAGE_FAILED', 500, undefined, details)
    default:
      return new LocalHubError('LH_OPERATION_FAILED', 502, undefined, details)
  }
}

/** Run one route, assert closed state, and map all private failures to Local Hub codes. */
export function wrapRoute(handler, isClosed) {
  return async input => {
    if (isClosed()) throw new LocalHubError('LH_CLOSED', 503)
    try {
      return await handler(input)
    } catch (error) {
      throw mapError(error)
    }
  }
}
