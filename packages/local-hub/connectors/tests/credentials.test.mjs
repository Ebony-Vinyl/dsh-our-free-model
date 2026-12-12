import test from 'node:test'
import assert from 'node:assert/strict'
import { createConnectorsModule } from '../index.mjs'
import { createQqCredentials, QQ_CREDENTIAL_BODY_LIMIT, QQ_CREDENTIAL_KEY } from '../qq/credentials.mjs'
import { LocalHubError, publicJson } from '../../contracts.mjs'
import { createRegistry } from '../../registry.mjs'
import { FakeSocket, FakeTime, flush, memoryPersistence } from './helpers.mjs'

const appId = '123456789', clientSecret = 'CREDENTIAL_FIXTURE_ONLY_!@#$%^&*'
const config = { defaultModelId: 'ofm_local/tiny', approvedModelIds: ['ofm_local/tiny'] }
function fakeSecrets() {
  const values = new Map(), writes = [], deletes = []
  return { values, writes, deletes, port: {
    async get(key) { return values.get(key) ?? null },
    async set(key, value) { writes.push(key); values.set(key, value) },
    async delete(key) { deletes.push(key); values.delete(key) },
  } }
}
function fakeJobs() {
  const rows = new Map(), tasks = new Map(), controllers = new Map()
  return {
    run(meta, fn) {
      const id = `job-${rows.size + 1}`, controller = new AbortController()
      const row = { id, kind: meta.kind, state: 'queued', phase: meta.phase }
      rows.set(id, row); controllers.set(id, controller)
      const task = Promise.resolve().then(async () => {
        row.state = 'running'
        try { row.result = publicJson(await fn({ id, signal: controller.signal })); row.state = 'succeeded'; return row.result }
        catch (error) { row.state = 'failed'; row.errorCode = error.code; throw error }
      })
      tasks.set(id, task); task.catch(() => {})
      return publicJson(row)
    },
    wait(id) { return tasks.get(id) },
    cancel(id) { controllers.get(id)?.abort() },
    snapshot: () => [...rows.values()].map(row => publicJson(row)),
  }
}
async function setup(t, { store = fakeSecrets(), options = {}, ctxOverrides = {}, ready = true } = {}) {
  const time = new FakeTime(), logs = [], events = [], sockets = [], jobs = fakeJobs(), requests = []
  const ctx = { secrets: store?.port, clock: time.clock, jobs, events: { publish: (...args) => events.push(args) },
    logger: { info: (...args) => logs.push(args), warn: (...args) => logs.push(args), error: (...args) => logs.push(args) },
    signal: new AbortController().signal, ...ctxOverrides }
  const ports = { persistence: memoryPersistence(), timers: time.timers, random: () => 0,
    modelPort: { async *chat() { yield 'synthetic local answer' } },
    async fetch(address, init) {
      const path = new URL(address).pathname; requests.push(path)
      if (path === '/app/getAppAccessToken') {
        const submitted = JSON.parse(init.body), stored = JSON.parse(await store.port.get(QQ_CREDENTIAL_KEY))
        assert.deepEqual(submitted, { appId: stored.appId, clientSecret: stored.clientSecret })
        return Response.json({ access_token: 'credential-test-access-token', expires_in: 7200 })
      }
      assert.equal(path, '/gateway/bot')
      return Response.json({ url: 'wss://gateway.qq.com/test', shards: 1, session_start_limit: { remaining: 5, reset_after: 60_000, max_concurrency: 1 } })
    },
    openWebSocket() {
      const socket = new FakeSocket(frame => {
        if (ready && frame.op === 2) socket.inject({ op: 0, t: 'READY', s: 1, d: { session_id: 'synthetic-session', user: { id: 'synthetic-bot' } } })
      })
      sockets.push(socket)
      setImmediate(() => socket.inject({ op: 10, d: { heartbeat_interval: 1000 } }))
      return socket
    }, ...options }
  const registry = await createRegistry(ctx, { factories: [value => createConnectorsModule(value, ports)] })
  t.after(() => registry.close())
  const route = (method, suffix) => registry.routes().find(row => row.method === method && row.path === `/connectors/qq/${suffix}`)
  const call = (method, suffix, body = {}) => route(method, suffix).handle({ body })
  return { time, store, jobs, logs, events, sockets, requests, registry, route, call, ctx, persistence: ports.persistence }
}

test('store → status → connect → logout → delete uses encrypted port and only public DTOs', async t => {
  const h = await setup(t)
  assert.deepEqual(await h.call('GET', 'credentials'), { configured: false })
  const saved = await h.call('POST', 'credentials', { appId, clientSecret })
  assert.deepEqual(saved, { configured: true, appIdMasked: '12****89' })
  assert.deepEqual(h.store.writes, [QQ_CREDENTIAL_KEY])
  assert.deepEqual(await h.call('GET', 'credentials'), { ...saved, updatedAt: new Date(h.time.now).toISOString() })
  assert.equal(h.requests.length, 0)
  const started = await h.call('POST', 'connect', config)
  assert.equal(started.job.kind, 'connectors.qq.connect')
  assert.equal((await h.jobs.wait(started.job.id)).state, 'ready')
  assert.equal(h.requests.length, 2)
  const logout = await h.call('POST', 'logout')
  assert.deepEqual(await h.jobs.wait(logout.job.id), { loggedOut: true })
  assert.deepEqual(await h.call('GET', 'credentials'), { configured: false })
  assert.equal(h.sockets[0].closes, 1)
  assert.deepEqual(await h.call('DELETE', 'credentials'), { configured: false })
  await assert.rejects(h.call('POST', 'connect', config), { code: 'LH_NOT_READY', status: 503 })
  const output = JSON.stringify(publicJson([saved, started, await h.registry.snapshot(), h.jobs.snapshot(), h.events, h.logs]))
  for (const privateValue of [appId, clientSecret, 'credential-test-access-token', QQ_CREDENTIAL_KEY]) assert.equal(output.includes(privateValue), false)
})

test('overwrite requires explicit boolean confirmation and leaves active bot untouched until confirmed', async t => {
  const h = await setup(t)
  await h.call('POST', 'credentials', { appId, clientSecret })
  const { job } = await h.call('POST', 'connect', config); await h.jobs.wait(job.id)
  const original = h.store.values.get(QQ_CREDENTIAL_KEY)
  for (const confirmOverwrite of [undefined, false]) {
    await assert.rejects(h.call('POST', 'credentials', { appId: '987654321', clientSecret: 'changed-fixture', ...(confirmOverwrite === undefined ? {} : { confirmOverwrite }) }), { code: 'LH_INVALID_INPUT', status: 409 })
    assert.equal(h.store.values.get(QQ_CREDENTIAL_KEY), original)
    assert.equal(h.sockets[0].closes, 0)
  }
  h.time.now++
  assert.deepEqual(await h.call('POST', 'credentials', { appId: '987654321', clientSecret: 'changed-fixture', confirmOverwrite: true }), { configured: true, appIdMasked: '98****21' })
  assert.equal(h.sockets[0].closes, 1)
  assert.equal((await h.call('GET', 'status')).channel.configured, false)
  assert.equal((await h.call('GET', 'credentials')).updatedAt, new Date(h.time.now).toISOString())
})

test('concurrent initial writes never silently overwrite and DELETE clears connected bot', async t => {
  const h = await setup(t)
  const writes = await Promise.allSettled([
    h.call('POST', 'credentials', { appId, clientSecret }),
    h.call('POST', 'credentials', { appId: '987654321', clientSecret: 'other-fixture' }),
  ])
  assert.equal(writes.filter(row => row.status === 'fulfilled').length, 1)
  assert.equal(writes.find(row => row.status === 'rejected').reason.status, 409)
  const { job } = await h.call('POST', 'connect', config); await h.jobs.wait(job.id)
  assert.deepEqual(await h.call('DELETE', 'credentials'), { configured: false })
  assert.equal(h.sockets[0].closes, 1)
  assert.deepEqual(await h.call('GET', 'credentials'), { configured: false })
  assert.equal((await h.call('GET', 'status')).channel.configured, false)
})

test('cold credential rotation and deletion erase persisted grants before any Start', async t => {
  const h = await setup(t)
  const prior = { version: 1, session: { id: 'old-session', seq: 5, botId: 'old-bot' },
    inbox: {}, outbox: { old: { state: 'unknown', retainUntil: h.time.now + 60_000 } },
    policy: { grants: { oldActor: true } }, media: { old: { fileInfo: 'old-media' } } }
  await h.persistence.write(prior)
  await h.call('POST', 'credentials', { appId, clientSecret })
  assert.deepEqual(h.persistence.snapshot().policy, {})
  assert.deepEqual(h.persistence.snapshot().session, { id: null, seq: null, botId: null })
  await h.persistence.write(prior)
  await h.call('DELETE', 'credentials')
  assert.deepEqual(h.persistence.snapshot().outbox, {})
  assert.deepEqual(h.persistence.snapshot().media, {})
  assert.equal(h.requests.length, 0)
})

test('DELETE cancels an in-flight gateway start before removing credentials', async t => {
  const h = await setup(t, { ready: false })
  await h.call('POST', 'credentials', { appId, clientSecret })
  const { job } = await h.call('POST', 'connect', config)
  await flush()
  assert.equal(h.sockets.length, 1)
  assert.deepEqual(await h.call('DELETE', 'credentials'), { configured: false })
  await assert.rejects(h.jobs.wait(job.id), { code: 'LH_CANCELLED' })
  assert.equal(h.sockets[0].closes, 1)
  assert.equal(h.time.tasks.size, 0)
  assert.equal((await h.call('GET', 'status')).channel.state, 'stopped')
})

test('missing or incomplete encrypted store fails closed, including GET and DELETE', async t => {
  for (const port of [undefined, {}, { get: async () => null }, { get: async () => null, set: async () => {} }]) {
    const h = await setup(t, { ctxOverrides: { secrets: port } })
    for (const [method, suffix, body] of [['GET', 'credentials', {}], ['POST', 'credentials', { appId, clientSecret }], ['DELETE', 'credentials', {}], ['POST', 'connect', config]]) {
      await assert.rejects(h.call(method, suffix, body), { code: 'LH_NOT_READY', status: 503 })
    }
    const { job } = await h.call('POST', 'start', { ...config, credentialRef: 'existing-host-ref' })
    await assert.rejects(h.jobs.wait(job.id), { code: 'LH_NOT_READY' })
    assert.equal(h.store.writes.length, 0)
    assert.equal(h.requests.length, 0)
  }
})

test('store failures and malformed records cannot copy a secret into errors, jobs, logs or DTOs', async t => {
  const h = await setup(t)
  let failMethod = 'set'
  const rawError = Object.assign(new LocalHubError('LH_FORBIDDEN', 403), { message: clientSecret, code: clientSecret, secret: clientSecret })
  for (const method of ['set', 'get', 'delete']) {
    const original = h.store.port[method]
    h.store.port[method] = async (...args) => { if (method === failMethod) throw rawError; return original(...args) }
  }
  const errors = []
  for (const [method, suffix, body, failure] of [
    ['POST', 'credentials', { appId, clientSecret }, 'set'], ['GET', 'credentials', {}, 'get'],
    ['POST', 'connect', config, 'get'], ['DELETE', 'credentials', {}, 'delete'],
  ]) {
    failMethod = failure
    await assert.rejects(h.call(method, suffix, body), error => {
      assert.equal(error.code, 'LH_NOT_READY'); assert.equal(error.message, 'LH_NOT_READY'); assert.equal(error.cause, undefined)
      errors.push(error); return true
    })
  }
  failMethod = null
  for (const value of [clientSecret, JSON.stringify({ appId, clientSecret, updatedAt: clientSecret }), '{}', 'null']) {
    h.store.values.set(QQ_CREDENTIAL_KEY, value)
    await assert.rejects(h.call('GET', 'credentials'), { code: 'LH_NOT_READY' })
  }
  assert.equal(JSON.stringify([errors, h.jobs.snapshot(), h.logs, h.events]).includes(clientSecret), false)
})

test('credential requests reject unknown fields, invalid values and oversized bodies before writing', async t => {
  const h = await setup(t)
  assert.equal(h.route('POST', 'credentials').maxBodyBytes, QQ_CREDENTIAL_BODY_LIMIT)
  assert.deepEqual(h.route('POST', 'credentials').bodyKeys, ['appId', 'clientSecret', 'confirmOverwrite'])
  for (const body of [{ appId, clientSecret, credentialRef: 'arbitrary-key' }, { appId: '', clientSecret }, { appId, clientSecret: '' },
    { appId, clientSecret: 'has\ncontrol' }, { appId, clientSecret: 'x'.repeat(4097) }, { appId, clientSecret, confirmOverwrite: 'true' }]) {
    h.time.now += 60_000
    await assert.rejects(h.call('POST', 'credentials', body), { code: 'LH_INVALID_INPUT' })
  }
  h.time.now += 60_000
  await assert.rejects(h.call('POST', 'credentials', { appId, clientSecret: 'x'.repeat(QQ_CREDENTIAL_BODY_LIMIT) }), { code: 'LH_BODY_TOO_LARGE', status: 413 })
  await assert.rejects(h.call('POST', 'connect', { ...config, credentialRef: 'arbitrary-key' }), { code: 'LH_INVALID_INPUT' })
  await assert.rejects(h.call('DELETE', 'credentials', { appId }), { code: 'LH_INVALID_INPUT' })
  assert.equal(h.store.writes.length, 0)
})

test('bounded escaping at the maximum secret length remains readable after storage metadata', async t => {
  const h = await setup(t)
  const escaped = '"'.repeat(4000)
  await h.call('POST', 'credentials', { appId, clientSecret: escaped })
  assert.deepEqual(await h.call('GET', 'credentials'), { configured: true, appIdMasked: '12****89', updatedAt: new Date(h.time.now).toISOString() })
  assert.equal(JSON.parse(h.store.values.get(QQ_CREDENTIAL_KEY)).clientSecret, escaped)
})

test('write/delete and connect limits apply across identities, and reads have a separate bound', async t => {
  const h = await setup(t)
  for (let i = 0; i < 5; i++) await h.call('DELETE', 'credentials')
  await assert.rejects(h.call('POST', 'credentials', { appId, clientSecret }), { code: 'LH_RATE_LIMITED', status: 429 })
  h.time.now += 60_000
  await h.call('POST', 'credentials', { appId, clientSecret })
  await h.call('DELETE', 'credentials')
  for (let i = 0; i < 5; i++) await assert.rejects(h.call('POST', 'connect', config), { code: 'LH_NOT_READY' })
  await assert.rejects(h.call('POST', 'connect', config), { code: 'LH_RATE_LIMITED', status: 429 })
  for (let i = 0; i < 60; i++) await h.call('GET', 'credentials')
  await assert.rejects(h.call('GET', 'credentials'), { code: 'LH_RATE_LIMITED', status: 429 })
  h.time.now += 60_000
  assert.deepEqual(await h.call('GET', 'credentials'), { configured: false })
})

test('existing credentialRef start remains available with legacy leases and no KV port', async t => {
  const seen = [], h = await setup(t, { ctxOverrides: { secrets: undefined }, options: {
    secrets: { withCredential: async (ref, fn) => { seen.push(ref); return fn({ appId: 'legacy-app', clientSecret: 'legacy-fixture' }) } },
    fetch: async address => new URL(address).pathname === '/app/getAppAccessToken'
      ? Response.json({ access_token: 'legacy-test-token', expires_in: 7200 })
      : Response.json({ url: 'wss://gateway.qq.com/test', shards: 1, session_start_limit: { remaining: 5, reset_after: 60_000, max_concurrency: 1 } }),
  } })
  const { job } = await h.call('POST', 'start', { ...config, credentialRef: 'existing-host-ref' })
  assert.equal((await h.jobs.wait(job.id)).state, 'ready')
  assert.deepEqual(seen, ['existing-host-ref'])
})

test('KV journal key stays in encrypted authority, survives adapter restart, and is erased from leased bytes', async () => {
  const store = fakeSecrets(), ctx = { secrets: store.port }
  let leased, initial
  await createQqCredentials(ctx).port.withStateKey('qq-official', async key => { leased = key; initial = Buffer.from(key); assert.equal(key.length, 32) })
  assert.ok(leased.every(byte => byte === 0))
  assert.equal(store.writes.length, 1)
  assert.notEqual(store.writes[0], QQ_CREDENTIAL_KEY)
  await createQqCredentials(ctx).port.withStateKey('qq-official', async key => assert.deepEqual(key, initial))
  assert.equal(store.writes.length, 1)
  await assert.rejects(createQqCredentials(ctx).port.withStateKey('unowned-instance', () => {}), { code: 'NOT_READY' })
})
