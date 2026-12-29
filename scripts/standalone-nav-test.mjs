/**
 * The sidebar is the only list of core pages — nothing may restate it.
 *
 * 「模型工作台」在 2.7.1 里是个死入口：侧边栏有这一项，`App` 的 `host.navigate`
 * 却拿另一份手写数组当白名单，`navigate('workspace')` 被 `includes` 直接短路，
 * 于是点击无反应、无报错、无 loading（#678）。
 *
 * 现在页面集合由两部分组成：`CORE_NAVIGATION` 的侧边栏条目，以及 `/summary`
 * 返回的插件页。`pageIdsFor` 把两者拼成唯一的白名单，`App` 只调用它，不再自己
 * 写第二份数组。插件页是运行时数据，因此这里校验的是：
 *
 * 1. 核心导航没有重复条目，每项都有 id；
 * 2. `navigationPages` 从 `CORE_NAVIGATION` 推导；
 * 3. `pageIdsFor` 同时包含核心页与插件页；
 * 4. `app.tsx` 使用 `pageIdsFor` 而不是手写白名单。
 *
 * 纯静态检查：不需要浏览器，也不构建前端产物。
 *
 * Run: node scripts/standalone-nav-test.mjs
 */
import assert from 'node:assert/strict'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.join(fileURLToPath(new URL('..', import.meta.url)))
const frontend = path.join(root, 'packages', 'standalone', 'frontend')
const read = rel => fs.readFileSync(path.join(frontend, rel), 'utf8')

let checks = 0
const check = (name, run) => {
  checks++
  run()
  console.log(`ok  ${name}`)
}

const shell = read('components/shell.tsx')
const app = read('app.tsx')

check('the core navigation is a single declared list', () => {
  assert.match(shell, /const CORE_NAVIGATION: NavGroup\[\] = \[/)
  assert.match(shell, /export const navigationPages: Page\[\] = CORE_NAVIGATION\.flatMap/)
})

check('the core navigation has no duplicate ids and every entry names one', () => {
  const block = /const CORE_NAVIGATION: NavGroup\[\] = \[([\s\S]*?)\n\]/.exec(shell)
  assert.ok(block, 'CORE_NAVIGATION must be a literal array')
  const ids = [...block[1].matchAll(/\bid:\s*'([a-z-]+)'/g)].map(match => match[1])
  assert.ok(ids.length > 0)
  assert.equal(new Set(ids).size, ids.length, `duplicated: ${ids.filter((id, index) => ids.indexOf(id) !== index).join(', ')}`)
  assert.ok(ids.includes('plugins'), 'the plugin center must be reachable from the core sidebar')
})

check('pageIdsFor appends plugin pages to the core whitelist', () => {
  assert.match(shell, /export function pageIdsFor\(pluginPages: PluginPage\[\] = \[\]\): Page\[\]/)
  assert.match(shell, /return \[\.\.\.navigationPages, \.\.\.pluginPages\.map\(page => page\.id\)\]/)
})

check('the sidebar renders plugin pages from the summary, not a hardcoded list', () => {
  assert.match(shell, /pluginPages: PluginPage\[\] = \[\]/)
  assert.match(shell, /label: t\('nav\.pluginsGroup'\)/)
  assert.match(shell, /items: pluginPages\.map\(entry => \(\{ id: entry\.id, name: entry\.title, icon: pageIcon\(entry\.icon\) \}\)\)/)
})

check('App navigates against the derived list', () => {
  assert.match(app, /pageIdsFor/)
  assert.match(app, /const target = next === 'local-models' \|\| next === 'multimodal-studio' \? 'local-hub' : next/)
  assert.match(app, /pageIds\.includes\(target\)/)
  assert.match(app, /navigate\(target\)/)
  assert.doesNotMatch(app, /navigationPages\.includes/)
})

check('App resolves a plugin page to the sandbox host', () => {
  assert.match(app, /pluginPages\.find\(entry => entry\.id === name\)/)
  assert.match(app, /pages\['plugin-page'\]\.Component/)
})

check('the feedback entry is behind its switch and not in the core sidebar', () => {
  const block = /const CORE_NAVIGATION: NavGroup\[\] = \[([\s\S]*?)\n\]/.exec(shell)
  assert.ok(block, 'CORE_NAVIGATION must be a literal array')
  assert.equal(block[1].includes("id: 'feedback'"), false, 'feedback must not be in the core sidebar')
  assert.match(shell, /export const FEEDBACK_ENABLED = true/)
  assert.match(shell, /FEEDBACK_ENABLED\s*\?\s*\[\{ id: 'feedback'/) // page stays behind the switch
  assert.match(app, /name === 'feedback'.*content = FEEDBACK_ENABLED \? <Component .* : null/) // route cannot outlive the entry
})

check('the top bar, feedback card and palette share one community dialog outside the sidebar', () => {
  assert.doesNotMatch(shell, /id: 'community'/)
  assert.match(shell, /className="community-trigger".*onClick=\{onCommunity\}/)
  for (const component of ['Topbar', 'CommandPalette', 'PageStage']) {
    assert.match(app, new RegExp('<' + component + ' .*?onCommunity=\\{openCommunity\\}'))
  }
  assert.match(app, /communityOpen && <CommunityDialog/)
  assert.match(read('feedback.tsx'), /className="fb-community" onClick=\{onCommunity\}/)
  assert.match(read('runtime/command-palette.tsx'), /id: 'action:community'.*action: onCommunity/)
})

console.log(`\nok ${checks}/${checks} navigation invariants hold`)
