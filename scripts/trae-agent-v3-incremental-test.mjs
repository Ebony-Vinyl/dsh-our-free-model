/**
 * Regression: agent-v3 history-snapshot incremental sending (off by default;
 * the `agentIncremental` switch or `DSH_TRAE_AGENT_INCREMENTAL=1` enables it).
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
assert.equal(TRAE.agentIncremental, false, 'incremental sending is off by default')
const makeAdapter = product => new TraeAdapter({
  credentialRef: 'FIXTURE',
  resolveCredential: async () => credential,
  refresh: async () => { throw new Error('unexpected refresh') },
  fetchImpl,
  product,
})
const text = chunks => chunks.filter(c => c.type === 'text-delta').map(c => c.text).join('')
const collect = async (adapter, messages, custom = {}) => {
  const chunks = []
  for await (const chunk of adapter.stream({ provider: 'trae', model, sessionId: 'session-incr', messages, ...custom })) chunks.push(chunk)
  return chunks
}
const user = textValue => ({ role: 'user', content: [{ type: 'text', text: textValue }] })
const assistant = textValue => ({ role: 'assistant', content: [{ type: 'text', text: textValue }] })

// ── switch off: every turn sends the full transcript, no history ids ────────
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

// ── reasoning effort change keeps the incremental baseline ─────────────────
{
  requests.length = 0
  turn = 0
  const effortAdapter = makeAdapter({ ...TRAE, agentV3: true, agentIncremental: true })
  await collect(effortAdapter, [user('first')], { reasoningEffort: 'light' })
  const prior = requests[0].body
  await collect(effortAdapter, [user('first'), assistant('ok-1'), user('second')], { reasoningEffort: 'high' })
  assert.deepEqual(requests[1].body.history_id_list, ['hist-1'], 'effort change keeps history ids')
  assert.equal(requests[1].body.conversation_id, prior.conversation_id, 'effort change keeps the conversation')
  assert.doesNotMatch(requests[1].body.user_input.messages[0].text_content, /User: first/, 'effort change still sends only the delta')
}

// Exercise the full host acceptance barrier, not just the prefix helper.
const trace = [], bills = [], diagnostics = []
let accountId = 'first-record', profile = 'p1', respond
const makeIsolated = (overrides = {}) => new TraeAdapter({
  ...overrides,
  credentialRef: 'DEFAULT', product: { ...TRAE, agentV3: true, agentIncremental: true },
  historyProfile: () => profile,
  resolveCredential: async () => credential,
  accountPool: { findAccountIdByCredential: async () => accountId },
  logger: { warn: message => diagnostics.push(message) },
  refresh: assert.fail,
  fetchImpl: async (url, init) => {
    const body = JSON.parse(init.body)
    if (url.endsWith('/get_session_usage')) {
      bills.push(body.session_id)
      return Response.json({})
    }
    trace.push({ body, path: new URL(url).pathname })
    if (respond) {
      const next = respond
      respond = undefined
      return next()
    }
    return reply()
  },
})
const history = id => ['history', { history_id: id }]
const reply = (extra = [history('h' + trace.length)], ending = { finish_reason: 'stop' }) => new Response(sse([
  ...extra, ['output', { response: 'answer' }], ['token_usage', { prompt_tokens: 20, completion_tokens: 5 }],
  ['turn_completion', ending],
]))
const first = [user('one')]
const next = [...first, assistant('answer'), user('two')]
const third = [...next, assistant('answer'), user('three')]
const request = (messages, custom = {}) => ({ provider: 'trae', model, sessionId: 'trusted', messages, ...custom })
const submit = async (adapter, messages, custom) => {
  const parts = []
  for await (const part of adapter.stream(request(messages, custom))) parts.push(part)
  return parts
}
const last = () => trace.at(-1).body
const fresh = (prior, label) => {
  assert.deepEqual(last().history_id_list, [], label)
  assert.notEqual(last().conversation_id, prior.conversation_id, label)
  assert.match(last().query, /## Conversation Transcript/, label)
}
const schema = { name: 'weather', parameters: { type: 'object' } }
for (const [label, messages, before, after] of [
  ['replay', first], ['missing assistant', [user('one'), user('two')]],
  ['edited assistant', [user('one'), assistant('changed'), user('two')]],
  ['extra assistant', [...first, assistant('answer'), assistant('inserted'), user('two')]],
  ['system', next, { system: 'old' }, { system: 'new' }],
  ['model', next, {}, { model: 'other' }], ['tools', next, { tools: [schema] }, { tools: [{ ...schema, description: 'changed' }] }],
  ['shared', next, { sessionId: 'standalone:shared' }, { sessionId: 'standalone:shared' }],
  ['forward', next, { sessionId: 'forward:shared' }, { sessionId: 'forward:shared' }],
  ['anonymous', next, { sessionId: undefined }, { sessionId: undefined }],
  ['title', next, { purpose: 'session-title' }, { purpose: 'session-title' }],
  ['profile', next], ['record', next], ['unknown record', next], ['instance', next],
]) {
  const adapter = makeIsolated()
  await submit(adapter, first, before)
  const prior = last()
  if (label === 'profile') profile = 'p2'
  if (label === 'record') accountId = 'second-record'
  if (label === 'unknown record') accountId = ''
  await submit(label === 'instance' ? makeIsolated() : adapter, messages, after)
  fresh(prior, label)
  accountId = 'first-record'
  profile = 'p1'
}

// Keep image-bearing turns out of the text cache even if the attachment
// service returns the same rendered image on a later request.
{
  const adapter = makeIsolated({
    fetchRemoteModels: async () => [{ id: model, name: model, multimodal: true, function: 'solo_agent', contextWindow: 200_000 }],
    readImage: async () => ({ mediaType: 'image/png', data: Buffer.from('fixture-image') }),
  })
  await submit(adapter, first)
  const prior = last()
  const withImage = [{ role: 'user', content: [
    { type: 'text', text: 'one' }, { type: 'image', attachment: { attachmentId: 'sha256:image', mediaType: 'image/png' } },
  ] }, assistant('answer'), user('two')]
  await submit(adapter, withImage)
  fresh(prior, 'image changed')
  const imageTurn = last()
  await submit(adapter, [...withImage, assistant('answer'), user('three')])
  fresh(imageTurn, 'image history is never treated as pure text')
}

const originalNow = Date.now
try {
  let now = Date.now()
  Date.now = () => now
  const adapter = makeIsolated()
  const billStart = bills.length, start = trace.length
  let messages = first
  for (let n = 0; n < 4; n++) {
    await submit(adapter, messages, { system: 'stable instruction' })
    assert.equal(last().history_id_list.length, n)
    if (n) {
      assert.doesNotMatch(last().query, /## Conversation Transcript|answer|one/)
      assert.doesNotMatch(JSON.stringify(last()), /stable instruction/)
    }
    messages = [...messages, assistant('answer'), user('more ' + n)]
    now += 29 * 60_000
  }
  const sends = trace.slice(start).map(row => row.body)
  assert.equal(new Set(sends.map(x => x.conversation_id)).size, 1)
  assert.deepEqual(bills.slice(billStart), sends.map(x => x.session_id))
  assert.equal(sends[0].session_id, sends[2].session_id)
  assert.notEqual(sends[0].session_id, sends[3].session_id)
  const logs = diagnostics.filter(m => m.includes('增量续传已生效'))
  assert.equal(logs.length, 1)
  assert.ok(!logs[0].includes(sends[0].session_id) && !logs[0].includes(credential.access_token))
  now += 2 * 60_000
  await submit(adapter, messages, { system: 'stable instruction' })
  fresh(sends.at(-1), 'expiry after 31 minutes of inactivity')
} finally { Date.now = originalNow }

for (const [why, frames] of [
  ['no id', []], ['bytes per item', [history('测'.repeat(90))]],
  ['total bytes', Array.from({ length: 200 }, (_, i) => history('h'.repeat(180) + i))],
  ['id count', Array.from({ length: 513 }, (_, i) => history('id' + i))],
]) {
  const adapter = makeIsolated()
  respond = () => reply(frames)
  await submit(adapter, first)
  const prior = last()
  await submit(adapter, next)
  fresh(prior, why)
}

for (const why of ['throw', 'eof', 'transport', 'abandoned', 'length', 'refusal', 'malformed-tool', 'cancel']) {
  const adapter = makeIsolated()
  await submit(adapter, first)
  const prior = last()
  respond = () => {
    if (why === 'throw') throw new Error('fixture')
    if (why === 'eof') return new Response(sse([history('bad'), ['output', { response: 'answer' }]]))
    if (why === 'transport') return new Response(new ReadableStream({ start(c) { c.error(new Error('upstream')) } }))
    if (why === 'length') return reply([history('bad')], { finish_reason: 'length' })
    if (why === 'refusal') return Response.json({ code: 4011, message: 'access_rejected [U002]' }, { status: 403 })
    if (why === 'malformed-tool') return reply([history('bad'), ['tool_call', { tool_name: 'unavailable', arguments: '{"n":' }]])
    return reply()
  }
  if (why === 'abandoned' || why === 'cancel') {
    const abort = new AbortController()
    const stream = adapter.stream(request(next, { signal: abort.signal }))[Symbol.asyncIterator]()
    assert.equal((await stream.next()).done, false)
    if (why === 'cancel') abort.abort()
    await stream.return()
  } else if (why === 'length') {
    assert.equal((await submit(adapter, next)).at(-1).reason.kind, 'max-tokens')
  } else {
    await assert.rejects(() => submit(adapter, next))
  }
  assert.equal(last().history_id_list.length, 1)
  await submit(adapter, next)
  fresh(prior, why)
}

// ── tool-call conversations also save/resume incremental history snapshots ──
{
  const { AgentV3History, planAgentV3Turn } = await import('../vendor/channel-pack/src/trae-agent-v3-history.ts')
  const history = new AgentV3History()
  const base = {
    account: 'acc', baseSession: 'sess', baseConversation: 'conv', incremental: true,
    semantics: 'tool-semantics', pureText: true, retry: false,
  }
  const toolMessages = [
    { role: 'user', content: 'run tool' },
    { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{}' } }] },
    { role: 'tool', tool_call_id: 'call_1', content: 'tool result' },
  ]
  // Turn 1 starts a task with a tool call; the final commit turn must save the baseline.
  const lease1 = history.open('tool-session', false)
  const plan1 = planAgentV3Turn({ ...base, lease: lease1, messages: [{ role: 'user', content: 'run tool' }], toolResults: [] })
  plan1.translate.onHistory('hist-tool-1')
  plan1.translate.onComplete({ taskId: 'task-1', conversationId: plan1.conversationId, pendingToolCallIds: ['call_1'], toolNames: { call_1: 'lookup' } })
  plan1.accept('tool-calls')
  const lease2 = history.open('tool-session', false)
  const plan2 = planAgentV3Turn({ ...base, lease: lease2, messages: toolMessages, toolResults: [{ toolCallId: 'call_1' }] })
  assert.ok(plan2.task, 'the pending task is committed against')
  assert.equal(plan2.messages, toolMessages, 'tool turns still send the full wire messages to commit')
  plan2.translate.onHistory('hist-tool-2')
  plan2.translate.onComplete()
  plan2.block({ type: 'text', text: 'final answer' })
  plan2.accept('stop')
  const lease3 = history.open('tool-session', false)
  const nextMessages = [...toolMessages, { role: 'assistant', content: 'final answer' }, { role: 'user', content: 'follow up' }]
  const plan3 = planAgentV3Turn({ ...base, lease: lease3, messages: nextMessages, toolResults: [] })
  assert.deepEqual(plan3.historyIds, ['hist-tool-1', 'hist-tool-2'], 'tool-call turn accumulates history ids')
  assert.equal(plan3.messages.length, 1, 'next user turn sends only the new message')
  assert.equal(plan3.messages[0].content, 'follow up')
  assert.equal(plan3.conversationId, plan2.conversationId, 'incremental tool conversation is reused')
  assert.equal(plan3.sessionId, plan2.sessionId, 'session id is reused while under rotation limit')
}

// One active request may hold the old baseline. Neither it nor a concurrent
// request can publish after a conflict, even if they finish out of order.
{
  const adapter = makeIsolated()
  await submit(adapter, first)
  const held = adapter.stream(request(next))[Symbol.asyncIterator]()
  await held.next()
  const racing = last()
  assert.equal(racing.history_id_list.length, 1)
  await submit(adapter, next)
  fresh(racing, 'overlap')
  const other = last()
  while (!(await held.next()).done) { /* drain the stale reservation */ }
  await submit(adapter, third)
  fresh(other, 'disallow stale writer')
  assert.notEqual(last().conversation_id, racing.conversation_id)
}

// Both streams reserve the same session before either account lookup resolves.
// A stale lease must fail before dispatch as well as at terminal publication.
{
  const adapter = makeIsolated()
  await submit(adapter, first)
  const prior = last()
  const start = trace.length
  await Promise.all([submit(adapter, next), submit(adapter, next)])
  const wire = trace.slice(start).map(row => row.body)
  assert.equal(wire.length, 2)
  assert.equal(new Set([prior, ...wire].map(body => body.conversation_id)).size, 3)
  assert.ok(wire.every(body => !body.history_id_list.length))
  await submit(adapter, third)
  assert.deepEqual(last().history_id_list, [])
}

// #1490 bbb4ba36 / 5ccef97c: a live compactor can replace the previous
// assistant turn with a summary. Never anchor to the remaining first question.
{
  const adapter = makeIsolated()
  const start = diagnostics.length
  await submit(adapter, first)
  await submit(adapter, next)
  const prior = last()
  assert.equal(prior.history_id_list.length, 1)
  const compacted = [user('one'), user('Spine extract: PRIVATE-SUMMARY'), user('question after compaction')]
  await submit(adapter, compacted)
  fresh(prior, 'compaction requires a full baseline')
  assert.match(last().query, /one/)
  assert.match(last().query, /PRIVATE-SUMMARY/)
  assert.match(last().query, /question after compaction/)
  await submit(adapter, [user('one'), user('replacement'), user('later')])
  const mismatch = diagnostics.slice(start).filter(line => line.includes('历史已重建'))
  assert.equal(mismatch.length, 1, 'mismatch diagnostics are rate limited')
  assert.match(mismatch[0], /第 2 条/)
  for (const sensitive of ['PRIVATE-SUMMARY', 'question after compaction', 'fixture-token', prior.session_id, prior.conversation_id]) {
    assert.ok(!diagnostics.slice(start).join('').includes(sensitive))
  }
}

// A stale history limit gets just one same-account full rebuild with new keys.
{
  const adapter = makeIsolated()
  await submit(adapter, first)
  respond = () => new Response(sse([['error', { code: 4000105 }]]))
  const start = trace.length
  await submit(adapter, next)
  assert.equal(trace.length, start + 2)
  const prior = trace[start].body
  assert.equal(prior.history_id_list.length, 1)
  fresh(prior, '4000105')
  assert.notEqual(last().session_id, prior.session_id)
  assert.equal(bills.at(-1), last().session_id)
}

// A tool commit follows the original task's session, then the final stop
// publishes an incremental baseline covering the tool chain.
{
  const adapter = makeIsolated()
  await submit(adapter, first, { tools: [schema] })
  respond = () => new Response(sse([
    ['task_created', { task_id: 'task' }], history('task-history'),
    ['tool_call', { toolcall_id: 'tool1', tool_name: 'client_weather', arguments: '{}' }],
    ['turn_completion', { task_completion: false }],
  ]))
  const called = await submit(adapter, next, { tools: [schema] })
  assert.equal(called.at(-1).reason.kind, 'tool-calls')
  const task = last()
  assert.equal(task.history_id_list.length, 1)
  const toolResult = [...next,
    { role: 'assistant', content: [{ type: 'tool-call', id: 'tool1', name: 'weather', arguments: '{}' }] },
    { role: 'user', content: [{ type: 'tool-result', toolCallId: 'tool1', content: [{ type: 'text', text: 'ok' }] }] },
  ]
  await submit(adapter, toolResult, { tools: [schema] })
  assert.match(trace.at(-1).path, /commit_toolcall_result$/)
  assert.equal(last().conversation_id, task.conversation_id)
  assert.equal(bills.at(-1), task.session_id)
  await submit(adapter, [...toolResult, assistant('answer'), user('again')], { tools: [schema] })
  assert.equal(last().conversation_id, task.conversation_id, 'tool chain keeps the conversation')
  assert.ok(last().history_id_list.length >= 2, 'tool chain accumulates history ids')
  assert.match(last().user_input.messages[0].text_content, /again/)
  assert.doesNotMatch(last().user_input.messages[0].text_content, /run tool|tool result/, 'covered tool transcript is omitted')
}
fs.rmSync(scratch, { recursive: true, force: true })
console.log('ok  TRAE v3 history: full prefix, account/profile/instance isolation, concurrency, TTL, bounds, billing and task lifecycle')
