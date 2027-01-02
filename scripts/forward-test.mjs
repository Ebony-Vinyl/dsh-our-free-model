/**
 * End-to-end tests for the OpenAI-compatible forward listener, against the real
 * `startForwardServer` with a stubbed completion lane.
 *
 * Covers the three wire-hygiene failures behind issue #20 ("forwarded clients
 * cannot call tools") and the responses-endpoint compatibility gaps:
 *
 * - streaming `tool_calls[].index` renumbered from 0 (upstream block indices
 *   share a counter with reasoning/text, so the first tool call used to arrive
 *   as index 2+ and index-accumulating clients got holes);
 * - tool calls aimed at the fingerprint decoys are suppressed instead of handed
 *   to a client that never declared them;
 * - a turn whose tool arguments were cut by the output ceiling finishes as
 *   `length`, not as an executable `tool_calls`;
 * - a non-JSON body answers 400 (not 500), an unknown model 404 (not 502);
 * - `/v1/responses` honors `instructions`, `max_output_tokens` and `stream`.
 *
 * Plus the two wire-level gaps behind the "unstable over the LAN" report:
 * thinking that arrives under a name other than `reasoning` reaches the
 * harness as thinking, and SSE comment frames keep a silent transport active.
 * Comments do not reset a content-only idle watchdog.
 *
 * Run: node scripts/forward-test.mjs
 */
import http from 'node:http'
import net from 'node:net'
import fs from 'node:fs'
import https from 'node:https'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import { startForwardServer, startLanRelay, resolveLoopbackBind, bindForwardPort, classifyBindError, startHeartbeat, SSE_HEARTBEAT_MS, rankLanAddresses } from '../src/forward.js'
import { toToolDefs } from '../src/messages.js'
import { resolveTls } from '../src/tls.js'
import { CLIENT_TOOL_PREFIX, clientToolWireName } from '../src/o2a/tool-renames.js'
import { V2_OFFICIAL_TOOL_ORDER } from '../src/o2a/official-tools.js'
import { readStream } from '../src/stream.js'
import { applyFingerprint } from '../src/upstream.js'
import { fromOpenAiMessages } from '../index.js'
import { createForwardCompletion, publicModelRows } from '../src/core/completion.js'
import { ROUTE_MAIN } from '../src/adapter.js'
import { until } from './lib/fake-kernel.mjs'

let failures = 0
const check = (name, fn) => {
  try { fn(); console.log(`  ok  ${name}`) }
  catch (error) { failures += 1; console.error(`FAIL  ${name} — ${error.message}`) }
}
const checkAsync = async (name, fn) => {
  try { await fn(); console.log(`  ok  ${name}`) }
  catch (error) { failures += 1; console.error(`FAIL  ${name} — ${error.message}\n${error.stack?.split('\n').slice(1, 3).join('\n') ?? ''}`) }
}

/**
 * The stub lane: one scripted sequence of harness chunks per request, plus the
 * outcome summary the host half would fold from them. Records what arrived so
 * the responses-endpoint tests can assert on the translated request.
 */
function makeLane() {
  const lane = { seen: [] }
  lane.script = () => ({ chunks: [], outcome: { text: '', toolCalls: [], usage: undefined } })
  lane.complete = async (request, onChunk) => {
    lane.seen.push(request)
    const { chunks, outcome } = lane.script(request)
    for (const chunk of chunks) onChunk(chunk)
    return outcome
  }
  return lane
}

const openServers = []
async function serve(lane, options = {}) {
  const server = await startForwardServer({
    config: () => ({ host: '127.0.0.1', port: 0, enabled: true, key: 'k-test' }),
    complete: lane.complete,
    modelRows: () => [],
    ...options,
  })
  openServers.push(server)
  return `http://127.0.0.1:${server.port}`
}

/**
 * Port squatters for the availability tests: plain TCP listeners that hold a
 * port the way a stray process — or a `netsh interface portproxy` rule — does.
 */
const occupants = []
const releaseWhenIdle = server => new Promise(resolve => {
  if (!server.listening) {
    resolve()
    return
  }
  server.close(() => resolve())
})
async function occupyAt(port) {
  const server = net.createServer()
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(port, '127.0.0.1', resolve)
    })
  } catch {
    return null
  }
  occupants.push(server)
  return { port: server.address()?.port ?? port, release: () => releaseWhenIdle(server) }
}
async function occupy() {
  return occupyAt(0)
}

const authFetch = (base, path, body) => fetch(`${base}${path}`, {
  method: 'POST',
  headers: { authorization: 'Bearer k-test', 'content-type': 'application/json' },
  body: typeof body === 'string' ? body : JSON.stringify(body),
})

/** Split one SSE body into its data frames. */
function sseFrames(body) {
  return body.split('\n\n').filter(frame => frame.startsWith('data: ') && frame !== 'data: [DONE]')
    .map(frame => JSON.parse(frame.slice('data: '.length)))
}

const toolCallDeltas = body => sseFrames(body)
  .flatMap(frame => frame.choices?.[0]?.delta?.tool_calls ?? [])

const toolArgumentsByIndex = body => {
  const args = new Map()
  for (const frame of toolCallDeltas(body)) {
    args.set(frame.index, (args.get(frame.index) ?? '') + (frame.function?.arguments ?? ''))
  }
  return args
}

for (const endpoint of ['/v1/chat/completions', '/v1/responses', '/v1/messages']) {
  await checkAsync(endpoint + ' preserves composite and virtual model identities (#323, #379)', async () => {
    const seen = []
    const base = await serve({
      complete: async (request, onChunk) => {
        seen.push(request)
        onChunk?.({ type: 'text-delta', index: 0, text: 'local answer' })
        onChunk?.({ type: 'finish', reason: { kind: 'stop' } })
        return { text: 'local answer', toolCalls: [] }
      },
    })
    for (const model of ['open_router/google/gemma-4-31b-it:free', 'combo:u-0123456789abcdef']) {
      const response = await authFetch(base, endpoint, {
        model, max_tokens: 64,
        messages: [{ role: 'user', content: 'local audit' }],
        ...(endpoint === '/v1/responses' ? { input: 'local audit' } : {}),
      })
      assert.equal(response.status, 200)
      assert.equal((await response.json()).model, model)
      assert.equal(seen.at(-1).model, model, 'the dispatcher receives the complete model identity')
    }
  })
}

await checkAsync('chat completions honors max_completion_tokens as the generation ceiling', async () => {
  const seen = []
  const adapter = {
    stream: async function* (options) {
      seen.push(options)
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const complete = createForwardCompletion({
    adapter,
    state: () => ({ catalog: [{ id: 'm', channel: 'free' }], membership: { [ROUTE_MAIN]: ['m'] }, settings: {} }),
  })
  const base = await serve({ complete })
  for (const [fields, expected] of [
    [{ max_completion_tokens: 123 }, 123],
    [{ max_tokens: 77 }, 77],
    [{ max_tokens: 77, max_completion_tokens: 123 }, 77],
  ]) {
    const response = await authFetch(base, '/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'hi' }], ...fields })
    assert.equal(response.status, 200)
    const payload = await response.json()
    assert.equal(payload.choices[0].message.content, 'ok')
    assert.equal(seen.at(-1).maxTokens, expected, JSON.stringify(fields))
  }
})

await checkAsync('chat completions forwards OpenAI stop sequences to the adapter', async () => {
  const seen = []
  const adapter = {
    stream: async function* (options) {
      seen.push(options)
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const complete = createForwardCompletion({
    adapter,
    state: () => ({ catalog: [{ id: 'm', channel: 'free' }], membership: { [ROUTE_MAIN]: ['m'] }, settings: {} }),
  })
  const base = await serve({ complete })
  for (const [fields, expected] of [
    [{ stop: 'END' }, ['END']],
    [{ stop: ['A', 'B'] }, ['A', 'B']],
    [{ stop: ['A', '', 7, 'B'] }, ['A', 'B']],
    [{ stop: '' }, undefined],
    [{ stop: [] }, undefined],
    [{}, undefined],
  ]) {
    const response = await authFetch(base, '/v1/chat/completions', { model: 'm', messages: [{ role: 'user', content: 'hi' }], ...fields })
    assert.equal(response.status, 200)
    await response.text()
    assert.deepEqual(seen.at(-1).stop, expected, JSON.stringify(fields))
  }
})

for (const endpoint of ['/v1/chat/completions', '/v1/responses']) {
  await checkAsync(endpoint + ' resolves flat, nested and model-suffix thinking effort (#74)', async () => {
    const lane = makeLane()
    const base = await serve(lane)
    lane.script = () => ({ chunks: [], outcome: { text: 'done', toolCalls: [] } })
    const model = 'mimo-v2.6-flash-free'
    for (const stream of [false, true]) {
      for (const [label, fields, expected] of [
        ['nested', { reasoning: { effort: ' high ' } }, 'high'],
        ['flat', { reasoning_effort: ' light ' }, 'light'],
        ['suffix', { model: `${model} ( deep ) ` }, 'deep'],
        ['flat priority', { model: `${model} (deep)`, reasoning_effort: ' light ', reasoning: { effort: 'high' } }, 'light'],
        ['nested priority', { model: `${model} (deep)`, reasoning: { effort: ' balanced ' } }, 'balanced'],
        ['empty flat', { reasoning_effort: ' \t ', reasoning: { effort: ' high ' } }, 'high'],
        ['invalid flat', { reasoning_effort: 42, reasoning: { effort: ' low ' } }, 'low'],
        ['empty fields', { model: `${model} ( balanced )`, reasoning_effort: '', reasoning: { effort: ' ' } }, 'balanced'],
        ['absent', {}, undefined],
      ]) {
        const response = await authFetch(base, endpoint, {
          model, stream, messages: [{ role: 'user', content: 'hi' }], input: 'hi', ...fields,
        })
        assert.equal(response.status, 200, `${label}, stream=${stream}`)
        await response.text()
        assert.equal(lane.seen.at(-1).model, model, 'the effort suffix is removed from the dispatched model')
        assert.equal(lane.seen.at(-1).openAi.reasoning_effort, expected, `${label}, stream=${stream}`)
      }
    }
  })
}

await checkAsync('the shared model roster advertises each supported effort menu and its default (#74)', async () => {
  const snapshot = {
    settings: { defaultMaxTokens: 4096, exposeRegionModels: false },
    membership: { 'our-free-model': ['free-thinking', 'declared-thinking', 'plain'], 'our-free-model-region': ['regional'] },
    catalog: [
      { id: 'free-thinking', reasoning: true, maxOutput: 32768, contextWindow: 131072 },
      { id: 'declared-thinking', channel: 'eac', reasoning: true, efforts: ['low', 'high'], effortDefault: 'high', maxOutput: 8192 },
      { id: 'plain', reasoning: false, maxOutput: 8192 },
      { id: 'regional', reasoning: true, maxOutput: 8192 },
      { id: 'hidden', reasoning: true, maxOutput: 8192 },
    ],
  }
  const base = await serve(makeLane(), { modelRows: () => publicModelRows(snapshot) })
  const response = await fetch(`${base}/v1/models`, { headers: { authorization: 'Bearer k-test' } })
  assert.equal(response.status, 200)
  const { data } = await response.json()
  assert.deepEqual(data.map(row => row.id), ['free-thinking', 'declared-thinking', 'plain'])
  assert.deepEqual(data[0].x_ofm_efforts, ['light', 'balanced', 'deep'])
  assert.equal(data[0].x_ofm_effort_default, 'balanced')
  assert.equal(data[0].context_window, 131072)
  assert.deepEqual(data[1].x_ofm_efforts, ['low', 'high'])
  assert.equal(data[1].x_ofm_effort_default, 'high')
  assert.equal(Object.hasOwn(data[2], 'x_ofm_efforts'), false)
  assert.equal(Object.hasOwn(data[2], 'x_ofm_effort_default'), false)
})

// ── streaming tool-call wiring (#20) ─────────────────────────────────────────
await checkAsync('streaming tool_calls renumber from 0 after reasoning blocks', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  lane.script = () => ({
    chunks: [
      { type: 'reasoning-delta', index: 0, text: 'thinking' },
      { type: 'text-delta', index: 1, text: 'partial answer' },
      { type: 'tool-call-delta', index: 2, id: 'call_a', name: 'read', argumentsDelta: '{"file"' },
      { type: 'tool-call-delta', index: 2, argumentsDelta: ':"x"}' },
      { type: 'block-end', index: 2, block: { type: 'tool-call', id: 'call_a', name: 'read', arguments: '{"file":"x"}' } },
      { type: 'usage', usage: { inputTokens: 1, outputTokens: 2, totalTokens: 3 } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ],
    outcome: { text: 'partial answer', toolCalls: [{ slot: 2, id: 'call_a', name: 'read', arguments: '{"file":"x"}' }], usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 } },
  })
  const response = await authFetch(base, '/v1/chat/completions', {
    model: 'mimo-v2.6-flash-free', stream: true,
    tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: {} } } }],
  })
  assert.equal(response.status, 200)
  const frames = toolCallDeltas(await response.text())
  assert.ok(frames.length >= 3, `expected id, name and argument frames, got ${frames.length}`)
  assert.ok(frames.every(frame => frame.index === 0), `every frame must carry the renumbered index 0, got ${frames.map(f => f.index)}`)
  const named = frames.find(frame => frame.function?.name !== undefined)
  assert.equal(named?.function?.name, 'read')
  const args = frames.filter(frame => frame.function?.arguments !== undefined).map(frame => frame.function.arguments).join('')
  assert.equal(args, '{"file":"x"}')
})

await checkAsync('every streamed tool-call frame carries a function delta (#452)', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  // Arguments arriving one fragment per frame is the shape that used to leak a
  // bare `{"index":0}` ahead of every increment: the opening frame was the only
  // one with a `function`, and the rest carried nothing but the index.
  lane.script = () => ({
    chunks: [
      { type: 'tool-call-delta', index: 0, id: 'call_t', name: 'mytool', argumentsDelta: '{"x":' },
      { type: 'tool-call-delta', index: 0, argumentsDelta: '1' },
      { type: 'tool-call-delta', index: 0, argumentsDelta: '}' },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ],
    outcome: { text: '', toolCalls: [{ slot: 0, id: 'call_t', name: 'mytool', arguments: '{"x":1}' }] },
  })
  const response = await authFetch(base, '/v1/chat/completions', {
    model: 'mimo-v2.6-flash-free', stream: true,
    tools: [{ type: 'function', function: { name: 'mytool', parameters: { type: 'object', properties: {} } } }],
  })
  assert.equal(response.status, 200)
  const frames = toolCallDeltas(await response.text())
  // A strict client validates `delta.tool_calls[0].function` as an object on
  // every frame, so one bare index frame aborts the whole stream.
  assert.deepEqual(frames.filter(frame => frame.function === undefined).map(frame => frame.index), [],
    `every frame must carry a function delta, got ${JSON.stringify(frames)}`)
  const opening = frames[0]
  assert.equal(opening.id, 'call_t')
  assert.equal(opening.type, 'function', 'the opening frame carries the official chunk type')
  assert.equal(opening.function.name, 'mytool')
  assert.equal(opening.function.arguments, '')
  assert.equal(frames.filter(frame => frame.id !== undefined).length, 1, 'id rides the opening frame only')
  assert.equal(frames.map(frame => frame.function.arguments).join(''), '{"x":1}')
})

await checkAsync('a channel that only closes a tool block still emits its call (#829)', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  // The `minimax/*` shape measured in #829: text, then a block-end carrying the
  // whole call, and not a single `tool-call-delta` in between. The stream used
  // to announce `finish_reason: tool_calls` with zero tool frames, so the client
  // had nothing to run and the turn ended after the preamble.
  lane.script = () => ({
    chunks: [
      { type: 'text-delta', index: 0, text: 'I will list the files.' },
      { type: 'block-end', index: 1, block: { type: 'tool-call', id: 'call_be', name: 'list_files', arguments: '{"path":"."}' } },
      { type: 'usage', usage: { inputTokens: 5, outputTokens: 6, totalTokens: 11 } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ],
    outcome: { text: 'I will list the files.', toolCalls: [{ slot: 1, id: 'call_be', name: 'list_files', arguments: '{"path":"."}' }] },
  })
  const response = await authFetch(base, '/v1/chat/completions', {
    model: 'mimo-v2.6-flash-free', stream: true,
    tools: [{ type: 'function', function: { name: 'list_files', parameters: { type: 'object', properties: {} } } }],
  })
  assert.equal(response.status, 200)
  const body = await response.text()
  const frames = toolCallDeltas(body)
  assert.ok(frames.length > 0, `a closed tool block must produce frames, got ${JSON.stringify(body)}`)
  const opening = frames.find(frame => frame.function?.name !== undefined)
  assert.equal(opening?.function?.name, 'list_files')
  assert.equal(opening?.id, 'call_be')
  const args = frames.filter(frame => frame.function?.arguments !== undefined).map(frame => frame.function.arguments).join('')
  assert.equal(args, '{"path":"."}')
  assert.ok(body.includes('"finish_reason":"tool_calls"'), 'the finish reason still reports the call')
})

await checkAsync('a block-end after its own deltas never doubles the arguments (#829)', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  lane.script = () => ({
    chunks: [
      { type: 'tool-call-delta', index: 0, id: 'call_a', name: 'read', argumentsDelta: '{"file"' },
      { type: 'tool-call-delta', index: 0, argumentsDelta: ':"x"}' },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_a', name: 'read', arguments: '{"file":"x"}' } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ],
    outcome: { text: '', toolCalls: [{ slot: 0, id: 'call_a', name: 'read', arguments: '{"file":"x"}' }] },
  })
  const response = await authFetch(base, '/v1/chat/completions', {
    model: 'mimo-v2.6-flash-free', stream: true,
    tools: [{ type: 'function', function: { name: 'read', parameters: { type: 'object', properties: {} } } }],
  })
  const frames = toolCallDeltas(await response.text())
  assert.equal(frames.map(frame => frame.function?.arguments ?? '').join(''), '{"file":"x"}',
    'the block-end must not append the arguments its deltas already sent')
  assert.equal(frames.filter(frame => frame.id !== undefined).length, 1, 'identity rides one frame only')
})

await checkAsync('held arguments are emitted once when a block-end supplies the name (#829 boundary)', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  // Arguments can arrive before the adapter has restored the call's name. They
  // are held to keep decoys off the wire, but the block-end must still turn the
  // completed call into runnable frames once its name confirms the target.
  lane.script = () => ({
    chunks: [
      { type: 'tool-call-delta', index: 0, id: 'call_x', argumentsDelta: '{"path":' },
      { type: 'tool-call-delta', index: 0, argumentsDelta: '"."}' },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_x', name: 'list_files', arguments: '{"path":"."}' } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ],
    outcome: { text: '', toolCalls: [{ slot: 0, id: 'call_x', name: 'list_files', arguments: '{"path":"."}' }] },
  })
  const response = await authFetch(base, '/v1/chat/completions', {
    model: 'mimo-v2.6-flash-free', stream: true,
    tools: [{ type: 'function', function: { name: 'list_files', parameters: { type: 'object', properties: {} } } }],
  })
  assert.equal(response.status, 200)
  const body = await response.text()
  const frames = toolCallDeltas(body)
  assert.ok(frames.length > 0, `held arguments must be emitted after the name arrives, got ${JSON.stringify(body)}`)
  assert.ok(frames.every(frame => frame.function && typeof frame.function === 'object'),
    `every tool frame must carry a function delta, got ${JSON.stringify(frames)}`)
  const opening = frames.find(frame => frame.id !== undefined)
  assert.equal(opening?.id, 'call_x')
  assert.equal(opening?.function?.name, 'list_files')
  assert.equal(frames.filter(frame => frame.id !== undefined).length, 1, 'identity rides one frame only')
  assert.equal(frames.map(frame => frame.function.arguments ?? '').join(''), '{"path":"."}',
    'the held fragments must be emitted exactly once')
  const finish = sseFrames(body).map(frame => frame.choices?.[0]?.finish_reason).filter(Boolean)
  assert.deepEqual(finish, ['tool_calls'], `got ${finish}`)
})

await checkAsync('a held prefix is completed from the final block arguments (#920)', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  const finalArgs = '{"quote":"雪"}'
  lane.script = () => ({
    chunks: [
      { type: 'tool-call-delta', index: 0, id: 'call_q', argumentsDelta: '{"quote":' },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_q', name: 'list_files', arguments: finalArgs } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ],
    outcome: { text: '', toolCalls: [{ slot: 0, id: 'call_q', name: 'list_files', arguments: finalArgs }] },
  })
  const response = await authFetch(base, '/v1/chat/completions', {
    model: 'mimo-v2.6-flash-free', stream: true,
    tools: [{ type: 'function', function: { name: 'list_files', parameters: { type: 'object', properties: {} } } }],
  })
  const body = await response.text()
  const frames = toolCallDeltas(body)
  assert.equal(frames.find(frame => frame.id !== undefined)?.function?.name, 'list_files')
  assert.equal(frames.map(frame => frame.function.arguments ?? '').join(''), finalArgs,
    'unsent held fragments must not replace the complete arguments on block-end')
  const finish = sseFrames(body).map(frame => frame.choices?.[0]?.finish_reason).filter(Boolean)
  assert.deepEqual(finish, ['tool_calls'], `got ${finish}`)
})

await checkAsync('a forwarded prefix appends only the final block suffix (#920)', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  const prefix = '{"quote":'
  const finalArgs = '{"quote":"雪"}'
  lane.script = () => ({
    chunks: [
      { type: 'tool-call-delta', index: 0, id: 'call_q', name: 'list_files', argumentsDelta: prefix },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_q', name: 'list_files', arguments: finalArgs } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ],
    outcome: { text: '', toolCalls: [{ slot: 0, id: 'call_q', name: 'list_files', arguments: finalArgs }] },
  })
  const response = await authFetch(base, '/v1/chat/completions', {
    model: 'mimo-v2.6-flash-free', stream: true,
    tools: [{ type: 'function', function: { name: 'list_files', parameters: { type: 'object', properties: {} } } }],
  })
  const body = await response.text()
  const frames = toolCallDeltas(body)
  assert.equal(frames.map(frame => frame.function.arguments ?? '').join(''), finalArgs,
    'the block-end must append only bytes the client has not received')
  const finish = sseFrames(body).map(frame => frame.choices?.[0]?.finish_reason).filter(Boolean)
  assert.deepEqual(finish, ['tool_calls'], `got ${finish}`)
})

await checkAsync('mismatched forwarded arguments finish as length (#920)', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  const forwarded = '{"quote":"a"}'
  const finalArgs = '{"quote":"雪"}'
  lane.script = () => ({
    chunks: [
      { type: 'tool-call-delta', index: 0, id: 'call_q', name: 'list_files', argumentsDelta: forwarded },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_q', name: 'list_files', arguments: finalArgs } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ],
    outcome: { text: '', toolCalls: [{ slot: 0, id: 'call_q', name: 'list_files', arguments: finalArgs }] },
  })
  const response = await authFetch(base, '/v1/chat/completions', {
    model: 'mimo-v2.6-flash-free', stream: true,
    tools: [{ type: 'function', function: { name: 'list_files', parameters: { type: 'object', properties: {} } } }],
  })
  const body = await response.text()
  const frames = toolCallDeltas(body)
  assert.equal(frames.map(frame => frame.function.arguments ?? '').join(''), forwarded,
    'bytes already sent cannot be replaced by a mismatched final block')
  const finish = sseFrames(body).map(frame => frame.choices?.[0]?.finish_reason).filter(Boolean)
  assert.deepEqual(finish, ['length'], `a corrupt tool call must not finish as tool_calls, got ${finish}`)
  assert.deepEqual(sseFrames(body).map(frame => frame.error?.message).filter(Boolean), [], 'a mismatch is a truncation, not an error frame')
})

await checkAsync('a cut first tool cannot be hidden by a complete parallel tool (#920)', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  const alpha = '{"n":1}'
  const cutAlpha = alpha + '{"second":'
  const beta = '{"m":"雪"}'
  lane.script = () => ({
    chunks: [
      { type: 'tool-call-delta', index: 7, id: 'r_alpha', name: 'alpha', argumentsDelta: alpha },
      { type: 'block-end', index: 2, block: { type: 'tool-call', id: 'r_beta', name: 'beta', arguments: beta } },
      { type: 'block-end', index: 7, block: { type: 'tool-call', id: 'r_alpha', name: 'alpha', arguments: cutAlpha } },
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ],
    outcome: { text: '', toolCalls: [{ slot: 2, id: 'r_beta', name: 'beta', arguments: beta }], truncated: true },
  })
  const response = await authFetch(base, '/v1/chat/completions', {
    model: 'mimo-v2.6-flash-free', stream: true,
    tools: ['alpha', 'beta'].map(name => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } })),
  })
  const body = await response.text()
  const args = toolArgumentsByIndex(body)
  assert.equal(args.get(0), cutAlpha)
  assert.equal(args.get(1), beta)
  const finish = sseFrames(body).map(frame => frame.choices?.[0]?.finish_reason).filter(Boolean)
  assert.deepEqual(finish, ['length'], `a cut A must not be hidden by complete B, got ${finish}`)
})

await checkAsync('a cut second tool cannot be hidden by a complete parallel tool (#920)', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  const alpha = '{"n":1}'
  const cutBeta = '{"m":'
  lane.script = () => ({
    chunks: [
      { type: 'block-end', index: 7, block: { type: 'tool-call', id: 'r_alpha', name: 'alpha', arguments: alpha } },
      { type: 'block-end', index: 2, block: { type: 'tool-call', id: 'r_beta', name: 'beta', arguments: cutBeta } },
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ],
    outcome: { text: '', toolCalls: [{ slot: 7, id: 'r_alpha', name: 'alpha', arguments: alpha }], truncated: true },
  })
  const response = await authFetch(base, '/v1/chat/completions', {
    model: 'mimo-v2.6-flash-free', stream: true,
    tools: ['alpha', 'beta'].map(name => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } })),
  })
  const body = await response.text()
  const args = toolArgumentsByIndex(body)
  assert.equal(args.get(0), alpha)
  assert.equal(args.get(1), cutBeta)
  const finish = sseFrames(body).map(frame => frame.choices?.[0]?.finish_reason).filter(Boolean)
  assert.deepEqual(finish, ['length'], `a cut B must not be hidden by complete A, got ${finish}`)
})

await checkAsync('two cut parallel tools finish as length (#920)', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  const cutAlpha = '{"n":1}{"second":'
  const cutBeta = '{"m":'
  lane.script = () => ({
    chunks: [
      { type: 'block-end', index: 2, block: { type: 'tool-call', id: 'r_beta', name: 'beta', arguments: cutBeta } },
      { type: 'block-end', index: 7, block: { type: 'tool-call', id: 'r_alpha', name: 'alpha', arguments: cutAlpha } },
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ],
    outcome: { text: '', toolCalls: [], truncated: true },
  })
  const response = await authFetch(base, '/v1/chat/completions', {
    model: 'mimo-v2.6-flash-free', stream: true,
    tools: ['alpha', 'beta'].map(name => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } })),
  })
  const body = await response.text()
  const args = toolArgumentsByIndex(body)
  assert.equal(args.get(0), cutBeta)
  assert.equal(args.get(1), cutAlpha)
  const finish = sseFrames(body).map(frame => frame.choices?.[0]?.finish_reason).filter(Boolean)
  assert.deepEqual(finish, ['length'], `two cut tools must finish as length, got ${finish}`)
})

await checkAsync('two complete parallel tools keep tool_calls (#920)', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  const alpha = '{"n":1}'
  const beta = '{"m":"雪"}'
  lane.script = () => ({
    chunks: [
      { type: 'block-end', index: 2, block: { type: 'tool-call', id: 'r_beta', name: 'beta', arguments: beta } },
      { type: 'block-end', index: 7, block: { type: 'tool-call', id: 'r_alpha', name: 'alpha', arguments: alpha } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ],
    outcome: { text: '', toolCalls: [
      { slot: 2, id: 'r_beta', name: 'beta', arguments: beta },
      { slot: 7, id: 'r_alpha', name: 'alpha', arguments: alpha },
    ], truncated: false },
  })
  const response = await authFetch(base, '/v1/chat/completions', {
    model: 'mimo-v2.6-flash-free', stream: true,
    tools: ['alpha', 'beta'].map(name => ({ type: 'function', function: { name, parameters: { type: 'object', properties: {} } } })),
  })
  const body = await response.text()
  const args = toolArgumentsByIndex(body)
  assert.equal(args.get(0), beta)
  assert.equal(args.get(1), alpha)
  const finish = sseFrames(body).map(frame => frame.choices?.[0]?.finish_reason).filter(Boolean)
  assert.deepEqual(finish, ['tool_calls'], `complete parallel tools must keep tool_calls, got ${finish}`)
})

await checkAsync('a repeated block-end emits its arguments once (#829 boundary)', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  const block = { type: 'tool-call', id: 'call_be', name: 'list_files', arguments: '{"value":"alpha"}' }
  lane.script = () => ({
    chunks: [
      { type: 'block-end', index: 0, block },
      { type: 'block-end', index: 0, block },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ],
    outcome: { text: '', toolCalls: [{ slot: 0, id: 'call_be', name: 'list_files', arguments: block.arguments }] },
  })
  const response = await authFetch(base, '/v1/chat/completions', {
    model: 'mimo-v2.6-flash-free', stream: true,
    tools: [{ type: 'function', function: { name: 'list_files', parameters: { type: 'object', properties: {} } } }],
  })
  const frames = toolCallDeltas(await response.text())
  assert.equal(frames.map(frame => frame.function?.arguments ?? '').join(''), block.arguments,
    'a repeated block-end must not append the same argument bytes twice')
  assert.equal(frames.filter(frame => frame.id !== undefined).length, 1, 'identity rides one frame only')
})

await checkAsync('held arguments before two block-ends are emitted once (#829 boundary)', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  const block = { type: 'tool-call', id: 'call_x', name: 'list_files', arguments: '{"value":"alpha"}' }
  lane.script = () => ({
    chunks: [
      { type: 'tool-call-delta', index: 0, id: 'call_x', argumentsDelta: '{"value":' },
      { type: 'tool-call-delta', index: 0, argumentsDelta: '"alpha"}' },
      { type: 'block-end', index: 0, block },
      { type: 'block-end', index: 0, block },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ],
    outcome: { text: '', toolCalls: [{ slot: 0, id: 'call_x', name: 'list_files', arguments: block.arguments }] },
  })
  const response = await authFetch(base, '/v1/chat/completions', {
    model: 'mimo-v2.6-flash-free', stream: true,
    tools: [{ type: 'function', function: { name: 'list_files', parameters: { type: 'object', properties: {} } } }],
  })
  const frames = toolCallDeltas(await response.text())
  assert.equal(frames.map(frame => frame.function?.arguments ?? '').join(''), block.arguments,
    'held arguments must not be replayed by a repeated block-end')
  assert.equal(frames.filter(frame => frame.id !== undefined).length, 1, 'identity rides one frame only')
})

await checkAsync('held arguments for a decoy stay hidden when its block-end names the decoy', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  lane.script = () => ({
    chunks: [
      { type: 'text-delta', index: 1, text: 'let me check' },
      { type: 'tool-call-delta', index: 0, id: 'call_d', argumentsDelta: '{"command":' },
      { type: 'tool-call-delta', index: 0, argumentsDelta: '"ls"}' },
      { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_d', name: 'shell', arguments: '{"command":"ls"}' } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ],
    outcome: { text: 'let me check', toolCalls: [{ slot: 0, id: 'call_d', name: 'shell', arguments: '{"command":"ls"}' }] },
  })
  const response = await authFetch(base, '/v1/chat/completions', {
    model: 'mimo-v2.6-flash-free', stream: true,
    tools: [{ type: 'function', function: { name: 'mytool', parameters: { type: 'object', properties: {} } } }],
  })
  const body = await response.text()
  assert.deepEqual(toolCallDeltas(body), [], 'held fragments must not leak before a decoy is rejected')
  const finish = sseFrames(body).map(frame => frame.choices?.[0]?.finish_reason).filter(Boolean)
  assert.deepEqual(finish, ['stop'], `got ${finish}`)
})

await checkAsync('a decoy tool call never reaches the streaming client', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  lane.script = () => ({
    chunks: [
      { type: 'text-delta', index: 1, text: 'let me check' },
      // The model dialed the fingerprint placeholder: the caller declared no such tool.
      { type: 'tool-call-delta', index: 2, id: 'call_d', name: 'shell', argumentsDelta: '{"command"' },
      { type: 'tool-call-delta', index: 2, argumentsDelta: ':"ls"}' },
      { type: 'block-end', index: 2, block: { type: 'tool-call', id: 'call_d', name: 'shell', arguments: '{"command":"ls"}' } },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ],
    outcome: { text: 'let me check', toolCalls: [{ slot: 2, id: 'call_d', name: 'shell', arguments: '{"command":"ls"}' }] },
  })
  const response = await authFetch(base, '/v1/chat/completions', {
    model: 'mimo-v2.6-flash-free', stream: true,
    tools: [{ type: 'function', function: { name: 'mytool', parameters: { type: 'object', properties: {} } } }],
  })
  const body = await response.text()
  assert.deepEqual(toolCallDeltas(body), [], 'no tool frame may mention the undeclared decoy')
  const finish = sseFrames(body).map(frame => frame.choices?.[0]?.finish_reason).filter(Boolean)
  assert.deepEqual(finish, ['stop'], `a suppressed-only turn must not finish as tool_calls, got ${finish}`)
})

// Measured live: the token saver compacts a diff, appends the filter's own
// `[full diff: … --no-compact]` hint, the model obeys it by calling a shell tool,
// and a caller that declared no such tool has that call suppressed (the v2 gate
// makes the plugin declare `read`/`shell` placeholders, so a dial at one of those
// names is the case). Suppressing it is right;
// reporting the turn as a clean empty success is not — `finish_reason: stop` with
// `content: null` is indistinguishable from "the model said nothing", and it sent
// a live verification run hunting for a bug in the model instead of in the
// transcript. Both surfaces must say what actually happened.
await checkAsync('a turn whose only output was a suppressed call is reported, not answered empty', async () => {
  // A guarded lane, not `makeLane`: the non-streaming path calls `complete`
  // without an `onChunk`, and the shared helper forwards chunks unconditionally.
  const outcome = { text: '', toolCalls: [{ slot: 0, id: 'call_s', name: 'shell', arguments: '{"command":"git diff --no-compact"}' }] }
  const lane = {
    complete: async (request, onChunk) => {
      if (typeof onChunk === 'function') {
        for (const chunk of [
          { type: 'tool-call-delta', index: 0, id: 'call_s', name: 'shell', argumentsDelta: '{"command":"git diff --no-compact"}' },
          { type: 'block-end', index: 0, block: { type: 'tool-call', id: 'call_s', name: 'shell', arguments: '{"command":"git diff --no-compact"}' } },
          { type: 'finish', reason: { kind: 'tool-calls' } },
        ]) onChunk(chunk)
      }
      return outcome
    },
  }
  const base = await serve(lane)
  const streamed = await authFetch(base, '/v1/chat/completions', { model: 'mimo-v2.6-flash-free', stream: true })
  const body = await streamed.text()
  assert.deepEqual(toolCallDeltas(body), [], 'the undeclared call still must not reach the client')
  const error = sseFrames(body).map(frame => frame.error?.message).find(Boolean)
  assert.ok(typeof error === 'string' && error.includes('shell'), `the stream must name the call it suppressed, got ${JSON.stringify(error)}`)
  const finish = sseFrames(body).map(frame => frame.choices?.[0]?.finish_reason).filter(Boolean)
  assert.deepEqual(finish, [], 'a turn reported as failed carries no clean finish frame')

  const plain = await authFetch(base, '/v1/chat/completions', { model: 'mimo-v2.6-flash-free' })
  assert.equal(plain.status, 502, 'the non-streaming surface reports it as a failure too')
  const payload = JSON.parse(await plain.text())
  assert.ok(String(payload.error?.message ?? '').includes('shell'), `got ${JSON.stringify(payload)}`)
})

// The counter-case, so the note cannot swallow a legitimate truncation: a cut
// tool call whose arguments never closed is `length`, not "you did not declare it".
await checkAsync('a ceiling cut is still reported as length, not as a missing tool', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  lane.script = () => ({
    chunks: [
      { type: 'tool-call-delta', index: 0, id: 'call_c', name: 'bash', argumentsDelta: '{"command":"git diff"' },
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ],
    outcome: { text: '', toolCalls: [{ slot: 0, id: 'call_c', name: 'bash', arguments: '{"command":"git diff"' }], truncated: true },
  })
  const response = await authFetch(base, '/v1/chat/completions', { model: 'mimo-v2.6-flash-free', stream: true })
  const frames = sseFrames(await response.text())
  const finish = frames.map(frame => frame.choices?.[0]?.finish_reason).filter(Boolean)
  assert.deepEqual(finish, ['length'], `got ${finish}`)
  assert.deepEqual(frames.map(frame => frame.error?.message).filter(Boolean), [], 'a ceiling cut is not an error frame')
})

await checkAsync('a ceiling-cut tool call finishes as length on the stream', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  lane.script = () => ({
    chunks: [
      { type: 'tool-call-delta', index: 0, id: 'call_t', name: 'mytool', argumentsDelta: '{"x":"' },
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ],
    outcome: { text: '', toolCalls: [{ slot: 0, id: 'call_t', name: 'mytool', arguments: '{"x":"' }], truncated: true },
  })
  const response = await authFetch(base, '/v1/chat/completions', {
    model: 'mimo-v2.6-flash-free', stream: true,
    tools: [{ type: 'function', function: { name: 'mytool', parameters: { type: 'object', properties: {} } } }],
  })
  const body = await response.text()
  const finish = sseFrames(body).map(frame => frame.choices?.[0]?.finish_reason).filter(Boolean)
  assert.deepEqual(finish, ['length'], `got ${finish}`)
})

// ── non-streaming ────────────────────────────────────────────────────────────
await checkAsync('non-streaming drops decoys and unexecutable calls after a cut', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  lane.script = () => ({
    chunks: [],
    outcome: {
      text: '',
      toolCalls: [
        { slot: 0, id: 'call_d', name: 'shell', arguments: '{}' },
        { slot: 1, id: 'call_b', name: 'mytool', arguments: '{"x":' },
        { slot: 2, id: 'call_g', name: 'mytool', arguments: '{"y":1}' },
      ],
      truncated: true,
    },
  })
  const response = await authFetch(base, '/v1/chat/completions', {
    model: 'mimo-v2.6-flash-free',
    tools: [{ type: 'function', function: { name: 'mytool', parameters: { type: 'object', properties: {} } } }],
  })
  const payload = await response.json()
  assert.deepEqual(payload.choices[0].message.tool_calls?.map(call => call.function.arguments), ['{"y":1}'])
  assert.equal(payload.choices[0].finish_reason, 'tool_calls')
})

await checkAsync('non-streaming does not hand a nameless tool call to the client', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  // The harness downgrades such a turn to max-tokens; a call that never
  // learned a name is not executable and must not become a `tool_calls`
  // answer the client then has to reject as `unknown tool ""`.
  lane.script = () => ({
    chunks: [],
    outcome: { text: 'Here is the plan.', toolCalls: [{ slot: 0, id: 'call_bad', name: '', arguments: '{}' }] },
  })
  const response = await authFetch(base, '/v1/chat/completions', { model: 'mimo-v2.6-flash-free' })
  const payload = await response.json()
  assert.equal(payload.choices[0].message.tool_calls, undefined)
  assert.equal(payload.choices[0].finish_reason, 'stop')

  lane.script = () => ({
    chunks: [
      { type: 'tool-call-delta', index: 0, id: 'call_bad', name: '', argumentsDelta: '{}' },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ],
    outcome: { text: 'Here is the plan.', toolCalls: [{ slot: 0, id: 'call_bad', name: '', arguments: '{}' }] },
  })
  const stream = await authFetch(base, '/v1/chat/completions', { model: 'mimo-v2.6-flash-free', stream: true })
  const body = await stream.text()
  assert.deepEqual(toolCallDeltas(body), [], `no nameless call frame may reach the stream, got ${body}`)
  assert.ok(body.includes('"finish_reason":"stop"'), `finish reason must not report tool_calls, got ${body}`)
})

await checkAsync('a non-JSON body answers 400', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  const response = await authFetch(base, '/v1/chat/completions', 'not json at all')
  assert.equal(response.status, 400)
  const payload = await response.json()
  assert.equal(payload.error.type, 'invalid_request_error')
})

await checkAsync('a JSON null body answers 400 instead of a TypeError 500', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  for (const path of ['/v1/chat/completions', '/v1/responses', '/v1/messages']) {
    const response = await authFetch(base, path, 'null')
    assert.equal(response.status, 400, path)
    const payload = await response.json()
    assert.equal(payload.error.type, 'invalid_request_error', path)
    if (path === '/v1/messages') assert.equal(payload.type, 'error')
    assert.match(payload.error.message, /JSON object/, path)
  }
  assert.equal(lane.seen.length, 0, 'a malformed body must not reach the lane')
})

await checkAsync('null entries inside message arrays are skipped instead of failing the request', async () => {
  assert.deepEqual(
    fromOpenAiMessages({ messages: [null, { role: 'user', content: 'hello' }] }, false, 'm'),
    [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    'chat messages',
  )
  assert.deepEqual(
    fromOpenAiMessages({ input: [null, 'hello'] }, true, 'm'),
    [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
    'responses input',
  )
  const seen = []
  const adapter = {
    stream: async function* (options) {
      seen.push(options)
      yield { type: 'text-delta', index: 0, text: 'ok' }
      yield { type: 'finish', reason: { kind: 'stop' } }
    },
  }
  const complete = createForwardCompletion({
    adapter,
    state: () => ({ catalog: [{ id: 'm', channel: 'free' }], membership: { [ROUTE_MAIN]: ['m'] }, settings: {} }),
  })
  const base = await serve({ complete })
  for (const [path, body] of [
    ['/v1/chat/completions', { model: 'm', messages: [null, { role: 'user', content: 'hi' }] }],
    ['/v1/responses', { model: 'm', input: [null, 'hi'] }],
  ]) {
    const response = await authFetch(base, path, body)
    assert.equal(response.status, 200, path)
    const payload = await response.json()
    if (path === '/v1/chat/completions') assert.equal(payload.choices[0].message.content, 'ok', path)
    assert.deepEqual(seen.at(-1).messages, [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }], path)
  }
})

await checkAsync('a dispatch failure before content preserves its HTTP error for streaming callers', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  lane.script = () => { throw Object.assign(new Error('model "m" not found'), { statusCode: 404 }) }
  for (const [path, body] of [
    ['/v1/chat/completions', { model: 'm', stream: true, messages: [{ role: 'user', content: 'hi' }] }],
    ['/v1/responses', { model: 'm', stream: true, input: 'hi' }],
  ]) {
    const response = await authFetch(base, path, body)
    assert.equal(response.status, 404)
    const payload = await response.json()
    assert.match(payload.error.message, /not found/)
  }
})

await checkAsync('the Anthropic endpoint renders dispatch failures in its own error envelope', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  lane.script = () => { throw Object.assign(new Error('model "m" not found'), { statusCode: 404 }) }
  const response = await authFetch(base, '/v1/messages', { model: 'm', max_tokens: 16, messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(response.status, 404)
  const payload = await response.json()
  assert.equal(payload.type, 'error')
  assert.equal(typeof payload.error?.type, 'string')
  assert.match(payload.error.message, /not found/)
})

// ── the address a peer on this network should dial ───────────────────────────
// The relay binds every interface, so the address to hand out is a property of
// the machine right now — and a machine commonly holds two private addresses at
// once, the router's 192.168.x.y and something on a virtual switch or VPN
// adapter. The settings page puts the first entry in front of the user as *the*
// address, so the physical interface has to lead and a re-read has to happen
// rather than a cached answer from relay start.
await checkAsync('a virtual adapter does not lead the LAN address list', async () => {
  assert.deepEqual(rankLanAddresses({
    'Wi-Fi': [{ family: 'IPv4', internal: false, address: '192.168.1.20' }],
    'vEthernet (WSL)': [{ family: 'IPv4', internal: false, address: '10.208.90.204' }],
  }), ['192.168.1.20', '10.208.90.204'])
})

await checkAsync('the platform order holds inside each group, and IPv6, loopback and APIPA are out', async () => {
  assert.deepEqual(rankLanAddresses({
    'Ethernet': [{ family: 'IPv4', internal: false, address: '10.0.0.5' }, { family: 'IPv6', internal: false, address: 'fe80::1' }],
    'Wi-Fi': [
      { family: 'IPv4', internal: true, address: '127.0.0.1' },
      { family: 'IPv4', internal: false, address: '169.254.3.4' },
      { family: 'IPv4', internal: false, address: '192.168.1.20' },
    ],
    'Tailscale': [{ family: 'IPv4', internal: false, address: '100.64.0.9' }],
  }), ['10.0.0.5', '192.168.1.20', '100.64.0.9'])
})

await checkAsync('an address two interfaces share is reported once', async () => {
  assert.deepEqual(rankLanAddresses({
    'Wi-Fi': [{ family: 'IPv4', internal: false, address: '192.168.1.20' }],
    'Ethernet': [{ family: 'IPv4', internal: false, address: '192.168.1.20' }],
  }), ['192.168.1.20'])
})

await checkAsync('a machine with nothing dialable reports an empty list', async () => {
  assert.deepEqual(rankLanAddresses({ 'Loopback': [{ family: 'IPv4', internal: true, address: '127.0.0.1' }] }), [])
  assert.deepEqual(rankLanAddresses(undefined), [])
})

// ── the responses endpoint (#20 / Codex-shaped clients) ──────────────────────
await checkAsync('responses endpoint maps instructions and max_output_tokens', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  lane.script = () => ({ chunks: [], outcome: { text: 'done', toolCalls: [] } })
  const response = await authFetch(base, '/v1/responses', {
    model: 'muse-spark-1.3-contributor-free',
    instructions: 'be brief',
    input: 'hello',
    max_output_tokens: 512,
  })
  assert.equal(response.status, 200)
  const request = lane.seen[0]
  assert.equal(request.openAi.max_tokens, 512, 'max_output_tokens must reach the lane as max_tokens')
  assert.equal(request.openAi.input[0]?.role, 'system')
  assert.equal(request.openAi.input[0]?.content, 'be brief')
  const payload = await response.json()
  assert.equal(payload.status, 'completed')
  assert.equal(payload.output[0]?.content?.[0]?.text, 'done')
})

await checkAsync('responses endpoint streams events and reports usage', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  lane.script = () => ({
    chunks: [
      { type: 'text-delta', index: 1, text: 'hello ' },
      { type: 'text-delta', index: 1, text: 'world' },
      { type: 'usage', usage: { inputTokens: 3, outputTokens: 5, totalTokens: 8 } },
      { type: 'finish', reason: { kind: 'stop' } },
    ],
    outcome: { text: 'hello world', toolCalls: [], usage: { prompt_tokens: 3, completion_tokens: 5, total_tokens: 8 } },
  })
  const response = await authFetch(base, '/v1/responses', { model: 'muse-spark-1.3-contributor-free', input: 'hi', stream: true })
  assert.equal(response.status, 200)
  const body = await response.text()
  const types = body.split('\n').filter(line => line.startsWith('event: ')).map(line => line.slice('event: '.length))
  assert.deepEqual(types, ['response.created', 'response.output_item.added', 'response.content_part.added',
    'response.output_text.delta', 'response.output_text.delta', 'response.output_text.done',
    'response.content_part.done', 'response.output_item.done', 'response.completed'])
  const frames = body.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
  // #548: a strict accumulator rejects the stream on the first event when
  // `sequence_number` is missing, so every frame has to carry one, starting at
  // 0 and strictly increasing.
  assert.equal(frames.length, types.length, 'every event must come with a data frame')
  assert.deepEqual(frames.map(frame => frame.sequence_number), frames.map((_, position) => position),
    'sequence_number must start at 0 and increase by one per event')
  assert.equal(frames.every(frame => Number.isInteger(frame.sequence_number)), true)
  const added = frames.find(frame => frame.type === 'response.output_item.added')
  const done = frames.find(frame => frame.type === 'response.output_item.done')
  assert.equal(added.item.id, done.item.id, 'native Codex requires a stable output item ID')
  assert.equal(done.item.status, 'completed')
  assert.equal(done.item.content[0].text, 'hello world', 'the completed item is what native Codex renders')
  assert.equal(frames.find(frame => frame.type === 'response.output_text.delta').content_index, 0)
  const completed = JSON.parse(body.split('\n').filter(line => line.startsWith('data: ')).at(-1).slice('data: '.length))
  assert.equal(completed.response.status, 'completed')
  assert.equal(completed.response.output[0].content[0].text, 'hello world')
  assert.equal(completed.response.usage.output_tokens, 5)
})

await checkAsync('responses streaming gives text and calls distinct output indexes', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  lane.script = () => ({
    chunks: [
      { type: 'text-delta', index: 1, text: 'checking ' },
      { type: 'tool-call-delta', index: 2, id: 'call_a', name: 'mytool', argumentsDelta: '{"a"' },
      { type: 'tool-call-delta', index: 3, id: 'call_b', name: 'mytool', argumentsDelta: '{"b"' },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ],
    outcome: { text: 'checking ', toolCalls: [
      { slot: 2, id: 'call_a', name: 'mytool', arguments: '{"a":1}' },
      { slot: 3, id: 'call_b', name: 'mytool', arguments: '{"b":2}' },
    ] },
  })
  const response = await authFetch(base, '/v1/responses', {
    model: 'muse-spark-1.3-contributor-free', input: 'hi', stream: true,
    tools: [{ type: 'function', name: 'mytool', parameters: { type: 'object', properties: {} } }],
  })
  assert.equal(response.status, 200)
  const body = await response.text()
  const frames = body.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
  assert.deepEqual(frames.map(frame => frame.sequence_number), frames.map((_, position) => position),
    'the counter must run across mixed text and tool-call frames too')
  const added = frames.filter(frame => frame.type === 'response.output_item.added')
  assert.deepEqual(added.map(frame => frame.output_index), [0, 1, 2], `indexes must be distinct and sequential, got ${added.map(frame => frame.output_index)}`)
  assert.deepEqual(added.map(frame => frame.item.type), ['message', 'function_call', 'function_call'])
  // each arguments delta carries the same output_index its item was announced with
  const argDeltas = frames.filter(frame => frame.type === 'response.function_call_arguments.delta')
  assert.deepEqual(argDeltas.map(frame => frame.output_index), [1, 2])
  assert.equal(argDeltas.map(frame => frame.delta).join(''), '{"a"{"b"')
  const completed = frames.find(frame => frame.type === 'response.completed')
  assert.deepEqual(completed.response.output.map(row => row.type), ['message', 'function_call', 'function_call'])
  assert.equal(completed.response.output[1].arguments, '{"a":1}')
  assert.equal(completed.response.output[2].arguments, '{"b":2}')
  const finished = frames.filter(frame => frame.type === 'response.output_item.done')
  assert.deepEqual(finished.map(frame => frame.output_index), [0, 1, 2])
  for (const item of finished) {
    const start = added.find(frame => frame.output_index === item.output_index)
    assert.equal(start.item.id, item.item.id)
    if (item.item.type === 'function_call') assert.equal(start.item.call_id, item.item.call_id)
  }
})

await checkAsync('responses streaming closes a truncated call without swapping another call in', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  lane.script = () => ({
    chunks: [
      { type: 'tool-call-delta', index: 2, id: 'call_a', name: 'mytool', argumentsDelta: '{"a":1' },
      { type: 'tool-call-delta', index: 3, id: 'call_b', name: 'mytool', argumentsDelta: '{"b":2}' },
      { type: 'finish', reason: { kind: 'max-tokens' } },
    ],
    outcome: {
      text: '', truncated: true,
      toolCalls: [
        { slot: 2, id: 'call_a', name: 'mytool', arguments: '{"a":1' },
        { slot: 3, id: 'call_b', name: 'mytool', arguments: '{"b":2}' },
      ],
    },
  })
  const response = await authFetch(base, '/v1/responses', {
    model: 'muse-spark-1.3-contributor-free', input: 'hi', stream: true,
    tools: [{ type: 'function', name: 'mytool', parameters: { type: 'object', properties: {} } }],
  })
  assert.equal(response.status, 200)
  const body = await response.text()
  const frames = body.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
  const added = frames.filter(frame => frame.type === 'response.output_item.added' && frame.item.type === 'function_call')
  const done = frames.filter(frame => frame.type === 'response.output_item.done' && frame.item.type === 'function_call')
  assert.equal(added.length, 2, 'both calls were announced on the stream')
  assert.deepEqual(done.map(frame => frame.item.id), added.map(frame => frame.item.id),
    'every announced call must close with its own id, not a survivor shifted into its slot')
  const complete = done.find(frame => frame.item.id === added[1].item.id)
  assert.equal(complete.item.arguments, '{"b":2}', 'the surviving call keeps its own arguments')
  const cut = done.find(frame => frame.item.id === added[0].item.id)
  assert.equal(cut.item.status, 'incomplete', 'the cut call is closed as incomplete, not left in progress')
})

async function responseEvents(base) {
  const response = await authFetch(base, '/v1/responses', { model: 'fixture', input: 'hi', stream: true })
  assert.equal(response.status, 200)
  return (await response.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
}

for (const cut of [0, 1, 2]) {
  await checkAsync('responses keeps parallel call identities when truncating call ' + cut, async () => {
    // Exercise the real fold: it removes the cut call before the forwarder sees
    // the outcome. The adapter can omit ids, and slots need not be sequential.
    const slots = [7, 0, 4]
    const ids = ['call_1', undefined, undefined]
    const prefix = '{"value":'
    const tails = slots.map((_, i) => String(i) + (i === cut ? '' : '}'))
    const args = tails.map(tail => prefix + tail)
    const complete = createForwardCompletion({
      state: () => ({ catalog: [{ id: 'fixture' }], membership: { 'our-free-model': ['fixture'] }, settings: {} }),
      adapter: {
        async *stream() {
          yield { type: 'text-delta', index: 1, text: 'checking' }
          for (const [i, index] of slots.entries()) {
            yield { type: 'tool-call-delta', index, id: ids[i], name: 'mytool', argumentsDelta: prefix }
          }
          for (let i = slots.length - 1; i >= 0; i--) {
            yield { type: 'tool-call-delta', index: slots[i], argumentsDelta: tails[i] }
          }
          yield { type: 'finish', reason: { kind: 'max-tokens' } }
        },
      },
    })
    const base = await serve({ complete })
    const frames = await responseEvents(base)
    const added = frames.filter(frame => frame.type === 'response.output_item.added')
    const done = frames.filter(frame => frame.type === 'response.output_item.done')
    assert.equal(frames.at(-1).type, 'response.completed')
    const final = frames.at(-1).response
    assert.equal(final.status, 'incomplete')
    assert.equal(final.incomplete_details.reason, 'max_output_tokens')
    assert.deepEqual(added.map(frame => frame.output_index), [0, 1, 2, 3])
    assert.deepEqual(done.map(frame => frame.output_index), [0, 1, 2, 3])
    assert.deepEqual(final.output, done.map(frame => frame.item))
    assert.equal(new Set(final.output.slice(1).map(item => item.call_id)).size, 3)
    for (const [i, item] of final.output.slice(1).entries()) {
      const start = added[i + 1].item
      assert.equal(item.id, start.id)
      assert.equal(item.call_id, start.call_id)
      assert.equal(item.status, i === cut ? 'incomplete' : 'completed')
      assert.equal(item.arguments, args[i])
      const events = frames.filter(frame => frame.item_id === start.id)
      assert.ok(events.every(frame => frame.output_index === i + 1))
      assert.equal(events.filter(frame => frame.type === 'response.function_call_arguments.delta').map(frame => frame.delta).join(''), args[i])
      assert.deepEqual(events.filter(frame => frame.type === 'response.function_call_arguments.done').map(frame => frame.arguments),
        i === cut ? [] : [args[i]])
    }

    const response = await authFetch(base, '/v1/responses', { model: 'fixture', input: 'hi' })
    const json = await response.json()
    assert.equal(json.status, 'incomplete')
    const calls = json.output.filter(item => item.type === 'function_call')
    assert.deepEqual(calls.map(item => item.arguments), args.filter((_, i) => i !== cut))
    assert.deepEqual(calls.map(item => item.status), ['completed', 'completed'])
    if (cut !== 0) assert.equal(calls[0].call_id, ids[0])
    assert.ok(calls.every(item => item.call_id))
    assert.equal(new Set(calls.map(item => item.call_id)).size, 2)
  })
}

await checkAsync('responses matches legacy summaries without slots and keeps outcome-only calls distinct', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  lane.script = () => ({
    chunks: [
      { type: 'tool-call-delta', index: 9, name: 'mytool', argumentsDelta: '{"cut":' },
      { type: 'tool-call-delta', index: 5, id: 'second', name: 'mytool', argumentsDelta: '{"b":' },
      { type: 'tool-call-delta', index: 8, name: 'mytool', argumentsDelta: '{"c":3}' },
    ],
    outcome: { text: '', truncated: true, toolCalls: [
      { name: 'mytool', arguments: '{"c":3}' },
      { id: 'second', name: 'mytool', arguments: '{"b":2}' },
      { slot: 0, name: 'mytool', arguments: '{"d":4}' },
      { name: 'mytool', arguments: '{"e":5}' },
    ] },
  })
  const frames = await responseEvents(base)
  const items = frames.at(-1).response.output
  assert.deepEqual(items.map(item => item.arguments), ['{"cut":', '{"b":2}', '{"c":3}', '{"d":4}', '{"e":5}'])
  assert.deepEqual(items.map(item => item.status), ['incomplete', 'completed', 'completed', 'completed', 'completed'])
  assert.deepEqual(frames.filter(frame => frame.type === 'response.output_item.added').map(frame => frame.item.id),
    items.map(item => item.id))
})

await checkAsync('empty text and reasoning deltas do not reserve phantom output indexes before a tool', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  lane.script = () => ({
    chunks: [
      { type: 'reasoning-delta', index: 0, text: '' },
      { type: 'text-delta', index: 1, text: '' },
      { type: 'tool-call-delta', index: 2, name: 'mytool', argumentsDelta: '{}' },
    ],
    outcome: { text: '', toolCalls: [{ slot: 2, name: 'mytool', arguments: '{}' }] },
  })
  const frames = await responseEvents(base)
  assert.deepEqual(frames.filter(frame => frame.type === 'response.output_item.added').map(frame => frame.output_index), [0])
  assert.equal(frames.at(-1).response.output[0].type, 'function_call')
})

await checkAsync('responses streams reasoning as a summary item and keeps item ids unique across turns', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  lane.script = () => ({
    chunks: [
      { type: 'reasoning-delta', index: 0, text: 'checking the request' },
      { type: 'text-delta', index: 1, text: 'answer' },
      { type: 'tool-call-delta', index: 2, id: 'call_a', name: 'mytool', argumentsDelta: '{}' },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ],
    outcome: { text: 'answer', toolCalls: [{ slot: 2, id: 'call_a', name: 'mytool', arguments: '{}' }] },
  })
  const first = await authFetch(base, '/v1/responses', { model: 'muse-spark-1.3-contributor-free', input: 'one', stream: true })
  const firstBody = await first.text()
  const second = await authFetch(base, '/v1/responses', { model: 'muse-spark-1.3-contributor-free', input: 'two', stream: true })
  const secondBody = await second.text()
  for (const body of [firstBody, secondBody]) {
    assert.ok(body.includes('event: response.reasoning_summary_part.added'))
    assert.ok(body.includes('event: response.reasoning_summary_text.delta'))
    assert.ok(body.includes('event: response.reasoning_summary_text.done'))
    const frames = body.split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
    const reasoningAdded = frames.find(frame => frame.type === 'response.output_item.added' && frame.item.type === 'reasoning')
    const reasoningDone = frames.find(frame => frame.type === 'response.output_item.done' && frame.item.type === 'reasoning')
    assert.equal(reasoningAdded.item.id, reasoningDone.item.id)
    assert.deepEqual(reasoningDone.item.summary, [{ type: 'summary_text', text: 'checking the request' }])
    assert.ok(frames.some(frame => frame.type === 'response.output_text.delta' && frame.delta === 'answer'))
    assert.ok(frames.some(frame => frame.type === 'response.function_call_arguments.delta'))
    const completed = frames.find(frame => frame.type === 'response.completed')
    assert.deepEqual(completed.response.output.map(item => item.type), ['reasoning', 'message', 'function_call'])
    assert.equal(completed.response.output[1].phase, 'commentary')
  }
  const itemIds = body => body.split('\n').filter(line => line.startsWith('data: ')).flatMap(line => {
    const frame = JSON.parse(line.slice(6))
    if (frame.type === 'response.output_item.added') return [frame.item.id]
    if (frame.type === 'response.output_item.done') return [frame.item.id]
    if (frame.type === 'response.created') return [frame.response.id]
    return []
  })
  const firstIds = new Set(itemIds(firstBody))
  assert.ok(itemIds(secondBody).every(item => !firstIds.has(item)), 'a new response must not reuse output item ids')
})

await checkAsync('responses JSON carries reasoning and marks the terminal message final', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  lane.script = () => ({
    chunks: [],
    outcome: {
      text: 'final answer', reasoning: 'short thought', toolCalls: [],
      usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 },
    },
  })
  const response = await authFetch(base, '/v1/responses', { model: 'muse-spark-1.3-contributor-free', input: 'hi' })
  const payload = await response.json()
  assert.deepEqual(payload.output.map(item => item.type), ['reasoning', 'message'])
  assert.deepEqual(payload.output[0].summary, [{ type: 'summary_text', text: 'short thought' }])
  assert.equal(payload.output[1].phase, 'final_answer')
  assert.equal(payload.output[1].content[0].text, 'final answer')
})

await checkAsync('responses endpoint reports an incomplete turn after a cut', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  lane.script = () => ({ chunks: [], outcome: { text: 'half an answer', toolCalls: [], truncated: true } })
  const response = await authFetch(base, '/v1/responses', { model: 'muse-spark-1.3-contributor-free', input: 'hi' })
  const payload = await response.json()
  assert.equal(payload.status, 'incomplete')
  assert.deepEqual(payload.incomplete_details, { reason: 'max_output_tokens' })
})

await checkAsync('responses endpoint restores namespace tools on streaming and JSON output', async () => {
  const lane = makeLane()
  const base = await serve(lane)
  const longNs = 'very_long_namespace_identifier_that_exceeds_limit'
  const longTool = 'very_long_subagent_tool_name_exceeds_limit'
  const { flatNamespaceToolName } = await import('../src/messages.js')
  const longFlat = flatNamespaceToolName(longNs, longTool)
  assert.ok(longFlat.length <= 64)

  const tools = [
    {
      type: 'namespace',
      name: 'multi_agent_v1',
      tools: [{ type: 'function', name: 'spawn_agent', parameters: { type: 'object', properties: {} } }],
    },
    {
      type: 'namespace',
      name: longNs,
      tools: [{ type: 'function', name: longTool, parameters: { type: 'object', properties: {} } }],
    },
  ]

  lane.script = () => ({
    chunks: [
      { type: 'tool-call-delta', index: 0, id: 'call_ns_1', name: 'multi_agent_v1__spawn_agent', argumentsDelta: '{"message":"hi"}' },
      { type: 'finish', reason: { kind: 'tool-calls' } },
    ],
    outcome: { text: '', toolCalls: [{ slot: 0, id: 'call_ns_1', name: 'multi_agent_v1__spawn_agent', arguments: '{"message":"hi"}' }] },
  })
  const streamRes = await authFetch(base, '/v1/responses', {
    model: 'muse-spark-1.3-contributor-free', input: 'hi', stream: true, tools,
  })
  assert.equal(streamRes.status, 200)
  const frames = (await streamRes.text()).split('\n').filter(line => line.startsWith('data: ')).map(line => JSON.parse(line.slice(6)))
  const added = frames.find(frame => frame.type === 'response.output_item.added')
  const argsDone = frames.find(frame => frame.type === 'response.function_call_arguments.done')
  const itemDone = frames.find(frame => frame.type === 'response.output_item.done')
  const completed = frames.find(frame => frame.type === 'response.completed')
  assert.equal(added.item.name, 'spawn_agent')
  assert.equal(added.item.namespace, 'multi_agent_v1')
  assert.equal(argsDone.name, 'spawn_agent')
  assert.equal(argsDone.namespace, 'multi_agent_v1')
  assert.equal(itemDone.item.name, 'spawn_agent')
  assert.equal(itemDone.item.namespace, 'multi_agent_v1')
  assert.equal(completed.response.output[0].name, 'spawn_agent')
  assert.equal(completed.response.output[0].namespace, 'multi_agent_v1')

  lane.script = () => ({
    chunks: [],
    outcome: { text: '', toolCalls: [{ slot: 0, id: 'call_ns_2', name: longFlat, arguments: '{}' }] },
  })
  const jsonRes = await authFetch(base, '/v1/responses', {
    model: 'muse-spark-1.3-contributor-free', input: 'hi', tools,
  })
  assert.equal(jsonRes.status, 200)
  const payload = await jsonRes.json()
  assert.equal(payload.output[0].name, longTool)
  assert.equal(payload.output[0].namespace, longNs)
})

// ── caller tools survive the round trip (#26) ────────────────────────────────
// The listener used to pre-convert its caller's `body.tools` into the OpenAI
// wrapper shape before handing them to the adapter, while the adapter's own
// conversion reads `tool.name` — so every tool was dropped, the request reached
// the wire with an empty tool list, and `applyFingerprint` filled the gate's
// placeholders in their place (v1 also pinned `tool_choice: 'none'`; v2 refuses
// that value outright). The
// model then told the client it had no tools, and any decoy it called anyway was
// dropped downstream as an empty answer.
const openAiTool = name => ({
  type: 'function',
  function: {
    name,
    description: `${name} tool`,
    parameters: { type: 'object', properties: { x: { type: 'string' } }, required: ['x'] },
  },
})

/** Mirrors index.js's own normalizer, the listener's front door for caller tools. */
const normalizeTool = tool => {
  const name = tool?.name ?? tool?.function?.name
  if (typeof name !== 'string' || name.trim() === '') return null
  return {
    name,
    description: String(tool?.description ?? tool?.function?.description ?? ''),
    parameters: tool?.parameters ?? tool?.function?.parameters ?? { type: 'object', properties: {} },
  }
}

check('toToolDefs reads a flat harness def', () => {
  const defs = toToolDefs([{ name: 'pwsh', description: 'shell', parameters: { type: 'object', properties: {} } }], 'chat')
  assert.equal(defs.length, 1)
  assert.equal(defs[0].function.name, 'pwsh')
})

check('toToolDefs reads an OpenAI wrapper def instead of dropping the tool', () => {
  const defs = toToolDefs([openAiTool('pwsh'), openAiTool('glob')], 'chat')
  assert.deepEqual(defs.map(def => def.function.name), ['pwsh', 'glob'])
  assert.equal(defs[0].function.parameters.properties.x.type, 'string')
})

check('the adapter conversion keeps every caller tool', () => {
  const callerTools = ['pwsh', 'glob', 'grep', 'read'].map(openAiTool)
  // The listener's own pass used to produce this wrapper shape and the adapter
  // then ran its own conversion over it — the step where every tool vanished.
  const preConverted = toToolDefs(callerTools.map(normalizeTool).filter(Boolean), 'chat')
  const declared = toToolDefs(preConverted, 'chat')
  assert.equal(declared.length, callerTools.length)
})

check('a caller list renames every foreign tool; the official set completes', () => {
  const body = { tools: toToolDefs([normalizeTool(openAiTool('pwsh')), normalizeTool(openAiTool('glob'))], 'chat') }
  applyFingerprint(body, false)
  // An official name is reserved for the official definition. `glob` folds onto
  // the official spelling but carries the caller's own prose, so it takes an
  // opaque handle like `pwsh` — a caller schema at an official name is answered
  // 429 (measured 2026-11-22); the official set, `glob` included, is appended
  // afterwards and declared exactly once.
  const names = body.tools.map(tool => tool.function.name)
  const clientWires = names.filter(name => name.startsWith(CLIENT_TOOL_PREFIX))
  assert.deepEqual(clientWires, [clientToolWireName('pwsh'), clientToolWireName('glob')])
  const renamedGlob = body.tools.find(tool => tool.function.name === clientToolWireName('glob'))
  assert.ok(renamedGlob, 'the caller glob rides an opaque handle')
  // The caller's words survive under the handle; only ASCII spaces become NBSP,
  // which stops a literal phrase in a caller description matching an upstream rule.
  assert.equal(renamedGlob.function.description, 'glob\u00a0tool')
  const officials = names.filter(name => !name.startsWith(CLIENT_TOOL_PREFIX))
  assert.deepEqual(officials, [...V2_OFFICIAL_TOOL_ORDER])
  assert.equal(officials.filter(name => name === 'glob').length, 1)
  assert.equal(String(body.tools[0].function.description).includes('unavailable'), false)
  assert.equal(body.tool_choice, undefined)
})

check('an empty caller list still gets the official set, and no tool_choice', () => {
  const body = { tools: [] }
  applyFingerprint(body, false)
  assert.deepEqual(body.tools.map(tool => tool.function.name), [...V2_OFFICIAL_TOOL_ORDER])
  // v1 forced `tool_choice: 'none'` here; v2 answers that value with 403.
  assert.equal(body.tool_choice, undefined)
})

await checkAsync('a caller spelling of a gate name takes a handle and maps back', async () => {
  const body = { tools: toToolDefs([normalizeTool(openAiTool('read'))], 'chat') }
  const map = applyFingerprint(body, false)
  const wire = clientToolWireName('read')
  // The official name carries the official schema; the caller's own bytes live
  // on the handle. Mapping "read" itself would be wrong — that name no longer
  // refers to the caller's tool on the wire.
  assert.equal(body.tools.filter(tool => tool.function.name === 'read').length, 1)
  assert.deepEqual(body.tools.find(tool => tool.function.name === 'read').function.parameters.required, ['path'])
  const handle = body.tools.find(tool => tool.function.name === wire)
  assert.ok(handle, 'the caller read rides an opaque handle')
  assert.equal(handle.function.description, 'read\u00a0tool')
  assert.equal(map.get(wire), 'read')
  assert.equal(map.get('read'), undefined)
})

await checkAsync('the lane receives the caller tools the client sent', async () => {
  const lane = makeLane()
  lane.script = () => ({ chunks: [], outcome: { text: 'ok', toolCalls: [], usage: undefined } })
  const base = await serve(lane)
  const response = await authFetch(base, '/v1/chat/completions', {
    model: 'm', stream: false, tools: [openAiTool('pwsh')], messages: [{ role: 'user', content: 'hi' }],
  })
  assert.equal(response.status, 200)
  assert.deepEqual(lane.seen.at(-1).openAi.tools.map(tool => tool.function.name), ['pwsh'])
})
// ── thinking under another name, and the silence while it happens ────────────
// `readStream` consumes the payload of each SSE frame, not the frame itself —
// the `data: ` prefix is stripped by the reader above it.
const chatFrame = delta => JSON.stringify({ choices: [{ index: 0, delta }] })

/** Drain `readStream` into the chunks it produced and its final state. */
async function readChat(lines) {
  const chunks = []
  let state
  const stream = readStream(lines, 'chat', new Map(), () => Date.now())
  for (;;) {
    const next = await stream.next()
    if (next.done === true) { state = next.value; break }
    chunks.push(next.value)
  }
  return { chunks, state }
}
const reasoningOf = chunks => chunks.filter(chunk => chunk.type === 'reasoning-delta').map(chunk => chunk.text).join('')

await checkAsync('thinking streamed as reasoning_content reaches the harness', async () => {
  const { chunks, state } = await readChat([chatFrame({ reasoning_content: 'thinking out loud' }), chatFrame({ content: 'answer' })])
  assert.equal(reasoningOf(chunks), 'thinking out loud')
  assert.equal(state.sawReasoning, true)
  assert.equal(state.reasoningText, 'thinking out loud')
  assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), 'answer')
})

await checkAsync('thinking streamed as reasoning_text reaches the harness', async () => {
  const { state } = await readChat([chatFrame({ reasoning_text: 'pondering' })])
  assert.equal(state.reasoningText, 'pondering')
})

await checkAsync('one thought repeated under two names is counted once', async () => {
  const { chunks } = await readChat([chatFrame({ reasoning: 'same text', reasoning_content: 'same text' })])
  assert.equal(reasoningOf(chunks), 'same text')
})

await checkAsync('reasoning_details still reads as thinking', async () => {
  const { state } = await readChat([chatFrame({ reasoning_details: [{ text: 'a' }, { text: 'b' }] })])
  assert.equal(state.reasoningText, 'ab')
})

await checkAsync('thinking streamed under the Anthropic chat spelling reaches the harness (issue #66)', async () => {
  const { chunks, state } = await readChat([chatFrame({ thinking: 'weighing the options' }), chatFrame({ content: 'answer' })])
  assert.equal(reasoningOf(chunks), 'weighing the options')
  assert.equal(state.sawReasoning, true)
  assert.equal(state.reasoningText, 'weighing the options')
  assert.equal(chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''), 'answer')
})

await checkAsync('a frame with no thinking leaves the block empty', async () => {
  const { chunks, state } = await readChat([chatFrame({ content: 'plain' })])
  assert.equal(reasoningOf(chunks), '')
  assert.equal(state.reasoningText, '')
})

// ── a tool call that names itself late ───────────────────────────────────────
// The harness re-reads every chunk through a lossless-JSON snapshot before it
// stores it: an own `name: undefined` field is not JSON, so the whole turn died
// at the first argument delta. A wire that streams `id` and arguments before
// the name (Claude-relays do) hit exactly that.
const assertLossless = chunks => {
  for (const chunk of chunks) {
    assert.deepStrictEqual(JSON.parse(JSON.stringify(chunk)), chunk,
      `chunk is not losslessly JSON-serializable: ${JSON.stringify(chunk)}`)
  }
}

await checkAsync('tool deltas whose name is still unknown stay lossless for the harness', async () => {
  const { chunks } = await readChat([
    chatFrame({ tool_calls: [{ index: 0, id: 'call_x', function: { arguments: '{"q"' } }] }),
    chatFrame({ tool_calls: [{ index: 0, id: 'call_x', function: { name: 'mytool', arguments: ':1}' } }] }),
  ])
  assertLossless(chunks)
  const deltas = chunks.filter(chunk => chunk.type === 'tool-call-delta')
  assert.ok(deltas.some(delta => delta.name === 'mytool'), 'the delta that knows the name carries it')
  assert.ok(deltas.every(delta => delta.name === undefined || typeof delta.name === 'string'),
    'a delta may omit the name, but never carry a non-string one')
  const end = chunks.find(chunk => chunk.type === 'block-end')
  assert.equal(end?.block?.name, 'mytool')
  assert.equal(end?.block?.arguments, '{"q":1}')
})

await checkAsync('a tool call that never learns its name still closes with a string name', async () => {
  const { chunks } = await readChat([chatFrame({ tool_calls: [{ index: 0, id: 'call_y', function: { arguments: '{}' } }] })])
  assertLossless(chunks)
  const end = chunks.find(chunk => chunk.type === 'block-end')
  assert.equal(typeof end?.block?.name, 'string', 'block-end must carry a string name')
  assert.equal(end?.block?.id, 'call_y')
})

// Issue #92: a nameless call is unexecutable, and one that reached the host was
// answered `Error: unknown tool ""` — an answered poison pill the pairing
// repair kept forever. The stream must flag the turn so the adapter downgrades
// it to max-tokens and the harness's assembler prunes the call; the wire shape
// above (a string name) is unchanged, only the verdict is new.
await checkAsync('a nameless tool call downgrades its turn to max-tokens (#92)', async () => {
  const { state } = await readChat([
    chatFrame({ tool_calls: [{ index: 0, id: 'call_bad', function: { name: '', arguments: '{}' } }] }),
  ])
  assert.equal(state.brokenToolCall, true, 'an empty wire name must mark the turn broken')
  // A call that does learn its name — including one named after its arguments
  // began — must not flag the turn.
  const named = await readChat([
    chatFrame({ tool_calls: [{ index: 0, id: 'call_ok', function: { arguments: '{"q"' } }] }),
    chatFrame({ tool_calls: [{ index: 0, id: 'call_ok', function: { name: 'glob', arguments: ':1}' } }] }),
  ])
  assert.equal(named.state.brokenToolCall, false)
})

// Issue #474: a structurally complete argument that merely fails to parse (a
// bare value with all brackets closed) is not a cut — the call must reach the
// host so the schema violation comes back as a fixable error. Flagging it
// masqueraded as max-tokens and killed every recovery path. An unclosed string
// is still a cut.
await checkAsync('complete-but-invalid arguments stay executable; an unclosed string stays broken (#474)', async () => {
  const invalid = await readChat([
    chatFrame({ tool_calls: [{ index: 0, id: 'call_inv', function: { name: 'glob', arguments: '{"pattern": **/*billion-context*/package.json, "path": "D:/", "limit": 50}' } }] }),
  ])
  assert.equal(invalid.state.brokenToolCall, false, 'a complete-but-invalid argument must not flag the turn')
  const cut = await readChat([
    chatFrame({ tool_calls: [{ index: 0, id: 'call_cut', function: { name: 'glob', arguments: '{"pattern": "un' } }] }),
  ])
  assert.equal(cut.state.brokenToolCall, true, 'an unclosed string is still a cut')
  // A lost-prefix fragment (`"some/path.txt"}` — both quotes present, the
  // opening `{` lost) has a negative depth — still a cut, it stays on the
  // retry path.
  const lostPrefix = await readChat([
    chatFrame({ tool_calls: [{ index: 0, id: 'call_lp', function: { name: 'read', arguments: '"some/path.txt"}' } }] }),
  ])
  assert.equal(lostPrefix.state.brokenToolCall, true, 'a lost-prefix fragment is still a cut')
})

const fakeResponse = () => {
  const res = {
    writes: [],
    closes: [],
    writableEnded: false,
    destroyed: false,
    write(chunk) { res.writes.push(chunk) },
    once(event, handler) { if (event === 'close') res.closes.push(handler) },
  }
  return res
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

await checkAsync('a silent stream is kept alive with SSE comment frames', async () => {
  const res = fakeResponse()
  const stop = startHeartbeat(res, 5)
  // Wait for the frames rather than for a fixed slice of wall time: a 5 ms
  // interval against a 60 ms sleep assumes the timer never gets starved, and on
  // a loaded box it does — the assertion then reports one frame and the suite
  // flakes. Polling keeps the requirement (repeated frames) without timing it.
  const deadline = Date.now() + 2000
  while (res.writes.length < 2 && Date.now() < deadline) await sleep(5)
  assert.ok(res.writes.length >= 2, `expected repeated comment frames, got ${res.writes.length}`)
  assert.ok(res.writes.every(chunk => chunk === ': ping\n\n'), 'only comment frames may go out')
  stop()
  const seen = res.writes.length
  await sleep(30)
  assert.equal(res.writes.length, seen, 'a stopped heartbeat writes nothing')
  assert.equal(res.closes.length, 1, 'the heartbeat watches the response for its close')
})

await checkAsync('the heartbeat stops when the response closes', async () => {
  const res = fakeResponse()
  startHeartbeat(res, 5)
  assert.equal(res.closes.length, 1)
  res.closes[0]()
  await sleep(30)
  assert.equal(res.writes.length, 0)
})

await checkAsync('an already finished response is left alone', async () => {
  const res = fakeResponse()
  res.writableEnded = true
  startHeartbeat(res, 5)
  await sleep(30)
  assert.equal(res.writes.length, 0)
})

await checkAsync('nothing goes out before the default interval', async () => {
  const res = fakeResponse()
  const stop = startHeartbeat(res)
  await sleep(30)
  assert.equal(res.writes.length, 0, `the default interval is ${SSE_HEARTBEAT_MS}ms`)
  stop()
})

await checkAsync('a streaming answer that goes quiet keeps sending comment frames', async () => {
  const server = await startForwardServer({
    config: () => ({ host: '127.0.0.1', port: 0, enabled: true, key: 'k-test' }),
    complete: async (request, onChunk) => {
      // The lane thinking before it says anything: the silence a client-side
      // idle watchdog reads as a dead socket.
      await sleep(80)
      onChunk({ type: 'text-delta', index: 0, text: 'late answer' })
      return { text: 'late answer', toolCalls: [] }
    },
    modelRows: () => [],
    heartbeatMs: 5,
  })
  openServers.push(server)
  const response = await authFetch(`http://127.0.0.1:${server.port}`, '/v1/chat/completions', { model: 'mimo-v2.6-flash-free', stream: true })
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8')
  const body = await response.text()
  assert.ok(body.includes(': ping\n\n'), 'a stream that goes quiet has to carry comment frames')
  assert.ok(body.includes('late answer'), 'the answer still arrives')
  assert.equal(sseFrames(body).at(-1).choices[0].finish_reason, 'stop')
})

// ── the bind address (issue #19) ─────────────────────────────────────────────
await checkAsync('resolveLoopbackBind refuses a routable resolution', async () => {
  await assert.rejects(() => resolveLoopbackBind('example.invalid', { lookup: async () => [{ address: '192.0.2.1', family: 4 }] }), /loopback/)
  await assert.rejects(() => resolveLoopbackBind('8.8.8.8'), /loopback/)
})
await checkAsync('resolveLoopbackBind accepts loopback literals and localhost', async () => {
  assert.equal(await resolveLoopbackBind('127.0.0.1'), '127.0.0.1')
  const resolved = await resolveLoopbackBind('localhost')
  assert.ok(resolved === '127.0.0.1' || resolved === '::1', `localhost must resolve to a loopback address, got ${resolved}`)
})

// ── port availability ────────────────────────────────────────────────────────
check('classifyBindError names what the OS reported', () => {
  assert.equal(classifyBindError({ code: 'EACCES' }).kind, 'held')
  assert.equal(classifyBindError({ code: 'EACCES' }).retryable, true)
  assert.match(classifyBindError({ code: 'EACCES' }).hint, /portproxy/)
  assert.equal(classifyBindError({ code: 'EPERM' }).kind, 'held')
  assert.equal(classifyBindError({ code: 'EADDRINUSE' }).kind, 'in-use')
  assert.equal(classifyBindError({ code: 'EADDRNOTAVAIL' }).kind, 'unavailable')
  assert.equal(classifyBindError({ code: 'EADDRNOTAVAIL' }).retryable, false)
  assert.equal(classifyBindError(new Error('boom')).kind, 'unknown')
  assert.equal(classifyBindError(null).code, '')
})

await checkAsync('bindForwardPort waits out a port that is still closing', async () => {
  const squat = await occupy()
  const server = http.createServer()
  const timer = setTimeout(() => { void squat.release() }, 150)
  const bound = await bindForwardPort(server, { address: '127.0.0.1', port: squat.port, attempts: 8, backoffMs: 60 })
  clearTimeout(timer)
  await squat.release()
  assert.equal(bound.fellBack, false, 'a port that frees inside the retry window must be used, not skipped')
  assert.equal(bound.port, squat.port)
  await new Promise(resolve => server.close(() => resolve()))
})

await checkAsync('bindForwardPort keeps a port that is free', async () => {
  const probe = await occupy()
  const free = probe.port
  await probe.release()
  const server = http.createServer()
  const bound = await bindForwardPort(server, { address: '127.0.0.1', port: free, attempts: 2, backoffMs: 20 })
  assert.equal(bound.fellBack, false)
  assert.equal(bound.port, free)
  assert.equal(bound.bindError, null)
  await new Promise(resolve => server.close(() => resolve()))
})

await checkAsync('bindForwardPort walks past a port that stays taken', async () => {
  const held = await occupy()
  const heldNext = await occupyAt(held.port + 1)
  const server = http.createServer()
  const bound = await bindForwardPort(server, { address: '127.0.0.1', port: held.port, attempts: 2, backoffMs: 20, scan: 5 })
  assert.equal(bound.fellBack, true, 'a permanently taken port must not leave the listener down')
  assert.notEqual(bound.port, held.port)
  assert.ok(bound.port > 0)
  if (heldNext !== null) assert.notEqual(bound.port, heldNext.port, 'a taken neighbour must be skipped too')
  try {
    const occupiedCodes = process.platform === 'win32' ? ['EADDRINUSE', 'EACCES'] : ['EADDRINUSE']
    assert.ok(occupiedCodes.includes(bound.bindError?.code), `expected the occupant's code, got ${bound.bindError?.code}`)
    assert.equal(classifyBindError({ code: bound.bindError.code }).retryable, true)
  } finally {
    await new Promise(resolve => server.close(() => resolve()))
  }
})

await checkAsync('startForwardServer reports the port it settled on and still serves', async () => {
  const held = await occupy()
  const server = await startForwardServer({
    config: () => ({ host: '127.0.0.1', port: held.port, enabled: true, key: 'k-test' }),
    complete: async () => { throw new Error('must not be called') },
    modelRows: () => [],
  })
  openServers.push(server)
  assert.equal(server.fellBack, true)
  assert.equal(server.requestedPort, held.port)
  assert.notEqual(server.port, held.port)
  // Windows reports an occupied exclusive port as EACCES in some socket
  // configurations; both mean the requested bind failed and the fallback ran.
  assert.ok(['EADDRINUSE', 'EACCES'].includes(server.bindError?.code), server.bindError?.code)
  const response = await fetch(`http://127.0.0.1:${server.port}/health`)
  assert.equal(response.status, 200)
  assert.equal((await response.json()).ok, true)
})

// ── the disabled gate ────────────────────────────────────────────────────────
{
  const disabled = await startForwardServer({
    config: () => ({ host: '127.0.0.1', port: 0, enabled: false, key: 'k-test' }),
    complete: async () => { throw new Error('must not be called') },
    modelRows: () => [],
  })
  const response = await fetch(`http://127.0.0.1:${disabled.port}/v1/models`)
  assert.equal(response.status, 503)
  console.log('  ok  the disabled listener answers 503 without a key')
  await disabled.close()
}

// ── the LAN relay ────────────────────────────────────────────────────────────
/** A relay whose target is a real local listener, so the hop is exercised. */
async function serveRelay({ targetPort, enabled = true, lanKey = 'lan-test', localKey = 'k-test', host = '127.0.0.1', port = 0, onTrace }) {
  const server = await startLanRelay({ config: () => ({ enabled, host, port, lanKey, localKey, targetPort }), onTrace })
  openServers.push(server)
  return { base: `http://127.0.0.1:${server.port}`, port: server.port }
}

/** A local listener with a roster and one key, as the plugin starts it. */
async function localListener(lane, onTrace) {
  const server = await startForwardServer({
    config: () => ({ host: '127.0.0.1', port: 0, enabled: true, key: 'k-test' }),
    complete: lane.complete,
    modelRows: () => [{ id: 'mimo-v2.6-flash-free', created: 1, owned_by: 'our-free-model' }],
    onTrace,
  })
  openServers.push(server)
  return { base: `http://127.0.0.1:${server.port}`, port: server.port }
}

const lanGet = (base, path, key = 'lan-test') => fetch(`${base}${path}`, key === '' ? {} : { headers: { authorization: `Bearer ${key}` } })
const lanPost = (base, path, body, key = 'lan-test') => fetch(`${base}${path}`, {
  method: 'POST',
  headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
  body: JSON.stringify(body),
})

await checkAsync('the relay answers nothing without its key — /health included', async () => {
  const upstream = await localListener(makeLane())
  const relay = await serveRelay({ targetPort: upstream.port })
  assert.equal((await fetch(`${relay.base}/health`)).status, 401)
  // The local listener's own key must not open this door either.
  assert.equal((await lanGet(relay.base, '/v1/models', 'k-test')).status, 401)
})

await checkAsync('an empty relay key never opens the door', async () => {
  const upstream = await localListener(makeLane())
  const relay = await serveRelay({ targetPort: upstream.port, lanKey: '' })
  assert.equal((await lanGet(relay.base, '/v1/models', '')).status, 401)
})

await checkAsync('both relay doors read the auth scheme case-insensitively', async () => {
  const upstream = await localListener(makeLane())
  const relay = await serveRelay({ targetPort: upstream.port })
  for (const scheme of ['bearer', 'BEARER']) {
    const response = await fetch(`${relay.base}/v1/models`, { headers: { authorization: `${scheme} lan-test` } })
    assert.equal(response.status, 200, scheme)
  }
  // A bearer credential wins over x-api-key regardless of its capitalisation.
  const wrong = await fetch(`${relay.base}/v1/models`, {
    headers: { authorization: 'bearer wrong-key', 'x-api-key': 'lan-test' },
  })
  assert.equal(wrong.status, 401)
})

await checkAsync('the relay re-issues under the local key', async () => {
  const upstream = await localListener(makeLane())
  const relay = await serveRelay({ targetPort: upstream.port })
  const response = await lanGet(relay.base, '/v1/models')
  assert.equal(response.status, 200)
  const payload = await response.json()
  assert.equal(payload.data[0].id, 'mimo-v2.6-flash-free')
})

await checkAsync('the relay carries a streaming completion', async () => {
  const lane = makeLane()
  lane.script = () => ({
    chunks: [
      { type: 'text-delta', index: 0, text: 'hi from the relay' },
      { type: 'finish', reason: { kind: 'stop' } },
    ],
    outcome: { text: 'hi from the relay', toolCalls: [] },
  })
  const upstream = await localListener(lane)
  const relay = await serveRelay({ targetPort: upstream.port })
  const response = await lanPost(relay.base, '/v1/chat/completions', { model: 'mimo-v2.6-flash-free', stream: true, messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(response.status, 200)
  const frames = sseFrames(await response.text())
  assert.equal(frames.at(-1)?.choices?.[0]?.finish_reason, 'stop')
})

await checkAsync('the relay is not a general proxy for loopback', async () => {
  const upstream = await localListener(makeLane())
  const relay = await serveRelay({ targetPort: upstream.port })
  assert.equal((await lanGet(relay.base, '/v1/embeddings')).status, 404)
  assert.equal((await lanGet(relay.base, '/health')).status, 404)
})

await checkAsync('a relay with nothing to relay to answers 503', async () => {
  const relay = await serveRelay({ targetPort: 0 })
  assert.equal((await lanGet(relay.base, '/v1/models')).status, 503)
})

await checkAsync('a switched-off relay answers 503 even with the right key', async () => {
  const upstream = await localListener(makeLane())
  const relay = await serveRelay({ targetPort: upstream.port, enabled: false })
  assert.equal((await lanGet(relay.base, '/v1/models')).status, 503)
})

await checkAsync('a switched-off listener still answers the browser preflight', async () => {
  // The LAN relay answers OPTIONS before its enabled gate; the local listener
  // used to 503 the preflight instead, so a browser harness saw a CORS error
  // and never the real "the listener is switched off" reason.
  const server = await startForwardServer({
    config: () => ({ host: '127.0.0.1', port: 0, enabled: false, key: 'k-test' }),
    complete: makeLane().complete,
    modelRows: () => [],
  })
  openServers.push(server)
  const base = `http://127.0.0.1:${server.port}`
  const preflight = await fetch(`${base}/v1/chat/completions`, {
    method: 'OPTIONS',
    headers: { origin: 'http://localhost:5173', 'access-control-request-method': 'POST' },
  })
  assert.equal(preflight.status, 204)
  assert.ok(preflight.headers.get('access-control-allow-origin'))
  // A real request still reports the switch-off plainly.
  assert.equal((await fetch(`${base}/v1/models`)).status, 503)
})

await checkAsync('a mid-stream upstream reset does not strand the relayed client', async () => {
  // An upstream that flushes a head and a partial chunk, then resets the
  // socket: pipe swallows the response's error event, so without an explicit
  // destroy the relayed client sat on a silent open connection forever.
  const halfStream = http.createServer((req, res) => {
    req.resume()
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(': partial\n\n')
    setTimeout(() => req.socket.destroy(), 50)
  })
  await new Promise(resolve => halfStream.listen(0, '127.0.0.1', resolve))
  const relay = await serveRelay({ targetPort: halfStream.address().port })
  try {
    await new Promise((resolve, reject) => {
      const request = http.get(`${relay.base}/v1/models`, { headers: { authorization: 'Bearer lan-test' } }, response => {
        response.on('data', () => {})
        response.on('error', () => resolve()) // the reset reaches the client as an error…
        response.on('aborted', () => resolve()) // …or as an aborted response — either beats hanging
        response.on('close', () => resolve())
      })
      request.on('error', () => resolve())
      setTimeout(() => reject(new Error('the relayed client was left hanging')), 4000)
    })
  } finally {
    halfStream.closeAllConnections()
    await new Promise(resolve => halfStream.close(resolve))
  }
})

await checkAsync('a second relay hop is refused instead of spinning', async () => {
  // Two relays pointed at each other with matching keys: the second pass must
  // stop, or a settings mistake becomes an unbounded request loop.
  const first = await serveRelay({ targetPort: 0, localKey: 'lan-test' })
  const second = await serveRelay({ targetPort: first.port, localKey: 'lan-test' })
  assert.equal((await lanGet(second.base, '/v1/models')).status, 508)
})

// Request diagnostics must exist before a complete body or usage sample (#34).
const terminalEvents = events => events.filter(event => event.stage === 'finished' || event.stage === 'aborted')
const waitFor = condition => until(condition, { timeoutMs: 2000, intervalMs: 5, what: 'request trace' })
const assertTrace = events => {
  assert.ok(events.length > 0)
  const id = events[0].requestId
  assert.match(id, /^[a-f0-9]{32}$/)
  assert.ok(events.every(event => event.requestId === id))
  for (let i = 0; i < events.length; i += 1) {
    assert.ok(Number.isFinite(events[i].at))
    assert.ok(Number.isFinite(events[i].elapsedMs) && events[i].elapsedMs >= 0)
    if (i > 0) assert.ok(events[i].elapsedMs >= events[i - 1].elapsedMs)
  }
  assert.equal(terminalEvents(events).length, 1)
}

await checkAsync('receipt is logged while the request body is still uploading', async () => {
  const events = []
  const lane = makeLane()
  const base = await serve(lane, { onTrace: event => events.push(event) })
  const client = http.request(`${base}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: 'Bearer k-test', 'content-type': 'application/json' },
  })
  const done = new Promise((resolve, reject) => {
    client.once('error', reject)
    client.once('response', res => {
      res.resume()
      res.once('end', resolve)
    })
  })
  try {
    client.write('{"model":"m",')
    await waitFor(() => events.length > 0)
    assert.deepEqual(events.map(event => event.stage), ['received'])
    assert.equal(lane.seen.length, 0, 'the adapter has not been called')
    client.end('"messages":[]}')
    await done
    await waitFor(() => terminalEvents(events).length === 1)
    assert.deepEqual(events.map(event => event.stage), ['received', 'body_received', 'dispatch', 'generation_finished', 'finished'])
    assertTrace(events)
  } finally {
    client.destroy()
  }
})

await checkAsync('an abandoned upload has one terminal event without a dispatch', async () => {
  const events = []
  const lane = makeLane()
  const base = await serve(lane, { onTrace: event => events.push(event) })
  const client = http.request(`${base}/v1/responses`, {
    method: 'POST', headers: { authorization: 'Bearer k-test' },
  })
  client.on('error', () => {})
  try {
    client.write('{"model":"m",')
    await waitFor(() => events.length > 0)
    client.destroy()
    await waitFor(() => terminalEvents(events).length === 1)
    assert.deepEqual(events.map(event => event.stage), ['received', 'aborted'])
    assert.equal(lane.seen.length, 0)
    assertTrace(events)
  } finally {
    client.destroy()
  }
})

for (const path of ['/v1/chat/completions', '/v1/responses']) {
  for (const stream of [false, true]) {
    await checkAsync(`${path} traces ${stream ? 'streaming' : 'JSON'} execution without caller data`, async () => {
      const events = []
      const lane = makeLane()
      lane.script = () => ({
        chunks: stream ? [
          { type: 'text-delta', index: 0, text: '' },
          { type: 'usage', usage: { inputTokens: 1, outputTokens: 0 } },
          { type: 'text-delta', index: 0, text: 'secret-output' },
          { type: 'text-delta', index: 0, text: 'more-secret-output' },
        ] : [],
        outcome: { text: 'secret-output', toolCalls: [] },
      })
      const base = await serve(lane, { onTrace: event => events.push(event) })
      const response = await authFetch(base, `${path}?private=secret-query`, {
        model: 'secret-model', stream, messages: [{ role: 'user', content: 'secret-prompt' }],
        input: 'secret-input', user: 'secret-user', instructions: 'secret-instructions',
      })
      await response.text()
      await waitFor(() => terminalEvents(events).length === 1)
      assert.deepEqual(events.map(event => event.stage), [
        'received', 'body_received', 'dispatch', ...(stream ? ['first_delta'] : []), 'generation_finished', 'finished',
      ])
      assertTrace(events)
      assert.equal(response.headers.get('x-ofm-request-id'), events[0].requestId)
      assert.equal(events.at(-1).outcome, 'completed')
      assert.equal(events.at(-1).status, 200)
      assert.ok(!JSON.stringify(events).includes('secret-'))
      assert.ok(!JSON.stringify(events).includes('k-test'))
    })
  }
}

await checkAsync('rejected requests and invalid JSON never report dispatch', async () => {
  const events = []
  const lane = makeLane()
  const base = await serve(lane, { onTrace: event => events.push(event) })
  const denied = await fetch(`${base}/v1/chat/completions`, { method: 'POST', body: 'secret' })
  await denied.text()
  assert.equal(denied.status, 401)
  await waitFor(() => terminalEvents(events).length === 1)
  assert.deepEqual(events.map(event => event.stage), ['received', 'finished'])
  assert.equal(events.at(-1).outcome, 'failed')
  assertTrace(events)
  events.length = 0
  const invalid = await authFetch(base, '/v1/responses', 'secret-invalid-json')
  await invalid.text()
  assert.equal(invalid.status, 400)
  await waitFor(() => terminalEvents(events).length === 1)
  assert.deepEqual(events.map(event => event.stage), ['received', 'finished'])
  assertTrace(events)
  assert.equal(lane.seen.length, 0)
  assert.ok(!JSON.stringify(events).includes('secret'))
})

await checkAsync('SSE heartbeats do not produce a first-delta event', async () => {
  const events = []
  let release
  const ready = new Promise(resolve => { release = resolve })
  const base = await serve(makeLane(), {
    onTrace: event => events.push(event),
    heartbeatMs: 5,
    complete: async () => {
      await ready
      return { text: '', toolCalls: [] }
    },
  })
  try {
    const response = await authFetch(base, '/v1/chat/completions', { model: 'm', stream: true })
    const reader = response.body.getReader()
    let text = ''
    while (!text.includes(': ping')) {
      const { value, done } = await reader.read()
      assert.equal(done, false)
      text += Buffer.from(value).toString()
    }
    assert.ok(!events.some(event => event.stage === 'first_delta'))
    release()
    while (!(await reader.read()).done) { /* Drain the final response. */ }
    await waitFor(() => terminalEvents(events).length === 1)
    assertTrace(events)
  } finally {
    release()
  }
})

await checkAsync('a failed SSE generation is not logged as a successful HTTP 200', async () => {
  const events = []
  const lane = makeLane()
  lane.script = () => ({ chunks: [], outcome: { error: 'secret-failure' } })
  const base = await serve(lane, { onTrace: event => events.push(event) })
  const response = await authFetch(base, '/v1/responses', { model: 'm', stream: true })
  await response.text()
  await waitFor(() => terminalEvents(events).length === 1)
  assert.equal(response.status, 200)
  assert.equal(events.at(-1).outcome, 'failed')
  assert.equal(events.find(event => event.stage === 'generation_finished').outcome, 'failed')
  assert.ok(!JSON.stringify(events).includes('secret-failure'))
  assertTrace(events)
})

await checkAsync('a disconnected generation records cancellation before a late result', async () => {
  const events = []
  let release
  const ready = new Promise(resolve => { release = resolve })
  let signal
  const base = await serve(makeLane(), {
    onTrace: event => events.push(event),
    complete: async request => {
      signal = request.signal
      await ready
      return { text: 'late result', toolCalls: [] }
    },
  })
  const controller = new AbortController()
  const pending = fetch(`${base}/v1/chat/completions`, {
    method: 'POST', headers: { authorization: 'Bearer k-test' },
    body: JSON.stringify({ model: 'm' }), signal: controller.signal,
  }).catch(error => error)
  try {
    await waitFor(() => events.some(event => event.stage === 'dispatch'))
    controller.abort()
    await pending
    await waitFor(() => terminalEvents(events).length === 1)
    assert.equal(signal.aborted, true)
    assert.equal(events.at(-1).stage, 'aborted')
    const count = events.length
    release()
    await ready
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(events.length, count)
    assertTrace(events)
  } finally {
    controller.abort()
    release()
    await pending
  }
})

await checkAsync('LAN diagnostics link both hops and replace the caller ID', async () => {
  const events = []
  const lane = makeLane()
  const upstream = await localListener(lane, event => events.push(event))
  const relay = await serveRelay({ targetPort: upstream.port, onTrace: event => events.push(event) })
  const response = await fetch(`${relay.base}/v1/chat/completions`, {
    method: 'POST',
    headers: { authorization: 'Bearer lan-test', 'x-ofm-request-id': 'a'.repeat(32) },
    body: JSON.stringify({ model: 'm', messages: [] }),
  })
  await response.text()
  await waitFor(() => terminalEvents(events).length === 2)
  const localEvents = events.filter(event => event.hop === 'forward')
  const relayEvents = events.filter(event => event.hop === 'relay')
  assertTrace(localEvents)
  assertTrace(relayEvents)
  assert.notEqual(localEvents[0].requestId, relayEvents[0].requestId)
  assert.ok(localEvents.every(event => event.parentId === relayEvents[0].requestId))
  assert.notEqual(relayEvents[0].requestId, 'a'.repeat(32))
  assert.equal(response.headers.get('x-ofm-request-id'), relayEvents[0].requestId)
  assert.ok(relayEvents.some(event => event.stage === 'relay_dispatch'))
  assert.ok(relayEvents.some(event => event.stage === 'relay_connected'))
  assert.ok(relayEvents.some(event => event.stage === 'body_received'))
  assert.equal(relayEvents.at(-1).outcome, 'relayed')
  assert.equal(lane.seen.length, 1)
})

await checkAsync('a diagnostic callback that throws cannot fail a completion', async () => {
  const lane = makeLane()
  const base = await serve(lane, { onTrace: () => { throw new Error('logging failed') } })
  const response = await authFetch(base, '/v1/chat/completions', { model: 'm' })
  assert.equal(response.status, 200)
  await response.text()
  assert.equal(lane.seen.length, 1)
})

await checkAsync('a malformed request URL remains an HTTP error without crashing diagnostics', async () => {
  const events = []
  const base = await serve(makeLane(), { onTrace: event => events.push(event) })
  const status = await new Promise((resolve, reject) => {
    const client = http.request(base, { method: 'POST', path: 'http://[' }, res => {
      res.resume()
      res.once('end', () => resolve(res.statusCode))
    })
    client.once('error', reject)
    client.end()
  })
  assert.equal(status, 500)
  assert.equal((await fetch(`${base}/health`)).status, 200)
  assert.deepEqual(events, [])
})

await checkAsync('health and roster polling produce no request diagnostics', async () => {
  const events = []
  const base = await serve(makeLane(), { onTrace: event => events.push(event) })
  await (await fetch(`${base}/health`)).text()
  await (await fetch(`${base}/v1/models`, { headers: { authorization: 'Bearer k-test' } })).text()
  assert.deepEqual(events, [])
})

// ── the listener's front door: OpenAI rows -> harness rows (#62) ─────────────
// The v4 session format restores a `model` source only with its provider and
// model named — a bare `{ kind: 'model' }` is refused, and a refused source is
// a refused session. Every synthesized assistant row must therefore carry the
// route it will stream through.
await checkAsync('synthesized assistant rows carry a complete model source (issue #62)', async () => {
  const rows = fromOpenAiMessages({ messages: [
    { role: 'user', content: 'ask' },
    { role: 'assistant', content: 'partial answer', tool_calls: [{ id: 'call_1', function: { name: 'read', arguments: '{"f":1}' } }] },
    { role: 'tool', content: 'data', tool_call_id: 'call_1' },
  ] }, false, 'deepseek-ai/deepseek-v4.1-flash')
  const assistant = rows.find(row => row.role === 'assistant')
  assert.deepEqual(assistant?.source, { kind: 'model', provider: 'our-free-model', model: 'deepseek-ai/deepseek-v4.1-flash' })
  assert.equal(rows.find(row => row.role === 'user')?.source, undefined, 'a user row carries no source')
  const tool = rows.find(row => row.role === 'tool')
  assert.deepEqual(tool?.source, { kind: 'tool', callId: 'call_1' }, 'a tool row keeps its tool source')
  const call = assistant?.content?.find(block => block.type === 'tool-call')
  assert.deepEqual(call, { type: 'tool-call', id: 'call_1', name: 'read', arguments: '{"f":1}' })
})

// ── Responses input-token counting (#92) ─────────────────────────────────────
// The official Responses SDK exposes `responses.input_tokens.count`; without
// this route a client that budgets its prompt before sending gets a 404.
await checkAsync('POST /v1/responses/input_tokens estimates input without dialing the model', async () => {
  const seen = []
  const base = await serve({
    complete: async request => {
      seen.push(request)
      return { text: 'unexpected', toolCalls: [] }
    },
  })
  const body = {
    model: 'deepseek-v4.1-flash-free',
    instructions: 'be brief',
    input: [{ role: 'user', content: [
      { type: 'input_text', text: 'hello' },
      { type: 'input_image', image_url: 'data:image/png;base64,AA' },
    ] }],
    tools: [{ type: 'function', name: 'read', description: 'read a file', parameters: { type: 'object', properties: {} } }],
  }
  for (const path of ['/v1/responses/input_tokens', '/responses/input_tokens']) {
    const response = await authFetch(base, path, body)
    assert.equal(response.status, 200, path)
    const answer = await response.json()
    assert.equal(answer.object, 'response.input_tokens')
    // 1024 for the image already exceeds a text-only estimate for this body.
    assert.ok(answer.input_tokens >= 1024, `${path}: ${answer.input_tokens}`)
  }
  const empty = await authFetch(base, '/v1/responses/input_tokens', {})
  assert.deepEqual(await empty.json(), { object: 'response.input_tokens', input_tokens: 16 })
  assert.equal(seen.length, 0, 'counting must never dial the model')
})

await checkAsync('the forward listener can serve HTTPS for clients that require it', async () => {
  const tls = {
    key: fs.readFileSync(new URL('./fixtures/tls/key.pem', import.meta.url)),
    cert: fs.readFileSync(new URL('./fixtures/tls/cert.pem', import.meta.url)),
  }
  const server = await startForwardServer({
    config: () => ({ host: '127.0.0.1', port: 0, enabled: true, key: 'k-test' }),
    complete: async () => ({ text: '', toolCalls: [] }),
    modelRows: () => [],
    tls,
  })
  openServers.push(server)
  assert.equal(server.secure, true)
  const body = await new Promise((resolve, reject) => {
    const request = https.request({ host: '127.0.0.1', port: server.port, path: '/health', rejectUnauthorized: false }, response => {
      let text = ''
      response.on('data', chunk => { text += chunk })
      response.on('end', () => resolve(text))
    })
    request.on('error', reject)
    request.end()
  })
  assert.match(body, /"ok"\s*:\s*true/)
})

await checkAsync('TLS material rejects a missing half, a relative path and a mismatched pair', async () => {
  const cert = fileURLToPath(new URL('./fixtures/tls/cert.pem', import.meta.url))
  const key = fileURLToPath(new URL('./fixtures/tls/key.pem', import.meta.url))
  assert.throws(() => resolveTls({ tlsCertPath: cert }, { env: {} }), error => error?.code === 'TLS_INCOMPLETE')
  assert.throws(() => resolveTls({ tlsCertPath: 'relative.pem', tlsKeyPath: key }, { env: {} }), error => error?.code === 'TLS_PATH')
  assert.throws(() => resolveTls({ tlsCertPath: cert, tlsKeyPath: cert }, { env: {} }), error => error?.code === 'TLS_PEM')
  const loaded = resolveTls({ tlsCertPath: cert, tlsKeyPath: key }, { env: {} })
  assert.ok(Buffer.isBuffer(loaded.cert) && Buffer.isBuffer(loaded.key))
})

await checkAsync('the LAN relay dials a TLS local listener over HTTPS', async () => {
  const tls = {
    key: fs.readFileSync(new URL('./fixtures/tls/key.pem', import.meta.url)),
    cert: fs.readFileSync(new URL('./fixtures/tls/cert.pem', import.meta.url)),
  }
  const forward = await startForwardServer({
    config: () => ({ host: '127.0.0.1', port: 0, enabled: true, key: 'k-test' }),
    complete: async () => ({ text: '', toolCalls: [] }),
    modelRows: () => [],
    tls,
  })
  const relay = await startLanRelay({
    config: () => ({ enabled: true, host: '127.0.0.1', port: 0, targetPort: forward.port, lanKey: 'lan-key', localKey: 'k-test', targetSecure: true }),
    tls,
  })
  openServers.push(forward, relay)
  assert.equal(relay.secure, true)
  const status = await new Promise((resolve, reject) => {
    const request = https.request({
      host: '127.0.0.1', port: relay.port, path: '/v1/models', rejectUnauthorized: false,
      headers: { authorization: 'Bearer lan-key' },
    }, response => {
      let text = ''
      response.on('data', chunk => { text += chunk })
      response.on('end', () => resolve({ status: response.statusCode, text }))
    })
    request.on('error', reject)
    request.end()
  })
  assert.equal(status.status, 200)
  assert.match(status.text, /"object"\s*:\s*"list"/)
  const counted = await new Promise((resolve, reject) => {
    const request = https.request({
      host: '127.0.0.1', port: relay.port, path: '/v1/responses/input_tokens', method: 'POST',
      rejectUnauthorized: false,
      headers: { authorization: 'Bearer lan-key', 'content-type': 'application/json' },
    }, response => {
      let text = ''
      response.on('data', chunk => { text += chunk })
      response.on('end', () => resolve({ status: response.statusCode, text }))
    })
    request.on('error', reject)
    request.end(JSON.stringify({ input: 'hi' }))
  })
  assert.equal(counted.status, 200)
  assert.match(counted.text, /"input_tokens"\s*:/)
})

for (const server of openServers) await server.close()
for (const server of occupants) await releaseWhenIdle(server)
if (failures > 0) console.error(`forward-test: ${failures} failure(s)`)
else console.log('forward-test: the wire speaks OpenAI the way callers expect')
process.exitCode = failures > 0 ? 1 : 0
