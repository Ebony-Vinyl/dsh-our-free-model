import fs from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { createGunzip, createInflateRaw, crc32 } from 'node:zlib'
import { boundary, plain, removeOwned } from '../../../src/plugin-platform/helpers/filesystem.mjs'
import { checkedPath } from './host-ports.mjs'
import { fail } from '../contracts.mjs'
import { extractSystemArchive } from './system-archive.mjs'

function memberName(raw) {
  const value = raw.replace(/\/$/, '')
  if (!value || value.length > 240 || /[\\:\u0000-\u001f\u007f]/.test(value) || value.startsWith('/') || value.split('/').some(piece => !piece || ['.', '..'].includes(piece) || /[. ]$/.test(piece) || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(piece))) fail('LH_STORAGE_UNSAFE', 400)
  return value
}
const decoder = new TextDecoder('utf-8', { fatal: true })
const decode = bytes => { try { return decoder.decode(bytes) } catch { fail('LH_STORAGE_UNSAFE') } }
const octal = bytes => {
  const text = bytes.toString('ascii').replace(/\0.*$/, '').trim()
  if (!/^[0-7]*$/.test(text)) fail('LH_STORAGE_UNSAFE')
  const value = parseInt(text || '0', 8)
  if (!Number.isSafeInteger(value) || value < 0) fail('LH_STORAGE_UNSAFE')
  return value
}
async function exact(handle, offset, size) {
  const bytes = Buffer.alloc(size)
  let done = 0
  while (done < size) {
    const { bytesRead } = await handle.read(bytes, done, size - done, offset + done)
    if (!bytesRead) fail('LH_STORAGE_UNSAFE')
    done += bytesRead
  }
  return bytes
}
async function writeFully(handle, bytes) {
  let offset = 0
  while (offset < bytes.length) {
    const { bytesWritten } = await handle.write(bytes, offset, bytes.length - offset)
    if (!bytesWritten) fail('LH_STORAGE_FAILED', 500)
    offset += bytesWritten
  }
}

/** Bounded streaming extraction. Does not execute files or set executable mode. */
export function createArchive({ dataDir } = {}) {
  return Object.freeze({
    async extract(archivePath, destDir, { maxFiles = 2048, maxBytes = 512 * 1024 * 1024, maxRatio = 100 } = {}) {
      if (!Number.isSafeInteger(maxFiles) || maxFiles < 1 || maxFiles > 10000 || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 2 * 1024 ** 3 || !Number.isFinite(maxRatio) || maxRatio < 1 || maxRatio > 1000) fail('LH_INVALID_INPUT')
      archivePath = await checkedPath(dataDir, archivePath)
      destDir = await checkedPath(dataDir, destDir, { directory: true, missing: true })
      if (await plain(destDir, { directory: true, missing: true })) fail('LH_INVALID_INPUT')
      const source = await plain(archivePath)
      if (source.size < 6) fail('LH_STORAGE_UNSAFE')
      const stage = path.join(path.dirname(destDir), `.unpack-${randomUUID()}`)
      let ownsDestination = false, total = 0, count = 0
      const seen = new Set(), files = []
      const input = await fs.open(archivePath, 'r')
      async function output(name, size, directory = false) {
        name = memberName(name)
        if (++count > maxFiles || seen.has(name.toLowerCase())) fail('LH_STORAGE_UNSAFE')
        seen.add(name.toLowerCase())
        if (!Number.isSafeInteger(size) || size < 0 || (directory && size !== 0) || (total += size) > maxBytes || total > source.size * maxRatio) fail('LH_STORAGE_UNSAFE')
        // Existing filesystem boundary authority checks each parent for links.
        if (directory) {
          const marker = await boundary(stage, name + '/.directory-marker', { createParents: true })
          await plain(path.dirname(marker), { directory: true })
          return null
        }
        const target = await boundary(stage, name, { createParents: true })
        const handle = await fs.open(target, 'wx', 0o600)
        files.push({ name, path: target, size })
        return handle
      }
      try {
        const magic = await exact(input, 0, 6)
        await fs.mkdir(stage, { mode: 0o700 })
        ownsDestination = true
        const sevenZip = magic.equals(Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]))
        if (sevenZip || magic.subarray(0, 3).toString() === 'BZh') await extractSystemArchive({ archivePath, output, maxFiles, maxBytes, maxRatio, archiveSize: source.size, sevenZip })
        else if (magic.readUInt32LE(0) === 0x04034b50) await zip()
        else await tar(magic[0] === 0x1f && magic[1] === 0x8b)
        if (!files.length) fail('LH_STORAGE_UNSAFE')
        const after = await plain(archivePath)
        if (after.size !== source.size || after.mtimeMs !== source.mtimeMs || after.ino !== source.ino) fail('LH_STORAGE_UNSAFE')
        for (const file of files) {
          const stat = await plain(file.path)
          if (stat.size !== file.size) fail('LH_STORAGE_UNSAFE')
        }
        await fs.rename(stage, destDir)
        return { files: files.map(file => ({ ...file, path: path.join(destDir, ...file.name.split('/')) })) }
      } catch (error) {
        if (ownsDestination) await removeOwned(dataDir, stage).catch(() => {})
        if (error?.code?.startsWith('LH_')) throw error
        fail('LH_STORAGE_UNSAFE')
      } finally { await input.close() }

      async function zip() {
        const tailOffset = Math.max(0, source.size - 65557)
        const tail = await exact(input, tailOffset, source.size - tailOffset)
        let at = -1
        for (let index = tail.length - 22; index >= 0; index--) {
          if (tail.readUInt32LE(index) === 0x06054b50 && index + 22 + tail.readUInt16LE(index + 20) === tail.length) { at = index; break }
        }
        if (at < 0) fail('LH_STORAGE_UNSAFE')
        const end = tail.subarray(at), entries = end.readUInt16LE(10), centralSize = end.readUInt32LE(12), centralOffset = end.readUInt32LE(16)
        if (end.readUInt16LE(4) || end.readUInt16LE(6) || end.readUInt16LE(8) !== entries || entries === 0xffff || entries > maxFiles || centralSize > 8 * 1024 * 1024 || centralOffset + centralSize !== tailOffset + at) fail('LH_STORAGE_UNSAFE')
        const central = await exact(input, centralOffset, centralSize)
        let cursor = 0, previousEnd = 0
        for (let index = 0; index < entries; index++) {
          if (cursor + 46 > central.length || central.readUInt32LE(cursor) !== 0x02014b50) fail('LH_STORAGE_UNSAFE')
          const row = central.subarray(cursor), flags = row.readUInt16LE(8), method = row.readUInt16LE(10), expectedCrc = row.readUInt32LE(16)
          const compressed = row.readUInt32LE(20), size = row.readUInt32LE(24), nameLength = row.readUInt16LE(28), extra = row.readUInt16LE(30), comment = row.readUInt16LE(32)
          const mode = row.readUInt32LE(38) >>> 16, offset = row.readUInt32LE(42)
          if (flags & ~0x808 || ![0, 8].includes(method) || row.readUInt16LE(34) || compressed === 0xffffffff || size === 0xffffffff || offset < previousEnd || compressed > source.size || size > Math.max(1, compressed) * maxRatio || (mode & 0xf000) && ![0x4000, 0x8000].includes(mode & 0xf000)) fail('LH_STORAGE_UNSAFE')
          if (cursor + 46 + nameLength + extra + comment > central.length) fail('LH_STORAGE_UNSAFE')
          const nameBytes = row.subarray(46, 46 + nameLength), name = decode(nameBytes), directory = name.endsWith('/')
          const local = await exact(input, offset, 30)
          if (local.readUInt32LE(0) !== 0x04034b50 || local.readUInt16LE(6) !== flags || local.readUInt16LE(8) !== method || local.readUInt16LE(26) !== nameLength) fail('LH_STORAGE_UNSAFE')
          if (!(await exact(input, offset + 30, nameLength)).equals(nameBytes)) fail('LH_STORAGE_UNSAFE')
          const start = offset + 30 + nameLength + local.readUInt16LE(28)
          if (start + compressed > centralOffset) fail('LH_STORAGE_UNSAFE')
          previousEnd = start + compressed
          const destination = await output(name, size, directory)
          let written = 0, checksum = 0
          if (destination) {
            try {
              if (compressed) {
                const raw = createReadStream(archivePath, { start, end: start + compressed - 1 })
                const stream = method === 8 ? raw.pipe(createInflateRaw()) : raw
                raw.once('error', error => stream.destroy(error))
                try {
                  for await (const chunk of stream) {
                    written += chunk.length
                    if (written > size || written > maxBytes) fail('LH_STORAGE_UNSAFE')
                    checksum = crc32(chunk, checksum)
                    await writeFully(destination, chunk)
                  }
                } finally { raw.destroy(); stream.destroy() }
              }
              if (written !== size || checksum !== expectedCrc) fail('LH_STORAGE_UNSAFE')
              await destination.sync()
            } finally { await destination.close() }
          } else if (size || compressed > 2 || expectedCrc) fail('LH_STORAGE_UNSAFE')
          cursor += 46 + nameLength + extra + comment
        }
        if (cursor !== central.length) fail('LH_STORAGE_UNSAFE')
      }

      async function tar(gzip) {
        const stream = createReadStream(archivePath)
        const decoded = gzip ? stream.pipe(createGunzip()) : stream
        let buffer = Buffer.alloc(0), remaining = 0, padding = 0, destination, expanded = 0, zeros = 0
        try {
          for await (const chunk of decoded) {
            expanded += chunk.length
            if (expanded > maxBytes + maxFiles * 1024 + 10240 || expanded > source.size * maxRatio) fail('LH_STORAGE_UNSAFE')
            buffer = Buffer.concat([buffer, chunk])
            while (buffer.length) {
              if (remaining) {
                const size = Math.min(remaining, buffer.length)
                await writeFully(destination, buffer.subarray(0, size))
                remaining -= size; buffer = buffer.subarray(size)
                if (!remaining) { await destination.sync(); await destination.close(); destination = null }
              } else if (padding) {
                const size = Math.min(padding, buffer.length)
                padding -= size; buffer = buffer.subarray(size)
              } else {
                if (buffer.length < 512) break
                const header = buffer.subarray(0, 512)
                buffer = buffer.subarray(512)
                if (header.every(byte => byte === 0)) { zeros++; continue }
                if (zeros) fail('LH_STORAGE_UNSAFE')
                const checksum = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0)
                if (octal(header.subarray(148, 156)) !== checksum) fail('LH_STORAGE_UNSAFE')
                const text = (start, length) => decode(header.subarray(start, start + length)).split('\0')[0]
                const type = text(156, 1), size = octal(header.subarray(124, 136)), prefix = text(345, 155)
                if (!['', '0', '5'].includes(type) || text(157, 100)) fail('LH_STORAGE_UNSAFE')
                destination = await output([prefix, text(0, 100)].filter(Boolean).join('/'), size, type === '5')
                remaining = size; padding = (512 - size % 512) % 512
                if (!size && destination) { await destination.close(); destination = null }
              }
            }
          }
          if (remaining || padding || buffer.length || zeros < 2) fail('LH_STORAGE_UNSAFE')
        } finally { stream.destroy(); decoded.destroy(); await destination?.close() }
      }
    },
  })
}
