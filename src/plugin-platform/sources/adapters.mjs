import { normalizeManifestV3, parseLegacyManifest, assessManifestAdmission } from '../../../packages/plugin-sdk/src/index.mjs'
import { exact, HASH, ID, VERSION, need, objectHash, resourcePath, uniquePaths, stableStringify, sha256 } from './security.mjs'
import { authorize } from './transport.mjs'

const sdkRecord = value => {
  exact(value, ['contract', 'artifactDigest', 'lockSha256'], 'INVALID_INDEX_SDK')
  need(value.contract === 'ofm-provider-api/3' && HASH.test(value.artifactDigest) && HASH.test(value.lockSha256), 'INVALID_INDEX_SDK')
}
function stamp(value) { need(typeof value === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) && Number.isFinite(Date.parse(value)), 'INVALID_INDEX_TIMESTAMP') }
function admitted(manifest, policy) {
  const result = assessManifestAdmission(manifest, 'catalog', policy)
  return result.decision === 'ALLOW' ? null : { id: manifest.id, decision: result.decision, excludedIds: result.excluded.map(row => typeof row === 'string' ? row : row.id).filter(Boolean) }
}
function native(document, { limits, policy }) {
  exact(document, ['format', 'generatedAt', 'sdk', 'packages'], 'INVALID_NATIVE_INDEX')
  need(document.format === 'ofm-native-registry/1', 'UNSUPPORTED_INDEX_FORMAT'); sdkRecord(document.sdk); stamp(document.generatedAt)
  need(Array.isArray(document.packages) && document.packages.length > 0 && document.packages.length <= limits.maxPackages, 'INDEX_PACKAGE_LIMIT')
  const rows = [], exclusions = [], ids = new Set()
  for (const pkg of document.packages) {
    exact(pkg, ['id', 'versions'], 'INVALID_NATIVE_PACKAGE'); need(ID.test(pkg.id) && !ids.has(pkg.id), 'DUPLICATE_PACKAGE_ID'); ids.add(pkg.id)
    need(Array.isArray(pkg.versions) && pkg.versions.length > 0 && pkg.versions.length <= limits.maxVersions, 'INDEX_VERSION_LIMIT')
    const versions = new Set()
    for (const version of pkg.versions) {
      exact(version, ['version', 'artifactPath', 'artifactDigest', 'artifactDescriptor', 'runtimeContentSha256', 'manifestSchemaVersion', 'manifest', 'sdk', 'dependencies', 'license', 'licenseFiles', 'noticeFiles', 'files'], 'INVALID_NATIVE_VERSION')
      need(VERSION.test(version.version) && !versions.has(version.version.toLowerCase()), 'DUPLICATE_PACKAGE_VERSION'); versions.add(version.version.toLowerCase())
      const base = `${pkg.id}/${version.version}`
      need(version.artifactPath === base && HASH.test(version.artifactDigest), 'INVALID_ARTIFACT_IDENTITY')
      need([1, 2, 3].includes(version.manifestSchemaVersion) && version.manifest.schemaVersion === version.manifestSchemaVersion, 'MANIFEST_SCHEMA_MISMATCH')
      const manifest = version.manifestSchemaVersion === 3 ? normalizeManifestV3(version.manifest) : parseLegacyManifest(version.manifest, { source: 'package' })
      need(manifest.id === pkg.id && manifest.version === version.version, 'MANIFEST_IDENTITY_MISMATCH')
      sdkRecord(version.sdk); need(stableStringify(version.sdk) === stableStringify(document.sdk), 'INDEX_SDK_MISMATCH')
      need(version.dependencies && typeof version.dependencies === 'object' && Object.hasOwn(version.dependencies, 'lock'), 'INVALID_INDEX_DEPENDENCIES')
      need(typeof version.license === 'string' && version.license.length > 0, 'INDEX_LICENSE_REQUIRED')
      need(Array.isArray(version.files) && version.files.length > 0 && version.files.length <= limits.maxFiles, 'ARTIFACT_FILE_LIMIT')
      const paths = uniquePaths(version.files.map(file => file.path)), byPath = new Map(), files = []
      let total = 0
      for (const file of version.files) {
        exact(file, ['path', 'bytes', 'sha256', 'role', 'artifactPath'], 'INVALID_INDEX_FILE')
        need(file.artifactPath === `${base}/files/${file.path}` && Number.isSafeInteger(file.bytes) && file.bytes >= 0 && file.bytes <= limits.maxFileBytes && HASH.test(file.sha256) && ['license', 'notice', 'metadata', 'resource'].includes(file.role), 'INVALID_INDEX_FILE')
        total += file.bytes; byPath.set(file.path, file)
        files.push({ path: `files/${file.path}`, remotePath: file.artifactPath, bytes: file.bytes, sha256: file.sha256, sizeConvention: 'bytes' })
      }
      need(total <= limits.maxArtifactBytes, 'ARTIFACT_TOTAL_LIMIT')
      need(paths.includes('ofm-plugin.json') && paths.includes('ofm-build.json'), 'ARTIFACT_METADATA_REQUIRED')
      uniquePaths(version.licenseFiles); uniquePaths(version.noticeFiles)
      need(version.licenseFiles.length > 0 && [...version.licenseFiles, ...version.noticeFiles].every(file => paths.includes(file)), 'ARTIFACT_LICENSE_REQUIRED')
      if (version.manifestSchemaVersion === 3) {
        const runtimeFiles = Object.fromEntries(manifest.files.map(file => { need(byPath.has(file), 'RUNTIME_FILE_MISSING'); return [file, byPath.get(file).sha256] }))
        need(HASH.test(version.runtimeContentSha256) && objectHash({ manifest, files: runtimeFiles }) === version.runtimeContentSha256, 'RUNTIME_DIGEST_MISMATCH')
      } else need(version.runtimeContentSha256 === null, 'LEGACY_RUNTIME_DIGEST_FORBIDDEN')
      const { lock, ...dependencies } = version.dependencies
      const core = { format: 'ofm-artifact/1', id: pkg.id, version: version.version,
        manifest: { path: 'ofm-plugin.json', schemaVersion: version.manifestSchemaVersion, sha256: byPath.get('ofm-plugin.json').sha256 },
        sdk: version.sdk, dependencies, runtimeContentSha256: version.runtimeContentSha256,
        license: version.license, licenseFiles: version.licenseFiles, noticeFiles: version.noticeFiles,
        files: version.files.map(({ artifactPath, ...file }) => file) }
      need(objectHash(core) === version.artifactDigest, 'INDEX_ARTIFACT_DIGEST_MISMATCH')
      exact(version.artifactDescriptor, ['path', 'bytes', 'sha256'], 'INVALID_ARTIFACT_DESCRIPTOR')
      need(version.artifactDescriptor.path === `${base}/artifact.json` && Number.isSafeInteger(version.artifactDescriptor.bytes) && version.artifactDescriptor.bytes > 0 && version.artifactDescriptor.bytes <= limits.maxFileBytes && HASH.test(version.artifactDescriptor.sha256), 'INVALID_ARTIFACT_DESCRIPTOR')
      const descriptor = { ...core, digest: version.artifactDigest }
      const descriptorBytes = Buffer.from(stableStringify(descriptor) + '\n')
      // F06 writes canonical descriptor bytes; the signed index must describe them exactly.
      need(descriptorBytes.length === version.artifactDescriptor.bytes && sha256(descriptorBytes) === version.artifactDescriptor.sha256, 'INDEX_DESCRIPTOR_MISMATCH')
      need(total + descriptorBytes.length <= limits.maxArtifactBytes, 'ARTIFACT_TOTAL_LIMIT')
      const exclusion = admitted(version.manifest, policy)
      if (exclusion) { exclusions.push({ ...exclusion, version: version.version }); continue }
      rows.push({ id: pkg.id, version: version.version, format: 'native', nativeSupported: version.manifestSchemaVersion === 3, compatibility: version.manifestSchemaVersion === 3 ? 'NATIVE_ARTIFACT_REQUIRES_F06_VERIFICATION' : 'UNSUPPORTED_NATIVE_LEGACY_ARTIFACT', manifest,
        artifactDigest: version.artifactDigest, runtimeContentSha256: version.runtimeContentSha256, descriptor,
        files: [{ path: 'artifact.json', remotePath: version.artifactDescriptor.path, bytes: version.artifactDescriptor.bytes, sha256: version.artifactDescriptor.sha256, sizeConvention: 'bytes' }, ...files], totalBytes: total + version.artifactDescriptor.bytes })
    }
  }
  return { rows, exclusions, generatedAt: document.generatedAt }
}
function legacy(document, { limits, policy, source, mirror }) {
  need(document && [1, 2].includes(document.schemaVersion ?? 1) && !document.format && Array.isArray(document.plugins) && document.plugins.length <= limits.maxPackages, 'INVALID_LEGACY_INDEX')
  stamp(document.generatedAt)
  const rows = [], exclusions = [], ids = new Set()
  for (const raw of document.plugins) {
    need((raw.schemaVersion ?? 1) <= 2, 'UNSUPPORTED_LEGACY_SCHEMA')
    const manifest = parseLegacyManifest(raw)
    need(!ids.has(manifest.id), 'DUPLICATE_PACKAGE_ID'); ids.add(manifest.id)
    const exclusion = admitted(raw, policy)
    if (exclusion) { exclusions.push({ ...exclusion, version: manifest.version }); continue }
    const files = []
    if (manifest.main) {
      const mainDescriptor = typeof raw.main === 'object' && raw.main !== null && !Array.isArray(raw.main) ? raw.main : {}
      files.push({ ...mainDescriptor, path: manifest.main })
    }
    need(raw.ui?.files === undefined || Array.isArray(raw.ui.files), 'INVALID_LEGACY_FILES')
    files.push(...(raw.ui?.files ?? []))
    need(files.length > 0 && files.length <= limits.maxFiles, 'ARTIFACT_FILE_LIMIT'); uniquePaths(files.map(file => file.path))
    for (const file of files) {
      resourcePath(file.path); authorize(file.url, mirror, source)
      need(Number.isSafeInteger(file.size) && file.size > 0 && file.size <= limits.maxFileBytes && HASH.test(file.sha256), 'INVALID_LEGACY_FILE')
    }
    if (manifest.files.length) need(manifest.files.every(file => files.some(row => row.path === file)) && files.every(file => manifest.files.includes(file.path)), 'LEGACY_FILE_SET_MISMATCH')
    need(manifest.pages.every(page => files.some(file => file.path === page.entry)), 'LEGACY_PAGE_MISSING')
    const total = files.reduce((sum, file) => sum + file.size * 4, 0); need(total <= limits.maxArtifactBytes, 'ARTIFACT_TOTAL_LIMIT')
    rows.push({ id: manifest.id, version: manifest.version, format: 'legacy', nativeSupported: false, compatibility: 'UNSUPPORTED_NATIVE_LEGACY_ADAPTER_REQUIRED', manifest,
      artifactDigest: null, legacyDigest: objectHash(raw), runtimeContentSha256: null,
      files: files.map(file => ({ path: file.path, url: file.url, bytes: file.size, sha256: file.sha256, sizeConvention: 'legacy-code-units-or-bytes' })), totalBytes: total })
  }
  return { rows, exclusions, generatedAt: document.generatedAt }
}
export function readIndex(document, options) {
  return options.source.format === 'native' ? native(document, options) : legacy(document, options)
}
