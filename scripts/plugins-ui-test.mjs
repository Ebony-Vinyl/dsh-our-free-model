/**
 * Static checks for the plugin-center UI and the sandbox host.
 *
 * These do not replace the browser pass; they pin the properties that are easy
 * to regress and expensive to notice by eye: the iframe keeps `allow-scripts`
 * only, the parent validates the sender, the page RPC goes through the
 * session-gated route, and the console actually imports the new page.
 *
 * Run: node scripts/plugins-ui-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { DICT } from '../packages/standalone/frontend/i18n.mjs'

const root = path.join(fileURLToPath(new URL('..', import.meta.url)))
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8')
let checks = 0
const check = (name, run) => {
  checks += 1
  run()
  console.log(`ok   ${name}`)
}

const app = read('packages/standalone/frontend/app.tsx')
const pages = read('packages/standalone/frontend/runtime/pages.ts')
const shell = read('packages/standalone/frontend/components/shell.tsx')
const plugins = read('packages/standalone/frontend/plugins.tsx')
const pluginPage = read('packages/standalone/frontend/plugin-page.tsx')
const management = read('packages/standalone/management.mjs')
const types = read('packages/standalone/frontend/types.ts')
const css = read('packages/standalone/web/app.css')
const marketStats = read('packages/market-service/index.mjs')
const managementTest = read('scripts/standalone-management-test.mjs')
const web = JSON.parse(read('packages/standalone/web/assets.json'))

// 插件中心文案走 i18n 字典（#1100）：源码里断言 t('key') 的调用点，字典里断言中文原文逐字未变，
// 这样每条检查的原意（这句话确实出现在界面上）在中英两种界面下都还成立。
const keyCall = key => new RegExp(`\\bt(?:\\.format)?\\('${key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}'`)
const usesKey = (source, key, zh) => {
  assert.match(source, keyCall(key), `${key} is not referenced`)
  assert.equal(DICT.zh[key], zh, `DICT.zh['${key}'] changed`)
  assert.equal(typeof DICT.en[key], 'string', `DICT.en['${key}'] is missing`)
}
// 去掉注释后再找 CJK：注释允许中文，可见文案不允许。字符串里不会出现 // 或 /* 的场景在这两个文件里不存在，
// 粗粒度剥离足够；URL 里的 // 前面总有 ':'，单独排除。
const stripComments = source => source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .replace(/(^|[^:])\/\/.*$/gm, '$1')
const CJK = /[\u3000-\u303f\u3400-\u9fff\uff00-\uffef]/

check('the console imports the plugin center and the page host', () => {
  assert.match(pages, /plugins: named\(\(\) => import\('\.\.\/plugins'\), 'Plugins'\)/)
  assert.match(pages, /'plugin-page': named\(\(\) => import\('\.\.\/plugin-page'\), 'PluginPage'\)/)
  assert.match(app, /pages\['plugin-page'\]\.Component/)
  assert.match(app, /pluginPage/)
  assert.match(app, /import '\.\/plugins\.css'/)
  assert.match(app, /import '\.\/plugin-page\.css'/)
})

check('the sidebar appends plugin pages to the derived whitelist', () => {
  assert.match(shell, /label: t\('nav\.pluginsGroup'\)/)
  assert.match(shell, /pluginPages\.map\(entry => \(\{ id: entry\.id, name: entry\.title, icon: pageIcon\(entry\.icon\) \}\)\)/)
  assert.match(shell, /export function pageIdsFor/)
})

check('the plugin center covers market, installed, built-in and developer flows', () => {
  assert.match(plugins, /const request: MarketRequest/)
  assert.match(plugins, /host\.request<T>\(path, body, timeoutMs, controller\.signal\)/)
  assert.match(plugins, /request<Marketplace>\('\/plugins'/)
  assert.match(plugins, /'\/plugins\/install'/)
  assert.match(plugins, /'\/plugins\/install-local'/)
  assert.match(plugins, /'\/plugins\/uninstall'/)
  assert.match(plugins, /'\/plugins\/toggle'/)
  assert.match(plugins, /'\/plugins\/config'/)
  assert.match(plugins, /'\/plugins\/secret'/)
  assert.match(plugins, /'\/plugins\/self-test'/)
  assert.match(plugins, /'\/plugins\/registry\/refresh'/)
  usesKey(plugins, 'plugins.dev.title', '开发者模式')
  usesKey(plugins, 'plugins.install.confirm', '确认安装')
  assert.match(plugins, /permissionList\(installDisclosure\)/)
})

check('market cards disclose provenance and never imply missing signature status was verified', () => {
  assert.match(plugins, /function sourceLabel\(/)
  assert.match(plugins, /function verificationLabel\(verified: boolean \| undefined\)/)
  assert.match(plugins, /if \(verified === true\) return t\('plugins\.verify\.verified'\)/)
  assert.match(plugins, /if \(verified === false\) return t\('plugins\.verify\.failed'\)/)
  assert.match(plugins, /return t\('plugins\.verify\.unknown'\)/)
  assert.equal(DICT.zh['plugins.verify.verified'], '签名已核验')
  assert.equal(DICT.zh['plugins.verify.failed'], '未通过签名核验')
  assert.equal(DICT.zh['plugins.verify.unknown'], '签名状态未知')
  assert.equal(DICT.zh['plugins.provenance'], '来源：{source}')
  assert.match(plugins, /t\.format\('plugins\.provenance', \{ source: sourceLabel\(record\.source, record\.builtin\) \}\)/)
  assert.match(plugins, /t\.format\('plugins\.provenance', \{ source: sourceLabel\(entry\.source\) \}\)/)
  assert.match(plugins, /t\.format\('plugins\.provenance', \{ source: sourceLabel\(record\.source, true\) \}\)/)
})

check('market freshness and initial load errors are visible and recoverable', () => {
  assert.match(plugins, /function freshnessLabel\(value: number \| undefined\)/)
  usesKey(plugins, 'plugins.fresh.unknown', '更新时间未知')
  assert.match(plugins, /freshnessLabel\(registryMeta\.fetchedAt\)/)
  usesKey(plugins, 'plugins.index.unknown', '索引来源未知 · 更新时间未知')
  assert.match(plugins, /aria-busy=\{loading\}/)
  assert.match(plugins, /className="plugin-load-error" role="alert"/)
  assert.match(plugins, /onClick=\{\(\) => void load\(\)\} disabled=\{busy !== '' \|\| loading\}>/)
  assert.match(css, /\.plugin-load-error/)
})

check('market counters expose freshness, honest unknowns, sorting, and actor-scoped like controls', () => {
  assert.match(plugins, /interface Marketplace[\s\S]*marketStats\?: PluginMarketStats/)
  assert.match(plugins, /market-stats\/\$\{liked \? 'unlike' : 'like'\}/)
  usesKey(plugins, 'plugins.stats.unknown', '市场统计未知')
  usesKey(plugins, 'plugins.sort.weekUses', '本周使用')
  assert.match(plugins, /value="weekUses"/)
  assert.match(plugins, /freshness === 'stale'/)
  usesKey(plugins, 'plugins.stats.counts', '喜欢 {likes} · 下载 {downloads} · 周下载 {weekDownloads} · 周使用 {weekUses} · 推荐 {recommended} · 更新 {updated} · 外部 Magpie 热度 {magpie} · {freshness}')
  assert.match(marketStats, /authorization: `Bearer \$\{actor\.credential\}`/)
  assert.match(management, /marketStatsClient\.stats\(/)
  assert.match(management, /suffix === '\/market-stats\/unlike'/)
  assert.match(managementTest, /市场统计经管理会话读取并可持久化点赞与取消/)
  assert.match(css, /\.plugin-market-stats/)
  assert.match(css, /\.plugin-market-sort/)
})

check('version management exposes pin, history, rollback and honest pinned update state', () => {
  assert.match(plugins, /'\/plugins\/pin'/)
  assert.match(plugins, /'\/plugins\/rollback'/)
  assert.match(plugins, /\/plugins\/history\?id=/)
  usesKey(plugins, 'plugins.action.versions', '版本管理')
  usesKey(plugins, 'plugins.action.unpin', '取消固定')
  usesKey(plugins, 'plugins.rollback.confirm', '确认回滚')
  assert.match(plugins, /!record\.pinnedVersion/)
  assert.match(plugins, /!entry\.pinnedVersion/)
  assert.match(types, /export interface PluginVersion/)
  assert.match(types, /pinnedVersion\?: string \| null/)
})

check('failed version mutations keep their dialog and surface a retryable inline error', () => {
  assert.match(plugins, /if \(await act\('\/plugins\/install'/)
  assert.match(plugins, /installError &&/)
  assert.match(plugins, /versionError &&/)
  assert.match(plugins, /historyError &&/)
  assert.match(plugins, /data-testid="plugin-version-dialog"/)
})

check('a page runs with allow-scripts only', () => {
  assert.match(pluginPage, /sandbox="allow-scripts"/)
  assert.doesNotMatch(pluginPage, /allow-same-origin/)
  assert.doesNotMatch(pluginPage, /allow-top-navigation/)
  assert.doesNotMatch(pluginPage, /allow-forms/)
})

check('the parent validates the iframe sender and answers only the bridge', () => {
  assert.match(pluginPage, /if \(event\.source !== target\.contentWindow\) return/)
  assert.match(pluginPage, /data\.__ofm !== 1/)
  assert.match(pluginPage, /'\/api\/management\/plugins\/page-rpc'/)
  assert.match(pluginPage, /type: 'rpc-reply'/)
  assert.match(pluginPage, /data\.type === 'ready'/)
  assert.match(pluginPage, /MutationObserver/)
})

check('the management layer owns the asset capability and CSP', () => {
  assert.match(management, /PLUGIN_ASSET_RE/)
  assert.match(management, /servePluginAsset/)
  assert.match(management, /frame-ancestors \$\{origin\}/)
  assert.match(management, /cross-origin-resource-policy/)
  assert.match(management, /injectPluginBridge/)
  assert.match(management, /suffix === '\/install-local'/)
  assert.match(management, /suffix === '\/page-rpc'/)
  assert.match(management, /suffix === '\/pages'/)
  assert.match(management, /suffix === '\/audit'/)
})

check('plugin settings and types are part of the console contract', () => {
  assert.match(types, /export interface PluginsSummary/)
  assert.match(types, /export interface PluginPage/)
  assert.match(types, /developerPlugins: boolean/)
  assert.match(types, /request<T = unknown>\(path: string/)
  assert.match(management, /developerPlugins: value\.developerPlugins === true/)
})

check('plugin modals portal to document.body and page-stage releases fixed containing blocks', () => {
  assert.match(plugins, /from 'react-dom'/)
  assert.equal(plugins.match(/createPortal\(<div className="plugin-modal-backdrop"/g)?.length, 2)
  assert.match(plugins, /document\.body\)/)
  const motion = read('packages/standalone/frontend/system/motion.css')
  assert.match(motion, /\.page-stage\s*\{[^}]*animation:\s*m-page-in[^;]*backwards/)
  assert.doesNotMatch(motion, /\.page-stage\s*\{[^}]*animation:\s*m-page-in[^;]*(both|forwards)/)
})

check('plugin center and plugin page render every visible string through the i18n dictionary', () => {
  // #1100：英文界面下菜单是英文、插件中心却整页中文。可见文案一律经 t()，注释之外不留 CJK。
  for (const [name, source] of [['plugins.tsx', plugins], ['plugin-page.tsx', pluginPage]]) {
    assert.match(source, /import \{ t\b[^}]*\} from '\.\/i18n\.mjs'/, `${name} does not import t`)
    const offending = stripComments(source).split('\n').filter(line => CJK.test(line))
    assert.deepEqual(offending, [], `${name} still hard-codes CJK text outside comments`)
    const keys = [...source.matchAll(/\bt(?:\.format)?\('([^']+)'/g)].map(match => match[1])
    assert.ok(keys.length > 0, `${name} references no dictionary keys`)
    for (const key of new Set(keys)) {
      assert.equal(typeof DICT.zh[key], 'string', `${name}: DICT.zh['${key}'] is missing`)
      assert.equal(typeof DICT.en[key], 'string', `${name}: DICT.en['${key}'] is missing`)
      assert.doesNotMatch(DICT.en[key], CJK, `${name}: DICT.en['${key}'] is not English`)
    }
  }
  // 名称排序跟随界面语言，不再写死 zh-Hans-CN。
  assert.doesNotMatch(stripComments(plugins), /zh-Hans-CN/)
  assert.match(plugins, /localeCompare\(right\.name, numLocale\(\)\)/)
  // 市场统计的连接状态文案来自 market-stats-data.mjs，同样按状态取字典。
  const marketData = read('packages/standalone/frontend/market-stats-data.mjs')
  assert.doesNotMatch(stripComments(marketData), CJK)
  for (const state of ['cached', 'connected', 'unconfigured', 'unknown']) {
    for (const part of ['Title', 'Detail']) {
      assert.equal(typeof DICT.zh[`plugins.market.${state}${part}`], 'string')
      assert.equal(typeof DICT.en[`plugins.market.${state}${part}`], 'string')
    }
  }
})

check('the built plugin carries the new styles and strings', () => {
  assert.ok(web.includes('app.css') && web.includes('app.js'))
  assert.match(css, /\.plugins-page/)
  assert.match(css, /\.plugin-page-frame/)
  const bundle = web.filter(name => name.endsWith('.js'))
    .map(name => read(`packages/standalone/web/${name}`)).join('\n')
  assert.match(bundle, /插件中心/)
  assert.match(bundle, /allow-scripts/)
})

console.log(`\nok ${checks}/${checks} plugin UI invariants hold`)
