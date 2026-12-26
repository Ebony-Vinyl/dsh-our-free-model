import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import os from 'node:os'
import http from 'node:http'
import { once } from 'node:events'
import { createLocalHub, pausedHubForStorageError } from '../../index.mjs'
import { createEvents } from '../../events.mjs'
import { createJobs } from '../../jobs.mjs'
import { createRegistry } from '../../registry.mjs'
import { openHubStore } from '../../store.mjs'
import { createGateway } from '../../gateway.mjs'
import { validateCapability, validateModelEntry, publicJson } from '../../contracts.mjs'
import { buildAggregateCatalog, postAggregateStreamed } from '../../../../src/aggregate.js'
import { startByteProcess } from '../../../../src/plugin-platform/helpers/process.mjs'
import { createHostPorts } from '../host-ports.mjs'
import { createArchive } from '../archive.mjs'
import { createSystemArchiveReader, readerInsideDirectory } from '../system-archive.mjs'
import { createEacAudioPort } from '../providers.mjs'
import { createCatalogNetwork } from '../catalog-network.mjs'
import { crc32 } from 'node:zlib'
import { ChildProcess, execFile } from 'node:child_process'
import { promisify } from 'node:util'

const memoryStore = () => {
  const values = new Map()
  return { dataDir: '/hub-test', read: async (area, name, fallback) => structuredClone(values.get(area + '/' + name) ?? fallback), write: async (area, name, value) => { values.set(area + '/' + name, structuredClone(value)) }, close: async () => {} }
}
function fakeEngine(overrides = {}) {
  let closed = 0
  return {
    describe: () => ({ id: 'fake-engine', kinds: ['llm'], displayName: 'Synthetic engine', codeLicense: 'MIT', platforms: [], distribution: 'external' }),
    status: () => ({ state: 'running', port: 12345, token: 'private-token-never-a-dto' }),
    install: async () => {}, verify: async () => {}, start: async () => {}, stop: async () => {}, health: async () => ({ ready: true }), models: () => [],
    withConnection: async fn => fn({ baseUrl: 'http://127.0.0.1:12345/v1', headers: { authorization: 'Bearer fake-private-engine-credential' } }),
    logTail: () => [], close: async () => { closed++ }, closed: () => closed, ...overrides,
  }
}
const moduleOf = (overrides = {}) => ({ id: 'fake-module', routes: [], engines: [], capabilities: [], snapshot: () => ({ experimental: true }), close: async () => {}, ...overrides })
async function fixtureServer(handler) {
  const server = http.createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { server, base: `http://127.0.0.1:${server.address().port}`, close: async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) } }
}

test('a paused hub keeps storage diagnostics behind the existing privileged session boundary', async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-hub-paused-'))
  const file = path.join(dir, 'local-hub')
  let server
  try {
    await fs.writeFile(file, 'preserve the original')
    const rejected = await createLocalHub({ dataDir: dir }).then(() => assert.fail('must not open storage'), error => error)
    const paused = pausedHubForStorageError(rejected)
    assert.ok(paused)
    assert.equal(pausedHubForStorageError({ code: 'UNEXPECTED' }), null)
    assert.equal(pausedHubForStorageError({ code: 'HELPER_STORAGE_UNSAFE' }).code, 'LH_STORAGE_UNSAFE')
    assert.equal(pausedHubForStorageError({ code: 'EACCES' }).code, 'LH_STORAGE_FAILED')
    const httpFixture = await fixtureServer((req, res) => paused.handleRequest(req, res, {
      authenticated: ['member', 'owner'].includes(req.headers['x-fixture-session']),
      privileged: req.headers['x-fixture-session'] === 'owner',
    }))
    server = httpFixture.server
    const url = httpFixture.base + '/api/management/local-hub/status'
    for (const [session, expected, code] of [['none', 401, 'LH_UNAUTHORIZED'], ['member', 403, 'LH_FORBIDDEN'], ['owner', 503, paused.code]]) {
      const response = await fetch(url, { headers: { 'x-fixture-session': session } })
      assert.equal(response.status, expected)
      const result = await response.json()
      assert.equal(result.error.code, code)
      assert.equal(JSON.stringify(result).includes(dir), false)
    }
    assert.equal(await fs.readFile(file, 'utf8'), 'preserve the original')
  } finally {
    if (server) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) }
    await fs.rm(dir, { recursive: true, force: true })
  }
})

test('capabilities require real evidence and model file/auxiliary metadata is separate', () => {
  assert.throws(() => validateCapability({ id: 'chat', state: 'available', evidence: { level: 'TESTED' } }), { code: 'LH_INVALID_INPUT' })
  assert.equal(validateCapability({ id: 'chat', state: 'available', evidence: { level: 'VERIFIED-REAL', ref: 'real/chat.json', at: '2026-12-12T00:00:00Z' } }).state, 'available')
  const model = { id: 'tiny', family: 'synthetic', params: 1, auxiliaryParams: [{ name: 'mtp', params: 2 }], files: [{ name: 'tiny.gguf', size: 1, sha256: 'a'.repeat(64), url: ['https://hf-mirror.com/fixture/tiny.gguf'] }], quant: 'Q4', minVramGB: null, minRamGB: null, ctxMax: null, license: { code: 'MIT', weights: 'MIT', commercialOk: true }, capabilities: ['chat'], tiers: [] }
  assert.equal(validateModelEntry(model).auxiliaryParams[0].params, 2)
  assert.throws(() => publicJson({ headers: { authorization: 'private' } }), { code: 'LH_PUBLIC_DATA_UNSAFE' })
})

test('registry rejects duplicate module/engine/capability/route ids and closes failed boot', async () => {
  for (const pair of [
    [moduleOf(), moduleOf()],
    [moduleOf({ engines: [fakeEngine()] }), moduleOf({ id: 'other', engines: [fakeEngine()] })],
    [moduleOf({ capabilities: [{ id: 'chat', state: 'experimental', evidence: { level: 'SOURCE' } }] }), moduleOf({ id: 'other', capabilities: [{ id: 'chat', state: 'experimental', evidence: { level: 'SOURCE' } }] })],
    [moduleOf({ routes: [{ method: 'GET', path: '/fake/:id', handle() {} }] }), moduleOf({ id: 'other', routes: [{ method: 'GET', path: '/fake/special', handle() {} }] })],
  ]) {
    let closes = 0
    const factories = pair.map(value => async () => ({ ...value, close: () => { closes++ } }))
    await assert.rejects(createRegistry({}, { factories }), { code: 'LH_DUPLICATE_ID' })
    assert.equal(closes, 2)
  }
})

test('jobs cancel pending and running operations, bound logs and persist terminal summaries', async () => {
  const store = memoryStore(), events = createEvents()
  const jobs = await createJobs({ store, events, logLimit: 3 })
  const pending = jobs.run({ kind: 'install' }, async () => assert.fail('cancelled queued job ran'))
  jobs.cancel(pending.id)
  assert.equal((await jobs.wait(pending.id)).state, 'cancelled')
  let ready
  const started = new Promise(resolve => { ready = resolve })
  const running = jobs.run({ kind: 'download' }, async job => {
    for (let index = 0; index < 8; index++) job.log('FIXTURE_PROGRESS')
    job.update({ phase: 'transfer', progress: { done: 1, total: 2, unit: 'bytes' } })
    ready()
    await new Promise(resolve => job.signal.addEventListener('abort', resolve, { once: true }))
    return { shouldNeverSucceed: true }
  })
  await started
  assert.equal(jobs.cancel(running.id).state, 'running')
  const terminal = await jobs.wait(running.id)
  assert.equal(terminal.state, 'cancelled')
  assert.equal(terminal.logs.length, 3)
  assert.equal(terminal.result, undefined)
  const success = jobs.run({ kind: 'verify' }, async () => ({ hashVerified: true }))
  assert.equal((await jobs.wait(success.id)).state, 'succeeded')
  await jobs.close()
  const reopened = await createJobs({ store })
  assert.equal(reopened.get(success.id).result.hashVerified, true)
  assert.equal(reopened.get(running.id).errorCode, 'LH_CANCELLED')
  await reopened.close()
  events.close()
})

test('persisted unfinished jobs recover as interrupted and storage failure never reports success', async () => {
  const store = memoryStore()
  await store.write('jobs', 'history.json', { schemaVersion: 1, jobs: [{ id: 'old', kind: 'install', state: 'running', phase: 'verify', progress: null, createdAt: '2026-12-12T00:00:00Z', updatedAt: '2026-12-12T00:00:00Z', logs: [] }] })
  const jobs = await createJobs({ store })
  assert.equal(jobs.get('old').errorCode, 'LH_INTERRUPTED')
  await jobs.close()
  const failing = await createJobs({ store: { ...memoryStore(), write: async () => { throw new Error('private-upstream-error') } } })
  const job = failing.run({ kind: 'verify' }, async () => assert.fail('work ran before persistence'))
  assert.equal((await failing.wait(job.id)).errorCode, 'LH_STORAGE_FAILED')
  await failing.close()
})

test('SSE replay is bounded, rejects unknown cursors and closes active streams', async () => {
  const events = createEvents({ capacity: 2, bootId: 'test-boot' })
  const first = events.publish('job.updated', { id: 'one' })
  events.publish('job.updated', { id: 'two' })
  events.publish('job.updated', { id: 'three' })
  assert.deepEqual(events.replay(first.id).map(row => row.data.id), ['two', 'three'])
  assert.throws(() => events.replay('other-boot:1'), { code: 'LH_REPLAY_EXPIRED' })
  events.publish('job.updated', { id: 'four' })
  assert.throws(() => events.replay(first.id), { code: 'LH_REPLAY_EXPIRED' })
  const server = await fixtureServer((req, res) => events.serve(req, res, { afterId: 'test-boot:3' }))
  try {
    const response = await fetch(server.base)
    const reader = response.body.getReader()
    const { value } = await reader.read()
    assert.match(Buffer.from(value).toString(), /event: job.updated/)
    assert.match(Buffer.from(value).toString(), /four/)
    events.close()
    await reader.cancel()
  } finally { events.close(); await server.close() }
})

test('hub HTTP fence rejects absent/basic sessions and validates JSON/body allowlists', async () => {
  const engine = fakeEngine()
  const hub = await createLocalHub({ store: memoryStore(), factories: [async () => moduleOf({ engines: [engine], routes: [{ method: 'POST', path: '/fake/install', bodyKeys: ['name'], maxBodyBytes: 32, handle: ({ body, ctx }) => ({ job: ctx.jobs.run({ kind: 'install' }, async () => ({ name: body.name })) }) }] })] })
  const server = await fixtureServer((req, res) => hub.handleRequest(req, res, { authenticated: req.headers['x-fixture-session'] !== undefined, privileged: req.headers['x-fixture-session'] === 'owner' }))
  const call = (path, options) => fetch(server.base + '/api/management/local-hub' + path, options)
  try {
    assert.equal((await call('/status')).status, 401)
    assert.equal((await call('/status', { headers: { 'x-fixture-session': 'basic' } })).status, 403)
    assert.equal((await call('/engines')).status, 401)
    assert.equal((await call('/engines', { headers: { 'x-fixture-session': 'basic' } })).status, 403)
    const headers = { 'x-fixture-session': 'owner', 'content-type': 'application/json', 'x-ofm-lang': 'en' }
    const response = await call('/status', { headers })
    const status = await response.json()
    assert.equal(status.engines[0].status.state, 'running')
    const engines = await call('/engines', { headers })
    assert.equal(engines.status, 200)
    assert.deepEqual(await engines.json(), { engines: status.engines })
    assert.doesNotMatch(JSON.stringify(status), /private-token|12345|127\.0\.0\.1|"token"/)
    const invalid = await call('/fake/install', { method: 'POST', headers, body: '{"name":"a","extra":1}' })
    assert.equal(invalid.status, 400)
    assert.equal((await invalid.json()).error.code, 'LH_INVALID_INPUT')
    assert.equal((await call('/fake/install', { method: 'POST', headers, body: JSON.stringify({ name: 'x'.repeat(100) }) })).status, 413)
    const installed = await (await call('/fake/install', { method: 'POST', headers, body: '{"name":"test"}' })).json()
    assert.equal((await hub.ctx.jobs.wait(installed.job.id)).state, 'succeeded')
    assert.equal((await call('/events?after=wrong', { headers })).status, 409)
    assert.equal((await call('/status', { method: 'POST', headers, body: '{}' })).status, 405)
  } finally { await hub.close(); await server.close() }
  assert.equal(engine.closed(), 0) // Module owns engine cleanup; see next test.
})

test('hub close aborts work, closes module engines once and rejects new jobs', async () => {
  const engine = fakeEngine()
  const hub = await createLocalHub({ store: memoryStore(), factories: [async () => moduleOf({ engines: [engine], close: () => engine.close() })] })
  const job = hub.ctx.jobs.run({ kind: 'start' }, async context => { await new Promise(resolve => context.signal.addEventListener('abort', resolve, { once: true })) })
  await hub.close(); await hub.close()
  assert.equal(hub.ctx.jobs.get(job.id).state, 'cancelled')
  assert.equal(engine.closed(), 1)
  assert.throws(() => hub.ctx.jobs.run({ kind: 'start' }, async () => {}), { code: 'LH_CLOSED' })
})

test('hub composes catalog services before factories, resolves deferred voice/vision and joins cleanup', async () => {
  const hardware = { snapshot: async () => ({ experimental: true }) }, catalog = { get: async () => null }, downloads = { ensure: async () => { throw new Error('fixture not ready') } }
  let voice = null, vision = null, closes = 0, foundation
  const createServices = async ctx => { foundation = ctx; return { hardware, catalog, downloads, verifyExecutable: async () => false, close: async () => { closes++ } } }
  const factories = [async ctx => {
    assert.equal(ctx.catalog, catalog); assert.equal(ctx.downloads, downloads); assert.equal(ctx.hardware, hardware)
    assert.equal(ctx.jobs, foundation.jobs); assert.equal(ctx.voice, null); assert.equal(ctx.vision, null)
    return moduleOf()
  }]
  const hub = await createLocalHub({ store: memoryStore(), createServices, factories, ports: { voice: () => voice, vision: () => vision } })
  voice = Object.freeze({ resolve: async () => ({ experimental: true }) }); vision = Object.freeze({ describe: async () => ({ experimental: true }) })
  assert.equal(hub.ctx.voice, voice); assert.equal(hub.ctx.vision, vision)
  await hub.close(); await hub.close()
  assert.equal(closes, 1); assert.equal(foundation.signal.aborted, true)
  await assert.rejects(createLocalHub({ store: memoryStore(), createServices, factories: [async () => { throw new Error('fixture boot failure') }] }))
  assert.equal(closes, 2)
})

test('private provider publishes models through aggregate and uses authenticated direct engine transport', async () => {
  let requestAuth, outboundModel
  const engineServer = await fixtureServer(async (req, res) => {
    requestAuth = req.headers.authorization
    let body = ''
    for await (const chunk of req) body += chunk
    outboundModel = JSON.parse(body).model
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ choices: [{ message: { role: 'assistant', content: 'synthetic answer' }, finish_reason: 'stop' }] }))
  })
  let settingsValue = { aggregate: { enabled: true, providers: {} } }
  const settings = { get: () => settingsValue, update: patch => { settingsValue = { ...settingsValue, ...patch } } }
  const gateway = createGateway({ settings })
  const engine = fakeEngine({ withConnection: fn => fn({ baseUrl: engineServer.base + '/v1', headers: { authorization: 'Bearer synthetic-engine-secret-at-least-32-chars' } }) })
  gateway.bindRegistry({ engine: () => engine })
  try {
    gateway.register({ engineId: 'fake-engine', models: [{ id: 'tiny', modelId: 'real/tiny', displayName: 'Tiny synthetic', vision: false }] })
    const config = gateway.runtimeSettings.get().aggregate
    assert.equal(buildAggregateCatalog(config)[0].id, 'ofm_local/tiny')
    assert.equal(buildAggregateCatalog(config)[0].c10Local, true)
    assert.doesNotMatch(JSON.stringify({ stored: settingsValue, view: gateway.runtimeSettings.get(), dto: gateway.snapshot() }), /127\.0\.0\.1|synthetic-engine-secret|"apiKey"/)
    const frames = []
    await postAggregateStreamed({ config, providerId: 'ofm_local', modelId: 'tiny', body: { messages: [{ role: 'user', content: 'hello' }] }, onData: frame => frames.push(frame) })
    assert.match(requestAuth, /^Bearer synthetic-engine-secret/)
    assert.equal(outboundModel, 'real/tiny')
    assert.match(frames.join(''), /synthetic answer/)
    assert.equal(buildAggregateCatalog({ enabled: true, providers: { ofm_local: { enabled: true, apiKey: 'forged', baseUrl: engineServer.base + '/v1', models: ['forged'] } } }).length, 0)
    gateway.close()
    assert.equal(buildAggregateCatalog(gateway.runtimeSettings.get().aggregate).length, 0)
  } finally { gateway.close(); await engineServer.close() }
})

test('private store persists atomic summaries and prevents traversal and parallel owners', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-hub-store-'))
  // Dedicated synthetic directory; ACL protection itself is covered by the
  // existing helpers suite. Avoid repeating slow Windows ACL subprocesses here.
  const protect = async value => { await fs.mkdir(value, { recursive: true, mode: 0o700 }); return value }
  let store
  try {
    store = await openHubStore({ dataDir: temp, protect })
    await store.write('jobs', 'history.json', { schemaVersion: 1, jobs: [] })
    assert.deepEqual(await store.read('jobs', 'history.json'), { schemaVersion: 1, jobs: [] })
    assert.throws(() => store.write('jobs', '../escape.json', {}), { code: 'LH_INVALID_INPUT' })
    await fs.mkdir(path.join(temp, 'local-hub', 'jobs', 'directory.json'))
    await assert.rejects(store.remove('jobs', 'directory.json'), { code: 'LH_STORAGE_FAILED' })
    assert.equal(await store.remove('jobs', 'missing.json'), false)
    await assert.rejects(openHubStore({ dataDir: temp, protect }))
    await store.close()
    const reopened = await openHubStore({ dataDir: temp, protect })
    assert.equal((await reopened.read('jobs', 'history.json')).schemaVersion, 1)
    await reopened.close()
  } finally { await store?.close(); await fs.rm(temp, { recursive: true, force: true }) }
})

test('host ports reserve/release loopback and reject untrusted transport/executable', async () => {
  const ports = createHostPorts({ dataDir: os.tmpdir() })
  const lease = await ports.process.reservePort()
  assert.equal(typeof lease.port, 'number')
  await lease.release(); await lease.release()
  await assert.rejects(ports.network.loopbackFetch('https://example.com/'), { code: 'LH_INVALID_INPUT' })
  await assert.rejects(ports.process.spawn(['relative.exe'], {}), { code: 'LH_INVALID_INPUT' })
  await ports.process.close()
})

test('catalog network allows only explicit credential-free HTTPS reads and honors abort', async () => {
  let requests = 0
  const controller = new AbortController()
  const network = createCatalogNetwork({ transport: async (url, options) => {
    requests++; assert.equal(new URL(url).hostname, 'hf-mirror.com'); assert.equal(options.credentials, 'omit'); assert.equal(options.redirect, 'manual')
    return Response.json({ synthetic: true })
  } })
  const options = { method: 'GET', redirect: 'manual', headers: { Range: 'bytes=0-1' }, signal: controller.signal }
  await network.fetch('https://hf-mirror.com/synthetic/model', options)
  await assert.rejects(network.fetch('http://127.0.0.1/synthetic', options), { code: 'LH_INVALID_INPUT' })
  await assert.rejects(network.fetch('https://hf-mirror.com/synthetic', { ...options, method: 'POST' }), { code: 'LH_INVALID_INPUT' })
  await assert.rejects(network.fetch('https://hf-mirror.com/synthetic', { ...options, headers: { authorization: 'Bearer fixture-only' } }), { code: 'LH_FORBIDDEN' })
  controller.abort()
  await assert.rejects(network.fetch('https://hf-mirror.com/synthetic', options), { name: 'AbortError' })
  assert.equal(requests, 1)
})

test('Bun release network port allows only the pinned GitHub release and approved asset hosts', async () => {
  const requests = []
  const network = createCatalogNetwork({ transport: async (url, options) => {
    requests.push({ url, options })
    return new Response(null, { status: 302, headers: { location: 'https://release-assets.githubusercontent.com/asset?signature=synthetic' } })
  } })
  const signal = new AbortController().signal
  const release = 'https://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-windows-x64.zip'
  const response = await network.fetchGithubReleaseAsset(release, { method: 'GET', redirect: 'manual', signal })
  assert.equal(response.status, 302)
  assert.equal(requests.length, 1)
  assert.equal(requests[0].options.credentials, 'omit')
  assert.equal(requests[0].options.redirect, 'manual')
  assert.equal(requests[0].options.referrerPolicy, 'no-referrer')
  assert.equal(new Headers(requests[0].options.headers).has('authorization'), false)
  for (const url of [
    'http://github.com/oven-sh/bun/releases/download/bun-v1.4.5/bun-windows-x64.zip',
    'https://github.com/other/repository/releases/download/bun-v1.4.5/bun-windows-x64.zip',
    'https://unlisted.example.invalid/bun.zip',
    'https://objects.githubusercontent.com:444/asset',
  ]) await assert.rejects(network.fetchGithubReleaseAsset(url, { method: 'GET', redirect: 'manual', signal }), { code: 'LH_INVALID_INPUT' })
  await assert.rejects(network.fetchGithubReleaseAsset(release, { method: 'HEAD', redirect: 'manual', signal }), { code: 'LH_INVALID_INPUT' })
})

test('host process port verifies a local executable, keeps caches private and stops its owned child', { timeout: 60000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-hub-process-'))
  const executable = path.join(root, process.platform === 'win32' ? 'node.exe' : 'node')
  const workspace = path.join(root, 'workspace')
  await fs.mkdir(workspace)
  // Installed trusted Node is a local synthetic fixture, never a download.
  await fs.copyFile(process.execPath, executable)
  await fs.chmod(executable, 0o700)
  const script = path.join(root, 'fixture.mjs')
  await fs.writeFile(script, "import path from 'node:path'\nconst safe=process.env.HF_HUB_OFFLINE==='1' && path.dirname(process.env.HF_HOME)===process.cwd()\nprocess.stdout.write(safe?'FIXTURE_READY\\n':'FIXTURE_FAILED\\n')\nsetInterval(()=>{},1000)\n")
  const controller = new AbortController()
  const ports = createHostPorts({ dataDir: root, verifyExecutable: async value => value.path === executable && value.size > 0 })
  let handle, exitShape, ready
  const readiness = new Promise(resolve => { ready = resolve })
  try {
    handle = await ports.process.spawn([executable, script], { cwd: workspace, env: { HF_HUB_OFFLINE: '1' }, signal: controller.signal,
      onStdout: bytes => { if (bytes.toString().includes('FIXTURE_READY')) ready() },
      onExit: result => { exitShape = result },
    })
    await Promise.race([readiness, new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('fixture readiness timeout')), 5000); timer.unref() })])
    assert.ok(Number.isInteger(handle.pid))
    controller.abort()
    await handle.stop(50)
    assert.throws(() => process.kill(handle.pid, 0))
    assert.ok(exitShape && Object.hasOwn(exitShape, 'code') && Object.hasOwn(exitShape, 'signal'))
  } finally { await handle?.stop(); await ports.process.close(); await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }) }
})

function tarFile(name, bytes, type = '0') {
  const header = Buffer.alloc(512)
  header.write(name, 0, 100)
  header.write('0000600\0', 100); header.write('0000000\0', 108); header.write('0000000\0', 116)
  header.write(bytes.length.toString(8).padStart(11, '0') + '\0', 124)
  header.fill(32, 148, 156); header.write(type, 156); header.write('ustar\0', 257)
  const sum = header.reduce((total, byte) => total + byte, 0)
  header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
  return Buffer.concat([header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512), Buffer.alloc(1024)])
}
function zipFile(name, bytes, mode = 0x81a4) {
  const names = Buffer.from(name), local = Buffer.alloc(30), central = Buffer.alloc(46), end = Buffer.alloc(22)
  local.writeUInt32LE(0x04034b50); local.writeUInt16LE(20, 4); local.writeUInt32LE(crc32(bytes), 14); local.writeUInt32LE(bytes.length, 18); local.writeUInt32LE(bytes.length, 22); local.writeUInt16LE(names.length, 26)
  central.writeUInt32LE(0x02014b50); central.writeUInt16LE(0x314, 4); central.writeUInt16LE(20, 6); central.writeUInt32LE(crc32(bytes), 16); central.writeUInt32LE(bytes.length, 20); central.writeUInt32LE(bytes.length, 24); central.writeUInt16LE(names.length, 28); central.writeUInt32LE((mode << 16) >>> 0, 38)
  end.writeUInt32LE(0x06054b50); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(46 + names.length, 12); end.writeUInt32LE(30 + names.length + bytes.length, 16)
  return Buffer.concat([local, names, bytes, central, names, end])
}

test('archive extracts bounded ZIP/TAR, permits espeak punctuation and rejects unsafe members or existing destinations', { timeout: 180000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-hub-archive-'))
  const archive = createArchive({ dataDir: root })
  try {
    const readableZip = process.platform !== 'linux'
    const good = [tarFile('bin/test.txt', Buffer.from('tiny'))]
    if (readableZip) good.push(zipFile('voices/!v/test.txt', Buffer.from('tiny')))
    for (const [index, bytes] of good.entries()) {
      const source = path.join(root, `good-${index}`), target = path.join(root, `target-${index}`)
      await fs.writeFile(source, bytes)
      const result = await archive.extract(source, target, { maxFiles: 4, maxBytes: 32, maxRatio: 1000 })
      assert.equal(result.files.length, 1)
      assert.equal(await fs.readFile(result.files[0].path, 'utf8'), 'tiny')
      await assert.rejects(archive.extract(source, target, { maxBytes: 32 }), { code: 'LH_INVALID_INPUT' })
    }
    const bad = [
      { bytes: tarFile('../escape', Buffer.from('bad')), code: 'LH_STORAGE_UNSAFE' },
      { bytes: tarFile('link', Buffer.alloc(0), '2'), code: 'LH_STORAGE_UNSAFE' },
      ...(readableZip ? [
        { bytes: zipFile('file:ads', Buffer.from('bad')), code: 'LH_STORAGE_UNSAFE' },
        { bytes: zipFile('link', Buffer.from('bad'), 0xa1ff), code: 'LH_STORAGE_UNSAFE' },
        { bytes: zipFile('large', Buffer.alloc(100)), code: 'LH_STORAGE_UNSAFE' },
      ] : []),
      { bytes: Buffer.from([0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c]), code: 'LH_UNSUPPORTED_7Z' },
    ]
    for (const [index, { bytes, code }] of bad.entries()) {
      const source = path.join(root, `bad-${index}`), target = path.join(root, `bad-target-${index}`)
      await fs.writeFile(source, bytes)
      await assert.rejects(archive.extract(source, target, { maxBytes: 32, maxRatio: 1000 }), { code })
      await assert.rejects(fs.stat(target), { code: 'ENOENT' })
    }
    const controller = new AbortController()
    controller.abort()
    const cancelled = path.join(root, 'cancelled')
    await assert.rejects(archive.extract(path.join(root, 'good-0'), cancelled, { signal: controller.signal }), { code: 'LH_CANCELLED' })
    await assert.rejects(fs.stat(cancelled), { code: 'ENOENT' })
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})

test('EAC port delegates configured adapter without exposing credentials or claiming real evidence', async () => {
  let speech, transcription
  const port = createEacAudioPort({
    describe: () => ({ speechModels: [{ id: 'tts-fixture', status: 'configured', voices: [{ id: 'voice-fixture', language: 'en-US' }] }], asrModels: [{ id: 'asr-fixture' }] }),
    speech: async (input, context) => { speech = input; assert.ok(context.signal); return { bytes: Buffer.from('fake') } },
    transcribe: async input => { transcription = input; return { text: 'fixture' } },
  })
  await port.synthesize({ text: 'test', voice: 'voice-fixture', format: 'wav' })
  await port.transcribe({ audio: Buffer.from('fake'), format: 'json' })
  assert.equal(speech.model, 'tts-fixture'); assert.equal(transcription.model, 'asr-fixture')
  assert.equal(port.capabilities().evidence.level, 'SOURCE')
  assert.equal(port.listVoices().voices[0].id, 'voice-fixture')
  const controller = new AbortController(); controller.abort()
  await assert.rejects(port.synthesize({ text: 'aborted', signal: controller.signal }), { name: 'AbortError' })
})

test('owned system archive reader extracts bz2 and Windows 7z through one quarantine pass', { timeout: 120000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-hub-system-archive-'))
  const windows = process.platform === 'win32'
  const binary = windows ? path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'tar.exe') : '/usr/bin/tar'
  const execute = promisify(execFile)
  const options = {
    timeout: 15000, windowsHide: true,
    env: { LANG: 'C', LC_ALL: 'C', PATH: windows ? '' : '/usr/bin:/bin' },
  }
  try {
    const input = path.join(root, 'input')
    await fs.mkdir(input)
    await fs.writeFile(path.join(input, 'tiny.txt'), 'system fixture')
    const archive = createArchive({ dataDir: root })
    for (const format of windows ? ['bz2', '7z'] : ['bz2']) {
      await t.test(format, async subtest => {
        const source = path.join(root, 'fixture.' + format)
        const flags = format === 'bz2' ? ['-cjf'] : ['--format=7zip', '-cf']
        try {
          await execute(binary, [...flags, source, '-C', input, 'tiny.txt'], options)
          await execute(binary, format === 'bz2' ? ['-j', '-tf', source] : ['-tf', source], options)
        } catch (error) {
          if (!missingArchiveCodec(error, format)) throw error
          return subtest.skip('system tar lacks ' + format + ' support')
        }
        // The real reader must succeed once the host has read the fixture.
        const result = await archive.extract(source, path.join(root, 'result-' + format), { maxFiles: 3, maxBytes: 1024, maxRatio: 1000 })
        assert.equal(await fs.readFile(result.files[0].path, 'utf8'), 'system fixture')
      })
    }
  } finally { await fs.rm(root, { recursive: true, force: true }) }
})

function missingArchiveCodec(error, format) {
  if (error.killed || error.signal || !Number.isInteger(error.code) || error.code === 0) return false
  const message = error.stderr ?? ''
  if (format === 'bz2') {
    return /\b(?:bzip2|bunzip2): Cannot exec: No such file or directory\b/i.test(message)
      || /\bbzip2 (?:de)?compression (?:is )?not supported\b/i.test(message)
  }
  return format === '7z' && /\b(?:no such format ['"]?7zip|7-?zip format (?:is )?not supported)\b/i.test(message)
}

test('the process launcher clears explicit and default PATH and closes each session once', { timeout: 60000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-hub-launch-env-'))
  const executable = path.join(root, process.platform === 'win32' ? 'node.exe' : 'node')
  const script = path.join(root, 'print-env.mjs')
  const previous = process.env.OFM_ARCHIVE_SENTINEL
  try {
    process.env.OFM_ARCHIVE_SENTINEL = 'parent-only'
    await fs.copyFile(process.execPath, executable)
    await fs.chmod(executable, 0o700)
    await fs.writeFile(script, 'process.stdout.write(JSON.stringify({ path: process.env.PATH, sentinel: process.env.OFM_ARCHIVE_SENTINEL }))\n')
    const launch = async environment => {
      const session = await fs.mkdtemp(path.join(root, 'session-'))
      let closed = 0
      const handle = await startByteProcess({
        entry: { launch: { maxProcesses: 4, maxMemoryBytes: 1024 ** 3 } },
        directory: session, home: session, executable, args: [script],
        environment, validate: async () => {}, lifetimeMs: 30_000,
        onClose: async () => { closed++; await fs.rm(session, { recursive: true }) },
      })
      let output = ''
      try {
        for await (const chunk of handle.output) output += chunk.toString()
        assert.equal((await handle.exit).code, 0)
      } finally { await handle.close() }
      await handle.close()
      assert.equal(closed, 1)
      await assert.rejects(fs.stat(session), { code: 'ENOENT' })
      return JSON.parse(output)
    }
    await t.test('an explicit PATH is cleared', async () => {
      assert.deepEqual(await launch({ PATH: '/caller/bin' }), { path: '' })
    })
    await t.test('the default environment omits the parent sentinel', async () => {
      assert.deepEqual(await launch({}), { path: '' })
    })
  } finally {
    if (previous === undefined) delete process.env.OFM_ARCHIVE_SENTINEL
    else process.env.OFM_ARCHIVE_SENTINEL = previous
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('the OS archive reader gets only the fixed POSIX search path and no parent sentinel', { timeout: 60000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-hub-reader-env-'))
  const previous = process.env.OFM_ARCHIVE_SENTINEL
  try {
    process.env.OFM_ARCHIVE_SENTINEL = 'parent-only'
    const source = path.join(root, 'sample.tar')
    await fs.writeFile(source, tarFile('tiny.txt', Buffer.from('hello')))
    // macOS bsdtar has built-in decompression, so a successful extraction
    // alone would not catch an empty PATH that breaks GNU tar on Linux.
    const seen = []
    const spawn = ChildProcess.prototype.spawn
    t.mock.method(ChildProcess.prototype, 'spawn', function (options) {
      if (options.cwd && path.dirname(options.cwd) === root && path.basename(options.cwd).startsWith('.archive-session-')) {
        seen.push(options.envPairs.filter(pair => /^(PATH|OFM_ARCHIVE_SENTINEL)=/i.test(pair)))
      }
      return spawn.call(this, options)
    })
    const read = await createSystemArchiveReader({ dataDir: root })
    assert.equal((await read(['-tf', source], { maxBytes: 1024, timeoutMs: 15000 })).trim(), 'tiny.txt')
    assert.deepEqual(seen, [[process.platform === 'win32' ? 'PATH=' : 'PATH=/usr/bin:/bin']])
    assert.deepEqual(await fs.readdir(root), ['sample.tar'])
  } finally {
    if (previous === undefined) delete process.env.OFM_ARCHIVE_SENTINEL
    else process.env.OFM_ARCHIVE_SENTINEL = previous
    await fs.rm(root, { recursive: true, force: true })
  }
})

test('archive probes skip only explicit missing codec diagnostics', () => {
  const missing = { code: 2, stderr: 'tar (child): bzip2: Cannot exec: No such file or directory' }
  assert.equal(missingArchiveCodec(missing, 'bz2'), true)
  assert.equal(missingArchiveCodec({ code: 1, stderr: "tar: No such format '7zip'" }, '7z'), true)
  assert.equal(missingArchiveCodec({ ...missing, killed: true }, 'bz2'), false)
  assert.equal(missingArchiveCodec({ ...missing, signal: 'SIGTERM' }, 'bz2'), false)
  assert.equal(missingArchiveCodec({ code: 'EACCES' }, 'bz2'), false)
  assert.equal(missingArchiveCodec({ code: 2, stderr: 'tar: Damaged tar archive' }, 'bz2'), false)
  assert.equal(missingArchiveCodec({ code: 1, stderr: 'tar: Unrecognized archive format' }, '7z'), false)
})

test('the resolved system reader may be a sibling link but never leaves the OS directory', () => {
  const host = process.platform === 'win32' ? 'C:\\Windows\\System32' : '/usr/bin'
  // macOS ships /usr/bin/tar -> bsdtar; resolving to a sibling is the same trust
  // boundary as the direct name, which is why the link is accepted at all.
  assert.equal(readerInsideDirectory(path.join(host, 'bsdtar'), host), true)
  assert.equal(readerInsideDirectory(path.join(host, 'tar'), host), true)
  assert.equal(readerInsideDirectory(path.join(host, 'tar.exe'), host), true)
  // Compare canonical POSIX names exactly. Windows path comparison folds case.
  assert.equal(readerInsideDirectory(path.join(host, 'bsdtar'), host.toUpperCase()), process.platform === 'win32')
  assert.equal(readerInsideDirectory(path.join(host, 'subdir', 'tar'), host), false)
  assert.equal(readerInsideDirectory(path.join(host + '-other', 'tar'), host), false)
  // A link whose target escaped the directory is a different program entirely.
  assert.equal(readerInsideDirectory(path.join(host, '..', 'evil', 'tar'), host), false)
  assert.equal(readerInsideDirectory('/tmp/evil', '/usr/bin'), false)
  assert.equal(readerInsideDirectory('/usr/bin', '/usr/bin'), false)
  assert.equal(readerInsideDirectory(host, `${host}/tar`), false)
  assert.equal(readerInsideDirectory(undefined, host), false)
  assert.equal(readerInsideDirectory(host, undefined), false)
})
