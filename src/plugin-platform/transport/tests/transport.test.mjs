import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash, X509Certificate, createHmac } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { createTransport, noProxyMatches, sse, ndjson, TransportError } from '../index.mjs'
import { assertContract } from '../../../../packages/plugin-sdk/src/index.mjs'
import { openAuthAuthority } from '../../auth/index.mjs'

// Every network target/proxy is a real synthetic loopback service. No upstream result.
const cert = fs.readFileSync(new URL('../../../../test-fixtures/transport/loopback-cert.pem', import.meta.url))
const key = fs.readFileSync(new URL('../../../../test-fixtures/transport/loopback-key.pem', import.meta.url))
const accountRef = { packageId: 'fixture-transport', providerId: 'fixture-provider', accountId: 'fixture-account' }
const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
const collect = async source => { const result = []; for await (const value of source) result.push(value); return result }
const bodyText = async body => Buffer.concat(await collect(body)).toString('utf8')
const code = expected => error => { assert.equal(error.code, expected); assert.equal(error.message, expected); return true }
async function until(predicate, timeout = 2000) { const end = Date.now() + timeout; while (!predicate()) { if (Date.now() > end) assert.fail('condition timed out'); await delay(5) } }
async function server(t, handler, secure = false) {
  const instance = secure ? https.createServer({ key, cert }, handler) : http.createServer(handler)
  const sockets = new Set()
  instance.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); socket.on('error', () => {}) })
  instance.on('tlsClientError', () => {})
  await new Promise((resolve, reject) => { instance.once('error', reject); instance.listen(0, '127.0.0.1', resolve) })
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => instance.close(resolve)) })
  return { instance, port: instance.address().port, origin: `${secure ? 'https' : 'http'}://127.0.0.1:${instance.address().port}` }
}
function transport(t, origins, options = {}) {
  const value = createTransport({ allowedOrigins: origins, environment: {}, timeoutMs: 1200, ...options })
  t.after(() => value.shutdown())
  return value
}
const context = (origins, options = {}) => ({ packageId: accountRef.packageId, accountRef, permissions: { network: origins }, ...options })
const plan = (url, options = {}) => ({ requestId: 'fixture-request', transport: 'http', url, method: 'GET', ...options })
const frame = value => `data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`
const named = value => `event: ${value.type}\ndata: ${JSON.stringify(value)}\n\n`
function privatePort(secret = 'synthetic-private-access-token') {
  const state = { entered: 0, exited: 0, controller: null }
  const withCredential = async (ref, fn, options) => {
    assert.deepEqual(ref, accountRef); assert.deepEqual(options.credentialRef, { id: 'credential-1', revision: 3 })
    state.entered++; state.controller = new AbortController()
    const abort = () => state.controller.abort()
    options.signal.addEventListener('abort', abort, { once: true })
    try { return await fn({ accountRef: ref, credentialRef: options.credentialRef, credential: { secrets: { access: secret } }, signal: state.controller.signal }) }
    finally { state.exited++; options.signal.removeEventListener('abort', abort) }
  }
  return { state, withCredential, secret }
}
async function connectProxy(t) {
  let connections = 0, authorities = [], auth = []
  const proxy = await server(t, (_req, res) => { res.writeHead(405); res.end() })
  proxy.instance.on('connect', (req, client, head) => {
    connections++; authorities.push(req.url); auth.push(req.headers['proxy-authorization'])
    const [host, port] = req.url.split(':')
    if (host !== '127.0.0.1') { client.destroy(); return }
    const upstream = net.connect({ host, port: Number(port) }, () => { client.write('HTTP/1.1 200 Connection Established\r\n\r\n'); if (head.length) upstream.write(head); client.pipe(upstream); upstream.pipe(client) })
    client.once('close', () => upstream.destroy()); upstream.once('error', () => client.destroy()); client.once('error', () => upstream.destroy())
  })
  return { ...proxy, count: () => connections, authorities, auth }
}
async function socksProxy(t, { authentication = false, rejectAuthentication = false, domainHost = '127.0.0.1' } = {}) {
  const state = { calls: 0, credentials: [], requests: [] }, sockets = new Set()
  const listener = net.createServer(socket => {
    sockets.add(socket); socket.on('error', () => {}); socket.once('close', () => sockets.delete(socket))
    let buffer = Buffer.alloc(0), phase = 'greeting', upstream
    const feed = data => {
      buffer = Buffer.concat([buffer, data])
      for (;;) {
        if (phase === 'greeting') {
          if (buffer.length < 2 || buffer.length < 2 + buffer[1]) return
          assert.equal(buffer[0], 5); buffer = buffer.subarray(2 + buffer[1]); state.calls++
          // Exactly two response bytes expose any selected-method-as-length bug.
          socket.write(Buffer.from([5, authentication ? 2 : 0])); phase = authentication ? 'authentication' : 'request'
        } else if (phase === 'authentication') {
          if (buffer.length < 2 || buffer.length < 3 + buffer[1]) return
          const end = 3 + buffer[1] + buffer[2 + buffer[1]]
          if (buffer.length < end) return
          state.credentials.push([buffer.subarray(2, 2 + buffer[1]).toString(), buffer.subarray(3 + buffer[1], end).toString()])
          buffer = buffer.subarray(end); socket.write(Buffer.from([1, rejectAuthentication ? 1 : 0]))
          if (rejectAuthentication) { phase = 'rejected'; return }
          phase = 'request'
        } else if (phase === 'request') {
          if (buffer.length < 5) return
          const type = buffer[3], length = type === 1 ? 10 : type === 3 ? 7 + buffer[4] : type === 4 ? 22 : 0
          if (!length) { socket.destroy(); return }
          if (buffer.length < length) return
          const host = type === 1 ? [...buffer.subarray(4, 8)].join('.') : type === 3 ? buffer.subarray(5, 5 + buffer[4]).toString() : '::1'
          const port = buffer.readUInt16BE(length - 2)
          state.requests.push({ host, port, type }); buffer = buffer.subarray(length); phase = 'forward'
          socket.off('data', feed)
          upstream = net.connect({ host: type === 3 ? domainHost : host, port }, () => {
            socket.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 1])); if (buffer.length) upstream.write(buffer)
            socket.pipe(upstream); upstream.pipe(socket)
          })
          upstream.on('error', () => socket.destroy()); socket.once('close', () => upstream.destroy())
          return
        } else return
      }
    }
    socket.on('data', feed)
  })
  await new Promise(resolve => listener.listen(0, '127.0.0.1', resolve))
  t.after(async () => { for (const socket of sockets) socket.destroy(); await new Promise(resolve => listener.close(resolve)) })
  return { state, url: `${authentication ? 'socks5://fixture-user:fixture-password' : 'socks5://'}@127.0.0.1:${listener.address().port}`.replace('socks5://@', 'socks5://') }
}

test('private JSON request uses one authorized layer and emits no synthetic model finish', async t => {
  let calls = 0
  const target = await server(t, (req, res) => { calls++; assert.equal(req.headers.host, `127.0.0.1:${target.port}`); res.end(JSON.stringify({ models: ['fixture'] })) })
  const client = transport(t, [target.origin])
  assert.deepEqual(await client.requestJson(plan(target.origin), context([target.origin])), { models: ['fixture'] })
  const events = await collect(client.execute(plan(target.origin), context([target.origin], { wire: 'json' })))
  events.forEach(event => assertContract('ExecuteEvent', event))
  assert.equal(events.filter(event => event.type === 'finish').length, 0)
  assert.deepEqual(events.find(event => event.type === 'progress').payload.value, { models: ['fixture'] })
  assert.equal(calls, 2)
  await until(() => client.stats().active === 0)
})

test('a verified host origin replacement never expands the package permission intersection', async t => {
  let calls = 0
  const target = await server(t, (_req, res) => { calls++; res.end('{"fixture":true}') })
  const client = transport(t, [])
  await assert.rejects(client.requestJson(plan(target.origin), context([target.origin])), code('ORIGIN_DENIED'))
  client.replaceAllowedOrigins([target.origin])
  await assert.rejects(client.requestJson(plan(target.origin), context([])), code('ORIGIN_DENIED'))
  assert.deepEqual(await client.requestJson(plan(target.origin), context([target.origin])), { fixture: true })
  client.replaceAllowedOrigins([])
  await assert.rejects(client.requestJson(plan(target.origin), context([target.origin])), code('ORIGIN_DENIED'))
  assert.equal(calls, 1)
  assert.throws(() => client.replaceAllowedOrigins(['https://example.test/path']), code('INVALID_ORIGIN'))
})

test('host and package origin intersection denies initial and redirect targets before any forbidden dial', async t => {
  let deniedCalls = 0
  const denied = await server(t, (_req, res) => { deniedCalls++; res.end('{}') })
  const allowed = await server(t, (req, res) => { if (req.url === '/redirect') res.writeHead(302, { location: denied.origin }); res.end('{}') })
  const client = transport(t, [allowed.origin])
  await assert.rejects(client.request(plan(denied.origin), context([allowed.origin, denied.origin])), code('ORIGIN_DENIED'))
  await assert.rejects(client.request(plan(`${allowed.origin}/redirect`), context([allowed.origin, denied.origin])), code('ORIGIN_DENIED'))
  const wide = transport(t, [allowed.origin, denied.origin])
  await assert.rejects(wide.request(plan(denied.origin), context([allowed.origin])), code('ORIGIN_DENIED'))
  assert.equal(deniedCalls, 0)
  await assert.rejects(client.request(plan(`${allowed.origin}/?token=synthetic-never-log`), context([allowed.origin])), code('PRIVATE_QUERY_DENIED'))
  await assert.rejects(client.request(plan(`http://name:synthetic-never-log@127.0.0.1:${allowed.port}`), context([allowed.origin])), code('INVALID_TARGET'))
})

test('authorized redirects are bounded and 303 rewrites POST without replaying its body', async t => {
  const observed = []
  const target = await server(t, async (req, res) => {
    const body = await bodyText(req); observed.push([req.url, req.method, body])
    if (req.url === '/start') res.writeHead(303, { location: '/final' })
    else if (req.url === '/loop') res.writeHead(307, { location: '/loop' })
    res.end(JSON.stringify({ method: req.method, body }))
  })
  const client = transport(t, [target.origin])
  const result = await client.requestJson(plan(`${target.origin}/start`, { method: 'POST', body: { private: 'body' } }), context([target.origin]))
  assert.deepEqual(result, { method: 'GET', body: '' })
  assert.deepEqual(observed.slice(0, 2).map(row => row[1]), ['POST', 'GET'])
  await assert.rejects(client.request(plan(`${target.origin}/loop`), context([target.origin], { maxRedirects: 2 })), code('REDIRECT_LIMIT'))
  assert.equal(observed.filter(row => row[0] === '/loop').length, 3)
})

test('303 drops private binary/body bindings and body headers before the redirected GET', async t => {
  const credential = privatePort(), observed = []
  const target = await server(t, async (req, res) => {
    const body = await bodyText(req)
    observed.push({ method: req.method, path: req.url, body, type: req.headers['content-type'], auth: req.headers.authorization })
    if (req.url === '/start') res.writeHead(303, { location: '/final' })
    res.end('{}')
  })
  const client = transport(t, [target.origin], { withCredential: credential.withCredential })
  const privatePlan = plan(`${target.origin}/start`, { method: 'POST', body: {}, credentialRef: { id: 'credential-1', revision: 3 } })
  const credentialBindings = [{ target: 'header', name: 'authorization', secret: 'access' }, { target: 'body', path: ['private'], secret: 'access' }]
  await client.requestJson(privatePlan, context([target.origin], { credentialBindings }))
  assert.equal(observed[0].body, JSON.stringify({ private: credential.secret }))
  assert.deepEqual(observed[1], { method: 'GET', path: '/final', body: '', type: undefined, auth: credential.secret })
  await client.requestJson(plan(`${target.origin}/start`, { method: 'POST', headers: { 'content-type': 'application/custom' } }), context([target.origin], { bodyBytes: Uint8Array.from([1, 2, 3]) }))
  assert.equal(observed[2].body, '\u0001\u0002\u0003')
  assert.equal(observed[3].body, ''); assert.equal(observed[3].type, undefined)
})

test('redirects use the actual signed URL for relative locations and refuse signed HTTPS downgrades', async t => {
  let unsignedCalls = 0
  const unsigned = await server(t, (_req, res) => { unsignedCalls++; res.end('{}') })
  const paths = []
  const secure = await server(t, (req, res) => {
    paths.push(req.url)
    if (req.url === '/signed/start') res.writeHead(307, { location: 'finish' })
    if (req.url === '/signed/downgrade') res.writeHead(307, { location: unsigned.origin })
    res.end('{"ok":true}')
  }, true)
  const origins = [unsigned.origin, secure.origin]
  const client = transport(t, origins, { signers: { fixture: draft => {
    const url = new URL(draft.url)
    return url.origin === unsigned.origin ? { ...draft, url: `${secure.origin}/signed${url.pathname}` } : draft
  }, downgrade: draft => ({ ...draft, url: unsigned.origin }) } })
  const options = context(origins, { requirements: { signer: 'fixture' }, network: { tls: { ca: cert } } })
  assert.deepEqual(await client.requestJson(plan(`${unsigned.origin}/start`), options), { ok: true })
  assert.deepEqual(paths, ['/signed/start', '/signed/finish'])
  await assert.rejects(client.request(plan(`${unsigned.origin}/downgrade`), options), code('TLS_DOWNGRADE_DENIED'))
  await assert.rejects(client.request(plan(secure.origin), { ...options, requirements: { signer: 'downgrade' } }), code('TLS_DOWNGRADE_DENIED'))
  assert.equal(unsignedCalls, 0)
})

test('private credential lease spans bytes; header/body/query bindings stay host-owned and events redact echoes', async t => {
  const credential = privatePort()
  let observed
  const target = await server(t, async (req, res) => {
    observed = { auth: req.headers.authorization, body: JSON.parse(await bodyText(req)), key: new URL(req.url, 'http://fixture').searchParams.get('key') }
    res.setHeader('content-type', 'text/event-stream')
    res.write(frame({ choices: [{ delta: { content: credential.secret }, finish_reason: null }] }))
    res.end(frame({ choices: [{ delta: {}, finish_reason: 'stop' }] }))
  })
  const client = transport(t, [target.origin], { withCredential: credential.withCredential })
  const input = plan(target.origin, { method: 'POST', transport: 'sse', body: {}, credentialRef: { id: 'credential-1', revision: 3 } })
  const options = context([target.origin], { wire: 'openai-chat', credentialBindings: [{ target: 'header', name: 'authorization', secret: 'access', prefix: 'Bearer ' }, { target: 'body', path: ['auth', 'access'], secret: 'access' }, { target: 'query', name: 'key', secret: 'access' }] })
  const events = await collect(client.execute(input, options))
  assert.equal(observed.auth, `Bearer ${credential.secret}`); assert.equal(observed.body.auth.access, credential.secret); assert.equal(observed.key, credential.secret)
  assert.equal(events.find(event => event.type === 'text').payload.text, '[redacted]')
  assert.equal(JSON.stringify(events).includes(credential.secret), false)
  assert.equal(credential.state.entered, 1); assert.equal(credential.state.exited, 1)
  events.forEach(event => assertContract('ExecuteEvent', event))
})

test('credential authority revocation aborts a paused response and cross-origin redirects never carry secrets implicitly', async t => {
  const credential = privatePort()
  let forbidden = 0
  const second = await server(t, (_req, res) => { forbidden++; res.end('{}') })
  const first = await server(t, (req, res) => {
    if (req.url === '/redirect') { res.writeHead(307, { location: second.origin }); res.end(); return }
    res.writeHead(200); res.write('first');
  })
  const client = transport(t, [first.origin, second.origin], { withCredential: credential.withCredential })
  const options = context([first.origin, second.origin], { credentialBindings: [{ target: 'header', name: 'authorization', secret: 'access' }] })
  const privatePlan = plan(first.origin, { credentialRef: { id: 'credential-1', revision: 3 } })
  const response = await client.request(privatePlan, options)
  assert.equal((await response.body.next()).value.toString(), 'first')
  assert.equal(credential.state.exited, 0)
  credential.state.controller.abort()
  await assert.rejects(response.completion, code('CANCELLED'))
  await response.cancel()
  await assert.rejects(client.request({ ...privatePlan, url: `${first.origin}/redirect` }, options), code('CREDENTIAL_ORIGIN_DENIED'))
  assert.equal(forbidden, 0)
})

test('bad credential refs and missing signer/credential ports fail without network or secret error text', async t => {
  let calls = 0
  const target = await server(t, (_req, res) => { calls++; res.end('{}') })
  const client = transport(t, [target.origin], { withCredential: async () => { throw new Error('private-token-must-not-escape') } })
  await assert.rejects(client.request(plan(target.origin, { credentialRef: { id: 'credential-1', revision: 3 } }), context([target.origin], { credentialBindings: [{ target: 'header', name: 'authorization', secret: 'access' }] })), code('CREDENTIAL_UNAVAILABLE'))
  await assert.rejects(client.request(plan(target.origin), context([target.origin], { requirements: { signer: 'missing-wasm' } })), code('SIGNER_NOT_READY'))
  await assert.rejects(client.request(plan(target.origin, { headers: { authorization: 'literal-private-token' } }), context([target.origin])), code('CREDENTIAL_BINDING_REQUIRED'))
  assert.equal(calls, 0)
})

test('real F03 refresh persists a new reference, refuses the old one and revokes an active transport lease', { timeout: 45000 }, async t => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-f04-auth-'))
  let authority
  t.after(async () => {
    await authority?.close()
    assert.equal(path.dirname(path.resolve(directory)), path.resolve(os.tmpdir())); assert.ok(path.basename(directory).startsWith('ofm-f04-auth-'))
    fs.rmSync(directory, { recursive: true, force: true })
  })
  authority = await openAuthAuthority({ directory, policy: ref => ref.packageId === accountRef.packageId && (!ref.providerId || ref.providerId === accountRef.providerId) })
  const scope = { packageId: accountRef.packageId, providerId: accountRef.providerId }
  let activeSecret = 'synthetic-real-authority-token'
  authority.registerProvider({ ...scope, methods: [{ id: 'fixture-login', label: 'Fixture', kind: 'api-key', inputSchema: { type: 'object' }, resumable: false }], adapter: {
    begin: async () => ({ state: 'completed', credential: { secrets: { unusualField: activeSecret } } }), step: async () => ({ state: 'failed' }),
    refresh: async () => { activeSecret = 'synthetic-real-authority-renewed-token'; return { secrets: { unusualField: activeSecret } } },
  } })
  const session = await authority.auth.begin({ ...scope, methodId: 'fixture-login', input: {} })
  const summary = authority.accounts.get(session.accountRef)
  let calls = 0
  const target = await server(t, (req, res) => { calls++; assert.equal(req.headers.authorization, `Bearer ${activeSecret}`); if (req.url === '/json') res.end('{"ok":true}'); else res.write('first') })
  const client = transport(t, [target.origin], { timeoutMs: 5000, withCredential: authority.withCredential.bind(authority) })
  const options = context([target.origin], { accountRef: session.accountRef, credentialBindings: [{ target: 'header', name: 'authorization', prefix: 'Bearer ', secret: 'unusualField' }] })
  await assert.rejects(client.request(plan(target.origin, { credentialRef: { ...summary.credential, revision: 99 } }), options), code('CREDENTIAL_UNAVAILABLE'))
  assert.equal(calls, 0)
  const refreshed = await authority.refresh(session.accountRef, { expectedRevision: summary.revision, timeoutMs: 3000 })
  assert.notDeepEqual(refreshed.credential, summary.credential)
  await assert.rejects(client.request(plan(target.origin, { credentialRef: summary.credential }), options), code('CREDENTIAL_UNAVAILABLE'))
  assert.equal(calls, 0)
  assert.deepEqual(await client.requestJson(plan(`${target.origin}/json`, { credentialRef: refreshed.credential }), options), { ok: true })
  const response = await client.request(plan(target.origin, { credentialRef: refreshed.credential }), options)
  assert.equal((await response.body.next()).value.toString(), 'first')
  await authority.accounts.update(session.accountRef, { expectedRevision: refreshed.revision, enabled: false })
  await assert.rejects(response.completion, code('CANCELLED'))
  await response.cancel()
  assert.equal(calls, 2)
})

test('host signer signs exactly the sent bytes and cannot escape origin permissions', async t => {
  const secret = 'synthetic-signing-key'
  let good = false
  const target = await server(t, async (req, res) => { const bytes = Buffer.concat(await collect(req)); good = req.headers['x-signature'] === createHmac('sha256', secret).update(bytes).digest('hex'); res.end('{}') })
  const client = transport(t, [target.origin], { signers: { fixture: draft => ({ ...draft, headers: { ...draft.headers, 'x-signature': createHmac('sha256', secret).update(draft.body).digest('hex') } }), escape: draft => ({ ...draft, url: 'http://forbidden.invalid' }) } })
  assert.deepEqual(await client.requestJson(plan(target.origin, { method: 'POST', body: { exact: '汉字' } }), context([target.origin], { requirements: { signer: 'fixture' } })), {})
  assert.equal(good, true)
  await assert.rejects(client.request(plan(target.origin), context([target.origin], { requirements: { signer: 'escape' } })), code('ORIGIN_DENIED'))
})

test('SSE preserves UTF-8, CRLF splits, comments and multiline data across actual socket writes', async t => {
  const bytes = Buffer.from(`: comment\r\ndata: {"choices":[{"delta":\r\ndata: {"content":"你好😀"},"finish_reason":null}]}\r\n\r\n${frame({ choices: [{ delta: {}, finish_reason: 'stop' }] })}`)
  const target = await server(t, async (_req, res) => { for (let i = 0; i < bytes.length; i++) { res.write(bytes.subarray(i, i + 1)); if (i % 9 === 0) await delay(1) } res.end() })
  const client = transport(t, [target.origin])
  const events = await collect(client.execute(plan(target.origin, { transport: 'sse' }), context([target.origin], { wire: 'openai-chat' })))
  assert.equal(events.find(event => event.type === 'text').payload.text, '你好😀')
  assert.equal(events.at(-1).reason, 'stop')
  assert.deepEqual(events.map(event => event.sequence), events.map((_, i) => i))
})

test('OpenAI chat tools preserve fragments and IDs while missing usage stays unknown', async t => {
  const payloads = [
    { choices: [{ delta: { tool_calls: [{ index: 0, id: 'real-call', function: { name: 'read_', arguments: '{"path":' } }] } }] },
    { choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'file', arguments: '"a"}' } }] }, finish_reason: 'tool_calls' }] },
    { choices: [], usage: { completion_tokens: 0 } },
  ]
  const target = await server(t, (_req, res) => { res.end(payloads.map(frame).join('') + frame('[DONE]')) })
  const events = await collect(transport(t, [target.origin]).execute(plan(target.origin, { transport: 'sse' }), context([target.origin], { wire: 'openai-chat' })))
  const calls = events.filter(event => event.type === 'tool-call')
  assert.deepEqual(calls.map(event => event.payload.fragment), ['{"path":', '"a"}'])
  assert.deepEqual(calls.map(event => event.payload.toolId), ['real-call', 'real-call'])
  assert.deepEqual(calls.map(event => event.payload.nameFragment), ['read_', 'file'])
  const windows = events.find(event => event.type === 'usage').usage.windows
  assert.equal(windows.find(row => row.id === 'output_tokens').used, 0)
  assert.equal(windows.find(row => row.id === 'input_tokens').used, null)
  assert.equal(windows.find(row => row.id === 'input_tokens').state, 'unknown')
  assert.equal(events.filter(event => event.type === 'finish').length, 1)
  assert.equal(events.find(event => event.type === 'finish').reason, 'tool_calls')
})

test('Responses SSE carries real function fragments, reasoning, usage and incomplete reason', async t => {
  const payloads = [
    { type: 'response.output_item.added', output_index: 0, item: { type: 'function_call', call_id: 'responses-real-id', name: 'search' } },
    { type: 'response.function_call_arguments.delta', output_index: 0, delta: '{"q":' },
    { type: 'response.function_call_arguments.delta', output_index: 0, delta: '"x"}' },
    { type: 'response.reasoning_summary_text.delta', output_index: 1, delta: 'thought' },
    { type: 'response.incomplete', response: { status: 'incomplete', incomplete_details: { reason: 'max_output_tokens' }, usage: { input_tokens: 8, output_tokens: 2 } } },
  ]
  const target = await server(t, (_req, res) => res.end(payloads.map(named).join('')))
  const events = await collect(transport(t, [target.origin]).execute(plan(target.origin, { transport: 'sse' }), context([target.origin], { wire: 'openai-responses' })))
  assert.equal(events.find(event => event.type === 'reasoning').payload.text, 'thought')
  assert.deepEqual(events.filter(event => event.type === 'tool-call').slice(1).map(event => event.payload.fragment), ['{"q":', '"x"}'])
  assert.equal(events.find(event => event.type === 'finish').reason, 'max_output_tokens')
  events.forEach(event => assertContract('ExecuteEvent', event))
})

test('Anthropic named frames retain tool input JSON deltas and merge observed usage only', async t => {
  const payloads = [
    { type: 'message_start', message: { usage: { input_tokens: 10, cache_read_input_tokens: 4 } } },
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'anthropic-real-id', name: 'search', input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"q":"hi"}' } },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 3 } }, { type: 'message_stop' },
  ]
  const target = await server(t, (_req, res) => res.end(payloads.map(named).join('')))
  const events = await collect(transport(t, [target.origin]).execute(plan(target.origin, { transport: 'sse' }), context([target.origin], { wire: 'anthropic-messages' })))
  const usage = events.filter(event => event.type === 'usage').at(-1).usage.windows
  assert.equal(usage.find(row => row.id === 'input_tokens').used, 10)
  assert.equal(usage.find(row => row.id === 'output_tokens').used, 3)
  assert.equal(usage.find(row => row.id === 'total_tokens').used, null)
  assert.equal(usage.find(row => row.id === 'cache_read_tokens').used, 4)
  assert.equal(events.find(event => event.type === 'finish').reason, 'tool_use')
  assert.equal(events.filter(event => event.type === 'tool-call').at(-1).payload.fragment, '{"q":"hi"}')
})

test('Anthropic message_delta updates only reported cache counts, including zero, without adding snapshots', async t => {
  const payloads = [
    { type: 'message_start', message: { usage: { input_tokens: 10 } } },
    { type: 'message_delta', usage: { cache_read_input_tokens: 4, cache_creation_input_tokens: 1 } },
    { type: 'message_delta', usage: { cache_read_input_tokens: 7 } },
    { type: 'message_delta', usage: { cache_read_input_tokens: 7 } },
    { type: 'message_delta', usage: { cache_read_input_tokens: null, cache_creation_input_tokens: 0 } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' }, usage: { output_tokens: 3, cache_read_input_tokens: 0, cache_creation_input_tokens: 2 } },
    { type: 'message_stop' },
  ]
  const target = await server(t, (_req, res) => res.end(payloads.map(named).join('')))
  const events = await collect(transport(t, [target.origin]).execute(plan(target.origin, { transport: 'sse' }), context([target.origin], { wire: 'anthropic-messages' })))
  const snapshots = events.filter(event => event.type === 'usage').map(event => Object.fromEntries(event.usage.windows.map(row => [row.id, row.used])))
  assert.deepEqual(snapshots.map(row => [row.cache_read_tokens, row.cache_write_tokens]), [
    [null, null], [4, 1], [7, 1], [7, 1], [7, 0], [0, 2],
  ])
  assert.equal(snapshots.at(-1).input_tokens, 10)
  assert.equal(snapshots.at(-1).output_tokens, 3)
  assert.equal(snapshots.at(-1).total_tokens, null)
  assert.deepEqual(events.filter(event => event.type === 'finish').map(event => event.reason), ['end_turn'])
  assert.equal(events.at(-1).type, 'finish')
})

test('Anthropic message_delta rejects invalid cache counts before reporting usage or finish', async t => {
  for (const usage of [{ cache_read_input_tokens: -1 }, { cache_creation_input_tokens: 1.5 }]) {
    const target = await server(t, (_req, res) => res.end(named({ type: 'message_delta', usage, delta: { stop_reason: 'end_turn' } })))
    const events = await collect(transport(t, [target.origin]).execute(plan(target.origin, { transport: 'sse' }), context([target.origin], { wire: 'anthropic-messages' })))
    assert.deepEqual(events.map(event => event.type), ['error'])
    assert.equal(events[0].error.code, 'INVALID_USAGE')
  }
})

test('Gemini NDJSON supports fragmented Unicode, thoughts, structured calls and reported usage', async t => {
  const text = [
    { candidates: [{ index: 0, content: { parts: [{ text: '你好' }, { text: 'thought', thought: true }, { functionCall: { id: 'gemini-id', name: 'read', args: { path: 'a' } } }] } }] },
    { candidates: [{ index: 0, finishReason: 'STOP' }], usageMetadata: { promptTokenCount: 7, candidatesTokenCount: 2, totalTokenCount: 9 } },
  ].map(value => JSON.stringify(value)).join('\r\n')
  const bytes = Buffer.from(text)
  const target = await server(t, async (_req, res) => { for (let i = 0; i < bytes.length; i += 3) { res.write(bytes.subarray(i, i + 3)); if (i % 12 === 0) await delay(1) } res.end() })
  const events = await collect(transport(t, [target.origin]).execute(plan(target.origin, { transport: 'ndjson' }), context([target.origin], { wire: 'gemini' })))
  assert.equal(events.find(event => event.type === 'text').payload.text, '你好')
  assert.equal(events.find(event => event.type === 'reasoning').payload.text, 'thought')
  assert.deepEqual(events.find(event => event.type === 'tool-call').payload.arguments, { path: 'a' })
  assert.equal(events.find(event => event.type === 'finish').reason, 'STOP')
})

test('complete JSON responses on all four wires preserve only upstream completion facts', async t => {
  const values = {
    'openai-chat': { choices: [{ index: 0, message: { content: 'chat' }, finish_reason: 'stop' }] },
    'openai-responses': { object: 'response', status: 'completed', output: [{ type: 'message', content: [{ type: 'output_text', text: 'responses' }] }] },
    'anthropic-messages': { type: 'message', content: [{ type: 'text', text: 'anthropic' }], stop_reason: 'end_turn' },
    gemini: { candidates: [{ content: { parts: [{ text: 'gemini' }] }, finishReason: 'STOP' }] },
  }
  const target = await server(t, (req, res) => res.end(JSON.stringify(values[req.url.slice(1)])))
  const client = transport(t, [target.origin])
  for (const wire of Object.keys(values)) {
    const events = await collect(client.execute(plan(`${target.origin}/${wire}`), context([target.origin], { wire })))
    assert.equal(events.find(event => event.type === 'text').payload.text, wire === 'openai-chat' ? 'chat' : wire === 'openai-responses' ? 'responses' : wire === 'anthropic-messages' ? 'anthropic' : 'gemini')
    assert.equal(events.at(-1).type, 'finish')
    assert.equal(events.some(event => event.type === 'usage'), false)
  }
})

test('v0 private chat JSON maps only the final assistant content and verified finish', async t => {
  const target = await server(t, (_req, res) => res.end(JSON.stringify({
    id: 'chat-private-1',
    messages: [
      { role: 'user', content: 'hello' },
      { role: 'assistant', content: 'intermediate' },
      { role: 'assistant', content: 'private answer', finishReason: 'stop' },
    ],
  })))
  const client = transport(t, [target.origin])
  const events = await collect(client.execute(plan(target.origin, { responseProtocol: 'v0-private-chat/1' }), context([target.origin])))
  assert.equal(events.find(event => event.type === 'text').payload.text, 'private answer')
  assert.equal(events.at(-1).type, 'finish')
  assert.equal(events.at(-1).reason, 'stop')
  assert.equal(events.some(event => event.type === 'usage' || event.type === 'progress'), false)
  assert.equal(JSON.stringify(events).includes('chat-private-1'), false)
})

test('v0 private chat rejects missing assistant text, unknown finish, and upstream error without success', async t => {
  const samples = [
    { body: { id: 'chat-empty', messages: [{ role: 'user', content: 'x' }] }, expected: 'INVALID_PROTOCOL_FRAME' },
    { body: { id: 'chat-finish', messages: [{ role: 'assistant', content: 'x', finishReason: 'unknown' }] }, expected: 'INVALID_FINISH' },
    { body: { error: { message: 'private' } }, expected: 'UPSTREAM_ERROR' },
  ]
  const target = await server(t, (req, res) => res.end(JSON.stringify(samples[Number(req.url.slice(1))].body)))
  const client = transport(t, [target.origin])
  for (const [index, sample] of samples.entries()) {
    const events = await collect(client.execute(plan(`${target.origin}/${index}`, { responseProtocol: 'v0-private-chat/1' }), context([target.origin])))
    assert.equal(events.at(-1).type, 'error')
    assert.equal(events.at(-1).error.code, sample.expected)
    assert.equal(events.some(event => event.type === 'finish'), false)
  }
})

test('EOF, malformed frames, invalid counts and anonymous tools never manufacture successful finish', async t => {
  const samples = [
    { body: frame({ choices: [{ delta: { content: 'partial' } }] }), expected: 'TRUNCATED_STREAM' },
    { body: 'data: {"bad":\n\n', expected: 'INVALID_JSON' },
    { body: frame({ choices: [], usage: { prompt_tokens: -1 } }), expected: 'INVALID_USAGE' },
    { body: frame({ choices: [{ delta: { tool_calls: [{ function: { arguments: '{}' } }] } }] }), expected: 'TOOL_IDENTITY_MISSING' },
    { body: 'data: {"choices":[]}\n', expected: 'INCOMPLETE_SSE_FRAME' },
  ]
  const target = await server(t, (req, res) => res.end(samples[Number(req.url.slice(1))].body))
  const client = transport(t, [target.origin])
  for (const [index, sample] of samples.entries()) {
    const events = await collect(client.execute(plan(`${target.origin}/${index}`, { transport: 'sse' }), context([target.origin], { wire: 'openai-chat', retry: { maxAttempts: 1 } })))
    assert.equal(events.at(-1).error.code, sample.expected)
    assert.equal(events.some(event => event.type === 'finish'), false)
  }
})

test('retry is finite and opt-in for POST; no request is resent after first visible event', async t => {
  const counts = { before: 0, after: 0, post: 0 }
  const target = await server(t, (req, res) => {
    const route = req.url.slice(1); counts[route]++
    if (route === 'before' && counts.before === 1) { req.socket.destroy(); return }
    if (route === 'post') { res.writeHead(503); res.end('untrusted-error-token'); return }
    if (route === 'after') { res.write(frame({ choices: [{ delta: { content: 'visible' } }] })); const timer = setTimeout(() => res.destroy(), 20); t.after(() => clearTimeout(timer)); return }
    res.end(frame({ choices: [{ delta: { content: 'ok' }, finish_reason: 'stop' }] }))
  })
  const client = transport(t, [target.origin])
  const options = context([target.origin], { wire: 'openai-chat', retry: { maxAttempts: 3 } })
  const success = await collect(client.execute(plan(`${target.origin}/before`, { transport: 'sse' }), options))
  assert.equal(counts.before, 2); assert.equal(success.at(-1).type, 'finish')
  const partial = await collect(client.execute(plan(`${target.origin}/after`, { transport: 'sse' }), options))
  assert.equal(counts.after, 1); assert.equal(partial.some(event => event.type === 'text'), true); assert.equal(partial.at(-1).type, 'error')
  await assert.rejects(client.request(plan(`${target.origin}/post`, { method: 'POST', body: {} }), options), code('HTTP_STATUS'))
  assert.equal(counts.post, 1)
  await assert.rejects(client.request(plan(`${target.origin}/post`, { method: 'POST', body: {} }), { ...options, retry: { maxAttempts: 2, idempotent: true } }), code('HTTP_STATUS'))
  assert.equal(counts.post, 3)
})

test('trusted HTTP failure classification reads bounded JSON and preserves transport retry semantics', async t => {
  const observed = [], counts = new Map(), diagnosticSecret = 'fixture-private-diagnostic-71c5e2'
  const target = await server(t, (req, res) => {
    const count = (counts.get(req.url) ?? 0) + 1; counts.set(req.url, count)
    if (req.url === '/quota') {
      res.writeHead(403, { 'content-type': 'application/problem+json' })
      res.end(JSON.stringify({ code: 810000, message: `private diagnostic ${diagnosticSecret}` })); return
    }
    if (req.url === '/retry' && count === 1) {
      res.writeHead(503, { 'content-type': 'application/json' }); res.end('{"message":"temporary"}'); return
    }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end('{"ok":true}')
  })
  const client = transport(t, [target.origin])
  const classifier = async input => {
    observed.push(input)
    return { code: 'FIXTURE_QUOTA_EXHAUSTED', status: 429, kind: 'quota', retryable: false }
  }
  await assert.rejects(client.requestJson(plan(`${target.origin}/quota`, { method: 'POST', body: {} }), context([target.origin], {
    trustedHttpFailure: { endpointId: 'fixture-provider.chat', classify: classifier },
  })), error => {
    assert.equal(error.code, 'FIXTURE_QUOTA_EXHAUSTED')
    assert.equal(error.status, 403)
    assert.equal(error.retryable, false)
    assert.equal(error.message.includes(diagnosticSecret), false)
    return true
  })
  assert.equal(counts.get('/quota'), 1)
  assert.equal(observed.length, 1)
  assert.equal(observed[0].endpointId, 'fixture-provider.chat')
  assert.equal(observed[0].status, 403)
  assert.deepEqual(observed[0].diagnostic, { code: 810000, message: `private diagnostic ${diagnosticSecret}` })
  assert.equal(observed[0].headers['content-type'], 'application/problem+json')
  assert.equal(Object.hasOwn(observed[0], 'url'), false)

  const callsBefore = observed.length
  assert.deepEqual(await client.requestJson(plan(`${target.origin}/retry`), context([target.origin], {
    retry: { maxAttempts: 2 }, trustedHttpFailure: { endpointId: 'fixture-provider.chat', classify: classifier },
  })), { ok: true })
  assert.equal(counts.get('/retry'), 2)
  assert.equal(observed.length, callsBefore + 1)
})

test('trusted response transforms preserve bounded business codes and never expose diagnostics', async t => {
  const target = await server(t, (_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end('private response bytes') })
  const client = transport(t, [target.origin])
  for (const synchronous of [false, true]) {
    const failure = Object.assign(new Error('private upstream diagnostic'), { code: 'FIXTURE_QUOTA', status: 429, retryable: false })
    const transform = synchronous ? () => { throw failure } : async function* (bytes) { for await (const _chunk of bytes) {} throw failure }
    const events = await collect(client.execute(plan(target.origin, { transport: 'sse' }), context([target.origin], { wire: 'openai-chat', trustedResponseTransform: { transform } })))
    assert.equal(events.length, 1)
    assert.equal(events[0].error.code, 'FIXTURE_QUOTA')
    assert.equal(events[0].error.message, 'FIXTURE_QUOTA')
    assert.equal(events[0].error.retryable, false)
    assert.equal(events[0].error.details.status, 429)
    assert.equal(JSON.stringify(events).includes('private'), false)
  }
  const invalid = await collect(client.execute(plan(target.origin, { transport: 'sse' }), context([target.origin], { wire: 'openai-chat', retry: { maxAttempts: 1 }, trustedResponseTransform: { transform() { throw Object.assign(new Error('private'), { code: 'invalid private code', status: 999 }) } } })))
  assert.equal(invalid.at(-1).error.code, 'NETWORK_FAILED')
  assert.equal(invalid.at(-1).error.details, undefined)

  let seen
  const passthrough = async function* (bytes, options) { seen = options; for await (const chunk of bytes) yield chunk }
  const body = 'data: {"choices":[{"delta":{"content":"ok"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n'
  const targetWithBody = await server(t, (_req, res) => { res.writeHead(200, { 'content-type': 'text/event-stream' }); res.end(body) })
  const clientWithBody = transport(t, [targetWithBody.origin])
  const events = await collect(clientWithBody.execute(plan(targetWithBody.origin, { transport: 'sse' }), context([targetWithBody.origin], { wire: 'openai-chat', trustedResponseTransform: { transform: passthrough, requestId: 'req-model', model: 'deepseek-v4.1-flash-1214' } })))
  assert.equal(events.at(-1).type, 'finish')
  assert.equal(seen.model, 'deepseek-v4.1-flash-1214')
  assert.equal(seen.requestId, 'fixture-request')
})

test('untrusted, malformed, non-JSON and oversized HTTP errors retain generic status errors', async t => {
  let classifications = 0
  const target = await server(t, (req, res) => {
    if (req.url === '/plain') { res.writeHead(403, { 'content-type': 'text/plain' }); res.end('secret free-form body'); return }
    if (req.url === '/malformed') { res.writeHead(403, { 'content-type': 'application/json' }); res.end('{not json'); return }
    if (req.url === '/large') { res.writeHead(403, { 'content-type': 'application/json' }); res.end(JSON.stringify({ message: 'x'.repeat(20 * 1024) })); return }
    res.writeHead(403, { 'content-type': 'application/json' }); res.end('{"code":"x"}')
  })
  const client = transport(t, [target.origin])
  const trustedHttpFailure = { endpointId: 'fixture-provider.chat', classify() { classifications++; return { code: 'bad code from classifier' } } }
  for (const route of ['/plain', '/malformed', '/large']) {
    await assert.rejects(client.request(plan(`${target.origin}${route}`), context([target.origin], { trustedHttpFailure })), error => {
      assert.equal(error.code, 'HTTP_STATUS'); assert.equal(error.status, 403); assert.equal(error.message, 'HTTP_STATUS'); return true
    })
  }
  await assert.rejects(client.request(plan(`${target.origin}/valid`), context([target.origin])), code('HTTP_STATUS'))
  assert.equal(classifications, 0)
})

test('deadline covers response bytes and caller abort/return closes pending reads and paused leases', async t => {
  const target = await server(t, (_req, res) => { res.write('first'); })
  const client = transport(t, [target.origin])
  const timed = await client.request(plan(target.origin), context([target.origin], { timeoutMs: 60 }))
  assert.equal((await timed.body.next()).value.toString(), 'first')
  await assert.rejects(timed.completion, code('TIMEOUT'))
  await timed.cancel()
  const controller = new AbortController()
  const response = await client.request(plan(target.origin), context([target.origin], { signal: controller.signal }))
  await response.body.next()
  const pending = response.body.next(), rejected = assert.rejects(pending, code('CANCELLED'))
  controller.abort(); await rejected
  await assert.rejects(response.completion, code('CANCELLED'))
  const returned = await client.request(plan(target.origin), context([target.origin]))
  await returned.body.next(); await returned.body.return()
  await assert.rejects(returned.completion, code('CANCELLED'))
  await until(() => client.stats().active === 0)
})

test('public iterator return interrupts an already pending next without waiting for the request deadline', async t => {
  const target = await server(t, (_req, res) => { res.write(frame({ choices: [{ delta: { content: 'first' } }] })) })
  const client = transport(t, [target.origin], { timeoutMs: 5000 })
  const events = client.execute(plan(target.origin, { transport: 'sse' }), context([target.origin], { wire: 'openai-chat' }))
  assert.equal((await events.next()).value.type, 'start')
  assert.equal((await events.next()).value.type, 'text')
  const pending = events.next(), started = Date.now()
  await events.return()
  await pending
  assert.ok(Date.now() - started < 1000)
  await until(() => client.stats().active === 0)
})

test('bounded body pulls apply socket backpressure while consumers pause', async t => {
  let sent = 0, ended = false
  const total = 64 * 1024 * 1024, chunk = Buffer.alloc(64 * 1024, 0x2f)
  const target = await server(t, (_req, res) => {
    const write = () => {
      while (!res.destroyed && sent < total) { sent += chunk.length; if (!res.write(chunk)) { res.once('drain', write); return } }
      if (sent === total) { ended = true; res.end() }
    }
    write()
  })
  const client = transport(t, [target.origin], { timeoutMs: 5000 })
  const response = await client.request(plan(target.origin, { transport: 'binary' }), context([target.origin]))
  await delay(60)
  assert.ok(sent < total); assert.equal(ended, false)
  const first = await response.body.next(); assert.ok(first.value.byteLength <= 64 * 1024)
  await response.cancel()
  await assert.rejects(response.completion, code('CANCELLED'))
})

test('hung network-policy and signing ports obey the same finite deadline', async t => {
  let calls = 0
  const target = await server(t, (_req, res) => { calls++; res.end('{}') })
  const policy = transport(t, [target.origin], { resolveNetwork: () => new Promise(() => {}) })
  await assert.rejects(policy.request(plan(target.origin), context([target.origin], { timeoutMs: 30 })), code('TIMEOUT'))
  const signing = transport(t, [target.origin], { signers: { hung: () => new Promise(() => {}) } })
  await assert.rejects(signing.request(plan(target.origin), context([target.origin], { timeoutMs: 30, requirements: { signer: 'hung' } })), code('TIMEOUT'))
  assert.equal(calls, 0)
  await until(() => policy.stats().active === 0 && signing.stats().active === 0)
})

test('binary bytes stay incremental and bounded; public execute requires a host resource sink', async t => {
  const content = Buffer.alloc(256 * 1024, 0x81)
  const target = await server(t, (_req, res) => { res.setHeader('content-type', 'application/octet-stream'); res.end(content) })
  const client = transport(t, [target.origin])
  const response = await client.request(plan(target.origin, { transport: 'binary' }), context([target.origin]))
  let size = 0
  for await (const chunk of response.body) { assert.ok(chunk.byteLength <= 64 * 1024); size += chunk.byteLength; assert.equal(chunk[0], 0x81) }
  assert.equal(size, content.byteLength)
  const limited = await client.request(plan(target.origin, { transport: 'binary' }), context([target.origin], { maxResponseBytes: 1024 }))
  await assert.rejects(collect(limited.body), code('RESPONSE_TOO_LARGE'))
  const events = await collect(client.execute(plan(target.origin, { transport: 'binary' }), context([target.origin])))
  assert.equal(events.at(-1).error.code, 'BINARY_REQUIRES_RESOURCE_SINK')
})

test('decompressed JSON and SSE/UTF-8/frame/JSON budgets fail explicitly', async t => {
  const target = await server(t, (req, res) => {
    if (req.url === '/gzip') { res.setHeader('content-encoding', 'gzip'); res.end(gzipSync('{"ok":true}')); return }
    if (req.url === '/invalid') { res.end(Buffer.from([0xff, 0xff])); return }
    res.end(frame({ choices: [{ delta: { content: 'x'.repeat(400) }, finish_reason: 'stop' }] }))
  })
  const client = transport(t, [target.origin])
  assert.deepEqual(await client.requestJson(plan(`${target.origin}/gzip`), context([target.origin])), { ok: true })
  await assert.rejects(client.requestJson(plan(`${target.origin}/invalid`), context([target.origin])), code('INVALID_UTF8'))
  const events = await collect(client.execute(plan(target.origin, { transport: 'sse' }), context([target.origin], { wire: 'openai-chat', maxFrameBytes: 100 })))
  assert.equal(events.at(-1).error.code, 'FRAME_TOO_LARGE')
  await assert.rejects(client.requestJson(plan(target.origin), context([target.origin], { maxJsonBytes: 50 })), code('JSON_TOO_LARGE'))
})

test('a front-end header block above the parser default is read, and a ceiling still stops it', async t => {
  // Google front-ends ship 20–30 KiB of Content-Security-Policy on one page.
  // Node's HTTP/1.1 parser default is 16 KiB, so the request died in the parser
  // before a single body byte arrived and only a generic network failure surfaced (#1264).
  const policy = "script-src 'self' ".repeat(1400)
  const oversized = "script-src 'self' ".repeat(18000)
  const target = await server(t, (req, res) => {
    res.setHeader('content-security-policy', req.url === '/oversized' ? oversized : policy)
    res.end('{"ok":true}')
  })
  const client = transport(t, [target.origin])
  assert.deepEqual(await client.requestJson(plan(target.origin), context([target.origin])), { ok: true })
  await assert.rejects(client.requestJson(plan(`${target.origin}/oversized`), context([target.origin])), {
    code: 'RESPONSE_HEADERS_TOO_LARGE', retryable: false,
  })
})

test('HTTPS response header limits apply both directly and inside CONNECT without retrying overflow', async t => {
  let requests = 0
  const target = await server(t, (req, res) => {
    requests++
    res.setHeader('content-security-policy', 'x'.repeat(req.url === '/oversized' ? 257 * 1024 : 26 * 1024))
    res.end('{"ok":true}')
  }, true)
  const proxy = await connectProxy(t)
  const address = `https://fixture.test:${target.port}`
  for (const environment of [{}, { HTTPS_PROXY: proxy.origin }]) {
    const client = transport(t, [address], { environment, maxAttempts: 2,
      network: { resolve: { 'fixture.test': '127.0.0.1' }, tls: { ca: cert } } })
    assert.deepEqual(await client.requestJson(plan(address), context([address])), { ok: true })
    await assert.rejects(client.requestJson(plan(`${address}/oversized`), context([address])), {
      code: 'RESPONSE_HEADERS_TOO_LARGE', retryable: false,
    })
  }
  assert.equal(requests, 4)
  assert.equal(proxy.count(), 2)
})

test('environment HTTP CONNECT, NO_PROXY and explicit account proxy priority use actual proxy sockets', async t => {
  const proxy = await connectProxy(t)
  const target = await server(t, (_req, res) => res.end('{"ok":true}'))
  const client = transport(t, [target.origin], { environment: { HTTP_PROXY: proxy.origin } })
  assert.deepEqual(await client.requestJson(plan(target.origin), context([target.origin])), { ok: true })
  assert.equal(proxy.count(), 1)
  const bypass = transport(t, [target.origin], { environment: { HTTP_PROXY: proxy.origin, NO_PROXY: `127.0.0.1:${target.port}` } })
  await bypass.requestJson(plan(target.origin), context([target.origin])); assert.equal(proxy.count(), 1)
  const forced = transport(t, [target.origin], { environment: { HTTP_PROXY: 'http://127.0.0.1:1', NO_PROXY: '*' }, resolveNetwork: async () => ({ proxy: proxy.origin }) })
  await forced.requestJson(plan(target.origin), context([target.origin])); assert.equal(proxy.count(), 2)
  const required = transport(t, [target.origin], { environment: { NO_PROXY: '*' }, network: { requireProxy: true } })
  await assert.rejects(required.request(plan(target.origin), context([target.origin])), code('PROXY_REQUIRED'))
  const broken = transport(t, [target.origin], { network: { proxy: 'http://127.0.0.1:1' }, maxAttempts: 1 })
  await assert.rejects(broken.request(plan(target.origin), context([target.origin])), code('NETWORK_FAILED'))
  assert.equal(noProxyMatches(new URL('https://api.example.test:443'), '.example.test:443'), true)
  assert.equal(noProxyMatches(new URL('https://notexample.test'), '.example.test'), false)
  assert.equal(noProxyMatches(new URL('http://[::1]:333'), '[::1]:333'), true)
})

test('SOCKS5 no-auth, user/password, auth refusal and proxy-side DNS use the actual OFM tunnel', async t => {
  let calls = 0
  const target = await server(t, (_req, res) => { calls++; res.end('{"ok":true}') })
  const plain = await socksProxy(t), authenticated = await socksProxy(t, { authentication: true }), refused = await socksProxy(t, { authentication: true, rejectAuthentication: true })
  const client = transport(t, [target.origin], { maxAttempts: 1 })
  assert.deepEqual(await client.requestJson(plan(target.origin), context([target.origin], { network: { proxy: plain.url } })), { ok: true })
  assert.deepEqual(await client.requestJson(plan(target.origin), context([target.origin], { network: { proxy: authenticated.url } })), { ok: true })
  assert.deepEqual(authenticated.state.credentials, [['fixture-user', 'fixture-password']])
  await assert.rejects(client.request(plan(target.origin), context([target.origin], { network: { proxy: refused.url } })), code('NETWORK_FAILED'))
  assert.equal(calls, 2)
  const remote = `http://fixture.remote.invalid:${target.port}`
  const proxyDns = transport(t, [remote], { network: { proxy: plain.url.replace('socks5:', 'socks5h:') } })
  assert.deepEqual(await proxyDns.requestJson(plan(remote), context([remote])), { ok: true })
  assert.equal(plain.state.requests.at(-1).host, 'fixture.remote.invalid')
  assert.equal(plain.state.requests.at(-1).type, 3)
  assert.equal(calls, 3)
})

test('TLS custom CA, certificate/SPKI pin and resolve preserve original hostname through direct and proxy routes', async t => {
  const target = await server(t, (req, res) => res.end(JSON.stringify({ host: req.headers.host })), true)
  const proxy = await connectProxy(t)
  const address = `https://fixture.test:${target.port}`
  const pinSha256 = createHash('sha256').update(new X509Certificate(cert).raw).digest('hex')
  const spkiSha256 = createHash('sha256').update(new X509Certificate(cert).publicKey.export({ type: 'spki', format: 'der' })).digest('base64')
  const client = transport(t, [address], { network: { resolve: { 'fixture.test': '127.0.0.1' }, tls: { ca: cert, pinSha256, spkiSha256 } } })
  assert.deepEqual(await client.requestJson(plan(address), context([address])), { host: `fixture.test:${target.port}` })
  assert.deepEqual(await client.requestJson(plan(address), context([address], { network: { proxy: proxy.origin } })), { host: `fixture.test:${target.port}` })
  assert.equal(proxy.count(), 1)
  await assert.rejects(client.request(plan(address), context([address], { network: { tls: { pinSha256: '0'.repeat(64) } } })), code('TLS_PIN_MISMATCH'))
  const untrusted = transport(t, [address], { network: { resolve: { 'fixture.test': '127.0.0.1' } } })
  await assert.rejects(untrusted.request(plan(address), context([address])), code('TLS_FAILED'))
  const wrongAddress = `https://wrong.test:${target.port}`
  const wrong = transport(t, [wrongAddress], { network: { resolve: { 'wrong.test': '127.0.0.1' }, tls: { ca: cert } } })
  await assert.rejects(wrong.request(plan(wrongAddress), context([wrongAddress])), code('TLS_FAILED'))
  assert.throws(() => createTransport({ allowedOrigins: [address], network: { tls: { rejectUnauthorized: false } } }), code('TLS_DOWNGRADE_DENIED'))
})

test('WebSocket remains explicitly unavailable and shutdown waits for every active operation', async t => {
  const target = await server(t, (_req, res) => res.write('first'))
  const client = transport(t, [target.origin])
  assert.equal(client.capabilities().websocket, false)
  await assert.rejects(client.request(plan(target.origin.replace('http:', 'ws:'), { transport: 'websocket' }), context([target.origin])), code('WEBSOCKET_NOT_READY'))
  const first = await client.request(plan(target.origin), context([target.origin]))
  const second = await client.request(plan(target.origin), context([target.origin]))
  await first.body.next(); await second.body.next()
  await client.shutdown()
  await assert.rejects(first.completion, code('CANCELLED')); await assert.rejects(second.completion, code('CANCELLED'))
  assert.equal(client.stats().active, 0)
  await assert.rejects(client.request(plan(target.origin), context([target.origin])), code('TRANSPORT_CLOSED'))
})
