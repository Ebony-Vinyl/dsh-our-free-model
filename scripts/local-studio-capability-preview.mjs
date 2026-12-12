/** Renders the four new Local Studio pages in a real browser against a
 * loopback provider that answers every capability shape. */
import fs from 'node:fs'
import path from 'node:path'
import http from 'node:http'
import { createRequire } from 'node:module'
import { setNvidiaAccessReader } from '../src/aggregate.js'

const require = createRequire(import.meta.url)
const MODULES = process.env.OFM_PREVIEW_MODULES ?? 'C:/Users/HUAWEI/.dsh/profiles/desktop/node_modules'
const playwright = require(path.join(MODULES, 'playwright-core'))
const OUT = path.resolve('.verify/local-studio')
fs.mkdirSync(OUT, { recursive: true })

const contentOf = body => body.messages.map(message => typeof message.content === 'string'
  ? message.content : message.content.map(part => part.text ?? '').join(' ')).join('\n')

const upstream = http.createServer(async (request, response) => {
  const chunks = []
  for await (const chunk of request) chunks.push(chunk)
  const body = JSON.parse(Buffer.concat(chunks).toString('utf8'))
  if (request.url.endsWith('/embeddings')) {
    const inputs = Array.isArray(body.input) ? body.input : [body.input]
    response.writeHead(200, { 'content-type': 'application/json' })
    response.end(JSON.stringify({ model: body.model, data: inputs.map((_, index) => ({ index, embedding: new Array(2048).fill(0.25) })) }))
    return
  }
  const prompt = contentOf(body)
  let content
  if (body.model?.includes('content-safety')) content = prompt.includes('harm') ? 'User Safety: unsafe' : 'User Safety: safe'
  else if (prompt.includes('difficulty')) content = JSON.stringify({ score: 0.82, band: 'moderate',
    reasons: ['需要多步归纳证明', '涉及符号推理与边界情况'] })
  else if (prompt.includes('independent answer judge')) content = JSON.stringify({ criteria: [
    { id: 'correctness', score: 0.92, reason: '事实与推导均正确' },
    { id: 'completeness', score: 0.74, reason: '缺少一个边界条件的说明' },
    { id: 'clarity', score: 0.88, reason: '结构清晰，术语一致' }], score: 0.86, verdict: 'pass' })
  else if (prompt.includes('research report section')) content = JSON.stringify({
    summary: '混合检索把词法匹配与语义向量结合，在精确术语与同义改写两类查询上都保持召回 [1]。',
    sections: [{ heading: '为什么结合 BM25 与向量', body: 'BM25 处理稀有词与精确匹配，向量检索覆盖同义与改写，两者融合后整体召回更稳定 [1]。',
      citations: [1] }] })
  else if (body.messages.some(message => Array.isArray(message.content))) content = '图像为单个红色像素，无其他可见内容。'
  else if (prompt.includes('Choose exactly one option')) content = JSON.stringify({ choice: 'allow', confidence: 0.93, reason: 'benign' })
  else content = '混合检索同时保留词法精度与语义召回，因此在两类查询上都优于单一检索。'
  response.writeHead(200, { 'content-type': 'application/json' })
  response.end(JSON.stringify({ model: body.model, usage: { prompt_tokens: 128, completion_tokens: 64, total_tokens: 192 },
    choices: [{ message: { content }, finish_reason: 'stop' }] }))
})
await new Promise(resolve => upstream.listen(0, '127.0.0.1', resolve))
const upstreamUrl = `http://127.0.0.1:${upstream.address().port}/v1`

const dataDir = fs.mkdtempSync(path.join(import.meta.dirname, '.ofm-studio-preview-'))
fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ version: 3,
  aggregate: { enabled: true, providers: { nvidia_nim: { enabled: true, apiKey: 'preview-key', baseUrl: upstreamUrl } } } }))

const { startStandalone } = await import('../packages/standalone/service.mjs')
const service = await startStandalone({ dataDir, port: 0, refresh: false, nativeCandidate: false, logger: { warn() {}, log() {} } })
await service.ready
// Install after startup because the service first registers its real EAC reader.
const releaseNvidiaAccess = setNvidiaAccessReader(() => ({ available: true, mode: 'worker', authorized: true, starred: true, checkedAt: Date.now() }))
process.once('exit', releaseNvidiaAccess)
const token = new URL(service.managementUrl).hash.slice('#login='.length)

const browser = await playwright.chromium.launch({ channel: 'msedge' })
const context = await browser.newContext({ viewport: { width: 1440, height: 1000 }, locale: 'zh-CN' })
const page = await context.newPage()
const dismissDialogs = async () => {
  await page.evaluate(() => document.querySelectorAll('dialog[open]').forEach(dialog => dialog.removeAttribute('open')))
}
const click = async locator => { await dismissDialogs(); await locator.click({ force: true }) }
const problems = []
page.on('pageerror', error => problems.push(`pageerror: ${error.message}`))
page.on('console', message => {
  if (message.type() === 'error' && !message.location().url.endsWith('/favicon.ico')) {
    problems.push(`console: ${message.text().slice(0, 200)} @ ${message.location().url}`)
  }
})
page.on('response', response => {
  if (response.status() >= 400) console.log('  http', response.status(), response.url())
  if (response.url().includes('/api/management')) console.log('  http', response.status(), response.url().replace(service.url, ''))
})

const login = await context.request.post(service.url + '/api/management/session',
  { data: { bootstrapToken: token }, headers: { 'content-type': 'application/json' } })
console.log('login', login.status())
await page.goto(service.url + '/', { waitUntil: 'networkidle' })
for (const label of [/我已阅读并了解|I have read/, /关闭|Close|稍后/]) {
  const button = page.getByRole('button', { name: label }).first()
  if (await button.count() > 0) { await button.click({ force: true }).catch(() => {}); await page.waitForTimeout(500) }
}
await page.evaluate(() => document.querySelectorAll('dialog[open]').forEach(dialog => dialog.close()))
await page.waitForTimeout(300)
await click(page.getByRole('button', { name: /本地工坊/ }).first())
await page.waitForSelector('[data-testid="local-studio"]', { timeout: 30000 })
await page.waitForFunction(() => document.querySelectorAll('.lh-navigation button').length >= 10, { timeout: 20000 })
  .catch(() => console.log('nav did not reach 10 items'))
console.log('probe', JSON.stringify(await page.evaluate(async () => {
  const response = await fetch('/api/management/local-hub/capabilities', { credentials: 'same-origin' })
  const text = await response.text()
  return { status: response.status, body: text.slice(0, 160), cookie: document.cookie.slice(0, 60) }
})))

const navLabels = await page.locator('.lh-navigation button').allInnerTexts()
console.log('nav:', JSON.stringify(navLabels))
const labelFor = id => new RegExp({ router: '智能路由|Routing', review: '任务审查|Review', guard: '安全审查|Safety',
  research: '联网调研|Research', vision: '视觉理解|Vision' }[id])
const pages = ['router', 'review', 'guard', 'research', 'vision']
for (const id of pages) {
  const button = page.locator('.lh-navigation button', { hasText: labelFor(id) })
  if (await button.count() === 0) { problems.push(`missing navigation: ${id}`); continue }
  await click(button.first())
  await page.waitForFunction(pageId => document.querySelector('[data-page]')?.getAttribute('data-page') === pageId, id, { timeout: 20000 })
  await page.waitForTimeout(700)
  await page.screenshot({ path: path.join(OUT, `${id}.png`), fullPage: true })
  const metrics = await page.evaluate(() => {
    const root = document.querySelector('[data-testid="local-studio"]')
    return { overflow: document.documentElement.scrollWidth > document.documentElement.clientWidth + 1,
      chars: root?.innerText.trim().length ?? 0, height: root?.scrollHeight ?? 0 }
  })
  console.log(`${id}: chars=${metrics.chars} height=${metrics.height} hscroll=${metrics.overflow}`)
  if (metrics.chars < 200) problems.push(`${id}: page rendered almost nothing`)
  if (metrics.overflow) problems.push(`${id}: horizontal overflow`)
}

await click(page.locator('.lh-navigation button', { hasText: /智能路由/ }).first())
await page.locator('[data-page="router"] textarea').first().fill('比较 BM25 与向量检索在中文语料上的召回差异，并给出混合检索的实施步骤。')
await click(page.getByRole('button', { name: /生成路由计划|Create routing plan/ }).first())
await page.waitForFunction(() => document.body.innerText.includes('Ultra') || document.body.innerText.includes('候选模型'), { timeout: 40000 })
  .catch(() => problems.push('router: plan never rendered'))
await page.waitForTimeout(500)
await page.screenshot({ path: path.join(OUT, 'router-planned.png'), fullPage: true })
const plannedText = await page.locator('[data-page="router"]').innerText()
console.log('router planned shows candidates:', /候选模型/.test(plannedText), 'shows decision:', /决策解释/.test(plannedText))
if (!/候选模型/.test(plannedText)) problems.push('router: candidates missing after planning')

await click(page.locator('.lh-navigation button', { hasText: /任务审查/ }).first())
await page.waitForTimeout(600)
const reviewText = await page.locator('[data-page="review"]').innerText()
console.log('review shows rubric:', /正确性|完整性|清晰度/.test(reviewText))

await page.setViewportSize({ width: 820, height: 1000 })
await page.waitForTimeout(500)
await page.screenshot({ path: path.join(OUT, 'review-narrow.png'), fullPage: true })

await context.close()
await browser.close()
await service.close()
releaseNvidiaAccess()
process.removeListener('exit', releaseNvidiaAccess)
upstream.closeAllConnections()
upstream.close()
fs.rmSync(dataDir, { recursive: true, force: true })

console.log(problems.length ? `problems:\n- ${problems.join('\n- ')}` : 'no page errors')
process.exit(problems.length ? 1 : 0)
