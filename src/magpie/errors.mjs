export class WorkbenchError extends Error {
  constructor(code) { super(code); this.name = 'WorkbenchError'; this.code = code }
}
export function fail(code) { throw new WorkbenchError(code) }
export function safe(error, fallback = 'MAGPIE_FAILED') { return error instanceof WorkbenchError ? error : new WorkbenchError(fallback) }
/** Fixed public error projection shared by both owner HTTP surfaces. */
export function workbenchHttpFailure(error) {
  if (error instanceof WorkbenchError && /^MAGPIE_[A-Z0-9_]{1,100}$/.test(error.code)) {
    const code = error.code
    const status = /CANCELLED$/.test(code) ? 499 : /TIMEOUT$/.test(code) ? 504
      : /(?:NOT_READY|CLOSED|NOT_AVAILABLE)$/.test(code) ? 503
        : /(?:BUSY|CONFLICT|STALE|IN_USE)$/.test(code) ? 409 : 400
    return { status, error: code }
  }
  const status = Number(error?.statusCode)
  if (status === 410) {
    return { status: 410, error: typeof error?.message === 'string' && /^MAGPIE_/.test(error.message) ? error.message : 'MAGPIE_GONE' }
  }
  if ([400, 401, 403, 404, 413, 429, 499, 503].includes(status)) return { status, error: status === 413 ? 'MAGPIE_INPUT_TOO_LARGE' : status === 499 ? 'MAGPIE_CANCELLED' : 'MAGPIE_INVALID_INPUT' }
  return { status: 500, error: 'MAGPIE_FAILED' }
}
export function aborted(signal) { if (signal?.aborted) fail('MAGPIE_CANCELLED') }
export function bounded(value, fallback, maximum = 600000) {
  value ??= fallback
  if (!Number.isSafeInteger(value) || value < 1 || value > maximum) fail('MAGPIE_INVALID_INPUT')
  return value
}
export function waitFor(value, signal) {
  aborted(signal)
  return new Promise((resolve, reject) => {
    const cancel = () => reject(new WorkbenchError('MAGPIE_CANCELLED'))
    signal?.addEventListener('abort', cancel, { once: true })
    Promise.resolve(value).then(resolve, reject).finally(() => signal?.removeEventListener('abort', cancel))
  })
}
