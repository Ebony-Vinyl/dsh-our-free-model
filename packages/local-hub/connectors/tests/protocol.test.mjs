import test from 'node:test'
import assert from 'node:assert/strict'
import * as fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import { createTokenManager, createQqApi } from '../qq/api.mjs'
import { createJournal, privatePersistence } from '../qq/journal.mjs'
import { createGateway } from '../qq/gateway.mjs'
import { normalizeDispatch, MINIMAL_INTENTS } from '../qq/normalize.mjs'
import { c2cFrame, FakeTime, FakeSocket, memoryPersistence, flush } from './helpers.mjs'

test('token refresh is single flight, accepts string expiry, refreshes in final 60s, and retries auth once', async t => {
  const time = new FakeTime()
  let tokenCalls = 0, apiCalls = 0
  const fetch = async (url, init) => {
    if (url.endsWith('getAppAccessToken')) { tokenCalls++; return Response.json({ access_token: `fake-${tokenCalls}`, expires_in: '7200' }) }
    apiCalls++
    if (apiCalls <= 1) return Response.json({ err_code: 123 }, { status: 401 })
    assert.equal(init.headers.authorization, 'QQBot fake-2')
    return Response.json({ url: 'wss://gateway.qq.com/', shards: 1 })
  }
  const tokens = createTokenManager({ fetch, secrets: { withCredential: async (_ref, fn) => fn({ appId: 'fake-app', clientSecret: 'synthetic-secret' }) }, credentialRef: 'fake-ref', clock: time.clock, timers: time.timers, random: () => 0 })
  t.after(() => tokens.close())
  const got = await Promise.all(Array.from({ length: 20 }, () => tokens.get()))
  assert.equal(new Set(got).size, 1); assert.equal(tokenCalls, 1)
  const api = createQqApi({ fetch, tokens })
  await api.request('GET', '/gateway/bot')
  assert.equal(tokenCalls, 2); assert.equal(apiCalls, 2)
  await time.advance(7_155_000)
  assert.equal(tokenCalls, 3)
})

for (const [code, expected] of [[100016, 'AUTH_INVALID'], [100007, 'BOT_UNAVAILABLE'], [100001, 'RATE_LIMITED']]) {
  test(`HTTP 200 token business code ${code} is a failure with no secret in the error`, async () => {
    const tokens = createTokenManager({ fetch: async () => Response.json({ code, message: 'synthetic-secret must not escape' }), secrets: { withCredential: async (_, fn) => fn({ appId: 'fake', clientSecret: 'synthetic-secret' }) } })
    await assert.rejects(tokens.get(), error => error.code === expected && !error.message.includes('synthetic-secret'))
    tokens.close()
  })
}

test('durable inbox commits before cursor, deduplicates across restart/resume and never repeats a claimed job', async t => {
  const persistence = memoryPersistence(), time = new FakeTime()
  let journal = await createJournal({ persistence, clock: time.clock })
  const normalized = normalizeDispatch(c2cFrame(), { instanceId: 'qq-a', botId: 'bot', clock: time.clock })
  await journal.accept(normalized, 2)
  assert.equal(persistence.snapshot().session.seq, 2)
  assert.ok(await journal.claim(normalized.key))
  await journal.close()
  journal = await createJournal({ persistence, clock: time.clock })
  t.after(() => journal.close())
  assert.equal(journal.read().inbox[normalized.key].state, 'interrupted')
  assert.equal((await journal.accept(normalized, 3)).duplicate, true)
  assert.equal(await journal.claim(normalized.key), null)
  const failStore = await createJournal({ persistence: { read: async () => null, write: async next => { if (next.session.seq !== null) throw new Error('disk') } } })
  await assert.rejects(failStore.accept(normalized, 9), { code: 'STORAGE' })
  assert.equal(failStore.read().session.seq, null)
  await failStore.close()
})

test('encrypted state restart uses an injected key and never stores message content in plaintext', async t => {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'b6-state-'))
  // This is a synthetic sandbox. Production uses the existing DACL helper.
  const protect = async dir => { await fs.mkdir(dir, { recursive: true, mode: 0o700 }); return dir }
  const options = { dataDir: directory, instanceId: 'fake-bot', protect, secrets: { withStateKey: async (_, fn) => fn(Buffer.alloc(32, 7)) } }
  const persistence = await privatePersistence(options)
  const journal = await createJournal({ persistence })
  await journal.transact(next => { next.policy = { sentinel: 'private-message-content' }; return null })
  await journal.close()
  const entries = await fs.readdir(path.join(directory, 'connector-state'))
  const raw = await fs.readFile(path.join(directory, 'connector-state', entries[0], 'qq-state.json'), 'utf8')
  assert.ok(!raw.includes('private-message-content'))
  const reopened = await createJournal({ persistence: await privatePersistence(options) })
  assert.equal(reopened.read().policy.sentinel, 'private-message-content')
  await reopened.close()
  const locked = await privatePersistence({ ...options, secrets: { withStateKey: async () => { throw new Error('locked') } } })
  await assert.rejects(locked.read(), { code: 'STORAGE_LOCKED' }); await locked.close()
  t.after(async () => {
    const resolved = path.resolve(directory), tempRoot = path.resolve(os.tmpdir())
    assert.ok(resolved.startsWith(tempRoot + path.sep))
    await fs.rm(resolved, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
})

test('gateway Hello interval, minimal Identify, heartbeats, durable sequence, Resume and invalid session', async t => {
  const time = new FakeTime(), journal = await createJournal({ persistence: memoryPersistence(), clock: time.clock }), sockets = [], status = []
  let calls = 0
  const gateway = createGateway({ api: { request: async () => ({ url: 'wss://gateway.qq.com/', shards: 1, session_start_limit: { remaining: 20, reset_after: 60_000, max_concurrency: 1 } }) },
    tokens: { get: async () => 'fake-token' }, journal, clock: time.clock, timers: time.timers, random: () => 0,
    onStatus: value => status.push(value), onDispatch: async frame => { const accepted = await journal.accept(normalizeDispatch(frame, { instanceId: 'qq-a', botId: 'bot', clock: time.clock }), frame.s); if (!accepted.duplicate) calls++ },
    openWebSocket: () => { const socket = new FakeSocket((frame, self) => {
      if (frame.op === 2) queueMicrotask(() => self.inject({ op: 0, t: 'READY', s: 1, d: { session_id: 'fake-session', user: { id: 'bot' } } }))
      if (frame.op === 6) queueMicrotask(() => self.inject({ op: 0, t: 'RESUMED', s: 4, d: {} }))
    }); sockets.push(socket); setImmediate(() => socket.inject({ op: 10, d: { heartbeat_interval: 100 } })); return socket },
  })
  t.after(async () => { await gateway.stop(); await journal.close() })
  await gateway.start()
  assert.equal(sockets[0].sent[0].d.intents, MINIMAL_INTENTS)
  assert.equal(sockets[0].sent[0].d.token, 'QQBot fake-token')
  assert.deepEqual(sockets[0].sent[0].d.shard, [0, 1])
  sockets[0].inject(c2cFrame()); sockets[0].inject(c2cFrame()); await flush()
  assert.equal(calls, 1)
  await time.advance(100)
  assert.deepEqual(sockets[0].sent.at(-1), { op: 1, d: 2 })
  await time.advance(100) // Missing ACK disconnects, then bounded backoff.
  assert.equal(sockets[0].closes, 1); assert.equal(sockets.length, 1)
  await time.advance(1000)
  assert.equal(sockets[1].sent[0].op, 6)
  assert.equal(sockets[1].sent[0].d.seq, 2)
  sockets[1].inject({ op: 9, d: false }); await flush(); await time.advance(1500)
  assert.equal(sockets[2].sent[0].op, 2)
  sockets[2].inject({ op: 7, d: null }); await flush()
  const before = sockets.length; await time.advance(1000); assert.equal(sockets.length, before)
  assert.ok(status.some(row => row.state === 'degraded'))
  await gateway.stop(); await gateway.stop()
  assert.equal(time.tasks.size, 0)
})
