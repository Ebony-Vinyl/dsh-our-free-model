/** Exercise the signing boundary with disposable Git repositories and keys. */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync, spawnSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { makeChannelCommit, stableFiles, verifyChannel } from './promote-stable.mjs'
import { prepareRelease, releaseTree } from './prepare-release.mjs'
import { transitionFiles } from './lib/transition.mjs'
import { MAX_FILES, parseManifest, verifyManifestSignature } from '../src/updater.js'
import { publishedBytes } from './lib/published-bytes.mjs'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-preparation-test-'))
const repo = path.join(scratch, 'candidate')
fs.mkdirSync(repo)
const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
const write = (rel, data) => {
  const file = path.join(repo, rel)
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, typeof data === 'object' && !Buffer.isBuffer(data) ? `${JSON.stringify(data, null, 2)}\n` : data)
}
const commit = label => { git('add', '.'); git('commit', '-qm', label); return git('rev-parse', 'HEAD') }
const { privateKey, publicKey } = crypto.generateKeyPairSync('ed25519')
const verificationKey = publicKey.export({ format: 'der', type: 'spki' }).toString('base64')
const prepare = (base, candidate, name, extra = {}) => prepareRelease({
  repo, base, candidate, signingKey: privateKey, verificationKey,
  output: path.join(scratch, name), ...extra,
})
let checks = 0
const check = (name, fn) => { fn(); checks += 1; console.log(`ok   ${name}`) }

try {
  git('init', '-q', '--initial-branch=main')
  git('config', 'user.email', 'fixture@example.invalid')
  git('config', 'user.name', 'release fixture')
  git('config', 'core.autocrlf', 'false')
  const pkg = {
    name: 'fixture', version: '1.4.4', files: ['index.js', 'client.js', 'cordis.patch.yml', 'README.md', 'src'],
    dsh: { bundle: { patch: './cordis.patch.yml' } }, exports: { './client': './client.js' },
  }
  write('package.json', pkg)
  write('index.js', 'export const version = 1\n')
  write('client.js', 'export {}\n')
  write('cordis.patch.yml', '- insert: []\n')
  write('README.md', 'fixture\n')
  write('src/nested/module.js', 'export const value = 1\n')
  write('src/blob.bin', Buffer.from([0, 13, 10, 4]))
  write('feed/manifest.json', { version: pkg.version, notes: 'reviewed notes', files: [] })
  write('catalog/integrity.json', { version: pkg.version, algorithm: 'sha256', files: [] })
  write('catalog/dsh-plugin.json', { version: pkg.version, source: { revision: '0'.repeat(40) } })
  write('catalog/provenance.json', { subject: { version: pkg.version, sourceRevision: '0'.repeat(40) } })
  const base = commit('base')
  const sentinel = path.join(scratch, 'candidate-code-executed')
  const malicious = `import fs from 'node:fs'; fs.writeFileSync(${JSON.stringify(sentinel)}, 'executed'); throw new Error('candidate ran')\n`
  write('src/updater.js', malicious)
  write('src/update-channel.js', malicious)
  write('src/upgrade-files.js', malicious)
  write('scripts/build-manifest.mjs', malicious)
  write('scripts/prepare-release.mjs', malicious)
  write('index.js', 'export const version = 2\n')
  const content = commit('reviewed code')
  write('docs/note.md', 'non-published documentation\n')
  const candidate = commit('documentation')
  const receipt = prepare(base, candidate, 'prepared')
  const patch = fs.readFileSync(path.join(scratch, 'prepared/release.patch'))
  check('candidate code and its replacement signing scripts never execute', () => assert.equal(fs.existsSync(sentinel), false))
  check('receipt binds the base, exact candidate, last content commit and patch bytes', () => {
    assert.equal(receipt.base, base)
    assert.equal(receipt.candidate, candidate)
    assert.equal(receipt.contentRevision, content)
    assert.equal(receipt.patchSha256, crypto.createHash('sha256').update(patch).digest('hex'))
  })
  check('preparation does not change the candidate checkout or commit', () => {
    assert.equal(git('status', '--porcelain'), '')
    assert.equal(git('rev-parse', 'HEAD'), candidate)
  })
  const patchFile = path.join(scratch, 'prepared/release.patch')
  git('apply', '--check', patchFile)
  git('apply', patchFile)
  const manifest = JSON.parse(fs.readFileSync(path.join(repo, 'feed/manifest.json')))
  check('the actual updater verifier accepts the prepared signature', () =>
    assert.equal(verifyManifestSignature(parseManifest(manifest), verificationKey), true))
  check('all nested files and binary/LF byte digests describe the candidate', () => {
    assert.equal(manifest.files.length, 10)
    for (const row of manifest.files) {
      const bytes = publishedBytes(fs.readFileSync(path.join(repo, row.path)))
      assert.equal(row.size, bytes.length)
      assert.equal(row.sha256, crypto.createHash('sha256').update(bytes).digest('hex'))
    }
    assert.equal(manifest.files.find(row => row.path === 'src/blob.bin').size, 4)
    assert.equal(manifest.files.find(row => row.path === 'README.md').size, 8)
  })
  check('both catalog revisions name the content commit after a metadata-only commit', () => {
    commit('signature and catalog')
    assert.equal(JSON.parse(fs.readFileSync(path.join(repo, 'catalog/dsh-plugin.json'))).source.revision, content)
    assert.equal(JSON.parse(fs.readFileSync(path.join(repo, 'catalog/provenance.json'))).subject.sourceRevision, content)
    assert.equal(git('log', '-1', '--format=%H', '--', 'package.json', ...pkg.files), content)
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(repo, 'catalog/integrity.json'))).files, manifest.files)
  })
  const metadata = git('rev-parse', 'HEAD')
  check('transition carries the exact host files before the package declares them', () => {
    const tree = releaseTree(repo, metadata)
    const build = input => transitionFiles(input, manifest, privateKey, verificationKey)
    const wire = build(tree)
    const paths = JSON.parse(wire.get('feed/manifest.json')).files.map(file => file.path)
    assert.equal(paths.at(-1), 'index.js')
    for (const name of ['cordis.patch.yml', 'client.js']) {
      assert.ok(paths.includes(name) && paths.indexOf(name) < paths.indexOf('package.json'), name)
      assert.deepEqual(wire.get('feed/bootstrap/' + name), tree.readFile(name))
      const files = manifest.files.filter(file => file.path !== name)
      assert.throws(() => transitionFiles(tree, { ...manifest, files }, privateKey, verificationKey),
        { message: 'missing transition requirement ' + name })
    }
    // Keep both original files, but change only the package declarations.
    // A host follows those declarations before it can import the bootstrap.
    for (const fields of [{ dsh: { bundle: { patch: './renamed.yml' } } }, { exports: { './client': './web.js' } }]) {
      const changed = { ...tree.pkg, ...fields }
      assert.throws(() => build({ ...tree, pkg: changed }), /transition host path/)
    }
  })
  const promote = (extra = {}) => stableFiles({
    repo, version: pkg.version, commit: metadata, signingKey: privateKey, verifyKey: verificationKey, sequence: 1, ...extra,
  })
  check('stable promotion reads exact tag bytes and round-trips an immutable signed ledger', () => {
    const data = promote()
    const channel = makeChannelCommit({ repo, data })
    assert.equal(verifyChannel(repo, channel, verificationKey).commit, metadata)
    assert.equal(git('rev-parse', 'HEAD'), metadata, 'does not advance any ref')
    assert.equal(git('status', '--porcelain'), '')
    assert.equal(fs.existsSync(sentinel), false, 'never executed tagged code')
    assert.throws(() => promote({ previous: channel, sequence: 1 }), /sequence/)
    assert.throws(() => promote({ previous: channel, sequence: 2 }), /version/)
    assert.throws(() => promote({ version: '2.0.0' }), /version/)
    assert.throws(() => promote({ commit: content }), /file list|manifest/)
    git('switch', '-q', '-c', 'second-release', metadata)
    write('package.json', { ...pkg, version: '1.4.5' })
    const newer = commit('next candidate')
    prepare(metadata, newer, 'second')
    git('apply', path.join(scratch, 'second/release.patch'))
    const next = commit('next tagged tree')
    const updated = promote({ version: '1.4.5', sequence: 2, commit: next, previous: channel })
    const advanced = makeChannelCommit({ repo, previous: channel, data: updated })
    assert.equal(verifyChannel(repo, advanced, verificationKey).sequence, 2)
    assert.equal(git('diff', '--name-only', channel, advanced, '--', 'feed/bootstrap', 'feed/manifest.json', 'versions/1.4.4.json'), '')
    assert.notEqual(git('diff', '--name-only', channel, advanced, '--', 'feed/released.json'), '')
    git('switch', '-q', 'main')
    const changed = new Map(data)
    changed.set('feed/bootstrap/index.js', Buffer.from('changed'))
    const badBootstrap = makeChannelCommit({ repo, previous: channel, data: changed })
    assert.throws(() => verifyChannel(repo, badBootstrap, verificationKey), /bootstrap drift/)
    const forged = new Map(data)
    forged.set('feed/released.json', Buffer.from('changed'))
    const other = makeChannelCommit({ repo, previous: channel, data: forged })
    assert.throws(() => verifyChannel(repo, other, verificationKey), /manifest mismatch/)
  })
  check('a normal PR merge preserves the catalog content revision', () => {
    git('branch', 'signed-candidate', metadata)
    git('switch', '-q', '-c', 'integration', base)
    git('merge', '--no-ff', '-qm', 'prospective PR merge', 'signed-candidate')
    assert.equal(git('log', '-1', '--format=%H', '--', 'package.json', ...pkg.files), content)
    git('switch', '-q', 'main')
  })
  check('patch contains only the four release records, without keys', () => {
    const paths = patch.toString().split('\n').filter(line => line.startsWith('diff --git ')).map(line => line.split(' ')[3].slice(2)).sort()
    assert.deepEqual(paths, ['catalog/dsh-plugin.json', 'catalog/integrity.json', 'catalog/provenance.json', 'feed/manifest.json'])
    assert.equal(patch.toString().includes('PRIVATE KEY'), false)
  })
  check('tampering with a signed digest is rejected by the updater', () => {
    const bad = structuredClone(manifest)
    bad.files[0].sha256 = '0'.repeat(64)
    assert.equal(verifyManifestSignature(parseManifest(bad), verificationKey), false)
  })
  check('a wrong release key fails before writing output', () => {
    const other = crypto.generateKeyPairSync('ed25519').privateKey
    assert.throws(() => prepare(base, metadata, 'wrong-key', { signingKey: other }), /pinned release key/)
    assert.equal(fs.existsSync(path.join(scratch, 'wrong-key')), false)
  })
  check('an invalid SHA or non-ancestor base cannot be signed', () => {
    assert.throws(() => prepare(base, '--help', 'bad-sha'), /full lowercase commit SHAs/)
    assert.throws(() => prepare(metadata, base, 'bad-base'))
  })
  write('README.md', 'fixture\r\n')
  const drift = commit('CRLF in a Git blob')
  check('raw Git text bytes that would be normalized are refused before signing', () =>
    assert.throws(() => prepare(base, drift, 'drift'), /Git blob.*README/))
  write('README.md', 'fixture\n')
  write('package.json', { ...pkg, version: '1.0.0' })
  const downgrade = commit('downgrade')
  check('release version downgrade is rejected', () =>
    assert.throws(() => prepare(base, downgrade, 'downgrade'), /version downgrade/))
  write('package.json', { ...pkg, files: ['../outside'] })
  const outside = commit('unsafe path')
  check('package paths cannot escape the candidate or become pathspec options', () =>
    assert.throws(() => prepare(base, outside, 'outside'), /unsafe package files entry/))
  const v3Files = Array.from({ length: 85 }, (_, index) => 'v3-' + index + '.js')
  for (const file of v3Files) write(file, 'export {}\n')
  write('package.json', { ...pkg, files: v3Files })
  const v3 = commit('3.0.0-sized package files list')
  check('accepts 85 explicit files, as on OFM 3.0.0', () => {
    assert.equal(prepare(base, v3, 'v3').files, 86)
  })
  write('package.json', { ...pkg, files: Array.from({ length: MAX_FILES }, (_, index) => 'entry-' + index + '.js') })
  const above = commit('package entries leave no room for package.json')
  check('package list cannot exceed the updater budget once package.json is included', () =>
    assert.throws(() => prepare(base, above, 'too-many-entries'), /invalid package files list/))
  write('package.json', pkg)
  // Creating a symlink takes privilege on Windows; where the OS refuses, say so
  // and move on — the rejection path stays covered by CI (ubuntu).
  let linked = null
  try {
    fs.symlinkSync(sentinel, path.join(repo, 'src/link.js'))
    linked = commit('linked file')
  } catch (error) {
    if (error?.code !== 'EPERM' && error?.code !== 'EACCES') throw error
    console.log('skip  symlink rejection (this environment cannot create symlinks)')
  }
  if (linked !== null) {
    check('symlinks are rejected instead of dereferenced', () => {
      assert.throws(() => prepare(base, linked, 'linked'), /tracked regular file/)
      assert.equal(fs.existsSync(sentinel), false)
    })
    fs.unlinkSync(path.join(repo, 'src/link.js'))
  }
  write('src/large.js', Buffer.alloc(4 * 1024 * 1024 + 1, 65))
  const large = commit('oversized file')
  check('oversized files fail before publishing an artifact', () =>
    assert.throws(() => prepare(base, large, 'large'), /size limit/))

  const scripts = fileURLToPath(new URL('.', import.meta.url))
  for (const args of [['--mode', 'invalid'], ['--mode'], ['--only'], ['--mode', 'contributor', '--only', 'manifest'], ['--mode', 'release', '--only', 'forward']]) {
    check(`test selection fails closed: ${args.join(' ')}`, () => {
      const run = spawnSync(process.execPath, [path.join(scripts, 'test-all.mjs'), ...args], { encoding: 'utf8' })
      assert.equal(run.status, 1)
    })
  }
  console.log(`\nrelease-preparation: ${checks} checks passed; disposable keys only`)
} finally {
  fs.rmSync(scratch, { recursive: true, force: true })
}
