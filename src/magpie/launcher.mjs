import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { randomUUID } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify, inspect } from 'node:util'
import { openHelperManager, computeDependencyDigest, PLATFORM } from '../plugin-platform/helpers/index.mjs'
import { hashFile, plain, protectDirectory, managerLock, powershell, processOptions } from '../plugin-platform/helpers/filesystem.mjs'

const execute = promisify(execFile), SHA = /^[a-f0-9]{64}$/
const workerPath = fileURLToPath(new URL('./launcher-worker.mjs', import.meta.url))
const fail = code => { throw new WorkbenchLauncherError(code) }
export class WorkbenchLauncherError extends Error {
  constructor(code) { super(code); this.name = 'WorkbenchLauncherError'; this.code = code }
  toJSON() { return { code: this.code, message: this.code } }
}
const aborted = signal => { if (signal?.aborted) fail('MAGPIE_LAUNCHER_CANCELLED') }
const bounded = (value, fallback, maximum) => { value ??= fallback; if (!Number.isSafeInteger(value) || value < 1 || value > maximum) fail('MAGPIE_LAUNCHER_INVALID'); return value }
const helperFailures = { HELPER_CANCELLED: 'MAGPIE_LAUNCHER_CANCELLED', HELPER_TIMEOUT: 'MAGPIE_LAUNCHER_TIMEOUT', HELPER_REMOTE_FAILED: 'MAGPIE_LAUNCHER_NOT_READY', HELPER_PROCESS_EXITED: 'MAGPIE_LAUNCHER_PROCESS_EXITED', HELPER_PORT_BOUNDARY: 'MAGPIE_LAUNCHER_ADAPTER_OWNERSHIP_FAILED' }
const safe = error => error instanceof WorkbenchLauncherError ? error : new WorkbenchLauncherError(Object.hasOwn(helperFailures, error?.code) ? helperFailures[error.code] : 'MAGPIE_LAUNCHER_FAILED')
const equalPath = (a, b) => typeof a === 'string' && typeof b === 'string' && path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase()
async function canonical(directory) {
  if (typeof directory !== 'string' || !path.isAbsolute(directory)) fail('MAGPIE_LAUNCHER_INVALID')
  await plain(directory, { directory: true })
  if (!equalPath(await fs.realpath(directory), directory)) fail('MAGPIE_LAUNCHER_UNSAFE_PATH')
  return path.resolve(directory)
}
async function checked(file, expected) {
  if (typeof file !== 'string' || !path.isAbsolute(file) || !SHA.test(expected.sha256) || !Number.isSafeInteger(expected.size) || expected.size < 1) fail('MAGPIE_LAUNCHER_INVALID')
  if (!equalPath(await fs.realpath(file), file)) fail('MAGPIE_LAUNCHER_UNSAFE_PATH')
  const actual = await hashFile(file)
  if (actual.sha256 !== expected.sha256 || actual.size !== expected.size) fail('MAGPIE_LAUNCHER_DIGEST_MISMATCH')
  return actual
}
async function oracle(script) {
  const { stdout } = await execute(powershell(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(`$ErrorActionPreference='Stop';${script}`, 'utf16le').toString('base64')], processOptions)
  return JSON.parse(stdout.replace(/^\uFEFF/, '').trim())
}
async function verifyChild(info, rootPid, executable) {
  if (![rootPid, info.pid, info.webPort, info.gatewayPort].every(Number.isSafeInteger) || rootPid < 1 || info.pid < 1 || info.webPort < 1 || info.webPort > 65535 || info.gatewayPort < 1 || info.gatewayPort > 65535 || info.webPort === info.gatewayPort) fail('MAGPIE_LAUNCHER_OWNERSHIP_FAILED')
  const actual = await oracle(`$p=Get-CimInstance Win32_Process -Filter 'ProcessId = ${info.pid}';$ports=@(Get-NetTCPConnection -State Listen -LocalPort ${info.webPort},${info.gatewayPort} | Select-Object LocalAddress,LocalPort,OwningProcess);[pscustomobject]@{pid=$p.ProcessId;parent=$p.ParentProcessId;image=$p.ExecutablePath;created=$p.CreationDate.ToUniversalTime().Ticks.ToString();ports=$ports}|ConvertTo-Json -Depth 4 -Compress`)
  if (actual.pid !== info.pid || actual.parent !== rootPid || !equalPath(actual.image, executable) || !Array.isArray(actual.ports) || actual.ports.some(row => row.LocalAddress !== '127.0.0.1' || row.OwningProcess !== info.pid) || [info.webPort, info.gatewayPort].some(port => !actual.ports.some(row => row.LocalPort === port))) fail('MAGPIE_LAUNCHER_OWNERSHIP_FAILED')
  return actual
}
async function tree(rootPid) {
  if (!Number.isSafeInteger(rootPid) || rootPid < 1) return []
  const rows = await oracle(`$all=@(Get-CimInstance Win32_Process);$ids=@(${rootPid});for($i=0;$i -lt 32;$i++){$next=@($all|Where-Object {$ids -contains $_.ParentProcessId -and $ids -notcontains $_.ProcessId}|Select-Object -ExpandProperty ProcessId);if(!$next.Count){break};$ids+= $next};ConvertTo-Json -InputObject @($all|Where-Object {$ids -contains $_.ProcessId}|ForEach-Object {[pscustomobject]@{pid=$_.ProcessId;created=$_.CreationDate.ToUniversalTime().Ticks.ToString()}}) -Compress`)
  return rows === null ? [] : Array.isArray(rows) ? rows : [rows]
}
async function gone(rows) {
  if (!rows.length) return true
  const ids = rows.map(row => row.pid)
  const actual = await oracle(`$ids=@(${ids.join(',')});ConvertTo-Json -InputObject @(Get-CimInstance Win32_Process|Where-Object {$ids -contains $_.ProcessId}|ForEach-Object {[pscustomobject]@{pid=$_.ProcessId;created=$_.CreationDate.ToUniversalTime().Ticks.ToString()}}) -Compress`)
  const live = actual === null ? [] : Array.isArray(actual) ? actual : [actual]
  return !rows.some(row => live.some(value => value.pid === row.pid && value.created === row.created))
}
const ref = entry => ({ id: entry.descriptor.id, version: entry.descriptor.version, sha256: entry.descriptor.sha256 })
const finalize = entry => { entry.descriptor.sha256 = computeDependencyDigest(entry); return entry }
class PrivateHeaders {
  constructor(cookie) { this.cookie = cookie; this.accept = 'application/json'; Object.freeze(this) }
  toJSON() { return { authenticated: true } }
  [inspect.custom]() { return { authenticated: true } }
}

function requestPath(method, target) {
  if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'].includes(method) || typeof target !== 'string' || target.length > 8192 || !target.startsWith('/') || target.startsWith('//') || /[\\\u0000-\u0020\u007f#]/.test(target)) fail('MAGPIE_LAUNCHER_REQUEST_DENIED')
  const pathname = target.split('?')[0]
  if (pathname.includes('%') || pathname.includes('//') || new URL(target, 'http://127.0.0.1').pathname !== pathname) fail('MAGPIE_LAUNCHER_REQUEST_DENIED')
  const route = pathname.toLowerCase().replace(/\/+$/, '')
  if (/^\/api\/(update|restart|quit)(\/|$)/.test(route) || /^\/api\/settings(\/|$)/.test(route) && !['GET', 'HEAD'].includes(method)) fail('MAGPIE_LAUNCHER_REQUEST_DENIED')
  return target
}

/** Host-private adapter. Explicit runtime bytes and reviewed provenance are required. */
export async function createWorkbenchLauncher(options = {}) {
  try { return await initializeLauncher(options) } catch (error) { throw safe(error) }
}
async function initializeLauncher(options) {
  if (process.platform !== 'win32') fail('MAGPIE_LAUNCHER_PLATFORM_NOT_READY')
  const { nodeRuntime: node, policy, authorize, purpose = 'production' } = options
  if (!node || node.platform !== PLATFORM || !/^\d+\.\d+\.\d+$/.test(node.version) || typeof policy !== 'function' || typeof authorize !== 'function' || !['production', 'mechanism-fixture'].includes(purpose)) fail('MAGPIE_LAUNCHER_INVALID')
  const license = node.license
  if (!license || license.spdx !== 'MIT' || typeof license.source !== 'string' || license.source.length > 500 || !(license.kind === 'host-reviewed' && /^https:\/\//.test(license.source) || purpose === 'mechanism-fixture' && license.kind === 'fixture-notice' && license.source.startsWith('fixture:'))) fail('MAGPIE_LAUNCHER_LICENSE_NOT_READY')
  await checked(node.executable, node); await checked(license.path, license)
  const worker = await hashFile(workerPath)
  const readyTimeoutMs = bounded(options.readyTimeoutMs, 20000, 30000), lifetimeMs = bounded(options.lifetimeMs, 86400000, 86400000)
  const permissions = { process: true, files: 'session', ports: 'none', network: [] }
  const runtime = finalize({ descriptor: { id: 'ofm-workbench-node', version: node.version, platforms: [PLATFORM], sha256: '0'.repeat(64), runtime: 'node', optional: false, size: node.size + license.size }, platform: PLATFORM,
    files: [{ path: 'node.exe', sha256: node.sha256, size: node.size, executable: true, source: { kind: 'local', path: node.executable } }, { path: 'LICENSE.node', sha256: license.sha256, size: license.size, source: { kind: 'local', path: license.path } }], requires: [], permissions,
    purpose: `Explicit host Node ${node.version}; license ${license.kind}: ${license.source}. Fixture notice is not an actual Node license inventory.` })
  const wrapper = finalize({ descriptor: { id: 'ofm-workbench-launcher', version: '1.0.0', platforms: [PLATFORM], sha256: '0'.repeat(64), runtime: 'cli', optional: false, size: worker.size }, platform: PLATFORM,
    files: [{ path: 'launcher-worker.mjs', ...worker, source: { kind: 'local', path: workerPath } }], requires: [ref(runtime)],
    launch: { runtime: ref(runtime), executable: 'node.exe', args: [{ file: 'launcher-worker.mjs' }], maxProcesses: 16, maxMemoryBytes: 1024 * 1024 * 1024 }, permissions: { ...permissions, ports: 'loopback' },
    rpc: { methods: ['launch', 'check'], hostOperations: [], maxFrameBytes: 65536, maxPending: 2 }, purpose: 'OFM wrapper owns an explicitly selected Magpie CLI child, private profile and authenticated loopback health. External executable/profile access is host-reviewed by the launcher authorization disclosure.' })
  const manager = await openHelperManager({ directory: options.directory, lock: { format: 'ofm-helper-lock/1', dependencies: [runtime, wrapper] }, policy, authorize })
  try { await manager.prepare(ref(wrapper), { timeoutMs: 30000 }) } catch (error) { await manager.close(); throw safe(error) }
  const sessions = new Set(), starts = new Set(); let closed = false, closing
  const summary = () => ({ state: closed ? 'closed' : 'available', platform: PLATFORM, active: sessions.size, nodeVersion: node.version, nodeLicense: license.kind, purpose })
  const launcher = {
    async start(input = {}) {
      if (closed) fail('MAGPIE_LAUNCHER_CLOSED')
      aborted(input.signal)
      if (input.platform !== PLATFORM || !/^v\d+\.\d+\.\d+$/.test(input.version) || !SHA.test(input.sha256) || JSON.stringify(input.args) !== '["web"]' || typeof input.executable !== 'string' || !path.isAbsolute(input.executable)) fail('MAGPIE_LAUNCHER_INVALID')
      const controller = new AbortController(), abort = () => controller.abort(), timer = setTimeout(abort, readyTimeoutMs)
      input.signal?.addEventListener('abort', abort, { once: true }); timer.unref()
      let helper, release, rootPid, info, ownership, initialized = false, stopping, state = 'starting', cleanupRequired = false
      const knownProcesses = []
      const operation = { controller, promise: null }; starts.add(operation)
      const status = () => ({ state: state === 'ready' && helper?.status().state !== 'ready' ? 'process-exited' : state, owned: initialized && helper?.status().state === 'ready' && state === 'ready', version: input.version, nodeLicense: license.kind })
      const stop = () => {
        if (stopping) return stopping
        state = 'stopping'
        stopping = (async () => {
          let observationFailed = false
          try {
            if (rootPid) for (const row of await tree(rootPid)) if (!knownProcesses.some(value => value.pid === row.pid && value.created === row.created)) knownProcesses.push(row)
          } catch { observationFailed = true }
          controller.abort()
          await helper?.stop()
          if (ownership && !knownProcesses.some(row => row.pid === ownership.pid && row.created === ownership.created)) knownProcesses.push({ pid: ownership.pid, created: ownership.created })
          if (observationFailed || !await gone(knownProcesses)) fail('MAGPIE_LAUNCHER_STOP_FAILED')
          await release?.(); release = null; state = 'stopped'; sessions.delete(handle)
          return { stopped: true }
        })().catch(() => { state = 'cleanup-required'; cleanupRequired = true; stopping = null; fail('MAGPIE_LAUNCHER_STOP_FAILED') })
        return stopping
      }
      let connection
      const handle = { async ready({ signal } = {}) {
        try {
          aborted(signal); if (!initialized || status().state !== 'ready') fail('MAGPIE_LAUNCHER_NOT_READY')
          await helper.call('check', {}, { signal, timeoutMs: 3000 })
          const actual = await verifyChild(info, rootPid, input.executable)
          if (actual.created !== ownership.created) fail('MAGPIE_LAUNCHER_OWNERSHIP_FAILED')
          aborted(signal); return { ready: true, owned: true }
        }
        catch (error) { await stop(); throw safe(error) }
      }, status, stop, connection() {
        if (status().state !== 'ready' || !status().owned) fail('MAGPIE_LAUNCHER_NOT_READY')
        // This capability and its request headers belong only to the trusted
        // host proxy. Never publish them or forward arbitrary UI headers.
        connection ??= Object.freeze({ origin: `http://127.0.0.1:${info.webPort}`, gatewayOrigin: `http://127.0.0.1:${info.gatewayPort}`, pid: info.pid,
          headersFor({ method, path: target } = {}) {
            if (status().state !== 'ready' || !status().owned) fail('MAGPIE_LAUNCHER_NOT_READY')
            requestPath(method, target)
            return new PrivateHeaders(`magpie_web_${info.webPort}=${info.token}`)
          }, toJSON: () => ({ connected: status().owned }), [inspect.custom]: () => ({ connected: status().owned }) })
        return connection
      }, toJSON: status, [inspect.custom]: status }
      operation.promise = (async () => {
        try {
          const stat = await plain(input.executable); await checked(input.executable, { sha256: input.sha256, size: stat.size }); aborted(controller.signal)
          await canonical(path.dirname(input.executable))
          for (const name of ['data', '.portable']) if (await fs.lstat(path.join(path.dirname(input.executable), name)).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error))) fail('MAGPIE_LAUNCHER_UNSAFE_PATH')
          const dataDir = await canonical(input.dataDir)
          await protectDirectory(dataDir); release = await managerLock(dataDir); aborted(controller.signal)
          // Unlike F24's generic session grant, this disclosure explicitly names
          // the selected external executable and persistent profile authority.
          const decision = authorize({ packageId: 'ofm-workbench' }, { operation: 'workbench.launch', executable: input.executable, dataDir, version: input.version, sha256: input.sha256, platform: input.platform, loopback: true, nodeLicense: license.kind })
          if (decision !== true) { if (decision?.then) Promise.resolve(decision).catch(() => {}); fail('MAGPIE_LAUNCHER_DENIED') }
          helper = await manager.start({ dependency: ref(wrapper), packageId: 'ofm-workbench', sessionId: randomUUID(), permissions: { helpers: [wrapper.descriptor.id], storage: true, network: [] } }, { signal: controller.signal, readyTimeoutMs, lifetimeMs })
          rootPid = Number((await helper.readFile('.process-owner')).toString('utf8'))
          info = await helper.call('launch', { executable: input.executable, dataDir, version: input.version, sha256: input.sha256, nodeVersion: node.version, timeoutMs: readyTimeoutMs }, { signal: controller.signal, timeoutMs: readyTimeoutMs })
          if (info.wrapperPid !== rootPid || typeof info.token !== 'string' || !/^[a-f0-9]{64}$/.test(info.token)) fail('MAGPIE_LAUNCHER_OWNERSHIP_FAILED')
          ownership = await verifyChild(info, rootPid, input.executable); aborted(controller.signal)
          initialized = true; state = 'ready'; sessions.add(handle); return handle
        } catch (error) {
          try { await stop() } catch { sessions.add(handle); cleanupRequired = true }
          if (cleanupRequired) fail('MAGPIE_LAUNCHER_STOP_FAILED')
          throw safe(error)
        } finally { clearTimeout(timer); input.signal?.removeEventListener('abort', abort); starts.delete(operation) }
      })()
      return operation.promise
    },
    status: summary, toJSON: summary, [inspect.custom]: summary,
    close() {
      if (closing) return closing
      closed = true; for (const operation of starts) operation.controller.abort()
      closing = (async () => { await Promise.allSettled([...starts].map(operation => operation.promise)); for (const session of [...sessions]) await session.stop(); await manager.close() })().catch(error => { closing = null; throw safe(error) })
      return closing
    },
  }
  return launcher
}
