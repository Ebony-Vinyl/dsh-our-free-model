import http from 'node:http'
import http2 from 'node:http2'
import tls from 'node:tls'
import net from 'node:net'
import { createHash, X509Certificate } from 'node:crypto'
import { createGunzip, createInflate, createBrotliDecompress } from 'node:zlib'
import { openTunnel } from '../../egress.js'
import { fail, safeError } from './errors.mjs'

const schemes = new Set(['http:', 'https:', 'socks5:', 'socks5h:'])

// Node's HTTP/1.1 client parser stops at 16 KiB of response headers. Google's
// front-ends send 20–30 KiB of Content-Security-Policy on a single page, so a
// cookie-import request died in the parser before any bytes of the body could be
// read and surfaced as a generic network failure (#1264). Keep a ceiling — an
// unbounded header block is a per-request memory amplification — but one that
// fits real front-ends. Chromium also caps its HTTP/1.x header buffer at 256 KiB.
const MAX_RESPONSE_HEADER_BYTES = 256 * 1024

export function noProxyMatches(target, input = '') {
  const host = target.hostname.replace(/^\[|\]$/g, '').toLowerCase(), port = target.port || (target.protocol === 'https:' ? '443' : '80')
  return String(input).split(',').map(row => row.trim().toLowerCase()).filter(Boolean).some(row => {
    if (row === '*') return true
    let name = row, onlyPort
    if (row.startsWith('[')) { const end = row.indexOf(']'); name = row.slice(1, end); onlyPort = row.slice(end + 1).replace(/^:/, '') || undefined }
    else if ((row.match(/:/g) ?? []).length === 1) [name, onlyPort] = row.split(':')
    if (onlyPort && onlyPort !== port) return false
    name = name.replace(/^\*\./, '').replace(/^\./, '')
    return host === name || (net.isIP(host) === 0 && host.endsWith(`.${name}`))
  })
}

/** Explicit account proxy (including null/direct) wins; NO_PROXY applies to env/system inheritance. */
export function selectProxy(target, network = {}, environment = process.env) {
  let chosen, source = 'direct'
  if (Object.hasOwn(network, 'proxy')) { chosen = network.proxy; source = chosen === null ? 'account-direct' : 'account' }
  else if (!noProxyMatches(target, network.noProxy ?? environment.NO_PROXY ?? environment.no_proxy)) {
    chosen = (target.protocol === 'https:' ? environment.HTTPS_PROXY ?? environment.https_proxy ?? environment.httpsproxy : undefined)
      || environment.HTTP_PROXY || environment.http_proxy || environment.httpproxy || environment.ALL_PROXY || environment.all_proxy || network.systemProxy
    if (chosen) source = chosen === network.systemProxy ? 'system' : 'environment'
  }
  if (!chosen) { if (network.requireProxy) fail('PROXY_REQUIRED'); return { proxy: null, source } }
  let proxy
  try { proxy = new URL(String(chosen)) } catch { fail('INVALID_PROXY') }
  if (!schemes.has(proxy.protocol) || proxy.search || proxy.hash || (proxy.pathname && proxy.pathname !== '/')) fail('INVALID_PROXY')
  return { proxy, source }
}

export function validateNetwork(network) {
  const config = network.tls ?? {}
  if (config.rejectUnauthorized === false || config.insecure === true) fail('TLS_DOWNGRADE_DENIED')
  if (config.ca !== undefined) {
    const list = Array.isArray(config.ca) ? config.ca : [config.ca]
    if (!list.length || list.some(value => !((typeof value === 'string' || value instanceof Uint8Array) && value.length))) fail('INVALID_CA')
    const normalized = list.map(value => typeof value === 'string' ? value : Buffer.from(value))
    config.ca = Array.isArray(config.ca) ? normalized : normalized[0]
  }
  if (network.proxyTls !== undefined) fail('PROXY_TLS_OPTIONS_NOT_READY')
  if (config.pinSha256 !== undefined && !/^[a-f0-9]{64}$/i.test(config.pinSha256)) fail('INVALID_PIN')
  if (config.spkiSha256 !== undefined && !/^[A-Za-z0-9+/]{43}=$/.test(config.spkiSha256)) fail('INVALID_PIN')
  if (network.resolve !== undefined && (!network.resolve || typeof network.resolve !== 'object' || Object.values(network.resolve).some(value => !net.isIP(value)))) fail('INVALID_RESOLVE')
  return network
}

async function dial(target, network, proxy, signal, tracked, httpVersion) {
  const port = target.port || (target.protocol === 'https:' ? '443' : '80')
  const originalHost = target.hostname.replace(/^\[|\]$/g, '')
  const host = network.resolve?.[originalHost] ?? originalHost
  const plain = new URL(`http://${net.isIP(host) === 6 ? `[${host}]` : host}:${port}`)
  const capture = socket => { tracked.add(socket); if (signal.aborted) socket.destroy() }
  // Reuse OFM's audited HTTP CONNECT / SOCKS5(h) dialer. Keep target TLS here
  // so resolve overrides never change SNI/certificate identity or target pins.
  let socket = await openTunnel(plain, proxy ? { kind: 'url', url: proxy } : { kind: 'direct' }, capture)
  if (signal.aborted) { socket.destroy(); throw safeError(null, signal) }
  if (target.protocol === 'https:') {
    const options = network.tls ?? {}
    socket = await new Promise((resolve, reject) => {
      const secured = tls.connect({ socket, ...(net.isIP(originalHost) ? { host: originalHost } : { servername: originalHost }), ALPNProtocols: [httpVersion === '2' ? 'h2' : 'http/1.1'], ...(options.ca === undefined ? {} : { ca: options.ca }) })
      capture(secured)
      // A handshake against a blackholed mirror is the common case for a
      // censored network: the TCP connect succeeds, then the peer never sends
      // ServerHello. `tls.connect` emits neither 'error' nor 'close' for that —
      // it sits in the handshake forever — so aborting the request left this
      // promise unsettled, `readBytes` never returned, and the per-request
      // timeout only aborted a promise nobody was awaiting: one dead mirror hung
      // the whole refresh instead of costing one timeout. Settle on the abort
      // signal and on socket teardown.
      let settled = false
      const settle = (error, value) => {
        if (settled) return
        settled = true
        signal.removeEventListener('abort', onAbort)
        if (error) reject(error); else resolve(value)
      }
      const onAbort = () => { secured.destroy(); settle(safeError(null, signal)) }
      if (signal.aborted) return onAbort()
      signal.addEventListener('abort', onAbort, { once: true })
      secured.once('error', error => settle(error))
      secured.once('close', () => settle(Object.assign(new Error('TLS_HANDSHAKE_CLOSED'), { code: 'TLS_HANDSHAKE_CLOSED' })))
      secured.once('secureConnect', () => {
        try {
          if (httpVersion === '2' && secured.alpnProtocol !== 'h2') fail('HTTP2_REQUIRED')
          const raw = secured.getPeerCertificate().raw
          if (options.pinSha256 && createHash('sha256').update(raw).digest('hex') !== options.pinSha256.toLowerCase()) fail('TLS_PIN_MISMATCH')
          if (options.spkiSha256 && createHash('sha256').update(new X509Certificate(raw).publicKey.export({ type: 'spki', format: 'der' })).digest('base64') !== options.spkiSha256) fail('TLS_PIN_MISMATCH')
          settle(null, secured)
        } catch (error) { secured.destroy(); settle(error) }
      })
    })
  } else if (network.tls?.ca !== undefined || network.tls?.pinSha256 || network.tls?.spkiSha256) {
    socket.destroy(); fail('TLS_REQUIRED')
  }
  return socket
}

export async function openResponse(target, { method, headers, body, network, environment, signal, httpVersion = '1.1' }) {
  const tracked = new Set(), route = selectProxy(target, network, environment)
  let outgoing, incoming, decoded, agent, session, responseHeaders, status
  const close = () => { outgoing?.destroy(); decoded?.destroy(); incoming?.destroy(); session?.destroy(); for (const socket of tracked) socket.destroy(); agent?.destroy() }
  const abort = () => close()
  signal.addEventListener('abort', abort, { once: true })
  try {
    if (signal.aborted) throw safeError(null, signal)
    const socket = await dial(target, network, route.proxy, signal, tracked, httpVersion)
    if (httpVersion === '2') {
      session = http2.connect(target.origin, { createConnection: () => socket })
      session.on('error', () => {})
      responseHeaders = await new Promise((resolve, reject) => {
        session.once('error', reject)
        outgoing = session.request({ ...headers, ':method': method, ':path': `${target.pathname}${target.search}`, ':authority': target.host, 'accept-encoding': headers['accept-encoding'] ?? 'identity' })
        outgoing.once('response', resolve); outgoing.once('error', reject)
        outgoing.once('close', () => reject(new Error('HTTP2_CLOSED_BEFORE_HEADERS')))
        if (signal.aborted) { outgoing.destroy(safeError(null, signal)); return }
        outgoing.end(body)
      })
      status = Number(responseHeaders[':status'])
      responseHeaders = Object.fromEntries(Object.entries(responseHeaders).filter(([key]) => !key.startsWith(':')))
      incoming = outgoing
    } else {
      agent = new http.Agent({ keepAlive: false }); agent.createConnection = () => socket
      incoming = await new Promise((resolve, reject) => {
        outgoing = http.request({
          method, path: `${target.pathname}${target.search}`, agent, maxHeaderSize: MAX_RESPONSE_HEADER_BYTES,
          headers: { ...headers, host: target.host, 'accept-encoding': headers['accept-encoding'] ?? 'identity' },
        })
        outgoing.once('response', resolve); outgoing.once('error', reject)
        if (signal.aborted) { outgoing.destroy(safeError(null, signal)); return }
        outgoing.end(body)
      })
      responseHeaders = incoming.headers; status = incoming.statusCode
    }
    incoming.on('error', () => {})
    const encoding = String(responseHeaders['content-encoding'] ?? 'identity').toLowerCase()
    if (encoding === 'identity') decoded = incoming
    else {
      const factory = { gzip: createGunzip, deflate: createInflate, br: createBrotliDecompress }[encoding]
      if (!factory) fail('UNSUPPORTED_CONTENT_ENCODING')
      decoded = factory()
      decoded.on('error', () => {})
      incoming.once('error', error => decoded.destroy(error))
      incoming.pipe(decoded)
    }
    return { status, headers: responseHeaders, bytes: decoded, route: { proxied: !!route.proxy, source: route.source, httpVersion }, close() { signal.removeEventListener('abort', abort); close() } }
  } catch (error) { signal.removeEventListener('abort', abort); close(); throw safeError(error, signal) }
}
