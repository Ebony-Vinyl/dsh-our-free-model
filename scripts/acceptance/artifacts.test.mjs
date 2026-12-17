// Explicit contract fixtures for F06. These are not provider implementations.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { spawnSync } from 'node:child_process'
import { gzipSync } from 'node:zlib'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { syncBuiltins } from '../sync-ofm-native.mjs'
import { runtimeContentHash } from '../../src/plugin-platform/loader.mjs'
import { createExtensionRuntime } from '../../src/extensions.js'
import './artifact-consumer.test.mjs'
import './artifact-paths.test.mjs'

const HOST = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..')
const EXT = path.resolve(HOST, '../ofm-extensions')
const api = await import(pathToFileURL(path.join(EXT, 'scripts/artifact-lib/index.mjs')).href)
const { verifyDependencyArchive } = await import(pathToFileURL(path.join(EXT, 'scripts/artifact-lib/dependency-archive.mjs')).href)
const { buildNativeRegistry, runNativeRegistryCLI, nativeRegistrySigningBytes } = await import(pathToFileURL(path.join(EXT, 'scripts/artifact-lib/native-registry.mjs')).href)
const { buildPackage, buildPackages, preparePackage, verifyArtifact, sdkBinding, sha256, canonical, MAX_FILE_BYTES, MAX_TOTAL_BYTES, resourcePath } = api
function workspace(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-artifact-fixture-'))
  t.after(() => {
    const real = fs.realpathSync(root), temp = fs.realpathSync(os.tmpdir()), relative = path.relative(temp, real)
    assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative) && path.basename(real).startsWith('ofm-artifact-fixture-'))
    fs.rmSync(real, { recursive: true, force: true })
  })
  return { root, packagesRoot: path.join(root, 'packages'), artifactsRoot: path.join(root, 'artifacts') }
}
function write(file, bytes) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes) }
function json(file, value) { write(file, JSON.stringify(value, null, 2) + '\n') }
function fixture(space, id = 'fixture-one', { legacy = false } = {}) {
  const sourceDirectory = path.join(space.packagesRoot, id)
  const resources = {
    'main.mjs': 'throw new Error("Fixture package code must never execute during build");\n',
    'page/index.html': '<!doctype html><link rel="stylesheet" href="./style.css"><p>Contract fixture</p>\n',
    'page/style.css': 'body { color: #123456; }\n',
    'assets/icon.svg': '<svg xmlns="http://www.w3.org/2000/svg"/>\n',
    'data/catalog.json': '{"fixture":true}\n',
    LICENSE: 'MIT License\nF06 contract fixture only.\n',
    NOTICE: 'OFM F06 test fixture. No upstream provider code.\n',
  }
  for (const [file, bytes] of Object.entries(resources)) write(path.join(sourceDirectory, file), bytes)
  const manifest = legacy
    ? { schemaVersion: 1, id, version: '1.0.0', type: 'channel', name: 'Contract fixture', license: 'MIT', main: 'main.mjs', files: Object.keys(resources).filter(file => file.includes('.')), description: 'F06 fixture' }
    : { schemaVersion: 3, providerApi: 3, id, version: '1.0.0', kind: 'page', name: 'Contract fixture', description: 'F06 contract fixture only', author: 'Fixture author', license: 'MIT', main: 'main.mjs', files: Object.keys(resources).filter(file => file.includes('.')), permissions: { network: [], secrets: [], storage: false }, contributes: { pages: [{ id: 'fixture-page', title: 'Fixture page', entry: 'page/index.html', rpcMethods: [] }] } }
  json(path.join(sourceDirectory, 'ofm-plugin.json'), manifest)
  const spec = { schemaVersion: 1, files: ['ofm-plugin.json', 'ofm-build.json', ...Object.keys(resources)], licenseFiles: ['LICENSE'], noticeFiles: ['NOTICE'] }
  json(path.join(sourceDirectory, 'ofm-build.json'), spec)
  return { sourceDirectory, artifactsRoot: space.artifactsRoot }
}
function editSpec(source, edit) { const file = path.join(source, 'ofm-build.json'), spec = JSON.parse(fs.readFileSync(file)); edit(spec); json(file, spec) }
function editManifest(source, edit) { const file = path.join(source, 'ofm-plugin.json'), raw = JSON.parse(fs.readFileSync(file)); edit(raw); json(file, raw) }
function snapshot(root) {
  if (!fs.existsSync(root)) return null
  return fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name)).flatMap(entry => {
    const file = path.join(root, entry.name), stat = fs.lstatSync(file)
    return entry.isDirectory() ? [[entry.name, stat.mtimeMs], ...snapshot(file).map(row => [`${entry.name}/${row[0]}`, ...row.slice(1)])] : [[entry.name, stat.mtimeMs, sha256(fs.readFileSync(file))]]
  })
}
function addDependency(source) {
  const content = { 'vendor/dep/main.mjs': 'throw new Error("vendored fixture must never execute");\n', 'vendor/dep/LICENSE': 'MIT dependency fixture\n' }
  for (const [file, bytes] of Object.entries(content)) write(path.join(source, file), bytes)
  json(path.join(source, 'package.json'), { private: true, dependencies: { '@fixture/dependency': '^1.0.0' } })
  const lock = { schemaVersion: 1, roots: [{ kind: 'npm', name: '@fixture/dependency', requested: '^1.0.0', node: 'dep@1.2.0' }], nodes: [{ id: 'dep@1.2.0', name: '@fixture/dependency', version: '1.2.0', source: { url: 'https://fixture.invalid/dependency.tgz', sha256: 'a'.repeat(64) }, files: Object.keys(content), inventory: Object.entries(content).map(([file, bytes]) => ({ path: file, bytes: Buffer.byteLength(bytes), sha256: sha256(bytes) })), licenseFiles: ['vendor/dep/LICENSE'], dependencies: [] }] }
  json(path.join(source, 'dependencies.lock.json'), lock)
  editSpec(source, spec => { spec.files.push('package.json', 'dependencies.lock.json', ...Object.keys(content)); spec.licenseFiles.push('vendor/dep/LICENSE'); spec.dependencyLock = 'dependencies.lock.json' })
  return lock
}
function tarGzip(entries) {
  const blocks = []
  for (const entry of entries) {
    const bytes = Buffer.from(entry.bytes ?? ''), header = Buffer.alloc(512)
    header.write(entry.name, 0, 100, 'utf8'); header.write('0000644\0', 100, 8, 'ascii')
    header.write('0000000\0', 108, 8, 'ascii'); header.write('0000000\0', 116, 8, 'ascii')
    header.write(bytes.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii')
    header.write('00000000000\0', 136, 12, 'ascii'); header.fill(32, 148, 156)
    header.write(entry.type ?? '0', 156, 1, 'ascii'); header.write('ustar\0', 257, 6, 'ascii')
    const checksum = header.reduce((sum, byte) => sum + byte, 0)
    header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii')
    blocks.push(header, bytes, Buffer.alloc((512 - bytes.length % 512) % 512))
  }
  blocks.push(Buffer.alloc(1024))
  return gzipSync(Buffer.concat(blocks), { mtime: 0 })
}

test('multi-file artifact is deterministic, complete, licensed and never executes package code', t => {
  const space = workspace(t), options = fixture(space)
  const first = buildPackage(options), second = buildPackage({ ...options, artifactsRoot: path.join(space.root, 'other-store') })
  assert.equal(first.digest, second.digest)
  const a = verifyArtifact(first.path), b = verifyArtifact(second.path)
  assert.deepEqual(a.descriptorBytes, b.descriptorBytes)
  assert.ok(a.resources.has('main.mjs') && a.resources.has('assets/icon.svg') && a.resources.has('page/style.css'))
  assert.deepEqual(a.descriptor.licenseFiles, ['LICENSE'])
  assert.deepEqual(a.descriptor.noticeFiles, ['NOTICE'])
  assert.equal(a.descriptor.sdk.artifactDigest, sdkBinding().artifactDigest)
  assert.ok(a.descriptor.files.every(row => row.bytes === a.resources.get(row.path).length && row.sha256 === sha256(a.resources.get(row.path))))
  assert.equal(buildPackage(options).status, 'UNCHANGED')
})

test('tracked registry CLI and actual extension entry consume the same verified native artifact', async t => {
  const space = workspace(t), options = fixture(space, 'fixture-native')
  write(path.join(options.sourceDirectory, 'main.mjs'), 'export function createPlugin(){return {providers:{"fixture-native":{echo(input){return input}}}}}\n')
  editManifest(options.sourceDirectory, raw => {
    raw.contributes.providers = [{ id: 'fixture-native', name: 'Fixture', operationKinds: ['chat'], authMethods: [] }]
  })
  const built = buildPackage(options), checked = verifyArtifact(built.path), output = path.join(space.root, 'native.json')
  const originalRegistry = fs.readFileSync(path.join(EXT, 'registry.json')), originalSignature = fs.readFileSync(path.join(EXT, 'registry.sig'))
  const command = ['scripts/build-registry.mjs', '--native', '--artifacts', space.artifactsRoot, '--out', output]
  for (const suffix of [[], ['--check']]) {
    const result = spawnSync(process.execPath, [...command, ...suffix], { cwd: EXT, timeout: 20000, encoding: 'utf8', windowsHide: true })
    assert.equal(result.status, 0, result.stderr)
  }
  assert.deepEqual(fs.readFileSync(path.join(EXT, 'registry.json')), originalRegistry)
  assert.deepEqual(fs.readFileSync(path.join(EXT, 'registry.sig')), originalSignature)
  const row = JSON.parse(fs.readFileSync(output)).packages[0].versions[0]
  assert.equal(row.artifactDigest, checked.descriptor.digest)
  const instance = createExtensionRuntime({ dataDir: path.join(space.root, 'host-data'), hostVersion: '2.9.1', logger: { warn() {} }, nativeHost: {
    manifestVersions: [3], providerApis: [3], providerApiVersion: '3.0.0', contributionKinds: ['providers', 'pages'], operationKinds: ['chat'], capabilities: [], runtimeDependencies: [], platform: `${process.platform}-${process.arch}`,
  } })
  try {
    await instance.init()
    await instance.native.install({ root: path.join(built.path, 'files'), manifest: checked.runtime.manifest, files: checked.runtime.files, runtimeContentSha256: row.runtimeContentSha256, artifactDigest: row.artifactDigest })
    assert.equal(instance.native.stats().workersCreated, 0)
    assert.deepEqual(await instance.native.invoke({ packageId: 'fixture-native', kind: 'providers', id: 'fixture-native', method: 'echo', input: { actualExtensionEntry: true } }), { actualExtensionEntry: true })
    const installed = instance.native.describe('fixture-native')
    assert.equal(installed.artifactDigest, row.artifactDigest)
    assert.equal(installed.runtimeContentSha256, row.runtimeContentSha256)
    assert.notEqual(installed.artifactDigest, installed.runtimeContentSha256)
  } finally { await instance.dispose() }
})

test('SDK normalizer supports an explicit legacy fixture without inventing another parser', t => {
  const options = fixture(workspace(t), 'legacy-fixture', { legacy: true })
  const built = buildPackage(options)
  const verified = verifyArtifact(built.path)
  assert.equal(verified.descriptor.manifest.schemaVersion, 1)
  assert.equal(verified.descriptor.runtimeContentSha256, null)
})

test('shared SDK package admission refuses dedicated historical aliases and unattributed known wrappers', t => {
  const space = workspace(t)
  for (const id of ['wbkit', 'magpie-wpt', 'magpie-xiaoyiwork-auth']) {
    const options = fixture(space, id, { legacy: true })
    assert.throws(() => preparePackage(options.sourceDirectory), /PACKAGE_ADMISSION_EXCLUDED/)
    assert.throws(() => buildPackage(options), /PACKAGE_ADMISSION_EXCLUDED/)
  }
  const wrapper = fixture(space, 'workbuddy-wrapper')
  assert.throws(() => buildPackage(wrapper), /PACKAGE_ADMISSION_REVIEW_REQUIRED/)
  const identities = fixture(space, 'identity-fixture', { legacy: true })
  for (const identity of [{ providerId: 'workbuddy' }, { providerIds: ['workbuddy'] }, { aliases: ['wbkit'] }]) {
    editManifest(identities.sourceDirectory, raw => { raw.contributes = { channels: [{ id: 'apparently-clean', ...identity }] } })
    assert.throws(() => buildPackage(identities), /PACKAGE_ADMISSION_EXCLUDED/)
  }
  assert.equal(fs.existsSync(space.artifactsRoot), false)
})

test('mixed contribution admission preserves allowed work and requires independently filtered sources/resources', t => {
  const options = fixture(workspace(t))
  editManifest(options.sourceDirectory, raw => { raw.contributes.pages.push({ id: 'workbuddy-login', title: 'Excluded fixture', entry: 'page/index.html', rpcMethods: [] }) })
  const before = snapshot(options.sourceDirectory)
  assert.throws(() => buildPackage(options), error => {
    assert.match(error.message, /PACKAGE_ADMISSION_FILTER_REQUIRED.*independently filter source/)
    assert.deepEqual(error.assessment.allowed.map(row => row.id), ['fixture-page'])
    assert.deepEqual(error.assessment.excluded.map(row => row.id), ['workbuddy-login'])
    return true
  })
  assert.deepEqual(snapshot(options.sourceDirectory), before)
  assert.equal(fs.existsSync(options.artifactsRoot), false)
})

test('description and README mentions cannot exclude clean contributions from build or native registry', t => {
  const space = workspace(t), options = fixture(space)
  editManifest(options.sourceDirectory, raw => { raw.description = 'WorkBuddy migration notes describe an unrelated provider; this clean page is admitted.' })
  write(path.join(options.sourceDirectory, 'README.md'), 'Comparison notes: WorkBuddy, CodeBuddy and Huawei are mentioned in prose.\n')
  editSpec(options.sourceDirectory, spec => { spec.files.push('README.md') })
  const before = snapshot(options.sourceDirectory), built = buildPackage(options)
  assert.equal(verifyArtifact(built.path).descriptor.id, 'fixture-one')
  assert.equal(buildNativeRegistry({ artifactsRoot: space.artifactsRoot, outputFile: path.join(space.root, 'native.json') }).packages, 1)
  assert.deepEqual(snapshot(options.sourceDirectory), before)
})

test('verification and native indexing reapply shared admission even after all artifact hashes are recomputed', t => {
  const space = workspace(t), options = fixture(space), built = buildPackage(options)
  const manifestFile = path.join(built.path, 'files/ofm-plugin.json'), raw = JSON.parse(fs.readFileSync(manifestFile))
  raw.contributes.pages.push({ id: 'workbuddy-login', title: 'Excluded fixture', entry: 'page/index.html', rpcMethods: [] })
  json(manifestFile, raw)
  const descriptorFile = path.join(built.path, 'artifact.json'), descriptor = JSON.parse(fs.readFileSync(descriptorFile)), rawBytes = fs.readFileSync(manifestFile)
  descriptor.manifest.sha256 = sha256(rawBytes)
  const row = descriptor.files.find(row => row.path === 'ofm-plugin.json'); row.bytes = rawBytes.length; row.sha256 = sha256(rawBytes)
  const { digest, ...core } = descriptor; descriptor.digest = sha256(canonical(core))
  write(descriptorFile, canonical(descriptor) + '\n')
  assert.throws(() => verifyArtifact(built.path), /PACKAGE_ADMISSION_FILTER_REQUIRED/)
  const outputFile = path.join(space.root, 'new-index/native.json')
  assert.throws(() => buildNativeRegistry({ artifactsRoot: space.artifactsRoot, outputFile }), /PACKAGE_ADMISSION_FILTER_REQUIRED/)
  assert.equal(fs.existsSync(path.dirname(outputFile)), false)
})

test('runtime content digest binds only normalized v3 manifest and its exact runtime file set', t => {
  const options = fixture(workspace(t)), verified = verifyArtifact(buildPackage(options).path)
  const expected = sha256(canonical({ manifest: verified.runtime.manifest, files: verified.runtime.files }))
  assert.equal(verified.descriptor.runtimeContentSha256, expected)
  assert.equal(runtimeContentHash(verified.runtime.manifest, verified.runtime.files), expected)
  assert.notEqual(verified.descriptor.digest, expected)
  assert.equal(verified.runtime.files.LICENSE, undefined)
  assert.equal(verified.runtime.files['ofm-build.json'], undefined)
  assert.equal(verified.runtime.files['main.mjs'], sha256(verified.resources.get('main.mjs')))
})

test('same version changed bytes fail without modifying the prior artifact; a new explicit version can build', t => {
  const options = fixture(workspace(t)), first = buildPackage(options), before = snapshot(first.path)
  write(path.join(options.sourceDirectory, 'data/catalog.json'), '{"changed":true}\n')
  assert.throws(() => buildPackage(options), /DIGEST_MISMATCH|IMMUTABLE_VERSION_CONFLICT/)
  assert.deepEqual(snapshot(first.path), before)
  editManifest(options.sourceDirectory, raw => { raw.version = '1.0.1' })
  const newer = buildPackage(options)
  assert.equal(newer.version, '1.0.1'); assert.notEqual(first.digest, newer.digest)
  assert.deepEqual(snapshot(first.path), before)
})

test('unbuilt and drift checks are read-only, including CLI --check', t => {
  const space = workspace(t), options = fixture(space)
  assert.throws(() => buildPackage({ ...options, check: true }), /ARTIFACT_NOT_BUILT/)
  assert.equal(fs.existsSync(space.artifactsRoot), false)
  const built = buildPackage(options), before = snapshot(space.root)
  assert.equal(buildPackage({ ...options, check: true }).status, 'CHECKED')
  assert.deepEqual(snapshot(space.root), before)
  const child = spawnSync(process.execPath, [path.join(EXT, 'scripts/build-artifacts.mjs'), '--source', options.sourceDirectory, '--out', space.artifactsRoot, '--check'], { encoding: 'utf8' })
  assert.equal(child.status, 0, child.stderr); assert.deepEqual(snapshot(space.root), before)
  write(path.join(options.sourceDirectory, 'data/catalog.json'), '{}\n')
  const drift = snapshot(space.root)
  assert.throws(() => buildPackage({ ...options, check: true }), /DIGEST_MISMATCH/)
  assert.deepEqual(snapshot(space.root), drift)
  assert.ok(fs.existsSync(path.join(built.path, 'artifact.json')))
})

test('undeclared resources, missing resources and missing source cannot create outputs', t => {
  const space = workspace(t), options = fixture(space)
  write(path.join(options.sourceDirectory, 'extra.mjs'), 'export const undeclared = true\n')
  assert.throws(() => buildPackage(options), /UNDECLARED_OR_MISSING/)
  fs.unlinkSync(path.join(options.sourceDirectory, 'extra.mjs'))
  fs.unlinkSync(path.join(options.sourceDirectory, 'page/style.css'))
  assert.throws(() => buildPackage(options), /UNDECLARED_OR_MISSING/)
  assert.throws(() => buildPackage({ ...options, sourceDirectory: path.join(space.root, 'absent') }), /PACKAGE_SOURCE_MISSING/)
  assert.equal(fs.existsSync(space.artifactsRoot), false)
})

test('license and NOTICE must be explicitly listed and nonempty', t => {
  const space = workspace(t), options = fixture(space)
  editSpec(options.sourceDirectory, spec => { spec.licenseFiles = [] })
  assert.throws(() => buildPackage(options), /LICENSE_REQUIRED/)
  editSpec(options.sourceDirectory, spec => { spec.licenseFiles = ['LICENSE']; spec.noticeFiles = [] })
  assert.throws(() => buildPackage(options), /UNLISTED_NOTICE/)
  editSpec(options.sourceDirectory, spec => { spec.noticeFiles = ['NOTICE'] })
  write(path.join(options.sourceDirectory, 'LICENSE'), '')
  assert.throws(() => buildPackage(options), /EMPTY_LICENSE_OR_NOTICE/)
})

test('resource paths refuse traversal, Windows devices and case aliases', t => {
  for (const value of ['../outside', '/absolute', 'C:/drive', 'a\\b', 'a/../b', 'a//b', 'a/CON.txt', 'a/trailing.', 'a\u0000b']) assert.throws(() => resourcePath(value), /UNSAFE/)
  const options = fixture(workspace(t))
  editSpec(options.sourceDirectory, spec => { spec.files.push('MAIN.mjs') })
  assert.throws(() => buildPackage(options), /CASE_COLLISION/)
})

test('directory symlinks and a symlink package root cannot escape the source', t => {
  const space = workspace(t), options = fixture(space), outside = path.join(space.root, 'outside')
  fs.mkdirSync(outside); write(path.join(outside, 'payload.mjs'), 'throw new Error("outside")')
  fs.symlinkSync(outside, path.join(options.sourceDirectory, 'escape'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => buildPackage(options), /SYMLINK_REFUSED/)
  const alias = path.join(space.root, 'alias-source')
  fs.symlinkSync(options.sourceDirectory, alias, process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => preparePackage(alias), /SYMLINK_REFUSED/)
})

test('128 files and exactly 4 MiB are accepted, a 129th file or extra byte is rejected', t => {
  const space = workspace(t), options = fixture(space)
  const spec = JSON.parse(fs.readFileSync(path.join(options.sourceDirectory, 'ofm-build.json')))
  for (let index = spec.files.length; index < 128; index++) { const file = `data/item-${index}.txt`; write(path.join(options.sourceDirectory, file), 'fixture'); spec.files.push(file) }
  json(path.join(options.sourceDirectory, 'ofm-build.json'), spec)
  write(path.join(options.sourceDirectory, 'data/catalog.json'), Buffer.alloc(MAX_FILE_BYTES, 32))
  assert.equal(buildPackage(options).status, 'BUILT')
  write(path.join(options.sourceDirectory, 'data/catalog.json'), Buffer.alloc(MAX_FILE_BYTES + 1, 32))
  assert.throws(() => preparePackage(options.sourceDirectory), /FILE_TOO_LARGE/)
  write(path.join(options.sourceDirectory, 'data/catalog.json'), '{}')
  write(path.join(options.sourceDirectory, 'data/extra.txt'), 'extra')
  editSpec(options.sourceDirectory, value => value.files.push('data/extra.txt'))
  assert.throws(() => preparePackage(options.sourceDirectory), /TOO_MANY_BUILD_FILES/)
})

test('nonempty dependencies cannot be ignored when their lock is absent', t => {
  const options = fixture(workspace(t))
  json(path.join(options.sourceDirectory, 'package.json'), { dependencies: { dependency: '^1.0.0' } })
  editSpec(options.sourceDirectory, spec => spec.files.push('package.json'))
  assert.throws(() => buildPackage(options), /DEPENDENCIES_NOT_LOCKED/)
  json(path.join(options.sourceDirectory, 'package.json'), { devDependencies: { dependency: '^1.0.0' } })
  assert.throws(() => buildPackage(options), /DEPENDENCIES_NOT_LOCKED/)
})

test('the 64 MiB total payload budget is enforced independently of per-file limits', t => {
  const options = fixture(workspace(t))
  const additions = []
  for (let index = 0; index < MAX_TOTAL_BYTES / MAX_FILE_BYTES; index++) {
    const file = `data/large-${index}.txt`; additions.push(file)
    write(path.join(options.sourceDirectory, file), Buffer.alloc(MAX_FILE_BYTES, 32))
  }
  editSpec(options.sourceDirectory, spec => spec.files.push(...additions))
  assert.throws(() => buildPackage(options), /ARTIFACT_TOTAL_BYTES_EXCEEDED/)
  assert.equal(fs.existsSync(options.artifactsRoot), false)
})

test('dependency closure binds exact versions, vendored bytes, license and source locks', t => {
  const options = fixture(workspace(t)); addDependency(options.sourceDirectory)
  const built = buildPackage(options), descriptor = verifyArtifact(built.path).descriptor
  assert.equal(descriptor.dependencies.nodes[0].version, '1.2.0')
  assert.equal(descriptor.dependencies.lockPath, 'dependencies.lock.json')
  assert.ok(descriptor.licenseFiles.includes('vendor/dep/LICENSE'))
  assert.equal(descriptor.dependencies.nodes[0].verification.status, 'STRUCTURAL_LOCK_AND_VENDORED_BYTES_ONLY')
  assert.equal(descriptor.dependencies.nodes[0].verification.upstreamProvenance, 'NOT_VERIFIED')
  write(path.join(options.sourceDirectory, 'vendor/dep/main.mjs'), 'changed dependency bytes')
  assert.throws(() => buildPackage(options), /DEPENDENCY_RESOURCE_NOT_LOCKED/)
})

test('optional original dependency archive binds raw integrity and every vendored member', t => {
  const options = fixture(workspace(t)), lock = addDependency(options.sourceDirectory), node = lock.nodes[0]
  for (const entry of node.inventory) entry.archiveMember = entry.path.replace('vendor/dep/', 'package/')
  const archive = tarGzip(node.inventory.map(entry => ({ name: entry.archiveMember, bytes: fs.readFileSync(path.join(options.sourceDirectory, entry.path)) })))
  node.source.archivePath = 'dependency-source.tgz'; node.source.sha256 = sha256(archive)
  write(path.join(options.sourceDirectory, node.source.archivePath), archive)
  json(path.join(options.sourceDirectory, 'dependencies.lock.json'), lock)
  editSpec(options.sourceDirectory, spec => spec.files.push(node.source.archivePath))
  const descriptor = verifyArtifact(buildPackage(options).path).descriptor
  assert.equal(descriptor.dependencies.nodes[0].verification.status, 'ARCHIVE_BYTES_AND_VENDORED_MEMBERS_VERIFIED')
  assert.equal(descriptor.dependencies.nodes[0].verification.upstreamProvenance, 'NOT_VERIFIED')
  assert.equal(descriptor.dependencies.nodes[0].verification.archiveSha256, sha256(archive))
})

test('dependency archive raw SHA/SRI and vendor correspondence cannot be forged by inventory alone', () => {
  const archive = tarGzip([{ name: 'package/main.mjs', bytes: 'actual upstream bytes' }])
  const node = { source: { archivePath: 'source.tgz', sha256: '0'.repeat(64) }, inventory: [{ path: 'vendor/main.mjs', archiveMember: 'package/main.mjs' }] }
  const resources = new Map([['source.tgz', archive], ['vendor/main.mjs', Buffer.from('actual upstream bytes')]])
  assert.throws(() => verifyDependencyArchive(node, resources), /ARCHIVE_SHA256_MISMATCH/)
  node.source.sha256 = sha256(archive); node.source.integrity = `sha512-${Buffer.alloc(64).toString('base64')}`
  assert.throws(() => verifyDependencyArchive(node, resources), /ARCHIVE_SRI_MISMATCH/)
  delete node.source.integrity; resources.set('vendor/main.mjs', Buffer.from('self-declared different bytes'))
  assert.throws(() => verifyDependencyArchive(node, resources), /VENDOR_CORRESPONDENCE_MISMATCH/)
})

test('dependency archives refuse traversal, links and expanded-data bombs without extracting', () => {
  for (const entry of [{ name: '../escape', bytes: 'bad' }, { name: 'package/link', type: '2' }]) {
    const archive = tarGzip([entry]), node = { source: { archivePath: 'source.tgz', sha256: sha256(archive) }, inventory: [] }
    assert.throws(() => verifyDependencyArchive(node, new Map([['source.tgz', archive]])), /UNSAFE_DEPENDENCY_ARCHIVE_MEMBER|UNSUPPORTED_ENTRY_TYPE/)
  }
  const bomb = gzipSync(Buffer.alloc(MAX_TOTAL_BYTES + 512)), node = { source: { archivePath: 'source.tgz', sha256: sha256(bomb) }, inventory: [] }
  assert.throws(() => verifyDependencyArchive(node, new Map([['source.tgz', bomb]])))
})

test('missing transitive nodes, wrong dependency versions and source-less locks fail', t => {
  const options = fixture(workspace(t)), lock = addDependency(options.sourceDirectory), file = path.join(options.sourceDirectory, 'dependencies.lock.json')
  lock.nodes[0].dependencies.push('missing@1.0.0'); json(file, lock)
  assert.throws(() => buildPackage(options), /TRANSITIVE_DEPENDENCY_MISSING/)
  lock.nodes[0].dependencies = []; lock.nodes[0].version = '2.0.0'; json(file, lock)
  assert.throws(() => buildPackage(options), /DEPENDENCY_LOCK_VERSION_MISMATCH/)
  lock.nodes[0].version = '1.2.0'; delete lock.nodes[0].source.sha256; json(file, lock)
  assert.throws(() => buildPackage(options), /DEPENDENCY_INTEGRITY_NOT_LOCKED/)
})

test('artifact tampering, undeclared files and another SDK digest are refused', t => {
  const options = fixture(workspace(t)), built = buildPackage(options)
  assert.throws(() => verifyArtifact(built.path, { expectedSdk: { ...sdkBinding(), artifactDigest: '0'.repeat(64) } }), /SDK_LOCK_MISMATCH/)
  write(path.join(built.path, 'files/extra.mjs'), 'export const extra = true')
  assert.throws(() => verifyArtifact(built.path), /UNDECLARED_OR_MISSING/)
  fs.unlinkSync(path.join(built.path, 'files/extra.mjs'))
  write(path.join(built.path, 'files/main.mjs'), 'tampered')
  assert.throws(() => verifyArtifact(built.path), /RESOURCE_DIGEST_MISMATCH/)
})

test('artifact verification independently checks manifest path/schema and resource roles after digest recomputation', t => {
  const options = fixture(workspace(t)), built = buildPackage(options), file = path.join(built.path, 'artifact.json'), original = JSON.parse(fs.readFileSync(file))
  function alter(edit) {
    const descriptor = structuredClone(original); edit(descriptor)
    const { digest, ...core } = descriptor; descriptor.digest = sha256(canonical(core))
    write(file, canonical(descriptor) + '\n')
  }
  alter(descriptor => { descriptor.manifest.path = 'main.mjs' })
  assert.throws(() => verifyArtifact(built.path), /ARTIFACT_MANIFEST_IDENTITY_MISMATCH/)
  alter(descriptor => { descriptor.manifest.schemaVersion = 1 })
  assert.throws(() => verifyArtifact(built.path), /ARTIFACT_MANIFEST_IDENTITY_MISMATCH/)
  alter(descriptor => { descriptor.files.find(row => row.path === 'main.mjs').role = 'license' })
  assert.throws(() => verifyArtifact(built.path), /ARTIFACT_RESOURCE_ROLE_MISMATCH/)
})

test('interrupted stage is not activated and resumes only from identical source bytes', t => {
  const space = workspace(t), options = fixture(space)
  assert.throws(() => buildPackage({ ...options, onProgress: ({ written }) => { if (written === 2) throw new Error('SIMULATED_PROCESS_EXIT') } }), /SIMULATED_PROCESS_EXIT/)
  assert.equal(fs.existsSync(path.join(space.artifactsRoot, 'fixture-one/1.0.0')), false)
  const before = snapshot(space.artifactsRoot)
  assert.throws(() => buildPackage({ ...options, check: true }), /ARTIFACT_NOT_BUILT/)
  assert.deepEqual(snapshot(space.artifactsRoot), before)
  const built = buildPackage(options)
  assert.equal(built.status, 'BUILT'); verifyArtifact(built.path)
  const journal = JSON.parse(fs.readFileSync(path.join(space.artifactsRoot, '_journals', fs.readdirSync(path.join(space.artifactsRoot, '_journals'))[0])))
  assert.equal(journal.phase, 'COMMITTED')
})

test('cancellation leaves no activated artifact and source drift cannot overwrite a pending transaction', t => {
  const space = workspace(t), options = fixture(space), controller = new AbortController(); controller.abort()
  assert.throws(() => buildPackage({ ...options, signal: controller.signal }), /abort/i)
  assert.equal(fs.existsSync(path.join(space.artifactsRoot, 'fixture-one/1.0.0')), false)
  write(path.join(options.sourceDirectory, 'data/catalog.json'), '{"changed":true}')
  assert.throws(() => buildPackage(options), /INTERRUPTED_ARTIFACT_IDENTITY_CONFLICT/)
})

test('live process lock blocks concurrent activation', t => {
  const space = workspace(t), options = fixture(space), key = sha256('fixture-one/1.0.0').slice(0, 32)
  json(path.join(space.artifactsRoot, '_locks', `${key}.json`), { pid: process.pid, key })
  assert.throws(() => buildPackage(options), /ARTIFACT_BUILD_ALREADY_RUNNING/)
  assert.equal(fs.existsSync(path.join(space.artifactsRoot, 'fixture-one/1.0.0')), false)
})

test('a lock left by an exited process is reclaimed during restart', t => {
  const space = workspace(t), options = fixture(space), key = sha256('fixture-one/1.0.0').slice(0, 32)
  const exited = spawnSync(process.execPath, ['-e', 'process.exit(0)'])
  assert.equal(exited.status, 0); assert.ok(exited.pid > 0)
  json(path.join(space.artifactsRoot, '_locks', `${key}.json`), { pid: exited.pid, key })
  assert.equal(buildPackage(options).status, 'BUILT')
  assert.equal(fs.existsSync(path.join(space.artifactsRoot, '_locks', `${key}.json`)), false)
})

function profileFixture(t) {
  const space = workspace(t), ids = ['autoclaw', 'raccoon', 'sensenova', ...Array.from({ length: 17 }, (_, index) => `fixture-${String(index).padStart(2, '0')}`)]
  for (const id of ids) fixture(space, id)
  const artifacts = buildPackages(space)
  const profileFile = path.join(space.root, 'fixture-profile.json'), lockFile = path.join(space.root, 'fixture-packages.lock.json')
  json(profileFile, { schemaVersion: 1, fixture: true, packages: ids })
  json(lockFile, { schemaVersion: 1, profileSha256: sha256(fs.readFileSync(profileFile)), sdk: sdkBinding(), packages: artifacts.map(row => ({ id: row.id, version: row.version, digest: row.digest })) })
  return { space, artifacts, options: { extensionsRoot: EXT, artifactsRoot: space.artifactsRoot, profileFile, lockFile, destination: path.join(space.root, 'builtin-bundles') } }
}

test('builtin 20 consumes identical market artifact bytes and --check is read-only', async t => {
  const { space, artifacts, options } = profileFixture(t), synced = await syncBuiltins(options)
  assert.equal(synced.fixture, true); assert.equal(synced.packages.length, 20)
  for (const artifact of artifacts) {
    const source = verifyArtifact(artifact.path), builtin = verifyArtifact(path.join(synced.path, 'packages', artifact.id, artifact.version))
    assert.deepEqual(builtin.descriptorBytes, source.descriptorBytes)
    for (const [file, bytes] of source.resources) assert.deepEqual(builtin.resources.get(file), bytes)
  }
  const before = snapshot(space.root), checked = await syncBuiltins({ ...options, check: true })
  assert.equal(checked.status, 'CHECKED'); assert.deepEqual(snapshot(space.root), before)
  assert.equal((await syncBuiltins(options)).digest, synced.digest)
})

test('19-package profiles, missing mandatory builtins and missing real artifacts fail', async t => {
  const { options } = profileFixture(t), original = JSON.parse(fs.readFileSync(options.profileFile))
  json(options.profileFile, { ...original, packages: original.packages.slice(1) })
  await assert.rejects(syncBuiltins(options), /20_UNIQUE_PACKAGES/)
  json(options.profileFile, { ...original, packages: original.packages.map(id => id === 'autoclaw' ? 'replacement' : id) })
  await assert.rejects(syncBuiltins(options), /MANDATORY_BUILTIN_MISSING/)
  json(options.profileFile, original)
  await assert.rejects(syncBuiltins({ ...options, artifactsRoot: path.join(path.dirname(options.artifactsRoot), 'missing-real-artifacts') }), /BUILTIN_SOURCE_ARTIFACT_MISSING/)
  assert.equal(fs.existsSync(options.destination), false)
})

test('profile digest, locked versions and SDK drift never rewrite existing builtin bundles', async t => {
  const { space, options } = profileFixture(t), built = await syncBuiltins(options), before = snapshot(options.destination)
  const lock = JSON.parse(fs.readFileSync(options.lockFile)), original = structuredClone(lock)
  lock.profileSha256 = '0'.repeat(64); json(options.lockFile, lock)
  await assert.rejects(syncBuiltins(options), /PROFILE_OR_SDK_LOCK_MISMATCH/)
  lock.profileSha256 = original.profileSha256; lock.packages[0].version = '9.9.9'; json(options.lockFile, lock)
  await assert.rejects(syncBuiltins(options), /BUILTIN_SOURCE_ARTIFACT_MISSING/)
  json(options.lockFile, original)
  await assert.rejects(syncBuiltins({ ...options, sdkAuthorityRoot: space.root }), /ENOENT|SDK_AUTHORITY/)
  assert.deepEqual(snapshot(options.destination), before)
  assert.equal(built.packages[0].version, '1.0.0')
})

test('builtin transaction can be interrupted and resumed without partial activation', async t => {
  const { options } = profileFixture(t)
  await assert.rejects(syncBuiltins({ ...options, onProgress: ({ written }) => { if (written === 3) throw new Error('SIMULATED_BUNDLE_EXIT') } }), /SIMULATED_BUNDLE_EXIT/)
  assert.equal(fs.existsSync(path.join(options.destination, 'bundles')), false)
  const before = snapshot(options.destination)
  await assert.rejects(syncBuiltins({ ...options, check: true }), /ARTIFACT_NOT_BUILT/)
  assert.deepEqual(snapshot(options.destination), before)
  const result = await syncBuiltins(options)
  assert.equal(result.status, 'BUILT'); assert.equal(result.packages.length, 20)
})

test('package selection preflight refuses missing packages before building earlier entries', t => {
  const space = workspace(t); fixture(space, 'first-fixture')
  assert.throws(() => buildPackages({ ...space, packageIds: ['first-fixture', 'missing-fixture'] }), /ENOENT|PACKAGE_SOURCE_MISSING/)
  assert.equal(fs.existsSync(space.artifactsRoot), false)
  const missing = spawnSync(process.execPath, [path.join(EXT, 'scripts/build-packages.mjs'), '--packages-root', space.packagesRoot, '--package', 'first-fixture', '--out', path.join(space.root, 'not-built'), '--check'], { encoding: 'utf8' })
  assert.equal(missing.status, 1); assert.match(missing.stderr, /ARTIFACT_NOT_BUILT/)
  assert.equal(fs.existsSync(path.join(space.root, 'not-built')), false)
})

test('native registry indexes all verified versions, normalized manifests and complete resource/dependency records', t => {
  const space = workspace(t), native = fixture(space, 'zulu-fixture'), legacy = fixture(space, 'alpha-fixture', { legacy: true })
  addDependency(native.sourceDirectory)
  const first = buildPackage(native)
  editManifest(native.sourceDirectory, raw => { raw.version = '2.0.0' })
  const second = buildPackage(native), oldFormat = buildPackage(legacy)
  const outputFile = path.join(space.root, 'registry/native.json'), result = buildNativeRegistry({ artifactsRoot: space.artifactsRoot, outputFile })
  assert.equal(result.packages, 2); assert.equal(result.versions, 3)
  assert.deepEqual(result.document.packages.map(row => row.id), ['alpha-fixture', 'zulu-fixture'])
  const versions = result.document.packages[1].versions
  assert.deepEqual(versions.map(row => row.version), ['1.0.0', '2.0.0'])
  for (const [record, built] of [[versions[0], first], [versions[1], second], [result.document.packages[0].versions[0], oldFormat]]) {
    const verified = verifyArtifact(built.path)
    assert.equal(record.artifactDigest, verified.descriptor.digest)
    assert.equal(record.runtimeContentSha256, verified.descriptor.runtimeContentSha256)
    assert.equal(record.artifactDescriptor.sha256, sha256(verified.descriptorBytes))
    assert.deepEqual(record.sdk, verified.descriptor.sdk)
    assert.deepEqual(record.files.map(({ artifactPath, ...row }) => row), verified.descriptor.files)
    for (const row of record.files) {
      assert.equal(row.artifactPath, `${record.artifactPath}/files/${row.path}`)
      assert.equal(row.bytes, verified.resources.get(row.path).length)
      assert.equal(row.sha256, sha256(verified.resources.get(row.path)))
      assert.equal(path.isAbsolute(row.artifactPath), false)
    }
  }
  assert.equal(versions[0].manifest.providerApi, 3)
  assert.equal(versions[0].dependencies.nodes[0].verification.upstreamProvenance, 'NOT_VERIFIED')
  assert.equal(versions[0].dependencies.lock.nodes[0].inventory.length, 2)
  assert.equal(result.document.packages[0].versions[0].runtimeContentSha256, null)
})

test('native registry keeps unchanged bytes, timestamp and file metadata across rebuilds', t => {
  const space = workspace(t); buildPackage(fixture(space))
  const options = { artifactsRoot: space.artifactsRoot, outputFile: path.join(space.root, 'registry.json') }
  const initial = buildNativeRegistry(options), previous = initial.document
  previous.generatedAt = '2001-02-03T04:05:06.000Z'
  json(options.outputFile, previous)
  const before = snapshot(space.root), repeated = buildNativeRegistry(options)
  assert.equal(repeated.status, 'UNCHANGED')
  assert.equal(repeated.generatedAt, previous.generatedAt)
  assert.deepEqual(snapshot(space.root), before)
  assert.equal(buildNativeRegistry({ ...options, check: true }).status, 'CHECKED')
  assert.deepEqual(snapshot(space.root), before)
})

test('native registry --check refuses missing output and version drift without writing files', t => {
  const space = workspace(t), fixtureOptions = fixture(space); buildPackage(fixtureOptions)
  const options = { artifactsRoot: space.artifactsRoot, outputFile: path.join(space.root, 'new-directory/native.json') }
  const unbuilt = snapshot(space.root)
  assert.throws(() => buildNativeRegistry({ ...options, check: true }), /NATIVE_REGISTRY_NOT_BUILT/)
  assert.deepEqual(snapshot(space.root), unbuilt)
  buildNativeRegistry(options)
  const before = snapshot(space.root)
  const checked = spawnSync(process.execPath, [path.join(EXT, 'scripts/artifact-lib/native-registry.mjs'), '--artifacts', options.artifactsRoot, '--out', options.outputFile, '--check'], { encoding: 'utf8' })
  assert.equal(checked.status, 0, checked.stderr); assert.deepEqual(snapshot(space.root), before)
  editManifest(fixtureOptions.sourceDirectory, raw => { raw.version = '2.0.0' }); buildPackage(fixtureOptions)
  const drifted = snapshot(space.root)
  assert.throws(() => buildNativeRegistry({ ...options, check: true }), /NATIVE_REGISTRY_DRIFT/)
  assert.deepEqual(snapshot(space.root), drifted)
})

test('native registry never emits placeholders for absent/empty stores and requires explicit CLI paths', t => {
  const space = workspace(t), outputFile = path.join(space.root, 'must-stay-absent/native.json')
  assert.throws(() => buildNativeRegistry({ artifactsRoot: space.artifactsRoot, outputFile }), /NATIVE_ARTIFACT_STORE_MISSING/)
  fs.mkdirSync(space.artifactsRoot)
  assert.throws(() => buildNativeRegistry({ artifactsRoot: space.artifactsRoot, outputFile }), /NATIVE_REGISTRY_HAS_NO_ARTIFACTS/)
  assert.throws(() => runNativeRegistryCLI(['--artifacts', space.artifactsRoot]), /EXPLICIT_NATIVE_REGISTRY_OUTPUT_REQUIRED/)
  assert.throws(() => runNativeRegistryCLI(['--out', outputFile]), /EXPLICIT_NATIVE_ARTIFACT_STORE_REQUIRED/)
  assert.throws(() => runNativeRegistryCLI(['--artifacts', space.artifactsRoot, '--out', outputFile, '--out', outputFile]), /DUPLICATE_ARGUMENT/)
  assert.equal(fs.existsSync(path.dirname(outputFile)), false)
})

test('native registry refuses corrupt artifacts and path aliases before changing existing index bytes', t => {
  const space = workspace(t), built = buildPackage(fixture(space)), options = { artifactsRoot: space.artifactsRoot, outputFile: path.join(space.root, 'registry.json') }
  buildNativeRegistry(options)
  const original = fs.readFileSync(options.outputFile), descriptor = fs.readFileSync(path.join(built.path, 'artifact.json'))
  fs.cpSync(built.path, path.join(space.artifactsRoot, 'other-fixture/1.0.0'), { recursive: true })
  assert.throws(() => buildNativeRegistry(options), /NATIVE_ARTIFACT_PATH_IDENTITY_MISMATCH/)
  assert.deepEqual(fs.readFileSync(options.outputFile), original)
  // Remove only the fixture alias after checking its absolute workspace boundary.
  const alias = path.resolve(space.artifactsRoot, 'other-fixture')
  assert.ok(alias.startsWith(space.root + path.sep)); fs.rmSync(alias, { recursive: true })
  write(path.join(built.path, 'files/main.mjs'), 'corrupted artifact')
  assert.throws(() => buildNativeRegistry(options), /RESOURCE_DIGEST_MISMATCH/)
  assert.deepEqual(fs.readFileSync(options.outputFile), original)
  assert.deepEqual(fs.readFileSync(path.join(built.path, 'artifact.json')), descriptor)
})

test('native registry refuses symlink stores/outputs and output paths inside the immutable artifact store', t => {
  const space = workspace(t); buildPackage(fixture(space))
  const alias = path.join(space.root, 'artifact-alias'), outputFile = path.join(space.root, 'registry.json')
  fs.symlinkSync(space.artifactsRoot, alias, process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => buildNativeRegistry({ artifactsRoot: alias, outputFile }), /SYMLINK_REFUSED/)
  const outside = path.join(space.root, 'outside'); fs.mkdirSync(outside)
  const outputAlias = path.join(space.root, 'output-alias')
  fs.symlinkSync(outside, outputAlias, process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => buildNativeRegistry({ artifactsRoot: space.artifactsRoot, outputFile: path.join(outputAlias, 'registry.json') }), /SYMLINK_REFUSED/)
  assert.throws(() => buildNativeRegistry({ artifactsRoot: space.artifactsRoot, outputFile: path.join(space.artifactsRoot, 'registry.json') }), /OUTSIDE_ARTIFACT_STORE/)
  fs.symlinkSync(path.join(space.artifactsRoot, 'fixture-one/1.0.0'), path.join(space.artifactsRoot, 'fixture-one/2.0.0'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.throws(() => buildNativeRegistry({ artifactsRoot: space.artifactsRoot, outputFile }), /SYMLINK_REFUSED/)
  assert.equal(fs.existsSync(outputFile), false); assert.deepEqual(fs.readdirSync(outside), [])
})

test('native registry output uses the current Ed25519 stable-JSON signing protocol', t => {
  const space = workspace(t); buildPackage(fixture(space))
  const outputFile = path.join(space.root, 'native-registry.json'), built = buildNativeRegistry({ artifactsRoot: space.artifactsRoot, outputFile })
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519'), keyFile = path.join(space.root, 'fixture-ed25519.pem')
  write(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }))
  const signed = spawnSync(process.execPath, [path.join(EXT, 'scripts/sign-registry.mjs'), '--registry', outputFile, '--key', keyFile], { encoding: 'utf8' })
  assert.equal(signed.status, 0, signed.stderr)
  const signature = Buffer.from(fs.readFileSync(outputFile.replace(/\.json$/, '.sig'), 'utf8').trim(), 'base64')
  assert.equal(crypto.verify(null, nativeRegistrySigningBytes(built.document), publicKey, signature), true)
  const changed = structuredClone(built.document); changed.packages[0].versions[0].artifactDigest = '0'.repeat(64)
  assert.equal(crypto.verify(null, nativeRegistrySigningBytes(changed), publicKey, signature), false)
})
