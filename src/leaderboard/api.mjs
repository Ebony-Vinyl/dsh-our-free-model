/** Shared after each host's own admission checks. Host login errors keep their
 * existing format so a leaderboard 401 cannot sign the console out. */
import { LeaderboardError, codeForStatus } from './client.mjs'

function failure(cause) {
  const error = cause instanceof LeaderboardError ? cause : new LeaderboardError(codeForStatus(cause?.status))
  const { status, code, message, retryAfter } = error
  return { status, body: { error: { code, message, ...(retryAfter === undefined ? {} : { retryAfter }) } } }
}

const ok = body => ({ status: 200, body })

function parameter(query, key, fallback) {
  const values = query?.getAll(key) ?? []
  if (values.length > 1) throw new LeaderboardError('INVALID')
  return values[0] ?? fallback
}

export function createLeaderboardApi(leaderboard) {
  return {
    async dispatch({ method = 'GET', path = '/', query, body, readBody, hasBody = true }) {
      const route = String(path || '/').replace(/\/+$/, '') || '/'
      try {
        if (!leaderboard) throw new LeaderboardError('UNAVAILABLE')
        const deleting = (route === '/delete' && method === 'POST') || (['/me', '/data'].includes(route) && method === 'DELETE')
        if (readBody && (deleting ? hasBody : method === 'POST' || method === 'PATCH')) {
          try { body = await readBody() } catch { throw new LeaderboardError('INVALID', 'Invalid request body') }
        }
        if (route === '/status' && method === 'GET') return ok(await leaderboard.status())
        if (route === '/auth/start' && method === 'POST') return ok(await leaderboard.startLogin())
        if (route === '/auth/poll' && method === 'GET') return ok(await leaderboard.pollLogin())
        if (route === '/auth/cancel' && method === 'POST') return ok(await leaderboard.cancelLogin())
        if (route === '/logout' && method === 'POST') return ok(await leaderboard.logout())
        if (route === '/me' && method === 'GET') return ok(await leaderboard.me())
        if (route === '/me' && method === 'PATCH') return ok((await leaderboard.updateConsent(body)).user)
        if (route === '/consent' && method === 'POST') return ok(await leaderboard.updateConsent(body))
        if (deleting) {
          const version = parameter(query, 'sessionVersion')
          if (body !== undefined && (!body || typeof body !== 'object' || Array.isArray(body)
              || Object.keys(body).some(key => key !== 'sessionVersion')
              || (version !== undefined && Object.hasOwn(body, 'sessionVersion')))) throw new LeaderboardError('INVALID')
          return ok(await leaderboard.deleteData(version ?? body?.sessionVersion))
        }
        if (route === '/overview' && method === 'GET') return ok(await leaderboard.overview())
        if (route === '/top' && method === 'GET') {
          const limit = parameter(query, 'limit', '100')
          if (!/^(?:[1-9]\d?|100)$/.test(limit)) throw new LeaderboardError('INVALID', 'Invalid leaderboard limit')
          return ok(await leaderboard.top(parameter(query, 'period', 'today'), parameter(query, 'kind', 'users'), Number(limit)))
        }
        if (route === '/me/rank' && method === 'GET') return ok(await leaderboard.rank(parameter(query, 'period', 'today')))
        throw new LeaderboardError('NOT_FOUND')
      } catch (cause) {
        return failure(cause)
      }
    },
  }
}
