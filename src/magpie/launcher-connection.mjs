import { inspect } from 'node:util'

class PrivateHeaders {
  constructor(cookie) { this.cookie = cookie; this.accept = 'application/json'; Object.freeze(this) }
  toJSON() { return { authenticated: true } }
  [inspect.custom]() { return { authenticated: true } }
}

function requestPath(method, target, fail, body, info) {
  if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(method) || typeof target !== 'string' || target.length > 8192 || !target.startsWith('/') || target.startsWith('//') || /[\\\u0000-\u0020\u007f#]/.test(target)) fail('MAGPIE_LAUNCHER_REQUEST_DENIED')
  const pathname = target.split('?')[0]
  if (pathname.includes('%') || pathname.includes('//') || new URL(target, 'http://127.0.0.1').pathname !== pathname) fail('MAGPIE_LAUNCHER_REQUEST_DENIED')
  const route = pathname.toLowerCase().replace(/\/+$/, '')
  const read = ['GET', 'HEAD'].includes(method)
  const protectedSettings = /^\/api\/settings(?:\/(?:accounts|lan|port|join|https|mtls|cors|allowips)(?:\/|$)|$)/.test(route)
  if (route === '/api/settings' && method === 'POST') {
    // The official UI resubmits prefsKeep for ordinary privacy/display changes.
    // Authorize the exact bytes being forwarded, including Go's folded keys.
    if (!Buffer.isBuffer(body) || body.length > 64 * 1024) fail('MAGPIE_LAUNCHER_REQUEST_DENIED')
    let value
    try { value = JSON.parse(body.toString('utf8')) } catch { fail('MAGPIE_LAUNCHER_REQUEST_DENIED') }
    if (!value || typeof value !== 'object' || Array.isArray(value) || value.noAutoUpdate !== true || value.noAutoDownload !== true) fail('MAGPIE_LAUNCHER_REQUEST_DENIED')
    const fixed = new Map([['noautoupdate', true], ['noautodownload', true], ['noaccountdiscovery', true], ['autorestart', false], ['lan', false], ['port', info.gatewayPort]])
    for (const [key, item] of Object.entries(value)) if (fixed.has(key.toLowerCase()) && item !== fixed.get(key.toLowerCase())) fail('MAGPIE_LAUNCHER_REQUEST_DENIED')
  } else if (!read && (protectedSettings || route.startsWith("/api/settings/"))) fail('MAGPIE_LAUNCHER_REQUEST_DENIED')
  if (/^\/api\/(update|restart|quit)(\/|$)/.test(route)) fail('MAGPIE_LAUNCHER_REQUEST_DENIED')
}

export function workbenchConnection(info, owned, fail) {
  return Object.freeze({ origin: 'http://127.0.0.1:' + info.webPort, gatewayOrigin: 'http://127.0.0.1:' + info.gatewayPort, pid: info.pid,
    headersFor({ method, path, body } = {}) {
      if (!owned()) fail('MAGPIE_LAUNCHER_NOT_READY')
      requestPath(method, path, fail, body, info)
      return new PrivateHeaders(`magpie_web_${info.webPort}=${info.token}`)
    }, toJSON: () => ({ connected: owned() }), [inspect.custom]: () => ({ connected: owned() }),
  })
}
