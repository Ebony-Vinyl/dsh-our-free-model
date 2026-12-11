import { LocalHubError } from '../contracts.mjs'

const invalid = () => { throw new LocalHubError('LH_INVALID_INPUT', 400) }
const unsupported = () => { throw new LocalHubError('LH_NOT_SUPPORTED', 400) }
export function keepAliveMillis(value) {
  if (value === undefined) return 300000
  if (typeof value === 'number' && Number.isFinite(value) && value >= -1 && value <= 86400) return value < 0 ? -1 : value * 1000
  const m = /^(\d+(?:\.\d+)?)(ms|s|m|h)$/.exec(value)
  if (!m) invalid()
  const n = Number(m[1]) * { ms: 1, s: 1000, m: 60000, h: 3600000 }[m[2]]
  if (n > 86400000) invalid()
  return n
}
const publicModel = m => ({ name: m.id, model: m.id, modified_at: m.modifiedAt ?? null, size: m.size ?? null, digest: m.sha256 ?? null,
  details: { format: 'gguf', family: m.family ?? null, parameter_size: m.parameterSize ?? null, quantization_level: m.quant ?? null } })
function optionsFor(body, model) {
  const o = body.options ?? {}
  const allowed = ['temperature', 'top_p', 'top_k', 'seed', 'num_predict', 'stop', 'repeat_penalty', 'num_ctx']
  if (typeof o !== 'object' || Array.isArray(o) || Object.keys(o).some(k => !allowed.includes(k))) unsupported()
  if (o.num_ctx !== undefined && o.num_ctx !== model.context) unsupported()
  return Object.fromEntries(Object.entries({ temperature: o.temperature, top_p: o.top_p, top_k: o.top_k, seed: o.seed, max_tokens: o.num_predict, stop: o.stop, repeat_penalty: o.repeat_penalty }).filter(([, v]) => v !== undefined))
}
function responseFormat(format) {
  if (format === undefined) return undefined
  if (format === 'json') return { type: 'json_object' }
  if (format && typeof format === 'object' && !Array.isArray(format)) return { type: 'json_schema', json_schema: { name: 'response', schema: format } }
  invalid()
}
function imageParts(content, images) {
  if (!images) return content
  if (!Array.isArray(images) || images.length > 4 || images.some(i => typeof i !== 'string' || !/^[A-Za-z0-9+/=]+$/.test(i))) invalid()
  return [{ type: 'text', text: content ?? '' }, ...images.map(data => ({ type: 'image_url', image_url: { url: `data:image/png;base64,${data}` } }))]
}
/** Proposal for B0's existing gateway. This module opens no listener and exposes
 * no management authority. onData receives NDJSON objects, never SSE. */
export function createOllamaFacade({ router, client, listModels, getModel, now = () => performance.now() }) {
  async function request({ method, path, body = {}, signal, onData }) {
    if (path === '/api/pull') return { status: 501, body: { error: 'OFM Local: install models from the Local Studio Models page; /api/pull is unsupported.' } }
    if (path === '/api/tags' && method === 'GET') return { status: 200, body: { models: (await listModels()).filter(m => m.installed === true).map(publicModel) } }
    if (path === '/api/ps' && method === 'GET') {
      const s = router.snapshot(), models = await listModels()
      const active = models.find(m => m.id === s.modelId)
      return { status: 200, body: { models: active ? [{ ...publicModel(active), expires_at: s.expiresAt, size_vram: active.observedVramBytes ?? null, context_length: active.context ?? null }] : [] } }
    }
    if (method !== 'POST' || !['/api/show', '/api/chat', '/api/generate'].includes(path)) return { status: 404, body: { error: 'OFM Local: unsupported Ollama compatibility route.' } }
    const id = body.model
    if (typeof id !== 'string') invalid()
    const model = await getModel(id)
    if (!model || model.installed !== true) throw new LocalHubError('LH_NOT_FOUND', 404)
    if (path === '/api/show') return { status: 200, body: { license: model.weightLicense ?? 'unknown', details: publicModel(model).details,
      model_info: { 'general.architecture': model.family ?? null, context_length: model.context ?? null }, capabilities: model.verifiedCapabilities ?? [], template: model.template ?? null } }
    const keepAlive = keepAliveMillis(body.keep_alive)
    if (path === '/api/generate' && !body.prompt && keepAlive === 0) {
      await router.unload(id, { signal }); return { status: 200, body: { model: id, response: '', done: true, done_reason: 'unload' } }
    }
    if (body.template !== undefined || body.suffix !== undefined || body.context !== undefined) unsupported()
    if (body.think !== undefined && !model.thinkingPassthrough) unsupported()
    const promptMessages = path === '/api/chat' ? body.messages : [{ ...(body.system ? { role: 'system', content: body.system } : { role: 'user', content: '' }) }, { role: 'user', content: body.prompt ?? '', images: body.images }].filter(m => m.content || m.images)
    if (!Array.isArray(promptMessages)) invalid()
    const messages = promptMessages.map(m => ({ ...m, content: imageParts(m.content, m.images), images: undefined,
      ...(m.tool_calls ? { tool_calls: m.tool_calls.map((call, index) => ({ id: call.id ?? `ollama_${index}`, type: 'function', function: { name: call.function?.name, arguments: typeof call.function?.arguments === 'string' ? call.function.arguments : JSON.stringify(call.function?.arguments ?? {}) } })) } : {}) }))
    const started = now(), openAi = { model: id, messages, ...optionsFor(body, model), ...(body.tools ? { tools: body.tools } : {}), ...(body.think !== undefined ? { think: body.think } : {}), ...(body.format ? { response_format: responseFormat(body.format) } : {}) }
    const raw = path === '/api/generate' && body.raw === true
    if (raw && (body.images?.length || body.tools?.length)) unsupported()
    let text = '', thinking = '', finish = 'stop', usage = null, loadMs = null
    const calls = new Map()
    const created = () => new Date().toISOString()
    const toolCalls = () => [...calls.values()].map(call => {
      let args; try { args = JSON.parse(call.arguments || '{}') } catch { throw new LocalHubError('LH_INTERRUPTED', 502) }
      return { function: { name: call.name, arguments: args } }
    })
    const terminal = () => ({ model: id, created_at: created(), done: true, done_reason: finish, total_duration: Math.round((now() - started) * 1e6),
      ...(loadMs === null ? {} : { load_duration: Math.round(loadMs * 1e6) }),
      ...(usage?.prompt_tokens === null || usage?.prompt_tokens === undefined ? {} : { prompt_eval_count: usage.prompt_tokens }),
      ...(usage?.completion_tokens === null || usage?.completion_tokens === undefined ? {} : { eval_count: usage.completion_tokens }) })
    const run = raw ? client.completions : client.chat
    if (body.stream === false) {
      const result = await run({ ...openAi, ...(raw ? { messages: undefined, prompt: body.prompt } : {}), stream: false }, null, { signal })
      const c = result.choices?.[0]; text = c?.message?.content ?? c?.text ?? ''; thinking = c?.message?.reasoning_content ?? ''; usage = result.usage
      finish = c?.finish_reason ?? 'stop'
      for (const [i, t] of (c?.message?.tool_calls ?? []).entries()) calls.set(i, { name: t.function?.name ?? '', arguments: t.function?.arguments ?? '{}' })
      router.setKeepAlive(id, keepAlive)
      return { status: 200, body: { ...terminal(), ...(path === '/api/chat' ? { message: { role: 'assistant', content: text, ...(thinking ? { thinking } : {}), ...(calls.size ? { tool_calls: toolCalls() } : {}) } } : { response: text }) } }
    }
    if (typeof onData !== 'function') invalid()
    const result = await run({ ...openAi, ...(raw ? { messages: undefined, prompt: body.prompt } : {}), stream: true }, async frame => {
      if (frame.usage) usage = frame.usage
      const choice = frame.choices?.[0], delta = choice?.delta ?? {}
      const content = delta.content ?? choice?.text ?? '', reason = delta.reasoning_content ?? delta.reasoning ?? ''
      if (choice?.finish_reason) finish = choice.finish_reason
      for (const call of delta.tool_calls ?? []) {
        const existing = calls.get(call.index ?? 0) ?? { name: '', arguments: '' }
        existing.name += call.function?.name ?? ''; existing.arguments += call.function?.arguments ?? ''; calls.set(call.index ?? 0, existing)
      }
      if (content || reason) await onData({ model: id, created_at: created(), done: false, ...(path === '/api/chat' ? { message: { role: 'assistant', content, ...(reason ? { thinking: reason } : {}) } } : { response: content }) })
    }, { signal })
    loadMs = result.loadMs ?? null; router.setKeepAlive(id, keepAlive)
    await onData({ ...terminal(), ...(path === '/api/chat' ? { message: { role: 'assistant', content: '', ...(calls.size ? { tool_calls: toolCalls() } : {}) } } : { response: '' }) })
    return { status: 200, streamed: true }
  }
  return { request }
}
