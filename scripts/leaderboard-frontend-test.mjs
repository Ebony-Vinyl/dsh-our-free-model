/**
 * The leaderboard page on both hosts, offline.
 *
 * The page state lives in src/leaderboard-session.js. It is driven here with a
 * scripted host, then against the real local bridge with a fake remote, and
 * finally through the built plugin page. Browser checks of both hosts are in
 * leaderboard-ui-test.mjs.
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import test from 'node:test'
import vm from 'node:vm'
import { createLeaderboardApi } from '../src/leaderboard/api.mjs'
import { nicknameIssue as serviceNicknameIssue } from '../src/leaderboard/dimensions.mjs'
import { createLeaderboard } from '../src/leaderboard/service.mjs'
import { LEADERBOARD_PERIODS, createLeaderboardSession, leaderboardNicknameIssue } from '../src/leaderboard-session.js'
import { DICT } from '../packages/standalone/frontend/i18n.mjs'
import { seriesGeometry, sharePercent } from '../packages/standalone/frontend/leaderboard-data.mjs'
import { managementTransport } from '../packages/standalone/frontend/management-transport.ts'

const read = file => fs.readFileSync(new URL(`../${file}`, import.meta.url), 'utf8')
const settle = async () => { for (let turn = 0; turn < 6; turn += 1) await new Promise(resolve => setImmediate(resolve)) }

function clock() {
  let at = 1_800_000_000_000
  let id = 0
  const timers = new Map()
  return {
    now: () => at,
    setTimer(run, delay) { timers.set(++id, { run, due: at + delay }); return id },
    clearTimer(timer) { timers.delete(timer) },
    pending: () => timers.size,
    async advance(seconds) {
      const end = at + seconds * 1000
      for (;;) {
        const next = [...timers].filter(([, timer]) => timer.due <= end).sort((a, b) => a[1].due - b[1].due)[0]
        if (!next) break
        timers.delete(next[0])
        at = Math.max(at, next[1].due)
        next[1].run()
        await settle()
      }
      at = end
      await settle()
    },
  }
}

const failure = (status, code, message = '', retryAfter) => Object.assign(new Error(message), { status, code, ...retryAfter === undefined ? {} : { retryAfter } })
const user = { contribute: true, public: true, nickname: 'night-owl' }
const hidden = { contribute: false, public: false, nickname: null }
const device = { userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', expiresAt: 1_800_000_900_000, expiresIn: 900, interval: 5 }
const signedOut = { configured: true, signedIn: false, user: null, device: null, source: 'eac' }
const signedIn = value => ({ ...signedOut, signedIn: true, user: value })
const board = name => ({ period: 'today', kind: 'users', generatedAt: null, entries: [{ rank: 1, nickname: name, tokens: 5, requests: 0, topModel: null, topChannel: null, trend: null }] })
const overview = {
  generatedAt: '2026-12-28T00:00:00.000Z', today: { tokens: 1200, publicContributors: null, anonymousContributors: 3 },
  trend7d: [{ day: '2026-12-27', tokens: null }, { day: '2026-12-28', tokens: 1200 }], growth30d: [],
  modelShare: [{ name: 'model-a', tokens: null, share: null }, { name: 'model-b', tokens: 1200, share: .42 }], channelShare: [], split: { input: null, output: null },
}
const rank = { public: true, rank: 7, tokens: 5, requests: 0, participants: 9 }

/** `routes` maps a path to a value, an Error, or a function returning either. */
function scripted(routes, time = clock()) {
  const calls = []
  const session = createLeaderboardSession({
    ...time,
    call(route, body, { signal }) {
      calls.push(body === undefined ? route : `POST ${route} ${JSON.stringify(body)}`)
      const key = route.split('?')[0]
      if (!(key in routes)) throw new Error(`unexpected request: ${route}`)
      const reply = typeof routes[key] === 'function' ? routes[key](body, route) : routes[key]
      return new Promise((resolve, reject) => {
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        Promise.resolve(reply).then(value => value instanceof Error ? reject(value) : resolve(structuredClone(value)), reject)
      })
    },
  })
  return { session, routes, calls, time, state: session.getState, take: () => calls.splice(0) }
}
const data = { '/overview': overview, '/top': board('a'), '/me/rank': rank }
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
const empty = state => [state.top, state.rank, state.overview].every(part => part.data === null && !part.loading && part.error === null)

test('signed-out and non-contributing users never cause a restricted request', async () => {
  for (const [status, view] of [[signedOut, 'signed-out'], [signedIn(hidden), 'idle']]) {
    const page = scripted({ '/status': status })
    page.session.open()
    await settle()
    page.session.setPeriod('week')
    await page.session.refresh()
    assert.equal(page.state().view, view)
    assert.deepEqual(page.calls, ['/status', '/status'])
    assert.ok(empty(page.state()))
  }
})

test('a contributor loads three reads once, and a period change reloads only board and rank', async () => {
  const page = scripted({ '/status': signedIn(user), ...data })
  page.session.open()
  await settle()
  assert.deepEqual(page.take().sort(), ['/me/rank?period=today', '/overview', '/status', '/top?period=today&kind=users&limit=100'])
  await page.time.advance(3600)
  assert.deepEqual(page.calls, [], 'the page does not poll for data')
  page.session.setPeriod('month')
  await settle()
  assert.deepEqual(page.take().sort(), ['/me/rank?period=month', '/top?period=month&kind=users&limit=100'])
  page.session.setPeriod('month')
  page.session.setPeriod('models')
  await settle()
  assert.deepEqual(page.calls, [])
  page.session.close()
  page.session.open()
  await settle()
  assert.equal(page.take().length, 4, 'returning to the page reads again')
})

test('a late answer for the previous period is ignored', async () => {
  const slow = deferred()
  const page = scripted({ '/status': signedIn(user), ...data, '/top': (_, route) => route.includes('today') ? slow.promise : board('week') })
  page.session.open()
  await settle()
  page.session.setPeriod('week')
  slow.resolve(board('today'))
  await settle()
  assert.equal(page.state().top.data.entries[0].nickname, 'week')
})

test('a leaderboard 401 clears everything and returns to sign-in', async () => {
  const page = scripted({ '/status': signedIn(user), ...data })
  page.session.open()
  await settle()
  assert.equal(page.state().view, 'active')
  const slow = deferred()
  Object.assign(page.routes, { '/me/rank': failure(401, 'UNAUTHORIZED'), '/top': slow.promise })
  page.session.setPeriod('week')
  await settle()
  slow.resolve(board('late'))
  await settle()
  assert.equal(page.state().view, 'signed-out')
  assert.equal(page.state().notice, 'expired')
  assert.ok(empty(page.state()))
})

test('a host 401 without a leaderboard code leaves the leaderboard session alone', async () => {
  const page = scripted({ '/status': signedIn(user), ...data, '/top': Object.assign(new Error('unauthorized'), { status: 401 }) })
  page.session.open()
  await settle()
  assert.equal(page.state().view, 'active')
  assert.equal(page.state().top.error.kind, 'unknown')
})

test('a 403 clears data, keeps the sign-in and re-reads the status once', async () => {
  let status = signedIn(user)
  const page = scripted({ '/status': () => status, ...data })
  page.session.open()
  await settle()
  page.take()
  page.routes['/top'] = failure(403, 'FORBIDDEN', 'Contribution is required')
  status = signedIn(hidden)
  page.session.setPeriod('week')
  await settle()
  assert.equal(page.state().view, 'idle')
  assert.ok(empty(page.state()))
  assert.equal(page.take().filter(call => call === '/status').length, 1)
  // A host that keeps answering "contributing" and then 403 must not loop.
  status = signedIn(user)
  await page.session.refresh()
  assert.equal(page.calls.filter(call => call === '/status').length, 2)
  assert.equal(page.state().view, 'idle')
})

test('a 409 during a read is retried once through the status', async () => {
  const page = scripted({ '/status': signedIn(user), ...data, '/top': failure(409, 'CONFLICT') })
  page.session.open()
  await settle()
  assert.equal(page.calls.filter(call => call === '/status').length, 2)
  assert.equal(page.state().top.error.kind, 'conflict')
  assert.equal(page.state().view, 'active')
})

test('an unreachable service offers a retry, and 429 carries its countdown', async () => {
  const page = scripted({ '/status': failure(503, 'UNAVAILABLE'), ...data })
  page.session.open()
  await settle()
  assert.equal(page.state().view, 'unavailable')
  page.routes['/status'] = signedIn(user)
  page.routes['/top'] = failure(429, 'RATE_LIMITED', '', 60)
  page.routes['/me/rank'] = failure(429, 'RATE_LIMITED')
  await page.session.refresh()
  assert.equal(page.state().top.error.retryAt, page.time.now() + 60_000)
  assert.equal(page.state().rank.error.retryAt, null, 'no hint means a manual retry')
})

async function waiting(poll) {
  const page = scripted({ '/status': signedOut, '/auth/start': device, '/auth/cancel': { ok: true }, '/auth/poll': poll, ...data })
  page.session.open()
  await settle()
  await page.session.startLogin()
  assert.equal(page.state().login.phase, 'waiting')
  page.take()
  return page
}
const polls = page => page.take().filter(call => call === '/auth/poll').length

test('polling follows the latest interval, including slow_down', async () => {
  let answer = { status: 'pending', interval: 5 }
  const page = await waiting(() => answer)
  await page.time.advance(4)
  assert.equal(polls(page), 0)
  answer = { status: 'pending', interval: 10 }
  await page.time.advance(1)
  assert.equal(polls(page), 1)
  await page.time.advance(9)
  assert.equal(polls(page), 0, 'slow_down stretches the next wait')
  answer = { status: 'ok', user }
  await page.time.advance(1)
  assert.deepEqual(page.take().sort(), ['/auth/poll', '/me/rank?period=today', '/overview', '/top?period=today&kind=users&limit=100'])
  assert.equal(page.state().view, 'active')
  assert.equal(page.state().notice, 'signedIn')
  assert.equal(page.time.pending(), 0)
})

test('polling backs off on 503 and timeouts, and waits out a 429', async () => {
  let answer = failure(503, 'UNAVAILABLE')
  const page = await waiting(() => answer)
  await page.time.advance(5)
  assert.equal(polls(page), 1)
  assert.equal(page.state().login.phase, 'waiting')
  await page.time.advance(9)
  assert.equal(polls(page), 0)
  answer = Object.assign(new Error('late'), { name: 'TimeoutError' })
  await page.time.advance(1)
  assert.equal(polls(page), 1)
  await page.time.advance(19)
  assert.equal(polls(page), 0)
  answer = failure(429, 'RATE_LIMITED', '', 45)
  await page.time.advance(1)
  assert.equal(polls(page), 1)
  assert.equal(page.state().login.retryAt, page.time.now() + 45_000)
  page.session.visible()
  await page.time.advance(44)
  assert.equal(polls(page), 0, 'returning to the window respects the limit')
  answer = { status: 'pending', interval: 5 }
  await page.time.advance(1)
  assert.equal(polls(page), 1)
  assert.equal(page.state().login.error, null)
})

test('returning from GitHub checks at once without pushing the next turn back', async () => {
  const page = await waiting({ status: 'pending', interval: 5 })
  await page.time.advance(2)
  page.session.visible()
  await settle()
  assert.equal(polls(page), 1)
  await page.time.advance(3)
  assert.equal(polls(page), 1)
})

test('polling stops on expiry, refusal, terminal errors and cancellation', async () => {
  const expired = await waiting({ status: 'pending', interval: 600 })
  await expired.time.advance(901)
  assert.equal(expired.state().login.phase, 'expired')
  assert.equal(expired.time.pending(), 0)

  const denied = await waiting({ status: 'denied' })
  await denied.time.advance(5)
  assert.equal(denied.state().login.phase, 'denied')

  const refused = await waiting(failure(400, 'INVALID'))
  await refused.time.advance(5)
  assert.equal(refused.state().login.phase, 'failed')
  assert.ok(refused.take().includes('POST /auth/cancel {}'), 'the host flow is released')
  assert.equal(refused.time.pending(), 0)

  const answer = deferred()
  const cancelled = await waiting(answer.promise)
  await cancelled.time.advance(5)
  await cancelled.session.cancelLogin()
  answer.resolve({ status: 'ok', user })
  await settle()
  assert.equal(cancelled.state().view, 'signed-out', 'a late success cannot restore a cancelled login')
  assert.equal(cancelled.state().login.phase, 'idle')
})

test('leaving the page pauses polling and returning resumes the same code', async () => {
  const page = await waiting({ status: 'pending', interval: 5 })
  page.session.close()
  await page.time.advance(60)
  assert.equal(polls(page), 0)
  page.routes['/status'] = { ...signedOut, device }
  page.session.open()
  await settle()
  await page.time.advance(1)
  assert.equal(page.state().login.device.userCode, device.userCode)
  assert.equal(polls(page), 1)
})

test('a 409 on start shows the flow that is already waiting', async () => {
  const page = scripted({ '/status': signedOut, '/auth/start': failure(409, 'CONFLICT') })
  page.session.open()
  await settle()
  page.routes['/status'] = { ...signedOut, device }
  await page.session.startLogin()
  assert.equal(page.state().login.phase, 'waiting')
  assert.equal(page.state().login.device.userCode, device.userCode)
})

async function contributing(extra = {}) {
  const page = scripted({ '/status': signedIn(user), ...data, ...extra })
  page.session.open()
  await settle()
  page.take()
  return page
}

test('contribute sends only its own switch and opting out clears the page', async () => {
  const page = await contributing({ '/consent': body => ({ user: { ...user, ...body, public: false } }) })
  await page.session.setContribute(false)
  await settle()
  assert.deepEqual(page.take(), ['POST /consent {"contribute":false}'])
  assert.equal(page.state().view, 'idle')
  assert.equal(page.state().notice, 'contributeOff')
  assert.ok(empty(page.state()))
  await page.session.setContribute(true)
  await settle()
  assert.equal(page.state().notice, 'contributeOn')
  assert.equal(page.take().length, 4)
})

test('going public needs participation and a valid nickname', async () => {
  const page = await contributing({ '/status': signedIn({ ...user, public: false, nickname: null }), '/consent': body => ({ user: { ...user, ...body } }) })
  for (const draft of ['', 'a', ' owl', 'admin', 'a@b']) assert.equal(await page.session.setPublic(true, draft), false)
  assert.equal(await page.session.saveNickname('Root'), false)
  assert.deepEqual(page.take(), [])
  assert.equal(await page.session.setPublic(true, 'owl'), true)
  assert.equal(page.take()[0], 'POST /consent {"public":true,"nickname":"owl"}')
  await settle()
  assert.equal(await page.session.saveNickname(''), false, 'a public profile keeps its nickname')
  await page.session.setPublic(false, 'x')
  assert.ok(page.calls.includes('POST /consent {"public":false}'))
})

test('a refused setting keeps the service wording and the known profile', async () => {
  const page = await contributing({ '/consent': failure(400, 'INVALID', 'reserved nickname') })
  assert.equal(await page.session.saveNickname('owl2'), false)
  assert.deepEqual([page.state().actionError.action, page.state().actionError.failure.message], ['nickname', 'reserved nickname'])
  assert.equal(page.state().user.nickname, 'night-owl')
  assert.equal(page.state().view, 'active')
})

test('sign-out always clears the page and says when the server did not confirm', async () => {
  const page = await contributing({ '/logout': { ok: true } })
  const done = page.session.logout()
  assert.equal(page.state().view, 'signed-out')
  assert.ok(empty(page.state()))
  await done
  assert.equal(page.state().notice, 'loggedOut')

  const offline = await contributing({ '/logout': failure(503, 'UNAVAILABLE') })
  offline.routes['/status'] = signedOut
  await offline.session.logout()
  assert.equal(offline.state().view, 'signed-out')
  assert.equal(offline.state().notice, 'logoutUnconfirmed')

  const stuck = await contributing({ '/logout': new Error('network') })
  await stuck.session.logout()
  assert.equal(stuck.state().view, 'active')
  assert.deepEqual([stuck.state().notice, stuck.state().actionError.action], ['', 'logout'])
})

test('only a confirmed deletion is reported as deleted', async () => {
  const page = await contributing({ '/delete': { ok: true } })
  assert.equal(await page.session.deleteAccount(), true)
  assert.equal(page.state().notice, 'deleted')
  assert.equal(page.state().view, 'signed-out')
  assert.ok(empty(page.state()))

  const expired = await contributing({ '/delete': failure(401, 'UNAUTHORIZED') })
  assert.equal(await expired.session.deleteAccount(), false)
  assert.equal(expired.state().notice, 'deleteUnconfirmed')

  for (const error of [failure(404, 'NOT_FOUND'), failure(409, 'CONFLICT'), failure(429, 'RATE_LIMITED', '', 9), failure(503, 'UNAVAILABLE'), Object.assign(new Error('late'), { name: 'TimeoutError' })]) {
    const failed = await contributing({ '/delete': error })
    assert.equal(await failed.session.deleteAccount(), false)
    assert.equal(failed.state().actionError.action, 'delete')
    assert.equal(failed.state().notice, '')
    assert.equal(failed.state().view, 'active')
  }
})

test('nickname rules match the service', () => {
  const samples = ['', 'a', 'ab', '夜猫', '🦉', '🦉🦉', '🦉'.repeat(24), '🦉'.repeat(25), 'x'.repeat(24), 'x'.repeat(25), ' ab', 'ab ', 'a b', '\u3000ab',
    'a\tb', 'a\u0085b', 'a\u007fb', 'a@b', 'x://y', 'WWW.x', 'awww.b', 'admin', 'Administrator', 'MODERATOR', 'official', 'system', 'support', 'OFM', 'root', 'staff', 'staff2']
  for (const sample of samples) assert.equal(leaderboardNicknameIssue(sample) === null, serviceNicknameIssue(sample) === null, JSON.stringify(sample))
  assert.equal(leaderboardNicknameIssue('🦉'), 'short')
  assert.equal(leaderboardNicknameIssue('🦉'.repeat(24)), null)
  assert.equal(leaderboardNicknameIssue('Staff'), 'reserved')
})

test('the page works against the real local bridge', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-leaderboard-page-'))
  const time = clock()
  let profile = { ...hidden }
  let deletion = 503
  const remote = []
  const leaderboard = createLeaderboard({
    dataDir, now: time.now, endpoint: 'http://127.0.0.1:4320/leaderboard',
    async fetch(url, init) {
      const route = `${init.method} ${url.pathname.slice('/leaderboard/v1'.length)}`
      remote.push(route)
      if (route === 'POST /auth/device/start') return Response.json({ deviceCode: 'private-device-code', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', expiresIn: 900, interval: 5 })
      if (route === 'POST /auth/device/poll') return Response.json(remote.filter(entry => entry === route).length === 1 ? { status: 'slow_down' } : { status: 'ok', token: 'session-secret-fixture', user: profile })
      if (route === 'PATCH /me') profile = { ...profile, ...JSON.parse(init.body) }
      if (route.endsWith(' /me') && init.method !== 'DELETE') return Response.json(profile)
      if (route === 'GET /leaderboard') return Response.json({ period: 'today', kind: 'users', entries: [{ rank: 1, nickname: 'night-owl', tokens: 9 }] })
      if (route === 'GET /me/rank') return Response.json({ public: true, rank: 1, tokens: 9, requests: 0, participants: 1 })
      if (route === 'GET /overview') return Response.json({ today: { tokens: 9 } })
      return deletion === 204 ? new Response(null, { status: 204 }) : Response.json({ error: { code: 'UNAVAILABLE', message: 'down' } }, { status: deletion })
    },
  })
  // Close the credential store before its directory goes away.
  t.after(async () => { await leaderboard.dispose(); fs.rmSync(dataDir, { recursive: true, force: true }) })
  const api = createLeaderboardApi(leaderboard)
  const seen = []
  const session = createLeaderboardSession({
    ...time,
    async call(route, body) {
      const url = new URL(route, 'http://host')
      const reply = await api.dispatch({ method: body === undefined ? 'GET' : 'POST', path: url.pathname, query: url.searchParams, body })
      seen.push(JSON.stringify(reply.body))
      if (reply.status !== 200) throw failure(reply.status, reply.body.error.code, reply.body.error.message, reply.body.error.retryAfter)
      return reply.body
    },
  })
  const until = async (label, ready) => { for (let turn = 0; turn < 200 && !ready(); turn += 1) await new Promise(resolve => setTimeout(resolve, 5)); assert.ok(ready(), label) }
  const state = session.getState
  session.open()
  await until('signed out', () => state().view === 'signed-out')
  await session.startLogin()
  await time.advance(5)
  await until('slow_down answered', () => time.pending() === 1 && remote.includes('POST /auth/device/poll'))
  await time.advance(9)
  assert.equal(state().view, 'signed-out')
  await time.advance(1)
  await until('signed in', () => state().view === 'idle')
  assert.equal(remote.some(route => /leaderboard|rank|overview/.test(route)), false)
  await session.setContribute(true)
  await until('board loaded', () => state().top.data !== null && state().rank.data !== null && state().overview.data !== null)
  assert.deepEqual(state().rank.data, { public: false })
  assert.equal(state().overview.data.split.input, null)
  assert.equal(await session.saveNickname('夜猫🦉'), true)
  assert.equal(await session.setPublic(true), true)
  await until('rank loaded', () => state().rank.data?.public === true)
  assert.equal(await session.deleteAccount(), false)
  assert.equal(state().view, 'active')
  deletion = 204
  assert.equal(await session.deleteAccount(), true)
  assert.equal(state().view, 'signed-out')
  assert.doesNotMatch(seen.join(), /private-device-code|session-secret-fixture|127\.0\.0\.1/)
})

test('only a console 401 signs the desktop console out, and retryAfter survives', async () => {
  const t = Object.assign(key => key, { format: key => key })
  const send = async (status, body) => {
    let signedOutCount = 0
    const error = await managementTransport('/api/management/leaderboard/top', {
      t, locale: 'zh', sessionOnly401: true, onUnauthorized: () => { signedOutCount += 1 }, fetch: async () => Response.json(body, { status }),
    }).catch(reason => reason)
    return { error, signedOutCount }
  }
  const board = await send(401, { error: { code: 'UNAUTHORIZED', message: 'Session expired' } })
  assert.deepEqual([board.signedOutCount, board.error.code], [0, 'UNAUTHORIZED'])
  assert.equal((await send(401, { error: 'unauthorized' })).signedOutCount, 1)
  assert.equal((await send(429, { error: { code: 'RATE_LIMITED', message: 'slow', retryAfter: 60 } })).error.retryAfter, 60)
  assert.equal((await send(429, { error: { code: 'RATE_LIMITED', message: 'slow' } })).error.retryAfter, undefined)
  const page = read('packages/standalone/frontend/leaderboard.tsx')
  assert.match(page, /management\(`\/leaderboard\$\{path\}`, body, signal, \{ timeoutMs, sessionOnly401: true \}\)/)
  assert.doesNotMatch(page, /host\.request|setInterval\([^)]*refresh|60000/)
})

test('charts keep unknown values apart from zero', () => {
  assert.equal(seriesGeometry([null, null]), undefined)
  assert.equal(seriesGeometry([1, null, 2]).line.match(/M/g).length, 2)
  assert.equal(seriesGeometry([0, 0, 0]).line.match(/M/g).length, 1)
  assert.deepEqual([sharePercent(.42), sharePercent(0), sharePercent(null), sharePercent(1.2)], [42, 0, null, null])
})

// ── the built plugin page ────────────────────────────────────────────────────

/** Enough React to run one page: positional hooks, effects and re-rendering. */
function mountPlugin(fetch) {
  const stores = new Map()
  let current, output, dirty = false
  const hook = create => { const { hooks } = current; const at = current.at++; if (!(at in hooks)) hooks[at] = create(); return hooks[at] }
  const changed = (a, b) => !a || !b || a.length !== b.length || a.some((value, index) => !Object.is(value, b[index]))
  const memo = (create, deps) => { const cell = hook(() => ({})); if (changed(cell.deps, deps)) Object.assign(cell, { deps, value: create() }); return cell.value }
  const React = {
    Fragment: 'fragment', createElement: (type, props, ...children) => ({ type, props: { ...props, ...children.length ? { children: children.length === 1 ? children[0] : children } : {} } }),
    useState(initial) {
      const cell = hook(() => { const own = { value: typeof initial === 'function' ? initial() : initial }; own.set = next => { own.value = typeof next === 'function' ? next(own.value) : next; schedule() }; return own })
      return [cell.value, cell.set]
    },
    useRef: value => hook(() => ({ current: value })), useMemo: memo, useCallback: (fn, deps) => memo(() => fn, deps),
    useEffect(run, deps) { const cell = hook(() => ({ effect: true })); if (changed(cell.deps, deps)) Object.assign(cell, { deps, run }) },
  }
  const noop = () => {}
  const document = { hidden: false, baseURI: 'http://host/', body: {}, addEventListener: noop, removeEventListener: noop, querySelectorAll: () => [] }
  let record
  const timers = new Set()
  const context = {
    window: { __ModuleLoader__: { load: value => { record = value } }, addEventListener: noop, removeEventListener: noop }, document, navigator: {}, fetch,
    URL, URLSearchParams, AbortController, DOMException, Intl, queueMicrotask, clearTimeout, clearInterval,
    setTimeout: (...args) => { const timer = setTimeout(...args); timers.add(timer); return timer },
    setInterval: (...args) => { const timer = setInterval(...args); timers.add(timer); return timer },
  }
  vm.runInNewContext(read('client.js'), context)
  const plugin = record.factory(name => name === 'react-dom' ? { createPortal: node => node } : React).__test
  const visit = (node, key, seen) => {
    if (Array.isArray(node)) return node.flatMap((child, index) => visit(child, `${key}/${child?.props?.key ?? index}`, seen))
    if (node === null || node === undefined || typeof node === 'boolean') return []
    if (typeof node !== 'object') return [String(node)]
    if (typeof node.type !== 'function') return [{ type: node.type, props: node.props, children: visit(node.props.children, `${key}>`, seen) }]
    const id = `${key}:${node.type.name}`
    seen.add(id)
    if (!stores.has(id)) stores.set(id, [])
    const outer = current
    current = { hooks: stores.get(id), at: 0 }
    const child = node.type(node.props)
    current = outer
    return visit(child, id, seen)
  }
  const t = key => plugin.DICT.zh[key] ?? assert.fail(`missing copy ${key}`)
  function render() {
    const seen = new Set()
    output = visit(React.createElement(plugin.LeaderboardPage, { t }), 'root', seen)
    for (const [id, hooks] of stores) {
      if (!seen.has(id)) { for (const cell of hooks) cell?.cleanup?.(); stores.delete(id); continue }
      for (const cell of hooks) if (cell?.run) { cell.cleanup?.(); const { run } = cell; cell.run = undefined; cell.cleanup = run() }
    }
  }
  function schedule() { if (!dirty) { dirty = true; queueMicrotask(() => { dirty = false; render() }) } }
  render()
  const all = (nodes, match, found = []) => { for (const node of nodes) if (typeof node === 'object') { if (match(node)) found.push(node); all(node.children, match, found) } return found }
  const text = (nodes = output) => nodes.map(node => typeof node === 'string' ? node : text(node.children)).join(' ')
  return {
    t, text, find: match => all(output, match),
    button: label => all(output, node => node.type === 'button' && text(node.children).includes(label))[0],
    async press(label) { const node = this.button(label); assert.ok(node && !node.props.disabled, `no enabled button: ${label}`); node.props.onClick({}); await settle() },
    stop: () => { for (const timer of timers) { clearTimeout(timer); clearInterval(timer) } },
  }
}

const pluginHost = routes => {
  const calls = []
  return { calls, fetch: async (url, init = {}) => {
    const route = url.slice('/api/our-free-model/leaderboard'.length)
    calls.push(`${init.method ?? 'GET'} ${route}`)
    const [status, body] = routes[route.split('?')[0]] ?? assert.fail(`unexpected request ${route}`)
    return Response.json(body, { status })
  } }
}
const pluginData = { '/overview': [200, overview], '/top': [200, { ...board('ignored'), entries: ['one', 'two', 'three', 'night-owl'].map((nickname, index) => ({ rank: index + 1, nickname, tokens: 9 - index, requests: index === 3 ? 0 : null, topModel: null, topChannel: index === 3 ? 'eac' : null, trend: null })) }], '/me/rank': [200, { ...rank, rank: 4 }] }

test('the plugin page gates by state and never guesses which row is the user', async t => {
  const out = pluginHost({ '/status': [200, signedOut], '/auth/start': [200, device], '/auth/cancel': [200, { ok: true }] })
  const gate = mountPlugin(out.fetch)
  t.after(gate.stop)
  await settle()
  assert.match(gate.text(), new RegExp(gate.t('lb.auth.sameAccount').slice(0, 20)))
  await gate.press(gate.t('lb.auth.signIn'))
  assert.match(gate.text(), /ABCD-1234/)
  assert.ok(gate.button(gate.t('lb.auth.copyCode')))
  assert.equal(gate.find(node => node.type === 'a')[0].props.href, device.verificationUri)
  assert.deepEqual(out.calls, ['GET /status', 'POST /auth/start'])

  const member = pluginHost({ '/status': [200, signedIn(user)], ...pluginData })
  const page = mountPlugin(member.fetch)
  t.after(page.stop)
  await settle()
  assert.equal(member.calls.length, 4)
  const row = page.find(node => node.type === 'tbody')[0].children[0]
  assert.deepEqual(row.children.map(cell => cell.children.join('')), ['#4', 'night-owl', '6', '0', '—', 'EAC', '—'])
  assert.equal(row.props.className, undefined)
  assert.match(page.text(), /42%/)
  assert.equal(page.find(node => node.props.type === 'checkbox' || node.props.maxLength !== undefined).length, 0)
  assert.equal(page.find(node => node.props.role === 'switch').length, 2)
})

test('the plugin asks before deleting and reports a failure as a failure', async t => {
  const routes = { '/status': [200, signedIn(user)], ...pluginData, '/delete': [503, { error: { code: 'UNAVAILABLE', message: 'down' } }] }
  const host = pluginHost(routes)
  const page = mountPlugin(host.fetch)
  t.after(page.stop)
  await settle()
  await page.press(page.t('lb.account.delete'))
  assert.equal(host.calls.includes('POST /delete'), false)
  const [first] = page.find(node => node.props.className === 'ofm_modalfoot')[0].children
  assert.equal(page.text(first.children), page.t('lb.common.cancel'))
  await page.press(page.t('lb.delete.confirm'))
  assert.match(page.text(), new RegExp(page.t('lb.delete.unconfirmed').split('{')[0]))
  assert.doesNotMatch(page.text(), new RegExp(page.t('lb.notice.deleted')))
  routes['/delete'] = [200, { ok: true }]
  await page.press(page.t('lb.delete.confirm'))
  assert.match(page.text(), new RegExp(page.t('lb.notice.deleted')))
  assert.ok(page.button(page.t('lb.auth.signIn')))
})

test('the plugin API helper reads structured errors and keeps string errors as they were', async () => {
  const source = read('client/src/30-api.js')
  const load = (status, body) => vm.runInNewContext(`(async()=>{${source.slice(0, source.indexOf('function useAsync'))}; return api('/x').catch(e => e)})()`, {
    document: { baseURI: 'http://host/' }, URL, AbortController, DOMException, setTimeout, clearTimeout, fetch: async () => Response.json(body, { status }),
  })
  const nested = await load(429, { error: { code: 'RATE_LIMITED', message: 'slow', retryAfter: 7 } })
  assert.deepEqual([nested.message, nested.code, nested.retryAfter, nested.status], ['slow', 'RATE_LIMITED', 7, 429])
  const flat = await load(409, { error: 'not-writable', code: 'EAC_BUSY', detail: 'Lane' })
  assert.deepEqual([flat.message, flat.code, flat.detail, 'retryAfter' in flat], ['not-writable', 'EAC_BUSY', 'Lane', false])
  const bare = await load(500, { ok: false })
  assert.deepEqual([bare.message, bare.code], ['HTTP 500', ''])
})

// ── wording and sources ──────────────────────────────────────────────────────

const copyOf = file => [...read(file).matchAll(/^\s*'(lb\.[\w.]+)': '((?:[^'\\]|\\.)*)',$/gm)].map(([, key, value]) => ({ key, value }))
const sources = ['src/leaderboard-session.js', 'packages/standalone/frontend/leaderboard.tsx', 'packages/standalone/frontend/leaderboard-data.mjs', 'packages/standalone/frontend/leaderboard.css', 'client/src/60-pages/43-leaderboard.js']

test('no upstream names, addresses, private fields or retired features reach the page', () => {
  const text = [...sources.map(read), ...['packages/standalone/frontend/i18n.mjs', 'client/src/10-copy.js'].flatMap(file => copyOf(file).map(row => row.value))].join('\n')
  assert.doesNotMatch(text, /nvidia|sub2api|openrouter|deepseek|\bendpoint\b|deviceCode|device_code|githubId|avatar_?url|\bemail\b|\bpersonal\b|localOnly|\bisMe\b|实时|\breal.?time\b/i)
  assert.doesNotMatch(text, /\b\d{1,3}(?:\.\d{1,3}){3}\b/)
  assert.doesNotMatch(text, /console\.|kind=(?!users)|lb\.kind|lb\.board\.you/)
})

test('both hosts say the same thing in every language, with no unused desktop copy', () => {
  const desktop = copyOf('packages/standalone/frontend/i18n.mjs')
  const plugin = copyOf('client/src/10-copy.js')
  const shared = plugin.length / 3
  assert.ok(Number.isInteger(shared) && shared > 100)
  const zh = desktop.slice(0, desktop.length / 2)
  assert.deepEqual(desktop.slice(desktop.length / 2).map(row => row.key), zh.map(row => row.key))
  const own = new Set(['lb.nav', 'lb.eyebrow'])
  assert.deepEqual(zh.filter(row => !own.has(row.key)).sort((a, b) => a.key < b.key ? -1 : 1), plugin.slice(0, shared).sort((a, b) => a.key < b.key ? -1 : 1))
  const page = read('packages/standalone/frontend/leaderboard.tsx')
  const dynamic = /^lb\.(?:period|notice|error|col)\.|^lb\.auth\.(?:expired|denied|failed|lost)(?:Hint)?$/
  assert.deepEqual(zh.filter(row => row.key !== 'lb.nav' && !dynamic.test(row.key) && !page.includes(`'${row.key}'`)).map(row => row.key), [])
  for (const period of LEADERBOARD_PERIODS) assert.ok(DICT.zh[`lb.period.${period}`] && DICT.en[`lb.period.${period}`])
})

test('text stays at 11px or larger', () => {
  const css = read('packages/standalone/frontend/leaderboard.css')
  const styles = read('client/src/20-styles.js')
  const plugin = styles.slice(styles.indexOf('/* ── usage leaderboard'))
  for (const [, size] of `${css}\n${plugin}`.matchAll(/font(?:-size)?:[^;}]*?([\d.]+)px/g)) assert.ok(Number(size) >= 11, `${size}px`)
})
