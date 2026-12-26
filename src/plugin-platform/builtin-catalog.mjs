// The built-in bundle as an install source.
//
// A product host used to boot by restoring a snapshot straight into the runtime,
// which meant the signed installation store was never opened and `packages.*`
// stayed at CANDIDATE_INSTALL_NOT_READY for the life of the process. The store is
// what owns install/update/rollback/uninstall, so the built-ins go through it
// too: the shipped bundle becomes a local development source and the built-in set
// is simply the store's `initialRequests`.
//
// Nothing here re-signs or re-trusts anything. The index is rebuilt from each
// artifact's own `artifact.json` after `verifyArtifact` has re-checked every file
// digest and the SDK lock, so the source is admitted as
// UNSIGNED_LOCAL_DEVELOPMENT and its bytes are still verified file by file.
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { verifyArtifact } from './artifacts/index.mjs'
import { readProductionBundle } from './production-bundle.mjs'
import { officialSources, officialTrust } from './sources/config.mjs'
import { removeSync } from '../safe-remove.mjs'

export const BUILTIN_SOURCE_ID = 'builtin-bundle'
export const BUILTIN_AUTHORITY = 'ofm-bundled'
const LEGACY_22_PACKAGES = Object.freeze([
  'agnes', 'agy-cli', 'atomcode', 'autoclaw', 'copilot', 'gemini-web', 'grok', 'gumloop',
  'joycode', 'kimi-work', 'kiro', 'middleware-aelios', 'middleware-nowledge-mem',
  'middleware-respire-memory', 'qoder', 'raccoon', 'tools-search1api', 'trae', 'v0', 'zcode',
  'zed', 'zen-free',
])
const LEGACY_22_VERSIONS = Object.freeze({
  agnes: '0.1.0', 'agy-cli': '0.1.0', atomcode: '0.1.0', autoclaw: '1.0.0', copilot: '0.1.0',
  'gemini-web': '1.1.0', grok: '0.1.0', gumloop: '0.1.0', joycode: '0.1.0', 'kimi-work': '0.1.0',
  kiro: '0.1.0', 'middleware-aelios': '0.1.0', 'middleware-nowledge-mem': '0.1.0',
  'middleware-respire-memory': '0.1.0', qoder: '0.1.0', raccoon: '0.1.0', 'tools-search1api': '0.1.0',
  trae: '0.1.0', v0: '0.1.0', zcode: '0.1.0', zed: '0.1.0', 'zen-free': '0.1.0',
})
// Reviewed predecessor bundles whose installed TRAE artifact is eligible for
// the automatic builtin transition. The set spans the release line so a user
// who skipped one or more intermediate versions still advances on the next boot.
const PREVIOUS_BUNDLES = Object.freeze([
  {
    bundle: '52dc82d939b03c26ca1035820ac0b12bcefe7ceffbc56321dd15e2ae812011f4',
    trae: 'e5627ad150e0bb00e42c69420978893fa7f2fb8eaec883a6b7ef88ec6c9adaf4',
    version: '0.1.0',
    packages: LEGACY_22_PACKAGES,
    versions: LEGACY_22_VERSIONS,
  },
  {
    bundle: '76a8daa29084f7138c08a489445d015559ff48677982754b2023daf08742b27a',
    trae: '09512bd993d05d0853c013a52d3856af0f662740da7d5f43da0ab174371d29ef',
    version: '0.1.1',
  },
  {
    bundle: 'b3b26ecd81d82b81173de2dfe0c421c96d265a4340e0681132f3c27a022f63c2',
    trae: '5f9b8e2649b2b5215bb627553b02e0613e99d55000ccdc84216baa4d77f9100b',
    version: '0.1.1',
  },
  {
    bundle: '512c5e8cca623da084cff939505b26e5b1b480b9049e06452445aba806420432',
    trae: '2b4868b74a94eaae9e39176de347e67c730e9177059bb4f95ea03a33857b8258',
    version: '0.1.2',
    packages: LEGACY_22_PACKAGES,
    versions: { ...LEGACY_22_VERSIONS, trae: '0.1.2' },
  },
  {
    bundle: '30904fed58b646334b90fd411686b8a93556615ce2deca7b6afcc7e3f7e57c34',
    trae: '8f7b3ee9644168aaa77a8ff17dded785299cc39a264a266fb9bcc628fadc5143',
    version: '0.1.2',
    packages: LEGACY_22_PACKAGES,
    versions: { ...LEGACY_22_VERSIONS, trae: '0.1.2' },
  },
  {
    bundle: 'd7225cb12364a0695aa8f09bb558cc1fb8604d985576c8f1a4f136f3634f42be',
    trae: 'c41e30aa70c33a22edb01ffd90620ca8182b1496d26af603edc0941ff12c757e',
    version: '0.1.3',
    packages: [
      'agnes', 'agy-cli', 'atomcode', 'autoclaw', 'copilot', 'gemini-web', 'grok', 'gumloop',
      'joycode', 'kimi-work', 'kiro', 'middleware-aelios', 'middleware-nowledge-mem',
      'middleware-respire-memory', 'qoder', 'raccoon', 'tools-search1api', 'trae', 'v0', 'zcode',
      'zed', 'zen-free',
    ],
    versions: {
      agnes: '0.1.1', 'agy-cli': '0.1.2', atomcode: '0.1.1', autoclaw: '1.0.1', copilot: '0.1.1',
      'gemini-web': '1.1.1', grok: '0.1.1', gumloop: '0.1.4', joycode: '0.2.15',
      'kimi-work': '0.1.22', kiro: '0.1.1', qoder: '0.1.1', raccoon: '0.1.1', trae: '0.1.3',
      v0: '0.1.4', zcode: '0.1.1', zed: '0.1.1', 'zen-free': '0.1.1',
    },
  },
])
const UPDATED_BUNDLE = 'd99793f7dffd8cba865bd5abd0f82117cc5c295bc628fa783c86912ba06ae841'
const UPDATED_TRAE = 'c41e30aa70c33a22edb01ffd90620ca8182b1496d26af603edc0941ff12c757e'
const PREVIOUS_PACKAGE_DIGESTS = Object.freeze({
  trae: [...PREVIOUS_BUNDLES.map(row => row.trae), 'c41e30aa70c33a22edb01ffd90620ca8182b1496d26af603edc0941ff12c757e'],
  agnes: ['cb8c4dcf5d2b469f3b2e7918ee5d47a1aad9031ae855c416d4db366701b4b2f5', '82a04aab5657b4fd0df45723242e260e9839ac09cfea51b3586005a8068a1830'],
  'agy-cli': ['6314cf0a279327ec9a11e29d4072643e28930394cce7a49c4b9f7f59f9ad5da3', '18ba7cda19d27b1fa5e3ffa1f4208bec1db614749fc81969a5b0cd49f68fb287'],
  atomcode: ['fc8a9fa48b7c2011efd1c7efca5e8713e6c7a486a1730e7817ea710259d7a4e8', 'c9cbe419a25467f8a090365674f82dda4f1457f84b3f7b8f903bf7f6f526e1d8'],
  autoclaw: ['a51cb6948c8336612f0a637c47ab833d1472e4d2e2a374c95beba58a979001ac', '7d47294befce088b73efb36bcfd26241aaef779a4c17f85853e033d0e7aea5e1'],
  copilot: ['db4f4e79ea01b079de47a415056be89c6ecb1b0169f6f9bbc90b5142f685663d', '22816894bb83b46ef84c0b3b09739b7d0110cf6ff56753e73a1aadf48c005b17'],
  'gemini-web': ['9087e3d2e23769222b3e61fe94b9d796c2d4a78804ca8e50b0e7f07c8344597b', '52faa0379287b8f781c65277dffd95b72d80148c5bc6420266f90f17937d5b83'],
  grok: ['4268b644d802f8d0fa3c87e3cf55fe6a9ac411be40846f87d91e201112138095', 'dbb8d84e2c96bb7cbd9fcf298111e593d87548288de4024517e500262c0eb274'],
  gumloop: ['664850c607acc86827831996e86f864787a50d17ce19dc573a0cd97d8a27f38b', '2dbedd12a9ba1f974b78615a35be0e80b42e4ce81607aade009575361bdb0a2c'],
  joycode: ['60f9bf541c5981c6fa65f024151679a61024b72978c560d92018b008de615e28', '22b0c2ea289c9d32e47cf7c74ca9231332120634748849a7004c6a48ac16ddb3'],
  'kimi-work': ['1344a9c0b0ec5cc3d87903479dcaa2d18fff59b468bdd44d28fc13d5868228f4', 'a09e40785274807bfaced16ea8abea6a095e1dc1576246b1db2320195090f076'],
  kiro: ['cc6c04e6792af93a979850243c202f0a6d2bef44725760c5130d33d509c9de3a', '54139bded6fd9fbfee578aa0431cda284919a05fe234b01a4683059cbb9270d3'],
  qoder: ['fdeefc92566aacf01fcbd9e43e811f3e2b2b51f1acdbf2558c41f057c7f629da', '551661bfcdf6111bbdb4277c9891301dab17558933c32aa31d3145d4b9c4cabb'],
  raccoon: ['067fe8803613869140d863681d9c0ec7bc40bf71558a588fe97cef625f02ee37', '176d3c88a983355971d74c6e8cf030af4a5e47a57789e815c994e4fb011b8dae'],
  v0: ['88b829d93c0b9197e900d75413ab4eedd703c0677cda6aab175f54c50ca6ee59', 'eadf47ef8490d5f75f9a7d43c9c8ccaa1d89276d41f233a39acc944bfb6fa580'],
  zcode: ['ffb2b7c6a3a29e81830fbc1548896ef3ab7594af60af06c216dce2ab03484648', '03bc67b786f192b6726324e27c472a99c6900ff37ebb3fccb25d6c099b78aeb3'],
  zed: ['a02693faef42fd3862c75afc6dec5a686b57fc7b88f22d2d4bc5002763ad9b2c', 'b05302538290c2b178175b52c546b2c09e89f3d0631e4de77fb0ddf6e046faec'],
  'zen-free': ['710fa9e3912d55f680acb5457b42586ff056bfbc4f3a434f783a98f05f0d80b2', '93297af0ec5e50502d10fd4e9fbe18d2ff7cf3f5cba875f4785a916c9d9b441b'],
})
export const PREVIOUS_TRAE = PREVIOUS_BUNDLES[0].trae

const PREDECESSOR_VERSIONS = Object.freeze({
  agnes: '0.1.0',
  'agy-cli': '0.1.0',
  atomcode: '0.1.0',
  autoclaw: '1.0.0',
  copilot: '0.1.0',
  'gemini-web': '1.1.0',
  grok: '0.1.0',
  gumloop: '0.1.0',
  joycode: '0.1.0',
  'kimi-work': '0.1.0',
  kiro: '0.1.0',
  'middleware-aelios': '0.1.0',
  'middleware-nowledge-mem': '0.1.0',
  'middleware-respire-memory': '0.1.0',
  qoder: '0.1.0',
  raccoon: '0.1.0',
  'tools-search1api': '0.1.0',
  v0: '0.1.0',
  zcode: '0.1.0',
  zed: '0.1.0',
  'zen-free': '0.1.0',
})

// Only the host that verified the complete replacement archive can mint this
// transition. Never derive either identity from the writable installation store.
const upgrades = new WeakMap()
export const builtinUpgrade = installation => upgrades.get(installation)
export const builtinUpgradeCandidates = upgrade => upgrade?.candidates ?? []
export const builtinUpgradeRequests = upgrade => upgrade?.requests ?? (upgrade?.request ? [upgrade.request] : [])
export const builtinUpgradeAdditions = upgrade => upgrade?.additions ?? []
export const builtinUpgradeDigests = upgrade => upgrade?.previousDigests
export function registerBuiltinUpgrade(installation, bundle, directory) {
  if (bundle.digest !== UPDATED_BUNDLE) return installation
  const current = bundle.initialRequests
  const candidates = PREVIOUS_BUNDLES.map(previous => {
    // Rebuild the predecessor's request set exactly: the candidate directory
    // marker was derived from that set, and a current-set substitution would
    // never match an installation created by the older bundle.
    const previousCurrent = previous.packages
      ? current.filter(item => previous.packages.includes(item.id))
      : current
    const previousRequests = previousCurrent.map(item => ({ ...item,
      version: previous.versions?.[item.id] ?? (item.id === 'trae' ? previous.version : PREDECESSOR_VERSIONS[item.id] ?? item.version) }))
    return {
      artifactDigest: previous.trae,
      previous: {
        catalog: builtinSources(`${directory}-artifacts-builtin`, previous.bundle),
        initialRequests: previousRequests,
      },
    }
  })
  const byId = new Map(bundle.packages.map(pkg => [pkg.id, pkg]))
  const requests = Object.keys(PREVIOUS_PACKAGE_DIGESTS)
    .map(id => {
      const req = current.find(item => item.id === id)
      const pkg = byId.get(id)
      return req && pkg ? { ...req, artifactDigest: pkg.checked.descriptor.digest } : null
    })
    .filter(Boolean)
  const previousDigests = new Map(Object.entries(PREVIOUS_PACKAGE_DIGESTS).map(([id, digests]) => [id, new Set(digests)]))
  upgrades.set(installation, {
    directory,
    candidates,
    current: { catalog: structuredClone(bundle.catalog), initialRequests: structuredClone(current) },
    // A new default bundle can introduce packages that did not exist when the
    // user first installed the app. Those have no old digest to recognise, so
    // they are tracked separately from the in-place upgrade set. The install
    // store still decides whether a package was uninstalled by the user.
    additions: structuredClone(current),
    request: { ...current.find(item => item.id === 'trae'), artifactDigest: UPDATED_TRAE },
    requests,
    previousDigests,
  })
  return installation
}
const METADATA_DIRECTORIES = new Set(['_staging', '_journals', '_locks'])
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const documentBytes = document => Buffer.from(`${JSON.stringify(document, null, 2)}\n`)

/**
 * Project verified artifacts into the `ofm-native-registry/1` shape the source
 * catalog reads. Mirrors `buildNativeRegistry` in the extensions repository, but
 * takes descriptors from `verifyArtifact` instead of re-deriving them.
 */
function project(artifactsRoot, bundle, checkCancelled, ignored = new Set()) {
  const sdk = bundle.packages[0].checked.descriptor.sdk
  const expected = new Map(bundle.packages.map(({ id, checked }) => [`${id}/${checked.descriptor.version}`, checked.descriptor.digest]))
  const packages = []
  for (const name of fs.readdirSync(artifactsRoot).sort(cmp)) {
    // A cache created before the platform filter can still contain packages
    // that this host cannot run. They are not part of the projected index, but
    // their presence is not a corrupt cache.
    if (METADATA_DIRECTORIES.has(name) || ignored.has(name)) continue
    const directory = path.join(artifactsRoot, name)
    const stat = fs.lstatSync(directory)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw code('NATIVE_BUILTIN_PACKAGE_DIRECTORY_INVALID')
    const versions = []
    for (const version of fs.readdirSync(directory).sort(cmp)) {
      checkCancelled?.()
      const relative = `${name}/${version}`, target = path.join(directory, version)
      const versionStat = fs.lstatSync(target)
      if (!versionStat.isDirectory() || versionStat.isSymbolicLink()) throw code('NATIVE_BUILTIN_VERSION_DIRECTORY_INVALID')
      // verifyArtifact re-checks every file digest, the SDK lock and the runtime
      // digest against the shipped descriptor. A bundle failing here must not
      // become an install source at all.
      if (!expected.has(relative)) throw code('NATIVE_BUILTIN_IDENTITY_MISMATCH')
      const checked = verifyArtifact(target, { expectedDigest: expected.get(relative) })
      expected.delete(relative)
      const descriptor = checked.descriptor
      if (descriptor.id !== name || descriptor.version !== version) throw code('NATIVE_BUILTIN_IDENTITY_MISMATCH')
      versions.push({
        version: descriptor.version,
        artifactPath: relative,
        artifactDigest: descriptor.digest,
        artifactDescriptor: { path: `${relative}/artifact.json`, bytes: checked.descriptorBytes.length, sha256: sha256(checked.descriptorBytes) },
        runtimeContentSha256: descriptor.runtimeContentSha256,
        manifestSchemaVersion: descriptor.manifest.schemaVersion,
        manifest: checked.runtime.manifest,
        sdk: descriptor.sdk,
        dependencies: { ...descriptor.dependencies, lock: descriptor.dependencies.lockPath ? JSON.parse(checked.resources.get(descriptor.dependencies.lockPath)) : null },
        license: descriptor.license,
        licenseFiles: descriptor.licenseFiles,
        noticeFiles: descriptor.noticeFiles,
        files: descriptor.files.map(row => ({ ...row, artifactPath: `${relative}/files/${row.path}` })),
      })
    }
    if (!versions.length) throw code('NATIVE_BUILTIN_PACKAGE_EMPTY')
    packages.push({ id: name, versions })
  }
  if (!packages.length) throw code('NATIVE_BUILTIN_INDEX_EMPTY')
  if (expected.size) throw code('NATIVE_BUILTIN_ARTIFACTS_MISSING')
  return { format: 'ofm-native-registry/1', generatedAt: new Date().toISOString(), sdk, packages }
}

function code(name) {
  return Object.assign(new Error(name), { code: name })
}

// On Windows the recursive cpSync in the bundled Node 22.23.5 can abort
// the process when the extraction path contains non-ASCII characters.
// Keep the copy inside the existing staging transaction and refuse links.
function copyPackages(source, target, allowed) {
  if (!fs.lstatSync(source).isDirectory()) throw code('NATIVE_BUILTIN_PACKAGE_DIRECTORY_INVALID')
  fs.mkdirSync(target, { mode: 0o700 })
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
    if (allowed && !allowed.has(entry.name)) continue
    const from = path.join(source, entry.name), to = path.join(target, entry.name)
    if (entry.isDirectory()) copyPackages(from, to)
    else if (entry.isFile()) fs.copyFileSync(from, to, fs.constants.COPYFILE_EXCL)
    else throw code('NATIVE_BUNDLE_PATH_UNSAFE')
  }
}

/**
 * Copy the expanded bundle into a digest-addressed directory that survives
 * reboots. The candidate binding digest covers the catalog's absolute URLs,
 * including paths created by earlier releases.
 */
function stage(directory, bundle, checkCancelled, ignored = new Set()) {
  const parent = path.join(directory, 'artifacts')
  fs.mkdirSync(parent, { recursive: true, mode: 0o700 })
  if (!fs.lstatSync(parent).isDirectory()) throw code('NATIVE_BUNDLE_PATH_UNSAFE')
  const root = path.join(parent, bundle.digest)
  const marker = path.join(root, 'packages')
  const cached = fs.lstatSync(root, { throwIfNoEntry: false })
  if (cached) {
    if (!cached.isDirectory()) throw code('NATIVE_BUNDLE_PATH_UNSAFE')
    const stat = fs.lstatSync(marker, { throwIfNoEntry: false })
    if (stat && !stat.isDirectory()) throw code('NATIVE_BUNDLE_PATH_UNSAFE')
    if (stat) {
      try { return { artifactsRoot: marker, index: project(marker, bundle, checkCancelled, ignored) } }
      catch (error) {
        // A transient I/O error is not evidence that the cache is corrupt.
        if (error.syscall && error.code !== 'ENOENT') throw error
      }
    }
  }
  const source = path.join(bundle.directory, 'packages')
  if (!fs.existsSync(source)) throw code('NATIVE_BUILTIN_ARTIFACTS_MISSING')
  const staging = fs.mkdtempSync(`${root}.tmp-`)
  try {
    const packages = path.join(staging, 'packages')
    copyPackages(source, packages, new Set(bundle.packages.map(({ id }) => id)))
    const index = project(packages, bundle, checkCancelled, ignored)
    // Only replace the derived cache after the entire replacement verifies.
    // Preserve the damaged tree beside it, including any unexpected files.
    const previous = `${staging}.previous`
    if (cached) fs.renameSync(root, previous)
    try { fs.renameSync(staging, root) }
    catch (error) {
      if (cached) fs.renameSync(previous, root)
      throw error
    }
    if (cached) {
      try { removeSync(previous, { recursive: true, force: true }) } catch { /* The verified replacement is already live. */ }
    }
    return { artifactsRoot: marker, index }
  } finally { removeSync(staging, { recursive: true, force: true }) }
}

/**
 * Build the local catalog configuration for a product candidate.
 *
 * `directory` must be a stable host-owned path (the candidate's data dir), not a
 * temporary one: the catalog URLs it produces feed the candidate binding digest.
 */
export function builtinCatalog({ bundleRoot, directory, checkCancelled }) {
  const bundle = readProductionBundle(bundleRoot, { cacheDirectory: path.join(directory, 'bundle-cache'), checkCancelled })
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  if (!fs.lstatSync(directory).isDirectory()) throw code('NATIVE_BUNDLE_PATH_UNSAFE')
  // The default bundle is shared by every platform, but a package may declare
  // that it only runs on some of them (doubao-work is Windows/macOS only). A
  // platform-restricted package must not become a mandatory first-run install
  // request on a host it cannot run on: the install planner would reject the
  // whole request set with INSTALL_DEPENDENCY_CONFLICT and the product would
  // boot without native channels.
  const hostPlatform = `${process.platform}-${process.arch}`
  const packages = bundle.packages.filter(row => {
    const platforms = row.checked?.runtime?.manifest?.platforms ?? []
    return !platforms.length || platforms.some(value => value === hostPlatform || value === process.platform)
  })
  const ignored = new Set(bundle.packages.filter(row => !packages.includes(row)).map(row => row.id))
  const compatible = packages.length === bundle.packages.length ? bundle : { ...bundle, packages }
  const { artifactsRoot, index } = stage(directory, compatible, checkCancelled, ignored)
  const indexFile = path.join(directory, `builtin-registry-${bundle.digest}.json`)
  const temporary = `${indexFile}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporary, documentBytes(index), { flag: 'wx', mode: 0o600 })
    fs.renameSync(temporary, indexFile)
  } finally { removeSync(temporary, { force: true }) }
  return {
    catalog: builtinSources(directory, bundle.digest, artifactsRoot),
    initialRequests: packages.map(row => ({ id: row.id, version: row.checked.descriptor.version, sourceId: BUILTIN_SOURCE_ID, builtin: true })),
    packages,
    digest: bundle.digest,
  }
}

function builtinSources(directory, digest, artifactsRoot = path.join(directory, 'artifacts', digest, 'packages')) {
  const indexFile = path.join(directory, `builtin-registry-${digest}.json`)
  const artifactBase = pathToFileURL(artifactsRoot + path.sep).href
  const indexBase = pathToFileURL(directory + path.sep).href
  // The built-in bundle is one source among the official ones, not the whole
  // catalogue. The product has to resolve market packages too, so the official
  // sources are appended after it: the bundle wins for a package it ships (it is
  // verified local bytes) and the published index supplies everything else.
  // Trust covers both authorities — the bundled source is admitted as unsigned
  // local development through `grants` below, and `officialTrust()` carries the
  // pinned key the published index is verified against.
  const official = officialSources(), officialKeys = officialTrust()
  return {
    sources: [{
      id: BUILTIN_SOURCE_ID, authority: BUILTIN_AUTHORITY, priority: 100, kind: 'local', format: 'native',
      mirrors: [{ id: 'bundle-mirror', indexUrl: pathToFileURL(indexFile).href, artifactBaseUrl: artifactBase, allowedUrls: [artifactBase, indexBase] }],
    }, ...official],
    trust: { authorities: [...officialKeys.authorities] },
    grants: [
      // No authority key for the bundle: it is admitted as unsigned local
      // development only, and this grant is the matching explicit opt-in.
      { sourceId: BUILTIN_SOURCE_ID, enabled: true, unsignedLocal: true },
      ...official.map(source => ({ sourceId: source.id, enabled: true })),
    ],
    network: {}, environment: {}, limits: {},
  }
}
