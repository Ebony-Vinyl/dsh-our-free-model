import { accountKey, assertContract } from '../../packages/plugin-sdk/src/index.mjs'
import { ContributionRegistry, platformError, requireCompatible, requireAdmission } from './capabilities.mjs'
import { inspectPackage, LOADER_CONTRACT } from './loader.mjs'
import { BoundedScheduler } from './scheduler.mjs'
import { CrashCircuit, abortable } from './lifecycle.mjs'
import { WorkerRpc } from './rpc.mjs'
import { bounded } from '../agent-runtime/core/guards.mjs'

/** Native mechanism host; production auth/transport and business adapters are separate. */
export class NativeRuntime {
  #installed = new Map()
  #active = new Map()
  #waiters = new Set()
  #closed = false
  #mutating = new Set()
  // Capabilities outlive installation records. Never reuse a generation after
  // uninstall, reinstall or restore in this runtime instance.
  #generation = 0
  #hostContributions = new Map()
  constructor({ host, identityPolicy = {}, maxWorkers = 4, idleTimeoutMs = 30000, activationTimeoutMs = 10000, rpcTimeoutMs = 30000, ...scheduling } = {}) {
    if (!host || typeof host !== 'object') throw new TypeError('explicit host capability advertisement required')
    for (const value of [maxWorkers, idleTimeoutMs, activationTimeoutMs, rpcTimeoutMs]) if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('runtime limits must be positive integers')
    this.host = structuredClone(host)
    this.identityPolicy = structuredClone(identityPolicy)
    Object.assign(this, { maxWorkers, idleTimeoutMs, activationTimeoutMs, rpcTimeoutMs })
    this.registry = new ContributionRegistry()
    this.scheduler = new BoundedScheduler(scheduling)
    this.circuit = new CrashCircuit(scheduling)
    this.metrics = { workersCreated: 0, peakWorkers: 0 }
  }

  #assertOpen() { if (this.#closed) throw platformError('RUNTIME_CLOSED') }
  #notify() { for (const resolve of this.#waiters) resolve(); this.#waiters.clear() }
  #nextGeneration() {
    if (this.#generation === Number.MAX_SAFE_INTEGER) throw platformError('RUNTIME_GENERATION_EXHAUSTED')
    return ++this.#generation
  }

  async install(input, { enabled = true } = {}) {
    this.#assertOpen()
    requireAdmission(input.manifest, 'install', this.identityPolicy)
    const checked = inspectPackage(input)
    const manifest = requireCompatible(checked.descriptor.manifest, this.host), id = manifest.id
    if (this.#mutating.has(id)) throw platformError('PACKAGE_MUTATION_BUSY')
    const entries = this.registry.stage(manifest)
    this.#mutating.add(id)
    try {
      this.scheduler.cancelPackage(id)
      await this.#stop(id)
      this.#assertOpen()
      this.#installed.set(id, { ...checked.descriptor, enabled: !!enabled, generation: this.#nextGeneration() })
      if (enabled) this.registry.replace(id, entries)
      else this.registry.remove(id)
      this.circuit.reset(id)
      return this.describe(id)
    } finally { this.#mutating.delete(id); this.#notify() }
  }

  listInstalled() { return [...this.#installed.keys()].map(id => this.describe(id)) }
  describe(packageId) {
    const item = this.#installed.get(packageId)
    if (!item) throw platformError('PACKAGE_NOT_INSTALLED')
    return { ...structuredClone(item), state: !item.enabled ? 'disabled' : this.#active.has(packageId) ? 'active' : 'installed' }
  }

  /** In-process only: host modules must be bound to the installed artifact. */
  bindHostContributions({ packageId, artifactDigest, kinds, invoke }) {
    this.#assertOpen()
    const installed = this.#installed.get(packageId)
    if (!installed || !/^[a-f0-9]{64}$/.test(artifactDigest ?? '') || installed.artifactDigest !== artifactDigest || typeof invoke !== 'function' || !Array.isArray(kinds) || !kinds.length || kinds.some(kind => !['hooks', 'enhancements', 'tools', 'pages', 'panels'].includes(kind)) || this.#hostContributions.has(packageId)) throw platformError('HOST_CONTRIBUTION_BINDING_INVALID')
    this.#hostContributions.set(packageId, { artifactDigest, kinds: [...new Set(kinds)], invoke })
  }

  invoke({ packageId, kind, id, method, input = null, accountRef, signal, timeoutMs = this.rpcTimeoutMs, hostContext }) {
    try {
      this.#assertOpen()
      const installed = this.#installed.get(packageId)
      if (!installed?.enabled || this.#mutating.has(packageId)) throw platformError('PACKAGE_DISABLED')
      requireAdmission(installed.manifest, 'use', this.identityPolicy)
      if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1) throw platformError('INVALID_RPC_TIMEOUT')
      // Structured-clone also accepts Map/Date/BigInt. The plugin contract
      // accepts plain JSON, so reject those inputs before activating code.
      assertContract('JsonValue', input)
      if (!this.registry.has(packageId, kind, id)) throw platformError('UNKNOWN_CONTRIBUTION')
      if (typeof method !== 'string' || !/^[A-Za-z][A-Za-z0-9_.-]{0,127}$/.test(method)) throw platformError('INVALID_RPC_METHOD')
      if (['pages', 'panels'].includes(kind) && !installed.manifest.contributes[kind].find(row => row.id === id).rpcMethods.includes(method)) throw platformError('UNKNOWN_RPC_METHOD')
      if (accountRef !== undefined) {
        assertContract('AccountRef', accountRef)
        if (accountRef.packageId !== packageId) throw platformError('ACCOUNT_PACKAGE_MISMATCH')
        const providers = [...(installed.manifest.contributes.providers ?? []), ...(installed.manifest.contributes.channels ?? [])]
        if (!providers.some(row => row.id === accountRef.providerId) || (['providers', 'channels'].includes(kind) && id !== accountRef.providerId)) throw platformError('ACCOUNT_PROVIDER_MISMATCH')
      }
      const provider = accountRef?.providerId ?? (['providers', 'channels'].includes(kind) ? id : 'package')
      const generation = installed.generation
      return this.scheduler.schedule({ packageId, providerKey: JSON.stringify([packageId, provider]), accountKey: accountRef ? accountKey(accountRef) : JSON.stringify([packageId, provider, 'anonymous']), signal }, async activeSignal => {
        const current = this.#installed.get(packageId)
        if (!current?.enabled || generation !== current.generation || this.#mutating.has(packageId)) throw platformError('PACKAGE_CHANGED')
        const trusted = this.#hostContributions.get(packageId)
        if (trusted?.kinds.includes(kind)) {
          if (current.artifactDigest !== trusted.artifactDigest) throw platformError('HOST_CONTRIBUTION_BINDING_STALE')
          inspectPackage(current)
          const result = await bounded(active => trusted.invoke({ kind, id, method, input: structuredClone(input), accountRef, signal: active, hostContext }), { signal: activeSignal, timeoutMs })
          assertContract('JsonValue', result)
          const latest = this.#installed.get(packageId)
          if (!latest?.enabled || latest.generation !== generation || this.#mutating.has(packageId)) throw platformError('PACKAGE_CHANGED')
          return structuredClone(result)
        }
        const entry = await this.#acquire(packageId, generation, activeSignal)
        let streamOwnsLease = false
        try {
          await abortable(entry.rpc.ready, activeSignal)
          if (activeSignal.aborted) throw platformError('CANCELLED')
          const result = await entry.rpc.call({ kind, id, method, input, accountRef }, { signal: activeSignal, timeoutMs })
          if (result && typeof result[Symbol.asyncIterator] === 'function' && result.completion) {
            streamOwnsLease = true
            result.completion.then(() => this.#release(packageId, entry), () => this.#release(packageId, entry))
          }
          return result
        } catch (error) {
          // Cancellation while factory activation is still pending must also
          // reclaim a worker that cannot yet receive regular RPC cancellation.
          if (activeSignal.aborted) await entry.rpc.terminate(platformError('CANCELLED'))
          throw error
        } finally { if (!streamOwnsLease) this.#release(packageId, entry) }
      })
    } catch (error) { return Promise.reject(error) }
  }

  async #acquire(packageId, generation, signal) {
    while (true) {
      if (signal.aborted) throw platformError('CANCELLED')
      this.#assertOpen()
      const item = this.#installed.get(packageId)
      if (!item?.enabled || item.generation !== generation || this.#mutating.has(packageId)) throw platformError('PACKAGE_CHANGED')
      requireAdmission(item.manifest, 'use', this.identityPolicy)
      this.circuit.assertReady(packageId)
      let entry = this.#active.get(packageId)
      if (entry?.rpc.closed) { await this.#stop(packageId); continue }
      if (entry) { clearTimeout(entry.idle); entry.users++; return entry }
      if (this.#active.size >= this.maxWorkers) {
        const idle = [...this.#active].find(([, value]) => value.users === 0)
        if (idle) { await this.#stop(idle[0]); continue }
        let wake
        const waiting = new Promise(resolve => { wake = resolve; this.#waiters.add(resolve) })
        try { await abortable(waiting, signal) } finally { this.#waiters.delete(wake) }
        continue
      }
      const checked = inspectPackage(item)
      entry = { users: 1, idle: null, lastUsedAt: Date.now(), rpc: null }
      entry.rpc = new WorkerRpc(checked, { activationTimeoutMs: this.activationTimeoutMs, onExit: ({ intentional }) => {
        if (!intentional) this.circuit.failed(packageId)
        if (this.#active.get(packageId) === entry) { clearTimeout(entry.idle); this.#active.delete(packageId); this.#notify() }
      } })
      this.#active.set(packageId, entry)
      this.metrics.workersCreated++
      this.metrics.peakWorkers = Math.max(this.metrics.peakWorkers, this.#active.size)
      return entry
    }
  }

  #release(packageId, entry) {
    entry.users--
    entry.lastUsedAt = Date.now()
    if (entry.users === 0 && this.#active.get(packageId) === entry) {
      entry.idle = setTimeout(() => { void this.#stop(packageId) }, this.idleTimeoutMs)
      entry.idle.unref()
      this.#notify()
    }
  }

  async #stop(packageId) {
    const entry = this.#active.get(packageId)
    if (!entry) return
    clearTimeout(entry.idle)
    await entry.rpc.terminate()
    if (this.#active.get(packageId) === entry) this.#active.delete(packageId)
    this.#notify()
  }

  async #deactivate(packageId, remove) {
    this.#assertOpen()
    if (this.#mutating.has(packageId)) throw platformError('PACKAGE_MUTATION_BUSY')
    const item = this.#installed.get(packageId)
    if (!item) throw platformError('PACKAGE_NOT_INSTALLED')
    const generation = this.#nextGeneration()
    this.#mutating.add(packageId)
    item.enabled = false; item.generation = generation
    this.registry.remove(packageId)
    this.scheduler.cancelPackage(packageId)
    try {
      await this.#stop(packageId)
      if (remove) this.#installed.delete(packageId)
    } finally { this.#mutating.delete(packageId); this.#notify() }
  }
  disable(packageId) { return this.#deactivate(packageId, false) }
  enable(packageId) {
    this.#assertOpen()
    if (this.#mutating.has(packageId)) throw platformError('PACKAGE_MUTATION_BUSY')
    const item = this.#installed.get(packageId)
    if (!item) throw platformError('PACKAGE_NOT_INSTALLED')
    requireAdmission(item.manifest, 'enable', this.identityPolicy)
    requireCompatible(item.manifest, this.host)
    const entries = this.registry.stage(item.manifest), generation = this.#nextGeneration()
    item.enabled = true; item.generation = generation
    this.registry.replace(packageId, entries)
    this.circuit.reset(packageId)
  }
  uninstall(packageId) { return this.#deactivate(packageId, true) }
  snapshot() { return { contract: LOADER_CONTRACT, packages: [...this.#installed.values()].map(item => structuredClone(item)) } }
  async restore(snapshot) {
    this.#assertOpen()
    if (this.#installed.size || this.#mutating.size || snapshot?.contract !== LOADER_CONTRACT || !Array.isArray(snapshot.packages)) throw platformError('INVALID_INSTALLATION_SNAPSHOT')
    const staged = snapshot.packages.map(item => {
      const descriptor = inspectPackage(item).descriptor
      // Old excluded data remains inspectable/removable after restart, but
      // neither a snapshot flag nor an old signed manifest can activate it.
      let policyBlocked
      try { requireAdmission(descriptor.manifest, 'enable', this.identityPolicy) }
      catch (error) { if (!error.assessment) throw error; policyBlocked = error.assessment.decision }
      return { ...descriptor, enabled: !!item.enabled && !policyBlocked, ...(policyBlocked ? { policyBlocked } : {}) }
    })
    if (new Set(staged.map(item => item.manifest.id)).size !== staged.length) throw platformError('DUPLICATE_PACKAGE')
    const entries = staged.map(item => {
      if (item.enabled) requireCompatible(item.manifest, this.host)
      return item.enabled ? this.registry.stage(item.manifest) : []
    })
    if (staged.length > Number.MAX_SAFE_INTEGER - this.#generation) throw platformError('RUNTIME_GENERATION_EXHAUSTED')
    for (const [index, item] of staged.entries()) {
      item.generation = this.#nextGeneration()
      this.#installed.set(item.manifest.id, item)
      if (item.enabled) this.registry.replace(item.manifest.id, entries[index])
    }
  }
  stats() { return { installed: this.#installed.size, activeWorkers: this.#active.size, pendingRpc: [...this.#active.values()].reduce((sum, item) => sum + item.rpc.pending, 0), workerWaiters: this.#waiters.size, ...this.metrics, scheduler: this.scheduler.snapshot() } }
  async shutdown() {
    this.#closed = true
    const draining = this.scheduler.close()
    await Promise.all([...this.#active.keys()].map(id => this.#stop(id)))
    await draining
    for (const id of this.#installed.keys()) this.registry.remove(id)
    this.#notify()
  }
}

export const createNativeRuntime = options => new NativeRuntime(options)
