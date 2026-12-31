/**
 * TRAE 上游错误分类。
 *
 * 移植自 `trae2api/internal/upstream/client.go:19-92`（Go）的 `Classify()`
 * 与 `solosse.go:60-68` 的 `Kind()`。
 *
 * ## 与 Go 版的差异：只移植分类，不移植自动冷却状态机
 *
 * 与 `lobsterai-errors.ts` 的 D2 设计哲学一致：只把 HTTP 状态码 + 响应体
 * 判定为有限几类，供上层决定「该换号还是该报错」。不在这里引入自动冷却
 * 或账号禁用——那属于 `AccountPool` 的 `modelRateLimits` + Channel Pack UI 的
 * 「重测/重置」按钮的职责范围。
 *
 * ## 限流标记的落点
 *
 * 换号循环中，调用方本模块外处理，在发现 `soft-rate` 等可冷却类别时
 * 调用 `accountPool.updateModelRateLimit(...)` 写入限流标记。
 */

/**
 * TRAE 上游错误类别。
 */
export type TraeErrorKind =
  /** 成功（HTTP < 400）。 */
  | 'none'
  /** Plan 权益不足（1005），不换号或冷却。 */
  | 'hard-plan'
  /** 429 软限流 → 短冷却（60s）。 */
  | 'soft-rate'
  /** 4011 设备或身份校验，不单凭业务码推断额度。 */
  | 'identity'
  /**
   * 4011 + `access_rejected [U002]`：上游明确拒绝本次访问。
   * 不换号、不写模型限流、不重试，直接终止本次请求。
   */
  | 'access-rejected'
  /** 会话终止：refresh_token / access_token 失效 → 需重新登录。 */
  | 'session-dead'
  /** 配额超限（4008：ide_credits 耗尽）→ 等每日重置或签到。 */
  | 'quota-exceeded'
  /** 404 → 短冷却且不累计 errCount。 */
  | 'not-found'
  /**
   * HTTP 444：上游边缘节点直接拒绝（协议/设备指纹/风控），不是登录失效。
   *
   * 该状态不进入账号冷却、不触发换号或自动重试；调用方应如实提示用户。
   */
  | 'edge-blocked'
  /** 5xx 上游故障。 */
  | 'server'
  /** 其他 4xx / 业务错误。 */
  | 'client'
  | 'body-too-large'

/** 上游边缘节点直接拒绝请求的 HTTP 状态码。 */
export const TRAE_EDGE_BLOCKED_STATUS = 444

export function traeEmbeddedClientStatus(message: string): number | undefined {
  if (/\bEntryTooBig\b|request entity too large|payload too large/i.test(message)) return 413
  let first: number | undefined
  for (const match of message.matchAll(/\b(?:http(?:\s+error)?|(?:error|status)\s*(?:code)?)\s*[:=]?\s*(4\d\d)\b/gi)) {
    const status = Number(match[1])
    if (status === 413) return status
    if (status !== 408 && status !== 425) first ??= status
  }
  return first
}

export interface TraeErrorFields {
  code?: number
  message?: string
}

function numericCode(value: unknown): number | undefined {
  const parsed = typeof value === 'string' && /^-?\d+$/.test(value.trim()) ? Number(value) : value
  return typeof parsed === 'number' && Number.isSafeInteger(parsed) ? parsed : undefined
}

const TRAE_REFUSALS = [1005, 4008, 4011]

function errorRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

/** 只展开 TRAE 的错误信封，不搜索请求编号、跟踪信息或调试对象。 */
export function traeErrorFields(row: Record<string, unknown>): TraeErrorFields {
  const metadata = errorRecord(row.ResponseMetadata)
  const sources = [errorRecord(metadata?.Error), errorRecord(row.error), row]
    .filter((source): source is Record<string, unknown> => source !== undefined)
  const rawCodes = sources.flatMap(source => [source.code, source.Code])
  const codes = rawCodes.map(numericCode).filter((code): code is number => code !== undefined && code !== 0)
  // 服务端的 HTTP 包装码 (如 403) 不应遮住真正的业务拒绝。
  const code = TRAE_REFUSALS.find(value => codes.includes(value)) ?? codes[0]
  const symbolic = rawCodes.filter(value => typeof value === 'string' && /^(?:insufficient_quota|quota_exceeded)$/i.test(value.trim()))
  const messages = [...sources.flatMap(source => [source.message, source.msg, source.Message, source.error]), ...symbolic]
    .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
  return { code, message: [...new Set(messages)].join(', ') || undefined }
}

export function parseTraeErrorBody(body: string): TraeErrorFields {
  let parsed: unknown
  try { parsed = JSON.parse(body) } catch { return { message: body } }
  if (parsed !== null && typeof parsed === 'object') return traeErrorFields(parsed as Record<string, unknown>)
  if (typeof parsed === 'number') return { code: numericCode(parsed) }
  return typeof parsed === 'string' ? { message: parsed } : {}
}

/** 纯文本只认独立的业务码或明确的 code=…，不截取编号、小数或带后缀的值。 */
function textBusinessCode(text: string): number | undefined {
  const codes = new Set<number>()
  const pattern = /(?:^|\b(?:error\s+)?code["']?\s*[:=]\s*["']?|\b(?:and|or)\s+|[,，/、]\s*)(1005|4008|4011)(?![\w.-])/gi
  for (const match of text.trim().matchAll(pattern)) codes.add(Number(match[1]))
  return TRAE_REFUSALS.find(code => codes.has(code))
}

/** 分类与账号轮换共用同一判据，明确的业务码字段优先于错误正文。 */
export function traeBusinessCode({ code, message = '' }: TraeErrorFields): number | undefined {
  return code !== undefined && TRAE_REFUSALS.includes(code) ? code : textBusinessCode(message)
}

export function isTraeAccessRejected({ code, message = '' }: TraeErrorFields): boolean {
  return code === 4011 && /^access_rejected\s+\[U002\]$/i.test(message.trim())
}

export function classifyTraeFields(status: number, { code, message = '' }: TraeErrorFields): TraeErrorKind {
  const embedded = traeEmbeddedClientStatus(message)
  if (status === 413 || (status < 500 && (embedded === 413 || code === 413))) return 'body-too-large'
  // 444 是边缘层拒绝，优先于响应体里的业务码；不能按普通 4xx 处理成登录失效。
  if (status === TRAE_EDGE_BLOCKED_STATUS || embedded === TRAE_EDGE_BLOCKED_STATUS) return 'edge-blocked'
  if (code === 4011 && /\bU002\b|^access_rejected/i.test(message)) {
    if (status === 401) return 'session-dead'
    if (status === 429) return 'soft-rate'
  }
  if (code === 4011 && /^(?:access_rejected(?:\s+\[U002\])?(?:\s*[:：-].*|\s+.*)?|U002\s*[:：-].+)$/i.test(message.trim())) {
    if (status === 403 || status === 200) return 'access-rejected'
    if (status >= 500) return 'server'
  }
  const businessCode = traeBusinessCode({ code, message })
  if (businessCode === 1005) return 'hard-plan'
  if (businessCode === 4008) return 'quota-exceeded'
  if (businessCode === 4011) return 'identity'
  // 5xx 的网关错误页可能只是在提及额度服务，不能由此锁定账号一小时。
  if (status < 500 && /quota/i.test(message)) return 'quota-exceeded'
  if (status === 401) return 'session-dead'
  if (status === 429 || (status < 400 && embedded === 429)) return 'soft-rate'
  if (status === 404) return 'not-found'
  if (status >= 500) return 'server'
  if (status >= 400) return 'client'
  return 'none'
}

export function classifyTraeError(status: number, body: string): TraeErrorKind {
  return classifyTraeFields(status, parseTraeErrorBody(body))
}

/**
 * 该类别是否应当触发「换下一个账号」。
 *
 * 除 `none`、`hard-plan`、`body-too-large`、`edge-blocked` 与 `access-rejected` 外的类别换号。
 */
export function shouldRotateTraeAccount(kind: TraeErrorKind): boolean {
  return kind !== 'none' && kind !== 'hard-plan' && kind !== 'body-too-large'
    && kind !== 'edge-blocked' && kind !== 'access-rejected'
}

/**
 * 该类别的失败是否应记为该模型的限流标记。
 *
 * 只包含真正需要冷却的类别：
 * - `identity` / `soft-rate`：短冷却
 * - `not-found`：短冷却
 * - `quota-exceeded`：配额超限（长冷却）
 *
 * `session-dead` 与 `server` / `client` 不记限流标记——它们不是限流。
 * `edge-blocked` 也不记：换号/冷却都无法改变边缘层对当前出口的判定。
 * `access-rejected` 也不记：明确的访问拒绝不是限流。
 */
export function recordsTraeRateLimit(kind: TraeErrorKind): boolean {
  return kind === 'identity' || kind === 'soft-rate' || kind === 'not-found' || kind === 'quota-exceeded'
}

/**
 * 该类别是否属于终态（重试无意义，只能重新登录）。
 */
export function isTraeTerminalError(kind: TraeErrorKind): boolean {
  return kind === 'session-dead'
}
