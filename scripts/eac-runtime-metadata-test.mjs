/** EAC model metadata survives a listing refresh and a real cache restart (#825). */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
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
const credential = () => ({ mode: 'worker', base: 'https://fixture.invalid/eac/v1', signingSecret: 'ab'.repeat(32) })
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
} finally {
  runtime?.dispose(); stores?.dispose(); lane.fetch = saved
  fs.rmSync(directory, { recursive: true, force: true })
}
