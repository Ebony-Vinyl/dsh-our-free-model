/**
 * The lane's own egress: one switchable outlet every upstream request walks out
 * through.
 *
 * Three call sites make the requests the region gate and the per-IP pools see —
 * `postStreamed` and `getJson` in src/http.js, `detectEgress` in src/probe.js —
 * and all three used to be a bare `fetch`. This module keeps them on `fetch`
 * and moves the routing underneath: with an outlet configured, `egressFetch`
 * rewrites the call to a loopback relay it owns, and the relay opens the real
 * connection through the outlet. The call sites keep their bodies, headers,
 * signals and `redirect: 'error'` policy verbatim, so a proxied turn and a
 * direct one differ in exactly one thing: which socket leaves this machine.
 *
 * Two outlet shapes, one dialer:
 *
 *   - `client`   — an http/https/socks5 proxy address that already exists (the
 *                  user's own client, a LAN gateway). The plugin dials it.
 *   - `subscription` — the plugin spawns mihomo (Clash Verge's core, or any
 *                  mihomo/clash binary found on the machine) with a
 *                  proxy-provider pointing at the subscription URL and a
 *                  url-test group that re-measures every node every five
 *                  minutes. The lowest-latency node wins, a 429 in the
 *                  health-check marks the node dead and takes it out of the
 *                  rotation, and the plugin only ever dials the local mixed
 *                  port — it never parses a vless/vmess/trojan URI itself.
 *
 * Why spawn rather than embed: the light route (parse `http(s)/socks5` entries
 * and dial them in-process) cannot express a vless-REALITY subscription at all,
 * and a 108-byte PROXY-style trick cannot either — the protocol work belongs to
 * a purpose-built binary that already does health scoring and group selection.
 * The plugin's job is the seam: config in, local port out, `egressFetch`
 * unchanged between modes.
 *
 * Security notes that the settings route relies on:
 *
 *   - The relay binds `127.0.0.1` on an ephemeral port and is deliberately not
 *     an open proxy: every start mints a random key, `egressFetch` presents it,
 *     and any other caller — a neighbouring local process, a rebound page — is
 *     refused before a single dial. A keyed caller still needs an absolute
 *     http(s) target, and nothing else in the process rewrites.
 *   - The managed mihomo's mixed port is passworded (`authentication`) with a
 *     per-start credential the plugin is the only holder of, so the outlet
 *     cannot be borrowed by another process on this machine.
 *   - The subscription URL is a bearer credential: it is written to the mihomo
 *     config file (mode 0600-ish, inside the plugin's own data dir), never
 *     logged, and surfaced to the settings page as a hostname only.
 *   - `mihomoPath` comes from local settings, which the trust fence already
 *     gates the same way it gates every other write; there is no download step
 *     anywhere in this file.
 */
import { discardResponseBody } from './response-body.js'
import fs from 'node:fs'
import net from 'node:net'
import tls from 'node:tls'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { lookup } from 'node:dns/promises'
import { spawn } from 'node:child_process'
import { bunFetch, findBunExecutable } from './bun-fetch.js'
import { restrictPermissions } from './open-external.js'
import { parseRetryAfterMs } from './accounts/core/upstream-signals.js'

/** The loopback address the relay listens on. Never a routable one. */
const RELAY_HOST = '127.0.0.1'
/** Carries the absolute target URL from `egressFetch` to the relay. */
const TARGET_HEADER = 'x-ofm-egress-target'
/** Carries this start's relay key. Every listen mints one, `egressFetch` is the
 *  only thing that learns it, and a request without it is not the plugin — it
 *  is refused before a single dial, so the loopback port is nobody's open
 *  proxy. Never forwarded upstream: the relay strips it like the target. */
const KEY_HEADER = 'x-ofm-egress-key'
/** One dial (connect, CONNECT response, socks5 handshake, TLS) gets this long. */
const DIAL_TIMEOUT_MS = 10_000
/** A freshly spawned mihomo gets this long to open its mixed port. */
const READY_TIMEOUT_MS = 15_000
/** Schemes a `client` outlet may speak. The subscription path needs none: it
 *  always dials the local mixed port over plain http. */
const CLIENT_SCHEMES = new Set(['http:', 'https:', 'socks5:', 'socks5h:'])
/** Hop-by-hop headers never forwarded across the relay boundary, either
 *  direction. `transfer-encoding` is dropped too: Node re-derives framing from
 *  the stream it is handed, and forwarding a foreign `chunked` marker would
 *  double-frame it. */
const HOP_BY_HOP = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'transfer-encoding', 'upgrade', 'proxy-connection'])

/**
 * The live relay, owned by whichever generation started it. Module-level on
 * purpose: `egressFetch` is imported by src/http.js and src/probe.js, which
 * have no handle on the index fiber, and a hot reload swaps this whole module
 * while the old relay's disposer tears the old one down.
 */
let activeRelay = null
let eacRelay = null

/**
 * The OpenCode lane's own exits — a pool, not one address.
 *
 * The free tier's usage ceiling is counted per egress IP, so moving *this lane's*
 * requests through a different exit is the one lever that moves the counter
 * (issue #708). One address is not enough in practice: a burned IP answers every
 * request with `429 FreeUsageLimitError` and a multi-hour `Retry-After`, so the
 * lane needs somewhere else to go *within the same turn* — which is what the
 * reference gateway does by walking a proxy list.
 *
 * Each entry is one dialable route:
 *   - `url`     the parsed proxy address
 *   - `pool`    a rotating pool endpoint (`#pool`): every connection already
 *               exits from a different IP, so it is never cooled
 *   - `coolingUntil` when a 429/abuse verdict last said this exit is spent
 *   - `lastError`   the one-line reason the settings page shows
 *
 * Nothing here rotates on its own initiative: an exit is only skipped after the
 * upstream said so about that exit.
 */
let laneExits = []
/** How many distinct exits one request may try before giving up. */
let laneMaxTries = 3

/** Cooldowns. A 429 carries its own window; the rest are conservative guesses. */
const LANE_ABUSE_COOLDOWN_MS = 15 * 60 * 1000
const LANE_TRANSPORT_COOLDOWN_MS = 60 * 1000
const LANE_QUOTA_DEFAULT_MS = 60 * 60 * 1000
/**
 * Ceiling on how long a 429 may keep one exit out of the pool.
 *
 * The `Retry-After` header is attacker-adjacent data and the upstream has
 * answered it with values in the tens of thousands of seconds (measured:
 * `Retry-After: 70411` on an exit that answered 200 seventeen minutes later).
 * An unclamped cooldown removes a perfectly good exit from the pool for most of
 * a day, and when every configured exit is cooling the pool is bypassed
 * entirely — the exact outcome the pool exists to prevent. The ceiling covers
 * the headerless fallback too, so no single 429 can take an exit out for longer
 * than this. The same limit applies to the lane breaker in
 * `src/core/runtime.js`; being wrong here costs one skipped request, being
 * wrong the other way costs an exit.
 */
const LANE_QUOTA_MAX_MS = 30 * 60 * 1000

/**
 * Wordings the free tier uses for an IP-level abuse refusal (as opposed to a
 * request-shape refusal, which another exit cannot fix). Lifted from the
 * reference gateway's `abuse.go`, which measured them against the live upstream.
 */
const ABUSE_MARKERS = [
  'abusive traffic',
  'abuse traffic',
  'abuse of traffic',
  'free models aren\'t available',
]

/** Parse one configured entry, splitting a `#pool` / `pool+` marker. */
function parseExitEntry(raw) {
  let text = String(raw ?? '').trim()
  if (text === '') return null
  let pool = false
  if (/^pool\+/i.test(text)) { text = text.slice(5).trim(); pool = true }
  if (/#pool$/i.test(text)) { text = text.replace(/#pool$/i, '').trim(); pool = true }
  let parsed
  try { parsed = new URL(text) } catch {
    throw new Error('Invalid URL: proxy address could not be parsed')
  }
  if (!CLIENT_SCHEMES.has(parsed.protocol)) {
    throw new Error(`unsupported proxy scheme "${parsed.protocol}" — use http, https, socks5 or socks5h`)
  }
  return { url: parsed, pool, coolingUntil: 0, lastError: '' }
}

/**
 * Point the OpenCode lane at a set of exits.
 *
 * Accepts an array of addresses, or a single address string (the older shape).
 * `#pool` / `pool+` marks a rotating pool endpoint. Invalid addresses throw: a
 * typo'd proxy must fail loudly at save time, not on the first turn. An empty
 * list clears the pool and the lane falls back to the global outlet, then the
 * environment, then direct.
 */
export function setFreeLaneProxies(list) {
  const entries = typeof list === 'string' ? [list] : Array.isArray(list) ? list : []
  const next = []
  const seen = new Set()
  for (const raw of entries) {
    const exit = parseExitEntry(raw)
    if (exit === null) continue
    // Deduplicate on the dial URL: the same endpoint listed twice is one exit.
    const key = `${exit.url.href}${exit.pool ? '#pool' : ''}`
    if (seen.has(key)) continue
    seen.add(key)
    next.push(exit)
  }
  // Carry the cooldown of an exit that survived the edit, so saving an unrelated
  // setting does not resurrect an IP the upstream just blocked.
  for (const exit of next) {
    const previous = laneExits.find(old => old.url.href === exit.url.href)
    if (previous !== undefined) {
      exit.coolingUntil = previous.coolingUntil
      exit.lastError = previous.lastError
    }
  }
  laneExits = next
}

/** Single-address convenience wrapper (the pre-pool settings shape). */
export function setFreeLaneProxy(url) {
  setFreeLaneProxies(String(url ?? '').trim() === '' ? [] : [url])
}

/** How many exits the lane may try per request. Clamped to something sane. */
export function setFreeLaneMaxTries(value) {
  const number = Number(value)
  laneMaxTries = Number.isFinite(number) && number >= 1 ? Math.min(8, Math.trunc(number)) : 3
}

/** Whether any lane exit is configured. */
export function freeLaneProxyActive() {
  return laneExits.length > 0
}

/** The configured addresses, in order, without credentials (for the settings page). */
export function freeLaneExitSnapshot() {
  const now = Date.now()
  return laneExits.map(exit => ({
    // `outletLabel` is the same mask the global outlet uses: protocol, host and
    // port only — never userinfo, path or query, which routinely carry tokens.
    label: outletLabel(exit.url.href),
    pool: exit.pool,
    coolingMs: exit.pool ? 0 : Math.max(0, exit.coolingUntil - now),
    lastError: exit.lastError,
  }))
}

/** Clear every exit's cooldown. Used by the settings page's "clear" button. */
export function clearLaneExits() {
  let cleared = 0
  for (const exit of laneExits) {
    if (exit.coolingUntil === 0 && exit.lastError === '') continue
    exit.coolingUntil = 0
    exit.lastError = ''
    cleared += 1
  }
  return cleared
}

/** Is this exit usable right now? */
function exitUsable(exit, now) {
  // A pool endpoint rotates its own exit IP per connection, so an upstream 429
  // says nothing durable about it — cooling it would only throw away the one
  // route that might already be somewhere else.
  if (exit.pool) return true
  return exit.coolingUntil <= now
}

/**
 * Choose the exits one request may try, in order.
 *
 * The first pick is stable per session (a conversation keeps one exit, so its
 * quota accounting stays coherent), and the rest are the other usable exits in
 * configuration order. With no session signal the walk starts round-robin, which
 * spreads unrelated turns across the pool.
 */
function laneExitCandidates(session) {
  const now = Date.now()
  const usable = laneExits.filter(exit => exitUsable(exit, now))
  if (usable.length === 0) return []
  let start = 0
  if (typeof session === 'string' && session !== '') {
    let hash = 0
    for (let index = 0; index < session.length; index++) hash = (hash * 31 + session.charCodeAt(index)) >>> 0
    start = hash % usable.length
  } else {
    laneRoundRobin = (laneRoundRobin + 1) % usable.length
    start = laneRoundRobin
  }
  const ordered = []
  for (let offset = 0; offset < usable.length; offset++) ordered.push(usable[(start + offset) % usable.length])
  return ordered
}

/** Round-robin cursor for turns that carry no session signal. */
let laneRoundRobin = 0

/**
 * Record what one exit's attempt produced, so the pool learns which route is
 * spent. `status` is the HTTP status, or undefined for a transport failure.
 */
function noteLaneExitResult(exit, status, retryAfterMs, bodyText) {
  if (exit === null || exit.pool) return
  if (status === 429) {
    const asked = Number.isFinite(retryAfterMs) && retryAfterMs > 0 ? retryAfterMs : LANE_QUOTA_DEFAULT_MS
    // Clamp: see LANE_QUOTA_MAX_MS. A 429 on one exit says "this IP is spent
    // now", not "for the rest of the day".
    exit.coolingUntil = Date.now() + Math.min(asked, LANE_QUOTA_MAX_MS)
    exit.lastError = 'the upstream quota window is closed on this exit'
    return
  }
  if (status === 403 && isAbuseRefusal(bodyText)) {
    exit.coolingUntil = Date.now() + LANE_ABUSE_COOLDOWN_MS
    exit.lastError = 'the upstream flagged this exit\'s IP for abusive traffic'
    return
  }
  if (status === undefined) {
    exit.coolingUntil = Date.now() + LANE_TRANSPORT_COOLDOWN_MS
    exit.lastError = 'this exit could not be reached'
    return
  }
  // Anything else is about the request, not the route: leave the exit alone.
  exit.lastError = ''
}

/** Does this 403 body describe an IP-level abuse refusal? */
function isAbuseRefusal(text) {
  if (typeof text !== 'string' || text === '') return false
  const lower = text.toLowerCase()
  return ABUSE_MARKERS.some(marker => lower.includes(marker))
}

/** The session a request belongs to, read off its headers (no new parameter). */
function sessionOf(init) {
  const headers = init?.headers
  if (headers === null || headers === undefined) return ''
  const read = name => typeof headers.get === 'function' ? headers.get(name)
    : headers[name] ?? headers[name.toLowerCase()]
  return String(read('x-opencode-session') ?? read('x-session-id') ?? '')
}

/**
 * The proxy address the environment names for this lane (`envProxyFor`), or
 * null. Exactly the three variables issue #708 used: `HTTPS_PROXY` (this
 * lane's targets are https), falling back to `HTTP_PROXY`, minus anything
 * `NO_PROXY` excludes. Only opencode.ai is ever matched here — the lane's own
 * host — so a broad `NO_PROXY` cannot silently un-proxy the plugin's other
 * traffic (those never consulted the environment to begin with).
 */
export function envProxyFor(target) {
  const noProxy = String(process.env.NO_PROXY ?? process.env.no_proxy ?? '')
  // The argument may be a bare hostname (no port to match against) or the URL
  // the lane is about to dial. `NO_PROXY` is a list with its own grammar, and
  // comparing the raw text ignored three spellings that mean "do not proxy
  // this": a `*` entry inside a list, a `*.host` wildcard, and a `host:port`
  // entry. Each one silently sent the lane through a proxy the user had just
  // excluded — the platform's own matcher (`noProxyMatches` in
  // src/plugin-platform/transport/network.mjs) reads all three.
  const url = target instanceof URL ? target : null
  const host = String(url === null ? target ?? '' : url.hostname).toLowerCase().replace(/^\[|\]$/g, '')
  const port = url === null ? '' : url.port || (url.protocol === 'https:' ? '443' : '80')
  for (const entry of noProxy.split(',').map(item => item.trim().toLowerCase()).filter(Boolean)) {
    if (entry === '*') return undefined
    let name = entry
    let onlyPort = ''
    if (entry.startsWith('[')) {
      const match = /^\[([^\]]+)\](?::([0-9]+))?$/.exec(entry)
      if (!match || net.isIP(match[1]) !== 6) continue
      name = match[1]
      onlyPort = match[2] ?? ''
    } else if ((entry.match(/:/g) ?? []).length === 1) {
      ;[name, onlyPort] = entry.split(':')
      if (!/^[0-9]+$/.test(onlyPort)) continue
    }
    if (onlyPort !== '' && onlyPort !== port) continue
    if (name.includes('%')) continue
    if (net.isIP(name) === 6) name = new URL(`http://[${name}]`).hostname.slice(1, -1)
    const bare = name.replace(/^\*\./, '').replace(/^\./, '')
    if (bare === '') continue
    // A suffix match on an address would let `2.3.4` exclude `1.2.3.4`, so the
    // dot-boundary rule only applies to hostnames.
    if (host === bare || (net.isIP(host) === 0 && host.endsWith(`.${bare}`))) return undefined
  }
  const https = process.env.HTTPS_PROXY ?? process.env.https_proxy ?? process.env.httpsproxy
  if (https) return new URL(String(https))
  const httpProxy = process.env.HTTP_PROXY ?? process.env.http_proxy ?? process.env.httpproxy
  if (httpProxy) return new URL(String(httpProxy))
  return undefined
}

/** True when requests will be rewritten onto the relay instead of going out direct. */
export function egressActive() {
  return activeRelay !== null
}

/**
 * Which exit the OpenCode lane would use right now, and what that exit's
 * public address is (`laneProxyEcho`) — the settings page's "测试出口" button.
 * The echo service is third-party on purpose: nothing here dials the free
 * lane's gateway, so a test never spends quota. When the effective exit is the
 * environment's or a custom address, the echo request dials through it (the
 * same `openTunnel` the relay uses); a direct exit answers without a proxy.
 */
export async function laneProxyEcho({ signal, timeoutMs = 8000, proxy: requested } = {}) {
  const target = new URL('https://api.ipify.org/?format=json')
  // A named exit wins (the settings page tests one row at a time), then the exit
  // this lane would pick for a session-less turn, then the environment, then
  // direct.
  let proxy = null
  let source = 'direct'
  if (typeof requested === 'string' && requested.trim() !== '') {
    proxy = parseExitEntry(requested)?.url ?? null
    source = 'custom'
  } else {
    const candidates = laneExitCandidates('')
    if (candidates.length > 0) { proxy = candidates[0].url; source = 'custom' }
    else {
      const fromEnv = envProxyFor(target)
      if (fromEnv !== undefined) { proxy = fromEnv; source = 'env' }
    }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  signal?.addEventListener('abort', () => controller.abort(), { once: true })
  try {
    let response
    if (proxy !== null) {
      response = await laneProxiedFetch(target.href, { headers: { accept: 'application/json' }, signal: controller.signal }, proxy)
    } else {
      response = await fetch(target, { headers: { accept: 'application/json' }, signal: controller.signal, redirect: 'error' })
    }
    if (!response.ok) {
      discardResponseBody(response)
      throw new Error(`the echo answered HTTP ${response.status}`)
    }
    const payload = await response.json()
    return { ip: String(payload.ip ?? ''), proxied: proxy !== null, source }
  } finally {
    clearTimeout(timer)
  }
}

// Empty keeps the existing transport. Never truncate a credential, log the
// submitted URL, or accept a scheme-only value that has no proxy host.
export function providerProxy(raw = '') {
  try {
    if (typeof raw !== 'string' || raw.length > 512 || /[\0\r\n]/.test(raw)) throw new Error()
    const text = raw.trim()
    if (!text) return null
    if (!/^(?:https?|socks5h?):\/\//i.test(text)) throw new Error()
    const { url } = parseExitEntry(text)
    if (!url.hostname || url.port === '0' || url.search || url.hash || (url.pathname && url.pathname !== '/')) throw new Error()
    // Match the authentication decoding in the CONNECT and SOCKS transports.
    decodeURIComponent(url.username)
    decodeURIComponent(url.password)
    return url
  } catch {
    throw new Error('Invalid provider proxy URL')
  }
}

/**
 * Fetch through one explicit proxy, reusing the lane's tunnel.
 *
 * Kept as a thin named entry so the aggregate lane does not reach into the
 * private `laneProxiedFetch`: proxy support for a channel is exactly "open one
 * tunnel to the target through the proxy, then speak HTTP over it".
 */
export function proxiedFetch(url, init, proxy) {
  return laneProxiedFetch(url, init, proxy)
}

/**
 * The proxy address safe to show in the settings page / logs / errors:
 * protocol + host + port only, never userinfo (#1162 review). The stored
 * value keeps credentials (the tunnel needs them); only the echo is masked.
 */
export function maskProxyUrl(raw) {
  try {
    const url = providerProxy(raw)
    return url ? `${url.protocol}//${url.host}` : ''
  } catch {
    return ''
  }
}

/**
 * `fetch`, through the outlet when one is running and straight out when not.
 *
 * The rewrite is deliberately boring: same method, same body, same signal, plus
 * the target and this start's key in headers, and the path replaced by the
 * origin-form the loopback relay serves. Call sites keep `redirect: 'error'` in
 * `init`, so a 3xx is a response, never a second hop that would dodge the outlet.
 */
export async function egressFetch(url, init) {
  const relay = activeRelay
  const targetUrl = new URL(url instanceof Request ? url.url : String(url))
  // Only the official OC inference lane uses Bun. Kilo/EAC/catalogs and local
  // test endpoints keep their existing fetch path. Never retry a failed turn
  // through a second transport: a prior request may already have spent tokens.
  const officialFreeLane = targetUrl.protocol === 'https:' && targetUrl.hostname === 'opencode.ai'
    && (targetUrl.port === '' || targetUrl.port === '443') && targetUrl.pathname.startsWith('/inference/')
  const transport = process.env.OUR_FREE_MODEL_FREE_TRANSPORT ?? 'auto'
  if (officialFreeLane) {
    const signal = init?.signal !== undefined ? init.signal : url instanceof Request ? url.signal : undefined
    signal?.throwIfAborted()
    // Exit priority: the lane's own pool first (issue #708's method, made
    // explicit), then the global egress outlet, then the environment's
    // HTTP(S)_PROXY, then direct. A lane pool deliberately bypasses the global
    // outlet: the point of setting one is that this lane exits elsewhere.
    const candidates = laneExitCandidates(sessionOf(init))
    const poolExits = candidates.slice(0, Math.max(1, laneMaxTries))
    // The relay, the environment and a direct dial are all one route, so they
    // never take part in the pool walk — a 429 there is not something another
    // configured exit can fix.
    const fallbackProxy = poolExits.length > 0 ? null
      : relay !== null ? new URL(`http://ofm:${relay.key}@${RELAY_HOST}:${relay.port}`)
        : envProxyFor(targetUrl) ?? null
    const isPost = (init?.method ?? (url instanceof Request ? url.method : 'GET')).toUpperCase() !== 'GET'

    /**
     * One attempt through one exit.
     *
     * `init` is passed through untouched: it carries the caller's `AbortSignal`,
     * and that signal is what makes a turn cancellable. An earlier revision of
     * this function took a per-attempt `signal` parameter that no caller ever
     * supplied, so `{ ...init, signal }` overwrote a real signal with
     * `undefined` — every lane request through an exit became uncancellable,
     * including the Bun child process, which `bunFetch` only kills when it sees
     * an abort. There is no per-attempt signal today; do not reintroduce one
     * without threading it from the caller.
     */
    const attempt = exit => {
      const proxy = exit !== null ? exit.url : fallbackProxy
      if (transport === 'node') {
        if (relay !== null && relay.dead) throw Object.assign(new Error('the configured egress relay is not running'), { laneConfig: true })
        return proxy !== null ? laneProxiedFetch(url, init, proxy) : fetch(url, init)
      }
      if (transport !== 'auto' && transport !== 'bun') throw Object.assign(new Error('OUR_FREE_MODEL_FREE_TRANSPORT must be auto, bun, or node'), { laneConfig: true })
      // The GET listing may ride Node: it is a read, not an inference turn, and a
      // machine without Bun must still be able to learn the roster. Only the POST
      // inference keeps the Bun requirement — the upstream fingerprints its
      // client there. The read still leaves through the lane's own exit.
      if (!isPost) {
        if (proxy !== null) return laneProxiedFetch(url, init, proxy)
        if (relay !== null) return relayFetch(url, init, relay)
        return fetch(url, init)
      }
      const executable = findBunExecutable()
      if (!executable) {
        // This sentence is the user's only answer until they install Bun, so it
        // carries the fix inline, bilingually, without an "upstream failed" wrap.
        const error = new Error('OpenCode 免费车道推理需要本机 Bun：请安装 Bun（https://bun.sh 或 npm i -g bun）后重试，或把 Bun 可执行文件路径写入 OUR_FREE_MODEL_BUN 环境变量。安装 Bun 后上游仍可能以 403 地区限制或 429 免费额度拒绝；这属于另一层状态。/ Install Bun or set OUR_FREE_MODEL_BUN to its executable path (OUR_FREE_MODEL_FREE_TRANSPORT=node restores the legacy transport). Installing Bun may not be sufficient: the upstream can still return a 403 region refusal or a 429 free-quota refusal.')
        error.laneConfig = true
        throw error
      }
      if (relay?.dead) throw Object.assign(new Error('the configured egress relay is not running'), { laneConfig: true })
      // With no explicit proxy, the Bun worker inherits this process's
      // HTTP_PROXY/HTTPS_PROXY/NO_PROXY — Bun honors them natively, which is
      // exactly the configuration issue #708's script used.
      const bunProxy = proxy !== null ? proxy.href : undefined
      if (url instanceof Request) {
        return (async () => {
          const request = new Request(url, init)
          const body = request.body ? new Uint8Array(await request.arrayBuffer()) : undefined
          // `request.signal` is the signal that survived construction: either
          // `init.signal` or the one the Request itself carries.
          return bunFetch(request.url, { ...init, method: request.method, headers: request.headers, body, signal: request.signal, redirect: request.redirect }, { executable, proxy: bunProxy })
        })()
      }
      return bunFetch(url, init, { executable, proxy: bunProxy })
    }

    if (poolExits.length === 0) return attempt(null)

    /**
     * Walk the pool until an exit answers something other than "this exit is
     * spent". Only two verdicts move to the next exit:
     *
     *   - `429` — the quota window is closed for THIS egress IP. The same bytes
     *     from another IP may well succeed, and the reference gateway does
     *     exactly this walk.
     *   - a `403` whose body names abusive traffic — an IP-level block, again
     *     specific to the exit.
     *
     * A transport failure moves on too: the exit is unreachable, which says
     * nothing about the request. Everything else — a 400, a shape 403, a 5xx —
     * is about the request or the upstream as a whole, so it is returned as-is
     * rather than spending every remaining exit on an answer that will not change.
     */
    let lastError
    for (let index = 0; index < poolExits.length; index++) {
      const exit = poolExits[index]
      let response
      try {
        response = await attempt(exit)
      } catch (error) {
        if (error?.laneConfig === true || signal?.aborted === true || error?.name === 'AbortError') throw error
        noteLaneExitResult(exit, undefined)
        lastError = error
        if (index + 1 < poolExits.length) continue
        throw error
      }
      if (response.status !== 429 && response.status !== 403) {
        noteLaneExitResult(exit, response.status)
        return response
      }
      const retryAfterMs = parseRetryAfterMs(response.headers.get('retry-after'))
      if (response.status === 429) {
        noteLaneExitResult(exit, 429, retryAfterMs)
        if (index + 1 >= poolExits.length) return response
        // Release the body before abandoning this attempt; an unread 429 body
        // otherwise holds the connection open.
        await response.body?.cancel().catch(() => {})
        continue
      }
      // A 403 is only exit-specific when it names the IP. Read a bounded prefix
      // and hand the whole body back, so a shape refusal reaches the caller
      // byte-identical to what the upstream sent.
      const peeked = await peekBody(response, 4096)
      if (!isAbuseRefusal(peeked.text)) {
        noteLaneExitResult(exit, 403)
        return peeked.response
      }
      noteLaneExitResult(exit, 403, undefined, peeked.text)
      if (index + 1 >= poolExits.length) return peeked.response
      await peeked.response.body?.cancel().catch(() => {})
    }
    if (lastError !== undefined) throw lastError
    // Unreachable: the loop returns or throws on every path.
    return attempt(poolExits[0])
  }
  if (relay === null) return fetch(url, init)
  return relayFetch(url, init, relay)
}

/**
 * Read at most `limit` bytes of a response body and put them back in front.
 *
 * Classifying a 403 needs its message; forwarding it needs the whole body. The
 * replayed Response carries the original status, statusText and headers, and its
 * stream yields the peeked bytes first — so a caller that was going to read the
 * body still sees exactly what the upstream sent.
 */
async function peekBody(response, limit) {
  if (response.body === null) return { text: '', response }
  const reader = response.body.getReader()
  const chunks = []
  let total = 0
  while (total < limit) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    total += value.byteLength
  }
  const head = Buffer.concat(chunks.map(chunk => Buffer.from(chunk)))
  const text = head.toString('utf8')
  const rest = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(head))
      // Pump whatever is left, then close. The reader is already positioned past
      // the peeked bytes, so this is the untouched remainder.
      void (async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read()
            if (done) break
            controller.enqueue(value)
          }
          controller.close()
        } catch (error) {
          controller.error(error)
        }
      })()
    },
    cancel(reason) {
      return reader.cancel(reason)
    },
  })
  return {
    text,
    response: new Response(rest, {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    }),
  }
}

/** Rewrite one request onto the loopback relay (`egressFetch`'s second half). */
function relayFetch(url, init, relay) {
  const request = url instanceof Request ? new Request(url, init) : null
  const target = new URL(request ? request.url : String(url))
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new Error(`the egress relay only carries http(s) targets, got "${target.protocol}"`)
  }
  const headers = new Headers(request?.headers ?? init?.headers ?? {})
  headers.set(TARGET_HEADER, target.href)
  headers.set(KEY_HEADER, relay.key)
  const outgoing = request ? {
    ...init, method: request.method, body: request.body, signal: request.signal,
    redirect: request.redirect, ...(request.body ? { duplex: 'half' } : {}),
  } : init
  return fetch(`http://${RELAY_HOST}:${relay.port}${target.pathname}${target.search}`, { ...outgoing, headers })
}

/**
 * One proxied request dialled in-process (`laneProxiedFetch`).
 *
 * The Bun worker's fetch accepts a `proxy` per request; Node's own fetch does
 * not, and the global relay is process-wide by design. When the lane's exit
 * has to differ from the process's — a custom lane address, or the
 * environment's `HTTP(S)_PROXY` on the `node` transport — this is the seam:
 * the same `openTunnel` the relay uses dials the proxy, the one-shot agent
 * hands the socket to `http.request`, and the response streams back as a
 * plain `Response`. Streaming cadence, abort semantics and `redirect: 'error'`
 * match what `postStreamed` expects of `fetch`.
 */
async function laneProxiedFetch(url, init, proxyUrl) {
  const target = new URL(url instanceof Request ? url.url : String(url))
  if (target.protocol !== 'http:' && target.protocol !== 'https:') {
    throw new Error(`the lane proxy only carries http(s) targets, got "${target.protocol}"`)
  }
  const request = url instanceof Request ? new Request(url, init) : null
  const signal = init?.signal ?? request?.signal
  signal?.throwIfAborted()
  let socket
  let outgoing
  let cleaned = false
  const tear = () => { outgoing?.destroy(); socket?.destroy() }
  const cleanup = () => {
    if (cleaned) return
    cleaned = true
    signal?.removeEventListener('abort', onAbort)
  }
  const onAbort = () => tear()
  signal?.addEventListener('abort', onAbort, { once: true })
  try {
    socket = await openTunnel(target, { kind: 'url', url: proxyUrl }, dialing => {
      socket = dialing
      if (signal?.aborted) dialing.destroy()
    })
    signal?.throwIfAborted()
    const agent = new http.Agent({ keepAlive: false })
    agent.createConnection = () => socket
    const headers = new Headers(request?.headers ?? init?.headers ?? {})
    headers.set('host', target.host)
    headers.delete('transfer-encoding')
    const headerObject = {}
    for (const [name, value] of headers.entries()) headerObject[name] = value
    outgoing = http.request({
      method: request?.method ?? init?.method ?? 'GET',
      path: `${target.pathname}${target.search}`,
      headers: headerObject,
      agent,
    })
    const upstream = await new Promise((resolve, reject) => {
      outgoing.on('response', resolve)
      outgoing.on('error', reject)
      const body = request?.body ?? init?.body ?? null
      if (body === null || body === undefined) { outgoing.end(); return }
      if (typeof body === 'string' || body instanceof Uint8Array) { outgoing.end(body); return }
      // Node streams the request body through the same tunnel; flow control
      // belongs to the two pipes. A pipeline error destroys both sides.
      pipeline(body, outgoing, () => {})
    })
    const responseHeaders = new Headers()
    for (const [name, value] of Object.entries(upstream.headers)) {
      if (HOP_BY_HOP.has(name)) continue
      for (const entry of Array.isArray(value) ? value : [value]) responseHeaders.append(name, String(entry))
    }
    // The one-shot tunnel lives exactly as long as the response: finished,
    // destroyed or cancelled by the consumer, the socket goes with it.
    upstream.on('close', () => { socket.destroy(); cleanup() })
    upstream.on('error', cleanup)
    const webBody = Readable.toWeb(upstream, { strategy: { highWaterMark: 64 * 1024 } })
    return new Response(webBody, { status: upstream.statusCode ?? 502, statusText: upstream.statusMessage, headers: responseHeaders })
  } catch (error) {
    tear()
    cleanup()
    if (signal?.aborted === true || error?.name === 'AbortError') {
      throw signal?.reason ?? new DOMException('The operation was aborted.', 'AbortError')
    }
    throw error
  }
}

/**
 * Start the relay for the current settings; throws with a message the settings
 * page can show when the configuration cannot run.
 *
 * Mirrors `startForwardServer`'s contract: the caller (`syncEgress`) owns the
 * idempotence — close the old one first — and this function only builds the
 * new one or fails.
 */
export async function startEgressRelay({ config, dataDir, log = () => {}, onDead, scope = 'global' }) {
  const cfg = { mode: 'subscription', url: '', mihomoPath: '', ...config() }
  const mode = cfg.mode === 'client' ? 'client' : 'subscription'
  const url = String(cfg.url ?? '').trim()
  if (url === '') throw new Error('the egress outlet is enabled but empty — paste a proxy address or a subscription link')
  // Minted per start, not per process: a key that leaked from a previous relay
  // must not open this one. Lives in the handle only, and is never written down.
  const key = randomBytes(16).toString('hex')
  let child = null
  let managed = null
  let outlet
  if (mode === 'client') {
    const parsed = new URL(url)
    if (!CLIENT_SCHEMES.has(parsed.protocol)) {
      throw new Error(`unsupported proxy scheme "${parsed.protocol}" — use http, https, socks5 or socks5h`)
    }
    outlet = { kind: 'url', url: parsed }
  } else {
    const subscriptionIntervalSeconds = normalizeSubscriptionInterval(cfg.subscriptionIntervalSeconds)
    const binary = findMihomoBinary(cfg.mihomoPath)
    const dir = path.join(dataDir, 'egress')
    fs.mkdirSync(dir, { recursive: true })
    const mixedPort = await freePort()
    const apiPort = await freePort()
    const secret = randomBytes(16).toString('hex')
    // The mixed port is passworded for the same reason the relay is keyed: an
    // outlet any local process can borrow is an outlet that will be borrowed.
    // Only this module's dialer ever learns this credential — it rides in the
    // outlet URL below, never in the rendered config the user can read.
    const outletAuth = `ofm:${randomBytes(12).toString('hex')}`
    const configPath = path.join(dir, 'mihomo.yaml')
    fs.writeFileSync(configPath, renderMihomoConfig({
      subscription: url,
      subscriptionIntervalSeconds,
      mixedPort,
      apiPort,
      secret,
      auth: outletAuth,
      logFile: path.join(dir, 'mihomo.log'),
    }), { mode: 0o600 })
    restrictPermissions(configPath)
    child = spawn(binary, ['-d', dir, '-f', configPath], { windowsHide: true, stdio: 'ignore' })
    let spawnError = null
    let exited = null
    child.on('error', error => { spawnError = error })
    child.on('exit', (code, signal) => { if (exited === null && spawnError === null) exited = `mihomo exited (${signal ?? code})` })
    // The provider URL is fetched by mihomo itself on startup, so readiness is
    // "the mixed port answers", not "the subscription parsed" — a bad link
    // still opens the port and then reports zero nodes through the API, which
    // the first health-check surfaces as a dead group rather than a hang here.
    try {
      await waitForPort(RELAY_HOST, mixedPort, READY_TIMEOUT_MS, () => {
        if (spawnError !== null) throw new Error(`mihomo could not start (${spawnError.message})`)
        if (exited !== null) throw new Error(`${exited} — see ${path.join(dir, 'mihomo.log')}`)
      })
    } catch (error) {
      // Nothing owns this child yet — the handle that would kill it is not built
      // until the listener is up — so a start that fails here has to reap it
      // itself, or a wedged mihomo outlives the attempt holding the mixed port.
      await killChild(child)
      throw error
    }
    log(`managed mihomo on ${RELAY_HOST}:${mixedPort} (controller ${RELAY_HOST}:${apiPort})`)
    outlet = { kind: 'url', url: new URL(`http://${outletAuth}@${RELAY_HOST}:${mixedPort}`) }
    managed = { mixedPort, apiPort, secret, dir }
  }

  const sockets = new Set()
  const server = http.createServer(relayRequest)
  server.on('connect', relayConnect)
  server.on('connection', socket => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, RELAY_HOST, () => { server.removeListener('error', reject); resolve() })
    })
  } catch (error) {
    // The listener is what turns `child` into an owned handle; without it the
    // started mihomo would outlive the failed start holding its ports.
    await killChild(child)
    throw error
  }
  const port = server.address().port
  const lifetime = new AbortController()
  const handle = {
    port,
    key,
    mode,
    url,
    outlet: { ...outlet, signal: lifetime.signal },
    managed,
    child,
    log,
    /** Set when the managed child dies after startup; the settings page shows it. */
    dead: '',
    close: async () => {
      if (scope === 'eac') { if (eacRelay === handle) eacRelay = null }
      else if (activeRelay === handle) activeRelay = null
      lifetime.abort()
      for (const socket of sockets) socket.destroy()
      await new Promise(resolve => server.close(resolve))
      await killChild(child)
    },
  }
  if (child !== null) {
    child.on('exit', () => {
      handle.dead = 'the managed mihomo process exited'
      lifetime.abort()
      log(`${handle.dead}; a restart has been scheduled`)
      // A dead managed mihomo otherwise stays dead until the user touches the
      // settings page: every upstream request would hard-fail through the
      // relay's closed dial port. The owner decides the retry policy (backoff,
      // give-up) — this only reports the death once, on the way down.
      try { onDead?.() } catch { /* a diagnostics callback cannot resurrect or worsen the relay */ }
    })
    if (exited !== null || child.exitCode !== null) {
      queueMicrotask(() => {
        handle.dead = 'the managed mihomo process exited'
        lifetime.abort()
        try { onDead?.() } catch { /* a diagnostics callback cannot resurrect or worsen the relay */ }
      })
    }
  }
  if (scope === 'eac') eacRelay = handle
  else activeRelay = handle
  return handle
}

/**
 * One proxied request: open the tunnel, hand the socket to a one-shot agent,
 * pipe both directions.
 *
 * The dial is awaited before the outgoing request is built because the
 * agent's `createConnection` override is synchronous — the same seam the LAN
 * relay uses to stamp a PROXY v1 line, proven against this http stack. Both
 * bodies and the SSE response stream through as bytes; nothing is buffered
 * beyond Node's own flow control, so a streaming turn keeps its chunk cadence.
 */
function relayRequest(req, res) {
  const key = String(req.headers[KEY_HEADER] ?? '')
  delete req.headers[KEY_HEADER]
  if (!sameSecret(key, activeRelay?.key ?? '')) {
    // Not the plugin: a neighbouring local process, a page that guessed the
    // port, a fetch left over from a previous generation. Refused before any
    // dial happens, and the caller learns nothing about the outlet.
    activeRelay?.log?.('relay: refused a caller without this start’s key')
    sendLocal(res, 403, 'the egress relay answers its own plugin only')
    return
  }
  const targetHeader = req.headers[TARGET_HEADER]
  delete req.headers[TARGET_HEADER]
  let upstream
  try {
    upstream = new URL(String(targetHeader ?? ''))
  } catch {
    sendLocal(res, 400, `the egress relay needs a full ${TARGET_HEADER} target URL`)
    return
  }
  if (upstream.protocol !== 'http:' && upstream.protocol !== 'https:') {
    sendLocal(res, 400, `the egress relay carries http(s) targets only, got "${upstream.protocol}"`)
    return
  }
  const outlet = egressOutlet()
  // Host only, never the href: query strings routinely carry credentials
  // (Gemini's ?key=… being the canonical case), and this line runs per request.
  activeRelay?.log?.(`relay: ${req.method} → ${upstream.protocol}//${upstream.host} (outlet ${outlet === null ? 'none' : 'ok'})`)
  if (outlet === null) {
    sendLocal(res, 502, 'the egress relay is not running')
    return
  }
  void (async () => {
    const socket = await openTunnel(upstream, outlet)
    const agent = new http.Agent({ keepAlive: false })
    agent.createConnection = () => socket
    const headers = { ...req.headers, host: upstream.host }
    delete headers['transfer-encoding']
    const outgoing = http.request({
      method: req.method,
      path: `${upstream.pathname}${upstream.search}`,
      headers,
      agent,
    })
    outgoing.on('response', upstreamRes => {
      const responseHeaders = {}
      for (const [name, value] of Object.entries(upstreamRes.headers)) {
        if (!HOP_BY_HOP.has(name)) responseHeaders[name] = value
      }
      res.writeHead(upstreamRes.statusCode ?? 502, responseHeaders)
      activeRelay?.log?.(`relay: response ${upstreamRes.statusCode} for ${upstream.host} started`)
      upstreamRes.on('error', error => {
        activeRelay?.log?.(`egress relay: upstream body for ${upstream.host} failed: ${error?.message ?? error}`)
        res.destroy()
      })
      upstreamRes.pipe(res)
    })
    outgoing.on('error', error => {
      activeRelay?.log?.(`egress relay: tunnel to ${upstream.host} failed: ${error?.message ?? error}`)
      failOnce(res, error)
    })
    // A client abort (the harness aborts a dead turn) must tear the upstream
    // side down too, or the socket idles until the outlet times it out. On a
    // completed response only the one-shot tunnel socket goes: destroying the
    // client connection while its body is still in flight reads as a reset to
    // fetch(). The per-request tunnel is never reused (keepAlive: false).
    res.on('close', () => {
      outgoing.destroy()
      socket.destroy()
      if (!res.writableFinished) {
        activeRelay?.log?.(`relay: response for ${upstream.host} closed before finish (writableEnded=${res.writableEnded})`)
        try { res.destroy() } catch { /* already gone */ }
      }
    })
    req.on('error', () => { outgoing.destroy() })
    req.pipe(outgoing)
  })().catch(error => {
    activeRelay?.log?.(`egress relay: ${upstream.host} failed: ${error?.message ?? error}`)
    failOnce(res, error)
  })
}

/**
 * Authenticated TLS passthrough for the Bun worker. The existing HTTP relay
 * terminates TLS in Node; CONNECT instead preserves Bun's upstream handshake
 * while retaining the configured HTTP/HTTPS/SOCKS/managed-mihomo outlet.
 * This intentionally accepts the OC host only, not an arbitrary proxy target.
 */
function relayConnect(req, client, head) {
  const relay = activeRelay
  const authorization = String(req.headers['proxy-authorization'] ?? '')
  let credential = ''
  if (/^Basic /i.test(authorization)) credential = Buffer.from(authorization.slice(6), 'base64').toString('utf8')
  if (!relay || relay.dead || !sameSecret(credential, `ofm:${relay.key}`)) {
    client.end('HTTP/1.1 407 Proxy Authentication Required\r\nConnection: close\r\nProxy-Authenticate: Basic realm="ofm"\r\n\r\n')
    return
  }
  if (String(req.url).toLowerCase() !== 'opencode.ai:443') {
    client.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n')
    return
  }
  // http: here is deliberate: openTunnel must return raw TCP, not Node TLS.
  let upstream
  const close = () => { client.destroy(); upstream?.destroy() }
  client.on('error', close)
  client.on('close', () => upstream?.destroy())
  // CONNECT sockets can remain half-open after the worker sends FIN. Before
  // piping begins there is no stream handler to finish that half-close.
  client.once('end', close)
  // Own the socket from the initial dial, not just after CONNECT/SOCKS/TLS
  // succeeds: cancellation and relay.close() can happen during any stage.
  void openTunnel(new URL('http://opencode.ai:443'), relay.outlet, socket => {
    upstream = socket
    if (client.destroyed) socket.destroy()
  }).then(socket => {
    client.off('end', close)
    upstream = socket
    if (client.destroyed) { socket.destroy(); return }
    socket.on('error', close)
    socket.on('close', () => client.destroy())
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head.length > 0) socket.write(head)
    client.pipe(socket).pipe(client)
  }).catch(() => {
    if (!client.destroyed) client.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n')
  })
}

/**
 * The running relay's dial descriptor, or null when no relay is running.
 * Calls that dial it directly use its signal to stop when this relay closes.
 */
export function egressOutlet() {
  return activeRelay && !activeRelay.dead && !activeRelay.outlet?.signal?.aborted ? activeRelay.outlet : null
}

/** EAC's scoped outlet when one was started for EAC, otherwise the global lane outlet. */
export function eacEgressOutlet() {
  return eacRelay && !eacRelay.dead && !eacRelay.outlet?.signal?.aborted
    ? eacRelay.outlet
    : egressOutlet()
}

/** The relay is loopback-only: a non-2xx here is a local misconfiguration, answered as JSON like every other local refusal. */
function sendLocal(res, status, message) {
  if (res.headersSent) { activeRelay?.log?.(`relay: sendLocal(${status}) after headers, destroying`); res.destroy(); return }
  const body = JSON.stringify({ error: message })
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

/** Last-word failure: 502 before headers, a dead socket after. */
function failOnce(res, error) {
  if (res.headersSent) { res.destroy(); return }
  sendLocal(res, 502, `egress tunnel failed: ${error?.message ?? error}`)
}

/**
 * Connect to `upstream` through `outlet` and return a socket ready for plain
 * http framing — already TLS-wrapped when the target is https.
 *
 * `tlsOptions.ca` applies to the **target** handshake only. The proxy's own
 * https handshake in `httpConnect` stays on Node's default trust store: a
 * caller pinning a private gateway root must not also pin the proxy's public
 * certificate chain.
 */
export async function openTunnel(upstream, outlet, onSocket, { ca } = {}) {
  const isTls = upstream.protocol === 'https:'
  const host = upstream.hostname
  const port = Number(upstream.port) || (isTls ? 443 : 80)
  let socket
  if (outlet.kind === 'url') {
    const proxy = outlet.url
    if (proxy.protocol === 'http:' || proxy.protocol === 'https:') socket = await httpConnect(proxy, host, port, onSocket)
    else if (proxy.protocol === 'socks5:' || proxy.protocol === 'socks5h:') socket = await socks5Connect(proxy, host, port, proxy.protocol === 'socks5h:', onSocket)
    else throw new Error(`unsupported proxy scheme "${proxy.protocol}"`)
  } else {
    socket = await netConnect(host, port, onSocket)
  }
  if (!isTls) return socket
  try {
    return await withTimeout(new Promise((resolve, reject) => {
      const secured = tls.connect({
        socket,
        // `servername` is SNI, which an IP literal must not send. It is also the
        // default identity Node verifies; for an IP target the `host` option
        // supplies that identity so the certificate's IP SAN is checked. Without
        // one of the two, Node compares against an empty DNS name and every
        // IP-only certificate fails.
        ...(net.isIP(host) === 0 ? { servername: host } : { host }),
        ALPNProtocols: ['http/1.1'],
        ...(ca === undefined ? {} : { ca }),
      })
      secured.once('secureConnect', () => resolve(secured))
      secured.once('error', error => { secured.destroy(); reject(error) })
      onSocket?.(secured)
    }), DIAL_TIMEOUT_MS, 'target TLS handshake', socket)
  } catch (error) {
    const code = typeof error?.code === 'string' ? error.code : ''
    if (error && typeof error === 'object' && /^(?:CERT_|ERR_TLS_CERT_|DEPTH_ZERO_SELF_SIGNED_CERT|SELF_SIGNED_CERT_IN_CHAIN|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT)/.test(code)) {
      error.egressPhase = 'target-tls'
    }
    throw error
  }
}

/** Plain TCP with the dial budget applied. */
function netConnect(host, port, onSocket) {
  const socket = net.connect({ host, port })
  return withTimeout(new Promise((resolve, reject) => {
    socket.once('connect', () => resolve(socket))
    socket.once('error', reject)
    onSocket?.(socket)
  }), DIAL_TIMEOUT_MS, 'tcp connect', socket)
}

/**
 * HTTP CONNECT through an http(s) proxy — including the local mixed port a
 * managed mihomo opens, which speaks CONNECT like any other proxy.
 */
async function httpConnect(proxy, targetHost, targetPort, onSocket) {
  let socket = await netConnect(proxy.hostname, Number(proxy.port) || (proxy.protocol === 'https:' ? 443 : 80), onSocket)
  try {
    if (proxy.protocol === 'https:') {
      socket = await withTimeout(new Promise((resolve, reject) => {
        const secured = tls.connect({
          socket,
          // Same identity rule as the target handshake: SNI only for names,
          // `host` only for an IP proxy so its IP SAN is still verified.
          ...(net.isIP(proxy.hostname) === 0 ? { servername: proxy.hostname } : { host: proxy.hostname }),
        })
        secured.once('secureConnect', () => resolve(secured))
        secured.once('error', error => { secured.destroy(); reject(error) })
        onSocket?.(secured)
      }), DIAL_TIMEOUT_MS, 'proxy TLS handshake', socket)
    }
    const auth = proxy.username === '' ? '' : `Proxy-Authorization: Basic ${Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString('base64')}\r\n`
    socket.write(`CONNECT ${targetHost}:${targetPort} HTTP/1.1\r\nHost: ${targetHost}:${targetPort}\r\n${auth}\r\n`)
    const { rest } = await readUntil(socket, DIAL_TIMEOUT_MS, 'CONNECT response', buffer => {
      const end = buffer.indexOf('\r\n\r\n')
      if (end === -1) return null
      const head = buffer.subarray(0, end).toString('latin1')
      const match = /^HTTP\/1\.[01] (\d{3})/.exec(head)
      if (match === null) throw new Error(`the proxy answered "${head.split('\r\n')[0] ?? ''}" to CONNECT`)
      if (Number(match[1]) < 200 || Number(match[1]) >= 300) throw Object.assign(new Error(`the proxy refused CONNECT with ${match[1]}`), {
        ...['401', '407'].includes(match[1]) ? { code: 'PROXY_AUTH_REQUIRED' } : {},
      })
      return end + 4
    })
    if (rest.length > 0) socket.unshift(rest)
    return socket
  } catch (error) {
    socket.destroy()
    throw error
  }
}

/**
 * SOCKS5 CONNECT (RFC 1928, optional RFC 1929 credentials).
 *
 * `socks5h` sends the hostname and lets the proxy resolve it — the airport
 * exit must see the name, not this machine's DNS answer. Plain `socks5`
 * resolves locally first, per the scheme's definition.
 */
async function socks5Connect(proxy, targetHost, targetPort, resolveAtProxy, onSocket) {
  const socket = await netConnect(proxy.hostname, Number(proxy.port) || 1080, onSocket)
  try {
    const withAuth = proxy.username !== ''
    socket.write(Buffer.from(withAuth ? [0x05, 0x02, 0x00, 0x02] : [0x05, 0x01, 0x00]))
    // Each stage consumes exactly the bytes of its message (parsed from
    // `head`) and pushes any bytes past the mark back — a coalesced TCP read
    // must not swallow the next stage.
    const greeting = await readUntil(socket, DIAL_TIMEOUT_MS, 'socks5 greeting', buffer => (buffer.length >= 2 ? 2 : null))
    if (greeting.rest.length > 0) socket.unshift(greeting.rest)
    if (greeting.head[0] !== 0x05) throw new Error(`the socks5 proxy answered version ${greeting.head[0] ?? 'nothing'}`)
    const selected = greeting.head[1]
    if (selected === 0x02) {
      if (!withAuth) throw Object.assign(new Error('the socks5 proxy demands credentials this outlet does not have'), { code: 'PROXY_AUTH_REQUIRED' })
      const user = Buffer.from(decodeURIComponent(proxy.username), 'utf8')
      const pass = Buffer.from(decodeURIComponent(proxy.password), 'utf8')
      socket.write(Buffer.concat([Buffer.from([0x01, user.length]), user, Buffer.from([pass.length]), pass]))
      const auth = await readUntil(socket, DIAL_TIMEOUT_MS, 'socks5 auth', buffer => (buffer.length >= 2 ? 2 : null))
      if (auth.rest.length > 0) socket.unshift(auth.rest)
      if (auth.head[0] !== 0x01 || auth.head[1] !== 0x00) throw Object.assign(new Error('the socks5 proxy rejected the credentials'), { code: 'PROXY_AUTH_REQUIRED' })
    } else if (selected !== 0x00) {
      throw new Error(`the socks5 proxy selected method ${selected}, expected 0 (none) or 2 (user/pass)`)
    }
    let address
    if (resolveAtProxy) {
      // RFC 1928: atyp 3 is [1-byte length][domain], unlike the raw IP forms.
      address = { type: 0x03, bytes: Buffer.concat([Buffer.from([Buffer.byteLength(targetHost)]), Buffer.from(targetHost, 'utf8')]) }
    } else {
      address = encodeAddress(await lookup(targetHost))
    }
    const request = Buffer.concat([
      Buffer.from([0x05, 0x01, 0x00, address.type]),
      address.bytes,
      Buffer.from([(targetPort >> 8) & 0xff, targetPort & 0xff]),
    ])
    socket.write(request)
    const reply = await readUntil(socket, DIAL_TIMEOUT_MS, 'socks5 connect reply', buffer => {
      if (buffer.length < 4) return null
      if (buffer[0] !== 0x05) throw new Error(`the socks5 reply started with ${buffer[0]}`)
      if (buffer[1] !== 0x00) throw new Error(`the socks5 proxy refused the connection (code ${buffer[1]})`)
      const atyp = buffer[3]
      if (atyp === 0x01) return buffer.length >= 10 ? 10 : null
      if (atyp === 0x04) return buffer.length >= 22 ? 22 : null
      if (atyp === 0x03) {
        if (buffer.length < 5) return null
        const full = 4 + 1 + buffer[4] + 2
        return buffer.length >= full ? full : null
      }
      throw new Error(`the socks5 reply used unknown address type ${atyp}`)
    })
    if (reply.rest.length > 0) socket.unshift(reply.rest)
    return socket
  } catch (error) {
    socket.destroy()
    throw error
  }
}

/** DNS answer → SOCKS5 address block (type byte + encoded bytes). */
function encodeAddress(resolved) {
  if (resolved.family !== 6) {
    return { type: 0x01, bytes: Buffer.from(resolved.address.split('.').map(part => Number(part) & 0xff)) }
  }
  // Expand the `::` run before splitting: a compressed literal has empty
  // groups in the middle that must be counted, not parsed.
  const [head, tail, ...extra] = resolved.address.split('::')
  if (extra.length > 0) throw new Error(`unexpected IPv6 literal "${resolved.address}"`)
  const headGroups = head === '' ? [] : head.split(':')
  const tailGroups = tail === undefined || tail === '' ? [] : tail.split(':')
  const groups = tail === undefined
    ? headGroups
    : [...headGroups, ...Array(Math.max(0, 8 - headGroups.length - tailGroups.length)).fill('0'), ...tailGroups]
  const bytes = Buffer.alloc(16)
  groups.forEach((group, index) => {
    const value = Number.parseInt(group, 16)
    bytes[index * 2] = (value >> 8) & 0xff
    bytes[index * 2 + 1] = value & 0xff
  })
  return { type: 0x04, bytes }
}

/**
 * Accumulate socket bytes until `matcher` is happy; resolve with the bytes
 * past the mark so the caller can push them back with `unshift`.
 */
function readUntil(socket, timeoutMs, what, matcher) {
  if (socket.destroyed) return Promise.reject(new Error(`the proxy closed during the ${what}`))
  return withTimeout(new Promise((resolve, reject) => {
    const chunks = []
    let size = 0
    const onData = chunk => {
      chunks.push(chunk)
      size += chunk.length
      const buffer = Buffer.concat(chunks, size)
      let mark
      try {
        mark = matcher(buffer)
      } catch (error) {
        cleanup()
        reject(error)
        return
      }
      if (mark === null) {
        if (size > 16 * 1024) {
          cleanup()
          reject(new Error(`the proxy sent more than 16KB without finishing the ${what}`))
        }
        return
      }
      cleanup()
      resolve({ head: buffer.subarray(0, mark), rest: buffer.subarray(mark) })
    }
    const onError = error => { cleanup(); reject(error) }
    const onClose = () => { cleanup(); reject(new Error(`the proxy closed during the ${what}`)) }
    const cleanup = () => {
      socket.off('data', onData)
      socket.off('error', onError)
      socket.off('close', onClose)
    }
    socket.on('data', onData)
    socket.on('error', onError)
    socket.on('close', onClose)
    // The socket was paused until now (connect-stage listeners only), so the
    // first byte arrives after this switch and nothing is lost in between.
    socket.resume()
  }), timeoutMs, what, socket)
}

/** Reject after `ms`, tearing the socket down so nothing leaks half-open. */
function withTimeout(promise, ms, what, socket) {
  let timer
  let onClose
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      onClose = () => reject(new Error(`the socket closed during the ${what}`))
      if (socket?.destroyed) onClose()
      else socket?.once('close', onClose)
    }),
    new Promise((_, reject) => {
      timer = setTimeout(() => {
        socket?.destroy?.()
        reject(new Error(`timed out after ${ms}ms: ${what}`))
      }, ms)
      timer.unref?.()
    }),
  ]).finally(() => {
    clearTimeout(timer)
    socket?.off('close', onClose)
  })
}

/** A free loopback port. Small bind/close race is acceptable — a collision surfaces as a clean startup error, not a corrupt state. */
async function freePort() {
  const server = net.createServer()
  await new Promise(resolve => server.listen(0, RELAY_HOST, resolve))
  const { port } = server.address()
  await new Promise(resolve => server.close(resolve))
  return port
}

/** Poll a TCP port until it answers or the budget runs out; `check` rethrows why early. */
async function waitForPort(host, port, timeoutMs, check) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    check?.()
    const open = await new Promise(resolve => {
      const socket = net.connect({ host, port })
      const settle = ok => {
        socket.removeAllListeners()
        socket.destroy()
        resolve(ok)
      }
      socket.once('connect', () => settle(true))
      socket.once('error', () => settle(false))
    })
    if (open) return
    if (Date.now() > deadline) throw new Error(`the port ${host}:${port} never opened within ${timeoutMs}ms`)
    await new Promise(resolve => { const t = setTimeout(resolve, 250); t.unref?.() })
  }
}

/**
 * Stop a spawned outlet child: ask nicely, then insist. Shared by `close()` and
 * by a failed start — a mihomo that never opened its port still holds it, and
 * once the attempt has given up nothing else can reach that child.
 */
async function killChild(proc) {
  if (proc === null || proc.exitCode !== null || proc.signalCode !== null) return
  proc.removeAllListeners('exit')
  try { proc.kill() } catch { /* already gone */ }
  await new Promise(resolve => {
    const timer = setTimeout(resolve, 3_000)
    proc.once('exit', () => { clearTimeout(timer); resolve() })
  })
  if (proc.exitCode === null && proc.signalCode === null) {
    try { proc.kill('SIGKILL') } catch { /* already gone */ }
  }
}

/** Constant-time relay-key comparison; the length check keeps `timingSafeEqual` from throwing. */
function sameSecret(given, expected) {
  const a = Buffer.from(String(given ?? ''))
  const b = Buffer.from(String(expected ?? ''))
  return a.length >= 16 && a.length === b.length && timingSafeEqual(a, b)
}

/**
 * The mihomo configuration this plugin runs: subscription as a proxy-provider,
 * a url-test group that re-measures on an interval, and MATCH routed through
 * it — so every connection the plugin makes leaves via the freshest
 * lowest-latency node without the plugin choosing one itself.
 *
 * `expected-status: 204` sits on the provider's health-check: the target is
 * gstatic's `generate_204`, so a 429 (or any error page) marks the node dead
 * and url-test excludes it. That is the 429-penalty half of the health score,
 * delegated to the component that already measures every node anyway.
 *
 * `auth` (when the caller supplies one) password-protects the mixed port, the
 * same way the relay key protects the loopback port in front of it: a listener
 * every local process can borrow is a listener that will be borrowed.
 */
/** Subscription refresh cadence in seconds; health-check cadence stays separate. */
export function normalizeSubscriptionInterval(value = 86400) {
  if (!Number.isInteger(value) || value < 60 || value > 604800) {
    throw new RangeError('subscription refresh interval must be an integer from 60 to 604800 seconds')
  }
  return value
}

export function renderMihomoConfig({ subscription, subscriptionIntervalSeconds, mixedPort, apiPort, secret, auth, logFile }) {
  const interval = normalizeSubscriptionInterval(subscriptionIntervalSeconds)
  return [
    '# Managed by dsh-our-free-model. Edits are overwritten on the next sync.',
    `mixed-port: ${mixedPort}`,
    // The outlet serves this plugin alone: a private loopback listener with no
    // LAN exposure, no system proxy and no TUN — only `egressFetch` reroutes.
    'bind-address: 127.0.0.1',
    'allow-lan: false',
    ...(auth === undefined ? [] : [
      'authentication:',
      `  - ${JSON.stringify(auth)}`,
    ]),
    'mode: rule',
    'log-level: warning',
    ...(logFile === undefined ? [] : [`log-file: ${JSON.stringify(logFile)}`]),
    `external-controller: ${RELAY_HOST}:${apiPort}`,
    `secret: ${JSON.stringify(secret)}`,
    'dns:',
    '  enable: false',
    'proxy-providers:',
    '  egress:',
    '    type: http',
    `    url: ${JSON.stringify(subscription)}`,
    `    interval: ${interval}`,
    '    path: ./egress-provider.yaml',
    '    health-check:',
    '      enable: true',
    '      url: "http://www.gstatic.com/generate_204"',
    '      interval: 300',
    '      timeout: 5000',
    '      expected-status: 204',
    'proxy-groups:',
    '  - name: ofm-outlet',
    '    type: url-test',
    '    use:',
    '      - egress',
    '    url: "http://www.gstatic.com/generate_204"',
    '    interval: 300',
    '    tolerance: 50',
    'rules:',
    '  - MATCH,ofm-outlet',
    '',
  ].join('\n')
}

/**
 * Locate a mihomo-family binary: the explicit setting first, then PATH, then
 * the install directories of the clients that are actually common (Clash
 * Verge ships `verge-mihomo.exe` beside its GUI). No downloads here — a missing
 * binary is an error the settings page can explain, not a silent fetch.
 */
export function findMihomoBinary(explicit) {
  const given = String(explicit ?? '').trim()
  if (given !== '') {
    const stat = statOrNull(given)
    if (stat === null) throw new Error(`the mihomo path "${given}" does not exist`)
    const found = stat.isDirectory()
      ? scanMihomo([given, path.join(given, 'bin'), path.join(given, 'resources')], mihomoNames())
      : scanMihomo([path.dirname(given)], [path.basename(given)])
    if (found === null) throw new Error(`the mihomo path "${given}" holds no mihomo binary`)
    if (!found.executable) throw notExecutable(found.path)
    return found.path
  }
  const found = scanMihomo(mihomoSearchRoots(), mihomoNames())
  if (found === null) {
    throw new Error('no mihomo binary found - set its path in the egress settings (Clash Verge installs one, or get it from MetaCubeX/mihomo)')
  }
  if (!found.executable) throw notExecutable(found.path)
  return found.path
}

function mihomoNames() {
  return process.platform === 'win32'
    ? ['mihomo.exe', 'verge-mihomo.exe', 'verge-mihomo-alpha.exe', 'clash-meta.exe', 'clash.exe']
    : ['mihomo', 'clash-meta', 'clash']
}

function mihomoSearchRoots() {
  const roots = []
  for (const entry of (process.env.PATH ?? '').split(path.delimiter)) {
    if (entry.trim() !== '') roots.push(entry)
  }
  let home = ''
  try { home = os.homedir() } catch { /* no home in this environment */ }
  if (typeof home !== 'string' || !path.isAbsolute(home)) home = ''
  if (process.platform === 'win32') {
    const local = process.env.LOCALAPPDATA || (home === '' ? '' : path.join(home, 'AppData', 'Local'))
    const installs = [process.env.ProgramFiles, process.env['ProgramFiles(x86)']]
    if (local !== '' && path.isAbsolute(local)) installs.push(path.join(local, 'Programs'))
    for (const root of installs) {
      if (typeof root !== 'string' || !path.isAbsolute(root)) continue
      roots.push(path.join(root, 'Clash Verge'), path.join(root, 'clash-verge'), path.join(root, 'mihomo'))
    }
    return roots
  }
  // Missing home/prefix values must not turn fallback roots into cwd searches.
  if (home !== '') roots.push(path.join(home, '.local', 'bin'), path.join(home, 'bin'))
  const prefix = String(process.env.PREFIX ?? '').trim()
  if (prefix !== '' && path.isAbsolute(prefix)) roots.push(path.join(prefix, 'bin'))
  roots.push('/usr/local/bin', '/usr/bin', '/opt/homebrew/bin')
  return roots
}

/** Keep searching past a non-executable hit, but retain its actionable error. */
function scanMihomo(dirs, names) {
  let blocked = null
  for (const dir of dirs) {
    for (const name of names) {
      const candidate = path.join(dir, name)
      if (statOrNull(candidate)?.isFile() !== true) continue
      try {
        if (process.platform !== 'win32') fs.accessSync(candidate, fs.constants.X_OK)
        return { path: candidate, executable: true }
      } catch {
        blocked ??= candidate
      }
    }
  }
  return blocked === null ? null : { path: blocked, executable: false }
}

function statOrNull(target) {
  try { return fs.statSync(target) } catch { return null }
}

function notExecutable(target) {
  return new Error(`the mihomo at "${target}" is not executable - run: chmod +x "${target}"`)
}

/** Hostname of a URL, for display: the path of a subscription link is its credential. */
export function outletLabel(url) {
  try {
    const parsed = new URL(String(url))
    return `${parsed.protocol}//${parsed.host}`
  } catch {
    return ''
  }
}

/**
 * What the outlet is carrying traffic on right now, straight from mihomo's own
 * controller: the node its url-test picked and the delay that won it the rank.
 *
 * Returns `null` for a `client` outlet (there is no controller to ask) or while
 * url-test has not settled on a node yet. A controller that cannot answer at all
 * throws: the caller keeps its last reading rather than reporting a bare outlet.
 */
export async function readOutletSelection(relay, { timeoutMs = 4000 } = {}) {
  const managed = relay?.managed
  if (managed === null || managed === undefined) return null
  const group = await controllerJson(managed, '/proxies/ofm-outlet', timeoutMs)
  const node = typeof group?.now === 'string' ? group.now : ''
  if (node === '') return null
  // The winner's own reading is the number url-test ranked on. Nodes that came
  // from the provider are not addressable as `/proxies/<name>` (mihomo answers
  // 404 for those), so the delay is read out of the provider's own table; the
  // group's history is the last fallback, and in some builds it stays empty.
  const provider = await controllerJson(managed, '/providers/proxies/egress', timeoutMs).catch(() => null)
  const ranked = Array.isArray(provider?.proxies) ? provider.proxies.find(item => item?.name === node) : undefined
  return { node, delayMs: lastDelay(ranked) ?? lastDelay(group) ?? 0 }
}

function lastDelay(proxy) {
  const history = proxy?.history
  if (!Array.isArray(history) || history.length === 0) return undefined
  const delay = history[history.length - 1]?.delay
  return typeof delay === 'number' && delay > 0 ? delay : undefined
}

function controllerJson(managed, path, timeoutMs) {
  return new Promise((resolve, reject) => {
    const request = http.request(
      {
        host: RELAY_HOST,
        port: managed.apiPort,
        path,
        headers: { authorization: `Bearer ${managed.secret}` },
        timeout: timeoutMs,
      },
      response => {
        let body = ''
        response.setEncoding('utf8')
        response.on('data', chunk => { body += chunk })
        response.on('end', () => {
          if (response.statusCode !== 200) {
            reject(new Error(`mihomo controller ${path} answered ${response.statusCode}`))
            return
          }
          try {
            resolve(JSON.parse(body))
          } catch {
            reject(new Error(`mihomo controller ${path} sent unparsable JSON`))
          }
        })
      },
    )
    request.on('timeout', () => request.destroy(new Error(`mihomo controller ${path} timed out`)))
    request.on('error', reject)
    request.end()
  })
}
