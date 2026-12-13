/** Regression: the plugin's top navigation remains a readable horizontal strip. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { loadChromium } from './lib/playwright.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const standaloneRequire = createRequire(new URL('../packages/standalone/package.json', import.meta.url))
const chromium = loadChromium()
let esbuild
try { esbuild = standaloneRequire('esbuild') } catch {}
if (!chromium || !esbuild) {
  console.log('skip plugin-nav-layout-ui: requires Playwright Chromium and standalone esbuild/React dependencies')
  process.exit(0)
}

const react = await esbuild.build({
  stdin: {
    contents: "import * as React from 'react';import * as ReactDOM from 'react-dom';import{createRoot}from'react-dom/client';window.fixtureReact=React;window.fixtureReactDOM=ReactDOM;window.fixtureCreateRoot=createRoot;",
    resolveDir: fileURLToPath(new URL('../packages/standalone/', import.meta.url)),
  },
  bundle: true, write: false, format: 'iife', minify: true,
  define: { 'process.env.NODE_ENV': '"production"' },
})
const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>
:root{--dsw-alias-label-primary:#24262c;--dsw-alias-label-secondary:#666975;--dsw-alias-label-tertiary:#8a8d98;--dsw-alias-bg-layer-1:#fff;--dsw-alias-bg-layer-2:#f7f8fa;--dsw-alias-bg-layer-3:#eef1f6;--dsw-alias-border-l1:#e5e7ed;--dsw-alias-border-l2:#d5d9e2;--dsw-alias-state-business-primary:#416fe8;--dsw-alias-state-success-primary:#249972;--dsw-alias-state-error-primary:#d94e62;color-scheme:light}
body{margin:0;padding:20px;box-sizing:border-box;background:var(--dsw-alias-bg-layer-1);font:14px 'Segoe UI','Microsoft YaHei',sans-serif}#root{max-width:1080px;margin:auto;min-width:0}
@media(max-width:420px){body{padding:10px}}
</style></head><body><div id="root"></div><script src="/react.js"></script><script>
window.__ModuleLoader__={load:r=>window.plugin=r.factory(name=>name==='react-dom'?fixtureReactDOM:fixtureReact)};
</script><script src="/client.js"></script><script>
const {CSS,DICT,Shell}=plugin.__test;
document.head.append(Object.assign(document.createElement('style'),{textContent:CSS}));
const t=key=>DICT.zh[key]??key;t.locale='zh-CN';
const data={settings:{},catalog:['Alpha','Beta'].map(name=>({
  name,id:name.toLowerCase(),channel:'anonymous',route:'our-free-model',availability:'available',
}))};
function Fixture(){
  const [benches,setBenches]=fixtureReact.useState({});
  return fixtureReact.createElement(Shell,{
    t,data,apply(){},benches,bench(model){setBenches({[model.id]:{result:'timeout-'.repeat(40)}})},
    summary:{data,reload(){}},counts:{},stats:{reload(){}},ctx:{},eacLogin:{}
  })
}
fixtureCreateRoot(document.getElementById('root')).render(fixtureReact.createElement(Fixture));
</script></body></html>`

const server = http.createServer((req, res) => {
  const send = (value, type) => { res.writeHead(200, { 'content-type': type }); res.end(value) }
  if (req.url === '/') return send(html, 'text/html; charset=utf-8')
  if (req.url === '/react.js') return send(react.outputFiles[0].text, 'application/javascript')
  if (req.url === '/client.js') return send(fs.readFileSync(new URL('../client.js', import.meta.url)), 'application/javascript')
  if (req.url === '/favicon.ico') return send('', 'image/x-icon')
  res.writeHead(404); res.end()
})

let browser
try {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  browser = await chromium.launch({ headless: true })
  const page = await browser.newPage({ viewport: { width: 440, height: 900 } })
  const errors = []
  page.on('pageerror', error => errors.push(error.message))
  await page.goto(`http://127.0.0.1:${server.address().port}/`)
  await page.locator('.ofm_tabs [role=tab]').first().waitFor()
  // Two rows: the groups on top, that group's pages underneath. Neither row may
  // wrap — the point of the change is that a narrow pane gets two rows, not three.
  const layout = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('.ofm_navgroups, .ofm_tabs')]
    const groups = [...document.querySelectorAll('.ofm_navgroup')]
    return {
      groupCount: groups.length,
      groupText: groups.map(node => node.textContent.trim()),
      rowCount: rows.length,
      // A wrapped row is taller than a single line of buttons plus its padding.
      rowHeights: rows.map(row => Math.round(row.getBoundingClientRect().height)),
      vertical: [...document.querySelectorAll('.ofm_navgroup, .ofm_tab')]
        .filter(node => getComputedStyle(node).writingMode !== 'horizontal-tb')
        .map(node => node.textContent.trim()),
      pagesOfFirstGroup: [...document.querySelectorAll('.ofm_tabs [role=tab]')].map(node => node.textContent.trim()),
    }
  })
  assert.equal(layout.groupCount, 5, `expected five groups, got ${layout.groupCount} (${layout.groupText.join(' | ')})`)
  assert.equal(layout.rowCount, 2)
  assert.deepEqual(layout.vertical, [])
  // One row of buttons inside a 3px-padded track is ~34px; anything much taller
  // means it wrapped.
  for (const height of layout.rowHeights) assert.ok(height <= 44, `a navigation row wrapped: ${height}px tall`)
  for (const label of ['模型', '接入', '用量', '设置', '关于']) {
    assert.ok(layout.groupText.some(text => text.includes(label)), `missing navigation group: ${label}`)
  }
  // The first group is the default, so its pages are the ones on screen.
  for (const label of ['免费模型', 'EAC 模型', '工作台']) {
    assert.ok(layout.pagesOfFirstGroup.some(text => text.includes(label)), `missing page in the first group: ${label}`)
  }
  // The overview does not expose catalog maintenance actions.
  assert.equal(await page.locator('.ofm_catalogactions, .ofm_modeldetails').count(), 0)
  await page.locator('.ofm_catalogentry').click()
  const actions = page.locator('.ofm_catalogactions button')
  assert.deepEqual(await actions.evaluateAll(nodes => nodes.map(n => n.getAttribute('aria-label'))), ['刷新清单', '重新探测可用性'])
  const models = page.locator('.ofm_catalog .ofm_card')
  assert.equal(await models.count(), 2)
  const [first, second] = await models.evaluateAll(nodes => nodes.map(n => n.getBoundingClientRect()))
  assert.ok(first.bottom <= second.top && first.height <= 80)
  // A completed benchmark must not resize the collapsed row or move its actions.
  const row = models.first()
  const geometry = () => row.evaluate(card => [
    card.offsetWidth, card.offsetHeight, card.querySelector('summary').offsetWidth,
    card.querySelector('.ofm_benchicon').offsetLeft,
  ])
  const before = await geometry()
  await row.locator('.ofm_benchicon').click()
  const result = row.locator('[role=status]')
  await result.waitFor({ state: 'attached' })
  assert.deepEqual(await geometry(), before)
  for (let i = 0; i < 2; i++) {
    await row.locator('summary').click()
    await result.waitFor({ state: 'visible' })
    assert.ok(await row.evaluate(card => card.scrollWidth <= card.clientWidth))
    await row.locator('summary').click()
    await result.waitFor({ state: 'hidden' })
    assert.deepEqual(await geometry(), before)
  }
  await page.locator('.ofm_catalog input[type=search]').fill('BETA')
  assert.equal(await models.count(), 1)
  assert.equal(await models.locator('.ofm_cardname').textContent(), 'Beta')
  await page.locator('.ofm_catalogback').click()
  await page.locator('.ofm_catalogentry:focus').waitFor()
  // Every page is reachable: selecting a group lists exactly its pages.
  const reach = []
  for (const index of [0, 1, 2, 3, 4]) {
    await page.locator('.ofm_navgroup').nth(index).click()
    await page.waitForTimeout(120)
    reach.push(await page.locator('.ofm_tabs [role=tab]').allTextContents())
  }
  const all = reach.flat().map(text => text.trim())
  for (const label of ['免费模型', 'EAC 模型', '工作台', '账号渠道', '自定义接口', '渠道扩展', 'API 网关',
    '用量总览', '渠道用量', '请求日志', '通用', '网络与转发', '模型切换', '省 Token', '数据与隐私', '反馈', '插件升级', '推荐项目']) {
    assert.ok(all.some(text => text.includes(label)), `unreachable navigation page: ${label}`)
  }
  assert.equal(new Set(all).size, all.length, `a page appears in two groups: ${all.join(' | ')}`)
  await page.setViewportSize({ width: 390, height: 900 })
  await page.locator('.ofm_navgroup').first().click()
  await page.waitForTimeout(120)
  const mobile = await page.locator('.ofm_nav').evaluate(nav => ({
    rows: [...nav.querySelectorAll('.ofm_navgroups, .ofm_tabs')].map(row => Math.round(row.getBoundingClientRect().height)),
    vertical: [...nav.querySelectorAll('.ofm_navgroup, .ofm_tab')].some(node => getComputedStyle(node).writingMode !== 'horizontal-tb'),
  }))
  assert.deepEqual(mobile.vertical, false)
  for (const height of mobile.rows) assert.ok(height <= 44, `a navigation row wrapped at 390px: ${height}px tall`)
  assert.deepEqual(errors, [])
  console.log(`plugin-nav-layout-ui: ${layout.groupCount} groups over two unwrapped rows at 440 px and 390 px, ${all.length} pages reachable`)
} finally {
  await browser?.close()
  if (server.listening) await new Promise(resolve => server.close(resolve))
}
