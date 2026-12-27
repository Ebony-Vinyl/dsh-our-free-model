// The product host must be able to install, not only to mount.
//
// `packages.*` lives on the installation store, and the store asserts an empty
// runtime when it opens. A candidate populated by restoring a snapshot therefore
// has no store and answers CANDIDATE_INSTALL_NOT_READY forever, which is what the
// management panel's install route hits. This pins the other half of that
// invariant: an installation-backed candidate exposes the store and mounts its
// initial requests, and a candidate may still not declare both modes at once.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import zlib from 'node:zlib'
import { createExtensionRuntime } from '../../extensions.js'
import { CANDIDATE_CAPABILITIES, prepareCandidateDirectory, openCandidateHost } from '../candidate.mjs'
import { prepareBuiltinCatalog } from '../builtin-catalog-async.mjs'
import { createProductionInitializer, createProductionNativeCandidate } from '../production.mjs'
import { defaultProductionBundleRoot, readProductionBundle } from '../production-bundle.mjs'
import { verifyPrivatePaths } from '../auth/security.mjs'
// Only the local fixture builder needs the sibling extension checkout. The
// shipped catalogue and its recovery path run from the main repository alone.
const extensionsRoot = process.env.OFM_EXTENSIONS_ROOT
  ? path.resolve(process.env.OFM_EXTENSIONS_ROOT)
  : fileURLToPath(new URL('../../../../ofm-extensions/', import.meta.url))
const artifactLib = path.join(extensionsRoot, 'scripts/artifact-lib/index.mjs')

test('a damaged persistent native bundle cache is rebuilt from the immutable archive', { timeout: 60000 }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-bundle-cache-repair-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const bundleRoot = defaultProductionBundleRoot()
  const cacheDirectory = path.join(root, 'cache')
  const first = readProductionBundle(bundleRoot, { cacheDirectory })
  const active = JSON.parse(fs.readFileSync(path.join(bundleRoot, 'active.json'), 'utf8'))
  const cached = path.join(cacheDirectory, active.bundleDigest)
  const target = path.join(cached, 'bundles', active.bundleDigest, 'bundle.json')
  fs.writeFileSync(target, '{}')
  const repaired = readProductionBundle(bundleRoot, { cacheDirectory })
  assert.equal(repaired.digest, first.digest)
  assert.deepEqual(repaired.packages.map(row => row.id), first.packages.map(row => row.id))
  assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).digest, active.bundleDigest)
  assert.deepEqual(fs.readdirSync(cacheDirectory).filter(name => name.includes('.invalid-')), [])
  const packageFile = path.join(repaired.packages[0].root, 'files', repaired.packages[0].checked.descriptor.files[0].path)
  fs.appendFileSync(packageFile, '\ncorrupt package file\n')
  const repairedFile = readProductionBundle(bundleRoot, { cacheDirectory })
  assert.equal(repairedFile.digest, first.digest)
  assert.equal(fs.readFileSync(packageFile, 'utf8').includes('corrupt package file'), false)
  fs.writeFileSync(path.join(repairedFile.packages[0].root, 'artifact.json'), '{}')
  const repairedArtifact = readProductionBundle(bundleRoot, { cacheDirectory })
  assert.equal(repairedArtifact.digest, first.digest)
  assert.ok(Object.keys(JSON.parse(fs.readFileSync(path.join(repairedArtifact.packages[0].root, 'artifact.json'), 'utf8'))).length > 0)
  const extraFile = path.join(repairedArtifact.packages[0].root, 'files', 'undeclared-extra.txt')
  fs.writeFileSync(extraFile, 'must not survive cache verification')
  const repairedExtra = readProductionBundle(bundleRoot, { cacheDirectory })
  assert.equal(repairedExtra.digest, first.digest)
  assert.equal(fs.existsSync(extraFile), false)
})

test('a failed cache rebuild restores the quarantined cache and leaves no invalid directory', { timeout: 60000 }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-bundle-cache-restore-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const sourceRoot = defaultProductionBundleRoot()
  const bundleRoot = path.join(root, 'bundle')
  fs.cpSync(sourceRoot, bundleRoot, { recursive: true })
  fs.rmSync(path.join(bundleRoot, 'bundles'), { recursive: true, force: true })
  const cacheDirectory = path.join(root, 'cache')
  const first = readProductionBundle(sourceRoot, { cacheDirectory })
  const active = JSON.parse(fs.readFileSync(path.join(bundleRoot, 'active.json'), 'utf8'))
  const cached = path.join(cacheDirectory, active.bundleDigest)
  fs.writeFileSync(path.join(cached, 'bundles', active.bundleDigest, 'bundle.json'), '{}')
  fs.writeFileSync(path.join(bundleRoot, `bundle-${active.bundleDigest}.json.gz`), Buffer.from('not gzip'))
  assert.throws(() => readProductionBundle(bundleRoot, { cacheDirectory }), /incorrect header|unexpected end|invalid/i)
  assert.equal(first.digest, active.bundleDigest)
  assert.deepEqual(fs.readdirSync(cacheDirectory).filter(name => name.includes('.invalid-')), [])
  assert.ok(fs.existsSync(path.join(cached, 'active.json')), 'the previous cache is restored after a failed rebuild')
})

test('built-in catalog verification stays off the main thread and persists beneath a private directory', { timeout: 240000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-builtin-worker-'))
  const directory = path.join(root, '内置包 candidate-artifacts')
  const bundleRoot = fileURLToPath(new URL('../../../vendor/ofm-native/', import.meta.url))
  let eventLoopTicks = 0
  let ticker
  try {
    const controller = new AbortController()
    await assert.rejects(prepareBuiltinCatalog({ bundleRoot, directory }, {
      signal: controller.signal,
      onPhase({ phase }) { if (phase === 'bundle-verification-running') controller.abort() },
    }), { code: 'NATIVE_BUILTIN_PREPARATION_CANCELLED' })
    const first = await prepareBuiltinCatalog({ bundleRoot, directory }, {
      onPhase({ phase }) {
        if (phase === 'bundle-verification-running') ticker = setInterval(() => { eventLoopTicks++ }, 2)
      },
    })
    clearInterval(ticker)
    const active = JSON.parse(fs.readFileSync(path.join(bundleRoot, 'active.json'), 'utf8'))
    const cacheRoot = path.join(directory, 'bundle-cache')
    const cachedBundle = path.join(cacheRoot, active.bundleDigest)
    assert.ok(eventLoopTicks > 0, 'catalog verification should not block the host event loop')
    assert.ok(first.packages.length > 0)
    assert.ok(fs.existsSync(path.join(cachedBundle, 'active.json')), 'verified archive should survive in the candidate cache')
    await verifyPrivatePaths([directory, cacheRoot, cachedBundle])

    const second = await prepareBuiltinCatalog({ bundleRoot, directory })
    assert.deepEqual(second.initialRequests, first.initialRequests)
    assert.deepEqual(second.packages.map(row => row.checked.descriptor.digest), first.packages.map(row => row.checked.descriptor.digest))
    fs.writeFileSync(path.join(cachedBundle, 'active.json'), '{}')
    const orphan = path.join(cacheRoot, `${active.bundleDigest}.invalid-deadbeef-0000`)
    fs.mkdirSync(orphan, { recursive: true })
    fs.writeFileSync(path.join(orphan, 'stale.txt'), 'orphan')
    const repaired = await prepareBuiltinCatalog({ bundleRoot, directory })
    assert.equal(repaired.digest, first.digest)
    assert.deepEqual(repaired.packages.map(row => row.checked.descriptor.digest), first.packages.map(row => row.checked.descriptor.digest))
    assert.notEqual(fs.readFileSync(path.join(cachedBundle, 'active.json'), 'utf8'), '{}')
    assert.equal(fs.existsSync(orphan), false, 'startup cleanup removes orphaned invalid cache copies')
  } finally {
    clearInterval(ticker)
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 })
  }
})

test('an installation-backed candidate exposes packages.* and mounts its initial requests', {
  timeout: 240000,
  skip: !fs.existsSync(artifactLib) && 'local fixture requires the ofm-extensions artifact builder',
}, async t => {
  const { buildPackage } = await import(pathToFileURL(artifactLib).href)
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-candidate-install-'))
  // Cleanup is registered last (after the candidate and runtime) because node
  // runs `t.after` hooks in registration order: deleting the tree first would
  // pull the lock files out from under close() and surface STORE_LOCKED.
  let candidate
  const artifactsRoot = path.join(root, 'artifacts')
  const built = buildPackage({ sourceDirectory: path.join(extensionsRoot, 'packages', 'tools-calc'), artifactsRoot })
  const { buildNativeRegistry } = await import(pathToFileURL(path.join(extensionsRoot, 'scripts/artifact-lib/native-registry.mjs')).href)
  const indexFile = path.join(root, 'native-registry.json')
  buildNativeRegistry({ artifactsRoot, outputFile: indexFile })
  const base = pathToFileURL(artifactsRoot + path.sep).href, indexBase = pathToFileURL(root + path.sep).href
  const directory = path.join(root, 'candidate')
  const options = {
    id: 'installation-candidate', purpose: 'product', environment: {},
    installation: {
      catalog: {
        sources: [{ id: 'local-artifacts', authority: 'ofm-test', priority: 100, kind: 'local', format: 'native',
          mirrors: [{ id: 'local-mirror', indexUrl: pathToFileURL(indexFile).href, artifactBaseUrl: base, allowedUrls: [base, indexBase] }] }],
        trust: { authorities: [] },
        grants: [{ sourceId: 'local-artifacts', enabled: true, unsignedLocal: true }],
        network: {}, environment: {}, limits: {},
      },
      initialRequests: [{ id: built.id, version: built.version, builtin: true }],
      authorize: () => true,
    },
  }
  prepareCandidateDirectory(directory, options)
  const extensionsRuntime = createExtensionRuntime({ dataDir: path.join(root, 'host'), hostVersion: '2.9.3', nativeHost: CANDIDATE_CAPABILITIES })
  const controller = new AbortController()
  options.installation.signal = controller.signal
  options.installation.onPhase = ({ phase }) => { if (phase === 'verified') controller.abort() }
  await assert.rejects(openCandidateHost({ directory, options, extensions: extensionsRuntime, ready: extensionsRuntime.init(), hostVersion: '2.9.3' }), { code: 'INSTALL_CANCELLED' })
  assert.equal(extensionsRuntime.native.listInstalled().length, 0)
  delete options.installation.signal
  delete options.installation.onPhase
  candidate = await openCandidateHost({ directory, options, extensions: extensionsRuntime, ready: extensionsRuntime.init(), hostVersion: '2.9.3' })
  t.after(async () => { await candidate.close(); await extensionsRuntime.native.shutdown(); fs.rmSync(root, { recursive: true, force: true }) })

  const status = await candidate.dispatch({ method: 'packages.status', params: {} })
  assert.equal(status.enabled, true, 'the installation store must be open')
  assert.deepEqual(status.packages.map(row => row.id), [built.id])
  assert.equal(status.packages[0].origin, 'builtin')
  assert.equal(status.packages[0].artifactDigest, built.digest)
  assert.equal(status.recoveryRequired, false)

  // The listing is the same store, so the install route has something to act on.
  const listed = await candidate.dispatch({ method: 'sources.list', params: {} })
  assert.ok(listed.items.some(row => row.id === built.id))

  // Scopes follow the live runtime rather than a boot-time capture: whatever the
  // store just mounted is what the model layer must see, with no snapshot passed.
  const installed = candidate.status().packages.find(row => row.id === built.id)
  assert.equal(installed.artifactDigest, built.digest)
  assert.deepEqual(candidate.providerScopes(), [{ packageId: built.id, providerId: 'calc' }])
  assert.equal(candidate.status().packagesManager.enabled, true)
  assert.equal((candidate.status().pending ?? []).includes('signed-installation-store'), false)
})

test('production initializers run once, filter by package and digest, and retry after failure', async () => {
  const calls = []
  let fail = true, release
  const gate = new Promise(resolve => { release = resolve })
  const entries = [
    { packageId: 'ready', artifactDigest: 'a'.repeat(64), initialize: async () => { calls.push('ready'); await gate } },
    { packageId: 'disabled', artifactDigest: 'b'.repeat(64), initialize: async () => { calls.push('disabled') } },
    { packageId: 'flaky', artifactDigest: 'c'.repeat(64), initialize: async () => {
      calls.push('flaky')
      if (fail) throw Object.assign(new Error('SYNTHETIC_INITIALIZE_FAILED'), { code: 'SYNTHETIC_INITIALIZE_FAILED' })
    } },
  ]
  const initialize = createProductionInitializer(entries), isPackageEnabled = id => id !== 'disabled'
  const first = initialize({ packageIds: ['ready'], isPackageEnabled })
  const concurrent = initialize({ packageIds: ['ready'], isPackageEnabled })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(calls, ['ready'], 'concurrent calls share one in-flight initialization')
  release()
  await Promise.all([first, concurrent])
  await assert.rejects(initialize({ isPackageEnabled }), { code: 'SYNTHETIC_INITIALIZE_FAILED' })
  assert.deepEqual(calls, ['ready', 'flaky'], 'disabled packages are skipped and failures are not cached')
  fail = false
  await initialize({ isPackageEnabled, packageIds: ['flaky'] })
  await initialize({ isPackageEnabled })
  await initialize({ isPackageEnabled, packageIds: ['ready'] })
  assert.deepEqual(calls, ['ready', 'flaky', 'flaky'], 'successful initialization is remembered')

  const stale = []
  const filtered = createProductionInitializer([{ packageId: 'pkg', artifactDigest: 'd'.repeat(64), initialize: async () => { stale.push('pkg') } }])
  const mismatch = await filtered({ packageIds: ['pkg'], artifactDigest: 'e'.repeat(64) })
  assert.deepEqual(mismatch.matchedPackageIds, [], 'a differing digest reports no matching initializer')
  assert.deepEqual(stale, [], 'a differing artifact digest does not initialize the bound host')
  const matched = await filtered({ packageIds: ['pkg'], artifactDigest: 'd'.repeat(64) })
  assert.deepEqual(matched.matchedPackageIds, ['pkg'])
  assert.deepEqual(stale, ['pkg'])
})

test('a package disabled at startup initializes when enabled later in the same process', {
  timeout: 240000,
  skip: !fs.existsSync(artifactLib) && 'local fixture requires the ofm-extensions artifact builder',
}, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-candidate-enable-init-'))
  const syntheticRoot = path.join(root, 'extensions')
  const sourceDirectory = path.join(syntheticRoot, 'packages', 'tools-calc')
  const libraryDirectory = path.join(syntheticRoot, 'scripts', 'artifact-lib')
  fs.mkdirSync(sourceDirectory, { recursive: true })
  fs.mkdirSync(libraryDirectory, { recursive: true })
  fs.writeFileSync(path.join(libraryDirectory, 'index.mjs'), `export { buildPackage, verifyArtifact } from ${JSON.stringify(pathToFileURL(artifactLib).href)}\n`)
  const files = ['main.mjs', 'host.mjs', 'ofm-plugin.json', 'ofm-build.json', 'LICENSE']
  const manifest = {
    schemaVersion: 3, providerApi: 3, id: 'tools-calc', version: '1.0.0',
    name: 'Synthetic enable fixture', description: 'Offline lifecycle fixture.', author: 'OFM', license: 'MIT',
    main: 'main.mjs', files: ['main.mjs', 'host.mjs'],
    permissions: { network: [], secrets: [], storage: false },
    contributes: {
      tools: [{ id: 'state', name: 'State fixture', description: 'Synthetic lifecycle fixture.',
        inputSchema: {}, permissions: [], accountRequired: false, idempotent: true }],
      hooks: [{ id: 'state-hook', event: 'messages', priority: 0, errorPolicy: 'fail-closed', cancellable: false }],
    },
  }
  fs.writeFileSync(path.join(sourceDirectory, 'ofm-plugin.json'), JSON.stringify(manifest))
  fs.writeFileSync(path.join(sourceDirectory, 'ofm-build.json'), JSON.stringify({ schemaVersion: 1, files, licenseFiles: ['LICENSE'], noticeFiles: [] }))
  fs.writeFileSync(path.join(sourceDirectory, 'LICENSE'), 'MIT synthetic fixture only\n')
  fs.writeFileSync(path.join(sourceDirectory, 'main.mjs'), 'export function createPlugin() { return {} }\n')
  fs.writeFileSync(path.join(sourceDirectory, 'host.mjs'), `const probes = globalThis.__ofmEnableInitProbe ??= new Map()
export function createCalcHostServices({ configuration = {}, settings } = {}) {
  return { services: { hooks: { handle: () => ({ payload: { handled: true } }) } }, async initialize() {
    const attempt = (probes.get(configuration.probe) ?? 0) + 1
    probes.set(configuration.probe, attempt)
    const saved = await settings.read()
    probes.set(\`\${configuration.probe}:revision\`, saved.revision)
    await settings.compareAndSwap(saved.revision, { attempts: attempt })
    if ((configuration.failAttempts ?? []).includes(attempt)) throw Object.assign(new Error('SYNTHETIC_INITIALIZE_FAILED'), { code: 'SYNTHETIC_INITIALIZE_FAILED' })
  } }
}
`)
  const probe = path.basename(root)
  const attempts = () => globalThis.__ofmEnableInitProbe?.get(probe) ?? 0
  const settingsRevision = () => globalThis.__ofmEnableInitProbe?.get(`${probe}:revision`) ?? -1
  const { buildPackage } = await import(pathToFileURL(artifactLib).href)
  const artifactsRoot = path.join(root, 'artifacts')
  const built = buildPackage({ sourceDirectory, artifactsRoot })
  const manifestPath = path.join(sourceDirectory, 'ofm-plugin.json')
  fs.writeFileSync(manifestPath, JSON.stringify({ ...manifest, version: '2.0.0' }))
  const upgrade = buildPackage({ sourceDirectory, artifactsRoot })
  fs.writeFileSync(manifestPath, JSON.stringify(manifest))
  const { buildNativeRegistry } = await import(pathToFileURL(path.join(extensionsRoot, 'scripts/artifact-lib/native-registry.mjs')).href)
  const indexFile = path.join(root, 'native-registry.json')
  buildNativeRegistry({ artifactsRoot, outputFile: indexFile })
  const base = pathToFileURL(artifactsRoot + path.sep).href, indexBase = pathToFileURL(root + path.sep).href
  const directory = path.join(root, 'candidate')
  const installation = {
    catalog: {
      sources: [{ id: 'local-artifacts', authority: 'ofm-test', priority: 100, kind: 'local', format: 'native',
        mirrors: [{ id: 'local-mirror', indexUrl: pathToFileURL(indexFile).href, artifactBaseUrl: base, allowedUrls: [base, indexBase] }] }],
      trust: { authorities: [] },
      grants: [{ sourceId: 'local-artifacts', enabled: true, unsignedLocal: true }],
      network: {}, environment: {}, limits: {},
    },
    initialRequests: [{ id: built.id, version: built.version, builtin: true }],
    authorize: () => true,
  }
  let options, candidate, runtime
  const stop = async () => {
    await candidate?.close(); candidate = undefined
    await runtime?.native.shutdown(); runtime = undefined
    await options?.close(); options = undefined
  }
  const start = async failAttempts => {
    options = await createProductionNativeCandidate({ extensionsRoot: syntheticRoot, dataDir: path.join(root, 'native'), packageIds: [built.id],
      configuration: { [built.id]: { probe, failAttempts } }, logger: {} })
    delete options.snapshot
    options.installation = installation
    runtime = createExtensionRuntime({ dataDir: path.join(root, 'host'), hostVersion: '2.9.3', nativeHost: CANDIDATE_CAPABILITIES })
    prepareCandidateDirectory(directory, options)
    candidate = await openCandidateHost({ directory, options, extensions: runtime, ready: runtime.init(), hostVersion: '2.9.3' })
    return (method, params = {}) => candidate.dispatch({ method, params })
  }
  t.after(async () => { await stop(); fs.rmSync(root, { recursive: true, force: true }) })

  let call = await start([])
  assert.equal(attempts(), 1, 'an enabled package initializes during startup')
  assert.equal((await call('packages.status')).packages.find(row => row.id === built.id).enabled, true)
  await call('packages.disable', { id: built.id })
  await stop()

  call = await start([2])
  const hook = () => candidate.applyHooks({ eventId: 'hook-check', sessionId: 'hook-session', occurredAt: Date.now(), type: 'messages', payload: {} })
  assert.deepEqual((await hook()).outcomes, [])
  const booted = await call('packages.status')
  assert.equal(booted.packages.find(row => row.id === built.id).enabled, false)
  assert.equal(booted.recoveryRequired, false)
  assert.equal(attempts(), 1, 'a package disabled at startup is not initialized')
  await assert.rejects(call('packages.enable', { id: built.id }), error => error.code === 'SYNTHETIC_INITIALIZE_FAILED')
  const rolledBack = await call('packages.status')
  assert.equal(rolledBack.packages.find(row => row.id === built.id).enabled, false, 'a failed initialization leaves the package disabled')
  assert.equal(rolledBack.recoveryRequired, false)
  assert.equal(attempts(), 2)
  assert.equal(settingsRevision(), 1, 'initialize runs with its bound settings port')
  const enabled = await call('packages.enable', { id: built.id })
  assert.equal(enabled.packages.find(row => row.id === built.id).enabled, true)
  assert.equal(attempts(), 3)
  assert.equal(settingsRevision(), 2)
  await call('packages.enable', { id: built.id })
  assert.equal(attempts(), 3, 'an already initialized package is not reinitialized')
  await call('packages.disable', { id: built.id })
  await call('packages.enable', { id: built.id })
  assert.equal(attempts(), 3, 'disabling and re-enabling keeps the initialized host')
  assert.deepEqual((await hook()).event.payload, { handled: true })
  await call('packages.install', { request: { id: built.id, version: upgrade.version } })
  assert.deepEqual((await hook()).outcomes, [], 'a replacement cannot inherit hooks from the previous digest')
  await call('packages.uninstall', { id: built.id })
  assert.deepEqual((await hook()).event.payload, { handled: true }, 'restoring the builtin reactivates its binding')
  await call('packages.uninstall', { id: built.id })
  assert.deepEqual((await hook()).outcomes, [], 'removing a package leaves other requests usable')
  await stop()
})

test('a verified production bundle upgrade migrates only its pinned builtin in the same directory', { timeout: 600000 }, async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-builtin-upgrade-')), oldRoot = path.join(root, 'old-bundle'), directory = path.join(root, 'native-product')
  const previousDigest = '52dc82d939b03c26ca1035820ac0b12bcefe7ceffbc56321dd15e2ae812011f4'
  const previousFile = `bundle-${previousDigest}.json.gz`
  const shippedRoot = defaultProductionBundleRoot()
  const previousArchive = JSON.parse(zlib.gunzipSync(fs.readFileSync(path.join(shippedRoot, previousFile)), { maxOutputLength: 64 * 1024 * 1024 }))
  fs.mkdirSync(oldRoot)
  fs.writeFileSync(path.join(oldRoot, 'active.json'), Buffer.from(previousArchive.files.find(file => file.path === 'active.json').base64, 'base64'))
  fs.copyFileSync(path.join(shippedRoot, previousFile), path.join(oldRoot, previousFile))
  const hostVersion = JSON.parse(fs.readFileSync(fileURLToPath(new URL('../../../package.json', import.meta.url)), 'utf8')).version
  const otherPackages = []
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))

  for (const phase of ['previous', 'pinned', 'upgraded', 'restarted']) {
    const options = await createProductionNativeCandidate({ dataDir: directory, bundleRoot: phase === 'previous' ? oldRoot : shippedRoot, logger: {} })
    let candidate
    const extensions = createExtensionRuntime({ dataDir: path.join(root, 'host'), hostVersion, nativeHost: CANDIDATE_CAPABILITIES })
    try {
      if (phase === 'pinned') {
        const modified = structuredClone(options.installation.catalog)
        modified.sources[1].priority--
        assert.throws(() => prepareCandidateDirectory(directory, { ...options, installation: { ...options.installation, catalog: modified } }), { code: 'CANDIDATE_DIRECTORY_BINDING_MISMATCH' })
      }
      prepareCandidateDirectory(directory, options)
      candidate = await openCandidateHost({ directory, options, extensions, ready: extensions.init(), hostVersion })
      const call = (method, params = {}) => candidate.dispatch({ method, params })
      const status = await call('packages.status')
      const trae = status.packages.find(row => row.id === 'trae')
      assert.equal(status.recoveryRequired, false)
      // Only the first phase boots the old 22-package archive; the pinned phase
      // already proves the new 62-package bundle's additions install while the
      // user's pin/uninstall decisions survive.
      const oldBundle = phase === 'previous'
      assert.equal(status.packages.length, oldBundle ? 22 : process.platform === 'linux' ? 61 : 62)
      const channels = (await call('channels.list')).channels.length
      assert.equal(channels, oldBundle ? 25 : process.platform === 'linux' ? 105 : 106)
      assert.equal(options.trustedPackages.find(row => row.packageId === 'trae').artifactDigest, trae.artifactDigest)
      const unchangedIds = new Set(['middleware-aelios', 'middleware-nowledge-mem', 'middleware-respire-memory', 'tools-search1api'])
      assert.deepEqual(status.packages.filter(row => unchangedIds.has(row.id)), otherPackages.length ? otherPackages[0] : status.packages.filter(row => unchangedIds.has(row.id)))
      if (!otherPackages.length) otherPackages.push(status.packages.filter(row => unchangedIds.has(row.id)))

      if (phase === 'previous') {
        assert.equal(trae.version, '0.1.0')
        await call('packages.pin', { id: 'trae', version: '0.1.0' })
        await call('packages.disable', { id: 'trae' })
      } else if (phase === 'pinned') {
        assert.equal(trae.version, '0.1.0')
        assert.equal(trae.enabled, false)
        assert.equal(status.settings.trae.pin, '0.1.0')
        assert.equal(status.packages.find(row => row.id === 'v0').version, '0.1.4')
        assert.equal(status.packages.find(row => row.id === 'zed').version, '0.1.1')
        assert.equal(status.packages.find(row => row.id === 'zen-free').version, '0.1.1')
        await call('packages.pin', { id: 'trae', version: null })
      } else if (phase === 'upgraded') {
        assert.equal(trae.version, '0.1.3')
        assert.equal(trae.enabled, false)
        assert.equal((await call('packages.history', { id: 'trae' }))[0].version, '0.1.0')
        await call('packages.enable', { id: 'trae' })
        assert.ok(candidate.providerScopes().some(scope => scope.providerId === 'trae-cn'))
      } else {
        assert.equal(trae.version, '0.1.3')
        assert.equal(trae.enabled, true)
        assert.equal((await call('packages.history', { id: 'trae' })).length, 1)
      }
    } finally {
      await candidate?.close()
      await extensions.native.shutdown()
      await options.close()
    }
  }
})

test('a candidate declaring both a snapshot and an installation is rejected', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-candidate-both-'))
  t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const options = {
    id: 'ambiguous-candidate', purpose: 'product', environment: {},
    snapshot: { contract: 'ofm-native-mechanism/1', packages: [] },
    installation: { catalog: { sources: [], trust: { authorities: [] }, grants: [], network: {}, environment: {}, limits: {} }, authorize: () => true },
  }
  assert.throws(() => prepareCandidateDirectory(path.join(root, 'candidate'), options), /INVALID_NATIVE_CANDIDATE/)
})

// The bundle is one source among the official ones. If the product catalogue
// carried only the bundled source, the console would show the shipped set and
// nothing else — the published market would be invisible even though the host
// can verify and install it. This pins the composition, not the network.
test('the product catalogue carries the official market sources beside the bundle', async () => {
  const { builtinCatalog } = await import('../builtin-catalog.mjs')
  const { officialSources } = await import('../sources/config.mjs')
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-builtin-catalog-'))
  try {
    // The bundle ships with this repository, not with the extension repository.
    const bundleRoot = fileURLToPath(new URL('../../../vendor/ofm-native/', import.meta.url))
    const built = builtinCatalog({ bundleRoot, directory: path.join(root, 'catalog') })
    const catalog = built.catalog
    const official = officialSources()
    assert.equal(catalog.sources.length, 1 + official.length, 'bundle plus every official source')
    assert.equal(catalog.sources[0].kind, 'local')
    assert.deepEqual(catalog.sources.slice(1).map(row => row.id), official.map(row => row.id))
    // The bundled source is admitted as unsigned local development, and the
    // official sources keep the pinned authority their signatures verify against.
    assert.ok(catalog.grants.some(grant => grant.sourceId === catalog.sources[0].id && grant.unsignedLocal === true))
    for (const source of official) assert.ok(catalog.grants.some(grant => grant.sourceId === source.id && grant.enabled === true))
    assert.ok(catalog.trust.authorities.some(authority => authority.id === official[0].authority), 'the pinned market authority stays trusted')
    // Built-ins name their source: with the market present the same id exists
    // twice, and an unqualified request is SOURCE_AMBIGUOUS by design.
    assert.ok(built.initialRequests.every(row => row.sourceId === catalog.sources[0].id))
  } finally { fs.rmSync(root, { recursive: true, force: true }) }
})
