import { inspect } from 'node:util'

class PrivateHeaders {
  constructor(cookie) { this.cookie = cookie; this.accept = 'application/json'; Object.freeze(this) }
  toJSON() { return { authenticated: true } }
  [inspect.custom]() { return { authenticated: true } }
}

function requestPath(method, target, fail) {
  if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(method) || typeof target !== 'string' || target.length > 8192 || !target.startsWith('/') || target.startsWith('//') || /[\\\u0000-\u0020\u007f#]/.test(target)) fail('MAGPIE_LAUNCHER_REQUEST_DENIED')
  const pathname = target.split('?')[0]
  if (pathname.includes('%') || pathname.includes('//') || new URL(target, 'http://127.0.0.1').pathname !== pathname) fail('MAGPIE_LAUNCHER_REQUEST_DENIED')
  const route = pathname.toLowerCase().replace(/\/+$/, '')
  if (/^\/api\/(update|restart|quit)(\/|$)/.test(route) || /^\/api\/settings(\/|$)/.test(route) && !['GET', 'HEAD'].includes(method)) fail('MAGPIE_LAUNCHER_REQUEST_DENIED')
}

export function workbenchConnection(info, owned, fail) {
  return Object.freeze({ origin: 'http://127.0.0.1:' + info.webPort, gatewayOrigin: 'http://127.0.0.1:' + info.gatewayPort, pid: info.pid,
    headersFor({ method, path } = {}) {
      if (!owned()) fail('MAGPIE_LAUNCHER_NOT_READY')
      requestPath(method, path, fail)
      return new PrivateHeaders(`magpie_web_${info.webPort}=${info.token}`)
    }, toJSON: () => ({ connected: owned() }), [inspect.custom]: () => ({ connected: owned() }),
  })
}
