import http from 'node:http'
import { assertContract } from '../../../packages/plugin-sdk/src/index.mjs'
import { TransportError, fail, lifetime, publicError, redact, safeError, waitFor } from './errors.mjs'
import { openResponse, validateNetwork } from './network.mjs'
import { sse, ndjson, readJson, parseJson } from './protocols.mjs'
import { WireDecoder } from './wires.mjs'
import { isContentFilterTerminal, normalizeFinishReason } from '../stream-terminal.mjs'

export { TransportError } from './errors.mjs'
export { noProxyMatches, selectProxy } from './network.mjs'
export { sse, ndjson, lines, readJson } from './protocols.mjs'
const redirects = new Set([301, 302, 303, 307, 308])
const forbiddenHeaders = new Set(['host', 'connection', 'keep-alive', 'transfer-encoding', 'content-length', 'proxy-authorization', 'proxy-connection', 'upgrade', 'te', 'trailer'])
const privateHeaders = new Set(['authorization', 'cookie', 'x-api-key', 'x-goog-api-key', 'api-key'])
const sensitiveQuery = /(?:token|secret|password|api[-_]?key|authorization|signature|credential|session|^key$)/i
const maxHttpFailureDiagnosticBytes = 16 * 1024
const bounded = (value, fallback, max, name, min = 1) => {
  value ??= fallback
  if (!Number.isSafeInteger(value) || value < min || value > max) fail(name)
  return value
}
const deferred = () => {
  let resolve, reject
  const promise = new Promise((done, failed) => { resolve = done; reject = failed })
  promise.catch(() => {})
  return { promise, resolve, reject }
}
function origin(value) {
  let parsed
  try { parsed = new URL(value) } catch { fail('INVALID_ORIGIN') }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash || parsed.pathname !== '/') fail('INVALID_ORIGIN')
  return parsed.origin
}
function headers(value, { plugin = false } = {}) {
  const result = Object.create(null)
  let size = 0
  for (const [raw, content] of Object.entries(value ?? {})) {
    const name = raw.toLowerCase()
    if (forbiddenHeaders.has(name)) fail('HOST_HEADER_DENIED')
    if (plugin && privateHeaders.has(name)) fail('CREDENTIAL_BINDING_REQUIRED')
    try { http.validateHeaderName(name); http.validateHeaderValue(name, content) } catch { fail('INVALID_HEADER') }
    if (typeof content !== 'string') fail('INVALID_HEADER')
    size += Buffer.byteLength(name) + Buffer.byteLength(content)
    if (size > 64 * 1024) fail('HEADERS_TOO_LARGE')
    result[name] = content
  }
  return result
}
function retryPolicy(plan, options, defaults) {
  const maxAttempts = bounded(options.retry?.maxAttempts, defaults, 5, 'INVALID_RETRY_LIMIT')
  const permitted = plan.method === 'GET' || options.retry?.idempotent === true
  return { maxAttempts: permitted ? maxAttempts : 1, permitted }
}
async function httpFailureClassification(response, handler, endpointId, signal, allowText = false) {
  if (typeof handler !== 'function' || typeof endpointId !== 'string' || !endpointId || signal.aborted) return null
  const contentType = String(response.headers?.['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
  const jsonType = contentType === 'application/json' || /^application\/[a-z0-9!#$&^_.+-]+\+json$/.test(contentType)
  if (!jsonType && !allowText) return null
  try {
    const chunks = []
    let size = 0, truncated = false
    for await (const chunk of response.bytes) {
      if (signal.aborted) throw safeError(null, signal)
      size += chunk.byteLength
      if (size > maxHttpFailureDiagnosticBytes) { if (!allowText) return null; truncated = true; break }
      chunks.push(Buffer.from(chunk))
    }
    if (signal.aborted) throw safeError(null, signal)
    let diagnostic
    try { const text = truncated ? '' : new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)).replace(/^\uFEFF/, ''); diagnostic = truncated ? null : jsonType ? JSON.parse(text) : text }
    catch { if (!allowText) return null; diagnostic = null }
    if (!allowText && (!diagnostic || typeof diagnostic !== 'object' || Array.isArray(diagnostic))) return null
    const result = await waitFor(handler({ endpointId, status: response.status, headers: { ...response.headers }, diagnostic, signal }), signal)
    if (!result || typeof result !== 'object' || Array.isArray(result) || typeof result.code !== 'string' || !/^[A-Z][A-Z0-9_]{1,100}$/.test(result.code)) return null
    return result.code
  } catch (error) {
    if (signal.aborted) throw safeError(error, signal)
    return null
  }
}
async function pause(ms, signal) {
  if (signal.aborted) throw safeError(null, signal)
  await new Promise((resolve, reject) => {
    const abort = () => { clearTimeout(timer); signal.removeEventListener('abort', abort); reject(safeError(null, signal)) }
    const timer = setTimeout(() => { signal.removeEventListener('abort', abort); resolve() }, ms)
    signal.addEventListener('abort', abort, { once: true })
  })
}

// Only artifact-bound host transforms may classify a successful HTTP response
// as a provider failure. Never copy their diagnostic text into public events.
async function* transformedBytes(body, trusted, context) {
  try {
    const bytes = trusted.transform(body, context)
    if (!bytes || typeof bytes[Symbol.asyncIterator] !== 'function') fail('INVALID_RESPONSE_TRANSFORM')
    yield* bytes
  } catch (error) {
    if (error instanceof TransportError) throw error
    if (typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,100}$/.test(error.code)) {
      throw new TransportError(error.code, {
        retryable: error.retryable === true,
        ...(Number.isInteger(error.status) && error.status >= 400 && error.status <= 599 ? { status: error.status } : {}),
      })
    }
    throw error
  }
}

/** Trusted host authority only. Do not expose this object or request() to workers. */
export class NativeTransport {
  #origins; #withCredential; #resolveNetwork; #environment; #signers
  #secrets = new WeakMap(); #operations = new Set(); #closed = false
  constructor({ allowedOrigins, withCredential, resolveNetwork = async () => ({}), environment = process.env, signers = {}, timeoutMs = 30000, maxAttempts = 2, maxRedirects = 5, maxFrameBytes = 1024 * 1024, maxJsonBytes = 4 * 1024 * 1024, maxResponseBytes = 64 * 1024 * 1024, network = {} } = {}) {
    if (!Array.isArray(allowedOrigins)) fail('HOST_ORIGINS_REQUIRED')
    this.#origins = new Set(allowedOrigins.map(origin))
    if (withCredential !== undefined && typeof withCredential !== 'function') fail('INVALID_CREDENTIAL_PORT')
    if (typeof resolveNetwork !== 'function') fail('INVALID_NETWORK_PORT')
    this.#withCredential = withCredential; this.#resolveNetwork = resolveNetwork; this.#environment = { ...environment }; this.#signers = new Map(Object.entries(signers))
    for (const signer of this.#signers.values()) if (typeof signer !== 'function') fail('INVALID_SIGNER')
    Object.assign(this, {
      timeoutMs: bounded(timeoutMs, 30000, 86400000, 'INVALID_TIMEOUT'), maxAttempts: bounded(maxAttempts, 2, 5, 'INVALID_RETRY_LIMIT'),
      maxRedirects: bounded(maxRedirects, 5, 20, 'INVALID_REDIRECT_LIMIT', 0), maxFrameBytes: bounded(maxFrameBytes, 1048576, 16 * 1048576, 'INVALID_FRAME_LIMIT'),
      maxJsonBytes: bounded(maxJsonBytes, 4 * 1048576, 64 * 1048576, 'INVALID_JSON_LIMIT'), maxResponseBytes: bounded(maxResponseBytes, 64 * 1048576, 2 ** 31 - 1, 'INVALID_RESPONSE_LIMIT'), network: validateNetwork(structuredClone(network)),
    })
  }
  capabilities() { return { http: true, sse: true, ndjson: true, binary: true, websocket: false, wires: ['openai-chat', 'openai-responses', 'anthropic-messages', 'gemini', 'v0-private-chat/1', 'json'], signers: [...this.#signers.keys()] } }
  /** Host-only after a verified installation batch; packages still need their own origin grant. */
  replaceAllowedOrigins(allowedOrigins) {
    if (this.#closed) fail('TRANSPORT_CLOSED')
    if (!Array.isArray(allowedOrigins)) fail('HOST_ORIGINS_REQUIRED')
    this.#origins = new Set(allowedOrigins.map(origin))
  }
  #plan(raw, options) {
    if (this.#closed) fail('TRANSPORT_CLOSED')
    for (const [name, max] of [['maxRequestBytes', 64 * 1048576], ['maxJsonBytes', 64 * 1048576], ['maxFrameBytes', 16 * 1048576], ['maxResponseBytes', 2 ** 31 - 1]]) if (options[name] !== undefined) bounded(options[name], 1, max, 'INVALID_BYTE_LIMIT')
    let plan
    try { assertContract('PreparedRequest', raw); plan = structuredClone(raw) } catch { fail('INVALID_REQUEST_PLAN') }
    if (plan.transport === 'websocket') fail('WEBSOCKET_NOT_READY')
    if (typeof options.packageId !== 'string' || !/^[a-z][a-z0-9-]{1,47}$/.test(options.packageId)) fail('INVALID_PACKAGE_SCOPE')
    if (options.accountRef !== undefined) {
      try { assertContract('AccountRef', options.accountRef) } catch { fail('INVALID_ACCOUNT_SCOPE') }
      if (options.accountRef.packageId !== options.packageId) fail('ACCOUNT_PACKAGE_MISMATCH')
    }
    if (!Array.isArray(options.permissions?.network)) fail('PACKAGE_ORIGINS_REQUIRED')
    const permissions = new Set(options.permissions.network.map(origin))
    this.#authorize(plan.url, permissions, { privateQuery: options.trustedPrivateQuery === true })
    plan.headers = headers(plan.headers, { plugin: true })
    if (plan.credentialRef && (!this.#withCredential || !options.accountRef)) fail('CREDENTIAL_PORT_NOT_READY')
    if (options.requirements?.signer && !this.#signers.has(options.requirements.signer)) fail('SIGNER_NOT_READY')
    if (plan.credentialRef && !options.credentialBindings?.length && !options.requirements?.signer) fail('CREDENTIAL_BINDING_REQUIRED')
    return { plan, permissions }
  }
  #authorize(value, permissions, { privateQuery = false } = {}) {
    let target
    try { target = new URL(value) } catch { fail('INVALID_TARGET') }
    if (!['http:', 'https:'].includes(target.protocol) || target.username || target.password || target.hash) fail('INVALID_TARGET')
    if (!privateQuery && [...target.searchParams.keys()].some(key => sensitiveQuery.test(key))) fail('PRIVATE_QUERY_DENIED')
    if (!this.#origins.has(target.origin) || !permissions.has(target.origin)) fail('ORIGIN_DENIED')
    return target
  }
  async #draft(plan, target, options, lease, signal) {
    const bodyObject = structuredClone(plan.body), draftHeaders = { ...plan.headers }, url = new URL(target)
    for (const binding of options.credentialBindings ?? []) {
      if (!lease.credential || typeof lease.credential.secrets?.[binding.secret] !== 'string') fail('CREDENTIAL_FIELD_MISSING')
      const value = `${binding.prefix ?? ''}${lease.credential.secrets[binding.secret]}${binding.suffix ?? ''}`
      if (binding.target === 'header') {
        if (typeof binding.name !== 'string' || !binding.name) fail('INVALID_CREDENTIAL_BINDING')
        draftHeaders[binding.name.toLowerCase()] = value
      }
      else if (binding.target === 'query') {
        if (typeof binding.name !== 'string' || !binding.name) fail('INVALID_CREDENTIAL_BINDING')
        url.searchParams.set(binding.name, value)
      } else if (binding.target === 'body') {
        if (!Array.isArray(binding.path) || !binding.path.length || binding.path.some(key => typeof key !== 'string' || !key || ['__proto__', 'prototype', 'constructor'].includes(key))) fail('INVALID_CREDENTIAL_BINDING')
        let cursor = bodyObject
        for (const key of binding.path.slice(0, -1)) {
          if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) fail('INVALID_CREDENTIAL_BINDING')
          cursor[key] ??= {}; cursor = cursor[key]
        }
        if (!cursor || typeof cursor !== 'object' || Array.isArray(cursor)) fail('INVALID_CREDENTIAL_BINDING')
        cursor[binding.path.at(-1)] = value
      } else fail('INVALID_CREDENTIAL_BINDING')
    }
    let body = bodyObject === undefined ? undefined : Buffer.from(JSON.stringify(bodyObject))
    if (options.bodyBytes !== undefined) {
      if (options.credentialBindings?.some(binding => binding.target === 'body') || !(options.bodyBytes instanceof Uint8Array)) fail('INVALID_BODY')
      body = Buffer.from(options.bodyBytes)
    }
    if (body && !draftHeaders['content-type']) draftHeaders['content-type'] = options.bodyBytes === undefined ? 'application/json' : 'application/octet-stream'
    let draft = { url: url.href, method: plan.method, headers: headers(draftHeaders), body }
    if (options.requirements?.signer) {
      try { draft = await waitFor(this.#signers.get(options.requirements.signer)(draft, { accountRef: options.accountRef, credential: lease.credential, credentialRef: plan.credentialRef, signal }), signal) }
      catch { fail('SIGNER_FAILED') }
      if (!draft || draft.method !== plan.method || (draft.body !== undefined && !(draft.body instanceof Uint8Array))) fail('INVALID_SIGNER_RESULT')
      draft.headers = headers(draft.headers)
    }
    if ((draft.body?.byteLength ?? 0) > (options.maxRequestBytes ?? this.maxJsonBytes)) fail('REQUEST_TOO_LARGE')
    return draft
  }
  async #open(plan, permissions, options, lease, signal) {
    const policy = retryPolicy(plan, options, this.maxAttempts)
    const accepted = options.trustedAcceptedStatuses ?? []
    const manual = options.trustedRedirectMode === 'manual'
    if (options.trustedHttpVersion !== undefined && !['1.1', '2'].includes(options.trustedHttpVersion) || options.trustedRedirectMode !== undefined && !manual) fail('INVALID_REQUEST')
    if (!Array.isArray(accepted) || accepted.length > 16 || accepted.some(status => !Number.isInteger(status) || status < 200 || status > 599 || status >= 300 && status < 400 && !manual)) fail('INVALID_REQUEST')
    const maxRedirects = bounded(options.maxRedirects, this.maxRedirects, 20, 'INVALID_REDIRECT_LIMIT', 0)
    const accountNetwork = await waitFor(this.#resolveNetwork(options.accountRef), signal)
    const network = validateNetwork({ ...this.network, ...accountNetwork, ...(options.network ?? {}), tls: { ...this.network.tls, ...accountNetwork?.tls, ...options.network?.tls } })
    const credentialOrigins = new Set((options.credentialOrigins ?? [new URL(plan.url).origin]).map(origin))
    let last
    for (let attempt = 1; attempt <= policy.maxAttempts; attempt++) {
      let current = plan, target = this.#authorize(plan.url, permissions, { privateQuery: options.trustedPrivateQuery === true }), hopOptions = options, response
      try {
        for (let hop = 0; ; hop++) {
          if (signal.aborted) throw safeError(null, signal)
          if (plan.credentialRef && !credentialOrigins.has(target.origin)) fail('CREDENTIAL_ORIGIN_DENIED')
          const draft = await this.#draft(current, target, hopOptions, lease, signal)
          const signedTarget = this.#authorize(draft.url, permissions, { privateQuery: true })
          if (target.protocol === 'https:' && signedTarget.protocol !== 'https:') fail('TLS_DOWNGRADE_DENIED')
          if (plan.credentialRef && !credentialOrigins.has(signedTarget.origin)) fail('CREDENTIAL_ORIGIN_DENIED')
          response = await openResponse(signedTarget, { ...draft, network, environment: this.#environment, signal, httpVersion: options.trustedHttpVersion })
          if (!redirects.has(response.status) || manual) break
          const location = response.headers.location, status = response.status
          response.close(); response = undefined
          if (hop >= maxRedirects) fail('REDIRECT_LIMIT')
          if (!location) fail('INVALID_REDIRECT')
          let nextUrl
          try { nextUrl = new URL(location, signedTarget).href } catch { fail('INVALID_REDIRECT') }
          const next = this.#authorize(nextUrl, permissions)
          if (signedTarget.protocol === 'https:' && next.protocol !== 'https:') fail('TLS_DOWNGRADE_DENIED')
          // Match fetch's method rewriting, but build credentials/signatures anew.
          const rewrite = (status === 303 && !['GET', 'HEAD'].includes(current.method)) || ([301, 302].includes(status) && current.method === 'POST')
          if (rewrite) {
            const nextHeaders = { ...current.headers }
            for (const name of ['content-type', 'content-encoding', 'content-language', 'content-location']) delete nextHeaders[name]
            current = { ...current, method: 'GET', body: undefined, headers: nextHeaders }
            hopOptions = { ...options, bodyBytes: undefined, credentialBindings: options.credentialBindings?.filter(binding => binding.target !== 'body') }
          }
          target = next
        }
        if ((response.status < 200 || response.status >= 300) && !accepted.includes(response.status) && !(manual && redirects.has(response.status))) {
          const retryable = [408, 425, 429].includes(response.status) || response.status >= 500
          const classifiedCode = await httpFailureClassification(response, options.trustedHttpFailure?.classify, options.trustedHttpFailure?.endpointId, signal, options.trustedHttpFailure?.allowText === true)
          throw new TransportError(classifiedCode ?? 'HTTP_STATUS', { status: response.status, retryable })
        }
        return response
      } catch (error) {
        response?.close(); last = safeError(error, signal)
        if (!last.retryable || signal.aborted || attempt === policy.maxAttempts) throw last
        await pause(Math.min(1000, 25 * 2 ** (attempt - 1)), signal)
      }
    }
    throw last
  }

  /** HOST PRIVATE. Headers and bytes can contain private upstream data. */
  async request(raw, options = {}) {
    const { plan, permissions } = this.#plan(raw, options)
    const scope = lifetime(options.signal, options.timeoutMs ?? this.timeoutMs), delivery = deferred(), rawDone = deferred(), completion = deferred(), secrets = []
    let active, internalError, delivered = false, bodyFinished = false
    const abort = () => { active?.close(); rawDone.reject(safeError(null, scope.signal)) }
    scope.signal.addEventListener('abort', abort, { once: true })
    const operation = async (lease = {}) => {
      const revoke = () => scope.controller.abort(new TransportError('CANCELLED'))
      lease.signal?.addEventListener('abort', revoke, { once: true })
      if (lease.signal?.aborted) revoke()
      try {
        secrets.push(...Object.values(lease.credential?.secrets ?? {}))
        active = await this.#open(plan, permissions, options, lease, scope.signal)
        const limit = bounded(options.maxResponseBytes, this.maxResponseBytes, 2 ** 31 - 1, 'INVALID_RESPONSE_LIMIT')
        const iterator = (async function* () {
          let size = 0, normal = false
          try {
            for await (const chunk of active.bytes) {
              if (scope.signal.aborted) throw safeError(null, scope.signal)
              size += chunk.byteLength
              if (size > limit) fail('RESPONSE_TOO_LARGE')
              for (let offset = 0; offset < chunk.byteLength; offset += 64 * 1024) yield chunk.subarray(offset, Math.min(chunk.byteLength, offset + 64 * 1024))
            }
            if (scope.signal.aborted) throw safeError(null, scope.signal)
            normal = true; rawDone.resolve()
            await completion.promise
          } catch (error) { internalError = safeError(error, scope.signal); rawDone.reject(internalError); throw internalError }
          finally {
            bodyFinished = true; active.close()
            if (!normal) rawDone.reject(internalError ?? new TransportError('CANCELLED'))
          }
        })()
        const stop = async () => {
          if (!bodyFinished) scope.controller.abort(new TransportError('CANCELLED'))
          try { await iterator.return() } catch {}
        }
        const body = { [Symbol.asyncIterator]() { return this }, next: (...args) => iterator.next(...args), return: async () => { await stop(); return { done: true, value: undefined } }, cancel: stop, completion: completion.promise }
        const result = { status: active.status, headers: Object.freeze({ ...active.headers }), route: active.route, body, completion: completion.promise, cancel: stop }
        this.#secrets.set(result, secrets); delivered = true; delivery.resolve(result)
        await rawDone.promise
      } catch (error) { internalError = safeError(error, scope.signal); delivery.reject(internalError); throw internalError }
      finally { lease.signal?.removeEventListener('abort', revoke) }
    }
    const tracked = { scope, promise: null }; this.#operations.add(tracked)
    tracked.promise = Promise.resolve().then(() => waitFor(plan.credentialRef
      ? this.#withCredential(options.accountRef, operation, { signal: scope.signal, credentialRef: plan.credentialRef, expectedRevision: options.expectedRevision })
      : operation(), scope.signal)).then(() => completion.resolve(), () => {
      const error = internalError ?? (scope.signal.aborted ? safeError(null, scope.signal) : new TransportError('CREDENTIAL_UNAVAILABLE'))
      delivery.reject(error); completion.reject(error); scope.controller.abort(error)
    }).finally(() => { active?.close(); scope.close(); scope.signal.removeEventListener('abort', abort); this.#operations.delete(tracked) })
    if (scope.signal.aborted) abort()
    return delivery.promise
  }
  async requestJson(plan, options = {}) {
    const response = await this.request(plan, options)
    try { return redact(await readJson(response.body, { maxJsonBytes: options.maxJsonBytes ?? this.maxJsonBytes }), this.#secrets.get(response)) }
    finally { await response.cancel() }
  }

  /** Public event facade. No raw fetch, credential, URL, response header or byte handle escapes. */
  execute(raw, options = {}) {
    const transport = this, controller = new AbortController(), callerSignal = options.signal
    const callerAbort = () => controller.abort(new TransportError('CANCELLED'))
    callerSignal?.addEventListener('abort', callerAbort, { once: true })
    if (callerSignal?.aborted) callerAbort()
    options = { ...options, signal: controller.signal }
    const cleanup = () => callerSignal?.removeEventListener('abort', callerAbort)
    const iterator = (async function* () {
      let sequence = 0, requestId = typeof raw?.requestId === 'string' && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(raw.requestId) ? raw.requestId : 'invalid-request', visible = false, active
      const emit = event => { const value = { requestId, sequence: sequence++, ...event }; assertContract('ExecuteEvent', value); return value }
      let scope
      try {
        const { plan } = transport.#plan(raw, options)
        if (!options.accountRef) fail('INVALID_ACCOUNT_SCOPE')
        if (plan.transport === 'binary') fail('BINARY_REQUIRES_RESOURCE_SINK')
        const wire = options.wire ?? plan.responseProtocol
        const policy = retryPolicy(plan, options, transport.maxAttempts)
        scope = lifetime(options.signal, options.timeoutMs ?? transport.timeoutMs)
        for (let attempt = 1; ; attempt++) {
          const decoder = new WireDecoder(wire, options.accountRef)
          const deferredFinishes = []
          try {
            active = await transport.request(plan, { ...options, signal: scope.signal, retry: { ...options.retry, maxAttempts: 1 } })
            const trusted = options.trustedResponseTransform
            const bytes = trusted ? transformedBytes(active.body, trusted, { signal: scope.signal, requestId, responseProtocol: wire, ...(trusted.model === undefined ? {} : { model: trusted.model }) }) : active.body
            const source = plan.transport === 'sse' ? sse(bytes, { maxFrameBytes: options.maxFrameBytes ?? transport.maxFrameBytes })
              : plan.transport === 'ndjson' ? ndjson(bytes, { maxFrameBytes: options.maxFrameBytes ?? transport.maxFrameBytes })
                : (async function* () { yield await readJson(bytes, { maxJsonBytes: options.maxJsonBytes ?? transport.maxJsonBytes }) })()
            for await (const frame of source) {
              const payload = plan.transport === 'sse' ? (frame.data === '[DONE]' ? frame.data : parseJson(frame.data)) : frame
              if (isContentFilterTerminal(payload, wire, frame.event)) fail('CONTENT_BLOCKED')
              for (const event of decoder.feed(payload, frame.event)) {
                if (event.type === 'finish') { deferredFinishes.push(event); continue }
                const safe = event.type === 'usage' ? event : { ...event, ...(event.payload === undefined ? {} : { payload: redact(event.payload, transport.#secrets.get(active)) }), ...(event.reason === undefined ? {} : { reason: redact(event.reason, transport.#secrets.get(active)) }) }
                if (!visible) { visible = true; yield emit({ type: 'start', payload: { transport: plan.transport, wire } }) }
                yield emit(safe)
              }
            }
            await active.completion
            decoder.end()
            for (const event of deferredFinishes) {
              const reason = wire === 'openai-chat' ? normalizeFinishReason(event.reason) : event.reason
              const normalized = { ...event, reason }
              const safe = { ...normalized, reason: redact(normalized.reason, transport.#secrets.get(active)) }
              if (!visible) { visible = true; yield emit({ type: 'start', payload: { transport: plan.transport, wire } }) }
              yield emit(safe)
            }
            return
          } catch (error) {
            const safe = safeError(error, scope.signal)
            if (visible || !safe.retryable || scope.signal.aborted || attempt >= policy.maxAttempts) throw safe
            await active?.cancel(); active = undefined
            await pause(Math.min(1000, 25 * 2 ** (attempt - 1)), scope.signal)
          } finally { await active?.cancel() }
        }
      } catch (error) {
        const safe = safeError(error, scope?.signal ?? options.signal)
        if (safe.code === 'CANCELLED') yield emit({ type: 'cancelled', reason: 'CANCELLED' })
        else yield emit({ type: 'error', error: publicError(safe, requestId) })
      } finally { cleanup(); scope?.close(); await active?.cancel() }
    })()
    // AsyncGenerator.return() queues behind an outstanding next(). Tear down the
    // request directly first so cancellation never waits for another byte.
    return {
      [Symbol.asyncIterator]() { return this },
      next: async (...args) => { const result = await iterator.next(...args); if (result.done) cleanup(); return result },
      return: async () => { callerAbort(); cleanup(); return iterator.return() },
      throw: async error => { callerAbort(); cleanup(); return iterator.throw(error) },
      cancel: () => { callerAbort(); cleanup() },
    }
  }
  stats() { return { active: this.#operations.size, closed: this.#closed } }
  async shutdown() {
    this.#closed = true
    const pending = [...this.#operations]
    for (const item of pending) item.scope.controller.abort(new TransportError('CANCELLED'))
    await Promise.all(pending.map(item => item.promise))
  }
}
export const createTransport = options => new NativeTransport(options)
