// Transaction filesystem operations. This file doubles as the self-contained
// recovery entry during a swap: it must depend on Node builtins only.
import fs from 'node:fs'
import path from 'node:path'
import crypto from 'node:crypto'
import { fileURLToPath, pathToFileURL } from 'node:url'

const ENGINE_BINARY = /^vendor\/magpie\/bin\/magpie-(?:win32-(?:x64|arm64)\.exe|(?:linux|darwin)-(?:x64|arm64))$/
// Windows can report these for a file in use or a permissions failure.
const LOCKED_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])
const SHA_RE = /^[0-9a-f]{64}$/

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex')
}

/**
 * Top-level directories and files that belong to the repository rather than to a
 * release. An installed copy never has them; a git-clone or linked development
 * copy always does, and it is the same directory the upgrader operates on.
 * `catalog` travels with ecosystem packs rather than with a release, and
 * `worker` and vendor development sources ship for self-hosters — a sweep that treats them as "files
 * the new release dropped" would delete the pack's readiness records out from
 * under the harness's bundle validation on the first in-app upgrade.
 */
const REPOSITORY_SCAFFOLDING = ['feed', 'scripts', 'tests', 'docs', 'promo', 'node_modules', 'catalog', 'worker', 'vendor', 'packages', 'tsconfig.json']
// Actual published runtime assets must participate in backup and rollback,
// including when an upgrade crosses the 1.x/2.x boundary. Keep vendor source
// trees protected; package.json is overwritten during installation, so it
// cannot be the sole authority for identifying old runtime files to clean up.
const VENDOR_RUNTIME_FILES = [
  'vendor/channel-pack/pack.js',
  'vendor/channel-pack/qoder-auth-wasm.wasm',
  'vendor/channel-pack/NOTICE.md',
  'vendor/channel-pack/LICENSE',
  'vendor/magpie/engine.json',
  'vendor/magpie/LICENSE',
  'vendor/magpie/NOTICE.md',
  'vendor/ofm-native/active.json',
]
const PLUGIN_SDK_RUNTIME_FILES = [
  'packages/plugin-sdk/src/index.mjs',
  'packages/plugin-sdk/src/policy.mjs',
  'packages/plugin-sdk/src/legacy.mjs',
  'packages/plugin-sdk/src/legacy-schema.mjs',
  'packages/plugin-sdk/src/legacy-semver.mjs',
  'packages/plugin-sdk/src/spec.mjs',
  'packages/plugin-sdk/src/validate.mjs',
]
const PLUGIN_SDK_RUNTIME_SET = new Set(PLUGIN_SDK_RUNTIME_FILES)
const PLUGIN_SDK_GENERATED = 'packages/plugin-sdk/generated'
const NATIVE_BUNDLE_ARCHIVE = /^bundle-[0-9a-f]{64}\.json\.gz$/
const isGeneratedSdkFile = name => name !== '' && !name.includes('/') && !name.startsWith('.')
  && !name.endsWith('.ofm-new') && !name.endsWith('.ofm-old')
const isShippedPackageRuntimeFile = rel => PLUGIN_SDK_RUNTIME_SET.has(rel)
  || (rel.startsWith(`${PLUGIN_SDK_GENERATED}/`) && isGeneratedSdkFile(rel.slice(PLUGIN_SDK_GENERATED.length + 1)))

// Resolve the chosen package directory once. Links outside that directory
// are normal on macOS and on Windows profiles redirected through a junction.
function existingPackageRoot(dir) {
  return fs.lstatSync(dir, { throwIfNoEntry: false }) === undefined ? null : fs.realpathSync(dir)
}

function createPackageRoot(dir) {
  fs.mkdirSync(dir, { recursive: true })
  return fs.realpathSync(dir)
}

function packagePathParts(rel) {
  if (typeof rel !== 'string' || rel.includes('\\') || rel.includes(':')) return null
  const parts = rel.split('/')
  return parts.some(part => part === '' || part === '.' || part === '..') ? null : parts
}

function isWithinRoot(realRoot, candidate) {
  const rel = path.relative(realRoot, candidate)
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)
}

/**
 * Walk every existing path segment beneath `realRoot` for an explicit package
 * relative path, refusing any symlink/junction ancestor or realpath escape.
 * Returns `{ path, stat }` when the full path exists, or `null` when absent.
 */
function inspectPackagePath(realRoot, rel, { requireDirectoryAncestors = false } = {}) {
  const parts = packagePathParts(rel)
  if (parts === null) {
    throw new Error(`unsafe package path "${rel}": invalid relative path`)
  }
  let cursor = realRoot
  for (let i = 0; i < parts.length; i += 1) {
    cursor = path.join(cursor, parts[i])
    const stat = fs.lstatSync(cursor, { throwIfNoEntry: false })
    if (stat === undefined) return null
    if (stat.isSymbolicLink()) {
      throw new Error(`unsafe package path "${rel}": symlink or junction at "${parts.slice(0, i + 1).join('/')}"`)
    }
    const resolved = fs.realpathSync(cursor)
    if (!isWithinRoot(realRoot, resolved)) {
      throw new Error(`unsafe package path "${rel}": escapes package root at "${parts.slice(0, i + 1).join('/')}"`)
    }
    if (i < parts.length - 1 && !stat.isDirectory()) {
      if (requireDirectoryAncestors) {
        throw new Error(`unsafe package path "${rel}": non-directory ancestor at "${parts.slice(0, i + 1).join('/')}"`)
      }
      return null
    }
    if (i === parts.length - 1) return { path: resolved, stat }
  }
  return null
}

function assertSafePackageTarget(realRoot, rel) {
  return inspectPackagePath(realRoot, rel, { requireDirectoryAncestors: true })
}

function listContainedRuntimeDir(realRoot, dirRel, matchName) {
  const found = inspectPackagePath(realRoot, dirRel)
  if (!found?.stat.isDirectory()) return []
  const out = []
  for (const entry of fs.readdirSync(found.path, { withFileTypes: true })) {
    if (!matchName(entry.name)) continue
    const rel = `${dirRel}/${entry.name}`
    const child = inspectPackagePath(realRoot, rel)
    if (child?.stat.isFile()) out.push(rel)
  }
  return out
}

/**
 * Walk a directory into relative file paths, skipping release scratch files and
 * anything that belongs to the repository rather than to the package.
 *
 * The skip matters twice over: the backup must not copy a `.git` directory, and
 * `installStaged` must not delete the development copy's test suite or feed
 * directory as "a file the new release dropped".
 */
export function listPackageFiles(dir) {
  const out = []
  const realRoot = existingPackageRoot(dir)
  if (realRoot === null) return out
  const visit = (current, rel) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name.endsWith('.ofm-new') || entry.name.endsWith('.ofm-old')) continue
      if (rel === '' && (entry.name.startsWith('.') || REPOSITORY_SCAFFOLDING.includes(entry.name))) continue
      const child = path.join(current, entry.name)
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (entry.isDirectory()) visit(child, childRel)
      else if (entry.isFile()) out.push(childRel)
    }
  }
  visit(realRoot, '')
  for (const rel of [...VENDOR_RUNTIME_FILES, ...PLUGIN_SDK_RUNTIME_FILES]) {
    const found = inspectPackagePath(realRoot, rel)
    if (found?.stat.isFile()) out.push(rel)
  }
  out.push(...listContainedRuntimeDir(realRoot, 'vendor/magpie/bin', name => ENGINE_BINARY.test(`vendor/magpie/bin/${name}`)))
  out.push(...listContainedRuntimeDir(realRoot, 'vendor/ofm-native', name => NATIVE_BUNDLE_ARCHIVE.test(name)))
  out.push(...listContainedRuntimeDir(realRoot, PLUGIN_SDK_GENERATED, isGeneratedSdkFile))
  return out
}

function obsoletePackageFiles(realRoot, kept) {
  if (realRoot === null) return []
  const obsolete = listPackageFiles(realRoot).filter(rel => !kept.has(rel))
  for (const rel of obsolete) assertSafePackageTarget(realRoot, rel)
  return obsolete
}

/**
 * Copy the current package aside so a failed swap can be undone.
 *
 * The two directory renames move a tree that was just written, which is exactly
 * what a real-time scanner or indexer holds open on Windows: they go through
 * `renameWithRetry`, the same seam the file swap uses, so one transient EPERM
 * does not abort a transaction that has not touched the installed package yet.
 * @returns {Promise<number>} files backed up
 */
export async function backupPackage(pkgDir, backupDir) {
  const realPkgRoot = existingPackageRoot(pkgDir) ?? pkgDir
  const snapshot = packageSnapshot(realPkgRoot)
  const pending = `${backupDir}.pending-${crypto.randomUUID()}`
  const previous = `${backupDir}.previous-${crypto.randomUUID()}`
  let movedPrevious = false
  try {
    fs.mkdirSync(pending, { recursive: true })
    for (const file of snapshot.files) {
      const target = path.join(pending, ...file.path.split('/'))
      fs.mkdirSync(path.dirname(target), { recursive: true })
      fs.copyFileSync(path.join(realPkgRoot, ...file.path.split('/')), target)
    }
    verifySnapshot(pending, snapshot)
    // Detect edits during backup too: the copy must describe the preimage
    // that is actually about to be replaced.
    verifySnapshot(realPkgRoot, snapshot)
    fs.writeFileSync(path.join(pending, '.ofm-backup.json'), JSON.stringify(snapshot))
    if (fs.existsSync(backupDir)) {
      await renameWithRetry(backupDir, previous)
      movedPrevious = true
    }
    try {
      await renameWithRetry(pending, backupDir)
    } catch (error) {
      if (movedPrevious) await renameWithRetry(previous, backupDir)
      throw error
    }
    // Failure to clean an older copy does not invalidate the new verified copy.
    if (movedPrevious) {
      try { fs.rmSync(previous, { recursive: true, force: true }) } catch { /* retain it */ }
    }
    return snapshot.files.length
  } finally {
    try { fs.rmSync(pending, { recursive: true, force: true }) } catch { /* retain it */ }
  }
}

function packageSnapshot(dir) {
  const files = listPackageFiles(dir).sort().map(rel => {
    const found = assertSafePackageTarget(dir, rel)
    if (!found?.stat.isFile()) throw new Error(`rollback file missing: ${rel}`)
    return { path: rel, size: found.stat.size, sha256: sha256File(found.path) }
  })
  if (!files.some(file => file.path === 'package.json') || !files.some(file => file.path === 'index.js')) {
    throw new Error(`no complete rollback copy in ${dir} — package.json and index.js are required`)
  }
  return { files }
}

function verifySnapshot(dir, snapshot) {
  const realRoot = existingPackageRoot(dir)
  const paths = realRoot === null ? [] : listPackageFiles(realRoot).sort()
  if (paths.join('\n') !== snapshot.files.map(file => file.path).sort().join('\n')) {
    throw new Error('rollback file set mismatch')
  }
  for (const file of snapshot.files) {
    const found = assertSafePackageTarget(realRoot, file.path)
    if (!found?.stat.isFile() || found.stat.size !== file.size || sha256File(found.path) !== file.sha256) {
      throw new Error(`rollback hash drift for ${file.path}`)
    }
  }
}

function backupSnapshot(backupDir) {
  if (listPackageFiles(backupDir).length === 0) {
    throw new Error(`no rollback copy in ${backupDir} — leaving the installed package untouched`)
  }
  const metadata = assertSafePackageTarget(backupDir, '.ofm-backup.json')
  // Older releases did not leave a receipt. Keep their complete backups usable.
  if (metadata === null) return packageSnapshot(backupDir)
  if (!metadata.stat.isFile()) throw new Error('invalid rollback receipt')
  const snapshot = JSON.parse(fs.readFileSync(metadata.path, 'utf8'))
  if (!Array.isArray(snapshot?.files) || snapshot.files.length === 0
    || snapshot.files.some(file => file === null || typeof file !== 'object')
    || !snapshot.files.some(file => file.path === 'package.json')
    || !snapshot.files.some(file => file.path === 'index.js')
    || snapshot.files.some(file => packagePathParts(file.path) === null
      || !SHA_RE.test(file.sha256) || !Number.isInteger(file.size) || file.size < 0)
    || new Set(snapshot.files.map(file => file.path)).size !== snapshot.files.length) {
    throw new Error('invalid rollback receipt')
  }
  // Older development-install receipts can include local tools and caches.
  // Keep the shipped SDK entries and leave those development bytes in place.
  const runtimeSnapshot = {
    files: snapshot.files.filter(file => {
      const top = file.path.split('/', 1)[0]
      return top !== 'scripts' && top !== 'tests' && (top !== 'packages' || isShippedPackageRuntimeFile(file.path))
    }),
  }
  verifySnapshot(backupDir, runtimeSnapshot)
  return runtimeSnapshot
}

/** Put a backed-up copy back in place (used when a swap or reload fails). */
export function restoreBackup(backupDir, pkgDir) {
  // Never let a missing rollback copy turn into a wipe: listPackageFiles
  // answers [] for a directory that does not exist, and an install that has
  // never applied an update has no rollback copy at all — walking into the
  // delete loop with nothing to put back would empty the package (index.js,
  // client.js, src/*) while the running process keeps going from memory.
  const realBackupRoot = existingPackageRoot(backupDir) ?? backupDir
  const snapshot = backupSnapshot(realBackupRoot)
  const kept = new Set(snapshot.files.map(file => file.path))
  let realPkgRoot = existingPackageRoot(pkgDir)
  if (realPkgRoot !== null) for (const rel of kept) assertSafePackageTarget(realPkgRoot, rel)
  const obsolete = obsoletePackageFiles(realPkgRoot, kept)
  realPkgRoot ??= createPackageRoot(pkgDir)
  const failures = []
  for (const file of snapshot.files) {
    const parts = file.path.split('/')
    const target = path.join(realPkgRoot, ...parts)
    // A denied replacement can leave the original file intact and locked.
    // The verified receipt lets us avoid writing it again during rollback.
    try {
      const stat = fs.lstatSync(target, { throwIfNoEntry: false })
      if (stat?.isFile() && stat.size === file.size && sha256File(target) === file.sha256) continue
    } catch { /* Try restoring a target that could not be verified. */ }
    // Attempt every entry even when a previous file could not be restored.
    try {
      copyIntoPackage(path.join(realBackupRoot, ...parts), target)
    } catch (error) { failures.push(`${file.path} (${error?.message ?? error})`) }
  }
  // Restore first. Deleting every installed file before copying made a denied
  // copy destroy files that could otherwise still have been used for recovery.
  try {
    for (const rel of obsolete) {
      try {
        assertSafePackageTarget(realPkgRoot, rel)
        fs.rmSync(path.join(realPkgRoot, ...rel.split('/')), { force: true })
      }
      catch (error) { failures.push(`${rel} (${error?.message ?? error})`) }
    }
    verifySnapshot(realPkgRoot, snapshot)
  } catch (error) { failures.push(String(error?.message ?? error)) }
  if (failures.length > 0) throw new Error(`rollback incomplete: ${failures.slice(0, 3).join('; ')}${failures.length > 3 ? ` +${failures.length - 3} more` : ''}`)
}

function copyIntoPackage(source, target) {
  fs.mkdirSync(path.dirname(target), { recursive: true })
  try {
    fs.copyFileSync(source, target)
  } catch (error) {
    if (!LOCKED_CODES.has(error?.code)) throw error
    const stat = fs.statSync(target, { throwIfNoEntry: false })
    if (!stat?.isFile()) throw error
    try { fs.chmodSync(target, stat.mode | 0o200) } catch { throw error }
    try {
      fs.copyFileSync(source, target)
    } catch (retryError) {
      try { fs.chmodSync(target, stat.mode) } catch (modeError) {
        throw new Error(`${retryError?.message ?? retryError}; restoring file permissions failed (${modeError?.message ?? modeError})`, { cause: retryError })
      }
      throw retryError
    }
    fs.chmodSync(target, stat.mode)
  }
}

/** Windows can transiently refuse a rename while a file is scanned; retry briefly. */
async function renameWithRetry(from, to, beforeRename) {
  let delay = 60
  for (let attempt = 0; ; attempt += 1) {
    beforeRename?.()
    try {
      fs.renameSync(from, to)
      return
    } catch (error) {
      if (attempt >= 4 || (!LOCKED_CODES.has(error?.code) && error?.code !== 'ENOENT')) throw error
      await new Promise(resolve => setTimeout(resolve, delay))
      delay *= 4
    }
  }
}

/**
 * Move a verified staging directory into the installed package location.
 * Every file goes through a same-directory `<name>.ofm-new` so the final
 * hop is a same-volume rename; the running module graph is unaffected.
 *
 * Reports obsolete files that could not be removed because they may be in
 * use or inaccessible. The caller still verifies all installed manifest files.
 */
export async function installStaged(stageDir, pkgDir, files) {
  return installStagedFiles(stageDir, pkgDir, files)
}

function pendingInstallFile(realRoot, rel) {
  const pending = assertSafePackageTarget(realRoot, rel)
  if (pending !== null && !pending.stat.isFile()) {
    throw new Error(`unsafe package path "${rel}": installation scratch must be a regular file`)
  }
  return pending
}

async function installStagedFiles(stageDir, pkgDir, files, onStart) {
  const realStageRoot = fs.realpathSync(stageDir)
  let realPkgRoot = existingPackageRoot(pkgDir)
  for (const rel of files) {
    if (!assertSafePackageTarget(realStageRoot, rel)?.stat.isFile()) throw new Error(`staged file missing: ${rel}`)
    if (realPkgRoot !== null) {
      assertSafePackageTarget(realPkgRoot, rel)
      pendingInstallFile(realPkgRoot, `${rel}.ofm-new`)
    }
  }
  const obsolete = obsoletePackageFiles(realPkgRoot, new Set(files))
  // The caller records the transaction only after the read-only preflight.
  onStart?.()
  realPkgRoot ??= createPackageRoot(pkgDir)
  for (const rel of files) {
    const parts = rel.split('/')
    const source = path.join(realStageRoot, ...parts)
    const target = path.join(realPkgRoot, ...parts)
    const pendingRel = `${rel}.ofm-new`
    const pending = `${target}.ofm-new`
    let cleanPending = false
    try {
      assertSafePackageTarget(realPkgRoot, rel)
      const stale = pendingInstallFile(realPkgRoot, pendingRel)
      fs.mkdirSync(path.dirname(target), { recursive: true })
      if (stale !== null) fs.rmSync(stale.path, { force: true })
      try {
        fs.copyFileSync(source, pending, fs.constants.COPYFILE_EXCL)
        cleanPending = true
      } catch (error) {
        // EEXIST means the exclusive copy did not own the path.
        cleanPending = error?.code !== 'EEXIST'
        throw error
      }
      await renameWithRetry(pending, target, () => {
        pendingInstallFile(realPkgRoot, pendingRel)
        assertSafePackageTarget(realPkgRoot, rel)
      })
    } catch (error) {
      if (cleanPending) {
        try {
          const partial = pendingInstallFile(realPkgRoot, pendingRel)
          if (partial !== null) fs.rmSync(partial.path, { force: true })
        } catch { /* Preserve the original failure. */ }
      }
      if (!LOCKED_CODES.has(error?.code)) throw error
      throw new Error(`cannot replace ${rel} (${error.code}): the file or its directory may be in use or access may be denied; close any process using it or check permissions, then retry`, { cause: error })
    }
  }
  // Report obsolete files that cannot be removed with the current access.
  const retained = []
  for (const rel of obsolete) {
    assertSafePackageTarget(realPkgRoot, rel)
    const target = path.join(realPkgRoot, ...rel.split('/'))
    try {
      fs.rmSync(target, { force: true })
    } catch (error) {
      if (!LOCKED_CODES.has(error?.code)) throw error
      retained.push({ path: rel, code: error.code })
    }
  }
  return { retained }
}

/** Read back everything that was just written; one drifted byte aborts the swap. */
export function verifyInstalled(pkgDir, manifest) {
  const realPkgRoot = fs.realpathSync(pkgDir)
  for (const file of manifest.files) {
    const target = assertSafePackageTarget(realPkgRoot, file.path)
    if (!target?.stat.isFile()) throw new Error(`installed file missing: ${file.path}`)
    if (sha256File(target.path) !== file.sha256) throw new Error(`installed hash drift for ${file.path}`)
  }
}

export {
  ENGINE_BINARY, SHA_RE, sha256File, existingPackageRoot,
  verifySnapshot, backupSnapshot, installStagedFiles,
}
