/** 渠道请求的代理选择；只传逐请求 dispatcher，不修改宿主全局 fetch。 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import path from 'node:path'
import { Dispatcher1Wrapper, type Dispatcher } from 'undici'
import { normalizeProxy } from './opencode.js'
import { createProxyDispatcher } from './opencode-proxy.js'
import { createDomesticDispatcher, domesticDirectEnabled, isDomesticUrl } from './domestic-direct.js'

export interface ChannelOutlet {
  active: () => boolean
  fetch: typeof fetch
}

interface WindowsProxy {
  server: string
  bypass: string
}

/** 解析手动系统代理；不执行 PAC 脚本，也不读取其它注册表配置。 */
export function parseWindowsProxy(output: string): WindowsProxy | undefined {
  const value = (name: string) => new RegExp(`^\\s*${name}\\s+REG_\\w+\\s+(.+)$`, 'mi').exec(output)?.[1]?.trim() ?? ''
  if (Number(value('ProxyEnable')) !== 1 || value('ProxyServer') === '') return undefined
  return { server: value('ProxyServer'), bypass: value('ProxyOverride') }
}

async function readWindowsProxy(): Promise<string> {
  const executable = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'reg.exe')
  try {
    const { stdout } = await promisify(execFile)(executable, [
      'query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings',
    ], { windowsHide: true, timeout: 2000, maxBuffer: 64 * 1024, encoding: 'utf8' })
    return stdout
  } catch {
    // 注册表键缺失是正常的无代理配置，不把启动失败传播给其它渠道。
    return ''
  }
}

function loopback(host: string): boolean {
  return host === 'localhost' || host.endsWith('.localhost') || host === '[::1]' || /^127(?:\.\d{1,3}){3}$/.test(host)
}

/** NO_PROXY 支持域名后缀、通配符、可选端口；系统例外另支持 <local>。 */
export function channelProxyBypassed(target: URL, patterns: string, windows = false): boolean {
  const hostname = target.hostname.toLowerCase()
  const port = target.port || (target.protocol === 'https:' ? '443' : '80')
  return patterns.split(/[;,\s]+/).filter(Boolean).some(raw => {
    let pattern = raw.toLowerCase()
    if (pattern === '*') return true
    if (windows && pattern === '<local>') return !hostname.includes('.') && !hostname.includes(':')
    const withPort = /^(.*):(\d+)$/.exec(pattern)
    if (withPort) {
      if (withPort[2] !== port) return false
      pattern = withPort[1]!
    }
    if (pattern.includes('*')) {
      const escaped = pattern.split('*').map(part => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('.*')
      return new RegExp(`^${escaped}$`, 'i').test(hostname)
    }
    const domain = pattern.replace(/^\./, '')
    return hostname === domain || (!windows && hostname.endsWith(`.${domain}`))
  })
}

function windowsProxyFor(target: URL, config: WindowsProxy): string | undefined {
  if (channelProxyBypassed(target, config.bypass, true)) return undefined
  if (!config.server.includes('=')) return config.server
  const entries = new Map(config.server.split(';').map(row => {
    const at = row.indexOf('=')
    return [row.slice(0, at).trim().toLowerCase(), row.slice(at + 1).trim()]
  }))
  const selected = entries.get(target.protocol.slice(0, -1))
  if (selected) return selected
  const socks = entries.get('socks')
  return socks ? `socks5://${socks.replace(/^socks5h?:\/\//, '')}` : undefined
}

/** 只显示路由类型和错误码，避免将代理密码、OAuth code 或令牌写进日志。 */
export class ChannelNetworkError extends Error {
  override name = 'ChannelNetworkError'
  /** DSH 的重试分类。不设则记为 UNKNOWN，而 UNKNOWN 不在重试白名单里； */
  /** 赋成白名单内的 TRANSPORT / TIMEOUT，瞬时网络抖动才会被重试。 */
  code?: string
}

function networkFailure(error: unknown, route: string): Error {
  if (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError')) return error
  const codes = new Set<string>()
  let current: unknown = error
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth++) {
    const record = current as { code?: unknown; cause?: unknown }
    if (typeof record.code === 'string' && /^[A-Z][A-Z0-9_]{1,80}$/.test(record.code)) codes.add(record.code)
    current = record.cause
  }
  const failure = new ChannelNetworkError(`渠道网络请求失败（${route}${codes.size ? `；${[...codes].join('、')}` : ''}）：请检查代理连通性后重试`, { cause: error })
  // DSH 的重试白名单是 EMPTY_RESPONSE / RATE_LIMIT / SERVER / TIMEOUT / TRANSPORT。
  // 这里之前没有 code，DSH 记为 UNKNOWN → 瞬时抖动不重试、整轮直接失败。
  failure.code = codes.has('ETIMEDOUT') ? 'TIMEOUT' : 'TRANSPORT'
  return failure
}

export interface ChannelFetchOptions {
  outlet?: ChannelOutlet
  /** 以下依赖可注入，用于离线验证，不读取测试机的真实代理配置。 */
  environment?: NodeJS.ProcessEnv
  platform?: NodeJS.Platform
  readSystemProxy?: () => Promise<string>
  fetchImpl?: typeof fetch
  dispatcherFor?: typeof createProxyDispatcher
  /**
   * 国内直连（fake-ip 绕行）的可注入 seam，全部可选、默认走真实实现：
   * - `domesticResolve`：真实 IP 解析（默认 DoH），测试可指向回环验证 DNS 接受度；
   * - `domesticConnect`：TLS/connect 选项（测试自签证书时用）；
   * - `domesticDispatcherFor`：整个 dispatcher 工厂（测试可注入带 destroy 间谍的
   *   替身，验证实例级清理）。返回的 dispatcher 归本实例所有、随 close() 销毁。
   */
  domesticResolve?: (hostname: string) => Promise<string>
  domesticConnect?: Record<string, unknown>
  domesticDispatcherFor?: () => Dispatcher
}

/** 实例 dispatcher 池里国内直连 Agent 的键（与代理 URL 键不冲突）。 */
const DOMESTIC_DISPATCHER_KEY = 'domestic-direct'

/** 一次挂载一个实例：插件出口 > 环境代理 > Windows 手动代理 > 直连。 */
export function createChannelFetch(options: ChannelFetchOptions = {}): { fetch: typeof fetch; close: () => Promise<void> } {
  const dispatchers = new Map<string, Dispatcher>()
  let system: Promise<WindowsProxy | undefined> | undefined
  let systemAt = 0
  let closed = false
  const fetchImpl: typeof fetch = (input, init) => (options.fetchImpl ?? globalThis.fetch)(input, init)
  const fetcher: typeof fetch = async (input, init) => {
    if (closed) throw new Error('渠道出网服务已停止')
    const target = new URL(input instanceof Request ? input.url : String(input))
    const signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    signal?.throwIfAborted()
    let route = '直连'
    try {
      // 本机请求不自动加代理；保留调用方明确指定的 dispatcher。
      if ((init as RequestInit & { dispatcher?: unknown })?.dispatcher !== undefined) {
        route = '调用方指定代理'
        return await fetchImpl(input, init)
      }
      if (loopback(target.hostname)) {
        return await fetchImpl(input, init)
      }
      if (options.outlet?.active()) {
        route = '插件出口代理'
        // relay 不允许自动跳转绕过选定出口。
        return await options.outlet.fetch(input, { ...init, redirect: 'error' })
      }
      const env = options.environment ?? process.env
      const envValue = (name: string) => env[name.toLowerCase()] ?? env[name]
      const proxy = (target.protocol === 'https:' ? envValue('HTTPS_PROXY') : envValue('HTTP_PROXY')) || envValue('ALL_PROXY')
      let address: string | undefined
      if (proxy) {
        route = '环境代理'
        if (!channelProxyBypassed(target, envValue('NO_PROXY') ?? '')) address = proxy
      } else if ((options.platform ?? process.platform) === 'win32') {
        if (!system || Date.now() - systemAt >= 30_000) {
          systemAt = Date.now()
          system = (options.readSystemProxy ?? readWindowsProxy)().then(parseWindowsProxy)
        }
        const config = await system
        signal?.throwIfAborted()
        if (closed) throw new Error('渠道出网服务已停止')
        if (config) { address = windowsProxyFor(target, config); route = 'Windows 系统代理' }
      }
      if (!address) {
        if (route !== '直连') route = '直连，代理例外或当前协议无代理'
        // fake-ip 透明代理会让「直连」也落到伪地址上（DNS 被劫持），国内渠道因此
        // 被送往海外节点、TLS 握手被重置。这里改用「DoH 真实 IP」的 dispatcher。
        //
        // ⚠️ 与代理路径同构：dispatcher 归**本实例**所有（存进 dispatchers、随
        // close() 销毁），请求仍经 **fetchImpl** 发出 —— 不绕过注入的取用实现，
        // 也不使用进程级全局 fetch/agent。只在「本已判定直连」且国内域名、开关
        // 打开、调用方未显式给 dispatcher 时接管，故不改变任何代理优先级。
        if (domesticDirectEnabled() && isDomesticUrl(input instanceof Request ? input.url : input)) {
          let domestic = dispatchers.get(DOMESTIC_DISPATCHER_KEY)
          if (!domestic) {
            domestic = options.domesticDispatcherFor
              ? options.domesticDispatcherFor()
              : new Dispatcher1Wrapper(createDomesticDispatcher({
                resolve: options.domesticResolve,
                connect: options.domesticConnect,
              }))
            dispatchers.set(DOMESTIC_DISPATCHER_KEY, domestic)
          }
          route = '国内直连（DoH 解析真实 IP）'
          return await fetchImpl(input, { ...init, dispatcher: domestic } as RequestInit)
        }
        return await fetchImpl(input, init)
      }
      // 环境代理允许省略 HTTP(S) 的默认端口；账号表单的解析器要求显式端口。
      const proxyUrl = new URL(address.includes('://') ? address : `http://${address}`)
      const authority = `${proxyUrl.hostname}:${proxyUrl.port || (proxyUrl.protocol === 'https:' ? '443' : proxyUrl.protocol.startsWith('socks') ? '1080' : '80')}`
      const auth = proxyUrl.username ? `${proxyUrl.username}${proxyUrl.password ? `:${proxyUrl.password}` : ''}@` : ''
      const parsed = normalizeProxy(`${proxyUrl.protocol}//${auth}${authority}`)
      if (!parsed.ok) throw new Error('代理地址无效')
      let dispatcher = dispatchers.get(parsed.proxy.url)
      if (!dispatcher) {
        // undici 8 的 handler 契约与 Node 22/24 内置 fetch 不同，使用官方兼容桥。
        dispatcher = options.dispatcherFor ? options.dispatcherFor(parsed.proxy) : new Dispatcher1Wrapper(createProxyDispatcher(parsed.proxy))
        dispatchers.set(parsed.proxy.url, dispatcher)
      }
      return await fetchImpl(input, { ...init, dispatcher } as RequestInit)
    } catch (error) {
      if (signal?.aborted) throw signal.reason
      throw networkFailure(error, route)
    }
  }
  return {
    fetch: fetcher,
    async close() {
      closed = true
      const all = [...dispatchers.values()]
      dispatchers.clear()
      await Promise.allSettled(all.map(dispatcher => dispatcher.destroy()))
    },
  }
}
