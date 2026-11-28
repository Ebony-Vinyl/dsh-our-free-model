/**
 * 豆包登录 / 取消验收脚本（手动，不进入 CI）。
 *
 * 为什么单独放一个脚本：CI 没有真实桌面和豆包账号，扫码登录只能由人来完成；
 * 但“取消必须真的关掉浏览器”以及“profile 必须落在实例目录并按 ref 隔离”
 * 可以自动验收。
 *
 * 用法：
 *   node scripts/doubao-login-acceptance.mjs cancel
 *   node scripts/doubao-login-acceptance.mjs login
 *
 * - `cancel`：打开真实浏览器后取消，检查轮询结束、Chromium 进程退出、
 *   profile 目录位于临时实例目录下并按 ref 分开。
 * - `login`：打开浏览器等待人工扫码，成功后打印昵称，验证真实登录链路。
 *   需要桌面环境与可扫码的豆包 App。
 *
 * 环境变量：`DSH_DOUBAO_CHROME` 可指定 Chromium 路径；Linux 无桌面时可用
 * `xvfb-run -a node scripts/doubao-login-acceptance.mjs cancel`。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import esbuild from 'esbuild'

const root = new URL('..', import.meta.url).pathname
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-doubao-login-'))
// 构建产物必须留在仓库内：外置的 @deepseek-ai/cordis 需要从仓库 node_modules 解析。
const buildScratch = fs.mkdtempSync(path.join(root, 'scripts', '.doubao-login-build-'))
const outfile = path.join(buildScratch, 'doubao-auth.mjs')
const profileOutfile = path.join(buildScratch, 'doubao-profile.mjs')
await esbuild.build({
  entryPoints: [path.join(root, 'vendor/channel-pack/src/doubao-auth.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outfile,
  external: ['node:*', '@deepseek-ai/*'],
  logLevel: 'silent',
})
await esbuild.build({
  entryPoints: [path.join(root, 'vendor/channel-pack/src/doubao-profile.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outfile: profileOutfile,
  external: ['node:*'],
  logLevel: 'silent',
})
const { DoubaoAuth } = await import(pathToFileURL(outfile).href)
const { doubaoProfileDir } = await import(pathToFileURL(profileOutfile).href)

const refName = `DOUBAO_ACCEPTANCE_${Date.now()}`
const home = path.join(scratch, 'instance')
const profileRoot = path.join(home, 'doubao-browser')
const expectedProfileDir = doubaoProfileDir(home, refName, profileRoot)
fs.mkdirSync(home, { recursive: true })
const credentials = new Map()
const ctx = {
  profileContext: { home },
  get(name) { return name === 'profileContext' ? this.profileContext : undefined },
  reflect: { provide() {} },
  credentials: {
    resolve: async (ref) => credentials.has(ref) ? { value: credentials.get(ref) } : undefined,
    set: async (ref, value) => { credentials.set(ref, value); },
  },
  logger: console,
}
const auth = new DoubaoAuth(ctx, {
  profileDir: profileRoot,
  loginTimeoutMs: 20_000,
  pollIntervalMs: 500,
})
const started = await auth.startLogin({ refName })
console.log(`loginUrl: ${started.loginUrl}`)
console.log(`profile: ${expectedProfileDir}`)

const sleep = (ms) => new Promise(resolve => setTimeout(resolve, ms))
const processes = () => {
  try {
    return execFileSync('pgrep', ['-af', expectedProfileDir], { encoding: 'utf8' }).trim()
  } catch {
    return ''
  }
}

if (process.argv[2] === 'login') {
  console.log('请在浏览器中扫码；成功后等待输出昵称…')
  const result = await started.result
  const parsed = JSON.parse(result.access)
  console.log(`login ok: nickname=${parsed.nickname ?? '(none)'}`)
  auth.stop()
  fs.rmSync(scratch, { recursive: true, force: true })
  fs.rmSync(buildScratch, { recursive: true, force: true })
  process.exit(0)
}

try {
  // 等浏览器真正拉起，再取消；这样能覆盖“窗口已开 → 取消 → 进程退出”的路径。
  for (let i = 0; i < 30 && !fs.existsSync(expectedProfileDir); i += 1) await sleep(100)
  assert.ok(fs.existsSync(expectedProfileDir), `profile 目录没有创建：${expectedProfileDir}`)
  const browser = processes()
  assert.ok(browser.length > 0, '浏览器没有启动')
  const port = browser.match(/--remote-debugging-port=(\d+)/)?.[1]
  assert.ok(port, '浏览器没有开放 CDP 端口')
  let pageUrl = ''
  for (let i = 0; i < 40; i += 1) {
    const pages = await fetch(`http://127.0.0.1:${port}/json/list`).then(response => response.json()).catch(() => [])
    pageUrl = pages.find(page => page.type === 'page')?.url ?? ''
    if (pageUrl.includes('doubao.com')) break
    await sleep(100)
  }
  assert.match(pageUrl, /doubao\.com/, `登录页没有打开：${pageUrl}`)
  assert.equal(auth.cancelLogin(refName), true)
  await started.result.catch(() => {})
  await sleep(1_000)
  assert.equal(processes(), '', '取消后浏览器还在')
  console.log('ok  cancel: login page opened, browser exited, instance-scoped profile created')
} finally {
  auth.stop()
  fs.rmSync(scratch, { recursive: true, force: true })
  fs.rmSync(buildScratch, { recursive: true, force: true })
}
