/**
 * Self hot-reload: replace the running plugin with the code now on disk,
 * without restarting the application.
 *
 * The kernel's HMR service reloads plugins by watching files; it deliberately
 * ships with module watching off, and it has no "reload this plugin now" API.
 * Its `partialReload` does, however, define the correct sequence, and this
 * module mirrors it step for step against the same primitives:
 *
 * 1. snapshot the fibers of the current runtime and their configs;
 * 2. back the package's entries out of Node's ESM `loadCache` (via
 *    `Map.prototype` methods — Node 24's LoadCache subclass only clears a type
 *    slot on `.delete`) and out of the CJS `require.cache`;
 * 3. re-import the entry file through the loader so the new sources evaluate;
 * 4. dispose the old fibers, re-register the replacement under the same config,
 *    and re-attach the loader entry so config writes and volatile updates keep
 *    landing on the live fiber;
 * 5. on any failure, restore the caches and the old registration — the swap
 *    reports whether the previous runtime could be restored. A restoration
 *    failure remains an explicit failure rather than an availability promise.
 *
 * The reload runs from a plain timer, outside the fiber being disposed, so the
 * disposal of the caller's own effects cannot cancel the swap mid-way.
 *
 * @module src/reload.js
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRequire } from 'node:module'

let inFlight = null

/** Whether a reload is currently running; guards against overlapping swaps. */
export function isReloading() {
  return inFlight !== null
}

/** Directory of the installed package, as a `file://` URL with a trailing slash. */
export function packageUrlOf(entryModuleUrl) {
  return new URL('../', entryModuleUrl).href
}

/** Entry file (`index.js`) of the package, as an absolute `file://` URL. */
export function entryUrlOf(entryModuleUrl) {
  return new URL('../index.js', entryModuleUrl).href
}

/** Every loadCache key that lives inside the package. Key comparison tolerates
 *  case and percent-encoding drift between Node's resolver and `new URL`. */
export function packageCacheKeys(loadCache, packageUrl) {
  const base = decodeURIComponent(packageUrl).replace(/\/+$/, '').toLowerCase() + '/'
  const keys = []
  for (const key of loadCache.keys()) {
    if (typeof key !== 'string') continue
    let normalized
    try { normalized = decodeURIComponent(key).toLowerCase() } catch { normalized = key.toLowerCase() }
    if (normalized.startsWith(base)) keys.push(key)
  }
  return keys
}

// A scoped Cordis context throws on direct access to undeclared services.
// Embedded hosts may instead supply the loader as an own data property.
export function hostLoader(ctx) {
  return ctx.get?.('loader') ?? Object.getOwnPropertyDescriptor(ctx, 'loader')?.value
}

/**
 * A host is considered reload-capable only when it exposes entries for this
 * package in the cache that `purgeCaches` can safely back up and restore.
 * Guessing via a query-string import bypasses some hosts' module resolvers.
 */
export function canSafelyHotReload(loader, packageUrl = packageUrlOf(import.meta.url)) {
  if (typeof loader?.import !== 'function' || typeof loader?.unwrapExports !== 'function') return false
  const cache = loader?.internal?.loadCache
  return cache !== null && cache !== undefined && typeof cache.keys === 'function'
    && typeof cache.get === 'function' && typeof cache.delete === 'function'
    && packageCacheKeys(cache, packageUrl).length > 0
}

/**
 * Back up and remove the package's modules from both module caches.
 *
 * The loadCache is accessed duck-typed on purpose: Node 24.12+ replaced the
 * Map subclass with its own structure, so `instanceof Map` is false on newer
 * runtimes even though `keys/get/delete` still behave like a map. Where the
 * cache really is a Map, `Map.prototype` methods are used directly (Node 24's
 * original LoadCache.delete only cleared a type slot); otherwise the object's
 * own methods are used.
 *
 * @returns {{esm: Map<string, unknown>, cjs: Map<string, object>}}
 */
export function purgeCaches(internal, packageUrl) {
  const backup = { esm: new Map(), cjs: new Map() }
  const cache = internal?.loadCache
  if (cache !== null && cache !== undefined && typeof cache.keys === 'function'
    && typeof cache.get === 'function' && typeof cache.delete === 'function') {
    const read = key => {
      try { return Map.prototype.get.call(cache, key) } catch { try { return cache.get(key) } catch { return undefined } }
    }
    const drop = key => {
      try { Map.prototype.delete.call(cache, key); return } catch { /* not a real Map — fall through */ }
      try { cache.delete(key) } catch { /* best effort */ }
    }
    for (const key of packageCacheKeys(cache, packageUrl)) {
      backup.esm.set(key, read(key))
      drop(key)
    }
  }
  const require = createRequire(import.meta.url)
  for (const key of backup.esm.keys()) {
    try {
      const filePath = fileURLToPath(key)
      if (require.cache[filePath] !== undefined) {
        backup.cjs.set(filePath, require.cache[filePath])
        delete require.cache[filePath]
      }
    } catch {
      // non-file: URL — nothing to purge on the CJS side
    }
  }
  return backup
}

/** Put a purge's backup back (rollback path). */
export function restoreCaches(internal, backup) {
  const cache = internal?.loadCache
  for (const [key, job] of backup.esm) {
    try { Map.prototype.set.call(cache, key, job) } catch { try { cache.set(key, job) } catch { /* best effort */ } }
  }
  const require = createRequire(import.meta.url)
  for (const [filePath, module] of backup.cjs) require.cache[filePath] = module
}

/**
 * Reload the calling plugin instance in place.
 *
 * @param {object} ctx - the context `apply` received
 * @param {{logger?: object, packageUrl?: string, entryUrl?: string, expectedVersion?: string}} [options]
 * @returns {Promise<{ok: true, version: string, fibers: number} | {ok: false, error: string, restored: boolean, restartRequired?: boolean}>}
 */
export function selfReload(ctx, options = {}) {
  if (inFlight !== null) return inFlight
  inFlight = (async () => {
    const logger = options.logger ?? console
    const packageUrl = options.packageUrl ?? packageUrlOf(import.meta.url)
    const entryUrl = options.entryUrl ?? entryUrlOf(import.meta.url)
    const loader = hostLoader(ctx)
    const registry = ctx.registry
    if (loader === undefined || registry === undefined) {
      return { ok: false, error: 'no loader/registry on this context', restored: false }
    }

    // The plugin identity is the exports object the registry keyed the runtime by.
    const previous = ctx.fiber?.runtime?.callback
    if (previous === undefined || previous === null) {
      return { ok: false, error: 'no runtime to reload (plugin was not registered the ordinary way)', restored: false }
    }
    let fibers
    try {
      const runtime = registry.get(previous)
      fibers = [...(runtime?.fibers ?? [])].map(fiber => {
        const id = fiber.id ?? fiber.uid
        const owner = fiber.entry?.fiber
        const entry = id != null && (owner?.id ?? owner?.uid) === id ? fiber.entry : undefined
        const plugin = typeof previous === 'function'
          ? { apply: previous, inject: { ...fiber.inject }, Config: runtime.Config, name: runtime.name }
          : previous
        return { fiber, entry, plugin, config: entry === undefined ? (fiber.rawConfig ?? fiber._config) : entry.options.config }
      })
    } catch (error) {
      // Nothing has been touched yet — the caches are purged below — so the
      // old code is still running and a plain retry is safe. This must stay a
      // returned shape rather than an escaped rejection: the caller treats a
      // result without `restored` as "runtime state unknown" and demands a
      // manual recovery, which would be pure overkill here.
      return { ok: false, error: `reloading did not start, old code still running (${error?.message ?? error})`, restored: true }
    }
    if (fibers.length === 0) {
      return { ok: false, error: 'runtime has no live fibers', restored: false }
    }

    const register = (registry, plugin, config) => typeof registry.use === 'function'
      ? registry.use(plugin, config)
      : registry.plugin(plugin, config)
    const internal = loader.internal
    const backup = purgeCaches(internal, packageUrl)
    if (backup.esm.size === 0) {
      logger.warn?.('our-free-model: host module cache is unavailable; hot reload requires a host restart')
      return { ok: false, error: 'safe hot reload is unavailable in this host; restart the host to load installed files', restored: true, restartRequired: true }
    }
    logger.info?.(`our-free-model: hot reload purging ${backup.esm.size} cached module(s)`)

    const importFresh = async url => loader.unwrapExports(await loader.import(url, () => []))
    let replacement
    try {
      replacement = await importFresh(entryUrl)
      if (replacement === undefined || typeof replacement.apply !== 'function') {
        throw new Error('reloaded module does not export apply()')
      }
      if (replacement === previous || replacement.apply === previous
        || (typeof previous.apply === 'function' && replacement.apply === previous.apply)) {
        restoreCaches(internal, backup)
        return { ok: false, error: 'the host returned the cached plugin after cache clearing; restart the host to load installed files', restored: true, restartRequired: true }
      }
      if (options.expectedVersion !== undefined && replacement.version !== options.expectedVersion) {
        throw new Error(`activation version mismatch: expected ${options.expectedVersion}, got ${String(replacement.version ?? '(missing)')}`)
      }
    } catch (error) {
      restoreCaches(internal, backup)
      return { ok: false, error: `re-import failed, old code still running (${error?.message ?? error})`, restored: true }
    }
    globalThis[Symbol.for('our-free-model.last-reload')] = { at: Date.now(), purged: backup.esm.size }

    try {
      registry.delete(previous)
      await Promise.all(fibers.map(({ fiber }) => fiber.await()))
    } catch (error) {
      // Old fibers are gone regardless; the new registration below is still the
      // right move — the error is logged, not propagated, to not skip it.
      logger.warn?.(`our-free-model: hot reload dispose reported ${error?.message ?? error}`)
    }

    try {
      const created = []
      for (const { fiber, entry, config } of fibers) {
        const registered = register(fiber.parent.registry, replacement, config)
        const fresh = registered.ctx.fiber
        if (entry !== undefined) {
          fresh.entry = entry
          entry.fiber = fresh
        }
        created.push(fresh)
      }
      await Promise.all(created.map(fiber => fiber.await()))
      logger.info?.(`our-free-model: hot reload complete, ${created.length} fiber(s) re-registered`)
      return { ok: true, version: String(replacement.version ?? ''), fibers: created.length }
    } catch (error) {
      // The replacement failed to start. Put the old code back both on disk
      // (caller's job, via the updater's backup) and in the registry.
      restoreCaches(internal, backup)
      try {
        registry.delete(replacement)
      } catch { /* may never have started */ }
      try {
        const restored = []
        for (const { fiber, entry, plugin, config } of fibers) {
          const registered = register(fiber.parent.registry, plugin, config)
          const fresh = registered.ctx.fiber
          if (entry !== undefined) {
            fresh.entry = entry
            entry.fiber = fresh
          }
          restored.push(fresh)
        }
        await Promise.all(restored.map(fiber => fiber.await()))
        return { ok: false, error: `new code failed to start, previous version restored (${error?.message ?? error})`, restored: true }
      } catch (restoreError) {
        return {
          ok: false,
          error: `new code failed to start (${error?.message ?? error}); runtime restore failed too (${restoreError?.message ?? restoreError})`,
          restored: false,
        }
      }
    }
  })()
  return inFlight.finally(() => { inFlight = null })
}

/** Directories and file suffixes that never represent plugin runtime source changes. */
const WATCH_IGNORED_DIRS = new Set([
  '.git', 'node_modules', '.ofm-work', '.verify', '.ofm-task-data',
  'logs', 'log', 'tmp', 'temp', '.cache', 'cache', 'caches',
  'our-free-model', 'ofm-data', 'data',
])
const WATCH_SOURCE_DIRS = new Set([
  'src', 'vendor', 'adapter', 'config', 'contracts', 'catalog', 'locale',
  // Modules loaded by the DSH entry and the embedded Plugin Studio.
  'packages/local-hub', 'packages/plugin-sdk', 'packages/standalone',
])
const WATCH_ROOT_FILES = new Set(['index.js', 'client.js', 'package.json'])
const WATCH_EXTENSIONS = new Set([
  '.js', '.mjs', '.cjs', '.ts', '.tsx', '.mts', '.cts',
  '.json', '.wasm', '.gz', '.txt', '.md', '.css', '.html',
])

/**
 * Whether an absolute path inside `packageDir` is a runtime source file worth reloading for.
 * Ignores node_modules, .git, runtime data directories, logs, editor swap files and .tmp files.
 */
export function isWatchedSourceFile(packageDir, candidatePath) {
  if (typeof candidatePath !== 'string' || candidatePath === '') return false
  const relative = path.relative(packageDir, path.resolve(packageDir, candidatePath))
  if (relative === '' || relative.startsWith('..') || path.isAbsolute(relative)) return false
  const segments = relative.split(path.sep)
  const name = segments[segments.length - 1]
  for (const dir of segments.slice(0, -1)) {
    const lower = dir.toLowerCase()
    if (WATCH_IGNORED_DIRS.has(lower)) return false
    if (dir.startsWith('.')) return false
  }
  if (name.startsWith('.') || /\.tmp$/i.test(name) || name.includes('.tmp-') || /\.build-\d+$/i.test(name)) return false
  if (/\.(log|pid|lock)$/i.test(name) || /\.(jsonl|ndjson)$/i.test(name)) return false
  if (segments.length === 1) return WATCH_ROOT_FILES.has(name.toLowerCase())
  const sourceDir = segments[0] === 'packages' ? segments.slice(0, 2).join('/') : segments[0]
  if (!WATCH_SOURCE_DIRS.has(sourceDir)) return false
  if (sourceDir === 'packages/standalone' && segments.length > 3 && segments[2] !== 'web') return false
  const dot = name.lastIndexOf('.')
  const ext = dot === -1 ? '' : name.slice(dot).toLowerCase()
  return WATCH_EXTENSIONS.has(ext)
}

/**
 * Collect a deterministic snapshot (`mtimeMs:size`) of watched runtime source files.
 * Uses `statSync` only (never reads file bodies — vendor alone has ~170 MB of assets).
 * Missing or mid-write files are skipped so transient ENOENT never throws.
 */
export function collectPackageSnapshot(packageDir, fsApi = fs) {
  const entries = []
  const visit = current => {
    let stats
    try { stats = fsApi.lstatSync(current) } catch { return }
    if (stats.isSymbolicLink()) return
    if (stats.isDirectory()) {
      const name = path.basename(current)
      if (current !== packageDir && (WATCH_IGNORED_DIRS.has(name.toLowerCase()) || name.startsWith('.'))) return
      let children = []
      try { children = fsApi.readdirSync(current) } catch { return }
      for (const child of children) visit(path.join(current, child))
      return
    }
    if (!stats.isFile() || !isWatchedSourceFile(packageDir, current)) return
    entries.push(`${path.relative(packageDir, current)}:${stats.mtimeMs}:${stats.size}`)
  }
  for (const rootFile of WATCH_ROOT_FILES) visit(path.join(packageDir, rootFile))
  for (const dirName of WATCH_SOURCE_DIRS) visit(path.join(packageDir, dirName))
  entries.sort()
  return entries.join('|')
}

/**
 * Watch the package directory and invoke `onChange` only when runtime source files
 * actually change.
 *
 * Both `change` and `rename` events are observed (editors commonly save via atomic
 * rename, and Windows reports `rename` with a null filename on directory changes).
 * Events are debounced; when the debounce expires we compare the current source
 * snapshot with the last seen one and only call `onChange` if the snapshot changed.
 * This filters out duplicate/phantom `change` notifications, `.tmp` / log writes,
 * and `node_modules` / `.git` noise. The initial snapshot is taken synchronously
 * before returning.
 *
 * Off by default; a production install does not rewrite its own files, and the
 * settings page exposes an explicit reload button.
 *
 * @returns {() => void} stop function
 */
export function watchPackage(packageDir, { onChange, logger = console, debounceMs = 600, fsApi = fs } = {}) {
  const resolvedDir = path.resolve(packageDir)
  let timer
  let paused = false
  let watcher
  let lastSnapshot = collectPackageSnapshot(resolvedDir, fsApi)
  const emitIfSourceChanged = () => {
    timer = undefined
    if (paused) return
    const nextSnapshot = collectPackageSnapshot(resolvedDir, fsApi)
    if (nextSnapshot === lastSnapshot) return
    lastSnapshot = nextSnapshot
    onChange?.()
  }
  const schedule = (eventType, filename) => {
    if (paused) return
    if (eventType !== undefined && eventType !== 'change' && eventType !== 'rename') return
    if (typeof filename === 'string' && filename !== '' && !isWatchedSourceFile(resolvedDir, filename)) return
    clearTimeout(timer)
    timer = setTimeout(emitIfSourceChanged, debounceMs)
    timer.unref?.()
  }
  try {
    watcher = fsApi.watch(resolvedDir, { recursive: true })
  } catch (error) {
    logger.warn?.(`our-free-model: could not watch ${packageDir} (${error?.message ?? error})`)
    return () => {}
  }
  // FSWatcher reports both edits and renames as 'change' events with
  // (eventType, filename). A missing filename still requires a snapshot.
  watcher.on('change', schedule)
  watcher.on('error', error => {
    if (!paused) logger.warn?.(`our-free-model: watcher error (${error?.message ?? error})`)
  })
  return () => {
    if (paused) return
    paused = true
    clearTimeout(timer)
    timer = undefined
    try { watcher.removeListener?.('change', schedule) } catch { /* best effort */ }
    try { watcher.close() } catch { /* already closed */ }
  }
}
