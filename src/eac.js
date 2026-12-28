import { listingRows } from './model-metadata.js'
/**
 * Outbound wire for the co-paid lane.
 *
 * Two lane modes, decided by the credential the sealed store hands over:
 *
 * - `direct` — one bearer credential, straight to the relay.
 * - `worker` — a signing gateway in front of the relay carries the real
 *   credential in its own environment; requests here carry no secret at all,
 *   only an HMAC-SHA256 signature over `timestamp \n METHOD \n path \n
 *   sha256(body)` under the seal's shared signing secret, plus the timestamp
 *   for the gateway's replay window. A seal extracted from this package is
 *   therefore an indirect entry the gateway can revoke (rotate its accepted
 *   secrets), not the credential itself.
 *
 * The credential material arrives per call from `src/vault.js` and lives only
 * inside the call frame that builds the headers; nothing here logs it, caches
 * it, or names it in an error. Every failure is classified into the same
 * harness-neutral codes the free lane uses, with the endpoint and every secret
 * absent from every message.
 *
 * @module src/eac.js
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import https from 'node:https'
import http from 'node:http'
import path from 'node:path'
import tls from 'node:tls'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { Readable } from 'node:stream'
// Web-stream adapter: http.js's readHead/readSse speak getReader(), so the
// node:http response is converted into a proper WHATWG ReadableStream.
import { ReadableStream } from 'node:stream/web'
import { CODE, STAR_REQUIRED_MESSAGE, UpstreamError, classifyFailure, classifyStreamFailure, readHead, readSse, replayStream, sniffBody, transportCause } from './http.js'
import { readEacUser } from './eac-user.js'
import { parseRetryAfterMs } from './accounts/core/upstream-signals.js'
import { egressOutlet, openTunnel } from './egress.js'

const LISTING_TIMEOUT_MS = 15000
/** The idle deadline when nothing overrides it (issue #433: it is the lane's only bound). */
export const DEFAULT_TURN_TIMEOUT_MS = 300000
/** A zero/negative deadline would fail every turn instantly; one second is the floor. */
export const MIN_TURN_TIMEOUT_MS = 1000

/**
 * The turn's idle deadline, in milliseconds.
 *
 * The lane has no fixed cutoff any more, so this deadline is the *only* bound
 * on a stalled turn (issue #433). It used to be a bare constant: a user on a
 * slow upstream could only see "no progress for 300s" with no way to widen it,
 * and a test could only prove the timeout by waiting the full five minutes.
 *
 * `DSH_EAC_TURN_TIMEOUT_MS` overrides it. Anything unparsable, non-finite or
 * non-positive falls back to the default rather than disabling the bound, and
 * a positive value is clamped to at least {@link MIN_TURN_TIMEOUT_MS} so a
 * stray small number cannot make every turn expire before the first byte.
 */
export function resolveTurnTimeoutMs(raw = process.env.DSH_EAC_TURN_TIMEOUT_MS) {
  if (raw === undefined || raw === null || String(raw).trim() === '') return DEFAULT_TURN_TIMEOUT_MS
  const parsed = Number(raw)
  if (!Number.isFinite(parsed) || parsed <= 0) return DEFAULT_TURN_TIMEOUT_MS
  return Math.max(MIN_TURN_TIMEOUT_MS, Math.floor(parsed))
}

/**
 * The private root Caddy issued for the replacement gateway. The endpoint is
 * an IP literal, so there is no public name or public chain to validate; this
 * one root is the trust anchor, and the leaf is still verified against it.
 *
 * Kept as a request option (`ca`) rather than `NODE_EXTRA_CA_CERTS`: the
 * environment variable is process-wide and would also relax the free lane and
 * every other TLS client, while this anchor belongs to the EAC gateway alone.
 * Passing `ca` replaces Node's default public root list for this request, so
 * the pinned root is appended to `tls.rootCertificates` — the old public
 * endpoint keeps working through the transition, and a private root is still
 * the only addition.
 *
 * The PEM lives here rather than in a new shipped `assets/` file: the release
 * set is at 80 files, and the 1.3.1 / 2.5.9 upgraders reject a manifest above
 * 80 (`MAX_FILES`); one extra file would strand those installs. Embedding also
 * keeps every distribution mode (npm tarball, standalone ZIP, desktop
 * resources) from silently omitting the anchor.
 */
const EAC_ROOT_CA_PEM = `-----BEGIN CERTIFICATE-----
MIIBpDCCAUqgAwIBAgIRAJqZlwxvOJsdnT8seZoNg/IwCgYIKoZIzj0EAwIwMDEu
MCwGA1UEAxMlQ2FkZHkgTG9jYWwgQXV0aG9yaXR5IC0gMjAyNiBFQ0MgUm9vdDAe
Fw0yNjExMjUxMjE1MjVaFw0zNjEwMDMxMjE1MjVaMDAxLjAsBgNVBAMTJUNhZGR5
IExvY2FsIEF1dGhvcml0eSAtIDIwMjYgRUNDIFJvb3QwWTATBgcqhkjOPQIBBggq
hkjOPQMBBwNCAAR0vIplyzGyjBLXAWVjQk1CWI2iVLExQqAHa1+AsiEndtUhnJM8
mtJHTvaHdA23MJiSiY3WWsbp2tDLNRSux9hPo0UwQzAOBgNVHQ8BAf8EBAMCAQYw
EgYDVR0TAQH/BAgwBgEB/wIBATAdBgNVHQ4EFgQUUdX/Tfmu61OZYLo2WUKapbAQ
pdcwCgYIKoZIzj0EAwIDSAAwRQIgB1EAFZem1xf2xoFw5f19GJtap/agoZQsNC/L
3Pse5e4CIQDTx8T7LyzxgXuVoFpMeEWPzC+QnxpU/1VHXOwitGmMIQ==
-----END CERTIFICATE-----
`
const EAC_ROOT_CA_FINGERPRINT256 = '9B:68:F3:19:32:19:0F:93:29:27:6E:86:9D:52:9F:BB:18:08:AA:E4:E5:A7:A0:A7:FB:83:15:81:94:88:6D:28'
let eacRootCa

/**
 * Read and pin the shipped root CA. Missing, unreadable, non-CA or
 * fingerprint-mismatched material is a hard failure: the lane must not fall
 * back to the public trust store, and it must never trust a leaf certificate.
 *
 * Exported so the offline suite can exercise the failure paths without a
 * network or a real certificate rotation.
 */
export function loadEacRootCa(file) {
  let bytes
  if (file === undefined) {
    if (EAC_ROOT_CA_PEM.trim() === '') throw new UpstreamError('EAC trust store missing: the embedded root CA is empty; refusing to connect to the EAC gateway', CODE.transport)
    bytes = Buffer.from(EAC_ROOT_CA_PEM, 'utf8')
  } else {
    try { bytes = fs.readFileSync(file) } catch {
      throw new UpstreamError('EAC trust store missing: the supplied root CA is unreadable; refusing to connect to the EAC gateway', CODE.transport)
    }
  }
  let certificate
  try { certificate = new crypto.X509Certificate(bytes) } catch {
    throw new UpstreamError(`EAC trust store invalid: the ${file === undefined ? 'embedded' : 'supplied'} root CA is not a PEM certificate`, CODE.transport)
  }
  if (certificate.ca !== true) {
    throw new UpstreamError('EAC trust store invalid: the shipped certificate is a leaf, not a root CA', CODE.transport)
  }
  if (certificate.fingerprint256.toUpperCase() !== EAC_ROOT_CA_FINGERPRINT256) {
    throw new UpstreamError('EAC trust store rejected: the shipped root CA fingerprint does not match the pinned value', CODE.transport)
  }
  return bytes
}

function eacTrustCa() {
  eacRootCa ??= loadEacRootCa()
  return [...tls.rootCertificates, eacRootCa]
}

/**
 * Test seam: the offline suite drives this lane through a fetch-shaped stub
 * (it must not reach the network). Production code never touches it — the
 * whole point of laneFetch is that nothing else in the process can intercept
 * the signed bytes. Assignment is module-private by convention, exactly like
 * the free lane's upstream override.
 */
export const lane = { fetch: null, proxy: undefined }

let windowsProxy
let windowsProxyAt = 0
const eacSettings = new Set()

export function setEacSettingsReader(read) {
  eacSettings.add(read)
  return () => eacSettings.delete(read)
}

export function validateEacEgress(patch, previous = {}) {
  const invalid = () => Object.assign(new Error('EAC outlet needs a valid HTTP, HTTPS, SOCKS5 or SOCKS5H proxy address'), { statusCode: 422, code: 'EAC_EGRESS_INVALID' })
  if (patch === null || typeof patch !== 'object' || Array.isArray(patch)
    || Object.keys(patch).some(key => !['enabled', 'mode', 'url'].includes(key))) throw invalid()
  if (patch.enabled !== undefined && typeof patch.enabled !== 'boolean'
    || patch.mode !== undefined && !['client', 'subscription'].includes(patch.mode)
    || patch.url !== undefined && (typeof patch.url !== 'string' || patch.url.length > 2048)) throw invalid()
  const next = { ...previous, ...patch }
  if (patch.url !== undefined) next.url = patch.url.trim()
  if (next.enabled === true && !next.url) throw invalid()
  if (next.url) {
    try {
      const parsed = new URL(next.url)
      const client = next.mode === 'client'
      if (!(client ? ['http:', 'https:', 'socks5:', 'socks5h:'] : ['http:', 'https:']).includes(parsed.protocol) || !parsed.hostname
        || client && (parsed.pathname && parsed.pathname !== '/' || parsed.search || parsed.hash)) throw invalid()
      if (client) {
        decodeURIComponent(parsed.username)
        decodeURIComponent(parsed.password)
      }
    } catch { throw invalid() }
  }
  return next
}

function proxyBypassed(target, patterns, windows = false) {
  const hostname = target.hostname.toLowerCase()
  const port = target.port || (target.protocol === 'https:' ? '443' : '80')
  return String(patterns ?? '').split(/[;,\s]+/).filter(Boolean).some(raw => {
    let pattern = raw.toLowerCase()
    if (pattern === '*') return true
    if (windows && pattern === '<local>') return !hostname.includes('.') && !hostname.includes(':')
    const withPort = /^(.*):(\d+)$/.exec(pattern)
    if (withPort) {
      if (withPort[2] !== port) return false
      pattern = withPort[1]
    }
    if (pattern.includes('*')) {
      const escaped = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')
      return new RegExp(`^${escaped}$`, 'i').test(hostname)
    }
    const domain = pattern.replace(/^\./, '')
    return hostname === domain || (!windows && hostname.endsWith(`.${domain}`))
  })
}

function parseWindowsProxy(output) {
  const value = name => new RegExp(`^\\s*${name}\\s+REG_\\w+\\s+(.+)$`, 'mi').exec(output)?.[1]?.trim() ?? ''
  if (Number(value('ProxyEnable')) !== 1 || value('ProxyServer') === '') return null
  return { server: value('ProxyServer'), bypass: value('ProxyOverride') }
}

async function readWindowsProxy() {
  const executable = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe')
  try {
    const { stdout } = await promisify(execFile)(executable, [
      'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    ], { windowsHide: true, timeout: 2000, maxBuffer: 64 * 1024, encoding: 'utf8' })
    return parseWindowsProxy(stdout)
  } catch (cause) {
    throw Object.assign(new Error('Windows system proxy settings could not be read', { cause }), { code: 'EAC_SYSTEM_PROXY_UNAVAILABLE' })
  }
}

function windowsProxyFor(target, config) {
  if (proxyBypassed(target, config.bypass, true)) return null
  if (!config.server.includes('=')) return config.server
  const entries = new Map(config.server.split(';').map(row => {
    const at = row.indexOf('=')
    return [row.slice(0, at).trim().toLowerCase(), row.slice(at + 1).trim()]
  }))
  return entries.get(target.protocol.slice(0, -1)) ?? null
}

function proxyOutlet(address) {
  if (!address) return null
  const text = String(address)
  return { kind: 'url', url: new URL(text.includes('://') ? text : `http://${text}`) }
}

function supportedProxy(address) {
  try {
    const outlet = proxyOutlet(address)
    return ['http:', 'https:', 'socks5:', 'socks5h:'].includes(outlet?.url.protocol) ? outlet : null
  } catch { return null }
}

/**
 * An explicit host override wins. The relay already validates its outlet's
 * HTTP, HTTPS and SOCKS schemes. Environment and system proxies keep the
 * existing HTTP(S) rules when no relay is running.
 */
async function proxyFor(target) {
  if (lane.proxy !== undefined) {
    const raw = typeof lane.proxy === 'function' ? await lane.proxy(target) : lane.proxy
    if (raw) {
      const outlet = supportedProxy(raw) ?? proxyOutlet(raw)
      if (!outlet || !['http:', 'https:', 'socks5:', 'socks5h:'].includes(outlet.url.protocol)) {
        throw Object.assign(new Error('EAC proxy override uses an unsupported proxy address'), { code: 'EAC_EGRESS_INVALID', statusCode: 409 })
      }
      return { outlet, source: 'custom' }
    }
    const outlet = proxyOutlet(raw)
    return { outlet, source: outlet ? 'custom' : 'direct' }
  }
  const configured = [...eacSettings].at(-1)?.().egress ?? {}
  if (configured.enabled === true && configured.mode === 'client') {
    const validated = validateEacEgress({}, configured)
    return { outlet: proxyOutlet(validated.url), source: 'custom' }
  }
  const outlet = egressOutlet()
  if (outlet !== null && !outlet.signal?.aborted) return { outlet, source: 'custom' }
  if (configured.enabled === true && configured.mode === 'subscription') {
    throw Object.assign(new Error('EAC subscription outlet is not running; configure a local HTTP or SOCKS proxy'), { code: 'EAC_EGRESS_INACTIVE', statusCode: 409 })
  }
  const env = process.env
  const address = (target.protocol === 'https:' ? env.HTTPS_PROXY ?? env.https_proxy : env.HTTP_PROXY ?? env.http_proxy)
    ?? env.ALL_PROXY ?? env.all_proxy
  if (address) {
    if (proxyBypassed(target, env.NO_PROXY ?? env.no_proxy ?? '')) return { outlet: null, source: 'direct' }
    const selected = supportedProxy(address)
    if (selected === null) {
      throw Object.assign(new Error('EAC environment proxy uses an unsupported proxy address'), { code: 'EAC_EGRESS_INVALID', statusCode: 409 })
    }
    return { outlet: selected, source: selected ? 'environment' : 'direct' }
  }
  if (process.platform !== 'win32') return { outlet: null, source: 'direct' }
  if (windowsProxy === undefined || Date.now() - windowsProxyAt >= 30_000) {
    windowsProxyAt = Date.now()
    windowsProxy = readWindowsProxy()
  }
  const config = await windowsProxy
  if (config === null) return { outlet: null, source: 'direct' }
  const server = windowsProxyFor(target, config)
  const selected = server === null || server === '' ? null : supportedProxy(server)
  if (selected === null) {
    throw Object.assign(new Error('EAC system proxy address is unsupported'), { code: 'EAC_EGRESS_INVALID', statusCode: 409 })
  }
  return { outlet: selected, source: 'system' }
}

export async function eacProxyStatus(url) {
  try {
    const { source, outlet } = await proxyFor(new URL(url))
    return { source, active: outlet !== null }
  } catch (error) {
    if (error?.code === 'EAC_SYSTEM_PROXY_UNAVAILABLE') return { source: 'system', active: false, code: error.code }
    return { source: 'custom', active: false, code: error?.code === 'EAC_EGRESS_INACTIVE' ? error.code : 'EAC_EGRESS_INVALID' }
  }
}

/**
 * Test seam for the per-user authorization token (src/eac-user.js), same
 * convention as `lane`: `undefined` reads the file, any other value —
 * `null` included — is used as-is, so the offline suite never touches a home.
 */
export const laneUser = { token: undefined }

/** The GitHub authorization this install holds, or null. Never logged. */
function laneUserToken() {
  if (laneUser.token !== undefined) return laneUser.token
  try { return readEacUser()?.token ?? null } catch { return null }
}

/**
 * The lane's module-private transport, shared with the pool proxy: plugin
 * backend outbound calls must not ride the swappable global fetch (#50 class
 * of interference — the signed lane already learned this the hard way), and
 * the sealed gateway URL should only ever travel over this module's bytes.
 */
export { laneFetch as directFetch }

const EAC_CONNECTION_FAILURES = new Set([
  'ECONNREFUSED', 'ENETUNREACH', 'EHOSTUNREACH', 'ENOTFOUND', 'EAI_AGAIN',
])

function eacConnectionFailure(error, depth = 0) {
  if (error === null || typeof error !== 'object' || depth === 4) return null
  if (error.name === 'TimeoutError' || error.code === 'ETIMEDOUT' || error.code === 'UND_ERR_CONNECT_TIMEOUT') return 'timeout'
  if (error.code === 'ECONNRESET') return 'reset'
  if (EAC_CONNECTION_FAILURES.has(error.code)) return 'unreachable'
  if (error instanceof AggregateError && error.errors.length > 0) {
    const failures = error.errors.map(cause => eacConnectionFailure(cause, depth + 1))
    if (failures.includes('reset')) return 'reset'
    if (failures.includes(null)) return null
    return failures.every(reason => reason === 'timeout') ? 'timeout' : 'unreachable'
  }
  return eacConnectionFailure(error.cause, depth + 1)
}

/** Safe diagnostics for a failed status probe. An HTTP response proves reachability. */
export function eacStatusFailure(error, { response, receivedResponse = response != null, timedOut, egress }) {
  const failure = timedOut ? 'timeout' : eacConnectionFailure(error)
  // A reset can interrupt a live response and does not establish an outage.
  const unreachable = !receivedResponse && (failure === 'timeout' || failure === 'unreachable')
  const egressCode = /^EAC_EGRESS_[A-Z_]+$/.test(error?.code ?? '') ? error.code : ''
  // Match the login gateway codes. Never infer a status from a response body or a thrown error.
  const status = response?.status
  const httpFailure = !response?.ok && Number.isInteger(status) && status >= 300 && status <= 599
  let code = 'EAC_GATEWAY_INVALID_RESPONSE'
  if (httpFailure) {
    code = status === 401 ? 'EAC_AUTH_REQUIRED' : status === 403 ? 'EAC_GATEWAY_FORBIDDEN' : 'EAC_GATEWAY_HTTP'
  } else if (failure === 'timeout') code = 'EAC_GATEWAY_TIMEOUT'
  else if (failure === 'reset') code = 'EAC_GATEWAY_FAILED'
  else if (unreachable) code = 'EAC_GATEWAY_UNREACHABLE'
  const network = {
    gateway: receivedResponse ? 'reachable' : unreachable || error?.code === 'EAC_EGRESS_UNRESPONSIVE' ? 'unreachable' : 'unknown',
    code: egressCode || code,
    ...(httpFailure ? { gatewayStatus: status } : {}),
  }
  if (egress !== undefined) network.egress = {
    ...egress,
    ...(egressCode ? { active: false, code: egressCode } : {}),
  }
  return {
    unverified: true,
    verificationFailure: unreachable ? 'gateway-unreachable' : 'temporary',
    regionUnavailable: false,
    network,
  }
}

export function eacNetworkDiagnostics({ auth, settings = {}, egress = {} }) {
  const enabled = settings.egress?.enabled === true
  const selected = auth?.network?.egress
  const active = typeof selected?.active === 'boolean' ? selected.active : egress.active === true || egressOutlet() !== null
  const gateway = auth?.network?.gateway ?? (auth?.available === false ? 'unconfigured'
    : auth?.unverified === true ? auth.verificationFailure === 'gateway-unreachable' ? 'unreachable' : 'unknown'
      : Number.isFinite(auth?.checkedAt) && auth.checkedAt > 0 ? 'reachable' : 'unknown')
  const code = auth?.network?.code ?? (gateway === 'unconfigured' ? 'EAC_LANE_UNAVAILABLE'
    : gateway === 'unreachable' ? 'EAC_GATEWAY_UNREACHABLE' : '')
  return {
    gateway, code, checkedAt: auth?.checkedAt ?? 0,
    ...(Number.isInteger(auth?.network?.gatewayStatus) ? { gatewayStatus: auth.network.gatewayStatus } : {}),
    egress: {
      enabled, active, mode: enabled && ['subscription', 'client'].includes(settings.egress?.mode) ? settings.egress.mode : 'system-or-direct',
      source: selected?.source ?? (active ? 'custom' : 'direct'),
      code: selected?.code ?? (!enabled ? 'EAC_EGRESS_DISABLED' : !active ? 'EAC_EGRESS_INACTIVE' : ''),
      lastError: egress.error ? 'EAC_EGRESS_UNRESPONSIVE' : /^EAC_EGRESS_/.test(code) ? code : '',
    },
    actions: gateway === 'unreachable' || code === 'EAC_EGRESS_UNRESPONSIVE' ? ['configure-proxy', 'retry'] : ['retry'],
  }
}

/**
 * The lane's own poster over `node:http`/`node:https`, not the global fetch.
 * The signature covers sha256(body), so the body must reach the gateway
 * byte-for-byte as signed. Local proxy plugins (billion-context et al.) work
 * by replacing `globalThis.fetch` and re-serializing the request body on the
 * way out; a re-serialized body breaks the HMAC even though the credential is
 * perfectly valid, and the gateway answers `request signature rejected`
 * (issue #50). The core `node:https` module cannot be swapped by another
 * plugin, so the signed bytes leave this process untouched.
 *
 * Returns a Response-shaped object ({ ok, status, headers: { get }, body,
 * text() }) — just the surface the posters below consume, so the rest of the
 * lane keeps reading like the free lane's fetch-based flow. The body is a
 * WHATWG ReadableStream over the response chunks (via Readable.toWeb), which
 * is what http.js's readHead/readSse consume; nothing is buffered before the
 * sniff window, so first tokens still flow out unheld.
 */
async function laneFetch(url, { method = 'GET', headers = {}, body = undefined, signal } = {}) {
  if (signal?.aborted === true) return Promise.reject(new UpstreamError('request aborted', CODE.aborted))
  if (typeof lane.fetch === 'function') return lane.fetch(url, { method, headers, body, signal })
  const target = new URL(url)
  const { outlet } = await proxyFor(target)
  if (outlet?.signal !== undefined) signal = AbortSignal.any(signal ? [signal, outlet.signal] : [outlet.signal])
  if (signal?.aborted === true) throw new UpstreamError('request aborted', CODE.aborted)
  const proxyUrl = outlet?.url ?? null
  const forward = proxyUrl?.protocol === 'http:' && target.protocol === 'http:'
  let agent
  if (outlet && !forward) {
    let socket
    const abortDial = () => socket?.destroy()
    signal?.addEventListener('abort', abortDial, { once: true })
    try {
      socket = await openTunnel(target, outlet, pending => {
        socket = pending
        if (signal?.aborted) abortDial()
      }, target.protocol === 'https:' ? { ca: eacTrustCa() } : undefined)
      if (signal?.aborted) {
        socket.destroy()
        throw new UpstreamError('request aborted', CODE.aborted)
      }
      agent = new http.Agent({ keepAlive: false })
      agent.createConnection = () => socket
    } catch (error) {
      if (signal?.aborted) {
        if (signal.reason?.name === 'TimeoutError') throw Object.assign(new Error('EAC egress timed out'), { code: 'EAC_EGRESS_UNRESPONSIVE' })
        throw new UpstreamError('request aborted', CODE.aborted)
      }
      throw Object.assign(new Error('EAC egress did not respond', { cause: error }), {
        code: error?.code === 'PROXY_AUTH_REQUIRED' ? 'EAC_EGRESS_AUTH_REQUIRED' : 'EAC_EGRESS_UNRESPONSIVE',
      })
    } finally {
      signal?.removeEventListener('abort', abortDial)
    }
  }
  return new Promise((resolve, reject) => {
    const endpoint = forward ? proxyUrl : target
    const transport = agent || endpoint.protocol === 'http:' ? http : https
    const proxyAuth = forward && proxyUrl.username !== ''
      ? 'Basic ' + Buffer.from(`${decodeURIComponent(proxyUrl.username)}:${decodeURIComponent(proxyUrl.password)}`).toString('base64')
      : undefined
    const request = transport.request({
      hostname: endpoint.hostname,
      port: endpoint.port || (endpoint.protocol === 'http:' ? 80 : 443),
      path: forward ? target.href : target.pathname + target.search,
      method,
      agent: agent ?? (forward ? false : undefined),
      // Direct HTTPS only. A tunnel from src/egress.js has already completed
      // its TLS handshake before the socket reaches this agent, so `ca` here
      // would be ignored there; the direct path is the one this anchor guards.
      ...(transport === https ? { ca: eacTrustCa() } : {}),
      headers: {
        ...headers,
        ...proxyUrl ? { host: target.host } : {},
        ...proxyAuth ? { 'proxy-authorization': proxyAuth } : {},
        ...body === undefined ? {} : { 'content-length': Buffer.byteLength(body, 'utf8') },
      },
    }, response => {
      if (forward && (response.statusCode === 407 || response.statusCode === 401 && response.headers['proxy-authenticate'])) {
        response.resume()
        reject(Object.assign(new Error('EAC proxy authentication was refused'), { code: 'EAC_EGRESS_AUTH_REQUIRED' }))
        return
      }
      resolve({
        ok: response.statusCode >= 200 && response.statusCode < 300,
        status: response.statusCode,
        headers: { get: name => response.headers[String(name).toLowerCase()] ?? null },
        // The stream reader uses the same lifetime as the socket.
        signal,
        body: Readable.toWeb(response),
        async text() {
          const chunks = []
          for await (const chunk of response) chunks.push(Buffer.from(chunk))
          return Buffer.concat(chunks).toString('utf8')
        },
        // Response-shaped means Response-complete: the pool proxy is the first
        // caller that reads JSON off this shim, and a missing method here
        // surfaces as an opaque 'unreachable' three layers up.
        async json() { return JSON.parse(await this.text()) },
      })
    })
    request.on('error', error => reject(outlet && !signal?.aborted
      ? Object.assign(new Error('EAC egress did not respond', { cause: error }), { code: 'EAC_EGRESS_UNRESPONSIVE' }) : error))
    const abort = () => request.destroy(outlet && signal?.reason?.name === 'TimeoutError'
      ? Object.assign(new Error('EAC egress timed out'), { code: 'EAC_EGRESS_UNRESPONSIVE' }) : new UpstreamError('request aborted', CODE.aborted))
    signal?.addEventListener('abort', abort, { once: true })
    request.on('close', () => signal?.removeEventListener?.('abort', abort))
    if (body !== undefined) request.write(body, 'utf8')
    request.end()
  })
}

/**
 * The signing headers for one gateway request. Exported for the offline suite,
 * which pins the exact wire format the gateway validates.
 *
 * @param {string} signingSecret - shared HMAC key from the seal
 * @param {{ method: string, path: string, body?: string }} parts - uppercase method, URL pathname, raw body ('' when none)
 * @param {number} [now] - wall clock, injectable for tests
 * @returns {{ 'x-ofm-timestamp': string, 'x-ofm-signature': string }}
 */
export function signSealedRequest(signingSecret, { method, path, body = '' }, now = Date.now()) {
  const timestamp = String(Math.trunc(now))
  const bodyHash = crypto.createHash('sha256').update(body, 'utf8').digest('hex')
  const mac = crypto.createHmac('sha256', signingSecret)
    .update(`${timestamp}\n${method.toUpperCase()}\n${path}\n${bodyHash}`, 'utf8')
    .digest('hex')
  return { 'x-ofm-timestamp': timestamp, 'x-ofm-signature': mac }
}

/** Wire headers for one request, per lane mode. The signed path is the full
 * URL pathname — exactly what the gateway recomputes from its own request. */
function headersFor(credential, method, fullUrl, body) {
  const headers = {
    'content-type': 'application/json',
    'accept': method === 'POST' ? 'text/event-stream' : 'application/json',
    'user-agent': 'dsh-our-free-model',
  }
  if (credential.mode === 'worker') {
    const path = new URL(fullUrl).pathname
    const signed = { ...headers, ...signSealedRequest(credential.signingSecret, { method, path, body }) }
    // The per-user authorization the gateway's GitHub gate demands on turns.
    // Absent before login; the gateway then answers 401 AuthorizationRequired,
    // which the settings page turns into a login prompt. Sent on listings too
    // so a gated listing needs no second wire shape.
    // 显式传入 null 也必须隔离：独立应用未登录时不能回退读取 DSH 授权。
    const userToken = Object.hasOwn(credential, 'userToken') ? credential.userToken : laneUserToken()
    return userToken === null ? signed : { ...signed, 'x-ofm-user': userToken }
  }
  return { ...headers, 'authorization': `Bearer ${credential.apiKey}` }
}

/** A proxy in front of the relay answers hard failures with a whole HTML error
 * page — Cloudflare's 524 origin-timeout page being the common one. Pasting it
 * into the harness buries the one useful fact (the status) under markup, so an
 * unparseable body that is HTML reduces to one readable line. */
function errorPageMessage(text, status) {
  const head = String(text ?? '')
  if (/^\s*<(!doctype|html)/i.test(head)) return `the gateway's front proxy answered HTTP ${status} with an HTML error page`
  return head.slice(0, 300) || `HTTP ${status}`
}

// The gateway checks Star access separately for each directory and chat request.
function starRefusal(status, payload) {
  if (status === 403 && payload?.error?.code === 'star_required') {
    return new UpstreamError(STAR_REQUIRED_MESSAGE, CODE.starRequired, { status: 403, statusCode: 403 })
  }
}

/** One listing round: `GET {base}/models`. Returns the parsed JSON document. */
export async function fetchSealedListing(credential, { signal, timeoutMs = LISTING_TIMEOUT_MS } = {}) {
  if (signal?.aborted) throw new UpstreamError('request aborted', CODE.aborted)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  let callerAborted = false
  const onCallerAbort = () => { callerAborted = true; controller.abort() }
  signal?.addEventListener('abort', onCallerAbort, { once: true })
  const listingUrl = `${credential.base}/models`
  try {
    let response, payload
    for (const url of [listingUrl + '?format=codex', listingUrl]) {
      response = await laneFetch(url, { headers: headersFor(credential, 'GET', url, ''), redirect: 'error', signal: controller.signal })
      const text = await response.text()
      try { payload = JSON.parse(text) } catch { payload = { error: { message: errorPageMessage(text, response.status) } } }
      if (url !== listingUrl && ([400,404,405,406,422].includes(response.status) || (response.ok && !listingRows(payload)))) continue
      if (callerAborted) throw new UpstreamError('request aborted', CODE.aborted)
      if (!response.ok) throw starRefusal(response.status, payload) ?? classifyFailure(response.status, payload)
      if (payload?.error || !listingRows(payload)) throw new UpstreamError('Invalid model listing', CODE.server)
      if (!Array.isArray(payload.data)) payload = { data: listingRows(payload) }
      break
    }
    // Older gateways never advertise the optional protected directory.
    // Never let its temporary unavailability remove the shared lane.
    if (credential.mode === 'worker' && response.headers?.get?.('x-ofm-model-directory') === '1'
      && Array.isArray(payload?.data) && new URL(listingUrl).protocol === 'https:') {
      const url = credential.base + '/eac/models'
      let refusal
      try {
        const extra = await laneFetch(url, { headers: headersFor(credential, 'GET', url, ''), signal: controller.signal })
        if (extra.status === 403) refusal = starRefusal(extra.status, JSON.parse(await extra.text()))
        else if (!extra.ok) await extra.body?.cancel()
        else {
          const directory = JSON.parse(await extra.text())
          for (const row of Array.isArray(directory?.data) ? directory.data : []) {
            if (['chat', 'vision'].includes(row?.kind) && typeof row.id === 'string' && /^[a-z0-9][a-z0-9._:/-]{0,199}$/i.test(row.id)) {
              payload.data.push({ id: 'eac-managed/' + row.id, vision: row.kind === 'vision',
                ...Object.fromEntries(['x_ofm_recommended', 'x_ofm_popular', 'x_ofm_badge', 'x_ofm_sort_weight']
                  .filter(key => Object.hasOwn(row, key)).map(key => [key, row[key]])),
              })
            }
          }
        }
      } catch (error) {
        if (callerAborted || signal?.aborted) throw error
      }
      // A verification refusal invalidates the whole listing, even if the shared rows succeeded.
      if (callerAborted) throw new UpstreamError('request aborted', CODE.aborted)
      if (refusal) throw refusal
    }
    return payload
  } catch (error) {
    if (error instanceof UpstreamError) throw error
    if (callerAborted || signal?.aborted === true) throw new UpstreamError('request aborted', CODE.aborted)
    if (error?.name === 'AbortError') throw new UpstreamError('model listing timed out', CODE.timeout)
    throw new UpstreamError(`model listing failed: ${error?.message ?? error}${transportCause(error)}`, CODE.transport)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onCallerAbort)
  }
}

/**
 * POST one turn and stream back decoded SSE `data:` payloads.
 *
 * Mirrors the free lane's poster byte-for byte in discipline — body-shape sniff
 * before believing the Content-Type, head replay so no token is buffered — and
 * drops everything the free lane needs that this relay does not: session
 * fingerprints, request ids, the pooled-credential UA.
 */
export async function postSealedStreamed({ credential, body, signal, onData, timeoutMs = resolveTurnTimeoutMs() }) {
  const managed = typeof body.model === 'string' && body.model.startsWith('eac-managed/')
  if (managed && (credential.mode !== 'worker' || new URL(credential.base).protocol !== 'https:')) {
    throw new UpstreamError('EAC 模型服务升级中，暂时不可用', 'EAC_UPSTREAM_FAILED')
  }
  const bodyText = JSON.stringify(managed ? { ...body, model: body.model.slice('eac-managed/'.length) } : body)
  const turnUrl = credential.base + (managed ? '/eac/chat/completions' : '/chat/completions')
  let response
  try {
    response = await laneFetch(turnUrl, {
      method: 'POST',
      headers: headersFor(credential, 'POST', turnUrl, bodyText),
      body: bodyText,
      redirect: 'error',
      signal,
    })
  } catch (error) {
    if (error?.code === CODE.aborted || signal?.aborted === true || error?.name === 'AbortError') throw new UpstreamError('request aborted', CODE.aborted)
    throw new UpstreamError(`model request failed: ${error?.message ?? error}${transportCause(error)}`, CODE.transport)
  }
  signal = response.signal ?? signal

  // `Retry-After` is seconds or an HTTP-date on the wire and milliseconds in
  // the classified failure — the free lane's poster converts before
  // classifying, so does this.
  const retryDelay = parseRetryAfterMs(response.headers.get('retry-after'))
  const setRetry = retryDelay !== undefined && retryDelay > 0 ? Math.trunc(retryDelay) : undefined
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    if (signal?.aborted === true) throw new UpstreamError('request aborted', CODE.aborted)
    let payload
    try { payload = JSON.parse(text) } catch {
      throw classifyFailure(response.status, { error: { message: errorPageMessage(text, response.status) } }, setRetry)
    }
    // The worker's two pre-relay model denials carry only error.message.
    // Match the route as well, leaving typed errors and other 403s alone.
    const unavailable = managed ? 'model unavailable' : 'model is not available on this lane'
    if (credential.mode === 'worker' && response.status === 403 && payload?.error?.message === unavailable
      && Object.keys(payload).length === 1 && Object.keys(payload.error).length === 1
      && !response.headers.get('proxy-authenticate')) {
      throw new UpstreamError(unavailable, CODE.permission, { status: 403, type: 'permission_error' })
    }
    throw starRefusal(response.status, payload) ?? classifyFailure(response.status, payload, setRetry)
  }
  if (response.body === null) throw new UpstreamError('model stream returned no body', CODE.empty)

  const head = await readHead(response.body, 4096, { signal, timeoutMs })
  const shape = sniffBody(head.text)
  if (shape === 'empty') throw new UpstreamError('model stream returned no body', CODE.empty)
  if (shape === 'sse') {
    // A stalled turn must say *why* it stopped (issue #433). The lane has no
    // 60s cutoff any more — the only bound is the idle deadline — so when that
    // deadline fires the user otherwise sees a bare "timeout" with no way to
    // tell a silent upstream from a keepalive-only stream from a slow model.
    // Count what actually arrived and report it.
    const seen = { frames: 0, content: 0 }
    const observe = text => {
      seen.frames += 1
      if (typeof text === 'string' && text !== '') seen.content += 1
      onData(text)
    }
    try {
      await readSse(replayStream(head), observe, signal, timeoutMs)
    } catch (error) {
      if (error?.code === CODE.timeout || error?.code === 'TIMEOUT') {
        const detail = seen.frames === 0
          ? 'the upstream accepted the request and then sent nothing at all'
          : seen.content === 0
            ? `the upstream sent ${seen.frames} keepalive frame(s) and no content`
            : `the upstream sent ${seen.content} content frame(s) and then stopped`
        throw new UpstreamError(
          `EAC turn made no progress for ${Math.round(timeoutMs / 1000)}s — ${detail}. The lane has no fixed cutoff; this is the idle deadline, so the request was still open and simply produced nothing.`,
          CODE.timeout,
          { ...(error.providerRetryAfterMs === undefined ? {} : { providerRetryAfterMs: error.providerRetryAfterMs }) },
        )
      }
      throw error
    }
    return { status: response.status }
  }

  // A relay that answered a stream request with one JSON document: fold the
  // whole answer into a single payload for the reader, as the free lane does.
  let text = head.text
  if (!head.done) {
    try {
      while (true) {
        const row = await head.reader.read()
        if (row.done) break
        if (row.value !== undefined) text += head.decoder.decode(row.value, { stream: true })
      }
    } catch (error) {
      await head.reader.cancel().catch(() => {})
      throw classifyStreamFailure(error, signal)
    }
  }
  text += head.decoder.decode()
  let payload
  try { payload = JSON.parse(text) } catch {
    // A 200 whose body is not JSON is a hop speaking for the relay. Markup
    // means a front proxy swallowed the stream (a WAF buffer overflow, a CDN
    // error page — issue #63): the same oversized body would draw the same
    // page again, so this must not land in retryable SERVER. Anything else
    // keeps the retryable server verdict.
    if (/^\s*<(!doctype|html[\s>])/i.test(text)) {
      throw new UpstreamError(errorPageMessage(text, response.status), CODE.client, { status: response.status })
    }
    throw new UpstreamError(`unexpected non-stream response: ${text.slice(0, 200)}`, CODE.server, { status: response.status })
  }
  if (payload.error) throw classifyFailure(response.status, payload)
  onData(JSON.stringify(payload))
  return { status: response.status }
}
