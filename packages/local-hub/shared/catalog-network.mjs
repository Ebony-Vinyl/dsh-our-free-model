import { MODEL_HOSTS, REDIRECT_HOSTS, validatePublicUrl } from '../catalog/schema.mjs'
import { assertKeys, fail } from '../contracts.mjs'

// B1 still enforces each catalog file's narrower redirect hosts. This host port
// additionally forbids credentials, mutation requests and ambient proxy/auth data.
// Construction performs no I/O. No local paths, inventory or tokens are uploaded.
export function createCatalogNetwork({ signal: hubSignal, transport = globalThis.fetch } = {}) {
  const hosts = [...new Set([...MODEL_HOSTS, ...REDIRECT_HOSTS, 'github.com'])]
  return Object.freeze({
    async fetch(address, options = {}) {
      assertKeys(options, ['method', 'headers', 'credentials', 'redirect', 'referrerPolicy', 'signal'])
      const target = validatePublicUrl(String(address), { hosts, signedQuery: true })
      const method = options.method ?? 'GET'
      if (!['GET', 'HEAD'].includes(method) || !['manual', 'error'].includes(options.redirect) || !options.signal) fail('LH_INVALID_INPUT')
      const headers = new Headers(options.headers)
      for (const key of headers.keys()) if (!['accept', 'accept-encoding', 'range', 'if-range'].includes(key)) fail('LH_FORBIDDEN', 403)
      const signal = hubSignal ? AbortSignal.any([hubSignal, options.signal]) : options.signal
      signal.throwIfAborted()
      return transport(target.href, { method, headers, credentials: 'omit', redirect: options.redirect, referrerPolicy: 'no-referrer', signal })
    },
  })
}
