/**
 * Regression: TraeAdapter actually takes the opt-in remote chat-session route.
 *
 * The module-level test (`trae-remote-session-test.mjs`) covers the transport in
 * isolation. This one mounts the real `TraeAdapter`, enables
 * `DSH_TRAE_REMOTE_SESSION=1`, and asserts the adapter posts to
 * `/api/remote/v1/chat_sessions`, subscribes to the returned events stream, and
 * translates the `plan_item` frames into ordinary text deltas.
 *
 * Run: node scripts/trae-remote-session-adapter-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-trae-remote-adapter-'))
process.env.DSH_CHANNEL_PACK_STATE_DIR = scratch
process.env.DSH_HOME = scratch
process.env.DSH_TRAE_REMOTE_SESSION = '1'
// The disabled-remote fallback must land on llm_utils_chat, not agent-v3.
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
const requests = []
const remoteEvents = [
  'event: plan_item',
  `data: ${JSON.stringify({ id: 'item-1', thought: 'Hello' })}`,
  '',
  'event: plan_item',
  `data: ${JSON.stringify({ id: 'item-1', thought: 'Hello there' })}`,
  '',
  'event: plan_item',
  `data: ${JSON.stringify({ id: 'item-2', thought: ' world' })}`,
  '',
  'event: token_usage',
  `data: ${JSON.stringify({ prompt_tokens: 5, completion_tokens: 3, total_tokens: 8 })}`,
  '',
  'event: done',
  'data: {"finish_reason":"stop"}',
  '',
].join('\n')

const fetchImpl = async (input, init) => {
  const url = new URL(String(input instanceof Request ? input.url : input))
  requests.push({ method: init?.method ?? 'GET', path: url.pathname, search: url.search, headers: new Headers(init?.headers), body: init?.body })
  if (url.pathname.endsWith('/get_session_usage')) return Response.json({})
  if (url.pathname.endsWith('/api/remote/v1/chat_sessions')) {
    return Response.json({ code: 0, data: { chat_session_id: 'session-fixture', message_id: 'message-fixture', status: 2 } })
  }
  if (url.pathname.endsWith('/api/remote/v1/chat_sessions/session-fixture/events')) {
    assert.equal(url.searchParams.get('reply_to_message_id'), 'message-fixture')
    return new Response(remoteEvents, { status: 200, headers: { 'content-type': 'text/event-stream' } })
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

const collect = async options => {
  const chunks = []
  for await (const chunk of adapter.stream(options)) chunks.push(chunk)
  return chunks
}

const userMessage = { role: 'user', content: [{ type: 'text', text: 'hi' }] }
const chunks = await collect({ provider: 'trae', model: 'deepseek-v4.1-flash', messages: [userMessage] })

assert.equal(requests.length, 2, 'remote route makes exactly the create + events requests')
assert.equal(requests[0].method, 'POST')
assert.equal(requests[0].path, '/api/remote/v1/chat_sessions')
assert.equal(requests[1].method, 'GET')
assert.equal(requests[1].path, '/api/remote/v1/chat_sessions/session-fixture/events')
const headers = requests[0].headers
assert.equal(headers.get('authorization'), 'Cloud-IDE-JWT fixture-token')
assert.equal(headers.get('x-app-version'), '3.4.38')
assert.equal(headers.get('x-ide-version-code'), '20261124')
assert.match(headers.get('x-device-id'), /^\d{15}$/)
assert.match(headers.get('x-machine-id'), /^[0-9a-f]{64}$/)
const body = JSON.parse(requests[0].body)
assert.equal(body.initial_message.agent_type, 'solo_agent_remote')
assert.equal(body.initial_message.model_name, 'deepseek-v4.1-flash')
assert.match(body.initial_message.query, /hi/)
assert.equal(typeof body.initial_message.common_params, 'string')

const text = chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
assert.equal(text, 'Hello there world', 'cumulative plan_item updates are de-duplicated')
assert.equal(chunks.filter(chunk => chunk.type === 'usage').at(-1)?.usage.totalTokens, 8)
assert.equal(chunks.at(-1).reason.kind, 'stop')

// The disabled path must go back to the existing llm_utils_chat route.
process.env.DSH_TRAE_REMOTE_SESSION = '0'
const fallback = []
const fallbackFetch = async (input, init) => {
  const url = new URL(String(input instanceof Request ? input.url : input))
  fallback.push(url.pathname)
  if (url.pathname.endsWith('/get_session_usage')) return Response.json({})
  if (url.pathname === '/api/agent/v3/llm_utils_chat') {
    return new Response('event: output\ndata: {"response":"fallback"}\n\nevent: done\ndata: {"finish_reason":"stop"}\n\n', {
      status: 200, headers: { 'content-type': 'text/event-stream' },
    })
  }
  throw new Error(`unexpected fallback request: ${url.pathname}`)
}
const fallbackAdapter = new TraeAdapter({
  credentialRef: 'FIXTURE',
  resolveCredential: async () => credential,
  refresh: async () => { throw new Error('unexpected refresh') },
  fetchImpl: fallbackFetch,
})
const fallbackChunks = []
for await (const chunk of fallbackAdapter.stream({ provider: 'trae', model: 'deepseek-v4.1-flash', messages: [userMessage] })) {
  fallbackChunks.push(chunk)
}
assert.ok(fallback.includes('/api/agent/v3/llm_utils_chat'), 'disabled remote route falls back to llm_utils_chat')
assert.equal(fallbackChunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), 'fallback')

fs.rmSync(scratch, { recursive: true, force: true })
console.log('ok  TRAE remote adapter: create + events, plan_item deltas, usage/done and disabled fallback')
