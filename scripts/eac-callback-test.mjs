import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createAuthGate } from '../worker/auth-github.mjs'
import { OAuthGovernor } from '../worker/oauth-governor.mjs'

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-callback-'))
const storePath = path.join(dir, 'users.json')
const env = { MOUNT_PREFIX: '/eac', GITHUB_CLIENT_ID: 'fixture', GITHUB_CLIENT_SECRET: 'fixture-secret',
  USER_STORE_KEY: crypto.randomBytes(32).toString('hex'), REQUIRE_USER_TOKEN: '1' }
let clock = Math.floor(Date.now() / 1000) * 1000
const now = () => clock
const log = []
let exchange, readUser, readStar, gate
const calls = { exchange: 0, user: 0, star: 0 }
const ordinaryExchange = () => Response.json({ access_token: 'fixture-private-access' })
const ordinaryUser = () => Response.json({ id: 24, login: 'test-account' })
const ordinaryStar = () => new Response(null, { status: 204 })
function resetGithub() {
  exchange = ordinaryExchange
  readUser = ordinaryUser
  readStar = ordinaryStar
  calls.exchange = calls.user = calls.star = 0
}
async function github(input, init) {
  const url = new URL(input)
  if (url.pathname === '/login/oauth/access_token') { calls.exchange++; return exchange(init) }
  assert.equal(init.headers.authorization, 'Bearer fixture-private-access')
  if (url.pathname === '/user') { calls.user++; return readUser() }
  assert.match(url.pathname, /^\/user\/starred\//)
  calls.star++
  return readStar()
}
function boot() {
  gate = createAuthGate(env, { now, storePath, fetchImpl: github, log: line => log.push(JSON.parse(line)),
    oauthGovernor: new OAuthGovernor({ now, spacingMs: 0, refreshSpacingMs: 0 }) })
}
resetGithub()
boot()
const server = http.createServer((req, res) => gate.handle(req, res, new URL(req.url, 'http://localhost')))
await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
const base = `http://127.0.0.1:${server.address().port}/eac/auth`
async function login() {
  const link = crypto.randomBytes(24).toString('hex')
  const code = crypto.randomUUID()
  const start = await fetch(`${base}/github/start?link=${link}`, { redirect: 'manual' })
  assert.equal(start.status, 302)
  const state = new URL(start.headers.get('location')).searchParams.get('state')
  return { link, code, state, callback: `${base}/github/callback?code=${code}&state=${encodeURIComponent(state)}` }
}
async function failure(response, request, status, instruction) {
  const body = await response.text()
  const reference = response.headers.get('x-ofm-request-id')
  assert.equal(response.status, status)
  assert.match(reference, /^EAC-[0-9a-f]{16}$/)
  assert.ok(body.includes(reference) && body.includes(instruction))
  for (const value of [request.code, request.state, request.link, env.GITHUB_CLIENT_SECRET, 'fixture-private-access']) {
    assert.ok(!body.includes(value))
    assert.ok(!JSON.stringify(log).includes(value))
  }
  assert.ok(log.some(row => row.reference === reference))
  return reference
}
try {
  const lost = await login()
  let release
  const hold = new Promise(resolve => { release = resolve })
  let entered
  const dispatched = new Promise(resolve => { entered = resolve })
  exchange = async () => { entered(); await hold; throw new Error('fixture-private-access') }
  const first = fetch(lost.callback)
  await dispatched
  const duplicate = fetch(lost.callback)
  release()
  const lostResponse = await first
  assert.equal(calls.exchange, 1, 'a lost response must never replay the one-time POST')
  const ref = await failure(lostResponse, lost, 502, '重新发起')
  assert.equal(await failure(await duplicate, lost, 502, '重新发起'), ref)
  gate.close(); boot()
  assert.equal(await failure(await fetch(lost.callback), lost, 502, '重新发起'), ref)
  assert.equal(calls.exchange, 1)
  assert.ok(!fs.readFileSync(storePath, 'utf8').includes(lost.code))
  assert.equal((await (await fetch(`${base}/poll?link=${lost.link}&retain=1`)).json()).status, 'expired')
  console.log('ok  OAuth: ambiguous POST is sent once across concurrent callbacks, refresh and restart')

  for (const stage of ['user', 'star']) {
    resetGithub()
    const limited = await login()
    const before = clock
    const throttle = () => new Response(null, { status: stage === 'user' ? 429 : 403, headers: {
      'retry-after': '3', 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String((before + 12_000) / 1000),
    } })
    if (stage === 'user') readUser = throttle
    else readStar = throttle
    const response = await fetch(limited.callback)
    assert.equal(response.headers.get('retry-after'), '12')
    const rateRef = await failure(response, limited, 503, '刷新本页')
    const count = { ...calls }
    assert.ok(!fs.readFileSync(storePath, 'utf8').includes('fixture-private-access'))
    gate.close(); boot()
    clock += 11_000
    const early = await fetch(limited.callback)
    assert.equal(early.headers.get('retry-after'), '1')
    assert.equal(await failure(early, limited, 503, '刷新本页'), rateRef)
    assert.deepEqual(calls, count)
    clock += 1000
    readUser = ordinaryUser
    readStar = ordinaryStar
    const resumed = await fetch(limited.callback)
    assert.equal(resumed.status, 200)
    const polled = await (await fetch(`${base}/poll?link=${limited.link}&retain=1`)).json()
    assert.equal(polled.status, 'ok')
    assert.equal(gate.check(polled.token).ok, true)
    assert.equal(calls.exchange, 1)
    assert.equal(calls.user, stage === 'user' ? 2 : 1)
    await fetch(`${base}/ack?link=${limited.link}`, { method: 'POST', headers: { 'x-ofm-user': polled.token } })
    assert.equal((await fetch(limited.callback)).status, 200)
    assert.equal(calls.exchange, 1)
  }
  console.log('ok  OAuth: rate-limited user/Star GETs resume after reset across a restart without replaying the exchange')

  resetGithub()
  readUser = () => new Response(null, { status: 403 })
  const denied = await login()
  const permission = await fetch(denied.callback)
  assert.equal(permission.headers.get('retry-after'), null)
  await failure(permission, denied, 502, '重新发起')
  await failure(await fetch(denied.callback), denied, 502, '重新发起')
  assert.deepEqual(calls, { exchange: 1, user: 1, star: 0 })
  resetGithub()
  const dated = await login()
  readUser = () => new Response(null, { status: 429, headers: { 'retry-after': new Date(clock + 7000).toUTCString() } })
  const dateResponse = await fetch(dated.callback)
  assert.equal(dateResponse.headers.get('retry-after'), '7')
  await failure(dateResponse, dated, 503, '刷新本页')
  console.log('ok  OAuth: ordinary 403 requires a new login; HTTP-date Retry-After is honored')

  resetGithub()
  const spent = await login()
  exchange = () => new Response(null, { status: 429, headers: { 'retry-after': '75' } })
  const postLimit = await fetch(spent.callback)
  assert.equal(postLimit.headers.get('retry-after'), '75')
  await failure(postLimit, spent, 503, '重新发起')
  const queued = await login()
  await failure(await fetch(queued.callback), queued, 503, '刷新本页')
  assert.equal(calls.exchange, 1, 'a queued exchange has not been sent')
  clock += 75_000
  exchange = ordinaryExchange
  await failure(await fetch(spent.callback), spent, 502, '重新发起')
  assert.equal((await fetch(queued.callback)).status, 200)
  assert.equal(calls.exchange, 2, 'only the previously unsent code can be exchanged')
  console.log('ok  OAuth: throttling before dispatch permits retry; a throttled POST requires a fresh code')
} finally {
  gate.close()
  await new Promise(resolve => server.close(resolve))
  fs.rmSync(dir, { recursive: true, force: true })
}
