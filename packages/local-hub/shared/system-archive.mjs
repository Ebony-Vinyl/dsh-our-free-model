import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { startSystemArchiveProcess } from '../../../src/plugin-platform/helpers/process.mjs'
import { contained, removeOwned } from '../../../src/plugin-platform/helpers/filesystem.mjs'
import { fail } from '../contracts.mjs'

// Both arguments have already been canonicalized by realpath.
const samePath = (a, b) => process.platform === 'win32' ? path.relative(a, b) === '' : a === b

/** A resolved reader may be a sibling, never a descendant or an outside file. */
export function readerInsideDirectory(real, root) {
  return typeof real === 'string' && typeof root === 'string' && path.isAbsolute(real) && path.isAbsolute(root)
    && samePath(path.dirname(real), root)
}

// Only the OS-supplied archive reader is trusted here. Downloaded executables use
// the separate catalog/executable admission port; there is no PATH lookup.
export async function createSystemArchiveReader({ dataDir, signal }) {
  const directory = process.platform === 'win32'
    ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32') : '/usr/bin'
  const candidate = path.join(directory, process.platform === 'win32' ? 'tar.exe' : 'tar')
  // Some hosts publish the reader as a link inside the same OS directory
  // (macOS ships /usr/bin/tar -> bsdtar), so the name alone cannot be a hard
  // reject. Resolve the chain first and then require the target to be a real
  // file still inside that directory: a link leaving /usr/bin is refused, and
  // the resolved file is what gets launched.
  const root = await fs.realpath(directory)
  // Windows system files can have WinSxS hardlinks. This exception is only for
  // the fixed OS reader; archive members and downloaded engines remain nlink=1.
  const inspect = async () => {
    const real = await fs.realpath(candidate)
    if (!readerInsideDirectory(real, root)) fail('LH_STORAGE_UNSAFE')
    const stat = await fs.lstat(real)
    if (!stat.isFile() || stat.isSymbolicLink()) fail('LH_STORAGE_UNSAFE')
    return { real, stat }
  }
  const identity = await inspect()
  return async function run(args, { maxBytes, timeoutMs }) {
    if (signal?.aborted) fail('LH_CANCELLED')
    const session = contained(dataDir, path.join(dataDir, `.archive-session-${randomUUID()}`))
    await fs.mkdir(session, { mode: 0o700 })
    const controller = new AbortController()
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    const timer = setTimeout(() => controller.abort(), timeoutMs)
    timer.unref()
    let handle, overflow = false
    const validate = async executable => {
      if (combined.aborted) fail('LH_CANCELLED')
      const { real, stat: current } = await inspect()
      if (!samePath(executable, identity.real) || !samePath(real, identity.real)
        || current.size !== identity.stat.size || current.mtimeMs !== identity.stat.mtimeMs
        || current.ino !== identity.stat.ino || current.ctimeMs !== identity.stat.ctimeMs) fail('LH_STORAGE_UNSAFE')
    }
    const collect = async (stream, limit) => {
      const chunks = []
      let size = 0
      for await (const chunk of stream) {
        size += chunk.length
        if (size > limit) { overflow = true; controller.abort(); break }
        chunks.push(Buffer.from(chunk))
      }
      return Buffer.concat(chunks, size > limit ? 0 : size)
    }
    try {
      handle = await startSystemArchiveProcess({
        directory: session, args, signal: combined,
        validate, lifetimeMs: timeoutMs, onClose: () => removeOwned(dataDir, session),
      })
      const reads = await Promise.allSettled([collect(handle.output, maxBytes), collect(handle.stderr, 64 * 1024), handle.exit])
      if (signal?.aborted) fail('LH_CANCELLED')
      if (overflow) fail('LH_STORAGE_UNSAFE')
      if (combined.aborted || reads.some(result => result.status !== 'fulfilled') || reads[2].value.code !== 0) fail('LH_OPERATION_FAILED')
      // Windows bsdtar can retain native-codepage month labels even with C
      // locale. They are ignored by the strict listing parser. Member names
      // containing replacement characters are rejected separately, never used.
      return reads[0].value.toString('utf8')
    } finally {
      clearTimeout(timer)
      if (handle) await handle.close()
      else await removeOwned(dataDir, session)
    }
  }
}
