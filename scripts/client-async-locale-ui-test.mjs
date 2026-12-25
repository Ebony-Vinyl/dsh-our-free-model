/** Real React/Chromium with synthetic data; no Host profile or engine process. */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import test from 'node:test'
import { loadChromium, loadPlaywright } from './lib/playwright.mjs'

const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
const executablePath = process.env.OFM_BROWSER_EXECUTABLE || (fs.existsSync(edge) ? edge : undefined)
const chromium = executablePath ? loadPlaywright()?.chromium : loadChromium()
const require = createRequire(new URL('../packages/standalone/package.json', import.meta.url))
let esbuild
try { esbuild = require('esbuild') } catch {}
if (!chromium || !esbuild) {
  if (process.env.OFM_PLAYWRIGHT_MODULE || process.env.OFM_BROWSER_EXECUTABLE) throw new Error('Configured client browser dependencies are unavailable')
  test('client async/locale browser regressions', { skip: 'requires Playwright Chromium and standalone esbuild/React dependencies' }, () => {})
} else {
  const react = await esbuild.build({
    stdin: {
      contents: "import * as React from 'react';import * as ReactDOM from 'react-dom';import {createRoot} from 'react-dom/client';window.fixtureReact=React;window.fixtureReactDOM=ReactDOM;window.fixtureCreateRoot=createRoot;",
      resolveDir: fileURLToPath(new URL('../packages/standalone/', import.meta.url)),
    }, bundle: true, write: false, format: 'iife', define: { 'process.env.NODE_ENV': '"development"' },
  })
  const original = fs.readFileSync(new URL('../client.js', import.meta.url), 'utf8')
  const client = original.replace('exports.__test = {', 'exports.__test = { useAsync, ModelWorkspace, ChannelCard, CHANNEL_PROVIDERS, ChainEditor, RoutingPage, Roster,')
  assert.notEqual(client, original)
  const origin = 'http://127.0.0.1:41983'
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body><div id="root"></div>
<script src="/react.js"></script><script>
const React = window.fixtureReact, h = React.createElement;
window.fixture = { mounted: true, writesAfterUnmount: 0, pending: [], intervals: new Map(), channelReads: [], checkinReads: [], emptyReads: [],
  listeners: new Set(), comboWrites: [], comboMode: 'ok', policyWrites: [] };
const setIntervalOriginal = window.setInterval, clearIntervalOriginal = window.clearInterval;
window.setInterval = (callback, delay, ...args) => {
  const id = setIntervalOriginal(callback, delay, ...args);
  fixture.intervals.set(id, () => callback(...args));
  return id;
};
window.clearInterval = id => { fixture.intervals.delete(id); clearIntervalOriginal(id); };
const add = window.addEventListener, remove = window.removeEventListener;
window.addEventListener = function(type, fn, ...args) { if (type === 'message') fixture.listeners.add(fn); return add.call(this, type, fn, ...args); };
window.removeEventListener = function(type, fn, ...args) { if (type === 'message') fixture.listeners.delete(fn); return remove.call(this, type, fn, ...args); };
window.__ModuleLoader__ = { load: record => {
  const trackedReact = { ...React, useState(initial) {
    const [value, set] = React.useState(initial);
    return [value, next => { if (!fixture.mounted) fixture.writesAfterUnmount++; set(next); }];
  } };
  window.plugin = record.factory(name => name === 'react-dom' ? fixtureReactDOM : trackedReact);
} };
</script><script src="/client.js"></script><script>
const { useAsync, ModelWorkspace, ChannelCard, CHANNEL_PROVIDERS, ChainEditor, RoutingPage, Roster, DICT, CSS } = plugin.__test;
document.head.append(Object.assign(document.createElement('style'), { textContent: CSS }));
fixture.recordsBefore = JSON.stringify(CHANNEL_PROVIDERS);
localStorage.setItem('ofm:zcode:login-provider', 'zai');
localStorage.setItem('external-explicit-language', 'zh');
fixture.storageBefore = JSON.stringify(Object.entries(localStorage));
const mode = new URL(location.href).searchParams.get('mode');
const loader = () => new Promise((resolve, reject) => fixture.pending.push({ resolve, reject }));
const models = [], chain = { name: 'Original', models: [] }, summary = { reload() {} };
function AsyncView() {
  const state = useAsync(loader, []);
  fixture.reload = state.reload;
  return h('section', null, h('button', { onClick: state.reload }, 'Reload fixture'),
    h('output', { id: 'snapshot' }, JSON.stringify(state)));
}
const policyRows = [
  { id: 'free', name: 'Free fixture', channel: 'anonymous', visibilityLane: 'free', route: 'our-free-model',
    hiddenByUser: false, hiddenByGroup: false, hiddenByLane: false, hiddenByAllowlist: false,
    hiddenIds: [], visibleIds: [], availability: 'available' },
  { id: 'kilo-model', name: 'Kilo fixture', channel: 'kilo', visibilityLane: 'kilo', route: 'our-free-model',
    hiddenByUser: false, hiddenByGroup: false, hiddenByLane: false, hiddenByAllowlist: false,
    hiddenIds: [], visibleIds: [], availability: 'available' },
  { id: 'combo:kilo', name: 'Kilo chain', channel: 'combo', visibilityLane: 'combo', route: 'our-free-model',
    hiddenByUser: false, hiddenByGroup: false, hiddenByLane: false, hiddenByAllowlist: true,
    hiddenIds: [], visibleIds: ['combo:kilo'], availability: 'available' },
];
function BulkVisibility({ t }) {
  const [policy, setPolicy] = React.useState({ mode: 'blocklist', hiddenLanes: [], visibleIds: [] });
  fixture.policy = policy;
  const apply = patch => {
    fixture.policyWrites.push(patch);
    if (patch.visibilityPolicy) setPolicy(patch.visibilityPolicy);
  };
  return h(Roster, {
    t, onApply: apply,
    summary: {
      settings: { hiddenModelIds: [], hideFreeModels: false, hideEacModels: false, visibilityPolicy: policy },
      catalog: policyRows,
    },
  });
}
const readChannel = async (method, { provider }) => {
  if (method === 'checkin.status') {
    fixture.checkinReads.push(provider);
    return { provider, state: 'confirmed', accounts: { total: 1, confirmed: 1, notCheckedIn: 0, unknown: 0 } };
  }
  if (provider === 'gemini') fixture.emptyReads.push(method);
  else fixture.channelReads.push({ method, provider });
  return { accounts: [] };
};
function App() {
  const [language, setLanguage] = React.useState('en');
  const [showChannels, setShowChannels] = React.useState(true);
  const [channelConnected, setChannelConnected] = React.useState(false);
  fixture.language = setLanguage;
  fixture.showChannels = setShowChannels;
  fixture.channelConnected = setChannelConnected;
  const t = Object.assign(key => DICT[language][key], { locale: language });
  return h('main', { className: 'ofm_root' },
    mode === 'async' ? h(AsyncView) : mode === 'workspace' ? h(ModelWorkspace, { t, summary })
      : mode === 'routing' ? h(RoutingPage, { t })
      : mode === 'bulk' ? h(BulkVisibility, { t })
      : h(React.Fragment, null,
        showChannels ? h('section', { id: 'channels' }, CHANNEL_PROVIDERS.map(channel => h(ChannelCard, {
          key: channel.id, channel, t, compact: true,
          rpc: channelConnected && ['qoder', 'gemini', 'cline'].includes(channel.id) ? readChannel : null,
          status: channel.id === 'gemini' ? { accounts: { total: 0 } } : channel.id === 'cline' ? { closed: true } : undefined,
        }))) : null,
        h('section', { id: 'draft' }, h(ChainEditor, { t, chain, models, onSave() {}, onCancel() {} }))));
}
const root = fixtureCreateRoot(document.getElementById('root'));
fixture.unmount = () => { root.unmount(); fixture.mounted = false; };
root.render(h(App));
</script></body></html>`
  const browser = await chromium.launch({ headless: true, executablePath })
  const open = async (check, mode, deferStart = false) => {
    const page = await browser.newPage({ viewport: { width: 1100, height: 900 } })
    check.after(() => page.close())
    const errors = [], unexpected = [], requests = [], downloads = []
    let startRequested
    const start = new Promise(resolve => { startRequested = resolve })
    const failStart = route => route.fulfill({ status: 503, json: { error: 'Synthetic raw diagnostic 原因 <detail>' } })
    page.on('download', download => downloads.push(download))
    page.on('pageerror', error => errors.push(error.message))
    await page.route('**/*', async route => {
      const url = new URL(route.request().url())
      if (url.origin === origin) {
        if (url.pathname === '/') return route.fulfill({ contentType: 'text/html', body: html })
        if (url.pathname === '/react.js') return route.fulfill({ contentType: 'text/javascript', body: react.outputFiles[0].text })
        if (url.pathname === '/client.js') return route.fulfill({ contentType: 'text/javascript', body: client })
        if (url.pathname === '/favicon.ico') return route.fulfill({ status: 204 })
        if (mode === 'workspace' && url.pathname === '/api/our-free-model/engine/optional') {
          requests.push(url.pathname)
          startRequested(route)
          if (!deferStart) return failStart(route)
          return
        }
        if (mode === 'routing' && url.pathname === '/api/our-free-model/combos' && route.request().method() === 'GET') {
          requests.push(url.pathname)
          return route.fulfill({ json: {
            combos: [{ id: 'combo:existing', name: 'Existing', models: ['model-a'], strategy: 'fallback', stickyLimit: 1, enabled: true }],
            models: [{ id: 'model-a', name: 'Model A', channel: 'free' }],
            usable: [{ id: 'combo:existing', models: ['model-a'] }],
            strategies: ['fallback', 'round-robin'],
          } })
        }
        if (mode === 'routing' && url.pathname === '/api/our-free-model/combos' && route.request().method() === 'POST') {
          const body = JSON.parse(route.request().postData() ?? '{}')
          await page.evaluate(value => fixture.comboWrites.push(value), body)
          if (await page.evaluate(() => fixture.comboMode) === 'fail') {
            return route.fulfill({ status: 400, json: { error: 'Synthetic import refusal' } })
          }
          return route.fulfill({ json: {
            ok: true, combos: body.combos, usable: body.combos.map(row => ({ id: row.id, models: row.models })),
          } })
        }
        if (mode === 'bulk' && url.pathname === '/api/our-free-model/perf') {
          return route.fulfill({ json: { figures: {}, fetchedAt: 0 } })
        }
      }
      unexpected.push(url.href)
      await route.abort()
    })
    await page.goto(`${origin}/?mode=${mode}`)
    page.setDefaultTimeout(10000)
    const settle = () => page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))))
    const verify = async () => {
      assert.deepEqual(errors, [])
      assert.deepEqual(unexpected, [])
      assert.equal(await page.evaluate(() => JSON.stringify(Object.entries(localStorage))), await page.evaluate(() => fixture.storageBefore))
    }
    return { page, settle, verify, requests, downloads, failStart: async () => failStart(await start) }
  }
  try {
    await test('rendered reloads keep the latest response and dispose pending manual reloads', { timeout: 30000 }, async check => {
      const { page, settle, verify } = await open(check, 'async')
      await page.waitForFunction(() => fixture.pending.length === 1)
      await page.evaluate(() => fixture.pending[0].resolve({ revision: 1 })); await settle()
      await page.getByRole('button', { name: 'Reload fixture' }).click()
      await page.getByRole('button', { name: 'Reload fixture' }).click()
      await page.evaluate(() => fixture.pending[2].resolve({ revision: 3, enabled: true })); await settle()
      await page.evaluate(() => fixture.pending[1].resolve({ revision: 2, enabled: false })); await settle()
      assert.deepEqual(JSON.parse(await page.locator('#snapshot').innerText()).data, { revision: 3, enabled: true })
      await page.getByRole('button', { name: 'Reload fixture' }).click()
      await page.evaluate(() => fixture.unmount())
      await page.evaluate(async () => { fixture.pending[3].reject(new Error('late rejection')); await fixture.reload() }); await settle()
      assert.deepEqual(await page.evaluate(() => ({ pending: fixture.pending.length, writes: fixture.writesAfterUnmount })), { pending: 4, writes: 0 })
      await verify()
    })
    for (const switchWhilePending of [false, true]) {
      await test(`rendered workspace errors translate and release listeners (switch while pending: ${switchWhilePending})`, { timeout: 30000 }, async check => {
        const { page, settle, verify, requests, failStart } = await open(check, 'workspace', switchWhilePending)
        if (switchWhilePending) {
          await page.locator('.ofm_optionalbody > [role=status]').waitFor()
          await page.evaluate(() => fixture.language('zh')); await settle()
          await failStart()
        }
        const workspace = page.locator('.ofm_optionalmanage')
        const notice = workspace.locator('.ofm_notice')
        const workspaceError = notice.getByRole('alert')
        const diagnostics = workspace.locator('details.ofm_optionaldiag')
        const diagnostic = diagnostics.locator('code')
        const raw = 'Synthetic raw diagnostic 原因 <detail>'
        const verifyLocale = async language => {
          const copy = await page.evaluate(language => {
            const dictionary = plugin.__test.DICT[language]
            return {
              title: dictionary['engine.readFailed'], hint: dictionary['engine.readFailedHint'],
              retry: dictionary.retry, diagnostics: dictionary['atlas.diagnostics'],
            }
          }, language)
          await workspaceError.getByText(copy.title, { exact: true }).waitFor()
          await workspaceError.getByText(copy.hint, { exact: true }).waitFor()
          assert.equal((await workspaceError.innerText()).includes(raw), false)
          assert.equal(await notice.getByRole('button', { name: copy.retry, exact: true }).isVisible(), true)
          const disclosure = diagnostics.locator('summary')
          assert.equal(await disclosure.innerText(), copy.diagnostics)
          assert.equal(await diagnostic.isVisible(), false)
          await disclosure.click()
          await diagnostic.waitFor()
          assert.equal(await diagnostic.innerText(), raw)
          await disclosure.click()
          await diagnostic.waitFor({ state: 'hidden' })
        }
        await verifyLocale(switchWhilePending ? 'zh' : 'en')
        for (const language of ['zh', 'en']) {
          await page.evaluate(value => fixture.language(value), language); await settle()
          await verifyLocale(language)
        }
        assert.equal(requests.length, 1)
        assert.equal(await page.evaluate(() => fixture.listeners.size), 1)
        await page.evaluate(() => fixture.unmount())
        assert.equal(await page.evaluate(() => fixture.listeners.size), 0)
        await verify()
      })
    }
    await test('rendered channels preserve translations, drafts and connected balance polling', { timeout: 30000 }, async check => {
      const { page, settle, verify } = await open(check, 'channels')
      const cards = page.locator('#channels [data-channel]')
      const polling = () => page.evaluate(() => ({ timers: fixture.intervals.size, reads: fixture.channelReads.length }))
      // Run one interval tick without waiting for the 90-second poll delay.
      const tick = () => page.evaluate(() => fixture.intervals.forEach(run => run()))
      await cards.first().waitFor()
      await settle()
      assert.deepEqual(await polling(), { timers: 0, reads: 0 }, 'disconnected cards never start a balance poll')
      await page.evaluate(() => fixture.channelConnected(true)); await settle()
      assert.deepEqual(await polling(), { timers: 1, reads: 1 }, 'the connected card starts one poll and one initial read')
      assert.deepEqual(await page.evaluate(() => fixture.checkinReads), ['qoder'])
      assert.deepEqual(await page.evaluate(() => fixture.emptyReads), ['credits.balances'], 'recheck a stale zero on connect')
      await page.locator('[data-channel=qoder] [data-checkin-state=confirmed]').waitFor()
      // The compact card leaves its translated source and provenance in the
      // disclosure. Keep it open through the locale changes.
      for (const summary of await page.locator('#channels .ofm_channelinfo > summary').all()) {
        await summary.click()
      }
      const draft = page.locator('#draft input').first()
      await draft.fill('Unsaved user text 用户内容')
      for (const language of ['en', 'zh', 'en']) {
        await page.evaluate(value => fixture.language(value), language); await settle()
        assert.equal(await draft.inputValue(), 'Unsaved user text 用户内容')
        const channels = await page.locator('#channels').innerText()
        for (const label of language === 'en' ? ['Youdao', 'Alibaba', 'ByteDance', 'iFlytek', 'SenseTime', 'Zhipu', 'Qoder China']
          : ['有道', '阿里系', '字节', '讯飞', '商汤', '智谱', 'Qoder 中国版']) assert.ok(channels.includes(label), label)
        assert.deepEqual(await cards.evaluateAll(rows => rows.map(row => row.dataset.channel)), [
          'lobsterai', 'qoder', 'qodercn', 'trae', 'cline', 'loomy', 'raccoon', 'minimax', 'minimaxintl', 'zcode', 'gemini',
        ])
      }
      assert.equal(await page.evaluate(() => JSON.stringify(plugin.__test.CHANNEL_PROVIDERS)), await page.evaluate(() => fixture.recordsBefore))
      assert.deepEqual(await polling(), { timers: 1, reads: 1 }, 'locale changes neither duplicate the timer nor refetch')
      await tick(); await settle()
      assert.deepEqual(await polling(), { timers: 1, reads: 2 }, 'one connected poll issues one balance read')

      await page.evaluate(() => fixture.showChannels(false))
      await cards.first().waitFor({ state: 'detached' })
      await settle()
      await tick(); await settle()
      assert.deepEqual(await polling(), { timers: 0, reads: 2 }, 'leaving channels clears polling and stops requests')

      await page.evaluate(() => fixture.showChannels(true))
      await cards.first().waitFor()
      await settle()
      assert.deepEqual(await polling(), { timers: 1, reads: 3 }, 'returning starts exactly one poll and one read')
      await page.evaluate(() => fixture.unmount()); await settle()
      await tick(); await settle()
      assert.deepEqual(await polling(), { timers: 0, reads: 3 }, 'unmount clears polling and stops requests')
      assert.deepEqual(await page.evaluate(() => fixture.checkinReads), ['qoder', 'qoder'])
      assert.deepEqual(await page.evaluate(() => fixture.emptyReads), ['credits.balances', 'credits.balances'], 'no empty-channel polling')
      assert.deepEqual(await page.evaluate(() => fixture.channelReads), Array.from({ length: 3 }, () => ({
        method: 'credits.balances', provider: 'qoder',
      })))
      await verify()
    })
    await test('rendered combo JSON export and import stay scoped, validated and replace-only', { timeout: 30000 }, async check => {
      const { page, settle, verify, requests, downloads } = await open(check, 'routing')
      await page.getByText('Existing', { exact: true }).waitFor()
      const files = page.locator('details.ofm_catalogpool')
      const exportButton = files.getByRole('button', { name: 'Export JSON', exact: true })
      assert.equal(await exportButton.isVisible(), false)
      await files.getByText('Import and export', { exact: true }).click()
      assert.match(await files.innerText(), /contains only chain definitions/)
      assert.equal(requests.filter(path => path.endsWith('/combos')).length, 1)

      const downloadPromise = page.waitForEvent('download')
      await exportButton.click()
      const download = await downloadPromise
      assert.match(download.suggestedFilename(), /^ofm-combos-\d{4}-\d{2}-\d{2}\.json$/)
      const exported = JSON.parse(fs.readFileSync(await download.path(), 'utf8'))
      assert.deepEqual(exported, {
        format: 'ofm-combos/v1',
        combos: [{ id: 'combo:existing', name: 'Existing', models: ['model-a'], strategy: 'fallback', stickyLimit: 1, enabled: true }],
      })
      assert.equal(downloads.length, 1)

      const chooser = page.locator('input[type=file]')
      const formError = page.locator('#root').getByRole('alert')
      await chooser.setInputFiles({ name: 'invalid.json', mimeType: 'application/json', buffer: Buffer.from('{"secret":"do-not-use","combos":"wrong"}') })
      await formError.waitFor()
      assert.match(await formError.innerText(), /does not match the required shape/)
      assert.equal(await page.evaluate(() => fixture.comboWrites.length), 0)

      page.once('dialog', dialog => dialog.dismiss())
      await chooser.setInputFiles({ name: 'cancelled.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({
        format: 'ofm-combos/v1', secret: 'must-not-be-sent',
        combos: [{ name: 'Cancelled', models: ['model-a'], strategy: 'fallback' }],
      })) })
      await settle()
      assert.equal(await page.evaluate(() => fixture.comboWrites.length), 0)

      page.once('dialog', async dialog => {
        assert.match(dialog.message(), /replace all 1 current chain/)
        assert.match(dialog.message(), /Accounts, secrets and other settings are not changed/)
        await dialog.accept()
      })
      await chooser.setInputFiles({ name: 'valid.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({
        format: 'ofm-combos/v1', secret: 'must-not-be-sent',
        combos: [{ name: 'Imported', models: ['model-a'], strategy: 'round-robin', stickyLimit: 2, enabled: true }],
      })) })
      await page.locator('.ofm_toastbody').getByText(/Imported 1 chain/).waitFor()
      assert.deepEqual(await page.evaluate(() => fixture.comboWrites[0]), {
        combos: [{ name: 'Imported', models: ['model-a'], strategy: 'round-robin', stickyLimit: 2, enabled: true }],
      })
      assert.doesNotMatch(JSON.stringify(await page.evaluate(() => fixture.comboWrites)), /must-not-be-sent|secret/)

      await page.evaluate(() => { fixture.comboMode = 'fail' })
      page.once('dialog', dialog => dialog.accept())
      await chooser.setInputFiles({ name: 'server-failure.json', mimeType: 'application/json', buffer: Buffer.from(JSON.stringify({
        format: 'ofm-combos/v1', combos: [{ name: 'Rejected', models: ['model-a'], strategy: 'fallback' }],
      })) })
      await formError.waitFor()
      assert.match(await formError.innerText(), /Synthetic import refusal/)
      assert.equal(await page.evaluate(() => fixture.comboWrites.length), 2)
      await verify()
    })
    await test('rendered bulk visibility supports lane actions and an explicit allowlist', { timeout: 30000 }, async check => {
      const { page, settle, verify } = await open(check, 'bulk')
      await page.getByText('Free fixture', { exact: true }).waitFor()
      const policy = page.locator('details.ofm_catalogpool')
      const freeLane = policy.locator('.ofm_lane').filter({ hasText: 'Anonymous free' })
      const hideLane = freeLane.getByRole('button', { name: 'Hide this lane', exact: true })
      assert.equal(await hideLane.isVisible(), false)
      await policy.locator('summary').getByText('Bulk visibility', { exact: true }).click()
      await hideLane.click()
      await page.waitForFunction(() => fixture.policyWrites.length === 1)
      assert.deepEqual(await page.evaluate(() => fixture.policyWrites[0]), {
        visibilityPolicy: { mode: 'blocklist', hiddenLanes: ['free'], visibleIds: [] },
      })
      await settle()

      page.once('dialog', dialog => {
        assert.match(dialog.message(), /Show only the 1 models in “Chains”/)
        dialog.accept()
      })
      const comboLane = policy.locator('.ofm_lane').filter({ hasText: 'Chains' })
      await comboLane.getByRole('button', { name: 'Only this lane' }).click()
      await page.waitForFunction(() => fixture.policyWrites.length === 2)
      assert.deepEqual(await page.evaluate(() => fixture.policyWrites[1]), {
        visibilityPolicy: { mode: 'allowlist', hiddenLanes: ['free'], visibleIds: ['combo:kilo'] },
      })
      await settle()
      assert.equal(await page.evaluate(() => fixture.policy.mode), 'allowlist')

      await page.setViewportSize({ width: 420, height: 900 })
      await settle()
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth <= document.documentElement.clientWidth), true)
      await verify()
    })
    console.log(`client-async-locale-ui: Chromium ${browser.version()}, React ${require('react/package.json').version}; synthetic fixtures only`)
  } finally { await browser.close() }
}
