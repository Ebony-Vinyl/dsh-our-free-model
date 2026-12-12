// F06 immutable artifact mechanism. Reads package code as bytes; never imports it.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { parseLegacyManifest, normalizeManifestV3, SDK_CONTRACT, verifySdkLock, satisfiesProviderApiRange, assessManifestAdmission } from '../../sdk/index.mjs'
import { verifyDependencyArchive } from './dependency-archive.mjs'

export const ARTIFACT_FORMAT = 'ofm-artifact/1'
export const MAX_FILES = 128
export const MAX_FILE_BYTES = 4 * 1024 * 1024
export const MAX_TOTAL_BYTES = 64 * 1024 * 1024
const ID = /^[a-z][a-z0-9-]{1,47}$/
const VERSION = /^\d+\.\d+\.\d+(?:-[\w.]+)?$/
const HASH = /^[a-f0-9]{64}$/
const cmp = (a, b) => a < b ? -1 : a > b ? 1 : 0
export const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]`
  : value && typeof value === 'object' ? `{${Object.keys(value).filter(key => value[key] !== undefined).sort(cmp).map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value)
export const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
export const jsonBytes = value => Buffer.from(`${canonical(value)}\n`)
export const objectDigest = value => sha256(canonical(value))
export function need(condition, message) { if (!condition) throw new Error(message) }

export function resourcePath(value) {
  need(typeof value === 'string' && value.length > 0 && value.length <= 200 && !value.includes('\\'), 'UNSAFE_RESOURCE_PATH')
  need(/^[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*(?:\/[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*)*$/.test(value), `UNSAFE_RESOURCE_PATH:${value}`)
  for (const part of value.split('/')) need(!part.endsWith('.') && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(part), `UNSAFE_WINDOWS_RESOURCE_PATH:${value}`)
  return value
}

// Check every existing ancestor as well as members. A symlink root is refused.
export function safeAbsolute(value) {
  const target = path.resolve(value), anchor = path.parse(target).root
  let cursor = anchor
  for (const part of path.relative(anchor, target).split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, part)
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false })
    if (stat) need(!stat.isSymbolicLink(), `SYMLINK_REFUSED:${cursor}`)
  }
  return target
}
// Only readers which perform their own full ancestor check may use this helper.
// Public containment and every write path still validate the filesystem.
function lexicalContained(root, relative) {
  resourcePath(relative)
  const base = path.resolve(root), target = path.resolve(base, ...relative.split('/'))
  const rel = path.relative(base, target)
  need(rel && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel), 'PATH_ESCAPES_ROOT')
  return target
}
export function contained(root, relative) { return safeAbsolute(lexicalContained(root, relative)) }
export function readRegular(file, maxBytes = MAX_FILE_BYTES) {
  safeAbsolute(file)
  const stat = fs.lstatSync(file)
  need(stat.isFile() && !stat.isSymbolicLink() && stat.size <= maxBytes, `NOT_REGULAR_OR_FILE_TOO_LARGE:${file}`)
  const bytes = fs.readFileSync(file)
  need(bytes.length === stat.size && bytes.length <= maxBytes, `FILE_CHANGED_DURING_READ:${file}`)
  return bytes
}
export function readJson(file) { return JSON.parse(readRegular(file).toString('utf8').replace(/^\uFEFF/, '')) }
export function walkFiles(root) {
  safeAbsolute(root); need(fs.lstatSync(root).isDirectory(), `SOURCE_DIRECTORY_MISSING:${root}`)
  const files = []
  function walk(directory, prefix) {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true }).sort((a, b) => cmp(a.name, b.name))) {
      const relative = prefix ? `${prefix}/${entry.name}` : entry.name
      resourcePath(relative)
      const target = contained(root, relative), stat = fs.lstatSync(target)
      need(!stat.isSymbolicLink(), `SYMLINK_REFUSED:${relative}`)
      if (stat.isDirectory()) walk(target, relative)
      else { need(stat.isFile(), `NON_REGULAR_RESOURCE:${relative}`); files.push(relative) }
    }
  }
  walk(root, '')
  return files.sort(cmp)
}
function uniquePaths(values, label) {
  need(Array.isArray(values), `MISSING_${label}`)
  const seen = new Set()
  for (const value of values) { resourcePath(value); const folded = value.toLowerCase(); need(!seen.has(folded), `DUPLICATE_OR_CASE_COLLISION:${label}:${value}`); seen.add(folded) }
  return [...values].sort(cmp)
}
function equalList(left, right) { return canonical(left) === canonical(right) }
function normalizeManifest(raw) {
  return raw.schemaVersion === 3 ? normalizeManifestV3(raw) : parseLegacyManifest(raw, { source: 'package' })
}

// Admission is a view over identities, never a rewrite of signed source bytes.
// The shared SDK is the only authority for excluded aliases and decisions.
export function assertPackageAdmission(raw, manifest = normalizeManifest(raw)) {
  const assessment = assessManifestAdmission(raw, 'package')
  if (assessment.decision !== 'ALLOW') {
    const error = new Error(assessment.decision === 'FILTER_REQUIRED'
      ? 'PACKAGE_ADMISSION_FILTER_REQUIRED: independently filter source contributions and their resources before packaging; preserve allowed implementation work'
      : `PACKAGE_ADMISSION_${assessment.decision}: package identity/contribution review required before packaging`)
    error.assessment = assessment
    throw error
  }
  return assessment
}

export function sdkBinding() {
  const lock = verifySdkLock()
  const sdkRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../sdk')
  const bytes = readRegular(path.join(sdkRoot, 'sdk.lock.json'))
  return { contract: SDK_CONTRACT, artifactDigest: lock.artifactDigest, lockSha256: sha256(bytes) }
}

export function runtimeBinding(rawManifest, resources) {
  if (rawManifest.schemaVersion !== 3) return { manifest: null, files: null, runtimeContentSha256: null }
  const manifest = normalizeManifestV3(rawManifest), files = {}
  for (const file of [...(manifest.files ?? [])].sort(cmp)) {
    need(resources.has(file), `RUNTIME_RESOURCE_MISSING:${file}`)
    files[file] = sha256(resources.get(file))
  }
  return { manifest, files, runtimeContentSha256: objectDigest({ manifest, files }) }
}

function dependencyRequirements(raw, packageJson) {
  const result = new Map()
  // A source package with development or optional dependencies is still not a
  // dependency-free input. The mechanism never silently drops such a graph.
  for (const kind of ['dependencies', 'optionalDependencies', 'peerDependencies', 'devDependencies']) {
    const rows = packageJson?.[kind] ?? {}
    need(rows && typeof rows === 'object' && !Array.isArray(rows), `INVALID_${kind}`)
    for (const [name, requested] of Object.entries(rows)) {
      need(typeof requested === 'string' && requested, 'INVALID_DEPENDENCY_REQUEST')
      const id = `npm:${name}`, prior = result.get(id)
      need(!prior || prior.requested === requested, `DEPENDENCY_REQUEST_CONFLICT:${name}`)
      result.set(id, { kind: 'npm', name, requested })
    }
  }
  for (const row of raw.runtimeDependencies ?? []) {
    need(row && typeof row.id === 'string' && typeof row.version === 'string', 'INVALID_RUNTIME_DEPENDENCY')
    const id = `runtime:${row.id}`
    need(!result.has(id), 'DUPLICATE_RUNTIME_DEPENDENCY')
    result.set(id, { kind: 'runtime', name: row.id, requested: row.version, sha256: row.sha256 })
  }
  // Unknown legacy dependency fields are never silently discarded by SDK normalization.
  if (raw.dependencies !== undefined) {
    need(raw.dependencies && typeof raw.dependencies === 'object' && !Array.isArray(raw.dependencies), 'INVALID_MANIFEST_DEPENDENCIES')
    for (const [name, requested] of Object.entries(raw.dependencies)) {
      const prior = result.get(`npm:${name}`)
      need(typeof requested === 'string' && (!prior || prior.requested === requested), 'DEPENDENCY_REQUEST_CONFLICT')
      result.set(`npm:${name}`, { kind: 'npm', name, requested })
    }
  }
  return [...result.values()].sort((a, b) => cmp(`${a.kind}:${a.name}`, `${b.kind}:${b.name}`))
}

function verifyDependencies(raw, packageJson, spec, resources) {
  const requirements = dependencyRequirements(raw, packageJson)
  if (!spec.dependencyLock) { need(requirements.length === 0, 'DEPENDENCIES_NOT_LOCKED'); return { requirements, lockPath: null, lockSha256: null, nodes: [] } }
  const lockPath = resourcePath(spec.dependencyLock), lockBytes = resources.get(lockPath)
  need(lockBytes, 'DEPENDENCY_LOCK_NOT_DECLARED')
  const lock = JSON.parse(lockBytes)
  need(lock.schemaVersion === 1 && Array.isArray(lock.roots) && Array.isArray(lock.nodes), 'INVALID_DEPENDENCY_LOCK')
  need(lock.roots.length === requirements.length, 'DEPENDENCY_ROOT_CLOSURE_MISMATCH')
  const nodes = new Map(), roots = new Set(), archiveVerifications = new Map()
  for (const node of lock.nodes) {
    need(node && typeof node.id === 'string' && node.id && !nodes.has(node.id) && typeof node.name === 'string' && VERSION.test(node.version ?? ''), 'DEPENDENCY_NODE_NOT_EXACT_OR_DUPLICATE')
    need(node.source && typeof node.source.url === 'string', 'DEPENDENCY_SOURCE_NOT_LOCKED')
    const url = new URL(node.source.url)
    need(url.protocol === 'https:' && !url.username && !url.password, 'UNSAFE_DEPENDENCY_SOURCE')
    need(HASH.test(node.source.sha256 ?? '') || /^sha(?:256|384|512)-[A-Za-z0-9+/=]+$/.test(node.source.integrity ?? '') || /^[a-f0-9]{40}$/.test(node.source.commit ?? ''), 'DEPENDENCY_INTEGRITY_NOT_LOCKED')
    const files = uniquePaths(node.files, 'DEPENDENCY_FILES')
    need(files.length > 0 && Array.isArray(node.inventory) && node.inventory.length === files.length, 'DEPENDENCY_BYTES_NOT_VENDORED')
    for (const file of files) {
      const bytes = resources.get(file), entry = node.inventory.find(item => item.path === file)
      need(bytes && entry?.sha256 === sha256(bytes) && entry.bytes === bytes.length, `DEPENDENCY_RESOURCE_NOT_LOCKED:${file}`)
    }
    const licenses = uniquePaths(node.licenseFiles, 'DEPENDENCY_LICENSE_FILES')
    need(licenses.length > 0 && licenses.every(file => files.includes(file) && resources.get(file)?.length), 'DEPENDENCY_LICENSE_MISSING')
    need(Array.isArray(node.dependencies) && new Set(node.dependencies).size === node.dependencies.length, 'INVALID_TRANSITIVE_DEPENDENCY_LIST')
    archiveVerifications.set(node.id, verifyDependencyArchive(node, resources))
    nodes.set(node.id, node)
  }
  for (const root of lock.roots) {
    const key = `${root.kind}:${root.name}`, required = requirements.find(item => `${item.kind}:${item.name}` === key)
    need(required && !roots.has(key) && root.requested === required.requested, 'DEPENDENCY_ROOT_CORRESPONDENCE_MISMATCH')
    const node = nodes.get(root.node)
    need(node && node.name === required.name && satisfiesProviderApiRange(required.requested, node.version), 'DEPENDENCY_LOCK_VERSION_MISMATCH')
    if (required.sha256) need(node.source.sha256 === required.sha256, 'RUNTIME_DEPENDENCY_DIGEST_MISMATCH')
    roots.add(key)
  }
  const reached = new Set()
  function visit(id) { if (reached.has(id)) return; const node = nodes.get(id); need(node, `TRANSITIVE_DEPENDENCY_MISSING:${id}`); reached.add(id); for (const child of node.dependencies) visit(child) }
  for (const root of lock.roots) visit(root.node)
  need(reached.size === nodes.size, 'UNREACHABLE_DEPENDENCY_LOCK_NODE')
  return { requirements, lockPath, lockSha256: sha256(lockBytes), nodes: lock.nodes.map(node => ({ id: node.id, name: node.name, version: node.version, source: node.source, dependencies: node.dependencies, verification: archiveVerifications.get(node.id) })).sort((a, b) => cmp(a.id, b.id)) }
}

export function preparePackage(sourceDirectory) {
  const root = safeAbsolute(sourceDirectory)
  need(fs.existsSync(root), `PACKAGE_SOURCE_MISSING:${root}`)
  const spec = readJson(lexicalContained(root, 'ofm-build.json')), raw = readJson(lexicalContained(root, 'ofm-plugin.json'))
  need(spec.schemaVersion === 1, 'UNSUPPORTED_BUILD_SPEC')
  const manifest = normalizeManifest(raw)
  assertPackageAdmission(raw, manifest)
  need(ID.test(manifest.id) && VERSION.test(manifest.version), 'INVALID_PACKAGE_IDENTITY')
  need(path.basename(root) === manifest.id, 'PACKAGE_DIRECTORY_ID_MISMATCH')
  const files = uniquePaths(spec.files, 'BUILD_FILES')
  need(files.includes('ofm-plugin.json') && files.includes('ofm-build.json') && files.length <= MAX_FILES, 'INCOMPLETE_OR_TOO_MANY_BUILD_FILES')
  need(equalList(files, walkFiles(root)), 'UNDECLARED_OR_MISSING_SOURCE_RESOURCE')
  // Legacy normalization truncates invalid lists for compatibility; building
  // rejects those inputs rather than silently omitting their resource intent.
  if (raw.files !== undefined) {
    uniquePaths(raw.files, 'MANIFEST_FILES')
    need(raw.files.every(file => files.includes(file)) && (raw.schemaVersion === 3 || equalList([...raw.files].sort(cmp), [...manifest.files].sort(cmp))), 'MANIFEST_RESOURCE_NORMALIZATION_LOSS')
  }
  for (const file of [manifest.main, manifest.cover, ...(manifest.files ?? []), ...(manifest.pages ?? []).map(page => page.entry), ...Object.values(raw.contributes ?? {}).flatMap(entries => Array.isArray(entries) ? entries.map(row => row.entry).filter(Boolean) : [])].filter(Boolean)) need(files.includes(resourcePath(file)), `ENTRY_RESOURCE_UNDECLARED:${file}`)
  const licenseFiles = uniquePaths(spec.licenseFiles, 'LICENSE_FILES'), noticeFiles = uniquePaths(spec.noticeFiles, 'NOTICE_FILES')
  need(typeof raw.license === 'string' && raw.license.trim() && licenseFiles.length > 0 && licenseFiles.every(file => files.includes(file)), 'LICENSE_REQUIRED')
  need(noticeFiles.every(file => files.includes(file)), 'NOTICE_RESOURCE_UNDECLARED')
  for (const file of files) {
    const name = path.posix.basename(file)
    if (/^(?:licen[cs]e|copying)(?:[.-]|$)/i.test(name)) need(licenseFiles.includes(file), `UNLISTED_LICENSE:${file}`)
    if (/^(?:notice|third-party-notices?)(?:[.-]|$)/i.test(name)) need(noticeFiles.includes(file), `UNLISTED_NOTICE:${file}`)
  }
  const resources = new Map(files.map(file => [file, readRegular(lexicalContained(root, file))]))
  need([...resources.values()].reduce((sum, bytes) => sum + bytes.length, 0) <= MAX_TOTAL_BYTES, 'ARTIFACT_TOTAL_BYTES_EXCEEDED')
  for (const file of [...licenseFiles, ...noticeFiles]) need(resources.get(file).length > 0, 'EMPTY_LICENSE_OR_NOTICE')
  const packageJson = resources.has('package.json') ? JSON.parse(resources.get('package.json')) : null
  const dependencies = verifyDependencies(raw, packageJson, spec, resources), sdk = sdkBinding()
  const core = { format: ARTIFACT_FORMAT, id: manifest.id, version: manifest.version, manifest: { path: 'ofm-plugin.json', schemaVersion: raw.schemaVersion ?? 1, sha256: sha256(resources.get('ofm-plugin.json')) }, sdk, dependencies,
    runtimeContentSha256: runtimeBinding(raw, resources).runtimeContentSha256,
    license: raw.license, licenseFiles, noticeFiles,
    files: files.map(file => ({ path: file, bytes: resources.get(file).length, sha256: sha256(resources.get(file)), role: licenseFiles.includes(file) ? 'license' : noticeFiles.includes(file) ? 'notice' : ['ofm-build.json', 'ofm-plugin.json', spec.dependencyLock, 'package.json'].includes(file) ? 'metadata' : 'resource' })),
  }
  return { descriptor: { ...core, digest: objectDigest(core) }, resources }
}

export function artifactRelative(id, version) { need(ID.test(id) && VERSION.test(version), 'INVALID_ARTIFACT_IDENTITY'); return `${id}/${version}` }

export function verifyArtifact(directory, { expectedDigest, expectedSdk = sdkBinding() } = {}) {
  const root = safeAbsolute(directory), descriptorBytes = readRegular(lexicalContained(root, 'artifact.json')), descriptor = JSON.parse(descriptorBytes)
  const { digest, ...core } = descriptor
  need(descriptor.format === ARTIFACT_FORMAT && ID.test(descriptor.id) && VERSION.test(descriptor.version), 'INVALID_ARTIFACT_FORMAT')
  need(HASH.test(digest ?? '') && objectDigest(core) === digest && (!expectedDigest || expectedDigest === digest), 'ARTIFACT_DIGEST_MISMATCH')
  need(equalList(descriptor.sdk, expectedSdk), 'ARTIFACT_SDK_LOCK_MISMATCH')
  need(descriptorBytes.equals(jsonBytes(descriptor)), 'NON_CANONICAL_ARTIFACT_DESCRIPTOR')
  need(Array.isArray(descriptor.files) && descriptor.files.length > 0 && descriptor.files.length <= MAX_FILES, 'ARTIFACT_FILE_LIMIT')
  const paths = uniquePaths(descriptor.files.map(row => row.path), 'ARTIFACT_FILES')
  need(equalList(paths, descriptor.files.map(row => row.path)), 'ARTIFACT_FILES_NOT_SORTED')
  need(equalList(walkFiles(root), ['artifact.json', ...paths.map(file => `files/${file}`)].sort(cmp)), 'UNDECLARED_OR_MISSING_ARTIFACT_RESOURCE')
  const resources = new Map()
  let totalBytes = 0
  for (const row of descriptor.files) {
    need(Number.isSafeInteger(row.bytes) && row.bytes >= 0 && row.bytes <= MAX_FILE_BYTES && HASH.test(row.sha256 ?? ''), 'INVALID_ARTIFACT_FILE_RECORD')
    const bytes = readRegular(lexicalContained(root, `files/${row.path}`))
    need(bytes.length === row.bytes && sha256(bytes) === row.sha256, `ARTIFACT_RESOURCE_DIGEST_MISMATCH:${row.path}`)
    totalBytes += bytes.length
    need(totalBytes <= MAX_TOTAL_BYTES, 'ARTIFACT_TOTAL_BYTES_EXCEEDED')
    resources.set(row.path, bytes)
  }
  need(resources.has('ofm-plugin.json') && resources.has('ofm-build.json'), 'ARTIFACT_SOURCE_METADATA_MISSING')
  const raw = JSON.parse(resources.get('ofm-plugin.json')), manifest = normalizeManifest(raw), spec = JSON.parse(resources.get('ofm-build.json'))
  assertPackageAdmission(raw, manifest)
  need(spec.schemaVersion === 1, 'UNSUPPORTED_BUILD_SPEC')
  need(descriptor.manifest.path === 'ofm-plugin.json' && descriptor.manifest.schemaVersion === (raw.schemaVersion ?? 1) && manifest.id === descriptor.id && manifest.version === descriptor.version && descriptor.manifest.sha256 === sha256(resources.get('ofm-plugin.json')), 'ARTIFACT_MANIFEST_IDENTITY_MISMATCH')
  need(equalList(uniquePaths(spec.files, 'BUILD_FILES'), paths), 'ARTIFACT_BUILD_SPEC_MISMATCH')
  if (raw.files !== undefined) {
    uniquePaths(raw.files, 'MANIFEST_FILES')
    need(raw.files.every(file => paths.includes(file)) && (raw.schemaVersion === 3 || equalList([...raw.files].sort(cmp), [...manifest.files].sort(cmp))), 'MANIFEST_RESOURCE_NORMALIZATION_LOSS')
  }
  need(descriptor.license === raw.license && typeof raw.license === 'string' && raw.license.trim(), 'ARTIFACT_LICENSE_IDENTITY_MISMATCH')
  for (const file of [manifest.main, manifest.cover, ...(manifest.files ?? []), ...(manifest.pages ?? []).map(page => page.entry), ...Object.values(raw.contributes ?? {}).flatMap(entries => Array.isArray(entries) ? entries.map(row => row.entry).filter(Boolean) : [])].filter(Boolean)) need(resources.has(resourcePath(file)), `ARTIFACT_ENTRY_RESOURCE_MISSING:${file}`)
  need(equalList(uniquePaths(spec.licenseFiles, 'LICENSE_FILES'), descriptor.licenseFiles) && descriptor.licenseFiles.length > 0 && descriptor.licenseFiles.every(file => resources.get(file)?.length), 'ARTIFACT_LICENSE_MISSING')
  need(equalList(uniquePaths(spec.noticeFiles, 'NOTICE_FILES'), descriptor.noticeFiles) && descriptor.noticeFiles.every(file => resources.get(file)?.length), 'ARTIFACT_NOTICE_MISSING')
  for (const row of descriptor.files) need(row.role === (descriptor.licenseFiles.includes(row.path) ? 'license' : descriptor.noticeFiles.includes(row.path) ? 'notice' : ['ofm-build.json', 'ofm-plugin.json', spec.dependencyLock, 'package.json'].includes(row.path) ? 'metadata' : 'resource'), 'ARTIFACT_RESOURCE_ROLE_MISMATCH')
  for (const file of paths) {
    const name = path.posix.basename(file)
    if (/^(?:licen[cs]e|copying)(?:[.-]|$)/i.test(name)) need(descriptor.licenseFiles.includes(file), `ARTIFACT_UNLISTED_LICENSE:${file}`)
    if (/^(?:notice|third-party-notices?)(?:[.-]|$)/i.test(name)) need(descriptor.noticeFiles.includes(file), `ARTIFACT_UNLISTED_NOTICE:${file}`)
  }
  need(equalList(verifyDependencies(raw, resources.has('package.json') ? JSON.parse(resources.get('package.json')) : null, spec, resources), descriptor.dependencies), 'ARTIFACT_DEPENDENCY_LOCK_MISMATCH')
  const runtime = runtimeBinding(raw, resources)
  need(descriptor.runtimeContentSha256 === runtime.runtimeContentSha256, 'ARTIFACT_RUNTIME_CONTENT_DIGEST_MISMATCH')
  return { descriptor, resources, descriptorBytes, runtime }
}

function atomicJson(file, value) {
  const target = safeAbsolute(file), temporary = `${target}.${crypto.randomUUID()}.tmp`
  fs.writeFileSync(temporary, jsonBytes(value), { flag: 'wx' })
  try { fs.renameSync(temporary, target) } finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) }
}
function acquireLock(root, key) {
  const directory = contained(root, '_locks'); fs.mkdirSync(directory, { recursive: true })
  const file = contained(directory, `${key}.json`)
  for (let attempt = 0; attempt < 2; attempt++) {
    try { fs.writeFileSync(file, jsonBytes({ pid: process.pid, key }), { flag: 'wx' }); return () => fs.unlinkSync(file) }
    catch (error) {
      if (error.code !== 'EEXIST') throw error
      const prior = readJson(file)
      need(prior.key === key && Number.isInteger(prior.pid) && prior.pid > 0, 'INVALID_ARTIFACT_PROCESS_LOCK')
      let live = true
      try { process.kill(prior.pid, 0) } catch (failure) { if (failure.code === 'ESRCH') live = false }
      need(!live, 'ARTIFACT_BUILD_ALREADY_RUNNING')
      fs.unlinkSync(file)
    }
  }
  throw new Error('ARTIFACT_LOCK_UNAVAILABLE')
}

// The only activation is an atomic directory rename. A partial stage never
// becomes an installable artifact. No existing final directory is overwritten.
// Interrupted stages remain for an exact replay; mismatched bytes are refused.
export function publishDirectory({ storeRoot, relative, digest, resources, verify, check = false, signal, onProgress }) {
  const root = safeAbsolute(storeRoot), final = contained(root, relative)
  if (check) { need(fs.existsSync(final), 'ARTIFACT_NOT_BUILT'); verify(final); return { path: final, digest, status: 'CHECKED', readOnly: true } }
  if (fs.existsSync(final)) { verify(final); return { path: final, digest, status: 'UNCHANGED' } }
  fs.mkdirSync(root, { recursive: true })
  const key = sha256(relative).slice(0, 32), release = acquireLock(root, key)
  try {
    if (fs.existsSync(final)) { verify(final); return { path: final, digest, status: 'UNCHANGED' } }
    const stage = contained(root, `_staging/${key}-${digest}`), journalFile = contained(root, `_journals/${key}.json`)
    fs.mkdirSync(path.dirname(journalFile), { recursive: true })
    if (fs.existsSync(journalFile)) {
      const previous = readJson(journalFile)
      need(previous.relative === relative && previous.digest === digest, 'INTERRUPTED_ARTIFACT_IDENTITY_CONFLICT')
    }
    fs.mkdirSync(stage, { recursive: true })
    const allowed = [...resources.keys()].sort(cmp)
    need(walkFiles(stage).every(file => allowed.includes(file)), 'STAGING_UNDECLARED_RESOURCE')
    atomicJson(journalFile, { format: 'ofm-artifact-journal/1', relative, digest, phase: 'COPYING' })
    let written = 0
    for (const [file, bytes] of [...resources].sort(([a], [b]) => cmp(a, b))) {
      signal?.throwIfAborted()
      const target = contained(stage, file)
      if (fs.existsSync(target)) need(readRegular(target).equals(bytes), `STAGING_RESOURCE_CONFLICT:${file}`)
      else { fs.mkdirSync(path.dirname(target), { recursive: true }); fs.writeFileSync(target, bytes, { flag: 'wx' }) }
      written++; onProgress?.({ file, written, total: resources.size, stage })
    }
    verify(stage); signal?.throwIfAborted()
    atomicJson(journalFile, { format: 'ofm-artifact-journal/1', relative, digest, phase: 'VERIFIED' })
    fs.mkdirSync(path.dirname(final), { recursive: true })
    fs.renameSync(stage, final)
    atomicJson(journalFile, { format: 'ofm-artifact-journal/1', relative, digest, phase: 'COMMITTED' })
    return { path: final, digest, status: 'BUILT' }
  } finally { release() }
}

export function buildPackage({ sourceDirectory, artifactsRoot, check = false, signal, onProgress }) {
  const prepared = preparePackage(sourceDirectory), descriptor = prepared.descriptor
  const resources = new Map([...prepared.resources].map(([file, bytes]) => [`files/${file}`, bytes]))
  resources.set('artifact.json', jsonBytes(descriptor))
  const expectedSdk = descriptor.sdk
  return { id: descriptor.id, version: descriptor.version, runtimeContentSha256: descriptor.runtimeContentSha256, ...publishDirectory({ storeRoot: artifactsRoot, relative: artifactRelative(descriptor.id, descriptor.version), digest: descriptor.digest, resources, check, signal, onProgress,
    verify: directory => {
      const actual = verifyArtifact(directory, { expectedDigest: descriptor.digest, expectedSdk })
      need(actual.descriptorBytes.equals(jsonBytes(descriptor)), 'IMMUTABLE_VERSION_CONFLICT')
    },
  }) }
}

export function buildPackages({ packagesRoot, artifactsRoot, packageIds, ...options }) {
  const root = safeAbsolute(packagesRoot)
  const ids = packageIds ?? fs.readdirSync(root, { withFileTypes: true }).map(entry => { need(entry.isDirectory() && !entry.isSymbolicLink(), 'INVALID_PACKAGE_DIRECTORY'); return entry.name }).sort(cmp)
  need(Array.isArray(ids) && ids.length > 0 && new Set(ids).size === ids.length && ids.every(id => ID.test(id)), 'EMPTY_OR_INVALID_PACKAGE_SELECTION')
  // Preflight the full selection before creating any artifact.
  for (const id of ids) preparePackage(contained(root, id))
  return ids.map(id => buildPackage({ sourceDirectory: contained(root, id), artifactsRoot, ...options }))
}
