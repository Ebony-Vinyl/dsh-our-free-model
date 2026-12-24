// Run against both generated clients. All management and EAC replies are
// isolated fixtures; no credentials, upstream inference or real Stars.
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import vm from 'node:vm'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { createManagement } from '../packages/standalone/management.mjs'
import { buildStats } from '../src/core/stats.js'
import { eacModelPreview } from '../src/providers/index.js'

assert.deepEqual(eacModelPreview(), [])
// Even an old host snapshot and a recent grant must not advertise paused rows.
const preview = [{ id: 'eac_models/eac/paused-fixture', kind: 'chat', providerId: 'eac_models', name: 'paused-fixture' }]
const maintenance = 'EAC 模型服务升级中，暂时不可用'
const status = (patch = {}) => ({ available: true, mode: 'worker', authorized: true, starred: false, checkedAt: Date.now(), ...patch })
const uiRequire = createRequire(new URL('../packages/standalone/package.json', import.meta.url))
const React = uiRequire('react'), { renderToStaticMarkup } = uiRequire('react-dom/server')
const client = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8').replace('exports.__test = {', 'exports.__test = { EacPage,')
let plugin
const window = { __ModuleLoader__: { load: module => { plugin = module.factory(uiRequire) } } }
vm.runInNewContext(client, { window, URL, TextEncoder, TextDecoder })
const { EacPage, DICT } = plugin.__test
const data = { catalog: [], settings: {}, eacPreview: preview }
for (const eacAuth of [undefined, status({ authorized: false }), status(), status({ starred: true, unverified: true }),
  status({ starred: true, checkedAt: Date.now() - 60_000 }), status({ starred: true })]) {
  const html = renderToStaticMarkup(React.createElement(EacPage, { t: key => DICT.zh[key] ?? key, data, summary: { data, status: 'ready' },
    eacLogin: { pending: null, notice: '' }, eacAuth }))
  assert.ok(!html.includes(maintenance))
  assert.doesNotMatch(html, /能力清单|paused-fixture|eac_models\//)
}
console.log('DSH EAC page: paused rows stay hidden for every grant state')

const { chromium } = createRequire(import.meta.url)(process.env.OFM_PLAYWRIGHT_MODULE ?? 'playwright')
const browser = await chromium.launch({ headless: true, executablePath: process.env.OFM_BROWSER_EXECUTABLE })
const management = createManagement({ stores: { settings: { get: () => ({ forwardKey: 'isolated' }) } }, info: () => ({}) })
const server = http.createServer((req, res) => { void management.handleRequest(req, res) })
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const baseUrl = 'http://127.0.0.1:' + server.address().port
management.setPort(server.address().port)
const calls = [], errors = []
const capabilities = ['routing.route', 'review.judge', 'safety.classify', 'routing.decide', 'vision.describe', 'rag.hybrid']
const modules = ['router', 'review', 'guard', 'vision', 'retrieval', 'structured']
const settings = { enabled: true, hiddenModelIds: [], visibilityPolicy: { mode: 'blocklist', hiddenLanes: [], visibleIds: [] } }
let auth = { authorized: false }
try {
  const page = await browser.newPage({ locale: 'zh-CN' })
  page.setDefaultTimeout(8000)
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/*', async route => {
    const request = route.request(), url = new URL(request.url())
    if (url.origin !== baseUrl) { errors.push(url.origin); return route.abort() }
    if (!url.pathname.startsWith('/api/management/')) return route.continue()
    const endpoint = url.pathname.slice('/api/management'.length)
    const answer = (value, code = 200) => route.fulfill({ status: code, json: value })
    if (endpoint === '/summary') return answer({ version: 'test', baseUrl, networkMode: 'fixture', dataDir: 'isolated',
      catalogSyncedAt: 0, automaticRefresh: false, settings, channels: { state: 'ready' }, catalog: preview, eacAuth: status(auth ?? {}), eacPreview: preview })
    if (endpoint === '/stats') return answer(buildStats({}, []))
    if (endpoint === '/disclaimer') return answer({ acknowledged: true })
    if (endpoint === '/eac/status') {
      return auth === null ? answer({ error: 'fixture' }, 503) : answer(status(auth))
    }
    if (endpoint === '/local-hub/status') return answer({ schemaVersion: 1, state: 'ready', engines: [], jobs: { active: 0 },
      modules: modules.map(id => ({ id, state: {} })) })
    if (endpoint === '/local-hub/capabilities') return answer({ capabilities: capabilities.map(id => ({ id, state: 'experimental', evidence: { level: 'TESTED' } })) })
    if (endpoint === '/local-hub/jobs') return answer({ jobs: [] })
    if (endpoint === '/local-hub/events') return answer({ error: 'fixture' }, 403)
    if (endpoint.startsWith('/local-hub/')) {
      calls.push({ endpoint, method: request.method(), body: request.postDataJSON() })
      if (endpoint === '/local-hub/router/plan') return answer({ error: 'fixture' }, 503)
      if (endpoint === '/local-hub/structured/validate') return answer({ valid: true, errors: [] })
      return answer({ profiles: [], entries: [], rubrics: [], policies: [], models: [], reports: [], results: [], documents: [], total: 0 })
    }
    return answer({ ok: true })
  })
  await page.goto(baseUrl)
  await page.getByTestId('overview-ready').waitFor()
  await page.locator('.ofm-sponsor-close').click()
  await page.locator('.console-nav-item').filter({ hasText: '模型清单' }).click()
  for (const state of [auth, { starred: true }, { starred: true, unverified: true }, { starred: true, checkedAt: Date.now() - 60_000 }]) {
    auth = state
    await page.reload()
    await page.locator('.console-nav-item').filter({ hasText: '模型清单' }).click()
    await page.getByTestId('models-ready').waitFor()
    assert.ok(!(await page.locator('body').innerText()).includes(maintenance))
    assert.equal(await page.locator('.console-nav-item').filter({ hasText: '模型清单' }).locator('.count-badge').innerText(), '0')
    assert.equal(await page.locator('[data-model-id^="eac_models/"]').count(), 0)
    assert.doesNotMatch(await page.locator('body').innerText(), /paused-fixture/)
  }
  for (const width of [390, 1280]) {
    await page.setViewportSize({ width, height: 850 })
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth))
  }
  console.log('Standalone models: stale catalog ignored without horizontal overflow')
  auth = { starred: true }
  await page.locator('.console-nav-item').filter({ hasText: '本地工坊' }).click()
  await page.locator('.lh-eac-preview').getByText('智能路由').click()
  const gate = page.locator('.lh-eac-gate'), content = page.locator('#lh-content')
  const nav = name => page.locator('.lh-navigation').getByText(name, { exact: true }).click()
  const plan = content.locator('.lh-cap-toolbar button').last()
  await content.locator('textarea').first().fill('local fixture')
  assert.equal(await gate.innerText(), maintenance)
  assert.ok(await plan.isDisabled())
  await nav('联网调研')
  await content.getByText(/当前未接入/).waitFor()
  assert.equal(await gate.locator('a').count(), 0)
  assert.ok(!calls.some(row => row.endpoint.includes('/research/')))
  await nav('任务审查')
  await content.locator('textarea').first().fill('task')
  await content.locator('textarea').last().fill('answer')
  assert.ok(await content.locator('button.lh-cap-full').first().isDisabled())
  await nav('安全审查')
  const decision = content.locator('.lh-guard-decide')
  await decision.locator('textarea').first().fill('choice')
  await decision.locator('textarea').last().fill('A,B')
  assert.ok(await decision.locator('button[type="submit"]').isDisabled())
  await decision.locator('form').evaluate(form => form.requestSubmit())
  await nav('视觉理解')
  await content.locator('input[type="file"]').setInputFiles({ name: 'test.png', mimeType: 'image/png',
    buffer: Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+k1lQAAAAASUVORK5CYII=', 'base64') })
  assert.ok(await content.locator('button.lh-cap-full').isDisabled())
  const writes = () => calls.filter(row => row.method !== 'GET')
  assert.deepEqual(writes(), [])
  console.log('Local Studio: hosted operations stay locked under a fresh grant')
  await nav('知识检索')
  await content.locator('textarea').first().fill('test')
  await content.locator('textarea').last().fill('keyword')
  assert.ok(await content.locator('button.lh-cap-full').isDisabled())
  await content.getByRole('button', { name: '仅本地关键词检索' }).click()
  await nav('表格预测')
  const validated = page.waitForResponse(response => response.url().endsWith('/structured/validate'))
  await content.locator('.lh-actions button').first().click()
  await validated
  await content.getByText(maintenance, { exact: true }).waitFor()
  assert.equal(calls.some(row => row.endpoint === '/local-hub/structured/models'), false)
  assert.ok(await content.locator('.lh-actions button').last().isDisabled())
  assert.deepEqual(writes().map(row => row.endpoint), ['/local-hub/rag/search', '/local-hub/structured/validate'])
  assert.equal(writes()[0].body.vectorWeight, 0)
  assert.deepEqual(errors, [])
  console.log('Local Studio: only local keyword search and validation ran')
} finally {
  await browser.close()
  server.closeAllConnections()
  await new Promise(resolve => server.close(resolve))
  await management.dispose()
}
