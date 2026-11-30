/** Atlas plugin shell, exercised through the registered DSH settings slot. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { loadChromium, loadPlaywright } from './lib/playwright.mjs'

const hostEdge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const executablePath = process.env.OFM_BROWSER_EXECUTABLE || (fs.existsSync(hostEdge) ? hostEdge : undefined)
const chromium = executablePath ? loadPlaywright()?.chromium : loadChromium()
const uiRequire = createRequire(new URL('../packages/standalone/package.json', import.meta.url))
let esbuild
try { esbuild = uiRequire('esbuild') } catch {}
if (!chromium || !esbuild) {
  if (process.env.OFM_PLAYWRIGHT_MODULE || process.env.OFM_BROWSER_EXECUTABLE) throw new Error('Configured plugin browser dependencies are unavailable')
  console.log('skip plugin-nav-layout-ui: requires Playwright and standalone esbuild/React dependencies')
  process.exit(0)
}

const react = await esbuild.build({
  stdin: {
    contents: "import * as React from 'react';import * as ReactDOM from 'react-dom';import{createRoot}from'react-dom/client';window.React=React;window.ReactDOM=ReactDOM;window.mountReact=createRoot;",
    resolveDir: fileURLToPath(new URL('../packages/standalone/', import.meta.url)),
  },
  bundle: true, write: false, format: 'iife', minify: true,
  define: { 'process.env.NODE_ENV': '"production"' },
})
const client = fs.readFileSync(new URL('../client.js', import.meta.url))
const origin = 'http://ofm-plugin.test'
const html = `<!doctype html><html lang="en" data-theme="light"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1"><title>DSH Settings</title>
<style>body{margin:0}#root{max-width:1100px;margin-inline:auto}</style></head><body>
<div id="root"></div><input id="host-search" aria-label="Host search">
<script src="/react.js"></script><script>
window.__ModuleLoader__ = { load: def => window.plugin = def.factory(name => name === 'react' ? React : ReactDOM) };
</script><script src="/client.js"></script><script>
let Section;
plugin.apply({
  effect(fn, label) { if (label.endsWith('dictionaries') || label.endsWith('styles')) fn() },
  locale: { register() {}, getLocale: () => ({ active: 'en' }), bind: () => key => plugin.__test.DICT.en[key] },
  slots: { inject: (_slot, register) => register(), register(config, View) {
    if (config.name === 'settings.section') Section = View;
  } },
  get() { return null },
});
const mount = mountReact(document.getElementById('root'));
mount.render(React.createElement(Section, { t: key => plugin.__test.DICT.en[key] }));
</script></body></html>`
const legacy = ['free', 'eac', 'channels', 'aggregate', 'workspace', 'extensions', 'saver', 'routing', 'ledger', 'logs', 'gateway', 'upgrade', 'picks']
const spaceOrder = ['观察', '连接', '目录', '扩展', '系统']
const shell = '.ofm_shell'
const main = '#ofm-workspace'
const drawer = 'dialog.ofm_drawer[open]'
const commands = 'dialog:not(.ofm_drawer)[open]'

const browser = await chromium.launch({ headless: true, executablePath })
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' })
const page = await context.newPage()
const errors = []
page.on('pageerror', error => errors.push(error.message))
page.setDefaultTimeout(6000)
let summaryStatus = 200
let applying = false
let rows = []
let statsStatus = 200
let extensions = []
let respondToSummary = true
let summaryPending
let nativeEnabled = false
let nativeCloses = 0
let nativeStatus = 200
let nativeError = ''
let holdStats = false
let statsPending = []
let forwardRunning = false
let nativeItems = 1
const nativeId = 'plugin:fixture:pages:usage'
const longTitle = '这是一个需要在三百二十像素宽度连续换行且不遮挡导航的中文扩展页面标题'.repeat(2)

await page.route('**/*', async route => {
  const url = new URL(route.request().url())
  if (url.origin !== origin) return route.abort()
  if (url.pathname === '/') return route.fulfill({ contentType: 'text/html; charset=utf-8', body: html })
  if (url.pathname === '/react.js') return route.fulfill({ contentType: 'application/javascript', body: react.outputFiles[0].text })
  if (url.pathname === '/client.js') return route.fulfill({ contentType: 'application/javascript', body: client })
  const api = url.pathname.replace('/api/our-free-model', '')
  const send = (json, status = 200) => route.fulfill({ json, status })
  if (api === '/summary') {
    if (!respondToSummary) {
      await new Promise(resolve => { summaryPending = resolve })
    }
    const snapshot = {
      catalog: [], laneAvailable: false, extensions: { installed: extensions }, update: { applying },
      settings: { forward: { running: forwardRunning, host: '127.0.0.1', actualPort: 4321 } },
    }
    return send(summaryStatus === 200 ? snapshot : { error: 'Private upstream diagnostic' }, summaryStatus)
  }
  if (api === '/stats') {
    const responseRows = rows
    if (holdStats) await new Promise(resolve => statsPending.push(resolve))
    return send({
      days: responseRows, models: responseRows.length ? [{ model: 'fixture/model', name: '用量排版测试模型', input: 200, output: 31, reasoning: 0, calls: 1 }] : [],
      grand: { input: 200, output: 31, reasoning: 0 },
    }, statsStatus)
  }
  if (api === '/eac/status') return send({ available: false, authorized: false })
  if (api === '/disclaimer') return send({ acknowledged: true })
  if (api === '/native/status') {
    if (nativeStatus !== 200) return send({ error: nativeError }, nativeStatus)
    return send({ packages: nativeEnabled ? [{ id: 'fixture', state: 'ready' }] : [] })
  }
  if (api === '/native/rpc') return send(Array.from({ length: nativeItems }, (_, index) => ({
    packageId: 'fixture', kind: 'pages', id: index === 0 ? 'usage' : 'usage-' + index,
    descriptor: { title: index === 0 ? longTitle : '扩展测试页 ' + index, entry: 'index.html' },
  })))
  if (api === '/native/pages/open') return send({
    packageId: 'fixture', id: 'usage', viewId: 'view', token: 'session-token', rpcMethods: [],
    resourceTicket: 'a'.repeat(64), expiresAt: Date.now() + 60_000, entry: 'index.html',
  })
  if (api === '/native/pages/close') { nativeCloses++; return send({}) }
  if (api.startsWith('/native/pages/assets/')) return route.fulfill({ contentType: 'text/html', body: '<title>扩展测试页</title><p>扩展测试页</p>' })
  if (api === '/extensions') return send({ registry: { plugins: [] }, installed: [], updates: [] })
  return send({})
})

async function shape(width, expected) {
  await page.locator('#root').evaluate((root, value) => { root.style.maxWidth = value + 'px' }, width)
  const actual = await page.locator(shell).evaluate(node => {
    const visibleWidth = selector => node.querySelector(selector).getBoundingClientRect().width
    return {
      width: node.clientWidth,
      rail: visibleWidth('.ofm_rail'), context: visibleWidth('.ofm_context'),
      menu: node.querySelector('.ofm_navtoggle button').getClientRects().length > 0,
    }
  })
  assert.deepEqual(actual, { width, ...expected })
}

async function noOverflow() {
  const measurements = await page.locator(main).evaluate(node => ({
    document: document.documentElement.scrollWidth - innerWidth,
    canvas: node.scrollWidth - node.clientWidth,
  }))
  assert.ok(measurements.document <= 1 && measurements.canvas <= 1, JSON.stringify(measurements))
}

async function keyboardMenu() {
  const toggle = page.getByRole('button', { name: '打开导航' })
  await toggle.focus()
  await page.keyboard.press('Enter')
  const dialog = page.locator(drawer)
  await dialog.waitFor()
  assert.equal(await page.locator(':focus').textContent(), '管理空间')
  await page.keyboard.press('Shift+Tab')
  assert.equal(await page.locator(':focus').getAttribute('data-ofm-destination'), 'saver')
  await page.keyboard.press('Tab')
  assert.equal(await page.locator(':focus').getAttribute('aria-label'), '关闭')
  const targets = await dialog.getByRole('button').evaluateAll(buttons => buttons.filter(button => button.getClientRects().length)
    .map(button => { const size = button.getBoundingClientRect(); return [size.width, size.height] }))
  assert.ok(targets.every(([width, height]) => width >= 40 && height >= 40), JSON.stringify(targets))
  assert.equal(await dialog.locator('[data-ofm-destination=feedback]').count(), 0)
  const routes = await dialog.locator('[data-ofm-destination]').evaluateAll(nodes => nodes.map(node => node.dataset.ofmDestination))
  for (const route of legacy) assert.ok(routes.includes(route), 'missing legacy destination ' + route)
  await page.keyboard.press('Escape')
  await dialog.waitFor({ state: 'hidden' })
  assert.equal(await toggle.evaluate(node => node === document.activeElement), true)
}

async function sync() {
  await page.locator(main).focus()
  await page.keyboard.press('Control+k')
  const search = page.getByRole('combobox', { name: '搜索页面或操作' })
  await search.fill('重新同步')
  await search.press('Enter')
  await page.locator(commands).waitFor({ state: 'hidden' })
}

function releaseStats() {
  holdStats = false
  for (const resolve of statsPending.splice(0)) resolve()
}

try {
  await page.addInitScript(() => {
    if (window !== top || localStorage.getItem('ofm.p1-start')) return
    localStorage.setItem('ofm.p1-start', '1')
    localStorage.setItem('ofm.tab', 'retired-unknown')
  })
  await page.goto(origin)
  await page.getByRole('heading', { level: 2, name: '还没有用量记录' }).waitFor()
  assert.equal(await page.locator(shell).getAttribute('lang'), 'zh-CN')
  assert.equal(await page.locator('html').getAttribute('lang'), 'en')
  assert.equal(await page.locator('title').textContent(), 'DSH Settings')
  assert.equal(await page.locator(shell).getAttribute('data-page'), 'free')
  assert.equal(await page.evaluate(() => localStorage.getItem('ofm.tab')), 'free')
  assert.equal(await page.locator('h1').count(), 1)
  assert.equal(await page.locator('#host-search').evaluate(node => getComputedStyle(node).getPropertyValue('--accent')), '')
  const primary = page.locator('.ofm_pageheader button[data-variant=primary]')
  assert.equal(await primary.evaluate(node => getComputedStyle(node).backgroundColor), 'rgb(36, 87, 214)')
  assert.deepEqual(await page.locator('.ofm_rail button').allTextContents(), spaceOrder)
  assert.equal(await page.locator('.ofm_tabs:not([hidden])').count(), 0)
  assert.equal(await page.locator('.ofm_tabs[hidden] [role="tab"]').count(), 13)

  for (const width of [599, 600, 839, 840, 1100]) {
    await shape(width, { rail: width >= 600 ? 56 : 0, context: width >= 840 ? 200 : 0, menu: width < 840 })
    await noOverflow()
  }
  await page.getByRole('button', { name: '观察', exact: true }).focus()
  await page.keyboard.press('ArrowDown')
  assert.equal(await page.locator(':focus').textContent(), '连接')
  assert.equal(await page.locator(shell).getAttribute('data-page'), 'accounts')
  await page.keyboard.press('End')
  assert.equal(await page.locator(':focus').textContent(), '系统')
  assert.equal(await page.locator('.ofm_context [aria-current]').textContent(), '设置')
  await page.locator('.ofm_context [aria-current]').focus()
  await page.keyboard.press('End')
  assert.equal(await page.locator(':focus').textContent(), '省 Token')
  await page.keyboard.press('Home')
  assert.equal(await page.locator(':focus').textContent(), '设置')
  await page.getByLabel('界面语言').selectOption('en')
  await page.getByRole('heading', { level: 1, name: 'Settings' }).waitFor()
  assert.equal(await page.locator(shell).getAttribute('lang'), 'en')
  await page.getByLabel('Interface language').selectOption('zh')
  await page.getByLabel('界面主题').selectOption('dark')
  assert.equal(await page.locator(shell).evaluate(node => getComputedStyle(node).colorScheme), 'dark')
  await page.getByLabel('界面主题').selectOption('auto')
  assert.equal(await page.locator(shell).evaluate(node => getComputedStyle(node).colorScheme), 'light')
  await page.getByRole('link', { name: '跳到主内容' }).focus()
  await page.keyboard.press('Enter')
  assert.equal(await page.locator(':focus').getAttribute('id'), 'ofm-workspace')
  await page.locator('#host-search').focus()
  await page.keyboard.press('Control+k')
  assert.equal(await page.locator(commands).count(), 0)
  await page.locator(main).focus()
  await page.keyboard.press('Meta+k')
  const search = page.getByRole('combobox', { name: '搜索页面或操作' })
  await search.waitFor()
  assert.equal(await search.evaluate(input => document.activeElement === input), true)
  await search.fill('不存在的页面')
  await page.getByText('没有匹配的页面或操作').waitFor()
  await page.getByRole('button', { name: '清除搜索' }).click()
  await search.fill('概览')
  await search.press('ArrowDown')
  await search.press('Enter')
  await page.locator(commands).waitFor({ state: 'hidden' })
  assert.equal(await page.locator(':focus').getAttribute('id'), 'ofm-workspace')
  await page.getByRole('heading', { level: 1, name: '概览' }).waitFor()

  for (const [width, height] of [[390, 844], [1024, 768], [1440, 900]]) {
    await page.setViewportSize({ width, height })
    await noOverflow()
  }
  await page.setViewportSize({ width: 390, height: 844 })
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  assert.equal(await page.locator(shell).getAttribute('data-ofm-effects'), 'off')
  assert.equal(await page.locator(shell).getAttribute('data-ofm-motion'), 'on')
  assert.equal(await page.locator('.ofm_overview').evaluate(node => getComputedStyle(node).animationName), 'ofm_atlas_in',
    'decorative effects off must not suppress Atlas page motion')
  const drawerMotion = async () => {
    await page.getByRole('button', { name: '打开导航' }).click()
    const dialog = page.locator(drawer)
    await dialog.waitFor()
    const result = await dialog.evaluate(node => {
      const style = getComputedStyle(node)
      return {
        immediate: style.transitionDuration.split(',').every(duration => parseFloat(duration) === 0),
        properties: style.transitionProperty,
        animations: node.getAnimations().length,
      }
    })
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    return result
  }
  const normalMotion = await drawerMotion()
  assert.equal(normalMotion.immediate, false, 'default settings retain Atlas interaction transitions')
  assert.match(normalMotion.properties, /opacity|transform/)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const reducedMotion = await drawerMotion()
  assert.equal(reducedMotion.immediate, true)
  assert.equal(reducedMotion.animations, 0)
  await page.emulateMedia({ reducedMotion: 'no-preference' })
  await keyboardMenu()

  // Closing then reopening during the same exit transition keeps one dialog
  // node and settles on the newest open state.
  await page.locator(main).focus()
  await page.keyboard.press('Control+k')
  const interrupt = page.locator(commands)
  await interrupt.waitFor()
  await interrupt.evaluate(node => node.setAttribute('data-ofm-interrupt', 'retained'))
  await page.keyboard.press('Control+k')
  await page.waitForTimeout(90)
  await page.keyboard.press('Control+k')
  await page.getByRole('combobox', { name: '搜索页面或操作' }).waitFor()
  assert.equal(await interrupt.getAttribute('data-ofm-interrupt'), 'retained', 'the interrupted dialog node is reused')
  assert.equal(await interrupt.getAttribute('data-open'), 'true')
  await page.keyboard.press('Escape')
  await interrupt.waitFor({ state: 'hidden' })

  // Explicitly off is distinct from both the default and system reduced-motion.
  await page.locator(main).focus()
  await page.keyboard.press('Control+k')
  const settingsSearch = page.getByRole('combobox', { name: '搜索页面或操作' })
  await settingsSearch.fill('设置')
  await settingsSearch.press('Enter')
  const transitionToggle = page.getByRole('checkbox', { name: '界面过渡' })
  await transitionToggle.waitFor()
  assert.equal(await transitionToggle.isChecked(), true)
  await transitionToggle.uncheck()
  assert.equal(await page.locator(shell).getAttribute('data-ofm-motion'), 'off')
  await page.locator(main).focus()
  await page.keyboard.press('Control+k')
  await settingsSearch.fill('概览')
  await settingsSearch.press('Enter')
  assert.equal((await drawerMotion()).immediate, true, 'explicit off disables Atlas interaction transitions')
  await page.locator(main).focus()
  await page.keyboard.press('Control+k')
  await settingsSearch.fill('设置')
  await settingsSearch.press('Enter')
  await page.getByRole('checkbox', { name: '界面过渡' }).check()
  await page.locator(main).focus()
  await page.keyboard.press('Control+k')
  await settingsSearch.fill('概览')
  await settingsSearch.press('Enter')

  await page.locator(main).focus()
  await page.keyboard.press('Control+k')
  await settingsSearch.fill('设置')
  await settingsSearch.press('Enter')
  await page.getByRole('heading', { level: 1, name: '设置', exact: true }).waitFor()
  const scrollTarget = await page.evaluate(() => {
    const maximum = document.documentElement.scrollHeight - innerHeight
    const target = Math.min(600, Math.max(0, maximum))
    window.scrollTo(0, target)
    return target
  })
  assert.ok(scrollTarget > 100, 'the settings fixture must be tall enough to test page scroll reset')
  await page.getByRole('button', { name: '打开导航' }).click()
  await page.locator(drawer).locator('[data-ofm-destination=picks]').click()
  await page.waitForFunction(() => document.querySelector('.ofm_shell').dataset.page === 'picks')
  await page.waitForFunction(() => window.scrollY <= 1)
  const picksHeading = await page.getByRole('heading', { level: 1, name: '推荐项目', exact: true }).boundingBox()
  assert.ok(picksHeading && picksHeading.y >= 0 && picksHeading.y < 844, 'normal page navigation returns the H1 to the viewport')

  // Clipboard API unavailable: the fallback must select the real endpoint
  // inside the modal rather than the command search field.
  forwardRunning = true
  await sync()
  await page.evaluate(() => {
    Object.defineProperty(navigator, 'clipboard', { configurable: true, get: () => undefined })
    window.__ofmCopyResult = true
    window.__ofmCopyCalls = []
    document.execCommand = command => {
      const field = document.activeElement
      window.__ofmCopyCalls.push({ command, value: field?.value ?? '', start: field?.selectionStart, end: field?.selectionEnd })
      return window.__ofmCopyResult
    }
  })
  const copyEndpoint = async result => {
    await page.evaluate(value => { window.__ofmCopyResult = value }, result)
    await page.locator(main).focus()
    await page.keyboard.press('Control+k')
    const search = page.getByRole('combobox', { name: '搜索页面或操作' })
    await search.fill('复制 API 地址')
    await search.press('Enter')
    await page.locator(commands).waitFor({ state: 'hidden' })
  }
  await copyEndpoint(true)
  assert.deepEqual(await page.evaluate(() => window.__ofmCopyCalls), [{
    command: 'copy', value: 'http://127.0.0.1:4321/v1', start: 0, end: 24,
  }])
  const copied = page.locator('.ofm_toast').filter({ hasText: '已复制 API 地址' })
  await copied.waitFor()
  await page.waitForFunction(() => document.querySelector('.ofm_toasts [role=status]')?.textContent.includes('已复制 API 地址'))
  await copyEndpoint(false)
  await page.locator('.ofm_toast').filter({ hasText: '复制失败，请在 API 接入页手动复制' }).waitFor()
  await page.waitForFunction(() => document.querySelector('.ofm_toasts [role=alert]')?.textContent.includes('复制失败'))
  await page.locator(main).focus()
  await page.keyboard.press('Control+k')
  await page.getByRole('combobox', { name: '搜索页面或操作' }).fill('概览')
  await page.getByRole('combobox', { name: '搜索页面或操作' }).press('Enter')
  await page.getByRole('heading', { level: 1, name: '概览', exact: true }).waitFor()

  await page.locator(main).focus()
  applying = true
  await sync()
  const progress = page.getByRole('progressbar', { name: '升级中…' })
  await progress.waitFor()
  assert.equal(await progress.getAttribute('value'), null, 'unknown update progress must remain indeterminate')
  await page.getByText('进度尚未确定').waitFor()
  applying = false
  const today = new Date().toLocaleDateString('sv-SE')
  rows = [{ day: today, total: 231, models: [] }]
  statsStatus = 200
  await sync()
  await page.locator('.ofm_usageplot').getByText('231', { exact: true }).waitFor()
  assert.equal(await page.getByRole('progressbar').count(), 0)

  // A summary 401 invalidates the usage snapshot and its in-flight response.
  // Even if summary recovers first, the old chart cannot reappear before a
  // newly authorized stats response arrives.
  holdStats = true
  summaryStatus = 401
  await sync()
  const blocked = page.getByRole('alert').filter({ hasText: '会话已过期' })
  await blocked.waitFor()
  assert.equal(await page.locator('.ofm_usageplot').count(), 0)
  summaryStatus = 200
  rows = [{ day: today, total: 874, models: [] }]
  await sync()
  assert.equal(await page.locator('.ofm_usageplot').getByText('231', { exact: true }).count(), 0,
    'a stale stats response cannot cross the authorization boundary')
  releaseStats()
  await page.locator('.ofm_usageplot').getByText('874', { exact: true }).waitFor()
  assert.equal(await blocked.count(), 0)

  await context.setOffline(true)
  const notice = page.locator('[data-ofm-notice=offline]')
  await notice.getByText('当前离线', { exact: true }).waitFor()
  assert.match(await notice.innerText(), /最后同步.*[0-9]/)
  assert.equal(await notice.getByRole('status').count(), 1)
  assert.equal(await notice.getByRole('alert').count(), 0, 'offline is a persistent polite status, not an assertive block')
  assert.equal(await page.locator('.ofm_usageplot').getByText('874', { exact: true }).isVisible(), true)
  await context.setOffline(false)
  await notice.waitFor({ state: 'hidden' })
  statsStatus = 500
  await sync()
  await page.getByRole('alert').getByText('无法读取用量').waitFor()
  assert.equal(await page.locator('.ofm_usageplot').getByText('874', { exact: true }).isVisible(), true)
  statsStatus = 200
  await page.locator(main).focus()
  await page.keyboard.press('Control+k')
  await search.fill('用量')
  await search.press('Enter')
  await page.getByRole('heading', { level: 1, name: '用量', exact: true }).waitFor()
  const modelCell = page.locator('td[data-label]').getByText('用量排版测试模型', { exact: true })
  await modelCell.waitFor()
  assert.equal(await modelCell.evaluate(node => getComputedStyle(node.closest('tr')).display), 'grid')
  await noOverflow()
  await page.locator(main).focus()
  await page.keyboard.press('Control+k')
  await search.fill('概览')
  await search.press('Enter')
  await page.getByRole('heading', { level: 1, name: '概览', exact: true }).waitFor()

  for (const [status, expected] of [[403, '当前会话没有访问权限'], [401, '会话已过期'], [503, '无法读取本地服务']]) {
    summaryStatus = status
    await sync()
    const block = page.getByRole('alert').filter({ hasText: expected })
    await block.getByRole('heading', { level: 2, name: expected }).waitFor()
    assert.equal(await page.locator('.ofm_usageplot').count(), 0, 'permission failure cannot retain cached data')
    assert.equal(await page.getByText('Private upstream diagnostic').count(), 0)
    assert.equal(await block.count(), 1)
  }
  summaryStatus = 200
  respondToSummary = false
  await page.getByRole('button', { name: '重新连接' }).click()
  await page.locator('[data-ofm-state=loading]').getByText('正在连接本地服务').waitFor()
  respondToSummary = true
  summaryPending()
  await page.locator('.ofm_usageplot').waitFor()

  // Summary-backed extension pages and native capabilities have one route
  // allowlist. The same shell wraps the sandboxed native iframe.
  extensions = [{ id: 'legacy', enabled: true, pages: [{ id: 'read', title: longTitle }] }]
  nativeEnabled = true
  await sync()
  const openDrawer = async () => {
    await page.getByRole('button', { name: '打开导航' }).click()
    return page.locator(drawer)
  }
  await (await openDrawer()).locator('[data-ofm-destination="plugin:legacy:read"]').click()
  await page.getByRole('heading', { level: 1, name: longTitle }).waitFor()
  await page.setViewportSize({ width: 320, height: 640 })
  await page.locator('html').evaluate(node => { node.style.fontSize = '200%' })
  await noOverflow()
  await page.locator('html').evaluate(node => { node.style.fontSize = '' })
  extensions = []
  await sync()
  await page.getByRole('heading', { level: 1, name: '插件中心' }).waitFor()
  nativeItems = 8
  nativeStatus = 403
  nativeError = 'OWNER_SESSION_REQUIRED'
  await (await openDrawer()).locator('[data-ofm-destination=native-pages]').click()
  const permissionTitle = page.getByRole('heading', { level: 2, name: '当前会话无权查看原生扩展页面' })
  await permissionTitle.waitFor()
  const permission = page.getByRole('alert').filter({ hasText: 'OWNER_SESSION_REQUIRED' })
  assert.equal(await permission.count(), 1)
  assert.match(await permission.innerText(), /当前会话无权查看原生扩展页面/)
  await page.getByRole('button', { name: '重新载入会话', exact: true }).waitFor()
  await page.getByRole('button', { name: '返回插件中心', exact: true }).waitFor()
  await sync()
  assert.equal(await page.getByRole('alert').filter({ hasText: 'OWNER_SESSION_REQUIRED' }).count(), 1,
    'repeated summary polling must not duplicate the native permission block')
  nativeStatus = 503
  nativeError = 'NATIVE_CANDIDATE_NOT_ENABLED'
  await page.getByRole('button', { name: '刷新扩展页面', exact: true }).click()
  const unsupported = page.getByRole('alert').filter({ hasText: 'NATIVE_CANDIDATE_NOT_ENABLED' })
  await unsupported.getByRole('heading', { level: 2, name: '宿主未开放原生扩展页面' }).waitFor()
  assert.match(await unsupported.innerText(), /当前 DSH 版本或运行方式不支持此页面/)
  nativeStatus = 200
  nativeError = ''
  await page.getByRole('button', { name: '刷新扩展页面', exact: true }).click()
  const native = page.getByRole('button', { name: new RegExp(longTitle) }).first()
  await native.waitFor()
  const listScroll = await page.evaluate(() => {
    const maximum = document.documentElement.scrollHeight - innerHeight
    const target = Math.min(120, Math.max(0, maximum))
    window.scrollTo(0, target)
    return target
  })
  assert.ok(listScroll > 40, 'the native page list must be tall enough to verify detail return scroll')
  // Trigger the list row without Playwright scrolling it back to the top.
  // The click handler must capture the user's actual list position.
  await native.evaluate(button => button.click())
  assert.equal(await page.locator(shell).getAttribute('data-page'), nativeId)
  const iframe = page.locator('iframe[sandbox]')
  await iframe.waitFor()
  assert.equal(await iframe.getAttribute('sandbox'), 'allow-scripts allow-forms')
  assert.match(await iframe.getAttribute('title'), /^扩展页面/)
  await page.getByRole('button', { name: '关闭设置页', exact: true }).click()
  await iframe.waitFor({ state: 'detached' })
  await page.waitForFunction(() => document.querySelector('.ofm_shell').dataset.page === 'native-pages')
  await page.waitForFunction(expected => Math.abs(window.scrollY - expected) <= 2, listScroll)
  assert.equal(nativeCloses, 1)

  // A route that was already unknown on first mount returns to Overview.
  // An extension page that disappears after it was known is covered above and
  // falls back to the plugin center instead.
  nativeEnabled = false
  nativeItems = 1
  rows = []
  await page.evaluate(() => {
    localStorage.setItem('ofm.tab', 'plugin:missing:pages:unknown')
    localStorage.setItem('ofm.workspace.section', 'tools')
  })
  await page.reload()
  await page.waitForFunction(() => document.querySelector('.ofm_shell')?.dataset.page === 'free')
  await page.getByRole('heading', { level: 1, name: '概览', exact: true }).waitFor()
  assert.equal(await page.evaluate(() => localStorage.getItem('ofm.tab')), 'free')

  // P1 visual foundation: the 1100 slot gives real inspection content its own
  // column; 840 falls back to one column; the empty state keeps its icon,
  // reason and actions; settings rows and controls keep the 8px rhythm and
  // 40px target.
  await page.setViewportSize({ width: 1440, height: 900 })
  await page.locator('#root').evaluate(root => { root.style.maxWidth = '1100px' })
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.ofm_overviewgrid')).gridTemplateColumns.split(' ').length === 2)
  const inspection = await page.locator('.ofm_inspect').boundingBox()
  assert.ok(inspection && inspection.width >= 280 && inspection.width <= 320, JSON.stringify(inspection))
  const emptyState = page.locator('.ofm_pagestate[data-ofm-state=empty]')
  await emptyState.waitFor()
  assert.equal(await emptyState.locator('.ofm_stateicon').count(), 1)
  assert.equal(await emptyState.getByRole('heading', { level: 2 }).textContent(), '还没有用量记录')
  assert.ok((await emptyState.getByRole('button').count()) >= 2)
  assert.equal(await page.locator('h1').count(), 1)
  await page.locator('#root').evaluate(root => { root.style.maxWidth = '840px' })
  await page.waitForFunction(() => getComputedStyle(document.querySelector('.ofm_overviewgrid')).gridTemplateColumns.split(' ').length === 1)

  await page.locator('#root').evaluate(root => { root.style.maxWidth = '1100px' })
  await page.locator(main).focus()
  await page.keyboard.press('Control+k')
  const settingsJump = page.getByRole('combobox', { name: '搜索页面或操作' })
  await settingsJump.fill('设置')
  await settingsJump.press('Enter')
  await page.getByRole('heading', { level: 1, name: '设置', exact: true }).waitFor()
  const settingsRows = await page.locator('.ofm_setrow').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().height))
  assert.ok(settingsRows.length >= 6 && settingsRows.every(height => height >= 56), JSON.stringify(settingsRows))
  const controls = await page.locator('.ofm_setrowtail :is(select,button[role=switch]),.ofm_setrowtail .ofm_switchhit')
    .evaluateAll(nodes => nodes.filter(node => node.getClientRects().length).map(node => {
      const rect = node.getBoundingClientRect()
      return [rect.width, rect.height]
    }))
  assert.ok(controls.length >= 4 && controls.every(([width, height]) => width >= 40 && height >= 40), JSON.stringify(controls))
  assert.match(await page.evaluate(() => getComputedStyle(document.querySelector('.ofm_dialog')).transitionDuration), /0\.24s/)
  assert.deepEqual(errors, [])
  console.log(`plugin-nav-layout-ui: Edge/Chromium ${browser.version()}, container 599/600/839/840/1100, 390/1024/1440 viewport, Chinese, keyboard, states and native sandbox passed`)
} finally {
  summaryPending?.()
  await browser.close()
}
