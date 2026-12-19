// Freeze a one-time wire representation below the historical 80-file and
// 4 MiB/file caps. The release graph is already signed and verified by the
// promoter. No source from the tag is imported into the signing process.
import crypto from 'node:crypto'
import fs from 'node:fs'
import { gzipSync } from 'node:zlib'
import { parseManifest, signManifest, verifyManifestSignature } from '../../src/updater.js'

const partSize = 3 * 1024 * 1024
const describe = ([path, data]) => ({
  path, size: data.length, sha256: crypto.createHash('sha256').update(data).digest('hex'),
})

export function transitionFiles(tree, manifest, signingKey, verifyKey) {
  const { files, version, publishedAt } = manifest
  const names = new Set(files.map(file => file.path))
  for (const name of ['index.js', 'package.json', 'cordis.patch.yml', 'client.js',
    'src/upgrade-files.js', 'src/update-channel.js']) {
    if (!names.has(name)) throw new Error('missing transition requirement ' + name)
  }
  // The old installer cannot run expand() until DSH opens the declared
  // files. A stale copy at the old path must not mask a renamed host entry.
  for (const [declared, name] of [
    [tree.pkg.dsh?.bundle?.patch, 'cordis.patch.yml'],
    [tree.pkg.exports?.['./client'], 'client.js'],
  ]) {
    if (declared !== undefined && declared !== name && declared !== './' + name) {
      throw new Error('unexpected transition host path for ' + name)
    }
  }
  const archive = gzipSync(Buffer.concat(files.map(file => tree.readFile(file.path))))
  const parts = new Map()
  for (let i = 0; i < archive.length; i += partSize) {
    parts.set('ofm-transition-' + parts.size + '.gz', archive.subarray(i, i + partSize))
  }
  const template = fs.readFileSync(new URL('./transition-entry.mjs', import.meta.url), 'utf8')
  const entry = template.replace('/* RELEASE_TABLE */', () => JSON.stringify({ files, chunks: [...parts].map(describe) }))
  // DSH reads the package's declared loader overlay and web client before it
  // imports the entry, so the bootstrap must carry both until expand() runs.
  parts.set('cordis.patch.yml', tree.readFile('cordis.patch.yml'))
  parts.set('client.js', tree.readFile('client.js'))
  // Historical installers follow manifest order. Publish the bootstrap last.
  parts.set('src/upgrade-files.js', tree.readFile('src/upgrade-files.js'))
  parts.set('package.json', tree.readFile('package.json'))
  parts.set('index.js', Buffer.from(entry))
  if (parts.size > 80 || [...parts.values()].some(data => data.length > 4 * 1024 * 1024)) {
    throw new Error('transition exceeds legacy updater budget')
  }
  const wire = { version, base: 'bootstrap/', publishedAt, notes: manifest.notes, files: [...parts].map(describe) }
  wire.signature = signManifest(parseManifest(wire), signingKey)
  if (!verifyManifestSignature(parseManifest(wire), verifyKey)) throw new Error('invalid transition signature')
  const result = new Map([['feed/manifest.json', Buffer.from(JSON.stringify(wire, null, 2) + '\n')]])
  for (const [file, data] of parts) result.set('feed/bootstrap/' + file, data)
  return result
}
