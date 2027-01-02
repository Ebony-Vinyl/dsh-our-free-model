import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'
import { createRequire } from 'node:module'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { checkClientBuild } from './build-client.mjs'
import { standaloneSharedUi } from './lib/standalone-shared-ui.mjs'

const source = checkClientBuild().bytes.toString('utf8')
const channelsSource = fs.readFileSync(new URL('../packages/standalone/frontend/channels.mjs', import.meta.url), 'utf8')
const eacModelsSource = fs.readFileSync(new URL('../packages/standalone/frontend/eac-models.ts', import.meta.url), 'utf8')
const require = createRequire(new URL('../packages/standalone/package.json', import.meta.url))
/* This exercises the standalone frontend's TSX through esbuild, so it needs that
   package's dependencies. The offline CI job installs the root ones only; skip
   there instead of reporting a bundler resolution error as a product failure. */
try { require.resolve('react') } catch {
  console.log('skip pool-controller: packages/standalone dependencies are not installed')
  process.exit(0)
}
const { build, transformSync } = require('esbuild')
const adapter = standaloneSharedUi()
const baseline = process.argv.includes('--baseline')
const plain = value => JSON.parse(JSON.stringify(value))
const settle = async () => { for (let turn = 0; turn < 12; turn++) await Promise.resolve() }
const deferred = () => {
  let resolve, reject
  const promise = new Promise((done, fail) => { resolve = done; reject = fail })
  return { promise, resolve, reject }
}

function clock() {
  const pending = new Map(), cleared = []
  let next = 0
  return {
    pending, cleared,
    setInterval(callback, delay) { const handle = next++; pending.set(handle, { callback, delay }); return handle },
    clearInterval(handle) { cleared.push(handle); pending.delete(handle) },
    tick() { for (const { callback } of pending.values()) callback() },
  }
}

function hooks() {
  let cursor = 0
  const cells = [], effects = [], writes = []
  const react = {
    createElement: (type, props, ...children) => ({ type, props: { ...(props ?? {}), children }, children }),
    Fragment: 'fragment',
    useState(initial) {
      const index = cursor++
      if (!(index in cells)) cells[index] = typeof initial === 'function' ? initial() : initial
      return [cells[index], value => {
        cells[index] = typeof value === 'function' ? value(cells[index]) : value
        writes.push(cells[index])
      }]
    },
    useEffect(effect) { effects.push(effect) },
    useRef: value => ({ current: value }), useCallback: callback => callback, useMemo: callback => callback(),
  }
  return { react, effects, writes, render(callback, props) { cursor = 0; effects.length = 0; return callback(props) } }
}

function loadModule(text, imports = {}, globals = {}, loader = 'js') {
  assert.equal(typeof text, 'string')
  const module = { exports: {} }
  const { code } = transformSync(text, { loader, format: 'cjs', target: 'es2022' })
  vm.runInNewContext(code, {
    module, exports: module.exports,
    require(name) {
      assert.ok(Object.hasOwn(imports, name), `unexpected import ${name}`)
      return imports[name]
    },
    ...globals,
  })
  return module.exports
}

function host(kind, read) {
  const timer = clock(), hook = hooks(), calls = [], timeouts = [], cleanups = []
  const boundary = ({ children }) => { const child = Array.isArray(children) ? children[0] : children; return hook.render(child.type, child.props) }
  const globals = {
    URL, AbortController, AbortSignal,
    document: { baseURI: 'https://fixture.invalid/proxy/', getElementById: () => ({}) },
    fetch: (...parameters) => { calls.push(parameters); return read() },
    setInterval: timer.setInterval, clearInterval: timer.clearInterval,
    setTimeout: (_callback, delay) => { timeouts.push(delay); return 1 }, clearTimeout() {},
  }
  let mount, unmount
  if (kind === 'plugin') {
    let record
    vm.runInNewContext(source.replace('exports.__test = {', 'exports.__test = { usePool,'), {
      ...globals, window: { __ModuleLoader__: { load: value => { record = value } } },
    })
    const api = record.factory(() => hook.react)
    mount = () => {
      assert.deepEqual(plain(hook.render(api.__test.usePool)), { poolError: '' })
      cleanups.push(hook.effects[0]())
    }
    unmount = () => { for (const dispose of cleanups.splice(0)) dispose() }
  } else {
    const { shared } = loadModule(adapter.load('\0ofm-shared-client'), { react: hook.react }, globals)
    const translate = Object.assign(key => key, { format: key => key })
    const api = loadModule(channelsSource, {
      react: hook.react,
      'react-dom/client': { createRoot: () => ({
        render(node) {
          hook.render(node.type, node.props)
          for (const effect of hook.effects) {
            const dispose = effect()
            if (typeof dispose === 'function') cleanups.push(dispose)
          }
        },
        unmount() { for (const dispose of cleanups.splice(0)) dispose() },
      }) },
      'ofm-shared-client': { shared: { ...shared, useEacLogin: () => ({ refresh() {} }) } },
      './components/channel-browser': {},
      './eac-models': loadModule(eacModelsSource, {}, globals, 'ts'),
      './components/channel-error-boundary': { ChannelErrorBoundary: boundary, C: boundary, a: boundary, default: boundary },
      './i18n.mjs': { bindT: () => translate, getLocale: () => 'zh', numLocale: () => 'zh-CN', providerText: row => row.id },
      './format.mjs': { formatCompact: value => String(value) },
      './management-transport': { managementTransport: async () => ({}) },
      'ofm-shared-styles.css': {},
    }, globals)
    mount = () => api.show('eac', {})
    unmount = () => api.hide()
  }
  return { timer, hook, calls, timeouts, mount, unmount }
}

for (const kind of ['plugin', 'standalone']) {
  test(`${kind}: immediate read, 30-second polling, fixed error code and recovery`, async () => {
    const replies = [
      { ok: true, text: async () => '{"pool":0,"inflight":0}' },
      { ok: false, text: async () => '{"error":"gateway (POOL_DOWN)"}' },
      { ok: true, text: async () => '{"pool":200}' },
    ]
    const view = host(kind, () => Promise.resolve(replies.shift()))
    assert.equal(view.calls.length, 0)
    view.mount()
    assert.equal(view.calls.length, 1)
    assert.equal(view.calls[0][0], kind === 'plugin' ? '/proxy/api/our-free-model/pool' : '/api/management/eac/pool')
    assert.deepEqual(view.timeouts, [25_000])
    assert.equal([...view.timer.pending.values()][0].delay, 30_000)
    await settle()
    assert.deepEqual(plain(view.hook.writes.slice(-2)), [{ pool: 0, inflight: 0 }, ''])
    view.timer.tick(); await settle()
    assert.deepEqual(plain(view.hook.writes.slice(-2)), [null, 'POOL_DOWN'])
    view.timer.tick(); await settle()
    assert.deepEqual(plain(view.hook.writes.slice(-2)), [{ pool: 200 }, ''])
    assert.deepEqual(view.timeouts, [25_000, 25_000, 25_000])
    view.unmount()
    assert.deepEqual(view.timer.cleared, [0])
  })

  for (const outcome of ['success', 'failure']) test(`${kind}: cleanup suppresses late ${outcome} and queued ticks`, async () => {
    const request = deferred(), view = host(kind, () => request.promise)
    view.mount()
    const queued = [...view.timer.pending.values()][0].callback
    view.unmount()
    if (!baseline) queued()
    if (outcome === 'success') request.resolve({ ok: true, text: async () => '{"pool":100}' })
    else request.reject(new Error('late (POOL_DOWN)'))
    await settle()
    assert.equal(view.calls.length, 1)
    assert.deepEqual(view.hook.writes, [])
    assert.equal(view.timer.pending.size, 0)
    assert.equal(view.calls[0][1].signal.aborted, false)
  })
}

if (!baseline) {
  const fragment = fs.readFileSync(new URL('../client/src/features/pool-controller.js', import.meta.url), 'utf8')
  const createPoolController = vm.runInNewContext(`${fragment}\ncreatePoolController`)
  const fixture = (readPool = () => Promise.resolve({ pool: 100 })) => {
    const timer = clock(), published = [], reads = []
    const controller = createPoolController({
      readPool: (...parameters) => { reads.push(parameters); return readPool() },
      publish: snapshot => published.push(plain(snapshot)),
      setInterval: timer.setInterval, clearInterval: timer.clearInterval,
    })
    return { controller, timer, published, reads }
  }

  test('controller starts immediately, polls every 30 seconds and starts only once', async () => {
    const view = fixture(() => Promise.resolve({ pool: 0, inflight: 0 }))
    assert.deepEqual(view.reads, [])
    assert.equal(view.timer.pending.size, 0)
    view.controller.start(); view.controller.start()
    assert.deepEqual(view.reads, [[]])
    assert.equal(view.timer.pending.size, 1)
    assert.equal([...view.timer.pending.values()][0].delay, 30_000)
    await settle()
    assert.deepEqual(view.published, [{ pool: { pool: 0, inflight: 0 }, poolError: '' }])
    view.timer.tick(); await settle()
    assert.equal(view.reads.length, 2)
    view.controller.dispose(); view.controller.dispose()
    assert.deepEqual(view.timer.cleared, [0])
  })

  test('missing or null pool becomes unavailable; successful reads clear errors', async () => {
    const replies = [() => { throw new Error('gateway (POOL_DOWN)') }, ...[undefined, null, {}, { pool: null }].map(value => () => value)]
    const view = fixture(() => replies.shift()())
    view.controller.start(); await settle()
    assert.deepEqual(view.published.pop(), { pool: null, poolError: 'POOL_DOWN' })
    for (let index = 0; index < 4; index++) {
      view.timer.tick(); await settle()
      assert.deepEqual(view.published.pop(), { pool: null, poolError: '' })
    }
    view.controller.dispose()
  })

  test('failure extracts only the final parenthesized code, replaces stale data and recovers', async () => {
    const replies = [
      () => ({ pool: 100 }),
      () => { throw new Error('gateway (earlier) unavailable (POOL_DOWN)  ') },
      () => { throw new Error('gateway (NOT_A_SUFFIX) more text') },
      () => { throw undefined },
      () => ({ pool: 200 }),
    ]
    const view = fixture(() => replies.shift()())
    view.controller.start(); await settle()
    assert.deepEqual(view.published.pop(), { pool: { pool: 100 }, poolError: '' })
    for (const poolError of ['POOL_DOWN', '', '']) {
      view.timer.tick(); await settle()
      assert.deepEqual(view.published.pop(), { pool: null, poolError })
    }
    view.timer.tick(); await settle()
    assert.deepEqual(view.published.pop(), { pool: { pool: 200 }, poolError: '' })
    view.controller.dispose()
  })

  test('dispose before start permanently ends that controller lifetime', () => {
    const view = fixture()
    view.controller.dispose(); view.controller.start(); view.controller.dispose()
    assert.equal(view.reads.length, 0)
    assert.equal(view.timer.pending.size, 0)
    assert.deepEqual(view.timer.cleared, [])
  })

  for (const outcome of ['success', 'failure']) test(`dispose suppresses late ${outcome} and queued callbacks without aborting the read`, async () => {
    const request = deferred(), view = fixture(() => request.promise)
    view.controller.start()
    const queued = [...view.timer.pending.values()][0].callback
    view.controller.dispose(); view.controller.start(); queued()
    assert.equal(view.timer.pending.size, 0)
    assert.deepEqual(view.reads, [[]])
    if (outcome === 'success') request.resolve({ pool: 100 })
    else request.reject(new Error('late (POOL_DOWN)'))
    await settle()
    assert.deepEqual(view.published, [])
  })

  test('a fresh lifetime cannot receive an earlier disposed controller response', async () => {
    const request = deferred(), older = fixture(() => request.promise), fresh = fixture()
    older.controller.start(); older.controller.dispose(); fresh.controller.start()
    await settle()
    request.resolve({ pool: 999 }); await settle()
    assert.deepEqual(older.published, [])
    assert.deepEqual(fresh.published, [{ pool: { pool: 100 }, poolError: '' }])
    fresh.controller.dispose()
  })

  test('the factory is self-contained and standalone consumes the sole shared pool hook', async () => {
    const { shared } = loadModule(adapter.load('\0ofm-shared-client'), { react: {} })
    assert.equal(typeof shared.createPoolController, 'function')
    const isolatedFactory = vm.runInNewContext(`(${shared.createPoolController.toString()})`)
    const timer = clock(), published = []
    const controller = isolatedFactory({
      readPool: () => ({ pool: 0 }), publish: snapshot => published.push(plain(snapshot)),
      setInterval: timer.setInterval, clearInterval: timer.clearInterval,
    })
    controller.start(); await settle(); controller.dispose()
    assert.deepEqual(published, [{ pool: { pool: 0 }, poolError: '' }])
    assert.match(shared.usePool.toString(), /createPoolController\(/)
    assert.doesNotMatch(shared.usePool.toString(), /let alive|const load|setInterval\(/)
    assert.doesNotMatch(channelsSource, /function usePool\(/)
    assert.match(channelsSource, /\{ pool \} = usePool\(\)/)
    assert.equal(source.match(/function createPoolController\(/g)?.length, 1)
  })

  test('standalone channel entry bundles the shared controller through the real adapter in memory', async () => {
    const result = await build({
      entryPoints: [fileURLToPath(new URL('../packages/standalone/frontend/channels.mjs', import.meta.url))],
      bundle: true, write: false, format: 'esm', platform: 'browser', metafile: true, logLevel: 'silent',
      loader: { '.css': 'empty' },
      external: ['ofm-shared-styles.css'],
      plugins: [{
        name: 'shared-ui-fixture',
        setup(builder) {
          builder.onResolve({ filter: /^ofm-(?:shared-client|provider-list)$/ }, ({ path }) => ({
            path: adapter.resolveId(path), namespace: 'shared-ui-fixture',
          }))
          builder.onLoad({ filter: /.*/, namespace: 'shared-ui-fixture' }, ({ path }) => ({
            contents: adapter.load(path),
            resolveDir: fileURLToPath(new URL('../packages/standalone/frontend/', import.meta.url)),
          }))
        },
      }],
    })
    assert.ok(Object.keys(result.metafile.inputs).some(name => name.endsWith('\0ofm-shared-client')))
    assert.equal(result.outputFiles.length, 1)
    assert.match(result.outputFiles[0].text, /function createPoolController\(/)
    assert.ok(Object.values(result.metafile.outputs).every(output => output.imports.every(entry => entry.path !== 'ofm-shared-client')))
  })
}
