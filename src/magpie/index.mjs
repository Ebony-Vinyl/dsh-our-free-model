import { inspect } from 'node:util'
import { openEngineStore } from './store.mjs'
import { LATEST_URL, SOURCE_NOTICE, lockRelease, validatePlan, compileTrustedKeys, verifyReleaseSignature, digest } from './source.mjs'
import { defaultRequest, readSmall, requestOfficial, chunks } from './http.mjs'
import { WorkbenchError, fail, safe, aborted, bounded, waitFor } from './errors.mjs'

export { openEngineStore } from './store.mjs'
export { WorkbenchError } from './errors.mjs'
export { LATEST_URL, OFFICIAL_REPOSITORY, SIGNATURE_SCHEME, SOURCE_NOTICE, assetName, lockRelease, compileTrustedKeys, verifyReleaseSignature } from './source.mjs'

const stopUnconfirmed = 'MAGPIE_STOP_UNCONFIRMED'

export async function openWorkbenchDownload(options = {}) {
  const trustedKeys = compileTrustedKeys(options.trustedKeys)
  const platform = options.platform ?? `${process.platform}-${process.arch}`
  const maxBytes = bounded(options.maxBytes, 256 * 1024 * 1024, 256 * 1024 * 1024)
  const timeoutMs = bounded(options.timeoutMs, 120000)
  const readyTimeoutMs = bounded(options.readyTimeoutMs, 20000, 120000)
  const stopTimeoutMs = bounded(options.stopTimeoutMs, 10000, 30000)
  if (options.request !== undefined && typeof options.request !== 'function') fail('MAGPIE_INVALID_INPUT')
  if (options.launcher !== undefined && typeof options.launcher?.start !== 'function') fail('MAGPIE_INVALID_INPUT')
  const store = await openEngineStore(options)
  return new WorkbenchDownload(store, { ...options, platform, trustedKeys, maxBytes, timeoutMs, readyTimeoutMs, stopTimeoutMs })
}

/** Private host capability; only detached status/plan DTOs may enter a public API. */
class WorkbenchDownload {
  #store; #options; #request; #plans = new Map(); #operation = null; #session = null
  #enabled = false; #state = 'uninstalled'; #error = null; #progress = null; #closed = false; #closePromise; #disabling = null
  constructor(store, options) {
    this.#store = store; this.#options = options; this.#request = options.request ?? defaultRequest
    const snapshot = store.snapshot()
    this.#state = snapshot.records.length ? 'installed' : 'uninstalled'; this.#error = snapshot.lastError
  }
  [inspect.custom]() { return this.status() }
  toJSON() { return this.status() }
  #assert() { if (this.#closed) fail('MAGPIE_CLOSED') }
  #sessionStatus() {
    try { return this.#session?.handle.status() } catch { return null }
  }
  #runtimeReady(runtime = this.#sessionStatus()) {
    return this.#enabled && runtime?.state === 'ready' && runtime.owned === true
  }
  #runtimeError(runtime = this.#sessionStatus()) {
    const code = runtime?.error
    return code === stopUnconfirmed || code === 'MAGPIE_POSIX_PORT_OWNERSHIP' || code === 'MAGPIE_POSIX_TOOLS_UNAVAILABLE' ? code : null
  }
  status() {
    const snapshot = this.#closed ? null : this.#store.snapshot()
    const runtime = this.#sessionStatus()
    const ready = !this.#closed && this.#runtimeReady(runtime)
    const exited = this.#state === 'ready' && !ready
    const runtimeError = this.#runtimeError(runtime)
    const error = runtimeError === stopUnconfirmed ? runtimeError : exited ? runtimeError ?? 'MAGPIE_PROCESS_EXITED' : this.#error
    return { state: this.#closed ? 'closed' : exited ? 'process-exited' : this.#state, platform: this.#options.platform, installed: snapshot?.records.length ?? 0, active: snapshot?.active ?? null, previous: snapshot?.previous ?? null, enabled: this.#enabled && !this.#closed, ready, error, progress: structuredClone(this.#progress), source: { ...SOURCE_NOTICE } }
  }
  async #run(state, fn, { signal, timeoutMs } = {}) {
    this.#assert(); aborted(signal)
    if (this.#operation || this.#disabling) return Promise.reject(new WorkbenchError('MAGPIE_BUSY'))
    const controller = new AbortController(), timeout = bounded(timeoutMs, this.#options.timeoutMs)
    const cancel = () => controller.abort()
    signal?.addEventListener('abort', cancel, { once: true })
    const timer = setTimeout(cancel, timeout); timer.unref()
    const operation = { controller, promise: null }; this.#operation = operation
    this.#state = state; this.#error = null
    operation.promise = Promise.resolve().then(() => fn(controller.signal)).catch(error => {
      const failure = controller.signal.aborted && error?.code !== stopUnconfirmed ? new WorkbenchError('MAGPIE_CANCELLED') : safe(error)
      this.#error = failure.code; this.#state = failure.code === 'MAGPIE_CANCELLED' ? 'cancelled' : 'error'
      throw failure
    }).finally(() => {
      clearTimeout(timer); signal?.removeEventListener('abort', cancel)
      if (this.#operation === operation) this.#operation = null
    })
    return operation.promise
  }
  check({ action, signal, timeoutMs } = {}) {
    if (action !== 'download') return Promise.reject(new WorkbenchError('MAGPIE_EXPLICIT_DOWNLOAD_REQUIRED'))
    return this.#run('checking', async current => {
      const bytes = await readSmall(this.#request, LATEST_URL, { signal: current, kind: 'metadata', maxBytes: 1024 * 1024 })
      let metadata
      try { metadata = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) } catch { fail('MAGPIE_RELEASE_INVALID') }
      const plan = lockRelease(metadata, { platform: this.#options.platform, maxBytes: this.#options.maxBytes, metadataSha256: digest(bytes) })
      aborted(current)
      if (this.#plans.size >= 16 && !this.#plans.has(plan.planId)) fail('MAGPIE_PLAN_LIMIT')
      this.#plans.set(plan.planId, structuredClone(plan)); this.#state = 'available'
      return structuredClone(plan)
    }, { signal, timeoutMs })
  }
  download({ action, planId, signal, timeoutMs, onProgress } = {}) {
    if (action !== 'download') return Promise.reject(new WorkbenchError('MAGPIE_EXPLICIT_DOWNLOAD_REQUIRED'))
    return this.#run('downloading', async current => {
      const plan = this.#plans.get(planId)
      if (!plan) fail('MAGPIE_PLAN_UNAVAILABLE')
      validatePlan(plan, this.#options.maxBytes)
      const installed = this.#store.record(planId)
      if (installed) { const checked = await this.#store.inspect(planId, this.#options.trustedKeys); this.#state = this.#runtimeReady() ? 'ready' : 'installed'; return this.#version(checked) }
      const stage = await this.#store.beginInstall(plan)
      try {
        const small = async (entry, name) => {
          if (!entry) return null
          const bytes = await readSmall(this.#request, entry.url, { signal: current, expectedSize: entry.size, sha256: entry.sha256, maxBytes: name === 'SHA256SUMS' ? 1024 * 1024 : 4096 })
          await this.#store.writeBytes(stage, name, bytes)
          return bytes
        }
        const sums = await small(plan.checksum, 'SHA256SUMS'), signature = await small(plan.signature, 'SHA256SUMS.sig')
        const verification = verifyReleaseSignature(plan, sums, signature, this.#options.trustedKeys)
        const response = await requestOfficial(this.#request, plan.asset.url, { signal: current })
        const progress = downloaded => {
          this.#progress = { planId, version: plan.tag, downloaded, total: plan.asset.size, fraction: downloaded / plan.asset.size }
          try { onProgress?.(structuredClone(this.#progress)) } catch {}
        }
        progress(0)
        await this.#store.writeExecutable(stage, chunks(response, { signal: current, maxBytes: this.#options.maxBytes, expectedSize: plan.asset.size, onProgress: progress }), plan, current)
        this.#state = 'verifying'; aborted(current)
        this.#state = 'installing'
        await this.#store.commitInstall(stage, plan)
        this.#state = this.#runtimeReady() ? 'ready' : 'installed'
        return { id: planId, version: plan.tag, platform: plan.platform, bytesReady: true, signature: verification, readiness: 'READY_BYTES_ONLY', source: { ...SOURCE_NOTICE } }
      } catch (error) {
        await this.#store.abortInstall(stage, current.aborted ? 'MAGPIE_CANCELLED' : safe(error).code)
        throw error
      }
    }, { signal, timeoutMs })
  }
  retry(options) { return this.download(options) }
  update(options) { return this.download(options) }
  cancel() { if (this.#operation) { this.#operation.controller.abort(); return true }; return false }
  #version(checked) {
    return { id: checked.record.id, version: checked.record.plan.tag, platform: checked.record.plan.platform, size: checked.record.plan.asset.size, sha256: checked.record.plan.asset.sha256, installedAt: checked.record.installedAt, bytesReady: checked.bytesReady, signature: checked.verification, readiness: 'READY_BYTES_ONLY', source: { ...SOURCE_NOTICE } }
  }
  async listVersions() {
    this.#assert()
    const versions = []
    for (const row of this.#store.snapshot().records) {
      try { versions.push(this.#version(await this.#store.inspect(row.id, this.#options.trustedKeys))) }
      catch (error) { versions.push({ id: row.id, version: row.plan.tag, platform: row.plan.platform, bytesReady: false, readiness: 'NOT_READY', error: safe(error).code, source: { ...SOURCE_NOTICE } }) }
    }
    return versions
  }
  /** Private host callback; connection credentials never enter status DTOs. */
  async withConnection(operation) {
    this.#assert()
    if (typeof operation !== 'function' || !this.#runtimeReady() || typeof this.#session?.handle?.connection !== 'function') fail('MAGPIE_NOT_READY')
    return operation(this.#session.handle.connection())
  }
  async readiness({ version } = {}) {
    this.#assert()
    let record
    try { record = this.#store.resolve(version) } catch (error) { return { state: 'NOT_READY', bytesReady: false, processRunnable: false, processConnected: false, reason: safe(error).code } }
    if (!record) return { state: 'NOT_READY', bytesReady: false, processRunnable: false, processConnected: false, reason: 'MAGPIE_NOT_INSTALLED' }
    try {
      const checked = await this.#store.inspect(record.id, this.#options.trustedKeys)
      const trusted = checked.verification.state === 'VERIFIED', runnable = trusted && !!this.#options.launcher
      const selected = record.id === this.#session?.id
      const connected = selected && this.#runtimeReady()
      const inactive = selected ? this.#runtimeError() ?? (this.#enabled ? 'MAGPIE_PROCESS_EXITED' : 'MAGPIE_DISABLED') : 'MAGPIE_DISABLED'
      return { state: connected ? 'READY' : 'READY_BYTES_ONLY', version: record.plan.tag, id: record.id, bytesReady: true, signature: checked.verification, processRunnable: runnable, processConnected: connected, reason: connected ? null : !trusted ? checked.verification.reason : !this.#options.launcher ? 'MAGPIE_LAUNCHER_MISSING' : inactive }
    } catch (error) { return { state: 'NOT_READY', version: record.plan.tag, id: record.id, bytesReady: false, processRunnable: false, processConnected: false, reason: safe(error).code } }
  }
  async #stopHandle(handle) {
    const timeout = AbortSignal.timeout(this.#options.stopTimeoutMs)
    let result
    try { result = await waitFor(Promise.resolve().then(() => handle.stop()), timeout) }
    catch (error) {
      if (error instanceof WorkbenchError && error.code === stopUnconfirmed ||
        timeout.aborted && /^(?:darwin|linux)-/.test(this.#options.platform)) fail(stopUnconfirmed)
      fail('MAGPIE_STOP_FAILED')
    }
    if (result?.stopped !== true) fail('MAGPIE_STOP_FAILED')
  }
  async #stop() {
    this.#enabled = false
    const session = this.#session
    if (!session) return
    await this.#stopHandle(session.handle)
    if (this.#session === session) this.#session = null
  }
  disable() {
    this.#assert(); this.#enabled = false
    if (this.#disabling) return this.#disabling
    const operation = this.#operation
    operation?.controller.abort()
    const pending = (async () => {
      await operation?.promise.catch(() => {})
      this.#state = 'stopping'
      try { await this.#stop(); this.#state = this.#store.snapshot().records.length ? 'installed' : 'uninstalled'; this.#error = null; return this.status() }
      catch (error) { this.#state = 'error'; this.#error = safe(error).code; throw safe(error) }
    })()
    this.#disabling = pending
    pending.finally(() => { if (this.#disabling === pending) this.#disabling = null }).catch(() => {})
    return pending
  }
  enable({ version, signal, timeoutMs } = {}) {
    return this.#activate(version, 'starting', { signal, timeoutMs })
  }
  rollback({ version, signal, timeoutMs } = {}) {
    this.#assert()
    const target = version ?? this.#store.snapshot().previous
    if (!target) return Promise.reject(new WorkbenchError('MAGPIE_VERSION_UNAVAILABLE'))
    return this.#activate(target, 'rolling-back', { signal, timeoutMs })
  }
  #activate(version, state, options) {
    return this.#run(state, async current => {
      const record = this.#store.resolve(version)
      if (!record) fail('MAGPIE_NOT_INSTALLED')
      if (record.plan.platform !== this.#options.platform) fail('MAGPIE_PLATFORM_UNAVAILABLE')
      const checked = await this.#store.inspect(record.id, this.#options.trustedKeys)
      if (checked.verification.state !== 'VERIFIED') fail(checked.verification.reason)
      if (!this.#options.launcher) fail('MAGPIE_LAUNCHER_MISSING')
      aborted(current)
      if (this.#session?.id === record.id && this.#runtimeReady()) { this.#state = 'ready'; return this.readiness({ version: record.id }) }
      await this.#stop(); aborted(current)
      const selection = this.#store.snapshot()
      await this.#store.beginActivation(record.id)
      let handle, committed = false, readyTimer
      try {
        const readyController = new AbortController()
        readyTimer = setTimeout(() => readyController.abort(), this.#options.readyTimeoutMs); readyTimer.unref()
        const readySignal = AbortSignal.any([current, readyController.signal])
        const dataDir = await this.#store.dataDirectory(record.id)
        const pending = Promise.resolve().then(() => this.#options.launcher.start({ executable: checked.executable, dataDir, version: record.plan.tag, platform: record.plan.platform, sha256: record.plan.asset.sha256, args: ['web'], signal: readySignal }))
        // A late host launcher result must be stopped after cancellation too.
        pending.then(late => { if (readySignal.aborted && late && late !== handle) Promise.resolve(late.stop?.()).catch(() => {}) }, () => {})
        handle = await waitFor(pending, readySignal)
        if (!handle || typeof handle.ready !== 'function' || typeof handle.stop !== 'function' || typeof handle.status !== 'function') fail('MAGPIE_LAUNCHER_INVALID')
        const ready = await waitFor(handle.ready({ signal: readySignal }), readySignal)
        aborted(readySignal)
        if (ready?.ready !== true || ready.owned !== true) fail('MAGPIE_NOT_READY')
        const actual = handle.status()
        if (actual?.state !== 'ready' || actual.owned !== true) fail('MAGPIE_NOT_READY')
        clearTimeout(readyTimer)
        await this.#store.finishActivation(record.id, true); committed = true
        aborted(current)
        this.#session = { id: record.id, handle }; this.#enabled = true; this.#state = 'ready'
        return this.readiness({ version: record.id })
      } catch (error) {
        this.#enabled = false
        let stopError
        if (handle?.stop) {
          try { await this.#stopHandle(handle) }
          catch (failure) { this.#session = { id: record.id, handle }; stopError = failure }
        }
        if (!committed) await this.#store.finishActivation(record.id, false)
        else await this.#store.restoreSelection(selection)
        if (stopError) throw stopError
        throw current.aborted ? new WorkbenchError('MAGPIE_CANCELLED') : safe(error, 'MAGPIE_LAUNCH_FAILED')
      } finally { clearTimeout(readyTimer) }
    }, options)
  }
  async remove({ version, purgeData = false } = {}) {
    this.#assert()
    if (typeof purgeData !== 'boolean') fail('MAGPIE_INVALID_INPUT')
    const record = this.#store.resolve(version)
    if (!record) fail('MAGPIE_NOT_INSTALLED')
    if ((this.#session && (!this.#enabled || this.#session.id === record.id)) || this.#operation || this.#disabling) await this.disable()
    return this.#run('stopping', async () => {
      const result = await this.#store.remove(record.id, { purgeData })
      this.#state = this.#runtimeReady() ? 'ready' : this.#store.snapshot().records.length ? 'installed' : 'uninstalled'
      return result
    })
  }
  close() {
    if (this.#closePromise) return this.#closePromise
    this.#closed = true; this.#enabled = false
    const operation = this.#operation, disabling = this.#disabling; operation?.controller.abort()
    this.#closePromise = (async () => {
      await operation?.promise.catch(() => {})
      await disabling?.catch(() => {})
      await this.#stop()
      await this.#store.close()
    })()
    this.#closePromise.catch(() => { this.#closePromise = null })
    return this.#closePromise
  }
}
