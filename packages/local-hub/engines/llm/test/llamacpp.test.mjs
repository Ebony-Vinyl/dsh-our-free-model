import test from 'node:test'
import assert from 'node:assert/strict'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createLlamaCppEngine, cleanLlamaEnvironment, parsePrometheus, resolveOfficialAsset } from '../llamacpp.mjs'
import { createCatalogService } from '../../../catalog/index.mjs'
import { publicJson } from '../../../contracts.mjs'
import { createArchive } from '../../../shared/archive.mjs'
import { crc32 } from 'node:zlib'
import { createHash } from 'node:crypto'
import { fakeContext, fakeTuning, job } from './support.mjs'

test('B2 canonical engine query resolves the reviewed B1 CPU asset without a catalog double', async t => {
  const catalog = await createCatalogService()
  t.after(() => catalog.close())
  const asset = await resolveOfficialAsset({ catalog }, { version: 'b12977', backend: 'cpu', os: 'win32', arch: 'x64' })
  assert.equal(asset.trusted, true)
  assert.equal(asset.entryId, 'llama-cpp-win-cpu-x64')
  assert.equal(asset.file.sha256, '1c61e1b217253870cd32b1f8b066c8d9873776b30a3f26720f33468361dd78f8')
  assert.equal(asset.executables[0].path, 'llama-server.exe')
  assert.equal(asset.executables[0].reviewed, true)
})

test('install, verify, authenticated health/models/metrics/slots, stream and owned stop', async () => {
  const f = await fakeContext(), e = createLlamaCppEngine(f.ctx, { metadata: async () => ({}), tune: fakeTuning, pollMs: 10 })
  try {
    await e.install({}, job()); assert.equal((await e.verify()).verified, true)
    const modelPath = join(f.ctx.dataDir, 'model.gguf'); await writeFile(modelPath, 'not parsed')
    const result = await e.start({ modelId: 'tiny', modelPath }, job())
    assert.equal(result.state, 'running'); publicJson(result)
    assert.equal((await e.health()).ready, true); assert.equal((await e.models())[0].id, 'tiny')
    assert.equal((await e.metrics()).samples[0].value, 5)
    assert.deepEqual(await e.slots(), [{ id: 0, processing: false, context: 512 }])
    const text = await e.withConnection(async c => (await f.ctx.network.loopbackFetch(`${c.baseUrl}/v1/chat/completions`, { method: 'POST', headers: c.headers, body: JSON.stringify({ messages: [], stream: true }) })).text())
    assert.match(text, /Hello/); assert.match(text, /\[DONE\]/)
    await e.withConnection(async c => { const res = await f.ctx.network.loopbackFetch(`${c.baseUrl}/v1/models`, { headers: { authorization: 'Bearer wrong' } }); assert.equal(res.status, 401); await res.body.cancel() })
    assert.ok(!JSON.stringify(e.logTail()).includes('Bearer')); publicJson(e.logTail())
    await e.stop(); assert.equal(e.status().state, 'ready'); assert.equal(f.children.size, 0)
  } finally { await e.close(); await rm(f.ctx.dataDir, { recursive: true, force: true }) }
})

test('B2 starts with real auto-fit tuning and returns actionable explicit-context refusal before spawn', async () => {
  const G = 1024 ** 3, M = 1024 ** 2
  const meta = { architecture: 'llama', n_layers: 32, n_ctx_train: 32768, embedding_length: 576, n_head: 9, n_head_kv: 3,
    tensors: Array.from({ length: 32 }, (_, i) => ({ name: `blk.${i}.attn_q.weight`, size: 201 * M / 32 })) }
  const f = await fakeContext()
  let availableBytes = Math.floor(1.46 * G), refreshes = 0, spawnedContext
  f.ctx.hardware = { snapshot: async options => { assert.equal(options.refresh, true); refreshes++; return { ram: { physicalBytes: 16 * G, availableBytes }, devices: [] } } }
  const spawn = f.ctx.process.spawn
  f.ctx.process.spawn = (argv, options) => { spawnedContext = argv[argv.indexOf('-c') + 1]; return spawn(argv, options) }
  const e = createLlamaCppEngine(f.ctx, { metadata: async () => meta, pollMs: 10 })
  const request = { modelId: 'tiny', modelPath: join(f.ctx.dataDir, 'model.gguf') }
  try {
    await e.install({}, job())
    const reduced = await e.start(request, job())
    assert.equal(reduced.state, 'running'); assert.equal(reduced.tuning.resolved.context, 512); assert.equal(spawnedContext, '512')
    assert.equal(reduced.tuning.warnings[0].code, 'CONTEXT_AUTO_REDUCED'); publicJson(reduced)
    await e.stop()
    await assert.rejects(e.start({ ...request, tuning: { context: 4096 } }, job()), error => {
      assert.equal(error.code, 'LH_MEMORY_BUDGET'); assert.equal(error.status, 409)
      assert.deepEqual(error.diagnostics, { requiredBytes: 1661657416, availableBytes: 1567663063, suggestedContext: 512 })
      publicJson(error.diagnostics); return true
    })
    assert.equal(f.count.spawns, 1); assert.equal(f.children.size, 0)
    availableBytes = 2.5 * G
    const unchanged = await e.start(request, job())
    assert.equal(unchanged.state, 'running'); assert.equal(unchanged.tuning.resolved.context, 4096); assert.equal(spawnedContext, '4096')
    assert.deepEqual(unchanged.tuning.warnings, []); assert.equal(refreshes, 3)
  } finally { await e.close(); await rm(f.ctx.dataDir, { recursive: true, force: true }) }
})

test('bounded crash restart and cancel in readiness', async () => {
  const f = await fakeContext(), e = createLlamaCppEngine(f.ctx, { metadata: async () => ({}), tune: fakeTuning, pollMs: 5, restartDelayMs: 5, maxRestarts: 1 })
  try {
    await e.install({}, job())
    await e.start({ modelId: 'tiny', modelPath: join(f.ctx.dataDir, 'model.gguf') }, job())
    await e.withConnection(async c => { const r = await f.ctx.network.loopbackFetch(`${c.baseUrl}/__crash`, { headers: c.headers }); await r.text() })
    for (let i = 0; i < 200 && !(f.count.spawns === 2 && e.status().state === 'running'); i++) await delay(10)
    assert.equal(f.count.spawns, 2); assert.equal(e.status().state, 'running')
    await e.withConnection(async c => { const r = await f.ctx.network.loopbackFetch(`${c.baseUrl}/__crash`, { headers: c.headers }); await r.text() })
    for (let i = 0; i < 100 && e.status().state !== 'error'; i++) await delay(10)
    await delay(50); assert.equal(f.count.spawns, 2); assert.equal(e.status().state, 'error')
  } finally { await e.close(); await rm(f.ctx.dataDir, { recursive: true, force: true }) }
})

test('missing ports, corrupt download and public state remain fail closed', async () => {
  const f = await fakeContext(), e = createLlamaCppEngine({ ...f.ctx, downloads: null })
  try { await assert.rejects(e.install({}, job()), { code: 'LH_NOT_READY' }); publicJson(e.status()) }
  finally { await e.close(); await rm(f.ctx.dataDir, { recursive: true, force: true }) }
  const env = cleanLlamaEnvironment(join(process.cwd(), 'engine', 'server.exe'), process.cwd())
  assert.ok(!Object.hasOwn(env, 'HTTP_PROXY')); assert.ok(!Object.hasOwn(env, 'OPENAI_API_KEY'))
  assert.ok(!env.PATH.includes('node_modules')); assert.equal(parsePrometheus('m{a="x"} 5\nNaN nan')[0].value, 5)
})

test('cancel during loading stops child and unauthenticated models endpoint is rejected', async () => {
  for (const mode of ['cancel', 'unauthenticated']) {
    const f = await fakeContext(), direct = f.ctx.network.loopbackFetch
    f.ctx.network.loopbackFetch = async (url, opts) => mode === 'cancel'
      ? new Response('{}', { status: 503 })
      : url.endsWith('/v1/models') ? new Response('{"data":[]}', { headers: { 'content-type': 'application/json' } }) : direct(url, opts)
    const e = createLlamaCppEngine(f.ctx, { metadata: async () => ({}), tune: fakeTuning, pollMs: 5, readinessMs: 1000 })
    try {
      await e.install({}, job())
      const controller = new AbortController(), j = { ...job(), signal: controller.signal }
      const started = e.start({ modelId: 'tiny', modelPath: join(f.ctx.dataDir, 'model.gguf') }, j)
      if (mode === 'cancel') setTimeout(() => controller.abort(), 30)
      await assert.rejects(started, mode === 'cancel' ? undefined : { code: 'LH_UNAUTHORIZED' })
      assert.equal(f.children.size, 0); assert.equal((await e.health()).ready, false)
    } finally { await e.close(); await rm(f.ctx.dataDir, { recursive: true, force: true }) }
  }
})

test('mutated archive never extracts and mutated installed binary never spawns', async () => {
  const f = await fakeContext(), e = createLlamaCppEngine(f.ctx, { metadata: async () => ({}), tune: fakeTuning })
  try {
    await e.install({}, job())
    const { files } = await f.ctx.downloads.ensure(); await writeFile(files[0].path, 'corrupt')
    await assert.rejects(e.install({}, job()), { code: 'LH_STORAGE_UNSAFE' })
    const active = JSON.parse(await (await import('node:fs/promises')).readFile(join(f.ctx.dataDir, 'engines', 'llamacpp', 'active.json'), 'utf8'))
    await writeFile(join(f.ctx.dataDir, 'engines', active.entryId, 'versions', active.version, active.serverName), 'mutated')
    await assert.rejects(e.start({ modelId: 'tiny', modelPath: join(f.ctx.dataDir, 'model.gguf') }, job()), { code: 'LH_STORAGE_UNSAFE' })
    assert.equal(f.count.spawns, 0)
  } finally { await e.close(); await rm(f.ctx.dataDir, { recursive: true, force: true }) }
})

test('real host archive port promotes a nonexistent destination into frozen catalog/version layout',
  { skip: process.platform === 'linux' ? 'Linux system tar cannot read ZIP; covered on Windows/macOS' : false }, async () => {
  const f = await fakeContext(), name = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server'
  const bytes = Buffer.from('synthetic executable text, never executed'), encoded = Buffer.from(name)
  const local = Buffer.alloc(30), central = Buffer.alloc(46), end = Buffer.alloc(22)
  local.writeUInt32LE(0x04034b50); local.writeUInt32LE(crc32(bytes), 14); local.writeUInt32LE(bytes.length, 18); local.writeUInt32LE(bytes.length, 22); local.writeUInt16LE(encoded.length, 26)
  central.writeUInt32LE(0x02014b50); central.writeUInt32LE(crc32(bytes), 16); central.writeUInt32LE(bytes.length, 20); central.writeUInt32LE(bytes.length, 24); central.writeUInt16LE(encoded.length, 28)
  const offset = local.length + encoded.length + bytes.length
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(central.length + encoded.length, 12); end.writeUInt32LE(offset, 16)
  const zip = Buffer.concat([local, encoded, bytes, central, encoded, end]), digest = data => createHash('sha256').update(data).digest('hex')
  await writeFile(join(f.ctx.dataDir, 'real.zip'), zip)
  f.ctx.archive = createArchive({ dataDir: f.ctx.dataDir })
  f.ctx.catalog.resolveEngine = async () => ({ trusted: true, entryId: 'llama-cpu-test', version: 'b12977', backend: 'cpu', file: { name: 'real.zip', size: zip.length, sha256: digest(zip), url: ['https://github.com/ggml-org/llama.cpp/releases/download/b12977/real.zip'] }, executables: [{ path: name, sha256: digest(bytes), size: bytes.length }] })
  f.ctx.downloads.ensure = async () => ({ files: [{ path: join(f.ctx.dataDir, 'real.zip'), sha256: digest(zip), size: zip.length }] })
  const e = createLlamaCppEngine(f.ctx)
  try { await e.install({}, job()); assert.equal((await e.verify()).verified, true); assert.equal(f.count.spawns, 0) }
  finally { await e.close(); await rm(f.ctx.dataDir, { recursive: true, force: true }) }
})
