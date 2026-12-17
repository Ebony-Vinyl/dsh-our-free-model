import test from 'node:test'
import assert from 'node:assert/strict'
import { createPrivateKey, createPublicKey, sign, verify } from 'node:crypto'
import { deflateSync } from 'node:zlib'
import { EventEmitter } from 'node:events'
import { createWebhookVerifier } from '../qq/webhook.mjs'
import { createMediaFetcher, inspectMedia, MEDIA_LIMITS, pinnedHttps } from '../qq/media.mjs'
import { createTokenManager } from '../qq/api.mjs'
import { createGateway } from '../qq/gateway.mjs'
import { createJournal } from '../qq/journal.mjs'
import { normalizeDispatch } from '../qq/normalize.mjs'
import { c2cFrame, FakeTime, FakeSocket, memoryPersistence, flush } from './helpers.mjs'

function crc(bytes) { let value = 0xffffffff; for (const byte of bytes) { value ^= byte; for (let i = 0; i < 8; i++) value = (value >>> 1) ^ ((value & 1) ? 0xedb88320 : 0) }; return (value ^ 0xffffffff) >>> 0 }
export function png(width = 1, height = 1) {
  const chunk = (kind, body) => { const value = Buffer.alloc(12 + body.length); value.writeUInt32BE(body.length); value.write(kind, 4); body.copy(value, 8); value.writeUInt32BE(crc(value.subarray(4, 8 + body.length)), 8 + body.length); return value }
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8; header[9] = 6
  const pixel = Buffer.alloc(5); pixel[1] = 255; pixel[4] = 255
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', header), chunk('IDAT', deflateSync(pixel)), chunk('IEND', Buffer.alloc(0))])
}
function oracleKeys() {
  // RFC8032 test-vector seed is public test material. Using seed as secret avoids a second derivation oracle.
  const seed = Buffer.alloc(32, 97)
  const privateKey = createPrivateKey({ key: { kty: 'OKP', crv: 'Ed25519', d: seed.toString('base64url'), x: 'rwaj4ykXFOTzVsGcmxXNGVHsbmZiqne-B1R_KJODNB0' }, format: 'jwk' })
  return { privateKey, publicKey: createPublicKey(privateKey) }
}

test('unmounted webhook raw-byte signatures/challenge, replay and durable acceptance boundary', async () => {
  const time = new FakeTime(), keys = oracleKeys(), replay = new Set(), calls = []
  const handle = createWebhookVerifier({ appId: 'fake-app', secret: 'a'.repeat(32), clock: time.clock, replayStore: { has: async key => replay.has(key), put: async key => replay.add(key) }, accept: async frame => calls.push(frame) })
  const challenge = await handle({ method: 'POST', path: '/qq-callback', rawBody: Buffer.from(JSON.stringify({ op: 13, appid: 'fake-app', d: { plain_token: 'fixed-test-nonce', event_ts: '1800000000' } })), headers: {} })
  assert.ok(verify(null, Buffer.from('1800000000fixed-test-nonce'), keys.publicKey, Buffer.from(challenge.signature, 'hex')))
  assert.equal(calls.length, 0)
  const raw = Buffer.from(JSON.stringify({ op: 0, appid: 'fake-app', ...c2cFrame() })), timestamp = '1800000000'
  const headers = { 'x-signature-timestamp': timestamp, 'x-signature-ed25519': sign(null, Buffer.concat([Buffer.from(timestamp), raw]), keys.privateKey).toString('hex') }
  const request = { method: 'POST', path: '/qq-callback', rawBody: raw, headers }
  assert.deepEqual(await handle(request), { op: 12, d: 0 }); assert.deepEqual(await handle(request), { op: 12, d: 0 }); assert.equal(calls.length, 1)
  for (const changed of [
    { rawBody: Buffer.concat([raw, Buffer.from(' ')]) }, { method: 'GET' }, { path: '/wrong' }, { headers: {} },
    { headers: { ...headers, 'x-signature-timestamp': '1799999000' } }, { headers: { ...headers, 'x-signature-ed25519': '00'.repeat(64) } },
    { rawBody: Buffer.from('invalid json') }, { rawBody: Buffer.alloc(256 * 1024 + 1) },
    { rawBody: Buffer.from(raw.toString().replace('fake-app', 'wrong-app')) },
  ]) await assert.rejects(handle({ ...request, ...changed }))
  const fail = createWebhookVerifier({ appId: 'fake-app', secret: 'a'.repeat(32), clock: time.clock, replayStore: { has: async () => false, put: async () => {} }, accept: async () => { throw new Error('disk full') } })
  assert.deepEqual(await fail(request), { op: 12, d: 1 })
})

test('media PNG CRC/decompression, pixel cap, body quota, cancellation, expiration and redirect blocking', async () => {
  const image = png()
  assert.equal(inspectMedia(image, 'image', 'image/png').width, 1)
  assert.throws(() => inspectMedia(png(10000, 10000), 'image', 'image/png'), { code: 'MEDIA_SIZE' })
  const corrupt = Buffer.from(image); corrupt[45] ^= 1
  assert.throws(() => inspectMedia(corrupt, 'image', 'image/png'), { code: 'MEDIA_FORMAT' })
  assert.throws(() => inspectMedia(image.subarray(0, image.length - 4), 'image', 'image/png'), { code: 'MEDIA_FORMAT' })
  assert.throws(() => inspectMedia(image, 'image', 'image/jpeg'), { code: 'MEDIA_FORMAT' })
  const part = { type: 'image', url: 'https://media.qq.com/image', mime: 'image/png', size: image.length }, event = { parts: [part] }
  let release
  const fetcher = createMediaFetcher({ approvedHosts: ['media.qq.com'], limits: { ...MEDIA_LIMITS, memoryBytes: MEDIA_LIMITS.image }, requestPinned: () => new Promise(resolve => { release = () => resolve({ bytes: image, mime: 'image/png' }) }) })
  const first = fetcher.download(part, { event })
  await assert.rejects(fetcher.download(part, { event }), { code: 'MEDIA_QUOTA' })
  release(); await first
  const abort = new AbortController(); abort.abort()
  await assert.rejects(fetcher.download(part, { event, signal: abort.signal }))
  // Resolve every candidate before a connection: private second DNS answer also rejects.
  await assert.rejects(pinnedHttps(new URL('https://media.qq.com/image'), { resolve: async () => [{ address: '8.8.8.8', family: 4 }, { address: '::1', family: 6 }] }), { code: 'MEDIA_HOST' })
  for (const status of [302, 403]) {
    let pinned
    await assert.rejects(pinnedHttps(new URL('https://media.qq.com/image'), {
      resolve: async () => [{ address: '8.8.8.8', family: 4 }],
      request: (_url, options, onResponse) => {
        options.lookup('media.qq.com', { all: true }, (_error, records) => { pinned = records })
        const outgoing = new EventEmitter()
        outgoing.end = () => { const response = new EventEmitter(); response.statusCode = status; response.headers = { location: 'https://[::1]/private' }; response.destroy = () => {}; onResponse(response) }
        return outgoing
      },
    }), { code: 'MEDIA_HOST' })
    assert.equal(pinned[0].address, '8.8.8.8')
  }
})

test('token refresh failure is observable; reconnect storm backs off and stops at bounded attempts', async () => {
  const time = new FakeTime(), errors = []; let calls = 0
  const tokens = createTokenManager({ clock: time.clock, timers: time.timers, random: () => 0,
    secrets: { withCredential: async (_, fn) => fn({ appId: 'fake', clientSecret: 'fake' }) },
    fetch: async () => { calls++; return Response.json(calls === 1 ? { access_token: 'fake-token', expires_in: 120 } : { code: 100016 }) }, onError: error => errors.push(error.code) })
  await tokens.get(); await time.advance(75_000); assert.deepEqual(errors, ['AUTH_INVALID']); tokens.close()
  const journal = await createJournal({ persistence: memoryPersistence(), clock: time.clock }), status = [], opened = []
  const gateway = createGateway({ api: { request: async () => ({ url: 'wss://gateway.qq.com', shards: 1, session_start_limit: { remaining: 50, reset_after: 60_000, max_concurrency: 1 } }) },
    tokens: { get: async () => 'fake' }, journal, clock: time.clock, timers: time.timers, random: () => 0, maxReconnects: 3,
    onDispatch: async () => {}, onStatus: value => status.push(value), openWebSocket: () => {
      opened.push(time.now); const socket = new FakeSocket(); setImmediate(() => socket.close()); return socket
    } })
  const result = gateway.start().then(() => 'success', error => error.code)
  await flush(); await time.advance(1000); await time.advance(1500); await time.advance(3000)
  assert.equal(await result, 'TRANSPORT')
  assert.deepEqual(opened.slice(1).map((value, i) => value - opened[i]), [1000, 1500, 3000])
  assert.equal(status.at(-1).state, 'error')
  await gateway.stop(); await journal.close(); assert.equal(time.tasks.size, 0)
})

test('gateway session-start exhaustion and unsupported sharding never Identify', async () => {
  for (const [remaining, shards] of [[0, 1], [10, 2]]) {
    const time = new FakeTime(), journal = await createJournal({ persistence: memoryPersistence() }); let opens = 0
    const gateway = createGateway({ api: { request: async () => ({ url: 'wss://gateway.qq.com', shards, session_start_limit: { remaining, reset_after: 5000, max_concurrency: 1 } }) }, tokens: { get: async () => 'fake' }, journal,
      timers: time.timers, clock: time.clock, openWebSocket: () => { opens++; return new FakeSocket() }, onDispatch: async () => {} })
    const result = gateway.start().then(() => 'ready', error => error.code); await flush()
    assert.equal(opens, 0)
    await gateway.stop(); const code = await result
    assert.equal(code, shards === 2 ? 'SHARD_UNSUPPORTED' : 'CANCELLED')
    await journal.close()
  }
})
