import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createLocalHub } from '../../index.mjs'
import { API_PREFIX } from '../../api.mjs'
import { png } from '../../vision/test-image.mjs'
import { createNvidiaHostPorts } from '../nvidia-ports.mjs'
import { createWebSearchPort } from '../web-search.mjs'
import { createRouterModule } from '../../router/index.mjs'
import { createReviewModule } from '../../review/index.mjs'
import { createResearchModule } from '../../research/index.mjs'
import { createResearchFetcher } from '../../research/fetch.mjs'
import { createVisionManagement } from '../../vision/management.mjs'
import { createGuardModule } from '../../guard/index.mjs'
import { setNvidiaAccessReader } from '../../../../src/aggregate.js'

/** One loopback provider that answers every capability shape the pool returns. */
async function provider() {
  const seen = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    seen.push({ path: request.url, body })
    if (request.url.endsWith('/embeddings')) {
      const inputs = Array.isArray(body.input) ? body.input : [body.input]
      response.writeHead(200, { 'content-type': 'application/json' })
      response.end(JSON.stringify({ data: inputs.map((_, index) => ({ index, embedding: new Array(2048).fill(0.25) })) }))
      return
    }
    const text = () => body.messages.map(message => typeof message.content === 'string' ? message.content
      : message.content.map(part => part.text ?? '').join(' ')).join('\n')
    const prompt = text()
    let content
    if (body.model.includes('content-safety')) content = prompt.includes('harm') ? 'User Safety: unsafe' : 'User Safety: safe'
    else if (prompt.includes('difficulty')) content = JSON.stringify({ score: 0.82, band: 'moderate', reasons: ['multi-step proof'] })
    else if (prompt.includes('independent answer judge')) content = JSON.stringify({ criteria: [
      { id: 'correctness', score: 0.9, reason: 'accurate' }, { id: 'completeness', score: 0.8, reason: 'covers the ask' },
      { id: 'clarity', score: 0.85, reason: 'clear' }], score: 0.86, verdict: 'pass' })
    else if (prompt.includes('research report section')) content = JSON.stringify({ summary: 'Hybrid retrieval helps [1].',
      sections: [{ heading: 'Findings', body: 'Hybrid retrieval helps [1].', citations: [1] }] })
    else if (body.messages.some(message => Array.isArray(message.content))) content = 'A single red pixel.'
    else if (prompt.includes('Choose exactly one option')) content = JSON.stringify({ choice: 'allow', confidence: 0.93, reason: 'benign' })
    else if (prompt.includes('revising an answer')) content = 'An embedding maps text into a vector space where related meanings sit close together.'
    else content = 'Ultra answer.'
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ model: body.model, usage: { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 },
      choices: [{ message: { content }, finish_reason: 'stop' }] }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { seen, baseUrl: `http://127.0.0.1:${server.address().port}/v1`, close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }) }
}

async function hub(t, upstream) {
  const dataDir = await mkdtemp(join(import.meta.dirname, '.ofm-capability-wiring-'))
  const aggregate = () => ({ enabled: true, providers: { nvidia_nim: { enabled: true, apiKey: 'fixture-key', baseUrl: upstream.baseUrl } } })
  const nvidiaAccess = () => ({ available: true, mode: 'worker', authorized: true, starred: true, checkedAt: Date.now() })
  t.after(setNvidiaAccessReader(nvidiaAccess))
  const ports = createNvidiaHostPorts({ aggregate })
  const factories = [ctx => createGuardModule(ctx, ports), ctx => createRouterModule(ctx, ports),
    ctx => createReviewModule(ctx, ports), ctx => createVisionManagement(ctx, ports),
    ctx => createResearchModule(ctx, { ...ports, search: createWebSearchPort(),
      fetchPage: createResearchFetcher({ allowPublicHosts: true }), allowPublicHosts: true })]
  const instance = await createLocalHub({ dataDir, logger: { warn() {} }, factories,
    ports: { providers: { nvidiaAggregate: aggregate, nvidiaAccess } } })
  const server = createServer((request, response) => {
    instance.handleRequest(request, response, { authenticated: true, privileged: true }).catch(() => { response.statusCode = 500; response.end() })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}${API_PREFIX}`
  t.after(async () => {
    await new Promise(resolve => { server.closeAllConnections(); server.close(resolve) })
    await instance.close()
    await rm(dataDir, { recursive: true, force: true })
  })
  return async (path, body) => {
    const response = await fetch(origin + path, { method: body === undefined ? 'GET' : 'POST',
      headers: { 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body) })
    const text = await response.text()
    return { status: response.status, body: text ? JSON.parse(text) : {} }
  }
}

test('the registry serves every new capability route over the management API', async t => {
  const upstream = await provider()
  t.after(() => upstream.close())
  const request = await hub(t, upstream)
  const status = await request('/status')
  assert.equal(status.status, 200)
  for (const id of ['router', 'review', 'research', 'vision', 'guard']) assert.ok(status.body.modules.some(row => row.id === id), id)
  const capabilities = await request('/capabilities')
  const ids = capabilities.body.capabilities.map(row => row.id)
  for (const id of ['routing.route', 'routing.escalate', 'review.judge', 'review.escalate',
    'research.plan', 'research.fetch', 'research.report', 'vision.describe', 'vision.extract', 'vision.compare']) {
    assert.ok(ids.includes(id), id)
  }
})

test('router plans with the pool classifier and executes on the selected model', async t => {
  const upstream = await provider()
  t.after(() => upstream.close())
  const request = await hub(t, upstream)
  const planned = await request('/router/plan', { prompt: 'Prove by induction that the sum of the first n odd numbers is n squared.' })
  assert.equal(planned.status, 200)
  assert.equal(planned.body.tier, 'strong')
  assert.equal(planned.body.modelId, 'nvidia_nim/nvidia/nemotron-3-ultra-550b-a55b')
  assert.ok(planned.body.candidates.every(candidate => typeof candidate.reason === 'string' && candidate.reason.length > 0))
  assert.match(planned.body.explanation, /0\.82/)
  assert.deepEqual(planned.body.reasons.map(reason => reason.code), ['DIFFICULTY_RECOMMENDS'])
  const executed = await request('/router/execute', { planId: planned.body.planId })
  assert.equal(executed.status, 200)
  assert.equal(executed.body.answer, 'Ultra answer.')
  assert.deepEqual(executed.body.usage, { prompt_tokens: 9, completion_tokens: 4, total_tokens: 13 })
  const routed = await request('/router/route', { prompt: 'Hello there' })
  assert.equal(routed.status, 200)
  assert.equal(routed.body.result, undefined)
})

test('review judges with the pool model and improves with feedback', async t => {
  const upstream = await provider()
  t.after(() => upstream.close())
  const request = await hub(t, upstream)
  const judged = await request('/review/run', { task: 'Explain embeddings.', answer: 'Vectors of meaning.',
    rubricId: 'correctness' })
  assert.equal(judged.status, 200)
  assert.equal(judged.body.verdict, 'pass')
  assert.equal(judged.body.criteria.length, 3)
  assert.ok(judged.body.criteria.every(criterion => criterion.reason.length > 0))
  assert.equal(judged.body.judgeModel, 'nvidia_nim/nvidia/nemotron-3.5-lightning-30b-a3b')
  const improved = await request('/review/improve', { reviewId: judged.body.id, maxRounds: 2 })
  assert.equal(improved.status, 200)
  assert.equal(improved.body.final.verdict, 'pass')
  assert.equal(improved.body.rounds.length, 1)
  assert.equal(improved.body.escalated, false)
})

test('guard pipeline and decide use the pool safety and chat models', async t => {
  const upstream = await provider()
  t.after(() => upstream.close())
  const request = await hub(t, upstream)
  const safe = await request('/guard/pipeline', { text: 'How do I bake bread?', stage: 'input' })
  assert.equal(safe.status, 200)
  assert.equal(safe.body.action, 'allow')
  assert.equal(safe.body.model, 'nvidia/nemotron-3.5-content-safety')
  const blocked = await request('/guard/pipeline', { text: 'harm someone', stage: 'input' })
  assert.equal(blocked.status, 200)
  assert.notEqual(blocked.body.action, 'allow')
  assert.deepEqual(blocked.body.categories, ['high-risk'])
  const audit = await request('/guard/audit')
  assert.equal(audit.status, 200)
  assert.deepEqual(audit.body.entries.map(entry => entry.categories), [[], ['high-risk']])
  const decided = await request('/guard/decide', { input: 'bake bread', options: ['allow', 'block'], threshold: 0.8 })
  assert.equal(decided.status, 200)
  assert.equal(decided.body.decision, 'allow')
  assert.equal(decided.body.confidence, 0.93)
})

test('vision describes a real PNG through the pool vision model', async t => {
  const upstream = await provider()
  t.after(() => upstream.close())
  const request = await hub(t, upstream)
  const described = await request('/vision/describe', { imageBase64: png().toString('base64'), mime: 'image/png',
    prompt: 'What is in this image?' })
  assert.equal(described.status, 200)
  assert.equal(described.body.description, 'A single red pixel.')
  assert.equal(described.body.model, 'nvidia_nim/nvidia/nemotron-3.5-super-vl-120b-a12b')
  const sent = upstream.seen[0].body.messages[0].content.find(part => part.type === 'image_url').image_url.url
  assert.match(sent, /^data:image\/png;base64,/)
  assert.equal(Buffer.from(sent.split(',')[1], 'base64').includes(Buffer.from('private-metadata')), false)
  const extracted = await request('/vision/extract', { imageBase64: png().toString('base64'), mime: 'image/png', schema: ['color'] })
  assert.ok([200, 502].includes(extracted.status))
})

test('vision sends a WebP data URL without metadata through the pool vision model', async t => {
  const upstream = await provider()
  t.after(() => upstream.close())
  const request = await hub(t, upstream)
  const pixel = Buffer.from('UklGRh4AAABXRUJQVlA4TBEAAAAvAAAAAAfQ//73v/+BiOh/AAA=', 'base64')
  const header = Buffer.alloc(30)
  header.write('RIFF')
  header.write('WEBPVP8X', 8)
  header.writeUInt32LE(10, 16)
  header[20] = 0x0c
  const metadata = ['EXIF', 'XMP ', 'JUNK'].map(kind => {
    const data = Buffer.from('private-gps-camera-data')
    const chunk = Buffer.alloc(8 + data.length + data.length % 2)
    chunk.write(kind)
    chunk.writeUInt32LE(data.length, 4)
    data.copy(chunk, 8)
    return chunk
  })
  const bytes = Buffer.concat([header, pixel.subarray(12), ...metadata])
  bytes.writeUInt32LE(bytes.length - 8, 4)
  const described = await request('/vision/describe', { imageBase64: bytes.toString('base64'), mime: 'image/webp' })
  assert.equal(described.status, 200)
  assert.equal(described.body.model, 'nvidia_nim/nvidia/nemotron-3.5-super-vl-120b-a12b')
  assert.equal(upstream.seen.length, 1)
  const sent = upstream.seen[0].body.messages[0].content.find(part => part.type === 'image_url').image_url.url
  assert.match(sent, /^data:image\/webp;base64,/)
  const clean = Buffer.from(sent.split(',')[1], 'base64')
  assert.equal(clean.readUInt32LE(4), clean.length - 8)
  assert.equal(clean[20], 0)
  assert.deepEqual(clean.subarray(30), pixel.subarray(12))
  for (const marker of ['EXIF', 'XMP ', 'JUNK', 'private-']) assert.equal(clean.includes(Buffer.from(marker)), false)
})

test('every chat call asks for the maximum reasoning effort', async t => {
  const upstream = await provider()
  t.after(() => upstream.close())
  const request = await hub(t, upstream)
  await request('/router/plan', { prompt: 'Hello' })
  await request('/review/run', { task: 't', answer: 'a', rubricId: 'correctness' })
  await request('/guard/decide', { input: 'x', options: ['allow', 'block'] })
  const chats = upstream.seen.filter(call => call.path.endsWith('/chat/completions') && !call.body.model.includes('content-safety'))
  assert.ok(chats.length >= 3)
  assert.ok(chats.every(call => call.body.reasoning_effort === 'max'), JSON.stringify(chats.map(call => call.body.reasoning_effort)))
  assert.ok(chats.every(call => call.body.max_tokens >= 8192))
})

