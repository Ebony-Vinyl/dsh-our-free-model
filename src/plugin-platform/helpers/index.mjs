import * as fs from 'node:fs/promises'
import { createReadStream } from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { inspect } from 'node:util'
import { assertContract } from '../../../packages/plugin-sdk/src/index.mjs'
import { compileLock, dependencyKey, refOf, PLATFORM } from './lock.mjs'
import { protectDirectory, plain, boundary, contained, removeOwned, hashFile, managerLock, writeAtomic } from './filesystem.mjs'
import { startProcess, startByteProcess } from './process.mjs'
import { HelperError, fail, safeError, throwIfAborted, waitFor, timeout, requireDecision } from './errors.mjs'

export { HelperError } from './errors.mjs'
export { computeDependencyDigest, PLATFORM } from './lock.mjs'

/** Host-owned manager. Only detached describe/plan DTOs may cross a public bridge. */
class HelperManager {
  #root; #lock; #source; #policy; #authorize; #authPort; #release; #records = new Map()
  #queues = new Map(); #operations = new Set(); #sessions = new Map(); #closed = false; #closing = false; #closePromise
  #platform; #maxSessions; #perPackage
  constructor(root, lock, release, options) {
    this.#root = root; this.#lock = lock; this.#release = release; this.#source = options.artifactSource
    this.#policy = options.policy; this.#authorize = options.authorize; this.#authPort = options.authPort; this.#platform = options.platform ?? PLATFORM
    this.#maxSessions = options.maxSessions ?? 8; this.#perPackage = options.maxSessionsPerPackage ?? 4
    if (!Number.isInteger(this.#maxSessions) || this.#maxSessions < 1 || this.#maxSessions > 32 || !Number.isInteger(this.#perPackage) || this.#perPackage < 1 || this.#perPackage > this.#maxSessions) fail('HELPER_INVALID_INPUT')
  }
  [inspect.custom]() { return this.snapshot() }
  toJSON() { return this.snapshot() }
  #assertOpen() { if (this.#closed || this.#closing) fail('HELPER_CLOSED') }
  #directory(entry) { return contained(this.#root, path.join(this.#root, 'installed', entry.descriptor.sha256)) }
  #set(entry, state, fields = {}) { this.#records.set(dependencyKey(refOf(entry)), { ...refOf(entry), state, ...fields }) }
  async #save() { await writeAtomic(this.#root, 'state.json', { version: 1, entries: [...this.#records.values()] }) }
  async restore() {
    for (const name of ['installed', 'staging', 'sessions', 'homes']) await fs.mkdir(path.join(this.#root, name), { mode: 0o700 }) .catch(error => { if (error.code !== 'EEXIST') throw error })
    const file = path.join(this.#root, 'state.json')
    if (await plain(file, { missing: true })) {
      let state
      try { state = JSON.parse(await fs.readFile(file, 'utf8')) } catch { fail('HELPER_STORAGE_UNSAFE') }
      if (state?.version !== 1 || !Array.isArray(state.entries) || state.entries.length > 512) fail('HELPER_RECOVERY_REQUIRED')
    }
    // No native process is relaunched by recovery. Windows jobs monitor the old host
    // handle; local staging and private sessions are discarded, never promoted.
    for (const name of ['staging', 'sessions']) {
      const parent = path.join(this.#root, name)
      await plain(parent, { directory: true })
      for (const child of await fs.readdir(parent)) await removeOwned(this.#root, path.join(parent, child))
    }
    for (const entry of this.#lock.entries.values()) if (entry.platform === this.#platform) this.#set(entry, await this.#valid(entry) ? 'ready' : 'missing')
    await this.#save()
  }
  async #valid(entry) {
    const directory = this.#directory(entry)
    try {
      await plain(directory, { directory: true })
      const expected = new Set(['.install.json', ...entry.files.map(file => file.path)])
      const found = []
      const visit = async (current, prefix = '') => {
        for (const name of await fs.readdir(current)) {
          const absolute = path.join(current, name), relative = prefix + name, stat = await fs.lstat(absolute)
          if (stat.isSymbolicLink()) fail('HELPER_STORAGE_UNSAFE')
          if (stat.isDirectory()) await visit(absolute, relative + '/')
          else { await plain(absolute); found.push(relative) }
        }
      }
      await visit(directory)
      if (found.length !== expected.size || found.some(file => !expected.has(file))) return false
      const marker = JSON.parse(await fs.readFile(path.join(directory, '.install.json'), 'utf8'))
      if (marker.format !== 'ofm-helper-install/1' || marker.dependency?.sha256 !== entry.descriptor.sha256) return false
      for (const artifact of entry.files) {
        const actual = await hashFile(await boundary(directory, artifact.path), { executable: artifact.executable })
        if (actual.size !== artifact.size || actual.sha256 !== artifact.sha256) return false
      }
      return true
    } catch { return false }
  }
  plan(ref) {
    this.#assertOpen()
    return this.#lock.closure(ref).map(entry => ({ ...structuredClone(entry.descriptor), platform: entry.platform, purpose: entry.purpose, permissions: structuredClone(entry.permissions), requires: structuredClone(entry.requires), ...(entry.rpc ? { rpc: { methods: [...entry.rpc.methods], hostOperations: [...entry.rpc.hostOperations], maxFrameBytes: entry.rpc.maxFrameBytes, maxPending: entry.rpc.maxPending } } : {}), state: this.#records.get(dependencyKey(refOf(entry)))?.state ?? 'missing' }))
  }
  snapshot() {
    return { version: 1, platform: this.#platform, closed: this.#closed, dependencies: [...this.#records.values()].map(record => structuredClone(record)), sessions: [...this.#sessions.values()].map(record => record.handle?.status() ?? { packageId: record.scope.packageId, sessionId: record.scope.sessionId, state: 'starting' }) }
  }
  async describe(ref) {
    this.#assertOpen()
    const closure = this.#lock.closure(ref)
    let ready = true
    for (const entry of closure) { const valid = await this.#valid(entry); ready &&= valid; if (!['preparing', 'removing'].includes(this.#records.get(dependencyKey(refOf(entry)))?.state)) this.#set(entry, valid ? 'ready' : 'missing') }
    return { ...structuredClone(this.#lock.resolve(ref).descriptor), state: ready ? 'ready' : 'NOT_READY', processRunnable: ready && !!this.#lock.resolve(ref).launch, processConnected: [...this.#sessions.values()].some(record => dependencyKey(record.scope.dependency) === dependencyKey(ref) && record.handle?.status().state === 'ready') }
  }
  #queue(entry, operation) {
    const key = dependencyKey(refOf(entry)), tail = this.#queues.get(key) ?? Promise.resolve()
    const next = tail.then(operation)
    const settled = next.catch(() => {})
    this.#queues.set(key, settled)
    settled.finally(() => { if (this.#queues.get(key) === settled) this.#queues.delete(key) })
    return next
  }
  #withEntries(entries, operation) {
    const ordered = [...entries].sort((a, b) => dependencyKey(refOf(a)).localeCompare(dependencyKey(refOf(b))))
    const visit = index => index === ordered.length ? operation() : this.#queue(ordered[index], () => visit(index + 1))
    return visit(0)
  }
  prepare(ref, { signal, timeoutMs, onProgress } = {}) {
    this.#assertOpen(); throwIfAborted(signal)
    const closure = this.#lock.closure(ref), controller = new AbortController()
    const abort = () => controller.abort(); signal?.addEventListener('abort', abort, { once: true })
    const timer = setTimeout(abort, timeout(timeoutMs, 60_000)); timer.unref()
    const operation = { controller, promise: null }; this.#operations.add(operation)
    const progress = value => { try { onProgress?.(structuredClone(value)) } catch {} }
    operation.promise = (async () => {
      for (const entry of closure) await this.#queue(entry, () => this.#prepareOne(entry, controller.signal, progress))
      return this.describe(ref)
    })().catch(error => { throw safeError(error, 'HELPER_STORAGE_FAILED') }).finally(() => { clearTimeout(timer); signal?.removeEventListener('abort', abort); this.#operations.delete(operation) })
    return operation.promise
  }
  async #prepareOne(entry, signal, progress) {
    throwIfAborted(signal)
    if (await this.#valid(entry)) { this.#set(entry, 'ready'); return }
    const stage = contained(this.#root, path.join(this.#root, 'staging', randomUUID())), target = this.#directory(entry)
    this.#set(entry, 'preparing'); await this.#save(); await fs.mkdir(stage, { mode: 0o700 })
    let written = 0, moved = false
    try {
      for (const artifact of entry.files) {
        throwIfAborted(signal)
        const output = await boundary(stage, artifact.path, { createParents: true })
        let source, iterator, handle
        try {
          if (artifact.source.kind === 'local') {
            const stat = await plain(artifact.source.path)
            if (stat.size !== artifact.size) fail('HELPER_SIZE_MISMATCH')
            source = createReadStream(artifact.source.path, { highWaterMark: 256 * 1024 })
          } else {
            if (typeof this.#source !== 'function') fail('HELPER_SOURCE_NOT_READY')
            source = await waitFor(Promise.resolve().then(() => this.#source({ dependency: refOf(entry), artifact: structuredClone(artifact), signal })), signal)
            if (Buffer.isBuffer(source) || source instanceof Uint8Array) source = [source]
          }
          if (!source || (!source[Symbol.asyncIterator] && !source[Symbol.iterator])) fail('HELPER_SOURCE_NOT_READY')
          iterator = source[Symbol.asyncIterator]?.() ?? source[Symbol.iterator]()
          handle = await fs.open(output, 'wx', artifact.executable ? 0o700 : 0o600)
          const hash = createHash('sha256'); let size = 0
          for (;;) {
            const chunk = await waitFor(Promise.resolve(iterator.next()), signal)
            if (chunk.done) break
            if (!(chunk.value instanceof Uint8Array)) fail('HELPER_SOURCE_NOT_READY')
            size += chunk.value.byteLength
            if (size > artifact.size) fail('HELPER_SIZE_MISMATCH')
            throwIfAborted(signal); hash.update(chunk.value); await handle.writeFile(chunk.value); written += chunk.value.byteLength
            progress({ ...refOf(entry), state: 'preparing', bytes: written, totalBytes: entry.files.reduce((sum, file) => sum + file.size, 0) })
          }
          if (size !== artifact.size) fail('HELPER_SIZE_MISMATCH')
          if (hash.digest('hex') !== artifact.sha256) fail('HELPER_DIGEST_MISMATCH')
          await handle.sync()
        } finally {
          source?.destroy?.()
          // Host-source cancellation cannot await an uncooperative iterator forever.
          if (iterator?.return) Promise.resolve(iterator.return()).catch(() => {})
          await handle?.close()
        }
      }
      throwIfAborted(signal)
      await writeAtomic(stage, '.install.json', { format: 'ofm-helper-install/1', dependency: refOf(entry) })
      if (await plain(target, { directory: true, missing: true })) await removeOwned(this.#root, target)
      await fs.rename(stage, target); moved = true
      this.#set(entry, 'ready'); await this.#save(); progress({ ...refOf(entry), state: 'ready', bytes: written })
    } catch (original) {
      const error = safeError(original, 'HELPER_STORAGE_FAILED')
      this.#set(entry, signal.aborted ? 'cancelled' : 'error', { error: error.toJSON() })
      await this.#save().catch(() => {})
      throw signal.aborted ? new HelperError('HELPER_CANCELLED') : error
    } finally { if (!moved) await removeOwned(this.#root, stage).catch(() => {}) }
  }
  #checkScope(scope, entry) {
    try {
      if (!scope || typeof scope.packageId !== 'string' || !scope.packageId || typeof scope.sessionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(scope.sessionId)) fail('HELPER_INVALID_INPUT')
      assertContract('AccountRef', { packageId: scope.packageId, providerId: 'helper', accountId: 'helper' })
      if (scope.providerId !== undefined) assertContract('AccountRef', { packageId: scope.packageId, providerId: scope.providerId, accountId: 'helper' })
      if (scope.accountRef) { assertContract('AccountRef', scope.accountRef); if (scope.accountRef.packageId !== scope.packageId || (scope.providerId !== undefined && scope.providerId !== scope.accountRef.providerId)) fail('HELPER_CAPABILITY_DENIED') }
      const subject = scope.accountRef ?? { packageId: scope.packageId, ...(scope.providerId ? { providerId: scope.providerId } : {}) }
      if (typeof this.#policy !== 'function') fail('HELPER_POLICY_DENIED')
      requireDecision(this.#policy(structuredClone(subject), 'use'), 'HELPER_POLICY_DENIED')
      if (typeof this.#authorize !== 'function') fail('HELPER_AUTHORIZATION_REQUIRED')
      const dependencies = this.#lock.closure(refOf(entry)).map(current => ({ dependency: refOf(current), permissions: structuredClone(current.permissions), purpose: current.purpose }))
      const permissions = { process: true, files: 'session', ports: dependencies.some(current => current.permissions.ports === 'loopback') ? 'loopback' : 'none', network: [...new Set(dependencies.flatMap(current => current.permissions.network))] }
      requireDecision(this.#authorize(structuredClone(subject), { dependency: refOf(entry), permissions, dependencies, hostOperations: [...(entry.rpc?.hostOperations ?? [])] }), 'HELPER_AUTHORIZATION_REQUIRED')
      if (!scope.permissions?.helpers?.includes(entry.descriptor.id) || scope.permissions.storage !== true || !permissions.network.every(origin => scope.permissions.network?.includes(origin))) fail('HELPER_CAPABILITY_DENIED')
      if (entry.rpc?.hostOperations.length && (typeof this.#authPort !== 'function' || (!scope.accountRef && !scope.providerId))) fail('HELPER_AUTH_NOT_READY')
    } catch (error) { throw safeError(error, 'HELPER_CAPABILITY_DENIED') }
  }
  async start({ dependency, ...scope }, options = {}) {
    this.#assertOpen(); throwIfAborted(options.signal)
    const entry = this.#lock.resolve(dependency), closure = this.#lock.closure(dependency)
    this.#checkScope(scope, entry)
    if (!entry.launch || !entry.rpc) fail('HELPER_NOT_READY')
    if (this.#sessions.size >= this.#maxSessions || [...this.#sessions.values()].filter(record => record.scope.packageId === scope.packageId).length >= this.#perPackage) fail('HELPER_BUSY')
    const handleId = randomUUID(), controller = new AbortController(), abort = () => controller.abort()
    options.signal?.addEventListener('abort', abort, { once: true })
    const record = { handle: null, controller, startPromise: null, scope: { ...structuredClone(scope), handleId, dependency: refOf(entry) }, closure: closure.map(refOf), directory: contained(this.#root, path.join(this.#root, 'sessions', handleId)) }
    this.#sessions.set(handleId, record)
    try {
      return await this.#withEntries(closure, async () => {
        for (const current of closure) if (!(await this.#valid(current))) fail('HELPER_NOT_READY')
        this.#assertOpen(); this.#checkScope(scope, entry); throwIfAborted(controller.signal)
        await fs.mkdir(record.directory, { mode: 0o700 })
        const runtime = entry.launch.runtime ? this.#lock.resolve(entry.launch.runtime) : entry
        const executableArtifact = runtime.files.find(file => file.path === entry.launch.executable)
        if (!executableArtifact?.executable) fail('HELPER_NOT_READY')
        const executable = await boundary(this.#directory(runtime), entry.launch.executable)
        const args = await Promise.all(entry.launch.args.map(arg => typeof arg === 'string' ? arg : boundary(this.#directory(entry), arg.file)))
        record.startPromise = startProcess({ entry, scope: record.scope, directory: record.directory, executable, args, authPort: this.#authPort, policy: this.#policy, signal: controller.signal, readyTimeoutMs: options.readyTimeoutMs, lifetimeMs: options.lifetimeMs, onClose: async () => { options.signal?.removeEventListener('abort', abort); this.#sessions.delete(handleId); await removeOwned(this.#root, record.directory) } })
        record.handle = await record.startPromise
        return record.handle
      })
    } catch (error) {
      options.signal?.removeEventListener('abort', abort)
      this.#sessions.delete(handleId); await removeOwned(this.#root, record.directory).catch(() => {})
      throw safeError(error)
    }
  }
  /** Host-private CLI profiles reuse the verified dependency closure and policy.
   * Command/args are always taken from the immutable helper lock. */
  async startBytes({ dependency, ...scope }, { homeId, artifactDigest, privateFiles = [], environment = {}, homeEnvironment = [], validate = async () => {}, signal, lifetimeMs } = {}) {
    this.#assertOpen(); throwIfAborted(signal)
    const entry = this.#lock.resolve(dependency), closure = this.#lock.closure(dependency)
    this.#checkScope(scope, entry)
    if (!entry.launch || !/^[a-f0-9]{64}$/.test(artifactDigest ?? '') || !/^[A-Za-z0-9_-]{1,128}$/.test(homeId ?? '') || !scope.accountRef) fail('HELPER_INVALID_INPUT')
    if (!Array.isArray(privateFiles) || privateFiles.length > 32 || privateFiles.some(file => !file || !['home', 'workspace'].includes(file.root) || typeof file.text !== 'string' || Buffer.byteLength(file.text) > 1024 * 1024) || privateFiles.reduce((n, file) => n + Buffer.byteLength(file.text), 0) > 4 * 1024 * 1024) fail('HELPER_INVALID_INPUT')
    if (this.#sessions.size >= this.#maxSessions || [...this.#sessions.values()].filter(record => record.scope.packageId === scope.packageId).length >= this.#perPackage) fail('HELPER_BUSY')
    const handleId = randomUUID(), controller = new AbortController(), abort = () => controller.abort()
    signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort()
    const record = { handle: null, controller, startPromise: null, scope: { ...structuredClone(scope), handleId, dependency: refOf(entry) }, closure: closure.map(refOf), directory: contained(this.#root, path.join(this.#root, 'sessions', handleId)) }
    this.#sessions.set(handleId, record)
    const cleanup = async () => { signal?.removeEventListener('abort', abort); this.#sessions.delete(handleId); await removeOwned(this.#root, record.directory) }
    const live = async () => { this.#assertOpen(); this.#checkScope(scope, entry); throwIfAborted(controller.signal); await validate() }
    try {
      return await this.#withEntries(closure, async () => {
        for (const current of closure) if (!(await this.#valid(current))) fail('HELPER_NOT_READY')
        await live()
        const identity = createHash('sha256').update(JSON.stringify([artifactDigest, scope.accountRef, homeId])).digest('hex')
        const home = contained(this.#root, path.join(this.#root, 'homes', identity))
        await plain(path.join(this.#root, 'homes'), { directory: true })
        await fs.mkdir(home, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error }); await plain(home, { directory: true })
        await fs.mkdir(record.directory, { mode: 0o700 })
        for (const file of privateFiles) {
          const target = await boundary(file.root === 'home' ? home : record.directory, file.path, { createParents: true })
          // Reauthentication gets a new opaque home identity. Existing files in
          // this home may have been renewed by the CLI and must not be reset.
          if (await plain(target, { missing: true })) continue
          await fs.writeFile(target, file.text, { flag: 'wx', mode: 0o600 })
        }
        const runtime = entry.launch.runtime ? this.#lock.resolve(entry.launch.runtime) : entry
        if (!runtime.files.some(file => file.path === entry.launch.executable && file.executable)) fail('HELPER_NOT_READY')
        const executable = await boundary(this.#directory(runtime), entry.launch.executable)
        const args = await Promise.all(entry.launch.args.map(arg => typeof arg === 'string' ? arg : boundary(this.#directory(entry), arg.file)))
        record.startPromise = startByteProcess({ entry, directory: record.directory, home, executable, args, environment, homeEnvironment, validate: live, signal: controller.signal, lifetimeMs, onClose: cleanup })
        record.handle = await record.startPromise
        // stop is the manager's private lifecycle spelling; package handles use close.
        record.handle.stop = record.handle.close
        return record.handle
      })
    } catch (error) { await cleanup().catch(() => {}); throw safeError(error) }
  }
  async uninstall(ref) {
    this.#assertOpen()
    const entry = this.#lock.resolve(ref), key = dependencyKey(ref)
    return this.#queue(entry, async () => {
      for (const other of this.#lock.entries.values()) if (dependencyKey(refOf(other)) !== key && other.requires.some(child => dependencyKey(child) === key) && await this.#valid(other)) fail('HELPER_IN_USE')
      for (const record of [...this.#sessions.values()]) if (record.closure.some(child => dependencyKey(child) === key)) {
        if (!record.handle) fail('HELPER_BUSY')
        await record.handle.stop()
      }
      this.#set(entry, 'removing'); await this.#save()
      await removeOwned(this.#root, this.#directory(entry))
      this.#set(entry, 'missing'); await this.#save()
      return { ...refOf(entry), state: 'missing' }
    })
  }
  close() {
    if (this.#closePromise) return this.#closePromise
    this.#closing = true
    for (const operation of this.#operations) operation.controller.abort()
    for (const record of this.#sessions.values()) record.controller.abort()
    this.#closePromise = (async () => {
      await Promise.allSettled([...this.#operations].map(operation => operation.promise))
      await Promise.allSettled([...this.#sessions.values()].map(async record => { await record.startPromise?.catch(() => {}); await record.handle?.stop() }))
      await Promise.all([...this.#queues.values()])
      this.#closed = true; await this.#release()
    })()
    return this.#closePromise
  }
}

export async function openHelperManager(options) {
  let release
  try {
    if (!options || typeof options !== 'object') fail('HELPER_INVALID_INPUT')
    const lock = compileLock(options.lock, options.platform ?? PLATFORM)
    const directory = await protectDirectory(options.directory)
    release = await managerLock(directory)
    const manager = new HelperManager(directory, lock, release, options)
    await manager.restore(); return manager
  } catch (error) { await release?.().catch(() => {}); throw safeError(error, 'HELPER_STORAGE_FAILED') }
}
