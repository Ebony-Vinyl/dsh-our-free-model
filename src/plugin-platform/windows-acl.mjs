import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawn, execFile } from 'node:child_process'
import { createInterface } from 'node:readline'
import { promisify } from 'node:util'

export const windowsSystem = name => {
  const root = process.env.SystemRoot
  if (typeof root !== 'string' || !path.win32.isAbsolute(root) || root.startsWith('\\\\')) throw new Error('WINDOWS_ACL_UNSAFE')
  return path.join(root, 'System32', name)
}
export const powershell = () => windowsSystem('WindowsPowerShell/v1.0/powershell.exe')
export const processOptions = { timeout: 30_000, windowsHide: true, maxBuffer: 64 * 1024 }
const execute = promisify(execFile)
const stateKey = Symbol.for('ofm.windows-acl.v1')
const state = globalThis[stateKey] ??= { workers: [], queue: [], cache: new Map(), pending: new Map(), sequence: 0 }
const script = `$ErrorActionPreference='Stop';[Console]::InputEncoding=[System.Text.UTF8Encoding]::new($false);[Console]::OutputEncoding=[System.Text.UTF8Encoding]::new($false);while($null -ne ($line=[Console]::ReadLine())){try{$q=ConvertFrom-Json $line;$rows=@(foreach($p in $q.paths){$a=if([System.IO.Directory]::Exists($p)){[System.IO.Directory]::GetAccessControl($p)}else{[System.IO.File]::GetAccessControl($p)};[pscustomobject]@{owner=$a.GetOwner([System.Security.Principal.SecurityIdentifier]).Value;sddl=$a.GetSecurityDescriptorSddlForm([System.Security.AccessControl.AccessControlSections]::All);rules=@($a.GetAccessRules($true,$true,[System.Security.Principal.SecurityIdentifier])|ForEach-Object{[pscustomobject]@{sid=$_.IdentityReference.Value;type=$_.AccessControlType.ToString()}})}});$result=[pscustomobject]@{id=$q.id;ok=$true;rows=$rows}}catch{$result=[pscustomobject]@{id=$q.id;ok=$false}};[Console]::WriteLine((ConvertTo-Json -InputObject $result -Depth 6 -Compress))}`

function references(worker, active) {
  for (const handle of [worker.child, worker.child.stdin, worker.child.stdout, worker.child.stderr]) handle?.[active ? 'ref' : 'unref']?.()
}

function pump() {
  while (state.queue.length) {
    let worker = state.workers.find(row => !row.current)
    if (!worker && state.workers.length < 2) worker = createWorker()
    if (!worker) return
    const request = state.queue.shift()
    worker.current = request
    clearTimeout(worker.idle)
    references(worker, true)
    request.timer = setTimeout(() => worker.fail(), processOptions.timeout)
    worker.child.stdin.write(JSON.stringify({ id: request.id, paths: request.paths }) + '\n', error => { if (error) worker.fail() })
  }
}

function createWorker() {
  const child = spawn(powershell(), ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] })
  const worker = { child, current: null, idle: null, ended: false }
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })
  worker.fail = () => {
    if (worker.ended) return
    worker.ended = true
    clearTimeout(worker.idle)
    const index = state.workers.indexOf(worker)
    if (index !== -1) state.workers.splice(index, 1)
    if (worker.current) {
      clearTimeout(worker.current.timer)
      worker.current.reject(new Error('WINDOWS_ACL_UNSAFE'))
      worker.current = null
    }
    lines.close()
    child.kill()
    pump()
  }
  child.on('error', worker.fail)
  child.on('exit', worker.fail)
  child.stdin.on('error', worker.fail)
  child.stderr.resume()
  lines.on('line', line => {
    let result
    try { result = JSON.parse(line) } catch { worker.fail(); return }
    const request = worker.current
    if (!request || result.id !== request.id || line.length > 256 * 1024) { worker.fail(); return }
    clearTimeout(request.timer)
    worker.current = null
    if (result.ok === true && Array.isArray(result.rows) && result.rows.length === request.paths.length) request.resolve(result.rows)
    else request.reject(new Error('WINDOWS_ACL_UNSAFE'))
    references(worker, false)
    worker.idle = setTimeout(worker.fail, 10_000)
    worker.idle.unref()
    pump()
  })
  state.workers.push(worker)
  return worker
}

async function currentSid() {
  state.sid ??= execute(windowsSystem('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], processOptions).then(({ stdout }) => {
    const sid = stdout.match(/S-1-\d+(?:-\d+)+/)?.[0]
    if (!sid) throw new Error('WINDOWS_ACL_UNSAFE')
    return sid
  }).catch(error => { state.sid = undefined; throw error })
  return state.sid
}

async function verify(paths) {
  const owner = await currentSid()
  const rows = await new Promise((resolve, reject) => {
    state.queue.push({ id: ++state.sequence, paths, resolve, reject })
    pump()
  })
  for (let index = 0; index < paths.length; index++) {
    const file = paths[index], row = rows[index], stat = await fs.lstat(file)
    if (stat.isSymbolicLink() || (!stat.isDirectory() && (!stat.isFile() || stat.nlink !== 1)) || typeof row.sddl !== 'string') throw new Error('WINDOWS_ACL_UNSAFE')
    const aclDigest = createHash('sha256').update(row.sddl).digest('hex')
    const signature = `${stat.dev}:${stat.ino}:${stat.mtimeMs}:${stat.ctimeMs}:${aclDigest}`
    const key = path.resolve(file).toLowerCase()
    if (state.cache.get(key) === signature) continue
    state.cache.delete(key)
    if (row.owner !== owner || !Array.isArray(row.rules) || !row.rules.some(rule => rule.sid === owner && rule.type === 'Allow') || row.rules.some(rule => rule.type !== 'Allow' || ![owner, 'S-1-5-18'].includes(rule.sid))) throw new Error('WINDOWS_ACL_UNSAFE')
    state.cache.set(key, signature)
    if (state.cache.size > 512) state.cache.delete(state.cache.keys().next().value)
  }
}

export async function verifyWindowsPrivatePaths(paths) {
  try { await verify(paths) }
  catch (error) { for (const file of paths) state.cache.delete(path.resolve(file).toLowerCase()); throw error }
}

export async function protectWindowsDirectory(directory) {
  const key = path.resolve(directory).toLowerCase()
  if (state.pending.has(key)) return state.pending.get(key)
  const pending = (async () => {
    if (!state.cache.has(key)) {
      const owner = await currentSid()
      await execute(windowsSystem('icacls.exe'), [directory, '/inheritance:r', '/grant:r', `*${owner}:(OI)(CI)F`, '/grant:r', '*S-1-5-18:(OI)(CI)F'], processOptions)
    }
    await verifyWindowsPrivatePaths([directory])
  })()
  state.pending.set(key, pending)
  try { await pending } finally { state.pending.delete(key) }
}
