/** Host-owned session and consent boundary. No local usage data, board cache or timers. */
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { createLeaderboardClient, isLoopback, LeaderboardError, sensitiveText, validToken, validateQuery } from './client.mjs'
import { nicknameIssue, publicBoard, publicOverview, publicRank } from './dimensions.mjs'
import { LeaderboardLocalStore } from './local-store.mjs'

const RENEW_MS = 86_400_000
const SESSION_MS = 30 * RENEW_MS
// Local confirmation generation only. A host restart also invalidates old dialogs.
const newSession = ({ token, expiresAt }) => ({ token, expiresAt, persistedUntil: expiresAt, sessionVersion: randomUUID() })
const positive = value => Number.isSafeInteger(value) && value > 0
const record = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const invalid = message => new LeaderboardError('INVALID', message)

function verificationUri(value, endpoint) {
  let url
  try { url = new URL(value) } catch { throw new LeaderboardError('UNAVAILABLE') }
  const official = url.origin === 'https://github.com' && url.pathname === '/login/device'
  const local = isLoopback(new URL(endpoint)) && isLoopback(url)
    && ['http:', 'https:'].includes(url.protocol) && ['/login/device', '/device'].includes(url.pathname)
  if ((!official && !local) || url.username || url.password || url.search || url.hash) throw new LeaderboardError('UNAVAILABLE')
  return url.href
}

function profile(value, token, deviceCode) {
  if (!record(value)) throw new LeaderboardError('UNAVAILABLE')
  const contribute = value.contribute === true
  const nickname = !nicknameIssue(value.nickname) && !sensitiveText(value.nickname, token, deviceCode) ? value.nickname : null
  return { contribute, public: value.public === true, nickname }
}

function consentPatch(body, token) {
  if (!record(body) || !Object.keys(body).length ||
      Object.keys(body).some(key => !['contribute', 'public', 'nickname'].includes(key))) throw invalid('invalid consent body')
  const patch = {}
  for (const key of ['contribute', 'public']) {
    if (!Object.hasOwn(body, key)) continue
    if (typeof body[key] !== 'boolean') throw invalid('invalid ' + key)
    patch[key] = body[key]
  }
  if (Object.hasOwn(body, 'nickname')) {
    const issue = body.nickname === null ? null : nicknameIssue(body.nickname)
    if (issue) throw invalid(issue)
    if (body.nickname && sensitiveText(body.nickname, token)) throw invalid('invalid nickname')
    patch.nickname = body.nickname
  }
  if (patch.contribute === false) {
    if (patch.public) throw invalid('public requires contribute')
    patch.public = false
  }
  return patch
}

export function createLeaderboard({ dataDir, endpoint = process.env.OFM_LEADERBOARD_ENDPOINT, fetch, now = Date.now } = {}) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) throw new LeaderboardError('UNAVAILABLE')
  const client = createLeaderboardClient({ endpoint, fetch })
  const store = new LeaderboardLocalStore(dataDir, client.endpoint)
  let session = null
  let flow = null
  let committing
  let loading
  let disposed = false
  let revision = 0
  let changing = false
  let profileRead

  async function clear() {
    const previous = session
    session = null
    flow = null
    profileRead = undefined
    revision++
    if (previous) await store.write(null)
  }

  async function ready(recover = false) {
    if (disposed) throw new LeaderboardError('UNAVAILABLE')
    loading ??= store.read(now(), recover).then(saved => {
      if (!disposed && saved) session = newSession(saved)
    }).catch(cause => {
      loading = undefined
      throw cause
    })
    await loading
    if (disposed) throw new LeaderboardError('UNAVAILABLE')
    if (session && session.expiresAt <= now()) await clear()
  }

  function requireSession() {
    if (!session) throw new LeaderboardError('UNAUTHORIZED')
    if (changing) throw new LeaderboardError('CONFLICT')
    return session
  }

  function assertCurrent(current, version) {
    if (disposed || current !== session || version !== revision) throw new LeaderboardError('CONFLICT')
  }

  async function renewSession(current) {
    const until = current.expiresAt
    try {
      await store.write(current)
      current.persistedUntil = until
    } catch { /* Keep the in-memory extension and retry after the next successful request. */ }
  }

  // Capture the session and consent revision before I/O. A late response may
  // neither repopulate a cleared session nor return a previous user's data.
  async function authenticated(current, version, load, renew = true) {
    assertCurrent(current, version)
    let result
    try { result = await load(current.token) }
    catch (cause) {
      if (cause.code === 'UNAUTHORIZED' && current === session) await clear().catch(() => {})
      throw cause
    }
    assertCurrent(current, version)
    if (renew) {
      current.expiresAt = Math.max(current.expiresAt, now() + SESSION_MS)
      // Track successful writes separately. A failed renewal must neither mask
      // a committed PATCH nor suppress a retry on the next successful request.
      if (current.expiresAt - current.persistedUntil >= RENEW_MS) {
        current.renewal ??= renewSession(current).finally(() => { current.renewal = undefined })
        await current.renewal
        assertCurrent(current, version)
      }
    }
    return result
  }

  // One in-flight GET for concurrent page requests, never a saved profile.
  function readProfile(current, version) {
    if (profileRead?.version === version) return profileRead.promise
    const promise = authenticated(current, version, client.me).then(value => {
      assertCurrent(current, version)
      const user = profile(value, current.token)
      if (!user.contribute) revision++
      return user
    }).finally(() => {
      if (profileRead?.promise === promise) profileRead = undefined
    })
    profileRead = { version, promise }
    return promise
  }

  async function readContribution(load, project) {
    await ready()
    const current = requireSession()
    const version = revision
    const user = await readProfile(current, version)
    if (!user.contribute) throw new LeaderboardError('FORBIDDEN', 'Contribution is required')
    const result = await authenticated(current, version, load)
    assertCurrent(current, version)
    const dto = project(result, text => sensitiveText(text, current.token), user)
    if (!dto) throw new LeaderboardError('UNAVAILABLE')
    return dto
  }

  function activeDevice() {
    if (!flow?.device) return null
    const remaining = flow.device.expiresAt - now()
    if (remaining <= 0) return null
    return {
      ...flow.device, expiresIn: Math.ceil(remaining / 1000),
      ...(flow.nextPollAt > now() ? { nextPollAt: flow.nextPollAt } : {}),
    }
  }

  async function deviceRequest(login, load) {
    try {
      return await load()
    } catch (cause) {
      if (login === flow && cause.code === 'UNAUTHORIZED') await clear()
      if (login === flow && login.device && cause.code === 'RATE_LIMITED' && positive(cause.retryAfter)) {
        login.nextPollAt = Math.max(login.nextPollAt, now() + cause.retryAfter * 1000)
      }
      throw cause
    }
  }

  async function commitLogin(login, current, user) {
    // Publish only after durable storage. Cancellation must still be able to
    // invalidate the flow while the vault is opening, writing or syncing.
    const loginActive = () => login === flow && !disposed && login.device.expiresAt > now()
    const committed = await store.write(current, { loginActive })
    if (committed === false || !loginActive()) {
      if (committed !== false) await store.write(null)
      if (login !== flow || disposed) throw new LeaderboardError('CONFLICT')
      return { status: 'expired' }
    }
    session = current
    revision++
    flow = null
    return { status: 'ok', user, sessionVersion: current.sessionVersion }
  }

  async function poll(login) {
    const device = login.device
    const result = await deviceRequest(login, () => client.devicePoll(login.deviceCode))
    const issued = validToken(result?.token) && result.token !== login.deviceCode ? result.token : null
    let accepted = false
    try {
      if (login !== flow || disposed) throw new LeaderboardError('CONFLICT')
      if (device.expiresAt <= now() || result?.status === 'expired' || result?.status === 'denied') {
        flow = null
        return { status: device.expiresAt <= now() ? 'expired' : result.status }
      }
      if (result?.status === 'pending' || result?.status === 'slow_down') {
        const minimum = device.interval + (result.status === 'slow_down' || result.slow_down === true ? 5 : 0)
        device.interval = Math.max(minimum, positive(result.interval) ? result.interval : 0)
        login.nextPollAt = now() + device.interval * 1000
        return { status: 'pending', interval: device.interval }
      }
      if (result?.status !== 'ok' || !issued) throw new LeaderboardError('UNAVAILABLE')
      const user = profile(result.user, issued, login.deviceCode)
      const current = newSession({ token: issued, expiresAt: now() + SESSION_MS })
      committing = commitLogin(login, current, user)
      try {
        const outcome = await committing
        accepted = outcome.status === 'ok'
        return outcome
      } finally { committing = undefined }
    } finally {
      if (issued && !accepted) {
        if (login === flow) flow = null
        // Never let a cleanup failure hide the original error or delay cancel.
        void client.logout(issued).catch(() => {})
      }
    }
  }

  return {
    async status() {
      await ready()
      const current = session && requireSession()
      const user = current ? await readProfile(current, revision) : null
      if (current !== session || disposed) throw new LeaderboardError('CONFLICT')
      return { configured: true, signedIn: user !== null, sessionVersion: current?.sessionVersion ?? null, user, device: activeDevice(), source: 'eac' }
    },
    async startLogin() {
      await ready(true)
      if (session || changing || committing || (flow && (!flow.device || activeDevice()))) throw new LeaderboardError('CONFLICT')
      const login = {}
      flow = login
      try {
        const result = await deviceRequest(login, client.deviceStart)
        if (login !== flow || disposed) throw new LeaderboardError('CONFLICT')
        if (typeof result?.deviceCode !== 'string' || !result.deviceCode || result.deviceCode.length > 4096 ||
            typeof result.userCode !== 'string' || !/^[A-Za-z0-9-]{4,31}$/.test(result.userCode) ||
            sensitiveText(result.userCode, result.deviceCode) || !positive(result.expiresIn) || !positive(result.interval)) {
          throw new LeaderboardError('UNAVAILABLE')
        }
        login.deviceCode = result.deviceCode
        login.device = {
          userCode: result.userCode, verificationUri: verificationUri(result.verificationUri, client.endpoint),
          expiresAt: now() + Math.min(result.expiresIn, 900) * 1000, interval: result.interval,
        }
        return activeDevice()
      } catch (cause) {
        if (login === flow) flow = null
        throw cause
      }
    },
    async pollLogin() {
      await ready()
      if (!flow?.device) return { status: 'idle' }
      if (!activeDevice()) { flow = null; return { status: 'expired' } }
      const login = flow
      if (login.pending) return login.pending
      const at = now()
      if (login.nextPollAt > at) return { status: 'pending', interval: Math.ceil((login.nextPollAt - at) / 1000) }
      login.nextPollAt = at + login.device.interval * 1000
      login.pending = poll(login).finally(() => { login.pending = undefined })
      return login.pending
    },
    async cancelLogin() {
      flow = null
      return { ok: true }
    },
    async logout() {
      await ready(true)
      const current = session
      const clearing = clear()
      const [remote, local] = await Promise.allSettled([current && client.logout(current.token), clearing])
      if (remote.status === 'rejected') throw remote.reason
      if (local.status === 'rejected') throw local.reason
      return { ok: true }
    },
    async me() {
      await ready()
      return readProfile(requireSession(), revision)
    },
    async updateConsent(body) {
      await ready()
      const current = requireSession()
      const patch = consentPatch(body, current.token)
      const version = ++revision
      changing = true
      try {
        // Validate against the current state but send only explicit choices.
        // A stale form must never silently opt a user back in.
        const partial = patch.public === true && (patch.contribute === undefined || patch.nickname === undefined)
          || patch.public === undefined && patch.nickname === null
        const previous = partial ? profile(await authenticated(current, version, client.me), current.token) : {}
        const next = { ...previous, ...patch }
        if (next.public && !next.contribute) throw invalid('public requires contribute')
        if (next.public && !next.nickname) throw invalid('public requires nickname')
        const value = await authenticated(current, version, token => client.patchMe(token, patch))
        assertCurrent(current, version)
        return { user: profile(value?.user ?? value, current.token) }
      } finally { changing = false }
    },
    overview() {
      return readContribution(client.overview, publicOverview)
    },
    async top(period = 'today', kind = 'users', limit = 100) {
      validateQuery(period, kind, limit)
      return readContribution(token => client.leaderboard(token, period, limit),
        (value, sensitive) => publicBoard(value, period, limit, sensitive))
    },
    async rank(period = 'today') {
      validateQuery(period)
      return readContribution(token => client.myRank(token, period),
        (value, _, user) => user.public ? publicRank(value) : { public: false })
    },
    async deleteData(sessionVersion) {
      await ready()
      const current = requireSession()
      if (sessionVersion !== current.sessionVersion) {
        throw new LeaderboardError('CONFLICT', 'Leaderboard session changed. No data was deleted. Refresh and confirm again.')
      }
      const version = ++revision
      changing = true
      try {
        await authenticated(current, version, client.deleteMe, false)
        assertCurrent(current, version)
        await clear()
        return { ok: true }
      } finally { changing = false }
    },
    async dispose() {
      disposed = true
      flow = session = null
      revision++
      await loading?.catch(() => {})
      await committing?.catch(() => {})
      await store.close()
    },
  }
}
