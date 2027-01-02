import { pausedSelection, eacUnavailable } from '../eac-compat.js'
import { ROUTE_MAIN, ROUTE_REGION, assertC10Vision, c10ComboVisionFor, c10VisionFor, C10_CLOUD_VISION } from '../adapter.js'
import { c10UpstreamFault, toOpenAiUsage } from '../forward.js'
import { carryFailure } from '../http.js'
import { isModelHidden } from '../store.js'
import { effortsFor, defaultEffortFor } from '../effort.js'
import { flattenResponsesTools, flatNamespaceToolName, normalizeToolName } from '../messages.js'
import { listedComboMembers } from '../combos.js'

export function routableModelIds(snapshot) {
  const membership = new Set(snapshot.membership[ROUTE_MAIN] ?? [])
  if (snapshot.settings.exposeRegionModels !== false) {
    for (const id of snapshot.membership[ROUTE_REGION] ?? []) membership.add(id)
  }
  return membership
}

export function publicModelRows(snapshot) {
  const membership = routableModelIds(snapshot)
  // A group marked `listed: false` advertises itself alone: its member model
  // ids stay out of /v1/models while the chain itself keeps serving them.
  const hiddenByListing = listedComboMembers(snapshot.settings?.combos ?? [])
  return snapshot.catalog
    // Native account providers already advertise their own direct models. The
    // source-qualified bridge ids are for combo members, avoiding duplicate
    // picker groups and ambiguous ids shared with another lane.
    .filter(entry => membership.has(entry.id) && entry.accountChannel !== true
      && (entry.channel === 'combo' || !hiddenByListing.has(entry.id)))
    .map(entry => {
      const efforts = effortsFor(entry, undefined, snapshot.settings.defaultMaxTokens)
      return {
        id: entry.id, object: 'model',
        created: Math.floor(Date.now() / 1000), owned_by: 'our-free-model',
        ...(entry.channel === 'eac' ? {
          ...(entry.pinned ? { x_ofm_recommended: true } : {}),
          ...(entry.popular ? { x_ofm_popular: true } : {}),
          ...(entry.isNew || entry.hot || entry.fast ? { x_ofm_badge: entry.isNew ? 'new' : entry.hot ? 'hot' : 'fast' } : {}),
          ...(Number.isFinite(entry.sortWeight) ? { x_ofm_sort_weight: entry.sortWeight } : {}),
        } : {}),
        ...(entry.maxOutput ? { max_output_tokens: entry.maxOutput } : {}),
        ...(entry.maxContextWindow ? { max_context_window: entry.maxContextWindow } : {}),
        ...(typeof entry.reasoning === 'boolean' ? { reasoning: entry.reasoning } : {}),
        ...entry.contextWindow === undefined ? {} : { context_window: entry.contextWindow },
        ...efforts === undefined ? {} : {
          x_ofm_efforts: efforts.map(effort => effort.id),
          x_ofm_effort_default: defaultEffortFor(entry),
        },
      }
    })
}

/** 固定本次请求的模型和配置快照，两个入口使用同一条推理链路。 */
export function openAiMediaRows(rows, snapshot, eacModels) {
  const entries = new Map()
  for (const row of snapshot.catalog) {
    if (!entries.has(row.id) && !row.accountChannel && (!snapshot.routableRows || snapshot.routableRows.has(row))) entries.set(row.id, row)
  }
  const seen = new Set()
  const result = []
  for (const row of rows) {
    // Preserve existing cross-channel duplicate rows and the first row's
    // routing identity. New audio rows must never introduce another collision.
    if (seen.has(row.id)) { result.push(row); continue }
    seen.add(row.id)
    const entry = entries.get(row.id) ?? row
    const vision = c10ComboVisionFor(entry, snapshot) ?? (
      entry.id === C10_CLOUD_VISION || entry.c10Local === true
        ? c10VisionFor(entry, snapshot.settings.aggregate)
        : (entry.visionEvidence ?? (entry.visionEvidence === undefined ? entry.vision : null)) === true
    )
    const capabilities = entry.kind === 'embedding' ? ['embedding'] : ['chat', ...(vision === true ? ['vision'] : []), ...(entry.c10Local === true ? ['local'] : [])]
    result.push({ ...row, x_ofm_capabilities: capabilities })
  }
  if (snapshot.settings.enabled === false) return result
  const { speechModels, asrModels } = eacModels.describe()
  for (const [models, capability] of [[speechModels, 'tts'], [asrModels, 'asr']]) {
    for (const model of models) {
      const entry = { id: model.id, channel: 'aggregate' }
      if (model.status !== 'configured' || seen.has(model.id) || isModelHidden(entry, snapshot.settings, snapshot.visibility)) continue
      seen.add(model.id)
      result.push({ id: model.id, object: 'model', created: 0, owned_by: 'eac_models', x_ofm_capabilities: [capability] })
    }
  }
  return result
}

export function createForwardCompletion({ adapter, state, signal }) {
  return async (request, onChunk) => {
    if (signal?.aborted) throw Object.assign(new Error('model runtime is stopped'), { statusCode: 503 })
    const snapshot = state()
    if (pausedSelection(request.model, snapshot.settings?.combos)) throw eacUnavailable()
    const entry = snapshot.catalog.find(candidate => candidate.id === request.model)
    if (entry === undefined || !routableModelIds(snapshot).has(entry.id)) {
      throw Object.assign(new Error(`model "${request.model}" not found`), { statusCode: 404 })
    }
    const openAi = request.openAi ?? {}
    // Two callers converge here. The OpenAI/Responses listener hands over a raw
    // body; the Anthropic listener hands over harness messages it already
    // projected through `fromAnthropicRequest`, because re-spelling them as
    // OpenAI blocks and back would lose thinking blocks and block ordering. Both
    // shapes end at the same adapter call, so there is exactly one place that
    // decides which model runs.
    const guardedVision = request.chat === true && assertC10Vision(entry, snapshot, openAi.messages)
    const messages = Array.isArray(request.messages)
      ? request.messages
      : fromOpenAiMessages(openAi, request.responses === true, entry.id, guardedVision)
    const tools = Array.isArray(request.tools)
      ? request.tools
      : flattenResponsesTools(openAi.tools).tools
    const handler = typeof onChunk === 'function' ? onChunk : () => {}
    const outcome = { text: '', reasoning: '', toolCalls: [], usage: undefined, truncated: false, error: undefined }
    // Modern OpenAI clients cap generation with `max_completion_tokens`; the
    // legacy spelling stays the first fallback so bodies that send both keep
    // their existing meaning.
    const maxTokens = Number.isFinite(request.maxTokens) ? request.maxTokens
      : Number.isFinite(openAi.max_tokens) ? openAi.max_tokens
      : Number.isFinite(openAi.max_completion_tokens) ? openAi.max_completion_tokens : undefined
    const temperature = Number.isFinite(request.temperature) ? request.temperature
      : Number.isFinite(openAi.temperature) ? openAi.temperature : undefined
    const reasoningEffort = typeof request.reasoningEffort === 'string' ? request.reasoningEffort
      : typeof openAi.reasoning_effort === 'string' ? openAi.reasoning_effort : undefined
    const toolChoice = request.toolChoice === undefined ? openAi.tool_choice : request.toolChoice
    // OpenAI's `stop` is a string or an array of strings; the adapter only
    // forwards an array, so a scalar would be dropped without this.
    const stopRaw = request.stop === undefined ? openAi.stop : request.stop
    const stop = Array.isArray(stopRaw)
      ? stopRaw.filter(item => typeof item === 'string' && item !== '')
      : typeof stopRaw === 'string' && stopRaw !== '' ? [stopRaw] : undefined
    const options = {
      provider: ROUTE_MAIN, model: entry.id,
      messages,
      tools: tools.length > 0 ? tools : undefined,
      ...(entry.providerId === 'ofm_local' && openAi.stream_options !== undefined ? { streamOptions: openAi.stream_options } : {}),
      ...temperature === undefined ? {} : { temperature },
      ...maxTokens === undefined ? {} : { maxTokens },
      ...reasoningEffort === undefined ? {} : { reasoningEffort },
      ...toolChoice === undefined ? {} : { toolChoice },
      ...stop === undefined || stop.length === 0 ? {} : { stop },
      sessionId: `forward:${String(openAi.user ?? openAi.conversation ?? request.sessionId ?? 'shared')}`,
      signal: request.signal && signal ? AbortSignal.any([request.signal, signal]) : request.signal ?? signal,
    }
    for await (const chunk of adapter.stream(options, entry, snapshot)) {
      handler(chunk)
      foldForwardOutcome(outcome, chunk)
    }
    if (guardedVision && outcome.error !== undefined) {
      if (options.signal?.aborted) options.signal.throwIfAborted()
      throw c10UpstreamFault(outcome)
    }
    if (outcome.truncated === true) {
      outcome.toolCalls = outcome.toolCalls.filter(call => {
        try { JSON.parse(call.arguments === '' ? '{}' : call.arguments); return true } catch { return false }
      })
    }
    return outcome
  }
}

export function fromOpenAiMessages(body, isResponses, modelId, guardedVision = false) {
  const out = []
  const rows = isResponses
    ? normaliseResponsesInput(body.input)
    : (Array.isArray(body.messages) ? body.messages : [])
  for (const row of rows) {
    // A null or scalar row is caller junk, not a message: reading `row.role`
    // off it would throw and turn the whole request into a 502. Skip it the
    // same way the Anthropic projection skips non-object rows.
    if (row === null || typeof row !== 'object') continue
    const role = row.role ?? 'user'
    const content = []
    if (typeof row.content === 'string') {
      if (row.content !== '') content.push({ type: 'text', text: row.content })
    } else if (Array.isArray(row.content)) {
      for (const part of row.content) {
        if (typeof part === 'string') { if (part !== '') content.push({ type: 'text', text: part }); continue }
        const text = part?.text ?? part?.input_text ?? part?.output_text
        if (typeof text === 'string' && text !== '') content.push({ type: 'text', text })
        const image = part?.image_url?.url ?? part?.image_url
        if (typeof image === 'string' && image !== '') {
          const detail = part?.image_url?.detail
          content.push({
            type: 'image',
            ...(guardedVision ? { forwardImage: true, ...(detail === undefined ? {} : { detail }) } : {}),
            attachment: { attachmentId: `url:${typeof image === 'string' ? image.slice(0, 64) : ''}`, mediaType: 'image/png', bytes: 0, width: 0, height: 0, url: image },
          })
        }
      }
    }
    if (role === 'tool') {
      // A tool message may carry an array of content parts (OpenAI Chat and
      // Responses `function_call_output` both allow it). The shared loop above
      // already projected those into text/image blocks; stringifying the raw
      // array here turned structured results into "[object Object]".
      if (content.length === 0) {
        content.push({ type: 'text', text: typeof row.content === 'string' ? row.content : JSON.stringify(row.content ?? '') })
      }
      out.push({ role: 'tool', content, toolCallId: row.tool_call_id ?? '', source: { kind: 'tool', callId: row.tool_call_id ?? '' } })
      continue
    }
    if (role === 'assistant' && Array.isArray(row.tool_calls)) {
      for (const call of row.tool_calls) {
        content.push({ type: 'tool-call', id: call.id ?? '', name: call.function?.name ?? '', arguments: call.function?.arguments ?? '{}' })
      }
    }
    if (content.length === 0) continue
    out.push({
      role: role === 'developer' ? 'developer' : role === 'system' ? 'system' : role === 'assistant' ? 'assistant' : 'user',
      content,
      ...(role === 'assistant' && typeof row.reasoning_content === 'string'
        ? { reasoning_content: row.reasoning_content }
        : {}),
      ...role === 'assistant' ? { source: { kind: 'model', provider: ROUTE_MAIN, model: String(modelId ?? '') } } : {},
    })
  }
  return out
}

function normaliseResponsesInput(input) {
  if (typeof input === 'string') return [{ role: 'user', content: input }]
  if (!Array.isArray(input)) return []
  return input.map(row => {
    if (typeof row === 'string') return { role: 'user', content: row }
    if (row === null || typeof row !== 'object') return row
    if (row.type === 'function_call') {
      const bare = normalizeToolName(row.name) ?? ''
      const ns = normalizeToolName(row.namespace)
      const name = bare !== '' && ns !== undefined ? flatNamespaceToolName(ns, bare) : (row.name ?? '')
      return { role: 'assistant', content: [], tool_calls: [{ id: row.call_id, function: { name, arguments: row.arguments } }] }
    }
    if (row.type === 'function_call_output') {
      const output = row.output
      // Responses lets `output` be a string or a list of content parts
      // (`input_text`, `input_image`, ...). Keep an array intact so the
      // message projector can read its parts instead of coercing objects.
      return {
        role: 'tool',
        content: typeof output === 'string' || Array.isArray(output)
          ? output
          : output === undefined || output === null ? '' : JSON.stringify(output),
        tool_call_id: row.call_id,
      }
    }
    return row
  })
}

export function foldForwardOutcome(outcome, chunk) {
  switch (chunk.type) {
    case 'text-delta': outcome.text += chunk.text; break
    case 'reasoning-delta': outcome.reasoning = (outcome.reasoning ?? '') + chunk.text; break
    case 'tool-call-delta': {
      let call = outcome.toolCalls.find(candidate => candidate.slot === chunk.index)
      if (call === undefined) { call = { slot: chunk.index, id: chunk.id ?? '', name: chunk.name ?? '', arguments: chunk.argumentsDelta ?? '' }; outcome.toolCalls.push(call) }
      else call.arguments += chunk.argumentsDelta ?? ''
      if (chunk.name) call.name = chunk.name
      if (chunk.id) call.id = chunk.id
      break
    }
    case 'block-end':
      if (chunk.block?.type === 'tool-call') {
        // Match by slot first: the call's deltas were folded under this same
        // block index, and a relayed stream can carry its id late — matching
        // by id alone would miss the slot's entry and fold one call into two.
        // The block-end carries the assembled arguments, so a slot match
        // adopts them; an id match only fills identity fields.
        const bySlot = outcome.toolCalls.find(candidate => candidate.slot === chunk.index)
        if (bySlot !== undefined) {
          if (typeof chunk.block.id === 'string' && chunk.block.id !== '') bySlot.id = chunk.block.id
          if (typeof chunk.block.name === 'string' && chunk.block.name !== '') bySlot.name = chunk.block.name
          if (typeof chunk.block.arguments === 'string') bySlot.arguments = chunk.block.arguments
          break
        }
        const byId = outcome.toolCalls.find(candidate => typeof candidate.id === 'string' && candidate.id !== ''
          && candidate.id === chunk.block.id)
        if (byId === undefined) {
          outcome.toolCalls.push({
            slot: chunk.index,
            id: typeof chunk.block.id === 'string' ? chunk.block.id : '',
            name: typeof chunk.block.name === 'string' ? chunk.block.name : '',
            arguments: typeof chunk.block.arguments === 'string' ? chunk.block.arguments : '',
          })
        }
      }
      break
    case 'usage': outcome.usage = toOpenAiUsage(chunk.usage); break
    case 'finish':
      if (chunk.reason?.kind === 'max-tokens') outcome.truncated = true
      if (chunk.reason?.kind === 'error' || chunk.reason?.kind === 'aborted') {
        outcome.failure = carryFailure(chunk.reason.failure, chunk.reason.kind)
        outcome.error = outcome.failure.message
      }
      break
    default: break
  }
  return outcome
}
