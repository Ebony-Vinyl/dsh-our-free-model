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

const root = path.join(fileURLToPath(new URL('..', import.meta.url)))
const read = relative => fs.readFileSync(path.join(root, relative), 'utf8')
let checks = 0
const check = (name, run) => {
  checks += 1
  run()
  console.log(`ok   ${name}`)
}

const app = read('packages/standalone/frontend/app.tsx')
const shell = read('packages/standalone/frontend/components/shell.tsx')
const plugins = read('packages/standalone/frontend/plugins.tsx')
const pluginPage = read('packages/standalone/frontend/plugin-page.tsx')
const management = read('packages/standalone/management.mjs')
const types = read('packages/standalone/frontend/types.ts')
const css = read('packages/standalone/web/app.css')
const marketStats = read('packages/market-service/index.mjs')
const managementTest = read('scripts/standalone-management-test.mjs')
const web = JSON.parse(read('packages/standalone/web/assets.json'))

check('the console imports the plugin center and the page host', () => {
  assert.match(app, /from '\.\/plugins'/)
  assert.match(app, /from '\.\/plugin-page'/)
  assert.match(app, /<Plugins summary=\{snapshot\.summary\} host=\{host\} active \/>/)
  assert.match(app, /<PluginPage page=\{pluginPage\} onNotice=\{setNotice\} \/>/)
  assert.match(app, /import '\.\/plugins\.css'/)
  assert.match(app, /import '\.\/plugin-page\.css'/)
})

check('the sidebar appends plugin pages to the derived whitelist', () => {
  assert.match(shell, /label: t\('nav\.pluginsGroup'\)/)
  assert.match(shell, /pluginPages\.map\(entry => \(\{ id: entry\.id, name: entry\.title, icon: pageIcon\(entry\.icon\) \}\)\)/)
  assert.match(shell, /export function pageIdsFor/)
})

check('the plugin center covers market, installed, built-in and developer flows', () => {
  assert.match(plugins, /host\.request<Marketplace>\('\/plugins'/)
  assert.match(plugins, /'\/plugins\/install'/)
  assert.match(plugins, /'\/plugins\/install-local'/)
  assert.match(plugins, /'\/plugins\/uninstall'/)
  assert.match(plugins, /'\/plugins\/toggle'/)
  assert.match(plugins, /'\/plugins\/config'/)
  assert.match(plugins, /'\/plugins\/secret'/)
  assert.match(plugins, /'\/plugins\/self-test'/)
  assert.match(plugins, /'\/plugins\/registry\/refresh'/)
  assert.match(plugins, /开发者模式/)
  assert.match(plugins, /确认安装/)
  assert.match(plugins, /permissionList\(installDisclosure\)/)
})

check('market cards disclose provenance and never imply missing signature status was verified', () => {
  assert.match(plugins, /function sourceLabel\(/)
  assert.match(plugins, /function verificationLabel\(verified: boolean \| undefined\)/)
  assert.match(plugins, /if \(verified === true\) return '签名已核验'/)
  assert.match(plugins, /if \(verified === false\) return '未通过签名核验'/)
  assert.match(plugins, /return '签名状态未知'/)
  assert.match(plugins, /来源：\{sourceLabel\(record\.source, record\.builtin\)\}/)
  assert.match(plugins, /来源：\{sourceLabel\(entry\.source\)\}/)
  assert.match(plugins, /来源：\{sourceLabel\(record\.source, true\)\}/)
})

check('market freshness and initial load errors are visible and recoverable', () => {
  assert.match(plugins, /function freshnessLabel\(value: number \| undefined\)/)
  assert.match(plugins, /更新时间未知/)
  assert.match(plugins, /freshnessLabel\(registryMeta\.fetchedAt\)/)
  assert.match(plugins, /索引来源未知 · 更新时间未知/)
  assert.match(plugins, /aria-busy=\{data === undefined && busy === 'load'\}/)
  assert.match(plugins, /className="plugin-load-error" role="alert"/)
  assert.match(plugins, /onClick=\{\(\) => void load\(\)\} disabled=\{busy !== ''\}>/)
  assert.match(css, /\.plugin-load-error/)
})

check('market counters expose freshness, honest unknowns, sorting, and actor-scoped like controls', () => {
  assert.match(plugins, /interface Marketplace[\s\S]*marketStats\?: PluginMarketStats/)
  assert.match(plugins, /market-stats\/\$\{liked \? 'unlike' : 'like'\}/)
  assert.match(plugins, /市场统计未知/)
  assert.match(plugins, /本周使用/)
  assert.match(plugins, /value="weekUses"/)
  assert.match(plugins, /freshness === 'stale'/)
  assert.match(plugins, /外部 Magpie 热度/)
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
  assert.match(plugins, /版本管理/)
  assert.match(plugins, /取消固定/)
  assert.match(plugins, /确认回滚/)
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

check('the built plugin carries the new styles and strings', () => {
  assert.ok(web.includes('app.css') && web.includes('app.js'))
  assert.match(css, /\.plugins-page/)
  assert.match(css, /\.plugin-page-frame/)
  const bundle = read('packages/standalone/web/app.js')
  assert.match(bundle, /插件中心/)
  assert.match(bundle, /allow-scripts/)
})

console.log(`\nok ${checks}/${checks} plugin UI invariants hold`)
