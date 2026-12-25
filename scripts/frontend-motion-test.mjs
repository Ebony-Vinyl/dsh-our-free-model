/**
 * 前端动效回归：反馈不能丢，装饰不能一直占用显卡，用户关掉动效后必须真的停。
 *
 * 静态断言总是运行；浏览器断言需要 Playwright Chromium，缺少时跳过（离线 CI 不装）。
 * Run: node scripts/frontend-motion-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { createManagement } from '../packages/standalone/management.mjs'
import { buildStats } from '../src/core/stats.js'
import { loadChromium } from './lib/playwright.mjs'

const read = path => fs.readFileSync(new URL(`../${path}`, import.meta.url), 'utf8')
let checks = 0
const check = async (name, run) => { await run(); checks += 1; console.log(`ok   ${name}`) }

/** 展开成 { selector, body, media }，够用即可：两份样式都没有嵌套规则。 */
function rulesOf(css) {
  const rules = []
  const walk = (text, media) => {
    let at = 0
    while (at < text.length) {
      const open = text.indexOf('{', at)
      if (open < 0) return
      let depth = 1, end = open + 1
      for (; end < text.length && depth; end += 1) depth += text[end] === '{' ? 1 : text[end] === '}' ? -1 : 0
      const head = text.slice(at, open).split(';').at(-1).trim(), body = text.slice(open + 1, end - 1)
      if (/^@(media|supports|container|layer)/.test(head)) walk(body, `${media} ${head}`.trim())
      else rules.push({ selector: head, body, media })
      at = end
    }
  }
  walk(css.replace(/\/\*[\s\S]*?\*\//g, ''), '')
  return rules
}
const pluginSource = read('client/src/20-styles.js')
const plugin = rulesOf(pluginSource.slice(pluginSource.indexOf('const CSS = `') + 13, pluginSource.lastIndexOf('`')))
const consoleRules = rulesOf(['motion', 'shell', 'overview'].map(name => read(`packages/standalone/frontend/system/${name}.css`)).join('\n'))
const milliseconds = text => [...text.matchAll(/(?<![\w-])(\d*\.?\d+)(ms|s)\b/g)].map(([, value, unit]) => Number(value) * (unit === 's' ? 1000 : 1))

await check('busy plugin buttons keep their label and a spinner no sheen rule can erase', () => {
  const busy = plugin.filter(rule => rule.selector.includes('.ofm_btn[aria-busy="true"]'))
  assert.ok(busy.length > 0)
  assert.deepEqual(busy.filter(rule => /(^|;)\s*color:\s*transparent/.test(rule.body)).map(rule => rule.selector), [], 'the label must stay readable')
  assert.ok(busy.some(rule => rule.selector.endsWith('::before') && /content:""/.test(rule.body) && /animation:ofm-btn-spin/.test(rule.body)))
  assert.deepEqual(plugin.filter(rule => /\.ofm_btn[^,{]*::before/.test(rule.selector) && /content:none/.test(rule.body)), [])
})

await check('effects-off keeps short interaction feedback behind the motion preference and quality gates', () => {
  const feedback = plugin.filter(rule => rule.selector.includes('[data-ofm-effects="off"]') && /transition:(?!none)/.test(rule.body))
  for (const part of ['button', '.ofm_switch i', '.ofm_groupglider', '.ofm_tabs']) {
    assert.ok(feedback.some(rule => rule.selector.includes(part)), `${part} has no feedback while effects are off`)
  }
  for (const rule of feedback) {
    assert.match(rule.media, /prefers-reduced-motion:no-preference/, rule.selector)
    for (const selector of rule.selector.split(/,\s*(?=:root)/)) assert.match(selector, /^:root:not\(\[data-ofm-quality="low"\]\)/)
    assert.ok(Math.max(...milliseconds(rule.body)) <= 200, `${rule.selector} is slower than 200ms`)
  }
  const loops = plugin.filter(rule => rule.selector.includes('[data-ofm-effects="off"]') && /infinite/.test(rule.body))
  assert.ok(loops.length > 0 && loops.every(rule => /aria-busy|ofm_prog/.test(rule.selector)), 'only loading indicators may loop while effects are off')
})

await check('the console backdrop is static and the switch has no entrance animation', () => {
  assert.deepEqual(consoleRules.filter(rule => /m-aurora|m-grid|m-grain/.test(rule.selector) && /animation/.test(rule.body)).map(rule => rule.selector), [])
  assert.doesNotMatch(read('packages/standalone/frontend/motion/field.tsx'), /'scan'/)
  assert.deepEqual(consoleRules.filter(rule => /\.ui-switch/.test(rule.selector) && /animation/.test(rule.body)).map(rule => rule.selector), [])
})

await check('the theme reveal is brief and follows the in-app motion switch', () => {
  const reveal = consoleRules.find(rule => rule.selector.includes('::view-transition-new(root)') && rule.body.includes('theme-reveal-in'))
  assert.ok(Math.max(...milliseconds(reveal.body)) <= 300)
  const shell = read('packages/standalone/frontend/components/shell.tsx')
  assert.match(shell, /startViewTransition !== 'function' \|\| !motionAllowed\(\)/)
})

await check('turning console motion off also reaches the shared plugin styles', () => {
  const gate = consoleRules.find(rule => /^\[data-motion="off"\] \*/.test(rule.selector))
  for (const suffix of ['*', '*::before', '*::after']) {
    assert.ok(gate.selector.includes(`[data-motion="off"] .ofm_root.ofm_root.ofm_root ${suffix}`))
  }
})

const chromium = loadChromium()
if (!chromium) {
  console.log(`ok   frontend-motion: ${checks} checks, browser checks skipped without Playwright Chromium`)
  process.exit(0)
}

const management = createManagement({ stores: { settings: { get: () => ({ forwardKey: 'isolated' }) } }, info: () => ({}) })
const server = http.createServer((request, response) => { void management.handleRequest(request, response) })
server.listen(0, '127.0.0.1'); await once(server, 'listening')
const origin = `http://127.0.0.1:${server.address().port}`
management.setPort(server.address().port)
const settings = { enabled: true, defaultMaxTokens: 32768, probeIntervalMinutes: 15, hiddenModelIds: [], visibilityPolicy: { mode: 'blocklist', hiddenLanes: [], visibleIds: [] } }
const summary = { version: 'test', baseUrl: origin, dataDir: 'isolated', networkMode: 'live', automaticRefresh: false, catalogSyncedAt: 0, settings, channels: { state: 'ready' }, eacAuth: { local: false }, catalog: [] }
const answers = { '/summary': summary, '/stats': buildStats({}, []), '/disclaimer': { acknowledged: true } }

const browser = await chromium.launch({ headless: true })
const open = async ({ motion = 'on', page: start = 'overview', slow = 0, ...options } = {}) => {
  const context = await browser.newContext({ viewport: { width: 1440, height: 900 }, locale: 'zh-CN', ...options })
  // 画质按硬件评估，低配 CI 机器会关掉动效；这里固定成标准档，断言才稳定。
  await context.addInitScript(value => {
    localStorage.setItem('ofm-motion', value); localStorage.setItem('ofm-lang', 'zh')
    Object.defineProperty(navigator, 'hardwareConcurrency', { get: () => 4 })
    Object.defineProperty(navigator, 'deviceMemory', { get: () => 4 })
  }, motion)
  const page = await context.newPage()
  await page.route('**/api/management/**', route => {
    const endpoint = new URL(route.request().url()).pathname.replace('/api/management', '')
    return route.fulfill({ json: answers[endpoint] ?? { ok: true } })
  })
  if (slow) await page.route(/\/assets\/guide-[\w-]+\.js/, async route => { await new Promise(resolve => setTimeout(resolve, slow)); await route.continue() })
  await page.goto(`${origin}/?page=${start}`)
  await page.locator('#app').waitFor()
  await page.evaluate(() => document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close()))
  return page
}
/** 点击导航后逐帧记录：是否出现过转圈、标题何时出现。 */
const visit = (page, label, stage) => page.evaluate(async ([label, stage]) => {
  const started = performance.now()
  ;[...document.querySelectorAll('.console-nav-item')].find(item => item.textContent.includes(label)).click()
  let spinner = false
  while (performance.now() - started < 5000) {
    await new Promise(requestAnimationFrame)
    const node = document.querySelector(`[data-page-stage="${stage}"]:not([hidden])`)
    if (node?.querySelector('.page-loading')) spinner = true
    else if (node?.querySelector('h1')) return { spinner, elapsed: performance.now() - started }
  }
  return { spinner, elapsed: Infinity }
}, [label, stage])

try {
  await check('a first visit skips the loading placeholder once the page code is here', async () => {
    const page = await open()
    const { spinner, elapsed } = await visit(page, '任务选模', 'guide')
    assert.equal(spinner, false, 'the spinner must not flash for a page that is already loaded')
    assert.ok(elapsed < 280, `React held the placeholder back: ${Math.round(elapsed)}ms`)
    await page.context().close()
  })

  await check('a slow first visit still shows that the page is loading', async () => {
    const page = await open({ slow: 700 })
    const { spinner, elapsed } = await visit(page, '任务选模', 'guide')
    assert.equal(spinner, true)
    assert.ok(Number.isFinite(elapsed))
    await page.context().close()
  })

  await check('the latest navigation wins while an earlier page is still loading', async () => {
    const page = await open({ slow: 400 })
    await page.evaluate(() => {
      const click = label => [...document.querySelectorAll('.console-nav-item')].find(item => item.textContent.includes(label)).click()
      click('任务选模'); click('模型清单')
    })
    await page.waitForTimeout(700)
    assert.equal(await page.locator('.console-nav-item.selected').getAttribute('aria-current'), 'page')
    assert.match(await page.locator('.console-nav-item.selected').innerText(), /模型清单/)
    assert.equal(new URL(page.url()).searchParams.get('page'), 'models')
    await page.context().close()
  })

  await check('hovering another item leaves the current page highlighted', async () => {
    const page = await open()
    await page.locator('.console-nav-item', { hasText: '模型清单' }).hover()
    await page.waitForTimeout(400)
    const gap = await page.evaluate(() => Math.abs(document.querySelector('.console-nav-glider').getBoundingClientRect().y
      - document.querySelector('.console-nav-item.selected').getBoundingClientRect().y))
    assert.ok(gap < 1, `the highlight left the current page by ${gap}px`)
    await page.context().close()
  })

  await check('a click during the theme reveal reaches its target, and both opt-outs skip the reveal', async () => {
    for (const [options, expected] of [[{}, 1], [{ motion: 'off' }, 0], [{ reducedMotion: 'reduce' }, 0]]) {
      const page = await open(options)
      await page.evaluate(() => {
        window.reveals = 0
        const start = document.startViewTransition.bind(document)
        document.startViewTransition = callback => { window.reveals += 1; return start(callback) }
      })
      const target = await page.locator('.console-nav-item', { hasText: '模型清单' }).boundingBox()
      const before = await page.evaluate(() => document.documentElement.dataset.theme)
      await page.evaluate(() => document.querySelector('.theme-toggle').click())
      await page.waitForTimeout(60)
      await page.mouse.click(target.x + 30, target.y + 15)
      await page.locator('.console-nav-item.selected', { hasText: '模型清单' }).waitFor({ timeout: 2000 })
      assert.equal(await page.evaluate(() => window.reveals), expected)
      assert.notEqual(await page.evaluate(() => document.documentElement.dataset.theme), before)
      await page.context().close()
    }
  })
} finally {
  await browser.close()
  server.close()
  server.closeAllConnections()
}
console.log(`ok   frontend-motion: ${checks} checks`)
