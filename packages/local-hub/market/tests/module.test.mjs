import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createMarketModule } from '../index.mjs'
import { createRegistry } from '../../registry.mjs'
import { createHubApi, API_PREFIX } from '../../api.mjs'
import { createJobs } from '../../jobs.mjs'
import { memoryStore } from '../../inference/test/management-support.mjs'
import { publicJson } from '../../contracts.mjs'
import { createLlmModule } from '../../inference/index.mjs'
import { createCatalogInferencePorts } from '../../shared/llm-host.mjs'

const metadata = { id: 'fixture/model', sha: 'a'.repeat(40), gated: false, cardData: { license: 'apache-2.0' }, downloads: 12, tags: ['gguf'] }
const upstreamFiles = [{ path: 'model-Q4_K_M.gguf', type: 'file', size: 16, lfs: { oid: 'b'.repeat(64), size: 16 } }]
const result = data => ({ data: structuredClone(data), stale: false, fetchedAt: '2026-12-12T00:00:00.000Z', truncated: false, nextCursor: null })
function fixtureClient() { return { search: async () => result([metadata]), detail: async () => result(metadata), tree: async () => result(upstreamFiles), readme: async () => result('# Model'), invalidate() {}, close: async () => {} } }
async function fixture(t, { llm = false } = {}) {
  const store = memoryStore(), jobs = await createJobs({ store }), tokenStore = new Map(), events = [], startRequests = []
  const ctx = { store, jobs, dataDir: 'fixture-private', clock: () => Date.now(), signal: new AbortController().signal,
    secrets: { get: key => tokenStore.get(key) ?? null, set: (key, value) => tokenStore.set(key, value), delete: key => tokenStore.delete(key) },
    events: { publish: (type, data) => events.push({ type, data }) },
    downloads: { ensureExternal: async ({ files }) => ({ files: files.map(file => ({ name: file.name, size: file.size, sha256: file.sha256, upstreamSha256: file.sha256, path: 'D:\\private\\model' })) }),
      resolveExternal: async file => ({ path: 'D:\\private\\model', sha256: file.sha256, size: file.size }) },
    exposeMarketModels: value => { ctx.marketModels = value } }
  const catalog = { resolveInstalledModel: async id => ({ trusted: false, path: 'D:\\private\\builtin' }), getModel: async () => ({ id: 'builtin' }), installedModels: async () => [] }
  let loaded = false
  const engine = { describe: () => ({ id: 'llamacpp', displayName: 'Fixture', kinds: ['llm'], codeLicense: 'MIT', distribution: 'external', platforms: [] }),
    status: () => ({ state: loaded ? 'running' : 'ready' }), install() {}, verify() {}, start: async request => { startRequests.push(request); loaded = true }, stop: async () => { loaded = false },
    health() {}, models: () => [], withConnection: fn => fn({}), logTail: () => ({ records: [] }), close: async () => { loaded = false } }
  const registry = await createRegistry(ctx, { factories: [ctx => createMarketModule(ctx, { client: fixtureClient() }), ...(llm ? [ctx => createLlmModule(ctx, { engine, ...createCatalogInferencePorts(catalog) })] : [])] })
  const api = createHubApi({ ctx, registry, status: () => ({ state: 'ready' }) })
  const server = createServer((req, res) => { void api(req, res, { authenticated: req.headers['x-session'] !== 'none', privileged: req.headers['x-session'] === 'privileged' }) })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const call = (suffix, body, session = 'privileged', method = body === undefined ? 'GET' : 'POST') => fetch(`http://127.0.0.1:${server.address().port}${API_PREFIX}${suffix}`, {
    method, headers: { 'x-session': session, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(5000),
  })
  t.after(async () => { await jobs.close(); await registry.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  return { ctx, jobs, registry, call, tokenStore, events, startRequests }
}
test('all market routes are privileged, bodies bounded and unknown input denied; token status never echoes', async t => {
  const f = await fixture(t)
  for (const route of f.registry.routes()) {
    const suffix = route.path.replace(':id', 'safe-id'), body = ['GET', 'HEAD'].includes(route.method) ? undefined : {}
    assert.equal((await f.call(suffix, body, 'none', route.method)).status, 401)
    assert.equal((await f.call(suffix, body, 'basic', route.method)).status, 403)
  }
  assert.equal((await f.call('/market/search?sort=evil')).status, 400)
  assert.equal((await f.call('/market/search?unknown=true')).status, 400)
  assert.equal((await f.call('/market/download-plan', { id: metadata.id, quant: 'Q4_K_M', extra: true })).status, 400)
  assert.equal((await f.call('/market/token', { token: 'x'.repeat(2000) })).status, 413)
  const saved = await (await f.call('/market/token', { token: 'hf_fixture_private' })).json()
  assert.deepEqual(saved, { configured: true }); assert.ok(!JSON.stringify(await f.registry.snapshot()).includes('hf_fixture_private'))
  const erased = await (await f.call('/market/token', {}, 'privileged', 'DELETE')).json()
  assert.deepEqual(erased, { configured: false }); assert.equal(f.tokenStore.size, 0)
  const search = await (await f.call('/market/search?q=fixture')).json(); assert.equal(search.models[0].id, metadata.id)
  publicJson(search); assert.equal((await (await f.call('/market/facets')).json()).scope, 'last-search-page')
})
test('download requires acknowledgment, creates safe provenance, resolves approved GGUF and removal persists', async t => {
  const f = await fixture(t)
  assert.equal((await f.call('/market/download', { id: metadata.id, quant: 'Q4_K_M' })).status, 403)
  const plan = await (await f.call('/market/download-plan', { id: metadata.id, quant: 'Q4_K_M' })).json()
  assert.equal(plan.totalBytes, 16); assert.equal(plan.files[0].sha256, 'b'.repeat(64))
  const queued = await (await f.call('/market/download', { id: metadata.id, quant: 'Q4_K_M', acknowledgeLicense: true, gatedToken: 'hf_fixture_private' })).json()
  const complete = await f.jobs.wait(queued.jobId); assert.equal(complete.state, 'succeeded'); publicJson(complete)
  const imports = (await (await f.call('/market/imports')).json()).imports
  assert.equal(imports.length, 1); assert.equal(imports[0].trusted, false); assert.equal(imports[0].userApproved, true)
  assert.ok(!JSON.stringify(imports).includes('private')); assert.ok(!JSON.stringify([...f.ctx.store.values]).includes('hf_fixture_private'))
  const resolved = await f.ctx.marketModels.resolve(imports[0].id); assert.equal(resolved.source, 'market'); assert.equal(resolved.revision, metadata.sha)
  assert.ok(resolved.path.includes('private'))
  const restarted = await createMarketModule(f.ctx, { client: fixtureClient() }); assert.equal(restarted.marketModels.list().length, 1); await restarted.close()
  await f.call(`/market/imports/${imports[0].id}`, {}, 'privileged', 'DELETE')
  assert.equal((await (await f.call('/market/imports')).json()).imports.length, 0)
  assert.ok(f.events.some(row => row.type === 'market.imports.updated' && row.data.count === 0))
})
test('B2 installed list and router start expose market approval without catalog trust; remove revokes new calls', async t => {
  const f = await fixture(t, { llm: true })
  const queued = await (await f.call('/market/download', { id: metadata.id, quant: 'Q4_K_M', acknowledgeLicense: true })).json()
  const downloaded = await f.jobs.wait(queued.jobId), id = downloaded.result.importId
  const listed = (await (await f.call('/llm/models')).json()).models[0]
  assert.equal(listed.id, id); assert.equal(listed.trusted, false); assert.equal(listed.userApproved, true); assert.equal(listed.source, 'market')
  assert.ok(listed.warnings.some(row => row.code === 'MARKET_UNTRUSTED')); assert.ok(!JSON.stringify(listed).includes('private'))
  const started = await (await f.call('/llm/start', { modelId: id })).json(), job = await f.jobs.wait(started.id)
  assert.equal(job.state, 'succeeded'); assert.equal(job.result.trusted, false); assert.equal(job.result.source, 'market')
  assert.equal(f.startRequests[0].userApproved, true); assert.equal(f.startRequests[0].trusted, false)
  const builtin = await (await f.call('/llm/start', { modelId: 'builtin' })).json()
  assert.equal((await f.jobs.wait(builtin.id)).state, 'failed'); assert.equal(f.startRequests.length, 1)
  await f.call(`/market/imports/${id}`, {}, 'privileged', 'DELETE')
  assert.deepEqual((await (await f.call('/llm/models')).json()).models, [])
  const after = await (await f.call('/llm/start', { modelId: id })).json()
  assert.equal((await f.jobs.wait(after.id)).state, 'failed'); assert.equal(f.startRequests.length, 1)
})
test('model encoded ID and README route handlers validate pinned data before B0 router adaptation', async t => {
  const f = await fixture(t), module = f.registry.module('market')
  const detail = await module.routes.find(row => row.path === '/market/models/:id').handle({ params: { id: metadata.id }, query: new URLSearchParams() })
  assert.equal(detail.model.revision, metadata.sha); assert.equal(detail.model.readme, '# Model')
  const files = await module.routes.find(row => row.path === '/market/models/:id/files').handle({ params: { id: metadata.id }, query: new URLSearchParams() })
  assert.equal(files.files[0].kind, 'weights')
  const headers = []; let bytes
  await module.routes.find(row => row.path === '/market/models/:id/readme').handle({ params: { id: metadata.id }, query: new URLSearchParams(), res: { writeHead: (status, values) => headers.push([status, values]), end: value => { bytes = value } } })
  assert.equal(headers[0][1]['content-type'], 'text/markdown; charset=utf-8'); assert.equal(bytes.toString(), '# Model')
})
