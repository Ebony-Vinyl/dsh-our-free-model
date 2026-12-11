import test from 'node:test'
import assert from 'node:assert/strict'
import { createSdcppClient } from '../sdcpp.mjs'
import { createComfyClient } from '../comfy/client.mjs'
import { createComfyRunner } from '../comfy/runner.mjs'
import { prepareWorkflow } from '../comfy/workflows.mjs'
import { createMediaProxy } from '../proxy.mjs'
import { directLoopbackFetch } from '../transport.mjs'
import { fakeSdcpp, fakeComfy, fakeEngine, jobContext, png } from './fakes.mjs'

test('sd.cpp health/models, native sampling fields, edit masks and capability-gated upscale', async t => {
  const fake = await fakeSdcpp(); t.after(fake.close)
  const client = createSdcppClient(fakeEngine(fake.url), { pollMs: 1 })
  assert.equal((await client.health()).version, 'fake-1')
  assert.equal((await client.models()).vae.length, 1)
  const output = await client.inpaint({ prompt: 'fixture', seed: 74, steps: 4, cfg: 6, width: 64, height: 64,
    model: { recipe: 'sdxl', models: { model: 'checkpoints/fixture.safetensors' } },
    initImage: png().toString('base64'), maskImage: png().toString('base64') }, jobContext())
  assert(output.artifacts[0].bytes.equals(png()))
  const sent = fake.requests.find(row => row.path === '/sdcpp/v1/img_gen').body
  assert.equal(sent.sample_params.sample_steps, 4); assert.equal(sent.sample_params.guidance.txt_cfg, 6)
  assert.equal(sent.seed, 74); assert(sent.mask_image); assert.equal(sent.output_format, 'png')
  assert((await client.upscale({ image: png().toString('base64'), upscaler: 'fixture-x4', scale: 4 }, jobContext())).artifacts[0].bytes.equals(png()))
  await assert.rejects(client.txt2img({ prompt: 'x', model: { recipe: 'sdxl', models: { model: '../secret' } } }, jobContext()), { reason: 'MODEL_MISSING' })
})
test('sd.cpp error taxonomy and queue-full preserve safe fixed codes', async t => {
  for (const [mode, reason] of [['error', 'INSUFFICIENT_VRAM'], ['full', 'QUEUE_FULL']]) {
    const fake = await fakeSdcpp({ mode }); t.after(fake.close)
    await assert.rejects(createSdcppClient(fakeEngine(fake.url), { pollMs: 1 }).txt2img({ prompt: 'x' }, jobContext()), { reason })
  }
})
test('sd.cpp running cancellation waits for upstream terminal; oversize base64 rejected', async t => {
  const fake = await fakeSdcpp({ mode: 'slow' }); t.after(fake.close)
  const controller = new AbortController(), job = jobContext({ controller, onUpdate: patch => { if (patch.phase === 'generate') controller.abort() } })
  await assert.rejects(createSdcppClient(fakeEngine(fake.url), { pollMs: 1 }).txt2img({ prompt: 'x' }, job), { reason: 'CANCELLED' })
  assert.equal(fake.stats().cancelled, true)
  const big = await fakeSdcpp({ largeBytes: 4096 }); t.after(big.close)
  await assert.rejects(createSdcppClient(fakeEngine(big.url), { pollMs: 1, maxArtifactBytes: 128 }).txt2img({ prompt: 'x' }, jobContext()), { reason: 'OUTPUT_TOO_LARGE' })
})
test('token proxy rejects missing token, browser Origin and arbitrary endpoints', async t => {
  const fake = await fakeSdcpp(); t.after(fake.close)
  const proxy = await createMediaProxy({ engine: 'sdcpp', target: fake.url, fetch: directLoopbackFetch }); t.after(() => proxy.close())
  await proxy.withConnection(async connection => {
    assert.equal((await directLoopbackFetch(connection.baseUrl + '/sdapi/v1/options')).status, 401)
    assert.equal((await directLoopbackFetch(connection.baseUrl + '/sdapi/v1/options', { headers: { ...connection.headers, origin: 'https://example.invalid' } })).status, 401)
    assert.equal((await directLoopbackFetch(connection.baseUrl + '/sdcpp/v1/dgl/scripts', { headers: connection.headers })).status, 403)
  })
  const engine = { withConnection: fn => proxy.withConnection(fn), stop: async () => {} }
  assert.equal((await createSdcppClient(engine).health()).ready, true)
})
test('Comfy real HTTP+WS through token proxy, upload, progress and history-owned output', async t => {
  const fake = await fakeComfy(); t.after(fake.close)
  const proxy = await createMediaProxy({ engine: 'comfyui', target: fake.url, fetch: directLoopbackFetch }); t.after(() => proxy.close())
  const client = createComfyClient({ withConnection: fn => proxy.withConnection(fn) })
  const filename = await client.upload(png(), 'image/png')
  assert.match(filename, /^ofm-[a-f0-9-]+\.png$/)
  const prepared = await prepareWorkflow('sdxl-txt2img', {}, await client.objectInfo(), { outputId: '12345678-1234-1234-1234-123456789abc' })
  const updates = [], runner = createComfyRunner(client, { pollMs: 2, stopOnCancel: async () => {} })
  const output = await runner.run(prepared, jobContext({ onUpdate: patch => updates.push(patch) }))
  assert(output.artifacts[0].bytes.equals(png())); assert(updates.some(update => update.progress?.done === 1))
  assert.equal(fake.stats().submitted, 1); assert.equal(fake.stats().connects, 1)
})
test('Comfy WS drop reconnects without resubmission; output size is bounded', async t => {
  const fake = await fakeComfy({ mode: 'drop' }); t.after(fake.close)
  const client = createComfyClient(fakeEngine(fake.url))
  const prepared = await prepareWorkflow('sdxl-txt2img', {}, fake.objectInfo, { outputId: '12345678-1234-1234-1234-123456789abc' })
  const result = await createComfyRunner(client, { pollMs: 2, stopOnCancel: async () => {} }).run(prepared, jobContext())
  assert(result.artifacts.length); assert.equal(fake.stats().submitted, 1); assert(fake.stats().connects >= 2)
  const big = await fakeComfy({ oversize: true }); t.after(big.close)
  const bounded = createComfyClient(fakeEngine(big.url), { maxArtifactBytes: 128 })
  await assert.rejects(bounded.view({ filename: 'fixture.png', subfolder: 'ofm', type: 'output' }), { reason: 'OUTPUT_TOO_LARGE' })
  await assert.rejects(bounded.view({ filename: '../secret', subfolder: '', type: 'output' }), { reason: 'OUTPUT_INVALID' })
})
test('Comfy running/pending cancellation targets only its prompt; queue-full/error are deterministic', async t => {
  for (const mode of ['slow', 'pending', 'full', 'error']) {
    const fake = await fakeComfy({ mode }); t.after(fake.close)
    const client = createComfyClient(fakeEngine(fake.url)), controller = new AbortController()
    const prepared = await prepareWorkflow('sdxl-txt2img', {}, fake.objectInfo, { outputId: '12345678-1234-1234-1234-123456789abc' })
    const job = jobContext({ controller, onUpdate: () => { if (['slow', 'pending'].includes(mode)) controller.abort() } })
    await assert.rejects(createComfyRunner(client, { pollMs: 2, stopOnCancel: async () => {} }).run(prepared, job), { reason: mode === 'full' ? 'QUEUE_FULL' : mode === 'error' ? 'UPSTREAM_ERROR' : 'CANCELLED' })
    if (mode === 'slow') assert(fake.stats().interrupted)
    if (mode === 'pending') assert(fake.stats().pendingRemoved)
  }
})
