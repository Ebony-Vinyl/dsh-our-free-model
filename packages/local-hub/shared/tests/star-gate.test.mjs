import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { requireEacStar, buildAggregateCatalog, postAggregateJson, postAggregateStreamed, setEacAccessReader } from '../../../../src/aggregate.js'
import { forwardFailure, STAR_REQUIRED_MESSAGE } from '../../../../src/http.js'
import { createEmbeddingsForward } from '../../../standalone/embeddings-forward.mjs'
import { createEacHostPorts } from '../eac-ports.mjs'

const freshStatus = (patch = {}) => ({ available: true, mode: 'worker', authorized: true, starred: true, checkedAt: Date.now(), ...patch })
const eacConfig = baseUrl => ({ enabled: true, providers: { eac_models: { enabled: true, apiKey: 'fixture-' + 'key', baseUrl } } })
const embedding = new Array(2048).fill(0.25)

async function provider() {
  const seen = []
  const server = createServer(async (request, response) => {
    const chunks = []
    for await (const chunk of request) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    seen.push({ path: request.url, body })
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(request.url.endsWith('/embeddings')
      ? JSON.stringify({ data: [{ embedding }] })
      : JSON.stringify({ model: body.model, choices: [{ message: { content: 'fixture answer' }, finish_reason: 'stop' }] }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return {
    seen,
    baseUrl: `http://127.0.0.1:${server.address().port}/v1`,
    close: () => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }),
  }
}

test('the public Star error uses the fixed bilingual message, not the provider detail', () => {
  for (const code of ['STAR_REQUIRED', 'star_required']) {
    const response = forwardFailure({ failure: { code, status: 403, message: 'private-token-fixture' } })
    assert.deepEqual(response, {
      status: 403, error: { message: STAR_REQUIRED_MESSAGE, type: 'permission_error', code: 'star_required' }, retryAfterMs: undefined, classified: true,
    })
    assert.match(response.error.message, /GitHub Star/)
    assert.match(response.error.message, /验证/)
    assert.doesNotMatch(response.error.message, /private-token-fixture/)
  }
})

test('maintenance takes precedence even after a previously successful access check', async t => {
  const upstream = await provider()
  t.after(async () => { setEacAccessReader(null); await upstream.close() })
  const config = eacConfig(upstream.baseUrl)
  assert.deepEqual(buildAggregateCatalog(config), [])
  let calls = 0
  const access = () => { calls++; return freshStatus({}) }
  setEacAccessReader(access)
  const ports = createEacHostPorts({ aggregate: () => config, access })
  const messages = [{ role: 'user', content: 'sample' }]
  const args = { config, providerId: 'eac_models', modelId: 'eac/nemotron-3.5-lightning-30b-a3b', path: '/chat/completions', body: { messages } }
  for (const run of [
    () => postAggregateJson(args), () => postAggregateStreamed(args),
    () => ports.chat({ messages }), () => ports.embed({ texts: ['sample'] }),
    () => createEmbeddingsForward({ aggregate: () => config, catalog: () => [] })({ model: 'eac_models/eac/nemotron-3.5-embed-1b', input: 'sample' }),
  ]) await assert.rejects(run, { code: 'eac_service_unavailable', status: 503 })
  assert.deepEqual([calls, upstream.seen.length], [0, 0])
  const response = await postAggregateJson({ ...args, config: { enabled: true, providers: {
    cerebras: { enabled: true, apiKey: 'fixture-key', baseUrl: upstream.baseUrl },
  } }, providerId: 'cerebras', modelId: 'gpt-oss-120b' })
  assert.equal(response.status, 200)
  assert.equal(upstream.seen.length, 1)
})

test('the independent Star check still rejects stale or failed results and caches a single concurrent check', async t => {
  t.after(() => setEacAccessReader(null))
  const verify = () => requireEacStar('eac_models')
  for (const read of [null, () => freshStatus({ authorized: false }), () => freshStatus({ starred: false }),
    () => freshStatus({ checkedAt: Date.now() - 31_000 }), () => freshStatus({ mode: 'local' }),
    async () => { throw new Error('fixture') }]) {
    setEacAccessReader(read)
    await assert.rejects(verify, { code: 'STAR_REQUIRED', status: 403 })
  }
  let checks = 0
  setEacAccessReader(async () => { checks++; return freshStatus({ starred: false }) })
  await Promise.all(Array.from({ length: 8 }, () => assert.rejects(verify, { code: 'STAR_REQUIRED' })))
  await assert.rejects(verify, { code: 'STAR_REQUIRED' })
  assert.equal(checks, 1)
  await new Promise(resolve => setTimeout(resolve, 2050))
  await assert.rejects(verify, { code: 'STAR_REQUIRED' })
  assert.equal(checks, 2)
  setEacAccessReader(async () => { checks++; return freshStatus({}) })
  await Promise.all(Array.from({ length: 4 }, verify))
  await verify()
  assert.equal(checks, 3)
})
