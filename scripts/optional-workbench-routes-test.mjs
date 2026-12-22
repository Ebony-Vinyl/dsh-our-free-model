/** New optional route/proxy boundaries over real loopback HTTP. Synthetic owner,
 * manager and already-ready connection only; no official process or download. */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { createApiRoutes } from '../index.js'
import { createOptionalWorkbench } from '../src/plugin-platform/dist/host.mjs'
import { createManagement } from '../packages/standalone/management.mjs'
import { createMagpieEngine } from '../src/magpie-engine.js'
import { WorkbenchError } from '../src/magpie/errors.mjs'
import { workbenchConnection } from '../src/magpie/launcher-connection.mjs'

const quiet = { warn() {}, info() {} }
const forwardKey = 'synthetic-optional-forward-key', managementKey = 'synthetic-optional-management-key'
const defer = () => { let resolve, reject; const promise = new Promise((yes, no) => { resolve = yes; reject = no }); return { promise, resolve, reject } }
function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-optional-routes-')), cleanups = []
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup()
    assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir()))
    assert.match(path.basename(root), /^ofm-optional-routes-/)
    fs.rmSync(root, { recursive: true, force: true })
  })
  return { root, cleanup: fn => cleanups.push(fn) }
}
async function listen(space, handler) {
  const server = http.createServer((req, res) => { Promise.resolve(handler(req, res)).catch(() => { if (!res.headersSent && !res.destroyed) res.writeHead(500).end() }) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  space.cleanup(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  return { server, origin: `http://127.0.0.1:${server.address().port}` }
}
function managerFixture(connection) {
  const calls = [], fixture = {
    calls, reads: 0, ready: false, connections: 0, blocked: null,
    blockDownload() { const value = { started: defer(), aborted: defer(), done: defer() }; value.done.promise.catch(() => {}); fixture.blocked = value; return value },
    snapshot() { fixture.reads++; return Promise.resolve({ status: { state: fixture.ready ? 'ready' : 'uninstalled', installed: 0, enabled: fixture.ready, ready: fixture.ready }, versions: [], readiness: { state: fixture.ready ? 'READY' : 'NOT_READY', reason: fixture.ready ? null : 'MAGPIE_NOT_INSTALLED' } }) },
    async dispatch(action, input = {}, { signal } = {}) {
      calls.push({ action, input: structuredClone(input) })
      if (!['check', 'download', 'retry', 'enable', 'disable', 'rollback', 'remove', 'cancel'].includes(action)) throw new WorkbenchError('MAGPIE_INVALID_INPUT')
      if (['check', 'download', 'retry'].includes(action) && input.action !== 'download') throw new WorkbenchError('MAGPIE_EXPLICIT_DOWNLOAD_REQUIRED')
      assert.ok(signal instanceof AbortSignal)
      if (action === 'download' && fixture.blocked) {
        const blocked = fixture.blocked
        const abort = () => { blocked.aborted.resolve(); blocked.done.reject(new WorkbenchError('MAGPIE_CANCELLED')) }
        signal.addEventListener('abort', abort, { once: true }); blocked.started.resolve()
        try { await blocked.done.promise } finally { signal.removeEventListener('abort', abort) }
      }
      if (action === 'cancel') fixture.blocked?.done.reject(new WorkbenchError('MAGPIE_CANCELLED'))
      const value = await fixture.snapshot()
      return { ...value, result: { cancelled: action === 'cancel' }, ...(action === 'check' ? { plan: { planId: 'a'.repeat(64), tag: 'v1.2.3', repository: 'https://github.com/yetone/magpie-releases' } } : {}) }
    },
    async withConnection(operation) { fixture.connections++; if (!fixture.ready) throw new WorkbenchError('MAGPIE_NOT_READY'); return operation(connection) },
  }
  return fixture
}
async function host(space, kind, manager, engine) {
  if (kind === 'dsh') {
    const route = createApiRoutes({ optionalWorkbench: manager, magpieEngine: engine })
    const instance = await listen(space, (req, res) => route(req, res, { principal: { kind: req.headers['x-fixture-principal'] === 'owner' ? 'owner' : 'guest' }, signal: new AbortController().signal }))
    return { ...instance, kind, prefix: '/api/our-free-model', ownerHeaders: { 'x-fixture-principal': 'owner' } }
  }
  const management = createManagement({ stores: { settings: { get: () => ({ forwardKey, managementKey }) } }, optionalWorkbench: manager, magpieEngine: engine, info: () => ({ dataDir: space.root, version: 'fixture' }) })
  space.cleanup(() => management.dispose())
  const instance = await listen(space, (req, res) => management.handleRequest(req, res))
  management.setPort(instance.server.address().port)
  const endpoint = { ...instance, kind, prefix: '/api/management', ownerHeaders: {} }
  const login = await request(endpoint, '/session', { body: { key: managementKey }, owner: false })
  assert.equal(login.status, 200)
  endpoint.ownerHeaders = { cookie: login.headers.get('set-cookie').split(';')[0] }
  return endpoint
}
function request(endpoint, suffix, { body, raw, method, owner = true, headers = {}, signal } = {}) {
  const text = raw ?? (body === undefined ? undefined : JSON.stringify(body))
  return fetch(endpoint.origin + endpoint.prefix + suffix, {
    method: method ?? (text === undefined ? 'GET' : 'POST'),
    headers: { ...(owner ? endpoint.ownerHeaders : {}), ...(text === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
    ...(text === undefined ? {} : { body: text }), signal: signal ?? AbortSignal.timeout(8000), redirect: 'manual',
  })
}
const within = async promise => {
  let timer
  try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('fixture event timed out')), 4000) })]) }
  finally { clearTimeout(timer) }
}

test('DSH optional JSON parse errors never echo submitted JSON fragments', async t => {
  const space = workspace(t), manager = managerFixture(), endpoint = await host(space, 'dsh', manager)
  const marker = 's3cret'
  const response = await request(endpoint, '/engine/optional/check', { raw: `${marker} not-json` })
  assert.equal(response.status, 400)
  assert.ok(!(await response.text()).includes(marker), 'optional route must use a fixed public parse error')
  assert.deepEqual(manager.calls, [])
})

test('standalone optional expected failures retain fixed public workbench codes', async t => {
  const space = workspace(t), manager = createOptionalWorkbench({ dataDir: space.root }), endpoint = await host(space, 'standalone', manager)
  t.after(() => manager.close())
  const response = await request(endpoint, '/engine/optional/check', { body: {} })
  assert.equal(response.status, 400)
  assert.equal((await response.json()).error, 'MAGPIE_EXPLICIT_DOWNLOAD_REQUIRED')
})

test('new optional HTTP reads and actions require owner admission and never auto-start', async t => {
  const space = workspace(t)
  for (const kind of ['dsh', 'standalone']) {
    const manager = managerFixture(), endpoint = await host(space, kind, manager)
    assert.equal((await request(endpoint, '/engine/optional', { owner: false })).status, kind === 'dsh' ? 403 : 401)
    if (kind === 'standalone') {
      assert.equal((await request(endpoint, '/engine/optional', { owner: false, headers: { authorization: `Bearer ${forwardKey}` } })).status, 403)
      const login = await request(endpoint, '/session', { owner: false, body: { key: forwardKey } })
      const cookie = login.headers.get('set-cookie').split(';')[0]
      assert.equal((await request(endpoint, '/engine/optional', { owner: false, headers: { cookie } })).status, 403)
      assert.equal((await request(endpoint, '/engine/optional', { headers: { origin: 'http://foreign.example' } })).status, 403)
    }
    const read = await request(endpoint, '/engine/optional')
    assert.equal(read.status, 200); assert.equal((await read.json()).status.ready, false)
    assert.equal(manager.connections, 0); assert.deepEqual(manager.calls, [])
    const checked = await request(endpoint, '/engine/optional/check', { body: { action: 'download' } })
    assert.equal(checked.status, 200); assert.equal((await checked.json()).plan.tag, 'v1.2.3')
    assert.deepEqual(manager.calls, [{ action: 'check', input: { action: 'download' } }])
    assert.equal((await request(endpoint, '/engine/optional/check')).status, 404)
  }
})

test('optional HTTP disconnect aborts dispatch and explicit cancel remains independently callable', async t => {
  const space = workspace(t)
  for (const kind of ['dsh', 'standalone']) {
    const manager = managerFixture(), endpoint = await host(space, kind, manager)
    let blocked = manager.blockDownload()
    const raw = http.request(endpoint.origin + endpoint.prefix + '/engine/optional/download', { method: 'POST', headers: { ...endpoint.ownerHeaders, 'content-type': 'application/json' } })
    raw.on('error', () => {}); raw.end(JSON.stringify({ action: 'download', planId: 'a'.repeat(64) }))
    await within(blocked.started.promise); raw.destroy(); await within(blocked.aborted.promise)
    blocked = manager.blockDownload()
    const pending = request(endpoint, '/engine/optional/download', { body: { action: 'download', planId: 'a'.repeat(64) } })
    await within(blocked.started.promise)
    assert.equal((await request(endpoint, '/engine/optional')).status, 200)
    const cancelled = await request(endpoint, '/engine/optional/cancel', { body: {} })
    assert.equal(cancelled.status, 200); assert.equal((await cancelled.json()).result.cancelled, true)
    const stopped = await pending; assert.notEqual(stopped.status, 200); await stopped.text()
  }
})

test('already-ready optional HTML proxy keeps its private cookie and legacy engine inert', async t => {
  const space = workspace(t), upstreamRequests = [], streamClosed = defer()
  const secret = 'b'.repeat(64)
  const upstream = await listen(space, async (req, res) => {
    upstreamRequests.push({ url: req.url, headers: req.headers })
    if (req.headers.cookie !== `magpie_web_${upstream.server.address().port}=${secret}`) { res.writeHead(401).end(); return }
    const pathname = new URL(req.url, upstream.origin).pathname
    if (pathname === '/') { res.writeHead(200, { 'content-type': 'text/html', 'set-cookie': `private=${secret}`, 'www-authenticate': 'fixture-private' }); res.end('<!doctype html><html><head><script src="/boot.js"></script></head><body>Fixture workbench</body></html>'); return }
    if (pathname === '/redirect') { res.writeHead(302, { location: upstream.origin + '/?k=' + secret, 'set-cookie': `private=${secret}` }); res.end(); return }
    if (pathname === '/stream') { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.write('data: fixture\n\n'); res.once('close', streamClosed.resolve); return }
    if (pathname === '/api/caller-keys') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"keys":[{"id":"our-free-model-engine"},{"id":"fixture-visible"}]}'); return }
    req.resume(); res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}')
  })
  const connection = { origin: upstream.origin, headersFor: () => ({ cookie: `magpie_web_${upstream.server.address().port}=${secret}`, accept: 'application/json' }) }
  for (const kind of ['dsh', 'standalone']) {
    const engine = createMagpieEngine({ dataDir: space.root, logger: quiet, binary: path.join(space.root, 'never-execute-missing-engine') })
    space.cleanup(() => engine.close())
    const manager = managerFixture(connection), endpoint = await host(space, kind, manager, engine)
    const before = upstreamRequests.length
    assert.notEqual((await request(endpoint, '/engine/ui/')).status, 200)
    assert.equal(upstreamRequests.length, before)
    manager.ready = true
    const response = await request(endpoint, '/engine/ui/?k=browser-input', { headers: { authorization: `Bearer ${forwardKey}`, 'x-api-key': 'browser-input' } })
    assert.equal(response.status, 200)
    const html = await response.text()
    assert.ok(html.includes(`<base href="${endpoint.prefix}/engine/ui/">`))
    assert.ok(!html.includes(secret)); assert.equal(response.headers.get('set-cookie'), null); assert.equal(response.headers.get('www-authenticate'), null)
    const seen = upstreamRequests.at(-1)
    assert.equal(seen.url, '/'); assert.equal(seen.headers.cookie, `magpie_web_${upstream.server.address().port}=${secret}`)
    assert.equal(seen.headers.authorization, undefined); assert.equal(seen.headers['x-api-key'], undefined)
    assert.equal(seen.headers.origin, upstream.origin)
    const redirect = await request(endpoint, '/engine/ui/redirect')
    assert.equal(redirect.status, 302); assert.equal(redirect.headers.get('location'), endpoint.prefix + '/engine/ui/'); assert.equal(redirect.headers.get('set-cookie'), null)
    const keys = await request(endpoint, '/engine/ui/api/caller-keys')
    assert.deepEqual((await keys.json()).keys, [{ id: 'fixture-visible' }])
    const allowed = upstreamRequests.length
    assert.equal((await request(endpoint, '/engine/ui/api/update', { body: {} })).status, 409)
    assert.equal((await request(endpoint, '/engine/ui/api/provider/save', { body: { id: 'workbuddy', name: 'workbuddy' } })).status, 403)
    assert.equal((await request(endpoint, '/engine/ui/api/caller-keys/remove-key', { body: { key: 'our-free-model-engine' } })).status, 409)
    assert.equal(upstreamRequests.length, allowed)
    assert.equal(engine.status().state, 'stopped')
    assert.equal(fs.existsSync(path.join(space.root, 'magpie')), false)
  }
  const engine = createMagpieEngine({ dataDir: space.root, logger: quiet, binary: path.join(space.root, 'never-execute-missing-engine') })
  space.cleanup(() => engine.close())
  const manager = managerFixture(connection); manager.ready = true
  const endpoint = await host(space, 'dsh', manager, engine)
  const client = http.get(endpoint.origin + endpoint.prefix + '/engine/ui/stream', { headers: endpoint.ownerHeaders })
  client.on('error', () => {})
  const incoming = await within(new Promise(resolve => client.once('response', response => response.once('data', () => resolve(response)))))
  incoming.destroy(); client.destroy(); await within(streamClosed.promise)
})

test('official privacy settings save through the real optional connection on both hosts', async t => {
  const space = workspace(t), received = [], secret = 'e'.repeat(64)
  const fixed = { noAutoUpdate: true, noAutoDownload: true, noAccountDiscovery: true, autoRestart: false, lan: false, port: 41001 }
  let settings = { ...fixed, redact: false, redactPersonal: false }
  const upstream = await listen(space, async (req, res) => {
    assert.equal(req.headers.cookie, `magpie_web_${upstream.server.address().port}=${secret}`)
    if (req.method === 'POST') {
      const chunks = []
      for await (const chunk of req) chunks.push(chunk)
      const body = Buffer.concat(chunks).toString('utf8')
      received.push({ body, length: req.headers['content-length'] })
      settings = { ...settings, ...JSON.parse(body) }
    }
    res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(settings))
  })
  const fail = code => { throw Object.assign(new Error(code), { code }) }
  const connection = workbenchConnection({ webPort: upstream.server.address().port, gatewayPort: fixed.port, token: secret, pid: 1 }, () => true, fail)
  for (const kind of ['dsh', 'standalone']) {
    const engine = createMagpieEngine({ dataDir: space.root, logger: quiet, binary: path.join(space.root, 'never-execute-missing-engine') })
    space.cleanup(() => engine.close())
    const manager = managerFixture(connection); manager.ready = true
    const endpoint = await host(space, kind, manager, engine)
    // Official prefsKeep sends these update switches with every privacy change;
    // the discovery, gateway and LAN values belong to separate upstream routes.
    const body = { noAutoUpdate: true, noAutoDownload: true, autoRestart: false, redact: true, redactPersonal: true, redactWords: ['隐私测试'], redactImagesOff: false, redactImagesStrict: true }
    const response = await request(endpoint, '/engine/ui/api/settings', { body })
    assert.equal(response.status, 200, kind + ': official settings POST must reach the engine')
    const saved = await response.json()
    assert.equal(saved.redact, true); assert.equal(saved.redactPersonal, true)
    assert.deepEqual(saved.redactWords, body.redactWords)
    assert.deepEqual(JSON.parse(received.at(-1).body), body)
    assert.equal(Number(received.at(-1).length), Buffer.byteLength(received.at(-1).body))
    const read = await (await request(endpoint, '/engine/ui/api/settings')).json()
    for (const [key, value] of Object.entries(fixed)) assert.equal(read[key], value)
    const accepted = received.length
    for (const change of [{ noAutoUpdate: false }, { noAutoDownload: false }, { autoRestart: true }, { noAccountDiscovery: false }, { port: 41002 }, { lan: true }, { NoAutoUpdate: false }, { PORT: 41002 }, { Lan: true }]) {
      const refused = await request(endpoint, '/engine/ui/api/settings', { body: { ...body, ...change } })
      assert.equal(refused.status, 409)
      assert.match(await refused.text(), /MAGPIE_LAUNCHER_REQUEST_DENIED/)
    }
    for (const raw of ['null', '[]', '"private-invalid-body"', '{"redact":', JSON.stringify({ redact: true }), JSON.stringify({ noAutoUpdate: true, noAutoDownload: true, nested: 'x'.repeat(65536) })]) {
      const refused = await request(endpoint, '/engine/ui/api/settings', { raw })
      assert.ok([409, 413].includes(refused.status))
      assert.ok(!(await refused.text()).includes('private-invalid-body'))
    }
    assert.equal(received.length, accepted, kind + ': refused settings never reach the engine')
    assert.equal(engine.status().state, 'stopped')
  }
})

for (const kind of ['dsh', 'standalone']) test(`optional sandbox ${kind} capability assets work with opaque origin while ordinary APIs remain owner-only`, async t => {
  const space = workspace(t), token = 'c'.repeat(32), secret = 'd'.repeat(64)
  let requests = 0
  const upstream = await listen(space, (req, res) => {
    requests++
    assert.equal(req.headers.cookie, `magpie_web_${upstream.server.address().port}=${secret}`)
    if (req.url !== `/_magpie/plugin/${token}/app.js`) { res.writeHead(404).end('unknown capability'); return }
    res.writeHead(200, { 'content-type': 'text/javascript', 'content-security-policy': `sandbox allow-scripts; script-src ${new URL(upstream.origin).host}/_magpie/plugin/` })
    res.end('/* inert sandbox asset */')
  })
  const connection = { origin: upstream.origin, headersFor: () => ({ cookie: `magpie_web_${upstream.server.address().port}=${secret}` }) }
    const engine = createMagpieEngine({ dataDir: space.root, logger: quiet, binary: path.join(space.root, 'never-execute-missing-engine') })
    space.cleanup(() => engine.close())
    const manager = managerFixture(connection); manager.ready = true
    const endpoint = await host(space, kind, manager, engine)
    const headers = { origin: 'null', 'sec-fetch-site': 'cross-site', 'sec-fetch-dest': 'script' }
    const response = await request(endpoint, `/engine/ui/_magpie/plugin/${token}/app.js`, { owner: false, headers })
    assert.equal(response.status, 200, kind + ': a valid opaque-origin sandbox asset must reach the ready optional connection')
    assert.equal(await response.text(), '/* inert sandbox asset */')
    assert.ok(response.headers.get('content-security-policy').includes(new URL(endpoint.origin).host + endpoint.prefix + '/engine/ui/_magpie/plugin/'))
    assert.equal((await request(endpoint, `/engine/ui/_magpie/plugin/${'e'.repeat(32)}/app.js`, { owner: false, headers })).status, 404)
    const before = requests
    assert.notEqual((await request(endpoint, '/engine/ui/api/settings', { owner: false, headers })).status, 200)
    assert.equal(requests, before, 'opaque-origin requests cannot use ordinary owner APIs')
    manager.ready = false
    assert.notEqual((await request(endpoint, `/engine/ui/_magpie/plugin/${token}/app.js`, { owner: false, headers })).status, 200)
    assert.equal(requests, before, 'an inactive optional manager cannot use a stale capability')
    assert.equal(engine.status().state, 'stopped')
})
