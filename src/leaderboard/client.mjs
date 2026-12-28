/** Only the host speaks to the leaderboard. Never forward transport errors. */
import https from 'node:https'
import { parseRetryAfterMs } from '../accounts/core/upstream-signals.js'
import { loadEacRootCa } from '../eac.js'
import { isPreviousEngine, isPreviousProvider } from '../eac-compat.js'
import { LEADERBOARD_PERIODS } from './time.mjs'

export const DEFAULT_LEADERBOARD_ENDPOINT = 'https://64.178.100.105/leaderboard'
const OFFICIAL_ORIGIN = new URL(DEFAULT_LEADERBOARD_ENDPOINT).origin
export const isLoopback = url => ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
const ERRORS = Object.freeze({
  INVALID: [400, 'Invalid leaderboard request'],
  UNAUTHORIZED: [401, 'Sign in to the leaderboard'],
  FORBIDDEN: [403, 'Leaderboard access denied'],
  NOT_FOUND: [404, 'Leaderboard resource not found'],
  CONFLICT: [409, 'Leaderboard state changed'],
  RATE_LIMITED: [429, 'Please try again later'],
  UNAVAILABLE: [503, 'Leaderboard unavailable'],
})

export class LeaderboardError extends Error {
  constructor(code, message) {
    const [status, fallback] = ERRORS[code]
    super(code === 'UNAVAILABLE' ? fallback : message || fallback)
    this.code = code
    this.status = status
  }
}

export function codeForStatus(status) {
  if ([400, 413, 415, 422].includes(status)) return 'INVALID'
  if (status === 410) return 'NOT_FOUND'
  return Object.keys(ERRORS).find(key => ERRORS[key][0] === status) ?? 'UNAVAILABLE'
}

const address = /[a-z][\w+.-]*:\/\/|(?:\d{1,3}\.){3}\d{1,3}|::|\b[\w.-]+\.(?:internal|local|lan|com|net|org|io)\b|[\w.-]+:\d{2,5}\b/i
const diagnostic = /\b(?:localhost|proxy|socks\d*|authorization|bearer|upstream|provider|endpoint|econn\w*)\b|(?:token|device[_ -]?code|github[_ -]?id|avatar|email)\s*[:=]/i
const credential = /(?:^|[^a-z0-9])sk-|gh[pousr]_|github_pat_|bearer\s/i
const internalName = /sub2api|openrouter|^(?:deepseek|openai|anthropic|google|groq|siliconflow)$/i

export function sensitiveText(text, ...secrets) {
  if (typeof text !== 'string' || text.length > 1024) return true
  text = text.replace(/[\u200d\ufe0e\ufe0f]/g, '')
  if (/[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(text)) return true
  if (secrets.some(secret => secret && text.includes(secret))) return true
  if (credential.test(text) || internalName.test(text.trim()) || address.test(text) || /[\w.+-]+@[\w.-]+/.test(text)) return true
  return text.toLowerCase().split(/[^a-z0-9]+/).some(isPreviousEngine) || isPreviousProvider(text.toLowerCase())
}

function retrySeconds(payload, headers) {
  const header = headers?.get?.('retry-after') ?? headers?.['retry-after']
  let delay = parseRetryAfterMs(header)
  for (const value of [payload?.error?.retryAfter, payload?.retryAfter]) {
    if (typeof value !== 'number' && !(typeof value === 'string' && /^\d{1,9}$/.test(value))) continue
    const ms = parseRetryAfterMs(value)
    if (ms !== undefined) delay = Math.max(delay ?? 0, ms)
  }
  return delay === undefined ? undefined : Math.ceil(delay / 1000)
}

function failure(payload, status, token, deviceCode, headers) {
  const error = payload?.error
  const recognized = typeof error?.code === 'string' && Object.hasOwn(ERRORS, error.code)
  const code = status === 401 || status === 429 ? codeForStatus(status) : recognized ? error.code : codeForStatus(status)
  const message = error?.message
  // Only intentional API messages are displayable, never raw bodies or diagnostics.
  const safe = code !== 'UNAVAILABLE' && recognized && error.code === code && typeof message === 'string' && message.length <= 1024
    && !diagnostic.test(message) && !/[A-Za-z0-9_-]{32,}/.test(message) && !sensitiveText(message, token, deviceCode)
  const result = new LeaderboardError(code, safe ? message : undefined)
  if (code === 'RATE_LIMITED') result.retryAfter = retrySeconds(payload, headers)
  return result
}

/** Scope the fingerprint-checked private root to the official HTTPS origin. */
function leaderboardFetch(target, init) {
  if (target.protocol === 'http:') return fetch(target, init)
  return new Promise((resolve, reject) => {
    const request = https.request(target, {
      method: init.method,
      ...(target.origin === OFFICIAL_ORIGIN ? { ca: loadEacRootCa() } : {}),
      rejectUnauthorized: true,
      headers: {
        ...init.headers,
        ...(init.body === undefined ? {} : { 'content-length': Buffer.byteLength(init.body) }),
      },
      signal: init.signal,
    }, response => {
      const status = response.statusCode
      resolve({
        status, ok: status >= 200 && status < 300, headers: response.headers,
        async text() {
          const chunks = []
          let size = 0
          for await (const chunk of response) {
            size += chunk.length
            if (size > 1024 * 1024) throw new LeaderboardError('UNAVAILABLE')
            chunks.push(chunk)
          }
          return Buffer.concat(chunks).toString('utf8')
        },
      })
    })
    request.on('error', reject)
    request.end(init.body)
  })
}

export function normalizeEndpoint(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (raw === '') return DEFAULT_LEADERBOARD_ENDPOINT
  let url
  try { url = new URL(raw) } catch { throw new LeaderboardError('INVALID') }
  if (url.username || url.password || url.search || url.hash ||
      (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLoopback(url)))) {
    throw new LeaderboardError('INVALID')
  }
  return url.href.replace(/\/+$/, '')
}

export function validToken(token) {
  return typeof token === 'string' && token.length <= 4096 && /^[A-Za-z0-9._~+/-]{1,4096}=*$/.test(token)
}

export function validateQuery(period, kind = 'users', limit = 100) {
  if (!LEADERBOARD_PERIODS.includes(period) || kind !== 'users' || !Number.isInteger(limit) || limit < 1 || limit > 100) {
    throw new LeaderboardError('INVALID', 'Invalid leaderboard period, kind or limit')
  }
}

export function createLeaderboardClient({ endpoint, fetch = leaderboardFetch, timeoutMs = 20_000 } = {}) {
  const base = normalizeEndpoint(endpoint)
  async function request(path, { method = 'GET', token, body } = {}) {
    const device = path === 'v1/auth/device/start' || path === 'v1/auth/device/poll'
    if (!device && !validToken(token)) throw new LeaderboardError('UNAUTHORIZED')
    let response
    try {
      response = await fetch(new URL(path, base + '/'), {
        method,
        redirect: 'error',
        headers: {
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(device ? {} : { authorization: 'Bearer ' + token }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch {
      throw new LeaderboardError('UNAVAILABLE')
    }
    let payload
    try {
      const text = await response.text()
      if (text) payload = JSON.parse(text)
    } catch { /* An unreadable 401 still revokes the session. */ }
    if (response.status === 429 && retrySeconds(payload, response.headers) !== undefined) {
      throw failure(payload, 429, token, body?.deviceCode, response.headers)
    }
    if (response.status === 401 || payload?.error?.code === 'UNAUTHORIZED') {
      throw failure(payload, 401, token, body?.deviceCode)
    }
    if (path === 'v1/auth/device/poll' && (payload?.status === 'slow_down' || payload?.error === 'slow_down'
        || payload?.error?.code === 'slow_down' || payload?.error?.code === 'SLOW_DOWN')) {
      return { status: 'slow_down', interval: payload.interval ?? payload.error?.interval }
    }
    if (!response.ok || payload?.error) throw failure(payload, response.status, token, body?.deviceCode, response.headers)
    if (response.status === 204) return
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new LeaderboardError('UNAVAILABLE')
    return payload
  }

  return {
    endpoint: base,
    deviceStart: () => request('v1/auth/device/start', { method: 'POST', body: {} }),
    devicePoll: deviceCode => request('v1/auth/device/poll', { method: 'POST', body: { deviceCode } }),
    me: token => request('v1/me', { token }),
    patchMe: (token, patch) => request('v1/me', { method: 'PATCH', token, body: patch }),
    deleteMe: token => request('v1/me', { method: 'DELETE', token }),
    logout: token => request('v1/auth/logout', { method: 'POST', token, body: {} }),
    async leaderboard(token, period, limit = 100) {
      validateQuery(period, 'users', limit)
      return request(`v1/leaderboard?period=${period}&kind=users&limit=${limit}`, { token })
    },
    overview: token => request('v1/overview', { token }),
    async myRank(token, period) {
      validateQuery(period)
      return request(`v1/me/rank?period=${period}`, { token })
    },
  }
}
