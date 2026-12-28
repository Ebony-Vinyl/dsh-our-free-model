/** Model listing and benchmark UI regressions, using real client callbacks. */
import assert from 'node:assert/strict'
import vm from 'node:vm'
import { readClientSource } from './build-client.mjs'

const source = readClientSource().bytes.toString('utf8')
  .replace('exports.__test = {', 'exports.__test = { SettingsPage, FreePage, ModelCard, Roster, Tank, useCountUp, Preferences, ProviderPicker, ProviderCard, ProviderEditor,')
const tick = () => new Promise(resolve => setImmediate(resolve))
let checks = 0
async function check(name, run) { await run(); checks++; console.log('  ok  ' + name) }
function flatten(value, out = []) {
  if (Array.isArray(value)) for (const child of value) flatten(child, out)
  else if (value && typeof value === 'object') { out.push(value); flatten(value.children, out) }
  else if (typeof value === 'string') out.push(value)
  return out
}
class Node {
  constructor(tag = 'div') { this.tagName = tag; this.children = []; this.attributes = {}; this.className = ''; this.parentNode = null; this.style = {} }
  setAttribute(name, value) { this.attributes[name] = String(value) }
  getAttribute(name) { return this.attributes[name] ?? null }
  appendChild(node) { this.children.push(node); node.parentNode = this; return node }
  removeChild(node) { this.children = this.children.filter(child => child !== node); node.parentNode = null }
  remove() { this.parentNode?.removeChild(this) }
  addEventListener() {}
  get firstElementChild() { return this.children[0] }
}
function boot({ storage = new Map(), failStorage = false, fetchImpl, observeVisibility = false } = {}) {
  let bundle, cursor = 0, tree, dirty = true, cells = []
  const componentCells = new WeakMap(), allCells = [], effects = [], listeners = new Map(), frames = new Map(), timers = [], calls = [], observers = []
  const html = new Node('html'), head = html.appendChild(new Node('head')), body = html.appendChild(new Node('body'))
  const matches = (node, selector) => {
    const className = selector.match(/^\.([\w-]+)/)?.[1]
    if (className && !node.className.split(/\s+/).includes(className)) return false
    const attr = selector.match(/\[([\w-]+)\]/)?.[1]
    return (!attr || node.getAttribute(attr) !== null) && Boolean(className || attr)
  }
  const all = () => flattenDom(html)
  const document = {
    documentElement: html, head, body, baseURI: 'http://ofm.invalid/', hidden: false,
    addEventListener(name, fn) { if (!listeners.has('document:' + name)) listeners.set('document:' + name, new Set()); listeners.get('document:' + name).add(fn) },
    removeEventListener(name, fn) { listeners.get('document:' + name)?.delete(fn) },
    dispatchEvent(event) { for (const fn of [...(listeners.get('document:' + event.type) ?? [])]) fn(event) },
    createElement: tag => new Node(tag), createTextNode: text => Object.assign(new Node('#text'), { textContent: text }),
    querySelectorAll: selector => all().filter(node => selector.split(',').some(part => matches(node, part.trim()))),
    querySelector(selector) { return this.querySelectorAll(selector)[0] ?? null },
  }
  function flattenDom(node) { return [node, ...node.children.flatMap(flattenDom)] }
  const localStorage = {
    getItem(key) { if (failStorage) throw new Error('storage read denied'); return storage.get(key) ?? null },
    setItem(key, value) { if (failStorage) throw new Error('storage write denied'); storage.set(key, value) },
  }
  const window = {
    __ModuleLoader__: { load: value => { bundle = value } }, localStorage,
    matchMedia: () => ({ matches: false }),
    addEventListener(name, fn) { if (!listeners.has(name)) listeners.set(name, new Set()); listeners.get(name).add(fn) },
    removeEventListener(name, fn) { listeners.get(name)?.delete(fn) },
    dispatchEvent(event) { for (const fn of [...(listeners.get(event.type) ?? [])]) fn(event) },
  }
  const changed = (a, b) => !a || !b || a.length !== b.length || a.some((value, i) => !Object.is(value, b[i]))
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }), Fragment: 'fragment',
    useState(initial) {
      const store = cells, index = cursor++
      if (!(index in store)) {
        const cell = { value: typeof initial === 'function' ? initial() : initial }
        cell.set = value => {
          const next = typeof value === 'function' ? value(cell.value) : value
          if (!Object.is(next, cell.value)) { cell.value = next; dirty = true }
        }
        store[index] = cell
      }
      return [store[index].value, store[index].set]
    },
    useRef(initial) { return cells[cursor++] ??= { current: initial } },
    useMemo(factory, deps) { const index = cursor++; if (!cells[index] || changed(cells[index].deps, deps)) cells[index] = { value: factory(), deps }; return cells[index].value },
    useEffect(fn, deps) {
      const index = cursor++
      if (!cells[index] || changed(cells[index].deps, deps)) {
        const previous = cells[index]; cells[index] = { deps, cleanup: previous?.cleanup }
        effects.push(() => { previous?.cleanup?.(); cells[index].cleanup = fn() })
      }
    },
  }
  react.useCallback = (fn, deps) => react.useMemo(() => fn, deps)
  vm.runInNewContext(source, {
    window, document, URL, AbortController,
    IntersectionObserver: observeVisibility ? class {
      constructor(callback) { this.callback = callback; observers.push(this) }
      observe(node) { this.node = node }
      disconnect() { this.disconnected = true }
    } : undefined,
    CustomEvent: class { constructor(type, options) { this.type = type; Object.assign(this, options) } },
    setTimeout: (fn, delay) => { const timer = { fn, delay }; timers.push(timer); return timer }, clearTimeout() {},
    setInterval: () => 1, clearInterval() {},
    requestAnimationFrame: fn => { const id = frames.size + 1; frames.set(id, fn); return id }, cancelAnimationFrame: id => frames.delete(id),
    fetch: async (url, options) => {
      const endpoint = new URL(url, document.baseURI).pathname.replace('/api/our-free-model', '')
      calls.push({ endpoint, options, timeout: timers.at(-1)?.delay })
      const value = await fetchImpl?.(endpoint, options) ?? {}
      return { ok: value.httpOk !== false, text: async () => JSON.stringify(value.httpOk === false ? { error: value.error } : value) }
    },
  })
  const plugin = bundle.factory(name => name === 'react' ? react : { createPortal: (children, host) => ({ children, host }) })
  const api = plugin.__test
  const t = Object.assign(key => api.DICT.zh[key] ?? key, { locale: 'zh-CN' })
  const draw = (component = api.SettingsPage, props = { t }) => {
    if (!componentCells.has(component)) {
      const created = []
      componentCells.set(component, created)
      allCells.push(created)
    }
    cells = componentCells.get(component)
    let passes = 0
    do {
      if (++passes > 30) throw new Error('hook render loop')
      dirty = false; cursor = 0; tree = component(props)
      if (tree?.props?.ref && !tree.props.ref.current) tree.props.ref.current = new Node()
      for (const effect of effects.splice(0)) effect()
    } while (dirty)
    return tree
  }
  return { api, plugin, t, draw, document, window, frames, timers, calls, storage, observers,
    root(className = 'ofm_root') { const node = new Node(); node.className = className; body.appendChild(node); return node },
    dispose() { for (const store of allCells) for (const cell of store) cell?.cleanup?.() },
  }
}

await check('listing stays selectable and does not imply verified inference; manual failures show their error', () => {
  const app = boot(), { ModelCard, Roster } = app.api
  const model = { id: 'fixture', name: 'Fixture', availabilitySource: 'listing', availability: 'unknown', route: 'our-free-model' }
  const props = { model, t: app.t, onBench() {}, onVisibility() {} }
  let nodes = flatten(ModelCard(props))
  assert.ok(nodes.includes('已列出 · 未实测')); assert.ok(nodes.includes(app.t('hint.listed')))
  assert.equal(nodes.find(node => node?.type === 'article').props.className, 'ofm_card')
  assert.equal(Boolean(nodes.find(node => node?.props?.label === app.t('visibility.showModel')).props.disabled), false)
  const roster = flatten(Roster({ summary: { catalog: [model], settings: {} }, t: app.t }))
  assert.ok(roster.includes('可选模型')); assert.ok(roster.some(node => node?.type === ModelCard))
  nodes = flatten(ModelCard({ ...props, model: { ...model, availabilitySource: 'manual', availability: 'unknown', detail: 'No normal finish' } }))
  assert.ok(nodes.includes('No normal finish')); assert.ok(!nodes.includes('可用'))
  nodes = flatten(ModelCard({ ...props, model: { ...model, availabilitySource: 'manual', availability: 'available', probedAt: Date.now(), ttftMs: 321 } }))
  assert.ok(nodes.includes('最近测量')); assert.ok(nodes.some(node => node?.children?.includes(321)))
})
for (const persisted of [true, false]) {
  await check('benchmark waits 330s, refreshes summary and keeps success when persisted=' + persisted, async () => {
    const summary = { catalog: [{ id: 'listing', availability: 'available', availabilitySource: 'listing' }], settings: {} }
    const app = boot({ fetchImpl: endpoint => endpoint === '/summary' ? summary : endpoint === '/bench'
      ? { ttftMs: 123, tokensPerSecond: 45, reasoningTokens: 6, persisted } : {} })
    const props = { t: app.t }, draw = () => app.draw(app.api.SettingsPage, props)
    draw(); await tick(); let tree = draw()
    assert.equal(tree.props.counts.available ?? 0, 0, 'listing must not enter the confirmed-available count')
    await tree.props.bench({ id: 'fixture' }); await tick(); tree = draw()
    assert.equal(app.calls.find(call => call.endpoint === '/bench').timeout, 330_000)
    assert.equal(JSON.parse(app.calls.find(call => call.endpoint === '/bench').options.body).model, 'fixture')
    assert.ok(app.calls.filter(call => call.endpoint === '/summary').length >= 2)
    assert.equal(tree.props.benches.fixture.running, false)
    assert.match(tree.props.benches.fixture.result, /文本响应通过.*123.*45/)
    assert.equal(tree.props.benches.fixture.result.includes('结果未能保存'), !persisted)
    assert.ok(!app.calls.some(call => call.endpoint === '/settings'), 'Benchmarks do not change service settings')
    app.dispose()
  })
}
await check('a failed benchmark releases its busy state, keeps the error and refreshes persisted status', async () => {
  const app = boot({ fetchImpl: endpoint => endpoint === '/summary' ? { catalog: [], settings: {} }
    : endpoint === '/bench' ? { httpOk: false, error: 'No visible text' } : {} })
  const draw = () => app.draw(app.api.SettingsPage, { t: app.t })
  draw(); await tick(); const tree = draw(); await tree.props.bench({ id: 'fixture' }); await tick()
  const result = draw().props.benches.fixture
  assert.equal(result.running, false); assert.equal(result.result, 'No visible text')
  assert.ok(app.calls.filter(call => call.endpoint === '/summary').length >= 2); app.dispose()
})

await check('aggregate picker includes a mixed gateway under both protocols and keeps single-format rows', () => {
  const app = boot(), { ProviderPicker, ProviderCard, ProviderEditor } = app.api
  const legacy = { id: 'legacy', name: 'Legacy', category: 'apikey', authKind: 'apiKey', format: 'openai-chat' }
  const gateway = { ...legacy, id: 'mixed', name: 'Mixed', formats: ['openai-chat', 'openai-responses'] }
  const registry = [legacy, ...Array.from({ length: 48 }, (_, i) => ({ ...legacy, id: 'other-' + i })), gateway]
  const draw = () => flatten(app.draw(ProviderPicker, { t: app.t, registry }))
  const initial = draw()
  const menu = value => initial.find(node => node?.type === 'select' && flatten(node).some(option => option?.props?.value === value))
  assert.equal(initial.filter(node => node?.props?.className === 'ofm_pickhead').length, 48)
  const filter = menu(legacy.format)
  assert.ok(flatten(filter).includes('openai-responses'), 'offer the secondary protocol even without a dedicated provider')
  for (const [control, value] of [[menu(legacy.category), legacy.category], [menu(legacy.authKind), legacy.authKind],
    [initial.find(node => node?.type === 'input'), 'e']]) {
    control.props.onChange({ target: { value } })
    assert.ok(draw().includes(gateway.name), 'active filter must reach rows beyond the preview: ' + value)
    control.props.onChange({ target: { value: '' } })
  }
  for (const format of gateway.formats) {
    filter.props.onChange({ target: { value: format } })
    const nodes = draw()
    assert.ok(nodes.includes(gateway.name), 'missing mixed gateway for ' + format)
    assert.equal(nodes.includes(legacy.name), format === legacy.format)
  }
  for (const view of [draw(), ...[ProviderCard, ProviderEditor].map(component =>
    flatten(app.draw(component, { t: app.t, provider: gateway, contributions: 0 })))]) {
    const tags = view.filter(node => node?.props?.className === 'ofm_tag').flatMap(node => node.children)
    for (const format of gateway.formats) assert.ok(tags.includes(format))
  }
  app.dispose()
})

await check('all models shows connected channels, searches and toggles a hidden aggregate model', () => {
  const app = boot(), { FreePage, Roster, ModelCard } = app.api
  const catalog = ['anonymous', 'kilo', 'eac', 'aggregate', 'subscription', 'combo', 'trae'].map(channel => ({
    channel, name: channel, id: channel + '/chat', route: 'our-free-model', hiddenByUser: channel === 'aggregate',
  }))
  const writes = []
  const props = { t: app.t, data: { catalog, settings: { hiddenModelIds: ['aggregate/chat'] } }, counts: {}, summary: {}, stats: {}, apply: patch => writes.push(patch) }
  const page = () => flatten(app.draw(FreePage, props))
  const roster = boot()
  const draw = () => flatten(roster.draw(Roster, page().find(node => node?.type === Roster).props))
  const cards = () => draw().filter(node => node?.type === ModelCard)
  assert.equal(cards().length, 2)
  page().find(node => node?.children?.includes('全部模型 · 7')).props.onClick()
  assert.equal(cards().length, 7)
  draw().find(node => node?.props?.type === 'search').props.onChange({ target: { value: 'AGGREGATE' } })
  assert.equal(cards().length, 1)
  const card = flatten(ModelCard(cards()[0].props))
  card.find(node => node?.props?.label === app.t('visibility.showModel')).props.onChange()
  assert.equal(JSON.stringify(writes), '[{"hiddenModelIds":[]}]')
  roster.dispose(); app.dispose()
})
await check('cancelling a model test aborts its request and an old response cannot overwrite a retry', async () => {
  const pending = []
  const app = boot({ fetchImpl: endpoint => endpoint === '/summary' ? { catalog: [], settings: {} }
    : endpoint === '/bench' ? new Promise(resolve => pending.push(resolve)) : {} })
  const draw = () => app.draw(app.api.SettingsPage, { t: app.t }).props
  draw(); await tick()
  const model = { id: 'one', testModelId: 'specific' }
  const first = draw().bench(model)
  await draw().bench(model)
  const tests = () => app.calls.filter(call => call.endpoint === '/bench')
  assert.equal(tests().length, 1)
  assert.equal(JSON.parse(tests()[0].options.body).model, 'specific')
  const card = boot()
  const render = () => flatten(card.draw(card.api.ModelCard, { model, t: app.t, onBench: draw().bench, bench: draw().benches.specific }))
  render().find(node => node?.children?.includes('取消测试')).props.onClick()
  assert.equal(tests()[0].options.signal.aborted, true)
  assert.ok(render().includes('测试已取消'))
  const retry = draw().bench(model)
  pending[0]({ ttftMs: 999 }); await first
  assert.equal(draw().benches.specific.running, true)
  render(); card.dispose()
  assert.equal(tests()[1].options.signal.aborted, true)
  pending[1]({ ttftMs: 100 }); await retry
  assert.equal(draw().benches.specific.result, '测试已取消')
  const last = draw().bench(model)
  app.dispose()
  assert.equal(tests()[2].options.signal.aborted, true)
  pending[2]({}); await last
})
await check('EAC and NVIDIA tests respect authorization, freshness and direct EAC mode', async () => {
  const app = boot(), { ModelCard, Roster } = app.api
  const eac = { id: 'eac/chat', channel: 'eac' }
  const nim = { id: 'nvidia_nim/chat', channel: 'aggregate' }
  const summary = { catalog: [eac, nim], settings: {} }
  const fresh = { available: true, mode: 'worker', authorized: true, starred: true, checkedAt: Date.now() }
  const disabled = auth => flatten(app.draw(Roster, { summary, t: app.t, onBench() {}, auth }))
    .filter(node => node?.type === ModelCard).map(node => node.props.benchBlocked)
  assert.deepEqual(disabled({ ...fresh, authorized: false }), [true, true])
  assert.deepEqual(disabled({ ...fresh, unverified: true }), [true, true])
  assert.deepEqual(disabled({ ...fresh, checkedAt: Date.now() - 31000 }), [false, true])
  assert.deepEqual(disabled({ available: false, mode: 'direct' }), [false, true])
  assert.deepEqual(disabled(fresh), [false, false])
  app.dispose()
})

const shellProps = app => ({ t: app.t, data: { catalog: [], settings: {} }, counts: {}, summary: {}, stats: {} })
/* The visual-effects switch lives in the plugin-settings panel now, not in the
   nav. The render stub does not expand child components, so the shell tree only
   carries `effects`/`toggleEffects` as props on the selected page; the switch
   itself is asserted separately by rendering Preferences. */
const effectsSwitch = (tree, app) => {
  const node = flatten(tree).find(entry => entry?.props?.label === app.t('effects.enabled'))
  if (node !== undefined) return node
  const page = tree.children.find(child => child?.props?.className === 'ofm_workspace')?.children?.[0]
  const toggle = page?.props?.toggleEffects
  return toggle === undefined ? undefined : { props: { onChange: toggle } }
}
const prefsSwitch = (app, effects, toggleEffects) => {
  const prefs = app.draw(app.api.Preferences, { summary: { settings: {} }, t: app.t, onApply() {}, busy: false, effects, toggleEffects })
  return flatten(prefs).find(node => node?.props?.label === app.t('effects.enabled'))
}
// The workspace panel is addressed by its own class, not by being the last
// child: the shell also renders a footer after it.
const workspace = tree => tree.children.find(node => node?.props?.className === 'ofm_workspace')
await check('visual effects default off, toggle immediately, survive remount and do not change model settings', () => {
  const storage = new Map([['ofm.tab', 'free']]), app = boot({ storage }), props = shellProps(app)
  let tree = app.draw(app.api.Shell, props)
  assert.equal(tree.props['data-ofm-effects'], 'off')
  assert.equal(flatten(tree).filter(node => node?.props?.className === 'ofm_aurora').length, 0)
  const freePage = workspace(tree).children[0]
  const pageSwitch = prefsSwitch(app, freePage.props.effects, freePage.props.toggleEffects)
  assert.ok(pageSwitch !== undefined, 'the plugin settings panel carries the visual-effects switch')
  effectsSwitch(tree, app).props.onChange(); tree = app.draw(app.api.Shell, props)
  assert.equal(tree.props['data-ofm-effects'], 'on')
  assert.equal(flatten(tree).filter(node => node?.props?.className === 'ofm_aurora').length, 0, 'workspace uses a plain background in either effects mode')
  assert.equal(workspace(tree).children[0].type, freePage.type)
  assert.equal(workspace(tree).children[0].props.data, props.data)
  assert.equal(storage.get('ofm.visualEffects'), 'on')
  // The disclaimer read belongs to the shell's own mount, not to this switch.
  assert.equal(app.calls.filter(call => call.endpoint !== '/disclaimer').length, 0, 'a visual switch must not call the backend')
  app.dispose()
  const reopened = boot({ storage }), nextProps = shellProps(reopened)
  tree = reopened.draw(reopened.api.Shell, nextProps)
  assert.equal(tree.props['data-ofm-effects'], 'on')
  effectsSwitch(tree, reopened).props.onChange(); tree = reopened.draw(reopened.api.Shell, nextProps)
  assert.equal(tree.props['data-ofm-effects'], 'off'); assert.equal(storage.get('ofm.visualEffects'), 'off')
  reopened.dispose()
})
await check('a blocked preference store still allows toggling; hidden pages pause and visibility listeners clean up', () => {
  const app = boot({ failStorage: true }), props = shellProps(app)
  let tree = app.draw(app.api.Shell, props)
  assert.equal(tree.props['data-ofm-active'], 'true')
  effectsSwitch(tree, app).props.onChange(); tree = app.draw(app.api.Shell, props)
  assert.equal(tree.props['data-ofm-effects'], 'on')
  app.document.hidden = true; app.document.dispatchEvent({ type: 'visibilitychange' })
  tree = app.draw(app.api.Shell, props); assert.equal(tree.props['data-ofm-active'], 'false')
  app.document.hidden = false; app.document.dispatchEvent({ type: 'visibilitychange' })
  tree = app.draw(app.api.Shell, props); assert.equal(tree.props['data-ofm-active'], 'true')
  app.dispose()
})
await check('aquarium retains its bounded level, accessibility and animated contents with decoration disabled', () => {
  const app = boot(), tank = app.api.Tank({ pct: 143, label: 'fixture availability' })
  assert.equal(tank.props.style['--lvl'], '100%'); assert.equal(tank.props.role, 'img')
  assert.equal(tank.props['aria-label'], 'fixture availability')
  const nodes = flatten(tank)
  for (const [prefix, count] of [['ofm_fish ', 3], ['ofm_bubble ', 5], ['ofm_wave ', 2]]) {
    assert.equal(nodes.filter(node => node?.props?.className?.startsWith(prefix)).length, count)
  }
  assert.equal(app.api.Tank({ pct: null }), null); app.dispose()
})
await check('disabled decorative number motion schedules no animation frame', () => {
  const app = boot()
  assert.equal(app.draw(() => app.api.useCountUp(234, false)), 234)
  assert.equal(app.frames.size, 0); app.dispose()
})

await check('empty or offscreen aquariums pause, filled visible aquariums resume, and observers disconnect', () => {
  const app = boot({ observeVisibility: true })
  let tree = app.draw(app.api.Tank, { pct: 60 })
  assert.equal(tree.props['data-ofm-motion'], 'on'); assert.equal(app.observers.length, 1)
  const observer = app.observers[0]
  observer.callback([{ isIntersecting: false }]); tree = app.draw(app.api.Tank, { pct: 60 })
  assert.equal(tree.props['data-ofm-motion'], 'off')
  observer.callback([{ isIntersecting: true }]); tree = app.draw(app.api.Tank, { pct: 60 })
  assert.equal(tree.props['data-ofm-motion'], 'on')
  tree = app.draw(app.api.Tank, { pct: 0 })
  assert.equal(tree.props['data-ofm-motion'], 'off'); assert.equal(tree.props.style['--lvl'], '0%')
  assert.equal(observer.disconnected, true)
  tree = app.draw(app.api.Tank, { pct: 30 }); assert.equal(tree.props['data-ofm-motion'], 'on')
  app.dispose(); assert.equal(app.observers[1].disconnected, true)
})

await check('the disclaimer renders both excluded channels and acknowledges through the backend', () => {
  const app = boot({ fetchImpl: endpoint => endpoint === '/disclaimer'
    ? { version: 1, title: '使用须知与免责声明', subtitle: '关于本插件未提供的渠道',
      intro: '个人学习与技术研究项目', accept: '我已阅读并了解', reopen: '查看免责声明',
      sections: [{ id: 'excluded', heading: '本插件不提供这些渠道', body: '不含 WorkBuddy 与华为云 Huawei Cloud MaaS' }],
      acknowledged: false }
    : {} })
  const tree = app.draw(app.api.Disclaimer, { t: app.t, copy: {
    version: 1, title: '使用须知与免责声明', subtitle: '关于本插件未提供的渠道',
    intro: '个人学习与技术研究项目', accept: '我已阅读并了解', reopen: '查看免责声明',
    sections: [{ id: 'excluded', heading: '本插件不提供这些渠道', body: '不含 WorkBuddy 与华为云 Huawei Cloud MaaS' }],
  }, onClose() {} })
  const text = flatten(tree).filter(node => typeof node === 'string').join(' ')
  assert.match(text, /WorkBuddy/, 'the excluded channel is named')
  assert.match(text, /Huawei Cloud/, 'the second excluded channel is named')
  assert.match(text, /个人学习/, 'the project states its purpose')
  assert.ok(flatten(tree).some(node => node?.props?.role === 'dialog'), 'it is a modal dialog')
  // The accept button writes the acknowledgement, then closes.
  let closed = false
  const app2 = boot()
  const tree2 = app2.draw(app2.api.Disclaimer, { t: app2.t, copy: {
    version: 1, title: 'T', subtitle: 'S', intro: 'I', accept: 'OK', reopen: 'R', sections: [],
  }, onClose() { closed = true } })
  const accept = flatten(tree2).find(node => node?.props?.onClick && node?.props?.disabled === false)
  assert.ok(accept, 'an accept control exists')
  accept.props.onClick()
  assert.ok(app2.calls.some(call => call.endpoint === '/disclaimer/ack'), 'acknowledgement is posted')
  app.dispose(); app2.dispose()
})

console.log(checks + ' plugin benchmark UI checks passed')
