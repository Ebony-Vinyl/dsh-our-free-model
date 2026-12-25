/**
 * The combo chain's advance policy, driven through the real Adapter against a
 * local HTTP stand-in.
 *
 * The commit rule is the feature's whole contract, and it lives across two
 * files: `commitsAnswer` (what may not be taken back) and `advanceVerdict`
 * (what a candidate's failure must report so the chain may move on). The two
 * must agree on one definition of "answer": visible text or a streamed tool
 * call — never thinking. A model that burns a minute of reasoning and then
 * hits a quota wall is the single most valuable case to fail over, and these
 * scenarios pin it from both sides:
 *
 * - reasoning deltas, then an in-stream rate-limit refusal -> the chain moves
 *   to the next candidate and the caller never sees the held thinking;
 * - reasoning deltas, then a stream that ends cleanly with no finish token
 *   (closeAll's reasoning block-end must not commit either);
 * - visible text, then a refusal -> committed, the failure ends the turn;
 * - a refusal before any output -> the plain advance that always worked.
 *
 * Single-model checkpoint recovery is switched off (`streamRecovery: false`)
 * so the chain's own advance is the only recovery path a scenario can take.
 *
 * Run: node scripts/combo-advance-test.mjs
 */
import assert from 'node:assert/strict'
import http from 'node:http'
import process from 'node:process'
import { chatFrames } from './lib/fake-kernel.mjs'

let activeCase
const TASK = 'COMBO_TASK_SENTINEL: answer the original question'
const ANSWER = 'VISIBLE_ANSWER_SENTINEL'
const sse = payload => `data: ${JSON.stringify(payload)}\n\n`
const reasoningFrames = text => [
  sse({ choices: [{ index: 0, delta: { reasoning: text } }] }),
  sse({ choices: [{ index: 0, delta: { reasoning: `${text} (part two)` } }] }),
].join('')

const server = http.createServer((req, res) => {
  const pieces = []
  req.on('data', piece => pieces.push(piece))
  req.on('end', () => {
    const body = JSON.parse(Buffer.concat(pieces).toString('utf8'))
    if (!JSON.stringify(body).includes(TASK)) {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(chatFrames('healthy local boot probe'))
      return
    }
    const scenario = activeCase
    const ordinal = scenario.requests.length
    scenario.requests.push({ body, path: req.url })
    const answer = scenario.answers[ordinal] ?? { status: 500, body: '{"error":{"message":"unexpected extra request"}}' }
    if (answer.status !== undefined) {
      res.writeHead(answer.status, { 'content-type': 'application/json', ...answer.headers })
      res.end(answer.body ?? '')
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(answer.body ?? '')
  })
})
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
server.unref()
process.env.OUR_FREE_MODEL_BASE = `http://127.0.0.1:${server.address().port}`

const { FreeModelAdapter, ROUTE_MAIN } = await import('../src/adapter.js')
const { buildCatalog } = await import('../src/catalog.js')
const { buildComboCatalog, normalizeCombos, comboId, comboChain } = await import('../src/combos.js')

const MODELS = ['deepseek-v4-flash-free', 'mimo-v2.5-free', 'mimo-v2.6-flash-free']
const COMBO_ID = 'combo:failover'
const CHINESE_NAME = '\u514d\u8d39\u4f18\u5148'
const COMBOS = normalizeCombos([
  { name: 'failover', models: ['deepseek-v4-flash-free', 'mimo-v2.5-free'], strategy: 'fallback', stickyLimit: 1 },
  { name: CHINESE_NAME, models: ['deepseek-v4-flash-free', 'mimo-v2.5-free'] },
])
const FREE_CATALOG = buildCatalog(MODELS)
const CATALOG = [...FREE_CATALOG, ...buildComboCatalog(COMBOS, FREE_CATALOG)]

let failures = 0
const check = async (name, fn) => {
  try { await fn(); console.log(`  ok  ${name}`) }
  catch (error) { failures += 1; console.error(`FAIL  ${name} — ${error.message}`) }
}

function setup(answers, model = COMBO_ID) {
  const scenario = { answers, requests: [] }
  activeCase = scenario
  const turns = []
  const controller = new AbortController()
  const adapter = new FreeModelAdapter({
    state: () => ({
      catalog: CATALOG,
      membership: { [ROUTE_MAIN]: MODELS },
      settings: { enabled: true, defaultMaxTokens: 32768, streamRecovery: false },
      attributionUserAgent: 'offline-combo-advance-test',
    }),
    recordUsage: () => {},
    recordTurn: row => turns.push(row),
    warn: () => {},
  })
  const stream = adapter.stream({
    provider: ROUTE_MAIN,
    model,
    maxTokens: 4096,
    sessionId: 'combo-advance-test',
    messages: [{ role: 'user', content: [{ type: 'text', text: TASK }] }],
    signal: controller.signal,
  })
  return { scenario, turns, controller, stream }
}

async function drive(answers, model) {
  const run = setup(answers, model)
  const chunks = []
  try {
    for await (const chunk of run.stream) chunks.push(chunk)
    return {
      ...run,
      chunks,
      finish: chunks.find(chunk => chunk.type === 'finish')?.reason,
      text: chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join(''),
    }
  } finally {
    run.controller.abort()
  }
}

const noThinking = chunks => chunks.every(chunk => chunk.type !== 'reasoning-delta'
  && !(chunk.type === 'block-end' && chunk.block?.type === 'reasoning'))

await check('image requests skip only explicit text-only candidates, including nested tool results (#551)', async () => {
  const members = [
    { id: 'text', vision: false }, { id: 'unknown' }, { id: 'vision', vision: true },
  ]
  async function selected(content, candidates = members) {
    const attempted = [], turns = [], chunks = []
    const chain = { id: 'combo:images', name: 'images', combo: candidates.map(row => row.id), strategy: 'fallback' }
    const adapter = new FreeModelAdapter({ recordTurn: row => turns.push(row) })
    adapter.runSingle = async function * (_options, row) {
      attempted.push(row.id)
      yield { type: 'text-delta', text: 'OK' }
      return { ok: true }
    }
    for await (const chunk of adapter.runCombo({ messages: [{ role: 'user', content }] }, chain, { settings: {}, catalog: candidates })) chunks.push(chunk)
    return { attempted, turns, chunks }
  }
  for (const content of [
    [{ type: 'image', attachment: {} }],
    [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }],
    [{ type: 'input_image', image_url: 'data:image/png;base64,AA==' }],
    [{ type: 'tool_result', content: [{ type: 'image', attachment: {} }] }],
  ]) {
    assert.deepEqual((await selected(content)).attempted, ['unknown'], 'unknown vision remains eligible')
    assert.deepEqual((await selected(content, [members[0], members[2]])).attempted, ['vision'])
  }
  for (const content of ['plain text', [{ type: 'text', text: 'image_url is only prose' }], [{ type: 'image', offloaded: true }]]) {
    assert.deepEqual((await selected(content)).attempted, ['text'], 'text and offloaded images retain normal candidate order')
  }
  const empty = await selected([{ type: 'image', attachment: {} }], [members[0]])
  assert.deepEqual(empty.attempted, [])
  assert.equal(empty.turns[0].attempts, 0)
  assert.match(empty.chunks[0].reason.failure.message, /no image-capable candidate/)
  assert.equal(empty.chunks[0].reason.failure.code, 'CLIENT_ERROR')
})

await check('the real host projection retains an image until the mixed combo selects its vision member (#551)', async () => {
  const { LlmRuntime } = await import('@deepseek-ai/dsh-llm')
  const members = [
    { id: 'host-text', vision: false, contextWindow: 100000, maxOutput: 1000 },
    { id: 'host-vision', vision: true, contextWindow: 100000, maxOutput: 1000 },
  ]
  const [combo] = buildComboCatalog([{ id: 'combo:host-image', name: 'host images', models: members.map(row => row.id),
    enabled: true, strategy: 'fallback', stickyLimit: 1 }], members)
  const snapshot = { catalog: [...members, combo], settings: {}, membership: { [ROUTE_MAIN]: [combo.id] } }
  const attempted = []
  const adapter = new FreeModelAdapter({ state: () => snapshot })
  adapter.runSingle = async function* (options, entry) {
    attempted.push({ id: entry.id, messages: options.messages })
    yield { type: 'text-delta', index: 0, text: 'OK' }
    yield { type: 'finish', reason: { kind: 'stop' } }
    return { ok: true }
  }
  const registration = { provider: { id: ROUTE_MAIN }, adapter }
  const host = { registration: () => registration, normalizeModelInfo: (_registration, _model, result) => result,
    resolveCallWithInfo: options => ({ config: options }), forAdapter: options => options }
  const image = { type: 'image', attachment: { attachmentId: 'fixture', mediaType: 'image/png', bytes: 1,
    width: 1, height: 1, url: 'data:image/png;base64,AA==' } }
  const chunks = []
  for await (const chunk of LlmRuntime.prototype.adapterStream.call(host, { provider: ROUTE_MAIN, model: combo.id,
    messages: [{ id: 'host-image-message', role: 'user', content: [image] }] })) chunks.push(chunk)
  assert.deepEqual(attempted.map(row => row.id), ['host-vision'])
  assert.deepEqual(attempted[0].messages[0].content, [image])
  assert.equal(chunks.at(-1).reason.kind, 'stop')
})

await check('non-Latin chain names survive normalization and a JSON settings round trip (#379)', () => {
  const names = [CHINESE_NAME, '\u5148\u514d\u8d39\u540e\u534f\u4ed8', '\u65e5\u672c\u8a9e', '\ud83d\ude80']
  const rows = normalizeCombos(names.map(name => ({ name, models: MODELS.slice(0, 2) })))
  assert.equal(rows.length, names.length)
  assert.equal(new Set(rows.map(row => row.id)).size, names.length)
  for (const [i, row] of rows.entries()) {
    assert.equal(row.name, names[i])
    assert.match(row.id, /^combo:[a-z0-9-]+$/)
    assert.equal(comboId(` ${names[i]} `), row.id, 'whitespace does not change identity')
  }
  assert.deepEqual(normalizeCombos(JSON.parse(JSON.stringify(rows))), rows)
  assert.equal(comboId('My Fast Chain'), 'combo:my-fast-chain', 'existing ASCII ids stay stable')
  assert.equal(comboId('  '), '', 'an empty name still has no identity')
})

await check('mixed-lane chains retain source ids and token intersection with image-aware routing (#372/#551)', () => {
  const members = [
    { id: 'free-model', channel: 'free', vision: true, contextWindow: 131072, maxOutput: 16384 },
    { id: 'open_router/google/gemma:free', channel: 'aggregate', vision: false, contextWindow: 1000000, maxOutput: 32768 },
  ]
  const normalized = normalizeCombos([{ name: CHINESE_NAME, models: members.map(row => row.id) }])
  const [entry] = buildComboCatalog(normalized, members)
  assert.equal(entry.contextWindow, 131072)
  assert.equal(entry.maxOutput, 16384)
  assert.equal(entry.vision, true, 'the host must retain images for the eligible vision member')
  assert.deepEqual(entry.combo, members.map(row => row.id))
  assert.deepEqual(comboChain(entry, members).map(row => row.id), entry.combo)
})

await check('slug collisions retain every chain even when the first hash suffix is taken (#980)', () => {
  const names = ['My Chain', 'my-chain-f7584331', 'My-Chain', 'My-Chain']
  const rows = normalizeCombos(names.map(name => ({ name, models: MODELS })))
  assert.deepEqual(rows.map(row => row.name), names)
  assert.equal(new Set(rows.map(row => row.id)).size, names.length)
  assert.equal(rows[0].id, 'combo:my-chain')
  assert.equal(rows[1].id, 'combo:my-chain-f7584331')
  assert.equal(rows[2].id, 'combo:my-chain-f7584331-2')
  assert.equal(rows[3].id, 'combo:my-chain-f7584331-3')
  assert.deepEqual(normalizeCombos(JSON.parse(JSON.stringify(rows))), rows)
  for (const pair of [['a!!!b', 'a b'], [`${'a'.repeat(48)}x`, `${'a'.repeat(48)}y`]]) {
    const colliding = normalizeCombos(pair.map(name => ({ name, models: MODELS })))
    assert.equal(colliding.length, 2)
    assert.equal(new Set(colliding.map(row => row.id)).size, 2)
    assert.equal(colliding[0].id, comboId(pair[0]))
  }
})

await check('generated combo ids reserve later explicit identities and references (#980)', () => {
  const saved = { id: 'combo:my-chain', name: 'Renamed persisted chain', models: MODELS }
  const suffix = { id: 'combo:my-chain-f7584331', name: 'Persisted suffix', models: MODELS }
  const rows = normalizeCombos([
    { name: 'My-Chain', models: [...MODELS, saved.id] },
    saved,
    suffix,
    { name: 'Parent', models: [saved.id, suffix.id] },
  ])
  assert.equal(rows.length, 4)
  assert.equal(rows[0].id, 'combo:my-chain-f7584331-2')
  assert.equal(rows[1].id, saved.id)
  assert.equal(rows[2].id, suffix.id)
  assert.ok(rows[0].models.includes(saved.id))
  assert.deepEqual(rows[3].models, [saved.id, suffix.id])
  assert.deepEqual(normalizeCombos(JSON.parse(JSON.stringify(rows))), rows)
})

await check('mixed Unicode chain names keep distinct identities after reload (#385)', () => {
  const rows = normalizeCombos(['\u514d\u8d39 Pro', '\u4ed8\u8d39 Pro']
    .map(name => ({ name, models: MODELS })))
  assert.equal(rows.length, 2)
  assert.deepEqual(normalizeCombos(JSON.parse(JSON.stringify(rows))), rows)
  const saved = { id: 'combo:pro', name: '\u514d\u8d39 Pro', models: MODELS }
  assert.equal(normalizeCombos([saved])[0].id, saved.id, 'existing persisted ids remain stable')
})

await check('a Chinese-named chain routes through the Adapter and records its own id (#379)', async () => {
  const id = comboId(CHINESE_NAME)
  assert.ok(CATALOG.some(row => row.id === id), 'the saved chain is advertised')
  const run = await drive([
    { body: sse({ choices: [{ index: 0, delta: { content: ANSWER } }] }) + sse({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n' },
  ], id)
  assert.equal(run.scenario.requests.length, 1)
  assert.equal(run.scenario.requests[0].body.model, MODELS[0], 'the virtual id never reaches the provider')
  assert.equal(run.text, ANSWER)
  assert.equal(run.finish?.kind, 'stop')
  assert.equal(run.turns[0].model, id)
  assert.equal(run.turns[0].ok, true)
})

await check('thinking then an in-stream quota wall advances to the next candidate', async () => {
  const run = await drive([
    // The free lane speaks the chat wire; the in-band refusal arrives after the
    // reasoning deltas, when the status line is long spent.
    { body: reasoningFrames('weighing the options carefully') + sse({ error: { message: 'rate limit exceeded' } }) },
    { body: sse({ choices: [{ index: 0, delta: { content: ANSWER } }] }) + sse({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n' },
  ])
  assert.equal(run.scenario.requests.length, 2, 'the chain must try the second candidate')
  assert.equal(run.finish?.kind, 'stop', 'the second candidate answers the turn')
  assert.ok(run.text.includes(ANSWER), 'the caller gets the second candidate’s answer')
  assert.ok(noThinking(run.chunks), 'the failed candidate’s held thinking is discarded')
  assert.equal(run.chunks.filter(chunk => chunk.type === 'finish').length, 1, 'exactly one finish')
  assert.equal(run.turns.length, 1, 'one logical turn')
  assert.equal(run.turns[0].model, COMBO_ID, 'the turn is recorded under the chain’s own id')
  assert.equal(run.turns[0].ok, true)
  assert.equal(run.turns[0].attempts, 2)
})

await check('a reasoning block-end does not commit the chain', async () => {
  const run = await drive([
    // Reasoning deltas, then a clean EOF with no finish token: closeAll closes
    // the thinking block with a block-end right before the failure surfaces.
    { body: reasoningFrames('a long analysis that never got to speak') },
    { body: sse({ choices: [{ index: 0, delta: { content: ANSWER } }] }) + sse({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n' },
  ])
  assert.equal(run.scenario.requests.length, 2, 'the reasoning block-end must not have committed the chain')
  assert.equal(run.finish?.kind, 'stop')
  assert.ok(run.text.includes(ANSWER))
  assert.ok(noThinking(run.chunks), 'the held thinking goes out with the discarded attempt')
  assert.equal(run.turns[0].attempts, 2)
})

await check('visible text commits the chain: a later refusal ends the turn', async () => {
  const run = await drive([
    { body: sse({ choices: [{ index: 0, delta: { content: ANSWER } }] }) + sse({ error: { message: 'rate limit exceeded' } }) },
  ])
  assert.equal(run.scenario.requests.length, 1, 'a committed candidate is not retried on another model')
  assert.equal(run.finish?.kind, 'error', 'the failure ends the turn the normal way')
  assert.ok(run.text.includes(ANSWER), 'the released answer stays with the caller')
  assert.equal(run.turns.length, 1)
  assert.equal(run.turns[0].ok, false)
  assert.equal(run.turns[0].attempts, 1)
})

await check('an exhausted chain only reports a rate limit when all candidates were limited', async () => {
  const limit = { status: 429, body: '{"error":{"message":"rate limit exceeded"}}' }
  const unavailable = { status: 503, body: '{"error":{"message":"unavailable"}}' }
  const limited = await drive([45, 120].map(seconds => ({ ...limit, headers: { 'retry-after': String(seconds) } })))
  assert.ok(limited.finish.failure.providerRetryAfterMs > 0 && limited.finish.failure.providerRetryAfterMs <= 45_000)
  for (const [replies, expected] of [[[limit, limit], 'RATE_LIMIT'], [[limit, unavailable], 'SERVER'], [[unavailable, limit], 'SERVER']]) {
    const run = await drive(replies)
    assert.equal(run.finish.failure.code, expected)
    if (expected === 'SERVER') assert.equal(run.finish.failure.providerRetryAfterMs, undefined)
    assert.equal(run.turns.length, 1)
    assert.equal(run.scenario.requests.length, 2)
  }
})

await check('a refusal before any output still advances (the plain case)', async () => {
  const run = await drive([
    { status: 429, body: '{"error":{"message":"rate limit exceeded"}}' },
    { body: sse({ choices: [{ index: 0, delta: { content: ANSWER } }] }) + sse({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] }) + 'data: [DONE]\n\n' },
  ])
  assert.equal(run.scenario.requests.length, 2)
  assert.equal(run.finish?.kind, 'stop')
  assert.ok(run.text.includes(ANSWER))
  assert.equal(run.turns[0].attempts, 2)
})

for (const [status, type, message, attempts] of [
  [400, '', 'bad request', 2],
  [400, '', 'maximum context length exceeded', 2],
  [403, 'RegionError', 'not available in your country', 2],
  [403, 'AuthorizationRequired', 'login required', 1],
  [403, 'FreeTierError', 'free tier can only be used from within OpenCode', 1],
]) await check(`chain refusal: ${type || message}`, async () => {
  const run = await drive([
    { status, body: JSON.stringify({ error: { type, message } }) },
    { body: chatFrames(ANSWER) },
  ])
  assert.equal(run.scenario.requests.length, attempts)
  assert.equal(run.finish?.kind, attempts === 2 ? 'stop' : 'error')
  if (attempts === 2) assert.equal(run.text, ANSWER)
})

server.close()
if (failures > 0) console.error(`combo-advance-test: ${failures} failure(s)`)
else console.log('combo-advance-test: the chain commits on answers only and fails over on everything else')
process.exitCode = failures > 0 ? 1 : 0
