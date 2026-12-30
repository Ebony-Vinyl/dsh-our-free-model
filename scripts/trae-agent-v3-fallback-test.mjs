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
process.env.DSH_TRAE_AGENT_V3 = '0'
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
const agentV3Body = JSON.parse(agentV3Request.body)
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

console.log('trae-agent-v3-fallback-test: all checks passed')
