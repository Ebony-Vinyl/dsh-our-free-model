type Translator = ((key: string) => string) & {
  format(key: string, values: { status: number }): string
}

export type ManagementTransportOptions = {
  locale: string
  t: Translator
  body?: unknown
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE'
  responseType?: 'json' | 'blob' | 'stream'
  headers?: { Accept?: string; 'Last-Event-ID'?: string }
  sessionOnly401?: boolean
  signal?: AbortSignal
  timeoutMs?: number
  signOutOn401?: boolean
  rejectBusinessEnvelope?: boolean
  onUnauthorized?: (error: Error & { status: number }) => void
  fetch?: typeof globalThis.fetch
}

function redact(message: string, body: unknown, marker: string): string {
  const submitted = new Set<string>()
  const collect = (value: unknown) => {
    if (typeof value === 'string' && value) submitted.add(value)
    else if (value && typeof value === 'object') Object.values(value).forEach(collect)
  }
  const inspect = (value: unknown) => {
    if (!value || typeof value !== 'object') return
    for (const [key, entry] of Object.entries(value)) {
      if (/^(?:credentials|key|apiKey|bootstrapToken|secret|clientSecret|appSecret|token|accessToken|refreshToken)$/i.test(key)) collect(entry)
      else inspect(entry)
    }
  }
  inspect(body)
  for (const value of [...submitted].sort((left, right) => right.length - left.length)) {
    message = message.split(value).join(marker)
  }
  return message.replace(/\b(?:sk-|AIza|Bearer\s+)[\w.-]{8,}/gi, marker)
}

export async function managementTransport<T>(url: string, options: ManagementTransportOptions): Promise<T> {
  const { body, locale, t } = options
  const method = options.method ?? (body === undefined ? 'GET' : 'POST')
  if ((method === 'GET' && body !== undefined) || (method !== 'GET' && body === undefined)) throw Object.assign(new Error(t('manage.failed')), { code: 'LH_INVALID_INPUT' })
  options.signal?.throwIfAborted()
  const multipart = typeof FormData !== 'undefined' && body instanceof FormData
  // A stream's deadline covers connection only. Its body remains owned by the
  // caller's AbortSignal, so a healthy SSE/PCM stream is not killed after 30s.
  const streamTimeout = options.responseType === 'stream' ? new AbortController() : null
  const connectTimer = streamTimeout ? setTimeout(() => streamTimeout.abort(new DOMException('Connection timed out', 'TimeoutError')), options.timeoutMs ?? 30000) : undefined
  const timeout = streamTimeout?.signal ?? AbortSignal.timeout(options.timeoutMs ?? 30000)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  signal.throwIfAborted()
  let response: Response
  try {
    response = await (options.fetch ?? globalThis.fetch)(url, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { ...options.headers, 'x-ofm-lang': locale, ...(body === undefined || multipart ? {} : { 'content-type': 'application/json' }) },
      body: multipart ? body : body === undefined ? undefined : JSON.stringify(body),
      signal,
    })
  } catch (reason) {
    signal.throwIfAborted()
    throw new Error(redact(reason instanceof Error ? reason.message : t('manage.failed'), body, t('manage.redacted')))
  } finally {
    if (connectTimer !== undefined) clearTimeout(connectTimer)
  }
  signal.throwIfAborted()
  const failure = (message: string, code?: string, details?: unknown, retrySeconds?: unknown) => {
    const error = Object.assign(new Error(redact(message, body, t('manage.redacted'))), { status: response.status })
    if (code) Object.assign(error, { code })
    if (details && typeof details === 'object' && !Array.isArray(details)) Object.assign(error, { details })
    const retryAfter = response.headers.get('Retry-After')
    if (code === 'upstream_rate_limited' && retryAfter) Object.assign(error, { retryAfter })
    else if (Number.isSafeInteger(retrySeconds) && Number(retrySeconds) >= 0) Object.assign(error, { retryAfter: retrySeconds })
    if (response.status === 401 && options.signOutOn401 !== false
      && (!options.sessionOnly401 || code === 'management_unauthenticated' || code === undefined)) options.onUnauthorized?.(error)
    return error
  }
  if (response.ok && options.responseType === 'stream') return response as T
  if (response.ok && options.responseType === 'blob') {
    const blob = await response.blob()
    signal.throwIfAborted()
    return blob as T
  }
  let value
  try { value = await response.json() }
  catch {
    signal.throwIfAborted()
    throw failure(t.format('manage.invalidResponse', { status: response.status }))
  }
  signal.throwIfAborted()
  if (!response.ok || (options.rejectBusinessEnvelope !== false && value?.ok === false)) {
    const reason = value?.error?.message ?? value?.error ?? value?.message
    const code = value?.code ?? value?.error?.code
    const details = value?.error?.details ?? value?.details
    throw failure(typeof reason === 'string' ? reason : t.format('manage.requestFailed', { status: response.status }),
      typeof code === 'string' ? code : undefined, details, value?.error?.retryAfter)
  }
  return value as T
}
