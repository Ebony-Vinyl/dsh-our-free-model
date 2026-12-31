/**
 * Legacy Magpie runtime discovery.
 *
 * New installations carry no Magpie engine payload and no download entry. A
 * user who already has a runtime keeps it: the engine is materialized into the
 * private data directory, which package upgrades never replace. This module
 * only inspects that directory; it never downloads, installs or deletes.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { gunzipSync } from 'node:zlib'
import { restrictPermissions } from './open-external.js'

const SHA = /^[a-f0-9]{64}$/
const MAX_ENGINE_BYTES = 128 * 1024 * 1024

const targetOf = (platform, arch) => `${platform}-${arch}`
const executableSuffix = platform => platform === 'win32' ? '.exe' : ''
const digest = bytes => createHash('sha256').update(bytes).digest('hex')

function assertSafeParent(dataDir, file) {
  const root = fs.realpathSync(dataDir)
  const parent = path.dirname(path.resolve(file))
  const relative = path.relative(root, parent)
  if (relative.startsWith('..') || path.isAbsolute(relative)) throw new Error('legacy engine write outside dataDir')
  let cursor = root
  for (const piece of relative.split(path.sep).filter(Boolean)) {
    cursor = path.join(cursor, piece)
    let info
    try { info = fs.lstatSync(cursor) } catch (error) { if (error.code === 'ENOENT') break; throw error }
    if (info.isSymbolicLink()) throw new Error('legacy engine write through a link')
  }
  let existing = parent
  while (!fs.existsSync(existing)) {
    const next = path.dirname(existing)
    if (next === existing) break
    existing = next
  }
  const real = fs.realpathSync(existing)
  if (real !== root && !real.startsWith(root + path.sep)) throw new Error('legacy engine write outside dataDir')
}

function privateWrite(file, bytes, mode = 0o600, dataDir) {
  if (dataDir !== undefined) {
    fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
    assertSafeParent(dataDir, file)
  }
  const directory = path.dirname(file)
  fs.mkdirSync(directory, { recursive: true, mode: 0o700 })
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    const fd = fs.openSync(temporary, 'wx', mode)
    try {
      fs.writeFileSync(fd, bytes)
      fs.fsyncSync(fd)
    } finally { fs.closeSync(fd) }
    fs.chmodSync(temporary, mode)
    restrictPermissions(temporary)
    fs.renameSync(temporary, file)
    try {
      const parent = fs.openSync(directory, 'r')
      try { fs.fsyncSync(parent) } finally { fs.closeSync(parent) }
    } catch { /* directory fsync is not available on Windows */ }
  } finally {
    try { fs.unlinkSync(temporary) } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
}

/** Record kept beside the materialized engine, so a package without
 *  vendor/magpie/engine.json still knows the version and digest. */
export function readLegacyRuntime(dataDir) {
  try {
    const value = JSON.parse(fs.readFileSync(path.join(dataDir, 'magpie', 'runtime.json'), 'utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null
    if (typeof value.sha256 !== 'string' || !SHA.test(value.sha256)) return null
    return value
  } catch { return null }
}

/**
 * The engine binary an older installation already materialized.
 * Returns null when this is a fresh install with nothing to preserve.
 */
export function findLegacyEngine(dataDir, platform = process.platform, arch = process.arch) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) return null
  const suffix = executableSuffix(platform)
  const runtime = readLegacyRuntime(dataDir) ?? readLegacyRuntime(path.join(dataDir, 'native'))
  const candidates = []
  for (const relative of ['engine-runtime', path.join('native', 'engine-runtime')]) {
    const directory = path.join(dataDir, relative)
    try { assertSafeParent(dataDir, path.join(directory, 'probe')) } catch { continue }
    if (runtime?.sha256) candidates.push(path.join(directory, `${runtime.sha256}${suffix}`))
    try {
      for (const name of fs.readdirSync(directory)) {
        const match = /^([a-f0-9]{64})(\.exe)?$/.exec(name)
        if (match && (platform === 'win32' ? name.endsWith('.exe') : !name.endsWith('.exe'))) {
          candidates.push(path.join(directory, name))
        }
      }
    } catch { /* no runtime directory */ }
  }
  // Older private layouts kept the engine beside its settings.
  candidates.push(
    path.join(dataDir, 'magpie', 'bin', `magpie-${targetOf(platform, arch)}${suffix}`),
    path.join(dataDir, 'magpie', `magpie-${targetOf(platform, arch)}${suffix}`),
    path.join(dataDir, 'native', 'magpie', 'bin', `magpie-${targetOf(platform, arch)}${suffix}`),
    path.join(dataDir, 'native', 'magpie', `magpie-${targetOf(platform, arch)}${suffix}`),
  )
  for (const file of candidates) {
    try {
      if (!fs.lstatSync(file).isFile()) continue
      const base = path.basename(file).replace(/\.exe$/, '')
      return {
        path: file,
        sha256: SHA.test(base) ? base : (runtime?.sha256 ?? ''),
        version: runtime?.version ?? null,
        revision: runtime?.revision ?? null,
      }
    } catch { /* try the next candidate */ }
  }
  return null
}

/** Optional-workbench store written by older releases. */
export function hasLegacyOptionalWorkbench(dataDir) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) return false
  const root = path.join(dataDir, 'optional-magpie')
  const versions = path.join(root, 'versions')
  try {
    const state = JSON.parse(fs.readFileSync(path.join(root, 'state.json'), 'utf8'))
    if (!state || state.format !== 'ofm-magpie-store/1' || !Array.isArray(state.records)) return false
    const installed = fs.readdirSync(versions, { withFileTypes: true }).filter(entry => entry.isDirectory())
    if (state.records.length === 0) return false
    const ids = new Set(state.records.map(record => record?.id))
    if (ids.size !== state.records.length || ids.has(undefined)) return false
    // A state that does not describe every existing slot would make the store
    // treat the missing ones as garbage and delete them. Refuse the manager
    // instead of letting restore() clean up.
    if (installed.some(entry => !ids.has(entry.name))) return false
    return state.records.every(record => typeof record.id === 'string'
      && fs.existsSync(path.join(versions, record.id, 'install.json')))
  } catch { return false }
}

/**
 * Copy the last payload an old package shipped into the private data
 * directory before the upgrader removes it. Returns whether a payload was
 * present and whether it is now safely materialized.
 */
export function preserveLegacyEngine({ pkgDir, dataDir, platform = process.platform, arch = process.arch } = {}) {
  const result = { hadPayload: false, preserved: false, path: '' }
  if (typeof pkgDir !== 'string' || !path.isAbsolute(pkgDir)
    || typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) return result
  const target = targetOf(platform, arch)
  const suffix = executableSuffix(platform)
  const bin = path.join(pkgDir, 'vendor', 'magpie', 'bin', `magpie-${target}${suffix}`)
  const partsPresent = ['src/engine-parts', 'vendor/magpie/engine-parts'].some(directory => {
    try { return fs.readdirSync(path.join(pkgDir, directory)).some(name => name.endsWith('.part')) } catch { return false }
  })
  let metadata = {}
  try { metadata = JSON.parse(fs.readFileSync(path.join(pkgDir, 'vendor', 'magpie', 'engine.json'), 'utf8')) } catch {}
  const entry = metadata?.binaries?.[target]
  const parts = Boolean(entry) && partsPresent
  if (!entry || typeof entry.sha256 !== 'string' || !SHA.test(entry.sha256)) {
    // Old packages before engine.json still carried the executable. Its own
    // digest is the only identity available, and the destination is named for
    // it, so materialize that copy instead of letting the upgrader delete it.
    if (!fs.existsSync(bin)) {
      result.hadPayload = parts
      return result
    }
    result.hadPayload = true
    try {
      const bytes = fs.readFileSync(bin)
      if (bytes.length > MAX_ENGINE_BYTES) return result
      const sha = digest(bytes)
      const destination = path.join(dataDir, 'engine-runtime', `${sha}${suffix}`)
      if (!fs.existsSync(destination)) privateWrite(destination, bytes, 0o700, dataDir)
      if (digest(fs.readFileSync(destination)) !== sha) return result
      privateWrite(path.join(dataDir, 'magpie', 'runtime.json'), `${JSON.stringify({
        schemaVersion: 1, platform: target, version: null, revision: null, sha256: sha,
        savedAt: new Date().toISOString(),
      }, null, 2)}\n`, 0o600, dataDir)
      result.preserved = true
      result.path = destination
    } catch { /* caller keeps the package payload */ }
    return result
  }
  result.hadPayload = true
  const destination = path.join(dataDir, 'engine-runtime', `${entry.sha256}${suffix}`)
  try {
    if (fs.existsSync(destination)) {
      const actual = digest(fs.readFileSync(destination))
      if (actual !== entry.sha256) return result
    } else {
      let bytes
      const direct = typeof entry.path === 'string' && /^bin\/magpie-[a-z0-9-]+(?:\.exe)?$/.test(entry.path)
        ? path.join(pkgDir, 'vendor', 'magpie', entry.path) : ''
      if (direct !== '' && fs.existsSync(direct)) {
        bytes = fs.readFileSync(direct)
        if (bytes.length > MAX_ENGINE_BYTES || digest(bytes) !== entry.sha256) return result
      } else if (entry.compressed) {
        const parts = entry.compressed.parts
        if (!Array.isArray(parts) || parts.length === 0 || entry.compressed.algorithm !== 'gzip') return result
        const compressed = []
        let size = 0
        for (const part of parts) {
          if (typeof part?.path !== 'string' || !/^(?:src\/engine-parts|vendor\/magpie\/engine-parts)\/[a-z0-9.-]+\.part$/.test(part.path)
            || part.path.split('/').some(piece => piece === '.' || piece === '..')
            || !SHA.test(part?.sha256 ?? '')) return result
          const file = path.join(pkgDir, part.path)
          const chunk = fs.readFileSync(file)
          if (chunk.length !== part.size || digest(chunk) !== part.sha256) return result
          size += chunk.length
          compressed.push(chunk)
        }
        if (size !== entry.compressed.size) return result
        const packed = Buffer.concat(compressed)
        if (digest(packed) !== entry.compressed.sha256) return result
        bytes = gunzipSync(packed, { maxOutputLength: MAX_ENGINE_BYTES })
        if (bytes.length !== entry.compressed.outputSize || digest(bytes) !== entry.sha256) return result
      } else return result
      privateWrite(destination, bytes, 0o700, dataDir)
    }
    privateWrite(path.join(dataDir, 'magpie', 'runtime.json'), `${JSON.stringify({
      schemaVersion: 1,
      platform: target,
      version: metadata.version ?? null,
      revision: metadata.revision ?? null,
      sha256: entry.sha256,
      savedAt: new Date().toISOString(),
    }, null, 2)}\n`, 0o600, dataDir)
    result.preserved = true
    result.path = destination
  } catch { return result }
  return result
}
