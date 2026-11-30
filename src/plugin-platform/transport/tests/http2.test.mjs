import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http2 from 'node:http2'
import { createTransport } from '../index.mjs'

test('trusted HTTP2 uses verified TLS and binary signing through the existing streaming transport', async t => {
  const cert = fs.readFileSync(new URL('../../../../test-fixtures/transport/loopback-cert.pem', import.meta.url)), key = fs.readFileSync(new URL('../../../../test-fixtures/transport/loopback-key.pem', import.meta.url))
  const server = http2.createSecureServer({ cert, key }), sessions = new Set(), seen = []
  server.on('session', session => { sessions.add(session); session.on('error', () => {}); session.on('close', () => sessions.delete(session)) })
  server.on('stream', async (stream, headers) => {
    const chunks = []; for await (const chunk of stream) chunks.push(chunk)
    seen.push({ headers, body: Buffer.concat(chunks).toString('hex'), protocol: stream.session.socket.alpnProtocol })
    stream.respond({ ':status': 200, 'content-type': 'text/event-stream' })
    stream.end('data: cHJvdG9idWY=\n\n')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(async () => { for (const session of sessions) session.destroy(); await new Promise(resolve => server.close(resolve)) })
  const origin = `https://127.0.0.1:${server.address().port}`, transport = createTransport({ allowedOrigins: [origin], environment: {}, network: { tls: { ca: cert } }, signers: { protobuf: draft => ({ ...draft, headers: { 'content-type': 'application/x-protobuf' }, body: Buffer.from([0, 1, 255]) }) } })
  t.after(() => transport.shutdown())
  const response = await transport.request({ requestId: 'h2-protobuf', url: origin + '/stream', method: 'POST', transport: 'sse', body: { message: 'private-json-before-signing' } }, { packageId: 'h2-fixture', permissions: { network: [origin] }, requirements: { signer: 'protobuf' }, trustedHttpVersion: '2', timeoutMs: 5000 })
  let text = ''; for await (const bytes of response.body) text += Buffer.from(bytes).toString()
  await response.completion
  assert.equal(text, 'data: cHJvdG9idWY=\n\n'); assert.equal(response.route.httpVersion, '2')
  assert.equal(seen[0].protocol, 'h2'); assert.equal(seen[0].body, '0001ff'); assert.equal(seen[0].headers['content-type'], 'application/x-protobuf')
  assert.equal(seen[0].headers[':path'], '/stream')
  await response.cancel()
})
