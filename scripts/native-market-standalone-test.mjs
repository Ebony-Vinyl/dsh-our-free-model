// The desktop console's 安装 button used to reach the VM installer for every row.
//
// A native row lives in the plugin-platform store, so the legacy installer
// answers "the extension requires plugin API 3" and the install never happens.
// This drives the real management router with a fake store: the same route must
// plan/apply against the store, expose the roster, and leave legacy rows on the
// old path.
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { fileURLToPath, pathToFileURL } from 'node:url'

const { createManagement } = await import(pathToFileURL(fileURLToPath(new URL('../packages/standalone/management.mjs', import.meta.url))).href)

const NATIVE_ID = 'fixture-native'
const LEGACY_ID = 'fixture-legacy'
const NATIVE_DIGEST = 'a'.repeat(64)

let failures = 0
const check = (name, actual, expected) => {
  const ok = JSON.stringify(actual) === JSON.stringify(expected)
  if (!ok) failures++
  console.log((ok ? 'ok  ' : 'FAIL') + ' ' + name + (ok ? '' : '\n       got      ' + String(JSON.stringify(actual)).slice(0, 300) + '\n       expected ' + String(JSON.stringify(expected)).slice(0, 300)))
}

function fakeCandidate() {
  const calls = []
  const installed = []
  return {
    calls, installed,
    async dispatch({ method, params }) {
      calls.push({ method, params })
      if (method === 'packages.status') {
        return { enabled: true, revision: installed.length, packages: installed.map(row => ({ id: row.id, version: row.version, enabled: row.enabled })) }
      }
      if (method === 'packages.plan') {
        assert.equal(params.requests[0].artifactDigest, NATIVE_DIGEST)
        return { id: 'plan-1', requests: params.requests, items: [] }
      }
      if (method === 'packages.apply') {
        assert.equal(params.planId, 'plan-1')
        const existing = installed.find(row => row.id === NATIVE_ID)
        if (existing) existing.version = '1.0.0'
        else installed.push({ id: NATIVE_ID, version: '1.0.0', enabled: true })
        return { enabled: true, revision: installed.length, packages: installed.map(row => ({ ...row })) }
      }
      if (method === 'packages.uninstall') {
        assert.equal(params.data, 'retain')
        const index = installed.findIndex(row => row.id === params.id)
        if (index >= 0) installed.splice(index, 1)
        return { enabled: true, revision: installed.length, packages: installed.map(row => ({ ...row })) }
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

function fakeExtensions({ installed = [] } = {}) {
  const installs = []
  const registry = {
    generatedAt: '2026-12-07T00:00:00.000Z',
    plugins: [
      { id: NATIVE_ID, version: '1.0.0', name: 'Fixture Native', description: '', author: 'OFM', license: 'MIT', kind: 'agent', kinds: ['agent'], type: 'agent', permissions: { network: [], secrets: [], storage: false }, config: [], hooks: [], pages: [], requires: [], provides: [], selfTestAvailable: false, source: 'native', verified: true, nativeArtifact: { format: 'ofm-artifact/1' }, artifactDigest: NATIVE_DIGEST, versions: [{ version: '1.0.0', sha256: NATIVE_DIGEST, installable: true }], installed: false, updateAvailable: false, installable: true, state: 'stopped', fileCount: 1 },
      { id: LEGACY_ID, version: '2.0.0', name: 'Fixture Legacy', description: '', author: 'test', license: 'MIT', kind: 'enhancement', kinds: ['enhancement'], type: 'enhancement', permissions: { network: [], secrets: [], storage: false }, config: [], hooks: ['onRequest'], pages: [], requires: [], provides: [], selfTestAvailable: false, source: 'registry', verified: true, versions: [{ version: '2.0.0', sha256: 'b'.repeat(64), installable: true }], installed: false, updateAvailable: false, installable: true, state: 'stopped', fileCount: 1 },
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
      registry.plugins = registry.plugins.filter(row => row.nativeArtifact === undefined)
    },
    hasLegacyInstallation: id => installed.some(row => row.id === id),
    listInstalled: () => installed,
    updatesAvailable: () => [],
    registryMeta: () => ({ source: 'fixture', fetchedAt: 0, generatedAt: registry.generatedAt, soakHours: 2 }),
    auditTail: () => [],
    pages: () => [],
    install: async (id, options) => { installs.push({ id, options }); return { id, version: '2.0.0', enabled: true, state: 'running' } },
    uninstall: async id => { requireLegacy(id); installs.push({ id, uninstall: true }) },
    setEnabled: async (id, enabled) => {
      requireLegacy(id)
      installs.push({ id, enabled })
      return { id, version: '2.0.0', enabled, state: enabled ? 'running' : 'stopped' }
    },
  }
}

function request(server, { method = 'GET', path, body, cookie = '' }) {
  return new Promise((resolve, reject) => {
    const address = server.address()
    const payload = body === undefined ? undefined : JSON.stringify(body)
    const req = http.request({ host: '127.0.0.1', port: address.port, path, method,
      headers: { ...(payload === undefined ? {} : { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }), ...(cookie === '' ? {} : { cookie }) } }, response => {
      let text = ''
      response.on('data', chunk => { text += chunk })
      response.on('end', () => {
        let json = null
        try { json = JSON.parse(text) } catch { /* non-JSON is a failure the caller prints */ }
        resolve({ status: response.statusCode, headers: response.headers, body: json })
      })
    })
    req.on('error', reject)
    req.end(payload)
  })
}

async function open(management) {
  const server = http.createServer((req, res) => { void management.handleRequest(req, res).then(handled => { if (!handled) { res.writeHead(404); res.end() } }) })
  server.listen(0, '127.0.0.1')
  await once(server, 'listening')
  management.setPort(server.address().port)
  const minted = management.mintBootstrap()
  const token = new URLSearchParams(minted.slice(1)).get('login')
  const login = await request(server, { method: 'POST', path: '/api/management/session', body: { bootstrapToken: token } })
  assert.equal(login.status, 200)
  const cookie = String(login.headers['set-cookie']).split(';')[0]
  return { server, cookie }
}

function managementWith({ candidate, extensions }) {
  let key = 'fixture-forward-key'
  const stores = { settings: {
    get: () => ({ forwardKey: key, managementKey: 'fixture-management-key', developerPlugins: false, autoUpdateExtensions: false }),
    update: patch => { if (typeof patch.forwardKey === 'string') key = patch.forwardKey },
    flush: () => {},
  } }
  return createManagement({ stores, extensions, nativeCandidate: candidate === undefined ? undefined : Promise.resolve(candidate), info: () => ({ product: 'fixture', dataDir: 'fixture' }) })
}

{
  const candidate = fakeCandidate(), extensions = fakeExtensions()
  const management = managementWith({ candidate, extensions })
  const { server, cookie } = await open(management)
  try {
    const before = await request(server, { path: '/api/management/plugins', cookie })
    check('the desktop market lists native rows and reports the store roster', {
      status: before.status,
      nativeAvailable: before.body?.native?.available,
      nativeRow: before.body?.registry?.plugins?.some(row => row.id === NATIVE_ID && row.nativeArtifact !== undefined),
      legacyRow: before.body?.registry?.plugins?.some(row => row.id === LEGACY_ID),
    }, { status: 200, nativeAvailable: true, nativeRow: true, legacyRow: true })

    const install = await request(server, { method: 'POST', path: '/api/management/plugins/install', body: { id: NATIVE_ID }, cookie })
    check('a native row installs through packages.plan/apply, not the VM installer', {
      status: install.status,
      nativeInstall: install.body?.nativeInstall,
      version: install.body?.record?.version,
      vmInstalls: extensions.installs.length,
      methods: candidate.calls.filter(call => call.method.startsWith('packages.')).map(call => call.method).slice(-2),
    }, { status: 200, nativeInstall: true, version: '1.0.0', vmInstalls: 0, methods: ['packages.plan', 'packages.apply'] })

    const after = await request(server, { path: '/api/management/plugins', cookie })
    check('the installed native package appears in the store roster', {
      status: after.status,
      packages: after.body?.native?.packages?.map(row => [row.id, row.version, row.enabled]),
    }, { status: 200, packages: [[NATIVE_ID, '1.0.0', true]] })

    const fallback = await request(server, { method: 'POST', path: '/api/management/plugins/registry/refresh', body: {}, cookie })
    check('the desktop market falls back to legacy and no longer lists the native package', {
      status: fallback.status,
      ids: fallback.body?.registry?.plugins?.map(row => row.id),
    }, { status: 200, ids: [LEGACY_ID] })

    const toggle = await request(server, { method: 'POST', path: '/api/management/plugins/toggle', body: { id: NATIVE_ID, enabled: false }, cookie })
    const afterToggle = await request(server, { path: '/api/management/plugins', cookie })
    const disabled = afterToggle.body?.native?.packages?.find(row => row.id === NATIVE_ID)
    check('after fallback the native switch writes the store enabled bit', {
      status: toggle.status,
      nativeToggle: toggle.body?.nativeToggle,
      enabled: toggle.body?.record?.enabled,
      storeEnabled: disabled?.enabled,
      vmToggles: extensions.installs.filter(row => row.enabled !== undefined).length,
    }, { status: 200, nativeToggle: true, enabled: false, storeEnabled: false, vmToggles: 0 })

    const uninstall = await request(server, { method: 'POST', path: '/api/management/plugins/uninstall', body: { id: NATIVE_ID }, cookie })
    const uninstallCall = candidate.calls.at(-1)
    const afterUninstall = await request(server, { path: '/api/management/plugins', cookie })
    check('after fallback native uninstall removes the store record and keeps its data', {
      status: uninstall.status,
      nativeUninstall: uninstall.body?.nativeUninstall,
      removed: uninstall.body?.removed,
      stillInstalled: afterUninstall.body?.native?.packages?.some(row => row.id === NATIVE_ID),
      lastMethod: uninstallCall?.method,
      lastData: uninstallCall?.params?.data,
    }, { status: 200, nativeUninstall: true, removed: true, stillInstalled: false, lastMethod: 'packages.uninstall', lastData: 'retain' })

    const legacy = await request(server, { method: 'POST', path: '/api/management/plugins/install', body: { id: LEGACY_ID, version: '2.0.0' }, cookie })
    check('a legacy row still installs through extensions.install', {
      status: legacy.status,
      nativeInstall: legacy.body?.nativeInstall,
      vmInstalls: extensions.installs.filter(row => row.id === LEGACY_ID && row.uninstall !== true && row.enabled === undefined).length,
    }, { status: 200, nativeInstall: false, vmInstalls: 1 })
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await management.dispose()
  }
}

{
  const extensions = fakeExtensions({ installed: [{ id: LEGACY_ID, version: '2.0.0', enabled: true }] })
  const management = managementWith({ extensions })
  const { server, cookie } = await open(management)
  try {
    const before = await request(server, { path: '/api/management/plugins', cookie })
    check('without a store the market says so instead of claiming native rows are installable', {
      status: before.status,
      nativeAvailable: before.body?.native?.available,
    }, { status: 200, nativeAvailable: false })
    const install = await request(server, { method: 'POST', path: '/api/management/plugins/install', body: { id: NATIVE_ID }, cookie })
    check('a native install without a store is a 400 with the real code, not a 500', {
      status: install.status,
      error: install.body?.error,
    }, { status: 400, error: 'NATIVE_CANDIDATE_NOT_ENABLED' })
    for (const action of ['toggle', 'uninstall']) {
      const path = '/api/management/plugins/' + action
      const native = await request(server, { method: 'POST', path, body: { id: NATIVE_ID, enabled: false }, cookie })
      const legacy = await request(server, { method: 'POST', path, body: { id: LEGACY_ID, enabled: false }, cookie })
      check(`without a store ${action} reports a named error for the native ID and still handles installed legacy`, {
        native: [native.status, native.body?.error],
        legacy: [legacy.status, legacy.body?.ok],
      }, { native: [400, 'NATIVE_CANDIDATE_NOT_ENABLED'], legacy: [200, true] })
    }
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await management.dispose()
  }
}

{
  const candidate = fakeCandidate()
  const extensions = fakeExtensions()
  const management = managementWith({ candidate, extensions })
  const { server, cookie } = await open(management)
  const path = '/api/management/plugins'
  const read = async () => (await request(server, { path, cookie })).body.native
  const post = action => request(server, {
    path: path + '/' + action, method: 'POST', body: { id: NATIVE_ID, enabled: false }, cookie,
  })
  try {
    check('an empty native store is available', await read(), { available: true, revision: 0, packages: [] })
    const dispatch = candidate.dispatch
    const current = { id: NATIVE_ID, version: '1.0.0', enabled: true }
    for (const status of [{}, { enabled: true, packages: [{}] }, { enabled: true, packages: [current, current] }, undefined]) {
      candidate.dispatch = async ({ method }) => {
        assert.equal(method, 'packages.status')
        return status
      }
      check('rejects incomplete store snapshot ' + JSON.stringify(status), await read(), {
        available: false, packages: [], error: 'NATIVE_STATUS_UNAVAILABLE',
      })
    }
    for (const action of ['toggle', 'uninstall']) {
      const answer = await post(action)
      check('an unavailable native store blocks ' + action, [answer.status, answer.body.error], [400, 'NATIVE_STATUS_UNAVAILABLE'])
    }
    candidate.dispatch = async () => ({ enabled: true, recoveryRequired: true, packages: [current] })
    check('a store awaiting recovery is unavailable', await read(), {
      available: false, packages: [], error: 'CANDIDATE_INSTALL_RECOVERY_NOT_READY',
    })
    candidate.installed.push(current)
    candidate.dispatch = async call => {
      if (call.method === 'packages.status' || call.method === 'packages.plan') return dispatch(call)
      return { enabled: true, recoveryRequired: true, packages: [current] }
    }
    for (const action of ['install', 'toggle', 'uninstall']) {
      const answer = await post(action)
      check('recovery during ' + action + ' cannot report success', [answer.status, answer.body.error], [400, 'CANDIDATE_INSTALL_RECOVERY_NOT_READY'])
    }
    for (const [action, actual] of [
      ['install', { ...current, version: '0.9.0' }],
      ['install', { ...current, artifactDigest: 'b'.repeat(64) }],
      ['toggle', { ...current, enabled: true }],
    ]) {
      candidate.dispatch = async call => {
        if (call.method === 'packages.status' || call.method === 'packages.plan') return dispatch(call)
        return { enabled: true, packages: [actual] }
      }
      const answer = await post(action)
      check('an inconsistent ' + action + ' cannot report success', [answer.status, answer.body.error], [400, 'NATIVE_STATUS_UNAVAILABLE'])
    }
    candidate.dispatch = async call => {
      if (call.method === 'packages.status' || call.method === 'packages.plan') return dispatch(call)
      return undefined
    }
    for (const action of ['install', 'toggle', 'uninstall']) {
      const answer = await post(action)
      check('an unanswered ' + action + ' cannot report success', [answer.status, answer.body.error], [400, 'NATIVE_STATUS_UNAVAILABLE'])
    }
    check('native failures did not touch the legacy store', extensions.installs, [])
  } finally {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
    await management.dispose()
  }
}

if (failures > 0) {
  console.error(String(failures) + ' check(s) failed')
  process.exitCode = 1
}
