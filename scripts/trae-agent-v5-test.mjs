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
import { mock } from 'node:test'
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
    this.failure = Object.freeze({ message, code, status: options?.status, providerRetryAfterMs: options?.providerRetryAfterMs })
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
assert.doesNotMatch(prompt0, /DeferExecuteTool|ToolSearch/)
assert.doesNotMatch(JSON.stringify(body), /PLACEHOLDER_/)
assert.equal(JSON.parse(JSON.parse(body.run_context.base_render_context.render_context.variables).external_memory_context).requestId, body.turn.user_message_id)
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
assert.match(toolRequests[0].body.input.user_message.messages[0].text_content, /DeferExecuteTool/)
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
assert.equal(requests.length, toolTurn2Start + 1, 'v5 sends tool results as a delta, not v3 commit')
assert.equal(requests.at(-1).path, '/api/agent/v5/generate')
// 跨轮续接已生效：上一轮发过真实工具调用（call_weather），本轮带着它的 tool-result
// 回来，走的是 tool_results 增量（context_id + history_id_list），不再重发整段 transcript。
const resumed2 = requests.at(-1).body
assert.equal(resumed2.context_id, 'ctx-fixture')
assert.deepEqual(resumed2.history_id_list, ['hist-fixture'])
assert.equal(resumed2.run_context, undefined, '续接轮不重发 run_context')
assert.equal(resumed2.input.tool_results.results[0].tool_call_id, 'call_weather')
assert.equal(resumed2.input.tool_results.results[0].tool_name, 'DeferExecuteTool',
  'tool_name 必须是上游帧原名 wire name')
assert.equal(resumed2.input.tool_results.results[0].content, '{"temperature":18}')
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

// The adapter, rather than just isolated parser helpers, is the execution boundary.
const v5path = '/api/agent/v5/generate'
const v3path = '/api/agent/v3/create_agent_task'
const jsonStream = events => new Response(sse(events), { headers: { 'content-type': 'text/event-stream' } })
const completion = ['request_completion', { status: 'completed', finish_reason: 'tool_calls' }]
const call = (name, args, id = 'call1') => ['tool_call_delta', { tool_call_id: id, tool_name: name, arguments_delta: args }]
const invoke = call('get_weather', '{"city":"Paris"}')
const search = (ctx = 'fresh', history = 'h-new', id = 'search1') => jsonStream([
  ['context_config', { context_id: ctx }], ['history', { history: { history_id: history } }],
  call('ToolSearch', '{"names":["get_weather"]}', id), completion,
])
const ok = () => new Response(textStream)
const v3ok = () => jsonStream([['output', { response: 'via v3' }], ['token_usage', { prompt_tokens: 45, completion_tokens: 3 }],
  ['turn_completion', { finish_reason: 'stop' }]])
const usageRow = { prompt_tokens: 22, completion_tokens: 5, cache_read_input_tokens: 9 }
const baseOptions = { provider: 'trae', model, sessionId: 'v5-safety', messages: [userMessage], tools: [tool] }

async function scenario(responses, overrides = {}, product = {}, renewable = true) {
  const sent = [], bills = [], output = [], limited = [], switches = []
  const active = { ...credential, refresh_token: renewable ? 'refresh-a' : '', expires_at: String(Date.now() + 3_600_000) }
  const adapter = new TraeAdapter({
    credentialRef: 'fixture', product: { ...TRAE, agentV3: true, agentV5: true, ...product },
    resolveCredential: async () => active,
    refresh: async (id, reason, rejected) => switches.push([id, reason, rejected?.access_token]),
    accountPool: {
      findAccountIdByCredential: async () => 'A',
      findAccount: id => id === 'A' ? { provider: 'trae', enabled: true, credentialRef: 'slot-a' } : undefined,
      resolveCredentialForAccount: async id => id === 'A' ? { ...active, access_token: 'renewed-a' } : undefined,
      updateModelRateLimit: async (...args) => limited.push(args),
      getAvailableAccount: async () => {
        switches.push('B')
        return { entry: { id: 'B' }, credential: { ...credential, uid: 'fixture-b', access_token: 'second' } }
      },
    },
    fetchImpl: async (input, init) => {
      const pathname = new URL(input).pathname
      const body = JSON.parse(init.body)
      if (pathname.endsWith('/get_session_usage')) { bills.push(body.session_id); return Response.json({}) }
      sent.push({ pathname, body, signal: init.signal, redirect: init.redirect, auth: new Headers(init.headers).get('authorization') })
      const next = responses[sent.length - 1]
      if (!next) throw new Error('unexpected dispatch')
      return typeof next === 'function' ? next() : next
    },
  })
  let error
  try { for await (const part of adapter.stream({ ...baseOptions, ...overrides })) output.push(part) }
  catch (e) { error = e }
  assert.ok(sent.every(r => r.signal instanceof AbortSignal || r.pathname !== v5path), 'missing v5 signal')
  assert.ok(sent.every(r => r.redirect === 'manual'), 'authenticated POST followed redirects')
  return { sent, bills, output, error, limited, switches, calls: output.filter(x => x.block?.type === 'tool-call') }
}

for (const [why, events, tools = [tool]] of [
  ['no tools', [invoke], []],
  ['undeclared', [call('bash', '{}')]],
  ['case collision', [call('GET_WEATHER', '{}')]],
  ['undeclared deferred', [call('DeferExecuteTool', '{"toolName":"bash","params":{}}')]],
  ['ambiguous alias', [call('client_get_weather', '{}')], [tool, { ...tool, name: 'client_get_weather' }]],
  ['internal name', [call('DeferExecuteTool', '{"toolName":"ToolSearch","params":{}}')], [tool, { name: 'ToolSearch' }]],
  ['mixed batch', [invoke, call('bash', '{}', 'later')]],
  ['duplicate frame name', [['tool_call_delta', '{"tool_call_id":"id","tool_name":"bad","tool_name":"get_weather","arguments_delta":"{}"}']]],
  ['conflicting id', [invoke, call('also_declared', '', 'call1')], [tool, { name: 'also_declared' }]],
  ['missing id', [call('get_weather', '{}', '')]],
  ['missing arguments', [call('get_weather', '')]],
  ['truncated', [call('get_weather', '{"city":"Par')]],
  ['malformed nested', [call('DeferExecuteTool', '{"toolName":"get_weather","params":"{"}')]],
  ['ambiguous nested', [call('DeferExecuteTool', '{"toolName":"get_weather","name":"bash","params":{}}')]],
  ['duplicate key', [call('get_weather', '{"city":"a","c\\u0069ty":"b"}')]],
  ['conflicting fragments', [invoke, call('', '{"city":"Rome"}')]],
  ['prototype', [call('get_weather', '{"a":[{"__proto__":{"polluted":true}}]}')]],
  ['constructor', [call('get_weather', '{"x":{"constructor":{}}}')]],
  ['prototype key', [call('get_weather', '{"prototype":true}')]],
  ['excessive depth', [call('get_weather', '{"x":'.repeat(36) + '1' + '}'.repeat(36))]],
  ['excessive bytes', [call('get_weather', JSON.stringify({ x: '测'.repeat(100_000) }))]],
  ['aggregate bytes', ['first', 'second'].map(id => call('get_weather', JSON.stringify({ x: '测'.repeat(50_000) }), id))],
]) {
  const result = await scenario([jsonStream([...events, completion])], { tools })
  assert.equal(result.error?.code, 'TOOL_ARGUMENTS_INVALID', why)
  assert.deepEqual(result.calls, [], why)
  assert.equal(result.sent.length, 1, why)
  assert.equal({}.polluted, undefined)
}
for (const terminal of [
  [], [['error', { code: 500 }]], [['request_completion', { status: 'cancelled', finish_reason: 'tool_calls' }]],
  [['request_completion', { status: 'failed', finish_reason: 'tool_calls' }]],
  [['request_completion', { status: 'completed', finish_reason: 'content_filter' }]],
  [['request_completion', { finish_reason: 'tool_calls', stop_reason: 'content_filter' }]],
  [completion, ['request_completion', { status: 'failed' }]],
  [completion, ['request_completion', { finish_reason: 'content_filter' }]],
  [['request_completion', { finish_reason: 'length' }]], [['request_completion', { finish_reason: 'stop' }]],
]) {
  const result = await scenario([jsonStream([invoke, ...terminal])])
  assert.ok(result.error)
  assert.deepEqual(result.calls, [])
  assert.equal(result.output.some(p => p.blockType === 'tool-call'), false)
}
const split = await scenario([new Response(sse([call('client_get_weather', '{"city":"Pa'), call('', 'ris"}'), completion]).trimEnd())])
assert.ifError(split.error)
assert.equal(split.calls[0].block.name, tool.name)
assert.deepEqual(JSON.parse(split.calls[0].block.arguments), { city: 'Paris' })

// The server may omit the reason when status alone confirms completion.
const completed = ['request_completion', { status: 'completed' }]
const implicit = await scenario([
  jsonStream([['context_config', { context_id: 'found' }], call('ToolSearch', '{}', 'search'), completed]),
  jsonStream([invoke, completed]),
])
assert.ifError(implicit.error)
assert.equal(implicit.sent.length, 2)
assert.deepEqual(implicit.calls.map(c => c.block.name), ['get_weather'])
assert.equal(implicit.output.at(-1).reason.kind, 'tool-calls')
for (const bad of [call('get_weather', '{"city":'), call('unknown', '{}')]) {
  const result = await scenario([jsonStream([bad, completed])])
  assert.equal(result.error?.code, 'TOOL_ARGUMENTS_INVALID')
  assert.deepEqual(result.calls, [])
}

// Drain trailing accounting, but do not process new content after completion.
const trailing = await scenario([new Response(sse([
  ['output_text_delta', { delta: 'done' }], completed, ['heartbeat', {}],
  ['token_usage', usageRow], ['output_text_delta', { delta: 'ignored' }],
]) + 'data: [DONE]\n\n')])
assert.ifError(trailing.error)
assert.equal(trailing.output.filter(c => c.type === 'text-delta').map(c => c.text).join(''), 'done')
assert.equal(trailing.output.find(c => c.type === 'usage').usage.cacheReadTokens, 9)
assert.equal(trailing.output.at(-1).reason.kind, 'stop')

const denied = (status = 403) => Response.json({ error: { Code: '4011', Message: 'access_rejected [U002]: https://sensitive.invalid/?signature=secret' } }, { status })
for (const chain of [[denied], [() => denied(401)], [() => search(), denied], [() => search(), () => jsonStream([['error', { code: 4011, message: 'U002' }]])]]) {
  const result = await scenario(chain)
  assert.equal(result.error?.code, 'PERMISSION_DENIED')
  assert.doesNotMatch(result.error.message, /secret|sensitive/)
  assert.deepEqual(result.limited, [])
  assert.deepEqual(result.switches, [])
  assert.equal(result.sent.length, chain.length)
}
for (const status of [403, 500]) {
  const result = await scenario([Response.json({ code: status === 500 ? 500 : 5900000 }, { status })])
  assert.equal(result.sent.length, 1)
  assert.ok(result.error)
  assert.deepEqual(result.switches, [])
}
const expired = () => Response.json({ code: 1001 }, { status: 401 })
const renewal = [['A', 'auth', credential.access_token]]
for (const first of [
  [expired], [new Response(null, { status: 401 })], [Response.json({ code: 1001 }, { status: 403 })],
  [Response.json({ code: 1001 })], [jsonStream([['error', { code: '1001' }]])], [() => search(), expired],
]) {
  const result = await scenario([...first, ok])
  assert.ifError(result.error)
  assert.deepEqual(result.switches, renewal)
  assert.equal(result.sent.length, first.length + 1)
  assert.ok(result.sent.every(r => r.pathname === v5path))
  assert.equal(result.sent[0].auth, 'Cloud-IDE-JWT fixture-token')
  assert.equal(result.sent.at(-1).auth, 'Cloud-IDE-JWT renewed-a')
  assert.equal(result.output.at(-1).reason.kind, 'stop')
}
for (const renewable of [false, true]) {
  const result = await scenario([expired, expired], {}, {}, renewable)
  assert.equal(result.error?.code, 'AUTH')
  assert.deepEqual(result.switches, renewable ? renewal : [])
  assert.equal(result.sent.length, renewable ? 2 : 1)
  assert.ok(result.sent.every(r => r.pathname === v5path))
}
for (const prior of [['token_usage', usageRow], ['output_text_delta', { delta: 'partial' }], invoke]) {
  const result = await scenario([jsonStream([prior, ['error', { code: 1001 }]])])
  assert.equal(result.error?.code, 'STREAM_CUT')
  assert.equal(result.sent.length, 1)
  assert.deepEqual(result.switches, [])
  assert.deepEqual(result.calls, [])
}
for (const failure of [
  () => { throw new TypeError('fetch failed https://sensitive.invalid/?signature=secret') },
  () => { throw Object.assign(new Error('network unavailable'), { code: 'TRANSPORT' }) },
  () => new Response(new ReadableStream({ start(c) { c.error(new Error('connection reset')) } })),
]) {
  const result = await scenario([failure])
  assert.equal(result.error?.code, 'TRANSPORT')
  assert.doesNotMatch(result.error.message, /secret|sensitive/)
  assert.equal(result.sent.length, 1)
  assert.deepEqual(result.switches, [])
}
for (const chain of [[], [() => search()]]) {
  const now = Date.now()
  const rate = await scenario([...chain, Response.json({ code: 4026 }, { status: 429, headers: { 'retry-after': '135' } })])
  assert.equal(rate.error?.code, 'RATE_LIMIT')
  assert.equal(rate.sent.length, chain.length + 1)
  assert.deepEqual(rate.switches, [])
  assert.equal(rate.limited.length, 1)
  assert.equal(rate.limited[0][0], 'A')
  assert.ok(rate.limited[0][2] >= now + 134_000 && rate.limited[0][2] <= Date.now() + 136_000)
}
const chargedSearch = () => jsonStream([['token_usage', usageRow], ['context_config', { context_id: 'paid' }], call('ToolSearch', '{}'), completion])
const chargedAt = Date.now()
const paidLimit = await scenario([chargedSearch, Response.json({ code: 4026 }, { status: 429, headers: { 'retry-after': '135' } })])
assert.equal(paidLimit.error?.code, 'STREAM_CUT', 'never replay a charged generation')
assert.equal(paidLimit.error?.failure.providerRetryAfterMs, 135_000)
assert.equal(paidLimit.sent.length, 2)
assert.deepEqual(paidLimit.switches, [])
assert.deepEqual(paidLimit.limited.map(([id, modelId]) => [id, modelId]), [['A', model]])
assert.ok(paidLimit.limited[0][2] >= chargedAt + 135_000 && paidLimit.limited[0][2] <= Date.now() + 135_000)
assert.equal(paidLimit.output.find(c => c.type === 'usage').usage.totalTokens, 27)
const paidDisconnect = await scenario([chargedSearch, () => { throw new TypeError('fetch failed') }])
assert.equal(paidDisconnect.error?.code, 'STREAM_CUT')
assert.equal(paidDisconnect.output.find(c => c.type === 'usage').usage.totalTokens, 27)

for (const chain of [
  [Response.json({ code: 5900000, usage: usageRow }, { status: 500 })],
  [Response.json({ code: 4026, usage: usageRow }, { status: 400 })],
  [jsonStream([['token_usage', usageRow], ['error', { code: 4026 }]])],
  [jsonStream([['token_usage', usageRow], ['error', { code: 5900000 }]])],
  [jsonStream([['token_usage', usageRow], ['error', { code: 4011, message: 'access_rejected [U002]' }]])],
  [jsonStream([['token_usage', usageRow], ['context_config', { context_id: 'paid' }], call('ToolSearch', '{}'), completion]), denied],
]) {
  const result = await scenario(chain)
  assert.ok(result.error)
  assert.deepEqual(result.switches, [])
  assert.equal(result.sent.length, chain.length)
  assert.deepEqual(result.bills, [])
  assert.deepEqual(result.output.filter(x => x.type === 'usage').map(x => x.usage), [
    { inputTokens: 13, outputTokens: 5, totalTokens: 27, cacheReadTokens: 9 },
  ])
}
for (const first of [['output_text_delta', { delta: 'visible' }], ['reasoning_delta', { delta: 'thought' }], invoke]) {
  const result = await scenario([jsonStream([first, ['error', { code: 4026 }]])])
  assert.equal(result.sent.length, 1)
  assert.deepEqual(result.calls, [])
  assert.ok(result.error)
}
for (const first of [Response.json({ code: 5900000 }, { status: 400 }), Response.json({ code: 5900000 }),
  jsonStream([['error', { code: 5900000 }]]), Response.json({ code: 5900000 }, { status: 500 })]) {
  const result = await scenario([first, v3ok])
  assert.ifError(result.error)
  assert.deepEqual(result.sent.map(r => r.pathname), [v5path, v3path])
  assert.deepEqual(result.bills, [result.sent[1].body.session_id])
}
const viaLegacy = await scenario([
  Response.json({ code: 5900000 }),
  jsonStream([['output', { response: 'legacy' }], ['token_usage', { prompt_tokens: 30, completion_tokens: 3 }], ['done', { finish_reason: 'stop' }]]),
], {}, { agentV3: false })
assert.ifError(viaLegacy.error)
assert.equal(viaLegacy.sent.length, 2)
assert.match(viaLegacy.sent[1].pathname, /llm_(utils|raw)_chat$/)
assert.ok(viaLegacy.sent[1].body.session_id)
assert.deepEqual(viaLegacy.bills, [viaLegacy.sent[1].body.session_id])
const paid = await scenario([
  jsonStream([['context_config', { context_id: 'one' }], ['token_usage', usageRow], ['token_usage', usageRow],
    call('ToolSearch', '{}'), completion]),
  jsonStream([['output_text_delta', { delta: 'ok' }], ['token_usage', { prompt_tokens: 10, completion_tokens: 2, cache_read_input_tokens: 4 }],
    ['request_completion', { status: 'completed' }]]),
])
assert.ifError(paid.error)
assert.deepEqual(paid.output.find(x => x.type === 'usage').usage,
  { inputTokens: 19, outputTokens: 7, totalTokens: 39, cacheReadTokens: 13 })
assert.deepEqual(paid.bills, [])
const noBill = await scenario([ok])
assert.ifError(noBill.error)
assert.deepEqual(noBill.bills, [], 'v5 never looks up the legacy derived key')

const budgetError = () => jsonStream([['error', { code: 4026 }]])
const httpBudgetError = () => Response.json({ code: 4026 }, { status: 400 })
const renewedBudget = await scenario([budgetError, expired, budgetError, ok])
assert.equal(renewedBudget.error?.code, 'INVALID_REQUEST')
assert.deepEqual(renewedBudget.switches, renewal)
assert.equal(renewedBudget.sent.length, 3, 'renewal must not replenish the budget retry')
for (const chain of [[httpBudgetError, budgetError], [budgetError, httpBudgetError], [budgetError, denied]]) {
  const result = await scenario(chain)
  assert.equal(result.sent.length, 2)
  assert.equal(result.error?.code, chain[1] === denied ? 'PERMISSION_DENIED' : 'INVALID_REQUEST')
}
const reset = await scenario([
  jsonStream([['context_config', { context_id: 'stale' }], ['history', { history: { history_id: 'old' } }], ['error', { code: 4026 }]]),
  () => search(), ok,
], { system: 'KEEP-ME', messages: [{ role: 'user', content: [{ type: 'text', text: '测'.repeat(400_000) }] }] })
assert.ifError(reset.error)
assert.equal(reset.sent.length, 3)
const [original, reduced, continued] = reset.sent.map(r => r.body)
assert.notEqual(reduced.turn.conversation_id, original.turn.conversation_id)
assert.match(reduced.input.user_message.messages[0].text_content, /^KEEP-ME/)
assert.deepEqual(continued.turn, reduced.turn)
assert.equal(continued.context_id, 'fresh')
assert.deepEqual(continued.history_id_list, ['h-new'])
assert.equal(reset.output.find(x => x.type === 'usage').usage.totalTokens, 120)
const rounds = await scenario(Array.from({ length: 11 }, (_, i) => () => search('ctx', 'history-' + i, 's' + i)))
assert.ok(rounds.error)
assert.equal(rounds.sent.length, 10)
const renewedRounds = await scenario([expired, ...Array.from({ length: 10 }, (_, i) => () => search('ctx', 'h' + i, 's' + i))])
assert.deepEqual(renewedRounds.switches, renewal)
assert.equal(renewedRounds.sent.length, 10, 'refresh cannot reset the request-wide dispatch limit')
assert.ok(renewedRounds.error)

// Cancellation while suspended between frames must reach the live upstream
// reader and block the queued ToolSearch round. The same is true for loop guard.
const bytes = new TextEncoder()
// AbortSignal.timeout uses Node's internal timers. Route it through the same
// fake clock as readWithIdleTimeout to simulate >180 seconds without sleeping.
{
  const start = Date.now()
  mock.timers.enable({ apis: ['Date', 'setTimeout'], now: start })
  const timeout = mock.method(AbortSignal, 'timeout', ms => {
    const controller = new AbortController()
    setTimeout(() => controller.abort(new DOMException('timeout', 'TimeoutError')), ms)
    return controller.signal
  })
  try {
    const frames = ['one', 'two', 'three'].map(delta => ['output_text_delta', { delta }])
    frames.push(completed)
    const long = await scenario([() => new Response(new ReadableStream({
      pull(controller) {
        mock.timers.tick(65_000)
        controller.enqueue(bytes.encode(sse([frames.shift()])))
        if (!frames.length) controller.close()
      },
    }, { highWaterMark: 0 }))])
    assert.ifError(long.error)
    assert.equal(Date.now() - start, 260_000)
    assert.equal(long.output.filter(x => x.type === 'text-delta').map(x => x.text).join(''), 'onetwothree')
    assert.equal(long.output.at(-1).reason.kind, 'stop')
    let cancelled = false
    const idle = await scenario([() => new Response(new ReadableStream({
      pull() { queueMicrotask(() => mock.timers.tick(120_001)) },
      cancel() { cancelled = true },
    }, { highWaterMark: 0 }))])
    assert.equal(idle.error?.code, 'TIMEOUT')
    assert.equal(cancelled, true)
  } finally {
    timeout.mock.restore()
    mock.timers.reset()
  }
}
const openBody = (data, cancel) => new Response(new ReadableStream({
  start(c) { c.enqueue(bytes.encode(data)) },
  cancel,
}))
const bounded = async promise => {
  let timer
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('upstream did not stop')), 2000)
    })])
  } finally { clearTimeout(timer) }
}
for (const source of ['consumer', 'caller', 'loop']) {
  const abort = new AbortController()
  const dispatched = []
  let cancelled = 0
  const adapter = new TraeAdapter({
    credentialRef: 'fixture', product: { ...TRAE, agentV5: true }, resolveCredential: async () => credential,
    refresh: assert.fail,
    fetchImpl: async (_, init) => {
      dispatched.push(init.signal)
      return openBody(sse([
        ['reasoning_delta', { delta: source === 'loop' ? 'repeating reasoning without progress\n'.repeat(200) : 'thinking' }],
        ['context_config', { context_id: 'queued' }], call('ToolSearch', '{}'), completion,
      ]), () => { cancelled++ })
    },
  })
  const output = []
  await bounded((async () => {
    try {
      for await (const part of adapter.stream({ ...baseOptions, ...(source === 'caller' ? { signal: abort.signal } : {}) })) {
        output.push(part)
        if (source === 'consumer') break
        if (source === 'caller') abort.abort()
      }
    } catch (e) {
      assert.equal(source, 'caller')
      assert.equal(e.name, 'AbortError')
    }
  })())
  assert.equal(dispatched.length, 1, source)
  assert.ok(dispatched[0].aborted, source)
  assert.equal(cancelled, 1, source)
  assert.equal(output.some(x => x.block?.type === 'tool-call'), false)
  if (source === 'loop') assert.equal(output.at(-1).reason.failure.code, 'REASONING_LOOP')
}
let terminalCancels = 0
const promptStop = await bounded(scenario([openBody(textStream, () => terminalCancels++)]))
assert.ifError(promptStop.error)
assert.equal(terminalCancels, 1)
for (const response of [
  new Response('event: history\ndata: ' + 'x'.repeat(1_048_577)),
  jsonStream([['history', { history: { history_id: 'h'.repeat(257) } }], invoke, completion]),
  new Response('x'.repeat(65_537), { status: 404 }),
]) {
  const limited = await scenario([response])
  assert.ok(limited.error)
  assert.equal(limited.sent.length, 1)
  assert.deepEqual(limited.calls, [])
}

const { buildAgentV5Body, declaredAgentV5Tools, estimateAgentV5Tokens } = await import('../vendor/channel-pack/src/trae-agent-v5.ts')
const budgetTools = declaredAgentV5Tools([{ ...tool, description: '测'.repeat(60_000) }])
const budgetBody = buildAgentV5Body({
  identity: { deviceId: 'fixture' }, model, system: 'important'.repeat(30_000),
  messages: [{ role: 'user', content: '测'.repeat(350_000) + 'end' }],
}, budgetTools)
const trimmed = budgetBody.input.user_message.messages[0].text_content
assert.ok(trimmed.startsWith('important'.repeat(30_000)))
assert.match(trimmed, /end\n\n\[System note:/)
assert.ok(estimateAgentV5Tokens(trimmed) + estimateAgentV5Tokens(JSON.stringify(budgetBody.run_context.capabilities)) <= 180_000)

// Actual cross-origin redirect with loopback fixtures only. A 307 would forward
// X-Ide-Token, X-Cloudide-Token and the POST body if default fetch were used.
const { createServer } = await import('node:http')
const listen = async server => {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return 'http://127.0.0.1:' + server.address().port
}
const leaks = [], origins = []
const sink = createServer((req, res) => {
  leaks.push(req.headers)
  req.resume()
  res.end('unexpected target')
})
const target = await listen(sink)
const gateway = createServer((req, res) => {
  origins.push(req.headers)
  req.resume()
  res.writeHead(307, { Location: target + '/foreign' })
  res.end()
})
try {
  const agentHost = await listen(gateway)
  for (const agentV5 of [true, false]) {
    const adapter = new TraeAdapter({
      credentialRef: 'fixture', product: { ...TRAE, agentHost, agentV3: true, agentV5 },
      resolveCredential: async () => credential, refresh: assert.fail,
    })
    await assert.rejects(() => collect(adapter, baseOptions), { code: 'PERMISSION_DENIED', status: 307 })
  }
  assert.equal(origins.length, 2)
  assert.ok(origins.every(h => h['x-ide-token'] === credential.access_token))
  assert.deepEqual(leaks, [])
} finally {
  gateway.close()
  sink.close()
}

// ── 跨轮会话续接：真实 runAgentV5 的离线链路测试 ────────────────────────
const { runAgentV5 } = await import('../vendor/channel-pack/src/trae-agent-v5.ts')
const {
  peekAgentV5Session, dropAgentV5Session, agentV5MessageDigest,
} = await import('../vendor/channel-pack/src/trae-agent-v5-session.ts')

const chainIdentity = { userId: 'chain-uid', deviceId: 'chain-dev', machineId: 'chain-mach', accessToken: 'chain-token' }
const chainBase = { origin: 'https://trae.invalid', identity: chainIdentity, hints: {}, model }
const chainResponse = events => new Response(events.map(([event, data]) =>
  `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(''),
{ status: 200, headers: { 'content-type': 'text/event-stream' } })
const stopResponse = (contextId, historyId, delta = 'ok') => chainResponse([
  ['context_config', { context_id: contextId }],
  ['history', { history: { history_id: historyId } }],
  ['output_text_delta', { delta }],
  ['request_completion', { status: 'completed', finish_reason: 'stop' }],
])

// 1) 首轮发布 → 第二轮命中：第二轮必须发 delta（context_id + history_id_list + 单条新消息）
{
  const key = 'chain-key-1'
  dropAgentV5Session(key)
  const bodies = []
  const fetchImpl = async (_input, init) => {
    bodies.push(JSON.parse(init.body))
    return bodies.length === 1 ? stopResponse('ctx-chain', 'hist-1', 'first-ok') : stopResponse('ctx-chain', 'hist-2', 'second-ok')
  }
  const r1 = await runAgentV5({ ...chainBase, fetchImpl, resumeKey: key, messages: [{ role: 'user', content: 'first' }] })
  await r1.text()
  const published = peekAgentV5Session(key)
  assert.ok(published, '首轮完成后必须发布会话状态')
  assert.equal(published.contextId, 'ctx-chain')
  assert.deepEqual(published.history, ['hist-1'])
  assert.equal(published.turn.userMessageId, bodies[0].turn.user_message_id,
    '首轮发布必须从 snake_case 的请求 turn 读 userMessageId')
  assert.equal(published.turn.conversationId, bodies[0].turn.conversation_id)
  assert.equal(published.turn.agentRunId, bodies[0].turn.agent_run_id)
  assert.equal(published.count, 1)
  assert.equal(published.prefix, agentV5MessageDigest([{ role: 'user', content: 'first' }]))

  const next = [
    { role: 'user', content: 'first' },
    { role: 'assistant', content: 'first-ok' },
    { role: 'user', content: 'second' },
  ]
  const r2 = await runAgentV5({ ...chainBase, fetchImpl, resumeKey: key, messages: next })
  await r2.text()
  assert.equal(bodies.length, 2)
  const delta = bodies[1]
  assert.equal(delta.context_id, 'ctx-chain', '第二轮必须带 context_id')
  assert.deepEqual(delta.history_id_list, ['hist-1'], '第二轮必须带上一轮的 history 锚点')
  assert.equal(delta.input.user_message.messages[0].text_content, 'second', '第二轮只发新增的用户消息')
  assert.equal(delta.run_context, undefined, '续接轮不重发 run_context')
  assert.equal(delta.turn.user_message_id, bodies[0].turn.user_message_id, 'turn 三元组复用')
  assert.equal(delta.turn.conversation_id, bodies[0].turn.conversation_id)
  assert.equal(delta.turn.agent_run_id, bodies[0].turn.agent_run_id)
  assert.deepEqual(peekAgentV5Session(key)?.history, ['hist-1', 'hist-2'])

  // 隔离：换一个 resumeKey（等于换账号/会话）不得复用上面的锚点
  const otherKey = 'chain-key-other'
  dropAgentV5Session(otherKey)
  const otherBodies = []
  const otherFetch = async (_input, init) => {
    otherBodies.push(JSON.parse(init.body))
    return stopResponse('ctx-other', 'hist-other', 'other-ok')
  }
  const rOther = await runAgentV5({ ...chainBase, fetchImpl: otherFetch, resumeKey: otherKey, messages: next })
  await rOther.text()
  assert.equal(otherBodies[0].context_id, undefined, '不同 key 不得复用 context_id')
  assert.ok(otherBodies[0].run_context, '不同 key 必须走全量（带 run_context）')
  assert.deepEqual(otherBodies[0].history_id_list, [], '不同 key 的 history_id_list 必须为空')
  dropAgentV5Session(otherKey)
  dropAgentV5Session(key)
}

// 1b) 客户端编辑了上一轮 assistant 正文：不得续接旧快照，必须退回全量
{
  const key = 'chain-key-edited'
  dropAgentV5Session(key)
  const bodies = []
  const fetchImpl = async (_input, init) => {
    bodies.push(JSON.parse(init.body))
    return bodies.length === 1 ? stopResponse('ctx-ed', 'h-ed', 'original') : stopResponse('ctx-ed2', 'h-ed2', 'edited-ok')
  }
  const r1 = await runAgentV5({ ...chainBase, fetchImpl, resumeKey: key, messages: [{ role: 'user', content: 'q1' }] })
  await r1.text()
  const edited = [
    { role: 'user', content: 'q1' },
    { role: 'assistant', content: 'EDITED' },
    { role: 'user', content: 'q2' },
  ]
  const r2 = await runAgentV5({ ...chainBase, fetchImpl, resumeKey: key, messages: edited })
  await r2.text()
  const b = bodies[1]
  assert.equal(b.context_id, undefined, '编辑 assistant 后不得复用 context_id')
  assert.deepEqual(b.history_id_list, [], '编辑 assistant 后 history_id_list 必须为空')
  assert.ok(b.run_context, '编辑 assistant 后必须走全量（带 run_context）')
  assert.match(b.input.user_message.messages[0].text_content, /EDITED/, '全量必须带上编辑后的 assistant 文本')
  dropAgentV5Session(key)
}

// 2) 失败不发布：本轮失败后，该 key 不应留下任何会话
{
  const key = 'chain-key-fail'
  dropAgentV5Session(key)
  const fetchFail = async () => new Response(JSON.stringify({ code: 4001, message: 'invalid request' }),
    { status: 400, headers: { 'content-type': 'application/json' } })
  const failed = await runAgentV5({ ...chainBase, fetchImpl: fetchFail, resumeKey: key,
    messages: [{ role: 'user', content: 'fail' }] })
  await assert.rejects(() => failed.text())
  assert.equal(peekAgentV5Session(key), undefined, '失败轮不得发布会话')
  // 失败后紧接着再来一轮：必须走全量（不能带着残缺口径）
  const bodies = []
  const fetchOk = async (_input, init) => { bodies.push(JSON.parse(init.body)); return stopResponse('ctx-after-fail', 'h-af', 'ok') }
  const again = await runAgentV5({ ...chainBase, fetchImpl: fetchOk, resumeKey: key, messages: [{ role: 'user', content: 'again' }] })
  await again.text()
  assert.equal(bodies[0].context_id, undefined)
  assert.ok(bodies[0].run_context)
  dropAgentV5Session(key)
}

// 3) 并发：两个 runAgentV5 同时用同一个 key，只有最新占位的那支能发布
{
  const key = 'chain-key-concurrent'
  dropAgentV5Session(key)
  // 先建立一份基线会话
  const seedBodies = []
  const seedFetch = async (_input, init) => {
    seedBodies.push(JSON.parse(init.body))
    return stopResponse('ctx-seed', 'h-seed', 'seed-ok')
  }
  const seed = await runAgentV5({ ...chainBase, fetchImpl: seedFetch, resumeKey: key,
    messages: [{ role: 'user', content: 'seed' }] })
  await seed.text()
  assert.equal(peekAgentV5Session(key)?.contextId, 'ctx-seed')

  let releaseFirst
  const gate = new Promise(resolve => { releaseFirst = resolve })
  let firstStarted
  const firstStartedP = new Promise(resolve => { firstStarted = resolve })
  const concurrentCalls = []
  const concurrentFetch = async (_input, init) => {
    const body = JSON.parse(init.body)
    concurrentCalls.push(body)
    if (concurrentCalls.length === 1) {
      firstStarted()
      await gate
      // 续接轮必须沿用基线的 context_id（否则就是「context_id 中途变化」被判畸形）
      return stopResponse('ctx-seed', 'h-first', 'first-ok')
    }
    return stopResponse('ctx-concurrent-second', 'h-second', 'second-ok')
  }
  const concurrentMessages = [
    { role: 'user', content: 'seed' },
    { role: 'assistant', content: 'seed-ok' },
    { role: 'user', content: 'concurrent' },
  ]
  const firstRun = await runAgentV5({ ...chainBase, fetchImpl: concurrentFetch, resumeKey: key, messages: concurrentMessages })
  const firstText = firstRun.text()
  await firstStarted
  const secondRun = await runAgentV5({ ...chainBase, fetchImpl: concurrentFetch, resumeKey: key, messages: concurrentMessages })
  await secondRun.text()
  assert.equal(peekAgentV5Session(key)?.contextId, 'ctx-concurrent-second', '最新占位的那支应发布成功')
  releaseFirst()
  await firstText
  assert.equal(peekAgentV5Session(key)?.contextId, 'ctx-concurrent-second', '旧 token 的发布不得覆盖新会话')
  assert.equal(concurrentCalls[0].context_id, 'ctx-seed', '第一支应命中基线会话')
  assert.equal(concurrentCalls[1].context_id, undefined, '第二支在占位后应退回全量')
  dropAgentV5Session(key)
}

fs.rmSync(scratch, { recursive: true, force: true })
console.log('ok  TRAE v5: strict tools, refusal/usage, retry isolation, loop/cancel, limits, 307 and billing')
