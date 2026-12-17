import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { isIP } from 'node:net'
import { inflateSync } from 'node:zlib'
import { toolError } from '../mcp/service.mjs'

export const MAX_IMAGE_BYTES = 10 * 1024 * 1024
const fail = code => { throw toolError(code) }
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const crcTable = Array.from({ length: 256 }, (_, value) => { let current = value; for (let bit = 0; bit < 8; bit++) current = (current >>> 1) ^ (current & 1 ? 0xedb88320 : 0); return current >>> 0 })
function crc32(bytes) { let crc = 0xffffffff; for (const value of bytes) crc = (crc >>> 8) ^ crcTable[(crc ^ value) & 255]; return (crc ^ 0xffffffff) >>> 0 }
function dimensions(width, height) { if (!width || !height || width > 16384 || height > 16384 || width * height > 16_000_000) fail('IMAGE_TOO_LARGE'); return { width, height } }

/** Single-image PNG/JPEG only. Strip metadata before hashing/inference; never
 * decode arbitrary formats or hand animations/decompression bombs to a backend. */
export function inspectImage(bytes, claimedMime, maxBytes = MAX_IMAGE_BYTES) {
  if (!Buffer.isBuffer(bytes) || !bytes.length) fail('IMAGE_TYPE_DENIED')
  if (bytes.length > maxBytes) fail('IMAGE_TOO_LARGE')
  let mimeType, size, clean
  if (bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) {
    mimeType = 'image/png'; let offset = 8, ended = false, hasData = false, rowBytes; const parts = [bytes.subarray(0, 8)], compressed = []
    while (offset + 12 <= bytes.length) {
      const length = bytes.readUInt32BE(offset), end = offset + 12 + length
      if (end > bytes.length) fail('IMAGE_TYPE_DENIED')
      const type = bytes.toString('ascii', offset + 4, offset + 8)
      if (!/^[A-Za-z]{4}$/.test(type) || type === 'acTL') fail('IMAGE_TYPE_DENIED')
      if (offset === 8) {
        if (type !== 'IHDR' || length !== 13 || bytes[offset + 18] !== 0 || bytes[offset + 19] !== 0 || bytes[offset + 20] !== 0) fail('IMAGE_TYPE_DENIED')
        size = dimensions(bytes.readUInt32BE(offset + 8), bytes.readUInt32BE(offset + 12))
        const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[bytes[offset + 17]], depth = bytes[offset + 16]
        if (!channels || depth !== 8) fail('IMAGE_TYPE_DENIED') // narrow non-interlaced 8-bit subset
        rowBytes = size.width * channels + 1
      }
      else if (type === 'IHDR') fail('IMAGE_TYPE_DENIED')
      if (crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) fail('IMAGE_TYPE_DENIED')
      if (type === 'IDAT') { hasData = true; compressed.push(bytes.subarray(offset + 8, end - 4)) }
      if (['IHDR', 'PLTE', 'IDAT', 'IEND', 'tRNS'].includes(type)) parts.push(bytes.subarray(offset, end))
      else if (type[0] === type[0].toUpperCase()) fail('IMAGE_TYPE_DENIED')
      offset = end
      if (type === 'IEND') { if (length || offset !== bytes.length) fail('IMAGE_TYPE_DENIED'); ended = true; break }
    }
    if (!ended || !hasData) fail('IMAGE_TYPE_DENIED')
    // Bounded validation only; decoded pixels are discarded, never cached.
    let raw
    try { raw = inflateSync(Buffer.concat(compressed), { maxOutputLength: rowBytes * size.height }) } catch { fail('IMAGE_TYPE_DENIED') }
    if (raw.length !== rowBytes * size.height) fail('IMAGE_TYPE_DENIED')
    for (let row = 0; row < size.height; row++) if (raw[row * rowBytes] > 4) fail('IMAGE_TYPE_DENIED')
    clean = Buffer.concat(parts)
  } else if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes.at(-2) === 0xff && bytes.at(-1) === 0xd9) {
    mimeType = 'image/jpeg'; let offset = 2, scanned = false; const parts = [bytes.subarray(0, 2)]
    while (offset + 4 <= bytes.length) {
      if (bytes[offset] !== 0xff) fail('IMAGE_TYPE_DENIED')
      const marker = bytes[offset + 1], length = bytes.readUInt16BE(offset + 2), end = offset + length + 2
      if (length < 2 || end > bytes.length) fail('IMAGE_TYPE_DENIED')
      if (marker >= 0xc0 && marker <= 0xcf && ![0xc0, 0xc4, 0xc8, 0xcc].includes(marker)) fail('IMAGE_TYPE_DENIED') // baseline only
      if (marker === 0xc0) { if (length < 8 || size || bytes[offset + 4] !== 8) fail('IMAGE_TYPE_DENIED'); size = dimensions(bytes.readUInt16BE(offset + 7), bytes.readUInt16BE(offset + 5)) }
      if (marker === 0xda) {
        // A single baseline scan has only stuffed FF and restart markers before
        // EOI. Reject further segments so trailing EXIF/comments cannot survive.
        for (let index = end; index < bytes.length - 2; index++) if (bytes[index] === 0xff) {
          const code = bytes[++index]
          if (code !== 0 && !(code >= 0xd0 && code <= 0xd7)) fail('IMAGE_TYPE_DENIED')
        }
        parts.push(bytes.subarray(offset)); scanned = true; break
      }
      if (marker !== 0xfe && !(marker >= 0xe0 && marker <= 0xef)) parts.push(bytes.subarray(offset, end))
      offset = end
    }
    if (!size || !scanned) fail('IMAGE_TYPE_DENIED')
    clean = Buffer.concat(parts)
  } else fail('IMAGE_TYPE_DENIED')
  if (claimedMime && mimeType !== claimedMime.toLowerCase().split(';')[0].trim()) fail('IMAGE_TYPE_DENIED')
  return { bytes: clean, mimeType, sha256: sha256(clean), ...size, transformed: !clean.equals(bytes), byteLength: clean.length }
}

async function fileImage(file, allowedRoots, signal, maxBytes) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || /^(?:\\\\|\/\/)/.test(file) || /[\0\r\n]/.test(file)) fail('IMAGE_PATH_DENIED')
  const target = path.resolve(file)
  if (!/\.(?:png|jpe?g)$/i.test(target) || path.relative(path.parse(target).root, target).split(/[\\/]/).some(part => part.includes(':') || /^\.(?:ssh|aws|codex|claude|kaggle)$/.test(part))) fail('IMAGE_PATH_DENIED')
  const root = allowedRoots.find(item => { const rel = path.relative(path.resolve(item), target); return rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith(`..${path.sep}`) })
  if (!root) fail('IMAGE_PATH_DENIED')
  let cursor = path.resolve(root)
  for (const part of ['', ...path.relative(cursor, target).split(path.sep)]) {
    if (part) cursor = path.join(cursor, part)
    const info = await fs.lstat(cursor).catch(() => { fail('IMAGE_PATH_DENIED') })
    if (info.isSymbolicLink() || (cursor === target ? !info.isFile() || info.nlink !== 1 : !info.isDirectory())) fail('IMAGE_PATH_DENIED')
  }
  const realRoot = await fs.realpath(root), real = await fs.realpath(target), relative = path.relative(realRoot, real)
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) fail('IMAGE_PATH_DENIED')
  const before = await fs.lstat(target); if (before.size > maxBytes) fail('IMAGE_TOO_LARGE')
  const handle = await fs.open(target, 'r')
  try {
    const opened = await handle.stat(); if (opened.ino !== before.ino || opened.dev !== before.dev || opened.nlink !== 1) fail('IMAGE_PATH_DENIED')
    const bytes = await handle.readFile({ signal }); const after = await handle.stat()
    if (after.size !== before.size || after.mtimeMs !== before.mtimeMs) fail('IMAGE_PATH_DENIED')
    return bytes
  } finally { await handle.close() }
}
async function remoteImage(address, ctx, policy, signal, maxBytes) {
  let url; try { url = new URL(address) } catch { fail('URL_DENIED') }
  if (url.protocol !== 'https:' || url.username || url.password || url.hash || isIP(url.hostname) || /(?:^|\.)(?:localhost|local|internal)$/.test(url.hostname) || !policy.remoteHosts?.includes(url.hostname)) fail('URL_DENIED')
  // Host policy MUST validate public DNS on connect, disable ambient proxies /
  // credentials and reject redirects. loopbackFetch is intentionally unsuitable.
  if (typeof ctx.network?.fetchImage !== 'function') fail('NOT_READY')
  const response = await ctx.network.fetchImage(url.href, { signal, maxBytes, redirect: 'error' })
  try {
    if (response.status !== 200 || response.redirected) fail('URL_DENIED')
    const mimeType = response.headers?.get?.('content-type') ?? response.headers?.['content-type']
    if (!['image/png', 'image/jpeg'].includes(String(mimeType).split(';')[0])) fail('IMAGE_TYPE_DENIED')
    const length = response.headers?.get?.('content-length') ?? response.headers?.['content-length']
    if (length !== undefined && length !== null && (!/^\d+$/.test(String(length)) || Number(length) > maxBytes)) fail('IMAGE_TOO_LARGE')
    const parts = []; let total = 0
    for await (const chunk of response.body) { signal?.throwIfAborted(); total += chunk.byteLength; if (total > maxBytes) fail('IMAGE_TOO_LARGE'); parts.push(Buffer.from(chunk)) }
    return inspectImage(Buffer.concat(parts), mimeType, maxBytes)
  } finally { await response.cancel?.(); await response.body?.cancel?.().catch(() => {}) }
}
export async function loadImage(source, ctx, policy, signal, maxBytes = MAX_IMAGE_BYTES) {
  signal?.throwIfAborted()
  if (source.url !== undefined) return remoteImage(source.url, ctx, policy, signal, maxBytes)
  if (source.path !== undefined) return inspectImage(await fileImage(source.path, policy.allowedRoots ?? [], signal, maxBytes), undefined, maxBytes)
  if (Buffer.isBuffer(source.bytes)) return inspectImage(source.bytes, source.mimeType, maxBytes)
  if (typeof source.dataUrl !== 'string' || source.dataUrl.length > Math.ceil(maxBytes / 3) * 4 + 64) fail('IMAGE_TOO_LARGE')
  const match = /^data:(image\/(?:png|jpeg));base64,([A-Za-z0-9+/]+={0,2})$/.exec(source.dataUrl)
  if (!match || match[2].length % 4 !== 0) fail('IMAGE_TYPE_DENIED')
  const bytes = Buffer.from(match[2], 'base64')
  if (bytes.toString('base64') !== match[2]) fail('IMAGE_TYPE_DENIED')
  return inspectImage(bytes, match[1], maxBytes)
}
