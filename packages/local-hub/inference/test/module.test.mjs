import test from 'node:test'
import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'
import { createLlmModule } from '../index.mjs'
import { fakeContext } from '../../engines/llm/test/support.mjs'
import { createRegistry } from '../../registry.mjs'
import { publicJson } from '../../contracts.mjs'

test('explicit module factory registers and emits safe unknown DTOs without starting anything', async () => {
  const f = await fakeContext()
  const registry = await createRegistry(f.ctx, { factories: [ctx => createLlmModule(ctx, { listModels: async () => [{ id: 'tiny', installed: true, modelPath: '/private/model', mmproj: '/private/projector' }] })] })
  try {
    const snapshot = await registry.snapshot(); publicJson(snapshot)
    assert.equal(snapshot[0].state.models[0].vision, null)
    assert.equal(snapshot[0].state.models[0].context, null)
    assert.equal(f.count.spawns, 0)
    assert.equal(typeof registry.engine('llamacpp').withModel, 'function')
    assert.ok(registry.capabilities().every(c => c.state === 'experimental'))
  } finally { await registry.close(); await rm(f.ctx.dataDir, { recursive: true, force: true }) }
})
