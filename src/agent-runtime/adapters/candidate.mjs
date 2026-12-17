import { assertContract } from '../../../packages/plugin-sdk/src/index.mjs'
import { randomUUID, exact, json, checkId, canonical, limit, deadline, wait, abortCheck, fail, safe } from './common.mjs'

function bindingView(value) {
  exact(value, ['packageId', 'providerId', 'accountRef', 'agent', 'revision'])
  try { assertContract('AccountRef', value.accountRef) } catch { fail('CLIENT_BINDING_INVALID') }
  if (value.packageId !== value.accountRef.packageId || value.providerId !== value.accountRef.providerId || typeof value.revision !== 'string' || !value.revision || value.revision.length > 256) fail('CLIENT_BINDING_INVALID')
  if (value.agent !== undefined) { exact(value.agent, ['packageId', 'id']); if (value.agent.packageId !== value.packageId) fail('CLIENT_BINDING_INVALID'); checkId(value.agent.id) }
  return structuredClone(value)
}
export function createCandidateClientBridge(options) { return new CandidateClientBridge(options) }
class CandidateClientBridge {
  #dispatch; #binding; #current; #sessions = new Map(); #closed = false; #closing; #epoch = randomUUID(); #pending = new Set(); #timeout; #max; #opening = 0; #resuming = false
  constructor({ dispatch, binding, currentBinding, timeoutMs = 10000, maxSessions = 64 } = {}) {
    if (typeof dispatch !== 'function' || (currentBinding !== undefined && typeof currentBinding !== 'function')) fail('CLIENT_PORT_REQUIRED')
    this.#dispatch = dispatch; this.#binding = bindingView(binding); this.#current = currentBinding
    this.#timeout = limit(timeoutMs, 10000); this.#max = limit(maxSessions, 64, 128)
  }
  #assert() { if (this.#closed) fail('CLIENT_CLOSED') }
  #authorized() {
    this.#assert()
    if (this.#current) { let value; try { value = bindingView(this.#current()) } catch { fail('CLIENT_BINDING_REVOKED') }; if (canonical(value) !== canonical(this.#binding)) fail('CLIENT_BINDING_CHANGED') }
  }
  async #rpc(method, params, { signal, cleanup = false, timeoutMs = this.#timeout, opened } = {}) {
    if (!cleanup) this.#authorized()
    const scope = deadline(signal, timeoutMs), operation = { controller: scope.controller, promise: null }; this.#pending.add(operation)
    const request = { method, packageId: this.#binding.packageId, providerId: this.#binding.providerId, params: structuredClone(params) }
    operation.promise = Promise.resolve().then(() => { abortCheck(scope.signal); return this.#dispatch(request, { signal: scope.signal }) }).then(value => {
      if (method === 'agents.open' && value && typeof value.sessionId === 'string') {
        checkId(value.sessionId)
        if (this.#sessions.has(value.sessionId)) fail('CLIENT_SESSION_CONFLICT')
        this.#sessions.set(value.sessionId, { active: null, closing: false, cleanupRequired: false })
        if (opened) opened.sessionId = value.sessionId
        if (this.#closed || scope.signal.aborted) void this.closeSession({ sessionId: value.sessionId }).catch(() => {})
      }
      return value
    })
    try {
      const value = await wait(operation.promise, scope.signal); json(value)
      if (!cleanup) this.#authorized()
      return structuredClone(value)
    } catch (error) {
      if (scope.signal.aborted) throw safe(null, 'CLIENT_CANCELLED')
      if (error instanceof Error && ['CANDIDATE_SESSION_STALE', 'CANDIDATE_SESSION_SCOPE_DENIED', 'SESSION_NOT_OPEN'].includes(error.code)) fail('CLIENT_SESSION_STALE')
      throw safe(error, cleanup ? 'CLIENT_REMOTE_CLEANUP_REQUIRED' : 'CLIENT_REMOTE_FAILED')
    } finally { scope.close(); this.#pending.delete(operation) }
  }
  #session(value) { checkId(value); const session = this.#sessions.get(value); if (!session || session.closing) fail('CLIENT_SESSION_UNAVAILABLE'); return session }
  status() { return { closed: this.#closed, epoch: this.#epoch, sessions: [...this.#sessions].map(([sessionId, row]) => ({ sessionId, busy: !!row.active, cleanupRequired: !!row.cleanupRequired })), observability: { source: 'ofm-native-agent', actualToolLifecycle: 'AgentLoop host events; not synthesized by this RPC bridge', gatewayOnly: false } } }
  async openSession(input = {}, options = {}) {
    exact(input, ['input']); this.#authorized()
    if (this.#resuming) fail('CLIENT_SESSION_BUSY')
    if (this.#sessions.size + this.#opening >= this.#max) fail('CLIENT_SESSION_LIMIT')
    this.#opening++
    const params = { accountRef: this.#binding.accountRef, ...(this.#binding.agent ? { agent: this.#binding.agent } : {}), input: input.input ?? null }
    const opened = {}
    try { const result = await this.#rpc('agents.open', params, { ...options, opened }); exact(result, ['sessionId']); checkId(result.sessionId); return result }
    catch (error) {
      if (opened.sessionId && this.#sessions.has(opened.sessionId)) await this.closeSession({ sessionId: opened.sessionId }).catch(() => {})
      throw error
    } finally { this.#opening-- }
  }
  async turn(input, { signal } = {}) {
    exact(input, ['sessionId', 'message', 'parameters', 'headers', 'system', 'timeoutMs'])
    this.#authorized(); const session = this.#session(input.sessionId)
    if (session.active) fail('CLIENT_SESSION_BUSY')
    const controller = new AbortController(), abort = () => controller.abort(); signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) controller.abort()
    const timeoutMs = limit(input.timeoutMs, this.#timeout)
    const pending = this.#rpc('agents.turn', input, { signal: controller.signal, timeoutMs: Math.min(300000, timeoutMs + 2000) })
    session.active = { controller, pending }
    try {
      const result = await pending
      exact(result, ['sessionId', 'turnId', 'message', 'usage', 'rounds', 'toolCalls'])
      if (result.sessionId !== input.sessionId || !result.turnId) fail('CLIENT_LINEAGE_INVALID')
      checkId(result.turnId); return result
    } finally { session.active = null; signal?.removeEventListener('abort', abort) }
  }
  async transcript(input, options) { exact(input, ['sessionId']); this.#authorized(); const session = this.#session(input.sessionId); if (session.active) fail('CLIENT_SESSION_BUSY'); const result = await this.#rpc('agents.transcript', input, options); if (!Array.isArray(result)) fail('CLIENT_LINEAGE_INVALID'); return result }
  async cancel(input, options = {}) {
    exact(input, ['sessionId']); this.#assert(); const session = this.#session(input.sessionId), active = session.active
    active?.controller.abort()
    try {
      const result = await this.#rpc('agents.cancel', input, { ...options, cleanup: true }); exact(result, ['cancelled'])
      if (typeof result.cancelled !== 'boolean') fail('CLIENT_LINEAGE_INVALID')
      await active?.pending.catch(() => {})
      return !!active || result.cancelled
    } catch { fail('CLIENT_REMOTE_CANCEL_REQUIRED') }
  }
  async closeSession(input, options = {}) {
    exact(input, ['sessionId']); const session = this.#sessions.get(input.sessionId); checkId(input.sessionId)
    if (!session) fail('CLIENT_SESSION_UNAVAILABLE')
    if (session.closePromise) return session.closePromise
    session.closing = true; session.active?.controller.abort()
    session.closePromise = (async () => {
      await session.active?.pending.catch(() => {})
      try { const result = await this.#rpc('agents.close', input, { ...options, cleanup: true }); exact(result, ['closed']); if (result.closed !== true) fail('CLIENT_REMOTE_CLEANUP_REQUIRED'); this.#sessions.delete(input.sessionId); return result }
      catch { session.cleanupRequired = true; session.closing = false; session.closePromise = null; fail('CLIENT_REMOTE_CLEANUP_REQUIRED') }
    })()
    return session.closePromise
  }
  checkpoint() {
    this.#authorized()
    if ([...this.#sessions.values()].some(row => row.active || row.closing || row.cleanupRequired) || this.#pending.size) fail('CLIENT_SESSION_BUSY')
    return { format: 'ofm-client-checkpoint/1', binding: structuredClone(this.#binding), sessions: [...this.#sessions.keys()] }
  }
  async resume(snapshot, options) {
    this.#authorized(); exact(snapshot, ['format', 'binding', 'sessions'])
    if (this.#resuming || this.#opening) fail('CLIENT_SESSION_BUSY')
    if (this.#sessions.size || snapshot.format !== 'ofm-client-checkpoint/1' || canonical(bindingView(snapshot.binding)) !== canonical(this.#binding) || !Array.isArray(snapshot.sessions) || snapshot.sessions.length > this.#max || new Set(snapshot.sessions).size !== snapshot.sessions.length) fail('CLIENT_CHECKPOINT_INVALID')
    this.#resuming = true
    try {
      for (const sessionId of snapshot.sessions) { checkId(sessionId); const result = await this.#rpc('agents.transcript', { sessionId }, options); if (!Array.isArray(result)) fail('CLIENT_LINEAGE_INVALID') }
      this.#authorized()
      for (const sessionId of snapshot.sessions) this.#sessions.set(sessionId, { active: null, closing: false, cleanupRequired: false })
      return { sessions: this.#sessions.size }
    } finally { this.#resuming = false }
  }
  detach() { this.#authorized(); const snapshot = this.checkpoint(); this.#closed = true; this.#sessions.clear(); return snapshot }
  close() {
    if (this.#closing) return this.#closing
    this.#closed = true
    for (const row of this.#pending) row.controller.abort()
    this.#closing = (async () => {
      const results = await Promise.allSettled([...this.#sessions.keys()].map(sessionId => this.closeSession({ sessionId })))
      if (results.some(row => row.status === 'rejected')) { this.#closing = null; fail('CLIENT_REMOTE_CLEANUP_REQUIRED') }
      return { closed: true }
    })()
    return this.#closing
  }
}
