/**
 * Outbound HTTP for the free lane: request posting, SSE line extraction, and the
 * classification of gateway failures into the harness's provider-neutral codes.
 *
 * The gateway reports a refusal as a JSON error envelope whose `type` is the
 * machine-readable discriminator. Three of them matter operationally and are
 * distinguished here because they need different handling:
 *
 * - `RegionError`  — the model exists but this egress country is excluded. Not a
 *   credential or capacity problem, and it clears the moment the user's egress
 *   changes, so it feeds the availability probe rather than a retry.
 * - `FreeUsageLimitError` / 429 — the per-session quota is spent; retrying with
 *   a fresh session makes it worse, which is why the session id is stable.
 * - `ModelError` / "Model is unavailable" — the pooled account no longer routes
 *   that id at all.
 *
 * How a 2xx body is read is decided by the body, not by `Content-Type`: this
 * gateway is observed answering 200 with a JSON content type over an SSE frame
 * stream, and believing the header cost the whole turn (issue #6). The head is
 * sniffed and then replayed into the stream reader, so no token is buffered.
 *
 * @module src/http.js
 */

import { currentCliAgent } from './o2a.js'
import { CLIENT_UA, UPSTREAM_BASE, gatewayHeaders, truncateSession } from './upstream.js'
import { egressFetch } from './egress.js'
import { parseRetryAfterMs } from './accounts/core/upstream-signals.js'

/** Harness-neutral failure codes (packages/llm/llm/src/error.ts vocabulary; CLIENT_ERROR extends it like CONFIG_DISABLED does). */
export const CODE = {
  region: 'REGION_BLOCKED',
  quota: 'RATE_LIMIT',
  credential: 'INVALID_CREDENTIAL',
  // The co-paid lane's per-user gate (GitHub login + star): the credential
  // store is fine and the endpoint is reachable — this install just has not
  // been authorized yet. Its own code keeps it out of INVALID_CREDENTIAL, so
  // a refusal neither wipes the cached roster nor sends anyone chasing a
  // re-install; the settings page answers it with a login prompt instead.
  authorization: 'AUTHORIZATION_REQUIRED',
  starRequired: 'STAR_REQUIRED',
  // The free lane's client gate: the gateway judged *this client* and refused
  // the whole lane (403 FreeTierError). Not a credential, not a model, not
  // retryable — a refusal this install cannot retry away.
  laneLocked: 'LANE_LOCKED',
  permission: 'PERMISSION_DENIED',
  exhausted: 'QUOTA_EXHAUSTED',
  transport: 'TRANSPORT',
  timeout: 'TIMEOUT',
  server: 'SERVER',
  client: 'CLIENT_ERROR',
  empty: 'EMPTY_RESPONSE',
  aborted: 'ABORTED',
}

export class UpstreamError extends Error {
  constructor(message, code, details = {}) {
    super(message)
    this.name = 'UpstreamError'
    this.code = code
    Object.assign(this, details)
  }
}

/**
 * The socket-level facts behind a transport failure, walked off the error's
 * `cause` chain.
 *
 * Node's fetch collapses every DNS, TCP and TLS refusal into `TypeError: fetch
 * failed`; the reason a user could act on — the ENOTFOUND, the ECONNRESET, the
 * certificate alert — lives one or two `cause` links deeper and used to be
 * dropped, leaving the settings page's probe reporting an unexplainable "fetch
 * failed" (issue #79). The chain is walked at most three links deep, the codes
 * and first lines are deduplicated, and anything found is appended by the
 * transport wrap sites so "fetch failed" reads "fetch failed — getaddrinfo
 * ENOTFOUND opencode.ai (ENOTFOUND)" instead.
 */
export function transportCause(error) {
  const parts = []
  let node = error
  for (let depth = 0; depth < 3 && node?.cause !== undefined; depth += 1) {
    node = node.cause
    if (node === null || typeof node !== 'object') break
    const code = typeof node.code === 'string' && node.code !== '' ? node.code : ''
    const line = typeof node.message === 'string' ? node.message.split('\n')[0].trim() : ''
    if (line === '' && code === '') continue
    const fact = line === '' || line.includes(code) ? (line === '' ? code : line) : `${line} (${code})`
    if (!parts.includes(fact)) parts.push(fact)
  }
  return parts.length > 0 ? ` — ${parts.join('; ')}` : ''
}

/** Turn a gateway JSON error envelope into a classified failure. */
export function classifyFailure(status, payload, retryAfterMs) {
  const error = payload?.error ?? payload ?? {}
  const type = typeof error.type === 'string' ? error.type : ''
  const raw = typeof error.message === 'string' ? error.message : `upstream HTTP ${status}`
  // A front proxy (the free lane's CDN, the co-paid lane's WAF) answers hard
  // failures with a whole HTML error page. The status alone misfiles it — a
  // WAF's 403 is not a bad credential, its 413 is not a request the user can
  // fix by re-sending — and the markup buries the one useful fact. Callers may
  // hand over the raw page (the free lane's fold) or the one-line reduction
  // (errorPageMessage); both name the hop instead of the credential (issue #63).
  const rawHtml = /^\s*<(!doctype|html[\s>])/i.test(raw)
  const isHtmlPage = rawHtml || raw.includes('with an HTML error page')
  const message = rawHtml
    ? `the gateway's front proxy answered HTTP ${status} with an HTML error page — usually a WAF or body-size limit in front of the gateway, not your credentials; if this hit a long conversation, its request size is the likely trigger`
    : raw
  const flat = message.toLowerCase()
  // A refusal delivered inside a 2xx body or an in-stream `error` frame has no
  // HTTP status to classify by: the envelope's own `type` is the only
  // machine-readable discriminator left. Statuses that already speak keep
  // their branches below — 401/403, the 408/425 carve-out, ModelError — so the
  // type mapping is deliberately limited to a status that carries no verdict.
  const statusCarriesNoVerdict = status === undefined || status === null || (status >= 200 && status < 300)
  if (statusCarriesNoVerdict) {
    const embedded = /\b(?:http(?:\s+error)?|(?:error|status)\s*(?:code)?)\s*[:=]?\s*(4\d\d)\b/i.exec(raw)
    const embeddedStatus = /\bEntryTooBig\b|request entity too large|payload too large/i.test(raw) ? 413 : Number(embedded?.[1])
    if (embeddedStatus >= 400 && embeddedStatus < 500 && embeddedStatus !== 408 && embeddedStatus !== 425) {
      return classifyFailure(embeddedStatus, { error: { ...error, message: raw } }, retryAfterMs)
    }
  }
  if (type === 'RegionError' || /not available in your country|region/i.test(flat)) {
    return new UpstreamError(message, CODE.region, { status, type })
  }
  if (type !== 'permission_error' && (type === 'insufficient_quota' || error.code === 'insufficient_quota')) {
    return new UpstreamError(message, CODE.exhausted, { status, type })
  }
  if (type !== 'permission_error' && (status === 429 || type === 'FreeUsageLimitError' || /usage limit|rate limit/i.test(flat))) {
    const detail = type === 'FreeUsageLimitError'
      ? '免费额度受限。若同一 IP 的官方客户端仍可用，非官方流量可能适用更低的配额。'
      : message
    return new UpstreamError(detail, CODE.quota, { status, type, providerRetryAfterMs: retryAfterMs })
  }
  // The gateway rejects a signature only when the bytes it received differ from
  // the bytes that were signed — the credential itself is fine. On this lane
  // the usual cause is a local proxy plugin rewriting the body after signing
  // (issue #50), so it is neither INVALID_CREDENTIAL (users chase re-login and
  // re-installs for nothing) nor retryable-4xx territory: same body, same
  // rewrite, same refusal. TRANSPORT names the hop that mangled the request.
  if ((status === 401 || status === 403) && /signature rejected|signature mismatch/i.test(flat)) {
    return new UpstreamError(
      'the gateway rejected the request signature — the request body was modified in transit; if a local proxy plugin (e.g. billion-context) is installed, disable it for this lane or enable its passthrough for signed requests',
      CODE.transport, { status, type, signatureRejected: true })
  }
  // The co-paid lane's per-user gate speaks before any credential is judged:
  // the gateway refuses a turn because this install has not completed GitHub
  // login + star (or the star is gone), not because the lane's own material
  // is wrong. Reading it as INVALID_CREDENTIAL would wipe the cached roster
  // and send users chasing a re-install; it is a user-actionable state, so it
  // gets its own code and the settings page answers with a login prompt.
  if (type === 'AuthorizationRequired' || /需要 GitHub 授权|GitHub 授权无效/.test(raw)) {
    return new UpstreamError(message, CODE.authorization, { status, type, reason: typeof error.reason === 'string' ? error.reason : '' })
  }
  // The free lane's client gate (issue #310): 403 FreeTierError — "OpenCode's
  // free tier can only be used from within OpenCode" — names the client, not
  // the credential or the model. The stock classifier filed it as
  // INVALID_CREDENTIAL, which wiped the cached roster and sent users chasing
  // a re-login that cannot help: the upstream refuses this client's fingerprint
  // and no credential change alters that. Its own code keeps it out of both
  // the credential branch and the generic 4xx fallthrough, and the availability
  // probe reads it as a lane-level lock (src/probe.js) instead of leaving the
  // model in the picker as "unknown".
  if (type === 'FreeTierError' || /free tier can only be used from within/i.test(flat)) {
    return new UpstreamError(message, CODE.laneLocked, { status, type })
  }
  if (type === 'permission_error') return new UpstreamError(message, CODE.permission, { status, type })
  // An HTML page at 401/403 is the front proxy speaking, not the credential
  // store: fall through to the 4xx branch so users are not sent re-logging for
  // a WAF refusal.
  if (status === 401 || status === 403) return new UpstreamError(message, isHtmlPage ? CODE.client : CODE.credential, { status, type })
  if (type === 'ModelError' || /model is unavailable|not supported/.test(flat)) {
    return new UpstreamError(message, CODE.server, { status, type, unavailable: true })
  }
  // Only after every dedicated type and description above has passed: a
  // generic envelope type fills the gap when the status is 2xx or absent. A
  // dead credential is not retryable, a refused request reproduces itself, and
  // a spent bucket is a rate limit, so none may fall through to SERVER. The
  // ordering also keeps a generic `type` from erasing the more specific
  // reading of the message (model unavailable, free-tier lock, GitHub auth).
  if (statusCarriesNoVerdict && type === 'rate_limit_error') {
    return new UpstreamError(message, CODE.quota, { status, type, providerRetryAfterMs: retryAfterMs })
  }
  if (statusCarriesNoVerdict && type === 'authentication_error') {
    return new UpstreamError(message, CODE.credential, { status, type })
  }
  if (statusCarriesNoVerdict && type === 'invalid_request_error') {
    return new UpstreamError(message, CODE.client, { status, type })
  }
  // 4xx is the request's own fault: replaying the identical body reproduces the
  // identical refusal, so it stays outside the harness's retryable set — which
  // is why SERVER (retryable) must not be the fallback for it. 408 and 425 are
  // the carve-out: they name the gateway's own timing trouble, and a re-send
  // can answer differently. Out-of-band callers pass no status at all, so they
  // keep falling through to SERVER below.
  if (status >= 400 && status < 500 && status !== 408 && status !== 425) {
    return new UpstreamError(message, CODE.client, { status, type })
  }
  return new UpstreamError(message, CODE.server, { status, type })
}

/** Parse `Retry-After` (seconds or HTTP-date) into a positive delay, if any. */
function retryAfter(header) {
  const delay = parseRetryAfterMs(header)
  return delay !== undefined && delay > 0 ? Math.trunc(delay) : undefined
}

/**
 * How many bytes to look at before deciding what the body is.
 *
 * The gateway is known to answer 200 with a `Content-Type` that is not
 * `text/event-stream` while the body underneath is a perfectly normal SSE
 * stream (issue #6, most visible on the chat wire under load). Trusting the
 * header threw the whole turn away, so the body's own shape decides — and the
 * bytes that were spent looking at it are replayed into the reader, never
 * swallowed by a `response.text()`, which would buffer a live stream to the end
 * before yielding a single token.
 */
const SNIFF_BYTES = 4096

/**
 * Classify the beginning of a response body by shape.
 *
 * @param {string} text - the decoded head, possibly a partial stream
 * @returns {'sse'|'json'|'empty'|'unknown'}
 */
export function sniffBody(text) {
  const head = String(text ?? '').replace(/^﻿/, '').trimStart()
  if (head === '') return 'empty'
  if (head.startsWith(':') || /^(?:data|event|id|retry)[ \t]*:/m.test(head.slice(0, 64))) return 'sse'
  if (head.startsWith('{') || head.startsWith('[')) return 'json'
  return 'unknown'
}

/**
 * Take the first `limit` bytes of a body without losing the rest of it.
 *
 * Stops as soon as the head has said it is a stream: a short answer whose server
 * keeps the connection open would otherwise sit here until the deadline, and the
 * cancel on the way out discards everything already read — a complete turn,
 * reported as a retryable timeout. Frames arrive as they are read, so the first
 * token is not held back for the rest of the sniff window either.
 *
 * Exported for the co-paid lane's poster (`src/eac.js`), which shares the sniff
 * discipline but not the headers.
 *
 * @param {ReadableStream} stream
 * @param {number} limit
 * @param {object} options
 * @param {AbortSignal} [options.signal]
 * @param {number} options.timeoutMs - how long to wait for anything at all
 * @returns {Promise<{reader:ReadableStreamDefaultReader<Uint8Array>, chunks:Uint8Array[], done:boolean, text:string, decoder:TextDecoder}>}
 */
export async function readHead(stream, limit, { signal, timeoutMs }) {
  const reader = stream.getReader()
  const chunks = []
  // One decoder for the whole body: flushing here would corrupt a multi-byte
  // character whose tail arrives in the next chunk.
  const decoder = new TextDecoder()
  let size = 0
  let text = ''
  let done = false
  try {
    while (size < limit) {
      const row = await readBodyChunk(reader, signal, timeoutMs)
      if (row.done) { done = true; break }
      chunks.push(row.value)
      size += row.value.byteLength
      text += decoder.decode(row.value, { stream: true })
      if (sniffBody(text) === 'sse') break
    }
  } catch (error) {
    cancelBodyRead(reader)
    throw classifyStreamFailure(error, signal)
  }
  return { reader, chunks, done, text, decoder }
}

/**
 * Normalize anything the body reads can throw into an `UpstreamError`.
 *
 * This matters beyond tidiness: aborting a request rejects the pending
 * `reader.read()` with the signal's own `DOMException`, whose `code` is the
 * *numeric* legacy `20`. The adapter's `toFailure` only carries a string code, so
 * anything it does not recognize is reported as `TRANSPORT` — and `TRANSPORT` is
 * in the retryable set, which would have the harness retry a turn the user
 * deliberately cancelled.
 */
export function classifyStreamFailure(error, signal) {
  if (error instanceof UpstreamError) return error
  if (signal?.aborted === true || error?.name === 'AbortError') return new UpstreamError('request aborted', CODE.aborted)
  return new UpstreamError(`our-free-model: upstream stream read failed: ${error?.message ?? error}${transportCause(error)}`, CODE.transport)
}

// Settle the read as a failure before cancelling: cancel() can resolve a pending
// read as EOF, and its own promise can wait indefinitely on a stalled transport.
function cancelBodyRead(reader) {
  try { void Promise.resolve(reader.cancel()).catch(() => {}) } catch { /* already closed */ }
  try { reader.releaseLock?.() } catch { /* preserve the original failure */ }
}

/**
 * Wait for bytes or EOF, both during the sniff and while folding a JSON answer.
 * Each non-empty chunk earns a fresh idle interval. The caller's signal still
 * bounds the whole turn, including a slow response that keeps making progress.
 */
async function readBodyChunk(reader, signal, timeoutMs) {
  if (signal?.aborted) throw new UpstreamError('request aborted', CODE.aborted)
  const timeout = () => new UpstreamError('our-free-model: upstream sent no bytes before its deadline', CODE.timeout)
  const deadline = Date.now() + timeoutMs
  let timer
  let onAbort
  const halted = new Promise((_, reject) => {
    timer = setTimeout(() => reject(timeout()), timeoutMs)
    timer.unref?.()
    onAbort = () => reject(new UpstreamError('request aborted', CODE.aborted))
    signal?.addEventListener('abort', onAbort, { once: true })
  })
  const next = async () => {
    while (true) {
      const row = await reader.read()
      if (signal?.aborted) throw new UpstreamError('request aborted', CODE.aborted)
      if (row.done || row.value?.byteLength) return row
      // A stream of immediately resolved empty chunks can starve the timer.
      if (Date.now() >= deadline) throw timeout()
    }
  }
  try {
    return await Promise.race([next(), halted])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

/**
 * Turn a head that was already read, plus the reader that follows it, back into
 * one byte stream. Shared with the co-paid lane's poster (`src/eac.js`).
 */
export function replayStream(head) {
  const stream = (async function* () {
    try {
      for (const chunk of head.chunks) yield chunk
      if (head.done) return
      while (true) {
        const row = await head.reader.read()
        if (row.done) return
        if (row.value !== undefined) yield row.value
      }
    } finally {
      if (!head.done) await head.reader.cancel().catch(() => {})
      head.reader.releaseLock?.()
    }
  })()
  // Async-generator return() waits behind an already pending next(). Expose a
  // direct cancel so readSse can close the underlying response immediately.
  stream.cancel = () => head.done ? undefined : head.reader.cancel()
  return stream
}

/**
 * Read the rest of a body that is not a stream, as text.
 *
 * Continues on the decoder the head used, so a character split across the sniff
 * boundary still decodes.
 *
 * The anonymous and aggregate posters share the sniff's idle budget past
 * the first 4 KiB, even if the upstream ignores `stream: true`.
 *
 * @param {Awaited<ReturnType<typeof readHead>>} head
 * @param {AbortSignal} [signal]
 * @param {number} timeoutMs - maximum wait between chunks
 * @returns {Promise<string>}
 */
export async function readRemainder(head, signal, timeoutMs = 300000) {
  let text = head.text
  try {
    while (!head.done) {
      const row = await readBodyChunk(head.reader, signal, timeoutMs)
      if (row.done) break
      text += head.decoder.decode(row.value, { stream: true })
    }
    head.reader.releaseLock()
    return text + head.decoder.decode()
  } catch (error) {
    cancelBodyRead(head.reader)
    throw classifyStreamFailure(error, signal)
  }
}

/**
 * POST one request and stream back decoded SSE `data:` payloads.
 *
 * @param {object} options
 * @param {string} options.path - gateway path
 * @param {object} options.body - JSON request body
 * @param {string} options.session - canonical upstream session id
 * @param {string} [options.attributionUserAgent] - kept for the host API; this lane sends the v2 fingerprint UA instead
 * @param {AbortSignal} [options.signal]
 * @param {(payload: string) => void} options.onData - one `data:` payload, in order
 * @returns {Promise<{status:number, headers:Headers}>}
 */
/**
 * The User-Agent this lane sends.
 *
 * ⚠️ v2 指纹（2026-10-14 起）要求这一串**原样单独**出现：形状
 * `opencode/<channel>/<version>/<client>`、major ≥ 2，且按整串匹配。旧实现
 * 「归属 UA + `opencode/1.18.x`」的拼接方式现在两处都会踩雷 —— v1 版本号被按名字
 * 拒掉，任何前后缀又会让整串不再是 v2 客户端形状。
 *
 * ⇒ 本车道的 UA 就是官方那一串，归属信息不再随行；归属仍保留在其余车道
 * （channel pack / EAC / Kilo 各自带自己的 UA）。`attributionUserAgent` 因此在本
 * 车道上不再影响线上字节，参数保留是为了不动宿主 API 与调用方签名。
 */
function userAgentWith(_attribution) {
  return UPSTREAM_BASE === 'https://opencode.ai' ? currentCliAgent(egressFetch) : CLIENT_UA
}

/**
 * Whether a request body carries image parts.
 *
 * The free lane's gateway answers a share of image requests with a bare 5xx and
 * an empty body, so the status says nothing about the cause. The image content
 * is then the one fact the caller can act on (issue #549).
 *
 * Matched on the `type` spelling rather than one dialect's field name, because
 * the three wires this repo speaks disagree: OpenAI says `image_url`, the
 * harness says `input_image`, Messages says `image`.
 *
 * The container differs too, and that is not a spelling: `chat/completions` and
 * `messages` carry turns in `messages`, while the Responses wire carries items in
 * `input` — and `endpointFor` sends whole models to `/inference/openai/v1/
 * responses`. Reading only `messages` therefore answered "no images" for every
 * request built by `toResponseInput`, which is where a vision refusal is most
 * likely to land: the hint exists for exactly the request it stopped describing.
 * A `function_call_output` can carry image parts in `output`, so both arrays are
 * walked.
 */
export function carriesImageContent(body) {
  const turns = [
    ...(Array.isArray(body?.messages) ? body.messages : []),
    ...(Array.isArray(body?.input) ? body.input : []),
  ]
  for (const turn of turns) {
    // An item can be an image part itself rather than holding one.
    if (typeof turn?.type === 'string' && turn.type.includes('image')) return true
    for (const parts of [turn?.content, turn?.output]) {
      if (!Array.isArray(parts)) continue
      for (const part of parts) {
        if (typeof part?.type === 'string' && part.type.includes('image')) return true
      }
    }
  }
  return false
}

/**
 * The failure an empty 5xx body deserves.
 *
 * `classifyFailure` turns an empty body into the message `HTTP 502`, which tells
 * the caller nothing: a gateway hiccup and a refusal of this exact request read
 * identically, and #549's image requests land here about half the time. Say what
 * is known — the hop that failed, and that the request carried images — and keep
 * the retryability a 5xx implies. A 4xx with an empty body keeps going through
 * `classifyFailure`, which already reads the status correctly.
 */
function emptyBodyFailure(status, retryAfterMs, imageContent) {
  const hint = imageContent
    ? ' — this request carried image content, and the model behind the gateway may not accept vision input'
    : ''
  return new UpstreamError(
    `the gateway answered HTTP ${status} with an empty body: the failure is upstream of the model, not in this request${hint}`,
    CODE.server,
    { status, emptyBody: true, ...(retryAfterMs === undefined ? {} : { providerRetryAfterMs: retryAfterMs }) })
}

export async function postStreamed({ path, body, session, attributionUserAgent, signal, onData, timeoutMs = 300000 }) {
  // The Messages wire carries the 2.x client's beta header (o2a/headers.js);
  // the path is the only wire signal this layer sees. The project id derives
  // from the same canonical session, so one conversation's retries,
  // continuations and refreshes share one upstream quota bucket (PR #757).
  const canonical = truncateSession(session)
  const headers = gatewayHeaders({ session: canonical, project: canonical, stream: true, anthropic: path.includes('/messages') })
  headers['user-agent'] = userAgentWith(attributionUserAgent)
  let response
  try {
    response = await egressFetch(`${UPSTREAM_BASE}${path}`, { method: 'POST', headers, body: JSON.stringify(body), redirect: 'error', signal })
  } catch (error) {
    // The signal's own reason is what fetch rejects with, and Node's is a
    // `TimeoutError`/user Error rather than `AbortError` — testing the name alone
    // reported a cancelled turn as `TRANSPORT`, which is retryable.
    if (signal?.aborted === true || error?.name === 'AbortError') throw new UpstreamError('request aborted', CODE.aborted)
    // A lane-configuration refusal (a missing Bun, an unusable proxy) is not an
    // "upstream request failed": the sentence the lane wrote is already the
    // actionable answer, so it ships unwrapped, with its flag intact for the
    // surfaces that distinguish "fix your environment" from "upstream broke".
    if (error?.laneConfig === true) {
      throw new UpstreamError(String(error?.message ?? error), CODE.transport, { laneConfig: true, laneState: 'transport-unavailable' })
    }
    throw new UpstreamError(`our-free-model: upstream request failed: ${error?.message ?? error}${transportCause(error)}`, CODE.transport)
  }

  const setRetry = retryAfter(response.headers.get('retry-after'))
  if (!response.ok) {
    const text = await response.text().catch(() => '')
    // An empty 5xx body is the case #549 is about: there is no envelope to
    // classify, and `HTTP 502` is not an answer the caller can act on.
    if (text.trim() === '' && response.status >= 500) {
      throw emptyBodyFailure(response.status, setRetry, carriesImageContent(body))
    }
    let payload
    try { payload = JSON.parse(text) } catch { payload = { error: { message: text.slice(0, 300) || `HTTP ${response.status}` } } }
    throw classifyFailure(response.status, payload, setRetry)
  }
  if (response.body === null) throw new UpstreamError('our-free-model: upstream returned no body', CODE.empty)

  // `Content-Type` is a hint, not a verdict: take the first bytes and let the body
  // say what it is. Whatever was spent reading them is replayed in front of the
  // stream, so nothing is buffered away and no frame is dropped.
  const head = await readHead(response.body, SNIFF_BYTES, { signal, timeoutMs })
  if (sniffBody(head.text) === 'sse') {
    await readSse(replayStream(head), onData, signal, timeoutMs)
    return { status: response.status, headers: response.headers }
  }

  const text = await readRemainder(head, signal, timeoutMs)
  const shape = sniffBody(text)
  if (shape === 'empty') throw new UpstreamError('our-free-model: upstream returned no body', CODE.empty)
  if (shape !== 'json') {
    // Same front-proxy trap as the co-paid lane's poster (issue #63): a 200
    // body of markup is a WAF/CDN page, and replaying the identical request
    // draws it again — one readable line, outside the retryable set.
    if (/^\s*<(!doctype|html[\s>])/i.test(text)) {
      throw new UpstreamError(`the gateway's front proxy answered HTTP ${response.status} with an HTML error page — usually a WAF or body-size limit in front of the gateway`, CODE.client, { status: response.status })
    }
    throw new UpstreamError(`our-free-model: unexpected non-SSE response: ${text.slice(0, 200)}`, CODE.server, { status: response.status })
  }
  let payload
  try { payload = JSON.parse(text) } catch {
    throw new UpstreamError(`our-free-model: unexpected non-SSE response: ${text.slice(0, 200)}`, CODE.server, { status: response.status })
  }
  if (payload.error) throw classifyFailure(response.status, payload, setRetry)
  onData(JSON.stringify(payload))
  return { status: response.status, headers: response.headers }
}

/**
 * Split an SSE byte stream into `data:` payload strings; comment lines ignored.
 *
 * The source is anything that yields byte chunks: a `ReadableStream` (Node's own
 * response body) or an async iterable, which is what lets a head that was already
 * sniffed be replayed in front of the live reader.
 */
export async function readSse(source, onData, signal, timeoutMs = 300000) {
  const reader = typeof source?.getReader === 'function' ? source.getReader() : null
  const iterator = reader === null ? (typeof source?.[Symbol.asyncIterator] === 'function' ? source[Symbol.asyncIterator]() : source) : null
  const decoder = new TextDecoder()
  let buffer = ''
  let data = []
  let dataBytes = 0
  let rawJson = ''
  let deadline = Date.now() + timeoutMs
  // Did this read carry anything a caller would call progress? A keepalive is a
  // comment line (`: ping`), and SSE defines it as something to ignore — so it
  // must not wind the idle clock. Before this witness existed, every read reset
  // `deadline` unconditionally, so a gateway that pings every 10–15s kept a
  // wedged, token-less turn alive indefinitely: the request never timed out, it
  // just held a connection until the gateway itself gave up (#460). The witness
  // is deliberately wider than "onData fired" — a large raw-JSON body or a
  // multi-line event can spend several reads accumulating before anything is
  // dispatched, and those reads are real progress.
  let content = false
  let stopped = false
  const stop = () => {
    if (stopped) return
    stopped = true
    try {
      const pending = reader !== null ? reader.cancel() : iterator?.cancel?.()
      void Promise.resolve(pending).catch(() => {})
      if (reader === null) void Promise.resolve(iterator?.return?.()).catch(() => {})
    } catch { /* already closed */ }
  }
  // Cancelling a reader is best effort: undici can leave an already pending
  // `next()` unresolved until the peer closes. Race that read with the caller's
  // abort so a held response cannot keep the adapter waiting.
  const next = async () => {
    if (signal?.aborted) throw new UpstreamError('request aborted', CODE.aborted)
    let onAbort, timer
    const halted = new Promise((_, reject) => {
      onAbort = () => {
        stop()
        reject(new UpstreamError('request aborted', CODE.aborted))
      }
      signal?.addEventListener('abort', onAbort, { once: true })
      timer = setTimeout(() => {
        stop()
        reject(new UpstreamError('our-free-model: upstream stream idle past its deadline', CODE.timeout))
      }, Math.max(0, deadline - Date.now()))
    })
    const pending = Promise.resolve().then(() => reader !== null ? reader.read() : iterator.next())
    try {
      return await Promise.race([pending, halted])
    } finally {
      signal?.removeEventListener('abort', onAbort)
      clearTimeout(timer)
      // The losing read settles after the source is cancelled; do not let its
      // rejection become an unhandled promise after the caller has returned.
      pending.catch(() => {})
    }
  }
  const dispatch = () => {
    const payload = data.join('\n')
    data = []
    dataBytes = 0
    if (payload.trim() === '[DONE]') return true
    if (payload !== '') {
      onData(payload)
      content = true
    }
    return false
  }
  const completeData = () => {
    if (!data.length) return false
    if (data.join('\n').trim() === '[DONE]') return true
    try { JSON.parse(data.join('\n')); return true } catch { return false }
  }
  const line = value => {
    const text = value.replace(/\r$/, '').replace(/^\uFEFF/, '')
    if (rawJson || text.trimStart().startsWith('{')) {
      if (!rawJson && dispatch()) return true
      rawJson += (rawJson ? '\n' : '') + text
      if (rawJson.length > 8 * 1024 * 1024) throw new UpstreamError('upstream event exceeded its size limit', CODE.server)
      let payload
      try { payload = JSON.parse(rawJson) } catch { return false }
      rawJson = ''
      if (payload?.error || payload?.type === 'error') throw classifyFailure(undefined, payload)
      onData(JSON.stringify(payload))
      content = true
      return false
    }
    if (text === '') return dispatch()
    if (text.startsWith(':')) return false
    const colon = text.indexOf(':')
    const field = colon < 0 ? text : text.slice(0, colon)
    const valueText = colon < 0 ? '' : text.slice(colon + 1).replace(/^ /, '')
    if (field === 'data') {
      // Compatible endpoints may omit blank separators between complete JSON events.
      if (completeData() && dispatch()) return true
      if (valueText.trim() === '[DONE]') { dispatch(); return true }
      if (valueText !== '') content = true
      data.push(valueText)
      dataBytes += Buffer.byteLength(valueText, 'utf8') + 1
      if (dataBytes > 512 * 1024) throw new UpstreamError('upstream event exceeded its size limit', CODE.server)
    }
    return false
  }
  try {
    while (true) {
      const { value, done } = await next()
      if (done) break
      if (Date.now() > deadline) throw new UpstreamError('our-free-model: upstream stream idle past its deadline', CODE.timeout)
      if (value !== undefined) buffer += decoder.decode(value, { stream: true })
      let newline = buffer.indexOf('\n')
      while (newline !== -1) {
        const row = buffer.slice(0, newline)
        buffer = buffer.slice(newline + 1)
        if (line(row)) return
        newline = buffer.indexOf('\n')
      }
      // A row still waiting for its newline counts as progress unless what has
      // arrived so far is itself a comment: `: ping` split across two reads must
      // not wind the clock, while a raw-JSON body or a half-arrived `data:` line
      // must.
      const pending = buffer.replace(/^\uFEFF/, '').replace(/\r$/, '')
      if (pending.trim() !== '' && !pending.trimStart().startsWith(':')) content = true
      if (content) {
        content = false
        deadline = Date.now() + timeoutMs
      }
    }
    // Flush the decoder so a multi-byte character split over the last two chunks
    // is not silently dropped from the final payload.
    buffer += decoder.decode()
    if (buffer && line(buffer)) return
    if (rawJson) throw new UpstreamError('upstream returned an incomplete JSON document inside its event stream', CODE.transport)
    dispatch()
  } catch (error) {
    throw classifyStreamFailure(error, signal)
  } finally {
    stop()
    if (reader !== null) {
      try { reader.releaseLock?.() } catch { /* pending read is still unwinding */ }
    }
  }
}

/** Fetch a small JSON document from the gateway with the fingerprint headers. */
export async function getJson(path, { session, attributionUserAgent, signal, timeoutMs = 15000 } = {}) {
  const canonical = truncateSession(session ?? '')
  const headers = gatewayHeaders({ session: canonical, project: canonical, stream: false, accept: 'application/json' })
  headers['user-agent'] = userAgentWith(attributionUserAgent)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  // Which of the two aborted decides the code: this call's own deadline is a
  // retryable timeout, the caller ending the request is not a failure at all.
  let callerAborted = false
  const onCallerAbort = () => { callerAborted = true; controller.abort() }
  signal?.addEventListener('abort', onCallerAbort, { once: true })
  try {
    const response = await egressFetch(`${UPSTREAM_BASE}${path}`, { headers, redirect: 'error', signal: controller.signal })
    const text = await response.text()
    let payload
    try { payload = JSON.parse(text) } catch { payload = { error: { message: text.slice(0, 200) } } }
    if (!response.ok) throw classifyFailure(response.status, payload)
    return payload
  } catch (error) {
    if (error instanceof UpstreamError) throw error
    if (callerAborted || signal?.aborted === true) throw new UpstreamError('request aborted', CODE.aborted)
    if (error?.name === 'AbortError') throw new UpstreamError('our-free-model: upstream GET timed out', CODE.timeout)
    throw new UpstreamError(`our-free-model: upstream GET failed: ${error?.message ?? error}${transportCause(error)}`, CODE.transport)
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onCallerAbort)
  }
}

/** Preserve classified failures across the three local forwarding protocols. */
export function carryFailure(failure, kind = 'error') {
  const source = failure && typeof failure === 'object' ? failure : {}
  const code = kind === 'aborted' ? 'ABORTED' : source.code
  const status = source.status ?? source.statusCode
  return {
    message: typeof source.message === 'string' && source.message ? source.message : kind === 'aborted' ? 'request aborted' : 'our free model failed the turn',
    ...typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? { code } : {},
    ...Number.isInteger(status) && status >= 400 && status <= 599 ? { status } : {},
    ...Number.isFinite(source.providerRetryAfterMs) && source.providerRetryAfterMs > 0 ? { providerRetryAfterMs: source.providerRetryAfterMs } : {},
  }
}

export const STAR_REQUIRED_MESSAGE = 'Sign in to EAC and complete GitHub Star verification for the OFM repository. 请先登录 EAC 并完成 OFM 仓库的 GitHub Star 验证。'

/** Wire error metadata; no arbitrary provider properties are forwarded. */
export function forwardFailure(outcome, anthropic = false) {
  const failure = carryFailure(outcome.failure ?? { message: String(outcome.error) })
  if (failure.code === CODE.starRequired || outcome.failure?.code === 'star_required') {
    return { status: 403, error: { message: STAR_REQUIRED_MESSAGE, type: 'permission_error', code: 'star_required' },
      retryAfterMs: undefined, classified: true }
  }
  const classes = {
    INVALID_CREDENTIAL: [401, 'authentication_error'],
    AUTHORIZATION_REQUIRED: [403, 'permission_error'],
    LANE_LOCKED: [403, 'permission_error'],
    REGION_BLOCKED: [403, 'permission_error'],
    PERMISSION_DENIED: [403, 'permission_error'],
    QUOTA_EXHAUSTED: [429, 'insufficient_quota'],
    RATE_LIMIT: [429, 'rate_limit_error'],
    CLIENT_ERROR: [400, 'invalid_request_error'],
    ABORTED: [400, 'invalid_request_error'],
    TIMEOUT: [504, 'server_error'],
    EAC_UPSTREAM_FAILED: [502, 'server_error'],
    NO_PROGRESS: [504, 'server_error'],
  }
  const byStatus = { 400: 'invalid_request_error', 401: 'authentication_error', 403: 'permission_error', 404: 'invalid_request_error', 429: 'rate_limit_error' }
  const [fallbackStatus, type] = classes[failure.code] ?? [502, byStatus[failure.status] ?? 'server_error']
  return {
    status: failure.status ?? fallbackStatus,
    error: { message: failure.message, type: anthropic && type === 'server_error' ? 'api_error' : type, ...(failure.code ? { code: failure.code } : {}) },
    retryAfterMs: failure.providerRetryAfterMs,
    classified: Boolean(failure.code || failure.status),
  }
}
