/**
 * 国内渠道在 fake-ip 透明代理下的真实 IP 直连 —— **以 dispatcher 形式提供**。
 *
 * ## 问题
 *
 * 代理以 fake-ip 模式接管 DNS 时（TUN + `198.18.0.0/15`），国内渠道域名被解析成
 * 伪地址、再按域名规则送往海外节点；国内服务校验来源地域，在 TLS 握手阶段重置
 * 连接。实测同机同出口只改解析结果：fake-ip → TLS 不建立；真实国内 IP → HTTP 200。
 *
 * ## 设计（回应 #873 审核）
 *
 * 本模块**不再**自带 fetch、也不缓存模块级 agent。它只提供一个
 * `createDomesticDispatcher()` 工厂：每次调用返回一个**新的** undici `Agent`，
 * 其 `connect.lookup` 先经 DoH 取真实 IP 再直连。调用方（`createChannelFetch`）
 * 把该 Agent 作为**实例拥有的** dispatcher 存进自己的池、随实例 `close()` 销毁，
 * 并**经 `fetchImpl` 发出请求** —— 与代理路径完全同构，因此：
 *
 * 1. 不绕过注入的 `fetchImpl`（测试替身照常生效）；
 * 2. 传输归实例所有、随实例清理，无进程级残留；
 * 3. DNS（`resolve`）与 TLS（`connect`）均可注入，离线即可验证真实解析/握手。
 *
 * 只对国内域名生效；海外域名与显式 dispatcher 的请求不接管（见 channel-fetch）。
 */
import { lookup as defaultLookup } from 'node:dns'
import { Agent, fetch as undiciFetch } from 'undici'

/**
 * 需要真实 IP 直连的国内渠道域名后缀。
 * 不含 `workbuddy.ai` —— 国际站点海外出口是正常路径，强制直连反而失败。
 */
const DOMESTIC_HOST =
  /(^|\.)(tencent\.com|codebuddy\.cn|qoder\.com\.cn|trae\.cn|trae\.com\.cn|huaweicloud\.com|sensenova\.cn|bigmodel\.cn|volces\.com|stepfun\.com|modelbest\.cn)$/i

/** DoH 单次超时；失败回退系统 DNS，不改变原有失败语义。 */
const DOH_TIMEOUT_MS = 8_000

/** AliDNS JSON 接口。IP 字面量，fake-ip 下仍可直连、不被劫持。 */
const DOH_ENDPOINT = 'https://223.5.5.5/resolve'

export function isDomesticHost(hostname: string): boolean {
  return DOMESTIC_HOST.test(hostname)
}

export function isDomesticUrl(input: string | URL): boolean {
  try {
    return isDomesticHost(new URL(String(input)).hostname)
  } catch {
    return false
  }
}

/** 开关：默认开启；`0`/`off`/`false` 关闭。 */
export function domesticDirectEnabled(): boolean {
  const flag = (process.env.OFM_DOMESTIC_DIRECT ?? '').trim().toLowerCase()
  return !(flag === '0' || flag === 'off' || flag === 'false')
}

/** DoH 查询 A 记录；失败抛出，由 lookup 回退系统解析。可被注入替换。 */
export async function resolveOverDoh(hostname: string): Promise<string> {
  const url = `${DOH_ENDPOINT}?name=${encodeURIComponent(hostname)}&type=A`
  const response = await undiciFetch(url, {
    headers: { accept: 'application/dns-json' },
    signal: AbortSignal.timeout(DOH_TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`DoH responded ${response.status}`)
  const payload = (await response.json()) as { Answer?: Array<{ type?: number; data?: string }> }
  const address = (payload.Answer ?? []).find(row => row.type === 1)?.data
  if (address === undefined || address === '') throw new Error(`DoH returned no A record for ${hostname}`)
  return address
}

export interface DomesticDispatcherOptions {
  /** 注入真实 IP 解析（默认 DoH）。测试可指向回环地址验证 DNS 接受度。 */
  resolve?: (hostname: string) => Promise<string>
  /** 注入 TLS/connect 选项（如测试自签证书的 rejectUnauthorized:false）。 */
  connect?: Record<string, unknown>
}

/**
 * 创建一个**新的**国内直连 Agent（无模块级缓存）。
 *
 * `connect.lookup`：国内域名先 `resolve`（默认 DoH）取真实 IP 再直连；
 * 解析失败回退系统 DNS。非国内域名直接系统 DNS。
 * 返回的 Agent 归调用方所有，由其负责 `destroy()`。
 */
export function createDomesticDispatcher(options: DomesticDispatcherOptions = {}): Agent {
  const resolve = options.resolve ?? resolveOverDoh
  const lookup = (
    hostname: string,
    opts: { all?: boolean; verbatim?: boolean } | ((...args: never[]) => void),
    callback?: (...args: never[]) => void,
  ): void => {
    const done = (typeof opts === 'function' ? opts : callback) as (...args: unknown[]) => void
    const o = (typeof opts === 'function' ? {} : opts) as { all?: boolean; verbatim?: boolean }
    const fallback = () => defaultLookup(hostname, o as never, done as never)
    if (!isDomesticHost(hostname)) {
      fallback()
      return
    }
    resolve(hostname)
      .then((address) => {
        if (o.all === true || o.verbatim === true) done(null, [{ address, family: 4 }])
        else done(null, address, 4)
      })
      .catch(fallback)
  }
  return new Agent({ connect: { ...options.connect, lookup: lookup as never } })
}
