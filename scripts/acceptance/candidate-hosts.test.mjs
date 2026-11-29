// Real OFM host entry points with explicitly marked mechanism fixtures.
// No live upstream account or final installer acceptance is claimed.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { spawn } from 'node:child_process'
import { pathToFileURL, fileURLToPath } from 'node:url'
import { startStandalone } from '../../packages/standalone/service.mjs'
import { createApiRoutes } from '../../index.js'
import { createExtensionRuntime } from '../../src/extensions.js'
import { CANDIDATE_CAPABILITIES, prepareCandidateDirectory, openCandidateHost } from '../../src/plugin-platform/candidate.mjs'
import { minimalManifest } from '../../packages/plugin-sdk/src/vectors.mjs'
import { standaloneSourceFiles } from '../pack-standalone.mjs'
import './candidate-install.test.mjs'
import './candidate-regressions.test.mjs'

const repo = fileURLToPath(new URL('../../', import.meta.url))
const { buildPackage, verifyArtifact } = await import(pathToFileURL(path.resolve(repo, '../ofm-extensions/scripts/artifact-lib/index.mjs')).href)
const quiet = { warn() {}, info() {}, log() {} }
const secret = 'fixture-private-candidate-key-16c265d4'

function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-f25-fixture-')), cleanups = []
  t.after(async () => {
    for (const cleanup of cleanups.reverse()) await cleanup()
    assert.equal(path.dirname(fs.realpathSync(root)).toLowerCase(), fs.realpathSync(os.tmpdir()).toLowerCase())
    assert.match(path.basename(root), /^ofm-f25-fixture-/)
    fs.rmSync(root, { recursive: true, force: true })
  })
  return { root, cleanup: fn => cleanups.push(fn) }
}
async function server(space, handler) {
  const instance = http.createServer(handler)
  await new Promise(resolve => instance.listen(0, '127.0.0.1', resolve))
  space.cleanup(() => new Promise(resolve => { instance.closeAllConnections(); instance.close(resolve) }))
  return { origin: `http://127.0.0.1:${instance.address().port}`, instance }
}
function fixture(space, origin) {
  const sourceDirectory = path.join(space.root, 'fixture-candidate'), artifactsRoot = path.join(space.root, 'artifacts')
  fs.mkdirSync(sourceDirectory)
  const method = { id: 'api-key', label: 'Fixture API key', kind: 'api-key', inputSchema: { type: 'object' }, resumable: false }
  const manifest = structuredClone(minimalManifest)
  manifest.id = 'fixture-candidate'; manifest.permissions = { network: [origin], secrets: [], storage: false }
  manifest.contributes.providers[0] = { id: 'fixture-provider', name: 'Fixture provider', operationKinds: ['chat', 'image'], authMethods: [method] }
  manifest.contributes.tools = [{ id: 'add', name: 'Fixture add', description: 'Adds fixture numbers', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'], additionalProperties: false }, permissions: ['tools.execute'], accountRequired: true, idempotent: true }]
  manifest.contributes.hooks = [{ id: 'parameters', event: 'parameters', priority: 10, errorPolicy: 'fail-closed', cancellable: false }]
  manifest.contributes.agents = [{ id: 'fixture-agent', name: 'Fixture agent', description: 'Explicit mechanism fixture', tools: ['add'], hooks: ['parameters'], permissions: ['tools.execute', 'hooks'], sessionEvents: true }]
  fs.writeFileSync(path.join(sourceDirectory, 'main.mjs'), `export function createPlugin(){return {providers:{"fixture-provider":{
    "request.prepare"(input){return {requestId:input.requestId,transport:"sse",url:${JSON.stringify(origin + '/native-stream')},method:"POST",body:input.input,credentialRef:input.extensions.ofmCredentialRef,responseProtocol:"openai-chat"}},
    "models.list"(){return []}
  }},tools:{add:{call({input}){return {sum:input.a+input.b}}}},hooks:{parameters:{handle(event){return {payload:{...event.payload,fixtureHook:true}}}}},agents:{"fixture-agent":{onEvent(){return null}}}}}\n`)
  fs.writeFileSync(path.join(sourceDirectory, 'ofm-plugin.json'), JSON.stringify(manifest))
  fs.writeFileSync(path.join(sourceDirectory, 'LICENSE'), 'MIT fixture only\n')
  fs.writeFileSync(path.join(sourceDirectory, 'NOTICE'), 'F25 mechanism fixture, no upstream implementation\n')
  fs.writeFileSync(path.join(sourceDirectory, 'ofm-build.json'), JSON.stringify({ schemaVersion: 1, files: ['ofm-plugin.json', 'ofm-build.json', 'main.mjs', 'LICENSE', 'NOTICE'], licenseFiles: ['LICENSE'], noticeFiles: ['NOTICE'] }))
  const built = buildPackage({ sourceDirectory, artifactsRoot }), verified = verifyArtifact(built.path)
  return { id: 'candidate-fixture', purpose: 'mechanism-fixtures', environment: {}, permissionGrants: { 'fixture-candidate': ['tools.execute', 'hooks', 'operations', 'resources'] }, snapshot: { contract: 'ofm-native-mechanism/1', packages: [{
    root: path.join(built.path, 'files'), manifest: verified.runtime.manifest, files: verified.runtime.files,
    runtimeContentSha256: verified.descriptor.runtimeContentSha256, artifactDigest: verified.descriptor.digest, enabled: true,
  }] }, trustedProviders: [{ packageId: manifest.id, providerId: 'fixture-provider', artifactDigest: verified.descriptor.digest,
    adapter: { begin: async ({ input }) => ({ state: 'completed', credential: { secrets: { access: input.key } } }), step: async () => ({ state: 'waiting', privateState: null }), refresh: async ({ credential }) => credential },
    credentialBindings: [{ target: 'header', name: 'authorization', secret: 'access', prefix: 'Bearer ' }],
    requestProfiles: {
      'fixture-provider.chat': { origin, path: '/native-stream', method: 'POST', staticHeaders: { 'x-fixture-fixed': 'chat' }, dynamicHeaders: { 'x-fixture-session': 'sessionId', 'x-fixture-turn': 'turnId' }, credentialBindings: [{ target: 'header', name: 'authorization', secret: 'access', prefix: 'Bearer ' }] },
      'fixture-provider.service': { origin, path: '/service-json', method: 'GET', queryKeys: ['scope'], staticHeaders: { 'x-fixture-fixed': 'service' }, headers: { accept: { const: 'application/json' } }, credentialBinding: 'authorization', signerId: 'fixture-signer' },
    },
    signers: { 'fixture-signer': (_draft, context) => ({ url: _draft.url, method: _draft.method, body: _draft.body, headers: { ..._draft.headers, 'x-fixture-signer': context.providerId } }) },
    services: { services: { actions: { invoke: async (invocation, context) => {
      const response = await context.transport.requestJson({ requestId: invocation.requestId, transport: 'http', url: `${origin}/service-json?scope=account`, method: 'GET', credentialRef: context.credentialRef })
      return { ...invocation, state: 'succeeded', result: response }
    } } } },
  }] }
}
function protectNetwork(t) {
  const fetchOriginal = globalThis.fetch, previous = process.env.OFM_TEST_UPSTREAM
  process.env.OFM_TEST_UPSTREAM = 'http://127.0.0.1:1'
  globalThis.fetch = (input, options) => {
    const target = new URL(input instanceof Request ? input.url : String(input))
    return ['127.0.0.1', 'localhost', '[::1]'].includes(target.hostname) ? fetchOriginal(input, options) : Promise.resolve(Response.json({ data: [] }))
  }
  t.after(() => { globalThis.fetch = fetchOriginal; if (previous === undefined) delete process.env.OFM_TEST_UPSTREAM; else process.env.OFM_TEST_UPSTREAM = previous })
}
const scope = { packageId: 'fixture-candidate', providerId: 'fixture-provider' }
const envelope = ref => ({ requestId: 'fixture-request', accountRef: ref, kind: 'chat', sessionId: 'fixture-session', turnId: 'fixture-turn', input: { messages: [{ role: 'user', content: 'fixture' }] } })

test('isolated candidate refuses live data and a changed profile before altering existing files', t => {
  const space = workspace(t), live = path.join(space.root, 'live'); fs.mkdirSync(live)
  const file = path.join(live, 'settings.json'), bytes = '{"privateMarker":"do-not-copy"}'
  fs.writeFileSync(file, bytes)
  const options = { id: 'fixture', purpose: 'mechanism-fixtures', snapshot: { contract: 'ofm-native-mechanism/1', packages: [] } }
  assert.throws(() => prepareCandidateDirectory(live, options), { code: 'CANDIDATE_REQUIRES_EMPTY_ISOLATED_DIRECTORY' })
  assert.equal(fs.readFileSync(file, 'utf8'), bytes)
  const isolated = path.join(space.root, 'candidate')
  prepareCandidateDirectory(isolated, options)
  assert.throws(() => prepareCandidateDirectory(isolated, { ...options, id: 'other' }), { code: 'CANDIDATE_DIRECTORY_BINDING_MISMATCH' })
})

test('actual standalone owner RPC authenticates, runs artifact worker and stream, revokes and restarts without Magpie', { timeout: 120000 }, async t => {
  const space = workspace(t); protectNetwork(t)
  let upstreamCalls = 0
  const upstream = await server(space, async (req, res) => {
    if (req.url === '/service-json?scope=account') {
      assert.equal(req.headers.authorization, `Bearer ${secret}`)
      assert.equal(req.headers['x-fixture-fixed'], 'service'); assert.equal(req.headers.accept, 'application/json')
      assert.equal(req.headers['x-fixture-signer'], 'fixture-provider')
      res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"service":"fixture-ok"}'); return
    }
    if (req.url !== '/native-stream') { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[]}'); return }
    upstreamCalls++; assert.equal(req.headers.authorization, `Bearer ${secret}`)
    assert.equal(req.headers['x-fixture-fixed'], 'chat')
    const chunks = []; for await (const chunk of req) chunks.push(chunk)
    const body = JSON.parse(Buffer.concat(chunks).toString())
    assert.equal(req.headers['x-fixture-session'], body.context?.sessionId ?? 'fixture-session')
    assert.equal(req.headers['x-fixture-turn'], body.context?.turnId ?? 'fixture-turn')
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (body.context) {
      assert.equal(body.parameters.fixtureHook, true)
      const result = body.messages.find(message => message.role === 'tool')
      if (!result) return res.end('data: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"id":"fixture-add-1","function":{"name":"fixture-candidate/add","arguments":"{\\"a\\":3,"}}]}}]}\n\ndata: {"choices":[{"index":0,"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\\"b\\":4}"}}]},"finish_reason":"tool_calls"}]}\n\ndata: [DONE]\n\n')
      assert.deepEqual(result.result, { isError: false, result: { sum: 7 } })
      assert.equal(result.toolCallId, 'fixture-add-1')
    }
    res.end('data: {"choices":[{"index":0,"delta":{"content":"native-fixture-ok"}}]}\n\ndata: {"choices":[{"index":0,"delta":{},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  })
  const nativeCandidate = fixture(space, upstream.origin), dataDir = path.join(space.root, 'host-data')
  let service = await startStandalone({ dataDir, port: 0, refresh: false, logger: quiet, nativeCandidate })
  space.cleanup(() => service?.close())
  const open = async () => {
    const prefix = service.url + '/api/management', keys = JSON.parse(fs.readFileSync(service.keyFile)), bearer = { authorization: `Bearer ${keys.forwardKey}` }
    assert.equal((await fetch(prefix + '/native/status')).status, 401)
    assert.equal((await fetch(prefix + '/native/status', { headers: bearer })).status, 403)
    const login = await fetch(prefix + '/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: keys.managementKey }) })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie').split(';')[0]
    const rpc = (method, params = {}, extra = {}) => fetch(prefix + '/native/rpc', { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ ...scope, method, params, ...extra }) })
    rpc.status = async () => (await fetch(prefix + '/native/status', { headers: { cookie } })).json()
    const status = await (await fetch(prefix + '/native/status', { headers: { cookie } })).json()
    assert.equal(status.acceptance, 'FIXTURES_ONLY'); assert.equal(status.runtime.workersCreated, 0)
    assert.equal(status.packages[0].artifactDigest, nativeCandidate.snapshot.packages[0].artifactDigest)
    return rpc
  }
  let rpc = await open()
  const login = await (await rpc('auth.begin', { methodId: 'api-key', input: { key: secret } })).json()
  assert.equal(login.state, 'completed'); assert.ok(!JSON.stringify(login).includes(secret))
  let accounts = await (await rpc('accounts.list')).json(); assert.equal(accounts.length, 1)
  const actionResponse = await rpc('actions.invoke', { requestId: 'service-action-1', actionId: 'probe', accountRef: login.accountRef, input: {}, idempotencyKey: 'service-action-once', state: 'pending' })
  const action = await actionResponse.json(); assert.equal(actionResponse.status, 200, JSON.stringify(action))
  assert.equal(action.state, 'succeeded'); assert.deepEqual(action.result, { service: 'fixture-ok' })
  const response = await rpc('request.execute', { request: envelope(login.accountRef) })
  assert.equal(response.status, 200)
  const text = await response.text(), events = text.trim().split('\n').map(JSON.parse)
  assert.equal(events.at(-1).type, 'finish'); assert.equal(events.find(event => event.type === 'text').payload.text, 'native-fixture-ok')
  assert.ok(!text.includes(secret)); assert.equal(upstreamCalls, 1)
  assert.deepEqual(await (await rpc('tools.list')).json(), [])
  const list = await (await rpc('tools.list', { accountRef: login.accountRef })).json()
  assert.equal(list[0].name, 'fixture-candidate/add')
  assert.equal((await rpc('tools.list', { accountRef: login.accountRef, scope: { permissions: ['*'] } })).status, 400)
  const directTool = await (await rpc('tools.call', { accountRef: login.accountRef, name: list[0].name, input: { a: 1, b: 2 } })).json()
  assert.deepEqual(directTool, { isError: false, result: { sum: 3 } })
  const agent = await (await rpc('agents.open', { accountRef: login.accountRef, agent: { packageId: scope.packageId, id: 'fixture-agent' } })).json()
  const turnResponse = await rpc('agents.turn', { sessionId: agent.sessionId, message: { role: 'user', content: 'fixture add' } })
  assert.equal(turnResponse.status, 200, await turnResponse.clone().text())
  const turn = await turnResponse.json()
  assert.equal(turn.message.content, 'native-fixture-ok'); assert.equal(turn.rounds, 2); assert.equal(turn.toolCalls, 1)
  assert.equal(upstreamCalls, 3)
  const transcript = await (await rpc('agents.transcript', { sessionId: agent.sessionId })).json()
  assert.equal(transcript.find(row => row.role === 'tool').result.result.sum, 7)
  assert.ok(!JSON.stringify(transcript).includes(secret))
  const wrong = { ...login.accountRef, packageId: 'another-package' }
  assert.equal((await rpc('request.execute', { request: envelope(wrong) })).status, 403); assert.equal(upstreamCalls, 3)
  const disabled = await (await rpc('accounts.update', { accountRef: login.accountRef, patch: { expectedRevision: accounts[0].revision, enabled: false } })).json()
  assert.equal(disabled.enabled, false)
  assert.equal((await rpc('request.execute', { request: envelope(login.accountRef) })).status, 403); assert.equal(upstreamCalls, 3)
  assert.equal((await rpc('agents.transcript', { sessionId: agent.sessionId })).status, 403)
  assert.equal((await rpc('agents.close', { sessionId: agent.sessionId })).status, 200)
  assert.equal((await rpc.status()).agent.sessions, 0)
  await service.close()
  service = await startStandalone({ dataDir, port: 0, refresh: false, logger: quiet, nativeCandidate })
  rpc = await open(); accounts = await (await rpc('accounts.list')).json()
  assert.equal(accounts.length, 1); assert.equal(accounts[0].enabled, false)
  const removed = await rpc('accounts.remove', { accountRef: login.accountRef, expectedRevision: accounts[0].revision })
  assert.equal(removed.status, 200); assert.deepEqual(await (await rpc('accounts.list')).json(), [])
})

test('actual plugin API route preserves admission before calling the candidate services', { timeout: 60000 }, async t => {
  const space = workspace(t), upstream = await server(space, (_req, res) => { res.writeHead(200); res.end('{}') })
  const options = fixture(space, upstream.origin), directory = path.join(space.root, 'plugin-data')
  prepareCandidateDirectory(directory, options)
  const extensions = createExtensionRuntime({ dataDir: directory, hostVersion: '2.9.1', nativeHost: CANDIDATE_CAPABILITIES, nativeSnapshot: options.snapshot })
  space.cleanup(() => extensions.dispose())
  const candidate = openCandidateHost({ directory, options, extensions, ready: extensions.init(), hostVersion: '2.9.1' })
  await candidate; space.cleanup(async () => (await candidate).close())
  const allowed = await server(space, createApiRoutes({ nativeCandidate: candidate, connection: { admit: () => ({}) } }))
  const denied = await server(space, createApiRoutes({ nativeCandidate: candidate, connection: { admit: () => ({ rejection: 401 }) } }))
  assert.equal((await fetch(denied.origin + '/api/our-free-model/native/status')).status, 401)
  const status = await fetch(allowed.origin + '/api/our-free-model/native/status')
  assert.equal(status.status, 200); assert.equal((await status.json()).purpose, 'mechanism-fixtures')
  const response = await fetch(allowed.origin + '/api/our-free-model/native/rpc', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...scope, method: 'auth.begin', params: { methodId: 'api-key', input: { key: secret } } }) })
  assert.equal(response.status, 200); assert.equal((await response.json()).state, 'completed')
  for (const [body, contentType, expected] of [
    ['{}', 'text/plain', 415], [Buffer.from([0xff]), 'application/json', 400],
    [JSON.stringify({ ...scope, method: 'tools.list', scope: { permissions: ['*'] } }), 'application/json', 400],
    ['x'.repeat(260 * 1024), 'application/json', 413],
  ]) {
    const invalid = await fetch(allowed.origin + '/api/our-free-model/native/rpc', { method: 'POST', headers: { 'content-type': contentType }, body })
    assert.equal(invalid.status, expected)
  }
})

test('candidate HTTP disconnect aborts the actual upstream byte stream and releases its worker request', { timeout: 60000 }, async t => {
  const space = workspace(t)
  let upstreamClosed
  const closed = new Promise(resolve => { upstreamClosed = resolve })
  const upstream = await server(space, (req, res) => {
    assert.equal(req.headers.authorization, `Bearer ${secret}`)
    req.resume(); res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.write('data: {"choices":[{"index":0,"delta":{"content":"partial"}}]}\n\n')
    res.once('close', upstreamClosed)
  })
  const options = fixture(space, upstream.origin), directory = path.join(space.root, 'plugin-data')
  prepareCandidateDirectory(directory, options)
  const extensions = createExtensionRuntime({ dataDir: directory, hostVersion: '2.9.1', nativeHost: CANDIDATE_CAPABILITIES, nativeSnapshot: options.snapshot })
  space.cleanup(() => extensions.dispose())
  const candidate = await openCandidateHost({ directory, options, extensions, ready: extensions.init(), hostVersion: '2.9.1' })
  space.cleanup(() => candidate.close())
  const login = await candidate.dispatch({ ...scope, method: 'auth.begin', params: { methodId: 'api-key', input: { key: secret } } })
  const target = await server(space, createApiRoutes({ nativeCandidate: Promise.resolve(candidate), connection: { admit: () => ({}) } }))
  const controller = new AbortController()
  const response = await fetch(target.origin + '/api/our-free-model/native/rpc', { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ ...scope, method: 'request.execute', params: { request: envelope(login.accountRef) } }), signal: controller.signal })
  assert.equal(response.status, 200)
  const reader = response.body.getReader(); assert.ok((await reader.read()).value.length)
  controller.abort()
  let timer
  try { await Promise.race([closed, new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('upstream stream retained after HTTP disconnect')), 5000) })]) }
  finally { clearTimeout(timer); await reader.cancel().catch(() => {}) }
  assert.equal(candidate.status().runtime.pendingRpc, 0)
})

test('isolated shipped source graph authenticates and calls a native artifact with an empty developer PATH', { timeout: 120000 }, async t => {
  const space = workspace(t), packagedRoot = path.join(space.root, 'shipped-source')
  let calls = 0
  const upstream = await server(space, (req, res) => {
    calls++; assert.equal(req.headers.authorization, `Bearer ${secret}`); req.resume()
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    res.end('data: {"choices":[{"index":0,"delta":{"content":"packaged-native-fixture"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
  })
  const options = fixture(space, upstream.origin)
  for (const file of standaloneSourceFiles()) {
    const target = path.join(packagedRoot, file)
    fs.mkdirSync(path.dirname(target), { recursive: true }); fs.copyFileSync(path.join(repo, file), target)
  }
  fs.writeFileSync(path.join(packagedRoot, 'package.json'), '{"private":true,"type":"module"}\n')
  const configFile = path.join(space.root, 'fixture-options.json'), program = path.join(space.root, 'packaged-native-smoke.mjs')
  fs.writeFileSync(configFile, JSON.stringify(options))
  fs.writeFileSync(program, `
    import assert from 'node:assert/strict'
    import fs from 'node:fs'
    const { startStandalone } = await import(process.argv[2])
    const options = JSON.parse(fs.readFileSync(process.argv[3], 'utf8'))
    options.trustedProviders[0].adapter = { begin: async ({ input }) => ({ state: 'completed', credential: { secrets: { access: input.key } } }), step: async () => ({ state: 'waiting', privateState: null }), refresh: async ({ credential }) => credential }
    const original = globalThis.fetch
    globalThis.fetch = (input, init) => { const url = new URL(input instanceof Request ? input.url : String(input)); return ['127.0.0.1','localhost'].includes(url.hostname) ? original(input, init) : Promise.resolve(Response.json({data:[]})) }
    const service = await startStandalone({ dataDir: process.argv[4], port: 0, refresh: false, nativeCandidate: options, logger: {warn(){}} })
    try {
      const prefix = service.url + '/api/management', keys = JSON.parse(fs.readFileSync(service.keyFile))
      const session = await fetch(prefix + '/session', {method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({key:keys.managementKey})})
      assert.equal(session.status, 200)
      const cookie = session.headers.get('set-cookie').split(';')[0]
      const rpc = (method, params) => fetch(prefix + '/native/rpc', {method:'POST',headers:{'content-type':'application/json',cookie},body:JSON.stringify({packageId:'fixture-candidate',providerId:'fixture-provider',method,params})})
      const login = await (await rpc('auth.begin', {methodId:'api-key',input:{key:process.argv[5]}})).json()
      assert.equal(login.state, 'completed')
      const response = await rpc('request.execute', {request:{requestId:'packaged-request',accountRef:login.accountRef,kind:'chat',sessionId:'packaged-session',turnId:'packaged-turn',input:{messages:[{role:'user',content:'fixture'}]}}})
      assert.equal(response.status, 200)
      const text = await response.text()
      assert.ok(text.includes('packaged-native-fixture')); assert.ok(!text.includes(process.argv[5]))
      const tools = await (await rpc('tools.list', {accountRef:login.accountRef})).json()
      assert.equal(tools[0].name,'fixture-candidate/add')
      const tool = await (await rpc('tools.call', {accountRef:login.accountRef,name:tools[0].name,input:{a:2,b:6}})).json()
      assert.deepEqual(tool, {isError:false,result:{sum:8}})
      console.log('PACKAGED_NATIVE_FIXTURE_OK')
    } finally { await service.close() }
  `)
  const child = spawn(process.execPath, [program, pathToFileURL(path.join(packagedRoot, 'packages/standalone/service.mjs')).href, configFile, path.join(space.root, 'packaged-data'), secret], {
    cwd: os.tmpdir(), env: { ...process.env, PATH: '', NODE_PATH: '', NODE_OPTIONS: '', OFM_TEST_UPSTREAM: upstream.origin },
    windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], timeout: 90000,
  })
  let stdout = '', stderr = ''
  child.stdout.on('data', bytes => { stdout += bytes }); child.stderr.on('data', bytes => { stderr += bytes })
  const result = await new Promise((resolve, reject) => { child.once('error', reject); child.once('close', (rc, signal) => resolve({ rc, signal })) })
  assert.deepEqual(result, { rc: 0, signal: null }, stderr)
  assert.match(stdout, /PACKAGED_NATIVE_FIXTURE_OK/); assert.equal(calls, 1)
})

test('actual standalone serves a typed asynchronous image job, authorized binary resource and MCP worker tool', { timeout: 120000 }, async t => {
  const space = workspace(t); protectNetwork(t)
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jP0kAAAAASUVORK5CYII=', 'base64')
  let polls = 0, cancelled = 0, downloads = 0, activeRef
  const upstream = await server(space, (req, res) => {
    req.resume()
    if (req.url === '/image-bytes') { downloads++; assert.equal(req.headers.authorization, undefined); res.writeHead(200, { 'content-type': 'image/png' }); res.end(png); return }
    if (!['/job-create', '/job-get', '/job-cancel'].includes(req.url)) { res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"data":[]}'); return }
    assert.equal(req.headers.authorization, `Bearer ${secret}`)
    res.writeHead(200, { 'content-type': 'application/json' })
    if (req.url === '/job-create') return res.end('{"upstreamId":"fixture-image-job","state":"running"}')
    if (req.url === '/job-cancel') { cancelled++; return res.end('{"state":"cancelled"}') }
    res.end(JSON.stringify({ state: ++polls >= 2 ? 'succeeded' : 'running' }))
  })
  const nativeCandidate = fixture(space, upstream.origin), artifactDigest = nativeCandidate.snapshot.packages[0].artifactDigest
  // These non-chat endpoints must be approved just like the chat fixture.
  // Keep the production profile fence intact for operation and resource calls.
  for (const [name, endpoint, method] of [['create', '/job-create', 'POST'], ['get', '/job-get', 'GET'], ['cancel', '/job-cancel', 'POST'], ['bytes', '/image-bytes', 'GET']]) {
    nativeCandidate.trustedProviders[0].requestProfiles[`fixture-provider.image-${name}`] = {
      origin: upstream.origin, path: endpoint, method,
      credentialBindings: name === 'bytes' ? [] : [{ target: 'header', name: 'authorization', secret: 'access', prefix: 'Bearer ' }],
    }
  }
  const jsonPlan = (ctx, endpoint, input) => ({ requestId: 'fixture-media-request', transport: 'http', url: upstream.origin + endpoint, method: input ? 'POST' : 'GET', ...(input ? { body: input } : {}), credentialRef: ctx.credentialRef })
  nativeCandidate.trustedOperations = [{ ...scope, artifactDigest, kinds: ['image'], async: true, adapter: {
    create: async (request, ctx) => { const data = await ctx.requestJson(jsonPlan(ctx, '/job-create', request.input)); return { state: data.state, upstreamJobId: data.upstreamId, progress: 0.1 } },
    get: async (_handle, ctx) => {
      assert.equal(ctx.upstreamJobId, 'fixture-image-job')
      const data = await ctx.requestJson(jsonPlan(ctx, '/job-get'))
      if (data.state !== 'succeeded') return { state: 'running', progress: 0.5 }
      const resource = await ctx.download({ plan: { requestId: 'fixture-media-bytes', transport: 'binary', url: upstream.origin + '/image-bytes', method: 'GET' }, mimeType: 'image/png', byteLength: png.length, expectedSha256: (await import('node:crypto')).createHash('sha256').update(png).digest('hex') })
      return { state: 'succeeded', progress: 1, output: { format: 'png' }, resources: [resource] }
    },
    cancel: async (_handle, ctx) => ctx.requestJson(jsonPlan(ctx, '/job-cancel', { id: ctx.upstreamJobId })),
  } }]
  nativeCandidate.trustedMcp = { authenticate: async () => activeRef ? { principal: 'fixture-local-owner', scope: { packageIds: [scope.packageId], permissions: ['tools.execute', 'resources', 'operations'], accountRef: activeRef } } : null }
  const service = await startStandalone({ dataDir: path.join(space.root, 'host-data'), port: 0, refresh: false, logger: quiet, nativeCandidate })
  space.cleanup(() => service.close())
  const prefix = service.url + '/api/management', keys = JSON.parse(fs.readFileSync(service.keyFile))
  const session = await fetch(prefix + '/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: keys.managementKey }) })
  assert.equal(session.status, 200)
  const cookie = session.headers.get('set-cookie').split(';')[0]
  const rpc = (method, params) => fetch(prefix + '/native/rpc', { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ ...scope, method, params }) })
  const login = await (await rpc('auth.begin', { methodId: 'api-key', input: { key: secret } })).json(); activeRef = login.accountRef
  assert.ok(activeRef)
  const created = await (await rpc('operations.create', { request: { requestId: 'fixture-image', kind: 'image', accountRef: activeRef, input: { prompt: 'explicit fixture' } } })).json()
  assert.equal(created.state, 'running'); assert.equal(created.kind, 'image'); assert.equal(created.upstreamJobId, undefined)
  const forged = { ...activeRef, accountId: 'different-account' }
  assert.equal((await rpc('operations.get', { jobId: created.jobId, accountRef: forged })).status, 403)
  const watch = await rpc('operations.watch', { jobId: created.jobId, accountRef: activeRef })
  assert.equal(watch.status, 200)
  let watchText
  try { watchText = await watch.text() }
  catch (error) {
    const diagnostic = await (await fetch(prefix + '/native/status', { headers: { cookie } })).json()
    throw new Error(`Candidate media watch failed: ${JSON.stringify(diagnostic.failures)}`, { cause: error })
  }
  const handles = watchText.trim().split('\n').map(JSON.parse)
  assert.equal(handles.at(-1).state, 'succeeded')
  const result = await (await rpc('operations.result', { jobId: created.jobId, accountRef: activeRef })).json()
  assert.equal(result.kind, 'image'); assert.equal(result.resources.length, 1); assert.equal(downloads, 1)
  const ref = result.resources[0]
  assert.equal(ref.download.kind, 'host'); assert.ok(!JSON.stringify(result).includes(secret))
  const binary = await rpc('resources.read', { id: ref.id, accountRef: activeRef })
  assert.equal(binary.status, 200); assert.equal(binary.headers.get('content-type'), 'image/png'); assert.equal(binary.headers.get('content-length'), null)
  assert.deepEqual(Buffer.from(await binary.arrayBuffer()), png)
  assert.equal((await rpc('resources.read', { id: ref.id, accountRef: forged })).status, 403)
  let mcpSession, mcpVersion
  const mcp = async message => {
    const response = await fetch(prefix + '/native/mcp', { method: 'POST', headers: { cookie, 'content-type': 'application/json', accept: 'application/json, text/event-stream', ...(mcpSession ? { 'mcp-session-id': mcpSession, 'mcp-protocol-version': mcpVersion } : {}) }, body: JSON.stringify(message) })
    const body = response.status === 202 ? null : await response.json()
    return { response, body }
  }
  const initialized = await mcp({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', clientInfo: { name: 'F25 fixture client', version: '1.0.0' }, capabilities: {} } })
  assert.equal(initialized.response.status, 200); mcpSession = initialized.response.headers.get('mcp-session-id'); mcpVersion = initialized.body.result.protocolVersion
  assert.equal((await mcp({ jsonrpc: '2.0', method: 'notifications/initialized' })).response.status, 202)
  const listed = await mcp({ jsonrpc: '2.0', id: 2, method: 'tools/list' })
  assert.equal(listed.body.result.tools[0].name, 'fixture-candidate/add')
  const tool = await mcp({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'fixture-candidate/add', arguments: { a: 5, b: 7 } } })
  assert.equal(tool.body.result.isError, false); assert.deepEqual(JSON.parse(tool.body.result.content[0].text), { sum: 12 })
  const resources = await mcp({ jsonrpc: '2.0', id: 4, method: 'resources/list' })
  assert.equal(resources.body.result.resources[0].uri, `ofm-resource://${ref.id}`)
  const resourceRead = await mcp({ jsonrpc: '2.0', id: 5, method: 'resources/read', params: { uri: `ofm-resource://${ref.id}` } })
  assert.deepEqual(Buffer.from(resourceRead.body.result.contents[0].blob, 'base64'), png)
  const second = await (await rpc('operations.create', { request: { requestId: 'fixture-cancel-image', kind: 'image', accountRef: activeRef, input: {} } })).json()
  assert.equal((await (await rpc('operations.cancel', { jobId: second.jobId, accountRef: activeRef })).json()).state, 'cancelled'); assert.equal(cancelled, 1)
  const accounts = await (await rpc('accounts.list', {})).json()
  assert.equal((await rpc('accounts.update', { accountRef: activeRef, patch: { expectedRevision: accounts[0].revision, enabled: false } })).status, 200)
  assert.equal((await rpc('resources.read', { id: ref.id, accountRef: activeRef })).status, 403)
  assert.equal((await mcp({ jsonrpc: '2.0', id: 6, method: 'tools/list' })).response.status, 401)
  assert.equal((await rpc('resources.remove', { id: ref.id, accountRef: activeRef })).status, 200)
})

test('candidate refuses a prepared request when no signed host profile matches its endpoint', { timeout: 60000 }, async t => {
  const space = workspace(t), upstream = await server(space, (_req, res) => { res.writeHead(200); res.end('{}') })
  const options = fixture(space, upstream.origin), directory = path.join(space.root, 'profile-data')
  delete options.trustedProviders[0].requestProfiles['fixture-provider.chat']
  prepareCandidateDirectory(directory, options)
  const extensions = createExtensionRuntime({ dataDir: directory, hostVersion: '2.9.1', nativeHost: CANDIDATE_CAPABILITIES, nativeSnapshot: options.snapshot })
  space.cleanup(() => extensions.dispose())
  const candidate = await openCandidateHost({ directory, options, extensions, ready: extensions.init(), hostVersion: '2.9.1' })
  space.cleanup(() => candidate.close())
  const login = await candidate.dispatch({ ...scope, method: 'auth.begin', params: { methodId: 'api-key', input: { key: secret } } })
  await assert.rejects(candidate.dispatch({ ...scope, method: 'request.execute', params: { request: envelope(login.accountRef) } }), { code: 'CANDIDATE_ENDPOINT_PROFILE_MISMATCH' })
})

test('candidate binds bounded HTTP diagnostics to the selected trusted profile and hides upstream text', { timeout: 60000 }, async t => {
  const space = workspace(t), echoedSecret = 'fixture-upstream-echo-secret-9d8c'
  let calls = 0
  const upstream = await server(space, (req, res) => {
    calls++; req.resume()
    res.writeHead(403, { 'content-type': 'application/problem+json' })
    res.end(JSON.stringify({ code: 810000, message: `quota exhausted ${echoedSecret}` }))
  })
  const options = fixture(space, upstream.origin), registration = options.trustedProviders[0], diagnostics = []
  registration.requestProfiles['fixture-provider.chat'].responsePolicy = 'trusted-json-error-classifier'
  registration.services.onHttpFailure = input => {
    diagnostics.push(input)
    return { code: 'FIXTURE_QUOTA_EXHAUSTED', status: 429, kind: 'quota', retryable: false }
  }
  const directory = path.join(space.root, 'classified-data')
  prepareCandidateDirectory(directory, options)
  const extensions = createExtensionRuntime({ dataDir: directory, hostVersion: '2.9.1', nativeHost: CANDIDATE_CAPABILITIES, nativeSnapshot: options.snapshot })
  space.cleanup(() => extensions.dispose())
  const candidate = await openCandidateHost({ directory, options, extensions, ready: extensions.init(), hostVersion: '2.9.1' })
  space.cleanup(() => candidate.close())
  const login = await candidate.dispatch({ ...scope, method: 'auth.begin', params: { methodId: 'api-key', input: { key: secret } } })
  const events = []
  for await (const event of await candidate.dispatch({ ...scope, method: 'request.execute', params: { request: envelope(login.accountRef) } })) events.push(event)
  assert.equal(calls, 1)
  assert.equal(diagnostics.length, 1)
  assert.deepEqual({ endpointId: diagnostics[0].endpointId, status: diagnostics[0].status, diagnostic: diagnostics[0].diagnostic }, {
    endpointId: 'fixture-provider.chat', status: 403, diagnostic: { code: 810000, message: `quota exhausted ${echoedSecret}` },
  })
  assert.equal(events.at(-1).type, 'error')
  assert.equal(events.at(-1).error.code, 'FIXTURE_QUOTA_EXHAUSTED')
  assert.equal(JSON.stringify(events).includes(echoedSecret), false)
  assert.equal(JSON.stringify(events).includes(secret), false)
})
