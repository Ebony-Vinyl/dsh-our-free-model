import { reject } from './contracts.mjs'

/** IM's only model entry: no AgentLoop, MCP, filesystem or tool capability. */
export async function* chatOnly(modelPort, { modelId, sessionId, parts, signal, maxOutputTokens = 2048, maxChars = 16000 }) {
  if (!modelPort?.chat) reject('MODEL_UNAVAILABLE')
  signal?.throwIfAborted()
  const stream = await modelPort.chat(Object.freeze({
    modelId, sessionId, messages: [{ role: 'user', parts }], tools: Object.freeze([]), toolChoice: 'none',
    allowTools: false, memoryScope: 'conversation', maxOutputTokens, signal,
  }))
  if (!stream?.[Symbol.asyncIterator]) reject('MODEL_UNAVAILABLE')
  let length = 0
  for await (const item of stream) {
    signal?.throwIfAborted()
    if (item?.tool_calls || item?.toolCalls || ['tool_call', 'tool-call', 'tool_use', 'function_call'].includes(item?.type)
      || item?.choices?.some(choice => choice.delta?.tool_calls || choice.message?.tool_calls)) reject('MODEL_TOOLS')
    const text = typeof item === 'string' ? item : item?.type === 'text' || item?.type === 'text-delta' ? item.text ?? item.delta : undefined
    if (typeof text !== 'string') { if (item?.type === 'done') continue; reject('MODEL_UNAVAILABLE') }
    const remaining = maxChars - length
    if (remaining <= 0) { yield '\n[Response truncated by the conversation limit.]'; break }
    yield text.slice(0, remaining)
    length += text.length
    if (length > maxChars) { yield '\n[Response truncated by the conversation limit.]'; break }
  }
}
