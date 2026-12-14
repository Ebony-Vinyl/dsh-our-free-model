export class TransportError extends Error {
  constructor(code, { status, retryable = false } = {}) {
    super(code)
    this.name = 'TransportError'
    this.code = code
    this.retryable = retryable
    if (Number.isInteger(status)) this.status = status
  }
}
export const fail = (code, details) => { throw new TransportError(code, details) }
export function safeError(error, signal) {
  if (signal?.aborted) return signal.reason instanceof TransportError ? signal.reason : new TransportError('CANCELLED')
  if (error instanceof TransportError) return error
  // An oversized header block is the upstream's answer, not a flaky network: retrying cannot help.
  if (error?.code === 'HPE_HEADER_OVERFLOW') return new TransportError('RESPONSE_HEADERS_TOO_LARGE')
  const tls = /CERT|TLS|SSL|SELF_SIGNED|UNABLE_TO_VERIFY|DEPTH_ZERO/.test(String(error?.code ?? ''))
  return new TransportError(tls ? 'TLS_FAILED' : 'NETWORK_FAILED', { retryable: !tls })
}
export function publicError(error, requestId) {
  const safe = error instanceof TransportError ? error : new TransportError('TRANSPORT_FAILED')
  return { code: safe.code, message: safe.code, stage: 'transport', retryable: safe.retryable, requestId,
    ...(safe.status === undefined ? {} : { details: { status: safe.status } }) }
}
export function redact(value, secrets = []) {
  if (typeof value === 'string') {
    for (const secret of secrets) {
      if (typeof secret !== 'string' || !secret) continue
      for (const spelling of new Set([secret, encodeURIComponent(secret), ...(secret.length >= 4 ? [Buffer.from(secret).toString('base64')] : [])])) value = value.split(spelling).join('[redacted]')
    }
    return value
  }
  if (Array.isArray(value)) return value.map(entry => redact(entry, secrets))
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, entry]) => [redact(key, secrets), redact(entry, secrets)]))
  return value
}
export function lifetime(signal, timeoutMs) {
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 24 * 60 * 60 * 1000) fail('INVALID_TIMEOUT')
  const controller = new AbortController()
  const abort = () => controller.abort(new TransportError('CANCELLED'))
  signal?.addEventListener('abort', abort, { once: true })
  if (signal?.aborted) abort()
  const timer = setTimeout(() => controller.abort(new TransportError('TIMEOUT')), timeoutMs)
  timer.unref?.()
  return { controller, signal: controller.signal, close() { clearTimeout(timer); signal?.removeEventListener('abort', abort) } }
}
export function waitFor(promise, signal) {
  if (signal.aborted) return Promise.reject(safeError(null, signal))
  return new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(safeError(null, signal)) }
    const cleanup = () => signal.removeEventListener('abort', abort)
    signal.addEventListener('abort', abort, { once: true })
    Promise.resolve(promise).then(value => { cleanup(); resolve(value) }, error => { cleanup(); reject(error) })
  })
}
