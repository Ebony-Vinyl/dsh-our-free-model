import http from 'node:http'
import { randomBytes, timingSafeEqual } from 'node:crypto'
import { boundedBytes, loopbackUrl } from './transport.mjs'
import { mediaFail } from './errors.mjs'

const equal = (a, b) => typeof a === 'string' && Buffer.byteLength(a) === Buffer.byteLength(b) && timingSafeEqual(Buffer.from(a), Buffer.from(b))
const allowed = (engine, method, pathname) => engine === 'comfyui'
  ? method === 'GET' && /^(?:\/object_info|\/system_stats|\/queue|\/history\/[a-zA-Z0-9_-]+|\/view)$/.test(pathname)
    || method === 'POST' && /^(?:\/prompt|\/queue|\/interrupt|\/upload\/image)$/.test(pathname)
  : method === 'GET' && /^(?:\/sdcpp\/v1\/(?:capabilities|recipes|model-files|models\/status|jobs\/[a-zA-Z0-9_-]+)|\/sdapi\/v1\/(?:options|sd-models|upscalers|samplers))$/.test(pathname)
    || method === 'POST' && /^(?:\/sdcpp\/v1\/(?:img_gen|vid_gen|jobs\/[a-zA-Z0-9_-]+\/cancel)|\/sdapi\/v1\/extra-single-image)$/.test(pathname)

/** Protects the proxy, not the unauthenticated raw sidecar against same-user apps. */
export async function createMediaProxy({ engine, target, fetch, headers = {}, maxRequestBytes = 16 * 1024 * 1024, maxResponseBytes = 90 * 1024 * 1024 }) {
  const upstream = loopbackUrl(target), token = randomBytes(32).toString('hex'), sockets = new Set(), controllers = new Set()
  let closed = false
  const server = http.createServer(async (req, res) => {
    res.setHeader('cache-control', 'no-store')
    res.setHeader('x-content-type-options', 'nosniff')
    const controller = new AbortController()
    controllers.add(controller)
    req.once('aborted', () => controller.abort())
    res.once('close', () => { if (!res.writableEnded) controller.abort() })
    try {
      if (!equal(req.headers.authorization, `Bearer ${token}`) || req.headers.origin) { res.writeHead(401).end(); return }
      const url = new URL(req.url, upstream)
      if (url.origin !== upstream.origin || !allowed(engine, req.method, url.pathname)) { res.writeHead(403).end(); return }
      let body
      if (req.method === 'POST') {
        const chunks = []; let count = 0
        for await (const chunk of req) {
          count += chunk.length
          if (count > maxRequestBytes) { res.writeHead(413).end(); return }
          chunks.push(chunk)
        }
        body = Buffer.concat(chunks)
      }
      const response = await fetch(url.href, {
        method: req.method, headers: { ...headers, accept: req.headers.accept ?? 'application/json', ...(body ? { 'content-type': req.headers['content-type'] ?? 'application/json' } : {}) },
        body, signal: AbortSignal.any([controller.signal, AbortSignal.timeout(120000)]), redirect: 'error',
      })
      const bytes = await boundedBytes(response, maxResponseBytes, controller.signal)
      res.writeHead(response.status, { 'content-type': response.headers.get('content-type') ?? 'application/octet-stream', 'content-length': bytes.length }).end(bytes)
    } catch (error) { if (!res.headersSent && !res.destroyed) res.writeHead(error.reason === 'OUTPUT_TOO_LARGE' ? 413 : 502).end() }
    finally { controllers.delete(controller) }
  })
  server.requestTimeout = 120000
  server.headersTimeout = 10000
  server.maxHeadersCount = 30
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
  server.on('upgrade', (req, socket, head) => {
    const protocols = String(req.headers['sec-websocket-protocol'] ?? '').split(',').map(value => value.trim())
    let url
    try { url = new URL(req.url, upstream) } catch { socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); return }
    if (engine !== 'comfyui' || req.headers.origin || url.origin !== upstream.origin || url.pathname !== '/ws' || protocols[0] !== 'ofm-media' || !equal(protocols[1], token)) {
      socket.end('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n'); return
    }
    const request = http.request(url, { headers: { ...headers, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-key': req.headers['sec-websocket-key'], 'sec-websocket-version': '13' } })
    request.on('upgrade', (response, peer, peerHead) => {
      if (closed) { peer.destroy(); socket.destroy(); return }
      sockets.add(peer); peer.once('close', () => sockets.delete(peer))
      const accept = response.headers['sec-websocket-accept']
      if (typeof accept !== 'string' || !/^[A-Za-z0-9+/=]+$/.test(accept)) { peer.destroy(); socket.destroy(); return }
      socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${accept}\r\nSec-WebSocket-Protocol: ofm-media\r\n\r\n`)
      if (head.length) peer.write(head)
      if (peerHead.length) socket.write(peerHead)
      let bytes = 0
      for (const stream of [socket, peer]) {
        stream.on('error', () => { socket.destroy(); peer.destroy() })
        stream.on('close', () => { socket.destroy(); peer.destroy() })
        stream.on('data', chunk => { bytes += chunk.length; if (bytes > 64 * 1024 * 1024) { socket.destroy(); peer.destroy() } })
        stream.setTimeout(120000, () => { socket.destroy(); peer.destroy() })
      }
      socket.pipe(peer); peer.pipe(socket)
    })
    request.on('response', response => { response.resume(); socket.end('HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n') })
    request.on('error', () => socket.destroy())
    request.setTimeout(10000, () => request.destroy())
    socket.once('close', () => request.destroy())
    request.end()
  })
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  const address = server.address()
  if (typeof address !== 'object') mediaFail('ENGINE_NOT_READY')
  const connection = Object.freeze({ baseUrl: `http://127.0.0.1:${address.port}`, headers: { authorization: `Bearer ${token}` }, wsProtocols: ['ofm-media', token], fetch })
  return {
    withConnection(fn) { if (closed) mediaFail('CLOSED'); return fn(connection) },
    async close() {
      if (closed) return
      closed = true
      for (const controller of controllers) controller.abort()
      for (const socket of sockets) socket.destroy()
      await new Promise(resolve => server.close(resolve))
    },
  }
}
