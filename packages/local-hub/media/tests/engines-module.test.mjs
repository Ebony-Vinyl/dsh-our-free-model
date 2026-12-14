import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import { tmpdir } from 'node:os'
import http from 'node:http'
import { createHash } from 'node:crypto'
import { createMediaEngine } from '../../engines/media/index.mjs'
import { MEDIA_DESCRIPTORS, MEDIA_RELEASES, releaseFor } from '../../engines/media/descriptors.mjs'
import { createMediaModule, mediaService } from '../index.mjs'
import { createMediaGateway } from '../gateway.mjs'
import { createMediaGallery } from '../gallery.mjs'
import { createRegistry } from '../../registry.mjs'
import { createHubApi } from '../../api.mjs'
import { createEvents } from '../../events.mjs'
import { createJobs } from '../../jobs.mjs'
import { publicJson } from '../../contracts.mjs'
import { directLoopbackFetch } from '../transport.mjs'
import { projectMediaInventory } from '../inventory.mjs'
import { createArchive } from '../../shared/archive.mjs'
import { fakeSdcpp, jobContext, png, webm, unprotectedTestRoot, server } from './fakes.mjs'

async function temporary(t, beforeRemove = async () => {}) {
  const base = path.resolve(tmpdir()), dir = await fs.mkdtemp(path.join(base, 'ofm-media-engine-'))
  t.after(async () => { await beforeRemove(); assert(!path.relative(base, dir).startsWith('..')); await fs.rm(dir, { recursive: true, force: true }) })
  return dir
}
test('catalog pins real publisher size/digest and refuses Linux CUDA; missing ports are explicit', async () => {
  const entry = releaseFor('media/sdcpp/win32-x64-cpu', { os: 'win32', arch: 'x64' })
  assert.equal(entry.files[0].size, 20597740); assert.match(entry.files[0].sha256, /^[a-f0-9]{64}$/)
  assert.throws(() => releaseFor('media/sdcpp/linux-x64-cuda', { os: 'linux', arch: 'x64' }), { reason: 'ASSET_UNAVAILABLE' })
  const engine = createMediaEngine({ dataDir: '/not-read', signal: new AbortController().signal }, 'sdcpp')
  await assert.rejects(engine.install({ entryId: entry.id }, jobContext()), { reason: 'HOST_PORT_MISSING' })
  await engine.close()
})
test('fake install rehashes archive/tree; owned launch records health; restart detects tampering', async t => {
  const dataDir = await temporary(t), fake = await fakeSdcpp(); t.after(fake.close)
  const marker = Buffer.from('self-authored nonexecutable test marker'), archiveHash = createHash('sha256').update(marker).digest('hex')
  const archive = path.join(dataDir, 'downloads', 'fixture.zip'); await fs.mkdir(path.dirname(archive)); await fs.writeFile(archive, marker)
  const release = { id: 'media/fixture', engineId: 'sdcpp', version: 'fake-1', backend: 'cpu', format: 'zip', executable: 'sd-server.exe', maxExtractedBytes: 1024,
    files: [{ name: 'fixture.zip', size: marker.length, sha256: archiveHash }] }
  let spawned, stopped = 0
  const options = { platform: { os: 'win32', arch: 'x64' }, protectDirectory: unprotectedTestRoot, resolveRelease: () => release,
    ports: {
      ensure: async () => ({ files: [{ path: archive, sha256: archiveHash, size: marker.length }] }),
      extractArchive: async (_file, dest) => { assert.equal(await fs.lstat(dest).catch(() => null), null); await fs.mkdir(dest); await fs.writeFile(path.join(dest, 'sd-server.exe'), marker) },
      reservePort: async () => ({ port: Number(new URL(fake.url).port), release: async () => {} }), fetch: directLoopbackFetch,
      spawn: async (argv, opts) => { spawned = { argv, env: opts.env }; return { pid: 12345, stop: async () => { stopped++ } } },
    } }
  const ctx = { dataDir, signal: new AbortController().signal, clock: Date.now }, engine = createMediaEngine(ctx, 'sdcpp', options)
  await engine.install({ entryId: release.id }, jobContext())
  assert.equal((await engine.status()).state, 'ready')
  await engine.start({}, jobContext()); assert.equal((await engine.status()).state, 'running')
  const models = await engine.models(); assert.equal(models.length, 2); assert(models.some(item => item.category === 'vae')); publicJson({ models })
  assert(path.isAbsolute(spawned.argv[0])); assert(spawned.argv.includes('127.0.0.1')); assert(!Object.hasOwn(spawned.env, 'HTTP_PROXY'))
  assert.equal((await engine.verify(jobContext())).healthCaptured, true)
  assert.equal(await engine.verifyExecutable({ path: spawned.argv[0], sha256: archiveHash, size: marker.length }), true)
  publicJson(await engine.status())
  await engine.stop(); assert.equal(stopped, 1)
  const restored = createMediaEngine(ctx, 'sdcpp', options)
  assert.equal((await restored.status()).version, 'fake-1')
  await fs.writeFile(spawned.argv[0], Buffer.from('tampered marker'))
  await assert.rejects(restored.verify(jobContext()), { reason: 'INTEGRITY_FAILED' })
  assert.equal((await restored.status()).state, 'error')
  await engine.close(); await restored.close()
})
for (const id of ['sdcpp', 'comfyui']) test(`${id} live inventory omits upstream paths, deduplicates component IDs and stops with its engine`, async t => {
  let engine
  const dataDir = await temporary(t, () => engine?.close())
  const unsafe = [null, {}, '', '/private/checkpoint', 'C:\\private\\checkpoint', '../checkpoint', 'folder/../checkpoint', 'folder//checkpoint', 'https://example.invalid/model', 'line\nbreak', 'name\u007f', 'x'.repeat(301), '画'.repeat(101)]
  const names = ['fixture.safetensors', 'nested/安全.safetensors', ...unsafe, 'fixture.safetensors']
  let payload = id === 'sdcpp' ? { files: [...names.map(name => ({ id: name, category: 'checkpoints', path: '/private/weights', token: 'private-upstream-field' })), null, 7,
    { id: 'fixture.vae', category: 'vae' }, { id: 'unsafe.category', category: '../private' }] }
    : { SaveImage: {}, KSampler: {}, CheckpointLoaderSimple: { input: { required: { ckpt_name: [names] } } },
      CLIPLoader: { input: { required: { clip_name: [['encoder.safetensors']] } } },
      DualCLIPLoader: { input: { required: { clip_name1: [['encoder.safetensors']], clip_name2: [['encoder2.safetensors']] } } },
      VAELoader: { input: { required: { vae_name: [['fixture.vae']] } } }, privatePath: '/private/weights', token: 'private-upstream-field' }
  const fake = await server(({ url, json }) => {
    if (url.pathname === '/sdcpp/v1/model-files' || url.pathname === '/object_info') return json(payload)
    if (url.pathname === '/sdcpp/v1/capabilities') return json({ version: 'fake-1' })
    if (url.pathname === '/sdapi/v1/options') return json({})
    if (url.pathname === '/sdapi/v1/sd-models') return json([])
    if (url.pathname === '/system_stats') return json({ system: {} })
    return json({}, 404)
  }); t.after(fake.close)
  const bytes = Buffer.from('inert inventory fixture'), sha256 = createHash('sha256').update(bytes).digest('hex'), file = path.join(dataDir, 'fixture.zip')
  await fs.writeFile(file, bytes)
  const entry = { id: 'fixture', engineId: id, version: 'fake-1', backend: 'cpu', format: 'zip', executable: 'inert.exe', maxExtractedBytes: 1024,
    ...(id === 'comfyui' ? { main: 'main.py' } : {}), files: [{ name: 'fixture.zip', size: bytes.length, sha256 }] }
  engine = createMediaEngine({ dataDir }, id, { protectDirectory: unprotectedTestRoot, resolveRelease: () => entry, ports: {
    ensure: async () => ({ files: [{ path: file, size: bytes.length, sha256 }] }),
    extractArchive: async (_file, dest) => {
      await fs.mkdir(dest); await fs.writeFile(path.join(dest, 'inert.exe'), bytes)
      if (entry.main) await fs.writeFile(path.join(dest, entry.main), bytes)
    },
    reservePort: async () => ({ port: Number(new URL(fake.url).port), release: async () => {} }), fetch: directLoopbackFetch,
    spawn: async () => ({ pid: 12345, stop: async () => {} }),
  } })
  assert.deepEqual(await engine.models(), [])
  await engine.install({ entryId: 'fixture' }, jobContext()); await engine.start({}, jobContext())
  const models = await engine.models()
  assert.deepEqual(models, [
    { id: 'fixture.safetensors', category: 'checkpoints', experimental: true },
    { id: 'nested/安全.safetensors', category: 'checkpoints', experimental: true },
    ...(id === 'comfyui' ? ['encoder.safetensors', 'encoder2.safetensors'].map(id => ({ id, category: 'text_encoders', experimental: true })) : []),
    { id: 'fixture.vae', category: 'vae', experimental: true },
  ])
  publicJson({ models }); assert(!JSON.stringify(models).includes('private'))
  if (id === 'sdcpp') payload.files.push({ id: 'refreshed.safetensors', category: 'checkpoints' })
  else names.push('refreshed.safetensors')
  assert((await engine.models()).some(model => model.id === 'refreshed.safetensors'))
  const controller = new AbortController(); controller.abort()
  await assert.rejects(engine.models(controller.signal), { reason: 'CANCELLED' })
  payload = id === 'sdcpp' ? { files: {} } : []
  await assert.rejects(engine.models(), { reason: 'ENGINE_INCOMPATIBLE' })
  await engine.stop()
  const requests = fake.requests.length
  assert.deepEqual(await engine.models(), []); assert.equal(fake.requests.length, requests)
})
test('live inventory remains a bounded public DTO with multibyte filenames and a large engine catalog', () => {
  const files = Array.from({ length: 600 }, (_, index) => ({ id: '画'.repeat(98) + String(index).padStart(3, '0'), category: 'c'.repeat(60), path: '/private/model' }))
  const models = projectMediaInventory('sdcpp', { files })
  assert.equal(models.length, 512); publicJson({ models })
  assert.throws(() => projectMediaInventory('sdcpp', { files: null }), { reason: 'ENGINE_INCOMPATIBLE' })
})
test('media installer calls real shared archive authority with missing destination and exact immutable bytes', async t => {
  const dataDir = await temporary(t), payload = Buffer.from('self-authored inert executable marker')
  const header = Buffer.alloc(512)
  header.write('sd-server.exe', 0); header.write('0000600\0', 100); header.write('0000000\0', 108); header.write('0000000\0', 116)
  header.write(payload.length.toString(8).padStart(11, '0') + '\0', 124); header.write('00000000000\0', 136)
  header.fill(32, 148, 156); header.write('0', 156); header.write('ustar\0', 257); header.write('00', 263)
  const checksum = header.reduce((sum, byte) => sum + byte, 0)
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148)
  const tar = Buffer.concat([header, payload, Buffer.alloc((512 - payload.length % 512) % 512), Buffer.alloc(1024)])
  const file = path.join(dataDir, 'fixture.tar'); await fs.writeFile(file, tar)
  const sha256 = createHash('sha256').update(tar).digest('hex')
  const entry = { id: 'media/fixture-tar', engineId: 'sdcpp', version: 'fixture-1', backend: 'cpu', format: 'tar', executable: 'sd-server.exe', maxExtractedBytes: 1024 * 1024,
    files: [{ name: 'fixture.tar', size: tar.length, sha256 }] }
  const archive = createArchive({ dataDir })
  let cancelExtraction, extractionSignal
  const engine = createMediaEngine({ dataDir, archive: { extract: (source, dest, limits) => {
    extractionSignal = limits.signal
    cancelExtraction?.abort()
    return archive.extract(source, dest, limits)
  } }, downloads: { ensure: async () => ({ files: [{ path: file, size: tar.length, sha256 }] }) } }, 'sdcpp',
    { resolveRelease: () => entry, protectDirectory: unprotectedTestRoot })
  await engine.install({ entryId: entry.id }, jobContext())
  assert(extractionSignal instanceof AbortSignal)
  assert.equal((await engine.verify(jobContext())).integrity, 'sha256')
  const activeFile = path.join(dataDir, 'engines/sdcpp/active.json'), active = await fs.readFile(activeFile, 'utf8')
  cancelExtraction = new AbortController()
  await assert.rejects(engine.install({ entryId: entry.id }, jobContext({ controller: cancelExtraction })), { code: 'LH_CANCELLED' })
  assert.equal(extractionSignal.aborted, true)
  assert.equal(await fs.readFile(activeFile, 'utf8'), active)
  assert.deepEqual(await fs.readdir(path.join(dataDir, 'engines/sdcpp/staging')), [])
  assert.equal((await engine.status()).state, 'ready')
  await engine.close()
  const pro = createMediaEngine({ dataDir }, 'comfyui', { resolveRelease: () => MEDIA_RELEASES.find(item => item.engineId === 'comfyui'), ports: { ensure: async () => { throw new Error('must not download') }, extractArchive: async () => {} } })
  await assert.rejects(pro.install({ entryId: 'ignored' }, jobContext()), { reason: 'UNSUPPORTED_7Z' })
  await pro.close()
})
test('engine close drains a late owned spawn result and removes session key', async t => {
  const dataDir = await temporary(t), fake = await fakeSdcpp(); t.after(fake.close)
  const bytes = Buffer.from('inert marker'), sha256 = createHash('sha256').update(bytes).digest('hex'), file = path.join(dataDir, 'fixture.zip')
  await fs.writeFile(file, bytes)
  const entry = { id: 'fixture', engineId: 'sdcpp', version: 'fake-1', backend: 'cpu', format: 'zip', executable: 'sd-server.exe', maxExtractedBytes: 1024, files: [{ name: 'fixture.zip', size: bytes.length, sha256 }] }
  let spawnReady, returnSpawn, stops = 0
  const entered = new Promise(resolve => { spawnReady = resolve }), late = new Promise(resolve => { returnSpawn = resolve })
  const engine = createMediaEngine({ dataDir }, 'sdcpp', { protectDirectory: unprotectedTestRoot, resolveRelease: () => entry, ports: {
    ensure: async () => ({ files: [{ path: file, size: bytes.length, sha256 }] }),
    extractArchive: async (_file, dest) => { await fs.mkdir(dest); await fs.writeFile(path.join(dest, 'sd-server.exe'), bytes) },
    reservePort: async () => ({ port: Number(new URL(fake.url).port), release: async () => {} }), fetch: directLoopbackFetch,
    spawn: async () => { spawnReady(); await late; return { pid: 54321, stop: async () => { stops++ } } },
  } })
  await engine.install({ entryId: 'fixture' }, jobContext())
  const starting = engine.start({}, jobContext()); const rejected = assert.rejects(starting, { reason: 'CANCELLED' })
  await entered
  const closing = engine.close(); returnSpawn()
  await rejected; await closing
  assert.equal(stops, 1)
  assert.equal(await fs.stat(path.join(dataDir, 'engines/sdcpp/session-key')).catch(() => null), null)
})
test('media factory fits real registry/jobs and gateway returns b64 or URL-free owned handle', async t => {
  const dataDir = await temporary(t), events = createEvents(), jobs = await createJobs({ events })
  const ctx = { dataDir, signal: new AbortController().signal, clock: Date.now, events, jobs }
  const engineCalls = [], inventoryCalls = []
  const engines = new Map(MEDIA_DESCRIPTORS.map(descriptor => [descriptor.id, {
    describe: () => descriptor, status: () => ({ state: 'running', backend: 'cpu' }),
    ...Object.fromEntries(['install', 'verify', 'start', 'stop'].map(action => [action, async (...args) => {
      const job = args.at(-1)
      engineCalls.push({ engineId: descriptor.id, action, jobId: job.id, ...(action === 'install' ? { entryId: args[0].entryId } : {}) }); return {}
    }])),
    models: signal => { inventoryCalls.push({ engineId: descriptor.id, signal }); return [{ id: 'fixture.safetensors', category: 'checkpoints', experimental: true }] },
    withConnection: () => {}, health: async () => ({ ready: true }), logTail: () => ({ logs: [] }), close: async () => {},
  }]))
  const gallery = createMediaGallery({ dataDir, protectDirectory: unprotectedTestRoot, preflight: async () => {} })
  const lightClient = {
    txt2img: async (params, job) => { job.update({ phase: 'generate' }); return { artifacts: [{ bytes: png(), mime: 'image/png' }], parameters: params, workflowHash: 'c'.repeat(64) } },
    video: async params => ({ artifacts: [{ bytes: webm(), mime: 'video/webm', frames: params.frames, fps: params.fps }], parameters: params, workflowHash: 'd'.repeat(64) }),
  }
  const module = await createMediaModule(ctx, { engines, gallery, lightClient, queueOptions: { protectDirectory: unprotectedTestRoot },
    resolveModel: async ({ engineId }) => ({ trusted: true, entryId: 'fixture', files: [{ name: 'fixture.safetensors', size: 1, sha256: 'a'.repeat(64) }], bindings: { engineId, component: { recipe: 'sdxl', models: { model: 'checkpoints/fixture.safetensors' } }, params: {} } }) })
  const registry = await createRegistry(ctx, { factories: [async () => module] })
  t.after(async () => { await registry.close(); await jobs.close(); events.close() })
  const gateway = createMediaGateway(module)
  const b64 = await gateway.images({ model: 'ofm_local/sdxl-base-1.0', prompt: 'a boat', size: '64x64' })
  assert(Buffer.from(b64.data[0].b64_json, 'base64').equals(png()))
  const file = await gateway.images({ model: 'sdxl-base-1.0', prompt: 'a boat', response_format: 'file_path', size: '64x64' })
  assert.match(file.data[0].file_path, /^gallery\/[a-f0-9-]+$/)
  await assert.rejects(gateway.images({ model: 'sdxl-base-1.0', prompt: 'a boat', response_format: 'url' }), { reason: 'INVALID_INPUT' })
  const exported = JSON.stringify(await registry.snapshot()); assert(!exported.includes('127.0.0.1')); assert(registry.capabilities().every(item => item.state === 'experimental'))
  for (const route of module.routes.filter(value => value.method === 'GET' && ['/media/models', '/media/workflows', '/media/status', '/engines/media'].includes(value.path))) publicJson(await route.handle({}))
  const video = await gateway.videos({ model: 'wan21-t2v-1p3b', prompt: 'a boat', width: 512, height: 288, frames: 17, fps: 24 })
  assert.equal(video.object, 'video.job')
  const complete = await jobs.wait(video.id); assert.equal(complete.state, 'succeeded'); assert.equal(complete.result.outputs[0].kind, 'video')
  assert.equal((await mediaService(module).gallery.list()).total, 3)
  const api = createHubApi({ ctx, registry, status: async () => ({}) })
  const listener = http.createServer((req, res) => { void api(req, res, { authenticated: Boolean(req.headers['x-fixture-auth']), privileged: req.headers['x-fixture-auth'] === 'privileged' }) })
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve))
  t.after(async () => { listener.closeAllConnections(); await new Promise(resolve => listener.close(resolve)) })
  const base = `http://127.0.0.1:${listener.address().port}/api/management/local-hub`
  assert.equal((await directLoopbackFetch(base + '/media/models')).status, 401)
  assert.equal((await directLoopbackFetch(base + '/media/models', { headers: { 'x-fixture-auth': 'basic' } })).status, 403)
  const headers = { 'x-fixture-auth': 'privileged', 'content-type': 'application/json' }
  assert.equal((await directLoopbackFetch(base + '/media/models', { headers })).status, 200)
  const inventoryPath = base + '/engines/media/sdcpp/models'
  assert.equal((await directLoopbackFetch(inventoryPath)).status, 401)
  assert.equal((await directLoopbackFetch(inventoryPath, { headers: { 'x-fixture-auth': 'basic' } })).status, 403)
  for (const id of ['sdcpp', 'comfyui']) {
    const response = await directLoopbackFetch(base + `/engines/media/${id}/models`, { headers })
    assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'no-store')
    assert.deepEqual(await response.json(), { models: [{ id: 'fixture.safetensors', category: 'checkpoints', experimental: true }] })
  }
  assert.deepEqual(inventoryCalls.map(call => call.engineId), ['sdcpp', 'comfyui']); assert(inventoryCalls.every(call => call.signal instanceof AbortSignal))
  assert.equal((await directLoopbackFetch(base + '/engines/media/unknown/models', { headers })).status, 400)
  assert.equal((await directLoopbackFetch(inventoryPath, { method: 'POST', headers, body: '{}' })).status, 405)
  const releases = await (await directLoopbackFetch(base + '/engines/media', { headers })).json()
  assert.equal(releases.releases.find(row => row.engineId === 'comfyui').unavailableReason, 'UNSUPPORTED_7Z')
  for (const action of ['install', 'verify', 'start', 'stop']) {
    const target = base + `/engines/media/sdcpp/${action}`, count = jobs.list().length
    assert.equal((await directLoopbackFetch(target, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })).status, 401)
    assert.equal((await directLoopbackFetch(target, { method: 'POST', headers, body: JSON.stringify({ unknown: true }) })).status, 400)
    assert.equal(jobs.list().length, count)
    const response = await directLoopbackFetch(target, { method: 'POST', headers, body: JSON.stringify(action === 'install' ? { entryId: 'fixture' } : {}) })
    assert.equal(response.status, 200)
    const { job } = await response.json(); assert.equal(job.kind, `media.engine.${action}`)
    assert.equal((await jobs.wait(job.id)).state, 'succeeded')
    assert.deepEqual(engineCalls.at(-1), { engineId: 'sdcpp', action, jobId: job.id, ...(action === 'install' ? { entryId: 'fixture' } : {}) })
  }
  assert.equal(engineCalls.length, 4)
  assert.equal((await directLoopbackFetch(base + '/media/images', { method: 'POST', headers, body: JSON.stringify({ unknown: true }) })).status, 400)
  const imported = await directLoopbackFetch(base + '/media/gallery/import', { method: 'POST', headers, body: JSON.stringify({ b64: png().toString('base64'), mime: 'image/png' }) })
  assert.equal(imported.status, 200)
  const item = (await imported.json()).item
  const original = await directLoopbackFetch(base + `/media/gallery/${item.id}/file`, { headers })
  assert.equal(original.status, 200); assert(Buffer.from(await original.arrayBuffer()).equals(png()))
})
