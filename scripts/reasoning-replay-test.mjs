/** Offline request captures across an actual adapter turn and its tool follow-up. */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { BlockAssembler, createAssistantMessage } from '@deepseek-ai/dsh-llm'
import { FreeModelAdapter, ROUTE_MAIN } from '../src/adapter.js'
import { buildAggregateCatalog } from '../src/aggregate.js'
import { fromAnthropicRequest } from '../src/anthropic.js'
import { buildComboCatalog } from '../src/combos.js'
import { fromGeminiRequest } from '../src/gemini.js'
import { chatEndpoint } from '../src/providers/index.js'
import { createSubscriptionRuntime } from '../src/subscription-completion.js'
import { chatFrames } from './lib/fake-kernel.mjs'

const marker = 'synthetic-replay-marker'
const model = 'deepseek-v4-pro'
const direct = 'deepseek/' + model
const combo = 'combo:replay'
const question = { role: 'user', content: 'query' }
const result = { role: 'tool', toolCallId: 'a', content: 'ok', source: { kind: 'tool', callId: 'a' } }
const call = { id: 'a', type: 'function', function: { name: 'lookup', arguments: '{}' } }
const toolFrame = 'data: ' + JSON.stringify({ choices: [{
  delta: { reasoning_content: marker, tool_calls: [{ ...call, index: 0 }] }, finish_reason: 'tool_calls',
}] }) + '\n\ndata: [DONE]\n\n'

function toolHistory(answer, id) {
  assert.equal(answer.finish.kind, 'tool-calls')
  const source = { provider: ROUTE_MAIN, model: id, ...(answer.replayState && { replayState: answer.replayState }) }
  const assistant = createAssistantMessage({ source, content: answer.blocks() })
  assert.ok(assistant.content.some(row => row.type === 'reasoning' && row.text === marker))
  return [question, JSON.parse(JSON.stringify(assistant)), result]
}

function fixture(t) {
  const providers = {
    deepseek: { enabled: true, apiKey: 'fixture-key', models: [model] },
    open_router: { enabled: true, apiKey: 'fixture-key', baseUrl: 'https://strict.invalid', models: [model] },
  }
  const aggregate = { enabled: true, providers }
  const members = buildAggregateCatalog(aggregate)
  const catalog = [...members, ...buildComboCatalog([{
    id: combo, enabled: true, name: 'replay', strategy: 'fallback', models: members.map(entry => entry.id),
  }], members)]
  const sent = [], hooks = [], replies = []
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const { messages } = JSON.parse(init.body)
    const reply = replies.shift()
    const invalid = messages.some(row => Object.hasOwn(row, 'reasoning_content')
      || (row.role === 'assistant' && !row.content && !row.tool_calls?.length))
    const status = reply === 'refuse' ? 429 : reply === 'strict' && invalid ? 400 : 200
    sent.push({ url, messages, status })
    if (status !== 200) return Response.json({ error: { message: 'fixture rejected request' } }, { status })
    return new Response(reply === 'tool' ? toolFrame : chatFrames('ok'), { headers: { 'content-type': 'text/event-stream' } })
  })
  const adapter = new FreeModelAdapter({
    state: () => ({ catalog, settings: { aggregate, streamRecovery: false } }),
    sessionForConversation: () => 'offline', recordUsage() {},
    extensionRuntime: { async applyRequestHooks(body) { hooks.push(structuredClone(body)); return body } },
  })
  const run = async (id, messages, ...actions) => {
    replies.push(...actions)
    const assembled = new BlockAssembler()
    for await (const chunk of adapter.stream({
      provider: ROUTE_MAIN, model: id, messages, sessionId: 'offline',
      tools: [{ name: 'lookup', parameters: { type: 'object' } }],
    })) assembled.push(chunk)
    return assembled
  }
  const start = async (id = direct) => toolHistory(await run(id, [question], 'tool'), id)
  return { start, run, sent, hooks, providers, replies }
}

test('a tool response replays only to its actual upstream, after hooks, with explicit strings taking precedence', async t => {
  const { start, run, sent, hooks } = fixture(t)
  const messages = await start(combo)
  await run(direct, messages)
  assert.equal(sent.at(-1).url, chatEndpoint('deepseek'))
  assert.equal(sent.at(-1).messages[1].reasoning_content, marker)
  assert.equal(JSON.stringify(hooks).includes(marker), false)
  for (const value of ['', 'forwarded']) {
    await run(direct, [question, { ...messages[1], reasoning_content: value }, result])
    assert.equal(sent.at(-1).messages[1].reasoning_content, value)
  }
})

test('parallel results may arrive out of order, including older tool wrappers, but not after a new prompt', async t => {
  const { start, run, sent } = fixture(t)
  const [user, assistant] = await start()
  const parallel = { ...assistant, content: [...assistant.content, { type: 'tool-call', id: 'b', name: 'lookup', arguments: '{}' }] }
  const wrapper = { role: 'user', source: { kind: 'tool', callId: 'b' }, content: [
    { type: 'tool-result', toolCallId: 'b', content: [{ type: 'text', text: 'ok' }] },
  ] }
  await run(direct, [user, parallel, wrapper, result])
  assert.equal(sent.at(-1).messages[1].reasoning_content, marker)
  assert.deepEqual(sent.at(-1).messages.slice(2).map(row => row.tool_call_id), ['b', 'a'])
  await run(direct, [user, parallel, result], 'strict')
  await run(direct, [user, parallel, result, result], 'strict')
  await run(direct, [user, parallel, result, { ...wrapper, content: [...wrapper.content, { type: 'text', text: 'next' }] }], 'strict')
  assert.deepEqual(sent.slice(-3).map(row => row.status), [200, 200, 200])
})

test('a lifted tool image stays part of the batch, but a new user prompt ends it', async t => {
  const { start, run, sent } = fixture(t)
  const [user, assistant] = await start()
  const image = { type: 'image', attachment: { url: 'data:image/png;base64,AAAA' } }
  const history = [user, assistant, { ...result, content: [image] }]
  await run(direct, history)
  const rows = sent.at(-1).messages
  assert.deepEqual(rows.map(row => row.role), ['user', 'assistant', 'tool', 'user'])
  assert.equal(rows[1].reasoning_content, marker)
  await run(direct, [...history, question], 'strict')
  assert.equal(sent.at(-1).status, 200)
})

test('a refusing combo member can see its own tool follow-up but its fallback cannot', async t => {
  const { start, run, sent } = fixture(t)
  const history = await start(combo)
  const completed = await run(combo, history, 'refuse', 'strict')
  assert.equal(sent[1].messages[1].reasoning_content, marker)
  assert.ok(sent[2].url.startsWith('https://strict.invalid/'))
  assert.deepEqual(sent.map(row => row.status), [200, 429, 200])
  assert.equal(completed.finish.kind, 'stop')
})

test('a retry with the same provider/model id and a different endpoint cannot inherit a replay', async t => {
  const { start, run, providers, sent } = fixture(t)
  const history = await start()
  providers.deepseek.baseUrl = 'https://alternate.invalid'
  await run(direct, history, 'strict')
  assert.ok(sent.at(-1).url.startsWith(providers.deepseek.baseUrl + '/'))
  assert.equal(sent.at(-1).status, 200)
  const other = await start()
  delete providers.deepseek.baseUrl
  await run(direct, other, 'strict')
  assert.equal(sent.at(-1).status, 200)
})

test('strict Chat receives no new field or empty row for old, unpaired and non-tool history', async t => {
  const { start, run, sent } = fixture(t)
  const [user, assistant] = await start()
  const thought = assistant.content.find(block => block.type === 'reasoning')
  for (const history of [
    [user, assistant, result, question],
    [user, { ...assistant, source: { kind: 'model', provider: ROUTE_MAIN, model: direct } }, result],
    [user, { ...assistant, content: [thought, { type: 'text', text: 'answer' }] }],
    [user, { ...assistant, content: [thought] }],
    [user, assistant],
    [user, assistant, { role: 'tool', toolCallId: 'unmatched', content: 'no' }],
  ]) await run(direct, history, 'strict')
  assert.deepEqual(sent.slice(1).map(row => row.status), [200, 200, 200, 200, 200, 200])
})

test('Anthropic thinking and Gemini thought do not identify the inbound model as the Chat upstream', async t => {
  const { run, sent } = fixture(t)
  const anthropic = fromAnthropicRequest({ model: direct, max_tokens: 64, messages: [
    question, { role: 'assistant', content: [{ type: 'thinking', thinking: marker }, { type: 'tool_use', id: 'a', name: 'lookup', input: {} }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: 'ok' }] },
  ] })
  const gemini = fromGeminiRequest({ contents: [
    { role: 'user', parts: [{ text: 'query' }] },
    { role: 'model', parts: [{ thought: true, text: marker }, { functionCall: { id: 'a', name: 'lookup', args: {} } }] },
    { role: 'user', parts: [{ functionResponse: { id: 'a', name: 'lookup', response: {} } }] },
  ] }, direct)
  for (const { messages } of [anthropic, gemini]) {
    assert.ok(messages[1].content.some(block => block.type === 'reasoning' && block.text === marker))
    await run(direct, messages, 'strict')
    assert.equal(sent.at(-1).messages[1].tool_calls[0].id, 'a')
  }
  assert.deepEqual(sent.map(row => row.status), [200, 200])
})

test('a subscription checks its resolved endpoint on every turn and records the actual source', async t => {
  const { start, run, sent, replies } = fixture(t)
  const messages = await start()
  let endpoint = 'https://api.deepseek.com/v1/chat/completions'
  let seenByHook
  const runtime = createSubscriptionRuntime({ subscriptions: {
    list: () => [{ id: 'sub', enabled: true, provider: 'api', models: [model] }],
    resolve: async () => ({ id: 'sub', model, provider: 'api', wire: 'chat', endpoint, headers: {} }),
  }, onPayload(body) {
    // Inspect outside the hook too: the runtime intentionally ignores hook failures.
    seenByHook = structuredClone(body)
  } })
  const id = 'subscription:sub/' + model
  const assembled = new BlockAssembler()
  replies.push('tool')
  await runtime.complete({ model: id, messages }, chunk => assembled.push(chunk))
  assert.equal(seenByHook.messages[1].reasoning_content, undefined)
  assert.equal(sent.at(-1).messages[1].reasoning_content, marker)
  const next = toolHistory(assembled, id)
  await run(direct, next)
  assert.equal(sent.at(-1).messages[1].reasoning_content, marker)
  endpoint = 'https://strict.invalid/chat/completions'
  replies.push('strict')
  await runtime.complete({ model: id, messages: next })
  assert.equal(sent.at(-1).status, 200)
  assert.equal(sent.at(-1).messages[1].reasoning_content, undefined)
})
