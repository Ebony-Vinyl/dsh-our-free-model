import assert from 'node:assert/strict'
import { once } from 'node:events'
import http from 'node:http'
import { test } from 'node:test'
import {
  AGGREGATE_JSON_MAX_BYTES,
  buildAggregateCatalog,
  fetchProviderModels,
  postAggregateJson,
  postAggregateStreamed,
  postCompatibleStreamed,
  setNvidiaAccessReader,
  testProvider,
} from '../src/aggregate.js'
import { CODE, UpstreamError } from '../src/http.js'
import { attachHostLocalProvider } from '../src/local-models.js'
import { getProvider } from '../src/providers/index.js'
import { createEmbeddingsForward } from '../packages/standalone/embeddings-forward.mjs'

const apiKey = 'ofm-aggregate-security-fixture-key'
const verifiedIds = getProvider('nvidia_nim').models.map(model => model.id)
const verifiedModel = verifiedIds[0]
const embeddingModel = 'nvidia/nemotron-3.5-embed-1b'
const completion = JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }] })

async function fixture(context, reply = (_req, res) => {
  res.writeHead(200, { 'content-type': 'application/json' })
  res.end(completion)
}) {
  const seen = []
  const upstream = http.createServer((req, res) => {
    const request = { url: req.url, headers: req.headers }
    seen.push(request)
    void (async () => {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const bytes = Buffer.concat(chunks)
      if (bytes.length > 0) request.body = JSON.parse(bytes.toString('utf8'))
      await reply(req, res)
    })().catch(error => res.destroy(error))
  })
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  context.after(() => new Promise(resolve => {
    upstream.close(resolve)
    upstream.closeAllConnections()
  }))
  const baseUrl = `http://127.0.0.1:${upstream.address().port}/v1`
  const config = { enabled: true, providers: {
    ollama: { enabled: true, baseUrl },
    nvidia_nim: { enabled: true, baseUrl, apiKey },
    cerebras: { enabled: true, baseUrl, apiKey },
  } }
  return { baseUrl, config, seen }
}

function allowNvidia(context) {
  context.after(setNvidiaAccessReader(async () => ({
    available: true, mode: 'worker', authorized: true, starred: true, checkedAt: Date.now(),
  })))
}

const posters = {
  json: options => postAggregateJson({ path: '/chat/completions', body: {}, timeoutMs: 3000, ...options }),
  streamed: options => postAggregateStreamed({ body: {}, onData() {}, timeoutMs: 3000, ...options }),
}

function fixedFailure(code, message, status) {
  return error => {
    assert.ok(error instanceof UpstreamError)
    assert.equal(error.code, code)
    assert.equal(error.message, message)
    if (status !== undefined) assert.equal(error.status, status)
    assert.equal(JSON.stringify(error).includes(apiKey), false)
    return true
  }
}

test('successful JSON removes an echoed key and passes only safe response headers', async context => {
  const key = apiKey + '-"escaped\\key'
  const { config, seen } = await fixture(context, (_req, res) => {
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'x-request-id': `fixture-${key}`,
      'set-cookie': `credential=${key}; HttpOnly`,
      authorization: `Bearer ${key}`,
      'x-private-header': key,
    })
    res.end(JSON.stringify({ credential: key, message: 'ok' }))
  })
  config.providers.cerebras.apiKey = key
  const result = await posters.json({ config, providerId: 'cerebras', modelId: 'fixture-model' })
  assert.equal(result.status, 200)
  assert.deepEqual(JSON.parse(result.text), { credential: '[redacted]', message: 'ok' })
  assert.equal(result.headers.get('content-type'), 'application/json; charset=utf-8')
  assert.equal(result.headers.get('x-request-id'), 'fixture-[redacted]')
  assert.deepEqual([...result.headers.keys()].sort(), ['content-type', 'x-request-id'])
  assert.equal(result.headers.has('set-cookie'), false)
  assert.equal(result.headers.has('authorization'), false)
  assert.equal(result.text.includes(key), false)
  assert.equal(JSON.stringify([...result.headers]).includes(key), false)
  assert.equal(seen[0].headers.authorization, `Bearer ${key}`)
})

test('successful JSON redacts unicode-escaped credentials in values and keys', async context => {
  const key = 'sekret'
  const { config } = await fixture(context, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"credential":"\\u0073ekret","\\u0073\\u0065kret":"value"}')
  })
  config.providers.cerebras.apiKey = key
  const result = await posters.json({ config, providerId: 'cerebras', modelId: 'fixture-model' })
  assert.equal(result.status, 200)
  assert.equal(result.text.includes(key), false)
  const parsed = JSON.parse(result.text)
  assert.equal(parsed.credential, '[redacted]')
  assert.deepEqual(Object.keys(parsed), ['credential', '[redacted]'])
})

test('streamed JSON fallback redacts unicode-escaped credentials', async context => {
  const key = 'sekret'
  const { config } = await fixture(context, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"choices":[{"message":{"content":"\\u0073ekret"},"finish_reason":"stop"}]}')
  })
  config.providers.cerebras.apiKey = key
  const frames = []
  await postAggregateStreamed({ config, providerId: 'cerebras', modelId: 'fixture', body: {},
    onData: frame => frames.push(JSON.parse(frame)) })
  const text = frames.map(frame => frame.choices?.[0]?.delta?.content ?? '').join('')
  assert.equal(text.includes(key), false)
})

test('SSE frames redact plain and unicode-escaped credentials', async context => {
  const key = 'sekret'
  const { config } = await fixture(context, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end([
      'data: {"choices":[{"delta":{"content":"sekret"},"finish_reason":null}]}',
      '',
      'data: {"choices":[{"delta":{"content":"\\u0073ekret"},"finish_reason":"stop"}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n'))
  })
  config.providers.cerebras.apiKey = key
  const frames = []
  await postAggregateStreamed({ config, providerId: 'cerebras', modelId: 'fixture', body: {},
    onData: frame => frames.push(frame) })
  assert.equal(frames.join('\n').includes(key), false)
  const contents = frames.flatMap(frame => {
    const parsed = JSON.parse(frame)
    return parsed.choices?.map(choice => choice.delta?.content).filter(value => value !== undefined) ?? []
  })
  assert.deepEqual(contents, ['[redacted]', '[redacted]'])
})

test('SSE redaction carries a split credential across delta frames', async context => {
  const key = 'sekret'
  const { config } = await fixture(context, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end([
      'data: {"choices":[{"delta":{"content":"sek"}}]}',
      '',
      'data: {"choices":[{"delta":{"content":"ret"}}]}',
      '',
      'data: [DONE]',
      '',
    ].join('\n'))
  })
  config.providers.cerebras.apiKey = key
  const frames = []
  await postAggregateStreamed({ config, providerId: 'cerebras', modelId: 'fixture', body: {}, onData: frame => frames.push(frame) })
  const text = frames.flatMap(frame => {
    const parsed = JSON.parse(frame)
    return parsed.choices?.map(choice => choice.delta?.content).filter(value => value !== undefined) ?? []
  }).join('')
  assert.equal(text.includes(key), false)
  assert.equal(text, 'sek[redacted]')
})

test('non-JSON SSE data cannot carry a bare credential', async context => {
  const key = 'sekret'
  const { config } = await fixture(context, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end('data: sekret\n\ndata: [DONE]\n\n')
  })
  config.providers.cerebras.apiKey = key
  const frames = []
  await postAggregateStreamed({ config, providerId: 'cerebras', modelId: 'fixture', body: {}, onData: frame => frames.push(frame) })
  assert.deepEqual(frames, ['[redacted]'])
})

test('SSE error envelopes are scrubbed before they become product failures', async context => {
  const key = 'sekret'
  const { config } = await fixture(context, (_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end('data: {"choices":[{"delta":{"content":"ok"}}]}\n\n'
      + `{"error":{"message":"${key}","type":"${key}"}}\n`)
  })
  config.providers.cerebras.apiKey = key
  await assert.rejects(postAggregateStreamed({ config, providerId: 'cerebras', modelId: 'fixture', body: {}, onData() {} }),
    error => {
      assert.equal(error.message.includes(key), false)
      assert.equal(JSON.stringify(error.details ?? {}).includes(key), false)
      return true
    })
})

test('transport failures redact credentials in their cause chain', async () => {
  const key = 'sekret'
  const failure = new Error(`outer ${key}`)
  failure.cause = new Error(`cause ${key}`)
  await assert.rejects(postCompatibleStreamed({
    url: 'https://fixture.invalid/v1', headers: {}, body: '', secret: key,
    fetch: async () => { throw failure }, onData() {},
  }), error => {
    assert.equal(error.message.includes(key), false)
    return true
  })
})

test('model discovery bounds and redacts listing values', async context => {
  const key = 'sekret'
  const { config } = await fixture(context, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: key }, { id: 'safe-model' }] }))
  })
  config.providers.cerebras.apiKey = key
  assert.deepEqual(await fetchProviderModels(config, 'cerebras'), ['[redacted]', 'safe-model'])
  const oversized = await fixture(context, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': AGGREGATE_JSON_MAX_BYTES + 1 })
    res.flushHeaders()
  })
  oversized.config.providers.cerebras.apiKey = key
  assert.equal(await fetchProviderModels(oversized.config, 'cerebras'), null)
})

test('malformed JSON tails retain redaction already performed in their prefix', async context => {
  const key = 'sekret'
  const malformed = '{"error":{"message":"\\u0073ekret"},"unfinished":"'
  for (const status of [200, 401, 500]) {
    const { config } = await fixture(context, (_req, res) => {
      res.writeHead(status, { 'content-type': 'application/json' })
      res.end(malformed)
    })
    config.providers.cerebras.apiKey = key
    for (const post of Object.values(posters)) {
      await assert.rejects(post({ config, providerId: 'cerebras', modelId: 'fixture' }), error => {
        assert.equal(error.message.includes(key), false)
        assert.equal(JSON.stringify(error).includes(key), false)
        return true
      })
    }
  }
})

test('JSON redaction leaves non-string tokens and non-matching escapes valid', async context => {
  const { config } = await fixture(context, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"embedding":[12345,0.5],"allowed":true,"value":null,"text":"\\u0073","line":"\\n0"}')
  })
  config.providers.cerebras.apiKey = '12345'
  const result = await posters.json({ config, providerId: 'cerebras', modelId: 'fixture-model' })
  assert.deepEqual(JSON.parse(result.text), {
    embedding: [12345, 0.5], allowed: true, value: null, text: 's', line: '\n0',
  })
})

test('streamed JSON fallback enforces its limit in UTF-8 bytes', { timeout: 30000 }, async context => {
  const overhead = Buffer.byteLength(JSON.stringify({ choices: [{ message: { content: '' }, finish_reason: 'stop' }] }))
  const content = 'é'.repeat(Math.ceil((AGGREGATE_JSON_MAX_BYTES - overhead) / 2) + 8)
  const body = JSON.stringify({ choices: [{ message: { content }, finish_reason: 'stop' }] })
  assert.ok(Buffer.byteLength(body) > AGGREGATE_JSON_MAX_BYTES)
  const { config } = await fixture(context, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(body)
  })
  await assert.rejects(postAggregateStreamed({ config, providerId: 'cerebras', modelId: 'fixture', body: {},
    timeoutMs: 10000, onData() {} }),
  fixedFailure(CODE.server, 'unexpected non-stream response exceeded the size limit', 502))
})

for (const key of ['12345', 'true', 'null']) {
  test(`testProvider preserves valid listing JSON when the key is ${key}`, async context => {
    const { config } = await fixture(context, (_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: [
        { id: 'model-a', limit: 12345 },
        { id: 'model-b', enabled: true },
        { id: 'model-c', parent: null },
      ] }))
    })
    config.providers.cerebras.apiKey = key
    const answer = await testProvider(config, 'cerebras')
    assert.equal(answer.ok, true, answer.message)
    assert.equal(answer.modelCount, 3)
  })
}

test('large malformed quoted text does not block the JSON endpoint', async context => {
  const { config } = await fixture(context, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"text":"' + '\\"'.repeat(64_000))
  })
  const started = Date.now()
  await assert.rejects(posters.json({ config, providerId: 'cerebras', modelId: 'fixture-model' }))
  assert.ok(Date.now() - started < 2_000)
})

test('host local JSON also removes its connection secret from successful output', async context => {
  const { baseUrl, config, seen } = await fixture(context, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': `secret=${apiKey}` })
    res.end(JSON.stringify({ echo: apiKey }))
  })
  attachHostLocalProvider(config, {
    credential: 'aggregate-host-local-fixture-credential',
    catalog: [{ modelId: 'local-model', kind: 'chat' }],
    withConnection: async (_model, work) => work({ baseUrl, headers: {}, secret: apiKey, modelId: 'engine-model' }),
  })
  const result = await posters.json({ config, providerId: 'ofm_local', modelId: 'local-model' })
  assert.deepEqual(JSON.parse(result.text), { echo: '[redacted]' })
  assert.equal(result.headers.has('set-cookie'), false)
  assert.equal(seen[0].body.model, 'engine-model')
})

test('JSON response limit accepts exactly 32 MiB', async context => {
  assert.equal(AGGREGATE_JSON_MAX_BYTES, 32 * 1024 * 1024)
  const { config } = await fixture(context, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': AGGREGATE_JSON_MAX_BYTES })
    res.end('"' + 'a'.repeat(AGGREGATE_JSON_MAX_BYTES - 2) + '"')
  })
  const result = await posters.json({ config, providerId: 'ollama', modelId: 'fixture-model', timeoutMs: 10000 })
  assert.equal(Buffer.byteLength(result.text), AGGREGATE_JSON_MAX_BYTES)
  assert.equal(result.text[0], '"')
  assert.equal(result.text.at(-1), '"')
})

for (const status of [200, 500]) {
  test(`chunked HTTP ${status} JSON exceeding 32 MiB is rejected and its reader cancelled`, { timeout: 15000 }, async context => {
    let closed
    const responseClosed = new Promise(resolve => { closed = resolve })
    const { config } = await fixture(context, async (_req, res) => {
      res.once('close', closed)
      res.writeHead(status, { 'content-type': 'application/json' })
      // Leave the response open: rejection must happen while reading, not at EOF.
      const chunk = Buffer.alloc(64 * 1024, 'a')
      for (let bytes = 0; bytes <= AGGREGATE_JSON_MAX_BYTES; bytes += chunk.length) {
        if (!res.write(chunk)) await once(res, 'drain')
      }
    })
    await assert.rejects(posters.json({ config, providerId: 'ollama', modelId: 'fixture-model', timeoutMs: 10000 }),
      fixedFailure(CODE.server, 'aggregate JSON response exceeded the size limit', 502))
    await responseClosed
  })
}

test('oversize Content-Length is rejected before the server supplies any body', { timeout: 5000 }, async context => {
  let closed
  const responseClosed = new Promise(resolve => { closed = resolve })
  const { config } = await fixture(context, (_req, res) => {
    res.once('close', closed)
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': AGGREGATE_JSON_MAX_BYTES + 1 })
    res.flushHeaders()
  })
  await assert.rejects(posters.json({ config, providerId: 'ollama', modelId: 'fixture-model' }),
    fixedFailure(CODE.server, 'aggregate JSON response exceeded the size limit', 502))
  await responseClosed
})

test('disabled aggregate rejects both posters before inspecting provider settings or authorization', async context => {
  const { config, seen } = await fixture(context)
  config.enabled = false
  Object.defineProperty(config, 'providers', { get() { assert.fail('disabled lane must not inspect providers') } })
  let authorizationReads = 0
  context.after(setNvidiaAccessReader(async () => { authorizationReads++; return null }))
  for (const post of Object.values(posters)) {
    for (const providerId of ['nvidia_nim', 'ollama', 'ofm_local', `unknown-${apiKey}`]) {
      await assert.rejects(post({ config, providerId, modelId: verifiedModel }),
        fixedFailure(CODE.client, 'the aggregate lane is switched off'))
    }
  }
  assert.equal(authorizationReads, 0)
  assert.equal(seen.length, 0)
})

test('both posters reject unverified NVIDIA models in parameters and bodies before dispatch', async context => {
  const { config, seen } = await fixture(context)
  let authorizationReads = 0
  context.after(setNvidiaAccessReader(async () => { authorizationReads++; return null }))
  const privateModel = `not-verified-${apiKey}`
  for (const post of Object.values(posters)) {
    for (const options of [
      { modelId: privateModel, body: { model: verifiedModel } },
      { body: { model: privateModel } },
      { body: JSON.stringify({ model: privateModel }) },
      { body: {} },
    ]) {
      await assert.rejects(post({ config, providerId: 'nvidia_nim', ...options }),
        fixedFailure(CODE.client, 'the NVIDIA model is not verified', 400))
    }
  }
  assert.equal(authorizationReads, 0)
  assert.equal(seen.length, 0)
})

test('both posters dispatch verified NVIDIA models and enforce the selected outbound model', async context => {
  const { config, seen } = await fixture(context)
  allowNvidia(context)
  for (const post of Object.values(posters)) {
    for (const options of [
      { modelId: verifiedModel, body: { model: 'unverified-body-model' } },
      { body: { model: verifiedModel } },
      { body: JSON.stringify({ model: verifiedModel }) },
    ]) {
      const result = await post({ config, providerId: ' nvidia_nim ', ...options })
      assert.equal(result.status, 200)
      assert.equal(seen.at(-1).body.model, verifiedModel)
      assert.equal(seen.at(-1).headers.authorization, `Bearer ${apiKey}`)
    }
  }
  assert.equal(seen.length, 6)
})

test('NVIDIA catalog filters overrides and cached discoveries and falls back to all verified models', () => {
  assert.equal(verifiedIds.length, 17)
  const configFor = setting => ({ enabled: true, providers: { nvidia_nim: { enabled: true, apiKey, ...setting } } })
  const embedding = buildAggregateCatalog(configFor({})).find(row => row.modelId === embeddingModel)
  assert.equal(embedding?.kind, 'embedding')
  assert.equal(buildAggregateCatalog(configFor({})).find(row => row.modelId === verifiedModel)?.kind, 'chat')
  for (const field of ['models', 'discovered']) {
    const filtered = buildAggregateCatalog(configFor({ [field]: ['not-verified', verifiedModel, verifiedModel, embeddingModel] }))
    assert.deepEqual(filtered.map(row => row.modelId), [verifiedModel, embeddingModel])
    assert.equal(filtered.every(row => row.source === (field === 'models' ? 'static' : 'discovered')), true)
    const fallback = buildAggregateCatalog(configFor({ [field]: ['not-verified'] }))
    assert.deepEqual(fallback.map(row => row.modelId), verifiedIds)
    assert.equal(fallback.every(row => row.source === 'static'), true)
  }
  const forgedManaged = buildAggregateCatalog(configFor({ managedLocal: {
    baseUrl: 'http://127.0.0.1:1234/v1', catalog: [{ modelId: 'not-verified', kind: 'chat' }],
  }, baseUrl: 'http://127.0.0.1:1234/v1' }))
  assert.deepEqual(forgedManaged.map(row => row.modelId), verifiedIds)
  assert.deepEqual(buildAggregateCatalog({ enabled: true, providers: { ollama: { enabled: true, models: ['custom-model'] } } })
    .map(row => row.modelId), ['custom-model'])
})

test('non-NVIDIA embedding names cannot borrow NVIDIA verification evidence', async context => {
  const responseText = JSON.stringify({ data: [{ embedding: new Array(2048).fill(0.25) }] })
  const { config, seen } = await fixture(context, (_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(responseText)
  })
  allowNvidia(context)
  const model = `ollama/${embeddingModel}`
  const verified = `nvidia_nim/${embeddingModel}`
  const forward = createEmbeddingsForward({ aggregate: () => config, catalog: () => [{ id: model }, { id: verified }] })
  const refused = await forward({ model, input: 'fixture input' })
  assert.equal(refused.status, 400)
  assert.equal(JSON.parse(refused.text).error.type, 'invalid_request_error')
  assert.equal(seen.length, 0)
  const accepted = await forward({ model: verified, input: 'fixture input' })
  assert.equal(accepted.status, 200)
  assert.equal(accepted.text, responseText)
  assert.equal(seen.length, 1)
  assert.equal(seen[0].url, '/v1/embeddings')
})
