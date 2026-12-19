/**
 * Offline checks for the channels' gateway relay (src/chan-relay.js).
 *
 * The relay is a security boundary — it holds the pack's gateway credential
 * and decides who may reach it — so these checks drive it against a stub
 * upstream the way an attacker and a legitimate client would:
 * wrong key, no key, loop attempts, off-switch, and the credential lookup.
 *
 * Run: node scripts/chan-relay-test.mjs
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import assert from 'node:assert/strict'

import { foldDeveloperRole, startChanRelay, chanGatewayCredential, chanGatewayHome, chanGatewayPort, chanGatewayEnabled } from '../src/chan-relay.js'

const checks = []
const check = (name, got, want) => {
  try {
    assert.deepEqual(got, want)
    checks.push(`ok   ${name}`)
  } catch (error) {
    checks.push(`FAIL ${name}`)
    checks.push(`       got: ${JSON.stringify(got)}`)
    checks.push(`      want: ${JSON.stringify(want)}`)
    process.exitCode = 1
  }
}

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))

// ── the stub "gateway": answers only with its own credential attached ────────
let seenAuthorization = ''
let seenHopHeader = undefined
const seenRequests = []
const gateway = http.createServer((req, res) => {
  const chunks = []
  req.on('data', chunk => chunks.push(chunk))
  req.on('end', () => {
    seenRequests.push({ method: req.method, url: req.url, headers: req.headers, body: Buffer.concat(chunks) })
    seenAuthorization = String(req.headers.authorization ?? '')
    seenHopHeader = req.headers['x-ofm-chan-relay-hop']
    if (req.headers.authorization !== 'Bearer gw-secret') {
      res.writeHead(401, { 'content-type': 'application/json' })
      res.end('{"error":"unauthorized"}')
      return
    }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"object":"list","data":[{"id":"deepseek-v4.1-flash"}]}')
  })
})
const gatewayPort = await listen(gateway)
const lastSeen = () => seenRequests.at(-1)

// The relay under test.
const relay = await startChanRelay({
  config: () => ({
    enabled: true,
    host: '127.0.0.1',
    port: 0,
    lanKey: 'relay-key',
    gatewayHost: '127.0.0.1',
    gatewayPort,
    gatewayKey: 'gw-secret',
  }),
  log: () => {},
})
check('the relay binds a port of its own', relay.port > 0 && relay.port !== gatewayPort, true)

const call = (path, headers = {}, method = 'GET') => fetch(`http://127.0.0.1:${relay.port}${path}`, {
  method,
  headers,
  // Nothing here sends a body, but Node refuses to pipe a GET with one anyway.
}).catch(error => ({ fetchError: String(error?.cause?.code ?? error) }))

/**
 * Drive the relay with a raw request so exact bytes, framing and headers can
 * be inspected at the stub gateway. An error after the response has begun
 * still resolves with the status, which is what the over-limit case needs.
 */
const request = (port, { method = 'GET', route = '/', headers = {}, body, signal, onFirstChunk } = {}) => new Promise(resolve => {
  let settled = false
  let incoming
  const chunks = []
  const finish = error => {
    if (settled) return
    settled = true
    resolve({
      status: incoming?.statusCode ?? null,
      headers: incoming?.headers ?? null,
      complete: incoming?.complete,
      body: Buffer.concat(chunks),
      error,
    })
  }
  const req = http.request({ host: '127.0.0.1', port, method, path: route, headers, signal }, res => {
    incoming = res
    res.on('data', chunk => chunks.push(chunk))
    if (onFirstChunk !== undefined) res.once('data', onFirstChunk)
    res.on('end', () => finish())
    res.on('error', finish)
  })
  req.on('error', finish)
  // Write before ending so the client really streams (chunked framing), the
  // way an SDK uploads a body; a bare end(buffer) lets Node add content-length.
  const payload = body === undefined ? null : Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8')
  if (payload === null || payload.length === 0) req.end()
  else if (payload.length === 1) req.end(payload)
  else {
    req.write(payload.subarray(0, 1))
    req.end(payload.subarray(1))
  }
})

let response = await call('/v1/models')
check('a caller with no key is refused', response.status, 401)
response = await call('/v1/models', { authorization: 'Bearer wrong-key' })
check('a caller with the wrong key is refused', response.status, 401)
response = await call('/v1/models', { 'x-api-key': 'relay-key' })
check('the key is accepted as x-api-key too', response.status, 200)
// The auth scheme is case-insensitive (RFC 9110 §11.1). Comparing the literal
// string `Bearer ` refused `bearer`/`BEARER`, which the local listener in
// src/forward.js accepts — the same key worked through one door and failed at
// the other, and the 401 blamed the key.
for (const scheme of ['bearer', 'BEARER', 'bEaReR']) {
  response = await call('/v1/models', { authorization: `${scheme} relay-key` })
  check(`the auth scheme is case-insensitive (${scheme})`, response.status, 200)
}
response = await call('/v1/models', { authorization: 'bearer wrong-key' })
check('and the key itself still has to match', response.status, 401)
// The shared reader still gives the bearer credential precedence over the
// fallback header. Without this, a lowercase scheme with a wrong key used to
// fall through to a valid x-api-key and be admitted — the exact request the
// capitalised spelling rejected.
response = await call('/v1/models', { authorization: 'bearer wrong-key', 'x-api-key': 'relay-key' })
check('a wrong bearer credential is not rescued by x-api-key', response.status, 401)
response = await call('/v1/models', { authorization: 'Bearer relay-key' })
check('the relay key reaches the gateway', response.status, 200)
check('and the gateway saw its own credential, never the relay key', seenAuthorization, 'Bearer gw-secret')
const body = await response.json()
check('the forwarded answer arrives intact', body?.data?.[0]?.id, 'deepseek-v4.1-flash')
check('the hop marker rode along (loop protection armed upstream)', seenHopHeader, '1')

response = await call('/v1/chat/completions', { authorization: 'Bearer relay-key' }, 'POST')
check('chat completions is on the allowlist', response.status, 200)
response = await call('/v1/responses', { authorization: 'Bearer relay-key' }, 'POST')
check('the responses API is on the allowlist', response.status, 200)
response = await call('/admin/whatever', { authorization: 'Bearer relay-key' })
check('a non-model path is 404 before anything is forwarded', response.status, 404)
response = await call('/v1/models', { authorization: 'Bearer relay-key', 'x-ofm-chan-relay-hop': '1' })
check('a request that already hopped once is refused', response.status, 508)

// ── CORS: the preflight promises it, so the answer has to carry it ──────────
// A browser cannot put a key on a preflight, which is why OPTIONS is answered
// unauthenticated here. That only helps if the *real* response carries the
// header as well: without it the browser discards the answer and reports a
// bare TypeError, and the 401 whose message is the only clue to what is wrong
// never reaches the page. The sibling LAN relay in src/forward.js already
// stamps every one of its answers; this door only did on the preflight.
const ACAO = 'access-control-allow-origin'
const preflight = await request(relay.port, { method: 'OPTIONS', route: '/v1/models' })
check('a preflight advertises cross-origin access', preflight.headers[ACAO], '*')
response = await call('/v1/models', { authorization: 'Bearer relay-key' })
check('the forwarded answer carries the cross-origin header', response.headers?.get?.(ACAO), '*')
response = await call('/v1/models', { authorization: 'Bearer wrong-key' })
check('a refused key carries it too, so the browser can read why', response.headers?.get?.(ACAO), '*')
response = await call('/admin/whatever', { authorization: 'Bearer relay-key' })
check('so does a path refusal', response.headers?.get?.(ACAO), '*')
response = await request(relay.port, { method: 'GET', route: '/v1/models', headers: { authorization: 'Bearer relay-key' } })
check('and the raw answer a browser reads', response.headers[ACAO], '*')

// ── response framing and upstream disconnects ──────────────────────────────
async function relayResponseFixture(send, { method = 'GET', disconnect, responseHeaderTimeoutMs } = {}) {
  let upstreamSocket
  const stub = http.createServer((req, res) => {
    upstreamSocket = req.socket
    send(res)
  })
  const port = await listen(stub)
  const controller = new AbortController()
  const deadline = setTimeout(() => controller.abort(), 2_000)
  let fixtureRelay
  try {
    fixtureRelay = await startChanRelay({
      responseHeaderTimeoutMs,
      config: () => ({
        enabled: true,
        host: '127.0.0.1',
        port: 0,
        lanKey: 'relay-key',
        gatewayPort: port,
        gatewayKey: 'gw-secret',
      }),
    })
    const reply = await request(fixtureRelay.port, {
      method,
      route: '/v1/models',
      headers: { authorization: 'Bearer relay-key' },
      signal: controller.signal,
      // Disconnect only after the caller has consumed data from this response.
      onFirstChunk: disconnect === undefined ? undefined : () => disconnect(upstreamSocket),
    })
    return {
      status: reply.status,
      body: reply.body.toString('utf8'),
      complete: reply.complete,
      errored: reply.error !== undefined,
      timedOut: controller.signal.aborted,
      origin: reply.headers?.[ACAO],
    }
  } finally {
    clearTimeout(deadline)
    await fixtureRelay?.close()
    stub.closeAllConnections()
    await new Promise(resolve => stub.close(resolve))
  }
}

const firstSseFrame = 'data: {"fixture":true}\n\n'
const finalSseFrame = 'data: [DONE]\n\n'
for (const { name, status = 200, method, headers = {}, chunks = [] } of [
  { name: 'fixed-length JSON', headers: { 'content-length': '5' }, chunks: ['[123]'] },
  { name: 'chunked response', chunks: ['hello', ' world'] },
  { name: 'complete SSE', headers: { 'content-type': 'text/event-stream' }, chunks: [firstSseFrame, finalSseFrame] },
  { name: '204', status: 204 },
  { name: '304', status: 304, headers: { 'content-length': '5' } },
  { name: 'HEAD', method: 'HEAD', headers: { 'content-length': '5' } },
]) {
  const reply = await relayResponseFixture(res => {
    res.writeHead(status, headers)
    for (const chunk of chunks.slice(0, -1)) res.write(chunk)
    res.end(chunks.at(-1))
  }, { method })
  check(name + ' ends normally through the relay', reply, {
    status, body: chunks.join(''), complete: true, errored: false, timedOut: false, origin: '*',
  })
}

for (const [name, headers, partial, disconnect] of [
  ['a truncated fixed-length answer', { 'content-length': '200' }, '[123', socket => socket.end()],
  ['a TCP reset in chunked SSE', { 'content-type': 'text/event-stream' }, firstSseFrame, socket => socket.resetAndDestroy()],
]) {
  const reply = await relayResponseFixture(res => {
    res.writeHead(200, headers)
    res.write(partial)
  }, { disconnect })
  check(name + ' closes with a body error after the upstream status', reply, {
    status: 200, body: partial, complete: false, errored: true, timedOut: false, origin: '*',
  })
}

let hungCalls = 0
const hungHeaders = await relayResponseFixture(() => { hungCalls++ }, { responseHeaderTimeoutMs: 100 })
check('a hung gateway produces one complete CORS 504 without re-dispatch', {
  status: hungHeaders.status, complete: hungHeaders.complete, errored: hungHeaders.errored,
  callerTimedOut: hungHeaders.timedOut, origin: hungHeaders.origin, calls: hungCalls,
}, { status: 504, complete: true, errored: false, callerTimedOut: false, origin: '*', calls: 1 })
const slowStream = await relayResponseFixture(res => {
  res.writeHead(200, { 'content-type': 'text/event-stream' })
  res.flushHeaders()
  res.write(firstSseFrame)
  const later = setTimeout(() => res.end(finalSseFrame), 250)
  res.once('close', () => clearTimeout(later))
}, { responseHeaderTimeoutMs: 100 })
check('received headers do not impose a lifetime on the response stream', slowStream, {
  status: 200, body: firstSseFrame + finalSseFrame, complete: true, errored: false, timedOut: false, origin: '*',
})

const failedBeforeHeaders = await relayResponseFixture(res => res.destroy())
check('a gateway disconnect before headers produces a complete CORS 502', {
  status: failedBeforeHeaders.status,
  complete: failedBeforeHeaders.complete,
  errored: failedBeforeHeaders.errored,
  timedOut: failedBeforeHeaders.timedOut,
  origin: failedBeforeHeaders.origin,
}, { status: 502, complete: true, errored: false, timedOut: false, origin: '*' })

// ── the Chat Completions developer-role fold ────────────────────────────────
const jsonHeaders = { authorization: 'Bearer relay-key', 'content-type': 'application/json' }

// Pure-function edges first: these are the shapes the relay must forward as-is.
check('foldDeveloperRole leaves non-JSON alone',
  foldDeveloperRole(Buffer.from('developer but not json')), null)
check('foldDeveloperRole leaves a non-array messages field alone',
  foldDeveloperRole(Buffer.from('{"messages":{"role":"developer"}}')), null)
check('foldDeveloperRole leaves a body without developer alone',
  foldDeveloperRole(Buffer.from('{"messages":[{"role":"user","content":"hi"}]}')), null)
check('foldDeveloperRole leaves the word developer in content alone',
  foldDeveloperRole(Buffer.from('{"messages":[{"role":"user","content":"developer"}]}')), null)
const escapedRole = foldDeveloperRole(Buffer.from('{"messages":[{"role":"develop\\u0065r","content":"x"}]}'))
check('foldDeveloperRole still finds an escaped developer role', escapedRole?.folded, 1)
check('and folds the escaped role to system',
  escapedRole === null ? null : JSON.parse(escapedRole.payload.toString('utf8')).messages[0].role, 'system')

const chatBody = JSON.stringify({
  model: 'deepseek-v4.1-flash',
  messages: [
    { role: 'developer', content: 'answer as terse as possible', name: 'policy' },
    { role: 'user', content: '你好，世界' },
    { role: 'assistant', content: 'hello' },
  ],
  temperature: 0.2,
  stream: false,
}, null, 2)
response = await request(relay.port, { method: 'POST', route: '/v1/chat/completions', headers: jsonHeaders, body: chatBody })
check('a chat body with developer is accepted', response.status, 200)
let forwarded = lastSeen()
let forwardedJson = JSON.parse(forwarded.body.toString('utf8'))
check('developer is folded to system', forwardedJson.messages.map(message => message.role), ['system', 'user', 'assistant'])
check('the folded message keeps its other fields', forwardedJson.messages[0],
  { role: 'system', content: 'answer as terse as possible', name: 'policy' })
check('unrelated top-level fields survive',
  { model: forwardedJson.model, temperature: forwardedJson.temperature, stream: forwardedJson.stream },
  { model: 'deepseek-v4.1-flash', temperature: 0.2, stream: false })
check('the rewritten body is framed by content-length', forwarded.headers['content-length'], String(forwarded.body.length))
check('and no transfer-encoding reaches upstream', forwarded.headers['transfer-encoding'], undefined)

response = await request(relay.port, {
  method: 'POST',
  route: '/v1/chat/completions',
  headers: { ...jsonHeaders, 'content-type': 'application/json; charset=utf-8', 'content-encoding': 'Identity' },
  body: chatBody,
})
check('identity encoding still allows the fold',
  JSON.parse(lastSeen().body.toString('utf8')).messages[0].role, 'system')

// A caller may declare trailers while still sending a chunked JSON body.
// Once the relay buffers and restates Content-Length, the Trailer header must
// not be forwarded to Node's request, which would reject it as invalid.
const trailerBody = Buffer.from('{"messages":[{"role":"developer","content":"x"}]}')
response = await request(relay.port, {
  method: 'POST',
  route: '/v1/chat/completions',
  headers: { ...jsonHeaders, trailer: 'x-checksum' },
  body: trailerBody,
})
check('a chunked body with a Trailer header is accepted', response.status, 200)
forwarded = lastSeen()
check('the Trailer declaration is removed after buffering', forwarded.headers.trailer, undefined)
check('the same request is still folded',
  JSON.parse(forwarded.body.toString('utf8')).messages[0].role, 'system')

const exactBytes = Buffer.from('{\n  "model": "m",\n  "messages": [ {"role": "system", "content": "keep  spaces"}, {"role":"user","content":"你好"} ]\n}\n', 'utf8')
response = await request(relay.port, { method: 'POST', route: '/v1/chat/completions', headers: jsonHeaders, body: exactBytes })
check('a body without developer is accepted', response.status, 200)
forwarded = lastSeen()
check('a body without developer is forwarded byte for byte', Buffer.compare(forwarded.body, exactBytes), 0)
check('its buffered length is restated exactly', forwarded.headers['content-length'], String(exactBytes.length))

const objectMessages = Buffer.from('{"model":"m","messages":{"role":"developer","content":"x"}}')
response = await request(relay.port, { method: 'POST', route: '/v1/chat/completions', headers: jsonHeaders, body: objectMessages })
check('a non-array messages field is accepted', response.status, 200)
forwarded = lastSeen()
check('a non-array messages field is forwarded byte for byte', Buffer.compare(forwarded.body, objectMessages), 0)

const escapedText = Buffer.from(String.raw`{"model":"m","messages":[{"role":"user","content":"\u4f60\u597d"}]}`)
response = await request(relay.port, { method: 'POST', route: '/v1/chat/completions', headers: jsonHeaders, body: escapedText })
check('a body with escapes but no developer is accepted', response.status, 200)
forwarded = lastSeen()
check('and is still forwarded byte for byte', Buffer.compare(forwarded.body, escapedText), 0)

const notJson = Buffer.from('developer but this is not JSON')
response = await request(relay.port, { method: 'POST', route: '/v1/chat/completions', headers: jsonHeaders, body: notJson })
check('a non-JSON chat body is accepted', response.status, 200)
forwarded = lastSeen()
check('a non-JSON chat body is forwarded byte for byte', Buffer.compare(forwarded.body, notJson), 0)

const wrongTypeBody = Buffer.from('{"messages":[{"role":"developer","content":"x"}]}')
response = await request(relay.port, {
  method: 'POST',
  route: '/v1/chat/completions',
  headers: { authorization: 'Bearer relay-key', 'content-type': 'text/plain; charset=utf-8' },
  body: wrongTypeBody,
})
check('a non-JSON content-type is accepted', response.status, 200)
forwarded = lastSeen()
check('a non-JSON content-type is forwarded byte for byte', Buffer.compare(forwarded.body, wrongTypeBody), 0)
check('a non-JSON content-type keeps its streaming framing', forwarded.headers['transfer-encoding'], 'chunked')
check('the developer role survives untouched', JSON.parse(forwarded.body.toString('utf8')).messages[0].role, 'developer')

const responsesBody = Buffer.from('{"model":"m","input":[{"role":"developer","content":"x"}],"messages":[{"role":"developer","content":"y"}]}')
response = await request(relay.port, { method: 'POST', route: '/v1/responses', headers: jsonHeaders, body: responsesBody })
check('the responses API is accepted', response.status, 200)
forwarded = lastSeen()
check('/v1/responses is forwarded byte for byte', Buffer.compare(forwarded.body, responsesBody), 0)
check('/v1/responses keeps its developer role', JSON.parse(forwarded.body.toString('utf8')).messages[0].role, 'developer')
check('/v1/responses keeps its streaming framing', forwarded.headers['transfer-encoding'], 'chunked')

const compressedBody = zlib.gzipSync(Buffer.from('{"messages":[{"role":"developer","content":"x"}]}'))
response = await request(relay.port, {
  method: 'POST',
  route: '/v1/chat/completions',
  headers: { ...jsonHeaders, 'content-encoding': 'gzip' },
  body: compressedBody,
})
check('a compressed chat body is accepted', response.status, 200)
forwarded = lastSeen()
check('a compressed chat body is forwarded byte for byte', Buffer.compare(forwarded.body, compressedBody), 0)
check('a compressed chat body is not rewritten',
  JSON.parse(zlib.gunzipSync(forwarded.body).toString('utf8')).messages[0].role, 'developer')

// A tiny cap keeps the overflow check fast and deterministic; the shipped
// default is 16 MiB, and this exercises the same readBody branch.
const smallRelay = await startChanRelay({
  config: () => ({ enabled: true, host: '127.0.0.1', port: 0, lanKey: 'relay-key', gatewayHost: '127.0.0.1', gatewayPort, gatewayKey: 'gw-secret' }),
  log: () => {},
  requestBodyLimit: 1024,
})
const seenBeforeOversize = seenRequests.length
response = await request(smallRelay.port, {
  method: 'POST',
  route: '/v1/chat/completions',
  headers: jsonHeaders,
  body: Buffer.alloc(2048, 0x20),
})
check('an over-limit chat body is refused with 413', response.status, 413)
check('the 413 asks for the connection to close', response.headers.connection, 'close')
check('the 413 is an OpenAI-shaped error', JSON.parse(response.body.toString('utf8'))?.error?.code, 'invalid_request_error')
check('an over-limit body never reaches the gateway', seenRequests.length, seenBeforeOversize)
await smallRelay.close()

// Re-serialising JSON can grow the body (1e-6 becomes 0.000001). The limit
// must also apply to the bytes actually sent upstream, not just the input.
const rewriteBody = Buffer.from('{"messages":[{"role":"developer","content":"x"}],"value":1e-6}')
const rewriteRelay = await startChanRelay({
  config: () => ({ enabled: true, host: '127.0.0.1', port: 0, lanKey: 'relay-key', gatewayHost: '127.0.0.1', gatewayPort, gatewayKey: 'gw-secret' }),
  log: () => {},
  requestBodyLimit: rewriteBody.length,
})
const seenBeforeRewrite = seenRequests.length
response = await request(rewriteRelay.port, {
  method: 'POST',
  route: '/v1/chat/completions',
  headers: jsonHeaders,
  body: rewriteBody,
})
check('a rewrite that grows past the body limit is refused with 413', response.status, 413)
check('the rewritten over-limit error asks to close', response.headers.connection, 'close')
check('the rewritten over-limit body never reaches the gateway', seenRequests.length, seenBeforeRewrite)
await rewriteRelay.close()

// ── the switches: disabled relay, missing gateway credential ─────────────────
let disabled = true
const offRelay = await startChanRelay({
  config: () => ({ enabled: !disabled, host: '127.0.0.1', port: 0, lanKey: 'k', gatewayHost: '127.0.0.1', gatewayPort, gatewayKey: 'gw-secret' }),
  log: () => {},
})
response = await call(`/v1/models`.replace(String(relay.port), String(offRelay.port)), { authorization: 'Bearer k' }).catch(() => null)
// The off-switch answers on its own port.
response = await fetch(`http://127.0.0.1:${offRelay.port}/v1/models`, { headers: { authorization: 'Bearer k' } })
check('a switched-off relay answers 503', response.status, 503)
await offRelay.close()

const noKeyRelay = await startChanRelay({
  config: () => ({ enabled: true, host: '127.0.0.1', port: 0, lanKey: 'k', gatewayHost: '127.0.0.1', gatewayPort, gatewayKey: '' }),
  log: () => {},
})
response = await fetch(`http://127.0.0.1:${noKeyRelay.port}/v1/models`, { headers: { authorization: 'Bearer k' } })
check('a relay with no gateway credential fails closed (503), not open', response.status, 503)
await noKeyRelay.close()

// A key that was never generated (or was cleared by an edit) must not read as
// "any key accepts": `keyMatches('', '')` is true, so this door leaked the
// gateway's own credential to any caller that sent no credential at all.
const openKeyRelay = await startChanRelay({
  config: () => ({ enabled: true, host: '127.0.0.1', port: 0, lanKey: '', gatewayHost: '127.0.0.1', gatewayPort, gatewayKey: 'gw-secret' }),
  log: () => {},
})
const seenBeforeOpenKey = seenRequests.length
const withoutKey = await fetch(`http://127.0.0.1:${openKeyRelay.port}/v1/models`)
check('a relay with no configured key refuses a caller that sends none', withoutKey.status, 401)
check('and such a caller never reaches the gateway', seenRequests.length, seenBeforeOpenKey)
await openKeyRelay.close()

await relay.close()
await new Promise(resolve => gateway.close(resolve))

// ── teardown under active SSE stream and idle keep-alive sockets ─────────────
// Settings saves that rebind host/port (and plugin disposal) await `close()`.
// Without closing active and idle connections, a single open SSE stream or
// keep-alive socket stalls `server.close()` and deadlocks relay sync.
{
  let upstreamClosed = false
  const streamGateway = http.createServer((req, res) => {
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' })
      res.end('{"object":"list","data":[]}')
      return
    }
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' })
    res.write(': open\n\n')
    res.once('close', () => { upstreamClosed = true })
  })
  const streamGatewayPort = await listen(streamGateway)
  const closeWithTimeout = (handle, ms = 1500) => Promise.race([
    handle.close().then(() => true),
    new Promise(resolve => setTimeout(() => resolve(false), ms)),
  ])

  // 1) An in-flight SSE stream must not block teardown, and tearing down the
  // relay must also abort the upstream hop rather than leaking it.
  const streamRelay = await startChanRelay({
    config: () => ({ enabled: true, host: '127.0.0.1', port: 0, lanKey: 'k', gatewayHost: '127.0.0.1', gatewayPort: streamGatewayPort, gatewayKey: 'gw-secret' }),
    log: () => {},
  })
  const streamReq = http.request({
    host: '127.0.0.1',
    port: streamRelay.port,
    method: 'POST',
    path: '/v1/chat/completions',
    headers: { authorization: 'Bearer k', 'content-type': 'application/json' },
  })
  streamReq.on('error', () => {})
  const firstFrame = new Promise((resolve, reject) => {
    streamReq.once('response', res => {
      res.on('error', () => {})
      res.once('data', chunk => resolve({ status: res.statusCode, chunk: chunk.toString('utf8') }))
    })
    streamReq.once('error', reject)
  })
  streamReq.end('{"model":"m","messages":[{"role":"user","content":"hi"}],"stream":true}')
  const opened = await firstFrame
  check('teardown fixture opened a live SSE stream through the relay', [opened.status, opened.chunk.includes(': open')], [200, true])

  const streamClosed = await closeWithTimeout(streamRelay)
  check('close() completes promptly while an SSE stream is active', streamClosed, true)
  await new Promise(resolve => setTimeout(resolve, 100))
  check('closing the relay also tears down the upstream stream request', upstreamClosed, true)
  streamReq.destroy()

  // 2) An idle HTTP/1.1 keep-alive socket must not hold close() open either.
  const keepAliveRelay = await startChanRelay({
    config: () => ({ enabled: true, host: '127.0.0.1', port: 0, lanKey: 'k', gatewayHost: '127.0.0.1', gatewayPort: streamGatewayPort, gatewayKey: 'gw-secret' }),
    log: () => {},
  })
  const keepAliveAgent = new http.Agent({ keepAlive: true })
  const kaStatus = await new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port: keepAliveRelay.port,
      method: 'GET',
      path: '/v1/models',
      headers: { authorization: 'Bearer k', connection: 'keep-alive' },
      agent: keepAliveAgent,
    }, res => {
      res.resume()
      res.once('end', () => resolve(res.statusCode))
    })
    req.once('error', reject)
    req.end()
  })
  check('keep-alive fixture completed a request over a pooled socket', kaStatus, 200)
  const keepAliveClosed = await closeWithTimeout(keepAliveRelay)
  check('close() completes promptly with an idle keep-alive connection', keepAliveClosed, true)
  const secondClose = await closeWithTimeout(keepAliveRelay)
  check('calling close() a second time is idempotent', secondClose, true)
  keepAliveAgent.destroy()

  streamGateway.closeAllConnections?.()
  await new Promise(resolve => streamGateway.close(resolve))
}

// ── the credential lookup: env outranks the file, both are read fresh ────────
const home = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-chan-relay-'))
check('no file and no env means no credential', chanGatewayCredential({ home, env: {} }), null)
fs.mkdirSync(path.join(home, 'openai-gateway'))
fs.writeFileSync(path.join(home, 'openai-gateway', 'api-key'), 'file-key\n', 'utf8')
check('the gateway key file is found under the dsh home',
  chanGatewayCredential({ home, env: {} }), { key: 'file-key', fromEnv: false, path: path.join(home, 'openai-gateway', 'api-key') })
check('an env override outranks the file',
  chanGatewayCredential({ home, env: { DSH_OPENAI_GATEWAY_API_KEY: 'env-key' } }), { key: 'env-key', fromEnv: true, path: null })
fs.rmSync(home, { recursive: true, force: true })

const homes = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-channel-homes-'))
try {
  const envHome = path.join(homes, 'env')
  const profileHome = path.join(homes, 'profile')
  const overrideHome = path.join(homes, 'override')
  for (const [directory, key] of [[envHome, 'wrong-profile-key'], [profileHome, 'profile-key'], [overrideHome, 'override-key']]) {
    fs.mkdirSync(path.join(directory, 'openai-gateway'), { recursive: true })
    fs.writeFileSync(path.join(directory, 'openai-gateway', 'api-key'), `${key}\n`)
  }
  const env = { DSH_HOME: envHome }
  check('a missing profileContext falls back to DSH_HOME', chanGatewayHome({ env }), envHome)
  check('profileContext.home outranks a different DSH_HOME',
    chanGatewayCredential({ profileContext: { home: profileHome }, env })?.key, 'profile-key')
  check('the channel state override outranks profileContext.home',
    chanGatewayCredential({ profileContext: { home: profileHome }, env: { ...env, DSH_CHANNEL_PACK_STATE_DIR: ` ${overrideHome} ` } })?.key, 'override-key')
  check('the env API key still outranks all directory sources',
    chanGatewayCredential({ profileContext: { home: profileHome }, env: { ...env, DSH_OPENAI_GATEWAY_API_KEY: 'override-api-key' } })?.key, 'override-api-key')
  check('a profile with no key must not use another home credential',
    chanGatewayCredential({ profileContext: { home: path.join(homes, 'missing') }, env }), null)
} finally {
  fs.rmSync(homes, { recursive: true, force: true })
}

check('the gateway port reads the env override', chanGatewayPort({ DSH_OPENAI_GATEWAY_PORT: '9001' }), 9001)
check('a bad port falls back to the default rather than guessing', chanGatewayPort({ DSH_OPENAI_GATEWAY_PORT: 'not-a-port' }), 8326)
check('the gateway is on unless explicitly disabled', [
  chanGatewayEnabled({}),
  chanGatewayEnabled({ DSH_OPENAI_GATEWAY_ENABLED: '0' }),
  chanGatewayEnabled({ DSH_OPENAI_GATEWAY_ENABLED: 'false' }),
], [true, false, false])

console.log(checks.join('\n'))
console.log(`${checks.filter(l => l.startsWith('ok')).length} check(s) passed`)
