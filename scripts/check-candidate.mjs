/** Unsigned candidate checks. Never import code from the supplied release ref. */
import { execFileSync, spawnSync } from 'node:child_process'
import { OUTPUT_FILES, releaseTree } from './prepare-release.mjs'
import { legacyBridgeActive } from './legacy-release-bridge.mjs'
import { verifyChannel } from './promote-stable.mjs'
import { compareVersions, parseManifest } from '../src/updater.js'
import { stableMessage } from '../src/update-channel.js'

const repo = process.cwd()
const git = (...args) => execFileSync('git', args, { encoding: 'utf8' }).trim()
const head = git('rev-parse', 'HEAD')
const preparing = process.argv[2] === '--release'
const candidate = preparing ? process.argv[3] : head
const tree = releaseTree(repo, candidate)
const version = tree.pkg.version
parseManifest({ version, files: tree.files })
const ref = 'refs/remotes/origin/channels'
const exists = spawnSync('git', ['show-ref', '--quiet', '--verify', ref])
if (![0, 1].includes(exists.status)) throw new Error('cannot determine channel status')
const channel = exists.status === 0 ? git('rev-parse', ref) : undefined
if (preparing) {
  const previous = channel ? verifyChannel(repo, channel) : JSON.parse(git('show', head + ':feed/manifest.json'))
  if (compareVersions(version, previous.version) <= 0) throw new Error('release must exceed the last published version')
  stableMessage({ version, tag: 'v' + version, commit: candidate, sequence: 1, manifestSha256: '0'.repeat(64) })
} else if (process.env.BASE_SHA) {
  const base = process.env.BASE_SHA
  if (!/^[a-f0-9]{40}$/.test(base)) throw new Error('invalid base revision')
  const published = [...OUTPUT_FILES, 'feed/released.json', 'feed/bootstrap']
  // Only the bridge's metadata-only push to main may precede the first
  // channel. test.yml still requires the full signed release suite for it.
  const bridgePush = process.env.GITHUB_EVENT_NAME === 'push' && process.env.GITHUB_REF === 'refs/heads/main'
    && legacyBridgeActive(repo)
    && git('diff', '--no-renames', '--name-only', base, head).split('\n').every(file => OUTPUT_FILES.includes(file))
  if (!bridgePush && git('diff', '--name-only', base, head, '--', ...published)) {
    if (!channel) throw new Error('only published channel records can be copied to main')
    verifyChannel(repo, channel)
    if (git('diff', '--name-only', channel, head, '--', ...published)) throw new Error('published records differ from channels')
  }
}
console.log('Verified candidate Git blobs:', candidate, tree.files.length, 'files')
