/** Model listing and benchmark UI regressions, using real client callbacks. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import vm from 'node:vm'

const source = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  .replace('exports.__test = {', 'exports.__test = { SettingsPage, ModelCard, Roster, Tank, Dialog, useCountUp, freePoolView,')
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
  let bundle, cursor = 0, tree, dirty = true
  const cells = [], effects = [], listeners = new Map(), frames = new Map(), timers = [], calls = [], observers = []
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
    useId: () => 'fixture-id',
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }), Fragment: 'fragment',
    useState(initial) {
      const index = cursor++
      if (!(index in cells)) cells[index] = { value: typeof initial === 'function' ? initial() : initial }
      return [cells[index].value, value => { cells[index].value = typeof value === 'function' ? value(cells[index].value) : value; dirty = true }]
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
  react.useLayoutEffect = react.useEffect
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
      return { ok: value.httpOk !== false, status: value.status, text: async () => JSON.stringify(value.httpOk === false ? { error: value.error } : value) }
    },
  })
  const plugin = bundle.factory(name => name === 'react' ? react : { createPortal: (children, host) => ({ children, host }) })
  const api = plugin.__test
  const t = Object.assign(key => api.DICT.zh[key] ?? key, { locale: 'zh-CN' })
  const draw = (component = api.SettingsPage, props = { t }) => {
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
    dispose() { for (const cell of cells) cell?.cleanup?.() },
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
    assert.equal(app.api.freePoolView(tree.props.data).counts.available, 0, 'listing must not enter the confirmed-available count')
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
await check('a failed benchmark releases its busy state, localizes the reason and keeps the backend text behind a disclosure', async () => {
  const app = boot({ fetchImpl: endpoint => endpoint === '/summary' ? { catalog: [], settings: {} }
    : endpoint === '/bench' ? { httpOk: false, status: 502, error: 'transport-unavailable' } : {} })
  const draw = () => app.draw(app.api.SettingsPage, { t: app.t })
  draw(); await tick(); const tree = draw(); await tree.props.bench({ id: 'fixture' }); await tick()
  const result = draw().props.benches.fixture
  assert.equal(result.running, false)
  assert.equal(result.failure.reason, app.t('bench.reason.generic'))
  assert.equal(result.failure.detail, 'transport-unavailable')
  const model = { id: 'fixture', name: 'Fixture', route: 'our-free-model', availability: 'available', availabilitySource: 'listing' }
  const roster = flatten(app.api.Roster({ summary: { catalog: [model], settings: {} }, benches: { fixture: result }, t: app.t, onBench() {} }))
  const cardNode = roster.find(node => node?.type === app.api.ModelCard)
  assert.ok(cardNode, 'Roster renders the benchmarked model')
  assert.deepEqual(cardNode.props.bench.failure, result.failure)
  const card = flatten(app.api.ModelCard(cardNode.props))
  const disclosure = card.find(node => node?.type === 'details' && node.props?.className === 'ofm_benchfailure')
  assert.ok(disclosure, 'the model card renders the failure disclosure')
  assert.ok(!disclosure.props.open, 'the technical detail is collapsed by default')
  assert.ok(flatten(disclosure).includes(app.t('bench.failed') + ' · ' + app.t('bench.reason.generic')))
  assert.ok(flatten(disclosure).includes(app.t('bench.diagnostic')))
  assert.ok(flatten(disclosure).includes('transport-unavailable'))
  assert.ok(app.calls.filter(call => call.endpoint === '/summary').length >= 2); app.dispose()
})

await check('a connection failure reads as a Chinese network reason while the raw error stays available', async () => {
  const raw = 'our-free-model: upstream request failed: fetch failed — connect ECONNREFUSED 127.0.0.1:1'
  const app = boot({ fetchImpl: endpoint => endpoint === '/summary' ? { catalog: [], settings: {} }
    : endpoint === '/bench' ? { httpOk: false, error: raw } : {} })
  const draw = () => app.draw(app.api.SettingsPage, { t: app.t })
  draw(); await tick(); const tree = draw(); await tree.props.bench({ id: 'fixture' }); await tick()
  const result = draw().props.benches.fixture
  assert.equal(result.failure.reason, app.t('bench.reason.network'))
  assert.equal(result.failure.detail, raw)
  const card = flatten(app.api.ModelCard({ model: { id: 'fixture', name: 'Fixture' }, t: app.t, bench: result, onBench() {} }))
  assert.ok(card.includes(app.t('bench.failed') + ' · ' + app.t('bench.reason.network')))
  const disclosure = card.find(node => node?.type === 'details')
  assert.ok(disclosure && !disclosure.props.open, 'the raw error stays collapsed by default')
  assert.ok(flatten(disclosure).includes(raw), 'the raw error remains available inside the disclosure')
  app.dispose()
})

const shellProps = app => ({ t: app.t, data: { catalog: [], settings: {} }, counts: {}, summary: {}, stats: {} })
const effectsSwitch = (tree, app) => flatten(tree).find(node => node?.props?.label === app.t('effects.enabled'))
// The workspace panel is addressed by its own class, not by being the last
// child: the shell also renders a footer after it.
const workspace = tree => tree.children.find(node => node?.props?.className === 'ofm_workspace')
await check('visual effects default off, toggle immediately, survive remount and do not change model settings', () => {
  const storage = new Map([['ofm.tab', 'free']]), app = boot({ storage }), props = shellProps(app)
  let tree = app.draw(app.api.Shell, props)
  assert.equal(tree.props['data-ofm-effects'], 'off')
  assert.equal(flatten(tree).filter(node => node?.props?.className === 'ofm_aurora').length, 0)
  const freePage = workspace(tree).children[0]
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

await check('the disclaimer renders both excluded channels and acknowledges through the backend', async () => {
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
  assert.equal(tree.type, app.api.Dialog, 'the disclaimer uses the host-safe dialog')
  assert.equal(tree.props.open, true)
  const modal = app.draw(app.api.Dialog, { ...tree.props, open: false, children: tree.children })
  assert.equal(modal.type, 'dialog')
  assert.equal(modal.props['aria-modal'], true)
  // The accept button writes the acknowledgement, then closes.
  let closed = false
  const app2 = boot()
  const tree2 = app2.draw(app2.api.Disclaimer, { t: app2.t, copy: {
    version: 1, title: 'T', subtitle: 'S', intro: 'I', accept: 'OK', reopen: 'R', sections: [],
  }, onClose() { closed = true } })
  const accept = flatten(tree2).find(node => node?.props?.onClick && node?.props?.disabled === false)
  assert.ok(accept, 'an accept control exists')
  await accept.props.onClick()
  assert.ok(app2.calls.some(call => call.endpoint === '/disclaimer/ack'), 'acknowledgement is posted')
  assert.equal(closed, true, 'the notice closes after acknowledgement')
  app.dispose(); app2.dispose()
})

console.log(checks + ' plugin benchmark UI checks passed')
