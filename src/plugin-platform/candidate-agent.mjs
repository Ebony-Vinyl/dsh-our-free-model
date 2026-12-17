// Internal F25 bridge. The authenticated host, rather than RPC JSON or a model,
// constructs scopes and lineage. Public SDK/model-input freeze remains F00 work.
import { randomUUID } from 'node:crypto'
import { assertContract } from '../../packages/plugin-sdk/src/index.mjs'
import { NativeTools } from './tools.mjs'
import { HookHost } from './hooks.mjs'
import { HostEvents } from './events.mjs'
import { PageHost } from './pages.mjs'
import { AgentLoop } from '../agent-runtime/core/loop.mjs'
import { exactObject, fault, requireThat, scopeView, validateJson } from '../agent-runtime/core/guards.mjs'

async function modelResponse(stream) {
  let content = '', usage, finished = false, byteLength = 0
  const calls = new Map()
  try {
    for await (const event of stream) {
      assertContract('ExecuteEvent', event)
      byteLength += Buffer.byteLength(JSON.stringify(event))
      requireThat(byteLength <= 1024 * 1024, 'JSON_LIMIT')
      if (event.type === 'text') content += event.payload.text
      if (event.type === 'usage') usage = event.usage
      if (event.type === 'tool-call') {
        const value = event.payload, key = value.index
        requireThat(typeof key === 'string' || Number.isSafeInteger(key), 'INVALID_MODEL_TOOLS')
        const call = calls.get(key) ?? { id: '', name: '', fragments: '', input: undefined }
        if (value.toolId !== undefined) { requireThat(!call.id || call.id === value.toolId, 'INVALID_MODEL_TOOLS'); call.id = value.toolId }
        if (value.name !== undefined) { requireThat(!call.name || call.name === value.name, 'INVALID_MODEL_TOOLS'); call.name = value.name }
        if (value.nameFragment !== undefined) call.name += value.nameFragment
        if (value.fragment !== undefined) { requireThat(call.input === undefined, 'INVALID_MODEL_TOOLS'); call.fragments += value.fragment }
        if (value.arguments !== undefined) { requireThat(call.input === undefined && !call.fragments, 'INVALID_MODEL_TOOLS'); call.input = value.arguments }
        calls.set(key, call); requireThat(calls.size <= 32, 'INVALID_MODEL_TOOLS')
      }
      if (event.type === 'error' || event.type === 'cancelled') throw fault('CANDIDATE_MODEL_FAILED')
      if (event.type === 'finish') {
        requireThat(!['length', 'max_tokens', 'incomplete', 'content_filter'].includes(event.reason), 'CANDIDATE_MODEL_INCOMPLETE')
        finished = true
      }
    }
    requireThat(finished, 'CANDIDATE_MODEL_INCOMPLETE')
    const toolCalls = [...calls.values()].map(call => {
      let input = call.input
      if (input === undefined) { try { input = JSON.parse(call.fragments) } catch { throw fault('INVALID_MODEL_TOOLS') } }
      validateJson(input)
      return { id: call.id, name: call.name, input }
    })
    return { message: { role: 'assistant', content }, toolCalls, ...(usage ? { usage } : {}) }
  } finally { await stream.return?.() }
}

export function createCandidateAgentServices({ runtime, permissionGrants = {}, checkPackage, checkAccount, execute }) {
  exactObject(permissionGrants, Object.keys(permissionGrants), 'INVALID_SCOPE')
  const grants = new Map(Object.entries(permissionGrants).map(([packageId, permissions]) => [packageId, scopeView({ packageIds: [packageId], permissions }).permissions]))
  const tools = new NativeTools({ runtime }), hooks = new HookHost({ runtime }), events = new HostEvents({ hooks }), pages = new PageHost({ runtime })
  const sessions = new Map(), opening = new Set()
  let closed = false, closing
  function scopeFor(packageId, providerId, accountRef) {
    const installed = checkPackage(packageId)
    if (accountRef) {
      assertContract('AccountRef', accountRef)
      requireThat(accountRef.packageId === packageId && (!providerId || accountRef.providerId === providerId), 'CANDIDATE_ACCOUNT_SCOPE_DENIED')
      checkAccount(accountRef)
    }
    return { installed, scope: scopeView({ packageIds: [packageId], permissions: grants.get(packageId) ?? [], ...(accountRef ? { accountRef } : {}) }) }
  }
  function sessionFor(params, packageId, providerId) {
    const entry = sessions.get(params.sessionId)
    requireThat(entry && entry.packageId === packageId && entry.providerId === providerId, 'CANDIDATE_SESSION_SCOPE_DENIED')
    requireThat(!entry.closing, 'SESSION_CLOSING')
    const { installed, scope } = scopeFor(packageId, providerId, entry.accountRef)
    requireThat(installed.runtimeContentSha256 === entry.digest && installed.generation === entry.generation && JSON.stringify(scope) === JSON.stringify(entry.scope), 'CANDIDATE_SESSION_STALE')
    return entry
  }
  async function dispatch({ method, packageId, providerId, params }, { signal } = {}) {
    requireThat(!closed, 'CANDIDATE_CLOSED')
    if (method === 'agents.close' || method === 'agents.cancel') {
      exactObject(params, ['sessionId'])
      const entry = sessions.get(params.sessionId)
      requireThat(entry && entry.packageId === packageId && entry.providerId === providerId, 'CANDIDATE_SESSION_SCOPE_DENIED')
      if (method === 'agents.cancel') {
        const active = entry.active
        active?.controller.abort()
        await active?.pending.catch(() => {})
        return { cancelled: !!active }
      }
      if (entry.closing) return entry.closing
      // Terminal cleanup is bound to the original session identity. Revocation
      // must deny new business work while still allowing the owner to release
      // that session's memory and any executing request.
      entry.closing = Promise.resolve().then(async () => {
        entry.active?.controller.abort()
        await entry.active?.pending.catch(() => {})
        let notify = true
        try {
          const { installed, scope } = scopeFor(packageId, providerId, entry.accountRef)
          notify = installed.runtimeContentSha256 === entry.digest && installed.generation === entry.generation && JSON.stringify(scope) === JSON.stringify(entry.scope)
        } catch { notify = false }
        try { await entry.loop.closeSession(params.sessionId, { notify }); return { closed: true } }
        finally { sessions.delete(params.sessionId) }
      })
      return entry.closing
    }
    if (method === 'tools.list' || method === 'pages.list') {
      exactObject(params, ['accountRef'])
      const { scope } = scopeFor(packageId, providerId, params.accountRef)
      return method === 'tools.list' ? tools.list(scope) : pages.list(scope)
    }
    if (method === 'tools.call') {
      exactObject(params, ['name', 'input', 'accountRef', 'timeoutMs'])
      const { scope } = scopeFor(packageId, providerId, params.accountRef)
      return tools.call({ name: params.name, input: params.input, scope, signal, timeoutMs: params.timeoutMs,
        context: { sessionId: randomUUID(), turnId: randomUUID(), toolId: randomUUID() } })
    }
    if (method === 'pages.open') {
      exactObject(params, ['id', 'kind', 'accountRef'])
      const { scope } = scopeFor(packageId, providerId, params.accountRef)
      return pages.open({ packageId, id: params.id, kind: params.kind ?? 'pages', scope })
    }
    if (method === 'pages.rpc') {
      exactObject(params, ['viewId', 'token', 'method', 'input', 'accountRef'])
      const { scope } = scopeFor(packageId, providerId, params.accountRef)
      return pages.rpc({ ...params, scope, signal, hostContext: { owner: true } })
    }
    if (method === 'pages.resource') {
      exactObject(params, ['viewId', 'token', 'resourcePath', 'accountRef'])
      const { scope } = scopeFor(packageId, providerId, params.accountRef)
      const resource = pages.readResource({ ...params, scope })
      return { contentBase64: resource.bytes.toString('base64'), mimeType: resource.mimeType, headers: resource.headers }
    }
    if (method === 'pages.close') {
      exactObject(params, ['viewId', 'token', 'accountRef'])
      const { scope } = scopeFor(packageId, providerId, params.accountRef)
      return pages.closeView({ ...params, scope })
    }
    if (method === 'agents.open') {
      exactObject(params, ['accountRef', 'agent', 'input'])
      const { scope, installed } = scopeFor(packageId, providerId, params.accountRef)
      requireThat(scope.accountRef && providerId === scope.accountRef.providerId, 'ACCOUNT_REQUIRED')
      requireThat(sessions.size + opening.size < 128, 'AGENT_SESSION_LIMIT')
      const ref = structuredClone(scope.accountRef)
      const loop = new AgentLoop({ tools, events, runtime, maxSessions: 1, model: async ({ signal: modelSignal, ...input }) => {
        scopeFor(packageId, providerId, ref)
        return modelResponse(await execute({ requestId: randomUUID(), accountRef: ref, kind: 'chat', input }, { signal: modelSignal }))
      } })
      const controller = new AbortController(), abort = () => controller.abort()
      signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) controller.abort()
      const entry = { controller, pending: null }
      opening.add(entry)
      entry.pending = Promise.resolve().then(async () => {
        const opened = await loop.openSession({ scope, agent: params.agent, input: params.input, signal: controller.signal })
        if (closed || controller.signal.aborted) { await loop.closeSession(opened.sessionId, { notify: false }); throw fault('CANCELLED') }
        sessions.set(opened.sessionId, { loop, packageId, providerId, accountRef: ref, scope, digest: installed.runtimeContentSha256, generation: installed.generation, active: null })
        return opened
      })
      try { return await entry.pending }
      finally { opening.delete(entry); signal?.removeEventListener('abort', abort) }
    }
    if (method === 'agents.turn') {
      exactObject(params, ['sessionId', 'message', 'parameters', 'headers', 'system', 'timeoutMs'])
      const entry = sessionFor(params, packageId, providerId)
      requireThat(!entry.active, 'SESSION_BUSY')
      const controller = new AbortController(), abort = () => controller.abort()
      signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) controller.abort()
      const pending = entry.loop.turn({ ...params, signal: controller.signal })
      entry.active = { controller, pending }
      try { return await pending }
      finally { entry.active = null; signal?.removeEventListener('abort', abort) }
    }
    if (method === 'agents.transcript') {
      exactObject(params, ['sessionId'])
      const entry = sessionFor(params, packageId, providerId)
      return entry.loop.transcript(params.sessionId)
    }
    throw fault('CANDIDATE_METHOD_NOT_READY')
  }
  return { dispatch, tools, hooks, pages, events, status: () => ({ sessions: sessions.size, opening: opening.size, events: events.records().length }), close() {
    if (closing) return closing
    closed = true
    for (const entry of opening) entry.controller.abort()
    for (const entry of sessions.values()) entry.active?.controller.abort()
    closing = (async () => {
      await Promise.allSettled([...opening].map(entry => entry.pending))
      await Promise.allSettled([...sessions.values()].map(entry => entry.active?.pending))
      await Promise.allSettled([...sessions.entries()].map(([sessionId, entry]) => entry.loop.closeSession(sessionId, { notify: false })))
      sessions.clear(); pages.close()
    })()
    return closing
  } }
}
