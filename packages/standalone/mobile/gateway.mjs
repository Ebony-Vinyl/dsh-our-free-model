import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { rankLanAddresses } from '../../../src/forward.js'
import { isPlainObject, mobileError } from './store.mjs'

const WEB_DIR = fileURLToPath(new URL('../web/', import.meta.url))
const PUBLIC_ASSET_DIR = fileURLToPath(new URL('../mobile-assets/', import.meta.url))
const MOBILE_COOKIE = 'ofm_mobile'
const MAX_BODY = 16 * 1024
const DEVICE_TTL_SECONDS = 30 * 24 * 60 * 60
const SECURITY_HEADERS = {
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
  'x-frame-options': 'DENY',
  'permissions-policy': 'camera=(self), microphone=(self), geolocation=()',
  'content-security-policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; font-src 'self' data:; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
}

function json(res, status, payload, headers = {}) {
  if (res.writableEnded) return
  const body = JSON.stringify(payload)
  res.writeHead(status, {
    ...SECURITY_HEADERS,
    'cache-control': 'no-store',
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    ...headers,
  })
  res.end(body)
}

function fail(res, error) {
  const status = error?.statusCode ?? 500
  const code = error?.code ?? 'MOBILE_GATEWAY_ERROR'
  const message = error?.message ?? 'Mobile gateway request failed'
  json(res, status, { error: message, code }, error?.headers ?? {})
}

function parseCookies(req) {
  const out = {}
  for (const part of String(req.headers.cookie ?? '').split(';')) {
    const index = part.indexOf('=')
    if (index < 0) continue
    const key = part.slice(0, index).trim()
    if (!key) continue
    out[key] = decodeURIComponent(part.slice(index + 1).trim())
  }
  return out
}

function setCookie(token, maxAge = DEVICE_TTL_SECONDS) {
  return `${MOBILE_COOKIE}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}`
}

function clearCookie() {
  return `${MOBILE_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`
}

async function readJson(req, limit = MAX_BODY) {
  const contentType = String(req.headers['content-type'] ?? '').split(';', 1)[0].trim().toLowerCase()
  if (contentType !== 'application/json') throw mobileError(415, 'MOBILE_UNSUPPORTED_MEDIA_TYPE', 'Request must use application/json')
  let bytes = 0
  const chunks = []
  for await (const chunk of req) {
    bytes += chunk.length
    if (bytes > limit) {
      req.resume()
      throw mobileError(413, 'MOBILE_REQUEST_TOO_LARGE', 'Request body is too large')
    }
    chunks.push(chunk)
  }
  let value
  try { value = JSON.parse(Buffer.concat(chunks).toString('utf8')) } catch { throw mobileError(400, 'MOBILE_INVALID_JSON', 'Request is not valid JSON') }
  if (!isPlainObject(value)) throw mobileError(400, 'MOBILE_INVALID_REQUEST', 'Request must be a JSON object')
  return value
}

function rewriteHeaders(req, { managementCookie, origin }) {
  const headers = { ...req.headers }
  for (const name of [
    'host', 'origin', 'referer', 'cookie', 'sec-fetch-site', 'sec-fetch-mode', 'sec-fetch-dest',
    'x-forwarded-for', 'x-forwarded-host', 'x-forwarded-proto', 'forwarded', 'authorization',
  ]) delete headers[name]
  headers.host = new URL(origin).host
  headers.origin = origin
  headers.referer = `${origin}/`
  headers['sec-fetch-site'] = 'same-origin'
  headers.cookie = managementCookie
  req.headers = headers
}

function safeOrigin(info) {
  const base = info?.()?.baseUrl
  if (typeof base !== 'string') return null
  try {
    const url = new URL(base)
    if (url.protocol !== 'http:' || !['127.0.0.1', 'localhost', '[::1]', '::1'].includes(url.hostname)) return null
    return url.origin
  } catch { return null }
}

function sourceRejected(req) {
  const site = String(req.headers['sec-fetch-site'] ?? '').toLowerCase()
  if (site === 'cross-site') return true
  const host = String(req.headers.host ?? '').toLowerCase()
  if (!host) return false
  for (const name of ['origin', 'referer']) {
    const value = req.headers[name]
    if (typeof value !== 'string' || value === '') continue
    let url
    try { url = new URL(value) } catch { return true }
    if (url.protocol !== 'http:' || url.host.toLowerCase() !== host) return true
  }
  return false
}

function safeWebPath(pathname) {
  return pathname === '/mobile' || pathname === '/mobile/'
}

function managementAllowed(pathname) {
  return pathname === '/api/management' || pathname.startsWith('/api/management/')
}

function classicAllowed(pathname) {
  return pathname === '/' || pathname === '/index.html'
}

export function createMobileGateway({ mobile, management, info, host = '0.0.0.0', port = 0, webDir = WEB_DIR } = {}) {
  if (!mobile) throw new TypeError('createMobileGateway requires a mobile service')
  if (!management) throw new TypeError('createMobileGateway requires management')
  const mobileSessions = new Map()
  const assetsDir = path.resolve(webDir)
  const publicAssets = new Map([
    ['/mobile.webmanifest', ['mobile.webmanifest', 'application/manifest+json; charset=utf-8']],
    ['/mobile-sw.js', ['mobile-sw.js', 'text/javascript; charset=utf-8']],
    ['/mobile-icon.svg', ['mobile-icon.svg', 'image/svg+xml']],
    ['/mobile-icon-180.png', ['mobile-icon-180.png', 'image/png']],
    ['/mobile-icon-192.png', ['mobile-icon-192.png', 'image/png']],
    ['/mobile-icon-512.png', ['mobile-icon-512.png', 'image/png']],
  ])
  const publicAsset = pathname => {
    const entry = publicAssets.get(pathname)
    if (!entry) return null
    try {
      const bytes = fs.readFileSync(path.join(PUBLIC_ASSET_DIR, entry[0]))
      return { bytes, type: entry[1], worker: pathname === '/mobile-sw.js' }
    } catch { return null }
  }
  const loadShellFrom = dir => {
    const file = path.join(dir, 'mobile.html')
    try { return Buffer.from(fs.readFileSync(file, 'utf8')) } catch {
      return Buffer.from('<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Our Free Model</title></head><body><div id="root" data-mobile-shell="pending"></div></body></html>')
    }
  }
  const assetFrom = name => {
    if (typeof name !== 'string' || !/^[A-Za-z0-9._-]+$/.test(name) || name.includes('..')) return null
    let allowed = false
    try {
      const manifest = JSON.parse(fs.readFileSync(path.join(assetsDir, 'assets.json'), 'utf8'))
      allowed = Array.isArray(manifest) && manifest.includes(name)
    } catch { /* built assets may be absent in a source-only checkout */ }
    if (!allowed && /^mobile(?:-[\w-]+)?\.(?:js|css)$/.test(name)) allowed = fs.existsSync(path.join(assetsDir, name))
    if (!allowed) return null
    const file = path.resolve(assetsDir, name)
    if (path.dirname(file) !== assetsDir) return null
    try {
      const stat = fs.lstatSync(file)
      if (!stat.isFile() || stat.size > 32 * 1024 * 1024) return null
      return { bytes: fs.readFileSync(file), type: name.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8' }
    } catch { return null }
  }
  const deviceCookie = req => parseCookies(req)[MOBILE_COOKIE] ?? null
  async function ensureManagementSession(req, { touch = true } = {}) {
    const token = deviceCookie(req)
    if (!token) return null
    const device = await mobile.devices.authenticate(token, { touch })
    if (!device) return null
    let record = mobileSessions.get(device.id)
    if (!record || record.expiresAt <= Date.now()) {
      const issued = management.mobileSession(device.id)
      record = { id: issued.id, cookieName: issued.cookieName, expiresAt: Date.now() + 8 * 60 * 60 * 1000 }
      mobileSessions.set(device.id, record)
    } else if (typeof management.refreshMobileSession === 'function') {
      const refreshed = management.refreshMobileSession(record.id)
      if (!refreshed) {
        const issued = management.mobileSession(device.id)
        record = { id: issued.id, cookieName: issued.cookieName, expiresAt: Date.now() + 8 * 60 * 60 * 1000 }
        mobileSessions.set(device.id, record)
      } else record.expiresAt = Date.now() + 8 * 60 * 60 * 1000
    }
    return { device, record }
  }
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const pathname = url.pathname
    const method = req.method ?? 'GET'
    try {
      if ((method === 'GET' || method === 'HEAD') && publicAssets.has(pathname)) {
        const asset = publicAsset(pathname)
        if (!asset) throw mobileError(404, 'MOBILE_ASSET_NOT_FOUND', 'Asset not found')
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'cache-control': asset.worker ? 'no-cache' : 'public, max-age=3600',
          'content-type': asset.type,
          'content-length': asset.bytes.length,
          ...(asset.worker ? { 'service-worker-allowed': '/' } : {}),
        })
        res.end(method === 'HEAD' ? undefined : asset.bytes)
        return
      }
      if (method === 'GET' && safeWebPath(pathname)) {
        const body = loadShellFrom(assetsDir)
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'cache-control': 'no-store',
          'content-type': 'text/html; charset=utf-8',
          'content-length': body.length,
        })
        res.end(body)
        return
      }
      if ((method === 'GET' || method === 'HEAD') && pathname.startsWith('/assets/')) {
        let name
        try { name = decodeURIComponent(pathname.slice('/assets/'.length)) } catch { throw mobileError(400, 'MOBILE_INVALID_PATH', 'Invalid asset path') }
        const asset = assetFrom(name)
        if (!asset) throw mobileError(404, 'MOBILE_ASSET_NOT_FOUND', 'Asset not found')
        res.writeHead(200, {
          ...SECURITY_HEADERS,
          'cache-control': 'public, max-age=3600',
          'content-type': asset.type,
          'content-length': asset.bytes.length,
        })
        res.end(method === 'HEAD' ? undefined : asset.bytes)
        return
      }
      if (pathname === '/api/mobile/pair') {
        if (method !== 'POST') throw mobileError(405, 'MOBILE_METHOD_NOT_ALLOWED', 'Use POST')
        if (sourceRejected(req)) throw mobileError(403, 'MOBILE_SOURCE_DENIED', 'Cross-site requests are not allowed')
        const body = await readJson(req)
        const paired = await mobile.devices.pair(body.code, body.deviceName, { remote: req.socket.remoteAddress ?? 'unknown' })
        json(res, 200, { ok: true, device: paired.device }, { 'set-cookie': setCookie(paired.token) })
        return
      }
      if (pathname === '/api/mobile/session') {
        if (method !== 'GET') throw mobileError(405, 'MOBILE_METHOD_NOT_ALLOWED', 'Use GET')
        const authenticated = await ensureManagementSession(req, { touch: false })
        if (!authenticated) {
          json(res, 200, { authenticated: false, gateway: true }, { 'set-cookie': clearCookie() })
          return
        }
        json(res, 200, { authenticated: true, device: authenticated.device, gateway: true })
        return
      }
      if (pathname === '/api/mobile/logout') {
        if (method !== 'POST') throw mobileError(405, 'MOBILE_METHOD_NOT_ALLOWED', 'Use POST')
        if (sourceRejected(req)) throw mobileError(403, 'MOBILE_SOURCE_DENIED', 'Cross-site requests are not allowed')
        await readJson(req).catch(() => ({}))
        const token = deviceCookie(req)
        if (token) {
          const device = await mobile.devices.authenticate(token, { touch: false })
          if (device) {
            await mobile.devices.revoke(device.id)
            const record = mobileSessions.get(device.id)
            if (record) management.revokeMobileSessions?.(device.id)
            mobileSessions.delete(device.id)
          }
        }
        json(res, 200, { ok: true }, { 'set-cookie': clearCookie() })
        return
      }
      const wantsManagement = managementAllowed(pathname)
      const wantsClassic = classicAllowed(pathname)
      if (!wantsManagement && !wantsClassic) throw mobileError(404, 'MOBILE_NOT_FOUND', 'Mobile gateway endpoint not found')
      if (sourceRejected(req)) throw mobileError(403, 'MOBILE_SOURCE_DENIED', 'Cross-site requests are not allowed')
      const authenticated = await ensureManagementSession(req)
      if (!authenticated) {
        if (wantsManagement) throw mobileError(401, 'MOBILE_UNAUTHENTICATED', 'Pair this device before using the mobile console')
        res.writeHead(302, { ...SECURITY_HEADERS, location: '/mobile', 'cache-control': 'no-store' })
        res.end()
        return
      }
      const origin = safeOrigin(info)
      if (!origin) throw mobileError(503, 'MOBILE_GATEWAY_NOT_READY', 'The management service address is not available')
      const cookieName = authenticated.record.cookieName
      rewriteHeaders(req, { managementCookie: `${cookieName}=${authenticated.record.id}`, origin })
      const pathRewrite = wantsClassic ? `/${url.search}` : undefined
      if (wantsClassic) req.url = pathRewrite
      const originalWriteHead = res.writeHead.bind(res)
      res.writeHead = (statusCode, headers = {}) => {
        const incoming = typeof headers === 'string' ? {} : { ...headers }
        const merged = { ...SECURITY_HEADERS, ...incoming }
        if (wantsClassic && String(merged['content-type'] ?? '').includes('text/html')) {
          merged['content-security-policy'] = String(merged['content-security-policy'] ?? SECURITY_HEADERS['content-security-policy'])
            .replace(/frame-ancestors\s+[^;]+/i, "frame-ancestors 'self'")
          merged['x-frame-options'] = 'SAMEORIGIN'
        }
        return originalWriteHead(statusCode, merged)
      }
      const handled = await management.handleRequest(req, res)
      if (!handled && !res.writableEnded) throw mobileError(404, 'MOBILE_NOT_FOUND', 'Management endpoint not found')
    } catch (error) {
      if (!res.headersSent && !res.writableEnded) fail(res, error)
      else if (!res.writableEnded) res.end()
    }
  })
  let listening = false
  const sockets = new Set()
  server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  return {
    server,
    host,
    get port() { return listening ? server.address()?.port ?? null : null },
    async start() {
      if (listening) return this
      await new Promise((resolve, reject) => {
        server.once('error', reject)
        server.listen(port, host, () => { server.removeListener('error', reject); resolve() })
      })
      listening = true
      return this
    },
    addresses() { return rankLanAddresses(os.networkInterfaces()) },
    baseUrls() {
      const actual = this.port
      if (!actual) return []
      return this.addresses().map(address => `http://${address}:${actual}/mobile`)
    },
    revokeDevice(id) {
      mobileSessions.delete(id)
      management.revokeMobileSessions?.(id)
    },
    async close() {
      if (!listening) return
      listening = false
      for (const socket of sockets) socket.destroy()
      sockets.clear()
      await new Promise(resolve => server.close(() => resolve()))
    },
  }
}
