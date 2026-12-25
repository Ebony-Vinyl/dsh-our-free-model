import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { createCandidateClientBridge, createCandidateHttpPort, createNativeClientEvents, gatewayObservability, createMcpClient } from '../index.mjs'
import { fixtureHost, binding, scope, accountRef } from './fixtures/host.mjs'

const auth = { authorization: 'Bearer fixture-owner-key' }
const user = content => ({ message: { role: 'user', content } })
async function poll(condition, timeoutMs = 2000) {
  const stop = Date.now() + timeoutMs
  while (!(await condition())) { if (Date.now() >= stop) throw new Error('condition deadline'); await new Promise(resolve => setTimeout(resolve, 10)) }
}
function bridgeFor(t, h, options = {}) {
  const dispatch = createCandidateHttpPort({ endpoint: `${h.origin}/rpc`, headers: auth })
  const bridge = createCandidateClientBridge({ dispatch, binding: h.binding, ...options })
  t.after(() => bridge.close().catch(() => {})); return bridge
}
async function mcpFor(t, h, options = {}) {
  const client = createMcpClient({ endpoint: `${h.origin}/mcp`, headers: auth, ...options })
  t.after(() => client.close()); await client.connect(); return client
}

test('constructors expose explicit observability without network or execution', async () => {
  let calls = 0
  const candidate = createCandidateClientBridge({ binding, dispatch: async () => { calls++; return {} } })
  const client = createMcpClient({ endpoint: 'http://127.0.0.1:1/mcp', request: async () => { calls++; throw new Error() } })
  const gateway = gatewayObservability()
  assert.equal(gateway.nativeToolLifecycle, false); assert.equal(gateway.sessionLifecycle, false)
  gateway.observable.push('invented'); assert.equal(gatewayObservability().observable.includes('invented'), false)
  assert.equal(candidate.status().observability.source, 'ofm-native-agent'); assert.equal(client.status().connected, false)
  assert.equal(calls, 0); await candidate.close(); await client.close()
})
test('F25 HTTP bridge completes real model/tool task with worker Agent event lineage', async t => {
  const h = await fixtureHost(t), bridge = bridgeFor(t, h), opened = await bridge.openSession({ input: { task: 'sum' } })
  const result = await bridge.turn({ sessionId: opened.sessionId, ...user('add 4 and 7') })
  assert.equal(result.message.content, 'Tool result 11'); assert.equal(result.toolCalls, 1); assert.equal(result.rounds, 2)
  assert.equal(h.requests.length, 2); assert.ok(h.runtime.stats().workersCreated > 0)
  const inspect = (await h.tools.call({ name: 'fixture-client/inspect', input: {}, scope })).result
  const before = inspect.events.find(row => row.type === 'tool-before'), after = inspect.events.find(row => row.type === 'tool-after')
  assert.equal(before.sessionId, opened.sessionId); assert.equal(before.turnId, result.turnId); assert.equal(before.toolId, after.toolId)
  assert.equal(after.payload.result.result, 11); assert.deepEqual(inspect.calls[0].accountRef, accountRef)
  assert.equal(inspect.calls[0].context.toolId, before.toolId)
  assert.equal((await bridge.transcript({ sessionId: opened.sessionId })).at(-1).content, 'Tool result 11')
  await bridge.closeSession(opened); assert.equal(h.services.status().sessions, 0)
})
test('user JSON cannot choose scope, identity, account, agent or arbitrary RPC method', async t => {
  const h = await fixtureHost(t), bridge = bridgeFor(t, h)
  for (const extra of [{ scope }, { accountRef }, { packageId: 'other' }, { agent: binding.agent }, { permissions: ['admin'] }, { method: 'tools.call' }]) await assert.rejects(bridge.openSession({ ...extra }), { code: 'CLIENT_INVALID_INPUT' })
  const opened = await bridge.openSession()
  await assert.rejects(bridge.turn({ ...opened, ...user('test'), scope }), { code: 'CLIENT_INVALID_INPUT' })
  const foreign = bridgeFor(t, h)
  await assert.rejects(foreign.transcript(opened), { code: 'CLIENT_SESSION_UNAVAILABLE' })
})
test('candidate cancellation reaches real F25 model HTTP disconnect and clears active turn', async t => {
  const h = await fixtureHost(t); let disconnected = false, reached = false
  h.setModelHandler(async (request, req, res) => { reached = true; res.once('close', () => { disconnected = true }); await new Promise(resolve => res.once('close', resolve)) })
  const bridge = bridgeFor(t, h), opened = await bridge.openSession(), pending = bridge.turn({ ...opened, ...user('wait') })
  await poll(() => reached)
  await assert.rejects(bridge.turn({ ...opened, ...user('conflict') }), { code: 'CLIENT_SESSION_BUSY' })
  const rejected = assert.rejects(pending, { code: 'CLIENT_CANCELLED' })
  assert.equal(await bridge.cancel(opened), true)
  await rejected; assert.equal(disconnected, true)
  assert.equal(await bridge.cancel(opened), false)
  await bridge.closeSession(opened); assert.equal(h.services.status().sessions, 0)
})
test('close cancels actual busy turn then closes its remote session', async t => {
  const h = await fixtureHost(t); let reached = false
  h.setModelHandler(async (request, req, res) => { reached = true; await new Promise(resolve => res.once('close', resolve)) })
  const bridge = bridgeFor(t, h), opened = await bridge.openSession(), pending = bridge.turn({ ...opened, ...user('wait') })
  const rejected = assert.rejects(pending, { code: 'CLIENT_CANCELLED' }); await poll(() => reached)
  await bridge.close(); await rejected; await poll(() => h.services.status().sessions === 0)
  await assert.rejects(bridge.openSession(), { code: 'CLIENT_CLOSED' })
})
test('host binding change rejects business use while cleanup still uses original bound identity', async t => {
  const h = await fixtureHost(t); let current = structuredClone(binding)
  const bridge = bridgeFor(t, h, { currentBinding: () => current }), opened = await bridge.openSession()
  current.revision = 'fixture-generation-2'
  await assert.rejects(bridge.turn({ ...opened, ...user('denied') }), { code: 'CLIENT_BINDING_CHANGED' })
  await bridge.closeSession(opened); assert.equal(h.services.status().sessions, 0)
})
test('revoked account blocks business work and actual F25 cleanup releases idle and busy sessions', async t => {
  const h = await fixtureHost(t), bridge = bridgeFor(t, h), opened = await bridge.openSession()
  h.setAccountEnabled(false)
  await assert.rejects(bridge.turn({ ...opened, ...user('denied') }), { code: 'CLIENT_REMOTE_FAILED' })
  await bridge.closeSession(opened); assert.equal(h.services.status().sessions, 0)
  h.setAccountEnabled(true); let reached = false, disconnected = false
  h.setModelHandler(async (request, req, res) => { reached = true; res.once('close', () => { disconnected = true }); await new Promise(resolve => res.once('close', resolve)) })
  const busy = await bridge.openSession(), pending = bridge.turn({ ...busy, ...user('wait') })
  const rejected = assert.rejects(pending, { code: 'CLIENT_CANCELLED' }); await poll(() => reached)
  h.setAccountEnabled(false); await bridge.closeSession(busy); await rejected
  assert.equal(h.services.status().sessions, 0); assert.equal(bridge.status().sessions.length, 0)
  await poll(() => disconnected)
})
test('client restart checkpoint reattaches actual remote lineage without replaying a task', async t => {
  const h = await fixtureHost(t), first = bridgeFor(t, h), opened = await first.openSession()
  await first.turn({ ...opened, ...user('sum') }); const before = h.requests.length, snapshot = first.detach()
  const restored = bridgeFor(t, h); assert.deepEqual(await restored.resume(snapshot), { sessions: 1 })
  assert.equal(h.requests.length, before); assert.equal(restored.status().sessions[0].sessionId, opened.sessionId)
  assert.equal((await restored.transcript(opened)).at(-1).content, 'Tool result 11')
  const other = bridgeFor(t, h, { binding: { ...binding, revision: 'different' } })
  await assert.rejects(other.resume(snapshot), { code: 'CLIENT_CHECKPOINT_INVALID' })
  await h.services.close(); const hostRestarted = bridgeFor(t, h)
  await assert.rejects(hostRestarted.resume(snapshot), error => ['CLIENT_REMOTE_FAILED', 'CLIENT_SESSION_STALE'].includes(error.code))
  assert.equal(hostRestarted.status().sessions.length, 0)
})
test('actual native executor wraps only the tool it really runs with before/after hooks', async t => {
  const h = await fixtureHost(t), native = createNativeClientEvents({ events: h.events, tools: h.tools, scope, authorize: () => true })
  t.after(() => native.close()); const opened = await native.openSession()
  const result = await native.runTurn(opened, async port => (await port.tool({ name: 'fixture-client/sum', input: { a: 5, b: 8 } })).result)
  assert.equal(result.result, 13)
  const records = h.events.records(), before = records.find(row => row.type === 'tool-before'), after = records.find(row => row.type === 'tool-after')
  assert.equal(before.sessionId, opened.sessionId); assert.equal(before.turnId, result.turnId); assert.equal(before.toolId, after.toolId)
  assert.ok(records.findIndex(row => row.type === 'tool-before') < records.findIndex(row => row.type === 'tool-after'))
  assert.equal(JSON.stringify(records).includes('input'), false)
  await native.closeSession(opened); assert.equal(h.events.records().at(-1).type, 'session-end')
})
test('native before-hook cancellation prevents actual worker tool execution', async t => {
  const h = await fixtureHost(t, { hookCancel: true }), native = createNativeClientEvents({ events: h.events, tools: h.tools, scope, authorize: () => true })
  t.after(() => native.close()); const opened = await native.openSession()
  await assert.rejects(native.runTurn(opened, port => port.tool({ name: 'fixture-client/sum', input: { a: 1, b: 1 } })), { code: 'CLIENT_HOOK_CANCELLED' })
  const inspect = (await h.tools.call({ name: 'fixture-client/inspect', input: {}, scope })).result
  assert.equal(inspect.calls.length, 0); assert.equal(h.events.records().some(row => row.type === 'tool-after'), false)
})
test('native tool cancellation reaches worker, preserves terminal ordering, and allows clean reuse', async t => {
  const h = await fixtureHost(t); let actualCall = false
  const tools = { list: value => h.tools.list(value), call: value => { actualCall = true; return h.tools.call(value) } }
  const native = createNativeClientEvents({ events: h.events, tools, scope, authorize: () => true })
  t.after(() => native.close()); const opened = await native.openSession()
  const pending = native.runTurn(opened, port => port.tool({ name: 'fixture-client/wait', input: { ms: 5000 } }))
  await poll(() => actualCall && h.runtime.stats().pendingRpc > 0)
  native.cancel(opened); await assert.rejects(pending, { code: 'CLIENT_CANCELLED' })
  await poll(() => h.runtime.stats().pendingRpc === 0)
  const records = h.events.records(), before = records.find(row => row.type === 'tool-before'), after = records.find(row => row.type === 'tool-after')
  assert.equal(before.toolId, after.toolId); assert.equal(records.at(-1).type, 'turn-end')
  assert.equal((await native.runTurn(opened, port => port.tool({ name: 'fixture-client/sum', input: { a: 1, b: 2 } }))).result.result, 3)
  assert.ok(h.runtime.stats().workersCreated >= 2)
})
test('native authorization is synchronous host state and revoked cleanup remains possible', async t => {
  const h = await fixtureHost(t); let allowed = true
  const native = createNativeClientEvents({ events: h.events, tools: h.tools, scope, authorize: () => allowed })
  const opened = await native.openSession(); allowed = false
  await assert.rejects(native.runTurn(opened, async () => null), { code: 'CLIENT_BINDING_REVOKED' })
  assert.equal((await native.closeSession(opened)).closed, true)
  const asyncGrant = createNativeClientEvents({ events: h.events, tools: h.tools, scope, authorize: async () => true })
  await assert.rejects(asyncGrant.openSession(), { code: 'CLIENT_BINDING_REVOKED' }); await asyncGrant.close(); await native.close()
})
test('MCP client negotiates and lists paginated real worker tools over loopback HTTP', async t => {
  const h = await fixtureHost(t), client = await mcpFor(t, h), tools = await client.listTools()
  assert.equal(client.status().connected, true); assert.equal(client.status().protocolVersion, '2025-03-26')
  assert.equal(tools.length, 4); assert.ok(tools.every(row => row.name.startsWith('fixture-client/')))
  const result = await client.callTool({ name: 'fixture-client/sum', input: { a: 9, b: 6 } })
  assert.equal(JSON.parse(result.content[0].text), 15); assert.equal(result.isError, false)
  assert.ok(h.runtime.stats().workersCreated > 0)
})
test('MCP tool channel preserves host account and rejects user-selected authority', async t => {
  const h = await fixtureHost(t), client = await mcpFor(t, h)
  await assert.rejects(client.callTool({ name: 'fixture-client/sum', input: { a: 1, b: 2 }, scope }), { code: 'CLIENT_INVALID_INPUT' })
  await client.callTool({ name: 'fixture-client/sum', input: { a: 1, b: 2 } })
  const inspect = await client.callTool({ name: 'fixture-client/inspect', input: {} }), data = JSON.parse(inspect.content[0].text)
  assert.deepEqual(data.calls[0].accountRef, accountRef); assert.ok(data.calls[0].context.sessionId)
  assert.equal(client.status().observability.nativeToolLifecycle, false)
})
test('MCP cancellation sends actual notification/disconnect and stops real worker request', async t => {
  const h = await fixtureHost(t), client = await mcpFor(t, h), controller = new AbortController()
  const pending = client.callTool({ name: 'fixture-client/wait', input: { ms: 5000 } }, { signal: controller.signal })
  await poll(() => h.runtime.stats().pendingRpc > 0)
  controller.abort(); await assert.rejects(pending, { code: 'CLIENT_CANCELLED' }); await poll(() => h.runtime.stats().pendingRpc === 0)
  assert.equal(JSON.parse((await client.callTool({ name: 'fixture-client/sum', input: { a: 2, b: 5 } })).content[0].text), 7)
})
test('MCP resource list/read checks opaque URI and returns bounded actual protocol bytes', async t => {
  const h = await fixtureHost(t), client = await mcpFor(t, h), resources = await client.listResources()
  assert.equal(resources.length, 1)
  const result = await client.readResource({ uri: resources[0].uri })
  assert.deepEqual(result.bytes, h.resourceBytes); assert.equal(result.mimeType, 'application/octet-stream')
  await assert.rejects(client.readResource({ uri: 'file:///C:/private' }), { code: 'CLIENT_RESOURCE_URI_INVALID' })
  const restricted = await mcpFor(t, h, { maxResourceBytes: 8 })
  await assert.rejects(restricted.readResource({ uri: resources[0].uri }), { code: 'CLIENT_RESOURCE_LIMIT' })
})
test('MCP tools refresh reflects disable/uninstall rather than stale successful execution', async t => {
  const h = await fixtureHost(t), client = await mcpFor(t, h)
  assert.equal((await client.listTools()).length, 4)
  await h.runtime.disable('fixture-client')
  assert.deepEqual(await client.listTools(), [])
  const result = await client.callTool({ name: 'fixture-client/sum', input: { a: 1, b: 2 } })
  assert.equal(result.isError, true)
  await h.runtime.enable('fixture-client'); assert.equal((await client.listTools()).length, 4)
  await h.runtime.uninstall('fixture-client'); assert.deepEqual(await client.listTools(), [])
  assert.equal((await client.callTool({ name: 'fixture-client/sum', input: { a: 1, b: 2 } })).isError, true)
})
test('MCP close DELETE revokes server session, cancels active calls, and restart negotiates anew', async t => {
  const h = await fixtureHost(t), client = await mcpFor(t, h), pending = client.callTool({ name: 'fixture-client/wait', input: { ms: 5000 } })
  const rejected = assert.rejects(pending, { code: 'CLIENT_CANCELLED' })
  await poll(() => h.runtime.stats().pendingRpc > 0)
  const result = await client.close(); await rejected
  assert.equal(result.remoteClosed, true); assert.equal(h.mcp.stats().sessions, 0)
  await assert.rejects(client.connect(), { code: 'CLIENT_CLOSED' })
  const fresh = await mcpFor(t, h); assert.equal((await fresh.listTools()).length, 4)
})
test('MCP endpoints and headers are host-only and redirects are refused by default', async t => {
  for (const endpoint of ['file:///tmp/x', 'http://evil.example/mcp', 'http://user:secret@127.0.0.1:8/mcp', 'https://trusted.example/mcp?token=secret']) assert.throws(() => createMcpClient({ endpoint }), { code: 'CLIENT_ENDPOINT_INVALID' })
  assert.throws(() => createMcpClient({ endpoint: 'https://trusted.example/mcp', headers: { 'mcp-session-id': 'injected' } }), { code: 'CLIENT_HEADERS_INVALID' })
  const h = await fixtureHost(t), client = createMcpClient({ endpoint: `${h.origin}/mcp`, request: async () => new Response('', { status: 302, headers: { location: 'https://evil.example' } }) })
  t.after(() => client.close()); await assert.rejects(client.connect(), { code: 'CLIENT_REDIRECT_DENIED' })
})

function protocolResponse(message, result, extra = {}) { return new Response(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }), { status: 200, headers: { 'content-type': 'application/json', ...(message.method === 'initialize' ? { 'mcp-session-id': 'fixture-protocol-session' } : {}), ...extra } }) }
function protocolClient(t, handler, extra = {}) {
  const client = createMcpClient({ endpoint: 'https://fixture.invalid/mcp', request: async (url, options) => {
    if (options.method === 'DELETE') return new Response('', { status: 200 })
    const message = JSON.parse(options.body)
    if (message.method === 'initialize') return protocolResponse(message, { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'fixture', version: '1' } })
    if (!Object.hasOwn(message, 'id')) return new Response('', { status: 202 })
    return handler(message, options)
  }, ...extra })
  t.after(() => client.close()); return client
}
test('MCP correlation/session/version/JSON response checks reject malformed peers', async t => {
  for (const handler of [message => protocolResponse({ ...message, id: 'wrong' }, {}), message => protocolResponse(message, {}, { 'mcp-session-id': 'wrong-session' }), () => new Response('{broken', { headers: { 'content-type': 'application/json' } }), () => new Response('data: malicious', { headers: { 'content-type': 'text/event-stream' } })]) {
    const client = protocolClient(t, handler); await client.connect(); await assert.rejects(client.listTools(), error => error.code.startsWith('CLIENT_'))
  }
  const unsupported = createMcpClient({ endpoint: 'https://fixture.invalid/mcp', request: async (url, options) => protocolResponse(JSON.parse(options.body), { protocolVersion: '2099-01-01', capabilities: {}, serverInfo: {} }) })
  t.after(() => unsupported.close()); await assert.rejects(unsupported.connect(), { code: 'CLIENT_MCP_NEGOTIATION_FAILED' })
})
test('MCP pagination has total pages/items/cursor bounds and rejects ambiguous names', async t => {
  for (const [handler, configuration, code] of [
    [message => protocolResponse(message, { tools: [{ name: 'same' }, { name: 'same' }] }), {}, 'CLIENT_MCP_AMBIGUOUS_ITEM'],
    [message => protocolResponse(message, { tools: [], nextCursor: 'repeat' }), {}, 'CLIENT_PAGINATION_INVALID'],
    [message => protocolResponse(message, { tools: [], nextCursor: String(Math.random()) }), { maxPages: 2 }, 'CLIENT_PAGINATION_LIMIT'],
    [message => protocolResponse(message, { tools: [{ name: 'one' }, { name: 'two' }] }), { maxItems: 1 }, 'CLIENT_PAGINATION_LIMIT'],
  ]) { const client = protocolClient(t, handler, configuration); await client.connect(); await assert.rejects(client.listTools(), { code }) }
})
test('MCP response total bytes and response deadline are enforced', async t => {
  const limited = protocolClient(t, message => protocolResponse(message, { tools: [{ name: 'large', padding: 'x'.repeat(5000) }] }), { maxResponseBytes: 1024 })
  await limited.connect(); await assert.rejects(limited.listTools(), { code: 'CLIENT_RESPONSE_LIMIT' })
  const stalled = protocolClient(t, () => new Response(new ReadableStream({ start(controller) { controller.enqueue(Buffer.from('{"jsonrpc":')) }, cancel() {} }), { headers: { 'content-type': 'application/json' } }), { timeoutMs: 40 })
  await stalled.connect(); await assert.rejects(stalled.listTools(), { code: 'CLIENT_CANCELLED' })
})
test('structured MCP worker errors preserve failure without disclosing plugin exception text', async t => {
  const h = await fixtureHost(t), client = await mcpFor(t, h), result = await client.callTool({ name: 'fixture-client/fail', input: {} })
  assert.equal(result.isError, true); assert.equal(JSON.stringify(result).includes('synthetic-secret'), false)
  const denied = createMcpClient({ endpoint: `${h.origin}/mcp`, headers: { authorization: 'Bearer wrong' } }); t.after(() => denied.close())
  await assert.rejects(denied.connect(), { code: 'CLIENT_MCP_HTTP_FAILED' })
})
test('candidate live generation change invalidates business session while trusted close still clears it', async t => {
  const h = await fixtureHost(t), bridge = bridgeFor(t, h), opened = await bridge.openSession()
  await h.runtime.disable('fixture-client'); await h.runtime.enable('fixture-client')
  await assert.rejects(bridge.transcript(opened), error => ['CLIENT_REMOTE_FAILED', 'CLIENT_SESSION_STALE'].includes(error.code))
  await bridge.closeSession(opened); assert.equal(h.services.status().sessions, 0)
  const next = await bridge.openSession(); await h.runtime.uninstall('fixture-client')
  await bridge.closeSession(next); assert.equal(h.services.status().sessions, 0)
})
test('terminal candidate RPC remains bound to original package/provider/session identity', async t => {
  const h = await fixtureHost(t), bridge = bridgeFor(t, h), opened = await bridge.openSession()
  for (const method of ['agents.close', 'agents.cancel']) {
    await assert.rejects(h.services.dispatch({ method, packageId: 'other-package', providerId: binding.providerId, params: opened }))
    await assert.rejects(h.services.dispatch({ method, packageId: binding.packageId, providerId: 'other-provider', params: opened }))
    assert.equal(h.services.status().sessions, 1)
  }
  await bridge.closeSession(opened); assert.equal(h.services.status().sessions, 0)
})
test('candidate port contract reserves concurrent opens and cleans a late response after local close', async () => {
  let release; const closed = []
  const bridge = createCandidateClientBridge({ binding, maxSessions: 1, dispatch: async request => {
    if (request.method === 'agents.open') return new Promise(resolve => { release = resolve })
    if (request.method === 'agents.close') { closed.push(request.params.sessionId); return { closed: true } }
    throw new Error('unexpected fixture request')
  } })
  const pending = bridge.openSession(), rejected = assert.rejects(pending, { code: 'CLIENT_CANCELLED' })
  await poll(() => !!release)
  await assert.rejects(bridge.openSession(), { code: 'CLIENT_SESSION_LIMIT' })
  await bridge.close(); await rejected
  release({ sessionId: 'late-fixture-session' })
  await poll(() => closed.length === 1 && bridge.status().sessions.length === 0)
  assert.deepEqual(closed, ['late-fixture-session'])
})
test('candidate cleanup contract retains failed ownership and retries without changing binding', async () => {
  let available = false; const requests = []
  const bridge = createCandidateClientBridge({ binding, dispatch: async request => {
    requests.push(request)
    if (request.method === 'agents.open') return { sessionId: 'cleanup-fixture-session' }
    if (request.method === 'agents.close' && available) return { closed: true }
    throw new Error('synthetic-private-error')
  } })
  const opened = await bridge.openSession()
  await assert.rejects(bridge.close(), { code: 'CLIENT_REMOTE_CLEANUP_REQUIRED' })
  assert.equal(bridge.status().sessions[0].cleanupRequired, true)
  available = true; assert.deepEqual(await bridge.close(), { closed: true })
  assert.ok(requests.every(row => row.packageId === binding.packageId && row.providerId === binding.providerId))
  assert.equal(JSON.stringify(bridge.status()).includes('synthetic-private-error'), false)
})
test('native executor cannot replay a saved tool capability or overlap tools or closing sessions', async t => {
  const h = await fixtureHost(t), native = createNativeClientEvents({ events: h.events, tools: h.tools, scope, authorize: () => true })
  t.after(() => native.close()); const opened = await native.openSession(); let saved
  await native.runTurn(opened, async port => { saved = port.tool; return null })
  await assert.rejects(saved({ name: 'fixture-client/sum', input: { a: 1, b: 2 } }), { code: 'CLIENT_CANCELLED' })
  await native.runTurn(opened, async port => {
    const first = port.tool({ name: 'fixture-client/sum', input: { a: 1, b: 2 } })
    await assert.rejects(port.tool({ name: 'fixture-client/sum', input: { a: 3, b: 4 } }), { code: 'CLIENT_TOOL_CONFLICT' })
    return first
  })
  const closing = native.closeSession(opened)
  await assert.rejects(native.runTurn(opened, async () => null), { code: 'CLIENT_SESSION_UNAVAILABLE' })
  await closing; assert.equal(native.status().sessions, 0)
})
test('native abandoned tool is cancelled before terminal turn and session cleanup', async t => {
  const h = await fixtureHost(t); let started = false
  const tools = { list: value => h.tools.list(value), call: value => { started = true; return h.tools.call(value) } }
  const native = createNativeClientEvents({ events: h.events, tools, scope, authorize: () => true })
  t.after(() => native.close()); const opened = await native.openSession()
  await assert.rejects(native.runTurn(opened, async port => {
    void port.tool({ name: 'fixture-client/wait', input: { ms: 5000 } }).catch(() => {})
    await poll(() => started && h.runtime.stats().pendingRpc > 0)
    return null
  }), { code: 'CLIENT_UNAWAITED_TOOL' })
  assert.equal(h.runtime.stats().pendingRpc, 0)
  const records = h.events.records()
  assert.equal(records.at(-1).type, 'turn-end')
  assert.equal(records.filter(row => row.type === 'tool-after').length, 1)
  await native.closeSession(opened); assert.equal(h.events.records().at(-1).type, 'session-end')
})
test('MCP protocol resource envelopes above one MiB obey configured byte quota', async t => {
  const bytes = Buffer.alloc(1200000, 0x5a), uri = 'ofm-resource://large-fixture'
  const client = protocolClient(t, message => protocolResponse(message, { contents: [{ uri, mimeType: 'application/octet-stream', blob: bytes.toString('base64') }] }), { maxResponseBytes: 2 * 1024 * 1024, maxResourceBytes: 1300000 })
  await client.connect(); assert.deepEqual((await client.readResource({ uri })).bytes, bytes)
})
test('MCP limits concurrent actual requests and exposes failed remote close honestly', async t => {
  const h = await fixtureHost(t), client = await mcpFor(t, h, { maxConcurrent: 1 })
  const controller = new AbortController(), pending = client.callTool({ name: 'fixture-client/wait', input: { ms: 5000 } }, { signal: controller.signal })
  const rejected = assert.rejects(pending, { code: 'CLIENT_CANCELLED' }); await poll(() => h.runtime.stats().pendingRpc > 0)
  await assert.rejects(client.listTools(), { code: 'CLIENT_REQUEST_LIMIT' })
  controller.abort(); await rejected; await poll(() => h.runtime.stats().pendingRpc === 0)
  let deleteAvailable = false
  const failedDelete = protocolClient(t, message => protocolResponse(message, { tools: [] }), { request: async (url, options) => {
    if (options.method === 'DELETE') return new Response('', { status: deleteAvailable ? 200 : 503 })
    const message = JSON.parse(options.body)
    if (message.method === 'initialize') return protocolResponse(message, { protocolVersion: '2025-03-26', capabilities: {}, serverInfo: { name: 'fixture' } })
    return new Response('', { status: 202 })
  } })
  await failedDelete.connect(); assert.deepEqual(await failedDelete.close(), { closed: true, remoteClosed: false })
  assert.equal(failedDelete.status().remoteCleanupRequired, true)
  deleteAvailable = true; assert.deepEqual(await failedDelete.close(), { closed: true, remoteClosed: true })
  assert.equal(failedDelete.status().remoteCleanupRequired, false)
})
test('malformed port lineage and primitive MCP rows never become successful session or tool results', async t => {
  const candidate = createCandidateClientBridge({ binding, dispatch: async request => {
    if (request.method === 'agents.open') return { sessionId: 'malformed-fixture-session' }
    if (request.method === 'agents.turn' || request.method === 'agents.transcript') return null
    if (request.method === 'agents.close') return { closed: false }
  } })
  const opened = await candidate.openSession()
  await assert.rejects(candidate.turn({ ...opened, ...user('fixture') }), { code: 'CLIENT_INVALID_INPUT' })
  await assert.rejects(candidate.transcript(opened), { code: 'CLIENT_LINEAGE_INVALID' })
  await assert.rejects(candidate.closeSession(opened), { code: 'CLIENT_REMOTE_CLEANUP_REQUIRED' })
  assert.equal(candidate.status().sessions[0].cleanupRequired, true)
  const client = protocolClient(t, message => protocolResponse(message, { tools: [null] }))
  await client.connect(); await assert.rejects(client.listTools(), { code: 'CLIENT_MCP_RESPONSE_INVALID' })
})
