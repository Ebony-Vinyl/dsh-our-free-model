import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { canSafelyHotReload, selfReload, watchPackage, collectPackageSnapshot, isWatchedSourceFile } from '../src/reload.js'
import { Context, Service } from '@deepseek-ai/cordis'

const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-reload-'))
let checks = 0
try {
  const directory = path.join(scratch, 'host-without-cache')
  fs.mkdirSync(directory)
  fs.writeFileSync(path.join(directory, 'package.json'), JSON.stringify({ type: 'module' }))
  const entry = pathToFileURL(path.join(directory, 'index.js')).href
  fs.writeFileSync(path.join(directory, 'index.js'), 'export const version = "1.0.0"; export function apply() {}\n')
  const previous = await import(entry)
  const fiber = { uid: 1, _config: {}, await: async () => {}, parent: { registry: { plugin: () => ({ ctx: { fiber: {} } }) } } }
  const cacheless = {
    fiber: { runtime: { callback: previous.apply } },
    registry: { get: () => ({ fibers: [fiber] }), delete() {} },
    loader: { import: async url => import(url), unwrapExports: value => value },
  }
  const packageUrl = pathToFileURL(`${directory}${path.sep}`).href
  assert.equal(canSafelyHotReload(cacheless.loader, packageUrl), false)
  const denied = await selfReload(cacheless, { logger: {}, packageUrl, entryUrl: entry })
  assert.equal(denied.ok, false)
  assert.equal(denied.restartRequired, true)
  assert.equal(denied.restored, true)
  console.log(`ok ${++checks} a host without package cache refuses reload before module resolution`)

  for (const identity of ['callback', 'namespace']) {
    const directory = path.join(scratch, identity)
    fs.mkdirSync(directory)
    fs.writeFileSync(path.join(directory, 'package.json'), '{"type":"module"}')
    const entry = pathToFileURL(path.join(directory, 'index.js')).href
    const dependency = path.join(directory, 'dependency.js')
    fs.writeFileSync(dependency, 'export const value = "old"\n')
    fs.writeFileSync(path.join(directory, 'lazy.js'), 'export const value = "old-lazy"\n')
    const source = version => `import { value } from './dependency.js'
export const version = '${version}'
export function apply() { return value }
export const lazy = () => import('./lazy.js')
`
    fs.writeFileSync(path.join(directory, 'index.js'), source('1.0.0'))
    const previous = { version: '1.0.0', apply: () => 'old', lazy: async () => ({ value: 'old-lazy' }) }
    let reloadVersion = '1.1.0'
    const callback = identity === 'callback' ? previous.apply : previous
    fs.writeFileSync(dependency, 'export const value = "new"\n')
    fs.writeFileSync(path.join(directory, 'lazy.js'), 'export const value = "new-lazy"\n')
    fs.writeFileSync(path.join(directory, 'index.js'), source('1.1.0'))
    let registered, disposals = 0
    const loadCache = new Map([[entry, { generation: 0 }]])
    const fiber = {
      uid: 1, _config: {}, await: async () => {},
      parent: { registry: { plugin(module) {
        registered = module
        return { ctx: { fiber: { await: async () => {} } } }
      } } },
    }
    if (identity === 'namespace') {
      const registry = fiber.parent.registry
      const register = registry.plugin
      registry.plugin = () => assert.fail('use must take precedence')
      registry.use = function (module, config) {
        assert.equal(this, registry)
        assert.equal(config, fiber.id == null ? fiber.rawConfig : fiber.entry.options.config)
        return register(module)
      }
      fiber.rawConfig = { mode: 'modern' }
      delete fiber.uid
      fiber.entry = { fiber: {}, options: { config: {} } }
    }
    const context = {
      fiber: { runtime: { callback } },
      registry: { get: () => ({ fibers: [fiber] }), delete() { disposals++ } },
      loader: {
        internal: { loadCache },
        unwrapExports: value => value,
        import: async () => {
          const sourceText = fs.readFileSync(path.join(directory, 'index.js'), 'utf8')
          const version = /export const version = '(.*?)'/.exec(sourceText)?.[1]
          const imported = {
            version,
            apply: () => fs.readFileSync(dependency, 'utf8').includes('newest') ? 'newest' : 'new',
            lazy: async () => ({ value: fs.readFileSync(path.join(directory, 'lazy.js'), 'utf8').includes('newest') ? 'newest-lazy' : 'new-lazy' }),
          }
          loadCache.set(entry, { generation: version })
          return imported
        },
      },
    }
    const result = await selfReload(context, {
      packageUrl: pathToFileURL(`${directory}${path.sep}`).href, entryUrl: entry,
      expectedVersion: '1.1.0', logger: {},
    })
    assert.equal(result.ok, true, result.error)
    assert.equal(disposals, 1)
    assert.equal(registered.version, '1.1.0')
    assert.equal(registered.apply(), 'new', 'dependencies must belong to the new generation')
    assert.equal((await registered.lazy()).value, 'new-lazy', 'lazy dependencies must also be fresh')
    console.log(`ok ${++checks} cache-hidden host reloads ${identity} identity and its static/lazy dependencies (#348)`)
    context.fiber.runtime.callback = identity === 'callback' ? registered.apply : registered
    if (identity === 'namespace') {
      fiber.id = 0
      fiber.uid = 1
      fiber.entry.fiber = { id: 0, uid: 2 }
    }
    reloadVersion = '1.2.0'
    fs.writeFileSync(dependency, 'export const value = "newest"\n')
    fs.writeFileSync(path.join(directory, 'index.js'), source('1.2.0'))
    const next = await selfReload(context, {
      packageUrl: pathToFileURL(`${directory}${path.sep}`).href, entryUrl: entry,
      expectedVersion: '1.2.0', logger: {},
    })
    assert.equal(next.ok, true, next.error)
    if (identity === 'namespace') assert.equal(fiber.entry.fiber.entry, fiber.entry)
    assert.equal(registered.version, '1.2.0')
    assert.equal(registered.apply(), 'newest')
    console.log(`ok ${++checks} repeated ${identity} reload never returns the original cached entry`)
  }

  // A host registry that explodes before the purge must come back as a
  // returned shape, not an escaped rejection: nothing has been touched yet,
  // so `restored: true` is the truth and the caller can simply retry. An
  // escaped rejection would instead read as "runtime state unknown" and
  // demand a manual recovery transaction for a nothing-burger.
  {
    const hostile = {
      fiber: { runtime: { callback: () => {} } },
      registry: { get: () => { throw new Error('host registry exploded') }, delete() {} },
      loader: { internal: {}, unwrapExports: value => value, import: async () => { throw new Error('must not be reached') } },
    }
    const result = await selfReload(hostile, { logger: {}, packageUrl, entryUrl: entry })
    assert.equal(result.ok, false)
    assert.equal(result.restored, true, result.error)
    assert.match(result.error, /old code still running/)
    console.log(`ok ${++checks} a registry failure before purging is a retryable result, not an escape`)
  }

  const root = new Context()
  try {
    class Llm extends Service {
      constructor(ctx) { super(ctx, 'llm') }
    }
    const use = (root.use ?? root.plugin).bind(root)
    await use(Llm)
    let current, starts = 0
    const original = { name: 'reload-fixture', inject: ['llm'], apply(ctx) {
      assert.ok(ctx.llm)
      current = ctx
      starts++
    } }
    await use(original)
    const replacement = { version: '2.0.0', inject: ['llm'], apply() { throw new Error('controlled startup failure') } }
    Object.defineProperty(current, 'loader', { value: {
      internal: { loadCache: new Map([[new URL('../index.js', import.meta.url).href, { source: 'reload fixture cache' }]]) },
      unwrapExports: value => value, import: async () => replacement,
    } })
    const restored = await selfReload(current, { logger: {}, expectedVersion: '2.0.0' })
    assert.equal(restored.ok, false)
    assert.equal(restored.restored, true, restored.error)
    assert.equal(starts, 2, 'rollback must re-run the old module with its declared injection')
    assert.ok(current.llm)
    console.log(`ok ${++checks} real Cordis startup rollback preserves module injection metadata`)
  } finally { await root.fiber.dispose() }

  {
    const { createApiRoutes } = await import('../index.js')
    const { callRoute } = await import('./lib/fake-kernel.mjs')
    let current = { enabled: true, autoReloadWatch: true, combos: [], aggregate: {}, forward: { lan: {} }, egress: {} }
    let syncCalls = 0
    const handler = createApiRoutes({
      settings: { get: () => current, update: patch => { current = { ...current, ...patch } }, flush() {}, writeFailed: false },
      update: { status: () => ({ hotReloadAvailable: true }) },
      syncWatcher: () => { syncCalls += 1 },
      syncForward: async () => {}, syncRelay: async () => {}, syncEgress: async () => {},
      forwardInfo: () => ({ running: false, port: 0, error: '', lan: {} }),
      egressInfo: () => ({}),
    })
    const result = await callRoute(handler, 'POST', '/api/our-free-model/settings', { autoReloadWatch: false })
    assert.equal(result.status, 200, JSON.stringify(result.json))
    assert.equal(current.autoReloadWatch, false)
    assert.equal(syncCalls, 1, 'saving autoReloadWatch must start/stop the watcher immediately')
    const unchanged = await callRoute(handler, 'POST', '/api/our-free-model/settings', { probeIntervalMinutes: 20 })
    assert.equal(unchanged.status, 200)
    assert.equal(syncCalls, 1, 'unrelated settings do not churn the watcher')
    console.log(`ok ${++checks} saving autoReloadWatch starts/stops the live watcher without a restart`)
  }
  {
    const { EventEmitter } = await import('node:events')
    const delay = ms => new Promise(resolve => setTimeout(resolve, ms))
    const dir = path.join(scratch, 'watch-fixture')
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'packages/local-hub/shared'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'packages/standalone/web'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'node_modules'), { recursive: true })
    fs.mkdirSync(path.join(dir, 'data'), { recursive: true })
    fs.writeFileSync(path.join(dir, 'package.json'), '{"type":"module"}\n')
    fs.writeFileSync(path.join(dir, 'index.js'), 'export const x = 1\n')
    fs.writeFileSync(path.join(dir, 'client.js'), 'export const ui = 1\n')
    fs.writeFileSync(path.join(dir, 'src/app.mjs'), 'export const y = 1\n')
    fs.writeFileSync(path.join(dir, 'packages/local-hub/shared/plugin-studio.mjs'), 'export const ui = 1\n')
    fs.writeFileSync(path.join(dir, 'packages/standalone/web/studio.css'), 'body {}\n')
    fs.writeFileSync(path.join(dir, 'node_modules/dep.js'), 'export const dep = 1\n')
    fs.writeFileSync(path.join(dir, 'data/stats.json'), '{}\n')
    assert.equal(isWatchedSourceFile(dir, 'index.js'), true)
    assert.equal(isWatchedSourceFile(dir, 'client.js'), true)
    assert.equal(isWatchedSourceFile(dir, 'src/app.mjs'), true)
    assert.equal(isWatchedSourceFile(dir, 'packages/standalone/release-notes.mjs'), true)
    assert.equal(isWatchedSourceFile(dir, 'packages/plugin-sdk/src/index.mjs'), true)
    assert.equal(isWatchedSourceFile(dir, 'packages/standalone/frontend/app.tsx'), false)
    assert.equal(isWatchedSourceFile(dir, 'packages/desktop/service-host.mjs'), false)
    assert.equal(isWatchedSourceFile(dir, 'src/app.tmp'), false)
    assert.equal(isWatchedSourceFile(dir, 'src/.hidden.js'), false)
    assert.equal(isWatchedSourceFile(dir, 'node_modules/dep.js'), false)
    assert.equal(isWatchedSourceFile(dir, 'data/stats.json'), false)
    const snapshot = collectPackageSnapshot(dir)
    assert.ok(snapshot.includes(path.join('src', 'app.mjs')))
    assert.ok(snapshot.includes(path.join('packages', 'local-hub', 'shared', 'plugin-studio.mjs')))
    assert.ok(snapshot.includes(path.join('packages', 'standalone', 'web', 'studio.css')))
    const emitter = new EventEmitter()
    let closed = false
    const fakeFs = {
      lstatSync: fs.lstatSync, readdirSync: fs.readdirSync,
      watch() { emitter.close = () => { closed = true }; return emitter },
    }
    let changes = 0
    const stop = watchPackage(dir, { debounceMs: 25, logger: {}, fsApi: fakeFs, onChange: () => { changes += 1 } })
    emitter.emit('change', 'change', 'src/app.mjs') // phantom: no bytes changed
    await delay(90)
    assert.equal(changes, 0, 'a change event without a source snapshot change must not reload')
    fs.writeFileSync(path.join(dir, 'node_modules/dep.js'), 'export const dep = 2\n')
    emitter.emit('change', 'rename', 'node_modules/dep.js')
    await delay(90)
    assert.equal(changes, 0, 'dependency noise must not reload')
    fs.writeFileSync(path.join(dir, 'src/app.mjs'), 'export const y = 22\n')
    emitter.emit('change', 'rename', 'src/app.mjs')
    await delay(130)
    assert.equal(changes, 1, 'a rename-saved source edit must reload')
    fs.writeFileSync(path.join(dir, 'client.js'), 'export const ui = 22\n')
    emitter.emit('change', 'change', 'client.js')
    await delay(130)
    assert.equal(changes, 2, 'an in-place edit must reload')
    fs.writeFileSync(path.join(dir, 'src/app.mjs'), 'export const y = 333\n')
    emitter.emit('change', 'rename', null)
    await delay(130)
    assert.equal(changes, 3, 'a null-filename rename still compares the snapshot')
    stop()
    assert.equal(closed, true)
    fs.writeFileSync(path.join(dir, 'src/app.mjs'), 'export const y = 4444\n')
    emitter.emit('change', 'change', 'src/app.mjs')
    await delay(90)
    assert.equal(changes, 3, 'stopped watcher never fires')
    console.log(`ok ${++checks} watcher ignores phantom/dependency noise and reacts to real rename/change edits`)
  }
} finally {
  fs.rmSync(scratch, { recursive: true, force: true })
}
console.log(`${checks}/${checks} reload regressions passed`)
