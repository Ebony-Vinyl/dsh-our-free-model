import { createHash } from 'node:crypto'
import https from 'node:https'
import { lookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { inflateSync } from 'node:zlib'
import { ConnectorError, reject } from '../contracts.mjs'
import { boundedRetry } from './api.mjs'
import { sceneRoute } from './outbound.mjs'
import { digest } from './util.mjs'

const MB = 1024 * 1024
export const MEDIA_LIMITS = Object.freeze({ image: 8 * MB, voice: 4 * MB, video: 20 * MB, file: 8 * MB, pixels: 20_000_000, durationSeconds: 120, memoryBytes: 32 * MB })
function crc32(bytes) {
  let crc = 0xffffffff
  for (const byte of bytes) { crc ^= byte; for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0) }
  return (crc ^ 0xffffffff) >>> 0
}
export function validatePng(data, width, height) {
  const compressed = [], header = data.subarray(16, 29)
  const depth = header[8], color = header[9], channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[color]
  if (![1, 2, 4, 8, 16].includes(depth) || !channels || header[10] || header[11] || header[12]) reject('MEDIA_FORMAT')
  // Bound decompression independently of the compressed byte/pixel cap.
  const rowBytes = Math.ceil(width * channels * depth / 8), expected = (rowBytes + 1) * height
  if (expected > 64 * MB) reject('MEDIA_SIZE')
  let offset = 8, ended = false, chunks = 0
  while (offset + 12 <= data.length) {
    const size = data.readUInt32BE(offset), kind = data.toString('ascii', offset + 4, offset + 8)
    if (++chunks > 256 || offset + 12 + size > data.length || crc32(data.subarray(offset + 4, offset + 8 + size)) !== data.readUInt32BE(offset + 8 + size)) reject('MEDIA_FORMAT')
    if (kind === 'IDAT') compressed.push(data.subarray(offset + 8, offset + 8 + size))
    if (kind === 'IEND') { if (size !== 0 || offset + 12 !== data.length) reject('MEDIA_FORMAT'); ended = true; break }
    offset += 12 + size
  }
  if (!ended || !compressed.length) reject('MEDIA_FORMAT')
  let raw
  try { raw = inflateSync(Buffer.concat(compressed), { maxOutputLength: expected }) } catch { reject('MEDIA_FORMAT') }
  if (raw.length !== expected) reject('MEDIA_FORMAT')
  for (let row = 0; row < height; row++) if (raw[row * (rowBytes + 1)] > 4) reject('MEDIA_FORMAT')
}
export function publicAddress(address) {
  if (isIP(address) === 4) {
    const [a, b, c] = address.split('.').map(Number)
    return !(a === 0 || a === 10 || a === 127 || a >= 224 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 168 || b === 0 || (b === 2)))
      || (a === 198 && (b === 18 || b === 19 || b === 51)) || (a === 203 && b === 0 && c === 113))
  }
  if (isIP(address) === 6) {
    const normalized = address.toLowerCase()
    // Only global-unicast 2000::/3; exclude mapped, ULA, local, metadata and documentation ranges.
    return /^[23][0-9a-f]{0,3}:/.test(normalized) && !normalized.startsWith('2001:db8:') && !normalized.startsWith('2001:0:')
  }
  return false
}
export function mediaUrl(value, approvedHosts) {
  let url
  try { url = new URL(value) } catch { reject('MEDIA_HOST') }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || (url.port && url.port !== '443') || !approvedHosts.includes(url.hostname.toLowerCase())) reject('MEDIA_HOST')
  return url
}
/** Pure HTTPS, no redirects, fresh socket, DNS results pinned into lookup before connect. */
export async function pinnedHttps(url, { method = 'GET', body, maxBytes = 8 * MB, signal, resolve = lookup, request = https.request } = {}) {
  signal?.throwIfAborted()
  const records = isIP(url.hostname) ? [{ address: url.hostname, family: isIP(url.hostname) }] : await resolve(url.hostname, { all: true, verbatim: true })
  if (!records.length || records.some(record => !publicAddress(record.address))) reject('MEDIA_HOST')
  return new Promise((resolvePromise, rejectPromise) => {
    const outgoing = request(url, { method, agent: false, signal, timeout: 20_000,
      // No second DNS resolution: even a rebinding name can only connect to these vetted addresses.
      lookup: (_host, options, callback) => options.all ? callback(null, records) : callback(null, records[0].address, records[0].family),
      headers: body ? { 'content-type': 'application/octet-stream', 'content-length': body.byteLength } : {},
    }, response => {
      if (response.statusCode < 200 || response.statusCode >= 300) {
        response.destroy(); rejectPromise(new ConnectorError(response.statusCode === 429 ? 'RATE_LIMITED' : 'MEDIA_HOST')); return
      }
      if (Number(response.headers['content-length']) > maxBytes) { response.destroy(); rejectPromise(new ConnectorError('MEDIA_SIZE')); return }
      const chunks = []; let total = 0
      response.on('data', chunk => {
        total += chunk.length
        if (total > maxBytes) { response.destroy(new ConnectorError('MEDIA_SIZE')); return }
        chunks.push(chunk)
      })
      response.on('error', error => rejectPromise(error instanceof ConnectorError ? error : new ConnectorError('TRANSPORT')))
      response.on('end', () => resolvePromise({ bytes: Buffer.concat(chunks), mime: String(response.headers['content-type'] ?? '').split(';')[0].toLowerCase() }))
    })
    outgoing.on('timeout', () => outgoing.destroy(new ConnectorError('TRANSPORT')))
    outgoing.on('error', error => rejectPromise(error instanceof ConnectorError ? error : new ConnectorError(signal?.aborted ? 'CANCELLED' : 'TRANSPORT')))
    outgoing.end(body)
  })
}

export function inspectMedia(bytes, type, mime, limits = MEDIA_LIMITS) {
  const data = Buffer.from(bytes)
  if (!data.length || data.length > (limits[type] ?? 0)) reject('MEDIA_SIZE')
  if (type === 'image') {
    let width, height, detected
    if (data.length >= 33 && data.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && data.toString('ascii', 12, 16) === 'IHDR') {
      width = data.readUInt32BE(16); height = data.readUInt32BE(20); detected = 'image/png'
    } else if (data.length >= 12 && data[0] === 255 && data[1] === 216 && data.at(-2) === 255 && data.at(-1) === 217) {
      let offset = 2
      while (offset + 4 < data.length) {
        if (data[offset] !== 255) break
        const marker = data[offset + 1], length = data.readUInt16BE(offset + 2)
        if (length < 2 || offset + 2 + length > data.length) reject('MEDIA_FORMAT')
        if ([192, 193, 194].includes(marker) && length >= 8) { height = data.readUInt16BE(offset + 5); width = data.readUInt16BE(offset + 7); detected = 'image/jpeg'; break }
        offset += 2 + length
      }
    }
    if (!detected || (mime && mime !== detected)) reject('MEDIA_FORMAT')
    if (!width || !height || width * height > limits.pixels) reject('MEDIA_SIZE')
    if (detected === 'image/png') validatePng(data, width, height)
    return { mime: detected, width, height }
  }
  if (type === 'voice') {
    if (mime === 'audio/wav' || mime === 'audio/x-wav') {
      if (data.length < 44 || data.toString('ascii', 0, 4) !== 'RIFF' || data.toString('ascii', 8, 12) !== 'WAVE' || data.readUInt32LE(4) + 8 > data.length) reject('MEDIA_FORMAT')
      let offset = 12, byteRate, pcm = false, size = null
      while (offset + 8 <= data.length) {
        const name = data.toString('ascii', offset, offset + 4), count = data.readUInt32LE(offset + 4)
        if (offset + 8 + count > data.length) reject('MEDIA_FORMAT')
        if (name === 'fmt ' && count >= 16) {
          const codec = data.readUInt16LE(offset + 8), channels = data.readUInt16LE(offset + 10), rate = data.readUInt32LE(offset + 12), bits = data.readUInt16LE(offset + 22)
          byteRate = data.readUInt32LE(offset + 16)
          pcm = codec === 1 && [1, 2].includes(channels) && rate >= 8000 && rate <= 96000 && bits === 16 && byteRate === rate * channels * 2
        }
        if (name === 'data') size = count
        offset += 8 + count + count % 2
      }
      if (!pcm || !size || !byteRate) reject('MEDIA_FORMAT')
      const durationSeconds = size / byteRate
      if (durationSeconds > limits.durationSeconds) reject('MEDIA_SIZE')
      return { mime: 'audio/wav', durationSeconds }
    }
    if (mime === 'audio/mpeg' || mime === 'audio/mp3') {
      let offset = 0
      if (data.toString('ascii', 0, 3) === 'ID3' && data.length >= 10) {
        if ([...data.subarray(6, 10)].some(value => value > 127)) reject('MEDIA_FORMAT')
        offset = 10 + ((data[6] << 21) | (data[7] << 14) | (data[8] << 7) | data[9])
      }
      let durationSeconds = 0, frames = 0
      while (offset + 4 <= data.length) {
        if (data.toString('ascii', offset, offset + 3) === 'TAG' && data.length - offset === 128) { offset = data.length; break }
        const a = data[offset + 1], b = data[offset + 2], version = (a >> 3) & 3, layer = (a >> 1) & 3
        if (data[offset] !== 255 || (a & 0xe0) !== 0xe0 || version === 1 || layer !== 1 || ((b >> 2) & 3) === 3) reject('MEDIA_FORMAT')
        const bitrates = version === 3 ? [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320] : [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160]
        const bitrate = bitrates[b >> 4], sampleRate = [44100, 48000, 32000][(b >> 2) & 3] / (version === 3 ? 1 : version === 2 ? 2 : 4)
        if (!bitrate) reject('MEDIA_FORMAT')
        const length = Math.floor((version === 3 ? 144000 : 72000) * bitrate / sampleRate) + ((b >> 1) & 1)
        if (length < 4 || offset + length > data.length) reject('MEDIA_FORMAT')
        durationSeconds += (version === 3 ? 1152 : 576) / sampleRate
        if (durationSeconds > limits.durationSeconds) reject('MEDIA_SIZE')
        offset += length; frames++
      }
      if (!frames || offset !== data.length) reject('MEDIA_FORMAT')
      return { mime: 'audio/mpeg', durationSeconds }
    }
    reject('MEDIA_FORMAT') // No SILK codec is bundled or invoked.
  }
  if (type === 'video') {
    if (mime !== 'video/mp4' || data.length < 16 || data.toString('ascii', 4, 8) !== 'ftyp') reject('MEDIA_FORMAT')
    return { mime }
  }
  if (type === 'file') return { mime: 'application/octet-stream' }
  reject('MEDIA_FORMAT')
}

export function createMediaFetcher({ approvedHosts = [], requestPinned, limits = MEDIA_LIMITS }) {
  let reserved = 0
  return {
    async download(part, { event, signal } = {}) {
      if (!requestPinned) reject('MEDIA_UNAVAILABLE')
      if (!['image', 'voice'].includes(part.type)) reject('UNSUPPORTED')
      // Exact signed URL must have appeared on this event; never accept an IM-supplied URL.
      if (!event.parts.some(candidate => candidate.url === part.url && candidate.type === part.type)) reject('MEDIA_HOST')
      const url = mediaUrl(part.url, approvedHosts), limit = limits[part.type]
      if (part.size !== null && part.size !== undefined && (!Number.isSafeInteger(part.size) || part.size > limit || part.size < 0)) reject('MEDIA_SIZE')
      if (reserved + limit > limits.memoryBytes) reject('MEDIA_QUOTA')
      reserved += limit
      try {
        signal?.throwIfAborted()
        const result = await requestPinned(url, { maxBytes: limit, signal })
        signal?.throwIfAborted()
        const meta = inspectMedia(result.bytes, part.type, part.mime || result.mime, limits)
        if (result.mime && ![meta.mime, 'application/octet-stream', 'audio/x-wav'].includes(result.mime)) reject('MEDIA_FORMAT')
        return { bytes: result.bytes, ...meta }
      } finally { reserved -= limit }
    },
  }
}

export function createMediaUploader({ api, journal, limiter, botId, requestPinned, approvedUploadHosts = [], clock = Date.now, timers, limits = MEDIA_LIMITS, maxPartConcurrency = 2 }) {
  const flights = new Map(), fileTypes = { image: 1, video: 2, voice: 3, file: 4 }
  function validate(message) {
    if (!(message.bytes instanceof Uint8Array)) reject('MEDIA_FORMAT')
    if (message.name && (!/^[a-zA-Z0-9][a-zA-Z0-9._ -]{0,99}$/.test(message.name) || message.name.includes('..'))) reject('MEDIA_FORMAT')
    const inspected = inspectMedia(message.bytes, message.type, message.mime, limits)
    if (message.maxDurationSeconds && inspected.durationSeconds > message.maxDurationSeconds) reject('MEDIA_SIZE')
    return inspected
  }
  async function upload(event, message, { signal } = {}) {
    validate(message)
    if (!['c2c', 'group'].includes(event.scene)) reject('UNSUPPORTED')
    const bytes = Buffer.from(message.bytes), key = digest([botId(), event.scene, event.conversationId, message.type, digest(bytes)])
    const cached = journal.read().media[key]
    if (cached && cached.expiresAt > clock()) return { file_info: cached.fileInfo }
    if (flights.has(key)) return flights.get(key)
    const task = (async () => {
      const type = fileTypes[message.type], route = suffix => sceneRoute(event, suffix)
      async function call(suffix, body) {
        await limiter.acquire({ scene: event.scene, target: event.conversationId, endpoint: suffix, deadline: event.replyDeadline, signal })
        return boundedRetry(() => api.request('POST', route(suffix), body, { signal }), { signal, clock, timers, deadline: event.replyDeadline })
      }
      let result
      if (bytes.length <= 5 * MB) result = await call('files', { file_type: type, file_data: bytes.toString('base64'), srv_send_msg: false })
      else {
        if (!requestPinned) reject('MEDIA_UNAVAILABLE')
        const hash = (algorithm, value) => createHash(algorithm).update(value).digest('hex')
        const prepare = await call('upload_prepare', { file_type: type, file_name: message.name ?? `ofm.${message.type === 'image' ? 'png' : message.type === 'voice' ? 'wav' : 'bin'}`,
          file_size: bytes.length, md5: hash('md5', bytes), sha1: hash('sha1', bytes), md5_10m: hash('md5', bytes.subarray(0, 10_002_432)) })
        const { upload_id: uploadId, block_size: blockSize, parts } = prepare
        if (typeof uploadId !== 'string' || uploadId.length > 512 || !Number.isSafeInteger(blockSize) || blockSize <= 0 || blockSize > 32 * MB
          || !Array.isArray(parts) || parts.length !== Math.ceil(bytes.length / blockSize) || parts.length > 128
          || new Set(parts.map(part => part.index)).size !== parts.length || parts.some(part => !Number.isSafeInteger(part.index) || part.index < 1 || part.index > parts.length)) reject('GATEWAY_PROTOCOL')
        const concurrency = Math.max(1, Math.min(maxPartConcurrency, Number.isSafeInteger(prepare.concurrency) ? prepare.concurrency : 1, 10))
        let next = 0
        await Promise.all(Array.from({ length: concurrency }, async () => {
          while (next < parts.length) {
            const part = parts[next++], offset = (part.index - 1) * blockSize, chunk = bytes.subarray(offset, Math.min(bytes.length, offset + blockSize))
            const url = mediaUrl(part.presigned_url, approvedUploadHosts)
            await requestPinned(url, { method: 'PUT', body: chunk, maxBytes: 64 * 1024, signal })
            await call('upload_part_finish', { upload_id: uploadId, part_index: part.index, block_size: chunk.length, md5: hash('md5', chunk) })
          }
        }))
        result = await call('files', { upload_id: uploadId, srv_send_msg: false })
      }
      const ttl = Number(result.ttl)
      if (typeof result.file_info !== 'string' || !result.file_info || result.file_info.length > 32 * 1024 || !Number.isFinite(ttl) || ttl < 0) reject('GATEWAY_PROTOCOL')
      await journal.transact(nextState => {
        for (const [old, entry] of Object.entries(nextState.media)) if (entry.expiresAt <= clock()) delete nextState.media[old]
        if (Object.keys(nextState.media).length >= 128) delete nextState.media[Object.keys(nextState.media)[0]]
        nextState.media[key] = { fileInfo: result.file_info, expiresAt: clock() + Math.min(ttl === 0 ? 86_400 : ttl, 86_400) * 1000 }
        return null
      })
      return { file_info: result.file_info }
    })().finally(() => flights.delete(key))
    flights.set(key, task)
    return task
  }
  return { validate, upload }
}
