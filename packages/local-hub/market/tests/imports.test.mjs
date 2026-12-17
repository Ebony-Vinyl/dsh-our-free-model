import test from 'node:test'
import assert from 'node:assert/strict'
import { createMarketImports } from '../imports.mjs'
import { memoryStore } from '../../inference/test/management-support.mjs'

test('cancel or failed persistence cannot leave a newly approved import in memory or durable state', async () => {
  const base = memoryStore(), controller = new AbortController()
  let cancelWrite = true, failWrite = false
  const store = { ...base, write: async (area, name, value) => {
    if (failWrite) throw new Error('fixture-storage-failure')
    await base.write(area, name, value)
    if (cancelWrite && value.imports.length) { cancelWrite = false; controller.abort() }
  } }
  const imports = await createMarketImports({ store }), plan = { id: 'fixture/model', revision: 'a'.repeat(40), files: [{ name: 'model.gguf', size: 16, sha256: 'b'.repeat(64), kind: 'weights', quant: 'Q4_K_M' }],
    license: 'unknown', commercialOk: null, gated: null, warnings: ['MARKET_UNTRUSTED'] }, result = { files: [{ name: 'model.gguf', size: 16, sha256: 'b'.repeat(64) }] }
  await assert.rejects(imports.register(plan, result, { signal: controller.signal }))
  assert.deepEqual(imports.list(), []); assert.deepEqual((await store.read('state', 'market-imports.json')).imports, [])
  failWrite = true; await assert.rejects(imports.register(plan, result))
  assert.deepEqual(imports.list(), [])
  await imports.close()
})
