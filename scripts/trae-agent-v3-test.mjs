/**
 * Regression: the agent-v3 task transport (on by default; an explicit
 * `DSH_TRAE_AGENT_V3=0`, `{on:false}` or the TRAE product switch disables it).
 *
 * Runs the real TraeAdapter against a fixture fetch, asserting the request it
 * builds, the SSE translation (thought / fragmented tool_call / turn_completion),
 * and the two-phase tool round trip via commit_toolcall_result.
 *
 * Run alone: node scripts/trae-agent-v3-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

/** 上游只对会话部分计额度：query + user_input + render_context（不含 raw_rules / 工具声明）。 */
const conversationBytes = body => Buffer.byteLength(JSON.stringify({
  query: body.query,
  user_input: body.user_input,
  render_context: body.render_context,
}), 'utf8')

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-trae-agent-v3-'))
process.env.DSH_CHANNEL_PACK_STATE_DIR = scratch
process.env.DSH_HOME = scratch
// Keep the verified default-on contract independent of the caller's profile.
delete process.env.DSH_TRAE_AGENT_V3
delete process.env.DSH_TRAE_AGENT_V5
delete process.env.DSH_TRAE_AGENT_INCREMENTAL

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
const billingRequests = []
let mode = 'tool'
let exhaustedOnceFired = false
const textStopStream = [
  'event: output',
  'data: {"response":"ok"}',
  '',
  'event: token_usage',
  'data: {"prompt_tokens":100,"completion_tokens":5,"total_tokens":105}',
  '',
  'event: turn_completion',
  'data: {"finish_reason":"stop"}',
  '',
].join('\n')
const fetchImpl = async (input, init) => {
  const url = new URL(String(input instanceof Request ? input.url : input))
  const body = init?.body === undefined ? undefined : typeof init.body === 'string' ? JSON.parse(init.body) : init.body
  if (url.pathname.endsWith('/get_session_usage')) {
    billingRequests.push({ body })
    return Response.json({})
  }
  requests.push({ path: url.pathname, headers: new Headers(init?.headers), body })
  if (url.pathname === '/api/agent/v3/create_agent_task') {
    if (mode === 'placeholder') {
      return new Response('event: tool_call\ndata: {"toolcall_id":"fake","tool_name":"client___trae_client_tool_slot_1","arguments":"{}"}\n\nevent: turn_completion\ndata: {}\n\n')
    }
    if (mode === 'length') {
      return new Response('event: thought\ndata: {"thought":"partial"}\n\nevent: turn_completion\ndata: {"finish_reason":"length"}\n\n')
    }
    if (mode === 'u002') {
      return Response.json({ code: 4011, message: 'access_rejected [U002]' }, { status: 403 })
    }
    if (mode === 'u002-stream') {
      return new Response('event: error\ndata: {"code":4011,"message":"access_rejected [U002]"}\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    if (mode === 'text') {
      return new Response(textStopStream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    if (mode === '4000105-once') {
      if (!exhaustedOnceFired) {
        exhaustedOnceFired = true
        return new Response('event: error\ndata: {"code":4000105,"message":"missing history count exceeded for session fixture"}\n\n',
          { status: 200, headers: { 'content-type': 'text/event-stream' } })
      }
      return new Response(textStopStream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    if (mode === '4000105') {
      return new Response('event: error\ndata: {"code":4000105,"message":"missing history count exceeded for session fixture"}\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    if (mode === '4000105-after-text') {
      return new Response('event: output\ndata: {"response":"partial"}\n\nevent: error\ndata: {"code":4000105,"message":"missing history count exceeded for session fixture"}\n\n',
        { status: 200, headers: { 'content-type': 'text/event-stream' } })
    }
    return new Response([
      'event: task_created',
      `data: ${JSON.stringify({ task_id: 'task-fixture', agent_run_id: 'run-fixture' })}`,
      '',
      'event: thought',
      `data: ${JSON.stringify({ thought: '', reasoning_content: 'checking' })}`,
      '',
      'event: tool_call',
      `data: ${JSON.stringify({ toolcall_id: 'call_A', tool_name: 'run_mcp', arguments: JSON.stringify({ args: { city: 'Paris' }, server_name: 'client', tool_name: 'get_weather' }) })}`,
      '',
      'event: token_usage',
      `data: ${JSON.stringify({ prompt_tokens: 100, completion_tokens: 20, total_tokens: 120 })}`,
      '',
      'event: turn_completion',
      'data: {"task_completion":false}',
      '',
    ].join('\n'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  if (url.pathname === '/api/agent/v3/commit_toolcall_result') {
    return new Response([
      'event: thought',
      `data: ${JSON.stringify({ thought: 'It is 18C.', reasoning_content: '' })}`,
      '',
      'event: turn_completion',
      'data: {"task_completion":true}',
      '',
      'event: token_usage',
      `data: ${JSON.stringify({ prompt_tokens: 120, completion_tokens: 8, total_tokens: 128 })}`,
      '',
    ].join('\n'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  throw new Error(`unexpected agent-v3 request: ${url.pathname} (${mode})`)
}

const { TraeAdapter } = await import('../vendor/channel-pack/src/trae-adapter.ts')
const { TRAE, traeUploadUrl } = await import('../vendor/channel-pack/src/trae-product.ts')
const agentV3Product = { ...TRAE, agentV3: true }
const adapter = new TraeAdapter({
  credentialRef: 'FIXTURE',
  resolveCredential: async () => credential,
  refresh: async () => { throw new Error('unexpected refresh') },
  fetchImpl,
  product: agentV3Product,
})

const collect = async options => {
  const chunks = []
  for await (const chunk of adapter.stream(options)) chunks.push(chunk)
  return chunks
}

const userMessage = { role: 'user', content: [{ type: 'text', text: 'weather in Paris?' }] }
const tool = {
  name: 'get_weather', description: 'Get weather',
  parameters: { type: 'object', properties: { city: { type: 'string' } } },
}

// ── turn 1: create_agent_task ──────────────────────────────────────────────
const chunks1 = await collect({ provider: 'trae', model, sessionId: 'session-fixture', messages: [userMessage], tools: [tool] })
assert.equal(requests.length, 1)
assert.equal(requests[0].path, '/api/agent/v3/create_agent_task', 'turn 1 must use the agent-v3 task transport')
const headers = requests[0].headers
assert.equal(headers.get('authorization'), 'Cloud-IDE-JWT fixture-token')
assert.match(headers.get('x-device-id'), /^\d{15}$/, 'device id is the derived 15-digit shape')
assert.match(headers.get('x-machine-id'), /^[0-9a-f]{64}$/, 'machine id is the derived 64-hex shape')
assert.equal(headers.get('x-app-version-code'), '20261124')
assert.equal(headers.get('x-ide-version-code'), '20261124')
assert.ok(headers.get('x-helios'), 'X-Helios satisfies the agent-v3 admission check')
assert.match(headers.get('x-medusa'), /^m[0-9a-f]{16}$/, 'X-Medusa is sent on agent-v3 requests')
const body1 = requests[0].body
assert.equal(billingRequests.at(-1)?.body.session_id, body1.session_id, 'billing queries the session_id sent to agent-v3')
assert.equal(body1.function, 'solo_agent')
assert.equal(body1.agent_type, 'solo_agent')
assert.equal(body1.config_name, model)
assert.match(body1.conversation_id, /^[0-9a-f]{24}$/, 'conversation id is the stable 24-hex form')
assert.equal(body1.available_tool_list.length, 16, 'available_tool_list meets the admission threshold')
assert.equal(body1.available_tool_list[0], 'client_get_weather', 'tools are declared with the client_ prefix')
assert.ok(body1.available_tool_list.slice(1).every(name => name.startsWith('client___trae_client_tool_slot_')),
  'the remaining slots are placeholders')
assert.equal(body1.mcp_tool_list[0].tools.length, 16, 'placeholder slots are declared in mcp_tool_list too')
assert.equal(body1.mcp_tool_list[0].tools[0].full_label, 'client_get_weather')
assert.equal(body1.mcp_tool_name.client.length, 16, 'mcp_tool_name declares the same 16 tools')
assert.equal(body1.mcp_tool_name.client[0], 'get_weather')
assert.ok(body1.mcp_tool_name.client.slice(1).every(name => name.startsWith('__trae_client_tool_slot_')),
  'mcp_tool_name lists the placeholder tool names')
assert.match(body1.user_input.messages[0].text_content, /weather in Paris/, 'prompt is in user_input.messages')
assert.match(body1.render_context.variables, /weather in Paris/, 'prompt is also in render_context.variables')
const toolBlock = chunks1.find(chunk => chunk.type === 'block-end' && chunk.block?.type === 'tool-call')
assert.ok(toolBlock, 'turn 1 must emit a tool-call block')
assert.equal(toolBlock.block.name, 'get_weather', 'run_mcp is unwrapped back to the declared tool')
assert.deepEqual(JSON.parse(toolBlock.block.arguments), { city: 'Paris' })
assert.equal(chunks1.at(-1).reason.kind, 'tool-calls')
const reasoning = chunks1.find(chunk => chunk.type === 'block-end' && chunk.block?.type === 'reasoning')
assert.equal(reasoning?.block?.text, 'checking', 'thought reasoning_content becomes a reasoning block')

// ── turn 2: commit_toolcall_result ────────────────────────────────────────
const messages2 = [
  userMessage,
  { role: 'assistant', content: [{ type: 'tool-call', id: 'call_A', name: 'get_weather', arguments: '{"city":"Paris"}' }] },
  { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call_A', content: [{ type: 'text', text: '{"temperature":18}' }] }] },
]
const chunks2 = await collect({ provider: 'trae', model, sessionId: 'session-fixture', messages: messages2, tools: [tool] })
assert.equal(requests.length, 2)
assert.equal(requests[1].path, '/api/agent/v3/commit_toolcall_result', 'a tool result turn must commit against the task')
const body2 = requests[1].body
assert.equal(billingRequests.at(-1).body.session_id, body1.session_id)
assert.equal(body2.task_id, 'task-fixture')
assert.equal(body2.conversation_id, body1.conversation_id, 'the commit names the same conversation')
assert.equal(body2.toolcall_results.length, 1)
assert.equal(body2.toolcall_results[0].toolcall_id, 'call_A')
assert.equal(body2.toolcall_results[0].toolcall_name, 'run_mcp', 'commit uses the raw upstream tool name')
assert.equal(body2.toolcall_results[0].agent_run_id, 'run-fixture', 'agent_run_id stays on each result')
assert.match(body2.toolcall_results[0].toolcall_resp, /18/)
const text2 = chunks2.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
assert.equal(text2, 'It is 18C.')
assert.equal(chunks2.filter(chunk => chunk.type === 'usage').at(-1)?.usage.totalTokens, 128, 'usage after turn_completion in the same chunk is retained')
assert.equal(chunks2.at(-1).reason.kind, 'stop')

mode = 'length'
const partial = await collect({ provider: 'trae', model, maxTokens: 4096, messages: [userMessage] })
assert.equal(requests.at(-1).body.max_tokens, undefined)
assert.equal(partial.at(-1).reason.kind, 'max-tokens')
assert.equal(partial.at(-1).traeRequestBudget, undefined, 'agent-v3 does not send a token budget')
assert.equal(requests.at(-1).body.available_tool_list.length, 16, 'a tool-less turn also meets the admission threshold')
assert.ok(requests.at(-1).body.available_tool_list.every(name => name.startsWith('client___trae_client_tool_slot_')))
assert.equal(requests.at(-1).body.mcp_tool_list[0].tools.length, 16, 'a tool-less turn declares all 16 placeholder tools')
assert.equal(requests.at(-1).body.mcp_tool_name.client.length, 16)

// ── explicit access rejection (4011 + access_rejected [U002]) ──────────────
mode = 'u002'
const beforeU002 = requests.length
await assert.rejects(
  () => collect({ provider: 'trae', model, sessionId: 'session-u002', messages: [userMessage] }),
  error => {
    assert.equal(error.code, 'PERMISSION_DENIED')
    assert.equal(error.status, 403)
    return true
  },
)
assert.equal(requests.length, beforeU002 + 1, 'an explicit U002 denial stops without a retry')

mode = 'u002-stream'
const beforeU002Stream = requests.length
await assert.rejects(
  () => collect({ provider: 'trae', model, sessionId: 'session-u002-stream', messages: [userMessage] }),
  error => {
    assert.equal(error.code, 'PERMISSION_DENIED')
    assert.equal(error.status, 403)
    return true
  },
)
assert.equal(requests.length, beforeU002Stream + 1, 'an in-stream U002 denial stops without a retry')

// ── agent-v3 session_id 轮次上限（4000105）──────────────────────────────
mode = 'text'
const rotateStart = requests.length
const rotateBillingStart = billingRequests.length
for (let i = 0; i < 4; i += 1) {
  await collect({ provider: 'trae', model, sessionId: 'session-rotate', messages: [userMessage] })
}
const rotated = requests.slice(rotateStart)
assert.equal(rotated.length, 4)
const rotatedIds = rotated.map(request => request.body.session_id)
assert.equal(rotatedIds[0], rotatedIds[1], 'first three wire sends keep the base session_id')
assert.equal(rotatedIds[1], rotatedIds[2])
assert.notEqual(rotatedIds[3], rotatedIds[0], 'the fourth wire send rotates session_id')
assert.match(rotatedIds[3], /^[0-9a-f]{24}$/, 'rotated session_id is a random 24-hex id')
assert.equal(new Set(rotated.map(request => request.body.conversation_id)).size, 1, 'conversation_id stays stable')
assert.deepEqual(
  billingRequests.slice(rotateBillingStart).map(request => request.body.session_id),
  rotatedIds,
  'billing lookup follows the rotated wire session_id instead of the original conversation UUID',
)

mode = '4000105-once'
exhaustedOnceFired = false
const beforeExhausted = requests.length
const recovered = await collect({ provider: 'trae', model, sessionId: 'session-exhausted-once', messages: [userMessage] })
const resent = requests.slice(beforeExhausted)
assert.equal(resent.length, 2, '4000105 before any output resends once on the same account')
assert.notEqual(resent[1].body.session_id, resent[0].body.session_id, 'the resend carries a new session_id')
assert.equal(resent[1].body.conversation_id, resent[0].body.conversation_id, 'conversation_id is unchanged')
assert.equal(recovered.at(-1).reason.kind, 'stop')

mode = '4000105'
const beforeExhaustedAlways = requests.length
await assert.rejects(
  () => collect({ provider: 'trae', model, sessionId: 'session-exhausted-always', messages: [userMessage] }),
  error => {
    assert.equal(error.code, 'INVALID_REQUEST')
    assert.equal(error.status, 400)
    return true
  },
)
assert.equal(requests.length, beforeExhaustedAlways + 2, 'a second 4000105 stops after one resend')

mode = '4000105-after-text'
const beforeExhaustedAfterText = requests.length
await assert.rejects(
  () => collect({ provider: 'trae', model, sessionId: 'session-exhausted-after', messages: [userMessage] }),
  error => {
    assert.equal(error.code, 'INVALID_REQUEST')
    return true
  },
)
assert.equal(requests.length, beforeExhaustedAfterText + 1, '4000105 after output is not replayed')

mode = 'placeholder'
await assert.rejects(() => collect({ provider: 'trae', model, sessionId: 'slot-test', messages: [userMessage], tools: [tool] }),
  { code: 'TOOL_ARGUMENTS_INVALID' })

// ── module-level regressions ──────────────────────────────────────────────
const errors = await import('../vendor/channel-pack/src/trae-errors.ts')
assert.equal(errors.classifyTraeError(403, '{"code":4011,"message":"access_rejected [U002]"}'), 'access-rejected')
assert.equal(errors.classifyTraeError(200, '{"code":4011,"message":"slow down"}'), 'identity',
  'a plain 4011 stays an identity/rate-limit refusal')
assert.equal(errors.shouldRotateTraeAccount('access-rejected'), false, 'an explicit denial does not rotate accounts')
assert.equal(errors.recordsTraeRateLimit('access-rejected'), false, 'an explicit denial does not cool down the model')
const mod = await import('../vendor/channel-pack/src/trae-agent-v3.ts')
assert.deepEqual(mod.mergeAgentV3ToolArguments(['{"city":"Pa', 'ris"}']), { city: 'Paris' })
assert.throws(() => mod.mergeAgentV3ToolArguments(['{"city":"Pa']), { code: 'TOOL_ARGUMENTS_INVALID' })
await assert.rejects(
  () => mod.translateAgentV3Response(new Response('event: tool_call\ndata: {"tool_name":"undeclared"}\n\nevent: turn_completion\ndata: {}\n\n'), {
    conversationId: 'undeclared-tool', knownTools: new Set(['get_weather']),
  }).text(),
  { code: 'TOOL_ARGUMENTS_INVALID' },
)
assert.deepEqual(
  mod.mergeAgentV3ToolArguments(['{"file_path":"c:\\\\Users\\\\zh"}', '{"file_path":"ang\\\\.trae-cn\\\\"}', '{"file_path":"attachments\\\\a.md"}']),
  { file_path: 'c:\\Users\\zhang\\.trae-cn\\attachments\\a.md' },
  'fragmented string arguments are concatenated, not overwritten',
)
assert.deepEqual(
  mod.unwrapAgentV3ToolCall('run_mcp', { args: { city: 'Paris' }, tool_name: 'get_weather' }, new Set()),
  { name: 'get_weather', args: { city: 'Paris' } },
)
for (const name of ['__trae_client_tool_slot_0', 'client___trae_client_tool_slot_1']) {
  const specs = mod.buildAgentV3ToolSpecs([tool])
  assert.ok(!specs.known.includes(name))
  await assert.rejects(() => mod.translateAgentV3Response(new Response(
    'event: tool_call\ndata: {"toolcall_id":"valid","tool_name":"client_get_weather","arguments":"{}"}\n\n' +
    'event: tool_call\ndata: ' + JSON.stringify({ toolcall_id: 'placeholder', tool_name: name, arguments: '{}' }) +
    '\n\nevent: turn_completion\ndata: {}\n\n',
  ), { conversationId: 'placeholder', knownTools: new Set(specs.known) }).text(), { code: 'TOOL_ARGUMENTS_INVALID' })
}
assert.equal(mod.inlineAgentV3LocalFiles, undefined, 'conversation paths must not trigger local file reads')
assert.equal(mod.readTraeFileAsText, undefined, 'the local file reader is removed from the agent-v3 module')

// 没有 turn_completion 的 EOF 是中断，不能伪装成正常 stop。
const thoughtEof = [
  'event: thought',
  `data: ${JSON.stringify({ thought: '', reasoning_content: 'unfinished' })}`,
  '',
].join('\n')
await assert.rejects(
  () => mod.translateAgentV3Response(new Response(thoughtEof), { conversationId: 'thought-eof' }).text(),
  { code: 'STREAM_CUT' },
)

// 半个工具调用随后 EOF：不得发空参数调用，也不得留下待提交上下文。
let partialAccepted = false
const partialToolKey = 'partial-tool-eof'
const partialToolEof = [
  'event: task_created',
  'data: {"task_id":"task-partial","agent_run_id":"run-partial"}',
  '',
  'event: tool_call',
  `data: ${JSON.stringify({ toolcall_id: 'call_partial', tool_name: 'get_weather', arguments: '{"city":"Par' })}`,
  '',
].join('\n')
await assert.rejects(
  () => mod.translateAgentV3Response(new Response(partialToolEof), {
    conversationId: partialToolKey, onComplete: () => { partialAccepted = true },
    knownTools: new Set(['get_weather']),
  }).text(),
  { code: 'STREAM_CUT' },
)
assert.equal(partialAccepted, false)
let errorCount = 0
await assert.rejects(() => mod.translateAgentV3Response(new Response(new ReadableStream({
  start(controller) { controller.error(new Error('fixture read error')) },
})), { conversationId: 'read-failure', onError: () => { errorCount++ } }).text(), /fixture read error/)
assert.equal(errorCount, 1, 'reader exceptions invalidate the pending plan')

// 终态后同块 usage 要保留；提前关闭翻译流时必须取消未结束的源流。
let sourceCancels = 0
const terminalAndUsage = [
  'event: turn_completion',
  'data: {"task_completion":true,"status":"success"}',
  '',
  'event: token_usage',
  'data: {"prompt_tokens":9,"completion_tokens":3,"total_tokens":12}',
  '',
  '',
].join('\n')
const neverEndingSource = new ReadableStream({
  start(controller) {
    controller.enqueue(new TextEncoder().encode(terminalAndUsage))
  },
  cancel() {
    sourceCancels += 1
  },
})
const terminalText = await mod.translateAgentV3Response(new Response(neverEndingSource), {
  conversationId: 'terminal-usage',
}).text()
const usageAt = terminalText.indexOf('event: token_usage')
const doneAt = terminalText.indexOf('event: done')
assert.ok(usageAt >= 0 && doneAt > usageAt, 'trailing usage precedes the translated done event')
assert.equal(sourceCancels, 1, 'an early terminal response cancels the underlying source stream')
await assert.rejects(() => mod.translateAgentV3Response(new Response(terminalAndUsage.replace('success', 'failed')),
  { conversationId: 'failed' }).text(), { code: 'STREAM_CUT' })

let uploadStep = 0
const uploadFetch = async (input, init) => {
  assert.equal(init.redirect, 'manual')
  uploadStep += 1
  const url = String(input)
  if (url.endsWith('/get_resource_upload_url')) {
    return Response.json({ store_infos: [{ store_uri: 'bucket/img.png', auth: 'upload-auth' }], session_key: 'session-key', upload_hosts: ['upload.trae.cn'] })
  }
  if (url === 'https://upload.trae.cn/bucket/img.png') return Response.json({ success: 0 })
  if (url.endsWith('/commit_resource_upload_result')) return Response.json({})
  throw new Error(`unexpected upload URL ${url}`)
}
const imageId = await mod.uploadAgentV3Image(uploadFetch, 'https://trae.example', { userId: 'u', deviceId: '1'.repeat(15), machineId: 'a'.repeat(64), accessToken: 't' }, {}, Buffer.from('png'), 'image/png')
assert.equal(imageId, 'bucket/img.png')
assert.equal(uploadStep, 3, 'image upload is URL → PUT → commit')

const uploadIdentity = { userId: 'u', deviceId: '1', machineId: 'm', accessToken: 'fixture-login-jwt' }
const signed = 'https://assets-cdn.example.com/files/photo.png?signature=a%2Fb%3D'
for (const [host, uri, expected] of [
  ['bucket.tos-cn-guangzhou.volces.com', 'path/image.png', 'https://bucket.tos-cn-guangzhou.volces.com/path/image.png'],
  ['https://upload-cdn.example.com:443/', '/bucket/p.png', 'https://upload-cdn.example.com/bucket/p.png'],
  ['', signed, signed],
]) {
  const uploads = []
  await mod.uploadAgentV3Image(async (input, init) => {
    if (init.method === 'PUT') {
      uploads.push({ input, init })
      return new Response(null, { status: 200 })
    }
    if (input.endsWith('/commit_resource_upload_result')) return Response.json({})
    return Response.json({ store_infos: [{ store_uri: uri, auth: 'per-object' }], upload_hosts: [host] })
  }, 'https://trae.example', uploadIdentity, {}, Buffer.from('photo'), 'image/png')
  assert.equal(uploads.length, 1)
  const { input, init } = uploads[0]
  assert.equal(input, expected)
  assert.equal(init.redirect, 'manual')
  assert.equal(init.credentials, 'omit')
  const headers = new Headers(init.headers)
  assert.equal(headers.get('authorization'), 'per-object')
  assert.deepEqual([...headers.keys()].sort(), ['authorization', 'content-crc32', 'content-type'])
  assert.doesNotMatch(JSON.stringify([...headers]), /fixture-login-jwt/)
}

for (const store_uri of [
  'https://127.0.0.1/object', 'http://upload.trae.cn/object', 'https://upload.trae.cn.evil.test/image',
  '//10.0.1.2/', 'https://[::1]/', 'https://u@upload.trae.cn/image', 'https://upload.trae.cn:8080/a',
  'https://8.8.8.8/file', 'https://[2001:db8::42]/file', 'https://[::ffff:127.0.0.1]/file',
  'https://127.1/x', 'https://0x7f000001/x', 'https://2130706433/x', 'https://localhost/x',
  'https://foo.localhost/x', 'https://host.LOCAL./x', 'https://host.internal/x', 'https://metadata/x',
  'https://@cdn.example.com/x', 'https://cdn.example.com/#fragment', 'https:///cdn.example.com/x',
  'https://cdn.example.com\\@example.com/file', 'https://cdn.example.com/a/../b',
  '../private', '/a/%2e%2e/private', '/%2f%2fhost/object', 'https:malformed', 'data:image/png,invalid',
]) {
  let calls = 0
  await assert.rejects(() => mod.uploadAgentV3Image(async () => {
    calls++
    return Response.json({ store_infos: [{ store_uri, auth: 'fixture' }], upload_hosts: ['upload.trae.cn'] })
  }, 'https://trae.example', { userId: 'u', deviceId: '1', machineId: 'm', accessToken: 't' }, {}, Buffer.from('png'), 'image/png'),
  /untrusted image upload URL/)
  assert.equal(calls, 1, 'untrusted metadata never reaches PUT')
}
for (const host of ['localhost', 'node.internal', '10.0.0.1', 'https://cdn.example.com:8443', 'https://cdn.example.com/base',
  'https://cdn.example.com?next=', 'cdn.example.com@public.example.com', 'http://cdn.example.com']) {
  assert.throws(() => traeUploadUrl(host, 'file.png'), /untrusted image upload URL/)
}
for (const auth of ['per-object', uploadIdentity.accessToken, 'Cloud-IDE-JWT ' + uploadIdentity.accessToken,
  'Bearer\t' + uploadIdentity.accessToken]) {
  const requests = []
  await assert.rejects(() => mod.uploadAgentV3Image(async (url, init) => {
    requests.push(init.method)
    if (init.method === 'PUT') return new Response(null, { status: 307, headers: { location: 'https://other.example.com/private' } })
    return Response.json({ store_infos: [{ store_uri: signed, auth }] })
  }, 'https://trae.example', uploadIdentity, {}, Buffer.from('photo'), 'image/png'), /image upload/i)
  assert.deepEqual(requests, auth === 'per-object' ? ['POST', 'PUT'] : ['POST'])
}

// ── tool-result images are uploaded and committed with the result ──────────
const imageRequests = []
const imageController = new AbortController()
const imageFetch = async (input, init) => {
  const url = new URL(String(input instanceof Request ? input.url : input))
  if (url.pathname.endsWith('/get_session_usage')) return Response.json({})
  const body = init?.body === undefined ? undefined : typeof init.body === 'string' ? JSON.parse(init.body) : init.body
  imageRequests.push({ path: url.pathname, host: url.hostname, body, signal: init.signal })
  if (url.pathname === '/api/agent/v3/create_agent_task') {
    return new Response([
      'event: task_created',
      `data: ${JSON.stringify({ task_id: 'task-image', agent_run_id: 'run-image' })}`,
      '',
      'event: tool_call',
      `data: ${JSON.stringify({ toolcall_id: 'call_img', tool_name: 'run_mcp', arguments: JSON.stringify({ args: { file_path: 'x.png' }, server_name: 'client', tool_name: 'view_image' }) })}`,
      '',
      'event: turn_completion',
      'data: {"task_completion":false}',
      '',
    ].join('\n'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  if (url.pathname.endsWith('/get_resource_upload_url')) {
    return Response.json({ store_infos: [{ store_uri: 'bucket/tool.png', auth: 'upload-auth' }], session_key: 'session-key', upload_hosts: ['upload.trae.cn'] })
  }
  if (url.hostname === 'upload.trae.cn') return Response.json({ success: 0 })
  if (url.pathname.endsWith('/commit_resource_upload_result')) return Response.json({})
  if (url.pathname === '/api/agent/v3/commit_toolcall_result') {
    return new Response([
      'event: thought',
      `data: ${JSON.stringify({ thought: 'It is a green square.', reasoning_content: '' })}`,
      '',
      'event: turn_completion',
      'data: {"task_completion":true}',
      '',
    ].join('\n'), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  throw new Error(`unexpected image probe request: ${url.pathname}`)
}
const imageAdapter = new TraeAdapter({
  credentialRef: 'FIXTURE',
  resolveCredential: async () => credential,
  refresh: async () => { throw new Error('unexpected refresh') },
  fetchImpl: imageFetch,
  fetchRemoteModels: async () => [{ id: model, name: model, multimodal: true, function: 'solo_agent', contextWindow: 200_000 }],
  readImage: async () => ({ mediaType: 'image/png', data: Buffer.from('fake-png') }),
  product: agentV3Product,
})
const imgUser = { role: 'user', content: [{ type: 'text', text: 'what is in the image?' }] }
const imgCall = { role: 'assistant', content: [{ type: 'tool-call', id: 'call_img', name: 'view_image', arguments: '{"file_path":"x.png"}' }] }
const imgResult = {
  role: 'user',
  content: [{
    type: 'tool-result', toolCallId: 'call_img', isError: true,
    content: [
      { type: 'text', text: '<path>x.png</path>' },
      { type: 'image', attachment: { attachmentId: 'sha256:tool-image', mediaType: 'image/png' } },
    ],
  }],
}
const viewImageTool = { name: 'view_image', description: 'View an image', parameters: { type: 'object', properties: {} } }
for await (const _ of imageAdapter.stream({
  provider: 'trae', model, sessionId: 'session-image', messages: [imgUser], tools: [viewImageTool],
})) { /* turn 1: create the task */ }
const imgChunks = []
for await (const chunk of imageAdapter.stream({
  provider: 'trae', model, sessionId: 'session-image',
  messages: [imgUser, imgCall, imgResult],
  signal: imageController.signal,
  tools: [viewImageTool],
})) imgChunks.push(chunk)
const commitReq = imageRequests.find(req => req.path === '/api/agent/v3/commit_toolcall_result')
assert.ok(commitReq, 'the tool result turn commits')
assert.equal(commitReq.body.toolcall_results[0].toolcall_status, 'error')
assert.ok(imageRequests.slice(1).every(request => request.signal === imageController.signal), 'all upload and commit requests can be cancelled')
assert.deepEqual(
  commitReq.body.toolcall_results[0].images,
  [{ url: 'bucket/tool.png', media_type: 'image/png' }],
  'tool-result images are uploaded and sent with the commit result',
)
assert.ok(imageRequests.some(req => req.path.endsWith('/get_resource_upload_url')), 'the tool-result image goes through the resource upload API')
assert.equal(imgChunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), 'It is a green square.')

// ── oversize transcript is compressed under the dual prompt/body budgets ──
mode = 'text'
const bigParts = []
for (let i = 0; i < 12; i += 1) {
  bigParts.push({
    role: i % 2 === 0 ? 'user' : 'assistant',
    content: [{ type: 'text', text: `回合 ${i} ` + '喵'.repeat(40000) }],
  })
}
const bigMessages = [...bigParts, { role: 'user', content: [{ type: 'text', text: '最后一条必须保留' }] }]
await collect({ provider: 'trae', model, sessionId: 'session-oversize', messages: bigMessages, tools: [tool] })
const large = requests.at(-1).body
const varsLarge = JSON.parse(large.render_context.variables)
assert.ok(Buffer.byteLength(varsLarge.input, 'utf8') <= mod.TRAE_AGENT_V3_PROMPT_MAX_BYTES, 'prompt stays within the upstream prompt budget')
assert.match(varsLarge.input, /earlier message\(s\) omitted/, 'old messages are folded into an omission marker')
assert.match(varsLarge.input, /最后一条必须保留/, 'the newest message is kept')
assert.equal(large.user_input.messages[0].text_content, varsLarge.input, 'all prompt copies stay identical')
assert.equal(varsLarge.raw_input, varsLarge.input)
assert.equal(varsLarge.user_input, varsLarge.input)
assert.equal(large.query, large.user_input.query)
assert.equal(JSON.parse(large.query)[0].data.content, varsLarge.input)
assert.ok(Buffer.byteLength(large.query, 'utf8') <= 128 * 1024, 'query stays under the measured 128 KiB limit')
assert.ok(conversationBytes(large) <= mod.TRAE_AGENT_V3_BODY_MAX_BYTES, 'conversation body stays within the upstream body budget')

// ── pinned user requests survive a long tool chain during full transcript trimming ──
{
  const identity = { userId: 'u', deviceId: 'd', machineId: 'm', accessToken: 'token' }
  const prompt = [
    { role: 'user', content: [{ type: 'text', text: '第 25 轮任务：清理版本号并检查 7 项完成情况' }] },
    ...Array.from({ length: 8 }, (_, i) => i % 2 === 0
      ? { role: 'assistant', content: [{ type: 'text', text: `旧记录 ${i} ` + '喵'.repeat(40000) }] }
      : { role: 'tool', tool_call_id: `call_${i}`, content: [{ type: 'text', text: `工具输出 ${i} ` + '喵'.repeat(40000) }] }),
    { role: 'user', content: [{ type: 'text', text: '补充说明：请基于完整会话历史重新检查并完成任务' }] },
  ]
  const body = mod.buildAgentV3Body(prompt, model, {
    identity, conversationId: 'c-pinned-user', sessionId: 's-pinned-user',
    toolSpecs: mod.buildAgentV3ToolSpecs([]),
  })
  const vars = JSON.parse(body.render_context.variables)
  assert.ok(Buffer.byteLength(vars.input, 'utf8') <= mod.TRAE_AGENT_V3_PROMPT_MAX_BYTES, 'pinned transcript stays within the prompt budget')
  assert.match(vars.input, /第 25 轮任务：清理版本号/, 'older user task survives tool-chain trimming')
  assert.match(vars.input, /补充说明：请基于完整会话历史/, 'latest user explanation survives tool-chain trimming')
  assert.match(vars.input, /earlier message\(s\) omitted/, 'trimmed tool chain still reports omissions')
  assert.equal(body.user_input.messages[0].text_content, vars.input, 'pinned transcript copies stay identical')
}

// ── dual-budget boundary: prompt over budget while untrimmed body stays under body budget ──
{
  const identity = { userId: 'u', deviceId: 'd', machineId: 'm', accessToken: 'token' }
  const prompt = [
    { role: 'user', content: [{ type: 'text', text: 'A'.repeat(55 * 1024) }] },
    { role: 'assistant', content: [{ type: 'text', text: 'B'.repeat(55 * 1024) }] },
    { role: 'user', content: [{ type: 'text', text: 'newest-message' }] },
  ]
  const rawPromptBytes = prompt.reduce((sum, m) => sum + Buffer.byteLength(m.content[0].text, 'utf8'), 0)
  assert.ok(rawPromptBytes > mod.TRAE_AGENT_V3_PROMPT_MAX_BYTES, 'fixture prompt exceeds the prompt budget')
  const body = mod.buildAgentV3Body(prompt, model, {
    identity, conversationId: 'c-prompt-over', sessionId: 's-prompt-over',
    toolSpecs: mod.buildAgentV3ToolSpecs([]),
  })
  const vars = JSON.parse(body.render_context.variables)
  assert.ok(Buffer.byteLength(vars.input, 'utf8') <= mod.TRAE_AGENT_V3_PROMPT_MAX_BYTES)
  assert.match(vars.input, /earlier message\(s\) omitted/, 'prompt-over case trims older transcript')
  assert.match(vars.input, /newest-message/)
  assert.equal(body.user_input.messages[0].text_content, vars.input, 'prompt-over case keeps copies identical')
  assert.ok(Buffer.byteLength(body.query, 'utf8') <= 128 * 1024)
  assert.ok(conversationBytes(body) <= mod.TRAE_AGENT_V3_BODY_MAX_BYTES)
}

// ── large raw_rules / tool declarations must not shrink the transcript ──
{
  const identity = { userId: 'u', deviceId: 'd', machineId: 'm', accessToken: 'token' }
  const prompt = [
    { role: 'user', content: [{ type: 'text', text: 'kept-message-' + 'x'.repeat(20 * 1024) }] },
    { role: 'assistant', content: [{ type: 'text', text: 'assistant-' + 'y'.repeat(20 * 1024) }] },
    { role: 'user', content: [{ type: 'text', text: 'newest-system-case' }] },
  ]
  const rawPromptBytes = prompt.reduce((sum, m) => sum + Buffer.byteLength(m.content[0].text, 'utf8'), 0)
  assert.ok(rawPromptBytes < mod.TRAE_AGENT_V3_PROMPT_MAX_BYTES)
  const body = mod.buildAgentV3Body(prompt, model, {
    identity, conversationId: 'c-system-large', sessionId: 's-system-large',
    system: 's'.repeat(700 * 1024),
    toolSpecs: mod.buildAgentV3ToolSpecs([{ name: 'big_tool', description: 'd'.repeat(200 * 1024), parameters: { type: 'object', properties: {} } }]),
  })
  const vars = JSON.parse(body.render_context.variables)
  assert.ok(!/earlier message\(s\) omitted/.test(vars.input), 'large raw_rules/tools must not trim the transcript')
  assert.equal(vars.input, body.user_input.messages[0].text_content)
  assert.ok(Buffer.byteLength(body.query, 'utf8') <= 128 * 1024)
  assert.ok(conversationBytes(body) <= mod.TRAE_AGENT_V3_BODY_MAX_BYTES)
  assert.ok(Buffer.byteLength(JSON.stringify(body)) > mod.TRAE_AGENT_V3_BODY_MAX_BYTES, 'non-conversation fields are outside the measured quota')
}

// ── dual-budget boundary: query/conversation over budget while original prompt stays under prompt budget ──
{
  const identity = { userId: 'u', deviceId: 'd', machineId: 'm', accessToken: 'token' }
  const quotes = '"'.repeat(35 * 1024)
  const prompt = [
    { role: 'user', content: [{ type: 'text', text: 'old-' + quotes }] },
    { role: 'assistant', content: [{ type: 'text', text: 'middle-' + quotes }] },
    { role: 'user', content: [{ type: 'text', text: 'newest-escape-case' }] },
  ]
  const rawPromptBytes = prompt.reduce((sum, m) => sum + Buffer.byteLength(m.content[0].text, 'utf8'), 0)
  assert.ok(rawPromptBytes < mod.TRAE_AGENT_V3_PROMPT_MAX_BYTES, 'fixture prompt stays under the prompt budget')
  const body = mod.buildAgentV3Body(prompt, model, {
    identity, conversationId: 'c-body-over', sessionId: 's-body-over',
    toolSpecs: mod.buildAgentV3ToolSpecs([]),
  })
  const vars = JSON.parse(body.render_context.variables)
  assert.ok(Buffer.byteLength(body.query, 'utf8') <= mod.TRAE_AGENT_V3_QUERY_MAX_BYTES, 'escaped query is trimmed to its budget')
  assert.ok(conversationBytes(body) <= mod.TRAE_AGENT_V3_BODY_MAX_BYTES, 'escaped conversation is trimmed to the body budget')
  assert.ok(Buffer.byteLength(vars.input, 'utf8') < rawPromptBytes, 'escaping-over case shrinks the transcript itself')
  assert.match(vars.input, /newest-escape-case/, 'newest message survives trimming')
  assert.equal(vars.input, body.user_input.messages[0].text_content, 'all prompt copies stay identical')
  assert.equal(vars.input, vars.raw_input)
  assert.equal(JSON.parse(body.query)[0].data.content, vars.input)
}

// ── default on, env flag and product switch ──────────────────────────────
const routePaths = []
const routingFetch = async (input) => {
  const path = new URL(String(input instanceof Request ? input.url : input)).pathname
  if (path === '/api/v1/commercial/get_session_usage') return Response.json({})
  routePaths.push(path)
  if (path === '/api/agent/v3/create_agent_task') {
    return new Response(textStopStream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  if (path === '/api/agent/v3/llm_utils_chat') {
    return new Response('event: output\ndata: {"response":"ok"}\n\nevent: done\ndata: {"finish_reason":"stop"}\n\n', { status: 200 })
  }
  throw new Error(`unexpected routing request: ${path}`)
}
const routingAdapter = product => new TraeAdapter({
  credentialRef: 'FIXTURE',
  resolveCredential: async () => credential,
  refresh: async () => { throw new Error('unexpected refresh') },
  fetchImpl: routingFetch,
  ...product === undefined ? {} : { product },
})
delete process.env.DSH_TRAE_AGENT_V3
for await (const _ of routingAdapter().stream({ provider: 'trae', model, sessionId: 'session-default-on', messages: [userMessage] })) { /* drain */ }
assert.equal(routePaths.at(-1), '/api/agent/v3/create_agent_task', 'agent-v3 is on by default')
process.env.DSH_TRAE_AGENT_V3 = '1'
for await (const _ of routingAdapter().stream({ provider: 'trae', model, sessionId: 'session-env-on', messages: [userMessage] })) { /* drain */ }
assert.equal(routePaths.at(-1), '/api/agent/v3/create_agent_task', 'the env flag enables agent-v3')
process.env.DSH_TRAE_AGENT_V3 = '0'
// 挂载时的 product 用 getter 读偏好（见 channel-pack 的 index.ts），环境变量优先于文件。
const envGetterProduct = { ...TRAE, get agentV3() { return TRAE.agentV3 } }
for await (const _ of routingAdapter(envGetterProduct).stream({ provider: 'trae', model, sessionId: 'session-env-off', messages: [userMessage] })) { /* drain */ }
assert.equal(routePaths.at(-1), '/api/agent/v3/llm_utils_chat', 'an explicit env off turns the mounted product switch off')
for await (const _ of routingAdapter({ ...TRAE, agentV3: false }).stream({ provider: 'trae', model, sessionId: 'session-product-off', messages: [userMessage] })) { /* drain */ }
assert.equal(routePaths.at(-1), '/api/agent/v3/llm_utils_chat', 'the product switch off keeps the legacy route')
delete process.env.DSH_TRAE_AGENT_V3

// ── runtime bundles carry the same dual-budget logic, without tail-only shrinking ──
for (const bundle of ['../vendor/channel-pack/pack.js', '../packages/standalone/channels/business.mjs']) {
  const text = fs.readFileSync(new URL(bundle, import.meta.url), 'utf8')
  assert.ok(text.includes('TRAE_AGENT_V3_PROMPT_MAX_BYTES = 100 * 1024'), `${bundle} carries the 100 KiB prompt budget`)
  assert.ok(text.includes('TRAE_AGENT_V3_BODY_MAX_BYTES = 720 * 1024'), `${bundle} carries the 720 KiB body budget`)
  assert.ok(text.includes('TRAE_AGENT_V3_QUERY_MAX_BYTES = 120 * 1024'), `${bundle} carries the 120 KiB query budget`)
  assert.ok(!text.includes('V3_INPUT_MAX'), `${bundle} must not reintroduce tail-only prompt shrinking`)
}

fs.rmSync(scratch, { recursive: true, force: true })
console.log('ok  trae agent-v3: default-on create_agent_task body/tools, SSE translation, tool-call commit round trip, image upload, env/product switches')
