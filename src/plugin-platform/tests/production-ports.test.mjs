import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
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
