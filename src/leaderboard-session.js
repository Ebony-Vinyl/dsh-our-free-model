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
/** @typedef {{ view: LeaderboardView, user: LeaderboardUser | null, sessionVersion: string | null, deletion: { sessionVersion: string | null } | null, loading: boolean, statusError: LeaderboardFailure | null, period: LeaderboardPeriod, top: LeaderboardPart, rank: LeaderboardPart, overview: LeaderboardPart, login: LeaderboardLogin, busy: string, notice: string, actionError: { action: string, failure: LeaderboardFailure } | null }} LeaderboardState */

export const LEADERBOARD_PERIODS = Object.freeze(['today', 'yesterday', 'week', 'month', 'all'])

const LEADERBOARD_KINDS = {
  INVALID: 'invalid', UNAUTHORIZED: 'unauthorized', FORBIDDEN: 'forbidden', NOT_FOUND: 'notFound',
  CONFLICT: 'conflict', RATE_LIMITED: 'rateLimited', UNAVAILABLE: 'unavailable',
}
const LEADERBOARD_RESERVED = ['admin', 'administrator', 'moderator', 'official', 'system', 'support', 'ofm', 'root', 'staff']
const LEADERBOARD_BACKOFF_MAX = 60

/** A model or channel name, or a dash for anything that is not one. @param {unknown} value */
export const leaderboardName = value => typeof value === 'string' && value.trim() !== '' ? value : '—'

/** @param {unknown} value @returns {any[]} */
export const leaderboardRows = value => Array.isArray(value) ? value.filter(row => row !== null && typeof row === 'object') : []

/**
 * Same rules as nicknameIssue in src/leaderboard/dimensions.mjs. Length counts
 * Unicode code points, not UTF-16 units.
 * @param {unknown} value
 * @returns {'short' | 'long' | 'format' | 'reserved' | null}
 */
export function leaderboardNicknameIssue(value) {
  const nickname = String(value ?? '')
  const length = Array.from(nickname).length
  // Joiners inside emoji sequences are fine. One left over after this is hidden
  // text. No lookbehind here: older WebKit cannot parse it and would drop the
  // whole bundle.
  const visible = nickname
    .replace(/(\p{Extended_Pictographic}[\ufe0e\ufe0f\p{Emoji_Modifier}]?)\u200d(?=\p{Extended_Pictographic})/gu, '$1')
    .replace(/[\ufe0e\ufe0f]/g, '')
  if (length > 0 && (visible === '' || visible !== visible.trim() || /[\p{Cc}\p{Cf}\p{Default_Ignorable_Code_Point}]/u.test(visible)
    || /@|:\/\/|www\./i.test(visible))) return 'format'
  if (length < 2) return 'short'
  if (length > 24) return 'long'
  return LEADERBOARD_RESERVED.includes(visible.toLowerCase()) ? 'reserved' : null
}

/**
 * Only a leaderboard error code can end a leaderboard session. A 401 or 403
 * without one comes from the host itself and only closes the page.
 * @param {any} error @param {number} at @returns {LeaderboardFailure}
 */
export function leaderboardFailure(error, at) {
  const kind = Object.hasOwn(LEADERBOARD_KINDS, error?.code ?? '') ? /** @type {any} */ (LEADERBOARD_KINDS)[error.code]
    : error?.name === 'TimeoutError' ? 'timeout' : error?.status === 401 || error?.status === 403 ? 'host' : 'unknown'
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
 *   period?: string, limits?: Map<string, number>, now?: () => number,
 *   setTimer?: (run: () => void, delay: number) => any, clearTimer?: (timer: any) => void,
 * }} options `call` sends GET without a body and POST with one. `limits` holds
 * the retry time of every rate-limited route. A page that is created again
 * passes the same map, so mounting it cannot reset a limit.
 */
export function createLeaderboardSession({
  call, period, limits = new Map(), now = Date.now,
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
  /** @type {{ signedIn: boolean, user: LeaderboardUser | null, sessionVersion: string | null } | null} */
  let account = null
  /** @type {LeaderboardState} */
  let state = {
    view: 'loading', user: null, sessionVersion: null, deletion: null, loading: false, statusError: null,
    period: /** @type {LeaderboardPeriod} */ (LEADERBOARD_PERIODS.includes(period ?? '') ? period : 'today'),
    ...noData(), login: noLogin(), busy: '', notice: '', actionError: null,
  }
  /** @type {AbortController | null} */
  let pageReads = null
  /** @type {AbortController | null} */
  let boardReads = null

  let loginRun = 1
  let pollingRun = 0
  let pollFrom = 0 // The host accepts no poll before this.
  let pollDue = 0
  let pollEvery = 5
  let pollFailures = 0
  /** @type {any} */
  let pollTimer

  /** @param {Partial<LeaderboardState>} patch */
  function set(patch) {
    const next = { ...state, ...patch }
    next.user = account?.signedIn ? account.user : null
    next.sessionVersion = account?.sessionVersion ?? null
    next.view = !opened ? 'loading' : account && !account.signedIn ? 'signed-out'
      : next.statusError && !next.loading ? 'unavailable'
        : !account ? 'loading' : account.user?.contribute ? 'active' : 'idle'
    state = next
    for (const listener of [...listeners]) listener()
  }

  /** @param {string} path @returns {LeaderboardFailure | null} */
  function cooling(path) {
    const retryAt = limits.get(path.split('?')[0]) ?? 0
    return now() < retryAt ? { kind: 'rateLimited', message: '', retryAt } : null
  }

  /**
   * The only way to the host. A rate-limited route stays closed until its time,
   * whichever control, refresh or return to the page asks for it.
   * @param {string} path @param {unknown} body @param {number} timeoutMs @param {AbortSignal} [signal]
   * @returns {Promise<{ data: any, failure: LeaderboardFailure | null }>}
   */
  async function request(path, body, timeoutMs, signal) {
    const limited = cooling(path)
    if (limited) return { data: null, failure: limited }
    try { return { data: await call(path, body, { signal, timeoutMs }), failure: null } }
    catch (error) {
      const failure = leaderboardFailure(error, now())
      if (failure.retryAt !== null) limits.set(path.split('?')[0], failure.retryAt)
      return { data: null, failure }
    }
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

  /** Every way out of a session ends here. A failed action stays readable. @param {string} notice */
  function signOut(notice) {
    dropReads()
    endLogin()
    account = { signedIn: false, user: null, sessionVersion: null }
    set({ ...noData(), login: noLogin(), loading: false, statusError: null, deletion: null, notice })
  }

  /** @param {any} value */
  function adopt(value) {
    const previous = account
    const signedIn = value?.signedIn === true
    const user = signedIn ? userOf(value.user) : null
    account = { signedIn, user, sessionVersion: signedIn && typeof value.sessionVersion === 'string' ? value.sessionVersion : null }
    // Another session may be another person, even under the same nickname. Its
    // page starts without the open confirmation, drafts, data or old messages.
    const changed = previous?.signedIn === true && previous.sessionVersion !== account.sessionVersion
    const same = previous?.user?.nickname === user?.nickname && previous?.user?.public === user?.public
    const actionError = !changed || !signedIn || state.actionError?.failure.kind === 'conflict' ? state.actionError : null
    if (signedIn) endLogin()
    set({
      ...changed || !user?.contribute ? noData() : same ? {} : { rank: emptyPart() },
      ...changed ? { deletion: null, actionError, notice: actionError ? '' : 'sessionChanged' } : {},
      ...signedIn ? { login: noLogin() } : {},
      loading: false, statusError: null,
    })
    if (signedIn) return
    const { login } = state
    if (value?.device) {
      if (login.phase !== 'waiting' || login.device?.userCode !== value.device.userCode) showDevice(value.device)
      else {
        pollFrom = Math.max(pollFrom, value.device.nextPollAt ?? 0)
        schedule(Math.max(pollDue, pollFrom))
      }
    } else if (login.phase === 'waiting') {
      endLogin()
      set({ login: { ...noLogin(), phase: 'lost' } })
    }
  }

  // ── reads ──────────────────────────────────────────────────────────────────

  /**
   * Status first. Restricted data leaves the page until the status confirms a
   * contributing user, and is requested only then.
   * @param {boolean} [checked] marks the one re-read after a 403 or 409, so a
   * disagreeing host cannot loop.
   */
  async function refresh(checked = false) {
    if (!opened) return
    dropReads()
    const reads = pageReads = new AbortController()
    set({ ...noData(), loading: true, statusError: null })
    const { data, failure } = await request('/status', undefined, 15_000, reads.signal)
    if (reads !== pageReads) return
    if (!failure) {
      adopt(data)
      await loadAll(checked)
      return
    }
    if (failure.kind === 'unauthorized') { signOut('expired'); return }
    if (failure.kind === 'conflict' && !checked) return refresh(true)
    dropReads()
    if (state.login.phase === 'waiting') schedule(Math.max(pollDue, pollFrom))
    set({ loading: false, statusError: failure })
  }

  /** @param {boolean} [checked] */
  async function loadAll(checked = false) {
    if (!opened || state.view !== 'active') return
    const reads = pageReads = new AbortController()
    await Promise.all([load('overview', reads, checked), loadBoard(checked)])
  }

  /** @param {boolean} [checked] */
  async function loadBoard(checked = false) {
    boardReads?.abort()
    const reads = boardReads = new AbortController()
    await Promise.all([load('top', reads, checked), load('rank', reads, checked)])
  }

  /** @param {'top' | 'rank' | 'overview'} part @param {AbortController} reads @param {boolean} checked */
  async function load(part, reads, checked) {
    const route = part === 'overview' ? '/overview'
      : part === 'top' ? `/top?period=${state.period}&kind=users&limit=100` : `/me/rank?period=${state.period}`
    set({ [part]: { ...state[part], loading: true, error: null } })
    const { data, failure } = await request(route, undefined, 20_000, reads.signal)
    if (reads !== (part === 'overview' ? pageReads : boardReads)) return
    if (!failure) {
      set({ [part]: { data, loading: false, error: null } })
    } else if (failure.kind === 'unauthorized') {
      signOut('expired')
    } else if (failure.kind === 'host') {
      dropReads()
      set({ ...noData(), statusError: failure })
    } else if (failure.kind === 'forbidden' || (failure.kind === 'conflict' && !checked)) {
      dropReads()
      if (failure.kind === 'forbidden') {
        if (account?.user) account = { ...account, user: { ...account.user, contribute: false, public: false } }
        set(noData())
      }
      if (!checked) await refresh(true)
    } else {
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
    pollFrom = Math.max(now() + pollEvery * 1000, device.nextPollAt ?? 0)
    schedule(pollFrom)
  }

  /** @param {number} at */
  function schedule(at) {
    clearTimer(pollTimer)
    pollDue = at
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
    if (now() < pollFrom) { schedule(pollFrom); return }
    const run = pollingRun = loginRun
    clearTimer(pollTimer)
    pollFrom = now() + pollEvery * 1000
    const { data, failure } = await request('/auth/poll', undefined, 15_000)
    if (pollingRun === run) pollingRun = 0
    if (run !== loginRun) return
    if (failure) {
      if (['unauthorized', 'forbidden', 'invalid', 'notFound'].includes(failure.kind)) {
        stopLogin('failed', failure)
        // The host may still hold the flow, which would refuse the next start.
        void request('/auth/cancel', {}, 15_000)
      } else if (failure.kind === 'conflict') {
        stopLogin('lost')
        await refresh()
      } else {
        pollFailures++
        if (failure.retryAt !== null) pollFrom = Math.max(pollFrom, failure.retryAt)
        const retryAt = failure.retryAt !== null ? pollFrom
          : now() + Math.min(LEADERBOARD_BACKOFF_MAX, pollEvery * 2 ** Math.min(pollFailures, 4)) * 1000
        set({ login: { ...state.login, error: failure, retryAt } })
        schedule(retryAt)
      }
      return
    }
    if (data?.status === 'pending') {
      if (data.interval > 0) pollEvery = data.interval
      pollFailures = 0
      if (state.login.error) set({ login: { ...state.login, error: null, retryAt: null } })
      pollFrom = now() + pollEvery * 1000
      schedule(pollFrom)
    } else if (data?.status === 'ok') {
      dropReads()
      adopt({ signedIn: true, user: data.user, sessionVersion: data.sessionVersion })
      set({ notice: 'signedIn', actionError: null })
      await loadAll()
    } else if (data?.status === 'expired' || data?.status === 'denied') {
      stopLogin(data.status)
    } else {
      stopLogin('lost')
      await refresh()
    }
  }

  async function startLogin() {
    const { login } = state
    if (login.phase === 'starting' || login.phase === 'waiting' || state.busy || state.view !== 'signed-out') return
    if (login.retryAt !== null && now() < login.retryAt) return
    endLogin()
    const run = loginRun
    set({ login: { ...noLogin(), phase: 'starting' }, notice: '', actionError: null })
    const { data, failure } = await request('/auth/start', {}, 20_000)
    if (run !== loginRun) return
    if (!failure) { showDevice(data); return }
    stopLogin('failed', failure)
    // Another window may already be waiting or signed in.
    if (failure.kind === 'conflict') await refresh()
  }

  async function cancelLogin() {
    if (state.busy) return
    dropReads()
    endLogin()
    // Busy until the host lets go of the flow, or the next start would be refused.
    set({ login: noLogin(), loading: false, busy: 'cancel', actionError: null })
    const { failure } = await request('/auth/cancel', {}, 15_000)
    set({ busy: '', actionError: failure && { action: 'cancel', failure } })
  }

  // ── settings, sign-out, deletion ───────────────────────────────────────────

  /**
   * One operation at a time, never on a session that is being re-checked and
   * never before a rate limit ends.
   * @param {string} action @param {string} path
   */
  function ready(action, path) {
    if (state.busy || state.loading || !account?.signedIn) return false
    const failure = cooling(path)
    if (failure) set({ notice: '', actionError: { action, failure } })
    return failure === null
  }

  /** After a refused change, show what the service actually holds. @param {string} action @param {LeaderboardFailure} failure */
  async function failed(action, failure) {
    if (failure.kind === 'unauthorized') signOut('')
    set({ busy: '', actionError: { action, failure }, ...failure.kind === 'conflict' ? { deletion: null } : {} })
    if (failure.kind === 'unauthorized') return false
    // The service refused the change outright, so the known profile still holds.
    if (failure.kind === 'invalid' || failure.kind === 'rateLimited') await loadAll()
    else await refresh()
    return false
  }

  /** @param {string} action @param {Record<string, unknown>} patch @param {string} notice */
  async function update(action, patch, notice) {
    if (!ready(action, '/consent')) return false
    dropReads()
    // Opting out takes the board away at once, before the service answers.
    set({ ...patch.contribute === false ? noData() : {}, busy: action, notice: '', actionError: null })
    const { data, failure } = await request('/consent', patch, 20_000)
    if (failure) return failed(action, failure)
    adopt({ ...account, user: data?.user })
    set({ busy: '', notice })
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
    if (!ready('logout', '/logout')) return
    signOut('')
    set({ busy: 'logout', actionError: null })
    const { failure } = await request('/logout', {}, 20_000)
    const gone = failure === null || failure.kind === 'unauthorized'
    // The host clears its own session first, so ask it instead of guessing.
    set({ busy: '', notice: gone ? 'loggedOut' : 'logoutUnconfirmed' })
    if (gone) return
    await refresh()
    if (account?.signedIn) set({ notice: '', actionError: { action: 'logout', failure } })
  }

  /** Open the confirmation for the session on screen. Only that one can be deleted. */
  function askDelete() {
    if (state.busy || state.loading || !account?.signedIn) return
    set({ notice: '', actionError: null, deletion: { sessionVersion: account.sessionVersion } })
  }

  function closeDelete() {
    if (state.busy !== 'delete') set({ deletion: null, actionError: null })
  }

  /** Resolves true only after the service confirmed the deletion. */
  async function deleteAccount() {
    const { deletion } = state
    if (!deletion || !ready('delete', '/delete')) return false
    dropReads()
    set({ busy: 'delete', notice: '', actionError: null })
    const { data, failure } = await request('/delete', { sessionVersion: deletion.sessionVersion }, 30_000)
    if (failure || data?.ok !== true) return failed('delete', failure ?? { kind: 'unknown', message: '', retryAt: null })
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
      // A running operation reads the status or the board when it finishes.
      if (state.busy) set({})
      else void refresh()
    },
    close() {
      if (!opened) return
      opened = false
      dropReads()
      clearTimer(pollTimer)
      set({ ...noData(), loading: false, deletion: null })
    },
    /** The window is visible again, for example after approving on GitHub. */
    visible() {
      if (!opened) return
      if (state.busy) set(noData())
      else if (state.login.phase === 'waiting') void poll()
      else if (state.login.phase !== 'starting') void refresh()
    },
    refresh() {
      if (state.busy) return Promise.resolve()
      set({ notice: '', actionError: null })
      return refresh()
    },
    setPeriod, startLogin, cancelLogin, setContribute, setPublic, saveNickname, logout, askDelete, closeDelete, deleteAccount,
    dismiss() { set({ notice: '', actionError: null }) },
  }
}
