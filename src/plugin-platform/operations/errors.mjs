export class OperationError extends Error {
  constructor(code) { super(code); this.name = 'OperationError'; this.code = code }
}
export const fail = code => { throw new OperationError(code) }
export function safe(error, signal) {
  if (signal?.aborted) return signal.reason instanceof OperationError ? signal.reason : new OperationError('CANCELLED')
  return error instanceof OperationError ? error : new OperationError('OPERATION_FAILED')
}
export const contractError = (error, requestId) => ({ code: safe(error).code, message: safe(error).code, stage: 'operation', retryable: false, ...(requestId ? { requestId } : {}) })
export function deadline(signal, timeoutMs = 30_000) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 86_400_000) fail('INVALID_TIMEOUT')
  const controller = new AbortController(), abort = () => controller.abort(new OperationError('CANCELLED'))
  signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort()
  const timer = setTimeout(() => controller.abort(new OperationError('TIMEOUT')), timeoutMs); timer.unref?.()
  return { controller, signal: controller.signal, close() { clearTimeout(timer); signal?.removeEventListener('abort', abort) } }
}
export function waitFor(value, signal) {
  if (signal.aborted) return Promise.reject(safe(null, signal))
  return new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(safe(null, signal)) }, cleanup = () => signal.removeEventListener('abort', abort)
    signal.addEventListener('abort', abort, { once: true })
    Promise.resolve(value).then(result => { cleanup(); resolve(result) }, error => { cleanup(); reject(error) })
  })
}
export async function pause(ms, signal) {
  if (signal.aborted) throw safe(null, signal)
  await new Promise((resolve, reject) => {
    const cleanup = () => signal.removeEventListener('abort', abort)
    const timer = setTimeout(() => { cleanup(); resolve() }, ms)
    const abort = () => { clearTimeout(timer); cleanup(); reject(safe(null, signal)) }
    signal.addEventListener('abort', abort, { once: true })
  })
}
