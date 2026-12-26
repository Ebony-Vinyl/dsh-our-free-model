/** 使用真实构建资源和隔离接口，验证 React 应用的跨页面状态及会话边界。 */
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { once } from 'node:events'
import { createRequire } from 'node:module'
import { createManagement } from '../packages/standalone/management.mjs'
import { buildStats } from '../src/core/stats.js'

const require = createRequire(import.meta.url)
const { chromium } = require(process.env.OFM_PLAYWRIGHT_MODULE ?? 'playwright')
const management = createManagement({ stores: { settings: { get: () => ({ forwardKey: 'isolated' }) } }, info: () => ({}) })
const server = http.createServer((req, res) => { void management.handleRequest(req, res) })
server.listen(0, '127.0.0.1'); await once(server, 'listening')
const baseUrl = `http://127.0.0.1:${server.address().port}`
management.setPort(server.address().port)
const browser = await chromium.launch({ headless: true, executablePath: process.env.OFM_BROWSER_PATH })
const settings = {
  enabled: true, exposeRegionModels: true, streamRecovery: true, standaloneProbe: false,
  defaultMaxTokens: 32768, probeIntervalMinutes: 15,
  hiddenModelIds: [], hideFreeModels: false, hideEacModels: false,
  visibilityPolicy: { mode: 'blocklist', hiddenLanes: [], visibleIds: [] },
}
let loggedIn = false, key = 'ofm-ui-isolated-key', summaryReads = 0, statsReads = 0, disclaimerAcknowledged = false, requestLang = '', modelTestStarted
let damagedChannel = ''
const catalog = () => {
  const policy = settings.visibilityPolicy ?? { mode: 'blocklist', hiddenLanes: [], visibleIds: [] }
  const rows = [
    { id: 'fixture/model', name: '测试模型', channel: 'anonymous', visibilityLane: 'free', availability: 'available' },
    { id: 'kilo/fixture', name: 'Kilo fixture', channel: 'kilo', visibilityLane: 'kilo', availability: 'available' },
    { id: 'combo:kilo', name: 'Kilo combo', channel: 'combo', visibilityLane: 'combo', availability: 'available' },
    { id: 'account:fixture', name: 'Account fixture', channel: 'lobsterai', visibilityLane: 'account', availability: 'available' },
  ]
  return rows.map(model => {
    const hiddenByUser = settings.hiddenModelIds.includes(model.id)
    const hiddenByGroup = settings.hideFreeModels && (model.visibilityLane === 'free' || model.visibilityLane === 'kilo')
    const hiddenByLane = policy.hiddenLanes.includes(model.visibilityLane)
    const hiddenByAllowlist = policy.mode === 'allowlist' && !policy.visibleIds.includes(model.id)
    return {
      ...model, hiddenByUser, hiddenByGroup, hiddenByLane, hiddenByAllowlist,
      hiddenIds: hiddenByUser ? [model.id] : [],
      visibleIds: policy.mode === 'allowlist' && policy.visibleIds.includes(model.id) ? [model.id] : [],
      routable: !(hiddenByUser || hiddenByGroup || hiddenByLane || hiddenByAllowlist),
    }
  })
}
const summary = () => ({ version: 'test', baseUrl, dataDir: 'isolated', networkMode: 'fixture', automaticRefresh: false,
  catalogSyncedAt: 0, settings: { ...settings }, channels: { state: 'ready' }, eacAuth: { local: false },
  catalog: catalog() })
const errors = []
async function verifyEacRosterReplacement(context) {
  const page = await context.newPage()
  page.on('pageerror', error => errors.push(error.message))
  await page.clock.install()
  let modelId = 'eac/previous-model'
  let eacAuth = { available: true, mode: 'worker', authorized: false }
  await page.route('**/api/management/**', async route => {
    const endpoint = new URL(route.request().url()).pathname
    if (endpoint === '/api/management/eac/status') {
      eacAuth = { ...eacAuth, authorized: true, starred: true, local: true, checkedAt: await page.evaluate(() => Date.now()) }
      return route.fulfill({ json: eacAuth })
    }
    if (endpoint === '/api/management/summary') {
      const row = { id: modelId, name: modelId, channel: 'eac', visibilityLane: 'eac', availabilitySource: 'listing', routable: true }
      return route.fulfill({ json: { ...summary(), eacAuth, catalog: eacAuth.authorized ? [row] : [] } })
    }
    if (endpoint === '/api/management/stats') return route.fulfill({ json: buildStats({}, []) })
    if (endpoint === '/api/management/disclaimer') return route.fulfill({ json: { acknowledged: true } })
    if (endpoint === '/api/management/models/test') return route.fulfill({ json: { ok: true, text: 'OK', latencyMs: 1 } })
    return route.fulfill({ json: { ok: true } })
  })
  await page.goto(baseUrl + '/?page=models&models-channel=eac')
  const oldRow = page.locator('[data-model-id="eac/previous-model"]')
  await oldRow.waitFor()
  modelId = 'eac/replacement-model'
  await page.clock.fastForward(30_000)
  const newRow = page.locator('[data-model-id="eac/replacement-model"]')
  await newRow.waitFor({ timeout: 5000 })
  assert.equal(await oldRow.count(), 0)
  assert.equal(await page.getByRole('combobox', { name: '筛选渠道' }).inputValue(), 'eac')
  const sent = page.waitForRequest(request => new URL(request.url()).pathname === '/api/management/models/test')
  await newRow.getByRole('button', { name: '测试模型：replacement-model', exact: true }).click()
  assert.equal((await sent).postDataJSON().model, modelId)
  await page.close()
  console.log('react UI: EAC 后台轮询等量替换模型，保留渠道筛选并按新 ID 调用')
}
try {
  const context = await browser.newContext({ permissions: ['clipboard-read', 'clipboard-write'] })
  const page = await context.newPage()
  page.on('pageerror', error => errors.push(error.message))
  await page.route('**/api/management/**', async route => {
    const request = route.request(), endpoint = new URL(request.url()).pathname.replace('/api/management', '')
    requestLang = request.headers()['x-ofm-lang']
    const body = request.postDataJSON()
    const answer = (value, status = 200) => route.fulfill({ status, json: value })
    if (endpoint === '/session') { loggedIn = body.key === key || body.bootstrapToken === 'test'; return answer(loggedIn ? { ok: true } : { error: '登录令牌无效' }, loggedIn ? 200 : 401) }
    if (!loggedIn) return answer({ error: '管理会话已失效，请重新登录' }, 401)
    if (endpoint === '/summary') { summaryReads++; return answer(summary()) }
    if (endpoint === '/stats') { statsReads++; return answer(buildStats({}, [])) }
    if (endpoint === '/disclaimer') return answer({ acknowledged: disclaimerAcknowledged })
    if (endpoint === '/disclaimer/ack') { disclaimerAcknowledged = true; return answer({ ok: true }) }
    if (endpoint === '/settings') { Object.assign(settings, body); return answer({ settings }) }
    if (endpoint === '/models/test') return new Promise(resolve => {
      modelTestStarted(async () => { await answer({ ok: true, text: 'late synthetic result', latencyMs: 1 }).catch(() => {}); resolve() })
    })
    if (endpoint === '/key') return answer({ key })
    if (endpoint === '/key/rotate') { key = 'ofm-ui-rotated-key'; return answer({ key }) }
    if (endpoint === '/logout') { loggedIn = false; return answer({ ok: true }) }
    if (endpoint === '/eac/status') return answer({ available: true, authorized: false, local: false, login: '' })
    if (endpoint === '/eac/pool') return answer({ inflight: 0, pool: 100, active24h: 0 })
    if (endpoint === '/channels/rpc') {
      if (body.method === damagedChannel) return answer({ ok: true, value: body.method === 'provider.status'
        ? { statuses: { zcode: null } } : { [body.method === 'model.list' ? 'models' : 'accounts']: body.method === 'model.list' ? [null] : {} } })
      const value = body.method === 'provider.status' ? { statuses: Object.fromEntries(body.payload.providers.map(id => [id,
        id === 'zcode' ? { accounts: { total: 1, enabled: 1 }, models: { total: 13, disabled: 0 } } : { accounts: { total: 0, enabled: 0 } },
      ])) }
        : body.method === 'credits.balances' && body.payload.provider === 'zcode' ? { accounts: [{ accountId: 'fixture-zcode', balance: { total: 123000 } }] }
          : body.method === 'account.list' ? { accounts: [{ id: 'fixture-zcode', nickname: '回归账号', enabled: true }] }
            : body.method === 'model.list' ? { models: [{ id: 'fixture-model', name: '回归模型' }] }
        : body.method === 'usage.autoCheckin' ? { autoCheckin: { enabled: false } }
          : body.method === 'usage.tokenLedger' ? { entries: [] } : {}
      return answer({ ok: true, value })
    }
    return answer({ ok: true })
  })
  const nav = async name => { await page.locator('.console-nav-item').filter({ hasText: name }).click() }
  const verifyModelCancel = async (pageName, testLabel, cancelLabel, cancelledLabel) => {
    await nav(pageName); await page.getByTestId('models-ready').waitFor()
    const started = new Promise(resolve => { modelTestStarted = resolve })
    await page.getByRole('button', { name: testLabel, exact: true }).click()
    const release = await started
    try {
      const result = page.locator('.model-test-result')
      const cancel = result.getByRole('button', { name: cancelLabel, exact: true })
      await cancel.waitFor()
      assert.equal(await cancel.innerText(), cancelLabel, 'pending model test must render the translated cancel label')
      const aborted = page.waitForEvent('requestfailed', request => new URL(request.url()).pathname === '/api/management/models/test')
      await cancel.click(); await aborted
      await result.getByText(cancelledLabel, { exact: true }).waitFor()
    } finally { await release() }
    await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    assert.equal(await page.locator('.model-test-result').getAttribute('class'), 'model-test-result model-test-cancelled', 'late model results must not replace cancellation')
  }
  await page.goto(baseUrl)
  await page.locator('#login-key').fill('bad-key')
  await page.getByRole('button', { name: '进入控制台' }).click()
  await page.getByText('登录令牌无效', { exact: true }).waitFor()
  await page.locator('#login-key').fill(key)
  await page.getByRole('button', { name: '进入控制台' }).click()
  await page.getByTestId('overview-ready').waitFor()
  await page.locator('.ofm-disclaimer-dialog').waitFor()
  await page.locator('.ofm-disclaimer-dialog button.primary').click()
  await page.locator('.ofm-disclaimer-dialog').waitFor({ state: 'detached' })
  await page.locator('.ofm-sponsor-dialog').waitFor()
  await page.locator('.ofm-sponsor-close').click()
  await page.locator('.ofm-sponsor-dialog').waitFor({ state: 'hidden' })
  await verifyModelCancel('模型清单', '测试模型：fixture/model', '取消测试', '测试已取消')
  await page.getByTestId('visibility-policy').waitFor()
  page.once('dialog', dialog => dialog.accept())
  await page.locator('.visibility-lane').filter({ hasText: '组合链' }).getByRole('button', { name: '只显示组合链', exact: true }).click()
  await page.waitForFunction(() => document.querySelector('[data-model-id="combo:kilo"] [aria-label^="隐藏模型"]'))
  assert.deepEqual(settings.visibilityPolicy, { mode: 'allowlist', hiddenLanes: [], visibleIds: ['combo:kilo'] })
  await page.locator('[data-model-id="fixture/model"]').getByRole('button', { name: '显示模型：fixture/model', exact: true }).waitFor()
  for (const viewport of [{ width: 1280, height: 900 }, { width: 390, height: 844 }, { width: 320, height: 740 }]) {
    await page.setViewportSize(viewport)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `模型策略在 ${viewport.width}px 不应溢出视口`)
  }
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.getByRole('button', { name: '重置批量规则', exact: true }).click()
  await page.waitForFunction(() => !document.querySelector('[data-model-id="fixture/model"] [aria-label^="显示模型"]'))
  assert.deepEqual(settings.visibilityPolicy, { mode: 'blocklist', hiddenLanes: [], visibleIds: [] })
  await nav('用量统计'); await page.getByTestId('usage-ready').waitFor()
  await nav('服务设置'); await page.getByTestId('settings-ready').waitFor()
  const imageDir = process.env.OFM_UI_SCREENSHOT_DIR
  if (imageDir) fs.mkdirSync(imageDir, { recursive: true })
  const exits = page.locator('.settings-field').filter({ has: page.locator('#setting-laneExits') })
  for (const width of [1280, 390, 320]) {
    await page.setViewportSize({ width, height: 900 })
    if (imageDir) await exits.screenshot({ path: path.join(imageDir, `react-exits-${width}.png`) })
    const [label, input, hint] = await exits.locator('label, textarea, .settings-hint').evaluateAll(
      nodes => nodes.map(node => node.getBoundingClientRect().toJSON()))
    assert.ok(label.bottom <= input.top && input.bottom <= hint.top, `${width}px 出口标签、地址框和提示应依次纵向排列`)
    assert.ok(label.width >= input.width - 1 && hint.width >= input.width - 1, `${width}px 出口标签和提示应各占整行`)
  }
  await page.setViewportSize({ width: 1280, height: 900 })
  assert.ok(await page.locator('.settings-timing').count() >= 4, '设置页必须标注真实生效时机')
  await page.locator('#setting-defaultMaxTokens').fill('8192')
  await page.getByRole('button', { name: '保存设置', exact: true }).click()
  await page.getByText('设置已保存并生效', { exact: true }).waitFor()
  assert.equal(settings.defaultMaxTokens, 8192)
  await nav('概览'); await nav('服务设置')
  assert.equal(await page.locator('#setting-defaultMaxTokens').inputValue(), '8192', '保存后的设置应在切页后保持')
  await nav('API 接入'); await page.getByTestId('connection-ready').waitFor()
  await page.getByRole('button', { name: '查看密钥', exact: true }).click()
  await page.waitForFunction(() => document.getElementById('connection-key').value.length > 0)
  assert.equal(await page.locator('#connection-key').inputValue(), key)
  await page.getByRole('button', { name: '隐藏密钥', exact: true }).click()
  assert.equal(await page.locator('#connection-key').inputValue(), '')
  await page.getByRole('button', { name: '复制地址', exact: true }).click()
  assert.equal(await page.evaluate(() => navigator.clipboard.readText()), `${baseUrl}/v1`)
  page.once('dialog', dialog => dialog.accept())
  await page.getByRole('button', { name: '轮换密钥', exact: true }).click()
  await page.waitForFunction(() => document.getElementById('connection-key').value === 'ofm-ui-rotated-key')
  damagedChannel = 'provider.status'
  await nav('EAC router'); await page.getByLabel('搜索渠道').waitFor()
  await page.locator('.channel-error').getByText('渠道返回的数据格式无效，请重试。', { exact: true }).waitFor()
  damagedChannel = ''
  await page.locator('.channel-error').getByRole('button', { name: '重试', exact: true }).click()
  await page.locator('.channel-error').waitFor({ state: 'detached' })
  const zcode = page.locator('.channel-directory-row').filter({ has: page.getByRole('heading', { name: 'ZCode', exact: true }) })
  const viewport = page.viewportSize()
  await page.setViewportSize({ width: 320, height: 740 })
  await zcode.getByRole('button', { name: '管理', exact: true }).click()
  const zcodeCard = page.locator('.ofm_chan[data-channel="zcode"]')
  const balance = zcodeCard.locator('.ofm_credittotal')
  const showFullBalance = zcodeCard.getByRole('button', { name: '显示完整余额', exact: true })
  for (const amount of ['123K', '123,000']) {
    await balance.getByText(amount, { exact: true }).waitFor()
    const [reading, button] = await Promise.all([balance.boundingBox(), showFullBalance.boundingBox()])
    assert.ok(reading && button && button.x >= reading.x + reading.width - 1
      && Math.abs(reading.y + reading.height / 2 - button.y - button.height / 2) <= 2,
    `#1190: ${amount} 和显示完整余额按钮在窄幅下应保持同行`)
    if (amount === '123K') await showFullBalance.click()
  }
  await page.getByRole('button', { name: '返回全部渠道', exact: true }).click()
  await page.setViewportSize(viewport)
  console.log('react UI: #1190 ZCode 完整余额按钮在窄幅下紧跟数值')
  await zcode.getByRole('button', { name: '管理', exact: true }).click()
  damagedChannel = 'credits.balances'
  await zcodeCard.getByRole('button', { name: '刷新余额', exact: true }).click()
  await zcodeCard.getByRole('alert').filter({ hasText: '渠道返回的数据格式无效' }).waitFor()
  damagedChannel = ''
  await zcodeCard.getByRole('button', { name: '刷新余额', exact: true }).click()
  await zcodeCard.getByRole('alert').waitFor({ state: 'detached' })
  for (const [method, fold, expected] of [['account.list', '账号', '回归账号'], ['model.list', '模型', '回归模型']]) {
    damagedChannel = method
    await zcodeCard.getByRole('button', { name: fold, exact: true }).click()
    await zcodeCard.getByRole('alert').filter({ hasText: '渠道返回的数据格式无效' }).waitFor()
    damagedChannel = ''
    await zcodeCard.getByRole('button', { name: '重试', exact: true }).click()
    await zcodeCard.getByText(expected, { exact: true }).waitFor()
    await zcodeCard.getByRole('alert').waitFor({ state: 'detached' })
  }
  await page.getByRole('button', { name: '返回全部渠道', exact: true }).click()
  console.log('react UI: #1209 损坏渠道状态、余额和账号对象、模型 null 元素均显示错误并可重试恢复')
  await page.getByRole('tab', { name: '请求日志', exact: true }).click()
  // 等待轮询真实执行；刷新不应重置渠道子页。
  const previousReads = statsReads
  await page.waitForFunction(() => true)
  const deadline = Date.now() + 20000
  while (statsReads === previousReads && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 250))
  assert.ok(statsReads > previousReads, '15 秒统计自动轮询应执行')
  assert.equal(await page.getByRole('tab', { name: '请求日志', exact: true }).getAttribute('aria-selected'), 'true', '刷新不得重置渠道子页')
  await nav('EAC 协付渠道'); await page.getByRole('heading', { name: 'EAC 协付渠道', exact: true }).waitFor()
  await nav('API 接入')
  for (const [name, viewport] of [['desktop', { width: 1280, height: 900 }], ['mobile', { width: 390, height: 844 }], ['narrow', { width: 320, height: 740 }]]) {
    await page.setViewportSize(viewport)
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), `${name} 不应溢出视口`)
    if (imageDir) await page.screenshot({ path: path.join(imageDir, `react-connection-${name}.png`), fullPage: true })
  }
  await page.setViewportSize({ width: 1280, height: 900 })
  await page.locator('.console-nav-item').first().click()
  await page.getByTestId('overview-ready').waitFor()
  await page.locator('.lang-toggle').click()
  await page.getByTestId('overview-ready').waitFor()
  assert.equal(await page.evaluate(() => localStorage.getItem('ofm-lang')), 'en')
  assert.equal(requestLang, 'en')
  await page.getByRole('heading', { name: 'Workspace overview', exact: true }).waitFor()
  await verifyModelCancel('Models', 'Test model: fixture/model', 'Cancel test', 'Test cancelled')
  await nav('Service settings'); await page.getByTestId('settings-ready').waitFor()
  await page.getByRole('heading', { name: 'Service settings', exact: true }).waitFor()
  await page.locator('.console-nav-item').first().click()
  await page.getByTestId('overview-ready').waitFor()
  await page.locator('.lang-toggle').click()
  await page.getByTestId('overview-ready').waitFor()
  assert.equal(await page.evaluate(() => localStorage.getItem('ofm-lang')), 'zh')
  assert.equal(requestLang, 'zh')
  await page.getByRole('heading', { name: '工作空间概览', exact: true }).waitFor()
  await page.getByRole('button', { name: '退出管理', exact: true }).click()
  await page.getByTestId('login-screen').waitFor()
  assert.deepEqual(errors, [])
  const { buildSync } = createRequire(new URL('../packages/standalone/package.json', import.meta.url))('esbuild')
  const recoveryBundle = buildSync({
    stdin: { contents: `import { createElement } from 'react'; import { createRoot } from 'react-dom/client'; import { ChannelErrorBoundary } from './components/channel-error-boundary';
      let damaged = true;
      function ChannelContent() { if (damaged) throw new Error('fixture render failure'); return createElement('p', { 'data-testid': 'channel-recovered' }, 'recovered'); }
      window.recoverChannel = () => { damaged = false; };
      createRoot(document.getElementById('boundary-root')).render(createElement(ChannelErrorBoundary, null, createElement(ChannelContent)));`,
      resolveDir: fileURLToPath(new URL('../packages/standalone/frontend/', import.meta.url)), loader: 'tsx' },
    bundle: true, write: false, format: 'iife', platform: 'browser', jsx: 'automatic', define: { 'process.env.NODE_ENV': '"production"' },
  }).outputFiles[0].text
  const recoveryPage = await context.newPage()
  await recoveryPage.setContent('<div id="boundary-root"></div>')
  await recoveryPage.addScriptTag({ content: recoveryBundle })
  await recoveryPage.getByRole('alert').waitFor()
  await recoveryPage.evaluate(() => window.recoverChannel())
  await recoveryPage.getByRole('button', { name: '重试', exact: true }).click()
  await recoveryPage.getByTestId('channel-recovered').waitFor()
  await recoveryPage.getByRole('alert').waitFor({ state: 'detached' })
  await recoveryPage.close()
  console.log('react UI: #1209 实际 React 错误边界在子树抛错后可重试恢复')
  await verifyEacRosterReplacement(context)
  assert.deepEqual(errors, [])
  console.log('react UI: 登录、导航、可见性白名单/车道批量、三种视口、设置生效时机、密钥、轮询、双语与退出通过')
} finally {
  await browser.close(); management.dispose(); server.closeAllConnections(); await new Promise(resolve => server.close(resolve))
}
