/**
 * TRAE（字节跳动 TRAE IDE）每日签到与积分余额。
 *
 * ## 数据来源
 *
 * 本模块重构自 trae-mate 的 `checkin.rs` + `credits.rs`，并已按官方
 * TRAE CN 1.107.1 客户端的签到路径校正请求形态（issue #1342）：
 *
 * - **请求头**：3.4.38 官方 status 抓包的 29 个头（Market/VSCode、版本/包类型、
 *   区域/请求 ID、渠道、设备与 TTNet 追踪头），见 {@link traeCheckinHeaders}
 * - **设备身份稳定**：每个账号的 `X-Device-Id` 基于 user_id 确定性派生 15 位数字
 * - **body 含 `req_source`**（官方 3.4.38 = 1），status 与 claim 都是 POST
 * - **积分余额 body 含 `require_usage: true`**
 * - **错误分类与冷却**：PlanLimit/SoftRate/SessionDead 等有冷却时间
 *
 * ## 签到
 *
 * 状态查询：
 *   POST /trae/api/v2/ug/checkin_credits/status → body {"req_source": 1}
 *   响应: { checked_in: bool, credits: int64, enable: bool }
 *
 * 领取：
 *   POST /trae/api/v2/ug/checkin_credits/claim → body {"req_source": 1}
 *   响应: { code: 0, message: "success" }
 *
 * ## 积分余额
 *
 *   POST /trae/api/v2/pay/ide_user_ent_usage
 *   body {"require_usage": true, "req_source": 1}
 *   响应: { user_entitlement_pack_list: [ ... ] }
 *   remain = ∑(credits_limit - credits_amount)
 *
 * ## 公共约定（与另三套协议一致）
 *
 * - `claimAll` / `status` **处理该 provider 下的全部账号，含已停用**
 * - 逐账号**顺序执行**（并发易触发风控），单个账号失败不中断整批
 * - 返回同一个 `ClaimOutcome` / `CreditBalance` 判别联合
 */

import {
  TRAE_CHECKIN_CLAIM_PATH,
  TRAE_CHECKIN_STATUS_PATH,
  TRAE_ENT_USAGE_PATH,
  TRAE_REQ_SOURCE,
  TRAE_REQUEST_TIMEOUT_MS,
  traeCheckinHeaders,
  type TraeCredential,
} from './trae.js'
import type { TraeProduct } from './trae-product.js'
import { TRAE_EDGE_BLOCKED_STATUS, traeErrorFields } from './trae-errors.js'
import type { CheckinStatus, ClaimOutcome, CreditBalance, CreditPackage } from './credits.js'

// ── 错误分类与冷却时间（对齐 trae-mate `cooldown.rs`）──

/**
 * 签到错误分类，每类对应不同冷却策略。
 */
export interface TraeCheckinError {
  type: string     // PlanLimit | SoftRate | SessionDead | Identity | EdgeBlocked | NotFound | Server | Client | BusinessError | Unknown
  cooldownSecs: number // -1=永久, 0=不冷却, >0=冷却秒数
}

/** 账号在签到接口被上游认证拒绝时返回的原文（#1328）。 */
const TRAE_CHECKIN_AUTH_MARKER = 'not able to authenticate you'

/** 边缘节点拒绝（HTTP 444）的有限冷却时间；不自动重试。 */
export const TRAE_EDGE_BLOCKED_COOLDOWN_SECS = 300

/**
 * 分类签到错误，返回类型与冷却时间。
 *
 * 对齐 trae-mate `cooldown.rs:classify_error`：
 * - 200 + code=1005 → PlanLimit, 43200s (12h)
 * - HTTP 429 → SoftRate, 60s
 * - HTTP 401 → SessionDead, 永久
 * - HTTP 404 → NotFound, 60s
 * - 5xx → Server, 600s
 * - HTTP 444 → EdgeBlocked, 300s（边缘层拒绝，不是登录失效）
 * - 其余响应含明确认证拒绝文案 → Identity, 60s
 * - 其余 4xx → Client, 600s
 * - 业务码非0 → BusinessError, 300s
 * - 成功/无码 → Unknown, 不冷却
 */
export function classifyTraeCheckinError(
  httpStatus: number,
  code: number | undefined,
  message = '',
): TraeCheckinError {
  if (httpStatus === 200 && code === 1005) {
    return { type: 'PlanLimit', cooldownSecs: 43_200 }
  }
  if (httpStatus === TRAE_EDGE_BLOCKED_STATUS) {
    return { type: 'EdgeBlocked', cooldownSecs: TRAE_EDGE_BLOCKED_COOLDOWN_SECS }
  }
  if (httpStatus === 401) {
    return { type: 'SessionDead', cooldownSecs: -1 }
  }
  if (httpStatus === 429) {
    return { type: 'SoftRate', cooldownSecs: 60 }
  }
  if (httpStatus === 404) {
    return { type: 'NotFound', cooldownSecs: 60 }
  }
  if (httpStatus >= 500 && httpStatus < 600) {
    return { type: 'Server', cooldownSecs: 600 }
  }
  // Only classify a server response. Network exceptions and explicit HTTP
  // rate, session and service failures have their own recovery policies.
  if (httpStatus >= 200 && (code === 1001 || message.toLowerCase().includes(TRAE_CHECKIN_AUTH_MARKER))) {
    return { type: 'Identity', cooldownSecs: 60 }
  }
  if (httpStatus >= 400 && httpStatus < 500) {
    return { type: 'Client', cooldownSecs: 600 }
  }
  if (code !== undefined && code !== 0) {
    return { type: 'BusinessError', cooldownSecs: 300 }
  }
  return { type: 'Unknown', cooldownSecs: 0 }
}

/**
 * 签到业务码 **9074**：「签到人数过多」。
 *
 * 保留此常量作为公开引用（供测试与 RPC 使用）。
 */
export const TRAE_CHECKIN_BUSY_CODE = 9074

// ── JSON 安全读取 ──

function readNumber(source: Record<string, unknown>, key: string): number {
  const value = source[key]
  return typeof value === 'number' && Number.isFinite(value) ? value : 0
}

function readString(source: Record<string, unknown>, key: string): string {
  const value = source[key]
  return typeof value === 'string' ? value : ''
}

/**
 * 读取业务码，兼容数字与字符串形态。
 *
 * ⚠️ 不能只 `typeof === 'number'`：后端在部分网关上以字符串 `"9074"` 返回，
 * 只认数字会误判为成功（code=0）。
 */
function checkinFields(body: Record<string, unknown>): { code: number; message: string } {
  const { code, message = '' } = traeErrorFields(body)
  if (code !== undefined) return { code, message }
  const metadata = body.ResponseMetadata as Record<string, unknown> | undefined
  const explicitError = (body.error != null && body.error !== '' && body.error !== false)
    || metadata?.Error != null || body.success === false
  const raw = body.code ?? body.Code
  const valid = raw === undefined || raw === 0 || (typeof raw === 'string' && raw.trim() === '0')
  return { code: explicitError || !valid ? -1 : 0, message }
}

// ── HTTP 请求 ──

/**
 * 发起一次 POST 请求（签到/积分共用）。
 *
 * 请求头由 {@link traeCheckinHeaders} 按官方客户端的签到路径构造；
 * `product` 提供设备与服务身份取值。用 `credential.uid` 作为 user_id
 * 来派生稳定的 15 位设备号。
 */
async function postJson(
  path: string,
  credential: TraeCredential,
  product: TraeProduct,
  body: string,
  fetcher: typeof fetch,
  userId: string | undefined,
): Promise<{ ok: true; body: Record<string, unknown>; httpStatus: number } | { ok: false; message: string; httpStatus: number; code?: number }> {
  const uid = userId ?? credential.uid
  if (uid.length === 0) {
    return { ok: false, message: '缺少 user_id，无法构造设备身份', httpStatus: 0 }
  }
  let httpStatus = 0
  try {
    const response = await fetcher(`https://api.trae.cn${path}`, {
      redirect: 'manual',
      method: 'POST',
      headers: traeCheckinHeaders(credential, product, uid),
      body,
      signal: AbortSignal.timeout(TRAE_REQUEST_TIMEOUT_MS),
    })
    httpStatus = response.status
    const text = await response.text()
    let parsed: unknown
    try {
      parsed = JSON.parse(text)
    } catch {
      return { ok: false, message: text, httpStatus }
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      return { ok: false, message: '响应不是对象', httpStatus }
    }
    const row = parsed as Record<string, unknown>
    if (!response.ok) {
      return { ok: false, httpStatus, ...checkinFields(row) }
    }
    return { ok: true, body: row, httpStatus }
  } catch {
    // 读取正文中断也要保留已收到的 HTTP 拒绝，避免重复领取。
    return { ok: false, message: '无法读取签到响应', httpStatus }
  }
}

// ── 签到状态查询 ──

/**
 * 查询签到状态。
 */
export async function fetchTraeCheckinStatus(
  credential: TraeCredential,
  product: TraeProduct,
  fetcher: typeof fetch = fetch,
): Promise<CheckinStatus | null> {
  const result = await precheckTraeCheckin(credential, product, fetcher)
  return result && 'kind' in result ? null : result
}

type TraeCheckinFailure = Extract<ClaimOutcome, { kind: 'failed' }> & { errorType: string; cooldownSecs: number }

function checkinFailure(httpStatus: number, code: number | undefined, message: string): TraeCheckinFailure {
  const { type, cooldownSecs } = classifyTraeCheckinError(httpStatus, code, message)
  const reason = type === 'EdgeBlocked' ? '上游边缘节点拒绝了签到请求（可能是协议/设备指纹或风控拦截，不是登录失效），本次不会自动重试，请稍后再试'
    : type === 'Identity' || type === 'SessionDead' ? '签到认证被拒，请在官方客户端确认登录状态'
    : type === 'SoftRate' ? '签到过于频繁，请稍后再试'
    : type === 'PlanLimit' ? '当前套餐不支持签到'
    : code === TRAE_CHECKIN_BUSY_CODE ? '签到人数过多，请稍后再试'
    : httpStatus === 0 ? '无法连接签到服务，请检查网络'
    : '签到请求未成功，请稍后再试'
  const details = [httpStatus ? 'HTTP ' + httpStatus : '', code ? 'code=' + code : ''].filter(Boolean).join('，')
  return { kind: 'failed', code: code || -1, message: details ? reason + '（' + details + '）' : reason, errorType: type, cooldownSecs }
}

/** null 表示缺少可靠状态。明确的拒绝单独返回，禁止再发领取请求。 */
export async function precheckTraeCheckin(
  credential: TraeCredential,
  product: TraeProduct,
  fetcher: typeof fetch,
): Promise<CheckinStatus | TraeCheckinFailure | null> {
  const result = await postJson(TRAE_CHECKIN_STATUS_PATH, credential, product, JSON.stringify({ req_source: TRAE_REQ_SOURCE }), fetcher, credential.uid)
  const { code, message } = result.ok ? checkinFields(result.body) : result
  if (!result.ok && result.httpStatus === 0) return null
  if (!result.ok || result.httpStatus !== 200 || code || classifyTraeCheckinError(result.httpStatus, code, message).type === 'Identity') {
    return checkinFailure(result.httpStatus, code, message)
  }
  const body = result.body
  if (typeof body.enable !== 'boolean' || (body.enable && typeof body.checked_in !== 'boolean')) {
    return checkinFailure(result.httpStatus, undefined, '')
  }
  return {
    active: body.enable === true,
    todayCheckedIn: body.checked_in === true,
    ...typeof body.checked_in !== 'boolean' ? { todayUnknown: true as const } : {},
    streakDays: readNumber(body, 'streak_days') || 0,
    dailyCredit: readNumber(body, 'credits') || 0,
    todayCredit: 0,
    isStreakDay: false,
    totalCredits: readNumber(body, 'total_credits') || 0,
    checkinDates: [],
    activityName: '',
    themeName: '',
    endTime: '',
  }
}

// ── 签到领取 ──

/**
 * 执行签到领取。
 *
 * 对齐官方客户端 `_requestCheckinCredits` 的请求形态（issue #1342），
 * 相对 trae-mate 的差异：
 *
 * 1. **请求头**：3.4.38 官方 29 头（Market/VSCode、版本、渠道、设备、TTNet）
 * 2. **设备身份**：基于 `credential.uid` 确定性派生，每个账号独立稳定
 * 3. **Body**：`{"req_source":1}`
 * 4. 领取只发送一次，成功须回读当日签到状态确认。中断不能证明领取没有生效。
 * 5. **错误分类**：返回分类信息供调用方做冷却
 *
 * @param userId 可选的手动 user_id（默认用 credential.uid）
 */
export async function claimTraeDailyCheckin(
  credential: TraeCredential,
  product: TraeProduct,
  fetcher: typeof fetch = fetch,
  generation = 0,
  onRotate?: (nextGeneration: number) => void | Promise<void>,
  userId?: string,
  _retryCount = 0,
): Promise<ClaimOutcome & { errorType?: string; cooldownSecs?: number }> {
  const uid = userId ?? credential.uid
  const response = await postJson(TRAE_CHECKIN_CLAIM_PATH, credential, product, JSON.stringify({ req_source: TRAE_REQ_SOURCE }), fetcher, uid)
  const pending = { kind: 'unconfirmed' as const, coversToday: false, message: '未确认今日签到到账，请稍后刷新状态' }
  if (!response.ok) {
    // 服务端可能已受理。空 204、非 JSON 或读取中断均不能证明领取失败。
    if (response.httpStatus === 0 || (response.httpStatus >= 200 && response.httpStatus < 300)) return pending
    return checkinFailure(response.httpStatus, response.code, response.message)
  }
  const body = response.body
  const { code, message } = checkinFields(body)
  if (code !== 0 || classifyTraeCheckinError(response.httpStatus, code, message).type === 'Identity') {
    return checkinFailure(response.httpStatus, code, message)
  }
  if (response.httpStatus !== 200) return pending
  // 领取接口对重复请求也可能返回 success。只计一次明确确认的积分，不能把两种奖励字段相加。
  const status = await fetchTraeCheckinStatus(credential, product, fetcher)
  if (!status?.active || !status.todayCheckedIn) return pending
  const credit = [readNumber(body, 'credits'), readNumber(body, 'extra_credits'), status.dailyCredit].find(value => value > 0) ?? 0
  return { kind: 'claimed', credit, streakDays: status.streakDays, isStreakDay: false }
}

// ── 积分余额查询 ──

/**
 * 查询积分余额（对齐 trae-mate `calc_remaining_credits`）。
 *
 * 请求形态与签到相同：客户端的设备头 + 基于 user_id 的设备身份。
 * body 使用 `{"require_usage": true, "req_source": 1}`。
 */
export async function fetchTraeCreditBalance(
  credential: TraeCredential,
  product: TraeProduct,
  fetcher: typeof fetch = fetch,
): Promise<CreditBalance | null> {
  const result = await postJson(
    TRAE_ENT_USAGE_PATH,
    credential,
    product,
    JSON.stringify({ require_usage: true, req_source: TRAE_REQ_SOURCE }),
    fetcher,
    credential.uid,
  )
  if (!result.ok) return null
  const body = result.body
  const packList = body.user_entitlement_pack_list
  if (!Array.isArray(packList) || packList.length === 0) return null

  const packages: CreditPackage[] = []
  let total = 0
  let expiredTotal = 0

  for (const item of packList) {
    if (typeof item !== 'object' || item === null) continue
    const entry = item as Record<string, unknown>
    const base = entry.entitlement_base_info as Record<string, unknown> | undefined
    if (typeof base !== 'object' || base === null) continue
    const quota = base.quota as Record<string, unknown> | undefined
    if (typeof quota !== 'object' || quota === null) continue
    const creditsLimit = readNumber(quota, 'credits_limit')
    if (creditsLimit <= 0) continue

    const usage = entry.usage as Record<string, unknown> | undefined
    const used = typeof usage === 'object' && usage !== null
      ? readNumber(usage, 'credits_amount')
      : 0

    // 到期时间（2026-09-29 抓包取证，推翻早前"起始日期+31天"的推断方案）：
    // 服务端在**条目级**直接下发 `expire_time` —— **秒级** Unix 时间戳
    // （实测 1790783999 = 2026-09-30 23:59:59，与官方 UI "2026/09/30 23:59 到期"
    // 逐条吻合：每月登录赠送 500 的 1790783999、三个签到包的 10/28·29·30）。
    // ⚠️ 秒 → 毫秒必须 ×1000；不乘会让显示落在 1970 年。
    // `base_info.end_time` 与它同值（备用来源），`yearly_expire_time` 实测恒 0
    // 不取。拿不到（0/缺失）就不设置 deductionEndTime（前端显示"永久"）。
    const expireSec = readNumber(entry, 'expire_time')
    const deductionEndMs = expireSec > 0 ? expireSec * 1000 : undefined

    const pkg: CreditPackage = {
      // ⚠️ 包名用 `display_desc`（实测"每月登录赠送"/"签到奖励"/"免费"），
      // 不是 `base.name` —— 后者实测为 undefined，旧代码全部回退成了"资源包"。
      name: readString(base, 'display_desc') || readString(entry, 'display_desc') || '资源包',
      unit: 'credits',
      remaining: creditsLimit - used,
      total: creditsLimit,
      used,
      active: true,
      cycleStartTime: '',
      cycleEndTime: '',
      expiredTime: '',
      ...(deductionEndMs !== undefined ? { deductionEndTime: deductionEndMs } : {}),
    }
    packages.push(pkg)
    total += pkg.remaining
  }

  return { total, packages, expiredTotal }
}

// ── 处理器工厂（与 `channel-pack-rpc.ts` 协作）──

export function makeTraeCheckinStatusHandler(product: TraeProduct) {
  return async (credential: TraeCredential) => fetchTraeCheckinStatus(credential, product)
}

export function makeTraeClaimHandler(product: TraeProduct) {
  return async (credential: TraeCredential) => claimTraeDailyCheckin(credential, product)
}

export function makeTraeBalanceHandler(product: TraeProduct) {
  return async (credential: TraeCredential) => fetchTraeCreditBalance(credential, product)
}
