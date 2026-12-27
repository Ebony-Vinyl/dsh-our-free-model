import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import test from 'node:test'
import { buildAggregateCatalog, fetchProviderModels, postAggregateJson, postAggregateStreamed, resolveProvider, testProvider } from '../src/aggregate.js'
import { createEacMultimodal } from '../src/multimodal.js'
import { structuredHost } from '../packages/local-hub/structured/hosted.mjs'
import { createEacAudioPort } from '../packages/local-hub/shared/providers.mjs'
import { createEmbeddingsForward } from '../src/embeddings-forward.js'
import { startForwardServer } from '../src/forward.js'

const code = 'eac_service_unavailable'
const message = 'EAC 模型服务升级中，暂时不可用'
const unavailable = error => error.code === code && (error.status ?? error.statusCode) === 503
const modelId = 'eac/nemotron-3.5-lightning-30b-a3b'
const publicId = 'eac_models/' + modelId

test('a saved key and base URL never reactivate the paused provider, even when verified', async t => {
  let hits = 0
  const server = createServer((_req, res) => { hits++; res.end('{}') })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  t.after(() => { server.closeAllConnections(); server.close() })
  const baseUrl = 'http://127.0.0.1:' + server.address().port + '/v1'
  const config = { enabled: true, providers: { eac_models: { enabled: true, baseUrl, apiKey: 'local-only' } } }
  const access = async () => { hits++; return { available: true, authorized: true, starred: true, mode: 'worker', checkedAt: Date.now() } }
  const args = { providerId: 'eac_models', modelId, access, config, body: { model: modelId }, path: '/chat/completions' }
  assert.deepEqual(buildAggregateCatalog(config), [])
  assert.throws(() => resolveProvider(config, args.providerId), unavailable)
  for (const post of [postAggregateJson, postAggregateStreamed]) await assert.rejects(post(args), unavailable)
  await assert.rejects(fetchProviderModels(config, args.providerId), unavailable)
  await assert.rejects(testProvider(config, args.providerId), unavailable)
  const embeddings = createEmbeddingsForward({ aggregate: () => config, catalog: () => [], access })
  await assert.rejects(embeddings({ model: publicId, input: 'test' }, {}), unavailable)
  const audio = createEacMultimodal({ readAggregate: () => config, access, fetch: async () => { hits++ } })
  const view = audio.describe()
  assert.equal(view.error.code, code)
  assert.deepEqual([view.speechModels, view.asrModels], [[], []])
  assert.ok(!JSON.stringify(view).includes('local-only'))
  const port = createEacAudioPort(audio)
  for (const run of [audio.probe, audio.speech, audio.transcribe, port.listVoices, port.synthesize, port.transcribe]) {
    await assert.rejects(async () => run({}), unavailable)
  }
  const host = structuredHost({ eacAggregate: () => config, eacAccess: access })
  await assert.rejects(host.invoke({ model: 'kumo-tabular', task: {} }, { signal: new AbortController().signal }), unavailable)
  assert.equal(hits, 0)
})

test('paused requests return a fixed 503 before model lookup, streaming, retries or fallback', async t => {
  let hits = 0
  const listener = await startForwardServer({
    config: () => ({ host: '127.0.0.1', port: 0, key: 'fixture', enabled: true }),
    modelRows: () => [],
    media: { combos: () => [
      { id: 'combo:inner', models: [publicId, 'other'] },
      { id: 'combo:outer', models: ['combo:inner', 'other'] },
    ] },
    complete: async () => { hits++ },
    embeddings: async () => { hits++ },
  })
  t.after(() => listener.close())
  for (const [path, request] of [
    ['chat/completions', { messages: [{ role: 'user', content: 'fixture' }], stream: true }],
    ['responses', { input: 'fixture' }],
    ['responses', { input: 'fixture', stream: true, model: 'combo:outer' }],
    ['chat/completions', { messages: [{ role: 'user', content: 'fixture' }], stream: true, model: 'combo:inner' }],
    ['messages', { messages: [{ role: 'user', content: 'fixture' }], max_tokens: 25, stream: true }],
    ['embeddings', { input: 'fixture' }],
  ]) {
    const response = await fetch('http://127.0.0.1:' + listener.port + '/v1/' + path, { method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer fixture' },
      body: JSON.stringify({ model: publicId, ...request }) })
    assert.equal(response.status, 503)
    assert.equal(response.headers.get('retry-after'), null)
    const { error } = await response.json()
    assert.equal(error.code, code)
    assert.equal(error.message, message)
  }
  assert.equal(hits, 0)
})

