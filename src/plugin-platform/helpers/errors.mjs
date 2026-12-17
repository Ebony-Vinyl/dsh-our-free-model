const known = new Set([
  'HELPER_INVALID_LOCK', 'HELPER_LOCK_CONFLICT', 'HELPER_PLATFORM_UNSUPPORTED',
  'HELPER_DEPENDENCY_MISSING', 'HELPER_DEPENDENCY_CYCLE', 'HELPER_DIGEST_MISMATCH',
  'HELPER_SIZE_MISMATCH', 'HELPER_SOURCE_NOT_READY', 'HELPER_NOT_READY',
  'HELPER_POLICY_DENIED', 'HELPER_AUTHORIZATION_REQUIRED', 'HELPER_CAPABILITY_DENIED',
  'HELPER_INVALID_INPUT', 'HELPER_FILE_BOUNDARY', 'HELPER_PORT_BOUNDARY',
  'HELPER_STORAGE_FAILED', 'HELPER_STORAGE_UNSAFE', 'HELPER_MANAGER_LOCKED',
  'HELPER_RECOVERY_REQUIRED', 'HELPER_CLOSED', 'HELPER_BUSY', 'HELPER_IN_USE',
  'HELPER_CANCELLED', 'HELPER_TIMEOUT', 'HELPER_PROCESS_FAILED', 'HELPER_PROCESS_EXITED',
  'HELPER_PROTOCOL_ERROR', 'HELPER_FRAME_LIMIT', 'HELPER_RPC_LIMIT',
  'HELPER_METHOD_DENIED', 'HELPER_REMOTE_FAILED', 'HELPER_AUTH_NOT_READY',
])
export class HelperError extends Error {
  constructor(code) { super(known.has(code) ? code : 'HELPER_PROCESS_FAILED'); this.name = 'HelperError'; this.code = this.message }
  toJSON() { return { code: this.code, message: this.message } }
}
export function fail(code) { throw new HelperError(code) }
export function safeError(error, fallback = 'HELPER_PROCESS_FAILED') { return new HelperError(error instanceof HelperError ? error.code : fallback) }
export function throwIfAborted(signal) { if (signal?.aborted) fail('HELPER_CANCELLED') }
export function requireDecision(value, code) {
  if (value === true) return
  // Host decisions are synchronous. Consume a rejected async mistake while still
  // denying it; an unhandled rejection must not crash unrelated helper sessions.
  if (value && typeof value.then === 'function') Promise.resolve(value).catch(() => {})
  fail(code)
}
export function timeout(value, fallback = 30_000, maximum = 300_000) {
  const duration = value ?? fallback
  if (!Number.isSafeInteger(duration) || duration < 1 || duration > maximum) fail('HELPER_INVALID_INPUT')
  return duration
}
export function waitFor(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(new HelperError('HELPER_CANCELLED'))
  return new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(new HelperError('HELPER_CANCELLED')) }
    const cleanup = () => signal.removeEventListener('abort', abort)
    signal.addEventListener('abort', abort, { once: true })
    promise.then(value => { cleanup(); resolve(value) }, error => { cleanup(); reject(error) })
  })
}
