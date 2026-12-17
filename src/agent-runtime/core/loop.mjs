import { randomUUID } from 'node:crypto'
import { assertContract } from '../../../packages/plugin-sdk/src/index.mjs'
import { bounded, checkSchema, currentContribution, exactObject, fault, jsonResult, localId, permit, requireThat, scopeView, timeLimit, validateJson } from './guards.mjs'

const clone = value => structuredClone(value)
function assistantResponse(value) {
  validateJson(value); exactObject(value, ['message', 'toolCalls', 'usage'], 'INVALID_MODEL_RESPONSE')
  exactObject(value.message, ['role', 'content'], 'INVALID_MODEL_MESSAGE')
  requireThat(value.message.role === 'assistant' && Object.hasOwn(value.message, 'content'), 'INVALID_MODEL_MESSAGE')
  requireThat(Array.isArray(value.toolCalls), 'INVALID_MODEL_TOOLS')
  return value
}
/** In-process Agent loop. A trusted model adapter owns protocol/auth/transport. */
export class AgentLoop {
  #sessions = new Map()
  constructor({ tools, events, model, runtime = tools?.runtime, timeoutMs = 10000, maxRounds = 8, maxToolCalls = 32, maxSessions = 128 } = {}) {
    requireThat(tools?.call && events?.emit && typeof model === 'function', 'INVALID_AGENT_HOST')
    timeLimit(timeoutMs)
    requireThat([maxRounds, maxToolCalls, maxSessions].every(value => Number.isSafeInteger(value) && value > 0 && value <= 1024), 'INVALID_AGENT_BUDGET')
    Object.assign(this, { tools, events, model, runtime, timeoutMs, maxRounds, maxToolCalls, maxSessions })
  }
  #agent(session) {
    if (!session.agent) return null
    const { installed, row } = currentContribution(this.runtime, session.agent.packageId, 'agents', session.agent.id)
    requireThat(installed.generation === session.agent.generation && installed.runtimeContentSha256 === session.agent.runtimeContentSha256, 'AGENT_CHANGED')
    permit(session.scope, row.packageId, row.descriptor.permissions)
    return row
  }
  async #emit(session, type, payload, { signal, turnId, toolId, timeoutMs = this.timeoutMs } = {}) {
    const agent = this.#agent(session)
    const result = await this.events.emit({ type, sessionId: session.id, turnId, toolId, accountRef: session.scope.accountRef, payload }, { scope: session.scope, signal, timeoutMs, ...(agent ? { hookNames: agent.descriptor.hooks.map(id => `${agent.packageId}/${id}`) } : {}) })
    if (agent?.descriptor.sessionEvents) {
      const returned = await bounded(activeSignal => this.runtime.invoke({ packageId: agent.packageId, kind: 'agents', id: agent.id, method: 'onEvent', input: result.event, accountRef: session.scope.accountRef, signal: activeSignal, timeoutMs }), { signal, timeoutMs })
      await jsonResult(returned)
    }
    if (result.cancelled) throw fault('HOOK_CANCELLED')
    return result.event.payload
  }
  async openSession({ scope, agent, input = null, signal, timeoutMs = this.timeoutMs } = {}) {
    const checked = scopeView(scope); validateJson(input)
    timeLimit(timeoutMs)
    if (signal?.aborted) throw fault('CANCELLED')
    requireThat(this.#sessions.size < this.maxSessions, 'AGENT_SESSION_LIMIT')
    let binding
    if (agent !== undefined) {
      exactObject(agent, ['packageId', 'id'])
      const { installed, row } = currentContribution(this.runtime, agent.packageId, 'agents', agent.id)
      assertContract('AgentDescriptor', row.descriptor); permit(checked, agent.packageId, row.descriptor.permissions)
      if (row.descriptor.inputSchema !== undefined) checkSchema(row.descriptor.inputSchema, input, 'INVALID_AGENT_INPUT')
      binding = { ...agent, generation: installed.generation, runtimeContentSha256: installed.runtimeContentSha256 }
    }
    const session = { id: randomUUID(), scope: checked, ...(binding ? { agent: binding } : {}), messages: [], turnNumber: 0, busy: false, state: 'open', toolIds: new Set() }
    this.#sessions.set(session.id, session)
    try {
      await this.#emit(session, 'session-start', { input }, { signal, timeoutMs })
      if (signal?.aborted) throw fault('CANCELLED')
      return { sessionId: session.id }
    }
    catch (error) { this.#sessions.delete(session.id); throw error }
  }
  async turn({ sessionId, message, parameters = {}, headers = {}, system = null, signal, timeoutMs = this.timeoutMs } = {}) {
    const session = this.#sessions.get(sessionId)
    requireThat(session?.state === 'open', 'SESSION_NOT_OPEN'); requireThat(!session.busy, 'SESSION_BUSY')
    validateJson(message); validateJson(parameters); validateJson(headers); validateJson(system)
    exactObject(message, ['role', 'content']); requireThat(message.role === 'user' && Object.hasOwn(message, 'content'), 'INVALID_USER_MESSAGE')
    requireThat(headers && typeof headers === 'object' && !Array.isArray(headers) && !Object.keys(headers).some(key => ['authorization', 'cookie', 'proxy-authorization', 'x-api-key'].includes(key.toLowerCase())), 'CREDENTIAL_HEADERS_DENIED')
    this.#agent(session); timeLimit(timeoutMs)
    if (signal?.aborted) throw fault('CANCELLED')
    session.busy = true
    const controller = new AbortController()
    let expired = false
    const abort = () => controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    const deadline = setTimeout(() => { expired = true; controller.abort() }, timeoutMs)
    const turnId = randomUUID(); session.turnNumber++
    const checkpoint = clone(session.messages)
    let state = 'failed', rounds = 0, calls = 0
    try {
      const execute = async turnSignal => {
        await this.#emit(session, 'turn-start', { turnNumber: session.turnNumber }, { signal: turnSignal, turnId })
        session.messages.push(clone(message))
        let messages = await this.#emit(session, 'messages', clone(session.messages), { signal: turnSignal, turnId })
        requireThat(Array.isArray(messages), 'INVALID_MESSAGES_HOOK')
        parameters = await this.#emit(session, 'parameters', parameters, { signal: turnSignal, turnId })
        headers = await this.#emit(session, 'headers', headers, { signal: turnSignal, turnId })
        system = await this.#emit(session, 'system', system, { signal: turnSignal, turnId })
        requireThat(headers && typeof headers === 'object' && !Array.isArray(headers) && !Object.keys(headers).some(key => ['authorization', 'cookie', 'proxy-authorization', 'x-api-key'].includes(key.toLowerCase())), 'CREDENTIAL_HEADERS_DENIED')
        while (rounds++ < this.maxRounds) {
          const agent = this.#agent(session)
          const tools = this.tools.list(session.scope).filter(row => !agent || row.packageId === agent.packageId && agent.descriptor.tools.includes(row.id))
          const response = await bounded(activeSignal => this.model({ messages: clone(messages), parameters: clone(parameters), headers: clone(headers), system: clone(system), tools: clone(tools), context: { sessionId, turnId, round: rounds }, signal: activeSignal }), { signal: turnSignal, timeoutMs })
          assistantResponse(response); requireThat(response.toolCalls.length <= this.maxToolCalls, 'INVALID_MODEL_TOOLS')
          const ids = new Set()
          // Validate the entire batch before any side effect or assistant append.
          for (const call of response.toolCalls) {
            exactObject(call, ['id', 'name', 'input'], 'INVALID_TOOL_CALL')
            requireThat(localId(call.id) && !ids.has(call.id) && !session.toolIds.has(call.id), 'DUPLICATE_TOOL_ID')
            ids.add(call.id); requireThat(tools.some(tool => tool.name === call.name), 'UNKNOWN_TOOL')
            validateJson(call.input)
          }
          requireThat(calls + response.toolCalls.length <= this.maxToolCalls, 'TOOL_BUDGET_EXCEEDED')
          const assistant = { ...clone(response.message), ...(response.toolCalls.length ? { toolCalls: clone(response.toolCalls) } : {}) }
          messages.push(assistant)
          if (!response.toolCalls.length) {
            const final = assistantResponse(await this.#emit(session, 'response', response, { signal: turnSignal, turnId }))
            requireThat(final.toolCalls.length === 0, 'RESPONSE_HOOK_TOOL_CALL_DENIED')
            messages[messages.length - 1] = clone(final.message)
            if (turnSignal.aborted) throw fault('CANCELLED')
            validateJson(messages); session.messages = clone(messages); state = 'succeeded'
            return { sessionId, turnId, message: clone(final.message), ...(final.usage === undefined ? {} : { usage: clone(final.usage) }), rounds, toolCalls: calls }
          }
          for (const call of response.toolCalls) {
            if (turnSignal.aborted) throw fault('CANCELLED')
            session.toolIds.add(call.id); calls++
            const context = { sessionId, turnId, toolId: call.id }
            const before = await this.#emit(session, 'tool-before', { name: call.name, input: call.input }, { signal: turnSignal, turnId, toolId: call.id })
            exactObject(before, ['name', 'input'], 'INVALID_TOOL_HOOK'); requireThat(before.name === call.name, 'TOOL_HOOK_SCOPE_CHANGE')
            const result = await this.tools.call({ name: call.name, input: before.input, scope: session.scope, context, signal: turnSignal, timeoutMs })
            // Tool-after is a notification. It cannot rewrite the structured result.
            await this.#emit(session, 'tool-after', { name: call.name, result }, { ...(turnSignal.aborted ? { timeoutMs: Math.min(timeoutMs, 1000) } : { signal: turnSignal }), turnId, toolId: call.id })
            if (turnSignal.aborted) throw fault('CANCELLED')
            messages.push({ role: 'tool', toolCallId: call.id, name: call.name, result })
            validateJson(messages)
          }
        }
        throw fault('MODEL_ROUND_BUDGET_EXCEEDED')
      }
      return await execute(controller.signal)
    } catch (error) { state = !expired && (signal?.aborted || error.code === 'CANCELLED' || error.code === 'HOOK_CANCELLED') ? 'cancelled' : 'failed'; session.messages = checkpoint; throw expired ? fault('TIMEOUT') : error }
    finally {
      clearTimeout(deadline); signal?.removeEventListener('abort', abort)
      try { await this.#emit(session, 'turn-end', { state, rounds, toolCalls: calls }, { turnId, timeoutMs: Math.min(timeoutMs, 1000) }) } catch { /* primary outcome retained; journal records terminal delivery failure */ }
      session.busy = false
    }
  }
  async closeSession(sessionId, { notify = true } = {}) {
    requireThat(typeof notify === 'boolean', 'INVALID_SESSION_CLOSE')
    const session = this.#sessions.get(sessionId); requireThat(session?.state === 'open', 'SESSION_NOT_OPEN'); requireThat(!session.busy, 'SESSION_BUSY')
    session.busy = true; session.state = 'closing'
    // The trusted host can discard a revoked session without reactivating its
    // old package merely to deliver a terminal notification.
    try { if (notify) await this.#emit(session, 'session-end', { turns: session.turnNumber }) }
    finally { this.#sessions.delete(sessionId) }
  }
  transcript(sessionId) { const session = this.#sessions.get(sessionId); requireThat(session, 'SESSION_NOT_OPEN'); return clone(session.messages) }
  snapshot() {
    requireThat([...this.#sessions.values()].every(session => !session.busy), 'SESSION_BUSY')
    return { format: 'ofm-agent-session/1', sessions: [...this.#sessions.values()].map(session => ({ ...clone(session), toolIds: [...session.toolIds] })) }
  }
  restore(snapshot) {
    requireThat(this.#sessions.size === 0, 'SESSION_RESTORE_REQUIRES_EMPTY_HOST'); validateJson(snapshot)
    exactObject(snapshot, ['format', 'sessions']); requireThat(snapshot.format === 'ofm-agent-session/1' && Array.isArray(snapshot.sessions) && snapshot.sessions.length <= this.maxSessions, 'INVALID_SESSION_SNAPSHOT')
    const staged = new Map()
    for (const saved of snapshot.sessions) {
      exactObject(saved, ['id', 'scope', 'agent', 'messages', 'turnNumber', 'busy', 'state', 'toolIds'], 'INVALID_SESSION_SNAPSHOT')
      requireThat(localId(saved.id) && !staged.has(saved.id) && saved.state === 'open' && saved.busy === false && Array.isArray(saved.messages) && Number.isSafeInteger(saved.turnNumber) && saved.turnNumber >= 0 && Array.isArray(saved.toolIds) && saved.toolIds.every(localId) && new Set(saved.toolIds).size === saved.toolIds.length, 'INVALID_SESSION_SNAPSHOT')
      scopeView(saved.scope); const session = { ...clone(saved), toolIds: new Set(saved.toolIds) }
      if (session.agent) {
        exactObject(session.agent, ['packageId', 'id', 'generation', 'runtimeContentSha256'], 'INVALID_SESSION_SNAPSHOT')
        const { installed } = currentContribution(this.runtime, session.agent.packageId, 'agents', session.agent.id)
        requireThat(installed.runtimeContentSha256 === session.agent.runtimeContentSha256, 'AGENT_CHANGED')
        session.agent.generation = installed.generation
      }
      this.#agent(session); staged.set(saved.id, session)
    }
    this.#sessions = staged
    return { sessions: staged.size }
  }
}
