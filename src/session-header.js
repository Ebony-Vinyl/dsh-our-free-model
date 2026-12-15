/**
 * 把 DSH 内核盖的会话 id 转发成 HTTP `session_id` 头，只针对本机渠道网关。
 *
 * ## 这修的是什么（实测，2026-12-15）
 *
 * TRAE 的计费账单（`/api/v1/commercial/get_session_usage`）只按**客户端注入的**
 * `session_id` 聚合，而 `TraeAdapter` 的缓存命中回查以 `options.sessionId` 为键。
 * 没有这个键，整条回查被静默跳过，SSE 里那个上游从不填的
 * `cache_read_input_tokens: 0` 就原样透出 —— 用户看到「命中率恒为 0」。
 *
 * ## 为什么断在路上，错过的是哪一环
 *
 * ```
 * DSH 内核 ──→ pi-ai ──→ HTTP ──→ 8326 网关 ──→ TRAE
 *    ↓           ↓         ↓          ↓
 *  盖 sessionId  ✅拿得到   ❌不发    ✅能读（网关侧已认这个头）
 * ```
 *
 * 两个宿主侧的既有行为把这条路堵死了：
 *
 * 1. `@earendil-works/pi-ai` 的 `detectCompat()` 把会话亲和头绑给了 OpenRouter：
 *
 *        sendSessionAffinityHeaders: isOpenRouter,   // 127.0.0.1:8326 → false
 *
 * 2. 宿主的 pi-ai 适配器包把这两个字段的 disposition 标成 `'withhold'`
 *    （见其 `src/catalog.ts` 的 `COMPLETIONS_COMPAT_GATE`）。`withhold` 的语义是
 *    「pi-ai 给具名厂商预留，手写路由不许配」—— 在 `cordis.patch.yml` 里加一行
 *    `sendSessionAffinityHeaders: true` 会被**静默丢弃**，不报错也不提示。
 *
 * 所以这条路只能由插件在宿主的 header waterfall 上补一发。
 *
 * ## 为什么这是正当来源，而不是「派生键」
 *
 * 值来自内核（`dsh-agent-loop` 的 `sessionId: this.session.id`），不是本插件编的：
 * 天然唯一、跨轮稳定、不会碰撞。刻意**不**做「首条消息哈希派生」——DSH 各会话
 * 共享同一段 system prompt，哈希必然碰撞，多个会话挤到同一个账单键上，适配器的
 * `singleTurn` 隔离一触发就再也查不到命中。也**不**随机生成：随机值查账单恒为空，
 * 只制造无效请求。
 *
 * ## 作用域：只补本机网关，不外泄
 *
 * - 指向本机回环 + 网关端口的路由 → 补（这是唯一需要它的场景）
 * - 插件的直连 provider（`trae` 等）→ 不补：适配器直接从 `options.sessionId`
 *   拿键，多一个 HTTP 头是噪音
 * - 任何外部端点 → 不补：内部会话 id 不该发给第三方
 *
 * @module src/session-header.js
 */

/**
 * 本机回环的各种写法。
 *
 * ⚠️ IPv6 两个写法都要留：`URL.hostname` 对 IPv6 字面量**保留方括号**
 * （`new URL('http://[::1]:8326/v1').hostname === '[::1]'`），取自
 * `Host` 头时又可能是裸 `::1`。漏掉任一个都会让 IPv6 回环静默失效。
 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

/**
 * 把值归一成可用的账单键，或 `undefined`。
 *
 * 判据与网关侧 `toGenerateOptions` 完全一致（字符串、trim 后非空、长度 ≤ 200）：
 * 提前挡掉注定被丢弃的值，免得发一个无效头。
 */
function normalizeSessionId(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= 200 ? trimmed : undefined
}

/**
 * 这个 `baseURL` 是否指向本机网关。
 *
 * 端口必须等于网关端口：只填了回环地址但端口不对（比如另一个本地推理服务）
 * 不该收到我们的会话 id。
 *
 * @param {unknown} baseURL 路由的 `baseURL`（宿主提供，形状不可信）
 * @param {number} gatewayPort 本机渠道网关监听的端口
 */
function targetsGateway(baseURL, gatewayPort) {
  if (typeof baseURL !== 'string' || baseURL.length === 0) return false
  let parsed
  try {
    parsed = new URL(baseURL)
  } catch {
    // 不是合法 URL（配置写错、相对路径）→ 不当成网关，原样放行。
    return false
  }
  if (!LOOPBACK_HOSTS.has(parsed.hostname)) return false
  const port = parsed.port === ''
    ? (parsed.protocol === 'https:' ? '443' : '80')
    : parsed.port
  return port === String(gatewayPort)
}

/**
 * 建一个「往请求头补会话键」的函数。
 *
 * @param {object} options
 * @param {number} options.gatewayPort 本机渠道网关端口
 * @returns {(request: unknown, headers: unknown) => boolean}
 *   返回 `true` 表示确实写入了头，`false` 表示按条件跳过（都不抛错）。
 */
export function createSessionHeaderAttacher({ gatewayPort }) {
  return function attachSessionHeader(request, headers) {
    // waterfall 的入参形状由宿主定义，做防御性读取：任一环节不符预期就原样
    // 放行。这个函数在请求关键路径上，抛错会让整轮推理失败。
    if (typeof request !== 'object' || request === null) return false
    if (typeof headers?.set !== 'function') return false
    const sessionId = normalizeSessionId(request.sessionId)
    if (sessionId === undefined) return false
    if (!targetsGateway(request.baseURL, gatewayPort)) return false
    headers.set('session_id', sessionId)
    return true
  }
}
