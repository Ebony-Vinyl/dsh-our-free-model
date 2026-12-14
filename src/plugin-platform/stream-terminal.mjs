function record(value) { return value !== null && typeof value === 'object' && !Array.isArray(value) }

export function normalizeFinishReason(value) {
  const reason = String(value ?? '').toLowerCase()
  if (['length', 'max_tokens', 'max_output_tokens', 'max_tokens_reached', 'incomplete'].includes(reason)) return 'length'
  if (['tool_calls', 'tool_use', 'function_call'].includes(reason)) return 'tool_calls'
  return 'stop'
}

export function isContentFilterTerminal(payload, wire, eventName) {
  if (!record(payload)) return false
  if (wire === 'openai-chat') {
    return Array.isArray(payload.choices)
      && payload.choices.some(choice => String(choice?.finish_reason ?? '').toLowerCase() === 'content_filter')
  }
  if (wire !== 'openai-responses') return false
  const type = payload.type ?? eventName
  if (eventName && payload.type && eventName !== payload.type) return false
  const incompleteEvent = type === 'response.incomplete'
    || (type === 'response.done' && payload.response?.status === 'incomplete')
  const response = incompleteEvent ? payload.response
    : payload.object === 'response' && payload.status === 'incomplete' ? payload : null
  return String(response?.incomplete_details?.reason ?? '').toLowerCase() === 'content_filter'
}
