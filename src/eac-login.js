/** Host-only login delivery. Tokens never appear in the browser response. */
import { discardResponseBody } from './response-body.js'
import crypto from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

const LINK = /^[A-Za-z0-9_-]{16,64}$/
const BOUND_LINK = /^s256_[A-Za-z0-9_-]{32}$/
const BINDING_HEADER = 'x-ofm-login-binding'
const BINDING_SCHEME = 's256'

export function createEacLoginLink() {
  return 's256_' + crypto.randomBytes(24).toString('base64url')
}

// Keep the local session ID compatible with existing browser storage. On the
// wire the dot puts bound links outside the old worker's accepted alphabet.
const gatewayLink = link => BOUND_LINK.test(link) ? 's256.' + link.slice(5) : link

/** Worker API bases end in /v1; the auth and pool routes share its parent mount. */
export function eacGatewayRoot(credential) {
  return credential.base.replace(/\/v1\/*$/, '')
}

export function eacLoginStartUrl(credential, link, { browser = false } = {}) {
  const root = eacGatewayRoot(credential)
  // The system browser lacks the gateway's private CA. Only its first hop uses HTTP.
  return `${browser ? root.replace(/^https:/, 'http:') : root}/auth/github/start?link=${encodeURIComponent(gatewayLink(link))}`
}

/**
 * A thrown request has a cause worth naming. The wire reason stays one of the
 * known buckets - the client validates it - but the transport code travels
 * alongside, so the host can log what actually went wrong instead of an
 * opaque "unreachable" three layers up.
 */
function describeError(error) {
  if (error?.code === 'EAC_EGRESS_UNRESPONSIVE') return error.code
  const code = error?.cause?.code ?? error?.code ?? error?.name
  return typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(code) ? code : 'unknown'
}

export function eacLoginFailure(result) {
  if (result?.status === 'expired') result = { error: 'expired' }
  if (result?.error === undefined) return { status: 200, body: result }
  const known = {
    'no-lane': [409, 'EAC_LANE_UNAVAILABLE'],
    'bad-link': [400, 'EAC_BAD_LINK'],
    'binding-unavailable': [409, 'EAC_BINDING_UNCONFIRMED'],
    'egress-disabled': [409, 'EAC_EGRESS_DISABLED'],
    'egress-unresponsive': [503, 'EAC_EGRESS_UNRESPONSIVE'],
    'egress-auth-required': [502, 'EAC_EGRESS_AUTH_REQUIRED'],
    'egress-inactive': [409, 'EAC_EGRESS_INACTIVE'],
    'egress-invalid': [422, 'EAC_EGRESS_INVALID'],
    'not-writable': [500, 'EAC_AUTH_PERSIST_FAILED'],
    expired: [401, 'EAC_AUTH_EXPIRED'],
    cancelled: [409, 'EAC_LOGIN_CANCELLED'],
    malformed: [502, 'EAC_GATEWAY_INVALID_RESPONSE'],
    unreachable: [503, 'EAC_GATEWAY_UNREACHABLE'],
    timeout: [503, 'EAC_GATEWAY_TIMEOUT'],
  }
  const identified = Object.hasOwn(known, result.error)
  const gatewayStatus = /^gateway-http-([1-5]\d{2})$/.exec(result.error)?.[1]
  const [status, code] = gatewayStatus
    ? [gatewayStatus === '401' ? 401 : gatewayStatus === '403' ? 403 : ['429', '503'].includes(gatewayStatus) ? 503 : 502,
      gatewayStatus === '401' ? 'EAC_AUTH_REQUIRED' : gatewayStatus === '403' ? 'EAC_GATEWAY_FORBIDDEN' : 'EAC_GATEWAY_HTTP']
    : identified ? known[result.error] : [502, 'EAC_GATEWAY_FAILED']
  const error = gatewayStatus || identified ? result.error : 'gateway-failed'
  const detail = typeof result.detail === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(result.detail) ? result.detail : undefined
  return { status, body: { error, code, ...(detail ? { detail } : {}), ...(gatewayStatus ? { gatewayStatus: Number(gatewayStatus) } : {}) } }
}
const RECEIPT_TTL = 15 * 60_000
const digest = token => crypto.createHash('sha256').update(token).digest('hex')
/** RFC 7636 S256: the gateway stores only this hash of the local verifier. */
const challengeOf = verifier => crypto.createHash('sha256').update(verifier).digest('base64url')
const egressFailure = error => ({
  EAC_EGRESS_UNRESPONSIVE: 'egress-unresponsive', EAC_EGRESS_AUTH_REQUIRED: 'egress-auth-required',
  EAC_EGRESS_INACTIVE: 'egress-inactive', EAC_EGRESS_INVALID: 'egress-invalid',
})[error?.code]

export function createEacLoginPoller({ credentialOf, fetch, readUser, writeUser, onSaved, now = Date.now }) {
  const inflight = new Map()
  const receipts = new Map()
  const controllers = new Map()
  const sessions = new Map()
  // PKCE-style secret per link (#1115): the link itself travels over plain http,
  // so the token goes only to whoever holds this verifier. Memory only, never
  // in a URL, log or file; an abandoned link drops out after RECEIPT_TTL.
  const verifiers = new Map()
  let generation = 0

  function verifierOf(link) {
    for (const [key, value] of verifiers) if (value.exp < now()) verifiers.delete(key)
    const entry = verifiers.get(link)
    if (entry === undefined) return undefined
    entry.exp = now() + RECEIPT_TTL
    return entry.value
  }

  function sessionFor(link) {
    // A cancelled link stays cancelled. Expiry here exists to bound abandoned
    // sessions, not to revoke the user's cancellation: bound links also had a
    // verifier to lose, but the legacy unbound spelling is still accepted by
    // `poll`, so letting the entry lapse let a delayed browser poll save a
    // token after the user had cancelled. Active polls keep their session too.
    for (const [key, value] of sessions) {
      if (value.exp < now() && value.cancelled !== true && !controllers.has(key)) sessions.delete(key)
    }
    if (!sessions.has(link)) sessions.set(link, { cancelled: false, exp: now() + RECEIPT_TTL })
    return sessions.get(link)
  }

  async function acknowledge(root, query, token, proof, signal) {
    const deadline = AbortSignal.any([signal, AbortSignal.timeout(3000)])
    for (let attempt = 0; attempt < 3 && !deadline.aborted; attempt++) {
      if (attempt > 0) {
        try { await delay(attempt * 100, undefined, { signal: deadline }) } catch { return }
      }
      try {
        const response = await fetch(`${root}/auth/ack?link=${query}`, {
          method: 'POST', headers: { accept: 'application/json', 'x-ofm-user': token, ...proof },
          signal: deadline,
        })
        discardResponseBody(response)
        if (response.status < 500) return
      } catch { /* Retry transport errors within the same deadline. */ }
    }
  }

  async function collect(link, credential, startedGeneration, controller) {
    const cancelled = () => startedGeneration !== generation || controller.signal.aborted || sessions.get(link)?.cancelled === true
    const bound = BOUND_LINK.test(link)
    const root = eacGatewayRoot(credential)
    const query = encodeURIComponent(gatewayLink(link))
    let response, data
    const verifier = verifierOf(link)
    if (bound && verifier === undefined) return { status: 'expired' }
    const proof = verifier === undefined ? {} : { 'x-ofm-login-verifier': verifier }
    const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)])
    try {
      response = await fetch(`${root}/auth/poll?link=${query}&retain=1`, {
        headers: { accept: 'application/json', ...proof }, signal,
      })
      if (response.ok) data = await response.json().catch(() => null)
      else discardResponseBody(response)
    } catch (error) { return { error: cancelled() ? 'cancelled' : egressFailure(error) ?? (signal.aborted ? 'timeout' : 'unreachable'), detail: describeError(error) } }
    if (cancelled()) return { error: 'cancelled' }
    if (data?.status === 'expired' || (bound && (response.status === 400
      || (response.ok && response.headers.get(BINDING_HEADER) !== BINDING_SCHEME)))) {
      verifiers.delete(link)
      return { status: 'expired' }
    }
    if (!response.ok) return { error: `gateway-http-${response.status}` }
    if (data?.status === 'pending') return { status: 'pending' }
    if (data?.status === 'unstarred') return { status: 'unstarred', login: typeof data.login === 'string' ? data.login : '', repo: typeof data.repo === 'string' ? data.repo : '' }
    if (data?.status !== 'ok' || typeof data.token !== 'string' || data.token === '') return { error: 'malformed' }

    const saved = writeUser({ token: data.token, login: typeof data.login === 'string' ? data.login : '', avatar: typeof data.avatar === 'string' ? data.avatar : '' })
    if (saved === null || readUser()?.token !== data.token) return { error: 'not-writable' }
    onSaved(saved)
    const result = { status: 'ok', login: saved.login }
    receipts.set(link, { hash: digest(saved.token), result, exp: now() + RECEIPT_TTL })
    // The local save is the commit point. Exhausting ACK retries leaves the
    // gateway's delivery available only until its original expiry.
    if (data.ackRequired === true) {
      await acknowledge(root, query, saved.token, proof, controller.signal)
    }
    // Redeemed: the receipt answers any retry from here, so the secret goes.
    verifiers.delete(link)
    return startedGeneration === generation ? result : { error: 'cancelled' }
  }

  return {
    async prepare(link) {
      if (typeof link !== 'string' || !BOUND_LINK.test(link)) return { error: 'bad-link' }
      if (sessionFor(link).cancelled) return { error: 'cancelled' }
      const credential = credentialOf()
      if (credential === null || credential.mode !== 'worker') return { error: 'no-lane' }
      const startedGeneration = generation
      const controller = new AbortController()
      controllers.set(link, controller)
      // The gateway keeps the first challenge it sees, so reuse ours.
      const verifier = verifierOf(link) ?? crypto.randomBytes(32).toString('base64url')
      verifiers.set(link, { value: verifier, exp: now() + RECEIPT_TTL })
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)])
      let registered = false
      try {
        // The existing start endpoint registers a waiting link and answers 302
        // to GitHub's OAuth page; the system browser opens it later. Node's
        // fetch follows redirects by default, so without redirect: 'manual'
        // the 302 becomes a 200 from GitHub and the 302 check below never
        // fires - the host would report gateway-http-200 instead of success.
        // Pinned HTTPS, unlike the browser's hop: it carries the challenge.
        const response = await fetch(eacLoginStartUrl(credential, link), {
          redirect: 'manual', headers: { 'x-ofm-login-challenge': challengeOf(verifier) },
          signal,
        })
        await response.text().catch(() => {})
        if (startedGeneration !== generation || sessionFor(link).cancelled) return { error: 'cancelled' }
        if (response.status !== 302 && response.status !== 400) return { error: `gateway-http-${response.status}` }
        registered = response.status === 302 && response.headers.get(BINDING_HEADER) === BINDING_SCHEME
        if (registered) {
          // Reuse the pinned response instead of sending HTTPS-first browsers
          // through a second visit to the private-CA gateway.
          const location = response.headers.get('location')
          let url = eacLoginStartUrl(credential, link, { browser: true })
          if (location !== null) {
            let target
            try { target = new URL(location) } catch { /* reject malformed redirects below */ }
            if (!target || target.origin !== 'https://github.com' || target.pathname !== '/login/oauth/authorize'
              || target.username || target.password || target.hash) {
              registered = false
              return { error: 'malformed' }
            }
            if (target.searchParams.get('state') && target.searchParams.get('client_id')) url = target.href
          }
          verifiers.get(link).browserUrl = url
        }
        return registered ? { ok: true } : { error: 'binding-unavailable' }
      } catch (error) { return { error: controller.signal.aborted ? 'cancelled' : egressFailure(error) ?? (signal.aborted ? 'timeout' : 'unreachable'), detail: describeError(error) } }
      finally {
        if (controllers.get(link) === controller) controllers.delete(link)
        // A failed start abandons the link; its secret must not linger.
        if (!registered) verifiers.delete(link)
      }
    },
    poll(link) {
      if (typeof link !== 'string' || !LINK.test(link)) return Promise.resolve({ error: 'bad-link' })
      if (sessionFor(link).cancelled) return Promise.resolve({ error: 'cancelled' })
      const credential = credentialOf()
      if (credential === null || credential.mode !== 'worker') return Promise.resolve({ error: 'no-lane' })
      for (const [key, value] of receipts) if (value.exp < now()) receipts.delete(key)
      const receipt = receipts.get(link)
      const local = readUser()
      if (receipt !== undefined && local !== null && digest(local.token) === receipt.hash) return Promise.resolve(receipt.result)
      if (inflight.has(link)) return inflight.get(link)
      const controller = new AbortController()
      controllers.set(link, controller)
      const request = collect(link, credential, generation, controller).finally(() => {
        if (inflight.get(link) === request) inflight.delete(link)
        if (controllers.get(link) === controller) controllers.delete(link)
      })
      inflight.set(link, request)
      return request
    },
    async open(link, launch) {
      // A retry can only reopen a live, registered URL owned by this host.
      const entry = verifiers.get(link)
      if (!entry?.browserUrl || entry.exp < now() || receipts.has(link)) return { error: 'expired' }
      const url = entry.browserUrl
      let opened = false
      try { opened = await launch(url) === true } catch { /* keep the copy action available */ }
      return { link, url, opened }
    },
    cancel(link) {
      if (typeof link !== 'string' || !LINK.test(link)) return { error: 'bad-link' }
      const receipt = receipts.get(link)
      const local = readUser()
      // Saving is the commit point. If it already happened, report completion
      // instead of claiming cancellation or deleting an existing authorization.
      if (receipt !== undefined && local !== null && digest(local.token) === receipt.hash) return receipt.result
      sessions.set(link, { cancelled: true, exp: now() + RECEIPT_TTL })
      controllers.get(link)?.abort()
      receipts.delete(link); verifiers.delete(link)
      return { ok: true }
    },
    reset() {
      generation++
      for (const link of sessions.keys()) sessions.set(link, { cancelled: true, exp: now() + RECEIPT_TTL })
      for (const controller of controllers.values()) controller.abort()
      controllers.clear(); receipts.clear(); inflight.clear(); verifiers.clear()
    },
  }
}
