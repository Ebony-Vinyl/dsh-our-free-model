// governance: not-registered HTTP/stream cancellation and timing matrix; run explicitly outside the fast contributor set.
import test from 'node:test'
import assert from 'node:assert/strict'
import { mapAdapterError } from '../adapters/errors.mjs'
import { createHttpAdapter } from '../adapters/http.mjs'
import { normalizeModels } from '../adapters/models.mjs'
import { createStreamAdapter } from '../adapters/stream.mjs'
import { decodeAnthropic, decodeJsonl, decodeOpenAI } from '../adapters/sse.mjs'
import { productionFactoryOptions } from '../production-ports.mjs'

async function* chunks(...parts) {
  for (const part of parts) yield Buffer.from(part, 'utf8')
}

async function collect(iterable) {
  const output = []
  for await (const value of iterable) output.push(value)
  return output
}

test('OpenAI SSE keeps multiline data, event ID, comments, CRLF, and DONE across split chunks', async () => {
  const wire = ': heartbeat\r\nevent: delta\r\nid: 42\r\ndata: {"choices":[\r\ndata: {"delta":{"content":"hi"}}]}\r\n\r\ndata: [DONE]\r\n\r\ndata: {"ignored":true}\r\n'
  const input = chunks(wire.slice(0, 19), wire.slice(19, 53), wire.slice(53))
  assert.deepEqual(await collect(decodeOpenAI(input)), [
    { data: '{"choices":[\n{"delta":{"content":"hi"}}]}', event: 'delta', id: '42' },
    { data: '[DONE]', id: '42' },
  ])
})

test('Anthropic SSE retains event and id fields when a line is split between chunks', async () => {
  const input = chunks('event: message_star', 't\r\nid: evt-1\r\ndata: {"type":"message_start"}\r\n\r\n')
  assert.deepEqual(await collect(decodeAnthropic(input)), [
    { data: '{"type":"message_start"}', event: 'message_start', id: 'evt-1' },
  ])
})

test('JSONL parses CRLF rows, skips comments, handles a split row, and stops at DONE', async () => {
  const input = chunks('# keepalive\r\n{"n":', '1}\r\n: comment\r\n[DONE]\r\n{"n":2}\r\n')
  assert.deepEqual(await collect(decodeJsonl(input)), [{ n: 1 }, '[DONE]'])
})

test('SSE decoder rejects an oversized unfinished line and closes the source', async () => {
  let returned = false
  const input = {
    [Symbol.asyncIterator]() {
      let sent = false
      return {
        async next() { if (sent) return { done: true }; sent = true; return { done: false, value: Buffer.from(`data: ${'x'.repeat(64)}`) } },
        async return() { returned = true; return { done: true } },
      }
    },
  }
  await assert.rejects(collect(decodeOpenAI(input, { maxBufferBytes: 32 })), { code: 'SSE_BUFFER_LIMIT' })
  assert.equal(returned, true)
  await assert.rejects(collect(decodeAnthropic(chunks('data: 1234567890123456\n', 'data: abcdefghijklmnop\n'), { maxBufferBytes: 32 })), { code: 'SSE_BUFFER_LIMIT' })
})

test('signal cancellation cancels the underlying reader', async () => {
  let readerCancelled = false
  const input = new ReadableStream({ cancel() { readerCancelled = true } })
  const controller = new AbortController()
  const iterator = decodeOpenAI(input, { signal: controller.signal })
  const pending = iterator.next()
  controller.abort()
  await assert.rejects(pending, { code: 'CANCELLED' })
  await iterator.return()
  assert.equal(readerCancelled, true)
})

test('adapter error mapping follows route status and response-code semantics', () => {
  const cases = [
    [{ status: 401 }, 'AUTH_EXPIRED'],
    [{ status: 429 }, 'RATE_LIMITED'],
    [{ status: 503 }, 'TEMPORARY_FAILURE'],
    [{ status: 400 }, 'INVALID_REQUEST'],
    [{ status: 200, body: { error: { code: 'invalid_api_key', message: 'private response text' } } }, 'AUTH_EXPIRED'],
    [{ status: 200, body: { error: { code: 'rate_limit' } } }, 'RATE_LIMITED'],
    [{ code: 'stream_cut', interrupted: true }, 'STREAM_TRUNCATED'],
    [{ code: 'CANCELLED' }, 'CANCELLED'],
  ]
  for (const [input, expected] of cases) {
    const error = mapAdapterError(input)
    assert.equal(error.code, expected)
    assert.equal(error.message, expected)
    assert.equal(error.message.includes('private response text'), false)
  }
})

test('adapter error codes and retry verdicts share normalized route semantics', () => {
  const cases = [
    [{ code: 'CANCELLED' }, { code: 'CANCELLED', kind: 'aborted', scope: 'request', retryable: false }],
    [{ code: 'ETIMEDOUT' }, { code: 'TIMEOUT', kind: 'timeout', scope: 'transient', retryable: true }],
    [{ code: 'TRUNCATED_STREAM' }, { code: 'STREAM_TRUNCATED', kind: 'upstream', scope: 'transient', retryable: true }],
    [{ body: { error: { code: 'CANCELLED' } } }, { code: 'CANCELLED', kind: 'aborted', scope: 'request', retryable: false }],
    [{ body: { error: { code: 'invalid_response' } } }, { code: 'INVALID_RESPONSE', kind: 'invalid_request', scope: 'request', retryable: false }],
    [{ status: 401 }, { code: 'AUTH_EXPIRED', kind: 'auth', scope: 'account', retryable: false, status: 401 }],
    [{ status: 429 }, { code: 'RATE_LIMITED', kind: 'rate_limit', scope: 'account', retryable: true, status: 429 }],
    [{ code: 'content_blocked' }, { code: 'CONTENT_BLOCKED', kind: 'invalid_request', scope: 'request', retryable: false }],
  ]
  for (const [input, expected] of cases) {
    const error = mapAdapterError(new Error('host detail'), input)
    for (const [key, value] of Object.entries(expected)) assert.equal(error[key], value, `${input.code ?? input.status}: ${key}`)
  }
})

test('HTTP adapter reads JSON, bytes, and bounded streams through the authorized port', async () => {
  const calls = []
  const http = createHttpAdapter({
    allowedOrigins: ['https://api.example'],
    fetch: async (url, options) => {
      calls.push({ url, options })
      if (url.endsWith('/json')) return { status: 200, headers: { 'content-type': 'application/json' }, body: chunks('{"ok":true}') }
      if (url.endsWith('/bytes')) return { status: 200, headers: {}, body: chunks('abc') }
      return { status: 200, headers: {}, body: chunks('one', 'two') }
    },
  })
  assert.deepEqual((await http.json('https://api.example/json')).body, { ok: true })
  assert.deepEqual([...((await http.bytes('https://api.example/bytes')).body)], [97, 98, 99])
  const stream = await http.stream('https://api.example/stream', { maxResponseBytes: 8 })
  const received = []
  for await (const chunk of stream.body) received.push(Buffer.from(chunk).toString())
  assert.deepEqual(received, ['one', 'two'])
  assert.equal(calls.length, 3)
  assert.ok(calls.every(call => call.options.signal instanceof AbortSignal))
})

test('HTTP adapter rejects unapproved origins before calling the host fetch port', async () => {
  let called = false
  const http = createHttpAdapter({ allowedOrigins: ['https://approved.example'], fetch: async () => { called = true } })
  await assert.rejects(http.json('https://blocked.example/data'), { code: 'NETWORK_DENIED' })
  assert.equal(called, false)
})

test('HTTP transport accepts only HTTP(S) origins and production filters mixed network grants', async () => {
  assert.throws(() => createHttpAdapter({ allowedOrigins: ['wss://socket.example'], fetch: async () => ({}) }), { code: 'HTTP_ORIGIN_LIST_INVALID' })
  const options = productionFactoryOptions({
    packageId: 'fixture-provider',
    manifest: { permissions: { network: ['https://allowed.example', 'wss://socket.example'] } },
    common: { configuration: {}, authPorts: {}, clock: () => 1 },
  })
  assert.equal(typeof options.adapters.http.json, 'function')
  await assert.rejects(options.adapters.http.json('wss://socket.example/data'), { code: 'NETWORK_DENIED' })
})

test('HTTP adapter normalizes known host error codes without leaking the original message', async () => {
  const hostError = Object.assign(new Error('private-token-value'), { code: 'AUTH_EXPIRED' })
  const http = createHttpAdapter({ allowedOrigins: ['https://api.example'], fetch: async () => { throw hostError } })
  let observed
  try { await http.json('https://api.example/fail') } catch (error) { observed = error }
  assert.ok(observed)
  assert.notEqual(observed, hostError)
  assert.equal(observed.code, 'AUTH_EXPIRED')
  assert.equal(observed.message, 'AUTH_EXPIRED')
  assert.equal(observed.message.includes('private-token-value'), false)
})

test('HTTP adapter maps response failures and enforces the byte cap', async () => {
  const http = createHttpAdapter({ allowedOrigins: ['https://api.example'], fetch: async url => {
    if (url.endsWith('/limited')) return { status: 200, headers: {}, body: chunks('123456789') }
    return { status: 429, headers: {}, body: chunks('{"error":{"code":"rate_limit"}}') }
  } })
  await assert.rejects(http.json('https://api.example/rate'), { code: 'RATE_LIMITED' })
  await assert.rejects(http.bytes('https://api.example/limited', { maxResponseBytes: 4 }), { code: 'INVALID_RESPONSE' })
})

test('HTTP error-body overflow preserves 401 and 429 status verdicts', async () => {
  const http = createHttpAdapter({ allowedOrigins: ['https://api.example'], fetch: url => ({
    status: Number(new URL(url).pathname.slice(1)), headers: {}, body: chunks('x'.repeat(1024 * 1024 + 1)),
  }) })
  await assert.rejects(http.json('https://api.example/401'), error => error.code === 'AUTH_EXPIRED' && error.status === 401 && error.kind === 'auth')
  await assert.rejects(http.json('https://api.example/429'), error => error.code === 'RATE_LIMITED' && error.status === 429 && error.kind === 'rate_limit' && error.retryable)
})

test('HTTP error-body overflow preserves 401 and 429 with and without Content-Length', async () => {
  for (const [status, expected] of [[401, ['AUTH_EXPIRED', 'auth', 'account', false]], [429, ['RATE_LIMITED', 'rate_limit', 'account', true]]]) {
    for (const withLength of [true, false]) {
      let readerCalls = 0
      let cancelCalls = 0
      const input = new ReadableStream({
        start(controller) { controller.enqueue(Buffer.from('abcde')) },
        cancel() { cancelCalls++ },
      }, { highWaterMark: 0 })
      const getReader = input.getReader.bind(input)
      input.getReader = (...args) => { readerCalls++; return getReader(...args) }
      const headers = withLength ? { 'content-length': '5' } : {}
      const http = createHttpAdapter({ allowedOrigins: ['https://api.example'], fetch: async () => ({ status, headers, body: input }) })
      let observed
      try { await http.json('https://api.example/error', { maxResponseBytes: 4 }) }
      catch (error) { observed = error }

      assert.equal(observed?.status, status, `${status} must remain authoritative (Content-Length: ${withLength})`)
      assert.deepEqual([observed?.code, observed?.kind, observed?.scope, observed?.retryable], expected)
      assert.equal(readerCalls, withLength ? 0 : 1, 'known oversized diagnostics should be skipped; unknown length should be bounded while reading')
      assert.equal(cancelCalls, 1, 'the error response source must be cancelled once')
    }
  }

  let readerCalls = 0
  const diagnosticBody = new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from('too large by declared length')) },
  }, { highWaterMark: 0 })
  const getReader = diagnosticBody.getReader.bind(diagnosticBody)
  diagnosticBody.getReader = (...args) => { readerCalls++; return getReader(...args) }
  const diagnosticHttp = createHttpAdapter({ allowedOrigins: ['https://api.example'], fetch: async () => ({
    status: 401, headers: { 'content-length': String(1024 * 1024 + 1) }, body: diagnosticBody,
  }) })
  await assert.rejects(diagnosticHttp.json('https://api.example/diagnostic-cap', { maxResponseBytes: 2 * 1024 * 1024 }), error => error.code === 'AUTH_EXPIRED' && error.status === 401)
  assert.equal(readerCalls, 0, 'the 1 MiB diagnostic cap applies even when the request response cap is larger')
})

test('HTTP adapter cancellation reaches the underlying response reader', async () => {
  let readerCancelled = false
  const http = createHttpAdapter({ allowedOrigins: ['https://api.example'], fetch: async () => ({
    status: 200, headers: {}, body: new ReadableStream({ cancel() { readerCancelled = true } }),
  }) })
  const response = await http.stream('https://api.example/stream')
  const pending = response.body.next()
  await response.cancel()
  await assert.rejects(pending, { code: 'CANCELLED' })
  assert.equal(readerCancelled, true)
})

test('HTTP adapter timeout aborts a fetch port that is still waiting for headers', async () => {
  let aborted = false
  const http = createHttpAdapter({ allowedOrigins: ['https://api.example'], fetch: (_url, { signal }) => new Promise((_, reject) => {
    signal.addEventListener('abort', () => { aborted = true; reject(Object.assign(new Error('aborted'), { code: 'CANCELLED' })) }, { once: true })
  }) })
  await assert.rejects(http.json('https://api.example/slow', { timeoutMs: 15 }), { code: 'TIMEOUT' })
  assert.equal(aborted, true)
})

test('production factory parameters expose the shared kit with manifest-scoped HTTP access', () => {
  const options = productionFactoryOptions({
    packageId: 'fixture-provider',
    manifest: { permissions: { network: ['https://allowed.example'] } },
    common: { configuration: {}, authPorts: {}, clock: () => 1 },
  })
  assert.equal(typeof options.adapters.sse.decodeOpenAI, 'function')
  assert.equal(typeof options.adapters.errors.map, 'function')
  assert.equal(typeof options.adapters.http.json, 'function')
})

test('HTTP capability is limited to generic adapter factories', () => {
  const manifest = {
    permissions: { network: ['https://allowed.example'] },
    contributes: { agents: [] },
  }
  const common = { configuration: {}, authPorts: {}, clock: () => 1 }
  const optionsFor = packageId => productionFactoryOptions({ packageId, manifest, common })
  for (const packageId of ['catpaw', 'agent-agy', 'page-agent-console']) {
    assert.equal(typeof optionsFor(packageId).adapters?.http?.json, 'undefined', `${packageId} must not receive the generic HTTP port`)
  }
  assert.equal(typeof optionsFor('fixture-provider').adapters.http.json, 'function')
})

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

async function beforeDeadline(promise, milliseconds = 140) {
  return Promise.race([
    promise.then(value => ({ kind: 'resolved', value }), error => ({ kind: 'rejected', error })),
    new Promise(resolve => setTimeout(() => resolve({ kind: 'timeout' }), milliseconds)),
  ])
}

test('SSE cancellation returns and releases the reader while source cleanup is still pending', async () => {
  const cleanup = deferred()
  const input = new ReadableStream({ cancel: () => cleanup.promise })
  const controller = new AbortController()
  const pending = decodeOpenAI(input, { signal: controller.signal }).next()
  controller.abort()

  const outcome = await beforeDeadline(pending)
  const unlockedBeforeCleanup = !input.locked
  cleanup.resolve()
  await pending.catch(() => {})

  assert.equal(outcome.kind, 'rejected', 'decoder must reject cancellation without waiting for the source cancel hook')
  assert.equal(outcome.error.code, 'CANCELLED')
  assert.equal(unlockedBeforeCleanup, true, 'reader lock must be released before source cleanup settles')
})

test('HTTP timeout returns and releases the reader while source cleanup is still pending', async () => {
  const cleanup = deferred()
  const input = new ReadableStream({ cancel: () => cleanup.promise })
  const http = createHttpAdapter({ allowedOrigins: ['https://api.example'], fetch: async () => ({ status: 200, headers: {}, body: input }) })
  const pending = http.bytes('https://api.example/slow', { timeoutMs: 20 })

  const outcome = await beforeDeadline(pending)
  const unlockedBeforeCleanup = !input.locked
  cleanup.resolve()
  await pending.catch(() => {})

  assert.equal(outcome.kind, 'rejected', 'timeout must not wait for the source cancel hook')
  assert.equal(outcome.error.code, 'TIMEOUT')
  assert.equal(unlockedBeforeCleanup, true, 'reader lock must be released before source cleanup settles')
})

test('HTTP stream cancel returns while pending reader cleanup is still pending', async () => {
  const cleanup = deferred()
  const input = new ReadableStream({ cancel: () => cleanup.promise })
  const http = createHttpAdapter({ allowedOrigins: ['https://api.example'], fetch: async () => ({ status: 200, headers: {}, body: input }) })
  const response = await http.stream('https://api.example/stream')
  const pendingRead = response.body.next()
  const pendingCancel = response.cancel()

  const outcome = await beforeDeadline(pendingCancel)
  const unlockedBeforeCleanup = !input.locked
  cleanup.resolve()
  await Promise.allSettled([pendingCancel, pendingRead])

  assert.equal(outcome.kind, 'resolved', 'cancel must return without waiting for the source cancel hook')
  assert.equal(unlockedBeforeCleanup, true, 'reader lock must be released before source cleanup settles')
})

test('HTTP stream body.return interrupts a pending read before source cleanup settles', async () => {
  const cleanup = deferred()
  const readStarted = deferred()
  let cancelCalls = 0
  const input = new ReadableStream({
    pull() { readStarted.resolve() },
    cancel() { cancelCalls++; return cleanup.promise },
  }, { highWaterMark: 0 })
  const http = createHttpAdapter({ allowedOrigins: ['https://api.example'], fetch: async () => ({ status: 200, headers: {}, body: input }) })
  const response = await http.stream('https://api.example/stream')
  const pendingRead = response.body.next()
  pendingRead.catch(() => {})
  await readStarted.promise
  const pendingReturn = response.body.return()

  const returnOutcome = await beforeDeadline(pendingReturn)
  const readOutcome = await beforeDeadline(pendingRead)
  const repeatedCloseOutcomes = await Promise.all([
    beforeDeadline(response.body.return()),
    beforeDeadline(response.cancel()),
  ])
  const unlockedBeforeCleanup = !input.locked
  const cancelCallsBeforeCleanup = cancelCalls
  cleanup.resolve()
  await response.cancel()
  await Promise.allSettled([pendingReturn, pendingRead])

  assert.equal(returnOutcome.kind, 'resolved', 'body.return() must not wait behind next()')
  assert.equal(returnOutcome.value.done, true)
  assert.ok(repeatedCloseOutcomes.every(outcome => outcome.kind === 'resolved'), 'repeated close calls must settle immediately')
  assert.equal(readOutcome.kind, 'rejected')
  assert.equal(readOutcome.error.code, 'CANCELLED')
  assert.equal(unlockedBeforeCleanup, true, 'body.return() must release the reader before source cleanup settles')
  assert.equal(cancelCallsBeforeCleanup, 1, 'closing the body must start source cleanup exactly once')
})

test('HTTP stream external abort closes a paused body and releases its reader', async () => {
  const cleanup = deferred()
  const cancelStarted = deferred()
  let cancelCalls = 0
  const input = new ReadableStream({
    start(controller) { controller.enqueue(Buffer.from('first')) },
    cancel() { cancelCalls++; cancelStarted.resolve(); return cleanup.promise },
  })
  const controller = new AbortController()
  const http = createHttpAdapter({ allowedOrigins: ['https://api.example'], fetch: async () => ({ status: 200, headers: {}, body: input }) })
  const response = await http.stream('https://api.example/stream', { signal: controller.signal })
  assert.deepEqual(Buffer.from((await response.body.next()).value).toString(), 'first')

  controller.abort()
  const cleanupOutcome = await beforeDeadline(cancelStarted.promise)
  const unlockedBeforeCleanup = !input.locked
  const pendingNext = response.body.next()
  pendingNext.catch(() => {})
  const nextOutcome = await beforeDeadline(pendingNext)
  const returnOutcome = await beforeDeadline(response.body.return())
  cleanup.resolve()
  await response.cancel()
  await pendingNext.catch(() => {})

  assert.equal(nextOutcome.kind, 'rejected')
  assert.equal(nextOutcome.error.code, 'CANCELLED')
  assert.equal(cleanupOutcome.kind, 'resolved', 'external abort must start cleanup while the consumer is paused')
  assert.equal(unlockedBeforeCleanup, true)
  assert.equal(returnOutcome.kind, 'resolved')
  assert.equal(returnOutcome.value.done, true)
  assert.equal(cancelCalls, 1)
})

test('HTTP stream body.return before its first next still cancels the source', async () => {
  const cleanup = deferred()
  const cancelStarted = deferred()
  let cancelCalls = 0
  const input = new ReadableStream({ cancel() { cancelCalls++; cancelStarted.resolve(); return cleanup.promise } })
  const http = createHttpAdapter({ allowedOrigins: ['https://api.example'], fetch: async () => ({ status: 200, headers: {}, body: input }) })
  const response = await http.stream('https://api.example/stream')

  const returnOutcome = await beforeDeadline(response.body.return())
  const cleanupOutcome = await beforeDeadline(cancelStarted.promise)
  const unlockedBeforeCleanup = !input.locked
  cleanup.resolve()
  await response.cancel()

  assert.equal(returnOutcome.kind, 'resolved')
  assert.equal(returnOutcome.value.done, true)
  assert.equal(cleanupOutcome.kind, 'resolved')
  assert.equal(unlockedBeforeCleanup, true)
  assert.equal(cancelCalls, 1)
})

test('HTTP stream cancellation cleans a response that arrives in the abort race', async () => {
  const cleanup = deferred()
  const cancelStarted = deferred()
  let cancelCalls = 0
  const input = new ReadableStream({ cancel() { cancelCalls++; cancelStarted.resolve(); return cleanup.promise } })
  const controller = new AbortController()
  const http = createHttpAdapter({ allowedOrigins: ['https://api.example'], fetch: () => {
    queueMicrotask(() => controller.abort())
    return Promise.resolve({ status: 200, headers: {}, body: input })
  } })

  const pendingRequest = http.stream('https://api.example/stream', { signal: controller.signal })
  const requestOutcome = await beforeDeadline(pendingRequest)
  const cleanupOutcome = await beforeDeadline(cancelStarted.promise)
  const unlockedBeforeCleanup = !input.locked
  cleanup.resolve()
  await pendingRequest.catch(() => {})

  assert.equal(requestOutcome.kind, 'rejected')
  assert.equal(requestOutcome.error.code, 'CANCELLED')
  assert.equal(cleanupOutcome.kind, 'resolved', 'the late response must be cleaned up after cancellation wins')
  assert.equal(unlockedBeforeCleanup, true)
  assert.equal(cancelCalls, 1)
})

test('stream adapter emits late usage before finish and uses consumer-recognized reasons', async () => {
  const options = { requestId: 'r-late-usage', accountRef: { packageId: 'sample', providerId: 'sample', accountId: 'a1' } }
  const lateUsageWire = [
    'data: {"choices":[{"delta":{},"finish_reason":"length"}]}\n\n',
    'data: {"choices":[],"usage":{"prompt_tokens":5,"completion_tokens":2}}\n\n',
    'data: [DONE]\n\n',
  ].join('')
  const events = await collect(createStreamAdapter().fromSse(chunks(lateUsageWire), options))
  assert.deepEqual(events.map(event => event.type), ['usage', 'finish'], 'usage received after provider finish must still precede the public finish event')
  assert.deepEqual(events.map(event => event.sequence), [0, 1])
  assert.equal(events.at(-1).reason, 'length')

  const toolWire = 'data: {"choices":[{"delta":{},"finish_reason":"tool_calls"}]}\n\n'
  const toolEvents = await collect(createStreamAdapter().fromSse(chunks(toolWire), { ...options, requestId: 'r-tools' }))
  assert.equal(toolEvents.at(-1).reason, 'tool_calls')
})

test('stream adapter rejects cross-wire DONE markers but accepts OpenAI Chat DONE', async () => {
  const options = { requestId: 'r-done', accountRef: { packageId: 'sample', providerId: 'sample', accountId: 'a1' } }
  for (const wire of ['anthropic-messages', 'openai-responses']) {
    const seen = []
    await assert.rejects((async () => {
      for await (const event of createStreamAdapter().fromSse(chunks('data: [DONE]\n\n'), { ...options, wire })) seen.push(event)
    })(), { code: 'INVALID_RESPONSE' })
    assert.equal(seen.some(event => event.type === 'finish'), false, `${wire} must not accept the OpenAI Chat terminator`)
  }

  const openAi = await collect(createStreamAdapter().fromSse(chunks(
    'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\n',
    'data: [DONE]\n\n',
  ), options))
  assert.deepEqual(openAi.map(event => event.type), ['text', 'finish'])
})

test('stream adapter rejects content-filter finishes in Chat and Responses', async () => {
  const options = { requestId: 'r-filter', accountRef: { packageId: 'sample', providerId: 'sample', accountId: 'a1' } }
  const cases = [
    {
      wire: 'openai-chat',
      input: chunks(
        'data: {"choices":[{"delta":{"content":"partial"}}]}\n\n',
        'data: {"choices":[{"delta":{},"finish_reason":"content_filter"}]}\n\n',
      ),
    },
    {
      wire: 'openai-responses',
      input: chunks('event: response.incomplete\ndata: {"type":"response.incomplete","response":{"status":"incomplete","incomplete_details":{"reason":"content_filter"}}}\n\n'),
    },
  ]
  for (const sample of cases) {
    const seen = []
    let observed
    try {
      for await (const event of createStreamAdapter().fromSse(sample.input, { ...options, wire: sample.wire })) seen.push(event)
    } catch (error) { observed = error }
    assert.equal(observed?.code, 'CONTENT_BLOCKED', `${sample.wire} must report content blocking`)
    assert.equal(observed?.kind, 'invalid_request')
    assert.equal(observed?.scope, 'request')
    assert.equal(observed?.retryable, false)
    assert.equal(seen.some(event => event.type === 'finish'), false)
  }

  const jsonResponse = createStreamAdapter().fromJsonl(chunks('{"object":"response","status":"incomplete","incomplete_details":{"reason":"content_filter"}}\n'), { ...options, wire: 'openai-responses' })
  await assert.rejects(collect(jsonResponse), { code: 'CONTENT_BLOCKED' })
})

test('Responses event and done content-filter terminals reject without finish and retain other outcomes', async () => {
  const options = { requestId: 'r-responses-filter-terminals', accountRef: { packageId: 'sample', providerId: 'sample', accountId: 'a1' } }
  const blocked = { status: 'incomplete', incomplete_details: { reason: 'content_filter' } }
  const cases = [
    ['event-only response.incomplete', [
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"partial"}\n\n',
      `event: response.incomplete\ndata: ${JSON.stringify({ response: blocked })}\n\n`,
    ]],
    ['response.done with incomplete status', [
      'event: response.output_text.delta\ndata: {"type":"response.output_text.delta","delta":"partial"}\n\n',
      `event: response.done\ndata: ${JSON.stringify({ type: 'response.done', response: blocked })}\n\n`,
    ]],
  ]

  for (const [name, wire] of cases) {
    const seen = []
    let observed
    try {
      for await (const event of createStreamAdapter().fromSse(chunks(...wire), { ...options, wire: 'openai-responses' })) seen.push(event)
    } catch (error) { observed = error }
    assert.equal(observed?.code, 'CONTENT_BLOCKED', name)
    assert.equal(observed?.retryable, false, name)
    assert.equal(seen.some(event => event.type === 'text' && event.payload.text === 'partial'), true, `${name} must preserve text emitted before the terminal`)
    assert.equal(seen.some(event => event.type === 'finish'), false, `${name} must not emit finish`)
  }

  const lengthEvents = await collect(createStreamAdapter().fromSse(chunks(
    `event: response.incomplete\ndata: ${JSON.stringify({ type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' } } })}\n\n`,
  ), { ...options, wire: 'openai-responses' }))
  assert.equal(lengthEvents.at(-1).type, 'finish')
  assert.equal(lengthEvents.at(-1).reason, 'length')

  const completedEvents = await collect(createStreamAdapter().fromSse(chunks(
    `event: response.done\ndata: ${JSON.stringify({ type: 'response.done', response: { status: 'completed' } })}\n\n`,
  ), { ...options, wire: 'openai-responses' }))
  assert.equal(completedEvents.at(-1).type, 'finish')
  assert.equal(completedEvents.at(-1).reason, 'stop')
})

test('Responses nested authentication failures retain the route auth verdict', async () => {
  const payload = { type: 'response.failed', response: { status: 'failed', error: { code: 'invalid_api_key', message: 'private provider detail' } } }
  const wire = `event: response.failed\ndata: ${JSON.stringify(payload)}\n\n`
  await assert.rejects(
    collect(createStreamAdapter().fromSse(chunks(wire), {
      wire: 'openai-responses', requestId: 'r-auth-failure',
      accountRef: { packageId: 'sample', providerId: 'sample', accountId: 'a1' },
    })),
    error => error.code === 'AUTH_EXPIRED' && error.kind === 'auth' && error.scope === 'account' && error.retryable === false,
  )
})

test('model normalization deduplicates IDs and retains vendor IDs and account scope', () => {
  const accountRef = { packageId: 'sample', providerId: 'sample', accountId: 'a1' }
  const models = normalizeModels({ data: [
    { id: 'vendor/model-v2', name: 'Model V2', context_length: 8192, operationKinds: ['chat', 'chat', 'invalid'] },
    { id: 'vendor/model-v2', name: 'Duplicate row' },
    { id: 'vendor/other', display_name: 'Other' },
  ] }, { providerId: 'sample', accountRef, idFor: (_row, id) => id.replace('/', ':') })
  assert.equal(models.length, 2)
  assert.equal(models[0].id, 'vendor:model-v2')
  assert.equal(models[0].upstreamId, 'vendor/model-v2')
  assert.equal(models[0].contextWindow, 8192)
  assert.deepEqual(models[0].operationKinds, ['chat'])
  assert.deepEqual(models[0].accountRef, accountRef)
  assert.deepEqual(models[1].source, { version: '1.0.0', source: 'provider-catalog' })
})

test('model normalization rejects a catalog without model IDs', () => {
  assert.throws(() => normalizeModels([{ name: '' }], { providerId: 'sample' }), { code: 'INVALID_RESPONSE' })
})

test('model normalization deduplicates trimmed IDs and falls back from empty upstream IDs', () => {
  const models = normalizeModels([
    { id: ' sample/model ', upstreamId: '' },
    { id: 'sample/model', upstreamId: '   ' },
  ], { providerId: 'sample', idFor: (_row, vendorId) => vendorId })
  assert.equal(models.length, 1)
  assert.equal(models[0].id, 'sample/model')
  assert.equal(models[0].upstreamId, ' sample/model ')
})

test('stream adapter emits ordered OpenAI text, normalized usage, and finish events', async () => {
  const accountRef = { packageId: 'sample', providerId: 'sample', accountId: 'a1' }
  const wire = [
    'data: {"choices":[{"delta":{"content":"hello"},"finish_reason":null}]}\n\n',
    'data: {"choices":[{"delta":{},"finish_reason":"length"}],"usage":{"prompt_tokens":4,"completion_tokens":2}}\n\n',
    'data: [DONE]\n\n',
  ].join('')
  const events = await collect(createStreamAdapter({ now: () => 10 }).fromSse(chunks(wire), { requestId: 'r1', accountRef }))
  assert.deepEqual(events.map(event => [event.sequence, event.type]), [[0, 'text'], [1, 'usage'], [2, 'finish']])
  assert.deepEqual(events[0].payload, { text: 'hello', index: 0 })
  assert.equal(events[1].usage.accountRef.accountId, 'a1')
  assert.equal(events[1].usage.fetchedAt, 10)
  assert.equal(events[2].reason, 'length')
})

test('stream adapter keeps Anthropic event names and maps provider stop reasons', async () => {
  const accountRef = { packageId: 'sample', providerId: 'sample', accountId: 'a1' }
  const wire = [
    'event: message_start\ndata: {"type":"message_start","message":{"usage":{"input_tokens":3}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"bonjour"}}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join('')
  const events = await collect(createStreamAdapter().fromSse(chunks(wire), { wire: 'anthropic-messages', requestId: 'r3', accountRef }))
  assert.deepEqual(events.map(event => event.type), ['usage', 'text', 'finish'])
  assert.equal(events[1].payload.text, 'bonjour')
  assert.equal(events[2].reason, 'stop')
})

test('stream adapter propagates truncated streams and maps provider error envelopes', async () => {
  const options = { requestId: 'r2', accountRef: { packageId: 'sample', providerId: 'sample', accountId: 'a1' } }
  await assert.rejects(collect(createStreamAdapter().fromSse(chunks('data: {"choices":[{"delta":{"content":"partial"}}]}\n\n'), options)), { code: 'STREAM_TRUNCATED' })
  await assert.rejects(collect(createStreamAdapter().fromSse(chunks('data: {"error":{"code":"rate_limit"}}\n\n'), options)), { code: 'RATE_LIMITED' })
  await assert.rejects(collect(createStreamAdapter().fromSse(chunks('data: nope\n'), { ...options, maxBufferBytes: 2 })), { code: 'INVALID_RESPONSE' })
})
