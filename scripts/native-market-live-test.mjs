// Install a real package from the official market, then manage it while the
// native mirrors are unavailable to the market. The store stays open.
//
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)))
const verificationRoot = path.join(ROOT, '.verify')
fs.mkdirSync(verificationRoot, { recursive: true })
const dataDir = fs.mkdtempSync(path.join(verificationRoot, 'native-market-live-'))
const nativeDirectory = path.join(dataDir, 'native-product')
const hostVersion = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8')).version

process.env.SystemRoot ??= 'C:\\Windows'

const { createApiRoutes } = await import('../index.js')
const { createExtensionRuntime } = await import('../src/extensions.js')
const { createProductionNativeCandidate, CANDIDATE_CAPABILITIES, openCandidateHost } = await import('../src/plugin-platform/dist/host.mjs')

const liveFetch = globalThis.fetch
let candidate, host, extensions, server
try {
  console.log(`Starting a production candidate in ${dataDir}`)
  candidate = await createProductionNativeCandidate({
    dataDir: nativeDirectory,
    logger: {},
  })

  extensions = createExtensionRuntime({ dataDir, logger: {}, hostVersion, nativeHost: CANDIDATE_CAPABILITIES })
  host = await openCandidateHost({ directory: nativeDirectory, options: candidate, extensions, ready: extensions.init(), hostVersion })
  // The product boot warms the registry; this harness mounts the runtime
  // directly and must refresh it explicitly.
  await extensions.refreshRegistry({ force: true })

  const handler = createApiRoutes({ settings: { get: () => ({}) }, extensions, nativeCandidate: Promise.resolve(host) })
  server = http.createServer((req, res) => { void handler(req, res).catch(error => {
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: String(error?.message ?? error) }))
  }) })
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const route = `http://127.0.0.1:${server.address().port}/api/our-free-model/extensions`
  const market = async () => (await fetch(route, { signal: AbortSignal.timeout(15_000) })).json()
  const post = async (operation, body) => {
    const response = await fetch(route + operation, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(250_000),
    })
    return { status: response.status, body: await response.json() }
  }
  const roster = async () => (await host.dispatch({ method: 'packages.status', params: {} })).packages

  const before = await market()
  const rows = before.registry?.plugins ?? []
  const nativeRows = rows.filter(row => row.nativeArtifact !== undefined)
  console.log(JSON.stringify({ marketRows: rows.length, nativeRows: nativeRows.length, storeBefore: before.native?.packages?.length }))
  assert.equal(before.native?.available, true, before.native?.error)
  const owned = new Set(before.native.packages.map(row => row.id))
  const fresh = nativeRows.find(row => row.installable && !owned.has(row.id))
  assert.ok(fresh, 'the market must include an installable native package outside the built-in bundle')
  const { id } = fresh

  const install = await post('/install', { id })
  const afterInstall = await roster()
  console.log(JSON.stringify({ id, installStatus: install.status, storeAfterInstall: afterInstall.length }))
  assert.equal(install.status, 200, install.body.error)
  assert.equal(install.body.nativeInstall, true)
  assert.equal(afterInstall.find(row => row.id === id)?.enabled, true)

  // Simulate the native index failing on every mirror. The legacy index and
  // its signature still come from the official mirrors.
  globalThis.fetch = (input, init) => {
    const pathname = new URL(input instanceof Request ? input.url : String(input)).pathname
    if (/\/native-registry\.(json|sig)$/.test(pathname)) return Promise.resolve(new Response(null, { status: 503 }))
    return liveFetch(input, init)
  }
  const fallback = await post('/registry/refresh', {})
  globalThis.fetch = liveFetch
  assert.equal(fallback.status, 200, fallback.body.error)
  assert.equal(fallback.body.registryError, '')
  const fallbackRows = fallback.body.registry.plugins
  assert.ok(fallbackRows.length > 0)
  assert.equal(fallbackRows.some(row => row.nativeArtifact !== undefined), false)

  const toggle = await post('/toggle', { id, enabled: false })
  const storeEnabled = (await roster()).find(row => row.id === id)?.enabled
  const uninstall = await post('/uninstall', { id })
  const finalRoster = await roster()
  const removed = !finalRoster.some(row => row.id === id)
  console.log(JSON.stringify({
    id, fallbackRows: fallbackRows.length, nativeRows: 0, toggleStatus: toggle.status, storeEnabled,
    uninstallStatus: uninstall.status, removed, storeAfterUninstall: finalRoster.length,
  }))
  assert.equal(toggle.status, 200, toggle.body.error)
  assert.equal(toggle.body.nativeToggle, true)
  assert.equal(storeEnabled, false)
  assert.equal(uninstall.status, 200, uninstall.body.error)
  assert.equal(uninstall.body.nativeUninstall, true)
  assert.equal(removed, true)
} catch (error) {
  console.error('ERROR', error?.code ?? '', String(error?.message ?? error).slice(0, 600))
  process.exitCode = 1
} finally {
  globalThis.fetch = liveFetch
  if (server?.listening) {
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
  await host?.close()
  await extensions?.dispose()
  await candidate?.close()
}
