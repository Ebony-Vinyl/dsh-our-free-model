import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import crypto from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { captureExactNpm, dependencyDeclarations, inspectPackage, resolveReference, scanReferences, tokensOf, verifyDependencyReport, verifyNpmCapture } from '../dependency-audit.mjs'
import { sha256 } from '../common.mjs'

const manifest = overrides => ({ name: 'fixture-dependency', version: '1.2.3', license: 'MIT', ...overrides })
const provenance = { type: 'fixture', commit: 'a'.repeat(40), commitVerification: 'VERIFIED_CAPTURE_COMMIT', archiveSha256: 'b'.repeat(64) }
function source(overrides = {}, additions = {}) {
  const m = manifest(overrides), files = new Map(Object.entries({ 'package.json': JSON.stringify(m), 'index.mjs': 'export const answer = 42', LICENSE: 'fixture license text', ...additions }).map(([name, body]) => [name, Buffer.from(body)]))
  return { manifest: m, files, provenance }
}
function tar(files) {
  const chunks = []
  for (const [name, value] of Object.entries(files)) {
    const body = Buffer.from(value), header = Buffer.alloc(512)
    header.write(name); header.write('0000644\0', 100); header.write('0000000\0', 108); header.write('0000000\0', 116)
    header.write(`${body.length.toString(8).padStart(11, '0')}\0`, 124); header.write('00000000000\0', 136); header.fill(32, 148, 156); header.write('0', 156)
    const checksum = header.reduce((sum, byte) => sum + byte, 0)
    header.write(`${checksum.toString(8).padStart(6, '0')}\0 `, 148)
    chunks.push(header, body, Buffer.alloc((512 - body.length % 512) % 512))
  }
  return gzipSync(Buffer.concat([...chunks, Buffer.alloc(1024)]))
}
function npmFixture(overrides = {}, files = {}) {
  const m = manifest(overrides), archive = tar({ 'package/package.json': JSON.stringify(m), 'package/index.mjs': 'export {}', 'package/LICENSE': 'fixture license', ...files })
  const metadata = { ...m, gitHead: 'c'.repeat(40), dist: { tarball: `https://registry.npmjs.org/${m.name}/-/fixture-${m.version}.tgz`, integrity: `sha512-${crypto.createHash('sha512').update(archive).digest('base64')}` } }
  return { manifest: m, archive, metadata, metadataBytes: Buffer.from(JSON.stringify(metadata)), expected: { name: m.name, version: m.version } }
}

test('all dependency classes retain exact JSON pointers and unresolved ranges', () => {
  const rows = dependencyDeclarations(manifest({ dependencies: { '@scope/dep': '^2.0.0' }, optionalDependencies: { native: '1.0.0' }, peerDependencies: { host: '*' }, devDependencies: { compiler: '4.0.0' } }), { sha256: 'a'.repeat(64) })
  assert.equal(rows.length, 4)
  assert.equal(rows[0].evidence.pointer, '/dependencies/@scope~1dep')
  assert.equal(rows[0].resolution, 'UNRESOLVED_VERSION_SPEC')
  assert.equal(rows[1].resolution, 'EXACT_VERSION_DECLARED')
  assert.equal(rows[2].requiredFor, 'HOST_CONTRACT')
  assert.equal(rows[3].requiredFor, 'BUILD_OR_TEST_DECLARED')
  assert.throws(() => dependencyDeclarations(manifest({ dependencies: { invalid: 1 } }), {}), /INVALID_DEPENDENCY_SPEC/)
})

test('comments and quoted prose cannot create imports; literals retain lines and hashes', () => {
  const bytes = Buffer.from(`// import 'fake-one';\n/* require('fake-two') */\nconst prose="import fake from 'fake-three'";\nimport real from 'real-package';\nexport { x } from './helper.mjs';\nimport './side-effect.mjs';`)
  const refs = scanReferences('main.mjs', bytes)
  assert.deepEqual(refs.map(r => r.value), ['real-package', './helper.mjs', './side-effect.mjs'])
  assert.equal(refs[0].evidence.line, 4)
  assert.ok(refs.every(r => r.evidence.sha256 === sha256(bytes)))
})

test('static, literal dynamic, require and require.resolve keep dependency candidates', () => {
  const refs = scanReferences('main.cjs', Buffer.from(`const a=require('one'); const b=await import('two'); const c=require.resolve('three');`))
  for (const name of ['one', 'two', 'three']) assert.ok(refs.some(r => r.value === name))
  assert.ok(refs.some(r => r.kind === 'dynamic-import'))
})

test('concatenation, runtime templates, escaped strings and loader aliases remain unresolved', () => {
  const refs = scanReferences('main.mjs', Buffer.from("import('./' + name); require(base + '/file'); import(`./${choice}.mjs`); require('\\x64ep'); const req=createRequire(import.meta.url); req(choice);"))
  assert.ok(refs.filter(r => r.status === 'UNRESOLVED').length >= 5)
  assert.ok(refs.some(r => r.kind === 'loader-factory'))
  const row = inspectPackage(source({}, { 'index.mjs': 'const req=globalThis.loader; req(config.module)' }))
  assert.equal(row.dependencyClosure, 'UNRESOLVED')
  assert.ok(row.blockers.includes('STATIC_REFERENCE_EXTRACTION_NOT_PROVEN_EXHAUSTIVE'))
})

test('relative byte closure is exact and never guesses file extensions or package escape', () => {
  const files = new Map([['lib/helper.mjs', Buffer.from('captured')]])
  const ref = value => resolveReference({ kind: 'static-import', value, status: 'LITERAL_CANDIDATE', evidence: { file: 'lib/main.mjs' } }, files)
  const actual = ref('./helper.mjs')
  assert.equal(actual.resolution, 'CAPTURED_RELATIVE_BYTES')
  assert.equal(actual.targetSha256, sha256(files.get('lib/helper.mjs')))
  assert.equal(ref('./helper').resolution, 'UNRESOLVED_RELATIVE_TARGET_MISSING')
  assert.equal(ref('../../outside.mjs').resolution, 'UNRESOLVED_PACKAGE_ESCAPE')
  assert.equal(ref('./%2e%2e/outside').resolution, 'UNRESOLVED_UNSAFE_OR_ENCODED_PATH')
  assert.equal(ref('node:fs').resolution, 'HOST_NODE_BUILTIN')
  assert.equal(ref('@scope/package/subpath').name, '@scope/package')
})

test('HTML, CSS, URL and resource reads retain asset candidates without fetching services', () => {
  assert.equal(scanReferences('page.html', Buffer.from('<script src="./app.mjs"></script><img src="icon.svg">')).length, 2)
  assert.ok(scanReferences('page.html', Buffer.from('<script>window.run()</script>')).some(r => r.status === 'UNRESOLVED'))
  assert.deepEqual(scanReferences('style.css', Buffer.from('@import "./other.css"; body{background:url(./image.png)}')).map(r => r.value), ['./other.css', './image.png'])
  const refs = scanReferences('main.mjs', Buffer.from("const a=new URL('./auth.wasm',import.meta.url); readFileSync(wasmPath); fetch('https://api.example.test/auth')"))
  assert.ok(refs.some(r => r.value === './auth.wasm'))
  assert.ok(refs.some(r => r.kind === 'resource-read' && r.status === 'UNRESOLVED'))
  assert.equal(resolveReference(refs.at(-1), new Map()).resolution, 'UNRESOLVED_REMOTE_RESOURCE_OR_SERVICE')
})

test('no imports found, engine declaration and license text never imply complete closure or behavior', () => {
  const row = inspectPackage(source({ engines: { node: '>=24' }, main: './index.mjs' }))
  assert.equal(row.sourceBytes, 'CAPTURE_BYTES_VERIFIED')
  assert.equal(row.dependencyClosure, 'UNRESOLVED')
  assert.equal(row.behavior, 'NOT_RUN')
  assert.equal(row.licenseApplicability, 'NOT_RUN')
  assert.equal(row.independentRewritePermission, 'NOT_RUN')
  assert.ok(row.references.some(r => r.resolution === 'CAPTURED_RELATIVE_BYTES'))
})

test('manifest byte edits, unsafe member paths and missing license bytes fail or block', () => {
  const changed = source(); changed.manifest.version = '9.9.9'
  assert.throws(() => inspectPackage(changed), /MANIFEST_BYTES_MISMATCH/)
  const unsafe = source(); unsafe.files.set('../escape.mjs', Buffer.from('x'))
  assert.throws(() => inspectPackage(unsafe), /UNSAFE_SOURCE_PATH/)
  const missing = source(); missing.files.delete('LICENSE')
  assert.ok(inspectPackage(missing).blockers.includes('LICENSE_BYTES_NOT_CAPTURED'))
})

test('opaque WASM and native platform bytes cannot be treated as independently rewritten implementation', () => {
  const row = inspectPackage(source({}, { 'qoder.wasm': Buffer.from([0,97,115,109,1,0,0,0]), 'addon.node': Buffer.from('fixture-native'), 'bin/codar': Buffer.from([0x7f,0x45,0x4c,0x46,1,1]), 'embedded.zip': Buffer.from('PK\x03\x04fixture') }))
  assert.match(row.inventory.find(r => r.path === 'qoder.wasm').role, /OPAQUE_WASM_ASSET/)
  assert.match(row.inventory.find(r => r.path === 'addon.node').role, /NATIVE_BINARY/)
  assert.match(row.inventory.find(r => r.path === 'bin/codar').role, /NATIVE_BINARY/)
  assert.match(row.inventory.find(r => r.path === 'embedded.zip').role, /OPAQUE_ARCHIVE/)
  assert.ok(row.blockers.includes('OPAQUE_ASSET_DEPENDENCY_AND_LICENSE_REVIEW_REQUIRED'))
})

test('a package lock pins candidate bytes but does not resolve an external range by assertion', () => {
  const row = inspectPackage(source({ dependencies: { dependency: '^1.0.0' } }, { 'package-lock.json': JSON.stringify({ packages: { 'node_modules/dependency': { version: '1.3.0', integrity: 'sha512-invalid', resolved: 'https://registry.npmjs.org/dependency/-/dependency-1.3.0.tgz' } } }) }))
  assert.equal(row.lockCandidates[0].entries[0].version, '1.3.0')
  assert.equal(row.lockCandidates[0].status, 'UNRESOLVED_LOCK_CORRESPONDENCE')
  assert.ok(row.blockers.includes('DEPENDENCY_VERSION_SPEC_NOT_LOCKED'))
})

test('exact npm metadata, strongest integrity, actual package identity and dependency declarations agree', () => {
  const fixture = npmFixture({ dependencies: { child: '^2.0.0' } })
  const row = verifyNpmCapture(fixture.metadataBytes, fixture.archive, fixture.expected)
  assert.equal(row.manifest.dependencies.child, '^2.0.0')
  assert.equal(row.archiveSha256, sha256(fixture.archive))
  assert.ok(row.files.has('LICENSE'))
  assert.throws(() => verifyNpmCapture(fixture.metadataBytes, Buffer.from('different'), fixture.expected), /INTEGRITY/)
  assert.throws(() => verifyNpmCapture(fixture.metadataBytes, fixture.archive, { ...fixture.expected, version: '^1.2.3' }), /EXACT_IDENTITY/)
})

test('wrong identity, changed dependency metadata, license drift and untrusted tarball URL reject', () => {
  const fixture = npmFixture({ dependencies: { child: '2.0.0' } })
  const check = metadata => verifyNpmCapture(Buffer.from(JSON.stringify(metadata)), fixture.archive, fixture.expected)
  assert.throws(() => check({ ...fixture.metadata, name: 'other' }), /IDENTITY/)
  assert.throws(() => check({ ...fixture.metadata, dependencies: { child: '2.1.0' } }), /DEPENDENCIES_MISMATCH/)
  assert.throws(() => check({ ...fixture.metadata, license: 'Proprietary' }), /LICENSE_MISMATCH/)
  for (const url of ['http://registry.npmjs.org/a.tgz', 'https://evil.example/a.tgz', 'https://token@registry.npmjs.org/a.tgz', 'file:///tmp/a.tgz']) assert.throws(() => check({ ...fixture.metadata, dist: { ...fixture.metadata.dist, tarball: url } }), /ORIGIN/)
})

test('malicious tar traversal, duplicate members and unexpected npm root are not extracted or accepted', () => {
  const fixture = npmFixture()
  for (const files of [{ '../escape': 'x' }, { 'different/package.json': '{}' }]) {
    const archive = tar({ 'package/package.json': JSON.stringify(fixture.manifest), ...files })
    const metadata = { ...fixture.metadata, dist: { ...fixture.metadata.dist, integrity: `sha512-${crypto.createHash('sha512').update(archive).digest('base64')}` } }
    assert.throws(() => verifyNpmCapture(Buffer.from(JSON.stringify(metadata)), archive, fixture.expected), /UNSAFE_MEMBER|UNEXPECTED_ARCHIVE_ROOT/)
  }
  const once = tar({ 'package/package.json': JSON.stringify(fixture.manifest) })
  // Two complete TAR records before the end marker, with duplicate member names.
  const { gunzipSync } = process.getBuiltinModule('node:zlib')
  const record = gunzipSync(once).subarray(0, -1024)
  const duplicate = gzipSync(Buffer.concat([record, record, Buffer.alloc(1024)]))
  const metadata = { ...fixture.metadata, dist: { ...fixture.metadata.dist, integrity: `sha512-${crypto.createHash('sha512').update(duplicate).digest('base64')}` } }
  assert.throws(() => verifyNpmCapture(Buffer.from(JSON.stringify(metadata)), duplicate, fixture.expected), /DUPLICATE_MEMBER/)
})

test('public capture records raw bytes and replay rehashes cache without executing package scripts', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-dependencies-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  const fixture = npmFixture({ scripts: { postinstall: 'throw new Error("MUST_NEVER_RUN")' } })
  const requests = [], fetcher = async (url, options) => { requests.push({ url, options }); return new Response(url.endsWith('.tgz') ? fixture.archive : fixture.metadataBytes) }
  const first = await captureExactNpm(root, fixture.manifest.name, fixture.manifest.version, { capture: true, fetcher })
  assert.equal(requests.length, 2)
  assert.ok(requests.every(r => r.options.redirect === 'error' && r.options.credentials === 'omit' && r.options.signal))
  const replay = await captureExactNpm(root, fixture.manifest.name, fixture.manifest.version, { fetcher: () => { throw Error('NO_NETWORK') } })
  assert.equal(replay.archiveSha256, first.archiveSha256)
  fs.writeFileSync(path.join(root, '.verify/F00-dependencies-agent/raw', `${first.archiveSha256}.tgz`), 'tampered')
  await assert.rejects(captureExactNpm(root, fixture.manifest.name, fixture.manifest.version), /RAW_HASH_MISMATCH/)
})

test('offline cache misses, unpinned versions, HTTP failures and finite budgets remain blocking', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-dependencies-')); t.after(() => fs.rmSync(root, { recursive: true, force: true }))
  await assert.rejects(captureExactNpm(root, 'fixture', '1.0.0'), /NOT_CAPTURED/)
  await assert.rejects(captureExactNpm(root, 'fixture', '^1.0.0', { capture: true }), /EXACT_NPM_IDENTITY_REQUIRED/)
  for (const version of ['1.0.0-01', '1.0.0-a..b', '01.0.0', '1.0']) await assert.rejects(captureExactNpm(root, 'fixture', version, { capture: true }), /EXACT_NPM_IDENTITY_REQUIRED/)
  for (const name of ['.', '..', 'scope/escape', '@scope/../escape']) await assert.rejects(captureExactNpm(root, name, '1.0.0', { capture: true }), /EXACT_NPM_IDENTITY_REQUIRED/)
  await assert.rejects(captureExactNpm(root, '../escape', '1.0.0', { capture: true }), /EXACT_NPM_IDENTITY_REQUIRED/)
  await assert.rejects(captureExactNpm(root, 'fixture', '1.0.0', { capture: true, fetcher: async () => new Response('no', { status: 404 }) }), /HTTP_404/)
  await assert.rejects(captureExactNpm(root, 'fixture', '1.0.0', { capture: true, maxRequests: 0, fetcher: () => { throw Error('MUST_NOT_REQUEST') } }), /BUDGET/)
  await assert.rejects(captureExactNpm(root, 'fixture', '1.0.0', { capture: true, maxRequests: Infinity }), /INVALID_PUBLIC_CAPTURE_LIMIT/)
  await assert.rejects(captureExactNpm(root, 'fixture', '1.0.0', { capture: true, maxTotalBytes: 3, fetcher: async () => new Response('too many bytes') }), /BYTE_LIMIT/)
})

test('unsupported source, incomplete strings and oversized bundles retain unresolved scan coverage', () => {
  assert.ok(scanReferences('entry.py', Buffer.from('import os')).some(r => r.kind === 'unsupported-source-language'))
  assert.ok(scanReferences('large.js', Buffer.alloc(2 * 1024 * 1024 + 1, 32)).some(r => r.kind === 'source-scan-byte-limit'))
  assert.ok(tokensOf('/* never closed').some(r => r.type === 'unsupported'))
  const row = inspectPackage(source({}, { 'main.mjs': 'const input="unterminated' }))
  assert.ok(row.blockers.includes('SOURCE_REFERENCE_UNRESOLVED'))
})

test('report replay rejects removed targets, edited edges, counts, source digests and acceptance claims', () => {
  const actual = { schemaVersion: 1, admitted: [{ behavior: 'NOT_RUN', independentRewritePermission: 'NOT_RUN', manifestSha256: 'a'.repeat(64) }], discovery: [{ recordId: 'DISC-FIXTURE' }], native: [{ domain: 'native-fixture' }], edges: [{ from: 'a', to: 'b' }], counts: { admitted: 1, discoveryRecords: 1, nativeRecords: 1 }, acceptance: 'NOT_RUN' }
  assert.equal(verifyDependencyReport(structuredClone(actual), actual).status, 'BYTES_AND_GRAPH_RECOMPUTED')
  const mutate = fn => { const copy = structuredClone(actual); fn(copy); assert.throws(() => verifyDependencyReport(copy, actual), /RECOMPUTATION_MISMATCH/) }
  mutate(copy => copy.discovery.pop())
  mutate(copy => copy.edges[0].to = 'forged-node')
  mutate(copy => copy.admitted[0].manifestSha256 = 'b'.repeat(64))
  mutate(copy => copy.acceptance = 'PASS')
  mutate(copy => copy.counts.admitted = 0)
  assert.throws(() => verifyDependencyReport({}, { ...actual, edges: [] }), /EMPTY_DOMAIN/)
})
