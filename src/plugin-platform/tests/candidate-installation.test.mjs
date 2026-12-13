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
import { createExtensionRuntime } from '../../extensions.js'
import { CANDIDATE_CAPABILITIES, prepareCandidateDirectory, openCandidateHost } from '../candidate.mjs'
import { prepareBuiltinCatalog } from '../builtin-catalog-async.mjs'
import { verifyPrivatePaths } from '../auth/security.mjs'
/* The artifact builders live in the sibling ofm-extensions checkout. A main-only
   clone (CI) does not have it, so the suite skips with the reason instead of
   failing to resolve an import. */
const extensionsRoot = process.env.OFM_EXTENSIONS_ROOT
  ? path.resolve(process.env.OFM_EXTENSIONS_ROOT)
  : fileURLToPath(new URL('../../../../ofm-extensions/', import.meta.url))
const artifactLib = path.join(extensionsRoot, 'scripts/artifact-lib/index.mjs')
if (!fs.existsSync(artifactLib)) {
  console.log('skip native-candidate-installation: ofm-extensions is not checked out beside this repository')
  process.exit(0)
}
const { buildPackage } = await import(pathToFileURL(artifactLib).href)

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
    await assert.rejects(prepareBuiltinCatalog({ bundleRoot, directory }), { code: 'NATIVE_BUNDLE_ACTIVE_INVALID' })
  } finally {
    clearInterval(ticker)
    await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 40 })
  }
})

test('an installation-backed candidate exposes packages.* and mounts its initial requests', { timeout: 240000 }, async t => {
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
