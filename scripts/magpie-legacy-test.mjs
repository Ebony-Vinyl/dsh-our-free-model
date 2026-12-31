import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { gzipSync } from 'node:zlib'
import { createMagpieEngine } from '../src/magpie-engine.js'
import { findLegacyEngine, hasLegacyOptionalWorkbench, preserveLegacyEngine, readLegacyRuntime } from '../src/magpie-legacy.js'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-magpie-legacy-'))
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const suffix = process.platform === 'win32' ? '.exe' : ''
const target = `${process.platform}-${process.arch}`

try {
  // A fresh package (no vendor payload) and a fresh data directory must not
  // pretend a model workspace exists.
  const emptyPackage = path.join(scratch, 'empty-package')
  const emptyData = path.join(scratch, 'empty-data')
  fs.mkdirSync(emptyPackage, { recursive: true })
  fs.mkdirSync(emptyData, { recursive: true })
  const retired = createMagpieEngine({ dataDir: emptyData, pkgDir: emptyPackage })
  assert.deepEqual([retired.status().available, retired.status().retired, retired.status().legacy], [false, true, false])
  await assert.rejects(() => retired.start(), error => error.statusCode === 410 && /no longer included/.test(error.message))

  // A runtime an older release materialized stays usable without any package
  // payload; the digest in the filename is what identifies it.
  const bytes = Buffer.from('legacy-engine-fixture')
  const sha = digest(bytes)
  fs.mkdirSync(path.join(emptyData, 'engine-runtime'), { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(emptyData, 'engine-runtime', `${sha}${suffix}`), bytes, { mode: 0o700 })
  const found = findLegacyEngine(emptyData)
  assert.equal(found?.path, path.join(emptyData, 'engine-runtime', `${sha}${suffix}`))
  assert.equal(found?.sha256, sha)
  const legacy = createMagpieEngine({ dataDir: emptyData, pkgDir: emptyPackage })
  assert.deepEqual([legacy.status().available, legacy.status().retired, legacy.status().legacy], [true, false, true])

  // Older desktop builds nested the runtime under dataDir/native.
  const nativeData = path.join(scratch, 'native-data')
  fs.mkdirSync(path.join(nativeData, 'native', 'engine-runtime'), { recursive: true, mode: 0o700 })
  fs.writeFileSync(path.join(nativeData, 'native', 'engine-runtime', `${sha}${suffix}`), bytes, { mode: 0o700 })
  assert.equal(findLegacyEngine(nativeData)?.path, path.join(nativeData, 'native', 'engine-runtime', `${sha}${suffix}`))

  // Upgrade migration: copy the old package's direct binary before cleanup and
  // leave a version record the new package can read.
  const oldPackage = path.join(scratch, 'old-package')
  const oldData = path.join(scratch, 'old-data')
  fs.mkdirSync(path.join(oldPackage, 'vendor', 'magpie', 'bin'), { recursive: true })
  fs.mkdirSync(oldData, { recursive: true })
  const oldBytes = Buffer.from('old-packaged-engine')
  const oldSha = digest(oldBytes)
  fs.writeFileSync(path.join(oldPackage, 'vendor', 'magpie', 'bin', `magpie-${target}${suffix}`), oldBytes)
  fs.writeFileSync(path.join(oldPackage, 'vendor', 'magpie', 'engine.json'), JSON.stringify({
    version: 'fixture-1', revision: 'a'.repeat(40),
    binaries: { [target]: { path: `bin/magpie-${target}${suffix}`, sha256: oldSha } },
  }))
  const kept = preserveLegacyEngine({ pkgDir: oldPackage, dataDir: oldData })
  assert.deepEqual([kept.hadPayload, kept.preserved], [true, true])
  assert.equal(digest(fs.readFileSync(kept.path)), oldSha)
  assert.equal(readLegacyRuntime(oldData)?.sha256, oldSha)
  assert.equal(readLegacyRuntime(oldData)?.version, 'fixture-1')

  // A pre-engine.json package carried only the executable. Its own digest is
  // still enough to keep it across the upgrade.
  const barePackage = path.join(scratch, 'bare-package')
  const bareData = path.join(scratch, 'bare-data')
  fs.mkdirSync(path.join(barePackage, 'vendor', 'magpie', 'bin'), { recursive: true })
  fs.mkdirSync(bareData, { recursive: true })
  const bareBytes = Buffer.from('bare-packaged-engine')
  fs.writeFileSync(path.join(barePackage, 'vendor', 'magpie', 'bin', `magpie-${target}${suffix}`), bareBytes)
  const bare = preserveLegacyEngine({ pkgDir: barePackage, dataDir: bareData })
  assert.deepEqual([bare.hadPayload, bare.preserved], [true, true])
  assert.equal(digest(fs.readFileSync(bare.path)), digest(bareBytes))

  // A junction where the runtime belongs must never redirect the copy.
  const linkData = path.join(scratch, 'link-data')
  const external = path.join(scratch, 'external')
  fs.mkdirSync(linkData, { recursive: true })
  fs.mkdirSync(external, { recursive: true })
  fs.symlinkSync(external, path.join(linkData, 'engine-runtime'), process.platform === 'win32' ? 'junction' : 'dir')
  assert.equal(findLegacyEngine(linkData), null)
  const linked = preserveLegacyEngine({ pkgDir: barePackage, dataDir: linkData })
  assert.deepEqual([linked.hadPayload, linked.preserved], [true, false])

  // Sharded payloads from older releases are accepted too.
  const partBytes = Buffer.from('sharded-engine-fixture')
  const packed = gzipSync(partBytes)
  const part = packed.subarray(0, Math.ceil(packed.length / 2))
  const rest = packed.subarray(part.length)
  const shardPackage = path.join(scratch, 'shard-package')
  const shardData = path.join(scratch, 'shard-data')
  fs.mkdirSync(path.join(shardPackage, 'src', 'engine-parts'), { recursive: true })
  fs.mkdirSync(path.join(shardPackage, 'vendor', 'magpie'), { recursive: true })
  fs.writeFileSync(path.join(shardPackage, 'src', 'engine-parts', 'fixture.000.part'), part)
  fs.writeFileSync(path.join(shardPackage, 'src', 'engine-parts', 'fixture.001.part'), rest)
  fs.writeFileSync(path.join(shardPackage, 'vendor', 'magpie', 'engine.json'), JSON.stringify({
    version: 'fixture-2', revision: 'b'.repeat(40),
    binaries: { [target]: {
      path: `bin/magpie-${target}${suffix}`, sha256: digest(partBytes),
      compressed: { algorithm: 'gzip', sha256: digest(packed), size: packed.length, outputSize: partBytes.length,
        parts: [
          { path: 'src/engine-parts/fixture.000.part', size: part.length, sha256: digest(part) },
          { path: 'src/engine-parts/fixture.001.part', size: rest.length, sha256: digest(rest) },
        ] },
    } },
  }))
  fs.mkdirSync(shardData, { recursive: true })
  const restored = preserveLegacyEngine({ pkgDir: shardPackage, dataDir: shardData })
  assert.deepEqual([restored.hadPayload, restored.preserved], [true, true])
  assert.deepEqual(fs.readFileSync(restored.path), partBytes)

  // Optional-workbench state is recognized only by a real slot record.
  const optionalData = path.join(scratch, 'optional-data')
  assert.equal(hasLegacyOptionalWorkbench(optionalData), false)
  fs.mkdirSync(path.join(optionalData, 'optional-magpie', 'versions', 'slot-1'), { recursive: true })
  fs.writeFileSync(path.join(optionalData, 'optional-magpie', 'versions', 'slot-1', 'install.json'), '{}')
  assert.equal(hasLegacyOptionalWorkbench(optionalData), false)
  fs.writeFileSync(path.join(optionalData, 'optional-magpie', 'state.json'), JSON.stringify({
    format: 'ofm-magpie-store/1', active: 'slot-1', previous: null,
    records: [{ id: 'slot-1', plan: { tag: 'v1' }, installedAt: new Date().toISOString() }], journal: null, lastError: null,
  }))
  assert.equal(hasLegacyOptionalWorkbench(optionalData), true)
  // A version directory the state does not know is not a reason to open the
  // store: restore() would delete it.
  fs.mkdirSync(path.join(optionalData, 'optional-magpie', 'versions', 'orphan'), { recursive: true })
  assert.equal(hasLegacyOptionalWorkbench(optionalData), false)

  console.log('magpie-legacy: retired, materialized and sharded preservation checks passed')
} finally {
  fs.rmSync(scratch, { recursive: true, force: true })
}
