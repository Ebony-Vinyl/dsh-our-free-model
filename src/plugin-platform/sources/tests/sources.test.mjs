// F07 mechanism fixtures only: no production keys, upstream downloads or business acceptance.
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import net from 'node:net'
import crypto from 'node:crypto'
import { pathToFileURL } from 'node:url'
import { openSources, officialSources, officialTrust, stableStringify } from '../index.mjs'
import { sha256, ID } from '../security.mjs'
import { parseSources } from '../config.mjs'
import { minimalManifest } from '../../../../packages/plugin-sdk/src/vectors.mjs'

const extensionsRoot = path.resolve(import.meta.dirname, '../../../../../ofm-extensions')
const { buildPackage, verifyArtifact } = await import(pathToFileURL(path.join(extensionsRoot, 'scripts/artifact-lib/index.mjs')).href)
const { buildNativeRegistry, nativeRegistrySigningBytes } = await import(pathToFileURL(path.join(extensionsRoot, 'scripts/artifact-lib/native-registry.mjs')).href)
const { stableStringify: signingStringify } = await import(pathToFileURL(path.join(extensionsRoot, 'scripts/sign-registry.mjs')).href)
const checkCode = code => error => { assert.equal(error.code, code); return true }
function write(file, bytes) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, bytes) }
function packageFixture(root, { id = 'fixture-package', version = '1.0.0', marker = 'fixture' } = {}) {
  const sourceDirectory = path.join(root, 'packages', id), artifactsRoot = path.join(root, 'artifacts')
  const resources = { 'main.mjs': `throw new Error('Source metadata must never evaluate ${marker}');\n`, 'ui/index.html': '<p>F07 fixture page</p>\n', 'assets/binary.png': Buffer.from([0, 255, 1, 200]), LICENSE: 'MIT License — F07 fixture only.\n' }
  const manifest = { ...structuredClone(minimalManifest), id, version, files: ['main.mjs', 'ui/index.html', 'assets/binary.png'], contributes: { pages: [{ id: 'fixture-page', title: 'Fixture', entry: 'ui/index.html', rpcMethods: [] }] } }
  for (const [file, bytes] of Object.entries(resources)) write(path.join(sourceDirectory, file), bytes)
  write(path.join(sourceDirectory, 'ofm-plugin.json'), JSON.stringify(manifest))
  write(path.join(sourceDirectory, 'ofm-build.json'), JSON.stringify({ schemaVersion: 1, files: ['ofm-plugin.json', 'ofm-build.json', ...Object.keys(resources)], licenseFiles: ['LICENSE'], noticeFiles: [] }))
  const built = buildPackage({ sourceDirectory, artifactsRoot })
  const document = buildNativeRegistry({ artifactsRoot, outputFile: path.join(root, 'native.json') }).document
  return { built, document, artifactsRoot }
}
async function fixture(t, options = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-f07-fixture-'))
  t.after(() => { const target = path.resolve(root); assert.equal(path.dirname(target), path.resolve(os.tmpdir())); assert.ok(path.basename(target).startsWith('ofm-f07-fixture-')); fs.rmSync(target, { recursive: true, force: true }) })
  const pkg = packageFixture(root, options), keys = crypto.generateKeyPairSync('ed25519')
  const spki = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
  const routes = new Map(), hits = []
  const sign = document => crypto.sign(null, nativeRegistrySigningBytes(document), keys.privateKey).toString('base64')
  const setDocument = (prefix, document, signature = sign(document)) => { routes.set(`/${prefix}/index.json`, Buffer.from(JSON.stringify(document))); routes.set(`/${prefix}/index.sig`, Buffer.from(signature)) }
  setDocument('one', pkg.document); setDocument('two', pkg.document)
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://fixture.invalid'); hits.push(url.pathname)
    const route = routes.get(url.pathname)
    if (typeof route === 'function') { await route(request, response); return }
    if (route !== undefined) { response.end(route); return }
    const match = /^\/(?:one|two)\/artifacts\/(.+)$/.exec(url.pathname)
    if (match) {
      const file = path.resolve(pkg.artifactsRoot, ...match[1].split('/')), relative = path.relative(pkg.artifactsRoot, file)
      if (relative && !relative.startsWith('..') && !path.isAbsolute(relative) && fs.existsSync(file) && fs.statSync(file).isFile()) { response.end(fs.readFileSync(file)); return }
    }
    response.writeHead(404); response.end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  const base = `http://127.0.0.1:${server.address().port}`
  const mirror = prefix => ({ id: `mirror-${prefix}`, indexUrl: `${base}/${prefix}/index.json`, signatureUrl: `${base}/${prefix}/index.sig`, artifactBaseUrl: `${base}/${prefix}/artifacts/`, allowedUrls: [`${base}/${prefix}/`] })
  const source = { id: 'fixture-source', authority: 'fixture-authority', priority: 10, format: 'native', kind: 'url', mirrors: [mirror('one')] }
  const trust = { authorities: [{ id: source.authority, keys: [{ id: 'fixture-key', spki }] }] }, grants = [{ sourceId: source.id, enabled: true }]
  const open = async overrides => { const catalog = await openSources({ directory: path.join(root, 'cache'), sources: [source], trust, grants, network: { proxy: null }, environment: {}, limits: { timeoutMs: 1000 }, ...overrides }); t.after(() => catalog.close()); return catalog }
  return { root, ...pkg, keys, spki, source, trust, grants, open, server, base, mirror, routes, hits, sign, setDocument }
}
async function collect(catalog, resolution, options = {}) { const files = []; for await (const file of catalog.fetchArtifact({ resolution, ...options })) files.push(file); return files }
const codes = result => result.sources.flatMap(source => source.attempts.map(row => row.code))

test('default configuration uses official pinned Ed25519 authority and explicit mirrors without environment bypass', { timeout: 10000 }, () => {
  // The native index leads: it is artifact-bound, so an install is planned
  // against bytes the host verifies per file rather than against one
  // document-level signature. The legacy registry stays as a fallback so a host
  // meeting an un-regenerated repository still resolves a shelf.
  const sources = officialSources()
  assert.equal(sources[0].id, 'official'); assert.equal(sources[0].format, 'native')
  assert.equal(sources[0].mirrors.length, 4)
  assert.equal(sources[0].mirrors[0].indexUrl.endsWith('/native-registry.json'), true)
  assert.equal(sources[0].mirrors[0].signatureUrl.endsWith('/native-registry.sig'), true)
  assert.equal(sources[0].mirrors[0].artifactBaseUrl.endsWith('/artifacts/'), true)
  assert.equal(sources[1].id, 'official-legacy'); assert.equal(sources[1].format, 'legacy')
  assert.equal(sources[1].mirrors[0].indexUrl.endsWith('/registry.json'), true)
  // Every generated mirror id has to survive the host's own parser. Asserting
  // only on the literal object let a mirror id that `parseSources` rejects ship.
  const parsed = parseSources(sources)
  for (const source of parsed) for (const mirror of source.mirrors) assert.match(mirror.id, ID)
  assert.equal(officialTrust().authorities[0].keys[0].spki, 'MCowBQYDK2VwAyEA7jxuBMdejAlGd9EnkxEpqKpAnxT8vr3sdVBFHxssy/U=')
  const value = { z: null, a: [1, { c: true, a: 'Chinese 汉字' }] }
  assert.equal(stableStringify(value), signingStringify(value))
})

test('signed F06 native index resolves exact version and yields complete immutable bytes accepted by the real F06 verifier', { timeout: 15000 }, async t => {
  const h = await fixture(t), catalog = await h.open(), listed = await catalog.list()
  assert.equal(listed.total, 1); assert.equal(listed.items[0].provenance.trust, 'SIGNED_AUTHORITY')
  assert.equal(listed.items[0].qualifiedId, 'fixture-source:fixture-package')
  const resolved = await catalog.resolve({ id: 'fixture-package', version: '1.0.0' }), files = await collect(catalog, resolved)
  assert.equal(resolved.artifactDigest, h.built.digest); assert.ok(files.some(file => file.path === 'files/assets/binary.png'))
  const staging = path.join(h.root, 'staging')
  for (const file of files) { assert.equal(file.bytes.length, file.expectedBytes); assert.equal(sha256(file.bytes), file.sha256); write(path.join(staging, ...file.path.split('/')), file.bytes) }
  assert.equal(verifyArtifact(staging, { expectedDigest: resolved.artifactDigest }).descriptor.digest, h.built.digest)
  assert.ok(files.every(file => file.provenance.sourceId === 'fixture-source'))
  assert.equal(catalog.release(resolved.lockId), true)
  await assert.rejects(collect(catalog, resolved), checkCode('SOURCE_LOCK_INVALID'))
})

test('custom source requires host grant; unknown authority, missing signature and wrong signing key fail closed', { timeout: 15000 }, async t => {
  const h = await fixture(t)
  const denied = await h.open({ grants: [] }); assert.ok(codes(await denied.refresh()).includes('SOURCE_NOT_APPROVED')); assert.equal(h.hits.length, 0)
  const unknown = await h.open({ trust: { authorities: [] } }); assert.ok(codes(await unknown.refresh()).includes('SOURCE_AUTHORITY_UNTRUSTED'))
  h.routes.set('/one/index.sig', Buffer.from(''))
  const unsigned = await h.open(); assert.ok(codes(await unsigned.refresh()).includes('SIGNATURE_REQUIRED'))
  const other = crypto.generateKeyPairSync('ed25519')
  h.routes.set('/one/index.sig', Buffer.from(crypto.sign(null, nativeRegistrySigningBytes(h.document), other.privateKey).toString('base64')))
  const wrong = await h.open(); assert.ok(codes(await wrong.refresh()).includes('SIGNATURE_INVALID'))
})

test('tampering signed index or inconsistent complete descriptor rejects the whole source', { timeout: 10000 }, async t => {
  const h = await fixture(t), tampered = structuredClone(h.document)
  tampered.packages[0].versions[0].license = 'changed'
  h.setDocument('one', tampered, h.sign(h.document))
  assert.ok(codes(await (await h.open()).refresh()).includes('SIGNATURE_INVALID'))
  h.setDocument('one', tampered)
  assert.ok(codes(await (await h.open()).refresh()).includes('INDEX_ARTIFACT_DIGEST_MISMATCH'))
})

test('same-authority mirrors fail over with explicit trace and preserve authority, lock and byte digests', { timeout: 15000 }, async t => {
  const h = await fixture(t); h.source.mirrors.push(h.mirror('two'))
  h.routes.set('/one/index.json', (_request, response) => { response.writeHead(503); response.end() })
  const catalog = await h.open(), resolution = await catalog.resolve({ id: 'fixture-package' })
  assert.equal(resolution.provenance.mirrorId, 'mirror-two')
  assert.ok(codes(catalog.status()).includes('SOURCE_HTTP_503'))
  const descriptor = h.document.packages[0].versions[0].artifactDescriptor.path
  h.routes.set(`/two/artifacts/${descriptor}`, Buffer.from('wrong bytes'))
  const files = await collect(catalog, resolution)
  assert.deepEqual(files[0].provenance.attempts.map(row => row.code), ['ARTIFACT_RESOURCE_DIGEST_MISMATCH', 'OK'])
  assert.equal(files[0].provenance.authority, 'fixture-authority')
})

// A censored mirror accepts the TCP connect and then never sends ServerHello.
// `tls.connect` emits neither 'error' nor 'close' for that, so before this test
// the dial promise stayed pending forever: `readBytes` never returned, the
// per-request timeout only aborted a promise nobody awaited, and one dead
// mirror hung the whole refresh instead of costing one timeout. The reachable
// mirror must still be reached.
test('a mirror that accepts TCP but stalls the TLS handshake costs one timeout, not the refresh', { timeout: 20000 }, async t => {
  const h = await fixture(t)
  // Accept the connection and hold it open: no TLS bytes are ever written.
  const sockets = new Set()
  const stalled = net.createServer(socket => { sockets.add(socket); socket.on('error', () => {}) })
  await new Promise((resolve, reject) => { stalled.once('error', reject); stalled.listen(0, '127.0.0.1', resolve) })
  // Destroy the held sockets explicitly: `server.close` waits for open
  // connections, and the client aborting a stalled handshake does not
  // necessarily reach the peer within the test's lifetime.
  t.after(() => new Promise(resolve => { for (const socket of sockets) socket.destroy(); stalled.close(resolve) }))
  const stalledBase = `https://127.0.0.1:${stalled.address().port}/`
  const catalog = await h.open({
    sources: [{ ...h.source, mirrors: [{ ...h.source.mirrors[0], id: 'mirror-stalled', indexUrl: `${stalledBase}index.json`, signatureUrl: `${stalledBase}index.sig`, artifactBaseUrl: `${stalledBase}artifacts/`, allowedUrls: [stalledBase] }, h.mirror('two')] }],
    limits: { timeoutMs: 300 },
  })
  const started = Date.now()
  const resolution = await catalog.resolve({ id: 'fixture-package' })
  assert.equal(resolution.provenance.mirrorId, 'mirror-two')
  assert.ok(codes(catalog.status()).includes('SOURCE_TIMEOUT'))
  // One 300ms timeout, not an unbounded wait: deliberately loose enough to
  // survive a slow CI host while still failing a hang.
  assert.ok(Date.now() - started < 10000, 'the stalled mirror must not hold the refresh open')
})

test('artifact files are read a window ahead instead of one request after another', { timeout: 20000 }, async t => {
  const h = await fixture(t)
  /* One file per request, and every request waits until the window is as full
     as it will get. A reader that went file by file would only ever hold one
     request open, so `peak` is the whole assertion — and a 1.5s safety release
     keeps the wrong implementation failing loudly instead of hanging. */
  let open = 0, peak = 0, released = false
  const waiters = []
  const release = () => { released = true; for (const done of waiters.splice(0)) done() }
  const safety = setTimeout(release, 1500); safety.unref()
  const server = http.createServer(async (request, response) => {
    const url = new URL(request.url, 'http://fixture.invalid')
    if (url.pathname === '/window/index.json') { response.end(Buffer.from(JSON.stringify(h.document))); return }
    if (url.pathname === '/window/index.sig') { response.end(Buffer.from(h.sign(h.document))); return }
    const match = /^\/window\/artifacts\/(.+)$/.exec(url.pathname)
    if (match !== null) {
      open += 1; peak = Math.max(peak, open)
      await new Promise(done => { if (released) { done(); return } waiters.push(done); if (open >= 4) release() })
      open -= 1
      const file = path.resolve(h.artifactsRoot, ...match[1].split('/')), relative = path.relative(h.artifactsRoot, file)
      if (relative && !relative.startsWith('..') && !path.isAbsolute(relative) && fs.existsSync(file) && fs.statSync(file).isFile()) { response.end(fs.readFileSync(file)); return }
    }
    response.writeHead(404); response.end()
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  t.after(() => new Promise(resolve => { server.closeAllConnections(); server.close(resolve) }))
  const base = `http://127.0.0.1:${server.address().port}`
  const mirror = { id: 'mirror-one', indexUrl: `${base}/window/index.json`, signatureUrl: `${base}/window/index.sig`, artifactBaseUrl: `${base}/window/artifacts/`, allowedUrls: [`${base}/window/`] }
  const catalog = await openSources({ directory: path.join(h.root, 'window-cache'), sources: [{ ...h.source, mirrors: [mirror] }], trust: h.trust, grants: h.grants, network: { proxy: null }, environment: {}, limits: { timeoutMs: 5000 } })
  t.after(() => catalog.close())
  const files = await collect(catalog, await catalog.resolve({ id: 'fixture-package' }))
  clearTimeout(safety)
  const expected = h.document.packages[0].versions[0].artifactDescriptor.files?.length
  assert.ok(files.length > 4, `fixture should describe more than four files, saw ${files.length}`)
  assert.ok(peak >= 4, `artifact reads never overlapped (peak ${peak} of ${files.length}${expected === undefined ? '' : `/${expected}`})`)
})

test('independent source failures are isolated and same package names require source-qualified selection', { timeout: 15000 }, async t => {
  const h = await fixture(t), second = { ...h.source, id: 'other-source', authority: 'other-authority', priority: 50, mirrors: [h.mirror('two')] }
  const dead = { ...h.source, id: 'dead-source', authority: 'dead-authority' }
  const trust = { authorities: [...h.trust.authorities, { id: 'other-authority', keys: [{ id: 'other-key', spki: h.spki }] }] }
  const catalog = await h.open({ sources: [h.source, second, dead], trust, grants: [...h.grants, { sourceId: second.id, enabled: true }, { sourceId: dead.id, enabled: true }] })
  const result = await catalog.list(); assert.equal(result.total, 2); assert.equal(result.items[0].provenance.sourceId, 'other-source')
  assert.ok(codes(result).includes('SOURCE_AUTHORITY_UNTRUSTED'))
  await assert.rejects(catalog.resolve({ id: 'fixture-package' }), checkCode('SOURCE_AMBIGUOUS'))
  assert.equal((await catalog.resolve({ id: 'fixture-package', sourceId: 'fixture-source' })).provenance.authority, 'fixture-authority')
})

test('same-authority duplicates collapse to one listing while conflicting immutable versions quarantine all candidates', { timeout: 15000 }, async t => {
  const h = await fixture(t), second = { ...h.source, id: 'same-authority', priority: 20, mirrors: [h.mirror('two')] }
  const grants = [...h.grants, { sourceId: second.id, enabled: true }]
  const catalog = await h.open({ sources: [h.source, second], grants }), listed = await catalog.list()
  assert.equal(listed.total, 1); assert.equal(listed.items[0].provenance.sourceId, second.id)
  assert.equal((await catalog.list({ sourceId: h.source.id })).items[0].provenance.sourceId, h.source.id)
  const changed = packageFixture(path.join(h.root, 'conflicting'), { marker: 'conflicting authority bytes' }).document
  h.setDocument('two', changed)
  const fresh = await h.open({ sources: [h.source, second], grants, directory: path.join(h.root, 'new-conflict-cache') }), report = await fresh.list()
  assert.equal(report.total, 0); assert.ok(report.sources.every(source => source.state === 'unavailable'))
  assert.equal(report.sources.filter(source => source.attempts.some(row => row.code === 'IMMUTABLE_VERSION_CONFLICT')).length, 2)
})

test('cached signed index and artifact files survive restart and support explicit traceable offline use', { timeout: 15000 }, async t => {
  const h = await fixture(t), catalog = await h.open(), resolution = await catalog.resolve({ id: 'fixture-package' })
  await collect(catalog, resolution); catalog.close()
  h.routes.set('/one/index.json', (_request, response) => { response.writeHead(503); response.end() })
  const restarted = await h.open(), result = await restarted.list({ offline: true })
  assert.equal(result.total, 1); assert.equal(result.sources[0].state, 'stale'); assert.equal(result.items[0].provenance.trust, 'SIGNED_AUTHORITY')
  const restored = await restarted.resolve({ id: 'fixture-package', offline: true })
  assert.ok((await collect(restarted, restored, { offline: true })).length > 1)
  const failure = await restarted.refresh({ force: true }); assert.equal(failure.sources[0].state, 'stale'); assert.ok(codes(failure).includes('SOURCE_HTTP_503'))
})

test('corrupted cached artifact bytes fail offline and are visibly reacquired online under the original lock', { timeout: 15000 }, async t => {
  const h = await fixture(t), catalog = await h.open(), resolution = await catalog.resolve({ id: 'fixture-package' })
  const files = await collect(catalog, resolution), target = path.join(h.root, 'cache/artifacts/fixture-source', resolution.artifactDigest, 'artifact.json')
  write(target, Buffer.alloc(files[0].expectedBytes, 120))
  await assert.rejects(collect(catalog, resolution, { offline: true }), error => { assert.equal(error.code, 'OFFLINE_ARTIFACT_UNAVAILABLE'); assert.equal(error.attempts[0].code, 'ARTIFACT_CACHE_DIGEST_MISMATCH'); return true })
  const repaired = await collect(catalog, resolution)
  assert.deepEqual(repaired[0].provenance.attempts.map(row => row.code), ['ARTIFACT_CACHE_DIGEST_MISMATCH', 'OK'])
  assert.equal(repaired[0].sha256, files[0].sha256)
})

test('cache contents are reauthenticated after restart; host grant and authority/key revocation invalidate existing locks', { timeout: 15000 }, async t => {
  const h = await fixture(t), catalog = await h.open(), resolution = await catalog.resolve({ id: 'fixture-package' })
  catalog.setGrant({ sourceId: 'fixture-source', enabled: false })
  await assert.rejects(collect(catalog, resolution), checkCode('SOURCE_NOT_APPROVED'))
  catalog.setGrant({ sourceId: 'fixture-source', enabled: true }); catalog.revokeTrust('fixture-authority', 'fixture-key')
  await assert.rejects(collect(catalog, resolution), checkCode('SOURCE_AUTHORITY_UNTRUSTED'))
  const file = path.join(h.root, 'cache/indexes/fixture-source.json'), cached = JSON.parse(fs.readFileSync(file))
  cached.document.generatedAt = '2020-01-01T00:00:00.000Z'; write(file, JSON.stringify(cached))
  const reopened = await h.open(), report = await reopened.refresh({ offline: true })
  assert.equal(report.sources[0].state, 'unavailable'); assert.ok(codes(report).includes('CACHE_DIGEST_MISMATCH'))
})

test('cache has explicit freshness/expiry and cannot move across source fingerprints or namespaces', { timeout: 15000 }, async t => {
  const h = await fixture(t); let now = Date.parse(h.document.generatedAt) + 1000
  const clock = () => now, limits = { ttlMs: 10, maxStaleMs: 1000, timeoutMs: 100 }
  const catalog = await h.open({ clock, limits }); assert.equal((await catalog.refresh()).sources[0].state, 'fresh')
  now += 20; assert.equal((await catalog.refresh({ offline: true })).sources[0].state, 'stale')
  now += 1000; const expired = await catalog.refresh({ offline: true }); assert.equal(expired.sources[0].state, 'unavailable'); assert.ok(codes(expired).includes('CACHE_BINDING_INVALID'))
  const moved = await h.open({ sources: [{ ...h.source, priority: 11 }] }); const report = await moved.refresh({ offline: true })
  assert.equal(report.sources[0].state, 'unavailable'); assert.ok(codes(report).includes('CACHE_BINDING_INVALID'))
})

test('revocation between streamed artifact files stops subsequent bytes and forged resolution metadata is rejected', { timeout: 15000 }, async t => {
  const h = await fixture(t), catalog = await h.open(), resolution = await catalog.resolve({ id: 'fixture-package' })
  await assert.rejects(collect(catalog, { ...resolution, artifactDigest: 'a'.repeat(64) }), checkCode('SOURCE_LOCK_INVALID'))
  const stream = catalog.fetchArtifact({ resolution }); assert.equal((await stream.next()).value.path, 'artifact.json')
  catalog.revokeTrust('fixture-authority')
  await assert.rejects(stream.next(), checkCode('SOURCE_TRUST_REVOKED'))
})

test('signed older snapshots and changed bytes at the same identity/version cannot replace the last trusted cache', { timeout: 15000 }, async t => {
  const h = await fixture(t), catalog = await h.open(); await catalog.refresh()
  const old = { ...structuredClone(h.document), generatedAt: '2020-01-01T00:00:00.000Z' }; h.setDocument('one', old)
  assert.ok(codes(await catalog.refresh({ force: true })).includes('INDEX_ROLLBACK_DENIED'))
  const changed = packageFixture(path.join(h.root, 'changed'), { marker: 'different' }).document
  changed.generatedAt = new Date(Date.parse(h.document.generatedAt) + 1000).toISOString(); h.setDocument('one', changed)
  const report = await catalog.refresh({ force: true }); assert.equal(report.sources[0].state, 'stale'); assert.ok(codes(report).includes('IMMUTABLE_VERSION_CONFLICT'))
})

test('withdrawn identities retain signed witnesses across restart and cannot return with changed bytes at the same version', { timeout: 15000 }, async t => {
  const h = await fixture(t), main = { url: `${h.base}/one/legacy.mjs`, size: 1, sha256: sha256('x') }
  const row = id => ({ schemaVersion: 1, id, version: '1.0.0', type: 'channel', name: id, main, license: 'MIT' })
  const original = { schemaVersion: 1, generatedAt: h.document.generatedAt, plugins: [row('fixture-stays'), row('fixture-withdrawn')] }; h.setDocument('one', original)
  const sources = [{ ...h.source, format: 'legacy' }], catalog = await h.open({ sources }); await catalog.refresh()
  const removed = { ...structuredClone(original), generatedAt: new Date(Date.parse(original.generatedAt) + 1000).toISOString(), plugins: [row('fixture-stays')] }; h.setDocument('one', removed)
  assert.equal((await catalog.list({ force: true })).total, 1); catalog.close()
  const cached = JSON.parse(fs.readFileSync(path.join(h.root, 'cache/indexes/fixture-source.json'))); assert.equal(cached.history.length, 1)
  const returned = structuredClone(original); returned.generatedAt = new Date(Date.parse(original.generatedAt) + 2000).toISOString(); returned.plugins[1].main.sha256 = sha256('y'); h.setDocument('one', returned)
  const restarted = await h.open({ sources }), result = await restarted.list({ force: true })
  assert.equal(result.total, 1); assert.ok(codes(result).includes('IMMUTABLE_VERSION_CONFLICT'))
})

test('every redirect is authorized before request; valid same-prefix redirects work and unauthorized resources never receive traffic', { timeout: 15000 }, async t => {
  const h = await fixture(t); let touched = 0
  h.routes.set('/forbidden/index.json', (_request, response) => { touched++; response.end(JSON.stringify(h.document)) })
  h.routes.set('/one/index.json', (_request, response) => { response.writeHead(302, { location: '/forbidden/index.json' }); response.end() })
  const denied = await h.open(); assert.ok(codes(await denied.refresh()).includes('SOURCE_URL_DENIED')); assert.equal(touched, 0)
  h.routes.set('/one/index-copy.json', Buffer.from(JSON.stringify(h.document)))
  h.routes.set('/one/index.json', (_request, response) => { response.writeHead(302, { location: '/one/index-copy.json' }); response.end() })
  const catalog = await h.open(), resolution = await catalog.resolve({ id: 'fixture-package' })
  assert.equal(catalog.status().sources[0].attempts.at(-1).redirects, 1)
  const descriptor = h.document.packages[0].versions[0].artifactDescriptor.path
  h.routes.set(`/one/artifacts/${descriptor}`, (_request, response) => { response.writeHead(302, { location: '/forbidden/file' }); response.end() })
  await assert.rejects(collect(catalog, resolution), error => { assert.equal(error.code, 'ARTIFACT_UNAVAILABLE'); assert.equal(error.attempts[0].code, 'SOURCE_URL_DENIED'); return true })
  assert.equal(touched, 0)
})

test('chunked response limits, index timeouts and user cancellation have finite boundaries', { timeout: 15000 }, async t => {
  const h = await fixture(t)
  h.routes.set('/one/index.json', (_request, response) => { response.writeHead(200); response.write('x'.repeat(256)); response.end() })
  const limited = await h.open({ limits: { maxIndexBytes: 128, timeoutMs: 100 } }); assert.ok(codes(await limited.refresh()).includes('SOURCE_SIZE_LIMIT'))
  h.routes.set('/one/index.json', () => {})
  const timeout = await h.open({ limits: { timeoutMs: 40 } }); assert.ok(codes(await timeout.refresh()).includes('SOURCE_TIMEOUT'))
  const cancellable = await h.open(), controller = new AbortController(), pending = cancellable.refresh({ signal: controller.signal })
  const rejection = assert.rejects(pending, checkCode('CANCELLED')); setTimeout(() => controller.abort(), 20); await rejection
})

test('artifact cancellation and in-flight grant revocation stop delivery before any unverified file is yielded', { timeout: 15000 }, async t => {
  const h = await fixture(t), catalog = await h.open(), resolution = await catalog.resolve({ id: 'fixture-package' })
  const descriptor = h.document.packages[0].versions[0].artifactDescriptor.path
  h.routes.set(`/one/artifacts/${descriptor}`, () => {})
  const controller = new AbortController(), pending = collect(catalog, resolution, { signal: controller.signal }), rejection = assert.rejects(pending, checkCode('CANCELLED'))
  setTimeout(() => controller.abort(), 20); await rejection
  let entered, deliver
  const requested = new Promise(resolve => { entered = resolve }), gate = new Promise(resolve => { deliver = resolve })
  h.routes.set(`/one/artifacts/${descriptor}`, async (_request, response) => { entered(); await gate; response.end(fs.readFileSync(path.join(h.artifactsRoot, ...descriptor.split('/')))) })
  const pendingRevocation = collect(catalog, resolution), rejected = assert.rejects(pendingRevocation, checkCode('SOURCE_NOT_APPROVED'))
  await requested; catalog.setGrant({ sourceId: 'fixture-source', enabled: false }); deliver(); await rejected
})

test('signed legacy adapter keeps all entries and paginates beyond 256 without claiming native compatibility', { timeout: 15000 }, async t => {
  const h = await fixture(t), main = { url: `${h.base}/one/legacy.mjs`, size: 1, sha256: sha256('x') }
  const plugins = Array.from({ length: 301 }, (_, index) => ({ schemaVersion: 1, id: `fixture-${String(index).padStart(3, '0')}`, version: '1.0.0', type: 'channel', name: `Fixture ${index}`, main, license: 'MIT' }))
  plugins.push({ ...plugins[0], id: 'workbuddy', name: 'Excluded identity' })
  const document = { schemaVersion: 1, generatedAt: h.document.generatedAt, plugins }; h.setDocument('one', document)
  const catalog = await h.open({ sources: [{ ...h.source, format: 'legacy' }] }), one = await catalog.list({ limit: 120 }), two = await catalog.list({ limit: 120, cursor: one.nextCursor }), three = await catalog.list({ limit: 120, cursor: two.nextCursor })
  assert.equal(one.total, 301); assert.equal(one.items.length + two.items.length + three.items.length, 301); assert.equal(three.nextCursor, null)
  assert.equal(new Set([...one.items, ...two.items, ...three.items].map(row => row.qualifiedId)).size, 301)
  assert.equal(one.sources[0].excluded[0].decision, 'EXCLUDED')
  const resolved = await catalog.resolve({ id: 'fixture-000' }); assert.equal(resolved.artifactDigest, null); assert.equal(resolved.nativeSupported, false)
  await assert.rejects(collect(catalog, resolved), checkCode('UNSUPPORTED_NATIVE_LEGACY_ADAPTER_REQUIRED'))
})

test('version listing retains prereleases and orders numeric versions semantically', { timeout: 15000 }, async t => {
  const h = await fixture(t)
  packageFixture(h.root, { version: '2.0.0-beta.1' }); packageFixture(h.root, { version: '10.0.0' }); packageFixture(h.root, { version: '2.0.0' })
  const document = buildNativeRegistry({ artifactsRoot: h.artifactsRoot, outputFile: path.join(h.root, 'native.json') }).document; h.setDocument('one', document)
  const catalog = await h.open(), result = await catalog.versions({ id: 'fixture-package' })
  assert.deepEqual(result.items.map(row => row.version), ['10.0.0', '2.0.0', '2.0.0-beta.1', '1.0.0'])
  assert.equal((await catalog.resolve({ id: 'fixture-package' })).version, '10.0.0')
  assert.equal((await catalog.resolve({ id: 'fixture-package', version: '2.0.0-beta.1' })).version, '2.0.0-beta.1')
})

test('stale pagination cursors are rejected after signed catalog content changes rather than silently skipping rows', { timeout: 15000 }, async t => {
  const h = await fixture(t), main = { url: `${h.base}/one/legacy.mjs`, size: 1, sha256: sha256('x') }
  const row = id => ({ schemaVersion: 1, id, version: '1.0.0', type: 'channel', name: id, main, license: 'MIT' })
  const document = { schemaVersion: 1, generatedAt: h.document.generatedAt, plugins: [row('fixture-one'), row('fixture-two')] }; h.setDocument('one', document)
  const catalog = await h.open({ sources: [{ ...h.source, format: 'legacy' }] }), first = await catalog.list({ limit: 1 })
  document.plugins.push(row('fixture-three')); document.generatedAt = new Date(Date.parse(document.generatedAt) + 1000).toISOString(); h.setDocument('one', document)
  await assert.rejects(catalog.list({ limit: 1, cursor: first.nextCursor, force: true }), checkCode('CURSOR_STALE'))
})

test('local development sources require explicit host grants and reject symlink aliases even for matching bytes', { timeout: 15000 }, async t => {
  const h = await fixture(t), localRoot = path.join(h.root, 'local'), index = path.join(localRoot, 'index.json')
  write(index, JSON.stringify(h.document))
  const base = pathToFileURL(localRoot + path.sep).href
  const source = { ...h.source, id: 'local-source', kind: 'local', mirrors: [{ id: 'local-mirror', indexUrl: pathToFileURL(index).href, artifactBaseUrl: pathToFileURL(h.artifactsRoot + path.sep).href, allowedUrls: [base, pathToFileURL(h.artifactsRoot + path.sep).href] }] }
  const denied = await h.open({ sources: [source], grants: [{ sourceId: source.id, enabled: true }], trust: { authorities: [] } })
  assert.ok(codes(await denied.refresh()).includes('SOURCE_AUTHORITY_UNTRUSTED'))
  const catalog = await h.open({ sources: [source], grants: [{ sourceId: source.id, enabled: true, unsignedLocal: true }], trust: { authorities: [] } }), resolved = await catalog.resolve({ id: 'fixture-package' })
  assert.equal(resolved.provenance.trust, 'UNSIGNED_LOCAL_DEVELOPMENT'); assert.ok((await collect(catalog, resolved)).length)
  const original = path.join(h.root, 'local'), moved = path.join(h.root, 'local-copy')
  assert.ok(original.startsWith(h.root + path.sep) && moved.startsWith(h.root + path.sep)); fs.renameSync(original, moved); fs.symlinkSync(moved, original, process.platform === 'win32' ? 'junction' : 'dir')
  const report = await catalog.refresh({ force: true }); assert.ok(codes(report).includes('SYMLINK_DENIED')); assert.equal(report.sources[0].state, 'stale')
})

test('signed local catalogs use ordinary trust and a development grant never bypasses an invalid present signature', { timeout: 15000 }, async t => {
  const h = await fixture(t), index = path.join(h.root, 'signed-local/index.json'), signature = path.join(h.root, 'signed-local/index.sig')
  write(index, JSON.stringify(h.document)); write(signature, h.sign(h.document))
  const source = { ...h.source, id: 'local-source', kind: 'local', mirrors: [{ id: 'local-mirror', indexUrl: pathToFileURL(index).href, signatureUrl: pathToFileURL(signature).href, artifactBaseUrl: pathToFileURL(h.artifactsRoot + path.sep).href, allowedUrls: [pathToFileURL(path.dirname(index) + path.sep).href, pathToFileURL(h.artifactsRoot + path.sep).href] }] }
  const signed = await h.open({ sources: [source], grants: [{ sourceId: source.id, enabled: true }] })
  assert.equal((await signed.resolve({ id: 'fixture-package' })).provenance.trust, 'SIGNED_AUTHORITY')
  write(signature, Buffer.alloc(64).toString('base64'))
  const development = await h.open({ sources: [source], grants: [{ sourceId: source.id, enabled: true, unsignedLocal: true }], directory: path.join(h.root, 'new-local-cache') })
  assert.ok(codes(await development.refresh()).includes('SIGNATURE_INVALID'))
  const remote = await h.open({ trust: { authorities: [] }, grants: [{ sourceId: h.source.id, enabled: true, unsignedLocal: true }] })
  assert.ok(codes(await remote.refresh()).includes('SOURCE_AUTHORITY_UNTRUSTED'))
})

test('source provenance kinds require immutable references and do not execute git, npm or archive code', { timeout: 15000 }, async t => {
  const h = await fixture(t)
  const variants = [
    { kind: 'github', locator: { repository: 'https://github.com/fixture/source', commit: 'a'.repeat(40) } },
    { kind: 'git', locator: { repository: 'https://fixture.invalid/repo.git', commit: 'b'.repeat(40) } },
    { kind: 'npm', locator: { name: '@fixture/package', version: '1.2.3', integrity: 'sha512-' + Buffer.alloc(64).toString('base64') } },
    { kind: 'archive', locator: { url: 'https://fixture.invalid/package.tgz', sha256: 'c'.repeat(64) } },
  ]
  for (const [index, variant] of variants.entries()) {
    const source = { ...h.source, ...variant, id: `variant-${index}` }, catalog = await h.open({ sources: [source], grants: [{ sourceId: source.id, enabled: true }] })
    assert.equal((await catalog.resolve({ id: 'fixture-package' })).provenance.sourceKind, variant.kind)
  }
  await assert.rejects(h.open({ sources: [{ ...h.source, kind: 'git', locator: { repository: 'https://fixture.invalid/repo.git', commit: 'main' } }] }), checkCode('IMMUTABLE_SOURCE_REFERENCE_REQUIRED'))
})

test('unsafe paths, duplicate file identities, forged formats and source URL expansion fail before artifact requests', { timeout: 15000 }, async t => {
  const h = await fixture(t)
  for (const mutate of [
    document => { document.packages[0].versions[0].files[0].path = '../outside' },
    document => { document.packages[0].versions[0].files.push(structuredClone(document.packages[0].versions[0].files[0])) },
    document => { document.format = 'future/9' },
  ]) {
    const document = structuredClone(h.document); mutate(document); h.setDocument('one', document)
    const catalog = await h.open({ directory: path.join(h.root, crypto.randomUUID()) }); assert.equal((await catalog.list()).total, 0)
  }
  await assert.rejects(h.open({ sources: [{ ...h.source, mirrors: [{ ...h.source.mirrors[0], indexUrl: `${h.base}/outside/index.json` }] }] }), checkCode('SOURCE_URL_DENIED'))
  await assert.rejects(h.open({ sources: [{ ...h.source, mirrors: [{ ...h.source.mirrors[0], indexUrl: `http://user:password@127.0.0.1:${new URL(h.base).port}/one/index.json` }] }] }), checkCode('INVALID_SOURCE_URL'))
  await assert.rejects(h.open({ sources: [{ ...h.source, mirrors: [{ ...h.source.mirrors[0], indexUrl: `${h.base}/one/%252e%252e/outside.json` }] }] }), checkCode('INVALID_SOURCE_URL'))
})

test('file counts, per-file bytes, total artifact bytes and descriptor-byte digest mismatches fail at metadata admission', { timeout: 15000 }, async t => {
  const h = await fixture(t)
  for (const limits of [{ maxFiles: 1 }, { maxFileBytes: 8 }, { maxArtifactBytes: 16 }]) {
    const catalog = await h.open({ directory: path.join(h.root, crypto.randomUUID()), limits })
    assert.equal((await catalog.list()).total, 0)
  }
  const changed = structuredClone(h.document); changed.packages[0].versions[0].artifactDescriptor.sha256 = 'a'.repeat(64); h.setDocument('one', changed)
  assert.ok(codes(await (await h.open()).refresh()).includes('INDEX_DESCRIPTOR_MISMATCH'))
})
