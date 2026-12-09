type Translator = ((key: string) => string) & {
  format(key: string, values: { status: number }): string
}

export type ManagementTransportOptions = {
  locale: string
  t: Translator
  body?: unknown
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
      if (/^(?:credentials|key|apiKey|bootstrapToken|secret|token|accessToken|refreshToken)$/i.test(key)) collect(entry)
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
  const timeout = AbortSignal.timeout(options.timeoutMs ?? 30000)
  const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
  signal.throwIfAborted()
  let response: Response
  try {
    response = await (options.fetch ?? globalThis.fetch)(url, {
      method: body === undefined ? 'GET' : 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      headers: { 'x-ofm-lang': locale, ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal,
    })
  } catch (reason) {
    signal.throwIfAborted()
    throw new Error(redact(reason instanceof Error ? reason.message : t('manage.failed'), body, t('manage.redacted')))
  }
  signal.throwIfAborted()
  const failure = (message: string) => {
    const error = Object.assign(new Error(redact(message, body, t('manage.redacted'))), { status: response.status })
    if (response.status === 401 && options.signOutOn401 !== false) options.onUnauthorized?.(error)
    return error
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
    throw failure(typeof reason === 'string' ? reason : t.format('manage.requestFailed', { status: response.status }))
  }
  return value as T
}
