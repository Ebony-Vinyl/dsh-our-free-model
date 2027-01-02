import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import { verifyLoginLaunchers, verifyLoginTerminal } from './standalone-login-terminal-test.mjs'
import { createMarketStatsHttpHandler, createMarketStatsService } from '../packages/market-service/index.mjs'

// Node can capture the proxy at startup, before this file clears the
// environment. Replace that agent too, allowing only loopback to bypass it.
const proxyKeys = Object.keys(process.env).filter(name => /^(?:https?|all|no|node_use_env)_proxy$/i.test(name))
for (const name of proxyKeys) delete process.env[name]
const blocked = 'http://127.0.0.1:1'
const noProxy = '127.0.0.1,localhost,::1'
if (http.setGlobalProxyFromEnv) {
  http.setGlobalProxyFromEnv({ HTTP_PROXY: blocked, HTTPS_PROXY: blocked, NO_PROXY: noProxy })
} else if (proxyKeys.length) {
  // Older Node versions may have initialized fetch without exposing the setter.
  const { EnvHttpProxyAgent, setGlobalDispatcher } = await import('undici')
  setGlobalDispatcher(new EnvHttpProxyAgent({ httpProxy: blocked, httpsProxy: blocked, noProxy }))
  http.globalAgent = new http.Agent({ keepAlive: true })
}

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-management-'))
const dataDir = path.join(scratch, 'data')
const model = 'mimo-v2.6-flash-free'
const kilo = 'eac/nemotron-3.5-lightning:free'
let calls = 0
let failedListing = ''
let emptyFreeListing = false
let freeListing = model
let kiloListing = kilo
let holdNextCall = false
let notifyCall
let notifyClosed
let leaderboardCalls = 0
const leaderboardUser = { contribute: true, public: true, nickname: 'night-owl' }
const upstream = http.createServer((req, res) => {
  req.resume()
  req.on('end', () => {
    if (req.url.startsWith('/leaderboard/v1/')) {
      leaderboardCalls++
      const resource = req.url.slice('/leaderboard/v1/'.length)
      const reply = (status, body) => {
        res.writeHead(status, { 'content-type': 'application/json' })
        res.end(JSON.stringify(body))
      }
      if (resource === 'auth/device/start') return reply(200, {
        deviceCode: 'fixture-private', userCode: 'ABCD-1234', verificationUri: 'https://github.com/login/device', expiresIn: 900, interval: 5,
      })
      if (resource === 'auth/device/poll') return reply(200, { status: 'ok', token: 'fixture-session', user: leaderboardUser })
      if (req.headers.authorization !== 'Bearer fixture-session') return reply(403, {})
      if (resource === 'me' && req.method === 'GET') return reply(200, leaderboardUser)
      if (resource === 'me' && req.method === 'DELETE') { res.writeHead(204); res.end(); return }
      if (resource === 'me' && req.method === 'PATCH') return reply(409, { error: { code: 'CONFLICT', message: '昵称已被使用' } })
      if (resource === 'leaderboard?period=week&kind=users&limit=3') return reply(200, { period: 'week', entries: [] })
      if (resource === 'me/rank?period=week') return reply(401, { error: { code: 'UNAUTHORIZED', message: 'Session expired' } })
      return reply(404, {})
    }
    if (req.method === 'GET') {
      const source = req.url === '/models' ? 'kilo' : 'free'
      if (failedListing === source) {
        res.writeHead(503, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: '模拟清单刷新失败' }))
        return
      }
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ data: source === 'kilo'
        ? kiloListing === null ? [] : [{ id: kiloListing, isFree: true, name: '测试免费模型' }]
        : emptyFreeListing || freeListing === null ? [] : [{ id: freeListing }] }))
    } else {
      calls++
      if (holdNextCall) {
        holdNextCall = false
        res.once('close', () => notifyClosed())
        notifyCall()
        return
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end([
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: 'OK' } }] })}\n\n`,
        `data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: 'stop' }], usage: { prompt_tokens: 11, completion_tokens: 7 } })}\n\n`,
        'data: [DONE]\n\n',
      ].join(''))
    }
  })
})
upstream.listen(0, '127.0.0.1')
await once(upstream, 'listening')
const base = `http://127.0.0.1:${upstream.address().port}`
process.env.OUR_FREE_MODEL_BASE = base
process.env.OUR_FREE_MODEL_KILO_BASE = base
process.env.OFM_EXTENSIONS_REGISTRY = blocked
process.env.OFM_LEADERBOARD_ENDPOINT = base + '/leaderboard'
const marketStatsService = await createMarketStatsService({
  directory: path.join(scratch, 'market-stats'),
  secret: Buffer.alloc(32, 0x5a),
  knownItems: ['raccoon', 'autoclaw'],
})
const marketStatsHandler = createMarketStatsHttpHandler({ service: marketStatsService })
const marketStatsServer = http.createServer((req, res) => { void marketStatsHandler(req, res) })
marketStatsServer.listen(0, '127.0.0.1')
await once(marketStatsServer, 'listening')
process.env.OFM_MARKET_STATS_ENDPOINT = `http://127.0.0.1:${marketStatsServer.address().port}`
const { startStandalone } = await import('../packages/standalone/service.mjs')
let service
let cookie
let key
let failures = 0
let checks = 0
const check = async (name, run) => {
  checks++
  try { await run(); console.log(`ok   ${name}`) }
  catch (error) { failures++; console.log(`FAIL ${name}: ${error.stack}`) }
}
const getKey = () => JSON.parse(fs.readFileSync(service.keyFile, 'utf8')).forwardKey
const request = async (route, { body, cookie: cookieValue = cookie, headers = {}, method } = {}) => {
  if (headers.host) {
    // fetch 会自行设置 Host；用真实 HTTP 请求验证恶意 Host，不误测客户端归一化。
    return new Promise((resolve, reject) => {
      const raw = http.request(service.url + route, {
        method: method ?? (body === undefined ? 'GET' : 'POST'),
        headers: { cookie: cookieValue ?? '', 'content-type': 'application/json', ...headers },
      }, res => {
        res.resume()
        res.on('end', () => resolve({ status: res.statusCode }))
      })
      raw.once('error', reject)
      raw.end(body === undefined ? undefined : JSON.stringify(body))
    })
  }
  const response = await fetch(service.url + route, {
    method: method ?? (body === undefined ? 'GET' : 'POST'),
    headers: {
      ...cookieValue ? { cookie: cookieValue } : {},
      ...body === undefined ? {} : { 'content-type': 'application/json' },
      connection: 'close',
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(10000),
  })
  return response
}
const login = async body => {
  const response = await request('/api/management/session', { body, cookie: '' })
  assert.equal(response.status, 200)
  const setCookie = response.headers.get('set-cookie')
  assert.match(setCookie, /HttpOnly/)
  assert.match(setCookie, /SameSite=Strict/)
  assert.match(setCookie, /Path=\/api\/management/)
  return setCookie.split(';')[0]
}

async function verifyProviderLifetimes() {
  const { createModelRuntime, createRuntimeStores } = await import('../src/core/runtime.js')
  const { createGateway } = await import('../packages/local-hub/gateway.mjs')
  // Periodic refresh also reads these two catalogs. Check the imported
  // constants before starting it, in case a static import captured a default.
  assert.equal((await import('../src/upstream.js')).UPSTREAM_BASE, base)
  assert.equal((await import('../src/kilo.js')).KILO_BASE, base)
  const { createManagement } = await import('../packages/standalone/management.mjs')
  const logger = { warn() {} }
  const dir = path.join(scratch, 'provider-lifetimes')
  const stores = createRuntimeStores({ dataDir: dir, logger })
  stores.settings.update({ enabled: true, forwardKey: 'fixture', aggregate: { enabled: true, providers: {} } })
  const hub = createGateway({ settings: stores.settings })
  const runtime = createModelRuntime({ ...stores, settings: hub.runtimeSettings, logger })
  const management = createManagement({
    stores, runtime, info: () => ({ version: 'fixture', dataDir: dir, networkMode: 'fixture' }),
  })
  const server = http.createServer((req, res) => {
    void management.handleRequest(req, res)
    if (req.url.endsWith('/providers/discover')) req.once('end', () => setImmediate(() => server.emit('dispatched')))
  })
  let queries = 0
  const mock = http.createServer((req, res) => {
    req.resume()
    res.setHeader('content-type', 'application/json')
    if (req.url.endsWith('/api/ps')) return res.end('{"models":[]}')
    if (req.url.endsWith('/api/show')) return res.end('{"capabilities":["completion"]}')
    queries++
    mock.emit('held', res)
  })
  const listen = async target => {
    target.listen(0, '127.0.0.1')
    await once(target, 'listening')
    return 'http://127.0.0.1:' + target.address().port
  }
  try {
    const baseUrl = await listen(mock)
    const url = await listen(server) + '/api/management/'
    management.setPort(server.address().port)
    const session = await fetch(url + 'session', {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bootstrapToken: management.bootstrapFragment.slice('#login='.length) }),
    })
    assert.equal(session.status, 200)
    await session.text()
    const headers = { cookie: session.headers.get('set-cookie').split(';')[0], 'content-type': 'application/json' }
    const post = async (action, patch = {}, status = 200) => {
      const route = action.includes('/') ? action : 'providers/' + action
      const response = await fetch(url + route, {
        method: 'POST', headers, signal: AbortSignal.timeout(10000),
        body: JSON.stringify({ providerId: 'groq', ...patch }),
      })
      const body = await response.json()
      assert.equal(response.status, status, action + ': ' + response.status)
      if (status === 409) assert.deepEqual(Object.keys(body), ['error'])
      return body
    }
    // Wait for the actual listing request before mutating settings. Never
    // release the old request just to let its replacement reach the mock.
    const hold = async start => {
      const arrival = once(mock, 'held', { signal: AbortSignal.timeout(4000) })
      const result = start()
      const [res] = await Promise.race([arrival, result.then(() => assert.fail('expected a separate upstream request'))])
      return (id = 'fresh', status = 200) => {
        res.writeHead(status)
        res.end(JSON.stringify(res.req.url.endsWith('/api/tags') ? { models: [{ model: id }] } : { data: [{ id }] }))
        return result
      }
    }
    const join = async () => {
      const entered = once(server, 'dispatched', { signal: AbortSignal.timeout(4000) })
      const result = post('discover')
      await entered
      return { result }
    }
    const settings = () => stores.settings.get().aggregate
    const saved = () => settings().providers.groq
    const config = { baseUrl, apiKey: 'fixture-key' }
    const reset = async () => { await post('remove'); await post('save', config) }
    const periodic = () => runtime.refreshCatalog({ periodic: true, probe: false, force: false })
    const checkFresh = async () => {
      const view = await (await fetch(url + 'providers', { headers })).json()
      const disk = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).aggregate.providers.groq
      for (const row of [saved(), disk, view.configured.groq]) {
        assert.deepEqual(row.discovered, ['fresh'])
        assert.deepEqual((row.metadata ?? row.modelMetadata.rows).map(model => model.id), ['fresh'])
      }
    }
    // Older settings stored a discovered list without a metadata snapshot.
    const listed = id => runtime.publicModelRows().some(row => row.id === 'groq/' + id)
    for (const patch of [{ baseUrl: baseUrl + '/new' }, { apiKey: 'other' }, { proxy: baseUrl }]) {
      const groq = { ...config, enabled: true, discovered: ['old-only'] }
      stores.settings.update({ aggregate: { ...settings(), providers: { groq } } })
      await post('save', { baseUrl: baseUrl + '/', proxy: '' })
      assert.ok(listed('old-only'))
      await post('save', { models: ['manual'] })
      const changed = (await post('save', patch)).configured.groq
      assert.deepEqual(changed.discovered, [])
      assert.deepEqual(changed.models, ['manual'])
      assert.ok(listed('manual'))
      await post('save', { models: [] })
      assert.equal(listed('old-only'), false)
      const view = await (await fetch(url + 'providers', { headers })).json()
      assert.deepEqual(view.configured.groq.discovered, [])
      const disk = JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8'))
      assert.equal(disk.aggregate.providers.groq.discovered, undefined)
    }

    for (const action of ['test', 'discover']) {
      for (const status of [200, 503]) {
        for (const change of ['save', 'remove']) {
          await reset()
          const finish = await hold(() => post(action, {}, 409))
          await post(change, change === 'save' ? { baseUrl: baseUrl + '/changed' } : {})
          const expected = structuredClone(saved())
          await finish('obsolete', status)
          assert.deepEqual(saved(), expected)
        }
      }
      for (const patch of [{ enabled: false }, { apiKey: 'changed' }, { proxy: baseUrl }, { models: ['manual'] }]) {
        await reset()
        const finish = await hold(() => post(action, {}, 409))
        await post('save', patch)
        await finish('obsolete')
      }
      await reset()
      const finish = await hold(() => post(action))
      await post('save', { ...config, models: [] })
      await post('save', { providerId: 'openai_api', enabled: false })
      await finish()
      assert.equal(settings().providers.openai_api.enabled, false)
    }

    // Registry lookup accepts surrounding whitespace. Both the verdict
    // and its lifetime must belong to the canonical provider record.
    const padded = { providerId: ' groq ' }
    for (const status of [200, 503]) {
      for (const change of ['save', 'remove']) {
        await reset()
        const finish = await hold(() => post('test', padded, 409))
        await post(change, change === 'save' ? { baseUrl: baseUrl + '/changed' } : {})
        const expected = structuredClone(settings().providers)
        await finish('obsolete', status)
        assert.deepEqual(settings().providers, expected)
      }
      await reset()
      const finish = await hold(() => post('test', padded))
      const verdict = await finish('current', status)
      assert.equal(verdict.status, status)
      assert.equal(verdict.ok, status === 200)
      assert.equal(saved().lastTest.status, status)
      assert.equal(saved().lastTest.ok, verdict.ok)
      assert.equal(Object.hasOwn(settings().providers, padded.providerId), false)
    }

    // Removing by the same padded id must invalidate pending requests,
    // even when an identical configuration is saved before they finish.
    await reset()
    for (const providerId of [' ', 'unknown-provider', null]) await post('remove', { providerId }, 400)
    assert.equal(saved().baseUrl, baseUrl)
    const removed = await post('remove', padded)
    assert.equal(removed.configured.groq, undefined)
    assert.equal(saved(), undefined)
    assert.equal(settings().providers.openai_api.enabled, false)
    assert.equal(JSON.parse(fs.readFileSync(path.join(dir, 'settings.json'), 'utf8')).aggregate.providers.groq, undefined)
    assert.equal((await (await fetch(url + 'providers', { headers })).json()).configured.groq, undefined)
    const reserved = await post('remove', { providerId: 'ofm_local' }, 403)
    assert.deepEqual(await post('remove', { providerId: ' ofm_local ' }, 403), reserved)
    for (const action of ['test', 'discover']) {
      await post('save', config)
      const finish = await hold(() => post(action, {}, 409))
      await post('remove', padded)
      await post('save', config)
      const expected = structuredClone(saved())
      await finish('obsolete')
      assert.deepEqual(saved(), expected)
    }

    for (const change of ['recreate', 'restore']) {
      for (const order of ['old-first', 'new-first', 'old-fails']) {
        await reset()
        const before = queries
        const old = await hold(() => post('discover', {}, 409))
        if (change === 'recreate') await post('remove')
        else await post('save', { apiKey: 'other' })
        await post('save', config)
        const fresh = await hold(() => post('discover'))
        if (order === 'new-first') {
          assert.deepEqual((await fresh()).models, ['fresh'])
          await old('obsolete')
        } else {
          await old('obsolete', order === 'old-fails' ? 503 : 200)
          const joined = await join()
          assert.deepEqual((await fresh()).models, ['fresh'])
          assert.deepEqual((await joined.result).models, ['fresh'])
        }
        assert.equal(queries - before, 2)
        await checkFresh()
      }
    }

    // The obsolete success must not clear the replacement's failure backoff.
    await reset()
    const obsolete = await hold(() => post('discover', {}, 409))
    await reset()
    const failed = await hold(() => post('discover'))
    assert.equal((await failed('busy', 503)).models, null)
    await obsolete('obsolete')
    const count = queries
    assert.equal((await post('discover')).models, null)
    assert.equal(queries, count)

    for (const background of [false, true]) {
      for (const testFirst of [true, false]) {
        await reset()
        if (background) {
          const seed = await hold(() => post('discover'))
          await seed('prior')
          saved().modelMetadata.fetchedAt -= 360000
        }
        const before = queries
        const listing = await hold(background ? periodic : () => post('discover'))
        // In particular, exercise the background write without a second
        // discovery that could mask a missing merge after the test finishes.
        const joined = testFirst ? null : await join()
        const verdict = await hold(() => post('test'))
        if (testFirst) assert.equal((await verdict()).ok, true)
        await listing()
        if (joined) assert.deepEqual((await joined.result).models, ['fresh'])
        if (!testFirst) assert.equal((await verdict()).ok, true)
        assert.equal(queries - before, 2)
        assert.equal(saved().lastTest.ok, true)
        await checkFresh()
      }
    }
    for (const firstFails of [true, false]) {
      const first = await hold(() => post('test'))
      const second = await hold(() => post('test'))
      assert.equal((await first('one', firstFails ? 503 : 200)).ok, !firstFails)
      assert.equal((await second('two', firstFails ? 200 : 503)).ok, firstFails)
      assert.equal(saved().lastTest.ok, !firstFails)
    }
    saved().modelMetadata.fetchedAt -= 360000
    const previous = await hold(periodic)
    await reset()
    const next = await hold(() => post('discover'))
    await previous('obsolete')
    assert.deepEqual((await next()).models, ['fresh'])
    await checkFresh()

    const local = { providerId: 'ollama' }
    const runner = () => settings().providers.ollama
    for (const route of ['discover', 'local-models/refresh']) {
      for (const testFirst of [false, true]) {
        await post('remove', local)
        await post('local-models/config', { ...local, baseUrl, enabled: true })
        for (const model of ['first:4b', 'first:4b', 'updated:4b']) {
          const verdict = await hold(() => post('test', local))
          const refresh = await hold(() => post(route, local))
          if (testFirst) await verdict()
          await refresh(model)
          if (!testFirst) await verdict()
          assert.equal(runner().lastTest.ok, true)
          assert.equal(runner().managedLocal.catalog[0].modelId, model)
        }
      }
    }
    // A managed runner uses its own binding, not the ordinary provider proxy.
    await post('local-models/select', { ...local, modelId: 'updated:4b' })
    runner().discovered = ['local-only']
    await post('save', { ...local, proxy: baseUrl })
    assert.deepEqual(runner().discovered, ['local-only'])
    assert.equal(runner().managedLocal.catalog[0].modelId, 'updated:4b')
    assert.equal(settings().localDefaultModelId, 'ollama/updated:4b')

    const stale = await hold(() => post('test', local, 409))
    await post('local-models/config', { ...local, baseUrl: baseUrl + '/new' })
    await stale()
    assert.equal(runner().lastTest, undefined)
  } finally {
    for (const target of [server, mock]) { target.closeAllConnections(); target.close() }
    await management.dispose()
    runtime.dispose()
    hub.close()
    stores.dispose()
  }
}

async function verifyCoreManagementSummary() {
  const { createModelRuntime, createRuntimeStores } = await import('../src/core/runtime.js')
  const { createManagement } = await import('../packages/standalone/management.mjs')
  const coreDataDir = path.join(scratch, 'core-management')
  const coreKey = 'isolated-core-management-summary'
  const logger = { warn() {} }
  const stores = createRuntimeStores({ dataDir: coreDataDir, logger })
  stores.settings.update({ enabled: true, exposeRegionModels: true, combos: [], forwardKey: coreKey })
  const runtime = createModelRuntime({ ...stores, logger })
  let cached
  const management = createManagement({
    stores, runtime,
    eac: { cached: () => cached, status: async () => ({ authorized: true, starred: true }) },
    info: () => ({ version: 'core-composition-test', dataDir: coreDataDir, networkMode: 'fixture' }),
  })
  const server = http.createServer((req, res) => {
    void management.handleRequest(req, res).then(handled => {
      if (!handled) { res.writeHead(404); res.end() }
    })
  })
  try {
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    management.setPort(server.address().port)
    const response = await fetch(`http://127.0.0.1:${server.address().port}/api/management/summary`, {
      headers: { authorization: `Bearer ${coreKey}` }, signal: AbortSignal.timeout(10000),
    })
    assert.equal(response.status, 200)
    const summary = await response.json()
    assert.equal(summary.catalog.length, 6)
    assert.deepEqual(summary.eacPreview, [])
    assert.ok(!Object.keys(summary).some(key => key !== 'eacPreview' && key.endsWith('Preview')))
    assert.equal(summary.catalog.every(row => row.routable === true), true)
    const session = await fetch(`http://127.0.0.1:${server.address().port}/api/management/session`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bootstrapToken: management.bootstrapFragment.slice('#login='.length) }),
    })
    assert.equal(session.status, 200)
    const cookie = session.headers.get('set-cookie').split(';')[0]
    const read = async route => {
      const res = await fetch(`http://127.0.0.1:${server.address().port}/api/management/${route}`, {
        headers: { cookie }, signal: AbortSignal.timeout(10000),
      })
      assert.equal(res.status, 200)
      return res.json()
    }
    const valid = { available: true, mode: 'worker', checkedAt: Date.now(), authorized: true, starred: true }
    stores.settings.update({ aggregate: { enabled: true, providers: {
      eac_models: { enabled: true, apiKey: 'fixture', models: ['minimaxai/minimax-m3.1-flash'] },
    } } })
    runtime.syncAggregateCatalog()
    cached = valid
    const allowed = await read('summary')
    assert.deepEqual(allowed.eacPreview, [])
    const archived = 'eac_models/minimaxai/minimax-m3.1-flash'
    const live = 'other/minimax-m3.1-flash'
    stores.stats.update({
      models: { [archived]: { calls: 3 }, [live]: { calls: 2 } },
      samples: [{ model: archived, ok: false }],
    })
    const usage = await read('stats')
    assert.equal(usage.grand.calls, 5)
    assert.equal(usage.models.find(row => row.model === archived).paused, true)
    assert.equal(usage.samples[0].paused, true)
    assert.ok(!usage.models.find(row => row.model === live).paused)
    assert.ok(!stores.stats.get().samples[0].paused)
    assert.ok(!(await read('routing')).models.some(row => row.id === archived))
    assert.ok(!allowed.catalog.some(row => row.id.startsWith('eac_models/')))
    for (const key of ['fixture']) assert.ok(!JSON.stringify(allowed.eacPreview).includes(key))
    for (const patch of [{ authorized: false }, { starred: false }, { available: false }, { mode: 'local' },
      { checkedAt: Date.now() - 31_000 }, { checkedAt: Date.now() + 60_000 },
      { unverified: true }, { regionUnavailable: true }, { verificationFailure: 'unreachable' }]) {
      cached = { ...valid, ...patch }
      const locked = await read('summary')
      assert.deepEqual(locked.eacPreview, [])
      assert.equal(locked.catalog.length, summary.catalog.length)
      assert.ok(!locked.catalog.some(row => row.id.startsWith('eac_models/')))
      const providers = await read('providers')
      assert.ok(!providers.registry.some(row => row.id === 'eac_models'))
      assert.ok(!providers.configured.eac_models)
      assert.ok(!(await read('routing')).models.some(row => row.id.startsWith('eac_models/')))
    }
    cached = undefined
    stores.settings.update({ aggregate: { providers: {} } })
    runtime.syncAggregateCatalog()
    // A GitHub grant doesn't say whether the local EAC provider can be used.
    const checkProvider = async () => {
      const result = await fetch(`http://127.0.0.1:${server.address().port}/api/management/eac/status`, {
        headers: { authorization: `Bearer ${coreKey}` }, signal: AbortSignal.timeout(10000),
      })
      assert.deepEqual(await result.json(), { authorized: true, starred: true, eacConfigured: false,
        eacMaintenance: { code: 'eac_service_unavailable', message: 'EAC 模型服务升级中，暂时不可用' } })
    }
    await checkProvider()
    for (const [enabled, apiKey] of [[true, 'fixture'], [false, 'fixture'], [true, '']]) {
      stores.settings.update({ aggregate: { enabled: true, providers: { eac_models: { enabled, apiKey } } } })
      await checkProvider()
    }
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await management.dispose()
    runtime.dispose()
    stores.dispose()
  }
}

try {
  await check('macOS 与 Windows 固定启动器安全引用路径，令牌只经 stdin 复制', verifyLoginLaunchers)
  await check('本机取令牌入口限制来源与参数，拒绝并发且不泄露密钥或创建会话', verifyLoginTerminal)
  await check('真实核心运行时与管理直接组合时摘要仍可读取', verifyCoreManagementSummary)
  await check('供应商切换配置后隔离旧结果，同配置前后台、托管刷新与测试可并发', verifyProviderLifetimes)
  fs.mkdirSync(dataDir, { recursive: true })
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ combos: [] }))
  service = await startStandalone({ dataDir, port: 0, refresh: false, logger: { warn() {} } })
  key = getKey()
  await check('页面资源本地提供且不包含密钥，健康接口仍兼容', async () => {
    const page = await request('/', { cookie: '' })
    assert.equal(page.status, 200)
    assert.match(page.headers.get('content-type'), /text\/html/)
    assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'none'/)
    assert.equal(page.headers.get('referrer-policy'), 'no-referrer')
    const body = await page.text()
    assert.match(body, /本地控制台/)
    assert.match(page.headers.get('content-security-policy'), /script-src 'self';/)
    const scripts = [...body.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)]
    assert.ok(scripts.length > 0)
    assert.ok(scripts.every(([, attributes, content]) => /\bsrc=/.test(attributes) && !content.trim()),
      '管理页脚本必须通过同源外部资源加载，不能依赖被 CSP 禁止的内联脚本')
    const platform = process.platform === 'darwin' ? 'macos' : process.platform === 'win32' ? 'windows' : 'unsupported'
    assert.ok(body.includes(`data-login-platform="${platform}"`))
    assert.ok(!body.includes(key))
    const manifest = JSON.parse(fs.readFileSync(new URL('../packages/standalone/web/assets.json', import.meta.url), 'utf8'))
    assert.ok(manifest.includes('app.js') && manifest.includes('app.css'))
    assert.ok(manifest.some(name => /^channels-.+\.js$/.test(name)))
    for (const asset of manifest) {
      const response = await request(`/assets/${asset}`, { cookie: '' })
      assert.equal(response.status, 200, asset)
      assert.match(response.headers.get('content-type'), asset.endsWith('.css') ? /text\/css/ : /javascript/)
      assert.ok(!(await response.text()).includes(key), asset)
      assert.equal((await request(`/assets/${asset}`, { method: 'HEAD' })).status, 200)
      assert.equal((await request(`/assets/${asset}`, { method: 'POST' })).status, 405)
    }
    for (const route of ['/assets/settings.json', '/assets/assets.json', '/assets/unknown.js', '/frontend/app.tsx', '/assets/%2e%2e%2fservice.mjs']) {
      assert.equal((await request(route, { cookie: '', headers: { authorization: `Bearer ${key}` } })).status, 404, route)
    }
    const health = await (await request('/health')).json()
    assert.equal(health.product, 'standalone')
    assert.equal(health.capabilities.webUi, true)
  })
  await check('所有管理数据和操作要求登录，OPTIONS 不放行跨域', async () => {
    for (const route of ['summary', 'stats', 'key']) assert.equal((await request(`/api/management/${route}`, { cookie: '' })).status, 401)
    for (const route of ['settings', 'key/rotate', 'models/refresh', 'models/test']) {
      assert.equal((await request(`/api/management/${route}`, { body: {}, cookie: '' })).status, 401)
    }
    const response = await request('/api/management/settings', { cookie: '', method: 'OPTIONS' })
    assert.equal(response.status, 401)
    assert.equal(response.headers.get('access-control-allow-origin'), null)
  })
  await check('一次性链接只兑换一次，错误凭证不消耗有效凭证', async () => {
    const bootstrapToken = new URLSearchParams(new URL(service.managementUrl).hash.slice(1)).get('login')
    assert.ok(bootstrapToken)
    assert.ok(!service.managementUrl.includes(key))
    assert.equal((await request('/api/management/session', { cookie: '', body: { bootstrapToken: 'wrong' } })).status, 401)
    cookie = await login({ bootstrapToken })
    assert.equal((await request('/api/management/session', { cookie: '', body: { bootstrapToken } })).status, 401)
    const secondCookie = await login({ key })
    assert.notEqual(cookie, secondCookie)
  })
  await check('排行榜要求特权会话，远程 401 清除排行榜登录并保留管理会话', async () => {
    const call = (suffix, options) => request('/api/management/leaderboard' + suffix, options)
    const denied = await call('/status', { cookie: '' })
    assert.equal(denied.status, 401)
    assert.equal(typeof (await denied.json()).error, 'string')
    assert.equal((await call('/auth/start', { cookie: '', headers: { authorization: `Bearer ${key}` }, body: {} })).status, 403)
    assert.equal((await call('/top')).status, 401)
    assert.equal(leaderboardCalls, 0)
    const device = await (await call('/auth/start', { body: {} })).json()
    assert.equal(device.userCode, 'ABCD-1234')
    assert.equal(device.deviceCode, undefined)
    const poll = await (await call('/auth/poll')).json()
    const { sessionVersion } = poll
    assert.equal(typeof sessionVersion, 'string')
    assert.deepEqual(poll, { status: 'ok', user: leaderboardUser, sessionVersion })
    assert.equal((await (await call('/status')).json()).sessionVersion, sessionVersion)
    assert.equal((await call('/delete', { body: { sessionVersion: 'old' } })).status, 409)
    assert.equal((await call('/delete?sessionVersion=old', { method: 'POST' })).status, 409)
    assert.equal((await call('/data?sessionVersion=old', { method: 'DELETE' })).status, 409)
    assert.equal((await call('/me', { method: 'DELETE', body: { sessionVersion: 'old' } })).status, 409)
    assert.deepEqual(await (await call('/me')).json(), leaderboardUser)
    const patch = await call('/me', { method: 'PATCH', body: { nickname: 'day-bird' } })
    assert.equal(patch.status, 409)
    assert.deepEqual(await patch.json(), { error: { code: 'CONFLICT', message: '昵称已被使用' } })
    const top = await call('/top?period=week&limit=3')
    assert.equal(top.status, 200)
    assert.equal(top.headers.get('cache-control'), 'no-store')
    assert.deepEqual((await top.json()).entries, [])
    const rank = await call('/me/rank?period=week')
    assert.equal(rank.status, 401)
    assert.deepEqual(await rank.json(), { error: { code: 'UNAUTHORIZED', message: 'Session expired' } })
    assert.equal((await (await call('/status')).json()).signedIn, false)
    assert.equal((await call('/overview')).status, 401)
    assert.equal(leaderboardCalls, 9)
    assert.equal((await call('/delete', { body: { sessionVersion } })).status, 401)
    await call('/auth/start', { body: {} })
    const next = await (await call('/auth/poll')).json()
    assert.notEqual(next.sessionVersion, sessionVersion)
    assert.equal((await call('/delete', { body: { sessionVersion } })).status, 409)
    assert.equal((await call('/me?sessionVersion=' + next.sessionVersion, { method: 'DELETE' })).status, 200)
    assert.equal((await (await call('/status')).json()).sessionVersion, null)
    assert.equal(leaderboardCalls, 12)
  })
  await check('渠道排序与隐藏偏好持久化并通过键名校验', async () => {
    const saved = await request('/api/management/channels/preferences', {
      body: { order: ['classic:qoder', 'native:qoder/qoder', 'bad-key'], hidden: ['classic:gemini'] },
    })
    assert.equal(saved.status, 200)
    const value = await saved.json()
    assert.deepEqual(value.preferences, { order: ['classic:qoder', 'native:qoder/qoder'], hidden: ['classic:gemini'] })
    const read = await request('/api/management/channels/preferences')
    assert.equal(read.status, 200)
    assert.deepEqual((await read.json()).preferences, value.preferences)
  })
  await check('市场统计经管理会话读取并可持久化点赞与取消', async () => {
    const first = await request('/api/management/plugins')
    assert.equal(first.status, 200)
    const initial = await first.json()
    assert.equal(initial.marketStats.freshness, 'fresh')
    assert.ok(Array.isArray(initial.marketStats.items))
    assert.ok(initial.marketStats.items.filter(item => item.known !== true).every(item => item.likeCount === null && item.downloads === null),
      'items outside the configured allowlist retain unknown counts')

    const like = await request('/api/management/plugins/market-stats/like', {
      body: { id: 'raccoon', idempotencyKey: 'management-like-raccoon' },
    })
    assert.equal(like.status, 200)
    const liked = await like.json()
    assert.equal(liked.known, true)
    assert.equal(liked.liked, true)
    assert.equal(liked.likeCount, 1)

    const unlike = await request('/api/management/plugins/market-stats/unlike', {
      body: { id: 'raccoon', idempotencyKey: 'management-unlike-raccoon' },
    })
    assert.equal(unlike.status, 200)
    const unliked = await unlike.json()
    assert.equal(unliked.known, true)
    assert.equal(unliked.liked, false)
    assert.equal(unliked.likeCount, 0)
    assert.ok(!JSON.stringify(unliked).includes(key))
  })
  await check('摘要与统计不泄露密钥，管理会话不能调用推理接口', async () => {
    const response = await request('/api/management/summary')
    assert.equal(response.status, 200)
    const summary = await response.json()
    assert.equal(summary.dataDir, dataDir)
    assert.equal(summary.automaticRefresh, false)
    assert.equal(summary.networkMode, 'live')
    assert.equal(summary.capabilities.eac, true)
    assert.ok(!JSON.stringify(summary).includes(key))
    const stats = await (await request('/api/management/stats')).json()
    assert.equal(stats.requests, 0)
    assert.deepEqual(stats.health, { 7: null, 14: null, 30: null }, '没有账号样本时不推断成功率或延迟')
    assert.ok(!JSON.stringify(stats).includes(key))
    assert.equal((await request('/v1/models')).status, 401)
    assert.equal((await request('/api/management/summary', { cookie: '', headers: { authorization: `Bearer ${key}` } })).status, 200)
  })
  await check('同源防护覆盖登录、读取和写入，拒绝伪造 Host 及插件来源', async () => {
    for (const headers of [
      { origin: 'https://evil.example' },
      { origin: 'http://127.0.0.1:1' },
      { referer: 'http://evil.example/' },
      { referer: 'dsh-app://app' },
      { 'sec-fetch-site': 'cross-site' },
      { host: 'evil.example' },
    ]) {
      assert.equal((await request('/api/management/summary', { headers })).status, 403, JSON.stringify(headers))
      assert.equal((await request('/api/management/settings', { headers, body: { enabled: false } })).status, 403)
      assert.equal((await request('/api/management/session', { headers, body: { key } })).status, 403)
    }
    const response = await request('/api/management/settings', { body: {}, headers: { origin: service.url, referer: `${service.url}/` } })
    assert.equal(response.status, 200)
    assert.equal(response.headers.get('access-control-allow-origin'), null)
  })
  await check('TLS 与自动探测设置需要特权会话', async () => {
    for (const body of [
      { tlsCertPath: '/tmp/ofm.crt' },
      { tlsKeyPath: '/tmp/ofm.key' },
      { autoProbeModels: true },
      { desktopUpdateSource: 'mirror' },
    ]) {
      const denied = await request('/api/management/settings', {
        cookie: '', body,
        headers: { authorization: `Bearer ${key}`, origin: service.url, referer: `${service.url}/` },
      })
      assert.equal(denied.status, 403, JSON.stringify(body))
    }
    const both = await request('/api/management/settings', {
      body: { tlsCertPath: '/tmp/ofm.crt', tlsKeyPath: '/tmp/ofm.key' },
    })
    assert.equal(both.status, 400, 'privileged path still validates files')
  })
  await check('设置严格校验字段类型范围和请求体，不发生部分保存', async () => {
    for (const body of [
      null, [], { enabled: 'false' }, { enabled: false, unknown: 1 },
      { forwardKey: 'injected' }, { standalonePort: 80 }, { defaultMaxTokens: 0 },
      { defaultMaxTokens: 131073 }, { probeIntervalMinutes: 0 },
      { probeIntervalMinutes: 1441 }, { probeIntervalMinutes: '15' },
      { standaloneProbe: {} }, { enabled: false, probeIntervalMinutes: 0 },
      { autoProbeModels: 'true' }, { tlsCertPath: '/tmp/ofm.crt' },
      { hideFreeModels: 'true' }, { hideEacModels: 1 }, { hiddenModelIds: null },
      { hiddenModelIds: [1] }, { hiddenModelIds: [''] }, { hiddenModelIds: [' x'] },
      { hiddenModelIds: ['x\n'] }, { hiddenModelIds: ['x'.repeat(301)] },
      { hiddenModelIds: Array(1001).fill('model') },
      { enabled: false, hiddenModelIds: [false] },
    ]) assert.equal((await request('/api/management/settings', { body })).status, 400)
    assert.equal(getKey(), key)
    assert.equal(service.runtime.state().settings.enabled, true)
    const malformed = await fetch(service.url + '/api/management/settings', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' }, body: '{',
    })
    assert.equal(malformed.status, 400)
    assert.equal((await request('/api/management/settings', { body: {}, headers: { 'content-type': 'text/plain' } })).status, 415)
    assert.equal((await request('/api/management/settings', { body: { huge: 'x'.repeat(17000) } })).status, 413)
  })
  await check('invalid proxy errors never echo credentials', async () => {
    const username = 'proxy-user-91c7'
    const credentialTail = ['fixture', '91c7a2'].join('-')
    const proxies = [
      `ftp://${username}:${credentialTail}@example.invalid:21`,
      `http://${username}:${credentialTail}@[broken`,
    ]
    const before = fs.readFileSync(service.keyFile, 'utf8')
    for (const proxy of proxies) {
      const settings = await request('/api/management/settings', { body: { freeLane: { proxies: [proxy] } } })
      assert.equal(settings.status, 400)
      const settingsText = await settings.text()
      assert.ok(!settingsText.includes(username) && !settingsText.includes(credentialTail),
        'settings validation error must not echo proxy credentials')

      const echo = await request('/api/management/lane/echo', { body: { proxy } })
      assert.equal(echo.status, 502)
      const echoText = await echo.text()
      assert.ok(!echoText.includes(username) && !echoText.includes(credentialTail),
        'lane echo error must not echo proxy credentials')
    }
    assert.equal(fs.readFileSync(service.keyFile, 'utf8'), before, 'rejected proxy values must not persist')

    const { setFreeLaneProxies } = await import('../src/egress.js')
    for (const proxy of proxies) {
      assert.throws(() => setFreeLaneProxies([proxy]), error => {
        const message = String(error?.message ?? error)
        assert.ok(!message.includes(username) && !message.includes(credentialTail),
          'egress validation error must not echo proxy credentials')
        return true
      })
    }
  })
  await check('保存其它设置时未重填出口列表会保留已存退出池，显式空列表才清空', async () => {
    const proxy = 'http://127.0.0.1:9'
    const seeded = await request('/api/management/settings', { body: { freeLane: { proxies: [proxy], maxTries: 2 } } })
    assert.equal(seeded.status, 200)
    assert.deepEqual((await (await request('/api/management/summary')).json()).settings.freeLane.proxies, [proxy])
    // The settings form always sends maxTries and omits proxies while the box is empty.
    const kept = await request('/api/management/settings', { body: { freeLane: { maxTries: 2 } } })
    assert.equal(kept.status, 200)
    assert.deepEqual(JSON.parse(fs.readFileSync(service.keyFile, 'utf8')).freeLane, { proxies: [proxy], proxyUrl: '', maxTries: 2 })
    assert.deepEqual((await kept.json()).settings.freeLane.proxies, [proxy])
    const cleared = await request('/api/management/settings', { body: { freeLane: { proxies: [] } } })
    assert.equal(cleared.status, 200)
    assert.deepEqual(JSON.parse(fs.readFileSync(service.keyFile, 'utf8')).freeLane, { proxies: [], proxyUrl: '', maxTries: 2 })
    assert.equal((await request('/api/management/settings', { body: { freeLane: { maxTries: 3 } } })).status, 200)
  })
  await check('Headroom rejects embedded credentials without echoing them', async () => {
    const username = 'headroom-user-72f1'
    const credentialTail = ['fixture', '44b8d9'].join('-')
    const marker = `http://${username}:${credentialTail}@127.0.0.1:8787`
    const before = fs.readFileSync(service.keyFile, 'utf8')
    const save = await request('/api/management/token-saver', {
      body: { headroom: { enabled: true, url: marker } },
    })
    assert.equal(save.status, 400)
    const saveText = await save.text()
    assert.ok(!saveText.includes(username) && !saveText.includes(credentialTail),
      'saving a credential-bearing Headroom URL must not echo it')
    const probe = await request('/api/management/token-saver/headroom-test', { body: { url: marker } })
    assert.equal(probe.status, 400)
    const probeText = await probe.text()
    assert.ok(!probeText.includes(username) && !probeText.includes(credentialTail),
      'Headroom probe must not echo a credential-bearing URL')
    assert.equal(fs.readFileSync(service.keyFile, 'utf8'), before, 'rejected Headroom URL must not persist')
  })
  await check('超长 Headroom URL 被拒绝而不是截断保存，连接测试同样拒绝', async () => {
    const base = 'http://127.0.0.1:8787/'
    const oversized = `${base}${'p'.repeat(600)}`
    const before = fs.readFileSync(service.keyFile, 'utf8')
    const save = await request('/api/management/token-saver', { body: { headroom: { url: oversized } } })
    assert.equal(save.status, 400)
    const probe = await request('/api/management/token-saver/headroom-test', { body: { url: oversized } })
    assert.equal(probe.status, 400)
    assert.equal(fs.readFileSync(service.keyFile, 'utf8'), before, '超长 Headroom URL 不得落盘')
    const exact = `${base}${'p'.repeat(512 - base.length)}`
    assert.equal(exact.length, 512)
    const accepted = await request('/api/management/token-saver', { body: { headroom: { url: exact } } })
    assert.equal(accepted.status, 200)
    const savedBody = await accepted.json()
    assert.equal(savedBody.tokenSaver.headroom.url, exact, '恰好 512 字符的 URL 应完整保存')
  })
  await check('设置保存后立即落盘，推理暂停时管理页面可恢复服务', async () => {
    const patch = { enabled: false, exposeRegionModels: false, streamRecovery: false, standaloneProbe: true, defaultMaxTokens: 8192, probeIntervalMinutes: 12 }
    assert.equal((await request('/api/management/settings', { body: patch })).status, 200)
    const saved = JSON.parse(fs.readFileSync(service.keyFile, 'utf8'))
    for (const [name, value] of Object.entries(patch)) assert.equal(saved[name], value)
    assert.equal((await request('/v1/models', { headers: { authorization: `Bearer ${key}` } })).status, 503)
    // Windows probes the management page before the one-time login.
    assert.equal((await request('/', { method: 'HEAD', cookie: null })).status, 200)
    assert.equal((await request('/')).status, 200)
    assert.equal((await request('/api/management/summary')).status, 200)
    const before = calls
    assert.equal((await request('/api/management/models/test', { body: { model } })).status, 503)
    assert.equal(calls, before)
    assert.equal((await request('/api/management/settings', { body: { enabled: true } })).status, 200)
    assert.equal((await request('/v1/models', { headers: { authorization: `Bearer ${key}` } })).status, 200)
  })
  await check('Token Saver 与本地优化设置可通过独立端管理接口读写', async () => {
    const saver = await request('/api/management/token-saver')
    assert.equal(saver.status, 200)
    const initial = await saver.json()
    assert.equal(initial.enabled, true)
    assert.equal(initial.rtk, true)
    assert.ok(Array.isArray(initial.cavemanLevels) && initial.cavemanLevels.includes('ultra'))
    assert.equal(typeof initial.headroom?.url, 'string')

    const badUrl = await request('/api/management/token-saver', { body: { headroom: { url: 'ftp://nope' } } })
    assert.equal(badUrl.status, 400)
    const badTimeout = await request('/api/management/token-saver', { body: { headroom: { timeoutMs: 0 } } })
    assert.equal(badTimeout.status, 400)
    const badLevel = await request('/api/management/token-saver', { body: { prompts: { caveman: 'unknown' } } })
    assert.equal(badLevel.status, 400)

    const saved = await request('/api/management/token-saver', {
      body: { rtk: false, prompts: { caveman: 'ultra' }, headroom: { enabled: true, url: 'http://127.0.0.1:8787', timeoutMs: 4500 } },
    })
    assert.equal(saved.status, 200)
    const savedBody = await saved.json()
    assert.equal(savedBody.tokenSaver.rtk, false)
    assert.equal(savedBody.tokenSaver.prompts.caveman, 'ultra')
    assert.equal(savedBody.tokenSaver.headroom.enabled, true)
    assert.equal(savedBody.tokenSaver.headroom.timeoutMs, 4500)
    assert.equal(JSON.parse(fs.readFileSync(service.keyFile, 'utf8')).tokenSaver.prompts.caveman, 'ultra')

    const optimize = await request('/api/management/local-optimize')
    assert.equal(optimize.status, 200)
    const local = await optimize.json()
    assert.equal(local.enabled, true)
    assert.equal(local.title, true)
    const updated = await request('/api/management/local-optimize', { body: { title: false } })
    assert.equal(updated.status, 200)
    const updatedBody = await updated.json()
    assert.equal(updatedBody.localOptimize.title, false)
    assert.equal(updatedBody.localOptimize.quota, true)
    assert.equal(JSON.parse(fs.readFileSync(service.keyFile, 'utf8')).localOptimize.title, false)

    assert.equal((await request('/api/management/token-saver', { body: { rtk: true, prompts: { caveman: 'off' }, headroom: { enabled: false, url: '', timeoutMs: 3000 } } })).status, 200)
    assert.equal((await request('/api/management/local-optimize', { body: { title: true } })).status, 200)
  })
  await check('持久化失败不谎报成功且保留原配置与密钥', async () => {
    const nativeRename = fs.renameSync
    fs.renameSync = (source, target) => {
      if (target === service.keyFile) throw Object.assign(new Error('模拟磁盘不可写'), { code: 'EACCES' })
      return nativeRename(source, target)
    }
    try {
      assert.equal((await request('/api/management/settings', { body: { enabled: false } })).status, 500)
      assert.equal(service.runtime.state().settings.enabled, true)
      assert.equal((await request('/api/management/key/rotate', { body: { confirm: true } })).status, 500)
      assert.equal(service.runtime.state().settings.forwardKey, key)
      assert.equal(getKey(), key)
    } finally { fs.renameSync = nativeRename }
    assert.equal((await request('/api/management/settings', { body: { enabled: true } })).status, 200)
  })
  await check('刷新不默认推理，主动探测和单模型测试执行核心并写入统计', async () => {
    const before = calls
    const listed = await request('/api/management/models/refresh', { body: {} })
    assert.equal(listed.status, 200)
    assert.equal(Object.hasOwn(await listed.json(), 'probe'), false, '不探测时不带 probe 字段')
    assert.equal(calls, before)
    const models = (await (await request('/api/management/summary')).json()).catalog
    assert.deepEqual(models.filter(row => row.channel !== 'combo').map(row => row.id), [model, kilo])
    const probed = await request('/api/management/models/refresh', { body: { probe: true } })
    assert.equal(probed.status, 200)
    assert.equal(calls, before + 1)
    // #1249：响应点名本轮探测的模型与判定，前端据此提示，而不是笼统地报「已完成」。
    const { probe } = await probed.json()
    assert.deepEqual(Object.keys(probe), [model])
    assert.equal(probe[model].state, 'available')
    assert.ok(Number.isFinite(probe[model].latencyMs))
    assert.equal((await request('/api/management/models/refresh', { body: { probe: 'yes' } })).status, 400)
    const tested = await request('/api/management/models/test', { body: { model } })
    assert.equal(tested.status, 200)
    const testResult = await tested.json()
    assert.equal(testResult.text, 'OK')
    assert.equal(testResult.persisted, true)
    const measured = (await (await request('/api/management/summary')).json()).catalog.find(row => row.id === model)
    assert.equal(measured.availabilitySource, 'manual')
    assert.equal(measured.availability, 'available')
    assert.equal(measured.ttftMs, testResult.ttftMs)
    assert.equal(measured.latencyMs, testResult.totalMs)
    const saved = JSON.parse(fs.readFileSync(path.join(dataDir, 'availability.json'), 'utf8'))
    assert.equal(saved.manualResults[model].ttftMs, testResult.ttftMs)
    assert.equal(calls, before + 2)
    assert.equal((await request('/api/management/models/test', { body: { model: 'missing' } })).status, 404)
    assert.equal(calls, before + 2)
    const stats = await (await request('/api/management/stats')).json()
    assert.equal(stats.requests, 1)
    assert.equal(stats.turns, 1)
    assert.equal(stats.grand.input, 11)
    assert.equal(stats.grand.output, 7)
  })
  await check('并发普通刷新复用探测时，只有显式探测的响应携带判定', async () => {
    const before = calls
    const runtime = service.runtime
    const refresh = runtime.refreshCatalog
    // 两个 HTTP 请求都到达后，先启动真实探测，再让普通刷新复用它。
    const plainArrived = Promise.withResolvers()
    const probeStarted = Promise.withResolvers()
    runtime.refreshCatalog = async function (options) {
      if (options.probe) {
        await plainArrived.promise
        const result = refresh.call(this, options)
        probeStarted.resolve()
        return result
      }
      plainArrived.resolve()
      await probeStarted.promise
      return refresh.call(this, options)
    }
    try {
      const [probed, plain] = await Promise.all([true, false].map(async probe => {
        const response = await request('/api/management/models/refresh', { body: { probe } })
        assert.equal(response.status, 200)
        return response.json()
      }))
      assert.equal(calls, before + 1)
      assert.equal(probed.probe[model].state, 'available')
      assert.equal(Object.hasOwn(plain, 'probe'), false)
    } finally {
      runtime.refreshCatalog = refresh
    }
  })
  await check('刷新逐来源报告失败与保留的行数，恢复后不残留失败状态', async () => {
    const before = calls
    const refresh = async () => {
      const response = await request('/api/management/models/refresh', { body: {} })
      assert.equal(response.status, 200)
      const result = await response.json()
      assert.deepEqual(result.catalog.filter(row => row.channel !== 'combo').map(row => row.id), [model, kilo])
      assert.equal(result.dataDir, dataDir)
      assert.ok(!JSON.stringify(result).includes(key))
      return result.sources
    }
    try {
      for (const source of ['free', 'kilo']) {
        failedListing = source
        const sources = await refresh()
        assert.deepEqual(sources[source], { ok: false, count: 1 })
        assert.deepEqual(sources[source === 'free' ? 'kilo' : 'free'], { ok: true, count: 1 })
        assert.deepEqual(sources.sealed, { ok: true, count: 0, skipped: true })
      }
      failedListing = ''
      emptyFreeListing = true
      assert.deepEqual((await refresh()).free, { ok: false, count: 1 })
      emptyFreeListing = false
      const sources = await refresh()
      assert.deepEqual(sources.free, { ok: true, count: 1 })
      assert.deepEqual(sources.kilo, { ok: true, count: 1 })
      assert.equal(calls, before, '清单失败不能触发推理或探测')
    } finally { failedListing = ''; emptyFreeListing = false }
  })
  await check('同一 Beam 家族在 Kilo 离场、缓存失败和归队时沿用同一保存记录', async () => {
    const beamFree = 'beam-free'
    const beamKilo = 'reflection/beam-free'
    const refresh = async () => {
      const response = await request('/api/management/models/refresh', { body: {} })
      assert.equal(response.status, 200)
      return response.json()
    }
    const listing = async () => (await (await request('/v1/models', {
      headers: { authorization: `Bearer ${key}` },
    })).json()).data.map(row => row.id)
    const summary = async () => (await request('/api/management/summary')).json()
    try {
      freeListing = beamFree
      kiloListing = beamKilo
      failedListing = ''
      assert.equal((await request('/api/management/settings', { body: { hiddenModelIds: [] } })).status, 200)
      assert.deepEqual((await refresh()).catalog.filter(row => row.channel !== 'combo').map(row => row.id), [beamFree, beamKilo])
      assert.deepEqual(await listing(), [beamFree, beamKilo])

      assert.equal((await request('/api/management/settings', {
        body: { hiddenModelIds: [beamKilo] },
      })).status, 200)
      const linked = await summary()
      assert.deepEqual(linked.catalog.filter(row => row.channel !== 'combo').map(row => [row.id, row.hiddenByUser, row.hiddenIds]), [
        [beamFree, true, [beamKilo]], [beamKilo, true, [beamKilo]],
      ])
      assert.deepEqual(await listing(), [])

      kiloListing = null
      failedListing = 'kilo'
      const failed = await refresh()
      assert.deepEqual(failed.sources.kilo, { ok: false, count: 1 })
      assert.deepEqual(failed.catalog.filter(row => row.channel !== 'combo').map(row => row.id), [beamFree, beamKilo])
      assert.deepEqual(await listing(), [], 'a failed refresh keeps the cached family rows and their visibility')

      failedListing = ''
      const shrunk = await refresh()
      assert.deepEqual(shrunk.sources.kilo, { ok: true, count: 0 })
      assert.deepEqual(shrunk.catalog.filter(row => row.channel !== 'combo').map(row => row.id), [beamFree])
      assert.deepEqual((await summary()).settings.hiddenModelIds, [beamKilo])
      assert.deepEqual(await listing(), [beamFree], 'the departed Kilo record pauses family impact')
      const afterShrink = await summary()
      assert.deepEqual([
        afterShrink.catalog.find(row => row.id === beamFree)?.hiddenByUser,
        afterShrink.catalog.find(row => row.id === beamFree)?.hiddenIds,
      ], [false, []])

      assert.equal((await request('/api/management/settings', {
        body: { hiddenModelIds: [beamKilo, beamFree] },
      })).status, 200)
      const bothSaved = await summary()
      const freeRow = bothSaved.catalog.find(row => row.id === beamFree)
      const restored = bothSaved.settings.hiddenModelIds.filter(id => !new Set(freeRow.hiddenIds).has(id))
      assert.deepEqual([freeRow.hiddenByUser, freeRow.hiddenIds, restored], [true, [beamFree], [beamKilo]])
      assert.equal((await request('/api/management/settings', { body: { hiddenModelIds: restored } })).status, 200)
      assert.deepEqual(await listing(), [beamFree])

      kiloListing = beamKilo
      assert.deepEqual((await refresh()).catalog.map(row => row.id), [beamFree, beamKilo])
      const returned = await summary()
      assert.deepEqual(returned.catalog.map(row => [row.id, row.hiddenByUser, row.hiddenIds]), [
        [beamFree, true, [beamKilo]], [beamKilo, true, [beamKilo]],
      ])
      assert.deepEqual(returned.settings.hiddenModelIds, [beamKilo])
      assert.deepEqual(await listing(), [], 'the retained Kilo record re-links when the row returns')
    } finally {
      freeListing = model
      kiloListing = kilo
      failedListing = ''
      emptyFreeListing = false
      await request('/api/management/settings', { body: { hiddenModelIds: [] } })
      await refresh()
    }
  })
  await check('账号渠道刷新逐供应商返回失败、行数和恢复结果', async () => {
    const channelDir = path.join(scratch, 'channel-refresh')
    fs.mkdirSync(channelDir, { recursive: true })
    const fixtureFile = path.join(channelDir, 'refresh-fixture.json')
    const fixture = {
      trae: { models: [{ id: 'fixture-trae', name: 'TRAE 测试模型' }] },
      qodercn: { models: [{ id: 'fixture-qoder', name: 'Qoder 测试模型' }] },
    }
    const save = () => fs.writeFileSync(fixtureFile, JSON.stringify(fixture))
    save()
    const argv = [...process.execArgv]
    let instance
    try {
      process.execArgv.push('--import', new URL('./lib/standalone-refresh-fixture.mjs', import.meta.url).href)
      instance = await startStandalone({ dataDir: channelDir, port: 0, refresh: false, logger: { warn() {} } })
      await instance.ready
      const forwardKey = JSON.parse(fs.readFileSync(instance.keyFile, 'utf8')).forwardKey
      for (const failed of [false, true, false]) {
        fixture.trae.fail = failed
        save()
        const response = await fetch(instance.url + '/api/management/models/refresh', {
          method: 'POST', headers: { authorization: `Bearer ${forwardKey}`, 'content-type': 'application/json' },
          body: '{}', signal: AbortSignal.timeout(10000),
        })
        assert.equal(response.status, 200)
        const result = await response.json()
        assert.deepEqual(result.sources.trae, { ok: !failed, count: failed ? 0 : 1 })
        assert.deepEqual(result.sources.qodercn, { ok: true, count: 1 }, JSON.stringify({ failed, sources: result.sources }))
        assert.deepEqual(result.sources.free, { ok: true, count: 1 }, JSON.stringify({ failed, sources: result.sources }))
        assert.equal(result.catalog.filter(row => row.channel === 'trae').length, failed ? 0 : 1)
        assert.equal(JSON.stringify(result).includes('fixture-private-token'), false)
      }
      const listing = instance.channels.refresh()
      const report = instance.channels.refresh({ report: true })
      assert.ok(Array.isArray(await listing), '既有渠道调用仍返回模型数组')
      assert.deepEqual((await report).sources.trae, { ok: true, count: 1 })
    } finally {
      process.execArgv.splice(0, process.execArgv.length, ...argv)
      await instance?.close()
    }
  })
  await check('EAC 清单成功或失败前授权已切换时，返回跳过且不覆盖当前目录', async () => {
    const { createRuntimeStores, createModelRuntime } = await import('../src/core/runtime.js')
    const { lane } = await import('../src/eac.js')
    const stores = createRuntimeStores({ dataDir: path.join(scratch, 'sealed-refresh'), logger: { warn() {} } })
    stores.catalogStore.update({ sealIds: ['fixture-cached'] })
    let credential = { mode: 'direct', base, apiKey: 'fixture-sealed-key', userToken: 'fixture-old-user' }
    const runtime = createModelRuntime({ ...stores, sealedCredential: () => credential, logger: { warn() {} } })
    const cached = runtime.catalog.filter(row => row.channel === 'eac').map(row => row.id)
    const originalFetch = lane.fetch
    try {
      assert.equal(cached.length, 1)
      for (const failed of [false, true]) {
        credential = { ...credential, userToken: 'fixture-old-user' }
        lane.fetch = async () => {
          credential = { ...credential, userToken: 'fixture-new-user' }
          return new Response(JSON.stringify(failed ? { error: { message: 'refused' } } : { data: [{ id: 'fixture-stale' }] }), { status: failed ? 401 : 200 })
        }
        const result = await runtime.refreshCatalog({ report: true })
        assert.deepEqual(result.sources.sealed, { ok: false, count: 1, skipped: true })
        assert.deepEqual(runtime.catalog.filter(row => row.channel === 'eac').map(row => row.id), cached)
        assert.equal(JSON.stringify(result.sources).includes('fixture-old-user'), false)
        assert.equal(JSON.stringify(result.sources).includes('fixture-new-user'), false)
      }
    } finally {
      lane.fetch = originalFetch
      runtime.dispose()
      stores.dispose()
    }
  })
  await check('取消单模型测试会关闭真实上游请求且管理会话仍可使用', async () => {
    const started = new Promise(resolve => { notifyCall = resolve })
    const closed = new Promise(resolve => { notifyClosed = resolve })
    const controller = new AbortController()
    const before = calls
    holdNextCall = true
    const pending = fetch(`${service.url}/api/management/models/test`, {
      method: 'POST', headers: { cookie, 'content-type': 'application/json' },
      body: JSON.stringify({ model }), signal: controller.signal,
    })
    const cancelled = pending.then(() => null, error => error)
    const deadline = AbortSignal.timeout(5000)
    const wait = promise => Promise.race([promise, new Promise((_, reject) => {
      deadline.addEventListener('abort', () => reject(new Error('取消测试未在五秒内关闭上游')), { once: true })
    })])
    try {
      await wait(started)
      controller.abort()
      assert.equal((await cancelled)?.name, 'AbortError')
      await wait(closed)
      assert.equal(calls, before + 1)
      assert.equal((await request('/api/management/summary')).status, 200)
    } finally { controller.abort(); holdNextCall = false }
  })
  await check('模型隐藏只过滤公开清单，保留管理入口和历史调用并持久化', async () => {
    const listing = async () => (await (await request('/v1/models', { headers: { authorization: `Bearer ${key}` } })).json()).data
    assert.equal((await request('/api/management/settings', {
      body: { hiddenModelIds: [model, model, 'unrelated-hidden-probe'] },
    })).status, 200)
    assert.deepEqual((await listing()).map(row => row.id).filter(id => !id.startsWith('combo:')), [kilo])
    const summary = await (await request('/api/management/summary')).json()
    assert.deepEqual(summary.settings.hiddenModelIds, [model, 'unrelated-hidden-probe'])
    assert.equal(summary.catalog.find(row => row.id === model).hiddenByUser, true)
    assert.deepEqual(summary.catalog.find(row => row.id === model).hiddenIds, [model],
      'the hidden row receives only its own stored family ids')
    assert.deepEqual(summary.catalog.find(row => row.id === kilo).hiddenIds, [],
      'an unrelated Kilo row receives no hidden ids and is not leaked the blacklist')
    assert.equal(summary.catalog.find(row => row.id === model).routable, false)
    assert.equal(JSON.stringify(summary).includes(key), false)
    assert.equal((await request('/api/management/settings', {
      body: { hiddenModelIds: [], hideFreeModels: false, hideEacModels: false,
        visibilityPolicy: { mode: 'blocklist', hiddenLanes: ['kilo'], visibleIds: [] } },
    })).status, 200)
    const laneSummary = await (await request('/api/management/summary')).json()
    const laneFree = laneSummary.catalog.find(row => row.id === model)
    const laneKilo = laneSummary.catalog.find(row => row.id === kilo)
    assert.deepEqual([laneFree.visibilityLane, laneFree.hiddenByLane, laneFree.hiddenByAllowlist], ['free', false, false])
    assert.deepEqual([laneKilo.visibilityLane, laneKilo.hiddenByLane, laneKilo.routable], ['kilo', true, false])
    assert.equal((await request('/api/management/settings', {
      body: { visibilityPolicy: { mode: 'allowlist', hiddenLanes: [], visibleIds: [model] } },
    })).status, 200)
    const allowSummary = await (await request('/api/management/summary')).json()
    const allowFree = allowSummary.catalog.find(row => row.id === model)
    const allowKilo = allowSummary.catalog.find(row => row.id === kilo)
    assert.deepEqual([allowFree.hiddenByAllowlist, allowFree.visibleIds, allowFree.routable], [false, [model], true])
    assert.deepEqual([allowKilo.hiddenByAllowlist, allowKilo.visibleIds, allowKilo.routable], [true, [], false])
    assert.equal((await request('/api/management/settings', {
      body: { visibilityPolicy: { mode: 'blocklist', hiddenLanes: [], visibleIds: [] } },
    })).status, 200)
    const historical = await request('/v1/chat/completions', {
      cookie: '',
      headers: { authorization: `Bearer ${key}` },
      body: { model, messages: [{ role: 'user', content: 'hidden history still works' }] },
    })
    assert.equal(historical.status, 200, 'a hidden id with saved history remains callable')
    assert.equal((await historical.json()).choices[0].message.content, 'OK')
    assert.equal((await request('/api/management/models/test', { body: { model } })).status, 200,
      'hidden history ids remain callable')
    assert.equal((await request('/api/management/settings', { body: { hiddenModelIds: [], hideFreeModels: true, hideEacModels: true } })).status, 200)
    assert.deepEqual(await listing(), [])
    assert.equal((await (await request('/api/management/summary')).json()).catalog.filter(row => row.channel !== 'combo').length, 2)
    const hiddenSettings = { hiddenModelIds: [model], hideFreeModels: false, hideEacModels: true }
    assert.equal((await request('/api/management/settings', { body: hiddenSettings })).status, 200)
    const stored = JSON.parse(fs.readFileSync(service.keyFile, 'utf8'))
    for (const [name, value] of Object.entries(hiddenSettings)) assert.deepEqual(stored[name], value)
  })
  await check('轮换要求确认，旧密钥与其他会话失效，当前管理会话保留', async () => {
    const other = await login({ key })
    assert.equal((await request('/api/management/key/rotate', { body: {} })).status, 400)
    const rotated = await request('/api/management/key/rotate', { body: { confirm: true } })
    assert.equal(rotated.status, 200)
    const nextKey = (await rotated.json()).key
    assert.notEqual(nextKey, key)
    assert.equal(getKey(), nextKey)
    assert.equal((await request('/api/management/summary', { cookie: other })).status, 401)
    assert.equal((await request('/api/management/summary')).status, 200)
    assert.equal((await request('/v1/models', { headers: { authorization: `Bearer ${key}` } })).status, 401)
    assert.equal((await request('/v1/models', { headers: { authorization: `Bearer ${nextKey}` } })).status, 200)
    assert.equal((await request('/api/management/session', { cookie: '', body: { key } })).status, 401)
    key = nextKey
  })
  await check('会话到期和登出后不能读管理数据', async () => {
    const nativeNow = Date.now
    const started = nativeNow()
    try {
      Date.now = () => started + 8 * 60 * 60_000 + 1000
      assert.equal((await request('/api/management/summary')).status, 401)
    } finally { Date.now = nativeNow }
    cookie = await login({ key })
    const response = await request('/api/management/logout', { body: {} })
    assert.equal(response.status, 200)
    assert.match(response.headers.get('set-cookie'), /Max-Age=0/)
    assert.equal((await request('/api/management/summary')).status, 401)
    cookie = await login({ key })
  })
  await check('重启保留设置与密钥但清除会话，新的登录链接独立生成', async () => {
    const oldUrl = service.managementUrl
    const previousPort = service.port
    await service.close()
    service = await startStandalone({ dataDir, refresh: false, logger: { warn() {} } })
    assert.equal(service.port, previousPort)
    assert.equal(getKey(), key)
    assert.notEqual(service.managementUrl, oldUrl)
    assert.equal(service.runtime.state().settings.defaultMaxTokens, 8192)
    assert.equal(service.runtime.state().settings.standaloneProbe, true)
    assert.deepEqual(service.runtime.state().settings.hiddenModelIds, [model])
    assert.equal(service.runtime.state().settings.hideEacModels, true)
    assert.equal(service.runtime.state().settings.hideFreeModels, false)
    assert.equal((await request('/api/management/summary')).status, 401)
    const token = new URLSearchParams(new URL(service.managementUrl).hash.slice(1)).get('login')
    const nativeNow = Date.now
    const started = nativeNow()
    try {
      Date.now = () => started + 10 * 60_000 + 1000
      assert.equal((await request('/api/management/session', { cookie: '', body: { bootstrapToken: token } })).status, 401)
    } finally { Date.now = nativeNow }
    cookie = await login({ bootstrapToken: token })
    const visible = await (await request('/v1/models', { headers: { authorization: `Bearer ${key}` } })).json()
    assert.equal(visible.data.some(row => row.id === model), false)
    assert.equal((await request('/api/management/settings', { body: { hiddenModelIds: [], hideEacModels: false } })).status, 200)
    assert.equal((await (await request('/v1/models', { headers: { authorization: `Bearer ${key}` } })).json()).data.some(row => row.id === model), true)
  })
  await check('设置变更重新安排周期任务且 --no-refresh 保持无自动请求', async () => {
    const nativeTimeout = globalThis.setTimeout
    let scheduled
    globalThis.setTimeout = (callback, delay, ...args) => {
      const handle = nativeTimeout(callback, delay, ...args)
      if ([12, 5].some(minutes => minutes * 60_000 === delay)) scheduled = { handle, delay }
      return handle
    }
    try {
      const before = calls
      assert.equal((await request('/api/management/settings', { body: { probeIntervalMinutes: 5 } })).status, 200)
      assert.equal(scheduled, undefined)
      assert.equal(calls, before)
      await service.close()
      service = await startStandalone({ dataDir, refresh: true, logger: { warn() {} } })
      await service.ready
      const currentToken = new URLSearchParams(new URL(service.managementUrl).hash.slice(1)).get('login')
      cookie = await login({ bootstrapToken: currentToken })
      assert.equal(scheduled.delay, 5 * 60_000)
      const oldHandle = scheduled.handle
      assert.equal((await request('/api/management/settings', { body: { probeIntervalMinutes: 12, standaloneProbe: false } })).status, 200)
      assert.equal(scheduled.delay, 12 * 60_000)
      assert.equal(oldHandle._destroyed, true)
    } finally {
      globalThis.setTimeout = nativeTimeout
    }
  })
} finally {
  await service?.close()
  marketStatsServer.closeAllConnections()
  await new Promise(resolve => marketStatsServer.close(resolve))
  await marketStatsService.close()
  upstream.closeAllConnections()
  await new Promise(resolve => upstream.close(resolve))
  const cleanupTarget = fs.realpathSync(scratch)
  assert.ok(cleanupTarget.startsWith(fs.realpathSync(os.tmpdir()) + path.sep))
  fs.rmSync(cleanupTarget, { recursive: true, force: true })
}
console.log(`\nstandalone-management: ${checks - failures}/${checks} checks passed`)
process.exitCode = failures ? 1 : 0
