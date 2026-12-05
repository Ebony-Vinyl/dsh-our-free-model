import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createTransport, TransportError } from '../transport/index.mjs'
import { createStreamAdapter } from '../adapters/stream.mjs'

const accountRef = { packageId: 'fixture-stream-terminal', providerId: 'fixture-provider', accountId: 'fixture-account' }
const frame = value => {
  const event = value && typeof value === 'object' ? value.event : undefined
  const payload = value && typeof value === 'object' && Object.hasOwn(value, 'payload') ? value.payload : value
  return `${event ? `event: ${event}\n` : ''}data: ${typeof payload === 'string' ? payload : JSON.stringify(payload)}\n\n`
}
const collect = async source => {
  const values = []
  for await (const value of source) values.push(value)
  return values
}

async function runStream(t, payloads, wire = 'openai-chat', { retry, onRequest } = {}) {
  const body = payloads.map(frame).join('')
  const server = http.createServer((_request, response) => {
    onRequest?.()
    response.writeHead(200, { 'content-type': 'text/event-stream' })
    response.end(body)
  })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  t.after(async () => {
    await new Promise(resolve => server.close(resolve))
  })

  const origin = `http://127.0.0.1:${server.address().port}`
  const transport = createTransport({ allowedOrigins: [origin], environment: {}, timeoutMs: 1200 })
  t.after(() => transport.shutdown())
  return collect(transport.execute({
    requestId: 'stream-terminal-request',
    transport: 'sse',
    url: origin,
    method: 'GET',
  }, {
    packageId: accountRef.packageId,
    accountRef,
    permissions: { network: [origin] },
    wire,
    ...(retry ? { retry } : {}),
  }))
}

test('transport blocks OpenAI Chat content-filter terminals without publishing finish', async t => {
  const events = await runStream(t, [
    { choices: [{ delta: { content: 'partial' }, finish_reason: null }] },
    { choices: [{ delta: {}, finish_reason: 'content_filter' }] },
  ])

  assert.equal(events.some(event => event.type === 'text' && event.payload.text === 'partial'), true)
  assert.equal(events.some(event => event.type === 'finish'), false)
  assert.equal(events.at(-1)?.error?.code, 'CONTENT_BLOCKED')
})

test('transport preserves the decoder error for malformed Chat choices without retrying or finishing', async t => {
  for (const retry of [undefined, { maxAttempts: 1 }]) {
    let requests = 0
    const events = await runStream(t, [{ choices: {} }], 'openai-chat', {
      ...(retry ? { retry } : {}),
      onRequest: () => { requests++ },
    })

    assert.equal(events.some(event => event.type === 'finish'), false)
    assert.equal(events.at(-1)?.error?.code, 'INVALID_PROTOCOL_FRAME')
    assert.equal(requests, 1)
  }
})

test('transport blocks OpenAI Responses incomplete content-filter terminal variants', async t => {
  const variants = [
    { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'content_filter' } } },
    { event: 'response.incomplete', payload: { response: { status: 'incomplete', incomplete_details: { reason: 'content_filter' } } } },
    { event: 'response.done', payload: { type: 'response.done', response: { status: 'incomplete', incomplete_details: { reason: 'content_filter' } } } },
    { object: 'response', status: 'incomplete', incomplete_details: { reason: 'content_filter' } },
  ]

  for (const terminal of variants) {
    const events = await runStream(t, [terminal], 'openai-responses')
    assert.equal(events.some(event => event.type === 'finish'), false)
    assert.equal(events.at(-1)?.error?.code, 'CONTENT_BLOCKED')
  }
})

test('transport publishes late Chat usage before the deferred finish', async t => {
  const events = await runStream(t, [
    { choices: [{ delta: {}, finish_reason: 'length' }] },
    { choices: [], usage: { prompt_tokens: 5, completion_tokens: 2 } },
    '[DONE]',
  ])

  assert.deepEqual(events.map(event => event.type), ['start', 'usage', 'finish'])
  assert.deepEqual(events.map(event => event.sequence), [0, 1, 2])
  assert.equal(events.at(-1).reason, 'length')
})

test('transport publishes a normal Chat finish after stream completion', async t => {
  for (const [reason, expected] of [['stop', 'stop'], ['length', 'length'], ['tool_calls', 'tool_calls']]) {
    const events = await runStream(t, [
      { choices: [{ delta: { content: 'hello' }, finish_reason: null }] },
      { choices: [{ delta: {}, finish_reason: reason }] },
      '[DONE]',
    ])

    assert.deepEqual(events.map(event => event.type), ['start', 'text', 'finish'])
    assert.equal(events.at(-1).reason, expected)
  }
})

test('transport reports malformed trailing frames without first publishing finish', async t => {
  const cases = [
    ['{', 'INVALID_JSON'],
    [{ choices: [{ delta: { content: 'too late' } }] }, 'DATA_AFTER_FINISH'],
    [{ error: { code: 'provider_failure' } }, 'UPSTREAM_ERROR'],
  ]
  for (const [trailing, code] of cases) {
    let requests = 0
    const events = await runStream(t, [
      { choices: [{ delta: { content: 'partial' }, finish_reason: 'stop' }] },
      trailing,
    ], 'openai-chat', { onRequest: () => { requests++ } })

    assert.deepEqual(events.map(event => event.type), ['start', 'text', 'error'])
    assert.deepEqual(events.map(event => event.sequence), [0, 1, 2])
    assert.equal(events.at(-1).error.code, code)
    assert.equal(requests, 1)
  }
})

test('transport reports body and completion failures without first publishing finish', async t => {
  for (const stage of ['body', 'completion']) {
    const origin = 'http://127.0.0.1'
    const transport = createTransport({ allowedOrigins: [origin], environment: {} })
    t.after(() => transport.shutdown())
    let requests = 0
    transport.request = async () => {
      requests++
      return {
        body: (async function* () {
          yield Buffer.from(frame({ choices: [{ delta: { content: 'partial' }, finish_reason: 'stop' }] }))
          if (stage === 'body') throw new TransportError('NETWORK_FAILED', { retryable: true })
        })(),
        get completion() { return Promise.reject(new TransportError('NETWORK_FAILED', { retryable: true })) },
        cancel: async () => {},
      }
    }
    const events = await collect(transport.execute({
      requestId: 'stream-terminal-failure', transport: 'sse', url: origin, method: 'GET',
    }, { packageId: accountRef.packageId, accountRef, permissions: { network: [origin] }, wire: 'openai-chat' }))

    assert.deepEqual(events.map(event => event.type), ['start', 'text', 'error'], stage)
    assert.equal(events.at(-1).error.code, 'NETWORK_FAILED', stage)
    assert.equal(requests, 1, stage)
  }
})

test('transport and adapter normalize Chat finish reasons through the shared semantics', async t => {
  const cases = [
    ['max_tokens', 'length'], ['max_output_tokens', 'length'], ['max_tokens_reached', 'length'],
    ['incomplete', 'length'], ['tool_use', 'tool_calls'], ['function_call', 'tool_calls'],
    ['unknown', 'stop'],
  ]
  for (const [reason, expected] of cases) {
    const payload = { choices: [{ delta: {}, finish_reason: reason }] }
    const events = await runStream(t, [payload])
    const adapterEvents = await collect(createStreamAdapter().fromSse((async function* () {
      yield Buffer.from(frame(payload))
    })(), { requestId: 'adapter-terminal-request', accountRef }))

    assert.deepEqual(events.map(event => event.type), ['start', 'finish'])
    assert.equal(events.at(-1).reason, expected, reason)
    assert.equal(adapterEvents.at(-1).reason, expected, reason)
  }
})

test('transport preserves non-Chat wire reasons while adapter retains consumer normalization', async t => {
  const cases = [
    ['openai-responses', { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } }, 'max_output_tokens', 'length'],
    ['openai-responses', { type: 'response.completed', response: { status: 'completed' } }, 'completed', 'stop'],
    ['anthropic-messages', { type: 'message_delta', delta: { stop_reason: 'tool_use' } }, 'tool_use', 'tool_calls'],
    ['gemini', { candidates: [{ finishReason: 'MAX_TOKENS' }] }, 'MAX_TOKENS', 'length'],
  ]
  for (const [wire, payload, expected, adapterReason] of cases) {
    const events = await runStream(t, [payload], wire)
    const adapterEvents = await collect(createStreamAdapter().fromSse((async function* () {
      yield Buffer.from(frame(payload))
    })(), { requestId: 'adapter-terminal-request', accountRef, wire }))

    assert.deepEqual(events.map(event => event.type), ['start', 'finish'], wire)
    assert.equal(events.at(-1).reason, expected, wire)
    assert.equal(adapterEvents.at(-1).reason, adapterReason, wire)
  }
})

test('transport preserves Responses event type validation before content-filter classification', async t => {
  const events = await runStream(t, [{
    event: 'response.completed',
    payload: { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'content_filter' } } },
  }], 'openai-responses')

  assert.deepEqual(events.map(event => event.type), ['error'])
  assert.equal(events.at(-1).error.code, 'EVENT_TYPE_MISMATCH')
})
