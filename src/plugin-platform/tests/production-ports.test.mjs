// governance: not-registered Imports sibling ofm-extensions/packages/middleware-powercontext/protocol.mjs and requires absent transport/tests/fixtures/loopback-cert.pem and loopback-key.pem.
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import https from 'node:https'
import net from 'node:net'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import { productionFactoryOptions, powerContextHost } from '../production-ports.mjs'
import { readProductionBundle, writeProductionBundleArchive, defaultProductionBundleRoot } from '../production-bundle.mjs'
import * as powercontext from '../../../../ofm-extensions/packages/middleware-powercontext/protocol.mjs'

const manifest = { permissions: { network: [] }, contributes: { agents: [{ permissions: ['configuration.write'] }] } }
const ports = (packageId, integrations = {}, extra = {}) => productionFactoryOptions({ packageId, manifest,
  common: { configuration: {}, authPorts: {}, clock: Date.now }, integrations, ...extra })

test('native agent authorization defaults to deny and forwards only declared scoped requests', async () => {
  const input = { packageId: 'agent-agy', permission: 'configuration.write' }, seen = []
  assert.equal(ports('agent-agy').authorize(input), false)
  const configured = ports('agent-agy', { authorize: (request, context) => { seen.push([request, context]); return true },
    nativeConfiguration: { snapshot: async value => ({ revision: value }) } })
  assert.equal(configured.authorize({ ...input, packageId: 'other' }), false)
  assert.equal(configured.authorize({ ...input, permission: 'filesystem.write' }), false)
  assert.equal(configured.authorize(input, { requestId: 'one' }), true)
  assert.deepEqual(seen, [[input, { requestId: 'one' }]])
  assert.deepEqual(await configured.configuration.snapshot(3), { revision: 3 })
  assert.throws(() => configured.configuration.apply({}), /NATIVE_NATIVECONFIGURATION_NOT_READY/)
})

test('page read models and specialized ports call the embedding host, never synthesize receipts', async () => {
  const configured = ports('page-agent-console', { agentConsole: { query: async input => ({ count: input.limit }) } })
  assert.deepEqual(await configured.agentConsole.query({ limit: 2 }), { count: 2 })
  assert.throws(() => ports('page-agent-console').agentConsole.query({}), /NOT_READY/)
  const sso = ports('aws-bedrock-sso', { awsSso: { authorize: async () => ({ state: 'synthetic-fixture' }) } })
  assert.deepEqual(await sso.awsSso.authorize(), { state: 'synthetic-fixture' })
  assert.throws(() => sso.awsSso.credentialsFor({}), /NOT_READY/)
})

test('PowerContext bridge recalls over real loopback HTTP and keeps remote and capture opt-ins', async t => {
  const hits = []
  const server = http.createServer(async (req, res) => {
    let bytes = ''; for await (const chunk of req) bytes += chunk
    hits.push({ path: req.url, body: JSON.parse(bytes), authorization: req.headers.authorization })
    res.setHeader('content-type', 'application/json')
    if (req.url.endsWith('resolve')) return res.end(JSON.stringify({ scope_id: 'fixture-scope' }))
    if (req.url.endsWith('prepare')) return res.end(JSON.stringify({ schema: 'powercontext.prepared-context.v1', status: 'ready', content: 'fixture context', content_bytes: 15 }))
    res.writeHead(404).end('{}')
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => server.close(resolve)))
  const configuration = { serverUrl: `http://127.0.0.1:${server.address().port}/`, authorization: 'Bearer synthetic-fixture' }
  const event = { type: 'messages', sessionId: 'private-session', payload: [{ role: 'user', content: 'query' }] }
  const remote = powerContextHost(powercontext, { configuration, approvedOrigins: [], origin: 'unknown' })
  assert.deepEqual(await remote.services.hooks.handle(event, {}, { id: 'recall' }), { payload: event.payload })
  assert.equal(hits.length, 0)
  const local = powerContextHost(powercontext, { configuration, approvedOrigins: [], origin: 'local' })
  const result = await local.services.hooks.handle(event, {}, { id: 'recall' })
  assert.match(result.payload[0].content, /fixture context/)
  assert.ok(hits.length >= 2)
  assert.equal(hits[0].authorization, 'Bearer synthetic-fixture')
  assert.equal(JSON.stringify(hits).includes('private-session'), false)
  await local.services.hooks.handle({ ...event, type: 'turn-end', payload: { state: 'succeeded' } }, {}, { id: 'capture-turn-end' })
  assert.equal(hits.some(row => row.path.endsWith('sources/content')), false)
  assert.throws(() => powerContextHost(powercontext, { configuration: { serverUrl: 'https://ungranted.invalid' }, approvedOrigins: [] }), /NATIVE_NETWORK_GRANT_REQUIRED/)
})

test('production factory options keep private transport configuration out of package options', () => {
  const network = { tls: { ca: 'private-host-ca' } }
  const environment = { HTTPS_PROXY: 'http://proxy-user:private-token@proxy.invalid:8080' }
  const resolveNetwork = async () => ({ resolve: { 'fixture.test': '127.0.0.1' } })
  const configured = productionFactoryOptions({
    packageId: 'fixture-provider',
    manifest: { permissions: { network: ['https://fixture.test'] }, contributes: { agents: [] } },
    common: { configuration: {}, authPorts: {}, clock: Date.now, network, environment, resolveNetwork },
    transportOptions: { network, environment, resolveNetwork },
  })

  for (const key of ['network', 'environment', 'resolveNetwork', 'transportOptions']) {
    assert.equal(Object.hasOwn(configured, key), false, `package options must not expose ${key}`)
  }
  assert.equal(JSON.stringify(configured).includes('private-token'), false)
})

test('production HTTP adapter carries host TLS, proxy, and resolver settings without widening origins', async t => {
  const cert = fs.readFileSync(new URL('../transport/tests/fixtures/loopback-cert.pem', import.meta.url))
  const key = fs.readFileSync(new URL('../transport/tests/fixtures/loopback-key.pem', import.meta.url))
  const sockets = new Set(), requests = [], tunnels = []
  const maxJsonBytes = 256 * 1024
  const makeJson = byteLength => Buffer.from(JSON.stringify({ data: 'x'.repeat(byteLength - 11) }))
  const exactJson = makeJson(maxJsonBytes), oversizedJson = makeJson(maxJsonBytes + 1)
  assert.equal(exactJson.length, maxJsonBytes)
  assert.equal(oversizedJson.length, maxJsonBytes + 1)
  const gzipBodies = new Map([
    ['/gzip-exact', gzipSync(exactJson, { level: 0 })],
    ['/gzip-over', gzipSync(oversizedJson, { level: 0 })],
  ])
  assert.ok(gzipBodies.get('/gzip-exact').length > maxJsonBytes, 'fixture wire length must exceed the decoded-byte limit')
  const track = server => server.on('connection', socket => {
    sockets.add(socket)
    socket.once('close', () => sockets.delete(socket))
  })
  const target = https.createServer({ cert, key }, (request, response) => {
    requests.push({ url: request.url, signer: request.headers['x-host-signer'] })
    const compressed = gzipBodies.get(request.url)
    if (compressed) {
      response.writeHead(200, {
        'content-type': 'application/json',
        'content-encoding': 'gzip',
        'content-length': compressed.length,
      })
      response.end(compressed)
      return
    }
    response.setHeader('content-type', 'application/json')
    response.end('{"ok":true}')
  })
  track(target)
  await new Promise((resolve, reject) => { target.once('error', reject); target.listen(0, '127.0.0.1', resolve) })

  const proxy = http.createServer()
  track(proxy)
  proxy.on('connect', (request, client, head) => {
    tunnels.push(request.url)
    const port = Number(request.url.slice(request.url.lastIndexOf(':') + 1))
    const upstream = net.connect(port, '127.0.0.1')
    sockets.add(upstream)
    upstream.once('close', () => sockets.delete(upstream))
    upstream.once('connect', () => {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head.length) upstream.write(head)
      client.pipe(upstream)
      upstream.pipe(client)
    })
    upstream.on('error', () => client.destroy())
    client.on('error', () => upstream.destroy())
  })
  await new Promise((resolve, reject) => { proxy.once('error', reject); proxy.listen(0, '127.0.0.1', resolve) })
  t.after(async () => {
    for (const socket of sockets) socket.destroy()
    await Promise.all([target, proxy].map(server => new Promise(resolve => server.close(resolve))))
  })

  const origin = `https://fixture.test:${target.address().port}`
  let resolverCalls = 0
  const auth = {
    network: { tls: { ca: cert } },
    environment: { HTTPS_PROXY: `http://127.0.0.1:${proxy.address().port}`, NO_PROXY: '' },
    resolveNetwork: async accountRef => {
      resolverCalls++
      assert.equal(accountRef, undefined)
      return { resolve: { 'fixture.test': '127.0.0.1' } }
    },
  }
  const configured = productionFactoryOptions({
    packageId: 'fixture-provider',
    manifest: { permissions: { network: [origin] }, contributes: { agents: [] } },
    common: { configuration: {}, authPorts: {}, clock: Date.now },
    transportOptions: auth,
  })
  const result = await configured.adapters.http.json(`${origin}/identity`, { headers: { 'x-host-signer': 'fixture-signed' } })

  assert.deepEqual(result.body, { ok: true }, 'host-provided CA must allow the synthetic HTTPS certificate')
  assert.equal(resolverCalls, 1, 'the host resolveNetwork callback must be used for the transport request')
  assert.deepEqual(tunnels, [`127.0.0.1:${target.address().port}`], 'the host HTTPS_PROXY setting must route through the configured proxy after host resolution')
  assert.equal(requests[0].signer, 'fixture-signed', 'the host signer must still apply private request headers')

  const exact = await configured.adapters.http.json(`${origin}/gzip-exact`, { maxResponseBytes: maxJsonBytes })
  assert.equal(Buffer.byteLength(JSON.stringify(exact.body)), maxJsonBytes, 'gzip JSON at the decoded-byte limit must be accepted')
  await assert.rejects(
    configured.adapters.http.json(`${origin}/gzip-over`, { maxResponseBytes: maxJsonBytes }),
    error => error.code === 'INVALID_RESPONSE',
    'gzip JSON one decoded byte over the limit must be rejected',
  )

  const authorizedRequests = requests.length
  const authorizedTunnels = tunnels.length
  await assert.rejects(configured.adapters.http.json('https://ungranted.invalid/identity'), error => error.code === 'NETWORK_DENIED')
  assert.equal(requests.length, authorizedRequests, 'an origin outside the package manifest must not reach the network')
  assert.equal(tunnels.length, authorizedTunnels)
})

test('default bundle expands immutable shipped bytes without a sibling builder', () => {
  const loaded = readProductionBundle()
  assert.equal(loaded.packages.length, 22)
  assert.equal(loaded.files.length, 2)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-corrupt-bundle-'))
  try {
    for (const file of loaded.files) fs.copyFileSync(path.join(defaultProductionBundleRoot(), file), path.join(root, file))
    const archive = writeProductionBundleArchive(root)
    assert.deepEqual(fs.readFileSync(archive), fs.readFileSync(path.join(defaultProductionBundleRoot(), path.basename(archive))))
    assert.equal(readProductionBundle(root).digest, loaded.digest)
    const corrupt = path.join(root, 'corrupt'); fs.mkdirSync(corrupt)
    fs.copyFileSync(path.join(root, 'active.json'), path.join(corrupt, 'active.json'))
    fs.writeFileSync(path.join(corrupt, path.basename(archive)), 'invalid gzip')
    assert.throws(() => readProductionBundle(corrupt))
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
