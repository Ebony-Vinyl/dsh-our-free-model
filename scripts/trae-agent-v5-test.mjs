/**
 * Regression: the native agent-v5 transport (off by default; the TRAE product
 * switch or `DSH_TRAE_AGENT_V5=1` enables it).
 *
 * Runs the real TraeAdapter against a fixture fetch, asserting the request
 * template, plaintext JSON body, SSE translation, ToolSearch/DeferExecuteTool
 * bridge, 4026 budget retry, and fallback to agent-v3 / no-retry on U002.
 *
 * Run alone: node scripts/trae-agent-v5-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-trae-agent-v5-'))
process.env.DSH_CHANNEL_PACK_STATE_DIR = scratch
process.env.DSH_HOME = scratch
delete process.env.DSH_TRAE_AGENT_V5
delete process.env.DSH_TRAE_AGENT_V3

const kernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url).href
const ts = (await import('typescript')).default
const llmKernel = `data:text/javascript,${encodeURIComponent(`
export * from ${JSON.stringify(kernel)}
export class LlmError extends Error {
  constructor(message, code, options) {
    super(message, options)
    this.code = code
    this.status = options?.status
    this.failure = Object.freeze({ message, code, ...(options?.status === undefined ? {} : { status: options.status }) })
  }
}
export function createUserMessage(value) { return { id: 'fixture-message', ...value } }
`)}`

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === '@deepseek-ai/dsh-llm') return { url: llmKernel, shortCircuit: true }
    if (specifier.startsWith('@deepseek-ai/')) return { url: kernel, shortCircuit: true }
    if (context.parentURL?.startsWith(sourceRoot) && specifier.endsWith('.js')) {
      const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href
      if (fs.existsSync(fileURLToPath(url))) return { url, shortCircuit: true }
    }
    return nextResolve(specifier, context)
  },
  load(url, context, nextLoad) {
    if (url.startsWith(sourceRoot) && url.endsWith('.ts')) {
      const source = fs.readFileSync(fileURLToPath(url), 'utf8')
      return {
        format: 'module',
        source: ts.transpileModule(source, {
          compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
          fileName: fileURLToPath(url),
        }).outputText,
        shortCircuit: true,
      }
    }
    return nextLoad(url, context)
  },
})

const model = 'deepseek-v4.1-flash-1214'
const credential = {
  access_token: 'fixture-token', refresh_token: '', uid: 'fixture-uid-123456',
  machine_id: 'a'.repeat(64), device_id: 'b'.repeat(32),
}
const requests = []
let mode = 'text'
let retryOnce = false
const sse = events => events.map(([event, data]) =>
  `event: ${event}\ndata: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`).join('')
const textStream = sse([
  ['reasoning_delta', { delta: 'thinking' }],
  ['output_text_delta', { delta: 'v5-ok' }],
  ['token_usage', { prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 }],
  ['request_completion', { status: 'completed' }],
])
const fetchImpl = async (input, init) => {
  const url = new URL(String(input instanceof Request ? input.url : input))
  const body = init?.body === undefined ? undefined : typeof init.body === 'string' ? JSON.parse(init.body) : init.body
  if (url.pathname.endsWith('/get_session_usage')) return Response.json({})
  requests.push({ path: url.pathname, headers: new Headers(init?.headers), body })
  if (url.pathname === '/api/agent/v3/create_agent_task') {
    return new Response(sse([
      ['task_created', { task_id: 'task-fallback', agent_run_id: 'run-fallback' }],
      ['output', { response: 'v3-fallback-ok' }],
      ['turn_completion', { finish_reason: 'stop', task_completion: true }],
    ]), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  if (url.pathname !== '/api/agent/v5/generate') throw new Error(`unexpected agent-v5 request: ${url.pathname} (${mode})`)
  if (mode === 'u002') {
    return Response.json({ code: 4011, message: 'access_rejected [U002]' }, { status: 403 })
  }
  if (mode === 'fallback') {
    return Response.json({ code: 404, message: 'not found' }, { status: 404 })
  }
  if (mode === '4026-stream') {
    if (!retryOnce) {
      retryOnce = true
      return new Response(sse([['error', { code: 4026, message: 'context too large' }]]),
        { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    return new Response(textStream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  if (mode === '4026-http') {
    if (!retryOnce) {
      retryOnce = true
      return Response.json({ code: 4026, message: 'context too large' }, { status: 400 })
    }
    return new Response(textStream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  if (mode === 'tool-search') {
    const results = body?.input?.tool_results?.results
    if (Array.isArray(results)) {
      if (results[0]?.tool_name === 'ToolSearch') {
        return new Response(sse([
          ['tool_call_delta', { tool_call_id: 'call_weather', tool_name: 'DeferExecuteTool', arguments_delta: '{"toolName":"get_weather","params":{"city":"Paris"}}' }],
          ['request_completion', { finish_reason: 'tool_calls' }],
        ]), { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(textStream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    const prompt = body?.input?.user_message?.messages?.[0]?.text_content ?? ''
    if (prompt.includes('Tool result (')) {
      return new Response(textStream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    return new Response(sse([
      ['context_config', { context_id: 'ctx-fixture' }],
      ['history', { history: { history_id: 'hist-fixture' } }],
      ['tool_call_delta', { tool_call_id: 'call_search', tool_name: 'ToolSearch', arguments_delta: '{"tool_names":["get_weather"]}' }],
      ['request_completion', { finish_reason: 'tool_calls' }],
    ]), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  return new Response(textStream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
}

const { TraeAdapter } = await import('../vendor/channel-pack/src/trae-adapter.ts')
const { TRAE } = await import('../vendor/channel-pack/src/trae-product.ts')
const makeAdapter = (product) => new TraeAdapter({
  credentialRef: 'FIXTURE',
  resolveCredential: async () => credential,
  refresh: async () => { throw new Error('unexpected refresh') },
  fetchImpl,
  product,
})
const v5Adapter = makeAdapter({ ...TRAE, agentV5: true })
const bothAdapter = makeAdapter({ ...TRAE, agentV5: true, agentV3: true })

const collect = async (adapter, options) => {
  const chunks = []
  for await (const chunk of adapter.stream(options)) chunks.push(chunk)
  return chunks
}
const userMessage = { role: 'user', content: [{ type: 'text', text: 'hello v5' }] }
const tool = {
  name: 'get_weather', description: 'Get weather',
  parameters: { type: 'object', properties: { city: { type: 'string' } } },
}

// ── text turn + template / header assertions ────────────────────────────────
const chunks = await collect(v5Adapter, {
  provider: 'trae', model, sessionId: 'session-v5', system: 'be concise', messages: [userMessage],
})
assert.equal(requests.length, 1)
assert.equal(requests[0].path, '/api/agent/v5/generate', 'the v5 switch selects the native v5 transport')
const headers = requests[0].headers
assert.equal(headers.get('authorization'), 'Cloud-IDE-JWT fixture-token')
assert.match(headers.get('x-helios'), /^1:ofm:agent$/)
assert.match(headers.get('x-medusa'), /^m[0-9a-f]{16}$/)
assert.equal(headers.get('x-request-pin'), null, 'v5 body is sent as plaintext JSON in this port')
const body = requests[0].body
assert.equal(body.run_context.agent.model_name, model)
assert.equal(body.run_context.agent.config_name, model)
assert.match(body.turn.conversation_id, /^[0-9a-f]{64}$/)
assert.match(body.turn.agent_run_id, /^arun_[0-9a-f]{20}$/)
assert.match(body.turn.user_message_id, /^[0-9a-f]{24}$/)
const prompt0 = body.input.user_message.messages[0].text_content
assert.ok(prompt0.startsWith('be concise\n\nUser: hello v5'), 'the flattened transcript keeps system + user text')
assert.ok(prompt0.includes('DeferExecuteTool'), 'the bridge note tells the model to use DeferExecuteTool')
assert.deepEqual(body.run_context.capabilities.available_tool_list, [])
assert.equal(body.history_id_list.length, 0)
const vars = JSON.parse(body.run_context.base_render_context.render_context.variables)
assert.equal(vars.input, prompt0)
assert.equal(vars.unique_user_id, headers.get('x-device-id'))
assert.equal(chunks.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'v5-ok')
assert.equal(chunks.find(c => c.type === 'block-end' && c.block?.type === 'reasoning')?.block?.text, 'thinking')
assert.equal(chunks.filter(c => c.type === 'usage').at(-1)?.usage.totalTokens, 120)
assert.equal(chunks.at(-1).reason.kind, 'stop')

// ── ToolSearch → DeferExecuteTool → next turn full transcript ───────────────
mode = 'tool-search'
const toolStart = requests.length
const chunks1 = await collect(v5Adapter, { provider: 'trae', model, sessionId: 'session-v5-tools', messages: [userMessage], tools: [tool] })
const toolRequests = requests.slice(toolStart)
assert.equal(toolRequests.length, 2, 'ToolSearch is answered by one internal follow-up round')
assert.equal(toolRequests[0].body.run_context.capabilities.available_tool_list.length, 2)
assert.equal(toolRequests[0].body.run_context.capabilities.mcp_tool_names.client[0], 'get_weather')
assert.match(toolRequests[0].body.run_context.capabilities.mcp_tools[0].tools[0].input_schema, /city/)
const followUp = toolRequests[1].body
assert.equal(followUp.context_id, 'ctx-fixture')
assert.deepEqual(followUp.history_id_list, ['hist-fixture'])
assert.equal(followUp.input.tool_results.results[0].tool_name, 'ToolSearch')
assert.match(followUp.input.tool_results.results[0].content, /## get_weather/)
const toolBlock = chunks1.find(c => c.type === 'block-end' && c.block?.type === 'tool-call')
assert.ok(toolBlock, 'DeferExecuteTool is unwrapped into the real tool call')
assert.equal(toolBlock.block.name, 'get_weather')
assert.deepEqual(JSON.parse(toolBlock.block.arguments), { city: 'Paris' })
assert.equal(chunks1.at(-1).reason.kind, 'tool-calls')

const messages2 = [
  userMessage,
  { role: 'assistant', content: [{ type: 'tool-call', id: 'call_weather', name: 'get_weather', arguments: '{"city":"Paris"}' }] },
  { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call_weather', content: [{ type: 'text', text: '{"temperature":18}' }] }] },
]
const toolTurn2Start = requests.length
const chunks2 = await collect(v5Adapter, { provider: 'trae', model, sessionId: 'session-v5-tools', messages: messages2, tools: [tool] })
assert.equal(requests.length, toolTurn2Start + 1, 'v5 sends tool results as full transcript, not v3 commit')
assert.equal(requests.at(-1).path, '/api/agent/v5/generate')
const prompt2 = requests.at(-1).body.input.user_message.messages[0].text_content
assert.match(prompt2, /\[Assistant called tool get_weather \(call_id=call_weather\) with arguments: \{"city":"Paris"\}\]/)
assert.match(prompt2, /Tool result \(call_id=call_weather, name=get_weather\):\n\{"temperature":18\}/)
assert.equal(chunks2.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'v5-ok')

// ── in-stream 4026 retries once with a smaller prompt budget ────────────────
mode = '4026-stream'
retryOnce = false
const longPrompt = '测'.repeat(200_000)
const retryStart = requests.length
const retried = await collect(v5Adapter, {
  provider: 'trae', model, sessionId: 'session-v5-4026',
  messages: [{ role: 'user', content: [{ type: 'text', text: longPrompt }] }],
})
const retriedRequests = requests.slice(retryStart)
assert.equal(retriedRequests.length, 2, 'in-stream 4026 retries once')
const firstPrompt = retriedRequests[0].body.input.user_message.messages[0].text_content
const secondPrompt = retriedRequests[1].body.input.user_message.messages[0].text_content
assert.ok(secondPrompt.length < firstPrompt.length, 'the retry halves the token budget and shortens the prompt')
assert.equal(retried.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'v5-ok')

// ── HTTP 4026 retries once too ──────────────────────────────────────────────
mode = '4026-http'
retryOnce = false
const httpRetryStart = requests.length
const httpRetried = await collect(v5Adapter, { provider: 'trae', model, sessionId: 'session-v5-http4026', messages: [userMessage] })
assert.equal(requests.length - httpRetryStart, 2, 'HTTP 4026 retries once')
assert.equal(httpRetried.at(-1).reason.kind, 'stop')

// ── fallback to agent-v3 when v5 is unavailable ─────────────────────────────
mode = 'fallback'
const fallbackStart = requests.length
const fallback = await collect(bothAdapter, { provider: 'trae', model, sessionId: 'session-v5-fallback', messages: [userMessage] })
const fallbackPaths = requests.slice(fallbackStart).map(r => r.path)
assert.deepEqual(fallbackPaths, ['/api/agent/v5/generate', '/api/agent/v3/create_agent_task'])
assert.equal(fallback.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'v3-fallback-ok')

// ── explicit U002 denial stops without retry or fallback ────────────────────
mode = 'u002'
const u002Start = requests.length
await assert.rejects(
  () => collect(bothAdapter, { provider: 'trae', model, sessionId: 'session-v5-u002', messages: [userMessage] }),
  error => {
    assert.equal(error.code, 'PERMISSION_DENIED')
    assert.equal(error.status, 403)
    return true
  },
)
assert.equal(requests.length - u002Start, 1, 'U002 on v5 is not retried or sent to agent-v3')

console.log('ok  TRAE Agent v5: template, plaintext body, ToolSearch bridge, 4026 budget retry, v3 fallback and U002 no-retry')
