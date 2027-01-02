import { modelFeatures } from '../model-metadata.js'
import { healthForStats } from '../health-stats.js'
import crypto from 'node:crypto'
import { isDeepStrictEqual } from 'node:util'
import { toChatMessages, toToolDefs } from '../messages.js'
import { foldForwardOutcome } from '../core.js'
import { recordUsage, recordTurn } from '../store.js'
import { assertContract } from '../../packages/plugin-sdk/src/index.mjs'
import { accountKeyOf, selectAccount } from '../route/account-selector.mjs'

const prefix = 'subscription:native:'
const nativeRoutingStates = new Map()
const keyOf = ref => JSON.stringify([ref.packageId, ref.providerId, ref.accountId])
const publicId = (scope, modelId) => prefix + [scope.packageId, scope.providerId, modelId].map(encodeURIComponent).join(':')
const canPrepareAccount = row => row.enabled && ['ready', 'expired'].includes(row.state)
const contextWindowOf = model => Number.isSafeInteger(model?.contextWindow) && model.contextWindow > 0 ? model.contextWindow : null
const maxOutputOf = model => Number.isSafeInteger(model?.maxOutput) && model.maxOutput > 0 ? model.maxOutput : null
const effortToken = value => typeof value === 'string' && value.length > 0 ? value : undefined
const effortListOf = value => {
  if (!Array.isArray(value)) return []
  const out = []
  for (const item of value) {
    if (typeof item === 'string') { if (item) out.push(item); continue }
    if (!item || typeof item !== 'object') continue
    if (Array.isArray(item.values)) { out.push(...effortListOf(item.values)); continue }
    if (Array.isArray(item.options)) { out.push(...effortListOf(item.options)); continue }
    const id = effortToken(item.id) ?? effortToken(item.level) ?? effortToken(item.value)
    if (id !== undefined) out.push(id)
  }
  return out
}
const effortsOf = model => {
  const ext = model?.extensions
  if (!ext || typeof ext !== 'object') return []
  if (ext.reasoning === false || ext.thinking === false) return ext.efforts?.includes?.('none') ? ['none'] : []
  if (ext.reasoning && typeof ext.reasoning === 'object'
    && (ext.reasoning.support_thinking === false || ext.reasoning.supportThinking === false)) return []
  if (ext.thinkingMode === 'off') return []
  for (const value of [
    modelFeatures(ext).efforts,
    ext.reasoningLevels,
    ext.reasoningEfforts,
    ext.effortLevels,
    ext.reasoningOptions,
    ext.zcode?.reasoningLevels,
    ext.reasoning?.options,
    ext.reasoning?.efforts,
    ext.thinkingConfig?.options,
    ext.atomcode?.reasoningEffortLevels,
  ]) {
    const list = [...new Set(effortListOf(value))]
    if (list.length) return list
  }
  return []
}
const defaultEffortOf = (model, efforts = effortsOf(model)) => {
  const ext = model?.extensions
  if (!ext || typeof ext !== 'object') return undefined
  for (const value of [
    ext.defaultEffort,
    modelFeatures(ext).effortDefault,
    ext.defaultReasoningLevel,
    ext.reasoning?.default_level,
    ext.reasoning?.defaultLevel,
    ext.reasoning?.defaultEffort,
    ext.reasoning?.default,
    ext.thinkingConfig?.defaultLevel,
    ext.zcode?.defaultReasoningLevel,
    ext.atomcode?.defaultEffort,
  ]) {
    const id = effortToken(value)
    if (id !== undefined && (efforts.length === 0 || efforts.includes(id))) return id
  }
  return undefined
}
const reasoningOf = model => {
  const ext = model?.extensions
  if (!ext || typeof ext !== 'object') return false
  if (ext.efforts?.length === 1 && ext.efforts[0] === 'none') return false
  if (modelFeatures(ext).reasoning === true || ext.thinking === true || ext.support_thinking === true) return true
  if (ext.reasoning === false || ext.thinking === false) return false
  if (ext.reasoning && typeof ext.reasoning === 'object') {
    if (ext.reasoning.support_thinking === false || ext.reasoning.supportThinking === false) return false
    return true
  }
  if (typeof ext.thinkingMode === 'string' && ext.thinkingMode !== 'off') return true
  if (ext.zcode && typeof ext.zcode === 'object') return true
  return effortsOf(model).length > 0
}
const visionOf = model => model?.inputModalities?.includes('image') === true
const statsFailure = failure => ({
  ...(typeof failure?.code === 'string' && failure.code.length > 0 ? { code: failure.code } : {}),
  ...(Number.isInteger(failure?.status) ? { status: failure.status } : {}),
})

// The picker shows one row per public model id. Multiple accounts may report
// different windows for the same id (for example a 116K fallback account and a
// 1M Max-capable account). Pick deterministically by capability so the row no
// longer flips with account order or availability, then request through the
// matching account.
function compareCapabilities(left, right) {
    const lc = contextWindowOf(left.model) ?? 0, rc = contextWindowOf(right.model) ?? 0
    if (lc !== rc) return rc - lc
    const lm = maxOutputOf(left.model) ?? 0, rm = maxOutputOf(right.model) ?? 0
    if (lm !== rm) return rm - lm
    const lMax = left.model.extensions?.effectiveMaxMode === true ? 1 : 0
    const rMax = right.model.extensions?.effectiveMaxMode === true ? 1 : 0
    if (lMax !== rMax) return rMax - lMax
    const le = effortsOf(left.model).length, re = effortsOf(right.model).length
    if (le !== re) return re - le
    const lv = visionOf(left.model) ? 1 : 0, rv = visionOf(right.model) ? 1 : 0
    if (lv !== rv) return rv - lv
    return 0
}

function compareBindings(left, right) {
  return compareCapabilities(left, right) || keyOf(left.accountRef).localeCompare(keyOf(right.accountRef))
}

function preferredBinding(entries) {
  return [...entries].sort(compareBindings)[0]
}

function mergeModel(entries) {
  const model = preferredBinding(entries)?.model ?? entries[0].model
  const efforts = [...new Set(entries.flatMap(entry => effortsOf(entry.model)))]
  const effortDefault = defaultEffortOf(model, efforts)
    ?? entries.map(entry => defaultEffortOf(entry.model, efforts)).find(value => value !== undefined)
  return {
    ...model,
    // Context and output must come from the same account; independently taking
    // maxima advertises a capacity pair no account can actually serve.
    contextWindow: contextWindowOf(model) ?? model.contextWindow,
    maxOutput: maxOutputOf(model) ?? model.maxOutput,
    vision: entries.some(entry => visionOf(entry.model)),
    reasoning: entries.some(entry => reasoningOf(entry.model)),
    ...(efforts.length ? { efforts } : {}),
    ...(effortDefault === undefined ? {} : { effortDefault }),
  }
}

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
export function createNativeProductModels({ candidate, snapshot, scopesOf, stats, onChanged = () => {}, onRefreshed, logger = console } = {}) {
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
              if (!entry) { entry = { model, scope, entries: [] }; models.set(id, entry) }
              entry.entries.push({ accountRef: account.accountRef, model })
            }
          } catch (error) { logger.warn?.(`our-free-model: native catalog ${scope.packageId}/${scope.providerId} unavailable (${error.code ?? 'CATALOG_FAILED'})`) }
        }
      }
      if (!closed) {
        const nextCatalog = [...models].map(([id, { scope, entries }]) => {
          const merged = mergeModel(entries)
          return { id, name: merged.name ?? merged.id, subscriptionId: `native:${scope.packageId}`, subscriptionProvider: 'ofm-native', nativeProvider: true, providerId: scope.providerId, packageId: scope.packageId, maxContextWindow: modelFeatures(merged.extensions ?? {}).maxContextWindow, contextWindow: merged.contextWindow ?? undefined, maxOutput: merged.maxOutput ?? undefined, wire: merged.wire, vision: merged.vision, reasoning: merged.reasoning, ...(merged.efforts ? { efforts: merged.efforts } : {}), ...(merged.effortDefault === undefined ? {} : { effortDefault: merged.effortDefault }) }
        })
        // Routing may change without changing any public picker row.
        const catalogChanged = !isDeepStrictEqual(nextCatalog, catalog)
        bindings = models
        if (catalogChanged) catalog = nextCatalog
        onRefreshed?.({ catalogChanged })
        if (catalogChanged) onChanged()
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
      const accountsByKey = new Map(current.map(row => [keyOf(row.accountRef), row]))
      const entryAvailable = entry => {
        const row = accountsByKey.get(keyOf(entry.accountRef))
        return row !== undefined && canPrepareAccount(row) && (!row.modelAllowlist?.length
          || row.modelAllowlist.includes(entry.model.id)
          || row.modelAllowlist.includes(entry.model.upstreamId))
      }
      const chatMessages = toChatMessages(request.messages ?? [], request.resolveImage)
      const criteriaFor = (messages, effort, maxTokens) => ({
        vision: Array.isArray(messages) && messages.some(message => Array.isArray(message?.content) && message.content.some(part => part?.type === 'image_url')),
        ...(typeof effort === 'string' && effort !== '' ? { effort: ['off', 'disabled'].includes(effort) && binding.entries?.some(entry => effortsOf(entry.model).includes('none')) ? 'none' : effort } : {}),
        ...(typeof maxTokens === 'number' && Number.isFinite(maxTokens) && maxTokens > 0 ? { maxTokens } : {}),
      })
      const bindingsFor = (selected, criteria = {}, label = 'Native') => {
        const unavailable = () => Object.assign(new Error(`${label} account unavailable`), { code: 'AUTH_REQUIRED', statusCode: 401 })
        let eligible = selected.entries.filter(entryAvailable)
        if (!eligible.length) throw unavailable()
        if (criteria.vision === true) {
          eligible = eligible.filter(entry => visionOf(entry.model))
          if (!eligible.length) throw Object.assign(new Error(`${label} model does not accept image input`), { code: 'UNSUPPORTED_CONTENT', statusCode: 400 })
        }
        if (criteria.effort !== undefined) {
          // 没有声明档位菜单的推理模型走通用预算档位（light/balanced/deep），
          // 不能把这类请求误判为账号能力不匹配；只有模型确实声明了菜单时，
          // 才要求可用账号覆盖请求档位。
          if (eligible.some(entry => effortsOf(entry.model).length > 0)) {
            eligible = eligible.filter(entry => effortsOf(entry.model).includes(criteria.effort))
            if (!eligible.length) throw Object.assign(new Error(`${label} model does not support reasoning effort "${criteria.effort}"`), { code: 'INVALID_INPUT', statusCode: 400 })
          }
        }
        if (criteria.maxTokens !== undefined) {
          const capable = eligible.filter(entry => {
            const limit = maxOutputOf(entry.model)
            return limit === null || limit >= criteria.maxTokens
          })
          if (!capable.length) throw Object.assign(new Error(`${label} model cannot generate ${criteria.maxTokens} output tokens`), { code: 'INVALID_INPUT', statusCode: 400 })
          eligible = capable
        }
        if (!eligible.length) throw unavailable()
        return [...eligible].sort(compareBindings)
      }
      const bindingFor = (selected, criteria = {}, label = 'Native') => {
        const chosen = bindingsFor(selected, criteria, label)[0]
        return { entry: chosen, accountRef: chosen.accountRef, model: chosen.model }
      }
      const routeState = () => {
        const key = publicId(binding.scope, binding.model.id)
        return nativeRoutingStates.get(key) ?? { weights: {}, last: null, sticky: {} }
      }
      const saveRouteState = state => {
        const key = publicId(binding.scope, binding.model.id)
        if (nativeRoutingStates.size >= 512 && !nativeRoutingStates.has(key)) nativeRoutingStates.delete(nativeRoutingStates.keys().next().value)
        nativeRoutingStates.set(key, state)
      }
      const origin = request.ofmHostContext?.origin === 'gateway-key' ? 'gateway-key' : 'local'
      const requestId = crypto.randomUUID()
      // A gateway caller never owns a local sticky session, and an unbounded
      // client string must not become a Map key. Hash the identity we already
      // accept and reuse it for the execute request.
      const routingSession = crypto.createHash('sha256')
        .update(String(origin === 'local' ? request.sessionId ?? requestId : requestId))
        .digest('hex')
      const selectBindings = (listed, criteria, label = 'Native') => {
        const ranked = bindingsFor(listed, criteria, label)
        // Capability is a hard filter: a lower-context or text-only account is
        // not made eligible by a higher routing priority. The selector then
        // spreads requests only inside the best capability tier.
        const eligible = ranked.filter(entry => compareCapabilities(entry, ranked[0]) === 0)
        const byKey = new Map(eligible.map(entry => [accountKeyOf(entry.accountRef), entry]))
        const rows = eligible.map(entry => {
          const account = accountsByKey.get(keyOf(entry.accountRef))
          return {
            accountRef: entry.accountRef,
            enabled: account?.enabled !== false,
            state: canPrepareAccount(account ?? {}) ? 'ready' : account?.state ?? 'unknown',
            order: account?.order,
            priority: account?.priority,
            weight: account?.weight,
            usageCalls: account?.usageCalls ?? account?.stats?.calls ?? 0,
            quotaRemainingPercent: account?.quotaRemainingPercent ?? account?.quota?.remainingPercent ?? null,
            cooldownUntil: account?.cooldownUntil ?? account?.cooldown?.until ?? 0,
          }
        })
        const decision = selectAccount(rows, {
          policy: request.ofmRoutePolicy ?? request.routingPolicy ?? 'smart',
          stickyKey: routingSession,
          state: routeState(),
          now: Date.now(),
        })
        saveRouteState(decision.state)
        const ordered = decision.candidates.map(candidate => byKey.get(candidate.key)).filter(Boolean)
        const chosen = decision.selectedKey ? byKey.get(decision.selectedKey) : undefined
        if (chosen) return [chosen, ...ordered.filter(entry => entry !== chosen)]
        if (ordered.length) return ordered
        // Everything eligible by capability was skipped (disabled, cooling
        // down or exhausted). Do not fall back to those rows: that would spend
        // the very account the selector just rejected.
        throw Object.assign(new Error(`${label} account unavailable`), { code: 'AUTH_REQUIRED', statusCode: 401 })
      }
      let criteria = criteriaFor(chatMessages, request.reasoningEffort, request.maxTokens)
      let candidates = selectBindings(binding, criteria)
      let selected = candidates.shift()
      let { accountRef, model: activeModel } = selected
      let input = { model: activeModel.upstreamId ?? activeModel.id, messages: chatMessages, stream: true }
      const tools = toToolDefs(request.tools ?? [], 'chat')
      if (tools.length) input.tools = tools
      for (const [from, to] of [['maxTokens', 'max_tokens'], ['temperature', 'temperature'], ['toolChoice', 'tool_choice'], ['reasoningEffort', 'reasoning_effort']]) if (request[from] !== undefined && (typeof request[from] !== 'number' || Number.isFinite(request[from]))) input[to] = request[from]
      // Gateway JSON cannot claim a local identity or choose another caller's
      // sticky memory session. A future admission-owned session may narrow it.
      const sessionId = routingSession
      const hookContext = { origin, protocol: 'chat', sessionId, requestId, model: input.model, originalModel: input.model, path: '/v1/chat/completions', stream: true, signal: request.signal, agent: 'ofm', phase: 'request' }
      const originalInput = structuredClone(input)
      const hookEvent = (type, payload) => ({ type, payload, eventId: crypto.randomUUID(), sessionId, turnId: requestId, occurredAt: Date.now() })
      const started = Date.now()
      let counts = {}, attempts = 0, decisionLog = []
      let stream, attempt, failure, dispatched = false, ok = false
      try {
      if (candidate.applyHooks) {
        const result = await candidate.applyHooks(hookEvent('messages', input), hookContext)
        if (result.cancelled) throw Object.assign(new Error('Native request cancelled by hook'), { code: 'CANCELLED' })
        input = result.event.payload
      }
      if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.model !== 'string') throw Object.assign(new Error('Invalid native request after hooks'), { code: 'INVALID_INPUT', statusCode: 400 })
      criteria = criteriaFor(input.messages, input.reasoning_effort, input.max_tokens)
      if (input.model !== hookContext.originalModel) {
        const mapped = [...bindings.values()].find(value => value.scope.packageId === binding.scope.packageId && value.scope.providerId === binding.scope.providerId && [value.model.id, value.model.upstreamId].includes(input.model))
        if (!mapped) throw Object.assign(new Error('Mapped native model is unavailable'), { code: 'NOT_FOUND', statusCode: 404 })
        binding = mapped
        candidates = selectBindings(binding, criteria, 'Mapped native')
        selected = candidates.shift()
        accountRef = selected.accountRef
        activeModel = selected.model
        input.model = activeModel.upstreamId ?? activeModel.id
      } else {
        candidates = selectBindings(binding, criteria)
        selected = candidates.shift()
        accountRef = selected.accountRef
        activeModel = selected.model
        input.model = activeModel.upstreamId ?? activeModel.id
      }
      const baseInput = structuredClone(input)
      let hasOutput = false, finished = false, outcome
      const consume = async raw => {
        let event = raw
        attempt?.first()
        if (candidate.applyHooks) {
          const original = event
          const result = await candidate.applyHooks(hookEvent('response', { executeEvent: event }), { ...hookContext, phase: 'stream' })
          if (result.cancelled) throw Object.assign(new Error('Native stream cancelled by hook'), { code: 'CANCELLED' })
          event = result.event.payload?.executeEvent
          assertContract('ExecuteEvent', event)
          if (event.requestId !== original.requestId || event.sequence !== original.sequence || event.type !== original.type || event.usage && keyOf(event.usage.accountRef) !== keyOf(accountRef)) throw Object.assign(new Error('Hook changed native event identity'), { code: 'NATIVE_HOOK_BINDING_MISMATCH' })
        }
        const emit = chunk => { foldForwardOutcome(outcome, chunk); onChunk?.(chunk) }
        if (event.type === 'text' || event.type === 'reasoning') {
          if (typeof event.payload?.text === 'string' && event.payload.text !== '') hasOutput = true
          emit({ type: event.type === 'text' ? 'text-delta' : 'reasoning-delta', text: event.payload.text, index: event.payload.index ?? 0 })
        } else if (event.type === 'tool-call') {
          hasOutput = true
          emit({ type: 'tool-call-delta', index: event.payload.index, id: event.payload.toolId, name: event.payload.name ?? event.payload.nameFragment, argumentsDelta: event.payload.fragment ?? '' })
        } else if (event.type === 'usage') {
          Object.assign(counts, Object.fromEntries(event.usage.windows.filter(row => row.state === 'known' && row.unit === 'tokens').map(row => [row.id, row.used])))
          const usage = {}
          for (const [from, to] of [['input_tokens', 'inputTokens'], ['output_tokens', 'outputTokens'], ['cache_read_tokens', 'cacheReadTokens'], ['cache_write_tokens', 'cacheWriteTokens'], ['reasoning_tokens', 'reasoningTokens']]) if (counts[from] !== undefined) usage[to] = counts[from]
          if (Object.keys(usage).length) emit({ type: 'usage', usage })
        } else if (event.type === 'error') {
          const status = event.error.details?.status
          throw Object.assign(new Error(event.error.message ?? event.error.code), { code: event.error.code, retryable: event.error.retryable === true,
            ...(Number.isInteger(status) && status >= 400 && status <= 599 ? { statusCode: status } : {}) })
        } else if (event.type === 'cancelled') throw Object.assign(new Error('Native request cancelled'), { code: 'CANCELLED' })
        else if (event.type === 'finish') { finished = true; emit({ type: 'finish', reason: { kind: ['length', 'max_tokens'].includes(event.reason) ? 'max-tokens' : event.reason === 'tool_calls' || event.reason === 'tool_use' ? 'tool-calls' : 'stop' } }) }
      }
      const shouldRetry = (error, status, code) => !hasOutput && candidates.length > 0
        && !request.signal?.aborted && (error?.retryable === true
          || [408, 409, 425, 429, 500, 502, 503, 504].includes(status)
          || ['RATE_LIMIT', 'RATE_LIMITED', 'QUOTA_EXCEEDED', 'ACCOUNT_CIRCUIT_OPEN', 'AUTH_REQUIRED', 'UNAUTHORIZED', 'UPSTREAM_ERROR', 'STREAM_CUT', 'INCOMPLETE_STREAM'].includes(code))
      while (true) {
        attempts += 1
        counts = {}
        finished = false
        outcome = { text: '', reasoning: '', toolCalls: [], usage: undefined, truncated: false, error: undefined }
        accountRef = selected.accountRef
        activeModel = selected.model
        input = structuredClone(baseInput)
        input.model = activeModel.upstreamId ?? activeModel.id
        const features = modelFeatures(activeModel.extensions ?? {})
        if (features.reasoning === false && criteria.effort !== 'none') delete input.reasoning_effort
        if (criteria.effort === 'none') input.reasoning_effort = 'none'
        hookContext.model = input.model
        try {
          attempt = health.begin(binding.scope.packageId, binding.scope.providerId, accountRef.accountId, publicId(binding.scope, activeModel.id))
          dispatched = true
          stream = await call(binding.scope, 'request.execute', { request: { requestId, accountRef, kind: 'chat', modelId: activeModel.upstreamId ?? activeModel.id, sessionId, turnId: requestId, input, extensions: { ...(activeModel.wire ? { ofmModelWire: activeModel.wire } : {}), ...(activeModel.extensions ? { ofmModelMetadata: structuredClone(activeModel.extensions) } : {}) } } }, request.signal)
          for await (const event of stream) await consume(event)
          if (!finished) throw Object.assign(new Error('Native stream ended without finish'), { code: 'INCOMPLETE_STREAM' })
          if (candidate.applyHooks && !request.signal?.aborted) {
            await candidate.applyHooks(hookEvent('response', { request: originalInput, response: { model: input.model, choices: [{ message: { role: 'assistant', content: outcome.text, ...(outcome.toolCalls.length ? { tool_calls: outcome.toolCalls } : {}) }, finish_reason: outcome.truncated ? 'length' : outcome.toolCalls.length ? 'tool_calls' : 'stop' }] } }), { ...hookContext, phase: 'response', success: true })
          }
          ok = true
          decisionLog.push({ accountRef, ok: true, attempt: attempts })
          return outcome
        } catch (error) {
          const aborted = request.signal?.aborted === true || error?.code === 'CANCELLED'
          const rawCode = typeof error?.code === 'string' && error.code.length > 0 ? error.code : undefined
          const code = aborted ? 'ABORTED' : rawCode === 'INCOMPLETE_STREAM' ? 'STREAM_CUT' : rawCode
          const status = [error?.statusCode, error?.status].find(value => Number.isInteger(value) && value >= 100 && value <= 599)
          failure = { ...(code ? { code } : {}), ...(status === undefined ? {} : { status }), aborted }
          decisionLog.push({ accountRef, ok: false, ...(code ? { code } : {}), ...(status === undefined ? {} : { status }), attempt: attempts })
          attempt?.finish(failure)
          try { await stream?.return?.() } catch { /* the next account owns the only usable stream */ }
          stream = undefined
          if (shouldRetry(error, status, code)) {
            failure = undefined
            selected = candidates.shift()
            continue
          }
          throw error
        }
      }
      } catch (error) {
        const aborted = request.signal?.aborted === true || error?.code === 'CANCELLED'
        const rawCode = typeof error?.code === 'string' && error.code.length > 0 ? error.code : undefined
        const code = aborted ? 'ABORTED' : rawCode === 'INCOMPLETE_STREAM' ? 'STREAM_CUT' : rawCode
        const status = [error?.statusCode, error?.status].find(value => Number.isInteger(value) && value >= 100 && value <= 599)
        failure = { ...(code ? { code } : {}), ...(status === undefined ? {} : { status }), aborted }
        throw error
      } finally {
        attempt?.finish(failure)
        try { await stream?.return?.() } finally {
          if (candidate.applyHooks) await candidate.applyHooks(hookEvent('response', {}), { ...hookContext, phase: 'cleanup', signal: undefined, success: ok }).catch(error => logger.warn?.(`our-free-model: native hook cleanup failed (${error.code ?? 'HOOK_CLEANUP_FAILED'})`))
          if (dispatched && stats && request.recordUsage !== false) recordUsage(stats, { at: started, model: publicId(binding.scope, activeModel.id), channel: 'extension', provider: binding.scope.providerId, accountRef, ok, input: counts.input_tokens ?? 0, output: counts.output_tokens ?? 0, reasoning: counts.reasoning_tokens ?? 0, cacheRead: counts.cache_read_tokens ?? 0, cacheWrite: counts.cache_write_tokens ?? 0, noUsage: !Object.keys(counts).length, origin, elapsedMs: Date.now() - started, aborted: failure?.aborted === true || request.signal?.aborted === true, ...(ok ? {} : { failure: statsFailure(failure) }) })
          if (dispatched && stats && request.recordTurn !== false) recordTurn(stats, {
            at: started, model: request.model, ok, recovered: attempts > 1 && ok,
            attempts, origin,
            route: {
              policy: request.ofmRoutePolicy ?? request.routingPolicy ?? 'smart',
              decisions: decisionLog.slice(-8).map(row => ({
                accountId: row.accountRef?.accountId ?? null,
                ok: row.ok === true,
                ...(row.code ? { code: row.code } : {}),
                ...(row.status ? { status: row.status } : {}),
                attempt: row.attempt,
              })),
            },
          })
        }
      }
    },
    close() { closed = true; unsubscribe?.(); catalog = []; bindings.clear() },
  }
}
