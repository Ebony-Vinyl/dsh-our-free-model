import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { execFileSync } from 'node:child_process'
import { once } from 'node:events'
import { startStandalone } from '../../../standalone/service.mjs'
import { localHubSourceFiles, standaloneSourceFiles, repositoryRoot } from '../../../../scripts/pack-standalone.mjs'
import { fileURLToPath } from 'node:url'
import { createMcpClient } from '../../../../src/agent-runtime/adapters/mcp-client.mjs'
import { bindingRequest } from '../../mcp/binding-client.mjs'

test('a slow desktop hub cannot delay login or expose models before it is ready', { timeout: 30000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-hub-start-'))
  const { promise, resolve } = Promise.withResolvers()
  const started = Promise.withResolvers()
  let service, closed = 0
  const store = { dataDir: root, read: async (_, __, fallback) => fallback, close: async () => { closed++ } }
  const options = { dataDir: root, port: 0, refresh: false, nativeCandidate: false, backgroundLocalHub: true,
    logger: { warn() {}, log() {} }, localHubOptions: { store, factories: [async ctx => {
      ctx.gateway.register({ engineId: 'fixture', models: [{ id: 'test', displayName: 'Test' }] })
      started.resolve()
      await promise
      return { id: 'fixture', routes: [], engines: [], capabilities: [], snapshot: () => ({}), close() {} }
    }] } }
  try {
    service = await startStandalone(options)
    await started.promise
    assert.equal(service.localHub, undefined)
    const api = service.url + '/api/management'
    const endpoint = api + '/local-hub/status'
    const auth = { authorization: 'Bearer ' + service.runtime.state().settings.forwardKey }
    const models = async () => (await (await fetch(service.url + '/v1/models', { headers: auth })).json()).data
    assert.equal((await fetch(endpoint)).status, 401)
    assert.equal((await fetch(endpoint, { headers: auth })).status, 403)
    const bootstrapToken = new URL(service.managementUrl).hash.slice('#login='.length)
    const login = await fetch(api + '/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ bootstrapToken }) })
    const headers = { cookie: login.headers.get('set-cookie').split(';', 1)[0] }
    assert.equal((await fetch(api + '/summary', { headers })).status, 200)
    const pending = await fetch(endpoint, { headers })
    assert.equal(pending.status, 503)
    assert.equal((await pending.json()).error.code, 'LH_STARTING')
    assert.ok(!(await models()).some(row => row.id === 'ofm_local/test'))
    resolve()
    await service.ready
    assert.equal((await fetch(endpoint, { headers })).status, 200)
    assert.ok((await models()).some(row => row.id === 'ofm_local/test'))
    await service.close()
    assert.equal(closed, 1)
    const opening = Promise.withResolvers()
    service = await startStandalone({ ...options, localHubOptions: { store, factories: [], createServices: async ctx => {
      opening.resolve()
      await new Promise(resolve => ctx.signal.addEventListener('abort', resolve, { once: true }))
    } } })
    await opening.promise
    await service.close()
    assert.equal(closed, 2)
    assert.equal(service.localHub, undefined)
    await assert.rejects(fs.access(path.join(root, 'service.lock')), { code: 'ENOENT' })
  } finally {
    resolve()
    await service?.close()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('unsafe model directory isolates only Local Studio, then recovers on restart', { timeout: 120000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-hub-permissions-'))
  const models = path.join(root, 'local-hub', 'models')
  const warnings = []
  const options = { dataDir: root, port: 0, refresh: false, nativeCandidate: false, backgroundLocalHub: true,
    logger: { warn: message => warnings.push(message), log() {} } }
  const permissions = unsafe => {
    if (process.platform !== 'win32') return fs.chmod(models, unsafe ? 0o755 : 0o700)
    // Explicit grants survive /inheritance:r. Only change this private test fixture.
    execFileSync(path.join(process.env.SystemRoot, 'System32', 'icacls.exe'),
      [models, ...(unsafe ? ['/grant', '*S-1-5-32-544:(OI)(CI)F'] : ['/remove:g', '*S-1-5-32-544'])],
      { windowsHide: true, stdio: 'ignore' })
  }
  let service
  try {
    await fs.mkdir(models, { recursive: true, mode: 0o700 })
    await permissions(true)
    service = await startStandalone(options)
    await service.localHubReady
    assert.equal(service.localHub.code, 'LH_STORAGE_UNSAFE')
    assert.ok(warnings.some(message => message.includes('LH_STORAGE_UNSAFE') && !message.includes(root)))
    assert.deepEqual(await fs.readdir(models), [])
    const api = service.url + '/api/management'
    const endpoint = api + '/local-hub/status'
    assert.equal((await fetch(service.url + '/health')).status, 200)
    assert.equal((await fetch(endpoint)).status, 401)
    const key = service.runtime.state().settings.forwardKey
    assert.equal((await fetch(endpoint, { headers: { authorization: 'Bearer ' + key } })).status, 403)
    const bootstrapToken = new URL(service.managementUrl).hash.slice('#login='.length)
    const login = await fetch(api + '/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ bootstrapToken }) })
    const headers = { cookie: login.headers.get('set-cookie').split(';', 1)[0] }
    assert.equal((await fetch(api + '/summary', { headers })).status, 200)
    for (const route of ['/status', '/events', '/catalog']) {
      const result = await fetch(api + '/local-hub' + route, { headers, signal: AbortSignal.timeout(5000) })
      assert.equal(result.status, 503)
      assert.equal((await result.json()).error.code, 'LH_STORAGE_UNSAFE')
    }
    await service.close()
    await permissions(false)
    const binding = path.join(root, 'local-hub', 'agent-journal', 'bindings', 'stale', 'binding.json')
    await fs.mkdir(path.dirname(binding), { recursive: true, mode: 0o700 })
    await fs.writeFile(binding, '{broken')
    service = await startStandalone(options)
    await service.localHubReady
    assert.equal((await service.localHub.status()).state, 'ready')
    assert.ok(warnings.includes('LH_AGENT_BINDING_SKIPPED'))
    assert.equal(await fs.readFile(binding, 'utf8'), '{broken')
    assert.equal(service.runtime.state().settings.forwardKey, key)
    await service.close()
    // Programmatic callers receive initialization errors through localHubReady.
    const failure = new Error('unexpected module failure')
    service = await startStandalone({ ...options, backgroundLocalHub: false, localHubOptions: { factories: [async () => { throw failure }] } })
    await assert.rejects(service.localHubReady, failure)
    await assert.rejects(service.ready, failure)
  } finally {
    await service?.close()
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('linked or damaged Local Studio records never stop management or get overwritten', { timeout: 120000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-hub-records-'))
  const hub = path.join(root, 'local-hub')
  const outside = path.join(root, 'sentinel')
  const options = { dataDir: root, port: 0, refresh: false, nativeCandidate: false, logger: { warn() {}, log() {} } }
  try {
    await fs.writeFile(outside, 'keep')
    for (const [name, content] of [
      ['jobs/history.json', null], ['state/catalog/accepted.json', null],
      ['state/catalog/accepted.json', '{'], ['downloads/installed.json', '{'],
    ]) {
      const file = path.join(hub, name)
      await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
      if (content === null) await fs.link(outside, file)
      else await fs.writeFile(file, content)
      const service = await startStandalone({ ...options, backgroundLocalHub: true })
      try {
        await service.localHubReady
        assert.equal(service.localHub.code, 'LH_STORAGE_UNSAFE')
        assert.equal((await fetch(service.url + '/health')).status, 200)
        assert.equal(await fs.readFile(file, 'utf8'), content ?? 'keep')
      } finally { await service.close() }
      await fs.unlink(file)
    }
    assert.equal(await fs.readFile(outside, 'utf8'), 'keep')
    // A live owner's lock is not a storage validation failure.
    const lock = path.join(hub, '.manager.lock')
    const owner = JSON.stringify({ pid: process.pid, nonce: 'live' })
    await fs.writeFile(lock, owner, { flag: 'wx' })
    const service = await startStandalone(options)
    try { await assert.rejects(service.localHubReady, { code: 'HELPER_MANAGER_LOCKED' }) }
    finally { await service.close() }
    assert.equal(await fs.readFile(lock, 'utf8'), owner)
  } finally {
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})

test('actual standalone requires privileged cookie and reaches OFM Local through existing /v1', { timeout: 60000 }, async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-local-hub-integrated-'))
  const previous = process.env.OFM_TEST_UPSTREAM
  process.env.OFM_TEST_UPSTREAM = 'fixture'
  let usageMode = 'usage', closeBlocked, leaseSignal
  const requests = [], usage = { prompt_tokens: 23, completion_tokens: 5, total_tokens: 28, prompt_tokens_details: { cached_tokens: 4, audio_tokens: 2 } }
  const engineServer = http.createServer(async (req, res) => {
    assert.equal(req.headers.authorization, 'Bearer fixture-private-engine-token-at-least32')
    let text = ''
    for await (const chunk of req) text += chunk
    const body = JSON.parse(text); requests.push(body)
    assert.equal(body.model, 'fixture-model')
    res.writeHead(200, { 'content-type': 'text/event-stream' })
    if (usageMode === 'blocked') {
      res.once('close', () => closeBlocked())
      res.write('data: {"choices":[{"delta":{"content":"started"}}]}\n\n')
      return
    }
    const accounting = usageMode === 'usage' && body.stream_options?.include_usage === true ? { usage }
      : usageMode === 'timings' ? { timings: { prompt_n: 17, predicted_n: 3 } } : {}
    res.end('data: ' + JSON.stringify({ choices: [{ delta: { content: 'synthetic integration answer' } }] }) + '\n\ndata: ' + JSON.stringify({ choices: [{ delta: {}, finish_reason: 'stop' }] }) + '\n\ndata: ' + JSON.stringify({ choices: [], ...accounting }) + '\n\ndata: [DONE]\n\n')
  })
  engineServer.listen(0, '127.0.0.1'); await once(engineServer, 'listening')
  const values = new Map()
  const memory = { dataDir: path.join(root, 'local-hub'), read: async (area, name, fallback) => structuredClone(values.get(area + name) ?? fallback), write: async (area, name, value) => { values.set(area + name, structuredClone(value)) }, close: async () => {} }
  let service, closed = 0, onDemand = 0
  try {
    service = await startStandalone({ dataDir: root, port: 0, refresh: false, nativeCandidate: false, logger: { warn() {}, log() {} }, localHubOptions: {
      store: memory,
      factories: [async () => {
        const descriptor = { id: 'fixture-engine', displayName: 'Synthetic fixture', kinds: ['llm'], codeLicense: 'MIT', distribution: 'external', platforms: [] }
        const engine = { describe: () => descriptor, status: () => ({ state: 'ready' }), install() {}, verify() {}, start() {}, stop() {}, health: async () => ({ ready: true }), models: () => [], logTail: () => [], withConnection: () => assert.fail('on-demand engine used fallback'), withModel: async (id, fn, { signal }) => {
          assert.equal(id, 'fixture-model'); assert.ok(signal); leaseSignal = signal; onDemand++
          return fn({ baseUrl: `http://127.0.0.1:${engineServer.address().port}/v1`, headers: { authorization: 'Bearer fixture-private-engine-token-at-least32' } })
        }, close: () => { closed++ } }
        return { id: 'fixture-module', engines: [engine], routes: [], capabilities: [], snapshot: () => ({ experimental: true }), close: () => engine.close() }
      }],
    } })
    await service.localHubReady
    const call = (route, { cookie, key, body, headers = {}, signal = AbortSignal.timeout(10000) } = {}) => fetch(service.url + route, { method: body === undefined ? 'GET' : 'POST', headers: { ...(cookie ? { cookie } : {}), ...(key ? { authorization: 'Bearer ' + key } : {}), ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers }, body: body === undefined ? undefined : JSON.stringify(body), signal })
    const key = service.runtime.state().settings.forwardKey // Synthetic generated test key only; never logged.
    const endpoint = '/api/management/local-hub/status'
    assert.equal((await call(endpoint)).status, 401)
    assert.equal((await call(endpoint, { key })).status, 403)
    const low = await call('/api/management/session', { body: { key } })
    const basicCookie = low.headers.get('set-cookie').split(';', 1)[0]
    assert.equal((await call(endpoint, { cookie: basicCookie })).status, 403)
    const bootstrapToken = new URL(service.managementUrl).hash.slice('#login='.length)
    const login = await call('/api/management/session', { body: { bootstrapToken } })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie').split(';', 1)[0]
    const status = await (await call(endpoint, { cookie })).json()
    assert.equal(status.modules[0].id, 'fixture-module')
    const providerView = await (await call('/api/management/providers', { cookie })).json()
    assert.ok(providerView.registry.every(row => row.id !== 'ofm_local'))
    assert.equal((await call('/api/management/providers/save', { cookie, body: { providerId: 'ofm_local', enabled: true } })).status, 403)
    service.localHub.ctx.gateway.register({ engineId: 'fixture-engine', models: [{ id: 'tiny', modelId: 'fixture-model', displayName: 'Synthetic fixture' }] })
    const listing = await (await call('/v1/models', { key })).json()
    assert.ok(listing.data.some(row => row.id === 'ofm_local/tiny'))
    assert.doesNotMatch(JSON.stringify(listing), /fixture-private-engine-token|127\.0\.0\.1/)
    const answer = await call('/v1/chat/completions', { key, body: { model: 'ofm_local/tiny', messages: [{ role: 'user', content: 'hello fixture' }] } })
    assert.equal(answer.status, 200)
    assert.match(await answer.text(), /synthetic integration answer/)
    assert.equal(onDemand, 1)
    for (const [mode, stream_options, expected] of [
      ['usage', undefined, usage],
      ['none', undefined, undefined],
      ['timings', undefined, { prompt_tokens: 17, completion_tokens: 3, total_tokens: 20 }],
      ['usage', { include_usage: false, continuous_usage_stats: true }, undefined],
    ]) {
      usageMode = mode
      const response = await call('/v1/chat/completions', { key, body: { model: 'ofm_local/tiny', messages: [{ role: 'user', content: 'hello fixture' }], stream: true, stream_options } })
      assert.equal(response.status, 200)
      const text = await response.text(), data = text.split('\n').filter(line => line.startsWith('data: ')).map(line => line.slice(6))
      assert.equal(data.at(-1), '[DONE]'); assert.equal(data.filter(frame => frame === '[DONE]').length, 1)
      const frames = data.slice(0, -1).map(JSON.parse), accounting = frames.filter(frame => frame.usage !== undefined)
      assert.ok(frames.some(frame => frame.choices?.[0]?.delta?.content === 'synthetic integration answer'))
      assert.deepEqual(accounting.map(frame => frame.usage), expected ? [expected] : [])
      if (expected) assert.deepEqual(frames.at(-1).usage, expected)
      assert.equal(frames.at(expected ? -2 : -1).choices[0].finish_reason, 'stop')
      assert.deepEqual(requests.at(-1).stream_options, stream_options ?? { include_usage: true })
    }
    usageMode = 'blocked'
    const disconnected = new Promise(resolve => { closeBlocked = resolve }), abort = new AbortController()
    const response = await call('/v1/chat/completions', { key, body: { model: 'ofm_local/tiny', messages: [{ role: 'user', content: 'Hi' }], stream: true }, signal: abort.signal })
    const reader = response.body.getReader()
    let partial = ''
    while (!partial.includes('started')) { const row = await reader.read(); assert.equal(row.done, false); partial += Buffer.from(row.value).toString() }
    abort.abort(); await reader.cancel().catch(() => {})
    let timer
    try { await Promise.race([disconnected, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('upstream did not cancel')), 3000) })]) }
    finally { clearTimeout(timer) }
    assert.equal(leaseSignal.aborted, true)
    assert.doesNotMatch(partial, /"usage"/)
    const persisted = await fs.readFile(path.join(root, 'settings.json'), 'utf8')
    assert.doesNotMatch(persisted, /fixture-private-engine-token|ofm_local|fixture-engine/)
  } finally {
    await service?.close()
    engineServer.closeAllConnections(); await new Promise(resolve => engineServer.close(resolve))
    if (previous === undefined) delete process.env.OFM_TEST_UPSTREAM
    else process.env.OFM_TEST_UPSTREAM = previous
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()))
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
  assert.equal(closed, 1)
})

test('standalone closure carries every Local Hub runtime import and excludes tests', async () => {
  const files = new Set(standaloneSourceFiles())
  const hubFiles = localHubSourceFiles()
  assert.ok(hubFiles.includes('packages/local-hub/index.mjs'))
  assert.ok(hubFiles.includes('packages/local-hub/shared/archive.mjs'))
  assert.ok(hubFiles.every(file => !/\/(?:test|tests|fixtures)\//.test(file)))
  assert.ok(!hubFiles.includes('packages/local-hub/bench/smoke-windows.mjs'))
  assert.ok(files.has('src/plugin-platform/adapters/sse.mjs'))
  const visited = new Set()
  async function visit(file) {
    if (visited.has(file) || !/\.(?:mjs|js)$/.test(file)) return
    visited.add(file)
    const absolute = path.join(repositoryRoot, file)
    const source = await fs.readFile(absolute, 'utf8')
    for (const match of source.matchAll(/(?:\bfrom\s*|\bimport\s*\()\s*['"](\.[^'"]+)['"]/g)) {
      const target = path.relative(repositoryRoot, fileURLToPath(new URL(match[1], new URL('file:///' + absolute.replace(/\\/g, '/'))))).replace(/\\/g, '/')
      assert.ok(files.has(target), `missing runtime import: ${file} -> ${target}`)
      await visit(target)
    }
  }
  for (const file of hubFiles) await visit(file)
})

test('default standalone composes audited catalog and connectors with untrusted installs and disabled native picker', { timeout: process.platform === 'win32' ? 180000 : 60000 }, async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'ofm-hub-default-'))
  const hubRoot = path.join(root, 'local-hub')
  // The fixture stands in for `store.mjs`'s own directory, which that module
  // creates with `mode: 0o700` (and `service.mjs` does the same for `dataDir`).
  // A default-mode mkdir leaves 0755, and every media route — `/media/status`,
  // `/media/gallery`, `/engines/media` — answers `LH_STORAGE_UNSAFE` because
  // `privateRoot()` refuses to serve a workspace other accounts can read. The
  // service never produces that state; the fixture must not invent it.
  await fs.mkdir(hubRoot, { mode: 0o700 })
  const values = new Map()
  const memory = { dataDir: hubRoot, read: async (area, name, fallback) => structuredClone(values.get(area + name) ?? fallback), write: async (area, name, value) => { values.set(area + name, structuredClone(value)) }, close: async () => {} }
  let service
  try {
    service = await startStandalone({ dataDir: root, port: 0, refresh: false, nativeCandidate: false, logger: { warn() {}, log() {} }, localHubOptions: {
      store: memory, serviceOptions: { hardware: { probe: async () => ({ ok: false, reason: 'PROBE_UNAVAILABLE' }) } },
    } })
    t.diagnostic('standalone started')
    await service.localHubReady
    const bootstrapToken = new URL(service.managementUrl).hash.slice('#login='.length)
    const login = await fetch(service.url + '/api/management/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ bootstrapToken }) })
    assert.equal(login.status, 200)
    const cookie = login.headers.get('set-cookie').split(';', 1)[0]
    const request = (route, body) => fetch(service.url + '/api/management/local-hub' + route, { method: body === undefined ? 'GET' : 'POST', headers: { cookie, 'content-type': 'application/json' }, body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(process.platform === 'win32' ? 60000 : 10000) })
    const status = await (await request('/status')).json()
    t.diagnostic('status loaded')
    assert.ok(status.modules, `status body: ${JSON.stringify(status)}`)
    assert.ok(status.modules.some(row => row.id === 'hardware-catalog-downloads'))
    assert.ok(status.modules.some(row => row.id === 'connectors'))
    assert.ok(status.modules.some(row => row.id === 'bun-runtime'))
    for (const id of ['llm', 'media', 'voice', 'agents']) assert.ok(status.modules.some(row => row.id === id))
    assert.ok(service.localHub.registry.capabilities().every(row => row.state === 'experimental'))
    assert.equal((await request('/llm/models')).status, 200)
    assert.equal((await request('/media/status')).status, 200)
    const bunStatus = await (await request('/runtime/bun/status')).json()
    assert.equal(bunStatus.version, '1.4.5')
    assert.deepEqual(bunStatus.platform, { os: process.platform, arch: process.arch })
    assert.equal(bunStatus.managed.state, 'not-installed')
    assert.equal(bunStatus.asset?.sha256?.length, 64)
    assert.doesNotMatch(JSON.stringify(bunStatus), /[A-Z]:\\/)
    assert.equal((await request('/runtime/bun/install', { version: '1.4.5' })).status, 400) // unknown body key is rejected before any download
    assert.deepEqual((await (await request('/voice/profile-templates')).json()).templates, [])
    const agents = await (await request('/agents')).json()
    assert.equal(agents.agents.find(row => row.agentId === 'codex').canPreview, false)
    assert.equal(agents.mouth.state, 'not-ready'); assert.equal(agents.eyes.state, 'not-ready')
    const agentPath = service.url + '/api/local-hub-agents/00000000-0000-4000-8000-000000000000/mouth'
    assert.equal((await fetch(agentPath)).status, 404)
    assert.equal((await fetch(agentPath, { headers: { origin: service.url } })).status, 403)
    await service.localHub.ctx.mcp.activate({ agentId: 'workbench-codex', services: ['mouth'] })
    const bindingFile = await service.localHub.ctx.mcp.describeBinding({ agentId: 'workbench-codex' })
    const binding = JSON.parse(await fs.readFile(bindingFile, 'utf8'))
    const denied = await fetch(binding.services.mouth.address, { method: 'POST', headers: { authorization: `Bearer ${service.runtime.state().settings.forwardKey}`, 'content-type': 'application/json' }, body: '{}' })
    assert.equal(denied.status, 401)
    const remote = createMcpClient({ endpoint: binding.services.mouth.address, headers: { authorization: `Bearer ${binding.services.mouth.capability}` }, request: bindingRequest })
    try { await remote.connect(); assert.equal((await remote.listTools()).length, 5) }
    finally { await remote.close() }
    t.diagnostic('mcp ready')
    assert.equal((await request('/connectors/qq/credentials')).status, 200)
    const catalog = await (await request('/catalog')).json()
    assert.equal(catalog.trust.verified, false)
    assert.ok(catalog.models.length > 0)
    const location = await (await request('/model-location')).json()
    assert.equal(location.location.changeSupported, false)
    assert.equal((await request('/model-location', {})).status, 503)
    const download = await (await request('/downloads/start', { entryId: catalog.models[0].id })).json()
    const result = await service.localHub.ctx.jobs.wait(download.jobId)
    assert.equal(result.state, 'failed'); assert.equal(result.errorCode, 'LH_NOT_READY')
    const qq = await (await request('/connectors/qq/status')).json()
    t.diagnostic('connectors ready')
    assert.equal(qq.channel.realAccount, 'NOT_RUN')
    assert.doesNotMatch(JSON.stringify({ catalog, location, status, qq }), /"(?:baseUrl|apiKey|token|executable)"|[A-Za-z]:\\/)
  } finally {
    await service?.close()
    assert.equal(path.dirname(root), path.resolve(os.tmpdir()))
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })
  }
})
