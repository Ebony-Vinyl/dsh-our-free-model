import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { once } from 'node:events'
import { createApiRoutes } from '../index.js'
import { createManagement } from '../packages/standalone/management.mjs'
import { startStandalone } from '../packages/standalone/service.mjs'
import { createOptionalWorkbench } from '../src/plugin-platform/dist/host.mjs'
import { PROVIDERS } from '../src/providers/index.js'
import { pausedProvider } from '../src/eac-compat.js'
import { isDeniedChannel } from '../src/magpie-policy.js'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-workbench-http-'))
const previousRegistry = process.env.OFM_EXTENSIONS_REGISTRY
process.env.OFM_EXTENSIONS_REGISTRY = 'http://127.0.0.1:9/registry.json'
const upstream = http.createServer(async (req, res) => {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  const input = JSON.parse(Buffer.concat(chunks).toString())
  assert.equal(req.headers.authorization, 'Bearer isolated-subscription-secret')
  assert.equal(input.model, 'http-test')
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.end('data: {"choices":[{"delta":{"content":"HTTP_SUBSCRIPTION_OK"}}]}\n\ndata: {"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2}}\n\ndata: [DONE]\n\n')
})
let service
let checks = 0
const check = async (name, action) => { await action(); checks++; console.log(`ok ${name}`) }
async function aliasHost(kind, optionalWorkbench) {
  const managementKey = 'isolated-alias-management-key'
  const management = kind === 'standalone' ? createManagement({
    stores: { settings: { get: () => ({ forwardKey: 'isolated-alias-forward-key', managementKey }) } },
    optionalWorkbench, info: () => ({ dataDir: scratch, version: 'fixture' }),
  }) : null
  const route = management?.handleRequest ?? createApiRoutes({ optionalWorkbench })
  const server = http.createServer((req, res) => {
    void route(req, res, { principal: { kind: 'owner' }, signal: new AbortController().signal }).catch(() => {
      if (!res.headersSent && !res.destroyed) res.writeHead(500).end()
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  const prefix = kind === 'standalone' ? '/api/management' : '/api/our-free-model'
  const headers = { 'content-type': 'application/json' }
  try {
    if (management) {
      management.setPort(server.address().port)
      const session = await fetch(origin + prefix + '/session', {
        method: 'POST', headers, body: JSON.stringify({ key: managementKey }),
      })
      assert.equal(session.status, 200)
      headers.cookie = session.headers.get('set-cookie').split(';')[0]
    }
  } catch (error) {
    management?.dispose()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    throw error
  }
  return {
    async call(alias) {
      const response = await fetch(origin + prefix + '/engine/' + alias, {
        method: 'POST', headers, body: '{}',
      })
      return { status: response.status, body: await response.json() }
    },
    async close() {
      management?.dispose()
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    },
  }
}
try {
  upstream.listen(0, '127.0.0.1')
  await once(upstream, 'listening')
  const dataDir = path.join(scratch, 'data')
  fs.mkdirSync(dataDir, { mode: 0o700 })
  const retired = 'eac_models/eac/nemotron-3-ultra'
  const mixed = { id: 'combo:mixed', name: 'Mixed', models: [retired, 'glm-5.3-flash-free'], strategy: 'smart', enabled: true }
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ combos: [mixed] }), { mode: 0o600 })
  service = await startStandalone({ dataDir, port: 0, refresh: false,
    subscriptionOptions: { home: path.join(scratch, 'empty-home') }, workbenchOptions: { env: { PATH: '' }, home: scratch },
    logger: { info() {}, warn() {} },
  })
  await service.ready
  const key = JSON.parse(fs.readFileSync(service.keyFile)).forwardKey
  const managementKey = JSON.parse(fs.readFileSync(service.keyFile)).managementKey
  assert.notEqual(managementKey, key)
  const sessionResponse = await fetch(service.url + '/api/management/session', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: managementKey }),
  })
  assert.equal(sessionResponse.status, 200)
  const managementCookie = sessionResponse.headers.get('set-cookie').split(';')[0]
  const call = async (route, body, authorized = true) => {
    const response = await fetch(service.url + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...(authorized ? { authorization: `Bearer ${key}` } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: response.status, body: await response.json() }
  }
  const api = async (route, body, authorized = true) => {
    const response = await fetch(service.url + '/api/management' + route, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { ...(authorized ? { cookie: managementCookie } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
    return { status: response.status, body: await response.json() }
  }
  await check('all new management routes require authentication and reject cross-origin requests', async () => {
    const inferenceLogin = await fetch(service.url + '/api/management/session', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key }),
    })
    assert.equal(inferenceLogin.status, 200)
    const inferenceCookie = inferenceLogin.headers.get('set-cookie').split(';')[0]
    for (const route of ['/workbench', '/providers', '/subscriptions', '/subscriptions/discover', '/library', '/routing']) {
      assert.equal((await api(route, undefined, false)).status, 401)
      assert.equal((await call('/api/management' + route)).status, 403, 'inference bearer cannot administer the workbench')
      assert.equal((await fetch(service.url + '/api/management' + route, {
        headers: { cookie: inferenceCookie },
      })).status, 403, 'inference key cannot upgrade its privileges through a session')
      assert.equal((await fetch(service.url + '/api/management' + route, {
        headers: { authorization: `Bearer ${key}`, origin: 'http://hostile.invalid' },
      })).status, 403)
    }
    const sensitiveRoutes = [
      ['GET', '/lan/key'],
      ['POST', '/lan/key/rotate'],
      ['GET', '/key'],
      ['POST', '/key/rotate'],
      ['GET', '/token-saver'],
      ['POST', '/token-saver'],
      ['POST', '/token-saver/headroom-test'],
      ['POST', '/local-optimize'],
      ['POST', '/lane/echo'],
      ['POST', '/lane/clear'],
    ]
    for (const [method, route] of sensitiveRoutes) {
      const body = method === 'POST' ? '{}' : undefined
      const bearer = await fetch(service.url + '/api/management' + route, {
        method, headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body,
      })
      assert.equal(bearer.status, 403, `inference bearer must not call ${method} ${route}`)
      const low = await fetch(service.url + '/api/management' + route, {
        method, headers: { cookie: inferenceCookie, 'content-type': 'application/json' }, body,
      })
      assert.equal(low.status, 403, `inference-key session must not call ${method} ${route}`)
    }
    const sensitiveSettings = [
      { egress: { enabled: false } },
      { freeLane: { proxies: [] } },
      { standaloneLanEnabled: true },
      { enabled: false },
    ]
    for (const patch of sensitiveSettings) {
      const bearer = await fetch(service.url + '/api/management/settings', {
        method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' }, body: JSON.stringify(patch),
      })
      assert.equal(bearer.status, 403, `inference bearer must not change security setting ${Object.keys(patch)[0]}`)
      const low = await fetch(service.url + '/api/management/settings', {
        method: 'POST', headers: { cookie: inferenceCookie, 'content-type': 'application/json' }, body: JSON.stringify(patch),
      })
      assert.equal(low.status, 403, `inference-key session must not change security setting ${Object.keys(patch)[0]}`)
    }
    for (const headers of [{ authorization: `Bearer ${key}` }, { cookie: inferenceCookie }]) {
      const toggle = await fetch(service.url + '/api/management/channels/rpc', {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'gateway.setEnabled', payload: { enabled: false } }),
      })
      assert.equal(toggle.status, 403, 'non-privileged caller must not toggle the inference gateway')
      const backup = await fetch(service.url + '/api/management/channels/rpc', {
        method: 'POST', headers: { ...headers, 'content-type': 'application/json' },
        body: JSON.stringify({ method: 'backup.export', payload: {} }),
      })
      assert.equal(backup.status, 403, 'non-privileged caller must not export channel credentials')
    }
    assert.equal((await fetch(service.url + '/api/management/settings', {
      method: 'POST', headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json' },
      body: JSON.stringify({ hiddenModelIds: [] }),
    })).status, 200, 'documented ordinary model visibility settings remain available')
    assert.equal((await fetch(service.url + '/api/management/summary', {
      headers: { authorization: `Bearer ${key}` },
    })).status, 200, 'read-only summary remains available to the inference key')
    assert.equal((await call('/api/management/models/refresh', { probe: 'invalid' })).status, 400,
      'the non-probing refresh route stays reachable to the inference key without triggering an upstream refresh')
    assert.equal((await call('/v1/models', undefined, true)).status, 200)
    assert.equal((await fetch(service.url + '/v1/models', { headers: { authorization: `Bearer ${managementKey}` } })).status, 401)
    assert.equal(JSON.stringify((await api('/summary')).body).includes(managementKey), false)
  })
  await check('the disclaimer reads once, acknowledges durably, and names both excluded channels', async () => {
    const first = await api('/disclaimer')
    assert.equal(first.status, 200)
    assert.equal(first.body.acknowledged, false, 'a fresh install has not acknowledged it')
    assert.equal(first.body.version, 3)
    assert.ok(Array.isArray(first.body.sections) && first.body.sections.length >= 3)
    const copy = JSON.stringify(first.body)
    assert.match(copy, /WorkBuddy/i, 'WorkBuddy is named')
    assert.match(copy, /Huawei/i, 'Huawei Cloud is named')
    assert.match(copy, /与我们无关|与本项目作者及团队无关/, 'the team is stated as not responsible')
    assert.equal((await api('/disclaimer/ack', {})).status, 200)
    const second = await api('/disclaimer')
    assert.equal(second.body.acknowledged, true, 'the acknowledgement persists')
    assert.equal((await api('/disclaimer', undefined, false)).status, 401, 'the copy is not public')
  })
  await check('provider directory exposes only user-managed presets with no stored secret', async () => {
    const before = await api('/providers')
    const expectedIds = PROVIDERS
      .filter(row => !pausedProvider(row.id)
        && !isDeniedChannel(row.id, `${row.name} ${row.notes ?? ''} ${row.baseUrl ?? ''}`)
        && row.id !== 'ofm_local')
      .map(row => row.id)
      .sort()
    assert.deepEqual(before.body.registry.map(row => row.id).sort(), expectedIds,
      'provider directory must exactly project the active registry minus paused, denied and local-only entries')
    assert.equal(before.body.registry.some(row => row.id === 'eac_models'), false)
    for (const action of ['save', 'test', 'discover', 'remove']) {
      const paused = await api('/providers/' + action, { providerId: 'eac_models' })
      assert.equal(paused.status, 503)
      assert.deepEqual(paused.body, { code: 'eac_service_unavailable', error: 'EAC 模型服务升级中，暂时不可用' })
    }
    assert.deepEqual(before.body.configured, {})
    const saved = await api('/providers/save', { providerId: 'deepseek', apiKey: 'isolated-provider-secret', enabled: true, models: ['http-test'] })
    assert.equal(saved.status, 200)
    assert.equal(saved.body.configured.deepseek.hasKey, true)
    assert.equal(JSON.stringify(saved).includes('isolated-provider-secret'), false)
    assert.equal((await api('/providers/remove', { providerId: 'deepseek' })).status, 200)
  })
  let account
  await check('import publishes subscription models and real gateway inference uses that account', async () => {
    const imported = await api('/subscriptions/import', {
      provider: 'api', label: 'HTTP fixture', credentials: { apiKey: 'isolated-subscription-secret' },
      baseUrl: `http://127.0.0.1:${upstream.address().port}/v1`, models: ['http-test'],
    })
    assert.equal(imported.status, 200)
    account = imported.body.accounts[0]
    const id = `subscription:${account.id}/http-test`
    assert.ok((await api('/summary')).body.catalog.some(row => row.id === id && row.routable))
    const response = await call('/v1/chat/completions', { model: id, messages: [{ role: 'user', content: 'test' }] })
    assert.equal(response.status, 200)
    assert.equal(response.body.choices[0].message.content, 'HTTP_SUBSCRIPTION_OK')
    assert.equal(JSON.stringify(imported).includes('isolated-subscription-secret'), false)
    const usage = (await api('/stats')).body
    assert.equal(usage.requests, 1, 'subscription usage should be counted exactly once')
  })
  await check('unknown quota stays unknown and disabled subscription disappears immediately', async () => {
    const quota = await api('/subscriptions/quota', { id: account.id })
    assert.equal(quota.status, 200)
    assert.equal(quota.body.accounts[0].quota.status, 'unknown')
    assert.equal((await api('/subscriptions/enabled', { id: account.id, enabled: false })).status, 200)
    assert.ok(!(await call('/v1/models')).body.data.some(row => row.id.startsWith(`subscription:${account.id}/`)))
    assert.equal((await api('/subscriptions/remove', { id: account.id })).status, 200)
  })
  await check('library profile and resources use authenticated durable CRUD', async () => {
    const saved = await api('/library/resources/save', { kind: 'prompt', name: 'Review', content: 'Review before changing files.', enabled: true })
    assert.equal(saved.status, 200)
    const list = (await api('/library')).body
    assert.equal(list.resources[0].name, 'Review')
    const profile = await api('/library/profiles/save', { name: 'Default' })
    assert.equal(profile.status, 200)
    const preview = await api('/library/profiles/preview', { id: profile.body.id })
    assert.equal(preview.status, 200)
    assert.equal(preview.body.id, profile.body.id)
    assert.equal(preview.body.changedFields, 0)
    assert.equal((await api('/library/profiles/apply', { id: profile.body.id })).status, 200)
    assert.equal((await api('/library/resources/remove', { id: saved.body.id })).status, 200)
    assert.equal((await api('/library/profiles/remove', { id: profile.body.id })).status, 200)
    assert.deepEqual((await api('/library')).body, { profiles: [], resources: [] })
  })
  await check('client launch rejects missing model and arbitrary executable arguments', async () => {
    const clients = (await api('/workbench')).body.clients
    assert.equal(clients.filter(client => !client.adapter).length, 4)
    assert.equal(clients.filter(client => client.adapter).length, 90)
    assert.equal((await api('/workbench/clients/save', { id: 'codex', executable: process.execPath, cwd: scratch, mode: 'gateway' })).status, 200)
    assert.equal((await api('/workbench/clients/launch', { id: 'codex' })).status, 409)
    assert.equal((await api('/workbench/clients/save', { id: 'codex', args: ['arbitrary'] })).status, 400)
    const archived = 'eac_models/eac/nemotron-3-ultra'
    assert.equal((await api('/workbench/clients/save', { id: 'codex', model: archived })).status, 200)
    const stored = (await api('/workbench')).body.clients.find(client => client.id === 'codex')
    assert.equal(stored.model, archived)
    assert.equal(stored.modelPaused, true)
    assert.equal((await api('/workbench/clients/launch', { id: 'codex' })).status, 409)
  })
  await check('a saved mixed route stays editable but cannot launch or preview just its healthy sibling', async () => {
    const routing = (await api('/routing')).body
    assert.ok(routing.models.some(row => row.id === mixed.models[1]))
    assert.ok(!routing.models.some(row => row.id === mixed.id || row.id === retired))
    assert.deepEqual(routing.combos.find(row => row.id === mixed.id).models, mixed.models)
    assert.deepEqual(new Set(routing.paused), new Set([mixed.id, retired]))
    const preview = await api('/routing/preview', { models: mixed.models, strategy: 'smart' })
    assert.equal(preview.status, 200)
    assert.deepEqual(preview.body, { capacity: null, order: [] })
    assert.equal((await api('/workbench/clients/save', { id: 'codex', model: mixed.id })).status, 200)
    assert.equal((await api('/workbench')).body.clients.find(client => client.id === 'codex').modelPaused, true)
    assert.equal((await api('/workbench/clients/launch', { id: 'codex' })).status, 409)
    const edited = await api('/routing/save', { combo: { ...mixed, models: mixed.models.slice(1), stickyLimit: 1 } })
    assert.equal(edited.status, 200)
    assert.ok(edited.body.usable.some(row => row.id === mixed.id))
    assert.deepEqual((await api('/routing')).body.paused, [])
  })
  await check('routing CRUD publishes groups, previews capacities and rejects recursive membership', async () => {
    const model = (await api('/summary')).body.catalog.find(row => row.channel !== 'combo').id
    const saved = await api('/routing/save', {
      combo: { name: 'HTTP Routing', models: [model], strategy: 'smart', stickyLimit: 1, enabled: true },
    })
    assert.equal(saved.status, 200)
    const group = saved.body.combos.find(row => row.name === 'HTTP Routing')
    assert.ok((await call('/v1/models')).body.data.some(row => row.id === group.id))
    const preview = await api('/routing/preview', { models: [group.id], strategy: 'smart' })
    assert.equal(preview.status, 200)
    assert.ok(preview.body.capacity.contextWindow > 0)
    assert.deepEqual(preview.body.order.map(row => row.id), [model])
    assert.equal((await api('/routing/save', { combo: { ...group, models: [group.id] } })).status, 400)
    assert.equal((await api('/routing/remove', { id: group.id })).status, 200)
    assert.ok(!(await call('/v1/models')).body.data.some(row => row.id === group.id))
  })
  await check('restricted workbench launches fail closed instead of using the unscoped gateway key', async () => {
    const model = (await api('/summary')).body.catalog.find(row => row.routable && row.channel !== 'combo')?.id
    assert.ok(model)
    assert.equal((await api('/workbench/clients/save', {
      id: 'codex', executable: process.execPath, cwd: scratch, mode: 'gateway', model, models: [],
    })).status, 200)
    assert.equal((await api('/workbench/clients/launch', { id: 'codex' })).status, 409)
    assert.equal((await api('/workbench/clients/save', { id: 'codex', models: [model] })).status, 200)
    const existing = (await api('/gateway/keys')).body.keys.length
    for (let index = existing; index < 64; index += 1) {
      assert.equal((await api('/gateway/keys', { label: `limit-${index}`, scopes: ['models:read'] })).status, 200)
    }
    assert.equal((await api('/workbench/clients/launch', { id: 'codex' })).status, 409)
    const row = (await api('/workbench')).body.clients.find(client => client.id === 'codex')
    assert.equal(row.running, false)
  })
  await check('adapter clients connect and disconnect through the workbench routes', async () => {
    const model = (await api('/summary')).body.catalog.find(row => row.routable && row.channel !== 'combo')?.id
    assert.ok(model)
    assert.equal((await api('/workbench/clients/save', { id: 'adapter:qoder', model })).status, 200)
    const connected = await api('/workbench/adapters/connect', { id: 'adapter:qoder' })
    assert.equal(connected.status, 200)
    assert.equal(connected.body.connected, true)
    const disconnected = await api('/workbench/adapters/disconnect', { id: 'adapter:qoder' })
    assert.equal(disconnected.status, 200)
    assert.equal(disconnected.body.connected, false)
  })
  await check('a new installation has no model workspace entry and refuses to start one', async () => {
    const before = await api('/engine/status')
    assert.equal(before.status, 200)
    // A source checkout still carries the pinned binary for development; the
    // retired path is covered by magpie-legacy-test with an empty package.
    if (before.body.available === true) {
      assert.equal((await api('/engine/optional')).status, 503)
      return
    }
    assert.equal(before.body.available, false)
    assert.equal(before.body.retired, true)
    assert.equal(before.body.legacy, false)
    const start = await api('/engine/start', {})
    assert.equal(start.status, 410)
    assert.match(start.body.error, /MAGPIE_ENGINE_RETIRED|no longer included/)
    assert.equal((await api('/engine/optional')).status, 410)
    assert.equal((await api('/engine/start', {}, false)).status, 401)
    const refresh = await api('/engine/refresh', {})
    assert.equal(refresh.status, 200)
    assert.equal(refresh.body.ok, true)
    assert.equal((await api('/engine/status')).body.state, 'stopped')
    assert.equal((await api('/engine/status', undefined, false)).status, 401)
    assert.equal((await api('/engine/ui/', undefined, false)).status, 401)
  })
  await check('both owner surfaces project engine alias failures and retain installed success payloads', async () => {
    const empty = createOptionalWorkbench({ dataDir: path.join(scratch, 'alias-store') })
    try {
      let expectedFailure
      try { await empty.dispatch('enable') } catch (error) { expectedFailure = error }
      assert.equal(expectedFailure?.code, 'MAGPIE_NOT_INSTALLED')
      const installed = { status: { state: 'ready', installed: 1, enabled: true, ready: true },
        versions: [{ id: 'fixture-version' }], readiness: { state: 'READY', reason: null } }
      const unexpectedFailure = new Error('private-workbench-failure-marker')
      const scenarios = [
        { name: 'uninstalled', manager: empty, start: 400, refresh: 200 },
        { name: 'installed', manager: {
          async dispatch(action) { assert.equal(action, 'enable'); return installed },
          async snapshot() { return installed },
        }, start: 200, refresh: 200 },
        { name: 'expected failure', manager: {
          async dispatch() { throw expectedFailure }, async snapshot() { throw expectedFailure },
        }, start: 400, refresh: 400 },
        { name: 'unexpected failure', manager: {
          async dispatch() { throw unexpectedFailure }, async snapshot() { throw unexpectedFailure },
        }, start: 500, refresh: 500 },
      ]
      let aliasChecks = 0
      for (const kind of ['dsh', 'standalone']) for (const scenario of scenarios) {
        const host = await aliasHost(kind, scenario.manager)
        try {
          for (const alias of ['start', 'refresh']) {
            const response = await host.call(alias)
            const label = `${kind} ${scenario.name} ${alias}`
            assert.equal(response.status, scenario[alias], label)
            if (response.status >= 400) assert.deepEqual(response.body, {
              error: response.status === 500 ? 'MAGPIE_FAILED' : 'MAGPIE_NOT_INSTALLED',
            }, label)
            else if (scenario.name === 'installed') assert.deepEqual(response.body, alias === 'start' ? installed.status : installed, label)
            else {
              assert.deepEqual(response.body.versions, [], label)
              assert.equal(response.body.readiness.reason, 'MAGPIE_NOT_INSTALLED', label)
            }
            aliasChecks++
          }
        } finally { await host.close() }
      }
      assert.equal(aliasChecks, 16)
      console.log(`  ok ${aliasChecks} owner-surface engine alias cases`)
    } finally { await empty.close() }
  })
} finally {
  await service?.close()
  upstream.closeAllConnections()
  await new Promise(resolve => upstream.close(resolve))
  assert.ok(fs.realpathSync(scratch).startsWith(fs.realpathSync(os.tmpdir()) + path.sep))
  fs.rmSync(scratch, { recursive: true, force: true })
  if (previousRegistry === undefined) delete process.env.OFM_EXTENSIONS_REGISTRY
  else process.env.OFM_EXTENSIONS_REGISTRY = previousRegistry
}
console.log(`workbench management: ${checks} HTTP integration groups passed`)
