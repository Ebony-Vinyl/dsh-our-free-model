import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import { createMediaGallery } from '../gallery.mjs'
import { createMediaJobs } from '../jobs.mjs'
import { diskPreflight } from '../storage.mjs'
import { createJobs } from '../../jobs.mjs'
import { createEvents } from '../../events.mjs'
import { MediaError, pause } from '../errors.mjs'
import { png, unprotectedTestRoot } from './fakes.mjs'

export async function temporary(t) {
  const base = path.resolve(tmpdir()), directory = await fs.mkdtemp(path.join(base, 'ofm-media-test-'))
  t.after(async () => {
    const relative = path.relative(base, path.resolve(directory))
    assert(relative && !relative.startsWith('..') && !path.isAbsolute(relative))
    await fs.rm(directory, { recursive: true, force: true })
  })
  return directory
}
test('gallery persists private metadata, lists originals, enforces quota/integrity/ownership and deletes', async t => {
  const dataDir = await temporary(t), gallery = createMediaGallery({ dataDir, quotaBytes: 10000, protectDirectory: unprotectedTestRoot, preflight: async () => {} })
  const item = await gallery.save({ bytes: png(), mime: 'image/png' }, { prompt: 'boat', negative: 'blur', seed: 42, modelId: 'sdxl-base-1.0', workflowHash: 'a'.repeat(64) })
  assert.equal((await gallery.list()).total, 1); assert.equal((await gallery.get(item.id)).metadata.prompt, 'boat')
  assert.equal((await gallery.get(item.id)).width, 1); assert.match(item.handle, /^gallery\//)
  assert((await gallery.readArtifact(item.id)).bytes.equals(png()))
  await assert.rejects(gallery.get('../secret'), { reason: 'INVALID_INPUT' })
  const file = path.join(dataDir, 'gallery', `${item.id}.png`)
  await fs.writeFile(file, Buffer.alloc(100))
  await assert.rejects(gallery.readArtifact(item.id), { reason: 'INTEGRITY_FAILED' })
  await gallery.delete(item.id); assert.equal((await gallery.list()).total, 0)
  const quota = createMediaGallery({ dataDir, quotaBytes: 1, protectDirectory: unprotectedTestRoot, preflight: async () => {} })
  await assert.rejects(quota.save({ bytes: png(), mime: 'image/png' }), { reason: 'INSUFFICIENT_DISK' })
})
test('gallery rejects hardlinked files and aborted save, disk admission uses free available bytes', async t => {
  const dataDir = await temporary(t), gallery = createMediaGallery({ dataDir, protectDirectory: unprotectedTestRoot, preflight: async () => {} })
  const item = await gallery.save({ bytes: png(), mime: 'image/png' })
  const file = path.join(dataDir, 'gallery', `${item.id}.png`), external = path.join(dataDir, 'other.png')
  await fs.link(file, external)
  await assert.rejects(gallery.readArtifact(item.id), { code: 'HELPER_FILE_BOUNDARY' })
  await fs.unlink(external)
  const controller = new AbortController(); controller.abort()
  await assert.rejects(gallery.save({ bytes: png(), mime: 'image/png' }, {}, controller.signal), { reason: 'CANCELLED' })
  await assert.rejects(diskPreflight(dataDir, 20, { reserveBytes: 5, statfs: async () => ({ bsize: 1n, bavail: 24n }) }), { reason: 'INSUFFICIENT_DISK' })
  assert.equal((await diskPreflight(dataDir, 20, { reserveBytes: 5, statfs: async () => ({ bsize: 1n, bavail: 25n }) })).requiredBytes, 20)
})
test('shared B0 jobs own media state, single generation lane, lease granted and released after stop', async t => {
  const dataDir = await temporary(t), events = createEvents(), records = []
  events.subscribe(event => {
    records.push(event)
    if (event.type === 'vram.request') events.publish('vram.granted', { leaseId: event.data.leaseId, jobId: event.data.jobId, granted: true })
  })
  const jobs = await createJobs({ events }), gallery = createMediaGallery({ dataDir, protectDirectory: unprotectedTestRoot, preflight: async () => {} })
  t.after(() => jobs.close())
  let running = 0, peak = 0, stopped = 0, state = 'ready'
  const engine = { status: () => ({ state, backend: 'cuda' }), start: async () => { state = 'running' }, stop: async () => { state = 'ready'; stopped++ } }
  const queue = createMediaJobs({ dataDir, jobs, events, clock: Date.now }, { engines: new Map([['sdcpp', engine]]), gallery, protectDirectory: unprotectedTestRoot,
    execute: async (_request, job) => {
      running++; peak = Math.max(peak, running)
      try { job.update({ phase: 'generate', progress: { done: 1, total: 4, unit: 'step' } }); await pause(4, job.signal); return { artifacts: [{ bytes: png(), mime: 'image/png' }], parameters: { prompt: 'boat', seed: 42 }, workflowHash: 'b'.repeat(64) } }
      finally { running-- }
    } })
  const spec = { kind: 'image', engineId: 'sdcpp', modelId: 'sdxl-base-1.0', workflowId: 'sdxl-txt2img', params: {} }
  const first = queue.submit(spec), second = queue.submit(spec)
  const [a, b] = await Promise.all([jobs.wait(first.id), jobs.wait(second.id)])
  assert.equal(a.state, 'succeeded'); assert.equal(b.state, 'succeeded'); assert.equal(peak, 1); assert.equal(stopped, 2)
  const requested = records.filter(event => event.type === 'vram.request'), released = records.filter(event => event.type === 'vram.released')
  assert.equal(requested.length, 2); assert.equal(released.length, 2); assert.equal(requested[0].data.leaseId, released[0].data.leaseId)
  assert(!JSON.stringify(records).includes('boat')) // SSE never leaks prompt
  assert.equal((await gallery.list()).total, 2)
  await queue.close()
})
test('queue full, failed retry, queued cancel and no-grant fail without generation', async t => {
  const dataDir = await temporary(t), events = createEvents(), jobs = await createJobs({ events })
  t.after(() => jobs.close())
  const gallery = createMediaGallery({ dataDir, protectDirectory: unprotectedTestRoot, preflight: async () => {} })
  const engine = { status: () => ({ state: 'running', backend: 'cpu' }), stop: async () => {} }
  let calls = 0
  const queue = createMediaJobs({ dataDir, jobs, events }, { engines: new Map([['sdcpp', engine]]), gallery, protectDirectory: unprotectedTestRoot, maxQueuedPerEngine: 1,
    execute: async () => { calls++; throw new MediaError('UPSTREAM_ERROR') } })
  const spec = { kind: 'image', engineId: 'sdcpp', modelId: 'sdxl-base-1.0', workflowId: 'sdxl-txt2img', params: {} }
  const first = queue.submit(spec)
  assert.throws(() => queue.submit(spec), { reason: 'QUEUE_FULL' })
  assert.equal((await jobs.wait(first.id)).state, 'failed')
  const retry = await queue.retry(first.id)
  assert.notEqual(retry.id, first.id); assert.equal((await jobs.wait(retry.id)).state, 'failed'); assert.equal(calls, 2)
  const pending = queue.submit(spec); jobs.cancel(pending.id)
  assert.equal((await jobs.wait(pending.id)).state, 'cancelled'); assert.equal(calls, 2)
  await queue.close()
  const gpu = createMediaJobs({ dataDir, jobs, events }, { engines: new Map([['sdcpp', { ...engine, status: () => ({ state: 'running', backend: 'cuda' }) }]]), gallery,
    protectDirectory: unprotectedTestRoot, leaseTimeoutMs: 5, execute: async () => { calls++; return {} } })
  const refused = gpu.submit(spec)
  assert.equal((await jobs.wait(refused.id)).state, 'failed'); assert.equal(calls, 2)
  await gpu.close()
})
test('unconfirmed GPU stop blocks later generations and never publishes released or leaves outputs', async t => {
  const dataDir = await temporary(t), events = createEvents(), records = [], jobs = await createJobs({ events })
  t.after(() => jobs.close())
  events.subscribe(event => { records.push(event); if (event.type === 'vram.request') events.publish('vram.granted', { leaseId: event.data.leaseId, jobId: event.data.jobId, granted: true }) })
  const gallery = createMediaGallery({ dataDir, protectDirectory: unprotectedTestRoot, preflight: async () => {} })
  const engine = { status: () => ({ state: 'running', backend: 'cuda' }), stop: async () => { throw new Error('self-authored stop failure') } }
  const queue = createMediaJobs({ dataDir, events, jobs }, { engines: new Map([['sdcpp', engine]]), gallery, protectDirectory: unprotectedTestRoot,
    execute: async () => ({ artifacts: [{ bytes: png(), mime: 'image/png' }], parameters: {}, workflowHash: 'd'.repeat(64) }) })
  const spec = { kind: 'image', engineId: 'sdcpp', modelId: 'sdxl-base-1.0', workflowId: 'sdxl-txt2img', params: {} }
  const job = queue.submit(spec)
  assert.equal((await jobs.wait(job.id)).state, 'failed')
  assert(!records.some(event => event.type === 'vram.released'))
  assert.equal((await gallery.list()).total, 0)
  assert.throws(() => queue.submit(spec), { reason: 'INSUFFICIENT_VRAM' })
  await queue.close()
})
test('media disk preflight runs before starting any engine or requesting VRAM', async t => {
  const dataDir = await temporary(t), events = createEvents(), jobs = await createJobs({ events }), records = []
  t.after(() => jobs.close()); events.subscribe(value => records.push(value))
  let starts = 0, generations = 0
  const engine = { status: () => ({ state: 'ready', backend: 'cuda' }), start: async () => { starts++ }, stop: async () => {} }
  const queue = createMediaJobs({ dataDir, events, jobs }, { engines: new Map([['sdcpp', engine]]), gallery: {}, protectDirectory: unprotectedTestRoot,
    preflight: async () => { throw new MediaError('INSUFFICIENT_DISK') }, execute: async () => { generations++; return {} } })
  const job = queue.submit({ kind: 'video', engineId: 'sdcpp', modelId: 'wan21-t2v-1p3b', workflowId: 'wan21-1p3b-txt2vid' })
  assert.equal((await jobs.wait(job.id)).state, 'failed'); assert.equal(starts, 0); assert.equal(generations, 0)
  assert(!records.some(record => record.type === 'vram.request'))
  await queue.close()
})
