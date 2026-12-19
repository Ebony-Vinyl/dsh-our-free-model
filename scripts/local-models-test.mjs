import assert from 'node:assert/strict'
import http from 'node:http'
import { tmpdir } from 'node:os'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { FreeModelAdapter, ROUTE_MAIN } from '../src/adapter.js'
import { buildAggregateCatalog, postAggregateStreamed, resolveProvider, setEacAccessReader } from '../src/aggregate.js'
import { buildComboCatalog, normalizeCombos } from '../src/combos.js'
import { startEgressRelay } from '../src/egress.js'
import { createLocalModels, localDirectFetch, normalizeLocalBaseUrl } from '../src/local-models.js'
import { createProviderManagement } from '../packages/standalone/providers.mjs'
import { chatFrames } from './lib/fake-kernel.mjs'

setEacAccessReader(async () => ({ available: true, mode: 'worker', authorized: true, starred: true, checkedAt: Date.now() }))

const visionId = 'demo-vision:4b'
const lmId = 'fixture/eyes-4b'
const llamaId = 'demo-router-vision'
const sse = delta => 'data: ' + JSON.stringify({ choices: [{ index: 0, delta }] }) + '\n\n'
const matches = code => error => error.code === code

function reply(res, body, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json' })
  res.end(JSON.stringify(body))
}

function ollamaTags(model = visionId) {
  return { models: [{ model, size: 2986344448, details: { parameter_size: '4.0B', quantization_level: 'Q4_K_M' } }] }
}
function ollamaRunning(model = visionId) {
  return { models: [{ model, size: 3221225472, size_vram: 0 }] }
}
function lmModels(ids, model = lmId) {
  return { models: [{
    key: model, display_name: 'Eyes 4B', type: 'llm', size_bytes: 3012435968, params_string: '4B',
    quantization: { name: 'Q4_K_M' }, capabilities: { vision: true },
    ...(ids ? { loaded_instances: ids.map(id => ({ id, config: { offload_kv_cache_to_gpu: true } })) } : {}),
  }] }
}
function compatible(...ids) {
  return { object: 'list', data: ids.map(id => ({ object: 'model', id })) }
}
function llamaModels(state) {
  return { data: [{ id: llamaId, status: { value: state }, architecture: { input_modalities: ['text', 'image'] } }] }
}
function answersOllama(fixture, { tags = ollamaTags(), ps = ollamaRunning(), prefix = '/ollama' } = {}) {
  fixture.routes.set('GET ' + prefix + '/api/tags', tags)
  fixture.routes.set('GET ' + prefix + '/api/ps', ps)
  fixture.routes.set('POST ' + prefix + '/api/show', { capabilities: ['completion', 'vision'] })
}

async function fixture(t) {
  const requests = []
  const routes = new Map()
  const server = http.createServer(async (req, res) => {
    const chunks = []
    try { for await (const chunk of req) chunks.push(chunk) } catch { return }
    const key = req.method + ' ' + req.url
    const text = Buffer.concat(chunks).toString()
    const row = { key, body: text ? JSON.parse(text) : null, headers: req.headers }
    requests.push(row)
    const answer = routes.get(key)
    if (typeof answer === 'function') await answer(res, row)
    else if (answer) reply(res, answer)
    else reply(res, { error: 'fixture route not found' }, 404)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  })
  const base = 'http://127.0.0.1:' + server.address().port
  const defaultBaseUrls = Object.fromEntries(['ollama', 'lmstudio', 'llamacpp'].map(id => [id, base + '/' + id]))
  return { base, defaultBaseUrls, routes, requests }
}

function setup(fixture, { initial = { enabled: true, providers: {} }, benchmark } = {}) {
  let settings = { aggregate: initial }
  let failWrite = false
  let writes = 0
  const readAggregate = () => settings.aggregate
  const persist = patch => {
    if (failWrite) throw Object.assign(new Error('fixture write failed'), { code: 'settings_write_failed' })
    settings = { ...settings, ...patch }
    writes++
  }
  const commitAggregate = (expected, next) => {
    if (readAggregate() !== expected) return false
    persist({ aggregate: next })
    return true
  }
  const start = () => createLocalModels({ readAggregate, commitAggregate, defaultBaseUrls: fixture.defaultBaseUrls, benchmark })
  const local = start()
  const providerManagement = createProviderManagement({
    stores: { settings: { get: () => settings } }, runtime: { syncAggregateCatalog() {} }, persist, localModels: local,
  })
  return {
    local, providerManagement, start, readAggregate, persist, writes: () => writes,
    failWrite: value => { failWrite = value },
  }
}
const byId = (view, id = 'ollama') => view.providers.find(provider => provider.id === id)
const keys = fixture => fixture.requests.map(call => call.key)
const enable = (local, providerId = 'ollama') => local.configure({ providerId, enabled: true })
const refresh = (local, providerId = 'ollama') => local.refresh({ providerId })
const ollamaAction = { providerId: 'ollama', modelId: visionId }
const first = view => byId(view).models[0]

test('ordinary IPv4 and IPv6 loopback/private addresses normalize and keep a proxy prefix', () => {
  for (const [raw, expected] of [
    ['HTTP://localhost:11434/team/v1/', 'http://127.0.0.1:11434/team/v1'],
    ['http://127.4.5.6', 'http://127.4.5.6/v1'],
    ['https://192.168.7.8:8443/prefix', 'https://192.168.7.8:8443/prefix/v1'],
    ['http://10.0.0.1', 'http://10.0.0.1/v1'],
    ['http://172.31.0.0', 'http://172.31.0.0/v1'],
    ['http://[0:0:0:0:0:0:0:1]:1234', 'http://[::1]:1234/v1'],
    ['https://[FD12::1]/local', 'https://[fd12::1]/local/v1'],
    ['http://[fc00::1]', 'http://[fc00::1]/v1'],
  ]) assert.equal(normalizeLocalBaseUrl(raw), expected)
})

test('reject public addresses, ambiguous syntax, credentials, encoded paths and unapproved private ranges before dialing', async () => {
  for (const raw of [
    'http://8.8.8.8', 'http://0.0.0.0', 'http://172.32.0.1', 'http://100.64.1.1',
    'http://169.254.169.254', 'http://[fe80::1]', 'http://[::ffff:127.0.0.1]', 'http://[2001:db8::1]',
    'http://runner.lan', 'http://localhost.', 'http://127.0.0.1.', 'http://127.1', 'http://2130706433',
    'http://0x7f000001', 'http://0177.0.0.1', 'http://127.0.000.1', 'http://%31%32%37.0.0.1',
    'http://u:p@localhost', 'http://@localhost', 'http://localhost?', 'http://localhost#',
    'http://localhost/%2fapi', 'http://localhost/a/../api', 'http://localhost/a//b',
    'http:\\\\localhost', 'http://local\thost', 'ftp://localhost', 'http://localhost:65536',
  ]) assert.throws(() => normalizeLocalBaseUrl(raw), matches('invalid_local_address'), raw)
  await assert.rejects(localDirectFetch('http://8.8.8.8/v1/models', {}), matches('invalid_local_address'))
})

test('GET is cached and probes the fixed three presets in parallel without discovering or writing other addresses', async t => {
  const f = await fixture(t)
  answersOllama(f)
  f.routes.set('GET /lmstudio/api/v1/models', { models: [] })
  f.routes.set('GET /llamacpp/health', { status: 'ok' })
  f.routes.set('GET /llamacpp/v1/models', compatible())
  const { local, writes } = setup(f)
  const productionPreset = createLocalModels({ readAggregate: () => ({}), commitAggregate: () => false })
  assert.deepEqual(productionPreset.snapshot().providers.map(row => row.baseUrl), [
    'http://127.0.0.1:11434/v1', 'http://127.0.0.1:1234/v1', 'http://127.0.0.1:8080/v1',
  ])
  assert.deepEqual(local.snapshot().providers.map(row => row.status), ['unchecked', 'unchecked', 'unchecked'])
  assert.deepEqual(keys(f), [])
  const view = await local.refresh({})
  assert.deepEqual(view.providers.map(row => [row.id, row.status, row.models.length]), [
    ['ollama', 'online', 1], ['lmstudio', 'online', 0], ['llamacpp', 'online', 0],
  ])
  assert.equal(writes(), 0)
  assert.equal(first(view).operations.select, false)
  assert.equal(first(view).operations.unload, false)
  const calls = keys(f)
  assert.equal(calls.length, 7)
  assert.ok(calls.indexOf('GET /lmstudio/api/v1/models') < calls.indexOf('POST /ollama/api/show'))
  assert.deepEqual(local.snapshot(), view)
  assert.deepEqual(keys(f), calls)
})

test('Ollama merges exact labels, keeps VRAM zero distinct from unknown, and verifies unload without clearing the selected default', async t => {
  const f = await fixture(t)
  const tags = ollamaTags()
  tags.models.push(
    { model: 'demo-vision:other', digest: 'same', size: 20, capabilities: ['completion'] },
    { model: 'remote:cloud', remote_host: 'fixture.invalid', capabilities: ['completion', 'vision'] },
    { model: 'demo-embed', capabilities: ['embedding'] },
  )
  const ps = ollamaRunning()
  ps.models.push({ model: 'demo-vision:other', digest: 'same', size: 22 })
  answersOllama(f, { tags, ps })
  f.routes.set('POST /ollama/api/generate', (res) => {
    ps.models.shift()
    reply(res, { done: true, done_reason: 'unload' })
  })
  const { local, readAggregate } = setup(f)
  await refresh(local)
  const enabled = await enable(local)
  assert.equal(first(enabled).capabilities.vision, true)
  assert.equal(first(enabled).runtime.vramBytes, 0)
  assert.equal(first(enabled).runtime.residentBytes, 3221225472)
  assert.equal(first(enabled).metadata.sizeBytes, 2986344448)
  assert.equal(byId(enabled).models[1].runtime.vramBytes, null)
  assert.equal(byId(enabled).models[1].capabilities.vision, false)
  assert.equal(byId(enabled).models[2].scope, 'remote')
  assert.equal(byId(enabled).models[3].kind, 'embedding')
  assert.deepEqual(buildAggregateCatalog(readAggregate()).map(row => [row.id, row.visionEvidence, row.c10Local]), [
    ['ollama/' + visionId, true, true], ['ollama/demo-vision:other', false, true],
  ])
  await local.select(ollamaAction)
  assert.equal(keys(f).filter(key => key === 'POST /ollama/api/generate').length, 0)
  const result = await local.unload(ollamaAction)
  assert.equal(result.outcome, 'unloaded')
  assert.equal(result.provider.models[0].runtime.state, 'unloaded')
  assert.equal(result.provider.models[0].runtime.residentBytes, null)
  assert.equal(result.provider.models[0].metadata.sizeBytes, 2986344448)
  assert.equal(result.provider.defaultModelId, 'ollama/' + visionId)
  assert.deepEqual(f.requests.find(row => row.key === 'POST /ollama/api/generate').body, { model: visionId, keep_alive: 0, stream: false })
  assert.deepEqual(keys(f).slice(-3), ['GET /ollama/api/ps', 'POST /ollama/api/generate', 'GET /ollama/api/ps'])
  assert.equal((await local.unload(ollamaAction)).outcome, 'already_unloaded')
  assert.equal(keys(f).filter(key => key === 'POST /ollama/api/generate').length, 1)
  const reloaded = JSON.parse(JSON.stringify(readAggregate()))
  const restarted = setup(f, { initial: reloaded }).local.snapshot()
  assert.equal(restarted.defaultModelId, 'ollama/' + visionId)
  assert.equal(first(restarted).runtime.state, 'unknown')
  assert.equal(byId(restarted).stale, true)
  assert.equal(byId(restarted).status, 'unchecked')
})

test('limits Ollama show lookups, prioritizes the default across refreshes, and bounds normalized catalog IDs', async t => {
  const f = await fixture(t)
  const tags = { models: Array.from({ length: 301 }, (_, i) => ({ model: 'model-' + i })) }
  tags.models.splice(5, 0, { model: 'model-0' })
  answersOllama(f, { tags, ps: { models: [] } })
  const { local, readAggregate } = setup(f)
  await enable(local)
  const result = await refresh(local)
  assert.equal(byId(result).models.length, 300)
  assert.equal(readAggregate().providers.ollama.managedLocal.catalog.length, 300)
  assert.equal(keys(f).filter(key => key.endsWith('/api/show')).length, 4)
  await local.select({ providerId: 'ollama', modelId: 'model-299' })
  await refresh(local)
  const queries = f.requests.filter(row => row.key.endsWith('/api/show')).slice(4)
  assert.equal(queries.length, 4)
  assert.deepEqual(queries[0].body, { model: 'model-299' })
  await assert.rejects(local.select({ providerId: 'ollama', modelId: 'x'.repeat(301) }), matches('invalid_request'))
})

test('LM Studio v1 tracks loaded instances, rejects ambiguous actions, and verifies the selected instance', async t => {
  const f = await fixture(t)
  let live = ['eyes-live-1', 'eyes-live-2']
  f.routes.set('GET /lmstudio/api/v1/models', res => reply(res, lmModels(live)))
  f.routes.set('POST /lmstudio/api/v1/models/unload', (res, call) => {
    live = live.filter(id => id !== call.body.instance_id)
    reply(res, call.body)
  })
  const { local } = setup(f)
  const action = { providerId: 'lmstudio', modelId: lmId }
  await enable(local, 'lmstudio')
  const before = byId(await refresh(local, 'lmstudio'), 'lmstudio')
  assert.equal(before.protocol, 'lmstudio-v1')
  assert.deepEqual(before.models[0].runtime.instanceIds, live)
  assert.equal(before.models[0].runtime.vramBytes, null)
  assert.equal(before.models[0].displayName, 'Eyes 4B')
  await assert.rejects(local.unload(action), matches('invalid_request'))
  await assert.rejects(local.unload({ ...action, instanceId: 'wrong-id' }), matches('invalid_request'))
  assert.equal(keys(f).filter(key => key.startsWith('POST')).length, 0)
  const after = await local.unload({ ...action, instanceId: 'eyes-live-2' })
  assert.equal(after.outcome, 'unloaded')
  assert.deepEqual(after.provider.models[0].runtime.instanceIds, ['eyes-live-1'])
  assert.equal(after.provider.models[0].runtime.state, 'loaded')
  assert.deepEqual(f.requests.find(row => row.key.startsWith('POST')).body, { instance_id: 'eyes-live-2' })
  assert.equal((await local.unload({ ...action, instanceId: 'eyes-live-2' })).outcome, 'already_unloaded')
  assert.equal(f.requests.filter(row => row.key.startsWith('POST')).length, 1)
  assert.equal((await local.unload(action)).outcome, 'unloaded')
  assert.equal((await local.unload(action)).outcome, 'already_unloaded')
})

test('LM Studio blocks unload when even an incomplete or repeated row names the same instance', async t => {
  const f = await fixture(t)
  const { local } = setup(f)
  const list = 'GET /lmstudio/api/v1/models'
  const write = 'POST /lmstudio/api/v1/models/unload'
  const instanceId = 'eyes-live-1'
  const action = { providerId: 'lmstudio', modelId: lmId }
  const [target] = lmModels([instanceId]).models
  const [other] = lmModels([instanceId], 'other-model').models
  const [otherUnloaded] = lmModels([], 'other-model').models
  f.routes.set(list, { models: [target] })
  await enable(local, 'lmstudio')
  await refresh(local, 'lmstudio')
  f.routes.set(write, {})

  for (const rows of [
    [target, { ...other, loaded_instances: [{ id: instanceId }, {}] }],
    [target, other, otherUnloaded],
  ]) {
    f.routes.set(list, { models: rows })
    await assert.rejects(local.unload({ ...action, instanceId }), matches('invalid_request'))
    await assert.rejects(local.unload(action), matches('unsupported_operation'))
    assert.equal(keys(f).filter(key => key === write).length, 0)
    const row = byId(local.snapshot(), 'lmstudio').models[0]
    assert.equal(row.runtime.state, 'unknown')
    assert.equal(row.operations.unload, false)
  }
})

test('LM Studio read-back keeps unload unconfirmed if any row still lists the chosen instance', async t => {
  const f = await fixture(t)
  const { local } = setup(f)
  const list = 'GET /lmstudio/api/v1/models'
  const write = 'POST /lmstudio/api/v1/models/unload'
  const instanceId = 'eyes-live-1'
  const action = { providerId: 'lmstudio', modelId: lmId, instanceId }
  const [loaded] = lmModels([instanceId]).models
  const [unloaded] = lmModels([]).models
  const [other] = lmModels([instanceId], 'other-model').models
  f.routes.set(list, { models: [loaded] })
  await enable(local, 'lmstudio')
  await refresh(local, 'lmstudio')

  for (const [rows, state] of [
    [[loaded, unloaded], 'unknown'],
    [[unloaded, loaded], 'unknown'],
    [[unloaded, { ...other, loaded_instances: [{ id: instanceId }, {}] }], 'unloaded'],
  ]) {
    f.routes.set(list, { models: [loaded] })
    f.routes.set(write, (res, call) => {
      assert.deepEqual(call.body, { instance_id: instanceId })
      f.routes.set(list, { models: rows })
      reply(res, {})
    })
    const result = await local.unload(action)
    assert.equal(result.outcome, 'unconfirmed')
    assert.equal(result.provider.models[0].runtime.state, state)
    assert.deepEqual(keys(f).slice(-3), [list, write, list])
  }
})

test('LM Studio v0 and OpenAI-only modes only fall back on missing routes and have no unload', async t => {
  const f = await fixture(t)
  const { local } = setup(f)
  await enable(local, 'lmstudio')
  f.routes.set('GET /lmstudio/api/v1/models', res => reply(res, {}, 405))
  f.routes.set('GET /lmstudio/api/v0/models', { data: [{ id: lmId, type: 'vlm', state: 'not-loaded' }] })
  let row = byId(await refresh(local, 'lmstudio'), 'lmstudio')
  assert.equal(row.protocol, 'lmstudio-v0')
  assert.equal(row.models[0].runtime.state, 'unloaded')
  assert.equal(row.models[0].capabilities.vision, true)
  assert.equal(row.models[0].operations.unload, false)
  await assert.rejects(local.unload({ providerId: 'lmstudio', modelId: lmId }), matches('unsupported_operation'))
  f.routes.delete('GET /lmstudio/api/v0/models')
  f.routes.set('GET /lmstudio/v1/models', compatible(lmId))
  row = byId(await refresh(local, 'lmstudio'), 'lmstudio')
  assert.equal(row.protocol, 'openai-compat')
  assert.equal(row.models[0].runtime.state, 'unknown')
  assert.equal(row.models[0].capabilities.vision, null)
  assert.deepEqual(keys(f).slice(-3), ['GET /lmstudio/api/v1/models', 'GET /lmstudio/api/v0/models', 'GET /lmstudio/v1/models'])
})

test('missing or malformed instance details stay unknown without inferring memory', async t => {
  const f = await fixture(t)
  const { local } = setup(f)
  await enable(local, 'lmstudio')
  const reused = { models: [...lmModels(['shared']).models, ...lmModels(['shared'], 'other-model').models] }
  for (const payload of [lmModels(), lmModels(['instance', 'instance']), lmModels([null]), reused]) {
    f.routes.set('GET /lmstudio/api/v1/models', payload)
    const row = byId(await refresh(local, 'lmstudio'), 'lmstudio').models[0]
    assert.equal(row.runtime.state, 'unknown')
    assert.deepEqual(row.runtime.instanceIds, [])
    assert.equal(row.runtime.vramBytes, null)
    assert.equal(row.operations.unload, false)
  }
})

test('llama.cpp loading, native router and single-model capability differ by protocol evidence', async t => {
  const f = await fixture(t)
  const { local } = setup(f)
  await enable(local, 'llamacpp')
  f.routes.set('GET /llamacpp/health', res => reply(res, { error: { code: 503, message: 'Loading model' } }, 503))
  assert.equal(byId(await refresh(local, 'llamacpp'), 'llamacpp').status, 'loading')
  assert.deepEqual(keys(f), ['GET /llamacpp/health'])
  f.routes.set('GET /llamacpp/health', { status: 'ok' })
  f.routes.set('GET /llamacpp/models', llamaModels('sleeping'))
  f.routes.set('POST /llamacpp/models/unload', res => {
    f.routes.set('GET /llamacpp/models', llamaModels('unloaded'))
    reply(res, { success: true })
  })
  let row = byId(await refresh(local, 'llamacpp'), 'llamacpp')
  assert.equal(row.protocol, 'llamacpp-router')
  assert.equal(row.models[0].runtime.state, 'sleeping')
  assert.equal(row.models[0].capabilities.vision, true)
  assert.equal((await local.unload({ providerId: 'llamacpp', modelId: llamaId })).outcome, 'unloaded')
  assert.deepEqual(f.requests.find(call => call.key === 'POST /llamacpp/models/unload').body, { model: llamaId })
  f.routes.set('GET /llamacpp/models', compatible('/model/directory/weights.gguf'))
  f.routes.set('GET /llamacpp/v1/models', { data: [{
    id: '/model/directory/weights.gguf', architecture: { input_modalities: ['text'] }, meta: { n_params: 4e9, size: 20 },
  }] })
  row = byId(await refresh(local, 'llamacpp'), 'llamacpp')
  assert.equal(row.protocol, 'llamacpp-single')
  assert.equal(row.models[0].displayName, 'weights.gguf')
  assert.equal(row.models[0].metadata.parameterCount, 4e9)
  assert.equal(row.models[0].capabilities.vision, false)
  assert.equal(row.models[0].runtime.state, 'unknown')
  assert.equal(row.models[0].operations.unload, false)
})

test('401, 403, 200 HTML and damaged JSON never trigger compatibility fallbacks', async t => {
  const f = await fixture(t)
  const { local } = setup(f)
  const path = 'GET /lmstudio/api/v1/models'
  for (const [handler, status, code] of [
    [res => reply(res, { error: 'hidden auth diagnostic' }, 401), 'auth_required', 'upstream_invalid_api_key'],
    [res => reply(res, { error: 'hidden auth diagnostic' }, 403), 'auth_required', 'upstream_access_denied'],
    [res => res.end('<html>wrong service</html>'), 'invalid_response', 'upstream_invalid_response'],
    [res => res.end('{"models":'), 'invalid_response', 'upstream_invalid_response'],
    [res => reply(res, { models: [null] }), 'invalid_response', 'upstream_invalid_response'],
    [res => reply(res, { ok: true }), 'invalid_response', 'upstream_invalid_response'],
  ]) {
    f.requests.length = 0
    f.routes.set(path, handler)
    const provider = byId(await refresh(local, 'lmstudio'), 'lmstudio')
    assert.equal(provider.status, status)
    assert.deepEqual(keys(f), [path])
    const probe = await local.test({ providerId: 'lmstudio' })
    assert.equal(probe.code, code)
    assert.equal(probe.latencyMs, null)
  }
})

test('Ollama falls back only for missing tags, and missing ps leaves canonical tags with unknown runtime', async t => {
  const f = await fixture(t)
  const { local } = setup(f)
  await enable(local)
  f.routes.set('GET /ollama/v1/models', compatible(visionId))
  let row = byId(await refresh(local))
  assert.equal(row.protocol, 'openai-compat')
  assert.equal(row.models[0].capabilities.vision, null)
  assert.deepEqual(keys(f), ['GET /ollama/api/tags', 'GET /ollama/v1/models'])
  f.routes.set('GET /ollama/api/tags', { models: [{ model: visionId, capabilities: ['completion'] }] })
  row = byId(await refresh(local))
  assert.equal(row.protocol, 'ollama-native')
  assert.equal(row.models[0].runtime.state, 'unknown')
  assert.equal(row.models[0].operations.unload, false)
})

test('a failed refresh keeps its last catalog stale, a confirmed empty list replaces it, and no stale model stays default', async t => {
  const f = await fixture(t)
  answersOllama(f)
  const { local, readAggregate, persist } = setup(f)
  await enable(local)
  await refresh(local)
  await local.select(ollamaAction)
  const saved = readAggregate()
  const entry = saved.providers.ollama
  persist({ aggregate: { ...saved, providers: { ollama: { ...entry, discovered: ['legacy'] } } } })
  f.routes.set('GET /ollama/api/tags', res => reply(res, { error: 'unavailable' }, 502))
  let view = await refresh(local)
  assert.equal(view.defaultModelId, 'ollama/' + visionId)
  assert.equal(byId(view).status, 'offline')
  assert.equal(byId(view).stale, true)
  assert.equal(first(view).runtime.state, 'unknown')
  assert.equal(first(view).operations.unload, false)
  assert.deepEqual(buildAggregateCatalog(readAggregate()).map(row => row.modelId), [visionId])
  f.routes.set('GET /ollama/api/tags', { models: [] })
  view = await refresh(local)
  assert.equal(byId(view).stale, false)
  assert.equal(view.defaultModelId, null)
  assert.deepEqual(readAggregate().providers.ollama.managedLocal.catalog, [])
  assert.deepEqual(buildAggregateCatalog(readAggregate()), [])
})

test('unload timeout is resolved by read-back, without automatically resending the write', async t => {
  const f = await fixture(t)
  answersOllama(f)
  const { local } = setup(f)
  await enable(local)
  await refresh(local)
  f.routes.set('POST /ollama/api/generate', () => f.routes.set('GET /ollama/api/ps', { models: [] }))
  const result = await local.unload(ollamaAction)
  assert.equal(result.outcome, 'unloaded')
  assert.deepEqual(keys(f).slice(-3), ['GET /ollama/api/ps', 'POST /ollama/api/generate', 'GET /ollama/api/ps'])
})

test('unconfirmed unload and offline verification never claim the model was freed', async t => {
  const f = await fixture(t)
  answersOllama(f)
  const { local } = setup(f)
  await enable(local)
  await refresh(local)
  f.routes.set('POST /ollama/api/generate', { done: true })
  assert.equal((await local.unload(ollamaAction)).outcome, 'unconfirmed')
  f.routes.set('POST /ollama/api/generate', res => {
    f.routes.set('GET /ollama/api/ps', rejected => reply(rejected, {}, 503))
    reply(res, { done: true })
  })
  const result = await local.unload(ollamaAction)
  assert.equal(result.outcome, 'unconfirmed')
  assert.equal(result.provider.status, 'offline')
  assert.equal(result.provider.models[0].runtime.state, 'unknown')
  const calls = f.requests.filter(row => row.key.startsWith('POST')).length
  await assert.rejects(local.unload(ollamaAction), matches('upstream_unavailable'))
  assert.equal(f.requests.filter(row => row.key.startsWith('POST')).length, calls)
})

test('unload 429 forwards valid Retry-After headers and performs one write per attempt', async t => {
  const f = await fixture(t)
  answersOllama(f)
  const { local } = setup(f)
  const read = 'GET /ollama/api/ps'
  const write = 'POST /ollama/api/generate'
  await enable(local)
  await refresh(local)

  for (const [value, expected, readBack = ollamaRunning()] of [
    ['12', '12'],
    ['0', '0'],
    ['Fri, 11 Dec 2026 08:00:00 GMT', 'Fri, 11 Dec 2026 08:00:00 GMT'],
    ['Friday, 11-Dec-26 08:00:00 GMT', 'Friday, 11-Dec-26 08:00:00 GMT'],
    ['Fri Dec 11 08:00:00 2026', 'Fri Dec 11 08:00:00 2026'],
    ['Fri Dec  4 08:00:00 2026', 'Fri Dec  4 08:00:00 2026'],
    ['-1', undefined],
    ['0x10', undefined],
    ['2026-12-11', undefined],
    ['Mon, 30 Feb 2026 08:00:00 GMT', undefined],
    [['12', '13'], undefined],
    [undefined, undefined],
    ['12', '12', res => reply(res, {}, 503)],
    ['12', '12', { models: [] }],
  ]) {
    f.routes.set(read, ollamaRunning())
    f.routes.set(write, res => {
      if (value !== undefined) res.setHeader('Retry-After', value)
      f.routes.set(read, readBack)
      reply(res, {}, 429)
    })
    const priorCalls = f.requests.length
    await assert.rejects(local.unload(ollamaAction), error => {
      assert.equal(error.code, 'upstream_rate_limited')
      assert.equal(error.retryAfter, expected)
      assert.equal(Object.hasOwn(error, 'retryAfter'), expected !== undefined)
      return true
    })
    assert.deepEqual(keys(f).slice(priorCalls), [read, write, read])
  }
})

test('redirects never reach a second endpoint and response body deadline covers a slow or stalled JSON response', async t => {
  const f = await fixture(t)
  const { local } = setup(f)
  f.routes.set('GET /ollama/api/tags', res => {
    res.writeHead(302, { location: f.base + '/second' })
    res.end()
  })
  assert.equal(byId(await refresh(local)).status, 'invalid_response')
  assert.deepEqual(keys(f), ['GET /ollama/api/tags'])
  f.routes.set('GET /ollama/api/tags', res => {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.write('{"models":[')
  })
  assert.equal(byId(await refresh(local)).status, 'timeout')
  assert.deepEqual(keys(f), ['GET /ollama/api/tags', 'GET /ollama/api/tags'])
})

test('cancellation, failed persistence, same-target conflicts and cross-provider writes preserve settings and cache', async t => {
  const f = await fixture(t)
  answersOllama(f)
  f.routes.set('GET /lmstudio/api/v1/models', lmModels([]))
  const { local, readAggregate, persist, failWrite, providerManagement } = setup(f)
  await enable(local)
  await enable(local, 'lmstudio')
  await refresh(local)
  await local.select(ollamaAction)
  const before = readAggregate()
  const beforeView = local.snapshot()
  failWrite(true)
  await assert.rejects(local.configure({ providerId: 'ollama', enabled: false }), matches('settings_write_failed'))
  await assert.rejects(refresh(local), matches('settings_write_failed'))
  assert.equal(readAggregate(), before)
  assert.deepEqual(local.snapshot(), beforeView)
  failWrite(false)

  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  f.routes.set('GET /ollama/api/tags', async res => {
    entered.resolve()
    await release.promise
    reply(res, ollamaTags())
  })
  const pending = refresh(local)
  await entered.promise
  await assert.rejects(local.configure({ providerId: 'ollama', enabled: false }), matches('busy'))
  await refresh(local, 'lmstudio')
  release.resolve()
  await pending
  assert.equal(readAggregate().providers.lmstudio.managedLocal.catalog[0].modelId, lmId)
  assert.equal(readAggregate().localDefaultModelId, 'ollama/' + visionId)

  for (const change of ['legacy-address', 'global-switch', 'cancel']) {
    const entered = Promise.withResolvers()
    const release = Promise.withResolvers()
    f.routes.set('GET /ollama/api/tags', async res => {
      entered.resolve()
      await release.promise
      reply(res, { models: [] })
    })
    const cancel = new AbortController()
    const pending = local.refresh({ providerId: 'ollama' }, { signal: cancel.signal })
    await entered.promise
    if (change === 'cancel') cancel.abort()
    if (change === 'global-switch') persist({ aggregate: { ...readAggregate(), enabled: false } })
    if (change === 'legacy-address') providerManagement.save({ providerId: 'ollama', baseUrl: f.base + '/alternate' })
    const expected = readAggregate()
    release.resolve()
    await assert.rejects(pending, matches(change === 'cancel' ? 'request_timeout' : 'stale_configuration'))
    assert.equal(readAggregate(), expected)
    if (change === 'legacy-address') {
      assert.equal(readAggregate().providers.ollama.managedLocal.catalog, null)
      assert.equal(readAggregate().localDefaultModelId, null)
      await local.configure({ providerId: 'ollama', baseUrl: '' })
    }
  }
})

test('old provider settings stay compatible and managed discovery, save and remove share the authoritative catalog', async t => {
  const f = await fixture(t)
  answersOllama(f)
  const old = { enabled: true, baseUrl: f.base + '/ollama/v1', models: ['legacy-manual'], discovered: ['legacy-cache'] }
  const { local, providerManagement, readAggregate } = setup(f, { initial: { enabled: true, providers: { ollama: old } } })
  await refresh(local)
  assert.equal(readAggregate().providers.ollama, old)
  let rows = buildAggregateCatalog(readAggregate())
  assert.deepEqual(rows.map(row => [row.modelId, row.visionEvidence, row.c10Local]), [['legacy-manual', null, false]])
  assert.equal(resolveProvider(readAggregate(), 'ollama').managedLocal, false)
  await enable(local)
  assert.equal(readAggregate().providers.ollama.managedLocal.catalog[0].modelId, visionId)
  assert.equal(buildAggregateCatalog(readAggregate())[0].modelId, 'legacy-manual')
  await assert.rejects(local.select(ollamaAction), matches('unsupported_operation'))

  assert.throws(() => providerManagement.save({ providerId: 'ollama', baseUrl: 'https://legacy.example/v1' }),
    { statusCode: 400 })
  providerManagement.save({ providerId: 'ollama', models: [] })
  assert.deepEqual(await providerManagement.discover({ providerId: 'ollama' }), { models: [visionId] })
  assert.ok(!keys(f).includes('GET /ollama/v1/models'))
  await local.select(ollamaAction)
  providerManagement.save({ providerId: 'ollama', enabled: false })
  assert.equal(readAggregate().localDefaultModelId, null)
  providerManagement.save({ providerId: 'ollama', enabled: true })
  await local.select(ollamaAction)
  providerManagement.remove({ providerId: 'ollama' })
  assert.equal(readAggregate().localDefaultModelId, null)
  assert.equal(readAggregate().providers.ollama, undefined)
  assert.equal(byId(local.snapshot()).managed, false)
})

test('catalog projection handles address binding and fallbacks, and excludes remote, embeddings and decision from automatic rows', () => {
  const baseUrl = 'http://127.0.0.1:11434/v1'
  const row = (modelId, kind, scope, vision = null) => ({ modelId, kind, scope, capabilities: { vision } })
  const catalog = [
    row('text', 'chat', 'installed-local', false), row('bare', 'unknown', 'visible-only'),
    row('cloud', 'chat', 'remote', true), row('embed', 'embedding', 'installed-local'),
    row('decide', 'decision', 'installed-local'), row('other', 'other', 'installed-local'),
  ]
  const setting = { enabled: true, baseUrl, discovered: ['remembered'], managedLocal: { baseUrl, catalog } }
  const rows = overrides => buildAggregateCatalog({ enabled: true, providers: { ollama: { ...setting, ...overrides } } })
  assert.deepEqual(rows({}).map(row => [row.modelId, row.visionEvidence]), [['text', false], ['bare', null]])
  assert.deepEqual(rows({ models: ['manual', 'cloud'] }).map(row => [row.modelId, row.c10Local]), [['manual', true], ['cloud', false]])
  assert.deepEqual(rows({ managedLocal: { baseUrl, catalog: [] } }), [])
  assert.equal(rows({ managedLocal: { baseUrl, catalog: null } })[0].modelId, 'remembered')
  const old = rows({ baseUrl: 'https://legacy.example/v1' })[0]
  assert.deepEqual([old.modelId, old.visionEvidence, old.c10Local], ['remembered', null, false])
})

test('strict action validation makes no requests, read-only probe still works with Aggregate disabled', async t => {
  const f = await fixture(t)
  answersOllama(f)
  const { local } = setup(f, { initial: { enabled: false } })
  for (const job of [
    () => local.refresh(null), () => local.refresh({ extra: true }), () => local.refresh({ '*': true }),
    () => refresh(local, '__proto__'),
    () => local.configure({ providerId: 'ollama' }), () => local.configure({ providerId: 'ollama', enabled: 'yes' }),
    () => local.configure({ providerId: 'ollama', baseUrl: 0 }), () => local.select({ providerId: 'ollama' }),
    () => local.test({ providerId: 'ollama', modelId: '' }), () => local.unload({ ...ollamaAction, instanceId: null }),
  ]) await assert.rejects(job, matches('invalid_request'))
  assert.deepEqual(keys(f), [])
  await enable(local)
  await refresh(local)
  assert.equal((await local.select(ollamaAction)).defaultModelId, 'ollama/' + visionId)
  assert.equal((await local.test({ providerId: 'ollama' })).status, 'online')
  await assert.rejects(local.test(ollamaAction), matches('capability_disabled'))
  assert.equal(keys(f).filter(key => key === 'POST /ollama/v1/chat/completions').length, 0)
})


function inference(aggregate, entry, catalog = [entry]) {
  const state = {
    catalog, membership: { [ROUTE_MAIN]: [] }, attributionUserAgent: 'local-models-test',
    settings: { enabled: true, aggregate, streamRecovery: false, tokenSaver: { enabled: false }, defaultMaxTokens: 4096 },
  }
  const adapter = new FreeModelAdapter({ state: () => state, recordUsage() {}, recordTurn() {}, warn() {} })
  return (signal, maxTokens) => adapter.stream({
    provider: ROUTE_MAIN, model: entry.id, maxTokens, sessionId: 'local-models-test', signal,
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with exactly: OK' }] }],
  }, entry, state)
}

test('model benchmark sees the first non-empty text and waits for terminal frames on the same exact model', async t => {
  const f = await fixture(t)
  const beforeText = Promise.withResolvers()
  const beforeFinish = Promise.withResolvers()
  t.after(() => { beforeText.resolve(); beforeFinish.resolve() })
  let sentTextAt
  let finishedAt
  let beganAt
  let observedReasoning = false
  f.routes.set('POST /ollama/v1/chat/completions', async res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write(sse({ role: 'assistant' }) + sse({ content: '' }) + sse({ reasoning: 'not answer text' }))
    await beforeText.promise
    sentTextAt = performance.now()
    res.write(sse({ content: 'OK' }))
    await beforeFinish.promise
    await delay(15)
    finishedAt = performance.now()
    res.end('data: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  })
  const { local, readAggregate } = setup(f, {
    benchmark: async (id, { signal }) => {
      assert.equal(id, 'ollama/' + visionId)
      let ttftMs = null
      let finished = false
      beganAt = performance.now()
      const response = await postAggregateStreamed({
        config: readAggregate(), providerId: 'ollama', modelId: visionId, signal,
        body: { max_tokens: 16, messages: [{ role: 'user', content: 'Reply with exactly: OK' }] },
        onData(frame) {
          const choice = JSON.parse(frame).choices?.[0]
          if (choice?.delta?.reasoning) {
            observedReasoning = true
            beforeText.resolve()
          }
          if (choice?.delta?.content?.trim()) {
            ttftMs ??= performance.now() - beganAt
            beforeFinish.resolve()
          }
          if (choice?.finish_reason === 'stop') finished = true
        },
      })
      assert.equal(finished, true)
      return { ttftMs: response.streamed ? ttftMs : null, totalMs: performance.now() - beganAt }
    },
  })
  answersOllama(f)
  await enable(local)
  await refresh(local)
  const probe = await local.test({ providerId: 'ollama' })
  assert.ok(probe.latencyMs >= 0)
  assert.equal(probe.ttftMs, null)
  const result = await local.test(ollamaAction)
  assert.equal(result.status, 'online')
  assert.equal(result.latencyMs, null)
  assert.ok(observedReasoning)
  assert.ok(result.ttftMs >= sentTextAt - beganAt)
  assert.ok(result.ttftMs < finishedAt - beganAt)
  assert.ok(result.totalMs >= finishedAt - beganAt)
  const posts = f.requests.filter(call => call.key.endsWith('/chat/completions'))
  assert.equal(posts.length, 1)
  assert.equal(posts[0].body.model, visionId)
  assert.equal(posts[0].body.max_tokens, 16)

  f.routes.set('POST /ollama/v1/chat/completions', res => reply(res, {
    choices: [{ message: { content: 'OK' }, finish_reason: 'stop' }],
  }))
  const folded = await local.test(ollamaAction)
  assert.equal(folded.status, 'online')
  assert.equal(folded.ttftMs, null)
  assert.ok(folded.totalMs >= 0)
})

test('managed probing and inference bypass the active OFM outlet and keep the same configured prefix', async t => {
  const f = await fixture(t)
  let attempts = 0
  const proxy = http.createServer((_req, res) => { attempts++; res.writeHead(502); res.end() })
  proxy.on('connect', (_req, socket) => { attempts++; socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n') })
  await new Promise(resolve => proxy.listen(0, '127.0.0.1', resolve))
  t.after(async () => {
    proxy.closeAllConnections()
    await new Promise(resolve => proxy.close(resolve))
  })
  const relay = await startEgressRelay({
    config: () => ({ mode: 'client', url: 'http://127.0.0.1:' + proxy.address().port }),
    dataDir: tmpdir(),
  })
  try {
    const { local, readAggregate } = setup(f)
    answersOllama(f, { prefix: '/backend' })
    f.routes.set('POST /backend/v1/chat/completions', res => {
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end(chatFrames('direct'))
    })
    await local.configure({ providerId: 'ollama', baseUrl: f.base + '/backend', enabled: true })
    assert.equal(byId(await refresh(local)).status, 'online')
    const config = readAggregate()
    const frames = []
    await postAggregateStreamed({
      config, providerId: 'ollama', modelId: visionId, body: {}, onData: frame => frames.push(frame),
    })
    assert.ok(frames.some(frame => frame.includes('direct')))
    assert.equal(attempts, 0)
    assert.deepEqual(keys(f), [
      'GET /backend/api/tags', 'GET /backend/api/ps', 'POST /backend/api/show', 'POST /backend/v1/chat/completions',
    ])
    assert.equal(f.requests.at(-1).headers.authorization, undefined)
    assert.equal(f.requests.at(-1).body.model, visionId)
  } finally {
    await relay.close()
  }
})

test('real text combo falls back from an unavailable local runner and keeps text already delivered', async t => {
  const f = await fixture(t)
  const verifiedCloud = 'fixture-chat'
  // Exercise a previously saved provider, independent of the management UI.
  const { local, readAggregate } = setup(f, { initial: { enabled: true, providers: {
    cerebras: { enabled: true, baseUrl: f.base + '/cloud/v1', apiKey: 'fixture-only', models: [verifiedCloud] },
  } } })
  answersOllama(f)
  await enable(local)
  await refresh(local)
  const aggregate = readAggregate()
  const entries = buildAggregateCatalog(aggregate)
  const combos = buildComboCatalog(normalizeCombos([{
    id: 'combo:local-first', name: 'Local first', strategy: 'fallback', models: ['ollama/' + visionId, 'cerebras/' + verifiedCloud],
  }]), entries)
  const catalog = [...entries, ...combos]
  const run = async () => {
    const chunks = []
    for await (const chunk of inference(aggregate, combos[0], catalog)(AbortSignal.timeout(4000), 16)) chunks.push(chunk)
    return chunks.filter(chunk => chunk.type === 'text-delta').map(chunk => chunk.text).join('')
  }
  const generationKeys = () => keys(f).filter(key => key.endsWith('/chat/completions'))
  f.routes.set('POST /cloud/v1/chat/completions', res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(chatFrames('only from backup'))
  })
  f.routes.set('POST /ollama/v1/chat/completions', res => reply(res, { error: { message: 'unavailable' } }, 503))
  assert.equal(await run(), 'only from backup')
  assert.deepEqual(generationKeys(), ['POST /ollama/v1/chat/completions', 'POST /cloud/v1/chat/completions'])
  f.routes.set('POST /ollama/v1/chat/completions', res => {
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(sse({ content: 'visible local answer' }) + 'data: {"error":{"message":"rate limited","code":"rate_limit_exceeded"}}\n\n')
  })
  assert.equal(await run(), 'visible local answer')
  assert.deepEqual(generationKeys(), [
    'POST /ollama/v1/chat/completions', 'POST /cloud/v1/chat/completions', 'POST /ollama/v1/chat/completions',
  ])
})
