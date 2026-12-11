import fs from 'node:fs/promises'
import { constants, lstatSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { spawn } from 'node:child_process'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { managerLock, protectDirectory, writeAtomic } from '../plugin-platform/helpers/filesystem.mjs'
import { fail, safe } from './errors.mjs'
import { portsReleased, preflightProcesses, readProcess, snapshotProcesses, verifyListeners } from './posix-processes.mjs'

const ledger = 'posix-processes.json'
const format = 'ofm-magpie-processes/1'
const unconfirmed = 'MAGPIE_STOP_UNCONFIRMED'
const intervalMs = 1250
const validPid = value => Number.isSafeInteger(value) && value > 1 && value <= 0x7fffffff
const validPort = value => Number.isSafeInteger(value) && value > 0 && value <= 65535
const hasIdentity = row => row && validPid(row.pid) && validPid(row.pgid) && validPid(row.sid) && /^\d+(?:\.\d+)?$/.test(row.start)
const live = row => row && !row.exited
const same = (record, row) => live(row) && record.pid === row.pid && record.start === row.start
const identity = ({ pid, start, pgid, sid }) => ({ pid, start, pgid, sid })
const pause = ms => delay(ms)

// Magpie's local stdio MCP commands start in independent sessions (including
// a user explicitly configuring codex-relay). The normal Web shutdown has
// no desktop relay handoff. The registry keeps observed descendants after
// reparenting. A process born and detached between snapshots can be missed if
// its parent has already exited before the next snapshot.
// A: https://github.com/yetone/magpie/blob/e233918c99e2e640a663ef00921b280b8f6b7fac/internal/proc/tree_other.go#L16
// A2: https://github.com/yetone/magpie/blob/e233918c99e2e640a663ef00921b280b8f6b7fac/internal/gui/web.go#L172
//     https://github.com/yetone/magpie/blob/e233918c99e2e640a663ef00921b280b8f6b7fac/internal/library/mcp_check.go#L871
export function collectProcesses(table, known) {
  const byParent = new Map(), owned = new Map()
  for (const row of table.values()) {
    if (!live(row)) continue
    const children = byParent.get(row.ppid) ?? []
    children.push(row)
    byParent.set(row.ppid, children)
  }
  const add = row => {
    if (!hasIdentity(row)) fail('MAGPIE_POSIX_TOOLS_UNAVAILABLE')
    owned.set(row.pid, identity(row))
  }
  for (const record of known) {
    const row = table.get(record.pid)
    if (live(row) && (!row.start || same(record, row))) add(row)
  }
  // Map iteration visits newly added descendants and avoids cycles.
  for (const pid of owned.keys()) for (const row of byParent.get(pid) ?? []) if (!owned.has(row.pid)) add(row)
  return [...owned.values()]
}

export async function signalProcess(record, signal, inspect = readProcess, send = process.kill) {
  if (!hasIdentity(record)) return
  const current = await inspect(record.pid)
  if (!hasIdentity(current) || !same(record, current)) return
  const receiver = current.pgid === current.pid ? -current.pid : current.pid
  try { send(receiver, signal) } catch (error) { if (error.code !== 'ESRCH') throw error }
}

async function stopProcesses(record, capture) {
  // If the product never recorded the process it started, an empty table
  // cannot attest to cleanup after a supervisor crash.
  if (!record.root && record.phase === 'launching') fail(unconfirmed)
  let table = await capture()
  if (record.root && same(record.root, table.get(record.root.pid))) {
    await signalProcess(record.root, 'SIGTERM')
    // Allow the upstream Web shutdown to save sessions and stop its own MCP
    // children before the supervisor cleans what remains.
    const gracefulUntil = performance.now() + 1500
    do {
      await pause(100)
      table = await capture()
    } while (performance.now() < gracefulUntil && same(record.root, table.get(record.root.pid)))
  }
  for (const row of record.processes) await signalProcess(row, 'SIGTERM')
  if (record.processes.length) await pause(350)
  const deadline = performance.now() + 4500
  do {
    table = await capture()
    const rootAlive = record.root && same(record.root, table.get(record.root.pid))
    const groupAlive = record.root && [...table.values()].some(row => live(row) && row.pgid === record.root.pgid)
    if (!rootAlive && !groupAlive && !record.processes.length && await portsReleased(record.ports)) return
    if (rootAlive) await signalProcess(record.root, 'SIGKILL')
    for (const row of record.processes) await signalProcess(row, 'SIGKILL')
    await pause(90)
  } while (performance.now() < deadline)
  fail(unconfirmed)
}

async function readLedger(directory) {
  try {
    const file = path.join(directory, ledger), stat = await fs.lstat(file)
    if (!stat.isFile() || stat.nlink !== 1 || (stat.mode & 0o077) || stat.uid !== process.getuid() || stat.size > 2 * 1024 * 1024) fail(unconfirmed)
    const value = JSON.parse(await fs.readFile(file, 'utf8'))
    if (value?.format !== format || !['launching', 'running', 'stopped'].includes(value.phase) ||
      typeof value.boot !== 'string' || !hasIdentity(value.supervisor) || (value.root !== null && (!hasIdentity(value.root) || value.root.pid !== value.root.pgid || value.root.pid !== value.root.sid)) ||
      !Array.isArray(value.processes) || !value.processes.every(hasIdentity) ||
      !Array.isArray(value.ports) || value.ports.length !== 2 || !value.ports.every(validPort) || value.ports[0] === value.ports[1]) fail(unconfirmed)
    return value
  } catch (error) {
    if (error.code === 'ENOENT') return null
    fail(unconfirmed)
  }
}

async function spawnVerified({ executable, sha256 }, args, options, signal) {
  let handle
  try {
    const parent = path.dirname(executable), directory = await fs.lstat(parent)
    if (!directory.isDirectory() || directory.uid !== process.getuid() || (directory.mode & 0o077)) fail('MAGPIE_POSIX_PROFILE_UNSAFE')
    for (const name of ['data', '.portable']) {
      const exists = await fs.lstat(path.join(parent, name)).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error))
      if (exists) fail('MAGPIE_POSIX_PROFILE_UNSAFE')
    }
    handle = await fs.open(executable, constants.O_RDONLY | constants.O_NOFOLLOW)
    const original = await handle.stat()
    if (!original.isFile() || original.nlink !== 1 || original.uid !== process.getuid() || (original.mode & 0o077) ||
      !(original.mode & 0o100)) fail('MAGPIE_LAUNCHER_DIGEST_MISMATCH')
    const hash = createHash('sha256')
    for await (const bytes of handle.createReadStream({ autoClose: false, signal })) hash.update(bytes)
    if (hash.digest('hex') !== sha256) fail('MAGPIE_LAUNCHER_DIGEST_MISMATCH')
    if (signal.aborted) fail('MAGPIE_CANCELLED')
    // Recheck the path immediately before spawn while the hashed inode is
    // still open. The version slot and the profile are private to this user.
    const actual = lstatSync(executable)
    if (realpathSync(executable) !== executable || !actual.isFile() || actual.nlink !== 1 ||
      !['dev', 'ino', 'mode', 'size', 'mtimeMs', 'ctimeMs'].every(field => actual[field] === original[field])) fail('MAGPIE_LAUNCHER_DIGEST_MISMATCH')
    const child = spawn(executable, args, { ...options, detached: true })
    child.on('error', () => {})
    return child
  } catch (error) { throw safe(error, signal.aborted ? 'MAGPIE_CANCELLED' : 'MAGPIE_LAUNCHER_DIGEST_MISMATCH') }
  finally { await handle?.close().catch(() => {}) }
}

export function servePosixSupervisor({ launch, check }) {
  const abort = new AbortController()
  let directory, release, record, child, starting, stopping, monitoring, scan, timer
  let ready = false, terminal = false
  let unknownLedger = false
  const send = message => new Promise(resolve => {
    if (!process.connected) return resolve()
    try { process.send(message, () => resolve()) } catch { resolve() }
  })
  const save = () => writeAtomic(directory, ledger, record)
  const capture = () => {
    if (!scan) {
      scan = (async () => {
        const table = await snapshotProcesses()
        if (record) {
          const known = record.root ? [record.root, ...record.processes] : record.processes
          const observed = collectProcesses(table, known).filter(row => row.pid !== record.root?.pid)
          if (JSON.stringify(observed) !== JSON.stringify(record.processes)) {
            await writeAtomic(directory, ledger, { ...record, processes: observed })
            record.processes = observed
          }
        }
        return table
      })().finally(() => { scan = null })
    }
    return scan
  }
  const finish = async message => {
    await release?.()
    terminal = true
    await send(message)
    if (process.connected) process.disconnect()
  }
  const clean = async () => {
    if (!record || record.phase === 'stopped') return
    await stopProcesses(record, capture)
    // Commit completion only after the process/port checks and a durable
    // write. Keep the previous ledger if writing completion failed.
    await writeAtomic(directory, ledger, { ...record, phase: 'stopped', processes: [] })
    record.phase = 'stopped'
  }
  const stop = (reason = null) => {
    if (terminal) return Promise.resolve()
    if (stopping) return stopping
    abort.abort()
    clearInterval(timer)
    stopping = (async () => {
      await send({ type: 'stopping' })
      await starting?.catch(() => {})
      await monitoring?.catch(() => {})
      try {
        if (unknownLedger) fail(unconfirmed)
        if (record?.phase === 'launching' && !child) {
          // While this supervisor is still serving we know spawn never ran.
          // A recovery supervisor cannot infer that from a launching ledger.
          if (record === prepared) {
            if (!await portsReleased(record.ports)) fail(unconfirmed)
            await writeAtomic(directory, ledger, { ...record, phase: 'stopped' })
            record.phase = 'stopped'
          }
        }
        await clean()
        await finish({ type: 'stopped', reason })
      } catch {
        await send({ type: 'failed', code: unconfirmed })
        if (!process.connected) await finish({ type: 'failed', code: unconfirmed }).catch(() => {})
      }
    })().finally(() => { stopping = null })
    return stopping
  }

  let prepared
  const start = async ({ directory: requested, input, recover }) => {
    const { self, boot } = await preflightProcesses()
    directory = await protectDirectory(requested).catch(() => fail('MAGPIE_POSIX_PROFILE_UNSAFE'))
    if (directory !== requested) fail('MAGPIE_POSIX_PROFILE_UNSAFE')
    unknownLedger = true
    release = await managerLock(directory).catch(() => fail(unconfirmed))
    record = await readLedger(directory)
    unknownLedger = false
    if (record?.phase !== 'stopped' && record) {
      if (record.boot !== boot) {
        // Linux starttime is relative to boot. Never signal a PID from
        // another boot, even if its numerical start tick matches.
        record = { ...record, boot, root: null, processes: [], phase: 'running' }
      }
      await clean()
    }
    if (recover || abort.signal.aborted) return null
    if (await protectDirectory(input.dataDir).catch(() => fail('MAGPIE_POSIX_PROFILE_UNSAFE')) !== input.dataDir) fail('MAGPIE_POSIX_PROFILE_UNSAFE')
    return launch(input, {
      signal: abort.signal,
      async prepare(info) {
        record = prepared = { format, boot, supervisor: identity(self), root: null,
          phase: 'launching', ports: [info.webPort, info.gatewayPort], processes: [] }
        await save()
      },
      spawn(input, args, options) { return spawnVerified(input, args, options, abort.signal) },
      async started(spawned) {
        child = spawned
        if (!spawned.pid) { child = null; fail('MAGPIE_LAUNCHER_NOT_READY') }
        spawned.once('exit', () => void stop('MAGPIE_PROCESS_EXITED'))
        const root = await readProcess(spawned.pid)
        if (!hasIdentity(root) || !live(root) || root.ppid !== process.pid || root.pgid !== root.pid || root.sid !== root.pid) fail(unconfirmed)
        record.root = identity(root)
        record.phase = 'running'
        await save()
        await capture()
        if (!abort.signal.aborted) timer = setInterval(tick, intervalMs)
      },
      checkPorts,
      failed() { void stop('MAGPIE_PROCESS_EXITED') },
    })
  }
  const checkPorts = async () => {
    if (!same(record.root, await readProcess(record.root.pid))) fail('MAGPIE_PROCESS_EXITED')
    return verifyListeners(record.root.pid, record.ports)
  }
  const tick = () => {
    if (abort.signal.aborted) return
    const failed = error => void stop(safe(error, 'MAGPIE_LAUNCHER_NOT_READY').code)
    const scanning = capture()
    scanning.catch(failed)
    if (!ready || monitoring) return
    monitoring = scanning.then(async () => {
      if (!await checkPorts()) fail('MAGPIE_POSIX_PORT_OWNERSHIP')
      await check()
    }).finally(() => { monitoring = null })
    monitoring.catch(failed)
  }

  process.on('message', message => {
    if (message?.type === 'stop') { void stop(); return }
    if (message?.type !== 'start' || starting || terminal || stopping) return
    starting = start(message)
    starting.then(info => {
      if (!info) return stop()
      if (abort.signal.aborted) return
      ready = true
      void send({ type: 'ready', info })
    }, error => void stop(safe(error, 'MAGPIE_LAUNCHER_NOT_READY').code))
  })
  process.once('disconnect', () => void stop())
  process.on('SIGTERM', () => void stop())
  process.on('SIGINT', () => void stop())
  if (!process.connected) void stop()
}
