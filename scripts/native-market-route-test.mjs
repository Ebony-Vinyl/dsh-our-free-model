// The market's install button has one route for two installers.
//
// A native row (one carrying `nativeArtifact`) must reach the plugin-platform
// store; a legacy row must keep going to the VM installer. Before this split
// every market row went to `/extensions/install` → `extensions.install()`, whose
// static scan admits only `ofm:sdk` imports, so a native package failed with
// "import of ./protocol.mjs — only ofm:sdk is available".
//
// This drives `createApiRoutes` directly with a fake candidate, so the routing
// decision is exercised without a real store or network.
import assert from 'node:assert/strict'
import http from 'node:http'

process.env.SystemRoot ??= 'C:\\Windows'

const { createApiRoutes } = await import('../index.js')

const failures = []
const check = async (name, fn) => {
  try { await fn(); console.log(`ok   ${name}`) }
  catch (error) { failures.push(name); console.error(`FAIL ${name} — ${error.message}`) }
}

const NATIVE_ID = 'fixture-native'
const LEGACY_ID = 'fixture-legacy'
const NATIVE_DIGEST = 'a'.repeat(64)

/** A store that records what it was asked and reports one installed package. */
function fakeCandidate({ applied = [] } = {}) {
  const calls = []
  const installed = []
  return {
    calls,
    installed,
    dispatch: async ({ method, params }) => {
      calls.push({ method, params })
      if (method === 'packages.status') {
        return { enabled: true, revision: installed.length, packages: installed.map(row => ({ id: row.id, version: row.version, enabled: row.enabled ?? true })) }
      }
      if (method === 'packages.plan') {
        // The digest the market published must reach the plan verbatim: it is
        // what pins the install to the bytes the signed index described.
        assert.equal(params.requests[0].artifactDigest, NATIVE_DIGEST)
        return { id: 'plan-1', requests: params.requests, items: [] }
      }
      if (method === 'packages.apply') {
        assert.equal(params.planId, 'plan-1')
        const request = { id: NATIVE_ID, version: '1.0.0' }
        installed.push(request)
        applied.push(request)
        return { enabled: true, revision: installed.length, packages: [{ id: NATIVE_ID, version: '1.0.0', enabled: true, artifactDigest: NATIVE_DIGEST }] }
      }
      if (method === 'packages.uninstall') {
        // `data` is the store's string enum, not a boolean: `false` is rejected
        // with INSTALL_INVALID_INPUT before anything is removed.
        assert.equal(params.data, 'retain')
        const index = installed.findIndex(row => row.id === params.id)
        if (index >= 0) installed.splice(index, 1)
        return { enabled: true, revision: installed.length, packages: [] }
      }
      if (method === 'packages.enable' || method === 'packages.disable') {
        const enabled = method === 'packages.enable'
        for (const row of installed) if (row.id === params.id) row.enabled = enabled
        return { enabled: true, revision: installed.length, packages: installed.map(row => ({ ...row })) }
      }
      throw Object.assign(new Error('unexpected method'), { code: 'CANDIDATE_METHOD_NOT_READY' })
    },
  }
}

/** Minimal extension runtime: one native row and one legacy row in the market. */
function fakeExtensions({ installed = [] } = {}) {
  const installs = []
  const legacyRow = { id: LEGACY_ID, version: '2.0.0', versions: [] }
  const registry = {
    generatedAt: '2026-01-01T00:00:00.000Z',
    plugins: [
      { id: NATIVE_ID, version: '1.0.0', nativeArtifact: { format: 'ofm-artifact/1' }, artifactDigest: NATIVE_DIGEST, versions: [] },
      legacyRow,
    ],
  }
  const requireLegacy = id => {
    if (!installed.some(row => row.id === id)) throw new Error(`extension "${id}" is not installed`)
  }
  return {
    installs,
    registryStatusSoon: async () => ({ registry, error: '' }),
    registryView: () => registry,
    refreshRegistry: async ({ force }) => {
      assert.equal(force, true)
      // The native mirrors stopped answering. The legacy mirror also carries
      // an older row with this ID, but the package is installed in the store.
      registry.plugins = [legacyRow, { id: NATIVE_ID, version: '0.9.0', versions: [] }]
    },
    hasLegacyInstallation: id => installed.some(row => row.id === id),
    listInstalled: () => installed,
    updatesAvailable: () => [],
    registryMeta: () => ({}),
    auditTail: () => [],
    install: async (id, options) => { installs.push({ id, options }); return { id, version: '2.0.0', enabled: true, state: 'running' } },
    uninstall: async id => { requireLegacy(id); installs.push({ id, uninstall: true }) },
    setEnabled: async (id, enabled) => {
      requireLegacy(id)
      installs.push({ id, enabled })
      return { id, version: '1.0.0', enabled, state: enabled ? 'running' : 'stopped' }
    },
  }
}

/** Serve one request through the real handler and read its JSON answer. */
function request(handler, { method = 'GET', path, body, headers }) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => { void handler(req, res) })
    server.listen(0, '127.0.0.1', async () => {
      try {
        const port = server.address().port
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
          method,
          headers: { ...(body === undefined ? {} : { 'content-type': 'application/json' }), ...headers },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        })
        resolve({ status: response.status, body: await response.json() })
      } catch (error) { reject(error) }
      finally { server.close() }
    })
  })
}

// ── 1. a native row is routed to the store, not the VM installer ──────────────
await check('a native market row installs through the store', async () => {
  const candidate = fakeCandidate()
  const extensions = fakeExtensions()
  const handler = createApiRoutes({ settings: { get: () => ({}) }, extensions, nativeCandidate: Promise.resolve(candidate) })
  const answer = await request(handler, { method: 'POST', path: '/api/our-free-model/extensions/install', body: { id: NATIVE_ID } })
  assert.equal(answer.status, 200, `expected 200, got ${answer.status}: ${JSON.stringify(answer.body)}`)
  assert.equal(answer.body.nativeInstall, true)
  assert.equal(extensions.installs.length, 0, 'the VM installer must not be called for a native row')
  const methods = candidate.calls.map(call => call.method)
  assert.deepEqual(methods, ['packages.plan', 'packages.apply'])
  assert.equal(answer.body.record.version, '1.0.0')
})

// ── 2. a legacy row still goes to the VM installer ────────────────────────────
await check('a legacy market row still uses the VM installer', async () => {
  const candidate = fakeCandidate()
  const extensions = fakeExtensions()
  const handler = createApiRoutes({ settings: { get: () => ({}) }, extensions, nativeCandidate: Promise.resolve(candidate) })
  const answer = await request(handler, { method: 'POST', path: '/api/our-free-model/extensions/install', body: { id: LEGACY_ID } })
  assert.equal(answer.status, 200)
  assert.equal(answer.body.nativeInstall, false)
  assert.equal(extensions.installs.length, 1)
  assert.equal(candidate.calls.length, 0, 'the store must not be touched for a legacy row')
})

// ── 3. no store mounted: the market says so, and install refuses ──────────────
await check('without a store the market reports native as unavailable', async () => {
  const extensions = fakeExtensions()
  const handler = createApiRoutes({ settings: { get: () => ({}) }, extensions })
  const answer = await request(handler, { path: '/api/our-free-model/extensions' })
  assert.equal(answer.status, 200)
  assert.equal(answer.body.native.available, false)
  assert.deepEqual(answer.body.native.packages, [])
})

await check('without a store a native install fails with a named code', async () => {
  const extensions = fakeExtensions()
  const handler = createApiRoutes({ settings: { get: () => ({}) }, extensions })
  const answer = await request(handler, { method: 'POST', path: '/api/our-free-model/extensions/install', body: { id: NATIVE_ID } })
  assert.equal(answer.status, 400)
  assert.match(String(answer.body.error), /NATIVE_CANDIDATE_NOT_ENABLED/)
  assert.equal(extensions.installs.length, 0, 'a native row must not fall back to the VM installer')
})

// ── 4. the market roster reports what the store owns ──────────────────────────
await check('the market roster lists the packages the store owns', async () => {
  const candidate = fakeCandidate()
  candidate.installed.push({ id: NATIVE_ID, version: '1.0.0' })
  const extensions = fakeExtensions()
  const handler = createApiRoutes({ settings: { get: () => ({}) }, extensions, nativeCandidate: Promise.resolve(candidate) })
  const answer = await request(handler, { path: '/api/our-free-model/extensions' })
  assert.equal(answer.body.native.available, true)
  assert.deepEqual(answer.body.native.packages, [{ id: NATIVE_ID, version: '1.0.0', enabled: true }])
})

// ── 5. a store that is still booting must not hang the market page ────────────
//
// The store installs its built-ins on first boot: minutes of downloading. If the
// market waited for that, `/extensions` would outlast the page's own request
// timeout and the shelf would show "signal is aborted without reason" instead of
// rendering. The bound is what turns that into a `starting` answer.
await check('a store still booting answers starting instead of hanging the page', async () => {
  const extensions = fakeExtensions()
  const handler = createApiRoutes({ settings: { get: () => ({}) }, extensions, nativeCandidate: new Promise(() => {}) })
  const started = Date.now()
  const answer = await request(handler, { path: '/api/our-free-model/extensions' })
  const elapsed = Date.now() - started
  assert.equal(answer.status, 200)
  assert.equal(answer.body.native.available, false)
  assert.equal(answer.body.native.starting, true)
  assert.deepEqual(answer.body.native.packages, [])
  // The bound is 1.5s; anything near the page's 20s ceiling means it hung.
  assert.ok(elapsed < 10_000, `the page waited ${elapsed}ms for a booting store`)
})

// ── 6. uninstall and the enable switch are the store's to answer ─────────────
//
// Both used to reach the VM installer for every row, which answers
// `extension "x" is not installed` for a package the store owns — the one place
// the package actually lives. The package stayed, and so did the error.
await check('a native market row uninstalls through the store', async () => {
  const candidate = fakeCandidate()
  candidate.installed.push({ id: NATIVE_ID, version: '1.0.0' })
  const extensions = fakeExtensions({ installed: [] })
  const handler = createApiRoutes({ settings: { get: () => ({}) }, extensions, nativeCandidate: Promise.resolve(candidate) })
  const answer = await request(handler, { method: 'POST', path: '/api/our-free-model/extensions/uninstall', body: { id: NATIVE_ID } })
  assert.equal(answer.status, 200, `expected 200, got ${answer.status}: ${JSON.stringify(answer.body)}`)
  assert.equal(answer.body.nativeUninstall, true)
  assert.equal(answer.body.removed, true)
  assert.equal(extensions.installs.length, 0, 'the VM installer must not be asked to remove a store package')
  assert.deepEqual(candidate.calls.map(call => call.method), ['packages.status', 'packages.uninstall'])
})

await check('a native market row toggles through the store', async () => {
  const candidate = fakeCandidate()
  candidate.installed.push({ id: NATIVE_ID, version: '1.0.0' })
  const extensions = fakeExtensions()
  const handler = createApiRoutes({ settings: { get: () => ({}) }, extensions, nativeCandidate: Promise.resolve(candidate) })
  const answer = await request(handler, { method: 'POST', path: '/api/our-free-model/extensions/toggle', body: { id: NATIVE_ID, enabled: false } })
  assert.equal(answer.status, 200)
  assert.equal(answer.body.nativeToggle, true)
  assert.equal(answer.body.record.enabled, false)
  assert.equal(extensions.installs.length, 0, 'the VM lock has never heard of a store package')
  assert.deepEqual(candidate.calls.map(call => call.method), ['packages.status', 'packages.disable'])
})

await check('an installed native package can be disabled and removed after the plugin market falls back', async () => {
  const candidate = fakeCandidate()
  const extensions = fakeExtensions()
  const handler = createApiRoutes({ settings: { get: () => ({}) }, extensions, nativeCandidate: Promise.resolve(candidate) })
  const route = '/api/our-free-model/extensions'
  const post = (suffix, body) => request(handler, { method: 'POST', path: route + suffix, body })
  const market = async () => (await request(handler, { path: route })).body

  const install = await post('/install', { id: NATIVE_ID })
  assert.equal(install.body.nativeInstall, true)
  const fallback = await post('/registry/refresh', {})
  assert.equal(fallback.status, 200)
  assert.equal(fallback.body.registry.plugins.some(row => row.nativeArtifact !== undefined), false)
  assert.equal(fallback.body.registry.plugins.find(row => row.id === NATIVE_ID)?.version, '0.9.0')
  assert.equal((await market()).native.packages.find(row => row.id === NATIVE_ID)?.enabled, true)

  const toggle = await post('/toggle', { id: NATIVE_ID, enabled: false })
  const disabled = (await market()).native.packages.find(row => row.id === NATIVE_ID)
  const uninstall = await post('/uninstall', { id: NATIVE_ID })
  const removed = !(await market()).native.packages.some(row => row.id === NATIVE_ID)
  const outcome = {
    toggleStatus: toggle.status, nativeToggle: toggle.body.nativeToggle, storeEnabled: disabled?.enabled,
    uninstallStatus: uninstall.status, nativeUninstall: uninstall.body.nativeUninstall, removed,
  }
  console.log(`  plugin fallback: ${JSON.stringify(outcome)}`)
  assert.deepEqual(outcome, {
    toggleStatus: 200, nativeToggle: true, storeEnabled: false, uninstallStatus: 200, nativeUninstall: true, removed: true,
  })
  assert.deepEqual(extensions.installs, [])
})

await check('when both stores have the same ID the visible legacy card acts on its own record', async () => {
  const candidate = fakeCandidate()
  candidate.installed.push({ id: NATIVE_ID, version: '1.0.0', enabled: true })
  const extensions = fakeExtensions({ installed: [{ id: NATIVE_ID, version: '0.9.0' }] })
  const handler = createApiRoutes({ settings: { get: () => ({}) }, extensions, nativeCandidate: Promise.resolve(candidate) })
  const route = '/api/our-free-model/extensions'
  const toggle = await request(handler, { method: 'POST', path: route + '/toggle', body: { id: NATIVE_ID, enabled: false } })
  const uninstall = await request(handler, { method: 'POST', path: route + '/uninstall', body: { id: NATIVE_ID } })
  assert.equal(toggle.status, 200)
  assert.equal(uninstall.status, 200)
  assert.deepEqual(extensions.installs, [{ id: NATIVE_ID, enabled: false }, { id: NATIVE_ID, uninstall: true }])
  assert.deepEqual(candidate.installed, [{ id: NATIVE_ID, version: '1.0.0', enabled: true }])
})

await check('market stats use only signed registry IDs, preserve cache age and enforce host admission for votes', async () => {
  const extensions = fakeExtensions({ installed: [{ id: 'local-only' }] })
  const registry = extensions.registryView()
  registry.plugins.push(...Array.from({ length: 99 }, (_, n) => ({ id: `extra-${n}` })), { id: LEGACY_ID })
  const batches = [], votes = []
  const client = {
    async stats(ids) {
      batches.push(ids)
      if (ids.length === 1) throw new Error('unavailable')
      return { freshness: 'stale', items: ids.map(itemId => ({ itemId, known: true, liked: false, likeCount: 0 })) }
    },
    async like(itemId, key) { votes.push(['like', itemId, key]); return { itemId, liked: true, known: true } },
    async unlike(itemId, key) { votes.push(['unlike', itemId, key]); return { itemId, liked: false, known: true } },
  }
  const handler = createApiRoutes({ settings: { get: () => ({}) }, extensions, marketStatsClient: Promise.resolve(client) })
  const path = '/api/our-free-model/extensions'
  const answer = await request(handler, { path })
  assert.equal(answer.status, 200)
  assert.deepEqual(batches.map(batch => batch.length), [100, 1])
  assert.equal(batches.flat().includes('local-only'), false)
  assert.equal(answer.body.marketStats.items.length, 101)
  assert.equal(answer.body.marketStats.items[0].likeCount, 0)
  assert.equal(answer.body.marketStats.freshness, 'stale')
  assert.equal(answer.body.marketStats.items.at(-1).likeCount, null)
  const vote = (action, id, headers) => request(handler, {
    path: `${path}/market-stats/${action}`, method: 'POST', body: { id, idempotencyKey: `test-${action}` }, headers,
  })
  assert.equal((await vote('like', LEGACY_ID, { origin: 'http://foreign.invalid' })).status, 403)
  assert.equal((await vote('like', 'local-only')).status, 400)
  assert.equal((await vote('like', LEGACY_ID)).body.liked, true)
  assert.equal((await vote('unlike', LEGACY_ID)).body.liked, false)
  assert.deepEqual(votes, [['like', LEGACY_ID, 'test-like'], ['unlike', LEGACY_ID, 'test-unlike']])
})

await check('stats are optional and a failed download signal cannot roll back an activated package', async () => {
  const extensions = fakeExtensions()
  const path = '/api/our-free-model/extensions'
  const deps = { settings: { get: () => ({}) }, extensions }
  const offline = await request(createApiRoutes(deps), { path })
  assert.equal(offline.status, 200)
  assert.ok(offline.body.marketStats.items.every(row => row.known === false && row.liked === null && row.reason === 'endpoint-unconfigured'))
  const signals = []
  const marketStatsClient = { async signal(...args) { signals.push(args); throw new Error('unavailable') } }
  const install = (handler, id) => request(handler, { method: 'POST', path: `${path}/install`, body: { id } })
  const handler = createApiRoutes({ ...deps, marketStatsClient })
  assert.equal((await install(handler, NATIVE_ID)).status, 400)
  assert.equal(signals.length, 0)
  assert.equal((await install(handler, LEGACY_ID)).status, 200)
  const native = createApiRoutes({ ...deps, marketStatsClient, nativeCandidate: Promise.resolve(fakeCandidate()) })
  assert.equal((await install(native, NATIVE_ID)).status, 200)
  assert.deepEqual(signals.map(([id, kind]) => [id, kind]), [[LEGACY_ID, 'download'], [NATIVE_ID, 'download']])
  assert.ok(signals.every(([, , key]) => key.startsWith('install-')))
  assert.notEqual(signals[0][2], signals[1][2])
})

if (failures.length > 0) {
  console.error(`\n${failures.length} failed: ${failures.join(', ')}`)
  process.exitCode = 1
} else {
  console.log('\nnative market routing checks passed')
}
