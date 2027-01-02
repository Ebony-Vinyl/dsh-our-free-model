import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { once } from 'node:events'
import test from 'node:test'
import { createRuntimeStores } from '../src/core/runtime.js'
import { createManagement } from '../packages/standalone/management.mjs'
import { createStandaloneEac } from '../packages/standalone/eac.mjs'
import { freshEacAuthorization } from '../src/aggregate.js'
import { EAC_USER_FILE, writeEacUser } from '../src/eac-user.js'
import { directFetch, eacNetworkDiagnostics, eacProxyStatus, lane, setEacSettingsReader, validateEacEgress } from '../src/eac.js'

const target = 'http://gateway.invalid/eac/auth/status'

async function listen(handler) {
  const server = http.createServer(handler)
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return {
    server,
    address: `http://127.0.0.1:${server.address().port}`,
    async close() {
      server.closeAllConnections()
      await new Promise(resolve => server.close(resolve))
    },
  }
}

test('persisted EAC proxy configuration selects the real request route and keeps credentials private', async () => {
  const saved = {
    fetch: lane.fetch, proxy: lane.proxy,
    httpProxy: process.env.HTTP_PROXY, httpsProxy: process.env.HTTPS_PROXY,
    allProxy: process.env.ALL_PROXY, noProxy: process.env.NO_PROXY,
  }
  const user = 'ofm-fixture-user'
  const password = 'fixture-password-with-reserved-characters'
  const requests = []
  const proxy = await listen((req, res) => {
    requests.push({ url: req.url, auth: req.headers['proxy-authorization'] })
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end('{"authorized":false}')
  })
  const url = `http://${encodeURIComponent(user)}:${encodeURIComponent(password)}@127.0.0.1:${proxy.server.address().port}`
  const settings = { egress: { enabled: true, mode: 'client', url } }
  const release = setEacSettingsReader(() => settings)
  try {
    lane.fetch = null
    lane.proxy = undefined
    delete process.env.HTTP_PROXY; delete process.env.HTTPS_PROXY; delete process.env.ALL_PROXY; delete process.env.NO_PROXY
    const selected = await eacProxyStatus(target)
    assert.deepEqual(selected, { source: 'custom', active: true })
    const response = await directFetch(target, { headers: { accept: 'application/json' } })
    assert.deepEqual(await response.json(), { authorized: false })
    assert.equal(requests.length, 1)
    assert.equal(requests[0].url, target)
    assert.equal(requests[0].auth, `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`)

    const diagnostics = eacNetworkDiagnostics({
      auth: { available: true, checkedAt: Date.now(), network: { gateway: 'reachable', egress: selected } },
      settings,
    })
    assert.equal(diagnostics.gateway, 'reachable')
    assert.equal(diagnostics.egress.source, 'custom')
    assert.ok(!JSON.stringify(diagnostics).includes(password))
    assert.ok(!JSON.stringify(diagnostics).includes(settings.egress.url))

    assert.throws(() => validateEacEgress({ mode: 'client', url: 'file:///etc/passwd' }), error => error.code === 'EAC_EGRESS_INVALID')
    assert.throws(() => validateEacEgress({ mode: 'client', url: 'http://proxy.invalid/path' }), error => error.code === 'EAC_EGRESS_INVALID')
  } finally {
    release()
    lane.fetch = saved.fetch; lane.proxy = saved.proxy
    for (const [key, value] of Object.entries({ HTTP_PROXY: saved.httpProxy, HTTPS_PROXY: saved.httpsProxy, ALL_PROXY: saved.allProxy, NO_PROXY: saved.noProxy })) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    await proxy.close()
  }
})

test('subscription and proxy-auth failures have explicit EAC status codes', async () => {
  const saved = { fetch: lane.fetch, proxy: lane.proxy }
  const unavailable = { egress: { enabled: true, mode: 'subscription', url: 'https://subscription.invalid/token' } }
  const release = setEacSettingsReader(() => unavailable)
  try {
    lane.fetch = null; lane.proxy = undefined
    assert.deepEqual(await eacProxyStatus(target), { source: 'custom', active: false, code: 'EAC_EGRESS_INACTIVE' })
  } finally { release(); lane.fetch = saved.fetch; lane.proxy = saved.proxy }

  const proxy = await listen((_req, res) => {
    res.writeHead(407, { 'proxy-authenticate': 'Basic realm="Fixture"' })
    res.end('private fixture response')
  })
  const settings = { egress: { enabled: true, mode: 'client', url: proxy.address } }
  const restore = setEacSettingsReader(() => settings)
  try {
    lane.fetch = null; lane.proxy = undefined
    await assert.rejects(directFetch(target), error => error.code === 'EAC_EGRESS_AUTH_REQUIRED')
  } finally { restore(); lane.fetch = saved.fetch; lane.proxy = saved.proxy; await proxy.close() }
})

test('EAC status distinguishes HTTP failures from malformed replies, timeouts and verified denials', async t => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-eac-status-'))
  const proxy = lane.proxy
  lane.proxy = null
  let answer
  const eac = createStandaloneEac({
    dataDir, credentialOf: () => ({ mode: 'worker', base: 'https://gateway.invalid/eac/v1' }),
    fetch: async () => answer(),
  })
  t.after(() => {
    eac.dispose()
    lane.proxy = proxy
    fs.rmSync(dataDir, { recursive: true, force: true })
  })
  assert.ok(writeEacUser({ token: 'private detail' }, path.join(dataDir, EAC_USER_FILE)))
  const verified = () => Response.json({ authorized: true, starred: true })
  answer = verified
  assert.equal(freshEacAuthorization(await eac.status()), true)
  const timeout = () => { throw new DOMException('private detail', 'TimeoutError') }
  const socket = code => Object.assign(new Error('private detail'), { code })
  const reset = () => { throw socket('ECONNRESET') }
  const wrappedReset = () => { throw new TypeError('terminated', { cause: socket('ECONNRESET') }) }
  for (const [reply, code, gateway, gatewayStatus] of [
    [() => new Response('private detail', { status: 401 }), 'EAC_AUTH_REQUIRED', 'reachable', 401],
    [() => Response.json({ authorized: true, starred: true, login: 'private detail' }, { status: 403 }), 'EAC_GATEWAY_FORBIDDEN', 'reachable', 403],
    [() => new Response(null, { status: 429 }), 'EAC_GATEWAY_HTTP', 'reachable', 429],
    [() => new Response('private detail', { status: 503 }), 'EAC_GATEWAY_HTTP', 'reachable', 503],
    [() => new Response('private detail'), 'EAC_GATEWAY_INVALID_RESPONSE', 'reachable'],
    [() => Response.json({ authorized: 'false', status: 401 }), 'EAC_GATEWAY_INVALID_RESPONSE', 'reachable'],
    [timeout, 'EAC_GATEWAY_TIMEOUT', 'unreachable'],
    [() => ({ ok: true, status: 200, json: timeout }), 'EAC_GATEWAY_TIMEOUT', 'reachable'],
    [() => { throw new TypeError('fetch failed', { cause: socket('ETIMEDOUT') }) }, 'EAC_GATEWAY_TIMEOUT', 'unreachable'],
    [() => { throw socket('ECONNREFUSED') }, 'EAC_GATEWAY_UNREACHABLE', 'unreachable'],
    [reset, 'EAC_GATEWAY_FAILED', 'unknown'],
    [wrappedReset, 'EAC_GATEWAY_FAILED', 'unknown'],
    [() => ({ ok: true, status: 200, json: reset }), 'EAC_GATEWAY_FAILED', 'reachable'],
    [() => ({ ok: true, status: 200, json: wrappedReset }), 'EAC_GATEWAY_FAILED', 'reachable'],
    [() => { throw new AggregateError([socket('ECONNRESET'), socket('ECONNREFUSED')]) }, 'EAC_GATEWAY_FAILED', 'unknown'],
    [() => { throw new AggregateError([socket('ETIMEDOUT'), socket('ECONNREFUSED')]) }, 'EAC_GATEWAY_UNREACHABLE', 'unreachable'],
  ]) {
    answer = reply
    const auth = await eac.status()
    const diagnostics = eacNetworkDiagnostics({ auth })
    for (const result of [auth.network, diagnostics]) {
      assert.deepEqual([result.code, result.gateway, result.gatewayStatus], [code, gateway, gatewayStatus])
    }
    assert.equal(auth.unverified, true)
    assert.equal(auth.authorized, true, 'keep the local account while verification is pending')
    assert.equal(auth.verificationFailure, gateway === 'unreachable' ? 'gateway-unreachable' : 'temporary')
    assert.equal(freshEacAuthorization(eac.cached()), false)
    assert.ok(!JSON.stringify({ auth, diagnostics }).includes('private detail'))
  }
  answer = () => Response.json({ authorized: false, reason: 'unstarred' })
  const denied = await eac.status()
  assert.deepEqual([denied.authorized, denied.reason, denied.unverified, denied.network.code], [false, 'unstarred', undefined, undefined])
  answer = verified
  assert.equal(freshEacAuthorization(await eac.status()), true)
  assert.equal(eacNetworkDiagnostics({ auth: eac.cached() }).code, '')
})

test('desktop settings persist EAC egress without returning its credentials', async () => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-eac-settings-'))
  const stores = createRuntimeStores({ dataDir, logger: {} })
  stores.settings.update({ managementKey: 'fixture-management-key', forwardKey: 'fixture-forward-key' })
  stores.settings.flush()
  const management = createManagement({
    stores,
    eac: { cached: () => null, status: async () => ({ available: true, authorized: false }) },
    info: () => ({ dataDir, version: 'fixture' }),
    onSettingsChanged: async () => {},
  })
  const server = http.createServer((req, res) => { void management.handleRequest(req, res) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  management.setPort(server.address().port)
  const base = `http://127.0.0.1:${server.address().port}`
  const login = await fetch(`${base}/api/management/session`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ key: 'fixture-management-key' }),
  })
  const cookie = login.headers.get('set-cookie').split(';')[0]
  const address = 'http://fixture-user:fixture-password@127.0.0.1:7890'
  const requestSettings = async patch => fetch(`${base}/api/management/settings`, {
    method: 'POST', headers: { 'content-type': 'application/json', cookie }, body: JSON.stringify({ egress: patch }),
  })
  try {
    const bearerSave = patch => fetch(`${base}/api/management/settings`, {
      method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Bearer fixture-forward-key' }, body: JSON.stringify(patch),
    })
    const original = stores.settings.get().egress
    const forbidden = await bearerSave({ egress: { mode: 'client', enabled: true, url: address, mihomoPath: 'private-path' } })
    assert.equal(forbidden.status, 403)
    assert.deepEqual(stores.settings.get().egress, original)
    const saved = await requestSettings({ enabled: true, mode: 'client', url: address })
    assert.equal(saved.status, 200)
    const payload = await saved.json()
    assert.equal(stores.settings.get().egress.url, address)
    assert.equal(payload.settings.egress.urlLabel, 'http://127.0.0.1:7890')
    assert.equal(payload.settings.egress.hasUrl, true)
    assert.equal(payload.settings.egress.active, true)
    assert.equal(Object.hasOwn(payload.settings.egress, 'mihomoPath'), false)
    const ordinary = await bearerSave({ standaloneProbe: false })
    assert.equal(ordinary.status, 200)
    assert.equal(Object.hasOwn((await ordinary.json()).settings, 'egress'), false)
    assert.ok(!JSON.stringify(payload).includes('fixture-user'))
    assert.ok(!JSON.stringify(payload).includes('fixture-password'))

    const invalid = await requestSettings({ mode: 'client', url: 'file:///etc/passwd' })
    assert.equal(invalid.status, 422)
    assert.equal(stores.settings.get().egress.url, address, 'invalid writes cannot replace the existing proxy')

    const disabled = await requestSettings({ enabled: false })
    assert.equal(disabled.status, 200)
    assert.equal(stores.settings.get().egress.url, address, 'disabling preserves the saved proxy URL')
    const cleared = await requestSettings({ enabled: false, clearUrl: true })
    assert.equal(cleared.status, 200)
    assert.equal(stores.settings.get().egress.url, '')
  } finally {
    await management.dispose()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    stores.dispose()
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
})
