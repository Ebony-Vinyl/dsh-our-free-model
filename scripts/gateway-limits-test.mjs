/** Per-key RPM/TPM/concurrency admission and usage telemetry at the HTTP boundary. */
import assert from 'node:assert/strict'
import { startForwardServer } from '../src/forward.js'
import { authenticateGatewayKey, createGatewayKey } from '../src/gateway-keys.js'
import { createGatewayLimiter } from '../src/gateway-limits.js'
import { recordGatewayUsage } from '../src/store.js'

let records = []
const issue = input => { const value = createGatewayKey(records, input); records = value.records; return value }
const rpmKey = issue({ label: 'rpm', scopes: ['chat:write'], limits: { rpm: 2 } })
const tpmKey = issue({ label: 'tpm', scopes: ['chat:write'], limits: { tpm: 10 } })
const chunkKey = issue({ label: 'chunked', scopes: ['chat:write'], limits: { tpm: 1024 } })
const listKey = issue({ label: 'models-list', scopes: ['models:read', 'chat:write'], limits: { tpm: 500 } })
const concurrentKey = issue({ label: 'concurrency', scopes: ['chat:write'], limits: { concurrency: 1 } })
const rootKey = 'root-key'
const usage = []
const limiter = createGatewayLimiter()
let hold = false, release
const complete = async request => {
  if (hold) await new Promise(resolve => { release = resolve })
  return { text: 'ok', toolCalls: [], usage: { inputTokens: 1, outputTokens: 1 } }
}
const server = await startForwardServer({
  config: () => ({ host: '127.0.0.1', port: 0, enabled: true, key: rootKey }),
  authenticate: key => authenticateGatewayKey(records, key),
  authorize: () => true,
  gatewayAdmit: ({ principal, estimateTokens }) => limiter.admit(principal, { estimateTokens }),
  gatewaySettle: ({ principal, estimatedTokens, actualTokens }) => limiter.settle(principal, { estimatedTokens, actualTokens }),
  onGatewayUsage: event => usage.push(event),
  modelRows: () => [{ id: 'm', created: 1, owned_by: 'ofm' }],
  complete,
})
const base = `http://127.0.0.1:${server.port}`
const turn = model => ({ model, messages: [{ role: 'user', content: 'hello there' }] })
const call = (key, body = turn('m')) => fetch(base + '/v1/chat/completions', {
  method: 'POST',
  headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(JSON.stringify(body))) },
  body: JSON.stringify(body),
})
const chunkedCall = key => {
  const body = JSON.stringify(turn('m'))
  const stream = new ReadableStream({ start(controller) { controller.enqueue(new TextEncoder().encode(body)); controller.close() } })
  return fetch(base + '/v1/chat/completions', {
    method: 'POST', duplex: 'half',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
    body: stream,
  })
}
try {
  assert.equal((await call(rpmKey.key)).status, 200)
  assert.equal((await call(rpmKey.key)).status, 200)
  const limited = await call(rpmKey.key)
  assert.equal(limited.status, 429)
  const error = await limited.json()
  assert.equal(error.error.code, 'rate_limit_exceeded')
  assert.ok(Number(limited.headers.get('retry-after')) >= 1)

  const tooLarge = await call(tpmKey.key)
  assert.equal(tooLarge.status, 429, 'a body larger than the whole minute budget is refused before dispatch')
  const small = await call(tpmKey.key, { model: 'm', messages: [] })
  assert.equal(small.status, 200, 'a small request fits the remaining budget')

  // A bodyless GET carries no Content-Length and spends no tokens. It must not
  // reserve the chunked-upload floor or consume the minute's token budget.
  const listed = await fetch(base + '/v1/models', { headers: { authorization: `Bearer ${listKey.key}` } })
  assert.equal(listed.status, 200, 'GET /v1/models must not be refused by a TPM floor')
  assert.equal((await listed.json()).data.length, 1)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(limiter.snapshot(listKey.metadata.id)?.tokensLastMinute ?? 0, 0, 'listing models spends no tokens')
  assert.equal((await call(listKey.key)).status, 200, 'the listing leaves the token budget for completions')

  // Chunked uploads carry no Content-Length. They must reserve the TPM floor,
  // otherwise a caller can spend an unlimited budget by omitting the header.
  assert.equal((await chunkedCall(chunkKey.key)).status, 200)
  assert.equal((await chunkedCall(chunkKey.key)).status, 200)
  assert.equal((await chunkedCall(chunkKey.key)).status, 429, 'the chunked floor bounds the minute budget')

  // Hold the first completion open so the second request sees the concurrency slot taken.
  hold = true
  const first = call(concurrentKey.key)
  for (let i = 0; i < 100 && !release; i++) await new Promise(resolve => setTimeout(resolve, 10))
  assert.ok(release, 'the first completion must be in flight')
  const second = await call(concurrentKey.key)
  assert.equal(second.status, 429)
  release()
  hold = false
  assert.equal((await first).status, 200)

  assert.equal((await call(rootKey)).status, 200, 'the full-access key bypasses per-key budgets')
  await new Promise(resolve => setTimeout(resolve, 50))
  assert.ok(usage.length >= 4)
  assert.ok(usage.every(event => event.principal?.id && Number.isSafeInteger(event.tokens) && event.tokens >= 0 && event.estimatedTokens === true))
  assert.ok(usage.filter(event => event.path === '/v1/chat/completions').every(event => event.tokens > 0))
  assert.equal(usage.some(event => event.principal.id === rpmKey.metadata.id), true)
} finally { await server.close() }

const persisted = { value: undefined, edit(mutate) { this.value = mutate(this.value ?? { gatewayKeys: {} }); return this.value } }
recordGatewayUsage(persisted, rpmKey.metadata.id, { tokens: 12, estimatedTokens: true, status: 200, at: 1000 })
recordGatewayUsage(persisted, rpmKey.metadata.id, { tokens: 3, estimatedTokens: true, status: 500, at: 2000 })
const row = persisted.value.gatewayKeys[rpmKey.metadata.id]
assert.deepEqual({ requests: row.requests, failed: row.failed, tokens: row.tokens, estimated: row.estimatedTokens }, { requests: 2, failed: 1, tokens: 15, estimated: true })
process.stdout.write('gateway-limits: rpm, tpm, concurrency, master bypass, usage telemetry and persistence passed\n')
