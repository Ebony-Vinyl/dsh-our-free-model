/**
 * Regression suite for selectable update transports (official / github /
 * mirror / npm), the npm tarball -> signed manifest reconstruction, resumable
 * staging across a failed source, and the proxy-aware updater fetch.
 *
 * Run: node scripts/update-sources-test.mjs
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { gzipSync } from 'node:zlib'
import {
  DEFAULT_MANIFEST_SOURCES, STABLE_MANIFEST_SOURCES, PluginUpdater, signManifest, parseManifest,
  stageRelease, verifyStaged, normalizeUpdateSource, manifestSourcesFor, parseNpmRelease,
  npmArchiveFiles, resolveNpmRelease,
} from '../src/updater.js'
import { resolveUpdateProxy } from '../src/update-fetch.js'
import { stableMessage } from '../src/update-channel.js'
import { scopedManifest, transformRegistrationFile } from './publish-scoped.mjs'

let failures = 0
const check = (name, body) => {
  try { body(); console.log('  ok  ' + name) }
  catch (error) { failures += 1; console.error('FAIL  ' + name + ' — ' + (error?.message ?? error)) }
}
const checkAsync = async (name, body) => {
  try { await body(); console.log('  ok  ' + name) }
  catch (error) { failures += 1; console.error('FAIL  ' + name + ' — ' + (error?.message ?? error)) }
}

const REPO = 'Ebony-Vinyl/dsh-our-free-model'
const BARE = 'dsh-our-free-model'
const SCOPED = '@ebony-vinyl/dsh-our-free-model'
const OLD = '1.0.0'
const NEW = '2.0.1'
const COMMIT = 'c'.repeat(40)
const TARBALL = `https://registry.npmjs.org/${SCOPED}/-/${BARE}-${NEW}.tgz`
const sha = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519')
const TEST_PUBLIC_KEY = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')

const filesFor = version => ({
  'index.js': `export const v = '${version}'\n`,
  'client.js': `window.__ModuleLoader__.load({\n  id: '${BARE}',\n  factory: () => {}\n})\n`,
  'cordis.patch.yml': `- insert:\n    - id: our-free-model\n      name: '${BARE}'\n`,
  'src/updater.js': `const PACKAGE_NAME = '${BARE}'\n`,
  'package.json': JSON.stringify({ name: BARE, version, private: true, type: 'module', files: ['index.js', 'client.js', 'cordis.patch.yml', 'src/updater.js', 'package.json'] }, null, 2) + '\n',
})
const oldFiles = filesFor(OLD)
const newFiles = filesFor(NEW)
const manifestFor = (files, version = NEW) => {
  const unsigned = {
    version, base: '../', publishedAt: '2026-12-31T00:00:00Z', notes: '',
    files: Object.entries(files).map(([rel, body]) => ({ path: rel, size: Buffer.byteLength(body), sha256: sha(body) })),
  }
  return { ...unsigned, signature: signManifest(parseManifest(unsigned), privateKey) }
}
const newManifest = manifestFor(newFiles)
const stablePointer = (manifest, version, sequence = 1) => {
  const bytes = Buffer.from(JSON.stringify(manifest))
  const pointer = {
    version, tag: `v${version}`, commit: COMMIT,
    manifestSha256: sha(bytes), sequence,
  }
  pointer.signature = crypto.sign(null, stableMessage(pointer), privateKey).toString('base64')
  return pointer
}

function tarArchive(files) {
  const blocks = []
  for (const [name, bytes] of Object.entries(files)) {
    const entry = `package/${name}`
    const header = Buffer.alloc(512)
    const body = Buffer.from(bytes)
    const split = Buffer.byteLength(entry) > 100 ? entry.lastIndexOf('/') : -1
    header.write(entry.slice(split + 1), 0)
    if (split >= 0) header.write(entry.slice(0, split), 345)
    header.write(body.length.toString(8).padStart(11, '0'), 124)
    header.fill(32, 148, 156)
    header.write('0', 156)
    header.write('ustar', 257)
    header.fill(32, 148, 156)
    const sum = header.reduce((total, value) => total + value, 0)
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
    blocks.push(header, body, Buffer.alloc((512 - body.length % 512) % 512))
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}

function scopedPackageFiles(bare) {
  const out = { ...bare }
  out['package.json'] = Buffer.from(JSON.stringify(scopedManifest(JSON.parse(bare['package.json']), SCOPED), null, 2) + '\n')
  for (const rel of ['client.js', 'cordis.patch.yml', 'src/updater.js']) {
    out[rel] = Buffer.from(transformRegistrationFile(rel, bare[rel], BARE, SCOPED), 'utf8')
  }
  return out
}

const archive = tarArchive(scopedPackageFiles(newFiles))
const npmRelease = {
  version: NEW,
  dist: { tarball: TARBALL, integrity: 'sha512-' + crypto.createHash('sha512').update(archive).digest('base64') },
}

function makePkg(files) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-usr-pkg-'))
  for (const [rel, body] of Object.entries(files)) {
    const target = path.join(dir, rel)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, body)
  }
  return dir
}
function makeDataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-usr-data-'))
}

// ── source selection ─────────────────────────────────────────────────────
check('normalizeUpdateSource accepts the five transports and falls back to auto', () => {
  for (const value of ['auto', 'official', 'github', 'mirror', 'npm']) assert.equal(normalizeUpdateSource(value), value)
  for (const value of [undefined, '', 'ftp', 'github ', 42]) assert.equal(normalizeUpdateSource(value), 'auto')
})

check('manifestSourcesFor maps each transport to its pinned sources', () => {
  assert.deepEqual(manifestSourcesFor('auto'), [...DEFAULT_MANIFEST_SOURCES])
  assert.deepEqual(manifestSourcesFor('official'), [`https://api.github.com/repos/${REPO}/releases/latest`])
  assert.deepEqual(manifestSourcesFor('github'), [`https://raw.githubusercontent.com/${REPO}/channels/stable.json`])
  const mirror = manifestSourcesFor('mirror')
  assert.equal(mirror.length, STABLE_MANIFEST_SOURCES.length - 1)
  assert.ok(mirror.every(source => !source.startsWith('https://raw.githubusercontent.com/') && !source.startsWith('https://api.github.com/')))
  assert.deepEqual(mirror, STABLE_MANIFEST_SOURCES.slice(1))
  assert.deepEqual(manifestSourcesFor('npm'), [])
  // Unknown values fall back to the historical automatic order.
  assert.deepEqual(manifestSourcesFor('nonsense'), [...DEFAULT_MANIFEST_SOURCES])
})

// ── npm release transport ────────────────────────────────────────────────
check('parseNpmRelease pins stable versions to an allowed registry tarball', () => {
  const parsed = parseNpmRelease(npmRelease)
  assert.equal(parsed.version, NEW)
  assert.equal(parsed.tarball, TARBALL)
  assert.equal(parsed.integrity, npmRelease.dist.integrity)
  for (const dist of [
    { ...npmRelease.dist, tarball: TARBALL.replace('https://', 'http://') },
    { ...npmRelease.dist, tarball: TARBALL.replace('registry.npmjs.org', 'evil.example') },
    { ...npmRelease.dist, tarball: TARBALL.replace(NEW, '1.0.0') },
    { ...npmRelease.dist, integrity: 'sha256-abc' },
    { ...npmRelease.dist, tarball: `${TARBALL}?x=1` },
  ]) {
    assert.throws(() => parseNpmRelease({ ...npmRelease, dist }), /invalid|integrity|version|path|host/)
  }
  assert.throws(() => parseNpmRelease({ ...npmRelease, version: '2.0.1-rc.1' }), /stable semver/)
})

check('npmArchiveFiles restores the signed bare-package bytes and refuses drift', () => {
  const members = npmArchiveFiles(archive, parseManifest(newManifest))
  for (const [rel, body] of Object.entries(newFiles)) {
    assert.deepEqual(members.get(rel), Buffer.from(body), `${rel} matches the signed bare tree`)
  }
  const tampered = scopedPackageFiles(newFiles)
  tampered['src/updater.js'] = Buffer.from(String(tampered['src/updater.js']).replace("'@ebony-vinyl/dsh-our-free-model'", "'dsh-our-free-model'"))
  assert.throws(() => npmArchiveFiles(tarArchive(tampered), parseManifest(newManifest)), /missing its package identity anchor/)

  const altered = scopedPackageFiles(newFiles)
  altered['index.js'] = Buffer.from(`export const v = 'evil'\n`)
  assert.throws(() => npmArchiveFiles(tarArchive(altered), parseManifest(newManifest)), /does not match the signed release/)

  const missing = scopedPackageFiles(newFiles)
  delete missing['index.js']
  assert.throws(() => npmArchiveFiles(tarArchive(missing), parseManifest(newManifest)), /missing signed file/)
})

await checkAsync('resolveNpmRelease falls back from npmjs to npmmirror', async () => {
  const calls = []
  const fetchImpl = async url => {
    calls.push(String(url))
    if (String(url).startsWith('https://registry.npmjs.org/')) return new Response(null, { status: 503 })
    return Response.json({ version: NEW, dist: { tarball: TARBALL.replace('registry.npmjs.org', 'registry.npmmirror.com'), integrity: npmRelease.dist.integrity } })
  }
  const resolved = await resolveNpmRelease(fetchImpl)
  assert.equal(resolved.version, NEW)
  assert.equal(calls.length, 2)
  assert.ok(calls[1].startsWith('https://registry.npmmirror.com/'))
})

await checkAsync('stageRelease installs the npm tarball only after signature and per-file hash checks', async () => {
  const stage = makeDataDir()
  const calls = []
  try {
    const result = await stageRelease({
      manifest: parseManifest(newManifest), manifestUrl: `https://raw.githubusercontent.com/${REPO}/${COMMIT}/feed/manifest.json`,
      npmRelease, stageDir: stage, fetchImpl: async url => { calls.push(String(url)); return new Response(archive) },
      verifyKey: TEST_PUBLIC_KEY,
    })
    assert.equal(result.files, Object.keys(newFiles).length)
    assert.deepEqual(calls, [TARBALL])
    verifyStaged(stage, parseManifest(newManifest))
    assert.equal(JSON.parse(fs.readFileSync(path.join(stage, 'package.json'), 'utf8')).name, BARE)
  } finally { fs.rmSync(stage, { recursive: true, force: true }) }
})

await checkAsync('stageRelease refuses an npm tarball whose bytes do not match its integrity', async () => {
  const stage = makeDataDir()
  try {
    await assert.rejects(stageRelease({
      manifest: parseManifest(newManifest), manifestUrl: `https://raw.githubusercontent.com/${REPO}/${COMMIT}/feed/manifest.json`,
      npmRelease, stageDir: stage, fetchImpl: async () => new Response(Buffer.concat([archive, Buffer.from('x')])),
      verifyKey: TEST_PUBLIC_KEY,
    }), /integrity mismatch/)
  } finally { fs.rmSync(stage, { recursive: true, force: true }) }
})

await checkAsync('PluginUpdater with updateSource npm resolves metadata, signed manifest and tarball end to end', async () => {
  const pkg = makePkg(oldFiles)
  const data = makeDataDir()
  const pointer = stablePointer(newManifest, NEW)
  const calls = []
  const fetchImpl = async (url, opts) => {
    const target = String(url)
    calls.push(target)
    if (target === `https://registry.npmjs.org/${SCOPED}/latest`) return Response.json(npmRelease)
    if (target === `https://raw.githubusercontent.com/${REPO}/channels/stable.json`) return Response.json(pointer)
    if (target === `https://raw.githubusercontent.com/${REPO}/${COMMIT}/feed/manifest.json`) return Response.json(newManifest)
    if (target === TARBALL) return new Response(archive)
    return new Response(null, { status: 404 })
  }
  try {
    const updater = new PluginUpdater({
      pkgDir: pkg, dataDir: data, settings: () => ({ updateSource: 'npm' }),
      fetchImpl, manifestPublicKey: TEST_PUBLIC_KEY,
    })
    const checked = await updater.check()
    assert.equal(checked.available, true)
    assert.equal(checked.latest, NEW)
    const applied = await updater.apply({ activate: async () => ({ ok: true, version: NEW }) })
    assert.equal(applied.version, NEW)
    assert.equal(JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8')).name, BARE)
    assert.equal(fs.readFileSync(path.join(pkg, 'client.js'), 'utf8'), newFiles['client.js'])
    assert.equal(fs.readFileSync(path.join(pkg, 'index.js'), 'utf8'), newFiles['index.js'])
    assert.ok(calls.every(call => !call.includes('api.github.com') && !call.includes('github.com/') ), 'npm transport never touches GitHub')
  } finally {
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

// ── resumable staging across a failed source ─────────────────────────────
await checkAsync('verified files stay staged after a source fails and the next source fetches only the rest', async () => {
  const stage = makeDataDir()
  const manifest = parseManifest(newManifest)
  const cdnManifest = `https://cdn.jsdelivr.net/gh/${REPO}@${COMMIT}/feed/manifest.json`
  const rawManifest = `https://raw.githubusercontent.com/${REPO}/${COMMIT}/feed/manifest.json`
  const rels = Object.keys(newFiles)
  const failing = rels[rels.length - 1]
  try {
    const first = async url => {
      const target = String(url)
      if (!target.startsWith(`https://cdn.jsdelivr.net/gh/${REPO}@${COMMIT}/`)) throw new Error('unexpected first-source URL ' + target)
      const rel = new URL(target).pathname.split(`@${COMMIT}/`)[1]
      if (rel === failing) return new Response(null, { status: 403 })
      return new Response(newFiles[rel])
    }
    await assert.rejects(stageRelease({ manifest, manifestUrl: cdnManifest, stageDir: stage, fetchImpl: first, verifyKey: TEST_PUBLIC_KEY }), /HTTP 403/)
    const kept = rels.filter(rel => fs.existsSync(path.join(stage, ...rel.split('/'))))
    assert.ok(kept.length >= 1 && !kept.includes(failing), 'verified files, but not the refused one, stay staged')
    let fetched = []
    const second = async url => {
      const target = String(url)
      fetched.push(target)
      assert.ok(target.startsWith(`https://raw.githubusercontent.com/${REPO}/${COMMIT}/`), 'second source uses raw only')
      const rel = new URL(target).pathname.split(`/${COMMIT}/`)[1]
      return new Response(newFiles[rel])
    }
    const resumed = await stageRelease({ manifest, manifestUrl: rawManifest, stageDir: stage, fetchImpl: second, verifyKey: TEST_PUBLIC_KEY })
    assert.equal(resumed.files, rels.length)
    assert.equal(fetched.length, rels.length - kept.length, 'only the missing files were fetched')
    verifyStaged(stage, manifest)
    const again = await stageRelease({ manifest, manifestUrl: rawManifest, stageDir: stage, fetchImpl: () => { throw new Error('must not fetch a complete stage') }, verifyKey: TEST_PUBLIC_KEY })
    assert.equal(again.reused, true)
  } finally { fs.rmSync(stage, { recursive: true, force: true }) }
})

// ── proxy-aware update fetch ─────────────────────────────────────────────
await checkAsync('resolveUpdateProxy honors environment proxy, NO_PROXY and Windows system proxy', async () => {
  const target = new URL('https://github.com/Ebony-Vinyl/dsh-our-free-model')
  const fromEnv = await resolveUpdateProxy(target, { env: { HTTPS_PROXY: 'http://127.0.0.1:7890' }, platform: 'linux' })
  assert.equal(fromEnv.href, 'http://127.0.0.1:7890/')
  const excluded = await resolveUpdateProxy(target, { env: { HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: 'github.com' }, platform: 'linux' })
  assert.equal(excluded, null)
  const none = await resolveUpdateProxy(target, { env: {}, platform: 'linux' })
  assert.equal(none, null)
  // Unbracketed IPv6 entries are addresses, not host:port. They used to be
  // parsed as host ":" on port 1 and silently left the proxy in the path.
  const loopback = new URL('https://[::1]/update.json')
  for (const entry of ['::1', '[::1]', '[::1]:443', '0:0:0:0:0:0:0:1', 'github.com,::1']) {
    const bypassed = await resolveUpdateProxy(loopback, { env: { HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: entry }, platform: 'linux' })
    assert.equal(bypassed, null, `NO_PROXY=${entry}`)
  }
  const otherPort = await resolveUpdateProxy(loopback, { env: { HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: '[::1]:80' }, platform: 'linux' })
  assert.equal(otherPort.href, 'http://127.0.0.1:7890/')
  const malformed = await resolveUpdateProxy(loopback, { env: { HTTPS_PROXY: 'http://127.0.0.1:7890', NO_PROXY: '[::1' }, platform: 'linux' })
  assert.equal(malformed.href, 'http://127.0.0.1:7890/')
  await assert.rejects(resolveUpdateProxy(target, { env: { HTTPS_PROXY: 'socks4://127.0.0.1:1' }, platform: 'linux' }), { code: 'UPDATE_PROXY_INVALID' })

  const windows = async () => ({ server: '127.0.0.1:7890', bypass: '<local>;*.internal' })
  const viaSystem = await resolveUpdateProxy(new URL('https://raw.githubusercontent.com/x/y'), { env: {}, platform: 'win32', readWindows: windows })
  assert.equal(viaSystem.href, 'http://127.0.0.1:7890/')
  const local = await resolveUpdateProxy(new URL('http://localhost:18900/x'), { env: {}, platform: 'win32', readWindows: windows })
  assert.equal(local, null)
  const perProtocol = await resolveUpdateProxy(new URL('https://github.com/x'), {
    env: {}, platform: 'win32',
    readWindows: async () => ({ server: 'http=127.0.0.1:1111;https=127.0.0.1:2222', bypass: '' }),
  })
  assert.equal(perProtocol.href, 'http://127.0.0.1:2222/')
})

if (failures === 0) console.log('update-sources-test: OK')
else { console.error(`update-sources-test: ${failures} failure(s)`); process.exit(1) }
