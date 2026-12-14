import * as fs from 'node:fs/promises'
import path from 'node:path'
import net from 'node:net'
import { spawn, execFile } from 'node:child_process'
import { promisify, inspect } from 'node:util'
import { fileURLToPath } from 'node:url'
import { randomUUID, randomBytes } from 'node:crypto'
import { assertContract } from '../../../packages/plugin-sdk/src/index.mjs'
import { cleanPowerShellEnv } from '../windows-powershell.mjs'
import { powershell, windowsSystem, processOptions, boundary, writeAtomic } from './filesystem.mjs'
import { fail, HelperError, safeError, waitFor, timeout, throwIfAborted, requireDecision } from './errors.mjs'

const execute = promisify(execFile)
const jobScript = fileURLToPath(new URL('./windows-job.ps1', import.meta.url))
const posixScript = fileURLToPath(new URL('./posix-supervisor.mjs', import.meta.url))
const deferred = () => { let resolve, reject; const promise = new Promise((a, b) => { resolve = a; reject = b }); promise.catch(() => {}); return { promise, resolve, reject } }
const json = value => { try { assertContract('JsonValue', value) } catch { fail('HELPER_INVALID_INPUT') }; return structuredClone(value) }
const authOperations = new Set(['auth.begin', 'auth.step', 'auth.cancel', 'credential.commit', 'credential.refresh'])

async function verifyRootPid(pid, supervisorPid, executable) {
  if (process.platform === 'linux') {
    try {
      const status = await fs.readFile(`/proc/${pid}/status`, 'utf8')
      if (Number(status.match(/^PPid:\s+(\d+)$/m)?.[1]) !== supervisorPid || await fs.realpath(`/proc/${pid}/exe`) !== await fs.realpath(executable)) fail('HELPER_PROTOCOL_ERROR')
      return
    } catch { fail('HELPER_PROTOCOL_ERROR') }
  }
  if (process.platform !== 'win32') {
    try {
      const { stdout } = await execute('/usr/sbin/lsof', ['-a', '-p', String(pid), '-d', 'txt', '-FpRn'], { timeout: 2000, maxBuffer: 262144 })
      const expected = await fs.realpath(executable), fields = stdout.split('\n')
      if (!fields.includes(`R${supervisorPid}`) || !fields.includes(`n${expected}`)) fail('HELPER_PROTOCOL_ERROR')
      return
    } catch { fail('HELPER_PROTOCOL_ERROR') }
  }
  // The cwd handoff file is diagnostic state writable by the helper. Bind its PID
  // to the actual live supervisor child and locked executable through Windows.
  const script = `$ErrorActionPreference='Stop';Get-CimInstance Win32_Process -Filter 'ProcessId = ${pid}' | Select-Object ParentProcessId,ExecutablePath | ConvertTo-Json -Compress`
  try {
    const { stdout } = await execute(powershell(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { ...processOptions, env: cleanPowerShellEnv() })
    const actual = JSON.parse(stdout.replace(/^\uFEFF/, '').trim())
    if (actual.ParentProcessId !== supervisorPid || typeof actual.ExecutablePath !== 'string' || path.resolve(actual.ExecutablePath).toLowerCase() !== path.resolve(executable).toLowerCase()) fail('HELPER_PROTOCOL_ERROR')
  } catch { fail('HELPER_PROTOCOL_ERROR') }
}

async function verifyPort(port, pid, nonce, sessionId, signal) {
  if (!Number.isInteger(port) || port < 1 || port > 65535) fail('HELPER_PORT_BOUNDARY')
  // Verify the actual listener owner before the private nonce handshake.
  if (process.platform === 'linux') {
    try {
      const descriptors = await fs.readdir(`/proc/${pid}/fd`), sockets = new Set()
      for (const descriptor of descriptors) {
        try { const inode = (await fs.readlink(`/proc/${pid}/fd/${descriptor}`)).match(/^socket:\[(\d+)\]$/)?.[1]; if (inode) sockets.add(inode) } catch {}
      }
      const table = (await Promise.all(['tcp', 'tcp6'].map(name => fs.readFile(`/proc/${pid}/net/${name}`, 'utf8')))).join('\n')
      const listeners = table.split('\n').map(line => line.trim().split(/\s+/)).filter(row => row[3] === '0A' && parseInt(row[1]?.split(':')[1], 16) === port)
      if (listeners.length !== 1 || !sockets.has(listeners[0][9])) fail('HELPER_PORT_BOUNDARY')
    } catch { fail('HELPER_PORT_BOUNDARY') }
  } else if (process.platform !== 'win32') {
    let owners
    try {
      const { stdout } = await execute('/usr/sbin/lsof', ['-nP', '-t', `-iTCP:${port}`, '-sTCP:LISTEN'], { timeout: 2000, maxBuffer: 65536 })
      owners = [...new Set(stdout.trim().split(/\s+/).map(Number))]
    } catch { fail('HELPER_PORT_BOUNDARY') }
    if (owners.length !== 1 || owners[0] !== pid) fail('HELPER_PORT_BOUNDARY')
  } else {
  const script = `$ErrorActionPreference='Stop'; @(Get-NetTCPConnection -State Listen -LocalPort ${port} | Where-Object {$_.LocalAddress -eq '127.0.0.1'} | Select-Object -ExpandProperty OwningProcess) | ConvertTo-Json -Compress`
  let owner
  try {
    const { stdout } = await execute(powershell(), ['-NoProfile', '-NonInteractive', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')], { ...processOptions, env: cleanPowerShellEnv() })
    owner = JSON.parse(stdout.trim())
  } catch { fail('HELPER_PORT_BOUNDARY') }
  if ((Array.isArray(owner) ? owner : [owner]).some(value => value !== pid) || !(Array.isArray(owner) ? owner : [owner]).includes(pid)) fail('HELPER_PORT_BOUNDARY')
  }
  await waitFor(new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port }), timer = setTimeout(() => finish(new HelperError('HELPER_PORT_BOUNDARY')), 2000)
    let bytes = Buffer.alloc(0), done = false
    const finish = error => { if (done) return; done = true; clearTimeout(timer); socket.destroy(); error ? reject(error) : resolve() }
    socket.once('connect', () => socket.write(JSON.stringify({ protocol: 'ofm-helper-port/1', nonce, sessionId }) + '\n'))
    socket.on('data', chunk => {
      bytes = Buffer.concat([bytes, chunk]); if (bytes.length > 4096) return finish(new HelperError('HELPER_PORT_BOUNDARY'))
      if (bytes.includes(10)) {
        try { const reply = JSON.parse(bytes.toString('utf8').trim()); if (reply.nonce !== nonce || reply.sessionId !== sessionId) throw Error(); finish() } catch { finish(new HelperError('HELPER_PORT_BOUNDARY')) }
      }
    })
    socket.once('error', () => finish(new HelperError('HELPER_PORT_BOUNDARY')))
    socket.once('close', () => { if (!done) finish(new HelperError('HELPER_PORT_BOUNDARY')) })
  }), signal)
}

/** Host-private handle; neither raw results nor file/port capabilities are RPC DTOs. */
class HelperSession {
  #entry; #scope; #directory; #process; #pending = new Map(); #reverse = new Map(); #ready = deferred(); #exited = deferred()
  #buffer = Buffer.alloc(0); #stderrBytes = 0; #nonce; #state = 'starting'; #controller = new AbortController(); #stopPromise
  #hostAuth; #policy; #closed; #signal; #abort; #readyTimer; #lifetime; #sequence = 0; #pid = null; #port = null
  #launch
  constructor({ entry, scope, directory, executable, args, authPort, policy, onClose, signal, readyTimeoutMs, lifetimeMs }) {
    this.#entry = entry; this.#scope = structuredClone(scope); this.#directory = directory
    this.#hostAuth = authPort; this.#policy = policy; this.#closed = onClose; this.#signal = signal
    this.#nonce = randomBytes(32).toString('base64url')
    this.#launch = { executable, args, cwd: directory, hostPid: process.pid, ownerFile: path.join(directory, '.process-owner'), maxProcesses: entry.launch.maxProcesses, maxMemoryBytes: entry.launch.maxMemoryBytes }
    this.#readyTimer = setTimeout(() => this.#break(new HelperError('HELPER_TIMEOUT')), timeout(readyTimeoutMs, 20_000, 30_000))
    this.#readyTimer.unref()
    this.#lifetime = setTimeout(() => this.stop(), timeout(lifetimeMs, 5 * 60_000, 24 * 60 * 60_000)); this.#lifetime.unref()
    this.#abort = () => this.#break(new HelperError('HELPER_CANCELLED'))
    signal?.addEventListener('abort', this.#abort, { once: true })
  }
  [inspect.custom]() { return this.status() }
  toJSON() { return this.status() }
  status() { return { handleId: this.#scope.handleId, sessionId: this.#scope.sessionId, packageId: this.#scope.packageId, ...(this.#scope.providerId ? { providerId: this.#scope.providerId } : {}), ...(this.#scope.accountRef ? { accountRef: structuredClone(this.#scope.accountRef) } : {}), dependency: { ...this.#scope.dependency }, state: this.#state, pending: this.#pending.size, ...(this.#port ? { port: this.#port } : {}) } }
  async boot() {
    throwIfAborted(this.#signal)
    const environment = {
      ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', WINDIR: process.env.SystemRoot ?? 'C:\\Windows', COMSPEC: windowsSystem('cmd.exe') } : {}),
      PATH: '', HOME: this.#directory, USERPROFILE: this.#directory, TMP: this.#directory, TEMP: this.#directory, TMPDIR: this.#directory,
      OFM_HELPER_PROTOCOL: 'ofm-helper-rpc/1', OFM_HELPER_NONCE: this.#nonce, OFM_HELPER_SESSION: this.#scope.sessionId,
    }
    await writeAtomic(this.#directory, '.launch.json', this.#launch)
    throwIfAborted(this.#signal)
    if (this.#controller.signal.aborted) fail('HELPER_CANCELLED')
    const command = process.platform === 'win32' ? powershell() : process.execPath
    const args = process.platform === 'win32' ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', jobScript, '-Spec', path.join(this.#directory, '.launch.json')] : [posixScript, path.join(this.#directory, '.launch.json')]
    this.#process = spawn(command, args, { cwd: this.#directory, env: environment, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] })
    this.#process.stdin.on('error', () => this.#break(new HelperError('HELPER_PROCESS_FAILED')))
    this.#process.stdout.on('data', bytes => this.#receive(bytes))
    this.#process.stderr.on('data', bytes => { this.#stderrBytes += bytes.length; if (this.#stderrBytes > this.#entry.rpc.maxFrameBytes) this.#break(new HelperError('HELPER_FRAME_LIMIT')) })
    this.#process.once('error', () => this.#break(new HelperError('HELPER_PROCESS_FAILED')))
    this.#process.once('exit', () => { this.#exited.resolve(); if (this.#state !== 'stopped') this.#break(new HelperError('HELPER_PROCESS_EXITED')) })
    try { await waitFor(this.#ready.promise, this.#signal); return this }
    catch (error) { await this.stop(); throw safeError(error) }
  }
  #checkPolicy() { try { requireDecision(this.#policy(structuredClone(this.#scope.accountRef ?? { packageId: this.#scope.packageId, ...(this.#scope.providerId ? { providerId: this.#scope.providerId } : {}) }), 'use'), 'HELPER_POLICY_DENIED') } catch { fail('HELPER_POLICY_DENIED') } }
  #receive(chunk) {
    if (this.#state === 'stopped' || this.#state === 'failed') return
    this.#buffer = Buffer.concat([this.#buffer, chunk])
    const max = this.#entry.rpc.maxFrameBytes
    if (this.#buffer.length > max && !this.#buffer.includes(10)) return this.#break(new HelperError('HELPER_FRAME_LIMIT'))
    let newline
    while ((newline = this.#buffer.indexOf(10)) >= 0) {
      if (newline > max) return this.#break(new HelperError('HELPER_FRAME_LIMIT'))
      const frame = this.#buffer.subarray(0, newline); this.#buffer = this.#buffer.subarray(newline + 1)
      let message
      try { message = JSON.parse(frame.toString('utf8')); assertContract('JsonValue', message) } catch { return this.#break(new HelperError('HELPER_PROTOCOL_ERROR')) }
      this.#message(message).catch(error => this.#break(safeError(error, 'HELPER_PROTOCOL_ERROR')))
    }
    if (this.#buffer.length > max) this.#break(new HelperError('HELPER_FRAME_LIMIT'))
  }
  async #message(message) {
    if (this.#state === 'starting') {
      if (message.type !== 'ready' || message.protocol !== 'ofm-helper-rpc/1' || message.nonce !== this.#nonce || message.sessionId !== this.#scope.sessionId || !Number.isSafeInteger(message.pid)) fail('HELPER_PROTOCOL_ERROR')
      // Serialize readiness so an extra early frame cannot race another readiness check.
      this.#state = 'verifying'
      {
        const pid = Number(await fs.readFile(this.#launch.ownerFile, 'utf8'))
        if (!Number.isSafeInteger(pid) || pid !== message.pid) fail('HELPER_PROTOCOL_ERROR')
        await verifyRootPid(pid, this.#process.pid, this.#launch.executable)
        this.#pid = pid
      }
      if (message.port !== undefined) {
        if (this.#entry.permissions.ports !== 'loopback') fail('HELPER_PORT_BOUNDARY')
        await verifyPort(message.port, this.#pid, this.#nonce, this.#scope.sessionId, this.#controller.signal)
        this.#port = message.port
      } else if (this.#entry.permissions.ports === 'loopback') fail('HELPER_PORT_BOUNDARY')
      this.#checkPolicy()
      if (this.#controller.signal.aborted) fail('HELPER_CANCELLED')
      this.#state = 'ready'; clearTimeout(this.#readyTimer); this.#ready.resolve(); return
    }
    if (this.#state !== 'ready') fail('HELPER_PROTOCOL_ERROR')
    if (message.type === 'host-call') return this.#hostCall(message)
    if (message.type !== 'result' || typeof message.id !== 'string') fail('HELPER_PROTOCOL_ERROR')
    const pending = this.#pending.get(message.id)
    if (!pending) fail('HELPER_PROTOCOL_ERROR')
    this.#checkPolicy()
    this.#pending.delete(message.id); pending.cleanup()
    if (message.ok === true && Object.hasOwn(message, 'result')) pending.resolve(json(message.result))
    else pending.reject(new HelperError('HELPER_REMOTE_FAILED'))
  }
  async #send(message) {
    const bytes = Buffer.from(JSON.stringify(message) + '\n')
    if (bytes.length > this.#entry.rpc.maxFrameBytes) fail('HELPER_FRAME_LIMIT')
    if (!this.#process?.stdin.writable) fail('HELPER_PROCESS_EXITED')
    await new Promise((resolve, reject) => this.#process.stdin.write(bytes, error => error ? reject(new HelperError('HELPER_PROCESS_FAILED')) : resolve()))
  }
  async #hostCall(message) {
    const allowed = this.#entry.rpc.hostOperations
    if (typeof message.id !== 'string' || this.#reverse.has(message.id) || this.#reverse.size >= this.#entry.rpc.maxPending) fail('HELPER_RPC_LIMIT')
    const controller = new AbortController(), abort = () => controller.abort()
    this.#controller.signal.addEventListener('abort', abort, { once: true }); this.#reverse.set(message.id, controller)
    const timer = setTimeout(abort, 30_000); timer.unref()
    try {
      this.#checkPolicy()
      if (!authOperations.has(message.operation) || !allowed.includes(message.operation)) fail('HELPER_CAPABILITY_DENIED')
      if (typeof this.#hostAuth !== 'function') fail('HELPER_AUTH_NOT_READY')
      const accountRef = this.#scope.accountRef, providerId = accountRef?.providerId ?? this.#scope.providerId
      if (!providerId || (!accountRef && message.operation.startsWith('credential.'))) fail('HELPER_CAPABILITY_DENIED')
      if ((accountRef || message.expectedRevision !== undefined) && (!Number.isSafeInteger(message.expectedRevision) || message.expectedRevision < 0)) fail('HELPER_INVALID_INPUT')
      const result = await waitFor(Promise.resolve().then(() => this.#hostAuth({ operation: message.operation, ...(message.expectedRevision !== undefined ? { expectedRevision: message.expectedRevision } : {}), input: json(message.input), packageId: this.#scope.packageId, providerId, ...(accountRef ? { accountRef: structuredClone(accountRef) } : {}), sessionId: this.#scope.sessionId, signal: controller.signal })), controller.signal)
      this.#checkPolicy(); await this.#send({ type: 'host-result', id: message.id, ok: true, result: json(result) })
    } catch (error) { if (!this.#controller.signal.aborted) await this.#send({ type: 'host-result', id: message.id, ok: false, error: safeError(error, 'HELPER_CAPABILITY_DENIED').toJSON() }).catch(() => {}) }
    finally { clearTimeout(timer); this.#reverse.delete(message.id); this.#controller.signal.removeEventListener('abort', abort) }
  }
  call(method, input, { signal, timeoutMs } = {}) {
    if (this.#state !== 'ready') return Promise.reject(new HelperError('HELPER_NOT_READY'))
    this.#checkPolicy(); throwIfAborted(signal)
    if (!this.#entry.rpc.methods.includes(method)) return Promise.reject(new HelperError('HELPER_METHOD_DENIED'))
    if (this.#pending.size >= this.#entry.rpc.maxPending) return Promise.reject(new HelperError('HELPER_RPC_LIMIT'))
    const id = `${++this.#sequence}-${randomUUID()}`, result = deferred(), payload = json(input)
    const cancel = () => this.#break(new HelperError('HELPER_CANCELLED'))
    const timer = setTimeout(() => this.#break(new HelperError('HELPER_TIMEOUT')), timeout(timeoutMs)); timer.unref()
    signal?.addEventListener('abort', cancel, { once: true })
    const cleanup = () => { clearTimeout(timer); signal?.removeEventListener('abort', cancel) }
    this.#pending.set(id, { ...result, cleanup })
    this.#send({ type: 'call', id, method, input: payload }).catch(error => this.#break(safeError(error)))
    return result.promise
  }
  async readFile(relative, { maxBytes = 1024 * 1024 } = {}) {
    this.#checkPolicy()
    if (this.#state !== 'ready' || !Number.isInteger(maxBytes) || maxBytes < 0 || maxBytes > 4 * 1024 * 1024) fail('HELPER_FILE_BOUNDARY')
    const file = await boundary(this.#directory, relative), stat = await fs.stat(file)
    if (stat.size > maxBytes) fail('HELPER_FILE_BOUNDARY')
    return fs.readFile(file)
  }
  async writeFile(relative, bytes) {
    this.#checkPolicy()
    if (this.#state !== 'ready' || !(typeof bytes === 'string' || Buffer.isBuffer(bytes)) || Buffer.byteLength(bytes) > 4 * 1024 * 1024 || relative.startsWith('.')) fail('HELPER_FILE_BOUNDARY')
    const target = await boundary(this.#directory, relative, { createParents: true })
    await fs.writeFile(target, bytes, { flag: 'wx', mode: 0o600 })
  }
  #break(error) {
    if (this.#state === 'stopped' || this.#state === 'failed') return
    this.#state = 'failed'; this.#ready.reject(error)
    for (const pending of this.#pending.values()) { pending.cleanup(); pending.reject(error) }
    this.#pending.clear(); this.#controller.abort(); this.stop().catch(() => {})
  }
  stop() {
    if (this.#stopPromise) return this.#stopPromise
    this.#controller.abort(); this.#signal?.removeEventListener('abort', this.#abort)
    clearTimeout(this.#readyTimer); clearTimeout(this.#lifetime)
    for (const pending of this.#pending.values()) { pending.cleanup(); pending.reject(new HelperError('HELPER_CANCELLED')) }
    this.#pending.clear(); this.#ready.reject(new HelperError('HELPER_CANCELLED'))
    this.#stopPromise = (async () => {
      if (this.#process && this.#process.exitCode === null && this.#process.signalCode === null) {
        if (process.platform === 'win32') {
          this.#process.kill() // Closing the supervisor closes its job, including detached descendants.
        } else {
          this.#process.kill('SIGTERM')
        }
        let timer
        await Promise.race([this.#exited.promise, new Promise(resolve => { timer = setTimeout(resolve, 2500) })]); clearTimeout(timer)
        if (this.#process.exitCode === null && this.#process.signalCode === null && process.platform === 'win32') {
          // Bounded fallback only; the job remains the primary tree-ownership mechanism.
          await execute(windowsSystem('taskkill.exe'), ['/PID', String(this.#process.pid), '/T', '/F'], processOptions).catch(() => {})
        }
      }
      this.#state = 'stopped'; this.#nonce = ''; await this.#closed(this)
    })()
    return this.#stopPromise
  }
}

export async function startProcess(options) { return new HelperSession(options).boot() }

/** Private byte protocol for reviewed CLIs. Uses the same owned process tree as
 * RPC helpers, but never asks a third-party executable to speak OFM's RPC. */
export function startByteProcess(options) {
  return launchByteProcess(options, '')
}

// Host-only Local Hub port. Only the system tar can use the POSIX search path
// for gzip/bzip2/xz. Neither the executable nor the environment is caller input.
export async function startSystemArchiveProcess({ directory, args, signal, validate, onClose, lifetimeMs }) {
  const windows = process.platform === 'win32'
  const executable = await fs.realpath(windows ? windowsSystem('tar.exe') : '/usr/bin/tar')
  return launchByteProcess({
    entry: { launch: { maxProcesses: 4, maxMemoryBytes: 2 * 1024 ** 3 } },
    directory, home: directory, executable, args, environment: { LANG: 'C', LC_ALL: 'C' },
    signal, validate: () => validate(executable), onClose, lifetimeMs,
  }, windows ? '' : '/usr/bin:/bin')
}

async function launchByteProcess({ entry, directory, home, executable, args, environment = {}, homeEnvironment = [], signal, validate, onClose, lifetimeMs }, searchPath) {
  throwIfAborted(signal)
  await validate()
  const launch = { executable, args, cwd: directory, hostPid: process.pid, ownerFile: path.join(directory, '.process-owner'), maxProcesses: entry.launch.maxProcesses, maxMemoryBytes: entry.launch.maxMemoryBytes }
  await writeAtomic(directory, '.launch.json', launch)
  const env = {
    ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot ?? 'C:\\Windows', WINDIR: process.env.SystemRoot ?? 'C:\\Windows', COMSPEC: windowsSystem('cmd.exe') } : {}),
    ...environment, ...Object.fromEntries(homeEnvironment.map(name => [name, home])),
    PATH: searchPath, HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home,
    XDG_CONFIG_HOME: home, XDG_DATA_HOME: home, XDG_CACHE_HOME: home,
    TMP: directory, TEMP: directory, TMPDIR: directory,
  }
  const command = process.platform === 'win32' ? powershell() : process.execPath
  const parameters = process.platform === 'win32' ? ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', jobScript, '-Spec', path.join(directory, '.launch.json')] : [posixScript, path.join(directory, '.launch.json')]
  let child, stopPromise, lifetime, poll, ended = false, validating = false
  const done = deferred()
  const close = () => {
    if (stopPromise) return stopPromise
    clearTimeout(lifetime); clearInterval(poll); signal?.removeEventListener('abort', abort)
    stopPromise = (async () => {
      if (child && !ended) {
        if (process.platform === 'win32') child.kill()
        else child.kill('SIGTERM')
        let timer
        await Promise.race([done.promise, new Promise(resolve => { timer = setTimeout(resolve, 2500) })]); clearTimeout(timer)
        if (!ended && process.platform === 'win32') await execute(windowsSystem('taskkill.exe'), ['/PID', String(child.pid), '/T', '/F'], processOptions).catch(() => {})
      }
      await onClose()
    })()
    return stopPromise
  }
  const abort = () => { void close().catch(() => {}) }
  const check = async () => { throwIfAborted(signal); await validate(); if (stopPromise) fail('HELPER_PROCESS_EXITED') }
  try {
    await check()
    child = spawn(command, parameters, { cwd: directory, env: process.platform === 'win32' ? cleanPowerShellEnv(env) : env, windowsHide: true, detached: process.platform !== 'win32', stdio: ['pipe', 'pipe', 'pipe'] })
    // Consumers own the bounded parsing of these private streams. Pause by
    // default so unread stderr cannot grow an unbounded in-memory queue.
    child.stdin.on('error', abort)
    child.once('error', () => { ended = true; done.resolve({ code: 127, signal: null }); abort() })
    child.once('exit', (code, childSignal) => { ended = true; done.resolve({ code, signal: childSignal }); clearTimeout(lifetime); clearInterval(poll) })
    await new Promise((resolve, reject) => { child.once('spawn', resolve); child.once('error', () => reject(new HelperError('HELPER_PROCESS_FAILED'))) })
    signal?.addEventListener('abort', abort, { once: true }); throwIfAborted(signal)
    lifetime = setTimeout(abort, timeout(lifetimeMs, 10 * 60_000, 24 * 60 * 60_000)); lifetime.unref()
    poll = setInterval(async () => { if (validating) return; validating = true; try { await check() } catch { abort() } finally { validating = false } }, 1000); poll.unref()
    return {
      workspace: directory, output: child.stdout, stderr: child.stderr, exit: done.promise, close,
      status: () => ({ state: ended || stopPromise ? 'stopped' : 'ready' }),
      async write(bytes) { await check(); if (!(bytes instanceof Uint8Array) || bytes.byteLength > 4 * 1024 * 1024 || !child.stdin.writable) fail('HELPER_INVALID_INPUT'); await new Promise((resolve, reject) => child.stdin.write(bytes, error => error ? reject(new HelperError('HELPER_PROCESS_FAILED')) : resolve())) },
      async readPrivateFile({ root, path: relative }) {
        await validate(); throwIfAborted(signal)
        if (stopPromise || !['home', 'workspace'].includes(root)) fail('HELPER_FILE_BOUNDARY')
        const file = await boundary(root === 'home' ? home : directory, relative), stat = await fs.stat(file)
        if (stat.size > 4 * 1024 * 1024) fail('HELPER_FILE_BOUNDARY')
        return fs.readFile(file, 'utf8')
      },
    }
  } catch (error) { await close(); throw safeError(error) }
}
