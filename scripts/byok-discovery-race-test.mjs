/** A provider's discovered models and test verdict belong to the endpoint/key used to read them. */
import assert from 'node:assert/strict'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { callRoute, fakeContext, until } from './lib/fake-kernel.mjs'

const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-byok-race-'))
const started = Promise.withResolvers()
const release = Promise.withResolvers()
let hold = false
let providerGets = 0
const provider = http.createServer(async (req, res) => {
  const url = req.url
  if (req.method !== 'GET' || !url.endsWith('/models')) return res.writeHead(404).end()
  let ids = []
  if (url.startsWith('/old/')) {
    providerGets++
    if (hold) {
      started.resolve()
      await release.promise
      ids = ['stale-endpoint-model']
    } else ids = ['old-endpoint-model']
  }
  if (url.startsWith('/new/')) {
    providerGets++
    ids = ['new-endpoint-model']
  }
  res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: ids.map(id => ({ id })) }))
})
provider.listen(0, '127.0.0.1')
await once(provider, 'listening')
const base = 'http://127.0.0.1:' + provider.address().port
process.env.DSH_HOME = directory
process.env.OUR_FREE_MODEL_BASE = base + '/unused'
process.env.OUR_FREE_MODEL_KILO_BASE = base + '/unused'
const { apply, inject } = await import('../index.js')
const routes = []
const ctx = fakeContext({ inject, mounted: ['llm', 'webServer', 'timer', 'connection', 'attachments'], onRegister: route => routes.push(route) })
try {
  apply(ctx, {})
  const api = () => routes.find(route => route.kind === 'prefix')?.handler
  await until(() => api() !== undefined, { what: 'the management API', timeoutMs: 5000 })
  const post = (url, params = {}) => callRoute(api(), 'POST', '/api/our-free-model' + url, { providerId: 'groq', ...params })
  const save = async options => {
    const output = await post('/providers', options)
    assert.equal(output.status, 200)
    return output.json.aggregate.providers.groq
  }
  await save({ enabled: true, baseUrl: base + '/old', apiKey: 'first-fixture-key' })
  assert.equal(providerGets, 0, 'saving must not contact the provider')
  assert.deepEqual((await post('/providers/discover')).json.models, ['old-endpoint-model'])
  assert.equal((await post('/providers/test')).json.ok, true)
  const unchanged = await save({ enabled: true })
  assert.deepEqual(unchanged.discovered, ['old-endpoint-model'])
  assert.equal(unchanged.lastTest.ok, true)

  hold = true
  const obsolete = post('/providers/discover')
  await until(() => providerGets === 3, { what: 'the pending old listing', timeoutMs: 3000 })
  await started.promise
  const moved = await save({ baseUrl: base + '/new' })
  assert.deepEqual(moved.discovered, [])
  assert.equal(moved.lastTest, null)
  assert.equal(providerGets, 3)
  assert.deepEqual((await post('/providers/discover')).json.models, ['new-endpoint-model'])
  release.resolve()
  assert.equal((await obsolete).status, 409)
  const configured = await callRoute(api(), 'GET', '/api/our-free-model/providers?id=groq')
  assert.deepEqual(configured.json.configured.discovered, ['new-endpoint-model'])

  const rotated = await save({ apiKey: 'another-fixture-key', models: ['manual-model'] })
  assert.deepEqual(rotated.discovered, [])
  assert.deepEqual(rotated.models, ['manual-model'])
  assert.equal(providerGets, 4)
  console.log('ok BYOK provider evidence follows the endpoint and key, with no request on save')
} finally {
  release.resolve()
  for (const dispose of ctx.__disposers.reverse()) await dispose()
  provider.closeAllConnections()
  await new Promise(resolve => provider.close(resolve))
  fs.rmSync(directory, { recursive: true, force: true })
}
