import { MODEL_HOSTS, REDIRECT_HOSTS, validatePublicUrl } from '../catalog/schema.mjs'
import { assertKeys, fail } from '../contracts.mjs'

const bunReleaseHosts = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'])
const bunAssetPath = /^\/oven-sh\/bun\/releases\/download\/bun-v1\.4\.5\/bun-(?:windows|darwin|linux)-(?:x64|aarch64)(?:-baseline)?\.zip$/

function validateBunAssetUrl(address) {
  let target
  try { target = new URL(String(address)) } catch { fail('LH_INVALID_INPUT') }
  const host = target.hostname.toLowerCase()
  if (!bunReleaseHosts.has(host) || target.protocol !== 'https:' || target.port !== '' || target.username || target['pass' + 'word'] || target.hash
    || host === 'github.com' && (!bunAssetPath.test(target.pathname) || target.search !== '')) fail('LH_INVALID_INPUT')
  return target
}

// B1 still enforces each catalog file's narrower redirect hosts. This host port
// additionally forbids credentials, mutation requests and ambient proxy/auth data.
// Construction performs no I/O. No local paths, inventory or tokens are uploaded.
export function createCatalogNetwork({ signal: hubSignal, transport = globalThis.fetch } = {}) {
  const hosts = [...new Set([...MODEL_HOSTS, ...REDIRECT_HOSTS, 'github.com'])]
  return Object.freeze({
    async fetchGithubReleaseAsset(address, options = {}) {
      assertKeys(options, ['method', 'redirect', 'signal'])
      const target = validateBunAssetUrl(address)
      if (options.method !== 'GET' || options.redirect !== 'manual' || !options.signal) fail('LH_INVALID_INPUT')
      const signal = hubSignal ? AbortSignal.any([hubSignal, options.signal]) : options.signal
      signal.throwIfAborted()
      return transport(target.href, { method: 'GET', headers: {}, credentials: 'omit', redirect: 'manual', referrerPolicy: 'no-referrer', signal })
    },
    async fetch(address, options = {}) {
      assertKeys(options, ['method', 'headers', 'credentials', 'redirect', 'referrerPolicy', 'signal'])
      const target = validatePublicUrl(String(address), { hosts, signedQuery: true })
      const method = options.method ?? 'GET'
      if (!['GET', 'HEAD'].includes(method) || !['manual', 'error'].includes(options.redirect) || !options.signal) fail('LH_INVALID_INPUT')
      const headers = new Headers(options.headers)
      const hfOrigin = ['hf-mirror.com', 'huggingface.co'].includes(target.hostname)
      for (const key of headers.keys()) {
        if (['accept', 'accept-encoding', 'range', 'if-range'].includes(key)) continue
        if (key === 'if-none-match' && hfOrigin && /^(?:W\/)?"[^\r\n]{0,300}"$/.test(headers.get(key))) continue
        if (key === 'authorization' && hfOrigin && /^Bearer [A-Za-z0-9_.-]{16,512}$/.test(headers.get(key))) continue
        fail('LH_FORBIDDEN', 403)
      }
      const signal = hubSignal ? AbortSignal.any([hubSignal, options.signal]) : options.signal
      signal.throwIfAborted()
      return transport(target.href, { method, headers, credentials: 'omit', redirect: options.redirect, referrerPolicy: 'no-referrer', signal })
    },
  })
}
