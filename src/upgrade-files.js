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

// Windows Node 24 can abort the process (0xC0000409) inside
// fs.rmSync(path, { recursive: true }) when the path contains certain
// non-ASCII characters. Walk the tree with the safe non-recursive primitives.
function removeEntry(target) {
  let stat
  try { stat = fs.lstatSync(target) } catch (error) {
    if (error?.code === 'ENOENT') return
    throw error
  }
  if (stat.isDirectory() && !stat.isSymbolicLink()) {
    for (const name of fs.readdirSync(target)) removeEntry(path.join(target, name))
    fs.rmdirSync(target)
    return
  }
  fs.unlinkSync(target)
}

function removeSync(target, { recursive = false, force = false } = {}) {
  if (typeof target !== 'string' || target.length === 0) throw new TypeError('removeSync requires a non-empty path')
  let stat
  try { stat = fs.lstatSync(target) } catch (error) {
    if (force && error?.code === 'ENOENT') return
    throw error
  }
  if (stat.isDirectory() && !stat.isSymbolicLink() && !recursive) {
    throw Object.assign(new Error(`EISDIR: illegal operation on a directory, rmdir '${target}'`), { code: 'EISDIR' })
  }
  try {
    removeEntry(target)
  } catch (error) {
    if (force && error?.code === 'ENOENT') return
    throw error
  }
}

function updateFailure(code, message, cause, details = {}) {
  const recovery = code === 'UPDATE_ROLLBACK_INCOMPLETE'
    ? 'Close the host and its Magpie child processes, retain the verified rollback directory, reinstall an official release into the plugin directory, then restart the host.'
    : 'Close the host and its Magpie child processes, restart the host, then retry the update. For a 3.0.1 client, install an official release with the host closed to replace the old upgrader.'
  return Object.assign(new Error(`${code}: ${message}. Recovery: ${recovery}`, { cause }), { code, recovery, ...details })
}

// The recovery entry and the updater constructor both need a synchronous guard.
// As with the standalone service, only ESRCH proves the owner has gone away.
// Publish a *unique* claim before scanning peers. On a local filesystem two
// racers may both back off, but the later publication must see the first if
// it is still held. Reaping a dead owner's name cannot unlink a new lease.
// A directory name publishes the PID atomically, even across a SIGKILL.
function ownerExited(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false
  try { process.kill(pid, 0) } catch (error) { return error.code === 'ESRCH' }
  return false
}

function acquireUpgradeGuard(pkgDir, dataDir) {
  const owned = []
  const release = () => {
    for (const claim of owned.splice(0)) {
      try { fs.rmdirSync(claim) } catch { /* never remove unknown contents */ }
    }
  }
  try {
    makeDirectory(dataDir)
    for (const dir of new Set([fs.realpathSync(pkgDir), fs.realpathSync(dataDir)])) {
      const prefix = '.ofm-upgrade-lock-'
      const name = prefix + process.pid + '-' + crypto.randomUUID()
      const claim = path.join(dir, name)
      fs.mkdirSync(claim, { mode: 0o700 })
      owned.push(claim)
      for (const other of fs.readdirSync(dir)) {
        if (other === name || !other.startsWith(prefix)) continue
        const match = /^(\d+)-[0-9a-f-]{36}$/.exec(other.slice(prefix.length))
        if (!match || !ownerExited(Number(match[1]))) {
          // A reused PID keeps a dead owner's claim looking alive. Tell the
          // user the one safe manual step instead of reaping it ourselves.
          throw Object.assign(new Error('an upgrade is already running (upgrade in progress). '
            + 'If no DSH window or other OFM host is open, a closed process left this lock: '
            + `remove the ${other} folder in ${dir} and retry`), { code: 'OFM_UPGRADE_BUSY' })
        }
        try { fs.rmdirSync(path.join(dir, other)) } catch (error) {
          if (error.code !== 'ENOENT') throw error
        }
      }
    }
    return release
  } catch (error) {
    release()
    throw error
  }
}

// Node can flush regular files on Windows but cannot portably fsync a
// directory there or request MOVEFILE_WRITE_THROUGH. Even POSIX fsync does
// not guarantee that a device has drained its volatile write cache.
function syncPath(file, directory = false) {
  if (directory && process.platform === 'win32') return
  const fd = fs.openSync(file, process.platform === 'win32' ? 'r+' : 'r')
  try { fs.fsyncSync(fd) }
  finally { fs.closeSync(fd) }
}

function syncParent(file) {
  syncPath(path.dirname(file), true)
}

function makeDirectory(dir) {
  const first = fs.mkdirSync(dir, { recursive: true })
  if (first) {
    for (let current = path.resolve(dir); ; current = path.dirname(current)) {
      syncParent(current)
      if (current === path.resolve(first) || current === path.dirname(current)) break
    }
  }
}

function syncCreatedFile(file) {
  syncPath(file)
  syncParent(file)
}

function sha256(bytes) {
  return crypto.createHash('sha256').update(bytes).digest('hex')
}

function sha256File(file) {
  return sha256(fs.readFileSync(file))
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
// Directories and root files that are pure development source or repository
// bookkeeping in this repository — never shipped plugin runtime code. A
// zip/tar install or a checkout whose package.json#files is unreadable must
// never back up or sweep these as "obsolete runtime files".
const NON_RUNTIME_SOURCE_DIRS = ['client', 'contracts', 'server', 'market', 'config', 'test-fixtures', 'LICENSES', '工程控制']
const NON_RUNTIME_ROOT_FILES = new Set(['AGENTS.md', 'PROJECT_STATE.md', 'START_NEXT_SESSION.md', 'CLAUDE.md'])
const isNonRuntimeSourcePath = rel => {
  const top = rel.split('/')[0]
  return NON_RUNTIME_SOURCE_DIRS.includes(top) || NON_RUNTIME_ROOT_FILES.has(rel) || /\.test\.[^/]+$/.test(rel)
}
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
// Runtime package trees deliberately excluded from the general package walk.
// Keep this list scoped to shipped owner roots so development caches and
// generated build trees cannot silently join the backup or deletion sweep.
const PACKAGE_RUNTIME_DIRS = [
  'packages/local-hub',
  'packages/standalone/agent-sessions',
  'packages/standalone/web',
  'packages/plugin-studio/web',
]
const PACKAGE_RUNTIME_FILES = [
  'packages/standalone/account-health.mjs',
  'packages/standalone/agent-adapters/helpers.mjs',
  'packages/standalone/agent-adapters/registry.bundle.mjs',
  'packages/standalone/agent-adapters/runtime.mjs',
  'packages/standalone/agent-sessions.mjs',
  'packages/standalone/cli.mjs',
  'packages/standalone/workbench.mjs',
  'packages/standalone/library.mjs',
  'packages/standalone/components.json',
  'packages/standalone/desktop-update.mjs',
  'packages/standalone/eac.mjs',
  'packages/standalone/embeddings-forward.mjs',
  'packages/standalone/feedback.mjs',
  'packages/standalone/login-terminal.mjs',
  'packages/standalone/management.mjs',
  'packages/standalone/release-notes.mjs',
  'packages/standalone/providers.mjs',
  'packages/standalone/routing.mjs',
  'packages/standalone/service.mjs',
  'packages/standalone/client-terminal.mjs',
  'packages/standalone/open-external.mjs',
]
const PACKAGE_RUNTIME_FILE_SET = new Set(PACKAGE_RUNTIME_FILES)
const LEGACY_PAYLOAD_DIRS = ['vendor/magpie/bin', 'src/engine-parts', 'vendor/magpie/engine-parts']
const isLegacyPayload = rel => LEGACY_PAYLOAD_DIRS.some(directory => rel.startsWith(`${directory}/`))
const NATIVE_BUNDLE_ARCHIVE = /^bundle-[0-9a-f]{64}\.json\.gz$/
const isGeneratedSdkFile = name => name !== '' && !name.includes('/') && !name.startsWith('.')
  && !name.endsWith('.ofm-new') && !name.endsWith('.ofm-old')
const isShippedPackageRuntimeFile = rel => PLUGIN_SDK_RUNTIME_SET.has(rel)
  || (rel.startsWith(`${PLUGIN_SDK_GENERATED}/`) && isGeneratedSdkFile(rel.slice(PLUGIN_SDK_GENERATED.length + 1)))
  || PACKAGE_RUNTIME_FILE_SET.has(rel)
  || PACKAGE_RUNTIME_DIRS.some(directory => rel.startsWith(`${directory}/`))

// Resolve the chosen package directory once. Links outside that directory
// are normal on macOS and on Windows profiles redirected through a junction.
function existingPackageRoot(dir) {
  return fs.lstatSync(dir, { throwIfNoEntry: false }) === undefined ? null : fs.realpathSync(dir)
}

function createPackageRoot(dir) {
  makeDirectory(dir)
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

const regexSpecial = character => /[.+^${}()|[\]\\]/.test(character)

function globBody(entry) {
  let pattern = ''
  for (let index = 0; index < entry.length; index += 1) {
    const character = entry[index]
    if (character === '*') {
      if (entry[index + 1] === '*') {
        index += 1
        if (entry[index + 1] === '/') { index += 1; pattern += '(?:.*/)?' }
        else pattern += '.*'
      } else pattern += '[^/]*'
    } else if (character === '?') pattern += '[^/]'
    else if (character === '[') {
      const end = entry.indexOf(']', index + 1)
      if (end > index + 1) {
        let content = entry.slice(index + 1, end)
        if (content.startsWith('!')) content = `^${content.slice(1)}`
        pattern += `[${content.replace(/\\/g, '\\\\')}]`
        index = end
      } else pattern += '\\['
    } else if (character === '{') {
      let depth = 0, end = -1
      for (let cursor = index; cursor < entry.length; cursor += 1) {
        if (entry[cursor] === '{') depth += 1
        else if (entry[cursor] === '}') { depth -= 1; if (depth === 0) { end = cursor; break } }
      }
      if (end > index + 1) {
        pattern += `(?:${entry.slice(index + 1, end).split(',').map(globBody).join('|')})`
        index = end
      } else pattern += '\\{'
    } else pattern += regexSpecial(character) ? `\\${character}` : character
  }
  return pattern
}

const globPattern = entry => new RegExp(`^${globBody(entry)}$`)

function createAllowMatcher(realRoot, entries, { exact = [], prefixes = [], patterns = [] } = {}) {
  const allowedExact = new Set(exact)
  const allowedPrefixes = new Set(prefixes)
  const allowedPatterns = [...patterns]
  const excluded = []
  for (const raw of entries) {
    const normalized = raw.replace(/\\/g, '/').replace(/^\.\/+/, '').replace(/\/+$/, '')
    if (!normalized || normalized.startsWith('/') || normalized.split('/').includes('..')) continue
    const negated = normalized.startsWith('!')
    const entry = negated ? normalized.slice(1) : normalized
    if (!entry) continue
    if (/[*?[\]{}]/.test(entry)) {
      const body = globBody(entry)
      if (negated) excluded.push(new RegExp(`^${body}(?:/.*)?$`))
      else allowedPatterns.push(new RegExp(`^${body}$`))
      continue
    }
    let found = null
    try { found = inspectPackagePath(realRoot, entry) } catch { /* ignore invalid manifest path */ }
    if (negated) {
      excluded.push(new RegExp(`^${globBody(entry)}(?:/.*)?$`))
      continue
    }
    if (found?.stat.isDirectory()) allowedPrefixes.add(`${entry}/`)
    else if (found?.stat.isFile()) allowedExact.add(entry)
  }
  return rel => !excluded.some(pattern => pattern.test(rel))
    && (allowedExact.has(rel) || [...allowedPrefixes].some(prefix => rel.startsWith(prefix))
      || allowedPatterns.some(pattern => pattern.test(rel)))
}

/** Source checkouts carry development files beside the shipped runtime. Limit
 *  every shipped path to the explicit `package.json#files` entries (plus the
 *  runtime lists maintained above) so a future upgrade cannot classify tests,
 *  docs or local fixtures anywhere in the tree as obsolete. */
function readDeclaredPackageEntries(realRoot) {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(realRoot, 'package.json'), 'utf8'))
    if (!Array.isArray(pkg?.files)) return null
    return pkg.files.filter(entry => typeof entry === 'string')
  } catch { return null }
}

function runtimeAllowlistsForEntries(realRoot, entries) {
  const includes = createAllowMatcher(realRoot, entries, {
    exact: ['package.json', ...VENDOR_RUNTIME_FILES, ...PLUGIN_SDK_RUNTIME_FILES, ...PACKAGE_RUNTIME_FILES],
    prefixes: ['packages/standalone/web/', 'packages/plugin-studio/web/', `${PLUGIN_SDK_GENERATED}/`],
    patterns: [/^vendor\/ofm-native\/bundle-[0-9a-f]{64}\.json\.gz$/],
  })
  const dirs = new Map(PACKAGE_RUNTIME_DIRS.map(directory => {
    const scoped = entries.filter(entry => {
      const bare = entry.startsWith('!') ? entry.slice(1) : entry
      return bare === directory || bare.startsWith(`${directory}/`)
    })
    const hasNegations = scoped.some(entry => entry.startsWith('!'))
    const whole = !hasNegations && scoped.some(entry => {
      if (entry === directory) return true
      if (/[*?[\]{}]/.test(entry)) return false
      try { return inspectPackagePath(realRoot, entry)?.stat.isDirectory() === true } catch { return false }
    })
    if (whole) return [directory, null]
    if (scoped.length === 0) return [directory, () => false]
    return [directory, createAllowMatcher(realRoot, scoped)]
  }))
  return { includes, dirs }
}

function declaredRuntimeAllowlists(realRoot) {
  if (!isSourceCheckout(realRoot)) return null
  const entries = readDeclaredPackageEntries(realRoot)
  if (entries === null) return null
  return runtimeAllowlistsForEntries(realRoot, entries)
}

/**
 * Walk a directory into relative file paths, skipping release scratch files and
 * anything that belongs to the repository rather than to the package.
 *
 * The skip matters twice over: the backup must not copy a `.git` directory, and
 * `installStaged` must not delete the development copy's test suite or feed
 * directory as "a file the new release dropped".
 */
function listPackageFilesWithAllowlists(realRoot, runtimePlan) {
  const out = []
  const runtimeAllowlists = runtimePlan?.dirs ?? null
  const visit = (current, rel) => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (entry.name.endsWith('.ofm-new') || entry.name.endsWith('.ofm-old')) continue
      if (rel === '' && (entry.name.startsWith('.') || REPOSITORY_SCAFFOLDING.includes(entry.name))) continue
      const child = path.join(current, entry.name)
      const childRel = rel === '' ? entry.name : `${rel}/${entry.name}`
      if (LEGACY_PAYLOAD_DIRS.includes(childRel)) continue
      if (entry.isDirectory()) {
        if (rel === '' && NON_RUNTIME_SOURCE_DIRS.includes(entry.name)) continue
        visit(child, childRel)
      } else if (entry.isFile() && !isNonRuntimeSourcePath(childRel) && (!runtimePlan || runtimePlan.includes(childRel))) out.push(childRel)
    }
  }
  visit(realRoot, '')
  for (const rel of [...VENDOR_RUNTIME_FILES, ...PLUGIN_SDK_RUNTIME_FILES]) {
    const found = inspectPackagePath(realRoot, rel)
    if (found?.stat.isFile()) out.push(rel)
  }
  for (const directory of PACKAGE_RUNTIME_DIRS) {
    out.push(...listContainedRuntimeTree(realRoot, directory, runtimeAllowlists?.get(directory) ?? null))
  }
  for (const rel of PACKAGE_RUNTIME_FILES) {
    const found = inspectPackagePath(realRoot, rel)
    if (found?.stat.isFile()) out.push(rel)
  }
  out.push(...listContainedRuntimeDir(realRoot, 'vendor/ofm-native', name => NATIVE_BUNDLE_ARCHIVE.test(name)))
  out.push(...listContainedRuntimeDir(realRoot, PLUGIN_SDK_GENERATED, isGeneratedSdkFile))
  return [...new Set(out)]
}

function listPackageFiles(dir) {
  const realRoot = existingPackageRoot(dir)
  if (realRoot === null) return []
  return listPackageFilesWithAllowlists(realRoot, declaredRuntimeAllowlists(realRoot))
}

function listContainedRuntimeTree(realRoot, directory, allowed = null) {
  const found = inspectPackagePath(realRoot, directory)
  if (!found?.stat.isDirectory()) return []
  const files = []
  const accepts = typeof allowed === 'function' ? allowed : null
  const visit = relative => {
    const current = inspectPackagePath(realRoot, relative)
    if (!current?.stat.isDirectory()) return
    for (const entry of fs.readdirSync(current.path, { withFileTypes: true })) {
      if (entry.name.startsWith('.') || entry.name === 'node_modules'
        || entry.name.endsWith('.ofm-new') || entry.name.endsWith('.ofm-old')) continue
      const child = `${relative}/${entry.name}`
      const target = inspectPackagePath(realRoot, child)
      if (target?.stat.isDirectory()) visit(child)
      else if (target?.stat.isFile() && (!accepts || accepts(child))) files.push(child)
    }
  }
  visit(directory)
  return files
}

// Linked worktrees have a .git file, ordinary checkouts a directory. Neither
// should lose tracked engine assets just because the npm file list omits them.
function isSourceCheckout(realRoot) {
  return fs.lstatSync(path.join(realRoot, '.git'), { throwIfNoEntry: false }) !== undefined
}

function listLegacyPayloadFiles(realRoot) {
  if (realRoot === null || isSourceCheckout(realRoot)) return []
  const files = []
  const visit = rel => {
    const found = assertSafePackageTarget(realRoot, rel)
    if (found?.stat.isFile()) files.push(rel)
    else if (found?.stat.isDirectory()) {
      for (const name of fs.readdirSync(found.path)) visit(`${rel}/${name}`)
    }
  }
  for (const directory of LEGACY_PAYLOAD_DIRS) visit(directory)
  return files
}

function obsoletePackageFiles(realRoot, kept) {
  if (realRoot === null) return []
  // A source checkout without a manifest allowlist carries uncommitted local
  // work beside the runtime; refuse to sweep any ordinary file.
  if (isSourceCheckout(realRoot) && readDeclaredPackageEntries(realRoot) === null) return []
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
async function backupPackage(pkgDir, backupDir) {
  const realPkgRoot = existingPackageRoot(pkgDir) ?? pkgDir
  const snapshot = packageSnapshot(realPkgRoot)
  const pending = `${backupDir}.pending-${crypto.randomUUID()}`
  const previous = `${backupDir}.previous-${crypto.randomUUID()}`
  try {
    makeDirectory(pending)
    for (const file of snapshot.files) {
      const target = path.join(pending, ...file.path.split('/'))
      makeDirectory(path.dirname(target))
      fs.copyFileSync(path.join(realPkgRoot, ...file.path.split('/')), target)
      syncCreatedFile(target)
    }
    verifySnapshot(pending, snapshot)
    // Detect edits during backup too: the copy must describe the preimage
    // that is actually about to be replaced.
    verifySnapshot(realPkgRoot, snapshot)
    const receipt = path.join(pending, '.ofm-backup.json')
    fs.writeFileSync(receipt, JSON.stringify(snapshot))
    syncCreatedFile(receipt)
    const hadPrevious = fs.existsSync(backupDir)
    try {
      if (hadPrevious) await renameWithRetry(backupDir, previous)
      await renameWithRetry(pending, backupDir)
    } catch (error) {
      // A directory sync can fail after a successful rename. Undo the
      // displacement only while the destination is still missing.
      if (!hadPrevious || fs.existsSync(backupDir) || !fs.existsSync(previous)) throw error
      try {
        await renameWithRetry(previous, backupDir)
      } catch (restoreError) {
        // The install hasn't started. This copy belongs to a prior upgrade,
        // so report its location without selecting it for rollback.
        if (!fs.existsSync(previous)) throw error
        const message = 'could not place the new backup (' + error.message
          + ') or restore the previous one (' + restoreError.message + '). Previous backup retained at ' + previous
        throw Object.assign(new Error(message, { cause: error }), { code: error.code })
      }
      throw error
    }
    // Failure to clean an older copy does not invalidate the new verified copy.
    if (hadPrevious) {
      try { removeSync(previous, { recursive: true, force: true }) } catch { /* retain it */ }
    }
    return snapshot.files.length
  } finally {
    try { removeSync(pending, { recursive: true, force: true }) } catch { /* retain it */ }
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

function verifySnapshot(dir, snapshot, pendingEntry = false) {
  const realRoot = existingPackageRoot(dir)
  const expected = new Set(snapshot.files.map(file => file.path))
  if (realRoot !== null && obsoletePackageFiles(realRoot, expected).length > 0) {
    throw new Error('rollback file set mismatch')
  }
  for (const file of snapshot.files) {
    const target = pendingEntry && file.path === 'index.js' ? 'index.js.ofm-old' : file.path
    const found = assertSafePackageTarget(realRoot, target)
    if (!found?.stat.isFile() || found.stat.size !== file.size || sha256File(found.path) !== file.sha256) {
      throw new Error(`rollback hash drift for ${file.path}`)
    }
  }
}

function backupSnapshot(backupDir, receiptHash) {
  if (listPackageFiles(backupDir).length === 0) {
    throw new Error(`no rollback copy in ${backupDir} — leaving the installed package untouched`)
  }
  const metadata = assertSafePackageTarget(backupDir, '.ofm-backup.json')
  // Older releases did not leave a receipt. Keep their complete backups usable.
  if (metadata === null && !receiptHash) return packageSnapshot(backupDir)
  if (!metadata?.stat.isFile()) throw new Error('invalid rollback receipt')
  const bytes = fs.readFileSync(metadata.path)
  if (receiptHash && sha256(bytes) !== receiptHash) throw new Error('rollback receipt changed during installation')
  const snapshot = JSON.parse(bytes.toString('utf8'))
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
      return !isLegacyPayload(file.path) && top !== 'scripts' && top !== 'tests'
        && (top !== 'packages' || isShippedPackageRuntimeFile(file.path))
    }),
  }
  verifySnapshot(backupDir, runtimeSnapshot)
  return runtimeSnapshot
}

/** Put a backed-up copy back in place (used when a swap or reload fails). */
function restoreBackup(backupDir, pkgDir, transaction) {
  // Never let a missing rollback copy turn into a wipe: listPackageFiles
  // answers [] for a directory that does not exist, and an install that has
  // never applied an update has no rollback copy at all — walking into the
  // delete loop with nothing to put back would empty the package (index.js,
  // client.js, src/*) while the running process keeps going from memory.
  const realBackupRoot = existingPackageRoot(backupDir) ?? backupDir
  const snapshot = backupSnapshot(realBackupRoot, transaction?.receiptHash)
  const kept = new Set(snapshot.files.map(file => file.path))
  let realPkgRoot = existingPackageRoot(pkgDir)
  if (realPkgRoot !== null) for (const rel of kept) {
    assertSafePackageTarget(realPkgRoot, rel)
    if (transaction) pendingInstallFile(realPkgRoot, rel + '.ofm-old')
  }
  const obsolete = obsoletePackageFiles(realPkgRoot, kept)
  if (transaction) {
    // A later boot must not sweep unrelated files added after the crash.
    const installed = new Set(transaction.targets)
    if (obsolete.some(rel => !installed.has(rel))) throw new Error('unexpected files during interrupted upgrade')
    // An interruption may leave the next file only partially copied. Do not
    // follow a redirected scratch path or use it as a rollback source.
    for (const rel of installed) pendingInstallFile(realPkgRoot, rel + '.ofm-new')
    for (const rel of installed) removePending(realPkgRoot, rel)
    for (const rel of [transaction.candidate, transaction.trial]) {
      if (rel && pendingInstallFile(realPkgRoot, rel)) fs.unlinkSync(path.join(realPkgRoot, rel))
    }
  }
  realPkgRoot ??= createPackageRoot(pkgDir)
  const failures = []
  for (const file of snapshot.files) {
    if (transaction && file.path === 'index.js') continue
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
      const source = path.join(realBackupRoot, ...parts)
      if (transaction) {
        // Even a second crash must not truncate package.json: Node reads it
        // before it can load the recovery entry.
        const pending = stageReplacement(realPkgRoot, file.path, source, file.sha256, '.ofm-old')
        fs.renameSync(pending, target)
        syncParent(target)
      } else {
        copyIntoPackage(source, target, realPkgRoot, file)
        if (fs.statSync(target).size !== file.size || sha256File(target) !== file.sha256) {
          throw new Error(`restored hash drift for ${file.path}`)
        }
      }
    } catch (error) { failures.push(`${file.path} (${error?.message ?? error})`) }
  }
  // Restore first. Deleting every installed file before copying made a denied
  // copy destroy files that could otherwise still have been used for recovery.
  try {
    for (const rel of obsolete) {
      try {
        assertSafePackageTarget(realPkgRoot, rel)
        const target = path.join(realPkgRoot, ...rel.split('/'))
        fs.rmSync(target, { force: true })
        syncParent(target)
      }
      catch (error) { failures.push(`${rel} (${error?.message ?? error})`) }
    }
    if (transaction && !failures.length) {
      // Keep the recovery entry in place until *everything* has been restored.
      const entry = snapshot.files.find(file => file.path === 'index.js')
      const pending = stageReplacement(realPkgRoot, entry.path, path.join(realBackupRoot, entry.path), entry.sha256, '.ofm-old')
      verifySnapshot(realPkgRoot, snapshot, true)
      assertSafePackageTarget(realPkgRoot, entry.path)
      fs.renameSync(pending, path.join(realPkgRoot, entry.path))
      syncParent(pending)
    }
    verifySnapshot(realPkgRoot, snapshot)
  } catch (error) { failures.push(String(error?.message ?? error)) }
  if (failures.length > 0) throw updateFailure('UPDATE_ROLLBACK_INCOMPLETE', `rollback incomplete: ${failures.slice(0, 3).join('; ')}${failures.length > 3 ? ` +${failures.length - 3} more` : ''}`)
}

function copyIntoPackage(source, target, realRoot, file) {
  makeDirectory(path.dirname(target))
  const pendingRel = `${file.path}.ofm-new`
  const pending = `${target}.ofm-new`
  const stale = pendingInstallFile(realRoot, pendingRel)
  if (stale !== null) fs.rmSync(stale.path, { force: true })
  let cleanPending = false
  try {
    try {
      fs.copyFileSync(source, pending, fs.constants.COPYFILE_EXCL)
      cleanPending = true
    } catch (error) {
      cleanPending = error?.code !== 'EEXIST'
      throw error
    }
    if (fs.statSync(pending).size !== file.size || sha256File(pending) !== file.sha256) {
      throw new Error(`rollback staging hash drift for ${file.path}`)
    }
    pendingInstallFile(realRoot, pendingRel)
    assertSafePackageTarget(realRoot, file.path)
    const stat = fs.statSync(target, { throwIfNoEntry: false })
    if (stat?.isFile()) fs.chmodSync(pending, stat.mode)
    try {
      fs.renameSync(pending, target)
    } catch (error) {
      if (!LOCKED_CODES.has(error?.code) || !stat?.isFile()) throw error
      try { fs.chmodSync(target, stat.mode | 0o200) } catch { throw error }
      try {
        fs.renameSync(pending, target)
      } catch (retryError) {
        try { fs.chmodSync(target, stat.mode) } catch (modeError) {
          throw new Error(`${retryError?.message ?? retryError}; restoring file permissions failed (${modeError?.message ?? modeError})`, { cause: retryError })
        }
        throw retryError
      }
    }
  } finally {
    if (cleanPending) {
      try {
        const partial = pendingInstallFile(realRoot, pendingRel)
        if (partial !== null) fs.rmSync(partial.path, { force: true })
      } catch { /* Preserve the original failure. */ }
    }
  }
}

/** Windows can transiently refuse a rename while a file is scanned; retry briefly. */
async function renameWithRetry(from, to, beforeRename) {
  let delay = 60
  for (let attempt = 0; ; attempt += 1) {
    beforeRename?.()
    try {
      fs.renameSync(from, to)
      break
    } catch (error) {
      if (attempt >= 4 || (!LOCKED_CODES.has(error?.code) && error?.code !== 'ENOENT')) throw error
      await new Promise(resolve => setTimeout(resolve, delay))
      delay *= 4
    }
  }
  // Never retry a completed rename on a directory sync error.
  syncParent(to)
}

/**
 * Move a verified staging directory into the installed package location.
 * Every file goes through a same-directory `<name>.ofm-new` so the final
 * hop is a same-volume rename; the running module graph is unaffected.
 *
 * Reports obsolete files that could not be removed because they may be in
 * use or inaccessible. The caller still verifies all installed manifest files.
 */
async function installStaged(stageDir, pkgDir, files) {
  return installStagedFiles(stageDir, pkgDir, files)
}

function pendingInstallFile(realRoot, rel) {
  const pending = assertSafePackageTarget(realRoot, rel)
  if (pending !== null && !pending.stat.isFile()) {
    throw new Error(`unsafe package path "${rel}": installation scratch must be a regular file`)
  }
  return pending
}

function removePending(root, rel, suffix = '.ofm-new') {
  const stale = pendingInstallFile(root, rel + suffix)
  if (stale) fs.rmSync(stale.path, { force: true })
}

// Normal installation and interrupted rollback use the same checked sibling
// path. Never truncate a live file, including the entry or package metadata.
function stageReplacement(root, rel, source, expected, suffix = '.ofm-new') {
  const pending = path.join(root, rel + suffix)
  assertSafePackageTarget(root, rel)
  makeDirectory(path.dirname(pending))
  removePending(root, rel, suffix)
  try {
    if (Buffer.isBuffer(source)) fs.writeFileSync(pending, source, { flag: 'wx', mode: 0o600 })
    else fs.copyFileSync(source, pending, fs.constants.COPYFILE_EXCL)
    if (!pendingInstallFile(root, rel + suffix) || (expected && sha256File(pending) !== expected)) {
      throw new Error('staged write hash drift for ' + rel)
    }
    assertSafePackageTarget(root, rel)
    syncCreatedFile(pending)
    return pending
  } catch (error) {
    if (error?.code !== 'EEXIST') {
      try { removePending(root, rel, suffix) } catch { /* Preserve the original error. */ }
    }
    throw error
  }
}

async function replaceFile(root, rel, source, expected) {
  let pending
  try {
    pending = stageReplacement(root, rel, source, expected)
    await renameWithRetry(pending, path.join(root, rel), () => {
      pendingInstallFile(root, rel + '.ofm-new')
      assertSafePackageTarget(root, rel)
    })
  } catch (error) {
    if (pending) {
      try { removePending(root, rel) } catch { /* Preserve the original error. */ }
    }
    if (String(error?.code ?? '').startsWith('UPDATE_')) throw error
    const locked = LOCKED_CODES.has(error?.code)
    throw updateFailure(locked ? 'UPDATE_FILE_LOCKED' : 'UPDATE_WRITE_FAILED',
      `cannot replace ${rel} (${error?.code ?? 'writeFailed'}): ${locked ? 'the file or its directory may be in use or access may be denied' : error?.message ?? error}`,
      error, { path: rel, writeFailed: true })
  }
}

async function installStagedFiles(stageDir, pkgDir, files, onStart, recovery) {
  const realStageRoot = fs.realpathSync(stageDir)
  let realPkgRoot = existingPackageRoot(pkgDir)
  for (const rel of files) {
    if (!assertSafePackageTarget(realStageRoot, rel)?.stat.isFile()) throw new Error(`staged file missing: ${rel}`)
    if (realPkgRoot !== null) {
      assertSafePackageTarget(realPkgRoot, rel)
      pendingInstallFile(realPkgRoot, `${rel}.ofm-new`)
    }
  }
  const kept = new Set(files)
  const obsolete = [
    ...obsoletePackageFiles(realPkgRoot, kept),
    ...listLegacyPayloadFiles(realPkgRoot).filter(rel => !kept.has(rel)),
  ]
  for (const rel of obsolete) assertSafePackageTarget(realPkgRoot, rel)
  // The caller records the transaction only after the read-only preflight.
  onStart?.()
  realPkgRoot ??= createPackageRoot(pkgDir)
  if (recovery) {
    await replaceFile(realPkgRoot, 'index.js', recovery.entry, recovery.hash)
    recovery.armed = true
  }
  for (const rel of files) {
    if (recovery && rel === 'index.js') continue
    await replaceFile(realPkgRoot, rel, path.join(realStageRoot, rel), recovery?.hashes.get(rel))
  }
  // Report obsolete files that cannot be removed with the current access.
  const retained = []
  for (const rel of obsolete) {
    assertSafePackageTarget(realPkgRoot, rel)
    const target = path.join(realPkgRoot, ...rel.split('/'))
    try {
      fs.rmSync(target, { force: true })
    } catch (error) {
      if (!LOCKED_CODES.has(error?.code)) {
        throw updateFailure('UPDATE_WRITE_FAILED', `cannot remove obsolete file ${rel} (${error?.message ?? error})`,
          error, { path: rel, writeFailed: true })
      }
      retained.push({ path: rel, code: error.code })
      continue
    }
    syncParent(target)
  }
  if (recovery) {
    // Keep the old, self-contained entry in charge until startup succeeds.
    // A sibling preserves relative imports and import.meta.url's parent.
    const candidate = path.join(realPkgRoot, recovery.record.candidate)
    const staged = stageReplacement(realPkgRoot, 'index.js', path.join(realStageRoot, 'index.js'), recovery.hashes.get('index.js'))
    await renameWithRetry(staged, candidate, () => {
      if (pendingInstallFile(realPkgRoot, recovery.record.candidate)) throw new Error('unexpected startup file')
    })
    recovery.candidateUrl = pathToFileURL(candidate).href
  }
  return { retained }
}

/** Read back everything that was just written; one drifted byte aborts the swap. */
function verifyInstalled(pkgDir, manifest) {
  const realPkgRoot = fs.realpathSync(pkgDir)
  for (const file of manifest.files) {
    const target = assertSafePackageTarget(realPkgRoot, file.path)
    if (!target?.stat.isFile()) throw new Error(`installed file missing: ${file.path}`)
    if (sha256File(target.path) !== file.sha256) throw new Error(`installed hash drift for ${file.path}`)
  }
}

function verifyTrial(root, record, manifest, rel) {
  // Pin the entire already signature-verified manifest in the old entry.
  // Never let the journal authorize different bytes or choose a code path.
  if (!manifest || sha256(JSON.stringify(manifest)) !== record.manifestHash) {
    throw new Error('pending manifest changed during upgrade')
  }
  verifyInstalled(root, { files: manifest.files.map(file =>
    file.path === 'index.js' ? { ...file, path: rel } : file) })
}

// This single rename is also the durable startup acknowledgement. Reconciliation
// may finalize the journal only after verifying the signed graph (including
// index.js). If we die before rename, the original entry restores the backup.
function confirmStartup(root, record, manifest, rel) {
  verifyTrial(root, record, manifest, rel)
  assertSafePackageTarget(root, 'index.js')
  const source = path.join(root, rel)
  syncCreatedFile(source)
  fs.renameSync(source, path.join(root, 'index.js'))
  // Once published, rolling back here would rewrite a live graph with no
  // recovery entry. Leave the signed bytes and journal for reconciliation.
  try { syncParent(source) }
  catch (error) { throw Object.assign(error, { startupPublished: true }) }
}

async function startCold(root, backup, record, manifest, release) {
  const candidate = path.join(root, record.candidate)
  const trial = path.join(root, record.trial)
  const fail = error => {
    try {
      restoreBackup(backup, root, record)
    } finally { release() }
    // Never re-register an old plugin against a partly evaluated new ESM
    // cache. The disk is restored now. A fresh host can load it normally.
    throw new Error('upgrade startup failed, previous files restored. Restart the host: ' + error.message, { cause: error })
  }
  let plugin
  try {
    if (pendingInstallFile(root, record.trial)) throw new Error('unexpected startup file')
    // Consume the one-shot attempt *before* linking the new module. SIGKILL
    // during import/apply leaves no candidate, so the next boot restores.
    fs.renameSync(candidate, trial)
    syncParent(trial)
    verifyTrial(root, record, manifest, record.trial)
    plugin = await import(pathToFileURL(trial).href)
    if (plugin.version !== manifest.version || typeof plugin.apply !== 'function') {
      throw new Error('activation version mismatch or missing apply()')
    }
  } catch (error) { return fail(error) }
  let started = false
  let attempting = false
  function success(result) {
    try { confirmStartup(root, record, manifest, record.trial) }
    catch (error) {
      if (!error.startupPublished) return fail(error)
      release()
      throw error
    }
    started = true
    release()
    return result
  }
  return { ...plugin, apply(...args) {
    if (started) return plugin.apply(...args)
    if (attempting) throw new Error('plugin startup not confirmed')
    attempting = true
    let result
    try { result = plugin.apply(...args) }
    catch (error) { return fail(error) }
    return result && typeof result.then === 'function' ? Promise.resolve(result).then(success, fail) : success(result)
  } }
}

// Static ESM imports are linked before any top-level code runs. The entry
// must not depend on the partly replaced tree, including updater.js itself.
async function recoverBeforeImport(record) {
  const entry = fileURLToPath(import.meta.url)
  const root = fs.realpathSync(path.dirname(entry))
  if (sha256(root) !== record.rootHash) throw new Error('interrupted upgrade belongs to another installation')
  // A file watcher (or a second host) may observe the temporary entry during
  // a live install. Never roll back underneath its writer.
  const backup = path.resolve(root, record.backup)
  const release = acquireUpgradeGuard(root, path.dirname(backup))
  try {
    // The module may have been read before another process finished.
    if (!fs.readFileSync(entry, 'utf8').startsWith('// OFM recovery ' + record.id + '\n')) throw new Error('upgrade entry changed, reload the plugin')
    let state
    try { state = JSON.parse(fs.readFileSync(path.join(path.dirname(backup), 'upgrade-state.json'), 'utf8')) }
    catch { /* an unreadable journal can never authorize a trial */ }
    if (state?.phase === 'awaiting-start' && state.transactionId === record.id &&
        pendingInstallFile(root, record.candidate)) {
      // Transfer ownership to the one-shot wrapper until apply settles.
      return startCold(root, backup, record, state.pendingManifest, release)
    }
    if (state?.phase !== 'awaiting-start' && record.pid !== process.pid && !ownerExited(record.pid)) {
      throw new Error('upgrade in progress')
    }
    restoreBackup(backup, root, record)
  } catch (error) { release(); throw error }
  release()
  // Node has already cached the temporary index under its normal URL.
  const url = pathToFileURL(path.join(root, 'index.js'))
  url.searchParams.set('ofm-restored', record.receiptHash)
  return import(url.href)
}

// END OFM RECOVERY RUNTIME
export {
  listPackageFiles, backupPackage, restoreBackup, installStaged, verifyInstalled,
  makeDirectory, syncCreatedFile, syncParent, acquireUpgradeGuard, prepareRecovery, rollbackInstall, verifyTrial, confirmStartup,
  ENGINE_BINARY, SHA_RE, sha256, sha256File, existingPackageRoot,
  verifySnapshot, backupSnapshot, installStagedFiles, packagePathParts, assertSafePackageTarget,
  listLegacyPayloadFiles, isSourceCheckout,
}

// Capture this generation's self-contained code before an upgrade can replace
// it. No executable code is read from the journal, the stage or the backup.
// Only the recovery runtime above the marker is copied to the temporary entry.
let recoveryRuntime
try {
  const source = fs.readFileSync(new URL(import.meta.url), 'utf8')
  const boundary = source.indexOf('\n// END OFM RECOVERY RUNTIME')
  if (boundary > 0) recoveryRuntime = source.slice(0, boundary)
} catch { /* A non-file loader can run the plugin but cannot perform a swap. */ }

// Bind the receipt before touching the live package. Only a verified original
// entry or a verified signed replacement may disarm the temporary entry.
function prepareRecovery(root, backupDir, manifest) {
  if (!recoveryRuntime) throw new Error('missing standalone upgrade recovery code')
  const hashes = new Map(manifest.files.map(file => [file.path, file.sha256]))
  if (!hashes.has('index.js')) throw new Error('missing release entry index.js')
  const backup = fs.realpathSync(backupDir)
  const receiptHash = sha256File(assertSafePackageTarget(backup, '.ofm-backup.json').path)
  const snapshot = backupSnapshot(backup, receiptHash)
  verifySnapshot(root, snapshot)
  for (const file of snapshot.files) pendingInstallFile(root, file.path + '.ofm-old')
  const id = crypto.randomUUID()
  const record = {
    id, candidate: '.ofm-candidate-' + id + '.mjs', trial: '.ofm-trial-' + id + '.mjs',
    manifestHash: sha256(JSON.stringify(manifest)), rootHash: sha256(root), backup: path.relative(root, backup), receiptHash,
    targets: [...hashes.keys()], pid: process.pid,
  }
  const entry = Buffer.from('// OFM recovery ' + record.id + '\n' + recoveryRuntime + `
export const { name, version, inject, apply, ANNOUNCEMENT_VERSION, loadChannelPack,
  createApiRoutes, createPushHub, fromOpenAiMessages, buildStats } =
  await recoverBeforeImport(${JSON.stringify(record)})
`)
  return { entry, hash: sha256(entry), record, hashes, armed: false }
}

async function rollbackInstall(root, backupDir, recovery) {
  if (!recovery.armed) {
    // A locked entry prevented even the first swap. There is nothing to undo.
    verifySnapshot(root, backupSnapshot(fs.realpathSync(backupDir), recovery.record.receiptHash))
    return
  }
  restoreBackup(backupDir, root, recovery.record)
}
