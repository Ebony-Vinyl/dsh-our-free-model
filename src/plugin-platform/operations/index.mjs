import { randomUUID } from 'node:crypto'
import { OPERATION_KINDS } from '../../../packages/plugin-sdk/src/spec.mjs'
import { DiskStore, localId } from './store.mjs'
import { ResourceStore } from './resources.mjs'
import { assertDto, publicJson, sameAccount, validateOutput } from './validation.mjs'
import { OperationError, contractError, deadline, fail, pause, safe, waitFor } from './errors.mjs'

export { OperationError } from './errors.mjs'
export { validateOutput } from './validation.mjs'
const terminal = new Set(['succeeded', 'failed', 'cancelled', 'expired'])
const clone = value => structuredClone(value)
const adapterKey = ref => `${ref.packageId}/${ref.providerId}`

/** Trusted host authority. All scope and adapter values are host-owned. */
export class NativeOperations {
  #store; #jobs = new Map(); #adapters = new Map(); #active = new Map(); #queues = new Map(); #closed = false; #closing
  constructor({ directory, transport, authorize, now = Date.now, timeoutMs = 30_000, pollMs = 100, maxResourceBytes = 64 * 1024 * 1024, maxStoreBytes = 512 * 1024 * 1024, maxResources = 1000, maxJobs = 10_000, maxActive = 16, ttlMs = 86_400_000 } = {}) {
    if (typeof directory !== 'string' || !directory || typeof authorize !== 'function' || typeof now !== 'function') fail('INVALID_OPERATION_HOST')
    for (const value of [timeoutMs, pollMs, maxResourceBytes, maxStoreBytes, maxResources, maxJobs, maxActive, ttlMs]) if (!Number.isSafeInteger(value) || value < 1) fail('INVALID_LIMIT')
    this.#store = new DiskStore(directory)
    Object.assign(this, { now, timeoutMs, pollMs, ttlMs, maxJobs, maxActive })
    this.resources = new ResourceStore({ store: this.#store, transport, now, timeoutMs, maxBytes: maxResourceBytes, maxStoreBytes, maxResources, authorize: (resource, scope, action = 'resource.read', allowExpired = false) => {
      const record = this.#lookup(resource.source.operationId)
      this.#check(record, scope, action, allowExpired)
      if (!sameAccount(record.request.accountRef, resource.accountRef) || !record.handle.resources?.some(ref => ref.id === resource.id)) fail('FORBIDDEN')
    } })
    this.authorize = authorize
  }
  async open() {
    await this.#store.open()
    try {
      await this.resources.open()
      const ids = await this.#store.ids('jobs')
      if (ids.length > this.maxJobs) fail('OPERATION_LIMIT')
      for (const id of ids) {
        const record = await this.#store.read('jobs', id)
        if (record.schemaVersion !== 1) fail('OPERATION_VERSION_NOT_READY')
        assertDto('RequestEnvelope', record.request); assertDto('OperationHandle', record.handle)
        if (record.handle.jobId !== id || !sameAccount(record.request.accountRef, record.handle.accountRef) || record.request.kind !== record.handle.kind || record.handle.providerId !== record.request.accountRef.providerId || typeof record.adapterVersion !== 'string') fail('CORRUPT_STORE')
        if (record.result) { assertDto('OperationResult', record.result); if (!sameAccount(record.result.accountRef, record.request.accountRef) || record.result.kind !== record.request.kind || record.result.requestId !== record.request.requestId) fail('CORRUPT_STORE') }
        if (record.submitting && !terminal.has(record.handle.state)) {
          record.submitting = false; record.handle.state = 'failed'; record.handle.error = contractError(new OperationError('SUBMISSION_INTERRUPTED'), record.request.requestId)
          await this.#store.write('jobs', id, record)
        }
        this.#jobs.set(id, record)
      }
      return this
    } catch (error) { await this.#store.close(); throw safe(error) }
  }
  register({ packageId, providerId, version, kinds, async: asynchronous = false, adapter } = {}) {
    assertDto('AccountRef', { packageId, providerId, accountId: 'validation' })
    if (typeof version !== 'string' || !/^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(version) || !Array.isArray(kinds) || !kinds.length || new Set(kinds).size !== kinds.length || kinds.some(kind => !OPERATION_KINDS.includes(kind))) fail('INVALID_ADAPTER')
    if (typeof adapter?.create !== 'function' || (asynchronous && ['get', 'cancel'].some(name => typeof adapter[name] !== 'function'))) fail('INVALID_ADAPTER')
    const key = adapterKey({ packageId, providerId })
    if (this.#adapters.has(key)) fail('ADAPTER_ALREADY_REGISTERED')
    this.#adapters.set(key, { version, kinds: new Set(kinds), adapter })
    return () => { this.#adapters.delete(key); for (const [jobId, active] of this.#active) if (adapterKey(this.#jobs.get(jobId).request.accountRef) === key) active.controller.abort(new OperationError('ADAPTER_REVOKED')) }
  }
  #lookup(id) { if (this.#closed) fail('OPERATIONS_CLOSED'); if (!localId(id)) fail('INVALID_ID'); const record = this.#jobs.get(id); if (!record) fail('OPERATION_NOT_FOUND'); return record }
  #adapter(record) {
    const registered = this.#adapters.get(adapterKey(record.request.accountRef))
    if (!registered) fail('ADAPTER_NOT_READY')
    if (registered.version !== record.adapterVersion) fail('ADAPTER_VERSION_MISMATCH')
    if (!registered.kinds.has(record.request.kind)) fail('OPERATION_KIND_NOT_READY')
    return registered.adapter
  }
  #check(record, scope, action, allowExpired = false) {
    if (this.#closed) fail('OPERATIONS_CLOSED')
    if (!scope || !Array.isArray(scope.packageIds) || !scope.packageIds.includes(record.request.accountRef.packageId) || (scope.accountRef && !sameAccount(scope.accountRef, record.request.accountRef))) fail('FORBIDDEN')
    if (this.authorize({ action, accountRef: clone(record.request.accountRef), kind: record.request.kind, jobId: record.handle.jobId }, scope) !== true) fail('FORBIDDEN')
    if (action !== 'resource.remove') this.#adapter(record)
    if (!allowExpired && record.handle.expiresAt !== null && record.handle.expiresAt <= this.now()) fail('OPERATION_EXPIRED')
  }
  #serial(id, fn) {
    const previous = this.#queues.get(id) ?? Promise.resolve()
    const operation = previous.catch(() => {}).then(fn)
    this.#queues.set(id, operation)
    operation.finally(() => { if (this.#queues.get(id) === operation) this.#queues.delete(id) }).catch(() => {})
    return operation
  }
  async #invoke(record, method, options) {
    // Queued work may outlive its initial admission check or host shutdown.
    this.#check(record, options.scope, `operation.${method}`)
    if (this.#active.size >= this.maxActive) fail('OPERATION_LIMIT')
    const adapter = this.#adapter(record)
    if (typeof adapter[method] !== 'function') fail('OPERATION_METHOD_NOT_READY')
    const scope = deadline(options.signal, options.timeoutMs ?? record.request.timeoutMs ?? this.timeoutMs)
    this.#active.set(record.handle.jobId, scope)
    const context = Object.freeze({ signal: scope.signal, accountRef: clone(record.request.accountRef), upstreamJobId: record.upstreamJobId,
      handle: clone(record.handle), download: async spec => {
        this.#check(record, options.scope, 'resource.create')
        const resource = await this.resources.import(record.handle, spec, scope.signal)
        if (scope.signal.aborted) throw safe(null, scope.signal)
        record.handle.resources ??= []; record.handle.resources.push(resource)
        await this.#store.write('jobs', record.handle.jobId, record)
        return clone(resource)
      } })
    try {
      const result = await waitFor(adapter[method](method === 'create' ? clone(record.request) : clone(record.handle), context), scope.signal)
      this.#check(record, options.scope, `operation.${method}`)
      return result
    }
    catch (error) { throw safe(error, scope.signal) }
    finally { if (this.#active.get(record.handle.jobId) === scope) this.#active.delete(record.handle.jobId); scope.close() }
  }
  async #apply(original, update) {
    const record = clone(original)
    if (!update || typeof update !== 'object' || Array.isArray(update) || Object.keys(update).some(key => !['state', 'upstreamJobId', 'progress', 'expiresAt', 'output', 'usage', 'resources', 'error', 'extensions'].includes(key))) fail('INVALID_ADAPTER_RESULT')
    const previous = record.handle.state, state = update.state ?? previous
    if (!['queued', 'running', 'succeeded', 'failed', 'cancelled', 'expired'].includes(state) || (terminal.has(previous) && state !== previous) || (previous === 'running' && state === 'queued')) fail('INVALID_OPERATION_TRANSITION')
    if (update.upstreamJobId !== undefined) {
      if (typeof update.upstreamJobId !== 'string' || !update.upstreamJobId || update.upstreamJobId.length > 2048 || (record.upstreamJobId && record.upstreamJobId !== update.upstreamJobId)) fail('UPSTREAM_JOB_MISMATCH')
      record.upstreamJobId = update.upstreamJobId
    }
    if (['queued', 'running'].includes(state) && !record.upstreamJobId) fail('UPSTREAM_JOB_ID_REQUIRED')
    if (update.progress !== undefined) {
      if (update.progress !== null && (typeof update.progress !== 'number' || !Number.isFinite(update.progress) || update.progress < 0 || update.progress > 1)) fail('INVALID_PROGRESS')
      record.handle.progress = update.progress
    }
    if (update.expiresAt !== undefined) {
      if (update.expiresAt !== null && (!Number.isSafeInteger(update.expiresAt) || update.expiresAt <= this.now())) fail('OPERATION_EXPIRED')
      if (record.handle.expiresAt !== null && (update.expiresAt === null || update.expiresAt > record.handle.expiresAt)) fail('EXPIRY_EXTENSION_DENIED')
      record.handle.expiresAt = update.expiresAt
    }
    if (update.extensions !== undefined) record.handle.extensions = publicJson(update.extensions)
    if (update.resources !== undefined) {
      if (!Array.isArray(update.resources)) fail('INVALID_RESOURCE_REF')
      for (const ref of update.resources) if (!record.handle.resources?.some(owned => owned.id === ref.id && JSON.stringify(owned) === JSON.stringify(ref))) fail('RESOURCE_NOT_OWNED')
    }
    if (update.output !== undefined) {
      const result = { requestId: record.request.requestId, kind: record.request.kind, accountRef: record.request.accountRef, output: validateOutput(record.request.kind, update.output, record.request.input), resources: record.handle.resources ?? [] }
      if (['image', 'video', 'audio'].includes(record.request.kind) && result.resources.length === 0) fail('MEDIA_RESOURCE_REQUIRED')
      if (update.usage !== undefined) { assertDto('UsageSnapshot', update.usage); if (!sameAccount(update.usage.accountRef, record.request.accountRef)) fail('ACCOUNT_MISMATCH'); result.usage = update.usage }
      record.result = assertDto('OperationResult', result)
    }
    if (state === 'succeeded' && record.result === undefined && typeof this.#adapter(record).result !== 'function') fail('RESULT_REQUIRED')
    if (state === 'failed') record.handle.error = contractError(new OperationError(['CONTENT_BLOCKED', 'QUOTA_EXCEEDED', 'UNSUPPORTED_INPUT', 'UPSTREAM_CANCELLED', 'UPSTREAM_EXPIRED'].includes(update.error?.code) ? update.error.code : 'UPSTREAM_FAILED'), record.request.requestId)
    record.handle.state = state
    assertDto('OperationHandle', record.handle)
    await this.#store.write('jobs', record.handle.jobId, record)
    Object.assign(original, record)
  }
  async create(raw, options = {}) {
    if (this.#closed) fail('OPERATIONS_CLOSED')
    if (this.#jobs.size >= this.maxJobs) fail('OPERATION_LIMIT')
    const request = clone(assertDto('RequestEnvelope', raw)), registration = this.#adapters.get(adapterKey(request.accountRef))
    if (Buffer.byteLength(JSON.stringify(request)) > 1024 * 1024) fail('REQUEST_TOO_LARGE')
    if (!registration) fail('ADAPTER_NOT_READY')
    const now = this.now(), jobId = randomUUID(), record = { schemaVersion: 1, request, adapterVersion: registration.version, submitting: true,
      handle: { jobId, providerId: request.accountRef.providerId, accountRef: request.accountRef, kind: request.kind, state: 'queued', createdAt: now, expiresAt: now + this.ttlMs, progress: null, resources: [] } }
    this.#check(record, options.scope, 'operation.create')
    this.#jobs.set(jobId, record)
    return this.#serial(jobId, async () => {
      // Register the initial write synchronously with the job queue so close()
      // retains the owner lock through all admitted persistence and work.
      try { this.#check(record, options.scope, 'operation.create'); await this.#store.write('jobs', jobId, record) }
      catch (error) { this.#jobs.delete(jobId); throw safe(error) }
      try { await this.#apply(record, await this.#invoke(record, 'create', options)); return clone(record.handle) }
      catch (error) { record.handle.state = 'failed'; record.handle.error = contractError(safe(error), request.requestId); await this.#store.write('jobs', jobId, record); throw safe(error) }
      finally { record.submitting = false; await this.#store.write('jobs', jobId, record) }
    })
  }
  async get(jobId, options = {}) {
    const record = this.#lookup(jobId); this.#check(record, options.scope, 'operation.get', true)
    return this.#serial(jobId, async () => {
      this.#check(record, options.scope, 'operation.get', true)
      if (record.handle.expiresAt !== null && record.handle.expiresAt <= this.now()) { record.handle.state = 'expired'; await this.#store.write('jobs', jobId, record); return clone(record.handle) }
      if (!terminal.has(record.handle.state) && options.refresh !== false) await this.#apply(record, await this.#invoke(record, 'get', options))
      return clone(record.handle)
    })
  }
  watch(jobId, options = {}) {
    const host = this, controller = new AbortController()
    const iterator = (async function* () {
      const scope = deadline(options.signal, options.timeoutMs ?? host.timeoutMs), abort = () => scope.controller.abort(new OperationError('CANCELLED'))
      controller.signal.addEventListener('abort', abort, { once: true }); if (controller.signal.aborted) abort()
      try {
        let last
        for (;;) {
          const handle = await host.get(jobId, { ...options, signal: scope.signal })
          const text = JSON.stringify(handle)
          if (text !== last) { last = text; yield handle }
          if (terminal.has(handle.state)) return
          await pause(host.pollMs, scope.signal)
        }
      } finally { scope.close(); controller.signal.removeEventListener('abort', abort) }
    })()
    return { [Symbol.asyncIterator]() { return this }, next: (...args) => iterator.next(...args), return: () => { controller.abort(); return iterator.return() }, cancel: () => controller.abort() }
  }
  async cancel(jobId, options = {}) {
    const record = this.#lookup(jobId); this.#check(record, options.scope, 'operation.cancel')
    this.#active.get(jobId)?.controller.abort(new OperationError('CANCELLED'))
    return this.#serial(jobId, async () => {
      this.#check(record, options.scope, 'operation.cancel')
      if (terminal.has(record.handle.state)) return clone(record.handle)
      record.cancelRequested = true; await this.#store.write('jobs', jobId, record)
      await this.#apply(record, await this.#invoke(record, 'cancel', options))
      return clone(record.handle)
    })
  }
  async result(jobId, options = {}) {
    const record = this.#lookup(jobId); this.#check(record, options.scope, 'operation.result')
    return this.#serial(jobId, async () => {
      this.#check(record, options.scope, 'operation.result')
      if (record.handle.state !== 'succeeded') fail('RESULT_NOT_READY')
      if (!record.result) await this.#apply(record, { ...await this.#invoke(record, 'result', options), state: 'succeeded' })
      if (!record.result) fail('RESULT_NOT_READY')
      return clone(record.result)
    })
  }
  execute(request, options = {}) {
    const host = this, controller = new AbortController()
    const iterator = (async function* () {
      const scope = deadline(options.signal, options.timeoutMs ?? host.timeoutMs), abort = () => scope.controller.abort(new OperationError('CANCELLED'))
      controller.signal.addEventListener('abort', abort, { once: true }); if (controller.signal.aborted) abort()
      options = { ...options, signal: scope.signal }
      let sequence = 0
      const emit = event => assertDto('ExecuteEvent', { requestId: request.requestId, sequence: sequence++, ...event })
      try {
        const created = await host.create(request, options)
        yield emit({ type: 'start', payload: { jobId: created.jobId, kind: created.kind } })
        for await (const handle of host.watch(created.jobId, options)) {
          yield emit({ type: 'progress', payload: { jobId: handle.jobId, state: handle.state, progress: handle.progress ?? null } })
          if (handle.state === 'succeeded') {
            const result = await host.result(handle.jobId, options)
            for (const resource of result.resources ?? []) yield emit({ type: 'resource', resource })
            yield emit({ type: 'finish', reason: 'succeeded', result })
          } else if (handle.state === 'failed') yield emit({ type: 'error', error: handle.error })
          else if (handle.state === 'cancelled') yield emit({ type: 'cancelled', reason: 'cancelled' })
          else if (handle.state === 'expired') yield emit({ type: 'error', error: contractError(new OperationError('OPERATION_EXPIRED'), request.requestId) })
        }
      } catch (error) {
        const failure = safe(error, scope.signal)
        yield emit(failure.code === 'CANCELLED' ? { type: 'cancelled', reason: 'CANCELLED' } : { type: 'error', error: contractError(failure, request.requestId) })
      } finally { scope.close(); controller.signal.removeEventListener('abort', abort) }
    })()
    return { [Symbol.asyncIterator]() { return this }, next: (...args) => iterator.next(...args), return: () => { controller.abort(); return iterator.return() }, cancel: () => controller.abort() }
  }
  stats() { return { jobs: this.#jobs.size, active: this.#active.size, closed: this.#closed } }
  close() {
    if (this.#closing) return this.#closing
    this.#closed = true
    this.#closing = (async () => {
      for (const active of this.#active.values()) active.controller.abort(new OperationError('CANCELLED'))
      await Promise.allSettled([...this.#queues.values()]); await this.resources.close?.(); await this.#store.close()
    })()
    return this.#closing
  }
}
export const openOperations = async options => new NativeOperations(options).open()
