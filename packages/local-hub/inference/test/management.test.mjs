import test from 'node:test'
import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { Writable } from 'node:stream'
import { managementFixture, frames, sse, runtime, memoryStore } from './management-support.mjs'
import { createManagementChatRoute } from '../management-chat.mjs'
import { createLlmModule } from '../index.mjs'
import { startStandalone } from '../../../standalone/service.mjs'
import { fakeContext, fakeTuning, job } from '../../engines/llm/test/support.mjs'

const body = { modelId: 'tiny', messages: [{ role: 'user', content: 'Hi' }] }
test('management chat streams selected OpenAI content/tools/usage through a private router lease', async () => {
  const f = await managementFixture({ fetch: async () => sse([
    ...frames.slice(0, 2),
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, id: 'call_a', type: 'function', function: { name: 'look', arguments: '{"q":' } }] } }] },
    { choices: [{ index: 0, delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] }, finish_reason: 'tool_calls' }] },
    { ...frames.at(-1), headers: { authorization: 'private metadata' }, baseUrl: 'http://127.0.0.1:59999', forwardKey: 'must-never-pass' },
  ]) })
  try {
    const res = await f.call('/llm/chat', { ...body, tools: [{ type: 'function', function: { name: 'look', parameters: { type: 'object' } } }], maxTokens: 20, temperature: .5 })
    assert.equal(res.status, 200); assert.match(res.headers.get('content-type'), /text\/event-stream/)
    const text = await res.text()
    assert.match(text, /Hello/); assert.match(text, /tool_calls/); assert.match(text, /completion_tokens/)
    assert.match(text, /event: done/); assert.equal(text.match(/data: \[DONE\]/g).length, 1)
    assert.doesNotMatch(text, /fixture-private-token|127\.0\.0\.1|forwardKey|must-never-pass|private metadata|authorization/)
    const sent = JSON.parse(f.captured[0].init.body)
    assert.equal(sent.model, 'tiny'); assert.equal(sent.max_tokens, 20); assert.equal(sent.temperature, .5)
    assert.equal(sent.tools[0].function.name, 'look'); assert.equal(f.captured[0].init.headers.authorization, 'Bearer fixture-private-token')
    assert.equal(f.captured[0].init.signal.aborted, false)
    assert.equal(f.leases.active, 0); assert.equal(f.leases.released, 1)
  } finally { await f.close() }
})

test('successful management chat leaves an owned loaded engine alive for the next request', async () => {
  const f = await fakeContext(), modelPath = join(f.ctx.dataDir, 'fixture.gguf')
  await writeFile(modelPath, 'fixture')
  const module = createLlmModule(f.ctx, { engineOptions: { metadata: async () => ({}), tune: fakeTuning, pollMs: 5 },
    getModel: async id => ({ id, installed: true, modelPath }) })
  try {
    await module.engines[0].install({}, job())
    const chat = module.routes.find(route => route.path === '/llm/chat')
    for (let i = 0; i < 2; i++) {
      const bytes = [], res = new Writable({ write(data, _, done) { bytes.push(data.toString()); done() } })
      res.headersSent = false; res.writeHead = () => { res.headersSent = true }
      await chat.handle({ body, res, signal: new AbortController().signal, lang: 'en' })
      assert.match(bytes.join(''), /event: done/)
      assert.equal(f.count.aborts, 0); assert.equal(f.count.spawns, 1); assert.equal(f.children.size, 1)
      assert.equal(module.engines[0].status().state, 'running')
    }
  } finally { await module.close(); await rm(f.ctx.dataDir, { recursive: true, force: true }) }
})

test('management chat rejects missing privilege, malformed input, oversized body and NOT_READY before streaming', async () => {
  const f = await managementFixture({ notReady: true })
  try {
    for (const [session, code, status] of [['none', 'LH_UNAUTHORIZED', 401], ['basic', 'LH_FORBIDDEN', 403]]) {
      const res = await f.call('/llm/chat', body, { headers: { 'x-fixture-session': session } })
      assert.equal(res.status, status); assert.equal((await res.json()).error.code, code)
    }
    for (const value of [{ ...body, forwardKey: 'forbidden' }, { ...body, maxTokens: 0 }, { ...body, messages: [] }, { ...body, messages: [{ role: 'user', content: [null] }] }, { ...body, messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'file:///private' } }] }] }]) {
      const res = await f.call('/llm/chat', value); assert.equal(res.status, 400); assert.equal((await res.json()).error.code, 'LH_INVALID_INPUT')
    }
    const large = await f.call('/llm/chat', { ...body, messages: [{ role: 'user', content: 'x'.repeat(65536) }] })
    assert.equal(large.status, 413); assert.equal((await large.json()).error.code, 'LH_BODY_TOO_LARGE')
    const ready = await f.call('/llm/chat', body)
    assert.equal(ready.status, 503); assert.equal((await ready.json()).error.code, 'LH_NOT_READY')
    assert.equal(f.captured.length, 0)
  } finally { await f.close() }
})

test('management chat emits safe terminal error for truncated or failed SSE', async () => {
  const f = await managementFixture({ fetch: async () => sse(frames.slice(0, 2), false) })
  try {
    const response = await f.call('/llm/chat', body), text = await response.text()
    assert.match(text, /event: error/); assert.match(text, /LH_INTERRUPTED/); assert.match(text, /data: \[DONE\]/); assert.doesNotMatch(text, /event: done/)
    assert.equal(f.leases.active, 0)
  } finally { await f.close() }
})

test('management chat client disconnect cancels a blocked upstream read and releases its lease', async () => {
  let upstreamCancelled = false, upstreamSignal
  const f = await managementFixture({ fetch: async (_, init) => {
    upstreamSignal = init.signal
    return new Response(new ReadableStream({ start(controller) { controller.enqueue(Buffer.from('data: {"choices":[{"delta":{"content":"started"}}]}\n\n')) }, cancel() { upstreamCancelled = true } }), { headers: { 'content-type': 'text/event-stream' } })
  } })
  try {
    const controller = new AbortController(), res = await f.call('/llm/chat', body, { signal: controller.signal })
    const reader = res.body.getReader(); await reader.read(); assert.equal(f.leases.active, 1)
    controller.abort(); await reader.cancel().catch(() => {})
    for (let i = 0; i < 100 && f.leases.active; i++) await delay(5)
    assert.equal(upstreamSignal.aborted, true); assert.equal(upstreamCancelled, true); assert.equal(f.leases.active, 0)
  } finally { await f.close() }
})

test('management chat AbortSignal emits cancelled/[DONE] when response is still connected', async () => {
  const controller = new AbortController(), writes = []
  const res = new Writable({ write(bytes, _, done) { writes.push(bytes.toString()); done() } })
  res.headersSent = false; res.writeHead = () => { res.headersSent = true }
  const route = createManagementChatRoute({}, { chat: async (_, onFrame, { signal }) => {
    await onFrame(frames[1]); controller.abort(); signal.throwIfAborted()
  } })
  await route.handle({ body, res, signal: controller.signal, lang: 'en' })
  assert.match(writes.join(''), /event: cancelled/); assert.match(writes.join(''), /LH_CANCELLED/); assert.match(writes.join(''), /data: \[DONE\]/)
})

test('actual B0 standalone same-origin and privileged-cookie fence protects factory chat and benchmark routes', { timeout: 60000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'ofm-b2-management-')), previous = process.env.OFM_TEST_UPSTREAM
  process.env.OFM_TEST_UPSTREAM = 'fixture'
  const f = runtime(), store = memoryStore(); store.dataDir = join(root, 'local-hub')
  let service
  try {
    service = await startStandalone({ dataDir: root, port: 0, refresh: false, nativeCandidate: false, logger: { warn() {}, log() {} }, localHubOptions: {
      store, ports: f.ports, factories: [ctx => createLlmModule(ctx, f.options)],
    } })
    const call = (path, body, headers = {}) => fetch(service.url + path, { method: 'POST', headers: { 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(15000) })
    const chat = '/api/management/local-hub/llm/chat', bench = '/api/management/local-hub/llm/bench/run'
    const key = service.runtime.state().settings.forwardKey
    assert.equal((await call(chat, body)).status, 401)
    assert.equal((await call(chat, body, { authorization: `Bearer ${key}` })).status, 403)
    const low = await call('/api/management/session', { key }), basic = low.headers.get('set-cookie').split(';')[0]
    assert.equal((await call(chat, body, { cookie: basic })).status, 403)
    const bootstrapToken = new URL(service.managementUrl).hash.slice('#login='.length)
    const login = await call('/api/management/session', { bootstrapToken }), cookie = login.headers.get('set-cookie').split(';')[0]
    assert.equal((await call(chat, body, { cookie, origin: 'http://evil.invalid', 'sec-fetch-site': 'cross-site' })).status, 403)
    const response = await call(chat, body, { cookie, origin: service.url })
    assert.equal(response.status, 200); assert.match(await response.text(), /event: done/)
    assert.equal((await call(bench, { modelId: 'tiny' }, { cookie: basic })).status, 403)
    const submitted = await call(bench, { modelId: 'tiny', repetitions: 1, concurrency: [1] }, { cookie })
    assert.equal(submitted.status, 200); const { job } = await submitted.json()
    assert.equal((await service.localHub.ctx.jobs.wait(job.id)).state, 'succeeded')
  } finally {
    await service?.close()
    if (previous === undefined) delete process.env.OFM_TEST_UPSTREAM
    else process.env.OFM_TEST_UPSTREAM = previous
    await rm(root, { recursive: true, force: true })
  }
})
