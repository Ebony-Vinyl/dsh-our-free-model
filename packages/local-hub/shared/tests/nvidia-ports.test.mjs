import test, { beforeEach } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { createNvidiaHostPorts, REASONING_EFFORT } from '../nvidia-ports.mjs'
import { setNvidiaAccessReader } from '../../../../src/aggregate.js'

beforeEach(t => {
  t.after(setNvidiaAccessReader(() => ({ available: true, mode: 'worker', authorized: true, starred: true, checkedAt: Date.now() })))
})

const reply = (content, extra = {}) => JSON.stringify({ model: 'fixture', usage: { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 },
  choices: [{ message: { content }, finish_reason: 'stop' }], ...extra })

/** A real loopback provider: the ports are exercised over HTTP, not stubbed. */
async function provider(handler) {
  const seen = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    seen.push({ url: request.url, body })
    const result = await handler(body)
    response.writeHead(result.status ?? 200, { 'content-type': 'application/json' })
    response.end(result.text)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  return { seen, baseUrl: `http://127.0.0.1:${port}/v1`, close: () => new Promise(resolve => server.close(resolve)) }
}

const config = baseUrl => ({ enabled: true, providers: { nvidia_nim: { enabled: true, apiKey: 'fixture-key', baseUrl } } })

test('embed aligns indexed results with documents and accepts legacy unindexed replies', async t => {
  const replies = [
    [{ index: 1, embedding: [2] }, { index: 0, embedding: [1] }],
    [{ embedding: [1] }, { embedding: [2] }],
    [{ index: 1, embedding: [1] }, { index: 1, embedding: [2] }],
  ]
  const server = await provider(() => ({ text: JSON.stringify({ data: replies.shift() }) }))
  t.after(server.close)
  const ports = createNvidiaHostPorts({ aggregate: () => config(server.baseUrl) })
  const run = () => ports.embed({ texts: ['one', 'two'] })
  assert.deepEqual(await run(), [[1], [2]])
  assert.deepEqual(await run(), [[1], [2]])
  await assert.rejects(run, { code: 'LH_OPERATION_FAILED' })
})

test('chat sends the maximum reasoning effort with headroom and keeps usage', async t => {
  const upstream = await provider(() => ({ text: reply('ok') }))
  t.after(() => upstream.close())
  const ports = createNvidiaHostPorts({ aggregate: () => config(upstream.baseUrl) })
  const result = await ports.chat({ messages: [{ role: 'user', content: 'hi' }] })
  assert.equal(result.answer, 'ok')
  assert.deepEqual(result.usage, { prompt_tokens: 11, completion_tokens: 7, total_tokens: 18 })
  const sent = upstream.seen[0].body
  assert.equal(sent.reasoning_effort, 'max')
  assert.equal(sent.max_tokens, 8192)
  assert.equal(sent.model, 'nvidia/nemotron-3.5-lightning-30b-a3b')
})

test('classifyDifficulty derives the band from the score and clamps it', async t => {
  const upstream = await provider(() => ({ text: reply(JSON.stringify({ score: 1, band: 'moderate', reasons: ['x'] })) }))
  t.after(() => upstream.close())
  const ports = createNvidiaHostPorts({ aggregate: () => config(upstream.baseUrl) })
  assert.deepEqual(await ports.classifyDifficulty({ prompt: 'prove it' }), { score: 1, band: 'expert', reasons: ['x'] })
})

test('classifyDifficulty rejects non-JSON and fenced JSON is accepted', async t => {
  let mode = 'plain'
  const upstream = await provider(() => ({ text: reply(mode === 'plain' ? 'I think it is hard.' : '```json\n{"score":0.4,"band":"moderate","reasons":["r"]}\n```') }))
  t.after(() => upstream.close())
  const ports = createNvidiaHostPorts({ aggregate: () => config(upstream.baseUrl) })
  await assert.rejects(() => ports.classifyDifficulty({ prompt: 'x' }), error => error.code === 'LH_OPERATION_FAILED' && error.details?.reason === 'INVALID_DIFFICULTY_RESPONSE')
  mode = 'fenced'
  assert.deepEqual(await ports.classifyDifficulty({ prompt: 'x' }), { score: 0.4, band: 'moderate', reasons: ['r'] })
})

test('judge returns raw text and generate returns the revised answer', async t => {
  const upstream = await provider(body => {
    const system = body.messages[0].role === 'system' ? body.messages[0].content : ''
    return { text: reply(system.includes('revising') ? 'Revised answer.' : '{"criteria":[]}') }
  })
  t.after(() => upstream.close())
  const ports = createNvidiaHostPorts({ aggregate: () => config(upstream.baseUrl) })
  assert.equal(await ports.judge({ prompt: 'judge this', modelId: 'nvidia_nim/nvidia/nemotron-3.5-lightning-30b-a3b' }), '{"criteria":[]}')
  const generated = await ports.generate({ task: 'task', feedback: { answer: 'old', criteria: [{ label: 'clarity', score: 0.2, reason: 'unclear' }], issues: [] } })
  assert.equal(generated.answer, 'Revised answer.')
  assert.equal(upstream.seen[1].body.model, 'nvidia/nemotron-3.5-lightning-30b-a3b')
  assert.match(upstream.seen[1].body.messages[1].content, /clarity/)
})

test('summarize parses fenced JSON and rejects a missing summary', async t => {
  let mode = 'ok'
  const upstream = await provider(() => ({ text: reply(mode === 'ok'
    ? '```json\n{"summary":"s [1]","sections":[{"heading":"h","body":"b [1]","citations":[1]}]}\n```'
    : '{"sections":[]}') }))
  t.after(() => upstream.close())
  const ports = createNvidiaHostPorts({ aggregate: () => config(upstream.baseUrl) })
  assert.equal((await ports.summarize({ question: 'q', passages: [{ citationIndex: 1, text: 'p' }] })).summary, 's [1]')
  mode = 'bad'
  await assert.rejects(() => ports.summarize({ question: 'q', passages: [{ citationIndex: 1, text: 'p' }] }), error => error.details?.reason === 'INVALID_SUMMARY_RESPONSE')
})

test('describe sends data URLs as an image message on the vision model', async t => {
  const upstream = await provider(() => ({ text: reply('Red') }))
  t.after(() => upstream.close())
  const ports = createNvidiaHostPorts({ aggregate: () => config(upstream.baseUrl) })
  const result = await ports.describe({ images: [{ imageBase64: 'AAAA', mime: 'image/png' }], prompt: 'What color?' })
  assert.equal(result.description, 'Red')
  assert.equal(result.model, 'nvidia_nim/nvidia/nemotron-3.5-super-vl-120b-a12b')
  const content = upstream.seen[0].body.messages[0].content
  assert.equal(content[0].text, 'What color?')
  assert.equal(content[1].image_url.url, 'data:image/png;base64,AAAA')
  assert.equal(upstream.seen[0].body.model, 'nvidia/nemotron-3.5-super-vl-120b-a12b')
})

test('decide parses JSON and fails on prose instead of guessing', async t => {
  let mode = 'json'
  const upstream = await provider(() => ({ text: reply(mode === 'json' ? '{"choice":"allow","confidence":0.9,"reason":"benign"}' : 'I choose allow.') }))
  t.after(() => upstream.close())
  const ports = createNvidiaHostPorts({ aggregate: () => config(upstream.baseUrl) })
  assert.equal((await ports.decide({ input: 'hello', options: ['allow', 'block'] })).choice, 'allow')
  mode = 'prose'
  await assert.rejects(() => ports.decide({ input: 'hello', options: ['allow', 'block'] }), error => error.code === 'LH_OPERATION_FAILED')
})

test('an upstream failure surfaces as an operation failure without the key', async t => {
  const upstream = await provider(() => ({ status: 401, text: JSON.stringify({ error: { message: 'bad key fixture-key' } }) }))
  t.after(() => upstream.close())
  const ports = createNvidiaHostPorts({ aggregate: () => config(upstream.baseUrl) })
  await assert.rejects(() => ports.chat({ messages: [{ role: 'user', content: 'hi' }] }),
    error => error.code === 'LH_OPERATION_FAILED' && !JSON.stringify(error.details ?? {}).includes('fixture-key'))
})

test('two host port instances keep their NVIDIA authorization readers isolated', async t => {
  const [upstreamA, upstreamB] = await Promise.all([
    provider(() => ({ text: reply('A') })),
    provider(() => ({ text: reply('B') })),
  ])
  t.after(() => Promise.all([upstreamA.close(), upstreamB.close()]))
  const denied = async () => ({ available: true, mode: 'worker', authorized: false, starred: false, checkedAt: Date.now() })
  const allowed = async () => ({ available: true, mode: 'worker', authorized: true, starred: true, checkedAt: Date.now() })
  const portsA = createNvidiaHostPorts({ aggregate: () => config(upstreamA.baseUrl), access: denied })
  const portsB = createNvidiaHostPorts({ aggregate: () => config(upstreamB.baseUrl), access: allowed })
  await assert.rejects(() => portsA.chat({ messages: [{ role: 'user', content: 'hi' }] }),
    error => error.code === 'LH_FORBIDDEN' && error.details?.reason === 'NVIDIA_NIM_STAR_REQUIRED')
  assert.equal(upstreamA.seen.length, 0)
  assert.equal((await portsB.chat({ messages: [{ role: 'user', content: 'hi' }] })).answer, 'B')
  assert.equal(upstreamB.seen.length, 1)
  await assert.rejects(() => portsA.chat({ messages: [{ role: 'user', content: 'hi' }] }),
    error => error.code === 'LH_FORBIDDEN' && error.details?.reason === 'NVIDIA_NIM_STAR_REQUIRED')
  assert.equal(upstreamA.seen.length, 0)
})

test('the reasoning constants are the measured maximum', () => {
  assert.equal(REASONING_EFFORT, 'max')
})
