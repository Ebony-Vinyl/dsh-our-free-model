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
  /** 429 软限流或频率超限（4011） → 短冷却（60s）。 */
  | 'soft-rate'
  /** 会话终止：refresh_token / access_token 失效 → 需重新登录。 */
  | 'session-dead'
  /** 配额超限（4008：ide_credits 耗尽）→ 等每日重置或签到。 */
  | 'quota-exceeded'
  /** 404 → 短冷却且不累计 errCount。 */
  | 'not-found'
  /** 5xx 上游故障。 */
  | 'server'
  /** 其他 4xx / 业务错误。 */
  | 'client'
  | 'body-too-large'

export function traeEmbeddedClientStatus(message: string): number | undefined {
  if (/\bEntryTooBig\b|request entity too large|payload too large/i.test(message)) return 413
  const match = /\b(?:http(?:\s+error)?|(?:error|status)\s*(?:code)?)\s*[:=]?\s*(4\d\d)\b/i.exec(message)
  const status = Number(match?.[1])
  return status >= 400 && status < 500 && status !== 408 && status !== 425 ? status : undefined
}

/**
 * 会话死亡标记。
 *
 * 对齐 Go 端 `sessionDeadMarkers`（`client.go:61`）。
 */
const SESSION_DEAD_MARKERS: readonly string[] = [
  'login', 'token 失效', 'token invalid', 'session', 'unauthorized', '401',
]

/**
 * Plan 权益不足标记。
 *
 * 1005 本身表示套餐拒绝，不依赖可为空的错误文案。
 */
const PLAN_LIMIT_MARKERS: readonly string[] = ['"code":1005', '1005']

/**
 * 配额超限标记（ide_credits 耗尽）。
 */
const QUOTA_EXCEEDED_MARKERS: readonly string[] = ['4008', '"code":4008', 'quota', 'exceeded the quota']

/**
 * 按 HTTP 状态码 + 响应体判定错误类别。
 *
 * 判定顺序（对齐 Go 端 `Classify` + `SOLOStreamError.Kind`）：
 *
 * 1. body 含 1005 → hard-plan
 * 2. body 含 4008 → quota-exceeded（**先于 4011**，见实现处说明）
 * 3. body 含 4011 → soft-rate（频率超限）
 * 4. HTTP 401 + body 含 session-dead 标记 → session-dead（或直接 401）
 * 5. HTTP 429 → soft-rate
 * 6. HTTP 404 → not-found
 * 7. >= 500 → server
 * 8. >= 400 → client
 * 9. 否则 none
 *
 * @param status HTTP 状态码
 * @param body 响应体原文（JSON 或纯文本均可，只做子串匹配）
 */
export function classifyTraeError(status: number, body: string): TraeErrorKind {
  const lower = body.toLowerCase()
  if (status < 500 && (status === 413 || traeEmbeddedClientStatus(body) === 413)) return 'body-too-large'

  // 1. Plan 权益不足
  for (const marker of PLAN_LIMIT_MARKERS) {
    if (body.includes(marker)) {
      return 'hard-plan'
    }
  }

  // 2. 配额超限（4008，ide_credits 耗尽）
  //
  // ⚠️ **必须排在 4011 之前**：两者可能同时出现在一个响应体里（网关把多个
  // 错误码拼在 msg 中）。`quota-exceeded` 需长冷却，`soft-rate` 只需短冷却 ——
  // 让较轻的类别抢先命中，会让一个已耗尽额度的账号在 60 秒后被反复重试，
  // 用户看到的却是「稍后再试」。更严重的分类必须优先。
  for (const marker of QUOTA_EXCEEDED_MARKERS) {
    if (body.includes(marker)) return 'quota-exceeded'
  }

  // 3. 频率超限（4011）
  if (body.includes('4011') || body.includes('"code":4011')) {
    return 'soft-rate'
  }

  // 4. Session 失效
  if (status === 401) {
    for (const marker of SESSION_DEAD_MARKERS) {
      if (lower.includes(marker.toLowerCase())) return 'session-dead'
    }
    return 'session-dead'
  }

  // 5. 429 软限流
  if (status === 429) return 'soft-rate'

  // 6. 404
  if (status === 404) return 'not-found'

  // 7. 5xx 上游故障
  if (status >= 500) return 'server'

  // 8. 其他 4xx
  if (status >= 400) return 'client'

  return 'none'
}

/**
 * 该类别是否应当触发「换下一个账号」。
 *
 * 除 `none` 和 `hard-plan` 外的类别换号。
 */
export function shouldRotateTraeAccount(kind: TraeErrorKind): boolean {
  return kind !== 'none' && kind !== 'hard-plan' && kind !== 'body-too-large'
}

/**
 * 该类别的失败是否应记为该模型的限流标记。
 *
 * 只包含真正需要冷却的类别：
 * - `soft-rate`：短冷却
 * - `not-found`：短冷却
 * - `quota-exceeded`：配额超限（长冷却）
 *
 * `session-dead` 与 `server` / `client` 不记限流标记——它们不是限流。
 */
export function recordsTraeRateLimit(kind: TraeErrorKind): boolean {
  return kind === 'soft-rate' || kind === 'not-found' || kind === 'quota-exceeded'
}

/**
 * 该类别是否属于终态（重试无意义，只能重新登录）。
 */
export function isTraeTerminalError(kind: TraeErrorKind): boolean {
  return kind === 'session-dead'
}

/**
 * 一次限流失败应冷却多久（#1183）。
 *
 * 三档，和 {@link classifyTraeError} 的类别一一对应：
 * - `quota-exceeded`（4008 积分耗尽）：**不能由本函数决定** —— 返回 `undefined`
 *   表示「调用方用次日重置时刻」，因为额度按日结算，短冷却只会让已耗尽的
 *   账号被反复重选。
 * - `soft-rate`（HTTP 429 / 流内 4011）：短冷却。有 `Retry-After` 头时**以头为准**，
 *   并夹在 [1s, 15min] —— 服务端给 2 小时不等于该锁 2 小时（实测并发 429 在
 *   分钟级就恢复，见 #1183 日志）；没有头退到 60s。
 * - `not-found`（404）：短冷却 60s（404 多半是模型下架/通道不存在，1 小时无意义）。
 */
export const TRAE_SOFT_RATE_COOLDOWN_MS = 60_000
export const TRAE_SOFT_RATE_MAX_COOLDOWN_MS = 15 * 60_000
export const TRAE_NOT_FOUND_COOLDOWN_MS = 60_000

export function traeRateLimitCooldownMs(
  kind: TraeErrorKind,
  retryAfterMs?: number,
): number | undefined {
  if (kind === 'quota-exceeded') return undefined
  if (!recordsTraeRateLimit(kind)) return undefined
  if (kind === 'not-found') return TRAE_NOT_FOUND_COOLDOWN_MS
  // soft-rate
  if (retryAfterMs !== undefined && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    return Math.min(TRAE_SOFT_RATE_MAX_COOLDOWN_MS, Math.max(1_000, Math.ceil(retryAfterMs)))
  }
  return TRAE_SOFT_RATE_COOLDOWN_MS
}
