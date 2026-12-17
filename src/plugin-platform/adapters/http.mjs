import { mapAdapterError } from './errors.mjs'

const encoder = new TextEncoder()
const DEFAULT_TIMEOUT_MS = 30000
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024
const MAX_TIMEOUT_MS = 120000
const MAX_RESPONSE_BYTES = 64 * 1024 * 1024

function failure(code) { return Object.assign(new Error(code), { code }) }

function headersToRecord(headers) {
  const result = Object.create(null)
  if (headers && typeof headers.forEach === 'function') headers.forEach((value, key) => { result[String(key).toLowerCase()] = String(value) })
  else if (headers && typeof headers === 'object') {
    for (const [key, value] of Object.entries(headers)) {
      if (value !== undefined && value !== null) result[key.toLowerCase()] = Array.isArray(value) ? value.map(String).join(', ') : String(value)
    }
  }
  return result
}

function checkedChunk(value) {
  if (value instanceof Uint8Array) return value
  if (value instanceof ArrayBuffer) return new Uint8Array(value)
  throw failure('HTTP_RESPONSE_CHUNK_INVALID')
}

async function nextOrAbort(iterator, signal) {
  if (!signal) return iterator.next()
  if (signal.aborted) throw failure('CANCELLED')
  let listener
  const aborted = new Promise((_, reject) => {
    listener = () => reject(failure('CANCELLED'))
    signal.addEventListener('abort', listener, { once: true })
  })
  try { return await Promise.race([iterator.next(), aborted]) }
  finally { signal.removeEventListener('abort', listener) }
}

async function awaitOrAbort(promise, signal) {
  if (signal.aborted) throw failure('CANCELLED')
  let listener
  const aborted = new Promise((_, reject) => {
    listener = () => reject(failure('CANCELLED'))
    signal.addEventListener('abort', listener, { once: true })
  })
  try { return await Promise.race([promise, aborted]) }
  finally { signal.removeEventListener('abort', listener) }
}

async function* responseChunks(body, signal) {
  if (body == null) return
  if (typeof body === 'string') { yield encoder.encode(body); return }
  if (body instanceof Uint8Array || body instanceof ArrayBuffer) { yield checkedChunk(body); return }

  if (typeof body.getReader === 'function') {
    const reader = body.getReader()
    let done = false, pendingRead
    let released = false
    const release = () => {
      if (released) return
      try { reader.releaseLock() } catch { /* A read may still be settling. */ }
      released = true
    }
    try {
      while (true) {
        const part = await nextOrAbort({ next: () => {
          pendingRead = reader.read()
          return pendingRead
        } }, signal)
        if (part.done) { done = true; break }
        yield checkedChunk(part.value)
      }
    } finally {
      if (!done) {
        try { Promise.resolve(reader.cancel()).catch(() => {}) } catch { /* Cancellation is best effort. */ }
        if (pendingRead) pendingRead.then(release, release)
        else release()
      } else release()
    }
    return
  }

  const iterator = body?.[Symbol.asyncIterator]?.()
  if (!iterator || typeof iterator.next !== 'function') throw failure('HTTP_RESPONSE_BODY_INVALID')
  let done = false
  try {
    while (true) {
      const part = await nextOrAbort(iterator, signal)
      if (part.done) { done = true; break }
      yield checkedChunk(part.value)
    }
  } finally {
    if (!done) {
      try { Promise.resolve(iterator.return?.()).catch(() => {}) } catch { /* Cancellation is best effort. */ }
    }
  }
}

async function readLimited(body, { signal, maximumBytes }) {
  const chunks = []
  let size = 0
  for await (const chunk of responseChunks(body, signal)) {
    size += chunk.byteLength
    if (size > maximumBytes) throw failure('HTTP_RESPONSE_TOO_LARGE')
    chunks.push(chunk)
  }
  const bytes = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength }
  return bytes
}

function decodeText(bytes) {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes) }
  catch (error) { throw Object.assign(failure('HTTP_RESPONSE_INVALID_UTF8'), { cause: error }) }
}

function retryAfterMs(headers, now) {
  const value = headers['retry-after']
  if (value === undefined) return undefined
  const seconds = Number(value)
  if (Number.isFinite(seconds) && seconds >= 0) return Math.trunc(seconds * 1000)
  const date = Date.parse(value)
  return Number.isFinite(date) ? Math.max(0, date - now()) : undefined
}

function errorCodeOf(body) {
  if (!body || typeof body !== 'object') return undefined
  return body.code ?? body.type ?? body.error?.code ?? body.error?.type
}

function validateOptions(options) {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS
  const maxResponseBytes = options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES
  const responseType = options.responseType ?? 'json'
  if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > MAX_TIMEOUT_MS) throw failure('HTTP_TIMEOUT_INVALID')
  if (!Number.isSafeInteger(maxResponseBytes) || maxResponseBytes < 1 || maxResponseBytes > MAX_RESPONSE_BYTES) throw failure('HTTP_RESPONSE_LIMIT_INVALID')
  if (!['json', 'text', 'bytes', 'stream'].includes(responseType)) throw failure('HTTP_RESPONSE_TYPE_INVALID')
  if (options.signal !== undefined && (options.signal === null || typeof options.signal.addEventListener !== 'function')) throw failure('HTTP_SIGNAL_INVALID')
  return { timeoutMs, maxResponseBytes, responseType }
}

/** Wrap an already-authorized host fetch function; this module never adds origins. */
export function createHttpAdapter({ fetch: authorizedFetch, allowedOrigins = [], now = Date.now } = {}) {
  if (typeof authorizedFetch !== 'function') throw failure('HTTP_FETCH_PORT_REQUIRED')
  if (!Array.isArray(allowedOrigins) || allowedOrigins.some(origin => {
    try {
      const parsed = new URL(origin)
      return !['http:', 'https:'].includes(parsed.protocol) || parsed.origin !== origin || parsed.username || parsed.password
    }
    catch { return true }
  })) throw failure('HTTP_ORIGIN_LIST_INVALID')
  const approved = new Set(allowedOrigins)

  async function request(rawUrl, options = {}) {
    const { timeoutMs, maxResponseBytes, responseType } = validateOptions(options)
    let url
    try { url = new URL(rawUrl) } catch { throw mapAdapterError(failure('invalid_request')) }
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash || !approved.has(url.origin)) {
      throw mapAdapterError(failure('network_denied'))
    }
    const method = String(options.method ?? 'GET').toUpperCase()
    if (!/^[A-Z]{1,16}$/.test(method)) throw mapAdapterError(failure('invalid_request'))

    const controller = new AbortController()
    let timer, timedOut = false, finalized = false, response, responseCleanupStarted = false, stopStream
    const outerSignal = options.signal
    const onAbort = () => controller.abort()
    const cleanup = () => {
      if (finalized) return
      finalized = true
      clearTimeout(timer)
      outerSignal?.removeEventListener('abort', onAbort)
      controller.signal.removeEventListener('abort', onControllerAbort)
    }
    const cancelResponse = () => {
      if (!response) { cleanup(); return }
      if (responseCleanupStarted) { cleanup(); return }
      responseCleanupStarted = true
      try { Promise.resolve(response?.cancel?.()).catch(() => {}) } catch { /* Cancellation is best effort. */ }
      try { Promise.resolve(response?.body?.cancel?.()).catch(() => {}) } catch { /* Cancellation is best effort. */ }
      cleanup()
    }
    const onControllerAbort = () => { stopStream?.(); cancelResponse() }
    if (outerSignal?.aborted) throw mapAdapterError(failure('aborted'))
    outerSignal?.addEventListener('abort', onAbort, { once: true })
    controller.signal.addEventListener('abort', onControllerAbort, { once: true })
    timer = setTimeout(() => { timedOut = true; controller.abort() }, timeoutMs)

    try {
      const requestOptions = {
        method,
        ...(options.headers === undefined ? {} : { headers: options.headers }),
        ...(options.body === undefined ? {} : { body: options.body }),
        signal: controller.signal,
        timeoutMs,
      }
      const pendingFetch = Promise.resolve().then(() => authorizedFetch(url.href, requestOptions))
      try { response = await awaitOrAbort(pendingFetch, controller.signal) }
      catch (error) {
        pendingFetch.then(late => Promise.allSettled([
          Promise.resolve().then(() => late?.cancel?.()),
          Promise.resolve().then(() => late?.body?.cancel?.()),
        ])).catch(() => {})
        throw error
      }
      if (controller.signal.aborted) throw failure(timedOut ? 'timeout' : 'aborted')
      if (!response || !Number.isInteger(response.status)) throw failure('HTTP_RESPONSE_INVALID')
      const status = response.status
      const headers = headersToRecord(response.headers)
      const declared = Number(headers['content-length'])
      const encoding = String(headers['content-encoding'] ?? 'identity').trim().toLowerCase()
      const exceeds = maximumBytes => encoding === 'identity' && Number.isFinite(declared) && declared > maximumBytes

      if (status < 200 || status >= 300) {
        const diagnosticCap = Math.min(maxResponseBytes, 1024 * 1024)
        let body = null
        if (!exceeds(diagnosticCap)) {
          try {
            const bytes = await readLimited(response.body, { signal: controller.signal, maximumBytes: diagnosticCap })
            const text = decodeText(bytes)
            if (text) { try { body = JSON.parse(text) } catch { body = text } }
          } catch (readError) {
            if (timedOut || outerSignal?.aborted) throw readError
            body = null
          }
        }
        throw mapAdapterError(failure('HTTP_STATUS_REJECTED'), {
          status, body, code: errorCodeOf(body), retryAfterMs: retryAfterMs(headers, now),
        })
      }

      if (exceeds(maxResponseBytes)) throw failure('HTTP_RESPONSE_TOO_LARGE')

      if (responseType === 'stream') {
        let streamFinished = false, closed = false, closing
        const inner = (async function* () {
          let total = 0
          try {
            for await (const chunk of responseChunks(response.body, controller.signal)) {
              total += chunk.byteLength
              if (total > maxResponseBytes) throw failure('HTTP_RESPONSE_TOO_LARGE')
              yield chunk
            }
          } catch (error) {
            if (timedOut) throw mapAdapterError(error, { code: 'timeout' })
            if (outerSignal?.aborted) throw mapAdapterError(error, { code: 'aborted' })
            if (error.code === 'HTTP_RESPONSE_TOO_LARGE') throw mapAdapterError(error, { code: 'invalid_response' })
            throw mapAdapterError(error)
          } finally {
            streamFinished = true
            await cancelResponse()
          }
        })()
        const stopInner = () => closing ??= inner.return().catch(() => {})
        stopStream = stopInner
        const cancel = async () => {
          const shouldAbort = !closed && !streamFinished
          closed = true
          if (shouldAbort) controller.abort()
          await stopInner()
          cancelResponse()
        }
        const abortedError = () => mapAdapterError(failure(timedOut ? 'timeout' : 'aborted'))
        const body = {
          [Symbol.asyncIterator]() { return this },
          async next() {
            if (closed) return { done: true, value: undefined }
            try {
              if (controller.signal.aborted) throw abortedError()
              const part = await inner.next()
              if (controller.signal.aborted) throw abortedError()
              if (part.done) closed = true
              return part
            } catch (error) {
              closed = true
              throw error
            }
          },
          async return(value) {
            await cancel()
            return { done: true, value }
          },
        }
        return { status, headers, body, cancel }
      }

      const bytes = await readLimited(response.body, { signal: controller.signal, maximumBytes: maxResponseBytes })
      let body
      if (responseType === 'bytes') body = bytes
      else {
        const text = decodeText(bytes)
        if (responseType === 'text') body = text
        else if (!text.trim()) body = null
        else {
          try { body = JSON.parse(text) }
          catch (error) { throw Object.assign(failure('HTTP_RESPONSE_JSON_INVALID'), { cause: error }) }
          if (body && typeof body === 'object' && body.error !== undefined && body.error !== null) {
            throw mapAdapterError(failure('HTTP_BODY_ERROR'), { status, body, code: errorCodeOf(body) })
          }
        }
      }
      return { status, headers, body, cancel: async () => {} }
    } catch (error) {
      await cancelResponse()
      if (timedOut) throw mapAdapterError(failure('timeout'))
      if (outerSignal?.aborted) throw mapAdapterError(failure('aborted'))
      if (error.code === 'HTTP_RESPONSE_TOO_LARGE' || error.code === 'HTTP_RESPONSE_JSON_INVALID' || error.code === 'HTTP_RESPONSE_INVALID_UTF8') throw mapAdapterError(error, { code: 'invalid_response' })
      throw mapAdapterError(error)
    } finally {
      if (responseType !== 'stream' || finalized) cleanup()
    }
  }

  return Object.freeze({
    request,
    json: (url, options = {}) => request(url, { ...options, responseType: 'json' }),
    text: (url, options = {}) => request(url, { ...options, responseType: 'text' }),
    bytes: (url, options = {}) => request(url, { ...options, responseType: 'bytes' }),
    stream: (url, options = {}) => request(url, { ...options, responseType: 'stream' }),
  })
}
