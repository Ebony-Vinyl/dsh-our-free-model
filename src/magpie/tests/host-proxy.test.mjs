import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { inspect } from 'node:util'
import { createWorkbenchProxy } from '../host-proxy.mjs'

const elapsed = ms => new Promise(resolve => setTimeout(resolve, ms))
const code = expected => error => { assert.equal(error.code, expected); assert.equal(error.message, expected); return true }
let server, origin, requests, mode, secret, requestStarted

test.before(async () => {
  requests = []; mode = 'normal'
  server = http.createServer(async (req, res) => {
    requests.push({ method: req.method, url: req.url, cookie: req.headers.cookie, authorization: req.headers.authorization, host: req.headers.host, accept: req.headers.accept, encoding: req.headers['accept-encoding'] })
    if (mode === 'slow') { await elapsed(300); res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ version: 'v1.2.3', noAutoUpdate: true, noAutoDownload: true, noAccountDiscovery: true })); return }
    if (mode === 'slow-stream') { res.writeHead(200, { 'content-type': 'application/json' }); res.write('{"version":'); const started = requestStarted; requestStarted = undefined; started?.(); await elapsed(300); if (!res.destroyed) res.end('"v1.2.3","noAutoUpdate":true,"noAutoDownload":true,"noAccountDiscovery":true}'); return }
    if (mode === 'redirect') { res.writeHead(302, { location: '/api/settings' }); res.end(); return }
    if (mode === 'set-cookie') { res.writeHead(200, { 'set-cookie': ['private=leak'], 'content-type': 'application/json' }); res.end('{}'); return }
    if (mode === 'oversize') { res.writeHead(200, { 'content-length': '99999999', 'content-type': 'application/json' }); res.end('{}'); return }
    if (mode === 'streamed-oversize') { res.writeHead(200, { 'content-type': 'application/json' }); res.write(' '.repeat(768)); res.end(' '.repeat(768)); return }
    if (mode === 'wrong-content-type') { res.writeHead(200, { 'content-type': 'text/html' }); res.end('{}'); return }
    if (mode === 'malformed') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{bad'); return }
    if (mode === 'policy-drift' && req.url === '/api/settings') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ version: 'v1.2.3', noAutoUpdate: true, noAutoDownload: true, noAccountDiscovery: true, lan: true })); return }
    if (mode === 'discovery-enabled' && req.url === '/api/settings') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ version: 'v1.2.3', noAutoUpdate: true, noAutoDownload: true, noAccountDiscovery: false })); return }
    if (mode === 'discovery-omitted' && req.url === '/api/settings') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ version: 'v1.2.3', noAutoUpdate: true, noAutoDownload: true })); return }
    if (req.url === '/api/settings') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ version: 'v1.2.3', dir: 'C:\\private', gateway: 'http://127.0.0.1:3425', noAutoUpdate: true, noAutoDownload: true, noAccountDiscovery: true, token: secret })); return }
    if (req.url === '/api/catalog/models') { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify([{ id: 'one', name: 'One', context: 100, output: 20, images: true, account: 'private', token: secret, sourcePath: 'C:\\private\\catalog' }, { id: 'two', name: 'Two', context: 200, output: 30, images: false }])); return }
    if (req.url?.startsWith('/api/usage?period=')) { res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify({ calls: 4, errors: 1, retried: 2, canceled: 3, input: 10, output: 20, cache_read: 5, cache_write: 6, reasoning: 3, cost: 0.25, unpriced: 0, token: secret, accounts: [{ name: 'private' }] })); return }
    if (req.url === '/native') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"native":true}'); return }
    res.writeHead(404); res.end('{}')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); origin = `http://127.0.0.1:${server.address().port}`; secret = `magpie_web_${server.address().port}=${'a'.repeat(64)}`
})
test.after(async () => { await new Promise(resolve => server.close(resolve)) })
function connection(cookie = secret) { return { origin, headersFor({ method, path }) { assert.equal(method, 'GET'); assert.match(path, /^\/api\/(settings|catalog\/models|usage\?period=(today|week|month|all))$/); return { cookie, authorization: 'must-not-forward', toJSON: () => ({ authenticated: true }) } } } }

test('maps fixed upstream reads and strips private fields while preserving caller-native HTTP', async () => {
  mode = 'normal'; requests.length = 0
  const proxy = createWorkbenchProxy({ connection: connection() }), summary = await proxy.dispatch({ method: 'workbench.summary' }), models = await proxy.dispatch({ method: 'workbench.models.list', params: { pageSize: 1 } }), usage = await proxy.dispatch({ method: 'workbench.usage.read', params: { period: 'today' } })
  assert.deepEqual(summary, { version: 'v1.2.3', safeguards: { noAutoUpdate: true, noAutoDownload: true, autoRestart: false, noAccountDiscovery: true, lan: false } }); assert.equal(models.models.length, 1); assert.equal(models.models[0].name, 'One'); assert.equal(models.nextOffset, 1); assert.equal(usage.totals.calls, 4); assert.equal(usage.totals.cost, 0.25); assert.deepEqual(usage.totals, { calls: 4, errors: 1, retried: 2, canceled: 3, input: 10, output: 20, cacheRead: 5, cacheWrite: 6, reasoning: 3, cost: 0.25, unpriced: 0 })
  const native = await fetch(origin + '/native'); assert.deepEqual(await native.json(), { native: true }); assert.equal(requests[0].cookie, secret); assert.equal(requests[0].authorization, undefined); assert.equal(JSON.stringify(proxy).includes(secret), false); assert.equal(inspect(proxy).includes(secret), false); assert.equal(JSON.stringify(summary).includes(secret), false); assert.equal(JSON.stringify(models).includes(secret), false); assert.equal(JSON.stringify(usage).includes(secret), false); assert.ok(requests.filter(row => row.url !== '/native').every(row => row.accept === 'application/json' && row.encoding === 'identity'))
  await proxy.close()
})

test('rejects arbitrary methods, write/lifecycle routes, caller params and malformed connection', async () => {
  const proxy = createWorkbenchProxy({ connection: connection() })
  await assert.rejects(proxy.dispatch({ method: 'workbench.update' }), code('MAGPIE_PROXY_METHOD_DENIED'))
  for (const input of [{ method: 'workbench.summary', params: { path: '/api/update' } }, { method: 'workbench.models.list', params: { url: 'http://evil' } }, { method: 'workbench.usage.read', params: { period: 'year' } }]) await assert.rejects(proxy.dispatch(input), code('MAGPIE_PROXY_INVALID_PARAMS'))
  const before = requests.length, invalidCookie = createWorkbenchProxy({ connection: connection(`${secret}\r\nAuthorization: injected`) }); await assert.rejects(invalidCookie.dispatch({ method: 'workbench.summary' }), code('MAGPIE_PROXY_NOT_READY')); assert.equal(requests.length, before)
  await proxy.close(); await assert.rejects(proxy.dispatch({ method: 'workbench.summary' }), code('MAGPIE_PROXY_CLOSED')); assert.deepEqual(createWorkbenchProxy().status().state, 'disabled'); assert.throws(() => createWorkbenchProxy({ connection: { origin: 'https://evil.invalid', headersFor() {} } }), code('MAGPIE_PROXY_CONNECTION_INVALID'))
})

test('refuses redirects, private response headers, malformed and oversized bodies', async () => {
  for (const current of ['redirect', 'set-cookie', 'malformed', 'oversize', 'streamed-oversize', 'wrong-content-type']) { mode = current; const proxy = createWorkbenchProxy({ connection: connection(), maxResponseBytes: 1024 }); const expected = current === 'oversize' || current === 'streamed-oversize' ? 'MAGPIE_PROXY_RESPONSE_TOO_LARGE' : current === 'set-cookie' ? 'MAGPIE_PROXY_PRIVATE_HEADER' : current === 'redirect' ? 'MAGPIE_PROXY_UPSTREAM_STATUS' : 'MAGPIE_PROXY_RESPONSE_INVALID'; await assert.rejects(proxy.dispatch({ method: 'workbench.summary' }), code(expected)); await proxy.close() }
  mode = 'policy-drift'; const proxy = createWorkbenchProxy({ connection: connection() }); await assert.rejects(proxy.dispatch({ method: 'workbench.summary' }), code('MAGPIE_PROXY_POLICY_DRIFT')); await proxy.close()
})

test('reports subscription account discovery accurately when the user enables it', async () => {
  for (const current of ['discovery-enabled', 'discovery-omitted']) {
    mode = current
    const proxy = createWorkbenchProxy({ connection: connection() })
    const summary = await proxy.dispatch({ method: 'workbench.summary' })
    assert.deepEqual(summary, { version: 'v1.2.3', safeguards: { noAutoUpdate: true, noAutoDownload: true, autoRestart: false, noAccountDiscovery: false, lan: false } })
    await proxy.close()
  }
  mode = 'normal'
})

test('bounded timeout, cancellation and close abort pending work without changing independent fetch', async () => {
  mode = 'slow'; const proxy = createWorkbenchProxy({ connection: connection(), timeoutMs: 50 }); await assert.rejects(proxy.dispatch({ method: 'workbench.summary' }), code('MAGPIE_PROXY_TIMEOUT')); const controller = new AbortController(); const pending = proxy.dispatch({ method: 'workbench.summary' }, { signal: controller.signal }); controller.abort(); await assert.rejects(pending, code('MAGPIE_PROXY_CANCELLED')); const pendingClose = proxy.dispatch({ method: 'workbench.summary' }); await proxy.close(); await assert.rejects(pendingClose, code('MAGPIE_PROXY_CLOSED')); mode = 'normal'; const native = await fetch(origin + '/native'); assert.equal(native.status, 200)
})

test('enforces pending-call limit before starting another authenticated request', async () => {
  mode = 'slow'; const proxy = createWorkbenchProxy({ connection: connection(), timeoutMs: 1000, maxPending: 1 }), first = proxy.dispatch({ method: 'workbench.summary' })
  await assert.rejects(proxy.dispatch({ method: 'workbench.summary' }), code('MAGPIE_PROXY_BUSY'))
  await proxy.close(); await assert.rejects(first, code('MAGPIE_PROXY_CLOSED')); mode = 'normal'
})

test('caller cancellation aborts a response body that is already streaming', async () => {
  mode = 'slow-stream'; let markStarted; const started = new Promise(resolve => { markStarted = resolve }); requestStarted = markStarted
  const controller = new AbortController(), proxy = createWorkbenchProxy({ connection: connection(), timeoutMs: 1000 }), pending = proxy.dispatch({ method: 'workbench.summary' }, { signal: controller.signal })
  await started; controller.abort(); await assert.rejects(pending, code('MAGPIE_PROXY_CANCELLED')); await proxy.close()
  mode = 'normal'; const native = await fetch(origin + '/native'); assert.equal(native.status, 200)
})
