import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { contained, plain, removeOwned } from '../../../src/plugin-platform/helpers/filesystem.mjs'
import { checkedPath } from './host-ports.mjs'
import { fail } from '../contracts.mjs'
import { createSystemArchiveReader } from './system-archive.mjs'

function memberName(raw) {
  const value = raw.replace(/\/$/, '')
  if (!value || value.length > 240 || /[\\:\u0000-\u001f\u007f\ufffd<>"|?*]/.test(value) || value.startsWith('/') || value.split('/').some(piece => !piece || piece.startsWith('-') || ['.', '..'].includes(piece) || /[. ]$/.test(piece) || /^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(piece))) fail('LH_STORAGE_UNSAFE')
  return value
}

/** OS archive reader, one extraction per archive. No downloaded decoder. The
 * fresh quarantine tree is never used until post-validation and atomic rename.
 * Listings are interpreted conservatively; unknown formats/metadata fail closed. */
export function createArchive({ dataDir, signal: hubSignal } = {}) {
  return Object.freeze({
    async extract(archivePath, destDir, { maxFiles = 2048, maxBytes = 512 * 1024 * 1024, maxRatio = 100, signal } = {}) {
      signal = signal && hubSignal ? AbortSignal.any([signal, hubSignal]) : signal ?? hubSignal
      const checkAbort = () => { if (signal?.aborted) fail('LH_CANCELLED') }
      checkAbort()
      if (!Number.isSafeInteger(maxFiles) || maxFiles < 1 || maxFiles > 100000 || !Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > 16 * 1024 ** 3 || !Number.isFinite(maxRatio) || maxRatio < 1 || maxRatio > 1000) fail('LH_INVALID_INPUT')
      archivePath = await checkedPath(dataDir, archivePath)
      destDir = await checkedPath(dataDir, destDir, { directory: true, missing: true })
      if (await plain(destDir, { directory: true, missing: true })) fail('LH_INVALID_INPUT')
      const disk = await fs.statfs(path.dirname(destDir), { bigint: true })
      if (disk.bavail * disk.bsize < BigInt(maxBytes) + 64n * 1024n * 1024n) fail('LH_NOT_READY', 503)
      const original = await plain(archivePath)
      const header = Buffer.alloc(6), input = await fs.open(archivePath, 'r')
      try { if ((await input.read(header, 0, 6, 0)).bytesRead < 6) fail('LH_STORAGE_UNSAFE') } finally { await input.close() }
      const sevenZip = header.equals(Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]))
      const lower = archivePath.toLowerCase()
      const compression = lower.endsWith('.tar.bz2') || lower.endsWith('.tbz2') || lower.endsWith('.bz2') ? ['-j']
        : lower.endsWith('.tar.gz') || lower.endsWith('.tgz') || lower.endsWith('.gz') ? ['-z']
          : lower.endsWith('.tar.xz') || lower.endsWith('.txz') || lower.endsWith('.xz') ? ['-J'] : []
      let run
      // A missing reader is a host condition, not a format verdict; a reader that
      // resolved outside the OS directory is a security signal and must survive.
      try { run = await createSystemArchiveReader({ dataDir, signal }) } catch (error) { checkAbort(); if (error?.code === 'LH_STORAGE_UNSAFE' || error?.code === 'LH_CANCELLED') throw error; fail(sevenZip ? 'LH_UNSUPPORTED_7Z' : 'LH_NOT_SUPPORTED', 400) }
      const options = { timeoutMs: 60_000, maxBytes: Math.min(32 * 1024 * 1024, Math.max(4096, maxFiles * 512)) }
      let names, details
      try {
        names = (await run([...compression, '-tf', archivePath], options)).trimEnd().split(/\r?\n/)
        details = (await run([...compression, '-tvf', archivePath], options)).trimEnd().split(/\r?\n/)
      } catch (error) { checkAbort(); if (error?.code === 'LH_STORAGE_UNSAFE') throw error; fail(sevenZip ? 'LH_UNSUPPORTED_7Z' : 'LH_NOT_SUPPORTED', 400) }
      checkAbort()
      if (!names.length || names.length > maxFiles || names.length !== details.length) fail('LH_STORAGE_UNSAFE')
      const records = new Map(), expected = new Map()
      let declaredBytes = 0
      for (let index = 0; index < names.length; index++) {
        const rawName = names[index], name = memberName(rawName), folded = name.toLowerCase()
        if (records.has(folded)) fail('LH_STORAGE_UNSAFE')
        const match = /^([d-])[rwxStTs-]{9}\s+\d+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\d+\s+\S+\s+(.+)$/.exec(details[index])
          ?? /^([d-])[rwxStTs-]{9}\s+\S+\/\S+\s+(\d+)\s+\d{4}-\d\d-\d\d\s+\d\d:\d\d\s+(.+)$/.exec(details[index])
        if (!match || match[3] !== rawName) fail('LH_STORAGE_UNSAFE')
        const directory = match[1] === 'd', size = Number(match[2])
        if (!Number.isSafeInteger(size) || size < 0 || directory && size !== 0 || (declaredBytes += size) > maxBytes || declaredBytes > original.size * maxRatio) fail('LH_STORAGE_UNSAFE')
        records.set(folded, { name, size, directory })
        const parts = name.split('/')
        for (let length = 1; length < parts.length; length++) {
          const parent = parts.slice(0, length).join('/').toLowerCase()
          if (expected.has(parent) && !expected.get(parent).directory) fail('LH_STORAGE_UNSAFE')
          expected.set(parent, { directory: true, size: 0 })
        }
        if (expected.has(folded) && !expected.get(folded).directory && directory || expected.has(folded) && expected.get(folded).directory && !directory) fail('LH_STORAGE_UNSAFE')
        expected.set(folded, { directory, size })
        if (expected.size > maxFiles) fail('LH_STORAGE_UNSAFE')
      }
      if (![...records.values()].some(item => !item.directory)) fail('LH_STORAGE_UNSAFE')
      const current = await plain(archivePath)
      if (current.size !== original.size || current.mtimeMs !== original.mtimeMs || current.ino !== original.ino) fail('LH_STORAGE_UNSAFE')
      const stage = contained(dataDir, path.join(path.dirname(destDir), `.quarantine-${randomUUID()}`))
      await fs.mkdir(stage, { mode: 0o700 })
      try {
        const args = [...compression, '-xf', archivePath, '-C', stage, '--no-same-owner', '--no-same-permissions']
        if (process.platform === 'win32' || process.platform === 'darwin') args.push('--no-acls', '--no-xattrs', '--no-fflags')
        // The same system parser listed every member above. No -P, shell,
        // user options, links or archive-selected destination is accepted.
        await run(args, { timeoutMs: 10 * 60_000, maxBytes: 64 * 1024 })
        checkAbort()
        const observed = new Set(), files = []
        let bytes = 0
        async function scan(directory, prefix = '') {
          for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
            checkAbort()
            const relative = memberName(prefix + entry.name), folded = relative.toLowerCase()
            const target = contained(stage, path.join(directory, entry.name)), wanted = expected.get(folded)
            if (!wanted || observed.has(folded) || observed.size >= maxFiles) fail('LH_STORAGE_UNSAFE')
            const stat = await plain(target, { directory: wanted.directory })
            if (wanted.directory) await scan(target, relative + '/')
            else {
              bytes += stat.size
              if (stat.size !== wanted.size || bytes > declaredBytes || bytes > maxBytes || bytes > original.size * maxRatio) fail('LH_STORAGE_UNSAFE')
              files.push({ name: relative, path: path.join(destDir, ...relative.split('/')), size: stat.size })
            }
            observed.add(folded)
          }
        }
        await scan(stage)
        if (observed.size !== expected.size || bytes !== declaredBytes) fail('LH_STORAGE_UNSAFE')
        const after = await plain(archivePath)
        if (after.size !== original.size || after.mtimeMs !== original.mtimeMs || after.ino !== original.ino) fail('LH_STORAGE_UNSAFE')
        checkAbort()
        await fs.rename(stage, destDir)
        return { files }
      } catch (error) {
        await removeOwned(dataDir, stage).catch(() => {})
        checkAbort()
        if (error?.code?.startsWith('LH_')) throw error
        fail('LH_STORAGE_UNSAFE')
      }
    },
  })
}
