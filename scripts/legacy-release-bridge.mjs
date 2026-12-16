// Temporary compatibility for clients that resolve main before reading the
// manifest. Only the first-parent history counts: an unmerged PR or a channel
// branch must never switch main over. Deleting the frozen payload cannot rearm it.
import { execFileSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

export function legacyBridgeActive(repo) {
  const git = (...args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' }).trim()
  if (git('rev-parse', '--is-shallow-repository') !== 'false') throw new Error('bridge requires full main history')
  return !git('rev-list', '--first-parent', '-1', 'HEAD', '--', 'feed/bootstrap')
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  console.log(legacyBridgeActive(process.cwd()) ? 'active' : 'frozen')
}
