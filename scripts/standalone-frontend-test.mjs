import assert from 'node:assert/strict'
import fs from 'node:fs'
import { stripTypeScriptTypes } from 'node:module'
import vm from 'node:vm'
import { buildStats } from '../src/core/stats.js'
import { formatCompact } from '../packages/standalone/frontend/format.mjs'
import { bindT, numLocale } from '../packages/standalone/frontend/i18n.mjs'
import { filterModels } from '../packages/standalone/frontend/models-data.mjs'
import { usageDays, usageModels, usageSamples } from '../packages/standalone/frontend/usage-data.mjs'
import { settingsDraft, settingsChanged, syncSettings, validateSettingsDraft } from '../packages/standalone/frontend/settings-data.mjs'
import { mergeNativeRegistryEntry } from '../packages/standalone/frontend/native-data.mjs'
import { readClientSource } from './build-client.mjs'
import { verifySettingsHost } from './standalone-settings-host-test.mjs'
import { verifyModelOperation } from './standalone-model-operation-test.mjs'
import { verifyChannelFilters } from './standalone-channel-filter-test.mjs'
import { verifySubscriptionDiscovery } from './standalone-subscription-discovery-test.mjs'
import { spawnSync } from 'node:child_process'

const web = new URL('../packages/standalone/web/', import.meta.url)
await verifySubscriptionDiscovery()
const assets = JSON.parse(fs.readFileSync(new URL('assets.json', web), 'utf8'))
assert.equal(new Set(assets).size, assets.length)
assert.ok(assets.includes('app.js') && assets.includes('app.css'))
assert.ok(assets.every(name => /^[\w-]+\.(js|css)$/.test(name)))
for (const name of assets) assert.ok(fs.statSync(new URL(name, web)).size > 0)
const html = fs.readFileSync(new URL('index.html', web), 'utf8')
const studioHtml = fs.readFileSync(new URL('studio.html', web), 'utf8')
assert.match(studioHtml, /studio-app\.js/, '插件 Studio 页面需要独立入口')
assert.match(studioHtml, /studio-root/, '插件 Studio 页面需要独立挂载点')
for (const [, url] of studioHtml.matchAll(/(?:src|href)="([^"]+)"/g)) {
  assert.match(url, /^\.\/assets\/[\w-]+\.(?:js|css)$/, 'Studio 页面所有资源应相对当前挂载点加载')
  assert.ok(assets.includes(url.slice('./assets/'.length)), `Studio 页面资源未登记：${url}`)
}
assert.ok(assets.includes('studio-app.js'), '共享资源清单需要包含 Studio 入口')
const themeSource = fs.readFileSync(new URL('../packages/standalone/frontend/theme.mjs', import.meta.url), 'utf8')
for (const [saved, prefersDark, expected, storageUnavailable] of [
  ['dark', false, 'dark'],
  ['light', true, 'light'],
  [null, true, 'dark'],
  [null, false, 'light'],
  ['invalid', true, 'dark'],
  [null, true, 'dark', true],
]) {
  const document = { documentElement: { dataset: {} } }
  vm.runInNewContext(themeSource, {
    document,
    localStorage: { getItem() { if (storageUnavailable) throw new Error('存储不可用'); return saved } },
    window: { matchMedia: () => ({ matches: prefersDark }) },
  })
  assert.equal(document.documentElement.dataset.theme, expected,
    `主题初始化：保存值=${saved}，系统深色=${prefersDark}，存储不可用=${!!storageUnavailable}`)
}
assert.match(html, /type="module".+src="\/assets\/app.js"/)
// 侧边栏靠基础层的 position: sticky 吸附。主题层（[data-theme] 前缀）若给它补 position，
// 特异性更高就会覆盖 sticky，切到深色后整条侧边栏跟着主界面一起滚走。
// 只允许基础层与窄屏断点声明 .sidebar 的 position，主题层一律不许。
const sheet = fs.readFileSync(new URL('app.css', web), 'utf8')
const rules = [...sheet.matchAll(/([^{}@]+)\{([^{}]*)\}/g)].map(([, selectors, body]) => ({ selectors: selectors.trim(), body }))
// 只看作用在侧边栏"元素本身"的选择器；::before 这类装饰伪元素的 position 不受影响。
const isSidebarElement = selectors => selectors.split(',')
  .map(part => part.replace(/\[[^\]]*\]/g, '').trim())
  .some(part => part === '.sidebar' || part.endsWith('> .sidebar'))
const themedSidebarPosition = rules.filter(rule =>
  /\[data-theme/.test(rule.selectors) && isSidebarElement(rule.selectors) && /position\s*:/.test(rule.body))
assert.deepEqual(themedSidebarPosition.map(rule => rule.selectors), [],
  '主题层不得声明 .sidebar 的 position，否则会覆盖基础层的 sticky')
const baseSidebar = rules.find(rule => rule.selectors === '.sidebar' && /position\s*:\s*sticky/.test(rule.body))
assert.ok(baseSidebar, '侧边栏必须由基础层保持 position: sticky')
// Tailwind preflight 会清零所有元素的 margin，原生 <dialog> 因而失去 UA 的居中。
// 公共层必须恢复模态弹窗的 fixed + inset:0 + margin:auto，避免只有个别页面居中。
const modalBase = rules.find(rule => rule.selectors === 'dialog:modal')
assert.ok(modalBase
  && /position\s*:\s*fixed/.test(modalBase.body)
  && /inset\s*:\s*0/.test(modalBase.body)
  && /margin\s*:\s*auto/.test(modalBase.body),
  '所有原生模态弹窗必须在公共层显式居中，不能依赖被 preflight 清掉的 UA margin')
// 构建会压缩选择器（`.app-shell > *:not(.sidebar)` 会变成 `.app-shell>:not(.sidebar)`），
// 所以按语义判断：主题层里任何覆盖 .app-shell 直接子元素的定位规则都必须排除侧边栏。
const themedShellChild = rules.filter(rule =>
  /\[data-theme/.test(rule.selectors) && /\.app-shell\s*:?\s*>/.test(rule.selectors) && /position\s*:/.test(rule.body))
assert.ok(themedShellChild.length > 0, '应当保留主题层对 .app-shell 子元素的层级修正')
for (const rule of themedShellChild) {
  assert.ok(/not\(\s*\.sidebar\s*\)/.test(rule.selectors),
    `主题层覆盖 .app-shell 子元素的定位时必须排除侧边栏：${rule.selectors.slice(0, 90)}`)
}
assert.ok(/::view-transition-new\(root\)/.test(sheet), '主题切换必须有新主题的扩散层')
assert.ok(/clip-path:\s*circle\(/.test(sheet), '扩散必须用圆形 clip-path')
assert.ok(!html.includes('channels-'), '渠道不应在登录首屏预加载')
assert.ok(!/\/assets\/models-[\w-]+\.js/.test(html), '模型页面不应在登录首屏预加载')
assert.ok(!html.includes('settings-'), '设置页面不应在登录首屏预加载')
assert.ok(!html.includes('app.tsx'), '只提供编译后的资源')
assert.ok(!fs.existsSync(new URL('channels.js', web)), '不同时携带第二份 React 渠道包')
const app = fs.readFileSync(new URL('app.js', web), 'utf8')
const iconSource = fs.readFileSync(new URL('../packages/standalone/frontend/system/icons.tsx', import.meta.url), 'utf8')
const iconCss = fs.readFileSync(new URL('../packages/standalone/frontend/system/icons.css', import.meta.url), 'utf8')
const motionCss = fs.readFileSync(new URL('../packages/standalone/frontend/system/motion.css', import.meta.url), 'utf8')
const shellSource = fs.readFileSync(new URL('../packages/standalone/frontend/components/shell.tsx', import.meta.url), 'utf8')
assert.match(iconSource, /@phosphor-icons\/react/, 'icons must use the open-source Phosphor icon family')
assert.doesNotMatch(iconSource, /lucide-react/, 'icons must not keep the replaced Lucide dependency')
assert.match(iconCss, /prefers-reduced-motion:\s*reduce/, 'icon motion must honor reduced-motion')
assert.match(iconCss, /\[data-motion="off"\]/, 'icon motion must honor the in-app motion switch')
assert.match(motionCss, /prefers-reduced-motion:\s*reduce/, 'motion layer must honor reduced-motion')
assert.match(motionCss, /\[data-motion="off"\]/, 'motion layer must honor the in-app motion switch')
assert.match(shellSource, /console-nav-glider/, 'sidebar navigation must keep its gliding selection surface')
assert.match(shellSource, /useNavGlider/, 'sidebar navigation must track the active row geometrically')
assert.ok(!app.includes('lucide-react'), 'the built frontend must not bundle Lucide')
// Rollup can put the page registry in a shared module. Follow only static
// dependencies of the desktop entry, keeping Studio's imports out of its graph.
const modules = new Map()
for (const name of assets.filter(name => name.endsWith('.js'))) {
  const source = fs.readFileSync(new URL(name, web), 'utf8')
  const eager = new Set()
  const lazy = new Set()
  for (const [, dynamic, dependency] of source.matchAll(/\b(?:from|import\s*(\()?)\s*["']\.\/([^"']+\.js)["']/g)) {
    assert.ok(assets.includes(dependency), `${name} 分包依赖未登记：${dependency}`)
    if (dynamic) lazy.add(dependency)
    else eager.add(dependency)
  }
  modules.set(name, { source, eager, lazy })
}
const firstPaint = new Set(['app.js'])
const onDemand = new Set()
// Set iteration includes newly discovered modules, once each even in a cycle.
for (const name of firstPaint) {
  const { eager, lazy } = modules.get(name)
  for (const dependency of eager) firstPaint.add(dependency)
  for (const dependency of lazy) onDemand.add(dependency)
}
for (const [prefix, marker] of [['channels-', 'channel-root'], ['settings-', 'settings-ready']]) {
  const isPage = name => name.startsWith(prefix) && modules.get(name).source.includes(marker)
  assert.ok([...onDemand].some(isPage), `桌面入口必须按需导入 ${prefix} 页面`)
  assert.ok(![...firstPaint].some(isPage), `${prefix} 页面不应静态加载`)
}
for (const marker of ['models-ready', 'usage-ready']) {
  assert.ok([...firstPaint].some(name => modules.get(name).source.includes(marker)), `桌面首屏缺少 ${marker}`)
  assert.ok(![...onDemand].some(name => modules.get(name).source.includes(marker)), `${marker} 不应按需加载`)
}
const entrySource = fs.readFileSync(new URL('../packages/standalone/frontend/app.tsx', import.meta.url), 'utf8')
assert.match(entrySource, /import \{ Models \} from '\.\/models'/, 'models page must be in the first-paint bundle')
assert.match(entrySource, /import \{ Usage \} from '\.\/usage'/, 'usage page must be in the first-paint bundle')

// Local workflow studio and the live subagent graph must stay wired into the
// merged console rather than disappearing during a branch integration.
const workflowSource = fs.readFileSync(new URL('../packages/standalone/frontend/workflows/index.tsx', import.meta.url), 'utf8')
assert.match(workflowSource, /data-testid="workflow-studio"/, 'Workflow Studio must expose its root page')
assert.ok(fs.existsSync(new URL('../packages/standalone/frontend/code-review/index.tsx', import.meta.url)), 'Code Review page missing')
const agentGraphSource = fs.readFileSync(new URL('../packages/standalone/frontend/agent-graph.tsx', import.meta.url), 'utf8')
assert.match(agentGraphSource, /\/workbench\/agent-graph/, 'agent graph must use the live sessions endpoint')
assert.match(agentGraphSource, /export function useAgentGraphSummary/, 'agent graph summary hook must remain available')
assert.match(shellSource, /useAgentGraphSummary/, 'shell must surface live subagent activity')
const managementSource = fs.readFileSync(new URL('../packages/standalone/management.mjs', import.meta.url), 'utf8')
assert.match(managementSource, /workbench\/agent-graph/, 'management API must expose the live agent graph')
assert.ok(fs.existsSync(new URL('../packages/standalone/agent-sessions.mjs', import.meta.url)), 'agent session adapters must ship with the standalone service')
const modelsSource = fs.readFileSync(new URL('../packages/standalone/frontend/models.tsx', import.meta.url), 'utf8')
const settingsSource = fs.readFileSync(new URL('../packages/standalone/frontend/settings.tsx', import.meta.url), 'utf8')
assert.match(modelsSource, /visibilityPolicy/)
assert.match(modelsSource, /hiddenByAllowlist/)
assert.match(modelsSource, /visibility\.laneOnly/)
assert.doesNotMatch(settingsSource, /toggle\('hideFreeModels'/)
assert.doesNotMatch(settingsSource, /toggle\('hideEacModels'/)
for (const timing of ['timingLive', 'timingNextRequest', 'timingNextCycle', 'timingNextConnection']) {
  assert.match(settingsSource, new RegExp(`visibility\\.${timing}`), `服务设置缺少生效时机 ${timing}`)
}
for (const [_, name] of html.matchAll(/(?:src|href)="\/assets\/([^"]+)"/g)) {
  assert.ok(assets.includes(name), `HTML 资源未登记：${name}`)
  if (name.endsWith('.js')) assert.ok(firstPaint.has(name), `登录首屏预加载了静态依赖之外的脚本：${name}`)
}
const empty = buildStats({}, [])
assert.equal(empty.turns, 0)
assert.equal(empty.requests, 0)
assert.equal(empty.recoveredTurns, 0)
assert.deepEqual(empty.samples, [])
const catalog = Array.from({ length: 1000 }, (_, index) => ({
  id: `provider/model-${index}`, name: `测试模型 ${index}`, channel: index % 2 ? 'lobsterai' : 'kilo',
  vision: index % 3 === 0, reasoning: index % 5 === 0, routable: index % 7 !== 0,
  availability: index % 2 ? 'listed' : 'available',
}))
const baseline = structuredClone(catalog)
assert.equal(filterModels(catalog, {}).length, 1000)
assert.equal(filterModels(catalog, { search: '  PROVIDER/MODEL-999  ' })[0].id, catalog[999].id)
assert.equal(filterModels(catalog, { search: '测试模型 999' }).length, 1)
assert.equal(filterModels(catalog, { channel: 'eac' }).length, 0)
assert.ok(filterModels(catalog, { capability: 'text' }).every(model => !model.vision))
const combined = filterModels(catalog, { channel: 'lobsterai', capability: 'reasoning', availability: 'listed', access: 'routable' })
assert.ok(combined.length > 0)
assert.ok(combined.every(model => model.channel === 'lobsterai' && model.reasoning && model.routable && model.availability === 'listed'))
assert.equal(filterModels(catalog, { channel: 'lobsterai', availability: 'available' }).length, 0)
assert.equal(filterModels(catalog, { access: 'hidden' }).length + filterModels(catalog, { access: 'routable' }).length, catalog.length)
assert.equal(filterModels([{ id: 'unknown', name: '未知状态', routable: false }], { availability: 'unknown' }).length, 1)
assert.deepEqual(catalog, baseline, '视图筛选不得改变目录、公开状态或模型开关')
const usageRows = Array.from({ length: 47 }, (_, index) => ({
  model: `fixture/usage-${index}`, name: `用量模型 ${index}`, calls: index + 1, turns: index,
  input: index * 10, output: (46 - index) * 20, failedTurns: index % 4,
}))
const usageBaseline = structuredClone(usageRows)
const first = usageModels(usageRows)
assert.equal(first.total, 47)
assert.equal(first.pages, 3)
assert.equal(first.rows.length, 20)
assert.equal(first.rows[0].model, 'fixture/usage-46')
assert.equal(usageModels(usageRows, { page: 3 }).rows.length, 7)
assert.equal(usageModels(usageRows, { page: 999 }).page, 3)
assert.equal(usageModels(usageRows, { page: -1 }).page, 1)
assert.equal(usageModels([], { page: 3 }).page, 1)
assert.equal(usageModels(usageRows, { search: '  FIXTURE/USAGE-46  ', page: 3 }).rows[0].model, 'fixture/usage-46')
assert.equal(usageModels(usageRows, { search: '用量模型 46' }).total, 1)
assert.equal(usageModels(usageRows, { search: '没有这个模型' }).total, 0)
assert.equal(usageModels(usageRows, { sort: 'tokens' }).rows[0].model, 'fixture/usage-0')
assert.equal(usageModels(usageRows, { sort: 'failedTurns' }).rows[0].failedTurns, 3)
assert.equal(usageModels(usageRows, { sort: 'name' }).rows[0].name, '用量模型 0')
assert.deepEqual(usageRows, usageBaseline, '筛选排序不得修改累计统计')
const series = [{ day: '2025-12-31', total: 18 }, { day: '2026-01-02', total: 7 }, { day: '2026-01-03', total: 999 }]
const seriesBaseline = structuredClone(series)
assert.deepEqual(usageDays(series, 3, new Date(2026, 0, 2, 1)), [
  { day: '2025-12-31', total: 18 }, { day: '2026-01-01', total: 0 }, { day: '2026-01-02', total: 7 },
])
assert.deepEqual(usageDays([], 1, new Date(2026, 9, 9)), [{ day: '2026-10-09', total: 0 }])
assert.equal(usageDays(series, 30, new Date(2026, 0, 2)).length, 30)
assert.deepEqual(series, seriesBaseline)
const sampleRows = [
  { model: 'fixture/sample-a', at: 1, ok: true, input: 10, output: 5 },
  { model: 'fixture/sample-b', at: 2, ok: false, code: 'TIMEOUT', recoveryId: 'recovery-7' },
  { model: 'fixture/sample-c', at: 3, ok: true, recovered: true, detail: 'Recovered fixture' },
]
const sampleBaseline = structuredClone(sampleRows)
assert.equal(usageSamples(sampleRows).rows[0].model, 'fixture/sample-c', '最近尝试按时间倒序')
assert.equal(usageSamples(sampleRows, { limit: 2 }).rows.length, 2)
assert.equal(usageSamples(sampleRows, { search: 'timeout' }).total, 1)
assert.equal(usageSamples(sampleRows, { search: 'recovery-7' }).rows[0].model, 'fixture/sample-b')
assert.equal(usageSamples(sampleRows, { search: 'recovered fixture' }).rows[0].model, 'fixture/sample-c')
assert.deepEqual(sampleRows, sampleBaseline, '尝试记录搜索不得修改原始样本')
// 跨夏令时不能按固定 24 小时回退；本地日期在两个时区均应连续且不重复。
for (const timezone of ['Asia/Shanghai', 'America/New_York']) {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', `
    import assert from 'node:assert/strict'
    import { usageDays } from './packages/standalone/frontend/usage-data.mjs'
    assert.deepEqual(usageDays([], 3, new Date(2026, 2, 9, 1)).map(row => row.day),
      ['2026-03-07', '2026-03-08', '2026-03-09'])
  `], { cwd: new URL('../', import.meta.url), env: { ...process.env, TZ: timezone }, encoding: 'utf8' })
  assert.equal(result.status, 0, `${timezone}: ${result.stderr}`)
}
const cumulative = buildStats({
  requests: 50, failedRequests: 3, logical: { turns: 40, failed: 2, recovered: 4, estimated: true, models: {} },
  models: { old: { input: 9000, output: 1000, reasoning: 10, calls: 50, failed: 3 } },
  days: { '2026-01-01': { total: 18, models: {} } },
}, [])
assert.equal(cumulative.grand.input + cumulative.grand.output, 10000)
assert.equal(usageDays(cumulative.days, 14, new Date(2026, 9, 9)).reduce((sum, row) => sum + row.total, 0), 0)
assert.equal(cumulative.turns, 40)
assert.equal(cumulative.requests, 50)
assert.equal(cumulative.logicalEstimated, true)
assert.equal(cumulative.requestFailures, 3)
const savedSettings = {
  enabled: true, exposeRegionModels: true, streamRecovery: true, standaloneProbe: false, autoProbeModels: false,
  hideFreeModels: false, hideEacModels: false,
  visibilityPolicy: { mode: 'blocklist', hiddenLanes: [], visibleIds: [] },
  defaultMaxTokens: 32768, probeIntervalMinutes: 15,
  tlsCertPath: '', tlsKeyPath: '',
  freeLane: { maxTries: 3 },
}
const cleanDraft = settingsDraft(savedSettings)
assert.equal(settingsChanged(cleanDraft, savedSettings), false)
assert.deepEqual(validateSettingsDraft(cleanDraft).patch, {
  enabled: true, exposeRegionModels: true, streamRecovery: true, standaloneProbe: false, autoProbeModels: false,
  defaultMaxTokens: 32768, probeIntervalMinutes: 15,
  tlsCertPath: '', tlsKeyPath: '',
  freeLane: { maxTries: 3 },
})
for (const [field, valid, invalid] of [
  ['defaultMaxTokens', ['512', '131072', ' 8192 '], ['', ' ', '511', '131073', '512.5', 'NaN', 'Infinity']],
  ['probeIntervalMinutes', ['1', '1440', '12'], ['', ' ', '0', '1441', '1.5', 'NaN', 'Infinity']],
]) {
  for (const value of valid) {
    const result = validateSettingsDraft({ ...cleanDraft, [field]: value })
    assert.ok(result.patch, `${field}=${value} 应可保存`)
    assert.equal(result.patch[field], Number(value))
  }
  for (const value of invalid) {
    const result = validateSettingsDraft({ ...cleanDraft, [field]: value })
    assert.equal(result.patch, null, `${field}=${value} 不应提交`)
    assert.ok(result.errors[field])
  }
}
const bothInvalid = validateSettingsDraft({ ...cleanDraft, defaultMaxTokens: '', probeIntervalMinutes: '0' })
assert.equal(Object.keys(bothInvalid.errors).length, 2)
const relativeTls = validateSettingsDraft({ ...cleanDraft, tlsCertPath: 'certs/ofm.pem' })
assert.equal(relativeTls.patch, null, 'relative TLS paths must not be submitted')
assert.ok(relativeTls.errors.tlsCertPath)
const halfTls = validateSettingsDraft({ ...cleanDraft, tlsCertPath: 'C:\\certs\\ofm.pem' })
assert.equal(halfTls.patch, null, 'a half-configured TLS pair must not be submitted')
assert.ok(halfTls.errors.tlsCertPath)
assert.ok(validateSettingsDraft({
  ...cleanDraft, tlsCertPath: 'C:\\certs\\ofm.pem', tlsKeyPath: '/etc/ofm/ofm.key',
}).patch)
assert.ok(!Object.hasOwn(validateSettingsDraft({ ...cleanDraft, forwardKey: '不应进入请求' }).patch, 'forwardKey'))
const editedDraft = { ...cleanDraft, defaultMaxTokens: '8192', enabled: false }
assert.equal(settingsChanged(editedDraft, savedSettings), true)
const nextSaved = { ...savedSettings, probeIntervalMinutes: 12 }
assert.deepEqual(syncSettings({ saved: savedSettings, draft: cleanDraft }, nextSaved, false),
  { saved: nextSaved, draft: settingsDraft(nextSaved) }, '无修改时跟随后台')
const synchronized = syncSettings({ saved: savedSettings, draft: editedDraft }, nextSaved, false)
assert.deepEqual(synchronized.saved, nextSaved)
assert.deepEqual(synchronized.draft, editedDraft, '轮询更新基线，但不能覆盖草稿')
assert.deepEqual(syncSettings({ saved: savedSettings, draft: cleanDraft }, nextSaved, true).draft,
  cleanDraft, '保存期间即使草稿恰好等于旧基线，也不能被轮询覆盖')
assert.equal(settingsChanged(settingsDraft(synchronized.saved), synchronized.saved), false, '撤销恢复最新保存值')
assert.equal(settingsChanged({ ...editedDraft, defaultMaxTokens: '32768', enabled: true }, savedSettings), false,
  '改回原值不应继续提示未保存')
assert.deepEqual(savedSettings, {
  enabled: true, exposeRegionModels: true, streamRecovery: true, standaloneProbe: false, autoProbeModels: false,
  hideFreeModels: false, hideEacModels: false,
  visibilityPolicy: { mode: 'blocklist', hiddenLanes: [], visibleIds: [] },
  defaultMaxTokens: 32768, probeIntervalMinutes: 15,
  tlsCertPath: '', tlsKeyPath: '',
  freeLane: { maxTries: 3 },
}, '草稿操作不能改动输入配置')
await verifySettingsHost()
await verifyModelOperation()
verifyChannelFilters()
assert.deepEqual(
  mergeNativeRegistryEntry({ id: 'trae', version: '0.1.3', installed: false, updateAvailable: false }, undefined),
  { id: 'trae', version: '0.1.3', installed: false, updateAvailable: false },
)
assert.equal(
  mergeNativeRegistryEntry({ id: 'trae', version: '0.1.3', installed: false, updateAvailable: false }, { id: 'trae', version: '0.1.2', enabled: true }).updateAvailable,
  true,
  '已安装旧版原生包应标记可更新',
)
assert.equal(
  mergeNativeRegistryEntry({ id: 'trae', version: '0.1.3', installed: false, updateAvailable: false }, { id: 'trae', version: '0.1.3', enabled: false }).updateAvailable,
  false,
  '同版本原生包不应提示更新',
)
assert.equal(
  mergeNativeRegistryEntry({ id: 'trae', version: '0.1.2', installed: false, updateAvailable: false }, { id: 'trae', version: '0.1.10', enabled: true }).updateAvailable,
  false,
  '原生版本比较应遵循 semver 数值顺序（0.1.10 > 0.1.2）',
)
assert.equal(
  mergeNativeRegistryEntry({ id: 'trae', version: '0.1.3', pinnedVersion: '0.1.2', installed: false, updateAvailable: false }, { id: 'trae', version: '0.1.2', enabled: true }).updateAvailable,
  false,
  '已固定版本的原生包不应提示更新',
)
const clientSource = readClientSource()
assert.ok(clientSource.parts.some(part => part.name === 'src/semver.js'), '插件端必须复用共享 semver 模块')
const clientSemver = vm.runInNewContext(`${clientSource.parts.find(part => part.name === 'src/semver.js').bytes.toString('utf8')}\n({ compareVersions })`)
assert.equal(clientSemver.compareVersions('0.1.2', '0.1.10'), -1)

// 回归：桌面版 summary 合并与 EAC 免费渠道页必须筛选 channel === 'eac'（且排除已暂停的 eac_models/*），
// 不能误用 isEacModels 导致授权后「渠道模型」卡片恒为空态占位。
{
  const eacModelsCode = stripTypeScriptTypes(
    fs.readFileSync(new URL('../packages/standalone/frontend/eac-models.ts', import.meta.url), 'utf8'),
  ).replace(/^export /gm, '')
  const eacHelpers = vm.runInNewContext(
    `${eacModelsCode}\n({ isEacModels, isEacChannelModel, filterEacChannelModels, displayModelName, needsEacModelsAuth, EAC_STATUS_MAX_AGE_MS })`,
    { URL, Date },
  )
  const mergeStart = entrySource.indexOf('merge: (incoming, previous, changed) =>')
  const mergeEnd = entrySource.indexOf('stats: new Resource<Stats>', mergeStart)
  assert.ok(mergeStart > 0 && mergeEnd > mergeStart, 'app.tsx summary merge 必须可定位')
  const mergeRaw = entrySource.slice(mergeStart + 'merge: '.length, mergeEnd).replace(/\s*\}\s*\)\s*,\s*$/, '')
  const mergeExpr = stripTypeScriptTypes(`const merge = ${mergeRaw}\nmerge`)
  const mergeSummary = vm.runInNewContext(mergeExpr, {
    isEacModels: eacHelpers.isEacModels,
    filterEacChannelModels: eacHelpers.filterEacChannelModels,
  })
  const incomingCatalog = [
    { id: 'free/demo', name: 'Free Demo', channel: 'anonymous', routable: true },
    { id: 'trae/demo', name: 'TRAE Demo', channel: 'trae', routable: true },
    { id: 'openai/gpt-5.4', name: 'GPT-5.4', channel: 'eac', contextWindow: 128000, routable: true },
    { id: 'eac-managed/flash', name: 'Flash', channel: 'eac', routable: true },
    { id: 'eac_models/eac/paused-fixture', name: 'paused-fixture', providerId: 'eac_models', channel: 'aggregate', routable: true },
    { id: 'eac_models/eac/paused-on-eac', name: 'paused-on-eac', providerId: 'eac_models', channel: 'eac', routable: true },
  ]
  const freshAuth = { available: true, mode: 'worker', authorized: true, starred: true, checkedAt: Date.now() }
  const merged = mergeSummary({ settings: { enabled: true }, catalog: incomingCatalog, eacAuth: freshAuth }, undefined, false)
  assert.deepEqual(Array.from(merged.catalog, row => row.id), ['free/demo', 'trae/demo', 'openai/gpt-5.4', 'eac-managed/flash'],
    '主目录 catalog 须保留 channel === eac 供模型页/概览统计，同时排除已暂停的 eac_models/*')
  assert.deepEqual(Array.from(merged.eacCatalog, row => row.id), ['openai/gpt-5.4', 'eac-managed/flash'],
    'eacCatalog 须仅保留真实 EAC 免费渠道模型，不能误筛 isEacModels 或放行已暂停行')
  assert.deepEqual(Array.from(merged.eacPreview), [])

  const channelsSource = fs.readFileSync(new URL('../packages/standalone/frontend/channels.mjs', import.meta.url), 'utf8')
  const pageStart = channelsSource.indexOf('function EacPage(')
  const pageEnd = channelsSource.indexOf('\nlet root', pageStart)
  assert.ok(pageStart > 0 && pageEnd > pageStart, 'channels.mjs EacPage 必须可定位')
  const flattenText = node => {
    if (node == null || typeof node === 'boolean') return ''
    if (typeof node === 'string' || typeof node === 'number') return String(node)
    if (Array.isArray(node)) return node.map(flattenText).join(' ')
    return flattenText(node.children)
  }
  const collectNodes = (node, list = []) => {
    if (!node || typeof node !== 'object') return list
    if (Array.isArray(node)) { for (const item of node) collectNodes(item, list); return list }
    list.push(node)
    collectNodes(node.children, list)
    return list
  }
  const renderEacPage = summary => {
    let loginRefreshes = 0
    let summaryReloads = 0
    const reactStub = {
      Fragment: 'fragment',
      createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
      useState: initial => [typeof initial === 'function' ? initial() : initial, () => {}],
      useEffect: () => {},
    }
    const EacPage = vm.runInNewContext(`${channelsSource.slice(pageStart, pageEnd)}\nEacPage`, {
      React: reactStub,
      h: reactStub.createElement,
      t: bindT(key => key === 'tag.context' ? '上下文' : key),
      EacAuth: 'EacAuth',
      Tank: 'Tank',
      useEacLogin: () => ({ refresh: () => { loginRefreshes++ } }),
      usePool: () => ({ pool: null }),
      poolReading: () => null,
      capacityText: () => '',
      numLocale,
      formatCompact,
      displayModelName: eacHelpers.displayModelName,
      EAC_STATUS_MAX_AGE_MS: eacHelpers.EAC_STATUS_MAX_AGE_MS,
      filterEacChannelModels: eacHelpers.filterEacChannelModels,
      needsEacModelsAuth: eacHelpers.needsEacModelsAuth,
      window: { setTimeout: () => 0, clearTimeout: () => {} },
    })
    const tree = EacPage({ summary: { ...summary, reload: () => { summaryReloads++ } } })
    return { tree, text: flattenText(tree), nodes: collectNodes(tree), getCounts: () => ({ loginRefreshes, summaryReloads }) }
  }

  const authorizedView = renderEacPage(merged)
  const cards = authorizedView.nodes.filter(node => node.props?.className === 'ofm_card')
  assert.deepEqual(cards.map(node => node.props['data-model-id']), ['openai/gpt-5.4', 'eac-managed/flash'],
    '授权且 Star 有效时，EAC 免费渠道页应渲染真实渠道模型卡片')
  assert.ok(authorizedView.text.includes('GPT-5.4') && authorizedView.text.includes('gpt-5.4') && authorizedView.text.includes('128K'))
  assert.ok(authorizedView.text.includes('Flash') && authorizedView.text.includes('flash'))
  assert.ok(!authorizedView.text.includes('当前没有可用的 EAC 模型'), '有可用 EAC 模型时不得再显示空态占位')
  assert.ok(!authorizedView.text.includes('paused-fixture') && !authorizedView.text.includes('paused-on-eac'))
  const refreshButton = authorizedView.nodes.find(node => node.type === 'button' && flattenText(node) === '刷新模型')
  assert.ok(refreshButton, '渠道模型区应保留刷新按钮')
  refreshButton.props.onClick()
  assert.deepEqual(authorizedView.getCounts(), { loginRefreshes: 1, summaryReloads: 1 })

  for (const blockedAuth of [
    undefined,
    { available: true, mode: 'worker', authorized: false },
    { available: true, mode: 'worker', authorized: true, starred: false, checkedAt: Date.now() },
    { available: true, mode: 'worker', authorized: true, starred: true, unverified: true, checkedAt: Date.now() },
    { available: true, mode: 'worker', authorized: true, starred: true, checkedAt: Date.now() - 60_000 },
  ]) {
    const blockedView = renderEacPage({ ...merged, eacAuth: blockedAuth })
    assert.equal(blockedView.nodes.filter(node => node.props?.className === 'ofm_card').length, 0)
    assert.ok(blockedView.text.includes('当前没有可用的 EAC 模型'), '未授权或核验过期时应显示空态提示而非泄露模型')
  }

  const pausedOnlyView = renderEacPage({
    ...merged,
    eacCatalog: [{ id: 'eac_models/eac/paused-on-eac', name: 'paused-on-eac', providerId: 'eac_models', channel: 'eac' }],
  })
  assert.equal(pausedOnlyView.nodes.filter(node => node.props?.className === 'ofm_card').length, 0)
  assert.ok(pausedOnlyView.text.includes('当前没有可用的 EAC 模型'))
}

// 回归：本地工坊不再渲染「EAC 模型服务升级中，暂时不可用」占位卡片或顶部维护横幅，
// 纯托管空壳页面（review / research / vision）从导航隐藏，保留有本地能力的页面入口。
{
  const studioSource = fs.readFileSync(new URL('../packages/standalone/frontend/local-hub/index.tsx', import.meta.url), 'utf8')
  const structuredSource = fs.readFileSync(new URL('../packages/standalone/frontend/local-hub/pages/structured.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(studioSource, /lh-eac-preview|lh-eac-gate|lh\.eacModels\.maintenance/,
    '本地工坊入口不得保留 EAC 维护占位卡片或顶部横幅')
  assert.doesNotMatch(structuredSource, /lh\.eacModels\.maintenance/,
    '结构化校验页不得渲染 EAC 维护占位文案')
  const navStart = studioSource.indexOf('const navigation: StudioNavItem[] =')
  const navEnd = studioSource.indexOf('\nexport default function LocalStudio', navStart)
  const pausedStart = studioSource.indexOf('const pausedHostedPages =')
  const pausedEnd = studioSource.indexOf('\nfunction Studio(', pausedStart)
  assert.ok(navStart > 0 && navEnd > navStart && pausedStart > 0 && pausedEnd > pausedStart,
    '本地工坊导航与隐藏集合必须可定位')
  const navCode = stripTypeScriptTypes(`${studioSource.slice(navStart, navEnd)};\n${studioSource.slice(pausedStart, pausedEnd)};\n;({ navigation, pausedHostedPages })`)
  const { navigation, pausedHostedPages } = vm.runInNewContext(navCode, { Set })
  const allConnected = navigation.filter(item => !pausedHostedPages.has(item.id))
  const visibleIds = new Set(allConnected.map(item => item.id))
  for (const hidden of ['review', 'research', 'vision']) {
    assert.ok(!visibleIds.has(hidden), `纯托管空壳页面 ${hidden} 应从本地工坊导航隐藏`)
  }
  for (const kept of ['overview', 'models', 'router', 'guard', 'retrieval', 'structured', 'voice']) {
    assert.ok(visibleIds.has(kept), `具备本地能力的页面 ${kept} 应保留在本地工坊导航中`)
  }
  // 校验已构建的本地工坊前端分包也不包含维护占位 DOM class 或占位文案调用。
  const studioChunk = [...modules.values()].find(entry => entry.source.includes('data-testid":"local-studio"') || entry.source.includes('data-testid":"local-studio') || entry.source.includes('"local-studio"'))
  assert.ok(studioChunk, '独立端构建产物应包含本地工坊主分包')
  assert.ok(!studioChunk.source.includes('lh-eac-preview') && !studioChunk.source.includes('lh-eac-gate') && !studioChunk.source.includes('lh.eacModels.maintenance'),
    '已编译的本地工坊产物不得残留 EAC 维护占位')
}
console.log('standalone-frontend: 资源登记、四页面分包、模型筛选、统计日期分页、设置校验与草稿同步、迟到摘要及退出保存检查通过')
