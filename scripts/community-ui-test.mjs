/** Exercise the shipped standalone UI with isolated management responses. */
import assert from 'node:assert/strict'
import http from 'node:http'
import { once } from 'node:events'
import { createManagement } from '../packages/standalone/management.mjs'
import { SPONSOR_DAY_KEY } from '../src/sponsor.js'
import { loadChromium, loadPlaywright } from './lib/playwright.mjs'
import { snapshot, verifyCommunity } from './lib/community-ui.mjs'

const executablePath = process.env.OFM_BROWSER_PATH
const chromium = executablePath ? loadPlaywright()?.chromium : loadChromium()
if (!chromium) {
  console.log('skip community-ui: Playwright or its browser is not installed')
  process.exit(0)
}
const management = createManagement({ stores: { settings: { get: () => ({ forwardKey: 'test' }) } }, info: () => ({}) })
const server = http.createServer((req, res) => { void management.handleRequest(req, res) })
server.listen(0, '127.0.0.1')
await once(server, 'listening')
management.setPort(server.address().port)
const baseUrl = 'http://127.0.0.1:' + server.address().port
const fixtures = {
  summary: { version: 'test', baseUrl, catalog: [], settings: { enabled: true, hiddenModelIds: [] }, channels: {}, eacAuth: {} },
  disclaimer: { acknowledged: true },
  feedback: { signedIn: false },
  'workbench/agent-graph': { counts: { running: 3, waiting: 1, failed: 1 } },
}
let browser
try {
  browser = await chromium.launch({ headless: true, executablePath })
  for (const [locale, theme] of [['zh', 'light'], ['en', 'dark']]) {
    const page = await browser.newPage({ permissions: ['clipboard-read', 'clipboard-write'] })
    const errors = []
    page.on('pageerror', error => errors.push(error.message))
    await page.addInitScript(({ locale, theme, key }) => {
      localStorage.setItem('ofm-lang', locale)
      localStorage.setItem('ofm-theme', theme)
      const d = new Date()
      localStorage.setItem(key, [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-'))
    }, { locale, theme, key: SPONSOR_DAY_KEY })
    await page.route('**/api/management/**', route => {
      const key = new URL(route.request().url()).pathname.slice('/api/management/'.length)
      return route.fulfill({ json: fixtures[key] ?? {} })
    })
    await page.goto(baseUrl + '/?page=feedback')
    await page.locator('.fb-gate + .fb-community').waitFor()
    await page.locator('.topbar-agent-badge').waitFor()
    const dialog = page.locator('.community-dialog[open]')
    assert.equal(await dialog.count(), 0)
    for (const width of [1280, 980, 390]) {
      const name = `desktop-${theme}-${width}`
      await page.setViewportSize({ width, height: 800 })
      assert.equal(await page.locator('.community-trigger span').isVisible(), width > 1000)
      assert.ok(await page.locator('.topbar').evaluate(bar => {
        const controls = [...bar.children].filter(node => node.offsetWidth > 0)
        return bar.scrollWidth <= bar.clientWidth && controls.every((node, i) =>
          !i || node.getBoundingClientRect().left >= controls[i - 1].getBoundingClientRect().right)
      }))
      await snapshot(page, name + '-feedback')
      await page.locator('.community-trigger').click()
      await verifyCommunity(page, '.community-dialog[open]', locale, name)
      assert.equal(await dialog.locator('h2').innerText(), locale === 'zh' ? '加入 OFM 交流群' : 'Join OFM Community')
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'hidden' })
    }
    await page.locator('.fb-community').click()
    await dialog.waitFor()
    await page.evaluate(() => {
      Object.defineProperty(navigator, 'clipboard', { value: undefined })
      document.execCommand = () => false
    })
    await dialog.locator('.community-number button').click()
    assert.equal(await page.evaluate(() => String(getSelection())), await dialog.locator('code').innerText())
    assert.match(await dialog.locator('[role=status]').innerText(), /手动复制|manually/)
    await page.keyboard.press('Escape')
    await page.keyboard.press('Meta+k')
    await page.locator('.command-search input').fill('qq')
    await page.keyboard.press('Enter')
    await dialog.waitFor()
    assert.deepEqual(errors, [])
    await page.close()
    console.log(`community-ui: ${locale} ${theme} topbar, agent badge, feedback, palette, clipboard and QR passed`)
  }
} finally {
  await browser?.close()
  server.closeAllConnections()
  server.close()
}
