// Private filesystem primitives adapted from OFM helpers; no helper lifecycle dependency.
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { fail } from './errors.mjs'
import { relativeFile } from './paths.mjs'

const execute = promisify(execFile)
export const windowsSystem = name => path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', name)
export const powershell = () => windowsSystem('WindowsPowerShell/v1.0/powershell.exe')
// Strip inherited PSModulePath (case-insensitively on Windows) so a parent
// MSIX PowerShell 7 process cannot shadow Windows PowerShell 5.1 modules with
// Core-only manifests (#1247).
export function cleanPowerShellEnv(extra = {}, base = process.env) {
  const env = {}
  for (const [key, value] of Object.entries(base)) {
    if (key.toLowerCase() === 'psmodulepath' || value === undefined) continue
    env[key] = value
  }
  return { ...env, ...extra }
}
// See auth/security.mjs: a loaded Windows host can spend more than 10s starting
// PowerShell for ACL verification; do not turn that into INSTALL_STORAGE_FAILED.
export const processOptions = { timeout: 30_000, windowsHide: true, maxBuffer: 64 * 1024 }
let sidPromise
async function sid() {
  sidPromise ??= execute(windowsSystem('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], processOptions).then(({ stdout }) => {
    const value = stdout.match(/S-1-\d+(?:-\d+)+/)?.[0]
    if (!value) fail('INSTALL_STORAGE_UNSAFE')
    return value
  })
  return sidPromise
}
export async function protectDirectory(input) {
  if (typeof input !== 'string' || !path.isAbsolute(input)) fail('INSTALL_INVALID_INPUT')
  await fs.mkdir(input, { recursive: true, mode: 0o700 })
  const stat = await fs.lstat(input)
  if (!stat.isDirectory() || stat.isSymbolicLink()) fail('INSTALL_STORAGE_UNSAFE')
  const directory = await fs.realpath(input)
  if (process.platform === 'win32') {
    const owner = await sid()
    await execute(windowsSystem('icacls.exe'), [directory, '/inheritance:r', '/grant:r', `*${owner}:(OI)(CI)F`, '/grant:r', '*S-1-5-18:(OI)(CI)F'], processOptions)
    // Read the ACL via .NET directly and strip inherited PSModulePath so a
    // parent PowerShell 7 environment cannot break Windows PowerShell 5.1 (#1247).
    const script = `$ErrorActionPreference='Stop';$a=[System.IO.Directory]::GetAccessControl($env:OFM_INSTALL_ACL_PATH);$r=@($a.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]) | ForEach-Object { [pscustomobject]@{sid=$_.IdentityReference.Value;type=$_.AccessControlType.ToString()} });[pscustomobject]@{owner=$a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value;rules=$r}|ConvertTo-Json -Depth 5 -Compress`
    const { stdout } = await execute(powershell(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { ...processOptions, env: cleanPowerShellEnv({ OFM_INSTALL_ACL_PATH: directory }) })
    const acl = JSON.parse(stdout.replace(/^\uFEFF/, '').trim())
    if (acl.owner !== owner || !acl.rules.some(rule => rule.sid === owner) || acl.rules.some(rule => rule.type !== 'Allow' || ![owner, 'S-1-5-18'].includes(rule.sid))) fail('INSTALL_STORAGE_UNSAFE')
  } else if ((stat.mode & 0o077) || stat.uid !== process.getuid()) fail('INSTALL_STORAGE_UNSAFE')
  return directory
}
export async function plain(file, { directory = false, missing = false } = {}) {
  let stat
  try { stat = await fs.lstat(file) } catch (error) { if (missing && error.code === 'ENOENT') return null; fail('INSTALL_STORAGE_UNSAFE') }
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) fail('INSTALL_STORAGE_UNSAFE')
  return stat
}
export function contained(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target))
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) fail('INSTALL_FILE_BOUNDARY')
  return path.resolve(target)
}
export async function boundary(root, relative, { createParents = false } = {}) {
  relativeFile(relative)
  const target = contained(root, path.join(root, ...relative.split('/')))
  const chunks = relative.split('/')
  let parent = root
  await plain(root, { directory: true })
  for (const piece of chunks.slice(0, -1)) {
    parent = path.join(parent, piece)
    if (createParents) await fs.mkdir(parent, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
    await plain(parent, { directory: true })
  }
  const existing = await fs.lstat(target).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error))
  if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1)) fail('INSTALL_FILE_BOUNDARY')
  return target
}
async function inspectTree(target, count = { total: 0 }) {
  if (++count.total > 8192) fail('INSTALL_FILE_BOUNDARY')
  const stat = await fs.lstat(target)
  if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))) fail('INSTALL_FILE_BOUNDARY')
  if (stat.isDirectory()) for (const child of await fs.readdir(target)) await inspectTree(path.join(target, child), count)
}
export async function removeOwned(root, target) {
  const checked = contained(root, target)
  try { await inspectTree(checked) } catch (error) { if (error.code === 'ENOENT') return; throw error }
  // The resolved target and every descendant have been checked before recursive removal.
  await fs.rm(checked, { recursive: true, force: false, maxRetries: 10, retryDelay: 40 })
}
export async function hashFile(file, { executable = false } = {}) {
  const before = await plain(file)
  const handle = await fs.open(file, 'r'), hash = createHash('sha256')
  try { for await (const chunk of handle.createReadStream({ autoClose: false })) hash.update(chunk) } finally { await handle.close() }
  const after = await plain(file)
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) fail('INSTALL_STORAGE_UNSAFE')
  if (executable && process.platform !== 'win32' && !(after.mode & 0o100)) fail('INSTALL_NOT_READY')
  return { sha256: hash.digest('hex'), size: after.size }
}
export async function writeAtomic(directory, name, value) {
  const target = await boundary(directory, name), next = contained(directory, path.join(directory, `.${randomUUID()}.next`))
  let handle
  try {
    handle = await fs.open(next, 'wx', 0o600); await handle.writeFile(JSON.stringify(value)); await handle.sync(); await handle.close(); handle = null
    await fs.rename(next, target)
  } finally { await handle?.close().catch(() => {}); await fs.unlink(next).catch(() => {}) }
}
function alive(pid) { try { process.kill(pid, 0); return true } catch (error) { return error.code !== 'ESRCH' } }
export async function managerLock(root) {
  const lock = path.join(root, '.manager.lock'), guard = path.join(root, '.manager.guard')
  const owner = { pid: process.pid, nonce: randomUUID() }
  let handle
  try { handle = await fs.open(guard, 'wx', 0o600); await handle.writeFile(JSON.stringify(owner)); await handle.close(); handle = null }
  catch (error) { await handle?.close().catch(() => {}); if (error.code === 'EEXIST') fail('INSTALL_RECOVERY_REQUIRED'); fail('INSTALL_STORAGE_FAILED') }
  try {
    const exists = await plain(lock, { missing: true })
    if (exists) {
      let prior
      try { prior = JSON.parse(await fs.readFile(lock, 'utf8')) } catch { fail('INSTALL_RECOVERY_REQUIRED') }
      if (!Number.isSafeInteger(prior.pid) || prior.pid <= 0 || typeof prior.nonce !== 'string') fail('INSTALL_RECOVERY_REQUIRED')
      if (alive(prior.pid)) fail('INSTALL_MANAGER_LOCKED')
      await fs.unlink(lock)
    }
    await fs.writeFile(lock, JSON.stringify(owner), { flag: 'wx', mode: 0o600 })
  } finally { await fs.unlink(guard) }
  let done = false
  return async () => {
    if (done) return
    const actual = JSON.parse(await fs.readFile(lock, 'utf8'))
    if (actual.pid !== owner.pid || actual.nonce !== owner.nonce) fail('INSTALL_RECOVERY_REQUIRED')
    await fs.unlink(lock); done = true
  }
}
