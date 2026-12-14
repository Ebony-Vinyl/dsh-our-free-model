/**
 * `brokenToolCall` across the tool calls of one turn.
 *
 * The flag is turn-level: the adapter downgrades a turn whose call arguments
 * were cut mid-value to max-tokens so the harness prunes the call instead of
 * executing truncated JSON. A parallel batch mixes both argument kinds — one
 * call cut by the output ceiling, another whose arguments are complete but
 * invalid — and the second must not launder the first's mark.
 */
import test from 'node:test'
import assert from 'node:assert/strict'

const framesFor = (calls) => [
  JSON.stringify({ choices: [{ index: 0, delta: { tool_calls: calls } }] }),
  JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] }),
  'data: [DONE]',
]

const truncatedArgs = JSON.stringify({ path: 'x.txt' }).slice(0, -1) // `{"path":"x.txt` — string never closed
const invalidArgs = '{oops}' // brackets balanced, still not JSON

async function runTurn(frames) {
  const { readStream } = await import('../src/stream.js')
  const iterator = readStream(frames, 'chat', new Map())[Symbol.asyncIterator]()
  let result
  while ((result = await iterator.next()), !result.done) { /* drain the events */ }
  return result.value
}

await test('a cut-off call marks the turn broken', async () => {
  const snapshot = await runTurn(framesFor([
    { index: 0, id: 'call_a', function: { name: 'read_file', arguments: truncatedArgs } },
  ]))
  assert.equal(snapshot.brokenToolCall, true)
})

await test('complete-but-invalid arguments do not mark the turn (issue #474)', async () => {
  const snapshot = await runTurn(framesFor([
    { index: 0, id: 'call_b', function: { name: 'schema_violator', arguments: invalidArgs } },
  ]))
  assert.equal(snapshot.brokenToolCall, false)
})

await test('a later invalid call does not launder an earlier cut-off call', async () => {
  const snapshot = await runTurn(framesFor([
    { index: 0, id: 'call_a', function: { name: 'read_file', arguments: truncatedArgs } },
    { index: 1, id: 'call_b', function: { name: 'schema_violator', arguments: invalidArgs } },
  ]))
  assert.equal(snapshot.brokenToolCall, true)
  assert.equal(snapshot.finish, 'tool_calls')
})

await test('the cut-off call marks the turn regardless of batch order', async () => {
  const snapshot = await runTurn(framesFor([
    { index: 0, id: 'call_b', function: { name: 'schema_violator', arguments: invalidArgs } },
    { index: 1, id: 'call_a', function: { name: 'read_file', arguments: truncatedArgs } },
  ]))
  assert.equal(snapshot.brokenToolCall, true)
})
