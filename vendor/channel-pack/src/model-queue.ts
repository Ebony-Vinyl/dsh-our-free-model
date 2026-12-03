/**
 * **模型排队**错误的共享解析（Qoder 业务码 `10605`）。
 *
 * ## 为什么单独成模块
 *
 * 排队错误的**识别**发生在两个地方，而**解析逻辑必须只有一份**（否则必然漂移）：
 *
 * | 位置 | 场景 |
 * |---|---|
 * | `openai-compat.ts` 的 SSE 消费器 | HTTP **200** + 流内 `{code:"10605",…}` 帧 |
 * | `qoder-adapter.ts` 的 HTTP 分支 | HTTP **403** + 排队 JSON 体 |
 *
 * ⚠️ 放在这里而不是 `qoder-adapter.ts`：后者 import 前者，反向依赖会成环。
 *
 * ## 关键结构：`message` 是「一个 JSON 字符串」
 *
 * ```json
 * {"code":"10605","message":"{\"isQueued\":true,…,\"retryAfterSeconds\":30,…}"}
 * ```
 * 必须**二次解析** —— 客户端 `lFc()` 正是为此递归遍历
 * `data`/`result`/`message`/`body`，字符串再 `JSON.parse`。
 * **只读顶层 `code` 永远拿不到排队参数**（这是第一版修复漏掉 SSE 通道的根因）。
 *
 * ## 客户端权威实现（obf 产物取证）
 *
 * - 排队码 `mRA="10605"` → `model_queued`；认证码 `MF="105"` → `auth_error`
 *   —— **互相独立**（`rJc()`），绝不能合并；
 * - 延迟优先序（`kJa()`/`EV()`/`IRA()`）：`retry_after_ms` → `retryAfterMs`
 *   → `retryAfterSeconds × 1000` → 兜底 `Retry-After` 响应头；
 * - 决策（`W7c()`）：**有延迟就精确等它**，没有才退回指数退避。
 *
 * 取证脚本：`scripts/probe-qoder-queue-error.mjs`。
 */

import { LlmError } from '@deepseek-ai/dsh-llm'
import { retryAfterMsFromResponse } from './retry-after.js'

/** Qoder 的排队业务码（客户端 obf 产物里的 `mRA`）。 */
export const QUEUE_BUSINESS_CODE = '10605'

export class ModelQueuedError extends LlmError {
  readonly queueInfo: Readonly<Record<string, unknown>>
  readonly retryAfterMs: number | undefined

  constructor(message: string, options: { queueInfo: Readonly<Record<string, unknown>>; retryAfterMs?: number }) {
    super(message, 'QUEUE')
    this.name = 'ModelQueuedError'
    this.queueInfo = options.queueInfo
    this.retryAfterMs = options.retryAfterMs
  }
}

/**
 * Qoder 的**额度用尽**业务码（`Billing daily count exceeded`）。
 *
 * ## 为什么必须与排队**分开**处理（真实缺陷，用户报障 2026-09-27）
 *
 * 排队修好后，会话继续自动执行目标时出现：
 * ```
 * 重试延迟：7220毫秒
 * 失败原因：qoder: Billing daily count exceeded (110/model_error)
 * ```
 * 它原先被归成 **`SERVER`**，而 `SERVER` **在** harness 的
 * `DEFAULT_RETRYABLE_CODES` 里 → **白重试 5 次**（≈15.5 秒），
 * 用户看到的 `7220毫秒` 就是其中一步。
 *
 * ## 客户端权威依据（obf 产物原文，已用探针取证）
 *
 * ```js
 * function vpt(e){
 *   let t = e === "authentication_failed" || e === "billing_error" ? "permission"
 *         : e === "rate_limit"      ? "rate_limited"
 *         : e === "invalid_request" ? "invalid_request"
 *         : "unavailable";
 *   return new Tt(t, `Qoder assistant failed: ${e}`)
 * }
 * ```
 * **`billing_error` → `permission`**（不可重试），与 **`rate_limit` → `rate_limited`**
 * （可重试）**明确分开**。
 *
 * ⚠️ 语义差异是本质的，不是风格问题：
 * - `10605` 排队：**暂时**受阻 —— 等待若干秒即可通过（故内部等待重试）；
 * - `110` 额度：**当天耗尽** —— 立刻重试、等 15 秒重试、等 30 分钟重试，
 *   结果都一样（故**必须立即失败**，并把真实原因如实告诉用户）。
 *
 * 取证脚本：`scripts/probe-qoder-code-110b.mjs`（只读，打印上述客户端映射原文）。
 */
export const BILLING_BUSINESS_CODE = '110'

/**
 * 额度用尽的其他业务码。
 *
 * `112` 是 Qoder CN 在同一语义下下发的第二个码值（issue #721 实测：
 * `{ code: 112, model_error: … }` 且响应体带 `pricingUrl`，是「该模型的额度/
 * 套餐已耗尽，去购买」的引导页形态）。只认 `110` 时这条路径完全不匹配，
 * `switchAccountOnQuota` 永不触发，死号每轮都被重新选中，整段不可用。
 */
export const BILLING_BUSINESS_CODES: readonly string[] = ['110', '112']

/** 业务码是否命中**额度用尽**（兼容字符串与数字两种编码）。 */
export function isBillingBusinessCode(code: unknown): boolean {
  if (typeof code === 'string') return BILLING_BUSINESS_CODES.includes(code)
  if (typeof code === 'number') return BILLING_BUSINESS_CODES.includes(String(code))
  return false
}

/**
 * Qoder 的计费日界时区（**固定 UTC+8**）。
 *
 * ## 为什么写死 UTC+8 而不取本机时区
 *
 * ⚠️ Qoder 是**服务端**按自己的账期结算「每日次数」，不是按用户机器时区。
 * 服务端的其他每日语义已实测为 UTC+8（每日领取活动的说明原文就是
 * 「每日 10:00（UTC+8）刷新」）。故受限时间必须按 **UTC+8 的当日 24:00** 算 ——
 * 取本机时区会在用户出差/改系统时区时算出**错的解禁时刻**：
 * 时区偏东会让标记过早失效（马上再撞一次额度墙），偏西则白等几小时。
 *
 * 这里刻意**不**用 `Intl` 做通用时区换算：需求就是「固定的 UTC+8 日界」，
 * 写死偏移量（`8 * 3600_000`）比引入时区数据库更可预测、也便于单测。
 */
export const QODER_BILLING_UTC_OFFSET_MS = 8 * 3_600_000

/**
 * 算出「**UTC+8 的当日 24:00**」对应的 UTC 毫秒时间戳。
 *
 * 语义：额度按**自然日**重置，故受限时间取「今天（UTC+8）结束的那一刻」——
 * 即次日 00:00:00.000（UTC+8）。
 *
 * ⚠️ 用**算术**而非 `setHours`：`Date` 的 `setHours` 按**本机时区**运算，
 * 在非 UTC+8 的机器上会得到错的时间。这里先把时间戳平移到 UTC+8 的「墙上时间」，
 * 取到该日末尾，再平移回来。
 *
 * @param nowMs - 当前 UTC 毫秒时间戳（注入以便单测；默认 `Date.now()`）。
 * @returns UTC+8 次日 00:00 的 UTC 毫秒时间戳（**严格大于** `nowMs`）。
 */
export function nextUtc8DayStartMs(nowMs: number = Date.now()): number {
  const shifted = nowMs + QODER_BILLING_UTC_OFFSET_MS
  // 当天已过的毫秒数（对一天的整数倍取余）
  const msIntoDay = ((shifted % 86_400_000) + 86_400_000) % 86_400_000
  // 补足到当日结束 = 次日 00:00（UTC+8）
  return nowMs + (86_400_000 - msIntoDay)
}

/**
 * 从错误体里提取**额度类**文案（客户端映射之外的兜底判据）。
 *
 * ⚠️ **为什么要文案兜底**：`110` 这个码值在客户端产物里**没有硬编码**
 * （探针搜 `X="110"` 与 `daily count exceeded` 均未命中），说明它由服务端下发。
 * 若上游哪天改用别的码值表达同一语义，只认码就会漏判 —— 故两者都认：
 * **码值命中 110，或文案含 billing/额度语义**。
 *
 * ⚠️ 关键词必须**窄**：`balance` / `quota` 之类泛词会误伤正常内容（如模型正文
 * 里恰好讨论「余额」）。故只认明确的英文错误短语。
 */
export function looksLikeBillingError(text: string): boolean {
  return /billing\s+daily\s+count\s+exceeded|daily\s+count\s+exceeded|billing_error/i.test(text)
}

/**
 * 错误体是否带**购买引导**（`pricingUrl` / `pricing_url`）。
 *
 * Qoder CN 的额度耗尽还有第三种形态：没有 `110`/`112` 码，而是一个
 * 「去开通/去购买」的错误对象，里面带 `pricingUrl`（issue #721 的实测体）。
 * 这个字段在正常响应里从不出现，所以它本身就是额度类判据，不需要再猜文案。
 *
 * ⚠️ 只认**键名**，不认 URL 里的文字：模型正文里出现 "pricing" 是常事。
 */
export function hasPricingHint(value: unknown): boolean {
  if (value === null || typeof value !== 'object') return false
  if (Array.isArray(value)) return value.some(hasPricingHint)
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    if (/^pricing[_-]?url$/i.test(key) && typeof child === 'string' && child !== '') return true
    if (typeof child === 'object' && child !== null && hasPricingHint(child)) return true
  }
  return false
}

/**
 * 同一个判据的**文本**版本：错误被压成一句话后，`pricingUrl` 只剩键名。
 *
 * ⚠️ 只认 `"pricingUrl":` 这种**带引号与冒号的键名形态**，不认裸词
 * "pricing"：模型正文里讨论定价是常事，裸词会误伤。
 */
export function hasPricingHintText(text: string): boolean {
  return /"pricing[_-]?url"\s*:/i.test(text)
}

/**
 * 单次排队等待的**封顶**（毫秒）。
 *
 * ⚠️ 上限必须**高于上游真实给出的排队时长**，否则客户端会在轮到自己之前
 * 就重试，从而丢掉队位、重新排队：Qoder 在模型繁忙时回
 * `code 10605 / subCode RESOURCE_LIMIT / isQueued: true / retryAfterSeconds: 60`，
 * 而旧的 10 秒封顶会让 180 次重试（约 30 分钟）全部空转、一次都没被服务，
 * 界面表现为一直转圈、零输出。90 秒既能覆盖上游的 60 秒，又仍能挡住异常值。
 */
export const QUEUE_MAX_DELAY_MS = 90_000

export const QUEUE_MAX_ATTEMPTS = 180

/** 排队错误里我们关心的字段（客户端 `PJa()` 的裁剪版）。 */
export interface QueueInfo {
  isQueued?: boolean
  modelKey?: string
  queueCount?: number
  queueType?: string
  serviceAvailable?: boolean
  retryAfterSeconds?: number
  waitTime?: number
  /** 毫秒口径的延迟（客户端 `kJa()` 优先取这个）。 */
  retry_after_ms?: number
  retryAfterMs?: number
}

/** 只接受有限数字（与客户端的 `RE()` 同口径）。 */
function readFiniteNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) ? value : undefined
}

/** 业务码是否命中排队（兼容字符串与数字两种编码）。 */
export function isQueueBusinessCode(code: unknown): boolean {
  return code === QUEUE_BUSINESS_CODE || code === Number(QUEUE_BUSINESS_CODE)
}

/**
 * 从一段响应体（或错误帧的 `message`）里解析**排队信息**；不是排队则 undefined。
 *
 * ## ⚠️ 两种入参形态都必须支持（踩过的坑）
 *
 * 1. **外层整体**：`{"code":"10605","message":"{…}"}`
 *    —— HTTP 403 形态（`qoder-adapter` 传这个）。
 * 2. **内层消息**：`{"isQueued":true,…,"retryAfterSeconds":30}`
 *    —— SSE 错误帧的 `data.message`（`openai-compat` 传这个）。
 *
 * ⚠️ **内层没有 `code` 字段**！若函数要求「必须命中 code 才算排队」，形态 2 会
 * 被判成 undefined —— 第一版就这么写的，实测导致 SSE 通道修复**静默失效**
 * （探针显示 `sleep 次数 = 0`，错误照旧抛 `SERVER`）。
 *
 * 故判据改为：**命中 `code=10605`，或直接出现排队字段（`isQueued` /
 * `serviceAvailable`）** 即视为排队。调用方（SSE 消费器）已在外层确认过
 * 业务码，这里只需正确取出字段。
 *
 * @param body - 响应体原文、已解析对象，或错误帧的 `message` 字符串。
 * @returns 排队信息；既没命中 `10605` 也没有排队字段时 undefined。
 */
function queueNodes(body: unknown): Array<Record<string, unknown>> {
  let root: unknown = body
  if (typeof body === 'string') {
    try { root = JSON.parse(body) } catch { return [] }
  }
  if (root === null || typeof root !== 'object') return []

  // 广度优先展开 data / result / message / body（客户端 lFc() 的键集）。
  const seen = new Set<unknown>()
  const nodes: Array<Record<string, unknown>> = []
  const queue: unknown[] = [root]
  while (queue.length > 0) {
    const node = queue.shift()
    if (node === null || typeof node !== 'object' || seen.has(node)) continue
    seen.add(node)
    const record = node as Record<string, unknown>
    nodes.push(record)
    for (const key of ['data', 'result', 'message', 'body', 'error', 'response']) {
      const value = record[key]
      if (value !== null && typeof value === 'object') queue.push(value)
      else if (key !== 'response' && typeof value === 'string' && value.length > 0) {
        try { queue.push(JSON.parse(value)) } catch { /* 非 JSON，忽略 */ }
      }
    }
  }
  return nodes
}

export function parseQueueError(body: unknown): QueueInfo | undefined {
  const nodes = queueNodes(body)

  // 取第一个含排队标志的节点（客户端 dFc()/PJa() 同口径）。
  const info = nodes.find((node) => node.isQueued !== undefined || node.serviceAvailable !== undefined)
  if (info === undefined) return undefined

  // 业务码命中 **或** 含排队标志即视为排队（见函数注释）。
  //
  // ⚠️ **不能要求 `isQueued === true`**：瞬时排队（服务端可立即处理）实测为
  // `isQueued:false, serviceAvailable:true, waitTime:0, retryAfterSeconds:2` ——
  // 用户报告「一次重试就能成功」，正是这一形态。若要求 `true`，它会落到
  // 兜底 1 秒退避（写单测时实测到了：期望 2000ms 实际 1000ms）。
  const codeHit = nodes.some((node) => isQueueBusinessCode(node.code))
  if (!codeHit && info.isQueued === undefined) return undefined

  const out: QueueInfo = {}
  if (typeof info.isQueued === 'boolean') out.isQueued = info.isQueued
  if (typeof info.modelKey === 'string' && info.modelKey.length > 0) out.modelKey = info.modelKey
  if (typeof info.queueType === 'string' && info.queueType.length > 0) out.queueType = info.queueType
  if (typeof info.serviceAvailable === 'boolean') out.serviceAvailable = info.serviceAvailable
  for (const key of ['queueCount', 'retryAfterSeconds', 'waitTime', 'retry_after_ms', 'retryAfterMs'] as const) {
    const value = readFiniteNumber(info[key])
    if (value !== undefined) out[key] = Math.trunc(value)
  }
  return out
}

/** 跨渠道只认明确排队字段或错误类型，状态码和繁忙文案仍由渠道自己处理。 */
export function throwIfModelQueued(body: unknown, headers?: { get(name: string): string | null }): void {
  const declared = queueNodes(body).find(node => node.isQueued === true
    || [node.code, node.type].some(value => typeof value === 'string'
      && ['queued', 'model_queued'].includes(value.toLowerCase())))
  if (declared === undefined) return
  const info = parseQueueError(body) ?? parseQueueError({ ...declared, isQueued: true }) ?? { isQueued: true }
  const delay = queueDelayMs(info) ?? retryAfterMsFromResponse(headers)
  throw new ModelQueuedError('模型排队中', {
    queueInfo: { ...info },
    ...(delay === undefined ? {} : { retryAfterMs: Math.min(delay, QUEUE_MAX_DELAY_MS) }),
  })
}

/** 保留原响应体供渠道原有鉴权、额度错误处理消费。 */
export async function checkQueuedResponse(response: Response): Promise<Response> {
  if (!response.ok) {
    const body = await response.clone().text().catch(() => undefined)
    if (body !== undefined) throwIfModelQueued(body, response.headers)
  } else if (response.body !== null && response.headers.get('content-type')?.includes('application/json')) {
    const decoder = new TextDecoder()
    let prefix: string | undefined = ''
    const reader = response.body.getReader()
    let cancelling: Promise<void> | undefined
    // 保留源 reader 的取消完成状态，不能依赖已进入错误状态的下游流。
    const cancel = (reason?: unknown): Promise<void> => {
      cancelling ??= reader.cancel(reason).finally(() => reader.releaseLock())
      return cancelling
    }
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        try {
          const { done, value: chunk } = await reader.read()
          if (cancelling !== undefined) return
          if (done) {
            reader.releaseLock()
            controller.close()
            return
          }
          if (prefix !== undefined) {
            prefix += decoder.decode(chunk, { stream: true })
            // shortcut: 只检查开头 64 KiB；上游出现更大的排队错误 JSON 时扩展识别。
            if (prefix.length > 65_536 || (prefix.trimStart().length > 0 && !prefix.trimStart().startsWith('{'))) {
              prefix = undefined
            } else {
              let parsed: unknown
              try { parsed = JSON.parse(prefix) } catch { /* JSON 可能跨块，继续读取。 */ }
              if (parsed !== undefined) {
                prefix = undefined
                throwIfModelQueued(parsed, response.headers)
              }
            }
          }
          controller.enqueue(chunk)
        } catch (error) {
          await cancel(error).catch(() => {})
          controller.error(error)
        }
      },
      cancel,
    })
    return new Response(body, response)
  }
  return response
}

/**
 * 算出本次排队该等多久（毫秒）；无法判定时返回 undefined（交调用方退避）。
 *
 * 取值优先序：`retry_after_ms` → `retryAfterMs` → `retryAfterSeconds × 1000`，
 * 命中即用并**封顶** {@link QUEUE_MAX_DELAY_MS}。
 *
 * ⚠️ **非法值一律忽略而不是当 0**：客户端 `W7c()` 对非有限/负值直接判 fail。
 * 当 0 会变成「立即重试」的忙循环，把机会瞬间烧掉。
 */
export function queueDelayMs(info: QueueInfo | undefined): number | undefined {
  if (info === undefined) return undefined
  const ms = readFiniteNumber(info.retry_after_ms) ?? readFiniteNumber(info.retryAfterMs)
  const fromSeconds = readFiniteNumber(info.retryAfterSeconds)
  const raw = ms ?? (fromSeconds === undefined ? undefined : fromSeconds * 1000)
  if (raw === undefined || raw < 0) return undefined
  return Math.min(Math.trunc(raw), QUEUE_MAX_DELAY_MS)
}
