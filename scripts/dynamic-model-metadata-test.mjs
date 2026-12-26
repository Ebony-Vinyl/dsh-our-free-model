import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { menuVectors } from '../packages/plugin-sdk/tests/model-menu-vectors.mjs'
import { assertContract } from '../packages/plugin-sdk/src/index.mjs'
import { normalizeModels } from '../src/plugin-platform/adapters/models.mjs'
import { modelFeatures, modelMetadata, listingRows } from '../src/model-metadata.js'
import { buildAggregateCatalog, discoverModels, currentMetadata } from '../src/aggregate.js'
import { buildEacCatalog, parseListing } from '../src/catalog.js'
import { FreeModelAdapter, ACCOUNT_CHANNEL_PROVIDERS, accountChannelCatalog, ROUTE_MAIN, assertC10Vision, c10VisionFor, C10_CLOUD_VISION } from '../src/adapter.js'
import { openAiMediaRows, publicModelRows } from '../src/core.js'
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

// A user-supplied API key's listing can declare vision in nested public
// fields. Keep the discovered capability consistent in DSH and /v1/models,
// without turning unknown models into confirmed vision models (#1405).
{
  const rows = [
    { id: 'modalities-model', modalities: { input: ['text', 'image/png'] }, context_length: 65536 },
    { id: 'architecture-model', architecture: { input_modalities: ['text', 'image'] }, context_length: 123456 },
    { id: 'explicit-text', input_modalities: ['text'], architecture: { input_modalities: ['text', 'image'] } },
    { id: 'unknown' },
    { id: 'malformed', modalities: { input: ['image/', 'image/  ', 'imagery'] } },
  ]
  const fixture = http.createServer((req, res) => res.end(JSON.stringify({ data: rows })))
  fixture.listen(0, '127.0.0.1')
  await once(fixture, 'listening')
  try {
    const setting = { enabled: true, apiKey: 'fixture-vision-key', baseUrl: 'http://127.0.0.1:' + fixture.address().port }
    const config = { enabled: true, providers: { cerebras: setting } }
    setting.modelMetadata = await discoverModels(config, 'cerebras', { force: true })
    assert.ok(setting.modelMetadata)
    const catalog = buildAggregateCatalog(config)
    assert.deepEqual(catalog.map(row => [row.modelId, row.vision, row.visionEvidence, row.contextWindow]), [
      ['modalities-model', true, true, 65536],
      ['architecture-model', true, true, 123456],
      ['explicit-text', false, false, undefined],
      ['unknown', false, null, undefined],
      ['malformed', false, null, undefined],
    ])
    const state = { catalog, membership: { [ROUTE_MAIN]: catalog.map(row => row.id) }, settings: { aggregate: config } }
    const adapter = new FreeModelAdapter({ state: () => state })
    assert.deepEqual((await adapter.listModels(ROUTE_MAIN)).map(row => row.inputModalities), [
      ['text', 'image'], ['text', 'image'], ['text'], ['text'], ['text'],
    ])
    const media = openAiMediaRows(publicModelRows(state), state, { describe: () => ({ speechModels: [], asrModels: [] }) })
    assert.deepEqual(media.map(row => row.x_ofm_capabilities), [
      ['chat', 'vision'], ['chat', 'vision'], ['chat'], ['chat'], ['chat'],
    ])
    for (const [index, entry] of catalog.entries()) {
      assert.deepEqual((await adapter.resolveModel(ROUTE_MAIN, entry.id)).inputModalities,
        (await adapter.listModels(ROUTE_MAIN))[index].inputModalities)
    }
  } finally { fixture.closeAllConnections(); fixture.close() }
}

// Modality parsing prefers explicit declarations, reads valid MIME subtypes
// case-insensitively, skips empty placeholders, and never promotes C10/EAC
// protected rows from an untrusted listing (#1405).
assert.deepEqual(modelMetadata({ id: 'mime', input_modalities: [' Text ', 'IMAGE/PNG', 'image/svg+xml', 'image/vnd.vendor_profile', 'image/', 'image/  ', 'imagery', 'application/pdf', null] }).inputModalities,
  ['text', 'image'])
assert.deepEqual(modelMetadata({ id: 'fallback', input_modalities: [], modalities: { input: ['', '  '] }, architecture: { input_modalities: ['text', 'image/webp'] } }).inputModalities,
  ['text', 'image'])
assert.deepEqual(modelMetadata({ id: 'explicit-nested-text', input_modalities: [], modalities: { input: ['text'] }, architecture: { input_modalities: ['text', 'image'] } }).inputModalities,
  ['text'])
assert.deepEqual(modelMetadata({ id: 'explicit', inputModalities: ['text', 'image'], input_modalities: ['text'], modalities: { input: ['image'] } }).inputModalities,
  ['text'])
assert.deepEqual(modelMetadata({ id: 'explicit-camel', inputModalities: ['text'], modalities: { input: ['image'] }, architecture: { input_modalities: ['image'] } }).inputModalities,
  ['text'])
assert.equal(modelMetadata({ id: 'only-invalid', input_modalities: ['image/', 'imagery'] }).inputModalities, undefined)

{
  const baseUrl = 'http://127.0.0.1:11434/v1'
  const managedLocal = {
    baseUrl,
    catalog: [
      { modelId: 'measured-text', kind: 'chat', scope: 'installed-local', capabilities: { vision: false } },
      { modelId: 'unmeasured', kind: 'chat', scope: 'installed-local', capabilities: { vision: null } },
    ],
  }
  // Simulate a persisted listing cache that claims image for managed models.
  const localSetting = {
    enabled: true, baseUrl, managedLocal,
    modelMetadata: { rows: [{ id: 'measured-text', inputModalities: ['text', 'image'] }, { id: 'unmeasured', inputModalities: ['text', 'image'] }] },
  }
  const localConfig = { enabled: true, providers: { ollama: localSetting } }
  const localCatalog = buildAggregateCatalog(localConfig)
  assert.deepEqual(localCatalog.map(row => [row.modelId, row.visionEvidence, row.vision, row.inputModalities]), [
    ['measured-text', false, false, undefined],
    ['unmeasured', null, false, undefined],
  ])
  const imageMessages = [{ role: 'user', content: [{ type: 'image', image_url: { url: 'data:image/png;base64,iVBORw0KGgo=' } }] }]
  for (const entry of localCatalog) {
    assert.notEqual(c10VisionFor(entry, localConfig), true)
    assert.throws(() => assertC10Vision(entry, { settings: { aggregate: localConfig }, catalog: localCatalog }, imageMessages),
      error => error.code === 'unsupported_vision')
  }
  const staticCatalog = buildAggregateCatalog({ enabled: true, providers: { '302ai': { enabled: true, apiKey: 'fixture-key' } } })
    .filter(entry => entry.modelId === 'gpt-6-sol')
  assert.equal(staticCatalog.length, 1)
  const staticState = { catalog: staticCatalog, membership: { [ROUTE_MAIN]: [staticCatalog[0].id] }, settings: { aggregate: {} } }
  const staticAdapter = new FreeModelAdapter({ state: () => staticState })
  assert.deepEqual((await staticAdapter.listModels(ROUTE_MAIN))[0].inputModalities, ['text', 'image'])
  assert.ok(openAiMediaRows(publicModelRows(staticState), staticState, { describe: () => ({ speechModels: [], asrModels: [] }) })[0]
    .x_ofm_capabilities.includes('vision'))
  // Non-C10 user-key rows are outside assertC10Vision's scope; the C10 cloud
  // target without trusted vision evidence remains blocked.
  const ordinaryVision = { id: 'cerebras/vision', channel: 'aggregate', providerId: 'cerebras', vision: true, visionEvidence: true }
  assert.equal(c10VisionFor(ordinaryVision, localConfig), null)
  assert.equal(assertC10Vision(ordinaryVision, { settings: { aggregate: localConfig }, catalog: [ordinaryVision] }, imageMessages), false)
  const unverifiedCloud = { id: C10_CLOUD_VISION, channel: 'aggregate', providerId: 'eac_models', vision: true, visionEvidence: false }
  assert.throws(() => assertC10Vision(unverifiedCloud, { settings: { aggregate: localConfig }, catalog: [unverifiedCloud] }, imageMessages),
    error => error.code === 'unsupported_vision')
}

// End-to-end offline dispatch: a discovered vision model on a user-key
// provider can actually send an image on the wire (#1405).
{
  let received
  const visionServer = http.createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    if (req.method === 'POST') {
      received = JSON.parse(body)
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      return res.end('data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
    }
    res.end(JSON.stringify({ data: [{ id: 'vision-model', modalities: { input: ['text', 'image/png'] } }] }))
  })
  visionServer.listen(0, '127.0.0.1')
  await once(visionServer, 'listening')
  try {
    const setting = { enabled: true, apiKey: 'fixture-vision-key', baseUrl: 'http://127.0.0.1:' + visionServer.address().port }
    const config = { enabled: true, providers: { cerebras: setting } }
    setting.modelMetadata = await discoverModels(config, 'cerebras', { force: true })
    const catalog = buildAggregateCatalog(config)
    const state = { catalog, membership: { [ROUTE_MAIN]: catalog.map(row => row.id) }, settings: { aggregate: config } }
    const adapter = new FreeModelAdapter({ state: () => state })
    for await (const chunk of adapter.stream({
      provider: ROUTE_MAIN, model: catalog[0].id, sessionId: 'modality-fixture',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'describe' },
        { type: 'image', attachment: { attachmentId: 'img-1', url: 'data:image/png;base64,iVBORw0KGgo=' } }] }],
    })) {
      if (chunk.type === 'error') throw chunk.error
    }
    assert.ok(JSON.stringify(received?.messages).includes('image_url'), JSON.stringify(received?.messages))
  } finally { visionServer.closeAllConnections(); visionServer.close() }
}

// The picker reports capacity. DSH only applies the smaller request default
// when the caller has not specified a limit. Unknown capacity stays unset.
{
  const catalog = [
    { id: 'legacy', maxOutput: 65536 },
    { id: 'aggregate/large', channel: 'aggregate', declaredMetadata: true, maxOutput: 65536 },
    { id: 'aggregate/small', channel: 'aggregate', declaredMetadata: true, maxOutput: 1024 },
    { id: 'aggregate/unknown', channel: 'aggregate', declaredMetadata: true },
  ]
  const state = { catalog, membership: { test: catalog.map(row => row.id) }, settings: { defaultMaxTokens: 4096 } }
  const adapter = new FreeModelAdapter({ state: () => state })
  assert.deepEqual((await adapter.listModels('test')).map(row => row.maxOutput), [65536, 65536, 1024, undefined])
  const defaults = async () => Promise.all(catalog.map(async row => (await adapter.resolveModel('test', row.id)).defaultMaxTokens))
  assert.deepEqual(await defaults(), [4096, 4096, 1024, undefined])
  delete state.settings.defaultMaxTokens
  assert.deepEqual(await defaults(), [32768, undefined, undefined, undefined])
  // #1390: DSH rejects even image-capable models if context is present without a positive window.
  for (const contextWindow of [undefined, null, 0, -1, 1.5, NaN]) {
    catalog.push({ id: 'vision', name: 'Vision', declaredMetadata: true, vision: true, contextWindow })
    const resolved = await adapter.resolveModel('test', 'vision')
    assert.equal(resolved.context, undefined)
    assert.deepEqual(resolved.inputModalities, ['text', 'image'])
    catalog.pop()
  }
  assert.equal((await adapter.resolveModel('test', 'missing')).context, undefined)
}

// Neither the subscription nor the account bridge should manufacture a token
// limit for an unknown model. Check before JSON serialization can hide NaN as null.
{
  const sent = []
  const runtime = {
    catalog: () => ACCOUNT_CHANNEL_PROVIDERS.map(provider => ({ id: provider + '/unknown' })),
    async complete(request, emit) {
      sent.push(request.maxTokens)
      emit({ type: 'text-delta', text: 'ok' })
      emit({ type: 'finish', reason: { kind: 'stop' } })
    },
  }
  const adapter = new FreeModelAdapter({ accountChannelRuntime: runtime, subscriptionRuntime: runtime })
  const entries = [...accountChannelCatalog(runtime), { id: 'subscription:fixture', channel: 'subscription' }]
  assert.equal(entries.length, ACCOUNT_CHANNEL_PROVIDERS.length + 1)
  for (const entry of entries) {
    for (const maxTokens of [undefined, 1234]) {
      const stream = adapter.runSingle({ messages: [], maxTokens }, entry, { settings: { defaultMaxTokens: 512 } })
      for await (const chunk of stream) assert.notEqual(chunk.type, 'error')
      assert.deepEqual(sent.splice(0), [maxTokens])
    }
  }
}
