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
 * - `login`：打开浏览器等待人工扫码；凭据提交后继续跑一次**真实对话**和
 *   一次**真实工具调用**，覆盖扫码 → 落盘 → 对话 → tool-call 全链路。
 *   需要桌面环境与可扫码的豆包 App。
 *
 * 环境变量：`DSH_DOUBAO_CHROME` 可指定 Chromium 路径；`login` 模式默认给
 * 5 分钟扫码时间，可用 `DSH_DOUBAO_ACCEPTANCE_TIMEOUT_MS` 覆盖；Linux 无
 * 桌面时可用 `xvfb-run -a node scripts/doubao-login-acceptance.mjs cancel`。
 */
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import esbuild from 'esbuild'

const root = fileURLToPath(new URL('..', import.meta.url))
const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'ofm-doubao-login-'))
// 构建产物必须留在仓库内：外置的 @deepseek-ai/cordis 需要从仓库 node_modules 解析。
const buildScratch = fs.mkdtempSync(path.join(root, 'scripts', '.doubao-login-build-'))
const authOutfile = path.join(buildScratch, 'doubao-auth.mjs')
const profileOutfile = path.join(buildScratch, 'doubao-profile.mjs')
const adapterOutfile = path.join(buildScratch, 'doubao-adapter.mjs')
await esbuild.build({
  entryPoints: [path.join(root, 'vendor/channel-pack/src/doubao-auth.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outfile: authOutfile,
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
await esbuild.build({
  entryPoints: [path.join(root, 'vendor/channel-pack/src/doubao-adapter.ts')],
  bundle: true,
  format: 'esm',
  platform: 'node',
  target: 'node22',
  outfile: adapterOutfile,
  external: ['node:*', '@deepseek-ai/*'],
  logLevel: 'silent',
})
const { DoubaoAuth } = await import(pathToFileURL(authOutfile).href)
const { doubaoProfileDir } = await import(pathToFileURL(profileOutfile).href)
const { DoubaoAdapter } = await import(pathToFileURL(adapterOutfile).href)

const isLogin = process.argv[2] === 'login'
const humanTimeout = Number(process.env.DSH_DOUBAO_ACCEPTANCE_TIMEOUT_MS)
const loginTimeoutMs = isLogin && Number.isFinite(humanTimeout) && humanTimeout >= 60_000
  ? humanTimeout
  : isLogin ? 5 * 60_000 : 20_000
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
    set: async (ref, value) => { credentials.set(ref, value) },
    unset: async (ref) => { credentials.delete(ref) },
  },
  logger: console,
}
const auth = new DoubaoAuth(ctx, {
  profileDir: profileRoot,
  loginTimeoutMs,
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

/** 消费一次 adapter 流，返回所有 chunk。 */
async function collect(adapter, options) {
  const chunks = []
  for await (const chunk of adapter.stream(options)) chunks.push(chunk)
  return chunks
}

if (isLogin) {
  try {
    console.log('请在浏览器中扫码；成功后等待输出昵称、真实对话与工具调用结果…')
    const result = await started.result
    const credential = JSON.parse(result.access)
    assert.ok(credentials.has(refName), '凭据没有提交到 ctx.credentials')
    console.log(`login ok: nickname=${credential.nickname ?? '(none)'}`)

    const adapter = new DoubaoAdapter({
      resolveCredential: async () => credential,
      refresh: async () => {},
    })

    // 真实对话：只要上游接受并返回非空正文即可，不绑定具体措辞。
    const chatChunks = await collect(adapter, {
      provider: 'doubao',
      model: '0',
      system: '只回复一句简短中文确认，不要解释。',
      messages: [{ role: 'user', content: [{ type: 'text', text: '请回复：豆包链路正常' }] }],
    })
    const chatText = chatChunks
      .filter(chunk => chunk.type === 'text-delta')
      .map(chunk => chunk.text)
      .join('')
      .trim()
    assert.ok(chatText.length > 0, '真实对话没有返回正文')
    console.log(`chat ok: ${chatText.slice(0, 120)}`)

    // 真实工具调用：豆包只支持提示词模拟，这里强制模型走一次 tool-call 块。
    const toolChunks = await collect(adapter, {
      provider: 'doubao',
      model: '0',
      system: '你必须调用 acceptance_echo 工具，参数 text 必须是 "acceptance-ok"。不要输出正文，只发工具调用。',
      messages: [{ role: 'user', content: [{ type: 'text', text: '执行验收工具调用。' }] }],
      tools: [{
        name: 'acceptance_echo',
        description: '原样回显传入的 text，用于验收工具调用链路。',
        parameters: {
          type: 'object',
          properties: { text: { type: 'string' } },
          required: ['text'],
          additionalProperties: false,
        },
      }],
    })
    const toolCall = toolChunks.find(chunk => chunk.type === 'block-end'
      && chunk.block?.type === 'tool-call'
      && chunk.block.name === 'acceptance_echo')
    assert.ok(toolCall, `模型没有产生 acceptance_echo 工具调用；chunks=${JSON.stringify(toolChunks).slice(0, 500)}`)
    const args = JSON.parse(toolCall.block.arguments)
    assert.equal(args.text, 'acceptance-ok')
    console.log(`tool ok: acceptance_echo(${toolCall.block.arguments})`)
    console.log('ok  login+chat+tool: human QR login, credential commit, real chat and real tool call passed')
  } finally {
    auth.stop()
    fs.rmSync(scratch, { recursive: true, force: true })
    fs.rmSync(buildScratch, { recursive: true, force: true })
  }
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
  const outcome = await auth.cancelLogin(refName)
  assert.equal(outcome, 'cancelled', `取消应返回 cancelled，实际 ${outcome}`)
  await started.result.catch(() => {})
  await sleep(1_000)
  assert.equal(processes(), '', '取消后浏览器还在')
  assert.equal(credentials.has(refName), false, '取消后不应留下凭据')
  console.log('ok  cancel: login page opened, browser exited, no credential left, instance-scoped profile created')
} finally {
  auth.stop()
  fs.rmSync(scratch, { recursive: true, force: true })
  fs.rmSync(buildScratch, { recursive: true, force: true })
}
