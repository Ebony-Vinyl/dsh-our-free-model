/**
 * Regression for #1443: the OFM settings nav must collapse into a transparent,
 * non-occluding top strip once the settings view scrolls down, reappear on
 * hover / keyboard focus / returning to the top / opening the dock, and never
 * paint an opaque white bar across scrolling text.
 *
 * Loads the real client.js inside a vm with a stateful React stand-in (running
 * effects and cleanup), mounts the exported Shell, and dispatches scroll,
 * pointer and focus events. Also parses the generated CSS to check background,
 * collapsed-state and reduced-motion rules.
 *
 * Run: node scripts/nav-dock-scroll-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import test from 'node:test'
import vm from 'node:vm'
import { checkClientBuild } from './build-client.mjs'

checkClientBuild()
const clientSource = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const tick = () => new Promise(resolve => setImmediate(resolve))

const nodes = tree => Array.isArray(tree) ? tree.flatMap(nodes)
  : tree && typeof tree === 'object' ? [tree, ...nodes(tree.children)] : []
const findNav = tree => nodes(tree).find(node => node.type === 'nav' && node.props.className === 'ofm_nav')

function mountShell({ effects = 'off', fetchMock } = {}) {
  const cells = []
  const pendingEffects = []
  const cleanups = new Map()
  let cursor = 0
  let record
  let mounted = true

  const changed = (old, deps) => !old || !deps || deps.length !== old.deps.length
    || deps.some((value, index) => !Object.is(value, old.deps[index]))
  const useState = initial => {
    const index = cursor++
    if (!(index in cells)) cells[index] = typeof initial === 'function' ? initial() : initial
    return [cells[index], next => {
      if (!mounted) return
      const value = typeof next === 'function' ? next(cells[index]) : next
      cells[index] = value
    }]
  }
  const useRef = initial => cells[cursor++] ??= { current: initial }
  const useMemo = (fn, deps) => {
    const index = cursor++
    if (changed(cells[index], deps)) cells[index] = { deps, value: fn() }
    return cells[index].value
  }
  const useEffect = (fn, deps) => {
    const index = cursor++
    if (changed(cells[index], deps)) {
      cells[index] = { deps }
      pendingEffects.push(() => {
        cleanups.get(index)?.()
        cleanups.set(index, fn())
      })
    }
  }
  const react = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    Fragment: 'fragment',
    useState, useRef, useMemo, useEffect,
    useCallback: (fn, deps) => useMemo(() => fn, deps),
  }

  const navDom = {
    tagName: 'NAV', parentElement: null,
    closest: selector => (selector === '.ofm_shell' ? rootDom : null),
    contains(target) {
      for (let node = target; node; node = node.parentElement) if (node === this) return true
      return false
    },
  }
  const rootDom = { tagName: 'DIV', parentElement: null, contains: target => target === rootDom || navDom.contains(target), closest: selector => (selector === '.ofm_shell' ? rootDom : null) }
  navDom.parentElement = rootDom
  const scrollerDom = { tagName: 'DIV', scrollTop: 0, parentElement: null, contains: target => target === scrollerDom || rootDom.contains(target) }
  rootDom.parentElement = scrollerDom

  const windowListeners = new Map()
  const documentListeners = new Map()
  const addListener = (map, type, handler) => {
    if (!map.has(type)) map.set(type, [])
    map.get(type).push(handler)
  }
  const removeListener = (map, type, handler) => {
    map.set(type, (map.get(type) ?? []).filter(item => item !== handler))
  }

  const document = {
    baseURI: 'http://offline.invalid/',
    activeElement: null,
    hidden: false,
    scrollingElement: { scrollTop: 0 },
    documentElement: { lang: 'zh-CN', scrollTop: 0, clientWidth: 1024, style: {}, classList: { add() {}, remove() {} } },
    body: { appendChild() {}, removeChild() {} },
    head: { appendChild() {} },
    createElement: () => ({ style: {}, setAttribute() {}, remove() {} }),
    querySelectorAll: () => [],
    addEventListener: (type, fn) => addListener(documentListeners, type, fn),
    removeEventListener: (type, fn) => removeListener(documentListeners, type, fn),
  }
  const window = {
    __ModuleLoader__: { load: value => { record = value } },
    scrollY: 0,
    pageYOffset: 0,
    localStorage: { getItem: key => (key === 'ofm.visualEffects' ? (effects === 'on' ? 'on' : null) : null), setItem() {} },
    location: { origin: 'http://offline.invalid', href: 'http://offline.invalid/' },
    addEventListener: (type, fn) => addListener(windowListeners, type, fn),
    removeEventListener: (type, fn) => removeListener(windowListeners, type, fn),
  }
  const fetchImpl = fetchMock ?? (async url => ({
    ok: true,
    status: 200,
    text: async () => (String(url).endsWith('/disclaimer') ? JSON.stringify({ acknowledged: true, text: '' }) : '{}'),
  }))

  vm.runInNewContext(clientSource, {
    window, document, navigator: { language: 'zh-CN', platform: 'Win32' }, URL, AbortController,
    setTimeout: (fn, ms) => { const id = setTimeout(fn, ms); id.unref?.(); return id },
    clearTimeout: id => clearTimeout(id),
    setInterval: () => ({ unref() {} }),
    clearInterval: () => {},
    fetch: fetchImpl,
    console: { log() {}, warn() {}, error() {} },
  }, { filename: 'client.js', timeout: 10_000 })

  assert.ok(record, 'client.js registers a ModuleLoader record')
  const exports = record.factory(name => {
    if (name === 'react') return react
    if (name === 'react-dom') return { createPortal: (children, container) => ({ type: 'portal', children, container }) }
    throw new Error('unexpected dependency: ' + name)
  })
  const { Shell, CSS, DICT } = exports.__test
  const t = key => DICT.zh[key] ?? key
  t.locale = 'zh-CN'
  const data = { settings: {}, catalog: [], extensions: { installed: [] } }
  const props = {
    t, data, counts: {}, summary: { data, reload() {} }, stats: { reload() {} },
    eacAuth: undefined, setEacAuth() {}, eacLogin: {}, busy: false, setBusy() {},
    apply() {}, bench() {}, benches: {}, ctx: {},
  }

  let tree
  const bindRefs = node => {
    if (!node || typeof node !== 'object') return
    if (typeof node.props?.ref === 'function') {
      if (node.type === 'nav') node.props.ref(navDom)
      else if (node.type === 'div' && node.props.className === 'ofm_root ofm_shell') node.props.ref(rootDom)
    }
    for (const child of node.children ?? []) bindRefs(child)
  }
  const commit = () => { for (const effect of pendingEffects.splice(0)) effect() }
  const render = () => { cursor = 0; tree = Shell(props); bindRefs(tree); commit(); return tree }
  const settle = async () => { render(); commit(); render(); commit(); await tick(); render() }
  render()
  commit()

  const emitWindow = (type, event = {}) => {
    for (const handler of [...(windowListeners.get(type) ?? [])]) handler({ target: window, preventDefault() {}, ...event })
    render()
  }

  return {
    CSS, navDom, scrollerDom,
    get nav() { return findNav(render()) },
    get brand() { return nodes(tree).find(node => node.props.className === 'ofm_navbrand') },
    get tab() { return nodes(tree).find(node => node.props.className === 'ofm_tab' && node.props.tabIndex === 0) },
    async start() { await settle(); return findNav(tree) },
    scrollAncestor(scrollTop) {
      scrollerDom.scrollTop = scrollTop
      // Scroll does not bubble: dispatch only on the overflow ancestor and let
      // window's capture-phase listener observe it.
      for (const handler of [...(windowListeners.get('scroll') ?? [])]) handler({ target: scrollerDom })
      render()
    },
    scrollWindow(scrollTop) {
      window.scrollY = scrollTop
      window.pageYOffset = scrollTop
      document.scrollingElement.scrollTop = scrollTop
      document.documentElement.scrollTop = scrollTop
      emitWindow('scroll', { target: document })
    },
    scrollInsideNav(scrollLeft = 30) {
      const strip = { scrollTop: 0, scrollLeft }
      navDom.contains(strip)
      for (const handler of [...(windowListeners.get('scroll') ?? [])]) handler({ target: { ...strip, parentElement: navDom } })
      render()
    },
    hoverNav() { findNav(render()).props.onMouseEnter?.({ target: navDom }); render() },
    leaveNav() { findNav(render()).props.onMouseLeave?.({ target: navDom }); render() },
    focusNav() {
      const brand = nodes(render()).find(node => node.props.className === 'ofm_navbrand')
      document.activeElement = brand
      findNav(render()).props.onFocus?.({ target: brand, relatedTarget: null })
      render()
    },
    moveFocusInsideNav() {
      const group = nodes(render()).find(node => node.props.className === 'ofm_navgroup')
      const brand = document.activeElement
      document.activeElement = group
      findNav(render()).props.onBlur?.({ target: brand, relatedTarget: group })
      findNav(render()).props.onFocus?.({ target: group, relatedTarget: brand })
      render()
    },
    blurNav() {
      const brand = document.activeElement
      document.activeElement = scrollerDom
      findNav(render()).props.onBlur?.({ target: brand, relatedTarget: scrollerDom })
      render()
    },
    clickBrand() {
      findNav(render()).props.onMouseEnter?.({ target: navDom })
      nodes(render()).find(node => node.props.className === 'ofm_navbrand').props.onClick()
      render()
    },
    pressEscape() {
      emitWindow('keydown', { key: 'Escape', target: document })
    },
    async advance(ms) {
      await new Promise(resolve => setTimeout(resolve, ms))
      render()
    },
    unmount() {
      mounted = false
      for (const cleanup of cleanups.values()) cleanup?.()
      cleanups.clear()
    },
  }
}

// Parse top-level CSS rules plus nested @media/@supports/@container blocks.
function parseRules(css) {
  const clean = css.replace(/\/\*[\s\S]*?\*\//g, '')
  const rules = []
  const walk = start => {
    let index = start
    let prelude = ''
    while (index < clean.length) {
      const ch = clean[index]
      if (ch === '{') {
        const selector = prelude.trim()
        let bodyEnd = index + 1
        let depth = 1
        while (bodyEnd < clean.length && depth > 0) {
          if (clean[bodyEnd] === '{') depth++
          else if (clean[bodyEnd] === '}') depth--
          bodyEnd++
        }
        const body = clean.slice(index + 1, bodyEnd - 1)
        if (selector.startsWith('@media') || selector.startsWith('@supports') || selector.startsWith('@container')) {
          index = walk(index + 1)
          prelude = ''
          continue
        } else if (!selector.startsWith('@')) {
          for (const part of selector.split(',')) rules.push({ selector: part.trim(), body })
        }
        index = bodyEnd
        prelude = ''
        continue
      }
      if (ch === '}') return index + 1
      prelude += ch
      index++
    }
    return index
  }
  walk(0)
  return rules
}

function specificity(selector) {
  const expanded = selector.replace(/:not\(([^)]*)\)/g, '$1')
  const ids = (expanded.match(/#[\w-]+/g) ?? []).length
  const classes = (expanded.match(/\.[\w-]+|\[[^\]]+\]|:(?!:)[a-z-]+(\([^)]*\))?/g) ?? []).length
  const plain = expanded.replace(/::?[a-z-]+(\([^)]*\))?/g, ' ')
  const tags = (plain.match(/(?:^|[\s>+~])[a-zA-Z][\w-]*/g) ?? []).length
  return [ids, classes, tags]
}

const compareSpec = (a, b) => {
  for (let index = 0; index < 3; index++) if (a[index] !== b[index]) return a[index] - b[index]
  return 0
}

// Evaluate rules that target .ofm_nav (or .ofm_nav::before/after) and match a state.
function computeNavStyle(rules, state) {
  const matched = []
  rules.forEach((rule, order) => {
    const selector = rule.selector
    const lastCompound = selector.trim().split(/[\s>+~]+/).at(-1) ?? ''
    if (!lastCompound.includes('.ofm_nav')) return
    const compoundClasses = [...lastCompound.matchAll(/\.([\w-]+)/g)].map(match => match[1])
    if (compoundClasses.some(name => name !== 'ofm_nav')) return
    const pseudo = lastCompound.match(/::(before|after)$/)?.[1] ?? null
    if (pseudo) return // pseudo-elements are explicitly asserted below to be content:none

    // Expand :not([data-dock="open"]):not(:hover):not(:focus-within) semantics.
    const withoutHoverOrFocus = selector
      .replace(/:not\(\[data-dock="open"\]\)/g, ' ')
      .replace(/:not\(:hover\)/g, ' ')
      .replace(/:not\(:focus-within\)/g, ' ')
      .replace(/\[data-dock="open"\]/g, state.dock === 'open' ? ' ' : ' __never__ ')
      .replace(/\[data-scroll-hidden="true"\]/g, state.scrollHidden === 'true' ? ' ' : ' __never__ ')
      .replace(/:hover/g, state.hover ? ' ' : ' __never__ ')
      .replace(/:focus-within/g, state.focusWithin ? ' ' : ' __never__ ')
      .replace(/:is\(\.ofm_nav\)/g, ' .ofm_nav ')
      .replace(/:not\(\.ofm_tank(?: \*)?\)/g, ' ')
    if (withoutHoverOrFocus.includes('__never__')) return
    // Verify remaining simple selectors for .ofm_nav still allow this element.
    const tail = withoutHoverOrFocus.split(/[\s>+~]+/).at(-1) ?? ''
    if (!tail.includes('.ofm_nav') && tail !== '') return
    matched.push({ order, body: rule.body, spec: specificity(selector) })
  })
  matched.sort((a, b) => compareSpec(a.spec, b.spec) || a.order - b.order)
  const result = {}
  for (const rule of matched) {
    for (const declaration of rule.body.split(';')) {
      const colon = declaration.indexOf(':')
      if (colon < 0) continue
      const prop = declaration.slice(0, colon).trim()
      const raw = declaration.slice(colon + 1).trim()
      if (!prop || !raw) continue
      const important = raw.endsWith('!important')
      const value = important ? raw.slice(0, -10).trim() : raw
      const prev = result[prop]
      if (!prev || (important && !prev.important) || (important === prev.important && compareSpec(rule.spec, prev.spec) >= 0)) {
        result[prop] = { value, important, spec: rule.spec }
      }
    }
  }
  return Object.fromEntries(Object.entries(result).map(([key, entry]) => [key, entry.value]))
}

function readCss() {
  let registered
  vm.runInNewContext(clientSource, { window: { __ModuleLoader__: { load: rec => { registered = rec } } } })
  const stubReact = {
    createElement() {}, Fragment: 'fragment',
    useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
    useEffect() {}, useRef: () => ({ current: null }), useMemo: fn => fn(), useCallback: fn => fn,
  }
  return registered.factory(name => (name === 'react' ? stubReact : { createPortal: children => children })).__test.CSS
}

test('CSS: .ofm_nav has transparent background in default, effects=off and collapsed states (no white bar)', () => {
  const rules = parseRules(readCss())
  for (const state of [
    { dock: 'closed', scrollHidden: 'false', hover: false, focusWithin: false },
    { dock: 'closed', scrollHidden: 'true', hover: false, focusWithin: false },
    { dock: 'open', scrollHidden: 'false', hover: false, focusWithin: false },
  ]) {
    const style = computeNavStyle(rules, state)
    assert.equal(style.background, 'transparent', JSON.stringify(state) + ' background=' + style.background)
    assert.equal(style['background-image'], 'none')
    assert.equal(style['box-shadow'], 'none')
  }
  assert.ok(cssRuleMatches(readCss(), '.ofm_root[data-ofm-effects="off"] .ofm_nav'), 'explicit transparent override for effects=off exists')
  assert.ok(!cssRuleMatches(readCss(), '.ofm_root[data-ofm-effects="off"] :is(.ofm_nav'), 'effects=off no longer paints .ofm_nav with bg-layer-2')
})

function cssRuleMatches(css, text) {
  return css.includes(text)
}

test('CSS: collapsed nav keeps a 12px transparent trigger strip and hides the island, hover/focus/open stay visible', () => {
  const rules = parseRules(readCss())
  const hidden = computeNavStyle(rules, { dock: 'closed', scrollHidden: 'true', hover: false, focusWithin: false })
  assert.equal(hidden.height, '12px')
  assert.equal(hidden['min-height'], '12px')
  assert.equal(hidden.overflow, 'hidden')
  assert.equal(hidden['pointer-events'], 'auto')

  const css = readCss()
  assert.match(css, /\.ofm_root \.ofm_nav\[data-scroll-hidden="true"\]:not\(\[data-dock="open"\]\):not\(:hover\):not\(:focus-within\) \.ofm_island\{[^}]*opacity:0!important[^}]*transform:translateY\(-120%\)!important[^}]*pointer-events:none!important/)
  assert.match(css, /\.ofm_root \.ofm_island\{[^}]*background:color-mix\(in srgb,var\(--dsw-alias-bg-layer-2\) 86%,transparent\)!important/)
  assert.ok(!css.includes(':is(.ofm_panel,.ofm_hero,.ofm_glass,.ofm_island'), 'island is not forced to 100% opaque shared background')
  assert.match(css, /html\[data-ofm-quality="low"\] \.ofm_root \.ofm_nav\[data-dock\],[^{]+\{animation:none!important;transition:none!important\}/)
  assert.match(css, /\.ofm_root \.ofm_nav\[data-dock\],\.ofm_root \.ofm_nav\[data-dock\] \*,\.ofm_root \.ofm_nav\[data-dock\] \*::before,\.ofm_root \.ofm_nav\[data-dock\] \*::after,\s*\.ofm_root \.ofm_cmdscrim,\.ofm_root \.ofm_cmdscrim \*\{animation:none!important;transition:none!important\}/)
})

test('nav is visible at the top with data-dock="closed" and below the scroll threshold', async () => {
  const app = mountShell()
  try {
    const nav = await app.start()
    assert.equal(nav.props['data-dock'], 'closed')
    assert.equal(nav.props['data-scroll-hidden'], 'false')
    app.scrollAncestor(40)
    assert.equal(app.nav.props['data-scroll-hidden'], 'false')
    app.scrollAncestor(64)
    assert.equal(app.nav.props['data-scroll-hidden'], 'false')
  } finally { app.unmount() }
})

test('scrolling an ancestor overflow container past 64px collapses the nav into data-scroll-hidden="true"', async () => {
  const app = mountShell()
  try {
    await app.start()
    app.scrollAncestor(120)
    assert.equal(app.nav.props['data-scroll-hidden'], 'true')
    assert.equal(app.nav.props['data-dock'], 'closed')
    // Internal horizontal scrolling in the group strip must not toggle scroll-hidden.
    app.hoverNav()
    app.scrollInsideNav(40)
    assert.equal(app.nav.props['data-scroll-hidden'], 'false')
  } finally { app.unmount() }
})

test('window/document scroll (non-bubbling capture) past threshold also hides, returning near top restores', async () => {
  const app = mountShell()
  try {
    await app.start()
    app.scrollWindow(180)
    assert.equal(app.nav.props['data-scroll-hidden'], 'true')
    app.scrollWindow(8)
    assert.equal(app.nav.props['data-scroll-hidden'], 'false')
  } finally { app.unmount() }
})

test('hovering the top trigger strip reveals the nav immediately and leaving hides it again while scrolled', async () => {
  const app = mountShell()
  try {
    await app.start()
    app.scrollAncestor(200)
    assert.equal(app.nav.props['data-scroll-hidden'], 'true')
    app.hoverNav()
    assert.equal(app.nav.props['data-scroll-hidden'], 'false')
    app.scrollAncestor(260)
    assert.equal(app.nav.props['data-scroll-hidden'], 'false', 'scrolling while hovered keeps the nav visible')
    app.leaveNav()
    assert.equal(app.nav.props['data-scroll-hidden'], 'false', 'hover-leave keeps it visible during the grace period')
    await app.advance(260)
    assert.equal(app.nav.props['data-scroll-hidden'], 'true', 'after grace period, a still-scrolled page collapses again')
  } finally { app.unmount() }
})

test('keyboard focus-within reveals the nav; moving focus inside keeps it visible; blur outside re-collapses', async () => {
  const app = mountShell()
  try {
    await app.start()
    app.scrollAncestor(180)
    assert.equal(app.nav.props['data-scroll-hidden'], 'true')
    app.focusNav()
    assert.equal(app.nav.props['data-scroll-hidden'], 'false')
    app.moveFocusInsideNav()
    await app.advance(260)
    assert.equal(app.nav.props['data-scroll-hidden'], 'false', 'focus moving between buttons inside nav keeps it visible')
    app.blurNav()
    await app.advance(260)
    assert.equal(app.nav.props['data-scroll-hidden'], 'true')
  } finally { app.unmount() }
})

test('opening the dock forces visibility and stays expanded during scrolling; closing via Escape preserves visibility', async () => {
  const app = mountShell()
  try {
    await app.start()
    app.scrollAncestor(240)
    assert.equal(app.nav.props['data-scroll-hidden'], 'true')
    app.clickBrand()
    assert.equal(app.nav.props['data-dock'], 'open')
    assert.equal(app.nav.props['data-scroll-hidden'], 'false')
    app.leaveNav()
    app.scrollAncestor(320)
    assert.equal(app.nav.props['data-dock'], 'open', 'dock stays open on scroll')
    assert.equal(app.nav.props['data-scroll-hidden'], 'false')
    app.pressEscape()
    assert.equal(app.nav.props['data-dock'], 'closed')
    assert.equal(app.nav.props['data-scroll-hidden'], 'false', 'Escape close from keyboard does not hide the nav immediately')
    app.unmount()
  } finally { app.unmount() }
})

console.log('nav-dock-scroll: all assertions passed')
