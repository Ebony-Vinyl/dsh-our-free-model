import { schemaRepair } from './tool-schema.js'
import { CONTEXT_WINDOW_EXCEEDED_CODE } from '@deepseek-ai/dsh-llm'
import { dispatchAttempt, observeStream, failAttempt, noteKind } from './account-health.js'
/**
 * Qoder LLM 适配器。
 *
 * ## 两条推理路径
 *
 * Qoder 有**两套**推理端点，认**两套不同的模型名** —— 这是本项目
 * 最容易踩的坑，务必分清：
 *
 * | 路径 | 端点 | 模型名 | 说明 |
 * |---|---|---|---|
 * | **加密（本适配器默认）** | `api2.qoder.sh/algo/api/v2/service/pro/sse/agent_chat_generation?Encode=1` | **目录 key**（`qfmodel` / `dmodel`） | 客户端真实链路；body 由 `src/qoder-wasm.ts` 加密；能拿到 Qwen3.8 系列 |
 * | 公开 | `api2-v2.qoder.sh/model/v1/chat/completions` | 通用名（`qwen-flash`） | 标准 OpenAI；但目录 key 一律 `Unsupported model` |
 *
 * **真实缺陷**（用户报障）：「向 qwen3.8-flash 发消息后没收到回复就终止」。
 * 根因是早期把**目录 key 发给了公开端点** → `invalid_model_error`，
 * 而错误帧又被解析器静默吞掉。
 *
 * ⚠️ `api2.qoder.sh`（加密）与 `api2-v2.qoder.sh`（公开）**不是同一个 host**，
 * 混用会 404。
 *
 * OpenAI 协议层的通用逻辑（消息序列化、SSE 消费、错误归类）复用
 * `src/openai-compat.ts`；加密端点的响应信封由 `src/qoder-envelope.ts` 剥离。
 */

import type { Context } from '@deepseek-ai/cordis'
import { discardResponseBody } from '../../../src/response-body.js'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import { LlmAdapter, LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { randomUUID } from 'node:crypto'
import { AccountPool, providerCatalogVisible } from './account-pool.js'
import { isQoderExpired, type QoderCredential } from './qoder.js'
import { QoderEncryptedInfer, type QoderInferMessage, type QoderInferRequest, type QoderInferTool, type QoderInferToolCall } from './qoder-wasm.js'
import { unwrapQoderEnvelopeStream } from './qoder-envelope.js'
import { isQoderUpstreamQuota } from './qoder-errors.js'
import {
  QODER,
  qoderCatalogInfo,
  qoderLiveCatalogInfo,
  type QoderCatalogInfo,
  type QoderFallbackModel,
  type QoderModelPromotion,
  type QoderProduct,
} from './qoder-product.js'
import { RemoteCatalogGate } from './remote-catalog-gate.js'
import { fetchQoderLiveCatalog } from './qoder-catalog.js'
import { reasoningRankOf } from './reasoning-ladder.js'
import { projectRequestImage, type ImageRequestTarget } from './image-budget.js'
import {
  registerAdapterIdempotent,
} from './llm-register-compat.js'
import {
  collectImages,
  consumeOpenAiSse,
  contentToText,
  errorDetail,
  httpErrorCode,
  isTransportError,
  ModelQueuedError,
  serializeMessages,
} from './openai-compat.js'
import {
  BILLING_BUSINESS_CODE,
  QUEUE_BUSINESS_CODE,
  QUEUE_MAX_ATTEMPTS,
  QUEUE_MAX_DELAY_MS,
  hasPricingHint,
  hasPricingHintText,
  isBillingBusinessCode,
  isQueueBusinessCode,
  looksLikeBillingError,
  nextUtc8DayStartMs,
  parseQueueError,
  queueDelayMs,
  type QueueInfo,
} from './model-queue.js'
import { retryAfterMsFromResponse } from './retry-after.js'

/**
 * 本模块内使用的别名（`export { … as …
 * }` **不会**在模块内建立可用的名字 —— 那只对导入方生效）。
 */
type QoderQueueInfo = QueueInfo
const QODER_CATALOG_TTL_MS = 30 * 60_000
const QODER_CATALOG_RETRY_MS = 60_000
const parseQoderQueueError = parseQueueError
const qoderQueueDelayMs = queueDelayMs

/**
 * ⚠️ **向后兼容的再导出**：排队解析的实现已移到 `src/model-queue.ts`
 * （因为 SSE 消费器也要用，而它不能被本模块反向 import —— 会成环）。
 * 这里保留同名导出，避免既有调用方与测试失效。
 */
export {
  BILLING_BUSINESS_CODE as QODER_BILLING_CODE,
  QUEUE_BUSINESS_CODE as QODER_QUEUE_CODE,
  QUEUE_MAX_ATTEMPTS as QODER_QUEUE_MAX_ATTEMPTS,
  QUEUE_MAX_DELAY_MS as QODER_QUEUE_MAX_DELAY_MS,
  hasPricingHint,
  hasPricingHintText,
  isBillingBusinessCode,
  isQueueBusinessCode,
  looksLikeBillingError,
  nextUtc8DayStartMs,
  parseQueueError as parseQoderQueueError,
  queueDelayMs as qoderQueueDelayMs,
  type QueueInfo as QoderQueueInfo,
}

/**
 * 判断一个错误是否为**额度受限**（`QUOTA_EXCEEDED`）。
 *
 * ⚠️ 必须同时认 `code` **与** `message`：
 * - `code`：`openai-compat` 抛的 `LlmError(…, 'QUOTA_EXCEEDED')`（主判据）；
 * - `message`：兜底 —— 若哪天错误从别的路径冒出来（如未被包装的原始文本），
 *   文案里仍带 `Billing daily count exceeded`，可据此识别。
 *
 * ⚠️ 用 `code` 判据**而不是**重新解析错误文本：`ModelQueuedError` 已证明
 * 「在适配器里重解析一遍」会与上游判定漂移（同一份判据两处实现必然不同步）。
 */
function isQuotaExceededError(error: unknown): boolean {
  if (error instanceof LlmError) {
    if (error.code === 'QUOTA_EXCEEDED' || error.code === 'QUOTA') return true
    // 额度耗尽也可能以「带购买引导的错误对象」出现（`pricingUrl`，issue #721）。
    // 通用层已把它归成 QUOTA_EXCEEDED，但别的错误源可能只把原始 JSON 塞进
    // message，所以两条路都认。
    if (hasPricingHint((error as LlmError & { body?: unknown }).body)) return true
    if (hasPricingHintText(error.message)) return true
  }
  if (error instanceof Error) {
    // 仅在**没有**更精确的 code 时用文案兜底（避免把正常文本误判）
    if (!(error instanceof LlmError)) return looksLikeBillingError(error.message) || hasPricingHintText(error.message)
  }
  return false
}

/** 丢弃结构损坏或缺关键设备信息的账号，避免坏号阻塞后续健康账号。 */
function isUsableQoderCredential(value: unknown): value is QoderCredential {
  if (value === null || typeof value !== 'object') return false
  const credential = value as Partial<QoderCredential>
  return typeof credential.access_token === 'string'
    && credential.access_token.length > 0
    && (credential.security_oauth_token === undefined
      || typeof credential.security_oauth_token === 'string')
    && typeof credential.machine_id === 'string'
    && credential.machine_id.length > 0
}

/** 本适配器注册的 provider 路由名（历史常量，等价于 `QODER.id`）。 */
export const PROVIDER = 'qoder'

/**
 * 思考档位 id → 中文展示名。
 *
 * ⚠️ **必须与官方 IDE 一致**，取证是 asar 里的 i18n 表
 * （`settings.efforts`，`scripts/probe-qoder-effort-i18n2.mjs` 可取）：
 * ```
 * none:关闭思考  minimal:最小  low:低  medium:中  high:高  xhigh:极高  max:最大
 * ```
 * 用户截图里的「关闭思考 / 低 / 中 / 极高 / 最大」正是这套。
 *
 * ⚠️ DSH 的档位选择器**直接渲染 `efforts[].name`**（不本地化），
 * 所以这里给中文就是中文界面 —— 与 Qoder IDE 逐字一致。
 * ⚠️ `minimal` 当前目录未下发，但白名单 `Qj` 里有，保留以备上游启用。
 */
const QODER_EFFORT_NAMES: Readonly<Record<string, string>> = {
  none: '关闭思考',
  minimal: '最小',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最大',
}

/** 未登记档位 id 的排序权重（大于任何已知强度，使它们统一落到末尾）。 */
const UNKNOWN_EFFORT_RANK = 100

/**
 * 把档位 id 列表按**强度**稳定排序（由弱到强，「关闭思考」在最左）。
 *
 * 强度序来自 `src/reasoning-ladder.ts` 的 `REASONING_EFFORT_RANK`（跨 provider 权威表），
 * 不另立一份 —— 两份必然漂移，而漂移的症状是「同一个档位在两处算出不同位置」。
 * 未登记的 id 排在末尾、彼此保持原相对顺序（与官方客户端 `?? ORDER.length` 同义）。
 */
export function sortEffortsByStrength(efforts: readonly string[]): string[] {
  return efforts
    .map((id, index) => ({ id, index, rank: reasoningRankOf(id) ?? UNKNOWN_EFFORT_RANK }))
    .sort((a, b) => (a.rank - b.rank) || (a.index - b.index))
    .map(({ id }) => id)
}

/**
 * 该模型在 UI 上可选的思考档位（复刻客户端 `gU()` + `displayReasoningEfforts()`）。
 *
 * 三条口径：
 * 1. `efforts` 取目录的 `thinking_config.enabled.efforts` 键，再**按强度序重排**（见下）；
 * 2. `supportsDisable` 为真时**追加** `none`（即「关闭思考」）；
 *    客户端 `gU()`：`… || e.includes('none') ? e : [...e, 'none']`。
 * 3. 两者皆无 → 返回空数组，调用方**不声明 `reasoning`**
 *    （UI 显示「当前模型未提供推理等级」，对应 IDE 的「不支持」）。
 *
 * ⚠️ **必须重排，不能原样透传目录键序**（2026-10-20 修正，此前这里写的是
 * 「目录顺序保持 —— 官方客户端也按对象键序渲染」，那句话**是错的**）。
 * 官方客户端拿到键序后还会再排一遍，取证是 CN 0.4.8 asar
 * `out/renderer/assets/index-DDa3WwIe.js`：
 * ```
 * REASONING_EFFORT_DISPLAY_ORDER = ["none","minimal","low","medium","high","xhigh","max"]
 * function displayReasoningEfforts(model){
 *   return availableReasoningEfforts(model)          // 这里才把 none 追加到末尾
 *     .map((e,i)=>({effort:e,index:i}))
 *     .sort((a,b)=> (RANK.get(a.effort) ?? ORDER.length) - (RANK.get(b.effort) ?? ORDER.length)
 *                   || a.index - b.index)            // 同排名 / 未登记 → 保持原序
 *     .map(({effort})=>effort)
 * }
 * ```
 * 即**按强度稳定排序、未登记排末尾**。`EffortControl` 与设置面板都只渲染这个结果。
 *
 * 不排的后果（实测，`dfmodel` 的真实键序 `high/max/low`）：DSH 侧拿到
 * `高 → 最大 → 低 → 关闭思考`，而依赖「位置 = 强度」的 UI（如
 * `dsh-codex-effort-slider` 的滑条）会把 `最大` 画在 `高` 左边、把
 * `关闭思考` 画到最右并点亮满格能量 —— 越往右越弱、关掉思考反而最亮。
 * 排序后是 `关闭思考 → 低 → 高 → 最大`，与 Qoder IDE 自己显示的顺序一致。
 *
 * ⚠️ **`qmodel` / `qmodel_latest` 这类「有 `disabled` 但无 `efforts`」的模型
 * 会得到 `['none']`** —— 即只提供「关闭思考」一项。这是**远端事实**
 * （用户 2026-09-28 确认「上面两个没有思考档位就是关闭的意思」），
 * **不要**给它们补默认档位。
 */
export function qoderEffortsFor(model: QoderFallbackModel): string[] {
  const efforts = [...(model.efforts ?? [])]
  if (model.supportsDisable === true && !efforts.includes('none')) efforts.push('none')
  return sortEffortsByStrength(efforts)
}

/**
 * 排队等待预算（毫秒），可用 `DSH_QODER_QUEUE_TIMEOUT_MS` 覆盖。
 *
 * ⚠️ **不能用 `parseInt(…) || 默认值`**：`0` 是**合法**配置（表示「不等，立即
 * 判超时」，单测就靠它验证该开关），而 `0` 是 falsy，会被 `||` 静默换成 30 分钟
 * —— 那会让这个开关在「想关掉排队等待」时**恰好失效**。故显式判 `undefined`。
 */
function resolveQueueTimeoutMs(): number {
  const raw = process.env.DSH_QODER_QUEUE_TIMEOUT_MS
  if (raw === undefined || raw.length === 0) return 30 * 60_000
  const parsed = Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed >= 0 ? parsed : 30 * 60_000
}

/** 同一账号连续排队到此次数后，优先试下一个可用账号。 */
const QUEUE_ACCOUNT_MAX_ATTEMPTS = 3
/** 长时间卡在同一账号时提前换号，避免等完服务端长延迟才发现队列没有进展。 */
const QUEUE_ACCOUNT_MAX_WAIT_MS = 20_000

/**
 * 读 `AbortSignal.aborted`（**刻意做成函数**）。
 *
 * 为什么不能内联 `signal?.aborted === true`：TS 会在 `await` 之前的一次
 * early-throw 之后把该表达式**静态窄化**为字面量 `false`，于是「等待期间被
 * 中止」这第二次检查会被判为「无重叠的比较」而**编译报错** —— 那个报错本身
 * 是假阳性（`aborted` 是随时间的可变状态）。经函数读取即可保留真实语义，
 * 也把「这里为什么再查一次」的意图写清楚。
 */
function isAborted(signal?: AbortSignal): boolean {
  return signal?.aborted === true
}

/**
 * 从 SSE 层抛出的 {@link ModelQueuedError} 里取出排队信息。
 *
 * `ModelQueuedError.queueInfo` 是已经解析好的 `QueueInfo`，但类型放宽成了
 * `Record<string, unknown>`（共享模块不该暴露 provider 私有类型）。
 * 这里原样取回 —— **不要再解析一次**（那会与已解析的结果产生两套口径）。
 */
function queueInfoOf(error: ModelQueuedError): QoderQueueInfo {
  return error.queueInfo as QoderQueueInfo
}

export function checkContext(text: string): void {
  const hint = text.match(/\bmaximum context length is \d[\d,]* tokens\b/i)
  if (hint) throw new LlmError(hint[0], CONTEXT_WINDOW_EXCEEDED_CODE, { status: 400 })
}

/**
 * 把 DSH 的工具 schema 映射成加密端点认的 `tools[]`。
 *
 * 形态取自客户端 `$Hc(A)`：
 * `{type:'function', function:{name, description?, parameters?}}` ——
 * `description` / `parameters` **缺省时该键不出现**（不是填空串/空对象）。
 *
 * ⚠️ 这是 `options.tools` 的**唯一出口**。适配器若不下发它，模型在 wire 上
 * 看不到任何函数定义，只能用正文里的 XML 文本臆造工具调用 —— 用户报障
 * 「qwen3.8-flash 执行任务出现任务调用 xml 泄露任务终止」的根因。
 *
 * @param tools - DSH 的 `GenerateOptions.tools`（可能缺席）。
 * @returns 可直接写入请求体顶层 `tools` 的数组；无工具时为空数组。
 */
export function buildQoderTools(
  tools: readonly { name: string; description: string; parameters: Record<string, unknown> }[] | undefined,
): QoderInferTool[] {
  if (tools === undefined || tools.length === 0) return []
  return tools.map((tool) => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      ...(tool.description.length > 0 ? { description: tool.description } : {}),
      ...(tool.parameters === undefined ? {} : { parameters: tool.parameters }),
    },
  }))
}

/** {@link buildQoderHistory} 的入参：DSH 序列化后的 wire 消息（OpenAI 形态）。 */
interface QoderWireMessage {
  role?: unknown
  content?: unknown
  tool_calls?: unknown
  tool_call_id?: unknown
}

/** 把 wire 消息的 content 归一化为字符串（工具调用消息的正文是空串）。 */
function qoderContentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (Array.isArray(content)) {
    return content
      .filter((block): block is { type: string; text: unknown } =>
        typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'text')
      .map((block) => String(block.text))
      .join('')
  }
  // `null`（assistant 只带 tool_calls 时的 OpenAI 规范值）与畸形值都退化为空串：
  // 客户端 `t2c()` 的 content 恒为字符串（`udn(r, '')`）。
  return ''
}

/**
 * 把 wire 消息的 content 数组**逐字段搬运**成多模态 parts。
 *
 * ## 为什么必须保留数组（真实缺陷，用户报障）
 *
 * 「给 qodercn 的 qwen3.8-flash 发送图片，模型说没读到图片」。
 *
 * 根因**不在** `chat_context.imageUrls` —— 客户端官方实现 `Hyc()` 就把那个字段
 * **恒置 `null`**（obf 产物原文：`function Hyc(A,e,t){return{text:A,features:[],
 * extra:{…},chatPrompt:"",imageUrls:null}}`），我们那行是忠实复刻。
 * 图片的正确通道是 **`messages[].content` 的多模态数组**：客户端 `eQc()` 把
 * `{type:'base64',media_type,data}` 转成 `{type:'image_url',image_url:{url}}`，
 * `bJc()` 再转成 `{type:'input_image',image_url:…}` 后发出。
 *
 * 而上游 `serializeMessages`（`src/openai-compat.ts`）**已经**把图片正确转成了
 * `{type:'image_url',image_url:{url:'data:…'}}` 放进 content 数组 ——
 * 是 `buildQoderHistory` 用 `qoderContentText()` 把它压成纯文本吃掉的。
 *
 * ⚠️ 这是本文件第三个同型缺陷（前两个：`tools` 不下发、工具历史丢
 * `tool_calls`）—— 都是「序列化层没保留多模态结构」。改动时务必三者一起想。
 *
 * ⚠️ **只保留协议认识的两个键**（与 `buildQoderInferPayload` 的「逐字段搬运」
 * 同一原则）：不要把 DSH 的内部字段（`id` / `source` / `attachment` 等）
 * 原样发给上游。
 *
 * @returns 规范化后的 parts；**无图或全部畸形**时返回 undefined（调用方据此
 *          决定是否降级为字符串，以免把纯文本消息也改成数组形态）。
 */
function qoderContentParts(content: unknown): Array<Record<string, unknown>> | undefined {
  if (!Array.isArray(content)) return undefined
  const parts: Array<Record<string, unknown>> = []
  let hasImage = false
  for (const raw of content) {
    if (typeof raw !== 'object' || raw === null) continue
    const block = raw as { type?: unknown; text?: unknown; image_url?: { url?: unknown } }
    if (block.type === 'text') {
      const text = String(block.text ?? '')
      if (text.length > 0) parts.push({ type: 'text', text })
      continue
    }
    if (block.type === 'image_url') {
      // ⚠️ 只搬 `url`：`image_url` 里可能还有 `detail` 等字段，客户端 `bJc()`
      // 只在存在时透传 `detail`，这里与它对齐（缺省不写该键）。
      const url = block.image_url?.url
      if (typeof url !== 'string' || url.length === 0) continue
      const detail = (block.image_url as { detail?: unknown }).detail
      parts.push({
        type: 'image_url',
        image_url: {
          url,
          ...(typeof detail === 'string' && detail.length > 0 ? { detail } : {}),
        },
      })
      hasImage = true
      continue
    }
    // 其余类型（如 Anthropic 风格的 `image`、`tool_result` 内层块）不由本函数处理：
    // 它们要么已被 `serializeMessages` 转成 image_url，要么不属于推理载荷。
  }
  // 无图时返回 undefined，让调用方继续用字符串形态（上游对字符串兼容性最好）。
  return hasImage ? parts : undefined
}

/**
 * 把 `serializeMessages` 的 wire 消息转成加密端点的 `messages[]`。
 *
 * ## 真实缺陷（本次修复）
 *
 * 早期实现写成「只保留 `content` 为字符串的消息」：
 *
 * ```ts
 * messages.filter((m) => typeof m.content === 'string')
 * ```
 *
 * 这有两个后果，都会让**多步工具调用**彻底坏掉：
 * 1. assistant 带工具调用时 `content` 是 **`null`**（OpenAI 规范）→ 整条消息
 *    被丢弃，模型**看不到自己调用过什么**；
 * 2. `role:'tool'` 消息的 `tool_call_id` 被一并丢掉 → 工具结果无法与调用配对。
 *
 * 于是模型只能反复重调同一个工具或凭空编造结果 —— 与 TRAE 那条已记录的
 * 同型缺陷（「消息序列化漏做 → 模型看不到工具调用与结果」）完全一致。
 *
 * 形态对齐客户端：assistant 挂 `tool_calls`，`role:'tool'` 挂 `tool_call_id`。
 */
export function buildQoderHistory(messages: readonly QoderWireMessage[]): QoderInferMessage[] {
  const history: QoderInferMessage[] = []
  for (const message of messages) {
    if (typeof message.role !== 'string') continue
    // ⚠️ 含图消息必须保留 content **数组**（见 `qoderContentParts` 的缺陷说明）；
    // 纯文本仍走字符串，保持与既有形态和上游兼容性逐字节一致。
    const parts = qoderContentParts(message.content)
    const content = parts === undefined ? qoderContentText(message.content) : parts
    const toolCalls = Array.isArray(message.tool_calls) && message.tool_calls.length > 0
      ? (message.tool_calls as QoderInferToolCall[])
      : undefined
    const toolCallId = typeof message.tool_call_id === 'string' ? message.tool_call_id : undefined
    // 三者皆空的消息没有承载意义（如只有 reasoning 的帧），跳过以免发出
    // 「空 assistant」这种会让上游困惑的条目。
    //
    // ⚠️ 判空必须把**图片**算作内容：`parts` 为非空数组（含 image_url）时
    // 即便 `qoderContentText` 结果为空串也不能丢弃 —— 否则「只发一张图、
    // 不带文字」的消息会被整条吃掉（用户报障场景之一）。
    const isEmpty = parts === undefined
      ? content.length === 0
      : (content as Array<Record<string, unknown>>).length === 0
    if (isEmpty && toolCalls === undefined && toolCallId === undefined) continue
    history.push({
      role: message.role,
      content,
      ...(toolCalls === undefined ? {} : { tool_calls: toolCalls }),
      ...(toolCallId === undefined ? {} : { tool_call_id: toolCallId }),
    })
  }
  return history
}

/**
 * SSE 空闲超时（毫秒）。
 *
 * 分两阶段：等待首 token 的窗口与两次 chunk 之间的最大静默，均可用环境变量
 * 覆盖（便于测试用短超时触发 TIMEOUT 路径）。**每次 `stream()` 调用时读取**
 * —— 模块顶层常量会在 import 时定型，导致测试里设环境变量不生效。
 *
 * 这层保护的必要性：半开 SSE 连接下 `reader.read()` 会永久挂起，
 * adapter 的 generator 永不返回，会话卡死在「运行中」，用户无法恢复。
 */
function resolveFirstTokenTimeoutMs(): number {
  return Number.parseInt(process.env.DSH_QODER_SSE_FIRST_TOKEN_TIMEOUT_MS ?? '', 10) || 120_000
}
function resolveChunkTimeoutMs(): number {
  return Number.parseInt(process.env.DSH_QODER_SSE_CHUNK_TIMEOUT_MS ?? '', 10) || 120_000
}

/** The SSE reader cannot start its first-token timer until fetch has returned headers. */
function resolveHeadersTimeoutMs(): number {
  const value = Number(process.env.DSH_QODER_HEADERS_TIMEOUT_MS)
  return Number.isFinite(value) && value > 0 ? value : 120_000
}

/** `QoderAdapter` 的构造选项。 */
export interface QoderAdapterOptions {
  /** 默认凭据 ref（仅用于类型/日志，实际解析走 `resolveCredential`）。 */
  credentialRef: CredentialRef
  /** 从凭据存储解析凭据。 */
  resolveCredential: (modelId?: string) => Promise<QoderCredential | undefined>
  /** 静默续期凭据。 */
  refresh: (accountId?: string) => Promise<void>
  /** 多账号池（用于限流时切换账号与模型黑名单）。 */
  accountPool?: AccountPool
  /**
   * 补齐凭据缺失的 **`uid`**（加密推理必需）。
   *
   * ⚠️ 为什么需要这个钩子：`uid` 是后加的字段，**在此之前的旧凭据里没有它**，
   * 而 `generate_runtime_auth_fields` 依赖它派生 `encrypt_user_info`。
   * 缺 uid 时 WASM 产出**签名无效**的请求 → 服务端回
   * `Signature invalid (101)`（真实缺陷，用户报障）。
   *
   * 传入旧凭据，实现应调一次 userinfo 取 `id`、**回写凭据存储**，
   * 并返回补好 uid 的新凭据；无法补齐时返回 undefined。
   *
   * 未提供该钩子、且凭据缺 uid 时，会**明确报错**而不是发出必然失败的请求。
   */
  resolveUid?: (credential: QoderCredential) => Promise<QoderCredential | undefined>
  /**
   * 读取图片附件的原始字节（内联为 data URL 用）。
   *
   * 由调用方桥接 `ctx.attachments.readImage(ref)`；未提供时收到图片会报
   * `UNSUPPORTED_CONTENT`（而不是静默丢弃）。
   */
  readImage?: (attachment: unknown) => Promise<{ data: Uint8Array; mediaType: string } | undefined>
  /**
   * 读取图片附件的**请求版本**（按像素预算与字节目标缩放后的字节）。
   */
  readImageRequest?: (
    attachment: unknown,
    target: ImageRequestTarget,
  ) => Promise<{ data: Uint8Array; mediaType: string } | undefined>
  /** 产品配置；默认 {@link QODER}。 */
  product?: QoderProduct
  /** 注入的 fetch（测试用）。 */
  fetchImpl?: typeof fetch
  /**
   * 当前生效账号的 id（额度受限时用于**标记该账号**）。
   *
   * ⚠️ 做成**回调**而不是构造期常量：账号会在 `refreshAll` / 限流切换 /
   * Channel Pack 手动启停后变化，构造期快照会标记到**已经不再使用**的账号上。
   * 未提供时跳过标记（仍会尝试切号），不会因此崩。
   */
  currentAccountId?: () => string | undefined
  /**
   * 根据本次凭据绑定请求账号及排队换号；初始化反查失败时不能回退共享默认账号。
   */
  queueAccountIdForCredential?: (credential: QoderCredential) => string | undefined | Promise<string | undefined>
  /** 排队期间成功切换账号时通知宿主。 */
  onQueueAccountSwitch?: () => void
  /** 排队换号失败时供宿主记录诊断日志。 */
  onQueueRotationFailure?: (reason: unknown) => void
  onQueueWait?: (state: { provider: string; model: string; attempt: number; retryAfterMs: number; queueInfo: Readonly<Record<string, unknown>> }) => void
  /** 注入时钟，仅用于让超时/排队边界测试不必真实等待。 */
  now?: () => number
  /**
   * 注入的休眠实现（**测试用**）。
   *
   * 排队重试要真等（单次最多 90s，另受总预算约束），单测不能真睡 —— 注入后即可断言
   * 「等了几次、每次多久」，并在毫秒级完成。
   */
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>
}

/** Qoder 模型适配器。使用 Bearer access_token 鉴权，仅支持 SSE。 */
export class QoderAdapter extends LlmAdapter {
  private readonly product: QoderProduct
  private readonly fetchImpl: typeof fetch
  /** 产品级兜底模型索引（`product.fallbackModels` 的 id → 条目）。 */
  private readonly fallbackIndex: ReadonlyMap<string, QoderFallbackModel>
  private liveCatalog: { models: readonly QoderFallbackModel[]; refreshedAt: number } | undefined
  private liveIndex: ReadonlyMap<string, QoderFallbackModel> | undefined
  private readonly repairStages = new Map<string, number>()
  private readonly catalogGate = new RemoteCatalogGate({ cooldownMs: QODER_CATALOG_RETRY_MS, now: () => this.now() })
  private missingCatalogCredential = false

  constructor(private readonly options: QoderAdapterOptions) {
    super()
    this.product = options.product ?? QODER
    this.fetchImpl = options.fetchImpl ?? fetch
    this.fallbackIndex = new Map(
      (this.product.fallbackModels ?? []).map((model) => [model.id, model]),
    )
  }

  private catalogTtlMs(): number {
    const raw = Number(process.env.DSH_QODER_CATALOG_TTL_MS)
    return Number.isFinite(raw) && raw >= 0 ? raw : QODER_CATALOG_TTL_MS
  }

  private currentModels(): readonly QoderFallbackModel[] {
    return this.liveCatalog?.models ?? this.product.fallbackModels
  }

  private currentModelIndex(): ReadonlyMap<string, QoderFallbackModel> {
    if (this.liveCatalog === undefined) return this.fallbackIndex
    return this.liveIndex ??= new Map(this.liveCatalog.models.map((model) => [model.id, model]))
  }

  private displayName(model: QoderFallbackModel): string {
    if (this.liveCatalog === undefined) return qoderDisplayName(model, this.product.catalogSnapshotDate)
    const price = model.priceFactor
    return `${model.name}${price === undefined ? '' : ` · x${price}`}`
  }

  private async ensureLiveCatalog(): Promise<void> {
    const age = this.liveCatalog && this.now() - this.liveCatalog.refreshedAt
    if (age !== undefined && age >= 0 && age < this.catalogTtlMs()) return
    await this.fetchCatalog(false)
  }

  private fetchCatalog(force: boolean): Promise<boolean> {
    return this.catalogGate.run(async () => {
      this.missingCatalogCredential = true
      let credential = await this.options.resolveCredential(undefined)
      if (!credential) return false
      this.missingCatalogCredential = false
      if (credential.uid === undefined && this.options.resolveUid !== undefined) {
        credential = await this.options.resolveUid(credential) ?? credential
      }
      const live = await fetchQoderLiveCatalog(credential, this.product, this.fetchImpl, () => this.now())
      if (!live) return false
      this.liveCatalog = live
      this.liveIndex = undefined
      return true
    }, force)
  }

  async refreshCatalog(): Promise<boolean> {
    // Do not repeatedly probe an empty account pool. A new account or a
    // transient UID lookup failure must still allow an immediate retry.
    if (this.missingCatalogCredential && !this.liveCatalog && this.catalogGate.cooling()
      && this.options.accountPool?.listAccountsByProvider?.(this.product.id).length === 0) return false
    return this.fetchCatalog(true)
  }

  catalogInfo(): QoderCatalogInfo {
    if (this.liveCatalog === undefined) return qoderCatalogInfo(this.product)
    return qoderLiveCatalogInfo(new Date(this.liveCatalog.refreshedAt).toISOString())
  }

  /**
   * 可中止的休眠；信号中止时立即 resolve（不抛错，由调用方检查 signal）。
   *
   * ⚠️ **必须响应 `signal`**：排队等待最长可达 30 分钟，用户中途取消会话时
   * 不能让 generator 卡在 `setTimeout` 里 —— 那会表现为「点了停止但没反应」。
   */
  private async sleep(ms: number, signal?: AbortSignal): Promise<void> {
    if (this.options.sleep !== undefined) {
      await this.options.sleep(ms, signal)
      return
    }
    if (ms <= 0 || signal?.aborted === true) return
    await new Promise<void>((resolve) => {
      const onAbort = (): void => { clearTimeout(timer); resolve() }
      const timer = setTimeout(() => {
        signal?.removeEventListener('abort', onAbort)
        resolve()
      }, ms)
      signal?.addEventListener('abort', onAbort, { once: true })
    })
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  /**
   * 描述本适配器拥有的 provider 路由。
   *
   * 对入参做防御性归一化：DSH 会强制校验 `info.id === provider`，而模型设置页
   * 会用该 id 计算 `deriveKeyRef(provider)`（内部调 `provider.toUpperCase()`）。
   * 一旦 provider 不是字符串（上游传入 undefined），直接回退到本产品的 id，
   * 避免 `undefined.toUpperCase is not a function` 在客户端炸开。
   */
  providerInfo(provider: string): LlmProviderInfo {
    const id = typeof provider === 'string' && provider.length > 0 ? provider : this.product.id
    return { id, name: this.product.displayName }
  }

  /**
   * 模型接受的输入模态。
   *
   * 按**模型**判定（兜底表的 `supportsImage`），不是按 provider 一刀切。
   * 未声明时**保守报 text**：宁可少报能力（用户改用文本描述），
   * 也不要报一个服务端不认的模态（请求会失败）。
   *
   * ⚠️ 兜底表是本地估计值，不是远端权威数据 —— 见 `qoder-product.ts` 的说明。
   */
  private inputModalitiesFor(model: string): readonly ('text' | 'image')[] {
    return this.currentModelIndex().get(model)?.supportsImage === true ? ['text', 'image'] : ['text']
  }

  /**
   * 完整模型目录（**不应用用户黑名单**），含最终展示名（倍率/免费标记）。
   *
   * 设置页必须渲染被关闭的模型（否则用户无法重新打开），而 `listModels` 会按
   * 黑名单过滤掉它们 —— RPC 层只能凭裸 id 补回，展示名与倍率随之丢失
   * （用户报障：「关闭的就没有显示倍率」）。详见 `model.list` 端点的注释。
   */
  listAllModels(): readonly { id: string; name: string }[] {
    return this.currentModels().map((model) => ({
      id: model.id, name: this.displayName(model),
      ...(model.isFree ? { isFree: true } : {}),
    }))
  }

  async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    // ⚠️ 没有任何已登录账号时返回空数组 → DSH 的 `buildModelCatalog` 把整个
    // provider 分组隐藏（它显式 `.filter(group => group.models.length > 0)`）。
    // ⚠️ 必须返回 `[]` 而**不能抛错**（抛错会被归入 catalog 的 `failures`，
    // 界面上反而多出一条 provider 报错）。
    if (!await providerCatalogVisible(this.options.accountPool, this.product.id)) return []
    await this.ensureLiveCatalog()
    // 用户在 Channel Pack 关闭的模型（黑名单制：不在表里即默认打开）。
    const disabled = this.options.accountPool?.disabledModelsFor(this.product.id)
    const source = this.currentModels()
    const listed = disabled === undefined || disabled.size === 0
      ? source
      : source.filter((model) => !disabled.has(model.id))
    return listed.map((model) => ({
      provider: this.product.id,
      id: model.id,
      // 倍率拼进 `name`（**不是** `description`）：composer 的模型切换菜单
      // 只渲染 name，description 仅用于 /model 弹窗。见 qoderDisplayName。
      name: this.displayName(model),
      description: this.catalogDescription(),
      inputModalities: this.inputModalitiesFor(model.id),
    }))
  }

  /**
   * 解析模型元信息。
   *
   * ⚠️ **`reasoning` 是「思考强度」选择器出现在模型菜单里的唯一入口**
   * （composer 读 `resolveModel().reasoning`）。此前本适配器**只声明了
   * `context`，从不声明 `reasoning`** → 中国版/国际版全都看不到档位选择器，
   * 尽管目录早已下发 `thinking_config`（用户报障「qoder中国版可以设置思考档位，
   * 我们应该按照他的设置给出可设置的档位选择」）。
   */
  async resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    await this.ensureLiveCatalog()
    const entry = this.currentModelIndex().get(model)
    const resolved: LlmResolvedModelInfo = {
      provider,
      id: model,
      name: entry === undefined ? model : this.displayName(entry),
      description: this.catalogDescription(),
      inputModalities: this.inputModalitiesFor(model),
    }
    // 上下文窗口：兜底表是**本地估计值**。未知模型不编造 context
    // （宁可让 DSH 用默认值，也不要报一个假的窗口大小）。
    if (entry !== undefined) resolved.context = { contextWindow: entry.contextWindow }
    // 思考档位：见 `qoderEffortsFor` 的三条口径（含「关闭思考」的追加规则）。
    if (entry !== undefined) {
      const efforts = qoderEffortsFor(entry)
      if (efforts.length > 0) {
        const fallback = entry.defaultEffort
        resolved.reasoning = {
          efforts: efforts.map((id) => ({
            id: ReasoningEffortId(id),
            name: QODER_EFFORT_NAMES[id] ?? id,
          })),
          // ⚠️ `defaultEffort` 必须落在 `efforts` 内 —— DSH 会直接拿它发请求，
          // 给一个不存在的档位会抛 `UNSUPPORTED_REASONING_EFFORT`
          // （同 `trae-adapter.ts` 的教训）。
          ...fallback !== undefined && efforts.includes(fallback)
            ? { defaultEffort: ReasoningEffortId(fallback) }
            : {},
        }
      }
    }
    return resolved
  }

  private catalogDescription(): string {
    if (this.liveCatalog !== undefined) {
      return 'Qoder 实时模型目录（官方 models.list 接口）。'
        + '倍率为该次目录下发时刻的参考值，仅供参考，不代表当前价格或实际扣费。'
    }
    return `Qoder 静态目录快照（${this.product.catalogSnapshotDate}）。`
      + '模型、倍率及免费状态可能已过期，仅供参考，不代表当前价格或实际扣费。'
      + '当前不支持远端目录刷新；刷新账号、余额或签到不会更新模型快照。'
  }

  async prepareCall(
    provider: string,
    model: string,
    signal?: AbortSignal,
  ): Promise<{ model: LlmResolvedModelInfo; stream: (options: GenerateOptions) => AsyncIterable<StreamChunk> }> {
    return {
      model: await this.resolveModel(provider, model, signal),
      stream: (options: GenerateOptions) => this.stream(options),
    }
  }

  stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    return observeStream(this.options.accountPool?.health, this.product.id, options.model, options.signal, () => this.streamTurn(options), this.options.accountPool?.spread)
  }

  private async *streamTurn(options: GenerateOptions): AsyncIterable<StreamChunk> {
    // 图片能力按**模型**判定（兜底表 supportsImage）。
    //
    // 这里**不能**放宽成「总是接受」：DSH 在 LlmRuntime 里按适配器播报的
    // `inputModalities` 决定要不要把图片投影成文本占位符，声明支持就必须真支持。
    const imageRefs = new Map<string, unknown>()
    for (const message of options.messages) {
      if (Array.isArray(message.content)) collectImages(message.content, imageRefs)
    }
    let imageUrls: Map<string, string> | undefined
    if (imageRefs.size > 0) {
      if (!this.inputModalitiesFor(options.model).includes('image')) {
        throw new LlmError(
          `qoder: 模型 "${options.model}" 不支持图片输入`,
          'UNSUPPORTED_CONTENT',
        )
      }
      if (this.options.readImage === undefined) {
        throw new LlmError('qoder: 图片输入需要附件服务', 'UNSUPPORTED_CONTENT')
      }
      // 保留**空 Map**（而非降级为 undefined）：图片存在但全部读取失败时，
      // 空 Map 仍会让 userContentParts 产出 [image unavailable] 占位符。
      imageUrls = new Map()
      const readImage = this.options.readImage
      for (const [id, ref] of imageRefs) {
        // ⚠️ 先试**请求版本**（缩放），拿不到才发原图 —— 见 projectRequestImage。
        const projected = await projectRequestImage(ref, {
          readImageRequest: this.options.readImageRequest,
          pixelBudget: this.product.imagePixelBudget,
          maxBytes: this.product.imageMaxBytes,
        })
        const image = projected ?? await readImage(ref)
        if (image === undefined) continue
        imageUrls.set(id, `data:${image.mediaType};base64,${Buffer.from(image.data).toString('base64')}`)
      }
    }

    // 1. 获取凭据（过期则先静默续期）
    let initialCredential = await this.options.resolveCredential(options.model)
    let activeAccountId = initialCredential === undefined ? undefined : await this.accountIdForCredential(initialCredential)
    if (initialCredential === undefined || isQoderExpired(initialCredential)) {
      initialCredential = await this.refreshCredential(options.model, activeAccountId)
      if (activeAccountId === undefined && initialCredential !== undefined) activeAccountId = await this.accountIdForCredential(initialCredential)
    }
    if (initialCredential === undefined || initialCredential.access_token.length === 0) {
      throw new LlmError('qoder: no usable credential; log in first', 'MISSING_CREDENTIAL')
    }

    // 2. 补齐 **uid**（加密推理必需）。
    //
    // ⚠️ `uid` 是后加字段，旧凭据里没有；缺它时 WASM 会产出**签名无效**的
    // 请求，服务端回 `Signature invalid (101)`（真实缺陷，用户报障）。
    // 这里调用注入的钩子补一次（实现会调 userinfo 并回写凭据）。
    let credential = await this.ensureUid(initialCredential)

    // 3. 走**加密推理**路径（客户端真实链路，认模型目录 key）。
    //
    // 目录 key（`qfmodel` 等）只有这条路能用；公开端点是另一套通用名。
    const messages = serializeMessages(options.messages, imageUrls)
    const systemText = options.system !== undefined && options.system.length > 0
      ? options.system
      : undefined

    /** 最后一条 user 消息即本轮提问；其余作为历史。 */
    const userMessages = messages.filter((m) => m.role === 'user')
    const lastUser = userMessages.at(-1)
    // ⚠️ 带图消息的 content 是**多模态数组**（见 `qoderContentParts`），
    // 只判 `typeof === 'string'` 会让 `chat_context.text` / `originalContent`
    // 退化成空串 —— 那会让模型收到「一张没有配文的图」，与用户实际输入不符。
    // 故两种形态都要取文本（数组时取其中的 text 块）。
    const userText = typeof lastUser?.content === 'string'
      ? lastUser.content
      : (Array.isArray(lastUser?.content)
          ? (lastUser.content as Array<{ type?: unknown; text?: unknown }>)
              .filter((block) => block.type === 'text')
              .map((block) => String(block.text ?? ''))
              .join('')
          : '')
    // ⚠️ 必须走 buildQoderHistory：早期内联的「只留 content 为字符串」过滤器
    // 会丢掉 assistant 的 tool_calls（content 为 null）与 tool 的 tool_call_id，
    // 使多步工具调用彻底坏掉（模型看不到自己调用过什么）。
    const history = buildQoderHistory(messages)
    // ⚠️ 工具定义必须真的下发：加密端点的顶层 `tools`。不下发时模型只能
    // 用正文里的 XML 文本臆造工具调用 → harness 认不出 → 任务终止
    // （用户报障「qwen3.8-flash 执行任务出现任务调用 xml 泄露任务终止」）。
    let stage = this.repairStages.get(options.model) ?? 0
    const prepareTools = () => {
      const clean = schemaRepair(stage, 20000, options.tools?.length)
      return buildQoderTools(!stage ? options.tools : options.tools?.map(tool => ({
        ...tool, parameters: clean(tool.parameters),
      })))
    }

    const fallback = this.currentModelIndex().get(options.model)

    /** 用给定凭据构造一次加密请求（首次与 401 重试共用，避免两处漂移）。 */
    const buildRequest = async (c: QoderCredential, host = this.product.encryptedInferBase): Promise<QoderInferRequest> => {
      const client = await QoderEncryptedInfer.create({
        user: {
          uid: c.uid!,
          securityOauthToken: c.security_oauth_token ?? c.access_token,
        },
        machineId: c.machine_id,
        metadata: { ...this.product.clientMetadata },
        host,
      })
      // 准备好的请求是纯数据（url/headers/body 字符串），返回时 wasm context
      // 已经没用了 —— 必须在 finally 里释放，否则它的分配每请求泄漏一次（#826）。
      try {
        return client.prepareInfer({
          modelKey: options.model,
          userText,
          ...(systemText !== undefined ? { systemText } : {}),
          isReasoning: fallback?.supportsThinking ?? false,
          history,
          // 工具定义：这是模型**唯一**能学到函数 schema 的通道，
          // 缺了它模型只能用正文 XML 臆造调用（真实缺陷）。
          tools: prepareTools(),
          ...(options.maxTokens !== undefined ? { maxTokens: options.maxTokens } : {}),
          ...(options.reasoningEffort !== undefined ? { reasoningEffort: options.reasoningEffort } : {}),
          ...(fallback?.supportsImage !== undefined ? { isVl: fallback.supportsImage } : {}),
          // 官方 `model_config` 的 display_name / max_input_tokens 必须带上。
          ...(fallback?.name !== undefined ? { displayName: fallback.name } : {}),
          ...(fallback?.contextWindow !== undefined ? { maxInputTokens: fallback.contextWindow } : {}),
          // ⚠️ **`business` 必填**，否则服务端把请求路由到错误的后端节点。
          //
          // 实测（2026-09-20）：不带 `business` 时 `qfmodel`（Qwen3.8-Flash）
          // 恒落到故障节点 `oa_qwen-plus-2025-04-28` 并返回
          // `[FAIL]node:... msg:Execution failed`；补上 `business` 后立即正常
          // （其余模型如 `qmodel_38max` 恰好不受影响，故早期排查易误判为
          // 「该模型服务端故障」）。`agent` / `sec_scan` 等取值都能通。
          //
          // 源码依据：`MPi(A) { return A === 'sec_scan' ? 'security' : 'default' }`
          // —— 服务端按 `business.type` 选路由池，缺字段会走异常分支。
          business: { type: 'agent' },
        })
      } finally {
        client.dispose()
      }
    }

    // 3. 发送（⚠️ 头必须原样透传：Authorization 是 WASM 生成的
    //    `Bearer COSY.<载荷>.<签名>`，用普通 Bearer 覆盖会 403 Signature invalid）
    //
    // ## 三种 403 的语义**互不相同**，必须分开处理
    //
    // | 形态 | 判据 | 处理 |
    // |---|---|---|
    // | **排队** | 业务码 `10605`（`model_queued`） | 按服务端给的延迟**内部等待后重试**（见下） |
    // | 重复请求 | 业务码（客户端 `_TA="duplicate_request"`） | 不刷新凭据，直接重发一次 |
    // | 认证失败 | 业务码 `105`（`auth_error`）或 401 | 续期凭据后重试（**唯一**该走 refresh 的情形） |
    //
    // ⚠️ **真实缺陷**（用户报障，2026-09-27）：旧实现把**所有** 401/403 都当认证
    // 失败 → 排队时白白续期一次，再落到 harness 的 5 次通用退避（500/1000/2000/
    // 4000/8000 ≈ 共 15.5 秒）—— 而服务端明确要求等 30 秒，于是**永远等不到**；
    // 中国版那条「等 2 秒就能成功」的瞬时排队也因走错路径而反复失败。
    const queueStartedAt = this.now()
    const queueTimeoutMs = resolveQueueTimeoutMs()
    const queueDeadline = queueStartedAt + queueTimeoutMs
    let queueAttempts = 0
    let authRefreshed = false
    let duplicateRetried = false
    let response: Response
    /**
     * 已尝试过的账号 id（本次请求换号用）。
     *
     * ⚠️ 必须跨重试保留（不能在每次迭代里新建）：它是「**已试过哪些账号**」的
     * 记录，用来保证每个账号最多试一次、试完才判定「全部受限」。每次迭代重置
     * 会让切换在两个账号之间**无限来回**。
     */
    const triedAccounts = new Set<string>()
    /**
     * **当前生效账号的 id**（会随额度或排队切号而更新）。
     *
     * ⚠️ 是**局部可变**状态、而不是每次都问 `this.options.currentAccountId()`：
     * 那个回调返回的是「池当前的默认账号」，一旦我们切到下一个账号它**不会跟着变**
     * —— 若用它标记，切到 B 后失败时会**再标记一次 A**，而 B 从未被标记，
     * 下次取号又把 B 选中，于是在 A/B 之间**反复空转**
     *（写单测时实测到了：标记记录是 `['acct-A','acct-A']` 而非 `['acct-A','acct-B']`）。
     */
    if (activeAccountId !== undefined && activeAccountId.length > 0) {
      triedAccounts.add(activeAccountId)
    }
    const queueTriedAccounts = new Set<string>()
    let queueActiveAccountId: string | undefined
    let accountQueueAttempts = 0
    let accountQueueStartedAt: number | undefined
    let accountQueueLastCheckAt: number | undefined
    let queueRotationNoticeEmitted = false
    let emittedAnyChunk = false

    /** HTTP 与 SSE 排队共用：宽限后只在本次请求里切换，不写额度限制。 */
    const retryQueuedRequest = async (queueInfo: QoderQueueInfo | undefined): Promise<void> => {
      failAttempt({ code: 'QUEUE', retryAfterMs: qoderQueueDelayMs(queueInfo) })
      const attempts = ++queueAttempts
      this.assertQueueCanContinue(attempts, queueDeadline, options)
      accountQueueAttempts += 1

      const now = this.now()
      accountQueueStartedAt ??= now
      const queueWaitMs = now - accountQueueStartedAt
      const queueElapsedMs = Math.max(0, now - queueStartedAt)
      const rotationDue = accountQueueAttempts >= QUEUE_ACCOUNT_MAX_ATTEMPTS
        || (queueElapsedMs >= QUEUE_ACCOUNT_MAX_WAIT_MS && accountQueueLastCheckAt === undefined)
        || (accountQueueLastCheckAt !== undefined
          && now - accountQueueLastCheckAt >= QUEUE_ACCOUNT_MAX_WAIT_MS)
      if (rotationDue) {
        // 首次检查在三次排队后触发；没有备用号时每 20 秒再检查一次，避免高频读账号存储。
        accountQueueAttempts = 0
        accountQueueLastCheckAt = now
        let switched: { credential: QoderCredential; accountId: string } | undefined
        try {
          const resolvedQueueId = await this.queueAccountIdForCredential(credential)
          if (resolvedQueueId !== undefined && resolvedQueueId.length > 0) {
            queueActiveAccountId = resolvedQueueId
            queueTriedAccounts.add(resolvedQueueId)
          }
          switched = await this.switchAccountOnQueue(
            options, queueTriedAccounts, queueActiveAccountId, credential,
          )
        } catch (error) {
          // 账号池偶发读盘/凭据服务错误时仍可排队重试原账号；不吞掉取消信号。
          if (isAborted(options.signal)) throw new LlmError('qoder: 排队等待期间请求已取消', 'QUEUE')
          if (error instanceof LlmError && error.code === 'QUEUE') throw error
          if (!queueRotationNoticeEmitted) {
            queueRotationNoticeEmitted = true
            try { this.options.onQueueRotationFailure?.(error) } catch { /* 诊断回调不影响请求 */ }
          }
        }
        this.assertQueueCanContinue(attempts, queueDeadline, options)
        if (switched !== undefined) {
          credential = switched.credential
          queueActiveAccountId = switched.accountId
          activeAccountId = switched.accountId
          triedAccounts.add(switched.accountId)
          authRefreshed = false
          accountQueueAttempts = 0
          accountQueueStartedAt = undefined
          accountQueueLastCheckAt = undefined
          queueRotationNoticeEmitted = false
          try { this.options.onQueueAccountSwitch?.() } catch { /* 状态通知不影响请求 */ }
          return
        }
        if (!queueRotationNoticeEmitted) {
          queueRotationNoticeEmitted = true
          try { this.options.onQueueRotationFailure?.(undefined) } catch { /* 诊断回调不影响请求 */ }
        }
      }

      await this.waitForQueue(queueInfo, attempts, queueDeadline, options)
    }
    // 4. 剥掉加密端点的响应信封，交给统一的 OpenAI SSE 消费器。
    //
    // ⚠️ **必须放在重试循环内**：排队错误的**第二种**下发形态是
    // **HTTP 200 + SSE 内嵌 `{code:"10605",…}` 帧**（真实缺陷，用户报障
    // 2026-09-27 —— 第一版修复只覆盖了 HTTP 403 形态，于是这条路径被
    // SSE 消费器归为 `SERVER` 直接抛给 harness，以 500…8000ms 快退避重试
    // 5 次，而服务端要求等 30 秒，**永远等不到**）。
    let hostFallbackUsed = false
    const alternateHost = this.product.encryptedInferBaseAlt !== undefined
      && this.product.encryptedInferBaseAlt !== this.product.encryptedInferBase
      ? this.product.encryptedInferBaseAlt : undefined
    for (;;) {
      const request = await buildRequest(credential, hostFallbackUsed && alternateHost !== undefined
        ? alternateHost : this.product.encryptedInferBase)
      response = await dispatchAttempt(() => this.sendEncrypted(request, options), activeAccountId)

      // 主机级失败：api2 对设备令牌可能返回 404（官方 CLI 已把 dt- 迁到
      // api3；见 qoder-product.ts 的 encryptedInferBaseAlt）。换备用 host
      // 只重试一次，凭据与请求体不变。
      if (!response.ok && response.status === 404 && !hostFallbackUsed && alternateHost !== undefined) {
        discardResponseBody(response)
        hostFallbackUsed = true
        continue
      }

      if (!response.ok && (response.status === 401 || response.status === 403)) {
        // ⚠️ 必须**先读体再判断**，且 body 只能读一次 —— 排队信息就藏在
        // `message` 那个 JSON 字符串里（见 `parseQoderQueueError`）。
        const errorText = await response.text().catch(() => '')
        if (!hostFallbackUsed && alternateHost !== undefined
          && /login\s*expired|login_expired|登录已过期|登录过期|未登录/i.test(errorText)) {
          hostFallbackUsed = true
          continue
        }
        const queueInfo = parseQoderQueueError(errorText)
        // `pricingUrl` 只在错误对象里出现，解析失败就是 undefined，判据自然不成立。
        let errorBody: unknown
        try { errorBody = JSON.parse(errorText) } catch { errorBody = undefined }
        const businessCode = typeof errorBody === 'object' && errorBody !== null
          ? (errorBody as { code?: unknown }).code : undefined
        const explicitlyExpired = String(businessCode) === '105'

        if (!explicitlyExpired && queueInfo !== undefined) {
          if (qoderQueueDelayMs(queueInfo) === undefined) queueInfo.retry_after_ms = retryAfterMsFromResponse(response.headers)
          await retryQueuedRequest(queueInfo)
          continue
        }

        // ⚠️ **额度受限也要切账号**（用户要求，2026-09-27）。
        //
        // 这条与 SSE 层那条**必须都有**：Qoder 的额度错误实测走 SSE 通道
        // （HTTP 200），但若哪天服务端改成用 HTTP 状态码下发，只处理一条就会漏。
        // 两处调用**同一个** `switchAccountOnQuota`，不会漂移。
        //
        // 判据有三种形态，都要认（issue #721 补齐后两种）：
        //   - 业务码 `110`（计费日额度）或 `112`（套餐/模型额度）；
        //   - 明确的 billing 文案；
        //   - 错误体里带 `pricingUrl` —— 这是 Qoder CN「去购买」引导页的形态，
        //     没有码也没有上述文案，只认前两者时死号永远不被标记。
        if (!explicitlyExpired && (isBillingBusinessCode(businessCode) || looksLikeBillingError(errorText) || hasPricingHint(errorBody) || isQoderUpstreamQuota(errorBody))) {
          const switched = await this.switchAccountOnQuota(options, triedAccounts, activeAccountId)
          if (switched !== undefined) {
            credential = switched.credential
            activeAccountId = switched.accountId
            authRefreshed = false // 新账号可再续期一次
            accountQueueAttempts = 0
            accountQueueStartedAt = undefined
            accountQueueLastCheckAt = undefined
            continue
          }
          throw new LlmError(`qoder: ${errorDetail(errorText)}`, 'QUOTA_EXCEEDED', { status: response.status })
        }

        // 非排队：认证失败才续期（每个账号最多一次，避免刷爆 userinfo）。
        if (!authRefreshed) {
          authRefreshed = true
          const refreshed = await this.refreshCredential(options.model, activeAccountId)
          if (refreshed === undefined || refreshed.access_token.length === 0) {
            throw new LlmError('qoder: credential expired and refresh failed', 'AUTH', { status: response.status })
          }
          credential = await this.ensureUid(refreshed)
          continue
        }
        throw new LlmError(`qoder: ${errorDetail(errorText)}`, httpErrorCode(response.status), { status: response.status })
      }

      // 重复请求（客户端 `duplicate_request`）：凭据没问题，重发一次即可。
      if (!response.ok && response.status === 409 && !duplicateRetried) {
        discardResponseBody(response)
        duplicateRetried = true
        continue
      }

      if (!response.ok) {
        const errorText = await response.text().catch(() => '')
        checkContext(errorText)
        if (response.status === 400 && options.tools?.length && stage < 2 && /illegal\s+\$?ref\b/i.test(errorText)) {
          this.repairStages.set(options.model, ++stage)
          continue
        }
        throw new LlmError('qoder: ' + errorDetail(errorText), httpErrorCode(response.status), {
          status: response.status,
          ...(response.status === 429 ? { providerRetryAfterMs: Math.min(1800000, retryAfterMsFromResponse(response.headers) ?? 1800000) } : {}),
        })
      }

      // ⚠️ 消费 SSE 时捕获流内排队错误，走与 HTTP 层完全相同的有限重试策略。
      // `consumeOpenAiSse` 是生成器，所以这里手动迭代其结果并捕获流内业务错误。
      const inner = consumeOpenAiSse(
        unwrapQoderEnvelopeStream(response, 'qoder'),
        { signal: options.signal },
        {
          label: 'qoder',
          throwIfError: (data) => {
            if (data && typeof data === 'object' && !('choices' in data)) checkContext(JSON.stringify(data))
            if (isQoderUpstreamQuota(data)) throw new LlmError(`qoder: ${errorDetail(JSON.stringify(data))}`, 'QUOTA_EXCEEDED')
            if (typeof data === 'object' && data !== null && (data as { choices?: unknown }).choices === undefined
              && String((data as { code?: unknown }).code) === '105') {
              throw new LlmError(`qoder: ${errorDetail(JSON.stringify(data))}`, 'AUTH')
            }
          },
          firstTokenTimeoutMs: resolveFirstTokenTimeoutMs(),
          chunkTimeoutMs: resolveChunkTimeoutMs(),
          ...options.maxTokens === undefined ? {} : { maxTokens: options.maxTokens },
        },
      )
      const iterator = inner[Symbol.asyncIterator]()
      let queued = false
      for (;;) {
        let step: IteratorResult<StreamChunk>
        try {
          step = await iterator.next()
        } catch (error) {
          if (error instanceof ModelQueuedError) {
            // 已向下游发出片段后不能重放排队请求，避免重复正文或工具调用。
            if (emittedAnyChunk) throw error
            const queueInfo = { ...queueInfoOf(error) }
            if (qoderQueueDelayMs(queueInfo) === undefined) queueInfo.retry_after_ms = retryAfterMsFromResponse(response.headers)
            await retryQueuedRequest(queueInfo)
            queued = true
            break
          }
          // 社区实现确认业务码 105 是登录过期；仅在未输出时续期并重试一次。
          if (error instanceof LlmError && error.code === 'AUTH') {
            if (emittedAnyChunk || authRefreshed) throw error
            authRefreshed = true
            const refreshed = await this.refreshCredential(options.model, activeAccountId)
            if (refreshed === undefined || refreshed.access_token.length === 0) {
              throw new LlmError('qoder: credential expired and refresh failed', 'AUTH')
            }
            credential = await this.ensureUid(refreshed)
            queued = true
            break
          }
          // ⚠️ **额度受限（110）要标记 + 切账号**（用户要求，2026-09-27）。
          //
          // ⚠️ 必须**在这里**捕获（SSE 层）而不只在 HTTP 层：Qoder 的额度错误
          // 实测以 **HTTP 200 + SSE 内嵌帧** 下发（与排队同通道），
          // 只在 HTTP 层处理会漏掉真实链路。
          if (isQuotaExceededError(error)) {
            // 已输出正文或工具调用时不能重发整轮，否则会重复内容或副作用。
            if (emittedAnyChunk) throw error
            const switched = await this.switchAccountOnQuota(options, triedAccounts, activeAccountId)
            if (switched !== undefined) {
              credential = switched.credential
              activeAccountId = switched.accountId
              authRefreshed = false
              accountQueueAttempts = 0
              accountQueueStartedAt = undefined
              accountQueueLastCheckAt = undefined
              queued = true // 复用「回到循环顶部重发」的语义
              break
            }
            throw error // 无可用账号 → 如实抛出（已含额度语义）
          }
          throw error
        }
        if (step.done === true) break
        emittedAnyChunk = true
        yield step.value
      }
      if (queued) continue
      return
    }
  }

  /**
   * 额度受限时：**标记当前账号该模型受限到 UTC+8 当日 24:00，然后切下一个账号**。
   *
   * ## 用户要求（2026-09-27）
   *
   * 它们的错误文案里**带重置时间**（`parseRateLimitError` 从中解析）；
   * Qoder **不带** —— 故这里用 {@link nextUtc8DayStartMs} **自己算**
   * 「UTC+8 当日 24:00」。**不能**复用 `parseRateLimitError`：它会因解析不到
   * 时间而退回「1 小时后」（`Date.now() + 3_600_000`），那对**按自然日**结算的
   * 额度是错的 —— 会让标记过早失效，用户 1 小时后再撞一次同样的墙。
   *
   * @param activeAccountId - **当前正在使用的**账号 id（见下）。
   * @returns 新凭据；无可用账号时 `undefined`（调用方如实抛出原错误）。
   */
  private async switchAccountOnQuota(
    options: GenerateOptions,
    tried: Set<string>,
    activeAccountId: string | undefined,
  ): Promise<{ credential: QoderCredential; accountId: string } | undefined> {
    noteKind('quota')
    const pool = this.options.accountPool
    if (pool === undefined) return undefined

    // ① 记录「本账号 + 本模型」受限到 UTC+8 当日 24:00。
    //
    // ⚠️ 只标记**该模型**（不标记账号全部模型）：额度是「模型 + 账号」维度的，
    // 该账号在别的模型上仍可能可用（`modelRateLimits` 的既有语义即如此）。
    //
    // ⚠️ 用的是调用方传入的 `activeAccountId`，**不是** `this.options.currentAccountId()`：
    // 后者是「会话启动时/池当前的默认账号」，一旦我们切换到下一个账号，它**不会
    // 跟着变** —— 若用它标记，切到 B 后失败时会**再标记一次 A**，而 B 从未被标记，
    // 下次取号又把 B 选中，导致在 A/B 之间**反复空转**（写单测时实测到了：
    // 标记记录是 `['acct-A','acct-A']` 而非 `['acct-A','acct-B']`）。
    if (activeAccountId !== undefined && activeAccountId.length > 0) {
      await pool.updateModelRateLimit(activeAccountId, options.model, nextUtc8DayStartMs())
      tried.add(activeAccountId)
    }

    // ② 取下一个可用账号。
    //
    // ⚠️ 必须传 `tried`：池按「限流重置时间最早到期」排序，**刚失败的账号可能
    // 仍排第一**，不排除就会拿回同一个、命中下面的检查而立即放弃切换。

    const next = await pool.getAvailableAccount(this.product.id, options.model, tried)
    if (next === null || tried.has(next.entry.id)) return undefined
    tried.add(next.entry.id)

    const credential = next.credential as QoderCredential
    // 切号后必须重新过一遍 uid 补齐（每个账号的 uid 不同）。
    return { credential: await this.ensureUid(credential), accountId: next.entry.id }
  }

  private async accountIdForCredential(credential: QoderCredential): Promise<string | undefined> {
    return this.options.queueAccountIdForCredential !== undefined
      ? await this.options.queueAccountIdForCredential(credential)
      : this.options.currentAccountId?.()
  }

  private async refreshCredential(model: string, accountId?: string): Promise<QoderCredential | undefined> {
    await this.options.refresh(accountId)
    return accountId !== undefined && this.options.accountPool !== undefined
      ? await this.options.accountPool.resolveCredentialForAccount(accountId) as QoderCredential | undefined
      : await this.options.resolveCredential(model)
  }

  /** 排队时反查本次凭据所属账号；本地存储短暂失败不能中断请求。 */
  private async queueAccountIdForCredential(credential: QoderCredential): Promise<string | undefined> {
    try {
      return await this.options.queueAccountIdForCredential?.(credential)
    } catch {
      return undefined
    }
  }

  /**
   * 排队持续没有进展时换到另一个账号。
   *
   * 只跳过当前请求已试过的账号，不写 `modelRateLimits`：排队是临时服务状态，
   * 不代表账号额度耗尽。无法补齐候选账号凭据时跳过该账号，继续找下一个。
   */
  private async switchAccountOnQueue(
    options: GenerateOptions,
    tried: Set<string>,
    activeAccountId: string | undefined,
    activeCredential: QoderCredential,
  ): Promise<{ credential: QoderCredential; accountId: string } | undefined> {
    const pool = this.options.accountPool
    if (pool === undefined) return undefined
    if (activeAccountId !== undefined && activeAccountId.length > 0) tried.add(activeAccountId)

    for (;;) {
      const next = await pool.getAvailableAccount(this.product.id, options.model, tried)
      if (next === null || tried.has(next.entry.id)) return undefined
      tried.add(next.entry.id)
      try {
        const candidate: unknown = next.credential
        if (!isUsableQoderCredential(candidate)) continue
        // 初始凭据可能来自单账号兼容入口，或账号反查暂时不可用；若池返回同一
        // 份凭据，跳过它继续找下一个，避免“看似换号、实际仍发给原账号”。
        if (candidate.access_token === activeCredential.access_token) continue
        const credential = await this.ensureUid(candidate)
        return { credential, accountId: next.entry.id }
      } catch (error) {
        // 老账号可能缺 uid 且无法补齐；它不应阻挡后续健康账号。
        if (error instanceof LlmError && error.code === 'MISSING_CREDENTIAL') continue
        throw error
      }
    }
  }

  /**
   * 排队等待（HTTP 层与 SSE 层**共用**）。
   *
   * 两处形态必须走同一套判据，否则会再次出现「只修了一条路径」的缺陷。
   */
  private async waitForQueue(
    queueInfo: QoderQueueInfo | undefined,
    attempts: number,
    deadline: number,
    options: GenerateOptions,
  ): Promise<void> {
    // ⚠️ **先判时间、再判次数**：时间上限是硬约束（用户可调），次数上限只是
    // 防御性兜底。反过来写会让「180 次空转」在绝大多数情况下先生效，
    // 使 `DSH_QODER_QUEUE_TIMEOUT_MS` **形同虚设**（写用例时实测到了）。
    //
    // ⚠️ 用 `>=` 而不是 `>`：上限为 **0** 是合法配置（「不等，立即判超时」），
    // 而同一毫秒内 `Date.now() > now + 0` 为 **false**，会让它**先等一次**才
    // 超时 —— 那与「0 = 不等待」的语义不符（单测专门守这一点）。
    this.assertQueueCanContinue(attempts, deadline, options)
    const waitMs = qoderQueueDelayMs(queueInfo)
    // ⚠️ 拿不到服务端延迟时**不忙等**：用保守的短退避，避免瞬间烧掉机会
    // （客户端 W7c() 此时会退回 ltA() 指数退避）。
    // 预留剩余总预算，不能因为一次较长的 Retry-After 越过用户设定的总超时。
    // 服务端给出 0 时保留极短间隔，避免不同机器上出现无间隔的忙循环。
    const requestedWaitMs = Math.max(100, waitMs ?? 1_000)
    const remainingMs = Math.max(0, deadline - this.now())
    const delayMs = Math.min(requestedWaitMs, remainingMs)
    try {
      this.options.onQueueWait?.({ provider: this.product.id, model: options.model, attempt: attempts, retryAfterMs: delayMs, queueInfo: { ...queueInfo } })
    } catch {}
    await this.sleep(delayMs, options.signal)
    // ⚠️ 这次检查**不是**上一次的重复：它检测的是「**等待期间**被中止」。
    // `AbortSignal.aborted` 是随时间的可变状态，但 TS 会静态窄化成字面量
    // `false` 而报「无重叠」—— 故经**不透明函数**读取，避免静态收窄掩盖
    // 这个真实场景（`await` 之后状态可能已变）。
    if (isAborted(options.signal)) {
      throw new LlmError('qoder: 排队等待期间请求已取消', 'QUEUE')
    }
    if (this.now() >= deadline) {
      throw new LlmError('qoder: 排队等待超时', 'QUEUE')
    }
  }

  /** 对总等待时长、总尝试次数和用户取消做统一检查。 */
  private assertQueueCanContinue(
    attempts: number,
    deadline: number,
    options: GenerateOptions,
  ): void {
    if (this.now() >= deadline) {
      throw new LlmError('qoder: 排队等待超时', 'QUEUE')
    }
    if (attempts > QUEUE_MAX_ATTEMPTS) {
      throw new LlmError(
        `qoder: 排队重试超过上限（${QUEUE_MAX_ATTEMPTS} 次）`,
        'QUEUE',
      )
    }
    if (isAborted(options.signal)) {
      throw new LlmError('qoder: 排队等待期间请求已取消', 'QUEUE')
    }
  }

  /**
   * 确保凭据带 **`uid`**（加密推理必需），必要时经注入钩子补齐。
   *
   * ⚠️ 缺 uid 时**不能静默用空串发请求** —— 那样 WASM 会产出签名无效的
   * 请求，服务端回 `Signature invalid (101)`，用户看到的是「签名错误」
   * 而非「凭据不完整」，极难定位（真实缺陷）。这里宁可明确报错。
   */
  private async ensureUid(credential: QoderCredential): Promise<QoderCredential> {
    if (credential.uid !== undefined && credential.uid.length > 0) return credential

    const patched = await this.options.resolveUid?.(credential)
    if (patched?.uid !== undefined && patched.uid.length > 0) return patched

    throw new LlmError(
      'qoder: 凭据缺少 uid，加密推理无法签名（请重新登录该账号）',
      'MISSING_CREDENTIAL',
    )
  }

  /** 发送一次**加密**推理请求（`agent_chat_generation`）。 */
  private async sendEncrypted(
    request: { url: string; headers: Record<string, string>; body: string },
    options: GenerateOptions,
  ): Promise<Response> {
    options.signal?.throwIfAborted()
    const headers = new Headers(request.headers)
    headers.set('Accept', 'text/event-stream')
    const deadline = new AbortController()
    // Keep parent cancellation connected for the response body as well. The
    // deadline timer itself is removed as soon as response headers arrive.
    const signal = options.signal === undefined ? deadline.signal
      : AbortSignal.any([options.signal, deadline.signal])
    const timeout = new LlmError('qoder: 等待响应头超时', 'TIMEOUT')
    let rejectAbort: (reason: unknown) => void = () => {}
    const aborted = new Promise<never>((_, reject) => { rejectAbort = reject })
    const onAbort = (): void => rejectAbort(signal.reason)
    signal.addEventListener('abort', onAbort, { once: true })
    const timer = setTimeout(() => deadline.abort(timeout), resolveHeadersTimeoutMs())
    try {
      const response = this.fetchImpl(request.url, {
        method: 'POST',
        headers,
        body: request.body,
        signal,
      }).then(value => {
        // A custom fetch may ignore cancellation and resolve late. Its body
        // still belongs to this abandoned attempt and must not remain open.
        if (signal.aborted) {
          void value.body?.cancel().catch(() => {})
          throw signal.reason
        }
        return value
      })
      return await Promise.race([response, aborted])
    } catch (error) {
      if (options.signal?.aborted) throw error
      if (deadline.signal.aborted) throw timeout
      if (isTransportError(error)) {
        throw new LlmError(`qoder: transport error: ${error instanceof Error ? error.message : String(error)}`,
          'TRANSPORT', { cause: error as Error })
      }
      throw error
    } finally {
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
    }
  }
}

/**
 * 判断当前是否落在错峰折扣窗口内（本地推算）。
 *
 * ⚠️ **为什么不直接用目录的 `promotion.active`**：那是**目录下发那一刻**的
 * 快照，客户端长时间不重启就会过期 —— 用它会让用户在窗口外看到折后价
 * （按折扣价预期、实际按原价计费），或窗口内看不到折扣。
 * 窗口本身（`windowStart`/`windowEnd`）稳定，故按当前时间**本地推算**。
 *
 * 窗口按 **UTC+8** 计（目录 `timezone: Asia/Singapore`，与用户所在时区一致）；
 * 支持跨零点（如 22:00–08:00）。窗口字段缺失时回退到目录的 `active`。
 */
export function promotionActiveNow(promotion: QoderModelPromotion, now: Date): boolean {
  const { windowStart, windowEnd } = promotion
  if (windowStart === undefined || windowEnd === undefined) return promotion.active
  const toMinutes = (hhmm: string): number | undefined => {
    const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim())
    if (m === null) return undefined
    const h = Number(m[1]); const min = Number(m[2])
    return h < 24 && min < 60 ? h * 60 + min : undefined
  }
  const start = toMinutes(windowStart)
  const end = toMinutes(windowEnd)
  if (start === undefined || end === undefined) return promotion.active

  // 取 UTC+8 的「墙上时间」（目录时区与用户一致，故无需真实时区换算）
  const utc8 = new Date(now.getTime() + 8 * 3_600_000)
  const minutes = utc8.getUTCHours() * 60 + utc8.getUTCMinutes()
  return start <= end
    ? minutes >= start && minutes < end
    : minutes >= start || minutes < end
}

/**
 * 生成模型选择器里显示的名字。
 *
 * ```
 * Qwen3.8-Flash · 快照 x0（2026-09-21，仅参考）
 * Qwen3.8-Max · 快照 x0.2（2026-09-21，仅参考）
 * ```
 *
 * ⚠️ **倍率必须写进 `name` 而不是 `description`**：composer 的模型切换菜单
 * 只渲染 `name`（见 dsh-client-ui-model-selection 的 ModelSelect：
 * `children: model.name`），`description` 仅用于 `/model` 弹窗。
 *
 * 历史促销窗口不能证明今天仍有同样的活动。只显示采集时的原始倍率，
 * 不再按当前时钟推算“当前价”，也不把历史 x0 宣称为当前免费。
 */
export function qoderDisplayName(model: QoderFallbackModel, snapshotDate?: string): string {
  const price = model.priceFactor
  const reference = snapshotDate === undefined ? '仅参考' : `${snapshotDate}，仅参考`
  return `${model.name} · 快照${price === undefined ? '' : ` x${price}`}（${reference}）`
}

/**
 * 在 `ctx.llm` 上注册 Qoder provider 路由与适配器。
 *
 * 路由名与展示名由产品配置驱动，得到 `qoder`。
 *
 * ⚠️ 刻意**不**向 DSH 声明可配置 provider（`registerConfigurableProviders`）——
 * 详见 `llm-register-compat.ts` 模块头。
 */
export function registerQoderLlm(ctx: Context, options: QoderAdapterOptions): QoderAdapter {
  const product = options.product ?? QODER
  const adapter = new QoderAdapter(options)
  registerAdapterIdempotent(ctx.llm, [product.id], adapter, undefined, undefined, ctx)
  // 返回实例：Channel Pack「显示列表」需要 `listAllModels()`（不受黑名单影响、
  // 带最终展示名/倍率）。`ctx.llm` 不透传自定义方法，须由调用方持有引用。
  return adapter
}
