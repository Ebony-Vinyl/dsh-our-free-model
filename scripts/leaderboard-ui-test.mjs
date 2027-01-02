/**
 * The leaderboard page in a real browser, on both hosts.
 *
 * Each host runs its real local bridge against its own loopback leaderboard, so
 * this covers page → host route → session store → remote. No GitHub account or
 * outside service is involved. Set OFM_UI_SCREENSHOTS to a directory to keep
 * pictures of every state.
 *
 * Run: node scripts/leaderboard-ui-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { SPONSOR_DAY_KEY } from '../src/sponsor.js'
import { loadPlaywright } from './lib/playwright.mjs'

const root = fileURLToPath(new URL('../', import.meta.url))
const chromium = loadPlaywright()?.chromium
const executablePath = [process.env.OFM_BROWSER_PATH, chromium?.executablePath()].find(file => file && fs.existsSync(file))
if (!chromium || !executablePath) {
  console.log('skip leaderboard-ui: playwright or its browser is not installed')
  process.exit(0)
}
const { build } = createRequire(new URL('../packages/standalone/package.json', import.meta.url))('esbuild')

const listen = server => new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server.address().port)))
const day = offset => new Date(Date.UTC(2026, 11, 28 - offset)).toISOString().slice(0, 10)

/** A leaderboard with the documented v2 shape. `user` is whoever approves the next login. */
async function remoteLeaderboard() {
  const remote = { user: { contribute: false, public: false, nickname: null }, poll: 'ok', failing: new Map(), restricted: 0, deleted: [] }
  const sessions = new Map()
  const server = http.createServer(async (req, res) => {
    const send = (status, body) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(body === undefined ? undefined : JSON.stringify(body)) }
    let raw = ''
    for await (const chunk of req) raw += chunk
    const url = new URL(req.url, 'http://remote')
    const route = `${req.method} ${url.pathname.slice('/leaderboard/v1'.length)}`
    if (remote.failing.has(route)) { const [status, code] = remote.failing.get(route); return send(status, { error: { code, message: code } }) }
    if (route === 'POST /auth/device/start') return send(200, { deviceCode: 'private-device-code', userCode: 'WXYZ-4242', verificationUri: 'https://github.com/login/device', expiresIn: 900, interval: 1 })
    if (route === 'POST /auth/device/poll') return send(200, remote.poll === 'ok' ? { status: 'ok', token: login(), user: remote.user } : { status: remote.poll })
    const user = sessions.get(req.headers.authorization)
    if (!user) return send(401, { error: { code: 'UNAUTHORIZED', message: 'Session expired' } })
    if (route === 'PATCH /me') Object.assign(user, JSON.parse(raw))
    if (route === 'PATCH /me' || route === 'GET /me') return send(200, user)
    if (route === 'DELETE /me') remote.deleted.push(user.nickname)
    if (route === 'POST /auth/logout' || route === 'DELETE /me') return send(204)
    remote.restricted += 1
    const generatedAt = '2026-12-28T04:00:00.000Z'
    if (route === 'GET /leaderboard') {
      const names = ['long-nickname-of-24-chars', '夜猫🦉', 'solder', 'night-owl', 'kestrel', 'moss', 'juniper']
      return send(200, { period: url.searchParams.get('period'), kind: 'users', generatedAt, entries: names.map((nickname, index) => ({
        rank: index + 1, nickname: nickname.slice(0, 24), tokens: 48_200_000 / (index + 1) ** 2 | 0, requests: index === 4 ? 0 : index === 5 ? null : 900 - index * 97,
        topModel: index === 5 ? null : ['kimi-k2-thinking-preview', 'glm-5'][index % 2], topChannel: index === 5 ? null : 'eac', trend: [2, -1, 0, null][index % 4],
      })) })
    }
    if (route === 'GET /me/rank') return send(200, { public: true, rank: 4, tokens: 3_012_500, requests: 609, participants: 7 })
    if (route === 'GET /overview') {
      return send(200, { generatedAt, today: { tokens: 81_234_567, publicContributors: 7, anonymousContributors: null },
        trend7d: Array.from({ length: 7 }, (_, index) => ({ day: day(6 - index), tokens: index === 2 ? null : (index + 1) * 9_000_000 })),
        growth30d: Array.from({ length: 30 }, (_, index) => ({ day: day(29 - index), contributors: 3 + (index / 6 | 0), tokens: 1 })),
        modelShare: [{ name: 'kimi-k2-thinking-preview', tokens: 50_000_000, share: .615 }, { name: 'glm-5', tokens: 31_234_567, share: .385 }, { name: 'other-model', tokens: null, share: null }],
        channelShare: [{ name: 'eac', tokens: 81_234_567, share: 1 }], split: { input: 60_000_000, output: 21_234_567 } })
    }
    send(404, { error: { code: 'NOT_FOUND', message: 'Not found' } })
  })
  function login() {
    const token = `session-secret-fixture-${sessions.size + 1}`
    sessions.set(`Bearer ${token}`, remote.user)
    return token
  }
  const port = await listen(server)
  return Object.assign(remote, { endpoint: `http://127.0.0.1:${port}/leaderboard`, close: () => { server.closeAllConnections(); server.close() } })
}

async function desktopHost(remote, dataDir) {
  process.env.OFM_LEADERBOARD_ENDPOINT = remote.endpoint
  process.env.OFM_NO_AGENT_CLIENT_WRITE = '1'
  const { startStandalone } = await import('../packages/standalone/service.mjs')
  const { DISCLAIMER_VERSION } = await import('../src/disclaimer.js')
  fs.writeFileSync(path.join(dataDir, 'settings.json'), JSON.stringify({ combos: [], disclaimerAck: DISCLAIMER_VERSION }))
  const service = await startStandalone({ dataDir, port: 0, refresh: false, logger: { warn() {} } })
  const url = new URL(service.managementUrl)
  url.searchParams.set('page', 'leaderboard')
  return { url: url.href, page: '.lb-page', api: '/api/management/leaderboard', scheme: true, close: () => service.stop?.() ?? service.close?.() }
}

async function pluginHost(remote, dataDir) {
  const { createApiRoutes } = await import('../index.js')
  const { createLeaderboard } = await import('../src/leaderboard/service.mjs')
  const leaderboard = createLeaderboard({ dataDir, endpoint: remote.endpoint })
  const routes = createApiRoutes({ leaderboard, meta: () => ({ version: '0.0.0' }) })
  const react = await build({
    stdin: { contents: "import * as React from 'react';import * as ReactDOM from 'react-dom';import{createRoot}from'react-dom/client';Object.assign(window,{React,ReactDOM,createRoot});", resolveDir: path.join(root, 'packages/standalone') },
    bundle: true, write: false, format: 'iife', minify: true, define: { 'process.env.NODE_ENV': '"production"' },
  })
  const html = `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><style>
:root{--dsw-alias-label-primary:#24262c;--dsw-alias-label-secondary:#666975;--dsw-alias-label-tertiary:#777a86;--dsw-alias-bg-layer-1:#fff;--dsw-alias-bg-layer-2:#f7f8fa;--dsw-alias-bg-layer-3:#eef1f6;--dsw-alias-border-l1:#e5e7ed;--dsw-alias-border-l2:#d5d9e2;--dsw-alias-state-business-primary:#416fe8;--dsw-alias-state-success-primary:#249972;--dsw-alias-state-error-primary:#c03a4e}
@media(prefers-color-scheme:dark){:root{--dsw-alias-label-primary:#ebebee;--dsw-alias-label-secondary:#b5b5be;--dsw-alias-label-tertiary:#a0a0ab;--dsw-alias-bg-layer-1:#1c1c20;--dsw-alias-bg-layer-2:#25252a;--dsw-alias-bg-layer-3:#33333a;--dsw-alias-border-l1:#393940;--dsw-alias-border-l2:#4e4e59;--dsw-alias-state-business-primary:#94b4ff;--dsw-alias-state-error-primary:#ff8a99;color-scheme:dark}}
body{margin:0;padding:16px;background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);font:14px 'PingFang SC','Microsoft YaHei',sans-serif}#root{max-width:1180px;margin:auto}button,input{font-family:inherit}
</style></head><body><div id="root" class="ofm_root"></div><script src="/react.js"></script><script>window.__ModuleLoader__={load:r=>window.plugin=r.factory(name=>name==='react-dom'?ReactDOM:React)}</script><script src="/client.js"></script><script>
const {CSS,DICT,LeaderboardPage}=plugin.__test;document.head.append(Object.assign(document.createElement('style'),{textContent:CSS}));
createRoot(document.getElementById('root')).render(React.createElement(LeaderboardPage,{t:key=>DICT.zh[key]??key}))</script></body></html>`
  const assets = { '/': ['text/html; charset=utf-8', html], '/react.js': ['text/javascript', react.outputFiles[0].text], '/client.js': ['text/javascript', fs.readFileSync(path.join(root, 'client.js'))], '/favicon.ico': ['image/x-icon', ''] }
  const server = http.createServer((req, res) => {
    const asset = assets[req.url]
    if (asset) { res.writeHead(200, { 'content-type': asset[0] }); res.end(asset[1]); return }
    void routes(req, res).catch(() => { if (!res.headersSent) res.writeHead(500); res.end() })
  })
  const port = await listen(server)
  return { url: `http://127.0.0.1:${port}/`, page: '.ofm_lb', api: '/api/our-free-model/leaderboard', close: async () => { server.closeAllConnections(); server.close(); await leaderboard.dispose() } }
}

async function scenario(name, browser, start) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `ofm-leaderboard-${name}-`))
  const remote = await remoteLeaderboard()
  const host = await start(remote, dataDir)
  const context = await browser.newContext({ viewport: { width: 1360, height: 960 }, locale: 'zh-CN', reducedMotion: 'reduce' })
  const step = async (label, run) => { await run(); console.log(`  ok  ${name}: ${label}`) }
  try {
    // The once-a-day sponsor dialog of the desktop shell is not under test.
    await context.addInitScript(key => { const now = new Date(); localStorage.setItem(key, `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`) }, SPONSOR_DAY_KEY)
    const page = await context.newPage()
    page.setDefaultTimeout(15_000)
    const problems = [], bodies = []
    page.on('pageerror', error => problems.push(error.message))
    page.on('response', async response => { if (response.url().includes('/leaderboard/')) bodies.push(await response.text().catch(() => '')) })
    const button = text => page.getByRole('button', { name: text, exact: true })
    const view = value => page.locator(`${host.page}[data-view="${value}"]`).waitFor()
    const shot = async state => {
      if (!process.env.OFM_UI_SCREENSHOTS) return
      fs.mkdirSync(process.env.OFM_UI_SCREENSHOTS, { recursive: true })
      for (const [label, width, colorScheme] of [['light', 1360, 'light'], ['dark', 1360, 'dark'], ['narrow', 390, 'light']]) {
        await page.setViewportSize({ width, height: 960 })
        await page.emulateMedia({ colorScheme })
        if (host.scheme) await page.evaluate(theme => { document.documentElement.dataset.theme = theme }, colorScheme)
        await page.screenshot({ path: path.join(process.env.OFM_UI_SCREENSHOTS, `${name}-${state}-${label}.png`), fullPage: true })
      }
      await page.setViewportSize({ width: 1360, height: 960 })
    }
    /** Nothing sticks out sideways and nothing falls under the 11px floor. */
    const fits = async () => {
      for (const width of [1360, 900, 390]) {
        await page.setViewportSize({ width, height: 960 })
        const found = await page.locator(host.page).evaluate(node => ({
          overflow: document.documentElement.scrollWidth - document.documentElement.clientWidth, sideways: node.scrollWidth - node.clientWidth,
          small: [...node.querySelectorAll('*')].filter(item => [...item.childNodes].some(child => child.nodeType === 3 && child.textContent.trim()) && parseFloat(getComputedStyle(item).fontSize) < 11).map(item => item.className || item.tagName),
        }))
        assert.deepEqual(found, { overflow: 0, sideways: 0, small: [] }, `at ${width}px`)
      }
      await page.setViewportSize({ width: 1360, height: 960 })
    }
    const comeBack = () => page.evaluate(() => { document.dispatchEvent(new Event('visibilitychange')) })
    const dialog = page.getByRole('dialog')
    const nickname = page.getByPlaceholder('例如 night-owl')
    /** Another window of the same host signs out and someone else signs in. */
    const switchLogin = async name => {
      remote.user = { contribute: true, public: true, nickname: name }
      assert.equal(await page.evaluate(async api => {
        const post = route => fetch(api + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' })
        await post('/logout')
        await post('/auth/start')
        return (await (await fetch(`${api}/auth/poll`)).json()).status
      }, host.api), 'ok')
    }
    /** Hold or replace one local answer, then give the route back. */
    const intercept = async (route, handle, run) => {
      const match = url => url.pathname === host.api + route
      await page.route(match, handle)
      try { await run() } finally { await page.unroute(match) }
    }
    const reply = (status, body) => route => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
    const held = () => { let release; const gate = new Promise(done => { release = done }); return { release, handle: async route => { await gate; await route.continue() } } }
    const signIn = async () => { await button('使用 GitHub 登录').click(); await page.getByText('WXYZ-4242').waitFor() }

    await step('signed out: only status is read, the code stays on the page', async () => {
      await page.goto(host.url)
      await view('signed-out')
      await fits()
      await shot('signed-out')
      remote.poll = 'pending'
      await signIn()
      assert.equal(context.pages().length, 1, 'no window opens over the code')
      assert.equal(await page.getByRole('link', { name: '打开 GitHub' }).getAttribute('href'), 'https://github.com/login/device')
      assert.equal(await button('复制登录码').count(), 1)
      await fits()
      await shot('device')
      await button('取消登录').click()
      await button('使用 GitHub 登录').waitFor()
      assert.equal(remote.restricted, 0)
    })

    await step('signed in without taking part: guide only, then one click joins', async () => {
      await signIn()
      remote.poll = 'ok'
      await view('idle')
      assert.equal(remote.restricted, 0)
      await fits()
      await shot('idle')
      await button('开启参与').click()
      await view('active')
      await page.getByText('网关约 30 秒后识别授权').waitFor()
      await page.getByText('你正在匿名参与').waitFor()
    })

    await step('nickname rules count code points, and going public shows the rank', async () => {
      const input = nickname
      const [contribute, publish] = [0, 1].map(index => page.getByRole('switch').nth(index))
      await input.fill('🦉'.repeat(25))
      await page.getByText('昵称最多 24 个字符。').waitFor()
      assert.equal(await publish.isDisabled(), true)
      assert.equal(await contribute.isEnabled(), true, 'an invalid draft never holds up opting out')
      await input.fill('Admin')
      await page.getByText('这个昵称是保留词').waitFor()
      await input.fill('🦉'.repeat(24))
      await publish.click()
      await page.getByText('共 7 人参与排名').waitFor()
      assert.equal(remote.user.nickname, '🦉'.repeat(24))
      await page.getByText('kestrel').waitFor()
      const row = page.locator('tr', { hasText: 'kestrel' })
      assert.match(await row.innerText(), /\b0\b/)
      assert.match(await page.locator('tr', { hasText: 'moss' }).innerText(), /—/)
      await fits()
      await shot('active')
    })

    await step('coming back checks the account before the board is shown again', async () => {
      const status = held()
      await intercept('/status', status.handle, async () => {
        const before = remote.restricted
        await comeBack()
        await page.getByText('kestrel').waitFor({ state: 'detached' })
        assert.equal(await page.getByText('共 7 人参与排名').count(), 0)
        assert.equal(remote.restricted, before, 'nothing restricted is read before the status answers')
        await shot('checking')
        status.release()
        await page.getByText('kestrel').waitFor()
      })
    })

    await step('opting out hides the board before the service answers', async () => {
      const consent = held()
      await intercept('/consent', consent.handle, async () => {
        await page.getByRole('switch').first().click()
        await page.getByText('kestrel').waitFor({ state: 'detached' })
        assert.equal(remote.user.contribute, true)
        consent.release()
        await view('idle')
      })
      await button('开启参与').click()
      await page.getByText('kestrel').waitFor()
    })

    await step('a plain refusal of the host clears every block', async () => {
      await intercept('/top', reply(403, { error: 'forbidden' }), async () => {
        await button('刷新').click()
        await view('unavailable')
        await page.getByText('当前应用没有允许这次请求').waitFor()
        assert.equal(await page.getByText(/kestrel|共 7 人参与排名/).count(), 0)
        await fits()
      })
      await button('重试').click()
      await page.getByText('kestrel').waitFor()
    })

    await step('odd model and channel values show a dash', async () => {
      const odd = [0, 7, '', {}, true]
      const share = name => ({ name, tokens: null, share: name })
      const overview = { generatedAt: null, today: { tokens: 1, publicContributors: null, anonymousContributors: null }, trend7d: [], growth30d: [], modelShare: [null, ...odd.map(share)], channelShare: 0, split: { input: null, output: null } }
      const entries = odd.map((value, index) => ({ rank: index + 1, nickname: `odd-${index}`, tokens: 9, requests: 1, topModel: value, topChannel: value, trend: null }))
      await intercept('/overview', reply(200, overview), () => intercept('/top', reply(200, { period: 'today', kind: 'users', generatedAt: null, entries }), async () => {
        await button('刷新').click()
        const row = page.locator('tr', { hasText: 'odd-4' })
        await row.waitFor()
        assert.equal((await row.innerText()).match(/—/g).length, 3)
        await page.getByText('100%').waitFor({ state: 'detached' })
        await fits()
      }))
    })

    await step('a deletion or draft of one login never reaches the next one', async () => {
      await nickname.fill('left-behind')
      await button('注销账号').click()
      await dialog.waitFor()
      await switchLogin('second-owl')
      await comeBack()
      await dialog.waitFor({ state: 'detached' })
      await page.getByText('排行榜登录已变化').waitFor()
      assert.equal(await nickname.inputValue(), 'second-owl')

      // The page has not noticed the third login yet when the button is pressed.
      await button('注销账号').click()
      await dialog.waitFor()
      await switchLogin('third-owl')
      await button('确认注销并删除').click()
      await dialog.waitFor({ state: 'detached' })
      await page.getByText('没有删除任何数据').waitFor()
      await page.waitForFunction(() => document.querySelector('input[placeholder="例如 night-owl"]')?.value === 'third-owl')
      assert.deepEqual(remote.deleted, [])
      await fits()
      await shot('conflict')
    })

    await step('an expired leaderboard session returns to sign-in and leaves the host alone', async () => {
      remote.failing.set('GET /me', [401, 'UNAUTHORIZED'])
      await button('刷新').click()
      await view('signed-out')
      await page.getByText('排行榜登录已失效').waitFor()
      assert.equal(await page.getByText('kestrel').count(), 0)
      if (host.scheme) {
        assert.equal(await page.locator('#login-terminal').count(), 0)
        assert.equal(await page.evaluate(async () => (await fetch('/api/management/summary')).status), 200, 'the console session survives')
      }
      remote.failing.clear()
      await signIn()
      await view('active')
    })

    await step('deleting asks first, starts on Cancel and only reports a confirmed deletion', async () => {
      await button('注销账号').click()
      await dialog.waitFor()
      await page.waitForFunction(() => document.activeElement?.textContent === '取消')
      await shot('delete')
      await page.keyboard.press('Escape')
      await dialog.waitFor({ state: 'detached' })
      await button('注销账号').click()
      remote.failing.set('DELETE /me', [503, 'UNAVAILABLE'])
      await button('确认注销并删除').click()
      await dialog.getByText('没能确认删除是否完成').waitFor()
      assert.equal(await page.getByText('账号已注销').count(), 0)
      remote.failing.clear()
      for (const answer of [{}, { ok: false }]) {
        await intercept('/delete', reply(200, answer), async () => {
          await button('确认注销并删除').click()
          await dialog.getByText('没能确认删除是否完成').waitFor()
          await page.waitForFunction(label => [...document.querySelectorAll('button')].some(item => item.textContent.trim() === label && !item.disabled), '确认注销并删除')
        })
      }
      assert.deepEqual(remote.deleted, [])

      // The login ends together with the failed deletion. The error must stay.
      remote.failing.set('DELETE /me', [503, 'UNAVAILABLE']).set('GET /me', [401, 'UNAUTHORIZED'])
      await button('确认注销并删除').click()
      await view('signed-out')
      await page.getByRole('alert').getByText('没能确认删除是否完成').waitFor()
      assert.equal(await dialog.count(), 0)
      assert.equal(await page.getByText('账号已注销').count(), 0)
      await fits()
      await shot('delete-unconfirmed')
      remote.failing.clear()

      await signIn()
      await view('active')
      assert.equal(await page.getByText('没能确认删除是否完成').count(), 0)
      await button('注销账号').click()
      await button('确认注销并删除').click()
      await view('signed-out')
      await page.getByText('账号已注销').waitFor()
      assert.deepEqual(remote.deleted, ['third-owl'])
    })
    assert.deepEqual(problems, [])
    assert.doesNotMatch(bodies.join(), /private-device-code|session-secret-fixture|127\.0\.0\.1/)
  } finally {
    await context.close()
    await host.close()
    remote.close()
    fs.rmSync(dataDir, { recursive: true, force: true })
  }
}

const browser = await chromium.launch({ headless: true, executablePath })
let results
try {
  results = await Promise.allSettled([scenario('desktop', browser, desktopHost), scenario('plugin', browser, pluginHost)])
} finally { await browser.close() }
for (const result of results) if (result.status === 'rejected') console.error('FAIL ', result.reason)
if (results.some(result => result.status === 'rejected')) process.exit(1)
console.log('leaderboard-ui: OK')
process.exit(0)
