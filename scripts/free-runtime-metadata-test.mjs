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
let listingStatus = 200
const originalListing = { object: 'list', data: [bloatedFree, duplicateFree, paid] }
let listingBody = originalListing
let listingGets = 0
const server = http.createServer((request, response) => {
  if (request.method === 'GET' && request.url === '/inference/v1/models') {
    listingGets++
    if (listingStatus !== 200) { response.writeHead(listingStatus).end('unavailable'); return }
    response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(listingBody))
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
  listingBody = originalListing
  listingGets = 0
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-free-metadata-'))
  let stores, runtime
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
    await runtime.refreshCatalog({ force: true })
    assertListed('fresh listing')
    const persisted = JSON.parse(fs.readFileSync(path.join(directory, 'catalog.json'), 'utf8'))
    assert.deepEqual(persisted.entries, [cachedRow], `${label}: the cache keeps only compact, deduplicated free rows`)

    // The periodic refresh skips a recent listing; it must not rebuild from bare ids.
    const previousEntries = stores.catalogStore.get().entries
    const throttled = await runtime.refreshCatalog({ throttleListing: true, report: true })
    assert.equal(throttled.sources.free.skipped, 'recent')
    assert.equal(listingGets, 1)
    assert.equal(stores.catalogStore.get().entries, previousEntries, `${label}: the throttle does not replace cached rows`)
    assertListed('throttled refresh')

    // A failed listing keeps the cached catalog, capabilities included.
    listingStatus = 503
    await runtime.refreshCatalog({ force: true })
    assert.equal(listingGets, 2)
    assertListed('failed listing')

    // A restart rebuilds from the cache before any listing answers.
    runtime.dispose(); stores.dispose()
    stores = createRuntimeStores({ dataDir: directory, logger })
    runtime = createModelRuntime({ ...stores, logger, sealedCredential: () => null })
    await runtime.refreshCatalog({ force: true })
    assertListed('restart')

    // A cache of bare ids written by an older version still loads.
    runtime.dispose()
    stores.catalogStore.update({ entries: [row.id] })
    runtime = createModelRuntime({ ...stores, logger, sealedCredential: () => null })
    await runtime.refreshCatalog({ force: true })
    assert.ok(subq(), `${label}: a legacy id cache no longer loads`)

    listingStatus = 200
    await runtime.refreshCatalog({ force: true })
    const cacheBefore = stores.catalogStore.get().entries
    const syncBefore = stores.settings.get().catalogSyncedAt
    for (const [status, body] of [[200, { data: [paid] }], [200, { data: [] }], [200, { error: 'unknown' }], [503, {}]]) {
      listingStatus = status
      listingBody = body
      const refresh = await runtime.refreshCatalog({ force: true, report: true })
      assert.deepEqual(refresh.sources.free, { ok: false, count: 1 })
      assert.strictEqual(stores.catalogStore.get().entries, cacheBefore)
      assert.equal(stores.settings.get().catalogSyncedAt, syncBefore)
      assertListed('unconfirmed listing')
      const getsBefore = listingGets
      const reread = await runtime.refreshCatalog({ throttleListing: true, report: true })
      assert.deepEqual(reread.sources.free, { ok: false, count: 1, skipped: 'recent' })
      assert.equal(listingGets, getsBefore)
    }
    listingStatus = 200
    listingBody = { data: [{ id: 'replacement-fixture-free' }] }
    const confirmed = await runtime.refreshCatalog({ force: true, report: true })
    assert.deepEqual(confirmed.sources.free, { ok: true, count: 1 })
    assert.equal(subq(), undefined)
    assert.deepEqual(stores.catalogStore.get().entries.map(entry => entry.id), ['replacement-fixture-free'])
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
