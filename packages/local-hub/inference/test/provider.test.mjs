import test from 'node:test'
import assert from 'node:assert/strict'
import { rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { createLlamaCppEngine } from '../../engines/llm/llamacpp.mjs'
import { fakeContext, fakeTuning, job } from '../../engines/llm/test/support.mjs'
import { createInferenceRouter } from '../router.mjs'
import { createLocalProviderClient } from '../provider.mjs'
import { createOllamaFacade, keepAliveMillis } from '../ollama.mjs'

test('provider uses a fake owned HTTP engine for streaming/completions/cancel/forward projection', async () => {
  const f = await fakeContext(), engine = createLlamaCppEngine(f.ctx, { metadata: async () => ({}), tune: fakeTuning, pollMs: 5 })
  const path = join(f.ctx.dataDir, 'model.gguf'); await writeFile(path, 'fixture')
  await engine.install({}, job())
  const r = createInferenceRouter(f.ctx, { engine, getModel: async id => ({ id, installed: true, modelPath: path }) })
  const p = createLocalProviderClient(f.ctx, r)
  try {
    const frames = [], result = await p.chat({ model: 'ofm_local/tiny', messages: [{ role: 'user', content: 'Hi' }] }, x => frames.push(x))
    assert.equal(result.usage.completion_tokens, 2); assert.equal(frames[1].choices[0].delta.content, 'Hello')
    const chunks = [], outcome = await p.complete({ model: 'ofm_local/tiny', openAi: { messages: [{ role: 'user', content: 'Hi' }] } }, chunk => chunks.push(chunk))
    assert.equal(outcome.text, 'Hello world'); assert.ok(chunks.some(c => c.type === 'text-delta'))
    const c = new AbortController()
    await assert.rejects(p.chat({ model: 'tiny', messages: [] }, () => c.abort(), { signal: c.signal }))
    assert.equal(r.snapshot().activeRequests, 0)
    await assert.rejects(p.chat({ model: 'tiny', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }] }), { code: 'LH_NOT_SUPPORTED' })
  } finally { await r.close(); await rm(f.ctx.dataDir, { recursive: true, force: true }) }
})

test('fragmented tools/vision/usage pass through and truncated SSE is an error', async () => {
  const captured = []
  const frames = [{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'a', function: { name: 'look', arguments: '{"q":' } }] } }] }, { choices: [{ delta: { tool_calls: [{ index: 0, function: { arguments: '1}' } }] }, finish_reason: 'tool_calls' }] }, { choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, total_tokens: 15 } }]
  const ctx = { network: { loopbackFetch: async (_, init) => {
    captured.push(JSON.parse(init.body)); const data = frames.map(f => `data: ${JSON.stringify(f)}\r\n\r\n`).join('') + 'data: [DONE]\r\n\r\n'
    let i = 0; return new Response(new ReadableStream({ pull(controller) { if (i < data.length) controller.enqueue(Buffer.from(data.slice(i, i += 7))); else controller.close() } }), { headers: { 'content-type': 'text/event-stream' } })
  } } }
  const router = { withModel: (_, fn) => fn({ baseUrl: 'http://127.0.0.1:1', headers: {} }, { vision: true, loadMs: 8 }) }
  const p = createLocalProviderClient(ctx, router), seen = []
  await p.chat({ model: 'tiny', messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] }], tools: [{ type: 'function', function: { name: 'look' } }] }, f => seen.push(f))
  assert.equal(captured[0].tools[0].function.name, 'look'); assert.equal(seen[1].choices[0].delta.tool_calls[0].function.arguments, '1}')
  assert.equal(p.usage().total_tokens, 15)
  ctx.network.loopbackFetch = async () => new Response('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n', { headers: { 'content-type': 'text/event-stream' } })
  await assert.rejects(p.chat({ model: 'tiny', messages: [] }), { code: 'LH_INTERRUPTED' })
  await assert.rejects(p.chat({ model: 'tiny', messages: [{ content: [{ type: 'image_url', image_url: { url: 'file:///private' } }] }] }), { code: 'LH_INVALID_INPUT' })
})

test('Ollama tags/show/ps/chat/generate/pull preserve honest counters and NDJSON', async () => {
  const calls = [], model = { id: 'tiny', installed: true, family: 'llama', quant: 'Q4_K_M', context: 4096 }
  const router = { snapshot: () => ({ modelId: 'tiny', expiresAt: null }), setKeepAlive: (...a) => calls.push(a), unload: async () => calls.push('unload') }
  const client = { chat: async (body, emit) => {
    if (body.stream === false) return { choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }], usage: { completion_tokens: 3, prompt_tokens: 4 } }
    await emit({ choices: [{ delta: { content: 'ok' } }] }); await emit({ choices: [{ finish_reason: 'stop' }], usage: { completion_tokens: 3, prompt_tokens: 4 } }); return { loadMs: 2 }
  } }
  client.completions = client.chat
  const facade = createOllamaFacade({ router, client, getModel: async () => model, listModels: async () => [model] })
  assert.equal((await facade.request({ method: 'POST', path: '/api/pull' })).status, 501)
  assert.equal((await facade.request({ method: 'GET', path: '/api/tags' })).body.models[0].digest, null)
  assert.equal((await facade.request({ method: 'GET', path: '/api/ps' })).body.models[0].size_vram, null)
  const messages = []
  await facade.request({ method: 'POST', path: '/api/chat', body: { model: 'tiny', messages: [], keep_alive: '2m' }, onData: row => messages.push(row) })
  assert.equal(messages[0].done, false); assert.equal(messages.at(-1).done, true); assert.equal(messages.at(-1).eval_count, 3)
  assert.ok(!('eval_duration' in messages.at(-1))); assert.equal(calls[0][1], 120000)
  await facade.request({ method: 'POST', path: '/api/generate', body: { model: 'tiny', prompt: '', keep_alive: 0 } })
  assert.ok(calls.includes('unload')); assert.equal(keepAliveMillis(-1), -1)
  await assert.rejects(facade.request({ method: 'POST', path: '/api/chat', body: { model: 'tiny', messages: [], options: { num_ctx: 8192 } } }), { code: 'LH_NOT_SUPPORTED' })
})
