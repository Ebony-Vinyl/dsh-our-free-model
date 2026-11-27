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
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

import { Service } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import type { Context } from '@deepseek-ai/cordis'

import type { AccountPool } from './account-pool.js'
import type { DoubaoProduct } from './doubao-product.js'
import { DOUBAO } from './doubao-product.js'
import {
  DOUBAO_CORE_COOKIES,
  DOUBAO_COOKIE_DOMAIN_RE,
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
  /** 独立 profile 目录覆盖（默认 `~/.dsh/doubao-browser`）。 */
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

/** 登录 profile 目录名。 */
const PROFILE_DIR_NAME = 'doubao-browser'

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
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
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
  const child = spawn(options.binary, [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${options.profileDir}`,
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-features=TranslateUI',
    options.loginUrl,
  ], { stdio: 'ignore' })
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
    killBrowser(child)
  }
}

/** 关掉我们启动的那个浏览器；杀不掉也不算错（进程可能已经自行退出）。 */
function killBrowser(child: ChildProcess): void {
  try {
    if (!child.killed) child.kill()
  } catch {
    // 忽略
  }
}

/** 豆包认证服务。 */
export class DoubaoAuth extends Service {
  readonly product: DoubaoProduct
  readonly credentialRefName: string

  private readonly options: DoubaoAuthOptions
  private readonly fetcher: typeof fetch
  /** 当前登录流程的取消开关；新登录开始前先取消旧的，避免两个窗口同时抢写凭据。 */
  private activeLogin: AbortController | undefined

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
    this.activeLogin?.abort(new Error('新的登录已开始'))
    const controller = new AbortController()
    this.activeLogin = controller
    const loginUrl = `${this.product.origin}/chat/`
    const signal = controller.signal

    const result = (async (): Promise<{ access: string }> => {
      const credential = await this.obtainCredential(signal)
      const nickname = await this.fetchNickname(credential).catch(() => undefined)
      const payload: DoubaoCredential = nickname === undefined ? credential : { ...credential, nickname }
      await this.ctx.credentials.set(credentialRef(options.refName), JSON.stringify(payload))
      if (this.activeLogin === controller) this.activeLogin = undefined
      return { access: JSON.stringify(payload) }
    })()
    // 结果可能早于调用方 `await` 就落定（例如凭据已存在、或用户立刻关窗），
    // 先挂空处理器避免 Node 的 unhandledRejection 告警；真实错误仍交给消费者。
    result.catch(() => {})
    return {
      loginUrl,
      result,
      close: () => controller.abort(new Error('用户取消了登录')),
    }
  }

  /** 取得 cookie：环境变量 > 浏览器扫码。 */
  private async obtainCredential(signal: AbortSignal): Promise<DoubaoCredential> {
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
    const profileDir = this.options.profileDir ?? join(homedir(), '.dsh', PROFILE_DIR_NAME)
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

  /** 读账号昵称（失败不影响登录：展示名可以先用占位 id）。 */
  private async fetchNickname(credential: DoubaoCredential): Promise<string | undefined> {
    const response = await this.fetcher(`${this.product.origin}${this.product.accountPath}`, {
      headers: doubaoHeaders(credential),
      signal: AbortSignal.timeout(this.product.requestTimeoutMs),
    })
    if (!response.ok) return undefined
    const payload = await response.json().catch(() => undefined)
    return parseDoubaoNickname(payload)
  }

  /** 落盘凭据（手动 cookie / 测试路径）。 */
  async persistLogin(credential: DoubaoCredential, options: { refName: string }): Promise<void> {
    await this.ctx.credentials.set(credentialRef(options.refName), JSON.stringify(credential))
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
    this.activeLogin?.abort(new Error('服务已停止'))
    this.activeLogin = undefined
  }
}
