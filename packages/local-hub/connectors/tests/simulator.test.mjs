import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createQqSimulator } from '../qq/simulator/server.mjs'
import { createQqChannel } from '../qq/channel.mjs'
import { createTokenManager, createQqApi } from '../qq/api.mjs'
import { createJournal } from '../qq/journal.mjs'
import { createSender } from '../qq/outbound.mjs'
import { createMediaUploader } from '../qq/media.mjs'
import { normalizeDispatch } from '../qq/normalize.mjs'
import { memoryPersistence } from './helpers.mjs'

const waitFor = async (condition, timeout = 4000) => {
  const end = Date.now() + timeout
  while (!condition()) { if (Date.now() >= end) throw new Error('condition timed out'); await new Promise(resolve => setTimeout(resolve, 10)) }
}
const data = (id, content = 'hello', actor = 'openid-A') => ({ id, content, timestamp: new Date().toISOString(), author: { user_openid: actor }, message_scene: { ext: { msg_idx: '0' } } })

test('native WebSocket + real loopback HTTP: duplicate event, heartbeat, auth refresh, reconnect Resume and clean stop', { timeout: 12_000 }, async t => {
  const simulator = await createQqSimulator({ heartbeatInterval: 150 })
  const persistence = memoryPersistence(), calls = [], logs = []
  const channel = createQqChannel({ clock: Date.now, events: { publish() {} }, logger: { info: (...args) => logs.push(args) } }, {
    id: 'qq-official', apiOrigin: simulator.origin, fetch,
    secrets: { withCredential: async (_, fn) => fn(simulator.fakeCredentials) }, persistence,
    validateGatewayUrl: value => { const url = new URL(value); assert.equal(url.origin, simulator.origin.replace('http:', 'ws:')); return url.href },
    modelPort: { async *chat(request) { calls.push(request); yield { type: 'text', text: 'Local answer <@everyone>' } } }, random: () => 0,
  })
  t.after(async () => { await channel.close(); await simulator.close() })
  await channel.start({ credentialRef: 'fake-ref', approvedModelIds: ['ofm_local/tiny'], defaultModelId: 'ofm_local/tiny', allowOpenids: ['openid-A'] })
  simulator.inject('C2C_MESSAGE_CREATE', data('first'), { duplicate: true })
  await waitFor(() => simulator.records.sends.length === 1)
  assert.equal(calls.length, 1); assert.deepEqual(calls[0].tools, [])
  assert.equal(simulator.records.sends[0].body.content, 'Local answer &lt;@\u200beveryone&gt;')
  simulator.serverHeartbeat()
  await waitFor(() => simulator.records.ws.some(row => row.op === 1))
  simulator.tokenExpired()
  simulator.inject('C2C_MESSAGE_CREATE', data('second'))
  await waitFor(() => simulator.records.sends.length === 2)
  assert.ok(simulator.tokenCalls() >= 2)
  simulator.reconnect()
  await waitFor(() => simulator.records.ws.some(row => row.op === 6))
  await new Promise(resolve => setTimeout(resolve, 100))
  assert.equal(calls.length, 2)
  await channel.stop(); await channel.stop()
  const count = simulator.records.ws.length
  await new Promise(resolve => setTimeout(resolve, 200))
  assert.equal(simulator.records.ws.length, count)
  const serialized = JSON.stringify([channel.status(), logs])
  assert.ok(!serialized.includes(simulator.fakeCredentials.clientSecret)); assert.ok(!serialized.includes('sim-access-'))
})

test('full channel denies unpaired media before model/download; owner approval enables only that exact chat; opt-out cancels generation', { timeout: 10_000 }, async t => {
  const simulator = await createQqSimulator({ heartbeatInterval: 100 }), persistence = memoryPersistence()
  let mediaCalls = 0, modelCalls = 0, aborted = false, block = false
  const channel = createQqChannel({ clock: Date.now, events: { publish() {} } }, {
    persistence, fetch, apiOrigin: simulator.origin, secrets: { withCredential: async (_, fn) => fn(simulator.fakeCredentials) },
    validateGatewayUrl: value => value,
    requestPinned: async () => { mediaCalls++; assert.fail('unpaired download') },
    modelPort: { async *chat(request) { modelCalls++; if (block) await new Promise(resolve => request.signal.addEventListener('abort', () => { aborted = true; resolve() }, { once: true })); request.signal.throwIfAborted(); yield 'answer' } },
  })
  t.after(async () => { await channel.close(); await simulator.close() })
  await channel.start({ credentialRef: 'fake', defaultModelId: 'ofm_local/tiny', approvedModelIds: ['ofm_local/tiny'], mediaHosts: ['media.qq.com'] })
  simulator.inject('C2C_MESSAGE_CREATE', { ...data('unpaired'), attachments: [{ url: 'https://media.qq.com/a', content_type: 'image/png', size: 100 }] })
  await waitFor(() => channel.observed().some(row => row.state === 'failed'))
  assert.equal(modelCalls, 0); assert.equal(mediaCalls, 0)
  const observed = channel.observed()[0], issued = await channel.pairingIssue(observed.inboundRef)
  simulator.inject('C2C_MESSAGE_CREATE', data('pair', `/pair ${issued.code}`))
  await waitFor(() => channel.status().pairingRequests.length === 1)
  assert.equal(modelCalls, 0); assert.equal(simulator.records.sends.length, 0)
  await channel.pairingApprove(channel.status().pairingRequests[0].approvalId)
  simulator.inject('C2C_MESSAGE_CREATE', data('authorized'))
  await waitFor(() => simulator.records.sends.length === 1)
  assert.equal(modelCalls, 1)
  block = true
  simulator.inject('C2C_MESSAGE_CREATE', data('cancelled'))
  await waitFor(() => modelCalls === 2)
  simulator.inject('C2C_MSG_REJECT', { openid: 'openid-A' })
  await waitFor(() => aborted)
  simulator.inject('C2C_MESSAGE_CREATE', data('after-reject'))
  await new Promise(resolve => setTimeout(resolve, 80))
  assert.equal(modelCalls, 2); assert.equal(simulator.records.sends.length, 1)
  await channel.logout()
  assert.deepEqual(persistence.snapshot().policy, {})
})

test('fake REST independently enforces markdown, duplicate msg_seq, rate/deadline failures, media direct/chunk merge and stream final', async t => {
  const simulator = await createQqSimulator({ heartbeatInterval: 1000 }), persistence = memoryPersistence()
  const journal = await createJournal({ persistence })
  const tokens = createTokenManager({ fetch, origin: simulator.origin, secrets: { withCredential: async (_, fn) => fn(simulator.fakeCredentials) } })
  const api = createQqApi({ fetch, tokens, origin: simulator.origin })
  t.after(async () => { tokens.close(); await journal.close(); await simulator.close() })
  const frame = simulator.inject('C2C_MESSAGE_CREATE', data('source'))
  const row = normalizeDispatch(frame, { instanceId: 'qq-test', botId: 'sim-bot-id' }); await journal.accept(row, frame.s)
  const limiter = { acquire: async () => {} }
  const uploader = createMediaUploader({ api, journal, limiter, botId: () => 'sim-bot-id', approvedUploadHosts: [new URL(simulator.origin).hostname],
    // Deliberate loopback test transport; production never allows http upload URLs.
    requestPinned: async () => assert.fail('must use chunk-specific test below') })
  const sender = createSender({ api, journal, limiter, media: uploader })
  const result = await sender.send(row.event, { type: 'markdown', text: 'Hello <@all> [file](file:///secret)', deliveryKey: 'markdown' })
  assert.equal(result.state, 'accepted'); assert.equal(simulator.records.sends[0].body.msg_type, 2)
  await assert.rejects(api.request('POST', `/v2/users/openid-A/messages`, { content: 'duplicate', msg_type: 0, msg_id: 'source', msg_seq: 1 }), { code: 'REJECTED' })
  simulator.failNext('/v2/users/openid-A/messages', { status: 429, retryAfter: 0.01 })
  await sender.send(row.event, { type: 'text', text: 'after throttle', deliveryKey: 'throttle' })
  assert.equal(simulator.records.sends.length, 2)
  simulator.failNext('/v2/users/openid-A/messages', { afterAccept: true })
  await assert.rejects(sender.send(row.event, { type: 'text', text: 'lost response', deliveryKey: 'ambiguous' }), { code: 'DELIVERY_UNKNOWN' })
  await assert.rejects(sender.send(row.event, { type: 'text', text: 'lost response', deliveryKey: 'ambiguous' }, { retryUnknown: true }), { code: 'REJECTED' })
  assert.equal(simulator.records.sends.length, 3)
  const streamFrame = simulator.inject('C2C_MESSAGE_CREATE', data('stream'))
  const streamRow = normalizeDispatch(streamFrame, { instanceId: 'qq-test', botId: 'sim-bot-id' }); await journal.accept(streamRow, streamFrame.s)
  await sender.stream(streamRow.event, ['a', 'b'], { deliveryKey: 'stream' })
  assert.equal([...simulator.streams.values()][0].final, true)
  // Direct upload protocol independent of adapter helper.
  const bytes = Buffer.from('tiny opaque file')
  const upload = await api.request('POST', '/v2/users/openid-A/files', { file_type: 4, file_data: bytes.toString('base64'), srv_send_msg: false })
  assert.ok(upload.file_info)
  const large = Buffer.alloc(6 * 1024 * 1024, 42), hash = (algorithm, value) => createHash(algorithm).update(value).digest('hex')
  const prepared = await api.request('POST', '/v2/users/openid-A/upload_prepare', { file_type: 4, file_name: 'synthetic.bin', file_size: large.length,
    md5: hash('md5', large), sha1: hash('sha1', large), md5_10m: hash('md5', large.subarray(0, 10_002_432)) })
  for (const part of prepared.parts) {
    const chunk = large.subarray((part.index - 1) * prepared.block_size, part.index * prepared.block_size)
    const response = await fetch(part.presigned_url, { method: 'PUT', body: chunk }); assert.equal(response.status, 200)
    await api.request('POST', '/v2/users/openid-A/upload_part_finish', { upload_id: prepared.upload_id, part_index: part.index, block_size: chunk.length, md5: hash('md5', chunk) })
  }
  const merged = await api.request('POST', '/v2/users/openid-A/files', { upload_id: prepared.upload_id, srv_send_msg: false })
  assert.ok(merged.file_info); assert.equal(simulator.records.fileUploads.at(-1).chunked, true)
  const old = simulator.inject('C2C_MESSAGE_CREATE', { ...data('old'), timestamp: new Date(Date.now() - 3_600_000).toISOString() })
  await assert.rejects(api.request('POST', '/v2/users/openid-A/messages', { content: 'expired', msg_id: old.d.id, msg_seq: 1 }), { code: 'DEADLINE' })
})

test('rotation aborts in-flight model; persisted Resume keeps bot identity and dedup; TTS failure preserves real text and degraded status', { timeout: 12_000 }, async t => {
  const simulator = await createQqSimulator({ heartbeatInterval: 150 }), persistence = memoryPersistence()
  let calls = 0, blocked = true, aborted = 0, removed = 0
  const requests = []
  const options = {
    fetch, apiOrigin: simulator.origin, persistence, validateGatewayUrl: value => value,
    secrets: { withCredential: async (_, fn) => fn(simulator.fakeCredentials), remove: async () => { removed++ } },
    modelPort: { async *chat(request) {
      calls++; requests.push(request)
      if (blocked) await new Promise(resolve => request.signal.addEventListener('abort', () => { aborted++; resolve() }, { once: true }))
      request.signal.throwIfAborted(); yield { type: 'text', text: 'Text still works.' }
    } },
    ttsPort: { synthesize: async () => { throw new Error('synthetic TTS failed') } },
  }
  let channel = createQqChannel({ clock: Date.now }, options)
  t.after(async () => { await channel.close(); await simulator.close() })
  const config = { credentialRef: 'fake', defaultModelId: 'ofm_local/tiny', approvedModelIds: ['ofm_local/tiny'], voiceProfileIds: ['local-voice'], allowOpenids: ['openid-A'] }
  await channel.start(config)
  simulator.inject('C2C_MESSAGE_CREATE', data('interrupted'))
  await waitFor(() => calls === 1)
  blocked = false
  await channel.start(config)
  assert.equal(aborted, 1)
  await waitFor(() => simulator.records.ws.some(frame => frame.op === 6))
  assert.equal(calls, 1)
  // Full process restart + Resume uses persisted bot identity and cannot loop on own authored messages.
  await channel.close(); channel = createQqChannel({ clock: Date.now }, options); await channel.start(config)
  simulator.inject('C2C_MESSAGE_CREATE', data('voice-command', '/voice local-voice'))
  await waitFor(() => simulator.records.sends.length === 1)
  simulator.inject('C2C_MESSAGE_CREATE', data('voice-answer'))
  await waitFor(() => simulator.records.sends.length === 2 && channel.status().state === 'degraded')
  assert.equal(calls, 2); assert.ok(simulator.records.sends.at(-1).body.content.includes('Text still works'))
  assert.ok(channel.status().errorCode)
  simulator.inject('C2C_MESSAGE_CREATE', data('reset-without-port', '/reset'))
  await waitFor(() => simulator.records.sends.length === 3)
  assert.ok(simulator.records.sends.at(-1).body.content.includes('local model is unavailable'))
  await channel.logout(); assert.equal(removed, 1)
})

test('per-chat FIFO, cross-scene identity isolation and stop/reset cancel only the authorized session', { timeout: 10_000 }, async t => {
  const simulator = await createQqSimulator({ heartbeatInterval: 150 }), persistence = memoryPersistence(), requests = []
  const releases = new Map(), resets = []
  const channel = createQqChannel({ clock: Date.now }, {
    fetch, apiOrigin: simulator.origin, persistence, validateGatewayUrl: value => value,
    secrets: { withCredential: async (_, fn) => fn(simulator.fakeCredentials) },
    modelPort: {
      async *chat(request) { requests.push(request); if (request.messages[0].parts[0].text === 'block') await new Promise(resolve => { releases.set(request.sessionId, resolve); request.signal.addEventListener('abort', resolve, { once: true }) }); request.signal.throwIfAborted(); yield 'done' },
      reset: async id => resets.push(id),
    },
  })
  t.after(async () => { for (const release of releases.values()) release(); await channel.close(); await simulator.close() })
  await channel.start({ credentialRef: 'fake', defaultModelId: 'ofm_local/tiny', approvedModelIds: ['ofm_local/tiny'], allowOpenids: ['openid-A', 'openid-B'], allowGroupOpenids: ['group-A'] })
  simulator.inject('C2C_MESSAGE_CREATE', data('A-block', 'block'))
  simulator.inject('C2C_MESSAGE_CREATE', data('B-block', 'block', 'openid-B'))
  await waitFor(() => requests.length === 2)
  simulator.inject('C2C_MESSAGE_CREATE', data('A-reset', '/reset'))
  await waitFor(() => resets.length === 1)
  assert.equal(resets[0], requests[0].sessionId)
  releases.get(requests[1].sessionId)()
  await waitFor(() => simulator.records.sends.length === 2)
  simulator.inject('GROUP_AT_MESSAGE_CREATE', { id: 'group-same-actor', content: '<@sim-bot-id>hi', timestamp: new Date().toISOString(), group_openid: 'group-A', author: { member_openid: 'openid-A' } })
  await waitFor(() => requests.length === 3)
  assert.notEqual(requests[0].sessionId, requests[2].sessionId)
})

test('B0 queued job cancellation settles Stop even when the reply runner never started', { timeout: 5000 }, async t => {
  const simulator = await createQqSimulator(), queued = new Map()
  let calls = 0, id = 0, cancels = 0
  const jobs = {
    run(_spec, handler) { const key = String(++id); let settle; const promise = new Promise(resolve => { settle = resolve }); queued.set(key, { handler, promise, settle }); return { id: key, state: 'queued' } },
    wait(key) { return queued.get(key).promise },
    cancel(key) { cancels++; queued.get(key).settle({ id: key, state: 'cancelled' }) },
  }
  const channel = createQqChannel({ clock: Date.now, jobs }, {
    fetch, apiOrigin: simulator.origin, persistence: memoryPersistence(), validateGatewayUrl: value => value,
    secrets: { withCredential: async (_, fn) => fn(simulator.fakeCredentials) }, modelPort: { async *chat() { calls++; yield 'should never run' } },
  })
  t.after(async () => { await channel.close(); await simulator.close() })
  await channel.start({ credentialRef: 'fake', defaultModelId: 'ofm_local/tiny', approvedModelIds: ['ofm_local/tiny'], allowOpenids: ['openid-A'] })
  simulator.inject('C2C_MESSAGE_CREATE', data('queued-job'))
  await waitFor(() => queued.size === 1)
  await channel.stop()
  assert.equal(calls, 0); assert.equal(cancels, 1); assert.equal(channel.status().activeMessages, 0)
})
