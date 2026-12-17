import { LocalHubError } from '../contracts.mjs'

export const MEDIA_ERRORS = Object.freeze({
  INVALID_INPUT: ['LH_INVALID_INPUT', 400], MODEL_MISSING: ['LH_NOT_READY', 409],
  LICENSE_REQUIRED: ['LH_FORBIDDEN', 403], INSUFFICIENT_DISK: ['LH_STORAGE_FAILED', 507],
  INSUFFICIENT_VRAM: ['LH_NOT_READY', 409], ENGINE_INCOMPATIBLE: ['LH_NOT_SUPPORTED', 422],
  ENGINE_CRASHED: ['LH_OPERATION_FAILED', 503], ENGINE_NOT_READY: ['LH_NOT_READY', 503],
  ASSET_UNAVAILABLE: ['LH_NOT_SUPPORTED', 409], HOST_PORT_MISSING: ['LH_NOT_READY', 503],
  UNSUPPORTED_7Z: ['LH_NOT_SUPPORTED', 409],
  INTEGRITY_FAILED: ['LH_STORAGE_UNSAFE', 409], STORAGE_UNSAFE: ['LH_STORAGE_UNSAFE', 400],
  QUEUE_FULL: ['LH_BUSY', 429], CANCELLED: ['LH_CANCELLED', 409], CANCEL_UNCONFIRMED: ['LH_OPERATION_FAILED', 503],
  TIMEOUT: ['LH_OPERATION_FAILED', 504], OUTPUT_TOO_LARGE: ['LH_BODY_TOO_LARGE', 413],
  OUTPUT_INVALID: ['LH_UNSUPPORTED_MEDIA_TYPE', 422], WORKFLOW_INVALID: ['LH_INVALID_INPUT', 422],
  NODE_UNAVAILABLE: ['LH_NOT_SUPPORTED', 422], UPSTREAM_AUTH: ['LH_UNAUTHORIZED', 502],
  UPSTREAM_ERROR: ['LH_OPERATION_FAILED', 502], CLOSED: ['LH_CLOSED', 503],
})
export class MediaError extends LocalHubError {
  constructor(reason) {
    const [code, status] = MEDIA_ERRORS[reason] ?? MEDIA_ERRORS.UPSTREAM_ERROR
    super(code, status)
    this.reason = Object.hasOwn(MEDIA_ERRORS, reason) ? reason : 'UPSTREAM_ERROR'
  }
}
export function mediaFail(reason) { throw new MediaError(reason) }
export function aborted(signal) { if (signal?.aborted) mediaFail('CANCELLED') }
export function safeReason(error) { return error instanceof MediaError ? error.reason : error?.name === 'AbortError' ? 'CANCELLED' : 'UPSTREAM_ERROR' }
export async function pause(ms, signal) {
  aborted(signal)
  await new Promise((resolve, reject) => {
    const timer = setTimeout(done, ms)
    function done() { signal?.removeEventListener('abort', stop); resolve() }
    function stop() { clearTimeout(timer); signal?.removeEventListener('abort', stop); reject(new MediaError('CANCELLED')) }
    signal?.addEventListener('abort', stop, { once: true })
  })
}
