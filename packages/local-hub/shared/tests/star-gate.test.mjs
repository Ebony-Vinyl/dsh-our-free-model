import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { buildAggregateCatalog, postAggregateJson, postAggregateStreamed, setNvidiaAccessReader } from '../../../../src/aggregate.js'
import { forwardFailure, STAR_REQUIRED_MESSAGE } from '../../../../src/http.js'
import { createEmbeddingsForward } from '../../../standalone/embeddings-forward.mjs'
import { createNvidiaHostPorts } from '../nvidia-ports.mjs'

const freshStatus = (patch = {}) => ({ available: true, mode: 'worker', authorized: true, starred: true, checkedAt: Date.now(), ...patch })
const nvidiaConfig = baseUrl => ({ enabled: true, providers: { nvidia_nim: { enabled: true, apiKey: 'fixture-' + 'key', baseUrl } } })
const embedding = new Array(2048).fill(0.25)

async function provider() {
  const seen = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    seen.push({ path: request.url, body })
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(request.url.endsWith('/embeddings')
      ? JSON.stringify({ data: [{ embedding }] })
      : JSON.stringify({ model: body.model, choices: [{ message: { content: 'fixture answer' }, finish_reason: 'stop' }] }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    seen,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }),
  }
}

test('the public Star error uses the fixed bilingual message, not the provider detail', () => {
  for (const code of ['STAR_REQUIRED', 'star_required']) {
    const response = forwardFailure({ failure: { code, status: 403, message: 'private-token-fixture' } })
    assert.deepEqual(response, {
      status: 403, error: { message: STAR_REQUIRED_MESSAGE, type: 'permission_error', code: 'star_required' }, retryAfterMs: undefined, classified: true,
    })
    assert.match(response.error.message, /GitHub Star/)
    assert.match(response.error.message, /验证/)
    assert.doesNotMatch(response.error.message, /private-token-fixture/)
  }
})

test('NVIDIA star gate blocks each entry before upstream, allows fresh starred users, and caches checks', async t => {
  const upstream = await provider()
  t.after(async () => {
    setNvidiaAccessReader(null)
    await upstream.close()
  })

  const config = nvidiaConfig(upstream.baseUrl)
  const catalog = buildAggregateCatalog(config)
  const embeddings = createEmbeddingsForward({ aggregate: () => config, catalog: () => catalog })
  const embeddingBody = { model: 'nvidia_nim/nvidia/nemotron-3.5-embed-1b', input: ['sample'] }
  const messages = [{ role: 'user', content: 'sample' }]
  const deny = error => error?.code === 'STAR_REQUIRED' && error.status === 403
    && error.message === 'Sign in to EAC and star the OFM repository on GitHub to use NVIDIA NIM.'
    && !error.message.includes('private-login-fixture') && !error.message.includes('private-token-fixture')

  setNvidiaAccessReader(null)
  await assert.rejects(() => postAggregateJson({ config, providerId: 'nvidia_nim', modelId: 'nvidia/nemotron-3.5-lightning-30b-a3b',
    path: '/chat/completions', body: { messages } }), deny)
  await assert.rejects(() => postAggregateStreamed({ config, providerId: 'nvidia_nim', modelId: 'nvidia/nemotron-3.5-lightning-30b-a3b',
    body: { messages }, onData() {} }), deny)
  await assert.rejects(() => embeddings(embeddingBody), deny)
  assert.equal(upstream.seen.length, 0, 'missing access reader must fail before any NVIDIA request')

  setNvidiaAccessReader(() => ({ available: true, mode: 'worker', authorized: true, checkedAt: Date.now() }))
  await assert.rejects(() => embeddings(embeddingBody), deny)
  setNvidiaAccessReader(() => ({ available: false, mode: null, authorized: true, starred: true, checkedAt: Date.now() }))
  await assert.rejects(() => embeddings(embeddingBody), deny)
  setNvidiaAccessReader(async () => { throw new Error('private-token-fixture gateway failure') })
  await assert.rejects(() => embeddings(embeddingBody), deny)
  setNvidiaAccessReader(() => freshStatus({ authorized: false, starred: true }))
  await assert.rejects(() => postAggregateStreamed({ config, providerId: 'nvidia_nim', modelId: 'nvidia/nemotron-3.5-lightning-30b-a3b',
    body: { messages }, onData() {} }), deny)
  assert.equal(upstream.seen.length, 0, 'missing star state, missing lane and gateway failure all fail closed')

  let statusCalls = 0
  setNvidiaAccessReader(async () => {
    statusCalls += 1
    return freshStatus({ authorized: false, starred: false, login: 'private-login-fixture', token: ['private', 'token', 'fixture'].join('-') })
  })
  await assert.rejects(() => embeddings(embeddingBody), deny)
  assert.equal(upstream.seen.length, 0, 'embeddings are blocked before upstream')

  const ports = createNvidiaHostPorts({ aggregate: () => config, access: async () => {
    statusCalls += 1
    return freshStatus({ authorized: false, starred: false, login: 'private-login-fixture' })
  } })
  for (const [name, operation] of [
    ['router', () => ports.classifyDifficulty({ prompt: 'route this request' })],
    ['review', () => ports.judge({ prompt: 'review this answer' })],
    ['guard', () => ports.classify({ text: 'safe text' })],
    ['research', () => ports.summarize({ question: 'what happened?', passages: [{ citationIndex: 1, text: 'source' }] })],
    ['vision', () => ports.describe({ images: [{ imageBase64: 'AAAA', mime: 'image/png' }], prompt: 'describe this' })],
    ['retrieval', () => ports.embed({ texts: ['retrieve this'] })],
  ]) {
    await assert.rejects(operation, error => error?.code === 'LH_FORBIDDEN' && error.status === 403
      && error.details?.reason === 'NVIDIA_NIM_STAR_REQUIRED', name)
  }
  assert.equal(upstream.seen.length, 0, 'Local Hub NVIDIA host operations are blocked before upstream')

  let concurrentStatusCalls = 0
  setNvidiaAccessReader(async () => {
    concurrentStatusCalls += 1
    await new Promise(resolve => setTimeout(resolve, 30))
    return freshStatus({ authorized: false, starred: false })
  })
  const blocked = await Promise.allSettled(Array.from({ length: 8 }, () => postAggregateJson({ config, providerId: 'nvidia_nim',
    modelId: 'nvidia/nemotron-3.5-lightning-30b-a3b', path: '/chat/completions', body: { messages } })))
  assert.ok(blocked.every(result => result.status === 'rejected' && deny(result.reason)))
  assert.equal(concurrentStatusCalls, 1, 'concurrent requests share one EAC status read')
  await assert.rejects(() => postAggregateJson({ config, providerId: 'nvidia_nim', modelId: 'nvidia/nemotron-3.5-lightning-30b-a3b',
    path: '/chat/completions', body: { messages } }), deny)
  assert.equal(concurrentStatusCalls, 1, 'failed status verdict is briefly cached')
  await new Promise(resolve => setTimeout(resolve, 2_050))
  await assert.rejects(() => postAggregateJson({ config, providerId: 'nvidia_nim', modelId: 'nvidia/nemotron-3.5-lightning-30b-a3b',
    path: '/chat/completions', body: { messages } }), deny)
  assert.equal(concurrentStatusCalls, 2, 'failed status cache expires quickly')

  let allowedStatusCalls = 0
  setNvidiaAccessReader(async () => {
    allowedStatusCalls += 1
    return freshStatus({ login: 'private-login-fixture', token: ['private', 'token', 'fixture'].join('-') })
  })
  const allowed = await Promise.all(Array.from({ length: 4 }, () => postAggregateJson({ config, providerId: 'nvidia_nim',
    modelId: 'nvidia/nemotron-3.5-lightning-30b-a3b', path: '/chat/completions', body: { messages } })))
  assert.equal(allowed.length, 4)
  assert.equal(allowedStatusCalls, 1, 'concurrent authorized requests share one EAC status read')
  assert.equal(upstream.seen.length, 4)
  const streamFrames = []
  await postAggregateStreamed({ config, providerId: 'nvidia_nim', modelId: 'nvidia/nemotron-3.5-lightning-30b-a3b',
    body: { messages }, onData: frame => streamFrames.push(frame) })
  assert.ok(streamFrames.length > 0, 'fresh authorized EAC status allows streamed chat')
  const embedded = await embeddings(embeddingBody)
  assert.equal(embedded.status, 200)
  assert.equal(JSON.parse(embedded.text).data[0].embedding.length, 2048)
  assert.deepEqual(JSON.parse(embedded.text).data[0].embedding, embedding)
  assert.equal(allowedStatusCalls, 1, 'successful status verdict is cached for aggregate calls')

  setNvidiaAccessReader(null)
  const otherProviderConfig = { enabled: true, providers: { cerebras: { enabled: true, apiKey: 'fixture-' + 'key', baseUrl: upstream.baseUrl } } }
  const otherProviderResult = await postAggregateJson({ config: otherProviderConfig, providerId: 'cerebras', modelId: 'gpt-oss-120b',
    path: '/chat/completions', body: { messages } })
  assert.equal(otherProviderResult.status, 200)
  assert.equal(upstream.seen.length, 7, 'non-NVIDIA aggregate provider is unaffected')

  const staleRelease = setNvidiaAccessReader(() => freshStatus({ checkedAt: Date.now() - 31_000 }))
  await assert.rejects(() => postAggregateJson({ config, providerId: 'nvidia_nim', modelId: 'nvidia/nemotron-3.5-lightning-30b-a3b',
    path: '/chat/completions', body: { messages } }), deny)
  staleRelease()
})
