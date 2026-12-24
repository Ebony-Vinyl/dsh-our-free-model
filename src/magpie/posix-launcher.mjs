import { fork } from 'node:child_process'
import fs from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { inspect } from 'node:util'
import { protectDirectory } from '../plugin-platform/helpers/filesystem.mjs'
import { aborted, bounded, fail, waitFor, WorkbenchError } from './errors.mjs'
import { workbenchConnection } from './launcher-connection.mjs'

const supervisorPath = fileURLToPath(new URL('../plugin-platform/dist/magpie-posix.mjs', import.meta.url))
export const posixWorkbench = ['darwin', 'linux'].includes(process.platform)
const platform = process.platform + '-' + process.arch
const unconfirmed = 'MAGPIE_STOP_UNCONFIRMED'
const validPort = value => Number.isSafeInteger(value) && value >= 1 && value <= 65535
const validInfo = info => Number.isSafeInteger(info?.pid) && info.pid > 1 &&
  validPort(info.webPort) && validPort(info.gatewayPort) && info.webPort !== info.gatewayPort && /^[a-f0-9]{64}$/.test(info.token)
const knownCode = (code, fallback) => typeof code === 'string' && /^MAGPIE_[A-Z0-9_]{1,90}$/.test(code) ? code : fallback

function supervise(directory, input, timeoutMs, released) {
  const initial = Promise.withResolvers()
  initial.promise.catch(() => {})
  let worker, stopping, connection, state = 'starting', code = null, timer
  const status = () => ({ state, owned: state === 'ready' && worker?.connected === true, error: code, version: input.version })
  const reject = failure => initial.reject(new WorkbenchError(failure))
  const unverified = () => {
    state = 'cleanup-required'
    code = unconfirmed
    reject(unconfirmed)
    stopping?.reject(new WorkbenchError(unconfirmed))
    stopping = null
  }
  const settled = reason => {
    clearTimeout(timer)
    state = 'stopped'
    code = knownCode(reason, null)
    reject(code || 'MAGPIE_LAUNCHER_NOT_READY')
    stopping?.resolve({ stopped: true })
    stopping = null
    released()
  }
  const startWorker = recover => {
    let next
    try {
      // The IPC channel closes even when the host is killed. The supervisor
      // runs outside the host and Magpie groups and stops its own registry.
      next = fork(supervisorPath, ['--posix'], { cwd: directory, detached: true, execArgv: [],
        env: { LC_ALL: 'C', PATH: '/usr/bin:/bin', HOME: directory, ELECTRON_RUN_AS_NODE: '1' },
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
      })
    } catch { unverified(); return }
    worker = next
    next.on('error', () => {})
    next.on('message', message => {
      if (worker !== next) return
      switch (message?.type) {
        case 'ready':
          if (state !== 'starting') break
          if (!validInfo(message.info)) { void stop().catch(() => {}); break }
          clearTimeout(timer)
          state = 'ready'
          connection = workbenchConnection(message.info, () => status().owned, fail)
          initial.resolve({ ready: true, owned: true })
          break
        case 'stopping': state = 'stopping'; break
        case 'stopped': settled(message.reason); break
        case 'failed': unverified(); break
      }
    })
    next.once('close', () => {
      if (worker !== next) return
      worker = null
      if (state === 'stopped') return
      if (recover) unverified()
      else {
        clearTimeout(timer)
        state = 'stopping'
        startWorker(true)
      }
    })
    next.send({ type: 'start', directory, recover,
      input: { executable: input.executable, dataDir: input.dataDir, version: input.version, sha256: input.sha256,
        nodeVersion: process.versions.node, timeoutMs },
    }, () => {})
  }
  const stop = () => {
    if (state === 'stopped') return Promise.resolve({ stopped: true })
    if (stopping) return stopping.promise
    const pending = stopping = Promise.withResolvers()
    clearTimeout(timer)
    state = 'stopping'
    if (worker?.connected) worker.send({ type: 'stop' }, () => {})
    else if (!worker) startWorker(true)
    return pending.promise
  }
  startWorker(false)
  timer = setTimeout(() => {
    if (state !== 'starting') return
    reject('MAGPIE_LAUNCHER_TIMEOUT')
    void stop().catch(() => {})
  }, timeoutMs + 3000)
  timer.unref()
  return {
    async ready({ signal } = {}) {
      const result = await (signal ? waitFor(initial.promise, signal) : initial.promise)
      if (!status().owned) fail(code || 'MAGPIE_LAUNCHER_NOT_READY')
      return result
    },
    status, stop,
    connection() { if (!status().owned) fail('MAGPIE_LAUNCHER_NOT_READY'); return connection },
    toJSON: status, [inspect.custom]: status,
  }
}

export function createPosixWorkbenchLauncher({ directory, readyTimeoutMs } = {}) {
  if (!posixWorkbench || typeof directory !== 'string' || !path.isAbsolute(directory)) fail('MAGPIE_LAUNCHER_INVALID')
  const timeoutMs = bounded(readyTimeoutMs, 15000, 30000)
  let current, closed = false
  const status = () => ({ state: closed ? 'closed' : 'available', platform, active: current ? 1 : 0 })
  return {
    async start(input = {}) {
      aborted(input.signal)
      if (closed) fail('MAGPIE_LAUNCHER_CLOSED')
      if (current) fail('MAGPIE_BUSY')
      if (input.platform !== platform || !/^v\d+\.\d+\.\d+$/.test(input.version) || !/^[a-f0-9]{64}$/.test(input.sha256) ||
        JSON.stringify(input.args) !== '["web"]' || ![input.executable, input.dataDir].every(file => typeof file === 'string' && path.isAbsolute(file))) fail('MAGPIE_LAUNCHER_INVALID')
      const privateDir = await protectDirectory(directory).catch(() => fail('MAGPIE_POSIX_PROFILE_UNSAFE'))
      await fs.access(supervisorPath).catch(() => fail('MAGPIE_LAUNCHER_NOT_READY'))
      if (current) fail('MAGPIE_BUSY')
      if (closed) fail('MAGPIE_LAUNCHER_CLOSED')
      aborted(input.signal)
      current = supervise(privateDir, input, timeoutMs, () => { current = null })
      return current
    },
    async close() { closed = true; await current?.stop() },
    status, toJSON: status, [inspect.custom]: status,
  }
}
