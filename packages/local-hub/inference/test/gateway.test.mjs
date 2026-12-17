import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { once } from 'node:events'
import { createGateway } from '../../gateway.mjs'
import { postAggregateStreamed } from '../../../../src/aggregate.js'

test('OFM-local gateway requests stream usage, preserves options and forwards usage frames unchanged', async () => {
  const requests = [], usage = { prompt_tokens: 31, completion_tokens: 6, total_tokens: 37, completion_tokens_details: { reasoning_tokens: 2, accepted_prediction_tokens: 1 } }
  let tail = { id: 'engine', choices: [], usage }
  const server = createServer(async (req, res) => {
    let body = ''
    for await (const chunk of req) body += chunk
    requests.push(JSON.parse(body))
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end(`data: {"choices":[{"delta":{"content":"Hello!"},"finish_reason":"stop"}]}\n\ndata: ${JSON.stringify(tail)}\n\ndata: [DONE]\n\n`)
  })
  server.listen(0, '127.0.0.1'); await once(server, 'listening')
  const gateway = createGateway({ settings: { get: () => ({ aggregate: { enabled: true, providers: {} } }) } })
  gateway.bindRegistry({ engine: () => ({ status: () => ({ state: 'running' }), withConnection: fn => fn({
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`, headers: { authorization: 'Bearer fixture-private-engine-token-at-least32' },
  }) }) })
  gateway.register({ engineId: 'fixture', models: [{ id: 'tiny', modelId: 'engine-model', displayName: 'Fixture' }] })
  try {
    const config = gateway.runtimeSettings.get().aggregate
    const body = { model: 'ofm_local/tiny', messages: [{ role: 'user', content: 'Hi' }], temperature: .2, tools: [] }
    const call = async body => {
      const seen = []
      await postAggregateStreamed({ config, providerId: 'ofm_local', modelId: 'tiny', body, onData: raw => seen.push(JSON.parse(raw)) })
      return seen
    }
    assert.deepEqual((await call(body)).at(-1), tail)
    assert.deepEqual(requests[0], { ...body, model: 'engine-model', stream: true, stream_options: { include_usage: true } })
    const options = { include_usage: false, continuous_usage_stats: true }
    await call(JSON.stringify({ ...body, stream_options: options }))
    assert.deepEqual(requests[1].stream_options, options)
    tail = { choices: [], timings: { prompt_n: 18, predicted_n: 4 } }
    assert.deepEqual((await call(body)).at(-1).usage, { prompt_tokens: 18, completion_tokens: 4, total_tokens: 22 })
    tail = { choices: [] }
    assert.ok((await call(body)).every(frame => frame.usage === undefined))
    assert.ok(body.stream_options === undefined)
  } finally {
    gateway.close(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve))
  }
})
