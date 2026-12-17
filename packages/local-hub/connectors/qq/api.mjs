import { ConnectorError, idString, reject } from '../contracts.mjs'
import { delay, readJson, realTimers, retryAfter, safeError } from './util.mjs'

export const QQ_API_ORIGIN = 'https://api.bot.qq.com'
export function platformError(response, body, clock) {
  const code = Number(body?.err_code ?? body?.code ?? 0)
  if (response.status >= 200 && response.status < 300 && code === 0) return null
  if (response.status >= 200 && response.status < 300 && (body?.message_audit?.audit_id || body?.data?.message_audit?.audit_id)) return null
  const detail = { status: response.status, platformCode: code || null, retryAfterMs: retryAfter(response, clock) }
  if (code === 100016) return new ConnectorError('AUTH_INVALID', detail)
  if (code === 100007) return new ConnectorError('BOT_UNAVAILABLE', detail)
  if (response.status === 429 || [100001, 50002].includes(code)) return new ConnectorError('RATE_LIMITED', detail)
  if (response.status === 401 || code === 11244) return new ConnectorError('AUTH_FAILED', detail)
  if (response.status === 403) return new ConnectorError('PERMISSION', detail)
  if (code === 40007) return new ConnectorError('STREAM_PREFIX', detail)
  if ([304103, 40034005, 40034026].includes(code)) return new ConnectorError('DEADLINE', detail)
  if ([304004, 304064].includes(code)) return new ConnectorError('PERMISSION', detail)
  if (response.status >= 500) return new ConnectorError('TRANSPORT', detail)
  return new ConnectorError('REJECTED', detail)
}

export function createTokenManager({ secrets, credentialRef, fetch: fetchPort, signal, clock = Date.now, random = Math.random, timers = realTimers, onError = () => {}, origin = QQ_API_ORIGIN }) {
  let value = null, flight = null, refreshTimer = null, closed = false
  function schedule() {
    timers.clear(refreshTimer)
    if (closed || !value) return
    refreshTimer = timers.set(() => { refreshTimer = null; get(true).catch(onError) }, Math.max(100, value.refreshAt - clock()))
    refreshTimer?.unref?.()
  }
  async function refresh() {
    if (!secrets?.withCredential || !fetchPort) reject('NOT_READY')
    try {
      const next = await secrets.withCredential(credentialRef, async credentials => {
        if (!idString(credentials?.appId) || typeof credentials?.clientSecret !== 'string' || !credentials.clientSecret || credentials.clientSecret.length > 4096) reject('AUTH_INVALID')
        const response = await fetchPort(`${origin}/app/getAppAccessToken`, {
          method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error',
          body: JSON.stringify({ appId: credentials.appId, clientSecret: credentials.clientSecret }),
          signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(15_000)]) : AbortSignal.timeout(15_000),
        })
        const body = await readJson(response, 64 * 1024)
        const error = platformError(response, body, clock)
        if (error) throw error
        const seconds = Number(body.expires_in)
        if (!idString(body.access_token) || !Number.isSafeInteger(seconds) || seconds < 1 || seconds > 86400) reject('AUTH_FAILED')
        const expiresAt = clock() + seconds * 1000
        return { accessToken: body.access_token, appId: credentials.appId, expiresAt,
          refreshAt: expiresAt - Math.min(45_000, seconds * 500) + Math.floor(random() * Math.min(5000, seconds * 50)) }
      })
      signal?.throwIfAborted()
      if (closed) reject('CLOSED')
      value = next
      schedule()
      return value.accessToken
    } catch (error) { throw safeError(error) }
  }
  function get(force = false) {
    if (closed) return Promise.reject(new ConnectorError('CLOSED'))
    if (!force && value && clock() < value.refreshAt) return Promise.resolve(value.accessToken)
    if (!flight) flight = refresh().finally(() => { flight = null })
    return flight
  }
  return {
    get,
    invalidate(token) { if (value?.accessToken === token) value.refreshAt = 0 },
    appId: () => value?.appId ?? null,
    close() { closed = true; value = null; timers.clear(refreshTimer) },
  }
}

export function createQqApi({ fetch: fetchPort, tokens, signal, clock = Date.now, origin = QQ_API_ORIGIN }) {
  if (!fetchPort || !tokens) reject('NOT_READY')
  return {
    async request(method, path, body, { signal: actionSignal = signal } = {}) {
      if (!/^\/(?:gateway\/bot|v2\/(?:users|groups)\/[^/?#]+\/(?:messages|stream_messages|files|upload_prepare|upload_part_finish)|channels\/[^/?#]+\/messages|dms\/[^/?#]+\/messages)$/.test(path)) reject('INVALID_INPUT')
      for (let authAttempt = 0; authAttempt < 2; authAttempt++) {
        const token = await tokens.get()
        actionSignal?.throwIfAborted()
        let response, parsed
        try {
          response = await fetchPort(`${origin}${path}`, { method, redirect: 'error',
            headers: { authorization: `QQBot ${token}`, ...(body ? { 'content-type': 'application/json' } : {}) },
            ...(body ? { body: JSON.stringify(body) } : {}),
            signal: actionSignal ? AbortSignal.any([actionSignal, AbortSignal.timeout(30_000)]) : AbortSignal.timeout(30_000),
          })
          parsed = await readJson(response)
        } catch (error) { throw safeError(error) }
        const error = platformError(response, parsed, clock)
        if (!error) return parsed
        if (error.code === 'AUTH_FAILED' && authAttempt === 0) { tokens.invalidate(token); await tokens.get(); continue }
        throw error
      }
      reject('AUTH_FAILED')
    },
  }
}

export async function boundedRetry(operation, { signal, deadline, clock = Date.now, timers = realTimers, attempts = 3, onRetry = () => {} }) {
  for (let i = 0; i < attempts; i++) {
    signal?.throwIfAborted()
    if (clock() >= deadline) reject('DEADLINE')
    try { return await operation() }
    catch (error) {
      // Ambiguous transport sends belong to the outbox; only explicit throttles retry here.
      if (error.code !== 'RATE_LIMITED' || i + 1 >= attempts) throw error
      const ms = Math.max(100, Math.min(60_000, error.retryAfterMs || 1000))
      if (clock() + ms >= deadline) reject('DEADLINE')
      onRetry(error)
      await delay(ms, signal, timers)
    }
  }
}
