/** Offline-only fake QQ. RFC6455 framing is original test code; no ws dependency. */
import http from 'node:http'
import { createHash, randomBytes } from 'node:crypto'
import { MINIMAL_INTENTS } from '../normalize.mjs'

const hash = (algorithm, bytes) => createHash(algorithm).update(bytes).digest('hex')
function frame(bytes, opcode = 1) {
  const data = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes), prefix = data.length < 126 ? Buffer.alloc(2) : data.length < 65536 ? Buffer.alloc(4) : Buffer.alloc(10)
  prefix[0] = 0x80 | opcode
  if (data.length < 126) prefix[1] = data.length
  else if (data.length < 65536) { prefix[1] = 126; prefix.writeUInt16BE(data.length, 2) }
  else { prefix[1] = 127; prefix.writeBigUInt64BE(BigInt(data.length), 2) }
  return Buffer.concat([prefix, data])
}
function wsPeer(socket, onMessage) {
  let pending = Buffer.alloc(0)
  const peer = {
    closed: false,
    send(value) { if (!socket.destroyed) socket.write(frame(JSON.stringify(value))) },
    close(code = 1000) { if (peer.closed) return; peer.closed = true; const codeBytes = Buffer.alloc(2); codeBytes.writeUInt16BE(code); socket.end(frame(codeBytes, 8)) },
    destroy() { peer.closed = true; socket.destroy() },
  }
  socket.on('error', () => {})
  socket.on('close', () => { peer.closed = true })
  socket.on('data', bytes => {
    pending = Buffer.concat([pending, bytes])
    while (pending.length >= 2) {
      const opcode = pending[0] & 15, masked = (pending[1] & 128) !== 0
      let length = pending[1] & 127, offset = 2
      if (length === 126) { if (pending.length < 4) return; length = pending.readUInt16BE(2); offset = 4 }
      else if (length === 127) { if (pending.length < 10) return; const big = pending.readBigUInt64BE(2); if (big > 1024n * 1024n) { peer.close(1009); return }; length = Number(big); offset = 10 }
      if (!masked || !(pending[0] & 128) || length > 1024 * 1024) { peer.close(1002); return }
      if (pending.length < offset + 4 + length) return
      const mask = pending.subarray(offset, offset + 4); offset += 4
      const payload = Buffer.from(pending.subarray(offset, offset + length))
      for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i % 4]
      pending = pending.subarray(offset + length)
      if (opcode === 8) { peer.close(); return }
      if (opcode === 9) { socket.write(frame(payload, 10)); continue }
      if (opcode !== 1) { peer.close(1003); return }
      try { onMessage(JSON.parse(payload.toString('utf8')), peer) } catch { peer.close(1002) }
    }
  })
  return peer
}
async function bodyOf(request) {
  const chunks = []; let size = 0
  for await (const chunk of request) { size += chunk.length; if (size > 32 * 1024 * 1024) throw new Error('sim body too large'); chunks.push(chunk) }
  return Buffer.concat(chunks)
}

export async function createQqSimulator({ clock = Date.now, heartbeatInterval = 40, remaining = 100, shards = 1, maxConcurrency = 1, blockSize = 1024 * 1024 } = {}) {
  const sockets = new Set(), peers = new Set(), events = [], inbound = new Map(), dedup = new Set(), streams = new Map(), uploads = new Map(), files = new Map(), faults = new Map()
  const records = { requests: [], ws: [], sends: [], fileUploads: [], partFinishes: [], puts: [], authFailures: 0 }
  let origin, sequence = 0, session = `session-${randomBytes(4).toString('hex')}`, tokenVersion = 0, tokenCalls = 0, ack = true, invalidResume = false, closed = false
  const fakeApp = 'synthetic-bot-app', fakeSecret = 'SIMULATOR_ONLY_NOT_A_REAL_SECRET'
  const replyJson = (response, status, value, headers = {}) => { response.writeHead(status, { 'content-type': 'application/json', ...headers }); response.end(JSON.stringify(value)) }
  function failNext(path, fault) { const list = faults.get(path) ?? []; list.push(fault); faults.set(path, list) }
  const server = http.createServer(async (request, response) => {
    try {
      const url = new URL(request.url, origin), path = url.pathname, bytes = await bodyOf(request)
      let body = {}
      if (bytes.length && request.method !== 'PUT') { try { body = JSON.parse(bytes.toString('utf8')) } catch { return replyJson(response, 400, { code: 1 }) } }
      // Records deliberately exclude credentials/authorization, even though all data is synthetic.
      records.requests.push({ method: request.method, path })
      const fault = faults.get(path)?.shift()
      if (fault && !fault.afterAccept) {
        if (fault.drop) { response.destroy(); return }
        return replyJson(response, fault.status ?? 200, fault.body ?? { code: fault.code ?? 100001 }, fault.retryAfter ? { 'retry-after': String(fault.retryAfter) } : {})
      }
      if (path === '/app/getAppAccessToken') {
        tokenCalls++
        if (body.appId !== fakeApp || body.clientSecret !== fakeSecret) return replyJson(response, 200, { code: 100016 })
        tokenVersion++
        return replyJson(response, 200, { access_token: `sim-access-${tokenVersion}`, expires_in: '7200' })
      }
      if (path.startsWith('/media/')) {
        const item = files.get(path)
        if (!item) return replyJson(response, 404, { code: 1 })
        if (item.redirect) { response.writeHead(302, { location: item.redirect }); response.end(); return }
        response.writeHead(200, { 'content-type': item.mime, 'content-length': item.bytes.length }); response.end(item.bytes); return
      }
      if (request.method === 'PUT' && path.startsWith('/put/')) {
        const [, , uploadId, index] = path.split('/'), upload = uploads.get(uploadId)
        if (!upload) return replyJson(response, 400, { code: 1 })
        upload.parts.set(Number(index), bytes); records.puts.push({ uploadId, index: Number(index), size: bytes.length })
        response.writeHead(200); response.end(); return
      }
      if (request.headers.authorization !== `QQBot sim-access-${tokenVersion}`) { records.authFailures++; return replyJson(response, 401, { code: 11244 }) }
      if (path === '/gateway/bot') return replyJson(response, 200, { url: origin.replace('http:', 'ws:') + '/gateway', shards, session_start_limit: { total: 100, remaining, reset_after: 60_000, max_concurrency: maxConcurrency } })
      const route = /^\/v2\/(users|groups)\/([^/]+)\/(messages|stream_messages|files|upload_prepare|upload_part_finish)$/.exec(path)
      const guild = /^\/(channels|dms)\/([^/]+)\/messages$/.exec(path)
      if (!route && !guild) return replyJson(response, 404, { code: 1 })
      const scene = route ? route[1] === 'users' ? 'c2c' : 'group' : guild[1] === 'channels' ? 'guild-channel' : 'guild-dm'
      const target = decodeURIComponent((route ?? guild)[2]), action = route?.[3] ?? 'messages'
      if (action === 'upload_prepare') {
        const uploadId = `upload-${uploads.size + 1}`, parts = Array.from({ length: Math.ceil(body.file_size / blockSize) }, (_, i) => ({ index: i + 1, presigned_url: `${origin}/put/${uploadId}/${i + 1}` }))
        uploads.set(uploadId, { body, scene, target, parts: new Map(), finished: new Set() })
        return replyJson(response, 200, { upload_id: uploadId, block_size: blockSize, concurrency: 4, parts })
      }
      if (action === 'upload_part_finish') {
        const upload = uploads.get(body.upload_id), part = upload?.parts.get(body.part_index)
        if (!part || hash('md5', part) !== body.md5 || part.length !== body.block_size) return replyJson(response, 400, { code: 2 })
        upload.finished.add(body.part_index); records.partFinishes.push(body); return replyJson(response, 200, {})
      }
      if (action === 'files') {
        if (body.srv_send_msg !== false) return replyJson(response, 400, { code: 3 })
        let fileBytes
        if (body.upload_id) {
          const upload = uploads.get(body.upload_id)
          if (!upload || upload.scene !== scene || upload.target !== target || upload.finished.size !== upload.parts.size) return replyJson(response, 400, { code: 4 })
          fileBytes = Buffer.concat([...upload.parts.entries()].sort((a, b) => a[0] - b[0]).map(([, value]) => value))
          if (fileBytes.length !== upload.body.file_size || hash('md5', fileBytes) !== upload.body.md5 || hash('sha1', fileBytes) !== upload.body.sha1 || hash('md5', fileBytes.subarray(0, 10_002_432)) !== upload.body.md5_10m) return replyJson(response, 400, { code: 5 })
        } else { fileBytes = Buffer.from(body.file_data ?? '', 'base64'); if (!fileBytes.length || fileBytes.length > 5 * 1024 * 1024) return replyJson(response, 400, { code: 6 }) }
        const info = `sim-file-${records.fileUploads.length + 1}`
        records.fileUploads.push({ scene, target, bytes: fileBytes.length, info, chunked: Boolean(body.upload_id) })
        return replyJson(response, 200, { file_info: info, file_uuid: info, ttl: 60 })
      }
      const source = [...inbound.values()].find(event => event.d.id === body.msg_id || event.id === body.event_id)
      if (!source || !Number.isInteger(body.msg_seq) || body.msg_seq < 1 || (body.msg_id && body.event_id)) return replyJson(response, 400, { code: 304061 })
      const sourceScene = source.t.startsWith('GROUP') ? 'group' : source.t === 'AT_MESSAGE_CREATE' || source.t === 'DIRECT_MESSAGE_CREATE' ? 'guild' : 'c2c'
      if (clock() - Date.parse(source.d.timestamp) >= (sourceScene === 'guild' ? 300_000 : 3_600_000)) return replyJson(response, 200, { err_code: 304103 })
      if (action === 'stream_messages') {
        if (scene !== 'c2c') return replyJson(response, 403, { code: 1 })
        const streamId = body.stream_msg_id ?? `stream-${streams.size + 1}`, stream = streams.get(streamId) ?? { index: 0, content: '', seq: body.msg_seq }
        if (body.index !== stream.index || stream.seq !== body.msg_seq) return replyJson(response, 400, { code: 304061 })
        if (body.input_mode === 'replace' && !body.content_raw.startsWith(stream.content)) return replyJson(response, 200, { err_code: 40007 })
        stream.content = body.input_mode === 'replace' ? body.content_raw : stream.content + body.content_raw
        stream.index++; stream.final = body.input_state === 10; streams.set(streamId, stream)
        records.sends.push({ scene, target, body, resultId: streamId })
        if (fault?.afterAccept) { response.destroy(); return }
        return replyJson(response, 200, { id: streamId })
      }
      const key = `${source.d.id}/${body.msg_seq}`
      if (dedup.has(key)) return replyJson(response, 200, { err_code: 40034003 })
      const cap = sourceScene === 'c2c' ? 4 : sourceScene === 'group' ? 5 : 5
      if (body.msg_seq > cap) return replyJson(response, 200, { err_code: 304104 })
      if (body.msg_type === 2 && (body.content || !body.markdown?.content)) return replyJson(response, 400, { code: 304061 })
      if (body.msg_type === 7 && !records.fileUploads.some(file => file.info === body.media?.file_info && file.scene === scene && file.target === target)) return replyJson(response, 400, { code: 304080 })
      dedup.add(key)
      const resultId = `reply-${records.sends.length + 1}`
      records.sends.push({ scene, target, body, resultId })
      if (fault?.afterAccept) { response.destroy(); return }
      return replyJson(response, 200, fault?.body ?? { id: resultId, timestamp: new Date(clock()).toISOString() })
    } catch { if (!response.destroyed) replyJson(response, 500, { code: 50001 }) }
  })
  server.on('connection', socket => { sockets.add(socket); socket.on('close', () => sockets.delete(socket)) })
  server.on('upgrade', (request, socket) => {
    if (request.url !== '/gateway' || request.headers.upgrade?.toLowerCase() !== 'websocket' || !request.headers['sec-websocket-key']) { socket.destroy(); return }
    const accept = hash('sha1', `${request.headers['sec-websocket-key']}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${Buffer.from(accept, 'hex').toString('base64')}\r\n\r\n`)
    const peer = wsPeer(socket, (message, self) => {
      records.ws.push(message.op === 2 || message.op === 6 ? { op: message.op, d: { ...message.d, token: '***' } } : message)
      if (message.op === 1) { if (ack) self.send({ op: 11, d: null }); return }
      if (message.op === 2) {
        if (remaining <= 0 || message.d?.token !== `QQBot sim-access-${tokenVersion}` || ![MINIMAL_INTENTS, MINIMAL_INTENTS | (1 << 12)].includes(message.d?.intents)) { self.close(4014); return }
        remaining--
        self.send({ op: 0, t: 'READY', s: ++sequence, d: { session_id: session, user: { id: 'sim-bot-id' } } }); return
      }
      if (message.op === 6) {
        if (invalidResume || message.d?.session_id !== session) { self.send({ op: 9, d: false }); return }
        for (const event of events.filter(event => event.s >= (message.d.seq ?? 0))) self.send(event) // Replay cursor too, to exercise dedup.
        self.send({ op: 0, t: 'RESUMED', s: ++sequence, d: {} })
      }
    })
    peers.add(peer); socket.on('close', () => peers.delete(peer))
    peer.send({ op: 10, d: { heartbeat_interval: heartbeatInterval } })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${server.address().port}`
  return {
    origin, records, fakeCredentials: { appId: fakeApp, clientSecret: fakeSecret },
    tokenCalls: () => tokenCalls, streams, uploads, failNext,
    tokenExpired() { tokenVersion++ }, setAck(value) { ack = value }, setInvalidResume(value) { invalidResume = value },
    inject(type, data, { duplicate = false, id } = {}) {
      const event = { op: 0, t: type, d: data, s: ++sequence, id: id ?? `event-${sequence}` }
      events.push(event); if (data.id) inbound.set(`${type}/${data.id}`, event)
      for (const peer of peers) { peer.send(event); if (duplicate) peer.send(event) }
      return event
    },
    reconnect() { for (const peer of peers) peer.send({ op: 7, d: null }) },
    invalidSession(resumable = false) { if (!resumable) session = `session-${randomBytes(4).toString('hex')}`; for (const peer of peers) peer.send({ op: 9, d: resumable }) },
    disconnect() { for (const peer of peers) peer.destroy() },
    serverHeartbeat() { for (const peer of peers) peer.send({ op: 1, d: null }) },
    addMedia(name, bytes, mime, redirect = null) { const route = `/media/${encodeURIComponent(name)}`; files.set(route, { bytes, mime, redirect }); return `${origin}${route}` },
    async close() { if (closed) return; closed = true; for (const peer of peers) peer.destroy(); for (const socket of sockets) socket.destroy(); await new Promise(resolve => server.close(resolve)) },
  }
}
