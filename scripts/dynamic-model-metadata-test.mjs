import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { menuVectors } from '../packages/plugin-sdk/tests/model-menu-vectors.mjs'
import { assertContract } from '../packages/plugin-sdk/src/index.mjs'
import { normalizeModels } from '../src/plugin-platform/adapters/models.mjs'
import { modelFeatures, modelMetadata, listingRows } from '../src/model-metadata.js'
import { buildAggregateCatalog, discoverModels, currentMetadata } from '../src/aggregate.js'
import { buildEacCatalog, parseListing } from '../src/catalog.js'
import { FreeModelAdapter } from '../src/adapter.js'
import { effortPatchFor, budgetFor } from '../src/effort.js'

const manifest = { models: menuVectors }
const descriptors = normalizeModels(manifest, { providerId: 'fixture' })
for (const [i, descriptor] of descriptors.entries()) {
  assertContract('ModelDescriptor', descriptor)
  assert.deepEqual(descriptor.extensions, modelFeatures(modelMetadata(menuVectors[i])))
}
assert.throws(() => assertContract('ModelDescriptor', { ...descriptors[0], efforts: ['high'] }))
assert.deepEqual(descriptors[0].extensions, { reasoning: true, maxContextWindow: 1048576, efforts: ['low','high','max'], effortDefault: 'low' })
assert.deepEqual(descriptors[0].inputModalities, ['text','image'])
assert.equal(descriptors[0].maxOutput, null)
for (const key of ['max_output_tokens','max_output','max_completion_tokens']) assert.equal(modelMetadata({ id: 'id', [key]: 7 }).maxOutput, 7)
for (const p of [['x'], { models: ['x'] }, { data: ['x'] }, { data: { models: ['x'] } }]) assert.deepEqual(listingRows(p), ['x'])
const [sealed] = buildEacCatalog(parseListing(manifest))
assert.equal(sealed.maxOutput, undefined)
assert.equal(sealed.contextWindow, 262144)
assert.deepEqual(sealed.efforts, ['low','high','max'])

let count = 0, status = 200, plain = ['fixture','new'], wire
const server = http.createServer(async (req, res) => {
  count++
  if (req.method === 'POST') {
    let body = ''
    for await (const chunk of req) body += chunk
    wire = JSON.parse(body)
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    return res.end('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  }
  if (req.url === '/models') return res.end(JSON.stringify({ data: plain }))
  assert.equal(req.url, '/models?format=codex')
  if (status === 304) assert.equal(req.headers['if-none-match'], '"v1"')
  res.writeHead(status, { etag: '"v1"' })
  res.end(status === 201 ? 'invalid' : JSON.stringify(manifest))
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
try {
  const provider = { enabled: true, apiKey: 'fixture-only-key', baseUrl: 'http://127.0.0.1:' + server.address().port, discovered: ['old'] }
  const config = { enabled: true, providers: { cerebras: provider } }
  const discover = (force = true) => discoverModels(config, 'cerebras', { force })
  assert.equal(buildAggregateCatalog(config)[0].modelId, 'old')
  const [snapshot] = await Promise.all([discover(), discover()])
  assert.ok(snapshot)
  assert.ok(!JSON.stringify(snapshot).includes(provider.apiKey))
  provider.modelMetadata = JSON.parse(JSON.stringify(snapshot))
  await discover(false)
  assert.equal(count, 1)
  status = 304
  assert.deepEqual((await discover()).rows, snapshot.rows)
  for (const key of ['apiKey','baseUrl','accountId']) assert.equal(currentMetadata('cerebras', { ...provider, [key]: 'other' }), undefined)
  assert.equal(currentMetadata('other', provider), undefined)
  const catalog = buildAggregateCatalog(config)
  const [row, simple, optional, always] = catalog
  assert.equal(row.contextWindow, 262144)
  assert.equal(row.maxOutput, undefined)
  assert.equal(row.effortDefault, 'low')
  assert.equal(always.effortDefault, undefined)
  assert.deepEqual(always.efforts, ['high'])
  assert.equal(effortPatchFor('unknown', row), null)
  assert.equal(effortPatchFor('high', simple), null)
  assert.equal(budgetFor('balanced', row, undefined, 32768), undefined)
  const state = { catalog, membership: { test: catalog.map(r => r.id) }, settings: { aggregate: config } }
  const adapter = new FreeModelAdapter({ state: () => state, recordUsage() {} })
  assert.deepEqual((await adapter.listModels('test'))[0].efforts, row.efforts)
  assert.equal((await adapter.resolveModel('test', row.id)).reasoning.defaultEffort, 'low')
  for (const [entry, level, expected] of [[row,'max','max'], [optional,'disabled','none'], [simple,'high',undefined], [row,'balanced',undefined]]) {
    wire = null
    for await (const chunk of adapter.runSingle({ messages: [{ role: 'user', content: 'test' }], reasoningEffort: level }, entry, state)) {
      if (chunk.type === 'error') throw chunk.error
    }
    assert.equal(wire.reasoning_effort, expected)
    assert.ok(!('max_tokens' in wire))
  }
  for (status of [404,422,201]) {
    const fallback = await discover()
    assert.deepEqual(fallback.rows, [snapshot.rows[0], { id: 'new' }])
  }
  plain = []
  assert.deepEqual((await discover()).rows, [])
  status = 503
  assert.equal(await discover(), null)
  const before = count
  assert.equal(await discover(), null)
  assert.equal(count, before)
  assert.deepEqual(currentMetadata('cerebras', provider).rows, snapshot.rows)
} finally { server.closeAllConnections(); server.close() }
