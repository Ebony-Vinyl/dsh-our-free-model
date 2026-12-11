import fs from 'node:fs/promises'
import { spawn, execFile } from 'node:child_process'
import path from 'node:path'
import { promisify } from 'node:util'
import { fail } from '../contracts.mjs'

const execute = promisify(execFile)

// OS-supplied archive reader only. It writes member bytes to stdout, never
// receives an output directory or permission to create archive-selected paths.
export async function extractSystemArchive({ archivePath, output, maxFiles, maxBytes, maxRatio, archiveSize, sevenZip }) {
  const executable = process.platform === 'win32' ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : '/usr/bin/tar'
  try { const stat = await fs.lstat(executable); if (!stat.isFile()) throw new Error() }
  catch { fail(sevenZip ? 'LH_UNSUPPORTED_7Z' : 'LH_NOT_SUPPORTED', 400) }
  const env = { LANG: 'C', LC_ALL: 'C', PATH: process.platform === 'win32' ? path.dirname(executable) : '/usr/bin:/bin', ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', WINDIR: process.env.SystemRoot ?? 'C:\\Windows' } : {}) }
  const options = { env, windowsHide: true, timeout: 30_000, maxBuffer: 4 * 1024 * 1024 }
  let names, details
  try {
    names = (await execute(executable, ['-tf', archivePath], options)).stdout.trimEnd().split(/\r?\n/)
    details = (await execute(executable, ['-tvf', archivePath], options)).stdout.trimEnd().split(/\r?\n/)
  } catch { fail(sevenZip ? 'LH_UNSUPPORTED_7Z' : 'LH_NOT_SUPPORTED', 400) }
  if (!names.length || names.length > maxFiles || names.length !== details.length) fail('LH_STORAGE_UNSAFE')
  const records = [], seen = new Set()
  let total = 0
  for (let index = 0; index < names.length; index++) {
    const name = names[index]
    if (!name || /[\x00-\x1f\x7f]/.test(name) || seen.has(name.toLowerCase())) fail('LH_STORAGE_UNSAFE')
    seen.add(name.toLowerCase())
    const match = /^([d-])[rwxStTs-]{9}\s+\d+\s+\S+\s+\S+\s+(\d+)\s+\S+\s+\d+\s+\S+\s+(.+)$/.exec(details[index])
      // GNU tar combines owner/group into one field.
      ?? /^([d-])[rwxStTs-]{9}\s+\S+\/\S+\s+(\d+)\s+\d{4}-\d\d-\d\d\s+\d\d:\d\d\s+(.+)$/.exec(details[index])
    if (!match || match[3] !== name) fail('LH_STORAGE_UNSAFE')
    const directory = match[1] === 'd', size = Number(match[2])
    if (!Number.isSafeInteger(size) || size < 0 || (directory && size !== 0) || (total += size) > maxBytes || total > archiveSize * maxRatio) fail('LH_STORAGE_UNSAFE')
    records.push({ name, size, directory })
  }
  // output() validates paths and opens wx files only after ALL listing metadata
  // has passed. Per-member byte limits protect against false archive metadata.
  for (const record of records) {
    const destination = await output(record.name, record.size, record.directory)
    if (!destination) continue
    let child, bytes = 0, failed = false
    try {
      child = spawn(executable, ['-xOf', archivePath, '--', record.name], { env, windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] })
      const exited = new Promise((resolve, reject) => {
        child.once('error', () => reject(new Error('LH_STORAGE_UNSAFE')))
        child.once('exit', code => code === 0 ? resolve() : reject(new Error('LH_STORAGE_UNSAFE')))
      })
      exited.catch(() => {})
      const timer = setTimeout(() => { failed = true; child.kill(); child.stdout.destroy(new Error('LH_STORAGE_UNSAFE')) }, 60_000)
      timer.unref?.()
      try {
        for await (const chunk of child.stdout) {
          bytes += chunk.length
          if (bytes > record.size || bytes > maxBytes) fail('LH_STORAGE_UNSAFE')
          let offset = 0
          while (offset < chunk.length) {
            const { bytesWritten } = await destination.write(chunk, offset, chunk.length - offset)
            if (!bytesWritten) fail('LH_STORAGE_FAILED', 500)
            offset += bytesWritten
          }
        }
        await exited
        if (failed || bytes !== record.size) fail('LH_STORAGE_UNSAFE')
        await destination.sync()
      } finally { clearTimeout(timer) }
    } finally { child?.kill(); await destination.close() }
  }
}
