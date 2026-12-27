/**
 * Host-neutral HTTP dispatcher for the leaderboard. The DSH plugin and the
 * standalone service parse their own request bodies and mount their own auth
 * fences; everything after that is this one table.
 */

const STATUS = Object.freeze({
  LEADERBOARD_NOT_SIGNED_IN: 401,
  UNAUTHORIZED: 401,
  LEADERBOARD_NOT_CONTRIBUTING: 409,
  LEADERBOARD_PUBLIC_REQUIRES_CONTRIBUTE: 409,
  LEADERBOARD_NICKNAME_REQUIRED: 400,
  LEADERBOARD_QUERY_INVALID: 400,
  LEADERBOARD_PERIOD_INVALID: 400,
  CONFLICT: 409,
  RATE_LIMITED: 429,
  LEADERBOARD_UNREACHABLE: 503,
  LEADERBOARD_TIMEOUT: 503,
  UNAVAILABLE: 503,
  HTTP_401: 401,
  HTTP_403: 403,
  HTTP_404: 404,
  HTTP_429: 429,
})

function failure(cause) {
  const code = typeof cause?.code === 'string' && /^[A-Z][A-Z0-9_]{0,63}$/.test(cause.code)
    ? cause.code : 'LEADERBOARD_FAILED'
  const message = typeof cause?.message === 'string' && cause.message !== ''
    ? cause.message.slice(0, 300) : 'Leaderboard request failed'
  return { status: STATUS[code] ?? (cause?.status >= 400 && cause?.status <= 599 ? cause.status : 500), body: { error: { code, message } } }
}

export function createLeaderboardApi(leaderboard) {
  return {
    async dispatch({ method = 'GET', path = '/', query, body }) {
      const route = String(path || '/').replace(/\/+$/, '') || '/'
      try {
        if (route === '/status' && method === 'GET') return { status: 200, body: await leaderboard.status() }
        if (route === '/auth/start' && method === 'POST') return { status: 200, body: await leaderboard.startLogin() }
        if (route === '/auth/poll' && method === 'GET') return { status: 200, body: await leaderboard.pollLogin() }
        if (route === '/auth/cancel' && method === 'POST') return { status: 200, body: await leaderboard.cancelLogin() }
        if (route === '/logout' && method === 'POST') return { status: 200, body: await leaderboard.logout() }
        if (route === '/consent' && method === 'POST') {
          if (body === null || typeof body !== 'object' || Array.isArray(body)) {
            return { status: 400, body: { error: { code: 'INVALID', message: 'invalid consent body' } } }
          }
          return { status: 200, body: await leaderboard.updateConsent(body) }
        }
        if ((route === '/delete' && method === 'POST') || (route === '/data' && method === 'DELETE')) {
          return { status: 200, body: await leaderboard.deleteData() }
        }
        if (route === '/overview' && method === 'GET') return { status: 200, body: await leaderboard.overview() }
        if (route === '/top' && method === 'GET') {
          return {
            status: 200,
            body: await leaderboard.top(query?.get?.('period') ?? 'today'),
          }
        }
        if (route === '/me' && method === 'GET') {
          return { status: 200, body: await leaderboard.personal({ period: query?.get?.('period') ?? 'all' }) }
        }
        return { status: 404, body: { error: { code: 'NOT_FOUND', message: 'leaderboard route not found' } } }
      } catch (cause) {
        return failure(cause)
      }
    },
  }
}
