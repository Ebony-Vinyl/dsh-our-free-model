export class InstallError extends Error {
  constructor(code) { super(/^INSTALL_[A-Z_]+$/.test(code) ? code : 'INSTALL_FAILED'); this.name = 'InstallError'; this.code = this.message }
  toJSON() { return { code: this.code, message: this.message } }
}
export const fail = code => { throw new InstallError(code) }
// The public code stays the contract, but a wrapped non-InstallError would
// otherwise be lost entirely: every `INSTALL_FAILED` reads the same whether the
// cause was a disk error, a bad digest or a bug. Keep the original on a
// non-enumerable `cause` so `toJSON()` (and therefore the RPC boundary) is
// unchanged while a caller holding the object can still see what happened.
export const safeError = (error, fallback = 'INSTALL_FAILED') => {
  const wrapped = new InstallError(error instanceof InstallError ? error.code : fallback)
  if (!(error instanceof InstallError)) Object.defineProperty(wrapped, 'cause', { value: error, enumerable: false, configurable: true, writable: true })
  return wrapped
}
export function checkAbort(signal) { if (signal?.aborted) fail('INSTALL_CANCELLED') }
export function bounded(value, fallback = 60_000, maximum = 300_000) { const n = value ?? fallback; if (!Number.isSafeInteger(n) || n < 1 || n > maximum) fail('INSTALL_INVALID_INPUT'); return n }
export function waitFor(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) { Promise.resolve(promise).catch(() => {}); return Promise.reject(new InstallError('INSTALL_CANCELLED')) }
  return new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(new InstallError('INSTALL_CANCELLED')) }, cleanup = () => signal.removeEventListener('abort', abort)
    signal.addEventListener('abort', abort, { once: true }); Promise.resolve(promise).then(value => { cleanup(); resolve(value) }, error => { cleanup(); reject(error) })
  })
}
/** A trusted asynchronous port receives a finite lease, revoked on every exit. */
export async function leased(operation, signal, timeoutMs = 30_000) {
  const controller = new AbortController(), abort = () => controller.abort()
  const timer = setTimeout(abort, bounded(timeoutMs)); timer.unref()
  signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort()
  try { checkAbort(controller.signal); return await waitFor(Promise.resolve().then(() => operation(controller.signal)), controller.signal) }
  finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); controller.abort() }
}
