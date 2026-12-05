/**
 * Qoder 模型目录的**实时拉取**：官方 `GET /algo/api/v2/model/list`。
 *
 * ## 为什么以前是静态快照
 *
 * 该端点要求 **WASM 请求签名**：普通 Bearer 直连返回
 * `403 {"code":"101","message":"Signature invalid"}`。早期插件没有实现
 * 这套签名，故只在 `qoder-product.ts` 里维护一份本地采集的兜底表
 * （`source: 'static-snapshot'`）。
 *
 * ## 现在的契约（来自官方 `qoder-worker-runtime.obf.mjs`，2026-12-03 实测）
 *
 * 官方 SDK 的普通鉴权请求走同一个内嵌 WASM：
 *
 * ```js
 * function mbA(A, e) {   // e === 'auth'
 *   const t = gbA(t => t.prepareRequest(A.endpoint, A.path, A.method, e, A.body,
 *     A.headers ? JSON.stringify(A.headers) : undefined))
 *   return { url: t.url, headers: X7e(t.headers), ...(t.body !== undefined ? { body: t.body } : {}) }
 * }
 * qys = A => mbA(A, 'auth')      // 模型列表等普通端点
 * ```
 *
 * 本模块用插件已 vendored 的 `qoder-auth-wasm.wasm` 调同一个
 * `qodercontext_prepareRequest`（`kind = 'auth'`），拿到签名后的
 * url/headers；服务端用**同一个用户上下文**（uid + security token +
 * machineId + 产品元数据）验签，因此不需要再逆向算法。
 *
 * ## 目录形态
 *
 * 响应是 **scene → 模型数组**：`chat` / `developer` / `assistant` /
 * `inline` / `quest` / …。DSH 对话模型选择器使用 `chat` 场景（官方
 * CLI 的 `models.list` 也是按场景取；CN 实测 `chat` 13 条）。
 *
 * 每条字段的映射口径与 `QoderFallbackModel` 的注释一致：
 * `key` → id、`display_name` → name、`context_config` 最大档 →
 * `contextWindow`、`is_vl` → supportsImage、`is_reasoning` →
 * supportsThinking、`price_factor` → priceFactor、
 * `thinking_config.enabled.efforts` 的键 → efforts。
 *
 * ## 失败语义
 *
 * 任何一步失败（无凭据、缺 uid/machine_id、WASM 异常、非 200、JSON
 * 不合法、无 `chat` 条目）都返回 `undefined`，由 adapter 静默回退到静态
 * 兜底表；**不要抛错**——模型列表是后台刷新，不能因一次网络抖动让整个
 * provider 从选择器里消失（与 `providerCatalogVisible` 的保守口径一致）。
 */
import type { QoderCredential } from './qoder.js'
import { QoderEncryptedInfer } from './qoder-wasm.js'
import type { QoderFallbackModel, QoderModelPromotion, QoderProduct } from './qoder-product.js'

/** 官方模型目录端点（EOF 前与官方 worker 的 `RHd` 常量一致）。 */
export const QODER_CATALOG_PATH = '/algo/api/v2/model/list'

/** DSH 对话模型使用的场景名（官方响应里 `chat` 数组）。 */
export const QODER_CATALOG_SCENE = 'chat'

/** 目录请求超时（毫秒）：一次后台刷新不应对首屏造成可见抖动。 */
const QODER_CATALOG_TIMEOUT_MS = 15_000

/** 目录没给上下文档位时的保守默认值（与兜底表的 `auto` 一致）。 */
const DEFAULT_CONTEXT_WINDOW = 200_000

/** 实时目录结果：模型列表 + 本次拉取完成时刻（毫秒）。 */
export interface QoderLiveCatalog {
  models: readonly QoderFallbackModel[]
  refreshedAt: number
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function readString(source: Record<string, unknown>, key: string): string | undefined {
  const value = source[key]
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function readNumber(source: Record<string, unknown>, key: string): number | undefined {
  const value = source[key]
  if (typeof value === 'number' && Number.isFinite(value)) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed)) return parsed
  }
  return undefined
}

/** `context_config` 的**最大档**（官方客户端按档位表而不是 max_input_tokens 判窗口）。 */
function readContextWindow(entry: Record<string, unknown>): number {
  const tiers = asRecord(entry.context_config)
  let max = 0
  if (tiers !== undefined) {
    for (const tier of Object.values(tiers)) {
      const record = asRecord(tier)
      if (record === undefined) continue
      const tokens = readNumber(record, 'token_count')
      if (tokens !== undefined && tokens > max) max = tokens
    }
  }
  if (max > 0) return max
  const maxInput = readNumber(entry, 'max_input_tokens')
  return maxInput !== undefined && maxInput > 0 ? maxInput : DEFAULT_CONTEXT_WINDOW
}

/** 思考档位：`efforts` 键序即官方下拉顺序；`is_default` 标默认项。 */
function readThinking(entry: Record<string, unknown>): Pick<QoderFallbackModel, 'efforts' | 'defaultEffort' | 'supportsDisable'> {
  const thinking = asRecord(entry.thinking_config)
  if (thinking === undefined) return {}
  const enabled = asRecord(thinking.enabled)
  const effortsRaw = enabled === undefined ? undefined : asRecord(enabled.efforts)
  const efforts = effortsRaw === undefined ? [] : Object.keys(effortsRaw)
  let defaultEffort: string | undefined
  if (effortsRaw !== undefined) {
    for (const key of Object.keys(effortsRaw)) {
      const record = asRecord(effortsRaw[key])
      if (record?.is_default === true) {
        defaultEffort = key
        break
      }
    }
  }
  return {
    ...efforts.length > 0 ? { efforts } : {},
    ...defaultEffort !== undefined ? { defaultEffort } : {},
    ...thinking.disabled !== undefined ? { supportsDisable: true } : {},
  }
}

/** 错峰折扣（`promotion`）；字段全缺时返回 undefined，不编造 `active`。 */
function readPromotion(entry: Record<string, unknown>): QoderModelPromotion | undefined {
  const promotion = asRecord(entry.promotion)
  if (promotion === undefined) return undefined
  const active = promotion.active === true
  const discountFactor = readNumber(promotion, 'discount_factor')
  const beforePromotionPriceFactor = readNumber(promotion, 'before_promotion_price_factor')
  const windowStart = readString(promotion, 'window_start')
  const windowEnd = readString(promotion, 'window_end')
  const badge = asRecord(promotion.badge)
  const badgeZh = badge === undefined ? undefined : readString(badge, 'zh')
  return {
    active,
    ...discountFactor !== undefined ? { discountFactor } : {},
    ...beforePromotionPriceFactor !== undefined ? { beforePromotionPriceFactor } : {},
    ...windowStart !== undefined ? { windowStart } : {},
    ...windowEnd !== undefined ? { windowEnd } : {},
    ...badgeZh !== undefined ? { badgeZh } : {},
  }
}

/** 单条目录 → 兜底表同构条目；缺 key/display_name 的条目直接丢弃。 */
function mapCatalogEntry(raw: unknown): QoderFallbackModel | undefined {
  const entry = asRecord(raw)
  if (entry === undefined) return undefined
  // `enable: false` 是官方“下架/对本账号不可用”；不展示也不可调用。
  if (entry.enable === false) return undefined
  const id = readString(entry, 'key')
  const name = readString(entry, 'display_name')
  if (id === undefined || name === undefined) return undefined
  const priceFactor = readNumber(entry, 'price_factor')
  const originalPriceFactor = readNumber(entry, 'original_price_factor')
    ?? readNumber(entry, 'before_promotion_price_factor')
  const promotion = readPromotion(entry)
  const isFree = entry.is_free === true ? true : undefined
  return {
    id,
    name,
    contextWindow: readContextWindow(entry),
    ...entry.is_vl === undefined ? {} : { supportsImage: entry.is_vl === true },
    ...entry.is_reasoning === undefined ? {} : { supportsThinking: entry.is_reasoning === true },
    ...isFree === undefined ? {} : { isFree },
    ...priceFactor === undefined ? {} : { priceFactor },
    ...originalPriceFactor === undefined ? {} : { originalPriceFactor },
    ...promotion === undefined ? {} : { promotion },
    ...readThinking(entry),
  }
}

/**
 * 解析 `models.list` 响应中的 `chat` 场景。
 *
 * 纯函数、不碰网络，便于单测钉住映射口径（尤其是 context_config 最大档与
 * efforts 键序）；重复 key 保留第一条（官方同一场景内不会重复，防御脏数据）。
 */
export function parseQoderCatalog(body: unknown): QoderFallbackModel[] {
  const root = asRecord(body)
  if (root === undefined) return []
  const scene = root[QODER_CATALOG_SCENE]
  if (!Array.isArray(scene)) return []
  const seen = new Set<string>()
  const models: QoderFallbackModel[] = []
  for (const raw of scene) {
    const model = mapCatalogEntry(raw)
    if (model === undefined || seen.has(model.id)) continue
    seen.add(model.id)
    models.push(model)
  }
  return models
}

/**
 * 用凭据 + WASM 签名拉取实时目录。
 *
 * 返回 `undefined` 表示“本次不可用”，调用方必须回退到兜底表，而不是报错。
 * 创建 WASM 客户端本身会生成 runtime auth fields（依赖 uid），缺 uid 时
 * 提前返回，避免发出必然 `Signature invalid` 的请求（与推理路径同因）。
 */
export async function fetchQoderLiveCatalog(
  credential: QoderCredential | undefined,
  product: QoderProduct,
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now,
): Promise<QoderLiveCatalog | undefined> {
  if (credential === undefined) return undefined
  const token = credential.security_oauth_token ?? credential.access_token
  const machineId = credential.machine_id
  if (typeof token !== 'string' || token.length === 0) return undefined
  if (typeof machineId !== 'string' || machineId.length === 0) return undefined
  if (typeof credential.uid !== 'string' || credential.uid.length === 0) return undefined

  let client: QoderEncryptedInfer | undefined
  try {
    client = await QoderEncryptedInfer.create({
      user: { uid: credential.uid, securityOauthToken: token },
      machineId,
      metadata: { ...product.clientMetadata },
      host: product.encryptedInferBase,
    })
    const request = client.prepareAuthRequest({
      endpoint: product.encryptedInferBase,
      path: QODER_CATALOG_PATH,
      method: 'GET',
    })
    const response = await fetchImpl(request.url, {
      method: 'GET',
      headers: request.headers,
      signal: AbortSignal.timeout(QODER_CATALOG_TIMEOUT_MS),
    })
    if (!response.ok) return undefined
    const models = parseQoderCatalog(await response.json() as unknown)
    if (models.length === 0) return undefined
    return { models, refreshedAt: now() }
  } catch {
    return undefined
  } finally {
    client?.dispose()
  }
}
