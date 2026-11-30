import test from 'node:test'
import assert from 'node:assert/strict'
import { mapAdapterError } from '../adapters/errors.mjs'
import { decodeAnthropic, decodeJsonl, decodeOpenAI } from '../adapters/sse.mjs'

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
