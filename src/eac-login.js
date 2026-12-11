/** Host-only login delivery. Tokens never appear in the browser response. */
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
// The legacy spelling of the same link: local `s256_…` minus the prefix the
// new gateway needs. A gateway that has not deployed the binding protocol
// rejects the dotted form outright ("bad link code", #1179).
const legacyLink = link => BOUND_LINK.test(link) ? link.slice(5) : link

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
  const code = error?.cause?.code ?? error?.code ?? error?.name
  return typeof code === 'string' && /^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(code) ? code : 'unknown'
}
const RECEIPT_TTL = 15 * 60_000
const digest = token => crypto.createHash('sha256').update(token).digest('hex')
/** RFC 7636 S256: the gateway stores only this hash of the local verifier. */
const challengeOf = verifier => crypto.createHash('sha256').update(verifier).digest('base64url')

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
    for (const [key, value] of sessions) if (value.exp < now() && !controllers.has(key)) sessions.delete(key)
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
        void response.body?.cancel().catch(() => {})
        if (response.status < 500) return
      } catch { /* Retry transport errors within the same deadline. */ }
    }
  }

  async function collect(link, credential, startedGeneration, controller) {
    const cancelled = () => startedGeneration !== generation || controller.signal.aborted || sessions.get(link)?.cancelled === true
    const bound = BOUND_LINK.test(link)
    const root = eacGatewayRoot(credential)
    let response, data
    const verifier = verifierOf(link)
    if (bound && verifier === undefined) return { status: 'expired' }
    const proof = verifier === undefined ? {} : { 'x-ofm-login-verifier': verifier }
    const pollOnce = async queryLink => {
      const res = await fetch(`${root}/auth/poll?link=${encodeURIComponent(queryLink)}&retain=1`, {
        headers: { accept: 'application/json', ...proof }, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
      })
      const body = res.ok ? await res.json().catch(() => null) : null
      return { res, body }
    }
    try {
      const first = await pollOnce(gatewayLink(link))
      response = first.res; data = first.body
      // A bound link this gateway cannot spell (#1179): it answers 400 to the
      // dotted form. Retry once with the legacy bare spelling BEFORE any
      // expired verdict, so a not-yet-upgraded gateway still completes login.
      // The verifier proof rides both attempts.
      if (bound && response.status === 400 && !cancelled()) {
        const retry = await pollOnce(legacyLink(link))
        response = retry.res; data = retry.body
        // The retry's answer is final for this collect(): an ok response
        // missing the binding header is the legacy gateway above, whose token
        // (when status is ok) is still redeemable -- binding is defense in
        // depth, not a gate. A second 400 falls through to expired below.
      }
    } catch (error) { return { error: cancelled() ? 'cancelled' : 'unreachable', detail: describeError(error) } }
    if (cancelled()) return { error: 'cancelled' }
    if (data?.status === 'expired'
      // Still-unaccepted bound link after the spelling retry: nothing to try.
      || (bound && response.status === 400 && response.headers.get(BINDING_HEADER) !== BINDING_SCHEME)) {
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
      await acknowledge(root, encodeURIComponent(response.ok && response.headers.get(BINDING_HEADER) === BINDING_SCHEME ? gatewayLink(link) : legacyLink(link)), saved.token, proof, controller.signal)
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
      let registered = false
      try {
        // The existing start endpoint registers a waiting link and answers 302
        // to GitHub's OAuth page; the system browser opens it later. Node's
        // fetch follows redirects by default, so without redirect: 'manual'
        // the 302 becomes a 200 from GitHub and the 302 check below never
        // fires - the host would report gateway-http-200 instead of success.
        // Pinned HTTPS, unlike the browser's hop: it carries the challenge.
        const startOnce = async queryLink => {
          const res = await fetch(`${eacGatewayRoot(credential)}/auth/github/start?link=${encodeURIComponent(queryLink)}`, {
            redirect: 'manual', headers: { 'x-ofm-login-challenge': challengeOf(verifier) },
            signal: AbortSignal.any([controller.signal, AbortSignal.timeout(15_000)]),
          })
          await res.text().catch(() => {})
          return res
        }
        let response = await startOnce(gatewayLink(link))
        if (startedGeneration !== generation || sessionFor(link).cancelled) return { error: 'cancelled' }
        // Legacy gateway (#1179): the dotted spelling is rejected with 400
        // ("bad link code") because it predates the binding protocol. Retry
        // once with the bare spelling. A 302 here without the binding header
        // means the gateway registered the link but cannot confirm the
        // binding -- login proceeds on that legacy basis (see collect()).
        if (response.status === 400) {
          response = await startOnce(legacyLink(link))
          if (startedGeneration !== generation || sessionFor(link).cancelled) return { error: 'cancelled' }
        }
        if (response.status !== 302 && response.status !== 400) return { error: `gateway-http-${response.status}` }
        registered = response.status === 302
        return registered ? { ok: true } : { error: 'binding-unavailable' }
      } catch (error) { return { error: controller.signal.aborted ? 'cancelled' : 'unreachable', detail: describeError(error) } }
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
