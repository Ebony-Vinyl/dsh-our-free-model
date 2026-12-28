import { test } from 'node:test'
import { Readable } from 'node:stream'
import { EventEmitter } from 'node:events'
import https from 'node:https'
import { loadEacRootCa } from '../src/eac.js'
import { createApiRoutes } from '../index.js'
import { createLeaderboardApi } from '../src/leaderboard/api.mjs'
import { createLeaderboardClient, normalizeEndpoint } from '../src/leaderboard/client.mjs'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { personalStats } from '../src/leaderboard/collect.mjs'
import { publicBoard, publicOverview } from '../src/leaderboard/dimensions.mjs'
import { LeaderboardLocalStore } from '../src/leaderboard/local-store.mjs'
import { createLeaderboard } from '../src/leaderboard/service.mjs'
import { openVault } from '../src/plugin-platform/auth/vault.mjs'
import { STATS_INITIAL, recordUsage } from '../src/store.js'

class FakeStats {
  constructor(value = structuredClone(STATS_INITIAL)) { this.value = value }
  edit(mutate) { this.value = mutate(structuredClone(this.value)); return this.value }
  get() { return this.value }
}

const ts = Date.parse('2026-12-27T04:00:00Z')

function use(stats, model = 'local-model-1', channel = 'eac', provider = 'fixture', at = new Date(2026, 11, 27, 12).getTime()) {
  recordUsage(stats, {
    at, model, channel, provider, ok: true, input: 100, output: 200, origin: 'harness',
    accountRef: { packageId: 'pkg', providerId: provider, accountId: 'acct' },
  })
}

test('recordUsage keeps the existing local ledger only', () => {
  const stats = new FakeStats()
  use(stats)
  assert.equal(stats.value.days['2026-12-27'].models['local-model-1'].calls, 1)
  assert.equal('daysUtc8' in stats.value, false)
})

// recordUsage stores local calendar days. personalStats looks up the UTC+8
// day label, so only the local buckets with that label count toward today.
for (const [zone, today, trusted] of [['Asia/Shanghai', 600, true], ['UTC', 300, false], ['America/Los_Angeles', 0, false]]) {
  test(`personalStats keeps the local ledger and flags approximate days in ${zone}`, t => {
    const previous = process.env.TZ
    t.after(() => {
      if (previous === undefined) delete process.env.TZ
      else process.env.TZ = previous
    })
    process.env.TZ = zone
    const stats = new FakeStats()
    use(stats, 'local-model-1', 'eac', 'fixture', Date.parse('2026-12-26T17:00:00Z'))
    use(stats, 'local-model-2', 'free', 'anonymous', Date.parse('2026-12-27T03:00:00Z'))
    const value = personalStats(stats.value, ts)
    assert.equal(value.trustedDays, trusted)
    assert.equal(value.totals.today.tokens, today)
    assert.equal(value.totals.all.tokens, 600)
    assert.equal(value.days.length, 30)
    assert.equal(value.days.at(-1).day, '2026-12-27')
    assert.equal(value.days.at(-1).tokens, today)
    assert.equal(value.models.length, 2)
    assert.equal(value.channels.length, 1)
    assert.equal(value.channels[0].name, 'unknown')
    assert.equal(value.success.rate, 1)
  })
}

const endpoint = 'http://127.0.0.1:4320/leaderboard'
const token = 'session-secret-fixture'
const deviceCode = 'device-secret-fixture'
const device = { deviceCode, userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', expiresIn: 900, interval: 5 }
const privateFields = { githubId: 7712345, email: 'private@example.invalid', avatar: 'https://fixture.invalid/private', login: 'private-login' }
const hidden = { contribute: false, public: false, nickname: null }
const visible = { contribute: true, public: true, nickname: 'night-owl' }
const generatedAt = '2026-12-27T00:00:00.000Z'
const reply = (payload, status = 200, headers) => Response.json(payload, { status, headers })
const noContent = () => new Response(null, { status: 204 })
const failure = (status, code, message) => reply({ error: { code, message } }, status)
const unauthorized = () => failure(401, 'UNAUTHORIZED', 'Session expired')
const privatePattern = /session-secret-fixture|device-secret-fixture|private-login|private@|7712345|fixture\.invalid|127\.0\.0\.1|internal\.lan|private-route/

function harness(t, user = hidden, setup) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-leaderboard-'))
  setup?.(dataDir)
  const ctx = { dataDir, now: ts, user: { ...user }, calls: [], overrides: new Map() }
  const fetch = async (url, init) => {
    const route = init.method + ' ' + url.pathname.slice('/leaderboard/v1'.length)
    const body = init.body ? JSON.parse(init.body) : undefined
    ctx.calls.push({ route, search: url.search, body, auth: init.headers.authorization })
    if (ctx.overrides.has(route)) return ctx.overrides.get(route)(body)
    switch (route) {
      case 'POST /auth/device/start': return reply({ ...device, ...privateFields })
      case 'POST /auth/device/poll': return reply({ status: 'ok', token, user: { ...ctx.user, ...privateFields } })
      case 'GET /me': return reply({ ...ctx.user, ...privateFields })
      case 'PATCH /me':
        ctx.user = { ...ctx.user, ...body }
        return reply({ ...ctx.user, ...privateFields })
      case 'DELETE /me':
      case 'POST /auth/logout': return noContent()
      case 'GET /overview': return reply({ today: { tokens: 10 } })
      case 'GET /leaderboard': return reply({ entries: [] })
      case 'GET /me/rank': return reply({ public: true, rank: 2, tokens: 30, requests: 0, participants: 7, ...privateFields })
      default: return failure(404, 'NOT_FOUND', 'Unexpected path')
    }
  }
  function start(base = endpoint) {
    ctx.service = createLeaderboard({ dataDir, endpoint: base, fetch, now: () => ctx.now })
    ctx.api = createLeaderboardApi(ctx.service)
  }
  start()
  ctx.restart = async base => { await ctx.service.dispose(); start(base) }
  ctx.call = async (url, method = 'GET', body) => {
    const [path, query] = url.split('?')
    const response = await ctx.api.dispatch({ path, method, body, query: new URLSearchParams(query) })
    assert.doesNotMatch(JSON.stringify(response), privatePattern)
    return response
  }
  ctx.login = async () => {
    assert.equal((await ctx.call('/auth/start', 'POST')).status, 200)
    const poll = await ctx.call('/auth/poll')
    const sessionVersion = poll.body.sessionVersion
    assert.deepEqual(poll, { status: 200, body: { status: 'ok', user: ctx.user, sessionVersion } })
    assert.equal(typeof sessionVersion, 'string')
    assert.ok(sessionVersion.length > 0)
    ctx.version = sessionVersion
    return sessionVersion
  }
  t.after(async () => {
    await ctx.service.dispose()
    fs.rmSync(dataDir, { recursive: true, force: true })
  })
  return ctx
}

function assertFailure(result, status, code) {
  assert.equal(result.status, status)
  assert.deepEqual(Object.keys(result.body), ['error'])
  assert.equal(result.body.error.code, code)
  assert.ok(result.body.error.message.length > 0)
}

test('wire refuses missing credentials and non-loopback HTTP before any transport', async () => {
  let calls = 0
  const client = createLeaderboardClient({ fetch: async () => { calls++ } })
  for (const run of [client.me, client.patchMe, client.deleteMe, client.logout, client.overview,
    () => client.leaderboard(null, 'today'), () => client.myRank(null, 'week')]) {
    await assert.rejects(() => run(), { code: 'UNAUTHORIZED' })
  }
  assert.equal(calls, 0)
  for (const url of ['http://example.invalid', 'https://user:secret@example.invalid', 'bad', 'file:///abc']) {
    assert.throws(() => normalizeEndpoint(url), { code: 'INVALID' })
  }
})

test('wire scopes the embedded CA to the official origin and checks certificates on both HTTPS paths', async t => {
  const sent = []
  t.mock.method(https, 'request', (url, options, receive) => {
    sent.push({ url, options })
    const request = new EventEmitter()
    request.end = () => receive(Object.assign(Readable.from([Buffer.from('{}')]), { statusCode: 200 }))
    return request
  })
  await createLeaderboardClient().me(token)
  await createLeaderboardClient({ endpoint: 'https://example.invalid' }).me(token)
  assert.deepEqual(sent.map(row => row.options.rejectUnauthorized), [true, true])
  assert.equal(sent[0].url.pathname, '/leaderboard/v1/me')
  assert.deepEqual(sent[0].options.ca, loadEacRootCa())
  assert.equal(sent[1].options.ca, undefined)
})

test('legacy plaintext and pending secrets are discarded. Only encrypted sessions survive restart and renew for 30 days', async t => {
  const ctx = harness(t, visible, dir => {
    for (const file of ['leaderboard.json', 'leaderboard.json.123.abcdef01.tmp']) {
      fs.writeFileSync(path.join(dir, file), JSON.stringify({ session: { token }, device, ...privateFields }))
    }
  })
  assert.deepEqual((await ctx.call('/status')).body, { configured: true, signedIn: false, sessionVersion: null, user: null, device: null, source: 'eac' })
  const start = await ctx.call('/auth/start', 'POST')
  assert.deepEqual(start.body, { userCode: device.userCode, interval: 5, verificationUri: device.verificationUri, expiresIn: 900, expiresAt: ts + 900000 })
  assert.deepEqual((await ctx.call('/status')).body.device, start.body)
  assert.deepEqual(fs.readdirSync(ctx.dataDir), [])
  await ctx.restart()
  assert.deepEqual((await ctx.call('/auth/poll')).body, { status: 'idle' })
  await ctx.login()
  const dir = path.join(ctx.dataDir, 'leaderboard-auth')
  for (const file of fs.readdirSync(dir)) {
    assert.doesNotMatch(fs.readFileSync(path.join(dir, file), 'utf8'), privatePattern)
    if (process.platform !== 'win32') assert.equal(fs.statSync(path.join(dir, file)).mode & 0o077, 0)
  }
  assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'vault.json'))).algorithm, 'aes-256-gcm')
  ctx.now += 29 * 86400000
  await ctx.restart()
  assert.deepEqual((await ctx.call('/status')).body.user, visible)
  ctx.now += 29 * 86400000
  await ctx.restart()
  assert.deepEqual((await ctx.call('/me')).body, visible)
  ctx.now += 30 * 86400000
  assertFailure(await ctx.call('/me'), 401, 'UNAUTHORIZED')
  await ctx.restart()
  assert.equal((await ctx.call('/status')).body.signedIn, false)
  await ctx.login()
  await ctx.restart('http://localhost:4377/leaderboard')
  assert.equal((await ctx.call('/status')).body.signedIn, false)
})

test('no plaintext fallback on vault write failure or unauthenticated ciphertext', async t => {
  const ctx = harness(t)
  const directory = path.join(ctx.dataDir, 'leaderboard-auth')
  fs.writeFileSync(directory, 'unavailable')
  await ctx.call('/auth/start', 'POST')
  assertFailure(await ctx.call('/auth/poll'), 503, 'UNAVAILABLE')
  assert.deepEqual(ctx.calls.filter(row => row.route === 'POST /auth/logout').map(row => row.auth), ['Bearer ' + token])
  assert.equal((await ctx.call('/status')).body.signedIn, false)
  assert.deepEqual(fs.readdirSync(ctx.dataDir), ['leaderboard-auth'])
  fs.unlinkSync(directory)
  await ctx.restart()
  await ctx.login()
  await ctx.restart()
  const file = path.join(directory, 'vault.json')
  const data = JSON.parse(fs.readFileSync(file))
  data.tag = Buffer.alloc(16).toString('base64')
  fs.writeFileSync(file, JSON.stringify(data))
  assertFailure(await ctx.call('/status'), 503, 'UNAVAILABLE')
})

test('renewal is daily, failed disk writes preserve successful PATCH and retry from the last durable expiry', async t => {
  const ctx = harness(t)
  const version = await ctx.login()
  const writes = t.mock.method(LeaderboardLocalStore.prototype, 'write')
  const file = path.join(ctx.dataDir, 'leaderboard-auth', 'vault.json')
  const staging = path.join(path.dirname(file), '.vault.next')
  const original = fs.readFileSync(file)
  ctx.now += 86400000 - 1
  assert.equal((await ctx.call('/status')).body.sessionVersion, version)
  assert.equal(writes.mock.callCount(), 0)
  assert.deepEqual(fs.readFileSync(file), original)
  // Refuse the vault's exclusive staging write, without mocking its implementation.
  fs.writeFileSync(staging, 'busy', { mode: 0o600 })
  ctx.now++
  assert.deepEqual(await ctx.call('/me', 'PATCH', visible), { status: 200, body: visible })
  assert.equal(writes.mock.callCount(), 1)
  assert.deepEqual(ctx.user, visible)
  assert.equal((await ctx.call('/status')).body.sessionVersion, version)
  assert.deepEqual(fs.readFileSync(file), original)
  fs.unlinkSync(staging)
  assert.deepEqual((await ctx.call('/me')).body, visible)
  const renewed = fs.readFileSync(file)
  assert.notDeepEqual(renewed, original)
  ctx.now += 60000
  await ctx.call('/overview')
  assert.deepEqual(fs.readFileSync(file), renewed)
  ctx.now = ts + 30 * 86400000
  await ctx.restart()
  assert.deepEqual((await ctx.call('/status')).body.user, visible)
})

test('a live vault lock is never removed. Both failed promises retry after release', async t => {
  const ctx = harness(t, visible)
  await ctx.login()
  await ctx.restart()
  const directory = path.join(ctx.dataDir, 'leaderboard-auth')
  const owner = await openVault({ directory })
  const snapshot = () => fs.readdirSync(directory).map(file => [file, fs.readFileSync(path.join(directory, file))])
  const before = snapshot()
  try {
    assertFailure(await ctx.call('/status'), 503, 'UNAVAILABLE')
    assertFailure(await ctx.call('/logout', 'POST'), 503, 'UNAVAILABLE')
    assertFailure(await ctx.call('/auth/start', 'POST'), 503, 'UNAVAILABLE')
    assert.deepEqual(snapshot(), before)
  } finally { await owner.close() }
  assert.deepEqual((await ctx.call('/status')).body.user, visible)
})

test('only explicit logout or re-login recovers a corrupt leaderboard vault without touching other files', async t => {
  const ctx = harness(t, visible)
  const directory = path.join(ctx.dataDir, 'leaderboard-auth')
  const file = path.join(directory, 'vault.json')
  const sentinel = path.join(directory, 'unrelated')
  await ctx.login()
  fs.writeFileSync(sentinel, 'preserve')
  for (const action of ['logout', 'login']) {
    await ctx.restart()
    const corrupt = action === 'logout' ? '{broken' : '{}'
    fs.writeFileSync(file, corrupt)
    assertFailure(await ctx.call('/status'), 503, 'UNAVAILABLE')
    assert.equal(fs.readFileSync(file, 'utf8'), corrupt)
    if (action === 'logout') {
      assert.deepEqual(await ctx.call('/logout', 'POST'), { status: 200, body: { ok: true } })
      assert.equal((await ctx.call('/status')).body.sessionVersion, null)
    }
    await ctx.login()
    assert.equal(fs.readFileSync(sentinel, 'utf8'), 'preserve')
    assert.equal(JSON.parse(fs.readFileSync(file)).algorithm, 'aes-256-gcm')
    await ctx.restart()
    assert.deepEqual((await ctx.call('/status')).body.user, visible)
  }
  await ctx.restart()
  const future = JSON.stringify({ format: 'future', version: 5 })
  fs.writeFileSync(file, future)
  assertFailure(await ctx.call('/logout', 'POST'), 503, 'UNAVAILABLE')
  assertFailure(await ctx.call('/auth/start', 'POST'), 503, 'UNAVAILABLE')
  assert.equal(fs.readFileSync(file, 'utf8'), future)
})

test('device authorization restricts links and handles rate limits, slow_down, denied and expiry', async t => {
  const ctx = harness(t)
  const start = 'POST /auth/device/start'
  const poll = 'POST /auth/device/poll'
  ctx.overrides.set(start, () => reply({ error: { code: 'RATE_LIMITED', message: 'Try later' } }, 429, { 'retry-after': '90' }))
  assert.deepEqual(await ctx.call('/auth/start', 'POST'), {
    status: 429, body: { error: { code: 'RATE_LIMITED', message: 'Try later', retryAfter: 90 } },
  })
  for (const uri of ['https://github.com/other', 'https://github.com:444/login/device', 'https://u@github.com/login/device',
    'https://github.com/login/device?leak=1', 'https://github.com.example.invalid/login/device', 'http://github.com/login/device']) {
    ctx.overrides.set(start, () => reply({ ...device, verificationUri: uri }))
    assertFailure(await ctx.call('/auth/start', 'POST'), 503, 'UNAVAILABLE')
  }
  ctx.overrides.set(start, () => reply({ ...device, verificationUri: 'http://localhost:4343/device' }))
  assert.equal((await ctx.call('/auth/start', 'POST')).status, 200)
  const replies = [reply({ status: 'pending' }), reply({ status: 'slow_down' }), reply({ error: 'slow_down' }, 429),
    reply({ status: 'pending', interval: 20 }), reply({ status: 'denied' })]
  ctx.overrides.set(poll, () => replies.shift())
  for (const interval of [5, 10, 15, 20]) {
    const result = await ctx.call('/auth/poll')
    assert.deepEqual(result.body, { status: 'pending', interval })
    assert.equal((await ctx.call('/status')).body.device.interval, interval)
    assert.deepEqual(await ctx.call('/auth/poll'), result, 'early poll must not go upstream')
    ctx.now += interval * 1000
  }
  assert.deepEqual((await ctx.call('/auth/poll')).body, { status: 'denied' })
  ctx.overrides.set(start, () => reply({ ...device, expiresIn: 2 }))
  await ctx.call('/auth/start', 'POST')
  ctx.now += 2000
  assert.deepEqual((await ctx.call('/auth/poll')).body, { status: 'expired' })
  assert.equal((await ctx.call('/status')).body.device, null)
  for (const entry of ctx.calls) {
    assert.equal(entry.auth, undefined)
    assert.deepEqual(entry.body, entry.route === start ? {} : { deviceCode })
  }
})

test('host enforces 429 from response time across page remounts and early polls', async t => {
  const ctx = harness(t)
  const route = 'POST /auth/device/poll'
  await ctx.call('/auth/start', 'POST')
  ctx.overrides.set(route, () => {
    ctx.now += 2000
    return reply({ error: { code: 'RATE_LIMITED', retryAfter: 60 } }, 429, { 'retry-after': '5' })
  })
  const first = await ctx.call('/auth/poll')
  assertFailure(first, 429, 'RATE_LIMITED')
  assert.equal(first.body.error.retryAfter, 60)
  ctx.api = createLeaderboardApi(ctx.service)
  const due = ctx.now + 60000
  assert.equal((await ctx.call('/status')).body.device.nextPollAt, due)
  ctx.now += 5250
  assert.deepEqual((await ctx.call('/auth/poll')).body, { status: 'pending', interval: 55 })
  ctx.now = due - 1
  assert.deepEqual((await ctx.call('/auth/poll')).body, { status: 'pending', interval: 1 })
  assert.equal(ctx.calls.filter(row => row.route === route).length, 1)
  ctx.now = due
  ctx.overrides.set(route, () => reply({ error: 'slow_down', retryAfter: 0 }, 429, { 'retry-after': '45' }))
  const second = await ctx.call('/auth/poll')
  assertFailure(second, 429, 'RATE_LIMITED')
  assert.equal(second.body.error.retryAfter, 45)
  assert.deepEqual((await ctx.call('/auth/poll')).body, { status: 'pending', interval: 45 })
  assert.equal(ctx.calls.filter(row => row.route === route).length, 2)
  ctx.now += 45000
  ctx.overrides.delete(route)
  assert.equal((await ctx.call('/auth/poll')).body.status, 'ok')
})

test('cancel and restart invalidate an in-flight login and simultaneous polls are coalesced', async t => {
  const ctx = harness(t)
  const started = Promise.withResolvers()
  const pending = Promise.withResolvers()
  ctx.overrides.set('POST /auth/device/poll', () => { started.resolve(); return pending.promise })
  await ctx.call('/auth/start', 'POST')
  const first = ctx.call('/auth/poll')
  const second = ctx.call('/auth/poll')
  await started.promise
  assert.deepEqual((await ctx.call('/auth/cancel', 'POST')).body, { ok: true })
  pending.resolve(reply({ status: 'ok', token, user: visible }))
  for (const result of await Promise.all([first, second])) assertFailure(result, 409, 'CONFLICT')
  assert.deepEqual(ctx.calls.map(row => row.route), ['POST /auth/device/start', 'POST /auth/device/poll', 'POST /auth/logout'])
  assert.equal(ctx.calls.at(-1).auth, 'Bearer ' + token)
  assert.equal((await ctx.call('/status')).body.signedIn, false)
})

test('cancel or expiry during the first vault write rolls back the token before restart and revokes it once', async t => {
  const ctx = harness(t, visible)
  const write = LeaderboardLocalStore.prototype.write
  ctx.overrides.set('POST /auth/logout', () => failure(503, 'UNAVAILABLE', 'revocation failed'))
  for (const reason of ['opening', 'cancel', 'expired']) {
    const entered = Promise.withResolvers()
    const resume = Promise.withResolvers()
    const blocked = t.mock.method(LeaderboardLocalStore.prototype, 'write', async function (value, options) {
      if (value && reason === 'opening') {
        entered.resolve()
        await resume.promise
      }
      const committed = await write.call(this, value, options)
      if (value && reason !== 'opening') {
        entered.resolve()
        await resume.promise
      }
      return committed
    })
    await ctx.call('/auth/start', 'POST')
    const pending = ctx.call('/auth/poll')
    await entered.promise
    try {
      assert.equal((await ctx.call('/status')).body.sessionVersion, null)
      if (reason !== 'expired') assert.equal((await ctx.call('/auth/cancel', 'POST')).status, 200)
      else ctx.now += 900000
      assertFailure(await ctx.call('/auth/start', 'POST'), 409, 'CONFLICT')
    } finally { resume.resolve() }
    if (reason !== 'expired') assertFailure(await pending, 409, 'CONFLICT')
    else assert.deepEqual((await pending).body, { status: 'expired' })
    if (reason === 'opening') assert.equal(blocked.mock.callCount(), 1, 'skip the cancelled write before persist')
    blocked.mock.restore()
    assert.deepEqual(ctx.calls.filter(row => row.route === 'POST /auth/logout').map(row => row.auth), ['Bearer ' + token])
    await ctx.restart()
    assert.equal((await ctx.call('/status')).body.sessionVersion, null)
    ctx.calls.length = 0
  }
})

test('expired and malformed device successes discard their token even when the response arrives late', async t => {
  const ctx = harness(t)
  for (const mode of ['expired', 'malformed']) {
    await ctx.call('/auth/start', 'POST')
    ctx.overrides.set('POST /auth/device/poll', () => {
      if (mode === 'expired') ctx.now += 900000
      return reply({ status: 'ok', token, user: mode === 'expired' ? visible : null })
    })
    const result = await ctx.call('/auth/poll')
    if (mode === 'expired') assert.deepEqual(result.body, { status: 'expired' })
    else assertFailure(result, 503, 'UNAVAILABLE')
    assert.equal((await ctx.call('/status')).body.signedIn, false)
  }
  assert.deepEqual(ctx.calls.filter(row => row.route === 'POST /auth/logout').map(row => row.auth), ['Bearer ' + token, 'Bearer ' + token])
})

test('signed out and non-contributors cannot fetch any leaderboard data. Cross-host changes take effect without stale fallback', async t => {
  const ctx = harness(t)
  const reads = ['/overview', '/top', '/me/rank']
  for (const route of reads) assertFailure(await ctx.call(route), 401, 'UNAUTHORIZED')
  assert.equal(ctx.calls.length, 0)
  await ctx.login()
  for (const route of reads) assertFailure(await ctx.call(route), 403, 'FORBIDDEN')
  assert.ok(ctx.calls.slice(2).every(row => row.route === 'GET /me'))
  ctx.user = { ...visible }
  assert.deepEqual((await ctx.call('/status')).body.user, visible)
  for (const route of reads) assert.equal((await ctx.call(route)).status, 200)
  ctx.overrides.set('GET /overview', () => { throw new Error('proxy http://internal.lan') })
  assertFailure(await ctx.call('/overview'), 503, 'UNAVAILABLE')
  ctx.user = { ...hidden }
  const before = ctx.calls.length
  for (const route of reads) assertFailure(await ctx.call(route), 403, 'FORBIDDEN')
  assert.ok(ctx.calls.slice(before).every(row => row.route === 'GET /me'))
  assert.equal((await ctx.call('/status')).body.user.contribute, false)
  assert.ok(ctx.calls.slice(2).every(row => row.auth === 'Bearer ' + token))
})

test('explicit consent validates Unicode, reserved names, flags and field allowlist. Safe PATCH errors are exact', async t => {
  const ctx = harness(t)
  await ctx.login()
  for (const nickname of ['x', '😀'.repeat(25), '', ' x', 'x ', '\u3000ab', 'a\u0085b', 'a@b', 'a://b', 'WwW.abc',
    'ADMIN', 'Administrator', 'moderator', 'official', 'system', 'support', 'ofm', 'root', 'staff', 1,
    'a\u200bb', 'a\u200cb', 'a\ufeffb', 'a\u2060b', 'a\u202eb', 'a\u2067b', 'a\u200fb', 'ad\u200dmin', 'adm\ufe0fin',
    'ad\u034fmin', 'a\u200d🎹', '\u200d🎹',
    'sub2api', 'OpenRouter', 'nvidia', 'sk-test', 'ghp_test', 'gho_test', 'Bearer test']) {
    assertFailure(await ctx.call('/consent', 'POST', { nickname }), 400, 'INVALID')
  }
  for (const body of [null, {}, [], { public: 'true' }, { contribute: 1 }, privateFields,
    { public: true, contribute: false }, { public: true, contribute: true, nickname: null }, { public: true }]) {
    assertFailure(await ctx.call('/me', 'PATCH', body), 400, 'INVALID')
  }
  assert.equal(ctx.calls.some(row => row.route === 'PATCH /me'), false)
  assert.deepEqual((await ctx.call('/consent', 'POST', visible)).body, { user: visible })
  for (const nickname of ['星🎹', '😀'.repeat(24), '👩🏽‍💻', '🏳️‍🌈']) {
    assert.deepEqual((await ctx.call('/me', 'PATCH', { nickname })).body, { ...visible, nickname })
    assert.deepEqual(ctx.calls.at(-1).body, { nickname })
  }
  assertFailure(await ctx.call('/me', 'PATCH', { nickname: null }), 400, 'INVALID')
  const patch = 'PATCH /me'
  ctx.overrides.set(patch, () => failure(400, 'INVALID', '昵称格式不符合要求（2–24 个字符）'))
  assert.deepEqual(await ctx.call('/consent', 'POST', visible), {
    status: 400, body: { error: { code: 'INVALID', message: '昵称格式不符合要求（2–24 个字符）' } },
  })
  for (const unsafe of [token, 'internal.lan:8888', 'private@example.invalid', 'https://example.invalid', 'proxy=private-route',
    'unreachable Sub2API', 'try sk-short', 'openrouter', 'nvidia', 'gho_123', 'Bearer test']) {
    ctx.overrides.set(patch, () => failure(409, 'CONFLICT', unsafe))
    assert.equal((await ctx.call('/consent', 'POST', visible)).body.error.message, 'Leaderboard state changed')
  }
  ctx.overrides.delete(patch)
  const off = await ctx.call('/consent', 'POST', { contribute: false })
  assert.equal(off.body.user.public, false)
  assert.deepEqual(ctx.calls.at(-1).body, { contribute: false, public: false })
  assertFailure(await ctx.call('/top'), 403, 'FORBIDDEN')
  assert.deepEqual((await ctx.call('/me', 'PATCH', { contribute: true, public: false, nickname: null })).body, { ...hidden, contribute: true })
  assert.deepEqual((await ctx.call('/me/rank')).body, { public: false })
})

test('only users and bounded queries reach the service. Board, rank and overview project public fields only', async t => {
  const ctx = harness(t, visible)
  await ctx.login()
  for (const query of ['kind=models', 'kind=channels', 'kind=', 'kind=users&kind=models', 'limit=0', 'limit=-1',
    'limit=1e2', 'limit=101', 'limit=2.1', 'limit=', 'limit=3&limit=4', 'period=', 'period=year', 'period=week&period=month']) {
    assertFailure(await ctx.call('/top?' + query), 400, 'INVALID')
  }
  assertFailure(await ctx.call('/me/rank?period=year'), 400, 'INVALID')
  assert.equal(ctx.calls.length, 2)
  for (const period of ['today', 'yesterday', 'week', 'month', 'all']) {
    assert.equal((await ctx.call('/top?period=' + period)).body.period, period)
    assert.equal(ctx.calls.at(-1).search, '?period=' + period + '&kind=users&limit=100')
    assert.deepEqual((await ctx.call('/me/rank?period=' + period)).body, { public: true, rank: 2, tokens: 30, requests: 0, participants: 7 })
    assert.equal(ctx.calls.at(-1).search, '?period=' + period)
  }
  const base = { rank: 1, nickname: 'day-bird', tokens: 200, requests: 0, topModel: 'Model-2', topChannel: 'eac', trend: -2 }
  const row = { ...base, ...privateFields, isMe: true, provider: 'private-route' }
  ctx.overrides.set('GET /leaderboard', () => reply({
    generatedAt, kind: 'users', ...privateFields,
    entries: [row, { ...row, rank: 2, requests: null, topModel: 0, topChannel: null },
      { ...row, rank: 3, topModel: 'private-route/Model-1', topChannel: 'private-route', nickname: token }],
  }))
  assert.deepEqual((await ctx.call('/top?limit=1')).body, { period: 'today', kind: 'users', generatedAt, entries: [base] })
  assert.equal(ctx.calls.at(-1).search, '?period=today&kind=users&limit=1')
  assert.deepEqual((await ctx.call('/top?limit=3')).body.entries, [
    base, { ...base, rank: 2, requests: null, topModel: null, topChannel: null },
    { ...base, rank: 3, topModel: null, topChannel: null, nickname: null },
  ])
  const today = { tokens: 42, publicContributors: 2, anonymousContributors: 1 }
  const day = '2026-12-26'
  ctx.overrides.set('GET /overview', () => reply({
    generatedAt, today: { ...today, ...privateFields }, ...privateFields,
    trend7d: [{ day, tokens: 4, ...privateFields }],
    growth30d: [{ day, contributors: 5, tokens: 4, ...privateFields }],
    modelShare: [{ name: 'Model-1', tokens: 4, share: 0.5, ...privateFields }, { name: 'private-route/Model-2' }],
    channelShare: [{ channel: 'eac', tokens: 8, share: 1, ...privateFields }, { channel: 'private-route', tokens: 1 }],
    split: { input: 6, output: 2, ...privateFields },
  }))
  assert.deepEqual((await ctx.call('/overview')).body, {
    generatedAt, today, trend7d: [{ day, tokens: 4 }], growth30d: [{ day, contributors: 5, tokens: 4 }],
    modelShare: [{ name: 'Model-1', tokens: 4, share: 0.5 }], channelShare: [{ name: 'eac', tokens: 8, share: 1 }],
    split: { input: 6, output: 2 },
  })
  ctx.overrides.set('GET /me/rank', () => reply({ public: false, rank: 9, ...privateFields }))
  assert.deepEqual((await ctx.call('/me/rank')).body, { public: false })
  assert.ok(ctx.calls.slice(2).every(row => row.auth === 'Bearer ' + token && row.body === undefined))
})

test('nickname redaction preserves remote public consent and personal rank', async t => {
  const ctx = harness(t, visible)
  await ctx.login()
  ctx.user.nickname = 'sub2api'
  const filtered = { ...visible, nickname: null }
  assert.deepEqual((await ctx.call('/status')).body.user, filtered)
  assert.deepEqual((await ctx.call('/me')).body, filtered)
  assert.deepEqual((await ctx.call('/me', 'PATCH', { contribute: true })).body, filtered)
  assert.equal((await ctx.call('/me/rank')).body.rank, 2)
})

test('board and overview validate model bounds before scanning and preserve long public names', async t => {
  const rejectScan = () => assert.fail('invalid model name reached the sensitive text scanner')
  for (const name of ['x'.repeat(900000), 'a'.repeat(97), 'not/a/model', 'invalid@model']) {
    const row = { rank: 1, tokens: 2, topModel: name }
    assert.equal(publicBoard({ entries: [row] }, 'today', 1, rejectScan).entries[0].topModel, null)
    assert.deepEqual(publicOverview({ today: { tokens: 1 }, modelShare: [{ name }] }, rejectScan).modelShare, [])
  }
  const ctx = harness(t, visible)
  await ctx.login()
  const accepted = ['claude-3-5-sonnet-20241022-thinking', 'llama-4-maverick-17b-128e-instruct', 'DeepSeek-R1']
  const refused = ['sub2api', 'Sub2API-Test', 'nViDiA', 'openrouter', 'deepseek', 'OpenRouter 1',
    'sk-abc', 'gpt-sk-test', 'ghp_test', 'gho_abc', 'github_pat_secret', 'Bearer mySecret', token]
  const names = [...accepted, ...refused]
  ctx.overrides.set('GET /leaderboard', () => reply({
    entries: names.map((topModel, i) => ({ rank: i + 1, tokens: 1, topModel })),
  }))
  ctx.overrides.set('GET /overview', () => reply({ today: { tokens: 1 }, modelShare: names.map(model => ({ model })) }))
  assert.deepEqual((await ctx.call('/top')).body.entries.map(row => row.topModel), [...accepted, ...refused.map(() => null)])
  assert.deepEqual((await ctx.call('/overview')).body.modelShare.map(row => row.name), accepted)
  ctx.overrides.set('GET /overview', () => failure(503, 'UNAVAILABLE', 'database offline on partition seven'))
  assert.deepEqual((await ctx.call('/overview')).body.error, { code: 'UNAVAILABLE', message: 'Leaderboard unavailable' })
})

test('all delete aliases require the captured session generation even across identical profiles and a delayed request body', async t => {
  const ctx = harness(t, visible)
  const first = await ctx.login()
  assert.equal((await ctx.call('/status')).body.sessionVersion, first)
  const body = Promise.withResolvers()
  const deleting = ctx.api.dispatch({ path: '/delete', method: 'POST', readBody: () => body.promise })
  await ctx.call('/logout', 'POST')
  assert.equal((await ctx.call('/status')).body.sessionVersion, null)
  assertFailure(await ctx.call('/me', 'DELETE', { sessionVersion: first }), 401, 'UNAUTHORIZED')
  ctx.overrides.set('POST /auth/device/poll', () => reply({ status: 'ok', token: 'other-session', user: visible }))
  const second = await ctx.login()
  assert.notEqual(first, second)
  body.resolve({ sessionVersion: first })
  const rejected = await deleting
  assertFailure(rejected, 409, 'CONFLICT')
  assert.match(rejected.body.error.message, /session changed.*No data was deleted/)
  for (const [path, method] of [['/delete', 'POST'], ['/me', 'DELETE'], ['/data', 'DELETE']]) {
    for (const value of [{}, { sessionVersion: first }, { sessionVersion: null }, { sessionVersion: [second] }]) {
      assertFailure(await ctx.call(path, method, value), 409, 'CONFLICT')
    }
    assertFailure(await ctx.call(path + '?sessionVersion=' + first, method), 409, 'CONFLICT')
    assertFailure(await ctx.call(path + '?sessionVersion=' + second, method, { sessionVersion: first }), 400, 'INVALID')
    assertFailure(await ctx.call(path + '?sessionVersion=' + second + '&sessionVersion=' + first, method), 400, 'INVALID')
  }
  assert.equal((await ctx.call('/status')).body.sessionVersion, second)
  await ctx.restart()
  const restored = (await ctx.call('/status')).body.sessionVersion
  assert.notEqual(restored, second)
  assertFailure(await ctx.call('/delete', 'POST', { sessionVersion: second }), 409, 'CONFLICT')
  assert.equal(ctx.calls.some(row => row.route === 'DELETE /me'), false)
  assert.deepEqual(await ctx.call('/data?sessionVersion=' + restored, 'DELETE'), { status: 200, body: { ok: true } })
  assert.deepEqual(ctx.calls.at(-1), { route: 'DELETE /me', search: '', body: undefined, auth: 'Bearer other-session' })
  assert.equal((await ctx.call('/status')).body.sessionVersion, null)
})

test('all upstream 401s invalidate the device or encrypted session, including rank, delete, logout and malformed errors', async t => {
  const ctx = harness(t, visible)
  for (const [remote, local, method, body] of [
    ['POST /auth/device/start', '/auth/start', 'POST'],
    ['POST /auth/device/poll', '/auth/poll'],
    ['GET /me', '/status'],
    ['GET /me', '/me'],
    ['GET /leaderboard', '/top'],
    ['GET /overview', '/overview'],
    ['GET /me/rank', '/me/rank'],
    ['PATCH /me', '/consent', 'POST', visible],
    ['DELETE /me', '/delete', 'POST'],
    ['POST /auth/logout', '/logout', 'POST'],
  ]) {
    if (!remote.startsWith('POST /auth/device')) await ctx.login()
    else if (local === '/auth/poll') await ctx.call('/auth/start', 'POST')
    ctx.overrides.set(remote, () => remote === 'GET /overview' ? new Response('unreadable', { status: 401 })
      : remote === 'GET /me/rank' ? failure(401, 'INVALID', token) : unauthorized())
    assertFailure(await ctx.call(local, method, local === '/delete' ? { sessionVersion: ctx.version } : body), 401, 'UNAUTHORIZED')
    ctx.overrides.delete(remote)
    assert.equal((await ctx.call('/status')).body.signedIn, false)
    assert.equal((await ctx.call('/status')).body.sessionVersion, null)
    assert.equal((await ctx.call('/status')).body.device, null)
    await ctx.restart()
    assertFailure(await ctx.call('/top'), 401, 'UNAUTHORIZED')
  }
})

test('logout failures clear the local session. A failed deletion must never claim success', async t => {
  const ctx = harness(t, visible)
  await ctx.login()
  ctx.overrides.set('POST /auth/logout', () => { throw new Error('transport failure') })
  assertFailure(await ctx.call('/logout', 'POST'), 503, 'UNAVAILABLE')
  await ctx.restart()
  assertFailure(await ctx.call('/me'), 401, 'UNAUTHORIZED')
  await ctx.login()
  ctx.overrides.set('DELETE /me', () => failure(404, 'NOT_FOUND', 'User missing'))
  assertFailure(await ctx.call('/data?sessionVersion=' + ctx.version, 'DELETE'), 404, 'NOT_FOUND')
  ctx.overrides.delete('DELETE /me')
  assert.deepEqual((await ctx.call('/me', 'DELETE', { sessionVersion: ctx.version })).body, { ok: true })
  assert.equal(ctx.calls.at(-1).auth, 'Bearer ' + token)
  await ctx.restart()
  assertFailure(await ctx.call('/overview'), 401, 'UNAUTHORIZED')
})

test('consent revocation, account switch, expiration and deletion invalidate in-flight board reads', async t => {
  const ctx = harness(t, visible)
  for (const action of ['revoke', 'switch', 'expire', 'delete']) {
    ctx.user = { ...visible }
    await ctx.login()
    const started = Promise.withResolvers()
    const wait = Promise.withResolvers()
    ctx.overrides.set('GET /leaderboard', () => { started.resolve(); return wait.promise })
    const reading = ctx.call('/top')
    await started.promise
    if (action === 'revoke') {
      assert.equal((await ctx.call('/consent', 'POST', { contribute: false })).status, 200)
    } else if (action === 'switch') {
      assert.equal((await ctx.call('/logout', 'POST')).status, 200)
      ctx.user = { ...hidden }
      await ctx.login()
    } else if (action === 'expire') {
      ctx.overrides.set('GET /overview', unauthorized)
      assertFailure(await ctx.call('/overview'), 401, 'UNAUTHORIZED')
    } else {
      assert.deepEqual((await ctx.call('/delete', 'POST', { sessionVersion: ctx.version })).body, { ok: true })
    }
    wait.resolve(reply({ entries: [{ rank: 1, nickname: 'old-data', tokens: 4 }] }))
    assertFailure(await reading, 409, 'CONFLICT')
    assert.equal((await ctx.call('/top')).status, ['revoke', 'switch'].includes(action) ? 403 : 401)
    await ctx.call('/logout', 'POST')
  }
})

test('DSH route preserves host admission, normalizes malformed input, and never converts delete 401 to success', async t => {
  const ctx = harness(t, visible)
  const handler = createApiRoutes({ leaderboard: ctx.service })
  async function request(route, method = 'GET', body, origin = 'http://127.0.0.1:18900') {
    const req = Readable.from(body === undefined ? [] : [Buffer.from(body)])
    req.method = method
    req.url = '/api/our-free-model/leaderboard' + route
    req.headers = { host: '127.0.0.1:18900', origin }
    req.socket = { remoteAddress: '127.0.0.1' }
    let response
    await handler(req, {
      writeHead(status, headers) { assert.equal(headers['cache-control'], 'no-store'); response = { status } },
      end(data) { response.body = JSON.parse(data) },
    })
    assert.doesNotMatch(JSON.stringify(response), privatePattern)
    return response
  }
  assert.equal((await request('/auth/start', 'POST', '{}', 'https://example.invalid')).status, 403)
  assert.equal(ctx.calls.length, 0)
  assertFailure(await request('/consent', 'POST', '{"private-login":'), 400, 'INVALID')
  assertFailure(await request('/top'), 401, 'UNAUTHORIZED')
  assert.equal((await request('/auth/start', 'POST', '{}')).body.userCode, device.userCode)
  const poll = (await request('/auth/poll')).body
  const { sessionVersion } = poll
  assert.deepEqual(poll, { status: 'ok', user: visible, sessionVersion })
  assert.equal((await request('/status')).body.sessionVersion, sessionVersion)
  assert.deepEqual((await request('/status')).body.user, visible)
  assert.deepEqual((await request('/top?period=yesterday')).body.entries, [])
  assert.equal((await request('/me/rank?period=month')).body.rank, 2)
  assert.equal((await request('/overview')).body.today.tokens, 10)
  assert.deepEqual((await request('/consent', 'POST', '{"contribute":false}')).body.user, { ...hidden, nickname: visible.nickname })
  assertFailure(await request('/overview'), 403, 'FORBIDDEN')
  ctx.overrides.set('DELETE /me', unauthorized)
  assertFailure(await request('/delete', 'POST', '{}'), 409, 'CONFLICT')
  assertFailure(await request('/delete', 'POST', JSON.stringify({ sessionVersion })), 401, 'UNAUTHORIZED')
  assertFailure(await request('/me/rank'), 401, 'UNAUTHORIZED')
  assert.equal((await request('/status')).body.signedIn, false)
})

test('unknown and malformed responses fail closed. A failed poll never echoes its secret', async t => {
  const ctx = harness(t, visible)
  assertFailure(await createLeaderboardApi(undefined).dispatch({ path: '/status' }), 503, 'UNAVAILABLE')
  assertFailure(await ctx.call('/not-a-route'), 404, 'NOT_FOUND')
  ctx.overrides.set('POST /auth/device/poll', () => failure(400, 'INVALID', deviceCode))
  await ctx.call('/auth/start', 'POST')
  assertFailure(await ctx.call('/auth/poll'), 400, 'INVALID')
  await ctx.call('/auth/cancel', 'POST')
  ctx.overrides.clear()
  await ctx.login()
  for (const payload of [new Response('bad'), reply({ entries: [], kind: 'other' }), failure(500, 'NETWORK_ERROR', token)]) {
    ctx.overrides.set('GET /leaderboard', () => payload)
    assertFailure(await ctx.call('/top'), 503, 'UNAVAILABLE')
  }
  ctx.overrides.set('GET /leaderboard', () => reply({ error: { code: 'RATE_LIMITED', message: 'Wait', retryAfter: 6 } }, 429))
  assert.deepEqual((await ctx.call('/top')).body, { error: { code: 'RATE_LIMITED', message: 'Wait', retryAfter: 6 } })
  ctx.overrides.set('GET /leaderboard', () => reply({ error: { code: 'UNAUTHORIZED', message: 'Expired' } }))
  assertFailure(await ctx.call('/top'), 401, 'UNAUTHORIZED')
  assert.equal((await ctx.call('/status')).body.signedIn, false)
})
