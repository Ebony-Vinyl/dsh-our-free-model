import test from 'node:test'
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { createServer } from 'node:http'
import { createMarketStatsClient, createMarketStatsHttpHandler, createMarketStatsService } from '../index.mjs'

const SECRET = Buffer.alloc(32, 0x5a)
const ITEMS = ['raccoon', 'autoclaw', 'cline', 'zcode', 'sensenova']
const serviceFor = options => createMarketStatsService({ secret: SECRET, knownItems: ITEMS, ...options })

async function temporary(t) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-market-stats-'))
  t.after(() => fs.rm(directory, { recursive: true, force: true, maxRetries: 3 }))
  return directory
}

test('unconfigured and unreachable client data stay unknown rather than becoming demo counts', async t => {
  const client = await createMarketStatsClient({ identityPath: path.join(await temporary(t), 'identity.json') })
  const snapshot = await client.snapshot('zcode')
  const like = await client.like('zcode', 'offline-like')
  assert.equal(snapshot.known, false)
  assert.equal(snapshot.reason, 'endpoint-unconfigured')
  assert.equal(snapshot.likeCount, null)
  assert.equal(like.known, false)
  assert.equal(like.reason, 'endpoint-unconfigured')
  assert.equal(like.likeCount, null)
  assert.equal(client.endpoint, null)
  await assert.rejects(createMarketStatsClient({ endpoint: 'http://stats.example' }), /MARKET_STATS_ENDPOINT_INVALID/)
})

test('likes and unlikes are state-idempotent, event-idempotent, and actor scoped', async t => {
  const directory = await temporary(t)
  const service = await serviceFor({ directory })
  const first = await service.registerActor()
  const second = await service.registerActor()

  const liked = await service.mutate({ itemId: 'raccoon', action: 'like', credential: first.credential, idempotencyKey: 'like-1' })
  assert.equal(liked.likeCount, 1)
  assert.equal(liked.liked, true)
  const replay = await service.mutate({ itemId: 'raccoon', action: 'like', credential: first.credential, idempotencyKey: 'like-1' })
  assert.equal(replay.likeCount, 1)
  assert.equal(replay.idempotent, true)
  const sameState = await service.mutate({ itemId: 'raccoon', action: 'like', credential: first.credential, idempotencyKey: 'like-2' })
  assert.equal(sameState.likeCount, 1)

  const isolated = await service.get({ itemId: 'raccoon', credential: second.credential })
  assert.equal(isolated.likeCount, 1)
  assert.equal(isolated.liked, false)
  const unliked = await service.mutate({ itemId: 'raccoon', action: 'unlike', credential: first.credential, idempotencyKey: 'unlike-1' })
  assert.equal(unliked.likeCount, 0)
  assert.equal(unliked.liked, false)
  const replayUnlike = await service.mutate({ itemId: 'raccoon', action: 'unlike', credential: first.credential, idempotencyKey: 'unlike-1' })
  assert.equal(replayUnlike.likeCount, 0)
  await assert.rejects(service.mutate({ itemId: 'raccoon', action: 'like', credential: first.credential, idempotencyKey: 'unlike-1' }), /MARKET_STATS_EVENT_REUSE/)
  await service.close()
})

test('event signals are deduped, weekly usage is time bounded, and counters persist across restart', async t => {
  const directory = await temporary(t)
  let time = Date.parse('2026-11-28T00:00:00.000Z')
  const now = () => new Date(time).toISOString()
  let service = await serviceFor({ directory, now })
  const actor = await service.registerActor()
  const download = await service.recordSignal({ itemId: 'autoclaw', kind: 'download', credential: actor.credential, idempotencyKey: 'download-1', eventId: 'download-event-1' })
  assert.equal(download.downloads, 1)
  assert.equal((await service.recordSignal({ itemId: 'autoclaw', kind: 'download', credential: actor.credential, idempotencyKey: 'download-1', eventId: 'download-event-1' })).downloads, 1)
  await service.recordSignal({ itemId: 'autoclaw', kind: 'use', credential: actor.credential, idempotencyKey: 'use-1', eventId: 'use-event-1' })
  time -= 8 * 24 * 60 * 60 * 1000
  await service.recordSignal({ itemId: 'autoclaw', kind: 'use', credential: actor.credential, idempotencyKey: 'use-2', eventId: 'use-event-2' })
  await service.close()

  service = await serviceFor({ directory, now })
  const snapshot = await service.get({ itemId: 'autoclaw', credential: actor.credential })
  assert.equal(snapshot.downloads, 1)
  assert.equal(snapshot.weekUses, 1)
  assert.equal(snapshot.liked, false)
  await service.close()
  const persisted = await fs.readFile(path.join(directory, 'state.json'), 'utf8')
  assert.equal(persisted.includes(actor.actorId), false, 'disk stores an actor hash, never the installation identifier')
})

test('server credentials survive restart and corrupted primary state recovers the last committed backup', async t => {
  const directory = await temporary(t)
  let service = await serviceFor({ directory })
  const actor = await service.registerActor()
  await service.mutate({ itemId: 'cline', action: 'like', credential: actor.credential, idempotencyKey: 'persist-like' })
  await service.close()
  await fs.writeFile(path.join(directory, 'state.json'), '{corrupt')

  service = await serviceFor({ directory })
  const recovered = await service.get({ itemId: 'cline', credential: actor.credential })
  assert.equal(recovered.likeCount, 1, 'the backup tracks the latest committed snapshot')
  assert.equal(recovered.liked, true)
  await service.close()
  const restored = JSON.parse(await fs.readFile(path.join(directory, 'state.json'), 'utf8'))
  assert.equal(restored.format, 'ofm-market-stats/1')
})

test('missing primary state recovers a valid backup instead of initializing empty state', async t => {
  const directory = await temporary(t)
  let service = await serviceFor({ directory })
  const actor = await service.registerActor()
  await service.mutate({ itemId: 'cline', action: 'like', credential: actor.credential, idempotencyKey: 'missing-primary-like' })
  await service.close()
  await fs.rm(path.join(directory, 'state.json'))

  service = await serviceFor({ directory })
  const recovered = await service.get({ itemId: 'cline', credential: actor.credential })
  assert.equal(recovered.likeCount, 1)
  assert.equal(recovered.liked, true)
  await service.close()
  const restored = JSON.parse(await fs.readFile(path.join(directory, 'state.json'), 'utf8'))
  const backup = JSON.parse(await fs.readFile(path.join(directory, 'state.json.bak'), 'utf8'))
  assert.deepEqual(restored, backup)
})

test('missing primary state with an invalid backup fails closed instead of silently initializing empty state', async t => {
  const directory = await temporary(t)
  await fs.writeFile(path.join(directory, 'state.json.bak'), '{corrupt backup')

  await assert.rejects(serviceFor({ directory }))
  await assert.rejects(fs.access(path.join(directory, 'state.json')), { code: 'ENOENT' })
})

test('corrupt primary and corrupt backup fail closed without replacing either file', async t => {
  const directory = await temporary(t)
  const primary = path.join(directory, 'state.json')
  const backup = path.join(directory, 'state.json.bak')
  await fs.writeFile(primary, '{corrupt primary')
  await fs.writeFile(backup, '{corrupt backup')

  await assert.rejects(serviceFor({ directory }))
  assert.equal(await fs.readFile(primary, 'utf8'), '{corrupt primary')
  assert.equal(await fs.readFile(backup, 'utf8'), '{corrupt backup')
})

test('HTTP service enforces credentials, item and idempotency contracts and exposes allowlisted CORS', async t => {
  const service = await serviceFor({ directory: await temporary(t) })
  const handler = createMarketStatsHttpHandler({ service, allowedOrigins: ['https://market.example'] })
  const server = createServer((req, res) => { void handler(req, res) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await service.close() })
  const endpoint = `http://127.0.0.1:${server.address().port}`
  const health = await fetch(`${endpoint}/health`, { headers: { origin: 'https://market.example' } })
  assert.equal(health.status, 200)
  assert.equal(health.headers.get('access-control-allow-origin'), 'https://market.example')
  const actorResponse = await fetch(`${endpoint}/v1/actors`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ actorId: crypto.randomUUID() }) })
  assert.equal(actorResponse.status, 201)
  const actor = await actorResponse.json()
  const missing = await fetch(`${endpoint}/v1/items/zcode`)
  assert.equal(missing.status, 200)
  assert.equal((await missing.json()).liked, null)
  const batch = await fetch(`${endpoint}/v1/stats?ids=zcode,unknown-provider`)
  assert.equal(batch.status, 200)
  const batchBody = await batch.json()
  assert.equal(batchBody.items[0].likeCount, 0)
  assert.equal(batchBody.items[1].known, false)
  const invalidBatchCredential = await fetch(`${endpoint}/v1/stats?ids=zcode`, { headers: { authorization: 'Bearer invalid' } })
  assert.equal(invalidBatchCredential.status, 401)
  assert.deepEqual(await invalidBatchCredential.json(), { error: 'MARKET_STATS_CREDENTIAL_INVALID' })
  const response = await fetch(`${endpoint}/v1/items/zcode/like`, { method: 'POST', headers: { authorization: `Bearer ${actor.credential}`, 'idempotency-key': 'http-like', 'content-type': 'application/json' }, body: '{}' })
  assert.equal(response.status, 200)
  assert.equal((await response.json()).likeCount, 1)
  const invalid = await fetch(`${endpoint}/v1/items/bad%2Fid/like`, { method: 'POST', headers: { authorization: `Bearer ${actor.credential}`, 'idempotency-key': 'bad', 'content-type': 'application/json' }, body: '{}' })
  assert.equal(invalid.status, 404)
})

test('client persists its anonymous identity and retries with stable idempotency keys', async t => {
  const directory = await temporary(t)
  const service = await serviceFor({ directory: path.join(directory, 'server') })
  const handler = createMarketStatsHttpHandler({ service })
  const server = createServer((req, res) => { void handler(req, res) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await service.close() })
  const endpoint = `http://127.0.0.1:${server.address().port}`
  const identityPath = path.join(directory, 'client', 'identity.json')
  let client = await createMarketStatsClient({ endpoint, identityPath })
  const first = await client.like('sensenova', 'stable-event')
  assert.equal(first.likeCount, 1)
  await client.close()
  client = await createMarketStatsClient({ endpoint, identityPath })
  const snapshot = await client.snapshot('sensenova')
  assert.equal(snapshot.liked, true)
  assert.equal(snapshot.likeCount, 1)
  await client.close()
})

test('browsing public stats and their offline cache never registers an installation', async t => {
  const identityPath = path.join(await temporary(t), 'client', 'identity.json')
  const service = await serviceFor({ directory: await temporary(t) })
  t.after(() => service.close())
  const calls = []
  const client = await createMarketStatsClient({
    endpoint: 'http://127.0.0.1', identityPath,
    fetchImpl: async (url, options) => {
      calls.push({ method: options.method ?? 'GET', path: url.pathname, authenticated: 'authorization' in options.headers })
      return Response.json(await service.list({ itemIds: url.searchParams.get('ids').split(',') }))
    },
  })
  const fresh = await client.stats(['raccoon', 'not-in-catalog'])
  assert.deepEqual(calls, [{ method: 'GET', path: '/v1/stats', authenticated: false }])
  assert.equal(fresh.freshness, 'fresh')
  assert.equal(fresh.items[0].liked, false, 'both market pages require a boolean to enable the first Like')
  assert.equal(fresh.items[1].liked, null)
  const offline = await createMarketStatsClient({ endpoint: 'http://127.0.0.1', identityPath, fetchImpl: null })
  const stale = await offline.stats(['raccoon'])
  assert.equal(stale.freshness, 'stale')
  assert.equal(stale.items[0].liked, false)
  assert.deepEqual(await fs.readdir(path.dirname(identityPath)), ['identity.json.stats-cache.json'])
})

test('an anonymous stats request rejected by the service stays anonymous', async t => {
  const identityPath = path.join(await temporary(t), 'identity.json')
  const requests = []
  const client = await createMarketStatsClient({
    endpoint: 'http://127.0.0.1', identityPath,
    fetchImpl: async url => {
      requests.push(url.pathname)
      return Response.json({}, { status: 401 })
    },
  })
  assert.equal((await client.stats(['raccoon'])).known, false)
  assert.deepEqual(requests, ['/v1/stats'])
  assert.deepEqual(await fs.readdir(path.dirname(identityPath)), [])
})

test('bulk stats include first votes from another window and renew the same expired identity', async t => {
  const directory = await temporary(t)
  let time = Date.parse('2026-11-28T00:00:00.000Z')
  const now = () => new Date(time).toISOString()
  const service = await serviceFor({ directory: path.join(directory, 'server'), now })
  const handler = createMarketStatsHttpHandler({ service })
  const server = createServer((req, res) => { void handler(req, res) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await service.close() })
  const identityPath = path.join(directory, 'client', 'identity.json')
  const options = { endpoint: `http://127.0.0.1:${server.address().port}`, identityPath, now }
  const client = await createMarketStatsClient(options)
  const reader = await createMarketStatsClient(options)
  assert.equal((await reader.stats(['raccoon'])).items[0].liked, false)
  await assert.rejects(fs.access(identityPath), { code: 'ENOENT' })
  await client.like('raccoon', 'bulk-like-state')
  const original = JSON.parse(await fs.readFile(identityPath, 'utf8'))
  const result = await reader.stats(['raccoon', 'autoclaw'])
  assert.equal(result.known, true)
  assert.equal(result.items.find(item => item.itemId === 'raccoon').liked, true)
  assert.equal(result.items.find(item => item.itemId === 'autoclaw').liked, false)
  time += 91 * 24 * 60 * 60 * 1000
  const renewed = await reader.stats(['raccoon'])
  assert.equal(renewed.items[0].liked, true)
  const current = JSON.parse(await fs.readFile(identityPath, 'utf8'))
  assert.equal(current.actorId, original.actorId)
  assert.notEqual(current.credential, original.credential)
  await reader.close()
  await client.close()
})

test('expired server credentials renew for the same actor and replay a lost-write retry safely', async t => {
  const directory = await temporary(t)
  const serviceDirectory = path.join(directory, 'server')
  let service = await serviceFor({ directory: serviceDirectory })
  let handler = createMarketStatsHttpHandler({ service })
  let server = createServer((req, res) => { void handler(req, res) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const endpoint = `http://127.0.0.1:${server.address().port}`
  const port = server.address().port
  const identityPath = path.join(directory, 'client', 'identity.json')
  const client = await createMarketStatsClient({ endpoint, identityPath })
  const first = await client.like('zcode', 'secret-rotation-event')
  assert.equal(first.likeCount, 1)
  const actorId = JSON.parse(await fs.readFile(identityPath, 'utf8')).actorId
  await new Promise(resolve => server.close(resolve))
  await service.close()

  service = await createMarketStatsService({ directory: serviceDirectory, secret: Buffer.alloc(32, 0x31), knownItems: ITEMS })
  handler = createMarketStatsHttpHandler({ service })
  server = createServer((req, res) => { void handler(req, res) })
  await new Promise(resolve => server.listen(port, '127.0.0.1', resolve))
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await service.close(); await client.close() })
  const reader = await createMarketStatsClient({ endpoint, identityPath })
  const renewed = await client.like('zcode', 'secret-rotation-event')
  assert.equal(renewed.likeCount, 1)
  const result = await reader.stats(['zcode'])
  assert.equal(result.items[0].liked, true)
  await reader.close()
  assert.equal(JSON.parse(await fs.readFile(identityPath, 'utf8')).actorId, actorId)
})

test('mutations reject catalog IDs without returning a fabricated zero', async t => {
  const service = await serviceFor({ directory: await temporary(t) })
  const actor = await service.registerActor()
  const unknown = await service.get({ itemId: 'not-in-catalog' })
  assert.equal(unknown.known, false)
  assert.equal(unknown.likeCount, null)
  await assert.rejects(service.mutate({ itemId: 'not-in-catalog', action: 'like', credential: actor.credential, idempotencyKey: 'unknown-like' }), /MARKET_STATS_UNKNOWN_ITEM/)
  await service.close()
})

test('server credentials expire and are rejected after the configured ninety-day lifetime', async t => {
  const directory = await temporary(t)
  let time = Date.parse('2026-11-28T00:00:00.000Z')
  const service = await serviceFor({ directory, now: () => new Date(time).toISOString() })
  const actor = await service.registerActor()
  assert.equal((await service.get({ itemId: 'zcode', credential: actor.credential })).known, true)
  time += 91 * 24 * 60 * 60 * 1000
  await assert.rejects(service.get({ itemId: 'zcode', credential: actor.credential }), /MARKET_STATS_CREDENTIAL_INVALID/)
  await service.close()
})

test('v0 store is migrated once with a retained pre-migration backup', async t => {
  const directory = await temporary(t)
  await fs.writeFile(path.join(directory, 'state.json'), JSON.stringify({ format: 'ofm-market-stats/0', schemaVersion: 0, revision: 4, updatedAt: '2026-11-27T00:00:00.000Z', actors: {}, items: { zcode: { likeCount: 3, downloads: 2 } }, events: {}, votes: {} }))
  const service = await serviceFor({ directory })
  const result = await service.get({ itemId: 'zcode' })
  assert.equal(result.likeCount, 3)
  assert.equal(result.downloads, 2)
  assert.equal(result.weekUses, 0)
  assert.equal(JSON.parse(await fs.readFile(path.join(directory, 'state.json'), 'utf8')).schemaVersion, 1)
  assert.equal(JSON.parse(await fs.readFile(path.join(directory, 'state.json.v0.bak'), 'utf8')).schemaVersion, 0)
  await service.close()
})

test('two clients share the durable anonymous actor and read cached market counts as stale when offline', async t => {
  const directory = await temporary(t)
  const service = await serviceFor({ directory: path.join(directory, 'server') })
  const handler = createMarketStatsHttpHandler({ service })
  const server = createServer((req, res) => { void handler(req, res) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { await new Promise(resolve => server.close(resolve)); await service.close() })
  const endpoint = `http://127.0.0.1:${server.address().port}`
  const identityPath = path.join(directory, 'client', 'identity.json')
  const [first, second] = await Promise.all([
    createMarketStatsClient({ endpoint, identityPath }),
    createMarketStatsClient({ endpoint, identityPath }),
  ])
  await Promise.all([first.like('raccoon', 'cross-window-a'), second.snapshot('raccoon')])
  const stored = JSON.parse(await fs.readFile(identityPath, 'utf8'))
  const fresh = await first.stats(['raccoon', 'autoclaw'])
  assert.equal(fresh.freshness, 'fresh')
  assert.equal(fresh.items.find(row => row.itemId === 'raccoon').likeCount, 1)
  assert.equal(fresh.items.find(row => row.itemId === 'autoclaw').weekUses, 0)
  await first.close(); await second.close()

  const offline = await createMarketStatsClient({ endpoint: 'http://127.0.0.1:1', identityPath })
  const stale = await offline.stats(['raccoon', 'autoclaw'])
  assert.equal(stale.freshness, 'stale')
  assert.equal(stale.items.find(row => row.itemId === 'raccoon').likeCount, 1)
  await offline.close()
  assert.equal(typeof stored.actorId, 'string')
})

test('invalid identifiers, short secrets, invalid event ids and rate bursts fail closed', async t => {
  const directory = await temporary(t)
  await assert.rejects(createMarketStatsService({ directory: path.join(directory, 'short'), secret: Buffer.alloc(8), knownItems: ITEMS }), /MARKET_STATS_SECRET_TOO_SHORT/)
  const service = await serviceFor({ directory: path.join(directory, 'normal'), maxEventsPerWindow: 2 })
  const actor = await service.registerActor()
  await assert.rejects(service.get({ itemId: '../private', credential: actor.credential }), /MARKET_STATS_INVALID_ITEM/)
  await assert.rejects(service.mutate({ itemId: 'zcode', action: 'like', credential: actor.credential, idempotencyKey: 'bad id' }), /MARKET_STATS_EVENT_REQUIRED/)
  await service.mutate({ itemId: 'zcode', action: 'like', credential: actor.credential, idempotencyKey: 'burst-1' })
  await service.mutate({ itemId: 'zcode', action: 'unlike', credential: actor.credential, idempotencyKey: 'burst-2' })
  await assert.rejects(service.mutate({ itemId: 'zcode', action: 'like', credential: actor.credential, idempotencyKey: 'burst-3' }), /MARKET_STATS_RATE_LIMITED/)
  await service.close()
})
