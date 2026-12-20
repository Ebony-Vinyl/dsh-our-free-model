import { LocalHubError } from '../contracts.mjs'
import { MAX_OUTPUT_BYTES } from './constants.mjs'
import { compileExpression, evaluateValue, renderObject, renderTemplate } from './expression.mjs'
import { runWorkflowCode } from './sandbox.mjs'
import { createResearchFetcher } from '../research/fetch.mjs'
import { createWebSearchPort } from '../shared/web-search.mjs'

const fail = (code, status, reason) => { throw new LocalHubError(code, status, undefined, reason ? { reason } : undefined) }
const clone = value => value === undefined ? undefined : JSON.parse(JSON.stringify(value))

const BUILTIN_TOOLS = Object.freeze({
  web_search: {
    name: 'web_search', description: 'Search the public web and return result titles and links.',
    inputSchema: { type: 'object', properties: { query: { type: 'string', description: 'Search query' } }, required: ['query'], additionalProperties: false },
  },
  calculator: {
    name: 'calculator', description: 'Evaluate a safe arithmetic expression.',
    inputSchema: { type: 'object', properties: { expression: { type: 'string' } }, required: ['expression'], additionalProperties: false },
  },
  memory_search: {
    name: 'memory_search', description: 'Search saved OFM memories.',
    inputSchema: { type: 'object', properties: { query: { type: 'string' }, topK: { type: 'number' } }, required: ['query'], additionalProperties: false },
  },
  memory_save: {
    name: 'memory_save', description: 'Save a durable fact, preference, decision or procedure to OFM memory.',
    inputSchema: { type: 'object', properties: { text: { type: 'string' }, kind: { type: 'string' }, scope: { type: 'string' }, tags: { type: 'array', items: { type: 'string' } } }, required: ['text'], additionalProperties: false },
  },
  time_now: {
    name: 'time_now', description: 'Return the current local ISO timestamp.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
})

function parseJsonLoose(text) {
  if (typeof text !== 'string') return null
  const trimmed = text.trim()
  const fenced = /^```(?:json)?\s*\n?([\s\S]*?)\n?```$/i.exec(trimmed)
  for (const candidate of fenced ? [fenced[1].trim(), trimmed] : [trimmed]) {
    try { return JSON.parse(candidate) } catch {}
    const start = candidate.indexOf('{'), end = candidate.lastIndexOf('}')
    if (start >= 0 && end > start) { try { return JSON.parse(candidate.slice(start, end + 1)) } catch {} }
  }
  return null
}

function htmlToText(html) {
  return String(html ?? '')
    .replace(/<script\b[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style\b[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<\/?(?:p|div|br|li|tr|h[1-6]|section|article)[^>]*>/gi, '\n')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/g, ' ').replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
    .replace(/[ \t]+/g, ' ').replace(/\n\s*\n+/g, '\n\n').trim()
}

function textOf(value) {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return ''
  if (typeof value === 'object') {
    if (typeof value.text === 'string') return value.text
    if (typeof value.answer === 'string') return value.answer
    if (typeof value.content === 'string') return value.content
    try { return JSON.stringify(value) } catch { return '' }
  }
  return String(value)
}

const USAGE_KEYS = [
  'prompt_tokens', 'completion_tokens', 'total_tokens', 'input_tokens', 'output_tokens',
  'reasoning_tokens', 'reasoning_output_tokens', 'cache_read_input_tokens', 'cache_write_input_tokens', 'cached_input_tokens',
]
const HINT_KEYS = ['description', 'command', 'cmd', 'path', 'filePath', 'file', 'query', 'url', 'target', 'expression']

function usageAdd(total, usage) {
  if (!usage || typeof usage !== 'object') return total
  const next = { ...(total ?? {}) }
  for (const [key, value] of Object.entries(usage)) {
    if (USAGE_KEYS.includes(key) && Number.isSafeInteger(value) && value >= 0) {
      next[key] = (next[key] ?? 0) + value
    }
  }
  return Object.keys(next).length ? next : total
}

function collapseText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim()
}

function filenameOf(value) {
  const parts = String(value ?? '').split(/[\\/]/).filter(Boolean)
  return parts.at(-1) ?? ''
}

function clipHint(value, limit = 80) {
  const text = collapseText(value)
  return text.length > limit ? `${text.slice(0, limit - 1)}…` : text
}

/** One short, safe label for a tool call. Never reads headers, env, tokens or full payloads. */
export function toolHint(name, input) {
  let args = input
  if (typeof args === 'string') {
    const trimmed = args.trim()
    if (!trimmed) return ''
    try {
      const parsed = JSON.parse(trimmed)
      args = parsed && typeof parsed === 'object' ? parsed : trimmed
    } catch {
      args = trimmed
    }
  }
  const tool = String(name ?? '').toLowerCase()
  if (/patch|edit|write/.test(tool)) {
    const patch = typeof args === 'string' ? args
      : typeof args?.input === 'string' ? args.input
        : typeof args?.patch === 'string' ? args.patch
          : typeof args?.patchText === 'string' ? args.patchText
            : ''
    const file = /^\*\*\*\s+(?:Add|Update|Delete) File:\s*(.+)$/m.exec(patch)?.[1]
    if (file) return clipHint(filenameOf(file.trim()))
  }
  if (typeof args === 'string') return clipHint(args)
  if (!args || typeof args !== 'object') return ''
  for (const key of HINT_KEYS) {
    const value = args[key]
    if (typeof value !== 'string' || !value.trim()) continue
    if (key === 'path' || key === 'filePath' || key === 'file') return clipHint(filenameOf(value))
    if (key === 'url') {
      const cleaned = collapseText(value).split(/[?#]/)[0]
      try {
        const url = new URL(cleaned)
        return clipHint(`${url.origin}${url.pathname}`)
      } catch {
        return clipHint(cleaned)
      }
    }
    return clipHint(value)
  }
  return ''
}

function boundedJson(value, maxBytes = MAX_OUTPUT_BYTES) {
  let encoded
  try { encoded = JSON.stringify(value ?? null) } catch { fail('LH_PUBLIC_DATA_UNSAFE', 500) }
  if (encoded.length <= maxBytes) return JSON.parse(encoded)
  const truncated = encoded.slice(0, maxBytes - 128)
  return { truncated: true, preview: truncated }
}

export function createWorkflowExecutors(ctx, options = {}) {
  const services = new Map(Object.entries(options.services ?? {}))
  const service = name => services.get(name) ?? ctx.shared?.get?.(name) ?? null
  const fetchPage = options.fetchPage ?? createResearchFetcher({ allowPublicHosts: true })
  const webSearch = options.webSearch ?? createWebSearchPort()
  let toolCache = null

  function chatPort() {
    if (typeof options.chat === 'function') return options.chat
    const runtime = ctx.providers?.runtime
    if (typeof runtime?.chat === 'function') return runtime.chat
    if (typeof ctx.providers?.chat === 'function') return async request => normalizeChat(await ctx.providers.chat(request))
    fail('LH_NOT_READY', 503, 'MODEL_RUNTIME_UNAVAILABLE')
  }

  async function modelsPort() {
    if (typeof options.models === 'function') return options.models()
    if (typeof ctx.providers?.runtime?.models === 'function') return ctx.providers.runtime.models()
    return []
  }

  function normalizeChat(result) {
    if (typeof result === 'string') return { text: result }
    if (!result || typeof result !== 'object') return { text: '' }
    return {
      text: typeof result.text === 'string' ? result.text : typeof result.answer === 'string' ? result.answer
        : typeof result.choices?.[0]?.message?.content === 'string' ? result.choices[0].message.content : '',
      ...(typeof result.reasoning === 'string' && result.reasoning ? { reasoning: result.reasoning } : {}),
      ...(Array.isArray(result.toolCalls) ? { toolCalls: result.toolCalls } : {}),
      ...(result.usage && typeof result.usage === 'object' ? { usage: result.usage } : {}),
    }
  }

  async function chat(request, onChunk) {
    if (!request.model) fail('LH_INVALID_INPUT', 400, 'MODEL_REQUIRED')
    const call = chatPort()
    let result
    try {
      result = await call({
        model: request.model,
        messages: request.messages,
        ...(request.tools?.length ? { tools: request.tools } : {}),
        ...(request.toolChoice !== undefined ? { toolChoice: request.toolChoice } : {}),
        ...(request.temperature !== undefined ? { temperature: request.temperature } : {}),
        ...(request.maxTokens !== undefined ? { maxTokens: request.maxTokens } : {}),
        ...(request.reasoningEffort !== undefined ? { reasoningEffort: request.reasoningEffort } : {}),
        ...(request.json ? { responseFormat: 'json' } : {}),
        signal: request.signal,
      }, onChunk)
    } catch (error) {
      if (error instanceof LocalHubError) throw error
      if (request.signal?.aborted || error?.name === 'AbortError' || error?.code === 'LH_CANCELLED') fail('LH_CANCELLED', 499)
      fail('LH_OPERATION_FAILED', 502, 'MODEL_FAILED')
    }
    const normalized = normalizeChat(result)
    if (normalized.text.length > 1024 * 1024) fail('LH_BODY_TOO_LARGE', 413, 'MODEL_OUTPUT_TOO_LARGE')
    return normalized
  }

  async function toolCatalog() {
    if (toolCache) return toolCache
    const list = new Map(Object.entries(BUILTIN_TOOLS))
    const host = ctx.providers?.tools
    if (typeof host?.list === 'function') {
      try {
        const rows = await host.list()
        for (const row of Array.isArray(rows) ? rows : []) {
          if (!row || typeof row.name !== 'string' || !row.name || list.has(row.name)) continue
          list.set(row.name, {
            name: row.name, description: typeof row.description === 'string' ? row.description.slice(0, 1000) : '',
            inputSchema: row.inputSchema && typeof row.inputSchema === 'object' ? row.inputSchema : { type: 'object', properties: {} },
          })
        }
      } catch { /* External tool discovery is optional. */ }
    }
    toolCache = list
    return list
  }

  async function callTool(name, input, { signal, timeoutMs } = {}) {
    if (typeof name !== 'string' || !name || name.length > 160) fail('LH_INVALID_INPUT', 400, 'TOOL_NAME')
    if (name === 'time_now') return { isError: false, result: { now: new Date(ctx.clock?.() ?? Date.now()).toISOString() } }
    if (name === 'calculator') {
      const expression = typeof input === 'string' ? input : input?.expression
      try { return { isError: false, result: { value: evaluateValue(String(expression ?? ''), {}) } } }
      catch { return { isError: true, error: { code: 'CALC_INVALID', message: 'Invalid arithmetic expression.' } } }
    }
    if (name === 'web_search') {
      const query = typeof input === 'string' ? input : input?.query
      try { return { isError: false, result: { results: await webSearch({ query, signal }) } } }
      catch { return { isError: true, error: { code: 'SEARCH_FAILED', message: 'Web search failed.' } } }
    }
    if (name === 'memory_search') {
      const memory = service('memory')
      if (!memory?.search) return { isError: true, error: { code: 'MEMORY_UNAVAILABLE', message: 'Memory service is not available.' } }
      try { return { isError: false, result: await memory.search({ query: String(input?.query ?? ''), topK: input?.topK }, { signal }) } }
      catch { return { isError: true, error: { code: 'MEMORY_FAILED', message: 'Memory search failed.' } } }
    }
    if (name === 'memory_save') {
      const memory = service('memory')
      if (!memory?.save) return { isError: true, error: { code: 'MEMORY_UNAVAILABLE', message: 'Memory service is not available.' } }
      try {
        return { isError: false, result: await memory.save({
          text: String(input?.text ?? ''), kind: input?.kind ?? 'fact', scope: input?.scope ?? 'global',
          tags: Array.isArray(input?.tags) ? input.tags : [], source: { type: 'workflow', ref: 'agent-tool' },
        }, { signal }) }
      } catch { return { isError: true, error: { code: 'MEMORY_FAILED', message: 'Memory save failed.' } } }
    }
    const host = ctx.providers?.tools
    if (typeof host?.call !== 'function') return { isError: true, error: { code: 'TOOL_UNAVAILABLE', message: 'Tool execution is not available.' } }
    try {
      const result = await host.call({ name, input: input ?? {}, signal, timeoutMs })
      if (result && typeof result === 'object' && typeof result.isError === 'boolean') return result
      return { isError: false, result: result ?? null }
    } catch (error) {
      if (signal?.aborted) fail('LH_CANCELLED', 499)
      return { isError: true, error: { code: 'TOOL_FAILED', message: 'Tool execution failed.' } }
    }
  }

  function contextFor(input, context = {}) {
    return {
      ...(context.vars ?? {}),
      ...(context.steps ?? {}),
      input,
      vars: context.vars ?? {},
      node: context.node ?? {},
      ...(context.loop ? { loop: context.loop } : {}),
    }
  }

  function render(value, input, context) {
    return renderObject(value, contextFor(input, context))
  }

  async function executeCode(node, input, context, { signal } = {}) {
    const renderedInput = node.config.input === undefined ? input : render(node.config.input, input, context)
    const outcome = await runWorkflowCode({
      code: node.config.code ?? '', input: renderedInput, vars: context.vars ?? {}, steps: context.steps ?? null,
      timeoutMs: node.config.timeoutMs, signal,
    })
    return { result: outcome.result, logs: outcome.logs }
  }

  async function executeAgent(node, input, context, { signal, onDelta, onActivity } = {}) {
    const prompt = render(node.config.prompt ?? '{{ input | json }}', input, context)
    const system = render(node.config.system ?? '', input, context)
    const modelName = node.config.model || context.defaultModel || ''
    const selected = Array.isArray(node.config.tools) ? node.config.tools : []
    const catalog = await toolCatalog()
    const tools = []
    const available = new Map()
    for (const name of selected) {
      const definition = catalog.get(name)
      if (!definition) fail('LH_INVALID_INPUT', 400, 'WORKFLOW_TOOL_UNAVAILABLE')
      available.set(name, definition)
      tools.push({
        type: 'function', function: {
          name, description: definition.description || name,
          parameters: definition.inputSchema || { type: 'object', properties: {} },
        },
      })
    }
    const messages = [
      ...(system ? [{ role: 'system', content: String(system) }] : []),
      { role: 'user', content: textOf(prompt) },
    ]
    const maxSteps = node.config.maxSteps ?? 4
    const trace = []
    let usage, lastText = '', lastReasoning = '', steps = 0
    for (let step = 0; step < maxSteps; step++) {
      steps++
      onActivity?.({ kind: 'model', model: modelName, step: steps })
      let thinkingSent = false
      let respondingSent = false
      const result = await chat({
        model: node.config.model, messages: [...messages], tools, temperature: node.config.temperature,
        maxTokens: node.config.maxTokens ?? 1600, signal, json: false,
      }, chunk => {
        const delta = chunk?.type === 'text-delta' ? chunk.text : chunk?.choices?.[0]?.delta?.content
        const reasoning = chunk?.type === 'reasoning-delta' ? chunk.text
          : chunk?.choices?.[0]?.delta?.reasoning_content ?? chunk?.choices?.[0]?.delta?.reasoning
        if (typeof reasoning === 'string' && reasoning && !thinkingSent) {
          thinkingSent = true
          onActivity?.({ kind: 'thinking', step: steps })
        }
        if (typeof delta === 'string' && delta) {
          if (!respondingSent) {
            respondingSent = true
            onActivity?.({ kind: 'responding', step: steps })
          }
          onDelta?.(delta)
        }
      })
      if (result.reasoning && !thinkingSent) onActivity?.({ kind: 'thinking', step: steps })
      usage = usageAdd(usage, result.usage)
      if (result.usage && typeof result.usage === 'object') {
        onActivity?.({ kind: 'usage', usage: result.usage, totalUsage: usage, step: steps })
      }
      lastText = result.text
      lastReasoning = result.reasoning ?? lastReasoning
      const calls = Array.isArray(result.toolCalls) ? result.toolCalls : []
      if (!calls.length) return { text: lastText, ...(lastReasoning ? { reasoning: lastReasoning } : {}), ...(usage ? { usage } : {}), steps, toolTrace: trace }
      messages.push({
        role: 'assistant', content: lastText || null,
        tool_calls: calls.map((call, index) => ({
          id: call.id || `call_${step}_${index}`, type: 'function',
          function: { name: call.name, arguments: typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments ?? {}) },
        })),
      })
      for (const [index, call] of calls.entries()) {
        const name = call.name
        const callId = call.id || `call_${step}_${index}`
        let args = {}
        try { args = typeof call.arguments === 'string' ? JSON.parse(call.arguments || '{}') : call.arguments ?? {} }
        catch { args = {} }
        const hint = toolHint(name, args)
        onActivity?.({ kind: 'tool_start', tool: name, hint, step: steps, callId })
        let toolResult
        if (!available.has(name)) toolResult = { isError: true, error: { code: 'TOOL_NOT_SELECTED', message: 'Tool was not enabled for this agent.' } }
        else toolResult = await callTool(name, args, { signal, timeoutMs: 60000 })
        onActivity?.({ kind: 'tool_end', tool: name, hint, step: steps, callId, isError: toolResult.isError === true })
        trace.push({ step, name, hint, callId, isError: toolResult.isError === true })
        messages.push({
          role: 'tool', tool_call_id: callId,
          content: JSON.stringify(toolResult.isError ? { error: toolResult.error } : toolResult.result ?? null).slice(0, 24000),
        })
      }
    }
    return { text: lastText, ...(lastReasoning ? { reasoning: lastReasoning } : {}), ...(usage ? { usage } : {}), steps, toolTrace: trace, truncated: true }
  }

  async function executeKnowledge(node, input, context, { signal, onActivity } = {}) {
    const retrieval = service('retrieval')
    if (!retrieval?.search) fail('LH_NOT_READY', 503, 'KNOWLEDGE_UNAVAILABLE')
    const query = render(node.config.query ?? '{{ input | text }}', input, context)
    if (!String(query).trim()) fail('LH_INVALID_INPUT', 400, 'WORKFLOW_QUERY_REQUIRED')
    const topK = node.config.topK ?? 6
    if (node.config.mode === 'answer') {
      if (typeof retrieval.answer === 'function') {
        const result = await retrieval.answer({ query: String(query), topK, ...(node.config.model ? { model: node.config.model } : {}) }, signal)
        if (result.usage && typeof result.usage === 'object') onActivity?.({ kind: 'usage', usage: result.usage })
        return { answer: result.answer, citations: result.citations ?? [], results: result.results ?? [] }
      }
      const results = await retrieval.search({ query: String(query), topK }, signal)
      const excerpts = (Array.isArray(results) ? results : results?.results ?? []).map((row, index) => `[${index + 1}] ${row.title ?? ''}\n${row.text ?? ''}`).join('\n\n').slice(0, 48000)
      const modelName = node.config.model ?? ''
      onActivity?.({ kind: 'model', model: modelName })
      const response = await chat({
        model: modelName, signal,
        messages: [
          { role: 'system', content: 'Answer using only the numbered excerpts. Cite each claim as [n]. If the excerpts are insufficient, say so.' },
          { role: 'user', content: `Question: ${query}\n\nExcerpts:\n${excerpts}` },
        ],
        maxTokens: 1800, temperature: 0.2,
      })
      if (response.usage && typeof response.usage === 'object') onActivity?.({ kind: 'usage', usage: response.usage })
      return { answer: response.text, citations: Array.isArray(results) ? results : results?.results ?? [], results: Array.isArray(results) ? results : results?.results ?? [] }
    }
    const results = await retrieval.search({ query: String(query), topK }, signal)
    return { results: Array.isArray(results) ? results : results?.results ?? [] }
  }

  async function executeMemory(node, input, context, { signal, runId } = {}) {
    const memory = service('memory')
    if (!memory) fail('LH_NOT_READY', 503, 'MEMORY_UNAVAILABLE')
    const mode = node.config.mode ?? 'recall'
    const scope = node.config.scope ?? 'global'
    const project = node.config.project === undefined ? undefined : render(node.config.project, input, context)
    if (mode === 'recall') {
      if (typeof memory.context !== 'function') fail('LH_NOT_READY', 503, 'MEMORY_UNAVAILABLE')
      const query = render(node.config.query ?? '{{ input | text }}', input, context)
      return memory.context({ query: String(query ?? ''), maxChars: node.config.maxChars ?? 4000, scope, ...(project ? { project: String(project) } : {}) }, { signal })
    }
    if (mode === 'save') {
      if (typeof memory.save !== 'function') fail('LH_NOT_READY', 503, 'MEMORY_UNAVAILABLE')
      const text = render(node.config.text ?? '{{ input.text }}', input, context)
      if (!String(text ?? '').trim()) fail('LH_INVALID_INPUT', 400, 'MEMORY_TEXT_REQUIRED')
      const saved = await memory.save({
        text: String(text), kind: node.config.kind ?? 'note', scope, ...(project ? { project: String(project) } : {}),
        tags: Array.isArray(node.config.tags) ? node.config.tags.map(tag => render(tag, input, context)) : [],
        importance: node.config.importance ?? 0.5, source: { type: 'workflow', ...(runId ? { ref: runId } : {}) },
      }, { signal })
      return { saved: true, memory: saved?.memory ?? saved }
    }
    if (mode === 'distill') {
      if (typeof memory.distill !== 'function') fail('LH_NOT_READY', 503, 'MEMORY_UNAVAILABLE')
      const text = render(node.config.text ?? '{{ input | text }}', input, context)
      return memory.distill({
        text: String(text ?? ''), kind: node.config.kind, scope, ...(project ? { project: String(project) } : {}),
        ...(node.config.model ? { model: node.config.model } : {}), save: true,
      }, { signal })
    }
    fail('LH_INVALID_INPUT', 400, 'MEMORY_MODE')
  }

  async function executeCodeReview(node, input, context, { signal, onActivity } = {}) {
    const serviceReview = service('code-review')
    const focus = node.config.focus === undefined ? '' : String(render(node.config.focus, input, context) ?? '')
    const workspaceId = node.config.workspaceId === undefined ? (input?.workspaceId ?? null) : render(node.config.workspaceId, input, context)
    const goal = node.config.focus ? focus : (context.vars?.goal ?? '')
    const reviewLocal = serviceReview?.reviewLocal ?? serviceReview?.host?.reviewLocal
    if (workspaceId && typeof reviewLocal === 'function') {
      const review = await reviewLocal({
        workspaceId: String(workspaceId), scope: node.config.scope ?? 'uncommitted', base: node.config.base,
        mode: node.config.mode ?? 'auto', focus, model: node.config.model || undefined,
      }, { signal })
      return { findings: review.findings ?? [], summary: review.summary ?? '', status: review.status ?? 'reviewed', provider: review.engine ?? review.provider ?? 'auto' }
    }
    const diff = (typeof input === 'string' ? input : input?.diff ?? input?.text ?? context.vars?.diff ?? '') || ''
    if (!String(diff).trim()) return { findings: [], summary: 'No change text was supplied to review.', status: 'empty', provider: 'none' }
    if (!node.config.model) fail('LH_INVALID_INPUT', 400, 'MODEL_REQUIRED')
    const clipped = String(diff).slice(0, 120000)
    onActivity?.({ kind: 'model', model: node.config.model })
    const response = await chat({
      model: node.config.model, signal, json: true, maxTokens: 2400, temperature: 0.1,
      messages: [
        { role: 'system', content: 'You are a rigorous code reviewer. Return ONLY JSON: {"summary":"...","findings":[{"file":"...","line":null,"severity":"critical|major|minor|nitpick","category":"...","title":"...","body":"..."}]}. Report only issues supported by the supplied change; use [] when clean.' },
        { role: 'user', content: `Goal: ${goal}\n\nChange:\n${clipped}` },
      ],
    })
    if (response.usage && typeof response.usage === 'object') onActivity?.({ kind: 'usage', usage: response.usage })
    const parsed = parseJsonLoose(response.text)
    if (!parsed || !Array.isArray(parsed.findings)) fail('LH_OPERATION_FAILED', 502, 'INVALID_REVIEW_RESPONSE')
    const findings = parsed.findings.slice(0, 100).map((row, index) => ({
      id: `finding-${index + 1}`, file: String(row?.file ?? 'General').slice(0, 300), line: Number.isSafeInteger(row?.line) ? row.line : null,
      severity: ['critical', 'major', 'minor', 'nitpick'].includes(String(row?.severity)) ? String(row.severity) : 'minor',
      category: String(row?.category ?? 'Potential Issue').slice(0, 120), title: String(row?.title ?? 'Review finding').slice(0, 240),
      body: String(row?.body ?? '').slice(0, 6000), resolved: false,
    }))
    return { findings, summary: String(parsed.summary ?? '').slice(0, 4000), status: findings.length ? 'findings' : 'clean', provider: 'ofm' }
  }

  async function execute(node, input, context = {}, runtime = {}) {
    const { signal, onDelta, waitApproval, onActivity } = runtime
    signal?.throwIfAborted?.()
    if (!node.config.model && typeof context.defaultModel === 'string' && context.defaultModel) {
      node = { ...node, config: { ...node.config, model: context.defaultModel } }
    }
    switch (node.type) {
      case 'trigger': return input && typeof input === 'object' && !Array.isArray(input) ? { ...input } : { value: input }
      case 'prompt': return { text: renderTemplate(node.config.template ?? '', contextFor(input, context)) }
      case 'llm': {
        const prompt = render(node.config.prompt ?? '{{ input | json }}', input, context)
        const system = render(node.config.system ?? '', input, context)
        const modelName = node.config.model || context.defaultModel || ''
        const messages = [
          ...(String(system ?? '').trim() ? [{ role: 'system', content: textOf(system) }] : []),
          { role: 'user', content: textOf(prompt) },
        ]
        onActivity?.({ kind: 'model', model: modelName })
        let thinkingSent = false
        let respondingSent = false
        const result = await chat({
          model: node.config.model, messages, temperature: node.config.temperature,
          maxTokens: node.config.maxTokens ?? 1600, reasoningEffort: node.config.reasoningEffort,
          json: node.config.json === true, signal,
        }, chunk => {
          const delta = chunk?.type === 'text-delta' ? chunk.text : chunk?.choices?.[0]?.delta?.content
          const reasoning = chunk?.type === 'reasoning-delta' ? chunk.text
            : chunk?.choices?.[0]?.delta?.reasoning_content ?? chunk?.choices?.[0]?.delta?.reasoning
          if (typeof reasoning === 'string' && reasoning && !thinkingSent) {
            thinkingSent = true
            onActivity?.({ kind: 'thinking' })
          }
          if (typeof delta === 'string' && delta) {
            if (!respondingSent) {
              respondingSent = true
              onActivity?.({ kind: 'responding' })
            }
            onDelta?.(delta)
          }
        })
        if (result.reasoning && !thinkingSent) onActivity?.({ kind: 'thinking' })
        if (result.usage && typeof result.usage === 'object') onActivity?.({ kind: 'usage', usage: result.usage })
        return { text: result.text, ...(result.reasoning ? { reasoning: result.reasoning } : {}), ...(result.usage ? { usage: result.usage } : {}) }
      }
      case 'agent': return executeAgent(node, input, context, runtime)
      case 'knowledge': return executeKnowledge(node, input, context, runtime)
      case 'memory': return executeMemory(node, input, context, runtime)
      case 'tool': {
        const toolName = String(render(node.config.tool ?? '', input, context) ?? '')
        const toolInput = node.config.input === undefined ? input : render(node.config.input, input, context)
        const result = await callTool(toolName, toolInput, { signal, timeoutMs: node.config.timeoutMs ?? 60000 })
        return { tool: toolName, isError: result.isError === true, ...(result.isError ? { error: result.error } : { result: result.result ?? null }) }
      }
      case 'web_fetch': {
        const url = String(render(node.config.url ?? '', input, context) ?? '')
        const page = await fetchPage({ url, signal })
        const text = htmlToText(page.text).slice(0, 60000)
        return { title: String(page.title ?? '').slice(0, 300), text, bytes: page.bytes ?? Buffer.byteLength(String(page.text ?? '')) }
      }
      case 'code': return executeCode(node, input, context, runtime)
      case 'parallel': return input
      case 'condition': {
        const value = compileExpression(node.config.expression ?? 'false').condition(contextFor(input, context))
        return { value, branch: value ? 'true' : 'false' }
      }
      case 'switch': {
        const value = evaluateValue(node.config.expression ?? 'null', contextFor(input, context))
        let branch = 'default'
        for (const row of node.config.cases ?? []) {
          const match = evaluateValue(row.expression, contextFor(input, context))
          if (match === value || String(match) === String(value)) { branch = `case:${row.id}`; break }
        }
        return { value, branch }
      }
      case 'loop': {
        const raw = render(node.config.items ?? '[]', input, context)
        let items
        if (Array.isArray(raw)) items = raw
        else if (typeof raw === 'string') {
          const parsed = parseJsonLoose(raw)
          if (Array.isArray(parsed)) items = parsed
          else items = raw.split(/\r?\n/).map(row => row.trim()).filter(Boolean)
        } else if (raw && typeof raw === 'object') items = Object.values(raw)
        else items = []
        const limit = Math.min(node.config.maxIterations ?? 10, 50)
        if (items.length > limit) items = items.slice(0, limit)
        const results = []
        let accumulator = null
        for (let index = 0; index < items.length; index++) {
          signal?.throwIfAborted?.()
          const itemVar = node.config.itemVar ?? 'item'
          const steps = { ...(context.steps ?? {}), item: items[index], [itemVar]: items[index], index, accumulator, step: null }
          let currentInput = input
          let last = null
          for (const [stepIndex, step] of (node.config.steps ?? []).entries()) {
            const synthetic = { id: `${node.id}-s${stepIndex}`, type: step.type, name: step.name ?? step.type, config: step.config ?? {}, ...(step.outputKey ? { outputKey: step.outputKey } : {}) }
            last = await execute(synthetic, currentInput, { ...context, steps: { ...steps, step: stepIndex } }, runtime)
            currentInput = last
            accumulator = last
            steps.accumulator = accumulator
          }
          results.push(last)
          if (node.config.until) {
            try { if (compileExpression(node.config.until).condition(contextFor(input, { ...context, steps }))) break } catch {}
          }
        }
        const last = results.at(-1)
        return { items: results, output: last, count: results.length, ...(last && typeof last === 'object' && typeof last.text === 'string' ? { text: last.text } : {}) }
      }
      case 'approval': {
        if (typeof waitApproval !== 'function') fail('LH_NOT_READY', 503, 'APPROVAL_UNAVAILABLE')
        const message = render(node.config.message ?? 'Approve to continue.', input, context)
        const decision = await waitApproval({
          message: String(message ?? '').slice(0, 4000), nodeId: node.id,
          noteRequired: node.config.noteRequired === true,
        })
        const approved = decision?.approved === true
        const carried = input && typeof input === 'object' && !Array.isArray(input) ? input : {}
        return { ...carried, approved, note: typeof decision?.note === 'string' ? decision.note.slice(0, 2000) : '', branch: approved ? 'approved' : 'rejected' }
      }
      case 'code_review': return executeCodeReview(node, input, context, runtime)
      case 'output': return render(node.config.value ?? '{{ input }}', input, context)
      default: fail('LH_INVALID_INPUT', 400, 'WORKFLOW_NODE_TYPE')
    }
  }

  return {
    execute, chat, callTool, models: modelsPort, render, htmlToText, parseJsonLoose,
    tools: toolCatalog, contextFor, service,
    resetToolCache() { toolCache = null },
  }
}
