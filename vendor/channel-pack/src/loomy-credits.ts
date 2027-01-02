/**
 * Loomy 积分：余额查询（只读）与工作区每日签到状态。
 *
 * ## 两个积分池
 *
 * Loomy 的积分**分成两个池、分开计算**：
 * - **永久积分**：注册相关奖励约 4000（`permanent`）
 * - **每日赠送池**：每天约 2000，**消耗后不回补**，需在官方客户端手动签到领取（`daily`）
 *
 * ## 工作区账本为权威来源（#1555）
 *
 * 旧网关接口 `GET https://loomyad.xunfei.cn/api/v1/points/records` 的 `dailyBalance`
 * 仍按「每日预授权额度 − 已用」返回，不反映工作区当日是否已签到；旧写接口
 * `POST /api/v1/points/first-login` 也已不再为工作区发放每日积分，只会返回
 * `alreadyProcessed: true` 误导用户。
 *
 * 实际余额与签到状态以工作区只读端点为准：
 * - `GET https://loomy.xunfei.cn/api/workspace/auth/points-summary`
 *   （`Authorization: Bearer <access_token>`）
 *   返回 `{ permanent, daily, dailyCheckIn: { status: 'available' | 'claimed' | 'inactive', amount, businessDate, resetsAt } }`
 * - 可用余额 = `permanent + daily`（未签到时 `daily` 为 0，不再误用旧 `dailyBalance`）。
 * - 每日签到接口需人机验证，因此 OFM 仅做**只读查询**并提示用户在 Loomy 官方客户端领取，
 *   不自动发起签到写请求。
 */

import type { CheckinStatus, ClaimOutcome, CreditBalance, CreditPackage } from './credits.js'
import {
  LOOMY_AUTH_ERROR_CODE,
  LOOMY_REQUEST_TIMEOUT_MS,
  LOOMY_WORKSPACE_API_BASE,
  parseLoomyEnvelope,
  type LoomyCredential,
} from './loomy.js'
import type { LoomyProduct } from './loomy-product.js'

/** 「一键签到」的语义说明（供 UI 提示用）。 */
export const LOOMY_DAILY_QUOTA_DESCRIPTION = '每日赠送额度（需在 Loomy 官方客户端签到领取，消耗后不回补）'

/** 当工作区 `dailyCheckIn.status === 'available'` 时的用户提示。 */
export const LOOMY_MANUAL_CHECKIN_HINT = '今日签到未领取，请在 Loomy 官方客户端领取'

/** 工作区每日签到状态。 */
export type LoomyDailyCheckInStatus = 'available' | 'claimed' | 'inactive'

/** 工作区 `points-summary` 返回的每日签到状态对象。 */
export interface LoomyDailyCheckIn {
  status: LoomyDailyCheckInStatus
  amount?: number
  businessDate?: string
  resetsAt?: string
}

/** 两个积分池的明细。 */
export interface LoomyCreditDetail {
  /** 永久积分（工作区 `permanent`，回退旧接口时为 `balance`）。 */
  permanent: number
  /** 每日赠送池可用余额（工作区 `daily`，未签到时为 0）。 */
  daily: number
  /** 永久 + 每日可用总额。 */
  total: number
  /** 每日额度上限（工作区 `dailyCheckIn.amount`，或旧接口 `dailyQuota`）。 */
  dailyQuota?: number
  /** 今日已消耗（旧接口兼容字段）。 */
  dailyConsumed?: number
  /** 每日额度所属业务日（`YYYY-MM-DD`）。 */
  dailyCycleDate?: string
  /** 工作区签到状态（仅工作区账本返回时存在）。 */
  dailyCheckIn?: LoomyDailyCheckIn
  /** 本次明细是否来自权威工作区账本 `points-summary`。 */
  fromWorkspace?: boolean
}

type WorkspaceSummaryResult =
  | { ok: true; detail: LoomyCreditDetail }
  | { ok: false; auth: boolean; code: string; message: string }

/**
 * 将 `fetchLoomyCheckinStatus` / `claimLoomyDailyQuota` 刚从工作区账本读回的权威明细
 * 关联到返回对象，避免 RPC 重复发请求，也不向 JSON 响应注入额外可枚举字段。
 */
const workspaceDetailByResult = new WeakMap<object, LoomyCreditDetail>()

/** 读取由本模块工作区账本查询附带的权威明细（未附带时返回 `null`）。 */
export function readLoomyWorkspaceDetail(result: object | null | undefined): LoomyCreditDetail | null {
  if (result === null || result === undefined || typeof result !== 'object') return null
  return workspaceDetailByResult.get(result) ?? null
}

/**
 * 判断工作区账本明细是否具备**权威可用**余额：
 * 必须来自 `GET /api/workspace/auth/points-summary`（`fromWorkspace === true`），
 * 且在遵守永久积分锁定的前提下存在正的可消费额度。
 */
export function hasSpendableLoomyWorkspaceBalance(
  detail: LoomyCreditDetail | null,
  options: { allowPermanent: boolean },
): boolean {
  if (detail === null || detail.fromWorkspace !== true) return false
  return options.allowPermanent ? detail.total > 0 : detail.daily > 0
}

/** 发一次旧业务请求并拆信封；失败返回结构化错误（余额查询不抛错）。 */
async function tryRequestLoomy<T>(
  credential: LoomyCredential,
  product: LoomyProduct,
  path: string,
  init: { method: string; body?: unknown },
  fetcher: typeof fetch,
): Promise<{ ok: true; data: T } | { ok: false; code: string; message: string }> {
  const headers: Record<string, string> = { Accept: 'application/json', token: credential.access_token }
  let payload: string | undefined
  if (init.body !== undefined) {
    headers['Content-Type'] = 'application/json'
    payload = JSON.stringify(init.body)
  }

  let response: Response
  try {
    response = await fetcher(`${product.apiBase}${path}`, {
      method: init.method,
      headers,
      ...payload === undefined ? {} : { body: payload },
      signal: AbortSignal.timeout(LOOMY_REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    return { ok: false, code: 'NETWORK', message: error instanceof Error ? error.message : String(error) }
  }

  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {})
    return { ok: false, code: `HTTP_${response.status}`, message: `请求失败（HTTP ${response.status}）` }
  }

  let parsed: unknown
  try {
    parsed = await response.json()
  } catch {
    return { ok: false, code: `HTTP_${response.status}`, message: `响应不是 JSON（HTTP ${response.status}）` }
  }

  const envelope = parseLoomyEnvelope<T>(parsed)
  if (!envelope.ok) {
    return { ok: false, code: envelope.code, message: envelope.message }
  }
  return { ok: true, data: envelope.data as T }
}

/** 把任意值读成有限数字；非法返回 undefined（不编造 0）。 */
function readNumber(value: unknown): number | undefined {
  if (typeof value === 'boolean' || value === null || value === undefined || value === '') return undefined
  const parsed = Number(value)
  return Number.isFinite(parsed) ? parsed : undefined
}

function readDailyCheckIn(raw: unknown): LoomyDailyCheckIn | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  const status = typeof record.status === 'string' ? record.status.trim().toLowerCase() : ''
  if (status !== 'available' && status !== 'claimed' && status !== 'inactive') return undefined
  return {
    status,
    amount: readNumber(record.amount),
    businessDate: typeof record.businessDate === 'string' && record.businessDate.length > 0
      ? record.businessDate
      : undefined,
    resetsAt: typeof record.resetsAt === 'string' && record.resetsAt.length > 0
      ? record.resetsAt
      : undefined,
  }
}

/**
 * 读取权威工作区积分汇总（**只读**，`GET /api/workspace/auth/points-summary`）。
 *
 * 兼容裸对象 `{ permanent, daily, dailyCheckIn }` 与信封 `{ code, data }` 两种形状。
 * 遇到 HTTP 401/403 或业务认证失败码 `100002`/`020002` 时标记 `auth: true` 快速失败，
 * 不回落到旧接口掩盖失效凭据。
 */
async function tryRequestLoomyWorkspacePointsSummary(
  credential: LoomyCredential,
  product: LoomyProduct,
  fetcher: typeof fetch,
): Promise<WorkspaceSummaryResult> {
  const base = product.workspaceApiBase ?? LOOMY_WORKSPACE_API_BASE
  let response: Response
  try {
    response = await fetcher(`${base}/auth/points-summary`, {
      method: 'GET',
      headers: {
        Accept: 'application/json',
        Authorization: `Bearer ${credential.access_token}`,
      },
      signal: AbortSignal.timeout(LOOMY_REQUEST_TIMEOUT_MS),
    })
  } catch (error) {
    return {
      ok: false,
      auth: false,
      code: 'NETWORK',
      message: error instanceof Error ? error.message : String(error),
    }
  }

  if (!response.ok) {
    await response.body?.cancel?.().catch(() => {})
    const auth = response.status === 401 || response.status === 403
    return {
      ok: false,
      auth,
      code: `HTTP_${response.status}`,
      message: auth ? '登录已失效，请重新登录' : `工作区积分查询失败（HTTP ${response.status}）`,
    }
  }

  let parsed: unknown
  try {
    parsed = await response.json()
  } catch {
    return {
      ok: false,
      auth: false,
      code: `HTTP_${response.status}`,
      message: `响应不是 JSON（HTTP ${response.status}）`,
    }
  }

  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    return { ok: false, auth: false, code: 'INVALID', message: '工作区积分响应不是 JSON 对象' }
  }

  const root = parsed as Record<string, unknown>
  const code = root.code !== undefined && root.code !== null ? String(root.code) : ''
  if (code === LOOMY_AUTH_ERROR_CODE || code === '020002') {
    const msg = typeof root.desc === 'string' && root.desc.length > 0
      ? root.desc
      : (typeof root.message === 'string' && root.message.length > 0 ? root.message : '登录已失效，请重新登录')
    return { ok: false, auth: true, code, message: msg }
  }
  if (code !== '' && code !== '000000' && code !== '0' && code !== '200') {
    const msg = typeof root.desc === 'string' && root.desc.length > 0
      ? root.desc
      : (typeof root.message === 'string' && root.message.length > 0 ? root.message : `业务错误 ${code}`)
    return { ok: false, auth: false, code, message: msg }
  }

  const payload = typeof root.data === 'object' && root.data !== null && !Array.isArray(root.data)
    ? root.data as Record<string, unknown>
    : root

  const permanent = readNumber(payload.permanent)
  const daily = readNumber(payload.daily)
  if (permanent === undefined || daily === undefined) {
    return { ok: false, auth: false, code: 'INVALID', message: '工作区积分响应缺少 permanent / daily 字段' }
  }

  const dailyCheckIn = readDailyCheckIn(payload.dailyCheckIn)
  return {
    ok: true,
    detail: {
      permanent,
      daily,
      total: permanent + daily,
      dailyQuota: dailyCheckIn?.amount,
      dailyCycleDate: dailyCheckIn?.businessDate,
      dailyCheckIn,
      fromWorkspace: true,
    },
  }
}

/**
 * 查询两个积分池的明细（**只读**）。
 *
 * 优先查询工作区账本 `GET /api/workspace/auth/points-summary`（`permanent + daily`），
 * 仅在工作区端点非认证故障（如 5xx / 404 / 网络不可达）时回落到旧的
 * `GET /points/records`。认证失效直接返回 `null`。
 *
 * @returns 查不到（凭据失效 / 响应异常）时返回 `null`，与「余额为 0」严格区分。
 */
export async function fetchLoomyCreditDetail(
  credential: LoomyCredential,
  product: LoomyProduct,
  fetcher: typeof fetch = fetch,
): Promise<LoomyCreditDetail | null> {
  const workspace = await tryRequestLoomyWorkspacePointsSummary(credential, product, fetcher)
  if (workspace.ok) return workspace.detail
  if (workspace.auth) return null

  const result = await tryRequestLoomy<Record<string, unknown>>(
    credential, product,
    '/points/records?pageNo=1&pageSize=1&recordType=all',
    { method: 'GET' }, fetcher,
  )
  if (!result.ok) return null

  const permanent = readNumber(result.data?.balance)
  const daily = readNumber(result.data?.dailyBalance)
  const available = readNumber(result.data?.availableBalance)
  // `balance` 是核心字段：没有它就说明响应形状不对，不编造数字。
  if (permanent === undefined) return null

  const total = available ?? (permanent + (daily ?? 0))
  return {
    permanent,
    daily: daily ?? 0,
    total,
    dailyQuota: readNumber(result.data?.dailyQuota),
    dailyConsumed: readNumber(result.data?.dailyConsumed),
    dailyCycleDate: typeof result.data?.dailyCycleDate === 'string'
      ? result.data.dailyCycleDate
      : undefined,
    fromWorkspace: false,
  }
}

/** 构造一个资源包条目（两池各一个）。 */
function makePackage(name: string, remaining: number): CreditPackage {
  return {
    name,
    unit: '积分',
    remaining,
    total: remaining,
    used: 0,
    active: true,
    cycleStartTime: '',
    cycleEndTime: '',
    expiredTime: '',
  }
}

/** 把两池明细映射成既有的 `CreditBalance` 形状（纯函数，避免重复请求）。 */
export function buildLoomyCreditBalance(detail: LoomyCreditDetail): CreditBalance {
  return {
    total: detail.total,
    packages: [
      makePackage('永久积分', detail.permanent),
      makePackage('每日赠送', detail.daily),
    ],
    // 两池都视为有效额度，没有「已失效」概念。
    expiredTotal: 0,
  }
}

/**
 * 查询积分余额（映射成既有的 `CreditBalance` 形状，供 Channel Pack 账号卡片渲染）。
 *
 * @returns 查不到时返回 `null`（卡片显示原因，**不是** 0）。
 */
export async function fetchLoomyCreditBalance(
  credential: LoomyCredential,
  product: LoomyProduct,
  fetcher: typeof fetch = fetch,
): Promise<CreditBalance | null> {
  const detail = await fetchLoomyCreditDetail(credential, product, fetcher)
  if (detail === null) return null
  return buildLoomyCreditBalance(detail)
}

/** 从权威工作区明细构造签到状态（纯函数，避免重复请求）。 */
export function buildLoomyCheckinStatus(detail: LoomyCreditDetail): CheckinStatus | null {
  const checkIn = detail.dailyCheckIn
  if (checkIn === undefined) return null
  const dailyCredit = checkIn.amount ?? 0
  if (checkIn.status === 'claimed') {
    return {
      active: true,
      todayCheckedIn: true,
      streakDays: 0,
      dailyCredit,
      todayCredit: dailyCredit,
      isStreakDay: false,
      totalCredits: 0,
      checkinDates: checkIn.businessDate ? [checkIn.businessDate] : [],
      activityName: '每日签到',
      themeName: '',
      endTime: checkIn.resetsAt ?? '',
    }
  }
  if (checkIn.status === 'available') {
    return {
      active: true,
      todayCheckedIn: false,
      actionRequired: true,
      streakDays: 0,
      dailyCredit,
      todayCredit: 0,
      isStreakDay: false,
      totalCredits: 0,
      checkinDates: [],
      activityName: LOOMY_MANUAL_CHECKIN_HINT,
      themeName: '',
      endTime: checkIn.resetsAt ?? '',
    }
  }
  return {
    active: false,
    todayCheckedIn: false,
    streakDays: 0,
    dailyCredit,
    todayCredit: 0,
    isStreakDay: false,
    totalCredits: 0,
    checkinDates: [],
    activityName: '每日签到',
    themeName: '',
    endTime: checkIn.resetsAt ?? '',
  }
}

/**
 * 查询 Loomy 工作区今日签到状态（**只读**）。
 *
 * 来源于 `GET /api/workspace/auth/points-summary` 的 `dailyCheckIn`。
 */
export async function fetchLoomyCheckinStatus(
  credential: LoomyCredential,
  product: LoomyProduct,
  fetcher: typeof fetch = fetch,
): Promise<CheckinStatus | null> {
  const workspace = await tryRequestLoomyWorkspacePointsSummary(credential, product, fetcher)
  if (!workspace.ok) return null
  const status = buildLoomyCheckinStatus(workspace.detail)
  if (status !== null) workspaceDetailByResult.set(status, workspace.detail)
  return status
}

/** 从权威工作区明细构造只读签到结果（纯函数，避免重复请求）。 */
export function buildLoomyClaimOutcome(detail: LoomyCreditDetail): ClaimOutcome {
  const { daily, dailyCheckIn } = detail
  if (dailyCheckIn?.status === 'claimed') {
    return {
      kind: 'already-claimed',
      message: dailyCheckIn.amount === undefined
        ? '今日已在 Loomy 官方客户端签到'
        : `今日已在 Loomy 官方客户端签到（每日 ${daily}/${dailyCheckIn.amount}）`,
    }
  }
  if (dailyCheckIn?.status === 'available') {
    return {
      kind: 'inactive',
      actionRequired: true,
      coversToday: false,
      message: LOOMY_MANUAL_CHECKIN_HINT,
    }
  }
  if (dailyCheckIn?.status === 'inactive') {
    return {
      kind: 'inactive',
      coversToday: false,
      message: '今日暂无可领取的每日签到额度，请在 Loomy 官方客户端查看',
    }
  }
  return {
    kind: 'inactive',
    actionRequired: true,
    coversToday: false,
    message: 'Loomy 每日签到需在官方客户端完成',
  }
}

/**
 * 查询并报告 Loomy 每日签到状态（**只读，不调用已失效的 `first-login`，也不自动触发需人机验证的签到接口**）。
 *
 * - 工作区 `dailyCheckIn.status === 'claimed'` → 返回 `already-claimed`（确认今日已签）
 * - 工作区 `dailyCheckIn.status === 'available'` → 返回 `inactive` + `actionRequired: true` + `coversToday: false`，
 *   明确提示用户在 Loomy 官方客户端领取
 * - 工作区 `dailyCheckIn.status === 'inactive'` → 返回 `inactive` + `coversToday: false`
 * - 查询失败 → 返回 `failed`（绝不伪装成已领取）
 */
export async function claimLoomyDailyQuota(
  credential: LoomyCredential,
  product: LoomyProduct,
  fetcher: typeof fetch = fetch,
): Promise<ClaimOutcome> {
  const workspace = await tryRequestLoomyWorkspacePointsSummary(credential, product, fetcher)
  if (!workspace.ok) {
    return { kind: 'failed', code: -1, message: workspace.message }
  }
  const outcome = buildLoomyClaimOutcome(workspace.detail)
  workspaceDetailByResult.set(outcome, workspace.detail)
  return outcome
}
