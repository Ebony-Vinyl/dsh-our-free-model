import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { EventEmitter } from 'node:events'
import { createProductionAuthPorts } from '../production-auth.mjs'
import { authorizeBrowserSession, browserTokenValid, loopbackDebuggerAllowed } from '../production-browser.mjs'
import { contractError, safeError } from '../auth/errors.mjs'
import { removeSync } from '../../safe-remove.mjs'

test('manual bootstrap redirects expose only private cookies and location without following the target', async t => {
  let requests = 0
  const server = http.createServer((_req, res) => { requests++; res.writeHead(302, { location: 'https://unapproved.example/next?serviceToken=private-token', 'set-cookie': ['serviceToken=private-token; HttpOnly; Secure'] }); res.end('redirect') })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  const origin = `http://127.0.0.1:${server.address().port}`, profile = { origin, path: '/login', method: 'GET', queryValues: { serviceParam: '', serviceToken: 'private-selected-token' }, privateQuery: true, redirectMode: 'manual', acceptedStatuses: [302] }
  const ports = createProductionAuthPorts({ packageId: 'manual-fixture', manifest: { permissions: { network: [origin] }, contributes: { providers: [{ id: 'manual-fixture' }] } }, host: () => ({ requestProfiles: { login: profile } }), environment: {} })
  t.after(() => ports.close())
  const value = await ports.bootstrapText({ endpointId: 'login' })
  assert.equal(value.status, 302); assert.equal(value.text, 'redirect'); assert.deepEqual(value.headers['set-cookie'], ['serviceToken=private-token; HttpOnly; Secure'])
  assert.equal(value.headers.location, 'https://unapproved.example/next?serviceToken=private-token'); assert.equal(requests, 1)
  profile.redirectMode = undefined
  await assert.rejects(ports.bootstrapText({ endpointId: 'login' }), { code: 'NATIVE_AUTH_PROFILE_INVALID' })
})

test('manual bootstrap reads a front-end header block larger than the HTTP parser default', async t => {
  // gemini.google.com answers with 20–30 KiB of Content-Security-Policy. The 16 KiB
  // parser default aborted the import before the cookie could be validated (#1264).
  const policy = "script-src 'self' ".repeat(1400)
  const server = http.createServer((_req, res) => { res.setHeader('content-security-policy', policy); res.end('<html>ok</html>') })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  const origin = `http://127.0.0.1:${server.address().port}`
  const ports = createProductionAuthPorts({ packageId: 'bootstrap-header', manifest: { permissions: { network: [origin] }, contributes: { providers: [{ id: 'bootstrap-header' }] } }, host: () => ({ requestProfiles: { page: { origin, path: '/app', method: 'GET' } } }), environment: {} })
  t.after(() => ports.close())
  const value = await ports.bootstrapText({ endpointId: 'page' })
  assert.equal(value.status, 200); assert.equal(value.text, '<html>ok</html>')
})

test('oversized response headers keep a fixed diagnostic through the adapter error boundary', async t => {
  const server = http.createServer((_req, res) => {
    res.setHeader('content-security-policy', 'private-fixture'.repeat(20_000))
    res.end('private-fixture')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  const origin = `http://127.0.0.1:${server.address().port}`
  const ports = createProductionAuthPorts({
    packageId: 'bootstrap-header', environment: {},
    manifest: { permissions: { network: [origin] }, contributes: { providers: [{ id: 'bootstrap-header' }] } },
    host: () => ({ requestProfiles: { page: { origin, path: '/app', method: 'GET' } } }),
  })
  t.after(() => ports.close())
  await assert.rejects(ports.bootstrapText({ endpointId: 'page' }), error => {
    const diagnostic = contractError(safeError(error).code)
    assert.equal(diagnostic.code, 'AUTH_RESPONSE_HEADERS_TOO_LARGE')
    assert.equal(diagnostic.retryable, false)
    assert.doesNotMatch(JSON.stringify(diagnostic), /private-fixture/)
    return true
  })
})

test('POST callbacks accept only declared JSON or form bodies with trusted origin and single-use correlation', async t => {
  const origin = 'https://studio.example', state = 's'.repeat(32)
  for (const bodyEncoding of ['json', 'form']) {
    let navigateUri
    const encode = value => bodyEncoding === 'json' ? JSON.stringify(value) : new URLSearchParams(value).toString()
    const contentType = bodyEncoding === 'json' ? 'application/json' : 'application/x-www-form-urlencoded'
    const post = (body, extra = {}) => fetch(navigateUri, { method: 'POST', headers: { origin, 'content-type': contentType, ...extra }, body })
    const ports = createProductionAuthPorts({ packageId: 'post-callback', manifest: { permissions: { network: [origin] } }, host: () => ({}), browser: async () => {
      const preflight = await fetch(navigateUri, { method: 'OPTIONS', headers: { origin, 'access-control-request-method': 'POST', 'access-control-request-headers': 'content-type' } })
      assert.equal(preflight.status, 204); assert.equal(preflight.headers.get('access-control-allow-origin'), origin)
      assert.equal((await post(encode({ state, apiKey: 'secret-key' }), { origin: 'https://untrusted.example' })).status, 403)
      assert.equal((await post(encode({ state, apiKey: 'secret-key' }), { 'content-type': 'text/plain' })).status, 400)
      assert.equal((await post(encode({ state: 'wrong', apiKey: 'secret-key' }))).status, 400)
      assert.equal((await post(bodyEncoding === 'json' ? '{"state":12}' : `state=${state}&state=${state}`)).status, 400)
      const accepted = await post(encode({ state, error: 'access_denied' }))
      assert.equal(accepted.status, 200); assert.deepEqual(await accepted.json(), { success: true })
      assert.equal(accepted.headers.get('access-control-allow-origin'), origin)
      return true
    } })
    t.after(() => ports.close())
    const flow = { transactionId: bodyEncoding, flowId: 'post-flow', callbackPath: '/callback', callbackMethod: 'POST', bodyEncoding, allowedOrigins: [origin], responseMode: 'json', responseFields: ['state', 'apiKey', 'error'], requiredFields: ['state'], correlation: { field: 'state', value: state } }
    for (const allowedOrigins of [[], ['http://studio.example'], [`${origin}/path`], ['https://unlisted.example']]) {
      await assert.rejects(ports.prepareLoopback({ ...flow, allowedOrigins }), { code: 'NATIVE_AUTH_CALLBACK_INVALID' })
    }
    ;({ navigateUri } = await ports.prepareLoopback(flow))
    assert.equal((await post(encode({ state, apiKey: 'premature' }))).status, 400)
    const result = await ports.authorizeLoopback({ ...flow, navigateUri, authorizationUrl: origin + '/authorize', expectedState: state })
    assert.deepEqual(result, { state, error: 'access_denied' })
    await assert.rejects(post(encode({ state, apiKey: 'replay' })))
    await ports.close()
  }
})

test('provider proof callbacks at the root remain pending until trusted verification succeeds', async t => {
  let navigateUri, verified = 0
  const manifest = { permissions: { network: ['https://login.example'] }, contributes: { providers: [{ id: 'proof' }] } }
  const ports = createProductionAuthPorts({ packageId: 'proof', manifest, host: () => ({}), browser: async () => {
    assert.equal((await fetch(`${navigateUri}?user_id=user&access_token=bad`)).status, 400)
    assert.equal((await fetch(`${navigateUri}?user_id=user&access_token=throw`)).status, 400)
    assert.equal((await fetch(`${navigateUri}?user_id=user&access_token=good&access_token=other`)).status, 400)
    assert.equal((await fetch(`${navigateUri}?user_id=user&access_token=good`)).status, 200)
    return true
  } })
  t.after(() => ports.close())
  const flow = { transactionId: 'proof-transaction', flowId: 'proof-flow', callbackPath: '/', responseFields: ['user_id', 'access_token'] }
  await assert.rejects(ports.prepareLoopback({ ...flow, correlation: { providerProof: true } }), { code: 'NATIVE_AUTH_CALLBACK_CORRELATION_REQUIRED' })
  ;({ navigateUri } = await ports.prepareLoopback({ ...flow, correlation: { providerProof: true, verify: async values => { verified++; if (values.access_token === 'throw') throw Error('private-invalid-proof'); return values.access_token === 'good' } } }))
  assert.deepEqual(await ports.authorizeLoopback({ ...flow, navigateUri, authorizationUrl: 'https://login.example/authorize' }), { user_id: 'user', access_token: 'good' })
  assert.equal(verified, 3)
  await assert.rejects(fetch(navigateUri))
})

test('private bootstrap accepts business error JSON only through a trusted endpoint status declaration', async t => {
  const server = http.createServer((_req, res) => { res.writeHead(400, { 'content-type': 'application/json' }); res.end('{"error":"authorization_pending","private":"private-device-response"}') })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  const origin = `http://127.0.0.1:${server.address().port}`, profile = { origin, path: '/device/poll', method: 'POST' }
  const ports = createProductionAuthPorts({ packageId: 'device-test', manifest: { permissions: { network: [origin] }, contributes: { providers: [{ id: 'device-test' }] } }, host: () => ({ requestProfiles: { poll: profile } }), environment: {} })
  t.after(() => ports.close())
  await assert.rejects(ports.bootstrapJson({ endpointId: 'poll', body: {}, acceptedStatuses: [400] }), { code: 'HTTP_STATUS' })
  profile.acceptedStatuses = [200, 400]
  assert.deepEqual(await ports.bootstrapJson({ endpointId: 'poll', body: {} }), { error: 'authorization_pending', private: 'private-device-response' })
  profile.responseEnvelope = true
  assert.equal((await ports.bootstrapJson({ endpointId: 'poll', body: {} })).status, 400)
  profile.acceptedStatuses = [302]
  await assert.rejects(ports.bootstrapJson({ endpointId: 'poll' }), { code: 'NATIVE_AUTH_PROFILE_INVALID' })
})

async function fixture(t) {
  const seen = []
  const server = http.createServer(async (req, res) => {
    let body = ''; for await (const bytes of req) body += bytes
    seen.push({ url: req.url, headers: req.headers, body })
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ token: 'private-old-token', ok: true }))
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const origin = `http://127.0.0.1:${server.address().port}`
  const manifest = { permissions: { network: [origin] }, contributes: { providers: [{ id: 'sample' }] } }
  const binding = { target: 'header', name: 'authorization', secret: 'accessToken', prefix: 'Bearer ' }
  const host = { requestProfiles: { login: { origin, path: '/login', method: 'POST', queryKeys: ['provider'], credentialBindings: [binding] } } }
  const ports = createProductionAuthPorts({ packageId: 'sample', manifest, host: () => host, environment: {} })
  t.after(() => ports.close())
  return { ports, seen, origin, host, manifest }
}

function browserFixture({ origin = 'https://login.example', token = 'private-browser-token', port = 45123, versionPort = port, targetPort = port, exitBeforeList = false, failRemove = false } = {}) {
  const events = []
  let directory = ''
  let child
  let exitEmitted = false
  let removeAttempts = 0
  const finishExit = () => {
    if (exitEmitted) return
    exitEmitted = true
    events.push('exit')
    child?.emit('exit', 0)
  }
  const spawnImpl = (_command, args) => {
    directory = args.find(value => value.startsWith('--user-data-dir=')).slice('--user-data-dir='.length)
    fs.writeFileSync(path.join(directory, 'DevToolsActivePort'), `${port}\n/devtools/browser/probe\n`)
    child = new EventEmitter()
    child.pid = 4242
    child.kill = () => { events.push('kill'); queueMicrotask(finishExit); return true }
    events.push('spawn')
    return child
  }
  const fetchImpl = async url => {
    const pathname = new URL(url).pathname
    events.push(`fetch:${pathname}`)
    if (pathname === '/json/version') {
      return { json: async () => ({ webSocketDebuggerUrl: `ws://127.0.0.1:${versionPort}/devtools/browser/probe` }) }
    }
    if (pathname === '/json/list') {
      if (exitBeforeList) {
        finishExit()
        throw new Error('private transport detail')
      }
      return { json: async () => [{ type: 'page', url: `${origin}/login`, webSocketDebuggerUrl: `ws://127.0.0.1:${targetPort}/devtools/page/1` }] }
    }
    throw new Error('unexpected debugger path')
  }
  const connectImpl = async (url, _signal, expectedPort) => {
    assert.equal(expectedPort, port)
    assert.equal(loopbackDebuggerAllowed(url, port), true)
    events.push(`connect:${url.includes('/browser/') ? 'browser' : 'page'}`)
    return {
      async send(method) {
        if (method === 'Browser.close') {
          events.push('browser-close')
          queueMicrotask(finishExit)
          return {}
        }
        assert.equal(method, 'Runtime.evaluate')
        events.push('evaluate')
        return { result: { value: token } }
      },
      close() { events.push('connection-close') },
    }
  }
  const removeImpl = async (target, options) => {
    removeAttempts += 1
    events.push('remove')
    if (failRemove) throw new Error(`private cleanup path ${target}`)
    removeSync(target, options)
  }
  return {
    input: { url: `${origin}/login`, allowedOrigins: [origin], token: { storage: 'localStorage', key: 'token' }, timeoutMs: 5000 },
    options: { executable: process.execPath, spawnImpl, fetchImpl, connectImpl, removeImpl },
    events,
    get directory() { return directory },
    get child() { return child },
    get removeAttempts() { return removeAttempts },
  }
}

test('private bootstrap uses declared endpoint and credential binding without redacting auth response', async t => {
  const { ports, seen } = await fixture(t)
  const value = await ports.bootstrapJson({ endpointId: 'login', query: { provider: 'test' }, body: { code: 'one-use' } }, { credential: { secrets: { accessToken: 'private-old-token' } } })
  assert.equal(value.token, 'private-old-token')
  assert.equal(seen[0].url, '/login?provider=test')
  assert.equal(seen[0].headers.authorization, 'Bearer private-old-token')
  assert.equal(JSON.parse(seen[0].body).code, 'one-use')
})

test('bootstrap rejects URL, query and credential substitution before network', async t => {
  const { ports, seen } = await fixture(t)
  await assert.rejects(ports.bootstrapJson({ endpointId: 'missing' }), { code: 'NATIVE_AUTH_ENDPOINT_DENIED' })
  await assert.rejects(ports.bootstrapJson({ endpointId: 'login', url: 'https://attacker.invalid/login' }), { code: 'NATIVE_AUTH_ENDPOINT_DENIED' })
  await assert.rejects(ports.bootstrapJson({ endpointId: 'login', query: { redirect: 'https://attacker.invalid' } }), { code: 'NATIVE_AUTH_QUERY_DENIED' })
  await assert.rejects(ports.bootstrapJson({ endpointId: 'login' }, { credentialBindings: [] }), { code: 'NATIVE_AUTH_CREDENTIAL_BINDING_DENIED' })
  assert.equal(seen.length, 0)
})

test('loopback listener validates state and closes after a valid callback', async t => {
  const { manifest } = await fixture(t)
  let navigateUri
  const state = 'a'.repeat(32)
  const ports = createProductionAuthPorts({ packageId: 'sample', manifest, host: () => ({}), browser: async () => {
    const wrong = await fetch(`${navigateUri}?state=wrong&code=no`)
    assert.equal(wrong.status, 400)
    const valid = await fetch(`${navigateUri}?state=${state}&code=accepted`)
    assert.equal(valid.status, 200)
    return true
  } })
  t.after(() => ports.close())
  const flow = { flowId: 'flow', transactionId: 'txn', callbackPorts: [0], callbackPath: '/auth/callback' }
  ;({ navigateUri } = await ports.prepareLoopback(flow))
  assert.equal(new URL(navigateUri).hostname, '127.0.0.1')
  const result = await ports.authorizeLoopback({ ...flow, navigateUri, authorizationUrl: `https://login.example/authorize?state=${state}`, expectedState: state })
  assert.deepEqual(result, { code: 'accepted', state })
  await assert.rejects(fetch(navigateUri))
})

test('dynamic bootstrap paths accept only a declared single segment', async t => {
  const { ports, host, origin, seen } = await fixture(t)
  host.requestProfiles.poll = { origin, path: '/poll/{flowId}', method: 'GET', pathParams: { flowId: { pattern: '^[A-Za-z0-9_-]{1,256}$' } } }
  await ports.bootstrapJson({ endpointId: 'poll', pathParams: { flowId: 'safe-flow' } })
  assert.equal(seen[0].url, '/poll/safe-flow')
  await assert.rejects(ports.bootstrapJson({ endpointId: 'poll', pathParams: { flowId: '../login' } }), { code: 'NATIVE_AUTH_PATH_DENIED' })
  await assert.rejects(ports.bootstrapJson({ endpointId: 'poll', pathParams: { flowId: '%2Flogin' } }), { code: 'NATIVE_AUTH_PATH_DENIED' })
  await assert.rejects(async () => ports.withCredential({ packageId: 'other', providerId: 'sample', accountId: 'x' }, () => {}), { code: 'NATIVE_AUTH_CREDENTIAL_SCOPE_DENIED' })
  assert.equal(seen.length, 1)
})

test('isolated browser authorization is scoped, private and cancelled with the host', async t => {
  const origin = 'https://login.example'
  const manifest = { permissions: { network: [origin] }, contributes: { providers: [{ id: 'sample' }] } }
  const calls = []
  const ports = createProductionAuthPorts({ packageId: 'sample', manifest, host: () => ({}), browserExecutable: '/trusted/browser', browserSession: async (input, options) => {
    calls.push({ input, options })
    if (calls.length === 1) return { token: 'private-browser-token' }
    return new Promise((resolve, reject) => options.signal.addEventListener('abort', () => reject(Object.assign(new Error('CANCELLED'), { code: 'CANCELLED' })), { once: true }))
  } })
  t.after(() => ports.close())
  const input = { packageId: 'sample', transactionId: 'txn', nonce: 'n'.repeat(32), url: `${origin}/login`, allowedOrigins: [origin], isolatedProfile: true, token: { storage: 'localStorage', key: 'token' }, timeoutMs: 10000 }
  for (const patch of [
    { packageId: 'other' },
    { url: 'https://denied.example/login' },
    { url: 'http://login.example/login' },
    { allowedOrigins: ['https://denied.example'] },
    { allowedOrigins: [origin, origin] },
    { allowedOrigins: ['http://login.example'] },
    { isolatedProfile: false },
    { token: { storage: 'cookies', key: 'token' } },
    { token: { storage: 'localStorage', key: 'bad\nkey' } },
    { url: `${origin}/login`, allowedOrigins: [origin + '/path'] },
    { timeoutMs: -1 },
  ]) {
    await assert.rejects(ports.authorizeBrowser({ ...input, ...patch }), { code: 'NATIVE_AUTH_BROWSER_SCOPE_DENIED' })
  }
  assert.equal(calls.length, 0)
  assert.deepEqual(await ports.authorizeBrowser(input), { token: 'private-browser-token' })
  assert.equal(calls[0].options.executable, '/trusted/browser')
  const waiting = ports.authorizeBrowser(input)
  await ports.close()
  await assert.rejects(waiting, { code: 'CANCELLED' })
  assert.equal(calls[1].options.signal.aborted, true)
  await assert.rejects(ports.authorizeBrowser(input), { code: 'NATIVE_AUTH_CLOSED' })
})

test('authorizeBrowser rejects invalid browser tokens without echoing their values', async () => {
  const origin = 'https://login.example'
  const manifest = { permissions: { network: [origin] }, contributes: { providers: [{ id: 'sample' }] } }
  const input = { packageId: 'sample', transactionId: 'txn', nonce: 'n'.repeat(32), url: `${origin}/login`, allowedOrigins: [origin], isolatedProfile: true, token: { storage: 'localStorage', key: 'token' }, timeoutMs: 10000 }
  for (const token of ['x'.repeat(65537), 'private\nsecret', '   ', 42, null]) {
    const ports = createProductionAuthPorts({ packageId: 'sample', manifest, host: () => ({}), browserSession: async () => ({ token }) })
    await assert.rejects(ports.authorizeBrowser(input), error => {
      assert.equal(error.code, 'NATIVE_AUTH_BROWSER_INVALID_RESULT')
      assert.doesNotMatch(String(error.message), /private|x{20}/)
      return true
    })
    await ports.close()
  }
})

test('browser token and loopback debugger constraints reject unsafe values', () => {
  assert.equal(browserTokenValid('private-token'), true)
  assert.equal(browserTokenValid('x'.repeat(65536)), true)
  assert.equal(browserTokenValid('x'.repeat(65537)), false)
  assert.equal(browserTokenValid('private\nsecret'), false)
  assert.equal(browserTokenValid('   '), false)
  assert.equal(browserTokenValid(42), false)
  assert.equal(loopbackDebuggerAllowed('ws://127.0.0.1:45123/devtools/browser/probe', 45123), true)
  assert.equal(loopbackDebuggerAllowed('ws://127.0.0.1:45124/devtools/browser/probe', 45123), false)
  assert.equal(loopbackDebuggerAllowed('ws://localhost:45123/devtools/browser/probe', 45123), false)
  assert.equal(loopbackDebuggerAllowed('ws://[::1]:45123/devtools/browser/probe', 45123), false)
  assert.equal(loopbackDebuggerAllowed('http://127.0.0.1:45123/devtools/browser/probe', 45123), false)
  assert.equal(loopbackDebuggerAllowed('ws://user:secret@127.0.0.1:45123/devtools/browser/probe', 45123), false)
})

test('isolated browser authorization waits for browser exit before removing the captured-token profile', async t => {
  const fx = browserFixture()
  t.after(() => { if (fx.directory && fs.existsSync(fx.directory)) removeSync(fx.directory, { recursive: true, force: true }) })
  assert.deepEqual(await authorizeBrowserSession(fx.input, fx.options), { token: 'private-browser-token' })
  assert.equal(fs.existsSync(fx.directory), false)
  assert.equal(fx.events.includes('kill'), false)
  assert.ok(fx.events.indexOf('exit') >= 0 && fx.events.indexOf('exit') < fx.events.indexOf('remove'))
})

test('browser authorization rejects a debugger URL on another loopback port and cleans up', async t => {
  const fx = browserFixture({ versionPort: 45124 })
  t.after(() => { if (fx.directory && fs.existsSync(fx.directory)) removeSync(fx.directory, { recursive: true, force: true }) })
  await assert.rejects(authorizeBrowserSession(fx.input, fx.options), { code: 'NATIVE_AUTH_BROWSER_DEBUGGER_DENIED' })
  assert.equal(fx.events.some(event => event.startsWith('connect:')), false)
  assert.equal(fs.existsSync(fx.directory), false)
  assert.ok(fx.events.indexOf('kill') >= 0 && fx.events.indexOf('kill') < fx.events.indexOf('remove'))
})

test('browser authorization maps an exit during target discovery to CLOSED and cleans up', async t => {
  const fx = browserFixture({ exitBeforeList: true })
  t.after(() => { if (fx.directory && fs.existsSync(fx.directory)) removeSync(fx.directory, { recursive: true, force: true }) })
  await assert.rejects(authorizeBrowserSession(fx.input, fx.options), error => {
    assert.equal(error.code, 'NATIVE_AUTH_BROWSER_CLOSED')
    assert.doesNotMatch(String(error.message), /private transport detail/)
    return true
  })
  assert.equal(fs.existsSync(fx.directory), false)
})

test('browser authorization fails closed when captured-token profile cleanup keeps failing', async t => {
  const fx = browserFixture({ failRemove: true })
  t.after(() => { if (fx.directory && fs.existsSync(fx.directory)) removeSync(fx.directory, { recursive: true, force: true }) })
  await assert.rejects(authorizeBrowserSession(fx.input, fx.options), error => {
    assert.equal(error.code, 'NATIVE_AUTH_BROWSER_CLEANUP_FAILED')
    assert.equal(error.message, 'NATIVE_AUTH_BROWSER_CLEANUP_FAILED')
    assert.doesNotMatch(String(error.message), /private-browser-token|private cleanup path/)
    return true
  })
  assert.equal(fx.removeAttempts, 3)
  assert.equal(fs.existsSync(fx.directory), true)
})

test('browser profile cleanup stays on the Windows-safe removal path', () => {
  const source = fs.readFileSync(new URL('../production-browser.mjs', import.meta.url), 'utf8')
  assert.match(source, /import \{ removeSync \} from '\.\.\/safe-remove\.mjs'/)
  assert.doesNotMatch(source, /\bfs\.rm(?:Sync)?\s*\(/)
  assert.match(source, /NATIVE_AUTH_BROWSER_CLEANUP_FAILED/)
})

test('private account refresh delegates only the owning package and provider', async () => {
  const calls = []
  const ports = createProductionAuthPorts({ packageId: 'sample', manifest: { contributes: { providers: [{ id: 'sample' }] } }, host: () => ({}), refreshAccount: async (...args) => { calls.push(args); return { revision: 2 } } })
  const ref = { packageId: 'sample', providerId: 'sample', accountId: 'account' }
  assert.deepEqual(await ports.refreshAccount(ref, { expectedRevision: 1 }), { revision: 2 })
  assert.equal(calls[0][1].expectedRevision, 1)
  await assert.rejects(async () => ports.refreshAccount({ ...ref, packageId: 'other' }), { code: 'NATIVE_AUTH_CREDENTIAL_SCOPE_DENIED' })
  await assert.rejects(async () => ports.refreshAccount({ ...ref, providerId: 'other' }), { code: 'NATIVE_AUTH_CREDENTIAL_SCOPE_DENIED' })
  assert.equal(calls.length, 1)
  await ports.close()
})

test('bootstrap refuses redirects rather than forwarding a private authentication request', async t => {
  const { ports, host, origin, seen } = await fixture(t)
  const server = http.createServer((req, res) => { res.writeHead(307, { location: `${origin}/login` }); res.end() })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const redirectOrigin = `http://127.0.0.1:${server.address().port}`
  host.requestProfiles.redirect = { origin: redirectOrigin, path: '/', method: 'GET' }
  const redirectPorts = createProductionAuthPorts({ packageId: 'sample', manifest: { permissions: { network: [origin, redirectOrigin] }, contributes: { providers: [{ id: 'sample' }] } }, host: () => host, environment: {} })
  t.after(() => redirectPorts.close())
  await assert.rejects(redirectPorts.bootstrapJson({ endpointId: 'redirect' }), { code: 'REDIRECT_LIMIT' })
  assert.equal(seen.length, 0)
})

test('closing host aborts pending loopback flow and selected imports require explicit grants', async t => {
  const { ports } = await fixture(t)
  await assert.rejects(ports.atomcodeCli.readSelected({ selection: '../../private' }), { code: 'NATIVE_AUTH_IMPORT_SELECTION_REQUIRED' })
  await ports.prepareLoopback({ flowId: 'flow', transactionId: 'txn', callbackPath: '/auth/callback', callbackPorts: [0] })
  await ports.close()
  await assert.rejects(ports.prepareLoopback({}), { code: 'NATIVE_AUTH_CLOSED' })
})
