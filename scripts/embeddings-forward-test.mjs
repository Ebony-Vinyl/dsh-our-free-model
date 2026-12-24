import { embeddingResponseMatchesDimensions } from '../src/embeddings-forward.js'
import assert from 'node:assert/strict'
import http from 'node:http'
import { test } from 'node:test'
import { postAggregateJson, setEacAccessReader } from '../src/aggregate.js'
import { startForwardServer } from '../src/forward.js'
import { CODE, UpstreamError } from '../src/http.js'
import { attachHostLocalProvider } from '../src/local-models.js'
import { createEmbeddingsForward } from '../packages/standalone/embeddings-forward.mjs'

const modelId = 'fixture-embedding'
const publicModel = 'cerebras/' + modelId
const embeddingDimensions = 2048
const apiKey = 'embeddings-fixture-key'
const forwardKey = 'embeddings-forward-fixture-key'
const resultText = `{\n  "object": "list", "data": [{"object":"embedding","index":0,"embedding":${JSON.stringify(new Array(embeddingDimensions).fill(0.25))}}],\n  "model":"${modelId}", "usage":{"prompt_tokens":2,"total_tokens":2}\n}\n`

async function fixture(context, options = {}) {
  context.after(setEacAccessReader(() => ({ available: true, mode: 'worker', authorized: true, starred: true, checkedAt: Date.now() })))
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
  const config = { enabled: true, providers: { cerebras: { enabled: true, apiKey, baseUrl } } }
  const embeddings = async (body, { signal }) => {
    if (options.returnUpstreamResponse) {
      const response = await fetch(baseUrl + '/embeddings', { method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body), signal })
      return { status: response.status, headers: response.headers, text: await response.text() }
    }
    return postAggregateJson({ config, providerId: 'cerebras', modelId, path: '/embeddings', body, signal, timeoutMs: 3000 })
  }
  const listener = await startForwardServer({
    config: () => ({ host: '127.0.0.1', port: 0, enabled: true, key: forwardKey }),
    complete: async () => assert.fail('embeddings must not call the chat lane'),
    modelRows: () => [{ id: publicModel, object: 'model', created: 0, owned_by: 'cerebras' }],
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

test('retired embeddings refuse verified and unverified ids before reading a catalog', async context => {
  const { config, seen } = await fixture(context)
  const forward = createEmbeddingsForward({ aggregate: () => config, catalog: () => assert.fail('unexpected catalog read') })
  for (const model of ['eac_models/eac/nemotron-3.5-embed-1b', 'eac_models/eac/embed-qa-4']) {
    await assert.rejects(forward({ model, input: 'fixture' }), { status: 503, code: 'eac_service_unavailable' })
  }
  assert.equal(seen.length, 0)
})

test('embedding response validation still checks full and requested dimensions', () => {
  for (const n of [2048, 16]) {
    const response = JSON.stringify({ data: [{ embedding: Array(n).fill(0.5) }] })
    assert.equal(embeddingResponseMatchesDimensions(response, n), true)
    assert.equal(embeddingResponseMatchesDimensions(response, n + 1), false)
  }
})

test('embedding forwarding rejects invalid dimensions before upstream dispatch', async context => {
  const { config, seen } = await fixture(context)
  const forward = createEmbeddingsForward({ aggregate: () => config, catalog: () => [{ id: publicModel }] })
  const result = await forward({ model: publicModel, input: 'fixture input', dimensions: 0 })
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
  await assert.rejects(postAggregateJson({ config, providerId: 'cerebras', modelId, path: '/embeddings',
    body: { input: 'test input' }, timeoutMs: 30 }), error => error instanceof UpstreamError && error.code === CODE.timeout)
})

test('retired NVIDIA embedding ids normalize to EAC and are refused before callback dispatch', async context => {
  let called = 0
  const listener = await startForwardServer({
    config: () => ({ host: '127.0.0.1', port: 0, enabled: true, key: forwardKey }),
    complete: async () => assert.fail('embeddings must not call the chat lane'),
    modelRows: () => [{ id: 'nvidia_nim/nvidia/nv-embedqa-e5-v5', object: 'model', created: 0, owned_by: 'nvidia_nim' }],
    embeddings: async () => { called += 1; return { status: 200, headers: { 'content-type': 'application/json' }, text: '{}' } },
  })
  context.after(() => listener.close())
  for (const path of ['/v1/embeddings', '/embeddings']) {
    const response = await fetch(`http://127.0.0.1:${listener.port}${path}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${forwardKey}`, 'content-type': 'application/json' },
      body: JSON.stringify({ model: 'nvidia_nim/nvidia/nv-embedqa-e5-v5', input: ['test input'] }),
    })
    assert.equal(response.status, 503)
    const payload = await response.json()
    assert.equal(payload.error.code, 'eac_service_unavailable')
  }
  assert.equal(called, 0)
})
