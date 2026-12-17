import { randomUUID } from 'node:crypto'
import { LocalHubError, assertId, assertKeys, isRecord } from '../contracts.mjs'
import { openAiUsage } from './provider.mjs'

const invalid = () => { throw new LocalHubError('LH_INVALID_INPUT', 400) }
const named = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,64}$/.test(value)
function tool(value, call = false) {
  assertKeys(value, call ? ['id', 'type', 'function'] : ['type', 'function'])
  if (value.type !== 'function' || (call && (typeof value.id !== 'string' || value.id.length > 160))) invalid()
  assertKeys(value.function, call ? ['name', 'arguments'] : ['name', 'description', 'parameters', 'strict'])
  if (!named(value.function.name)) invalid()
  if (call) { if (typeof value.function.arguments !== 'string') invalid() }
  else {
    if (value.function.description !== undefined && typeof value.function.description !== 'string') invalid()
    if (value.function.parameters !== undefined && !isRecord(value.function.parameters)) invalid()
    if (value.function.strict !== undefined && typeof value.function.strict !== 'boolean') invalid()
  }
}
export function chatRequest(body) {
  assertKeys(body, ['modelId', 'messages', 'tools', 'maxTokens', 'temperature'])
  const model = assertId(body.modelId)
  if (!Array.isArray(body.messages) || !body.messages.length || body.messages.length > 256) invalid()
  for (const message of body.messages) {
    assertKeys(message, ['role', 'content', 'name', 'tool_call_id', 'tool_calls'])
    if (!['system', 'developer', 'user', 'assistant', 'tool'].includes(message.role)) invalid()
    if (message.name !== undefined && !named(message.name)) invalid()
    if (message.tool_call_id !== undefined && (typeof message.tool_call_id !== 'string' || message.tool_call_id.length > 160)) invalid()
    if (message.role === 'tool' && !message.tool_call_id) invalid()
    if (message.tool_calls !== undefined) {
      if (message.role !== 'assistant' || !Array.isArray(message.tool_calls) || !message.tool_calls.length || message.tool_calls.length > 64) invalid()
      message.tool_calls.forEach(value => tool(value, true))
    }
    if (message.content === null && message.role === 'assistant' && message.tool_calls?.length) continue
    if (typeof message.content === 'string') continue
    if (!Array.isArray(message.content) || !message.content.length || message.content.length > 64) invalid()
    for (const part of message.content) {
      if (!isRecord(part)) invalid()
      if (part.type === 'text') { assertKeys(part, ['type', 'text']); if (typeof part.text !== 'string') invalid() }
      else if (part.type === 'image_url') {
        assertKeys(part, ['type', 'image_url']); assertKeys(part.image_url, ['url', 'detail'])
        if (!/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(part.image_url.url ?? '') || (part.image_url.detail !== undefined && !['auto', 'low', 'high'].includes(part.image_url.detail))) invalid()
      } else invalid()
    }
  }
  if (body.tools !== undefined) {
    if (!Array.isArray(body.tools) || body.tools.length > 64) invalid()
    body.tools.forEach(value => tool(value))
  }
  if (body.maxTokens !== undefined && (!Number.isSafeInteger(body.maxTokens) || body.maxTokens < 1 || body.maxTokens > 32768)) invalid()
  if (body.temperature !== undefined && (!Number.isFinite(body.temperature) || body.temperature < 0 || body.temperature > 2)) invalid()
  return { model, messages: body.messages, stream: true, ...(body.tools !== undefined ? { tools: body.tools } : {}),
    ...(body.maxTokens !== undefined ? { max_tokens: body.maxTokens } : {}), ...(body.temperature !== undefined ? { temperature: body.temperature } : {}) }
}

// Construct the public OpenAI envelope explicitly. Upstream metadata, private
// connection fields and arbitrary extensions must never bypass B0's DTO fence.
function chunk(frame, id, model, created) {
  if (!isRecord(frame) || !Array.isArray(frame.choices) || frame.choices.length > 16) throw new LocalHubError('LH_INTERRUPTED', 502)
  const choices = frame.choices.map((choice, index) => {
    if (!isRecord(choice) || (choice.delta !== undefined && !isRecord(choice.delta))) throw new LocalHubError('LH_INTERRUPTED', 502)
    const delta = {}, source = choice.delta ?? {}
    for (const key of ['content', 'reasoning_content', 'reasoning', 'refusal']) if (typeof source[key] === 'string') delta[key] = source[key]
    if (source.role === 'assistant') delta.role = 'assistant'
    if (source.tool_calls !== undefined) {
      if (!Array.isArray(source.tool_calls) || source.tool_calls.length > 64) throw new LocalHubError('LH_INTERRUPTED', 502)
      delta.tool_calls = source.tool_calls.map((value, i) => {
        if (!isRecord(value)) throw new LocalHubError('LH_INTERRUPTED', 502)
        return { index: Number.isSafeInteger(value.index) && value.index >= 0 ? value.index : i,
          ...(typeof value.id === 'string' ? { id: value.id } : {}), ...(value.type === 'function' ? { type: 'function' } : {}),
          ...(isRecord(value.function) ? { function: Object.fromEntries(['name', 'arguments'].filter(key => typeof value.function[key] === 'string').map(key => [key, value.function[key]])) } : {}) }
      })
    }
    return { index: Number.isSafeInteger(choice.index) && choice.index >= 0 ? choice.index : index, delta,
      finish_reason: ['stop', 'length', 'tool_calls', 'content_filter', 'function_call'].includes(choice.finish_reason) ? choice.finish_reason : null }
  })
  return { id, object: 'chat.completion.chunk', created, model, choices, ...(frame.usage ? { usage: openAiUsage(frame.usage) } : {}) }
}
function drain(res, signal) {
  return new Promise((resolve, reject) => {
    const finish = error => {
      clearTimeout(timer); res.removeListener('drain', ready); res.removeListener('close', closed); res.removeListener('error', closed)
      signal.removeEventListener('abort', closed)
      if (error) reject(error); else resolve()
    }
    const ready = () => finish(), closed = () => finish(new LocalHubError('LH_CANCELLED', 499))
    const timer = setTimeout(() => finish(new LocalHubError('LH_RATE_LIMITED', 429)), 15000)
    timer.unref?.()
    res.once('drain', ready); res.once('close', closed); res.once('error', closed); signal.addEventListener('abort', closed, { once: true })
    if (signal.aborted || res.destroyed) closed()
  })
}

export function createManagementChatRoute(ctx, client) {
  return { method: 'POST', path: '/llm/chat', bodyKeys: ['modelId', 'messages', 'tools', 'maxTokens', 'temperature'], maxBodyBytes: 64 * 1024,
    async handle({ body, res, signal: requestSignal, lang = 'zh' }) {
      const request = chatRequest(body), transport = new AbortController()
      const signal = AbortSignal.any([transport.signal, ...[ctx.signal, requestSignal].filter(Boolean)])
      const id = `chatcmpl-${randomUUID()}`, created = Math.floor(Date.now() / 1000)
      const open = () => {
        if (!res.headersSent) res.writeHead(200, { 'content-type': 'text/event-stream; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
          'referrer-policy': 'no-referrer', 'x-accel-buffering': 'no', 'content-language': lang, 'x-ofm-lang': lang })
      }
      const finish = (event, value) => {
        if (res.destroyed || res.writableEnded) return
        open(); res.end(`event: ${event}\ndata: ${JSON.stringify(value)}\n\ndata: [DONE]\n\n`)
      }
      try {
        signal.throwIfAborted()
        const result = await client.chat(request, async frame => {
          signal.throwIfAborted()
          const data = `data: ${JSON.stringify(chunk(frame, id, request.model, created))}\n\n`
          if (Buffer.byteLength(data) > 256 * 1024) throw new LocalHubError('LH_INTERRUPTED', 502)
          if (res.destroyed || res.writableEnded) { transport.abort(); throw new LocalHubError('LH_CANCELLED', 499) }
          open(); if (!res.write(data)) await drain(res, signal)
        }, { signal })
        signal.throwIfAborted()
        finish('done', { status: 'done', modelId: request.model, usage: result.usage ?? null })
      } catch (error) {
        const cancelled = signal.aborted || error?.code === 'LH_CANCELLED' || error?.name === 'AbortError'
        if (cancelled) finish('cancelled', { status: 'cancelled', error: { code: 'LH_CANCELLED', message: lang === 'en' ? 'Chat cancelled' : '对话已取消' } })
        else if (!res.headersSent) throw error
        else finish('error', { error: { code: error instanceof LocalHubError ? error.code : 'LH_OPERATION_FAILED', message: lang === 'en' ? 'Local chat interrupted' : '本地对话已中断' } })
      }
    } }
}
