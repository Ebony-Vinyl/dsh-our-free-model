/** EAC model metadata survives a listing refresh and a real cache restart (#825). */
import './lib/offline-preload.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { mock } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { get as httpGet } from 'node:http'
import { json } from 'node:stream/consumers'

// The runtime snapshots lane URLs on import. Static siblings can run while
// fake-kernel is still awaiting its loopback ports, so load the product last.
const localBase = 'http://127.0.0.1:9'
for (const key of ['OUR_FREE_MODEL_BASE', 'OUR_FREE_MODEL_KILO_BASE', 'OFM_EXTENSIONS_REGISTRY', 'OFM_MARKET_STATS_ENDPOINT']) {
  process.env[key] = localBase
}
const { callRoute, fakeContext, until } = await import('./lib/fake-kernel.mjs')
const { createRuntimeStores, createModelRuntime } = await import('../src/core/runtime.js')
const { lane } = await import('../src/eac.js')
const { EAC_USER_FILE, writeEacUser } = await import('../src/eac-user.js')
const { buildEacCatalog } = await import('../src/catalog.js')
const { publicModelRows } = await import('../src/core/completion.js')
assert.equal((await import('../src/upstream.js')).UPSTREAM_BASE, localBase)

const marks = { x_ofm_recommended: true, x_ofm_popular: true, x_ofm_badge: 'hot', x_ofm_sort_weight: 0 }
const ids = ['opencode/glm-5.3-flash-free', 'test/b', 'test/c', 'test/d']
const entries = buildEacCatalog([{ id: ids[0], x_ofm_badge: 'invalid', x_ofm_popular: 1, x_ofm_recommended: 'true', x_ofm_sort_weight: Infinity },
  { id: ids[1], x_ofm_badge: 'new', x_ofm_sort_weight: 4 }, { id: ids[2], ...marks }, { id: ids[3], x_ofm_badge: 'fast', x_ofm_sort_weight: 4 }])
assert.deepEqual(entries.map(e => e.id), [ids[2], ids[1], ids[3], ids[0]])
assert.ok(entries[0].hot && entries[1].isNew && entries[2].fast)
for (const key of ['pinned', 'popular', 'hot', 'isNew', 'fast', 'sortWeight']) assert.equal(entries[3][key], undefined)
assert.deepEqual(buildEacCatalog(ids.map(id => ({ id }))).map(e => e.id), ids)
const list = allowed => publicModelRows({ catalog: entries, settings: {}, membership: { 'our-free-model': allowed } })
assert.deepEqual(list([ids[0]]).map(e => e.id), [ids[0]])
for (const [key, value] of Object.entries(marks)) assert.equal(list(ids)[0][key], value)

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-eac-metadata-'))
const logger = { warn() {}, info() {} }
const row = { ...marks, id: 'openai/runtime-fixture', context_length: 400000, max_output: 64000, modalities: { input: ['text', 'image'] } }
const credential = () => ({ mode: 'worker', base: 'https://fixture.invalid/eac/v1', signingSecret: 'ab'.repeat(32), userToken: null })
const saved = lane.fetch
let stores, runtime
try {
  lane.fetch = async () => new Response(JSON.stringify({ data: [row] }), { headers: { 'content-type': 'application/json' } })
  stores = createRuntimeStores({ dataDir: directory, logger })
  runtime = createModelRuntime({ ...stores, logger, sealedCredential: credential })
  await runtime.refreshSealedLane()
  const first = runtime.catalog.find(model => model.id === row.id)
  assert.equal(first.contextWindow, 400000)
  assert.equal(first.maxOutput, 64000)
  assert.equal(first.vision, true)
  assert.deepEqual(stores.catalogStore.get().sealIds, [row])
  runtime.dispose(); stores.dispose()
  stores = createRuntimeStores({ dataDir: directory, logger })
  runtime = createModelRuntime({ ...stores, logger, sealedCredential: credential })
  const restored = runtime.catalog.find(model => model.id === row.id)
  assert.equal(restored.contextWindow, first.contextWindow)
  assert.equal(restored.maxOutput, first.maxOutput)
  assert.ok(restored.pinned && restored.popular && restored.hot && restored.sortWeight === 0)
  assert.equal(restored.vision, true)
  runtime.dispose()
  stores.catalogStore.update({ sealIds: ['openai/legacy-fixture', '[object Object]', {}] })
  runtime = createModelRuntime({ ...stores, logger, sealedCredential: credential })
  assert.ok(runtime.catalog.some(model => model.id === 'openai/legacy-fixture'))
  assert.ok(!runtime.catalog.some(model => model.id.includes('[object ')))
  console.log('ok EAC row context/output/image metadata persists across refresh/restart; legacy ID cache remains supported')
  runtime.dispose()
  const interval = 30 * 60_000
  const replacement = { ...row, id: 'openai/replacement' }
  const published = []
  let userToken = null
  let calls = 0
  let finish
  let signal
  lane.fetch = async (url, options) => {
    assert.equal(new URL(url).pathname, '/eac/v1/models')
    calls++
    signal = options.signal
    return new Promise(resolve => { finish = resolve })
  }
  mock.timers.enable({ apis: ['setInterval'] })
  runtime = createModelRuntime({ ...stores, logger, sealedCredential: () => ({ ...credential(), userToken }),
    onTopology: () => published.push(runtime.state().catalog.filter(model => model.channel === 'eac').map(model => model.id)),
    accountChannelRuntime: { catalog: () => [], refresh: () => assert.fail('unexpected account refresh') },
  })
  runtime.startSealedRefresh()
  runtime.startSealedRefresh()
  mock.timers.tick(interval - 1)
  assert.equal(calls, 0)
  mock.timers.tick(1)
  assert.equal(calls, 1)
  finish(new Response('unavailable', { status: 503 }))
  await nextTurn()
  assert.deepEqual(published.at(-1), ['openai/legacy-fixture'])
  mock.timers.tick(interval)
  const concurrent = runtime.refreshSealedLane()
  assert.equal(calls, 2)
  finish(Response.json({ data: [replacement] }))
  await concurrent
  assert.deepEqual(published.at(-1), [replacement.id])
  assert.deepEqual(stores.catalogStore.get().sealIds, [replacement])
  assert.ok(runtime.publicModelRows().some(model => model.id === replacement.id))
  assert.ok(!runtime.publicModelRows().some(model => model.id === 'openai/legacy-fixture'))
  mock.timers.tick(interval)
  assert.equal(calls, 3)
  finish(Response.json({ data: [{}, { id: '   ' }] }))
  await nextTurn()
  assert.deepEqual(published.at(-1), [replacement.id])
  const malformed = runtime.refreshSealedLane()
  finish(Response.json({ error: { message: 'temporarily unavailable' }, models: [] }))
  await malformed
  assert.deepEqual(published.at(-1), [replacement.id])
  mock.timers.tick(interval)
  assert.equal(calls, 5)
  finish(Response.json({ data: [] }))
  await nextTurn()
  assert.deepEqual(published.at(-1), [])
  mock.timers.tick(interval)
  assert.equal(calls, 6)
  runtime.dispose()
  assert.equal(signal.aborted, true)
  finish(Response.json({ data: [row] }))
  await nextTurn()
  mock.timers.tick(interval)
  assert.equal(calls, 6)
  assert.deepEqual(stores.catalogStore.get().sealIds, [])
  console.log('ok EAC 30-minute refresh keeps cache on failure, replaces equal-size rosters, coalesces requests and stops on disposal')

  runtime = createModelRuntime({ ...stores, logger, sealedCredential: () => ({ ...credential(), userToken }) })
  const previous = runtime.refreshSealedLane()
  const finishPrevious = finish
  userToken = 'fixture-new-user'
  const current = runtime.refreshSealedLane()
  assert.notEqual(finishPrevious, finish)
  finish(Response.json({ data: [replacement] }))
  await current
  finishPrevious(Response.json({ data: [row] }))
  await previous
  assert.deepEqual(stores.catalogStore.get().sealIds, [replacement])
  assert.deepEqual(runtime.catalog.filter(model => model.channel === 'eac').map(model => model.id), [replacement.id])
  console.log('ok EAC late responses from a previous login cannot replace the new roster')
} finally {
  mock.timers.reset()
  runtime?.dispose(); stores?.dispose(); lane.fetch = saved
  fs.rmSync(directory, { recursive: true, force: true })
}

/** Drive the host caches and their actual readers, including the legacy plugin bundle. */
async function checkDirectoryAccess(plugin) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-eac-visibility-'))
  const dataDir = plugin ? path.join(home, 'our-free-model') : home
  const previousHome = process.env.DSH_HOME
  process.env.DSH_HOME = home
  const proxy = lane.proxy
  const managed = { id: 'eac-managed/sample', vision: true, x_ofm_badge: 'new' }
  const chat = { id: 'eac-managed/mimo-chat', vision: false }
  const expected = [row, managed, chat]
  const checkInputs = picker => {
    assert.deepEqual(picker.find(model => model.id === managed.id)?.inputModalities, ['text', 'image'])
    assert.deepEqual(picker.find(model => model.id === chat.id)?.inputModalities, ['text'])
  }
  const verified = () => Response.json({ authorized: true, starred: true })
  const uncertain = () => Response.json({ authorized: true, starred: true, unverified: true })
  const denied = () => Response.json({ error: { code: 'star_required' } }, { status: 403 })
  let reply = uncertain, rejectAt, read, models, adapter, refresh, close
  const calls = { main: 0, extra: 0, status: 0 }
  lane.proxy = null
  lane.fetch = async url => {
    const route = new URL(url).pathname
    if (route.endsWith('/auth/status')) { calls.status++; return reply() }
    if (route.endsWith('/v1/eac/models')) {
      calls.extra++
      return rejectAt === 'extra' ? denied() : Response.json({ data: [
        { id: 'sample', kind: 'vision', x_ofm_badge: 'new' },
        { id: 'mimo-chat', kind: 'chat' },
        { id: 'generator', kind: 'image' },
        { id: '/bad-id', kind: 'vision' },
      ] })
    }
    if (route.endsWith('/v1/models')) {
      calls.main++
      return rejectAt === 'main' ? denied() : Response.json({ data: [row] }, { headers: { 'x-ofm-model-directory': '1' } })
    }
    return Response.json({ data: [] })
  }
  try {
    assert.ok(writeEacUser({ token: 'offline-user' }, path.join(dataDir, EAC_USER_FILE)))
    if (plugin) {
      const { PluginUpdater } = await import('../src/updater.js')
      // An unpacked test tree is never an upgrade target.
      mock.method(PluginUpdater.prototype, 'retryDeferredCleanup', () => [])
      mock.method(globalThis, 'fetch', async () => Response.json({ data: [] }))
      const { apply, inject } = await import('../index.js')
      const ctx = fakeContext({ inject, profileContext: { name: 'desktop', home } })
      close = async () => { for (const dispose of [...ctx.__disposers].reverse()) await dispose() }
      mock.timers.enable({ apis: ['setInterval'] })
      apply(ctx, {})
      const prefix = () => ctx.__captured.serverRoutes.find(route => route.kind === 'prefix')
      await until(() => calls.extra === 1 && !!prefix())
      await nextTurn()
      read = async route => {
        const result = await callRoute(prefix().handler, 'GET', '/api/our-free-model/' + route)
        assert.equal(result.status, 200)
        return result.json
      }
      adapter = ctx.__captured.adapters[0].adapter
      refresh = async () => { mock.timers.tick(30 * 60_000); await nextTurn() }
    } else {
      const { startStandalone } = await import('../packages/standalone/service.mjs')
      const forwardKey = 'offline-only-'.repeat(4)
      fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ forwardKey, managementKey: 'offline-management-'.repeat(3) }))
      const service = await startStandalone({ dataDir, port: 0, refresh: false, nativeCandidate: false, logger })
      close = () => service.close()
      assert.equal(new URL(service.url).hostname, '127.0.0.1')
      const get = async route => {
        // Keep loopback management requests direct even with Node's global proxy enabled.
        const result = await new Promise((resolve, reject) => {
          httpGet(service.url + route, {
            agent: false, headers: { authorization: 'Bearer ' + forwardKey, connection: 'close' },
            signal: AbortSignal.timeout(8000),
          }, resolve).on('error', reject)
        })
        assert.equal(result.statusCode, 200)
        return json(result)
      }
      read = route => get('/api/management/' + route)
      models = async () => (await get('/v1/models')).data
      adapter = service.runtime.adapter
      refresh = () => service.runtime.refreshSealedLane()
      await refresh()
    }
    const status = () => read('eac/status')
    const inspect = async (visible, includePicker = true) => {
      const before = calls.status
      const check = rows => {
        for (const { id } of expected) assert.equal(rows.some(model => model.id === id), visible, id)
      }
      check((await read('summary')).catalog)
      if (models) check(await models())
      assert.equal(calls.status, before)
      if (!includePicker) return
      // Only the plugin picker may initiate a new verification when the cache is stale.
      const picker = await adapter.listModels('our-free-model')
      check(picker)
      if (!plugin || visible) assert.equal(calls.status, before)
      if (visible) {
        const shared = picker.find(model => model.id === row.id)
        assert.deepEqual([shared.contextWindow, shared.maxOutput], [row.context_length, row.max_output])
        assert.ok(shared.inputModalities.includes('image'))
        checkInputs(picker)
        assert.deepEqual((await adapter.resolveModel('our-free-model', managed.id)).inputModalities, ['text', 'image'])
      }
    }
    await inspect(false)
    reply = verified
    await status()
    await inspect(true)
    for (const part of ['main', 'extra']) for (const recoverFirst of [false, true]) {
      const late = Promise.withResolvers()
      const before = { ...calls }
      reply = () => late.promise
      const pending = status()
      await until(() => calls.status > before.status)
      reply = uncertain
      rejectAt = part
      await refresh()
      assert.equal(calls.status, before.status + 1)
      // Read synchronous lists first. A plugin picker refresh would supersede the pending status.
      await inspect(false, !plugin)
      if (recoverFirst) {
        await inspect(false)
        reply = verified
        await status()
        late.resolve(new Response(null, { status: 503 }))
        assert.equal((await pending).starred, true)
      } else {
        late.resolve(verified())
        assert.equal((await pending).unverified, true)
        await inspect(false)
        reply = () => new Response(null, { status: 503 })
        assert.equal((await status()).unverified, true)
        await inspect(false)
        reply = verified
        await status()
      }
      await inspect(true)
      assert.deepEqual([calls.main - before.main, calls.extra - before.extra], [1, part === 'extra' ? 1 : 0])
      console.log('ok', plugin ? 'plugin' : 'standalone', part, recoverFirst ? 'recovery before old failure' : 'old success before recovery')
    }
    await close()
    close = undefined
    const reopened = createRuntimeStores({ dataDir, logger })
    let access
    const restored = createModelRuntime({ ...reopened, logger, sealedCredential: credential, readCatalogAccess: () => access })
    try {
      assert.deepEqual(reopened.catalogStore.get().sealIds, expected)
      assert.deepEqual(restored.catalog.filter(model => model.channel === 'eac'), buildEacCatalog(expected))
      const picker = await restored.adapter.listModels('our-free-model')
      assert.ok(expected.every(entry => !picker.some(model => model.id === entry.id)))
      access = { available: true, mode: 'worker', authorized: true, starred: true, checkedAt: Date.now() }
      checkInputs(await restored.adapter.listModels('our-free-model'))
    } finally { restored.dispose(); reopened.dispose() }
  } finally {
    await close?.()
    mock.timers.reset()
    mock.restoreAll()
    lane.fetch = saved
    lane.proxy = proxy
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    fs.rmSync(home, { recursive: true, force: true })
  }
}

await checkDirectoryAccess(false)
await checkDirectoryAccess(true)
