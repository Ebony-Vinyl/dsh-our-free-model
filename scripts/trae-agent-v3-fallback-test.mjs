import { readTask } from './trae-task-fixture.mjs'
/**
 * Regression: a turn the legacy SOLO route refuses is served by agent-v3.
 *
 * TRAE closed `llm_utils_chat` / `llm_raw_chat` for a set of accounts: those
 * routes answer `403 {"code":4011,"message":"access_rejected [U002]"}`. The
 * same accounts keep working on the agent-v3 route
 * (`POST /api/agent/v3/create_agent_task`), which has its own admission
 * check, and on the official web app, which uses agent-v3 as well.
 *
 * The adapter used to end such a turn with a bare 403. This test asserts the
 * turn is retried through agent-v3 instead, and that the retry does not
 * happen when agent-v3 itself is the route that failed.
 *
 * Run: node scripts/trae-agent-v3-fallback-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-trae-agent-v3-fallback-'))
process.env.DSH_CHANNEL_PACK_STATE_DIR = scratch
process.env.DSH_HOME = scratch
// The fallback is what this test covers, so both opt-in transports stay off.
process.env.DSH_TRAE_REMOTE_SESSION = '0'
delete process.env.DSH_TRAE_AGENT_V3
process.env.DSH_TRAE_AGENT_V5 = '0'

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

const credential = {
  access_token: 'fixture-token', refresh_token: '', uid: '7300000000000000001',
  machine_id: 'a'.repeat(64), device_id: 'b'.repeat(32),
}

// The refusal the legacy route now answers with.
const accessRejectedBody = JSON.stringify({ code: 4011, message: 'access_rejected [U002]' })

const agentV3Stream = [
  'event: task_created',
  'data: {"task_id":"task-fixture","agent_run_id":"run-fixture"}',
  '',
  'event: agent_status',
  'data: {"agents":[{"agent_run_id":"run-fixture","status":"running"}]}',
  '',
  'event: thought',
  `data: ${JSON.stringify({ thought: 'served by agent-v3' })}`,
  '',
  'event: token_usage',
  'data: {"prompt_tokens":5,"completion_tokens":3,"total_tokens":8}',
  '',
  'event: agent_status',
  'data: {"agents":[{"agent_run_id":"run-fixture","status":"completed"}]}',
  '',
  'event: turn_completion',
  'data: {"agent_run_id":"run-fixture"}',
  '',
].join('\n')

const requests = []
const fetchImpl = async (input, init) => {
  const url = new URL(String(input instanceof Request ? input.url : input))
  requests.push({ method: init?.method ?? 'GET', path: url.pathname, headers: new Headers(init?.headers), body: init?.body })
  if (url.pathname.endsWith('/get_session_usage')) return Response.json({})
  if (url.pathname === '/api/agent/v3/llm_utils_chat' || url.pathname === '/api/ide/v2/llm_raw_chat') {
    // The legacy route refuses the turn outright.
    return new Response(accessRejectedBody, {
      status: 403, headers: { 'content-type': 'application/json' },
    })
  }
  if (url.pathname === '/api/agent/v3/create_agent_task') {
    return new Response(agentV3Stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  throw new Error(`unexpected request: ${init?.method ?? 'GET'} ${url.pathname}`)
}

const { TraeAdapter } = await import('../vendor/channel-pack/src/trae-adapter.ts')
const adapter = new TraeAdapter({
  credentialRef: 'FIXTURE',
  resolveCredential: async () => credential,
  refresh: async () => { throw new Error('unexpected refresh') },
  fetchImpl,
})

const chunks = []
for await (const chunk of adapter.stream({
  provider: 'trae', model: 'deepseek-v4.1-flash',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
})) chunks.push(chunk)

const paths = requests.map(request => request.path)
assert.ok(paths.includes('/api/agent/v3/llm_utils_chat'), 'the legacy route is tried first')
assert.ok(
  paths.includes('/api/agent/v3/create_agent_task'),
  'a refused turn is retried through agent-v3',
)
assert.equal(
  paths.indexOf('/api/agent/v3/create_agent_task') > paths.indexOf('/api/agent/v3/llm_utils_chat'),
  true,
  'agent-v3 is tried after the legacy route refused the turn',
)

const agentV3Request = requests.find(request => request.path === '/api/agent/v3/create_agent_task')
assert.equal(agentV3Request.method, 'POST')
assert.equal(agentV3Request.headers.get('authorization'), 'Cloud-IDE-JWT fixture-token')
// The admission gate TRAE added on 2026-12-26.
assert.equal(agentV3Request.headers.get('x-helios'), '1:ofm:agent')
assert.match(agentV3Request.headers.get('x-medusa') ?? '', /^m[0-9a-f]{8,}$/)
const agentV3Body = readTask(agentV3Request)
assert.ok(agentV3Request.headers.has('x-request-pin'))
assert.equal(typeof agentV3Body.conversation_id, 'string')
assert.ok(Array.isArray(agentV3Body.available_tool_list))
assert.ok(agentV3Body.available_tool_list.length >= 10, 'the tool list clears the admission gate')
assert.ok(Array.isArray(agentV3Body.mcp_tool_list))
assert.ok(Array.isArray(agentV3Body.mcp_tool_name.client))

const text = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
assert.match(text, /served by agent-v3/, 'the turn is answered by the agent-v3 route')

// A refusal that agent-v3 itself produced must not start another fallback.
let agentV3Calls = 0
const stubbornFetch = async (input, init) => {
  const url = new URL(String(input instanceof Request ? input.url : input))
  if (url.pathname.endsWith('/get_session_usage')) return Response.json({})
  if (url.pathname === '/api/agent/v3/llm_utils_chat') {
    return new Response(accessRejectedBody, { status: 403, headers: { 'content-type': 'application/json' } })
  }
  if (url.pathname === '/api/agent/v3/create_agent_task') {
    agentV3Calls += 1
    return new Response(accessRejectedBody, { status: 403, headers: { 'content-type': 'application/json' } })
  }
  throw new Error(`unexpected request: ${url.pathname}`)
}
const stubborn = new TraeAdapter({
  credentialRef: 'FIXTURE',
  resolveCredential: async () => credential,
  refresh: async () => { throw new Error('unexpected refresh') },
  fetchImpl: stubbornFetch,
})
let refused = false
try {
  for await (const _chunk of stubborn.stream({
    provider: 'trae', model: 'deepseek-v4.1-flash',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
  })) { /* drain */ }
} catch (error) {
  refused = true
  assert.equal(error.code, 'PERMISSION_DENIED')
}
assert.equal(refused, true, 'a refusal that survives the fallback still ends the turn')
assert.equal(agentV3Calls, 1, 'the fallback is attempted once, not in a loop')

const turn = {
  provider: 'trae', model: 'deepseek-v4.1-flash',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
}
const sse = (event, data) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`
const stream = body => new Response(body, { headers: { 'content-type': 'text/event-stream' } })
const denial = () => new Response(accessRejectedBody, { status: 403 })
const legacy = '/api/agent/v3/llm_utils_chat'
const create = '/api/agent/v3/create_agent_task'
const commit = '/api/agent/v3/commit_toolcall_result'
function fixture(reply, rotate = false, overrides = {}) {
  const calls = [], holds = [], output = []
  const instance = new TraeAdapter({
    credentialRef: 'FIXTURE', resolveCredential: async () => credential, refresh: async () => {},
    ...overrides,
    accountPool: {
      findAccountIdByCredential: async () => 'A',
      updateModelRateLimit: async id => holds.push(id),
      getAvailableAccount: async () => rotate ? {
        entry: { id: 'B' }, credential: { ...credential, uid: '7300000000000000002', access_token: 'token-B' },
      } : null,
    },
    fetchImpl: async (input, init) => {
      const route = new URL(input).pathname
      if (route.endsWith('/get_session_usage')) return Response.json({})
      const auth = new Headers(init.headers).get('authorization')
      calls.push({ route, auth, body: readTask(init) })
      return reply(route, auth, calls.length)
    },
  })
  return { instance, calls, holds, output, async run(options = turn) {
    for await (const chunk of instance.stream(options)) output.push(chunk)
  } }
}

const { classifyTraeFields } = await import('../vendor/channel-pack/src/trae-errors.ts')
for (const [status, code, message, kind] of [
  [403, 1005, 'access_rejected', 'hard-plan'], [401, 4011, 'U002', 'session-dead'],
  [429, 4011, 'U002', 'soft-rate'], [403, 4011, 'U002', 'identity'],
  [403, 4011, 'access_rejected', 'access-rejected'], [403, undefined, 'access_rejected [U002]', 'client'],
]) assert.equal(classifyTraeFields(status, { code, message }), kind)

const refusedFrame = sse('error', JSON.parse(accessRejectedBody))
for (const prefix of [sse('done', { finish_reason: 'stop' }), sse('metadata', { session_id: 'abc' })]) {
  const f = fixture(route => route === legacy ? stream(prefix + refusedFrame) : stream(agentV3Stream), true)
  await assert.rejects(f.run(), { code: 'STREAM_CUT' }, prefix)
  assert.deepEqual(f.calls.map(c => c.route), [legacy])
  assert.deepEqual(f.output, [])
}
for (const prefix of [sse('output', { response: 'first' }), sse('output', { reasoning_content: 'first' })]) {
  const f = fixture(route => route === legacy ? stream(prefix + refusedFrame) : stream(agentV3Stream), true)
  await assert.rejects(f.run(), { code: 'STREAM_CUT' })
  assert.ok(f.output.some(c => c.text === 'first'))
  assert.deepEqual(f.calls.map(c => c.route), [legacy])
}
for (const [status, code, expected] of [[403, 1005, 'PERMISSION_DENIED'], [401, 4011, 'AUTH'],
  [429, 4011, 'RATE_LIMIT'], [413, 4011, 'CONTEXT_LENGTH'], [444, 4011, 'INVALID_REQUEST']]) {
  const f = fixture(() => Response.json({ code, message: 'access_rejected [U002]' }, { status }))
  await assert.rejects(f.run(), { code: expected })
  assert.ok(f.calls.length && f.calls.every(c => c.route === legacy))
}
for (const [status, code] of [[429, 'RATE_LIMIT'], [503, 'SERVER'], [401, 'AUTH']]) {
  for (const rotate of [false, true]) {
    const f = fixture((route, auth) => route === legacy ? denial()
      : auth === 'Cloud-IDE-JWT token-B' ? stream(agentV3Stream) : Response.json({ message: 'failed' }, { status }), rotate)
    if (rotate) {
      await f.run()
      assert.deepEqual(f.calls.map(c => c.route), [legacy, create, create])
      assert.equal(f.calls.at(-1).auth, 'Cloud-IDE-JWT token-B')
      assert.ok(f.output.some(c => c.text === 'served by agent-v3'))
    } else {
      await assert.rejects(f.run(), { code, status })
      assert.deepEqual(f.calls.map(c => c.route), [legacy, create])
    }
    assert.deepEqual(f.holds, status === 429 ? ['A'] : [])
  }
}
{
  const f = fixture(route => route === legacy ? stream(refusedFrame) : denial(), true)
  await assert.rejects(f.run(), e => e.code === 'PERMISSION_DENIED' && /4011/.test(e.message))
  assert.deepEqual(f.calls.map(c => c.route), [legacy, create])
}
{
  const f = fixture(route => route === legacy ? denial() : stream(sse('thought', { thought: 'partial' }) + refusedFrame), true)
  await assert.rejects(f.run(), { code: 'STREAM_CUT' })
  assert.deepEqual(f.calls.map(c => c.route), [legacy, create])
}
{
  const ids = ['one', 'two']
  const tools = [{ name: 'weather', parameters: { type: 'object' } }]
  const f = fixture(route => route === legacy ? denial() : route === commit ? stream(agentV3Stream) : stream(
    sse('task_created', { task_id: 'task', agent_run_id: 'run' })
    + ids.map(id => sse('tool_call', { toolcall_id: id, tool_name: 'client_weather', arguments: '{}' })).join('')
    + sse('turn_completion', { task_completion: false })))
  const options = { ...turn, sessionId: 'fallback-tools', tools }
  await f.run(options)
  assert.equal(f.output.at(-1).reason.kind, 'tool-calls')
  await f.run({ ...options, messages: [...turn.messages,
    { role: 'assistant', content: ids.map(id => ({ type: 'tool-call', id, name: 'weather', arguments: '{}' })) },
    { role: 'user', content: ids.map(id => ({ type: 'tool-result', toolCallId: id, content: [{ type: 'text', text: id }] })) },
  ] })
  assert.deepEqual(f.calls.map(c => c.route), [legacy, create, commit])
  const task = f.calls[1].body, result = f.calls.at(-1).body
  assert.equal(task.mcp_tool_name.client[0], 'weather')
  assert.equal(result.conversation_id, task.conversation_id)
  assert.equal(result.task_id, 'task')
  assert.deepEqual(result.toolcall_results.map(r => [r.toolcall_id, r.toolcall_resp, r.agent_run_id]), ids.map(id => [id, id, 'run']))
}
{
  process.env.DSH_TRAE_REMOTE_SESSION = '1'
  const remote = '/api/remote/v1/chat_sessions'
  const f = fixture(route => route === remote ? new Response('', { status: 503 })
    : route === legacy ? denial() : stream(agentV3Stream), false, {
      modelForAccount: () => ({ id: 'remote-model', function: 'solo_agent' }),
    })
  await f.run({ ...turn, sessionId: 'remote-fallback' })
  assert.deepEqual(f.calls.map(c => c.route), [remote, legacy, create])
  assert.equal(f.calls[0].body.initial_message.model_name, 'remote-model')
  assert.equal(f.calls.at(-1).body.model_name, 'remote-model')
  assert.equal(f.calls.at(-1).body.config_name, 'remote-model')
  assert.ok(f.calls.at(-1).body.session_id)
}
delete process.env.DSH_TRAE_REMOTE_SESSION
for (const account of [{ enterprise_id: 'seat' }, { api_host: ' https://CONSOLE.enterprise.trae.cn. ' }, { api_host: 'https://console.enterprise.trae.cn' }]) {
  const f = fixture(denial, false, { resolveCredential: async () => ({ ...credential, ...account }) })
  await assert.rejects(f.run(), { code: 'PERMISSION_DENIED' })
  assert.deepEqual(f.calls.map(c => c.route), [legacy])
}
{
  const now = Date.now
  let clock = now(), uid = credential.uid
  const f = fixture(route => route === legacy ? denial() : stream(agentV3Stream), false, {
    resolveCredential: async () => ({ ...credential, uid }),
  })
  try {
    Date.now = () => clock
    await f.run()
    clock += 3_599_999
    await f.run()
    uid = 'other'
    await f.run()
    uid = credential.uid
    clock++
    await f.run()
    assert.deepEqual(f.calls.map(c => c.route), [legacy, create, create, legacy, create, legacy, create])
  } finally { Date.now = now }
}
for (const size of [600_000, 600_001, 650_000]) {
  const f = fixture(denial, true)
  const text = 'x'.repeat(size - '## Conversation Transcript\n\nUser: '.length)
  await assert.rejects(f.run({ ...turn, messages: [{ role: 'user', content: [{ type: 'text', text }] }] }),
    size > 600_000 ? { code: 'CONTEXT_LENGTH', status: 400 } : { code: 'PERMISSION_DENIED' })
  assert.deepEqual(f.calls.map(c => c.route), [legacy, create])
  assert.equal(JSON.parse(f.calls[1].body.render_context.variables).input.length, size)
  assert.deepEqual(f.holds, [])
}
for (const message of ['access_rejected', 'access_rejected [U002]: diagnostic']) {
  for (const viaStream of [false, true]) {
    const data = { code: 4011, message }
    const f = fixture(() => viaStream ? stream(sse('error', data)) : Response.json(data, { status: 403 }), true)
    await assert.rejects(f.run(), { code: 'PERMISSION_DENIED' })
    assert.deepEqual(f.calls.map(c => c.route), [legacy])
    assert.deepEqual(f.holds, [])
  }
}
{
  const f = fixture(route => route === legacy ? denial() : stream(agentV3Stream))
  await f.run()
  process.env.DSH_TRAE_AGENT_V3 = '0'
  try { await assert.rejects(f.run(), { code: 'PERMISSION_DENIED' }) }
  finally { delete process.env.DSH_TRAE_AGENT_V3 }
  assert.deepEqual(f.calls.map(c => c.route), [legacy, create, legacy])
}
for (const status of [403, 503]) {
  const f = fixture((route, auth, n) => route === legacy ? denial()
    : n === 3 ? (status === 403 ? denial() : new Response('failed', { status })) : stream(agentV3Stream))
  await f.run()
  await assert.rejects(f.run())
  await f.run()
  assert.deepEqual(f.calls.map(c => c.route), [legacy, create, create, legacy, create])
  for (let i = 0; i <= 256; i++) f.instance.rememberV3(String(i), Date.now() + 10000)
  assert.equal(f.instance.v3Until.size, 256)
  assert.equal(f.instance.v3Until.has('0'), false)
}
for (const name of ['test#beta', 'test#A']) {
  const f = fixture(route => route === legacy ? denial() : stream(agentV3Stream))
  await f.run({ ...turn, model: name })
  assert.equal(f.calls.at(-1).body.model_name, name === 'test#A' ? 'test' : name)
}
{
  const f = fixture(route => route === legacy ? denial() : new Response('', { status: 413 }), true)
  await assert.rejects(f.run(), { code: 'CONTEXT_LENGTH', status: 413 })
  assert.deepEqual(f.holds, [])
}
{
  const pending = Promise.withResolvers(), started = Promise.withResolvers()
  const f = fixture((route, auth, n) => {
    if (route === legacy) return denial()
    if (n === 3) { started.resolve(); return pending.promise }
    return stream(agentV3Stream)
  })
  await f.run()
  const late = f.run({ ...turn, sessionId: 'late' })
  await started.promise
  await f.run({ ...turn, sessionId: 'concurrent' })
  pending.resolve(denial())
  await assert.rejects(late, { code: 'PERMISSION_DENIED' })
  await f.run()
  assert.deepEqual(f.calls.map(c => c.route), [legacy, create, create, create, create])
}
{
  let profile = 'p1'
  const f = fixture((route, auth, n) => {
    if (n === 1) profile = 'p2'
    return route === legacy ? denial() : stream(agentV3Stream)
  }, false, { historyProfile: () => profile })
  await f.run()
  await f.run()
  profile = 'p1'
  await f.run()
  assert.deepEqual(f.calls.map(c => c.route), [legacy, create, legacy, create, create])
}
for (const model of ['test#A', 'test#beta', 'test#B']) {
  const f = fixture((route, auth) => route === legacy ? denial()
    : auth === 'Cloud-IDE-JWT token-B' ? stream(agentV3Stream) : new Response('failed', { status: 503 }), true)
  await f.run({ ...turn, model })
  const expected = model === 'test#A' ? 'test' : model
  assert.deepEqual(f.calls.slice(1).map(c => c.body.model_name), [expected, expected])
  assert.equal(f.calls.at(-1).auth, 'Cloud-IDE-JWT token-B')
}
console.log('trae-agent-v3-fallback-test: all checks passed')
