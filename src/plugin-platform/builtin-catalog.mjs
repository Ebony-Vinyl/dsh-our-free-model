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
import { createHash } from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { verifyArtifact } from './artifacts/index.mjs'
import { readProductionBundle } from './production-bundle.mjs'
import { officialSources, officialTrust } from './sources/config.mjs'

export const BUILTIN_SOURCE_ID = 'builtin-bundle'
export const BUILTIN_AUTHORITY = 'ofm-bundled'
const METADATA_DIRECTORIES = new Set(['_staging', '_journals', '_locks'])
const cmp = (a, b) => (a < b ? -1 : a > b ? 1 : 0)
const sha256 = bytes => createHash('sha256').update(bytes).digest('hex')
const documentBytes = document => Buffer.from(`${JSON.stringify(document, null, 2)}\n`)

/**
 * Project verified artifacts into the `ofm-native-registry/1` shape the source
 * catalog reads. Mirrors `buildNativeRegistry` in the extensions repository, but
 * takes descriptors from `verifyArtifact` instead of re-deriving them.
 */
function project(artifactsRoot, sdk) {
  const packages = []
  for (const name of fs.readdirSync(artifactsRoot).sort(cmp)) {
    if (METADATA_DIRECTORIES.has(name)) continue
    const directory = path.join(artifactsRoot, name)
    const stat = fs.lstatSync(directory)
    if (!stat.isDirectory() || stat.isSymbolicLink()) throw code('NATIVE_BUILTIN_PACKAGE_DIRECTORY_INVALID')
    const versions = []
    for (const version of fs.readdirSync(directory).sort(cmp)) {
      const relative = `${name}/${version}`, target = path.join(directory, version)
      const versionStat = fs.lstatSync(target)
      if (!versionStat.isDirectory() || versionStat.isSymbolicLink()) throw code('NATIVE_BUILTIN_VERSION_DIRECTORY_INVALID')
      // verifyArtifact re-checks every file digest, the SDK lock and the runtime
      // digest against the shipped descriptor. A bundle failing here must not
      // become an install source at all.
      const declared = JSON.parse(fs.readFileSync(path.join(target, 'artifact.json'), 'utf8'))
      const checked = verifyArtifact(target, { expectedDigest: declared.digest })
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
  return { format: 'ofm-native-registry/1', generatedAt: new Date().toISOString(), sdk, packages }
}

function code(name) {
  return Object.assign(new Error(name), { code: name })
}

/**
 * Copy the expanded bundle into a digest-addressed directory that survives
 * reboots. `readProductionBundle` expands the shipped archive into a fresh
 * temporary directory every process, and the candidate binding digest covers the
 * catalog's absolute URLs — so pointing the source at the temp tree would make
 * every restart look like a different candidate.
 */
function stage(directory, bundle) {
  const root = path.join(directory, 'artifacts', bundle.digest)
  const marker = path.join(root, 'packages')
  if (fs.existsSync(marker)) return marker
  const source = path.join(bundle.directory, 'packages')
  if (!fs.existsSync(source)) throw code('NATIVE_BUILTIN_ARTIFACTS_MISSING')
  const staging = `${root}.${process.pid}.tmp`
  fs.rmSync(staging, { recursive: true, force: true })
  fs.mkdirSync(staging, { recursive: true, mode: 0o700 })
  try {
    fs.cpSync(source, path.join(staging, 'packages'), { recursive: true, dereference: false, errorOnExist: true })
    fs.renameSync(staging, root)
  } finally { fs.rmSync(staging, { recursive: true, force: true }) }
  return marker
}

/**
 * Build the local catalog configuration for a product candidate.
 *
 * `directory` must be a stable host-owned path (the candidate's data dir), not a
 * temporary one: the catalog URLs it produces feed the candidate binding digest.
 */
export function builtinCatalog({ bundleRoot, directory }) {
  const bundle = readProductionBundle(bundleRoot)
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const artifactsRoot = stage(directory, bundle)
  const indexFile = path.join(directory, `builtin-registry-${bundle.digest}.json`)
  const sdk = bundle.packages[0].checked.descriptor.sdk
  fs.writeFileSync(indexFile, documentBytes(project(artifactsRoot, sdk)))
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
    catalog: {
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
    },
    // Built-ins name their source explicitly. Once the official sources are
    // present the same package id exists twice (bundled bytes and the published
    // index), and an unqualified request would be SOURCE_AMBIGUOUS by design —
    // the resolver refuses to guess which authority owns an install.
    initialRequests: bundle.packages.map(row => ({ id: row.id, version: row.checked.descriptor.version, sourceId: BUILTIN_SOURCE_ID, builtin: true })),
    packages: bundle.packages,
  }
}
