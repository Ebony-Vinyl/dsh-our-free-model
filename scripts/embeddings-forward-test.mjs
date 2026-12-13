import assert from 'node:assert/strict'
import http from 'node:http'
import { test } from 'node:test'
import { postAggregateJson, setNvidiaAccessReader } from '../src/aggregate.js'
import { startForwardServer } from '../src/forward.js'
import { CODE, UpstreamError } from '../src/http.js'
import { attachHostLocalProvider } from '../src/local-models.js'
import { createEmbeddingsForward } from '../packages/standalone/embeddings-forward.mjs'

const modelId = 'nvidia/nemotron-3.5-embed-1b'
const publicModel = 'nvidia_nim/' + modelId
const verifiedEmbeddingModel = publicModel
const embeddingDimensions = 2048
const apiKey = 'embeddings-fixture-key'
const forwardKey = 'embeddings-forward-fixture-key'
const resultText = `{\n  "object": "list", "data": [{"object":"embedding","index":0,"embedding":${JSON.stringify(new Array(embeddingDimensions).fill(0.25))}}],\n  "model":"${modelId}", "usage":{"prompt_tokens":2,"total_tokens":2}\n}\n`

async function fixture(context, options = {}) {
  context.after(setNvidiaAccessReader(() => ({ available: true, mode: 'worker', authorized: true, starred: true, checkedAt: Date.now() })))
  const seen = []
  const upstream = http.createServer((req, res) => {
    void (async () => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      seen.push({ url: req.url, method: req.method, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
      if (options.holdResponse) return
      res.writeHead(options.upstreamStatus ?? 200, { 'content-type': 'application/json; charset=utf-8', ...options.upstreamHeaders })
      res.end(options.upstreamStatus ? JSON.stringify({ error: { message: `fixture refused ${apiKey}` } }) : options.responseText ?? resultText)
    })().catch(error => res.destroy(error))
  })
  await new Promise((resolve, reject) => {
    upstream.once('error', reject)
    upstream.listen(0, '127.0.0.1', resolve)
  })
  context.after(() => new Promise(resolve => {
    upstream.close(resolve)
    upstream.closeAllConnections()
  }))
  const baseUrl = `http://127.0.0.1:${upstream.address().port}/v1`
  const config = { enabled: true, providers: { nvidia_nim: { enabled: true, apiKey, baseUrl } } }
  const embeddings = async (body, { signal }) => {
    if (options.returnUpstreamResponse) {
      const response = await fetch(baseUrl + '/embeddings', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body), signal })
      return { status: response.status, headers: response.headers, text: await response.text() }
    }
    return postAggregateJson({ config, providerId: 'nvidia_nim', modelId, path: '/embeddings', body, signal, timeoutMs: 3000 })
  }
  const listener = await startForwardServer({
    config: () => ({ host: '127.0.0.1', port: 0, enabled: true, key: forwardKey }),
    complete: async () => assert.fail('embeddings must not call the chat lane'),
    modelRows: () => [{ id: publicModel, object: 'model', created: 0, owned_by: 'nvidia_nim' }],
    ...(options.noCallback ? {} : options.mediaCallback ? { media: { embeddings } } : { embeddings: options.embeddings ?? embeddings }),
  })
  context.after(() => listener.close())
  const request = (body, { path = '/v1/embeddings', key = forwardKey } = {}) => fetch(`http://127.0.0.1:${listener.port}${path}`, {
    method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(body),
  })
  return { request, seen, config, baseUrl }
}

test('embeddings forwards raw JSON, content type, input options and resolved credentials', async context => {
  const { request, seen } = await fixture(context)
  const body = { model: publicModel, input: ['test input'], input_type: 'query', encoding_format: 'float', dimensions: embeddingDimensions }
  const response = await request(body)
  assert.equal(response.status, 200)
  assert.equal(response.headers.get('content-type'), 'application/json; charset=utf-8')
  assert.equal(await response.text(), resultText)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].url, '/v1/embeddings')
  assert.equal(seen[0].method, 'POST')
  assert.equal(seen[0].headers.authorization, `Bearer ${apiKey}`)
  assert.equal(seen[0].headers['content-type'], 'application/json')
  assert.deepEqual(seen[0].body, { ...body, model: modelId })
})

test('embeddings alias supports the media callback', async context => {
  const { request, seen } = await fixture(context, { mediaCallback: true })
  const response = await request({ model: publicModel, input: 'test input' }, { path: '/embeddings' })
  assert.equal(response.status, 200)
  assert.equal(await response.text(), resultText)
  assert.equal(seen.length, 1)
})

test('embeddings rejects a missing model with 400 before upstream dispatch', async context => {
  const { request, seen } = await fixture(context)
  const response = await request({ input: 'test input' })
  assert.equal(response.status, 400)
  assert.match((await response.json()).error.message, /model/)
  assert.equal(seen.length, 0)
})

test('embeddings rejects missing input with 400 before upstream dispatch', async context => {
  const { request, seen } = await fixture(context)
  const response = await request({ model: publicModel })
  assert.equal(response.status, 400)
  assert.match((await response.json()).error.message, /input/)
  assert.equal(seen.length, 0)
})

test('embeddings rejects an unknown model with 404', async context => {
  const { request, seen } = await fixture(context)
  const response = await request({ model: 'unknown-embedding-model', input: 'test input' })
  assert.equal(response.status, 404)
  assert.equal((await response.json()).error.code, 'model_not_found')
  assert.equal(seen.length, 0)
})

test('embeddings without an injected callback reports 501 not_supported', async context => {
  const { request, seen } = await fixture(context, { noCallback: true })
  const response = await request({ model: publicModel, input: 'test input' })
  assert.equal(response.status, 501)
  assert.equal((await response.json()).error.code, 'not_supported')
  assert.equal(seen.length, 0)
})

test('embeddings requires the configured forward API key', async context => {
  const { request, seen } = await fixture(context)
  const response = await request({ model: publicModel, input: 'test input' }, { key: 'wrong-key' })
  assert.equal(response.status, 401)
  assert.equal((await response.json()).error.type, 'invalid_request_error')
  assert.equal(seen.length, 0)
})

test('embeddings maps an upstream 500 into an OpenAI error and removes credentials', async context => {
  const { request, seen } = await fixture(context, { upstreamStatus: 500 })
  const response = await request({ model: publicModel, input: 'test input' })
  assert.equal(response.status, 500)
  const payload = await response.json()
  assert.equal(payload.error.type, 'server_error')
  assert.equal(payload.error.code, 'SERVER')
  assert.match(payload.error.message, /\[redacted\]/)
  assert.equal(JSON.stringify(payload).includes(apiKey), false)
  assert.equal(seen.length, 1)
})

test('embeddings maps an HTTP failure returned by the injected callback', async context => {
  const { request, seen } = await fixture(context, { upstreamStatus: 500, returnUpstreamResponse: true })
  const response = await request({ model: publicModel, input: 'test input' })
  assert.equal(response.status, 500)
  const payload = await response.json()
  assert.equal(payload.error.type, 'server_error')
  assert.equal(payload.error.code, 'SERVER')
  assert.equal(JSON.stringify(payload).includes(apiKey), false)
  assert.equal(seen.length, 1)
})

test('embeddings keeps Retry-After on a rate limit returned by the callback', async context => {
  const { request } = await fixture(context, { upstreamStatus: 429, upstreamHeaders: { 'retry-after': '30' }, returnUpstreamResponse: true })
  const response = await request({ model: publicModel, input: 'test input' })
  assert.equal(response.status, 429)
  assert.equal(response.headers.get('retry-after'), '30')
  assert.equal((await response.json()).error.code, 'RATE_LIMIT')
})

test('verified NVIDIA embeddings preserve the response when vector dimensions match evidence', async context => {
  const dimensions = 2048
  const responseText = JSON.stringify({ data: [{ embedding: new Array(dimensions).fill(0.25) }], model: 'nvidia/nemotron-3.5-embed-1b' })
  const { config, seen } = await fixture(context, { responseText })
  const forward = createEmbeddingsForward({ aggregate: () => config, catalog: () => [{ id: verifiedEmbeddingModel }] })
  const result = await forward({ model: verifiedEmbeddingModel, input: ['fixture input'] })
  assert.equal(result.status, 200)
  assert.equal(result.text, responseText)
  assert.equal(seen.length, 1)
})

test('unverified NVIDIA embedding models return 400 without an upstream call', async context => {
  const { config, seen } = await fixture(context)
  const model = 'nvidia_nim/nvidia/embed-qa-4'
  const forward = createEmbeddingsForward({ aggregate: () => config, catalog: () => [{ id: model }] })
  const result = await forward({ model, input: 'fixture input' })
  assert.equal(result.status, 400)
  assert.equal(JSON.parse(result.text).error.type, 'invalid_request_error')
  assert.equal(seen.length, 0)
})

test('embedding forwarding rejects upstream vectors with dimensions different from the request', async context => {
  const responseText = JSON.stringify({ data: [{ embedding: [0.25, -0.5] }], model: modelId })
  const { config, seen } = await fixture(context, { responseText })
  const forward = createEmbeddingsForward({ aggregate: () => config, catalog: () => [{ id: verifiedEmbeddingModel }] })
  const result = await forward({ model: verifiedEmbeddingModel, input: 'fixture input' })
  assert.equal(result.status, 502)
  assert.match(JSON.parse(result.text).error.message, /dimensions did not match/)
  assert.equal(seen.length, 1)
})

test('embedding forwarding accepts a requested dimension when the upstream returns that dimension', async context => {
  const dimensions = 16
  const responseText = JSON.stringify({ data: [{ embedding: new Array(dimensions).fill(0.5) }], model: 'nvidia/nemotron-3.5-embed-1b' })
  const { config, seen } = await fixture(context, { responseText })
  const forward = createEmbeddingsForward({ aggregate: () => config, catalog: () => [{ id: verifiedEmbeddingModel }] })
  const result = await forward({ model: verifiedEmbeddingModel, input: 'fixture input', dimensions })
  assert.equal(result.status, 200)
  assert.equal(result.text, responseText)
  assert.equal(seen[0].body.dimensions, dimensions)
})

test('embedding forwarding rejects invalid dimensions before upstream dispatch', async context => {
  const { config, seen } = await fixture(context)
  const forward = createEmbeddingsForward({ aggregate: () => config, catalog: () => [{ id: verifiedEmbeddingModel }] })
  const result = await forward({ model: verifiedEmbeddingModel, input: 'fixture input', dimensions: 0 })
  assert.equal(result.status, 400)
  assert.equal(seen.length, 0)
})

test('aggregate JSON uses the host local connection and its model identity', async context => {
  const { config, seen, baseUrl } = await fixture(context)
  attachHostLocalProvider(config, {
    credential: 'local-fixture-credential'.padEnd(32, '-'),
    catalog: [{ modelId: 'local-embedding', kind: 'embedding' }],
    withConnection: async (selectedModel, work, { signal }) => {
      assert.equal(selectedModel, 'local-embedding')
      assert.equal(signal instanceof AbortSignal, true)
      return work({ baseUrl, headers: { authorization: 'Bearer local-engine-key' }, secret: 'local-engine-key', modelId: 'engine-embedding' })
    },
  })
  const result = await postAggregateJson({ config, providerId: 'ofm_local', modelId: 'local-embedding',
    path: '/embeddings', body: JSON.stringify({ model: 'client-model', input: 'test input' }) })
  assert.equal(result.status, 200)
  assert.equal(result.text, resultText)
  assert.equal(result.headers.get('content-type'), 'application/json; charset=utf-8')
  assert.equal(seen[0].headers.authorization, 'Bearer local-engine-key')
  assert.deepEqual(seen[0].body, { model: 'engine-embedding', input: 'test input' })
})

test('aggregate JSON classifies a held HTTP response as a timeout', async context => {
  const { config } = await fixture(context, { holdResponse: true })
  await assert.rejects(postAggregateJson({ config, providerId: 'nvidia_nim', modelId, path: '/embeddings',
    body: { input: 'test input' }, timeoutMs: 30 }), error => error instanceof UpstreamError && error.code === CODE.timeout)
})
