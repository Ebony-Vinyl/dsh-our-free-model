/**
 * OpenAI-compatible forward listener.
 *
 * Other local harnesses speak OpenAI at a base URL; this turns one of those
 * requests into a harness-shaped call and streams the answer back in the spelling
 * the caller expects. It exists so the same免密 lane that powers the picker can
 * also serve a `baseURL` in someone else's config.
 *
 * The harness's own web server is deliberately not reused: its port belongs to
 * the application, while this port belongs to the user and has to be settable
 * independently. Authentication is ours to enforce too — the listener is a
 * network-facing door with no session behind it, so every request must present a
 * issued key, compared in constant time.
 *
 * Two wire-hygiene rules keep the answer executable for the caller, both from
 * issue #20's "forwarded clients cannot call tools":
 *
 * - `tool_calls[].index` is renumbered from 0. Upstream block indices are
 *   shared with reasoning/text blocks, so the first tool call of a thinking
 *   turn usually arrived as index 2+, and every client that accumulates
 *   `tool_calls` by index (the common OpenAI shape) got a sparse array with
 *   holes and merged or dropped arguments.
 * - Tool calls aimed at the fingerprint decoys are suppressed. The free tier's
 *   gate makes the plugin declare `read` and `shell` (v2) even when the caller
 *   has no such tools, and a model that dialed one of those placeholders handed
 *   the client a tool it never registered — the call came back as an error the
 *   caller could do nothing about.
 *
 * @module src/forward.js
 */

import { normalizeEacId, pausedSelection, EAC_PAUSED } from './eac-compat.js'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import dns from 'node:dns'
import crypto from 'node:crypto'
import { performance } from 'node:perf_hooks'
import { baseModelId, FINGERPRINT_TOOLS } from './upstream.js'
import { flattenResponsesTools, restoreResponsesToolName } from './messages.js'
import { anthropicFrames, anthropicMessage, countTokens, foldAnthropicOutcome, fromAnthropicRequest, responsesInputTokens } from './anthropic.js'
import { toMessagesResponse, tryOptimizations } from './local-optimize.js'
import { carryFailure, classifyFailure, forwardFailure, STAR_REQUIRED_MESSAGE } from './http.js'
import { writeSpeech } from './audio-http.js'
import { geminiEndpoint, geminiError, geminiRoute } from './gemini.js'
import { gatewayKeyAllows } from './gateway-keys.js'
import { parseRetryAfterMs } from './accounts/core/upstream-signals.js'
import { sessionIdFromHeaders } from './request-session.js'

const MAX_BODY_BYTES = 8 * 1024 * 1024
const REQUEST_ID_HEADER = 'x-ofm-request-id'
const COMPLETION_PATHS = new Set([
  '/v1/chat/completions', '/chat/completions', '/v1/responses', '/responses',
  '/v1/messages', '/messages', '/v1/messages/count_tokens', '/messages/count_tokens',
])
const NO_TRACE = { step() {}, setOutcome() {} }

/** Fixed-size diagnostics: never serialize caller headers, bodies or errors. */
function traceRequest(req, res, hop, onTrace) {
  let path
  try {
    path = new URL(req.url ?? '/', 'http://localhost').pathname.replace(/\/+$/, '') || '/'
  } catch {
    return NO_TRACE
  }
  if (req.method !== 'POST' || !COMPLETION_PATHS.has(path)) {
    return NO_TRACE
  }
  const started = performance.now()
  const requestId = crypto.randomBytes(16).toString('hex')
  const parent = req.headers[REQUEST_ID_HEADER]
  const parentId = hop === 'forward' && req.headers['x-ofm-relay-hop'] === '1'
    && typeof parent === 'string' && /^[a-f0-9]{32}$/.test(parent) ? parent : undefined
  let ended = false
  let outcome = hop === 'relay' ? 'relayed' : 'completed'
  const step = (stage, fields = {}) => {
    if (ended) return
    try {
      onTrace({
        requestId, ...(parentId === undefined ? {} : { parentId }),
        hop, path, stage, at: Date.now(),
        elapsedMs: Math.round((performance.now() - started) * 1000) / 1000,
        ...fields,
      })
    } catch { /* Diagnostics must not interrupt the request. */ }
  }
  const end = stage => {
    if (ended) return
    step(stage, {
      status: res.headersSent ? res.statusCode : null,
      outcome: stage === 'aborted' ? 'aborted' : res.statusCode >= 400 ? 'failed' : outcome,
    })
    ended = true
    req.off('aborted', onAbort)
    res.off('finish', onFinish)
    res.off('close', onClose)
  }
  const onAbort = () => end('aborted')
  const onFinish = () => end('finished')
  const onClose = () => end(res.writableFinished ? 'finished' : 'aborted')
  req.once('aborted', onAbort)
  res.once('finish', onFinish)
  res.once('close', onClose)
  res.setHeader(REQUEST_ID_HEADER, requestId)
  step('received')
  return { requestId, step, setOutcome: value => { outcome = value } }
}

/** Mint a forward-proxy key. Not derived from anything user-visible. */
export function generateKey() {
  return `ofm-${crypto.randomBytes(24).toString('base64url')}`
}

/** Constant-time comparison of a bearer token against the issued key. */
export function keyMatches(presented, expected) {
  if (typeof presented !== 'string' || typeof expected !== 'string') return false
  const a = crypto.createHash('sha256').update(presented).digest()
  const b = crypto.createHash('sha256').update(expected).digest()
  return crypto.timingSafeEqual(a, b)
}

/**
 * Whether a relay may accept this caller.
 *
 * An unset key is not a key: `keyMatches('', '')` is `true` — the digest of
 * nothing equals the digest of nothing — so a relay whose key was never
 * generated (or was cleared by a hand edit) would accept a caller that presents
 * no credential at all. Both doors into this process consult this one rule.
 */
export function lanKeyAccepted(presented, expected) {
  if (typeof expected !== 'string' || expected === '') return false
  return keyMatches(presented, expected)
}

export function bearerOf(req) {
  const header = String(req.headers.authorization ?? '')
  if (header.toLowerCase().startsWith('bearer ')) return header.slice(7).trim()
  const key = req.headers['x-api-key']
  return typeof key === 'string' ? key.trim() : ''
}

/**
 * The operation a public route performs, in the gateway-key scope vocabulary;
 * `null` means the route spends nothing and needs no scope.
 *
 * Audio and embeddings are inference writes on the OpenAI surface, so they sit
 * under `chat:write` — the same spend the chat route bills. Gemini's discovery
 * routes are catalog reads while its generation and token-count routes are
 * inference writes.
 */
function gatewayScope(method, path, gemini) {
  if (gemini) {
    if (gemini.method === 'list' || gemini.method === 'get') return method === 'GET' ? 'models:read' : null
    return 'chat:write'
  }
  if (method === 'GET' && (path === '/v1/models' || path === '/models')) return 'models:read'
  if (method !== 'POST') return null
  if (path === '/v1/responses/input_tokens' || path === '/responses/input_tokens') return 'responses:write'
  if (path === '/v1/responses' || path === '/responses') return 'responses:write'
  if (path === '/v1/messages' || path === '/messages' || path === '/v1/messages/count_tokens' || path === '/messages/count_tokens') return 'messages:write'
  if (path === '/v1/chat/completions' || path === '/chat/completions' ||
      path === '/v1/embeddings' || path === '/embeddings' ||
      path === '/v1/images/generations' || path === '/images/generations' ||
      path === '/v1/images/edits' || path === '/images/edits' ||
      path === '/v1/audio/speech' || path === '/v1/audio/transcriptions') return 'chat:write'
  return null
}

/** An error carrying the HTTP status the caller should see (400s, not 500s). */
function httpError(statusCode, message) {
  return Object.assign(new Error(message), { statusCode })
}

async function readBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_BODY_BYTES) throw httpError(413, 'request body too large')
    chunks.push(chunk)
  }
  req.ofmBodyBytes = size
  if (size === 0) return {}
  let value
  try {
    value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  } catch {
    throw httpError(400, 'request body is not valid JSON')
  }
  // Every endpoint below reads fields off the body (`model`, `messages`, ...).
  // A parsed `null`, array or scalar would turn that read into a TypeError and
  // answer 500 with an internal message; it is caller input, so it is a 400.
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    throw httpError(400, 'request body must be a JSON object')
  }
  return value
}

function json(res, status, payload) {
  const body = JSON.stringify(payload)
  res.writeHead(status, { ...corsHeaders(), 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), 'cache-control': 'no-store' })
  res.end(body)
}

const c10Errors = {
  [EAC_PAUSED.code]: [503, EAC_PAUSED.message],
  invalid_api_key: [401, 'Missing or invalid API key.'],
  management_unauthenticated: [401, 'Sign in to the management page.'],
  management_forbidden: [403, 'A same-origin privileged management session is required.'],
  star_required: [403, STAR_REQUIRED_MESSAGE],
  forward_disabled: [503, 'Inference is switched off.'],
  capability_disabled: [503, 'This capability is switched off.'],
  model_not_found: [404, 'The selected model is unavailable for this capability.'],
  invalid_request: [400, 'The request has an invalid field or body.'],
  invalid_local_address: [400, 'The local runner address is invalid.'],
  request_too_large: [413, 'The request exceeds its size limit.'],
  request_timeout: [408, 'The request upload timed out.'],
  unsupported_media_type: [415, 'This endpoint does not support the request media type.'],
  unsupported_audio_format: [415, 'Send a 16 kHz mono PCM16 WAV file.'],
  unsupported_response_format: [400, 'Use WAV for speech or json/verbose_json for transcription.'],
  unsupported_voice: [400, 'Choose a supported voice.'],
  unsupported_speed: [400, 'Speech speed must be 1.'],
  unsupported_language: [400, 'This transcription model supports en-US (en).'],
  unsupported_timestamp_granularity: [400, 'This model does not provide transcription timestamps.'],
  unsupported_vision: [400, 'This request requires a supported single PNG or JPEG image.'],
  unsupported_operation: [400, 'The selected model or provider does not support this operation.'],
  cloud_vision_selection_required: [400, 'Select the cloud vision model directly to send it an image.'],
  busy: [409, 'This operation is currently busy.'],
  stale_configuration: [409, 'The configuration changed during the operation.'],
  upstream_credentials_missing: [503, 'The provider API key is missing.'],
  upstream_invalid_api_key: [401, 'The provider rejected its API key.'],
  upstream_access_denied: [403, 'The provider denied access.'],
  upstream_rate_limited: [429, 'The provider rate limit was reached.'],
  upstream_timeout: [504, 'The provider request timed out.'],
  upstream_unavailable: [502, 'The provider is unavailable.'],
  upstream_invalid_response: [502, 'The provider returned an invalid response.'],
  settings_write_failed: [500, 'Unable to save settings.'],
  internal_error: [500, 'The operation failed.'],
}
const c10ErrorTypes = { 401: 'authentication_error', 403: 'permission_error', 404: 'not_found_error', 429: 'rate_limit_error' }
const c10Params = new Set('model input file voice speed language response_format timestamp_granularities messages image_url detail providerId baseUrl enabled modelId instanceId capability defaultVoice endpoints endpoint functionId'.split(' '))

export function c10Fault(code, param) {
  return Object.assign(new Error(c10Errors[code]?.[1]), { code, param })
}

export function c10Failure(error, management = false) {
  const reason = error?.code === 'STAR_REQUIRED' ? 'star_required' : error?.code
  const code = Object.hasOwn(c10Errors, reason) ? reason : 'internal_error'
  const [status, message] = c10Errors[code]
  const param = c10Params.has(error?.param) ? error.param : null
  const retryAfter = error?.retryAfter
  // Audio and local services validate the full header grammar. Keep all HTTP-date
  // forms they accept and fence the HTTP header value at the final write.
  const headers = status === 429 && typeof retryAfter === 'string' && /^[0-9A-Za-z ,:-]{1,64}$/.test(retryAfter)
    ? { 'retry-after': retryAfter } : {}
  const type = c10ErrorTypes[status] ?? (status >= 500 ? 'server_error' : 'invalid_request_error')
  const httpStatus = management && ['upstream_invalid_api_key', 'upstream_access_denied'].includes(code) ? 502 : status
  return { status: httpStatus, body: management ? { error: message, code, param } : { error: { message, type, code, param } }, headers }
}

export function c10UpstreamFault(outcome) {
  const failure = forwardFailure(outcome)
  if (failure.error.code === 'star_required') return c10Fault('star_required')
  const byStatus = { 401: 'upstream_invalid_api_key', 403: 'upstream_access_denied', 429: 'upstream_rate_limited', 504: 'upstream_timeout' }
  const code = byStatus[failure.status] ?? (failure.error.code === 'TRANSPORT' ? 'upstream_unavailable' : 'upstream_invalid_response')
  return Object.assign(c10Fault(code), {
    retryAfter: failure.retryAfterMs === undefined ? undefined : String(Math.ceil(failure.retryAfterMs / 1000)),
  })
}

function sendForwardC10Error(res, error) {
  const failure = c10Failure(error)
  for (const [name, value] of Object.entries(failure.headers)) res.setHeader(name, value)
  json(res, failure.status, failure.body)
}

export async function withRequestSignal(req, res, work) {
  const controller = new AbortController()
  const abort = () => controller.abort()
  req.once('aborted', abort)
  req.socket?.once('close', abort)
  res.once('close', abort)
  if (req.aborted || res.destroyed || req.socket?.destroyed) abort()
  try {
    if (!controller.signal.aborted) await work(controller.signal)
  } finally {
    req.removeListener('aborted', abort)
    req.socket?.removeListener('close', abort)
    res.removeListener('close', abort)
  }
}

export async function serveC10Audio(req, res, audio, action, headers, sendJson) {
  await withRequestSignal(req, res, async signal => {
    const ctx = { signal, response: res }
    const result = await audio[action](req, ctx)
    if (signal.aborted) return
    if (action === 'speech') await writeSpeech(res, result, headers, ctx)
    else sendJson(res, 200, result)
  })
}

function openAiError(res, status, type, message, code = null) {
  json(res, status, { error: { message, type, param: null, code } })
}

/** Send classified early failures before committing an SSE success status. */
function failureReply(res, outcome, anthropic = false, force = false) {
  const failure = forwardFailure(outcome, anthropic)
  if (res.headersSent || (!force && !failure.classified)) return false
  if (['EAC_UPSTREAM_FAILED', 'NO_PROGRESS'].includes(failure.error.code) || (failure.status >= 400 && failure.status < 500 && failure.error.type !== 'rate_limit_error')) res.setHeader('x-should-retry', 'false')
  if (failure.retryAfterMs !== undefined) res.setHeader('retry-after', String(Math.ceil(failure.retryAfterMs / 1000)))
  json(res, failure.status, anthropic ? { type: 'error', error: failure.error } : { error: { ...failure.error, param: null } })
  return true
}

/**
 * Resolve the bind address for the listener.
 *
 * A hostname — `localhost` above all — must be resolved and *every* answer must
 * be a loopback address before `listen` sees anything: `localhost` is otherwise
 * matched as a string here and resolved as a name by the OS, and a hosts file
 * or enterprise DNS that points it at a routable interface would hand the
 *免密 lane's quota to the whole subnet while the check kept passing (issue #19).
 * The listener binds a resolved IP, never the original spelling.
 *
 * @returns {Promise<string>} the address to pass to `server.listen`
 */
export async function resolveLoopbackBind(host, { lookup = dns.promises.lookup } = {}) {
  const value = String(host ?? '').trim() || '127.0.0.1'
  const literal = value.replace(/^\[|\]$/g, '')
  if (net.isIP(literal)) {
    if (!isLoopbackIp(literal)) throw new Error(`the forward listener binds a loopback address only (got ${value})`)
    return literal
  }
  let addresses
  try {
    addresses = await lookup(literal, { all: true, verbatim: true })
  } catch (error) {
    throw new Error(`could not resolve the forward bind host "${value}" (${error?.message ?? error})`)
  }
  if (!Array.isArray(addresses) || addresses.length === 0) {
    throw new Error(`the forward bind host "${value}" resolved to no address`)
  }
  const routable = addresses.find(address => !isLoopbackIp(address.address))
  if (routable !== undefined) {
    throw new Error(`the forward listener binds a loopback address only — "${value}" resolves to ${routable.address}`)
  }
  return addresses[0].address
}

function isLoopbackIp(ip) {
  return ip === '::1' || ip.startsWith('127.')
}

/**
 * Read a failed `listen` into something a settings page can show.
 *
 * `EACCES` is the interesting one. On Windows a port already owned by a
 * wildcard (`0.0.0.0`) listener does not answer `EADDRINUSE` on a loopback
 * bind — it answers `EACCES`, which reads like a permission problem and sends
 * the reader looking at the wrong thing. The usual owner is a
 * `netsh interface portproxy` rule (served by IP Helper) or a Hyper-V/WinNAT
 * reservation, both of which outlive the process that needed them.
 *
 * @returns {{kind: 'held'|'in-use'|'unavailable'|'unknown', code: string, retryable: boolean, hint: string}}
 */
export function classifyBindError(error) {
  const code = String(error?.code ?? '')
  if (code === 'EACCES' || code === 'EPERM') {
    return {
      kind: 'held',
      code,
      retryable: true,
      hint: 'another process already owns this port; on Windows a listener on 0.0.0.0 — a "netsh interface portproxy" rule served by IP Helper, for one — makes the loopback bind fail with EACCES instead of EADDRINUSE',
    }
  }
  if (code === 'EADDRINUSE') {
    return { kind: 'in-use', code, retryable: true, hint: 'another process already owns this port' }
  }
  if (code === 'EADDRNOTAVAIL') {
    return { kind: 'unavailable', code, retryable: false, hint: 'the resolved loopback address is not on this machine' }
  }
  return { kind: 'unknown', code, retryable: false, hint: '' }
}

/** Shape one bind failure for the settings payload. */
function bindFailure(error) {
  const verdict = classifyBindError(error)
  return { code: verdict.code, kind: verdict.kind, message: String(error?.message ?? error), hint: verdict.hint }
}

function listenOnce(server, port, address) {
  return new Promise((resolve, reject) => {
    const onError = error => {
      server.off('listening', onListening)
      reject(error)
    }
    const onListening = () => {
      server.off('error', onError)
      resolve(server.address()?.port ?? 0)
    }
    server.once('error', onError)
    server.once('listening', onListening)
    server.listen(port, address)
  })
}

const delay = ms => new Promise(resolve => { setTimeout(resolve, ms) })

const BIND_ATTEMPTS = 4
const BIND_BACKOFF_MS = 150
const BIND_SCAN = 10

/**
 * Bind the listener, tolerating a port that is *temporarily* or *permanently*
 * someone else's.
 *
 * Two failure shapes matter and they need different answers. A listener that is
 * closing, or a portproxy rule that was just removed, frees the port within a
 * few hundred milliseconds — so the same port is worth a few retries before the
 * listener is declared dead. A port that is genuinely taken never frees, and the
 * old behaviour (one `listen`, one rejected promise) left the forward listener
 * down until the user guessed a different port or restarted the host. Walking to
 * the next free port keeps the feature usable; the caller publishes the real
 * port, so nothing is silent about it.
 *
 * @returns {Promise<{port: number, requested: number, fellBack: boolean, bindError: object|null}>}
 */
export async function bindForwardPort(server, { address, port, attempts = BIND_ATTEMPTS, backoffMs = BIND_BACKOFF_MS, scan = BIND_SCAN, log = () => {} } = {}) {
  const requested = Number.isFinite(Number(port)) && Number(port) > 0 ? Math.trunc(Number(port)) : 0
  if (requested === 0) {
    // An ephemeral port was asked for; the OS picks and there is nothing to fall back to.
    return { port: await listenOnce(server, 0, address), requested: 0, fellBack: false, bindError: null }
  }
  let last = null
  for (let attempt = 0; attempt < Math.max(1, attempts); attempt += 1) {
    try {
      return { port: await listenOnce(server, requested, address), requested, fellBack: false, bindError: null }
    } catch (error) {
      last = error
      const verdict = classifyBindError(error)
      if (!verdict.retryable) throw error
      log(`port ${requested} is not available yet (${verdict.code}); retrying`)
      if (attempt < attempts - 1) await delay(backoffMs * 2 ** attempt)
    }
  }
  for (let offset = 1; offset <= Math.max(0, scan) && requested + offset <= 65535; offset += 1) {
    try {
      return { port: await listenOnce(server, requested + offset, address), requested, fellBack: true, bindError: last }
    } catch (error) {
      last = error
      if (!classifyBindError(error).retryable) throw error
    }
  }
  // Every nearby port is taken too; an ephemeral port still beats no listener.
  return { port: await listenOnce(server, 0, address), requested, fellBack: true, bindError: last }
}

/**
 * Start the listener.
 *
 * @param {object} options
 * @param {() => {host: string, port: number, enabled: boolean, key: string}} options.config
 * @param {(request: object, onChunk: (chunk: object) => void) => Promise<object>} options.complete -
 *   runs one completion through the adapter and reports chunks as they arrive
 * @param {() => Array<{id: string, created: number, owned_by: string}>} options.modelRows
 * @param {(message: string) => void} [options.log]
 * @param {(event: object) => void} [options.onTrace] - bounded request diagnostics, separate from warnings
 * @param {() => object} [options.health] - 健康应答由各产品入口注入，默认保持插件兼容。
 * @param {(req: http.IncomingMessage, res: http.ServerResponse) => Promise<boolean>} [options.handleRequest] - 产品附加路由，返回 true 表示已处理。
 * @param {(body: object, options: {signal: AbortSignal}) => Promise<{status: number, text: string, headers?: Headers|Record<string,string>}>} [options.embeddings]
 * @param {(key: string, request: {method: string, path: string}) => (object|null)} [options.authenticate] -
 *   resolves a presented credential to a scoped-key principal (`scopes`, optional `models`). Returning
 *   `null` for unknown, revoked or disabled keys is what makes them a 401; the master key never reaches it.
 * @param {(request: {principal: object, scope: string, model?: string, method: string, path: string}) => boolean} [options.authorize] -
 *   policy override for a principal; defaults to the `gateway-keys` scope/model rules.
 * @returns {Promise<{server: http.Server, port: number, close: () => Promise<void>}>}
 */
export async function startForwardServer({ config, complete, modelRows, log = () => {}, onTrace = () => {}, heartbeatMs = SSE_HEARTBEAT_MS, optimize = null, health = () => ({ ok: true, service: 'our-free-model' }), handleRequest, media, embeddings = null, authenticate = null, authorize = null, gatewayAdmit = null, gatewaySettle = null, onGatewayUsage = null, tls = null }) {
  const handler = (req, res) => {
    const trace = traceRequest(req, res, 'forward', onTrace)
    void handle(req, res, trace).catch(error => {
      trace.setOutcome('failed')
      log(`request failed: ${error?.message ?? error}`)
      if (!res.headersSent) {
        const status = Number(error?.statusCode)
        const code = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500
        // A 500 can carry a path, a provider detail or a credential fragment in
        // its message. Keep the detail in the log and send a fixed body.
        openAiError(res, code, code === 500 ? 'server_error' : 'invalid_request_error',
          code === 500 ? 'internal server error' : String(error?.message ?? error))
      } else {
        res.end()
      }
    })
  }
  // `tls` is `{ key, cert }` PEM text. Callers load the files; a malformed pair
  // fails at their start-up, not halfway through a request.
  const server = tls ? https.createServer({ key: tls.key, cert: tls.cert }, handler) : http.createServer(handler)

  async function handle(req, res, trace) {
    if (handleRequest && await handleRequest(req, res)) return
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname.replace(/\/+$/, '') || '/'
    // CORS preflight, so a browser-based harness on another origin can use it.
    // A browser cannot put a key on a preflight and answering one spends
    // nothing — the same rule the LAN relay applies. Answering before the
    // enabled gate keeps a switched-off listener from coming back to the
    // client as a CORS failure that hides the real reason.
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders())
      res.end()
      return
    }
    let gemini
    try { gemini = geminiRoute(path) }
    catch { geminiError(res, 400, 'invalid Gemini model path'); return }
    const audioAction = req.method === 'POST' && media?.audio && ({
      '/v1/audio/speech': 'speech',
      '/v1/audio/transcriptions': 'transcriptions',
    })[path]
    const settings = config()
    if (audioAction && (!settings.enabled || media.enabled?.() === false)) {
      sendForwardC10Error(res, c10Fault('forward_disabled'))
      return
    }
    if (!settings.enabled) {
      if (gemini) { geminiError(res, 503, 'the forward listener is switched off'); return }
      openAiError(res, 503, 'service_unavailable', 'the forward listener is switched off in Our Free Model settings')
      return
    }
    // Liveness only, and deliberately before the key check: a caller probing
    // whether the port is up must not need the key to get an answer. It gets a
    // count of nothing — the model roster is what the authenticated routes serve.
    if (path === '/' || path === '/health') {
      json(res, 200, health())
      return
    }
    // A gateway key is a second credential next to the full-access key this
    // listener already issues. Only one of the two needs to match. A key that
    // was revoked or disabled stops authenticating (401); a live key without
    // the operation's scope, or naming another model, gets a 403 below.
    const masterKey = typeof settings.key === 'string' ? settings.key : ''
    const presented = []
    if (gemini) {
      // Gemini's documented credential spelling includes `?key=`. Both the
      // master key and a scoped gateway key are accepted here so the upstream
      // SDK shape works; deployments that log URLs should prefer the header.
      const googleKey = req.headers['x-goog-api-key'] ?? url.searchParams.get('key')
      if (typeof googleKey === 'string' && googleKey.trim() !== '') presented.push(googleKey.trim())
    }
    const bearer = bearerOf(req)
    if (bearer !== '') presented.push(bearer)
    const masterAuthorized = masterKey !== '' && presented.some(key => keyMatches(key, masterKey))
    let principal = null
    if (!masterAuthorized && typeof authenticate === 'function') {
      for (const key of presented) {
        try { principal = authenticate(key, { method: req.method, path }) } catch { principal = null }
        if (principal !== null && principal !== undefined) break
      }
    }
    if (!masterAuthorized && (principal === null || principal === undefined)) {
      if (gemini) { geminiError(res, 401, 'missing or invalid API key'); return }
      if (audioAction) sendForwardC10Error(res, c10Fault('invalid_api_key'))
      else openAiError(res, 401, 'invalid_request_error', 'missing or invalid API key')
      return
    }
    const messagesWire = path === '/v1/messages' || path === '/messages' ||
      path === '/v1/messages/count_tokens' || path === '/messages/count_tokens'
    // Per-key budgets are checked before the route consumes a body. The
    // request body size is a conservative token reservation; usage reported
    // later can replace it through the limiter's `settle` entry point.
    let admission = null
    if (!masterAuthorized && principal && typeof gatewayAdmit === 'function') {
      const length = Number(req.headers['content-length'])
      // Chunked uploads carry no Content-Length. A key with a TPM budget must
      // still reserve something or the budget is trivially bypassed, so such a
      // request reserves a small floor and is corrected after the body is read.
      // GET/HEAD requests carry no body at all, so they must not reserve the
      // chunked-upload floor: otherwise a model listing would spend token
      // budget or be refused outright on a small TPM budget.
      const tpmBudget = Number.isSafeInteger(principal?.limits?.tpm) && principal.limits.tpm > 0
      const hasBody = req.method !== 'GET' && req.method !== 'HEAD'
      const estimateTokens = Number.isFinite(length) && length > 0 ? Math.ceil(length / 4) : tpmBudget && hasBody ? 512 : 0
      let decision
      try {
        decision = gatewayAdmit({ principal, path, method: req.method, estimateTokens })
      } catch {
        decision = { ok: false, code: 'rate_limit_exceeded', message: 'gateway budget is temporarily unavailable' }
      }
      if (decision?.ok !== true) {
        if (decision?.retryAfter) res.setHeader('retry-after', String(decision.retryAfter))
        const message = typeof decision?.message === 'string' ? decision.message : 'gateway key budget exceeded'
        if (gemini) geminiError(res, 429, message)
        else if (messagesWire) anthropicError(res, 429, 'rate_limit_error', message)
        else openAiError(res, 429, 'rate_limit_error', message, decision?.code ?? 'rate_limit_exceeded')
        return
      }
      admission = decision
      let accounted = false
      const finish = () => {
        if (accounted) return
        accounted = true
        try { admission.release?.() } catch { /* counters are best-effort */ }
        const actualTokens = Number.isSafeInteger(req.ofmBodyBytes) && req.ofmBodyBytes > 0
          ? Math.ceil(req.ofmBodyBytes / 4) : admission.estimatedTokens ?? estimateTokens
        try { gatewaySettle?.({ principal, estimatedTokens: admission.estimatedTokens ?? estimateTokens, actualTokens }) } catch { /* telemetry is best-effort */ }
        try {
          onGatewayUsage?.({
            principal, path, method: req.method,
            tokens: actualTokens,
            estimatedTokens: true,
            status: res.headersSent ? res.statusCode : null,
          })
        } catch { /* usage telemetry must not affect the response */ }
      }
      res.once('finish', finish)
      res.once('close', finish)
    }
    const scope = gatewayScope(req.method, path, gemini)
    // The default policy is the stored scope set plus, when the key names one,
    // an exact model allowlist. A product entry may replace it wholesale.
    const permits = model => {
      if (masterAuthorized) return true
      if (principal === null || scope === null) return false
      try {
        if (typeof authorize === 'function') {
          return authorize({ principal, scope, model, method: req.method, path }) === true
        }
        return gatewayKeyAllows(principal, { scope, ...(model === undefined ? {} : { model }) })
      } catch {
        return false
      }
    }
    const deny = message => {
      if (gemini) geminiError(res, 403, message)
      else if (messagesWire) anthropicError(res, 403, 'permission_error', message)
      else openAiError(res, 403, 'permission_error', message)
    }
    // The token-count endpoints do not dispatch a model, so a key restricted to
    // an allowlist has nothing to check when the body omits `model` — refuse it
    // there, the same way the audio endpoints refuse an allowlist they cannot
    // verify. A named model is still checked by `permits` below.
    const permitsCountModel = body => body.model !== undefined
      ? permits(String(body.model))
      : masterAuthorized || typeof authorize === 'function' || principal?.models === undefined
    // A roster row with no id cannot be checked against an allowlist. The
    // full-access key keeps the catalog exactly as the product published it.
    const visibleRow = row => masterAuthorized ||
      (typeof row?.id === 'string' && row.id !== '' && permits(row.id))
    if (!masterAuthorized && scope !== null && !permits(undefined)) {
      deny('API key is not permitted to use this endpoint')
      return
    }
    const unavailable = id => pausedSelection(id, media?.combos?.())
    if (gemini) {
      // `get` selects a model by path and generation names one, so both are
      // checked before the adapter reads the catalog; `list` is filtered below.
      if (gemini.method !== 'list' && !permits(gemini.model)) {
        deny('API key is not permitted to access this model')
        return
      }
      if (gemini.model && unavailable(gemini.model)) return sendForwardC10Error(res, EAC_PAUSED)
      const rows = () => (media?.listedModelRows ?? modelRows)().filter(visibleRow)
      await serveCompletion(req, res, complete, geminiEndpoint({ readBody, json, modelRows: rows, route: gemini, url }), heartbeatMs, trace)
      return
    }
    if (audioAction) {
      // The audio adapter owns its body grammar — JSON for speech, multipart for
      // transcriptions — so this layer cannot read the model an upload names. A
      // key that restricts models is refused here rather than letting its
      // allowlist silently not apply to audio.
      if (!masterAuthorized && principal !== null && principal.models !== undefined) {
        deny('this API key restricts models and the audio endpoints cannot be checked against that allowlist')
        return
      }
      try {
        await serveC10Audio(req, res, media.audio, audioAction, { ...corsHeaders(), 'cache-control': 'no-store' }, json)
      } catch (error) {
        if (!res.destroyed && !req.aborted) {
          if (res.headersSent) res.destroy()
          else sendForwardC10Error(res, error)
        }
      }
      return
    }
    if (req.method === 'GET' && (path === '/v1/models' || path === '/models')) {
      // Listing uses the cached visibility verdict. Dispatch below checks live
      // authorization independently, including on the first request after boot.
      const rows = path === '/v1/models' && media?.openAiModelRows ? media.openAiModelRows() : (media?.listedModelRows ?? modelRows)()
      json(res, 200, { object: 'list', data: rows.filter(visibleRow) })
      return
    }
    if (req.method === 'POST' && (path === '/v1/embeddings' || path === '/embeddings')) {
      const body = await readBody(req)
      if (typeof body.model !== 'string' || body.model.trim() === '') {
        openAiError(res, 400, 'invalid_request_error', '`model` is required')
        return
      }
      if (body.input === undefined || body.input === null) {
        openAiError(res, 400, 'invalid_request_error', '`input` is required')
        return
      }
      body.model = normalizeEacId(body.model)
      if (!permits(body.model)) {
        deny('API key is not permitted to access this model')
        return
      }
      if (unavailable(body.model)) return sendForwardC10Error(res, EAC_PAUSED)
      if (!modelRows().some(row => row.id === body.model)) {
        openAiError(res, 404, 'not_found_error', `model "${body.model}" was not found`, 'model_not_found')
        return
      }
      const embed = embeddings ?? media?.embeddings
      if (typeof embed !== 'function') {
        openAiError(res, 501, 'server_error', 'embeddings are not configured', 'not_supported')
        return
      }
      await withRequestSignal(req, res, async signal => {
        try {
          const result = await embed(body, { signal })
          if (signal.aborted) return
          const headers = new Headers(result.headers)
          if (result.status < 200 || result.status >= 300) {
            throw classifyFailure(result.status, { error: { message: `embeddings upstream answered HTTP ${result.status}` } }, parseRetryAfterMs(headers.get('retry-after')))
          }
          res.writeHead(result.status, { ...corsHeaders(), 'content-type': headers.get('content-type') ?? 'application/json',
            'content-length': Buffer.byteLength(result.text), 'cache-control': 'no-store' })
          res.end(result.text)
        } catch (error) {
          if (signal.aborted || res.destroyed) return
          const failure = forwardFailure({ failure: carryFailure(error) })
          if (failure.retryAfterMs !== undefined) res.setHeader('retry-after', String(Math.ceil(failure.retryAfterMs / 1000)))
          openAiError(res, failure.status, failure.error.type, failure.error.message, failure.error.code)
        }
      })
      return
    }
    if (req.method === 'POST' && (path === '/v1/images/generations' || path === '/images/generations')) {
      if (typeof media?.images !== 'function') {
        openAiError(res, 501, 'server_error', 'image generation is not configured', 'not_supported')
        return
      }
      const body = await readBody(req)
      if (typeof body.model !== 'string' || body.model.trim() === '') {
        openAiError(res, 400, 'invalid_request_error', '`model` is required')
        return
      }
      body.model = normalizeEacId(body.model)
      if (!permits(body.model)) {
        deny('API key is not permitted to access this model')
        return
      }
      if (!String(body.model).startsWith('ofm_local/') && !modelRows().some(row => row.id === body.model)) {
        openAiError(res, 404, 'not_found_error', `model "${body.model}" was not found`, 'model_not_found')
        return
      }
      await withRequestSignal(req, res, async signal => {
        try {
          const result = await media.images(body, { signal })
          if (signal.aborted || res.destroyed) return
          json(res, 200, result)
        } catch (error) {
          if (signal.aborted || res.destroyed) return
          const failure = forwardFailure({ failure: carryFailure(error) })
          openAiError(res, failure.status, failure.error.type, failure.error.message, failure.error.code)
        }
      })
      return
    }
    if (req.method === 'POST' && (path === '/v1/images/edits' || path === '/images/edits')) {
      openAiError(res, 501, 'server_error', 'image edits are not available on this gateway', 'not_supported')
      return
    }
    if (req.method === 'POST' && (path === '/v1/chat/completions' || path === '/chat/completions')) {
      await serveCompletion(req, res, complete, chatCompletions, heartbeatMs, trace, { optimize, unavailable, authorizeModel: permits })
      return
    }
    if (req.method === 'POST' && (path === '/v1/responses' || path === '/responses')) {
      await serveCompletion(req, res, complete, responsesEndpoint, heartbeatMs, trace, { optimize, unavailable, authorizeModel: permits })
      return
    }
    if (req.method === 'POST' && (path === '/v1/messages' || path === '/messages')) {
      await serveCompletion(req, res, complete, messagesEndpoint, heartbeatMs, trace, { optimize, unavailable, authorizeModel: permits })
      return
    }
    if (req.method === 'POST' && (path === '/v1/messages/count_tokens' || path === '/messages/count_tokens')) {
      const body = await readBody(req)
      if (!permitsCountModel(body)) {
        deny('API key is not permitted to access this model')
        return
      }
      json(res, 200, countTokens(body))
      return
    }
    if (req.method === 'POST' && (path === '/v1/responses/input_tokens' || path === '/responses/input_tokens')) {
      const body = await readBody(req)
      if (!permitsCountModel(body)) {
        deny('API key is not permitted to access this model')
        return
      }
      json(res, 200, responsesInputTokens(body))
      return
    }
    openAiError(res, 404, 'not_found_error', `no route for ${req.method} ${path}`)
  }

  // Resolve before listen so a hostile hosts file cannot slip a routable bind
  // past the loopback-only rule. The reported `host` below stays the configured
  // spelling: the settings reconciliation compares it, not the resolved IP.
  const bindAddress = await resolveLoopbackBind(config().host)
  const requestedPort = Number.isFinite(Number(config().port)) ? Math.trunc(Number(config().port)) : 0
  const bound = await bindForwardPort(server, { address: bindAddress, port: requestedPort, log: message => log(`bind: ${message}`) })
  server.on('error', error => log(`listener error: ${error?.message ?? error}`))
  if (bound.fellBack) {
    const verdict = classifyBindError(bound.bindError)
    log(`port ${bound.requested} is taken (${verdict.code}); listening on ${bound.port} instead${verdict.hint === '' ? '' : ` — ${verdict.hint}`}`)
  }

  return {
    server,
    port: bound.port,
    secure: Boolean(tls),
    /** The port the settings asked for, which differs from `port` exactly when
     *  the bind had to move. */
    requestedPort: bound.requested,
    fellBack: bound.fellBack,
    /** `{code, kind, message, hint}` when the bind moved, `null` otherwise. */
    bindError: bound.fellBack ? bindFailure(bound.bindError) : null,
    /** The address actually bound, so a caller can tell a restart from a no-op. */
    host: config().host || '127.0.0.1',
    close: () => new Promise(resolve => {
      server.closeAllConnections?.()
      server.close(() => resolve())
    }),
  }
}

/**
 * Address families a machine holds but a peer on *this* network cannot reach
 * through: Windows' WSL/Hyper-V/Docker switches, virtual-machine host-only nets,
 * VPN and tunnel adapters, and the Bluetooth/Direct adapters. Their addresses are
 * real and would answer a connect — which is the whole problem, because the
 * settings page has one line for this URL and it is the line a user copies to the
 * other machine.
 */
const VIRTUAL_IFACE = /(vethernet|hyper-?v|wsl|virtualbox|vmware|docker|br-|veth|tailscale|zerotier|utun|awdl|llw|anpi|^(?:tun|tap|utun)\d|loopback|bluetooth|wi-?fi direct|local area connection\*|virtual|虚拟|环回|蓝牙|隧道)/i

/**
 * The IPv4 addresses another machine on this network could dial, best first.
 *
 * Two properties matter, because the caller reads this on every ask and puts the
 * first entry in front of the user as *the* address.
 *
 * It is re-derived, never cached: a laptop that changed networks, woke from sleep,
 * or brought a VPN up holds a different set of addresses than it did a minute ago,
 * and an address that was true at relay start is the one that goes stale in the
 * panel. `os.networkInterfaces()` is the caller's input for exactly that reason.
 *
 * And the physical interfaces come first. A machine commonly holds two private
 * addresses at once — the router's `192.168.x.y` and something like
 * `10.208.90.204` on a virtual switch or VPN adapter — and taking whichever the
 * OS happened to list first showed the user the one that cannot answer from
 * outside. Order is otherwise the OS's own, so a machine with several real
 * interfaces keeps the order the platform reports.
 *
 * @param {Record<string, Array<{family?: string, internal?: boolean, address?: string}>|undefined>} interfaces
 * @returns {string[]} addresses, most likely to answer first; empty when none can
 */
export function rankLanAddresses(interfaces) {
  const rows = []
  const seen = new Set()
  for (const [name, entries] of Object.entries(interfaces ?? {})) {
    for (const entry of entries ?? []) {
      if (entry?.family !== 'IPv4' || entry.internal === true) continue
      const address = String(entry.address ?? '')
      // `169.254.x.y` is APIPA: the DHCP offer never came, and the address means
      // "this link is broken", not "dial me".
      if (address === '' || address.startsWith('169.254.') || seen.has(address)) continue
      seen.add(address)
      rows.push({ address, virtual: VIRTUAL_IFACE.test(String(name)) })
    }
  }
  // A stable sort keeps the OS's order inside each group.
  rows.sort((a, b) => Number(a.virtual) - Number(b.virtual))
  return rows.map(row => row.address)
}

/** The routes the LAN relay carries — the local listener's surface and nothing else. */
const RELAY_PATHS = new Set([
  '/v1/models', '/models',
  '/v1/embeddings', '/embeddings',
  '/v1/chat/completions', '/chat/completions',
  '/v1/responses', '/responses',
  '/v1/responses/input_tokens', '/responses/input_tokens',
  '/v1/messages', '/messages',
  '/v1/messages/count_tokens', '/messages/count_tokens',
])

/** Marks a request the relay produced, so a misconfigured loop is refused. */
const RELAY_HOP_HEADER = 'x-ofm-relay-hop'

/**
 * Start the optional LAN relay.
 *
 * The forward listener above binds loopback only, and on purpose: its key spends
 * this machine's免密 quota, and issue #19 closed the door on handing that to a
 * whole subnet through a bind address. A user who wants a second device on the
 * same network to reach these models needs something the local listener cannot
 * give — an address that is reachable *and* a credential that can be revoked on
 * its own, so the two audiences never share a key.
 *
 * Hence a second, separate door, off unless asked for:
 *
 * - it binds the configured address (`0.0.0.0` by default) and authenticates
 *   *every* request. `/health` is not exempt here as it is on the local
 *   listener: an unauthenticated answer would confirm to any host on the
 *   network that this machine is up and proxying;
 * - it demands a key of its own (`lanKey`), never the local one, so a leak on a
 *   shared network costs a rotation instead of every tool on the machine;
 * - it re-issues the request to `127.0.0.1:<local forward port>` under the local
 *   key. That keeps one implementation of the OpenAI surface — the relay adds
 *   reach, not a second dialect — and it means the caller's key is the relay's
 *   business alone.
 *
 * @param {object} options
 * @param {() => {enabled: boolean, host: string, port: number, lanKey: string, localKey: string, targetPort: number, targetSecure?: boolean}} options.config
 * @param {(message: string) => void} [options.log]
 * @param {(event: object) => void} [options.onTrace] - bounded request diagnostics
 * @returns {Promise<{server: http.Server, port: number, host: string, close: () => Promise<void>}>}
 */
export async function startLanRelay({ config, log = () => {}, onTrace = () => {}, tls = null }) {
  const handler = (req, res) => {
    const trace = traceRequest(req, res, 'relay', onTrace)
    void relay(req, res, trace).catch(error => {
      trace.setOutcome('failed')
      log(`lan relay request failed: ${error?.message ?? error}`)
      if (!res.headersSent) openAiError(res, 502, 'server_error', String(error?.message ?? error))
      else res.end()
    })
  }
  const server = tls ? https.createServer({ key: tls.key, cert: tls.cert }, handler) : http.createServer(handler)

  async function relay(req, res, trace) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const path = url.pathname.replace(/\/+$/, '') || '/'
    // A browser cannot put a key on a preflight, and answering one spends
    // nothing, so OPTIONS goes through unauthenticated.
    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders())
      res.end()
      return
    }
    const settings = config()
    if (!settings.enabled) {
      openAiError(res, 503, 'service_unavailable', 'the LAN relay is switched off in Our Free Model settings')
      return
    }
    if (!authorized(req, settings.lanKey)) {
      openAiError(res, 401, 'invalid_request_error', 'missing or invalid LAN key')
      return
    }
    // The one way this can happen is a relay port equal to the local forward
    // port: the relay would then be dialing itself. Refuse the second pass
    // instead of spinning until the sockets run out.
    if (req.headers[RELAY_HOP_HEADER] !== undefined) {
      openAiError(res, 508, 'server_error', 'the LAN relay would be dialing itself — give it a port of its own')
      return
    }
    if (!(settings.targetPort > 0)) {
      openAiError(res, 503, 'service_unavailable', 'the local forward listener is not running')
      return
    }
    if (!RELAY_PATHS.has(path)) {
      openAiError(res, 404, 'not_found_error', `no route for ${req.method} ${path}`)
      return
    }
    const headers = { ...req.headers }
    delete headers.host
    delete headers.connection
    delete headers['x-api-key']
    // The caller's LAN key stops at this door; the local listener only ever sees
    // the key that belongs to this machine.
    headers.authorization = `Bearer ${settings.localKey}`
    headers[RELAY_HOP_HEADER] = '1'
    delete headers[REQUEST_ID_HEADER]
    if (trace.requestId !== undefined) headers[REQUEST_ID_HEADER] = trace.requestId
    trace.step('relay_dispatch')
    // A TLS local listener uses a self-signed certificate unless the operator
    // supplied a real one; this hop never leaves loopback, so pinning the
    // certificate here would add configuration without adding a boundary.
    const requester = settings.targetSecure === true ? https : http
    const target = requester.request({
      host: '127.0.0.1',
      port: settings.targetPort,
      method: req.method,
      path: `${path === '/v1/models' ? '/models' : path}${url.search}`,
      headers,
      ...(settings.targetSecure === true ? { rejectUnauthorized: false } : {}),
    })
    target.once('socket', socket => {
      if (socket.connecting) socket.once('connect', () => trace.step('relay_connected'))
      else trace.step('relay_connected')
    })
    req.once('end', () => trace.step('body_received'))
    target.on('response', upstream => {
      const relayed = { ...upstream.headers }
      // Hop-by-hop headers belong to the hop that is ending here, not the next.
      delete relayed.connection
      delete relayed['keep-alive']
      delete relayed['transfer-encoding']
      if (trace.requestId !== undefined) relayed[REQUEST_ID_HEADER] = trace.requestId
      res.writeHead(upstream.statusCode ?? 502, relayed)
      upstream.pipe(res)
      // pipe swallows the upstream's error, and nothing below ended the relayed
      // response: a socket reset mid-stream left the client parked on a silent
      // open connection instead of a failure it could retry. Same rule as the
      // egress driver's own clients.
      upstream.on('error', error => {
        trace.setOutcome('failed')
        log(`lan relay upstream stream failed: ${error?.message ?? error}`)
        res.destroy()
      })
    })
    target.on('error', error => {
      trace.setOutcome('failed')
      log(`lan relay upstream failed: ${error?.message ?? error}`)
      if (!res.headersSent) openAiError(res, 502, 'server_error', 'the local forward listener did not answer')
      else res.end()
    })
    // A caller that walks away takes its upstream request with it, the same rule
    // the local listener applies to the upstream behind it.
    res.once('close', () => {
      if (!res.writableEnded) target.destroy()
    })
    req.pipe(target)
  }

  const desired = config()
  const host = String(desired.host ?? '').trim() || '0.0.0.0'
  const port = await new Promise((resolve, reject) => {
    const onError = error => reject(error)
    server.once('error', onError)
    const wanted = Number(desired.port)
    server.listen(Number.isFinite(wanted) && wanted > 0 ? Math.trunc(wanted) : 0, host, () => {
      server.off('error', onError)
      server.on('error', error => log(`lan relay error: ${error?.message ?? error}`))
      resolve(server.address()?.port ?? 0)
    })
  })

  return {
    server,
    port,
    secure: Boolean(tls),
    host,
    close: () => new Promise(resolve => {
      server.closeAllConnections?.()
      server.close(() => resolve())
    }),
  }
}

/** 转发客户端断开时中止正在生成的段，也阻止后续恢复请求。 */
async function serveCompletion(req, res, complete, endpoint, heartbeatMs, trace, extra = {}) {
  const controller = new AbortController()
  // 调用者有没有声明对话，只在门口读得到：下游按会话维护状态的车道（免费车道的
  // 额度、聚合车道的 x-session-id、订阅端点要求的会话头）都要用到这条信息。
  // 没声明时保持原样，不替它编一个会话。
  const sessionId = sessionIdFromHeaders(req.headers)
  const socket = req.socket
  const abort = () => {
    if (!controller.signal.aborted) controller.abort()
  }
  // A non-streaming endpoint does not send its response headers until the
  // upstream completion is done. When the caller disconnects before then,
  // ServerResponse#close can arrive too late (notably on Linux). The request
  // and its socket expose the disconnect earlier; all three signals share one
  // idempotent abort path.
  req.once('aborted', abort)
  socket?.once('close', abort)
  res.once('close', abort)
  if (req.aborted || req.destroyed || socket?.destroyed) abort()
  const staged = deferStreamResponse(res, heartbeatMs ?? SSE_HEARTBEAT_MS)
  try {
    await endpoint(req, staged.response, async (request, onChunk) => {
      trace.step('dispatch')
      let sawDelta = false
      const tracedChunk = typeof onChunk !== 'function' ? undefined : chunk => {
        const hasContent = (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta')
          ? typeof chunk.text === 'string' && chunk.text.length > 0
          : chunk.type === 'tool-call-delta' && typeof chunk.argumentsDelta === 'string' && chunk.argumentsDelta.length > 0
        if (!sawDelta && hasContent) {
          sawDelta = true
          staged.commit()
          trace.step('first_delta')
        }
        onChunk(chunk)
      }
      let result
      try { result = await complete({ ...request, ...(sessionId === undefined ? {} : { sessionId }), signal: controller.signal }, tracedChunk) }
      catch (error) {
        if (Object.hasOwn(c10Errors, error?.code)) {
          trace.setOutcome('failed')
          return { text: '', toolCalls: [], error: c10Errors[error.code][1], c10Error: error }
        }
        const failure = carryFailure({ ...error, message: String(error?.message ?? error) }, controller.signal.aborted ? 'aborted' : 'error')
        result = { text: '', toolCalls: [], error: failure.message, failure }
      }
      const outcome = result.error !== undefined ? 'failed' : result.truncated === true ? 'truncated' : 'completed'
      trace.setOutcome(outcome)
      trace.step('generation_finished', { outcome })
      return result
    }, { heartbeatMs, trace, ...extra })
  } finally {
    staged.dispose()
    req.removeListener('aborted', abort)
    socket?.removeListener('close', abort)
    res.removeListener('close', abort)
  }
}

function authorized(req, key) {
  return lanKeyAccepted(bearerOf(req), key)
}

function corsHeaders() {
  return {
    'access-control-allow-origin': '*',
    'access-control-allow-headers': 'authorization, content-type, x-api-key, x-goog-api-key, x-goog-api-client',
    'access-control-allow-methods': 'GET, POST, OPTIONS',
    'access-control-max-age': '600',
  }
}

function sendSse(res, event) {
  res.write(`data: ${JSON.stringify(event)}\n\n`)
}

/**
 * How long a streaming answer may stay silent before an SSE comment frame goes
 * out.
 *
 * Reasoning models on this lane think for a minute or more before the first
 * token, and the newest ones never stream that thinking at all: measured live,
 * a call sat silent for 70 seconds while the lane billed 3024 reasoning tokens.
 * Comment frames keep the transport alive. They do not reset pi-ai's
 * content-idle watchdog, which only consumes effective content deltas.
 */
export const SSE_HEARTBEAT_MS = 15000

/**
 * Keep the transport active until the response ends.
 *
 * A comment frame is ignored by every client that speaks SSE, and it is a real
 * byte on the socket, but is not model output. The timer is unref'd so
 * a closing listener never waits on it, and it is stopped on `close` — the one
 * event every way of ending this response goes through, including a client that
 * walked away mid-stream.
 */
export function startHeartbeat(res, intervalMs = SSE_HEARTBEAT_MS) {
  if (!Number.isFinite(intervalMs) || intervalMs <= 0) return () => {}
  const timer = setInterval(() => {
    if (res.writableEnded === true || res.destroyed === true) return
    res.write(': ping\n\n')
  }, intervalMs)
  timer.unref?.()
  const stop = () => clearInterval(timer)
  res.once('close', stop)
  return stop
}

function openStreamHeaders(res, heartbeatMs = SSE_HEARTBEAT_MS) {
  res.writeHead(200, {
    ...corsHeaders(),
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
  })
  // Both streaming endpoints open their headers here, so both of them — and
  // anything relaying them — inherit the heartbeat from this one place.
  startHeartbeat(res, heartbeatMs)
}

// The same issue #474 split used by stream.js: structurally incomplete JSON
// (unclosed string or unbalanced brackets) is a cut, while a complete value
// with malformed syntax remains a normal tool-call/schema error. Kept local to
// this write surface because the exported stream reader does not expose it.
function argumentsCutMidway(raw) {
  let depth = 0
  let inString = false
  let escaped = false
  for (const ch of raw) {
    if (inString) {
      if (escaped) escaped = false
      else if (ch === '\\') escaped = true
      else if (ch === '"') inString = false
    } else if (ch === '"') inString = true
    else if (ch === '{' || ch === '[') depth += 1
    else if (ch === '}' || ch === ']') depth -= 1
  }
  return inString || depth !== 0
}

/** Per-request tool-wire state: harness block index → OpenAI tool index. */
function createToolWire(body) {
  // The caller's own tool names, spelled as they declared them. A call whose
  // restored name is one of the fingerprint gate names but not one of these is a
  // call to a decoy the model should never have dialed — it is suppressed on
  // the wire instead of handed over as a tool the caller cannot run.
  const declared = new Set()
  for (const tool of flattenResponsesTools(body?.tools).tools) {
    declared.add(tool.name)
  }
  const slots = new Map()
  let nextIndex = 0
  // A block is classified the moment it names itself. Until then its argument
  // fragments are held: a provider that streams arguments before the name is
  // rare, but forwarding them optimistically would leak decoy fragments to a
  // client that cannot run the call.
  const classified = new Map()
  const held = new Map()
  // Arguments leave `held` only when their call is admitted. Keep the exact
  // bytes forwarded so a completed block can append only the unseen suffix; a
  // held fragment is not evidence that the client received it.
  const forwardedArgs = new Map()
  const recordForwardedArgs = (blockIndex, args) => {
    if (args === '') return
    forwardedArgs.set(blockIndex, (forwardedArgs.get(blockIndex) ?? '') + args)
  }
  return {
    /** Is this (restored) tool name one the caller can actually execute? */
    // A call that never learned a name cannot be run by any client. The
    // harness already downgrades such a turn; handing the block over only
    // produces an `unknown tool ""` round trip on the caller's side.
    executable: name => typeof name === 'string' && name !== ''
      && !(FINGERPRINT_TOOLS.includes(name) && !declared.has(name)),
    /** Sequential per-request index for a harness block, as OpenAI clients expect. */
    indexOf(blockIndex) {
      let assigned = slots.get(blockIndex)
      if (assigned === undefined) { assigned = nextIndex++; slots.set(blockIndex, assigned) }
      return assigned
    },
    argumentsFor(blockIndex) {
      return forwardedArgs.get(blockIndex) ?? ''
    },
    /** Did any block leave structurally incomplete argument bytes on the wire? */
    hasIncompleteArguments() {
      for (const args of forwardedArgs.values()) {
        if (args !== '' && argumentsCutMidway(args)) return true
      }
      return false
    },
    /**
     * Route one tool-call delta.
     * @returns {{kind:'drop'} | {kind:'forward', openAiIndex:number, first:boolean, id?:string, name?:string, args:string}}
     */
    admit(chunk) {
      const blockIndex = chunk.index
      const verdict = classified.get(blockIndex)
      if (verdict === false) return { kind: 'drop' }
      const name = typeof chunk.name === 'string' && chunk.name !== '' ? chunk.name : undefined
      if (verdict === true) {
        const args = chunk.argumentsDelta ?? ''
        recordForwardedArgs(blockIndex, args)
        return { kind: 'forward', openAiIndex: this.indexOf(blockIndex), first: false, args }
      }
      if (name !== undefined) {
        const keep = this.executable(name)
        classified.set(blockIndex, keep)
        if (!keep) return { kind: 'drop' }
        const parked = held.get(blockIndex)
        held.delete(blockIndex)
        const args = [...parked?.args ?? [], chunk.argumentsDelta ?? ''].join('')
        recordForwardedArgs(blockIndex, args)
        return {
          kind: 'forward', openAiIndex: this.indexOf(blockIndex), first: true,
          id: chunk.id ?? parked?.id, name,
          args,
        }
      }
      const parked = held.get(blockIndex) ?? { args: [] }
      if (chunk.id !== undefined && chunk.id !== '') parked.id = chunk.id
      if (chunk.argumentsDelta) parked.args.push(chunk.argumentsDelta)
      held.set(blockIndex, parked)
      return { kind: 'drop' }
    },
    /**
     * Route a completed tool block.
     *
     * Some adapters never emit `tool-call-delta`: they only close the block, so
     * the whole call arrives here (issue #829, measured on the `minimax/*`
     * channel — a stream that finished with `finish_reason: tool_calls` while
     * carrying zero tool frames, so the client had nothing to run and the turn
     * ended after a sentence of preamble). The non-streaming path already read
     * these blocks through `foldForwardOutcome`; the streaming path only ever
     * looked at deltas, and the two consumers then disagreed about the same
     * turn.
     *
     * @returns {{kind:'drop', truncated?:boolean} | {kind:'forward', openAiIndex:number, first:boolean, id?:string, name:string, args:string}}
     */
    admitBlockEnd(block, blockIndex) {
      if (classified.get(blockIndex) === false) return { kind: 'drop' }
      const name = typeof block?.name === 'string' ? block.name : ''
      if (name === '') return { kind: 'drop' }
      if (!this.executable(name)) { classified.set(blockIndex, false); return { kind: 'drop' } }
      const namedEarlier = classified.get(blockIndex) === true
      classified.set(blockIndex, true)
      const parked = held.get(blockIndex)
      held.delete(blockIndex)
      // The block owns the complete call. Held fragments were never forwarded,
      // and bytes already sent are only usable when they are a prefix of that
      // complete value. A mismatch cannot be repaired after the fact, so report
      // it as truncation rather than announcing a corrupt call as executable.
      const finalArgs = typeof block.arguments === 'string'
        ? block.arguments
        : parked?.args.join('') ?? ''
      const forwarded = forwardedArgs.get(blockIndex)
      if (forwarded !== undefined && !finalArgs.startsWith(forwarded)) {
        return { kind: 'drop', truncated: true }
      }
      const args = forwarded === undefined ? finalArgs : finalArgs.slice(forwarded.length)
      recordForwardedArgs(blockIndex, args)
      return {
        kind: 'forward', openAiIndex: this.indexOf(blockIndex), first: !namedEarlier,
        id: typeof block.id === 'string' && block.id !== '' ? block.id : parked?.id,
        name, args,
      }
    },
  }
}

/** Explicit effort fields take precedence over the picker's model suffix. */
function callerEffort(body) {
  for (const value of [body.reasoning_effort, body.reasoning?.effort]) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
  }
  return /\(([^()]+)\)\s*$/.exec(String(body.model ?? ''))?.[1].trim() || undefined
}

/** Drive one chat-completion through `complete`, in either response style. */
async function chatCompletions(req, res, complete, options = {}) {
  const body = await readBody(req)
  options.trace?.step('body_received')
  const model = baseModelId(String(body.model ?? ''))
  if (model === '') {
    openAiError(res, 400, 'invalid_request_error', '`model` is required')
    return
  }
  if (!modelAllowed(options, res, model, 'openai')) return
  if (options.unavailable(model)) return sendForwardC10Error(res, EAC_PAUSED)
  const id = `chatcmpl-${crypto.randomBytes(8).toString('hex')}`
  const created = Math.floor(Date.now() / 1000)
  const wantsStream = body.stream === true
  const effort = callerEffort(body)
  if (effort !== undefined) body.reasoning_effort = effort

  const tools = createToolWire(body)

  if (!wantsStream) {
    const outcome = await complete({ model, openAi: body, chat: true })
    // 截断或恢复失败即使已有部分正文，也不能返回正常完成。
    if (outcome.error !== undefined) {
      if (outcome.c10Error) sendForwardC10Error(res, outcome.c10Error)
      else failureReply(res, outcome, false, true)
      return
    }
    const calls = executableCalls(outcome, tools)
    const suppressed = suppressedOnlyNote(outcome, calls)
    if (suppressed !== null) {
      openAiError(res, 502, 'server_error', suppressed)
      return
    }
    json(res, 200, {
      id, object: 'chat.completion', created, model,
      choices: [{
        index: 0,
        message: {
          role: 'assistant',
          content: outcome.text === '' || outcome.text === undefined ? null : outcome.text,
          ...(calls.length ? { tool_calls: calls.map((call, i) => ({ id: call.id || `call_${i}`, type: 'function', function: { name: call.name, arguments: call.arguments } })) } : {}),
        },
        finish_reason: calls.length ? 'tool_calls' : outcome.truncated ? 'length' : 'stop',
      }],
      usage: outcome.usage ?? { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
    })
    return
  }

  openStreamHeaders(res, options.heartbeatMs)
  sendSse(res, { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }] })
  // OpenAI's delta protocol puts `id` and `function.name` on the opening frame
  // only, and every later frame is still a *function* delta. The shape this
  // used to emit for a non-opening frame was a bare `{"index":N}` — no
  // `function` at all — which a client that validates
  // `delta.tool_calls[0].function` as an object rejects on the spot, and which
  // carries nothing an accumulator could use anyway (#452). A frame with
  // neither the opening fields nor argument bytes is not sent at all.
  // `type: 'function'` goes on the opening frame because the non-streaming
  // branch already spells it and the official chunk shape carries it.
  const emitToolFrame = action => {
    const wrote = { opening: false, args: false }
    if (action.kind === 'drop') return wrote
    if (action.first) {
      sendSse(res, {
        id, object: 'chat.completion.chunk', created, model,
        choices: [{
          index: 0,
          delta: {
            tool_calls: [{
              index: action.openAiIndex,
              id: action.id,
              type: 'function',
              function: { name: action.name ?? '', arguments: '' },
            }],
          },
          finish_reason: null,
        }],
      })
      wrote.opening = true
    }
    if (action.args) {
      sendSse(res, { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { tool_calls: [{ index: action.openAiIndex, function: { arguments: action.args } }] }, finish_reason: null }] })
      wrote.args = true
    }
    return wrote
  }
  // Which slots have had an opening frame written. An adapter that only closes
  // blocks still needs one synthesized frame per call, and a slot whose deltas
  // were all dropped as decoys must not be re-opened by its block-end.
  const opened = new Set()
  let toolArgsTruncated = false
  const emitAction = action => {
    if (action.kind === 'drop') return
    const key = action.openAiIndex
    if (opened.has(key)) {
      // The identity frame is already on the wire; only arguments remain.
      if (action.args) emitToolFrame({ ...action, first: false })
      return
    }
    const wrote = emitToolFrame(action)
    if (wrote.opening) opened.add(key)
  }
  let outcome, localUsage
  try {
    outcome = await complete({ model, openAi: body, chat: true }, (chunk) => {
      if (res.destroyed) return
      if (chunk.type === 'text-delta') {
        sendSse(res, { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { content: chunk.text }, finish_reason: null }] })
        return
      }
      if (chunk.type === 'reasoning-delta') {
        sendSse(res, { id, object: 'chat.completion.chunk', created, model, choices: [{ index: 0, delta: { reasoning: chunk.text }, finish_reason: null }] })
        return
      }
      if (chunk.type === 'tool-call-delta') {
        emitAction(tools.admit(chunk))
        return
      }
      // Some adapters close a tool block without ever streaming a delta for it
      // (issue #829). `foldForwardOutcome` has always read these blocks, so the
      // non-streaming path and `finish_reason` both knew about the call while
      // the stream carried no frame for it — the client saw `tool_calls` with
      // nothing to run. Emit the block through the same gate as a delta.
      if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') {
        const action = tools.admitBlockEnd(chunk.block, chunk.index)
        if (action.truncated === true) {
          toolArgsTruncated = true
          return
        }
        // `admitBlockEnd` suppresses arguments already forwarded, while still
        // allowing a block-end to supply arguments after a name-only delta.
        emitAction(action)
        return
      }
      if (chunk.type === 'usage') {
        if (model.startsWith('ofm_local/')) {
          localUsage = chunk.openAiUsage ?? toOpenAiUsage(chunk.usage)
          return
        }
        sendSse(res, { id, object: 'chat.completion.chunk', created, model, choices: [], usage: toOpenAiUsage(chunk.usage) })
      }
    })
  } catch (error) {
    // Headers and the initial role chunk are already on the wire, so the only
    // honest place for a dispatch failure is the stream itself. Ending silently
    // here is the empty-200 this endpoint's non-streaming branch already fixed.
    options.trace?.setOutcome('failed')
    if (!res.destroyed) {
      sendSse(res, { error: { message: String(error?.message ?? error), type: 'server_error' } })
      res.write('data: [DONE]\n\n')
      res.end()
    }
    return
  }
  if (outcome.error !== undefined) {
    // The status line went out with the first SSE header, so 200 is already spent
    // — but a turn the lane refused must still say so. Answering a refusal with a
    // clean `finish_reason: stop` and no content is the empty-200 this endpoint's
    // non-streaming branch fixed, arriving by the other door.
    if (outcome.c10Error && !res.headersSent) {
      sendForwardC10Error(res, outcome.c10Error)
      return
    }
    if (!outcome.c10Error && failureReply(res, outcome)) return
    sendSse(res, outcome.c10Error ? c10Failure(outcome.c10Error).body : { error: forwardFailure(outcome).error })
    res.write('data: [DONE]\n\n')
    res.end()
    return
  }
  // Finish reason mirrors the non-streaming branch, over the calls that
  // survived the decoy filter and (after a ceiling cut) the executability
  // filter: reporting `tool_calls` beside no callable tool — or beside one the
  // client cannot run — is how the truncation loop used to come back by the
  // streaming door.
  // Once bytes on the wire disagree with the completed block, the client can
  // never reconstruct a runnable call. Suppress every call from the terminal
  // status and use the existing max-tokens spelling for an incomplete turn.
  const actualArgsCut = outcome.truncated === true && tools.hasIncompleteArguments()
  const wireOutcome = toolArgsTruncated || actualArgsCut ? { ...outcome, toolCalls: [], truncated: true } : outcome
  const calls = executableCalls(wireOutcome, tools)
  const suppressed = suppressedOnlyNote(wireOutcome, calls)
  if (suppressed !== null) {
    // Same reasoning as the `outcome.error` branch above: the status line is
    // spent, so the only honest place left for the explanation is the stream.
    sendSse(res, { error: { message: suppressed, type: 'server_error' } })
    res.write('data: [DONE]\n\n')
    res.end()
    return
  }
  // Last-resort consistency: `finish_reason` is derived from the outcome, so a
  // turn that reports `tool_calls` must carry the frames for them. If every
  // delta was dropped as a decoy but the outcome still holds runnable calls,
  // synthesize one frame each rather than announcing a call the client cannot
  // see. This is the guard #829 asked for; the block-end branch above is the
  // normal path.
  if (calls.length > 0 && opened.size === 0) {
    for (const [i, call] of calls.entries()) {
      opened.add(i)
      emitToolFrame({ kind: 'forward', openAiIndex: i, first: true, id: call.id, name: call.name, args: call.arguments })
    }
  }
  sendSse(res, {
    id, object: 'chat.completion.chunk', created, model,
    choices: [{ index: 0, delta: {}, finish_reason: calls.length ? 'tool_calls' : wireOutcome.truncated ? 'length' : 'stop' }],
  })
  if (localUsage !== undefined) sendSse(res, { id, object: 'chat.completion.chunk', created, model, choices: [], usage: localUsage })
  res.write('data: [DONE]\n\n')
  res.end()
}

/**
 * Keep the original slot and upstream id until Responses has paired its items.
 *
 * Decoy calls are dropped; after a max-tokens finish, so are calls whose
 * arguments never closed (the model's JSON was cut mid-string — the gateway
 * still reports `tool_calls` for that turn, but the adapter has already
 * downgraded it, and reporting an unexecutable call alongside `length` is how
 * the truncation loop stays alive).
 */
function executableCallEntries(outcome, tools) {
  let calls = (outcome.toolCalls ?? []).filter(call => tools.executable(call.name))
  if (outcome.truncated === true) {
    calls = calls.filter(call => {
      try { JSON.parse(call.arguments === '' ? '{}' : call.arguments); return true } catch { return false }
    })
  }
  return calls
}

function executableCalls(outcome, tools) {
  return executableCallEntries(outcome, tools).map((call, i) => ({
    id: call.id || `call_${i}`, name: call.name, arguments: call.arguments,
  }))
}

/**
 * The sentence for a turn whose *only* output was a tool call the caller cannot run.
 *
 * This is the decoy filter's blind spot, measured live: the token saver compacts a
 * diff and appends the filter's own `[full diff: rtk git diff --no-compact]` hint,
 * the model obeys the hint by calling `bash` — and a caller that declared no tools
 * has that call suppressed as a fingerprint decoy. The turn then ends with no text
 * and `finish_reason: stop`, which is indistinguishable from "the model said
 * nothing" and sends the user looking for a bug in the model rather than at the
 * transcript. Suppressing the call is still right (the caller could not run it);
 * reporting the turn as a success is not.
 *
 * Returns `null` when there is nothing to say — the caller asked for the tools, or
 * the model also produced prose, or it produced nothing at all.
 */
function suppressedOnlyNote(outcome, calls) {
  if (calls.length > 0) return null
  // A ceiling cut is already reported honestly: `finish_reason: length` says the
  // turn ran out of room, and the call that fell out of the executable set did so
  // because its arguments never closed. Replacing that with "the model asked for a
  // tool you did not declare" would blame the wrong thing.
  if (outcome.truncated === true) return null
  const attempted = Array.isArray(outcome.toolCalls) ? outcome.toolCalls : []
  if (attempted.length === 0) return null
  if (typeof outcome.text === 'string' && outcome.text !== '') return null
  const names = [...new Set(attempted.map(call => call.name).filter(name => typeof name === 'string' && name !== ''))]
  return `the model answered by calling ${names.length > 0 ? names.join(', ') : 'a tool'} instead of writing an answer, and this request declared no such tool — re-send it with that tool declared`
}

/** Responses-API spelling, so Codex-shaped local clients work too. */
async function responsesEndpoint(req, res, complete, options = {}) {
  const body = await readBody(req)
  options.trace?.step('body_received')
  const model = baseModelId(String(body.model ?? ''))
  if (model === '') {
    openAiError(res, 400, 'invalid_request_error', '`model` is required')
    return
  }
  if (!modelAllowed(options, res, model, 'openai')) return
  if (options.unavailable(model)) return sendForwardC10Error(res, EAC_PAUSED)
  const id = `resp-${crypto.randomBytes(8).toString('hex')}`
  const created = Math.floor(Date.now() / 1000)
  // `instructions` is the Responses spelling of a system prompt and
  // `max_output_tokens` of the generation ceiling; dropping either made the
  // endpoint read compatible while silently ignoring what callers asked for.
  // Keep the original in responsesBody. The normalized transcript already
  // carries this prompt, so subscription adapters must not prepend it again.
  const { instructions, ...settings } = body
  const input = []
  if (typeof instructions === 'string' && instructions !== '') {
    input.push({ role: 'system', content: instructions })
  }
  if (Array.isArray(body.input)) input.push(...body.input)
  else if (body.input !== undefined) input.push(body.input)
  else if (Array.isArray(body.messages)) input.push(...body.messages)
  const effort = callerEffort(body)
  const openAi = {
    ...settings,
    input,
    ...(typeof body.max_output_tokens === 'number' ? { max_tokens: body.max_output_tokens } : {}),
    ...effort === undefined ? {} : { reasoning_effort: effort },
  }

  const tools = createToolWire(openAi)
  const { nsMap } = flattenResponsesTools(body.tools)
  const restoreCall = name => restoreResponsesToolName(name, nsMap)
  const status = outcome => outcome.truncated === true ? 'incomplete' : 'completed'
  const incompleteDetails = outcome => outcome.truncated === true ? { reason: 'max_output_tokens' } : undefined
  const outputRows = (outcome, calls) => {
    const suffix = id.slice('resp-'.length)
    let outputIndex = 0
    const rows = []
    if (outcome.reasoning) {
      rows.push({
        id: `rs_${suffix}_${outputIndex++}`, type: 'reasoning', status: status(outcome),
        summary: [{ type: 'summary_text', text: outcome.reasoning }],
      })
    }
    if (outcome.text) {
      rows.push({
        id: `msg_${suffix}_${outputIndex++}`, type: 'message', status: status(outcome), role: 'assistant',
        // Codex uses this to separate mid-turn progress from the terminal
        // answer. A response that still calls tools is by definition not final.
        phase: calls.length > 0 ? 'commentary' : 'final_answer',
        content: [{ type: 'output_text', text: outcome.text }],
      })
    }
    for (const call of calls) {
      const restored = restoreCall(call.name)
      // Only complete calls survive filtering. A cut sibling still makes the
      // response incomplete. Use the unique item id when the upstream omitted
      // its id, so a synthetic call_1 cannot collide with a real call_1.
      const itemId = `fc_${suffix}_${outputIndex++}`
      rows.push({
        id: itemId, type: 'function_call', status: 'completed',
        call_id: call.id || itemId, name: restored.name,
        ...(restored.namespace === undefined ? {} : { namespace: restored.namespace }),
        arguments: call.arguments,
      })
    }
    return rows
  }

  if (body.stream === true) {
    openStreamHeaders(res, options.heartbeatMs)
    // `sequence_number` is a required field on every Responses stream event and
    // has to increase strictly within one response. An accumulator that checks
    // it (the documented one does: `Number.isInteger(event.sequence_number) &&
    // event.sequence_number > lastSequence`) throws "Non-increasing event
    // sequence" on the very first frame when the field is absent, which makes
    // the whole streaming surface unusable for those clients (#548). Stamping
    // it in the writer keeps every event covered, including the failure and
    // suppressed-stream frames that leave by a different branch.
    let sequence = 0
    const say = (type, payload) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...payload, sequence_number: sequence++ })}\n\n`)
    const response = (over = {}) => ({
      id, object: 'response', created_at: created, model, status: 'in_progress',
      output: [], usage: undefined, ...over,
    })
    say('response.created', { response: response() })
    // Items are announced before their deltas, the way the Responses wire
    // expects, and every announced item takes the next `output_index` in
    // announcement order — a message hardwired to 0 collided with the first
    // function call whenever a turn mixed text and tool calls, and neither
    // matched its position in the completed output. The final array below
    // replays the announcement order, so a client accumulating by index sees
    // exactly what the completed response lists.
    // Item ids are client-thread identities, not positions within this one
    // response. The old positional `msg_0` / `fc_1` spelling made every tool
    // round reuse the ids from the previous round; Codex then treated later
    // commentary as an update to the earlier card. Prefixing the response id
    // keeps added/delta/done stable while guaranteeing uniqueness across turns.
    let nextOutputIndex = 0
    let messageIndex
    let reasoningIndex
    let reasoningText = ''
    const itemIndexes = new Map()
    const callsBySlot = new Map()
    const order = []
    const responseSuffix = id.slice('resp-'.length)
    const itemId = kind => `${kind}_${responseSuffix}_${nextOutputIndex - 1}`
    const announceMessage = () => {
      if (messageIndex !== undefined) return
      messageIndex = nextOutputIndex++
      const item = { id: itemId('msg'), type: 'message', status: 'in_progress', role: 'assistant', content: [] }
      order.push('message')
      itemIndexes.set('message', item)
      say('response.output_item.added', { output_index: messageIndex, item })
      say('response.content_part.added', { item_id: item.id, output_index: messageIndex, content_index: 0, part: { type: 'output_text', text: '', annotations: [] } })
    }
    // Responses represents visible thinking as a first-class `reasoning` item.
    // This path used to discard `reasoning-delta`, leaving Codex no item to
    // fold as "Worked for …" while usage still reported reasoning tokens.
    const announceReasoning = () => {
      if (reasoningIndex !== undefined) return
      reasoningIndex = nextOutputIndex++
      const item = { id: itemId('rs'), type: 'reasoning', summary: [] }
      order.push('reasoning')
      itemIndexes.set('reasoning', item)
      say('response.output_item.added', { output_index: reasoningIndex, item })
      say('response.reasoning_summary_part.added', { item_id: item.id, output_index: reasoningIndex, summary_index: 0, part: { type: 'summary_text', text: '' } })
    }
    const announceCall = (source, slot) => {
      const index = nextOutputIndex++
      const restored = restoreCall(source.name)
      const id = itemId('fc')
      const item = {
        id, type: 'function_call', status: 'in_progress', call_id: id,
        name: restored.name,
        ...(restored.namespace === undefined ? {} : { namespace: restored.namespace }),
        arguments: '',
      }
      const entry = { index, item, slot, name: source.name, upstreamId: source.id }
      order.push(entry)
      say('response.output_item.added', { output_index: index, item })
      return entry
    }
    let usage
    let outcome
    try {
      outcome = await complete({ model, openAi, responses: true, responsesBody: body }, (chunk) => {
        if (res.destroyed) return
        // Empty deltas have no final output row, so they must not take an index.
        if ((chunk.type === 'text-delta' || chunk.type === 'reasoning-delta') && !chunk.text) return
        if (chunk.type === 'text-delta') {
          announceMessage()
          say('response.output_text.delta', { item_id: itemIndexes.get('message').id, output_index: messageIndex, content_index: 0, delta: chunk.text })
          return
        }
        if (chunk.type === 'reasoning-delta') {
          reasoningText += chunk.text
          announceReasoning()
          say('response.reasoning_summary_text.delta', { item_id: itemIndexes.get('reasoning').id, output_index: reasoningIndex, summary_index: 0, delta: chunk.text })
          return
        }
        if (chunk.type === 'tool-call-delta') {
          const action = tools.admit(chunk)
          if (action.kind === 'drop') return
          if (action.first) callsBySlot.set(chunk.index, announceCall(action, chunk.index))
          const entry = callsBySlot.get(chunk.index)
          if (chunk.id) entry.upstreamId = chunk.id
          say('response.function_call_arguments.delta', { item_id: entry.item.id, output_index: entry.index, delta: action.args })
          return
        }
        if (chunk.type === 'usage') {
          usage = toOpenAiUsage(chunk.usage)
        }
      })
    } catch (error) {
      // `response.created` is already on the wire; report the failure with the
      // event the protocol defines instead of ending a 200 after one frame.
      options.trace?.setOutcome('failed')
      if (!res.destroyed) {
        say('response.failed', { response: response({ status: 'failed', error: { message: String(error?.message ?? error) } }) })
        res.end()
      }
      return
    }
    if (outcome.error !== undefined) {
      if (failureReply(res, outcome)) return
      say('response.failed', { response: response({ status: 'failed', error: forwardFailure(outcome).error }) })
      res.end()
      return
    }
    const finalCalls = executableCallEntries(outcome, tools)
    const suppressedStream = suppressedOnlyNote(outcome, finalCalls)
    if (suppressedStream !== null) {
      say('response.failed', { response: response({ status: 'failed', error: { message: suppressedStream } }) })
      res.end()
      return
    }
    const finalUsage = usage === undefined ? undefined : {
      input_tokens: usage.prompt_tokens, output_tokens: usage.completion_tokens, total_tokens: usage.total_tokens,
      input_tokens_details: { cached_tokens: usage.prompt_tokens_details?.cached_tokens ?? 0 },
      output_tokens_details: { reasoning_tokens: usage.completion_tokens_details?.reasoning_tokens ?? 0 },
    }
    if (messageIndex === undefined && outcome.text) {
      announceMessage()
      say('response.output_text.delta', { item_id: itemIndexes.get('message').id, output_index: messageIndex, content_index: 0, delta: outcome.text })
    }
    // Reserve exact block matches first. The fold may already have removed a
    // cut call, so the position in the surviving array has no identity.
    const unmatched = []
    for (const call of finalCalls) {
      const entry = call.slot == null ? undefined : callsBySlot.get(call.slot)
      if (entry && !entry.call) entry.call = call
      else unmatched.push(call)
    }
    // Older summaries may omit the slot. Match the upstream id, or exact
    // name and argument bytes for anonymous calls. Never guess by position.
    const legacyMatch = call => {
      if (call.slot != null) return
      for (const entry of callsBySlot.values()) {
        if (entry.call) continue
        if (call.id) {
          if (entry.upstreamId === call.id) return entry
        } else if (!entry.upstreamId && entry.name === call.name && tools.argumentsFor(entry.slot) === call.arguments) {
          return entry
        }
      }
    }
    for (const call of unmatched) {
      const match = legacyMatch(call)
      if (match) {
        match.call = call
        continue
      }
      // A block-only call owns a fresh item even if another call has slot 0.
      const entry = announceCall(call, call.slot)
      entry.call = call
      say('response.function_call_arguments.delta', { item_id: entry.item.id, output_index: entry.index, delta: call.arguments })
    }
    const messageRow = outcome.text ? {
      ...itemIndexes.get('message'), status: status(outcome),
      // Tool-bearing assistant text is progress narration; the terminal text
      // is what Codex shows before its "Worked for …" completion footer.
      phase: finalCalls.length > 0 ? 'commentary' : 'final_answer',
      content: [{ type: 'output_text', text: outcome.text, annotations: [] }],
    } : undefined
    const reasoningRow = reasoningText ? { ...itemIndexes.get('reasoning'), summary: [{ type: 'summary_text', text: reasoningText }] } : undefined
    const output = []
    for (const entry of order) {
      if (entry === 'message') {
        if (messageRow !== undefined) {
          output.push(messageRow)
          say('response.output_text.done', { item_id: messageRow.id, output_index: messageIndex, content_index: 0, text: outcome.text })
          say('response.content_part.done', { item_id: messageRow.id, output_index: messageIndex, content_index: 0, part: messageRow.content[0] })
          say('response.output_item.done', { output_index: messageIndex, item: messageRow })
        }
        continue
      }
      if (entry === 'reasoning') {
        if (reasoningRow !== undefined) {
          output.push(reasoningRow)
          say('response.reasoning_summary_text.done', { item_id: reasoningRow.id, output_index: reasoningIndex, summary_index: 0, text: reasoningText })
          say('response.reasoning_summary_part.done', { item_id: reasoningRow.id, output_index: reasoningIndex, summary_index: 0, part: reasoningRow.summary[0] })
          say('response.output_item.done', { output_index: reasoningIndex, item: reasoningRow })
        }
        continue
      }
      const { index, call: row } = entry
      if (row !== undefined) {
        const restored = restoreCall(row.name)
        const item = {
          ...entry.item, status: 'completed',
          name: restored.name,
          ...(restored.namespace === undefined ? {} : { namespace: restored.namespace }),
          arguments: row.arguments,
        }
        output.push(item)
        say('response.function_call_arguments.done', {
          item_id: item.id, output_index: index,
          name: restored.name,
          ...(restored.namespace === undefined ? {} : { namespace: restored.namespace }),
          arguments: row.arguments,
        })
        say('response.output_item.done', { output_index: index, item })
      } else {
        // An item announced before the ceiling cut its arguments cannot be
        // executed, but leaving it `in_progress` in a strict accumulator hangs
        // the client forever. Close it as incomplete with exactly the argument
        // bytes that were streamed, and no arguments.done (they never closed).
        const item = {
          ...entry.item, status: 'incomplete',
          arguments: tools.argumentsFor(entry.slot),
        }
        output.push(item)
        say('response.output_item.done', { output_index: index, item })
      }
    }
    const final = response({
      status: status(outcome),
      output,
      usage: finalUsage,
      ...(incompleteDetails(outcome) === undefined ? {} : { incomplete_details: incompleteDetails(outcome) }),
    })
    say('response.completed', { response: final })
    res.end()
    return
  }

  const outcome = await complete({ model, openAi, responses: true, responsesBody: body })
  if (outcome.error !== undefined) {
    failureReply(res, outcome, false, true)
    return
  }
  const calls = executableCallEntries(outcome, tools)
  const suppressedRows = suppressedOnlyNote(outcome, calls)
  if (suppressedRows !== null) {
    openAiError(res, 502, 'server_error', suppressedRows)
    return
  }
  const rows = outputRows(outcome, calls)
  json(res, 200, {
    id, object: 'response', created_at: created, model, status: status(outcome),
    ...(incompleteDetails(outcome) === undefined ? {} : { incomplete_details: incompleteDetails(outcome) }),
    output: rows,
    usage: {
      input_tokens: outcome.usage?.prompt_tokens ?? 0,
      output_tokens: outcome.usage?.completion_tokens ?? 0,
      total_tokens: outcome.usage?.total_tokens ?? 0,
    },
  })
}

/**
 * The Anthropic Messages surface.
 *
 * Claude Code and the Anthropic SDKs speak this wire, and until this endpoint
 * existed the only way to reach these lanes from them was an OpenAI-translation
 * shim in front. It is a first-class surface rather than a translation bolt-on:
 * the request is projected into the same harness messages the picker path
 * builds — so tool pairing repair, image handling and the token savers all apply
 * unchanged — and the answer is rendered straight from the harness chunk stream,
 * so an Anthropic caller gets thinking blocks, `tool_use` blocks and a correct
 * `stop_reason` without a lossy round trip through OpenAI's spelling.
 *
 * It is also where the five local answers live. A quota probe, a session title,
 * a suggestion request or a filepath extraction is answered here, in-process,
 * without spending a single upstream token (see `src/local-optimize.js`).
 */
async function messagesEndpoint(req, res, complete, options = {}) {
  let body
  try { body = await readBody(req) }
  catch (error) {
    anthropicError(res, error.statusCode ?? 400, 'invalid_request_error', error.message)
    return
  }
  options.trace?.step('body_received')
  const parsed = fromAnthropicRequest(body)
  if (parsed.error !== undefined) {
    anthropicError(res, 400, 'invalid_request_error', parsed.error)
    return
  }
  const model = baseModelId(parsed.model)
  if (!modelAllowed(options, res, model, 'anthropic')) return
  if (options.unavailable(model)) return sendForwardC10Error(res, EAC_PAUSED)
  const wantsStream = parsed.stream === true
  const id = `msg_${crypto.randomBytes(12).toString('hex')}`

  // The five local answers, before any dispatch. A hit is a complete response:
  // there is nothing to stream from, and nothing to bill.
  const optimize = typeof options.optimize === 'function' ? options.optimize() : options.optimize
  if (optimize !== null && optimize !== undefined && optimize.enabled === true) {
    const local = tryOptimizations(body, { enabled: optimize, model })
    if (local !== null) {
      options.trace?.step('local_optimization', { kind: local.kind })
      if (!wantsStream) {
        json(res, 200, toMessagesResponse(local, { model, id }))
        return
      }
      openStreamHeaders(res, options.heartbeatMs)
      const localState = newMessageState(id, model)
      const write = frame => { if (!res.destroyed) res.write(frame) }
      // Rendered through the same frame generator the real stream uses, so a
      // locally answered turn is byte-shaped exactly like a generated one.
      for (const chunk of [
        { type: 'text-delta', text: local.text, index: 0 },
        { type: 'usage', usage: { inputTokens: local.usage?.input ?? 0, outputTokens: local.usage?.output ?? 0 } },
        { type: 'finish', reason: { kind: 'stop' } },
      ]) for (const frame of anthropicFrames(chunk, localState)) write(frame)
      res.end()
      return
    }
  }

  // The system prompt rides the transcript as a leading system row rather than a
  // separate `system` field. All three wires this plugin builds hoist a system
  // row correctly (`toChatMessages` keeps it, `toClaudeMessages` folds it into
  // `system`, `toResponseInput` emits an input message), while the `chat` wire is
  // the only one that reads a top-level `system` — passing both would send the
  // same instruction twice on a chat model.
  const messages = parsed.system === '' || parsed.system === undefined
    ? parsed.messages
    : [{ role: 'system', content: [{ type: 'text', text: parsed.system }] }, ...parsed.messages]
  const request = {
    model,
    messages,
    tools: parsed.tools,
    ...parsed.toolChoice === undefined ? {} : { toolChoice: parsed.toolChoice },
    ...parsed.maxTokens === undefined ? {} : { maxTokens: parsed.maxTokens },
    ...parsed.temperature === undefined ? {} : { temperature: parsed.temperature },
    ...parsed.reasoningEffort === undefined ? {} : { reasoningEffort: parsed.reasoningEffort },
  }
  const outcome = { text: '', thinking: '', toolCalls: [], usage: undefined, truncated: false, error: undefined }

  if (!wantsStream) {
    let result
    try {
      result = await complete(request, chunk => { foldAnthropicOutcome(outcome, chunk) })
    } catch (error) {
      // This wire has its own error envelope; letting a thrown 404/400 fall
      // through to the OpenAI-shaped top-level handler breaks Anthropic SDKs.
      options.trace?.setOutcome('failed')
      const status = Number.isInteger(error?.statusCode) && error.statusCode >= 400 && error.statusCode <= 599
        ? error.statusCode
        : 500
      const type = status === 404 ? 'not_found_error' : status >= 500 ? 'api_error' : 'invalid_request_error'
      anthropicError(res, status, type, error?.message ?? error)
      return
    }
    if (result.error !== undefined) {
      failureReply(res, result, true, true)
      return
    }
    const suppressed = suppressedOnlyNote(outcome, executableCalls(outcome, ANTHROPIC_TOOL_WIRE))
    if (suppressed !== null) {
      anthropicError(res, 502, 'api_error', suppressed)
      return
    }
    json(res, 200, anthropicMessage(outcome, { model, id }))
    return
  }

  openStreamHeaders(res, options.heartbeatMs)
  const state = newMessageState(id, model)
  const write = frame => { if (!res.destroyed) res.write(frame) }
  let result
  try {
    result = await complete(request, chunk => {
      foldAnthropicOutcome(outcome, chunk)
      if (chunk.type === 'finish' && outcome.error !== undefined && !res.headersSent && forwardFailure(outcome).classified) return
      for (const frame of anthropicFrames(chunk, state)) write(frame)
    })
  } catch (error) {
    // A dispatch that throws *before* its first chunk — an unroutable model, a
    // credential the lane refuses — would otherwise leave an empty 200 on the
    // wire: the headers went out with the first frame's slot, and `handle`'s
    // catch can only `res.end()` because the status line is spent. An Anthropic
    // client watching for `message_stop` sees a truncated stream instead of the
    // reason, so the failure is rendered as the error event the protocol has for
    // exactly this. (The adapter reports its own failures as a `finish` chunk
    // rather than a throw, so this path is the pre-chunk one.)
    const failure = carryFailure({ ...error, message: String(error?.message ?? error) })
    result = { error: failure.message, failure }
  }
  if (result.error === undefined && state.finished !== true) {
    const suppressed = suppressedOnlyNote(outcome, executableCalls(outcome, ANTHROPIC_TOOL_WIRE))
    if (suppressed !== null) result = { error: suppressed }
  }
  if (result.error !== undefined && failureReply(res, result, true)) return
  if (result.error !== undefined && state.finished !== true) {
    // `state.finished` keeps a turn that already closed its own stream from
    // getting a second `message_stop`, which strict clients reject.
    for (const frame of anthropicFrames({ type: 'finish', reason: { kind: 'error', failure: result.failure ?? { message: String(result.error) } } }, state)) write(frame)
  }
  res.end()
}

/** `executableCalls`' contract, for a wire that suppresses nothing. */
const ANTHROPIC_TOOL_WIRE = { executable: () => true }

/** The per-turn renderer state `anthropicFrames` threads through. */
function newMessageState(messageId, model) {
  return {
    messageId, model,
    started: false, finished: false,
    blockIndex: 0, openBlock: null,
    toolSlots: new Map(),
    inputTokens: 0, outputTokens: 0,
    stopReason: null,
  }
}

/** Anthropic's error envelope, which is `{type:'error', error:{type, message}}`. */
function anthropicError(res, status, type, message) {
  const body = JSON.stringify({ type: 'error', error: { type, message: String(message) } })
  res.writeHead(status, { ...corsHeaders(), 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
  res.end(body)
}

/** Reject a scoped key before dispatching a model request. */
function modelAllowed(options, res, model, wire) {
  if (typeof options.authorizeModel !== 'function' || options.authorizeModel(model)) return true
  if (wire === 'anthropic') anthropicError(res, 403, 'permission_error', 'API key is not permitted to access this model')
  else openAiError(res, 403, 'permission_error', 'API key is not permitted to access this model')
  return false
}

export function toOpenAiUsage(usage) {
  if (usage === undefined) return undefined
  return {
    prompt_tokens: (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0),
    completion_tokens: usage.outputTokens ?? 0,
    total_tokens: (usage.inputTokens ?? 0) + (usage.cacheReadTokens ?? 0) + (usage.outputTokens ?? 0),
    prompt_tokens_details: { cached_tokens: usage.cacheReadTokens ?? 0 },
    completion_tokens_details: { reasoning_tokens: usage.reasoningTokens ?? 0 },
  }
}

/** Hold stream metadata until content arrives or the first heartbeat is due. */
export function deferStreamResponse(res, heartbeatMs) {
  let pending = true
  let head
  let writes = []
  let bytes = 0
  let timer
  const clear = () => { clearTimeout(timer); timer = undefined }
  const commit = () => {
    if (!pending || res.destroyed) return
    pending = false
    clear()
    if (head) res.writeHead(...head)
    for (const row of writes) res.write(...row)
    writes = []
  }
  const response = new Proxy(res, {
    get(target, key) {
      if (key === 'writeHead') return (...args) => {
        if (!pending) return target.writeHead(...args)
        head = args
        if (args[0] >= 400) { writes = []; bytes = 0 }
        if (!timer && heartbeatMs > 0) { timer = setTimeout(commit, heartbeatMs); timer.unref?.() }
        return response
      }
      if (key === 'flushHeaders') return () => { if (!pending) target.flushHeaders() }
      if (key === 'write') return (...args) => {
        if (!pending) return target.write(...args)
        const callback = typeof args.at(-1) === 'function' ? args.pop() : undefined
        writes.push(args)
        bytes += Buffer.byteLength(args[0])
        if (callback) queueMicrotask(callback)
        if (bytes >= 64 * 1024) commit()
        return true
      }
      if (key === 'end') return (...args) => { commit(); return target.end(...args) }
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
  res.once('finish', clear)
  res.once('close', clear)
  return { response, commit, dispose: clear }
}
