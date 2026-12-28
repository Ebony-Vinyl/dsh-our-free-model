/** Free-lane listing metadata survives a throttled refresh, a failed listing and a restart (#1121, #1122). */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'

const row = {
  id: 'subq-savant-1.4-free',
  limit: { context: 4194304, output: 4194304 },
  capabilities: { reasoning: { effort: ['low', 'high', 'max'] } },
  modalities: { input: ['text', 'image/png'] },
}
const cachedRow = {
  id: row.id,
  context_length: 4194304,
  max_output: 4194304,
  capabilities: row.capabilities,
  modalities: { input: ['image'] },
}
// Unused fields on a free row, duplicate free rows, and paid rows must not bloat the cache.
const bloatedFree = { ...row, description: 'x'.repeat(4096), cost: { text: { input: { price: 0 } } } }
const duplicateFree = { ...row, limit: { context: 999, output: 999 } }
const paid = { id: 'paid-fixture-model', description: 'x'.repeat(4096), limit: { context: 200000 } }
let listingRows
let listingStatus = 200
let listingGets = 0
const server = http.createServer((request, response) => {
  if (request.method === 'GET' && request.url === '/inference/v1/models') {
    listingGets++
    if (listingStatus !== 200) { response.writeHead(listingStatus).end('unavailable'); return }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ object: 'list', data: listingRows }))
    return
  }
  if (request.method === 'GET' && request.url === '/kilo/v1/models') {
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [] }))
    return
  }
  response.writeHead(404).end()
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
// The upstream base is read when the modules load.
process.env.OUR_FREE_MODEL_BASE = `http://127.0.0.1:${server.address().port}`
process.env.OUR_FREE_MODEL_KILO_BASE = `${process.env.OUR_FREE_MODEL_BASE}/kilo/v1`

const logger = { warn() {}, info() {} }

// The plugin loads the bundled src/core.js; tests and tools load the source.
// Both must keep the listed capabilities.
async function lifecycle(label, { createRuntimeStores, createModelRuntime }) {
  listingStatus = 200
  listingGets = 0
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-free-metadata-'))
  let stores, runtime
  const readCache = () => JSON.parse(fs.readFileSync(path.join(directory, 'catalog.json'), 'utf8'))
  const refresh = async opts => (await runtime.refreshCatalog({ ...opts, report: true })).sources.free
  const periodic = { periodic: true, throttleListing: true }
  const subq = () => runtime.state().catalog.find(model => model.id === row.id)
  const assertListed = (stage) => {
    const entry = subq()
    assert.ok(entry, `${label} ${stage}: the listed model is missing`)
    assert.equal(entry.contextWindow, 4194304, `${label} ${stage}: the listed window was lost`)
    assert.equal(entry.maxOutput, 4194304, `${label} ${stage}: the listed output ceiling was lost`)
    assert.equal(entry.vision, true, `${label} ${stage}: the listed image input was lost`)
    assert.deepEqual(entry.efforts, ['low', 'high', 'max'], `${label} ${stage}: the listed effort menu was lost`)
  }
  try {
    stores = createRuntimeStores({ dataDir: directory, logger })
    runtime = createModelRuntime({ ...stores, logger, sealedCredential: () => null })
    // A fresh install has only the built-in fallback, not a successful sync.
    const fallback = stores.catalogStore.get().entries
    listingRows = []
    assert.deepEqual(await refresh(periodic), { ok: false, count: fallback.length })
    assert.equal(stores.catalogStore.get().entries, fallback)
    assert.equal(stores.catalogStore.get().at, 0)
    assert.equal(stores.settings.get().catalogSyncedAt, 0)

    listingRows = [bloatedFree, duplicateFree, paid]
    assert.deepEqual(await refresh({ force: true }), { ok: true, count: 1 })
    assertListed('fresh listing')
    const persisted = readCache()
    assert.ok(persisted.at > 0)
    assert.equal(stores.settings.get().catalogSyncedAt, persisted.at)
    assert.deepEqual(persisted.entries, [cachedRow], `${label}: the cache keeps only compact, deduplicated free rows`)

    // The periodic refresh skips a recent listing; it must not rebuild from bare ids.
    const previousEntries = stores.catalogStore.get().entries
    assert.deepEqual(await refresh({ throttleListing: true }), { ok: true, count: 1, skipped: 'recent' })
    assert.equal(listingGets, 2)
    assert.equal(stores.catalogStore.get().entries, previousEntries, `${label}: the throttle does not replace cached rows`)
    assertListed('throttled refresh')

    // A skipped round must report the last attempt, even when the cache is usable.
    for (const [stage, status, rows] of [
      ['HTTP failure', 503, []],
      ['empty', 200, []],
      ['paid only', 200, [paid]],
    ]) {
      listingStatus = status
      listingRows = rows
      const before = listingGets
      assert.deepEqual(await refresh({ force: true }), { ok: false, count: 1 }, `${label} ${stage}`)
      assertListed(stage)
      assert.deepEqual(await refresh(periodic), { ok: false, count: 1, skipped: 'recent' }, `${label} ${stage} skipped`)
      assert.equal(listingGets, before + 1)
      assertListed(`${stage} skipped`)
      assert.equal(stores.settings.get().catalogSyncedAt, persisted.at)
      assert.equal(stores.catalogStore.get().at, persisted.at)
      const cached = readCache()
      assert.equal(cached.at, persisted.at)
      assert.deepEqual(cached.entries, [cachedRow])
    }

    // A restart rebuilds from the cache before any listing answers.
    runtime.dispose(); stores.dispose()
    stores = createRuntimeStores({ dataDir: directory, logger })
    runtime = createModelRuntime({ ...stores, logger, sealedCredential: () => null })
    assertListed('before restart refresh')
    assert.equal(stores.settings.get().catalogSyncedAt, persisted.at)
    listingStatus = 503
    assert.deepEqual(await refresh(periodic), { ok: false, count: 1 })
    assertListed('restart')

    // The 503 alone cannot throttle a retry. The next 200 starts the window even without free rows.
    listingStatus = 200
    listingRows = [paid]
    assert.deepEqual(await refresh(periodic), { ok: false, count: 1 })

    // Concurrent forced calls must bypass the skipped round and share a single new listing.
    listingRows = [paid, { id: 'replacement-free' }]
    const before = listingGets
    const [skipped, forced, shared] = await Promise.all([
      refresh(periodic), refresh({ force: true }), refresh({ force: true }),
    ])
    assert.deepEqual(skipped, { ok: false, count: 1, skipped: 'recent' })
    assert.deepEqual(forced, { ok: true, count: 1 })
    assert.deepEqual(shared, forced)
    assert.deepEqual(await refresh(periodic), { ok: true, count: 1, skipped: 'recent' })
    assert.equal(listingGets, before + 1)
    assert.equal(subq(), undefined, `${label}: a delisted model survived a valid replacement`)
    assert.ok(runtime.state().catalog.some(model => model.id === 'replacement-free'))
    assert.ok(!runtime.state().catalog.some(model => model.id === paid.id))
    const recovered = readCache()
    assert.deepEqual(recovered.entries, [{ id: 'replacement-free' }])
    assert.equal(stores.settings.get().catalogSyncedAt, recovered.at)

    // A cache of bare ids written by an older version still loads.
    runtime.dispose()
    stores.catalogStore.update({ entries: [row.id] })
    runtime = createModelRuntime({ ...stores, logger, sealedCredential: () => null })
    listingStatus = 503
    await runtime.refreshCatalog({ force: true })
    assert.ok(subq(), `${label}: a legacy id cache no longer loads`)
  } finally {
    runtime?.dispose(); stores?.dispose()
    fs.rmSync(directory, { recursive: true, force: true })
  }
}

try {
  await lifecycle('src/core/runtime.js', await import('../src/core/runtime.js'))
  await lifecycle('src/core.js', await import('../src/core.js'))
  console.log('ok free-lane listing metadata persists across throttled refresh, failed listing and restart (source and bundle); legacy id cache still loads')
} finally {
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
}
