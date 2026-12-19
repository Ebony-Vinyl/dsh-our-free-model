import { fail } from './errors.mjs'

const integer = value => Number.isSafeInteger(value) && value >= 0
const metrics = ['input_tokens', 'output_tokens', 'total_tokens', 'cache_read_tokens', 'cache_write_tokens', 'reasoning_tokens']

/** Provider counts are observations, never estimates or inferred zeroes. */
export class WireDecoder {
  constructor(wire, accountRef, { now = Date.now, maxTools = 1024 } = {}) {
    if (!['openai-chat', 'openai-responses', 'anthropic-messages', 'gemini', 'v0-private-chat/1', 'json'].includes(wire)) fail('WIRE_NOT_READY')
    Object.assign(this, { wire, accountRef, now, maxTools })
    this.finished = false; this.counts = new Map(); this.tools = new Map()
  }
  usage(values) {
    for (const [key, value] of Object.entries(values)) {
      if (value === undefined || value === null) continue
      if (!integer(value)) fail('INVALID_USAGE')
      this.counts.set(key, value)
    }
    return { type: 'usage', usage: {
      accountRef: this.accountRef, fetchedAt: this.now(), state: this.counts.size ? 'known' : 'unknown',
      windows: metrics.map(id => ({ id, state: this.counts.has(id) ? 'known' : 'unknown', unit: 'tokens', used: this.counts.get(id) ?? null, limit: null, remaining: null, resetsAt: null })),
      plan: null, credits: null, calls: null,
    } }
  }
  finish(reason) {
    if (typeof reason !== 'string' || !reason) fail('INVALID_FINISH')
    if (this.finished) return []
    this.finished = true
    return [{ type: 'finish', reason }]
  }
  text(type, text, index = 0) {
    if (text === undefined || text === null || text === '') return []
    if (this.finished) fail('DATA_AFTER_FINISH')
    if (typeof text !== 'string') fail('INVALID_DELTA')
    return [{ type, payload: { text, index } }]
  }
  tool(key, fields) {
    if (this.finished) fail('DATA_AFTER_FINISH')
    if (!(integer(key) || (typeof key === 'string' && key && key.length <= 256))) fail('TOOL_IDENTITY_MISSING')
    for (const name of ['name', 'nameFragment', 'fragment']) if (fields[name] !== undefined && typeof fields[name] !== 'string') fail('INVALID_DELTA')
    const previous = this.tools.get(key) ?? {}
    if (!this.tools.has(key) && this.tools.size >= this.maxTools) fail('TOO_MANY_TOOLS')
    if (fields.toolId !== undefined) {
      if (typeof fields.toolId !== 'string' || !fields.toolId || fields.toolId.length > 256 || (previous.toolId && previous.toolId !== fields.toolId)) fail('INVALID_TOOL_ID')
      previous.toolId = fields.toolId
    }
    this.tools.set(key, previous)
    return { type: 'tool-call', payload: { index: key, ...previous, ...fields } }
  }
  feed(payload, eventName) {
    if (payload === '[DONE]') {
      if (this.wire !== 'openai-chat') fail('INVALID_TERMINATOR')
      return this.finish('done')
    }
    if (this.wire === 'json') {
      if (payload?.error) fail('UPSTREAM_ERROR')
      return [{ type: 'progress', payload: { kind: 'json', value: payload } }]
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) fail('INVALID_PROTOCOL_FRAME')
    if (payload.error || payload.type === 'error' || payload.type === 'response.failed' || payload.response?.status === 'failed') fail('UPSTREAM_ERROR')
    if (this.wire === 'v0-private-chat/1') {
      if (typeof payload.id !== 'string' || !payload.id.trim() || !Array.isArray(payload.messages)) fail('INVALID_PROTOCOL_FRAME')
      const answer = payload.messages.findLast(message => message?.role === 'assistant')
      if (!answer || typeof answer.content !== 'string' || !answer.content.trim()) fail('INVALID_PROTOCOL_FRAME')
      if (answer.finishReason !== 'stop' && answer.finishReason !== 'length') fail('INVALID_FINISH')
      return [...this.text('text', answer.content), ...this.finish(answer.finishReason)]
    }
    const out = []
    if (this.wire === 'openai-chat') {
      if (payload.usage) out.push(this.usage({ input_tokens: payload.usage.prompt_tokens, output_tokens: payload.usage.completion_tokens, total_tokens: payload.usage.total_tokens, cache_read_tokens: payload.usage.prompt_tokens_details?.cached_tokens, reasoning_tokens: payload.usage.completion_tokens_details?.reasoning_tokens }))
      if (payload.choices !== undefined && !Array.isArray(payload.choices)) fail('INVALID_PROTOCOL_FRAME')
      if ((payload.choices?.length ?? 0) > 1) fail('MULTIPLE_CHOICES_NOT_READY')
      for (const choice of payload.choices ?? []) {
        const delta = choice.delta ?? choice.message ?? {}, index = choice.index ?? 0
        const thought = ['reasoning', 'reasoning_content', 'reasoning_text', 'thinking'].map(field => delta[field]).find(value => typeof value === 'string' && value)
        out.push(...this.text('reasoning', thought, index), ...this.text('text', delta.content, index), ...this.text('text', delta.refusal, index))
        for (const call of delta.tool_calls ?? []) {
          const key = call.index ?? call.id
          if (key === undefined) fail('TOOL_IDENTITY_MISSING')
          const fields = { ...(call.id === undefined ? {} : { toolId: call.id }) }
          if (call.function?.name !== undefined) {
            if (typeof call.function.name !== 'string') fail('INVALID_DELTA')
            fields.nameFragment = call.function.name
          }
          if (call.function?.arguments !== undefined) {
            if (typeof call.function.arguments !== 'string') fail('INVALID_DELTA')
            fields.fragment = call.function.arguments
          }
          out.push(this.tool(key, fields))
        }
        if (choice.finish_reason !== undefined && choice.finish_reason !== null) out.push(...this.finish(choice.finish_reason))
      }
      return out
    }
    if (this.wire === 'anthropic-messages') {
      const type = payload.type ?? eventName
      if (eventName && payload.type && eventName !== payload.type) fail('EVENT_TYPE_MISMATCH')
      if (type === 'message') {
        if (payload.usage) out.push(this.usage({ input_tokens: payload.usage.input_tokens, output_tokens: payload.usage.output_tokens, cache_read_tokens: payload.usage.cache_read_input_tokens, cache_write_tokens: payload.usage.cache_creation_input_tokens }))
        for (const [index, block] of (payload.content ?? []).entries()) {
          if (block.type === 'text') out.push(...this.text('text', block.text, index))
          else if (block.type === 'thinking') out.push(...this.text('reasoning', block.thinking, index))
          else if (block.type === 'tool_use') out.push(this.tool(index, { toolId: block.id, name: block.name, arguments: block.input }))
        }
        if (payload.stop_reason) out.push(...this.finish(payload.stop_reason))
      }
      if (type === 'message_start' && payload.message?.usage) out.push(this.usage({ input_tokens: payload.message.usage.input_tokens, output_tokens: payload.message.usage.output_tokens, cache_read_tokens: payload.message.usage.cache_read_input_tokens, cache_write_tokens: payload.message.usage.cache_creation_input_tokens }))
      if (type === 'content_block_start') {
        const block = payload.content_block
        if (block?.type === 'tool_use') out.push(this.tool(payload.index, { toolId: block.id, name: block.name, ...(block.input && Object.keys(block.input).length ? { arguments: block.input } : {}) }))
        else if (block?.type === 'text') out.push(...this.text('text', block.text, payload.index))
        else if (block?.type === 'thinking') out.push(...this.text('reasoning', block.thinking, payload.index))
      }
      if (type === 'content_block_delta') {
        const delta = payload.delta
        if (delta?.type === 'text_delta') out.push(...this.text('text', delta.text, payload.index))
        else if (delta?.type === 'thinking_delta') out.push(...this.text('reasoning', delta.thinking, payload.index))
        else if (delta?.type === 'input_json_delta') out.push(this.tool(payload.index, { fragment: delta.partial_json }))
      }
      if (type === 'message_delta') {
        if (payload.usage) out.push(this.usage({
          input_tokens: payload.usage.input_tokens,
          output_tokens: payload.usage.output_tokens,
          cache_read_tokens: payload.usage.cache_read_input_tokens,
          cache_write_tokens: payload.usage.cache_creation_input_tokens,
        }))
        if (payload.delta?.stop_reason) out.push(...this.finish(payload.delta.stop_reason))
      }
      if (type === 'message_stop') out.push(...this.finish('message_stop'))
      return out
    }
    if (this.wire === 'openai-responses') {
      const type = payload.type ?? eventName
      if (eventName && payload.type && eventName !== payload.type) fail('EVENT_TYPE_MISMATCH')
      if (payload.object === 'response' && !type) {
        for (const [index, item] of (payload.output ?? []).entries()) {
          if (item.type === 'function_call') out.push(this.tool(index, { ...(item.call_id || item.id ? { toolId: item.call_id ?? item.id } : {}), name: item.name, fragment: item.arguments }))
          else if (item.type === 'message') for (const part of item.content ?? []) {
            if (part.type === 'output_text') out.push(...this.text('text', part.text, index))
            else if (part.type === 'refusal') out.push(...this.text('text', part.refusal, index))
          }
          else if (item.type === 'reasoning') for (const part of item.summary ?? []) out.push(...this.text('reasoning', part.text, index))
        }
        if (payload.usage) out.push(this.usage({ input_tokens: payload.usage.input_tokens, output_tokens: payload.usage.output_tokens, total_tokens: payload.usage.total_tokens }))
        if (['completed', 'incomplete'].includes(payload.status)) out.push(...this.finish(payload.incomplete_details?.reason ?? payload.status))
      }
      if (type === 'response.output_item.added' && payload.item?.type === 'function_call') out.push(this.tool(payload.output_index, { ...(payload.item.call_id || payload.item.id ? { toolId: payload.item.call_id ?? payload.item.id } : {}), name: payload.item.name }))
      if (['response.output_text.delta', 'response.refusal.delta'].includes(type)) out.push(...this.text('text', payload.delta, payload.output_index))
      if (['response.reasoning_summary_text.delta', 'response.output_reasoning.text.delta'].includes(type)) out.push(...this.text('reasoning', payload.delta, payload.output_index))
      if (type === 'response.function_call_arguments.delta') out.push(this.tool(payload.output_index, { fragment: payload.delta }))
      if (['response.completed', 'response.incomplete', 'response.done'].includes(type)) {
        const response = payload.response
        if (response?.usage) out.push(this.usage({ input_tokens: response.usage.input_tokens, output_tokens: response.usage.output_tokens, total_tokens: response.usage.total_tokens, cache_read_tokens: response.usage.input_tokens_details?.cached_tokens, reasoning_tokens: response.usage.output_tokens_details?.reasoning_tokens }))
        out.push(...this.finish(response?.incomplete_details?.reason ?? response?.status ?? type))
      }
      return out
    }
    if (payload.usageMetadata) out.push(this.usage({ input_tokens: payload.usageMetadata.promptTokenCount, output_tokens: payload.usageMetadata.candidatesTokenCount, total_tokens: payload.usageMetadata.totalTokenCount, cache_read_tokens: payload.usageMetadata.cachedContentTokenCount, reasoning_tokens: payload.usageMetadata.thoughtsTokenCount }))
    if (payload.promptFeedback?.blockReason) fail('CONTENT_BLOCKED')
    if ((payload.candidates?.length ?? 0) > 1) fail('MULTIPLE_CHOICES_NOT_READY')
    for (const candidate of payload.candidates ?? []) {
      for (const [index, part] of (candidate.content?.parts ?? []).entries()) {
        out.push(...this.text(part.thought ? 'reasoning' : 'text', part.text, index))
        if (part.functionCall) out.push(this.tool(`${candidate.index ?? 0}:${index}`, { ...(part.functionCall.id ? { toolId: part.functionCall.id } : {}), name: part.functionCall.name, arguments: part.functionCall.args }))
      }
      if (candidate.finishReason) out.push(...this.finish(candidate.finishReason))
    }
    return out
  }
  end() { if (this.wire !== 'json' && !this.finished) fail('TRUNCATED_STREAM', { retryable: true }) }
}
