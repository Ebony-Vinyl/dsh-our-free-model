import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  .replace('exports.__test = {', 'exports.__test = { InlineNotice, OptionalWorkbenchPanel, useAsync,')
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

test('shell snapshots survive transport errors and clear on permission loss', async () => {
  const app = mount(), reads = []
  const loader = () => { const pending = deferred(); reads.push(pending); return pending.promise }
  const render = () => app.render(() => app.useAsync(loader, [], true))
  render(); app.commit()
  reads[0].resolve({ settings: { enabled: true } }); await tick()
  const timestamp = render().syncedAt
  assert.ok(timestamp > 0)
  render().reload()
  reads[1].reject(new TypeError('network failed')); await tick()
  assert.equal(render().status, 'error')
  assert.equal(render().data.settings.enabled, true)
  assert.equal(render().syncedAt, timestamp)
  render().reload()
  reads[2].reject(Object.assign(new Error('forbidden'), { status: 403 })); await tick()
  assert.equal(render().httpStatus, 403)
  assert.equal(render().data, undefined)
  assert.equal(render().syncedAt, undefined)
  app.unmount()
})

test('invalidation removes the snapshot and ignores an older in-flight response', async () => {
  const app = mount(), reads = []
  const loader = () => { const pending = deferred(); reads.push(pending); return pending.promise }
  const render = () => app.render(() => app.useAsync(loader, [], true))
  render(); app.commit()
  reads[0].resolve({ revision: 'old' }); await tick()
  assert.equal(render().data.revision, 'old')
  render().reload()
  render().invalidate()
  assert.equal(render().status, 'loading')
  assert.equal(render().data, undefined)
  reads[1].resolve({ revision: 'stale-authorized-session' }); await tick()
  assert.equal(render().data, undefined, 'an in-flight result from the invalidated session must be ignored')
  render().reload()
  reads[2].resolve({ revision: 'new-session' }); await tick()
  assert.equal(render().status, 'ready')
  assert.equal(render().data.revision, 'new-session')
  app.unmount()
})

test('legacy routes resolve into the five spaces; absent Chinese text stays Chinese', () => {
  const app = mount()
  const old = {
    free: 'observe', eac: 'connect', channels: 'connect', aggregate: 'connect', workspace: 'observe',
    extensions: 'extend', saver: 'system', routing: 'connect', ledger: 'observe', logs: 'observe',
    gateway: 'connect', upgrade: 'system', picks: 'system',
  }
  const routes = app.pageIdsFor()
  for (const [key, expectedSpace] of Object.entries(old)) assert.equal(routes.get(app.migrateRoute(key))?.space.id, expectedSpace)
  assert.equal(routes.get(app.migrateRoute('subscriptions'))?.page.id, 'accounts')
  assert.equal(routes.get(app.migrateRoute('workspace', 'accounts'))?.page.id, 'accounts')
  assert.equal(routes.get(app.migrateRoute('feedback'))?.page.id, 'feedback')
  assert.equal(routes.get(app.migrateRoute('feedback'))?.space.id, 'system')
  assert.equal(app.migrateRoute('invalid-entry'), 'free')
  const zh = app.pluginTranslator()
  assert.equal(zh.locale, 'zh')
  assert.equal(zh('atlas.commands'), '快速跳转')
  assert.equal(app.pluginTranslator('en')('atlas.commands'), 'Quick navigation')
  app.DICT.en['atlas.missingForTest'] = 'Missing from Chinese'
  assert.equal(zh('atlas.missingForTest'), '未知')
})

test('state primitives expose text, severity and indeterminate progress without pretending it is zero', () => {
  const app = mount()
  const t = app.pluginTranslator()
  const error = app.render(app.PageState, { kind: 'error', title: t('atlas.connectionFailed') })
  assert.match(text(alert(error)), /无法读取本地服务/)
  const permission = app.render(app.PageState, { kind: 'permission', title: t('atlas.noPermission') })
  assert.ok(nodes(permission).some(node => node.props.role === 'alert'))
  const progress = value => app.render(app.InstallUpdateProgress, { t, value, label: t('atlas.downloading') })
  assert.equal(nodes(progress(undefined)).find(node => node.type === 'progress').props.value, undefined)
  assert.equal(nodes(progress(0)).find(node => node.type === 'progress').props.value, 0)
  assert.match(text(progress(undefined)), /进度尚未确定/)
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
const workbenchNotice = (app, tree) => nodes(tree).find(node => node.type === app.InlineNotice)
function assertWorkbenchError(app, tree, language, title, diagnostic) {
  const dictionary = app.DICT[language]
  const notice = workbenchNotice(app, tree)
  assert.ok(notice, 'the workbench renders a recovery notice')
  const message = alert(app.InlineNotice(notice.props))
  assert.ok(message, 'the recovery message is announced as an alert')
  assert.ok(text(message).includes(dictionary[title]))
  assert.ok(!text(message).includes(diagnostic), 'raw diagnostics stay out of the alert')

  const details = nodes(tree).find(node => node.type === 'details' && node.props.className === 'ofm_optionaldiag'
    && node.children.some(child => child.type === 'code' && text(child) === diagnostic))
  assert.ok(details, 'the diagnostic disclosure preserves the raw reason verbatim')
  assert.equal(text(details.children.find(child => child.type === 'summary')), dictionary['atlas.diagnostics'])
  assert.ok(!details.props.open, 'technical diagnostics start collapsed')
  assert.equal(text(notice.props.action), dictionary.retry)
  return notice.props
}
for (const pending of [false, true]) test(`workbench status errors translate on render (pending: ${pending})`, async () => {
  const { app, requests, render } = workspaceFixture()
  try {
    assert.equal(requests[0].path, '/engine/optional')
    if (pending) { render('zh'); app.commit() }
    requests[0].reject(new Error('synthetic raw diagnostic')); await tick()
    for (const language of ['zh', 'en']) {
      const tree = render(language); app.commit()
      const notice = assertWorkbenchError(app, tree, language, 'engine.readFailed', 'synthetic raw diagnostic')
      assert.equal(notice.detail, app.DICT[language]['engine.readFailedHint'])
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
      const failure = render(language); app.commit()
      assertWorkbenchError(app, failure, language, 'engine.failed', 'raw server 原因 <detail>')
    }
  } finally { app.unmount() }
})
test('workbench status retry clears error and restores the ready frame', async () => {
  const { app, requests, render } = workspaceFixture()
  try {
    requests[0].reject(new Error('first attempt')); await tick()
    const failed = render('zh'); app.commit()
    const { action } = assertWorkbenchError(app, failed, 'zh', 'engine.readFailed', 'first attempt')
    action.props.onClick()
    assert.equal(requests.length, 2)
    assert.equal(requests[1].path, '/engine/optional')
    requests[1].resolve(readySnapshot()); await tick()
    const tree = render('zh'); app.commit()
    assert.equal(workbenchNotice(app, tree), undefined)
    assert.ok(nodes(tree).some(node => node.type === 'iframe'))
    assert.equal(app.storageWrites(), 0)
  } finally { app.unmount() }
})
