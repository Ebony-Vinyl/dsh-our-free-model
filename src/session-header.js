/**
 * DSH 的 pi-ai 请求头回调可读取内核的 sessionId。本机渠道网关需要它为
 * TRAE 回查缓存用量。缺省、外部端点、已配置会话头时均保持请求原样。
 * 不从提示词派生会话，也不为每个请求生成临时键。
 */
const LOOPBACK_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '[::1]'])

// HTTP 头使用可打印 ASCII，排除 Node 合并同名字段时使用的逗号。
function normalizeSessionId(value) {
  if (typeof value !== 'string') return undefined
  const trimmed = value.trim()
  return trimmed.length > 0 && trimmed.length <= 200 && !/[^\x20-\x7e]|,/.test(trimmed) ? trimmed : undefined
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
  if (!['http:', 'https:'].includes(parsed.protocol) || !LOOPBACK_HOSTS.has(parsed.hostname)) return false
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
    try {
      if (headers.has?.('session_id')) return false
      headers.set('session_id', sessionId)
      return true
    } catch {
      // A read-only Headers implementation should not interrupt generation.
      return false
    }
  }
}
