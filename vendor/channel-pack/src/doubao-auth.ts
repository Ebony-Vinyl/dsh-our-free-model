/**
 * 豆包认证服务：**一次性浏览器扫码登录** + cookie 落盘。
 *
 * ## 为什么必须开浏览器，而不是「二维码接口 + 轮询」
 *
 * 豆包的登录态是 `passport` 域的 cookie 会话，而风控看的远不止 cookie：
 * 同一份 cookie 换一套 UA / Referer 就会被判成「脚本」（见
 * `doubao-product.ts` 文件头）。浏览器登录是唯一能同时拿到**真实 cookie 集合**
 * 和**该机器真实浏览器身份**的路径；插件据此把这台机器看成一个正常客户端。
 *
 * 大致的落地口径与客户端抓包一致：用**独立 profile** 打开
 * `https://www.doubao.com/chat/`，用户扫码之后从 CDP 读 `Storage.getCookies`，
 * 只要 4 个核心 cookie 齐了就立即落盘并关掉这个窗口。profile 独立的意义有两点：
 * 不碰用户日常浏览器；第二次登录可直接复用登录态（多数情况下不用再扫）。
 *
 * ## 为什么没有 refresh
 *
 * 豆包没有 refresh_token：会话就是 cookie。会话失效时唯一正确的动作是
 * **重新登录**，所以 `refresh()` 抛 `DoubaoRefreshTokenExpiredError`
 * （`name` 必须是 `'RefreshTokenExpiredError'`，见 `src/refresh.ts` 的终态判据），
 * 让续期调度器把它当终态而不是网络抖动无限重试。
 *
 * @module doubao-auth
 */

import { spawn, type ChildProcess } from 'node:child_process'
import { createServer } from 'node:net'
import { existsSync, mkdirSync, rmSync } from 'node:fs'
import { join } from 'node:path'

import { Service } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { Context } from '@deepseek-ai/cordis'

import type { AccountPool } from './account-pool.js'
import { resolveChannelPackHome } from './channel-pack-store.js'
import { doubaoProfileDir } from './doubao-profile.js'
import type { DoubaoProduct } from './doubao-product.js'
import { DOUBAO } from './doubao-product.js'
import {
  DOUBAO_CORE_COOKIES,
  DOUBAO_COOKIE_DOMAIN_RE,
  classifyDoubaoFailure,
  doubaoHeaders,
  joinCookieHeader,
  parseCookieHeader,
  parseDoubaoCredential,
  parseDoubaoNickname,
  type DoubaoCredential,
} from './doubao-protocol.js'

/** 登录流程句柄（与其它渠道的 `Started*LoginFlow` 同形，RPC 直接复用）。 */
export interface StartedDoubaoLoginFlow {
  /** 用户需要看到的地址（本渠道是浏览器里已经打开的那个页面）。 */
  loginUrl: string
  /** 登录完成后的 `{ access }`；`access` 是凭据 JSON。 */
  result: Promise<{ access: string }>
  /** 放弃本次登录（关掉轮询；浏览器窗口由用户自己关或超时收掉）。 */
  close: () => void
}

/** 取消登录的原子结果：已落盘 / 已取消 / 本来就没有在途流程。 */
export type DoubaoLoginOutcome = 'cancelled' | 'committed' | 'none'

/** 登录被取消（区别于网络失败、Cookie 失效等真实错误）。 */
export class DoubaoLoginCancelledError extends Error {
  constructor(message = '豆包登录已取消') {
    super(message)
    this.name = 'DoubaoLoginCancelledError'
  }
}

/** cookie 抓取结果。 */
interface DoubaoCookieCapture {
  cookies: Array<{ name: string; value: string; domain: string }>
}

/** 浏览器登录的可调参数（测试与宿主覆盖用）。 */
export interface DoubaoAuthOptions {
  product?: DoubaoProduct
  serviceName?: string
  /** 注入的 fetch（单测用）。 */
  fetchImpl?: typeof fetch
  /** 浏览器可执行文件覆盖（默认自动探测；等价于环境变量 `DSH_DOUBAO_CHROME`）。 */
  chromePath?: string
  /**
   * 登录 profile 根目录覆盖（默认 `<channel-pack 实例 home>/doubao-browser`）。
   *
   * 每个凭据 ref 仍会在该根目录下再分一个子目录，避免同实例多账号互相读到
   * 对方的 Cookie。生产调用方不要传，保留给单测 / 埋点。
   */
  profileDir?: string
  /** 登录总超时（默认 5 分钟）。 */
  loginTimeoutMs?: number
  /** 扫码轮询间隔（默认 2 秒）。 */
  pollIntervalMs?: number
}

/** 会话不能续期，必须重新登录。 */
export class DoubaoRefreshTokenExpiredError extends Error {
  constructor(message: string) {
    super(message)
    // ⚠️ 名字必须**恰好**是 `RefreshTokenExpiredError`：`src/refresh.ts` 用
    // `error.name === 'RefreshTokenExpiredError'` 判定终态，写成自定义前缀
    // 会让它落到文案正则兜底，改一次文案就静默退化成无限重试。
    this.name = 'RefreshTokenExpiredError'
  }
}

/** 环境变量里放整段 cookie（无浏览器 / 远程机器的手动兜底路径）。 */
const COOKIE_ENV = 'DSH_DOUBAO_COOKIE'

/** 轮询上限：5 分钟没扫码就放弃（用户可能已经走开）。 */
const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60_000

const DEFAULT_POLL_INTERVAL_MS = 2_000

/** 找到本机 Chromium 系浏览器（Chrome 优先，其次 Edge）。 */
export function findDoubaoBrowserBinary(): string | undefined {
  const override = process.env.DSH_DOUBAO_CHROME
  if (override !== undefined && override !== '' && existsSync(override)) return override
  const platform = process.platform
  const candidates: string[] = []
  if (platform === 'win32') {
    const programFiles = process.env['ProgramFiles'] ?? 'C:\\Program Files'
    const programFilesX86 = process.env['ProgramFiles(x86)'] ?? 'C:\\Program Files (x86)'
    const localAppData = process.env['LOCALAPPDATA'] ?? ''
    candidates.push(
      join(programFiles, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      join(programFilesX86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ...localAppData === '' ? [] : [join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe')],
      join(programFilesX86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      join(programFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    )
  } else if (platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Chromium.app/Contents/MacOS/Chromium',
    )
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/google-chrome-stable',
      '/usr/local/bin/google-chrome',
      '/usr/local/bin/google-chrome-stable',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/local/bin/chromium',
      '/usr/local/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
      '/snap/bin/chromium',
    )
  }
  return candidates.find((candidate) => existsSync(candidate))
}

/** 取一个空闲端口给 CDP 用。 */
function findFreePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      if (address === null || typeof address === 'string') {
        server.close()
        reject(new Error('无法分配本地端口'))
        return
      }
      const port = address.port
      server.close(() => resolve(port))
    })
  })
}

/** 极简 CDP 客户端：只要 `Storage.getCookies` 一个方法。 */
class CdpConnection {
  private constructor(
    private readonly socket: WebSocket,
    private readonly pending: Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>,
    private nextId: number,
  ) {}

  /** 连到 `ws://127.0.0.1:<port>/devtools/browser` 上给的地址。 */
  static connect(url: string, timeoutMs = 10_000): Promise<CdpConnection> {
    return new Promise((resolve, reject) => {
      const socket = new WebSocket(url)
      const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>()
      const connection = new CdpConnection(socket, pending, 1)
      const timer = setTimeout(() => {
        socket.close()
        reject(new Error('CDP 连接超时'))
      }, timeoutMs)
      socket.addEventListener('open', () => {
        clearTimeout(timer)
        resolve(connection)
      })
      socket.addEventListener('error', () => {
        clearTimeout(timer)
        reject(new Error('CDP 连接失败'))
      })
      socket.addEventListener('message', (event) => {
        const text = typeof event.data === 'string' ? event.data : ''
        if (text === '') return
        let message: { id?: number; result?: unknown; error?: { message?: string } }
        try {
          message = JSON.parse(text)
        } catch {
          return
        }
        if (typeof message.id !== 'number') return
        const entry = pending.get(message.id)
        if (entry === undefined) return
        pending.delete(message.id)
        if (message.error !== undefined) entry.reject(new Error(message.error.message ?? 'CDP 调用失败'))
        else entry.resolve(message.result)
      })
    })
  }

  /** 发一条 CDP 命令并等结果。 */
  call(method: string, params: Record<string, unknown> = {}): Promise<unknown> {
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      this.socket.send(JSON.stringify({ id, method, params }))
      setTimeout(() => {
        if (this.pending.delete(id)) reject(new Error(`CDP ${method} 超时`))
      }, 10_000)
    })
  }

  close(): void {
    try {
      this.socket.close()
    } catch {
      // 已断开就忽略
    }
  }
}

/** 等 CDP 端点就绪，返回浏览器级 WebSocket 地址。 */
async function waitForCdp(port: number, signal: AbortSignal, timeoutMs = 20_000): Promise<string> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    signal.throwIfAborted()
    try {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal })
      if (response.ok) {
        const body = await response.json() as { webSocketDebuggerUrl?: string }
        if (typeof body.webSocketDebuggerUrl === 'string') return body.webSocketDebuggerUrl
      }
    } catch {
      // 浏览器还在起，继续等
    }
    await sleep(500, signal)
  }
  throw new Error('浏览器没有开放调试端口（可能被安全软件拦截）')
}

/** 可中断睡眠。 */
function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(signal.reason ?? new Error('已取消'))
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = (): void => {
      clearTimeout(timer)
      reject(signal.reason ?? new Error('已取消'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

/** 读一次浏览器 cookie（只保留豆包域）。 */
async function readDoubaoCookies(connection: CdpConnection): Promise<DoubaoCookieCapture> {
  const result = await connection.call('Storage.getCookies') as {
    cookies?: Array<{ name?: unknown; value?: unknown; domain?: unknown }>
  }
  const cookies = (result.cookies ?? [])
    .filter((cookie): cookie is { name: string; value: string; domain: string } =>
      typeof cookie.name === 'string'
      && typeof cookie.value === 'string'
      && typeof cookie.domain === 'string'
      && DOUBAO_COOKIE_DOMAIN_RE.test(cookie.domain),
    )
  return { cookies }
}

/** cookie 列表 → 凭据骨架（缺核心项返回 undefined）。 */
export function captureToCredential(capture: DoubaoCookieCapture): DoubaoCredential | undefined {
  const pairs: Record<string, string> = {}
  for (const cookie of capture.cookies) {
    if (cookie.value === '') continue
    pairs[cookie.name] = cookie.value
  }
  const missing = DOUBAO_CORE_COOKIES.filter((name) => pairs[name] === undefined)
  if (missing.length > 0) return undefined
  return {
    version: 1,
    cookieHeader: joinCookieHeader(pairs),
    pairs,
    savedAt: Date.now(),
  }
}

/**
 * 打开浏览器让用户扫码，等 cookie 齐全后返回。
 *
 * 失败路径必须把浏览器关掉：否则每次登录失败都会在任务栏留下一个豆包窗口，
 * 用户不知道那是插件开的。
 */
async function runBrowserLogin(options: {
  binary: string
  profileDir: string
  loginUrl: string
  timeoutMs: number
  pollIntervalMs: number
  signal: AbortSignal
}): Promise<DoubaoCookieCapture> {
  const port = await findFreePort()
  // 嵌套的 ref 目录不会由 Chromium 自动创建；先按 0700 建好，既让
  // --user-data-dir 可用，也把 Cookie 库限制在当前用户可读。
  mkdirSync(options.profileDir, { recursive: true, mode: 0o700 })
  const child = spawn(options.binary, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${options.profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=TranslateUI',
    options.loginUrl,
  ], {
    stdio: 'ignore',
    // POSIX 下建独立进程组，取消时能连同 Chromium 的子进程一起收掉；
    // Windows 用 taskkill /T，不依赖进程组。
    detached: process.platform !== 'win32',
  })
  let connection: CdpConnection | undefined
  try {
    const wsUrl = await waitForCdp(port, options.signal)
    connection = await CdpConnection.connect(wsUrl)
    const deadline = Date.now() + options.timeoutMs
    while (Date.now() < deadline) {
      options.signal.throwIfAborted()
      const capture = await readDoubaoCookies(connection)
      const credential = captureToCredential(capture)
      if (credential !== undefined) return capture
      await sleep(options.pollIntervalMs, options.signal)
    }
    throw new Error('等待扫码超时（5 分钟内没有完成登录）')
  } finally {
    connection?.close()
    await killBrowser(child)
  }
}

/** 等子进程退出；超时也返回，避免取消流程被坏进程挂住。 */
function waitForExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      child.off('exit', done)
      resolve()
    }, timeoutMs)
    const done = (): void => {
      clearTimeout(timer)
      resolve()
    }
    child.once('exit', done)
  })
}

/** 关掉我们启动的那个浏览器；杀不掉也不算错（进程可能已经自行退出）。 */
async function killBrowser(child: ChildProcess): Promise<void> {
  const pid = child.pid
  if (pid === undefined || child.exitCode !== null || child.signalCode !== null) return
  if (process.platform === 'win32') {
    const killer = spawn('taskkill', ['/pid', String(pid), '/T', '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    })
    await waitForExit(killer, 2_000)
  } else {
    try {
      // 负 pid 表示整个进程组（spawn 时 detached: true 已建组）。
      process.kill(-pid, 'SIGTERM')
    } catch {
      try {
        child.kill()
      } catch {
        // 忽略
      }
    }
  }
  await waitForExit(child, 3_000)
}

/** 清掉失效的登录 profile；失败不影响随后抛出的可读错误。 */
function clearProfile(profileDir: string): void {
  try {
    rmSync(profileDir, { recursive: true, force: true })
  } catch {
    // 目录可能被占用；下一次登录仍会尝试清空 Cookie，不在这里阻断流程。
  }
}

/** 一次在途登录：控制器 + 收尾信号（新登录要等旧浏览器释放 profile 锁）。 */
interface ActiveDoubaoLogin {
  controller: AbortController
  settled: Promise<void>
  phase: 'running' | 'committed' | 'cancelled'
}

/** 豆包认证服务。 */
export class DoubaoAuth extends Service {
  readonly product: DoubaoProduct
  readonly credentialRefName: string

  private readonly options: DoubaoAuthOptions
  private readonly fetcher: typeof fetch
  /**
   * 在途登录按**凭据 ref** 分开：同实例可以同时添加多个豆包账号，但同一个 ref
   * 只能有一个窗口；不同 ref 的 profile 目录已经隔离，不会互相读 Cookie。
   */
  private readonly activeLogins = new Map<string, ActiveDoubaoLogin>()
  /**
   * 每个 ref 一条提交/取消的串行队列。
   *
   * 取消和凭据落盘都是异步的；如果只做「先查凭据、再删账号」两次独立读，
   * 登录恰好在这中间提交就会留下孤儿凭据。这里把「取消决定」与「最终提交」
   * 放进同一个互斥段，谁先进入谁赢：取消先进入 → 提交点看到 cancelled，
   * 不写凭据；提交先进入 → 取消看到 committed，不删账号。
   */
  private readonly loginLocks = new Map<string, Promise<void>>()
  /** 已提交过的 ref：活动项清掉后，取消仍能认出「已经成功，不要删账号」。 */
  private readonly committedRefs = new Set<string>()

  constructor(ctx: Context, options: DoubaoAuthOptions = {}) {
    const product = options.product ?? DOUBAO
    super(ctx, options.serviceName ?? `${product.id}Auth`)
    this.product = product
    this.credentialRefName = product.defaultCredentialRef
    this.options = options
    this.fetcher = options.fetchImpl ?? fetch
  }

  /** 默认凭据 ref（单凭据路径）。 */
  private defaultRef(): ReturnType<typeof credentialRef> {
    return credentialRef(this.credentialRefName)
  }

  /**
   * 开始一次登录：**立即**返回，浏览器在后台打开。
   *
   * 返回的 `loginUrl` 就是浏览器里已经打开的那个地址（用户不需要再点一次）；
   * 前端按既有 `login.poll` 轮询，凭据落盘即视为完成。
   */
  async startLogin(options: { refName: string }): Promise<StartedDoubaoLoginFlow> {
    const home = resolveChannelPackHome(this.ctx)
    if (home === undefined || home.trim() === '') {
      throw new Error('无法定位 Channel Pack 实例目录，不能安全创建豆包登录 profile')
    }
    const profileDir = doubaoProfileDir(home, options.refName, this.options.profileDir)
    const previous = this.activeLogins.get(options.refName)
    previous?.controller.abort(new Error('新的登录已开始'))
    const controller = new AbortController()
    let settle!: () => void
    const settled = new Promise<void>((resolve) => { settle = resolve })
    const active: ActiveDoubaoLogin = { controller, settled, phase: 'running' }
    this.activeLogins.set(options.refName, active)
    // 同一 ref 新开一轮登录后，旧的「已提交」状态不再代表当前流程。
    this.committedRefs.delete(options.refName)
    const loginUrl = `${this.product.origin}/chat/`
    const signal = controller.signal

    const result = (async (): Promise<{ access: string }> => {
      // 等旧窗口真正收尾，否则 Chromium 可能因为同一个 profile 的单例锁
      // 直接复用旧进程，取消语义就失效了。
      if (previous !== undefined) await previous.settled
      signal.throwIfAborted()
      let credential = await this.obtainCredential(signal, profileDir)
      let probe = await this.probeCredential(credential, signal)
      if (probe.authInvalid) {
        // profile 里残留的是已失效的旧 Cookie：清掉再真正打开一次二维码。
        clearProfile(profileDir)
        signal.throwIfAborted()
        credential = await this.obtainCredential(signal, profileDir)
        probe = await this.probeCredential(credential, signal)
        if (probe.authInvalid) throw new Error('豆包登录态校验失败，请重新发起登录并完成扫码')
      }
      signal.throwIfAborted()
      const payload: DoubaoCredential = probe.nickname === undefined ? credential : { ...credential, nickname: probe.nickname }
      return await this.commitCredential(options.refName, active, payload)
    })().catch((error: unknown) => {
      if (signal.aborted || active.phase === 'cancelled') throw new DoubaoLoginCancelledError()
      throw error
    }).finally(() => {
      settle()
      if (this.activeLogins.get(options.refName) === active) this.activeLogins.delete(options.refName)
    })
    // 结果可能早于调用方 `await` 就落定（例如凭据已存在、或用户立刻关窗），
    // 先挂空处理器避免 Node 的 unhandledRejection 告警；真实错误仍交给消费者。
    result.catch(() => {})
    return {
      loginUrl,
      result,
      close: () => { void this.cancelLogin(options.refName) },
    }
  }

  /** 在 ref 互斥段里执行；队列本身永不 reject，异常由本次调用方接收。 */
  private async withLoginLock<T>(refName: string, fn: () => Promise<T>): Promise<T> {
    const previous = this.loginLocks.get(refName) ?? Promise.resolve()
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    const tail = previous.then(() => gate)
    this.loginLocks.set(refName, tail)
    await previous
    try {
      return await fn()
    } finally {
      release()
      if (this.loginLocks.get(refName) === tail) this.loginLocks.delete(refName)
    }
  }

  /**
   * 最终提交点：与 `cancelLogin` 共用同一把 ref 锁。
   *
   * 进入锁后先看 phase：若取消已经先到，绝不写凭据；若本次先到，则落盘并标记
   * committed。落盘后再检查一次是为了覆盖 `stop()` 这种不经过锁的强制中止。
   */
  private async commitCredential(
    refName: string,
    active: ActiveDoubaoLogin,
    payload: DoubaoCredential,
  ): Promise<{ access: string }> {
    return this.withLoginLock(refName, async () => {
      if (active.phase !== 'running') throw new DoubaoLoginCancelledError()
      const value = JSON.stringify(payload)
      const key = credentialRef(refName)
      await this.ctx.credentials.set(key, value)
      if (active.phase !== 'running') {
        // 防御性回滚：不经过锁的强制中止也不能留下孤儿凭据。
        await this.ctx.credentials.unset?.(key)
        throw new DoubaoLoginCancelledError()
      }
      active.phase = 'committed'
      this.committedRefs.add(refName)
      return { access: value }
    })
  }

  /**
   * 取消某个 ref 的在途登录。
   *
   * 返回 `'cancelled'` 才表示「这次没有提交，可以安全删除占位账号」；
   * `'committed'` 表示扫码已经完成、凭据已落盘（取消来晚了，账号必须保留）；
   * `'none'` 表示没有在途流程，也没有已提交凭据。
   */
  async cancelLogin(refName: string): Promise<DoubaoLoginOutcome> {
    return this.withLoginLock(refName, async () => {
      if (this.committedRefs.has(refName)) return 'committed'
      const active = this.activeLogins.get(refName)
      if (active === undefined) {
        const resolved = await this.ctx.credentials.resolve(credentialRef(refName)).catch(() => undefined)
        if (resolved !== undefined) {
          this.committedRefs.add(refName)
          return 'committed'
        }
        return 'none'
      }
      if (active.phase === 'committed') return 'committed'
      if (active.phase === 'cancelled') return 'cancelled'
      active.phase = 'cancelled'
      active.controller.abort(new DoubaoLoginCancelledError())
      return 'cancelled'
    })
  }

  /** 取得 cookie：环境变量 > 浏览器扫码。 */
  private async obtainCredential(signal: AbortSignal, profileDir: string): Promise<DoubaoCredential> {
    const fromEnv = process.env[COOKIE_ENV]
    if (fromEnv !== undefined && fromEnv.trim() !== '') {
      const pairs = parseCookieHeader(fromEnv)
      const parsed = parseDoubaoCredential(JSON.stringify({
        version: 1,
        cookieHeader: joinCookieHeader(pairs),
        pairs,
        savedAt: Date.now(),
      }))
      if (parsed.credential === undefined) throw new Error(`环境变量 ${COOKIE_ENV} 不完整：${parsed.reason ?? ''}`)
      return parsed.credential
    }
    const binary = this.options.chromePath
      ?? process.env.DSH_DOUBAO_CHROME
      ?? findDoubaoBrowserBinary()
    if (binary === undefined || !existsSync(binary)) {
      throw new Error(
        '没有找到 Chrome / Edge。豆包登录需要浏览器扫码：请安装 Chrome，或把浏览器路径写进 '
        + 'DSH_DOUBAO_CHROME；也可以在启动 dsh 前设置 DSH_DOUBAO_COOKIE（整段 Cookie）跳过浏览器。',
      )
    }
    const load = await runBrowserLogin({
      binary,
      profileDir,
      loginUrl: `${this.product.origin}/chat/`,
      timeoutMs: this.options.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS,
      pollIntervalMs: this.options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS,
      signal,
    })
    const credential = captureToCredential(load)
    if (credential === undefined) throw new Error('浏览器里没有读到完整的豆包登录 cookie')
    return credential
  }

  /**
   * 用账号信息接口校验刚拿到的 Cookie 是否仍然有效。
   *
   * `runBrowserLogin` 在已有 profile 时会直接返回其中的 Cookie；如果不校验，
   * 一个过期会话也会被当成“登录成功”写进凭据。这里只把 401/403 与豆包
   * 明确的会话失效码判为无效；网络错误/5xx 视为“暂时无法确认”，保留凭据，
   * 避免把正常登录误杀。
   */
  private async probeCredential(credential: DoubaoCredential, signal?: AbortSignal): Promise<{ nickname?: string; authInvalid: boolean }> {
    let response: Response
    try {
      response = await this.fetcher(`${this.product.origin}${this.product.accountPath}`, {
        headers: doubaoHeaders(credential),
        signal: signal === undefined
          ? AbortSignal.timeout(this.product.requestTimeoutMs)
          : AbortSignal.any([signal, AbortSignal.timeout(this.product.requestTimeoutMs)]),
      })
    } catch {
      return { authInvalid: false }
    }
    if (response.redirected) {
      // 账号接口被重定向到登录页：Cookie 已经不能代表登录态。
      return { authInvalid: true }
    }
    const payload = await response.json().catch(() => undefined)
    const record = payload !== null && typeof payload === 'object' ? payload as Record<string, unknown> : undefined
    const code = typeof record?.status_code === 'number'
      ? record.status_code
      : typeof record?.code === 'number' ? record.code : undefined
    const message = typeof record?.status_msg === 'string'
      ? record.status_msg
      : typeof record?.message === 'string' ? record.message : undefined
    if (classifyDoubaoFailure({ status: response.status, code, message }).kind === 'auth') {
      return { authInvalid: true }
    }
    if (!response.ok) return { authInvalid: false }
    if (payload === undefined) {
      // 200 但不是 JSON：多半拿到的是登录页/风控页，不能当有效会话。
      return { authInvalid: true }
    }
    return { nickname: parseDoubaoNickname(payload), authInvalid: false }
  }

  /** 落盘凭据（手动 cookie / 测试路径）。 */
  async persistLogin(credential: DoubaoCredential, options: { refName: string }): Promise<void> {
    await this.ctx.credentials.set(credentialRef(options.refName), JSON.stringify(credential))
    this.committedRefs.add(options.refName)
  }

  /** 读指定 ref 的凭据。 */
  async resolveCredential(refName: string): Promise<DoubaoCredential | undefined> {
    const resolved = await this.ctx.credentials.resolve(credentialRef(refName))
    if (!resolved) return undefined
    return parseDoubaoCredential(resolved.value).credential
  }

  /**
   * 默认凭据续期：豆包没有可续期的材料，因此这里**必然**是终态错误。
   *
   * 抛而不是静默返回：续期调度器据此把账号标成「需重新登录」，比假装刷新过
   * 更诚实（后者会让用户看到「已刷新」但请求继续 401）。
   */
  async refresh(): Promise<void> {
    throw new DoubaoRefreshTokenExpiredError('豆包 cookie 会话不支持自动续期，请重新登录')
  }

  /** 指定 ref 的续期：同 {@link refresh}，并在有账号池时把 refreshable 置 false。 */
  async refreshAccountCredential(refName: string, pool?: AccountPool, accountId?: string): Promise<void> {
    if (pool !== undefined && accountId !== undefined && accountId !== '') {
      await pool.updateAccount(accountId, { refreshable: false }).catch(() => {})
    }
    throw new DoubaoRefreshTokenExpiredError(`豆包账号 ${refName} 的会话不能续期，请重新登录`)
  }

  /** 批量续期：豆包账号一律不可续期，只做标记，不发网络请求。 */
  async refreshAll(pool: AccountPool): Promise<void> {
    const accounts = await pool.listAccounts(this.product.id)
    for (const entry of accounts) {
      if (!entry.refreshable) continue
      await pool.updateAccount(entry.id, { refreshable: false }).catch(() => {})
    }
  }

  /** 退出时清掉在途登录，避免宿主关闭后还有窗口在等。 */
  stop(): void {
    for (const active of this.activeLogins.values()) {
      active.phase = 'cancelled'
      active.controller.abort(new DoubaoLoginCancelledError('服务已停止'))
    }
    this.activeLogins.clear()
  }
}
