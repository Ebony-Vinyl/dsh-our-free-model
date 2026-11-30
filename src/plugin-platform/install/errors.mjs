export class InstallError extends Error {
  constructor(code) { super(/^INSTALL_[A-Z_]+$/.test(code) ? code : 'INSTALL_FAILED'); this.name = 'InstallError'; this.code = this.message }
  toJSON() { return { code: this.code, message: this.message } }
}
export const fail = code => { throw new InstallError(code) }
export const safeError = (error, fallback = 'INSTALL_FAILED') => new InstallError(error instanceof InstallError ? error.code : fallback)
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
