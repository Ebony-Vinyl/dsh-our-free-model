/** Actual immutable memory packages, encrypted vault, both owner HTTP routes
 * and the shared browser controller. No external memory/model service is used. */
import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import http from 'node:http'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { createApiRoutes } from '../index.js'
import { createManagement } from '../packages/standalone/management.mjs'
import { createExtensionRuntime } from '../src/extensions.js'
import { createProductionNativeCandidate } from '../src/plugin-platform/production.mjs'
import { prepareCandidateDirectory, openCandidateHost, CANDIDATE_CAPABILITIES } from '../src/plugin-platform/candidate.mjs'
import { createCandidatePagesBridge } from '../src/plugin-platform/candidate-pages.mjs'
import { standaloneSharedUi } from './lib/standalone-shared-ui.mjs'
import { loadPlaywright } from './lib/playwright.mjs'

const require = createRequire(new URL('../packages/standalone/package.json', import.meta.url))
const playwright = loadPlaywright() ?? (() => { try { return require('D:/Cache/npm-global/node_modules/playwright') } catch { return null } })()
const frontend = fileURLToPath(new URL('../packages/standalone/frontend/', import.meta.url))
const quiet = { info() {}, warn() {} }
const packages = ['middleware-nowledge-mem', 'middleware-aelios', 'middleware-respire-memory']
const secret = 'synthetic-memory-page-owner-key-362e13'
let built
async function buildUi() {
  if (built) return built
  const adapter = standaloneSharedUi()
  const result = await require('esbuild').build({ stdin: { resolveDir: frontend, loader: 'tsx', contents: `
    import * as React from 'react'; import {createRoot} from 'react-dom/client'; import {NativeAccounts} from './native'; import '../../../client.js';
    const plugin=window.__pageRecord.factory(name=>name==='react'?React:{}).__test;
    const t=key=>plugin.DICT.zh[key]??key;
    const host={navigate(){},async refresh(){}};
    createRoot(document.getElementById('root')).render(location.search.includes('dsh')?<div className="ofm_root"><plugin.NativeExtensionPagesPanel t={t}/></div>:<NativeAccounts host={host}/>);
  ` }, bundle: true, write: false, outdir: 'memory', format: 'iife', jsx: 'automatic', logLevel: 'silent', plugins: [{ name: 'native-page-shared-ui', setup(build) {
    build.onResolve({ filter: /^ofm-(?:shared-client|shared-styles\.css|provider-list)$/ }, args => ({ path: adapter.resolveId(args.path), namespace: 'shared' }))
    build.onLoad({ filter: /.*/, namespace: 'shared' }, args => ({ contents: adapter.load(args.path), loader: args.path.endsWith('.css') ? 'css' : 'js', resolveDir: frontend }))
  } }] })
  built = { js: result.outputFiles.find(file => file.path.endsWith('.js')).text, css: result.outputFiles.find(file => file.path.endsWith('.css'))?.text ?? '' }
  return built
}

test('native page resource bridge rejects malformed base64 and unsafe mount interpolation', async t => {
  let encoded = Buffer.from('<p>fixture</p>').toString('base64')
  const candidate = { dispatch: async ({ method, params }) => method === 'pages.list' ? [{ packageId: 'fixture-page', kind: 'pages', id: 'settings', descriptor: { entry: 'page/index.html', rpcMethods: ['settings.load'] } }]
    : method === 'pages.open' ? { viewId: 'fixture-view', token: 'private-view-token', expiresAt: Date.now() + 60000, entry: 'page/index.html' }
      : method === 'pages.resource' ? { contentBase64: encoded, mimeType: 'text/html; charset=utf-8' } : { closed: true } }
  const bridge = createCandidatePagesBridge({ candidate }); t.after(() => bridge.dispose())
  const view = await bridge.open({ packageId: 'fixture-page', id: 'settings' })
  const resource = async prefix => {
    let status, body
    const req = { method: 'GET', url: `${prefix}/native/pages/assets/${view.resourceTicket}/page/index.html`, headers: { host: '127.0.0.1:1234' }, socket: {}, once() {}, removeListener() {} }
    const res = { headersSent: false, destroyed: false, once() {}, removeListener() {}, writeHead(value) { status = value; this.headersSent = true }, end(value) { body = value } }
    await bridge.serveResource(req, res, view.resourceTicket, 'page/index.html'); return { status, body }
  }
  assert.equal((await resource('/api/management')).status, 200)
  encoded += '\n'; assert.equal((await resource('/api/management')).status, 400)
  encoded = Buffer.from('<p>fixture</p>').toString('base64'); assert.equal((await resource('/api/unsafe;injected')).status, 403)
  await assert.rejects(bridge.rpc({ viewId: view.viewId, token: view.token, method: 'accounts.list', input: {} }), { code: 'PAGE_RPC_DENIED' })
})

test('DSH and standalone load actual isolated memory pages, save settings and revoke editing capabilities', { timeout: 120000, skip: !playwright && 'Playwright is not installed' }, async t => {
  const ui = await buildUi(), root = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-native-page-product-'))
  let options, extensions, candidate, server, management, browser
  t.after(async () => {
    await browser?.close()
    if (server) await new Promise(resolve => { server.closeAllConnections(); server.close(resolve) })
    await management?.dispose(); await candidate?.close(); await options?.close(); await extensions?.dispose()
    assert.equal(path.dirname(root), path.resolve(os.tmpdir())); fs.rmSync(root, { recursive: true, force: true })
  })
  const directory = path.join(root, 'candidate')
  options = await createProductionNativeCandidate({ dataDir: directory, packageIds: packages, logger: quiet,
    configuration: { 'middleware-aelios': { serverUrl: 'https://aelios.fixture.invalid' }, 'middleware-respire-memory': { generationBaseUrl: 'https://generation.fixture.invalid', generationModel: 'fixture-model' } },
    networkGrants: { 'middleware-aelios': ['https://aelios.fixture.invalid'], 'middleware-respire-memory': ['https://generation.fixture.invalid'] },
  })
  prepareCandidateDirectory(directory, options)
  extensions = createExtensionRuntime({ dataDir: directory, hostVersion: '2.9.1', nativeHost: CANDIDATE_CAPABILITIES, nativeSnapshot: options.snapshot })
  candidate = await openCandidateHost({ directory, options, extensions, ready: extensions.init(), hostVersion: '2.9.1' })
  const dsh = createApiRoutes({ nativeCandidate: candidate })
  management = createManagement({ stores: { settings: { get: () => ({ managementKey: 'synthetic-native-page-management', forwardKey: 'synthetic-native-page-forward' }) } }, nativeCandidate: candidate, info: () => ({ dataDir: root, version: 'fixture' }) })
  const requests = [], opened = [], errors = [], failures = [], consoleErrors = []
  server = http.createServer((req, res) => { void (async () => {
    const url = new URL(req.url, 'http://localhost')
    requests.push({ path: url.pathname, method: req.method, origin: req.headers.origin })
    if (url.pathname === '/fixture.js') { res.writeHead(200, { 'content-type': 'text/javascript' }); return res.end(ui.js) }
    if (url.pathname === '/fixture.css') { res.writeHead(200, { 'content-type': 'text/css' }); return res.end(ui.css) }
    if (url.pathname === '/') { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); return res.end('<!doctype html><html lang="zh"><head><meta charset="utf-8"><link rel="stylesheet" href="/fixture.css"></head><body><div id="root"></div><script>window.__ModuleLoader__={load:record=>window.__pageRecord=record}</script><script src="/fixture.js"></script></body></html>') }
    if (url.pathname.startsWith('/api/our-free-model/')) return dsh(req, res, { principal: { kind: req.headers.cookie?.includes('fixtureOwner=authorized') ? 'owner' : 'guest' }, signal: new AbortController().signal })
    if (await management.handleRequest(req, res)) return
    res.writeHead(404).end()
  })().catch(error => { errors.push(error.message); if (!res.headersSent) res.writeHead(500).end() }) })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve)); management.setPort(server.address().port)
  const origin = `http://127.0.0.1:${server.address().port}`
  const login = await fetch(origin + '/api/management/session', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{"key":"synthetic-native-page-management"}' })
  assert.equal(login.status, 200)
  const cookie = login.headers.get('set-cookie').split(';')[0], equal = cookie.indexOf('=')
  const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
  browser = await playwright.chromium.launch({ headless: true, ...(process.env.OFM_BROWSER_PATH ? { executablePath: process.env.OFM_BROWSER_PATH } : fs.existsSync(edge) ? { executablePath: edge } : {}) })
  const context = await browser.newContext({ locale: 'zh-CN', viewport: { width: 390, height: 844 } })
  await context.addCookies([{ name: 'fixtureOwner', value: 'authorized', url: origin, httpOnly: true, sameSite: 'Strict' }, { name: cookie.slice(0, equal), value: cookie.slice(equal + 1), url: origin, httpOnly: true, sameSite: 'Strict' }])
  await context.addInitScript(() => { window.addEventListener('message', event => { if (event.data?.type === 'ofm:page:connect') { window.__observedPagePort = event.ports[0]; window.__pageConnectData = event.data } }) })
  await context.route('**/*', route => new URL(route.request().url()).origin === origin ? route.continue() : route.abort('blockedbyclient'))
  const page = await context.newPage(); page.setDefaultTimeout(10000); page.on('pageerror', error => errors.push(error.message))
  page.on('console', message => { if (message.type() === 'error') consoleErrors.push(message.text()) })
  page.on('response', response => { if (new URL(response.url()).pathname.endsWith('/native/pages/open') && response.ok()) void response.json().then(value => opened.push(value)); if (!response.ok()) void response.text().then(text => failures.push({ status: response.status(), text: text.slice(0, 200) })) })
  const saved = new Map()
  for (const kind of ['dsh', 'standalone']) {
    await page.goto(origin + (kind === 'dsh' ? '/?dsh' : '/?standalone'))
    const panel = page.getByTestId('native-extension-pages'); await panel.getByRole('button', { name: /middleware-nowledge-mem/ }).waitFor()
    for (const id of packages) {
      await panel.getByRole('button', { name: new RegExp(id) }).click()
      const frame = page.frameLocator('iframe[title="' + id + ' / settings"]')
      await frame.locator('#save').waitFor({ state: 'visible' }); await frame.locator('#save').waitFor({ state: 'attached' })
      await page.waitForFunction(() => document.querySelector('[data-testid="native-extension-pages"] [role="status"]')?.textContent === '隔离设置页已连接。')
      await frame.locator('#save').evaluate(button => { if (button.disabled) throw Error('Page RPC did not load settings') })
      assert.equal(await frame.locator('body').evaluate(() => globalThis.origin), 'null')
      assert.equal(await frame.locator('body').evaluate(() => { try { void parent.document.body; return false } catch { return true } }), true)
      assert.equal(await frame.locator('body').evaluate(() => { try { void document.cookie; return false } catch { return true } }), true)
      const handshake = await frame.locator('body').evaluate(() => window.__pageConnectData)
      assert.deepEqual(handshake, { type: 'ofm:page:connect' })
      const before = requests.filter(row => row.path.endsWith('/native/pages/rpc')).length
      const denied = await frame.locator('body').evaluate(() => new Promise(resolve => { const port = window.__observedPagePort; const receive = event => { if (event.data.id === 'denied-test') { port.removeEventListener('message', receive); resolve(event.data.error) } }; port.addEventListener('message', receive); port.postMessage({ id: 'denied-test', method: 'accounts.list', input: {} }) }))
      assert.equal(denied, 'PAGE_RPC_DENIED'); assert.equal(requests.filter(row => row.path.endsWith('/native/pages/rpc')).length, before)
      const field = id === 'middleware-nowledge-mem' ? 'spaceId' : id === 'middleware-aelios' ? 'identity' : 'project'
      const value = kind + '-saved-settings'
      if (id === 'middleware-aelios') await frame.getByText('Routing and limits', { exact: true }).click()
      await frame.locator(`[name="${field}"]`).fill(value)
      const key = id === 'middleware-respire-memory' ? 'generationKey' : 'apiKey'
      await frame.locator(`[name="${key}"]`).fill(secret + '-' + id)
      const invalid = await frame.locator('form').evaluate(form => [...form.elements].filter(field => field.willValidate && !field.validity.valid).map(field => ({ name: field.name, reason: field.validationMessage })))
      assert.deepEqual(invalid, [])
      await frame.locator('#save').click()
      try { await frame.locator('#status').filter({ hasText: 'Settings saved.' }).waitFor() }
      catch { throw new Error(`${kind}/${id}: ${await frame.locator('#status').textContent()} ${JSON.stringify(failures)} ${JSON.stringify(consoleErrors)}`) }
      assert.equal(await frame.locator(`[name="${key}"]`).inputValue(), '')
      assert.ok(!(await panel.textContent()).includes(secret))
      if (kind === 'dsh' && id === 'middleware-nowledge-mem') {
        await frame.locator('body').evaluate(() => { const form = document.createElement('form'); form.action = location.origin + '/blocked-native-page-form'; form.method = 'POST'; document.body.append(form); form.submit() })
        await page.waitForTimeout(100)
        assert.ok(!requests.some(row => row.path === '/blocked-native-page-form'), 'form-action none must keep allow-forms from becoming a navigation or network capability')
        await frame.locator('#settings').waitFor()
      }
      const current = opened.at(-1), source = await page.locator('iframe').getAttribute('src')
      assert.ok(!source.includes(current.token)); assert.ok(!(await frame.locator('body').evaluate(() => document.documentElement.outerHTML)).includes(current.token))
      saved.set(id, value)
      const closed = page.waitForResponse(response => new URL(response.url()).pathname.endsWith('/native/pages/close'))
      await panel.getByRole('button', { name: '关闭设置页', exact: true }).click(); await page.locator('iframe').waitFor({ state: 'detached' }); assert.equal((await closed).status(), 200)
      const expiredResource = await fetch(origin + source, { headers: { origin: 'null' } }); assert.notEqual(expiredResource.status, 200)
    }
  }
  for (const id of packages) {
    const view = await candidate.dispatch({ packageId: id, method: 'pages.open', params: { id: 'settings' } })
    const value = await candidate.dispatch({ packageId: id, method: 'pages.rpc', params: { viewId: view.viewId, token: view.token, method: 'settings.load', input: {} } })
    const field = id === 'middleware-nowledge-mem' ? 'spaceId' : id === 'middleware-aelios' ? 'identity' : 'project'
    assert.equal(value.options[field], saved.get(id)); assert.equal(value.keyConfigured, true)
    assert.ok(!JSON.stringify(value).includes(secret)); await candidate.dispatch({ packageId: id, method: 'pages.close', params: { viewId: view.viewId, token: view.token } })
  }
  assert.ok(requests.some(row => row.path.endsWith('/page/page.mjs') && row.origin === 'null'))
  assert.equal(extensions.native.stats().workersCreated, 0)
  assert.ok(!fs.readFileSync(path.join(directory, 'native-auth/vault.json'), 'utf8').includes(secret))
  assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
  assert.deepEqual(errors, [])
  // Browser deadline expiry removes the frame, revokes the host view, and asks
  // for an explicit reopen; it never auto-submits an edited form.
  await page.clock.install()
  const panel = page.getByTestId('native-extension-pages')
  await panel.getByRole('button', { name: /middleware-nowledge-mem/ }).click()
  await page.frameLocator('iframe').locator('#save').waitFor()
  await page.clock.fastForward(61000)
  await panel.getByText('本次编辑授权已过期，请重新打开设置页。未保存的内容不会自动提交。', { exact: true }).waitFor()
  assert.equal(await page.locator('iframe').count(), 0)
})
