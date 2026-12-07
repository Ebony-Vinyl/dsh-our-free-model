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
        return { enabled: true, revision: installed.length, packages: installed.map(row => ({ id: row.id, version: row.version, enabled: true })) }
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
        return { enabled: true, revision: installed.length, packages: installed.map(row => ({ id: row.id, version: row.version, enabled })) }
      }
      throw Object.assign(new Error('unexpected method'), { code: 'CANDIDATE_METHOD_NOT_READY' })
    },
  }
}

/** Minimal extension runtime: one native row and one legacy row in the market. */
function fakeExtensions({ installed = [] } = {}) {
  const installs = []
  return {
    installs,
    registryStatusSoon: async () => ({
      registry: {
        generatedAt: '2026-01-01T00:00:00.000Z',
        plugins: [
          { id: NATIVE_ID, version: '1.0.0', nativeArtifact: { format: 'ofm-artifact/1' }, artifactDigest: NATIVE_DIGEST, versions: [] },
          { id: LEGACY_ID, version: '2.0.0', versions: [] },
        ],
      },
      error: '',
    }),
    registryView: () => ({
      generatedAt: '2026-01-01T00:00:00.000Z',
      plugins: [
        { id: NATIVE_ID, version: '1.0.0', nativeArtifact: { format: 'ofm-artifact/1' }, artifactDigest: NATIVE_DIGEST, versions: [] },
        { id: LEGACY_ID, version: '2.0.0', versions: [] },
      ],
    }),
    listInstalled: () => installed,
    updatesAvailable: () => [],
    registryMeta: () => ({}),
    auditTail: () => [],
    install: async (id, options) => { installs.push({ id, options }); return { id, version: '2.0.0', enabled: true, state: 'running' } },
    uninstall: async id => { installs.push({ id, uninstall: true }) },
    setEnabled: async (id, enabled) => { installs.push({ id, enabled }); return { id, version: '1.0.0', enabled, state: enabled ? 'running' : 'stopped' } },
  }
}

/** Serve one request through the real handler and read its JSON answer. */
function request(handler, { method = 'GET', path, body }) {
  return new Promise((resolve, reject) => {
    const server = http.createServer((req, res) => { void handler(req, res) })
    server.listen(0, '127.0.0.1', async () => {
      try {
        const port = server.address().port
        const response = await fetch(`http://127.0.0.1:${port}${path}`, {
          method,
          headers: body === undefined ? {} : { 'content-type': 'application/json' },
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
  assert.deepEqual(candidate.calls.map(call => call.method), ['packages.uninstall'])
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
  assert.deepEqual(candidate.calls.map(call => call.method), ['packages.disable'])
})

if (failures.length > 0) {
  console.error(`\n${failures.length} failed: ${failures.join(', ')}`)
  process.exitCode = 1
} else {
  console.log('\nnative market routing checks passed')
}
