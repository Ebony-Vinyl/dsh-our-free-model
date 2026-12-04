/** Atlas plugin shell, exercised through the registered DSH settings slot. */
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { DISCLAIMER } from '../src/disclaimer.js'
import { readProductionBundle } from '../src/plugin-platform/production-bundle.mjs'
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
  get(key) { return key === 'connection' ? window.ofmTestConnection ?? null : null },
});
const mount = mountReact(document.getElementById('root'));
mount.render(React.createElement(Section, { t: key => plugin.__test.DICT.en[key] }));
</script></body></html>`
const legacy = ['free', 'eac', 'channels', 'aggregate', 'workspace', 'extensions', 'saver', 'routing', 'ledger', 'logs', 'gateway', 'upgrade', 'picks']
const spaceOrder = ['观察', '连接', '目录', '扩展', '系统']
const shell = '.ofm_shell'
const main = '#ofm-workspace'
const compactNav = '.ofm_compactnav:not([hidden])'
const commands = 'dialog.ofm_commanddialog[open]'

async function assertViewportDialog(dialog) {
  const actual = await dialog.evaluate(node => {
    const { left, top, right, bottom } = node.getBoundingClientRect()
    const width = document.documentElement.clientWidth
    const height = document.documentElement.clientHeight
    const shell = node.closest('.ofm_shell').getBoundingClientRect()
    const host = node.closest('#root')
    const scroll = getComputedStyle(host).overflowY !== 'visible'
    const hostEdges = host.getBoundingClientRect()
    const scrim = node.querySelector('.ofm_dialogscrim').getBoundingClientRect()
    return {
      modal: node.matches(':modal'), position: getComputedStyle(node).position,
      edges: [left, top, right - width, bottom - height],
      hits: [[1, 1], [width - 2, height - 2]].every(([x, y]) => node.contains(document.elementFromPoint(x, y))),
      scrimEdges: [
        scrim.left - Math.max(0, shell.left, hostEdges.left),
        scrim.top - Math.max(0, shell.top, scroll ? hostEdges.top : 0),
        scrim.right - Math.min(width, shell.right, hostEdges.left + host.clientWidth),
        scrim.bottom - Math.min(height, shell.bottom, scroll ? hostEdges.top + host.clientHeight : height),
      ],
    }
  })
  assert.equal(actual.modal, true, 'dialog is in the browser top layer')
  assert.equal(actual.position, 'fixed')
  assert.ok(actual.edges.every(delta => Math.abs(delta) <= 1), `dialog must span the viewport (${actual.edges})`)
  assert.equal(actual.hits, true, 'the native dialog owns both viewport corners')
  assert.ok(actual.scrimEdges.every(delta => Math.abs(delta) <= 1),
    'the visible scrim stays inside the plugin slot: ' + actual.scrimEdges)
}

const browser = await chromium.launch({ headless: true, executablePath })
const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'en-US' })
const page = await context.newPage()
const errors = []
page.on('pageerror', error => errors.push(error.message))
page.setDefaultTimeout(6000)
let summaryStatus = 200
let laneAvailable = false
let applying = false
let rows = []
let statsStatus = 200
let extensions = []
let respondToSummary = true
let summaryPending
let nativeEnabled = false
let nativeStatusRequests = 0
let nativePageRequests = 0
let nativeCloses = 0
let nativeStatus = 200
let nativeError = ''
let holdStats = false
let statsPending = []
let eacStatus = { available: false, authorized: false }
let holdEac = false
let eacPending = []
let eacRequests = 0
let eacReadStatus = 200
let holdLoginStart = false
let loginPending = []
let loginStartStatus = 200
let loginStartBody = null
let loginPollResult = { status: 'pending' }
let loginPollRequests = 0
let holdNewsWrite = false
let newsWritePending
let disclaimerAck = true
let disclaimerRequests = 0
let newsState = { fetchedAt: 0, items: [] }
let newsReadStatus = 200
let newsWriteStatus = 200
let holdNews = false
let newsPending
let nativeContentType = 'json'
let forwardRunning = false
let nativeItems = 1
let catalogFixture = []
let marketFixture = []
let marketInstalled = []
let providerFixture = []
let updateFixture
let updateReadStatus = 200
let providersReadStatus = 200
let holdProvidersRead = false, releaseProvidersRead
let holdAccountList = false, releaseAccountList
let heldNativeAuth
const privateReadFault = { error: 'POLISH_PRIVATE_RESPONSE' }
let settingFixture = {}
let settingsWrites = []
let settingsWriteStatus = 200
let holdSettingsWrite = false
let releaseSettingsWrite
const nativeId = 'plugin:fixture:pages:usage'
const middlewareIds = ['middleware-nowledge-mem', 'middleware-aelios', 'middleware-respire-memory']
const nativeScope = { packageId: 'provider-qoder', providerId: 'qoder' }
const nativeAccount = { accountRef: { ...nativeScope, accountId: 'synthetic' }, label: '测试账户', state: 'ready', enabled: true, revision: 1 }
const nativeSession = { transactionId: 'synthetic-auth', nonce: 'test-nonce-00000000', expiresAt: Date.now() + 600_000 }
let connectionFixture = false
let nativeProviderState = 'ready'
let nativeAuthChannels
let openMiddlewarePackage
let releaseMiddlewareOpen
const middlewareOpenRequests = []
let denyPresentation = false
let poolFixture, poolStatus = 200, poolReads = 0, accountStatus = 200
let nativeQuota = { state: 'unknown', credits: null, windows: [] }
let middlewareFailure = middlewareIds[1]
const connectionCalls = []
const longTitle = '这是一个需要在三百二十像素宽度连续换行且不遮挡导航的中文扩展页面标题'.repeat(2)

async function serveFixture(route) {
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
      catalog: catalogFixture, laneAvailable, extensions: { installed: extensions }, update: { applying },
      settings: { forward: { running: forwardRunning, host: '127.0.0.1', actualPort: 4321 }, ...settingFixture },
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
  if (api === '/eac/status') {
    const response = eacStatus
    eacRequests++
    if (holdEac) await new Promise(resolve => eacPending.push(resolve))
    return send(response, eacReadStatus)
  }
  if (api === '/pool' && connectionFixture) {
    poolReads++
    return send(poolStatus === 200 ? poolFixture : { error: 'pool unavailable (gateway-status)' }, poolStatus)
  }
  if (api === '/eac/login/start') {
    if (holdLoginStart) await new Promise(resolve => loginPending.push(resolve))
    return send(loginStartBody ?? { link: 'abcdefghijklmnopqrstuvwxyz012345', url: 'https://github.com/login/device', opened: true }, loginStartStatus)
  }
  if (api === '/eac/login/poll') { loginPollRequests++; return send(loginPollResult) }
  if (api === '/announcements') {
    if (holdNews) await new Promise(resolve => { newsPending = resolve })
    return send(newsState, newsReadStatus)
  }
  if (api === '/announcements/refresh') {
    if (holdNewsWrite) await new Promise(resolve => { newsWritePending = resolve })
    return send(newsState, newsWriteStatus)
  }
  if (api === '/disclaimer') return send({ ...DISCLAIMER, acknowledged: disclaimerAck })
  if (api === '/disclaimer/ack') { disclaimerRequests++; return send({}) }
  if (api === '/subscriptions') return send({ accounts: [] })
  if (api === '/native/status') {
    nativeStatusRequests++
    if (nativeStatus !== 200) return nativeContentType === 'text'
      ? route.fulfill({ status: nativeStatus, contentType: 'text/plain', body: nativeError })
      : send({ error: nativeError }, nativeStatus)
    const packages = connectionFixture ? middlewareIds.map((id, index) => ({
      id, state: ['installed', 'active', 'disabled'][index], version: '1.0.0',
    })) : []
    if (nativeEnabled) packages.push({ id: 'fixture', state: 'ready' })
    return send({ packages })
  }
  if (api === '/native/rpc') {
    if (connectionFixture) {
      const call = route.request().postDataJSON()
      connectionCalls.push(call)
      if (call.method === heldNativeAuth?.method) await heldNativeAuth.reply
      if (call.method === 'channels.list') {
        if (holdAccountList) await new Promise(resolve => { releaseAccountList = resolve })
        return accountStatus === 200 ? send({ channels: nativeAuthChannels ?? [{
          ...nativeScope, name: 'Qoder', packageVersion: '1.0.0', state: nativeProviderState, accounts: [nativeAccount],
          authMethods: [{ available: true, method: { id: 'browser', label: '浏览器授权', inputSchema: { properties: { token: { type: 'string', title: '测试字段' } }, required: ['token'] } } }],
        }] }) : send({ error: 'PRIVATE_ERROR_DO_NOT_SHOW' }, accountStatus)
      }
      if (call.method === 'usage.read') return send(nativeQuota)
      if (call.method === 'accounts.logout') return send({ ...nativeAccount, state: 'logged-out' })
      if (call.method === 'auth.begin') return send({ ...nativeSession, state: 'waiting' })
      if (call.method === 'auth.get') return send({ ...nativeSession, state: 'waiting' })
      if (call.method === 'auth.presentation') return denyPresentation ? send({ error: 'PRIVATE_PRESENTATION_FAILED' }, 503)
        : send({ url: 'https://example.invalid/authorize',
          inputSchema: { properties: { code: { type: 'string', title: '验证码' } }, required: ['code'] } })
      if (call.method === 'auth.cancel') return send({ ...nativeSession, state: 'cancelled' })
      if (call.method === 'pages.list' && middlewareIds.includes(call.packageId)) return call.packageId === middlewareFailure ? send({ error: 'PAGE_NETWORK_FAILED' }, 503)
        : send([{ packageId: call.packageId, kind: 'pages', id: 'settings', descriptor: { title: '中间件设置', entry: 'index.html' } }])
    }
    nativePageRequests++
    return send(Array.from({ length: nativeItems }, (_, index) => ({
      packageId: 'fixture', kind: 'pages', id: index === 0 ? 'usage' : 'usage-' + index,
      descriptor: { title: index === 0 ? longTitle : '扩展测试页 ' + index, entry: 'index.html' },
    })))
  }
  if (api === '/native/pages/open') {
    const { packageId, id } = route.request().postDataJSON()
    if (packageId === openMiddlewarePackage) {
      middlewareOpenRequests.push(id)
      await new Promise(resolve => { releaseMiddlewareOpen = resolve })
      return send({ error: 'PAGE_REQUEST_FAILED' }, 503)
    }
    return send({
      packageId, id, viewId: 'view', token: 'session-token', rpcMethods: [],
      resourceTicket: 'a'.repeat(64), expiresAt: Date.now() + 60_000, entry: 'index.html',
    })
  }
  if (api === '/native/pages/close') { nativeCloses++; return send({}) }
  if (api.startsWith('/native/pages/assets/')) return route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<title>扩展测试页</title><p>扩展测试页</p>' })
  if (api === '/extensions') return send({ registry: { plugins: marketFixture }, installed: marketInstalled, updates: [] })
  if (api === '/providers') {
    if (holdProvidersRead) await new Promise(resolve => { releaseProvidersRead = resolve })
    return providersReadStatus === 200 ? send({ registry: providerFixture, configured: { providers: {} } })
      : send(privateReadFault, providersReadStatus)
  }
  if (api === '/settings' && route.request().method() === 'POST') {
    const patch = route.request().postDataJSON()
    settingsWrites.push(patch)
    if (holdSettingsWrite) await new Promise(resolve => { releaseSettingsWrite = resolve })
    if (settingsWriteStatus !== 200) return send({ error: 'controlled settings failure' }, settingsWriteStatus)
    settingFixture = { ...settingFixture, ...patch }
    return send({ ok: true, settings: settingFixture })
  }
  if (api === '/update/status' && updateReadStatus !== 200) return send(privateReadFault, updateReadStatus)
  if (api === '/update/status' && updateFixture) return send(updateFixture)
  return send({})
}
await page.route('**/*', serveFixture)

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
  if (measurements.document > 1 || measurements.canvas > 1) {
    const outside = await page.locator(main).evaluate(canvas => {
      const edge = canvas.getBoundingClientRect().right
      return Array.from(canvas.querySelectorAll('*'))
        .filter(element => element.getBoundingClientRect().right > edge + 1)
        .slice(0, 6).map(element => ({
          class: element.className, label: element.getAttribute('aria-label') ?? element.closest('label')?.textContent.slice(0, 80),
          group: element.closest('.ofm_settingsgroup')?.querySelector('h2')?.textContent, right: element.getBoundingClientRect().right,
          style: element.getAttribute('style'), size: getComputedStyle(element).inlineSize,
        }))
    })
    assert.fail(JSON.stringify({ ...measurements, outside }))
  }
}

async function keyboardMenu() {
  const toggle = page.getByRole('button', { name: '打开导航' })
  await toggle.focus()
  await page.keyboard.press('Enter')
  const navigation = page.locator(compactNav)
  await navigation.waitFor()
  assert.equal(await page.locator('dialog:modal').count(), 0)
  const activeSpace = navigation.locator('[data-ofm-drawer-space][aria-pressed=true]')
  assert.equal(await activeSpace.evaluate(node => document.activeElement === node), true)
  await page.keyboard.press('Tab')
  assert.equal(await navigation.locator('[data-ofm-destination]').first().evaluate(node => document.activeElement === node), true)
  assert.equal(await navigation.getByRole('button', { name: '快速跳转' }).count(), 0)
  await navigation.locator('[data-ofm-destination]').last().focus()
  await page.keyboard.press('Tab')
  assert.equal(await page.locator(':focus').evaluate(node => !node.closest('.ofm_compactnav')), true)
  await navigation.evaluate(node => Promise.allSettled(node.getAnimations({ subtree: true }).map(animation => animation.finished)))
  const targets = await navigation.getByRole('button').evaluateAll(buttons => buttons.filter(button => button.getClientRects().length)
    .map(button => { const size = button.getBoundingClientRect(); return [size.width, size.height] }))
  assert.ok(targets.every(([width, height]) => width >= 40 && height >= 40), JSON.stringify(targets))
  assert.equal(await navigation.locator('[data-ofm-destination=feedback]').count(), 0)
  const routes = new Set()
  for (const name of spaceOrder) {
    await navigation.getByRole('button', { name, exact: true }).click()
    const visible = await navigation.locator('[data-ofm-destination]').evaluateAll(nodes => nodes.map(node => node.dataset.ofmDestination))
    for (const id of visible) routes.add(id)
  }
  for (const route of legacy) assert.ok(routes.has(route), 'missing legacy destination ' + route)
  await page.keyboard.press('Escape')
  await navigation.waitFor({ state: 'hidden' })
  assert.equal(await toggle.evaluate(node => node === document.activeElement), true)
}

async function verifyCompactFold() {
  const sample = (open, leaveHalfway = false, currentPage = false) => page.evaluate(async ({ open, leaveHalfway, currentPage }) => {
    const toggle = document.querySelector('.ofm_navtoggle button')
    const panel = document.querySelector('.ofm_compactnav')
    const workspace = document.querySelector('#ofm-workspace')
    const before = workspace.getBoundingClientRect().top
    if (open) toggle.click()
    else if (currentPage) panel.querySelector('[aria-current=page]').click()
    else document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
    await new Promise(requestAnimationFrame)
    const animations = [...panel.getAnimations({ subtree: true }), ...workspace.getAnimations()]
    const readFrame = progress => {
      for (const animation of animations) {
        animation.pause()
        animation.currentTime = animation.effect.getComputedTiming().duration * progress
      }
      const content = workspace.getBoundingClientRect().top
      return { content, overlap: panel.getBoundingClientRect().bottom - content }
    }
    const frames = [0, 0.5, leaveHalfway ? 0.5 : 1].map(readFrame)
    const focusedToggle = document.activeElement === toggle
    const focusedWorkspace = document.activeElement === workspace
    if (!leaveHalfway) for (const animation of animations) animation.finish()
    return { before, frames, animated: animations.length, focusedToggle, focusedWorkspace, inert: panel.inert }
  }, { open, leaveHalfway, currentPage })

  const start = await sample(true)
  const end = await sample(false)
  const expectedDistance = start.frames[2].content - start.before
  assert.ok(expectedDistance >= 80, 'inline menu reserves room for both navigation levels')
  for (const [label, fold, direction] of [['open', start, 1], ['close', end, -1]]) {
    assert.equal(fold.animated, 2)
    assert.ok(Math.abs(fold.frames[0].content - fold.before) <= 1, label + ' jumped at the first frame')
    assert.ok(fold.frames.every(frame => frame.overlap <= 1), label + ' covered the page')
    assert.ok(direction * (fold.frames[1].content - fold.frames[0].content) > 1)
    assert.ok(direction * (fold.frames[2].content - fold.frames[1].content) > 1)
  }
  assert.equal(end.inert, true)
  assert.equal(end.focusedToggle, true)
  const halfway = await sample(true, true)
  const reverse = await sample(false)
  assert.ok(Math.abs(halfway.frames[1].content - reverse.frames[0].content) <= 1, 'reversing restarts from the rendered position')
  assert.equal(reverse.focusedToggle, true)
  await sample(true)
  const current = await sample(false, false, true)
  assert.equal(current.animated, 2)
  assert.ok(Math.abs(current.frames[0].content - current.before) <= 1, 'selecting the current page closes in place')
  assert.equal(current.focusedWorkspace, true)
  await page.emulateMedia({ reducedMotion: 'reduce' })
  try {
    assert.equal((await sample(true)).animated, 0)
    assert.equal((await sample(false)).animated, 0)
  } finally {
    await page.emulateMedia({ reducedMotion: 'no-preference' })
  }
}

async function verifyHostNavigation() {
  connectionFixture = true
  nativeEnabled = true
  nativeItems = 1
  nativeStatus = 200
  extensions = [{ id: 'legacy', enabled: true, pages: [{ id: 'read', title: '宿主受限扩展页' }] }]
  middlewareFailure = ''
  updateFixture = { current: '2.9.2', latest: '2.9.2', available: false }
  await page.addInitScript(() => {
    if (window !== top) return
    localStorage.setItem('ofm.tab', 'free')
    window.ofmTestConnection = { rpc: { call: async (_path, _pack, { method }) => {
      const readings = {
        'provider.status': { statuses: { qoder: { accounts: { enabled: 1, total: 1 } } } },
        'usage.tokenLedger': { snapshot: { channels: [], totals: {}, entries: window.ofmLogEntries ?? [] } },
        'usage.tokenLedgerHistory': { history: [], totals: {} },
        'usage.autoCheckin': { autoCheckin: { enabled: false } },
        'gateway.getEnabled': { enabled: false, running: false },
      }
      return { ok: true, value: readings[method] ?? {} }
    } } }
  })
  const groups = {
    observe: { free: '.ofm_overviewaccess button', ledger: '.ofm_ledgermain h2', workspace: '#ofm-workspace-view-tools .ofm_optionalmanage summary', logs: '.ofm_logrecords h2' },
    connect: { accounts: '#ofm-workspace-view-accounts .ofm_subscriptions button', 'native-accounts': '[data-ofm-connection-row="provider-qoder:qoder"]',
      channels: '[data-ofm-connection-row=qoder]', aggregate: '.ofm_supplierpage [data-ofm-state=empty] h2', routing: '.ofm_page button:has-text("新建链路")',
      eac: '.ofm_eacpool button', gateway: '.ofm_page [role=switch]' },
    catalog: { models: '.ofm_catalogpool summary', resources: '#ofm-workspace-view-tools .ofm_optionalmanage summary' },
    extend: { extensions: '.ofm_markettools [role=tab], .ofm_markettools button', 'native-pages': '[data-testid=native-extension-pages] [data-ofm-native-row]',
      'plugin:legacy:read': '.ofm_pagestate button:has-text("返回插件中心")' },
    system: { settings: '.ofm_setrowtail select', upgrade: '.ofm_releaseversions', picks: '.ofm_recocard a',
      news: '.ofm_newsbar button', sponsor: '.ofm_sponsor_cta[href]', about: '.ofm_aboutsection p', saver: '.ofm_page [role=switch]' },
  }
  const pages = Object.assign({}, ...Object.values(groups))
  const destination = id => '[data-ofm-destination="' + id + '"]'
  const body = page.locator(main)
  const host = page.locator('#root')
  const panel = page.locator(compactNav)
  const toggle = page.locator('.ofm_navtoggle button')
  const assertBody = async id => {
    await page.locator(shell + '[data-page="' + id + '"][data-ofm-availability=ready]').waitFor()
    const selector = pages[id]
    if (selector) {
      const marker = body.locator(selector).first()
      await marker.waitFor()
      assert.ok(await marker.evaluate(node => (node.innerText || node.getAttribute('aria-label') || '').trim()), `${id} has an empty content marker`)
    } else {
      assert.match(id, /^plugin:[^:]+:(pages|panels):[^:]+$/)
      const frame = body.locator('iframe[data-ofm-native-package="' + id.split(':')[1] + '"]')
      try {
        await frame.contentFrame().locator('p').filter({ hasText: /^扩展测试页$/ }).waitFor()
      } catch (error) {
        assert.fail(`${id} did not render its extension body: ${await body.innerText()} (${error.message})`)
      }
    }
  }
  await page.setViewportSize({ width: 1280, height: 900 })
  for (const width of [600, 840, 1100]) {
    await page.reload()
    await page.locator(shell + '[data-ofm-availability=ready]').waitFor()
    await host.evaluate((node, width) => Object.assign(node.style, {
      width: width + 'px', height: '760px', overflowY: 'auto', scrollbarWidth: 'none',
    }), width)
    assert.deepEqual(await host.evaluate(node => [node.clientWidth, node.clientHeight]), [width, 760])
    assert.equal(await page.locator(shell).evaluate(node => node.clientWidth), width)
    const compact = width < 840
    assert.equal(await toggle.isVisible(), compact)
    assert.equal(await page.locator('.ofm_rail').isVisible(), !compact)
    if (compact) await verifyCompactFold()
    let visited = 0
    for (const [space, expected] of Object.entries(groups)) {
      const menu = compact ? panel : page.locator('.ofm_context')
      const selectSpace = async () => {
        if (compact) {
          if (!await panel.isVisible()) await toggle.click()
          await panel.locator('[data-ofm-drawer-space="' + space + '"]').click()
        } else await page.locator('.ofm_rail [data-ofm-space="' + space + '"]').click()
      }
      await selectSpace()
      if (compact) {
        await panel.evaluate(node => Promise.allSettled(node.getAnimations({ subtree: true }).map(animation => animation.finished)))
        const navRect = await panel.boundingBox()
        const bodyRect = await body.boundingBox()
        assert.ok(navRect.height <= 180 && navRect.y + navRect.height <= bodyRect.y + 1, 'inline navigation must leave content uncovered')
        assert.equal(await host.evaluate(node => getComputedStyle(node).overflowY), 'auto')
        assert.deepEqual(await host.evaluate(node => [node.clientWidth, node.clientHeight]), [width, 760])
        assert.equal(await page.locator('dialog:modal').count(), 0)
      }
      if (space === 'extend') await menu.locator(destination('plugin:fixture:pages:usage')).waitFor()
      const routes = await menu.locator('[data-ofm-destination]').evaluateAll(nodes => nodes.map(node => node.dataset.ofmDestination))
      assert.deepEqual(routes.filter(id => !id.startsWith('plugin:')), Object.keys(expected).filter(id => !id.startsWith('plugin:')))
      for (const id of Object.keys(expected)) assert.ok(routes.includes(id), `${width}px missing ${id}`)
      for (const id of routes) {
        if (compact && !await panel.isVisible()) await selectSpace()
        await menu.locator(destination(id)).click()
        await assertBody(id)
        if (id === 'settings') assert.equal(await host.evaluate(node => node.scrollTop), 0, 'initial settings entry starts at the top')
        if (compact) await panel.waitFor({ state: 'hidden' })
        assert.equal(await page.locator('dialog:modal').count(), 0)
        visited++
      }
    }
    await noOverflow()
    const systemNavigation = compact ? panel : page.locator('.ofm_context')
    if (compact) {
      await toggle.click()
      await panel.locator('[data-ofm-drawer-space=system]').click()
    } else await page.locator('.ofm_rail [data-ofm-space=system]').click()
    await systemNavigation.locator(destination('settings')).click()
    await page.locator(shell + '[data-page=settings]').waitFor()
    await page.getByLabel('界面主题').waitFor()
    // Let the route's queued scroll restoration complete before scrolling the host.
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const scroll = () => host.evaluate(node => node.scrollTop)
    const targetScroll = compact ? 420 : width === 840 ? 560 : 930
    await host.evaluate((node, top) => { node.scrollTop = top }, targetScroll)
    const priorScroll = await scroll()
    assert.equal(priorScroll, targetScroll, 'settings must reach the tested reading position')
    if (compact) {
      await toggle.click()
      await panel.waitFor()
      await panel.evaluate(node => Promise.allSettled(node.getAnimations({ subtree: true }).map(animation => animation.finished)))
      const [window, nav] = await Promise.all([host.boundingBox(), panel.boundingBox()])
      assert.ok(nav.y >= window.y && nav.y + nav.height <= window.y + window.height,
        'the compact navigation should open where the user is')
      assert.ok(await scroll() >= 300, 'opening navigation jumped to the top of settings')
      await page.keyboard.press('Escape')
      await panel.waitFor({ state: 'hidden' })
      assert.ok(Math.abs(await scroll() - priorScroll) <= 1, 'closing navigation lost the settings reading position')
      assert.equal(await toggle.evaluate(node => node === document.activeElement), true)
    } else {
      const [window, toolbar, settings] = await Promise.all([
        host.boundingBox(), page.locator('.ofm_topbar').boundingBox(),
        page.locator('.ofm_context [aria-current=page]').boundingBox(),
      ])
      assert.ok(settings.y >= toolbar.y + toolbar.height && settings.y + settings.height <= window.y + window.height,
        'current page is no longer reachable from the scrolled sidebar')
    }
    const quickNavigation = page.locator('.ofm_topbar .ofm_commandbutton')
    await quickNavigation.click()
    const palette = page.locator(commands)
    await palette.waitFor()
    await assertViewportDialog(palette)
    await page.keyboard.press('Escape')
    await palette.waitFor({ state: 'hidden' })
    assert.ok(Math.abs(await scroll() - priorScroll) <= 1, 'closing quick navigation lost the host scroll position')
    assert.equal(await quickNavigation.evaluate(node => node === document.activeElement), true)
    if (compact) await toggle.click()
    await systemNavigation.locator(destination('news')).click()
    await assertBody('news')
    await page.waitForFunction(() => document.getElementById('root').scrollTop === 0)
    if (compact) await toggle.click()
    await systemNavigation.locator(destination('settings')).click()
    await assertBody('settings')
    await page.waitForFunction(top => Math.abs(document.getElementById('root').scrollTop - top) <= 1, priorScroll)
    if (width < 1100) {
      await page.locator('#ofm-tab-channels').evaluate(node => node.click())
      const launcher = body.locator('[data-ofm-connection-row=qoder]')
      await launcher.click()
      const drawer = page.locator('dialog.ofm_connectdialog[open]')
      await drawer.waitFor()
      await assertViewportDialog(drawer)
      const [window, sheet] = await Promise.all([host.boundingBox(), drawer.locator('.ofm_dialogclip').boundingBox()])
      assert.ok(sheet.x >= window.x && sheet.x + sheet.width <= window.x + window.width + 1
        && sheet.y >= window.y && sheet.y + sheet.height <= window.y + window.height + 1, 'connection drawer escaped the plugin slot')
      await page.keyboard.press('Escape')
      await drawer.waitFor({ state: 'hidden' })
      assert.equal(await launcher.evaluate(node => node === document.activeElement), true)
      await page.evaluate(() => {
        window.ofmLogEntries = Array.from({ length: 3 }, (_, index) => ({
          ts: 1780000000000 - index * 5000, model: 'qoder/deepseek-coding-2026-05', provider: 'Qoder', accountId: 'synthetic',
          durationMs: 1520, ttftMs: 124, tps: 27, inputTokens: 1000, outputTokens: 405,
          ...(index === 1 ? { error: 'synthetic failed request' } : {}),
        }))
      })
      await page.locator('#ofm-tab-logs').evaluate(node => node.click())
      const rows = body.locator('.ofm_logentry')
      const row = rows.first()
      const trigger = row.locator('summary')
      await trigger.waitFor()
      assert.equal(await rows.count(), 3)
      const rowHeight = (await row.boundingBox()).height
      assert.ok(rowHeight <= (compact ? 88 : 72), 'log rows stay scannable at ' + width)
      const failed = rows.nth(1)
      assert.equal(await failed.getAttribute('open'), null)
      assert.equal(await failed.locator('summary').getByText('失败', { exact: true }).isVisible(), true)
      assert.equal(await row.getAttribute('open'), null)
      assert.equal(await trigger.getByText('成功', { exact: true }).isVisible(), true)
      assert.ok(Math.abs((await failed.boundingBox()).height - rowHeight) < 0.02, 'failure text preserves folded row height')
      assert.match(await trigger.innerText(), /qoder\/deepseek-coding-2026-05[\s\S]+1\.52 s[\s\S]+1,405/)
      await trigger.press('Enter')
      assert.equal(await row.getAttribute('open'), '')
      await row.locator('dd').getByText('synthetic', { exact: true }).waitFor()
      await trigger.press('Enter')
      assert.equal(await row.getAttribute('open'), null)
    }
    console.log(`ok  DSH host ${width}x760: ${visited} navigation destinations rendered their page body; scrolled navigation and modal bounds passed`)
  }
  await host.evaluate(node => { node.style.width = '600px' })
  for (const id of legacy) {
    await page.locator('#ofm-tab-' + id).evaluate(button => button.click())
    await assertBody(id)
  }
  console.log('ok  all 13 programmatic legacy entries render their page body')
}

async function verifyMarketRows() {
  const initial = { id: 'model-filter', name: 'Model Filter', version: '1.0.0', type: 'enhancement',
    author: 'OFM Extensions maintainers', description: 'Filters catalog rows', tags: ['catalog', 'filter', 'models'] }
  const current = { id: 'updateable', name: '测试更新', version: '2.0.0', type: 'enhancement', updateAvailable: true }
  const search = { id: 'tools-search1api', name: 'Search1API 搜索', version: '1.4.0', type: 'enhancement',
    description: 'Search the web and news before retrieving page content.' }
  const record = item => ({ ...item, enabled: true, state: 'ready', config: [], secrets: [], permissions: { secrets: [] } })
  marketInstalled = [record({ ...current, version: '1.0.0' })]
  marketFixture = [initial, current, search, ...[1, 2, 3, 4, 5].map(number => ({
    id: 'fixture-' + number, name: '测试渠道 ' + number, version: '1.0.0', type: 'channel',
    description: '测试渠道的中文说明。', tags: ['channel', 'community'],
  }))]
  let releaseInstall, releaseUpdate, calls = 0
  const installResponse = new Promise(resolve => { releaseInstall = resolve })
  const updateResponse = new Promise(resolve => { releaseUpdate = resolve })
  const reply = async route => {
    const { id } = route.request().postDataJSON()
    assert.ok([initial.id, current.id].includes(id))
    if (++calls === 1) {
      await installResponse
      return route.fulfill({ status: 400, json: { error: 'fixture sha256 mismatch' } })
    }
    if (id === current.id) await updateResponse
    const installed = record(id === initial.id ? initial : current)
    marketInstalled = [...marketInstalled.filter(row => row.id !== id), installed]
    return route.fulfill({ json: { ok: true, record: installed, installed: marketInstalled } })
  }
  const pendingAction = async (row, label) => {
    const action = row.getByRole('button', { name: label, exact: true })
    await action.hover()
    assert.equal(await row.getByRole('status').textContent(), label)
    const contrast = await action.evaluate(button => {
      const style = getComputedStyle(button)
      const canvas = document.createElement('canvas').getContext('2d', { willReadFrequently: true })
      const luminance = color => {
        canvas.clearRect(0, 0, 1, 1)
        canvas.fillStyle = color
        canvas.fillRect(0, 0, 1, 1)
        const [red, green, blue, alpha] = canvas.getImageData(0, 0, 1, 1).data
        if (alpha !== 255) throw new Error('Expected an opaque waiting control color')
        const linear = [red, green, blue].map(value => (value /= 255) <= 0.04045
          ? value / 12.92 : ((value + 0.055) / 1.055) ** 2.4)
        return 0.2126 * linear[0] + 0.7152 * linear[1] + 0.0722 * linear[2]
      }
      const tones = [luminance(style.color), luminance(style.backgroundColor)].sort((a, b) => b - a)
      return { ratio: (tones[0] + 0.05) / (tones[1] + 0.05), opacity: style.opacity }
    })
    assert.equal(contrast.opacity, '1', label)
    assert.ok(contrast.ratio >= 4.5, label + ' has insufficient contrast under the pointer')
    return contrast.ratio.toFixed(2)
  }
  await page.route('**/extensions/install', reply)
  const previousTheme = await page.evaluate(() => {
    const previous = localStorage.getItem('ofm.panelTheme')
    localStorage.setItem('ofm.panelTheme', 'dark')
    return previous
  })
  try {
    await page.reload()
    await page.locator(shell + '[data-ofm-availability=ready]').waitFor()
    const host = page.locator('#root')
    const rows = page.locator('.ofm_extcard')
    await page.locator('#ofm-tab-extensions').evaluate(button => button.click())
    await rows.first().waitFor()
    for (const width of [320, 600, 840, 1100]) {
      await host.evaluate((node, width) => Object.assign(node.style, { width: width + 'px', height: '760px', overflowY: 'auto' }), width)
      const geometry = await rows.evaluateAll(nodes => {
        const clip = nodes[0].closest('#root').getBoundingClientRect()
        const cards = nodes.map(node => node.getBoundingClientRect())
        return {
          full: cards.filter(card => card.top >= clip.top && card.bottom <= clip.bottom).length,
          top: cards[0].top - clip.top,
          height: cards[0].height,
          versions: nodes.map(node => node.querySelector('.ofm_extmeta').getBoundingClientRect().left),
        }
      })
      await noOverflow()
      if (width >= 600) {
        assert.ok(geometry.full >= 5 && geometry.top <= 270 && geometry.height <= 76, JSON.stringify({ width, ...geometry }))
        assert.ok(Math.max(...geometry.versions) - Math.min(...geometry.versions) <= 1, 'version alignment at width ' + width)
      }
    }
    const first = rows.filter({ hasText: '模型筛选' })
    assert.match(await first.innerText(), /按模型名称或 ID 的关键词筛选目录/)
    assert.doesNotMatch(await first.innerText(), /Filters catalog rows|OFM Extensions maintainers|catalog|community/)
    assert.equal(await first.locator('img').count(), 0)
    await rows.filter({ hasText: search.name }).getByText('搜索网页和新闻，并抓取网页内容。', { exact: true }).waitFor()
    const detail = first.getByRole('button', { name: '模型筛选 · 详情' })
    await detail.press('Enter')
    const dialog = page.getByRole('dialog', { name: '模型筛选' })
    await dialog.waitFor()
    assert.equal(await page.locator('[data-ofm-extension-detail-root=true] dialog[open]').count(), 1)
    await assertViewportDialog(dialog)
    await dialog.getByText('OFM 扩展维护团队', { exact: false }).waitFor()
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    assert.equal(await detail.evaluate(node => document.activeElement === node), true)
    await host.evaluate(node => { node.style.width = '600px' })
    assert.equal(await page.locator(shell).evaluate(node => getComputedStyle(node).colorScheme), 'dark')
    const install = first.getByRole('button', { name: '安装', exact: true })
    await install.press('Enter')
    await first.locator('[aria-busy=true]').waitFor()
    assert.equal(await first.getAttribute('data-ofm-install-state'), 'pending')
    const installContrast = await pendingAction(first, '安装中…')
    await first.locator('[aria-busy=true]').evaluate(node => node.click())
    assert.equal(calls, 1)
    releaseInstall()
    await first.getByRole('alert').getByText('安装包完整性校验失败，请刷新索引后重试。').waitFor()
    assert.equal(await first.getAttribute('data-ofm-install-state'), 'failed')
    await first.getByRole('button', { name: '重试', exact: true }).press('Enter')
    await page.locator('[data-ofm-extension-id=model-filter][data-ofm-install-state=installed]').waitFor()
    assert.equal(await first.getByRole('status').innerText(), '已安装')
    assert.equal(await detail.evaluate(node => document.activeElement === node), true)
    const update = rows.filter({ hasText: current.name })
    assert.equal(await update.getAttribute('data-ofm-install-state'), 'update')
    await update.getByRole('button', { name: '更新', exact: true }).press('Enter')
    const updateContrast = await pendingAction(update, '更新中…')
    releaseUpdate()
    await page.locator('[data-ofm-extension-id=updateable][data-ofm-install-state=installed]').waitFor()
    assert.equal(await update.getByRole('status').innerText(), '已安装')
    assert.match(await update.innerText(), /2\.0\.0/)
    assert.equal(calls, 3)
    await noOverflow()
    console.log(`ok  DSH market: aligned rows at 600/840/1100, localized search tools, focus, dark hover contrast install ${installContrast}:1 / update ${updateContrast}:1`)
  } finally {
    releaseInstall()
    releaseUpdate()
    await page.unroute('**/extensions/install', reply)
    await page.evaluate(value => {
      if (value === null) localStorage.removeItem('ofm.panelTheme')
      else localStorage.setItem('ofm.panelTheme', value)
    }, previousTheme)
    marketFixture = []
    marketInstalled = []
  }
}

async function verifyHostRecovery() {
  const routes = []
  const previousCatalog = catalogFixture
  const mock = async (pattern, handler) => {
    await page.route(pattern, handler)
    routes.push([pattern, handler])
  }
  const go = async (space, id) => {
    await page.locator(`.ofm_rail [data-ofm-space="${space}"]`).click()
    await page.locator(`.ofm_context [data-ofm-destination="${id}"]`).click()
    await page.locator(`${shell}[data-page="${id}"]`).waitFor()
  }
  try {
    await page.setViewportSize({ width: 1440, height: 900 })
    await page.goto(origin)
    const disabled = { status: 503, json: { error: 'NATIVE_CANDIDATE_NOT_ENABLED' } }
    let nativeStarted = false
    const provider = { packageId: 'provider-test', providerId: 'test', name: '隔离原生渠道', state: 'pending', accounts: [] }
    await mock('**/native/status', route => route.fulfill(nativeStarted
      ? { json: { packages: [{ id: 'middleware-test', state: 'active', version: '1.0.0' }] } } : disabled))
    await mock('**/native/rpc', route => route.fulfill(nativeStarted
      ? { json: route.request().postDataJSON().method === 'channels.list' ? { channels: [provider] } : [] } : disabled))
    await go('connect', 'native-accounts')
    const middleware = page.getByRole('region', { name: '中间件状态', exact: true })
    const accountSetup = page.locator('.ofm_connectpage > .ofm_pagestate').getByRole('alert')
    for (const region of [accountSetup, middleware.getByRole('alert')]) {
      const text = await region.innerText()
      assert.match(text, /宿主未启用原生运行环境/)
      assert.match(text, /nativeCandidate: auto/)
      assert.match(text, /重启 DSH/)
    }
    assert.equal(await page.getByText('NATIVE_CANDIDATE_NOT_ENABLED', { exact: true }).count(), 0)
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { async writeText(text) { window.ofmCopied = text } } })
    })
    for (const scope of [page.locator('.ofm_connectpage > .ofm_pagestate'), middleware]) {
      await scope.getByText('查看启用步骤并复制配置', { exact: true }).click()
      await scope.getByText(/profiles\\desktop\\cordis.patch.yml/).waitFor()
      await scope.getByRole('button', { name: '复制配置' }).click()
      assert.equal(await page.evaluate(() => window.ofmCopied), '- id: our-free-model\n  name: dsh-our-free-model\n  config:\n    nativeCandidate: auto')
    }
    nativeStarted = true
    await page.locator('.ofm_connectpage > .ofm_pagestate').getByRole('button', { name: '重试' }).click()
    await page.getByText('隔离原生渠道', { exact: true }).waitFor()
    await middleware.getByRole('button', { name: '重读状态' }).click()
    await middleware.getByRole('heading', { name: 'middleware-test' }).waitFor()
    assert.equal(await page.getByText('宿主未启用原生运行环境', { exact: true }).count(), 0)

    const old = { id: 'cache-fixture', type: 'enhancement', name: '缓存里的扩展', version: '1.0.0' }
    let reads = 0, retries = 0, registryError = '', fetchedAt = Date.now() - 7 * 60 * 60_000
    await mock('**/extensions', route => {
      reads++
      return route.fulfill({ json: {
        installed: [], registry: { plugins: [old] }, registryError,
        registryMeta: { source: 'https://registry.example.invalid/index.json', fetchedAt },
      } })
    })
    await mock('**/extensions/registry/refresh', route => {
      retries++
      if (retries === 2) registryError = 'example.invalid: the registry failed its signature check'
      if (retries === 3) { registryError = ''; fetchedAt = Date.now() }
      return route.fulfill({ json: { ok: true, registry: { plugins: [old] }, installed: [] } })
    })
    await go('extend', 'extensions')
    const card = page.locator('[data-ofm-extension-id=cache-fixture]')
    await card.waitFor()
    const unconfirmed = page.getByRole('alert').filter({ hasText: '未能确认索引校验结果' })
    await unconfirmed.waitFor()
    assert.match(await unconfirmed.innerText(), /使用旧缓存/)
    const before = reads
    // The host warms a newer cache in the background before this refresh fails.
    fetchedAt++
    await page.getByRole('button', { name: '刷新索引', exact: true }).click()
    await unconfirmed.waitFor()
    assert.match(await unconfirmed.innerText(), /使用旧缓存/)
    assert.equal(await card.isVisible(), true)
    await page.locator('aside').filter({ has: unconfirmed }).getByRole('button', { name: '重试', exact: true }).click()
    const badSignature = page.getByRole('alert').filter({ hasText: '索引签名校验失败' })
    await badSignature.waitFor()
    assert.match(await badSignature.innerText(), /使用旧缓存/)
    assert.equal(await card.isVisible(), true)
    await page.locator('aside').filter({ has: badSignature }).getByRole('button', { name: '重试', exact: true }).click()
    await badSignature.waitFor({ state: 'hidden' })
    assert.equal(await unconfirmed.count(), 0)
    assert.equal(await card.isVisible(), true)
    assert.equal(retries, 3)
    assert.equal(reads - before, 6)

    let modelRefreshes = 0
    catalogFixture = [{ id: 'fixture/stored-model', name: '隔离缓存模型', availability: 'unknown' }]
    await mock('**/refresh', route => {
      modelRefreshes++
      const sources = modelRefreshes === 1 ? undefined : { free: { ok: modelRefreshes === 3, count: 1 }, kilo: { ok: true, count: 0 } }
      return route.fulfill({ json: { ok: true, sources, catalog: catalogFixture } })
    })
    await go('catalog', 'models')
    await sync()
    await page.getByText('隔离缓存模型', { exact: true }).first().waitFor()
    await page.getByRole('button', { name: '刷新清单', exact: true }).click()
    const noVerdict = page.locator('aside').filter({ hasText: '宿主未返回模型源校验结果' })
    await noVerdict.waitFor()
    assert.match(await noVerdict.innerText(), /上次读数/)
    await noVerdict.getByRole('button', { name: '重试', exact: true }).click()
    const sourceFailure = page.locator('aside').filter({ hasText: '模型源刷新失败' })
    await sourceFailure.waitFor()
    assert.match(await sourceFailure.innerText(), /免费模型/)
    assert.equal(await page.getByText('隔离缓存模型', { exact: true }).first().isVisible(), true)
    await sourceFailure.getByRole('button', { name: '重试', exact: true }).click()
    await sourceFailure.waitFor({ state: 'hidden' })
    assert.equal(modelRefreshes, 3)

    await page.evaluate(() => {
      window.ofmTestConnection = { rpc: { async call(_path, _pack, { method }) {
        const readings = {
          'provider.status': { statuses: { gemini: { accounts: { enabled: 1, total: 1 } } } },
          'account.list': { accounts: [{ id: 'gemini-fixture', enabled: true, source: window.ofmGeminiReady ? 'file' : undefined }] },
          'usage.tokenLedger': { snapshot: { entries: [], totals: {}, channels: [] } },
          'usage.tokenLedgerHistory': { history: [] },
          'usage.autoCheckin': { autoCheckin: { enabled: false } },
        }
        return { ok: true, value: readings[method] ?? {} }
      } } }
    })
    await go('connect', 'channels')
    const gemini = page.locator('[data-ofm-connection-row=gemini]')
    await gemini.getByText('正在等待授权', { exact: true }).waitFor()
    assert.equal(await gemini.getByText('已连接', { exact: true }).count(), 0)
    await page.evaluate(() => { window.ofmGeminiReady = true })
    await go('observe', 'logs')
    const log = page.getByRole('region', { name: '渠道请求日志', exact: true })
    await log.getByRole('heading', { name: '还没有渠道请求记录' }).waitFor()
    assert.match(await log.innerText(), /免费车道的用量可在概览查看/)
    await go('connect', 'channels')
    await gemini.getByText('已连接', { exact: true }).waitFor()
    console.log('ok  host recovery: native setup and recovery, stale and invalid indexes, model refresh, Gemini waiting and channel log scope')
  } finally {
    catalogFixture = previousCatalog
    for (const [pattern, handler] of routes) await page.unroute(pattern, handler)
  }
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


async function remediation() {
  const failures = []
  const heading = (name, level = 2) => page.getByRole('heading', { name, level, exact: true })
  const button = name => page.getByRole('button', { name, exact: true })
  const command = () => page.getByRole('combobox', { name: '搜索页面或操作' })
  const routeTo = async (id, width = 1440, height = 900) => {
    await page.setViewportSize({ width, height })
    await page.evaluate(value => {
      localStorage.setItem('ofm.tab', value)
      localStorage.setItem('ofm.workspace.section', value === 'accounts' ? 'accounts' : 'tools')
      localStorage.removeItem('ofm.interfaceMotion')
    }, id)
    await page.reload()
    await page.locator(main).locator('h1').waitFor()
  }
  const waitForFocus = locator => locator.evaluate(node => node === document.activeElement)
  const visibleOnFirstScreen = async locator => {
    const rect = await locator.boundingBox({ timeout: 2400 })
    assert.ok(rect && rect.height >= 39.99 && rect.y >= 0 &&
      rect.y + rect.height <= page.viewportSize().height, JSON.stringify(rect))
  }
  const run = async (id, test) => {
    const firstError = errors.length
    try {
      await test()
      assert.deepEqual(errors.slice(firstError), [])
      console.log('PASS', id)
    } catch (error) {
      failures.push(id)
      console.error('FAIL', id, String(error.message), String(error.stack).split('\n').find(line => line.includes('plugin-nav-layout-ui-test.mjs')) ?? '')
    } finally {
      holdNews = holdEac = false
      newsPending?.()
      newsPending = undefined
      for (const resolve of eacPending.splice(0)) resolve()
      releaseStats()
      respondToSummary = true
      summaryPending?.()
      summaryStatus = 200
      laneAvailable = false
      nativeStatus = 200
      nativeEnabled = false
      newsReadStatus = newsWriteStatus = 200
      newsState = { items: [], fetchedAt: 0 }
      disclaimerAck = true
      eacStatus = { available: false, authorized: false }
      rows = []
      await page.emulateMedia({ reducedMotion: 'no-preference' })
    }
  }
  await page.goto(origin)
  for (const status of [401, 403]) {
    await run('F-01-' + status, async () => {
      holdEac = true
      eacStatus = { available: true, authorized: true, login: 'late-session' }
      const day = new Date().toISOString().slice(0, 10)
      rows = [{ day, total: 231 }]
      await routeTo('free')
      await page.waitForFunction(() => document.querySelector('.ofm_usagetotal')?.textContent === '231')
      while (eacPending.length === 0) await new Promise(resolve => setTimeout(resolve, 10))
      summaryStatus = status
      await sync()
      const blocked = status === 401 ? '会话已过期' : '当前会话没有访问权限'
      await heading(blocked).waitFor()
      const oldEac = eacPending.shift()
      oldEac()
      const before = eacRequests
      summaryStatus = 200
      eacStatus = { available: true, authorized: true, login: 'current-session' }
      rows = [{ day, total: 874 }]
      holdStats = true
      const summaryReceived = page.waitForResponse(response => response.url().endsWith('/summary') && response.status() === 200)
      await page.evaluate(() => window.dispatchEvent(new Event('online')))
      await summaryReceived
      await page.waitForTimeout(100)
      assert.equal(await heading(blocked).isVisible(), true, 'summary alone cleared the authorization verdict')
      assert.equal(await page.getByText('已授权', { exact: true }).count(), 0, 'late EAC result entered the new generation')
      releaseStats()
      await page.waitForTimeout(100)
      assert.equal(await heading(blocked).isVisible(), true, 'the current EAC check was still pending')
      assert.ok(eacRequests > before, 'EAC status was not reread')
      holdEac = false
      for (const resolve of eacPending.splice(0)) resolve()
      await page.waitForFunction(() => document.querySelector('.ofm_usagetotal')?.textContent === '874')
      await page.getByText('已授权', { exact: true }).first().waitFor()
      assert.equal(await heading(blocked).count(), 0)
    })
  }

  await run('F-02-loading', async () => {
    holdNews = true
    await routeTo('news', 390, 844)
    await page.locator('[data-ofm-state=loading]').waitFor({ timeout: 1500 })
    assert.equal(await heading('尚未检查公告').count(), 0)
    holdNews = false
    newsPending()
    await heading('尚未检查公告').waitFor()
    assert.equal(await button('检查新公告').count(), 1)
  })
  for (const [id, state, status, expected] of [
    ['transport', { items: [], fetchedAt: 0 }, 503, '无法读取公告'],
    ['first-error', { items: [], fetchedAt: 0, error: 'fixture failure' }, 200, '无法读取公告'],
    ['empty', { items: [], fetchedAt: Date.now() }, 200, '暂无公告'],
    ['stale', { items: [], fetchedAt: Date.now(), error: 'fixture failure' }, 200, '公告检查失败，已保留上次结果'],
  ]) {
    await run('F-02-' + id, async () => {
      newsState = state
      newsReadStatus = status
      await routeTo('news', 390, 844)
      const alert = page.locator(main).getByRole('alert')
      if (id === 'empty') {
        await page.locator('[data-ofm-state=empty]').waitFor()
        assert.equal(await alert.count(), 0)
        assert.equal(await heading('尚未检查公告').count(), 0)
      } else {
        await alert.getByText(expected, { exact: true }).waitFor({ timeout: 1500 })
        assert.equal(await heading('尚未检查公告').count(), 0)
        assert.equal(await button('检查新公告').isEnabled(), true)
      }
    })
  }
  await run('F-02-refresh', async () => {
    newsState = { items: [], fetchedAt: Date.now() }
    newsWriteStatus = 503
    await routeTo('news')
    await button('检查新公告').click()
    await page.getByRole('alert').getByText('未能检查新公告', { exact: true }).waitFor({ timeout: 1500 })
    assert.equal(await button('检查新公告').isEnabled(), true)
    newsWriteStatus = 200
    await button('检查新公告').click()
    await page.getByRole('alert').waitFor({ state: 'detached' })
  })

  for (const reducedMotion of ['no-preference', 'reduce']) {
    await run('F-03/V-01-' + reducedMotion, async () => {
      await page.emulateMedia({ reducedMotion })
      await routeTo('about', 390, 700)
      const open = button('阅读完整原文')
      await open.waitFor()
      await open.focus()
      const widthBefore = await page.locator(shell).evaluate(node => node.getBoundingClientRect().width)
      await page.keyboard.press('Enter')
      const modal = page.getByRole('dialog', { name: DISCLAIMER.title })
      const body = modal.locator('.ofm_annbody')
      await modal.waitFor()
      assert.equal(await page.locator(shell).evaluate(node => node.getBoundingClientRect().width), widthBefore,
        'opening a modal does not reserve extra space for overlay scrollbars')
      assert.equal(await waitForFocus(body), true, 'the reading area needs initial focus')
      await page.locator('#host-search').evaluate(node => node.focus())
      assert.equal(await waitForFocus(body), true, 'the host is inert while the document is open')
      assert.equal(await modal.evaluate(node => node.matches(':modal')), true)
      const durations = await modal.evaluate(node => node.getAnimations({ subtree: true })
        .filter(animation => animation.effect.target.matches('.ofm_dialogscrim,.ofm_dialogslide,.ofm_dialogsurface'))
        .map(animation => animation.effect.getTiming().duration))
      assert.ok(reducedMotion === 'reduce' ? durations.length === 0
        : durations.every(duration => duration >= 120 && duration <= 320), JSON.stringify(durations))
      await page.keyboard.press('PageDown')
      await page.waitForFunction(() => document.querySelector('.ofm_disclaimer .ofm_annbody')?.scrollTop > 0)
      await page.keyboard.press('End')
      await page.waitForFunction(() => {
        const node = document.querySelector('.ofm_disclaimer .ofm_annbody')
        return node.scrollHeight - node.clientHeight - node.scrollTop <= 2
      })
      for (let index = 0; index < 4; index++) {
        await page.keyboard.press(index % 2 ? 'Shift+Tab' : 'Tab')
        assert.equal(await modal.evaluate(node => node.contains(document.activeElement)), true)
      }
      assert.ok((await modal.getByRole('button', { name: DISCLAIMER.accept }).boundingBox()).height >= 40)
      await page.keyboard.press('Escape')
      await modal.waitFor({ state: 'hidden' })
      assert.equal(await waitForFocus(open), true)
      disclaimerAck = false
      await routeTo('free', 390, 700)
      await modal.waitFor()
      assert.equal(await waitForFocus(body), true)
      await page.keyboard.press('Escape')
      assert.equal(await modal.isVisible(), true)
      const count = disclaimerRequests
      await modal.getByRole('button', { name: DISCLAIMER.accept }).click()
      await modal.waitFor({ state: 'hidden' })
      assert.equal(disclaimerRequests, count + 1)
      assert.equal(await waitForFocus(page.locator(main)), true)
    })
  }

  for (const width of [390, 600, 1100]) {
    await run('V-02-' + width, async () => {
      await routeTo('free', width === 390 ? 390 : 1440, width === 390 ? 844 : 900)
      await page.locator('#root').evaluate((root, max) => { root.style.maxWidth = max + 'px' }, width)
      await page.locator(main).focus()
      await page.keyboard.press('Control+k')
      const search = command()
      await search.waitFor()
      await assertViewportDialog(page.locator(commands))
      await page.waitForTimeout(260)
      const measure = () => search.evaluate(input => [input, input.closest('dialog').querySelector('h2'),
        input.closest('dialog').querySelector('[role=listbox]'), input.closest('dialog').querySelector('.ofm_commandfoot')]
        .map(node => node.getBoundingClientRect().y))
      const original = await measure()
      assert.ok(await page.getByRole('option').count() > 10)
      await search.fill('运行日志')
      assert.equal(await page.getByRole('option').count(), 1)
      for (const [index, y] of (await measure()).entries()) assert.ok(Math.abs(original[index] - y) <= 1, 'one result moved row ' + index)
      await search.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true })
      assert.equal(await search.isVisible(), true)
      await search.fill('未匹配的输入法文字')
      assert.equal(await page.getByRole('option').count(), 0)
      for (const [index, y] of (await measure()).entries()) assert.ok(Math.abs(original[index] - y) <= 1, 'zero results moved row ' + index)
      await page.keyboard.press('Escape')
      const dialog = page.locator('dialog.ofm_commanddialog')
      assert.equal(await dialog.getAttribute('data-open'), 'false', 'Escape closes a nonempty search')
      await page.waitForTimeout(80)
      await page.keyboard.press('Control+k')
      await search.waitFor()
      assert.equal(await dialog.getAttribute('data-open'), 'true')
      assert.equal(await waitForFocus(search), true)
      await page.keyboard.press('Escape')
      await search.waitFor({ state: 'hidden' })
    })
  }
  await run('V-02-reduce', async () => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await routeTo('free', 390, 844)
    const menu = button('打开导航')
    await menu.focus()
    await page.keyboard.press('Enter')
    await page.locator(compactNav).waitFor()
    const quickNavigation = page.locator('.ofm_topbar .ofm_commandbutton')
    await quickNavigation.click()
    const search = command()
    await search.fill('运行日志')
    await page.keyboard.press('Escape')
    await search.waitFor({ state: 'hidden' })
    assert.equal(await waitForFocus(quickNavigation), true)
    await page.keyboard.press('Control+k')
    await search.waitFor()
    assert.equal(await waitForFocus(search), true)
    assert.equal(await search.inputValue(), '')
  })
  await run('V-03-breakpoints', async () => {
    await routeTo('free')
    for (const [before, after, from, to] of [
      [840, 839, '.ofm_context [aria-current=page]', '.ofm_navtoggle button'],
      [839, 840, '.ofm_navtoggle button', '.ofm_context [aria-current=page]'],
      [600, 599, '.ofm_navtoggle button', '.ofm_navtoggle button'],
      [599, 600, '.ofm_navtoggle button', '.ofm_navtoggle button'],
    ]) {
      const resize = size => page.locator('#root').evaluate((root, value) => { root.style.maxWidth = value + 'px' }, size)
      await resize(before)
      await page.locator(from).focus()
      await resize(after)
      try {
        await page.waitForFunction(selector => document.activeElement === document.querySelector(selector), to, { timeout: 1000 })
      } catch (error) {
        const selected = await page.locator(':focus').evaluateAll(nodes => nodes.map(node => node.outerHTML.slice(0, 250)))
        throw new Error(before + '→' + after + ' expected ' + to + ', focus ' + JSON.stringify(selected), { cause: error })
      }
    }
  })
  await run('V-03-inline-navigation', async () => {
    await routeTo('settings', 600, 760)
    await page.getByText('界面主题', { exact: true }).first().waitFor()
    const host = page.locator('#root')
    await host.evaluate(node => Object.assign(node.style, { height: '760px', overflowY: 'auto' }))
    const before = await host.boundingBox()
    await button('打开导航').click()
    const navigation = page.locator(compactNav)
    await navigation.waitFor()
    const geometry = await navigation.evaluate((node, selector) => {
      const { bottom, height } = node.getBoundingClientRect()
      return { bottom, height, contentTop: document.querySelector(selector).getBoundingClientRect().top }
    }, main)
    assert.ok(geometry.bottom <= geometry.contentTop + 1 && geometry.height <= 180, JSON.stringify(geometry))
    console.log('600px inline navigation geometry:', JSON.stringify(geometry))
    assert.equal(await page.locator('dialog:modal').count(), 0)
    assert.equal(await host.evaluate(node => getComputedStyle(node).overflowY), 'auto')
    assert.deepEqual(await host.boundingBox(), before)
    for (const name of spaceOrder) {
      const rect = await navigation.getByRole('button', { name, exact: true }).boundingBox()
      assert.ok(rect && rect.y + rect.height <= 760, name + ' is not visible in the compact navigation')
    }
    await page.keyboard.press('Escape')
    await navigation.waitFor({ state: 'hidden' })
    assert.equal(await waitForFocus(button('打开导航')), true)
  })
  await run('feedback-disabled-route', async () => {
    await routeTo('feedback', 390, 844)
    await heading('反馈与许愿', 1).waitFor()
    await page.getByText('反馈功能当前未启用', { exact: true }).waitFor()
    assert.equal(await page.locator('[data-ofm-destination=feedback]').count(), 0, 'the disabled page stays out of the visible navigation')
    assert.equal(await page.locator('#ofm-workspace').count(), 1, 'the direct legacy route renders a real page body')
  })
  await run('P2-01-detail-return', async () => {
    nativeEnabled = true
    nativeItems = 20
    for (const [width, height, slot] of [[1440, 900, 1100], [1024, 768, 984], [390, 844, 370], [320, 768, 300]]) {
      await routeTo('native-pages', width, height)
      const root = page.locator('#root')
      await root.evaluate((node, size) => {
        Object.assign(node.style, { maxWidth: size + 'px', height: '480px', overflowY: 'auto' })
      }, slot)
      const item = page.locator('.ofm_nativelist').getByRole('button', { name: /扩展测试页 9/ })
      await item.focus()
      const rowId = await item.getAttribute('data-ofm-native-row')
      const saved = await root.evaluate(node => node.scrollTop)
      assert.ok(saved > 40, `${width}px: fixture did not scroll`)
      await page.keyboard.press('Enter')
      await page.getByRole('button', { name: '关闭设置页', exact: true }).click()
      await page.waitForFunction(id => document.activeElement?.dataset.ofmNativeRow === id, rowId)
      const result = await item.evaluate(node => {
        const container = node.closest('#root')
        const row = node.getBoundingClientRect()
        const bounds = container.getBoundingClientRect()
        return { top: container.scrollTop, visible: row.top >= bounds.top && row.bottom <= bounds.bottom }
      })
      assert.ok(result.visible && Math.abs(result.top - saved) <= 2, JSON.stringify({ width, saved, result }))
    }
  })
  for (const colorScheme of ['light', 'dark']) {
    await run('V-04-' + colorScheme, async () => {
      await routeTo('settings', 320, 768)
      await page.evaluate(theme => {
        document.documentElement.style.fontSize = '200%'
        document.documentElement.dataset.theme = theme
      }, colorScheme)
      for (const [label, value] of [['界面语言', '简体中文'], ['界面主题', '跟随宿主']]) {
        const control = page.getByRole('combobox', { name: label })
        await control.waitFor()
        const geometry = await control.evaluate(node => {
          const c = getComputedStyle(node)
          const canvas = document.createElement('canvas').getContext('2d')
          canvas.font = c.font
          return {
            value: node.selectedOptions[0].text,
            width: node.clientWidth - parseFloat(c.paddingInlineStart) - parseFloat(c.paddingInlineEnd) - 4,
            textWidth: canvas.measureText(node.selectedOptions[0].text).width,
            top: node.getBoundingClientRect().top,
            titleTop: node.closest('.ofm_setrow').querySelector('.ofm_setrowlabel').getBoundingClientRect().top,
            appearance: c.appearance,
          }
        })
        assert.equal(geometry.value, value)
        assert.ok(geometry.width >= geometry.textWidth && geometry.top > geometry.titleTop && geometry.appearance === 'none', JSON.stringify(geometry))
      }
      assert.ok(await page.locator('.ofm_setrowhint').first().evaluate(node => parseFloat(getComputedStyle(node).fontSize)) >= 24)
      await noOverflow()
    })
  }
  await run('V-05-overview', async () => {
    await routeTo('free')
    const empty = heading('还没有用量记录')
    await empty.waitFor()
    assert.equal(await page.locator(main).getByRole('button').filter({ hasText: 'API 接入' }).count(), 1)
    assert.equal(await page.locator('.ofm_overview .ofm_statusband').getByText('EAC 授权', { exact: true }).count(), 0)
    assert.equal(await page.locator('.ofm_overview .ofm_inspect').getByText('本地服务', { exact: true }).count(), 0)
    assert.equal(await page.locator('.ofm_overview .ofm_inspect').count(), 1)
    laneAvailable = true
    await routeTo('free')
    await empty.waitFor()
    assert.equal(await page.locator('.ofm_overview .ofm_inspect').count(), 0, 'there are no inspection rows to justify a column')
    assert.equal(await page.locator('.ofm_overviewgrid').evaluate(node => getComputedStyle(node).gridTemplateColumns.split(' ').length), 1)
  })
  await run('V-06-usage', async () => {
    await routeTo('ledger', 390, 844)
    await visibleOnFirstScreen(button('刷新'))
    await visibleOnFirstScreen(button('今日数据'))
    await visibleOnFirstScreen(button('全部历史'))
    assert.equal(await page.locator(main).getByText('Token 用量', { exact: true }).count(), 0)
  })
  await run('V-06-market', async () => {
    await routeTo('extensions', 390, 844)
    await visibleOnFirstScreen(page.getByPlaceholder('搜索扩展'))
    await visibleOnFirstScreen(page.getByRole('switch', { name: '自动更新' }))
    assert.equal(await page.getByRole('button', { name: '返回插件中心' }).count(), 0)
  })
  await run('V-07-controls', async () => {
    await routeTo('logs', 390, 844)
    for (const n of ['10', '20']) await visibleOnFirstScreen(button(n))
    await routeTo('extensions', 390, 844)
    await visibleOnFirstScreen(button('发现'))
    await routeTo('settings', 390, 844)
    for (const theme of ['light', 'dark']) {
      await page.evaluate(value => { document.documentElement.dataset.theme = value }, theme)
      const sw = page.getByRole('switch', { name: '视觉特效', exact: true })
      const result = await sw.evaluate(node => {
        const thumb = node.querySelector('i')
        const panel = node.closest('.ofm_groupcard')
        function luminance(color) {
          const channels = color.match(/[0-9.]+/g).slice(0, 3).map(Number)
          const rgb = color.startsWith('color(srgb') ? channels : channels.map(value => value / 255)
          const linear = rgb.map(value => value <= .04045 ? value / 12.92 : ((value + .055) / 1.055) ** 2.4)
          return linear[0] * .2126 + linear[1] * .7152 + linear[2] * .0722
        }
        const colors = [getComputedStyle(thumb).borderTopColor, getComputedStyle(panel).backgroundColor].map(luminance)
        const rect = node.getBoundingClientRect()
        return { contrast: (Math.max(...colors) + .05) / (Math.min(...colors) + .05), width: rect.width, height: rect.height }
      })
      assert.ok(result.width >= 40 && result.height >= 40 && result.contrast >= 3, JSON.stringify(result))
    }
  })
  await run('V-08-recovery-action', async () => {
    summaryStatus = 403
    await routeTo('free', 390, 844)
    await page.getByRole('alert').getByText('当前会话没有访问权限').waitFor()
    const retry = button('重新检查权限')
    await retry.waitFor({ timeout: 1500 })
    await retry.focus()
    await page.keyboard.press('Enter')
    await page.getByRole('alert').getByText('当前会话没有访问权限').waitFor()
    assert.equal(await waitForFocus(retry), true)
  })
  await run('V-09/P2-08-copy', async () => {
    await routeTo('upgrade')
    await page.getByRole('link', { name: '在 GitHub 为项目加星', exact: true }).waitFor({ timeout: 1300 })
    const copy = await page.evaluate(() => plugin.__test.DICT.zh)
    for (const key of ['forward.baseUrl', 'gw.relayUrl', 'sub.baseUrl', 'agg.baseUrl']) assert.equal(copy[key], 'API 基础地址')
    assert.match(copy['atlas.settingsPageHint'], /免费模型|宿主/)
  })
  await run('P2-02-legacy-navigation', async () => {
    await routeTo('free')
    const compatibility = page.locator('[data-ofm-compat]')
    assert.equal(await compatibility.isHidden(), true)
    assert.equal(await compatibility.getAttribute('aria-hidden'), 'true')
    assert.equal(await compatibility.getByRole('tab').count(), 0)
    const tabs = compatibility.locator('[role=tab]')
    assert.equal(await tabs.count(), legacy.length)
    assert.ok(await tabs.evaluateAll(nodes => nodes.every(node => node.tabIndex === -1 && !node.disabled && !node.closest('[inert]'))))
    assert.equal(await page.locator('.ofm_context [aria-current=page]').getAttribute('aria-selected'), null)
    await compatibility.locator('#ofm-tab-workspace').evaluate(button => button.click())
    await page.locator(shell + '[data-page=workspace]').waitFor()
  })
  for (const [type, code] of [['json', 'ACCESS_DENIED'], ['text', 'Forbidden'], ['json', 'OWNER_SESSION_REQUIRED']]) {
    await run('P2-03-' + code, async () => {
      nativeStatus = 403
      nativeError = code
      nativeContentType = type
      await routeTo('native-pages')
      await heading('当前会话无权查看原生扩展页面').waitFor({ timeout: 1500 })
      const diagnostic = page.locator('[data-ofm-code]')
      assert.match(await diagnostic.textContent(), new RegExp(type === 'text' ? '403' : code))
      assert.equal(await diagnostic.isVisible(), false)
    })
  }
  await run('P2-04-saved-entry', async () => {
    nativeStatus = 503
    nativeEnabled = true
    await routeTo(nativeId)
    await page.waitForTimeout(170)
    assert.equal(await page.evaluate(() => localStorage.getItem('ofm.tab')), nativeId)
    nativeStatus = 200
    await page.reload()
    await page.locator('iframe[sandbox]').waitFor()
    assert.equal(await page.locator(shell).getAttribute('data-page'), nativeId)
  })
  await run('P2-05-import-focus', async () => {
    await routeTo('accounts')
    const entry = page.getByRole('button', { name: '导入账号', exact: true }).last()
    await entry.focus()
    await page.keyboard.press('Enter')
    assert.equal(await waitForFocus(page.getByRole('combobox', { name: '服务商' })), true)
  })
  await run('P2-06-touch-navigation-label', async () => {
    const touch = await browser.newContext({ viewport: { width: 390, height: 700 }, hasTouch: true, isMobile: true })
    try {
      const tab = await touch.newPage()
      await tab.route('**/*', serveFixture)
      await tab.goto(origin)
      const open = tab.getByRole('button', { name: '打开导航', exact: true })
      assert.equal(await open.innerText(), '打开导航')
      await open.tap()
      await tab.locator(compactNav).waitFor()
      const close = tab.getByRole('button', { name: '收起导航', exact: true })
      await close.waitFor()
      assert.equal(await close.innerText(), '收起导航')
      await close.tap()
      await tab.locator(compactNav).waitFor({ state: 'hidden' })
    } finally { await touch.close() }
  })
  await run('P2-06-reduce-geometry', async () => {
    await page.emulateMedia({ reducedMotion: 'reduce' })
    await routeTo('settings', 390, 844)
    const motionButton = button('应用').first()
    await motionButton.scrollIntoViewIfNeeded()
    const before = await motionButton.boundingBox()
    await page.mouse.move(before.x + before.width / 2, before.y + before.height / 2)
    await page.mouse.down()
    try {
      const pressed = await motionButton.boundingBox()
      assert.deepEqual(pressed, before)
    } finally { await page.mouse.up() }
  })
  assert.deepEqual(failures, [], 'remediation findings still failing')
}


async function finalReview() {
  const failures = []
  const heading = (name, level = 2) => page.getByRole('heading', { name, level, exact: true })
  const button = name => page.getByRole('button', { name, exact: true })
  const eacSection = () => page.locator('.ofm_sec').filter({ has: page.locator('.ofm_sec_title', { hasText: 'EAC 渠道授权' }) }).first()
  const command = () => page.getByRole('combobox', { name: '搜索页面或操作' })
  const routeTo = async (id, width = 1440, height = 900) => {
    await page.setViewportSize({ width, height })
    await page.evaluate(value => {
      localStorage.setItem('ofm.tab', value)
      localStorage.setItem('ofm.workspace.section', value === 'accounts' ? 'accounts' : 'tools')
      localStorage.removeItem('ofm.interfaceMotion')
    }, id)
    await page.reload()
    await page.locator(main).locator('h1').waitFor()
  }
  const waitForFocus = locator => locator.evaluate(node => node === document.activeElement)
  const run = async (id, test) => {
    const firstError = errors.length
    try {
      await test()
      assert.deepEqual(errors.slice(firstError), [])
      console.log('PASS', id)
    } catch (error) {
      failures.push(id)
      console.error('FAIL', id, String(error.message))
    } finally {
      holdEac = false
      for (const resolve of eacPending.splice(0)) resolve()
      holdLoginStart = false
      for (const resolve of loginPending.splice(0)) resolve()
      holdNews = false
      newsPending?.()
      newsPending = undefined
      holdNewsWrite = false
      newsWritePending?.()
      newsWritePending = undefined
      holdStats = false
      for (const resolve of statsPending.splice(0)) resolve()
      respondToSummary = true
      summaryPending?.()
      summaryPending = undefined
      summaryStatus = 200
      statsStatus = 200
      eacReadStatus = 200
      eacStatus = { available: false, authorized: false }
      laneAvailable = false
      nativeStatus = 200
      nativeEnabled = false
      newsReadStatus = newsWriteStatus = 200
      newsState = { items: [], fetchedAt: 0 }
      rows = []
      disclaimerAck = true
      loginStartStatus = 200
      loginStartBody = null
      loginPollResult = { status: 'pending' }
      await page.evaluate(() => sessionStorage.clear())
      await page.emulateMedia({ reducedMotion: 'no-preference' })
    }
  }
  await page.goto(origin)
  await page.locator('.ofm_shell').waitFor()
  await page.waitForFunction(() => document.querySelector('.ofm_shell')?.dataset.ofmAvailability === 'ready')

  await run('F-01-login-generation', async () => {
    laneAvailable = true
    eacStatus = { available: true, authorized: false, login: '' }
    holdLoginStart = true
    await routeTo('eac')
    const section = eacSection()
    await section.waitFor()
    const login = section.getByRole('button', { name: '使用 GitHub 登录', exact: true })
    await login.waitFor()
    await login.click()
    await section.getByRole('button', { name: '正在打开浏览器…', exact: true }).waitFor()
    while (loginPending.length === 0) await new Promise(resolve => setTimeout(resolve, 10))
    summaryStatus = 401
    await sync()
    await heading('会话已过期').waitFor()
    summaryStatus = 200
    await button('重新检查会话').click()
    await eacSection().waitFor()
    const fresh = eacSection().getByRole('button', { name: '使用 GitHub 登录', exact: true })
    await fresh.waitFor({ timeout: 2000 })
    assert.equal(await fresh.isEnabled(), true, 'old login/start still blocks the recovered session')
    await fresh.click()
    while (loginPending.length < 2) await new Promise(resolve => setTimeout(resolve, 10))
    loginPending.shift()()
    await page.waitForTimeout(120)
    const secondBusy = eacSection().getByRole('button', { name: '正在打开浏览器…', exact: true })
    await secondBusy.waitFor()
    assert.equal(await secondBusy.isDisabled(), true, 'old completion released the new login')
    loginPending.shift()()
    await eacSection().getByText('浏览器正在等待授权，完成后本页会自动确认。', { exact: true }).waitFor({ timeout: 2000 })
  })

  await run('saver-local-write-confirmation', async () => {
    const switches = [
      ['enabled', '启用本地应答'], ['quota', '额度探测'], ['prefix', '命令前缀'],
      ['title', '会话标题'], ['suggestion', '建议模式'], ['filepath', '文件路径提取'],
    ]
    const before = { enabled: true, quota: false, prefix: true, title: false, suggestion: true, filepath: false }
    const endpoint = origin + '/api/our-free-model/local-optimize'
    const writes = []
    let response = {}
    const handle = route => {
      if (route.request().method() === 'GET') return route.fulfill({ json: before })
      writes.push(route.request().postDataJSON())
      return route.fulfill({ json: response })
    }
    await page.route(endpoint, handle)
    try {
      await routeTo('saver')
      const surface = page.locator(main)
      const toggle = label => surface.getByRole('switch', { name: label, exact: true })
      const unknown = surface.getByRole('status').filter({ hasText: '本地应答保存结果未知' })
      const saved = page.getByText('Token 压缩设置已保存。', { exact: true })
      const assertSwitches = async expected => {
        for (const [key, label] of switches) {
          assert.equal(await toggle(label).getAttribute('aria-checked'), String(expected[key]), label)
        }
      }
      for (const [key, label] of switches) {
        await toggle(label).click()
        await unknown.waitFor()
        assert.deepEqual(writes.at(-1), { [key]: !before[key] })
        assert.equal(await saved.count(), 0, label)
      }
      await assertSwitches(before)

      response = { ok: true, localOptimize: { title: true } }
      await toggle('会话标题').click()
      await unknown.waitFor()
      await assertSwitches(before)
      assert.equal(await saved.count(), 0)

      const after = { ...before, title: true }
      response = { ok: true, localOptimize: after }
      await toggle('会话标题').click()
      await saved.waitFor()
      await unknown.waitFor({ state: 'hidden' })
      await assertSwitches(after)
    } finally {
      await page.unroute(endpoint, handle)
    }
  })

  await run('V-08-eac-four-states', async () => {
    laneAvailable = true
    eacReadStatus = 503
    eacStatus = { error: 'Private upstream diagnostic' }
    await routeTo('eac')
    let section = eacSection()
    await section.getByRole('heading', { name: '无法读取 EAC 授权状态', exact: true }).waitFor({ timeout: 2000 })
    assert.equal(await section.getByText('当前运行环境未解锁 EAC 协付车道，无法进行 GitHub 授权。', { exact: true }).count(), 0)
    const retry = section.getByRole('button', { name: '重新读取授权状态', exact: true })
    await retry.waitFor()
    eacReadStatus = 200
    eacStatus = { available: false, authorized: false }
    await retry.click()
    await section.getByText('当前运行环境未解锁 EAC 协付车道，无法进行 GitHub 授权。', { exact: true }).waitFor()
    eacStatus = { available: true, authorized: false, login: '' }
    await routeTo('eac')
    section = eacSection()
    await section.getByText('未授权', { exact: true }).waitFor()
    await section.getByRole('button', { name: '使用 GitHub 登录', exact: true }).waitFor()
    eacStatus = { available: true, authorized: true, login: 'owner' }
    await routeTo('eac')
    section = eacSection()
    await section.getByText('已授权', { exact: true }).waitFor()
    assert.equal(await section.getByText('当前运行环境未解锁 EAC 协付车道，无法进行 GitHub 授权。', { exact: true }).count(), 0)
  })

  for (const [width, height, container] of [[390, 844, undefined], [1440, 900, 1100]]) {
    await run('V-08-skeleton-' + width, async () => {
      laneAvailable = true
      eacStatus = { available: false, authorized: false }
      rows = []
      respondToSummary = false
      await routeTo('free', width, height)
      if (container) await page.locator('#root').evaluate((root, value) => { root.style.maxWidth = value + 'px' }, container)
      await page.locator('.ofm_overview[data-overview-state=loading]').waitFor()
      await page.locator('.ofm_usageview').waitFor()
      const skeleton = page.locator('.ofm_usageview .ofm_chartskeleton')
      assert.equal(await skeleton.getAttribute('data-ofm-skeleton'), 'false', 'a fast request should not flash placeholders')
      await page.locator('.ofm_usageview .ofm_chartskeleton[data-ofm-skeleton=true]').waitFor()
      const loading = await page.locator('.ofm_usageview').evaluate(node => {
        const rect = node.getBoundingClientRect()
        const grid = node.closest('.ofm_overviewgrid')
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, columns: getComputedStyle(grid).gridTemplateColumns.split(' ').length, inspect: Boolean(node.closest('.ofm_overviewgrid').querySelector('.ofm_inspect')) }
      })
      assert.ok(summaryPending)
      summaryPending()
      await heading('还没有用量记录').waitFor()
      const ready = await page.locator('.ofm_usageview').evaluate(node => {
        const rect = node.getBoundingClientRect()
        const grid = node.closest('.ofm_overviewgrid')
        return { x: rect.x, y: rect.y, width: rect.width, height: rect.height, columns: getComputedStyle(grid).gridTemplateColumns.split(' ').length, inspect: Boolean(node.closest('.ofm_overviewgrid').querySelector('.ofm_inspect')) }
      })
      for (const edge of ['x', 'y', 'width', 'height']) assert.ok(Math.abs(loading[edge] - ready[edge]) <= 1, edge + ': ' + JSON.stringify({ loading, ready }))
      assert.equal(loading.columns, ready.columns, JSON.stringify({ loading, ready }))
      assert.equal(loading.inspect, ready.inspect, JSON.stringify({ loading, ready }))
      assert.equal(ready.inspect, false)
    })
  }

  await run('V-08-permission-receipt-and-action', async () => {
    eacStatus = { available: true, authorized: false }
    loginPollResult = { status: 'unstarred', login: 'fixture' }
    await routeTo('eac', 390, 844)
    const section = eacSection()
    await section.getByRole('button', { name: '使用 GitHub 登录', exact: true }).click()
    const retry = section.getByRole('button', { name: '我已加星，重新检查', exact: true })
    await retry.waitFor()
    const describedBy = await retry.getAttribute('aria-describedby')
    assert.match(await section.locator(`[id="${describedBy}"]`).textContent(), /仍无模型读取权限/)
    assert.equal(await section.locator('a[aria-current=step]').getAttribute('data-variant'), 'primary')
    const requests = loginPollRequests
    await retry.click()
    assert.equal(loginPollRequests, requests + 1, 'checking must poll the existing login immediately')
  })

  await run('V-10-provider-detail-and-return', async () => {
    providerFixture = Array.from({ length: 14 }, (_, index) => ({ id: `provider-${index}`, name: `测试供应商 ${index}`,
      baseUrl: 'https://provider.test/v1', format: 'openai-chat', authKind: 'apiKey', category: 'free-tier', modelCount: 2 }))
    try {
      for (const [width, height, slot, mode] of [[1440, 900, 1100, 'split'], [1024, 768, 984, 'drawer'],
        [390, 844, 370, 'page'], [320, 768, 300, 'page']]) {
        await routeTo('aggregate', width, height)
        const host = page.locator('#root')
        await host.evaluate((node, size) => { Object.assign(node.style, { maxWidth: `${size}px`, height: '480px', overflow: 'auto' }) }, slot)
        const layout = page.locator('.ofm_providerlayout')
        await page.waitForFunction(value => document.querySelector('.ofm_providerlayout')?.dataset.mode === value, mode)
        const row = layout.locator('button[data-provider=provider-8]')
        await row.scrollIntoViewIfNeeded()
        await row.focus()
        const original = await host.evaluate(node => node.scrollTop)
        assert.ok(original > 40, `${width}px provider fixture needs an actual scroll position`)
        await page.keyboard.press('Enter')
        const title = page.getByRole('heading', { name: '测试供应商 8', exact: true })
        await title.waitFor()
        assert.equal(await waitForFocus(title), true, `${width}px provider detail heading focus`)
        if (mode === 'drawer') await page.keyboard.press('Escape')
        else await button('返回列表').click()
        await page.waitForFunction(() => document.activeElement?.dataset.provider === 'provider-8')
        assert.ok(Math.abs(await host.evaluate(node => node.scrollTop) - original) <= 2, `${width}px provider return scroll`)
        await noOverflow()
      }
    } finally { providerFixture = [] }
  })

  await run('V-10-settings-discard', async () => {
    await routeTo('settings', 390, 844)
    const interval = page.getByRole('spinbutton', { name: '自动刷新间隔（分钟）' })
    await interval.fill('22')
    await page.keyboard.press('Control+k')
    const search = command()
    await search.fill('概览')
    await search.press('Enter')
    const discard = page.getByRole('dialog', { name: '放弃未保存的设置？' })
    await discard.waitFor()
    assert.equal(await waitForFocus(discard.getByRole('button', { name: '取消', exact: true })), true)
    await page.keyboard.press('Escape')
    await discard.waitFor({ state: 'hidden' })
    assert.equal(await interval.inputValue(), '22')
    await button('撤销更改').click()
    assert.equal(await interval.inputValue(), '15')
  })

  await run('V-11-command-cache-and-interrupted-reopen', async () => {
    nativeEnabled = true
    const initial = [nativeStatusRequests, nativePageRequests]
    await routeTo('free', 390, 844)
    await page.locator(main).focus()
    await page.keyboard.press('Control+k')
    const search = command()
    await search.fill(longTitle.slice(0, 10))
    await page.getByRole('option', { name: new RegExp(longTitle) }).waitFor()
    for (let index = 0; index < 4; index++) {
      await page.keyboard.press('Escape')
      // Reverse inside the exit transition, before the native dialog releases focus.
      await page.keyboard.press('Control+k')
      assert.equal(await search.inputValue(), '', 'the old query leaked into the next opening')
      assert.equal(await waitForFocus(search), true)
      await search.fill('观察')
    }
    assert.deepEqual([nativeStatusRequests - initial[0], nativePageRequests - initial[1]], [1, 1])
    await page.keyboard.press('Escape')
    await page.locator(commands).waitFor({ state: 'hidden' })
  })

  await run('V-11-settings-draft-refresh-failure-and-concurrent-edit', async () => {
    settingFixture = { probeIntervalMinutes: 30, defaultMaxTokens: 32768 }
    settingsWrites = []
    try {
      await routeTo('settings', 390, 844)
      const interval = page.getByRole('spinbutton', { name: '自动刷新间隔（分钟）' })
      const save = button('保存更改')
      await interval.fill('37')
      await Promise.all([
        page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/summary')),
        page.getByRole('switch', { name: '启用免费模型', exact: true }).click(),
      ])
      assert.equal(await interval.inputValue(), '37', 'an unrelated setting refresh overwrote the draft')
      settingsWriteStatus = 500
      await save.click()
      await page.locator('.ofm_preferencesactions [role=status]').getByText('设置未保存').waitFor()
      assert.equal(await interval.inputValue(), '37')
      assert.deepEqual(settingsWrites.at(-1), { probeIntervalMinutes: 37 }, 'untouched fields must not be submitted')
      settingsWriteStatus = 200
      holdSettingsWrite = true
      await save.evaluate(node => node.click())
      await page.locator('.ofm_preferencesactions [role=status]').getByText('正在保存设置').waitFor()
      await interval.fill('41')
      assert.equal(typeof releaseSettingsWrite, 'function')
      holdSettingsWrite = false
      releaseSettingsWrite()
      await page.waitForFunction(() => document.querySelector('.ofm_preferencesactions [data-variant=primary]')?.getAttribute('aria-busy') !== 'true')
      assert.equal(await interval.inputValue(), '41', 'the first save cleared a newer edit')
      await save.evaluate(node => node.click())
      await page.locator('.ofm_preferencesactions [role=status]').getByText('设置已保存').waitFor()
      assert.deepEqual(settingsWrites.at(-1), { probeIntervalMinutes: 41 })
    } finally {
      holdSettingsWrite = false
      releaseSettingsWrite?.()
      releaseSettingsWrite = undefined
      settingFixture = {}
      settingsWriteStatus = 200
    }
  })

  await run('V-12-permission-recovery-and-offline-cadence', async () => {
    summaryStatus = 403
    await routeTo('free', 390, 844)
    const denied = page.locator('[data-ofm-state=permission]')
    const check = denied.getByRole('button')
    await check.click()
    await denied.getByText('重新检查后，当前会话仍没有访问权限。').waitFor()
    summaryStatus = 200
    statsStatus = 503
    await check.click()
    await page.locator(shell + '[data-ofm-availability=ready]').waitFor()
    await page.locator('.ofm_usageview [role=alert]').waitFor()

    statsStatus = 200
    await page.evaluate(() => window.dispatchEvent(new Event('offline')))
    await page.locator('[data-overview-state=offline]').waitFor()
    respondToSummary = false
    await page.evaluate(() => window.dispatchEvent(new Event('online')))
    await page.locator('[data-ofm-notice=offline]').getByText('正在重连').waitFor()
    assert.equal(await page.locator('.ofm_overviewgateway button').isDisabled(), true)
    respondToSummary = true
    assert.equal(typeof summaryPending, 'function')
    summaryPending()
    await page.locator('[data-overview-state=ready]').waitFor()
  })

  await run('V-12-provider-resize-retains-edit-and-tab-order', async () => {
    providerFixture = [{ id: 'fixture-provider', name: '测试供应商', baseUrl: 'https://provider.test/v1',
      format: 'openai-chat', authKind: 'apiKey', category: 'free-tier', modelCount: 2 }]
    try {
      await routeTo('aggregate', 390, 844)
      await page.locator('[data-provider=fixture-provider]').click()
      const models = page.locator('.ofm_providerdetail textarea')
      await models.fill('fixture/unsaved')
      await page.locator('#root').evaluate(node => { node.style.maxWidth = '984px' })
      await page.setViewportSize({ width: 1024, height: 768 })
      const editor = page.locator('dialog.ofm_drawer[open]')
      await editor.waitFor()
      const moved = editor.locator('textarea')
      assert.equal(await moved.inputValue(), 'fixture/unsaved')
      await moved.focus()
      await page.keyboard.press('Tab')
      assert.equal(await editor.getByRole('button', { name: '关闭', exact: true }).evaluate(node => node === document.activeElement), false)
      await page.keyboard.press('Shift+Tab')
      assert.equal(await waitForFocus(moved), true)
    } finally { providerFixture = [] }
  })

  await run('V-12-320-visible-validation-focus', async () => {
    await routeTo('settings', 320, 768)
    const interval = page.getByRole('spinbutton', { name: '自动刷新间隔（分钟）' })
    await interval.fill('0')
    await button('保存更改').click()
    assert.equal(await waitForFocus(interval), true)
    assert.equal(await interval.getAttribute('aria-invalid'), 'true')
    const collision = await interval.evaluate(node => {
      const bottom = document.querySelector('.ofm_settingsactions').getBoundingClientRect().top
      const bounds = node.getBoundingClientRect()
      return bounds.top < 0 || bounds.bottom > bottom
    })
    assert.equal(collision, false, 'the sticky save bar obscures the invalid field')
  })

  await run('V-07-busy-focus', async () => {
    newsState = { items: [], fetchedAt: Date.now() }
    await routeTo('news', 390, 844)
    const refresh = button('检查新公告')
    const idle = await refresh.boundingBox()
    holdNewsWrite = true
    await refresh.click()
    const busy = button('检查中…')
    await busy.waitFor()
    const active = await busy.boundingBox()
    assert.ok(Math.abs(idle.width - active.width) <= .5, JSON.stringify({ idle, active }))
    assert.ok(newsWritePending)
    newsWritePending()
    newsWritePending = undefined
    await button('检查新公告').waitFor()
    await routeTo('settings')
    const select = page.getByRole('combobox', { name: '界面语言' })
    await select.focus()
    await page.keyboard.press('Shift+Tab')
    await page.keyboard.press('Tab')
    const selectMotion = await select.evaluate(node => {
      const style = getComputedStyle(node)
      return { properties: style.transitionProperty, durations: style.transitionDuration, focusVisible: node.matches(':focus-visible') }
    })
    assert.equal(selectMotion.focusVisible, true, JSON.stringify(selectMotion))
    const pairs = selectMotion.properties.split(',').map((name, index) => [name.trim(), selectMotion.durations.split(',')[index] ?? selectMotion.durations])
    assert.ok(pairs.every(([name, duration]) => !['box-shadow', 'outline-color', 'outline'].includes(name) || parseFloat(duration) === 0), JSON.stringify(selectMotion))
    await page.locator(main).focus()
    await page.keyboard.press('Control+k')
    const search = command()
    await search.waitFor()
    await page.waitForTimeout(80)
    const inputMotion = await search.evaluate(node => {
      const style = getComputedStyle(node)
      return { properties: style.transitionProperty, durations: style.transitionDuration }
    })
    const inputPairs = inputMotion.properties.split(',').map((name, index) => [name.trim(), inputMotion.durations.split(',')[index] ?? inputMotion.durations])
    assert.ok(inputPairs.every(([name, duration]) => !['box-shadow', 'outline-color', 'outline'].includes(name) || parseFloat(duration) === 0), JSON.stringify(inputMotion))
    await page.keyboard.press('Escape')
  })

  await run('V-09-eac-error-copy', async () => {
    laneAvailable = true
    eacStatus = { available: true, authorized: false, login: '' }
    loginStartStatus = 404
    loginStartBody = { error: 'unreachable' }
    await routeTo('eac')
    const section = eacSection()
    await section.getByRole('button', { name: '使用 GitHub 登录', exact: true }).click()
    const alert = section.getByRole('alert')
    await alert.getByRole('heading', { name: '无法发起 GitHub 授权', exact: true }).waitFor()
    const mainText = await alert.innerText()
    assert.doesNotMatch(mainText, /unreachable/i)
    assert.match(mainText, /授权服务没有提供可用的登录入口|无法连接授权服务/)
    assert.match(mainText, /检查网络或本地服务后重试/)
    assert.equal(await alert.getAttribute('aria-live'), 'assertive')
    await alert.getByText('技术信息', { exact: true }).click()
    assert.match(await alert.locator('code').innerText(), /unreachable|404/)
  })

  await run('P2-news-auto-clear', async () => {
    const cached = { id: 'cached', title: '缓存公告', body: '保留的公告', html: '<p>保留的公告</p>', level: 'info', acked: true }
    newsState = { items: [cached], unread: 0, notifyOs: false, fetchedAt: Date.now() - 1000 }
    newsWriteStatus = 503
    await routeTo('news', 390, 844)
    await button('检查新公告').click()
    await page.getByRole('alert').getByText('未能检查新公告', { exact: true }).waitFor()
    newsState = { items: [cached], unread: 0, notifyOs: false, fetchedAt: Date.now() + 1000 }
    await page.evaluate(() => window.dispatchEvent(new CustomEvent('ofm:announcements', { detail: {} })))
    await page.getByRole('alert').waitFor({ state: 'detached', timeout: 2000 })
  })

  await run('P2-navigation-breakpoint', async () => {
    await routeTo('free')
    const resize = width => page.locator('#root').evaluate((root, value) => { root.style.maxWidth = value + 'px' }, width)
    await resize(839)
    const menu = button('打开导航')
    await menu.focus()
    await page.keyboard.press('Enter')
    const dialog = page.locator(compactNav)
    await dialog.waitFor()
    await resize(840)
    await page.locator('.ofm_context [aria-current=page]').waitFor()
    await dialog.waitFor({ state: 'hidden' })
    try {
      await page.waitForFunction(() => document.activeElement === document.querySelector('.ofm_context [aria-current=page]'), undefined, { timeout: 1500 })
    } catch (error) {
      const focus = await page.evaluate(() => ({
        active: document.activeElement?.outerHTML.slice(0, 300),
        context: document.querySelector('.ofm_context [aria-current=page]')?.outerHTML.slice(0, 300),
        contextDisplay: document.querySelector('.ofm_context') ? getComputedStyle(document.querySelector('.ofm_context')).display : null,
      }))
      throw new Error(JSON.stringify(focus), { cause: error })
    }
    assert.notEqual(await page.evaluate(() => document.activeElement.id), 'ofm-workspace')
  })

  await run('P2-recovery-focus', async () => {
    summaryStatus = 401
    await routeTo('logs', 390, 844)
    await heading('会话已过期').waitFor()
    summaryStatus = 200
    await button('重新检查会话').click()
    await page.getByRole('heading', { level: 1, name: '运行日志', exact: true }).waitFor()
    await page.waitForFunction(() => document.activeElement !== document.body, undefined, { timeout: 1500 })
    const focus = await page.evaluate(() => ({ inside: document.querySelector('#ofm-workspace').contains(document.activeElement), active: document.activeElement?.outerHTML.slice(0, 300) }))
    assert.equal(focus.inside, true, JSON.stringify(focus))
  })

  assert.deepEqual(failures, [], 'final review findings still failing')
}


async function visualFinal() {
  await page.addInitScript(() => {
    window.ofmTestConnection = { rpc: { call: async (_base, _service, { method }) => {
      const values = {
        'usage.tokenLedger': { snapshot: { channels: [], totals: {}, entries: [] } },
        'usage.tokenLedgerHistory': { history: [], totals: {} },
        'usage.autoCheckin': { autoCheckin: null },
        'provider.status': { statuses: {} },
        'account.list': { accounts: [] },
        'credits.balances': { accounts: [] },
      }
      return { ok: true, value: values[method] ?? {} }
    } } }
  })
  await page.goto(origin)
  const routeTo = async (route, width = 1440, height = 900, theme = 'light', motion = 'on') => {
    await page.setViewportSize({ width, height })
    await page.evaluate(([id, color, transition]) => {
      localStorage.setItem('ofm.tab', id)
      localStorage.setItem('ofm.workspace.section', 'tools')
      localStorage.setItem('ofm.panelTheme', color)
      localStorage.setItem('ofm.interfaceMotion', transition)
    }, [route, theme, motion])
    await page.reload()
    await page.locator(main).locator('h1').waitFor()
  }
  const ready = () => page.locator(shell + '[data-ofm-availability=ready]').waitFor()
  const failures = []
  const check = async (id, run) => {
    const errorCount = errors.length
    try {
      await run()
      assert.deepEqual(errors.slice(errorCount), [])
      console.log('PASS', id)
    } catch (error) {
      failures.push(id)
      console.error('FAIL', id, error.message)
    } finally {
      rows = []
      catalogFixture = []
      marketFixture = []
      statsStatus = summaryStatus = 200
      laneAvailable = false
      eacStatus = { available: false, authorized: false }
      updateFixture = undefined
      await page.emulateMedia({ reducedMotion: 'no-preference' })
    }
  }
  const sampleDialog = dialog => dialog.evaluate(node => {
    const samples = []
    const start = performance.now()
    return new Promise(resolve => {
      const step = () => {
        const paper = node.querySelector('.ofm_dialogsurface') ?? node
        const clip = node.querySelector('.ofm_dialogclip') ?? node
        const scrim = node.querySelector('.ofm_dialogscrim')
        const style = getComputedStyle(paper)
        const at = paper.getBoundingClientRect()
        const frame = clip.getBoundingClientRect()
        samples.push({ open: node.open, opacity: Number(style.opacity) * (paper === node ? 1 : Number(getComputedStyle(node).opacity)),
          surface: style.backgroundColor, backdrop: Number(scrim ? getComputedStyle(scrim).opacity : getComputedStyle(node, '::backdrop').opacity),
          moving: style.transform !== 'none', x: at.x - frame.x, y: at.y - frame.y })
        if (performance.now() - start >= 265) resolve(samples)
        else requestAnimationFrame(step)
      }
      step()
    })
  })
  const assertOpaque = samples => {
    const visible = samples.filter(sample => sample.open)
    assert.ok(visible.length >= 2, JSON.stringify(samples))
    assert.ok(visible.every(sample => sample.opacity === 1 && /^rgb\(/.test(sample.surface)), JSON.stringify(visible))
    assert.ok(visible.some(sample => sample.moving && sample.backdrop > 0 && sample.backdrop < 1), 'separate backdrop and solid moving surface never overlapped')
    assert.ok(visible.every(sample => Math.abs(sample.x) <= 24.5 && Math.abs(sample.y) <= 8.5), JSON.stringify(visible))
  }
  await check('A2-01-solid-dialogs-and-reverse', async () => {
    await routeTo('about', 390, 844, 'light')
    await ready()
    const opener = page.getByRole('button', { name: '打开导航', exact: true })
    await opener.focus()
    await page.keyboard.press('Enter')
    const navigation = page.locator(compactNav)
    await navigation.waitFor()
    assert.equal(await page.locator('dialog:modal').count(), 0)
    const quickNavigation = page.locator('.ofm_topbar .ofm_commandbutton')
    assert.equal(await navigation.getByRole('button', { name: '快速跳转' }).count(), 0)
    await quickNavigation.click()
    await page.getByRole('combobox', { name: '搜索页面或操作' }).waitFor()
    assertOpaque(await sampleDialog(page.locator(commands)))
    await navigation.waitFor({ state: 'hidden' })
    await page.keyboard.press('Escape')
    await page.locator(commands).waitFor({ state: 'hidden' })
    assert.equal(await quickNavigation.evaluate(node => node === document.activeElement), true)
    await opener.press('Enter')
    await navigation.waitFor()
    await page.keyboard.press('Escape')
    await navigation.waitFor({ state: 'hidden' })
    assert.equal(await opener.evaluate(node => node === document.activeElement), true)

    await page.locator(main).focus()
    await page.keyboard.press('Control+k')
    const search = page.getByRole('combobox', { name: '搜索页面或操作' })
    assertOpaque(await sampleDialog(page.locator(commands)))
    const anchor = (await search.boundingBox()).y
    for (const query of ['运行日志', '不存在的页面测试', '']) {
      await search.fill(query)
      assert.ok(Math.abs((await search.boundingBox()).y - anchor) <= 1)
    }
    const reversal = page.locator(commands).evaluate(node => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }))
      return new Promise(resolve => {
        const observe = () => {
          const opacity = Number(getComputedStyle(node.querySelector('.ofm_dialogscrim')).opacity)
          if (!node.open) return resolve(false)
          if (opacity >= 1) return requestAnimationFrame(observe)
          window.dispatchEvent(new KeyboardEvent('keydown', { key: 'k', ctrlKey: true }))
          resolve(true)
        }
        requestAnimationFrame(observe)
      })
    })
    assert.equal(await reversal, true, 'command surface closed before reversal')
    await search.waitFor()
    await page.waitForTimeout(250)
    assert.equal(await search.evaluate(node => node === document.activeElement), true)
    await page.keyboard.press('Escape')
    await page.locator(commands).waitFor({ state: 'hidden' })

    const read = page.locator('.ofm_aboutmeta button')
    await read.focus()
    await page.keyboard.press('Enter')
    const disclaimer = page.locator('dialog.ofm_disclaimer')
    assertOpaque(await sampleDialog(disclaimer))
    await page.keyboard.press('Escape')
    assertOpaque(await sampleDialog(disclaimer))
    await disclaimer.waitFor({ state: 'hidden' })
    assert.equal(await read.evaluate(node => node === document.activeElement), true)
    for (const [preference, site] of [['reduce', 'on'], ['no-preference', 'off']]) {
      await page.emulateMedia({ reducedMotion: preference })
      await routeTo('free', 1440, 900, 'dark', site)
      await ready()
      await page.locator(main).focus()
      await page.keyboard.press('Control+k')
      await page.locator(commands).waitFor()
      const running = await page.locator(commands).evaluate(node => node.getAnimations({ subtree: true })
        .filter(animation => animation.effect.target.matches('.ofm_dialogscrim,.ofm_dialogslide,.ofm_dialogsurface')).length)
      assert.equal(running, 0)
      await page.keyboard.press('Escape')
      await page.locator(commands).waitFor({ state: 'hidden' })
    }
  })
  await check('A2-02-seven-dates-units-and-bounded-recovery', async () => {
    const localDate = offset => {
      const today = new Date()
      const day = new Date(today.getFullYear(), today.getMonth(), today.getDate() + offset)
      return [day.getFullYear(), String(day.getMonth() + 1).padStart(2, '0'), String(day.getDate()).padStart(2, '0')].join('-')
    }
    rows = [{ day: localDate(0), total: 231 }, { day: localDate(-2), total: 0 }]
    await routeTo('free')
    const usage = page.locator('.ofm_usageview')
    const plot = usage.locator('.ofm_usageplot')
    await plot.waitFor()
    assert.match(await usage.innerText(), /231\s*个\s*Token/i)
    assert.equal(await plot.locator('time').count(), 7)
    assert.equal(await plot.locator('[data-recorded=false]').count(), 5)
    assert.match(await plot.locator('[data-recorded=true]').first().innerText(), /0/)
    const inspect = page.locator('.ofm_inspect')
    assert.ok((await inspect.boundingBox()).height < (await usage.boundingBox()).height * .6)
    for (const status of [403, 503]) {
      summaryStatus = status
      await routeTo('free')
      const problem = page.locator('.ofm_overviewproblem')
      const action = problem.getByRole('button')
      await action.waitFor()
      assert.ok((await problem.boundingBox()).width <= 560)
      assert.ok((await action.boundingBox()).height >= 40)
    }
  })
  await check('A2-03-empty-and-filtered-states', async () => {
    await routeTo('models', 390, 844)
    await page.getByRole('heading', { name: '暂无免费模型', exact: true }).waitFor()
    await routeTo('extensions', 390, 844)
    await page.getByRole('heading', { name: '市场暂无扩展', exact: true }).waitFor()
    const search = page.locator('.ofm_extsearch input')
    await search.fill('测试未匹配')
    await page.getByRole('heading', { name: '没有匹配的扩展', exact: true }).waitFor()
    await page.getByRole('button', { name: '清除筛选', exact: true }).click()
    assert.equal(await search.inputValue(), '')
    await page.getByRole('heading', { name: '市场暂无扩展', exact: true }).waitFor()
    await routeTo('ledger', 390, 844)
    const empty = page.locator('.ofm_ledgerview [data-ofm-state=empty]')
    await empty.waitFor()
    const blank = await page.locator(main).evaluate(node => node.getBoundingClientRect().bottom - node.querySelector('.ofm_ledgermain').getBoundingClientRect().bottom)
    assert.ok(blank <= 64, 'unused ledger height: ' + blank)
    await empty.getByRole('button', { name: 'API 接入', exact: true }).click()
    await page.locator(shell + '[data-page=gateway]').waitFor()
  })
  await check('A2-04-settings-and-native-hierarchy', async () => {
    await routeTo('settings', 1440, 900, 'dark')
    await ready()
    const surfaces = await page.locator(shell).evaluate(root => ['.ofm_rail', '.ofm_context', '.ofm_workspace'].map(selector => getComputedStyle(root.querySelector(selector)).backgroundColor))
    assert.equal(new Set(surfaces).size, 3, JSON.stringify(surfaces))
    const help = page.locator('.ofm_setrow').filter({ hasText: '界面过渡' }).first().locator('.ofm_setrowhint')
    assert.match(await help.innerText({ timeout: 1000 }), /切换/)
    await routeTo('native-pages', 390, 844)
    await page.locator('[data-testid=native-extension-pages]').waitFor()
    assert.equal(await page.getByRole('heading', { name: '原生扩展设置页', exact: true }).count(), 0)
    await noOverflow()
  })
  await check('A2-05-eac-action-group-in-chinese', async () => {
    laneAvailable = true
    eacStatus = { available: true, authorized: false, required: true }
    await routeTo('eac', 390, 844)
    const login = page.getByRole('button', { name: '使用 GitHub 登录', exact: true })
    await login.first().waitFor()
    assert.equal(await login.count(), 1)
    const body = await page.locator(main).innerText()
    assert.match(body, /为仓库加星/)
    assert.match(body, /取消加星/)
    assert.doesNotMatch(body, /\bStar\b/)
    assert.equal(await page.getByRole('link', { name: '为仓库加星', exact: true }).count(), 1)
  })
  await check('A2-06-no-proportion-for-unknown-progress', async () => {
    updateFixture = { current: '1.0.0', latest: '2.0.0', available: true, applying: true }
    await routeTo('upgrade', 390, 844)
    const progress = page.getByRole('progressbar')
    await progress.waitFor()
    assert.equal(await progress.getAttribute('value'), null)
    assert.equal(await progress.getAttribute('aria-valuenow'), null)
    assert.equal(await progress.getAttribute('aria-valuetext'), '进度尚未确定')
    assert.equal(await progress.locator('i').count(), 0, 'unknown progress drew a filled segment')
    assert.match(await page.locator('.ofm_progress').innerText(), /2\.0\.0/)
    assert.equal(await page.getByRole('heading', { name: '开发热重载', exact: true }).count(), 1)
  })
  await check('A2-07-three-executable-channel-actions', async () => {
    for (const width of [1024, 1440]) {
      for (const theme of ['dark', 'light']) {
        const height = width === 1024 ? 768 : 900
        await routeTo('channels', width, height, theme)
        const rows = page.locator('[data-ofm-connection-row]')
        await rows.nth(2).waitFor()
        for (const row of await rows.all().then(list => list.slice(0, 3))) {
          assert.equal(await row.isEnabled(), true)
          const rect = await row.boundingBox()
          assert.ok(rect.y + rect.height <= height && rect.height >= 40 && rect.width >= 40, JSON.stringify(rect))
          await row.focus()
          await page.keyboard.press('Enter')
          const detail = page.locator('.ofm_connectdetail')
          await detail.waitFor()
          const add = detail.getByRole('button', { name: '添加账号', exact: true })
          await add.click({ trial: true })
          assert.equal(await add.isEnabled(), true)
          const targetSize = await add.evaluate(async node => {
            const slide = node.closest('dialog')?.querySelector('.ofm_dialogslide')
            await Promise.all((slide?.getAnimations() ?? []).map(animation => animation.finished.catch(() => {})))
            const { width, height } = node.getBoundingClientRect()
            return { width, height }
          })
          // Fractional coordinates can put an exact 40px height just below 40 in the DOM rectangle.
          assert.ok(targetSize.height >= 39.99 && targetSize.height < 40.01 && targetSize.width >= 40,
            JSON.stringify({ viewport: width, theme, ...targetSize }))
          if (width === 1024) await page.keyboard.press('Escape')
          else await page.getByRole('button', { name: '返回列表', exact: true }).click()
          await detail.waitFor({ state: 'hidden' })
          assert.equal(await row.evaluate(node => node === document.activeElement), true)
        }
        await noOverflow()
      }
    }
  })
  assert.deepEqual(failures, [], 'Apple round 2 verification')
}

async function connectionFocused() {
  connectionFixture = true
  const locked = readProductionBundle()
  const loginFixtures = [
    ['v0', 'v0', 'api-key', 'key', 'API 密钥'],
    ['qoder', 'qoder', 'qoder-pat', 'pat', '使用个人访问令牌登录'],
    ['grok', 'grok', 'session-json', 'session', '导入会话 JSON'],
    ['qoder', 'qoder-cn', 'qoder-cn-pat', 'pat', '使用个人访问令牌登录', 'instance'],
  ].map(([packageId, providerId, methodId, secret, label, publicName]) => {
    const { manifest } = locked.packages.find(row => row.id === packageId).checked.runtime
    const provider = manifest.contributes.providers.find(row => row.id === providerId)
    const method = provider.authMethods.find(row => row.id === methodId)
    assert.equal(method.inputSchema.properties[secret].type, 'string', methodId)
    return { channel: { packageId, providerId, name: provider.name, packageVersion: manifest.version, state: 'pending', accounts: [],
      authMethods: provider.authMethods.map(method => ({ method, available: true, missingCapabilities: [] })) },
    methodId, secret, label, publicName }
  })
  const evidence = process.env.OFM_S2_EVIDENCE_OUT
  const images = []
  if (evidence) fs.mkdirSync(evidence, { recursive: true })
  const picture = async name => {
    if (!evidence) return
    const file = 'synthetic-fixture-' + name + '.png'
    const bytes = await page.screenshot({ path: path.join(evidence, file), animations: 'disabled', caret: 'hide' })
    const rasterRegions = await page.evaluate(() => {
      const targets = {
        title: '.ofm_connectpage h1', description: '.ofm_connectpage>.ofm_pageheader p',
        row: '.ofm_connectlist .ofm_providerrow strong', metadata: '.ofm_connectlist .ofm_providerrow small',
        heading: '.ofm_connectpage :is(h2,h3), .ofm_connectdialog :is(h2,h3)',
        label: '.ofm_connectdetail .ofm_atlasfield label', value: '.ofm_connectgroup dd',
        notice: '.ofm_connectgroup .ofm_notice strong',
      }
      const regions = []
      const modal = document.querySelector('dialog:modal')
      for (const [role, selector] of Object.entries(targets)) for (const item of document.querySelectorAll(selector)) {
        if (regions.filter(region => region.role === role).length >= 4) break
        if (modal && !modal.contains(item) || !item.checkVisibility({ checkVisibilityCSS: true })) continue
        const foreground = getComputedStyle(item).color.match(/^rgb\((\d+), (\d+), (\d+)\)$/)?.slice(1).map(Number)
        if (!foreground) continue
        const text = item.textContent.trim()
        if (!text) continue
        const range = document.createRange()
        range.selectNodeContents(item)
        for (const rect of range.getClientRects()) {
          if (!rect.width || !rect.height || rect.left < 0 || rect.right > innerWidth || rect.top < 56 || rect.bottom > innerHeight) continue
          regions.push({ role, text, foreground, box: [Math.floor(rect.left), Math.floor(rect.top), Math.ceil(rect.right), Math.ceil(rect.bottom)] })
        }
      }
      return regions
    })
    images.push({ file, candidate: file, scene: 'connection', sha256: createHash('sha256').update(bytes).digest('hex'), rasterRegions })
  }
  await page.addInitScript(() => {
    const failures = { read: true, write: true }
    const calls = []
    const originalInterval = window.setInterval
    window.setInterval = (callback, delay, ...args) => {
      if (delay === 45_000) window.refreshProviderStatus = callback
      if (delay === 500) return originalInterval(() => {
        if (!window.pauseChannelPoll) callback(...args)
      }, delay)
      return originalInterval(callback, delay, ...args)
    }
    window.providerReplies = []
    window.checkinFaults = failures
    window.checkinRequests = calls
    window.open = () => null
    window.ofmTestConnection = { rpc: { call: async (_base, _service, { method, payload }) => {
      if (method === 'provider.status') {
        if (localStorage.getItem('ofm.testHoldProvider')) await new Promise(resolve => { window.releaseInitialProviders = resolve })
        const status = failures.provider ?? 200
        window.providerReplies.push(status)
        return status === 200 ? { ok: true, value: { statuses: { qoder: { accounts: { enabled: 1, total: 1 } } } } }
          : { ok: false, error: { status, code: 'SYNTHETIC_PROVIDER_RESPONSE' } }
      }
      if (method === 'account.list') {
        if (failures.holdAccounts) await new Promise((resolve, reject) => {
          window.releaseAccountRead = resolve
          window.rejectAccountRead = status => reject(Object.assign(new Error('SYNTHETIC_CHANNEL_REJECTION'), { status }))
        })
        return failures.accounts ? { ok: false, error: { status: failures.accounts, code: 'ACCOUNT_NOT_AUTHORIZED' } }
          : { ok: true, value: { accounts: payload.provider === 'qoder' ? [{ id: 'synthetic', nickname: '测试账号', enabled: true }] : [] } }
      }
      if (method === 'credits.balances') return { ok: true, value: { accounts: [] } }
      const fault = localStorage.getItem('ofm.testReadFault')
      const failed = { ok: false, error: { status: 503, code: 'POLISH_PRIVATE_RESPONSE' } }
      if (method === 'usage.tokenLedger') return fault === 'ledger' ? failed : { ok: true, value: { snapshot: { channels: [], totals: {}, entries: [] } } }
      if (method === 'usage.tokenLedgerHistory') return { ok: true, value: { history: [], totals: {} } }
      if (method === 'gateway.getEnabled') return fault === 'gateway' ? failed : { ok: true, value: { enabled: false, running: false } }
      if (method === 'account.create') return { ok: true, value: { accountId: 'synthetic', loginUrl: 'https://example.invalid/login' } }
      if (method === 'usage.autoCheckin') {
        const writing = typeof payload.enabled === 'boolean'
        calls.push(payload)
        if (writing && failures.holdWrite) {
          await new Promise(resolve => { window.releaseOldCheckin = resolve })
          window.oldCheckinReply = payload.enabled
        }
        if (writing ? failures.write : failures.read) return { ok: false, error: { message: 'PRIVATE_FAILURE' } }
        return { ok: true, value: { autoCheckin: { enabled: writing ? payload.enabled : false } } }
      }
      return { ok: true, value: {} }
    } } }
  })
  await page.goto(origin)
  await page.locator(shell + '[data-ofm-availability=ready]').waitFor()
  const go = async (id, width, height, theme) => {
    await page.setViewportSize({ width, height })
    await page.evaluate(([route, color]) => {
      localStorage.setItem('ofm.tab', route)
      localStorage.setItem('ofm.panelTheme', color)
    }, [id, theme])
    await page.reload()
    await page.locator(shell + '[data-page=' + id + ']').waitFor()
  }
  const list = () => page.locator('.ofm_providerlayout')
  const detail = () => page.locator('.ofm_connectdetail').first()
  const channel = () => page.locator('[data-ofm-connection-row=qoder]')
  const nativeRow = () => page.locator('[data-ofm-connection-row="provider-qoder:qoder"]')
  const group = label => page.getByRole('region', { name: label, exact: true })
  const focusOn = locator => locator.evaluate(node => node === document.activeElement)
  const modes = [[1440, 900, 'split'], [1024, 768, 'drawer'], [390, 844, 'page'], [320, 768, 'page']]
  await page.evaluate(() => localStorage.setItem('ofm.testHoldProvider', '1'))
  await go('channels', 390, 844, 'dark')
  const results = list().locator('.ofm_providerlist')
  await results.locator('[data-ofm-state=loading]').waitFor()
  const filters = list().locator('.ofm_directorytools :is(input,select)')
  const filterTops = () => filters.evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().top))
  const duringLoad = await filterTops()
  await page.waitForFunction(() => typeof window.releaseInitialProviders === 'function')
  await page.evaluate(() => { localStorage.removeItem('ofm.testHoldProvider'); window.releaseInitialProviders() })
  await channel().getByText('已连接').waitFor()
  const afterLoad = await filterTops()
  assert.equal(duringLoad.length, 2)
  assert.ok(duringLoad.every((top, index) => Math.abs(afterLoad[index] - top) <= 1), 'search and filter stay in place while reading channels')
  const tag = await channel().locator('.ofm_providertag').boundingBox()
  const arrow = await channel().locator('svg').last().boundingBox()
  assert.ok(tag.x < arrow.x && Math.abs(tag.y + tag.height / 2 - arrow.y - arrow.height / 2) <= 1, 'mobile status shares the chevron row')

  for (const [width, height, mode] of modes) {
    for (const theme of ['dark', 'light']) {
      await go('channels', width, height, theme)
      await page.locator('.ofm_providerlayout[data-mode=' + mode + ']').waitFor()
      assert.equal(await page.locator(main + ' h1').count(), 1)
      await channel().getByText('已连接').waitFor()
      assert.equal(await page.locator('[data-ofm-connection-row=trae]').getByText('未知', { exact: true }).count(), 1)
      if (width === 1440 || width === 390 && theme === 'dark') await picture('channels-list-' + theme + '-' + width)
      await channel().focus()
      await page.keyboard.press('Enter')
      await detail().getByText('测试账号', { exact: true }).waitFor()
      const modal = page.locator('dialog.ofm_connectdialog[open]')
      if (mode === 'drawer') {
        await modal.waitFor()
        await assertViewportDialog(modal)
        const focusable = modal.locator('button:not([disabled]),a[href],input:not([disabled]),select:not([disabled]),summary')
        const visible = focusable.filter({ visible: true })
        await visible.first().focus()
        await page.keyboard.press('Shift+Tab')
        assert.equal(await focusOn(visible.last()), true, 'drawer traps reverse Tab')
        await page.keyboard.press('Tab')
        assert.equal(await focusOn(visible.first()), true, 'drawer traps forward Tab')
        await page.keyboard.press('Escape')
      } else {
        if (mode === 'page') assert.equal(await channel().isVisible(), false)
        await page.getByRole('button', { name: '返回列表', exact: true }).click()
      }
      await modal.waitFor({ state: 'hidden' })
      await page.locator('.ofm_providerlayout[data-selected=false]').waitFor()
      assert.equal(await focusOn(channel()), true, 'detail restores focus to the launching row')
      const size = await channel().boundingBox()
      assert.ok(size.width >= 40 && size.height >= 40, 'channel rows are at least 40×40')
      await noOverflow()
    }
  }
  await go('channels', 1024, 768, 'dark')
  await channel().click()
  await detail().getByText('测试账号', { exact: true }).waitFor()
  await page.setViewportSize({ width: 390, height: 844 })
  await page.locator('.ofm_providerlayout[data-mode=page]').waitFor()
  await detail().getByText('测试账号', { exact: true }).waitFor()
  await picture('channels-detail-dark-390')
  await page.getByRole('button', { name: '返回列表', exact: true }).click()
  assert.equal(await focusOn(channel()), true, 'drawer → narrow page still returns to its channel')

  nativeAuthChannels = loginFixtures.map(row => row.channel)
  await go('native-accounts', 390, 844, 'light')
  for (const { channel: source, methodId, secret, label, publicName } of loginFixtures) {
    await page.locator('[data-ofm-connection-row="' + source.packageId + ':' + source.providerId + '"]').click()
    const method = detail().getByLabel('登录方式', { exact: true })
    await method.selectOption(methodId)
    assert.equal(await method.locator('option:checked').textContent(), label, methodId)
    const input = detail().locator('input[name="' + secret + '"]')
    assert.equal(await input.getAttribute('type'), 'password', methodId)
    const synthetic = 'test-only-' + methodId
    await input.fill(synthetic)
    assert.equal((await detail().innerText()).includes(synthetic), false, methodId)
    if (publicName) {
      const field = detail().locator('input[name="' + publicName + '"]')
      assert.equal(await field.getAttribute('type'), 'text', publicName)
      await field.fill('https://test-only.invalid')
      assert.equal(await field.inputValue(), 'https://test-only.invalid')
    }
    await detail().getByRole('button', { name: '开始登录', exact: true }).click()
    await detail().getByText(/正在等待授权/).waitFor()
    const begin = connectionCalls.findLast(row => row.method === 'auth.begin')
    assert.ok(begin?.params.input[secret] === synthetic && begin.params.methodId === methodId, 'synthetic input reaches the bound method')
    await detail().getByRole('button', { name: '取消', exact: true }).click()
    await detail().getByText('本次授权已取消', { exact: true }).waitFor()
    await page.getByRole('button', { name: '返回列表', exact: true }).click()
  }
  nativeAuthChannels = undefined
  console.log('ok  credentials: locked v0/Qoder/Grok schemas masked, Qoder CN public instance visible')

  await go('channels', 390, 844, 'dark')
  const checkin = group('每日自动签到')
  await checkin.getByRole('alert').getByText('无法读取自动签到状态').waitFor()
  assert.equal(await checkin.getByRole('switch').isDisabled(), true)
  assert.equal(await checkin.getByText('PRIVATE_FAILURE').count(), 0)
  if (evidence) await checkin.getByRole('alert').scrollIntoViewIfNeeded()
  await picture('channels-checkin-read-error-dark-390')
  await page.evaluate(() => { window.checkinFaults.read = false })
  await checkin.getByRole('button', { name: '重读状态' }).click()
  await checkin.getByRole('alert').waitFor({ state: 'hidden' })
  await checkin.getByRole('switch').click()
  await checkin.getByRole('alert').getByText('自动签到设置未确认').waitFor()
  assert.equal(await checkin.getByRole('switch').getAttribute('aria-checked'), 'false')
  await page.evaluate(() => { window.checkinFaults.write = false })
  await checkin.getByRole('button', { name: '重试保存' }).click()
  await checkin.getByRole('switch', { checked: true }).waitFor()
  assert.deepEqual(await page.evaluate(() => window.checkinRequests), [{}, {}, { enabled: true }, { enabled: true }])
  await checkin.getByRole('switch', { checked: true }).click()
  await checkin.getByRole('switch', { checked: false }).click({ trial: true })
  await page.evaluate(() => { window.checkinFaults.holdWrite = true })
  await checkin.getByRole('switch').click()
  await checkin.getByRole('status').getByText('正在保存设置', { exact: true }).waitFor()
  await page.evaluate(() => {
    window.ofmTestConnection = { rpc: { call: async (_base, _service, { method }) => ({ ok: true,
      value: method === 'provider.status' ? { statuses: {} } : { autoCheckin: { enabled: false } },
    }) } }
  })
  await checkin.getByRole('switch', { checked: false }).waitFor()
  await page.waitForFunction(() => document.querySelector('[aria-label="每日自动签到"] [role=switch]')?.disabled === false)
  await page.evaluate(() => window.releaseOldCheckin())
  await page.waitForFunction(() => window.oldCheckinReply === true)
  await channel().getByText('未知', { exact: true }).waitFor()
  assert.equal(await checkin.getByRole('switch').getAttribute('aria-checked'), 'false', 'the previous transport cannot overwrite the replacement value')

  await go('channels', 1440, 900, 'light')
  await channel().click()
  await detail().getByText('测试账号', { exact: true }).waitFor()
  await page.evaluate(() => {
    window.checkinFaults.accounts = 403
    window.dispatchEvent(new CustomEvent('ofm:channels'))
  })
  await detail().getByText('当前会话没有访问权限', { exact: true }).waitFor()
  assert.equal(await detail().getByText('测试账号', { exact: true }).count(), 0)
  const addAccount = detail().getByRole('button', { name: '添加账号', exact: true })
  const retryAccountRead = detail().getByRole('button', { name: '重试', exact: true })
  assert.equal(await addAccount.isDisabled(), true)
  await page.evaluate(() => { window.checkinFaults.holdAccounts = true })
  await retryAccountRead.click()
  await page.waitForFunction(() => typeof window.releaseAccountRead === 'function')
  assert.equal(await retryAccountRead.getAttribute('aria-busy'), 'true')
  assert.equal(await addAccount.isDisabled(), true, 'starting a retry never reopens account writes')
  assert.equal(await detail().locator('.ofm_credittotal').count(), 0, 'no cached credit is visible during reauthorization')
  await page.evaluate(() => {
    window.checkinFaults.holdAccounts = false
    window.checkinFaults.accounts = 503
    window.releaseAccountRead()
  })
  await retryAccountRead.click({ trial: true })
  assert.equal(await addAccount.isDisabled(), true, 'a temporary error also cannot restore access')
  await page.evaluate(() => { window.checkinFaults.accounts = 0 })
  await retryAccountRead.click()
  await detail().getByText('测试账号', { exact: true }).waitFor()
  assert.equal(await addAccount.isEnabled(), true)

  await go('channels', 1440, 900, 'light')
  const backup = page.getByRole('button', { name: '导入账号备份', exact: true })
  await backup.click({ trial: true })
  await page.evaluate(() => {
    window.checkinFaults.provider = 403
    window.refreshProviderStatus()
  })
  const denied = page.getByRole('heading', { name: '当前会话没有访问权限', exact: true })
  await denied.waitFor()
  assert.equal(await backup.isDisabled(), true)
  await page.evaluate(() => { window.checkinFaults.provider = 503 })
  await page.getByRole('button', { name: '重试', exact: true }).click()
  await page.waitForFunction(() => window.providerReplies.at(-1) === 503)
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
  assert.equal(await denied.isVisible(), true)
  assert.equal(await backup.isDisabled(), true, 'a failed recheck cannot authorize backup import')
  await page.evaluate(() => { window.checkinFaults.provider = 200 })
  await page.getByRole('button', { name: '重试', exact: true }).click()
  await backup.click({ trial: true })
  assert.deepEqual(await page.evaluate(() => window.providerReplies), [200, 403, 503, 200])

  // A channel RPC that answers 401 means the host session itself expired. It
  // must reach the same recovery screen as an expired summary, not stay on a
  // local "could not read" notice with a generic retry.
  await page.evaluate(() => {
    window.checkinFaults.provider = 401
    window.refreshProviderStatus()
  })
  await page.waitForFunction(() => window.providerReplies.at(-1) === 401)
  const expiredSession = page.getByRole('heading', { name: '会话已过期', exact: true })
  await expiredSession.waitFor()
  assert.equal(await page.locator(shell).getAttribute('data-ofm-availability'), 'blocked', 'a channel 401 blocks the session')
  await page.evaluate(() => { window.checkinFaults.provider = 200 })
  await page.getByRole('button', { name: '重新检查会话', exact: true }).click()
  await page.locator(shell + '[data-ofm-availability=ready]').waitFor()
  await page.getByRole('heading', { level: 1, name: '账号渠道', exact: true }).waitFor()

  await channel().click()
  await detail().getByText('测试账号', { exact: true }).waitFor()
  assert.equal(await detail().getByRole('button', { name: '移除', exact: true }).isEnabled(), true)
  await page.evaluate(() => {
    window.checkinFaults.holdAccounts = true
    window.dispatchEvent(new CustomEvent('ofm:channels'))
  })
  await page.waitForFunction(() => typeof window.rejectAccountRead === 'function')
  await page.evaluate(() => {
    // Keep the old detail mounted until its transport rejection has reached the panel.
    window.pauseChannelPoll = true
    window.nextConnectionReads = []
    window.ofmTestConnection = { rpc: { call: async (_base, _service, { method }) => {
      window.nextConnectionReads.push(method)
      if (method === 'provider.status') {
        await new Promise(resolve => { window.releaseProviderStatus = resolve })
        return { ok: true, value: { statuses: { qoder: { accounts: { enabled: 0, total: 0 } } } } }
      }
      if (method === 'account.list') {
        if (window.denyCurrentAccountRead) throw Object.assign(new Error('SYNTHETIC_CHANNEL_REJECTION'), { status: 401 })
        await new Promise(resolve => { window.releaseNewAccountRead = resolve })
        return { ok: true, value: { accounts: [] } }
      }
      return { ok: true, value: { accounts: [], autoCheckin: { enabled: false } } }
    } } }
    window.rejectAccountRead(401)
    return new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))
  })
  const expired = page.getByRole('heading', { name: '会话已过期', exact: true })
  assert.equal(await page.locator(shell).getAttribute('data-ofm-availability'), 'ready', 'a late 401 must not lock the replacement session')
  assert.equal(await expired.count(), 0, 'the stale rejection does not prompt for login')
  assert.deepEqual(await page.evaluate(() => window.nextConnectionReads), [], 'the old rejection arrives before the transport poll')
  await page.evaluate(() => { window.pauseChannelPoll = false })
  await page.waitForFunction(() => typeof window.releaseProviderStatus === 'function')
  await detail().getByText('测试账号', { exact: true }).waitFor({ state: 'hidden' })
  assert.equal(await detail().getByRole('button', { name: '移除', exact: true }).count(), 0)
  assert.equal(await backup.count(), 0, 'selected detail replaces the list-level tools')
  assert.deepEqual(await page.evaluate(() => window.nextConnectionReads), ['provider.status'])
  await page.evaluate(() => window.releaseProviderStatus())
  await page.waitForFunction(() => typeof window.releaseNewAccountRead === 'function')
  assert.equal(await detail().getByRole('button', { name: '添加账号', exact: true }).isDisabled(), true)
  await page.evaluate(() => window.releaseNewAccountRead())
  await detail().getByRole('button', { name: '添加账号', exact: true }).click({ trial: true })
  assert.equal(await detail().getByText('测试账号', { exact: true }).count(), 0)
  assert.equal(await page.locator(shell).getAttribute('data-ofm-availability'), 'ready')
  assert.ok((await page.evaluate(() => window.nextConnectionReads)).includes('account.list'), 'the replacement transport can read its accounts')
  await page.evaluate(() => { window.denyCurrentAccountRead = true })
  await detail().getByRole('button', { name: '账号 (0)', exact: true }).click()
  await expired.waitFor()
  assert.equal(await page.locator(shell).getAttribute('data-ofm-availability'), 'blocked', 'the current transport can still report an expired session')
  console.log('ok  connection: denial persists across a 503, late 401 is scoped to its transport')

  await go('channels', 1024, 768, 'light')
  await page.locator('[data-ofm-connection-row=gemini]').click()
  const join = detail().getByRole('button', { name: '添加账号', exact: true })
  await join.click()
  const manual = detail().getByLabel('提交回调链接', { exact: true })
  await manual.waitFor()
  await manual.press('Escape')
  await manual.waitFor({ state: 'detached' })
  assert.equal(await page.locator('dialog.ofm_connectdialog[open]').isVisible(), true, 'cancelling sign-in keeps the channel detail open')
  await page.waitForFunction(() => document.activeElement?.textContent === '添加账号')
  assert.equal(await focusOn(join), true, 'cancelling sign-in restores the launch button')

  const sampleTime = Date.now() - 300_000
  poolFixture = { pool: 0, inflight: 0, active24h: 0, ts: sampleTime }
  eacStatus = { available: true, authorized: true, login: 'synthetic', required: true }
  await go('eac', 390, 844, 'light')
  const pool = group('协付号池')
  await pool.getByText('进行中', { exact: true }).waitFor()
  assert.match(await pool.innerText(), /进行中\s*0/)
  assert.match(await pool.innerText(), /号池容量\s*0/)
  assert.doesNotMatch(await pool.innerText(), /%/)
  assert.ok(await page.getByText('已授权', { exact: true }).count())
  assert.equal(await page.locator(main + ' h1').count(), 1)
  const poolRead = pool.getByRole('button', { name: '重读状态', exact: true })
  const received = pool.getByText(/接收时间 · [0-9]/)
  const recent = pool.getByText('最近读数', { exact: true })
  await received.waitFor()
  assert.equal(await recent.getAttribute('data-ofm-tone'), null)
  await pool.getByText('畅通', { exact: true }).waitFor()
  assert.doesNotMatch(await pool.innerText(), /实时|采样时间/)
  const authRequestsBeforePoolRefresh = eacRequests
  const previousPoolReads = poolReads
  // The Host can return the same 200 body for a live read and for cached data.
  await poolRead.click()
  await recent.waitFor()
  assert.ok(poolReads > previousPoolReads)
  assert.doesNotMatch(await pool.innerText(), /实时|采样时间/)
  const recentLevel = pool.getByText('最近读数等级', { exact: true })
  await recentLevel.waitFor()
  assert.match(await pool.locator('dl').ariaSnapshot(), /最近读数 · 负载等级[\s\S]*畅通/)
  for (const [level, inflight, label, tone] of [
    [undefined, 30, '繁忙', 'warn'], [undefined, 80, '过载', 'err'],
    ['ok', 80, '畅通', 'ok'], ['busy', 0, '繁忙', 'warn'], ['over', 0, '过载', 'err'],
  ]) {
    poolFixture = { ...poolFixture, level, inflight }
    await poolRead.click()
    await recent.waitFor()
    const grade = pool.getByText(label, { exact: true })
    await grade.waitFor()
    assert.equal(await grade.getAttribute('data-ofm-tone'), tone)
    assert.ok((await pool.ariaSnapshot()).includes(label), `${label} is exposed to assistive technology`)
  }
  assert.equal(eacRequests, authRequestsBeforePoolRefresh)
  const lastReceipt = await received.textContent()
  const eacBefore = eacRequests
  poolStatus = 404
  await pool.getByRole('button', { name: '重读状态' }).click()
  await pool.getByRole('alert').getByText(/网关应答异常/).waitFor()
  assert.equal(await focusOn(pool.getByRole('button', { name: '重读状态' })), true)
  const cachedReading = pool.getByText('上次读数', { exact: true })
  assert.equal(await cachedReading.getAttribute('data-ofm-tone'), null, 'a cached reading has no live severity color')
  const cachedGrade = pool.getByText('过载', { exact: true })
  assert.equal(await cachedGrade.isVisible(), true, 'the last snapshot keeps its load grade')
  assert.equal(await cachedGrade.getAttribute('data-ofm-tone'), null)
  await pool.getByText('上次读数等级', { exact: true }).waitFor()
  assert.equal(await recentLevel.count(), 0)
  const cachedLevels = await pool.locator('dl').ariaSnapshot()
  assert.match(cachedLevels, /上次读数 · 负载等级[\s\S]*过载/)
  assert.doesNotMatch(cachedLevels, /最近读数 · 负载等级/)
  assert.equal(await received.textContent(), lastReceipt, 'explicit failure keeps the time of the last response')
  assert.match(await pool.innerText(), /进行中\s*0/)
  assert.equal(eacRequests, eacBefore, 'pool retry does not refresh authorization')
  await picture('eac-pool-stale-light-390')
  poolStatus = 403
  await pool.getByRole('button', { name: '重读状态' }).click()
  await pool.getByRole('alert').getByText('当前会话没有访问权限', { exact: true }).waitFor()
  assert.equal(await pool.locator('dl').count(), 0, 'forbidden pool data is removed')
  assert.ok(await page.getByText('已授权', { exact: true }).count())
  poolStatus = 200

  eacStatus = { available: true, authorized: false, required: true }
  catalogFixture = [{ id: 'fixture/eac', name: '测试协付模型', channel: 'eac', route: null, availability: 'unknown' }]
  await go('eac', 390, 844, 'dark')
  await page.locator('.ofm_card.ofm_restricted').getByText('测试协付模型').waitFor()
  await page.getByRole('button', { name: 'EAC 渠道授权', exact: true }).click()
  assert.equal(await focusOn(group('EAC 渠道授权')), true, 'the restricted model points back to its authorization controls')
  catalogFixture = []
  await go('eac', 320, 768, 'light')
  await page.getByRole('heading', { name: '暂无协付模型', exact: true }).waitFor()
  await noOverflow()

  holdAccountList = true
  await go('native-accounts', 390, 844, 'dark')
  const accountLoading = page.locator(main + ' .ofm_providerlist [data-ofm-state=loading]')
  await accountLoading.getByRole('status').waitFor()
  assert.match(await accountLoading.innerText(), /原生账户/)
  assert.ok((await accountLoading.boundingBox()).height < 150, 'native loading follows the short row silhouettes')
  assert.equal(await accountLoading.getByRole('heading').count(), 0)
  holdAccountList = false
  releaseAccountList()
  await nativeRow().waitFor()

  for (const [width, height, mode] of modes) {
    await go('native-accounts', width, height, width % 2 ? 'light' : 'dark')
    await page.locator('.ofm_providerlayout[data-mode=' + mode + ']').waitFor()
    await nativeRow().click()
    await detail().getByRole('button', { name: '读取额度', exact: true }).waitFor()
    await noOverflow()
    if (width === 1440 || width === 390) await picture('native-detail-dark-' + width)
  }
  await detail().getByRole('button', { name: '读取额度', exact: true }).click()
  await detail().getByText('额度未知', { exact: true }).waitFor()
  nativeQuota = { state: 'known', credits: 0, windows: [], fetchedAt: Date.now() }
  await detail().getByRole('button', { name: '读取额度', exact: true }).click()
  await detail().getByText('账户额度 · 0', { exact: true }).waitFor()
  const signIn = detail().getByRole('button', { name: '开始登录', exact: true })
  const authorize = detail().getByRole('link', { name: '打开授权页面', exact: true })
  const cancelSignIn = detail().getByRole('button', { name: '取消', exact: true })
  const cancelled = detail().getByText('本次授权已取消', { exact: true })
  await detail().getByLabel('测试字段', { exact: true }).fill('synthetic-token')
  await signIn.press('Enter')
  await detail().getByText(/正在等待授权/).waitFor()
  await detail().getByLabel('验证码', { exact: true }).waitFor()
  assert.equal(await detail().getByLabel('测试字段', { exact: true }).count(), 0, 'initial secret field is cleared when stage changes')
  assert.equal(await authorize.getAttribute('href'), 'https://example.invalid/authorize')
  assert.equal(await focusOn(authorize), true, 'keyboard login hands off focus to the authorization link')
  await picture('native-auth-wait-dark-320')
  await cancelSignIn.press('Enter')
  await cancelled.waitFor()
  assert.equal(await focusOn(signIn), true, 'keyboard cancellation returns focus to the sign-in button')
  const cancel = connectionCalls.findLast(call => call.method === 'auth.cancel' && call.packageId === nativeScope.packageId)
  assert.deepEqual(cancel, { ...nativeScope, method: 'auth.cancel', params: { transactionId: nativeSession.transactionId, nonce: nativeSession.nonce } })
  const accountPicker = detail().getByRole('combobox', { name: '账号', exact: true })
  await accountPicker.selectOption('')
  await detail().getByLabel('测试字段', { exact: true }).fill('synthetic-new-account')
  denyPresentation = true
  await signIn.click()
  await detail().getByText(/正在等待授权/).waitFor()
  const latestBegin = connectionCalls.findLast(call => call.method === 'auth.begin')
  assert.equal(latestBegin.params.accountRef, undefined, 'adding an account does not reauthorize the previously selected account')
  await detail().getByRole('alert').waitFor()
  assert.equal(await authorize.count(), 0)
  denyPresentation = false
  const presentationRetry = connectionCalls.length
  await detail().getByRole('button', { name: '重读状态', exact: true }).click()
  await authorize.waitFor()
  assert.deepEqual(connectionCalls.slice(presentationRetry).map(call => call.method), ['auth.presentation'], 'recovery reads the active transaction instead of starting a new one')
  assert.equal(await focusOn(detail().getByRole('button', { name: '继续或检查授权', exact: true })), true)
  const holdAuth = method => {
    let resume
    const reply = new Promise(resolve => { resume = resolve })
    heldNativeAuth = { method, reply }
    return () => { heldNativeAuth = null; resume() }
  }
  const finishCancel = holdAuth('auth.cancel')
  await cancelSignIn.press('Enter')
  await accountPicker.focus()
  finishCancel()
  await cancelled.waitFor()
  assert.equal(await focusOn(accountPicker), true, 'cancellation respects a deliberate focus change while pending')
  await signIn.press('Enter')
  await detail().getByLabel('测试字段', { exact: true }).fill('synthetic-focus')
  const showAuthorization = holdAuth('auth.presentation')
  await signIn.press('Enter')
  await detail().getByText(/正在等待授权/).waitFor()
  await accountPicker.focus()
  showAuthorization()
  await authorize.waitFor()
  assert.equal(await focusOn(accountPicker), true, 'authorization respects a deliberate focus change while pending')
  await cancelSignIn.click()
  await cancelled.waitFor()
  await page.getByRole('button', { name: '返回列表', exact: true }).click()
  assert.equal(await focusOn(nativeRow()), true)

  const failed = page.locator('[data-ofm-middleware=' + middlewareIds[1] + ']')
  const retry = failed.getByRole('button', { name: '重新检查', exact: true })
  await failed.getByRole('alert').waitFor()
  assert.equal(await page.locator('[data-ofm-middleware=' + middlewareIds[0] + '] .ofm_nativerow').count(), 1)
  for (const [index, label] of ['已安装', '运行中', '已关闭'].entries()) {
    await page.locator('[data-ofm-middleware=' + middlewareIds[index] + '] .ofm_badgestate').getByText(label, { exact: true }).waitFor()
  }
  assert.equal(connectionCalls.some(call => call.method === 'pages.list' && call.packageId === middlewareIds[2]), false)
  const started = connectionCalls.length
  await failed.scrollIntoViewIfNeeded()
  const retryBefore = await retry.boundingBox()
  const neighbor = page.locator('[data-ofm-middleware=' + middlewareIds[2] + ']')
  const position = () => neighbor.evaluate(node => node.getBoundingClientRect().top + window.scrollY)
  const previousPosition = await position()
  await picture('middleware-partial-dark-320')
  middlewareFailure = ''
  await retry.click()
  await failed.locator('.ofm_nativerow').waitFor()
  assert.deepEqual(connectionCalls.slice(started).filter(call => call.method === 'pages.list').map(call => call.packageId), [middlewareIds[1]])
  assert.equal(await focusOn(retry), true, 'a package retry retains keyboard focus')
  const retryAfter = await retry.boundingBox()
  assert.ok(Math.abs(retryAfter.x - retryBefore.x) <= 1, `retry keeps its column (${retryBefore.x} → ${retryAfter.x})`)
  const currentPosition = await position()
  assert.ok(Math.abs(currentPosition - previousPosition) <= 1, `retry keeps the neighboring package in place (${previousPosition} → ${currentPosition})`)
  openMiddlewarePackage = middlewareIds[1]
  const pageRow = failed.locator('.ofm_nativerow')
  const opening = page.waitForRequest(request => request.url().endsWith('/native/pages/open'))
  await pageRow.click()
  await opening
  assert.equal(await pageRow.getAttribute('aria-busy'), 'true')
  assert.equal(await pageRow.isDisabled(), true)
  await pageRow.press('Enter')
  assert.deepEqual(middlewareOpenRequests, ['settings'])
  assert.equal(await page.locator('[data-ofm-middleware=' + middlewareIds[0] + '] .ofm_nativerow').isEnabled(), true)
  releaseMiddlewareOpen()
  await failed.getByRole('alert').waitFor()
  openMiddlewarePackage = undefined

  nativeProviderState = 'disabled'
  await go('native-accounts', 390, 844, 'light')
  await nativeRow().click()
  await detail().getByText('提供方已停用。启用后可查询额度、模型或续期。', { exact: true }).waitFor()
  const blockedOps = ['读取额度', '模型', '续期']
  const beforeDisabledOps = connectionCalls.length
  for (const label of blockedOps) {
    const button = detail().getByRole('button', { name: label, exact: true })
    assert.equal(await button.isDisabled(), true, label)
    assert.ok(await button.getAttribute('aria-describedby'), label)
  }
  const logout = detail().getByRole('button', { name: '退出登录', exact: true })
  const didLogout = page.waitForResponse(response => response.url().endsWith('/native/rpc')
    && response.request().postDataJSON()?.method === 'accounts.logout')
  await logout.click()
  await didLogout
  assert.deepEqual(connectionCalls.slice(beforeDisabledOps).filter(call => call.packageId === nativeScope.packageId && call.method !== 'channels.list')
    .map(call => call.method), ['accounts.logout'])
  nativeProviderState = 'ready'

  accountStatus = 403
  await go('native-accounts', 390, 844, 'light')
  await page.getByText('当前会话没有访问权限', { exact: true }).waitFor()
  assert.equal(await nativeRow().count(), 0)
  assert.equal(await page.getByText('PRIVATE_ERROR_DO_NOT_SHOW').count(), 0)
  await picture('native-forbidden-light-390')
  accountStatus = 401
  await go('native-accounts', 390, 844, 'light')
  await page.getByRole('heading', { name: '会话已过期', exact: true }).waitFor()
  assert.equal(await nativeRow().count(), 0)

  accountStatus = 200
  const pageBody = page.locator(main)
  const pageState = kind => pageBody.locator(`[data-ofm-state="${kind}"]`)
  const noPrivateFault = async () => assert.doesNotMatch(await pageBody.innerText(), /POLISH_PRIVATE_RESPONSE/)
  providerFixture = [{ id: 'fixture-provider', name: '测试供应商', baseUrl: 'https://provider.test/v1',
    format: 'openai-chat', authKind: 'apiKey', category: 'free-tier', modelCount: 2 }]
  holdProvidersRead = true
  providersReadStatus = 503
  await go('aggregate', 390, 844, 'light')
  await pageState('loading').getByRole('status').waitFor()
  assert.doesNotMatch(await pageBody.innerText(), /注册表 0|已配置 0/)
  holdProvidersRead = false
  releaseProvidersRead()
  const readError = pageState('error')
  await readError.getByRole('heading', { name: '无法读取提供商注册表' }).waitFor()
  assert.equal(await pageState('empty').count(), 0)
  await noPrivateFault()
  providersReadStatus = 200
  await readError.getByRole('button', { name: '重试', exact: true }).click()
  const firstProvider = pageBody.locator('[data-provider=fixture-provider]')
  await firstProvider.waitFor()
  assert.ok((await firstProvider.boundingBox()).y < 380, 'the first provider starts above the old toolbar footprint')
  await noOverflow()
  providerFixture = []

  for (const [id, name] of [['ledger', /无法读取渠道账本/], ['gateway', /无法读取网关状态/], ['upgrade', /无法读取更新状态/]]) {
    await page.evaluate(value => localStorage.setItem('ofm.testReadFault', value), id)
    updateReadStatus = id === 'upgrade' ? 503 : 200
    await go(id, 390, 844, 'dark')
    const failure = pageState('error').filter({ has: page.getByRole('heading', { name }) })
    await failure.waitFor()
    assert.equal(await pageState('loading').count(), 0, id)
    assert.equal(await pageState('empty').count(), 0, id)
    await noPrivateFault()
    if (id === 'gateway') {
      const refresh = pageBody.getByRole('button', { name: '刷新', exact: true })
      await page.keyboard.press('Tab')
      await refresh.focus()
      assert.deepEqual(await refresh.evaluate(node => ({ focus: node.matches(':focus-visible'),
        outline: getComputedStyle(node).outlineWidth, overflow: getComputedStyle(node.closest('header')).overflow })),
      { focus: true, outline: '2px', overflow: 'visible' })
    }
    await page.evaluate(() => localStorage.removeItem('ofm.testReadFault'))
    updateReadStatus = 200
    updateFixture = { current: '2.9.2', latest: '2.9.2', available: false }
    const retry = failure.getByRole('button', { name: '重试', exact: true })
    assert.equal(await retry.isEnabled(), true)
    await retry.click()
    await failure.waitFor({ state: 'hidden' })
    if (id === 'ledger') await pageState('empty').waitFor()
    if (id === 'gateway') await pageBody.getByRole('switch', { name: /启用.*网关/ }).waitFor()
    if (id === 'upgrade') assert.equal(await pageBody.getByRole('button', { name: '检查更新', exact: true }).isEnabled(), true)
  }
  updateFixture = undefined
  console.log('ok  polish: stable result geometry, restricted models and recoverable 503 states')

  await go('free', 390, 844, 'dark')
  await page.evaluate(() => localStorage.setItem('ofm.interfaceMotion', 'off'))
  await page.reload()
  const menu = page.getByRole('button', { name: '打开导航', exact: true })
  const destinations = new Map()
  const navigation = page.locator(compactNav)
  await menu.click()
  for (const space of spaceOrder) {
    await navigation.getByRole('button', { name: space, exact: true }).click()
    const ids = await navigation.locator('[data-ofm-destination]').evaluateAll(nodes => nodes.map(node => node.dataset.ofmDestination))
    ids.forEach(id => destinations.set(id, space))
  }
  await page.keyboard.press('Escape')
  await navigation.waitFor({ state: 'hidden' })
  for (const id of legacy) {
    const space = destinations.get(id)
    assert.ok(space, 'a current navigation group must contain ' + id)
    await menu.click()
    await navigation.getByRole('button', { name: space, exact: true }).click()
    await navigation.locator('[data-ofm-destination="' + id + '"]').click()
    await page.locator(shell + '[data-page=' + id + ']').waitFor()
    await navigation.waitFor({ state: 'hidden' })
  }
  assert.deepEqual(errors, [], 'the mounted plugin reports no browser errors')
  assert.ok(poolReads >= 3)
  if (evidence) fs.writeFileSync(path.join(evidence, 'raster-geometry.json'), JSON.stringify({ incremental: true, images }, null, 2) + '\n')
  console.log('plugin-nav-layout-ui: S2 connection passed (four widths, two themes, list return, localized check-in, partial pool retry, native login/usage and per-package retry)')
}

if (process.argv.includes('--connection')) {
  try { await connectionFocused() } catch (error) {
    console.error('S2 page context:', await page.locator(shell).getAttribute('data-page', { timeout: 500 }).catch(() => null), errors)
    throw error
  } finally { await browser.close() }
  process.exit(0)
}

if (process.argv.includes('--host-recovery')) {
  try { await verifyHostRecovery(); assert.deepEqual(errors, []) } finally { await browser.close() }
  process.exit(0)
}

if (process.argv.includes('--visual-final')) {
  try { await visualFinal() } finally { await browser.close() }
  process.exit(0)
}

if (process.argv.includes('--final-review')) {
  try { await finalReview() } finally { await browser.close() }
  process.exit()
}

if (process.argv.includes('--remediation')) {
  try { await remediation() } finally { await browser.close() }
  process.exit()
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
  const primary = page.locator('.ofm_overviewaccess button[data-variant=primary]')
  assert.equal(await primary.evaluate(node => getComputedStyle(node).backgroundColor), 'rgb(36, 87, 214)')
  assert.deepEqual(await page.locator('.ofm_rail button').allTextContents(), spaceOrder)
  assert.equal(await page.locator('.ofm_tabs:not([hidden])').count(), 0)
  const legacyTabs = page.locator('.ofm_tabs[hidden] [role="tab"]')
  assert.equal(await legacyTabs.count(), legacy.length)
  assert.equal(await page.getByRole('tab').count(), 0, 'legacy tabs are absent from the accessibility tree')
  await page.locator('#ofm-tab-workspace').evaluate(button => button.click())
  await page.locator(shell + '[data-page=workspace]').waitFor()
  assert.equal(await page.locator('#ofm-tab-workspace').getAttribute('aria-selected'), 'true')
  assert.ok(await legacyTabs.evaluateAll(tabs => tabs.every(tab => tab.tabIndex === -1 && !tab.disabled && !tab.closest('[inert]'))))
  const lastDestination = page.locator('.ofm_context [data-ofm-destination]').last()
  await lastDestination.focus()
  await page.keyboard.press('Tab')
  assert.equal(await page.locator(':focus').evaluate(node => node.closest('[data-ofm-compat]') === null), true)
  await page.keyboard.press('Shift+Tab')
  assert.equal(await lastDestination.evaluate(node => node === document.activeElement), true)
  await page.locator('#ofm-tab-free').evaluate(button => button.click())
  await page.locator(shell + '[data-page=free]').waitFor()

  for (const width of [599, 600, 839, 840, 1100]) {
    await shape(width, { rail: width >= 840 ? 56 : 0, context: width >= 840 ? 200 : 0, menu: width < 840 })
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
  assert.equal(await page.locator('.ofm_overview').evaluate(node => getComputedStyle(node).animationName), 'none',
    'decorative effects off must not suppress Atlas page motion')
  const commandMotion = async () => {
    await page.locator('.ofm_topbar .ofm_commandbutton').click()
    const dialog = page.locator(commands)
    await dialog.waitFor()
    const result = await dialog.evaluate(node => {
      const layers = node.getAnimations({ subtree: true }).filter(animation =>
        animation.effect.target.matches('.ofm_dialogscrim,.ofm_dialogslide,.ofm_dialogsurface'))
      return {
        immediate: layers.length === 0,
        properties: layers.flatMap(animation => Object.keys(animation.effect.getKeyframes()[0]))
          .filter(key => key === 'opacity' || key === 'transform').sort(),
        animations: layers.length,
        durations: layers.map(animation => animation.effect.getTiming().duration),
      }
    })
    await page.keyboard.press('Escape')
    await dialog.waitFor({ state: 'hidden' })
    return result
  }
  const normalMotion = await commandMotion()
  assert.equal(normalMotion.immediate, false, 'default settings retain Atlas interaction transitions')
  assert.deepEqual(normalMotion.properties, ['opacity', 'transform', 'transform'])
  assert.ok(normalMotion.durations.every(duration => duration >= 120 && duration <= 320))
  await page.emulateMedia({ reducedMotion: 'reduce' })
  const reducedMotion = await commandMotion()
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
  const transitionToggle = page.getByRole('switch', { name: '界面过渡' })
  await transitionToggle.waitFor()
  assert.equal(await transitionToggle.isChecked(), true)
  assert.equal(await transitionToggle.getAttribute('aria-checked'), 'true')
  await transitionToggle.click()
  assert.equal(await transitionToggle.getAttribute('aria-checked'), 'false')
  assert.equal(await page.locator(shell).getAttribute('data-ofm-motion'), 'off')
  await page.locator(main).focus()
  await page.keyboard.press('Control+k')
  await settingsSearch.fill('概览')
  await settingsSearch.press('Enter')
  assert.equal((await commandMotion()).immediate, true, 'explicit off disables Atlas interaction transitions')
  await page.locator(main).focus()
  await page.keyboard.press('Control+k')
  await settingsSearch.fill('设置')
  await settingsSearch.press('Enter')
  await transitionToggle.click()
  assert.equal(await transitionToggle.getAttribute('aria-checked'), 'true')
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
  await page.locator(compactNav).locator('[data-ofm-destination=picks]').click()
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
    await page.getByRole('option', { name: /复制 API 地址/ }).waitFor()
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
  await page.locator('.ofm_usagefold summary').click()
  const modelCell = page.locator('td[data-label]').getByText('用量排版测试模型', { exact: true })
  await modelCell.waitFor()
  assert.equal(await modelCell.evaluate(node => getComputedStyle(node.closest('tr')).display), 'grid')
  await noOverflow()
  await page.locator(main).focus()
  await page.keyboard.press('Control+k')
  await search.fill('概览')
  await search.press('Enter')
  await page.getByRole('heading', { level: 1, name: '概览', exact: true }).waitFor()

  for (const [status, expected] of [[403, '当前会话没有访问权限'], [401, '会话已过期']]) {
    summaryStatus = status
    await sync()
    const block = page.getByRole('alert').filter({ hasText: expected })
    await block.getByRole('heading', { level: 2, name: expected }).waitFor()
    assert.equal(await page.locator('.ofm_usageplot').count(), 0, 'permission failure cannot retain cached data')
    assert.equal(await page.getByText('Private upstream diagnostic').count(), 0)
    assert.equal(await block.count(), 1)
  }
  summaryStatus = 503
  await sync()
  await page.getByRole('alert').getByText('会话已过期', { exact: true }).waitFor()
  await page.getByRole('status').getByText('未能完成检查。请确认本地服务正在运行，再重试。', { exact: true }).waitFor()
  assert.equal(await page.locator('.ofm_usageplot').count(), 0)
  await page.reload()
  await page.getByRole('alert').getByText('无法读取本地服务', { exact: true }).waitFor()
  assert.equal(await page.getByText('Private upstream diagnostic').count(), 0)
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
    return page.locator(compactNav)
  }
  const openExtensionMenu = async () => {
    const menu = await openDrawer()
    await menu.getByRole('button', { name: '扩展', exact: true }).click()
    return menu
  }
  await (await openExtensionMenu()).locator('[data-ofm-destination="plugin:legacy:read"]').click()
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
  await (await openExtensionMenu()).locator('[data-ofm-destination=native-pages]').click()
  const permissionTitle = page.getByRole('heading', { level: 2, name: '当前会话无权查看原生扩展页面' })
  await permissionTitle.waitFor()
  const permission = page.getByRole('alert').filter({ hasText: '当前会话无权查看原生扩展页面' })
  assert.equal(await permission.count(), 1)
  assert.match(await permission.innerText(), /当前会话无权查看原生扩展页面/)
  await page.getByRole('button', { name: '重新检查会话', exact: true }).waitFor()
  await page.getByRole('button', { name: '返回插件中心', exact: true }).waitFor()
  await sync()
  const permissionCode = page.locator('[data-ofm-code="OWNER_SESSION_REQUIRED"]')
  assert.equal(await permissionCode.isVisible(), false)
  await page.getByText('底层状态', { exact: true }).click()
  assert.match(await permissionCode.innerText(), /HTTP 403/)
  assert.equal(await permission.count(), 1,
    'repeated summary polling must not duplicate the native permission block')
  nativeStatus = 503
  nativeError = 'NATIVE_CANDIDATE_NOT_ENABLED'
  await page.getByRole('button', { name: '刷新扩展页面', exact: true }).click()
  const unsupported = page.getByRole('alert').filter({ hasText: '宿主未启用原生运行环境' })
  await unsupported.getByRole('heading', { level: 2, name: '宿主未启用原生运行环境' }).waitFor()
  assert.match(await unsupported.innerText(), /nativeCandidate: auto/)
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

  // A short EAC check belongs on its own compact row at both wide slot sizes.
  await page.setViewportSize({ width: 1440, height: 900 })
  for (const width of [1100, 840]) {
    await page.locator('#root').evaluate((root, value) => { root.style.maxWidth = value + 'px' }, width)
    const inspection = await page.locator('.ofm_inspect').boundingBox()
    const brief = await page.locator('.ofm_usageview').boundingBox()
    assert.ok(inspection && brief && inspection.y >= brief.y + brief.height && inspection.height < brief.height)
    assert.ok(Math.abs(inspection.width - brief.width) <= 1)
  }
  const emptyState = page.locator('.ofm_pagestate[data-ofm-state=empty]')
  await emptyState.waitFor()
  assert.equal(await emptyState.locator('.ofm_stateicon').count(), 1)
  assert.equal(await emptyState.getByRole('heading', { level: 2 }).textContent(), '还没有用量记录')
  assert.equal(await page.locator('.ofm_overview button[data-variant=primary]').count(), 1)
  assert.equal(await page.locator('h1').count(), 1)
  await page.locator('#root').evaluate(root => { root.style.maxWidth = '1100px' })
  await page.locator(main).focus()
  await page.keyboard.press('Control+k')
  const settingsJump = page.getByRole('combobox', { name: '搜索页面或操作' })
  await settingsJump.fill('设置')
  await settingsJump.press('Enter')
  await page.getByRole('heading', { level: 1, name: '设置', exact: true }).waitFor()
  const settingsRows = await page.locator('.ofm_setrow').evaluateAll(nodes => nodes.map(node => node.getBoundingClientRect().height))
  assert.ok(settingsRows.length >= 6 && settingsRows.every(height => height >= 56), JSON.stringify(settingsRows))
  const controls = await page.locator('.ofm_setrowtail :is(select,button[role=switch])')
    .evaluateAll(nodes => nodes.filter(node => node.getClientRects().length).map(node => {
      const rect = node.getBoundingClientRect()
      return [rect.width, rect.height]
    }))
  assert.ok(controls.length >= 4 && controls.every(([width, height]) => width >= 40 && height >= 40), JSON.stringify(controls))
  await verifyHostRecovery()
  await verifyHostNavigation()
  await verifyMarketRows()
  assert.deepEqual(errors, [])
  console.log(`plugin-nav-layout-ui: Edge/Chromium ${browser.version()}, container 599/600/839/840/1100, 390/1024/1440 viewport, Chinese, keyboard, states and native sandbox passed`)
} finally {
  summaryPending?.()
  await browser.close()
}
