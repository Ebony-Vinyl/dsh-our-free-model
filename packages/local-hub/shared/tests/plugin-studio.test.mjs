import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import { once } from 'node:events'
import { createApiRoutes } from '../../../../index.js'
import { createGateway } from '../../gateway.mjs'
import { createAgentsModule } from '../../agents/index.mjs'
import { createVoiceModule } from '../../voice/index.mjs'
import { createPluginStudio } from '../plugin-studio.mjs'
import { createProductLocalHub } from '../product.mjs'
import { openHubStore } from '../../store.mjs'
import { runCleanupSteps, startStandalone } from '../../../standalone/service.mjs'

async function sandbox(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-studio-test-'))
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()))
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  const dataDir = path.join(root, 'local-hub')
  await fs.mkdir(dataDir)
  const values = new Map()
  const store = { dataDir, read: async (area, name, fallback) => structuredClone(values.get(area + name) ?? fallback),
    write: async (area, name, value) => values.set(area + name, structuredClone(value)), close: async () => {} }
  return { root, store }
}

async function freeLoopbackPort() {
  const server = net.createServer()
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const port = server.address().port
  await new Promise(resolve => server.close(resolve))
  return port
}

async function loopbackPortFree(port) {
  const server = net.createServer()
  return new Promise(resolve => {
    server.once('error', () => resolve(false))
    server.listen(port, '127.0.0.1', () => server.close(() => resolve(true)))
  })
}

test('plugin Studio reuses owner routes, native dispatch, workbench library, voice admission and the mounted MCP transport', { timeout: 120000 }, async t => {
  const { root, store } = await sandbox(t)
  await fs.writeFile(path.join(root, 'studio.html'), '<script src="./assets/studio.js"></script>')
  await fs.writeFile(path.join(root, 'assets.json'), '["studio.js"]')
  await fs.writeFile(path.join(root, 'studio.js'), 'export {}')
  const settings = { get: () => ({ enabled: true }) }
  const peer = { principal: { kind: 'owner' }, signal: new AbortController().signal }
  const guest = { ...peer, principal: { kind: 'guest' } }
  let publishNative
  const nativeCandidate = new Promise(resolve => { publishNative = resolve })
  let studio
  const handler = createApiRoutes({ studio: () => studio })
  const server = http.createServer(async (req, res) => {
    if (await studio.handleAgentRequest(req, res)) return
    const principal = req.headers['x-test-owner'] ? peer : req.headers['x-test-guest'] ? guest : undefined
    await handler(req, res, principal)
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const origin = `http://127.0.0.1:${server.address().port}`
  const base = origin + '/relay/api/our-free-model/studio'
  const request = (route, body, headers = {}) => fetch(base + route, { method: body === undefined ? 'GET' : 'POST',
    headers: { 'x-test-owner': 'yes', 'content-type': 'application/json', ...headers }, body: JSON.stringify(body), signal: AbortSignal.timeout(30000) })
  const api = async (route, body) => {
    const response = await request('/api' + route, body)
    const result = await response.json()
    assert.equal(response.status, 200, `${route}: ${result.error?.code}`)
    return result
  }
  try {
    studio = createPluginStudio({ dataDir: root, assetsDirectory: root, settings, gateway: createGateway({ settings }),
      eac: { describe: () => ({ error: { code: 'eac_service_unavailable' }, speechModels: [], asrModels: [] }) },
      runtime: { publicModelRows: () => [{ id: 'test-model', object: 'model' }] }, workbenchOptions: { home: root, env: {} },
      usageStats: () => ({ requests: 5, models: [], days: [] }),
      nativeCandidate, testModel: async model => ({ model }),
      eacAuth: { status: () => ({ available: true, authorized: true, starred: true, repo: 'sample/project', login: 'fixture', avatar: 'private' }) },
      getAgentOrigin: () => origin, getForward: () => ({ url: origin, port: server.address().port }),
      localHubOptions: { store, factories: [createAgentsModule, createVoiceModule] },
    })
    const hub = await studio.ready
    for (const route of ['/', '/assets/studio.js', '/api/library', '/api/local-hub/status', '/api/native/status', '/api/summary', '/api/stats']) {
      assert.equal((await fetch(base + route)).status, 401)
      assert.equal((await fetch(base + route, { headers: { 'x-test-guest': 'yes' } })).status, 403)
    }
    assert.equal((await api('/health')).capabilities.native, false)
    assert.deepEqual(await api('/summary'), { catalog: [{ id: 'test-model', name: 'test-model', routable: true }] })
    assert.equal((await api('/stats')).requests, 5)
    publishNative({ status: () => ({ packages: [] }), dispatch: async input => ({ method: input.method }) })
    assert.equal((await api('/info')).capabilities.native, true)
    const page = await request('/?page=agents')
    assert.equal(page.status, 200)
    assert.match(page.headers.get('content-security-policy'), /frame-ancestors 'self'/)
    assert.equal(await (await request('/assets/studio.js')).text(), 'export {}')
    assert.equal((await request('/assets/other.js')).status, 404)
    assert.equal((await api('/local-hub/status')).state, 'ready')
    assert.equal((await api('/native/rpc', { method: 'accounts.list' })).method, 'accounts.list')
    assert.equal((await api('/models/test', { model: 'local-test' })).model, 'local-test')
    assert.deepEqual(await api('/eac/status'), { available: true, authorized: true, starred: true, repo: 'sample/project' })
    assert.deepEqual(Object.keys(await api('/workbench')), ['clients'])
    const ticket = '/api/local-hub/voice/stream/ticket'
    assert.equal((await request(ticket, {}, { origin })).status, 401)
    assert.equal((await request(ticket, {}, { origin: 'http://localhost:1', cookie: 'test=1' })).status, 403)
    assert.equal((await request(ticket, {}, { origin, cookie: 'test=1' })).status, 200)
    const item = await api('/library/resources/save', { kind: 'mcp', name: 'demo', content: JSON.stringify({ command: 'fixture' }), enabled: false })
    assert.equal((await api('/library')).resources[0].id, item.id)
    await api('/library/resources/remove', { id: item.id })
    assert.deepEqual((await api('/library')).resources, [])
    await api('/workbench/clients/save', { id: 'codex', executable: process.execPath, cwd: root, mode: 'gateway' })
    const agentId = 'workbench-codex'
    const { planId } = await api('/local-hub/agents/plan', { agentId, mouth: true })
    const apply = await api('/local-hub/agents/apply', { planId })
    const applied = await hub.ctx.jobs.wait(apply.job.id)
    assert.equal(applied.state, 'succeeded', applied.errorCode)
    assert.ok((await api('/library')).resources.some(item => item.clientId === 'codex' && item.kind === 'mcp'))
    const mouth = `${origin}/api/local-hub-agents/00000000-0000-4000-8000-000000000000/mouth`
    assert.equal((await fetch(mouth, { headers: { origin } })).status, 403)
    const rollback = await api('/local-hub/agents/rollback', { agentId })
    assert.equal((await hub.ctx.jobs.wait(rollback.job.id)).state, 'succeeded')
    assert.deepEqual((await api('/library')).resources, [])
    assert.equal(studio.close(), studio.close())
    await studio.close()
    assert.equal((await request('/api/library')).status, 503)
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await studio?.close()
  }
})

test('plugin Studio resolves a symlinked dataDir alias before mounting the workbench library', { timeout: 60000 }, async t => {
  const { root, store } = await sandbox(t)
  const real = path.join(root, 'real')
  await fs.mkdir(real)
  const alias = path.join(root, 'alias')
  await fs.symlink(real, alias, process.platform === 'win32' ? 'junction' : 'dir')
  const settings = { get: () => ({ enabled: true }) }
  const mount = dataDir => createPluginStudio({
    dataDir, assetsDirectory: root, settings, gateway: createGateway({ settings }),
    eac: { describe: () => ({ error: { code: 'eac_service_unavailable' }, speechModels: [], asrModels: [] }) },
    runtime: { publicModelRows: () => [] }, usageStats: () => ({ requests: 0, models: [], days: [] }),
    testModel: async model => ({ model }),
    eacAuth: { status: () => ({ available: true, authorized: true, starred: true, repo: 'sample/project', login: 'fixture', avatar: 'private' }) },
    getAgentOrigin: () => 'http://127.0.0.1:1', getForward: () => null, localHubOptions: { store, factories: [] },
  })
  assert.throws(() => mount(alias), /Symlinks are not allowed/)
  const studio = mount(path.join(alias, 'missing', 'nested', 'state'))
  t.after(() => studio.close())
  const hub = await studio.ready
  assert.ok(hub)
})

test('standalone listener admits sessions during Hub startup and shutdown aborts a pending factory', { timeout: 90000 }, async t => {
  const { root, store } = await sandbox(t)
  const previous = process.env.OFM_TEST_UPSTREAM
  process.env.OFM_TEST_UPSTREAM = 'fixture'
  let service
  try {
    service = await startStandalone({ dataDir: root, port: 0, refresh: false, nativeCandidate: false, logger: {},
      localHubOptions: { store, factories: [async ctx => {
        if (!ctx.signal.aborted) await once(ctx.signal, 'abort')
        ctx.signal.throwIfAborted()
      }] },
    })
    const endpoint = service.url + '/api/management/local-hub/status'
    assert.equal((await fetch(endpoint)).status, 401)
    const login = await fetch(service.url + '/api/management/session', { method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ bootstrapToken: new URL(service.managementUrl).hash.slice('#login='.length) }) })
    const cookie = login.headers.get('set-cookie').split(';', 1)[0]
    const status = await fetch(endpoint, { headers: { cookie } })
    assert.equal(status.status, 503)
    assert.equal((await status.json()).error.code, 'LH_NOT_READY')
    assert.equal((await fetch(service.url + '/api/local-hub-agents/unknown')).status, 503)
    assert.equal(service.close(), service.close())
    await service.close()
    await assert.rejects(service.localHubReady)
    await assert.rejects(service.ready)
  } finally {
    await service?.close()
    if (previous === undefined) delete process.env.OFM_TEST_UPSTREAM
    else process.env.OFM_TEST_UPSTREAM = previous
  }
})

test('product hub close aborts a pending startup once and rejects later starts', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-product-hub-close-'))
  t.after(async () => {
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()))
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  })
  const dataDir = path.join(root, 'first')
  await fs.mkdir(dataDir, { recursive: true })
  const store = await openHubStore({ dataDir })
  let startedResolve
  const started = new Promise(resolve => { startedResolve = resolve })
  let aborts = 0
  const gateway = { closes: 0, close() { this.closes++ } }
  const hub = createProductLocalHub({
    dataDir, logger: { warn() {} }, gateway,
    localHubOptions: {
      store,
      factories: [async ctx => {
        startedResolve()
        await new Promise(resolve => {
          if (ctx.signal.aborted) resolve()
          else ctx.signal.addEventListener('abort', resolve, { once: true })
        })
        aborts++
        ctx.signal.throwIfAborted()
      }],
    },
    agentOrigin: () => null,
  })
  const ready = hub.start()
  await started
  const firstClose = hub.close()
  const secondClose = hub.close()
  assert.equal(firstClose, secondClose)
  await firstClose
  await assert.rejects(ready)
  assert.equal(aborts, 1)
  assert.equal(gateway.closes, 1)
  assert.equal(hub.current, undefined)

  const idleDir = path.join(root, 'second')
  await fs.mkdir(idleDir, { recursive: true })
  const idleStore = await openHubStore({ dataDir: idleDir })
  const idleGateway = { closes: 0, close() { this.closes++ } }
  const idle = createProductLocalHub({
    dataDir: idleDir, logger: { warn() {} }, gateway: idleGateway,
    localHubOptions: { store: idleStore, factories: [] },
    agentOrigin: () => null,
  })
  const closed = idle.close()
  assert.equal(closed, idle.close())
  await closed
  await assert.rejects(idle.start(), error => error.code === 'LH_CLOSED')
  assert.equal(idleGateway.closes, 1)
  await idleStore.close()
})

test('cleanup helper keeps running after rejected and throwing steps in order', async () => {
  const calls = []
  const asyncError = new Error('async cleanup failed')
  const syncError = new Error('sync cleanup failed')
  const errors = await runCleanupSteps([
    async () => { calls.push('one'); throw asyncError },
    () => { calls.push('two') },
    () => { calls.push('three'); throw syncError },
    async () => { calls.push('four') },
  ])
  assert.deepEqual(calls, ['one', 'two', 'three', 'four'])
  assert.deepEqual(errors, [asyncError, syncError])
})

test('standalone startup failure finishes cleanup after a rejected lifecycle step and keeps the startup error', { timeout: 90000 }, async t => {
  const { root } = await sandbox(t)
  const previous = process.env.OFM_TEST_UPSTREAM
  process.env.OFM_TEST_UPSTREAM = 'fixture'
  t.after(() => {
    if (previous === undefined) delete process.env.OFM_TEST_UPSTREAM
    else process.env.OFM_TEST_UPSTREAM = previous
  })
  const port = await freeLoopbackPort()
  const original = Object.assign(new Error('logger warning failed'), { code: 'LOGGER_WARNING_FAILED' })
  const warnings = []
  await assert.rejects(startStandalone({
    dataDir: root, port, refresh: false, nativeCandidate: false,
    lanEnabled: true, lanPort: 0,
    startRelay: async () => { throw new Error('fixture relay cannot start') },
    logger: {
      info() {},
      warn(message) {
        warnings.push(String(message))
        if (String(message).includes('LAN relay could not start')) throw original
      },
    },
  }), error => error === original)
  assert.ok(warnings.some(message => message.includes('LAN relay could not start')))
  assert.equal(await loopbackPortFree(port), true)
  await assert.rejects(fs.access(path.join(root, 'service.lock')), error => error?.code === 'ENOENT')
})

test('standalone close cleans up after a rejected relay change and stays idempotent', { timeout: 90000 }, async t => {
  const { root } = await sandbox(t)
  const previous = process.env.OFM_TEST_UPSTREAM
  process.env.OFM_TEST_UPSTREAM = 'fixture'
  let service
  try {
    service = await startStandalone({
      dataDir: root, port: 0, refresh: false, nativeCandidate: false, logger: { warn() {}, info() {} },
      lanEnabled: true, lanPort: 0,
      startRelay: async () => ({ port: 0, close: async () => { throw Object.assign(new Error('fixture relay close failed'), { code: 'RELAY_CLOSE_FAILED' }) } }),
    })
    const token = new URLSearchParams(new URL(service.managementUrl).hash.slice(1)).get('login')
    const login = await fetch(service.url + '/api/management/session', {
      method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify({ bootstrapToken: token }), signal: AbortSignal.timeout(10000),
    })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie').split(';')[0]
    const update = await fetch(service.url + '/api/management/settings', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify({ standaloneLanEnabled: false }), signal: AbortSignal.timeout(10000),
    })
    assert.equal(update.status, 500)
    await update.text()
    const port = service.port
    const closing = service.close()
    assert.equal(service.close(), closing)
    await closing
    assert.equal(await loopbackPortFree(port), true)
    await assert.rejects(fs.access(path.join(root, 'service.lock')), error => error?.code === 'ENOENT')
    await assert.rejects(fetch(service.url + '/api/management/summary', { signal: AbortSignal.timeout(1000), headers: { connection: 'close' } }))
  } finally {
    await service?.close()?.catch?.(() => {})
    if (previous === undefined) delete process.env.OFM_TEST_UPSTREAM
    else process.env.OFM_TEST_UPSTREAM = previous
  }
})

test('standalone shutdown after a relay close does not bind a replacement relay', { timeout: 90000 }, async t => {
  const { root } = await sandbox(t)
  const previous = process.env.OFM_TEST_UPSTREAM
  process.env.OFM_TEST_UPSTREAM = 'fixture'
  let service
  let releaseClose
  try {
    const closeGate = new Promise(resolve => { releaseClose = resolve })
    let markCloseStarted
    const closeStarted = new Promise(resolve => { markCloseStarted = resolve })
    let starts = 0
    let closes = 0
    service = await startStandalone({
      dataDir: root, port: 0, refresh: false, nativeCandidate: false, logger: { warn() {}, info() {} },
      lanEnabled: true, lanPort: 0,
      startRelay: async () => {
        starts += 1
        return { port: 0, host: '0.0.0.0', close: async () => { closes += 1; markCloseStarted(); await closeGate } }
      },
    })
    assert.equal(starts, 1)
    const token = new URLSearchParams(new URL(service.managementUrl).hash.slice(1)).get('login')
    const login = await fetch(service.url + '/api/management/session', {
      method: 'POST', headers: { 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify({ bootstrapToken: token }), signal: AbortSignal.timeout(10000),
    })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie').split(';')[0]
    const changing = fetch(service.url + '/api/management/settings', {
      method: 'POST', headers: { cookie, 'content-type': 'application/json', connection: 'close' },
      body: JSON.stringify({ standaloneLanPort: 43434 }), signal: AbortSignal.timeout(15000),
    }).then(async response => { await response.text().catch(() => {}); return response.status }, () => 'fetch-failed')
    let timer
    await Promise.race([
      closeStarted,
      new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('relay close did not start')), 5000); timer.unref?.() }),
    ])
    clearTimeout(timer)
    const closing = service.close()
    releaseClose()
    await closing
    const changeStatus = await changing
    assert.ok(changeStatus === 'fetch-failed' || typeof changeStatus === 'number', `unexpected settings status: ${changeStatus}`)
    assert.equal(starts, 1)
    assert.equal(closes, 1)
    assert.equal(await loopbackPortFree(service.port), true)
    await assert.rejects(fs.access(path.join(root, 'service.lock')), error => error?.code === 'ENOENT')
  } finally {
    releaseClose?.()
    await service?.close()?.catch?.(() => {})
    if (previous === undefined) delete process.env.OFM_TEST_UPSTREAM
    else process.env.OFM_TEST_UPSTREAM = previous
  }
})
