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

export const BUILTIN_SOURCE_ID = 'builtin-bundle'
export const BUILTIN_AUTHORITY = 'ofm-bundled'
// The previous production release used a digest-addressed local source in its
// directory marker. Only these reviewed bytes can supply a pinned old adapter.
const PREVIOUS_BUNDLE = '52dc82d939b03c26ca1035820ac0b12bcefe7ceffbc56321dd15e2ae812011f4'
export const PREVIOUS_TRAE = 'e5627ad150e0bb00e42c69420978893fa7f2fb8eaec883a6b7ef88ec6c9adaf4'
const UPDATED_BUNDLE = '76a8daa29084f7138c08a489445d015559ff48677982754b2023daf08742b27a'
const UPDATED_TRAE = '09512bd993d05d0853c013a52d3856af0f662740da7d5f43da0ab174371d29ef'

// Only the host that verified the complete replacement archive can mint this
// transition. Never derive either identity from the writable installation store.
const upgrades = new WeakMap()
export const builtinUpgrade = installation => upgrades.get(installation)
export function registerBuiltinUpgrade(installation, bundle, directory) {
  if (bundle.digest !== UPDATED_BUNDLE) return installation
  const current = bundle.initialRequests
  const previous = current.map(item => item.id === 'trae' ? { ...item, version: '0.1.0' } : item)
  upgrades.set(installation, {
    directory,
    previous: { catalog: builtinSources(`${directory}-artifacts-builtin`, PREVIOUS_BUNDLE), initialRequests: previous },
    current: { catalog: structuredClone(bundle.catalog), initialRequests: structuredClone(current) },
    request: { ...current.find(item => item.id === 'trae'), artifactDigest: UPDATED_TRAE },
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
function project(artifactsRoot, bundle, checkCancelled) {
  const sdk = bundle.packages[0].checked.descriptor.sdk
  const expected = new Map(bundle.packages.map(({ id, checked }) => [`${id}/${checked.descriptor.version}`, checked.descriptor.digest]))
  const packages = []
  for (const name of fs.readdirSync(artifactsRoot).sort(cmp)) {
    if (METADATA_DIRECTORIES.has(name)) continue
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
function copyPackages(source, target) {
  if (!fs.lstatSync(source).isDirectory()) throw code('NATIVE_BUILTIN_PACKAGE_DIRECTORY_INVALID')
  fs.mkdirSync(target, { mode: 0o700 })
  for (const entry of fs.readdirSync(source, { withFileTypes: true })) {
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
function stage(directory, bundle, checkCancelled) {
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
      try { return { artifactsRoot: marker, index: project(marker, bundle, checkCancelled) } }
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
    copyPackages(source, packages)
    const index = project(packages, bundle, checkCancelled)
    // Only replace the derived cache after the entire replacement verifies.
    // Preserve the damaged tree beside it, including any unexpected files.
    const previous = `${staging}.previous`
    if (cached) fs.renameSync(root, previous)
    try { fs.renameSync(staging, root) }
    catch (error) {
      if (cached) fs.renameSync(previous, root)
      throw error
    }
    return { artifactsRoot: marker, index }
  } finally { fs.rmSync(staging, { recursive: true, force: true }) }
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
  const { artifactsRoot, index } = stage(directory, bundle, checkCancelled)
  const indexFile = path.join(directory, `builtin-registry-${bundle.digest}.json`)
  const temporary = `${indexFile}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporary, documentBytes(index), { flag: 'wx', mode: 0o600 })
    fs.renameSync(temporary, indexFile)
  } finally { fs.rmSync(temporary, { force: true }) }
  return {
    catalog: builtinSources(directory, bundle.digest, artifactsRoot),
    initialRequests: bundle.packages.map(row => ({ id: row.id, version: row.checked.descriptor.version, sourceId: BUILTIN_SOURCE_ID, builtin: true })),
    packages: bundle.packages,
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
