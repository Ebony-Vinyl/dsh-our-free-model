import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { ConnectorError } from '../contracts.mjs'
import { createJournal } from '../qq/journal.mjs'
import { normalizeDispatch } from '../qq/normalize.mjs'
import { createSender, escapeMarkdown } from '../qq/outbound.mjs'
import { createMediaUploader, createMediaFetcher, inspectMedia, publicAddress, pinnedHttps, MEDIA_LIMITS } from '../qq/media.mjs'
import { c2cFrame, FakeTime, memoryPersistence } from './helpers.mjs'

const limiter = { acquire: async () => {} }
async function setup(scene = 'c2c') {
  const time = new FakeTime(), journal = await createJournal({ persistence: memoryPersistence(), clock: time.clock })
  const normalized = normalizeDispatch(c2cFrame(), { instanceId: 'qq-a', botId: 'bot', clock: time.clock })
  normalized.event.scene = scene
  normalized.event.replyDeadline = time.now + (scene.startsWith('guild') ? 300_000 : 3_600_000)
  await journal.accept(normalized, 2)
  return { time, journal, event: normalized.event }
}
export function wav(duration = 0.1) {
  const size = Math.floor(duration * 16000) * 2, bytes = Buffer.alloc(44 + size)
  bytes.write('RIFF'); bytes.writeUInt32LE(size + 36, 4); bytes.write('WAVEfmt ', 8); bytes.writeUInt32LE(16, 16)
  bytes.writeUInt16LE(1, 20); bytes.writeUInt16LE(1, 22); bytes.writeUInt32LE(16000, 24); bytes.writeUInt32LE(32000, 28)
  bytes.writeUInt16LE(2, 32); bytes.writeUInt16LE(16, 34); bytes.write('data', 36); bytes.writeUInt32LE(size, 40)
  return bytes
}

test('C2C fifth reply and group sixth reply fail; elevated grant is explicit; guild expiry is five minutes', async t => {
  for (const [scene, cap, elevated] of [['c2c', 4, false], ['group', 5, false], ['group', 50, true]]) {
    const { journal, event, time } = await setup(scene); t.after(() => journal.close())
    let sends = 0
    const sender = createSender({ api: { request: async () => ({ id: `reply-${++sends}` }) }, journal, limiter, clock: time.clock })
    for (let i = 0; i < cap; i++) await sender.send(event, { type: 'text', text: 'ok', deliveryKey: `reply-${i}` }, { elevatedGroup: elevated })
    await assert.rejects(sender.send(event, { type: 'text', text: 'overflow', deliveryKey: 'overflow' }, { elevatedGroup: elevated }), { code: 'BUDGET' })
    assert.equal(sends, cap)
  }
  for (const scene of ['c2c', 'group', 'guild-channel', 'guild-dm']) {
    const { journal, event, time } = await setup(scene); t.after(() => journal.close())
    time.now = event.replyDeadline
    const sender = createSender({ api: { request: async () => assert.fail('expired must not send') }, journal, limiter, clock: time.clock })
    await assert.rejects(sender.send(event, { type: 'text', text: 'expired', deliveryKey: 'expired' }), error => error.code === 'DEADLINE' && error.message.includes('发送一条新消息'))
  }
})

test('ambiguous timeout and duplicate msg_seq keep the same durable sequence, concurrent delivery keys coalesce', async t => {
  const { journal, event, time } = await setup(); t.after(() => journal.close())
  const observed = []; let fail = true
  const sender = createSender({ api: { request: async (_method, _path, body) => { observed.push(body); if (fail) { fail = false; throw new ConnectorError('TRANSPORT') } throw new ConnectorError('REJECTED', { platformCode: 40034003 }) } }, journal, limiter, clock: time.clock })
  const message = { type: 'text', text: 'one logical reply', deliveryKey: 'answer' }
  await assert.rejects(sender.send(event, message), { code: 'DELIVERY_UNKNOWN' })
  await assert.rejects(sender.send(event, message), { code: 'DELIVERY_UNKNOWN' })
  assert.equal(observed.length, 1)
  await assert.rejects(sender.send(event, message, { retryUnknown: true }), { code: 'REJECTED' })
  assert.deepEqual(observed.map(body => body.msg_seq), [1, 1])
  assert.ok(observed.every(body => body.msg_id === event.messageId && !Object.hasOwn(body, 'is_wakeup')))
  let count = 0
  const next = createSender({ api: { request: async () => { count++; return { id: 'accepted' } } }, journal, limiter, clock: time.clock })
  await Promise.all([1, 2].map(() => next.send(event, { type: 'markdown', text: '<@everyone> [run](file:///c:/private)', deliveryKey: 'coalesced' })))
  assert.equal(count, 1)
  assert.ok(!escapeMarkdown('<@everyone>').includes('<@everyone>'))
})

test('private group reply uses the same original group budget and rejects another author', async t => {
  const { journal, event, time } = await setup('group'); t.after(() => journal.close())
  const requests = []
  const sender = createSender({ api: { request: async (_, route, body) => { requests.push({ route, body }); return { id: 'ok' } } }, journal, limiter, clock: time.clock })
  await assert.rejects(sender.send(event, { type: 'text', text: 'no', deliveryKey: 'other' }, { privateTarget: 'other-openid' }), { code: 'PERMISSION' })
  await assert.rejects(sender.send(event, { type: 'text', text: 'unlinked', deliveryKey: 'unlinked' }, { privateTarget: event.actorId }), { code: 'PERMISSION' })
  await sender.send(event, { type: 'text', text: 'private', deliveryKey: 'private' }, { privateTarget: 'explicit-c2c-openid', privateAuthorGrant: { sourceActorId: event.actorId, c2cOpenid: 'explicit-c2c-openid', friendConfirmed: true } })
  for (let i = 0; i < 4; i++) await sender.send(event, { type: 'text', text: 'group', deliveryKey: `group-${i}` })
  await assert.rejects(sender.send(event, { type: 'text', text: 'sixth', deliveryKey: 'sixth' }), { code: 'BUDGET' })
  assert.ok(requests[0].route.startsWith('/v2/users/'))
  assert.deepEqual(requests.map(row => row.body.msg_seq), [1, 2, 3, 4, 5])
})

test('message scene msg_idx remains distinct for inference dedup but shares msg_seq and original message budget', async t => {
  const { journal, event, time } = await setup(); t.after(() => journal.close())
  const otherFrame = c2cFrame(); otherFrame.d.message_scene.ext.msg_idx = '1'
  const other = normalizeDispatch(otherFrame, { instanceId: 'qq-a', botId: 'bot', clock: time.clock })
  assert.notEqual(other.key, event.rawRef); await journal.accept(other, 3)
  const seqs = [], sender = createSender({ api: { request: async (_, _route, body) => { seqs.push(body.msg_seq); return { id: `reply-${body.msg_seq}` } } }, journal, limiter, clock: time.clock })
  await sender.send(event, { type: 'text', text: 'first idx', deliveryKey: 'a' })
  await sender.send(other.event, { type: 'text', text: 'second idx', deliveryKey: 'b' })
  assert.deepEqual(seqs, [1, 2])
})

test('audit pending, rejection and permission cannot become delivered receipts or retry loops', async t => {
  const { journal, event, time } = await setup(); t.after(() => journal.close())
  let count = 0
  const api = { request: async () => { count++; if (count === 1) return { message_audit: { audit_id: 'opaque-audit' } }; throw new ConnectorError('PERMISSION') } }
  const sender = createSender({ api, journal, limiter, clock: time.clock })
  const pending = await sender.send(event, { type: 'text', text: 'pending', deliveryKey: 'pending' })
  assert.equal(pending.state, 'audit-pending'); assert.equal(pending.messageId, undefined)
  await assert.rejects(sender.send(event, { type: 'text', text: 'permission', deliveryKey: 'permission' }), { code: 'PERMISSION' })
  assert.equal(count, 2)
})

test('C2C stream reuses id and msg_seq, increments index and finalizes; 40007 is never success', async t => {
  const { journal, event, time } = await setup(); t.after(() => journal.close())
  const requests = []
  const sender = createSender({ api: { request: async (_, route, body) => { requests.push({ route, body }); return { id: 'stream-id' } } }, journal, limiter, clock: time.clock })
  const result = await sender.stream(event, ['hello', ' world'], { deliveryKey: 'stream', mode: 'append' })
  assert.equal(result.state, 'accepted')
  assert.deepEqual(requests.map(row => [row.body.index, row.body.msg_seq, row.body.input_state]), [[0, 1, 1], [1, 1, 1], [2, 1, 10]])
  assert.equal(requests[1].body.stream_msg_id, 'stream-id')
  const bad = createSender({ api: { request: async () => { throw new ConnectorError('STREAM_PREFIX', { platformCode: 40007 }) } }, journal, limiter, clock: time.clock })
  await assert.rejects(bad.stream(event, ['bad'], { deliveryKey: 'bad', mode: 'replace' }), { code: 'STREAM_PREFIX' })
})

test('tiny WAV upload is base64 with srv_send_msg false; TTL and destination scope control caching', async t => {
  const { journal, event, time } = await setup(); t.after(() => journal.close())
  let count = 0
  const uploader = createMediaUploader({ api: { request: async (_, route, body) => {
    count++; assert.ok(route.endsWith('/files')); assert.equal(body.srv_send_msg, false)
    assert.deepEqual(Buffer.from(body.file_data, 'base64'), wav())
    return { file_info: `opaque-${count}`, ttl: 5 }
  } }, journal, limiter, botId: () => 'bot', clock: time.clock })
  const message = { type: 'voice', bytes: wav(), mime: 'audio/wav' }
  await uploader.upload(event, message); await uploader.upload(event, message); assert.equal(count, 1)
  await uploader.upload({ ...event, scene: 'group' }, message); assert.equal(count, 2)
  time.now += 5000; await uploader.upload(event, message); assert.equal(count, 3)
  assert.throws(() => uploader.validate({ ...message, bytes: Buffer.alloc(4 * 1024 * 1024 + 1) }), { code: 'MEDIA_SIZE' })
  assert.throws(() => uploader.validate({ ...message, name: '..\\secret.wav' }), { code: 'MEDIA_FORMAT' })
})

test('chunked upload hashes first 10002432 bytes, honors returned block size and concurrency, completes every part', async t => {
  const { journal, event, time } = await setup(); t.after(() => journal.close())
  const bytes = Buffer.alloc(11 * 1024 * 1024, 23), puts = [], finish = [], size = 2 * 1024 * 1024
  bytes.write('ftyp', 4)
  const hash = (algorithm, data) => createHash(algorithm).update(data).digest('hex')
  let active = 0, peak = 0
  const uploader = createMediaUploader({ api: { request: async (_, route, body) => {
    if (route.endsWith('upload_prepare')) {
      assert.equal(body.md5, hash('md5', bytes)); assert.equal(body.sha1, hash('sha1', bytes)); assert.equal(body.md5_10m, hash('md5', bytes.subarray(0, 10_002_432)))
      return { upload_id: 'upload', block_size: size, concurrency: 8, parts: Array.from({ length: 6 }, (_, i) => ({ index: i + 1, presigned_url: `https://upload.qq.com/${i + 1}` })) }
    }
    if (route.endsWith('upload_part_finish')) { finish.push(body); return {} }
    assert.equal(body.upload_id, 'upload'); assert.equal(body.srv_send_msg, false); return { file_info: 'merged', ttl: 60 }
  } }, journal, limiter, botId: () => 'bot', clock: time.clock, approvedUploadHosts: ['upload.qq.com'],
  requestPinned: async (url, options) => { active++; peak = Math.max(peak, active); await new Promise(resolve => setImmediate(resolve)); puts.push({ url, options }); active--; return { bytes: Buffer.alloc(0) } } })
  await uploader.upload(event, { type: 'video', mime: 'video/mp4', bytes })
  assert.equal(puts.length, 6); assert.equal(finish.length, 6); assert.equal(peak, 2)
  assert.equal(finish.at(-1).block_size, bytes.length - 5 * size)
})

test('restricted media blocks private IPv4/IPv6, rebind DNS, arbitrary event URL and oversized/truncated audio', async () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '::1', '::ffff:127.0.0.1', 'fe80::1', 'fd00::1']) assert.equal(publicAddress(ip), false)
  assert.equal(publicAddress('8.8.8.8'), true)
  await assert.rejects(pinnedHttps(new URL('https://media.qq.com/a'), { resolve: async () => [{ address: '127.0.0.1', family: 4 }] }), { code: 'MEDIA_HOST' })
  let downloads = 0
  const fetcher = createMediaFetcher({ approvedHosts: ['media.qq.com'], requestPinned: async () => { downloads++; return { bytes: wav(), mime: 'audio/wav' } } })
  const part = { type: 'voice', url: 'https://media.qq.com/signed?private=opaque', mime: 'audio/wav', size: 3244 }, event = { parts: [part] }
  const got = await fetcher.download(part, { event }); assert.equal(got.mime, 'audio/wav')
  await assert.rejects(fetcher.download({ ...part, url: 'https://media.qq.com/other' }, { event }), { code: 'MEDIA_HOST' })
  await assert.rejects(fetcher.download({ ...part, size: MEDIA_LIMITS.voice + 1 }, { event }), { code: 'MEDIA_SIZE' })
  assert.equal(downloads, 1)
  assert.throws(() => inspectMedia(wav().subarray(0, 50), 'voice', 'audio/wav'), { code: 'MEDIA_FORMAT' })
  assert.throws(() => inspectMedia(wav(121), 'voice', 'audio/wav'), { code: 'MEDIA_SIZE' })
  assert.throws(() => inspectMedia(wav(), 'voice', 'audio/mpeg'), { code: 'MEDIA_FORMAT' })
})
