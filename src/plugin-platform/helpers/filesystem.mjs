import * as fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { setTimeout as delay } from 'node:timers/promises'
import { fail, HelperError } from './errors.mjs'
import { relativeFile } from './lock.mjs'
import { cleanPowerShellEnv } from '../windows-powershell.mjs'
import { createWindowsAdministratorCheck, isPrivateWindowsAcl, WINDOWS_ADMINISTRATORS_SID } from '../windows-private-acl.mjs'

const execute = promisify(execFile)
export const windowsSystem = name => path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', name)
export const powershell = () => windowsSystem('WindowsPowerShell/v1.0/powershell.exe')
export const processOptions = { timeout: 30_000, windowsHide: true, maxBuffer: 64 * 1024 }
// Cache only a successful identity lookup. A failed or cancelled first call
// must not poison later checks in the same host.
let cachedSid
async function aclCommand(file, args, signal, env) {
  for (let attempt = 0; ; attempt++) {
    signal?.throwIfAborted()
    try {
      return await execute(file, args, { ...processOptions, signal, env })
    } catch (error) {
      signal?.throwIfAborted()
      // Short-lived filesystem contention is common at first launch. Never
      // retry a rejected ACL, change the grantee or bypass verification.
      if (attempt >= 2 || !['EBUSY', 'EAGAIN', 'ETXTBSY'].includes(error.code)) fail('HELPER_STORAGE_FAILED')
      await delay(150 * (attempt + 1), undefined, { signal })
    }
  }
}
const isAdministrator = createWindowsAdministratorCheck({ execute, whoami: () => windowsSystem('whoami.exe'), options: processOptions })
export async function protectDirectory(input, { signal } = {}) {
  signal?.throwIfAborted()
  if (typeof input !== 'string' || !path.isAbsolute(input)) fail('HELPER_INVALID_INPUT')
  if (process.platform !== 'win32') {
    await fs.mkdir(input, { recursive: true, mode: 0o700 })
    const stat = await fs.lstat(input)
    if (!stat.isDirectory() || stat.isSymbolicLink() || (stat.mode & 0o077) || stat.uid !== process.getuid()) fail('HELPER_STORAGE_UNSAFE')
    const directory = await fs.realpath(input)
    signal?.throwIfAborted()
    return directory
  }

  const existing = await fs.lstat(input).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error))
  signal?.throwIfAborted()
  if (existing && (!existing.isDirectory() || existing.isSymbolicLink())) fail('HELPER_STORAGE_UNSAFE')
  // Prepare only parent folders without privileges; no sensitive files go there.
  if (!existing) await fs.mkdir(path.dirname(input), { recursive: true, mode: 0o700 })
  const directory = existing ? await fs.realpath(input) : path.join(await fs.realpath(path.dirname(input)), path.basename(input))
  if (!cachedSid) {
    const { stdout } = await aclCommand(windowsSystem('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], signal)
    signal?.throwIfAborted()
    cachedSid = stdout.match(/S-1-\d+(?:-\d+)+/)?.[0]
    if (!cachedSid) fail('HELPER_STORAGE_UNSAFE')
  }
  const currentSid = cachedSid
  if (existing) {
    // Existing stores keep their explicit rules. In particular an unexpected
    // Allow or Deny must never be silently cleared and accepted.
    await aclCommand(windowsSystem('icacls.exe'), [directory, '/inheritance:r', '/grant:r', `*${currentSid}:(OI)(CI)F`, '/grant:r', '*S-1-5-18:(OI)(CI)F'], signal)
  }
  // Create a new private root with its exact protected DACL in the same call.
  // A default Windows DACL can contain extra *explicit* rules, not just inherited
  // ones, so mkdir followed by icacls /inheritance:r does not always suffice.
  // CreateDirectory(path, security) never resets the ACL of an existing path.
  const create = existing ? '' : `
    $security=[System.Security.AccessControl.DirectorySecurity]::new();
    $security.SetAccessRuleProtection($true,$false);
    foreach($principal in (@($env:OFM_HELPER_ACL_SID,'S-1-5-18') | Select-Object -Unique)) {
      $id=[System.Security.Principal.SecurityIdentifier]::new($principal);
      $rule=[System.Security.AccessControl.FileSystemAccessRule]::new($id,[System.Security.AccessControl.FileSystemRights]::FullControl,([System.Security.AccessControl.InheritanceFlags]::ContainerInherit -bor [System.Security.AccessControl.InheritanceFlags]::ObjectInherit),[System.Security.AccessControl.PropagationFlags]::None,[System.Security.AccessControl.AccessControlType]::Allow);
      $security.AddAccessRule($rule);
    };
    [void][System.IO.Directory]::CreateDirectory($env:OFM_HELPER_ACL_PATH,$security);
  `
  // PowerShell 7 may leave a PSModulePath incompatible with WindowsPowerShell.
  // Read the same ACL through .NET without autoloading its Security module.
  // Serialize plain framework collections inside this same PowerShell process.
  // ConvertTo-Json can spend the entire launcher deadline formatting the result
  // even when Windows has already returned the full DACL.
  const script = `$ErrorActionPreference='Stop';
    ${create}
    $a=[System.IO.Directory]::GetAccessControl($env:OFM_HELPER_ACL_PATH);
    $r=[System.Collections.ArrayList]::new();
    $a.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier]) | ForEach-Object {
      $rule=[System.Collections.Generic.Dictionary[string,object]]::new();
      $rule.Add('sid',$_.IdentityReference.Value);
      $rule.Add('type',$_.AccessControlType.ToString());
      [void]$r.Add($rule);
    };
    $row=[System.Collections.Generic.Dictionary[string,object]]::new();
    $row.Add('owner',$a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value);
    $row.Add('rules',$r);
    $row.Add('protected',$a.AreAccessRulesProtected);
    [void][System.Reflection.Assembly]::Load('System.Web.Extensions, Version=4.0.0.0, Culture=neutral, PublicKeyToken=31bf3856ad364e35');
    $serializer=[System.Web.Script.Serialization.JavaScriptSerializer]::new();
    $serializer.MaxJsonLength=65536;
    [Console]::WriteLine($serializer.Serialize($row));
  `
  const { stdout } = await aclCommand(powershell(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], signal, { ...cleanPowerShellEnv(), OFM_HELPER_ACL_PATH: directory, ...(existing ? {} : { OFM_HELPER_ACL_SID: currentSid }) })
  let acl
  try { acl = JSON.parse(stdout.replace(/^\uFEFF/, '').trim()) } catch { fail('HELPER_STORAGE_FAILED') }
  const administrator = acl?.owner === WINDOWS_ADMINISTRATORS_SID ? await isAdministrator(signal) : false
  if ((!existing && acl?.protected !== true) || !isPrivateWindowsAcl(acl, currentSid, administrator)) fail('HELPER_STORAGE_UNSAFE')
  const stat = await fs.lstat(directory)
  if (!stat.isDirectory() || stat.isSymbolicLink() || (await fs.realpath(directory)).toLowerCase() !== directory.toLowerCase()) fail('HELPER_STORAGE_UNSAFE')
  signal?.throwIfAborted()
  return directory
}
export async function plain(file, { directory = false, missing = false } = {}) {
  let stat
  try { stat = await fs.lstat(file) } catch (error) { if (missing && error.code === 'ENOENT') return null; fail('HELPER_STORAGE_UNSAFE') }
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) fail('HELPER_STORAGE_UNSAFE')
  return stat
}
export function contained(root, target) {
  const relative = path.relative(path.resolve(root), path.resolve(target))
  if (!relative || relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) fail('HELPER_FILE_BOUNDARY')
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
  if (existing && (existing.isSymbolicLink() || !existing.isFile() || existing.nlink !== 1)) fail('HELPER_FILE_BOUNDARY')
  return target
}
async function inspectTree(target, count = { total: 0 }) {
  if (++count.total > 8192) fail('HELPER_FILE_BOUNDARY')
  const stat = await fs.lstat(target)
  if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1))) fail('HELPER_FILE_BOUNDARY')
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
  if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino) fail('HELPER_STORAGE_UNSAFE')
  if (executable && process.platform !== 'win32' && !(after.mode & 0o100)) fail('HELPER_NOT_READY')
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
  catch (error) { await handle?.close().catch(() => {}); if (error.code === 'EEXIST') fail('HELPER_RECOVERY_REQUIRED'); fail('HELPER_STORAGE_FAILED') }
  try {
    const exists = await plain(lock, { missing: true })
    if (exists) {
      let prior
      try { prior = JSON.parse(await fs.readFile(lock, 'utf8')) } catch { fail('HELPER_RECOVERY_REQUIRED') }
      if (!Number.isSafeInteger(prior?.pid) || prior.pid <= 0 || typeof prior.nonce !== 'string') fail('HELPER_RECOVERY_REQUIRED')
      if (alive(prior.pid)) fail('HELPER_MANAGER_LOCKED')
      await fs.unlink(lock)
    }
    await fs.writeFile(lock, JSON.stringify(owner), { flag: 'wx', mode: 0o600 })
  } finally { await fs.unlink(guard) }
  let done = false
  return async () => {
    if (done) return
    const actual = JSON.parse(await fs.readFile(lock, 'utf8'))
    if (actual.pid !== owner.pid || actual.nonce !== owner.nonce) fail('HELPER_RECOVERY_REQUIRED')
    await fs.unlink(lock); done = true
  }
}
