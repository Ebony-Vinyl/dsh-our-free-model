/** Shared DSH/standalone UI mechanisms only. No official binary or executable is fetched. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import test from 'node:test'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { standaloneSharedUi } from './lib/standalone-shared-ui.mjs'
import { loadPlaywright } from './lib/playwright.mjs'

const require = createRequire(new URL('../packages/standalone/package.json', import.meta.url))
const playwright = loadPlaywright() ?? (() => { try { return require('D:/Cache/npm-global/node_modules/playwright') } catch { return null } })()
const frontend = fileURLToPath(new URL('../packages/standalone/frontend/', import.meta.url))
const official = 'https://github.com/yetone/magpie-releases'
let compiled
async function bundle() {
  if (compiled) return compiled
  const adapter = standaloneSharedUi()
  const result = await require('esbuild').build({ stdin: { resolveDir: frontend, loader: 'tsx', contents: `
    import * as React from 'react'; import {createRoot} from 'react-dom/client'; import {Workspace} from './workspace';
    import '../../../client.js';
    const plugin=window.__optionalRecord.factory(name=>name==='react'?React:{}).__test;
    const t=key=>plugin.DICT.zh[key]??key;
    const dsh=new URL(location.href).searchParams.has('dsh');
    createRoot(document.getElementById('root')).render(dsh?React.createElement(plugin.OptionalWorkbenchPanel,{t}):<Workspace active/>);
  ` }, bundle: true, write: false, outdir: 'memory', format: 'iife', jsx: 'automatic', logLevel: 'silent',
    plugins: [{ name: 'shared-ui-fixture', setup(build) {
      build.onResolve({ filter: /^ofm-(?:shared-client|shared-styles\.css|provider-list)$/ }, args => ({ path: adapter.resolveId(args.path), namespace: 'shared' }))
      build.onLoad({ filter: /.*/, namespace: 'shared' }, args => ({ contents: adapter.load(args.path), loader: args.path.endsWith('.css') ? 'css' : 'js', resolveDir: frontend }))
    } }],
  })
  compiled = { js: result.outputFiles.find(file => file.path.endsWith('.js')).text, css: result.outputFiles.find(file => file.path.endsWith('.css'))?.text ?? '' }
  return compiled
}
const launch = () => {
  const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
  return playwright.chromium.launch({ headless: true, ...(process.env.OFM_BROWSER_PATH ? { executablePath: process.env.OFM_BROWSER_PATH } : fs.existsSync(edge) ? { executablePath: edge } : {}) })
}
const planFor = index => ({ format: 'ofm-magpie-plan/1', repository: official, tag: `v1.2.${index}`, platform: 'win32-x64', planId: String(index).repeat(64),
  asset: { name: 'magpie-cli-windows-amd64.exe', size: 1024, sha256: 'a'.repeat(64) }, checksum: { size: 128 }, signature: { size: 96 } })
const versionFor = (plan, trusted) => ({ id: plan.planId, version: plan.tag, platform: plan.platform, size: plan.asset.size, bytesReady: true, readiness: 'READY_BYTES_ONLY', signature: trusted ? { state: 'VERIFIED' } : { state: 'NOT_READY', reason: 'MAGPIE_SIGNATURE_TRUST_MISSING' } })

test('standalone shares explicit optional lifecycle, cancellation, trust gates and version maintenance', { timeout: 60000, skip: !playwright && 'Playwright is not installed' }, async () => {
  const { js, css } = await bundle()
  let browser, releaseDownload
  const requests = [], errors = []
  let checked = 0, downloaded = 0, trust = false
  const value = { status: { state: 'uninstalled', installed: 0, active: null, previous: null, enabled: false, ready: false, progress: null, error: null }, versions: [], readiness: { state: 'NOT_READY', bytesReady: false, processRunnable: false, reason: 'MAGPIE_NOT_INSTALLED' } }
  const snap = extra => structuredClone({ ...value, ...extra })
  const notRunning = () => {
    value.status.ready = false; value.status.enabled = false; value.status.progress = null
    value.status.installed = value.versions.length; value.status.state = value.versions.length ? 'installed' : 'uninstalled'
    value.readiness = value.versions.length ? { state: 'READY_BYTES_ONLY', bytesReady: true, processRunnable: trust, reason: trust ? 'MAGPIE_DISABLED' : 'MAGPIE_SIGNATURE_TRUST_MISSING' } : { state: 'NOT_READY', bytesReady: false, processRunnable: false, reason: 'MAGPIE_NOT_INSTALLED' }
  }
  try {
    browser = await launch()
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } }); page.setDefaultTimeout(8000)
    page.on('pageerror', error => errors.push(error.message))
    await page.route('http://127.0.0.1:41987/**', async route => {
      const request = route.request(), url = new URL(request.url())
      if (!url.pathname.startsWith('/api/')) return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html><meta charset="utf-8"><style>html{font-family:system-ui;--dsw-alias-label-primary:#202020;--dsw-alias-label-secondary:#555;--dsw-alias-bg-layer-1:#fff;--dsw-alias-bg-layer-2:#f6f6f6;--dsw-alias-border-l1:#ddd;--dsw-alias-border-l2:#ccc;--dsw-alias-state-business-primary:#255bcc}body{margin:12px}${css}</style><div id="root"></div><script>window.__ModuleLoader__={load:record=>window.__optionalRecord=record}</script><script>${js.replaceAll('</script', '<\\/script')}</script>` })
      requests.push({ path: url.pathname, method: request.method(), body: request.postDataJSON() })
      const reply = (body, status = 200) => route.fulfill({ status, contentType: 'application/json', body: JSON.stringify(body) })
      if (url.pathname === '/api/management/engine/ui/') return route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Inert workbench fixture</title><p>Owned workbench UI fixture</p>' })
      if (url.pathname === '/api/management/engine/refresh') return reply({ refreshed: true })
      if (url.pathname === '/api/management/engine/optional' && request.method() === 'GET') return reply(snap())
      const action = url.pathname.slice('/api/management/engine/optional/'.length), input = request.postDataJSON()
      if (action === 'check') { assert.deepEqual(input, { action: 'download' }); checked++; return reply(snap({ plan: planFor(checked) })) }
      if (action === 'download' || action === 'retry') {
        assert.deepEqual(input, { action: 'download', planId: planFor(checked).planId })
        downloaded++
        if (downloaded === 1) {
          value.status.state = 'downloading'; value.status.progress = { downloaded: 512, total: 1024, fraction: 0.5 }
          await new Promise(resolve => { releaseDownload = resolve })
          return reply({ error: 'MAGPIE_CANCELLED' }, 409)
        }
        trust = checked > 1
        value.versions.push(versionFor(planFor(checked), trust)); notRunning()
        return reply(snap())
      }
      if (action === 'cancel') { assert.deepEqual(input, {}); value.status.state = 'cancelled'; value.status.error = 'MAGPIE_CANCELLED'; releaseDownload?.(); return reply(snap({ result: { cancelled: true } })) }
      if (action === 'enable' || action === 'rollback') {
        assert.equal(Object.keys(input).join(','), 'version')
        assert.ok(value.versions.some(version => version.id === input.version))
        value.status.previous = value.status.active; value.status.active = input.version
        value.status.state = 'ready'; value.status.ready = true; value.status.enabled = true
        value.readiness = { state: 'READY', bytesReady: true, processRunnable: true, processConnected: true }
        return reply(snap())
      }
      if (action === 'disable') { assert.deepEqual(input, {}); notRunning(); return reply(snap()) }
      if (action === 'remove') {
        assert.equal(typeof input.purgeData, 'boolean')
        value.versions = value.versions.filter(version => version.id !== input.version); notRunning()
        return reply(snap({ result: { removed: true, dataRetained: !input.purgeData } }))
      }
      throw new Error('Unexpected optional UI route: ' + request.method() + ' ' + url.pathname)
    })
    await page.goto('http://127.0.0.1:41987/')
    await page.getByText('尚未安装工作台。', { exact: true }).waitFor()
    assert.ok(requests.length >= 1); assert.ok(requests.every(request => request.method === 'GET'))
    assert.equal(await page.locator('iframe').count(), 0)
    await page.getByRole('button', { name: '检查官方稳定版', exact: true }).click()
    const plan = page.getByRole('region', { name: '下载计划', exact: true })
    await plan.getByText('计划下载大小: 1.2 KiB', { exact: true }).waitFor()
    assert.match(await plan.textContent(), /当前尚未验证/)
    assert.equal(downloaded, 0)
    await plan.getByRole('button', { name: '确认下载', exact: true }).click()
    await page.getByRole('progressbar', { name: '已下载', exact: true }).waitFor()
    assert.equal(await page.getByRole('progressbar').getAttribute('value'), '0.5')
    await page.getByRole('button', { name: '取消当前操作', exact: true }).click()
    await page.getByRole('button', { name: '重试此下载', exact: true }).waitFor()
    await page.getByRole('button', { name: '重试此下载', exact: true }).click()
    const first = page.getByRole('article', { name: 'v1.2.1', exact: true })
    await first.waitFor(); assert.equal(await first.getByRole('button', { name: '启动此版本' }).isDisabled(), true)
    assert.equal(await page.locator('iframe').count(), 0)
    await first.getByText('缺少工作台签名校验所需的公钥。请更新 OFM 或联系维护者。', { exact: true }).waitFor()
    assert.ok(!(await page.locator('#root').textContent()).includes('MAGPIE_SIGNATURE_TRUST_MISSING'))
    await first.getByRole('button', { name: '删除版本', exact: true }).click()
    assert.equal(await first.getByRole('checkbox').isChecked(), false)
    await first.getByRole('button', { name: '确认删除版本', exact: true }).click()
    await first.waitFor({ state: 'detached' })
    assert.deepEqual(requests.find(request => request.path.endsWith('/remove')).body, { version: planFor(1).planId, purgeData: false })
    const install = async index => {
      if (await page.locator('details.ofm_optionalmanage:not([open])').count()) await page.locator('details.ofm_optionalmanage > summary').click()
      await page.getByRole('button', { name: '检查官方稳定版', exact: true }).click()
      await page.getByRole('button', { name: '确认下载', exact: true }).click()
      const version = page.getByRole('article', { name: `v1.2.${index}`, exact: true })
      await version.waitFor()
      await version.getByRole('button', { name: '启动此版本', exact: true }).click()
      await page.locator('iframe.ofm_engineframe').waitFor()
      return version
    }
    await install(2)
    const refreshed = page.waitForRequest(request => new URL(request.url()).pathname === '/api/management/engine/refresh')
    await page.frameLocator('iframe').locator('body').evaluate(() => window.parent.postMessage({ type: 'ofm:engine-changed' }, window.location.origin))
    await refreshed
    await page.locator('iframe').evaluate(frame => { frame.dataset.fixtureIdentity = 'retained' })
    await page.getByRole('button', { name: '展开工作台', exact: true }).click()
    assert.equal(await page.locator('iframe').getAttribute('data-fixture-identity'), 'retained')
    await page.getByRole('button', { name: '收起工作台', exact: true }).click()
    await install(3)
    await page.locator('details.ofm_optionalmanage > summary').click()
    await page.getByRole('article', { name: 'v1.2.2', exact: true }).getByRole('button', { name: '回滚到此版本', exact: true }).click()
    await page.locator('iframe.ofm_engineframe').waitFor()
    await page.locator('details.ofm_optionalmanage > summary').click()
    await page.getByRole('button', { name: '停用工作台', exact: true }).click()
    await page.locator('iframe').waitFor({ state: 'detached' })
    const third = page.getByRole('article', { name: 'v1.2.3', exact: true })
    await third.getByRole('button', { name: '删除版本', exact: true }).click()
    await third.getByRole('checkbox').check()
    await third.getByRole('button', { name: '确认删除版本', exact: true }).click()
    await third.waitFor({ state: 'detached' })
    assert.deepEqual(requests.filter(request => request.path.endsWith('/remove')).at(-1).body, { version: planFor(3).planId, purgeData: true })
    assert.ok(requests.some(request => request.path.endsWith('/cancel')))
    assert.ok(requests.some(request => request.path.endsWith('/rollback')))
    assert.ok(requests.every(request => !request.path.endsWith('/engine/start')))
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true)
    assert.deepEqual(errors, [])
    if (process.env.OFM_OPTIONAL_UI_SCREENSHOT) await page.screenshot({ path: path.resolve(process.env.OFM_OPTIONAL_UI_SCREENSHOT), fullPage: true })
  } finally { releaseDownload?.(); await browser?.close() }
})

test('DSH missing optional API stays local, reports update and never starts legacy workbench', { timeout: 20000, skip: !playwright && 'Playwright is not installed' }, async () => {
  const { js, css } = await bundle(); let browser
  const requests = []
  try {
    browser = await launch()
    const page = await browser.newPage(); page.setDefaultTimeout(6000)
    await page.route('http://127.0.0.1:41988/**', route => {
      const request = route.request(), url = new URL(request.url())
      if (url.pathname.startsWith('/api/')) { requests.push({ path: url.pathname, method: request.method() }); return route.fulfill({ status: 404, contentType: 'application/json', body: '{"error":"HTTP 404"}' }) }
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html><meta charset="utf-8"><style>${css}</style><div id="root" class="ofm_root"></div><script>window.__ModuleLoader__={load:record=>window.__optionalRecord=record}</script><script>${js.replaceAll('</script', '<\\/script')}</script>` })
    })
    await page.goto('http://127.0.0.1:41988/?dsh')
    await page.getByRole('alert').filter({ hasText: '当前宿主尚未提供可选工作台接口，请更新 OFM 后重试。' }).waitFor()
    assert.deepEqual(requests, [{ path: '/api/our-free-model/engine/optional', method: 'GET' }])
    assert.equal(await page.getByRole('button', { name: '检查官方稳定版', exact: true }).isDisabled(), true)
    assert.equal(await page.locator('iframe').count(), 0)
  } finally { await browser?.close() }
})

test('workbench iframe requires both host status and authenticated readiness', { timeout: 20000, skip: !playwright && 'Playwright is not installed' }, async () => {
  const { js, css } = await bundle(); let browser
  const requests = []
  try {
    browser = await launch()
    const page = await browser.newPage(); page.setDefaultTimeout(6000)
    let ready = true
    await page.route('http://127.0.0.1:41990/**', route => {
      const request = route.request(), url = new URL(request.url())
      if (url.pathname.startsWith('/api/')) {
        requests.push({ path: url.pathname, method: request.method() })
        return route.fulfill({ contentType: 'application/json', body: JSON.stringify({ status: { state: 'installed', ready, installed: 1 }, versions: [], readiness: { state: ready ? 'READY_BYTES_ONLY' : 'READY', bytesReady: true, reason: 'MAGPIE_NOT_READY' } }) })
      }
      return route.fulfill({ contentType: 'text/html; charset=utf-8', body: `<!doctype html><meta charset="utf-8"><style>${css}</style><div id="root" class="ofm_root"></div><script>window.__ModuleLoader__={load:record=>window.__optionalRecord=record}</script><script>${js.replaceAll('</script', '<\\/script')}</script>` })
    })
    for (const state of [true, false]) {
      ready = state
      await page.goto('http://127.0.0.1:41990/?dsh&ready=' + state)
      await page.getByText('安装文件已就绪，工作台尚未运行', { exact: true }).waitFor()
      assert.equal(await page.locator('iframe').count(), 0)
    }
    assert.equal(requests.length, 2)
    assert.ok(requests.every(request => request.path === '/api/our-free-model/engine/optional' && request.method === 'GET'))
  } finally { await browser?.close() }
})
