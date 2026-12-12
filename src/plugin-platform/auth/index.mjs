import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import { inspect } from 'node:util'
import { accountKey, assertContract, validateSchema } from '../../../packages/plugin-sdk/src/index.mjs'
import { CONTRACT_SCHEMAS } from '../../../packages/plugin-sdk/src/spec.mjs'
import { openVault, validateCredential } from './vault.mjs'
import { AuthError, contractError, fail, safeError } from './errors.mjs'

export { AuthError } from './errors.mjs'
const terminal = new Set(['completed', 'cancelled', 'expired', 'failed'])
const clone = value => structuredClone(value)
const fingerprint = value => createHash('sha256').update(typeof value === 'string' ? value : JSON.stringify(value)).digest('hex').slice(0, 12)
const providerKey = ({ packageId, providerId }) => JSON.stringify([packageId, providerId])
const methodDigest = method => createHash('sha256').update(JSON.stringify(method)).digest('hex')
const defaults = { now: () => Date.now(), setTimeout, clearTimeout }
const requirementsByKind = Object.freeze({ 'api-key': [], manual: [], form: [], 'device-code': ['network'], qr: ['network', 'presentation'], browser: ['network', 'browser'], 'oauth-pkce': ['network', 'browser'] })

function validate(name, value) {
  try { assertContract(name, value) } catch { fail('AUTH_INVALID_INPUT') }
  return value
}
function sameSecret(left, right) {
  if (typeof left !== 'string' || typeof right !== 'string') return false
  const a = Buffer.from(left), b = Buffer.from(right)
  return a.length === b.length && timingSafeEqual(a, b)
}
function boundedTime(value, fallback) {
  const time = value ?? fallback
  if (!Number.isSafeInteger(time) || time < 1 || time > 24 * 60 * 60 * 1000) fail('AUTH_INVALID_INPUT')
  return time
}
function checkCallback(value) {
  try {
    const uri = new URL(value)
    if (uri.username || uri.password || uri.search || uri.hash || !/^[a-z][a-z0-9+.-]*:$/.test(uri.protocol)) fail('AUTH_INVALID_INPUT')
    if (uri.protocol === 'http:' && !['127.0.0.1', '[::1]', 'localhost'].includes(uri.hostname)) fail('AUTH_INVALID_INPUT')
  } catch { fail('AUTH_INVALID_INPUT') }
  return value
}
function privateJson(value) {
  try { assertContract('JsonValue', value) } catch { fail('AUTH_ADAPTER_INVALID') }
  return clone(value)
}
function credentialHint(credential) { return `credential •••• ${fingerprint(credential.secrets)}` }
function scrubSession(row) {
  row.privateState = null
  row.presentation = null
  row.pkce = null
}

/** No arbitrary adapter text, URLs, callback input, or private-state fields enter DTOs. */
function publicPrompt(method, phase = 'waiting') {
  const kind = method.kind
  const properties = method.inputSchema?.properties
  const required = new Set(Array.isArray(method.inputSchema?.required) ? method.inputSchema.required : [])
  const fields = properties && typeof properties === 'object' && !Array.isArray(properties)
    ? Object.entries(properties).filter(([id]) => /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(id)).slice(0, 64)
      .map(([id, schema]) => ({ id, type: ['string', 'number', 'integer', 'boolean'].includes(schema?.type) ? schema.type : 'string', required: required.has(id), sensitive: true }))
    : []
  return { kind, phase, fields, presentationAvailable: ['device-code', 'qr', 'browser', 'oauth-pkce'].includes(kind) }
}

function waitFor(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(new AuthError('AUTH_CANCELLED'))
  return new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(new AuthError('AUTH_CANCELLED')) }
    const cleanup = () => signal.removeEventListener('abort', abort)
    signal.addEventListener('abort', abort, { once: true })
    promise.then(value => { cleanup(); resolve(value) }, error => { cleanup(); reject(error) })
  })
}

/**
 * Trusted-host object. Never expose this object, withCredential, withPresentation,
 * registerProvider, or refresh adapters to a worker/RPC caller. Public facades below
 * contain only detached SDK DTOs. The host capability bridge enforces caller scope.
 */
class AuthAuthority {
  #vault; #state; #clock; #host; #policy; #providers = new Map(); #tail = Promise.resolve()
  #flights = new Map(); #jobs = new Map(); #leases = new Map(); #timers = new Map()
  #adapterCancels = new Map()
  #closing = false; #closed = false; #closePromise

  constructor(vault, { clock = defaults, host = {}, policy }) {
    this.#vault = vault
    this.#state = vault.state
    this.#clock = { ...defaults, ...clock }
    this.#host = Object.freeze({ ...host })
    this.#policy = policy
    this.auth = Object.freeze({
      methods: scope => this.describeMethods(scope),
      begin: (input, options) => this.#begin(input, options),
      step: (input, options) => this.#step(input, options),
      cancel: input => this.#cancel(input),
      get: transactionId => this.#getSession(transactionId),
      expire: () => this.#expire(),
    })
    this.accounts = Object.freeze({
      list: scope => this.#list(scope),
      get: ref => this.#getAccount(ref),
      update: (ref, patch) => this.#update(ref, patch),
      logout: (ref, options) => this.#revoke(ref, options, false),
      remove: (ref, options) => this.#revoke(ref, options, true),
      refresh: (ref, options) => this.refresh(ref, options),
    })
  }
  [inspect.custom]() { return { type: 'OFMAuthAuthority', ...this.health() } }
  toJSON() { return this.health() }
  #assertOpen() {
    if (this.#closed || this.#closing) fail('AUTH_CLOSED')
    if (this.#vault.health().faulted) fail('AUTH_COMMIT_UNCERTAIN')
  }
  #now() {
    const value = this.#clock.now()
    if (!Number.isSafeInteger(value) || value < 0) fail('AUTH_INVALID_INPUT')
    return value
  }
  #checkPolicy(refOrScope, action) {
    if (typeof this.#policy !== 'function') fail('AUTH_POLICY_UNAVAILABLE')
    let decision
    try { decision = this.#policy(Object.freeze(clone(refOrScope)), action) } catch { fail('AUTH_POLICY_DENIED') }
    if (decision !== true) {
      // Async policies are not accepted inside the serialized commit. Consume any
      // rejection without exposing its text or creating an unhandled rejection.
      if (typeof decision?.then === 'function') Promise.resolve(decision).catch(() => {})
      fail('AUTH_POLICY_DENIED')
    }
  }
  #transact(operation) {
    this.#assertOpen()
    const next = this.#tail.then(async () => {
      if (this.#closed) fail('AUTH_CLOSED')
      const draft = clone(this.#state)
      const result = operation(draft)
      draft.revision++
      await this.#vault.persist(draft)
      this.#state = draft
      return clone(result)
    })
    this.#tail = next.catch(() => {})
    return next
  }
  #row(ref, state = this.#state) {
    validate('AccountRef', ref)
    const key = accountKey(ref)
    const row = state.accounts.find(candidate => accountKey(candidate.summary.accountRef) === key)
    if (!row) fail('AUTH_ACCOUNT_NOT_FOUND')
    return row
  }
  #usable(row) {
    if (!row.summary.enabled || !row.credential || (row.credential.expiresAt !== undefined && this.#now() >= row.credential.expiresAt)) fail('AUTH_ACCOUNT_UNAVAILABLE')
    return row
  }
  #checkRevision(row, expected) {
    if (!Number.isSafeInteger(expected) || expected !== row.summary.revision) fail('AUTH_REVISION_CONFLICT')
  }
  #summary(row) {
    const summary = clone(row.summary)
    summary.label = this.#redactLabel(summary.label, row.credential)
    if (row.credential?.expiresAt !== undefined && this.#now() >= row.credential.expiresAt) summary.state = 'expired'
    if (row.credential && row.summary.enabled) {
      try { this.#checkPolicy(row.summary.accountRef, 'use') }
      catch (error) { summary.state = 'error'; summary.error = contractError(error.code) }
    }
    return summary
  }
  #redactLabel(label, credential) {
    if (typeof label !== 'string' || label.length < 1 || label.length > 128 || /[\x00-\x1f\x7f]/.test(label)) fail('AUTH_INVALID_INPUT')
    const secrets = [...this.#state.accounts.flatMap(row => Object.values(row.credential?.secrets ?? {})), ...Object.values(credential?.secrets ?? {})]
    // Values, regardless of their key names, are private. Short secrets are not exempt.
    return secrets.reduce((value, secret) => value.split(secret).join('••••'), label).slice(0, 128)
  }
  #safeScope(scope) {
    if (scope === undefined) return {}
    if (!scope || typeof scope !== 'object' || Array.isArray(scope) || Object.keys(scope).some(key => !['packageId', 'providerId'].includes(key))) fail('AUTH_INVALID_INPUT')
    if (scope.packageId !== undefined) validate('AccountRef', { packageId: scope.packageId, providerId: scope.providerId ?? 'scope', accountId: 'scope' })
    if (scope.providerId !== undefined) validate('AccountRef', { packageId: scope.packageId ?? 'scope', providerId: scope.providerId, accountId: 'scope' })
    return scope
  }
  #matches(ref, scope) { return (scope.packageId === undefined || ref.packageId === scope.packageId) && (scope.providerId === undefined || ref.providerId === scope.providerId) }
  #list(scope) {
    this.#assertOpen(); scope = this.#safeScope(scope)
    return this.#state.accounts.filter(row => this.#matches(row.summary.accountRef, scope)).map(row => this.#summary(row)).sort((a, b) => a.order - b.order || a.accountRef.accountId.localeCompare(b.accountRef.accountId))
  }
  #getAccount(ref) { this.#assertOpen(); return this.#summary(this.#row(ref)) }
  snapshot(scope) {
    this.#assertOpen(); scope = this.#safeScope(scope)
    return { version: 1, revision: this.#state.revision, accounts: this.#list(scope), sessions: this.#state.sessions.filter(row => this.#matches(row.public, scope)).map(row => this.#publicSession(row)) }
  }
  exportPublic(scope) { return this.snapshot(scope) }
  health() {
    return { ...this.#vault.health(), closed: this.#closed, accounts: this.#state.accounts.length, sessions: this.#state.sessions.length, registeredProviders: this.#providers.size }
  }

  registerProvider({ packageId, providerId, methods, adapter, requirements = {}, callbackUris = [] }) {
    this.#assertOpen()
    validate('AccountRef', { packageId, providerId, accountId: 'registration' })
    if (!Array.isArray(methods) || methods.length > 64 || !adapter || typeof adapter !== 'object' || !Array.isArray(callbackUris)) fail('AUTH_INVALID_INPUT')
    const methodMap = new Map()
    for (const raw of methods) {
      validate('AuthMethod', raw)
      if (methodMap.has(raw.id)) fail('AUTH_INVALID_INPUT')
      const required = [...new Set([...requirementsByKind[raw.kind], ...(requirements[raw.id] ?? [])])]
      if (required.some(name => !['network', 'browser', 'presentation'].includes(name))) fail('AUTH_INVALID_INPUT')
      methodMap.set(raw.id, { method: clone(raw), required })
    }
    const key = providerKey({ packageId, providerId })
    if (this.#providers.has(key)) fail('AUTH_INVALID_INPUT')
    const callbacks = callbackUris.map(checkCallback)
    this.#providers.set(key, { packageId, providerId, methods: methodMap, adapter, callbacks })
    return this.describeMethods({ packageId, providerId })
  }
  #registration(scope, methodId) {
    const provider = this.#providers.get(providerKey(scope))
    if (!provider) fail('AUTH_PROVIDER_UNKNOWN')
    if (methodId === undefined) return provider
    const entry = provider.methods.get(methodId)
    if (!entry) fail('AUTH_METHOD_UNAVAILABLE')
    const availability = this.#available(provider, entry)
    if (!availability.available) fail(availability.reason?.startsWith('AUTH_POLICY_') ? availability.reason : 'AUTH_METHOD_UNAVAILABLE')
    return { provider, ...entry }
  }
  #available(provider, entry) {
    const operations = { network: 'request', browser: 'open', presentation: 'present' }
    const missing = entry.required.filter(name => typeof this.#host[name]?.[operations[name]] !== 'function')
    const connected = typeof provider.adapter.begin === 'function' && typeof provider.adapter.step === 'function'
    if (connected && missing.length === 0) {
      try { this.#checkPolicy({ packageId: provider.packageId, providerId: provider.providerId }, 'authenticate') }
      catch (error) { return { available: false, missingCapabilities: missing, reason: error.code } }
    }
    return { available: connected && missing.length === 0, missingCapabilities: missing, ...(!connected ? { reason: 'AUTH_ADAPTER_NOT_CONNECTED' } : missing.length ? { reason: 'AUTH_HOST_CAPABILITY_NOT_CONNECTED' } : {}) }
  }
  describeMethods(scope) {
    this.#assertOpen()
    const provider = this.#registration(scope)
    return [...provider.methods.values()].map(entry => ({ method: clone(entry.method), ...this.#available(provider, entry) }))
  }
  #invalidate(ref, exceptTransactionId) {
    const key = accountKey(ref)
    this.#flights.get(key)?.controller.abort(new AuthError('AUTH_REVISION_CONFLICT'))
    for (const controller of this.#leases.get(key) ?? []) controller.abort(new AuthError('AUTH_ACCOUNT_UNAVAILABLE'))
    for (const [transactionId, job] of this.#jobs) if (transactionId !== exceptTransactionId && job.accountKey === key) job.controller.abort(new AuthError('AUTH_REVISION_CONFLICT'))
  }
  #cancelBoundSessions(state, ref) {
    for (const row of state.sessions) if (!terminal.has(row.public.state) && row.public.accountRef && accountKey(row.public.accountRef) === accountKey(ref)) {
      row.public.state = 'cancelled'; scrubSession(row)
    }
  }
  async #update(ref, patch) {
    this.#assertOpen(); validate('AccountMutation', patch)
    if (patch.enabled === true) this.#checkPolicy(ref, 'enable')
    const result = await this.#transact(state => {
      const row = this.#row(ref, state)
      this.#checkRevision(row, patch.expectedRevision)
      if (patch.enabled === true) this.#checkPolicy(ref, 'enable')
      const { expectedRevision, ...changes } = patch
      if (changes.label !== undefined) changes.label = this.#redactLabel(changes.label)
      Object.assign(row.summary, clone(changes))
      row.summary.revision++
      if (row.summary.credential) row.summary.credential.revision = row.summary.revision
      if (patch.enabled === false) this.#cancelBoundSessions(state, ref)
      return this.#summary(row)
    })
    this.#invalidate(ref)
    return result
  }
  async #revoke(ref, options, remove) {
    this.#assertOpen()
    if (!options || Object.keys(options).some(key => key !== 'expectedRevision')) fail('AUTH_INVALID_INPUT')
    const result = await this.#transact(state => {
      const row = this.#row(ref, state)
      this.#checkRevision(row, options.expectedRevision)
      row.summary.revision++; row.summary.credential = null; row.summary.state = 'logged-out'; row.summary.maskedHint = null
      row.credential = null
      this.#cancelBoundSessions(state, ref)
      const output = this.#summary(row)
      if (remove) state.accounts = state.accounts.filter(candidate => candidate !== row)
      return output
    })
    this.#invalidate(ref)
    return result
  }

  /** PRIVATE HOST PORT: reconcile durable F08 deletion epochs before admission. */
  async reconcilePackagePurges(epochs) {
    this.#assertOpen()
    if (!epochs || typeof epochs !== 'object' || Array.isArray(epochs) || Object.keys(epochs).length > 4096) fail('AUTH_INVALID_INPUT')
    for (const [packageId, epoch] of Object.entries(epochs)) {
      validate('AccountRef', { packageId, providerId: 'scope', accountId: 'scope' })
      if (typeof epoch !== 'string' || !/^[a-f0-9-]{36}$/.test(epoch)) fail('AUTH_INVALID_INPUT')
    }
    const pending = Object.entries(epochs).filter(([id, epoch]) => this.#state.packagePurges?.[id] !== epoch)
    if (!pending.length) return { purgedPackages: 0 }
    const result = await this.#transact(state => {
      const ids = new Set(pending.filter(([id, epoch]) => state.packagePurges?.[id] !== epoch).map(([id]) => id))
      const accounts = state.accounts.filter(row => ids.has(row.summary.accountRef.packageId)).map(row => row.summary.accountRef)
      const sessions = state.sessions.filter(row => ids.has(row.public.packageId)).map(row => row.public.transactionId)
      state.accounts = state.accounts.filter(row => !ids.has(row.summary.accountRef.packageId))
      state.sessions = state.sessions.filter(row => !ids.has(row.public.packageId))
      for (const id of ids) if (state.packageSecrets) delete state.packageSecrets[id]
      state.packagePurges ??= {}
      for (const [id, epoch] of pending) state.packagePurges[id] = epoch
      return { accounts, sessions, purgedPackages: ids.size }
    })
    for (const ref of result.accounts) this.#invalidate(ref)
    for (const id of result.sessions) {
      this.#jobs.get(id)?.controller.abort(new AuthError('AUTH_CANCELLED'))
      this.#clock.clearTimeout(this.#timers.get(id)); this.#timers.delete(id)
    }
    return { purgedPackages: result.purgedPackages }
  }

  /** PRIVATE HOST PORT: handler receives credential values; never expose over RPC. */
  async withPackageSecret(packageId, name, handler, { signal } = {}) {
    this.#assertOpen()
    validate('AccountRef', { packageId, providerId: 'scope', accountId: 'scope' })
    if (typeof name !== 'string' || !/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(name) || typeof handler !== 'function') fail('AUTH_INVALID_INPUT')
    this.#checkPolicy({ packageId, secretName: name }, 'package-secrets')
    if (signal?.aborted) fail('AUTH_CANCELLED')
    return waitFor(Promise.resolve().then(() => handler(this.#state.packageSecrets?.[packageId]?.[name] ?? null)), signal)
  }

  async setPackageSecret(packageId, name, value) {
    validate('AccountRef', { packageId, providerId: 'scope', accountId: 'scope' })
    if (typeof name !== 'string' || !/^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(name) || value !== null && (typeof value !== 'string' || !value || value.length > 65536)) fail('AUTH_INVALID_INPUT')
    return this.#transact(state => {
      this.#checkPolicy({ packageId, secretName: name }, 'package-secrets')
      state.packageSecrets ??= {}
      const values = { ...(state.packageSecrets[packageId] ?? {}) }
      if (value === null) delete values[name]
      else values[name] = value
      if (Object.keys(values).length) { validateCredential({ secrets: values }); state.packageSecrets[packageId] = values }
      else delete state.packageSecrets[packageId]
      return { stored: value !== null }
    })
  }

  async withCredential(ref, handler, { signal, expectedRevision, credentialRef } = {}) {
    this.#assertOpen()
    if (typeof handler !== 'function') fail('AUTH_INVALID_INPUT')
    this.#checkPolicy(ref, 'use')
    const row = this.#usable(this.#row(ref)), revision = row.summary.revision
    if (expectedRevision !== undefined) this.#checkRevision(row, expectedRevision)
    if (credentialRef && (credentialRef.id !== row.summary.credential.id || credentialRef.revision !== row.summary.credential.revision)) fail('AUTH_REVISION_CONFLICT')
    const key = accountKey(ref), controller = new AbortController()
    if (signal?.aborted) fail('AUTH_CANCELLED')
    const abort = () => controller.abort(new AuthError('AUTH_CANCELLED'))
    signal?.addEventListener('abort', abort, { once: true })
    const leases = this.#leases.get(key) ?? new Set(); this.#leases.set(key, leases); leases.add(controller)
    try {
      const result = await waitFor(Promise.resolve().then(() => handler({ accountRef: clone(ref), credentialRef: clone(row.summary.credential), credential: clone(row.credential), signal: controller.signal })), controller.signal)
      this.#assertOpen(); this.#checkRevision(this.#usable(this.#row(ref)), revision)
      this.#checkPolicy(ref, 'use')
      return result
    } catch (error) { throw safeError(error) }
    finally { signal?.removeEventListener('abort', abort); leases.delete(controller); if (!leases.size) this.#leases.delete(key) }
  }

  /** One adapter invocation per account revision. A caller abort cancels its wait. */
  refresh(ref, { expectedRevision, signal, timeoutMs } = {}) {
    this.#assertOpen()
    this.#checkPolicy(ref, 'refresh')
    const row = this.#row(ref)
    // Refresh may renew an expired credential but may never log in a logged-out account.
    if (!row.summary.enabled || !row.credential) fail('AUTH_ACCOUNT_UNAVAILABLE')
    if (expectedRevision !== undefined) this.#checkRevision(row, expectedRevision)
    const key = accountKey(ref), revision = row.summary.revision
    const active = this.#flights.get(key)
    if (active) {
      if (active.revision !== revision) fail('AUTH_REVISION_CONFLICT')
      return waitFor(active.promise, signal)
    }
    if (signal?.aborted) return Promise.reject(new AuthError('AUTH_CANCELLED'))
    const provider = this.#registration(ref)
    if (typeof provider.adapter.refresh !== 'function') fail('AUTH_REFRESH_UNAVAILABLE')
    const controller = new AbortController(), duration = boundedTime(timeoutMs, 30_000)
    const timer = this.#clock.setTimeout(() => controller.abort(new AuthError('AUTH_EXPIRED')), duration)
    timer?.unref?.()
    const flight = { revision, controller, promise: null }
    flight.promise = (async () => {
      try {
        const result = await waitFor(Promise.resolve().then(() => provider.adapter.refresh({ accountRef: clone(ref), credential: clone(row.credential), expectedRevision: revision, signal: controller.signal, host: this.#host })), controller.signal)
        if (controller.signal.aborted) throw controller.signal.reason
        const credential = validateCredential(result)
        return await this.#transact(state => {
          const current = this.#row(ref, state)
          this.#checkRevision(current, revision)
          this.#checkPolicy(ref, 'refresh')
          if (!current.summary.enabled || !current.credential) fail('AUTH_ACCOUNT_UNAVAILABLE')
          current.credential = credential; current.summary.revision++
          current.summary.credential.revision = current.summary.revision
          current.summary.state = credential.expiresAt !== undefined && this.#now() >= credential.expiresAt ? 'expired' : 'ready'
          current.summary.maskedHint = credentialHint(credential)
          current.summary.label = this.#redactLabel(current.summary.label, credential)
          return this.#summary(current)
        })
      } catch (error) { throw safeError(controller.signal.aborted ? controller.signal.reason : error) }
      finally {
        this.#clock.clearTimeout(timer)
        if (this.#flights.get(key) === flight) this.#flights.delete(key)
      }
    })()
    this.#flights.set(key, flight)
    return waitFor(flight.promise, signal)
  }

  #session(transactionId, state = this.#state) {
    if (typeof transactionId !== 'string') fail('AUTH_INVALID_INPUT')
    const row = state.sessions.find(candidate => candidate.public.transactionId === transactionId)
    if (!row) fail('AUTH_SESSION_NOT_FOUND')
    return row
  }
  #publicSession(row) {
    const output = clone(row.public)
    if (!terminal.has(output.state) && this.#now() >= output.expiresAt) output.state = 'expired'
    validate('AuthSession', output)
    return output
  }
  #correlate(row, input) {
    if (!sameSecret(row.public.nonce, input.nonce) || row.public.transactionId !== input.transactionId || row.public.callbackUri !== input.callbackUri) fail('AUTH_CORRELATION_FAILED')
  }
  #schedule(row) {
    const id = row.public.transactionId
    this.#clock.clearTimeout(this.#timers.get(id)); this.#timers.delete(id)
    if (this.#closing || this.#closed || terminal.has(row.public.state)) return
    const timer = this.#clock.setTimeout(() => {
      this.#timers.delete(id)
      // Abort the host operation even if writing the expired state later fails.
      if (this.#now() >= row.public.expiresAt) this.#jobs.get(id)?.controller.abort(new AuthError('AUTH_EXPIRED'))
      this.#expire().catch(() => {})
    }, Math.max(1, row.public.expiresAt - this.#now()))
    timer?.unref?.(); this.#timers.set(id, timer)
  }
  async restore() {
    const invalid = this.#state.sessions.some(row => !terminal.has(row.public.state) && (row.public.state === 'pending' || !row.method.resumable || this.#now() >= row.public.expiresAt))
    if (invalid) await this.#transact(state => {
      for (const row of state.sessions) if (!terminal.has(row.public.state)) {
        if (this.#now() >= row.public.expiresAt) { row.public.state = 'expired'; row.public.error = contractError('AUTH_EXPIRED'); scrubSession(row) }
        else if (row.public.state === 'pending' || !row.method.resumable) { row.public.state = 'failed'; row.public.error = contractError('AUTH_RESTART_REQUIRED'); scrubSession(row) }
      }
      return null
    })
    for (const row of this.#state.sessions) this.#schedule(row)
  }
  async #expire() {
    this.#assertOpen()
    const expiring = this.#state.sessions.filter(row => !terminal.has(row.public.state) && this.#now() >= row.public.expiresAt).map(clone)
    const ids = expiring.map(row => row.public.transactionId)
    if (!ids.length) return []
    const result = await this.#transact(state => {
      const expired = []
      for (const row of state.sessions) if (!terminal.has(row.public.state) && this.#now() >= row.public.expiresAt) {
        row.public.state = 'expired'; row.public.error = contractError('AUTH_EXPIRED'); scrubSession(row); expired.push(this.#publicSession(row))
      }
      return expired
    })
    for (const id of ids) { this.#jobs.get(id)?.controller.abort(new AuthError('AUTH_EXPIRED')); this.#clock.clearTimeout(this.#timers.get(id)); this.#timers.delete(id) }
    await Promise.all(expiring.map(row => this.#cancelAdapter(row, 'expired')))
    return result
  }
  async #getSession(id) {
    this.#assertOpen()
    const row = this.#session(id)
    if (!terminal.has(row.public.state) && this.#now() >= row.public.expiresAt) await this.#expire()
    return this.#publicSession(this.#session(id))
  }
  async #begin(input, { signal } = {}) {
    this.#assertOpen()
    if (signal?.aborted) fail('AUTH_CANCELLED')
    if (!input || typeof input !== 'object' || Object.keys(input).some(key => !['packageId', 'providerId', 'methodId', 'input', 'callbackUri', 'accountRef', 'expectedRevision', 'timeoutMs'].includes(key))) fail('AUTH_INVALID_INPUT')
    const { provider, method } = this.#registration(input, input.methodId)
    if (['api-key', 'manual', 'form'].includes(method.kind)) this.#checkPolicy({ packageId: input.packageId, providerId: input.providerId }, 'import')
    privateJson(input.input ?? null)
    // Validate the declared form before an adapter sees it: a missing required
    // field is the caller's input error (HTTP 400), not an adapter failure.
    const provided = input.input ?? null
    const schema = method.inputSchema
    if (schema && typeof schema === 'object' && !Array.isArray(schema)) {
      const required = Array.isArray(schema.required) ? schema.required : []
      if (provided === null) {
        if (required.length) fail('AUTH_INVALID_INPUT')
      } else {
        const definitions = schema.$defs ? { ...CONTRACT_SCHEMAS, ...schema.$defs } : CONTRACT_SCHEMAS
        if (validateSchema(schema, provided, { definitions, path: '$.input' }).length) fail('AUTH_INVALID_INPUT')
      }
    }
    if (input.callbackUri !== undefined && !provider.callbacks.includes(checkCallback(input.callbackUri))) fail('AUTH_CORRELATION_FAILED')
    if (method.kind === 'oauth-pkce' && !input.callbackUri) fail('AUTH_CORRELATION_FAILED')
    if (input.accountRef) {
      validate('AccountRef', input.accountRef)
      if (providerKey(input.accountRef) !== providerKey(input)) fail('AUTH_CORRELATION_FAILED')
      const account = this.#row(input.accountRef)
      if (!account.summary.enabled) fail('AUTH_ACCOUNT_UNAVAILABLE')
      this.#checkRevision(account, input.expectedRevision)
      this.#checkPolicy(input.accountRef, 'reauthenticate')
    } else if (input.expectedRevision !== undefined) fail('AUTH_INVALID_INPUT')
    const transactionId = randomUUID(), nonce = randomBytes(32).toString('base64url'), createdAt = this.#now()
    const duration = boundedTime(input.timeoutMs, method.expiresInMs ?? 5 * 60_000)
    const verifier = method.kind === 'oauth-pkce' ? randomBytes(48).toString('base64url') : null
    const row = {
      public: { transactionId, packageId: input.packageId, providerId: input.providerId, methodId: method.id, nonce, state: 'pending', createdAt, expiresAt: createdAt + duration, prompt: publicPrompt(method, 'pending'), ...(input.callbackUri ? { callbackUri: input.callbackUri } : {}), ...(input.accountRef ? { accountRef: clone(input.accountRef) } : {}) },
      method: clone(method), methodDigest: methodDigest(method), expectedRevision: input.expectedRevision ?? null,
      privateState: null, presentation: null, pkce: verifier ? { verifier, challenge: createHash('sha256').update(verifier).digest('base64url'), method: 'S256' } : null,
    }
    await this.#transact(state => {
      if (signal?.aborted) fail('AUTH_CANCELLED')
      this.#checkPolicy({ packageId: input.packageId, providerId: input.providerId }, 'authenticate')
      if (['api-key', 'manual', 'form'].includes(method.kind)) this.#checkPolicy({ packageId: input.packageId, providerId: input.providerId }, 'import')
      // Re-check account state inside the commit, after any earlier account mutation.
      if (input.accountRef) { const account = this.#row(input.accountRef, state); this.#checkRevision(account, input.expectedRevision); this.#checkPolicy(input.accountRef, 'reauthenticate'); if (!account.summary.enabled) fail('AUTH_ACCOUNT_UNAVAILABLE') }
      while (state.sessions.length >= 512) {
        const index = state.sessions.findIndex(candidate => terminal.has(candidate.public.state))
        if (index < 0) fail('AUTH_BUSY')
        state.sessions.splice(index, 1)
      }
      state.sessions.push(row)
      return null
    })
    this.#schedule(row)
    return this.#runAuth(transactionId, 'begin', input.input ?? null, signal)
  }
  async #step(input, { signal } = {}) {
    this.#assertOpen(); validate('AuthStepInput', input)
    if (signal?.aborted) fail('AUTH_CANCELLED')
    const row = this.#session(input.transactionId)
    this.#correlate(row, input)
    if (!terminal.has(row.public.state) && this.#now() >= row.public.expiresAt) { await this.#expire(); fail('AUTH_EXPIRED') }
    if (terminal.has(row.public.state)) fail('AUTH_SESSION_TERMINAL')
    const { method } = this.#registration(row.public, row.public.methodId)
    if (methodDigest(method) !== row.methodDigest) fail('AUTH_METHOD_CHANGED')
    if (method.kind === 'oauth-pkce' && (!input.input || typeof input.input.code !== 'string' || input.input.code.length < 1 || !sameSecret(input.input.state, row.public.nonce))) fail('AUTH_CORRELATION_FAILED')
    return this.#runAuth(input.transactionId, 'step', input.input, signal)
  }
  async #cancelAdapter(row, reason) {
    const id = row.public.transactionId
    if (this.#adapterCancels.has(id)) return this.#adapterCancels.get(id)
    const task = (async () => {
      let timer
      try {
        // Cleanup remains available after policy or method admission changes.
        const provider = this.#providers.get(providerKey(row.public))
        if (typeof provider?.adapter.cancel !== 'function') return
        await Promise.race([
          Promise.resolve().then(() => provider.adapter.cancel({ transactionId: id, nonce: row.public.nonce, privateState: clone(row.privateState), reason })),
          new Promise(resolve => { timer = setTimeout(resolve, 2000); timer.unref?.() }),
        ])
      } catch { /* Cleanup cannot reverse persisted cancellation or expose diagnostics. */ }
      finally { clearTimeout(timer) }
    })()
    this.#adapterCancels.set(id, task)
    const retained = new Set(this.#state.sessions.map(entry => entry.public.transactionId))
    for (const key of this.#adapterCancels.keys()) if (!retained.has(key)) this.#adapterCancels.delete(key)
    return task
  }
  async #cancel(input) {
    this.#assertOpen()
    if (!input || typeof input !== 'object' || Object.keys(input).some(key => !['transactionId', 'nonce', 'callbackUri'].includes(key))) fail('AUTH_INVALID_INPUT')
    const current = this.#session(input.transactionId)
    this.#correlate(current, input)
    if (terminal.has(current.public.state)) return this.#publicSession(current)
    const cancelled = clone(current)
    const result = await this.#transact(state => {
      const row = this.#session(input.transactionId, state)
      this.#correlate(row, input)
      if (!terminal.has(row.public.state)) { row.public.state = this.#now() >= row.public.expiresAt ? 'expired' : 'cancelled'; scrubSession(row) }
      return this.#publicSession(row)
    })
    this.#jobs.get(input.transactionId)?.controller.abort(new AuthError(result.state === 'expired' ? 'AUTH_EXPIRED' : 'AUTH_CANCELLED'))
    this.#clock.clearTimeout(this.#timers.get(input.transactionId)); this.#timers.delete(input.transactionId)
    await this.#cancelAdapter(cancelled, result.state)
    return result
  }
  async #runAuth(id, stage, input, signal) {
    if (this.#jobs.has(id)) fail('AUTH_BUSY')
    const row = this.#session(id), { provider } = this.#registration(row.public, row.public.methodId)
    if (terminal.has(row.public.state)) fail('AUTH_SESSION_TERMINAL')
    if (this.#now() >= row.public.expiresAt) fail('AUTH_EXPIRED')
    const controller = new AbortController()
    const abort = () => controller.abort(new AuthError('AUTH_CANCELLED'))
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted) abort()
    const job = { controller, accountKey: row.public.accountRef ? accountKey(row.public.accountRef) : null }
    this.#jobs.set(id, job)
    try {
      if (controller.signal.aborted) throw controller.signal.reason
      const response = await waitFor(Promise.resolve().then(() => {
        if (controller.signal.aborted) throw controller.signal.reason
        return provider.adapter[stage]({
        packageId: row.public.packageId, providerId: row.public.providerId,
        transactionId: id, nonce: row.public.nonce, method: clone(row.method), callbackUri: row.public.callbackUri,
        accountRef: clone(row.public.accountRef), pkce: clone(row.pkce), input: clone(input), privateState: clone(row.privateState),
        signal: controller.signal, host: this.#host,
        })
      }), controller.signal)
      if (controller.signal.aborted) throw controller.signal.reason
      if (!response || typeof response !== 'object' || !['waiting', 'completed'].includes(response.state)) fail('AUTH_ADAPTER_INVALID')
      const privateState = response.state === 'waiting' ? privateJson(response.privateState ?? null) : null
      const presentation = response.state === 'waiting' ? privateJson(response.presentation ?? null) : null
      const credential = response.state === 'completed' ? validateCredential(response.credential) : null
      const result = await this.#transact(state => {
        if (controller.signal.aborted) throw controller.signal.reason
        const current = this.#session(id, state)
        if (terminal.has(current.public.state)) fail(current.public.state === 'expired' ? 'AUTH_EXPIRED' : 'AUTH_CANCELLED')
        if (this.#now() >= current.public.expiresAt) fail('AUTH_EXPIRED')
        this.#checkPolicy({ packageId: current.public.packageId, providerId: current.public.providerId }, 'authenticate')
        if (current.public.accountRef) {
          const account = this.#row(current.public.accountRef, state)
          this.#checkRevision(account, current.expectedRevision)
          this.#checkPolicy(current.public.accountRef, 'reauthenticate')
          if (response.state === 'completed' && ['api-key', 'manual', 'form'].includes(current.method.kind)) this.#checkPolicy(current.public.accountRef, 'import')
          if (!account.summary.enabled) fail('AUTH_ACCOUNT_UNAVAILABLE')
        }
        if (response.state === 'waiting') {
          current.public.state = 'waiting'; current.public.prompt = publicPrompt(current.method)
          current.privateState = privateState; current.presentation = presentation
        } else {
          let account
          if (current.public.accountRef) {
            account = this.#row(current.public.accountRef, state)
            account.summary.revision++
          } else {
            const accountRef = { packageId: current.public.packageId, providerId: current.public.providerId, accountId: randomUUID() }
            this.#checkPolicy(accountRef, 'create')
            if (['api-key', 'manual', 'form'].includes(current.method.kind)) this.#checkPolicy(accountRef, 'import')
            account = { summary: { accountRef, revision: 1, label: `Account ${fingerprint(accountRef)}`, enabled: true, order: state.accounts.filter(candidate => providerKey(candidate.summary.accountRef) === providerKey(accountRef)).length, state: 'ready', credential: { id: randomUUID(), revision: 1 }, maskedHint: null }, credential: null }
            state.accounts.push(account); current.public.accountRef = accountRef
          }
          account.credential = credential
          if (!account.summary.credential) account.summary.credential = { id: randomUUID(), revision: account.summary.revision }
          account.summary.credential.revision = account.summary.revision
          account.summary.maskedHint = credentialHint(credential)
          account.summary.label = this.#redactLabel(account.summary.label, credential)
          account.summary.state = credential.expiresAt !== undefined && this.#now() >= credential.expiresAt ? 'expired' : 'ready'
          current.public.state = 'completed'; current.public.prompt = publicPrompt(current.method, 'completed'); scrubSession(current)
        }
        return this.#publicSession(current)
      })
      if (result.state === 'completed' && row.public.accountRef) this.#invalidate(row.public.accountRef, id)
      this.#schedule(this.#session(id))
      return result
    } catch (original) {
      const error = safeError(controller.signal.aborted ? controller.signal.reason : original)
      const current = this.#state.sessions.find(entry => entry.public.transactionId === id)
      if (current && !terminal.has(current.public.state)) {
        try {
          await this.#transact(state => {
            const entry = this.#session(id, state)
            if (!terminal.has(entry.public.state)) {
              entry.public.state = this.#now() >= entry.public.expiresAt || error.code === 'AUTH_EXPIRED' ? 'expired' : error.code === 'AUTH_CANCELLED' ? 'cancelled' : 'failed'
              entry.public.error = contractError(error.code); scrubSession(entry)
            }
            return null
          })
        } catch { /* Preserve the original fixed error if private storage is still unavailable. */ }
      }
      const remaining = this.#state.sessions.find(entry => entry.public.transactionId === id)
      if (remaining) this.#schedule(remaining)
      throw error
    } finally { signal?.removeEventListener('abort', abort); if (this.#jobs.get(id) === job) this.#jobs.delete(id) }
  }

  /** PRIVATE HOST PORT: login URL, QR payload, device code stay out of session DTOs. */
  async withPresentation({ transactionId, nonce, callbackUri }, handler) {
    this.#assertOpen()
    if (typeof handler !== 'function') fail('AUTH_INVALID_INPUT')
    await this.#getSession(transactionId)
    const row = this.#session(transactionId)
    this.#checkPolicy({ packageId: row.public.packageId, providerId: row.public.providerId }, 'authenticate')
    this.#correlate(row, { transactionId, nonce, callbackUri })
    if (terminal.has(row.public.state)) fail('AUTH_SESSION_TERMINAL')
    try { return await handler(clone(row.presentation)) } catch (error) { throw safeError(error) }
  }

  close() {
    if (this.#closePromise) return this.#closePromise
    this.#closing = true
    for (const job of this.#jobs.values()) job.controller.abort(new AuthError('AUTH_CLOSED'))
    for (const flight of this.#flights.values()) flight.controller.abort(new AuthError('AUTH_CLOSED'))
    for (const leases of this.#leases.values()) for (const controller of leases) controller.abort(new AuthError('AUTH_CLOSED'))
    for (const timer of this.#timers.values()) this.#clock.clearTimeout(timer)
    this.#timers.clear()
    this.#closePromise = (async () => {
      await this.#tail
      await Promise.all(this.#state.sessions.filter(row => !terminal.has(row.public.state)).map(row => this.#cancelAdapter(clone(row), 'closed')))
      this.#closed = true
      await this.#vault.close()
    })()
    return this.#closePromise
  }
}

export async function openAuthAuthority(options) {
  if (!options || typeof options !== 'object') fail('AUTH_INVALID_INPUT')
  const vault = await openVault(options)
  const authority = new AuthAuthority(vault, options)
  try { await authority.restore(); return authority }
  catch (error) { await authority.close().catch(() => {}); throw safeError(error, 'AUTH_STORAGE_READ_FAILED') }
}
