// The market page against the built client: the native install path is the
// part that broke in the field (a store record blanked the panel, the button
// gated on the wrong fact, and the roster never moved with a mutation), so it
// is exercised through the real renderer rather than a sliced-out helper.

import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'

const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  .replace('exports.__test = {', 'exports.__test = { ExtensionsPage, OptionalWorkbenchPanel, useAsync,')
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
  const toasts = []
  const element = () => ({ children: [], style: {}, appendChild(child) { this.children.push(child) },
    setAttribute() {}, addEventListener() {}, remove() {} })
  const toastHost = element()
  const window = {
    __ModuleLoader__: { load: value => { record = value } },
    addEventListener() {}, removeEventListener() {},
    location: { origin: 'http://offline.invalid' },
    localStorage: { getItem: () => null, setItem() { storageWrites++ } },
    confirm: () => true,
  }
  const document = { baseURI: 'http://offline.invalid/', documentElement: { lang: 'en', parentElement: null },
    querySelector: () => toastHost, createElement: element, createTextNode: value => value }
  toastHost.appendChild = card => { toasts.push(card) }
  vm.runInNewContext(source, {
    window, document, navigator: { language: 'en' }, URL, AbortController, crypto: globalThis.crypto,
    setTimeout: (...args) => { const timer = setTimeout(...args); timer.unref(); return timer },
    clearTimeout, setInterval, clearInterval, fetch,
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
    callbacks: () => cells.filter(cell => typeof cell?.value === 'function').map(cell => cell.value),
    toasts: () => toasts,
  }
}

function asyncFixture() {
  const app = mount(), pending = []
  const loader = () => { const next = deferred(); pending.push(next); return next.promise }
  const render = (dep = 0) => app.render(() => app.useAsync(loader, [dep]))
  render(); app.commit()
  return { app, pending, render }
}


const marketRecord = (id, version) => ({ id, version, name: id, type: 'channel', enabled: true, state: 'ready' })
const marketSnapshot = (ids = [], version = '1') => ({
  installed: ids.map(id => marketRecord(id, version)), autoUpdate: false,
  registry: { plugins: ['alpha', 'beta'].map(id => ({ ...marketRecord(id, version),
    installed: ids.includes(id), updateAvailable: false })) },
})

// A native market row installed through the plugin-platform store.
//
// The store's own record is `{id, version, enabled}` — no `config`, no
// `permissions`, no `secrets`. Reading those off it threw, and the throw took
// the whole panel down: the user saw a blank page rather than a card without a
// settings form. This fixture is that record's exact shape.
const nativeStoreSnapshot = () => ({
  installed: [], autoUpdate: false,
  native: { available: true, revision: 1, packages: [{ id: 'alpha', version: '1.0.0', enabled: true }] },
  registry: { plugins: [{ id: 'alpha', name: 'alpha', version: '1.0.0', type: 'channel',
    nativeArtifact: { format: 'ofm-artifact/1' }, artifactDigest: 'a'.repeat(64),
    versions: [], installable: true }] },
})
function marketFixture(context) {
  const requests = [], app = mount((url, options) => {
    const next = deferred()
    requests.push({ path: url.replace('/api/our-free-model', ''), method: options.method ?? 'GET',
      body: options.body ? JSON.parse(options.body) : undefined, settled: false,
      resolve(payload) { this.settled = true; next.resolve({ ok: true, text: async () => JSON.stringify(payload) }) },
      reject(error) { this.settled = true; next.reject(new Error(error)) },
    })
    return next.promise
  })
  let changed = 0
  const render = () => app.render(app.ExtensionsPage, {
    t: Object.assign(key => app.DICT.en[key], { locale: 'en' }), onChanged: () => { changed++ },
  })
  render(); app.commit()
  // ExtensionsPage's first memoized callback is its real load function.
  const load = app.callbacks()[0]
  const card = (id, tree = render()) => nodes(tree).find(node => node.type === 'article' && node.props.key === id)
  const button = (key, id) => nodes(id ? card(id) : render()).find(node => typeof node.props.onClick === 'function'
    && text(node) === app.DICT.en[key])
  const tab = name => button(name).props.onClick()
  const action = (key, id) => button(key, id).props.onClick()
  const auto = () => nodes(render()).find(node => node.props.label === app.DICT.en['ext.autoUpdate'])
  const upload = file => {
    tab('ext.tabInstalled')
    nodes(render()).find(node => node.props.type === 'file').props.onChange({ target: { files: [file], value: 'fixture.json' } })
  }
  const ready = async (snapshot = marketSnapshot()) => { requests[0].resolve(snapshot); await tick() }
  context.after(async () => {
    app.unmount()
    for (const request of requests) if (!request.settled) request.resolve({})
    await tick()
  })
  return { app, requests, render, load, card, button, tab, action, auto, upload, ready, changed: () => changed }
}
const toastText = value => typeof value === 'object'
  ? String(value.textContent ?? '') + (value.children ?? []).map(toastText).join('') : String(value ?? '')


test('a native store record renders a card without a settings form', async context => {
  // The store's record carries no `config`, `permissions` or `secrets`. The card
  // used to iterate `record.config` unguarded, so a native row threw during
  // render and the entire panel went blank — not a card missing its form, the
  // whole page gone. Rendering must survive the record's real shape.
  const f = marketFixture(context)
  await f.ready(nativeStoreSnapshot())
  const tree = f.render()
  f.app.commit()
  const card = f.card('alpha', tree)
  assert.ok(card !== undefined, 'the native row must still render a card')
  const body = text(card)
  assert.ok(body.includes('alpha'), 'the card names the package')
  assert.ok(!body.includes('Fixture flag'), 'no settings form is invented for a store record')
})

test('market cards keep votes local to their item, recover failed writes and sort unknown counts last', async context => {
  const f = marketFixture(context)
  const row = { itemId: 'alpha', known: true, likeCount: 0, liked: false, downloads: 6 }
  await f.ready({ ...marketSnapshot(['alpha']), marketStats: { freshness: 'stale', items: [row,
    { itemId: 'beta', known: false, liked: null, likeCount: null }] } })
  assert.ok(text(f.card('alpha')).includes(f.app.DICT.en['plugins.stats.cached']))
  assert.equal(f.button('plugins.stats.like', 'beta').props.disabled, true)
  const sort = nodes(f.render()).find(node => node.type === 'select' && node.props['aria-label'] === f.app.DICT.en['ext.sort'])
  sort.props.onChange({ target: { value: 'likes' } })
  assert.equal(nodes(f.render()).find(node => node.type === 'article').props.key, 'alpha')
  const like = f.button('plugins.stats.like', 'alpha')
  const pending = like.props.onClick()
  await like.props.onClick()
  assert.equal(f.requests.length, 2)
  assert.equal(f.requests[1].path, '/extensions/market-stats/like')
  assert.match(f.requests[1].body.idempotencyKey, /^market-/)
  assert.ok(f.button('plugins.stats.unlike', 'alpha'))
  f.requests[1].resolve({ ...row, liked: true, likeCount: 1 })
  await pending
  assert.ok(text(f.card('alpha')).includes(f.app.DICT.en['plugins.stats.live']))
  f.tab('ext.tabInstalled')
  const failed = f.action('plugins.stats.unlike', 'alpha')
  assert.equal(f.requests[2].path, '/extensions/market-stats/unlike')
  f.requests[2].resolve({ known: false, reason: 'unreachable' })
  await failed
  assert.ok(f.button('plugins.stats.unlike', 'alpha'))
  assert.equal(f.app.toasts().length, 1)
  assert.equal(f.changed(), 0)
})

test('unconfigured stats leave installs available and a late vote cannot update an unmounted market', async context => {
  const f = marketFixture(context)
  const snapshot = marketSnapshot()
  await f.ready({ ...snapshot, marketStats: { items: [
    { itemId: 'alpha', known: false, reason: 'endpoint-unconfigured', liked: null },
  ] } })
  assert.ok(text(f.render()).includes(f.app.DICT.en['plugins.market.unconfiguredTitle']))
  assert.equal(f.button('plugins.stats.like', 'alpha'), undefined)
  assert.equal(f.button('ext.install', 'alpha').props.disabled, false)
  const reloaded = f.load()
  f.requests[1].resolve({ ...snapshot, marketStats: { items: [{ itemId: 'alpha', known: true, liked: true, likeCount: 1 }] } })
  await reloaded
  const pending = f.action('plugins.stats.unlike', 'alpha')
  f.app.unmount()
  f.requests[2].resolve({ itemId: 'alpha', known: true, liked: false, likeCount: 0 })
  await pending
  assert.equal(f.app.writesAfterUnmount(), 0)
})

test('a native row is installable while the store is up, whether or not it owns that package', async context => {
  // The button gated on "the store roster contains this package", so an
  // *uninstalled* native row — the only state in which the button matters —
  // was greyed out with the "store still starting" hint forever. Gate on the
  // store's own readiness instead: a mounted store can install a package it
  // does not own yet, which is the whole point of the button.
  const f = marketFixture(context)
  await f.ready({
    installed: [], autoUpdate: false,
    native: { available: true, revision: 1, packages: [] },
    registry: { plugins: [{ id: 'alpha', name: 'alpha', version: '1.0.0', type: 'channel',
      nativeArtifact: { format: 'ofm-artifact/1' }, artifactDigest: 'a'.repeat(64),
      versions: [], installable: true }] },
  })
  const tree = f.render()
  f.app.commit()
  const body = text(f.card('alpha', tree))
  assert.ok(!body.includes(f.app.DICT.en['ext.nativeInstallPending']), 'a mounted store must not read as starting')
  const install = f.button('ext.install', 'alpha')
  assert.ok(install !== undefined, 'the install button must be offered for an uninstalled native row')
  assert.notEqual(install.props.disabled, true, 'and it must be enabled')
})

test('a native row reports a store that is still starting, and one that failed, in different words', async context => {
  const row = nativeArtifact => ({ plugins: [{ id: 'alpha', name: 'alpha', version: '1.0.0', type: 'channel',
    nativeArtifact, artifactDigest: 'a'.repeat(64), versions: [], installable: true }] })

  const starting = marketFixture(context)
  await starting.ready({ installed: [], autoUpdate: false, native: { available: false, starting: true, packages: [] }, registry: row({ format: 'ofm-artifact/1' }) })
  const startingCard = starting.card('alpha', starting.render())
  assert.ok(text(startingCard).includes(starting.app.DICT.en['ext.nativeInstallPending']), 'starting says so')

  const broken = marketFixture(context)
  await broken.ready({ installed: [], autoUpdate: false, native: { available: false, packages: [], error: 'HOST_STATE_UNSAFE' }, registry: row({ format: 'ofm-artifact/1' }) })
  const brokenCard = broken.card('alpha', broken.render())
  const brokenText = text(brokenCard)
  assert.ok(!brokenText.includes(broken.app.DICT.en['ext.nativeInstallPending']), 'a failed store is not "starting"')
  assert.ok(brokenText.includes('HOST_STATE_UNSAFE'), 'the failure names its code')
})

test('a native package the store owns appears on the Installed tab', async context => {
  // The Installed tab reads the VM installer's lock; a native install lands in
  // the plugin-platform store instead, so the row never showed up anywhere —
  // the user installed a package and the tab they check stayed empty.
  const f = marketFixture(context)
  await f.ready(nativeStoreSnapshot())
  f.tab('ext.tabInstalled')
  const tree = f.render()
  f.app.commit()
  const installedCards = nodes(tree).filter(node => node.type === 'article' && node.props.key === 'alpha')
  assert.ok(installedCards.length > 0, 'the store-owned package must be listed as installed')
})

test('uninstalling a store package removes it from the roster the card reads', async context => {
  // 卸载 used to call the VM installer for every row, so a package the store
  // owns answered "extension is not installed" — the package stayed, and so did
  // the confusing error. The market's own row has to leave the store roster.
  const f = marketFixture(context)
  await f.ready(nativeStoreSnapshot())
  assert.equal(f.button('ext.install', 'alpha'), undefined, 'an owned package offers no install')
  f.action('ext.uninstall', 'alpha')
  assert.equal(f.requests[1].path, '/extensions/uninstall')
  f.requests[1].resolve({ ok: true, nativeUninstall: true, installed: [] })
  await tick()
  assert.ok(f.button('ext.install', 'alpha') !== undefined, 'the card offers install again once the store no longer owns it')
})

test('disabling a store package writes the store roster, not only the registry row', async context => {
  const f = marketFixture(context)
  await f.ready(nativeStoreSnapshot())
  f.action('ext.disable', 'alpha')
  f.requests[1].resolve({ ok: true, nativeToggle: true, record: { id: 'alpha', enabled: false, state: 'stopped' }, installed: [] })
  await tick()
  assert.ok(f.button('ext.enable', 'alpha') !== undefined, 'the switch reads the store roster this card is built from')
})

test('an install says how long it has been waiting instead of only spinning', async context => {
  // A native install is a download: ten small files, one request each. The
  // button used to spin with no word on whether it was working or stuck, which
  // reads as a hang. The label carries the elapsed seconds.
  const f = marketFixture(context)
  await f.ready({
    installed: [], autoUpdate: false,
    native: { available: true, revision: 1, packages: [] },
    registry: { plugins: [{ id: 'alpha', name: 'alpha', version: '1.0.0', type: 'channel',
      nativeArtifact: { format: 'ofm-artifact/1' }, artifactDigest: 'a'.repeat(64),
      versions: [], installable: true }] },
  })
  f.app.commit()
  f.action('ext.install', 'alpha')
  f.app.commit()
  const busyLabel = () => {
    const busyButton = nodes(f.card('alpha')).find(node => typeof node.type === 'function' && node.props.busy === true)
    return busyButton === undefined ? '' : text(busyButton)
  }
  assert.equal(busyLabel(), f.app.DICT.en['ext.installing'], 'the first paint says it is installing')
  // Rendering queues the `[busyId]` effect; commit is what starts its clock.
  f.app.commit()
  let label = busyLabel()
  for (let attempt = 0; attempt < 40 && !/[1-9]\d*s$/.test(label); attempt++) {
    await new Promise(resolve => setTimeout(resolve, 100))
    label = busyLabel()
  }
  assert.match(label, /^Installing… [1-9]\d*s$/, 'the label reports the seconds already spent waiting')
})
