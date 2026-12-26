/** EAC model metadata survives a listing refresh and a real cache restart (#825). */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { mock } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { createRuntimeStores, createModelRuntime } from '../src/core/runtime.js'
import { lane } from '../src/eac.js'

import { buildEacCatalog } from '../src/catalog.js'
import { publicModelRows } from '../src/core/completion.js'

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
