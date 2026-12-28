/**
 * The EAC lane's GitHub authorization gate, offline.
 *
 * The gate is the only thing standing between a distributed plugin (whose
 * signing secret any install can extract) and the relay credential the
 * gateway holds, so its contract is pinned here end to end:
 *
 * 1. **OAuth shape** — the start redirect carries the configured client id,
 *    the exact callback URL, `read:user`, and a signed state; a tampered or
 *    expired state, a bad link code, or an unconfigured gateway is refused.
 * 2. **Star verdict** — 204 mints a per-user token, 404 keeps the user on a
 *    recheck ticket that needs no second OAuth round, and the token is
 *    collectable by repeated polls until the pending window closes: a lost
 *    poll response is retried by the plugin instead of stranding the login,
 *    and the pending entry survives a gateway restart.
 * 3. **Enforcement** — with REQUIRE_USER_TOKEN=1 a chat turn without a valid
 *    token is 401 AuthorizationRequired *before* the relay is touched, a
 *    valid one reaches the relay, listings stay open, a removed star revokes
 *    at the next recheck, and logout kills the token. With the flag off (the
 *    compatibility window) turns pass exactly as before.
 * 4. **Storage** — users.json is 0600, never contains the GitHub token or the
 *    issued token in readable form, and the plugin side attaches the token to
 *    the lane's own wire.
 *
 * GitHub is a stub and the relay is a loopback HTTP server: no network, no
 * quota, nothing real is contacted.
 *
 * Run: node scripts/eac-auth-test.mjs
 */
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import https from 'node:https'
import os from 'node:os'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { Readable } from 'node:stream'

let failures = 0
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures++
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok ? '' : ` — got ${JSON.stringify(actual)}, want ${JSON.stringify(expected)}`}`)
}

process.env.OUR_FREE_MODEL_BASE ??= 'http://127.0.0.1:9'
const { createGatewayServer, resetAnalytics } = await import('../worker/gateway-node.mjs')
const { signSealedRequest, fetchSealedListing, lane, laneUser } = await import('../src/eac.js')
const { classifyFailure, CODE } = await import('../src/http.js')

const SIGNING = 'eac-auth-test-signing-secret-0123456789'
const STAR_REPO = 'Ebony-Vinyl/dsh-our-free-model'
const MODEL = 'deepseek-ai/deepseek-v4.1-flash'

// ── local stand-ins ──────────────────────────────────────────────────────────

/** The relay: /v1/models and a one-frame SSE chat turn. */
function startRelay() {
  const seen = []
  const server = http.createServer((req, res) => {
    let body = ''
    req.on('data', chunk => { body += chunk })
    req.on('end', () => {
      seen.push({ url: req.url, model: (() => { try { return JSON.parse(body).model } catch { return null } })() })
      if (req.url === '/v1/audio/speech') {
        res.writeHead(200, { 'content-type': 'audio/wav' })
        return res.end(Buffer.from([0, 255, 2, 196, 0, 128]))
      }
      if (req.url === '/v1/embeddings') {
        const clean = !req.headers['x-ofm-user'] && !req.headers['x-ofm-signature'] && !req.headers.cookie
          && req.headers.authorization === 'Bearer sk-relay-test'
        res.writeHead(clean ? 200 : 403, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ data: [{ embedding: [1] }] }))
      }
      if (req.url === '/v1/models') {
        res.writeHead(200, { 'content-type': 'application/json' })
        return res.end(JSON.stringify({ data: [{ id: MODEL }] }))
      }
      if (req.url === '/v1/chat/completions' && JSON.parse(body).model === 'private/chat') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write('data: {"model":"private/chat","choices":[{"delta":{"content":"start"}}]}\n\n')
        if (JSON.parse(body).messages?.length) return res.end('data: [DONE]\n\n')
        setImmediate(() => res.destroy())
        return
      }
      if (req.url === '/v1/chat/completions') {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ id: 'cmpl', model: MODEL, choices: [{ delta: { content: 'OK' } }] })}\n\n`)
        res.write('data: [DONE]\n\n')
        return res.end()
      }
      res.writeHead(404)
      res.end('not found')
    })
  })
  return { server, seen }
}

/** GitHub: code exchange, /user, and the starred check the state object steers. */
function makeGithubStub() {
  const state = { starred: false, ghToken: 'gho_test_token_value', fail: null, fatal: false }
  const calls = []
  const impl = async (url, init = {}) => {
    const href = String(url)
    calls.push({ url: href, method: init.method ?? 'GET' })
    if (state.fail !== null) throw new Error(state.fail)
    if (href === 'https://github.com/login/oauth/access_token') {
      return new Response(JSON.stringify({ access_token: state.ghToken, token_type: 'bearer', scope: 'read:user' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (href === 'https://api.github.com/user') {
      return new Response(JSON.stringify({ id: 4242, login: 'octocat', avatar_url: 'https://avatars.example/u/4242' }), { status: 200, headers: { 'content-type': 'application/json' } })
    }
    if (href === `https://api.github.com/user/starred/${STAR_REPO}`) {
      if (state.fatal === true) return new Response('unauthorized', { status: 401 })
      return new Response(null, { status: state.starred ? 204 : 404 })
    }
    return new Response('not found', { status: 404 })
  }
  return { impl, state, calls }
}

async function startGateway(github, patch = {}, upstreamPort = relay.port) {
  // `__dir` reuses a previous instance's directory (same users.json): that is
  // how the restart-persistence contract further down is tested.
  const { __dir: reuseDir, __now: authNow, ...rest } = patch
  const dir = reuseDir ?? fs.mkdtempSync(path.join(os.tmpdir(), 'eac-auth-'))
  const env = {
    UPSTREAM_URL: `http://127.0.0.1:${upstreamPort}/v1`,
    UPSTREAM_API_KEY: 'sk-relay-test',
    SIGNING_SECRETS: SIGNING,
    MOUNT_PREFIX: '/eac',
    GITHUB_CLIENT_ID: 'client-test-id',
    GITHUB_CLIENT_SECRET: 'client-test-secret',
    PUBLIC_ORIGIN: 'https://gateway.example',
    REQUIRE_STAR_REPO: STAR_REPO,
    USER_STORE_KEY: 'user-store-key-0123456789abcdefghijkl',
    USER_STORE_PATH: path.join(dir, 'users.json'),
    STATS_PATH: path.join(dir, 'stats.json'),
    ADMIN_TOKEN: 'admin-test',
    RATE_LIMIT_PER_MINUTE: '0',
    RATE_LIMIT_PER_DAY: '0',
    CONCURRENCY_PER_IP: '0',
    SSE_PRELUDE_SECONDS: '0',
    LOG_SALT: 'auth-test-salt',
    ...rest,
  }
  const server = createGatewayServer(env, { authFetch: github.impl, authNow })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { server, dir, base: `http://127.0.0.1:${server.address().port}/eac` }
}

const get = (url, headers = {}) => fetch(url, { headers, redirect: 'manual' })
const post = (url, headers = {}, body = '') => fetch(url, { method: 'POST', headers, body, redirect: 'manual' })

function signedHeaders(method, pathname, body) {
  return { 'content-type': 'application/json', accept: 'text/event-stream', ...signSealedRequest(SIGNING, { method, path: pathname, body }) }
}

const chatBody = JSON.stringify({ model: MODEL, messages: [{ role: 'user', content: 'hi' }], stream: true })

// ── 0. the plugin side of the wire ───────────────────────────────────────────
{
  const captured = []
  lane.fetch = async (url, init) => { captured.push({ url, headers: init.headers }); return { ok: true, status: 200, headers: { get: () => null }, body: null, text: async () => '{"data":[]}' } }
  const credential = { mode: 'worker', base: 'https://gw.example/eac/v1', signingSecret: SIGNING }
  laneUser.token = 'user-token-abc'
  await fetchSealedListing(credential)
  const withToken = captured.at(-1).headers
  check('the lane sends x-ofm-user when this install holds one', withToken['x-ofm-user'], 'user-token-abc')
  const expected = signSealedRequest(SIGNING, { method: 'GET', path: '/eac/v1/models', body: '' }, Number(withToken['x-ofm-timestamp']))
  check('the signature still covers method/path/body only', [withToken['x-ofm-signature'], withToken['x-ofm-timestamp'] !== undefined], [expected['x-ofm-signature'], true])
  const { postSealedStreamed } = await import('../src/eac.js')
  const requests = []
  lane.fetch = async (url, init) => {
    requests.push([url, init.method, init.body && JSON.parse(init.body).model])
    if (url.endsWith('/eac/models')) return Response.json({ data: [{ id: 'sample', kind: 'chat', x_ofm_recommended: true, x_ofm_sort_weight: 7, x_ofm_popular: true, x_ofm_badge: 'fast', privateField: 1 }] })
    if (url.endsWith('/models')) return Response.json({ data: [] }, { headers: { 'x-ofm-model-directory': '1' } })
    return new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } })
  }
  const listing = await fetchSealedListing(credential)
  check('managed marks only', listing.data[0], { id: 'eac-managed/sample', vision: false, x_ofm_recommended: true, x_ofm_popular: true, x_ofm_badge: 'fast', x_ofm_sort_weight: 7 })
  check('managed model directory is scoped', listing.data[0].id, 'eac-managed/sample')
  await postSealedStreamed({ credential, body: { model: listing.data[0].id, stream: true }, onData() {} })
  check('managed chat only uses the authenticated gateway', requests.at(-1), [credential.base + '/eac/chat/completions', 'POST', 'sample'])

  const aliases = [
    { id: 'bad/id', kind: 'vision' }, { id: 'Org/Model:V2', kind: 'chat' },
    ...[160, 161, 200].map(length => ({ id: 'a'.repeat(length), kind: 'chat' })),
  ]
  const invalid = ['', '/bad-id', ':bad', 'x y', 'x?', 'x'.repeat(201), 7].map(id => ({ id, kind: 'chat' }))
  const directory = [
    ...aliases.map(row => ({ ...row, privateField: 1 })), ...invalid,
    ...['image', 'embedding', 'safety'].map(kind => ({ id: kind, kind })),
  ]
  const send = lane.fetch
  lane.fetch = async (url, init) => url.endsWith('/eac/models') ? Response.json({ data: directory })
    : url.endsWith('/models?format=codex') ? Response.json({ data: [{ id: MODEL }] }, { headers: { 'x-ofm-model-directory': '1' } })
    : send(url, init)
  const rows = (await fetchSealedListing(credential)).data
  check('only public chat and vision aliases up to 200 characters join the shared listing', rows,
    [{ id: MODEL }, ...aliases.map(({ id, kind }) => ({ id: 'eac-managed/' + id, vision: kind === 'vision' }))])
  for (const { id } of rows.slice(1)) {
    await postSealedStreamed({ credential, body: { model: id, stream: true }, onData() {} })
    check('the gateway receives the complete alias ' + id, requests.at(-1),
      [credential.base + '/eac/chat/completions', 'POST', id.slice('eac-managed/'.length)])
  }

  const { STAR_REQUIRED_MESSAGE, carryFailure, forwardFailure } = await import('../src/http.js')
  const refusal = { error: { code: 'star_required', message: 'gateway detail' } }
  const denied = () => Response.json(refusal, { status: 403, headers: { 'retry-after': '7' } })
  const shared = () => Response.json({ data: [{ id: MODEL }] }, { headers: { 'x-ofm-model-directory': '1' } })
  const errorOf = promise => promise.then(() => ({}), error => error)
  const unavailable = 'model is not available on this lane'
  const retired = 'model unavailable'
  for (const [model, message, other] of [[MODEL, unavailable, retired], ['eac-managed/retired', retired, unavailable]]) {
    const payload = { error: { message } }
    let attempts = 0, frames = 0
    lane.fetch = async () => { attempts++; return Response.json(payload, { status: 403, headers: { 'retry-after': '7' } }) }
    const chat = current => errorOf(postSealedStreamed({ credential: current, body: { model, stream: true }, onData() { frames++ } }))
    const failure = await chat(credential)
    const wire = forwardFailure({ failure: carryFailure(failure) })
    check(model + ' worker model refusal stays a single 403 with no output or retry',
      [failure.code, wire.status, wire.error.type, wire.error.message, wire.retryAfterMs, attempts, frames],
      [CODE.permission, 403, 'permission_error', message, undefined, 1, 0])
    check(model + ' does not change listing failures', (await errorOf(fetchSealedListing(credential))).code, CODE.credential)
    lane.fetch = async () => Response.json(payload, { status: 403, headers: { 'proxy-authenticate': 'Basic' } })
    check(model + ' keeps proxy challenges separate', (await chat(credential)).code, CODE.credential)
    if (model === MODEL) {
      lane.fetch = async () => Response.json(payload, { status: 403 })
      check('direct relay denial retains its classification',
        (await chat({ mode: 'direct', base: credential.base, apiKey: 'fixture' })).code, CODE.credential)
    }
    for (const [status, body, expected] of [
      [401, payload, CODE.credential], [429, payload, CODE.quota], [503, payload, CODE.server],
      [403, { error: { message: other } }, CODE.credential], [403, { error: { message: message + ' ' } }, CODE.credential],
      [403, { error: { message, code: 'star_required' } }, CODE.starRequired],
      [403, { error: { message, type: 'authentication_error' } }, CODE.credential],
      [403, message, CODE.credential], [403, '<html>' + message + '</html>', CODE.client],
    ]) {
      lane.fetch = async () => typeof body === 'string' ? new Response(body, { status }) : Response.json(body, { status })
      check(model + ' keeps ' + status + ' ' + JSON.stringify(body), (await chat(credential)).code, expected)
    }
  }
  check('the Star code has no special meaning outside EAC', classifyFailure(403, refusal).code, CODE.credential)
  for (const mode of ['worker', 'direct']) {
    const current = mode === 'worker' ? credential : { mode, base: credential.base, apiKey: 'fixture' }
    let attempts = 0, frames = 0
    lane.fetch = async () => { attempts++; return denied() }
    const main = await errorOf(fetchSealedListing(current))
    const chat = await errorOf(postSealedStreamed({ credential: current, body: { model: MODEL }, onData() { frames++ } }))
    check(mode + ' refuses both requests once without output', [main.code, chat.code, attempts, frames], [CODE.starRequired, CODE.starRequired, 2, 0])
    const result = forwardFailure({ failure: carryFailure(chat) })
    check(mode + ' forwards a fixed Star refusal without retry delay',
      [result.status, result.error.type, result.error.code, result.error.message, result.retryAfterMs],
      [403, 'permission_error', 'star_required', STAR_REQUIRED_MESSAGE, undefined])
  }
  for (const [status, payload, expected] of [
    [401, refusal, CODE.credential], [403, { code: 'star_required' }, CODE.credential],
    [403, { error: { code: 'STAR_REQUIRED' } }, CODE.credential], [403, { error: { code: 'star_required ' } }, CODE.credential],
    [403, { error: { type: 'permission_error' } }, CODE.permission], [503, refusal, CODE.server], [200, refusal, CODE.server],
  ]) {
    lane.fetch = async () => Response.json(payload, { status })
    const main = await errorOf(fetchSealedListing(credential))
    const chat = await errorOf(postSealedStreamed({ credential, body: { model: MODEL }, onData() {} }))
    check('other EAC failures retain their classification ' + status, [main.code, chat.code], [expected, expected])
  }
  const paths = []
  lane.fetch = async url => {
    paths.push(url.slice(credential.base.length))
    return paths.length === 1 ? new Response(null, { status: 406 }) : denied()
  }
  check('format fallback still enforces the verdict', [(await errorOf(fetchSealedListing(credential))).code, paths],
    [CODE.starRequired, ['/models?format=codex', '/models']])
  const cancelled = await errorOf(fetchSealedListing(credential, { signal: AbortSignal.abort() }))
  check('a pre-cancelled listing makes no further requests', [cancelled.code, paths.length], [CODE.aborted, 2])
  for (const [name, response] of [
    ['401', () => Response.json(refusal, { status: 401 })],
    ['ordinary 403', () => Response.json({ code: 'star_required' }, { status: 403 })],
    ['HTML', () => new Response('<html>blocked</html>', { status: 403 })],
    ['503', () => Response.json(refusal, { status: 503 })],
    ['offline', () => { throw new Error('offline') }],
  ]) {
    lane.fetch = async url => url.endsWith('/eac/models') ? response() : shared()
    check('optional directory degrades on ' + name, (await fetchSealedListing(credential)).data, [{ id: MODEL }])
  }
  for (const path of ['/models?format=codex', '/eac/models']) {
    const controller = new AbortController()
    lane.fetch = async url => {
      if (!url.endsWith(path)) return shared()
      controller.abort()
      return denied()
    }
    check('caller cancellation wins over a late refusal on ' + path,
      (await errorOf(fetchSealedListing(credential, { signal: controller.signal }))).code, CODE.aborted)
  }
  lane.fetch = async (url, init) => { captured.push({ url, headers: init.headers }); return Response.json({ data: [] }) }
  laneUser.token = null
  await fetchSealedListing(credential)
  check('and sends none before login', captured.at(-1).headers['x-ofm-user'], undefined)
  laneUser.token = undefined
  lane.fetch = null
  const classified = classifyFailure(401, { error: { message: '需要 GitHub 授权：请在插件设置页用 GitHub 登录，并 star 仓库后使用 EAC 模型', type: 'AuthorizationRequired', reason: 'missing' } })
  check('the gate refusal gets its own code, not INVALID_CREDENTIAL', [classified.code, classified.reason], [CODE.authorization, 'missing'])
}

const relayHandle = startRelay()
const relay = { server: relayHandle.server, seen: relayHandle.seen, port: 0 }
await new Promise(resolve => relay.server.listen(0, '127.0.0.1', resolve))
relay.port = relay.server.address().port

// ── 0b. the gate's GitHub transport ─────────────────────────────────────────
// The gate speaks node:https, not the global fetch: measured on the live host,
// undici cannot open the connection to GitHub at all (UND_ERR_CONNECT_TIMEOUT)
// while node:https answers in milliseconds. Pinned here against a loopback
// server so the shape (status/text/json/headers.get) cannot drift.
{
  const { nodeFetch } = await import('../worker/auth-github.mjs')
  const got = await nodeFetch(`http://127.0.0.1:${relay.port}/v1/models`)
  check('nodeFetch reports status and parses JSON', [got.ok, got.status, (await got.json()).data[0].id], [true, 200, MODEL])
  const missing = await nodeFetch(`http://127.0.0.1:${relay.port}/nope`)
  check('and reports a non-2xx without throwing', [missing.ok, missing.status], [false, 404])
  const aborted = await nodeFetch(`http://127.0.0.1:${relay.port}/v1/models`, { signal: AbortSignal.abort() }).then(() => 'resolved', error => String(error?.message ?? error))
  check('an aborted signal rejects the call', /abort/i.test(aborted), true)
}

// ── 0c. the shipped root CA is pinned to the EAC HTTPS request ───────────────
// The replacement gateway is an IP literal behind Caddy's private 2026 ECC
// root. Trust must travel as a per-request `ca`, not as a process-wide
// NODE_EXTRA_CA_CERTS, and a missing anchor must fail closed.
{
  const { loadEacRootCa, lane } = await import('../src/eac.js')
  const expected = '9B:68:F3:19:32:19:0F:93:29:27:6E:86:9D:52:9F:BB:18:08:AA:E4:E5:A7:A0:A7:FB:83:15:81:94:88:6D:28'
  const certificate = new crypto.X509Certificate(loadEacRootCa())
  check('the shipped EAC root is the pinned CA, not a leaf', [certificate.fingerprint256, certificate.ca], [expected, true])
  let missing = 'no error'
  try { loadEacRootCa(new URL('./missing-eac-root-ca.crt', import.meta.url)) } catch (error) { missing = String(error?.message ?? error) }
  check('a missing trust store fails closed with a readable message', /trust store missing/.test(missing), true)

  const original = https.request
  const seen = []
  lane.fetch = null
  lane.proxy = null
  https.request = (options, callback) => {
    seen.push(options)
    const request = new EventEmitter()
    request.write = () => {}
    request.destroy = () => {}
    request.end = () => {
      const response = new Readable({ read() { this.push('{"data":[]}'); this.push(null) } })
      response.statusCode = 200
      response.headers = { 'content-type': 'application/json' }
      callback(response)
    }
    return request
  }
  try {
    await fetchSealedListing({ mode: 'worker', base: 'https://64.178.100.105/eac/v1', signingSecret: SIGNING })
  } finally {
    https.request = original
    lane.proxy = undefined
  }
  const options = seen.at(-1) ?? {}
  const roots = Array.isArray(options.ca) ? options.ca : []
  check('the EAC HTTPS request carries the pinned root CA', roots.some(entry => {
    try { return new crypto.X509Certificate(entry).fingerprint256 === expected } catch { return false }
  }), true)
  check('the request never disables certificate verification', options.rejectUnauthorized, undefined)
}

// ── 1. the OAuth surface ─────────────────────────────────────────────────────
const github = makeGithubStub()
let clockOffset = 0
const primary = await startGateway(github, {
  REQUIRE_USER_TOKEN: '1', __now: () => Date.now() + clockOffset,
  EAC_UPSTREAM_ROUTES: JSON.stringify({
    embeddings: true, speech: true, chat: true,
    models: { sample: { model: 'private/chat', kind: 'chat' }, 'sample-vector': { model: 'private/example', kind: 'embedding' } },
  }),
})
try {
  const started = await get(`${primary.base}/auth/github/start?link=${'a'.repeat(32)}`)
  const location = started.headers.get('location') ?? ''
  const authorize = new URL(location)
  check('start redirects to GitHub', [started.status, authorize.origin + authorize.pathname], [302, 'https://github.com/login/oauth/authorize'])
  check('with the configured client id and scope', [authorize.searchParams.get('client_id'), authorize.searchParams.get('scope')], ['client-test-id', 'read:user offline_access'])
  check('and the exact registered callback', authorize.searchParams.get('redirect_uri'), 'https://gateway.example/eac/auth/github/callback')
  check('and a state that is not the link itself', authorize.searchParams.get('state') !== 'a'.repeat(32) && authorize.searchParams.get('state').includes('.'), true)

  check('a bad link code is refused', (await get(`${primary.base}/auth/github/start?link=short`)).status, 400)
  check('poll before the callback is just pending', (await (await get(`${primary.base}/auth/poll?link=${'a'.repeat(32)}`)).json()).status, 'pending')
  check('a link the gate never opened is expired, not pending', (await (await get(`${primary.base}/auth/poll?link=${'f'.repeat(32)}`)).json()).status, 'expired')

  const callbackPath = `/eac/auth/github/callback?code=code-test&state=${encodeURIComponent(authorize.searchParams.get('state'))}`
  const tampered = await get(`http://127.0.0.1:${new URL(primary.base).port}/eac/auth/github/callback?code=code-test&state=${encodeURIComponent('x' + authorize.searchParams.get('state'))}`)
  check('a tampered state is refused', [tampered.status, (await tampered.text()).includes('授权已过期')], [400, true])

  // ── 2. the star verdict ────────────────────────────────────────────────────
  github.state.starred = false
  const unstarredPage = await get(`http://127.0.0.1:${new URL(primary.base).port}${callbackPath}`)
  const unstarredHtml = await unstarredPage.text()
  check('not starred: the page asks for the star, not for a re-login', [unstarredPage.status, unstarredHtml.includes('还差一步'), unstarredHtml.includes('/eac/auth/github/recheck?t=')], [200, true, true])
  const recheckUrl = new URL(/href="([^"]*recheck[^"]*)"/.exec(unstarredHtml)[1], 'https://gateway.example')
  const recheckPath = recheckUrl.pathname + recheckUrl.search
  check('poll reports the unstarred login', (await (await get(`${primary.base}/auth/poll?link=${'a'.repeat(32)}`)).json()).status, 'unstarred')

  github.state.starred = true
  const rechecked = await get(`http://127.0.0.1:${new URL(primary.base).port}${recheckPath}`)
  check('recheck after starring grants without a new OAuth round', [rechecked.status, (await rechecked.text()).includes('已确认 Star')], [200, true])

  const collected = await (await get(`${primary.base}/auth/poll?link=${'a'.repeat(32)}`)).json()
  check('poll hands the token over', [collected.status, collected.login, typeof collected.token === 'string' && collected.token.length >= 32], ['ok', 'octocat', true])
  // 收取是幂等的：一次领取的响应可能在半路死掉（源站重启/代理掐断都会变成
  // 520），客户端只能靠再轮询一次自救——一次性领取把这种抖动变成永久卡死。
  const recollected = await (await get(`${primary.base}/auth/poll?link=${'a'.repeat(32)}`)).json()
  check('and again, until the window closes', [recollected.status, recollected.token === collected.token], ['ok', true])

  const token = collected.token
  const statusWith = await (await get(`${primary.base}/auth/status`, { 'x-ofm-user': token })).json()
  check('status reports the authorization', [statusWith.authorized, statusWith.login, statusWith.required, statusWith.configured], [true, 'octocat', true, true])
  check('status without a token is honest', (await (await get(`${primary.base}/auth/status`)).json()).authorized, false)

  // ── 3. storage ─────────────────────────────────────────────────────────────
  const storeText = fs.readFileSync(path.join(primary.dir, 'users.json'), 'utf8')
  const mode = fs.statSync(path.join(primary.dir, 'users.json')).mode & 0o777
  check('users.json holds neither the github token nor the issued token', [storeText.includes(github.state.ghToken), storeText.includes(token)], [false, false])
  check('it holds the issued token hashed instead', storeText.includes(crypto.createHash('sha256').update(token).digest('hex')), true)
  // Windows has no POSIX mode bits to check — writeFileSync's mode is a no-op
  // there, and the repo's own JsonStore makes the same trade.
  check('and it is 0600 where the platform has modes', process.platform === 'win32' || mode === 0o600, true)

  // ── 3b. a completed login survives a gateway restart ───────────────────────
  // The live host restarts its gateway (deploys, panel actions, the old
  // watch-mode restart storm that caused HTTP 520 mid-login): a login between
  // callback and collect must not evaporate with the process.
  {
    const reborn = await startGateway(github, { __dir: primary.dir, REQUIRE_USER_TOKEN: '1' })
    try {
      const after = await (await get(`${reborn.base}/auth/poll?link=${'a'.repeat(32)}`)).json()
      check('the pending token is still collectable after a restart', [after.status, after.token === token, after.login], ['ok', true, 'octocat'])
      check('the user it belongs to is still authorized', (await (await get(`${reborn.base}/auth/status`, { 'x-ofm-user': token })).json()).authorized, true)
    } finally {
      reborn.server.close()
    }
  }

  // ── 4. enforcement ─────────────────────────────────────────────────────────
  const chatPath = '/eac/v1/chat/completions'
  const withoutToken = await post(`${primary.base}/v1/chat/completions`, signedHeaders('POST', chatPath, chatBody), chatBody)
  const withoutPayload = await withoutToken.json()
  check('a chat turn without a token is refused before the relay', [withoutToken.status, withoutPayload.error?.type, withoutPayload.error?.reason], [401, 'AuthorizationRequired', 'missing'])
  const unknownToken = await post(`${primary.base}/v1/chat/completions`, { ...signedHeaders('POST', chatPath, chatBody), 'x-ofm-user': 'not-a-real-token' }, chatBody)
  check('an unknown token is refused too', [unknownToken.status, (await unknownToken.json()).error?.reason], [401, 'unknown'])

  const relayCallsBefore = relay.seen.length
  const allowed = await post(`${primary.base}/v1/chat/completions`, { ...signedHeaders('POST', chatPath, chatBody), 'x-ofm-user': token }, chatBody)
  const allowedText = await allowed.text()
  check('a valid token reaches the relay and streams', [allowed.status, allowedText.includes('OK'), relay.seen.length > relayCallsBefore], [200, true, true])

  const listing = await get(`${primary.base}/v1/models`, signedHeaders('GET', '/eac/v1/models', ''))
  check('signing a listing without signing in is insufficient', listing.status, 401)
  const models = await get(primary.base + '/v1/models', { ...signedHeaders('GET', '/eac/v1/models', ''), 'x-ofm-user': token })
  check('verified user can read the shared listing', models.status, 200)
  const callModel = (route, body, user, type = 'application/json') => {
    const method = body === null ? 'GET' : 'POST'
    const headers = { ...signedHeaders(method, '/eac/v1/eac/' + route, body ?? ''), 'content-type': type,
      ...(user ? { 'x-ofm-user': user } : {}), cookie: 'test=private' }
    return fetch(primary.base + '/v1/eac/' + route, { method, headers, body })
  }
  const vectorBody = JSON.stringify({ model: 'sample-vector', input: ['offline'] })
  const before = relay.seen.length
  check('protected listing needs a user grant', (await callModel('models', null)).status, 401)
  check('protected generation needs a user grant', (await callModel('embeddings', vectorBody)).status, 401)
  const directory = await callModel('models', null, token)
  check('listing only discloses public aliases', await directory.json(), { data: [{ id: 'sample', kind: 'chat' }, { id: 'sample-vector', kind: 'embedding' }] })
  check('an unknown alias is refused', (await callModel('embeddings', '{"model":"unlisted"}', token)).status, 403)
  check('no upstream call before a verified request', relay.seen.length, before)
  const paused = await callModel('structured/predictions', '{}', token)
  check('unconfigured capability does not dispatch', [paused.status, relay.seen.length], [503, before])
  const interrupted = await callModel('chat/completions', JSON.stringify({ model: 'sample', stream: true }), token)
  const frames = await interrupted.text()
  check('an interrupted stream reports a clean failure without a second call',
    [frames.includes('EAC_UPSTREAM_FAILED'), frames.includes('private/'), relay.seen.length - before], [true, false, 1])
  const normal = await callModel('chat/completions', JSON.stringify({
    model: 'sample', stream: true, messages: [{ role: 'user', content: 'offline' }],
  }), token)
  const normalFrames = await normal.text()
  check('complete stream reports only the public alias and terminates once',
    [normalFrames.includes('"model":"sample"'), normalFrames.includes('private/'), normalFrames.split('[DONE]').length], [true, false, 2])
  const result = await callModel('embeddings', vectorBody, token)
  check('only the server attaches the upstream credential and private model id', [result.status, relay.seen.at(-1)?.model], [200, 'private/example'])
  const audio = await callModel('audio/speech', Buffer.from([45,45,0,0xff,0xfe,0]), token, 'multipart/form-data; boundary=offline')
  check('binary transport survives signing, relay, and response streaming',
    [audio.status, [...new Uint8Array(await audio.arrayBuffer())]], [200, [0, 255, 2, 196, 0, 128]])

  // ── 5. revocation paths ────────────────────────────────────────────────────
  github.state.starred = false
  await primary.server.authGate.recheckUser('4242', true)
  check('removing the star also revokes the capability directory', (await callModel('models', null, token)).status, 401)
  const afterUnstar = await post(`${primary.base}/v1/chat/completions`, { ...signedHeaders('POST', chatPath, chatBody), 'x-ofm-user': token }, chatBody)
  const afterUnstarPayload = await afterUnstar.json()
  check('a removed star ends access at the next recheck', [afterUnstar.status, afterUnstarPayload.error?.reason, /star/.test(afterUnstarPayload.error?.message ?? '')], [401, 'unstarred', true])

  github.state.starred = true
  await primary.server.authGate.recheckUser('4242', true)
  const restored = await post(`${primary.base}/v1/chat/completions`, { ...signedHeaders('POST', chatPath, chatBody), 'x-ofm-user': token }, chatBody)
  check('starring again restores it', restored.status, 200)

  const loggedOut = await (await post(`${primary.base}/auth/logout`, { 'x-ofm-user': token })).json()
  const afterLogout = await post(`${primary.base}/v1/chat/completions`, { ...signedHeaders('POST', chatPath, chatBody), 'x-ofm-user': token }, chatBody)
  check('logout revokes the token', [loggedOut.ok, afterLogout.status], [true, 401])

  // A failed check pauses protected calls without revoking the stored session.
  // A definitive denial still revokes the user.
  const again = await get(`${primary.base}/auth/github/start?link=${'b'.repeat(32)}`)
  const state2 = new URL(again.headers.get('location')).searchParams.get('state')
  await get(`http://127.0.0.1:${new URL(primary.base).port}/eac/auth/github/callback?code=c2&state=${encodeURIComponent(state2)}`)
  const token2 = (await (await get(`${primary.base}/auth/poll?link=${'b'.repeat(32)}`)).json()).token
  github.state.fail = 'network down'
  await primary.server.authGate.recheckUser('4242', true)
  check('an inconclusive recheck cannot open the new directory', (await callModel('models', null, token2)).status, 403)
  const transient = await post(`${primary.base}/v1/chat/completions`, { ...signedHeaders('POST', chatPath, chatBody), 'x-ofm-user': token2 }, chatBody)
  check('the old chat path cannot route around a failed check', transient.status, 403)
  github.state.fail = null
  github.state.fatal = true
  await primary.server.authGate.recheckUser('4242', true)
  check('transient recheck cooldown preserves the previous verdict', primary.server.authGate.check(token2).ok, true)
  clockOffset += 61_000
  await primary.server.authGate.recheckUser('4242', true)
  const afterFatal = await post(`${primary.base}/v1/chat/completions`, { ...signedHeaders('POST', chatPath, chatBody), 'x-ofm-user': token2 }, chatBody)
  check('a revoked GitHub authorization ends access', [afterFatal.status, (await afterFatal.json()).error?.reason], [401, 'unstarred'])
} finally {
  primary.server.authGate.close()
  await new Promise(resolve => primary.server.close(resolve))
}

// Retained delivery survives a lost response and requires the matching token.
{
  const gh = makeGithubStub()
  gh.state.starred = true
  const retained = await startGateway(gh, { REQUIRE_USER_TOKEN: '1' })
  const authorize = async (link, proof = {}) => {
    const start = await get(`${retained.base}/auth/github/start?link=${link}`)
    const state = new URL(start.headers.get('location')).searchParams.get('state')
    await get(`${retained.base}/auth/github/callback?code=${crypto.randomUUID()}&state=${encodeURIComponent(state)}`)
    return (await get(`${retained.base}/auth/poll?link=${link}&retain=1`, proof)).json()
  }
  try {
    const otherLink = 's'.repeat(32)
    const { createEacLoginLink, createEacLoginPoller, eacLoginStartUrl } = await import('../src/eac-login.js')
    const { directFetch } = await import('../src/eac.js')
    const localLink = createEacLoginLink()
    const credential = { mode: 'worker', base: `${retained.base}/v1` }
    const link = new URL(eacLoginStartUrl(credential, localLink)).searchParams.get('link')
    const sent = {}
    const preparing = createEacLoginPoller({
      credentialOf: () => credential,
      readUser: () => null, writeUser: () => { throw Error('preparation must not save a user') },
      onSaved() {}, fetch: (url, init) => { Object.assign(sent, init?.headers); return directFetch(url, init) },
    })
    check('Host registers manual browser login through the actual gateway', await preparing.prepare(localLink), { ok: true })
    check('the registered link is pending before the system browser opens', await preparing.poll(localLink), { status: 'pending' })
    // The Host's pinned registration bound this link (#1115). The raw requests
    // below speak for that Host, so they carry the verifier it just polled with.
    const proof = { 'x-ofm-login-verifier': sent['x-ofm-login-verifier'] }
    check('the Host bound the link: its poll verifier hashes to its registered challenge',
      crypto.createHash('sha256').update(proof['x-ofm-login-verifier'] ?? '').digest('base64url'), sent['x-ofm-login-challenge'])
    check('so the link alone no longer collects the Host-registered delivery', (await get(`${retained.base}/auth/poll?link=${link}&retain=1`)).status, 403)
    const first = await authorize(link, proof)
    const retry = await (await get(`${retained.base}/auth/poll?link=${link}&retain=1`, proof)).json()
    check('retained delivery repeats the same token after a lost response', [first.status, first.ackRequired, retry.token === first.token], ['ok', true, true])
    await get(`${retained.base}/auth/github/start?link=${link}`)
    const reopened = await (await get(`${retained.base}/auth/poll?link=${link}&retain=1`, proof)).json()
    check('reopening a registered browser entry does not erase completed delivery', [reopened.status, reopened.token === first.token], ['ok', true])
    const restarted = await startGateway(gh, { __dir: retained.dir, REQUIRE_USER_TOKEN: '1' })
    try {
      const recovered = await (await get(`${restarted.base}/auth/poll?link=${link}&retain=1`, proof)).json()
      check('retained delivery survives a gateway restart', [recovered.status, recovered.token === first.token, recovered.ackRequired], ['ok', true, true])
    } finally {
      restarted.server.authGate.close()
      await new Promise(resolve => restarted.server.close(resolve))
    }
    const other = await authorize(otherLink)
    check('a different valid user token cannot ACK another delivery', (await post(`${retained.base}/auth/ack?link=${link}`, { 'x-ofm-user': other.token, ...proof })).status, 401)
    check('an unauthenticated ACK is refused', (await post(`${retained.base}/auth/ack?link=${link}`, proof)).status, 401)
    check('failed ACK leaves the original delivery collectable', (await (await get(`${retained.base}/auth/poll?link=${link}&retain=1`, proof)).json()).token === first.token, true)
    check('matching ACK succeeds', (await post(`${retained.base}/auth/ack?link=${link}`, { 'x-ofm-user': first.token, ...proof })).status, 200)
    check('matching ACK is idempotent', (await post(`${retained.base}/auth/ack?link=${link}`, { 'x-ofm-user': first.token, ...proof })).status, 200)
    check('ACK removes pending delivery', (await (await get(`${retained.base}/auth/poll?link=${link}&retain=1`, proof)).json()).status, 'expired')
    const confirmedRestart = await startGateway(gh, { __dir: retained.dir, REQUIRE_USER_TOKEN: '1' })
    try {
      check('ACK removal is persisted across a gateway restart', (await (await get(`${confirmedRestart.base}/auth/poll?link=${link}&retain=1`, proof)).json()).status, 'expired')
    } finally {
      confirmedRestart.server.authGate.close()
      await new Promise(resolve => confirmedRestart.server.close(resolve))
    }
    await post(`${retained.base}/auth/logout`, { 'x-ofm-user': other.token })
    check('a revoked token cannot be redelivered', (await (await get(`${retained.base}/auth/poll?link=${otherLink}&retain=1`)).json()).status, 'expired')
    check('a revoked token cannot ACK', (await post(`${retained.base}/auth/ack?link=${otherLink}`, { 'x-ofm-user': other.token })).status, 401)
  } finally {
    retained.server.authGate.close()
    await new Promise(resolve => retained.server.close(resolve))
  }
}

// Exercise the actual Host collector, Node transport, disk persistence and
// gateway together. GitHub is stubbed; all HTTP stays on loopback.
{
  const { createEacLoginPoller } = await import('../src/eac-login.js')
  const { directFetch } = await import('../src/eac.js')
  const { readEacUser, writeEacUser } = await import('../src/eac-user.js')
  const previousHome = process.env.DSH_HOME
  const clientHome = fs.mkdtempSync(path.join(os.tmpdir(), 'eac-host-delivery-'))
  process.env.DSH_HOME = clientHome
  const gh = makeGithubStub(); gh.state.starred = true
  const gateway = await startGateway(gh, { REQUIRE_USER_TOKEN: '1' })
  try {
    const link = 'h'.repeat(32)
    const start = await get(`${gateway.base}/auth/github/start?link=${link}`)
    const state = new URL(start.headers.get('location')).searchParams.get('state')
    await get(`${gateway.base}/auth/github/callback?code=host-delivery&state=${encodeURIComponent(state)}`)
    let savedBeforeAck = false, ackStatus = null
    const collector = createEacLoginPoller({
      credentialOf: () => ({ mode: 'worker', base: `${gateway.base}/v1` }),
      readUser: readEacUser, writeUser: writeEacUser, onSaved() {},
      fetch: async (url, init) => {
        if (url.includes('/auth/ack?')) savedBeforeAck = readEacUser()?.token === init.headers['x-ofm-user']
        const response = await directFetch(url, init)
        if (url.includes('/auth/ack?')) ackStatus = response.status
        return response
      },
    })
    const result = await collector.poll(link)
    const saved = readEacUser()
    check('real Host collection saves before the gateway ACK', [result.status, savedBeforeAck, ackStatus], ['ok', true, 200])
    check('the actual Host response contains no user token', typeof result.token, 'undefined')
    const status = await (await get(`${gateway.base}/auth/status`, { 'x-ofm-user': saved?.token ?? '' })).json()
    check('the saved local token authorizes against the real gateway', [status.authorized, status.required], [true, true])
    check('gateway delivery is removed after Host confirmation', (await (await get(`${gateway.base}/auth/poll?link=${link}&retain=1`)).json()).status, 'expired')
    check('the Host still completes a retry of its lost local response', (await collector.poll(link)).status, 'ok')
  } finally {
    if (previousHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previousHome
    gateway.server.authGate.close()
    await new Promise(resolve => gateway.server.close(resolve))
    fs.rmSync(clientHome, { recursive: true, force: true })
    fs.rmSync(gateway.dir, { recursive: true, force: true })
  }
}

// Use the real gate with a controlled clock to prove retained TTL and unstar.
{
  const { createAuthGate } = await import('../worker/auth-github.mjs')
  const gh = makeGithubStub(); gh.state.starred = true
  let clock = Date.now()
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eac-delivery-expiry-'))
  const gate = createAuthGate({ GITHUB_CLIENT_ID: 'test', GITHUB_CLIENT_SECRET: 'test', USER_STORE_KEY: SIGNING, REQUIRE_USER_TOKEN: '1', MOUNT_PREFIX: '/eac' }, { now: () => clock, fetchImpl: gh.impl, storePath: path.join(dir, 'users.json'), log() {} })
  const server = http.createServer((req, res) => gate.handle(req, res, new URL(req.url, 'http://localhost')))
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const base = `http://127.0.0.1:${server.address().port}/eac`
  const authorize = async link => {
    const start = await get(`${base}/auth/github/start?link=${link}`)
    const state = new URL(start.headers.get('location')).searchParams.get('state')
    await get(`${base}/auth/github/callback?code=ttl&state=${encodeURIComponent(state)}`)
  }
  try {
    const link = 't'.repeat(32)
    await authorize(link)
    clock += 14 * 60_000
    await get(`${base}/auth/github/start?link=${link}`)
    clock += 60_000 + 1
    check('retained delivery expires after 15 minutes', (await (await get(`${base}/auth/poll?link=${link}&retain=1`)).json()).status, 'expired')
    await authorize('u'.repeat(32))
    gh.state.starred = false
    await gate.recheckUser('4242', true)
    check('removed star prevents retained token redelivery', (await (await get(`${base}/auth/poll?link=${'u'.repeat(32)}&retain=1`)).json()).status, 'expired')
  } finally {
    gate.close(); await new Promise(resolve => server.close(resolve)); fs.rmSync(dir, { recursive: true, force: true })
  }
}

// ── 5b. PKCE-style redemption binding (#1115) ────────────────────────────────
// The link is not a secret: the browser's first hop is plain http and the http
// callback's state carries it readably. A link the Host pre-registered with
// x-ofm-login-challenge must therefore answer nothing, and deliver nothing, to
// a request without the matching verifier - through the callback, the
// unstarred ticket, a lapsed row and a gateway restart - while a link
// registered without a challenge (older plugins) keeps link-only delivery.
{
  const { createAuthGate } = await import('../worker/auth-github.mjs')
  const { OAuthGovernor } = await import('../worker/oauth-governor.mjs')
  const gh = makeGithubStub()
  let clock = Date.now(), ip = 0
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'eac-binding-'))
  const storePath = path.join(dir, 'users.json')
  const env = { GITHUB_CLIENT_ID: 'test', GITHUB_CLIENT_SECRET: 'test', USER_STORE_KEY: SIGNING, REQUIRE_USER_TOKEN: '1', MOUNT_PREFIX: '/eac' }
  // Every request gets its own address: the per-IP auth limiter is section 9's
  // subject, and this block sends more than one window's worth.
  const boot = async () => {
    // No OAuth request spacing: the failed-callback case below is followed at
    // once by another token exchange, which the default governor would delay.
    const gate = createAuthGate(env, { now: () => clock, fetchImpl: gh.impl, storePath, log() {}, clientIpOf: () => `198.51.100.${++ip % 250}`,
      oauthGovernor: new OAuthGovernor({ now: () => clock, spacingMs: 0, refreshSpacingMs: 0 }) })
    const server = http.createServer((req, res) => gate.handle(req, res, new URL(req.url, 'http://localhost')))
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
    return { gate, server, base: `http://127.0.0.1:${server.address().port}/eac` }
  }
  const stop = async ({ gate, server }) => { gate.close(); await new Promise(resolve => server.close(resolve)) }
  const verifier = crypto.randomBytes(32).toString('base64url')
  const challenge = crypto.createHash('sha256').update(verifier).digest('base64url')
  const proof = { 'x-ofm-login-verifier': verifier }
  const registration = { 'x-ofm-login-challenge': challenge }
  const wrong = { 'x-ofm-login-verifier': crypto.randomBytes(32).toString('base64url') }
  let live = await boot()
  const poll = async (link, headers = {}) => {
    const response = await get(`${live.base}/auth/poll?link=${link}&retain=1`, headers)
    return { status: response.status, binding: response.headers.get('x-ofm-login-binding'), body: await response.json() }
  }
  const startLogin = (link, headers) => get(`${live.base}/auth/github/start?link=${link}`, headers)
  const callback = async link => {
    const start = await startLogin(link) // the browser's hop: no header
    const state = new URL(start.headers.get('location')).searchParams.get('state')
    return get(`${live.base}/auth/github/callback?code=${crypto.randomUUID()}&state=${encodeURIComponent(state)}`)
  }
  try {
    const bound = 's256.' + 'k'.repeat(32), late = 's256.' + 'l'.repeat(32), legacy = 'm'.repeat(32)
    check('a malformed challenge is refused instead of creating an unbound link',
      (await get(`${live.base}/auth/github/start?link=${bound}`, { 'x-ofm-login-challenge': 'not-a-sha256' })).status, 400)
    const confirmed = await startLogin(bound, registration)
    check('the pinned pre-registration explicitly confirms its binding', [confirmed.status, confirmed.headers.get('x-ofm-login-binding')], [302, 's256'])
    const attacker = crypto.randomBytes(32).toString('base64url')
    const hijack = crypto.createHash('sha256').update(attacker).digest('base64url')
    const repeated = await startLogin(bound, { 'x-ofm-login-challenge': hijack })
    check('reopening a link with a different challenge receives no binding confirmation', [repeated.status, repeated.headers.get('x-ofm-login-binding')], [302, null])
    const refused = await poll(bound)
    check('poll without the verifier is refused with no status and no token', [refused.status, refused.body.status, refused.body.token], [403, undefined, undefined])
    check('a wrong verifier is refused', (await poll(bound, wrong)).status, 403)
    check('the observer\'s own challenge did not replace the binding', (await poll(bound, { 'x-ofm-login-verifier': attacker })).status, 403)
    check('the right verifier sees the waiting link', (await poll(bound, proof)).body.status, 'pending')

    gh.state.starred = true
    await callback(bound)
    for (let i = 0; i < 5; i++) await poll(bound, wrong)
    const stolen = await poll(bound)
    check('after the callback the link alone still gets no token', [stolen.status, stolen.body.token], [403, undefined])
    const delivered = await poll(bound, proof)
    check('refused polls neither consume nor delete it: the verifier collects the token', [delivered.body.status, typeof delivered.body.token, delivered.body.ackRequired], ['ok', 'string', true])
    check('the authenticated poll confirms the protocol', delivered.binding, 's256')
    const oldClient = await startLogin(legacy)
    check('a legacy client gets its own explicitly unbound transaction', [oldClient.status, oldClient.headers.get('x-ofm-login-binding')], [302, null])

    const storeText = fs.readFileSync(storePath, 'utf8')
    check('users.json keeps the challenge, never the verifier', [storeText.includes(challenge), storeText.includes(verifier)], [true, false])
    const { bindings, ...olderStore } = JSON.parse(storeText)
    check('the binding is persisted on the delivery and its callback', [
      olderStore.pending[bound].binding,
      Object.values(olderStore.callbacks).find(row => row.link === bound)?.binding,
    ], [bindings[bound], bindings[bound]])
    check('the legacy marker is explicit on disk', olderStore.pending[legacy].binding, { required: false })

    // Model the previous writer's schema: ordinary rows survive while the
    // separate binding index is discarded. A row rebuilt by that writer may
    // also lack its inline marker.
    const rewritten = 's256.' + 'w'.repeat(32)
    const invalid = 's256.' + 'i'.repeat(32)
    const unknownLegacy = 'u'.repeat(32)
    olderStore.pending[rewritten] = { status: 'waiting', exp: olderStore.pending[bound].exp }
    olderStore.pending[invalid] = { ...olderStore.pending[rewritten], binding: { ...bindings[bound], challenge: 'invalid' } }
    olderStore.pending[unknownLegacy] = { ...olderStore.pending[rewritten] }
    await stop(live)
    fs.writeFileSync(storePath, JSON.stringify(olderStore))
    live = await boot()
    check('a restart with the older store schema preserves proof on a bound delivery',
      [(await poll(bound)).status, (await poll(bound, proof)).body.token === delivered.body.token], [403, true])
    check('unknown and malformed binding rows require a new login',
      [(await poll(rewritten, proof)).body.status, (await poll(invalid, proof)).body.status, (await poll(unknownLegacy)).body.status],
      ['expired', 'expired', 'expired'])
    check('the explicitly legacy transaction continues after rollback storage rewriting', (await poll(legacy)).body.status, 'pending')
    await callback(legacy)
    check('the legacy client can finish and collect its own delivery', (await poll(legacy)).body.status, 'ok')

    const ack = headers => post(`${live.base}/auth/ack?link=${bound}`, headers)
    check('ACK with the right token but no verifier is refused', (await ack({ 'x-ofm-user': delivered.body.token })).status, 401)
    check('ACK with a wrong verifier is refused', (await ack({ 'x-ofm-user': delivered.body.token, ...wrong })).status, 401)
    check('a refused ACK leaves the delivery in place', (await poll(bound, proof)).body.status, 'ok')
    const confirm = { 'x-ofm-user': delivered.body.token, ...proof }
    const backup = storePath + '.bak'
    fs.renameSync(storePath, backup)
    fs.mkdirSync(storePath) // Force the atomic rename to fail.
    try {
      check('ACK returns 503 when it cannot persist the removal', (await ack(confirm)).status, 503)
      check('an ACK write failure leaves the original delivery on disk', JSON.parse(fs.readFileSync(backup, 'utf8')).pending[bound].status, 'ok')
    } finally {
      fs.rmdirSync(storePath)
      fs.renameSync(backup, storePath)
    }
    check('after storage recovers the same delivery is still available', (await poll(bound, proof)).body.status, 'ok')
    check('ACK with token and verifier confirms and can be repeated', [(await ack(confirm)).status, (await ack(confirm)).status], [200, 200])
    check('the durable store no longer contains the confirmed delivery', JSON.parse(fs.readFileSync(storePath, 'utf8')).pending[bound], undefined)
    check('and removes the delivery', (await poll(bound, proof)).body.status, 'expired')

    // A bound link stays bound after its row is gone. The page keeps offering
    // the same http login URL and browser history keeps it, so a header-less
    // reopen (the user's or the observer's) must re-create the row under the
    // original challenge, never as a link-only one.
    const reopened = await get(`${live.base}/auth/github/start?link=${bound}`)
    check('a delivered link reopened without the header comes back bound', [reopened.status, (await poll(bound)).status, (await poll(bound, proof)).body.status], [302, 403, 'pending'])
    // A failed callback drops the waiting row; an observer then re-registers
    // under its own challenge and the user's browser finishes the login.
    const dropped = 's256.' + 'n'.repeat(32)
    await get(`${live.base}/auth/github/start?link=${dropped}`, { 'x-ofm-login-challenge': challenge })
    gh.state.fail = 'ECONNRESET'
    await callback(dropped)
    gh.state.fail = null
    check('a failed callback drops the bound row', (await poll(dropped, proof)).body.status, 'expired')
    check('an observer re-registering a dropped link is answered like the browser', (await get(`${live.base}/auth/github/start?link=${dropped}`, { 'x-ofm-login-challenge': hijack })).status, 302)
    await callback(dropped)
    check('the re-created row is still bound to the Host\'s challenge, not the observer\'s',
      [(await poll(dropped)).status, (await poll(dropped, { 'x-ofm-login-verifier': attacker })).status, (await poll(dropped, proof)).body.status], [403, 403, 'ok'])

    // Unstarred: the row lapses before the star lands; the 30-minute ticket
    // must not let the recheck grant an unbound, link-only delivery.
    gh.state.starred = false
    check('a second link binds too', (await get(`${live.base}/auth/github/start?link=${late}`, { 'x-ofm-login-challenge': challenge })).status, 302)
    const recheck = /href="[^"]*(\/auth\/github\/recheck\?t=[^"]+)"/.exec(await (await callback(late)).text())[1]
    const unstarred = await poll(late)
    check('the unstarred verdict and login stay hidden without the verifier', [unstarred.status, unstarred.body.status, unstarred.body.login], [403, undefined, undefined])
    check('the verifier sees the unstarred verdict', (await poll(late, proof)).body.status, 'unstarred')
    clock += 16 * 60_000
    check('the unstarred row lapses after 15 minutes', (await poll(late, proof)).body.status, 'expired')
    gh.state.starred = true
    await get(`${live.base}${recheck}`)
    check('a late recheck grant stays bound to the original challenge', [(await poll(late)).status, (await poll(late, proof)).body.status], [403, 'ok'])

    const expiring = 's256.' + 'e'.repeat(32)
    check('a new bound link can be registered for the expiry boundary', (await startLogin(expiring, registration)).status, 302)
    const expiry = JSON.parse(fs.readFileSync(storePath, 'utf8')).pending[expiring].binding.exp
    clock = expiry - 60_000
    gh.state.starred = false
    const nearExpiry = await callback(expiring)
    const nearExpiryRecheck = /href="[^"]*(\/auth\/github\/recheck\?t=[^"]+)"/.exec(await nearExpiry.text())?.[1]
    check('the reopened transaction issues a review ticket before the deadline', [nearExpiry.status, typeof nearExpiryRecheck], [200, 'string'])
    clock = expiry - 1
    check('the delivery is usable immediately before its binding expires', (await poll(expiring, proof)).body.status, 'unstarred')
    clock = expiry
    check('at the binding deadline the delivery, browser restart and review ticket all stop',
      [(await poll(expiring, proof)).body.status, (await startLogin(expiring)).status, (await get(`${live.base}${nearExpiryRecheck}`)).status],
      ['expired', 400, 400])
  } finally {
    await stop(live); fs.rmSync(dir, { recursive: true, force: true })
  }
}

// ── 6. the compatibility window ──────────────────────────────────────────────
{
  const githubWindow = makeGithubStub()
  const window = await startGateway(githubWindow, { REQUIRE_USER_TOKEN: '0' })
  try {
    const turned = await post(`${window.base}/v1/chat/completions`, signedHeaders('POST', '/eac/v1/chat/completions', chatBody), chatBody)
    check('with enforcement off a tokenless turn still passes', turned.status, 200)
    const status = await (await get(`${window.base}/auth/status`)).json()
    check('and the status says so', [status.required, status.configured], [false, true])
  } finally {
    window.server.authGate.close()
    await new Promise(resolve => window.server.close(resolve))
  }
}

// ── 7. per-account ceilings ──────────────────────────────────────────────────
{
  const githubCeiling = makeGithubStub()
  githubCeiling.state.starred = true
  const ceiling = await startGateway(githubCeiling, { REQUIRE_USER_TOKEN: '1', TOKEN_RATE_LIMIT_PER_MINUTE: '1' })
  try {
    const started = await get(`${ceiling.base}/auth/github/start?link=${'c'.repeat(32)}`)
    const state = new URL(started.headers.get('location')).searchParams.get('state')
    await get(`http://127.0.0.1:${new URL(ceiling.base).port}/eac/auth/github/callback?code=c3&state=${encodeURIComponent(state)}`)
    const token = (await (await get(`${ceiling.base}/auth/poll?link=${'c'.repeat(32)}`)).json()).token
    const first = await post(`${ceiling.base}/v1/chat/completions`, { ...signedHeaders('POST', '/eac/v1/chat/completions', chatBody), 'x-ofm-user': token }, chatBody)
    const second = await post(`${ceiling.base}/v1/chat/completions`, { ...signedHeaders('POST', '/eac/v1/chat/completions', chatBody), 'x-ofm-user': token }, chatBody)
    check('the account ceiling trips on the second turn', [first.status, second.status], [200, 429])
  } finally {
    ceiling.server.authGate.close()
    await new Promise(resolve => ceiling.server.close(resolve))
  }
}

// ── 7b. a rejected turn must not spend a concurrency slot ───────────────────
// The per-account ceiling exists so a shared token cannot multiply itself by
// moving IPs. Its rejection path runs *after* the per-IP gate has already taken
// the request's slot, so a rejection that skips the release leaks one per-IP
// slot per hit: a handful of account-429s from other machines would lock the
// victim's own IP out with zero real turns in flight. Pinned here: every
// account-ceiling refusal says so, and after the held turn drains, a fresh
// turn from the same IP passes with nothing stuck in the counters.
{
  let releaseHeld = () => {}
  const held = new Promise(resolve => { releaseHeld = resolve })
  let relaySeen = 0
  const holdRelay = http.createServer((req, res) => {
    if (req.url === '/v1/chat/completions') {
      relaySeen += 1
      void held.then(() => {
        res.writeHead(200, { 'content-type': 'text/event-stream' })
        res.write(`data: ${JSON.stringify({ id: 'cmpl', model: MODEL, choices: [{ delta: { content: 'OK' } }] })}\n\n`)
        res.write('data: [DONE]\n\n')
        res.end()
      })
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ data: [{ id: MODEL }] }))
  })
  await new Promise(resolve => holdRelay.listen(0, '127.0.0.1', resolve))
  const holdPort = holdRelay.address().port

  const githubLeak = makeGithubStub()
  githubLeak.state.starred = true
  const leak = await startGateway(
    githubLeak,
    { REQUIRE_USER_TOKEN: '1', CONCURRENCY_PER_IP: '3', TOKEN_CONCURRENCY_PER_USER: '1' },
    holdPort)
  try {
    const started = await get(`${leak.base}/auth/github/start?link=${'e'.repeat(32)}`)
    const state = new URL(started.headers.get('location')).searchParams.get('state')
    await get(`http://127.0.0.1:${new URL(leak.base).port}/eac/auth/github/callback?code=c4&state=${encodeURIComponent(state)}`)
    const token = (await (await get(`${leak.base}/auth/poll?link=${'e'.repeat(32)}`)).json()).token
    const headers = { ...signedHeaders('POST', '/eac/v1/chat/completions', chatBody), 'x-ofm-user': token }
    const chatPath = '/eac/v1/chat/completions'

    const heldTurn = post(`${leak.base}/v1/chat/completions`, headers, chatBody)
    // The held turn must be parked inside the gateway (slot taken, upstream
    // waiting) before the rejections fire, or they would race it for the
    // account's single slot.
    while (relaySeen < 1) await new Promise(resolve => setTimeout(resolve, 20))
    for (let i = 0; i < 5; i += 1) {
      const rejected = await post(`${leak.base}/v1/chat/completions`, headers, chatBody)
      const payload = await rejected.json()
      check(`rejection ${i + 1} names the account ceiling, not a phantom IP one`,
        [rejected.status, /this account/.test(payload.error?.message ?? ''), /this IP/.test(payload.error?.message ?? '')],
        [429, true, false])
    }
    releaseHeld()
    check('the held turn finishes with its slot intact', (await heldTurn).status, 200)

    const fresh = await post(`${leak.base}/v1/chat/completions`, headers, chatBody)
    check('and a fresh turn from the same IP passes — no leaked slots', fresh.status, 200)
  } finally {
    leak.server.authGate.close()
    await new Promise(resolve => leak.server.close(resolve))
    await new Promise(resolve => holdRelay.close(resolve))
  }
}

// ── 8. an unconfigured gateway says so instead of guessing ───────────────────
{
  const githubOff = makeGithubStub()
  const off = await startGateway(githubOff, { GITHUB_CLIENT_ID: '', GITHUB_CLIENT_SECRET: '' })
  try {
    const page = await get(`${off.base}/auth/github/start?link=${'d'.repeat(32)}`)
    check('start without OAuth credentials answers 503 with a readable page', [page.status, (await page.text()).includes('未就绪')], [503, true])
  } finally {
    off.server.authGate.close()
    await new Promise(resolve => off.server.close(resolve))
  }
}

// ── 9. auth rate-limiter resists spoofed forwarded headers ───────────────────
{
  const githubRate = makeGithubStub()
  const rateGw = await startGateway(githubRate, {})
  try {
    let lastStatus = 0
    for (let i = 1; i <= 31; i += 1) {
      const response = await get(`${rateGw.base}/auth/status`, { 'x-forwarded-for': `10.4.0.${i}, 203.0.113.44` })
      lastStatus = response.status
    }
    check('auth rate limit trips on the 31st request despite spoofed left X-Forwarded-For', lastStatus, 429)

    // Direct connection from a non-loopback peer must ignore X-Forwarded-For entirely.
    let directStatus = 0
    const statusUrl = new URL('http://127.0.0.1/eac/auth/status')
    for (let i = 1; i <= 31; i += 1) {
      const fakeReq = {
        method: 'GET',
        headers: { 'x-forwarded-for': `198.51.100.${i}` },
        socket: { remoteAddress: '198.51.100.7' },
      }
      const fakeRes = {
        writeHead(status) { directStatus = status },
        end() {},
      }
      rateGw.server.authGate.handle(fakeReq, fakeRes, statusUrl)
    }
    check('untrusted non-loopback peer cannot spoof X-Forwarded-For on auth routes', directStatus, 429)

    // Unit edge checks for createClientIpResolver options.
    const { createClientIpResolver } = await import('../worker/auth-github.mjs')
    const customProxy = createClientIpResolver({ TRUSTED_PROXIES: '10.0.0.5', TRUST_CF_CONNECTING_IP: '1' })
    check('TRUSTED_PROXIES + TRUST_CF_CONNECTING_IP honors CF-Connecting-IP from listed proxy',
      customProxy({ socket: { remoteAddress: '::ffff:10.0.0.5' }, headers: { 'cf-connecting-ip': '203.0.113.77', 'x-forwarded-for': '198.51.100.1' } }),
      '203.0.113.77')
    check('TRUSTED_PROXIES still rejects forwarded headers from unlisted peers',
      customProxy({ socket: { remoteAddress: '10.0.0.6' }, headers: { 'cf-connecting-ip': '203.0.113.77', 'x-forwarded-for': '198.51.100.1' } }),
      '10.0.0.6')
    const defaultResolver = createClientIpResolver({ TRUST_PROXY_HOPS: 'not-a-number' })
    check('invalid TRUST_PROXY_HOPS falls back to 1 hop from the right and handles array headers',
      defaultResolver({ socket: { remoteAddress: '::ffff:127.0.0.1' }, headers: { 'x-forwarded-for': ['10.0.0.1', '203.0.113.88'] } }),
      '203.0.113.88')
    const threeHops = createClientIpResolver({ TRUST_PROXY_HOPS: '3' })
    check('hops larger than X-Forwarded-For length clamps to the leftmost forwarded entry',
      threeHops({ socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-forwarded-for': '203.0.113.99' } }),
      '203.0.113.99')
  } finally {
    rateGw.server.authGate.close()
    await new Promise(resolve => rateGw.server.close(resolve))
  }
}

resetAnalytics()
await new Promise(resolve => relay.server.close(resolve))
await import('./eac-callback-test.mjs')
console.log(failures === 0 ? '\neac-auth-test: all checks passed' : `\neac-auth-test: ${failures} check(s) FAILED`)
process.exit(failures === 0 ? 0 : 1)
