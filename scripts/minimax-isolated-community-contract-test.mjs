import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import ts from 'typescript'
import { registerHooks } from 'node:module'
import { fileURLToPath } from 'node:url'

const root = new URL('../vendor/channel-pack/src/', import.meta.url).href
const kernel = new URL('./lib/channel-pack-kernel.mjs', import.meta.url).href
const hooks = registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('@deepseek-ai/')) return { url: kernel, shortCircuit: true }
    if (context.parentURL?.startsWith(root) && specifier.endsWith('.js')) {
      const url = new URL(specifier.replace(/\.js$/, '.ts'), context.parentURL).href
      if (fs.existsSync(fileURLToPath(url))) return { url, shortCircuit: true }
    }
    return next(specifier, context)
  },
  load(url, context, next) {
    if (url.startsWith(root) && url.endsWith('.ts')) return {
      format: 'module', shortCircuit: true,
      source: ts.transpileModule(fs.readFileSync(fileURLToPath(url), 'utf8'), {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
      }).outputText,
    }
    return next(url, context)
  },
})
try {
  const oauth = await import('../vendor/channel-pack/src/minimax-oauth.ts')
  const { MINIMAX, MINIMAX_INTL } = await import('../vendor/channel-pack/src/minimax-product.ts')
  const { MinimaxAuth, parseMinimaxModelsPayload } = await import('../vendor/channel-pack/src/minimax-auth.ts')
  const calls = []
  const fetcher = async (url, init) => {
    calls.push({ url, body: new URLSearchParams(init.body) })
    if (url.endsWith('/device/code')) return Response.json({ device_code: 'fixture-device', user_code: 'fixture-user', verification_uri: 'https://example.invalid/', expires_in: 60, interval: 1 })
    return Response.json({ access_token: 'fixture-access', refresh_token: 'fixture-refresh', token_type: 'Bearer', expires_in: 3600, scope: 'agent.default' })
  }
  const device = await oauth.startMinimaxDeviceAuthorization(fetcher, MINIMAX)
  const grant = await oauth.pollMinimaxDeviceToken(device, { fetcher, product: MINIMAX })
  assert.equal(grant.access_token, 'fixture-access')
  assert.equal(calls[0].url, 'https://account.minimax.cn/oauth2/device/code')
  assert.equal(calls[1].body.get('device_code'), 'fixture-device')
  assert.equal(calls[1].body.get('user_code'), null)
  const fixture = { providers: [{ providerId: 'minimax', config: {
    models: { 'MiniMax-M4': { name: 'M4', limit: { context: 400000, output: 128000 }, context_window_options: [400000, 1000000] }, 'MiniMax-M3': { name: 'M3' } },
    model_order: ['MiniMax-M4', 'MiniMax-M3'], whitelist: ['MiniMax-M4', 'MiniMax-M3'],
  } }] }
  const models = parseMinimaxModelsPayload(fixture)
  assert.equal(models[0].id, 'MiniMax-M4')
  assert.equal(models[0].contextWindow, 1_000_000)
  assert.ok(models.some(model => model.id === 'MiniMax-M3'))
  const alternative = oauth.parseMinimaxDeviceAuthorization({ user_code: 'fixture-user', verification_url: 'https://example.invalid/', expired_in: Date.now() + 60_000, interval: 10 })
  const withoutDeadline = { device_code: 'fixture-device', user_code: 'fixture-user', verification_uri: 'https://example.invalid/' }
  assert.equal(oauth.parseMinimaxDeviceAuthorization(withoutDeadline)?.expiresInSec, 600, 'missing lifetime uses the bounded sign-in window')
  for (const bad of [{ expires_in: 0 }, { expires_in: -1 }, { expired_in: Date.now() - 1000 }, { expires_in: 'bad' }]) {
    assert.equal(oauth.parseMinimaxDeviceAuthorization({ ...withoutDeadline, ...bad }), undefined, 'an invalid or expired lifetime is not missing')
  }
  assert.ok(alternative, 'accept MiniMax user-code device flow')
  assert.equal(oauth.buildMinimaxPollBody(alternative, MINIMAX_INTL).get('user_code'), 'fixture-user')
  assert.equal(oauth.buildMinimaxPollBody(alternative, MINIMAX_INTL).get('device_code'), null)
  assert.equal(alternative.intervalSec, 0.01)
  assert.equal(oauth.parseMinimaxTokenGrant({ access_token: 'fixture-access', expires_in: 3600 }).access_token, 'fixture-access')
  assert.throws(() => oauth.parseMinimaxTokenGrant({ access_token: 'fixture-access', expires_in: 3600, token_type: 'Basic' }), /token_type/)
  assert.throws(() => oauth.parseMinimaxTokenGrant({ access_token: 'fixture-access' }), /expires_in/)
  let pollCount = 0
  const alternateGrant = await oauth.pollMinimaxDeviceToken(alternative, { product: MINIMAX_INTL, sleep: async () => {}, fetcher: async (_url, init) => {
    const body = new URLSearchParams(init.body)
    assert.equal(body.get('user_code'), 'fixture-user')
    assert.equal(body.get('device_code'), null)
    return ++pollCount === 1 ? Response.json({ status: 'pending' }) : Response.json({ access_token: 'fixture-alt', expires_in: 3600 })
  } })
  assert.equal(alternateGrant.access_token, 'fixture-alt')
  assert.equal(pollCount, 2)
  // #1371: keep the same international device session through short outages.
  const token = { access_token: 'fixture-final', expires_in: 3600 }
  async function pollSequence(responses, overrides = {}) {
    let index = 0
    const delays = []
    try {
      return await oauth.pollMinimaxDeviceToken(alternative, {
        product: MINIMAX_INTL,
        sleep: async ms => delays.push(ms),
        fetcher: async (url, init) => {
          assert.equal(new URL(url).origin, MINIMAX_INTL.accountHost)
          assert.equal(new URLSearchParams(init.body).get('user_code'), 'fixture-user')
          assert.ok(index < responses.length, 'unexpected extra token request')
          return responses[index++]()
        }, ...overrides,
      })
    } finally {
      assert.equal(index, responses.length, 'expected number of token requests')
      if (!overrides.sleep) assert.equal(delays.length, index - 1)
    }
  }
  const invalid400 = () => new Response('edge not ready', { status: 400 })
  const cutBody = () => new Response(new ReadableStream({
    start(controller) { controller.error(new TypeError('fixture connection closed')) },
  }))
  const pendingGrant = () => Response.json({ error: 'authorization_pending' }, { status: 400 })
  const okToken = () => Response.json(token)
  for (const product of [MINIMAX, MINIMAX_INTL]) {
    const responses = [invalid400, pendingGrant, () => Response.json({ status: 'slow_down' }),
      () => Response.json({ error: 'temporarily_unavailable' }, { status: 503 }), okToken]
    const delays = [], requests = []
    const device = { ...oauth.parseMinimaxDeviceAuthorization(withoutDeadline), codeVerifier: 'fixture-verifier' }
    await oauth.pollMinimaxDeviceToken(device, {
      product, sleep: async ms => delays.push(ms),
      fetcher: async (url, init) => {
        assert.equal(new URL(url).origin, product.accountHost)
        requests.push(String(init.body))
        return responses.shift()()
      },
    })
    assert.deepEqual(delays, [10000, 5000, 10000, 20000])
    assert.equal(new Set(requests).size, 1, 'a short outage must not replace the device session')
    assert.equal(new URLSearchParams(requests[0]).get('code_verifier'), 'fixture-verifier')
    assert.equal(new URLSearchParams(requests[0]).get('device_code'), 'fixture-device')
    let slept = 0, count = 0
    await assert.rejects(oauth.pollMinimaxDeviceToken({ ...device, expiresInSec: 2 }, {
      product, now: () => slept, sleep: async ms => { slept += ms },
      fetcher: async () => { count++; return invalid400() },
    }), oauth.MinimaxLoginExpiredError)
    assert.deepEqual([count, slept], [1, 2000], 'no request may leave after the device deadline')
  }
  const restored = await pollSequence([invalid400, cutBody, () => Response.json({}, { status: 503 }),
    pendingGrant, invalid400, () => Response.json({ status: 'slow_down' }), okToken])
  assert.equal(restored.access_token, token.access_token)
  await assert.rejects(pollSequence(Array(4).fill(invalid400)), /400/)
  for (const [error, failure] of [['access_denied', oauth.MinimaxLoginCancelledError],
    ['expired_token', oauth.MinimaxLoginExpiredError], ['invalid_grant', /授权失败/]]) {
    for (const status of [200, 400, 503]) {
      await assert.rejects(pollSequence([() => Response.json({ ...token, error }, { status })]), failure)
    }
  }
  let clock = 0
  await assert.rejects(pollSequence([() => { clock = 90_000; return okToken() }], { now: () => clock }),
    oauth.MinimaxLoginExpiredError)
  function assertPlainRequest(input, init) {
    const url = new URL(input)
    for (const key of ['uuid', 'device_id', 'client', 'browser_name', 'device_platform']) assert.equal(url.searchParams.has(key), false)
    const headers = new Headers(init.headers)
    assert.equal(headers.has('yy'), false)
    assert.doesNotMatch(headers.get('user-agent') ?? '', /Mozilla/)
  }
  const modelUrls = []
  const auth = new MinimaxAuth({ provide() {}, logger: { warn() {} } }, { product: MINIMAX_INTL, fetchImpl: async (url, init) => { assertPlainRequest(url, init); modelUrls.push(new URL(url)); return Response.json(fixture) } })
  await auth.fetchModelsWith({ access_token: 'fixture-access' })
  assert.equal(modelUrls[0].searchParams.get('region'), 'en')
  const { minimaxSiteFetch } = await import('../vendor/channel-pack/src/minimax-network.ts')
  const { createChannelFetch } = await import('../vendor/channel-pack/src/channel-fetch.ts')
  for (const code of ['ECONNRESET', 'ETIMEDOUT']) {
    let attempts = 0
    const network = createChannelFetch({ platform: 'linux', environment: {}, fetchImpl: async () => {
      if (++attempts === 1) throw new TypeError('fetch failed', { cause: Object.assign(new Error('fixture'), { code }) })
      return okToken()
    } })
    try {
      const restored = await oauth.pollMinimaxDeviceToken(alternative, {
        product: MINIMAX_INTL, sleep: async () => {}, fetcher: minimaxSiteFetch(network.fetch),
      })
      assert.equal(restored.access_token, token.access_token)
      assert.equal(attempts, 2, 'the actual channel transport wraps network exceptions')
    } finally { await network.close() }
  }
  for (const status of [408, 429, 503]) {
    const restored = await pollSequence([() => Response.json({ error: 'upstream_unavailable' }, { status }), okToken])
    assert.equal(restored.access_token, token.access_token)
  }
  const redirectCalls = []
  const siteFetch = minimaxSiteFetch(async (url, init) => {
    redirectCalls.push({ url, init })
    if (redirectCalls.length === 1) return new Response(null, { status: 307, headers: { location: '/next' } })
    return Response.json({ ok: true })
  })
  assert.equal((await siteFetch('https://agent.minimax.io/start', { method: 'POST', body: '{}', headers: { authorization: 'Bearer fixture' } })).status, 200)
  assert.equal(redirectCalls[1].init.method, 'POST')
  assert.equal(redirectCalls[1].init.body, '{}')
  assert.equal(redirectCalls[1].init.headers.get('authorization'), 'Bearer fixture')
  let crossCalls = 0
  const crossSite = minimaxSiteFetch(async () => { crossCalls++; return new Response(null, { status: 307, headers: { location: 'https://agent.minimaxi.com/redirect' } }) })
  await assert.rejects(crossSite('https://agent.minimax.io/start', { headers: { authorization: 'Bearer fixture' } }), /另一站点/)
  assert.equal(crossCalls, 1, 'regional redirects must never forward the login to the other host')
  const { consumeMinimaxSse } = await import('../vendor/channel-pack/src/minimax-messages.ts')
  let cancelled = false
  const controller = new AbortController()
  const hangingBody = new ReadableStream({ cancel() { cancelled = true } })
  const pending = (async () => { for await (const _ of consumeMinimaxSse({ body: hangingBody, signal: controller.signal })) {} })()
  controller.abort()
  await assert.rejects(pending, error => error.name === 'AbortError')
  assert.equal(cancelled, true, 'abort cancels the pending upstream read')
  const { MinimaxAdapter } = await import('../vendor/channel-pack/src/minimax-adapter.ts')
  let access = 'fixture-old', refreshTarget, refreshReason
  const sentTokens = []
  const mini = new MinimaxAdapter({ credentialRef: 'fixture', product: MINIMAX_INTL,
    resolveCredential: async () => ({ access_token: access, expires_at: String(Date.now() + 3600000) }),
    currentAccountId: () => 'account-b',
    accountPool: { resolveCredentialForAccount: async () => ({ access_token: access }) },
    refresh: async (id, reason) => { refreshTarget = id; refreshReason = reason; access = 'fixture-new' },
    fetchImpl: async (_url, init) => {
      assertPlainRequest(_url, init)
      sentTokens.push(new Headers(init.headers).get('authorization'))
      if (sentTokens.length === 1) return new Response('expired', { status: 401 })
      return new Response('event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}\n\nevent: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"ok"}}\n\nevent: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\nevent: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"end_turn"}}\n\n')
    },
  })
  const miniChunks = []
  for await (const chunk of mini.stream({ model: mini.listAllModels()[0].id, messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] })) miniChunks.push(chunk)
  assert.deepEqual(sentTokens, ['Bearer fixture-old', 'Bearer fixture-new'])
  assert.equal(refreshTarget, 'account-b')
  assert.equal(refreshReason, 'auth')
  assert.ok(miniChunks.some(chunk => chunk.type === 'text-delta' && chunk.text === 'ok'))

  // ── #1335：签到请求签名、到账复核与未确认结果 ──────────────────────────
  const md5 = value => createHash('md5').update(value, 'utf8').digest('hex')
  const signSecret = 'I*7Cf%WZ#S&%1RlZJ&C2'
  const expectedSignature = (timestamp, body = '') => md5(`${timestamp}${signSecret}${body}`)
  const expectedYy = (rawUrl, body, nowMs) => {
    const url = new URL(rawUrl)
    return md5(`${encodeURIComponent(url.pathname + url.search)}_${body ?? '{}'}${md5(String(nowMs))}ooui`)
  }
  const verifySignedHeaders = (rawUrl, headers, body) => {
    const url = new URL(rawUrl)
    const unix = url.searchParams.get('unix')
    assert.match(unix ?? '', /^\d+$/)
    const timestamp = Math.floor(Number(unix) / 1000)
    assert.equal(headers.get('x-timestamp'), String(timestamp))
    assert.equal(headers.get('x-signature'), expectedSignature(headers.get('x-timestamp'), body ?? ''))
    assert.equal(headers.get('yy'), expectedYy(rawUrl, body, Number(unix)))
    assert.match(headers.get('user-agent'), /^Mozilla.*Chrome\//)
    assert.match(headers.get('authorization'), /^Bearer fixture-/)
    assert.match(url.searchParams.get('uuid'), /^[a-f0-9]{8}-[a-f0-9]{4}-8[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/)
    assert.match(url.searchParams.get('device_id'), /^[1-9]\d{7}$/)
    assert.equal(url.searchParams.has('token'), false)
    assert.equal(headers.get('accept'), 'application/json')
    assert.equal(headers.get('content-type'), 'application/json')
    for (const [name, expected] of Object.entries({
      device_platform: 'web', is_desktop: '1', desktop_version: '0.6.12',
      biz_id: '3', app_id: '3001', version_code: '22201', browser_name: 'Chrome', client: 'web', os_name: 'macOS',
    })) assert.equal(url.searchParams.get(name), expected, name)
    assert.ok(url.searchParams.get('timezone_offset'), 'timezone_offset')
    assert.ok(url.searchParams.get('sys_language'), 'sys_language')
    assert.ok(url.searchParams.get('lang'), 'lang')
    assert.ok(url.searchParams.get('os_name'), 'os_name')
  }
  const signinPanel = (todayStatus = 2) => ({
    scene: 2,
    days: Array.from({ length: 7 }, (_, index) => ({
      day_no: index + 1, points: 400, bonus_points: 0, is_today: index === 1,
      status: index === 1 ? todayStatus : index === 0 ? 3 : 1,
    })),
  })
  const { buildMinimaxSignedRequest } = await import('../vendor/channel-pack/src/minimax.ts')
  const fixedNow = 1_766_100_000_123
  const fixedOptions = {
    accessToken: 'fixture-sign-token', product: MINIMAX, userId: '10086', timezoneId: 'Asia/Shanghai',
    nowMs: fixedNow, timezoneOffsetSec: 28800, lang: 'zh', platform: 'linux',
  }
  const signedGet = buildMinimaxSignedRequest({ ...fixedOptions, path: '/minimax-cloud/api/v1/signin/status', method: 'GET' })
  const signedPost = buildMinimaxSignedRequest({ ...fixedOptions, path: '/minimax-cloud/api/v1/signin/claim', method: 'POST', body: '{}' })
  verifySignedHeaders(signedGet.url, signedGet.headers, undefined)
  verifySignedHeaders(signedPost.url, signedPost.headers, '{}')
  assert.equal(new URL(signedGet.url).searchParams.get('unix'), String(fixedNow))
  assert.equal(new URL(signedGet.url).searchParams.get('timezone_offset'), '28800')
  assert.equal(new URL(signedGet.url).searchParams.get('user_id'), '10086')
  assert.equal(new URL(signedGet.url).searchParams.get('timezone_id'), 'Asia/Shanghai')
  assert.equal(signedGet.body, undefined)
  assert.equal(signedPost.body, '{}')
  assert.notEqual(signedGet.headers.get('x-signature'), signedPost.headers.get('x-signature'))
  const signedIntl = buildMinimaxSignedRequest({
    ...fixedOptions, product: MINIMAX_INTL, path: '/minimax-cloud/api/v1/signin/status', method: 'GET',
    timezoneId: undefined, lang: undefined,
  })
  assert.equal(new URL(signedIntl.url).searchParams.get('lang'), 'en')
  verifySignedHeaders(signedIntl.url, signedIntl.headers, undefined)
  const checkinDevice = request => ['uuid', 'device_id'].map(key => new URL(request.url).searchParams.get(key))
  const statusRequest = overrides => buildMinimaxSignedRequest({
    ...fixedOptions, path: '/minimax-cloud/api/v1/signin/status', method: 'GET', ...overrides,
  })
  assert.deepEqual(checkinDevice(signedGet), checkinDevice(signedPost))
  assert.deepEqual(checkinDevice(signedGet), checkinDevice(statusRequest({ accessToken: 'fixture-refreshed' })))
  for (const other of [signedIntl, statusRequest({ userId: '10087' })]) {
    checkinDevice(other).forEach((value, index) => assert.notEqual(value, checkinDevice(signedGet)[index]))
  }
  const unknown = accessToken => statusRequest({ userId: '0', accessToken })
  assert.notDeepEqual(checkinDevice(unknown('fixture-a')), checkinDevice(unknown('fixture-b')))
  assert.ok(!unknown('fixture-a').url.includes('fixture-a'))
  assert.equal(new URL(signedIntl.url).searchParams.has('timezone_id'), false)

  const { fetchMinimaxSigninStatus, claimMinimaxDailyCheckin } = await import('../vendor/channel-pack/src/minimax-credits.ts')
  const statusCalls = []
  const statusFetcher = async (input, init = {}) => {
    const rawUrl = String(input)
    const url = new URL(rawUrl)
    const headers = new Headers(init.headers)
    statusCalls.push({ path: url.pathname, rawUrl, headers, init })
    if (url.pathname === '/v1/api/user/info') {
      assert.equal(headers.get('user-agent'), 'MiniMaxCode')
      assert.equal(url.searchParams.has('uuid'), false)
      assert.equal(url.searchParams.get('client'), 'mcode')
      assert.equal(url.searchParams.get('device_platform'), 'mcode')
      assert.equal(url.searchParams.get('user_id'), '0')
      assert.equal(url.searchParams.has('timezone_id'), false)
      assert.equal(headers.get('x-signature'), expectedSignature(headers.get('x-timestamp'), ''))
      assert.equal(headers.get('yy'), expectedYy(rawUrl, undefined, Number(url.searchParams.get('unix'))))
      return Response.json({ data: { userInfo: { realUserID: '20002' } } })
    }
    assert.equal(url.pathname, '/minimax-cloud/api/v1/signin/status')
    assert.equal(url.searchParams.get('user_id'), '20002')
    assert.equal(url.searchParams.get('timezone_id') !== null, true)
    verifySignedHeaders(rawUrl, headers, undefined)
    assert.equal(init.body, undefined)
    return Response.json({ base_resp: { status_code: 0 }, data: signinPanel(2) })
  }
  const status = await fetchMinimaxSigninStatus({ access_token: 'fixture-status-token' }, statusFetcher)
  assert.equal(status.todayCheckedIn, false)
  assert.equal(status.dailyCredit, 400)
  assert.equal(status.active, true)
  await fetchMinimaxSigninStatus({ access_token: 'fixture-status-token' }, statusFetcher)
  assert.deepEqual(statusCalls.map(call => call.path), [
    '/v1/api/user/info', '/minimax-cloud/api/v1/signin/status', '/minimax-cloud/api/v1/signin/status',
  ], 'realUserID lookup is cached per access token')

  let redirects = 0
  const redirected = await fetchMinimaxSigninStatus({ access_token: 'fixture-status-token' }, minimaxSiteFetch(async () => {
    redirects++
    return new Response(null, { status: 307, headers: { location: '/v1/api/user/info' } })
  }))
  assert.equal(redirected, null)
  assert.equal(redirects, 1)

  /** 离线替身：记录调用并返回预设的领取/积分明细响应。 */
  const claimFixture = ({ before, after = before, claimResult = 1, points = 400,
    beforeDetailsFailed = false, afterDetailsFailed = false, beforePayload, afterPayload, claimStatus = 200,
    todayStatus = 3 }) => {
    const calls = []
    let detailReads = 0
    const fetcher = async (input, init = {}) => {
      const rawUrl = String(input)
      const url = new URL(rawUrl)
      const headers = new Headers(init.headers)
      calls.push({ path: url.pathname, rawUrl, headers, init })
      if (url.pathname === '/v1/api/user/info') {
        return Response.json({ data: { userInfo: { realUserID: '30003' } } })
      }
      if (url.pathname === '/minimax-cloud/api/v1/credit/details') {
        assertPlainRequest(input, init)
        detailReads += 1
        if ((detailReads === 1 && beforeDetailsFailed) || (detailReads > 1 && afterDetailsFailed)) {
          return Response.json({ base_resp: { status_code: 500, status_msg: 'fixture details unavailable' } })
        }
        const payload = detailReads === 1 ? beforePayload : afterPayload
        if (payload) return Response.json(payload)
        const details = detailReads === 1 ? before : after
        return Response.json({ base_resp: { status_code: 0 }, total_count: details.length, details })
      }
      if (url.pathname === '/minimax-cloud/api/v1/signin/claim') {
        assert.equal(init.method, 'POST')
        assert.equal(init.body, '{}')
        assert.equal(url.searchParams.get('user_id'), '30003')
        verifySignedHeaders(rawUrl, headers, init.body)
        return Response.json({
          base_resp: { status_code: 0 },
          data: { claim_result: claimResult, points, panel: signinPanel(todayStatus) },
        }, { status: claimStatus })
      }
      throw new Error(`unexpected fixture request ${url.pathname}`)
    }
    return { calls, fetcher, detailReads: () => detailReads }
  }
  const existingGrant = {
    remaining_amount: '800.00', consumed_amount: '0.00', granted_amount: '800.00',
    credit_type: 2, granted_at_ms: 1_760_000_000_000, expire_at_ms: 1_762_000_000_000,
  }
  const instant = Date.UTC(2026, 11, 19, 8, 0, 0, 250)
  const newGrant = {
    remaining_amount: '400.00', consumed_amount: '0.00', granted_amount: '400.00',
    credit_type: 2, granted_at_ms: instant, expire_at_ms: instant + 86_400_000,
  }
  const fake = claimFixture({ before: [existingGrant] })
  const fakeOutcome = await claimMinimaxDailyCheckin({ access_token: 'fixture-fake-success' }, fake.fetcher)
  assert.equal(fakeOutcome.kind, 'unconfirmed', 'claim_result=1 without a new credit detail is not success')
  assert.equal('credit' in fakeOutcome, false)
  assert.equal(fakeOutcome.coversToday, false)
  assert.match(fakeOutcome.message, /未确认到账/)
  assert.equal(fake.detailReads(), 4, 'credit details are read before the claim and re-read twice for a delayed deposit')
  assert.deepEqual(fake.calls.map(call => call.path), [
    '/v1/api/user/info', '/minimax-cloud/api/v1/credit/details',
    '/minimax-cloud/api/v1/signin/claim', '/minimax-cloud/api/v1/credit/details',
    '/minimax-cloud/api/v1/credit/details', '/minimax-cloud/api/v1/credit/details',
  ])

  const frozen = Date.now
  Date.now = () => instant
  try {
    const confirmed = claimFixture({ before: [existingGrant], after: [existingGrant, newGrant] })
    const confirmedOutcome = await claimMinimaxDailyCheckin({ access_token: 'fixture-confirmed' }, confirmed.fetcher)
    assert.equal(confirmedOutcome.kind, 'claimed')
    assert.equal(confirmedOutcome.credit, 400)
    assert.equal(confirmedOutcome.streakDays, 2)

    const { computeClaimSummary } = await import('../vendor/channel-pack/src/channel-pack-rpc.ts')
    const stale = { ...newGrant, granted_at_ms: instant - 86400000 }
    for (const [label, overrides] of [
      ['malformed', { after: [{}] }],
      ['zero', { after: [{ ...newGrant, granted_amount: '0' }] }],
      ['old', { after: [stale] }],
      ['future', { after: [{ ...newGrant, granted_at_ms: instant + 86400000 }] }],
      ['incomplete', { beforePayload: { total_count: 1 }, after: [newGrant] }],
      ['partial-page', { afterPayload: { total_count: 2, details: [newGrant] } }],
      ['unrelated', { after: [{ ...newGrant, granted_amount: 800 }] }],
      ['duplicate', { after: [newGrant, newGrant] }],
      ['not-claimed', { after: [newGrant], todayStatus: 2 }],
      ['changed-expiry', { before: [newGrant], after: [{ ...newGrant, expire_at_ms: instant + 1000 }] }],
      ['bad-status', { afterPayload: { base_resp: { status_code: '500' }, details: [newGrant] } }],
    ]) {
      const scenario = claimFixture({ before: [], ...overrides })
      const outcome = await claimMinimaxDailyCheckin({ access_token: 'fixture-' + label }, scenario.fetcher)
      assert.equal(outcome.kind, 'unconfirmed', label)
      assert.equal(outcome.coversToday, false)
      const summary = computeClaimSummary([confirmedOutcome, outcome])
      assert.deepEqual([summary.claimed, summary.totalCredit, summary.unconfirmed, summary.coversToday], [1, 400, 1, 1])
    }
    const mixed = claimFixture({ beforePayload: { total_count: 0 }, after: [existingGrant, { ...newGrant, granted_at_ms: String(instant) }], points: '400' })
    assert.equal((await claimMinimaxDailyCheckin({ access_token: 'fixture-mixed' }, mixed.fetcher)).credit, 400)
    const httpError = claimFixture({ before: [], after: [newGrant], claimStatus: 503 })
    assert.equal((await claimMinimaxDailyCheckin({ access_token: 'fixture-http' }, httpError.fetcher)).kind, 'failed')
  } finally { Date.now = frozen }

  const detailsMissing = claimFixture({ before: [existingGrant], beforeDetailsFailed: true })
  const missingOutcome = await claimMinimaxDailyCheckin({ access_token: 'fixture-details-fail' }, detailsMissing.fetcher)
  assert.equal(missingOutcome.kind, 'unconfirmed')
  assert.match(missingOutcome.message, /无法确认到账/)
  assert.equal(detailsMissing.detailReads(), 1, 'no post-claim compare when the baseline is unavailable')

  const afterMissing = claimFixture({ before: [existingGrant], afterDetailsFailed: true })
  const afterMissingOutcome = await claimMinimaxDailyCheckin({ access_token: 'fixture-after-details-fail' }, afterMissing.fetcher)
  assert.equal(afterMissingOutcome.kind, 'unconfirmed')
  assert.match(afterMissingOutcome.message, /查询失败/)
  assert.equal(afterMissing.detailReads(), 2)

  const already = claimFixture({ before: [existingGrant], claimResult: 2, points: 400 })
  const alreadyOutcome = await claimMinimaxDailyCheckin({ access_token: 'fixture-already' }, already.fetcher)
  assert.equal(alreadyOutcome.kind, 'already-claimed', 'claim_result=2 stays idempotent')
  assert.equal(alreadyOutcome.message, '今日已签到')
  assert.equal(already.detailReads(), 1)
  console.log('MiniMax device variants and international model request: passed')
  console.log('MiniMax #1335 signing, verification and unconfirmed guard: passed')
} finally { hooks.deregister() }
