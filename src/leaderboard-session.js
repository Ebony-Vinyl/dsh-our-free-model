// Leaderboard page state shared by the desktop page and the plugin page. The
// plugin embeds this file through scripts/build-client.mjs, so it stays free of
// imports and top-level names stay unique. Contract: docs/leaderboard/LOCAL-API.md.

/** @typedef {'today' | 'yesterday' | 'week' | 'month' | 'all'} LeaderboardPeriod */
/** @typedef {{ contribute: boolean, public: boolean, nickname: string | null }} LeaderboardUser */
/** @typedef {{ kind: string, message: string, retryAt: number | null }} LeaderboardFailure */
/** @typedef {{ data: any, loading: boolean, error: LeaderboardFailure | null }} LeaderboardPart */
/** @typedef {'idle' | 'starting' | 'waiting' | 'expired' | 'denied' | 'failed' | 'lost'} LeaderboardLoginPhase */
/** @typedef {{ phase: LeaderboardLoginPhase, device: { userCode: string, verificationUri: string } | null, deadline: number, retryAt: number | null, error: LeaderboardFailure | null }} LeaderboardLogin */
/** @typedef {'loading' | 'unavailable' | 'signed-out' | 'idle' | 'active'} LeaderboardView */
/** @typedef {{ view: LeaderboardView, user: LeaderboardUser | null, loading: boolean, statusError: LeaderboardFailure | null, period: LeaderboardPeriod, top: LeaderboardPart, rank: LeaderboardPart, overview: LeaderboardPart, login: LeaderboardLogin, busy: string, notice: string, actionError: { action: string, failure: LeaderboardFailure } | null }} LeaderboardState */

export const LEADERBOARD_PERIODS = Object.freeze(['today', 'yesterday', 'week', 'month', 'all'])

const LEADERBOARD_KINDS = {
  INVALID: 'invalid', UNAUTHORIZED: 'unauthorized', FORBIDDEN: 'forbidden', NOT_FOUND: 'notFound',
  CONFLICT: 'conflict', RATE_LIMITED: 'rateLimited', UNAVAILABLE: 'unavailable',
}
const LEADERBOARD_RESERVED = ['admin', 'administrator', 'moderator', 'official', 'system', 'support', 'ofm', 'root', 'staff']
// The remote board is cached for about 30 seconds. Returning to the window
// sooner than that cannot show anything new.
const LEADERBOARD_RETURN_MS = 30_000
const LEADERBOARD_BACKOFF_MAX = 60

/**
 * Same rules as the service. Length counts Unicode code points, not UTF-16 units.
 * @param {unknown} value
 * @returns {'short' | 'long' | 'format' | 'reserved' | null}
 */
export function leaderboardNicknameIssue(value) {
  const nickname = String(value ?? '')
  const length = Array.from(nickname).length
  if (length > 0 && (nickname !== nickname.trim() || /\p{Cc}/u.test(nickname) || /@|:\/\/|www\./i.test(nickname))) return 'format'
  if (length < 2) return 'short'
  if (length > 24) return 'long'
  return LEADERBOARD_RESERVED.includes(nickname.toLowerCase()) ? 'reserved' : null
}

/**
 * Only a leaderboard error code can change leaderboard state. A host error
 * without one, such as a console 401, stays with the host.
 * @param {any} error @param {number} at @returns {LeaderboardFailure}
 */
export function leaderboardFailure(error, at) {
  const kind = Object.hasOwn(LEADERBOARD_KINDS, error?.code ?? '') ? /** @type {any} */ (LEADERBOARD_KINDS)[error.code]
    : error?.name === 'TimeoutError' ? 'timeout' : 'unknown'
  const seconds = error?.retryAfter
  return {
    kind,
    message: typeof error?.message === 'string' ? error.message : '',
    retryAt: kind === 'rateLimited' && Number.isSafeInteger(seconds) && seconds >= 0 ? at + seconds * 1000 : null,
  }
}

/**
 * @param {{
 *   call: (path: string, body: unknown, options: { signal?: AbortSignal, timeoutMs: number }) => Promise<any>,
 *   period?: string, now?: () => number,
 *   setTimer?: (run: () => void, delay: number) => any, clearTimer?: (timer: any) => void,
 * }} options `call` sends GET without a body and POST with one.
 */
export function createLeaderboardSession({
  call, period, now = Date.now,
  setTimer = (run, delay) => setTimeout(run, delay), clearTimer = timer => clearTimeout(timer),
}) {
  /** @returns {LeaderboardPart} */
  const emptyPart = () => ({ data: null, loading: false, error: null })
  /** @returns {LeaderboardLogin} */
  const noLogin = () => ({ phase: 'idle', device: null, deadline: 0, retryAt: null, error: null })
  const noData = () => ({ top: emptyPart(), rank: emptyPart(), overview: emptyPart() })

  /** @type {Set<() => void>} */
  const listeners = new Set()
  let opened = false
  /** @type {{ signedIn: boolean, user: LeaderboardUser | null } | null} */
  let account = null
  /** @type {LeaderboardState} */
  let state = {
    view: 'loading', user: null, loading: false, statusError: null,
    period: /** @type {LeaderboardPeriod} */ (LEADERBOARD_PERIODS.includes(period ?? '') ? period : 'today'),
    ...noData(), login: noLogin(), busy: '', notice: '', actionError: null,
  }
  /** @type {AbortController | null} */
  let pageReads = null
  /** @type {AbortController | null} */
  let boardReads = null
  let refreshedAt = 0

  let loginRun = 1
  let pollingRun = 0
  let pollDue = 0
  let pollEvery = 5
  let pollFailures = 0
  /** @type {any} */
  let pollTimer

  /** @param {Partial<LeaderboardState>} patch */
  function set(patch) {
    const next = { ...state, ...patch }
    next.user = account?.signedIn ? account.user : null
    next.view = account ? !account.signedIn ? 'signed-out' : account.user?.contribute ? 'active' : 'idle'
      : next.statusError && !next.loading ? 'unavailable' : 'loading'
    state = next
    for (const listener of [...listeners]) listener()
  }

  /** Abort reads and forget them, so a late answer cannot repopulate the page. */
  function dropReads() {
    pageReads?.abort()
    boardReads?.abort()
    pageReads = boardReads = null
  }

  /** @param {any} value @returns {LeaderboardUser} */
  const userOf = value => ({
    contribute: value?.contribute === true,
    public: value?.contribute === true && value?.public === true,
    nickname: typeof value?.nickname === 'string' && value.nickname !== '' ? value.nickname : null,
  })

  /** Every way out of a session ends here. @param {string} notice */
  function signOut(notice) {
    dropReads()
    endLogin()
    account = { signedIn: false, user: null }
    set({ ...noData(), login: noLogin(), loading: false, statusError: null, notice })
  }

  /** @param {any} value */
  function adopt(value) {
    const previous = account?.user
    account = { signedIn: value?.signedIn === true, user: value?.signedIn === true ? userOf(value.user) : null }
    if (account.signedIn) {
      endLogin()
      // A different profile may be a different person. Never carry a rank over.
      const same = previous && account.user && previous.nickname === account.user.nickname && previous.public === account.user.public
      set({
        ...account.user?.contribute ? same ? {} : { rank: emptyPart() } : noData(),
        login: noLogin(), loading: false, statusError: null,
      })
      return
    }
    set({ ...noData(), loading: false, statusError: null })
    const { login } = state
    if (value?.device) {
      if (login.phase !== 'waiting' || login.device?.userCode !== value.device.userCode) showDevice(value.device)
      else schedule(Math.max(0, pollDue - now()) / 1000)
    } else if (login.phase === 'waiting') {
      endLogin()
      set({ login: { ...noLogin(), phase: 'lost' } })
    }
  }

  // ── reads ──────────────────────────────────────────────────────────────────

  /**
   * Status first, restricted data only for a contributing user.
   * @param {{ checked?: boolean, expired?: string }} [options] `checked` marks
   * the one re-read after a 403 or 409, so a disagreeing host cannot loop.
   */
  async function refresh({ checked = false, expired = 'expired' } = {}) {
    if (!opened) return
    dropReads()
    const reads = pageReads = new AbortController()
    set({ loading: true, statusError: null })
    let status
    try {
      status = await call('/status', undefined, { signal: reads.signal, timeoutMs: 15_000 })
    } catch (error) {
      if (reads !== pageReads) return
      const failure = leaderboardFailure(error, now())
      if (failure.kind === 'unauthorized') { signOut(expired); return }
      if (failure.kind === 'conflict' && !checked) return refresh({ checked: true, expired })
      dropReads()
      if (state.login.phase === 'waiting') schedule(Math.max(0, pollDue - now()) / 1000)
      set({ loading: false, statusError: failure, top: { ...state.top, loading: false }, rank: { ...state.rank, loading: false }, overview: { ...state.overview, loading: false } })
      return
    }
    if (reads !== pageReads) return
    refreshedAt = now()
    adopt(status)
    if (state.view === 'active') await Promise.all([load('overview', reads, checked), loadBoard(checked)])
  }

  /** @param {boolean} [checked] */
  async function loadBoard(checked = false) {
    boardReads?.abort()
    const reads = boardReads = new AbortController()
    await Promise.all([load('top', reads, checked), load('rank', reads, checked)])
  }

  /** @param {'top' | 'rank' | 'overview'} part @param {AbortController} reads @param {boolean} checked */
  async function load(part, reads, checked) {
    const current = () => reads === (part === 'overview' ? pageReads : boardReads)
    const route = part === 'overview' ? '/overview'
      : part === 'top' ? `/top?period=${state.period}&kind=users&limit=100` : `/me/rank?period=${state.period}`
    set({ [part]: { ...state[part], loading: true, error: null } })
    try {
      const data = await call(route, undefined, { signal: reads.signal, timeoutMs: 20_000 })
      if (current()) set({ [part]: { data, loading: false, error: null } })
    } catch (error) {
      if (!current()) return
      const failure = leaderboardFailure(error, now())
      if (failure.kind === 'unauthorized') { signOut('expired'); return }
      if (failure.kind === 'forbidden' || (failure.kind === 'conflict' && !checked)) {
        dropReads()
        if (failure.kind === 'forbidden') {
          if (account?.user) account = { signedIn: true, user: { ...account.user, contribute: false, public: false } }
          set(noData())
        }
        if (!checked) await refresh({ checked: true })
        return
      }
      set({ [part]: { data: part === 'rank' ? null : state[part].data, loading: false, error: failure } })
    }
  }

  /** @param {string} next */
  function setPeriod(next) {
    if (!LEADERBOARD_PERIODS.includes(next) || next === state.period) return
    boardReads?.abort()
    boardReads = null
    set({ period: /** @type {LeaderboardPeriod} */ (next), top: emptyPart(), rank: emptyPart() })
    // A pending status read loads the board itself once it has confirmed access.
    if (opened && state.view === 'active' && !state.loading && !state.busy) void loadBoard()
  }

  // ── device login ───────────────────────────────────────────────────────────

  /** Invalidate the running login, including any poll still on its way back. */
  function endLogin() {
    loginRun++
    clearTimer(pollTimer)
    pollFailures = 0
  }

  /** @param {any} device */
  function showDevice(device) {
    endLogin()
    pollEvery = device.interval > 0 ? device.interval : 5
    set({
      login: {
        phase: 'waiting', device: { userCode: device.userCode, verificationUri: device.verificationUri },
        deadline: device.expiresIn >= 0 ? now() + device.expiresIn * 1000 : device.expiresAt, retryAt: null, error: null,
      },
    })
    schedule(pollEvery)
  }

  /** @param {number} seconds */
  function schedule(seconds) {
    clearTimer(pollTimer)
    pollDue = now() + seconds * 1000
    if (opened) pollTimer = setTimer(() => { void poll() }, Math.max(0, Math.min(pollDue, state.login.deadline) - now()))
  }

  /** @param {LeaderboardLoginPhase} phase @param {LeaderboardFailure | null} [error] */
  function stopLogin(phase, error = null) {
    endLogin()
    set({ login: { ...noLogin(), phase, error, retryAt: error?.retryAt ?? null } })
  }

  async function poll() {
    if (!opened || state.login.phase !== 'waiting' || pollingRun === loginRun) return
    if (now() >= state.login.deadline) { stopLogin('expired'); return }
    const run = pollingRun = loginRun
    const due = pollDue
    clearTimer(pollTimer)
    let result
    /** @type {LeaderboardFailure | null} */
    let failure = null
    try { result = await call('/auth/poll', undefined, { timeoutMs: 15_000 }) }
    catch (error) { failure = leaderboardFailure(error, now()) }
    if (pollingRun === run) pollingRun = 0
    if (run !== loginRun) return
    if (failure) {
      if (['unauthorized', 'forbidden', 'invalid', 'notFound'].includes(failure.kind)) {
        stopLogin('failed', failure)
        // The host may still hold the flow, which would refuse the next start.
        call('/auth/cancel', {}, { timeoutMs: 15_000 }).catch(() => {})
      } else if (failure.kind === 'conflict') {
        stopLogin('lost')
        await refresh()
      } else {
        pollFailures++
        const wait = failure.retryAt === null ? Math.min(LEADERBOARD_BACKOFF_MAX, pollEvery * 2 ** Math.min(pollFailures, 4))
          : Math.max(pollEvery, Math.ceil((failure.retryAt - now()) / 1000))
        set({ login: { ...state.login, error: failure, retryAt: now() + wait * 1000 } })
        schedule(wait)
      }
      return
    }
    if (result?.status === 'pending') {
      const early = now() < due
      if (result.interval > 0) pollEvery = result.interval
      pollFailures = 0
      if (state.login.error) set({ login: { ...state.login, error: null, retryAt: null } })
      // An early check may not have reached GitHub, so keep the earlier turn.
      schedule(early ? (due - now()) / 1000 : pollEvery)
    } else if (result?.status === 'ok') {
      dropReads()
      adopt({ signedIn: true, user: result.user })
      refreshedAt = now()
      set({ notice: 'signedIn' })
      await loadAll()
    } else if (result?.status === 'expired' || result?.status === 'denied') {
      stopLogin(result.status)
    } else {
      stopLogin('lost')
      await refresh()
    }
  }

  async function loadAll() {
    if (!opened || state.view !== 'active') return
    const reads = pageReads = new AbortController()
    await Promise.all([load('overview', reads, false), loadBoard()])
  }

  async function startLogin() {
    const { login } = state
    if (login.phase === 'starting' || login.phase === 'waiting' || state.busy || state.view !== 'signed-out') return
    if (login.retryAt !== null && now() < login.retryAt) return
    endLogin()
    const run = loginRun
    set({ login: { ...noLogin(), phase: 'starting' }, notice: '', actionError: null })
    try {
      const device = await call('/auth/start', {}, { timeoutMs: 20_000 })
      if (run === loginRun) showDevice(device)
    } catch (error) {
      if (run !== loginRun) return
      const failure = leaderboardFailure(error, now())
      stopLogin('failed', failure)
      // Another window may already be waiting or signed in.
      if (failure.kind === 'conflict') await refresh()
    }
  }

  async function cancelLogin() {
    if (state.busy) return
    dropReads()
    endLogin()
    // Busy until the host lets go of the flow, or the next start would be refused.
    set({ login: noLogin(), loading: false, busy: 'cancel', actionError: null })
    try {
      await call('/auth/cancel', {}, { timeoutMs: 15_000 })
      set({ busy: '' })
    } catch (error) { set({ busy: '', actionError: { action: 'cancel', failure: leaderboardFailure(error, now()) } }) }
  }

  // ── settings, sign-out, deletion ───────────────────────────────────────────

  /** After a refused change, show what the service actually holds. @param {string} action @param {unknown} error @param {string} [expired] */
  async function failed(action, error, expired = 'expired') {
    const failure = leaderboardFailure(error, now())
    if (failure.kind === 'unauthorized') {
      signOut(expired)
      set({ busy: '' })
      return false
    }
    set({ busy: '', actionError: { action, failure } })
    // The service refused the change outright, so the known profile still holds.
    if (failure.kind === 'invalid' || failure.kind === 'rateLimited') await loadAll()
    else await refresh({ expired })
    return false
  }

  /** @param {string} action @param {Record<string, unknown>} patch @param {string} notice */
  async function update(action, patch, notice) {
    if (state.busy || !account?.signedIn) return false
    dropReads()
    set({ busy: action, notice: '', actionError: null, loading: false })
    try {
      const { user } = await call('/consent', patch, { timeoutMs: 20_000 })
      adopt({ signedIn: true, user })
      set({ busy: '', notice })
    } catch (error) { return failed(action, error) }
    refreshedAt = now()
    void loadAll()
    return true
  }

  /** Sends only the switch, so an unsaved nickname can never hold up opting out. @param {boolean} contribute */
  const setContribute = contribute => update('contribute', { contribute }, contribute ? 'contributeOn' : 'contributeOff')

  /** @param {boolean} visible @param {string} [draft] nickname typed but not saved yet */
  function setPublic(visible, draft) {
    if (!visible) return update('public', { public: false }, 'publicOff')
    const nickname = draft ?? account?.user?.nickname ?? ''
    if (!account?.user?.contribute || leaderboardNicknameIssue(nickname)) return Promise.resolve(false)
    return update('public', { public: true, ...nickname === account.user.nickname ? {} : { nickname } }, 'publicOn')
  }

  /** @param {string} draft */
  function saveNickname(draft) {
    if (draft === '' ? account?.user?.public : leaderboardNicknameIssue(draft)) return Promise.resolve(false)
    return update('nickname', { nickname: draft === '' ? null : draft }, 'nicknameSaved')
  }

  async function logout() {
    if (state.busy || !account?.signedIn) return
    signOut('')
    set({ busy: 'logout', actionError: null })
    try {
      await call('/logout', {}, { timeoutMs: 20_000 })
      set({ busy: '', notice: 'loggedOut' })
    } catch (error) {
      const failure = leaderboardFailure(error, now())
      // The host clears its own session first, so ask it instead of guessing.
      set({ busy: '', notice: failure.kind === 'unauthorized' ? 'loggedOut' : 'logoutUnconfirmed' })
      if (failure.kind === 'unauthorized') return
      await refresh()
      if (account?.signedIn) set({ notice: '', actionError: { action: 'logout', failure } })
    }
  }

  /** Resolves true only after the service confirmed the deletion. */
  async function deleteAccount() {
    if (state.busy || !account?.signedIn) return false
    dropReads()
    set({ busy: 'delete', notice: '', actionError: null, loading: false })
    try { await call('/delete', {}, { timeoutMs: 30_000 }) }
    catch (error) { return failed('delete', error, 'deleteUnconfirmed') }
    signOut('deleted')
    set({ busy: '' })
    return true
  }

  return {
    getState: () => state,
    /** @param {() => void} listener */
    subscribe(listener) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    open() {
      if (opened) return
      opened = true
      if (!state.busy) void refresh()
    },
    close() {
      if (!opened) return
      opened = false
      dropReads()
      clearTimer(pollTimer)
      set({ loading: false, top: { ...state.top, loading: false }, rank: { ...state.rank, loading: false }, overview: { ...state.overview, loading: false } })
    },
    /** The window is visible again, for example after approving on GitHub. */
    visible() {
      if (!opened) return
      const { login } = state
      if (login.phase === 'waiting') {
        if (login.error?.kind !== 'rateLimited' || login.retryAt === null || now() >= login.retryAt) void poll()
      } else if (login.phase !== 'starting' && !state.busy && !state.loading && now() - refreshedAt >= LEADERBOARD_RETURN_MS) void refresh()
    },
    refresh() {
      if (state.busy) return Promise.resolve()
      set({ notice: '', actionError: null })
      return refresh()
    },
    setPeriod, startLogin, cancelLogin, setContribute, setPublic, saveNickname, logout, deleteAccount,
    dismiss() { set({ notice: '', actionError: null }) },
  }
}
