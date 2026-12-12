import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  .replace('exports.__test = {', 'exports.__test = { OptionalWorkbenchPanel, useAsync,')
const tick = () => new Promise(resolve => setImmediate(resolve))
const nodes = tree => Array.isArray(tree) ? tree.flatMap(nodes)
  : tree && typeof tree === 'object' ? [tree, ...nodes(tree.children)] : []
const text = tree => Array.isArray(tree) ? tree.map(text).join('')
  : tree && typeof tree === 'object' ? text(tree.children) : String(tree ?? '')
const alert = tree => nodes(tree).find(node => node.props.role === 'alert')
const deferred = () => {
  let resolve, reject
  const promise = new Promise((yes, no) => { resolve = yes; reject = no })
  return { promise, resolve, reject }
}

function mount(fetch = () => { throw new Error('unexpected fetch') }) {
  const cells = [], effects = [], cleanups = new Map(), setups = new Map()
  let cursor = 0, record, mounted = true, writesAfterUnmount = 0, storageWrites = 0
  const changed = (old, deps) => !old || !deps || deps.length !== old.deps.length
    || deps.some((value, index) => !Object.is(value, old.deps[index]))
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    Fragment: 'fragment',
    useState(initial) {
      const index = cursor++
      if (!(index in cells)) cells[index] = typeof initial === 'function' ? initial() : initial
      return [cells[index], value => {
        if (!mounted) writesAfterUnmount++
        cells[index] = typeof value === 'function' ? value(cells[index]) : value
      }]
    },
    useRef(initial) { return cells[cursor++] ??= { current: initial } },
    useMemo(fn, deps) {
      const index = cursor++
      if (changed(cells[index], deps)) cells[index] = { value: fn(), deps }
      return cells[index].value
    },
    useCallback(fn, deps) { return react.useMemo(() => fn, deps) },
    useEffect(fn, deps) {
      const index = cursor++
      if (changed(cells[index], deps)) {
        cells[index] = { deps }
        effects.push(() => {
          cleanups.get(index)?.()
          setups.set(index, fn)
          cleanups.set(index, fn())
        })
      }
    },
  }
  const window = {
    __ModuleLoader__: { load: value => { record = value } },
    addEventListener() {}, removeEventListener() {},
    location: { origin: 'http://offline.invalid' },
    localStorage: { getItem: () => null, setItem() { storageWrites++ } },
  }
  const document = { baseURI: 'http://offline.invalid/', documentElement: { lang: 'en', parentElement: null } }
  vm.runInNewContext(source, {
    window, document, navigator: { language: 'en' }, URL, AbortController, setTimeout, clearTimeout, setInterval, clearInterval, fetch,
    MutationObserver: class { observe() {} disconnect() {} },
  }, { filename: 'client.js', timeout: 3000 })
  const exposed = record.factory(name => name === 'react-dom'
    ? { createPortal: (children, host) => ({ type: 'portal', children, host }) } : react).__test
  return {
    ...exposed,
    render(fn, props) { cursor = 0; return fn(props) },
    commit() { for (const effect of effects.splice(0)) effect() },
    replayEffects() {
      for (const cleanup of cleanups.values()) cleanup?.()
      for (const [index, setup] of setups) cleanups.set(index, setup())
    },
    unmount() { mounted = false; for (const cleanup of cleanups.values()) cleanup?.(); cleanups.clear() },
    writesAfterUnmount: () => writesAfterUnmount,
    storageWrites: () => storageWrites,
  }
}

function asyncFixture() {
  const app = mount(), pending = []
  const loader = () => { const next = deferred(); pending.push(next); return next.promise }
  const render = (dep = 0) => app.render(() => app.useAsync(loader, [dep]))
  render(); app.commit()
  return { app, pending, render }
}

test('latest reload keeps revision 3 when older revision 2 arrives late', async () => {
  const { app, pending, render } = asyncFixture()
  pending[0].resolve({ revision: 1 }); await tick()
  render().reload(); render().reload()
  pending[2].resolve({ revision: 3, enabled: true }); await tick()
  assert.equal(render().data.revision, 3)
  pending[1].resolve({ revision: 2, enabled: false }); await tick()
  assert.equal(render().data.revision, 3)
  assert.equal(render().data.enabled, true)
  app.unmount()
})

test('a stale rejection cannot discard newer data', async () => {
  const { app, pending, render } = asyncFixture()
  render().reload()
  pending[1].resolve({ revision: 2 }); await tick()
  pending[0].reject(new Error('older request failed')); await tick()
  assert.equal(render().status, 'ready')
  assert.equal(render().data.revision, 2)
  assert.equal(render().error, '')
  app.unmount()
})

test('a stale completion cannot clear loading or replace the latest error', async () => {
  const { app, pending, render } = asyncFixture()
  render().reload()
  pending[0].resolve({ revision: 1 }); await tick()
  assert.equal(render().status, 'loading')
  pending[1].reject(new Error('current diagnostic')); await tick()
  assert.equal(render().status, 'error')
  assert.equal(render().error, 'current diagnostic')
  assert.equal(render().data, undefined)
  render().reload()
  pending[2].resolve({ revision: 3 }); await tick()
  assert.equal(render().status, 'ready')
  assert.equal(render().error, '')
  app.unmount()
})

for (const outcome of ['resolve', 'reject']) {
  test(`pending manual reload ${outcome} must not set state after unmount`, async () => {
    const { app, pending, render } = asyncFixture()
    pending[0].resolve({ revision: 1 }); await tick()
    const reload = render().reload
    reload(); app.unmount()
    pending[1][outcome](outcome === 'resolve' ? { revision: 2 } : new Error('late failure')); await tick()
    assert.equal(app.writesAfterUnmount(), 0)
    reload()
    assert.equal(pending.length, 2, 'retained callbacks must not start requests after unmount')
    assert.equal(app.writesAfterUnmount(), 0)
  })
}

test('dependency replacement invalidates pending reloads and old callbacks', async () => {
  const { app, pending, render } = asyncFixture()
  const oldReload = render().reload
  oldReload()
  render(1); app.commit()
  pending[2].resolve({ revision: 3 }); await tick()
  pending[1].resolve({ revision: 2 }); await tick()
  pending[0].reject(new Error('obsolete dependency')); await tick()
  assert.equal(render(1).data.revision, 3)
  oldReload()
  assert.equal(pending.length, 3)
  app.unmount()
})

test('effect cleanup and setup replay invalidates the previous request', async () => {
  const { app, pending, render } = asyncFixture()
  app.replayEffects()
  pending[1].resolve({ revision: 2 }); await tick()
  pending[0].resolve({ revision: 1 }); await tick()
  assert.equal(render().data.revision, 2)
  app.unmount()
})

test('synchronous loader errors use the same error state', async () => {
  const app = mount()
  const render = () => app.render(() => app.useAsync(() => { throw new Error('sync diagnostic') }, []))
  render(); app.commit(); await tick()
  assert.equal(render().status, 'error')
  assert.equal(render().error, 'sync diagnostic')
  app.unmount()
})

function workspaceFixture() {
  const requests = [], app = mount()
  const request = (path, input) => { const next = deferred(); requests.push({ ...next, path, input }); return next.promise }
  let reloads = 0
  const render = language => app.render(app.OptionalWorkbenchPanel, {
    t: Object.assign(key => app.DICT[language][key], { locale: language }),
    summary: { reload: () => { reloads++ } }, request,
  })
  render('en'); app.commit()
  return { app, requests, render, reloads: () => reloads }
}
const readySnapshot = () => ({ status: { ready: true, state: 'ready', enabled: true }, versions: [], readiness: { state: 'READY' } })
for (const pending of [false, true]) test(`workbench status errors translate on render (pending: ${pending})`, async () => {
  const { app, requests, render } = workspaceFixture()
  try {
    assert.equal(requests[0].path, '/engine/optional')
    if (pending) { render('zh'); app.commit() }
    requests[0].reject(new Error('synthetic raw diagnostic')); await tick()
    for (const language of ['zh', 'en']) {
      const tree = render(language); app.commit()
      assert.ok(text(alert(tree)).includes(app.DICT[language]['engine.requestFailed']))
      assert.ok(text(alert(tree)).includes('synthetic raw diagnostic'))
    }
    assert.equal(requests.length, 1)
    assert.equal(app.storageWrites(), 0)
  } finally { app.unmount() }
})
test('workbench refresh errors retranslate and preserve raw HTTP diagnostics', async () => {
  const { app, requests, render } = workspaceFixture()
  try {
    requests[0].resolve(readySnapshot()); await tick()
    const tree = render('en'); app.commit()
    nodes(tree).find(node => node.props['aria-label'] === app.DICT.en['engine.refresh']).props.onClick()
    assert.equal(requests[1].path, '/engine/refresh')
    requests[1].reject(new Error('raw server 原因 <detail>')); await tick()
    for (const language of ['en', 'zh']) {
      const failure = text(alert(render(language))); app.commit()
      assert.ok(failure.includes(app.DICT[language]['engine.failed']))
      assert.ok(failure.includes('raw server 原因 <detail>'))
    }
  } finally { app.unmount() }
})

for (const [code, key] of [
  ['MAGPIE_SIGNATURE_INVALID', 'engine.signatureInvalid'],
  ['MAGPIE_SIGNATURE_TRUST_MISSING', 'engine.trustMissing'],
  ['MAGPIE_POSIX_TOOLS_UNAVAILABLE', 'engine.posixToolsUnavailable'],
  ['MAGPIE_POSIX_PORT_OWNERSHIP', 'engine.posixPortOwnership'],
  ['MAGPIE_POSIX_PROFILE_UNSAFE', 'engine.posixProfileUnsafe'],
  ['MAGPIE_LAUNCHER_DIGEST_MISMATCH', 'engine.launcherDigestMismatch'],
  ['MAGPIE_STOP_UNCONFIRMED', 'engine.stopUnconfirmed'],
]) test(`workbench shows localized guidance for ${code}`, async () => {
  const { app, requests, render } = workspaceFixture()
  try {
    const bytesReady = code === 'MAGPIE_SIGNATURE_TRUST_MISSING'
    requests[0].resolve({
      status: { state: 'installed', ready: false },
      readiness: { state: bytesReady ? 'READY_BYTES_ONLY' : 'NOT_READY', bytesReady, reason: code },
      versions: [{ id: 'fixture', version: 'v1.2.3', bytesReady, ...(bytesReady
        ? { signature: { state: 'NOT_READY', reason: code } } : { error: code }) }],
    })
    await tick()
    const tree = render('en'); app.commit()
    nodes(tree).find(node => node.children.includes(app.DICT.en['engine.check'])).props.onClick()
    assert.equal(requests[1].path, '/engine/optional/check')
    requests[1].reject(new Error(code)); await tick()
    for (const language of ['zh', 'en', 'ru']) {
      const tree = render(language); app.commit()
      const message = app.DICT[language][key]
      assert.ok(message, `${language} copy must exist for ${key}`)
      assert.equal(text(alert(tree)), message)
      assert.deepEqual(nodes(tree).filter(node => node.props.className?.includes('ofm_optionalreason')).map(text), [message, message])
      assert.ok(!text(tree).includes(code))
    }
  } finally { app.unmount() }
})

test('workbench blocks restart while stop is unconfirmed and exposes Retry stopping', async () => {
  const { app, requests, render } = workspaceFixture()
  try {
    const installed = {
      status: { state: 'installed', ready: false, enabled: false, active: 'fixture' },
      readiness: { state: 'READY_BYTES_ONLY', bytesReady: true, processRunnable: true, reason: 'MAGPIE_DISABLED' },
      versions: [{ id: 'fixture', version: 'v1.2.3', bytesReady: true, signature: { state: 'VERIFIED' } }],
    }
    requests[0].resolve({ ...installed, status: { ...installed.status, state: 'error', error: 'MAGPIE_STOP_UNCONFIRMED' } })
    await tick()
    const tree = render('en'); app.commit()
    const button = key => nodes(tree).find(node => node.children.includes(app.DICT.en[key]))
    assert.equal(button('engine.enable').props.disabled, true)
    assert.equal(button('engine.retryStop').props.disabled, false)
    button('engine.retryStop').props.onClick()
    assert.equal(requests[1].path, '/engine/optional/disable')
    requests[1].resolve(installed)
    await tick()
    assert.equal(nodes(render('en')).find(node => node.children.includes(app.DICT.en['engine.enable'])).props.disabled, false)
  } finally { app.unmount() }
})

test('workbench status retry clears error and restores the ready frame', async () => {
  const { app, requests, render } = workspaceFixture()
  try {
    requests[0].reject(new Error('first attempt')); await tick()
    const failed = render('zh'); app.commit()
    nodes(failed).find(node => node.children.includes(app.DICT.zh['engine.refreshStatus'])).props.onClick()
    requests[1].resolve(readySnapshot()); await tick()
    const tree = render('zh'); app.commit()
    assert.equal(alert(tree), undefined)
    assert.ok(nodes(tree).some(node => node.type === 'iframe'))
    assert.equal(app.storageWrites(), 0)
  } finally { app.unmount() }
})
