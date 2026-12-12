import { LocalHubError, assertId } from '../contracts.mjs'
import { decodeOpenAI } from '../../../src/plugin-platform/adapters/sse.mjs'
import { readStream } from '../../../src/stream.js'
import { localStreamRequest, localUsageFrame } from '../../../src/local-models.js'

const fault = (code = 'LH_OPERATION_FAILED', status = 502) => new LocalHubError(code, status)
const nonnegative = value => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null
export function openAiUsage(value) {
  if (!value || typeof value !== 'object') return null
  return { prompt_tokens: nonnegative(value.prompt_tokens), completion_tokens: nonnegative(value.completion_tokens), total_tokens: nonnegative(value.total_tokens),
    ...(value.prompt_tokens_details ? { prompt_tokens_details: { cached_tokens: nonnegative(value.prompt_tokens_details.cached_tokens) } } : {}),
    ...(value.completion_tokens_details ? { completion_tokens_details: { reasoning_tokens: nonnegative(value.completion_tokens_details.reasoning_tokens) } } : {}) }
}
const modelId = id => assertId(id.startsWith('ofm_local/') ? id.slice(10) : id)
function admit(body, vision) {
  if (!body || typeof body !== 'object' || Array.isArray(body) || Buffer.byteLength(JSON.stringify(body)) > 16 * 1024 ** 2) throw fault('LH_INVALID_INPUT', 400)
  for (const key of ['chat_template', 'chat_template_file', 'tools_file', 'grammar_file', 'lora', 'api_key', 'mmproj', 'model_path']) if (key in body) throw fault('LH_INVALID_INPUT', 400)
  for (const message of body.messages ?? []) {
    if (!Array.isArray(message.content)) continue
    for (const part of message.content) {
      if (part.type === 'image_url') {
        if (!vision) throw fault('LH_NOT_SUPPORTED', 400)
        // Images remain bytes supplied by the caller. No local paths/URLs are
        // fetched by the sidecar, and tools are passed through without execution.
        if (!/^data:image\/(?:png|jpeg|webp);base64,[A-Za-z0-9+/=]+$/.test(part.image_url?.url ?? '')) throw fault('LH_INVALID_INPUT', 400)
      } else if (!['text'].includes(part.type)) throw fault('LH_NOT_SUPPORTED', 400)
    }
  }
}

export function createLocalProviderClient(ctx, router, { requestTimeoutMs = 300000 } = {}) {
  let lastUsage = null
  const handles = id => typeof id === 'string' && id.startsWith('ofm_local/')
  async function wire(path, body, onFrame, options = {}) {
    if (!['/v1/chat/completions', '/v1/completions'].includes(path)) throw fault('LH_NOT_SUPPORTED', 400)
    const id = modelId(body.model)
    const timeout = AbortSignal.timeout(options.timeoutMs ?? requestTimeoutMs)
    const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout
    return router.withModel(id, async (connection, lease) => {
      admit(body, lease.vision)
      if (!ctx.network?.loopbackFetch) throw fault('LH_NOT_READY', 503)
      const request = { ...body, model: id }
      const res = await ctx.network.loopbackFetch(`${connection.baseUrl}${path}`, { method: 'POST', headers: { ...connection.headers, 'content-type': 'application/json', accept: body.stream === false ? 'application/json' : 'text/event-stream' }, body: JSON.stringify(request), redirect: 'error', signal })
      if (!res.ok) { await res.body?.cancel(); throw fault(res.status === 401 ? 'LH_UNAUTHORIZED' : 'LH_OPERATION_FAILED') }
      if (body.stream === false) {
        const json = await res.json(); if (json.error) throw fault()
        lastUsage = openAiUsage(json.usage)
        return json
      }
      if (!res.body || !res.headers.get('content-type')?.includes('text/event-stream')) { await res.body?.cancel(); throw fault() }
      let finished = false, done = false, usage = null
      for await (const frame of decodeOpenAI(res.body, { signal, maxBufferBytes: 1024 * 1024 })) {
        if (frame.data === '[DONE]') { done = true; break }
        let payload
        try { payload = localUsageFrame(JSON.parse(frame.data)) } catch { throw fault() }
        if (payload.error) throw fault()
        if (payload.usage) usage = openAiUsage(payload.usage)
        if (payload.choices?.some(c => c.finish_reason !== null && c.finish_reason !== undefined)) finished = true
        await onFrame?.(payload)
      }
      signal.throwIfAborted()
      if (!finished || !done) throw fault('LH_INTERRUPTED')
      lastUsage = usage
      return { usage, loadMs: lease.loadMs, modelId: id }
    }, { signal })
  }
  const chat = (body, onFrame, options) => wire('/v1/chat/completions', localStreamRequest(body), onFrame, options)
  const completions = (body, onFrame, options) => wire('/v1/completions', localStreamRequest(body), onFrame, options)

  /** Existing forward.js consumes the existing harness block protocol. Reuse
   * src/stream.js rather than inventing Anthropic/Gemini converters here. */
  async function complete(request, onChunk) {
    if (!handles(request.model)) throw fault('LH_NOT_FOUND', 404)
    const chunks = [], waiters = [], transportAbort = new AbortController()
    let end = false, transportError
    const signal = request.signal ? AbortSignal.any([request.signal, transportAbort.signal]) : transportAbort.signal
    const push = value => new Promise((resolve, reject) => {
      if (signal.aborted) { reject(fault('LH_CANCELLED')); return }
      if (waiters.length) { waiters.shift()({ value, done: false }); resolve(); return }
      const abort = () => { reject(fault('LH_CANCELLED')) }
      signal.addEventListener('abort', abort, { once: true })
      chunks.push({ value, ack: () => { signal.removeEventListener('abort', abort); resolve() } })
    })
    const pending = chat({ ...request.openAi, model: request.model, stream: true }, frame => push(JSON.stringify(frame)), { signal })
      .then(() => push('[DONE]')).catch(e => { transportError = e }).finally(() => { end = true; while (waiters.length) waiters.shift()({ done: true }) })
    const lines = { [Symbol.asyncIterator]() { return this }, next() { if (chunks.length) { const item = chunks.shift(); item.ack(); return Promise.resolve({ value: item.value, done: false }) } if (end) return Promise.resolve({ done: true }); return new Promise(r => waiters.push(r)) } }
    let text = '', usage, streamState
    const toolCalls = []
    try {
      for await (const chunk of readStream(lines, 'chat', new Map(), Date.now, { onState: state => { streamState = state } })) {
        onChunk?.(chunk)
        if (chunk.type === 'text-delta') text += chunk.text
        if (chunk.type === 'usage') usage = chunk.usage
        if (chunk.type === 'block-end' && chunk.block?.type === 'tool-call') toolCalls.push(chunk.block)
      }
      await pending; if (transportError) throw transportError
      const observedUsage = usage ?? (streamState?.sawUsage ? streamState.usage : undefined)
      if (observedUsage && !usage) onChunk?.({ type: 'usage', usage: observedUsage })
      return { text, toolCalls, ...(observedUsage ? { usage: observedUsage } : {}), truncated: streamState?.finish === 'length', providerId: 'ofm_local' }
    } finally { transportAbort.abort(); await pending }
  }
  return { handles, chat, completions, complete, usage: () => lastUsage ? structuredClone(lastUsage) : null }
}
