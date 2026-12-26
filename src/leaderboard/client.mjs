/**
 * Wire client for the hosted leaderboard. The host is the only caller; the
 * session token is passed explicitly and never embedded in a URL or message.
 */

import https from 'node:https'
import tls from 'node:tls'
import { loadEacRootCa } from '../eac.js'

export const DEFAULT_LEADERBOARD_ENDPOINT = 'https://64.178.100.105/leaderboard'

const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])
// The public leaderboard rides the same private Caddy root as the EAC gateway
// and the feedback collector. Only these official hosts bypass the public trust
// store; a self-hosted endpoint keeps the platform's normal CA validation.
const PINNED_HOSTS = new Set(['64.178.100.105', '202.189.51.40'])
let pinnedTrust

function pinnedTrustList() {
  pinnedTrust ??= [...tls.rootCertificates, loadEacRootCa()]
  return pinnedTrust
}

/** A fetch-shaped request over `node:https` so the pinned CA can be supplied. */
function pinnedRequest(target, init = {}) {
  return new Promise((resolve, reject) => {
    const body = init.body === undefined ? undefined : String(init.body)
    const request = https.request({
      hostname: target.hostname,
      port: target.port || 443,
      path: `${target.pathname}${target.search}`,
      method: init.method ?? 'GET',
      ca: pinnedTrustList(),
      headers: {
        ...(init.headers ?? {}),
        ...(body === undefined ? {} : { 'content-length': Buffer.byteLength(body) }),
      },
      signal: init.signal,
    }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(Buffer.from(chunk)))
      response.on('error', reject)
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({
          ok: response.statusCode >= 200 && response.statusCode < 300,
          status: response.statusCode,
          text: async () => text,
        })
      })
    })
    request.on('error', reject)
    if (body !== undefined) request.write(body)
    request.end()
  })
}

function leaderboardFetch(url, init) {
  let target
  try { target = new URL(url) } catch { return fetch(url, init) }
  return PINNED_HOSTS.has(target.hostname) ? pinnedRequest(target, init) : fetch(url, init)
}

export function normalizeEndpoint(value) {
  const raw = typeof value === 'string' ? value.trim() : ''
  if (raw === '') return DEFAULT_LEADERBOARD_ENDPOINT
  let url
  try { url = new URL(raw) } catch { throw Object.assign(new Error('leaderboard endpoint is not a URL'), { code: 'LEADERBOARD_ENDPOINT_INVALID' }) }
  if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
    throw Object.assign(new Error('leaderboard endpoint must be an http(s) URL without credentials'), { code: 'LEADERBOARD_ENDPOINT_INVALID' })
  }
  if (url.protocol === 'http:' && !LOOPBACK.has(url.hostname.toLowerCase())) {
    throw Object.assign(new Error('leaderboard sessions require HTTPS outside loopback'), { code: 'LEADERBOARD_ENDPOINT_INSECURE' })
  }
  url.hash = ''
  url.search = ''
  if (!url.pathname.endsWith('/')) url.pathname += '/'
  return url.href.replace(/\/+$/, '')
}

function failure(payload, status) {
  const code = typeof payload?.error?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(payload.error.code)
    ? payload.error.code : status === 401 ? 'UNAUTHORIZED' : status === 403 ? 'FORBIDDEN'
      : status === 409 ? 'CONFLICT' : status === 429 ? 'RATE_LIMITED' : `HTTP_${status}`
  const message = typeof payload?.error?.message === 'string' ? payload.error.message.slice(0, 300) : `leaderboard HTTP ${status}`
  return Object.assign(new Error(message), { code, status })
}

export function createLeaderboardClient({ endpoint, fetch = leaderboardFetch, timeoutMs = 20_000 } = {}) {
  const base = normalizeEndpoint(endpoint)
  async function request(path, { method = 'GET', token, body } = {}) {
    const url = new URL(String(path).replace(/^\/+/, ''), `${base}/`)
    let response
    try {
      response = await fetch(url, {
        method,
        redirect: 'error',
        headers: {
          accept: 'application/json',
          ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal: AbortSignal.timeout(timeoutMs),
      })
    } catch (error) {
      throw Object.assign(new Error(error?.name === 'TimeoutError' ? 'leaderboard timed out' : 'leaderboard unreachable'), {
        code: error?.name === 'TimeoutError' ? 'LEADERBOARD_TIMEOUT' : 'LEADERBOARD_UNREACHABLE',
        cause: error,
      })
    }
    const text = await response.text().catch(() => '')
    let payload
    try { payload = text === '' ? {} : JSON.parse(text) } catch { payload = {} }
    if (!response.ok) throw failure(payload, response.status)
    return payload
  }

  return {
    endpoint: base,
    health: () => request('health'),
    deviceStart: () => request('v1/auth/device/start', { method: 'POST', body: {} }),
    devicePoll: deviceCode => request('v1/auth/device/poll', { method: 'POST', body: { deviceCode } }),
    me: token => request('v1/me', { token }),
    patchMe: (token, patch) => request('v1/me', { method: 'PATCH', token, body: patch }),
    deleteMe: token => request('v1/me', { method: 'DELETE', token }),
    logout: token => request('v1/auth/logout', { method: 'POST', token, body: {} }),
    leaderboard: period => request(`v1/leaderboard?period=${encodeURIComponent(period)}&limit=100`),
    overview: () => request('v1/overview'),
    myRank: (token, period) => request(`v1/me/rank?period=${encodeURIComponent(period)}`, { token }),
  }
}
