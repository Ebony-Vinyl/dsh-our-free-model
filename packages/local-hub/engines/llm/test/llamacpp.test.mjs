import test from 'node:test'
import assert from 'node:assert/strict'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { createLlamaCppEngine, cleanLlamaEnvironment, parsePrometheus } from '../llamacpp.mjs'
import { publicJson } from '../../../contracts.mjs'
import { fakeContext, fakeTuning, job } from './support.mjs'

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
    await writeFile(join(f.ctx.dataDir, 'engines', 'llamacpp', 'versions', active.directory, active.serverName), 'mutated')
    await assert.rejects(e.start({ modelId: 'tiny', modelPath: join(f.ctx.dataDir, 'model.gguf') }, job()), { code: 'LH_STORAGE_UNSAFE' })
    assert.equal(f.count.spawns, 0)
  } finally { await e.close(); await rm(f.ctx.dataDir, { recursive: true, force: true }) }
})
