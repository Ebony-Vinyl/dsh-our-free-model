import test from 'node:test'
import assert from 'node:assert/strict'
import { rm } from 'node:fs/promises'
import { join } from 'node:path'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createLlmModule } from '../index.mjs'
import { fakeContext } from '../../engines/llm/test/support.mjs'
import { createRegistry } from '../../registry.mjs'
import { publicJson } from '../../contracts.mjs'
import { createJobs } from '../../jobs.mjs'
import { createHubApi, API_PREFIX } from '../../api.mjs'
import { memoryStore } from './management-support.mjs'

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

test('management start jobs retain memory diagnostics after reload and default auto-fit warnings', async () => {
  const G = 1024 ** 3, M = 1024 ** 2, f = await fakeContext(), store = memoryStore()
  const jobs = await createJobs({ store })
  f.ctx.jobs = jobs
  f.ctx.hardware = { snapshot: async () => ({ ram: { physicalBytes: 16 * G, availableBytes: Math.floor(1.46 * G) }, devices: [] }) }
  f.ctx.signal = new AbortController().signal
  const meta = { architecture: 'llama', n_layers: 32, n_ctx_train: 32768, embedding_length: 576, n_head: 9, n_head_kv: 3,
    tensors: Array.from({ length: 32 }, (_, i) => ({ name: `blk.${i}.attn_q.weight`, size: 201 * M / 32 })) }
  let tuning = { context: 4096 }
  const registry = await createRegistry(f.ctx, { factories: [ctx => createLlmModule(ctx, {
    engineOptions: { metadata: async () => meta, pollMs: 10 }, getModel: async id => ({ id, installed: true, modelPath: join(ctx.dataDir, 'tiny.gguf'), tuning }),
  })] })
  const api = createHubApi({ ctx: f.ctx, registry, status: () => ({ state: 'ready' }) })
  const server = createServer((req, res) => { void api(req, res, { authenticated: true, privileged: true }) })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const call = (path, body) => fetch(`http://127.0.0.1:${server.address().port}${API_PREFIX}${path}`, {
    method: body === undefined ? 'GET' : 'POST', headers: { 'content-type': 'application/json', 'x-ofm-lang': 'en' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(10000),
  })
  let reopened
  try {
    await registry.engine('llamacpp').install({})
    const response = await call('/llm/start', { modelId: 'tiny' })
    assert.equal(response.status, 200)
    const queued = await response.json(), failed = await jobs.wait(queued.id)
    assert.equal(failed.state, 'failed'); assert.equal(failed.errorCode, 'LH_MEMORY_BUDGET')
    assert.deepEqual(failed.diagnostics, { requiredBytes: 1661657416, availableBytes: 1567663063, suggestedContext: 512 })
    assert.equal(f.count.spawns, 0)
    assert.deepEqual((await (await call(`/jobs/${failed.id}`)).json()).job.diagnostics, failed.diagnostics)
    reopened = await createJobs({ store }); assert.deepEqual(reopened.get(failed.id).diagnostics, failed.diagnostics)
    const direct = await call('/llm/chat', { modelId: 'tiny', messages: [{ role: 'user', content: 'hello' }] })
    assert.equal(direct.status, 409)
    const error = (await direct.json()).error
    assert.equal(error.code, 'LH_MEMORY_BUDGET'); assert.match(error.message, /reduce the context/); assert.deepEqual(error.diagnostics, failed.diagnostics)
    tuning = undefined
    const accepted = await (await call('/llm/start', { modelId: 'tiny' })).json(), started = await jobs.wait(accepted.id)
    assert.equal(started.state, 'succeeded'); assert.equal(started.result.context, 512)
    assert.equal(started.result.warnings[0].code, 'CONTEXT_AUTO_REDUCED'); publicJson(started)
    assert.equal(f.count.spawns, 1)
  } finally {
    await jobs.close(); await reopened?.close(); await registry.close()
    server.closeAllConnections(); await new Promise(resolve => server.close(resolve))
    await rm(f.ctx.dataDir, { recursive: true, force: true })
  }
})
