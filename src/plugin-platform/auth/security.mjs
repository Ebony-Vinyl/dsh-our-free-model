import * as fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { AuthError, fail } from './errors.mjs'
import { protectWindowsDirectory, verifyWindowsPrivatePaths } from '../windows-acl.mjs'

export async function assertPlainFile(file, { directory = false, missing = false } = {}) {
  let stat
  try { stat = await fs.lstat(file) } catch (error) {
    if (missing && error.code === 'ENOENT') return null
    fail('AUTH_STORAGE_UNSAFE')
  }
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile()) || (!directory && stat.nlink !== 1)) fail('AUTH_STORAGE_UNSAFE')
  if (process.platform !== 'win32' && ((stat.mode & 0o077) !== 0 || stat.uid !== process.getuid())) fail('AUTH_STORAGE_UNSAFE')
  return stat
}

/** Sets a real user/SYSTEM-only DACL on Windows; chmod alone is not a Windows ACL. */
export async function preparePrivateDirectory(input) {
  if (typeof input !== 'string' || !path.isAbsolute(input)) fail('AUTH_INVALID_INPUT')
  await fs.mkdir(input, { recursive: true, mode: 0o700 })
  const stat = await fs.lstat(input)
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail('AUTH_STORAGE_UNSAFE')
  const directory = await fs.realpath(input)
  if (process.platform === 'win32') {
    try { await protectWindowsDirectory(directory) } catch { fail('AUTH_STORAGE_UNSAFE') }
  } else {
    // Existing directories must already be private; do not silently repair foreign state.
    await assertPlainFile(directory, { directory: true })
  }
  return directory
}

export async function verifyPrivatePaths(paths) {
  if (process.platform !== 'win32') {
    for (const file of paths) {
      const stat = await fs.lstat(file)
      await assertPlainFile(file, { directory: stat.isDirectory() })
    }
    return
  }
  try { await verifyWindowsPrivatePaths(paths) } catch { fail('AUTH_STORAGE_UNSAFE') }
}

async function writeExclusive(file, value) {
  const handle = await fs.open(file, 'wx', 0o600)
  try { await handle.writeFile(JSON.stringify(value)); await handle.sync() } finally { await handle.close() }
}
async function readLock(file) {
  await assertPlainFile(file)
  let value
  try { value = JSON.parse(await fs.readFile(file, 'utf8')) } catch { fail('AUTH_LOCK_RECOVERY_REQUIRED') }
  if (value?.format !== 'ofm-auth-lock/1' || !Number.isSafeInteger(value.pid) || value.pid <= 0 || !/^[0-9a-f-]{36}$/.test(value.nonce)) fail('AUTH_LOCK_RECOVERY_REQUIRED')
  return value
}
function isAlive(pid) {
  try { process.kill(pid, 0); return true } catch (error) { return error.code !== 'ESRCH' }
}

/**
 * Lifetime ownership is exclusive. A short acquisition guard prevents stale-recovery
 * races. A live/reused PID always blocks. An abandoned guard requires inspection;
 * it is never removed speculatively. No process may steal a live owner's lock.
 */
export async function acquireAuthorityLock(directory) {
  const file = path.join(directory, '.authority.lock')
  const guard = path.join(directory, '.authority.guard')
  const owner = { format: 'ofm-auth-lock/1', pid: process.pid, nonce: randomUUID() }
  try { await writeExclusive(guard, owner) } catch (error) {
    if (error.code === 'EEXIST') fail('AUTH_LOCK_RECOVERY_REQUIRED')
    fail('AUTH_STORAGE_WRITE_FAILED')
  }
  try {
    let prior
    try { prior = await readLock(file) } catch (error) {
      // Missing is checked separately because assertPlainFile deliberately hides paths.
      if (await fs.lstat(file).catch(e => e.code === 'ENOENT' ? null : Promise.reject(e))) throw error
    }
    if (prior) {
      if (isAlive(prior.pid)) fail('AUTH_LOCKED')
      await fs.unlink(file)
    }
    await writeExclusive(file, owner)
  } catch (error) { throw error instanceof AuthError ? error : new AuthError('AUTH_STORAGE_WRITE_FAILED') }
  finally { await fs.unlink(guard) }
  let released = false
  return async () => {
    if (released) return
    const actual = await readLock(file)
    if (actual.nonce !== owner.nonce || actual.pid !== owner.pid) fail('AUTH_LOCK_RECOVERY_REQUIRED')
    await fs.unlink(file)
    released = true
  }
}
