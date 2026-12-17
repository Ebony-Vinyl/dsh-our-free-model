/** Regression for one successful vote incorrectly marking cached peers as live. */
import assert from 'node:assert/strict'
import test from 'node:test'
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { fileURLToPath } from 'node:url'
import { marketConnection, marketFreshness, withMarketStat } from '../packages/standalone/frontend/market-stats-data.mjs'
import { loadPlaywright } from './lib/playwright.mjs'

test('fresh vote does not refresh cached peers or the snapshot timestamp', () => {
  const source = { freshness: 'stale', sampledAt: '2026-11-27T00:00:00Z', items: [{ itemId: 'first', known: true, likeCount: 1 }, { itemId: 'peer', known: true, likeCount: 2 }] }
  const changed = withMarketStat(source, { itemId: 'first', known: true, liked: true, likeCount: 2, sampledAt: '2026-11-28T00:00:00Z' })
  assert.equal(changed.freshness, 'stale')
  assert.equal(changed.sampledAt, source.sampledAt)
  assert.equal(marketFreshness(changed, changed.items.find(item => item.itemId === 'first')), 'fresh')
  assert.equal(marketFreshness(changed, changed.items.find(item => item.itemId === 'peer')), 'stale')
  assert.equal(source.items[0].likeCount, 1)
  assert.equal(marketConnection(changed).state, 'cached')
  assert.equal(marketConnection({ items: [{ known: false, reason: 'endpoint-unconfigured' }] }).state, 'unconfigured')
  assert.equal(marketConnection(undefined).state, 'unknown')
})

const require = createRequire(new URL('../packages/standalone/package.json', import.meta.url))
const playwright = loadPlaywright() ?? (() => { try { return require('D:/Cache/npm-global/node_modules/playwright') } catch { return null } })()
test('actual Plugins component preserves cached peer labels after like and explains missing configuration', { timeout: 20000, skip: !playwright && 'Playwright is not installed' }, async () => {
  const { build } = require('esbuild')
  const frontend = fileURLToPath(new URL('../packages/standalone/frontend/', import.meta.url))
  const bundle = await build({ stdin: { resolveDir: frontend, loader: 'tsx', contents: `
    import {createRoot} from 'react-dom/client'; import {Plugins} from './plugins';
    const stat=id=>({itemId:id,known:true,likeCount:1,downloads:2,weekDownloads:1,weekUses:1,liked:false,recommendedAt:null,updatedAt:null,externalMagpieUsers:null});
    const record=id=>({id,name:id,version:'1.0.0',kind:'enhancement',kinds:['enhancement'],type:'enhancement',description:'Synthetic fixture',author:'test',license:'MIT',homepage:'',repository:'',icon:'',permissions:{network:[],secrets:[],storage:false},config:[],hooks:[],enabled:true,builtin:false,essential:false,source:'registry',verified:true,installedAt:'',state:'ready',error:'',apiVersion:'^2',requires:[],provides:[],selfTestAvailable:false,secrets:[],values:{},pages:[],pageCount:0,fileCount:1});
    const unavailable=new URL(location.href).searchParams.has('unconfigured');
    const data={installed:['first','peer'].map(record),registry:null,registryError:'',pages:[],audit:[],settings:{},marketStats:{freshness:unavailable?'unknown':'stale',sampledAt:'2026-11-27T00:00:00Z',items:['first','peer'].map(id=>unavailable?{itemId:id,known:false,reason:'endpoint-unconfigured'}:stat(id))}};
    const host={request:async(path,body)=>path==='/plugins'?data:{...stat(body.id),liked:true,likeCount:2,sampledAt:'2026-11-28T00:00:00Z'},refresh:async()=>{}};
    createRoot(document.getElementById('root')).render(<Plugins host={host} summary={{}} active/>);
  ` }, bundle: true, write: false, outdir: 'memory', format: 'iife', jsx: 'automatic', logLevel: 'silent' })
  const js = bundle.outputFiles.find(file => file.path.endsWith('.js')).text
  let browser
  try {
    const edge = 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe'
    browser = await playwright.chromium.launch({ headless: true, ...(process.env.OFM_BROWSER_PATH ? { executablePath: process.env.OFM_BROWSER_PATH } : fs.existsSync(edge) ? { executablePath: edge } : {}) })
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
    page.setDefaultTimeout(6000)
    await page.route('http://127.0.0.1:41986/**', route => route.fulfill({ contentType: 'text/html; charset=utf-8', body: '<!doctype html><meta charset="utf-8"><div id="root"></div><script>' + js.replaceAll('</script', '<\\/script') + '</script>' }))
    await page.goto('http://127.0.0.1:41986/')
    const first = page.locator('.plugin-card').filter({ has: page.locator('.plugin-title strong', { hasText: /^first$/ }) })
    const peer = page.locator('.plugin-card').filter({ has: page.locator('.plugin-title strong', { hasText: /^peer$/ }) })
    await first.getByRole('button', { name: '喜欢 · 1', exact: true }).click()
    await first.getByRole('button', { name: '取消喜欢 · 2', exact: true }).waitFor()
    assert.match(await first.locator('.plugin-market-counts').textContent(), /实时数据/)
    assert.match(await peer.locator('.plugin-market-counts').textContent(), /缓存数据/)
    await page.goto('http://127.0.0.1:41986/?unconfigured')
    await page.getByText('尚未配置市场统计服务', { exact: true }).waitFor()
    assert.match(await page.locator('.plugin-market-connection').textContent(), /OFM_MARKET_STATS_ENDPOINT/)
    assert.equal(await page.locator('.plugin-like:disabled').count(), 2)
  } finally { await browser?.close() }
})
