/** Vendor a pinned official Bun ZIP; runtime extraction never downloads anything. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { gzipSync, gunzipSync, inflateRawSync } from 'node:zlib'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('../', import.meta.url))
const checking = process.argv.includes('--check')
const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const version = '1.4.5'
const revision = 'a7733435cf40429e3b35c36072769df2052b80f1'
const archiveName = 'bun-windows-x64-baseline.zip'
const archiveSha256 = '3c081c73865e7a3453a9d514cc2ba3d699880621bcf67bb17241ff5194cb1d4b'
const binarySha256 = 'e06ad0864463c68892ae71a2a64af7eae1585cac5dd9b80bc042f45605587cb1'
const outputSize = 115378776
const source = `https://github.com/oven-sh/bun/releases/download/bun-v${version}/${archiveName}`
const metadataPath = path.join(root, 'vendor/bun/runtime.json')
const partSize = 4 * 1024 * 1024
let entry

if (checking) {
  const metadata = JSON.parse(fs.readFileSync(metadataPath, 'utf8'))
  assert.equal(metadata.version, version)
  assert.equal(metadata.revision, revision)
  assert.deepEqual(metadata.archive, { url: source, sha256: archiveSha256 })
  entry = metadata.binaries['win32-x64']
  assert.equal(entry.sha256, binarySha256)
  assert.equal(entry.compressed.algorithm, 'gzip')
  assert.equal(entry.compressed.outputSize, outputSize)
  const compressed = Buffer.concat(entry.compressed.parts.map((part, index) => {
    assert.equal(part.path, `src/engine-parts/bun-win32-x64.${String(index).padStart(3, '0')}.part`)
    assert(part.size > 0 && part.size <= partSize)
    const bytes = fs.readFileSync(path.join(root, part.path))
    assert.equal(bytes.length, part.size)
    assert.equal(sha(bytes), part.sha256)
    return bytes
  }))
  assert.equal(compressed.length, entry.compressed.size)
  assert.equal(sha(compressed), entry.compressed.sha256)
  const binary = gunzipSync(compressed, { maxOutputLength: outputSize })
  assert.equal(binary.length, outputSize)
  assert.equal(sha(binary), binarySha256)
} else {
  const archiveFlag = process.argv.indexOf('--archive')
  assert(archiveFlag !== -1 && process.argv[archiveFlag + 1], `Download ${source}, then pass --archive <zip>`)
  const archive = fs.readFileSync(process.argv[archiveFlag + 1])
  // Parse only after the entire archive matches the pinned official bytes.
  assert.equal(sha(archive), archiveSha256, 'Official Bun archive checksum mismatch')
  const end = archive.lastIndexOf(Buffer.from('504b0506', 'hex'))
  assert(end >= 0, 'Missing ZIP directory')
  let cursor = archive.readUInt32LE(end + 16)
  let binary
  for (let index = 0; index < archive.readUInt16LE(end + 10); index++) {
    assert.equal(archive.readUInt32LE(cursor), 0x02014b50)
    const nameLength = archive.readUInt16LE(cursor + 28)
    const name = archive.subarray(cursor + 46, cursor + 46 + nameLength).toString()
    if (name === 'bun-windows-x64-baseline/bun.exe') {
      assert.equal(archive.readUInt16LE(cursor + 10), 8, 'Expected deflated executable')
      assert.equal(archive.readUInt32LE(cursor + 24), outputSize)
      const local = archive.readUInt32LE(cursor + 42)
      assert.equal(archive.readUInt32LE(local), 0x04034b50)
      const start = local + 30 + archive.readUInt16LE(local + 26) + archive.readUInt16LE(local + 28)
      binary = inflateRawSync(archive.subarray(start, start + archive.readUInt32LE(cursor + 20)), { maxOutputLength: outputSize })
    }
    cursor += 46 + nameLength + archive.readUInt16LE(cursor + 30) + archive.readUInt16LE(cursor + 32)
  }
  assert(binary && binary.length === outputSize, 'Missing Bun executable')
  assert.equal(sha(binary), binarySha256)
  const compressed = gzipSync(binary, { level: 9 })
  const parts = []
  for (let offset = 0; offset < compressed.length; offset += partSize) {
    const bytes = compressed.subarray(offset, offset + partSize)
    const relative = `src/engine-parts/bun-win32-x64.${String(parts.length).padStart(3, '0')}.part`
    fs.writeFileSync(path.join(root, relative), bytes)
    parts.push({ path: relative, size: bytes.length, sha256: sha(bytes) })
  }
  entry = { sha256: binarySha256, compressed: { algorithm: 'gzip', size: compressed.length,
    sha256: sha(compressed), outputSize, parts } }
  const metadata = { schemaVersion: 1, name: 'bun', version, revision,
    upstream: 'https://github.com/oven-sh/bun', archive: { url: source, sha256: archiveSha256 },
    binaries: { 'win32-x64': entry } }
  fs.mkdirSync(path.dirname(metadataPath), { recursive: true })
  fs.writeFileSync(metadataPath, JSON.stringify(metadata, null, 2) + '\n')
}

const expected = new Set(entry.compressed.parts.map(part => path.basename(part.path)))
for (const name of fs.readdirSync(path.join(root, 'src/engine-parts')).filter(name => name.startsWith('bun-'))) {
  assert(expected.has(name), `Unexpected Bun part: ${name}`)
}
const files = []
const collect = relative => {
  const absolute = path.join(root, relative)
  if (fs.statSync(absolute).isDirectory()) {
    for (const name of fs.readdirSync(absolute)) if (!name.startsWith('.') && name !== 'node_modules') collect(`${relative}/${name}`)
  } else files.push({ path: relative, size: fs.statSync(absolute).size })
}
for (const relative of ['package.json', ...JSON.parse(fs.readFileSync(path.join(root, 'package.json'))).files]) collect(relative)
assert(files.length <= 128 && files.every(file => file.size <= partSize), 'Published files exceed updater limits')
assert(fs.readFileSync(path.join(root, 'vendor/bun/LICENSE'), 'utf8').startsWith('Bun itself is MIT-licensed.'))
assert(fs.readFileSync(path.join(root, 'vendor/bun/NOTICE.md'), 'utf8').includes(revision))
console.log(`Bun ${version}: ${entry.compressed.parts.length} verified offline parts; ${files.length}/128 published files`)
