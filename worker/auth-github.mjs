/**
 * GitHub authorization gate for the co-paid lane — self-hosted gateway only.
 *
 * The lane's server side is this gateway, not the relay: the plugin never
 * speaks the relay's auth, it only carries a shared signing secret, so the one
 * place a per-user gate can actually hold is here, in front of the relay key.
 *
 * Flow (browser, same origin as the lane — no nginx change needed, the mount
 * prefix already routes everything under it to this process):
 *
 *   plugin                          gateway                     github
 *     │ POST login/start (link) ──────▶
 *     │                               │ 302 authorize (state = HMAC)
 *     │   (system browser) ───────────┴──────────▶ user signs in
 *     │◀─ poll /auth/poll?link ───────│◀── callback?code ──┤
 *     │                               │ exchange code, GET /user,
 *     │                               │ GET /user/starred/<repo>
 *     │◀─ token + ack ───────────────│ starred ⇒ mint per-user token
 *     │ ── ack after local save ─────▶│
 *     │ ── x-ofm-user: token ────────▶│ chat turns are refused without it
 *
 * Storage is `users.json` next to this file (0600, atomic writes): GitHub
 * ids, logins, SHA-256 of issued tokens, star verdicts, the GitHub OAuth
 * token AES-256-GCM-encrypted under `USER_STORE_KEY` — it is the only way to
 * re-check the star later, and a star that is removed must stop working —
 * plus the pending login links (token encrypted the same way) so a completed
 * login survives a gateway restart: the plugin collects the token by polling,
 * and a restart between callback and poll must not strand the flow.
 *
 * The link is not a secret (#1115): it travels in the browser's plain-http
 * first hop and in the callback's readable `state`. So the plugin's pinned
 * HTTPS pre-registration may bind it to `x-ofm-login-challenge` =
 * base64url(sha256(verifier)), and poll/ack must then present
 * `x-ofm-login-verifier`. Links registered without one (older plugins) keep
 * link-only collection.
 *
 * Enforcement is `REQUIRE_USER_TOKEN=1`. With the flag off the gate is a
 * compatibility window: tokens are accepted and tracked, nothing is refused.
 * Flipping the flag is the whole cutover — no code change, one restart.
 *
 * @module worker/auth-github.mjs
 */

import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { OAuthGovernor, OAuthDeferred, githubRetryAt } from './oauth-governor.mjs'

const here = path.dirname(fileURLToPath(import.meta.url))

const DEFAULT_STAR_REPO = 'Ebony-Vinyl/dsh-our-free-model'
const GITHUB_AUTHORIZE = 'https://github.com/login/oauth/authorize'
const GITHUB_TOKEN_URL = 'https://github.com/login/oauth/access_token'
const GITHUB_API = 'https://api.github.com'

/**
 * Fetch-shaped transport over `node:https`/`node:http`.
 *
 * Measured on the live gateway host: the global fetch (undici) fails every
 * GitHub call with `UND_ERR_CONNECT_TIMEOUT` while `https.get` to the same
 * endpoint answers in milliseconds — the host's egress path is one undici's
 * connection setup does not survive, and the gate's whole flow (code
 * exchange, /user, the starred check, the 12-hour rechecks) depends on these
 * calls. The lane's own client already speaks `node:https` for a different
 * reason (#50, a swappable global fetch); the gate speaks it because on this
 * class of host it is the only transport that reaches GitHub at all.
 *
 * Response-shaped ({ok, status, headers.get, text(), json()}) so the callers
 * below read exactly like fetch-based code. GitHub's answers here are small
 * JSON documents, so buffering is fine; `signal` is honoured by destroying
 * the request.
 */
export function nodeFetch(url, { method = 'GET', headers = {}, body = undefined, signal } = {}) {
  return new Promise((resolve, reject) => {
    // An already-aborted signal fires no event for a listener added after the
    // fact, so the check has to come first — fetch behaves the same way.
    if (signal?.aborted === true) {
      reject(new Error('The operation was aborted'))
      return
    }
    const target = new URL(url)
    const transport = target.protocol === 'http:' ? http : https
    const request = transport.request({
      protocol: target.protocol,
      hostname: target.hostname,
      port: target.port || (target.protocol === 'http:' ? 80 : 443),
      path: target.pathname + target.search,
      method,
      headers: body !== undefined ? { ...headers, 'content-length': Buffer.byteLength(body, 'utf8') } : headers,
    }, response => {
      const chunks = []
      response.on('data', chunk => chunks.push(chunk))
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8')
        resolve({
          ok: response.statusCode >= 200 && response.statusCode < 300,
          status: response.statusCode,
          headers: { get: name => response.headers[String(name).toLowerCase()] ?? null },
          async text() { return text },
          async json() { return JSON.parse(text) },
        })
      })
      response.on('error', reject)
    })
    request.on('error', reject)
    const abort = () => request.destroy(new Error('The operation was aborted'))
    signal?.addEventListener('abort', abort, { once: true })
    request.on('close', () => signal?.removeEventListener?.('abort', abort))
    if (body !== undefined) request.write(body, 'utf8')
    request.end()
  })
}

/** The versioned link is deliberately outside the older worker's link grammar. */
const LEGACY_LINK_PATTERN = /^[A-Za-z0-9_-]{16,64}$/
const BOUND_LINK_PATTERN = /^s256\.[A-Za-z0-9_-]{32}$/
const validLink = link => LEGACY_LINK_PATTERN.test(link) || BOUND_LINK_PATTERN.test(link)
const LEGACY_BINDING = Object.freeze({ required: false })
const BINDING_HEADER = 'x-ofm-login-binding'
const BINDING_SCHEME = 's256'
const STATE_TTL_MS = 10 * 60_000
/** How long a completed (or refused) login stays collectable by the plugin. */
const PENDING_TTL_MS = 15 * 60_000
/** A "not starred yet" page keeps this ticket so "recheck" needs no new OAuth. */
const TICKET_TTL_MS = 30 * 60_000
/** base64url(sha256(verifier)) per RFC 7636 S256, and the verifier alphabet. */
const CHALLENGE_PATTERN = /^[A-Za-z0-9_-]{43}$/
const VERIFIER_PATTERN = /^[A-Za-z0-9._~-]{43,128}$/
/** Absolute lifetime of the challenge, including reopened callbacks and tickets. */
const BINDING_TTL_MS = 2 * 60 * 60_000
const STORE_VERSION = 1
const AUTH_RATE_PER_MINUTE = 30
const REFRESH_SKEW_MS = 5 * 60_000
const OAUTH_RETRY_MS = 60_000

function sha256Bytes(value) {
  if (typeof value !== 'string' || !CHALLENGE_PATTERN.test(value)) return null
  const bytes = Buffer.from(value, 'base64url')
  return bytes.length === 32 && bytes.toString('base64url') === value ? bytes : null
}

const sha256hex = text => crypto.createHash('sha256').update(text, 'utf8').digest('hex')
const b64url = buffer => Buffer.from(buffer).toString('base64url')

function normalizeIp(raw) {
  const value = String(raw ?? '').trim().toLowerCase()
  if (value === '') return ''
  return value.startsWith('::ffff:') && value.includes('.') ? value.slice(7) : value
}

function isLoopbackIp(ip) {
  return ip === '::1' || ip.startsWith('127.')
}

/**
 * Build a client-IP resolver that resists spoofed forwarding headers.
 *
 * Behind Nginx (`proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for`),
 * client-supplied entries sit on the left while each trusted proxy appends the
 * real peer on the right. Taking index 0 lets any caller forge a new IP per
 * request and bypass per-IP rate and concurrency limits.
 *
 * Forwarded headers are honored only when `TRUST_PROXY_HOPS > 0` (default 1)
 * and the TCP peer is a trusted proxy (loopback by default, or explicitly
 * listed in `TRUSTED_PROXIES`). `cf-connecting-ip` is honored only when
 * `TRUST_CF_CONNECTING_IP=1`, since plain Nginx proxies pass client headers
 * through untouched.
 */
export function createClientIpResolver(env = {}) {
  const rawHops = String(env.TRUST_PROXY_HOPS ?? '').trim()
  const hops = rawHops === '' ? 1 : (/^\d+$/.test(rawHops) ? Number.parseInt(rawHops, 10) : 1)
  const trustedList = String(env.TRUSTED_PROXIES ?? '')
    .split(',').map(normalizeIp).filter(Boolean)
  const trustedSet = trustedList.length > 0 ? new Set(trustedList) : null
  const trustCfRaw = String(env.TRUST_CF_CONNECTING_IP ?? '').trim().toLowerCase()
  const trustCf = trustCfRaw === '1' || trustCfRaw === 'true'

  return function resolveClientIp(req) {
    const remoteIp = normalizeIp(req?.socket?.remoteAddress)
    const peerTrusted = remoteIp !== '' && (trustedSet !== null ? trustedSet.has(remoteIp) : isLoopbackIp(remoteIp))
    if (hops === 0 || !peerTrusted) return remoteIp || 'unknown'

    if (trustCf) {
      const cfHeader = req?.headers?.['cf-connecting-ip']
      const cfRaw = Array.isArray(cfHeader) ? cfHeader.join(',') : String(cfHeader ?? '')
      const cfIp = cfRaw.split(',').map(normalizeIp).filter(Boolean)[0] ?? ''
      if (cfIp !== '') return cfIp
    }

    const xffHeader = req?.headers?.['x-forwarded-for']
    const xffRaw = Array.isArray(xffHeader) ? xffHeader.join(',') : String(xffHeader ?? '')
    const chain = xffRaw.split(',').map(normalizeIp).filter(Boolean)
    if (chain.length === 0) return remoteIp || 'unknown'
    return chain[Math.max(0, chain.length - hops)]
  }
}

/** These pages interpolate logins and error strings into HTML; everything that
 *  crosses that boundary goes through here, whatever its expected charset. */
function escapeHtml(text) {
  return String(text ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&#39;')
}

function htmlPage(title, body) {
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${title}</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 15px/1.6 system-ui, "Segoe UI", sans-serif; margin: 0; min-height: 100vh; display: grid; place-items: center; background: #101418; color: #e8ecf1; }
  main { max-width: 560px; padding: 40px 32px; }
  h1 { font-size: 20px; margin: 0 0 12px; }
  p { margin: 8px 0; color: #b7c0cc; }
  a.btn { display: inline-block; margin-top: 16px; padding: 10px 18px; border-radius: 8px; background: #2f81f7; color: #fff; text-decoration: none; font-weight: 600; }
  a.btn.alt { background: #2b3440; }
  code { background: #1b222b; padding: 2px 6px; border-radius: 4px; word-break: break-all; }
</style></head>
<body><main><h1>${title}</h1>${body}</main></body></html>`
}

/**
 * Build the gate. Returns a small surface the host wires into its server:
 * `handle` (auth routes), `check` (per-request verdict for chat turns),
 * `stats` (counts for the dashboard) and `close`.
 *
 * @param {object} env - gateway environment (see worker/README.md)
 * @param {{fetchImpl?: Function, log?: Function, storePath?: string, now?: () => number, setIntervalImpl?: Function, clearIntervalImpl?: Function}} [options]
 */
export function createAuthGate(env = {}, options = {}) {
  const log = options.log ?? (message => console.log(message))
  // `nodeFetch` rather than the global fetch by default: see its note — on the
  // live host undici cannot open these connections at all, while node:https can.
  const impl = options.fetchImpl ?? nodeFetch
  const now = options.now ?? (() => Date.now())
  const storePath = options.storePath ?? env.USER_STORE_PATH ?? path.join(here, 'users.json')
  const oauth = options.oauthGovernor ?? new OAuthGovernor({ now, statePath: `${storePath}.oauth-backoff.json` })
  const callbackFlights = new Map() // one active callback per login link
  const prefix = String(env.MOUNT_PREFIX ?? '').replace(/\/+$/, '')
  const clientId = String(env.GITHUB_CLIENT_ID ?? '').trim()
  const clientSecret = String(env.GITHUB_CLIENT_SECRET ?? '').trim()
  const starRepo = String(env.REQUIRE_STAR_REPO ?? DEFAULT_STAR_REPO).trim() || DEFAULT_STAR_REPO
  const enforcement = String(env.REQUIRE_USER_TOKEN ?? '0') === '1'
  const recheckHours = Math.max(1, Number.parseInt(env.STAR_RECHECK_HOURS ?? '12', 10) || 12)
  const recheckMs = recheckHours * 3_600_000
  const publicOrigin = String(env.PUBLIC_ORIGIN ?? '').replace(/\/+$/, '')
  const configured = clientId !== '' && clientSecret !== ''
  // The store key doubles as the state/ticket signing key. A dedicated
  // USER_STORE_KEY is preferred; the lane's signing secret keeps deployments
  // that predate this feature working without a new secret to roll out.
  const keyMaterial = String(env.USER_STORE_KEY ?? '').trim()
    || String(env.SIGNING_SECRETS ?? '').split(',')[0]?.trim()
    || ''
  const keyReady = keyMaterial.length >= 16
  const stateKey = crypto.createHash('sha256').update(`ofm-eac-auth-state\0${keyMaterial}`, 'utf8').digest()

  /** @type {{version: number, users: Record<string, object>, pending: Record<string, object>}} */
  let store = { version: STORE_VERSION, users: {}, pending: {}, tickets: {}, callbacks: {}, bindings: {} }
  /** token sha256 → github id; rebuilt on load and on every mutation. */
  let tokenIndex = new Map()
  // A single process owns the store. Flights are shared by refresh-token hash;
  // plaintext credentials never become map keys, logs, or persisted fields.
  const refreshFlights = new Map()
  const checkFlights = new WeakMap()
  // Share the entire verdict update, not only its GitHub request.
  const recheckFlights = new WeakMap()
  let recheckSweep = null
  let maintenanceDirty = false
  let maintenanceTimer = null
  const requests = new Set()
  let closed = false
  let dirty = false
  let storeFault = false
  /** Fixed-window limiter for the auth surface (per IP). */
  const authHits = new Map()

  function rebuildIndex() {
    tokenIndex = new Map()
    for (const [id, user] of Object.entries(store.users)) {
      for (const hash of Object.keys(user.tokens ?? {})) tokenIndex.set(hash, id)
    }
  }

  const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)

  function validStore(parsed) {
    if (!isRecord(parsed) || !isRecord(parsed.users)) return false
    for (const user of Object.values(parsed.users)) {
      if (!isRecord(user)) return false
      if (user.tokens !== undefined && (!isRecord(user.tokens) || !Object.values(user.tokens).every(isRecord))) return false
    }
    for (const section of ['pending', 'tickets', 'callbacks', 'bindings']) {
      if (parsed[section] === undefined) continue // Legacy files omit these.
      if (!isRecord(parsed[section])) return false
      for (const row of Object.values(parsed[section])) {
        if (!isRecord(row) || !Number.isFinite(row.exp)) return false
      }
    }
    return true
  }

  function load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(storePath, 'utf8'))
      if (!validStore(parsed)) throw new Error('invalid user store structure')
      store = { version: STORE_VERSION, users: parsed.users, pending: parsed.pending ?? {}, tickets: parsed.tickets ?? {}, callbacks: parsed.callbacks ?? {}, bindings: parsed.bindings ?? {} }
    } catch (error) {
      // Only a missing file is a normal first boot. Never replace unreadable,
      // malformed, or structurally corrupt input with an empty database.
      if (error?.code !== 'ENOENT') {
        storeFault = true
        log(JSON.stringify({ lane: 'eac-auth', fault: 'user store unavailable; authorization disabled; original file preserved' }))
        return
      }
    }
    sweepPending(false)
    rebuildIndex()
  }

  function save() {
    if (closed || storeFault) return false
    const temp = `${storePath}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`
    let fd
    try {
      fs.mkdirSync(path.dirname(storePath), { recursive: true })
      fd = fs.openSync(temp, 'wx', 0o600)
      fs.writeFileSync(fd, JSON.stringify(store, undefined, 2))
      fs.fsyncSync(fd)
      fs.closeSync(fd)
      fd = undefined
      fs.renameSync(temp, storePath)
      // POSIX directory fsync makes the rename durable across a host crash.
      if (process.platform !== 'win32') {
        const dir = fs.openSync(path.dirname(storePath), 'r')
        try { fs.fsyncSync(dir) } finally { fs.closeSync(dir) }
      }
      dirty = false
      maintenanceDirty = false
      if (maintenanceTimer !== null) clearTimeout(maintenanceTimer)
      maintenanceTimer = null
      return true
    } catch {
      dirty = true
      log(JSON.stringify({ lane: 'eac-auth', fault: 'user store write failed' }))
      return false
    } finally {
      if (fd !== undefined) { try { fs.closeSync(fd) } catch {} }
      try { fs.unlinkSync(temp) } catch {}
    }
  }

  // Routine check timestamps/errors can be coalesced. Credentials, pending
  // delivery, logout and changed access verdicts still use durable save().
  function scheduleMaintenanceSave() {
    if (closed || storeFault) return
    maintenanceDirty = true
    if (maintenanceTimer !== null) return
    maintenanceTimer = setTimeout(() => {
      maintenanceTimer = null
      if (!closed && maintenanceDirty && !save()) scheduleMaintenanceSave()
    }, 5000)
    maintenanceTimer.unref?.()
  }

  // ── GitHub token at rest ────────────────────────────────────────────────────
  const encKey = crypto.createHash('sha256').update(`ofm-eac-user-store\0${keyMaterial}`, 'utf8').digest()

  function encryptGh(token) {
    const iv = crypto.randomBytes(12)
    const cipher = crypto.createCipheriv('aes-256-gcm', encKey, iv, { authTagLength: 16 })
    const ct = Buffer.concat([cipher.update(token, 'utf8'), cipher.final()])
    return `v1.${b64url(iv)}.${b64url(cipher.getAuthTag())}.${b64url(ct)}`
  }

  function decryptGh(blob) {
    try {
      const [version, iv, tag, ct] = String(blob ?? '').split('.')
      if (version !== 'v1' || !iv || !tag || !ct) return null
      const decipher = crypto.createDecipheriv('aes-256-gcm', encKey, Buffer.from(iv, 'base64url'), { authTagLength: 16 })
      decipher.setAuthTag(Buffer.from(tag, 'base64url'))
      return Buffer.concat([decipher.update(Buffer.from(ct, 'base64url')), decipher.final()]).toString('utf8')
    } catch {
      return null
    }
  }

  // ── signed state / ticket ids ──────────────────────────────────────────────
  function signState(payload) {
    const body = b64url(JSON.stringify(payload))
    const mac = crypto.createHmac('sha256', stateKey).update(body).digest('base64url')
    return `${body}.${mac}`
  }

  function verifyState(text) {
    const [body, mac] = String(text ?? '').split('.')
    const bytes = sha256Bytes(mac)
    if (!body || bytes === null) return null
    const expected = crypto.createHmac('sha256', stateKey).update(body).digest()
    if (!crypto.timingSafeEqual(bytes, expected)) return null
    try {
      const payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'))
      if (typeof payload?.exp !== 'number' || payload.exp < now()) return null
      return payload
    } catch {
      return null
    }
  }

  // ── GitHub calls ───────────────────────────────────────────────────────────
  const githubHeaders = token => ({
    authorization: `Bearer ${token}`,
    accept: 'application/vnd.github+json',
    'user-agent': 'eac-gateway',
    'x-github-api-version': '2022-11-28',
  })

  async function githubRequest(url, options, interactive = false, beforeSend) {
    if (closed) throw new Error('authorization gate closed')
    const controller = new AbortController()
    let timeout
    requests.add(controller)
    const send = () => {
      beforeSend?.()
      timeout = setTimeout(() => controller.abort(), 30_000)
      timeout.unref?.()
      return impl(url, { ...options, signal: controller.signal })
    }
    try {
      if (url === GITHUB_TOKEN_URL) return await oauth.run(send, { interactive, signal: controller.signal })
      const response = await send()
      const retryAt = githubRetryAt(response, now())
      if (retryAt !== null) throw new OAuthDeferred(retryAt)
      return response
    }
    finally { clearTimeout(timeout); requests.delete(controller) }
  }

  function tokenFields(body, startedAt, requireRefresh = false) {
    if (typeof body?.access_token !== 'string' || body.access_token === '') return null
    const seconds = value => Number.isSafeInteger(value) && value > 0 && value <= Math.floor((Number.MAX_SAFE_INTEGER - startedAt) / 1000)
    const hasRefresh = typeof body.refresh_token === 'string' && body.refresh_token !== ''
    if ((requireRefresh || hasRefresh) && (!hasRefresh || !seconds(body.expires_in) || !seconds(body.refresh_token_expires_in))) return null
    if (body.expires_in !== undefined && !seconds(body.expires_in)) return null
    return {
      ghToken: encryptGh(body.access_token),
      ghRefreshToken: hasRefresh ? encryptGh(body.refresh_token) : null,
      ghExpiresAt: seconds(body.expires_in) ? startedAt + body.expires_in * 1000 : null,
      ghRefreshExpiresAt: hasRefresh ? startedAt + body.refresh_token_expires_in * 1000 : null,
      oauthInvalid: false,
      oauthRetryAt: 0,
    }
  }

  const stopped = () => ({ cancelled: true, error: 'authorization operation cancelled' })
  const unavailable = (message, retryAt) => ({ error: message, ...(Number.isFinite(retryAt) ? { retryAt } : {}) })
  const invalid = () => ({ fatal: true, error: 'github authorization is no longer valid' })
  const unreadable = () => ({ localFault: true, error: 'stored github authorization is unreadable' })

  async function rotate(row, isCurrent) {
    if (closed || !isCurrent()) return stopped()
    if (dirty && !save()) return unavailable('github authorization storage unavailable')
    if (row.oauthInvalid) return invalid()
    if ((row.oauthRetryAt ?? 0) > now()) return unavailable('github authorization retry deferred', row.oauthRetryAt)
    const refresh = decryptGh(row.ghRefreshToken)
    if (row.ghRefreshToken != null && refresh === null) return unreadable()
    if (refresh === null || (Number.isFinite(row.ghRefreshExpiresAt) && row.ghRefreshExpiresAt <= now())) {
      row.oauthInvalid = true
      save()
      return invalid()
    }
    const flightKey = sha256hex(refresh)
    let flight = refreshFlights.get(flightKey)
    if (flight === undefined) {
      flight = (async () => {
        const startedAt = now()
        try {
          const response = await githubRequest(GITHUB_TOKEN_URL, {
            method: 'POST',
            headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'eac-gateway' },
            body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, grant_type: 'refresh_token', refresh_token: refresh }),
          })
          const body = await response.json().catch(() => null)
          // Transport/server/rate errors outrank an untrusted body. Client
          // configuration errors are operational failures, not user revocation.
          if (response.status === 408 || response.status === 429 || response.status >= 500) return unavailable('github refresh temporarily unavailable')
          if (['bad_refresh_token', 'invalid_grant', 'expired_token'].includes(body?.error)) return invalid()
          if (!response.ok || body?.error) return unavailable('github refresh rejected; check service configuration')
          const fields = tokenFields(body, startedAt, true)
          return fields === null ? unavailable('github refresh returned an invalid response') : { fields }
        } catch (error) {
          return unavailable(error instanceof OAuthDeferred ? 'github refresh temporarily deferred' : 'github refresh temporarily unreachable', error.retryAt)
        }
      })()
      refreshFlights.set(flightKey, flight)
      // Delete only this flight, never a successor.
      void flight.finally(() => { if (refreshFlights.get(flightKey) === flight) refreshFlights.delete(flightKey) })
    }
    const result = await flight
    if (closed || !isCurrent()) return stopped()
    if (result.fields) {
      Object.assign(row, result.fields)
      // Keep the newly rotated pair in memory on write failure. Do not repeat
      // the spent refresh token; a later operation retries persistence first.
      if (!save()) return unavailable('github authorization storage unavailable')
      return { token: decryptGh(row.ghToken) }
    }
    if (result.fatal) row.oauthInvalid = true
    else row.oauthRetryAt = Math.max(now() + OAUTH_RETRY_MS, result.retryAt ?? 0)
    if (result.fatal) save()
    else scheduleMaintenanceSave()
    return result
  }

  async function authorizedStar(row, isCurrent) {
    if (closed || !isCurrent()) return stopped()
    if (dirty && !save()) return unavailable('github authorization storage unavailable')
    if (row.oauthInvalid) return invalid()
    if ((row.oauthRetryAt ?? 0) > now()) return unavailable('github authorization retry deferred', row.oauthRetryAt)
    let token = decryptGh(row.ghToken)
    if (token === null) return unreadable()
    let rotated = false
    if (Number.isFinite(row.ghExpiresAt) && row.ghExpiresAt <= now() + REFRESH_SKEW_MS) {
      // Older expiring rows may have no refresh token. A still-valid access
      // token remains usable; expiry or a 401 then requires a new login.
      if (row.ghRefreshToken || row.ghExpiresAt <= now()) {
        const result = await rotate(row, isCurrent)
        if (!result.token) return result
        token = result.token
        rotated = true
      }
    }
    let verdict = await checkStar(token)
    if (closed || !isCurrent()) return stopped()
    if (verdict.fatal && !rotated && row.ghRefreshToken) {
      const result = await rotate(row, isCurrent)
      if (!result.token) return result
      verdict = await checkStar(result.token)
      if (closed || !isCurrent()) return stopped()
    }
    // One initial request, at most one rotation and one replay; never recurse.
    if (verdict.fatal) { row.oauthInvalid = true; save() }
    return verdict
  }

  function starSingleFlight(row, isCurrent) {
    let flight = checkFlights.get(row)
    if (flight === undefined) {
      flight = authorizedStar(row, isCurrent)
      checkFlights.set(row, flight)
      void flight.finally(() => { if (checkFlights.get(row) === flight) checkFlights.delete(row) })
    }
    return flight
  }

  async function exchangeCode(code, redirectUri, beforeSend) {
    const startedAt = now()
    const response = await githubRequest(GITHUB_TOKEN_URL, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/json', 'user-agent': 'eac-gateway' },
      body: JSON.stringify({ client_id: clientId, client_secret: clientSecret, code, redirect_uri: redirectUri }),
    }, true, beforeSend)
    const body = await response.json().catch(() => null)
    const fields = tokenFields(body, startedAt)
    if (!response.ok || body?.error || fields === null) {
      const reason = ['bad_verification_code', 'incorrect_client_credentials', 'redirect_uri_mismatch'].includes(body?.error)
        ? body.error : 'exchange_failed'
      throw Object.assign(new Error(reason), { reason, upstreamStatus: response.status })
    }
    return fields
  }

  async function fetchGithubUser(token) {
    const response = await githubRequest(`${GITHUB_API}/user`, { headers: githubHeaders(token) })
    if (!response.ok) throw Object.assign(new Error('github user lookup failed'), { reason: 'user_lookup_failed', upstreamStatus: response.status })
    const body = await response.json()
    if (!Number.isFinite(body?.id)) throw new Error('github user lookup returned no id')
    return { id: String(body.id), login: String(body.login ?? ''), avatar: String(body.avatar_url ?? '') }
  }

  /** 204 = starred, 404 = not; 401 is a dead authorization (needs re-login),
   * everything else (403 rate limit, 5xx, network) is transient and must not
   * take access away from a user who may well still be starred. */
  async function checkStar(token) {
    try {
      const response = await githubRequest(`${GITHUB_API}/user/starred/${starRepo}`, { headers: githubHeaders(token) })
      if (response.status === 204) return { starred: true }
      if (response.status === 404) return { starred: false }
      if (response.status === 401) return { fatal: true, error: 'github authorization is no longer valid' }
      return { error: `github answered HTTP ${response.status}`, upstreamStatus: response.status }
    } catch (error) {
      return error instanceof OAuthDeferred ? unavailable('github rate limit', error.retryAt) : unavailable('github temporarily unreachable')
    }
  }

  // ── store mutations ────────────────────────────────────────────────────────
  function mintToken(githubId, user) {
    const token = crypto.randomBytes(32).toString('base64url')
    const hash = sha256hex(token)
    user.tokens = { ...(user.tokens ?? {}), [hash]: { created: now(), lastSeen: now() } }
    store.users[githubId] = user
    rebuildIndex()
    return token
  }

  function lookup(rawToken) {
    if (typeof rawToken !== 'string' || rawToken === '') return null
    const githubId = tokenIndex.get(sha256hex(rawToken))
    if (githubId === undefined) return null
    const user = store.users[githubId]
    if (user === undefined) return null
    const row = user.tokens[sha256hex(rawToken)]
    if (row !== undefined && row.lastSeen !== undefined) row.lastSeen = now()
    return { githubId, user, tokenHash: sha256hex(rawToken) }
  }

  function revokeToken(rawToken) {
    const found = lookup(rawToken)
    if (found === null) return false
    delete found.user.tokens[found.tokenHash]
    rebuildIndex()
    save()
    return true
  }

  function recheckDue(user) {
    if ((user.oauthRetryAt ?? 0) > 0) return now() >= user.oauthRetryAt
    return now() - (user.lastCheck ?? 0) >= recheckMs
  }

  function recheckUser(githubId, user, options = {}) {
    if (user === undefined) return Promise.resolve()
    const existing = recheckFlights.get(user)
    if (existing !== undefined) return existing
    const flight = runUserRecheck(githubId, user, options)
    recheckFlights.set(user, flight)
    const release = () => { if (recheckFlights.get(user) === flight) recheckFlights.delete(user) }
    void flight.then(release, release)
    return flight
  }

  async function runUserRecheck(githubId, user, { force = false } = {}) {
    if (closed || storeFault || user === undefined || store.users[githubId] !== user) return
    // Durability recovery must not wait for the network retry cooldown.
    if (dirty && !save()) return
    // Even forced calls cannot extend or bypass an existing retry deadline.
    if ((user.oauthRetryAt ?? 0) > now()) return
    if (!force && !recheckDue(user)) return
    const isCurrent = () => store.users[githubId] === user
    const previousStarred = user.starred
    const verdict = await starSingleFlight(user, isCurrent)
    if (closed || !isCurrent() || verdict.cancelled) return
    if (verdict.localFault) {
      // Match baseline: local ciphertext/key trouble is not a GitHub verdict.
      user.lastCheckError = verdict.error
      user.oauthRetryAt = now() + OAUTH_RETRY_MS
      scheduleMaintenanceSave()
      return
    }
    user.lastCheck = now()
    // lastCheck records the attempt; retry eligibility is independently driven
    // by oauthRetryAt in check(), the sweep, and this non-forced entry point.
    user.oauthRetryAt = verdict.error !== undefined && !verdict.fatal && !verdict.localFault
      ? Math.max(now() + OAUTH_RETRY_MS, verdict.retryAt ?? 0) : 0
    if (verdict.error !== undefined) {
      user.lastCheckError = verdict.error
      if (verdict.fatal === true) {
        user.starred = false
        user.revokedReason = 'github authorization revoked'
      }
    } else {
      user.lastCheckError = null
      user.starred = verdict.starred === true
      if (user.starred) delete user.revokedReason
      else user.revokedReason = 'star removed'
    }
    if (user.starred !== previousStarred || verdict.fatal) save()
    else scheduleMaintenanceSave()
  }

  /** One sweep over users whose verdict is older than the window. Sequential
   * with a small gap — a handful of users per cycle, well inside the API's
   * authenticated quota, and never a burst that looks like abuse. */
  function recheckAll() {
    if (recheckSweep !== null) return recheckSweep
    const flight = runRecheckSweep()
    recheckSweep = flight
    const release = () => { if (recheckSweep === flight) recheckSweep = null }
    void flight.then(release, release)
    return flight
  }

  async function runRecheckSweep() {
    if (closed || storeFault) return
    sweepPending()
    for (const [id, user] of Object.entries(store.users)) {
      if (closed) break
      // Do not spend scarce token exchanges refreshing expired, idle accounts.
      // A returning user's first request still triggers the normal recheck.
      if (Number.isFinite(user.ghExpiresAt) && user.ghExpiresAt <= now() + REFRESH_SKEW_MS
        && !Object.values(user.tokens ?? {}).some(token => (token.lastSeen ?? 0) > now() - 3_600_000)) continue
      if (oauth.snapshot().retryAt > now()) break
      if (!recheckDue(user)) continue
      await recheckUser(id, user)
      await new Promise(resolve => setTimeout(resolve, 250))
    }
  }

  // The sweep checks eligibility only; healthy users retain their normal
  // recheck interval. Idle users with transient failures retry on the next
  // minute tick after cooldown, rather than waiting another 12 hours.
  const scheduleInterval = options.setIntervalImpl ?? setInterval
  const cancelInterval = options.clearIntervalImpl ?? clearInterval
  const timer = scheduleInterval(() => recheckAll().catch(() => {}), OAUTH_RETRY_MS)
  timer.unref?.()

  // ── per-request verdict ────────────────────────────────────────────────────
  /**
   * @param {string} rawToken - the `x-ofm-user` header value
   * @returns {{ok: boolean, required: boolean, reason?: string, login?: string, user?: object}}
   */
  function check(rawToken) {
    if (closed) return { ok: false, required: enforcement, reason: 'closed', githubId: null }
    if (storeFault) return { ok: false, required: true, reason: 'store_unavailable', githubId: null }
    if (!enforcement) {
      // Compatibility window: nothing is refused, but a presented token is
      // still resolved so the dashboard can tell who is already onboard.
      const found = lookup(rawToken)
      return { ok: true, required: false, user: found?.user ?? null, login: found?.user?.login, githubId: found?.githubId ?? null }
    }
    if (typeof rawToken !== 'string' || rawToken === '') return { ok: false, required: true, reason: 'missing', githubId: null }
    const found = lookup(rawToken)
    if (found === null) return { ok: false, required: true, reason: 'unknown', githubId: null }
    const user = found.user
    if (user.starred !== true) {
      return { ok: false, required: true, reason: 'unstarred', login: user.login, githubId: found.githubId, detail: user.revokedReason ?? user.lastCheckError ?? null }
    }
    // Decide on the stored verdict; a stale one triggers a background refresh
    // rather than a wait, and a failed refresh never takes access away.
    if (recheckDue(user)) void recheckUser(found.githubId, user).catch(() => {})
    return { ok: true, required: true, user, login: user.login, githubId: found.githubId }
  }

  // A cached credit on the original lane can survive a failed background
  // refresh. The separately provisioned model routes require a current verdict.
  function currentStar(user) {
    return user?.starred === true && Number.isFinite(user.lastCheck) && user.lastCheck > 0
      && user.lastCheck <= now() && now() - user.lastCheck < recheckMs && !user.lastCheckError
  }

  function stats() {
    const users = Object.values(store.users)
    return {
      authorized: users.filter(u => u.starred === true).length,
      known: users.length,
      storageHealthy: !storeFault,
      unstarred: users.filter(u => u.starred !== true).length,
      pending: Object.keys(store.pending).length,
      required: enforcement,
      configured,
      repo: starRepo,
      recheckHours,
      oauth: oauth.snapshot(),
    }
  }

  // ── HTTP surface ───────────────────────────────────────────────────────────
  const json = (res, status, payload) => {
    res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
    res.end(JSON.stringify(payload))
  }
  const reference = () => `EAC-${crypto.randomBytes(8).toString('hex')}`
  const page = (res, status, title, body, headers = {}) => {
    if (status >= 400) {
      const ref = headers['x-ofm-request-id'] ?? reference()
      log(JSON.stringify({ lane: 'eac-auth', fault: 'authorization page failed', status, reference: ref }))
      headers = { ...headers, 'x-ofm-request-id': ref }
      body += `<p>关联编号 <code>${ref}</code></p>`
    }
    res.writeHead(status, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'referrer-policy': 'no-referrer', ...headers })
    res.end(htmlPage(title, body))
  }

  const callbackUrl = req => {
    if (publicOrigin !== '') return `${publicOrigin}${prefix}/auth/github/callback`
    const proto = String(req.headers['x-forwarded-proto'] ?? 'https').split(',')[0].trim() || 'https'
    const host = String(req.headers['x-forwarded-host'] ?? req.headers.host ?? '').split(',')[0].trim()
    return `${proto}://${host}${prefix}/auth/github/callback`
  }

  const clientIpOf = options.clientIpOf ?? createClientIpResolver(env)

  function rateLimited(req) {
    const ip = clientIpOf(req)
    const nowMs = now()
    const row = authHits.get(ip)
    if (row === undefined || nowMs - row.start >= 60_000) {
      if (authHits.size > 5_000) for (const [k, v] of authHits) if (nowMs - v.start >= 60_000) authHits.delete(k)
      authHits.set(ip, { start: nowMs, count: 1 })
      return false
    }
    row.count += 1
    return row.count > AUTH_RATE_PER_MINUTE
  }

  const starLink = () => `https://github.com/${starRepo}`

  /** Drop expired pending links. `persist=false` (store load) folds the sweep
   * into the caller's next save instead of writing during startup. */
  function sweepPending(persist = true) {
    const t = now()
    let dropped = false
    for (const section of [store.pending, store.tickets, store.callbacks, store.bindings]) {
      for (const [id, entry] of Object.entries(section)) {
        if (entry.exp < t) { delete section[id]; dropped = true }
      }
    }
    if (dropped && persist) save()
    return dropped
  }

  /**
   * Record a collectable login result for `link`. The raw per-user token is
   * encrypted at rest like the GitHub token; the plugin collects it by
   * polling, and the entry stays collectable until it expires — a poll whose
   * response dies mid-flight (origin restart, proxy reset) is retried by the
   * plugin's existing loop instead of stranding a completed login.
   */
  function rememberPending(link, binding, entry) {
    sweepPending(false)
    if (binding.required) store.bindings[link] = binding
    const { token, ...rest } = entry
    store.pending[link] = { ...rest, ...(token === undefined ? {} : { token: encryptGh(token) }),
      binding, exp: loginDeadline(binding, PENDING_TTL_MS) }
    return save()
  }

  function loginDeadline(binding, ttl) {
    return Math.min(now() + ttl, binding.exp ?? Infinity)
  }

  function bindingActive(link, binding) {
    if (typeof link !== 'string' || !validLink(link) || !isRecord(binding)) return false
    if (!BOUND_LINK_PATTERN.test(link)) return binding.required === false && binding.challenge === undefined && binding.exp === undefined
    return binding.required === true && Number.isSafeInteger(binding.exp) && binding.exp > now()
      && sha256Bytes(binding.challenge) !== null
  }

  function sameBinding(a, b) {
    return a?.required === b?.required && a?.challenge === b?.challenge && a?.exp === b?.exp
  }

  /** Callers check transaction validity before testing proof. */
  function verifierAccepted(binding, req) {
    if (binding.required === false) return true
    const verifier = req.headers['x-ofm-login-verifier']
    if (typeof verifier !== 'string' || !VERIFIER_PATTERN.test(verifier)) return false
    const challenge = sha256Bytes(binding.challenge)
    return challenge !== null && crypto.timingSafeEqual(crypto.createHash('sha256').update(verifier, 'utf8').digest(), challenge)
  }

  function pendingEntry(link) {
    const entry = store.pending[link]
    if (entry === undefined) return undefined
    if (entry.exp < now()) {
      delete store.pending[link]
      save()
      return undefined
    }
    return entry
  }

  function pendingToken(entry) {
    return decryptGh(entry.token) ?? (typeof entry.token === 'string' && !entry.token.startsWith('v1.') ? entry.token : '')
  }

  function grant(link, binding, githubUser, ghToken) {
    if (closed) throw new Error('authorization gate closed')
    if (!bindingActive(link, binding)) throw new Error('login transaction expired')
    // Replace the row so an older in-flight recheck cannot overwrite this login.
    const previous = store.users[githubUser.id]
    const user = { ...(previous ?? { created: now(), tokens: {} }), tokens: { ...(previous?.tokens ?? {}) } }
    user.login = githubUser.login
    user.avatar = githubUser.avatar
    Object.assign(user, ghToken)
    user.starred = true
    user.lastCheck = now()
    user.lastCheckError = null
    delete user.revokedReason
    const token = mintToken(githubUser.id, user)
    if (!rememberPending(link, binding, { status: 'ok', token, login: githubUser.login, avatar: githubUser.avatar })) throw new Error('authorization storage unavailable')
    return token
  }

  const completedPage = { status: 200, title: '✅ 授权成功，请返回应用', body: '<p>本次授权已完成，请返回插件查看状态。</p>' }
  const restartPage = { status: 502, title: '请重新发起登录', body: '<p>请回到插件设置页重新发起 GitHub 登录，以取得新的授权码。</p>' }

  function retryPage(retryAt, canResume) {
    const seconds = Math.max(1, Math.ceil((retryAt - now()) / 1000))
    const action = canResume ? '然后刷新本页继续核验。' : '然后回到插件设置页重新发起登录。'
    return { status: 503, title: 'GitHub 暂时繁忙，请稍后重试', headers: { 'retry-after': String(seconds) },
      body: `<p>请等待 ${seconds} 秒，${action}</p>` }
  }

  function starPage(ticket, login) {
    return { status: 200, title: '还差一步：给仓库点个 Star', body:
      `<p>已用 GitHub 账号 <code>${escapeHtml(login)}</code> 登录。给仓库点 Star 后，回到本页重新检查。</p>
       <a class="btn" href="${starLink()}" target="_blank" rel="noreferrer">⭐ 去 Star</a>
       <a class="btn alt" href="${prefix}/auth/github/recheck?t=${encodeURIComponent(ticket)}">我已 star，重新检查</a>` }
  }

  async function finishCallback(record, code, redirectUri) {
    const { link, binding } = record
    let stage = 'exchange'
    try {
      if (dirty && !save()) throw new Error('storage unavailable')
      const pending = pendingEntry(link)
      if (record.done || pending?.status === 'ok') return completedPage
      if (record.restart) return record.retryAt > now() ? retryPage(record.retryAt, false) : restartPage
      if (!pending || (pending.status === 'unstarred' && !record.ticket)) return { ...restartPage, status: 400 }
      if (record.ticket) {
        const ticket = decryptGh(record.ticket)
        return ticket && store.tickets[sha256hex(ticket)] ? starPage(ticket, pending.login) : { ...restartPage, status: 400 }
      }
      const canResume = !record.attempted || !!record.credentials
      if (record.retryAt > now()) return retryPage(record.retryAt, canResume && record.retryAt < record.exp)
      if (!canResume) {
        // A restart after dispatch and before saving the reply has the same
        // ambiguity as losing that reply in transit.
        throw new Error('exchange outcome unknown')
      }
      if (!record.credentials) {
        record.credentials = await exchangeCode(code, redirectUri, () => {
          // Persist before dispatch. A lost response or a process restart leaves
          // an ambiguous exchange terminal even if GitHub consumed the code.
          record.attempted = true
          if (!save()) throw new Error('storage unavailable')
        })
        if (!save()) throw new Error('storage unavailable')
      }
      if (closed) return restartPage
      stage = 'user'
      const token = decryptGh(record.credentials.ghToken)
      if (!token) throw new Error('stored authorization unavailable')
      const user = record.user ?? await fetchGithubUser(token)
      record.user = user
      stage = 'star'
      const verdict = await checkStar(token)
      if (verdict.retryAt) throw new OAuthDeferred(verdict.retryAt)
      if (verdict.error) throw Object.assign(new Error('star check failed'), { upstreamStatus: verdict.upstreamStatus })
      if (closed) return restartPage
      if (!bindingActive(link, binding)) return { ...restartPage, status: 400 }
      stage = 'storage'
      const fields = record.credentials
      delete record.credentials
      delete record.user
      if (!verdict.starred) {
        const ticket = crypto.randomBytes(24).toString('base64url')
        record.ticket = encryptGh(ticket)
        store.tickets[sha256hex(ticket)] = { link, login: user.login, ...fields, githubId: user.id, avatar: user.avatar,
          binding, exp: loginDeadline(binding, TICKET_TTL_MS) }
        if (!rememberPending(link, binding, { status: 'unstarred', login: user.login })) throw new Error('storage unavailable')
        return starPage(ticket, user.login)
      }
      record.done = true
      grant(link, binding, user, fields)
      return completedPage
    } catch (error) {
      const deferred = error instanceof OAuthDeferred
      if (deferred) record.retryAt = error.retryAt
      const resume = deferred && (!record.attempted || !!record.credentials) && record.retryAt < record.exp
      if (!resume) {
        record.restart = true
        delete record.credentials
        delete record.user
        // Let the host's next poll retire this link so a fresh login is available.
        if (store.pending[link]?.status === 'waiting' && sameBinding(store.pending[link].binding, binding)) delete store.pending[link]
      }
      if (!closed) save()
      const safeReasons = ['bad_verification_code', 'incorrect_client_credentials', 'redirect_uri_mismatch', 'user_lookup_failed']
      const reason = deferred || safeReasons.includes(error?.reason) ? error.reason : 'request_failed'
      log(JSON.stringify({ lane: 'eac-auth', fault: deferred ? 'oauth callback deferred' : 'oauth callback failed',
        reference: record.ref, stage, reason, upstreamStatus: Number.isInteger(error?.upstreamStatus) ? error.upstreamStatus : undefined }))
      return deferred ? retryPage(record.retryAt, resume) : restartPage
    }
  }

  /**
   * Handle one auth route. Returns true when the request was answered here.
   * @param {import('node:http').IncomingMessage} req
   * @param {import('node:http').ServerResponse} res
   * @param {URL} url
   */
  function handle(req, res, url) {
    const route = url.pathname.startsWith(prefix + '/auth') ? url.pathname.slice(prefix.length) : url.pathname
    if (!route.startsWith('/auth/')) return false
    if (closed) return json(res, 503, { error: { message: 'authorization gate closed' } }), true
    if (storeFault) return json(res, 503, { error: { message: 'authorization storage unavailable' } }), true
    if (rateLimited(req)) { json(res, 429, { error: { message: 'too many authorization attempts; retry later' } }); return true }

    if (req.method === 'GET' && route === '/auth/poll') {
      const link = url.searchParams.get('link') ?? ''
      if (!validLink(link)) return json(res, 400, { error: { message: 'bad link code' } }), true
      if (dirty && !save()) return json(res, 503, { error: { message: 'authorization storage unavailable' } }), true
      const entry = pendingEntry(link)
      // Unknown or swept: the link was never opened, or its window has passed.
      // Telling the plugin apart from "not finished yet" lets it stop polling
      // instead of waiting out its full timeout on a dead link.
      if (entry === undefined || !bindingActive(link, entry.binding)) return json(res, 200, { status: 'expired' }), true
      if (!verifierAccepted(entry.binding, req)) return json(res, 403, { error: { message: 'login verifier required' } }), true
      if (entry.binding.required) res.setHeader(BINDING_HEADER, BINDING_SCHEME)
      if (entry.status === 'waiting') return json(res, 200, { status: 'pending' }), true
      if (entry.status === 'unstarred') return json(res, 200, { status: 'unstarred', login: entry.login, repo: starRepo }), true
      const token = pendingToken(entry)
      const found = lookup(token)
      if (found === null || found.user.starred !== true) {
        delete store.pending[link]
        save()
        return json(res, 200, { status: 'expired' }), true
      }
      // Preserve upstream's repeatable legacy delivery. New clients ACK only
      // after local persistence, removing the encrypted pending copy early.
      const retain = url.searchParams.get('retain') === '1'
      return json(res, 200, { status: 'ok', token, login: entry.login, avatar: entry.avatar ?? '', repo: starRepo, ...(retain ? { ackRequired: true } : {}) }), true
    }

    if (req.method === 'POST' && route === '/auth/ack') {
      const link = url.searchParams.get('link') ?? ''
      if (!validLink(link)) return json(res, 400, { error: { message: 'bad link code' } }), true
      if (dirty && !save()) return json(res, 503, { error: { message: 'authorization storage unavailable' } }), true
      const token = String(req.headers['x-ofm-user'] ?? '')
      const found = lookup(token)
      const entry = pendingEntry(link)
      const binding = entry === undefined ? store.bindings[link] : entry.binding
      const needsProof = entry !== undefined || BOUND_LINK_PATTERN.test(link)
      if (found === null || found.user.starred !== true || (entry !== undefined && pendingToken(entry) !== token)
        || (needsProof && (!bindingActive(link, binding) || !verifierAccepted(binding, req)))) {
        return json(res, 401, { error: { message: 'invalid delivery confirmation' } }), true
      }
      // Idempotent after the matching delivery has already been removed.
      if (entry !== undefined) {
        if (binding.required) store.bindings[link] = binding
        delete store.pending[link]
        if (!save()) {
          store.pending[link] = entry
          return json(res, 503, { error: { message: 'authorization storage unavailable' } }), true
        }
      }
      return json(res, 200, { ok: true }), true
    }

    if (req.method === 'GET' && route === '/auth/status') {
      const found = lookup(String(req.headers['x-ofm-user'] ?? ''))
      const base = { configured, required: enforcement, repo: starRepo, recheckHours }
      if (found === null) return json(res, 200, { ...base, authorized: false }), true
      const user = found.user
      if (recheckDue(user)) void recheckUser(found.githubId, user).catch(() => {})
      return json(res, 200, {
        ...base,
        authorized: user.starred === true,
        login: user.login ?? '',
        avatar: user.avatar ?? '',
        starred: user.starred === true,
        lastCheck: user.lastCheck ?? null,
        unverified: user.starred === true && !currentStar(user),
        lastCheckError: user.lastCheckError ? 'verification_failed' : null,
        reason: user.revokedReason ?? null,
      }), true
    }

    if (req.method === 'POST' && route === '/auth/logout') {
      const token = String(req.headers['x-ofm-user'] ?? '')
      const ok = revokeToken(token)
      return json(res, 200, { ok }), true
    }

    if (req.method === 'GET' && route === '/auth/github/start') {
      if (!configured || !keyReady) {
        return page(res, 503, 'EAC 渠道 · GitHub 登录未就绪',
          `<p>服务器尚未配置 GitHub OAuth（GITHUB_CLIENT_ID / GITHUB_CLIENT_SECRET），请稍后再试或联系维护者。</p>`), true
      }
      const link = url.searchParams.get('link') ?? ''
      if (!validLink(link)) return page(res, 400, '链接无效', '<p>登录链接缺少或格式不正确，请回到插件设置页重新发起登录。</p>'), true
      // Live rows carry their own binding. The index also remembers the
      // original challenge when a browser URL is reopened after delivery.
      const challenge = req.headers['x-ofm-login-challenge']
      const bound = BOUND_LINK_PATTERN.test(link)
      if (challenge !== undefined && (!bound || sha256Bytes(challenge) === null)) {
        return page(res, 400, '链接无效', '<p>登录校验参数格式不正确，请回到插件设置页重新发起登录。</p>'), true
      }
      const pending = pendingEntry(link)
      let binding = pending === undefined ? store.bindings[link] : pending.binding
      if (pending === undefined && binding === undefined) {
        if (!bound) binding = LEGACY_BINDING
        else if (challenge !== undefined) binding = { required: true, challenge, exp: now() + BINDING_TTL_MS }
      }
      if (!bindingActive(link, binding)) return page(res, 400, restartPage.title, restartPage.body), true
      const ready = pending === undefined ? rememberPending(link, binding, { status: 'waiting' }) : !dirty || save()
      if (!ready) return page(res, 503, '登录服务暂时不可用', '<p>请稍后从插件重新发起登录。</p>'), true
      // OAuth state is visible to the browser. Sign the protocol and deadline
      // while keeping the challenge on the gateway.
      const state = signState({ link, bindingExpiresAt: binding.exp ?? null, exp: loginDeadline(binding, STATE_TTL_MS) })
      const authorize = new URL(GITHUB_AUTHORIZE)
      authorize.searchParams.set('client_id', clientId)
      authorize.searchParams.set('redirect_uri', callbackUrl(req))
      authorize.searchParams.set('scope', 'read:user offline_access')
      authorize.searchParams.set('state', state)
      res.writeHead(302, { location: authorize.toString(), 'cache-control': 'no-store',
        ...(binding.required && challenge === binding.challenge ? { [BINDING_HEADER]: BINDING_SCHEME } : {}) })
      return res.end(), true
    }

    if (req.method === 'GET' && route === '/auth/github/callback') {
      const state = verifyState(url.searchParams.get('state'))
      const code = url.searchParams.get('code') ?? ''
      if (state === null || code === '') {
        return page(res, 400, '授权已过期', '<p>这次登录请求已过期或校验失败，请回到插件设置页重新发起登录。</p>'), true
      }
      const link = String(state.link ?? '')
      if (!validLink(link)) return page(res, 400, '链接无效', '<p>登录链接格式不正确，请重新发起登录。</p>'), true
      const key = sha256hex(code)
      let record = store.callbacks[key]
      if (record && record.link !== link) return page(res, 400, restartPage.title, restartPage.body), true
      const pending = pendingEntry(link)
      const binding = record === undefined ? pending?.binding : record.binding
      if (!bindingActive(link, binding) || state.bindingExpiresAt !== (binding.exp ?? null)
        || (record && pending && !sameBinding(pending.binding, binding))) {
        return page(res, 400, restartPage.title, restartPage.body), true
      }
      if (!record && pending?.status === 'ok') return page(res, completedPage.status, completedPage.title, completedPage.body), true
      if (!record && (pending?.status !== 'waiting' || (pending.callbackKey && pending.callbackKey !== key))) {
        return page(res, 400, '请重新发起登录', restartPage.body), true
      }
      let flight = callbackFlights.get(link)
      if (flight && flight.key !== key) return page(res, 409, '此登录正在处理', '<p>请等待当前授权完成；要切换账号请从插件重新发起登录。</p>'), true
      if (!flight) {
        if (callbackFlights.size >= 256) return page(res, 503, '登录请求较多', '<p>请稍后重试。</p>', { 'retry-after': '30' }), true
        if (!record) {
          pending.callbackKey = key
          record = { link, binding, ref: reference(), exp: state.exp }
          store.callbacks[key] = record
        }
        const result = finishCallback(record, code, callbackUrl(req))
        flight = { key, result }
        callbackFlights.set(link, flight)
        const release = () => { if (callbackFlights.get(link) === flight) callbackFlights.delete(link) }
        void result.then(release, release)
      }
      void flight.result.then(result => {
        if (!res.destroyed) page(res, result.status, result.title, result.body,
          result.status < 400 ? result.headers : { ...result.headers, 'x-ofm-request-id': record.ref })
      })
      return true
    }

    if (req.method === 'GET' && route === '/auth/github/recheck') {
      const ticketId = sha256hex(url.searchParams.get('t') ?? '')
      const ticket = store.tickets[ticketId]
      if (ticket === undefined || ticket.exp < now() || !bindingActive(ticket.link, ticket.binding)) {
        return page(res, 400, '检查链接已过期', '<p>请回到插件设置页重新发起登录。</p>'), true
      }
      return void (async () => {
        const isCurrent = () => store.tickets[ticketId] === ticket && ticket.exp >= now() && bindingActive(ticket.link, ticket.binding)
        const verdict = await starSingleFlight(ticket, isCurrent)
        if (closed || !isCurrent() || verdict.cancelled) return page(res, 400, '检查链接已过期', '<p>请回到插件设置页重新发起登录。</p>')
        if (verdict.fatal) {
          delete store.tickets[ticketId]
          delete store.pending[ticket.link]
          save()
          return page(res, 401, '授权已过期', '<p>请回到插件设置页重新发起登录。</p>')
        }
        if (verdict.retryAt > now()) {
          ticket.oauthRetryAt = verdict.retryAt
          save()
          const busy = retryPage(verdict.retryAt, verdict.retryAt < ticket.exp)
          return page(res, busy.status, busy.title, busy.body, busy.headers)
        }
        if (verdict.error !== undefined && verdict.fatal !== true) {
          return page(res, 502, 'GitHub 暂时不可用', `<p>无法确认 star 状态（${escapeHtml(verdict.error)}），请稍后再试。</p>`)
        }
        if (verdict.starred !== true) {
          return page(res, 200, '还没有检测到 Star',
            `<p>账号 <code>${escapeHtml(ticket.login)}</code> 的 star 还没生效（GitHub 侧偶尔有几秒延迟）。</p>
             <a class="btn" href="${starLink()}" target="_blank" rel="noreferrer">⭐ 去 Star</a>
             <a class="btn alt" href="${prefix}/auth/github/recheck?t=${url.searchParams.get('t')}">再检查一次</a>`)
        }
        delete store.tickets[ticketId]
        grant(ticket.link, ticket.binding, { id: ticket.githubId, login: ticket.login, avatar: ticket.avatar }, { ghToken: ticket.ghToken, ghRefreshToken: ticket.ghRefreshToken, ghExpiresAt: ticket.ghExpiresAt, ghRefreshExpiresAt: ticket.ghRefreshExpiresAt, oauthInvalid: false, oauthRetryAt: 0 })
        return page(res, 200, '✅ 已确认 Star，授权成功',
          `<p>账号 <code>${escapeHtml(ticket.login)}</code> 已 star 仓库，插件会在几秒内自动完成授权，可以关闭这个页面了。</p>`)
      })().catch(() => page(res, 503, '授权失败', '<p>授权服务暂时不可用，请稍后再试。</p>')), true
    }

    return json(res, 404, { error: { message: 'not found' } }), true
  }

  load()
  if (enforcement && !configured) {
    log(JSON.stringify({ lane: 'eac-auth', fault: 'REQUIRE_USER_TOKEN=1 but GitHub OAuth is not configured — every chat turn will be refused' }))
  }

  return {
    configured,
    enforcement,
    prefix,
    handle,
    check,
    currentStar,
    stats,
    storePath,
    /** Test seam: run one recheck sweep now. */
    recheckAll,
    /** Test seam: force a single user's recheck. */
    recheckUser: (githubId, force = true) => recheckUser(githubId, store.users[githubId], { force }),
    /** Test seam: inspect the store without touching the file. */
    snapshot: () => JSON.parse(JSON.stringify(store)),
    close() {
      if (closed) return
      // Best effort final persistence; callers must await ongoing operations
      // before a graceful replacement to avoid losing a GitHub rotation reply.
      if (dirty || maintenanceDirty) save()
      if (maintenanceTimer !== null) clearTimeout(maintenanceTimer)
      maintenanceTimer = null
      closed = true
      cancelInterval(timer)
      for (const controller of requests) controller.abort()
    },
  }
}
