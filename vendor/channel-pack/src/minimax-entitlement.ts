/**
 * MiniMax Code 的「模型额度归属」探测。
 *
 * ## 为什么需要它（2026-12-24 实测）
 *
 * MiniMax Code 有**两套互不通用的额度**：
 *
 * - **签到积分**：每日签到领取（每日 400，第 4/7 天 1000，一轮 4000，30 天有效），
 *   覆盖的是 MiniMax 自研系列（M3 / M3.1-Flash 等）；
 * - **M Plan 订阅周额度**：付费订阅才有，覆盖 M4、DeepSeek V4.1 Flash 等。
 *
 * 官方口径（`platform.minimax.cn/docs/m-plan/usage-rules`）：
 * Go / Explore / Build 档位中，**M4 与 DeepSeek V4.1 Flash 仅消耗周额度**，
 * 其他模型同时消耗 5 小时额度与周额度。免费签到账号没有 M Plan，
 * 调用订阅制模型会回 `HTTP 402 insufficient_balance_error (1008)`。
 *
 * ## ⚠️ 为什么必须**探测**而不是写死名单
 *
 * 上游目录**不带任何额度字段**，逐项核过：
 *
 * | 来源 | 额度信号 |
 * | --- | --- |
 * | `GET /mavis/api/v1/models`（模型目录） | ❌ 无（只有 `limit` / `modalities` / `effort_options` 等） |
 * | `GET /minimax-cloud/api/v1/config`（客户端配置） | ❌ 无 |
 * | `config.whitelist` | ❌ **已否证**：实测白名单含 `MiniMax-M4`，而 M4 同样 402 |
 * | `provider_id` | ❌ 全部是 `minimax`，不区分归属 |
 * | `POST .../count_tokens` | ❌ 只回 token 数，不回额度 |
 *
 * ⇒ **写死模型名单必然随上游调整而失准**（MiniMax 随时会加模型、改归属）。
 * 唯一可靠的判据是**实际问上游：这个模型我能不能用**。
 *
 * ## 探测为什么便宜
 *
 * 探测请求 `max_tokens: 1`、输入一个空格：
 *
 * - **可用模型**：回 200，消耗 1 token 输出（可忽略不计）；
 * - **不可用模型**：回 402，**在额度校验阶段就被拒**，**不计费**，
 *   实测 ~300 ms 返回（而 200 要 ~3 s）。
 *
 * ⇒ 探测只在「目录刚拉下来」时做一次并缓存，不会随每次对话重复发生。
 */

import { MINIMAX_INFER_PATH, type MinimaxProduct } from './minimax-product.js'
import { minimaxInferHeaders, type MinimaxCredential } from './minimax.js'

/** 一次探测的超时（毫秒）。上游慢时不该把整份目录拖死。 */
export const MINIMAX_ENTITLEMENT_TIMEOUT_MS = 15_000

/**
 * 模型的额度归属。
 *
 * ⚠️ `unknown` **不是** `free`：目录探测失败、上游异常、网络抖动都归到这里。
 * 它与 `free` 分开，是因为「不知道」不能被当成「免费」展示 ——
 * 那会把订阅制模型伪装成免费模型，用户照样会撞 402。
 */
export type MinimaxEntitlement = 'free' | 'subscription' | 'unknown'

/** 一次探测的结果。 */
export interface MinimaxEntitlementProbe {
  modelId: string
  entitlement: MinimaxEntitlement
}

/**
 * 判定「模型是否需要 M Plan 订阅」。
 *
 * @param status 上游 HTTP 状态码
 * @returns `subscription` 仅在 **402**（余额/额度不足）时成立
 */
export function minimaxEntitlementFromStatus(status: number): MinimaxEntitlement {
  // ⚠️ 只认 402。其余状态（401 凭据失效、429 限流、5xx 上游故障）
  // **都不能**判定成「需要订阅」—— 那是别的问题，别混为一谈。
  if (status === 402) return 'subscription'
  if (status >= 200 && status < 300) return 'free'
  return 'unknown'
}

/**
 * 探测单个模型的额度归属。
 *
 * ⚠️ **不抛错**：探测失败一律归 `unknown`，绝不让它打断目录加载
 * （目录加载失败会让整个 provider 从选择器里消失，比标错更糟）。
 */
export async function probeMinimaxEntitlement(
  credential: MinimaxCredential,
  modelId: string,
  product: MinimaxProduct,
  fetchImpl: typeof fetch = fetch,
): Promise<MinimaxEntitlement> {
  try {
    const response = await fetchImpl(`${product.apiHost}${MINIMAX_INFER_PATH}`, {
      method: 'POST',
      headers: minimaxInferHeaders(credential),
      body: JSON.stringify({
        model: modelId,
        max_tokens: 1,
        messages: [{ role: 'user', content: [{ type: 'text', text: ' ' }] }],
      }),
      signal: AbortSignal.timeout(MINIMAX_ENTITLEMENT_TIMEOUT_MS),
    })
    // 探测不消费响应体，但必须**排空**它 —— 否则连接不会释放，
    // 目录一多就会把连接池占满（fetch 的 body 不读就不回收）。
    await response.text().catch(() => '')
    return minimaxEntitlementFromStatus(response.status)
  } catch {
    // 网络故障 / 超时 ⇒ 不知道，不是「免费」也不是「需订阅」。
    return 'unknown'
  }
}

/**
 * 并行探测一批模型的额度归属。
 *
 * ⚠️ **逐个独立**，一个失败不影响其它（探测本身已吞异常，
 * 这里再兜一层，保证返回值里每个 id 都有条目）。
 *
 * ## ⚠️ 全部 402 ⇒ 判 `unknown`，不判「都要订阅」（防误标）
 *
 * 402 本身**分不清**两件事：
 *
 * | 情形 | 探测结果 | 正确结论 |
 * | --- | --- | --- |
 * | 账号有积分，只有部分模型不挂积分 | 部分 402 | 402 的模型 = 需要 M Plan |
 * | 账号积分**已耗尽** | **全部** 402 | 与模型归属无关，是余额问题 |
 *
 * 实测本机正是第一行：同一账号同一时刻，`M3.1-Flash` / `M3` 回 200，
 * `M4` / `DeepSeek-Flash` 回 402 —— 402 落在**模型**上。
 * 但若把它当通用判据，余额耗尽时会把**免费模型也标成 M Plan**，
 * 用户订阅了照样 402，比不标更误导。
 *
 * ⇒ 取「**宁可不标，不可误标**」：一批里**全部** 402 时，
 * 判定为余额问题而非模型属性，整批降级 `unknown`（不加后缀）。
 * 目录里所有模型都需订阅在 MiniMax Code 上不成立
 * （签到积分至少要覆盖自研系列），故这个保守不会漏掉真实场景。
 */
export async function probeMinimaxEntitlements(
  credential: MinimaxCredential,
  modelIds: readonly string[],
  product: MinimaxProduct,
  fetchImpl: typeof fetch = fetch,
): Promise<Map<string, MinimaxEntitlement>> {
  const results = await Promise.all(modelIds.map(async (modelId): Promise<MinimaxEntitlementProbe> => ({
    modelId,
    entitlement: await probeMinimaxEntitlement(credential, modelId, product, fetchImpl),
  })))
  // 全 402 的判据要**非空**才成立：空目录没有「全部」可言。
  const allRefused = results.length > 0
    && results.every((probe) => probe.entitlement === 'subscription')
  const map = new Map<string, MinimaxEntitlement>()
  for (const { modelId, entitlement } of results) {
    map.set(modelId, allRefused ? 'unknown' : entitlement)
  }
  return map
}

/**
 * 展示名上追加额度归属标记。
 *
 * ⚠️ 只给**确实需要订阅**的模型加后缀。`unknown` 不加 ——
 * 标错比不标更糟（会让用户以为订阅了就能用，或以为免费结果 402）。
 */
export function minimaxEntitlementSuffix(entitlement: MinimaxEntitlement): string {
  return entitlement === 'subscription' ? ' · M Plan' : ''
}

/**
 * 给展示名追加额度归属标记。
 *
 * ⚠️ **幂等**：远端哪天自己带了 `· M Plan` 后缀也不重复追加。
 */
export function minimaxDisplayName(name: string, entitlement: MinimaxEntitlement): string {
  const suffix = minimaxEntitlementSuffix(entitlement)
  if (suffix === '') return name
  return name.includes(suffix.trim()) ? name : `${name}${suffix}`
}
