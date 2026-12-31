/** Offline regressions for the Host delivery path and actual login hook. */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createEacLoginLink, createEacLoginPoller } from '../src/eac-login.js'
import { createStandaloneEac } from '../packages/standalone/eac.mjs'
import { readEacUser, writeEacUser } from '../src/eac-user.js'
import { readClientSource } from './build-client.mjs'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-login-'))
const previousHome = process.env.DSH_HOME
process.env.DSH_HOME = scratch
const link = 'x'.repeat(32)
const token = 'test-user-token-never-visible-in-the-browser'
const credential = { mode: 'worker', base: 'https://gateway.invalid/eac/v1' }
const bindingHeaders = { 'x-ofm-login-binding': 's256' }
const registeredReply = () => new Response(null, { status: 302, headers: bindingHeaders })
const ok = (extra = {}, headers) => Response.json({ status: 'ok', token, login: 'octocat', ...extra }, { headers })
const boundOk = (extra = {}) => ok(extra, bindingHeaders)
const deferred = () => { let resolve; const promise = new Promise(done => { resolve = done }); return { promise, resolve } }
const flush = () => new Promise(resolve => setImmediate(resolve))
const challengeOf = verifier => crypto.createHash('sha256').update(verifier ?? '').digest('base64url')
const verifyStatusFailures = async (read, setAnswer) => {
  const networkError = (code) => () => {
    const cause = Object.assign(new Error('fixture detail should not reach the public API'), { code })
    throw new TypeError('fetch failed', { cause })
  }
  for (const [answer, reason] of [
    [networkError('ECONNREFUSED'), 'gateway-unreachable'],
    [networkError('ETIMEDOUT'), 'gateway-unreachable'],
    [() => Response.json({}, { status: 503 }), 'temporary'],
    [networkError('ECONNREFUSED'), 'gateway-unreachable'],
    [() => new Response('invalid JSON'), 'temporary'],
    [networkError('ENETUNREACH'), 'gateway-unreachable'],
    [networkError('UND_ERR_CONNECT_TIMEOUT'), 'gateway-unreachable'],
  ]) {
    setAnswer(answer)
    const status = await read()
    assert.equal(status.unverified, true)
    assert.equal(status.verificationFailure, reason)
    assert.equal(status.regionUnavailable, false, 'a failed connection cannot confirm a regional gate')
    assert.ok(!JSON.stringify(status).includes('fixture detail'))
  }
  setAnswer(() => Response.json({ authorized: true }))
  const recovered = await read()
  assert.equal(recovered.authorized, true)
  assert.equal(recovered.regionUnavailable, undefined)
  assert.equal(recovered.verificationFailure, undefined)
}

try {
  let statusProbeAnswer
  const standaloneStatus = createStandaloneEac({
    dataDir: scratch, credentialOf: () => credential, fetch: async () => statusProbeAnswer(),
  })
  try {
    await verifyStatusFailures(() => standaloneStatus.status(), next => { statusProbeAnswer = next })
  } finally { standaloneStatus.dispose() }
  console.log('ok  standalone EAC distinguishes reachability from temporary verification errors and clears a recovered outage')

  for (const mount of ['', '/eac', '/services/ofm']) {
    const seen = [], sent = []
    const standalone = createStandaloneEac({
      dataDir: scratch, credentialOf: () => ({ mode: 'worker', base: `https://gateway.invalid${mount}/v1/` }),
      fetch: async (input, init) => {
        const url = new URL(input)
        seen.push(url.pathname); sent.push({ ...init?.headers })
        if (url.pathname.endsWith('/start')) return registeredReply()
        if (url.pathname.endsWith('/poll')) return boundOk({ ackRequired: true })
        return Response.json({})
      },
      openExternal: async () => true,
    })
    try {
      const started = await standalone.start()
      assert.equal(new URL(started.url).pathname, `${mount}/auth/github/start`)
      assert.match(started.link, /^s256_[A-Za-z0-9_-]{32}$/)
      assert.equal(new URL(started.url).searchParams.get('link'), started.link.replace('s256_', 's256.'))
      await standalone.poll(started.link)
      const [registration, polled, acked] = sent
      assert.equal(challengeOf(polled['x-ofm-login-verifier']), registration['x-ofm-login-challenge'], 'standalone binds registration to its poll (#1115)')
      assert.equal(acked['x-ofm-login-verifier'], polled['x-ofm-login-verifier'], 'and to its ACK')
      assert.equal(JSON.stringify(started).includes(polled['x-ofm-login-verifier']), false, 'the page and browser URL never carry the verifier')
      assert.equal((await standalone.status()).unverified, true, 'a malformed 200 is not a verified denial')
      await standalone.logout()
      assert.deepEqual(seen, ['github/start', 'poll', 'ack', 'status', 'logout'].map(route => `${mount}/auth/${route}`))
    } finally { standalone.dispose() }
  }
  console.log('ok  Worker root, mounted and nested auth routes agree across registration, browser, poll, ACK and status')

  for (const status of [400, 302]) {
    const legacyWorker = createStandaloneEac({ dataDir: scratch, credentialOf: () => credential,
      fetch: async () => new Response(null, { status }), openExternal: () => assert.fail('unconfirmed binding must not launch the browser') })
    try { assert.deepEqual(await legacyWorker.start(), { error: 'binding-unavailable' }) }
    finally { legacyWorker.dispose() }
  }
  console.log('ok  Host: a worker must explicitly confirm the binding before the browser opens')

  let polls = 0, acks = 0, writes = 0
  const held = deferred()
  const host = createEacLoginPoller({ credentialOf: () => credential, readUser: readEacUser,
    writeUser: value => { writes++; return writeEacUser(value) }, onSaved() {},
    fetch: async (url, init) => {
      if (url.includes('/auth/ack?')) {
        acks++; assert.equal(init.headers['x-ofm-user'], token)
        assert.equal(readEacUser()?.token, token, 'ACK must follow a readable atomic save')
        return new Response('{}')
      }
      polls++; assert.ok(url.endsWith('&retain=1')); await held.promise
      return ok({ ackRequired: true })
    },
  })
  const first = host.poll(link), concurrent = host.poll(link)
  assert.equal(first, concurrent, 'concurrent requests share the same collector')
  held.resolve()
  const answer = await first
  assert.deepEqual(answer, { status: 'ok', login: 'octocat' })
  assert.equal(JSON.stringify(answer).includes(token), false)
  assert.deepEqual([polls, acks, writes], [1, 1, 1])
  assert.deepEqual(await host.poll(link), answer, 'lost local response can be retried after ACK')
  assert.equal(polls, 1)
  console.log('ok  Host: save/read precedes ACK; concurrent collection and local-response retry; no browser token')

  let canWrite = false, saved = null, acknowledgements = 0
  const storageFailure = createEacLoginPoller({ credentialOf: () => credential, readUser: () => saved,
    writeUser: value => canWrite ? (saved = value) : null, onSaved() {},
    fetch: async url => {
      if (url.includes('/auth/ack?')) { acknowledgements++; return new Response('{}') }
      return ok({ ackRequired: true })
    },
  })
  assert.deepEqual(await storageFailure.poll(link), { error: 'not-writable' })
  assert.equal(acknowledgements, 0)
  canWrite = true
  assert.equal((await storageFailure.poll(link)).status, 'ok')
  assert.equal(acknowledgements, 1)
  console.log('ok  Host: failed local persistence does not ACK; retry succeeds')

  let oldAcks = 0
  const legacy = createEacLoginPoller({ credentialOf: () => credential, readUser: () => saved,
    writeUser: value => (saved = value), onSaved() {},
    fetch: async url => { if (url.includes('/ack?')) oldAcks++; return ok() },
  })
  assert.equal((await legacy.poll(link)).status, 'ok'); assert.equal(oldAcks, 0)
  for (const [statuses, attempts] of [[[503, 200], 2], [[500, 500, 500, 200], 3], [[401, 200], 1], [[null, 200], 2]]) {
    const signals = []
    const confirmations = createEacLoginPoller({ credentialOf: () => credential, readUser: () => saved,
      writeUser: value => (saved = value), onSaved() {},
      fetch: async (url, init) => {
        if (!url.includes('/ack?')) return ok({ ackRequired: true })
        assert.equal(saved.token, token)
        const status = statuses[signals.length]
        signals.push(init.signal)
        if (status === null) throw Error('fixture connection lost')
        return new Response(null, { status })
      },
    })
    assert.deepEqual(await confirmations.poll(link), { status: 'ok', login: 'octocat' })
    assert.equal(signals.length, attempts)
    assert.ok(signals.every(signal => signal === signals[0]), 'all attempts share one deadline')
  }
  console.log('ok  Host: old delivery compatibility, bounded ACK retries and saved login after failed ACK')

  for (const [response, error] of [[new Response('<html>private response</html>', { status: 520 }), 'gateway-http-520'], [new Response('invalid JSON'), 'malformed'], [new Response('{"status":"ok"}'), 'malformed']]) {
    const bad = createEacLoginPoller({ credentialOf: () => credential, fetch: async () => response,
      readUser: () => null, writeUser: () => { assert.fail('unexpected write') }, onSaved() {} })
    assert.deepEqual(await bad.poll(link), { error })
  }
  const expired = createEacLoginPoller({ credentialOf: () => credential, fetch: async () => new Response('{"status":"expired"}'),
    readUser: () => null, writeUser: () => assert.fail('expired login must not save a token'), onSaved() {} })
  assert.deepEqual(await expired.poll(link), { status: 'expired' })
  const late = deferred()
  const cancelled = createEacLoginPoller({ credentialOf: () => credential, fetch: async () => { await late.promise; return ok() },
    readUser: () => null, writeUser: () => assert.fail('late response must not log the user back in'), onSaved() {} })
  const request = cancelled.poll(link)
  cancelled.reset(); late.resolve()
  assert.deepEqual(await request, { error: 'cancelled' })
  console.log('ok  Host: HTTP and malformed errors are safe; logout invalidates in-flight collection')

  let registered = false, cancelSaved = null, cancelAcks = 0
  const scopedLink = createEacLoginLink()
  const delivering = deferred()
  let aborted = false
  const scoped = createEacLoginPoller({ credentialOf: () => credential, readUser: () => cancelSaved,
    writeUser: value => (cancelSaved = value), onSaved() {}, fetch: async (url, init) => {
      if (url.includes('/auth/github/start?')) { assert.equal(init.redirect, 'manual'); registered = true; return registeredReply() }
      if (url.includes('/auth/ack?')) { cancelAcks++; return new Response('{}') }
      init.signal.addEventListener('abort', () => { aborted = true }, { once: true })
      await delivering.promise // Deliberately ignore abort to test the late-write fence too.
      return boundOk({ ackRequired: true })
    },
  })
  assert.deepEqual(await scoped.prepare(scopedLink), { ok: true })
  assert.equal(registered, true, 'Host registers the link before opening a browser')
  const pendingCollection = scoped.poll(scopedLink)
  assert.deepEqual(scoped.cancel(scopedLink), { ok: true })
  delivering.resolve()
  assert.deepEqual(await pendingCollection, { error: 'cancelled' })
  assert.equal(aborted, true)
  assert.equal(cancelSaved, null); assert.equal(cancelAcks, 0)
  assert.deepEqual(await scoped.poll(scopedLink), { error: 'cancelled' }, 'a delayed browser poll cannot revive the cancelled link')
  const newLink = 'n'.repeat(32)
  assert.equal((await scoped.poll(newLink)).status, 'ok', 'cancelling one link does not prevent a new sign-in')
  assert.deepEqual(scoped.cancel(newLink), { status: 'ok', login: 'octocat' }, 'a completed atomic save is reported as completed, never as a cancelled login')
  console.log('ok  Host: registration precedes browser start; link cancellation aborts/fences collection without affecting another link')

  // The gateway still accepts the legacy unbound link spelling on `poll`. A
  // cancelled session must outlive its own TTL there, or a delayed browser
  // poll can save a token after the user cancelled.
  let staleNow = 1_000_000, staleSaved = null
  const staleLink = 'l'.repeat(32)
  const stale = createEacLoginPoller({
    credentialOf: () => credential, now: () => staleNow,
    readUser: () => staleSaved, writeUser: value => (staleSaved = value, value), onSaved() {},
    fetch: async () => new Response('{"status":"ok","token":"leaked-after-cancel"}'),
  })
  assert.deepEqual(stale.cancel(staleLink), { ok: true })
  staleNow += 15 * 60_000 + 1
  assert.deepEqual(await stale.poll(staleLink), { error: 'cancelled' })
  assert.equal(staleSaved, null, 'cancellation survives the session TTL')
  console.log('ok  Host: cancelling a legacy link survives the session TTL')
  for (const [code, detail] of [['ECONNRESET', 'ECONNRESET'], ['https://private.invalid/?token=SECRET', 'unknown']]) {
    const unreachable = createEacLoginPoller({ credentialOf: () => credential, readUser: () => null,
      writeUser: () => assert.fail('unreachable login cannot save'), onSaved() {},
      fetch: async () => { throw Object.assign(new Error('private response'), { cause: { code } }) },
    })
    assert.deepEqual(await unreachable.prepare(createEacLoginLink()), { error: 'unreachable', detail })
    assert.deepEqual(await unreachable.poll('p'.repeat(32)), { error: 'unreachable', detail })
  }
  console.log('ok  Host: transport codes are useful and arbitrary private text is never returned or logged')

  // PKCE-style redemption binding (#1115). The link travels in a plaintext
  // browser hop and a readable OAuth state, so it cannot be what redeems the
  // token: each prepared link gets a verifier that stays in this process, its
  // hash rides the pinned registration, and only poll/ACK headers carry it.
  {
    let clock = 1_000_000, local = null, startStatus = 302
    const link = createEacLoginLink()
    let pollReply = () => boundOk({ ackRequired: true })
    const requests = []
    const bound = createEacLoginPoller({ credentialOf: () => credential, now: () => clock,
      readUser: () => local, writeUser: value => (local = { ...value }), onSaved() {},
      fetch: async (url, init = {}) => {
        requests.push({ url, headers: { ...init.headers } })
        if (url.includes('/auth/github/start?')) return startStatus === 302 ? registeredReply() : new Response(null, { status: startStatus })
        if (url.includes('/auth/ack?')) return new Response('{}')
        return pollReply()
      },
    })
    const last = route => requests.filter(request => request.url.includes(route)).at(-1)?.headers ?? {}
    assert.deepEqual(await bound.prepare(link), { ok: true })
    const challenge = last('/auth/github/start?')['x-ofm-login-challenge']
    assert.match(challenge ?? '', /^[A-Za-z0-9_-]{43}$/, 'the pinned registration carries an S256 challenge')
    assert.equal(last('/auth/github/start?')['x-ofm-login-verifier'], undefined, 'registration never sends the verifier itself')
    assert.deepEqual(await bound.poll(link), { status: 'ok', login: 'octocat' })
    const verifier = last('/auth/poll?')['x-ofm-login-verifier']
    assert.match(verifier ?? '', /^[A-Za-z0-9_-]{43}$/, 'the verifier is 32 random bytes as base64url')
    assert.equal(challengeOf(verifier), challenge, 'the poll proves the registered challenge')
    assert.deepEqual([last('/auth/ack?')['x-ofm-login-verifier'], last('/auth/ack?')['x-ofm-user']], [verifier, token], 'and so does the ACK')
    assert.equal(requests.some(request => request.url.includes(verifier) || request.url.includes(challenge)), false, 'neither value ever enters a URL')
    local = { token: 'replaced-locally' } // the receipt no longer matches, so the Host collects again
    const afterCommit = requests.length
    assert.deepEqual(await bound.poll(link), { status: 'expired' })
    assert.equal(requests.length, afterCommit, 'a redeemed link has neither a verifier nor an unsafe fallback')

    const other = createEacLoginLink()
    assert.deepEqual(await bound.prepare(other), { ok: true })
    assert.notEqual(last('/auth/github/start?')['x-ofm-login-challenge'], challenge, 'every link gets its own verifier')
    pollReply = () => Response.json({ status: 'pending' }, { headers: bindingHeaders })
    clock += 10 * 60_000; await bound.poll(other)
    clock += 10 * 60_000; await bound.poll(other)
    assert.equal(challengeOf(last('/auth/poll?')['x-ofm-login-verifier']), last('/auth/github/start?')['x-ofm-login-challenge'], 'an active login keeps its verifier past one window')
    const afterActive = requests.length
    clock += 15 * 60_000 + 1
    assert.deepEqual(await bound.poll(other), { status: 'expired' })
    assert.equal(requests.length, afterActive, 'an abandoned link cannot poll without its verifier')

    const failed = createEacLoginLink()
    startStatus = 503
    assert.deepEqual(await bound.prepare(failed), { error: 'gateway-http-503' })
    const afterFailed = requests.length
    assert.deepEqual(await bound.poll(failed), { status: 'expired' })
    assert.equal(requests.length, afterFailed, 'a failed registration keeps no verifier')

    // A link this process never prepared (an older Host, or this one restarted
    // mid-login) cannot prove itself to a bound gateway: start over, do not
    // "retry automatically" forever. Holding the verifier, a 403 (say a WAF)
    // stays an ordinary retryable gateway error.
    pollReply = () => Response.json({ error: { message: 'login verifier required' } }, { status: 403 })
    assert.deepEqual(await bound.poll(createEacLoginLink()), { status: 'expired' })
    startStatus = 302
    const held = createEacLoginLink()
    assert.deepEqual(await bound.prepare(held), { ok: true })
    assert.deepEqual(await bound.poll(held), { error: 'gateway-http-403' })
    const previousLocal = local
    pollReply = () => ok({ ackRequired: true })
    assert.deepEqual(await bound.poll(held), { status: 'expired' }, 'a response without binding confirmation cannot commit a new login')
    assert.equal(local, previousLocal)
  }
  console.log('ok  Host: per-link verifier stays in memory; its S256 challenge rides registration, the verifier only poll/ACK headers')
} finally {
  if (previousHome === undefined) delete process.env.DSH_HOME
  else process.env.DSH_HOME = previousHome
  fs.rmSync(scratch, { recursive: true, force: true })
}

// Small stateful React/timer stand-in: execute the real hook and effects, with
// controllable completion of HTTP calls. No real browser or external network.
let clock = 100_000, nextTimer = 0, bundle, active
const timers = new Map(), storage = new Map(), privacyStorage = new Map()
let privacyStorageFails = false
const setTimer = (callback, delay) => { const id = ++nextTimer; timers.set(id, { callback, delay }); return id }
const clearTimer = id => timers.delete(id)
const firePoll = () => {
  const entry = [...timers].find(([, value]) => value.delay === 2500)
  assert.ok(entry, 'next serial poll is scheduled')
  timers.delete(entry[0]); return entry[1].callback()
}
const depsEqual = (left, right) => left?.length === right?.length && left.every((value, index) => value === right[index])
const react = {
  createElement: (type, props, ...children) => ({ type, props, children }), Fragment: 'fragment',
  useState(initial) {
    const i = active.index++
    if (!(i in active.slots)) active.slots[i] = typeof initial === 'function' ? initial() : initial
    const owner = active
    return [owner.slots[i], value => { owner.slots[i] = typeof value === 'function' ? value(owner.slots[i]) : value }]
  },
  useRef(value) { const i = active.index++; return active.slots[i] ??= { current: value } },
  useCallback(callback, deps) {
    const i = active.index++, previous = active.slots[i]
    if (previous && depsEqual(previous.deps, deps)) return previous.value
    active.slots[i] = { deps, value: callback }; return callback
  },
  useEffect(callback, deps) {
    const i = active.index++, previous = active.slots[i]
    if (previous && depsEqual(previous.deps, deps)) return
    previous?.cleanup?.(); active.slots[i] = { deps, effect: true, cleanup: callback() }
  },
  useMemo: factory => factory(),
}
const messages = { 'eac.bindingUnavailable': 'check the login gateway version', 'eac.network.unreachable': 'configure a proxy and retry', 'eac.network.http': 'HTTP {status}', 'eac.startFailed': 'start failed: {reason}', 'eac.pollFailed': 'retry {reason}', 'eac.saveFailed': 'check DSH_HOME permissions', 'eac.done': 'done @{login}' }
const t = key => messages[key] ?? key
let pollCalls = 0, startCalls = 0, reloads = 0, cancelCalls = 0, opened = true
let pollResult = () => new Response('{"error":"gateway-http-520"}', { status: 502 })
let cancelResult = () => new Response('{"ok":true}')
const successfulStart = () => new Response(JSON.stringify({ link, url: `https://gateway.invalid/eac/auth/github/start?link=${link}`, opened }))
let startResult = successfulStart
const confirmed = { available: true, authorized: true, required: true, login: 'octocat' }
let statusResult = () => Response.json(confirmed)
let diagnosticResult
let logoutResult = () => Response.json({ ok: true })
const document = Object.assign(new EventTarget(), { baseURI: 'http://localhost/', hidden: false })
const visibility = hidden => {
  document.hidden = hidden
  document.dispatchEvent(new Event('visibilitychange'))
}
function fireStatus(delay) {
  const entry = [...timers].find(([, timer]) => timer.delay === delay)
  assert.ok(entry, `expected status refresh after ${delay}ms`)
  timers.delete(entry[0])
  clock += delay
  return entry[1].callback()
}
let reopenCalls = 0
const fetch = async (url, options) => {
  if (url.includes('/login/open?link=')) { reopenCalls++; return Response.json({ opened: true }) }
  if (url.includes('/login/start')) { startCalls++; return startResult() }
  if (url.includes('/login/cancel')) { cancelCalls++; return cancelResult() }
  if (url.includes('/login/poll')) { pollCalls++; return pollResult() }
  if (url.includes('/eac/logout')) return logoutResult()
  if (url.endsWith('/eac/diagnostics')) return diagnosticResult(options.signal)
  return statusResult(options.signal)
}
class ClockDate extends Date { static now() { return clock } }
new Function('window', 'document', 'fetch', 'sessionStorage', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date', 'localStorage', readClientSource().bytes.toString('utf8'))(
  { __ModuleLoader__: { load: record => { bundle = record } } }, document, fetch,
  { getItem: key => storage.get(key) ?? null, setItem: (key, value) => storage.set(key, value), removeItem: key => storage.delete(key) }, setTimer, clearTimer, setInterval, clearInterval, ClockDate,
  { getItem: key => privacyStorage.get(key) ?? null, setItem(key, value) { if (privacyStorageFails) throw new Error('storage unavailable'); privacyStorage.set(key, value) } })
const { useEacLogin, EacAuth, DICT } = bundle.factory(() => react).__test
let authState
const onAuth = update => { authState = typeof update === 'function' ? update(authState) : update }
const mount = () => {
  const owner = { slots: [], index: 0 }
  return {
    render(dict = messages) { active = owner; owner.index = 0; return useEacLogin({ t: key => dict[key] ?? key, summary: { reload: () => { reloads++ } }, onAuth }) },
    unmount() { owner.slots.filter(value => value?.effect).forEach(value => value.cleanup?.()) },
  }
}
// The same hook owns manual refresh, foreground renewal and visibility changes.
{
  statusResult = () => { throw new Error('status unavailable') }
  const panel = mount(), actions = panel.render()
  const badges = () => JSON.stringify(EacAuth({ t, auth: authState, eacLogin: actions }))
  await flush()
  assert.equal(authState?.unverified, true)
  assert.ok(badges().includes('eac.pillUnverified'))
  assert.ok(!badges().includes('eac.pillLocked'), 'a first failed check has no verdict')
  statusResult = () => Response.json(confirmed)
  await actions.refresh()
  assert.deepEqual(authState, confirmed)
  statusResult = () => { throw new Error('local API timeout') }
  await actions.refresh()
  assert.deepEqual(authState, { ...confirmed, unverified: true })
  statusResult = () => Response.json({ authorized: false, local: false, unverified: true })
  await fireStatus(60_000)
  assert.ok(badges().includes('eac.pillOk') && badges().includes('eac.pillUnverified'))
  assert.equal(authState.login, 'octocat')
  statusResult = () => Response.json({ unverified: true, authorized: false, verificationFailure: 'gateway-unreachable' })
  await fireStatus(60_000)
  assert.equal(authState.regionUnavailable, false)
  assert.ok(badges().includes('eac.pillOk') && badges().includes('eac.pillUnreachable'))
  assert.ok(!badges().includes('eac.pillUnverified'))
  statusResult = () => Response.json({ unverified: true, authorized: false, verificationFailure: 'temporary', regionUnavailable: false })
  await actions.refresh()
  assert.equal(authState.regionUnavailable, false)
  assert.ok(badges().includes('eac.pillUnverified'))
  const verified = () => Response.json({ ...confirmed, mode: 'worker', starred: true, checkedAt: clock })
  statusResult = verified
  await actions.refresh()
  await fireStatus(20_000)
  assert.equal(authState.checkedAt, clock)
  visibility(true)
  assert.equal(timers.size, 0)
  const late = deferred()
  let calls = 0, pendingSignal
  statusResult = signal => { calls++; pendingSignal = signal; return late.promise }
  visibility(false)
  const old = actions.refresh()
  assert.equal(calls, 1, 'resume and manual checks join a single request')
  statusResult = () => { throw new Error('status unavailable') }
  await actions.logout(); await flush()
  assert.equal(pendingSignal.aborted, true)
  late.resolve(verified()); await old
  assert.equal(authState.authorized, false)
  assert.equal(authState.login, '')
  panel.unmount()
  visibility(false)
  assert.equal(timers.size, 0)
  authState = undefined
  reloads = 0
  statusResult = () => Response.json(confirmed)
  console.log('ok  UI: initial, manual and periodic status failures, logout and stale responses keep the correct verdict')
}

// Status and diagnostics each run a network probe. Only status can grant access.
{
  for (const [dict, letters] of [[DICT.zh, /\p{Script=Han}/u], [DICT.en, /[A-Za-z]/], [DICT.ru, /\p{Script=Cyrillic}/u]]) {
    for (const name of ['timeout', 'interrupted', 'diagnosisFailed', 'systemProxy']) {
      assert.match(dict['eac.network.' + name], letters)
    }
  }
  const panel = mount()
  const reachable = { gateway: 'reachable', egress: { active: false, source: 'direct' } }
  const timeout = { gateway: 'unreachable', code: 'EAC_GATEWAY_TIMEOUT' }
  const verified = { ...confirmed, starred: true, mode: 'worker', checkedAt: clock, network: reachable }
  const failure = network => Response.json({ authorized: false, unverified: true, network,
    verificationFailure: network.gateway === 'unreachable' ? 'gateway-unreachable' : 'temporary' })
  const text = (dict = messages) => {
    const tree = EacAuth({ t: key => dict[key] ?? key, auth: authState, eacLogin: panel.render() })
    const read = node => typeof node === 'string' ? node : node?.type?.name === 'EacNetworkDiagnostics'
      ? read(node.type(node.props)) : (node?.children ?? []).map(read).join('|')
    return read(tree)
  }
  statusResult = () => Response.json(verified)
  await panel.render().refresh()
  diagnosticResult = () => Response.json(reachable)
  await panel.render().openDiagnostics()
  statusResult = () => failure(timeout)
  await panel.render().refresh()
  assert.match(text(), /eac\.pillUnreachable/)
  assert.doesNotMatch(text(), /eac\.network\.reachable/)
  assert.equal(authState.login, confirmed.login)
  assert.equal(authState.unverified, true)
  await panel.render().openDiagnostics()
  assert.match(text(), /eac\.network\.reachable/)
  assert.doesNotMatch(text(), /eac\.pillUnreachable/)
  assert.equal(authState.unverified, true, 'diagnosing a reachable gateway cannot renew the grant')
  assert.deepEqual(authState.network, timeout, 'diagnostics cannot rewrite discovery access')
  assert.equal(authState.checkedAt, verified.checkedAt)

  for (const [code, gatewayStatus, key] of [
    ['EAC_AUTH_REQUIRED', 401, 'authRequired'], ['EAC_GATEWAY_FORBIDDEN', 403, 'forbidden'],
    ['EAC_GATEWAY_HTTP', 429, 'http'], ['EAC_GATEWAY_HTTP', 503, 'http'],
    ['EAC_GATEWAY_INVALID_RESPONSE', null, 'invalid'], ['EAC_GATEWAY_TIMEOUT', null, 'timeout'],
    ['EAC_GATEWAY_FAILED', null, 'interrupted'],
  ]) {
    statusResult = () => failure({ ...reachable, code, gatewayStatus, error: token })
    await panel.render().refresh()
    for (const dict of [DICT.zh, DICT.en, DICT.ru]) {
      const rendered = text(dict)
      assert.ok(rendered.includes(dict['eac.network.' + key].replace('{status}', String(gatewayStatus))))
      assert.ok(!rendered.includes(token) && !rendered.includes(dict['eac.pillUnreachable']))
    }
  }
  diagnosticResult = () => Response.json({ gateway: 'unknown', code: 'EAC_EGRESS_AUTH_REQUIRED',
    egress: { code: 'EAC_EGRESS_AUTH_REQUIRED', lastError: 'EAC_EGRESS_AUTH_REQUIRED' } })
  await panel.render().openDiagnostics()
  assert.match(text(), /eac\.network\.lastError\|eac\.network\.egressAuth/)
  assert.doesNotMatch(text(), /egressFailed|interrupted|pillUnreachable/)
  statusResult = () => { throw new Error(token) }
  await panel.render().refresh()
  assert.match(text(), /eac\.network\.unknown/)
  assert.doesNotMatch(text(), /egressAuth|pillUnreachable/)
  assert.equal(authState.login, confirmed.login)

  for (const result of [Response.json(timeout), new Response(token, { status: 502 })]) {
    const late = deferred()
    diagnosticResult = () => late.promise
    const pending = panel.render().openDiagnostics()
    statusResult = () => Response.json(verified)
    await panel.render().refresh()
    late.resolve(result); await pending
    assert.deepEqual(authState, verified)
    assert.equal(panel.render().diagnosticsError, '')
    assert.equal(panel.render().diagnosticsBusy, false)
    assert.doesNotMatch(text(), /pillUnreachable|timeout|egressAuth/)
  }
  diagnosticResult = () => new Response(token, { status: 502 })
  await panel.render().openDiagnostics()
  assert.equal(panel.render().diagnosticsError, 'eac.network.diagnosisFailed')
  assert.doesNotMatch(text(), /network\.reachable|pillUnreachable|test-user-token/)
  assert.deepEqual(authState.network, reachable)
  const slow = deferred()
  statusResult = () => slow.promise
  const older = panel.render().refresh()
  diagnosticResult = () => Response.json({ ...reachable, code: 'EAC_GATEWAY_HTTP', gatewayStatus: 503 })
  await panel.render().openDiagnostics()
  slow.resolve(failure(timeout)); await older
  assert.equal(panel.render().diagnosticsError, '')
  assert.match(text(), /HTTP 503/)
  assert.doesNotMatch(text(), /pillUnreachable/)
  const late = deferred()
  diagnosticResult = () => late.promise
  const pending = panel.render().openDiagnostics()
  statusResult = () => { throw new Error(token) }
  await panel.render().logout(); await flush()
  late.resolve(Response.json(timeout)); await pending
  assert.equal(authState.authorized, false)
  assert.equal(authState.login, '')
  assert.doesNotMatch(text(), /HTTP 503|pillUnreachable|network\.reachable/)
  const oldSession = deferred()
  diagnosticResult = () => oldSession.promise
  const diagnosing = panel.render().openDiagnostics()
  await panel.render().login()
  panel.render()
  const previousPoll = pollResult
  pollResult = () => Response.json({ status: 'ok', login: 'new-account' })
  await firePoll(); await flush()
  oldSession.resolve(Response.json(timeout)); await diagnosing
  assert.equal(authState.login, 'new-account')
  assert.equal(authState.unverified, true)
  assert.doesNotMatch(text(), /pillUnreachable|network\.reachable/)
  pollResult = previousPoll
  startCalls = pollCalls = 0
  panel.unmount()
  authState = undefined
  reloads = 0
  statusResult = () => Response.json(confirmed)
  console.log('ok  UI: status, diagnostics, stale replies, local failures, recovery and logout agree')
}

// A local session can change in another window even when the gateway is down.
{
  const panel = mount()
  const account = (login, savedAt) => ({ ...confirmed, login, savedAt, local: true, starred: true,
    mode: 'worker', checkedAt: clock, avatar: login + '-avatar', network: { gateway: 'reachable' } })
  const denied = { unverified: true, verificationFailure: 'temporary',
    network: { gateway: 'reachable', code: 'EAC_GATEWAY_FORBIDDEN', gatewayStatus: 403 } }
  const signedOut = { available: true, local: false, savedAt: 0, login: '', authorized: false }
  const show = async status => { statusResult = () => Response.json(status); await panel.render().refresh() }
  const a = account('octocat', 1), b = account('second', 2)
  const originalPoll = pollResult
  const signIn = async () => {
    await panel.render().login(); panel.render()
    pollResult = () => Response.json({ status: 'ok', login: a.login })
    statusResult = () => Response.json(a)
    await firePoll(); await flush()
    assert.equal(panel.render().notice, 'done @octocat')
  }
  const checkSignIn = () => {
    assert.equal(panel.render(DICT.zh).notice, '已登录 @octocat。')
    assert.equal(panel.render(DICT.en).notice, 'Signed in as @octocat.')
    assert.equal(panel.render(DICT.ru).notice, 'Выполнен вход как @octocat.')
  }
  await show(signedOut)
  await signIn()
  clock = a.checkedAt + 30_000
  checkSignIn()
  clock++
  checkSignIn()
  await show({ ...denied, local: false, authorized: false })
  assert.equal(authState.login, a.login, 'an incomplete failure is not a logout')
  await show({ ...a, ...denied })
  assert.equal(authState.authorized, true)
  assert.equal(authState.unverified, true)
  checkSignIn()
  diagnosticResult = () => Response.json(a.network)
  await panel.render().openDiagnostics()
  assert.equal(authState.unverified, true)
  checkSignIn()
  await show({ ...b, ...denied })
  assert.equal(authState.login, b.login)
  assert.equal(authState.savedAt, 2)
  assert.equal(authState.avatar, b.avatar)
  assert.notEqual(authState.authorized, true)
  assert.equal(authState.unverified, true)
  assert.equal(panel.render().notice, '')
  await show(b)
  assert.equal(authState.authorized, true)
  await show({ ...signedOut, ...denied })
  assert.equal(authState.login, '')
  assert.equal(authState.local, false)
  assert.equal(authState.authorized, false)
  assert.equal(authState.avatar, undefined)
  await signIn()
  await show({ ...a, savedAt: 3, ...denied })
  assert.notEqual(authState.authorized, true, 'same login with a new saved session needs its own verdict')
  assert.equal(panel.render().notice, '')
  await show(signedOut)
  await signIn()
  await show({ ...signedOut, ...denied })
  assert.equal(panel.render().notice, '')
  await signIn()
  const late = deferred()
  statusResult = () => late.promise
  const old = panel.render().refresh()
  statusResult = () => Response.json(signedOut)
  await panel.render().logout()
  late.resolve(Response.json(a)); await old; await flush()
  assert.equal(panel.render().notice, '')
  assert.equal(authState.authorized, false)
  await signIn()
  logoutResult = () => { throw new Error(token) }
  await panel.render().logout(); await flush()
  assert.equal(authState.login, a.login)
  assert.match(panel.render().notice, /eac\.logoutFailed/)
  assert.ok(!panel.render().notice.includes(token))
  assert.equal(panel.render(DICT.en).notice, 'Could not confirm sign-out. Please try again.')
  for (const failedLogout of [
    () => Response.json({ ok: false }),
    () => Response.json({ error: token }, { status: 500 }),
  ]) {
    logoutResult = failedLogout
    await panel.render().logout(); await flush()
    assert.equal(authState.login, a.login)
    await panel.render().openDiagnostics()
    assert.equal(panel.render(DICT.zh).notice, '无法确认退出登录，请重试。')
    assert.equal(panel.render(DICT.en).notice, 'Could not confirm sign-out. Please try again.')
    assert.equal(panel.render(DICT.ru).notice, 'Не удалось подтвердить выход. Попробуйте ещё раз.')
  }
  logoutResult = () => Response.json({ code: 'EAC_GATEWAY_TIMEOUT' }, { status: 503 })
  statusResult = () => Response.json({ ...a, network: { gateway: 'unreachable' } })
  await panel.render().logout(); await flush()
  const logoutMessage = key => DICT.en['eac.logoutFailed'].replace('{reason}', DICT.en[key])
  assert.equal(panel.render(DICT.en).notice, logoutMessage('eac.network.unreachable'))
  await panel.render().openDiagnostics()
  assert.equal(panel.render(DICT.en).notice, logoutMessage('eac.network.previousFailure'))
  logoutResult = () => Response.json({ ok: true })
  statusResult = () => Response.json(signedOut)
  await panel.render().logout(); await flush()
  assert.equal(panel.render().notice, '')
  assert.equal(authState.authorized, false)
  for (const recovery of ['status', 'diagnosis']) {
    startResult = () => Response.json({ code: 'EAC_GATEWAY_UNREACHABLE', error: token }, { status: 503 })
    await panel.render().login()
    assert.equal(panel.render().notice, 'start failed: configure a proxy and retry')
    diagnosticResult = () => Response.json({ gateway: 'reachable' })
    if (recovery === 'status') await show({ ...signedOut, network: { gateway: 'reachable' } })
    else await panel.render().openDiagnostics()
    assert.equal(panel.render().notice, 'start failed: eac.network.previousFailure')
  }
  const delayed = deferred()
  startResult = () => delayed.promise
  const starting = panel.render().login()
  await panel.render().openDiagnostics()
  delayed.resolve(Response.json({ code: 'EAC_GATEWAY_TIMEOUT', error: token }, { status: 503 }))
  await starting
  assert.equal(panel.render().notice, 'start failed: eac.network.previousFailure')
  startResult = () => Response.json({ link, url: 'https://gateway.invalid/login', opened: false })
  await panel.render().login(); panel.render()
  await panel.render().openDiagnostics()
  assert.equal(panel.render().notice, 'eac.openManually')
  pollResult = () => Response.json({ code: 'EAC_GATEWAY_UNREACHABLE' }, { status: 503 })
  await firePoll()
  assert.equal(panel.render().notice, 'retry configure a proxy and retry')
  await panel.render().openDiagnostics()
  assert.equal(panel.render().notice, 'retry eac.network.previousFailure')
  assert.equal(panel.render().pending.link, link)
  const originalCancel = cancelResult
  cancelResult = () => { throw new Error(token) }
  await panel.render().cancel()
  await panel.render().openDiagnostics()
  assert.equal(panel.render().notice, 'eac.cancelFailed')
  assert.equal(panel.render().pending.link, link)
  cancelResult = originalCancel
  await panel.render().cancel()
  panel.unmount()
  authState = undefined
  startCalls = pollCalls = reloads = cancelCalls = 0
  startResult = successfulStart
  pollResult = originalPoll
  statusResult = () => Response.json(confirmed)
  console.log('ok  UI: changed, renewed and cleared local sessions, logout notices and recovery')
}

{
  const panel = mount()
  startResult = () => Response.json({ error: 'binding-unavailable', code: 'EAC_BINDING_UNCONFIRMED' }, { status: 409 })
  await panel.render().login()
  assert.equal(panel.render().notice, 'start failed: check the login gateway version')
  assert.equal(panel.render().pending, null)
  assert.equal(panel.render().busy, false)
  assert.equal(storage.size, 0)
  startResult = () => { throw new Error('no connection') }
  await panel.render().login()
  assert.equal(panel.render().notice, 'start failed: configure a proxy and retry')
  startResult = successfulStart
  startCalls = 0
  panel.unmount()
  console.log('ok  UI: non-2xx binding rejection shows gateway instructions, not a network error')
}
{
  const panel = mount()
  for (const [code, message, expected] of [
    ['EAC_EGRESS_DISABLED', 'egress-disabled', 'eac.network.disabled'],
    ['EAC_EGRESS_UNRESPONSIVE', 'egress-unresponsive', 'eac.network.egressFailed'],
    ['EAC_AUTH_EXPIRED', 'expired', 'eac.sessionExpired'],
    ['EAC_GATEWAY_FORBIDDEN', 'gateway-http-403', 'eac.network.forbidden'],
  ]) {
    startResult = () => Response.json({ error: message, code }, { status: 409 })
    await panel.render().login()
    assert.equal(panel.render().notice, `start failed: ${expected}`)
    assert.equal(panel.render().pending, null)
  }
  startResult = successfulStart
  await panel.render().login()
  panel.render()
  pollResult = () => Response.json({ error: 'expired', code: 'EAC_AUTH_EXPIRED' }, { status: 401 })
  await firePoll()
  assert.equal(panel.render().pending, null)
  assert.equal(panel.render().notice, 'eac.sessionExpired')
  pollResult = () => Response.json({ error: 'gateway-http-520' }, { status: 502 })
  startCalls = 0
  panel.unmount()
  console.log('ok  UI: outlet disabled, dead proxy, forbidden gateway and expired authorization each retain their own next action')
}

let page = mount(), login = page.render()
await login.login(); login = page.render()
await login.login(); assert.equal(startCalls, 1, 'pending login cannot be replaced accidentally')
assert.equal(storage.size, 1)
assert.equal([...storage.values()][0].includes(token), false)
await firePoll(); login = page.render()
assert.equal(login.notice, 'retry HTTP 520')
assert.ok(login.pending)
console.log('ok  UI: HTTP 520 is visible, retries continue and duplicate start is blocked')

page.unmount(); page = mount(); login = page.render()
assert.equal(login.pending.link, link, 'reopening settings restores the same login')
const slow = deferred(); pollResult = () => slow.promise
const running = firePoll(); await flush()
clock += 10_000
assert.equal([...timers.values()].filter(value => value.delay === 2500).length, 0, 'no overlap while the request is unresolved')
// A rerender with a freshly wrapped translator must not reset the poll timer.
login = page.render()
assert.equal([...timers.values()].filter(value => value.delay === 2500).length, 0)
slow.resolve(new Response('{"error":"not-writable"}', { status: 502 })); await running
login = page.render(); assert.equal(login.notice, 'check DSH_HOME permissions')
pollResult = () => new Response('{"status":"ok","login":"octocat"}')
await firePoll(); login = page.render(); await flush()
assert.equal(login.pending, null); assert.equal(login.notice, 'done @octocat')
assert.equal(storage.size, 0); assert.equal(reloads, 1)
console.log('ok  UI: remount resumes; polling stays serial across slow responses/rerenders; persistence error and success are visible')

await login.login(); login = page.render(); await login.cancel(); login = page.render()
assert.equal(login.pending, null); assert.equal(storage.size, 0)
assert.equal(cancelCalls, 1, 'cancellation reaches the Host rather than only clearing the page')
await login.login(); login = page.render(); clock += 10 * 60_000
await firePoll(); login = page.render()
assert.equal(login.pending, null); assert.equal(login.notice, 'eac.expired'); assert.equal(storage.size, 0)
await login.login(); login = page.render()
pollResult = () => new Response('{"status":"expired"}')
await firePoll(); login = page.render()
assert.equal(login.pending, null); assert.equal(login.notice, 'eac.sessionExpired'); assert.equal(storage.size, 0)
page.unmount()
const pendingTree = EacAuth({ t, auth: { available: true }, eacLogin: { ...login, pending: { link, url: 'https://gateway.invalid/auth' } } })
const pendingNodes = node => Array.isArray(node) ? node.flatMap(pendingNodes)
  : node && typeof node === 'object' ? [node, ...pendingNodes(node.children ?? [])] : []
assert.ok(pendingNodes(pendingTree).some(node => node.props?.onClick === login.reopen && node.children.includes('eac.error.openCurrent')))
assert.ok(!pendingNodes(pendingTree).some(node => node.props?.href === 'https://gateway.invalid/auth'), '重开授权页必须交给系统浏览器')
const tree = EacAuth({ t, auth: { available: true, unverified: true }, eacLogin: { ...login, pending: null } })
assert.ok(JSON.stringify(tree).includes('eac.pillUnknown'))
assert.equal(JSON.stringify(tree).includes('eac.pillCompat'), false)
console.log('ok  UI: cancel/expiry clear saved links; unknown enforcement is not labeled as compatibility')
{
  let owner = { slots: [], index: 0 }
  const renderNotice = () => {
    active = owner; owner.index = 0
    return EacAuth({ t, auth: { available: true, authorized: false }, eacLogin: { ...login, busy: false, pending: null } })
  }
  const nodes = node => Array.isArray(node) ? node.flatMap(nodes)
    : node && typeof node === 'object' ? [node, ...nodes(node.children ?? [])] : []
  const button = (tree, text) => nodes(tree).find(node => node.children?.includes(text))
  let noticeTree = renderNotice()
  assert.ok(JSON.stringify(noticeTree).includes('eac.requestBodyNotice'))
  assert.equal(button(noticeTree, 'eac.login').props.disabled, false)
  const requestsBefore = startCalls + pollCalls + cancelCalls
  button(noticeTree, 'eac.requestBodyAck').props.onClick()
  noticeTree = renderNotice()
  assert.ok(JSON.stringify(noticeTree).includes('eac.requestBodyRecorded'))
  assert.equal(Number(privacyStorage.get('ofm.eac.body-ack:v1:/api/our-free-model')), clock)
  assert.equal(startCalls + pollCalls + cancelCalls, requestsBefore, 'acknowledgement stays in the browser')
  owner = { slots: [], index: 0 }
  assert.ok(JSON.stringify(renderNotice()).includes('eac.requestBodyRecorded'), 'the record survives a remount')
  privacyStorage.clear(); privacyStorageFails = true; owner = { slots: [], index: 0 }
  button(renderNotice(), 'eac.requestBodyAck').props.onClick()
  noticeTree = renderNotice()
  assert.ok(JSON.stringify(noticeTree).includes('eac.requestBodySaveFailed'))
  assert.equal(button(noticeTree, 'eac.login').props.disabled, false, 'storage failure must not block EAC')
  privacyStorageFails = false
  console.log('ok  UI: EAC body notice records explicit local acknowledgement without a request or login gate')
}
// The real hook calls the real Host collector while a response is deliberately
// late. No user file or remote credential is used by this integration fixture.
let localLogin = null, lateAcks = 0
const delayedLogin = deferred()
const collector = createEacLoginPoller({ credentialOf: () => credential, readUser: () => localLogin,
  writeUser: value => (localLogin = value), onSaved() {}, fetch: async url => {
    if (url.includes('/auth/ack?')) { lateAcks++; return new Response('{}') }
    await delayedLogin.promise
    return ok({ ackRequired: true })
  },
})
pollResult = async () => new Response(JSON.stringify(await collector.poll(link)))
cancelResult = () => new Response(JSON.stringify(collector.cancel(link)))
page = mount(); login = page.render(); await login.login(); login = page.render()
const collecting = firePoll(); await flush()
await login.cancel(); login = page.render()
delayedLogin.resolve(); await collecting
assert.equal(localLogin, null); assert.equal(lateAcks, 0)
assert.equal(login.pending, null); assert.equal(storage.size, 0)
page.unmount()
console.log('ok  UI + Host: cancelling during collection prevents both the late save and the ACK')

// Keep waiting on a manual start and surface a failed cancellation instead of
// pretending it succeeded. A retry is allowed after the Host becomes reachable.
opened = false
pollResult = () => new Response('{"status":"pending"}')
cancelResult = () => { throw Error('Host offline') }
page = mount(); login = page.render(); await login.login(); login = page.render()
assert.equal(login.notice, 'eac.openManually')
const beforeRetry = startCalls
await Promise.all([login.reopen(), login.reopen()])
assert.equal(reopenCalls, 1)
assert.equal(startCalls, beforeRetry)
assert.equal(page.render().notice, '')
await firePoll(); login = page.render(); assert.ok(login.pending)
await login.cancel(); login = page.render()
assert.ok(login.pending); assert.equal(login.notice, 'eac.cancelFailed')
cancelResult = () => new Response('{"ok":true}')
await login.cancel(); login = page.render(); assert.equal(login.pending, null)
page.unmount()
console.log('ok  UI: manual sign-in keeps its waiting link; failed cancellation retains a recoverable session')

page = mount(); login = page.render(); await login.login(); login = page.render()
cancelResult = () => { throw Error('cancellation response lost after Host accepted it') }
await login.cancel(); login = page.render(); assert.ok(login.pending)
pollResult = () => new Response('{"error":"cancelled"}', { status: 502 })
await firePoll(); login = page.render()
assert.equal(login.pending, null); assert.equal(storage.size, 0)
page.unmount()

page = mount(); login = page.render(); await login.login(); login = page.render()
cancelResult = () => new Response('{"status":"ok","login":"octocat"}')
const previousReloads = reloads
await login.cancel(); login = page.render()
assert.equal(login.pending, null); assert.equal(login.notice, 'done @octocat')
assert.equal(reloads, previousReloads + 1)
page.unmount()
console.log('ok  UI: lost cancellation acknowledgement converges; already committed login is reported honestly')

// Exercise the actual registered Host endpoints too, including the browser
// ordering. All outbound IO and the browser launcher are replaced for this
// fixture; the temporary home never shares real authorization or credentials.
{
  const { default: childProcess } = await import('node:child_process')
  const { syncBuiltinESMExports } = await import('node:module')
  const { EventEmitter } = await import('node:events')
  const { lane } = await import('../src/eac.js')
  const { callRoute, fakeContext, until } = await import('./lib/fake-kernel.mjs')
  const { mock } = await import('node:test')
  const previous = { home: process.env.DSH_HOME, upstream: process.env.OUR_FREE_MODEL_BASE, fetch: globalThis.fetch, execFile: childProcess.execFile, laneFetch: lane.fetch }
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-login-routes-'))
  const order = [], launches = [], routeDelivery = deferred()
  let ctx
  process.env.DSH_HOME = home
  process.env.OUR_FREE_MODEL_BASE = 'http://127.0.0.1:9'
  globalThis.fetch = async () => new Response('{"data":[]}')
  childProcess.execFile = (file, args, _options, callback) => {
    // Host startup also probes Windows account information with execFile.
    if (process.platform === 'win32' && path.basename(file).toLowerCase() === 'powershell.exe' && args[2] === '-EncodedCommand') {
      const command = Buffer.from(args[3], 'base64').toString('utf16le')
      // The Host opens EAC authorization through the desktop Shell so the
      // existing default-browser window is reused; other callers still use
      // Start-Process.
      if (command.startsWith('Start-Process -FilePath ') || command.includes('Shell.Application).ShellExecute(')) {
        order.push('browser')
        launches.push(command)
      }
    } else if (file === (process.platform === 'darwin' ? '/usr/bin/open' : 'xdg-open')) {
      order.push('browser')
      launches.push(args[0])
    }
    queueMicrotask(() => callback(null, '', ''))
    return new EventEmitter()
  }
  syncBuiltinESMExports()
  const registrationUrls = [], registrationHeaders = [], pollHeaders = []
  let statusAnswer = () => Response.json({})
  let listedModel = 'fixture/old-eac'
  let listings = 0
  lane.fetch = async (url, init) => {
    if (new URL(url).pathname.endsWith('/v1/models')) {
      listings++
      return Response.json({ data: [{ id: listedModel }] })
    }
    if (url.endsWith('/auth/status')) return statusAnswer()
    if (url.includes('/auth/github/start?')) { order.push('registered'); registrationUrls.push(url); registrationHeaders.push({ ...init?.headers }); return registeredReply() }
    if (url.includes('/auth/poll?')) { pollHeaders.push({ ...init?.headers }); await routeDelivery.promise; return boundOk({ ackRequired: true }) }
    return new Response('{"data":[]}')
  }
  try {
    const { apply, inject } = await import('../index.js')
    const routes = []
    ctx = fakeContext({ inject, profileContext: { name: 'desktop', home }, onRegister: route => routes.push(route) })
    mock.timers.enable({ apis: ['setInterval'] })
    apply(ctx, {})
    await until(() => routes.some(route => route.kind === 'prefix'), { what: 'EAC Host API' })
    const handler = routes.find(route => route.kind === 'prefix').handler
    const status = await callRoute(handler, 'GET', '/api/our-free-model/eac/status')
    assert.equal(status.json.unverified, true, 'an incomplete gateway status is not a denial')
    await verifyStatusFailures(async () => (await callRoute(handler, 'GET', '/api/our-free-model/eac/status')).json,
      next => { statusAnswer = next })
    const started = await callRoute(handler, 'POST', '/api/our-free-model/eac/login/start')
    assert.equal(started.status, 200); assert.equal(started.json.opened, true)
    assert.deepEqual(order, ['registered', 'browser'], 'Host registers the link before launching the system browser')
    if (process.platform === 'win32') {
      // The Host opens the authorization page through the desktop Shell so an
      // existing default-browser window is reused instead of a fresh profile.
      assert.equal(launches.length, 1)
      assert.ok(launches[0].includes("HKCU:\\Volatile Environment"), 'restores the desktop profile before launching')
      assert.equal(launches[0].split('\n').at(-1),
        `(New-Object -ComObject Shell.Application).ShellExecute('${started.json.url.replaceAll("'", "''")}', '', '', 'open', 1)`)
    } else assert.deepEqual(launches, [started.json.url])
    // The browser never holds the gateway's private CA (issue #965), so the URL
    // it opens must be http even though the seal only ever stores an https base;
    // our own registration hop keeps https and the embedded root.
    assert.match(started.json.url, /^http:\/\//, 'the system browser gets the http first hop')
    assert.match(registrationUrls[0], /^https:\/\//, 'the Host still registers over https with the embedded CA')
    assert.equal(new URL(registrationUrls[0]).pathname, '/eac/auth/github/start', 'the release gateway is mounted at /eac')
    assert.equal(new URL(started.json.url).pathname, '/eac/auth/github/start', 'the browser uses the same official mount')
    assert.equal(new URL(started.json.url).host, new URL(registrationUrls[0]).host, 'and the same host')
    const actualLink = started.json.link
    const reopened = await callRoute(handler, 'POST', `/api/our-free-model/eac/login/open?link=${actualLink}`)
    assert.deepEqual(reopened, started)
    assert.deepEqual(order, ['registered', 'browser', 'browser'])
    assert.equal(new URL(registrationUrls[0]).searchParams.get('link'), actualLink.replace('s256_', 's256.'))
    const collecting = callRoute(handler, 'GET', `/api/our-free-model/eac/login/poll?link=${actualLink}`)
    await flush()
    const cancelled = await callRoute(handler, 'POST', `/api/our-free-model/eac/login/cancel?link=${actualLink}`)
    assert.deepEqual(cancelled, { status: 200, json: { ok: true } })
    routeDelivery.resolve()
    assert.deepEqual(await collecting, { status: 409, json: { error: 'cancelled', code: 'EAC_LOGIN_CANCELLED' } })
    const verifier = pollHeaders[0]?.['x-ofm-login-verifier']
    assert.equal(challengeOf(verifier), registrationHeaders[0]['x-ofm-login-challenge'], 'the Host binds its registration to its poll (#1115)')
    assert.equal(JSON.stringify(started.json).includes(verifier), false, 'the page and the browser URL never carry the verifier')
    assert.equal(readEacUser(), null, 'the actual Host cancel route prevents local persistence')
    assert.equal((await callRoute(handler, 'POST', '/api/our-free-model/eac/login/cancel?link=bad')).status, 400)
    console.log('ok  Host routes: pre-registration precedes browser launch; real cancellation endpoint blocks a late token')
    statusAnswer = () => Response.json({ authorized: true, starred: true })
    const login = await callRoute(handler, 'POST', '/api/our-free-model/eac/login/start')
    const initialListings = listings
    await callRoute(handler, 'GET', `/api/our-free-model/eac/login/poll?link=${login.json.link}`)
    await until(() => listings > initialListings, { what: 'EAC listing after login' })
    await callRoute(handler, 'GET', '/api/our-free-model/eac/status')
    const picker = async () => (await ctx.__captured.adapters[0].adapter.listModels('our-free-model')).map(model => model.id)
    assert.ok((await picker()).includes(listedModel))
    const before = listings
    listedModel = 'fixture/new-eac'
    mock.timers.tick(30 * 60_000)
    await until(() => listings > before, { what: 'scheduled EAC listing' })
    await flush()
    assert.equal(listings, before + 1)
    const ids = await picker()
    assert.ok(ids.includes(listedModel) && !ids.includes('fixture/old-eac'))
    const summary = await callRoute(handler, 'GET', '/api/our-free-model/summary')
    assert.deepEqual(summary.json.catalog.filter(model => model.channel === 'eac').map(model => model.id), [listedModel])
    console.log('ok  30-minute EAC refresh replaces the old model in the Host picker and settings API')
  } finally {
    routeDelivery.resolve()
    for (const dispose of [...(ctx?.__disposers ?? [])].reverse()) await dispose()
    mock.timers.reset()
    await flush()
    globalThis.fetch = previous.fetch; lane.fetch = previous.laneFetch
    childProcess.execFile = previous.execFile; syncBuiltinESMExports()
    if (previous.home === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous.home
    if (previous.upstream === undefined) delete process.env.OUR_FREE_MODEL_BASE
    else process.env.OUR_FREE_MODEL_BASE = previous.upstream
    fs.rmSync(home, { recursive: true, force: true })
  }
}
console.log('eac-login-test: all checks passed')
