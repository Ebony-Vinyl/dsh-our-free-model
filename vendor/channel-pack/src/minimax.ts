/**
 * MiniMax Code 协议常量、凭据结构与归一纯函数。
 *
 * ⚠️ **两条来源（远端解析与兜底表）共用的是「输出形状」**（`MinimaxModelEntry`），
 * **不是归一规则** —— 兜底路径由 `fallbackToEntry` 直接搬运人工填好的字面量，
 * **不调用** `normalizeMinimaxModel`。
 * ⇒ 改归一规则时**必须同步核对兜底表**，否则远端失败降级到兜底表时档位与窗口
 * 会不一致（**静默失效**，极难排查）。
 */

import { createHash } from 'node:crypto'
import {
  MINIMAX,
  MINIMAX_SIGNIN_STATUS_PATH,
  MINIMAX_SIGNIN_CLAIM_PATH,
  type MinimaxFallbackModel,
  type MinimaxProduct,
} from './minimax-product.js'

/** 凭据结构（存 `ctx.credentials`）。 */
export interface MinimaxCredential {
  /** OAuth access token（前缀 `mmoat_`，实测 60 字符）。 */
  access_token: string
  /**
   * refresh token（实测 60 字符）。
   *
   * ⚠️ **不是 JWT**（非三段）⇒ **不能**从 JWT 解过期时间，
   * 必须用响应 `expires_in` 自算 `expires_at`。
   */
  refresh_token?: string
  /** 恒 `'Bearer'`。 */
  token_type?: string
  /**
   * 毫秒时间戳字符串（本实现写入的形态）。
   */
  expires_at?: string
  /** 空格分隔的 scope 字符串。 */
  scope?: string
  /**
   * 账号标识（若可解）。
   *
   * ⚠️ 实测本机凭据的 `access_token` **不是 JWT**（见 `decodeJwtExpMs` 的注释），
   * 故该字段对当前凭据**恒为 undefined**。保留仅为兼容上游将来改发 JWT。
   */
  account_id?: string
  /** 展示名。 */
  nickname?: string
}

/**
 * 从 JWT 解出 `exp`（毫秒）。
 *
 * ⚠️⚠️ **实测：MiniMax 的 `access_token` 不是 JWT**（复审者 2026-09-28 读本机凭据形状：
 * 前缀 `mmoat_`、**60 字符、0 个点**；`refresh_token` 前缀 `mmort_` 同样非 JWT）。
 * 故本函数对真实凭据**恒返回 `undefined`**，`minimaxCredentialExpiresAtMs` 实际
 * **永远**走 `expires_at` 回退。
 *
 * ⇒ **登录/续期时必须写入 `expires_at`**（由 `expires_in` 自算），
 * 否则过期时间彻底丢失、账号永远显示「未知」。
 *
 * 保留本函数仅为兼容上游将来改发 JWT —— **不要**据此省略 `expires_at` 的写入。
 */
export function decodeJwtExpMs(token: string): number | undefined {
  const segments = token.split('.')
  if (segments.length !== 3 || segments[1] === undefined) return undefined
  try {
    const payload = JSON.parse(Buffer.from(segments[1], 'base64url').toString('utf8')) as {
      exp?: unknown
    }
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp)
      // ⚠️ 乘 1000 后仍须有限：`exp` 极大时（如 1e308）会溢出成 `Infinity`，
      // 而 `Infinity` 会被下游当成「永不过期」的有效时刻 —— 宁可返回 undefined
      //（语义为「读不到过期时间」）也不要返回一个假的无限远时刻。
      ? (Number.isFinite(payload.exp * 1000) ? payload.exp * 1000 : undefined)
      : undefined
  } catch {
    return undefined
  }
}

/** 从 JWT 解出 `sub`（账号标识）。 */
export function decodeJwtSub(token: string): string | undefined {
  const segments = token.split('.')
  if (segments.length !== 3 || segments[1] === undefined) return undefined
  try {
    const payload = JSON.parse(Buffer.from(segments[1], 'base64url').toString('utf8')) as {
      sub?: unknown
    }
    return typeof payload.sub === 'string' && payload.sub.length > 0 ? payload.sub : undefined
  } catch {
    return undefined
  }
}

/**
 * 凭据过期时间（毫秒）。
 *
 * ⚠️ **优先 `expires_at`** —— 实测 `access_token` **不是 JWT**（见 `decodeJwtExpMs`），
 * 故 JWT 路径对真实凭据恒不命中。保留 JWT 分支只为兼容上游将来改发 JWT。
 */
export function minimaxCredentialExpiresAtMs(
  credential: MinimaxCredential,
): number | undefined {
  const raw = credential.expires_at
  if (raw !== undefined) {
    // ⚠️ 只认**纯数字**串：`'1e12'` / `' 123 '` / `'123abc'` 一律视为非法并回退 JWT
    //（`Number(' 123 ')` 会静默变 123，`Number('')` 会变 0 —— 都不能放行）
    if (/^\d+$/.test(raw)) {
      const value = Number(raw)
      // > 1e12 视为毫秒，否则视为秒（既有约定）
      const parsed = value > 1_000_000_000_000 ? value : value * 1000
      if (Number.isFinite(parsed) && parsed > 0) return parsed
    }
  }
  return decodeJwtExpMs(credential.access_token)
}

/** 凭据是否已过期（无过期信息时保守视为未过期）。 */
export function isMinimaxExpired(credential: MinimaxCredential, nowMs = Date.now()): boolean {
  const expiresAt = minimaxCredentialExpiresAtMs(credential)
  return expiresAt !== undefined && nowMs >= expiresAt
}

/** 凭据是否可续期（必须有 refresh_token）。 */
export function isMinimaxRefreshable(credential: MinimaxCredential): boolean {
  return typeof credential.refresh_token === 'string' && credential.refresh_token.length > 0
}

/**
 * 构造业务请求头。
 *
 * ⚠️ 模型目录等普通端点仍只需 Bearer；但**签到 / 领取**所属的
 * `/minimax-cloud/` 账号 API 必须按 MiniMax Code 页面口径带上网页查询参数与
 * `x-timestamp` / `x-signature` / `yy`（见 `buildMinimaxSignedRequest`，issue #1335
 * 实测不带签名的 claim 会返回假成功但不到账）。
 */
export function minimaxHeaders(credential: MinimaxCredential): Headers {
  const headers = new Headers()
  headers.set('Authorization', `Bearer ${credential.access_token}`)
  headers.set('Accept', 'application/json')
  return headers
}

/** MiniMax Code 页面使用的固定签名盐（来自客户端常量，见 Magpie 的 minimax_checkin.go）。 */
const MINIMAX_SIGN_SECRET = 'I*7Cf%WZ#S&%1RlZJ&C2'

/** 仅签到状态和领取使用网页参数。领取结果仍须通过积分明细确认。 */
const MINIMAX_WEB_USER_AGENT = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/159.0.0.0 Safari/537.36'
const MINIMAX_CHECKIN_QUERY: Readonly<Record<string, string>> = Object.freeze({
  device_platform: 'web',
  is_desktop: '1',
  desktop_version: '0.6.12',
  client: 'web',
  os_name: 'macOS',
  browser_name: 'Chrome',
  device_memory: '16',
  cpu_core_num: '4',
  browser_language: 'zh-CN',
  browser_platform: 'MacIntel',
  screen_width: '1680',
  screen_height: '1050',
})

function md5Hex(value: string): string {
  return createHash('md5').update(value, 'utf8').digest('hex')
}

/** 构造一次 MiniMax 账号 API 签名请求所需的输入。 */
export interface MinimaxSignedRequestOptions {
  accessToken: string
  product: MinimaxProduct
  path: string
  method: 'GET' | 'POST'
  /** POST 的 JSON 请求体；GET 省略（对应空串签名、`{}` 摘要）。 */
  body?: string
  /** 账号 realUserID；缺失时按页面兜底为 `0`。 */
  userId?: string
  /** 仅签到端点需要 `timezone_id`。 */
  timezoneId?: string
  nowMs?: number
  timezoneOffsetSec?: number
  lang?: string
  platform?: string
}

/** 已签名的 URL / 请求头 / 可选的 JSON 请求体。 */
export interface MinimaxSignedRequest {
  url: string
  headers: Headers
  body?: string
}

/**
 * 按 MiniMax Code 页面口径构造签名请求。
 *
 * - `x-signature = md5(Unix 秒 + 固定盐 + body)`（GET 的 body 为空串）；
 * - `yy = md5(encodeURIComponent(pathname + search) + "_" + bodyOr{} + md5(unixMs) + "ooui")`；
 * - `x-timestamp` 与 `x-signature` 使用同一个 Unix 秒；
 * - 查询参数带对应端点的客户端标识与账号 `user_id`（`realUserID`）。
 */
export function buildMinimaxSignedRequest(options: MinimaxSignedRequestOptions): MinimaxSignedRequest {
  const nowMs = options.nowMs ?? Date.now()
  const timestamp = Math.floor(nowMs / 1000)
  const lang = options.lang ?? (options.product.id === 'minimaxintl' ? 'en' : 'zh')
  const platform = options.platform ?? process.platform
  const timezoneOffsetSec = options.timezoneOffsetSec ?? -new Date(nowMs).getTimezoneOffset() * 60
  const params = new URLSearchParams({
    device_platform: 'mcode',
    biz_id: '3',
    app_id: '3001',
    version_code: '22201',
    unix: String(nowMs),
    timezone_offset: String(timezoneOffsetSec),
    sys_language: lang,
    lang,
    device_id: '0',
    os_name: platform,
    browser_name: 'mcode',
    user_id: (options.userId ?? '').trim() || '0',
    client: 'mcode',
  })
  const checkin = (options.method === 'GET' && options.path === MINIMAX_SIGNIN_STATUS_PATH)
    || (options.method === 'POST' && options.path === MINIMAX_SIGNIN_CLAIM_PATH)
  if (checkin) {
    for (const [key, value] of Object.entries(MINIMAX_CHECKIN_QUERY)) params.set(key, value)
    // 按站点和账号隔离。缺失真实 ID 时按凭据隔离，避免所有未知账号共用 0。
    const userId = params.get('user_id')
    const identity = userId && userId !== '0' ? `user:${userId}` : `token:${options.accessToken}`
    const digest = createHash('sha256').update(`minimax-checkin:${options.product.id}:${identity}`).digest()
    // 自定义 UUID v8，后续独立的四字节用于八位设备号。
    digest.writeUInt8((digest.readUInt8(6) & 0x0f) | 0x80, 6)
    digest.writeUInt8((digest.readUInt8(8) & 0x3f) | 0x80, 8)
    const hex = digest.toString('hex', 0, 16)
    params.set('uuid', [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-'))
    params.set('device_id', String(10000000 + digest.readUInt32BE(16) % 90000000))
  }
  if (options.timezoneId !== undefined) params.set('timezone_id', options.timezoneId)
  const url = new URL(`${options.product.apiHost}${options.path}`)
  url.search = params.toString()
  const pathAndQuery = url.pathname + url.search
  const bodyForDigest = options.body ?? '{}'
  const headers = new Headers()
  headers.set('Accept', 'application/json')
  headers.set('Content-Type', 'application/json')
  headers.set('User-Agent', checkin ? MINIMAX_WEB_USER_AGENT : 'MiniMaxCode')
  headers.set('Authorization', `Bearer ${options.accessToken}`)
  headers.set('yy', md5Hex(`${encodeURIComponent(pathAndQuery)}_${bodyForDigest}${md5Hex(String(nowMs))}ooui`))
  headers.set('x-timestamp', String(timestamp))
  headers.set('x-signature', md5Hex(`${timestamp}${MINIMAX_SIGN_SECRET}${options.body ?? ''}`))
  return {
    url: url.toString(),
    headers,
    ...(options.body === undefined ? {} : { body: options.body }),
  }
}

/**
 * 推理请求的头（**Anthropic Messages** 端点）。
 *
 * ⚠️ **实测不需要 `anthropic-version` 头**（2026-09-29 真实请求：只带
 * `Authorization` + `Content-Type` + `Accept` 即 HTTP 200）。
 * 故**不照抄 Anthropic 官方文档**加那个头 —— 加未经验证的头是猜测。
 *
 * ⚠️ `Accept: text/event-stream`（不是 `application/json`）：
 * 请求体带 `stream: true`，响应是 SSE。
 */
export function minimaxInferHeaders(credential: MinimaxCredential): Headers {
  const headers = new Headers()
  headers.set('Authorization', `Bearer ${credential.access_token}`)
  headers.set('Content-Type', 'application/json')
  headers.set('Accept', 'text/event-stream')
  // MiniMax 可能将 gzip 流缓冲到整条回答完成；社区插件请求不压缩以保持逐段输出。
  headers.set('Accept-Encoding', 'identity')
  return headers
}

/** 归一后的模型条目（远端与兜底**共用**的形状）。 */
export interface MinimaxModelEntry {
  id: string
  name: string
  /**
   * 上下文窗口。
   *
   * ⚠️ **`0` 是「未知」哨兵**，不是合法窗口 —— 调用方（`resolveModel`）
   * **必须**判 `> 0` 才声明，否则会把 0 当成有效窗口下发给 DSH。
   */
  contextWindow: number
  /**
   * 单次输出上限。
   *
   * ⚠️ **可选**：远端 `limit.output` 非正整数（`0` / 负数 / `NaN` / 缺失）时
   * **整个键不产出**。声明成必填 `number` 会让类型撒谎 —— 调用方若信它，
   * 会把 `undefined` 塞给 DSH 的 `defaultMaxTokens`，触发
   * `INVALID_MODEL_MAX_TOKENS`，**整轮对话起不来**（不是降级，是崩）。
   *
   * 兜底表的每一条都填了它（见 `MinimaxFallbackModel.maxTokens`），
   * 故可选只影响远端路径。
   */
  maxTokens?: number
  supportsImage: boolean
  effortOptions?: readonly string[]
  defaultEffort?: string
  /**
   * 思考开关模式（远端 `thinking_config.mode`）。
   *
   * ⚠️ `'switchable'` ⇒ 该模型**可以关闭思考**，`minimaxReasoningInfo` 会
   * 追加 `none` 档（DSH 的 `LlmModelReasoningInfo` 没有 `supportsDisable` 字段，
   * 「可关闭」就是靠 `efforts` 里出现 `none` 表达的）。
   * `'forced_on'` ⇒ **不可关闭**，绝不追加（M3.1 会硬 400、M2.7 被静默忽略）。
   * 缺失 ⇒ 未知，不声明开关能力。
   */
  thinkingMode?: string
}

/** 只放行**安全正整数**。 */
function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

/** 读成非空字符串。 */
function nonEmptyString(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined
}

/** 读成非空字符串数组（去重保序）。 */
function stringArray(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined
  const out: string[] = []
  const seen = new Set<string>()
  for (const item of value) {
    const text = nonEmptyString(item)
    if (text === undefined || seen.has(text)) continue
    seen.add(text)
    out.push(text)
  }
  return out.length > 0 ? out : undefined
}

/**
 * 把**远端**模型条目归一。
 *
 * 规则参照 asar `official-model-config-sync.js` 的 `parseModel`：
 * - `contextWindow` 取 `context_window_options` **最大档**；无档位表则回退 `limit.context`
 * - `maxTokens` 取 `limit.output`，**只放行安全正整数**（`0`/负数/`NaN` 会让 DSH 抛
 *   `INVALID_MODEL_MAX_TOKENS`，**整轮对话起不来**）
 * - `supportsImage` = `modalities.input` 含 `'image'`
 * - `effortOptions` 取 `effort_options`（去重保序）
 * - `defaultEffort` 取 `default_effort`，**必须落在 `effortOptions` 内**，否则丢弃
 *
 * 同时兼容社区实现使用的窗口及 thinking 字段别名；窗口取基础值与可选档位的最大值。
 * 数值只接受安全正整数，尚未套用 asar 的 2^31-1 上限。
 */
export function normalizeMinimaxModel(raw: unknown): MinimaxModelEntry | undefined {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return undefined
  const record = raw as Record<string, unknown>
  // ⚠️ `id` 与 `name` 是**两个不同字段**：
  // - 远端 `models` 对象的 **key** 是长名（`MiniMax-M3.1-Flash-Preview`），
  //   由 `parseMinimaxModelsPayload` 注入为 `record.id`
  // - 远端条目的 `name` 字段是**短名**（`M3.1-Flash-Preview`），官方 IDE 就显示它
  // 故两者必须分别取，不能合并。
  const id = nonEmptyString(record.id) ?? nonEmptyString(record.name)
  if (id === undefined) return undefined
  const name = nonEmptyString(record.name) ?? id

  const limit = typeof record.limit === 'object' && record.limit !== null
    ? record.limit as Record<string, unknown>
    : {}

  // 窗口：档位表最大档优先
  // 与 Magpie 社区插件一致兼容 mcode 下发的几种字段名（许可见 ../NOTICE.md）。
  const rawOptions = record.context_window_options ?? record.contextWindowOptions ?? record.context_options
  const options = Array.isArray(rawOptions)
    ? rawOptions.filter((v): v is number => positiveInt(v) !== undefined)
    : []
  const limitContext = positiveInt(limit.context)
  const contextWindow = options.length > 0 ? Math.max(...options, limitContext ?? 0) : limitContext

  const modalities = typeof record.modalities === 'object' && record.modalities !== null
    ? record.modalities as Record<string, unknown>
    : {}
  const inputs = Array.isArray(modalities.input)
    ? modalities.input.filter((v): v is string => typeof v === 'string').map(v => v.toLowerCase())
    : []

  const thinking = typeof record.thinking === 'object' && record.thinking !== null && !Array.isArray(record.thinking)
    ? record.thinking as Record<string, unknown> : {}
  const effortOptions = stringArray(thinking.effortOptions ?? thinking.effort_options ?? record.effort_options)
  const rawDefault = nonEmptyString(thinking.defaultEffort ?? thinking.default_effort ?? record.default_effort)
  // ⚠️ 默认档必须落在档位表内，否则不发（照 Qoder 的 resolveModel）
  const defaultEffort = rawDefault !== undefined && effortOptions?.includes(rawDefault) === true
    ? rawDefault
    : undefined
  // ⚠️ `thinking_config.mode` 决定「能否关闭思考」（2026-09-29 新增）。
  // 实测三种值：`forced_on`（关不掉）/ `switchable`（可开关）。
  // 缺失 ⇒ 不产出该键（视为未知，**不猜**）。
  const thinkingConfig = typeof record.thinking_config === 'object' && record.thinking_config !== null
    ? record.thinking_config as Record<string, unknown>
    : undefined
  const thinkingMode = thinkingConfig === undefined
    ? undefined
    : nonEmptyString(thinkingConfig.mode)

  // ⚠️ **不要用 `as MinimaxModelEntry` 断言** —— 它会掩盖「可选键未产出」
  // 这类真实的不一致（Task 1 实施者实测：加断言后 `tsc` 静默通过，
  // 去掉后报 TS2322）。`maxTokens` 已声明为可选，故此处**无需断言**。
  const maxTokens = positiveInt(limit.output)
  return {
    id,
    name,
    // 窗口未知时**不编造**：用 0 表示「不知道」，由 resolveModel 判 `> 0`
    contextWindow: contextWindow ?? 0,
    ...maxTokens === undefined ? {} : { maxTokens },
    supportsImage: inputs.includes('image'),
    ...effortOptions === undefined ? {} : { effortOptions },
    ...defaultEffort === undefined ? {} : { defaultEffort },
    ...thinkingMode === undefined ? {} : { thinkingMode },
  }
}

/**
 * 兜底表条目转归一形状。
 *
 * ⚠️ **不是「与远端走同一套规则」** —— 本函数**直接搬运字面量**，不调用
 * `normalizeMinimaxModel`：两条路径只共用**输出形状**（`MinimaxModelEntry`），
 * **不共用归一规则**。兜底表的值是**人工按实测口径填好的字面量**
 * （已符合「档位表最大档」口径），故只需搬运、无需再归一。
 *
 * ⚠️ 因此**改归一规则时必须同步核对兜底表**（例如改了窗口口径，
 * 兜底表不会跟着变）—— 回归用例里有一条一致性断言专门锁这一点。
 */
export function fallbackToEntry(model: MinimaxFallbackModel): MinimaxModelEntry {
  return {
    id: model.id,
    name: model.name,
    contextWindow: model.contextWindow,
    maxTokens: model.maxTokens,
    supportsImage: model.supportsImage,
    ...model.effortOptions === undefined ? {} : { effortOptions: model.effortOptions },
    ...model.defaultEffort === undefined ? {} : { defaultEffort: model.defaultEffort },
    ...model.thinkingMode === undefined ? {} : { thinkingMode: model.thinkingMode },
  }
}

/** 默认产品下的兜底条目。 */
export function minimaxFallbackEntries(
  product: MinimaxProduct = MINIMAX,
): readonly MinimaxModelEntry[] {
  return product.fallbackModels.map(fallbackToEntry)
}
