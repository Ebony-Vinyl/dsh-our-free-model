import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { createHash } from 'node:crypto'
import { PassThrough } from 'node:stream'
import { createMcpHost } from '../index.mjs'
import { runtimeTools, accountRef, scope } from './fixtures/runtime.mjs'
import { openOperations } from '../../operations/index.mjs'
import { createTransport } from '../../transport/index.mjs'

const cleanupHooks = new WeakMap()
function cleanup(t, fn) {
  let hooks = cleanupHooks.get(t)
  if (!hooks) {
    hooks = []; cleanupHooks.set(t, hooks)
    t.after(async () => {
      const failures = []
      for (const close of hooks.reverse()) { try { await close() } catch (error) { failures.push(error) } }
      if (failures.length) throw new AggregateError(failures, 'Fixture cleanup failed')
    })
  }
  hooks.push(fn)
}
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const rpc = (id, method, params = {}) => ({ jsonrpc: '2.0', id, method, params })
const notification = (method, params = {}) => ({ jsonrpc: '2.0', method, params })
const initialize = (id = 1, version = '2025-03-26') => rpc(id, 'initialize', { protocolVersion: version, capabilities: {}, clientInfo: { name: 'Actual F26 fixture client', version: '1.0.0' } })
async function directory(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-f26-mcp-'))
  cleanup(t, async () => { assert.equal(path.dirname(path.resolve(root)), path.resolve(os.tmpdir())); assert.ok(path.basename(root).startsWith('ofm-f26-mcp-')); await fs.rm(root, { recursive: true, force: true }) }); return root
}
async function server(t, handler) {
  const instance = http.createServer(handler), sockets = new Set()
  instance.on('connection', socket => { sockets.add(socket); socket.on('error', () => {}); socket.once('close', () => sockets.delete(socket)) })
  await new Promise(resolve => instance.listen(0, '127.0.0.1', resolve))
  cleanup(t, async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => instance.close(resolve)) })
  return { instance, origin: `http://127.0.0.1:${instance.address().port}` }
}
async function harness(t, config = {}) {
  const root = await directory(t), h = await runtimeTools(root); cleanup(t, () => h.runtime.shutdown())
  const mcp = createMcpHost({ tools: h.tools, timeoutMs: 1500, pageSize: 2, maxBodyBytes: 2048, allowedOrigins: ['https://fixture-client.test'], authenticate: req => {
    if (req.headers.authorization === 'Bearer synthetic-a') return { principal: 'client-a', scope }
    if (req.headers.authorization === 'Bearer synthetic-b') return { principal: 'client-b', scope: { ...scope, accountRef: { ...accountRef, accountId: 'account-b' } } }
    return null
  }, ...config }); cleanup(t, () => mcp.close())
  const target = await server(t, (req, res) => { void mcp.handle(req, res) })
  return { ...h, mcp, ...target, root }
}
async function httpClient(origin, token = 'synthetic-a', version = '2025-03-26') {
  const client = { session: null, version, token }
  client.send = async (message, extra = {}) => {
    const response = await fetch(origin, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: `Bearer ${client.token}`, ...(client.session ? { 'mcp-session-id': client.session, 'mcp-protocol-version': client.version } : {}), ...extra.headers }, body: typeof message === 'string' ? message : JSON.stringify(message), signal: AbortSignal.timeout(5000) })
    const text = await response.text(); let body; try { body = JSON.parse(text) } catch { body = text }
    return { status: response.status, body, headers: response.headers }
  }
  client.init = async (requestedVersion = version) => { const response = await client.send(initialize(1, requestedVersion)); assert.equal(response.status, 200); assert.equal(response.body.error, undefined); client.session = response.headers.get('mcp-session-id'); client.version = response.body.result.protocolVersion; assert.ok(client.session); assert.equal((await client.send(notification('notifications/initialized'))).status, 202); return response.body.result }
  return client
}
function textResult(response) { assert.equal(response.body.result.isError, false, JSON.stringify(response.body)); return JSON.parse(response.body.result.content[0].text) }
async function stdioClient(t, mode = '') {
  const root = await directory(t), child = spawn(process.execPath, [fileURLToPath(new URL('./fixtures/stdio-server.mjs', import.meta.url)), root, mode], { stdio: ['pipe', 'pipe', 'pipe', 'ipc'], windowsHide: true })
  const messages = [], waiters = new Map(); let held = '', stderr = '', exited = false
  const closed = new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (code, signal) => { exited = true; resolve({ code, signal }) }) })
  const ready = new Promise(resolve => { child.on('message', message => { if (message?.type === 'ready') resolve() }) })
  child.stdout.setEncoding('utf8'); child.stdout.on('data', chunk => {
    held += chunk
    for (;;) { const end = held.indexOf('\n'); if (end === -1) break; const line = held.slice(0, end); held = held.slice(end + 1); const message = JSON.parse(line); messages.push(message); if (waiters.has(message.id)) { const waiter = waiters.get(message.id); waiters.delete(message.id); clearTimeout(waiter.timer); waiter.resolve(message) } }
  })
  child.stderr.on('data', chunk => { stderr += chunk })
  cleanup(t, async () => {
    child.stdin.end()
    if (!exited) await Promise.race([closed, delay(2000)])
    if (!exited) { child.kill(); await closed }
    const unexpected = stderr.replace(/\(node:\d+\) ExperimentalWarning: VM Modules is an experimental feature and might change at any time\r?\n/g, '').replace(/\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\r?\n/g, '')
    assert.equal(unexpected, '')
  })
  // The existing test deadline bounds startup. RPC deadlines begin only once
  // the real Windows ACL checks, local resource import and server setup finish.
  const startup = AbortSignal.any([t.signal, AbortSignal.timeout(10_000)])
  let abort
  const aborted = new Promise((_, reject) => { abort = () => reject(new Error('stdio fixture startup deadline: ' + stderr)); startup.addEventListener('abort', abort, { once: true }); if (startup.aborted) abort() })
  try { await Promise.race([ready, closed.then(result => { throw new Error(`stdio fixture exited before readiness: ${JSON.stringify(result)} ${stderr}`) }), aborted]) }
  finally { startup.removeEventListener('abort', abort) }
  const send = message => { child.stdin.write(typeof message === 'string' ? message + '\n' : JSON.stringify(message) + '\n') }
  const call = message => new Promise((resolve, reject) => { const timer = setTimeout(() => { waiters.delete(message.id); reject(new Error('stdio fixture timeout: ' + stderr)) }, 5000); waiters.set(message.id, { resolve, timer }); send(message) })
  return { child, messages, send, call }
}

test('actual MCP HTTP client negotiates and completes multiple F05 worker tool calls', { timeout: 10000 }, async t => {
  const h = await harness(t), client = await httpClient(h.origin)
  assert.equal(h.runtime.stats().workersCreated, 0)
  const negotiation = await client.init(); assert.equal(negotiation.protocolVersion, '2025-03-26'); assert.equal(negotiation.capabilities.tools.listChanged, true)
  const listed = await client.send(rpc(2, 'tools/list')); assert.equal(listed.body.result.tools.length, 2); assert.equal(h.runtime.stats().workersCreated, 0)
  const first = textResult(await client.send(rpc(3, 'tools/call', { name: 'fixture-mcp/sum', arguments: { a: 2, b: 5 } })))
  const second = textResult(await client.send(rpc(4, 'tools/call', { name: 'fixture-mcp/sum', arguments: { a: first, b: 1 } })))
  assert.equal(second, 8); assert.equal(h.runtime.stats().workersCreated, 1)
  const observed = textResult(await client.send(rpc(5, 'tools/call', { name: 'fixture-mcp/inspect', arguments: {} })))
  assert.deepEqual(observed.accountRef, accountRef); assert.equal(observed.context.sessionId, client.session)
})

test('MCP refuses uninitialized calls, validates initialize handshake and explicitly negotiates supported versions', async t => {
  const h = await harness(t), client = await httpClient(h.origin)
  assert.equal((await client.send(rpc(1, 'tools/list'))).status, 400)
  const initializing = await client.send(initialize(1, '2099-01-01')); client.session = initializing.headers.get('mcp-session-id')
  assert.equal(initializing.body.result.protocolVersion, '2025-03-26')
  assert.equal((await client.send(rpc(2, 'tools/call', { name: 'fixture-mcp/sum', arguments: { a: 1, b: 2 } }))).body.error.data.code, 'INITIALIZATION_REQUIRED')
  assert.equal(h.runtime.stats().workersCreated, 0)
  await client.send(notification('notifications/initialized'))
  assert.equal((await client.send(initialize(3))).body.error.data.code, 'ALREADY_INITIALIZED')
  const legacy = await httpClient(h.origin, 'synthetic-a', '2024-11-05'); assert.equal((await legacy.init()).protocolVersion, '2024-11-05')
})

test('MCP HTTP checks actual Origin, authentication, scope/account session isolation and protocol headers', async t => {
  const h = await harness(t), client = await httpClient(h.origin)
  assert.equal((await client.send(initialize(), { headers: { origin: 'https://evil.test' } })).status, 403)
  assert.equal((await client.send(initialize(), { headers: { authorization: 'invalid' } })).status, 401)
  await client.init()
  assert.equal((await client.send(rpc(2, 'tools/list'), { headers: { 'mcp-protocol-version': 'invalid' } })).status, 400)
  const other = await httpClient(h.origin, 'synthetic-b'); other.session = client.session
  assert.equal((await other.send(rpc(2, 'tools/list'))).status, 404)
  const valid = await client.send(rpc(3, 'tools/call', { name: 'fixture-mcp/inspect', arguments: {} }), { headers: { origin: 'https://fixture-client.test' } })
  assert.deepEqual(textResult(valid).accountRef, accountRef)
  assert.equal((await client.send(rpc(4, 'tools/call', { name: 'fixture-mcp/sum', arguments: {}, scope: { packageIds: ['forged'] } }))).body.error.code, -32602)
})

test('MCP validates JSON-RPC framing, malformed UTF-8/JSON, media types and bounded message length over HTTP', async t => {
  const h = await harness(t), client = await httpClient(h.origin)
  assert.equal((await client.send(initialize(), { headers: { 'content-type': 'text/plain' } })).status, 415)
  assert.equal((await client.send(initialize(), { headers: { accept: 'application/json' } })).status, 406)
  assert.equal((await client.send('{bad')).body.error.code, -32700)
  await client.init()
  assert.equal((await client.send([rpc(2, 'tools/list')])).body.error.code, -32600)
  assert.equal((await client.send({ ...rpc(2, 'tools/list'), id: {} })).body.error.code, -32600)
  assert.equal((await client.send(rpc(2, 'unknown/method'))).body.error.code, -32601)
  assert.equal((await client.send(rpc(2, 'tools/call', { name: 'fixture-mcp/sum', arguments: { large: 'x'.repeat(3000) } }))).status, 413)
  const malformed = await fetch(h.origin, { method: 'POST', headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream', authorization: 'Bearer synthetic-a' }, body: Uint8Array.from([0xff, 0xfe]), signal: AbortSignal.timeout(3000) })
  assert.equal(malformed.status, 400); assert.equal((await malformed.json()).error.code, -32700)
})

test('MCP tools pagination binds cursors to session/version and dynamic disable emits actual SSE notification', { timeout: 10000 }, async t => {
  const h = await harness(t), client = await httpClient(h.origin); await client.init()
  const first = (await client.send(rpc(2, 'tools/list'))).body.result
  assert.ok(first.nextCursor); const second = (await client.send(rpc(3, 'tools/list', { cursor: first.nextCursor }))).body.result
  assert.equal(new Set([...first.tools, ...second.tools].map(row => row.name)).size, 4)
  const another = await httpClient(h.origin); await another.init()
  assert.equal((await another.send(rpc(4, 'tools/list', { cursor: first.nextCursor }))).body.error.data.code, 'STALE_CURSOR')
  const controller = new AbortController(), eventStream = await fetch(h.origin, { headers: { accept: 'text/event-stream', authorization: 'Bearer synthetic-a', 'mcp-session-id': client.session, 'mcp-protocol-version': client.version }, signal: controller.signal })
  assert.equal(eventStream.status, 200)
  const reader = eventStream.body.getReader(); await reader.read()
  await h.runtime.disable('fixture-mcp'); await h.mcp.refresh()
  const changed = await Promise.race([reader.read(), delay(2000).then(() => { throw new Error('SSE change notification missing') })])
  assert.match(Buffer.from(changed.value).toString(), /notifications\/tools\/list_changed/); controller.abort()
  assert.equal((await client.send(rpc(5, 'tools/list', { cursor: first.nextCursor }))).body.error.data.code, 'STALE_CURSOR')
  assert.equal((await client.send(rpc(6, 'tools/call', { name: 'fixture-mcp/sum', arguments: { a: 1, b: 2 } }))).body.result._meta.code, 'TOOL_NOT_FOUND')
})

test('MCP protocol cancellation and timeout close actual worker calls; sessions cannot cancel each other', { timeout: 10000 }, async t => {
  const h = await harness(t), client = await httpClient(h.origin); await client.init()
  textResult(await client.send(rpc(2, 'tools/call', { name: 'fixture-mcp/sum', arguments: { a: 1, b: 2 } })))
  const pending = client.send(rpc(10, 'tools/call', { name: 'fixture-mcp/wait', arguments: { ms: 5000 } }))
  while (!h.mcp.stats().active) await delay(2)
  const other = await httpClient(h.origin, 'synthetic-b'); await other.init(); await other.send(notification('notifications/cancelled', { requestId: 10 }))
  assert.equal(h.mcp.stats().active, 1)
  await client.send(notification('notifications/cancelled', { requestId: 10, reason: 'fixture caller cancelled' }))
  assert.equal((await pending).body.error.data.code, 'CANCELLED')
  const timed = await client.send(rpc(11, 'tools/call', { name: 'fixture-mcp/wait', arguments: { ms: 5000 } }))
  assert.ok(timed.body.error?.data.code === 'TIMEOUT' || ['TIMEOUT', 'RPC_TIMEOUT'].includes(timed.body.result?._meta.code))
  assert.equal(textResult(await client.send(rpc(12, 'tools/call', { name: 'fixture-mcp/sum', arguments: { a: 3, b: 4 } }))), 7)
})

test('MCP exposes fixed structured tool errors and schema validation rather than worker exception text', async t => {
  const h = await harness(t), client = await httpClient(h.origin); await client.init()
  const invalid = await client.send(rpc(2, 'tools/call', { name: 'fixture-mcp/sum', arguments: { a: 1 } }))
  assert.equal(invalid.body.result.isError, true); assert.equal(invalid.body.result._meta.code, 'INVALID_TOOL_INPUT')
  const failed = await client.send(rpc(3, 'tools/call', { name: 'fixture-mcp/fail', arguments: {} }))
  assert.equal(failed.body.result._meta.code, 'TOOL_EXECUTION_FAILED'); assert.equal(JSON.stringify(failed.body).includes('synthetic-secret'), false)
})

test('MCP reads actual authorized ResourceRefs through incremental F04 sink and refuses account/file/URL escapes', { timeout: 10000 }, async t => {
  const payload = Buffer.alloc(250_123, 9), source = await server(t, (_req, res) => { res.setHeader('content-type', 'image/png'); res.end(payload) })
  const transport = createTransport({ allowedOrigins: [source.origin], environment: {}, timeoutMs: 1500 }); cleanup(t, () => transport.shutdown())
  const operation = await openOperations({ directory: path.join(await directory(t), 'operations'), transport, authorize: () => true }); cleanup(t, () => operation.close())
  operation.register({ packageId: accountRef.packageId, providerId: accountRef.providerId, version: '1.0.0', kinds: ['image'], adapter: { create: async (_req, ctx) => { await ctx.download({ plan: { requestId: 'mcp-resource', transport: 'binary', method: 'GET', url: source.origin }, options: { permissions: { network: [source.origin] } }, mimeType: 'image/png' }); return { state: 'succeeded', output: {} } } } })
  const handle = await operation.create({ requestId: 'mcp-media', accountRef, kind: 'image', input: {} }, { scope })
  const resource = (await operation.result(handle.jobId, { scope })).resources[0]
  const h = await harness(t, { resources: operation.resources }), client = await httpClient(h.origin); await client.init()
  const listed = (await client.send(rpc(2, 'resources/list'))).body.result.resources
  assert.equal(listed[0].uri, `ofm-resource://${resource.id}`)
  const read = (await client.send(rpc(3, 'resources/read', { uri: listed[0].uri }))).body.result.contents[0]
  assert.equal(read.mimeType, 'image/png'); const decoded = Buffer.from(read.blob, 'base64'); assert.deepEqual(decoded, payload); assert.equal(createHash('sha256').update(decoded).digest('hex'), resource.sha256)
  const other = await httpClient(h.origin, 'synthetic-b'); await other.init()
  assert.equal((await other.send(rpc(4, 'resources/read', { uri: listed[0].uri }))).body.error.data.code, 'RESOURCE_UNAVAILABLE')
  for (const uri of ['file:///etc/passwd', 'https://fixture.test/file', 'ofm-resource://../file']) assert.equal((await client.send(rpc(5, 'resources/read', { uri }))).body.error.data.code, 'INVALID_RESOURCE_URI')
})

test('actual stdio MCP client process initializes, pages tools and completes worker tool round trip', { timeout: 10000 }, async t => {
  const client = await stdioClient(t)
  assert.equal((await client.call(rpc(1, 'tools/list'))).error.data.code, 'INITIALIZATION_REQUIRED')
  assert.equal((await client.call(initialize(2))).result.protocolVersion, '2025-03-26'); client.send(notification('notifications/initialized'))
  const first = (await client.call(rpc(3, 'tools/list'))).result; assert.equal(first.tools.length, 2)
  const second = (await client.call(rpc(4, 'tools/list', { cursor: first.nextCursor }))).result; assert.equal(second.tools.length, 2)
  const a = (await client.call(rpc(5, 'tools/call', { name: 'fixture-mcp/sum', arguments: { a: 4, b: 5 } }))).result
  const b = (await client.call(rpc(6, 'tools/call', { name: 'fixture-mcp/sum', arguments: { a: JSON.parse(a.content[0].text), b: 2 } }))).result
  assert.equal(JSON.parse(b.content[0].text), 11)
})

test('stdio static host scope resists client grants and cancellation is a real concurrent JSON-RPC notification', { timeout: 10000 }, async t => {
  const client = await stdioClient(t); await client.call(initialize()); client.send(notification('notifications/initialized'))
  assert.equal((await client.call(rpc(2, 'tools/call', { name: 'fixture-mcp/sum', arguments: {}, scope: { packageIds: ['forged'] } }))).error.code, -32602)
  const pending = client.call(rpc(3, 'tools/call', { name: 'fixture-mcp/wait', arguments: { ms: 5000 } }))
  await delay(100); client.send(notification('notifications/cancelled', { requestId: 3 }))
  assert.equal((await pending).error.data.code, 'CANCELLED')
  const observed = (await client.call(rpc(4, 'tools/call', { name: 'fixture-mcp/inspect', arguments: {} }))).result
  assert.deepEqual(JSON.parse(observed.content[0].text).accountRef, accountRef)
})

test('stdio resources/read emits an actual incremental binary JSON-RPC response from a private F04 sink', { timeout: 10000 }, async t => {
  const client = await stdioClient(t, 'resources'); await client.call(initialize()); client.send(notification('notifications/initialized'))
  const listed = (await client.call(rpc(2, 'resources/list'))).result.resources
  assert.equal(listed.length, 1); assert.equal(listed[0].mimeType, 'audio/wav')
  const result = (await client.call(rpc(3, 'resources/read', { uri: listed[0].uri }))).result.contents[0]
  assert.deepEqual(Buffer.from(result.blob, 'base64'), Buffer.alloc(150_123, 11))
})

test('MCP notification calls never execute tools and duplicate IDs and per-session concurrency are bounded', { timeout: 10000 }, async t => {
  const h = await harness(t, { maxConcurrent: 1 }), client = await httpClient(h.origin); await client.init()
  await client.send(notification('tools/call', { name: 'fixture-mcp/sum', arguments: { a: 1, b: 2 } }))
  assert.equal(h.runtime.stats().workersCreated, 0)
  assert.equal((await client.send(rpc(2, 'notifications/cancelled', { requestId: 99 }))).body.error.data.code, 'NOTIFICATION_ID_DENIED')
  const pending = client.send(rpc(3, 'tools/call', { name: 'fixture-mcp/wait', arguments: { ms: 5000 } }))
  while (!h.mcp.stats().active) await delay(2)
  assert.equal((await client.send(rpc(3, 'ping'))).body.error.data.code, 'DUPLICATE_REQUEST_ID')
  assert.equal((await client.send(rpc(4, 'ping'))).body.error.data.code, 'REQUEST_LIMIT')
  await client.send(notification('notifications/cancelled', { requestId: 3 }))
  assert.equal((await pending).body.error.data.code, 'CANCELLED')
})

test('MCP session deletion and expiry revoke calls and session IDs without crossing authenticated scope', async t => {
  const h = await harness(t, { sessionTtlMs: 70 }), client = await httpClient(h.origin); await client.init()
  const headers = { authorization: 'Bearer synthetic-a', 'mcp-session-id': client.session, 'mcp-protocol-version': client.version }
  const removed = await fetch(h.origin, { method: 'DELETE', headers, signal: AbortSignal.timeout(2000) }); assert.equal(removed.status, 200)
  assert.equal((await client.send(rpc(2, 'tools/list'))).status, 404)
  const expiring = await httpClient(h.origin); await expiring.init(); await delay(80)
  assert.equal((await expiring.send(rpc(2, 'tools/list'))).status, 404)
})

test('closing MCP revokes a still-open stdio session and refuses new stdio sessions before worker execution', { timeout: 10000 }, async t => {
  const h = await harness(t), input = new PassThrough(), output = new PassThrough()
  let held = ''
  const messages = [], waiters = new Map()
  output.on('data', chunk => {
    held += chunk.toString()
    for (;;) {
      const end = held.indexOf('\n'); if (end < 0) break
      const value = JSON.parse(held.slice(0, end)); held = held.slice(end + 1); messages.push(value)
      const waiter = waiters.get(value.id); if (waiter) { waiters.delete(value.id); waiter(value) }
    }
  })
  const running = h.mcp.serveStdio({ input, output, scope })
  cleanup(t, async () => { input.end(); await running; output.destroy() })
  const call = message => new Promise(resolve => { waiters.set(message.id, resolve); input.write(JSON.stringify(message) + '\n') })
  assert.equal((await call(initialize())).result.protocolVersion, '2025-03-26')
  input.write(JSON.stringify(notification('notifications/initialized')) + '\n')
  assert.equal((await call(rpc(2, 'ping'))).result.constructor, Object)
  await h.mcp.close()
  assert.equal((await call(rpc(3, 'tools/call', { name: 'fixture-mcp/sum', arguments: { a: 1, b: 2 } }))).error.data.code, 'HOST_CLOSED')
  assert.equal(h.runtime.stats().workersCreated, 0)
  assert.equal(h.mcp.stats().sessions, 0)
  await assert.rejects(h.mcp.serveStdio({ input: new PassThrough(), output: new PassThrough(), scope }), /HOST_CLOSED/)
})
