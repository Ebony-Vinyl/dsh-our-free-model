/**
 * End-to-end tests for the in-app upgrader, against a local HTTP server that
 * stands in for the repository.
 *
 * Covers: version comparison, manifest validation, download + SHA-256 staging,
 * staged verification, backup/restore, the install swap (including cleanup of
 * dropped files and Windows-safe rename), history, and the failure paths — a
 * corrupted download must leave the installed package untouched.
 *
 * Run: node scripts/updater-test.mjs
 */
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import crypto from 'node:crypto'
import { gzipSync } from 'node:zlib'
import assert from 'node:assert/strict'
import { parseVersion, compareVersions, parseManifest, fileUrlOf, downloadManifest, parseUploadPackRefs, PluginUpdater, stageRelease, verifyStaged, listPackageFiles, backupPackage, restoreBackup, installStaged, verifyInstalled, isPackageManagerOwned, profileDirOf, signManifest, verifyManifestSignature, stableStringify, DEFAULT_MANIFEST_SOURCES, PINNED_MANIFEST_PUBLIC_KEY, STAGE_RETENTION_MS, packageUsesHardLinks, installationIsManaged } from '../src/updater.js'
import { entryUrlOf, packageUrlOf, selfReload } from '../src/reload.js'
import { stageTimeoutFor } from '../src/updater.js'
import { stableMessage } from '../src/update-channel.js'
const CONTROLLED_DEFAULTS = ['http://127.0.0.1:1/never.json']

let failures = 0
const check = (name, fn) => {
  try { fn(); console.log(`  ok  ${name}`) }
  catch (error) { failures += 1; console.error(`FAIL  ${name} — ${error.message}`) }
}
const checkAsync = async (name, fn) => {
  try { await fn(); console.log(`  ok  ${name}`) }
  catch (error) { failures += 1; console.error(`FAIL  ${name} — ${error.message}`) }
}

check('download deadlines scale with bytes and remain bounded', () => {
  assert.equal(stageTimeoutFor(0, 30000), 30000)
  assert.equal(stageTimeoutFor(1024, 30000), 30000)
  assert.ok(stageTimeoutFor(4 * 1024 * 1024, 30000) > 30000)
  assert.equal(stageTimeoutFor(1024 ** 3, 30000), 600000)
  assert.equal(stageTimeoutFor(1, Infinity), 30000)
  assert.equal(stageTimeoutFor(1, 9999999), 600000)
})

await checkAsync('a slow large download honors its size budget and verifies every byte', async () => {
  const body = Buffer.alloc(128 * 1024, 7)
  const pkg = Buffer.from(JSON.stringify({ name: 'dsh-our-free-model', version: '9.9.9' }))
  const files = [['package.json', pkg], ['src/engine-parts/test.part', body]].map(([path, bytes]) => ({
    path, size: bytes.length, sha256: crypto.createHash('sha256').update(bytes).digest('hex'),
  }))
  const stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-sized-download-'))
  let aborted = false
  const fetchImpl = async (url, { signal }) => {
    if (new URL(url).pathname.endsWith('/package.json')) return new Response(pkg)
    return new Promise((resolve, reject) => {
      const stop = () => { aborted = true; clearTimeout(timer); reject(signal.reason) }
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', stop)
        resolve(new Response(body))
      }, 80)
      signal.addEventListener('abort', stop, { once: true })
      if (signal.aborted) stop()
    })
  }
  try {
    await stageRelease({ manifest: { files, base: '../' }, manifestUrl: 'https://fixture.invalid/feed/manifest.json', stageDir, fetchImpl, timeoutMs: 20 })
    assert.equal(aborted, false, 'the old flat 20ms deadline must not cancel the large file')
    assert.deepEqual(fs.readFileSync(path.join(stageDir, 'src/engine-parts/test.part')), body)
  } finally { fs.rmSync(stageDir, { recursive: true, force: true }) }
})
const sha = body => crypto.createHash('sha256').update(body).digest('hex')

// ── version comparison ───────────────────────────────────────────────────────
check('parseVersion accepts semver and pre-release', () => {
  assert.deepEqual(parseVersion('1.2.3'), { major: 1, minor: 2, patch: 3, pre: null })
  assert.deepEqual(parseVersion('1.2.3-rc.1'), { major: 1, minor: 2, patch: 3, pre: ['rc', '1'] })
  assert.deepEqual(parseVersion('1.2.3-alpha-1'), { major: 1, minor: 2, patch: 3, pre: ['alpha-1'] })
  assert.deepEqual(parseVersion('1.2.3-canary-x.2'), { major: 1, minor: 2, patch: 3, pre: ['canary-x', '2'] })
  assert.deepEqual(parseVersion('1.2.3+build.7'), { major: 1, minor: 2, patch: 3, pre: null }, 'build metadata parses and carries no precedence')
  assert.deepEqual(parseVersion('1.2.3-rc.1+sha.abc'), { major: 1, minor: 2, patch: 3, pre: ['rc', '1'] })
  assert.equal(parseVersion('1.2.3+'), null, 'an empty build field is still malformed')
  assert.equal(parseVersion('1.2'), null)
  assert.equal(parseVersion('banana'), null)
})
check('compareVersions ordering', () => {
  assert.equal(compareVersions('1.0.0', '1.0.0'), 0)
  assert.equal(compareVersions('1.2.3', '1.2.3'), 0)
  assert.equal(compareVersions('1.0.0-alpha', '1.0.0'), -1)
  assert.equal(compareVersions('1.0.0', '1.0.0-beta'), 1)
  assert.equal(compareVersions('1.1.0', '1.0.9'), 1)
  assert.equal(compareVersions('1.0.0-rc.1', '1.0.0'), -1)
  assert.equal(compareVersions('1.0.0-rc.2', '1.0.0-rc.1'), 1)
  assert.equal(compareVersions('1.0.0-rc.2', '1.0.0-rc.10'), -1, 'numeric pre parts compare numerically')
  assert.equal(compareVersions('1.0.0-rc-1', '1.0.0'), -1, 'hyphenated pre still sorts before its release')
  assert.equal(compareVersions('1.0.0-alpha-1', '1.0.0-alpha-2'), -1)
  assert.equal(compareVersions('2.0.0', '1.9.9'), 1)
  assert.equal(compareVersions('1.2.3+7', '1.2.3'), 0, 'build metadata does not order versions')
  assert.equal(compareVersions('1.2.3+1', '1.2.3+2'), 0, 'two builds of one version are one version')
  assert.equal(compareVersions('1.2.3-rc.1+a', '1.2.3'), -1, 'a pre-release still sorts before its release')
})
check('build-manifest downgrade guard uses semver precedence in a read-only CLI fixture', () => {
  const sourceRoot = fileURLToPath(new URL('..', import.meta.url))
  const temporaryRoot = fs.realpathSync(os.tmpdir())
  const root = fs.mkdtempSync(path.join(temporaryRoot, 'ofm-build-manifest-'))
  const writeJson = (relativePath, value) => {
    const target = path.join(root, relativePath)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, `${JSON.stringify(value)}\n`)
  }
  try {
    for (const relativePath of [
      'scripts/build-manifest.mjs',
      'scripts/lib/published-bytes.mjs',
      'src/updater.js',
      'src/update-fetch.js',
      'src/update-channel-sources.mjs',
      'src/magpie-legacy.js',
      'src/update-channel.js',
      'src/upgrade-files.js',
      'src/safe-remove.mjs',
      'src/response-body.js',
      'src/canonical-json.js',
      'src/semver.js',
      'src/open-external.js',
    ]) {
      const target = path.join(root, relativePath)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.copyFileSync(path.join(sourceRoot, relativePath), target)
    }

    const run = (previousVersion, currentVersion, args = []) => {
      writeJson('package.json', { version: currentVersion, type: 'module', files: [] })
      writeJson('packages/desktop/package.json', { version: currentVersion })
      writeJson('packages/desktop/src-tauri/tauri.conf.json', { version: currentVersion })
      writeJson('packages/standalone/package.json', { version: currentVersion })
      writeJson('packages/standalone/package-lock.json', {
        version: currentVersion,
        packages: { '': { version: currentVersion } },
      })
      fs.writeFileSync(path.join(root, 'packages/desktop/src-tauri/Cargo.toml'), `version = "${currentVersion}"\n`)
      fs.writeFileSync(path.join(root, 'packages/desktop/src-tauri/Cargo.lock'), `[[package]]\nname = "ofm-desktop"\nversion = "${currentVersion}"\n`)
      writeJson('feed/manifest.json', { version: previousVersion })
      const manifestPath = path.join(root, 'feed/manifest.json')
      const before = fs.readFileSync(manifestPath, 'utf8')
      const result = spawnSync(process.execPath, [path.join(root, 'scripts/build-manifest.mjs'), '--check', ...args], {
        cwd: root,
        encoding: 'utf8',
        env: { SystemRoot: process.env.SystemRoot },
      })
      assert.equal(result.error, undefined, result.error?.message)
      assert.equal(result.status, 1, 'the incomplete fixture must fail the downgrade guard or drift check')
      assert.equal(fs.readFileSync(manifestPath, 'utf8'), before, '--check leaves the manifest untouched')
      assert.equal(fs.existsSync(path.join(root, 'catalog/integrity.json')), false, '--check creates no integrity record')
      return `${result.stdout ?? ''}${result.stderr ?? ''}`
    }

    for (const [previousVersion, currentVersion] of [
      ['1.0.0', '1.0.0-beta'],
      ['1.1.0', '1.0.9'],
    ]) {
      const output = run(previousVersion, currentVersion)
      assert.ok(output.includes(`refusing to downgrade the manifest from ${previousVersion} to ${currentVersion}`), output)
      assert.doesNotMatch(output, /the committed digests do not describe the files on disk/)
    }

    for (const [previousVersion, currentVersion] of [
      ['1.0.0-alpha', '1.0.0'],
      ['1.0.0-rc.1', '1.0.0-rc.2'],
      ['1.0.0', '1.0.1'],
      ['1.9.0', '1.10.0'],
      ['1.2.3', '1.2.3'],
    ]) {
      const output = run(previousVersion, currentVersion)
      assert.match(output, /the committed digests do not describe the files on disk/)
      assert.doesNotMatch(output, /refusing to downgrade/)
    }

    const forcedDowngrade = run('1.1.0', '1.0.9', ['--force'])
    assert.match(forcedDowngrade, /the committed digests do not describe the files on disk/)
    assert.doesNotMatch(forcedDowngrade, /refusing to downgrade/)
  } finally {
    assert.equal(path.dirname(path.resolve(root)), temporaryRoot)
    fs.rmSync(root, { recursive: true, force: true })
  }
})
await checkAsync('package-manager hard links are treated as managed installations', async () => {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-hardlink-'))
  try {
    const store = path.join(directory, 'store.js')
    const packageDir = path.join(directory, 'node_modules', 'dsh-our-free-model')
    fs.mkdirSync(packageDir, { recursive: true })
    fs.writeFileSync(store, 'shared package bytes')
    for (const rel of ['package.json', 'index.js', 'client.js']) fs.linkSync(store, path.join(packageDir, rel))
    assert.equal(packageUsesHardLinks(packageDir), true)
    assert.equal(installationIsManaged(packageDir), true)
    const copied = path.join(directory, 'copied')
    fs.mkdirSync(copied)
    for (const rel of ['package.json', 'index.js', 'client.js']) fs.copyFileSync(store, path.join(copied, rel))
    assert.equal(packageUsesHardLinks(copied), false)
    assert.equal(installationIsManaged(copied), false)
  } finally { fs.rmSync(directory, { recursive: true, force: true }) }
})

// ── manifest validation ──────────────────────────────────────────────────────
const manifestOf = overrides => ({
  version: '1.1.0', base: '../', files: [
    { path: 'index.js', sha256: 'a'.repeat(64), size: 10 },
    { path: 'package.json', sha256: 'b'.repeat(64), size: 10 },
  ], ...overrides,
})
check('manifest requires package.json', () => {
  assert.throws(() => parseManifest(manifestOf({ files: [{ path: 'index.js', sha256: 'a'.repeat(64), size: 1 }] })), /package\.json/)
})
check('manifest rejects path escapes and duplicates', () => {
  assert.throws(() => parseManifest(manifestOf({ files: [{ path: '../escape.js', sha256: 'a'.repeat(64), size: 1 }] })))
  assert.throws(() => parseManifest(manifestOf({ files: [{ path: '/abs.js', sha256: 'a'.repeat(64), size: 1 }] })))
  assert.throws(() => parseManifest(manifestOf({ files: [{ path: 'index.js', sha256: 'a'.repeat(64), size: 1 }, { path: 'index.js', sha256: 'b'.repeat(64), size: 1 }] })))
})
check('manifest rejects missing or malformed hashes', () => {
  assert.throws(() => parseManifest(manifestOf({ files: [{ path: 'index.js', sha256: 'nope', size: 1 }] })))
  assert.throws(() => parseManifest(manifestOf({ files: [{ path: 'index.js', sha256: 'a'.repeat(64), size: -5 }] })))
})
check('signed engine packages fit without raising the ordinary file size limit', () => {
  const engine = { path: 'vendor/magpie/bin/magpie-win32-x64.exe', sha256: 'c'.repeat(64), size: 68 * 1024 * 1024 }
  const files = [...manifestOf().files, engine,
    ...Array.from({ length: 87 }, (_, i) => ({ path: `src/part-${i}.js`, sha256: 'd'.repeat(64), size: 20 }))]
  assert.equal(parseManifest(manifestOf({ files })).files.length, 90)
  for (const path of ['src/oversize.js', 'vendor/magpie/bin/other.exe', 'vendor/magpie/bin/magpie-win32-x64.exe.js']) {
    assert.throws(() => parseManifest(manifestOf({ files: [...manifestOf().files, { ...engine, path }] })), /size/)
  }
  assert.throws(() => parseManifest(manifestOf({ files: [...manifestOf().files, { ...engine, size: 128 * 1024 * 1024 + 1 }] })), /size/)
  const tooMany = [...files, ...Array.from({ length: 423 }, (_, i) => ({ path: `src/extra-${i}.js`, sha256: 'e'.repeat(64), size: 10 }))]
  assert.throws(() => parseManifest(manifestOf({ files: tooMany })), /cap/)
})
check('manifest base must stay manifest-relative (issue #19)', () => {
  for (const base of ['https://evil.example/', '//evil.example/', '/abs', 'C:\escape']) {
    assert.throws(() => parseManifest(manifestOf({ base })), /relative/, `base "${base}" must be refused`)
  }
  assert.equal(parseManifest(manifestOf({ base: '../' })).base, '../')
  assert.equal(parseManifest(manifestOf({ base: undefined })).base, '../', 'absent base falls back to ../')
  assert.equal(parseManifest(manifestOf({ base: '' })).base, '../')
  assert.equal(parseManifest(manifestOf({ base: 'bootstrap/' })).base, 'bootstrap/')
  for (const base of ['../releases/v2', '.', '../?v=/', '../#v=/']) {
    assert.throws(() => parseManifest(manifestOf({ base })), /manifest base/)
  }
})
check('minSupported is optional and must use the updater version format', () => {
  assert.equal('minSupported' in parseManifest(manifestOf()), false)
  for (const minSupported of ['2.9 or later', 2, '', null]) {
    assert.throws(() => parseManifest(manifestOf({ minSupported })), /minSupported/)
  }
  const minSupported = '2.9.0-rc.1+build'
  assert.equal(parseManifest(manifestOf({ minSupported })).minSupported, minSupported)
})
check('fileUrlOf joins base and encodes segments', () => {
  const url = fileUrlOf('https://raw.example/main/feed/manifest.json', parseManifest(manifestOf()), 'src/adapter.js')
  assert.equal(url, 'https://raw.example/main/src/adapter.js')
})

// ── the fake repository ──────────────────────────────────────────────────────
const OLD = '1.0.0'
const NEW = '1.1.0'
const oldFiles = { 'index.js': "export const v = '1.0.0'\n", 'package.json': JSON.stringify({ name: 'fake', version: OLD, files: ['index.js', 'client.js', 'package.json', 'packages/local-hub'] }), 'client.js': '// old client\n' }
const newFiles = { 'index.js': "export const v = '1.1.0'\n", 'package.json': JSON.stringify({ name: 'fake', version: NEW, files: ['index.js', 'client.js', 'package.json', 'src/new-deep.js', 'packages/local-hub'] }), 'client.js': '// new client\n', 'src/new-deep.js': 'export const deep = true\n' }

function serveFrom(files) {
  // Keys are repo-root-relative ("index.js"); the manifest resolves
  // <base>/index.js against /repo/feed/manifest.json -> /repo/index.js.
  const stripped = {}
  for (const [key, body] of Object.entries(files)) stripped[key.replace(/^repo\//, '')] = body
  return http.createServer((req, res) => {
    res.setHeader('connection', 'close')
    const rel = decodeURIComponent(new URL(req.url, 'http://localhost').pathname.replace(/^\/repo\//, ''))
    const body = stripped[rel]
    if (body === undefined) { res.writeHead(404); res.end(); return }
    res.writeHead(200, { 'content-type': 'application/octet-stream' })
    res.end(body)
  })
}
// Issue #19: the upgrader now refuses manifests it cannot attribute to the
// release key, so every fixture is signed with a throwaway keypair handed to
// the updater in place of the pinned public one.
const { publicKey: testPublicKey, privateKey: testPrivateKey } = crypto.generateKeyPairSync('ed25519')
const TEST_PUBLIC_KEY = testPublicKey.export({ type: 'spki', format: 'der' }).toString('base64')
const manifestFor = (files, version = NEW) => {
  const unsigned = {
    version, base: '../', publishedAt: '2026-09-25T00:00:00Z', notes: '<p>fresh</p>',
    files: Object.entries(files).map(([rel, body]) => ({ path: rel, size: Buffer.byteLength(body), sha256: sha(body) })),
  }
  // Sign over the exact shape the verifier reconstructs (parseManifest's output).
  return { ...unsigned, signature: signManifest(parseManifest(unsigned), testPrivateKey) }
}
const newManifest = manifestFor(newFiles)
const corruptManifest = manifestFor(newFiles)

const { publicKey: stablePublicKey, privateKey: stablePrivateKey } = crypto.generateKeyPairSync('ed25519')
const STABLE_PUBLIC_KEY = stablePublicKey.export({ type: 'spki', format: 'der' }).toString('base64')
const stableSignedManifest = () => { const unsigned = { version: NEW, base: '../', publishedAt: '2026-09-25T00:00:00Z', notes: '<p>fresh</p>', files: newManifest.files }
  return { ...unsigned, signature: signManifest(parseManifest(unsigned), stablePrivateKey) } }
const stableSigned = stableSignedManifest()
const stablePointer = () => {
  const pointer = {
    version: NEW, tag: releaseTag, commit: SNAPSHOT,
    manifestSha256: crypto.createHash('sha256').update(JSON.stringify(stableSigned)).digest('hex'),
    sequence: 1,
  }
  pointer.signature = crypto.sign(null, stableMessage(pointer), stablePrivateKey).toString('base64')
  return pointer
}

// Issue #120: emulate GitHub/CDN URLs through an entirely offline fetch seam.
// The mutable ref can move or serve stale bytes; only a resolved SHA is stable.
const SNAPSHOT = 'a'.repeat(40)
const NEXT_SNAPSHOT = 'b'.repeat(40)
const REPOSITORY = 'Ebony-Vinyl/dsh-our-free-model'
const rawSource = `https://raw.githubusercontent.com/${REPOSITORY}/main/feed/manifest.json`
const cdnSource = `https://cdn.jsdelivr.net/gh/${REPOSITORY}@main/feed/manifest.json`
const gcoreSource = `https://gcore.jsdelivr.net/gh/${REPOSITORY}@main/feed/manifest.json`
const resolverUrl = `https://api.github.com/repos/${REPOSITORY}/commits/main`
const releaseLatestUrl = `https://api.github.com/repos/${REPOSITORY}/releases/latest`
const releaseTag = 'v1.1.0'
const releaseTagResolverUrl = `https://api.github.com/repos/${REPOSITORY}/commits/${releaseTag}`
const contentsPrefix = `https://api.github.com/repos/${REPOSITORY}/contents/`
const contentsSnapshot = `${contentsPrefix}feed/manifest.json?ref=${SNAPSHOT}`
const releaseArchiveName = `dsh-our-free-model-${NEW}.tgz`
const releaseDownloadUrl = `https://github.com/${REPOSITORY}/releases/download/${releaseTag}/${releaseArchiveName}`
const releaseAssetUrl = `https://api.github.com/repos/${REPOSITORY}/releases/assets/42`
const rawSnapshot = rawSource.replace('/main/', `/${SNAPSHOT}/`)
const cdnSnapshot = cdnSource.replace('@main/', `@${SNAPSHOT}/`)
const gcoreSnapshot = gcoreSource.replace('@main/', `@${SNAPSHOT}/`)

check('default sources only use GitHub Releases and the signed main feed with one CDN fallback', () => {
  assert.deepEqual(DEFAULT_MANIFEST_SOURCES, [
    releaseLatestUrl,
    `https://raw.githubusercontent.com/${REPOSITORY}/channels/stable.json`,
    `https://cdn.jsdelivr.net/gh/${REPOSITORY}@channels/stable.json`,
    `https://gcore.jsdelivr.net/gh/${REPOSITORY}@channels/stable.json`,
    `https://gh-proxy.com/https://raw.githubusercontent.com/${REPOSITORY}/channels/stable.json`,
    `https://v4.gh-proxy.org/https://raw.githubusercontent.com/${REPOSITORY}/channels/stable.json`,
  ])
})

function snapshotFetch({ source = rawSnapshot, resolver = { sha: SNAPSHOT }, resolverStatus = 200, manifest = newManifest, files = newFiles } = {}) {
  const calls = []
  const fetchImpl = async (url, options) => {
    const parsed = new URL(url)
    parsed.search = ''
    const clean = parsed.href
    calls.push({ url: clean, options })
    if (clean === resolverUrl) return new Response(JSON.stringify(resolver), { status: resolverStatus })
    if (clean === source) return new Response(JSON.stringify(manifest))
    const prefix = new URL('../', source).href
    if (clean.startsWith(prefix)) {
      const body = files[decodeURIComponent(clean.slice(prefix.length))]
      if (body !== undefined) return new Response(body)
    }
    return new Response('not found', { status: 404 })
  }
  return { fetchImpl, calls }
}

await checkAsync('latest stable Release resolves a signed feed at its immutable tag', async () => {
  const calls = []
  const fetchImpl = async (url, options) => {
    const target = String(url)
    calls.push({ url: target, options })
    if (target === releaseLatestUrl) return new Response(JSON.stringify({ tag_name: releaseTag, draft: false, prerelease: false }))
    if (target === releaseTagResolverUrl) return new Response(JSON.stringify({ sha: SNAPSHOT }))
    if (target === contentsSnapshot) return new Response(JSON.stringify(newManifest))
    return new Response(null, { status: 404 })
  }
  const selected = await downloadManifest(DEFAULT_MANIFEST_SOURCES, { fetchImpl, verifyKey: TEST_PUBLIC_KEY })
  assert.equal(selected.manifest.version, '1.1.0')
  assert.equal(selected.releaseTag, releaseTag)
  assert.equal(selected.source, contentsSnapshot)
  assert.deepEqual(calls.map(call => call.url), [releaseLatestUrl, releaseTagResolverUrl, contentsSnapshot])
  assert.equal(calls[2].options.headers.accept, 'application/vnd.github.raw+json')
  assert.equal(calls[2].options.redirect, 'error')
  assert.equal(fileUrlOf(selected.source, selected.manifest, 'index.js'), fileUrlOf(rawSnapshot, selected.manifest, 'index.js'))
  assert.equal(calls[0].options.redirect, 'error')
  assert.equal(calls[0].options.headers.accept, 'application/vnd.github+json')
})

await checkAsync('Release feed transport falls back to one CDN at the same tag commit', async () => {
  const calls = []
  const fetchImpl = async (url, options) => {
    const target = String(url).split('?')[0]
    calls.push(target)
    if (target === releaseLatestUrl) return new Response(JSON.stringify({ tag_name: releaseTag }))
    if (target === releaseTagResolverUrl) return new Response(JSON.stringify({ sha: SNAPSHOT }))
    if (target === rawSnapshot) return new Response(null, { status: 503 })
    if (target === cdnSnapshot) return new Response(JSON.stringify(newManifest))
    return new Response(null, { status: 404 })
  }
  const selected = await downloadManifest([releaseLatestUrl], { fetchImpl, verifyKey: TEST_PUBLIC_KEY })
  assert.equal(selected.source, cdnSnapshot)
  assert.equal(selected.manifest.version, '1.1.0')
  assert.deepEqual(calls, [releaseLatestUrl, releaseTagResolverUrl, contentsSnapshot.split('?')[0], rawSnapshot, cdnSnapshot])
  assert.equal(calls.some(url => url.includes('gcore') || url.includes('gh-proxy')), false)
})

await checkAsync('a refused Contents feed falls back to raw at the same SHA and skips unrelated archives', async () => {
  const calls = []
  const fetchImpl = async url => {
    calls.push(url)
    if (url === releaseLatestUrl) return Response.json({ tag_name: releaseTag, assets: [{ name: 'other.tgz', id: 42, size: 1000 }] })
    if (url === releaseTagResolverUrl) return new Response(SNAPSHOT)
    if (url === contentsSnapshot) return new Response(null, { status: 403 })
    if (url === rawSnapshot) return Response.json(newManifest)
    throw new Error('unexpected request')
  }
  const selected = await downloadManifest(DEFAULT_MANIFEST_SOURCES, { fetchImpl, verifyKey: TEST_PUBLIC_KEY })
  assert.equal(selected.source, rawSnapshot)
  assert.equal(selected.releaseAsset, undefined)
  assert.deepEqual(calls, [releaseLatestUrl, releaseTagResolverUrl, contentsSnapshot, rawSnapshot])
})

await checkAsync('unavailable Releases API preserves the signed stable-channel compatibility path', async () => {
  const pointer = stablePointer()
  const fetchImpl = async url => {
    const target = String(url)
    if (target === releaseLatestUrl) return new Response(null, { status: 503 })
    if (target.endsWith('/channels/stable.json')) return Response.json(pointer)
    if (target === rawSnapshot) return Response.json(stableSigned)
    return new Response(null, { status: 404 })
  }
  const selected = await downloadManifest(DEFAULT_MANIFEST_SOURCES, { fetchImpl, verifyKey: STABLE_PUBLIC_KEY })
  assert.equal(selected.source, rawSnapshot)
  assert.equal(selected.manifest.version, '1.1.0')
  assert.equal(selected.pointer.version, NEW)
})

await checkAsync('Releases API cannot authorize an unsigned, prerelease, or mismatched feed', async () => {
  let feedRequests = 0
  const prereleaseFetch = async url => String(url) === releaseLatestUrl
    ? new Response(JSON.stringify({ tag_name: 'v1.2.0-rc.1', prerelease: true }))
    : (feedRequests++, new Response(JSON.stringify(newManifest)))
  await assert.rejects(() => downloadManifest([releaseLatestUrl], { fetchImpl: prereleaseFetch, verifyKey: TEST_PUBLIC_KEY }), /stable semver release/)
  assert.equal(feedRequests, 0)

  const mismatched = manifestFor(newFiles, '1.2.0')
  const mismatchFetch = async url => {
    const target = String(url).split('?')[0]
    if (target === releaseLatestUrl) return new Response(JSON.stringify({ tag_name: releaseTag }))
    if (target === releaseTagResolverUrl) return new Response(JSON.stringify({ sha: SNAPSHOT }))
    if (target === rawSnapshot || target === cdnSnapshot) return new Response(JSON.stringify(mismatched))
    return new Response(null, { status: 404 })
  }
  await assert.rejects(() => downloadManifest([releaseLatestUrl], { fetchImpl: mismatchFetch, verifyKey: TEST_PUBLIC_KEY }), /no manifest source answered.*does not match release tag/)
})

await checkAsync('all signed sources are queried and 3.1.0 wins over a successful 3.0.0 mirror', async () => {
  const origin = serveFrom({
    'old/feed/manifest.json': JSON.stringify(manifestFor(newFiles, '3.0.0')),
    'latest/feed/manifest.json': JSON.stringify(manifestFor(newFiles, '3.1.0')),
    'forged/feed/manifest.json': JSON.stringify({ ...manifestFor(newFiles, '9.0.0'), signature: 'forged' }),
  })
  await new Promise(resolve => origin.listen(0, '127.0.0.1', resolve))
  const address = `http://127.0.0.1:${origin.address().port}/repo/`
  try {
    const result = await downloadManifest(['old', 'latest', 'forged'].map(directory => `${address}${directory}/feed/manifest.json`), { verifyKey: TEST_PUBLIC_KEY })
    assert.equal(result.manifest.version, '3.1.0')
    assert.equal(result.source, `${address}latest/feed/manifest.json`)
  } finally { await new Promise(resolve => origin.close(resolve)) }
})

await checkAsync('equal signed releases prefer official raw transport over earlier mirrors', async () => {
  const calls = []
  const fetchImpl = async url => {
    const parsed = new URL(url)
    parsed.search = ''
    calls.push(parsed.href)
    if (parsed.href === resolverUrl) return new Response(JSON.stringify({ sha: SNAPSHOT }))
    return new Response(JSON.stringify(newManifest))
  }
  const result = await downloadManifest([cdnSource, rawSource], { fetchImpl, verifyKey: TEST_PUBLIC_KEY })
  assert.equal(result.source, rawSnapshot)
  assert.deepEqual(calls.filter(url => url !== resolverUrl), [cdnSnapshot, rawSnapshot])
})

for (const [name, source, snapshot] of [['raw', rawSource, rawSnapshot], ['CDN', cdnSource, cdnSnapshot], ['gcore', gcoreSource, gcoreSnapshot]]) {
  await checkAsync(`${name} stages every file from the manifest's fixed commit, even when main moves`, async () => {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-snapshot-'))
    const fixture = snapshotFetch({ source: snapshot })
    try {
      const result = await downloadManifest([source], { fetchImpl: fixture.fetchImpl, verifyKey: TEST_PUBLIC_KEY })
      assert.equal(result.source, snapshot)
      assert.equal(result.signed, true)
      await stageRelease({ manifest: result.manifest, manifestUrl: result.source, stageDir: data, fetchImpl: fixture.fetchImpl })
      verifyStaged(data, result.manifest)
      assert.equal(fixture.calls.length, 6, 'one resolution, one manifest and four files')
      assert.equal(fixture.calls.some(call => call.url === source), false, 'mutable manifest is never fetched')
      assert.equal(fixture.calls.every(call => call.options.redirect === 'error'), true)
      assert.equal(fixture.calls.filter(call => call.url === resolverUrl).length, 1)
    } finally { fs.rmSync(data, { recursive: true, force: true }) }
  })
}

await checkAsync('raw failure falls back to CDN at the same SHA without re-resolving a moving main', async () => {
  const fixture = snapshotFetch({ source: cdnSnapshot })
  const result = await downloadManifest([rawSource, cdnSource], { fetchImpl: fixture.fetchImpl, verifyKey: TEST_PUBLIC_KEY })
  assert.equal(result.source, cdnSnapshot)
  assert.equal(fixture.calls.filter(call => call.url === resolverUrl).length, 1)
  assert.equal(fixture.calls.some(call => call.url === rawSnapshot), true)
  assert.equal(fixture.calls.some(call => call.url === rawSource || call.url === cdnSource), false)
})

await checkAsync('manifest and snapshot limits count UTF-8 bytes before parsing', async () => {
  const notes = '备'.repeat(100_000)
  const manifest = snapshotFetch({ manifest: { ...newManifest, notes } })
  await assert.rejects(downloadManifest([rawSource], { fetchImpl: manifest.fetchImpl, verifyKey: TEST_PUBLIC_KEY }),
    /manifest too large/)
  const resolver = snapshotFetch({ resolver: { sha: SNAPSHOT, notes } })
  await assert.rejects(downloadManifest([rawSource], { fetchImpl: resolver.fetchImpl, verifyKey: TEST_PUBLIC_KEY }),
    /snapshot resolution response too large/)
})

// The resolver asks GitHub for the bare-SHA media type: the default JSON
// envelope carries the commit's full patch list, and a big merge's envelope
// blew past the snapshot size cap — every update check failed against exactly
// the releases a big merge produced. The bare spelling must be requested and
// parsed; the JSON envelope stays accepted for a hop that rewrote the header.
await checkAsync('snapshot resolution requests the bare-SHA media type', async () => {
  const fixture = snapshotFetch()
  await downloadManifest([rawSource], { fetchImpl: fixture.fetchImpl, verifyKey: TEST_PUBLIC_KEY })
  const resolverCall = fixture.calls.find(call => call.url === resolverUrl)
  assert.equal(resolverCall.options.headers.accept, 'application/vnd.github.sha')
})

await checkAsync('a bare-SHA resolver answer resolves without the JSON envelope', async () => {
  const calls = []
  const bareFetch = async (url, options) => {
    const parsed = new URL(url)
    parsed.search = ''
    calls.push({ url: parsed.href, options })
    if (parsed.href === resolverUrl) return new Response(SNAPSHOT, { status: 200 })
    if (parsed.href === rawSnapshot) return new Response(JSON.stringify(newManifest))
    return new Response('not found', { status: 404 })
  }
  const result = await downloadManifest([rawSource], { fetchImpl: bareFetch, verifyKey: TEST_PUBLIC_KEY })
  assert.equal(result.source, rawSnapshot)
  assert.equal(calls.find(call => call.url === resolverUrl).options.headers.accept, 'application/vnd.github.sha')
})

for (const source of [rawSnapshot, cdnSnapshot, 'https://mirror.example/repo/feed/manifest.json', 'http://127.0.0.1:18999/feed/manifest.json']) {
  await checkAsync(`immutable and custom sources need no resolver (${new URL(source).hostname})`, async () => {
    const fixture = snapshotFetch({ source })
    const result = await downloadManifest([source], { fetchImpl: fixture.fetchImpl, verifyKey: TEST_PUBLIC_KEY })
    assert.equal(result.source, source)
    assert.equal(fixture.calls.length, 1)
  })
}

for (const resolver of [{}, { sha: 'main' }, { sha: 'a'.repeat(7) }, { sha: '../escape' }, { sha: `https://evil.example/${SNAPSHOT}` }]) {
  await checkAsync(`an invalid snapshot fails closed (${JSON.stringify(resolver)})`, async () => {
    const fixture = snapshotFetch({ resolver })
    await assert.rejects(() => downloadManifest([cdnSource], { fetchImpl: fixture.fetchImpl, verifyKey: TEST_PUBLIC_KEY }), /full commit SHA/)
    assert.equal(fixture.calls.length, 3, 'all resolvers fail without fetching mutable files')
  })
}

for (const status of [403, 429, 503]) {
  await checkAsync(`resolver HTTP ${status} refuses a mutable download`, async () => {
    const fixture = snapshotFetch({ resolverStatus: status })
    await assert.rejects(() => downloadManifest([cdnSource], { fetchImpl: fixture.fetchImpl, verifyKey: TEST_PUBLIC_KEY }), new RegExp(`snapshot resolution failed.*HTTP ${status}`))
    assert.equal(fixture.calls.length, 3)
  })
}

await checkAsync('GitHub rate limiting is diagnosed and not repeated for mirrors of the same ref (issue #384)', async () => {
  const calls = []
  const fetchImpl = async url => {
    calls.push(String(url))
    return new Response(null, { status: 403, headers: {
      'x-ratelimit-remaining': '0', 'x-ratelimit-reset': '1792238400', 'retry-after': '60',
    } })
  }
  await assert.rejects(() => downloadManifest([rawSource, cdnSource], { fetchImpl, verifyKey: TEST_PUBLIC_KEY }), error => {
    assert.match(error.message, /HTTP 403/)
    assert.match(error.message, /GitHub API rate limit exceeded/)
    assert.match(error.message, /x-ratelimit-remaining=0/)
    assert.match(error.message, /x-ratelimit-reset=1792238400/)
    assert.match(error.message, /retry-after=60/)
    return true
  })
  assert.deepEqual(calls, [resolverUrl, `https://github.com/${REPOSITORY}/info/refs?service=git-upload-pack`,
    `https://github.com/${REPOSITORY}/commits/main.atom`], 'resolver failures are shared across mirrors')
})

const pkt = payload => {
  const body = Buffer.from(payload)
  return Buffer.concat([Buffer.from((body.length + 4).toString(16).padStart(4, '0')), body])
}
const refAdvertisement = (rows = [[SNAPSHOT, 'refs/heads/main']]) => Buffer.concat([
  pkt('# service=git-upload-pack\n'), Buffer.from('0000'),
  ...rows.map(([sha, ref], index) => pkt(`${sha} ${ref}${index === 0 ? '\0multi_ack symref=HEAD:refs/heads/main' : ''}\n`)),
  Buffer.from('0000'),
])
check('git refs use byte lengths, preserve Unicode refs, and read later refs', () => {
  const refs = parseUploadPackRefs(refAdvertisement([[NEXT_SNAPSHOT, 'refs/heads/中文'], [SNAPSHOT, 'refs/heads/main']]))
  assert.equal(refs.get('refs/heads/中文'), NEXT_SNAPSHOT)
  assert.equal(refs.get('refs/heads/main'), SNAPSHOT)
  for (const body of ['zzzz', '0003', '0010short', '000']) assert.throws(() => parseUploadPackRefs(body), /packet/)
  const malformed = Buffer.from(refAdvertisement())
  for (let index = 0; index < 4; index++) malformed[index] |= 0x80
  assert.throws(() => parseUploadPackRefs(malformed), /packet/, 'high-bit header bytes cannot become ASCII digits')
  assert.throws(() => parseUploadPackRefs(refAdvertisement().subarray(0, -4)), /incomplete/, 'a truncated advertisement cannot select a commit')
})

for (const stalled of ['api', 'refs']) {
  await checkAsync(`a stalled ${stalled} resolver leaves time for a healthy fallback and manifest`, async () => {
    const calls = []
    const fixture = snapshotFetch({ source: cdnSnapshot })
    const fetchImpl = async (url, options) => {
      const target = String(url)
      calls.push(target)
      const isApi = target === resolverUrl
      const isRefs = target.includes('/info/refs?')
      if ((stalled === 'api' && isApi) || (stalled === 'refs' && isRefs)) {
        return new Promise((_, reject) => {
          if (options.signal.aborted) reject(options.signal.reason)
          else options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true })
        })
      }
      if (isApi) return new Response(null, { status: 403, headers: { 'x-ratelimit-remaining': '0' } })
      if (isRefs) return new Response(refAdvertisement())
      if (target.endsWith('.atom')) return new Response(`<feed><entry><id>tag:github.com,2008:Grit::Commit/${SNAPSHOT}</id></entry></feed>`)
      return fixture.fetchImpl(url, options)
    }
    const keepAlive = setInterval(() => {}, 1000)
    try {
      const result = await downloadManifest([rawSource, cdnSource], { fetchImpl, timeoutMs: 240, verifyKey: TEST_PUBLIC_KEY })
      assert.equal(result.source, cdnSnapshot)
      assert.equal(calls.filter(url => url === resolverUrl).length, 1, 'completed API failures are not retried per mirror')
      assert.equal(calls.filter(url => url.includes('/info/refs?')).length, 1)
      assert.equal(calls.some(url => url.endsWith('.atom')), stalled === 'refs')
    } finally { clearInterval(keepAlive) }
  })
}

for (const route of ['refs', 'feed']) {
  await checkAsync(`API rate limiting falls back to ${route} and stages one immutable signed release`, async () => {
    const calls = []
    const fixture = snapshotFetch({ source: cdnSnapshot })
    const fetchImpl = async (url, options) => {
      calls.push({ url: String(url), options })
      if (String(url) === resolverUrl) return new Response(null, { status: 403, headers: { 'x-ratelimit-remaining': '0' } })
      if (String(url).includes('/info/refs?')) return route === 'refs'
        ? new Response(refAdvertisement()) : new Response('0010short')
      if (String(url).endsWith('.atom')) return new Response(`<feed><entry><id>tag:github.com,2008:Grit::Commit/${SNAPSHOT}</id></entry></feed>`)
      return fixture.fetchImpl(url, options)
    }
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-ref-fallback-'))
    try {
      const result = await downloadManifest([rawSource, cdnSource], { fetchImpl, verifyKey: TEST_PUBLIC_KEY })
      assert.equal(result.source, cdnSnapshot)
      await stageRelease({ manifest: result.manifest, manifestUrl: result.source, stageDir: data, fetchImpl })
      verifyStaged(data, result.manifest)
      assert.equal(calls.filter(call => call.url === resolverUrl).length, 1)
      assert.equal(calls.filter(call => call.url.includes('/info/refs?')).length, 1)
      assert.ok(calls.every(call => call.options.redirect === 'error'))
      assert.ok(calls.every(call => call.url !== rawSource && !call.url.startsWith(cdnSource)))
    } finally { fs.rmSync(data, { recursive: true, force: true }) }
  })
}

await checkAsync('ref fallback uses a peeled annotated tag before its tag object', async () => {
  const source = rawSource.replace('/main/', '/v1.1.0/')
  const fixture = snapshotFetch()
  const fetchImpl = (url, options) => String(url).includes('api.github.com')
    ? Promise.resolve(new Response(null, { status: 429 }))
    : String(url).includes('/info/refs?')
      ? Promise.resolve(new Response(refAdvertisement([[NEXT_SNAPSHOT, 'refs/tags/v1.1.0'], [SNAPSHOT, 'refs/tags/v1.1.0^{}']])))
      : fixture.fetchImpl(url, options)
  assert.equal((await downloadManifest([source], { fetchImpl, verifyKey: TEST_PUBLIC_KEY })).source, rawSnapshot)
})

await checkAsync('a fallback-resolved manifest still rejects a forged signature', async () => {
  const fixture = snapshotFetch({ manifest: { ...newManifest, version: '9.9.9' } })
  const fetchImpl = (url, options) => String(url).includes('api.github.com')
    ? Promise.resolve(new Response(null, { status: 429 }))
    : String(url).includes('/info/refs?')
      ? Promise.resolve(new Response(refAdvertisement()))
      : fixture.fetchImpl(url, options)
  await assert.rejects(() => downloadManifest([rawSource], { fetchImpl, verifyKey: TEST_PUBLIC_KEY }), /signature/)
})

await checkAsync('a generic resolver 403 is not misreported as rate limiting', async () => {
  const fixture = snapshotFetch({ resolverStatus: 403 })
  await assert.rejects(() => downloadManifest([rawSource], { fetchImpl: fixture.fetchImpl, verifyKey: TEST_PUBLIC_KEY }), error => {
    assert.match(error.message, /HTTP 403/)
    assert.doesNotMatch(error.message, /rate limit exceeded/)
    return true
  })
})

await checkAsync('resolver timeout remains bounded and does not fall back to mutable files', async () => {
  let calls = 0
  const fetchImpl = (url, { signal }) => {
    calls++
    return new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true })
    })
  }
  // AbortSignal.timeout is unref'ed; keep this isolated fixture alive.
  const timer = setInterval(() => {}, 1000)
  try {
    await assert.rejects(() => downloadManifest([cdnSource], { fetchImpl, timeoutMs: 20 }), /timed out|timeout/i)
    assert.ok(calls >= 1 && calls <= 3, 'the source deadline stops resolution within its three bounded attempts')
  } finally { clearInterval(timer) }
})

await checkAsync('a resolved snapshot still requires a valid release signature', async () => {
  const manifest = { ...newManifest, version: '9.0.0' }
  const fixture = snapshotFetch({ source: cdnSnapshot, manifest })
  await assert.rejects(() => downloadManifest([cdnSource], { fetchImpl: fixture.fetchImpl, verifyKey: TEST_PUBLIC_KEY }), /signature/)
  assert.equal(fixture.calls.length, 2, 'unsigned authority cannot authorize any file')
})

for (const error of [new TypeError('fetch failed'), new Error('HTTP 301'), new Error('HTTP 404')]) {
  await checkAsync(`an unavailable official raw file falls back to one CDN at the same SHA (${error.message})`, async () => {
    const fixture = snapshotFetch({ source: rawSnapshot })
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-cdn-fallback-'))
    const calls = []
    const fetchImpl = async (url, opts) => {
      const parsed = new URL(url)
      const target = parsed.pathname.endsWith('/src/new-deep.js')
      calls.push({ url: String(url), opts })
      if (target && parsed.hostname === 'raw.githubusercontent.com') {
        if (error.message.startsWith('HTTP')) return new Response(null, { status: Number(error.message.slice(5)) })
        throw error
      }
      if (target && parsed.hostname === 'cdn.jsdelivr.net') {
        assert.match(parsed.pathname, new RegExp(`@${SNAPSHOT}/src/new-deep\\.js$`))
        return new Response(newFiles['src/new-deep.js'])
      }
      return fixture.fetchImpl(url, opts)
    }
    try {
      await stageRelease({ manifest: parseManifest(newManifest), manifestUrl: rawSnapshot, stageDir: data, fetchImpl })
      verifyStaged(data, parseManifest(newManifest))
      assert.equal(calls.length, 5, 'only the failed file uses a second mirror')
      assert.equal(calls.every(call => call.opts.redirect === 'error'), true)
      const pair = calls.filter(call => call.url.includes('/src/new-deep.js'))
      assert.notEqual(pair[0].opts.signal, pair[1].opts.signal, 'each mirror has its own deadline')
      assert.deepEqual(pair.map(call => new URL(call.url).hostname), ['raw.githubusercontent.com', 'cdn.jsdelivr.net'])
    } finally { fs.rmSync(data, { recursive: true, force: true }) }
  })
}

await checkAsync('a timed-out official raw file falls back to one CDN with a fresh deadline', async () => {
  const fixture = snapshotFetch({ source: rawSnapshot })
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-timeout-fallback-'))
  const hosts = []
  const fetchImpl = async (url, opts) => {
    const parsed = new URL(url)
    if (!parsed.pathname.endsWith('/src/new-deep.js')) return fixture.fetchImpl(url, opts)
    hosts.push(parsed.hostname)
    if (parsed.hostname === 'raw.githubusercontent.com') {
      return new Promise((resolve, reject) => opts.signal.addEventListener('abort', () => reject(opts.signal.reason), { once: true }))
    }
    assert.equal(opts.signal.aborted, false, 'the next source gets its own deadline')
    assert.match(parsed.pathname, new RegExp(`@${SNAPSHOT}/src/new-deep\\.js$`))
    return new Response(newFiles['src/new-deep.js'])
  }
  const keepAlive = setInterval(() => {}, 1000)
  try {
    await stageRelease({ manifest: parseManifest(newManifest), manifestUrl: rawSnapshot, stageDir: data, fetchImpl, timeoutMs: 40 })
    verifyStaged(data, parseManifest(newManifest))
    assert.deepEqual(hosts, ['raw.githubusercontent.com', 'cdn.jsdelivr.net'])
  } finally {
    clearInterval(keepAlive)
    fs.rmSync(data, { recursive: true, force: true })
  }
})

for (const [name, source] of [['raw', rawSnapshot]]) {
  await checkAsync(`${name} manifest falls back to the same pinned commit`, async () => {
    const fixture = snapshotFetch({ source })
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-raw-fallback-'))
    const hosts = []
    const fetchImpl = async (url, opts) => {
      const parsed = new URL(url)
      if (!parsed.pathname.endsWith('/src/new-deep.js')) return fixture.fetchImpl(url, opts)
      hosts.push(parsed.hostname)
      if (parsed.hostname !== 'cdn.jsdelivr.net') throw new TypeError('fetch failed')
      assert.match(parsed.pathname, new RegExp(`@${SNAPSHOT}/src/new-deep\\.js$`))
      return new Response(newFiles['src/new-deep.js'])
    }
    try {
      await stageRelease({ manifest: parseManifest(newManifest), manifestUrl: source, stageDir: data, fetchImpl })
      verifyStaged(data, parseManifest(newManifest))
      assert.equal(hosts.at(-1), 'cdn.jsdelivr.net')
    } finally { fs.rmSync(data, { recursive: true, force: true }) }
  })
}

for (const source of [rawSource, `https://untrusted.example/${REPOSITORY}/${SNAPSHOT}/feed/manifest.json`]) {
  await checkAsync('mutable and custom origins do not gain official file fallbacks', async () => {
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-custom-source-'))
    const calls = []
    const fetchImpl = async url => {
      calls.push(String(url))
      return new Response(null, { status: 404 })
    }
    try {
      await assert.rejects(() => stageRelease({
        manifest: { base: '../', files: [{ path: 'index.js', size: 1, sha256: sha('x') }] },
        manifestUrl: source, stageDir: data, fetchImpl,
      }), /HTTP 404/)
      assert.equal(calls.length, 1)
      assert.equal(new URL(calls[0]).hostname, new URL(source).hostname)
    } finally { fs.rmSync(data, { recursive: true, force: true }) }
  })
}

for (const badBody of ['wrong size', newFiles['src/new-deep.js'].replace('true', 'xxxx')]) {
  await checkAsync('fixed CDN integrity failure never falls back or retries', async () => {
    const fixture = snapshotFetch({ source: cdnSnapshot })
    const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-cdn-reject-'))
    const calls = []
    const fetchImpl = async (url, opts) => {
      calls.push(String(url))
      if (new URL(url).pathname.endsWith('/src/new-deep.js')) return new Response(badBody)
      return fixture.fetchImpl(url, opts)
    }
    try {
      await assert.rejects(() => stageRelease({ manifest: parseManifest(newManifest), manifestUrl: cdnSnapshot, stageDir: data, fetchImpl }), /size|sha256/)
      assert.equal(calls.length, 4)
      assert.equal(calls.some(url => url.includes('gcore')), false)
      // The rejected file never lands in the stage; files that already
      // verified stay on disk so a retry or source switch fetches only the rest.
      assert.equal(fs.existsSync(path.join(data, 'src/new-deep.js')), false)
      assert.equal(fs.existsSync(path.join(data, 'index.js')), true)
      assert.throws(() => verifyStaged(data, parseManifest(newManifest)), /staged file missing/)
    } finally { fs.rmSync(data, { recursive: true, force: true }) }
  })
}

await checkAsync('official raw cannot authorize corrupt bytes after a CDN transport fallback', async () => {
  const fixture = snapshotFetch({ source: cdnSnapshot })
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-cdn-corrupt-'))
  let alternateCalls = 0
  const fetchImpl = async (url, opts) => {
    const parsed = new URL(url)
    if (parsed.pathname.endsWith('/src/new-deep.js')) {
      if (parsed.hostname === 'cdn.jsdelivr.net') throw new TypeError('fetch failed')
      alternateCalls++
      return new Response('untrusted bytes')
    }
    return fixture.fetchImpl(url, opts)
  }
  try {
    await assert.rejects(() => stageRelease({ manifest: parseManifest(newManifest), manifestUrl: cdnSnapshot, stageDir: data, fetchImpl }), /size/)
    assert.equal(alternateCalls, 1)
    assert.equal(fs.existsSync(path.join(data, 'src/new-deep.js')), false)
    assert.throws(() => verifyStaged(data, parseManifest(newManifest)), /staged file missing/)
  } finally { fs.rmSync(data, { recursive: true, force: true }) }
})

await checkAsync('CDN authorization refusal cannot trigger a mirror fallback', async () => {
  const fixture = snapshotFetch({ source: cdnSnapshot })
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-cdn-denied-'))
  const calls = []
  const fetchImpl = async (url, opts) => {
    calls.push(String(url))
    if (new URL(url).pathname.endsWith('/src/new-deep.js')) return new Response(null, { status: 403 })
    return fixture.fetchImpl(url, opts)
  }
  try {
    await assert.rejects(() => stageRelease({ manifest: parseManifest(newManifest), manifestUrl: cdnSnapshot, stageDir: data, fetchImpl }), /HTTP 403/)
    assert.equal(calls.length, 4)
    assert.equal(calls.some(url => url.includes('gcore')), false)
  } finally { fs.rmSync(data, { recursive: true, force: true }) }
})

await checkAsync('raw authorization refusal for an engine file cannot trigger a mirror fallback', async () => {
  const enginePath = 'vendor/magpie/bin/magpie-win32-x64.exe'
  const withEngine = manifestFor({ ...newFiles, [enginePath]: 'engine-binary-fixture' })
  const fixture = snapshotFetch({ source: rawSnapshot })
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-raw-denied-'))
  const calls = []
  const fetchImpl = async (url, opts) => {
    if (new URL(url).pathname.endsWith(`/${enginePath}`)) {
      calls.push(String(url))
      return new Response(null, { status: 403 })
    }
    return fixture.fetchImpl(url, opts)
  }
  try {
    await assert.rejects(() => stageRelease({ manifest: parseManifest(withEngine), manifestUrl: rawSnapshot, stageDir: data, fetchImpl }), /HTTP 403/)
    assert.equal(calls.length, 1)
    assert.equal(new URL(calls[0]).hostname, 'raw.githubusercontent.com')
  } finally { fs.rmSync(data, { recursive: true, force: true }) }
})

await checkAsync('a release file jsDelivr refuses by size falls back to raw at the same SHA', async () => {
  // Measured 2026-10-25: the 65 MB vendored engine binary answers 403 on every
  // jsDelivr edge while ordinary files on the same commit answer 200. That is a
  // structural refusal, not an authorization one, so the pinned commit's raw
  // transport is the fallback — and only for the engine binary's own path.
  const enginePath = 'vendor/magpie/bin/magpie-win32-x64.exe'
  const engineBody = 'engine-binary-fixture'
  const withEngine = manifestFor({ ...newFiles, [enginePath]: engineBody })
  const fixture = snapshotFetch({ source: cdnSnapshot })
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-cdn-oversized-'))
  const calls = []
  const fetchImpl = async (url, opts) => {
    const parsed = new URL(url)
    calls.push(String(url))
    if (parsed.pathname.endsWith(`/${enginePath}`)) {
      if (parsed.hostname === 'cdn.jsdelivr.net' || parsed.hostname === 'gcore.jsdelivr.net') {
        return new Response(null, { status: 403 })
      }
      assert.match(parsed.pathname, new RegExp(`/${SNAPSHOT}/${enginePath}$`), 'the fallback stays on the pinned commit')
      return new Response(engineBody)
    }
    return fixture.fetchImpl(url, opts)
  }
  try {
    await stageRelease({ manifest: parseManifest(withEngine), manifestUrl: cdnSnapshot, stageDir: data, fetchImpl })
    verifyStaged(data, parseManifest(withEngine))
    const attempts = calls.filter(url => url.endsWith(enginePath))
    assert.ok(attempts.some(url => url.includes('raw.githubusercontent.com')), 'raw is tried at the same SHA')
    assert.equal(fs.readFileSync(path.join(data, ...enginePath.split('/')), 'utf8'), engineBody)
  } finally { fs.rmSync(data, { recursive: true, force: true }) }
})

await checkAsync('a gcore-sourced manifest gets the same oversized-file fallback', async () => {
  // A manifest discovered on the gcore edge composes gcore file URLs; those must
  // recognize their own origin and reach the same pinned commit on raw.
  const enginePath = 'vendor/magpie/bin/magpie-win32-x64.exe'
  const engineBody = 'engine-binary-fixture'
  const withEngine = manifestFor({ ...newFiles, [enginePath]: engineBody })
  const fixture = snapshotFetch({ source: gcoreSnapshot })
  const data = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-gcore-oversized-'))
  const calls = []
  const fetchImpl = async (url, opts) => {
    const parsed = new URL(url)
    calls.push(String(url))
    if (parsed.pathname.endsWith(`/${enginePath}`)) {
      if (parsed.hostname === 'cdn.jsdelivr.net' || parsed.hostname === 'gcore.jsdelivr.net') {
        return new Response(null, { status: 403 })
      }
      assert.match(parsed.pathname, new RegExp(`/${SNAPSHOT}/${enginePath}$`), 'the fallback stays on the pinned commit')
      return new Response(engineBody)
    }
    return fixture.fetchImpl(url, opts)
  }
  try {
    await stageRelease({ manifest: parseManifest(withEngine), manifestUrl: gcoreSnapshot, stageDir: data, fetchImpl })
    verifyStaged(data, parseManifest(withEngine))
    const attempts = calls.filter(url => url.endsWith(enginePath))
    assert.ok(attempts.some(url => url.includes('raw.githubusercontent.com')), 'gcore also falls back to raw')
    assert.equal(fs.readFileSync(path.join(data, ...enginePath.split('/')), 'utf8'), engineBody)
  } finally { fs.rmSync(data, { recursive: true, force: true }) }
})

const server = serveFrom({ 'repo/feed/manifest.json': JSON.stringify(newManifest), 'repo/index.js': newFiles['index.js'], 'repo/package.json': newFiles['package.json'], 'repo/client.js': newFiles['client.js'], 'repo/src/new-deep.js': newFiles['src/new-deep.js'] })
const corruptServer = serveFrom({ 'repo/feed/manifest.json': JSON.stringify(corruptManifest), 'repo/index.js': 'tampered\n', 'repo/package.json': newFiles['package.json'], 'repo/client.js': newFiles['client.js'], 'repo/src/new-deep.js': newFiles['src/new-deep.js'] })
const badManifestServer = serveFrom({ 'repo/feed/manifest.json': '{"version": "oops"}' })
await Promise.all([server, corruptServer, badManifestServer].map(s => new Promise(resolve => s.listen(0, '127.0.0.1', resolve))))
const [base, corruptBase, badBase] = [server, corruptServer, badManifestServer].map(s => `http://127.0.0.1:${s.address().port}`)

function makePackage(version) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-pkg-'))
  for (const [rel, body] of Object.entries(version === OLD ? oldFiles : newFiles)) {
    const target = path.join(dir, rel)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, body)
  }
  return dir
}
function makeDataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-data-'))
  fs.mkdirSync(dir, { recursive: true })
  return dir
}
const updaterVersion = pkg => JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8')).version

// Build npm-style ustar bytes in memory. Long native bundle names use the
// standard prefix field, just like the release produced by `npm pack`.
function releaseArchive(files = newFiles, extras = []) {
  const blocks = []
  const entries = Object.entries(files).map(([name, bytes]) => [`package/${name}`, bytes])
  for (const [name, bytes, type = '0'] of [...entries, ...extras]) {
    const header = Buffer.alloc(512)
    const body = Buffer.from(bytes)
    const split = Buffer.byteLength(name) > 100 ? name.lastIndexOf('/') : -1
    header.write(name.slice(split + 1), 0)
    if (split >= 0) header.write(name.slice(0, split), 345)
    header.write(body.length.toString(8).padStart(11, '0'), 124)
    header.fill(32, 148, 156)
    header.write(type, 156)
    header.write('ustar', 257)
    const sum = header.reduce((total, value) => total + value, 0)
    header.write(sum.toString(8).padStart(6, '0') + '\0 ', 148)
    blocks.push(header, body, Buffer.alloc((512 - body.length % 512) % 512))
  }
  return gzipSync(Buffer.concat([...blocks, Buffer.alloc(1024)]))
}

function archiveOptions(stageDir, archive, fetchImpl, manifest = newManifest) {
  return {
    stageDir, fetchImpl, manifest: parseManifest(manifest), manifestUrl: contentsSnapshot, verifyKey: TEST_PUBLIC_KEY,
    releaseAsset: { tag: releaseTag, id: 42, size: archive.length, revision: SNAPSHOT },
  }
}

await checkAsync('apply uses the exact release asset and Contents API for missing or stale members only', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const nativePath = `vendor/ofm-native/bundle-${'a'.repeat(64)}.json.gz`
  const files = { ...newFiles, [nativePath]: 'native', 'src/aggregate.js': 'correct', 'src/missing file.js': 'new' }
  const manifest = manifestFor(files)
  const archive = releaseArchive({ ...newFiles, [nativePath]: 'native', 'src/aggregate.js': 'damaged', 'README.md': 'extra' })
  const asset = { id: 42, name: releaseArchiveName, size: archive.length, browser_download_url: 'https://outside.invalid/', url: 'https://outside.invalid/api' }
  const redirect = 'https://release-assets.githubusercontent.com/example/asset'
  const calls = []
  const fetchImpl = async (url, opts) => {
    calls.push({ url, opts })
    if (url === releaseLatestUrl) return Response.json({ tag_name: releaseTag, assets: [{ ...asset, id: 99, name: 'other.tgz' }, asset] })
    if (url === releaseTagResolverUrl) return new Response(SNAPSHOT)
    if (url === contentsSnapshot) return Response.json(manifest)
    if (url === releaseDownloadUrl) return new Response(null, { status: 503 })
    if (url === releaseAssetUrl) return Response.redirect(redirect)
    if (url === redirect) return new Response(archive)
    if (url === `${contentsPrefix}src/aggregate.js?ref=${SNAPSHOT}`) return new Response(files['src/aggregate.js'])
    if (url === `${contentsPrefix}src/missing%20file.js?ref=${SNAPSHOT}`) return new Response(files['src/missing file.js'])
    throw new Error('unexpected download')
  }
  try {
    const updater = new PluginUpdater({ pkgDir: pkg, dataDir: data, settings: () => ({}), fetchImpl, manifestPublicKey: TEST_PUBLIC_KEY })
    await updater.apply({ version: NEW, activate: async () => ({ ok: true, version: NEW }) })
    assert.deepEqual(calls.map(call => call.url), [releaseLatestUrl, releaseTagResolverUrl, contentsSnapshot,
      releaseDownloadUrl, releaseAssetUrl, redirect,
      `${contentsPrefix}src/aggregate.js?ref=${SNAPSHOT}`, `${contentsPrefix}src/missing%20file.js?ref=${SNAPSHOT}`])
    for (const { opts } of calls.slice(3, 6)) {
      assert.equal(opts.redirect, 'manual')
      assert.equal(opts.credentials, 'omit')
      assert.equal(opts.headers.accept, 'application/octet-stream')
    }
    for (const { opts } of calls.slice(6)) {
      assert.equal(opts.redirect, 'error')
      assert.equal(opts.headers.accept, 'application/vnd.github.raw+json')
    }
    verifyInstalled(pkg, parseManifest(manifest))
    assert.equal(fs.existsSync(path.join(pkg, 'README.md')), false)
  } finally {
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

await checkAsync('a slow asset body keeps its size budget after headers and a verified stage is reused', async () => {
  const stage = makeDataDir()
  const files = { ...newFiles, 'src/data.bin': crypto.randomBytes(128 * 1024) }
  const archive = releaseArchive(files)
  const calls = []
  const options = archiveOptions(stage, archive, async (url, { signal }) => {
    calls.push(url)
    return new Response(new ReadableStream({
      start(controller) {
        setTimeout(() => {
          if (signal.aborted) return controller.error(signal.reason)
          controller.enqueue(archive)
          controller.close()
        }, 80)
      },
    }))
  }, manifestFor(files))
  try {
    const result = await stageRelease({ ...options, timeoutMs: 20 })
    assert.equal(result.files, Object.keys(files).length)
    assert.equal(result.reused, false)
    assert.equal((await stageRelease(options)).reused, true)
    assert.deepEqual(calls, [releaseDownloadUrl])
  } finally { fs.rmSync(stage, { recursive: true, force: true }) }
})

await checkAsync('regular archive progress renews the idle timeout past the original request deadline', async () => {
  const stage = makeDataDir()
  const archive = releaseArchive()
  const calls = []
  const timeoutMs = 250
  const chunkSize = Math.ceil(archive.length / 8)
  async function* chunks() {
    for (let start = 0; start < archive.length; start += chunkSize) {
      await new Promise(resolve => setTimeout(resolve, 50))
      yield archive.subarray(start, start + chunkSize)
    }
  }
  const options = archiveOptions(stage, archive, async url => {
    calls.push(url)
    return new Response(ReadableStream.from(chunks()))
  })
  try {
    assert.equal(stageTimeoutFor(archive.length, timeoutMs), timeoutMs)
    await stageRelease({ ...options, timeoutMs })
    assert.deepEqual(calls, [releaseDownloadUrl])
    verifyStaged(stage, options.manifest)
  } finally { fs.rmSync(stage, { recursive: true, force: true }) }
})

await checkAsync('the 3.1.0 CRLF size difference is accepted only at the signed LF digest on all transports', async () => {
  const data = makeDataDir()
  const name = 'src/aggregate.js'
  const line = 'const text = "中文"\n'
  const lf = Buffer.from(line.repeat(1253).padEnd(56900 - (Buffer.byteLength(line) - line.length) * 1253, ' '))
  const crlf = Buffer.from(lf.toString().replaceAll('\n', '\r\n'))
  assert.equal(lf.length, 56900)
  assert.equal(crlf.length, 58153)
  const manifest = manifestFor({ ...newFiles, [name]: lf, 'src/signed.js': 'original\r\n' })
  const files = { ...newFiles, 'src/signed.js': 'original\r\n' }
  try {
    for (const transport of ['archive', 'repair', 'individual']) {
      const archive = releaseArchive(transport === 'repair' ? files : { ...files, [name]: crlf })
      const calls = []
      const stage = path.join(data, transport)
      const fetchImpl = async url => {
        calls.push(url)
        if (url === releaseDownloadUrl) return new Response(archive)
        if (url === `${contentsPrefix}${name}?ref=${SNAPSHOT}` || url.endsWith(`/${name}`)) {
          return new Response(crlf, { headers: { 'content-length': crlf.length } })
        }
        return new Response(files[url.slice(new URL('../', rawSnapshot).href.length)])
      }
      const options = archiveOptions(stage, archive, fetchImpl, manifest)
      if (transport === 'individual') delete options.releaseAsset
      await stageRelease(options)
      if (transport === 'archive') assert.deepEqual(calls, [releaseDownloadUrl])
      if (transport === 'repair') assert.deepEqual(calls, [releaseDownloadUrl, `${contentsPrefix}${name}?ref=${SNAPSHOT}`])
      assert.deepEqual(fs.readFileSync(path.join(stage, name)), lf)
      verifyStaged(stage, options.manifest)
    }
  } finally { fs.rmSync(data, { recursive: true, force: true }) }
})

await checkAsync('CRLF conversion refuses binary types, binary contents and altered text', async () => {
  const stage = makeDataDir()
  try {
    for (const [name, signed, body] of [
      ['data.wasm', 'a\nb', 'a\r\nb'], ['data.js', 'a\n\0', 'a\r\n\0'], ['data.js', 'a\nb', 'a\r\nc'],
      ['data.js', Buffer.from([255, 10]), Buffer.from([255, 13, 10])],
    ]) {
      const archive = releaseArchive({ ...newFiles, [name]: body })
      const manifest = manifestFor({ ...newFiles, [name]: signed })
      const fetchImpl = async url => new Response(url === releaseDownloadUrl ? archive : body)
      await assert.rejects(stageRelease(archiveOptions(stage, archive, fetchImpl, manifest)), /size|sha256/)
      assert.equal(fs.existsSync(path.join(stage, name)), false)
    }
  } finally { fs.rmSync(stage, { recursive: true, force: true }) }
})

await checkAsync('a stalled browser download releases the stream and switches to the matching GitHub asset', async () => {
  const stage = makeDataDir()
  const archive = releaseArchive()
  let cancelled = false
  const calls = []
  const options = archiveOptions(stage, archive, async url => {
    calls.push(url)
    if (url === releaseDownloadUrl) return new Response(new ReadableStream({ cancel() { cancelled = true } }))
    return new Response(archive)
  })
  try {
    await stageRelease({ ...options, timeoutMs: 50 })
    assert.equal(cancelled, true)
    assert.deepEqual(calls, [releaseDownloadUrl, releaseAssetUrl])
    verifyStaged(stage, options.manifest)
  } finally { fs.rmSync(stage, { recursive: true, force: true }) }
})

await checkAsync('unavailable release asset endpoints retain legacy fixed-SHA file staging', async () => {
  const stage = makeDataDir()
  const fixture = snapshotFetch()
  const options = archiveOptions(stage, releaseArchive(), fixture.fetchImpl)
  try {
    await stageRelease(options)
    assert.deepEqual(fixture.calls.slice(0, 2).map(call => call.url), [releaseDownloadUrl, releaseAssetUrl])
    assert.equal(fixture.calls.length, 2 + options.manifest.files.length)
    assert.ok(fixture.calls.slice(2).every(call => call.url.startsWith(new URL('../', rawSnapshot).href)))
    verifyStaged(stage, options.manifest)
  } finally { fs.rmSync(stage, { recursive: true, force: true }) }
})

await checkAsync('release archives reject unsafe members, redirects, excess bytes and unsigned feeds before staging', async () => {
  const data = makeDataDir()
  const stage = path.join(data, 'stage')
  try {
    for (const [name, type, reason] of [
      ['package/../escape', '0', /unsafe/], ['outside', '0', /unsafe/], ['package/dir\\escape', '0', /unsafe/],
      ['package/INDEX.js', '0', /duplicate/], ['package/index.js', '0', /duplicate/],
      ['package/link', '1', /unsupported/], ['package/link', '2', /unsupported/], ['package/extended', 'x', /unsupported/],
    ]) {
      const archive = releaseArchive(newFiles, [[name, '', type]])
      await assert.rejects(stageRelease(archiveOptions(stage, archive, async () => new Response(archive))), reason)
      assert.equal(fs.existsSync(stage), false)
    }
    const archive = releaseArchive()
    for (const url of ['http://release-assets.githubusercontent.com/asset', 'https://release-assets.githubusercontent.com.outside.invalid/', 'https://github.com/other/asset']) {
      await assert.rejects(stageRelease(archiveOptions(stage, archive, async () => Response.redirect(url))), /unsafe GitHub release redirect/)
    }
    await assert.rejects(stageRelease(archiveOptions(stage, archive, async () => new Response(Buffer.alloc(archive.length + 1)))), /too large/)
    await assert.rejects(stageRelease(archiveOptions(stage, archive, async () => new Response(archive, { headers: { 'content-length': archive.length + 1 } }))), /too large/)
    const excessive = gzipSync(Buffer.alloc(3 * 1024 * 1024))
    await assert.rejects(stageRelease(archiveOptions(stage, excessive, async () => new Response(excessive))), { code: 'ERR_BUFFER_TOO_LARGE' })
    const bad = archiveOptions(stage, archive, async () => assert.fail('invalid metadata should stop before downloading'))
    await assert.rejects(stageRelease({ ...bad, releaseAsset: { ...bad.releaseAsset, size: 17 * 1024 * 1024 } }), /invalid GitHub release asset/)
    await assert.rejects(stageRelease({ ...bad, manifest: { ...bad.manifest, signature: 'invalid' } }), /signed manifest/)
    assert.equal(fs.existsSync(stage), false)
  } finally { fs.rmSync(data, { recursive: true, force: true }) }
})

await checkAsync('failed Contents repair stops before writes and extensive archive drift cannot fan out into file requests', async () => {
  const stage = makeDataDir()
  const archive = releaseArchive({ ...newFiles, 'client.js': 'stale' })
  const calls = []
  const fetchImpl = async url => {
    calls.push(url)
    return new Response(url === releaseDownloadUrl ? archive : Buffer.alloc(newFiles['client.js'].length))
  }
  try {
    await assert.rejects(stageRelease(archiveOptions(stage, archive, fetchImpl)), /sha256 mismatch/)
    assert.deepEqual(calls, [releaseDownloadUrl, `${contentsPrefix}client.js?ref=${SNAPSHOT}`])
    const manifest = manifestFor({ ...newFiles, 'src/a': 'a', 'src/b': 'b', 'src/c': 'c', 'src/d': 'd' })
    await assert.rejects(stageRelease(archiveOptions(stage, archive, fetchImpl, manifest)), /missing 5 signed files/)
    assert.equal(calls.length, 3)
    assert.equal(fs.existsSync(stage), false)
  } finally { fs.rmSync(stage, { recursive: true, force: true }) }
})

await checkAsync('old recovery receipts can verify an earlier signed tag using only the official API', async () => {
  const pkg = makePackage(NEW)
  const data = makeDataDir()
  const nextManifest = manifestFor(newFiles, '1.2.0')
  const nextTagResolver = releaseTagResolverUrl.replace(releaseTag, 'v1.2.0')
  const nextContents = contentsSnapshot.replace(SNAPSHOT, NEXT_SNAPSHOT)
  const calls = []
  const fetchImpl = async url => {
    calls.push(url)
    if (url === releaseLatestUrl) return Response.json({ tag_name: 'v1.2.0' })
    if (url === nextTagResolver) return new Response(NEXT_SNAPSHOT)
    if (url === nextContents) return Response.json(nextManifest)
    if (url === releaseTagResolverUrl) return new Response(SNAPSHOT)
    if (url === contentsSnapshot) return Response.json(newManifest)
    throw new Error('unexpected request')
  }
  try {
    fs.writeFileSync(path.join(data, 'upgrade-state.json'), JSON.stringify({ from: OLD, to: NEW, phase: 'recovery-required' }))
    const updater = new PluginUpdater({ pkgDir: pkg, dataDir: data, runningVersion: NEW, settings: () => ({}), fetchImpl, manifestPublicKey: TEST_PUBLIC_KEY })
    assert.equal((await updater.check()).available, true)
    assert.equal(updater.status().phase, 'complete')
    assert.deepEqual(calls, [releaseLatestUrl, nextTagResolver, nextContents, releaseTagResolverUrl, contentsSnapshot])
  } finally {
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

await checkAsync('apply re-resolves after check and installs only the new immutable snapshot', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const updatedFiles = { ...newFiles, 'index.js': '// second reviewed snapshot\n' }
  const updatedManifest = manifestFor(updatedFiles)
  let resolutions = 0
  const requests = []
  const fetchImpl = async (url, options) => {
    requests.push(String(url))
    if (url === resolverUrl) return new Response(JSON.stringify({ sha: ++resolutions === 1 ? SNAPSHOT : NEXT_SNAPSHOT }))
    const prefix = `https://raw.githubusercontent.com/${REPOSITORY}/${resolutions === 1 ? SNAPSHOT : NEXT_SNAPSHOT}/`
    if (url === prefix + 'feed/manifest.json') return new Response(JSON.stringify(resolutions === 1 ? newManifest : updatedManifest))
    const rel = String(url).slice(prefix.length)
    return new Response((resolutions === 1 ? newFiles : updatedFiles)[rel] ?? 'bad ref', { status: String(url).startsWith(prefix) ? 200 : 404 })
  }
  try {
    const updater = new PluginUpdater({ pkgDir: pkg, dataDir: data, settings: () => ({}), fetchImpl, defaultSources: [rawSource], manifestPublicKey: TEST_PUBLIC_KEY })
    await updater.check()
    assert.equal(updater.manifestUrl, rawSnapshot)
    await updater.apply({ version: NEW, activate: async () => ({ ok: true, version: NEW }) })
    assert.equal(resolutions, 2, 'apply obtains a fresh snapshot, not the old check result')
    assert.equal(updater.manifestUrl, rawSource.replace('/main/', `/${NEXT_SNAPSHOT}/`))
    assert.equal(fs.readFileSync(path.join(pkg, 'index.js'), 'utf8'), updatedFiles['index.js'])
    assert.equal(requests.some(url => url === rawSource), false)
    assert.equal(requests.filter(url => url.includes(`/${SNAPSHOT}/`)).length, 1, 'old snapshot supplies no file to apply')
    assert.equal(updater.status().lastApplied.ok, true)
  } finally {
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

await checkAsync('stageRelease downloads and verifies', async () => {
  const data = makeDataDir()
  const manifest = parseManifest(newManifest)
  const stats = await stageRelease({ manifest, manifestUrl: `${base}/repo/feed/manifest.json`, stageDir: path.join(data, 'stage'), fetchImpl: fetch })
  assert.equal(stats.files, 4)
  assert.equal(stats.reused, false, 'an empty stage is a real download')
  verifyStaged(path.join(data, 'stage'), manifest)
  fs.rmSync(data, { recursive: true, force: true })
})
await checkAsync('a hash mismatch aborts staging', async () => {
  const data = makeDataDir()
  const manifest = parseManifest(corruptManifest)
  await assert.rejects(() => stageRelease({ manifest, manifestUrl: `${corruptBase}/repo/feed/manifest.json`, stageDir: path.join(data, 'stage'), fetchImpl: fetch }), /sha256 mismatch|staging failed/)
  assert.equal(fs.existsSync(path.join(data, 'stage', 'index.js')), false, 'the bad file is never written')
  assert.throws(() => verifyStaged(path.join(data, 'stage'), manifest), /staged file missing/)
  fs.rmSync(data, { recursive: true, force: true })
})
await checkAsync('stageRelease retries a dropped connection and succeeds', async () => {
  const data = makeDataDir()
  const manifest = parseManifest(newManifest)
  let calls = 0
  const flaky = async (url, opts) => {
    calls += 1
    if (calls === 2) throw new TypeError('fetch failed')
    return fetch(url, opts)
  }
  const stats = await stageRelease({ manifest, manifestUrl: `${base}/repo/feed/manifest.json`, stageDir: path.join(data, 'stage'), fetchImpl: flaky })
  assert.equal(stats.files, 4)
  assert.equal(calls, 5, 'exactly one file was retried once')
  verifyStaged(path.join(data, 'stage'), manifest)
  fs.rmSync(data, { recursive: true, force: true })
})
await checkAsync('an integrity failure never retries', async () => {
  const data = makeDataDir()
  const manifest = parseManifest(corruptManifest)
  let calls = 0
  const counting = (url, opts) => { calls += 1; return fetch(url, opts) }
  await assert.rejects(() => stageRelease({ manifest, manifestUrl: `${corruptBase}/repo/feed/manifest.json`, stageDir: path.join(data, 'stage'), fetchImpl: counting }), /sha256 mismatch|staging failed/)
  assert.equal(calls, 4, 'one attempt per file — the trust chain does not get benefit of the doubt')
  fs.rmSync(data, { recursive: true, force: true })
})
// Issue #475: a retry after a late-phase failure (the backup rename throwing
// EPERM, for one) must not re-download the release that already verified —
// each wipe-and-redownload of ~4.8 MB on a CN egress is the "stuck on loading"
// users see. Reuse is only ever granted against this manifest's hashes.
await checkAsync('stageRelease reuses a verified stage instead of re-downloading (issue #475)', async () => {
  const data = makeDataDir()
  const stage = path.join(data, 'stage')
  const manifest = parseManifest(newManifest)
  const source = `${base}/repo/feed/manifest.json`
  let calls = 0
  const counting = (url, opts) => { calls += 1; return fetch(url, opts) }
  try {
    const first = await stageRelease({ manifest, manifestUrl: source, stageDir: stage, fetchImpl: counting })
    assert.equal(first.reused, false)
    const downloaded = calls
    const retry = await stageRelease({ manifest, manifestUrl: source, stageDir: stage, fetchImpl: counting })
    assert.equal(retry.reused, true, 'the verified copy is kept')
    assert.equal(calls, downloaded, 'the retry fetched nothing')
    assert.equal(retry.bytes, manifest.files.reduce((sum, file) => sum + file.size, 0))
    verifyStaged(stage, manifest)
  } finally {
    fs.rmSync(data, { recursive: true, force: true })
  }
})
await checkAsync('a drifted or incomplete stage is re-downloaded, never trusted (issue #475)', async () => {
  const data = makeDataDir()
  const stage = path.join(data, 'stage')
  const manifest = parseManifest(newManifest)
  const source = `${base}/repo/feed/manifest.json`
  let calls = 0
  const counting = (url, opts) => { calls += 1; return fetch(url, opts) }
  try {
    await stageRelease({ manifest, manifestUrl: source, stageDir: stage, fetchImpl: counting })
    // Someone (or a torn write) changed a staged byte: reuse must be refused,
    // and the retry must fetch the whole release again instead of installing it.
    fs.writeFileSync(path.join(stage, 'index.js'), "export const v = 'tampered-in-place'\n")
    calls = 0
    const redone = await stageRelease({ manifest, manifestUrl: source, stageDir: stage, fetchImpl: counting })
    assert.equal(redone.reused, false, 'a drifted stage is not reused as a whole')
    assert.equal(calls, 1, 'only the drifted file is fetched again')
    assert.equal(fs.readFileSync(path.join(stage, 'index.js'), 'utf8'), newFiles['index.js'])
    // A truncated stage — one file missing — is likewise refused.
    fs.rmSync(path.join(stage, 'client.js'), { force: true })
    calls = 0
    const repaired = await stageRelease({ manifest, manifestUrl: source, stageDir: stage, fetchImpl: counting })
    assert.equal(repaired.reused, false, 'an incomplete stage is not reused')
    assert.equal(calls, 1, 'only the missing file is fetched')
    verifyStaged(stage, manifest)
  } finally {
    fs.rmSync(data, { recursive: true, force: true })
  }
})
await checkAsync('PluginUpdater.check detects the newer version', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const updater = new PluginUpdater({ pkgDir: pkg, dataDir: data, settings: () => ({ feedUrl: `${base}/repo/feed/announcements.json` }), fetchImpl: fetch, defaultSources: [`${base}/repo/feed/manifest.json`], manifestPublicKey: TEST_PUBLIC_KEY })
  const status = await updater.check()
  assert.equal(status.available, true)
  assert.equal(status.current, OLD)
  assert.equal(status.latest, NEW)
  fs.rmSync(pkg, { recursive: true, force: true })
  fs.rmSync(data, { recursive: true, force: true })
})
await checkAsync('invalid versions disable a cached offer and fail before staging', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  try {
    const broken = fixtureUpdater(pkg, data, 'v2.0.1')
    await assert.rejects(broken.check(), /running version "v2.0.1"/)
    const updater = fixtureUpdater(pkg, data, OLD + '+build')
    assert.equal((await updater.check()).available, true)
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ version: '2.0' }))
    assert.equal(updater.status().available, false)
    await assert.rejects(updater.apply(), /installed version "2.0"/)
    assert.match(updater.status().error, /installed version "2.0"/)
    assert.equal(updater.status().applying, false)
    assert.equal(fs.existsSync(updater.stageDir), false)
    assert.equal(updaterVersion(pkg), '2.0')
  } finally {
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})
await checkAsync('a changing installed version invalidates an in-flight check', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  try {
    const updater = new PluginUpdater({
      pkgDir: pkg, dataDir: data, settings: () => ({}),
      defaultSources: [rawSnapshot], manifestPublicKey: TEST_PUBLIC_KEY,
      fetchImpl: async () => {
        fs.writeFileSync(path.join(pkg, 'package.json'), newFiles['package.json'])
        return Response.json(newManifest)
      },
    })
    await assert.rejects(updater.check(), /installed version changed/)
    assert.equal(updater.status().available, false)
    assert.equal((await updater.check()).available, false)
  } finally {
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})
await checkAsync('PluginUpdater rejects an unparsable manifest', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const updater = new PluginUpdater({ pkgDir: pkg, dataDir: data, settings: () => ({}), fetchImpl: fetch, defaultSources: [`${badBase}/repo/feed/manifest.json`] })
  await assert.rejects(() => updater.check())
  fs.rmSync(pkg, { recursive: true, force: true })
  fs.rmSync(data, { recursive: true, force: true })
})
await checkAsync('a manifest without a signature is refused', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const unsigned = JSON.parse(JSON.stringify(newManifest))
  delete unsigned.signature
  const unsignedServer = serveFrom({ 'repo/feed/manifest.json': JSON.stringify(unsigned) })
  await new Promise(resolve => unsignedServer.listen(0, '127.0.0.1', resolve))
  const updater = new PluginUpdater({ pkgDir: pkg, dataDir: data, settings: () => ({}), fetchImpl: fetch, defaultSources: [`http://127.0.0.1:${unsignedServer.address().port}/repo/feed/manifest.json`] })
  await assert.rejects(() => updater.check(), /signature/)
  unsignedServer.close()
  fs.rmSync(pkg, { recursive: true, force: true })
  fs.rmSync(data, { recursive: true, force: true })
})
await checkAsync('a manifest tampered after signing is refused', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const tampered = JSON.parse(JSON.stringify(newManifest))
  tampered.version = '9.9.9'
  const tamperedServer = serveFrom({ 'repo/feed/manifest.json': JSON.stringify(tampered) })
  await new Promise(resolve => tamperedServer.listen(0, '127.0.0.1', resolve))
  const updater = new PluginUpdater({ pkgDir: pkg, dataDir: data, settings: () => ({}), fetchImpl: fetch, defaultSources: [`http://127.0.0.1:${tamperedServer.address().port}/repo/feed/manifest.json`] })
  await assert.rejects(() => updater.check(), /signature/)
  tamperedServer.close()
  fs.rmSync(pkg, { recursive: true, force: true })
  fs.rmSync(data, { recursive: true, force: true })
})
await checkAsync('a manifest signed by another key is refused', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const stranger = crypto.generateKeyPairSync('ed25519').privateKey
  const foreign = { ...JSON.parse(JSON.stringify(newManifest)), signature: signManifest(parseManifest(newManifest), stranger) }
  const foreignServer = serveFrom({ 'repo/feed/manifest.json': JSON.stringify(foreign) })
  await new Promise(resolve => foreignServer.listen(0, '127.0.0.1', resolve))
  const updater = new PluginUpdater({ pkgDir: pkg, dataDir: data, settings: () => ({}), fetchImpl: fetch, defaultSources: [`http://127.0.0.1:${foreignServer.address().port}/repo/feed/manifest.json`] })
  await assert.rejects(() => updater.check(), /signature/)
  foreignServer.close()
  fs.rmSync(pkg, { recursive: true, force: true })
  fs.rmSync(data, { recursive: true, force: true })
})
await checkAsync('the feedUrl setting no longer redirects update checks', async () => {
  // Issue #19: a settings value that could point the update channel anywhere
  // was one step from arbitrary code execution. The override now reaches the
  // announcements only; this server answers, but the updater must not call it.
  let hits = 0
  const watched = http.createServer(() => { hits += 1 })
  await new Promise(resolve => watched.listen(0, '127.0.0.1', resolve))
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const updater = new PluginUpdater({
    pkgDir: pkg, dataDir: data,
    settings: () => ({ feedUrl: `http://127.0.0.1:${watched.address().port}/repo/feed/announcements.json` }),
    fetchImpl: fetch, defaultSources: [`${base}/repo/feed/manifest.json`], manifestPublicKey: TEST_PUBLIC_KEY,
  })
  const status = await updater.check()
  assert.equal(status.available, true)
  assert.equal(hits, 0, 'the update check never touched the feed override')
  watched.close()
  fs.rmSync(pkg, { recursive: true, force: true })
  fs.rmSync(data, { recursive: true, force: true })
})
check('stableStringify is key-order independent', () => {
  assert.equal(stableStringify({ b: 1, a: [2, { z: null, y: 'x' }] }), stableStringify({ a: [2, { y: 'x', z: null }], b: 1 }))
})
check('verifyManifestSignature answers false on malformed input', () => {
  assert.equal(verifyManifestSignature(null, TEST_PUBLIC_KEY), false)
  assert.equal(verifyManifestSignature({ version: '1.0.0' }, TEST_PUBLIC_KEY), false)
  assert.equal(verifyManifestSignature({ version: '1.0.0', signature: 'not base64!!' }, TEST_PUBLIC_KEY), false)
  assert.equal(verifyManifestSignature({ ...newManifest }, ''), false, 'an empty pinned key refuses everything')
})
await checkAsync('apply() upgrades the package in place and records history', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const updater = new PluginUpdater({ pkgDir: pkg, dataDir: data, settings: () => ({}), fetchImpl: fetch, defaultSources: [`${base}/repo/feed/manifest.json`], manifestPublicKey: TEST_PUBLIC_KEY })
  const phases = []
  const result = await updater.apply({ activate: async () => ({ ok: true, version: NEW }), onProgress: progress => { if (progress?.phase !== undefined) phases.push(progress.phase) } })
  assert.deepEqual(result, { version: NEW, previous: OLD, activated: true, restartRequired: false, files: 4, bytes: Object.values(newFiles).reduce((sum, body) => sum + Buffer.byteLength(body), 0) })
  assert.equal(updater.currentVersion(), NEW)
  assert.equal(JSON.parse(fs.readFileSync(path.join(pkg, 'package.json'), 'utf8')).version, NEW)
  assert.equal(fs.readFileSync(path.join(pkg, 'index.js'), 'utf8'), newFiles['index.js'])
  assert.ok(fs.existsSync(path.join(pkg, 'src', 'new-deep.js')), 'newly added files land')
  assert.deepEqual(phases, ['download', 'install', 'reload'])
  // the backup holds the previous version
  assert.equal(JSON.parse(fs.readFileSync(path.join(updater.backupDir, 'package.json'), 'utf8')).version, OLD)
  // history is durable
  assert.equal(updater.history.at(-1).ok, true)
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'updates.json'), 'utf8')).applied.at(-1).to, NEW)
  // and the status flips to up-to-date
  assert.equal(updater.status().available, false)
  fs.rmSync(pkg, { recursive: true, force: true })
  fs.rmSync(data, { recursive: true, force: true })
})
await checkAsync('apply() drops files the new release removed', async () => {
  const pkg = makePackage(OLD)
  fs.writeFileSync(path.join(pkg, 'obsolete.js'), 'gone soon\n')
  fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({
    name: 'fake', version: OLD, files: ['index.js', 'client.js', 'package.json', 'obsolete.js'],
  }))
  fs.writeFileSync(path.join(pkg, 'tsconfig.json'), '{"compilerOptions":{"strict":true}}\n')
  // A development install *is* the git working tree, so the repository's own
  // scaffolding sits beside the shipped files: it is not part of any release,
  // and the sweep that drops obsolete files must not eat the test suite or the
  // history directory. The backup must not copy it either.
  fs.mkdirSync(path.join(pkg, 'scripts'), { recursive: true })
  fs.writeFileSync(path.join(pkg, 'scripts', 'picker-test.mjs'), 'kept\n')
  fs.mkdirSync(path.join(pkg, 'feed'), { recursive: true })
  fs.writeFileSync(path.join(pkg, 'feed', 'manifest.json'), '{}\n')
  fs.mkdirSync(path.join(pkg, '.git'), { recursive: true })
  fs.writeFileSync(path.join(pkg, '.git', 'HEAD'), 'ref: refs/heads/main\n')
  // The same protection covers what an ecosystem pack lays down: its catalog
  // records must outlive an in-app upgrade, or the harness's bundle validation
  // loses the ground it stands on. `worker`/`vendor` ship for self-hosters.
  fs.mkdirSync(path.join(pkg, 'catalog'), { recursive: true })
  fs.writeFileSync(path.join(pkg, 'catalog', 'dsh-plugin.json'), '{}\n')
  fs.mkdirSync(path.join(pkg, 'worker'), { recursive: true })
  fs.writeFileSync(path.join(pkg, 'worker', 'worker.js'), 'kept\n')
  fs.mkdirSync(path.join(pkg, 'vendor'), { recursive: true })
  fs.writeFileSync(path.join(pkg, 'vendor', 'lib.js'), 'kept\n')
  const data = makeDataDir()
  const updater = new PluginUpdater({ pkgDir: pkg, dataDir: data, settings: () => ({}), fetchImpl: fetch, defaultSources: [`${base}/repo/feed/manifest.json`], manifestPublicKey: TEST_PUBLIC_KEY })
  await updater.apply({})
  assert.equal(fs.existsSync(path.join(pkg, 'obsolete.js')), false, 'a file absent from the manifest is removed')
  assert.equal(fs.existsSync(path.join(pkg, 'scripts', 'picker-test.mjs')), true, 'the development scaffolding survives')
  assert.equal(fs.existsSync(path.join(pkg, 'feed', 'manifest.json')), true, 'including the feed the manifest is published from')
  assert.equal(fs.existsSync(path.join(pkg, 'catalog', 'dsh-plugin.json')), true, 'the ecosystem pack records survive an upgrade')
  assert.equal(fs.existsSync(path.join(pkg, 'worker', 'worker.js')), true, 'the self-hosted gateway sources survive')
  assert.equal(fs.existsSync(path.join(pkg, 'vendor', 'lib.js')), true, 'vendored sources survive')
  assert.equal(fs.readFileSync(path.join(pkg, 'tsconfig.json'), 'utf8'), '{"compilerOptions":{"strict":true}}\n', 'TypeScript configuration survives an update')
  assert.equal(fs.existsSync(path.join(updater.backupDir, 'tsconfig.json')), false, 'development configuration is not a runtime rollback file')
  assert.equal(fs.existsSync(path.join(pkg, '.git', 'HEAD')), true, 'and the git history')
  assert.equal(fs.existsSync(path.join(updater.backupDir, '.git', 'HEAD')), false, 'the rollback copy holds the package, not the repository')
  fs.rmSync(pkg, { recursive: true, force: true })
  fs.rmSync(data, { recursive: true, force: true })
})
for (const rollback of [false, true]) {
  await checkAsync(`linked development installs never traverse, back up or delete desktop caches (rollback=${rollback})`, async () => {
    const pkg = makePackage(OLD)
    const data = makeDataDir()
    // `packages/standalone/service.mjs` is a shipped runtime file, so the
    // updater may enumerate `packages/standalone/`. The Rust build tree under
    // `packages/desktop/src-tauri/target` is the separate product that must
    // never be traversed, backed up or deleted.
    const cache = path.join(pkg, 'packages', 'desktop', 'src-tauri', 'target')
    const sentinels = {
      'packages/desktop/src-tauri/target/debug/build/example/build_script_build.pdb': 'rust-cache-must-stay-on-original-drive',
      'packages/desktop/src-tauri/target/release/ofm-desktop.exe': 'desktop-program',
      'client/src/local-dev.js': 'development-client-source',
      'contracts/local-dev.json': '{}',
    }
    const originalReadDir = fs.readdirSync
    try {
      for (const [rel, value] of Object.entries(sentinels)) {
        const file = path.join(pkg, ...rel.split('/'))
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, value)
      }
      const desktopDir = path.join(pkg, 'packages', 'desktop')
      fs.readdirSync = (directory, ...args) => {
        if (path.resolve(String(directory)) === cache || path.resolve(String(directory)).startsWith(cache + path.sep)
          || path.resolve(String(directory)) === desktopDir) {
          throw new Error('the updater must not even enumerate separate products or Rust cache')
        }
        return originalReadDir(directory, ...args)
      }
      const updater = fixtureUpdater(pkg, data)
      if (rollback) {
        const result = await updater.apply({ activate: async () => ({
          ok: false, restored: true, restartRequired: true, error: 'controlled activation refusal',
        }) })
        assert.equal(result.restartRequired, true)
        assert.equal(updater.currentVersion(), NEW)
        assert.equal(updater.status().restartRequired, true)
      } else {
        await updater.apply({})
        assert.equal(updater.currentVersion(), NEW)
      }
      assert.equal(fs.existsSync(path.join(updater.backupDir, 'packages', 'desktop')), false)
      for (const [rel, value] of Object.entries(sentinels)) {
        assert.equal(fs.readFileSync(path.join(pkg, ...rel.split('/')), 'utf8'), value)
      }
    } finally {
      fs.readdirSync = originalReadDir
      fs.rmSync(pkg, { recursive: true, force: true })
      fs.rmSync(data, { recursive: true, force: true })
    }
  })
}

await checkAsync('legacy rollback receipts containing Rust caches restore only plugin runtime files', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const backup = path.join(data, 'rollback')
  const rel = 'packages/desktop/src-tauri/target/debug/legacy-cache.pdb'
  try {
    await backupPackage(pkg, backup)
    const cached = Buffer.from('retained historical cache')
    const backupFile = path.join(backup, ...rel.split('/'))
    fs.mkdirSync(path.dirname(backupFile), { recursive: true })
    fs.writeFileSync(backupFile, cached)
    const receiptFile = path.join(backup, '.ofm-backup.json')
    const receipt = JSON.parse(fs.readFileSync(receiptFile, 'utf8'))
    receipt.files.push({ path: rel, size: cached.length, sha256: crypto.createHash('sha256').update(cached).digest('hex') })
    fs.writeFileSync(receiptFile, JSON.stringify(receipt))
    const currentCache = path.join(pkg, ...rel.split('/'))
    fs.mkdirSync(path.dirname(currentCache), { recursive: true })
    fs.writeFileSync(currentCache, 'current Rust cache must stay untouched')
    fs.writeFileSync(path.join(pkg, 'index.js'), 'broken candidate')
    restoreBackup(backup, pkg)
    assert.equal(fs.readFileSync(path.join(pkg, 'index.js'), 'utf8'), oldFiles['index.js'])
    assert.equal(fs.readFileSync(currentCache, 'utf8'), 'current Rust cache must stay untouched')
    assert.deepEqual(fs.readFileSync(backupFile), cached, 'historical cache is retained without deletion or restoration')
  } finally {
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})


// ── package-manager ownership (issue #335) ───────────────────────────────────
// The desktop "real directory" install adds the plugin to the profile's
// `dependencies`, so pnpm owns `<profile>/node_modules/dsh-our-free-model`.
// With the default `distribution: self` the in-app upgrader would be a second
// writer on that directory; it must refuse instead of corrupting the install.
// Both signals are read beside the profile root, two levels above the package.
function makeProfilePackage(version = OLD) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-profile-'))
  const pkg = path.join(profile, 'node_modules', 'dsh-our-free-model')
  fs.mkdirSync(pkg, { recursive: true })
  for (const [rel, body] of Object.entries(version === OLD ? oldFiles : newFiles)) {
    const target = path.join(pkg, rel)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, body)
  }
  return { profile, pkg }
}
// A real `pnpm-lock.yaml` importer record for this package (lockfileVersion 9).
const PNPM_LOCKFILE = [
  "lockfileVersion: '9.0'",
  '',
  'importers:',
  '',
  '  .:',
  '    dependencies:',
  '      dsh-our-free-model:',
  '        specifier: file:../dsh-our-free-model-2.3.0.tgz',
  '        version: file:../dsh-our-free-model-2.3.0.tgz',
  '',
].join('\n')
check('signal 1: a pnpm-lock.yaml specifier for the package marks it as pnpm-owned', () => {
  const { profile, pkg } = makeProfilePackage()
  try {
    fs.writeFileSync(path.join(profile, 'pnpm-lock.yaml'), PNPM_LOCKFILE)
    assert.equal(isPackageManagerOwned(pkg), true)
  } finally { fs.rmSync(profile, { recursive: true, force: true }) }
})
check('signal 2: a hoistedLocations entry in .modules.yaml marks it as pnpm-owned', () => {
  const { profile, pkg } = makeProfilePackage()
  try {
    fs.writeFileSync(path.join(profile, 'node_modules', '.modules.yaml'), JSON.stringify({
      layoutVersion: 5,
      nodeLinker: 'hoisted',
      hoistedLocations: { 'dsh-our-free-model@file:../dsh-our-free-model-2.3.0.tgz': ['node_modules/dsh-our-free-model'] },
    }, undefined, 2))
    assert.equal(isPackageManagerOwned(pkg), true)
  } finally { fs.rmSync(profile, { recursive: true, force: true }) }
})
check('scoped layout: the profile root is found above the @scope directory', () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-scoped-profile-'))
  const pkg = path.join(profile, 'node_modules', '@ebony-vinyl', 'dsh-our-free-model')
  fs.mkdirSync(pkg, { recursive: true })
  try {
    assert.equal(profileDirOf(pkg), profile)
    assert.equal(profileDirOf(path.join(profile, 'node_modules', 'dsh-our-free-model')), profile)
  } finally { fs.rmSync(profile, { recursive: true, force: true }) }
})
check('scoped layout: a quoted lockfile key marks the scoped package as pnpm-owned', () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-scoped-lock-'))
  const pkg = path.join(profile, 'node_modules', '@ebony-vinyl', 'dsh-our-free-model')
  fs.mkdirSync(pkg, { recursive: true })
  try {
    fs.writeFileSync(path.join(profile, 'pnpm-lock.yaml'), [
      "lockfileVersion: '9.0'",
      '',
      'importers:',
      '',
      '  .:',
      '    dependencies:',
      "      '@ebony-vinyl/dsh-our-free-model':",
      '        specifier: 2.8.3',
      '        version: 2.8.3',
      '',
    ].join('\n'))
    assert.equal(isPackageManagerOwned(pkg, '@ebony-vinyl/dsh-our-free-model'), true)
    assert.equal(isPackageManagerOwned(pkg), false, 'the bare PACKAGE_NAME must not match a scoped key')
  } finally { fs.rmSync(profile, { recursive: true, force: true }) }
})
check('scoped layout: .modules.yaml hoistedLocations is read beside the profile root', () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-scoped-modules-'))
  const pkg = path.join(profile, 'node_modules', '@ebony-vinyl', 'dsh-our-free-model')
  fs.mkdirSync(pkg, { recursive: true })
  try {
    fs.writeFileSync(path.join(profile, 'node_modules', '.modules.yaml'), JSON.stringify({
      layoutVersion: 5,
      nodeLinker: 'hoisted',
      hoistedLocations: { '@ebony-vinyl/dsh-our-free-model@2.8.3': ['node_modules/@ebony-vinyl/dsh-our-free-model'] },
    }, undefined, 2))
    assert.equal(isPackageManagerOwned(pkg, '@ebony-vinyl/dsh-our-free-model'), true)
  } finally { fs.rmSync(profile, { recursive: true, force: true }) }
})
// The real linker matrix (issue #343 review). An isolated install lives in
// pnpm's store: <profile>/node_modules/.pnpm/<name>@<version>/node_modules/<name>.
// Walking to the first node_modules on the way up stops inside the store, so the
// lockfile lookup never reaches the profile and an owned install is upgraded as
// if it were self-managed.
check('isolated linker: the profile root sits above .pnpm and the package is owned', () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-isolated-'))
  const pkg = path.join(profile, 'node_modules', '.pnpm', 'dsh-our-free-model@2.8.3', 'node_modules', 'dsh-our-free-model')
  fs.mkdirSync(pkg, { recursive: true })
  try {
    fs.writeFileSync(path.join(profile, 'pnpm-lock.yaml'), PNPM_LOCKFILE)
    assert.equal(profileDirOf(pkg), profile)
    assert.equal(isPackageManagerOwned(pkg), true, 'an isolated store copy is still pnpm-owned')
  } finally { fs.rmSync(profile, { recursive: true, force: true }) }
})
check('isolated linker: a scoped store copy resolves the same profile root', () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-isolated-scoped-'))
  const pkg = path.join(profile, 'node_modules', '.pnpm', '@ebony-vinyl+dsh-our-free-model@2.8.3', 'node_modules', '@ebony-vinyl', 'dsh-our-free-model')
  fs.mkdirSync(pkg, { recursive: true })
  try {
    fs.writeFileSync(path.join(profile, 'pnpm-lock.yaml'), [
      "lockfileVersion: '9.0'",
      '',
      'importers:',
      '',
      '  .:',
      '    dependencies:',
      "      '@ebony-vinyl/dsh-our-free-model':",
      '        specifier: link:vendor/dsh-our-free-model',
      '        version: link:vendor/dsh-our-free-model',
      '',
    ].join('\n'))
    assert.equal(profileDirOf(pkg), profile)
    assert.equal(isPackageManagerOwned(pkg, '@ebony-vinyl/dsh-our-free-model'), false, 'a link: copy is not owned, including in the store')
  } finally { fs.rmSync(profile, { recursive: true, force: true }) }
})
check('a dependency copy nested inside the package keeps the outer profile root', () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-nested-'))
  const nested = path.join(profile, 'node_modules', 'dsh-our-free-model', 'node_modules', 'fast-lane')
  fs.mkdirSync(nested, { recursive: true })
  try {
    assert.equal(profileDirOf(nested), profile)
  } finally { fs.rmSync(profile, { recursive: true, force: true }) }
})
check('a path outside any node_modules falls back to its parent', () => {
  assert.equal(profileDirOf(path.join(os.tmpdir(), 'somewhere', 'pkg')), path.join(os.tmpdir(), 'somewhere'))
})
check('a package installed directly under a filesystem root keeps an absolute profile', () => {
  const root = path.parse(process.cwd()).root
  assert.equal(profileDirOf(path.join(root, 'node_modules', 'dsh-our-free-model')), root)
})
check('workspace copied virtual-store bytes remain pnpm-owned without a root importer or hard links', () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-workspace-store-'))
  try {
    for (const name of ['dsh-our-free-model', '@ebony-vinyl/dsh-our-free-model']) {
      const pkg = path.join(profile, 'node_modules', '.pnpm', name.replace('/', '+') + '@2.9.2', 'node_modules', ...name.split('/'))
      fs.mkdirSync(pkg, { recursive: true })
      fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ name, version: '2.9.2' }))
      fs.writeFileSync(path.join(profile, 'pnpm-lock.yaml'), `lockfileVersion: '9.0'\nimporters:\n  apps/profile:\n    dependencies:\n      '${name}':\n        specifier: file:fixture.tgz\n        version: file:fixture.tgz\n`)
      fs.writeFileSync(path.join(profile, 'node_modules', '.modules.yaml'), 'layoutVersion: 5\nvirtualStoreDir: .pnpm\nhoistedDependencies: {}\n')
      assert.equal(fs.statSync(path.join(pkg, 'package.json')).nlink, 1)
      assert.equal(isPackageManagerOwned(pkg, name), true)
      if (name === 'dsh-our-free-model') assert.equal(installationIsManaged(pkg), true)
    }
  } finally { fs.rmSync(profile, { recursive: true, force: true }) }
})
check('cross-importer: a workspace sub-package entry is not the profile ownership', () => {
  // The profile's own importer only declares another plugin; a workspace
  // sub-package declares ours. Its bytes are not installed into the profile's
  // node_modules, so the profile never handed this install to pnpm.
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-cross-import-'))
  const pkg = path.join(profile, 'node_modules', 'dsh-our-free-model')
  fs.mkdirSync(pkg, { recursive: true })
  try {
    fs.writeFileSync(path.join(profile, 'pnpm-lock.yaml'), [
      "lockfileVersion: '9.0'", '',
      'importers:', '',
      '  .:', '    dependencies:',
      '      some-other-plugin:', '        specifier: 1.0.0', '        version: 1.0.0', '',
      '  packages/app:', '    dependencies:',
      '      dsh-our-free-model:', '        specifier: file:./vendor/x.tgz', '        version: file:./vendor/x.tgz', '',
    ].join('\n'))
    assert.equal(isPackageManagerOwned(pkg), false, 'a sub-package importer must not decide profile ownership')
  } finally { fs.rmSync(profile, { recursive: true, force: true }) }
})
check('root importer: a specifier in the profile importer still marks ownership', () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-root-import-'))
  const pkg = path.join(profile, 'node_modules', 'dsh-our-free-model')
  fs.mkdirSync(pkg, { recursive: true })
  try {
    fs.writeFileSync(path.join(profile, 'pnpm-lock.yaml'), PNPM_LOCKFILE)
    assert.equal(isPackageManagerOwned(pkg), true)
  } finally { fs.rmSync(profile, { recursive: true, force: true }) }
})
check('v6 lockfile: top-level dependencies still count as the root scope', () => {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-v6-'))
  const pkg = path.join(profile, 'node_modules', 'dsh-our-free-model')
  fs.mkdirSync(pkg, { recursive: true })
  try {
    fs.writeFileSync(path.join(profile, 'pnpm-lock.yaml'), [
      "lockfileVersion: '6.0'", '',
      'dependencies:', '  dsh-our-free-model:',
      '    specifier: file:./vendor/x.tgz', '    version: file:./vendor/x.tgz', '',
    ].join('\n'))
    assert.equal(isPackageManagerOwned(pkg), true)
  } finally { fs.rmSync(profile, { recursive: true, force: true }) }
})
check('a plain distribution: self install is not pnpm-owned', () => {
  const { profile, pkg } = makeProfilePackage()
  try {
    // A `node_modules/` directory inside the copy is deliberately not a signal:
    // under pnpm's hoisted linker the tarball dependency installs without one.
    fs.mkdirSync(path.join(pkg, 'node_modules', 'dep'), { recursive: true })
    assert.equal(isPackageManagerOwned(pkg), false, 'a nested node_modules/ inside the copy is not a signal')
    fs.writeFileSync(path.join(profile, 'pnpm-lock.yaml'), "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      some-other-plugin:\n        specifier: 1.0.0\n        version: 1.0.0\n")
    assert.equal(isPackageManagerOwned(pkg), false, 'another package in the lockfile is not a signal')
  } finally { fs.rmSync(profile, { recursive: true, force: true }) }
})
check('a link: specifier is not byte ownership (pnpm owns the junction, not the files)', () => {
  // The safe way to keep `distribution: self` next to a `dependencies` entry:
  // the plugin tree lives in a real directory inside the profile and the
  // dependency is a relative `link:`. pnpm then records no version and no
  // integrity for it, so it has no source to re-extract and the in-app
  // upgrader stays the only writer of those bytes. Refusing here would kill
  // the only self-upgrade shape that survives a full install. See #335.
  const { profile, pkg } = makeProfilePackage()
  try {
    fs.writeFileSync(path.join(profile, 'pnpm-lock.yaml'), [
      "lockfileVersion: '9.0'",
      '',
      'importers:',
      '',
      '  .:',
      '    dependencies:',
      '      dsh-our-free-model:',
      '        specifier: link:vendor/dsh-our-free-model',
      '        version: link:vendor/dsh-our-free-model',
      '',
    ].join('\n'))
    assert.equal(isPackageManagerOwned(pkg), false, 'a link: specifier records no bytes for pnpm to own')
  } finally { fs.rmSync(profile, { recursive: true, force: true }) }
})
await checkAsync('apply() refuses to self-upgrade a pnpm-owned install', async () => {
  const { profile, pkg } = makeProfilePackage(OLD)
  const data = makeDataDir()
  let fetched = 0
  try {
    fs.writeFileSync(path.join(profile, 'pnpm-lock.yaml'), PNPM_LOCKFILE)
    const updater = new PluginUpdater({
      pkgDir: pkg, dataDir: data, settings: () => ({}),
      fetchImpl: async () => { fetched += 1; throw new Error('the refusal must happen before any fetch') },
      defaultSources: [`${base}/repo/feed/manifest.json`], manifestPublicKey: TEST_PUBLIC_KEY,
    })
    await assert.rejects(() => updater.apply({}), error => {
      assert.match(error.message, /owned by pnpm/)
      assert.match(error.message, /reinstall/)
      assert.equal(error.statusCode, 409, 'the refusal carries the settings-API refusal status')
      return true
    })
    assert.equal(fetched, 0, 'no manifest is fetched for a refused install')
    assert.equal(updaterVersion(pkg), OLD, 'the installed package is untouched')
    assert.equal(fs.existsSync(path.join(data, 'upgrade-stage')), false, 'nothing is staged')
    assert.equal(updater.history.length, 0, 'a refusal is not a failed upgrade')
  } finally {
    fs.rmSync(profile, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})
await checkAsync('a failed apply leaves the installed package and history consistent', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  // The corrupt server's bytes never hash-verify, so staging aborts before the
  // installed package is touched; the failure lands in the history log.
  const updater = new PluginUpdater({ pkgDir: pkg, dataDir: data, settings: () => ({}), fetchImpl: fetch, defaultSources: [`${corruptBase}/repo/feed/manifest.json`], manifestPublicKey: TEST_PUBLIC_KEY })
  await assert.rejects(() => updater.apply({}), /staging failed/)
  assert.equal(updater.currentVersion(), OLD)
  assert.equal(fs.readFileSync(path.join(pkg, 'index.js'), 'utf8'), oldFiles['index.js'])
  assert.equal(updater.history.at(-1).ok, false)
  assert.equal(JSON.parse(fs.readFileSync(path.join(data, 'updates.json'), 'utf8')).applied.at(-1).ok, false)
  assert.equal(fs.existsSync(path.join(data, 'upgrade-stage', 'index.js')), false, 'the rejected file is not staged')
  fs.rmSync(pkg, { recursive: true, force: true })
  fs.rmSync(data, { recursive: true, force: true })
})
await checkAsync('restoreBackup recovers a mixed install state', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const backupDir = path.join(data, 'rollback')
  await backupPackage(pkg, backupDir)
  // Simulate a swap that got half-way: some new files in, one overwritten.
  fs.writeFileSync(path.join(pkg, 'index.js'), newFiles['index.js'])
  fs.mkdirSync(path.join(pkg, 'src'), { recursive: true })
  fs.writeFileSync(path.join(pkg, 'src', 'new-deep.js'), newFiles['src/new-deep.js'])
  restoreBackup(backupDir, pkg)
  assert.equal(updaterVersion(pkg), OLD)
  assert.equal(fs.readFileSync(path.join(pkg, 'index.js'), 'utf8'), oldFiles['index.js'])
  assert.equal(fs.readFileSync(path.join(pkg, 'client.js'), 'utf8'), oldFiles['client.js'])
  assert.equal(fs.existsSync(path.join(pkg, 'src', 'new-deep.js')), false, 'files the old version never had are gone')
  fs.rmSync(pkg, { recursive: true, force: true })
  fs.rmSync(data, { recursive: true, force: true })
})
await checkAsync('restoreBackup refuses to wipe a package with no rollback copy', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  // This install never applied an update, so the rollback directory does not
  // exist — the restore must decline instead of emptying the package.
  const backupDir = path.join(data, 'rollback')
  assert.throws(() => restoreBackup(backupDir, pkg), /no rollback copy/)
  assert.equal(fs.readFileSync(path.join(pkg, 'index.js'), 'utf8'), oldFiles['index.js'], 'the installed package is untouched')
  assert.equal(fs.readFileSync(path.join(pkg, 'client.js'), 'utf8'), oldFiles['client.js'], 'no file was deleted')
  fs.rmSync(pkg, { recursive: true, force: true })
  fs.rmSync(data, { recursive: true, force: true })
})
await checkAsync('channel runtime bytes are backed up and restored without sweeping vendor sources', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const backup = path.join(data, 'rollback')
  const assets = {
    'vendor/channel-pack/pack.js': Buffer.from('export const pack = "old";\n'),
    'vendor/channel-pack/qoder-auth-wasm.wasm': Buffer.from([0, 97, 115, 109, 1, 0, 0, 0]),
    'vendor/channel-pack/NOTICE.md': Buffer.from('old notice\n'),
    'vendor/channel-pack/LICENSE': Buffer.from('old license\n'),
  }
  try {
    for (const [rel, bytes] of Object.entries(assets)) {
      const file = path.join(pkg, rel)
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, bytes)
    }
    const source = path.join(pkg, 'vendor/channel-pack/src/index.ts')
    fs.mkdirSync(path.dirname(source), { recursive: true })
    fs.writeFileSync(source, 'development source\n')
    await backupPackage(pkg, backup)
    for (const [rel, bytes] of Object.entries(assets)) {
      assert.deepEqual(fs.readFileSync(path.join(backup, rel)), bytes, `${rel} is backed up byte-for-byte`)
      fs.writeFileSync(path.join(pkg, rel), 'new incompatible runtime')
    }
    assert.equal(fs.existsSync(path.join(backup, 'vendor/channel-pack/src/index.ts')), false)
    restoreBackup(backup, pkg)
    for (const [rel, bytes] of Object.entries(assets)) assert.deepEqual(fs.readFileSync(path.join(pkg, rel)), bytes)
    assert.equal(fs.readFileSync(source, 'utf8'), 'development source\n')
    // A release that drops the pack must also drop those runtime files while
    // retaining development scaffolding, even after package.json is replaced.
    const stage = path.join(data, 'stage')
    fs.mkdirSync(stage)
    fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ version: NEW }))
    await installStaged(stage, pkg, ['package.json'])
    for (const rel of Object.keys(assets)) assert.equal(fs.existsSync(path.join(pkg, rel)), false)
    assert.equal(fs.readFileSync(source, 'utf8'), 'development source\n')
  } finally {
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})
await checkAsync('rollback from a failed 1.x to 2.x swap removes newly added channel runtime', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  try {
    const backup = path.join(data, 'rollback')
    await backupPackage(pkg, backup)
    fs.mkdirSync(path.join(pkg, 'vendor/channel-pack'), { recursive: true })
    fs.writeFileSync(path.join(pkg, 'vendor/channel-pack/pack.js'), 'new pack')
    fs.writeFileSync(path.join(pkg, 'vendor/channel-pack/qoder-auth-wasm.wasm'), Buffer.from([0, 1, 2]))
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ version: '2.0.0', files: ['index.js', 'client.js', 'package.json'] }))
    restoreBackup(backup, pkg)
    assert.equal(updaterVersion(pkg), OLD)
    assert.equal(fs.existsSync(path.join(pkg, 'vendor/channel-pack/pack.js')), false)
    assert.equal(fs.existsSync(path.join(pkg, 'vendor/channel-pack/qoder-auth-wasm.wasm')), false)
  } finally {
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})
await checkAsync('restoreBackup reports copy failures and still restores the rest', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const backupDir = path.join(data, 'rollback')
  await backupPackage(pkg, backupDir)
  // A directory squatting where a file belongs makes copyFileSync fail
  // (EISDIR) without depending on platform-specific lock semantics.
  fs.rmSync(path.join(pkg, 'client.js'), { force: true })
  fs.mkdirSync(path.join(pkg, 'client.js'), { recursive: true })
  assert.throws(() => restoreBackup(backupDir, pkg), /rollback incomplete.*client\.js/s)
  assert.equal(fs.readFileSync(path.join(pkg, 'index.js'), 'utf8'), oldFiles['index.js'], 'the other files were still put back')
  fs.rmSync(pkg, { recursive: true, force: true })
  fs.rmSync(data, { recursive: true, force: true })
})
await checkAsync('rollback restores a read-only file without deleting the remaining installed copy', async () => {
  if (process.getuid?.() === 0) return
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const backupDir = path.join(data, 'rollback')
  const target = path.join(pkg, 'index.js')
  try {
    await backupPackage(pkg, backupDir)
    fs.writeFileSync(target, newFiles['index.js'])
    fs.chmodSync(target, 0o444)
    const mode = fs.statSync(target).mode
    restoreBackup(backupDir, pkg)
    assert.equal(fs.readFileSync(target, 'utf8'), oldFiles['index.js'])
    assert.equal(fs.readFileSync(path.join(pkg, 'client.js'), 'utf8'), oldFiles['client.js'])
    assert.equal(fs.statSync(target).mode, mode, 'successful recovery must restore the original file permissions')
  } finally {
    fs.chmodSync(target, 0o644)
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})
await checkAsync('failed permission retry restores the original file mode and keeps installed bytes', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const backupDir = path.join(data, 'rollback')
  const target = path.join(pkg, 'index.js')
  const rename = fs.renameSync
  try {
    await backupPackage(pkg, backupDir)
    fs.writeFileSync(target, newFiles['index.js'])
    fs.chmodSync(target, 0o555)
    const mode = fs.statSync(target).mode
    let attempts = 0
    fs.renameSync = (source, destination, ...args) => {
      if (destination === target) {
        const code = ++attempts === 1 ? 'EACCES' : 'EBUSY'
        throw Object.assign(new Error(code), { code })
      }
      return rename(source, destination, ...args)
    }
    assert.throws(() => restoreBackup(backupDir, pkg), /rollback incomplete.*EBUSY/)
    assert.equal(attempts, 2)
    assert.equal(fs.statSync(target).mode, mode, 'unsuccessful recovery must not leave new permission bits')
    assert.equal(fs.readFileSync(target, 'utf8'), newFiles['index.js'])
    assert.equal(fs.readFileSync(path.join(pkg, 'client.js'), 'utf8'), oldFiles['client.js'])
  } finally {
    fs.renameSync = rename
    fs.chmodSync(target, 0o644)
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})
await checkAsync('installStaged + verifyInstalled accept a good stage', async () => {
  const pkg = makePackage(OLD)
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-stage-'))
  for (const [rel, body] of Object.entries(newFiles)) {
    const target = path.join(stage, rel)
    fs.mkdirSync(path.dirname(target), { recursive: true })
    fs.writeFileSync(target, body)
  }
  const manifest = parseManifest(newManifest)
  await installStaged(stage, pkg, manifest.files.map(file => file.path))
  verifyInstalled(pkg, manifest)
  fs.rmSync(pkg, { recursive: true, force: true })
  fs.rmSync(stage, { recursive: true, force: true })
})

function fixtureUpdater(pkg, data, runningVersion = OLD, processEpoch) {
  return new PluginUpdater({
    pkgDir: pkg, dataDir: data, runningVersion, processEpoch, settings: () => ({}),
    defaultSources: [`${base}/repo/feed/manifest.json`], manifestPublicKey: TEST_PUBLIC_KEY,
  })
}

await checkAsync('a re-signed same-version manifest is not an update offer and cannot be applied', async () => {
  /* The repo's main branch is the live update source, so "same version, new
     hashes" used to mean every push silently shipped to every self-managed
     install. Availability is version order only now, and apply() refuses an
     equal version so a direct API call cannot bypass that. */
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const files = { ...newFiles, 'package.json': JSON.stringify({ name: 'fake', version: OLD }), 'index.js': "export const v = 'same-version content update'\n" }
  const unsigned = { ...manifestFor(files), version: OLD }
  const manifest = { ...unsigned, signature: signManifest(parseManifest(unsigned), testPrivateKey) }
  const fixture = snapshotFetch({ manifest, files })
  const updater = new PluginUpdater({ pkgDir: pkg, dataDir: data, runningVersion: OLD, settings: () => ({}), fetchImpl: fixture.fetchImpl, defaultSources: [rawSnapshot], manifestPublicKey: TEST_PUBLIC_KEY })
  try {
    assert.equal((await updater.check()).available, false, 'same version is never offered as an update')
    assert.equal(updater.status().available, false)
    await assert.rejects(
      () => updater.apply({ activate: async () => ({ ok: true, version: OLD }) }),
      /already installed; bump the version/,
    )
    assert.equal(updaterVersion(pkg), OLD)
    assert.doesNotMatch(fs.readFileSync(path.join(pkg, 'index.js'), 'utf8'), /same-version content update/)
  } finally { fs.rmSync(pkg, { recursive: true, force: true }); fs.rmSync(data, { recursive: true, force: true }) }
})

await checkAsync('a failed recheck retains the known target and a successful retry clears the error (issue #148)', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  let unavailable = false
  const updater = new PluginUpdater({
    pkgDir: pkg, dataDir: data, runningVersion: OLD, settings: () => ({}),
    defaultSources: [`${base}/repo/feed/manifest.json`], manifestPublicKey: TEST_PUBLIC_KEY,
    fetchImpl: (url, options) => unavailable
      ? Promise.resolve(new Response(null, { status: 503 })) : fetch(url, options),
  })
  try {
    await updater.check()
    unavailable = true
    await assert.rejects(() => updater.apply(), /HTTP 503/)
    assert.equal(updater.status().lastApplied.to, NEW)
    assert.equal(updater.status().lastApplied.ok, false)
    assert.equal(updaterVersion(pkg), OLD)
    unavailable = false
    await updater.apply({ activate: async () => ({ ok: true, version: NEW }) })
    assert.equal(updater.status().lastApplied.ok, true)
    assert.equal(updater.status().error, '')
  } finally {
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

/** Host loader stand-in; the real selfReload still performs every transition. */
function reloadHost(mode, pkgDir) {
  const previous = { apply() {}, version: OLD }
  const replacement = { apply() {}, version: NEW }
  let running = previous
  const parent = { registry: { plugin(callback) {
    running = callback
    return { ctx: { fiber: { await: async () => {
      if (callback === replacement && ['startup-failure', 'restore-failure'].includes(mode)) throw new Error('replacement startup refused')
      if (callback === previous && mode === 'restore-failure') throw new Error('previous runtime restore refused')
    } } } }
  } } }
  const fiber = { uid: 1, parent, _config: {}, await: async () => {} }
  return {
    running: () => running,
    ctx: {
      fiber: { runtime: { callback: previous } },
      registry: {
        get: callback => {
          if (mode === 'registry-failure') throw new Error('registry unavailable')
          return callback === previous ? { fibers: [fiber] } : undefined
        },
        delete: callback => { if (running === callback) running = undefined },
      },
      loader: {
        internal: { loadCache: new Map([[pathToFileURL(path.join(pkgDir, 'index.js')).href, { source: 'reload fixture cache' }]]) },
        unwrapExports: value => value,
        import: async () => {
          if (mode === 'import-failure') throw new Error('replacement import refused')
          if (mode === 'stale-cache') return previous
          return replacement
        },
      },
    },
  }
}

for (const mode of ['registry-failure', 'import-failure', 'startup-failure', 'restore-failure', 'stale-cache', 'success']) {
  await checkAsync(`upgrade includes real hot reload outcome: ${mode}`, async () => {
    const pkg = makePackage(OLD)
    const data = makeDataDir()
    const updater = fixtureUpdater(pkg, data)
    const host = reloadHost(mode, pkg)
    let successor
    try {
      const operation = updater.apply({ activate: async () => {
        successor = fixtureUpdater(pkg, data, NEW)
        assert.equal(successor.status().applying, true, 'the successor sees the same in-flight upgrade')
        assert.equal(successor.status().lastApplied, undefined, 'no premature success record')
        await assert.rejects(() => successor.apply(), /already running/)
        return selfReload(host.ctx, { logger: {}, packageUrl: packageUrlOf(pathToFileURL(path.join(pkg, 'index.js')).href), entryUrl: entryUrlOf(pathToFileURL(path.join(pkg, 'index.js')).href), expectedVersion: NEW })
      } })
      if (mode === 'success') {
        await operation
        assert.equal(host.running().version, NEW)
        assert.equal(updaterVersion(pkg), NEW)
        assert.equal(successor.status().lastApplied.ok, true, 'the successor observes the committed history')
        assert.equal(successor.status().lastApplied.activated, true)
        assert.equal(successor.status().recoveryRequired, false)
      } else if (mode === 'restore-failure') {
        await assert.rejects(() => operation, /replacement|restore failed|activation version mismatch/)
        assert.equal(updaterVersion(pkg), OLD)
        assert.equal(updater.status().lastApplied.ok, false)
        assert.equal(updater.status().recoveryRequired, true)
        assert.equal(updater.status().applying, false)
      } else if (mode === 'registry-failure' || mode === 'import-failure' || mode === 'startup-failure') {
        await assert.rejects(operation, /previous files restored/)
        assert.equal(updaterVersion(pkg), OLD)
        assert.equal(host.running().version, OLD)
        assert.equal(updater.status().phase, 'rolled-back')
        assert.equal(updater.status().lastApplied.ok, false)
      } else {
        const result = await operation
        assert.equal(result.restartRequired, true)
        assert.equal(result.activated, false)
        assert.equal(updaterVersion(pkg), NEW, 'verified new files stay installed for host restart')
        assert.equal(updater.status().lastApplied, undefined, 'waiting for a cold start is not a success')
        assert.equal(updater.status().restartRequired, true)
        assert.equal(updater.status().recoveryRequired, false)
        assert.equal(host.running().version, OLD, 'the live old generation stays intact')
      }
    } finally {
      fs.rmSync(pkg, { recursive: true, force: true })
      fs.rmSync(data, { recursive: true, force: true })
    }
  })
}

for (const returnedVersion of [OLD, undefined]) {
  await checkAsync(`activation cannot commit an unconfirmed target version (${returnedVersion ?? 'missing'})`, async () => {
    const pkg = makePackage(OLD)
    const data = makeDataDir()
    const updater = fixtureUpdater(pkg, data)
    try {
      await assert.rejects(() => updater.apply({ activate: async () => ({ ok: true, version: returnedVersion }) }),
        /activation version mismatch/)
      assert.equal(updaterVersion(pkg), OLD)
      assert.equal(updater.status().lastApplied.ok, false)
      assert.equal(updater.status().phase, 'recovery-required', 'an unconfirmed old runtime still requires recovery')
      assert.equal(updater.status().recoveryRequired, true)
    } finally {
      fs.rmSync(pkg, { recursive: true, force: true })
      fs.rmSync(data, { recursive: true, force: true })
    }
  })
}

await checkAsync('reload and rollback failures remain visible across instances and restarts', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const updater = fixtureUpdater(pkg, data)
  const host = reloadHost('import-failure', pkg)
  const original = fs.copyFileSync
  try {
    fs.copyFileSync = (from, to, ...args) => {
      if (String(from).startsWith(updater.backupDir + path.sep) && to === path.join(pkg, 'package.json.ofm-old')) {
        throw Object.assign(new Error('EPERM: restoration refused'), { code: 'EPERM' })
      }
      return original(from, to, ...args)
    }
    await assert.rejects(updater.apply({ activate: () => selfReload(host.ctx, { logger: {}, packageUrl: packageUrlOf(pathToFileURL(path.join(pkg, 'index.js')).href), entryUrl: entryUrlOf(pathToFileURL(path.join(pkg, 'index.js')).href) }) }), /rollback also failed/)
    const status = fixtureUpdater(pkg, data, OLD, updater.deps.processEpoch).status()
    assert.equal(status.current, OLD)
    assert.equal(status.installedVersion, NEW)
    assert.equal(status.versionMismatch, true)
    assert.equal(status.restartRequired, false)
    assert.equal(status.recoveryRequired, true)
    assert.equal(status.applying, false, 'a terminated attempt is not permanently busy')
    assert.equal(status.lastApplied.ok, false)
    assert.equal(status.lastApplied.to, NEW)
    assert.equal(updaterVersion(updater.backupDir), OLD, 'the retained prior copy remains available if needed')
    await assert.rejects(() => fixtureUpdater(pkg, data).apply(), /requires recovery/)
  } finally {
    fs.copyFileSync = original
  }
  // A manual restore followed by a fresh old runtime and a check is sufficient
  // to clear the blocker, but only when every retained byte matches.
  try {
    restoreBackup(updater.backupDir, pkg)
    const restarted = fixtureUpdater(pkg, data)
    await restarted.check()
    assert.equal(restarted.status().recoveryRequired, false)
    assert.equal(restarted.status().phase, 'rolled-back')
    await restarted.apply({ activate: async () => ({ ok: true, version: NEW }) })
    assert.equal(restarted.status().lastApplied.ok, true)
  } finally {
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

for (const denyRollback of [false, true]) {
  await checkAsync(`partial installation failure verifies rollback (denied=${denyRollback})`, async () => {
    const pkg = makePackage(OLD)
    const data = makeDataDir()
    const updater = fixtureUpdater(pkg, data)
    const original = fs.copyFileSync
    try {
      fs.copyFileSync = (from, to, ...args) => {
        if (to === path.join(pkg, 'client.js.ofm-new')
          || (denyRollback && to === path.join(pkg, 'package.json.ofm-old') && String(from).startsWith(updater.backupDir + path.sep))) {
          throw Object.assign(new Error('EBUSY: injected file refusal'), { code: 'EBUSY' })
        }
        return original(from, to, ...args)
      }
      await assert.rejects(() => updater.apply(), denyRollback ? /rollback also failed/ : /previous files restored/)
      assert.equal(updaterVersion(pkg), denyRollback ? NEW : OLD)
      assert.equal(updater.status().phase, denyRollback ? 'recovery-required' : 'rolled-back')
      assert.equal(updater.status().errorCode, denyRollback ? 'UPDATE_ROLLBACK_INCOMPLETE' : 'UPDATE_FILE_LOCKED')
      assert.equal(updater.status().recoveryRequired, denyRollback)
      assert.equal(updater.status().lastApplied.ok, false)
      if (denyRollback) {
        // A failed rollback must leave the recovery entry, not expose the
        // original entry with a mixture of old and new dependencies.
        const entry = path.join(pkg, 'index.js')
        assert.notEqual(fs.readFileSync(entry, 'utf8'), oldFiles['index.js'])
        fs.copyFileSync = original
        await import(pathToFileURL(entry).href)
        updater.reconcileRecovery()
        assert.equal(updater.status().phase, 'rolled-back')
        assert.equal(updaterVersion(pkg), OLD)
      }
      assert.equal(fs.readFileSync(path.join(pkg, 'index.js'), 'utf8'), oldFiles['index.js'])
    } finally {
      fs.copyFileSync = original
      fs.rmSync(pkg, { recursive: true, force: true })
      fs.rmSync(data, { recursive: true, force: true })
    }
  })
}

await checkAsync('failed backup creation preserves the existing verified backup and installed bytes', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const updater = fixtureUpdater(pkg, data)
  await backupPackage(pkg, updater.backupDir)
  const original = fs.copyFileSync
  try {
    fs.copyFileSync = (from, to, ...args) => {
      if (String(to).includes('rollback.pending-') && String(to).endsWith('client.js')) throw new Error('backup copy refused')
      return original(from, to, ...args)
    }
    let hookCalls = 0
    await assert.rejects(() => updater.apply({ beforeInstall: async () => { hookCalls++ } }), /backup copy refused/)
    assert.equal(hookCalls, 0)
    assert.equal(updaterVersion(pkg), OLD)
    assert.equal(updaterVersion(updater.backupDir), OLD)
    assert.equal(fs.readFileSync(path.join(updater.backupDir, 'client.js'), 'utf8'), oldFiles['client.js'])
    assert.equal(fs.existsSync(updater.stateFile), false, 'no install intent was issued')
  } finally {
    fs.copyFileSync = original
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

// Issue #475: the backup directory renames move a tree that was just written,
// which is exactly when a Windows scanner or indexer holds it open. They now
// share the file swap's `renameWithRetry` seam instead of throwing on the first
// transient EPERM — before the installed package was even touched.
await checkAsync('backupPackage retries a transient EPERM on the rollback rename (issue #475)', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const backup = path.join(data, 'rollback')
  const original = fs.renameSync
  let attempts = 0
  try {
    fs.renameSync = (from, to, ...args) => {
      if (String(from).includes('rollback.pending-') && to === backup) {
        attempts += 1
        if (attempts === 1) throw Object.assign(new Error('EPERM: operation not permitted, rename (scan hold)'), { code: 'EPERM' })
      }
      return original(from, to, ...args)
    }
    assert.equal(await backupPackage(pkg, backup), 3)
    assert.equal(attempts, 2, 'the second attempt lands the backup')
    assert.equal(updaterVersion(backup), OLD)
  } finally {
    fs.renameSync = original
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

await checkAsync('a permanently denied backup rename keeps the previous verified backup in place (issue #475)', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const backup = path.join(data, 'rollback')
  await backupPackage(pkg, backup)
  fs.writeFileSync(path.join(backup, 'client.js'), 'the retained rollback copy\n')
  const original = fs.renameSync
  let attempts = 0
  try {
    fs.renameSync = (from, to, ...args) => {
      if (String(from).includes('rollback.pending-')) {
        attempts += 1
        throw Object.assign(new Error('EPERM: operation not permitted, rename (locked by scanner)'), { code: 'EPERM' })
      }
      return original(from, to, ...args)
    }
    await assert.rejects(() => backupPackage(pkg, backup), /EPERM/)
    assert.equal(attempts, 5, 'renameWithRetry exhausts its five attempts before surfacing the error')
    assert.equal(fs.readFileSync(path.join(backup, 'client.js'), 'utf8'), 'the retained rollback copy\n')
    assert.equal(updaterVersion(backup), OLD, 'the move-aside was undone, so a verified rollback copy still stands')
    assert.equal(fs.readdirSync(data).filter(name => name.startsWith('rollback.')).length, 0, 'no pending or previous scratch trees remain')
  } finally {
    fs.renameSync = original
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

await checkAsync('a double rename failure names the old backup and leaves the current install intact', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const backup = path.join(data, 'rollback')
  const rename = fs.renameSync
  try {
    await backupPackage(pkg, backup)
    fs.writeFileSync(path.join(pkg, 'index.js'), 'current install')
    const denied = Object.assign(new Error('cannot publish'), { code: 'EIO' })
    fs.renameSync = (from, to) => {
      if (to !== backup) return rename(from, to)
      if (from.includes('rollback.previous-')) throw new Error('cannot restore')
      throw denied
    }
    await assert.rejects(backupPackage(pkg, backup), error => {
      assert.equal(error.cause, denied)
      assert.equal(error.code, denied.code)
      assert.match(error.message, /cannot publish.*cannot restore/)
      const [previous] = fs.readdirSync(data).filter(name => name.startsWith('rollback.previous-'))
      assert.ok(error.message.includes(path.join(data, previous)))
      assert.equal(fs.readFileSync(path.join(data, previous, 'index.js'), 'utf8'), oldFiles['index.js'])
      return true
    })
    assert.throws(() => restoreBackup(backup, pkg), /no rollback copy/)
    assert.equal(fs.readFileSync(path.join(pkg, 'index.js'), 'utf8'), 'current install')
    fs.renameSync = rename
    await backupPackage(pkg, backup)
    assert.equal(fs.readFileSync(path.join(backup, 'index.js'), 'utf8'), 'current install')
  } finally {
    fs.renameSync = rename
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

await checkAsync('the retry after a failed backup skips re-downloading the verified stage (issue #475)', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  let calls = 0
  const counting = (url, opts) => { calls += 1; return fetch(url, opts) }
  const updater = new PluginUpdater({
    pkgDir: pkg, dataDir: data, runningVersion: OLD, settings: () => ({}), fetchImpl: counting,
    defaultSources: [`${base}/repo/feed/manifest.json`], manifestPublicKey: TEST_PUBLIC_KEY,
  })
  const original = fs.renameSync
  let locked = true
  try {
    fs.renameSync = (from, to, ...args) => {
      if (locked && String(from).includes('rollback.pending-')) throw Object.assign(new Error('EPERM: rollback rename locked'), { code: 'EPERM' })
      return original(from, to, ...args)
    }
    await assert.rejects(() => updater.apply(), /EPERM/)
    assert.equal(fs.existsSync(updater.stageDir), true, 'the hash-verified stage is kept for the next retry')
    assert.equal(updaterVersion(pkg), OLD, 'nothing was installed')
    const firstRun = calls
    calls = 0
    locked = false
    await updater.apply({ activate: async () => ({ ok: true, version: NEW }) })
    assert.ok(calls < firstRun, 'the retry re-checks the manifest but serves files from the stage')
    assert.equal(updaterVersion(pkg), NEW)
    assert.equal(updater.status().lastApplied.reused, true)
    assert.equal(fs.existsSync(updater.stageDir), false, 'a completed transaction cleans the stage')
  } finally {
    fs.renameSync = original
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

const expiredStageTime = () => new Date(Date.now() - STAGE_RETENTION_MS - 60_000)

await checkAsync('startup keeps a fresh upgrade-stage for retry and removes an expired orphan', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const stage = path.join(data, 'upgrade-stage')
  try {
    fs.mkdirSync(path.join(stage, 'src'), { recursive: true })
    fs.writeFileSync(path.join(stage, 'package.json'), newFiles['package.json'])
    fs.writeFileSync(path.join(stage, 'src', 'new-deep.js'), newFiles['src/new-deep.js'])
    const first = new PluginUpdater({ pkgDir: pkg, dataDir: data, runningVersion: OLD, settings: () => ({}), fetchImpl: async () => { throw new Error('offline') }, manifestPublicKey: TEST_PUBLIC_KEY })
    assert.equal(fs.existsSync(stage), true, 'a fresh stage is kept so a retry can reuse verified bytes')
    assert.equal(fs.existsSync(first.stateFile), false, 'no transaction state was invented')
    fs.utimesSync(stage, expiredStageTime(), expiredStageTime())
    const restarted = new PluginUpdater({ pkgDir: pkg, dataDir: data, runningVersion: OLD, settings: () => ({}), fetchImpl: async () => { throw new Error('offline') }, manifestPublicKey: TEST_PUBLIC_KEY })
    assert.equal(fs.existsSync(stage), false, 'an expired orphan stage is removed at startup')
    assert.equal(restarted.status().phase, 'idle')
  } finally {
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

await checkAsync('reconcile removes an expired orphan stage without touching the rollback backup', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const stage = path.join(data, 'upgrade-stage')
  const rollback = path.join(data, 'rollback')
  try {
    fs.mkdirSync(path.join(stage, 'src'), { recursive: true })
    fs.writeFileSync(path.join(stage, 'package.json'), newFiles['package.json'])
    fs.mkdirSync(rollback, { recursive: true })
    fs.writeFileSync(path.join(rollback, 'package.json'), oldFiles['package.json'])
    const updater = new PluginUpdater({ pkgDir: pkg, dataDir: data, runningVersion: OLD, settings: () => ({}), fetchImpl: async () => { throw new Error('offline') }, manifestPublicKey: TEST_PUBLIC_KEY })
    assert.equal(fs.existsSync(stage), true)
    fs.utimesSync(stage, expiredStageTime(), expiredStageTime())
    updater.reconcileRecovery()
    assert.equal(fs.existsSync(stage), false, 'reconcile removes the expired orphan stage')
    assert.equal(fs.readFileSync(path.join(rollback, 'package.json'), 'utf8'), oldFiles['package.json'], 'the rollback backup is never removed')
  } finally {
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

await checkAsync('a rollback to a terminal state sweeps an expired stage in the same reconcile pass', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const stage = path.join(data, 'upgrade-stage')
  try {
    const updater = fixtureUpdater(pkg, data, OLD)
    await backupPackage(pkg, updater.backupDir)
    fs.mkdirSync(stage, { recursive: true })
    fs.writeFileSync(path.join(stage, 'package.json'), newFiles['package.json'])
    fs.utimesSync(stage, expiredStageTime(), expiredStageTime())
    updater.saveUpgradeState({ phase: 'awaiting-start', from: OLD, to: NEW, restartRequired: true })
    updater.reconcileRecovery()
    assert.equal(updater.status().phase, 'rolled-back')
    assert.equal(fs.existsSync(stage), false, 'the terminal reconcile pass removes the expired stage')
  } finally {
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

for (const phase of ['installing', 'activating', 'awaiting-start', 'recovery-required']) {
  await checkAsync(`an active ${phase} transaction keeps an expired upgrade-stage`, async () => {
    const pkg = makePackage(OLD)
    const data = makeDataDir()
    const stage = path.join(data, 'upgrade-stage')
    try {
      fs.mkdirSync(stage, { recursive: true })
      fs.writeFileSync(path.join(stage, 'package.json'), newFiles['package.json'])
      fs.writeFileSync(path.join(data, 'upgrade-state.json'), JSON.stringify({ phase, from: OLD, to: NEW }))
      fs.utimesSync(stage, expiredStageTime(), expiredStageTime())
      const updater = new PluginUpdater({ pkgDir: pkg, dataDir: data, runningVersion: OLD, settings: () => ({}), fetchImpl: async () => { throw new Error('offline') }, manifestPublicKey: TEST_PUBLIC_KEY })
      assert.equal(fs.existsSync(stage), true, `stage must survive an active ${phase} transaction`)
      assert.equal(updater.status().recoveryRequired, true)
    } finally {
      fs.rmSync(pkg, { recursive: true, force: true })
      fs.rmSync(data, { recursive: true, force: true })
    }
  })
}

await checkAsync('a live foreign upgrade lease prevents stale stage cleanup', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const stage = path.join(data, 'upgrade-stage')
  try {
    fs.mkdirSync(stage, { recursive: true })
    fs.writeFileSync(path.join(stage, 'package.json'), newFiles['package.json'])
    fs.utimesSync(stage, expiredStageTime(), expiredStageTime())
    const leaseFile = path.join(data, 'upgrade-lock.json')
    fs.writeFileSync(leaseFile, JSON.stringify({ pid: process.pid, token: 'another-host-token', startedAt: Date.now(), pkgDir: path.resolve(pkg) }))
    const active = new PluginUpdater({ pkgDir: pkg, dataDir: data, runningVersion: OLD, settings: () => ({}), fetchImpl: async () => { throw new Error('offline') }, manifestPublicKey: TEST_PUBLIC_KEY })
    assert.equal(active.status().applying, true)
    assert.equal(fs.existsSync(stage), true, 'another live host owns the staging directory')
    fs.rmSync(leaseFile, { force: true })
    const idle = new PluginUpdater({ pkgDir: pkg, dataDir: data, runningVersion: OLD, settings: () => ({}), fetchImpl: async () => { throw new Error('offline') }, manifestPublicKey: TEST_PUBLIC_KEY })
    assert.equal(fs.existsSync(stage), false, 'the stale stage is removed once no lease is held')
    assert.equal(idle.status().applying, false)
  } finally {
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

await checkAsync('an active upgrade guard held by another host prevents stale stage cleanup', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const stage = path.join(data, 'upgrade-stage')
  const lock = path.join(data, `.ofm-upgrade-lock-${process.pid}-${crypto.randomUUID()}`)
  try {
    fs.mkdirSync(stage, { recursive: true })
    fs.writeFileSync(path.join(stage, 'package.json'), newFiles['package.json'])
    fs.utimesSync(stage, expiredStageTime(), expiredStageTime())
    fs.mkdirSync(lock)
    const busy = new PluginUpdater({ pkgDir: pkg, dataDir: data, runningVersion: OLD, settings: () => ({}), fetchImpl: async () => { throw new Error('offline') }, manifestPublicKey: TEST_PUBLIC_KEY })
    assert.equal(fs.existsSync(stage), true, 'OFM_UPGRADE_BUSY leaves the other host\'s staging directory untouched')
    assert.equal(busy.status().phase, 'idle')
    assert.equal(busy.status().error, '')
    assert.deepEqual(fs.readdirSync(data).filter(name => name.startsWith('.ofm-upgrade-lock-')), [path.basename(lock)], 'the failed guard attempt withdraws its own claims')
    fs.rmdirSync(lock)
    const idle = new PluginUpdater({ pkgDir: pkg, dataDir: data, runningVersion: OLD, settings: () => ({}), fetchImpl: async () => { throw new Error('offline') }, manifestPublicKey: TEST_PUBLIC_KEY })
    assert.equal(fs.existsSync(stage), false, 'the expired stage is removed once the other host releases the guard')
    assert.equal(idle.status().phase, 'idle')
    assert.equal(fs.readdirSync(data).filter(name => name.startsWith('.ofm-upgrade-lock-')).length, 0, 'the guard claim is released after cleanup')
  } finally {
    fs.rmSync(lock, { recursive: true, force: true })
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

await checkAsync('an unremovable stale stage does not block startup', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const stage = path.join(data, 'upgrade-stage')
  const unlink = fs.unlinkSync
  const logs = []
  try {
    fs.mkdirSync(stage, { recursive: true })
    fs.writeFileSync(path.join(stage, 'package.json'), newFiles['package.json'])
    fs.utimesSync(stage, expiredStageTime(), expiredStageTime())
    fs.unlinkSync = (target, ...args) => {
      if (String(target).startsWith(stage + path.sep)) throw Object.assign(new Error('EBUSY: stage file in use'), { code: 'EBUSY' })
      return unlink(target, ...args)
    }
    const updater = new PluginUpdater({ pkgDir: pkg, dataDir: data, runningVersion: OLD, log: message => logs.push(message), settings: () => ({}), fetchImpl: async () => { throw new Error('offline') }, manifestPublicKey: TEST_PUBLIC_KEY })
    assert.equal(fs.existsSync(stage), true, 'the locked stage stays in place')
    assert.equal(updater.status().phase, 'idle')
    assert.equal(updater.status().error, '')
    assert.ok(logs.some(message => /staging cleanup failed/.test(message)), 'cleanup failure is logged, not thrown')
  } finally {
    fs.unlinkSync = unlink
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

await checkAsync('damaged rollback receipt or bytes never cause installed-file deletion', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const backup = path.join(data, 'rollback')
  try {
    await backupPackage(pkg, backup)
    fs.writeFileSync(path.join(pkg, 'index.js'), 'keep this edit\n')
    fs.writeFileSync(path.join(backup, 'client.js'), 'damaged backup\n')
    assert.throws(() => restoreBackup(backup, pkg), /rollback hash drift/)
    assert.equal(fs.readFileSync(path.join(pkg, 'index.js'), 'utf8'), 'keep this edit\n')
    fs.writeFileSync(path.join(backup, '.ofm-backup.json'), '{"files":[{"path":"../escape"}]}')
    assert.throws(() => restoreBackup(backup, pkg), /invalid rollback receipt/)
    assert.equal(fs.readFileSync(path.join(pkg, 'index.js'), 'utf8'), 'keep this edit\n')
  } finally {
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

await checkAsync('rollback reports a denied obsolete-file deletion rather than false success', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const backup = path.join(data, 'rollback')
  await backupPackage(pkg, backup)
  const obsolete = path.join(pkg, 'obsolete.js')
  fs.writeFileSync(obsolete, 'not in the old installation\n')
  const original = fs.rmSync
  try {
    fs.rmSync = (target, options) => {
      if (target === obsolete) throw new Error('obsolete deletion refused')
      return original(target, options)
    }
    assert.throws(() => restoreBackup(backup, pkg), /rollback incomplete.*obsolete/)
  } finally {
    fs.rmSync = original
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

await checkAsync('a restored transaction reconciles through a redirected data parent', async () => {
  const pkg = makePackage(OLD)
  const root = makeDataDir()
  try {
    const real = path.join(root, 'real')
    const alias = path.join(root, 'alias')
    fs.mkdirSync(real)
    fs.symlinkSync(real, alias, process.platform === 'win32' ? 'junction' : 'dir')
    const updater = fixtureUpdater(pkg, path.join(alias, 'data'))
    await backupPackage(pkg, updater.backupDir)
    updater.saveUpgradeState({ phase: 'installing', from: OLD, to: NEW })
    updater.reconcileRecovery()
    assert.equal(updater.status().phase, 'rolled-back')
  } finally {
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(root, { recursive: true, force: true })
  }
})

await checkAsync('interrupted or unreadable transaction state is blocked rather than reported as current', async () => {
  const pkg = makePackage(NEW)
  const data = makeDataDir()
  try {
    for (const text of [JSON.stringify({ phase: 'activating', from: OLD, to: NEW }), '{', 'null']) {
      fs.writeFileSync(path.join(data, 'upgrade-state.json'), text)
      const updater = fixtureUpdater(pkg, data, NEW)
      assert.equal(updater.status().recoveryRequired, true)
      assert.equal(updater.status().applying, false)
      await assert.rejects(() => updater.apply(), /requires recovery/)
      assert.equal(updaterVersion(pkg), NEW)
    }
  } finally {
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

await checkAsync('an interrupted package swap restores its verified backup and asks for restart when needed', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  try {
    const backup = path.join(data, 'rollback')
    await backupPackage(pkg, backup)
    fs.writeFileSync(path.join(pkg, 'package.json'), newFiles['package.json'])
    fs.writeFileSync(path.join(pkg, 'index.js'), newFiles['index.js'])
    fs.writeFileSync(path.join(pkg, 'client.js'), 'partially installed client')
    fs.writeFileSync(path.join(data, 'upgrade-state.json'), JSON.stringify({
      from: OLD, to: NEW, at: Date.now(), phase: 'installing',
    }))

    const recovered = fixtureUpdater(pkg, data, NEW)
    assert.equal(updaterVersion(pkg), NEW)
    assert.equal(fs.readFileSync(path.join(pkg, 'client.js'), 'utf8'), 'partially installed client')
    assert.equal(recovered.status().phase, 'recovery-required')
    assert.equal(recovered.status().recoveryRequired, true)
    assert.equal(recovered.status().restartRequired, false)

    const restarted = fixtureUpdater(pkg, data, OLD, crypto.randomUUID())
    assert.equal(restarted.status().restartRequired, false)
    assert.equal(restarted.status().recoveryRequired, true)
  } finally {
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

await checkAsync('a 3.0.1-style recovery record migrates only after the installed target matches a signed feed', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  try {
    await backupPackage(pkg, path.join(data, 'rollback'))
    for (const [rel, body] of Object.entries(newFiles)) {
      const target = path.join(pkg, rel)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, body)
    }
    for (const to of [NEW, '1.0.1']) {
      fs.writeFileSync(path.join(data, 'upgrade-state.json'), JSON.stringify({
        from: OLD, to, at: Date.now(), phase: 'recovery-required', error: 'legacy rollback failure',
      }))
      const updater = fixtureUpdater(pkg, data, NEW)
      assert.equal(updaterVersion(pkg), NEW, 'an old recovery marker cannot overwrite a newer manual install')
      assert.equal(updater.status().recoveryRequired, true, 'unsigned legacy state cannot declare itself complete')
      await updater.check()
      assert.equal(updater.status().phase, 'complete')
      assert.equal(updater.status().recoveryRequired, false)
      assert.equal(updater.status().lastApplied, undefined, 'migration does not invent a new update history entry')
    }
    fs.writeFileSync(path.join(data, 'upgrade-state.json'), JSON.stringify({ from: OLD, to: NEW, phase: 'complete', restartRequired: true }))
    assert.equal(fixtureUpdater(pkg, data, NEW).status().restartRequired, false, 'legacy completion does not block a restarted host')
  } finally {
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

await checkAsync('beforeInstall awaits the host after the verified backup and before changing installed bytes', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const { promise: entered, resolve: enter } = Promise.withResolvers()
  const { promise: released, resolve: release } = Promise.withResolvers()
  const updater = new PluginUpdater({
    pkgDir: pkg, dataDir: data, runningVersion: OLD, settings: () => ({}),
    defaultSources: [`${base}/repo/feed/manifest.json`], manifestPublicKey: TEST_PUBLIC_KEY,
    beforeInstall: async () => {
      enter()
      await released
    },
  })
  const upgrade = updater.apply({ activate: async () => ({ ok: true, version: NEW }) })
  try {
    await Promise.race([entered, upgrade.then(() => assert.fail('installed before entering beforeInstall'))])
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(fs.existsSync(updater.stateFile), false, 'no install intent while the hook is pending')
    for (const [rel, contents] of Object.entries(oldFiles)) {
      assert.equal(fs.readFileSync(path.join(pkg, rel), 'utf8'), contents)
      assert.equal(fs.readFileSync(path.join(updater.backupDir, rel), 'utf8'), contents)
    }
    const receipt = JSON.parse(fs.readFileSync(path.join(updater.backupDir, '.ofm-backup.json'), 'utf8'))
    assert.equal(receipt.files.length, Object.keys(oldFiles).length)
    release()
    await upgrade
    assert.equal(updaterVersion(pkg), NEW)
  } finally {
    release()
    await upgrade.catch(() => {})
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

await checkAsync('a beforeInstall failure leaves the installed package untouched', async () => {
  /* Refusing to release the file must abort the release, not half-install it:
     no installed byte changes and no recovery state is left behind. */
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const updater = new PluginUpdater({
    pkgDir: pkg, dataDir: data, runningVersion: OLD, settings: () => ({}),
    defaultSources: [`${base}/repo/feed/manifest.json`], manifestPublicKey: TEST_PUBLIC_KEY,
    beforeInstall: () => { throw new Error('engine is still running') },
  })
  try {
    await assert.rejects(
      () => updater.apply({ activate: async () => ({ ok: true, version: NEW }) }),
      error => /engine is still running/.test(error.message) && !/previous files restored/.test(error.message),
    )
    assert.equal(updaterVersion(pkg), OLD)
    assert.doesNotMatch(fs.readFileSync(path.join(pkg, 'index.js'), 'utf8'), /1\.1\.0/)
    assert.equal(updater.status().recoveryRequired, false)
    assert.equal(updater.status().lastApplied.ok, false)
  } finally {
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

await checkAsync('a durable upgrade lease blocks another process and stale leases are reclaimed', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const entered = Promise.withResolvers()
  const release = Promise.withResolvers()
  const updater = fixtureUpdater(pkg, data, OLD)
  const childDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-updater-lease-child-'))
  const childScript = path.join(childDirectory, 'check-lock.mjs')
  const moduleUrl = pathToFileURL(path.resolve(fileURLToPath(new URL('../src/updater.js', import.meta.url)))).href
  fs.writeFileSync(childScript, `
    import { PluginUpdater } from ${JSON.stringify(moduleUrl)}
    const updater = new PluginUpdater({
      pkgDir: process.env.OFM_TEST_UPDATER_PKG,
      dataDir: process.env.OFM_TEST_UPDATER_DATA,
      settings: () => ({}),
      defaultSources: ['http://127.0.0.1:1/unused'],
    })
    const status = updater.status()
    let result
    try { await updater.apply() } catch (error) { result = { statusCode: error.statusCode, message: error.message } }
    console.log(JSON.stringify({ applying: status.applying, result }))
  `)
  let pending
  try {
    pending = updater.apply({
      beforeInstall: async () => { entered.resolve(); await release.promise },
      activate: async () => ({ ok: true, version: NEW }),
    })
    await entered.promise
    const output = spawnSync(process.execPath, [childScript], {
      encoding: 'utf8', windowsHide: true, timeout: 15000,
      env: { ...process.env, OFM_TEST_UPDATER_PKG: pkg, OFM_TEST_UPDATER_DATA: data },
    })
    assert.equal(output.status, 0, output.stderr)
    const status = JSON.parse(output.stdout.trim())
    assert.equal(status.applying, true, 'another process sees the live owner lease')
    assert.equal(status.result.statusCode, 409)
    assert.match(status.result.message, /already running/)
    assert.equal(updaterVersion(pkg), OLD, 'the competing process did not touch installed files')
    release.resolve()
    await pending

    const stalePackage = makePackage(OLD)
    const staleData = makeDataDir()
    try {
      fs.writeFileSync(path.join(staleData, 'upgrade-lock.json'), JSON.stringify({
        pid: 2147483647, token: 'dead-process-lock', startedAt: 0, pkgDir: stalePackage,
      }))
      const recovered = fixtureUpdater(stalePackage, staleData, OLD)
      await recovered.apply({ activate: async () => ({ ok: true, version: NEW }) })
      assert.equal(updaterVersion(stalePackage), NEW)
      assert.equal(fs.existsSync(path.join(staleData, 'upgrade-lock.json')), false)
    } finally {
      fs.rmSync(stalePackage, { recursive: true, force: true })
      fs.rmSync(staleData, { recursive: true, force: true })
    }
  } finally {
    release.resolve()
    if (pending !== undefined) await pending.catch(() => {})
    fs.rmSync(childDirectory, { recursive: true, force: true })
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

await checkAsync('a locked file the new release drops is retained instead of failing the swap', async () => {
  /* Windows cannot unlink a running image. The manifest already dropped it, so
     the delete is housekeeping, not installation: report it and finish. */
  const pkg = makePackage(OLD)
  const legacy = path.join(pkg, 'vendor', 'magpie', 'bin', 'magpie-win32-x64.exe')
  fs.mkdirSync(path.dirname(legacy), { recursive: true })
  fs.writeFileSync(legacy, 'running engine image')
  const data = makeDataDir()
  const original = fs.rmSync
  fs.rmSync = (target, options) => {
    if (String(target).endsWith('magpie-win32-x64.exe')) {
      throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' })
    }
    return original(target, options)
  }
  try {
    const updater = fixtureUpdater(pkg, data, OLD)
    const result = await updater.apply({ activate: async () => ({ ok: true, version: NEW }) })
    const retained = [{ path: 'vendor/magpie/bin/magpie-win32-x64.exe', code: 'EBUSY' }]
    assert.deepEqual(result.retained, retained)
    assert.equal(fs.existsSync(legacy), true, 'the locked leftover stays on disk')
    assert.equal(updaterVersion(pkg), NEW)
    assert.deepEqual(updater.status().lastApplied.retained, retained)
  } finally {
    fs.rmSync = original
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

await checkAsync('a persistently locked manifest file is named and its intact original needs no rollback write', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const updater = fixtureUpdater(pkg, data, OLD)
  const entry = path.join(pkg, 'index.js')
  const rename = fs.renameSync
  const copy = fs.copyFileSync
  let renameAttempts = 0
  let deniedRollbackWrites = 0
  fs.renameSync = (from, to) => {
    if (to === entry) {
      renameAttempts++
      throw Object.assign(new Error('fixture: rename denied'), { code: 'EBUSY' })
    }
    return rename(from, to)
  }
  fs.copyFileSync = (from, to, ...args) => {
    if (to === entry && from === path.join(updater.backupDir, 'index.js')) {
      deniedRollbackWrites++
      throw Object.assign(new Error('fixture: rollback write denied'), { code: 'EBUSY' })
    }
    return copy(from, to, ...args)
  }
  try {
    await assert.rejects(() => updater.apply(), /cannot replace index\.js \(EBUSY\).*in use.*access may be denied/)
    assert(renameAttempts > 1, 'the busy rename was retried')
    assert.equal(deniedRollbackWrites, 0, 'an intact file was verified without rewriting it')
    assert.equal(updater.status().phase, 'rolled-back')
    assert.equal(updater.status().recoveryRequired, false)
    assert.equal(fs.existsSync(entry + '.ofm-new'), false)
    for (const [rel, contents] of Object.entries(oldFiles)) {
      assert.equal(fs.readFileSync(path.join(pkg, rel), 'utf8'), contents)
    }
  } finally {
    fs.renameSync = rename
    fs.copyFileSync = copy
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

for (const code of ['EACCES', 'EBUSY']) {
  await checkAsync(`a failed staging copy names the installed path and removes partial bytes (${code})`, async () => {
    const pkg = makePackage(OLD)
    const data = makeDataDir()
    const pending = path.join(pkg, 'client.js.ofm-new')
    const copy = fs.copyFileSync
    fs.copyFileSync = (from, to, ...args) => {
      if (to === pending) {
        fs.writeFileSync(pending, 'partial staging copy')
        throw Object.assign(new Error('fixture: staging copy denied'), { code })
      }
      return copy(from, to, ...args)
    }
    try {
      const updater = fixtureUpdater(pkg, data, OLD)
      await assert.rejects(() => updater.apply(), error => {
        assert(error.message.includes(`cannot replace client.js (${code})`))
        assert.match(error.message, /in use.*access may be denied/)
        return true
      })
      assert.equal(fs.existsSync(pending), false)
      assert.equal(updater.status().phase, 'rolled-back')
      assert.equal(updaterVersion(pkg), OLD)
    } finally {
      fs.copyFileSync = copy
      fs.rmSync(pkg, { recursive: true, force: true })
      fs.rmSync(data, { recursive: true, force: true })
    }
  })
}

await checkAsync('a silently corrupted per-file write aborts before the next target and restores old bytes', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const copy = fs.copyFileSync
  const writes = []
  try {
    const updater = fixtureUpdater(pkg, data, OLD)
    fs.copyFileSync = (source, target, ...args) => {
      const result = copy(source, target, ...args)
      if (source.startsWith(updater.stageDir + path.sep) && target.startsWith(pkg + path.sep)) {
        writes.push(path.basename(target))
        if (target === path.join(pkg, 'index.js.ofm-new')) fs.writeFileSync(target, 'silent disk corruption')
      }
      return result
    }
    await assert.rejects(() => updater.apply(), error => error.code === 'UPDATE_WRITE_FAILED' && /write hash drift/.test(error.message))
    assert.deepEqual(writes, ['package.json.ofm-new', 'client.js.ofm-new', 'new-deep.js.ofm-new', 'index.js.ofm-new'])
    assert.equal(updater.status().phase, 'rolled-back')
    assert.equal(updater.status().recoveryRequired, false)
    assert.equal(updaterVersion(pkg), OLD)
    for (const [rel, bytes] of Object.entries(oldFiles)) assert.equal(fs.readFileSync(path.join(pkg, rel), 'utf8'), bytes)
  } finally {
    fs.copyFileSync = copy
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

await checkAsync('rollback stages and verifies bytes before any installed file is replaced', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const backup = path.join(data, 'rollback')
  const copy = fs.copyFileSync
  try {
    await backupPackage(pkg, backup)
    fs.writeFileSync(path.join(pkg, 'index.js'), newFiles['index.js'])
    fs.copyFileSync = (source, target, ...args) => {
      assert.notEqual(target, path.join(pkg, 'index.js'), 'rollback cannot copy onto a live target')
      const result = copy(source, target, ...args)
      if (target === path.join(pkg, 'index.js.ofm-new')) fs.writeFileSync(target, 'silent recovery corruption')
      return result
    }
    assert.throws(() => restoreBackup(backup, pkg), error => error.code === 'UPDATE_ROLLBACK_INCOMPLETE' && /rollback staging hash drift/.test(error.message))
    assert.equal(fs.readFileSync(path.join(pkg, 'index.js'), 'utf8'), newFiles['index.js'])
    assert.equal(fs.existsSync(path.join(pkg, 'index.js.ofm-new')), false)
    fs.copyFileSync = copy
    restoreBackup(backup, pkg)
    assert.equal(fs.readFileSync(path.join(pkg, 'index.js'), 'utf8'), oldFiles['index.js'])
  } finally {
    fs.copyFileSync = copy
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

await checkAsync('a changed staged file after engine pause fails the signed per-file check and restores the old package', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  try {
    const updater = fixtureUpdater(pkg, data, OLD)
    await assert.rejects(() => updater.apply({ beforeInstall: () => {
      fs.writeFileSync(path.join(updater.stageDir, 'index.js'), 'changed after signed staging verification')
    } }), error => error.code === 'UPDATE_WRITE_FAILED')
    assert.equal(updaterVersion(pkg), OLD)
    assert.equal(fs.readFileSync(path.join(pkg, 'index.js'), 'utf8'), oldFiles['index.js'])
  } finally {
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

// A host restart discards the process-local restart marker and any cached
// module state. Exercise the installed copy in a fresh Node process.
function restartedStatus(pkg, data, version) {
  const program = `
    import { PluginUpdater } from ${JSON.stringify(new URL('../src/updater.js', import.meta.url).href)}
    const [pkgDir, dataDir, runningVersion, manifestPublicKey] = process.argv.slice(1)
    const updater = new PluginUpdater({ pkgDir, dataDir, runningVersion, manifestPublicKey,
      settings: () => ({}), fetchImpl: async () => { throw new Error('offline restart') } })
    console.log(JSON.stringify(updater.status()))
  `
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', program, pkg, data, version, TEST_PUBLIC_KEY], {
    encoding: 'utf8', windowsHide: true, timeout: 15000, env: { SystemRoot: process.env.SystemRoot },
  })
  assert.equal(result.status, 0, result.stderr)
  return JSON.parse(result.stdout)
}

await checkAsync('a pending update waits for the installed version to run and verifies it after a real restart', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  try {
    const updater = fixtureUpdater(pkg, data)
    await updater.apply({ activate: async () => ({ restartRequired: true }) })
    const waiting = restartedStatus(pkg, data, OLD)
    assert.equal(waiting.phase, 'awaiting-start')
    assert.equal(waiting.restartRequired, true)
    assert.equal(waiting.recoveryRequired, false)
    const activated = restartedStatus(pkg, data, NEW)
    assert.equal(activated.phase, 'recovery-required')
    assert.equal(activated.restartRequired, false)
    assert.equal(activated.recoveryRequired, true)
  } finally {
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

for (const change of ['none', 'installed bytes', 'backup bytes', 'missing receipt']) {
  await checkAsync(`a manual rollback of a pending update needs the verified snapshot across processes (${change})`, async () => {
    const pkg = makePackage(OLD)
    const data = makeDataDir()
    try {
      const updater = fixtureUpdater(pkg, data)
      await updater.apply({ activate: async () => ({ restartRequired: true }) })
      restoreBackup(updater.backupDir, pkg)
      const installed = path.join(pkg, 'client.js')
      const backup = path.join(updater.backupDir, 'client.js')
      const receipt = path.join(updater.backupDir, '.ofm-backup.json')
      const originalReceipt = fs.readFileSync(receipt)
      if (change === 'installed bytes') fs.writeFileSync(installed, 'retained manual changes')
      if (change === 'backup bytes') fs.writeFileSync(backup, 'damaged backup')
      if (change === 'missing receipt') fs.unlinkSync(receipt)
      const expected = fs.readFileSync(installed)
      const restored = restartedStatus(pkg, data, OLD)
      assert.equal(restored.restartRequired, false)
      if (change !== 'none') {
        assert.equal(restored.phase, 'recovery-required')
        const retry = fixtureUpdater(pkg, data, OLD, crypto.randomUUID())
        await retry.check()
        assert.equal(retry.status().recoveryRequired, true)
        await assert.rejects(retry.apply(), /requires recovery/)
        assert.deepEqual(fs.readFileSync(installed), expected, 'checking a manual restore never writes package files')
        fs.writeFileSync(receipt, originalReceipt)
        fs.writeFileSync(backup, oldFiles['client.js'])
        fs.writeFileSync(installed, oldFiles['client.js'])
      }
      const verified = fixtureUpdater(pkg, data, OLD, crypto.randomUUID())
      assert.equal(verified.status().phase, 'rolled-back')
      assert.equal(verified.status().recoveryRequired, false)
      assert.equal(verified.status().restartRequired, false)
      assert.equal((await verified.check()).available, true)
      assert.equal((await verified.apply({ activate: async () => ({ ok: true, version: NEW }) })).activated, true)
    } finally {
      fs.rmSync(pkg, { recursive: true, force: true })
      fs.rmSync(data, { recursive: true, force: true })
    }
  })
}

for (const checkout of ['directory', 'file', 'release']) {
  await checkAsync(`legacy engine cleanup respects the package root (.git=${checkout})`, async () => {
    const pkg = makePackage(OLD)
    const data = makeDataDir()
    const legacy = ['vendor/magpie/bin/magpie-win32-x64.exe', 'src/engine-parts/win.part', 'vendor/magpie/engine-parts/win.part']
    const populate = () => {
      for (const rel of legacy) {
        fs.mkdirSync(path.dirname(path.join(pkg, rel)), { recursive: true })
        fs.writeFileSync(path.join(pkg, rel), 'engine bytes')
      }
    }
    const verify = stage => {
      for (const rel of legacy) {
        const target = path.join(pkg, rel)
        if (checkout === 'release') assert.equal(fs.existsSync(target), false, `${stage}: ${rel}`)
        else assert.equal(fs.readFileSync(target, 'utf8'), 'engine bytes', `${stage}: ${rel}`)
      }
    }
    try {
      if (checkout === 'directory') fs.mkdirSync(path.join(pkg, '.git'))
      if (checkout === 'file') fs.writeFileSync(path.join(pkg, '.git'), 'gitdir: ../worktrees/fixture\n')
      fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ version: OLD, files: ['index.js', 'client.js'] }))
      populate()
      const updater = fixtureUpdater(pkg, data)
      verify('startup migration')
      populate()
      fs.writeFileSync(updater.cleanupFile, JSON.stringify({ pkgDir: path.resolve(pkg), files: legacy.map(path => ({ path })) }))
      updater.retryDeferredCleanup({ force: true })
      verify('deferred cleanup')
      populate()
      await updater.apply({ activate: async () => ({ ok: true, version: NEW }) })
      verify('installation sweep')
    } finally {
      fs.rmSync(pkg, { recursive: true, force: true })
      fs.rmSync(data, { recursive: true, force: true })
    }
  })
}

await checkAsync('restoring an older engine prevents stale deferred cleanup from deleting it', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const legacy = 'vendor/magpie/bin/magpie-win32-x64.exe'
  try {
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({ version: OLD, files: ['index.js', 'client.js', 'vendor/magpie/bin'] }))
    const updater = fixtureUpdater(pkg, data)
    await updater.apply({ activate: async () => ({ restartRequired: true }) })
    restoreBackup(updater.backupDir, pkg)
    fs.mkdirSync(path.dirname(path.join(pkg, legacy)), { recursive: true })
    fs.writeFileSync(path.join(pkg, legacy), 'old engine')
    fs.writeFileSync(updater.cleanupFile, JSON.stringify({ pkgDir: path.resolve(pkg), files: [{ path: legacy }] }))
    assert.equal(restartedStatus(pkg, data, OLD).phase, 'rolled-back')
    await fixtureUpdater(pkg, data).check()
    assert.equal(fs.readFileSync(path.join(pkg, legacy), 'utf8'), 'old engine')
  } finally {
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

for (const installed of ['1.0.1', '1.2.0']) {
  await checkAsync(`manually installing ${installed} over a pending update requires its own signed manifest`, async () => {
    const pkg = makePackage(OLD)
    const data = makeDataDir()
    try {
      const updater = fixtureUpdater(pkg, data)
      await updater.apply({ activate: async () => ({ restartRequired: true }) })
      const files = { ...newFiles, 'package.json': JSON.stringify({ name: 'fake', version: installed }) }
      for (const [rel, body] of Object.entries(files)) {
        const target = path.join(pkg, ...rel.split('/'))
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, body)
      }
      const manual = restartedStatus(pkg, data, installed)
      assert.equal(manual.phase, 'recovery-required')
      assert.equal(manual.restartRequired, false)
      const release = manifestFor(files, installed)
      const resolveInstalled = releaseTagResolverUrl.replace(releaseTag, `v${installed}`)
      const latestIsInstalled = installed === '1.2.0'
      let signed = false
      const fetchImpl = async url => {
        if (url === rawSnapshot && !latestIsInstalled) return Response.json(newManifest)
        if (url === resolveInstalled) return new Response(NEXT_SNAPSHOT)
        if (url === rawSnapshot || url === contentsSnapshot.replace(SNAPSHOT, NEXT_SNAPSHOT)) {
          return Response.json(signed ? release : { ...release, signature: 'forged' })
        }
        throw new Error('unexpected request')
      }
      const restarted = new PluginUpdater({
        pkgDir: pkg, dataDir: data, runningVersion: installed, settings: () => ({}), fetchImpl,
        defaultSources: [rawSnapshot], manifestPublicKey: TEST_PUBLIC_KEY,
      })
      if (latestIsInstalled) await assert.rejects(restarted.check(), /signature/)
      else await restarted.check()
      assert.equal(restarted.status().recoveryRequired, true)
      signed = true
      fs.writeFileSync(path.join(pkg, 'client.js'), 'drifted client')
      await restarted.check()
      assert.equal(restarted.status().recoveryRequired, true)
      assert.equal(fs.readFileSync(path.join(pkg, 'client.js'), 'utf8'), 'drifted client')
      fs.writeFileSync(path.join(pkg, 'client.js'), files['client.js'])
      await restarted.check()
      assert.equal(restarted.status().phase, 'complete')
      assert.equal(restarted.status().restartRequired, false)
      assert.equal(restarted.status().recoveryRequired, false)
      assert.equal(restarted.loadUpgradeState().to, installed)
      assert.equal(updaterVersion(updater.backupDir), OLD)
      assert.equal(restarted.status().lastApplied, undefined, 'manual recovery does not invent an update history entry')
    } finally {
      fs.rmSync(pkg, { recursive: true, force: true })
      fs.rmSync(data, { recursive: true, force: true })
    }
  })
}

for (const change of ['bytes', 'signature', 'path']) {
  await checkAsync(`restart refuses a pending release with changed ${change}`, async () => {
    const pkg = makePackage(OLD)
    const data = makeDataDir()
    try {
      const updater = fixtureUpdater(pkg, data, OLD)
      await updater.apply({ activate: async () => ({ restartRequired: true }) })
      assert.equal(updater.status().phase, 'awaiting-start')
      if (change === 'bytes') fs.writeFileSync(path.join(pkg, 'client.js'), 'drifted pending target')
      else {
        const state = JSON.parse(fs.readFileSync(updater.stateFile, 'utf8'))
        if (change === 'signature') state.pendingManifest.signature = 'forged'
        else state.pendingManifest.files[0].path = '../outside'
        state.phase = 'recovery-required'
        fs.writeFileSync(updater.stateFile, JSON.stringify(state))
      }
      const restarted = fixtureUpdater(pkg, data, NEW, crypto.randomUUID())
      assert.equal(restarted.status().phase, 'recovery-required')
      assert.equal(restarted.status().errorCode, 'UPDATE_WRITE_FAILED')
      assert.equal(updaterVersion(updater.backupDir), OLD)
      await restarted.check()
      if (change === 'bytes') {
        assert.equal(restarted.status().phase, 'recovery-required')
        assert.equal(fs.readFileSync(path.join(pkg, 'client.js'), 'utf8'), 'drifted pending target')
        fs.writeFileSync(path.join(pkg, 'client.js'), newFiles['client.js'])
        fs.writeFileSync(path.join(pkg, 'index.js'), newFiles['index.js'])
        await restarted.check()
      }
      if (change === 'signature' || change === 'path') {
        // A changed journal is not authoritative. A fresh signed release that
        // matches every installed byte can repair it without trusting the
        // damaged pending manifest.
        fs.writeFileSync(path.join(pkg, 'index.js'), newFiles['index.js'])
        await restarted.check()
      }
      assert.equal(restarted.status().phase, 'complete', 'the exact signed release can confirm a manual repair')
      assert.equal(restarted.status().restartRequired, false)
    } finally {
      fs.rmSync(pkg, { recursive: true, force: true })
      fs.rmSync(data, { recursive: true, force: true })
    }
  })
}

await checkAsync('native bundle and plugin-sdk runtime assets are backed up, restored, and cleaned without sweeping scaffolding', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const backup = path.join(data, 'rollback')
  const oldBundle = `vendor/ofm-native/bundle-${'a'.repeat(64)}.json.gz`
  const failedBundle = `vendor/ofm-native/bundle-${'b'.repeat(64)}.json.gz`
  const nextBundle = `vendor/ofm-native/bundle-${'c'.repeat(64)}.json.gz`
  const assets = {
    'vendor/ofm-native/active.json': Buffer.from(`{"format":"ofm-native-active/1","bundleDigest":"${'a'.repeat(64)}"}\n`),
    [oldBundle]: Buffer.from('old-native-bundle-bytes'),
    'packages/plugin-sdk/src/index.mjs': Buffer.from('export const sdk = "old";\n'),
    'packages/plugin-sdk/src/policy.mjs': Buffer.from('export const policy = "old";\n'),
    'packages/plugin-sdk/generated/contracts.schema.json': Buffer.from('{"version":"old"}\n'),
    'packages/local-hub/registry.mjs': Buffer.from('export const registry = "old";\n'),
    'packages/local-hub/agents/hooks/codex-notify.mjs': Buffer.from('export const hook = "old";\n'),
    'packages/standalone/web/index.html': Buffer.from('<html>old</html>\n'),
    'packages/plugin-studio/web/app.js': Buffer.from('export const app = "old";\n'),
    'packages/standalone/workbench.mjs': Buffer.from('export const workbench = "old";\n'),
    'packages/standalone/library.mjs': Buffer.from('export const library = "old";\n'),
    'packages/standalone/embeddings-forward.mjs': Buffer.from('export const embeddings = "old";\n'),
    'packages/standalone/client-terminal.mjs': Buffer.from('export const terminal = "old";\n'),
    'packages/standalone/open-external.mjs': Buffer.from('export const external = "old";\n'),
    'packages/standalone/service.mjs': Buffer.from('export const service = "old";\n'),
  }
  const scaffolding = {
    'vendor/ofm-native/bundles/dev/bundle.json': 'expanded dev bundle\n',
    'packages/plugin-sdk/src/vectors.mjs': 'test vectors\n',
    'packages/plugin-sdk/tests/contracts.test.mjs': 'sdk test\n',
    'packages/desktop/dev.txt': 'desktop source',
    'packages/plugin-sdk/scripts/local.mjs': 'sdk build script',
    'packages/local-hub/.git/config': 'git admin data',
    'packages/local-hub/node_modules/local/cache.mjs': 'installed dependency',
    'packages/local-hub/.cache/runtime.json': 'generated cache',
    'packages/standalone/web/.generated/cache.json': 'generated web cache',
    'tests/local-fixture.txt': 'local test',
    'scripts/local-fixture.mjs': 'local script',
  }
  try {
    for (const [rel, bytes] of Object.entries(assets)) {
      const file = path.join(pkg, ...rel.split('/'))
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, bytes)
    }
    for (const [rel, text] of Object.entries(scaffolding)) {
      const file = path.join(pkg, ...rel.split('/'))
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, text)
    }
    await backupPackage(pkg, backup)
    for (const [rel, bytes] of Object.entries(assets)) {
      assert.deepEqual(fs.readFileSync(path.join(backup, ...rel.split('/'))), bytes, `${rel} is backed up byte-for-byte`)
      fs.writeFileSync(path.join(pkg, ...rel.split('/')), 'broken-candidate-bytes')
    }
    for (const rel of Object.keys(scaffolding)) {
      assert.equal(fs.existsSync(path.join(backup, ...rel.split('/'))), false, `${rel} is not backed up`)
    }
    fs.writeFileSync(path.join(pkg, ...failedBundle.split('/')), 'newly-written-failed-bundle')
    fs.writeFileSync(path.join(pkg, 'packages/plugin-sdk/generated/obsolete.json'), '{"new":true}\n')
    // A legacy receipt can include local development files alongside the SDK.
    const legacyCacheBytes = Buffer.from('historical-development-cache')
    const legacyCacheRels = ['packages/desktop/src-tauri/target/debug/mixed-legacy-cache.pdb',
      'packages/standalone/dev-cache.txt', 'tests/legacy-cache.txt', 'scripts/legacy-cache.txt']
    const receiptPath = path.join(backup, '.ofm-backup.json')
    const receipt = JSON.parse(fs.readFileSync(receiptPath, 'utf8'))
    for (const rel of legacyCacheRels) {
      const legacyBackupFile = path.join(backup, ...rel.split('/'))
      fs.mkdirSync(path.dirname(legacyBackupFile), { recursive: true })
      fs.writeFileSync(legacyBackupFile, legacyCacheBytes)
      receipt.files.push({ path: rel, size: legacyCacheBytes.length, sha256: crypto.createHash('sha256').update(legacyCacheBytes).digest('hex') })
    }
    fs.writeFileSync(receiptPath, JSON.stringify(receipt))

    restoreBackup(backup, pkg)
    for (const rel of legacyCacheRels) {
      assert.equal(fs.existsSync(path.join(pkg, ...rel.split('/'))), false, `${rel} is not restored into pkg`)
      assert.deepEqual(fs.readFileSync(path.join(backup, ...rel.split('/'))), legacyCacheBytes, `${rel} stays retained in backup`)
    }
    for (const [rel, bytes] of Object.entries(assets)) {
      assert.deepEqual(fs.readFileSync(path.join(pkg, ...rel.split('/'))), bytes, `${rel} is restored byte-for-byte`)
    }
    assert.equal(fs.existsSync(path.join(pkg, ...failedBundle.split('/'))), false, 'failed candidate native archive is removed on rollback')
    assert.equal(fs.existsSync(path.join(pkg, 'packages/plugin-sdk/generated/obsolete.json')), false, 'failed candidate generated schema is removed on rollback')
    for (const [rel, text] of Object.entries(scaffolding)) {
      assert.equal(fs.readFileSync(path.join(pkg, ...rel.split('/')), 'utf8'), text, `${rel} survives rollback`)
    }

    const stage = path.join(data, 'stage-native')
    const nextFiles = {
      'package.json': Buffer.from(JSON.stringify({ version: NEW })),
      'vendor/ofm-native/active.json': Buffer.from(`{"format":"ofm-native-active/1","bundleDigest":"${'c'.repeat(64)}"}\n`),
      [nextBundle]: Buffer.from('next-native-bundle-bytes'),
      'packages/plugin-sdk/src/index.mjs': Buffer.from('export const sdk = "new";\n'),
    }
    for (const [rel, bytes] of Object.entries(nextFiles)) {
      const file = path.join(stage, ...rel.split('/'))
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, bytes)
    }
    await installStaged(stage, pkg, Object.keys(nextFiles))
    for (const rel of Object.keys(assets)) {
      if (rel.startsWith('packages/') && !(rel in nextFiles)) {
        assert.equal(fs.existsSync(path.join(pkg, ...rel.split('/'))), false, `${rel} is swept when absent from the signed release`)
      }
    }
    assert.equal(fs.existsSync(path.join(pkg, ...oldBundle.split('/'))), false, 'superseded native bundle archive is swept')
    assert.equal(fs.existsSync(path.join(pkg, 'packages/plugin-sdk/src/policy.mjs')), false, 'dropped sdk module is swept')
    assert.equal(fs.existsSync(path.join(pkg, 'packages/plugin-sdk/generated/contracts.schema.json')), false, 'dropped sdk generated file is swept')
    assert.deepEqual(fs.readFileSync(path.join(pkg, ...nextBundle.split('/'))), nextFiles[nextBundle])
    for (const [rel, text] of Object.entries(scaffolding)) {
      assert.equal(fs.readFileSync(path.join(pkg, ...rel.split('/')), 'utf8'), text, `${rel} survives install sweep`)
    }
  } finally {
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

await checkAsync('explicit runtime paths fail closed on ancestor junctions without touching outside files', async () => {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  const bundleFile = `bundle-${'d'.repeat(64)}.json.gz`
  const cases = [
    {
      label: 'pkg/vendor junction',
      linkRel: 'vendor',
      outsideFiles: {
        'ofm-native/active.json': 'outside-active-keep',
        [`ofm-native/${bundleFile}`]: 'outside-bundle-keep',
        'channel-pack/pack.js': 'outside-pack-keep',
      },
      writeRel: 'vendor/ofm-native/active.json',
    },
    {
      label: 'pkg/vendor/ofm-native junction',
      linkRel: 'vendor/ofm-native',
      outsideFiles: {
        'active.json': 'outside-active-keep',
        [bundleFile]: 'outside-bundle-keep',
      },
      writeRel: 'vendor/ofm-native/active.json',
    },
    {
      label: 'pkg/vendor/channel-pack junction',
      linkRel: 'vendor/channel-pack',
      outsideFiles: {
        'pack.js': 'outside-pack-keep',
      },
      writeRel: 'vendor/channel-pack/pack.js',
    },
    {
      label: 'pkg/packages junction',
      linkRel: 'packages',
      outsideFiles: {
        'plugin-sdk/src/index.mjs': 'outside-sdk-keep',
        'plugin-sdk/generated/contracts.schema.json': 'outside-schema-keep',
      },
      writeRel: 'packages/plugin-sdk/src/index.mjs',
    },
    {
      label: 'pkg/packages/plugin-sdk junction',
      linkRel: 'packages/plugin-sdk',
      outsideFiles: {
        'src/index.mjs': 'outside-sdk-keep',
        'generated/contracts.schema.json': 'outside-schema-keep',
      },
      writeRel: 'packages/plugin-sdk/src/index.mjs',
    },
    {
      label: 'pkg/packages/plugin-sdk/generated junction',
      linkRel: 'packages/plugin-sdk/generated',
      outsideFiles: {
        'contracts.schema.json': 'outside-schema-keep',
      },
      writeRel: 'packages/plugin-sdk/generated/contracts.schema.json',
    },
    {
      label: 'pkg/packages/local-hub junction',
      linkRel: 'packages/local-hub',
      outsideFiles: { 'registry.mjs': 'outside-local-hub-keep' },
      writeRel: 'packages/local-hub/registry.mjs',
    },
    {
      label: 'pkg/packages/standalone/web junction',
      linkRel: 'packages/standalone/web',
      outsideFiles: { 'index.html': 'outside-standalone-web-keep' },
      writeRel: 'packages/standalone/web/index.html',
    },
    {
      label: 'pkg/packages/plugin-studio/web junction',
      linkRel: 'packages/plugin-studio/web',
      outsideFiles: { 'app.js': 'outside-plugin-studio-web-keep' },
      writeRel: 'packages/plugin-studio/web/app.js',
    },
  ]

  for (const item of cases) {
    const pkg = makePackage(OLD)
    const data = makeDataDir()
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-outside-'))
    const cleanBackup = path.join(data, 'clean-rollback')
    const stageSweep = path.join(data, 'stage-sweep')
    const stageWrite = path.join(data, 'stage-write')
    try {
      // Take a valid pre-junction rollback snapshot first so restoreBackup can be exercised against a later junction.
      await backupPackage(pkg, cleanBackup)

      for (const [rel, text] of Object.entries(item.outsideFiles)) {
        const file = path.join(outside, ...rel.split('/'))
        fs.mkdirSync(path.dirname(file), { recursive: true })
        fs.writeFileSync(file, text)
      }
      const linkPath = path.join(pkg, ...item.linkRel.split('/'))
      fs.mkdirSync(path.dirname(linkPath), { recursive: true })
      fs.symlinkSync(outside, linkPath, linkType)

      assert.throws(() => listPackageFiles(pkg), /unsafe package path/, `${item.label}: listPackageFiles fails closed`)
      await assert.rejects(() => backupPackage(pkg, path.join(data, 'blocked-backup')), /unsafe package path/, `${item.label}: backupPackage fails closed`)

      fs.mkdirSync(stageSweep, { recursive: true })
      fs.writeFileSync(path.join(stageSweep, 'package.json'), JSON.stringify({ version: NEW }))
      await assert.rejects(() => installStaged(stageSweep, pkg, ['package.json']), /unsafe package path/, `${item.label}: installStaged sweep fails closed`)
      assert.equal(updaterVersion(pkg), OLD, `${item.label}: failed preflight leaves installed package untouched`)

      const writeTarget = path.join(stageWrite, ...item.writeRel.split('/'))
      fs.mkdirSync(path.dirname(writeTarget), { recursive: true })
      fs.writeFileSync(writeTarget, 'overwritten-through-junction')
      await assert.rejects(() => installStaged(stageWrite, pkg, [item.writeRel]), /unsafe package path/, `${item.label}: installStaged write fails closed`)

      const entry = path.join(pkg, 'index.js')
      fs.writeFileSync(entry, 'candidate entry before rollback')
      assert.throws(() => restoreBackup(cleanBackup, pkg), /unsafe package path/, `${item.label}: restoreBackup fails closed`)
      assert.equal(fs.readFileSync(entry, 'utf8'), 'candidate entry before rollback', `${item.label}: refused rollback leaves the current package untouched`)

      for (const [rel, text] of Object.entries(item.outsideFiles)) {
        const file = path.join(outside, ...rel.split('/'))
        assert.equal(fs.existsSync(file), true, `${item.label}: outside file ${rel} must not be deleted`)
        assert.equal(fs.readFileSync(file, 'utf8'), text, `${item.label}: outside file ${rel} must not be overwritten`)
      }
    } finally {
      fs.rmSync(pkg, { recursive: true, force: true })
      fs.rmSync(data, { recursive: true, force: true })
      fs.rmSync(outside, { recursive: true, force: true })
    }
  }

  // Also verify leaf file symlinks under real explicit runtime directories fail closed
  // on platforms/privileges that allow creating file symlinks (e.g. Linux/macOS CI).
  const leafPkg = makePackage(OLD)
  const leafOutside = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-outside-leaf-'))
  try {
    const outsideTarget = path.join(leafOutside, 'active.json')
    fs.writeFileSync(outsideTarget, 'outside-leaf-keep')
    const nativeDir = path.join(leafPkg, 'vendor', 'ofm-native')
    fs.mkdirSync(nativeDir, { recursive: true })
    let createdLeafSymlink = false
    try {
      fs.symlinkSync(outsideTarget, path.join(nativeDir, 'active.json'), 'file')
      createdLeafSymlink = true
    } catch (error) {
      if (!['EPERM', 'EACCES'].includes(error?.code)) throw error
    }
    if (createdLeafSymlink) {
      assert.throws(() => listPackageFiles(leafPkg), /unsafe package path/, 'leaf active.json symlink fails closed')
      assert.equal(fs.readFileSync(outsideTarget, 'utf8'), 'outside-leaf-keep')
    }
  } finally {
    fs.rmSync(leafPkg, { recursive: true, force: true })
    fs.rmSync(leafOutside, { recursive: true, force: true })
  }
})

await checkAsync('package root under an external ancestor junction still backs up, installs, and restores cleanly', async () => {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir'
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-ancestor-pkg-'))
  const data = makeDataDir()
  try {
    const realParent = path.join(scratch, 'real-parent')
    const realPkg = path.join(realParent, 'pkg')
    fs.mkdirSync(realPkg, { recursive: true })
    for (const [rel, body] of Object.entries(oldFiles)) {
      const file = path.join(realPkg, ...rel.split('/'))
      fs.mkdirSync(path.dirname(file), { recursive: true })
      fs.writeFileSync(file, body)
    }
    const activeRel = 'vendor/ofm-native/active.json'
    const activeOld = Buffer.from(`{"format":"ofm-native-active/1","bundleDigest":"${'e'.repeat(64)}"}\n`)
    fs.mkdirSync(path.join(realPkg, 'vendor/ofm-native'), { recursive: true })
    fs.writeFileSync(path.join(realPkg, ...activeRel.split('/')), activeOld)

    const linkedParent = path.join(scratch, 'linked-parent')
    fs.symlinkSync(realParent, linkedParent, linkType)
    const linkedPkg = path.join(linkedParent, 'pkg')

    const listed = listPackageFiles(linkedPkg)
    assert.equal(listed.includes(activeRel), true)

    const backup = path.join(data, 'rollback')
    await backupPackage(linkedPkg, backup)

    const stage = path.join(data, 'stage')
    const activeNew = Buffer.from(`{"format":"ofm-native-active/1","bundleDigest":"${'f'.repeat(64)}"}\n`)
    fs.mkdirSync(path.join(stage, 'vendor/ofm-native'), { recursive: true })
    fs.writeFileSync(path.join(stage, 'package.json'), JSON.stringify({ version: NEW }))
    fs.writeFileSync(path.join(stage, 'index.js'), oldFiles['index.js'])
    fs.writeFileSync(path.join(stage, ...activeRel.split('/')), activeNew)
    await installStaged(stage, linkedPkg, ['package.json', 'index.js', activeRel])
    assert.deepEqual(fs.readFileSync(path.join(realPkg, ...activeRel.split('/'))), activeNew)

    restoreBackup(backup, linkedPkg)
    assert.deepEqual(fs.readFileSync(path.join(realPkg, ...activeRel.split('/'))), activeOld)
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

await checkAsync('source checkout upgrades keep nested tests, docs and local notes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-source-upgrade-'))
  const pkg = path.join(root, 'pkg'), stage = path.join(root, 'stage')
  try {
    fs.mkdirSync(path.join(pkg, '.git'), { recursive: true })
    const manifest = JSON.stringify({
      name: 'source-checkout-fixture', version: '1.0.0', type: 'module',
      files: ['packages/local-hub/example/index.mjs', 'src/keep.js'],
    })
    const runtime = 'packages/local-hub/example/index.mjs'
    const runtimeSrc = 'src/keep.js'
    const devFiles = {
      'packages/local-hub/example/tests/unit.test.mjs': 'export const test = true\n',
      'packages/local-hub/example/README.md': '# Development notes\n',
      'packages/local-hub/example/local-notes.md': 'untracked local work\n',
      'src/plugin-platform/tests/nested.test.mjs': 'export const nested = true\n',
      'src/plugin-platform/README.md': '# Nested development notes\n',
      'client/src/ui.js': 'export const client = true\n',
      'README.md': '# Root development notes\n',
    }
    fs.writeFileSync(path.join(pkg, 'package.json'), manifest)
    fs.mkdirSync(path.dirname(path.join(pkg, ...runtime.split('/'))), { recursive: true })
    fs.writeFileSync(path.join(pkg, ...runtime.split('/')), 'export const version = "old"\n')
    fs.mkdirSync(path.dirname(path.join(pkg, ...runtimeSrc.split('/'))), { recursive: true })
    fs.writeFileSync(path.join(pkg, ...runtimeSrc.split('/')), 'export const srcVersion = "old"\n')
    for (const [rel, body] of Object.entries(devFiles)) {
      const target = path.join(pkg, ...rel.split('/'))
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, body)
    }
    const listed = listPackageFiles(pkg)
    assert.ok(listed.includes(runtime))
    assert.ok(listed.includes(runtimeSrc))
    for (const rel of Object.keys(devFiles)) assert.equal(listed.includes(rel), false, `${rel} stays outside the upgrade set`)

    fs.mkdirSync(stage, { recursive: true })
    fs.writeFileSync(path.join(stage, 'package.json'), manifest)
    fs.mkdirSync(path.dirname(path.join(stage, ...runtime.split('/'))), { recursive: true })
    fs.writeFileSync(path.join(stage, ...runtime.split('/')), 'export const version = "new"\n')
    fs.mkdirSync(path.dirname(path.join(stage, ...runtimeSrc.split('/'))), { recursive: true })
    fs.writeFileSync(path.join(stage, ...runtimeSrc.split('/')), 'export const srcVersion = "new"\n')
    await installStaged(stage, pkg, ['package.json', runtime, runtimeSrc])

    assert.equal(fs.readFileSync(path.join(pkg, ...runtime.split('/')), 'utf8'), 'export const version = "new"\n')
    assert.equal(fs.readFileSync(path.join(pkg, ...runtimeSrc.split('/')), 'utf8'), 'export const srcVersion = "new"\n')
    for (const [rel, body] of Object.entries(devFiles)) {
      assert.equal(fs.readFileSync(path.join(pkg, ...rel.split('/')), 'utf8'), body, `${rel} survives the source checkout upgrade`)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

await checkAsync('source checkout glob allowlists include zero-level globstar and filter package directories', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-source-glob-'))
  const pkg = path.join(root, 'pkg'), stage = path.join(root, 'stage')
  try {
    fs.mkdirSync(path.join(pkg, '.git'), { recursive: true })
    const manifest = JSON.stringify({
      name: 'source-glob-fixture', version: '1.0.0', type: 'module',
      files: ['src/**/*.js', 'packages/local-hub/example/*.mjs'],
    })
    const files = {
      'src/direct.js': 'export const direct = true\n',
      'src/nested/deep.js': 'export const deep = true\n',
      'src/skip.test.mjs': 'export const skipped = true\n',
      'packages/local-hub/example/keep.mjs': 'export const keep = true\n',
      'packages/local-hub/example/README.md': '# keep dev docs\n',
      'packages/local-hub/example/tests/unit.test.mjs': 'export const test = true\n',
    }
    for (const [rel, body] of Object.entries(files)) {
      const target = path.join(pkg, ...rel.split('/'))
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.writeFileSync(target, body)
    }
    fs.writeFileSync(path.join(pkg, 'package.json'), manifest)
    const listed = new Set(listPackageFiles(pkg))
    for (const rel of ['src/direct.js', 'src/nested/deep.js', 'packages/local-hub/example/keep.mjs']) {
      assert.equal(listed.has(rel), true, `${rel} must be allowed by glob`)
    }
    for (const rel of ['src/skip.test.mjs', 'packages/local-hub/example/README.md', 'packages/local-hub/example/tests/unit.test.mjs']) {
      assert.equal(listed.has(rel), false, `${rel} must stay outside the allowlist`)
    }
    fs.mkdirSync(path.join(stage, 'src'), { recursive: true })
    fs.writeFileSync(path.join(stage, 'package.json'), manifest)
    fs.writeFileSync(path.join(stage, 'src/direct.js'), 'export const direct = "new"\n')
    fs.mkdirSync(path.join(stage, 'packages/local-hub/example'), { recursive: true })
    fs.writeFileSync(path.join(stage, 'packages/local-hub/example/keep.mjs'), 'export const keep = "new"\n')
    await installStaged(stage, pkg, ['package.json', 'src/direct.js', 'packages/local-hub/example/keep.mjs'])
    for (const rel of ['src/skip.test.mjs', 'packages/local-hub/example/README.md', 'packages/local-hub/example/tests/unit.test.mjs']) {
      assert.equal(fs.readFileSync(path.join(pkg, ...rel.split('/')), 'utf8'), files[rel], `${rel} survives the glob upgrade`)
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

await checkAsync('source checkout package-directory allowlists honor negation and absent directories', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-source-glob-hub-'))
  const pkg = path.join(root, 'pkg'), bare = path.join(root, 'bare')
  try {
    for (const dir of [pkg, bare]) fs.mkdirSync(path.join(dir, '.git'), { recursive: true })
    const files = {
      'src/a.js': 'a\n', 'src/b.js': 'b\n', 'src/c.mjs': 'c\n', 'src/d.cjs': 'd\n', 'src/e.txt': 'e\n',
      'packages/local-hub/example/keep.mjs': 'keep\n',
      'packages/local-hub/example/README.md': 'docs\n',
      'packages/local-hub/example/tests/unit.test.mjs': 'test\n',
    }
    for (const dir of [pkg, bare]) {
      for (const [rel, body] of Object.entries(files)) {
        const target = path.join(dir, ...rel.split('/'))
        fs.mkdirSync(path.dirname(target), { recursive: true })
        fs.writeFileSync(target, body)
      }
    }
    fs.writeFileSync(path.join(pkg, 'package.json'), JSON.stringify({
      name: 'source-glob-hub', version: '1.0.0', type: 'module',
      files: ['src/[ab].js', 'src/*.{mjs,cjs}', 'packages/local-hub/example/**', '!packages/local-hub/example/tests/**'],
    }))
    const listed = new Set(listPackageFiles(pkg))
    for (const rel of ['src/a.js', 'src/b.js', 'src/c.mjs', 'src/d.cjs', 'packages/local-hub/example/keep.mjs', 'packages/local-hub/example/README.md']) {
      assert.equal(listed.has(rel), true, `${rel} must match the source checkout allowlist`)
    }
    for (const rel of ['src/e.txt', 'packages/local-hub/example/tests/unit.test.mjs']) {
      assert.equal(listed.has(rel), false, `${rel} must be excluded`)
    }
    fs.writeFileSync(path.join(bare, 'package.json'), JSON.stringify({
      name: 'source-glob-bare', version: '1.0.0', type: 'module',
      files: ['src/[ab].js', 'src/*.{mjs,cjs}'],
    }))
    const bareListed = new Set(listPackageFiles(bare))
    assert.equal(bareListed.has('src/a.js'), true)
    assert.equal(bareListed.has('packages/local-hub/example/keep.mjs'), false,
      'a package directory absent from package.json#files contributes no source checkout files')
  } finally {
    fs.rmSync(root, { recursive: true, force: true })
  }
})

check('listPackageFiles covers every shipped file listed in package.json', () => {
  const repoRoot = fileURLToPath(new URL('..', import.meta.url))
  const pkgJson = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'))
  const nativeEntries = pkgJson.files.filter(rel => rel === 'vendor/ofm-native' || rel.startsWith('vendor/ofm-native/'))
  assert.ok(nativeEntries.includes('vendor/ofm-native/active.json'))
  for (const rel of nativeEntries) {
    assert.match(rel, /^vendor\/ofm-native\/(?:active\.json|bundle-[0-9a-f]{64}\.json\.gz)$/,
      `native bundle packaging must name immutable files, not its mutable cache: ${rel}`)
  }
  const listed = new Set(listPackageFiles(repoRoot))
  const missing = []
  const walk = rel => {
    const abs = path.join(repoRoot, ...rel.split('/'))
    const stat = fs.lstatSync(abs)
    if (stat.isDirectory()) {
      for (const entry of fs.readdirSync(abs, { withFileTypes: true })) {
        if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
        walk(`${rel}/${entry.name}`)
      }
    } else if (stat.isFile() && !listed.has(rel)) {
      missing.push(rel)
    }
  }
  for (const rel of ['package.json', ...(pkgJson.files ?? [])]) walk(rel)
  assert.deepEqual(missing, [], `listPackageFiles missed shipped runtime files: ${missing.join(', ')}`)
})

await checkAsync('a non-file installation scratch path is refused before writes and transaction state', async () => {
  const pkg = makePackage(OLD)
  const data = makeDataDir()
  const copy = fs.copyFileSync
  let packageWrites = 0
  try {
    fs.mkdirSync(path.join(pkg, 'client.js.ofm-new'))
    fs.copyFileSync = (source, target, ...args) => {
      if (target.startsWith(pkg + path.sep)) packageWrites++
      return copy(source, target, ...args)
    }
    const updater = fixtureUpdater(pkg, data, OLD)
    await assert.rejects(() => updater.apply(), /unsafe package path.*client\.js\.ofm-new.*regular file/)
    assert.equal(packageWrites, 0)
    assert.equal(updater.status().phase, 'idle')
    assert.equal(updater.status().recoveryRequired, false)
    assert.equal(updaterVersion(pkg), OLD)
    assert.equal(fs.readFileSync(path.join(pkg, 'index.js'), 'utf8'), oldFiles['index.js'])
  } finally {
    fs.copyFileSync = copy
    fs.rmSync(pkg, { recursive: true, force: true })
    fs.rmSync(data, { recursive: true, force: true })
  }
})

for (const closer of [server, corruptServer, badManifestServer]) closer.close()
if (failures === 0) console.log('updater-test: OK')
else { console.error(`updater-test: ${failures} failure(s)`); process.exit(1) }
