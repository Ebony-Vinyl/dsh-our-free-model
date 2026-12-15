/**
 * Trusted main checkout only. Construct Git objects without checking out the
 * release or the channel branch and without updating any ref. The separate
 * push step has no signing key and can publish only this exact commit.
 */
import assert from 'node:assert/strict'
import crypto from 'node:crypto'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { transitionFiles } from './lib/transition.mjs'
import { releaseTree } from './prepare-release.mjs'
import { compareVersions, parseManifest, verifyManifestSignature, PINNED_MANIFEST_PUBLIC_KEY } from '../src/updater.js'
import { assertAdvance, stableMessage, verifyStablePointer } from '../src/update-channel.js'

const hex = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const pointerBytes = value => Buffer.from(JSON.stringify(value, null, 2) + '\n')
const sha = /^[0-9a-f]{40}$/
const git = (repo, args, options = {}) => execFileSync('git', args, { cwd: repo, maxBuffer: 8 * 1024 * 1024, ...options })
const read = (repo, ref, file) => git(repo, ['show', ref + ':' + file])

export function stableFiles({ repo, commit, version, sequence, previous, signingKey, verifyKey = PINNED_MANIFEST_PUBLIC_KEY }) {
  if (!sha.test(commit) || (previous && !sha.test(previous))) throw new Error('expected full commit IDs')
  const tree = releaseTree(repo, commit)
  const bytes = tree.readFile('feed/manifest.json')
  const manifest = parseManifest(JSON.parse(bytes))
  if (manifest.version !== version || tree.pkg.version !== version || manifest.base !== '../'
    || !verifyManifestSignature(manifest, verifyKey)) throw new Error('invalid tagged manifest or version')
  // Comparing with a fresh expansion of package.files also catches omissions.
  assert.deepEqual(manifest.files, tree.files, 'tagged Git bytes differ from the signed manifest')
  const pointer = { version, sequence, tag: 'v' + version, commit, manifestSha256: hex(bytes) }
  const message = stableMessage(pointer)
  const last = previous ? verifyStablePointer(JSON.parse(read(repo, previous, 'stable.json')), verifyKey) : null
  if (sequence !== (last?.sequence ?? 0) + 1) throw new Error('expected next sequence')
  assertAdvance(last, pointer)
  const record = 'versions/' + version + '.json'
  if (previous && git(repo, ['ls-tree', previous, '--', record]).length) throw new Error('version already recorded')
  // The original main/feed URL must always serve the *first* transition,
  // including after the second and every later promotion.
  const data = previous ? new Map() : transitionFiles(tree, manifest, signingKey, verifyKey)
  data.set('feed/released.json', bytes)
  for (const file of ['catalog/dsh-plugin.json', 'catalog/provenance.json', 'catalog/integrity.json']) {
    data.set(file, tree.readFile(file))
  }
  assert.deepEqual(JSON.parse(data.get('catalog/integrity.json')), { version, algorithm: 'sha256', files: tree.files })
  const catalog = JSON.parse(data.get('catalog/dsh-plugin.json'))
  const provenance = JSON.parse(data.get('catalog/provenance.json'))
  const revision = git(repo, ['log', '-1', '--format=%H', commit, '--', ...tree.shipped.map(rel => ':(literal)' + rel)]).toString().trim()
  if (catalog.version !== version || provenance.subject?.version !== version ||
    catalog.source?.revision !== revision || provenance.subject?.sourceRevision !== revision) {
    throw new Error('tagged catalog does not describe the published revision')
  }
  pointer.signature = crypto.sign(null, message, signingKey).toString('base64')
  verifyStablePointer(pointer, verifyKey)
  data.set('stable.json', pointerBytes(pointer))
  data.set(record, pointerBytes(pointer))
  return data
}

export function makeChannelCommit({ repo, previous, data }) {
  const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-channel-'))
  const env = { ...process.env, GIT_INDEX_FILE: path.join(temp, 'index') }
  const run = (args, input) => git(repo, args, { env, input }).toString().trim()
  try {
    run(['read-tree', previous || '--empty'])
    for (const [file, bytes] of data) {
      const oid = run(['hash-object', '-w', '--stdin'], bytes)
      run(['update-index', '--add', '--cacheinfo', '100644,' + oid + ',' + file])
    }
    const tree = run(['write-tree'])
    const { version, sequence } = JSON.parse(data.get('stable.json'))
    const commit = run(['commit-tree', tree, ...(previous ? ['-p', previous] : []), '-m', '发布稳定渠道 ' + version + ' · ' + sequence])
    for (const [file, bytes] of data) {
      if (!bytes.equals(read(repo, commit, file))) throw new Error('channel Git blob drift: ' + file)
    }
    return commit
  } finally { fs.rmSync(temp, { recursive: true, force: true }) }
}

export function verifyChannel(repo, commit, verifyKey = PINNED_MANIFEST_PUBLIC_KEY) {
  if (!sha.test(commit)) throw new Error('invalid channel commit')
  const pointer = verifyStablePointer(JSON.parse(read(repo, commit, 'stable.json')), verifyKey)
  const record = read(repo, commit, 'versions/' + pointer.version + '.json')
  if (!record.equals(pointerBytes(pointer))) throw new Error('version ledger mismatch')
  const manifest = read(repo, commit, 'feed/released.json')
  if (hex(manifest) !== pointer.manifestSha256 || !manifest.equals(read(repo, pointer.commit, 'feed/manifest.json'))) {
    throw new Error('channel manifest mismatch')
  }
  if (!verifyManifestSignature(parseManifest(JSON.parse(manifest)), verifyKey)) throw new Error('invalid channel manifest')
  const bootstrap = parseManifest(JSON.parse(read(repo, commit, 'feed/manifest.json')))
  if (bootstrap.base !== 'bootstrap/' || !verifyManifestSignature(bootstrap, verifyKey)) throw new Error('invalid bootstrap')
  for (const file of bootstrap.files) {
    const part = read(repo, commit, 'feed/bootstrap/' + file.path)
    if (hex(part) !== file.sha256 || part.length !== file.size) throw new Error('bootstrap drift: ' + file.path)
  }
  return pointer
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const repo = process.cwd()
  const signingKey = process.env.OFM_RELEASE_SIGNING_KEY
  delete process.env.OFM_RELEASE_SIGNING_KEY
  const { RELEASE_VERSION: version, RELEASE_SHA: commit, CHANNEL_PARENT: previous, RELEASE_SEQUENCE } = process.env
  const sequence = Number(RELEASE_SEQUENCE)
  if (process.argv[2] === 'verify') {
    const remote = git(repo, ['rev-parse', 'refs/remotes/origin/channels']).toString().trim()
    if (remote !== process.env.EXPECTED_CHANNEL) throw new Error('channel readback differs from the prepared commit')
    const actual = verifyChannel(repo, remote)
    if (actual.commit !== commit || actual.version !== version || actual.sequence !== sequence) throw new Error('release readback mismatch')
    console.log('Verified remote stable release', version, remote)
  } else if (process.argv[2] === 'prepare' && signingKey) {
    if (!previous) {
      const base = parseManifest(JSON.parse(read(repo, 'HEAD', 'feed/manifest.json')))
      if (!verifyManifestSignature(base, PINNED_MANIFEST_PUBLIC_KEY) || base.base !== '../' ||
        compareVersions(version, base.version) <= 0) throw new Error('first promotion must exceed the last legacy release')
    }
    const data = stableFiles({ repo, previous, version, commit, signingKey, sequence })
    const candidate = makeChannelCommit({ repo, previous, data })
    verifyChannel(repo, candidate)
    fs.appendFileSync(process.env.GITHUB_OUTPUT, 'commit=' + candidate + '\n')
  } else throw new Error('expected verify or protected prepare')
}
