import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { createLlamaCppEngine } from '../../engines/llm/llamacpp.mjs'
import { fakeContext, fakeTuning, job } from '../../engines/llm/test/support.mjs'
import { publicJson } from '../../contracts.mjs'

test('llama lifecycle admits only current acknowledged market files and reports untrusted origin', async () => {
  const f = await fakeContext(), modelPath = path.join(f.ctx.dataDir, 'fixture.gguf'), id = `market-${'a'.repeat(64)}`
  await fs.writeFile(modelPath, 'synthetic-fixture')
  let approved = true
  f.ctx.marketModels = { resolve: async requested => approved && requested === id ? { path: modelPath, sha256: 'b'.repeat(64), userApproved: true, trusted: false } : null }
  const engine = createLlamaCppEngine(f.ctx, { metadata: async () => ({}), tune: fakeTuning, pollMs: 10 })
  const request = { modelId: id, modelPath, sha256: 'b'.repeat(64), source: 'market', userApproved: true, trusted: false }
  try {
    await engine.install({}, job())
    await assert.rejects(engine.start({ ...request, userApproved: false }, job()), { code: 'LH_NOT_READY' })
    await assert.rejects(engine.start({ ...request, trusted: true }, job()), { code: 'LH_NOT_READY' })
    assert.equal(f.count.spawns, 0)
    await engine.start(request, job())
    const rows = await engine.models(); publicJson(rows)
    assert.equal(rows[0].source, 'market'); assert.equal(rows[0].trusted, false); assert.equal(rows[0].userApproved, true)
    assert.deepEqual(rows[0].warnings, [{ code: 'MARKET_UNTRUSTED' }])
    await engine.stop(); approved = false
    await assert.rejects(engine.start(request, job()), { code: 'LH_NOT_READY' }); assert.equal(f.count.spawns, 1)
  } finally {
    await engine.close(); assert.match(path.basename(f.ctx.dataDir), /^ofm-llm-/)
    await fs.rm(f.ctx.dataDir, { recursive: true, force: true, maxRetries: 4, retryDelay: 50 })
  }
})
