import { existsSync, readFileSync } from 'node:fs'
import { hasReleaseBody, releaseNotePaths } from '../packages/standalone/release-notes.mjs'

const tag = process.argv[2]
if (!tag || !releaseNotePaths(tag).length) throw new Error('Invalid release tag')
let notes = ''
for (const file of releaseNotePaths(tag)) {
  if (!existsSync(file)) continue
  const candidate = readFileSync(file, 'utf8').trim()
  if (hasReleaseBody(candidate, tag)) { notes = candidate; break }
}
if (!notes) console.error('::warning::No release notes found for ' + tag)
process.stdout.write((notes || '# ' + tag) + '\n')
