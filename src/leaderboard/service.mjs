/**
 * Host-side leaderboard identity and read client. Usage is counted server-side
 * from EAC/Sub2API keys; this process never uploads token or request data.
 */

import { personalStats } from './collect.mjs'
import { createLeaderboardClient, normalizeEndpoint } from './client.mjs'
import { LeaderboardLocalStore } from './local-store.mjs'

const PUBLIC_TTL = 30_000
const PUBLIC_PERIODS = new Set(['today', 'yesterday', 'week', 'month', 'all'])

const error = (code, message) => Object.assign(new Error(message), { code })
const safeMessage = value => typeof value === 'string' ? value.slice(0, 300) : ''

function safeVerificationUri(value) {
  if (typeof value !== 'string') return 'https://github.com/login/device'
  try {
    const url = new URL(value)
    const loopback = url.protocol === 'http:' && ['127.0.0.1', 'localhost', '::1'].includes(url.hostname)
    if (url.protocol === 'https:' && (url.hostname === 'github.com' || url.hostname === 'www.github.com' || loopback)) return url.href
  } catch {}
  return 'https://github.com/login/device'
}

function publicDevice(device) {
  if (device === null || device === undefined) return null
  return {
    userCode: device.userCode,
    verificationUri: safeVerificationUri(device.verificationUri),
    expiresAt: device.expiresAt,
    interval: device.interval,
  }
}

function normalizeUser(value) {
  if (value === null || typeof value !== 'object') return null
  return {
    contribute: value.contribute === true,
    public: value.public === true,
    nickname: typeof value.nickname === 'string' && value.nickname !== '' ? value.nickname.slice(0, 64) : null,
    ...(typeof value.createdAt === 'string' ? { createdAt: value.createdAt } : {}),
    ...(typeof value.updatedAt === 'string' ? { updatedAt: value.updatedAt } : {}),
  }
}

export function createLeaderboard({
  dataDir, stats, logger = console, endpoint = process.env.OFM_LEADERBOARD_ENDPOINT,
  fetch, now = Date.now,
} = {}) {
  if (typeof dataDir !== 'string' || dataDir === '') throw new TypeError('leaderboard requires an absolute dataDir')
  const client = createLeaderboardClient({ endpoint, fetch })
  const store = new LeaderboardLocalStore(dataDir)
  if (store.get().endpoint !== client.endpoint) store.setEndpoint(client.endpoint)
  const cache = new Map()
  let disposed = false

  function session() {
    const value = store.get().session
    return value !== null && typeof value === 'object' && typeof value.token === 'string' && value.token !== '' ? value : null
  }

  function requireSession() {
    const value = session()
    if (value === null) throw error('LEADERBOARD_NOT_SIGNED_IN', 'Sign in with GitHub first')
    return value
  }

  function cached(key, load) {
    const hit = cache.get(key)
    if (hit !== undefined && now() - hit.at < PUBLIC_TTL) return Promise.resolve({ ...hit.value, stale: false, fetchedAt: hit.at })
    return load().then(value => {
      cache.set(key, { at: now(), value })
      return { ...value, stale: false, fetchedAt: now() }
    }).catch(cause => {
      if (hit === undefined) throw cause
      return { ...hit.value, stale: true, fetchedAt: hit.at }
    })
  }

  return {
    endpoint: client.endpoint,
    async status() {
      const value = store.get()
      return {
        configured: true,
        endpoint: client.endpoint,
        signedIn: session() !== null,
        user: normalizeUser(value.session?.user),
        device: publicDevice(value.device),
        lastError: value.lastError,
        localOnly: false,
        source: 'eac',
      }
    },
    async startLogin() {
      const device = await client.deviceStart()
      if (typeof device?.deviceCode !== 'string' || typeof device?.userCode !== 'string') {
        throw error('LEADERBOARD_BAD_DEVICE_RESPONSE', 'The leaderboard service did not return a device code')
      }
      store.setDevice({
        deviceCode: device.deviceCode,
        userCode: device.userCode.slice(0, 64),
        verificationUri: safeVerificationUri(device.verificationUri),
        expiresAt: now() + Math.max(60, Number(device.expiresIn) || 900) * 1000,
        interval: Math.max(1, Math.min(60, Number(device.interval) || 5)),
      })
      return publicDevice(store.get().device)
    },
    async pollLogin() {
      const device = store.get().device
      if (device === null) return { status: 'idle' }
      if (device.expiresAt <= now()) {
        store.clearDevice()
        return { status: 'expired' }
      }
      let result
      try { result = await client.devicePoll(device.deviceCode) }
      catch (cause) {
        if (cause?.status === 404 || cause?.status === 410) {
          store.clearDevice()
          return { status: 'expired' }
        }
        throw cause
      }
      if (result?.status === 'pending') {
        const interval = Math.max(1, Math.min(60, Number(result.interval) || device.interval))
        store.update(value => { if (value.device !== null) value.device.interval = interval })
        return { status: 'pending', interval }
      }
      if (result?.status === 'expired' || result?.status === 'denied') {
        store.clearDevice()
        return { status: result.status }
      }
      if (result?.status !== 'ok' || typeof result?.token !== 'string' || result.token === '') {
        throw error('LEADERBOARD_BAD_LOGIN_RESPONSE', 'The leaderboard service returned an invalid login result')
      }
      const user = normalizeUser(result.user)
      store.setSession(result.token, user)
      return { status: 'ok', user }
    },
    async cancelLogin() {
      store.clearDevice()
      return { ok: true }
    },
    async logout() {
      const current = session()
      if (current !== null) {
        try { await client.logout(current.token) } catch { /* local sign-out still proceeds */ }
      }
      store.clearSession()
      return { ok: true }
    },
    async updateConsent(patch = {}) {
      const current = requireSession()
      const previous = normalizeUser(current.user) ?? { contribute: false, public: false, nickname: null }
      const next = { ...previous }
      if (patch.contribute !== undefined) next.contribute = patch.contribute === true
      if (patch.public !== undefined) next.public = patch.public === true
      if (patch.nickname !== undefined) next.nickname = patch.nickname === null || patch.nickname === '' ? null : String(patch.nickname)
      if (next.public && !next.contribute) throw error('LEADERBOARD_PUBLIC_REQUIRES_CONTRIBUTE', 'Public ranking requires EAC usage contribution')
      if (next.public && (next.nickname === null || next.nickname.trim() === '')) throw error('LEADERBOARD_NICKNAME_REQUIRED', 'Choose a nickname before publishing')
      if (!next.contribute) next.public = false
      const result = await client.patchMe(current.token, { contribute: next.contribute, public: next.public, nickname: next.nickname })
      const user = normalizeUser(result?.user ?? result)
      store.setUser(user)
      return { user }
    },
    async overview() {
      return cached('overview', () => client.overview())
    },
    async top(period = 'today') {
      if (!PUBLIC_PERIODS.has(period)) throw error('LEADERBOARD_QUERY_INVALID', 'Unknown leaderboard period')
      return cached(`top:${period}`, () => client.leaderboard(period))
    },
    async personal({ period = 'all' } = {}) {
      const current = session()
      const user = normalizeUser(current?.user)
      const ledger = typeof stats?.get === 'function' ? stats.get() : stats
      const personal = personalStats(ledger, now())
      let rank = null
      let rankError = null
      if (current !== null && user?.public === true) {
        try { rank = await client.myRank(current.token, PUBLIC_PERIODS.has(period) ? period : 'all') }
        catch (cause) { rankError = { code: cause?.code ?? 'LEADERBOARD_RANK_UNAVAILABLE', message: safeMessage(cause?.message) } }
      }
      return {
        public: user?.public === true,
        rank: Number.isSafeInteger(rank?.rank) ? rank.rank : null,
        participants: Number.isSafeInteger(rank?.participants) ? rank.participants : null,
        personal,
        ...(rankError === null ? {} : { rankError }),
      }
    },
    async deleteData() {
      const current = requireSession()
      try { await client.deleteMe(current.token) }
      catch (cause) {
        if (cause?.status !== 401 && cause?.status !== 404) throw cause
      }
      store.clearUsageState()
      return { ok: true }
    },
    start() {},
    dispose() {
      disposed = true
      cache.clear()
    },
    _store: store,
    _endpoint: () => normalizeEndpoint(endpoint),
    _disposed: () => disposed,
  }
}
