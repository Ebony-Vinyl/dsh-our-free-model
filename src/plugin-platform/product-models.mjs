import { healthForStats } from '../health-stats.js'
import crypto from 'node:crypto'
import { toChatMessages, toToolDefs } from '../messages.js'
import { foldForwardOutcome } from '../core.js'
import { recordUsage, recordTurn } from '../store.js'
import { assertContract } from '../../packages/plugin-sdk/src/index.mjs'

const prefix = 'subscription:native:'
const keyOf = ref => JSON.stringify([ref.packageId, ref.providerId, ref.accountId])
const publicId = (scope, modelId) => prefix + [scope.packageId, scope.providerId, modelId].map(encodeURIComponent).join(':')
const canPrepareAccount = row => row.enabled && ['ready', 'expired'].includes(row.state)

/**
 * Reuse the product's completion seam; credentials and protocols remain in the
 * native host.
 *
 * `scopesOf` is read on every refresh rather than captured once: the product host
 * now owns its packages through the installation store, so installing, disabling
 * or uninstalling a package changes the provider set while the process is up.
 * `snapshot` stays supported for the mechanism fixtures, which restore a fixed
 * set before the host opens.
 */
export function createNativeProductModels({ candidate, snapshot, scopesOf, stats, onChanged = () => {}, logger = console } = {}) {
  const health = healthForStats(stats)
  const fixed = (snapshot?.packages ?? []).flatMap(item => (item.manifest.contributes.providers ?? []).map(provider => ({ packageId: item.manifest.id, providerId: provider.id })))
  const currentScopes = () => (typeof scopesOf === 'function' ? scopesOf() : fixed)
  let catalog = [], bindings = new Map(), pending, closed = false
  const call = (scope, method, params = {}, signal) => candidate.dispatch({ ...scope, method, params }, { signal })
  async function refresh() {
    if (closed) return []
    if (pending) return pending
    pending = (async () => {
      const models = new Map()
      for (const scope of currentScopes()) {
        const accounts = await call(scope, 'accounts.list')
        for (const account of accounts.filter(canPrepareAccount).sort((a, b) => a.order - b.order)) {
          try {
            const rows = await call(scope, 'models.list', { accountRef: account.accountRef })
            for (const model of rows) {
              if (!model.operationKinds.some(kind => ['chat', 'responses', 'messages'].includes(kind)) || account.modelAllowlist?.length && !account.modelAllowlist.includes(model.id) && !account.modelAllowlist.includes(model.upstreamId)) continue
              const id = publicId(scope, model.id)
              let entry = models.get(id)
              if (!entry) { entry = { model, scope, accounts: [] }; models.set(id, entry) }
              entry.accounts.push(account.accountRef)
            }
          } catch (error) { logger.warn?.(`our-free-model: native catalog ${scope.packageId}/${scope.providerId} unavailable (${error.code ?? 'CATALOG_FAILED'})`) }
        }
      }
      if (!closed) {
        bindings = models
        catalog = [...models].map(([id, { model, scope }]) => ({ id, name: model.name ?? model.id, subscriptionId: `native:${scope.packageId}`, subscriptionProvider: 'ofm-native', nativeProvider: true, providerId: scope.providerId, packageId: scope.packageId, contextWindow: model.contextWindow ?? undefined, maxOutput: model.maxOutput ?? undefined, wire: model.wire, vision: model.inputModalities?.includes('image') === true, reasoning: model.extensions?.reasoning === true }))
        onChanged()
      }
      return catalog
    })().finally(() => { pending = undefined })
    return pending
  }
  const unsubscribe = candidate.onChanged?.(() => refresh().catch(error => logger.warn?.(`our-free-model: native refresh failed (${error.code ?? 'CATALOG_FAILED'})`)))
  return {
    handles: id => typeof id === 'string' && id.startsWith(prefix),
    catalog: () => catalog, refresh,
    async complete(request, onChunk) {
      if (closed || request.signal?.aborted) throw Object.assign(new Error('Native request cancelled'), { code: 'CANCELLED' })
      let binding = bindings.get(request.model)
      if (!binding) throw Object.assign(new Error('Native model not found'), { code: 'NOT_FOUND', statusCode: 404 })
      const current = await call(binding.scope, 'accounts.list')
      const availableFor = selected => new Set(current.filter(row => canPrepareAccount(row) && (!row.modelAllowlist?.length || row.modelAllowlist.includes(selected.model.id) || row.modelAllowlist.includes(selected.model.upstreamId))).map(row => keyOf(row.accountRef)))
      let accountRef = binding.accounts.find(ref => availableFor(binding).has(keyOf(ref)))
      if (!accountRef) throw Object.assign(new Error('Native account unavailable'), { code: 'AUTH_REQUIRED', statusCode: 401 })
      const warnings = []
      let input = { model: binding.model.upstreamId ?? binding.model.id, messages: toChatMessages(request.messages ?? [], request.resolveImage, warnings), stream: true }
      const tools = toToolDefs(request.tools ?? [], 'chat')
      if (tools.length) input.tools = tools
      for (const [from, to] of [['maxTokens', 'max_tokens'], ['temperature', 'temperature'], ['toolChoice', 'tool_choice'], ['reasoningEffort', 'reasoning_effort']]) if (request[from] !== undefined && (typeof request[from] !== 'number' || Number.isFinite(request[from]))) input[to] = request[from]
      const requestId = crypto.randomUUID(), origin = request.ofmHostContext?.origin === 'gateway-key' ? 'gateway-key' : 'local'
      // Gateway JSON cannot claim a local identity or choose another caller's
      // sticky memory session. A future admission-owned session may narrow it.
      const sessionId = crypto.createHash('sha256').update(String(origin === 'local' ? request.sessionId ?? requestId : requestId)).digest('hex')
      const hookContext = { origin, protocol: 'chat', sessionId, requestId, model: input.model, originalModel: input.model, path: '/v1/chat/completions', stream: true, signal: request.signal, agent: 'ofm', phase: 'request' }
      const originalInput = structuredClone(input)
      const hookEvent = (type, payload) => ({ type, payload, eventId: crypto.randomUUID(), sessionId, turnId: requestId, occurredAt: Date.now() })
      const started = Date.now(), counts = {}
      let stream, attempt, failure, dispatched = false, ok = false
      try {
      if (candidate.applyHooks) {
        const result = await candidate.applyHooks(hookEvent('messages', input), hookContext)
        if (result.cancelled) throw Object.assign(new Error('Native request cancelled by hook'), { code: 'CANCELLED' })
        input = result.event.payload
      }
      if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.model !== 'string') throw Object.assign(new Error('Invalid native request after hooks'), { code: 'INVALID_INPUT', statusCode: 400 })
      if (input.model !== hookContext.originalModel) {
        const mapped = [...bindings.values()].find(value => value.scope.packageId === binding.scope.packageId && value.scope.providerId === binding.scope.providerId && [value.model.id, value.model.upstreamId].includes(input.model))
        if (!mapped) throw Object.assign(new Error('Mapped native model is unavailable'), { code: 'NOT_FOUND', statusCode: 404 })
        binding = mapped
        accountRef = binding.accounts.find(ref => availableFor(binding).has(keyOf(ref)))
        if (!accountRef) throw Object.assign(new Error('Mapped native account unavailable'), { code: 'AUTH_REQUIRED', statusCode: 401 })
        input.model = binding.model.upstreamId ?? binding.model.id
      }
      hookContext.model = input.model
      attempt = health.begin(binding.scope.packageId, binding.scope.providerId, accountRef.accountId, publicId(binding.scope, binding.model.id))
      dispatched = true
      stream = await call(binding.scope, 'request.execute', { request: { requestId, accountRef, kind: 'chat', modelId: binding.model.upstreamId ?? binding.model.id, sessionId, turnId: requestId, input, extensions: { ...(binding.model.wire ? { ofmModelWire: binding.model.wire } : {}), ...(binding.model.extensions ? { ofmModelMetadata: structuredClone(binding.model.extensions) } : {}) } } }, request.signal)
      const outcome = { text: '', reasoning: '', toolCalls: [], usage: undefined, truncated: false, error: undefined }
      const emit = chunk => { foldForwardOutcome(outcome, chunk); onChunk?.(chunk) }
      let finished = false
      for await (let event of stream) {
        attempt?.first()
        if (candidate.applyHooks) {
          const original = event
          const result = await candidate.applyHooks(hookEvent('response', { executeEvent: event }), { ...hookContext, phase: 'stream' })
          if (result.cancelled) throw Object.assign(new Error('Native stream cancelled by hook'), { code: 'CANCELLED' })
          event = result.event.payload?.executeEvent
          assertContract('ExecuteEvent', event)
          if (event.requestId !== original.requestId || event.sequence !== original.sequence || event.type !== original.type || event.usage && keyOf(event.usage.accountRef) !== keyOf(accountRef)) throw Object.assign(new Error('Hook changed native event identity'), { code: 'NATIVE_HOOK_BINDING_MISMATCH' })
        }
        if (event.type === 'text' || event.type === 'reasoning') emit({ type: event.type === 'text' ? 'text-delta' : 'reasoning-delta', text: event.payload.text, index: event.payload.index ?? 0 })
        else if (event.type === 'tool-call') emit({ type: 'tool-call-delta', index: event.payload.index, id: event.payload.toolId, name: event.payload.name ?? event.payload.nameFragment, argumentsDelta: event.payload.fragment ?? '' })
        else if (event.type === 'usage') {
          Object.assign(counts, Object.fromEntries(event.usage.windows.filter(row => row.state === 'known' && row.unit === 'tokens').map(row => [row.id, row.used])))
          const usage = {}
          for (const [from, to] of [['input_tokens', 'inputTokens'], ['output_tokens', 'outputTokens'], ['cache_read_tokens', 'cacheReadTokens'], ['cache_write_tokens', 'cacheWriteTokens'], ['reasoning_tokens', 'reasoningTokens']]) if (counts[from] !== undefined) usage[to] = counts[from]
          if (Object.keys(usage).length) emit({ type: 'usage', usage })
        } else if (event.type === 'error') {
          const status = event.error.details?.status
          throw Object.assign(new Error(event.error.message ?? event.error.code), { code: event.error.code, retryable: event.error.retryable === true,
            ...(Number.isInteger(status) && status >= 400 && status <= 599 ? { statusCode: status } : {}) })
        }
        else if (event.type === 'cancelled') throw Object.assign(new Error('Native request cancelled'), { code: 'CANCELLED' })
        else if (event.type === 'finish') { finished = true; emit({ type: 'finish', reason: { kind: ['length', 'max_tokens'].includes(event.reason) ? 'max-tokens' : event.reason === 'tool_calls' || event.reason === 'tool_use' ? 'tool-calls' : 'stop' } }) }
      }
      if (!finished) throw Object.assign(new Error('Native stream ended without finish'), { code: 'INCOMPLETE_STREAM' })
      if (candidate.applyHooks && !request.signal?.aborted) {
        await candidate.applyHooks(hookEvent('response', { request: originalInput, response: { model: input.model, choices: [{ message: { role: 'assistant', content: outcome.text, ...(outcome.toolCalls.length ? { tool_calls: outcome.toolCalls } : {}) }, finish_reason: outcome.truncated ? 'length' : outcome.toolCalls.length ? 'tool_calls' : 'stop' }] } }), { ...hookContext, phase: 'response', success: true })
      }
      ok = true
      return outcome
      } catch (error) {
        failure = { code: error?.code, status: error?.statusCode, aborted: request.signal?.aborted }
        throw error
      } finally {
        attempt?.finish(failure)
        try { await stream?.return?.() } finally {
          if (candidate.applyHooks) await candidate.applyHooks(hookEvent('response', {}), { ...hookContext, phase: 'cleanup', signal: undefined, success: ok }).catch(error => logger.warn?.(`our-free-model: native hook cleanup failed (${error.code ?? 'HOOK_CLEANUP_FAILED'})`))
          if (dispatched && stats && request.recordUsage !== false) recordUsage(stats, { at: started, model: publicId(binding.scope, binding.model.id), accountRef, ok, input: counts.input_tokens ?? 0, output: counts.output_tokens ?? 0, reasoning: counts.reasoning_tokens ?? 0, cacheRead: counts.cache_read_tokens ?? 0, cacheWrite: counts.cache_write_tokens ?? 0, noUsage: !Object.keys(counts).length, origin, elapsedMs: Date.now() - started, aborted: request.signal?.aborted === true })
          if (dispatched && stats && request.recordTurn !== false) recordTurn(stats, { at: started, model: request.model, ok, recovered: false, attempts: 1, origin })
        }
      }
    },
    close() { closed = true; unsubscribe?.(); catalog = []; bindings.clear() },
  }
}
