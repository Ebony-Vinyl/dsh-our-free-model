import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { JsonStore } from '../src/store.js'
import { createEacLoginLink, createEacLoginPoller, eacLoginFailure } from '../src/eac-login.js'
import { directFetch, eacNetworkDiagnostics, lane } from '../src/eac.js'
import { buildComboCatalog, comboChain, COMBO_STRATEGIES, hasComboCycle, isComboEntry, normalizeCombos } from '../src/combos.js'
import { createModelRuntime, createRuntimeStores } from '../src/core/runtime.js'
import { FreeModelAdapter, ROUTE_MAIN } from '../src/adapter.js'
import { createRoutingManagement } from '../packages/standalone/routing.mjs'
import { createManagement } from '../packages/standalone/management.mjs'
import { rejectionFor } from '../src/trust.js'
import { readClientSource } from './build-client.mjs'
import { createApiRoutes } from '../index.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const currentSource = fs.readFileSync(new URL('../index.js', import.meta.url), 'utf8')
const baseline = process.env.OFM_HOST_FEEDBACK_BASELINE
const baselineSource = baseline ? execFileSync('git', ['show', `${baseline}:index.js`], { cwd: root, encoding: 'utf8', maxBuffer: 1024 * 1024 }) : undefined
const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode })
async function readJson(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}')
}
function routeFactory(source) {
  const start = source.indexOf('export function createApiRoutes(')
  const end = source.indexOf('\nfunction ackedSet(', start)
  assert.ok(start > 0 && end > start)
  return new Function('rejectionFor', 'eacLoginFailure', 'eacNetworkDiagnostics', 'readJson',
    source.slice(start, end).replace('export function', 'return function'))(rejectionFor, eacLoginFailure, eacNetworkDiagnostics, readJson)
}
function saveFactory(source, settings, syncAggregateCatalog) {
  const start = source.indexOf('save: async patch =>', source.indexOf('    combos: {'))
  const end = source.indexOf('\n      },', start)
  assert.ok(start > 0 && end > start)
  return new Function('settings', 'normalizeCombos', 'hasComboCycle', 'syncAggregateCatalog', 'isComboEntry', 'publicCombo', 'httpError',
    `return (${source.slice(start + 'save: '.length, end)}\n})`)(settings, normalizeCombos, hasComboCycle, syncAggregateCatalog, isComboEntry,
    entry => ({ id: entry.id, models: entry.combo, available: entry.available }), httpError)
}
function importFactory(source, settings, state, syncAggregateCatalog) {
  const start = source.indexOf('import: async patch =>', source.indexOf('    combos: {'))
  const end = source.indexOf('\n      },', start)
  assert.ok(start > 0 && end > start)
  return new Function('settings', 'state', 'COMBO_STRATEGIES', 'normalizeCombos', 'hasComboCycle', 'syncAggregateCatalog', 'isComboEntry', 'publicCombo', 'httpError',
    `return (${source.slice(start + 'import: '.length, end)}\n})`)(settings, state, COMBO_STRATEGIES, normalizeCombos,
    hasComboCycle, syncAggregateCatalog, isComboEntry, entry => ({ id: entry.id, models: entry.combo, available: entry.available }), httpError)
}
async function listen(handler) {
  const server = http.createServer((req, res) => {
    Promise.resolve(handler(req, res)).catch(error => {
      res.writeHead(500); res.end(JSON.stringify({ error: error.message }))
    })
  })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  return { url: `http://127.0.0.1:${server.address().port}`, async close() { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) } }
}
async function request(base, route, body, headers = {}) {
  const response = await fetch(base + route, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(5000),
  })
  return { status: response.status, body: await response.json(), headers: response.headers }
}

test('EAC real HTTP: baseline 404 versus structured host and standalone errors', async () => {
  let answer = { status: 302, binding: true }
  const upstream = await listen((req, res) => {
    if (answer.drop) { req.socket.destroy(); return }
    if (answer.error) { res.writeHead(409, { 'content-type': 'application/json' }); res.end(JSON.stringify({ error: answer.error })); return }
    res.writeHead(answer.status, answer.binding ? { 'x-ofm-login-binding': 's256' } : {})
    res.end(req.url.includes('/poll?') ? JSON.stringify({ status: answer.expired ? 'expired' : 'pending' }) : '')
  })
  const previousProxy = lane.proxy
  lane.proxy = ''
  const poller = createEacLoginPoller({ credentialOf: () => ({ mode: 'worker', base: upstream.url + '/eac/v1' }),
    fetch: directFetch, readUser: () => null, writeUser: () => null, onSaved() {} })
  let start = () => poller.prepare(createEacLoginLink())
  const auth = { start: () => start(), poll: link => poller.poll(link), status: async () => ({ available: true, checkedAt: Date.now() }) }
  const deps = { eacAuth: auth, settings: { get: () => ({ egress: { enabled: false, url: 'never-display-this-proxy-secret' } }) }, egressInfo: () => ({}) }
  const before = baselineSource ? await listen(routeFactory(baselineSource)(deps)) : undefined
  const after = await listen(createApiRoutes(deps))
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-feedback-eac-'))
  const stores = createRuntimeStores({ dataDir: scratch, logger: {} })
  stores.settings.update({ forwardKey: 'fixture-key', managementKey: 'fixture-management' })
  const management = createManagement({ stores, eac: auth, info: () => ({ dataDir: scratch, version: 'test' }) })
  const standalone = await listen((req, res) => management.handleRequest(req, res))
  management.setPort(new URL(standalone.url).port)
  try {
    const session = await request(standalone.url, '/api/management/session', { key: 'fixture-management' })
    const cookie = session.headers.get('set-cookie').split(';')[0]
    for (const [name, fixture, expectedStatus, expectedCode] of [
      ['unreachable', { drop: true }, 503, 'EAC_GATEWAY_UNREACHABLE'],
      ['binding', { status: 302, binding: false }, 409, 'EAC_BINDING_UNCONFIRMED'],
      ['gateway-404', { status: 404 }, 502, 'EAC_GATEWAY_HTTP'],
      ['gateway-429', { status: 429 }, 503, 'EAC_GATEWAY_HTTP'],
      ['auth-401', { status: 401 }, 401, 'EAC_AUTH_REQUIRED'],
      ['auth-403', { status: 403 }, 403, 'EAC_GATEWAY_FORBIDDEN'],
    ]) {
      answer = fixture
      const oldResult = before ? await request(before.url, '/api/our-free-model/eac/login/start', {}) : undefined
      const next = await request(after.url, '/api/our-free-model/eac/login/start', {})
      const portable = await request(standalone.url, '/api/management/eac/login/start', {}, { cookie })
      if (oldResult) assert.equal(oldResult.status, 404)
      assert.equal(next.status, expectedStatus); assert.equal(next.body.code, expectedCode)
      assert.equal(portable.status, expectedStatus); assert.equal(portable.body.code, expectedCode)
      console.log(`MATRIX ${name}: before=${oldResult?.status ?? 'not requested'}; after=${next.status}/${next.body.code}; standalone=${portable.status}`)
    }
    answer = { error: 'egress-disabled' }
    start = async () => (await fetch(upstream.url + '/disabled')).json()
    const disabled = await request(after.url, '/api/our-free-model/eac/login/start', {})
    assert.equal(disabled.status, 409); assert.equal(disabled.body.code, 'EAC_EGRESS_DISABLED')
    console.log(`MATRIX egress-disabled: before=${before ? (await request(before.url, '/api/our-free-model/eac/login/start', {})).status : 'not requested'}; after=${disabled.status}/${disabled.body.code}`)
    start = () => poller.prepare(createEacLoginLink())
    const deadProxy = await listen((_req, res) => { res.end() })
    await deadProxy.close()
    lane.proxy = deadProxy.url
    const proxyResult = await request(after.url, '/api/our-free-model/eac/login/start', {})
    assert.equal(proxyResult.status, 503); assert.equal(proxyResult.body.code, 'EAC_EGRESS_UNRESPONSIVE')
    assert.equal(proxyResult.body.detail, 'EAC_EGRESS_UNRESPONSIVE')
    console.log(`MATRIX dead-proxy: before=${before ? (await request(before.url, '/api/our-free-model/eac/login/start', {})).status : 'not requested'}; after=${proxyResult.status}/${proxyResult.body.code}`)
    lane.proxy = ''
    const expiredLink = createEacLoginLink()
    const expired = await request(after.url, '/api/our-free-model/eac/login/poll?link=' + expiredLink)
    assert.equal(expired.status, 401); assert.equal(expired.body.code, 'EAC_AUTH_EXPIRED')
    const portableExpired = await request(standalone.url, '/api/management/eac/login/poll?link=' + expiredLink, undefined, { cookie })
    assert.equal(portableExpired.status, 401); assert.equal(portableExpired.body.code, 'EAC_AUTH_EXPIRED')
    console.log(`MATRIX expired: before=${before ? (await request(before.url, '/api/our-free-model/eac/login/poll?link=' + expiredLink)).status : 'not requested'}; after=${expired.status}/${expired.body.code}`)
    const diagnostics = await request(after.url, '/api/our-free-model/eac/diagnostics')
    assert.equal(diagnostics.status, 200); assert.equal(diagnostics.body.gateway, 'reachable')
    assert.equal(diagnostics.body.egress.enabled, false); assert.equal(diagnostics.body.egress.code, 'EAC_EGRESS_DISABLED')
    assert.ok(!JSON.stringify(diagnostics.body).includes('never-display'))
    assert.equal((await request(standalone.url, '/api/management/eac/diagnostics', undefined, { cookie })).body.egress.code, 'EAC_EGRESS_DISABLED')
    const rejected = await request(after.url, '/api/our-free-model/eac/login/start', {}, { origin: 'http://attacker.invalid' })
    assert.equal(rejected.status, 403)
    assert.equal((await request(after.url, '/api/our-free-model/unknown')).status, 404)
  } finally {
    lane.proxy = previousProxy; poller.reset()
    await Promise.all([before?.close(), after.close(), standalone.close(), upstream.close()])
    await management.dispose(); stores.dispose()
    fs.rmSync(scratch, { recursive: true, force: true })
  }
})

test('routing real HTTP: EPERM reports failure and rolls back; successful chains survive restart', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-feedback-save-'))
  const file = path.join(scratch, 'settings.json')
  const initial = { combos: [{ id: 'combo:old', name: 'old', models: ['missing-model'], enabled: true }] }
  const settings = new JsonStore(file, initial)
  settings.update(initial); settings.flush()
  const next = { combos: [{ name: 'new chain', models: ['missing-model'], enabled: true }] }
  const sync = () => buildComboCatalog(normalizeCombos(settings.get().combos), [])
  const before = baselineSource ? await listen(routeFactory(baselineSource)({ combos: { save: saveFactory(baselineSource, settings, sync) } })) : undefined
  const after = await listen(createApiRoutes({ combos: { save: saveFactory(currentSource, settings, sync) } }))
  const rename = fs.renameSync
  const reopened = () => { const store = new JsonStore(file, {}); const value = store.get(); store.dispose(); return value }
  try {
    fs.renameSync = (from, to) => {
      if (to === file) throw Object.assign(new Error('fixture EPERM'), { code: 'EPERM' })
      return rename(from, to)
    }
    if (before) {
      const broken = await request(before.url, '/api/our-free-model/combos', next)
      assert.equal(broken.status, 200); assert.equal(settings.get().combos[0].id, 'combo:new-chain')
      assert.equal(reopened().combos[0].id, 'combo:old')
      console.log('BEFORE routing EPERM: HTTP 200; memory=new-chain; reopened=old (new chain lost)')
    }
    settings.value = initial
    const failed = await request(after.url, '/api/our-free-model/combos', next)
    assert.equal(failed.status, 500); assert.equal(failed.body.code, 'ROUTING_PERSIST_FAILED')
    assert.equal(settings.get(), initial); assert.equal(reopened().combos[0].id, 'combo:old')
    console.log('AFTER routing EPERM: HTTP 500/ROUTING_PERSIST_FAILED; memory=old; reopened=old')
    fs.renameSync = rename
    const saved = await request(after.url, '/api/our-free-model/combos', next)
    assert.equal(saved.status, 200); assert.equal(reopened().combos[0].id, 'combo:new-chain')
    const persisted = normalizeCombos(reopened().combos)
    const [unavailable] = buildComboCatalog(persisted, [])
    assert.equal(unavailable.available, false); assert.deepEqual(unavailable.combo, [])
    assert.deepEqual(comboChain(unavailable, [unavailable]), [])
    const adapter = new FreeModelAdapter({ state: () => ({ catalog: [unavailable], settings: {}, membership: { [ROUTE_MAIN]: [unavailable.id] } }) })
    const [picker] = await adapter.listModels(ROUTE_MAIN)
    assert.match(picker.description, /saved.*temporarily unavailable/); assert.ok(!picker.description.includes('NaN'))
    const resolved = await adapter.resolveModel(ROUTE_MAIN, unavailable.id)
    assert.equal(resolved.context.contextWindow, 131072); assert.equal(resolved.defaultMaxTokens, 8192)
    assert.equal(resolved.reasoning, undefined)
    const output = []
    for await (const chunk of adapter.stream({ provider: ROUTE_MAIN, model: unavailable.id, messages: [] })) output.push(chunk)
    assert.equal(output.at(-1).reason.kind, 'error')
    assert.match(output.at(-1).reason.failure.message, /has no model available/)
    const [restored] = buildComboCatalog(persisted, [{ id: 'missing-model', contextWindow: 64000, maxOutput: 8000 }])
    assert.equal(restored.available, true); assert.deepEqual(restored.combo, ['missing-model'])
    console.log('AFTER routing success: HTTP 200; restarted chain retained unavailable; picker has no NaN; member return restores chain')
  } finally {
    fs.renameSync = rename; settings.dispose()
    await Promise.all([before?.close(), after.close()])
    fs.rmSync(scratch, { recursive: true, force: true })
  }
})

test('routing names: distinct slug collisions survive and real normalized duplicates fail', () => {
  let value = { combos: [] }
  const models = [{ id: 'known' }]
  const runtime = { get catalog() { return [...models, ...buildComboCatalog(value.combos, models)] }, syncAggregateCatalog() {} }
  const management = createRoutingManagement({ stores: { settings: { get: () => value } }, runtime,
    persist: patch => { value = { ...value, ...patch } } })
  const save = name => management.save({ combo: { name, models: ['known'], strategy: 'fallback', enabled: true, stickyLimit: 1 } })
  save('foo bar'); save('foo-bar')
  assert.equal(new Set(value.combos.map(row => row.id)).size, 2)
  assert.throws(() => save('  FOO BAR  '), error => error.statusCode === 409 && error.code === 'ROUTING_NAME_EXISTS')
  assert.throws(() => management.save({ combo: { ...value.combos[1], name: 'ＦＯＯ ＢＡＲ' } }), /同名/)
  assert.throws(() => management.save({ combo: { name: 'self', models: ['combo:self'], strategy: 'fallback', enabled: true, stickyLimit: 1 } }), /自身/)
  assert.equal(value.combos.length, 2)
  console.log('AFTER naming: foo bar and foo-bar persist separately; NFKC/case/trim duplicates return ROUTING_NAME_EXISTS')
})

test('plugin routing import appends atomically, preserves existing groups and rejects duplicate names or IDs', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-feedback-routing-import-'))
  const file = path.join(scratch, 'settings.json')
  const initial = { combos: [{ id: 'combo:existing', name: 'Existing', models: ['known'], strategy: 'fallback', stickyLimit: 1, enabled: true }] }
  const settings = new JsonStore(file, initial)
  settings.update(initial); settings.flush()
  const models = [{ id: 'known' }]
  const sync = () => buildComboCatalog(normalizeCombos(settings.get().combos), models)
  const importGroups = importFactory(currentSource, settings, () => ({ catalog: [...models, ...sync()] }), sync)
  const api = await listen(createApiRoutes({ combos: { import: importGroups } }))
  const additions = [
    { id: 'combo:outer', name: 'Outer', models: ['combo:inner', 'known'], strategy: 'smart', stickyLimit: 1, enabled: true },
    { id: 'combo:inner', name: 'Inner', models: ['known'], strategy: 'round-robin', stickyLimit: 2, enabled: false },
  ]
  try {
    const response = await request(api.url, '/api/our-free-model/combos/import', { combos: additions })
    assert.equal(response.status, 200, JSON.stringify(response.body))
    assert.equal(response.body.imported, additions.length)
    assert.deepEqual(response.body.combos, [...initial.combos, ...additions])
    const reopened = new JsonStore(file, {})
    assert.deepEqual(normalizeCombos(reopened.get().combos), [...initial.combos, ...additions])
    reopened.dispose()
    for (const duplicate of [
      [{ ...additions[0], name: 'Existing' }],
      [{ ...additions[0], name: 'Different', id: 'combo:existing' }],
    ]) {
      const before = structuredClone(settings.get())
      const conflict = await request(api.url, '/api/our-free-model/combos/import', { combos: duplicate })
      assert.equal(conflict.status, 409)
      assert.deepEqual(settings.get(), before)
    }
    const invalid = await request(api.url, '/api/our-free-model/combos/import', { combos: [{ ...additions[0], id: 'combo:unknown-model', name: 'Unknown model', models: ['missing'] }] })
    assert.equal(invalid.status, 400)
    assert.equal(normalizeCombos(settings.get().combos).length, initial.combos.length + additions.length)
  } finally {
    settings.dispose()
    await api.close()
    fs.rmSync(scratch, { recursive: true, force: true })
  }
})

test('standalone routing real HTTP rolls back EPERM and preserves actionable error codes', async () => {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-feedback-standalone-'))
  const stores = createRuntimeStores({ dataDir: scratch, logger: {} })
  stores.settings.update({ combos: [], managementKey: 'fixture-manager', forwardKey: 'fixture-forward' }); stores.settings.flush()
  const runtime = createModelRuntime({ ...stores, logger: {} })
  const management = createManagement({ stores, runtime, info: () => ({ dataDir: scratch, version: 'test' }) })
  const server = await listen((req, res) => management.handleRequest(req, res))
  management.setPort(new URL(server.url).port)
  const rename = fs.renameSync
  try {
    const session = await request(server.url, '/api/management/session', { key: 'fixture-manager' })
    const headers = { cookie: session.headers.get('set-cookie').split(';')[0] }
    const model = runtime.catalog.find(row => !isComboEntry(row)).id
    const definition = name => ({ combo: { name, models: [model], strategy: 'fallback', enabled: true, stickyLimit: 1 } })
    fs.renameSync = (from, to) => {
      if (to === stores.settings.file) throw Object.assign(new Error('fixture EPERM'), { code: 'EPERM' })
      return rename(from, to)
    }
    const failed = await request(server.url, '/api/management/routing/save', definition('one group'), headers)
    assert.equal(failed.status, 500); assert.equal(failed.body.code, 'ROUTING_PERSIST_FAILED')
    assert.deepEqual(stores.settings.get().combos, []); assert.ok(!runtime.catalog.some(isComboEntry))
    fs.renameSync = rename
    assert.equal((await request(server.url, '/api/management/routing/save', definition('foo bar'), headers)).status, 200)
    assert.equal((await request(server.url, '/api/management/routing/save', definition('foo-bar'), headers)).status, 200)
    const duplicate = await request(server.url, '/api/management/routing/save', definition(' FOO BAR '), headers)
    assert.equal(duplicate.status, 409); assert.equal(duplicate.body.code, 'ROUTING_NAME_EXISTS')
    const restored = new JsonStore(stores.settings.file, {})
    assert.equal(new Set(restored.get().combos.map(row => row.id)).size, 2)
    restored.dispose()
    console.log('AFTER standalone save: EPERM=500/ROUTING_PERSIST_FAILED; duplicate=409/ROUTING_NAME_EXISTS; distinct slugs survive disk reload')
  } finally {
    fs.renameSync = rename
    await server.close(); await management.dispose(); runtime.dispose(); stores.dispose()
    fs.rmSync(scratch, { recursive: true, force: true })
  }
})

test('client fragments compile and diagnostic copy is complete in all three locales', () => {
  const text = readClientSource().bytes.toString('utf8')
  let record
  new Function('window', text)({ __ModuleLoader__: { load: value => { record = value } } })
  const { DICT } = record.factory(() => ({})).__test
  const keys = Object.keys(DICT.zh).filter(key => key.startsWith('eac.network.'))
  assert.ok(keys.length > 20)
  for (const locale of ['en', 'ru']) for (const key of keys) assert.equal(typeof DICT[locale][key], 'string', `${locale}: ${key}`)
  assert.match(DICT.zh['eac.network.region'], /1237/)
  assert.doesNotMatch(DICT.zh['eac.network.region'], /中国大陆 IP.*门禁/)
  const api = fs.readFileSync(new URL('../client/src/30-api.js', import.meta.url), 'utf8')
  new Function(api)
})

test('native EAC transport distinguishes a stalled proxy from a stalled gateway', async () => {
  const upstream = await listen(() => {})
  const previousProxy = lane.proxy
  try {
    lane.proxy = upstream.url
    await assert.rejects(directFetch(upstream.url + '/proxy-timeout', { signal: AbortSignal.timeout(30) }),
      error => error.code === 'EAC_EGRESS_UNRESPONSIVE')
    const tunnel = await listen(req => { req.socket.destroy() })
    lane.proxy = tunnel.url
    await assert.rejects(directFetch('https://127.0.0.1:1/test', { signal: AbortSignal.timeout(30) }),
      error => error.code === 'EAC_EGRESS_UNRESPONSIVE')
    await tunnel.close()
    lane.proxy = ''
    assert.equal(eacLoginFailure({ error: 'timeout' }).body.code, 'EAC_GATEWAY_TIMEOUT')
    assert.equal(eacLoginFailure({ error: 'constructor' }).body.code, 'EAC_GATEWAY_FAILED')
  } finally { lane.proxy = previousProxy; await upstream.close() }
})
