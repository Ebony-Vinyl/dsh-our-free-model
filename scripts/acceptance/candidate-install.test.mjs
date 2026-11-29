// Actual shipped host + real signed fixture registry/artifacts; no live account.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { startStandalone } from '../../packages/standalone/service.mjs'
import { fixture } from '../../src/plugin-platform/install/tests/fixtures.mjs'
import { minimalManifest } from '../../packages/plugin-sdk/src/vectors.mjs'

test('actual standalone installs signed artifacts, gates a batch, updates, restores builtin and reopens committed bytes', { timeout: 180000 }, async t => {
  const cleanups = []
  t.after(async () => { const failures = []; for (const cleanup of cleanups.reverse()) { try { await cleanup() } catch (error) { failures.push(error) } }; if (failures.length) throw new AggregateError(failures, 'Candidate install fixture cleanup failed') })
  const manifest = structuredClone(minimalManifest)
  manifest.id = 'fixture-market'
  manifest.contributes.providers[0].id = manifest.id
  manifest.contributes.tools = [{ id: 'version', name: 'Fixture version', description: 'Returns actually running artifact version', inputSchema: {}, permissions: ['tools.execute'], accountRequired: false, idempotent: true }]
  const main = 'export function createPlugin(ctx){return {providers:{[ctx.packageId]:{echo(){return ctx.version}}},tools:{version:{call(){return {version:ctx.version}}}}}}'
  const h = await fixture({ after: fn => cleanups.push(fn) }, ['1.0.0', '2.0.0'].map(version => ({ id: manifest.id, version, manifest: { ...manifest, version }, main })))
  const originalFetch = globalThis.fetch
  globalThis.fetch = (input, init) => ['127.0.0.1', 'localhost', '[::1]'].includes(new URL(input instanceof Request ? input.url : String(input)).hostname) ? originalFetch(input, init) : Promise.resolve(Response.json({ data: [] }))
  let service, pausing = false, prepared, release
  const reached = new Promise(resolve => { prepared = resolve }), resumed = new Promise(resolve => { release = resolve })
  cleanups.push(async () => { release(); try { await service?.close() } finally { globalThis.fetch = originalFetch } })
  const nativeCandidate = { id: 'signed-install-fixture', purpose: 'mechanism-fixtures', environment: {}, permissionGrants: { [manifest.id]: ['tools.execute'] }, installation: {
    catalog: { sources: h.catalogOptions.sources, trust: h.trust, grants: h.grants, environment: {}, network: { proxy: null }, limits: { timeoutMs: 3000 } },
    initialRequests: [{ id: manifest.id, version: '1.0.0', builtin: true }],
    authorize: async ({ resolution }) => h.built.some(row => row.digest === resolution.artifactDigest),
    onPhase: async row => { if (pausing && row.phase === 'prepared') { prepared(); await resumed } },
  } }
  const dataDir = path.join(h.root, 'actual-host')
  const start = async () => {
    service = await startStandalone({ dataDir, port: 0, refresh: false, nativeCandidate, logger: { warn() {} } })
    const prefix = service.url + '/api/management', keys = JSON.parse(fs.readFileSync(service.keyFile))
    const login = await fetch(prefix + '/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: keys.managementKey }) })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie').split(';')[0]
    return (method, params = {}) => fetch(prefix + '/native/rpc', { method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ method, packageId: manifest.id, providerId: manifest.id, params }) })
  }
  let rpc = await start()
  const version = async () => {
    const response = await rpc('tools.call', { name: `${manifest.id}/version`, input: {} })
    assert.equal(response.status, 200)
    return (await response.json()).result.version
  }
  assert.equal(await version(), '1.0.0')
  const catalog = await (await rpc('sources.versions', { id: manifest.id })).json()
  assert.equal(catalog.items.length, 2); assert.ok(catalog.items.every(row => row.provenance.trust === 'SIGNED_AUTHORITY'))
  const plan = await (await rpc('packages.plan', { requests: [{ id: manifest.id, version: '2.0.0' }] })).json()
  assert.ok(plan.id)
  pausing = true
  const applying = rpc('packages.apply', { planId: plan.id })
  let timer
  try { await Promise.race([reached, new Promise((_resolve, reject) => { timer = setTimeout(() => reject(new Error('install did not reach prepared')), 30000) })]) } finally { clearTimeout(timer) }
  assert.equal((await rpc('tools.call', { name: `${manifest.id}/version`, input: {} })).status, 503)
  release(); pausing = false
  const updated = await applying; assert.equal(updated.status, 200)
  assert.equal((await updated.json()).packages[0].version, '2.0.0'); assert.equal(await version(), '2.0.0')
  assert.equal((await rpc('packages.apply', { planId: plan.id })).status, 400)
  assert.equal((await rpc('packages.rollback', { id: manifest.id })).status, 200); assert.equal(await version(), '1.0.0')
  assert.equal((await rpc('packages.update', { ids: [manifest.id] })).status, 200); assert.equal(await version(), '2.0.0')
  assert.equal((await rpc('packages.uninstall', { id: manifest.id })).status, 200); assert.equal(await version(), '1.0.0')
  assert.equal((await rpc('packages.disable', { id: manifest.id })).status, 200)
  assert.equal((await rpc('tools.list')).status, 403)
  assert.equal((await rpc('packages.enable', { id: manifest.id })).status, 200); assert.equal(await version(), '1.0.0')
  await service.close(); service = null
  const sourceHits = h.hits.length
  rpc = await start()
  assert.equal(h.hits.length, sourceHits, 'restore must not fetch/replay installation side effects')
  assert.equal(await version(), '1.0.0')
  const restored = await (await rpc('packages.status')).json()
  assert.equal(restored.packages[0].artifactDigest, h.built[0].digest)
  assert.equal(restored.verifier.sdkArtifactDigest, JSON.parse(fs.readFileSync(new URL('../../src/plugin-platform/artifacts/consumer/sdk/sdk.lock.json', import.meta.url))).artifactDigest)
})
