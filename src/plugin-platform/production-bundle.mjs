import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import os from 'node:os'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import { verifyArtifact } from './artifacts/index.mjs'
import { removeSync } from '../safe-remove.mjs'

export const defaultProductionBundleRoot = () => fileURLToPath(new URL('../../vendor/ofm-native/', import.meta.url))
const canonical = value => Array.isArray(value) ? `[${value.map(canonical).join(',')}]` : value && typeof value === 'object' ? `{${Object.keys(value).filter(key => value[key] !== undefined).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}` : JSON.stringify(value)
const sha256 = bytes => crypto.createHash('sha256').update(bytes).digest('hex')
const need = (value, code) => { if (!value) throw Object.assign(new Error(code), { code }) }
const archives = new Map()
const archiveName = digest => `bundle-${digest}.json.gz`

function recoverableCacheFailure(error) {
  const code = String(error?.code ?? '')
  const message = String(error?.message ?? '')
  if (error?.name === 'AbortError' || code === 'ABORT_ERR'
    || code === 'NATIVE_BUILTIN_PREPARATION_CANCELLED'
    || message === 'NATIVE_BUILTIN_PREPARATION_CANCELLED') return false
  if (error instanceof SyntaxError || code === 'ENOENT') return true
  const token = code || /^([A-Z][A-Z0-9_]{2,})(?::|$)/.exec(message)?.[1] || ''
  if (!token || /^(?:ARTIFACT_VERIFIER_|EACCES$|EPERM$|ENOSPC$|EROFS$|EBUSY$|EMFILE$|ENFILE$|EAGAIN$|EINTR$)/.test(token)) return false
  // Verification failures are represented as upper-case tokens by the locked
  // artifact library; any such failure while reading a derived cache means the
  // cache is damaged or incomplete and can be rebuilt from the signed archive.
  return /^[A-Z][A-Z0-9_]*$/.test(token)
}

function materializeArchive(root, active, cacheDirectory, checkCancelled) {
  const key = `${root}:${active.bundleDigest}`
  if (!cacheDirectory && archives.has(key)) return archives.get(key)
  let cached, quarantine, directory, promoted = false
  try {
    if (cacheDirectory) {
      need(path.isAbsolute(cacheDirectory), 'NATIVE_BUNDLE_PATH_UNSAFE')
      fs.mkdirSync(cacheDirectory, { recursive: true, mode: 0o700 })
      const cacheRoot = normalizeRoot(cacheDirectory)
      cached = path.join(cacheRoot, active.bundleDigest)
      if (fs.lstatSync(cached, { throwIfNoEntry: false }) !== undefined) {
        try {
          normalizeRoot(cached)
          need(bytes(cached, 'active.json').equals(bytes(root, 'active.json')), 'NATIVE_BUNDLE_ACTIVE_INVALID')
          return readProductionBundle(cached, { checkCancelled })
        } catch (error) {
          if (!recoverableCacheFailure(error)) throw error
          // The derived cache is disposable. Move a damaged copy aside, rebuild
          // from the immutable archive, and only remove it after verification
          // and publication succeed.
          quarantine = `${cached}.invalid-${crypto.randomUUID()}`
          fs.renameSync(cached, quarantine)
        }
      }
    }
    const compressed = bytes(root, archiveName(active.bundleDigest))
    const document = JSON.parse(zlib.gunzipSync(compressed, { maxOutputLength: 64 * 1024 * 1024 }))
    need(document.format === 'ofm-native-archive/1' && document.bundleDigest === active.bundleDigest && Array.isArray(document.files)
      && document.files.length > 0 && document.files.length <= 4096, 'NATIVE_BUNDLE_ARCHIVE_INVALID')
    directory = fs.realpathSync(fs.mkdtempSync(path.join(cacheDirectory ?? os.tmpdir(), 'ofm-native-archive-')))
    const seen = new Set()
    let total = 0
    for (const row of document.files) {
      checkCancelled?.()
      need(typeof row.path === 'string' && /^[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*$/.test(row.path)
        && row.path.split('/').every(part => !['.', '..'].includes(part)) && !seen.has(row.path.toLowerCase())
        && typeof row.base64 === 'string', 'NATIVE_BUNDLE_ARCHIVE_PATH_INVALID')
      seen.add(row.path.toLowerCase())
      const content = Buffer.from(row.base64, 'base64'); total += content.length
      need(content.toString('base64') === row.base64 && content.length <= 4 * 1024 * 1024 && total <= 48 * 1024 * 1024, 'NATIVE_BUNDLE_ARCHIVE_SIZE_INVALID')
      const file = path.join(directory, ...row.path.split('/'))
      fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
      fs.writeFileSync(file, content, { flag: 'wx', mode: 0o600 })
    }
    need(fs.readFileSync(path.join(directory, 'active.json')).equals(bytes(root, 'active.json')), 'NATIVE_BUNDLE_ACTIVE_INVALID')
    let loaded = readProductionBundle(directory, { checkCancelled })
    need(canonical([...seen].sort()) === canonical(loaded.files.map(file => file.toLowerCase()).sort()), 'NATIVE_BUNDLE_ARCHIVE_CLOSURE_INVALID')
    if (cached) {
      fs.renameSync(directory, cached)
      promoted = true
      loaded = { ...loaded, directory: path.join(cached, path.relative(directory, loaded.directory)), packages: loaded.packages.map(row => ({ ...row, root: path.join(cached, path.relative(directory, row.root)) })) }
    }
    if (quarantine) {
      try { removeSync(quarantine, { recursive: true, force: true }) } catch { /* A stale derived cache never invalidates the verified replacement. */ }
    }
    if (!cached) {
      archives.set(key, loaded)
      process.once('exit', () => { try { removeSync(directory, { recursive: true, force: true }) } catch {} })
    }
    return loaded
  } catch (error) {
    // The owner of a persistent cache removes interrupted expansions under
    // its lock. Windows Node can crash inside recursive rmSync on UTF-8 paths,
    // so use the safe walker.
    if (directory && !promoted) {
      try { removeSync(directory, { recursive: true, force: true }) } catch { /* Preserve the original failure. */ }
    }
    if (quarantine) {
      if (!promoted) {
        try {
          if (fs.lstatSync(cached, { throwIfNoEntry: false }) === undefined) fs.renameSync(quarantine, cached)
        } catch { /* Preserve the original failure. */ }
      }
      try {
        if (fs.lstatSync(quarantine, { throwIfNoEntry: false }) !== undefined) {
          removeSync(quarantine, { recursive: true, force: true })
        }
      } catch { /* Preserve the original failure. */ }
    }
    throw error
  }
}

/** Build-time packaging only. Runtime expands locked bytes, never package source. */
export function writeProductionBundleArchive(root) {
  const loaded = readProductionBundle(root)
  const sourceRoot = path.dirname(path.dirname(loaded.directory)), expanded = readProductionBundle(sourceRoot)
  const document = { format: 'ofm-native-archive/1', bundleDigest: loaded.digest,
    files: expanded.files.map(file => ({ path: file, base64: bytes(sourceRoot, file).toString('base64') })) }
  const target = path.join(root, archiveName(loaded.digest)), temporary = `${target}.${crypto.randomUUID()}.tmp`
  const compressed = zlib.gzipSync(Buffer.from(JSON.stringify(document)), { level: 9 })
  compressed[9] = 255 // RFC 1952: platform-neutral, deterministic archive header.
  try { fs.writeFileSync(temporary, compressed, { flag: 'wx' }); fs.renameSync(temporary, target) }
  finally { removeSync(temporary, { force: true }) }
  return target
}
function normalizeRoot(root) {
  need(typeof root === 'string' && path.isAbsolute(root), 'NATIVE_BUNDLE_ROOT_INVALID')
  const resolved = path.resolve(root), stat = fs.lstatSync(resolved)
  need(stat.isDirectory() && !stat.isSymbolicLink(), 'NATIVE_BUNDLE_PATH_UNSAFE')
  return fs.realpathSync(resolved)
}
function member(root, relative) {
  need(typeof relative === 'string' && /^[A-Za-z0-9._@+-]+(?:\/[A-Za-z0-9._@+-]+)*$/.test(relative) && relative.split('/').every(part => !['.', '..'].includes(part)), 'NATIVE_BUNDLE_PATH_UNSAFE')
  let cursor = root
  for (const part of relative.split('/')) { cursor = path.join(cursor, part); need(!fs.lstatSync(cursor).isSymbolicLink(), 'NATIVE_BUNDLE_PATH_UNSAFE') }
  return cursor
}
function bytes(root, relative) {
  const target = member(root, relative), stat = fs.lstatSync(target)
  // Package managers such as pnpm hard-link vendored bundle files (nlink > 1);
  // bundle digests and artifact hashes enforce immutability.
  need(stat.isFile() && !stat.isSymbolicLink() && stat.size <= 4 * 1024 * 1024, 'NATIVE_BUNDLE_FILE_UNSAFE')
  const content = fs.readFileSync(target)
  need(content.length === stat.size, 'NATIVE_BUNDLE_FILE_UNSAFE')
  return content
}

/** Consume the same F06 immutable bundle used by builtins; never build at boot. */
export function readProductionBundle(root = defaultProductionBundleRoot(), { cacheDirectory, checkCancelled } = {}) {
  checkCancelled?.()
  const bundleRoot = normalizeRoot(root)
  const active = JSON.parse(bytes(bundleRoot, 'active.json'))
  need(active.format === 'ofm-native-active/1' && /^[a-f0-9]{64}$/.test(active.bundleDigest ?? ''), 'NATIVE_BUNDLE_ACTIVE_INVALID')
  if (!fs.existsSync(path.join(bundleRoot, 'bundles', active.bundleDigest)) && fs.existsSync(path.join(bundleRoot, archiveName(active.bundleDigest)))) {
    const loaded = materializeArchive(bundleRoot, active, cacheDirectory, checkCancelled)
    return { ...loaded, files: ['active.json', archiveName(active.bundleDigest)] }
  }
  const prefix = `bundles/${active.bundleDigest}`, directory = member(bundleRoot, prefix)
  const bundle = JSON.parse(bytes(directory, 'bundle.json')), { digest, ...core } = bundle
  need(core.format === 'ofm-builtin-bundle/1' && core.fixture === false && digest === active.bundleDigest && sha256(canonical(core)) === digest, 'NATIVE_BUNDLE_DIGEST_MISMATCH')
  const profileBytes = bytes(directory, 'builtin-profile.json'), lockBytes = bytes(directory, 'ofm-packages.lock.json')
  need(sha256(profileBytes) === bundle.profileSha256 && sha256(lockBytes) === bundle.packageLockSha256, 'NATIVE_BUNDLE_PROFILE_MISMATCH')
  const profile = JSON.parse(profileBytes), lock = JSON.parse(lockBytes)
  need(profile.schemaVersion === 1 && lock.schemaVersion === 1 && lock.profileSha256 === bundle.profileSha256 && canonical(lock.sdk) === canonical(bundle.sdk), 'NATIVE_BUNDLE_PROFILE_MISMATCH')
  need(Array.isArray(core.packages) && core.packages.length > 0 && core.packages.length <= 256 && new Set(core.packages.map(row => row.id)).size === core.packages.length, 'NATIVE_BUNDLE_PACKAGES_INVALID')
  need(canonical([...profile.packages].sort()) === canonical(core.packages.map(row => row.id).sort()) && lock.packages.length === core.packages.length, 'NATIVE_BUNDLE_PROFILE_MISMATCH')
  const files = ['active.json', ...['bundle.json', 'builtin-profile.json', 'ofm-packages.lock.json'].map(file => `${prefix}/${file}`)]
  const packages = core.packages.map(row => {
    checkCancelled?.()
    need(/^[a-z][a-z0-9-]{1,47}$/.test(row.id) && /^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(row.version) && row.path === `packages/${row.id}/${row.version}`, 'NATIVE_BUNDLE_PACKAGE_PATH_INVALID')
    need(lock.packages.some(entry => entry.id === row.id && entry.version === row.version && entry.digest === row.digest), 'NATIVE_BUNDLE_PACKAGE_LOCK_MISMATCH')
    const artifactRoot = member(directory, row.path), checked = verifyArtifact(artifactRoot, { expectedDigest: row.digest })
    need(checked.descriptor.id === row.id && checked.descriptor.version === row.version && checked.descriptor.runtimeContentSha256 === row.runtimeContentSha256, 'NATIVE_BUNDLE_ARTIFACT_MISMATCH')
    files.push(`${prefix}/${row.path}/artifact.json`, ...checked.descriptor.files.map(file => `${prefix}/${row.path}/files/${file.path}`))
    return { id: row.id, root: artifactRoot, checked }
  })
  return { directory, digest, candidate: core.candidate === true, packages, files: files.sort() }
}
