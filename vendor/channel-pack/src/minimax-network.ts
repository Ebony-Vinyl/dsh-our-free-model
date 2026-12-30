/**
 * MiniMax may redirect an international request to a different regional site.
 * Follow same-origin redirects, but do not send a site's login to another site.
 * Based on magpie-community/plugins packages/minimax/index.mjs siteFetch;
 * the MIT copyright and permission notice are in ../NOTICE.md.
 */
export function minimaxSiteFetch(fetcher: typeof fetch): typeof fetch {
  return async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    if (input instanceof Request) return fetcher(input, init)
    let url = new URL(String(input))
    let method = (init?.method ?? 'GET').toUpperCase()
    let body = init?.body
    let headers = new Headers(init?.headers)
    for (let hops = 0; ; hops++) {
      const response = await fetcher(url.toString(), { ...init, method, body, headers, redirect: 'manual' })
      const location = [301, 302, 303, 307, 308].includes(response.status) ? response.headers.get('location') : null
      if (!location || init?.redirect === 'manual') return response
      let next: URL
      try { next = new URL(location, url) } catch { return response }
      if (next.origin !== url.origin) {
        await response.body?.cancel().catch(() => {})
        throw new Error(`MiniMax 请求被转至另一站点（HTTP ${response.status}），请检查当前网络出口`)
      }
      if (hops >= 5 || ((response.status === 307 || response.status === 308) && body != null && typeof body !== 'string' && !(body instanceof URLSearchParams))) return response
      await response.body?.cancel().catch(() => {})
      if (![307, 308].includes(response.status) && method !== 'GET' && method !== 'HEAD') {
        method = 'GET'
        body = undefined
        headers = new Headers(headers)
        headers.delete('content-type')
        headers.delete('content-length')
      }
      url = next
    }
  }
}
