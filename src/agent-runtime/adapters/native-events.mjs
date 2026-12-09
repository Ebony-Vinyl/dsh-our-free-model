import { randomUUID, exact, json, scopeView, checkId, limit, deadline, wait, fail, safe, abortCheck } from './common.mjs'

export const GATEWAY_OBSERVABILITY = Object.freeze({ source: 'gateway-protocol', sessionLifecycle: false, nativeToolLifecycle: false, observable: Object.freeze(['request', 'response', 'model-tool-call-fragments', 'usage', 'transport-cancel']), limitation: 'A model request or tool-call fragment does not prove a native client tool executed.' })
export function gatewayObservability() { return structuredClone(GATEWAY_OBSERVABILITY) }
/** Only the trusted native executor receives this capability. No JSON emit RPC exists. */
export function createNativeClientEvents(options) { return new NativeClientEvents(options) }
class NativeClientEvents {
  #events; #tools; #scope; #authorize; #sessions = new Map(); #closed = false; #closing; #timeout; #max
  constructor({ events, tools, scope, authorize, timeoutMs = 10000, maxSessions = 64 } = {}) {
    if (typeof events?.emit !== 'function' || typeof tools?.call !== 'function' || typeof tools?.list !== 'function' || typeof authorize !== 'function') fail('CLIENT_PORT_REQUIRED')
    this.#events = events; this.#tools = tools; this.#scope = scopeView(scope); this.#authorize = authorize
    this.#timeout = limit(timeoutMs, 10000); this.#max = limit(maxSessions, 64, 128)
  }
  #allowed() {
    if (this.#closed) fail('CLIENT_CLOSED')
    let result
    try { result = this.#authorize(structuredClone(this.#scope)) } catch { fail('CLIENT_BINDING_REVOKED') }
    if (result && typeof result.then === 'function') Promise.resolve(result).catch(() => {})
    if (result !== true) fail('CLIENT_BINDING_REVOKED')
  }
  async #emit(session, type, payload, { signal, turnId, toolId, cleanup = false } = {}) {
    if (!cleanup) this.#allowed()
    json(payload)
    const bound = deadline(signal, cleanup ? Math.min(this.#timeout, 1000) : this.#timeout)
    try {
      const input = { type, sessionId: session.id, payload, ...(turnId ? { turnId } : {}), ...(toolId ? { toolId } : {}), ...(this.#scope.accountRef ? { accountRef: this.#scope.accountRef } : {}) }
      const result = await wait(this.#events.emit(input, { scope: structuredClone(this.#scope), signal: bound.signal, timeoutMs: cleanup ? Math.min(this.#timeout, 1000) : this.#timeout }), bound.signal)
      json(result)
      if (!cleanup) this.#allowed()
      if (result.cancelled) fail('CLIENT_HOOK_CANCELLED')
      return result.event.payload
    } catch (error) { throw safe(error, 'CLIENT_EVENT_FAILED') }
    finally { bound.close() }
  }
  status() { return { closed: this.#closed, sessions: this.#sessions.size, observability: { source: 'host-native-executor', sessionLifecycle: true, nativeToolLifecycle: true } } }
  async openSession(input = {}) {
    exact(input, ['input']); this.#allowed()
    if (this.#sessions.size >= this.#max) fail('CLIENT_SESSION_LIMIT')
    const session = { id: randomUUID(), active: null, startController: new AbortController() }; this.#sessions.set(session.id, session)
    session.opening = Promise.resolve().then(() => this.#emit(session, 'session-start', { input: input.input ?? null }, { signal: session.startController.signal }))
    try { await session.opening; return { sessionId: session.id } }
    catch (error) { this.#sessions.delete(session.id); throw error }
  }
  async runTurn(input, execute, { signal, timeoutMs } = {}) {
    exact(input, ['sessionId']); this.#allowed(); checkId(input.sessionId)
    if (typeof execute !== 'function') fail('CLIENT_EXECUTOR_REQUIRED')
    const session = this.#sessions.get(input.sessionId)
    if (!session || session.closing) fail('CLIENT_SESSION_UNAVAILABLE')
    if (session.active) fail('CLIENT_SESSION_BUSY')
    const bound = deadline(signal, limit(timeoutMs, this.#timeout)), turnId = randomUUID()
    let state = 'failed'; const calls = new Set(), activeTools = new Set(); let runningTool = false
    const performTool = async request => {
      exact(request, ['name', 'input']); this.#allowed(); abortCheck(bound.signal)
      if (runningTool) fail('CLIENT_TOOL_CONFLICT')
      if (calls.size >= 256) fail('CLIENT_TOOL_LIMIT')
      if (typeof request.name !== 'string' || !this.#tools.list(this.#scope).some(row => row.name === request.name)) fail('CLIENT_TOOL_UNAVAILABLE')
      json(request.input)
      const toolId = randomUUID(); calls.add(toolId); runningTool = true
      const context = { sessionId: session.id, turnId, toolId }
      try {
        const before = await this.#emit(session, 'tool-before', { name: request.name, input: request.input }, { ...context, signal: bound.signal })
        exact(before, ['name', 'input']); if (before.name !== request.name) fail('CLIENT_TOOL_SCOPE_CHANGE')
        this.#allowed(); abortCheck(bound.signal)
        let result
        try { result = await this.#tools.call({ name: request.name, input: before.input, scope: structuredClone(this.#scope), context, signal: bound.signal, timeoutMs: this.#timeout }); json(result) }
        catch { result = { isError: true, error: { code: 'TOOL_EXECUTION_FAILED', message: 'Tool execution failed' } } }
        await this.#emit(session, 'tool-after', { name: request.name, result }, { ...context, ...(bound.signal.aborted ? { cleanup: true } : { signal: bound.signal }) })
        this.#allowed(); abortCheck(bound.signal)
        return result
      } finally { runningTool = false }
    }
    const tool = request => {
      const pendingTool = performTool(request); activeTools.add(pendingTool)
      pendingTool.finally(() => activeTools.delete(pendingTool)).catch(() => {})
      return pendingTool
    }
    let pending
    const operation = (async () => {
      try {
        await this.#emit(session, 'turn-start', {}, { turnId, signal: bound.signal })
        const result = await wait(Promise.resolve().then(() => execute(Object.freeze({ tool, signal: bound.signal, sessionId: session.id, turnId }))), bound.signal)
        if (runningTool) fail('CLIENT_UNAWAITED_TOOL')
        json(result); this.#allowed(); abortCheck(bound.signal); state = 'succeeded'
        return { sessionId: session.id, turnId, result }
      } catch (error) { state = bound.signal.aborted || error.code === 'CLIENT_HOOK_CANCELLED' ? 'cancelled' : 'failed'; throw bound.signal.aborted ? safe(null, 'CLIENT_CANCELLED') : safe(error) }
      finally {
        bound.controller.abort()
        try { await wait(Promise.allSettled([...activeTools]), AbortSignal.timeout(Math.min(this.#timeout, 2000))) } catch {}
        try { await this.#emit(session, 'turn-end', { state, toolCalls: calls.size }, { turnId, cleanup: true }) } catch {}
        bound.close(); if (session.active?.pending === pending) session.active = null
      }
    })()
    pending = operation; session.active = { controller: bound.controller, pending }
    return pending
  }
  cancel(input) { exact(input, ['sessionId']); const session = this.#sessions.get(input.sessionId); if (!session) fail('CLIENT_SESSION_UNAVAILABLE'); if (!session.active) return false; session.active.controller.abort(); return true }
  async closeSession(input) {
    exact(input, ['sessionId']); checkId(input.sessionId)
    const session = this.#sessions.get(input.sessionId); if (!session) fail('CLIENT_SESSION_UNAVAILABLE')
    if (session.closing) return session.closing
    session.startController.abort(); session.active?.controller.abort()
    session.closing = (async () => {
      await session.opening?.catch(() => {})
      await session.active?.pending.catch(() => {})
      let delivered = true
      try { await this.#emit(session, 'session-end', {}, { cleanup: true }) } catch { delivered = false }
      finally { this.#sessions.delete(session.id) }
      return { closed: true, terminalDelivered: delivered }
    })()
    return session.closing
  }
  close() {
    if (this.#closing) return this.#closing
    this.#closed = true
    this.#closing = Promise.allSettled([...this.#sessions.keys()].map(sessionId => this.closeSession({ sessionId }))).then(results => ({ closed: true, terminalDelivered: results.every(row => row.status === 'fulfilled' && row.value.terminalDelivered) }))
    return this.#closing
  }
}
