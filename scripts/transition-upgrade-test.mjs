// Run the historical installer (not the current updater on an old tree) and
// then the transitioned package in another process, without any network I/O.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { exerciseLegacyBridge } from './lib/legacy-bridge-fixture.mjs'
import { releaseTree } from './prepare-release.mjs'
import { transitionFiles } from './lib/transition.mjs'
import { parseManifest, signManifest, verifyManifestSignature } from '../src/updater.js'
import { stableMessage } from '../src/update-channel.js'

const repo = fileURLToPath(new URL('..', import.meta.url))
const git = (...args) => execFileSync('git', args, { cwd: repo, maxBuffer: 32 * 1024 * 1024 })
const sum = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
// Full main history (even a --no-tags clone) contains every offline fixture.
// Optional --archives DIR uses verified GitHub archives for 1.3.1, 2.5.9
// and 3.0.5; all runtime blobs still have to match their pinned manifests.
const archives = process.argv[2] === '--archives' ? path.resolve(process.argv[3]) : null
const history = [
  // Reproduce the 3.1.1 link: layout using the published bytes merged on
  // main (#1289); no v3.1.1 tag or downloadable archive is required.
  ['3.1.1', 'a06a59ec897861cb0ceda1e744b569e500830e15', 'dfb2913bee9c614a27a2f4be1fb8904f8bac7494d4858dcaddab0ef60d917693'],
  ['1.3.1', 'cb4e2c307ec73a09d97a8595d4f76416b0a1fc83', '2c845c6cf1d121d7388426dd6c5a309b50a0aa448abb669dc5b3c8568a03e1d0'],
  ['2.5.9', '25ab765d6bb860779dbd8c53062953524f3cac09', '6dbbd82b6dab3788bead5f1792c825bf2f979b6802848ce566143ea14aef123d'],
  ['3.0.5', '301e10333e1bd86fbe6fbaf086641842a82c9ee7', '4297fa38c280d244ae47514b745fe97220dcddabf9792520e0ade53850ed48bf'],
]
// #1302 synced the tagged v3.1.2 runtime and its complete signed manifest
// verbatim, so the exact target is available without fetching historical tags.
const linkedTarget = 'd83417d9e8662085fc9a382df2ead0ebfc5203ac'
const linkedManifestHash = '9c5eaf13d867c0afec17b02bf9a58a52b593014f6d08d61a22868860b630a0c0'
const scratch = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'ofm-transition-'))
const installTimeout = process.platform === 'win32' ? 120_000 : 30_000
try {
  const head = git('rev-parse', 'HEAD').toString().trim()
  const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
  const verifyKey = publicKey.export({ type: 'spki', format: 'der' }).toString('base64')
  const targets = new Map()
  for (const [version, revision, updaterHash] of history) {
    const linked = version === '3.1.1'
    const commit = linked ? linkedTarget : head
    if (!targets.has(commit)) {
      const tree = releaseTree(repo, commit)
      if (linked) {
        const release = tree.readFile('feed/released.json')
        assert.equal(sum(release), linkedManifestHash, 'exact v3.1.2 signed release manifest bytes')
        assert.deepEqual(tree.files, parseManifest(JSON.parse(release)).files, 'exact v3.1.2 runtime files')
      }
      const manifest = parseManifest({ version: tree.pkg.version, files: tree.files, publishedAt: Date.now() })
      manifest.signature = signManifest(manifest, privateKey)
      const wire = transitionFiles(tree, manifest, privateKey, verifyKey)
      const legacy = parseManifest(JSON.parse(wire.get('feed/manifest.json')))
      assert.ok(legacy.files.length <= 80 && legacy.files.every(f => f.size <= 4 * 1024 * 1024))
      assert.ok(verifyManifestSignature(legacy, verifyKey))
      targets.set(commit, { tree, manifest, wire, legacy })
    }
    const { tree, manifest, wire, legacy } = targets.get(commit)
    const profile = path.join(scratch, version)
    const hostDir = path.join(profile, 'node_modules/dsh-our-free-model')
    const pkgDir = linked ? path.join(profile, 'plugins/dsh-our-free-model') : hostDir
    if (linked) {
      assert.equal(manifest.version, '3.1.2')
      fs.mkdirSync(pkgDir, { recursive: true })
      fs.mkdirSync(path.dirname(hostDir), { recursive: true })
      fs.symlinkSync(pkgDir, hostDir, 'junction')
    }
    const dataDir = path.join(profile, 'data')
    fs.mkdirSync(pkgDir, { recursive: true })
    fs.mkdirSync(dataDir)
    const old = JSON.parse(git('show', revision + ':feed/manifest.json'))
    const prefix = version === '1.3.1' ? 'dsh-our-free-model-1.3.1/' : 'package/'
    const tar = process.env.SystemRoot ? path.join(process.env.SystemRoot, 'System32/tar.exe') : 'tar'
    for (const row of old.files) {
      const dest = path.join(pkgDir, row.path)
      fs.mkdirSync(path.dirname(dest), { recursive: true })
      const data = archives && !linked ? execFileSync(tar, ['-xOf', path.join(archives, version + '.tgz'), prefix + row.path],
        { maxBuffer: 8 * 1024 * 1024 }) : git('show', revision + ':' + row.path)
      assert.equal(sum(data), row.sha256, version + ' ' + row.path)
      fs.writeFileSync(dest, data)
    }
    assert.equal(sum(fs.readFileSync(path.join(pkgDir, 'src/updater.js'))), updaterHash)
    const historical = await import(pathToFileURL(path.join(pkgDir, 'src/updater.js')))
    if (version === '3.0.5') {
      await exerciseLegacyBridge({ scratch, historical, pkgDir, tree, privateKey, verifyKey })
    }
    const updater = new historical.PluginUpdater({ pkgDir, dataDir, settings: () => ({}),
      // Use the unmodified historical endpoints and resolution logic. Stub
      // the network boundary only. 1.3.1 has no signature verifier at all.
      manifestPublicKey: verifyKey,
      fetchImpl: async raw => {
        const url = new URL(raw)
        if (url.hostname === 'api.github.com' && url.pathname.endsWith('/commits/main')) return Response.json({ sha: commit })
        const offset = url.pathname.indexOf('/feed/')
        assert.ok(offset > 0, url.pathname)
        const file = url.pathname.slice(offset + 1)
        assert.ok(wire.has(file), file)
        return new Response(wire.get(file))
      } })
    assert.equal(updater.currentVersion(), version)
    await updater.apply({ version: manifest.version })
    // DSH reads the declared loader overlay and web client from package.json
    // before it imports the entry. If the frozen bootstrap omits either, the
    // host fails with ENOENT and expand() never runs.
    const installed = JSON.parse(fs.readFileSync(path.join(hostDir, 'package.json'), 'utf8'))
    const overlay = path.join(hostDir, installed.dsh.bundle.patch)
    const client = path.join(hostDir, installed.exports['./client'])
    assert.equal(sum(fs.readFileSync(overlay)), sum(tree.readFile('cordis.patch.yml')))
    assert.equal(sum(fs.readFileSync(client)), sum(tree.readFile('client.js')))
    const boot = () => execFileSync(process.execPath, ['--input-type=module', '-e',
      "import * as plugin from './index.js';import assert from 'node:assert/strict';" +
      "assert.equal(plugin.version, process.argv[1]);assert.equal(typeof plugin.apply, 'function')",
      manifest.version], { cwd: hostDir, stdio: 'pipe', timeout: installTimeout })
    if (version === '3.0.5') {
      const chunk = legacy.files.find(f => f.path.endsWith('.gz')).path
      const part = path.join(pkgDir, chunk)
      const bytes = fs.readFileSync(part)
      fs.writeFileSync(part, Buffer.alloc(bytes.length))
      assert.throws(boot, /transition chunk hash/)
      fs.writeFileSync(part, bytes)
    }
    boot()
    for (const row of tree.files) assert.equal(sum(fs.readFileSync(path.join(pkgDir, row.path))), row.sha256, row.path)
    const next = new Map([
      ['package.json', Buffer.from('{"type":"module","version":"999.0.0"}')],
      ['index.js', Buffer.from("export const version = '999.0.0'; export function apply() {}")],
    ])
    const later = parseManifest({ version: '999.0.0', files: [...next].map(([path, body]) => ({
      path, size: body.length, sha256: sum(body),
    })) })
    later.signature = signManifest(later, privateKey)
    const pointer = { sequence: 2, version: later.version, tag: 'v' + later.version,
      commit: 'a'.repeat(40), manifestSha256: sum(JSON.stringify(later)) }
    pointer.signature = crypto.sign(null, stableMessage(pointer), privateKey).toString('base64')
    execFileSync(process.execPath, [fileURLToPath(new URL('./lib/transition-successor-fixture.mjs', import.meta.url))], {
      input: JSON.stringify({ pkgDir: hostDir, dataDir, verifyKey, later, pointer,
        files: [...next].map(([name, bytes]) => [name, bytes.toString('utf8')]) }),
      stdio: ['pipe', 'pipe', 'pipe'], timeout: installTimeout,
    })
    const from = linked ? version + ' (link: profile)' : version
    console.log('ok', from, '→', manifest.version, ':', legacy.files.length, 'wire files →', tree.files.length, 'exact Git blobs → stable')
  }
} finally { fs.rmSync(scratch, { recursive: true, force: true }) }
