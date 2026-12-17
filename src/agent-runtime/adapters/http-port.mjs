import { exact, json, limit, deadline, wait, responseJson, fail, safe } from './common.mjs'
/** Fixed trusted F25 RPC endpoint. Host authentication headers never enter JSON. */
export function createCandidateHttpPort({ endpoint, headers = {}, request = fetch, timeoutMs = 15000, maxResponseBytes = 1024 * 1024 } = {}) {
  let target
  try { target = new URL(endpoint) } catch { fail('CLIENT_ENDPOINT_INVALID') }
  if (target.username || target.password || target.hash || target.search || !['https:', 'http:'].includes(target.protocol) || (target.protocol === 'http:' && !['127.0.0.1', '[::1]'].includes(target.hostname))) fail('CLIENT_ENDPOINT_INVALID')
  if (typeof request !== 'function') fail('CLIENT_PORT_REQUIRED')
  exact(headers, Object.keys(headers)); const trustedHeaders = new Headers()
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value !== 'string' || ['host', 'content-length'].includes(name.toLowerCase())) fail('CLIENT_HEADERS_INVALID')
    try { trustedHeaders.set(name, value) } catch { fail('CLIENT_HEADERS_INVALID') }
  }
  trustedHeaders.set('content-type', 'application/json'); trustedHeaders.set('accept', 'application/json')
  timeoutMs = limit(timeoutMs, 15000); maxResponseBytes = limit(maxResponseBytes, 1024 * 1024, 8 * 1024 * 1024)
  return async (input, { signal } = {}) => {
    exact(input, ['method', 'packageId', 'providerId', 'params'])
    if (!['agents.open', 'agents.turn', 'agents.transcript', 'agents.cancel', 'agents.close', 'tools.list', 'tools.call'].includes(input.method)) fail('CLIENT_METHOD_DENIED')
    json(input, 256 * 1024)
    const bound = deadline(signal, timeoutMs)
    try {
      const response = await wait(request(target.href, { method: 'POST', headers: new Headers(trustedHeaders), body: JSON.stringify(input), signal: bound.signal, redirect: 'error', credentials: 'omit' }), bound.signal)
      if (response.status >= 300 && response.status < 400) fail('CLIENT_REDIRECT_DENIED')
      const result = await responseJson(response, { signal: bound.signal, maxBytes: maxResponseBytes })
      if (!response.ok || Object.hasOwn(result, 'error')) {
        if (['CANDIDATE_SESSION_STALE', 'CANDIDATE_SESSION_SCOPE_DENIED', 'SESSION_NOT_OPEN'].includes(result?.error)) fail('CLIENT_SESSION_STALE')
        fail(input.method === 'agents.close' ? 'CLIENT_REMOTE_CLEANUP_REQUIRED' : 'CLIENT_REMOTE_FAILED')
      }
      return result
    } catch (error) { if (bound.signal.aborted) fail('CLIENT_CANCELLED'); throw safe(error, 'CLIENT_REMOTE_FAILED') }
    finally { bound.close() }
  }
}
