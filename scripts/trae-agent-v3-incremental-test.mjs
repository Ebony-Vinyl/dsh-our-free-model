/**
 * Regression: experimental agent-v3 history-snapshot incremental sending
 * (off by default; `agentIncremental` switch or `DSH_TRAE_AGENT_INCREMENTAL=1`).
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-trae-agent-incr-'))
process.env.DSH_CHANNEL_PACK_STATE_DIR = scratch
process.env.DSH_HOME = scratch
delete process.env.DSH_TRAE_AGENT_V3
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
let turn = 0
const sse = events => events.map(([event, data]) =>
  `event: ${event}\ndata: ${typeof data === 'string' ? data : JSON.stringify(data)}\n\n`).join('')
const fetchImpl = async (input, init) => {
  const url = new URL(String(input instanceof Request ? input.url : input))
  if (url.pathname.endsWith('/get_session_usage')) return Response.json({})
  const body = init?.body === undefined ? undefined : JSON.parse(String(init.body))
  if (url.pathname === '/api/agent/v3/create_agent_task') {
    requests.push({ path: url.pathname, body })
    turn += 1
    return new Response(sse([
      ['task_created', { task_id: `task-${turn}`, agent_run_id: `run-${turn}` }],
      ['history', { history_data: { history_id: `hist-${turn}` } }],
      ['output', { response: `ok-${turn}` }],
      ['turn_completion', { finish_reason: 'stop', task_completion: true }],
    ]), { status: 200, headers: { 'content-type': 'text/event-stream' } })
  }
  throw new Error(`unexpected request: ${url.pathname}`)
}

const { TraeAdapter } = await import('../vendor/channel-pack/src/trae-adapter.ts')
const { TRAE } = await import('../vendor/channel-pack/src/trae-product.ts')
const { resetAgentV3HistoryForTests } = await import('../vendor/channel-pack/src/trae-agent-v3-history.ts')
const makeAdapter = product => new TraeAdapter({
  credentialRef: 'FIXTURE',
  resolveCredential: async () => credential,
  refresh: async () => { throw new Error('unexpected refresh') },
  fetchImpl,
  product,
})
const text = chunks => chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
const collect = async (adapter, messages) => {
  const chunks = []
  for await (const chunk of adapter.stream({ provider: 'trae', model, sessionId: 'session-incr', messages })) chunks.push(chunk)
  return chunks
}
const user = textValue => ({ role: 'user', content: [{ type: 'text', text: textValue }] })
const assistant = textValue => ({ role: 'assistant', content: [{ type: 'text', text: textValue }] })

// ── switch off: every turn sends the full transcript, no history ids ────────
resetAgentV3HistoryForTests()
requests.length = 0
turn = 0
const offAdapter = makeAdapter({ ...TRAE, agentV3: true })
await collect(offAdapter, [user('first')])
await collect(offAdapter, [user('first'), assistant('ok-1'), user('second')])
assert.equal(requests.length, 2)
assert.deepEqual(requests[0].body.history_id_list, [])
assert.deepEqual(requests[1].body.history_id_list, [])
assert.match(requests[1].body.user_input.messages[0].text_content, /first/)
assert.match(requests[1].body.user_input.messages[0].text_content, /second/)

// ── switch on: text turns continue with history_id_list + only new messages ─
resetAgentV3HistoryForTests()
requests.length = 0
turn = 0
const onAdapter = makeAdapter({ ...TRAE, agentV3: true, agentIncremental: true })
const c1 = await collect(onAdapter, [user('first')])
assert.equal(text(c1), 'ok-1')
assert.deepEqual(requests[0].body.history_id_list, [])
const conversation1 = requests[0].body.conversation_id
const messages2 = [user('first'), assistant('ok-1'), user('second')]
const c2 = await collect(onAdapter, messages2)
assert.equal(text(c2), 'ok-2')
assert.deepEqual(requests[1].body.history_id_list, ['hist-1'], 'turn 2 carries the previous history id')
assert.equal(requests[1].body.conversation_id, conversation1, 'incremental keeps the same conversation')
assert.match(requests[1].body.user_input.messages[0].text_content, /second/)
assert.doesNotMatch(requests[1].body.user_input.messages[0].text_content, /User: first/, 'incremental query omits already-covered history')
const messages3 = [...messages2, assistant('ok-2'), user('third')]
await collect(onAdapter, messages3)
assert.deepEqual(requests[2].body.history_id_list, ['hist-1', 'hist-2'], 'history ids accumulate across turns')
assert.doesNotMatch(requests[2].body.user_input.messages[0].text_content, /User: second/)

// ── prefix changed: rotate to a fresh conversation and send full transcript ─
const messages4 = [user('edited first'), assistant('ok-1'), user('second'), assistant('ok-2'), user('third')]
await collect(onAdapter, messages4)
assert.notEqual(requests[3].body.conversation_id, conversation1, 'prefix mismatch rotates the conversation id')
assert.deepEqual(requests[3].body.history_id_list, [], 'the rebuilt turn clears history ids')
assert.match(requests[3].body.user_input.messages[0].text_content, /edited first/)
assert.match(requests[3].body.user_input.messages[0].text_content, /third/)

console.log('ok  TRAE incremental sending: switch off full send, switch on history_id_list continuation, prefix mismatch rotates')
