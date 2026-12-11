import test from 'node:test'
import assert from 'node:assert/strict'
import { createRegistry } from '../registry.mjs'
import { createJobs } from '../jobs.mjs'
import { createEvents } from '../events.mjs'
import { publicJson } from '../contracts.mjs'
import { createHardwareCatalogDownloadsModule } from './module.mjs'
import { createCatalogService } from './index.mjs'
import { GiB } from '../hardware/index.mjs'

test('B0 registry mounts exact routes, jobs and path-free UI DTOs', async () => {
  const events = createEvents(), jobs = await createJobs({ events }), catalog = await createCatalogService()
  const hardware = { snapshot: async () => ({ timestamp: '2026-12-12T00:00:00.000Z', os: 'win32', arch: 'x64', ram: { physicalBytes: 16 * GiB, availableBytes: 8 * GiB }, devices: [], modelVolume: { availableBytes: 10 * GiB } }) }
  const digest = 'a'.repeat(64)
  let ensures = 0, closes = 0
  const downloads = { list: async () => [], installed: () => [], ensure: async () => { ensures++; return { files: [{ path: 'D:\\private\\never-in-DTO', sha256: digest, size: 42 }] } },
    resume: async () => ({ files: [] }), pause: async () => ({ state: 'paused' }), cancel: async () => ({ state: 'cancelled' }), remove: async () => ({ removed: digest }), close: async () => { closes++ } }
  const registry = await createRegistry({ hardware, catalog, downloads, jobs, events }, { factories: [createHardwareCatalogDownloadsModule] })
  const routes = registry.routes()
  assert.equal(routes.length, 11)
  assert.ok(routes.filter(route => route.method === 'POST').every(route => Array.isArray(route.bodyKeys)))
  const view = await routes.find(route => route.path === '/catalog' && route.method === 'GET').handle({})
  assert.equal(publicJson(view).models.length, 21)
  assert.equal(view.models.find(row => row.id === 'qwen4-moe-q4').fit.fits, false)
  const result = await routes.find(route => route.path === '/downloads/start').handle({ body: { entryId: 'fixture' } })
  await jobs.wait(result.jobId)
  const saved = jobs.get(result.jobId)
  assert.equal(saved.state, 'succeeded'); assert.equal(ensures, 1)
  assert.ok(!JSON.stringify(saved).includes('private'))
  assert.equal(saved.result.files[0].sha256, digest)
  await registry.close(); await registry.close(); assert.equal(closes, 1)
  await jobs.close(); events.close()
})
test('injected ports required and errors map to fixed shared vocabulary', async () => {
  await assert.rejects(createHardwareCatalogDownloadsModule({}), { code: 'LH_NOT_READY' })
  const jobs = await createJobs({})
  const module = await createHardwareCatalogDownloadsModule({ jobs, hardware: {}, catalog: { close: async () => {} }, downloads: {
    ensure: async () => { const e = new Error('private source contents'); e.code = 'DL_CATALOG_UNTRUSTED'; throw e }, close: async () => {},
  } })
  const result = await module.routes.find(route => route.path === '/downloads/start').handle({ body: { entryId: 'foo' } })
  await jobs.wait(result.jobId)
  assert.equal(jobs.get(result.jobId).errorCode, 'LH_NOT_READY')
  await module.close(); await jobs.close()
})
