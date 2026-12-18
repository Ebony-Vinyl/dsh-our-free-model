// Offline test of the real Qoder envelope and shared SSE consumer. No network or credentials.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { registerHooks, stripTypeScriptTypes } from 'node:module'
import { fileURLToPath } from 'node:url'

const sourceRoot = new URL('../vendor/channel-pack/src/', import.meta.url).href
const kernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
const cordis = `data:text/javascript,${encodeURIComponent(`export * from ${JSON.stringify(kernel)}; export class Context {}`)}`
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier === '@deepseek-ai/cordis') return { url: cordis, shortCircuit: true }
    if (specifier.startsWith('@deepseek-ai/')) return { url: kernel, shortCircuit: true }
    if (context.parentURL?.startsWith(sourceRoot) && specifier.endsWith('.js')) {
      const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href
      if (fs.existsSync(fileURLToPath(url))) return { url, shortCircuit: true }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url.startsWith(sourceRoot) && url.endsWith('.ts')) return {
      format: 'module', shortCircuit: true,
      source: stripTypeScriptTypes(fs.readFileSync(fileURLToPath(url), 'utf8'), { mode: 'transform' }),
    }
    return next(url, context)
  },
})

try {
  const { unwrapQoderEnvelopeStream } = await import('../vendor/channel-pack/src/qoder-envelope.ts')
  const { consumeOpenAiSse } = await import('../vendor/channel-pack/src/openai-compat.ts')
  const enc = new TextEncoder()
  const envelope = body => `data: ${JSON.stringify({ body: typeof body === 'string' ? body : JSON.stringify(body) })}`
  const output = async (wire, split = false) => {
    const bytes = enc.encode(wire)
    const body = new ReadableStream({ start(controller) {
      if (split) for (const byte of bytes) controller.enqueue(Uint8Array.of(byte))
      else controller.enqueue(bytes)
      controller.close()
    } })
    return unwrapQoderEnvelopeStream(new Response(body), 'qoder')
  }
  const read = async wire => new Response((await output(wire, true)).body).text()
  const messageOnly = envelope({ message: '拒绝访问' })
  assert.equal(await read(messageOnly), await read(messageOnly + '\n'), 'unterminated error must use normal error conversion')
  const normal = `data: ${JSON.stringify({ choices: [{ delta: { content: '你好' } }] })}`
  assert.equal(await read(normal), await read(normal + '\n'), 'unterminated standard frame must be preserved')
  const queue = envelope({ code: '10605', message: '{"isQueued":true,"retryAfterSeconds":30}' })
  assert.equal(await read(queue), await read(queue + '\n'))
  assert.match(await read(queue), /10605/)
  assert.equal(await read('data: [DONE]'), await read('data: [DONE]\n'))
  assert.equal(await read(envelope(null)), '')
  const response = await output(messageOnly, true)
  await assert.rejects(async () => {
    for await (const _ of consumeOpenAiSse(response, {}, { label: 'qoder', firstTokenTimeoutMs: 1000, chunkTimeoutMs: 1000 })) {}
  }, error => String(error.code).includes('拒绝访问'))
  const rejectedEnvelope = `data: ${JSON.stringify({ statusCodeValue: 403, body: '{}' })}\n`
  const rejected = await read(rejectedEnvelope)
  assert.match(rejected, /403/, 'outer HTTP-style failure must not be dropped as a heartbeat')
  const conflicting = `data: ${JSON.stringify({ statusCodeValue: 403, body: JSON.stringify({ choices: [] }) })}\n`
  assert.match(await read(conflicting), /403/, 'outer failure takes precedence over a chunk-shaped body')
  const missingBody = `data: ${JSON.stringify({ statusCodeValue: 403 })}\n`
  assert.match(await read(missingBody), /model_error/, 'outer failure without body must reach the error consumer')
  const streamError = async (frame, text) => {
    const wire = `data: ${JSON.stringify(frame)}\n`
    await assert.rejects(async () => {
      for await (const _ of consumeOpenAiSse(await output(wire, true), {}, { label: 'qoder', firstTokenTimeoutMs: 1000, chunkTimeoutMs: 1000 })) {}
    }, error => String(error.code).includes(text), `upstream error must retain ${text}`)
  }
  await streamError({ statusCodeValue: 403, message: 'denied with choices', choices: [] }, 'denied with choices')
  await streamError({ statusCodeValue: 403, error: 'string refusal' }, 'string refusal')
  await streamError({ statusCodeValue: 403, error: null, message: 'null error refusal' }, 'null error refusal')
  await streamError({ statusCodeValue: 403, error: { message: 'object refusal' } }, 'object refusal')
  await streamError({ statusCodeValue: 403, message: 'ordinary refusal' }, 'ordinary refusal')
  const consumeFrame = async frame => {
    for await (const _ of consumeOpenAiSse(await output(`data: ${JSON.stringify(frame)}\n`, true), {}, { label: 'qoder', firstTokenTimeoutMs: 1000, chunkTimeoutMs: 1000 })) {}
  }
  await assert.rejects(() => consumeFrame({ statusCodeValue: 403, code: '10605', message: '{"isQueued":true,"retryAfterSeconds":30}' }),
    error => error.name === 'ModelQueuedError' && error.retryAfterMs === 30000, 'queue and retry delay survive')
  await assert.rejects(() => consumeFrame({ statusCodeValue: 403, code: 110, message: 'limit reached' }),
    error => error.message === 'QUOTA_EXCEEDED', 'business quota code survives')
  await assert.rejects(() => consumeFrame({ statusCodeValue: 403, code: 110, error: { message: 'allowance used' } }),
    error => error.message === 'QUOTA_EXCEEDED', 'quota code with nested error must not be classified as server failure')
  await assert.rejects(() => consumeFrame({ statusCodeValue: 403, error: { pricingUrl: 'https://example.invalid/' } }),
    error => error.message === 'QUOTA_EXCEEDED', 'pricing hint without an error message survives')
  const normalChunks = []
  for await (const chunk of consumeOpenAiSse(await output(`${normal}\n\ndata: [DONE]\n\n`, true), {}, { label: 'qoder', firstTokenTimeoutMs: 1000, chunkTimeoutMs: 1000 })) normalChunks.push(chunk)
  assert.ok(normalChunks.some(chunk => chunk.type === 'text-delta' && chunk.text === '你好'), 'normal frames must still stream text')
  const [concurrentError, concurrentNormal] = await Promise.all([
    read(`data: ${JSON.stringify({ statusCodeValue: 403, error: 'first stream' })}\n`),
    read(`${normal}\n`),
  ])
  assert.match(concurrentError, /first stream/)
  assert.match(concurrentNormal, /你好/)
  let upstreamCancelled = false
  let onUpstreamCancel
  const upstreamCancellation = new Promise(resolve => { onUpstreamCancel = resolve })
  const liveBody = new ReadableStream({
    start(controller) { controller.enqueue(enc.encode(`${normal}\n`)) },
    cancel() { upstreamCancelled = true; onUpstreamCancel() },
  })
  const reader = unwrapQoderEnvelopeStream(new Response(liveBody), 'qoder').body.getReader()
  assert.equal((await reader.read()).done, false)
  await reader.cancel('fixture cancellation')
  await Promise.race([upstreamCancellation, new Promise(resolve => setTimeout(resolve, 1000))])
  assert.equal(upstreamCancelled, true, 'cancelling the downstream reader cancels its upstream stream')
  await assert.rejects(async () => {
    for await (const _ of consumeOpenAiSse(await output(rejectedEnvelope), {}, { label: 'qoder', firstTokenTimeoutMs: 1000, chunkTimeoutMs: 1000 })) {}
  }, error => String(error.code).includes('403'))
  assert.equal(await read(`data: ${JSON.stringify({ statusCodeValue: 200, body: null })}\n`), '')
  const { QODER, QODER_CN } = await import('../vendor/channel-pack/src/qoder-product.ts')
  const { startQoderLoginFlow } = await import('../vendor/channel-pack/src/qoder-oauth.ts')
  const { applyQoderRefresh } = await import('../vendor/channel-pack/src/qoder.ts')
  const { QoderEncryptedInfer, buildQoderInferPayload } = await import('../vendor/channel-pack/src/qoder-wasm.ts')
  const { buildQoderHistory, buildQoderTools } = await import('../vendor/channel-pack/src/qoder-adapter.ts')
  const call = { id: 'call-fixture', type: 'function', function: { name: 'lookup', arguments: '{"x":1}' } }
  const history = buildQoderHistory([
    { role: 'assistant', content: null, tool_calls: [call] },
    { role: 'tool', content: 'fixture result', tool_call_id: 'call-fixture' },
  ])
  const tools = buildQoderTools([{ name: 'lookup', description: 'fixture tool', parameters: { type: 'object' } }])
  const payload = buildQoderInferPayload({ modelKey: 'qfmodel', userText: 'fixture', history, tools, contextWindow: 200000 }, 'fixture-id')
  assert.deepEqual(payload.messages, history, 'tool calls and results must survive in the request')
  assert.deepEqual(payload.tools, tools)
  assert.equal(payload.parameters.context_length, 200000)
  for (const product of [QODER, QODER_CN]) {
    let polls = 0
    const started = await startQoderLoginFlow({ product, pollIntervalMs: 1, fetcher: async url => {
      assert.equal(new URL(url).origin, product.openApiBase)
      if (++polls === 1) return new Response('', { status: 404 })
      return Response.json({ token: 'fixture-token', refresh_token: 'fixture-refresh', user_id: 'fixture-user' })
    } })
    const login = new URL(started.loginUrl)
    assert.equal(login.origin, product.authBase)
    assert.equal(login.searchParams.get('client_id'), product.clientId)
    const credential = JSON.parse((await started.result).access)
    assert.equal(polls, 2)
    const refreshed = applyQoderRefresh(credential, { accessToken: 'fixture-new-token' })
    assert.equal(refreshed.machine_id, credential.machine_id)
    assert.equal(refreshed.uid, credential.uid)
    assert.equal(refreshed.refresh_token, credential.refresh_token)
    const client = await QoderEncryptedInfer.create({
      user: { uid: credential.uid, securityOauthToken: credential.access_token },
      machineId: credential.machine_id, metadata: { ...product.clientMetadata }, host: product.encryptedInferBase,
    })
    try {
      const request = client.prepareInfer({ modelKey: 'qfmodel', userText: 'fixture private prompt', isReasoning: false })
      assert.equal(new URL(request.url).origin, product.encryptedInferBase)
      assert.match(request.url, /agent_chat_generation/)
      assert.match(request.headers.Authorization, /^Bearer COSY\./)
      assert.ok(!request.body.includes('fixture private prompt'))
    } finally { client.dispose() }
  }
  console.log('qoder stream boundary: PASS')
} finally { hooks.deregister() }
