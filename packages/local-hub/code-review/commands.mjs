import { CodeReviewError, busy, invalid, notFound, notReady, reviewError } from './errors.mjs'
import { canResume, signals } from './signals.mjs'
import { LIMITS, safeText } from './util.mjs'

const MAX_TIMER_MS = 7 * 24 * 60 * 60 * 1000
const STALE_GRACE_MS = 10 * 60 * 1000

export function createCommands({ store, gitlab, clock = Date.now } = {}) {
  if (!store || typeof store.read !== 'function' || typeof store.write !== 'function') {
    throw new CodeReviewError('STORAGE_FAILED', 'STORE_UNAVAILABLE')
  }
  let busyFlag = false
  let pending = Promise.resolve()
  const now = () => (typeof clock === 'function' ? clock() : Date.now())
  const fallback = () => ({ version: 1, message: '', timer: null })

  async function read() {
    let value
    try {
      value = await store.read('code-review', 'commands.json', fallback())
    } catch {
      throw new CodeReviewError('STORAGE_FAILED', 'COMMAND_STORE_READ_FAILED')
    }
    if (!value || value.version !== 1) throw new CodeReviewError('STORAGE_FAILED', 'INVALID_COMMAND_STORE')
    const state = { version: 1, message: typeof value.message === 'string' ? safeText(value.message, LIMITS.message) : '', timer: null }
    const timer = value.timer
    if (timer && typeof timer === 'object' && Number.isSafeInteger(timer.note) && Number.isSafeInteger(timer.user)
      && typeof timer.repo === 'string' && Number.isSafeInteger(timer.iid) && typeof timer.url === 'string'
      && Number.isFinite(timer.until)) {
      state.timer = { note: timer.note, user: timer.user, repo: timer.repo, iid: timer.iid, url: timer.url, until: timer.until }
    }
    return state
  }

  async function write(state) {
    try {
      await store.write('code-review', 'commands.json', state)
    } catch {
      throw new CodeReviewError('STORAGE_FAILED', 'COMMAND_STORE_WRITE_FAILED')
    }
    return state
  }

  function publicState(state) {
    return {
      message: safeText(state.message, LIMITS.message),
      timer: state.timer ? {
        repo: state.timer.repo,
        iid: state.timer.iid,
        url: safeText(state.timer.url, 2000),
        until: state.timer.until,
      } : null,
    }
  }

  async function locked(operation) {
    if (busyFlag) busy('COMMAND_PENDING')
    busyFlag = true
    const run = pending.then(operation)
    pending = run.catch(() => {})
    try {
      return await run
    } finally {
      busyFlag = false
    }
  }

  async function fetchNotes(mr, { signal } = {}) {
    const rows = await gitlab.request(
      `${gitlab.mrPath(mr.repo, mr.iid)}/notes?order_by=created_at&sort=desc&per_page=100`,
      'GET', undefined, { signal },
    )
    if (!Array.isArray(rows)) reviewError('OPERATION_FAILED', 'INVALID_GITLAB_RESPONSE')
    return rows.slice(0, 100)
  }

  async function verifyTarget(parsed, { signal, expectedUser } = {}) {
    const mr = await gitlab.request(gitlab.mrPath(parsed.repo, parsed.iid), 'GET', undefined, { signal })
    const user = await gitlab.viewer({ signal, refresh: true })
    if (expectedUser !== undefined && user.id !== expectedUser) notFound('GITLAB_ACCOUNT_CHANGED')
    if (mr?.author?.id !== user.id || mr?.state !== 'opened') notFound('GITLAB_MR_NOT_OWNED_OR_CLOSED')
    const actual = gitlab.parseMrUrl(String(mr.web_url ?? ''), await gitlab.host({ signal }))
    if (actual.url !== parsed.url) notFound('GITLAB_MR_CHANGED')
    return { mr, user }
  }

  async function send(parsed, action, user, { signal } = {}) {
    const body = `@coderabbitai ${action}`
    const note = await gitlab.request(
      `${gitlab.mrPath(parsed.repo, parsed.iid)}/notes`, 'POST', { body }, { signal },
    )
    if (!Number.isSafeInteger(note?.id) || note?.body !== body || note?.author?.id !== user.id) {
      reviewError('OPERATION_FAILED', 'COMMAND_NOT_VERIFIED')
    }
    return note.id
  }

  async function control(input, { signal } = {}) {
    return locked(async () => {
      const state = await read()
      const action = input?.action
      const url = input?.url ?? input?.mrUrl
      if (action === 'cancel') {
        if (!state.timer || !url || state.timer.url !== url || (input.until !== undefined && state.timer.until !== input.until)) {
          invalid('TIMER_CHANGED')
        }
        const next = { version: 1, message: 'Timer cancelled. Automatic reviews stay paused until you resume.', timer: null }
        await write(next)
        return publicState(next)
      }
      if (action !== 'pause' && action !== 'resume') invalid('INVALID_ACTION')
      if (typeof url !== 'string') invalid('INVALID_MERGE_REQUEST_URL')
      const host = await gitlab.host({ signal })
      const parsed = gitlab.parseMrUrl(url, host)
      if (input?.repo !== undefined && String(input.repo).toLowerCase() !== parsed.repo.toLowerCase()) invalid('INVALID_GITLAB_PROJECT')
      if (input?.iid !== undefined && Number(input.iid) !== parsed.iid) invalid('INVALID_MERGE_REQUEST')
      const until = input?.until
      if (until !== undefined) {
        if (action !== 'pause' || state.timer !== null || !Number.isSafeInteger(until)
          || until <= now() || until > now() + MAX_TIMER_MS) {
          invalid('INVALID_TIMER')
        }
      }
      const { user } = await verifyTarget(parsed, { signal })
      const notes = await fetchNotes(parsed, { signal })
      if (signals(notes).lastCommand === action) invalid('COMMAND_ALREADY_POSTED')
      const note = await send(parsed, action, user, { signal })
      const next = {
        version: 1,
        message: `Posted @coderabbitai ${action} on ${parsed.repo} !${parsed.iid}. Check GitLab for acknowledgment.`,
        timer: until ? { note, user: user.id, repo: parsed.repo, iid: parsed.iid, url: parsed.url, until } : null,
      }
      if (state.timer && state.timer.url !== parsed.url) next.timer = state.timer
      try {
        await write(next)
      } catch {
        reviewError('OPERATION_FAILED', 'COMMAND_POSTED_NOT_SAVED')
      }
      return publicState(next)
    })
  }

  async function tick({ signal } = {}) {
    return locked(async () => {
      const current = await read()
      const timer = current.timer
      if (!timer || now() < timer.until) return publicState(current)
      const action = `@coderabbitai resume on ${timer.repo} !${timer.iid}. Check GitLab for acknowledgment.`
      const fallbackState = {
        version: 1,
        message: `Timed resume could not be confirmed for ${timer.repo} !${timer.iid}. Check GitLab before resuming manually.`,
        timer: null,
      }
      // Claim the timer before any network write so a second caller cannot post
      // a duplicate resume after an uncertain response.
      await write(fallbackState)
      if (now() - timer.until >= STALE_GRACE_MS) return publicState(fallbackState)
      try {
        const host = await gitlab.host({ signal })
        const parsed = gitlab.parseMrUrl(timer.url, host)
        if (parsed.repo !== timer.repo || parsed.iid !== timer.iid) return publicState(fallbackState)
        const { user } = await verifyTarget(parsed, { signal, expectedUser: timer.user })
        const notes = await fetchNotes(parsed, { signal })
        if (!canResume(timer, notes, now())) return publicState(fallbackState)
        await send(parsed, 'resume', user, { signal })
        const next = { version: 1, message: `Posted @coderabbitai resume on ${timer.repo} !${timer.iid}. Check GitLab for acknowledgment.`, timer: null }
        await write(next)
        return publicState(next)
      } catch {
        return publicState(fallbackState)
      }
    })
  }

  async function readPublic() {
    return publicState(await read())
  }

  return { control, tick, read: readPublic, close: () => pending }
}
