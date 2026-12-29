/**
 * Regression: TRAE same-session incremental continuation, session_id rotation
 * on 4000105, learned-limit proactive rotation, tool-call commit continuity,
 * fallback boundaries, account isolation, log redaction, and remote
 * chat_sessions multi-turn continuation.
 *
 * Run: node scripts/trae-incremental-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-trae-incr-'))
process.env.DSH_CHANNEL_PACK_STATE_DIR = scratch
process.env.DSH_HOME = scratch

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

const { TraeAdapter } = await import('../vendor/channel-pack/src/trae-adapter.ts')
const v3 = await import('../vendor/channel-pack/src/trae-agent-v3.ts')
const remote = await import('../vendor/channel-pack/src/trae-remote-session.ts')

const model = 'deepseek-v4.1-flash-1214'
const makeCred = (uid, token = `tok-${uid}`) => ({
  access_token: token,
  refresh_token: '',
  uid,
  machine_id: 'a'.repeat(64),
  device_id: 'b'.repeat(32),
})

const userMsg = text => ({ role: 'user', content: [{ type: 'text', text }] })
const assistantMsg = text => ({ role: 'assistant', content: [{ type: 'text', text }] })
const sse = frames => new Response(frames.join('\n'), { status: 200, headers: { 'content-type': 'text/event-stream' } })

const collect = async (adapter, options) => {
  const chunks = []
  for await (const chunk of adapter.stream(options)) chunks.push(chunk)
  return chunks
}

const textOf = chunks => chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')

let checks = 0
async function test(name, fn) {
  v3.resetAgentV3HistoryState()
  remote.resetTraeRemoteSessionSnapshots()
  await fn()
  checks += 1
  console.log(`  ok  ${name}`)
}

// ── 1. agent-v3: 8 consecutive turns, learn limit=2 on 4000105, rotate only session_id ──
await test('agent-v3 8-turn plain text learns limit=2 from SSE 4000105 and rotates only session_id', async () => {
  process.env.DSH_TRAE_AGENT_V3 = '1'
  process.env.DSH_TRAE_REMOTE_SESSION = '0'
  const logs = []
  const requests = []
  const billingRequests = []
  const sessionIncrCount = new Map()
  let seq = 0
  let forced4000105Hits = 0
  const cred = makeCred('uid-incr-1', 'secret-token-xyz-999')

  const fetchImpl = async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    if (url.pathname.endsWith('/get_session_usage')) {
      billingRequests.push(body)
      return Response.json({})
    }
    requests.push({ path: url.pathname, body })
    if (url.pathname === '/api/agent/v3/create_agent_task') {
      const isIncr = Array.isArray(body.history_id_list) && body.history_id_list.length > 0
      const count = sessionIncrCount.get(body.session_id) ?? 0
      if (isIncr && count >= 2) {
        forced4000105Hits += 1
        // Simulate task_created followed by 4000105 on SSE stream
        return sse([
          'event: task_created',
          `data: ${JSON.stringify({ task_id: 'task-lim', agent_run_id: 'run-lim' })}`,
          '',
          'event: error',
          `data: ${JSON.stringify({ code: 4000105, message: 'invalid request' })}`,
          '',
        ])
      }
      if (isIncr) sessionIncrCount.set(body.session_id, count + 1)
      seq += 1
      const hid = `hid-${seq}`
      return sse([
        'event: task_created',
        `data: ${JSON.stringify({ task_id: `task-${seq}`, agent_run_id: `run-${seq}` })}`,
        '',
        'event: history',
        `data: ${JSON.stringify({ history_data: { history_id: hid } })}`,
        '',
        'event: thought',
        `data: ${JSON.stringify({ thought: `reply-${seq}` })}`,
        '',
        'event: token_usage',
        `data: ${JSON.stringify({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 })}`,
        '',
        'event: turn_completion',
        'data: {"task_completion":true}',
        '',
      ])
    }
    throw new Error(`unexpected path: ${url.pathname}`)
  }

  const adapter = new TraeAdapter({
    credentialRef: 'FIXTURE',
    resolveCredential: async () => cred,
    refresh: async () => { throw new Error('unexpected refresh') },
    fetchImpl,
    logger: { warn: msg => logs.push(msg), info: () => {}, error: () => {} },
  })

  const messages = []
  for (let turn = 1; turn <= 8; turn += 1) {
    messages.push(userMsg(`UNIQUE_TURN_${turn}_MARKER`))
    const chunks = await collect(adapter, {
      provider: 'trae',
      model,
      sessionId: 'host-sess-8',
      system: 'UNIQUE_SYSTEM_PROMPT',
      messages: [...messages],
    })
    assert.equal(textOf(chunks), `reply-${turn}`, `turn ${turn} reply`)
    messages.push(assistantMsg(`reply-${turn}`))
  }

  // 8 successful create requests + exactly 1 transparent retry on first learned 4000105 (turn 4)
  assert.equal(forced4000105Hits, 1, 'should only hit 4000105 once before learning limit=2')
  assert.equal(requests.length, 9, '8 turns + 1 transparent 4000105 retry')

  const convId = requests[0].body.conversation_id
  assert.ok(requests.every(r => r.body.conversation_id === convId), 'conversation_id stays identical across all 8 turns')
  assert.deepEqual(requests[0].body.history_id_list, [], 'turn 1 is full with empty history_id_list')
  assert.match(requests[0].body.query, /UNIQUE_TURN_1_MARKER/)

  // Verify subsequent turns only send new messages, never turn 1 marker
  for (let i = 1; i < requests.length; i += 1) {
    const r = requests[i]
    assert.ok(r.body.history_id_list.length > 0, `request ${i} sends history_id_list`)
    assert.doesNotMatch(r.body.query, /UNIQUE_TURN_1_MARKER/, `request ${i} must not resend turn 1`)
  }

  // Turn 4 (index 3 hit 4000105, index 4 retried with rotated session_id & SAME history_id_list)
  assert.notEqual(requests[4].body.session_id, requests[3].body.session_id, '4000105 rotates session_id')
  assert.deepEqual(requests[4].body.history_id_list, requests[3].body.history_id_list, '4000105 keeps history_id_list')
  assert.equal(requests[4].body.conversation_id, convId, '4000105 keeps conversation_id')

  // Turn 6 (index 6) and Turn 8 (index 8) proactively rotate session_id with zero 4000105 errors
  assert.notEqual(requests[6].body.session_id, requests[5].body.session_id, 'proactive rotate after 2 increments')
  assert.deepEqual(requests[6].body.history_id_list, ['hid-1', 'hid-2', 'hid-3', 'hid-4', 'hid-5'])
  assert.notEqual(requests[8].body.session_id, requests[7].body.session_id, 'second proactive rotate after 2 increments')

  // Billing matches effective rotated session_id
  assert.equal(billingRequests.at(-1)?.session_id, requests[8].body.session_id, 'billing uses effective rotated session_id')

  // Logs never expose access token or message content
  for (const line of logs) {
    assert.doesNotMatch(line, /secret-token-xyz-999/)
    assert.doesNotMatch(line, /UNIQUE_TURN_/)
    assert.doesNotMatch(line, /UNIQUE_SYSTEM_PROMPT/)
  }
  assert.ok(logs.some(l => l.includes('limit learned (limit=2)')))
  assert.ok(logs.some(l => l.includes('rotated proactively (limit=2)')))
})

// ── 2. agent-v3: HTTP 400 4000105 transparent retry + tool commit continuity ──
await test('agent-v3 HTTP 400 4000105 rotates session and tool commit continues on rotated session without rotating mid-chain', async () => {
  process.env.DSH_TRAE_AGENT_V3 = '1'
  process.env.DSH_TRAE_REMOTE_SESSION = '0'
  const cred = makeCred('uid-tool-1')
  const tool = { name: 'lookup', description: 'Lookup', parameters: { type: 'object', properties: { q: { type: 'string' } } } }
  const requests = []
  const sessionIncrCount = new Map()
  let seq = 0

  const fetchImpl = async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    if (url.pathname.endsWith('/get_session_usage')) return Response.json({})
    requests.push({ path: url.pathname, body })
    if (url.pathname === '/api/agent/v3/create_agent_task') {
      const isIncr = body.history_id_list.length > 0
      const count = sessionIncrCount.get(body.session_id) ?? 0
      if (isIncr && count >= 1) {
        return new Response(JSON.stringify({ code: 4000105, message: 'invalid request' }), {
          status: 400, headers: { 'content-type': 'application/json' },
        })
      }
      if (isIncr) sessionIncrCount.set(body.session_id, count + 1)
      seq += 1
      if (seq === 3) {
        // After rotation on turn 3, emit a real tool call
        return sse([
          'event: task_created',
          `data: ${JSON.stringify({ task_id: 'task-rot-tool', agent_run_id: 'run-rot-tool' })}`,
          '',
          'event: history',
          `data: ${JSON.stringify({ history_data: { history_id: 'hid-t3' } })}`,
          '',
          'event: tool_call',
          `data: ${JSON.stringify({ toolcall_id: 'call_rot', tool_name: 'run_mcp', arguments: JSON.stringify({ tool_name: 'lookup', args: { q: 'hi' } }) })}`,
          '',
          'event: turn_completion',
          'data: {"task_completion":false}',
          '',
        ])
      }
      return sse([
        'event: task_created',
        `data: ${JSON.stringify({ task_id: `task-t${seq}`, agent_run_id: `run-t${seq}` })}`,
        '',
        'event: history',
        `data: ${JSON.stringify({ history_data: { history_id: `hid-t${seq}` } })}`,
        '',
        'event: thought',
        `data: ${JSON.stringify({ thought: `ok-${seq}` })}`,
        '',
        'event: turn_completion',
        'data: {"task_completion":true}',
        '',
      ])
    }
    if (url.pathname === '/api/agent/v3/commit_toolcall_result') {
      return sse([
        'event: thought',
        `data: ${JSON.stringify({ thought: 'tool-final' })}`,
        '',
        'event: turn_completion',
        'data: {"task_completion":true}',
        '',
      ])
    }
    throw new Error(`unexpected path: ${url.pathname}`)
  }

  const adapter = new TraeAdapter({
    credentialRef: 'FIXTURE',
    resolveCredential: async () => cred,
    refresh: async () => { throw new Error('unexpected refresh') },
    fetchImpl,
  })

  const messages = [userMsg('first')]
  await collect(adapter, { provider: 'trae', model, sessionId: 'sess-tool', messages: [...messages], tools: [tool] })
  messages.push(assistantMsg('ok-1'), userMsg('second'))
  await collect(adapter, { provider: 'trae', model, sessionId: 'sess-tool', messages: [...messages], tools: [tool] })
  messages.push(assistantMsg('ok-2'), userMsg('third-needs-tool'))
  const t3Chunks = await collect(adapter, { provider: 'trae', model, sessionId: 'sess-tool', messages: [...messages], tools: [tool] })
  assert.equal(t3Chunks.at(-1).reason.kind, 'tool-calls')

  const rotatedSessionId = requests[3].body.session_id
  assert.notEqual(rotatedSessionId, requests[2].body.session_id, 'turn 3 rotated session after HTTP 400 4000105')
  assert.deepEqual(requests[3].body.history_id_list, ['hid-t1', 'hid-t2'])

  // Tool result turn commits to the rotated task without changing conversation/session
  messages.push(
    { role: 'assistant', content: [{ type: 'tool-call', id: 'call_rot', name: 'lookup', arguments: '{"q":"hi"}' }] },
    { role: 'user', content: [{ type: 'tool-result', toolCallId: 'call_rot', content: [{ type: 'text', text: 'result-val' }] }] },
  )
  const commitChunks = await collect(adapter, { provider: 'trae', model, sessionId: 'sess-tool', messages: [...messages], tools: [tool] })
  assert.equal(textOf(commitChunks), 'tool-final')
  const commitReq = requests.find(r => r.path === '/api/agent/v3/commit_toolcall_result')
  assert.ok(commitReq)
  assert.equal(commitReq.body.task_id, 'task-rot-tool')
  assert.equal(commitReq.body.conversation_id, requests[0].body.conversation_id)
  assert.equal(commitReq.body.toolcall_results[0].agent_run_id, 'run-rot-tool')

  // Next user turn after tool chain resumes incremental continuation cleanly
  messages.push(assistantMsg('tool-final'), userMsg('fourth-after-tool'))
  const t4Chunks = await collect(adapter, { provider: 'trae', model, sessionId: 'sess-tool', messages: [...messages], tools: [tool] })
  assert.equal(textOf(t4Chunks), 'ok-4')
  const t4Req = requests.at(-1)
  assert.equal(t4Req.path, '/api/agent/v3/create_agent_task')
  assert.deepEqual(t4Req.body.history_id_list, ['hid-t1', 'hid-t2', 'hid-t3'])
  assert.equal(t4Req.body.conversation_id, requests[0].body.conversation_id)
  assert.doesNotMatch(t4Req.body.query, /first/)
})

// ── 3. Fallback boundaries: prefix mismatch, TTL expiry, no host session, account isolation ──
await test('agent-v3 falls back to full on prefix mismatch, expiry, missing sessionId, and isolates accounts', async () => {
  process.env.DSH_TRAE_AGENT_V3 = '1'
  process.env.DSH_TRAE_REMOTE_SESSION = '0'
  const requests = []
  let activeCred = makeCred('uid-A')
  let seq = 0
  const adapter = new TraeAdapter({
    credentialRef: 'FIXTURE',
    resolveCredential: async () => activeCred,
    refresh: async () => { throw new Error('unexpected refresh') },
    fetchImpl: async (input, init) => {
      const url = new URL(String(input instanceof Request ? input.url : input))
      const body = init?.body ? JSON.parse(String(init.body)) : undefined
      if (url.pathname.endsWith('/get_session_usage')) return Response.json({})
      requests.push({ uid: body.user_id, body })
      seq += 1
      return sse([
        'event: history',
        `data: ${JSON.stringify({ history_data: { history_id: `h-${seq}` } })}`,
        '',
        'event: thought',
        `data: ${JSON.stringify({ thought: `r-${seq}` })}`,
        '',
        'event: turn_completion',
        'data: {"task_completion":true}',
        '',
      ])
    },
  })

  // Seed account A
  await collect(adapter, { provider: 'trae', model, sessionId: 'shared-sid', system: 'sys1', messages: [userMsg('m1')] })
  assert.deepEqual(requests[0].body.history_id_list, [])

  // Account B with same sessionId must NOT reuse A's snapshot
  activeCred = makeCred('uid-B')
  await collect(adapter, { provider: 'trae', model, sessionId: 'shared-sid', system: 'sys1', messages: [userMsg('m1'), assistantMsg('r-1'), userMsg('m2')] })
  assert.deepEqual(requests[1].body.history_id_list, [], 'different account must not reuse snapshot')

  // Account A with changed system prefix falls back to full
  activeCred = makeCred('uid-A')
  await collect(adapter, { provider: 'trae', model, sessionId: 'shared-sid', system: 'sys-CHANGED', messages: [userMsg('m1'), assistantMsg('r-1'), userMsg('m2')] })
  assert.deepEqual(requests[2].body.history_id_list, [], 'changed system prompt must fall back to full')

  // Account A without host sessionId always sends full and stores no snapshot
  await collect(adapter, { provider: 'trae', model, messages: [userMsg('stateless-1')] })
  await collect(adapter, { provider: 'trae', model, messages: [userMsg('stateless-1'), assistantMsg('r-4'), userMsg('stateless-2')] })
  assert.deepEqual(requests[3].body.history_id_list, [])
  assert.deepEqual(requests[4].body.history_id_list, [])

  // Snapshot expiry helper
  const expKey = v3.agentV3HistoryKey('uid-exp', 'conv-exp')
  v3.rememberAgentV3HistorySnapshot(expKey, {
    conversationId: 'conv-exp', sessionId: 's', historyIds: ['h1'], covered: 1, prefixHash: 'abc', incrTurns: 0, partial: false, updatedAt: 1000,
  })
  assert.ok(v3.takeAgentV3HistorySnapshot(expKey, 1000 + 60_000, 30 * 60_000))
  assert.equal(v3.takeAgentV3HistorySnapshot(expKey, 1000 + 31 * 60_000, 30 * 60_000), undefined, 'expired snapshot is evicted')
})

// ── 4. remote chat_sessions: 5-turn incremental continuation + fallback on error/prefix change ──
await test('remote chat_sessions continues 5 turns with POST /messages and falls back cleanly on error or mismatch', async () => {
  process.env.DSH_TRAE_REMOTE_SESSION = '1'
  const cred = makeCred('uid-remote-1')
  const calls = []
  let msgSeq = 0
  let failNextContinue = false

  const fetchImpl = async (input, init) => {
    const url = new URL(String(input instanceof Request ? input.url : input))
    const body = init?.body ? JSON.parse(String(init.body)) : undefined
    calls.push({ method: init?.method ?? 'GET', path: url.pathname, search: url.search, body })
    if (url.pathname === '/api/remote/v1/chat_sessions') {
      msgSeq += 1
      return Response.json({ code: 0, data: { chat_session_id: `cs-${msgSeq}`, message_id: `m-${msgSeq}` } })
    }
    if (url.pathname.endsWith('/messages')) {
      if (failNextContinue) {
        failNextContinue = false
        return Response.json({ code: 500, msg: 'boom' }, { status: 500 })
      }
      msgSeq += 1
      return Response.json({ code: 0, data: { message_id: `m-${msgSeq}` } })
    }
    if (url.pathname.endsWith('/events')) {
      return sse([
        'event: plan_item',
        `data: ${JSON.stringify({ id: 'p1', thought: `ans-${msgSeq}` })}`,
        '',
        'event: done',
        'data: {"finish_reason":"stop"}',
        '',
      ])
    }
    throw new Error(`unexpected remote call: ${url.pathname}`)
  }

  const msgs = []
  for (let i = 1; i <= 5; i += 1) {
    msgs.push(userMsg(`REMOTE_TURN_${i}`))
    const res = await remote.sendTraeRemoteSession(cred, {
      model: 'deepseek-v4.1-flash',
      sessionId: 'remote-host-1',
      messages: [...msgs],
      fetchImpl,
      logger: { warn: () => {} },
    })
    assert.ok(res)
    const bodyText = await res.text()
    assert.match(bodyText, new RegExp(`ans-${i}`))
    msgs.push(assistantMsg(`ans-${i}`))
  }

  const posts = calls.filter(c => c.method === 'POST')
  assert.equal(posts.length, 5)
  assert.equal(posts[0].path, '/api/remote/v1/chat_sessions')
  for (let i = 1; i < 5; i += 1) {
    assert.equal(posts[i].path, '/api/remote/v1/chat_sessions/cs-1/messages', `turn ${i + 1} reuses session`)
    assert.doesNotMatch(posts[i].body.query, /REMOTE_TURN_1/, `turn ${i + 1} sends only new message`)
    assert.match(posts[i].body.query, new RegExp(`REMOTE_TURN_${i + 1}`))
  }

  // Error on continue clears snapshot and recreates session transparently
  failNextContinue = true
  msgs.push(userMsg('REMOTE_TURN_6'))
  const fallbackRes = await remote.sendTraeRemoteSession(cred, {
    model: 'deepseek-v4.1-flash',
    sessionId: 'remote-host-1',
    messages: [...msgs],
    fetchImpl,
    logger: { warn: () => {} },
  })
  assert.ok(fallbackRes)
  await fallbackRes.text()
  const postPaths = calls.filter(c => c.method === 'POST').map(c => c.path)
  assert.equal(postPaths.at(-2), '/api/remote/v1/chat_sessions/cs-1/messages')
  assert.equal(postPaths.at(-1), '/api/remote/v1/chat_sessions')

  // Tools still rejected
  const withTool = await remote.sendTraeRemoteSession(cred, {
    model: 'deepseek-v4.1-flash',
    sessionId: 'remote-host-1',
    messages: [userMsg('hi')],
    tools: [{ name: 't' }],
    fetchImpl,
    logger: { warn: () => {} },
  })
  assert.equal(withTool, undefined)
})

fs.rmSync(scratch, { recursive: true, force: true })
console.log(`\ntrae-incremental-test: ${checks} checks passed`)
