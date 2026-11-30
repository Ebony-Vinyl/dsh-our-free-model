/** Real plugin shell and embedded engine: navigation, accounts, themes and layout. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createMagpieEngine } from '../src/magpie-engine.js'
import { createApiRoutes } from '../index.js'
import { structuralRejection } from '../src/trust.js'

const root = fileURLToPath(new URL('../', import.meta.url))
const output = process.env.OFM_WORKSPACE_SCREENSHOT_DIR ?? path.join(root, '.verify/workspace-appearance')
fs.mkdirSync(output, { recursive: true })
const scratch = fs.mkdtempSync(path.join(output, 'run-'))
const require = createRequire(import.meta.url)
const uiRequire = createRequire(new URL('../packages/standalone/package.json', import.meta.url))
const { chromium } = require(process.env.OFM_PLAYWRIGHT_MODULE ?? 'D:/Cache/npm-global/node_modules/playwright')
const { build } = uiRequire('esbuild')
const react = await build({
  stdin: {
    contents: "import * as React from 'react';import * as ReactDOM from 'react-dom';import{createRoot}from'react-dom/client';window.testReact=React;window.testReactDOM=ReactDOM;window.createRoot=createRoot;",
    resolveDir: path.join(root, 'packages/standalone'),
  },
  bundle: true, write: false, format: 'iife', minify: true,
  define: { 'process.env.NODE_ENV': '"production"' },
})
const engine = createMagpieEngine({ dataDir: path.join(scratch, 'data') })
// Use the bundled engine in an isolated data directory. The legacy harness
// mounted the proxy without the optional-workbench service and waited for an
// iframe that the real client had correctly refused to create.
const engineConfig = path.join(scratch, 'data/magpie/config/magpie')
fs.mkdirSync(engineConfig, { recursive: true })
fs.writeFileSync(path.join(engineConfig, 'settings.json'), JSON.stringify({
  noAccountDiscovery: true, noStats: true, noUsageStats: true, noWSLAgents: true,
  noAutoUpdate: true, noAutoDownload: true, autoRestart: false, lang: 'zh',
}))
const handler = createApiRoutes({
  magpieEngine: engine,
  optionalWorkbench: {
    snapshot() {
      const status = engine.status()
      const ready = status.state === 'ready'
      return { status: { ...status, ready, enabled: ready, state: ready ? 'ready' : 'uninstalled' },
        readiness: { state: ready ? 'READY' : 'NOT_READY', processConnected: ready }, versions: [] }
    },
    withConnection(callback) { return callback() },
  },
  connection: { admit: req => {
    const rejection = structuralRejection(req)
    return rejection ? { rejection } : undefined
  } },
})
const html = `<!doctype html><html lang="zh-CN" data-theme="light"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>
:root{--dsw-alias-label-primary:#24262c;--dsw-alias-label-secondary:#666975;--dsw-alias-label-tertiary:#8a8d98;--dsw-alias-bg-layer-1:#fff;--dsw-alias-bg-layer-2:#f7f8fa;--dsw-alias-bg-layer-3:#eef1f6;--dsw-alias-border-l1:#e5e7ed;--dsw-alias-border-l2:#d5d9e2;--dsw-alias-state-business-primary:#416fe8;--dsw-alias-state-success-primary:#249972;--dsw-alias-state-error-primary:#d94e62;color-scheme:light}
[data-theme=dark]{--dsw-alias-label-primary:#ebebee;--dsw-alias-label-secondary:#b5b5be;--dsw-alias-label-tertiary:#91919d;--dsw-alias-bg-layer-1:#1c1c20;--dsw-alias-bg-layer-2:#25252a;--dsw-alias-bg-layer-3:#33333a;--dsw-alias-border-l1:#393940;--dsw-alias-border-l2:#4e4e59;--dsw-alias-state-business-primary:#94b4ff;color-scheme:dark}
body{margin:0;padding:20px;box-sizing:border-box;background:var(--dsw-alias-bg-layer-1);font:14px 'Segoe UI','Microsoft YaHei',sans-serif}#root{max-width:1080px;margin:auto;min-width:0}button{font-family:inherit}
@media(max-width:420px){body{padding:10px}}
</style></head><body><div id="root"></div><script src="/react.js"></script><script>window.__ModuleLoader__={load:r=>window.plugin=r.factory(name=>name==='react-dom'?window.testReactDOM:window.testReact)};</script><script src="/client.js"></script><script>
const {CSS,DICT,Shell}=plugin.__test;
document.head.append(Object.assign(document.createElement('style'),{textContent:CSS}));
const t=key=>DICT.zh[key]??key;t.locale='zh-CN';
const data={settings:{},catalog:[]};
window.summaryReloads=0;
window.createRoot(document.getElementById('root')).render(window.testReact.createElement(Shell,{
  t,data,summary:{data,reload(){window.summaryReloads++}},counts:{},stats:{reload(){}},ctx:{},eacLogin:{}
}));
</script></body></html>`
const server = http.createServer((req, res) => {
  const send = (value, type) => { res.writeHead(200, { 'content-type': type }); res.end(value) }
  if (req.url === '/') return send(html, 'text/html; charset=utf-8')
  if (req.url === '/react.js') return send(react.outputFiles[0].text, 'application/javascript')
  if (req.url === '/client.js') return send(fs.readFileSync(path.join(root, 'client.js')), 'application/javascript')
  if (req.url === '/favicon.ico') return send('', 'image/x-icon')
  if (req.url === '/api/our-free-model/subscriptions') return send('{"accounts":[]}', 'application/json')
  if (req.url === '/api/our-free-model/subscriptions/discover') return send('{"accounts":[]}', 'application/json')
  void handler(req, res).catch(error => {
    if (!res.headersSent) res.writeHead(500, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ error: error.message }))
  })
})
let browser
const errors = [], failures = [], screenshots = []
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const origin = `http://127.0.0.1:${server.address().port}`
  const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
  browser = await chromium.launch({ headless: true, ...(process.env.OFM_BROWSER_EXECUTABLE || fs.existsSync(edge) ? { executablePath: process.env.OFM_BROWSER_EXECUTABLE ?? edge } : {}) })
  const page = await browser.newPage({ viewport: { width: 1280, height: 1000 } })
  page.setDefaultTimeout(30000)
  await page.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort())
  page.on('pageerror', error => errors.push(error.message))
  page.on('response', response => {
    if (response.status() >= 400 && ['script', 'stylesheet', 'image'].includes(response.request().resourceType())) {
      failures.push({ url: response.url(), status: response.status() })
    }
  })
  await page.addInitScript(() => localStorage.setItem('ofm.tab', 'subscriptions'))
  await page.goto(origin)
  await page.locator('#ofm-workspace-tab-accounts[aria-selected=true]').waitFor()
  assert.equal(await page.locator('.ofm_topbar select').count(), 0)
  assert.deepEqual(await page.locator('.ofm_rail button').allTextContents(), ['观察', '连接', '目录', '扩展', '系统'])
  assert.equal(await page.locator('.ofm_shell').getAttribute('lang'), 'zh-CN')
  assert.equal(await page.locator('#ofm-tab-subscriptions').count(), 0)
  assert.equal(await page.locator('.ofm_context [data-ofm-destination=accounts]').getAttribute('aria-current'), 'page')
  assert.equal(await page.evaluate(() => localStorage.getItem('ofm.tab')), 'workspace')
  await page.getByText('尚未导入订阅账号。', { exact: true }).waitFor()
  await page.getByRole('button', { name: '导入账号', exact: true }).click()
  const editor = page.locator('form')
  await editor.waitFor()
  await page.locator('#ofm-workspace-tab-tools').click()
  await page.getByText('尚未安装工作台。', { exact: true }).waitFor()
  assert.equal(await page.locator('iframe.ofm_engineframe').count(), 0, 'uninstalled state never mounts a dead iframe')
  await engine.start()
  await page.getByRole('button', { name: '刷新状态', exact: true }).click()
  const frame = page.frameLocator('iframe.ofm_engineframe')
  await frame.locator('#nav').waitFor()
  await frame.locator('#nav button[data-view=providers]').click()
  await frame.locator('#view-providers').waitFor({ state: 'visible' })
  await frame.locator('#view-providers[aria-busy=true]').waitFor({ state: 'hidden' })
  await page.locator('#ofm-workspace-tab-accounts').click()
  await editor.waitFor({ state: 'visible' })
  await page.locator('#ofm-workspace-tab-tools').click()
  await frame.locator('#view-providers').waitFor({ state: 'visible' })
  console.log('ok unified workspace migrates old selection and preserves account editor and engine view')

  const goTo = async (space, route) => {
    const rail = page.locator(`[data-ofm-space="${space}"]`)
    if (await rail.isVisible()) await rail.click()
    const menu = page.getByRole('button', { name: '打开导航' })
    if (await menu.isVisible()) {
      await menu.click()
      const drawer = page.locator('dialog.ofm_drawer[open]')
      await drawer.locator('[data-ofm-drawer-space="' + space + '"]').click()
      await drawer.locator('[data-ofm-destination="' + route + '"]').click()
      await drawer.waitFor({ state: 'hidden' })
    } else await page.locator('.ofm_context [data-ofm-destination="' + route + '"]').click()
    assert.equal(await page.locator('.ofm_shell').getAttribute('data-page'), route)
  }
  for (const theme of ['light', 'dark']) {
    await page.evaluate(theme => { document.documentElement.dataset.theme = theme }, theme)
    await page.waitForFunction(() => {
      const doc = document.querySelector('iframe')?.contentDocument
      return doc && getComputedStyle(doc.documentElement).getPropertyValue('--dsw-alias-label-primary').trim()
        === getComputedStyle(document.querySelector('.ofm_shell')).getPropertyValue('--dsw-alias-label-primary').trim()
        && getComputedStyle(doc.documentElement).colorScheme === document.documentElement.dataset.theme
    })
    for (const width of [1280, 714, 390, 320]) {
      await page.setViewportSize({ width, height: 1000 })
      if (width === 390) {
        await page.getByRole('button', { name: '打开导航', exact: true }).click()
        const drawerClose = page.locator('dialog.ofm_drawer[open]').getByRole('button', { name: '关闭', exact: true })
        const tooltipRelation = await drawerClose.evaluate(button => {
          const id = button.getAttribute('aria-describedby')
          const tooltip = id ? document.getElementById(id) : null
          return { id, role: tooltip?.getAttribute('role'), hidden: tooltip?.getAttribute('aria-hidden'), text: tooltip?.textContent.trim() }
        })
        assert.match(tooltipRelation.id ?? '', /.+/, 'the drawer close button points at its tooltip')
        assert.deepEqual(tooltipRelation, { id: tooltipRelation.id, role: 'tooltip', hidden: null, text: '关闭' })
        await drawerClose.focus()
        assert.equal(await page.getByRole('tooltip', { name: '关闭', exact: true }).evaluate(node => getComputedStyle(node).visibility), 'visible',
          'keyboard focus exposes the drawer tooltip and keeps it associated with the button')
        await page.keyboard.press('Escape')
        await page.locator('dialog.ofm_drawer[open]').waitFor({ state: 'hidden' })
      }
      assert.equal(await page.locator('.ofm_engineoverlay').count(), 0, 'narrow layout must remain in the unified workspace')
      const rail = page.locator('.ofm_rail')
      if (await rail.isVisible()) {
        await rail.locator('[aria-pressed=true]').focus()
        await page.keyboard.press('End')
        assert.equal(await rail.locator('[aria-pressed=true]').textContent(), '系统')
      }
      await goTo('system', 'picks')
      await goTo('observe', 'workspace')
      await page.locator('#ofm-workspace-tab-tools').click()
      await frame.locator('#nav').waitFor()
      for (const view of ['providers', 'agents', 'routing', 'settings']) {
        if (view === 'settings') await page.getByRole('button', { name: '工作台设置', exact: true }).click()
        else {
          const tab = frame.locator(`#nav button[data-view=${view}]`)
          if (await tab.isVisible()) await tab.click()
          else {
            // The upstream document moves tabs into its own overflow menu
            // when the plugin leaves less width for the embedded workbench.
            const label = (await tab.textContent()).trim()
            await frame.locator('#nav').getByRole('button', { name: '更多', exact: true }).click()
            const overflowItem = frame.getByText(label, { exact: true }).filter({ visible: true }).last()
            await overflowItem.waitFor()
            await overflowItem.evaluate(node => (node.closest('button') ?? node).click())
          }
        }
        await frame.locator(`#view-${view}`).waitFor({ state: 'visible' })
        await frame.locator(`#view-${view}[aria-busy=true]`).waitFor({ state: 'hidden' })
        if (view === 'routing') {
          await frame.locator('.rt-hub > b').filter({ hasText: 'magpie' }).waitFor()
          await frame.locator('.rt-hub > svg.rt-bird').waitFor()
          assert.equal(await frame.locator('.rt-hub > img.ofm-brand-icon').count(), 0)
        }
        if (view === 'providers') {
          await frame.locator('#addSheet input.find').waitFor({ state: 'visible' })
          await frame.locator('.after-list.away').waitFor({ state: 'attached' })
          const compact = await frame.locator('#providerDiscovery').evaluate(notice => {
            // Apply and measure the empty-profile discovery fixture in the
            // same frame. Provider refresh can legitimately hide it again.
            notice.hidden = false
            notice.querySelector('#providerDiscoveryCount').textContent = '发现 1 项本地供应商配置'
            notice.querySelector('#providerDiscoverySources').textContent = 'CC Switch (layout fixture)'
            const box = selector => document.querySelector(selector).getBoundingClientRect()
            const rect = notice.getBoundingClientRect()
            const nav = document.querySelector('#nav')
            return { headerHeight: box('.top').height, gap: box('#addSheet').top - rect.bottom, noticeHeight: rect.height,
              frameWidth: innerWidth, navDisplay: getComputedStyle(nav).display,
              externalControls: document.documentElement.hasAttribute('data-ofm-external-controls'),
              hasPluginLayout: Boolean(document.getElementById('ofm-workspace-layout')),
              header: [...document.querySelector('.top').children].map(child => [child.className, child.getBoundingClientRect().height]),
              navTargets: [...document.querySelectorAll('#nav button')].filter(button => button.checkVisibility())
                .map(button => { const target = button.getBoundingClientRect(); return [button.textContent.trim(), target.width, target.height] }),
            }
          })
          assert.ok(compact.noticeHeight > 0, 'the visible discovery fixture must contribute to the layout')
          assert.ok(compact.navTargets.length > 0 && compact.navTargets.every(([, targetWidth, targetHeight]) => targetWidth >= 40 && targetHeight >= 40),
            'embedded workbench navigation keeps 40x40 targets: ' + JSON.stringify(compact.navTargets))
          assert.ok(compact.headerHeight <= 80, `${width}: compact engine header: ${JSON.stringify(compact)}`)
          assert.ok(compact.gap <= 16, `${width}: discovery and add controls stay adjacent: ${JSON.stringify(compact)}`)
          const order = await page.locator('.ofm_enginetools').getByRole('button').evaluateAll(buttons => buttons.map(button => button.getAttribute('aria-label')))
          assert.deepEqual(order, ['展开工作台', '刷新模型', '工作台设置'], 'refresh and settings belong to the right of fullscreen')
        }
        // The embedded document owns its provider copy and routing hub.
        // Check the same branding invariant on the chrome owned by this
        // plugin, and require the real engine's source identifiers to survive.
        const visibleBrand = await page.locator('.ofm_shell').evaluate(shell => {
          const walker = document.createTreeWalker(shell, NodeFilter.SHOW_TEXT)
          const matches = []
          for (let node = walker.nextNode(); node; node = walker.nextNode()) {
            const element = node.parentElement
            if (/magpie/i.test(node.textContent) && element.checkVisibility()
              && !element.closest('script,style,textarea,code,pre')) matches.push(node.textContent.trim())
          }
          return matches
        })
        assert.deepEqual(visibleBrand, [], `${theme}/${width}/${view}: no upstream product branding in the plugin chrome`)
        assert.equal(await frame.locator('title').textContent(), 'magpie')
        if (view === 'providers') await frame.getByText('Remote magpie', { exact: true }).waitFor()
        const frameChrome = await frame.locator('body').evaluate(body => {
          const header = body.querySelector('.top')
          const navigation = body.querySelector('#nav')
          const matches = root => {
            if (!root) return []
            const found = []
            const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT)
            for (let node = walker.nextNode(); node; node = walker.nextNode()) {
              const element = node.parentElement
              if (!/magpie/i.test(node.textContent) || !element?.checkVisibility()
                || element.closest('script,style,textarea,code,pre')) continue
              found.push({ text: node.textContent.trim(), allowedRoute: Boolean(element.closest('.rt-hub')) })
            }
            return found
          }
          return {
            headerBrands: [...header.querySelectorAll('.brand,[class*=brand],[data-brand]')]
              .filter(node => node.checkVisibility()).map(node => node.textContent.trim()),
            headerMatches: matches(header),
            unexpectedNavigationBrands: matches(navigation).filter(row => !row.allowedRoute).map(row => row.text),
          }
        })
        const position = [theme, width, view].join('/')
        assert.ok(frameChrome.headerBrands.length <= 1 && frameChrome.headerBrands.every(text => text === 'magpie'),
          position + ': the real source may show one original brand at most')
        assert.ok(frameChrome.headerMatches.length <= 1 &&
          frameChrome.headerMatches.every(row => row.text === 'magpie' && row.allowedRoute === false),
          position + ': header source name may appear once and may not be duplicated')
        assert.deepEqual(frameChrome.unexpectedNavigationBrands, [],
          position + ': router nodes may keep their names; duplicate navigation branding may not')
        const overflow = await page.evaluate(() => ({
          outer: document.documentElement.scrollWidth > innerWidth + 2,
          inner: document.querySelector('iframe').contentDocument.documentElement.scrollWidth
            > document.querySelector('iframe').clientWidth + 2,
          nav: [...document.querySelectorAll('.ofm_rail button,.ofm_context button,.ofm_topbar button')].filter(el => {
            if (!el.getClientRects().length) return false
            const rect = el.getBoundingClientRect()
            return rect.left < 0 || rect.right > innerWidth + 1 || el.scrollWidth > el.clientWidth + 2
          }).map(el => el.textContent),
        }))
        assert.deepEqual(overflow, { outer: false, inner: false, nav: [] }, `${theme}/${width}/${view}`)
        const file = path.join(scratch, `${theme}-${width}-${view}.png`)
        await page.screenshot({ path: file, fullPage: true })
        screenshots.push(file)
      }
    }
  }
  await page.getByRole('button', { name: '展开工作台', exact: true }).click()
  await page.locator('.ofm_engineoverlay').waitFor()
  await frame.locator('#nav').waitFor()
  // Exercise an actual nested modal in the framed document. Pressing Escape
  // on plain navigation has no inner modal owner and correctly collapses it.
  await frame.locator('body').evaluate(body => {
    const child = document.createElement('dialog')
    child.id = 'ofm-escape-fixture'
    const input = document.createElement('input')
    input.setAttribute('aria-label', '工作台内层编辑测试')
    child.append(input)
    body.append(child)
    child.showModal()
    input.focus()
  })
  await frame.locator('#ofm-escape-fixture input').press('Escape')
  assert.equal(await page.locator('.ofm_engineoverlay').count(), 1, 'engine Escape stays with its own editor and confirmation flow')
  await frame.locator('#ofm-escape-fixture').waitFor({ state: 'hidden' })
  await page.getByRole('button', { name: '收起工作台', exact: true }).click()
  await page.locator('.ofm_engineoverlay').waitFor({ state: 'detached' })
  await goTo('catalog', 'resources')
  await frame.locator('#view-library').waitFor({ state: 'visible' })
  assert.deepEqual(errors, [], 'no browser exceptions')
  assert.deepEqual(failures, [], 'all assets load')
  fs.writeFileSync(path.join(output, 'latest.json'), JSON.stringify({ passed: true, screenshots }, null, 2) + '\n')
  console.log(`ok five-space navigation, bundled engine, embedded themes, branding and layout across 8 width/theme combinations; screenshots: ${scratch}`)
} finally {
  await browser?.close()
  await engine.close()
  server.closeAllConnections()
  if (server.listening) await new Promise(resolve => server.close(resolve))
}
