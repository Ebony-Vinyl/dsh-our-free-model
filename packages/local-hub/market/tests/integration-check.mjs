// B0 runs this explicitly AFTER applying the handoff integration proposal.
// It is intentionally outside *.test.mjs while B8 does not own those host seams.
import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createLocalHub } from '../../index.mjs'
import { createMarketModule } from '../index.mjs'
import { MODULE_FACTORIES } from '../../registry.mjs'
import { createCatalogNetwork } from '../../shared/catalog-network.mjs'
import { memoryStore } from '../../inference/test/management-support.mjs'

test('B0 default registry, deferred model port, encoded repo ID, README and unchanged other param guards', async () => {
  assert.ok(MODULE_FACTORIES.some(factory => factory.name === 'createMarketModule'))
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'market-host-')), store = { ...memoryStore(), dataDir }
  const response = data => ({ data, stale: false, fetchedAt: '2026-12-12T00:00:00.000Z', truncated: false, nextCursor: null })
  const client = { detail: async id => response({ id, sha: 'a'.repeat(40), gated: false }), readme: async () => response('# fixture'), tree: async () => response([]), search: async () => response([]), close: async () => {}, invalidate() {} }
  const hub = await createLocalHub({ dataDir, store, factories: [ctx => createMarketModule(ctx, { client })] })
  const server = createServer((req, res) => { void hub.handleRequest(req, res, { authenticated: true, privileged: true }) })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const call = suffix => fetch(`http://127.0.0.1:${server.address().port}/api/management/local-hub${suffix}`, { signal: AbortSignal.timeout(5000) })
  try {
    assert.equal(typeof hub.ctx.marketModels.resolve, 'function')
    const detail = await call('/market/models/fixture%2Fmodel')
    assert.equal(detail.status, 200); assert.equal((await detail.json()).model.id, 'fixture/model')
    const readme = await call('/market/models/fixture%2Fmodel/readme')
    assert.equal(readme.status, 200); assert.match(readme.headers.get('content-type'), /^text\/markdown/); assert.equal(await readme.text(), '# fixture')
    for (const url of ['/market/models/fixture%2Fmodel%2Fextra', '/market/models/fixture%5Cmodel', '/jobs/fixture%2Fmodel']) assert.equal((await call(url)).status, 400)
  } finally {
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); await hub.close()
    assert.match(path.basename(dataDir), /^market-host-/); await fs.rm(dataDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  }
})
test('B0 network port admits only bounded HF ETag/Bearer, never forwards those to another host', async () => {
  const requests = [], network = createCatalogNetwork({ transport: async (url, init) => { requests.push({ url, init }); return new Response('{}') } })
  const options = { method: 'GET', redirect: 'manual', signal: new AbortController().signal, headers: { Authorization: 'Bearer hf_fixture_private', 'If-None-Match': '"v1"' } }
  await network.fetch('https://hf-mirror.com/api/models', options)
  assert.equal(requests.length, 1); assert.equal(requests[0].init.headers.get('authorization'), 'Bearer hf_fixture_private')
  for (const url of ['https://cdn-lfs.hf.co/file', 'https://github.com/file']) await assert.rejects(network.fetch(url, options), { code: 'LH_FORBIDDEN' })
  await assert.rejects(network.fetch('https://hf-mirror.com/api/models', { ...options, headers: { Authorization: 'Basic user:password' } }), { code: 'LH_FORBIDDEN' })
})
