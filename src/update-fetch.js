/**
 * Proxy-aware fetch for updater traffic.
 *
 * Node's built-in fetch ignores HTTP(S)_PROXY and the Windows manual system
 * proxy, so a user whose browser reaches GitHub through Clash/v2ray (the
 * usual "system proxy" mode) still saw every in-app update leave directly and
 * time out. This wrapper resolves the environment proxy first, then the
 * current user's manual Windows proxy, and dials through the same HTTP CONNECT
 * / SOCKS5 tunnel the rest of the plugin uses. With no proxy it is plain
 * fetch. The updater's own signature and per-file hash checks remain the
 * trust anchor; the proxy only changes the transport.
 *
 * @module src/update-fetch.js
 */

// Imports are lazy so the updater can be evaluated in isolation (for example
// by the read-only build-manifest fixture) without pulling in the rest of the
// plugin's module graph.
const loadProxyEnv = () => import('./proxy-env.js')
const loadEgress = () => import('./egress.js')
// Captured at module load: if the host (or a test harness) replaces the global
// fetch, that replacement is an explicit decision and wins over proxy dialing.
const nativeFetch = globalThis.fetch

const WINDOWS_PROXY_TTL_MS = 30_000
let windowsProxyCache = null

async function readCachedWindowsProxy() {
  const now = Date.now()
  if (windowsProxyCache !== null && now - windowsProxyCache.at < WINDOWS_PROXY_TTL_MS) return windowsProxyCache.promise
  const promise = loadProxyEnv().then(({ readWindowsProxy }) => readWindowsProxy()).catch(() => null)
  windowsProxyCache = { at: now, promise }
  return promise
}

/**
 * Resolve the proxy URL for one updater request, or null for a direct dial.
 * Exported for tests and diagnostics; never logs the address.
 * @param {URL} target
 * @param {{env?: object, platform?: string, readWindows?: () => Promise<object|null>}} [options]
 * @returns {Promise<URL|null>}
 */
export async function resolveUpdateProxy(target, {
  env = process.env,
  platform = process.platform,
  readWindows = readCachedWindowsProxy,
} = {}) {
  const { environmentProxy, windowsProxyFor, supportedProxy } = await loadProxyEnv()
  const fromEnv = environmentProxy(target, env)
  if (fromEnv) {
    const outlet = supportedProxy(fromEnv)
    if (outlet === null) throw Object.assign(new Error('update proxy uses an unsupported proxy address'), { code: 'UPDATE_PROXY_INVALID' })
    return outlet.url
  }
  if (platform !== 'win32') return null
  const config = await readWindows()
  if (config === null || config === undefined) return null
  const server = windowsProxyFor(target, config)
  if (!server) return null
  const outlet = supportedProxy(server)
  if (outlet === null) throw Object.assign(new Error('Windows system proxy address is unsupported'), { code: 'UPDATE_PROXY_INVALID' })
  return outlet.url
}

/**
 * fetch() through the user's environment/system proxy when one applies.
 * @param {string|URL|Request} url
 * @param {RequestInit} [init]
 */
export async function updateFetch(url, init) {
  if (globalThis.fetch !== nativeFetch) return fetch(url, init)
  const target = new URL(url instanceof Request ? url.url : String(url))
  const proxy = await resolveUpdateProxy(target)
  if (proxy === null) return fetch(url, init)
  const { proxiedFetch } = await loadEgress()
  return proxiedFetch(url, init, proxy)
}
