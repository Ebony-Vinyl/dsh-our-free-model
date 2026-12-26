import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { personalStats } from '../src/leaderboard/collect.mjs'
import { createLeaderboard } from '../src/leaderboard/service.mjs'
import { STATS_INITIAL, recordUsage } from '../src/store.js'

class FakeStats {
  constructor(value = structuredClone(STATS_INITIAL)) { this.value = value }
  edit(mutate) { this.value = mutate(structuredClone(this.value)); return this.value }
  get() { return this.value }
}

const ts = Date.parse('2026-12-27T04:00:00Z')
const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-leaderboard-'))

function use(stats, model = 'z-ai/glm-5.3', channel = 'eac', provider = 'zai', at = ts) {
  recordUsage(stats, {
    at, model, channel, provider, ok: true, input: 100, output: 200, origin: 'harness',
    accountRef: { packageId: 'pkg', providerId: provider, accountId: 'acct' },
  })
}

const tests = []
const test = (name, run) => tests.push({ name, run })

test('recordUsage keeps the existing local ledger only', () => {
  const stats = new FakeStats()
  use(stats)
  assert.equal(stats.value.days['2026-12-27'].models['z-ai/glm-5.3'].calls, 1)
  assert.equal('daysUtc8' in stats.value, false)
})

test('personalStats is computed locally and never uploaded', () => {
  const stats = new FakeStats()
  use(stats, 'z-ai/glm-5.3', 'eac', 'zai', Date.parse('2026-12-26T17:00:00Z'))
  use(stats, 'openai/gpt-oss-20b', 'free', 'anonymous', Date.parse('2026-12-27T03:00:00Z'))
  const value = personalStats(stats.value, ts)
  assert.equal(value.totals.today.tokens, 600)
  assert.equal(value.totals.all.tokens, 600)
  assert.equal(value.days.length, 30)
  assert.equal(value.models.length, 2)
  assert.equal(value.channels.length, 1)
  assert.equal(value.channels[0].name, 'unknown')
  assert.equal(value.success.rate, 1)
})

test('service login, consent, reads and delete never upload usage', async () => {
  const stats = new FakeStats()
  let profile = { contribute: false, public: false, nickname: null }
  const calls = []
  const fetch = async (url, init) => {
    calls.push({ url: String(url), method: init.method, body: init.body ? JSON.parse(init.body) : undefined })
    const pathname = new URL(String(url)).pathname
    const reply = (status, body) => ({
      ok: status >= 200 && status < 300, status,
      text: async () => body === undefined ? '' : JSON.stringify(body),
    })
    if (pathname.endsWith('/v1/auth/device/start')) return reply(200, { deviceCode: 'dev', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', expiresIn: 900, interval: 5 })
    if (pathname.endsWith('/v1/auth/device/poll')) return reply(200, { status: 'ok', token: 'session-token', user: profile })
    if (pathname.endsWith('/v1/me') && init.method === 'PATCH') {
      profile = { ...profile, ...JSON.parse(init.body) }
      return reply(200, { user: profile })
    }
    if (pathname.endsWith('/v1/me') && init.method === 'DELETE') return reply(204, undefined)
    if (pathname.endsWith('/v1/overview')) return reply(200, { today: { tokens: 1 } })
    if (pathname.endsWith('/v1/leaderboard')) return reply(200, { entries: [] })
    if (pathname.endsWith('/v1/me/rank')) return reply(200, { public: true, rank: 3, participants: 10 })
    return reply(404, { error: { code: 'NOT_FOUND', message: 'not found' } })
  }
  const service = createLeaderboard({ dataDir, stats, fetch, endpoint: 'http://127.0.0.1:4320/leaderboard', now: () => ts })
  const started = await service.startLogin()
  assert.equal(started.userCode, 'ABCD-1234')
  assert.equal((await service.status()).device.deviceCode, undefined)
  assert.deepEqual(await service.pollLogin(), { status: 'ok', user: profile })
  await assert.rejects(() => service.updateConsent({ public: true, nickname: 'night-owl' }), { code: 'LEADERBOARD_PUBLIC_REQUIRES_CONTRIBUTE' })
  await service.updateConsent({ contribute: true, public: true, nickname: 'night-owl' })
  use(stats)
  const personal = await service.personal({ period: 'all' })
  assert.equal(personal.public, true)
  assert.equal(personal.rank, 3)
  assert.equal(personal.personal.totals.all.tokens, 300)
  assert.equal((await service.overview()).today.tokens, 1)
  assert.equal((await service.top('week')).entries.length, 0)
  assert.equal(calls.some(call => call.url.includes('/v1/contributions')), false)
  await service.deleteData()
  assert.equal((await service.status()).signedIn, false)
  assert.equal(calls.some(call => call.url.endsWith('/v1/me') && call.method === 'DELETE'), true)
  service.dispose()
})

test('offline public read returns the last good value as stale', async () => {
  let down = false
  let value = { today: { tokens: 10 } }
  const fetch = async () => {
    if (down) throw new TypeError('fetch failed')
    return { ok: true, status: 200, text: async () => JSON.stringify(value) }
  }
  let clock = ts
  const service = createLeaderboard({ dataDir: path.join(dataDir, 'offline'), stats: new FakeStats(), fetch, now: () => clock, endpoint: 'http://127.0.0.1:4320/leaderboard' })
  assert.equal((await service.overview()).stale, false)
  down = true
  clock += 31_000
  const stale = await service.overview()
  assert.equal(stale.stale, true)
  assert.equal(stale.today.tokens, 10)
  value = { today: { tokens: 20 } }
  down = false
  clock += 31_000
  assert.equal((await service.overview()).today.tokens, 20)
  service.dispose()
})

let failed = 0
for (const { name, run } of tests) {
  try {
    await run()
    console.log(`ok - ${name}`)
  } catch (error) {
    failed += 1
    console.error(`not ok - ${name}`)
    console.error(error)
  }
}
fs.rmSync(dataDir, { recursive: true, force: true })
if (failed > 0) process.exitCode = 1
