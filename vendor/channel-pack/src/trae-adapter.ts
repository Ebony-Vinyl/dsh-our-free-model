import { cooldownMs } from '../../../src/account-health.js'
import { dispatchAttempt, noteKind } from './account-health.js'
import { randomUUID } from 'node:crypto'
import { withQueueAccountRotation } from './queue-rotation.js'
import { discardResponseBody } from '../../../src/response-body.js'
import { checkQueuedResponse } from './model-queue.js'
/**
 * TRAE（字节跳动 TRAE IDE）LLM 适配器。
 *
 * ## 与现有适配器的关键差异
 *
 * 复用的是 `src/sse.ts` 的三个工具函数（`readWithIdleTimeout` / `resolveToolPairing` /
 * `normalizeToolArguments` / `isTruncatedArguments`）——它们处理的是 OpenAI 协议层的通用陷阱。
 */

import type { Context } from '@deepseek-ai/cordis'
import type { CredentialRef } from '@deepseek-ai/dsh-credentials'
import { LlmAdapter, LlmError, ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, LlmModelInfo, LlmProviderInfo, LlmResolvedModelInfo, StreamChunk } from '@deepseek-ai/dsh-llm'
import { ToolCallId } from '@deepseek-ai/dsh-llm'
import { AccountPool, providerCatalogVisible } from './account-pool.js'
import { reasoningRankOf } from './reasoning-ladder.js'
import { RemoteCatalogGate } from './remote-catalog-gate.js'
import { settingsNamespaceFor } from './settings-compat.js'
import {
  TRAE_DEV_CONTEXT_TOKENS,
  TRAE_DEFAULT_MODEL,
  TRAE_REQUEST_TIMEOUT_MS,
  TRAE_CHAT_PATH,
  TRAE_RAW_CHAT_PATH,
  TRAE_DEFAULT_MAX_COMPLETION_TOKENS,
  clampTraeMaxTokens,
  isTraeExpired,
  parseTraeSSELine,
  buildOpenAIChunk,
  OPENAI_DONE,
  readStringField,
  readNumberField,
  isTraeModelCallable,
  isTraePlanRestricted,
  traeMaxModeFields,
  traeMaxWindow,
  traeRawChatHeaders,
  traeSOLOHeaders,
  transformToSOLOBody,
  type TraeCredential,
  type TraeSSEEvent,
  type TraeReasoningConfig,
  type TraeRemoteModel,
} from './trae.js'
import { TRAE, type TraeFallbackModel, type TraeProduct } from './trae-product.js'
import { TraeBillingClient, usageWithCacheRead } from './trae-billing.js'
import { classifyTraeError, recordsTraeRateLimit, shouldRotateTraeAccount, traeEmbeddedClientStatus, type TraeErrorKind } from './trae-errors.js'
import { projectRequestImage, type ImageRequestTarget } from './image-budget.js'
import { normalizeHarnessMessages } from './message-shape.js'
import { retryAfterMsFromResponse } from './retry-after.js'
import { createBlankReasoningSuppressor, createReasoningLoopDetector, hasUsableToolName, isProseTruncatedByStopString, isReasoningLoopGuardEnabled, isTruncatedArguments, normalizeToolArguments, readWithIdleTimeout, reasoningLoopFailure, resolveEmptyResponseReason, resolveToolPairing, splitThinkTaggedContent, stripBareThinkCloseTagIfEnabled, stripCourseLeakFromHistoryContent, stripCourseLeakIfEnabled } from './sse.js'
import {
  registerAdapterIdempotent,
} from './llm-register-compat.js'
import { reportLedgerAccount } from './token-ledger.js'

/** 本适配器注册的 provider 路由名。 */
export const PROVIDER = 'trae'

/**
 * 推理档位 wire 值 → 展示名。
 *
 * ⚠️ 与 LobsterAI 不同，TRAE 的 `reasoning_effort_config.options` 是**单值**
 * （`light` / `high` / `extra_high` …），该字符串既是产品侧档位名、也是发给
 * 上游的取值，故本表**只用于展示**，不做 wire 映射。
 * 未登记的取值回退原样显示，避免远端新增档位时显示空白。
 */
const TRAE_EFFORT_NAMES: Readonly<Record<string, string>> = {
  light: 'Light',
  minimal: 'Minimal',
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  extra_high: 'Extra High',
  xhigh: 'XHigh',
  max: 'Max',
}

/**
 * 推理档位强度序（数值越大越强）。
 *
 * ⚠️ **只用于挑「默认档」，不参与 wire 取值** —— wire 值就是远端
 * `reasoning_effort_config.options` 里的字符串本身，本表改了也不会影响下发。
 *
 * ⚠️ 表本体已收敛到 `src/reasoning-ladder.ts`（网关做「OpenAI 规范名 → 私有 id」
 * 翻译时用的是**同一份**强度序）。两处各写一份必然漂移，而漂移的症状是
 * 「同一个档位在挑默认档与在网关翻译时算出不同结果」。
 */
/**
 * 从 `options` 里挑**最强**的一档作默认值。
 *
 * 三条规则逐级退化：
 * 1. 显式含 `max` → 用它（最直观的「最高档」语义，也覆盖 LobsterAI 那套
 *    `level: max → openclawLevel: xhigh` 的习惯）；
 * 2. 否则取**已登记强度序**里排名最高的；
 * 3. 若全都未登记（上游新增了档位）→ 取数组**最后一项**（远端按强度升序给出）。
 *
 * 之所以不直接用「数组最后一项」：远端不保证升序，而规则 2 对已知档位是确定的。
 */
function strongestTraeEffort(options: readonly string[]): string | undefined {
  if (options.length === 0) return undefined
  if (options.includes('max')) return 'max'
  let best: string | undefined
  let bestRank = -1
  for (const option of options) {
    const rank = reasoningRankOf(option)
    if (rank !== undefined && rank > bestRank) {
      best = option
      bestRank = rank
    }
  }
  return best ?? options[options.length - 1]
}

/**
 * 挑默认思考档：**上游 `default_level` 优先**，缺失或非法才退到 `fallback`。
 *
 * ## 为什么是「采信上游」而不是自己定规则
 *
 * 早期实现一律取最强档（用户当时的要求），但那会让每次请求都顶格思考 ——
 * 思考 token **计入 `completion_tokens`**，与正文共享额度，于是正文更早撞
 * `max_tokens`、首字更慢。改为采信上游后，实测（2026-09-26，`solo_agent` 可见集）：
 *
 * | 模型 | options | 上游 `default_level` | 旧默认 | 新默认 |
 * |---|---|---|---|---|
 * | `deepseek-v4.1-flash` | light,high,extra_high | `high` | extra_high | **high** |
 * | `glm-5.2` | high,extra_high | `high` | extra_high | **high** |
 * | `qwen3.8-max` | light,high,extra_high | `high` | extra_high | **high** |
 * | `Doubao-Seed-2.1-Pro` | light,high | `high` | high | high |
 * | `glm-5.3` | light,high,extra_high | `extra_high` | extra_high | extra_high |
 * | `kimi-k3` | light,high,extra_high | `extra_high` | extra_high | extra_high |
 *
 * ⚠️ 注意后两行：上游**自己**在 `glm-5.3` / `kimi-k3` 上选了最高档。故不能改成
 * 「固定取次高档」——那会把这两个上游认可的最高档无谓降下来。
 *
 * ⚠️ `default_level` 是**外部输入**，必须校验它真的在 `options` 里：DSH 会拿
 * `defaultEffort` 直接发请求，给一个不存在的档位会抛 `UNSUPPORTED_REASONING_EFFORT`
 * （见 `dsh-llm` 的 `resolveCallWithInfo`）。实测上游确实会下发
 * `default_level: 'max'` 而 `options` 里没有 `max` —— 此时必须退到 `fallback`，
 * **不能**照抄。
 *
 * @param config 远端档位配置（`options` / `defaultLevel`）。
 * @param fallback `default_level` 不可用时的兜底档（通常是最强档）。
 */
function defaultTraeEffort(
  config: TraeReasoningConfig,
  fallback: string | undefined,
): string | undefined {
  const declared = config.defaultLevel
  if (declared !== undefined && declared.length > 0 && config.options.includes(declared)) {
    return declared
  }
  return fallback
}

/** SSE 空闲超时（分两阶段，环境变量可覆盖）。 */
function resolveFirstTokenTimeoutMs(): number {
  return Number.parseInt(process.env.DSH_TRAE_SSE_FIRST_TOKEN_TIMEOUT_MS ?? '', 10) || 120_000
}
function resolveChunkTimeoutMs(): number {
  return Number.parseInt(process.env.DSH_TRAE_SSE_CHUNK_TIMEOUT_MS ?? '', 10) || 120_000
}

/** 单次请求最多换几个账号（含首次），防雪崩。 */
const TRAE_MAX_ROTATE = 3

/**
 * 短时限流（4011 / 429）的重试节奏。
 *
 * 上游对同一账号的短时限流窗口通常在一分钟内自行解除，但解除时刻并不固定
 * （实测 4011 的窗口在 19s ~ 56s 之间浮动）。此前把冷却固定成上游给出的
 * 剩余秒数，等于把「窗口已经恢复」的时间点也一起等掉：实测同一分钟里账号
 * 早已可用，客户端仍在等待。
 *
 * 因此短限流只写一个很短的冷却（{@link TRAE_SHORT_RATE_COOLDOWN_MS}），
 * 由宿主按该间隔重新选号探测；总窗口由 {@link TRAE_SHORT_RATE_RETRY_LIMIT}
 * 次重试覆盖（20 × 3s ≈ 60s），超过后如实报错。
 *
 * 配额耗尽（4008）不参与：那是当天额度，仍按一小时保护。
 */
const TRAE_SHORT_RATE_COOLDOWN_MS = 3_000
const TRAE_SHORT_RATE_RETRY_LIMIT = 20

/**
 * 短时限流（4011 / 429）的冷却时长：上游给出的 Retry-After 只作为上限，
 * 实际封顶在 {@link TRAE_SHORT_RATE_COOLDOWN_MS}，让宿主尽快重新选号探测。
 * `Retry-After: 0` 表示立刻可重试，此时返回 0（不写冷却、不带等待提示）。
 */
function traeShortRateCooldownMs(kind: TraeErrorKind, headers: Response['headers'], now: number): number | undefined {
  if (kind !== 'soft-rate' && kind !== 'identity') return undefined
  const hinted = cooldownMs('trae', kind === 'identity' ? 'identity' : 'rate_limit', retryAfterMsFromResponse(headers, now))
  return Math.min(hinted, TRAE_SHORT_RATE_COOLDOWN_MS)
}

function traeRateLimitResetAtMs(kind: TraeErrorKind, headers: Response['headers']): number {
  const now = Date.now()
  // Keep the long quota/removed-model hold and short 4011 rotation policy.
  const short = traeShortRateCooldownMs(kind, headers, now)
  if (short === undefined) return now + cooldownMs('trae', 'quota')
  return now + short
}

/** 标记首个输出前的 SSE 额度/限流错误，供外层判断能否换号重发。 */
class TraeRotatableStreamError extends LlmError {
  constructor(message: string, readonly kind: 'quota-exceeded' | 'identity') {
    super(
      message,
      kind === 'identity' ? 'RATE_LIMIT' : 'QUOTA_EXCEEDED',
      kind === 'identity'
        ? { status: 429, providerRetryAfterMs: TRAE_SHORT_RATE_COOLDOWN_MS }
        : undefined,
    )
  }
}

/**
 * 流内错误是否**值得换号**。
 *
 * 与 HTTP 层共用同一张判据表（{@link classifyTraeError}），避免两处各写一套
 * 而逐渐分叉 —— 这正是本次缺陷的成因（流内分支当年自己写了一套「一律
 * 不可重试」的判据）。
 *
 * `identity`(4011) / `soft-rate`(429) / `quota-exceeded`(4008) 换号；
 * `1005`（套餐不含）和 `4001`（模型不可调用）换号无意义
 * —— 换账号也是同一个模型被拒，故**不换号**，直接如实报错。
 */
function isRotatableStreamError(code: number): boolean {
  return code === 4008 || code === 4011
}

/**
 * 机器指纹轮换间隔（每 N 次请求换一代，仅在显式启用时生效）。
 *
 * 对齐 `Trae2api-cn/src/trae_client.py:220` 的 `max_uses = 3 + rand(0,2)`：
 * 即每 3~5 次请求换一次。这里取固定 4 次，避免引入随机性导致测试不可复现。
 */
const TRAE_MACHINE_ID_ROTATE_EVERY = 4

/**
 * TRAE 适配器选项。
 */
export interface TraeAdapterOptions {
  credentialRef: CredentialRef
  /**
   * 从凭据存储解析凭据。
   *
   * ⚠️ 入参是**本轮要用的模型 id**，实现**必须**透传给
   * `AccountPool.getAvailableAccount` 的 `modelId`：限流是**按模型**记的
   * （`modelRateLimits[model]`），传空串会让 `getAvailableAccount` 的限流
   * 过滤整体短路（`if (modelId.length === 0) return true`）—— 于是适配器
   * 刚写下的限流标记，下次选号时被完全忽略，**换号形同虚设**
   * （用户报障「没有切换」的两个根因之一）。
   *
   * 与 `LoomyAdapterOptions.resolveCredential` 同款（那里是既有正确实现）。
   */
  resolveCredential: (modelId?: string) => Promise<TraeCredential | undefined>
  /** 既有解析和续期未找到可用凭据时，检查是否是该模型的池账号全部在冷却。 */
  throwIfAllAccountsRateLimited?: (modelId: string) => void
  /** 静默续期凭据。 */
  refresh: (accountId?: string, reason?: 'auth') => Promise<void>
  /** 动态拉取远端模型列表；失败时回退到 `product.fallbackModels`。 */
  fetchRemoteModels?: (force?: boolean) => Promise<TraeRemoteModel[]>
  /** 真实选号后按 UID 查询同一批目录，缺失时不可借用其他账号的档位。 */
  modelForAccount?: (uid: string, model: string) => TraeRemoteModel | undefined
  isCatalogCurrent?: (models: readonly TraeRemoteModel[]) => boolean
  fetchImpl?: typeof fetch
  logger?: { warn(message: string): void }
  /** 多账号池（用于限流时切换账号）。 */
  accountPool?: AccountPool
  /**
   * 读取图片附件的原始字节（内联为 `data:` URL 用）。
   *
   * 由调用方桥接 `ctx.attachments.readImage(ref)`。未提供时收到图片会报
   * `UNSUPPORTED_CONTENT`（而不是静默丢弃）—— 见 `stream()` 的图片分支。
   */
  readImage?: (attachment: unknown) => Promise<{ data: Uint8Array; mediaType: string } | undefined>
  /**
   * 读取缩放后的图片请求版本；不可用时返回 `undefined`（不抛错），
   * 此时回退 {@link readImage} 发原图。
   */
  readImageRequest?: (
    attachment: unknown,
    target: ImageRequestTarget,
  ) => Promise<{ data: Uint8Array; mediaType: string } | undefined>
  /** 产品配置；默认 {@link TRAE}。 */
  product?: TraeProduct
}

/** 安全读取 Error.message。 */
function errorMessage(error: unknown): string {
  if (error instanceof Error) return error.message
  try { return String(error) } catch { return 'unknown error' }
}

/** 将消息内容载荷展平为纯文本字符串。 */
function contentToText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block): block is { type: string; text: unknown } =>
      typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'text')
    .map((block) => String(block.text))
    .join('')
}

const TOOL_RESULT_IMAGE_TEXT = 'Attached image(s) from tool result:'

// #1055 实测 29.83 MB 可发送、31.15 MB 返回 413。按实际 UTF-8 正文取 28 MB 留余量。
const TRAE_MAX_REQUEST_BYTES = 28_000_000

/** Final SOLO wire budget, shared by ordinary turns and compaction requests. */
function serializeTraeRequestBody(
  body: Record<string, unknown>,
  purpose: GenerateOptions['purpose'],
  logger?: TraeAdapterOptions['logger'],
): string {
  let serialized = JSON.stringify(body)
  const bytesBefore = Buffer.byteLength(serialized, 'utf8')
  if (bytesBefore <= TRAE_MAX_REQUEST_BYTES) return serialized

  let bytes = bytesBefore
  let removedImages = 0
  const placeholder = { type: 'text', text: '[image omitted: TRAE request size limit]' }
  const placeholderBytes = Buffer.byteLength(JSON.stringify(placeholder), 'utf8')
  const messages = Array.isArray(body.messages) ? body.messages : []
  // Wire messages are in chronological order. Replacing the part in place keeps
  // the surrounding JSON delimiters and the assistant/tool message pairing.
  trimImages: for (const message of messages) {
    const parts = message.content
    if (!Array.isArray(parts)) continue
    for (const [index, part] of parts.entries()) {
      if (part?.type !== 'image_url' || typeof part.image_url?.url !== 'string'
        || !part.image_url.url.startsWith('data:image/')) continue
      const saved = Buffer.byteLength(JSON.stringify(part), 'utf8') - placeholderBytes
      if (saved <= 0) continue
      parts[index] = placeholder
      removedImages++
      bytes -= saved
      if (bytes <= TRAE_MAX_REQUEST_BYTES) {
        serialized = JSON.stringify(body)
        bytes = Buffer.byteLength(serialized, 'utf8')
        if (bytes <= TRAE_MAX_REQUEST_BYTES) break trimImages
      }
    }
  }

  if (removedImages > 0) {
    const requestPurpose = purpose === 'compaction' || purpose === 'session-title' ? purpose : 'generation'
    logger?.warn?.(
      `[channel-pack] TRAE 出站字节预算替换图片 purpose=${requestPurpose}`
      + ` removed_images=${removedImages} bytes_before=${bytesBefore} bytes_after=${bytes}`,
    )
  }
  if (bytes <= TRAE_MAX_REQUEST_BYTES) return serialized

  throw new LlmError(
    'trae: request exceeds the limit of 28,000,000 bytes. Shorten the text or tool output, '
    + 'or use another model to compact this conversation.',
    'CLIENT',
    { status: 413 },
  )
}

/**
 * 把 harness 内容块转成 OpenAI 多模态 parts（含图片）。
 *
 * 图片必须转成 `{type:'image_url', image_url:{url}}` —— **实测（2026-09-21）
 * 这是 SOLO 上游唯一接受的形态**：`transformToSOLOBody` 对数组 content 原样
 * 透传，而这种 parts 形状直发即可被模型读到（纯红图答「红色」、纯蓝图答
 * 「蓝色」，不带图则答「无法确定」）。故无需任何额外的协议转换。
 *
 * 返回 `undefined` 表示「无图」；只要出现过图片块就一定返回数组（即便字节
 * 解析失败也留 `[image unavailable]` 占位符），以免图片被静默吞掉。
 *
 * 与 `collectImages` **对称地递归**处理 `tool-result` 内层：收集侧是任意深度，
 * 序列化侧若只走一层，深层图片会被收进 refs 却在序列化时静默丢弃。
 */
function userContentParts(
  content: readonly unknown[],
  imageUrls: ReadonlyMap<string, string>,
): Array<Record<string, unknown>> | undefined {
  const parts: Array<Record<string, unknown>> = []
  let hasImage = false
  for (const raw of content) {
    if (typeof raw !== 'object' || raw === null) continue
    const block = raw as {
      type?: unknown
      text?: unknown
      attachment?: { attachmentId?: unknown }
      content?: unknown
    }
    if (block.type === 'text') {
      const text = String(block.text ?? '')
      if (text.length > 0) parts.push({ type: 'text', text })
      continue
    }
    if (block.type === 'image') {
      hasImage = true
      const url = block.attachment?.attachmentId === undefined
        ? undefined
        : imageUrls.get(String(block.attachment.attachmentId))
      // 解析不到字节时留占位文本，而不是静默吞掉整张图。
      parts.push(url === undefined
        ? { type: 'text', text: '[image unavailable]' }
        : { type: 'image_url', image_url: { url } })
      continue
    }
    if (block.type === 'tool-result' && Array.isArray(block.content)) {
      const inner = userContentParts(block.content, imageUrls)
      if (inner !== undefined) {
        hasImage = true
        parts.push(...inner)
      } else {
        // 内层无图：保留其文本，避免内容丢失。
        const text = contentToText(block.content)
        if (text.length > 0) parts.push({ type: 'text', text })
      }
    }
  }
  return hasImage && parts.length > 0 ? parts : undefined
}

/** 收集消息中的图片附件引用（含工具结果内嵌图片），按 attachmentId 去重。 */
function collectImages(content: readonly unknown[], refs: Map<string, unknown>): void {
  for (const raw of content) {
    if (typeof raw !== 'object' || raw === null) continue
    const block = raw as { type?: unknown; attachment?: { attachmentId?: unknown }; content?: unknown }
    if (block.type === 'image' && typeof block.attachment?.attachmentId === 'string') {
      refs.set(block.attachment.attachmentId, block.attachment)
      continue
    }
    if (block.type === 'tool-result' && Array.isArray(block.content)) collectImages(block.content, refs)
  }
}

/**
 * 将 harness 的 **DSH 原生消息块**序列化为 OpenAI 传输格式。
 *
 * ## ⚠️ 为什么必须有这一步（真实缺陷）
 *
 * DSH 交给适配器的 `GenerateOptions.messages` 用的是**原生块结构**：
 * `content: [{type:'tool-call',...}]`、`[{type:'tool-result',...}]`、
 * `[{type:'reasoning',...}]`。它**不是** OpenAI 的 wire 格式。
 *
 * 早期实现把 `options.messages` **原样**塞进 `transformToSOLOBody`，而后者只做
 * 「字符串 content → `[{type:'text'}]`」这一类改写，**不认识** DSH 的块类型。
 * 实测证据（把 DSH 原生形状喂给 `transformToSOLOBody`）：
 *
 * ```json
 * { "role": "assistant",
 *   "content": [ { "type": "reasoning", "text": "…" },
 *                { "type": "tool-call", "id": "call_1", "name": "read", "…" } ] }
 * ```
 *
 * 后果是**每一轮多步对话都坏掉**，且症状极隐蔽：
 *
 * 1. **工具调用对模型不可见**：`tool-call` 块不是 SOLO 认识的字段，
 *    上游只当它是未知 content 片段 —— 模型看不到自己刚才调用过什么；
 * 2. **工具结果丢失**：`tool-result` 块同样不被识别，模型**永远看不到
 *    工具返回值**，于是反复请求同一个工具，或凭空编造结果；
 * 3. `reasoning` 块被当作正文喂回，污染上下文。
 *
 * 序列化后的形状与 Go 端（`payload.go:PrepareBody`）的输入**完全一致**：
 * assistant 带 `tool_calls`（`function` 形态），工具结果展开为独立
 * `{role:'tool', tool_call_id}` 消息。随后 `transformToSOLOBody` 再按 SOLO
 * 规则把 `function` → `function_call`（与 Go 端同一条流水线）。
 *
 * ## 图片（`imageUrls`）
 *
 * `imageUrls` 为 `undefined` 表示整个请求没有图片；非 undefined（**含空 Map**）
 * 时把带图的 user 消息升级为多模态 parts（`{type:'image_url',...}`）。
 * 空 Map **不能**降级为 undefined —— 那会让「图片存在但字节读取失败」的
 * `[image unavailable]` 占位符也被跳过，图片静默消失。
 */
function serializeTraeMessages(
  messages: readonly { role: string; content: unknown }[],
  imageUrls?: ReadonlyMap<string, string>,
): Array<Record<string, unknown>> {
  const wire: Array<Record<string, unknown>> = []
  // ⚠️ 先归一化 DSH 0.1.7 的消息形状（见 `message-shape.ts`）：0.1.7 把工具结果
  // 改为一等 `role:'tool'` 消息，不再有 `tool-result` 块。若不归一化，下面的
  // `type === 'tool-result'` 判据恒不命中 → 工具结果被当成普通 user 消息下发、
  // `tool_call_id` 关联丢失，且 `resolveToolPairing` 会剔除全部 tool_calls。
  const normalized = normalizeHarnessMessages(messages)
  // 剔除无法配对的工具调用/结果：SOLO 上游同样要求 tool_calls 与 tool 结果
  // 严格配对，孤儿条目会让整条会话被拒（与三个兄弟适配器同款防线）。
  const { keepCallIds, keepResultIds } = resolveToolPairing(normalized)

  // 工具结果内嵌图片（`read_image` 等）不能并入 `role:'tool'` 消息：该角色的
  // content 只能是字符串，且必须紧跟其 assistant tool_call，中间插消息会 400。

  let pendingToolImages: Array<Record<string, unknown>> = []
  const flushToolImages = (): void => {
    if (pendingToolImages.length === 0) return
    wire.push({
      role: 'user',
      content: [{ type: 'text', text: TOOL_RESULT_IMAGE_TEXT }, ...pendingToolImages],
    })
    pendingToolImages = []
  }

  for (const message of normalized) {
    if (message.role === 'assistant') {
      // 存量自愈：清洗历史里已持久化的行首 `course` / `课` 泄漏
      // （见 `stripCourseLeakFromHistoryContent`）。只清 assistant ——
      // 判据只对模型自己的输出成立，清洗用户输入等于篡改用户的话。
      const content = stripCourseLeakFromHistoryContent(
        message.role,
        Array.isArray(message.content) ? message.content : [],
      )
      const toolCalls = content
        .filter((block): block is { type: string; id: unknown; name: unknown; arguments: unknown } =>
          typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'tool-call')
        .filter(block => keepCallIds.has(String(block.id)))
        .map((block) => ({
          id: String(block.id),
          type: 'function' as const,
          function: {
            name: String(block.name),
            arguments: normalizeToolArguments(String(block.arguments)),
          },
        }))
      const text = contentToText(content)
      if (text.trim().length === 0 && toolCalls.length === 0) continue
      // 正文为空且有工具调用时 content 必须为 null（对齐 Go 端：纯 tool_calls
      // 的 assistant 不回写空 content）。
      flushToolImages()
      wire.push({
        role: 'assistant',
        content: text.length === 0 && toolCalls.length > 0 ? null : text,
        ...toolCalls.length > 0 ? { tool_calls: toolCalls } : {},
      })
      continue
    }
    if (message.role === 'system') {
      flushToolImages()
      wire.push({ role: 'system', content: contentToText(message.content) })
      continue
    }
    // user 角色：工具结果搭载在 harness 用户消息中，展开为独立的 role:'tool' 消息。
    const content = Array.isArray(message.content) ? message.content : []
    const toolResults = content.filter(
      (block): block is { type: string; toolCallId: unknown; content: unknown } =>
        typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'tool-result',
    )
    const text = contentToText(message.content)
    // 图片：仅当本请求带图（imageUrls 非 undefined）时升级为多模态 parts。
    //
    // ⚠️ **只收本消息自己的图片**（`outerContent` 先剔掉工具结果块）：工具结果内嵌的
    // 图片由下面 `pendingToolImages` 挂到 `role:'tool'` **之后**；在这里一并收进来会把
    // 它们排到 tool 消息**之前**（成因见下 `deferred` 的注释与 4027 回归用例）。
    const outerContent = content.filter(
      (block) => !(typeof block === 'object' && block !== null && (block as { type?: unknown }).type === 'tool-result'),
    )
    const parts = imageUrls === undefined ? undefined : userContentParts(outerContent, imageUrls)
    // ⚠️⚠️ **带工具结果时这条 user 消息必须延后到 `role:'tool'` 之后**：上游要求
    // tool 消息是「紧跟其 assistant `tool_calls` 的应答」，两者之间插任何消息
    // （哪怕只是本消息的正文或图片）都会被拒。
    //
    // **真实缺陷**（2026-10-04 用户报障）：`read_image`（工具结果内嵌图片）之后，
    // 整条会话在 trae 下**永久无法对话** —— 上游恒定回
    // `code=4027 Messages with role 'tool' must be a response to a preceding message
    // with 'tool_calls'`；坏报文已落进会话历史，每次请求原样重放，5 次重试与
    // 「继续」全部无效，只有换 provider 才能恢复。
    const deferred = toolResults.length > 0
    if (!deferred) {
      // 无工具结果：维持原语义立即发出（有图发多模态 parts，否则发纯文本）。
      if (parts !== undefined) {
        // 有图：正文与图片合并为一条多模态 user 消息（parts 里已含文本块）。
        flushToolImages()
        wire.push({ role: 'user', content: parts })
      } else if (text.trim().length > 0) {
        flushToolImages()
        wire.push({ role: 'user', content: text })
      }
    }
    for (const result of toolResults) {
      // 丢弃孤儿工具结果：没有对应 tool_call 同样会被上游拒绝。
      if (!keepResultIds.has(String(result.toolCallId))) continue
      const innerParts = imageUrls === undefined
        ? undefined
        : (Array.isArray(result.content) ? userContentParts(result.content, imageUrls) : undefined)
      if (innerParts !== undefined) {
        // 工具结果内嵌图片：该消息的 content 只能是字符串，图片挂到后续独立
        // user 消息里（不能就地展开，否则违反 role:'tool' 的协议约束）。
        pendingToolImages.push(...innerParts.filter((part) => part.type === 'image_url'))
      }
      wire.push({
        role: 'tool',
        tool_call_id: String(result.toolCallId),
        content: contentToText(result.content) || (innerParts !== undefined ? TOOL_RESULT_IMAGE_TEXT : '(no output)'),
      })
    }
    // 延后的正文/图片：排在 `role:'tool'` 之后（成因见上方 `deferred` 的注释）。
    if (deferred && (parts !== undefined || text.length > 0)) {
      flushToolImages()
      wire.push({ role: 'user', content: parts ?? text })
    }
  }
  flushToolImages()
  return wire
}

/** 从错误体提取可读 detail 文本。 */
function errorDetail(body: string): string {
  try {
    const data = JSON.parse(body) as Record<string, unknown>
    const parts = [
      typeof data.code === 'number' || typeof data.code === 'string' ? `code=${String(data.code)}` : undefined,
      typeof data.message === 'string' ? data.message : undefined,
      typeof data.msg === 'string' ? data.msg : undefined,
    ].filter((value): value is string => value !== undefined)
    if (parts.length > 0) return parts.join(' ')
  } catch { /* 非 JSON 错误体 */ }
  return body
}

/** HTTP 状态码映射。 */
function httpErrorCode(status: number): string {
  if (status === 401 || status === 403) return 'AUTH'
  if (status === 429) return 'RATE_LIMIT'
  if (status >= 400 && status < 500 && status !== 408 && status !== 425) return 'INVALID_REQUEST'
  if (status >= 500) return 'SERVER'
  return `HTTP_${status}`
}

/**
 * 额度类错误的可操作提示（#1328）。
 *
 * 上游的 4008 与「账号真的没额度」**不总是同一件事**：#1328 里同一账号在官方
 * 客户端能正常对话、签到也正常，插件却稳定被判额度耗尽。上游给出确认前不改
 * 分类与冷却（仍按 1 小时保护），但用户至少要能判断下一步该核对什么 ——
 * 否则唯一可见的建议是「等额度重置 / 换账号」，而这两件事在该场景下无效。
 */
const TRAE_QUOTA_ADVICE = '—— 若同一账号在 TRAE 官方客户端仍能正常对话，请把这段原文反馈维护者；否则等每日重置或签到后再试'

/**
 * 组合 SOLO **流内** `event:error` 的文案。
 *
 * `code=4001` 的上游原文是 *"We're sorry, the param is invalid. Please try with a
 * valid param."* —— 实测（2026-09-19，遍历 45 个远端模型）该码**只**由
 * **不可调用的模型**触发：5 个 `display_config.is_custom_model === true` 的条目
 * 全部报 4001，而同批次的其余模型全部正常。也就是说它与「提示词/参数格式有误」
 * 毫无关系，原文会把排查方向**完全带偏**（去查 message 结构、tools 序列化…）。
 *
 * ⚠️ **那 5 个条目的名单已过期**（复测 2026-09-20）：其中 3 个下架、2 个转为
 * `is_custom_model: false`（已可调用），全目录 custom 条目数为 0。故这里**不列
 * 具体模型名** —— 把某一刻的快照写成判据，会让后人误删合法模型。
 *
 * 故对 4001 追加一句指向真实成因的可操作提示。
 *
 * `4008` 追加额度类提示（{@link TRAE_QUOTA_ADVICE}）：#1328 用户看到的那句
 * `trae: Your requests have exceeded the quota. (code=4008)` 正是**流内**
 * `event:error` 走这里生成，只改 HTTP 路径的文案覆盖不到实际报障。
 * 其余错误码保持原样，不做无依据的解释。
 */
function traeStreamErrorMessage(code: number, message: string, model: string): string {
  const base = `trae: ${message} (code=${code})`
  if (code === 4008) return `${base}${TRAE_QUOTA_ADVICE}`
  if (code !== 4001) return base
  return `${base} —— 模型「${model}」不被上游接受：它通常是「仅可见但不可调用」的`
    + '自定义模型（需先在 TRAE IDE 内自行配置供应商），请改用模型列表中的其它模型'
}

/** 传输级错误判定。 */
function isTransportError(error: unknown): boolean {
  if (!(error instanceof Error)) return false
  const message = error.message.toLowerCase()
  if (message.includes('terminated')) return true
  if (error.name.startsWith('UND_ERR_')) return true
  if (message.includes('fetch failed')) return true
  if (message.includes('econnreset') || message.includes('epipe') || message.includes('socket hang up')) return true
  return false
}

/**
 * Trae 用量帧里的缓存命中量（#213）。
 *
 * 上游实测（见 issue 的原始报文）发的是 Anthropic 口径的
 * `cache_read_input_tokens`（写入量在 `cache_creation_input_tokens`），
 * 不是 openai-compat.ts 读的 OpenAI 口径。三处来源按优先级取首个有值的：
 * 兼容其它 Trae 端点沿用 OpenAI 拼写的可能。
 */
function traeCacheReadTokens(usage: Record<string, unknown>): number {
  const anthropic = usage.cache_read_input_tokens
  if (typeof anthropic === 'number' && anthropic > 0) return anthropic
  const details = usage.prompt_tokens_details
  if (details != null && typeof details === 'object') {
    const cached = (details as { cached_tokens?: unknown }).cached_tokens
    if (typeof cached === 'number' && cached > 0) return cached
  }
  const openai = usage.prompt_cache_hit_tokens
  if (typeof openai === 'number' && openai > 0) return openai
  return 0
}

/**
 * 一次流里 `token_usage` 帧给出的原始事实（**未做缓存修正**）。
 *
 * 只在完整输出内容后结算一次，重复的用量帧使用最后一份。
 */
interface TraeUsageFact {
  inputTokens: number
  outputTokens: number
  reasoningTokens?: number
}

interface TraeBillingContext {
  base: string
  accessToken: string
  uid: string
  sessionId: string
  singleTurn: boolean
}

/**
 * Parse a complete JSON object for terminal-frame validation. The generic SSE
 * parser can return just the event name for both absent and malformed data.
 */
function parseCompleteJsonObject(raw: string): Record<string, unknown> | undefined {
  if (raw.trim().length === 0) return undefined
  try {
    const parsed: unknown = JSON.parse(raw)
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined
  } catch {
    return undefined
  }
}

/**
 * 组装模型选择器里展示的名字：`模型名 · 倍率`。
 *
 * ## 为什么倍率必须拼进 `name`
 *
 * composer 的模型切换菜单**只渲染 `name`**（`dsh-client-ui-model-selection` 的
 * ModelSelect 里只有 `title: model.name` 与 `children: model.name`），
 * `description` **完全不读**。用户报障「消耗倍率没有显示在切换模型列表的后面」
 * 正是因为早期版本放进了 `description`。
 *
 * 安全性：`name` **纯属展示** —— DSH 的选择与持久化只用 `id`，故附加价格不会
 * 污染会话历史。`resolveModel` 的 `name` **不带**倍率（价格只属于选择列表语境，
 * 与 Qoder 的处理一致）。
 *
 * 形态：
 * - 常态 `Qwen3.8-Flash · x0.08`
 * - 活动期 `Doubao-Seed-2.1-Pro · x0.80→x0.08`（箭头比「（促销 …）」短，适合窄菜单）
 * - 无倍率信息时只显示模型名（**不编造** `x1`）
 */
export function traeDisplayName(model: TraeRemoteModel): string {
  const rate = model.creditsRate
  if (rate === undefined) return model.name
  // `0` 是**合法**倍率（免费），必须与「没有倍率」区分开。
  const current = rate === 0 ? '免费' : `x${rate}`
  // 活动折扣：只在解析层已判定「当前生效」时才有 originalCreditsRate。
  const original = model.originalCreditsRate
  if (original !== undefined && original > rate) {
    return `${model.name} · x${original}→${current}`
  }
  return `${model.name} · ${current}`
}

/**
 * TRAE 模型适配器。
 */
export class TraeAdapter extends LlmAdapter {
  private readonly product: TraeProduct
  private readonly fetchImpl: typeof fetch
  /** 动态模型缓存。 */
  private remoteModels: TraeRemoteModel[] | undefined
  /**
   * 目录加载闸门：并发去重 + 失败/空结果冷却。
   * 依据见 `src/remote-catalog-gate.ts`（首屏「加载模型巨长」的实测归因）。
   */
  private readonly catalogGate = new RemoteCatalogGate()
  /** 远端模型元数据索引。 */
  private remoteMeta: ReadonlyMap<string, TraeRemoteModel> = new Map()
  /** 产品级兜底模型索引。 */
  private readonly fallbackIndex: ReadonlyMap<string, TraeFallbackModel>
  /**
   * 已发起的 chat 请求计数（仅在启用机器指纹轮换时使用，见
   * {@link TraeAdapter.machineIdGeneration}）。
   */
  private sendCount = 0
  private readonly billing: TraeBillingClient
  private readonly activeBillingSessions = new Set<string>()

  constructor(private readonly options: TraeAdapterOptions) {
    super()
    this.product = options.product ?? TRAE
    this.fetchImpl = options.fetchImpl ?? fetch
    this.fallbackIndex = new Map(
      (this.product.fallbackModels ?? []).map((model) => [model.id, model]),
    )
    this.billing = new TraeBillingClient({
      fetchImpl: this.fetchImpl,
      // 诊断只走 warn 且**已限频**（见 trae-billing.ts 的 Diagnostics）：
      // 回查是旁路增强，它的失败绝不该出现在用户可见的对话里。
      ...this.options.logger === undefined ? {} : { warn: (message: string) => this.options.logger!.warn(message) },
    })
  }

  providerInfo(provider: string): LlmProviderInfo {
    const id = typeof provider === 'string' && provider.length > 0 ? provider : this.product.id
    return { id, name: this.product.displayName }
  }

  /**
   * TRAE 的短时限流要交给宿主重试调度器，而不是让整轮失败。
   *
   * 宿主默认策略的 maxDelayMs 是 10s：当适配器抛出的 RATE_LIMIT 带
   * providerRetryAfterMs 超过该值时，宿主在 normal 模式下**直接放弃重试**，
   * 会话就此中断（实测 4011 剩余 56s → 整轮失败）。这里声明一份 TRAE 自己的
   * 策略：接受 RATE_LIMIT，单次等待不超过 3s，重试 20 次覆盖约 60s 窗口。
   */
  providerRetryPolicy(): {
    mode: 'normal'
    maxRetries: number
    retryableCodes: readonly string[]
    initialDelayMs: number
    maxDelayMs: number
    jitterRatio: number
  } {
    return {
      mode: 'normal',
      maxRetries: TRAE_SHORT_RATE_RETRY_LIMIT,
      retryableCodes: ['RATE_LIMIT', 'EMPTY_RESPONSE', 'SERVER', 'TIMEOUT', 'TRANSPORT'],
      initialDelayMs: 1_000,
      maxDelayMs: TRAE_SHORT_RATE_COOLDOWN_MS,
      jitterRatio: 0.05,
    }
  }

  /** 显式刷新同时绕过适配器与账号服务的目录缓存。 */
  refreshCatalog(): Promise<boolean> { return this.ensureRemoteModels(true) }

  private async ensureRemoteModels(force = false): Promise<boolean> {
    const fetchRemote = this.options.fetchRemoteModels
    if (fetchRemote === undefined) return false
    if (!force && this.remoteModels !== undefined && this.options.isCatalogCurrent?.(this.remoteModels) !== false) return true
    // 闸门：并发去重 + 失败/空结果冷却（依据见 src/remote-catalog-gate.ts）。
    // Trae 的目录超时上限 30s（src/trae.ts:68），失败不冷却会被 buildModelCatalog
    // 放大成「每模型一次」。
    return this.catalogGate.run(async () => {
      const models = await fetchRemote(force)
      if (models.length === 0) return false
      this.remoteMeta = new Map(models.map((model) => [model.id, model]))
      this.remoteModels = models
      return true
    }, force)
  }

  /**
   * 模型接受的输入模态 —— **逐模型**判定，不是按 provider 一刀切。
   *
   * 判据是远端 `display_config.multimodal`（见
   * {@link TraeRemoteModel.multimodal} 的实测记录）：
   *
   * - `true` → `['text', 'image']`
   * - `false` / **未声明** → `['text']`（保守：兜底表没有该字段，
   *   且「远端没说」不等于「远端支持」）
   *
   * ⚠️ **这里返回的 `image` 是 DSH 的准入闸门**：不声明 `image` 时，图片会在
   * **附件入库阶段**就被拒（`session/attachment-invalid`），用户看到
   * 「当前模型不支持图片」——而图根本没发到上游。因此漏报 `image` 不只是
   * 「少个功能」，而是「连降级成文本占位符的机会都没有」。
   *
   * **历史缺陷**（Issue #IKHDKC）：早期这里恒返回 `['text']`（参数名甚至是
   * `_model`，即刻意忽略模型），理由是「SOLO 通道未见图片能力」—— 实测证伪：
   * 远端一直在目录里声明该能力，且直发图片后模型真的看得见。
   */
  private inputModalitiesFor(meta: TraeRemoteModel | undefined): readonly ('text' | 'image')[] {
    return meta?.multimodal === true ? ['text', 'image'] : ['text']
  }

  /**
   * 该模型所属的聊天通道（`function`）。
   *
   * ⚠️ **模型只在列出它的通道里可调用**：发错通道上游会回流内
   * `code=4001 param is invalid`（实测 `glm-5.1` 在 `solo_work_lite` 报错、
   * 在 `solo_agent_remote` 正常；`glm-5-turbo` 恰好相反）。
   * 远端目录里每条模型都带自己的 `function`；查不到时回退默认通道。
   *
   * ⚠️ **这里拿到的一定是白名单内的通道**（Issue IKJOZ7）：非白名单通道的条目
   * 已在 `parseTraeBatchModelList` 里被整组剔除，故 `remoteMeta` 里不可能存在
   * 「通道不可调用」的模型。兜底路径（远端目录不可用 → 兜底表）本就没有通道
   * 信息，只能回退 `product.function`（`solo_work_lite`，已在白名单内）。
   *
   * ⚠️ 若在此处**再加**一层白名单校验，会让「用户用 `DSH_TRAE_CHANNELS` 自定义
   * 白名单 + 模型来自兜底表」的组合出现两条判据不一致；故准入只在解析器一处
   * 执行（单一真相源）。
   */
  private channelFor(meta: TraeRemoteModel | undefined): string {
    const channel = meta?.function
    return channel !== undefined && channel.length > 0 ? channel : this.product.function
  }

  /** 每次选择只读一次偏好。缺少有效 Max 数值或无法扩大窗口时，完整沿用 Dev 路由。 */
  private routeFor(model: string, enabled = this.product.maxMode, uid?: string) {
    const dev = uid !== undefined && this.options.modelForAccount
      ? this.options.modelForAccount(uid, model) : this.remoteMeta.get(model)
    const declared = dev?.contextWindow ?? this.fallbackIndex.get(model)?.contextWindow
    const contextWindow = declared === undefined ? undefined : Math.min(declared, TRAE_DEV_CONTEXT_TOKENS)
    const whitelist = this.product.maxModeModels
    if (enabled === true && (!whitelist?.length || whitelist.includes('*') || whitelist.includes(model))) {
      const candidate = dev?.maxModeRoute ?? dev
      const size = traeMaxWindow(candidate)
      if (size !== undefined && size > (contextWindow ?? TRAE_DEV_CONTEXT_TOKENS)) {
        return { meta: candidate, maxMode: true, contextWindow: size, rawModel: candidate?.maxModeRawModelName }
      }
    }
    return { meta: dev, maxMode: false, contextWindow, rawModel: dev?.rawModelName }
  }

  /**
   * 模型可选的推理强度档位（`reasoning_effort_config`）。
   *
   * TRAE 的 `options` 是**单值字符串**（既是产品侧档位名、也是 wire 值），
   * 与 LobsterAI 的 `level` / `openclawLevel` 双字段形态不同，故不需要映射表
   * 之外的转换（命名仅用于展示）。
   *
   * 不声明 `reasoning` 的两种情形：
   * - 远端没有该配置 → UI 显示「当前模型未提供推理等级」（而不是给个发了没用的档位）
   * - `support_thinking === false` → 远端明确说不支持思考
   *
   * `defaultEffort` 必须落在 `efforts` 内（DSH 会拿它直接发请求），远端数据
   * 不一致时退化为不声明默认值。
   */
  private reasoningFor(meta: TraeRemoteModel | undefined): LlmResolvedModelInfo['reasoning'] {
    const config = meta?.reasoningConfig
    if (config === undefined) return undefined
    if (config.supportThinking === false) return undefined
    if (config.options.length === 0) return undefined
    const efforts = config.options.map((option) => ({
      id: ReasoningEffortId(option),
      name: TRAE_EFFORT_NAMES[option] ?? option,
    }))
    // ⚠️ 默认档**优先采信上游 `default_level`**（见 {@link defaultTraeEffort}）。
    // 早期实现一律取最强档（用户当时要求「所有模型默认用 max」），代价是思考
    // token 与正文共享 `completion_tokens`、正文更早撞上限。改为采信上游后：
    // 实测 6 个模型里 4 个上游给的就是次高档 `high`，而 `glm-5.3` / `kimi-k3`
    // 上游自己选的是 `extra_high` —— 机械取「次高档」会把后两者无谓降档，
    // 故以**上游的判断**为准，而不是自己定一条规则。
    const fallback = strongestTraeEffort(config.options)
    const chosen = defaultTraeEffort(config, fallback)
    return {
      efforts,
      ...chosen !== undefined ? { defaultEffort: ReasoningEffortId(chosen) } : {},
    }
  }

  /**
   * 模型的输出上限：远端优先 → 兜底表 → 产品级兜底值。
   *
   * ⚠️ 实测远端主流模型声明的是 **32000**，而兜底表旧值写的 128000 会让
   * DSH 索要一个上游不接受的值。远端可用时一律以远端为准。
   */
  private maxOutputTokensFor(model: string, route: ReturnType<TraeAdapter['routeFor']>): number | undefined {
    const { meta, maxMode, contextWindow } = route
    // Max 模式下 `model_detail_list` 的 `__max` 那条声明的输出上限才是准的
    // （实测 `custom_model_1M__max` 384000 vs `__dev` 64000）。
    const declared = maxMode && meta?.maxModeOutputTokens !== undefined
      ? meta.maxModeOutputTokens
      : meta !== undefined ? meta.maxOutputTokens
        : this.fallbackIndex.get(model)?.contextWindow === undefined ? undefined : this.product.fallbackMaxOutputTokens
    if (declared === undefined) return undefined
    const rawMax = maxMode && route.rawModel?.endsWith('__max') === true && meta?.maxModeOutputTokens !== undefined
    const limit = clampTraeMaxTokens(declared, undefined, rawMax) ?? TRAE_DEFAULT_MAX_COMPLETION_TOKENS
    return Math.min(limit, contextWindow ?? TRAE_DEV_CONTEXT_TOKENS)
  }

  /**
   * 静态兜底模型目录。
   *
   * 始终过滤 `isHidden === true` 的条目（这些是上游内部/隐藏模型，不应出现在
   * 对话模型目录中）。与远端路径的过滤逻辑一致（`parseTraeBatchModelList` 中也
   * 硬性过滤 `isHidden === true`）。
   */
  private staticFallbackModels(): readonly { id: string; name: string }[] {
    return this.product.fallbackModels
      .filter((model) => model.isHidden !== true)
      .map((model) => ({ id: model.id, name: model.name }))
  }

  /**
   * 完整模型目录（**不应用用户黑名单**）。
   *
   * ## 为什么需要它
   *
   * `listModels` 会按用户黑名单过滤（Channel Pack「显示列表」开关），于是**被关闭的
   * 模型不在其返回值里**。而设置页必须把关闭的模型也渲染出来（否则用户无法重新
   * 打开），RPC 层只能凭黑名单的 key（裸 id）补回 —— 那条路径拿不到展示名，
   * 只能回退成裸 id，**倍率与模型显示名随之丢失**（用户报障：「关闭的就没有显示
   * 倍率，关闭的应该也显示倍率」）。
   *
   * 故这里提供「不过滤黑名单」的目录，由 `model.list` 端点使用：它据此拿到
   * 每个 id 的**真实展示名（含倍率）**，再自行回填 `disabled` 状态。
   * 对话框模型选择器读的仍是 `listModels`（已过滤），可见性行为不变。
   */
  listAllModels(): readonly { id: string; name: string }[] {
    // 过滤逻辑与 `listModels` 的第一、二层一致（usage / config_switch /
    // is_invisible_to_user 已在解析器里剔除；这里再挡 isHidden 与 is_custom_model），
    // **唯一区别是不套用户黑名单**。
    const source = this.remoteModels === undefined
      ? this.staticFallbackModels()
      : this.remoteModels.filter((model) => isTraeModelCallable(model) && model.isHidden !== true)
    return source.map((model) => ({ id: model.id, name: traeDisplayName(model) }))
  }

  async listModels(_provider: string): Promise<readonly LlmModelInfo[]> {
    // ⚠️ 门控放在 `ensureRemoteModels()` **之前**：没有已登录账号时连远端目录都
    // 不必拉（省掉一次无谓的 HTTP 请求）。没有任何已登录账号时返回空数组，让
    // DSH 的 `buildModelCatalog`（它 `.filter(group => group.models.length > 0)`）
    // 把整个 provider 分组隐藏，减少模型选择列表的臃肿（见 providerCatalogVisible）。
    // ⚠️ 这里必须返回 `[]` 而**不能抛错**：抛错会被归入 catalog 的 `failures`，
    // 界面上反而多出一条 provider 报错。
    if (!await providerCatalogVisible(this.options.accountPool, this.product.id)) return []
    await this.ensureRemoteModels()
    // 过滤逻辑分两层：
    //
    // 第一层（解析时，`parseTraeBatchModelList`）：硬性过滤 `usage !==
    // chat_completion` / `config_switch === false` / `is_invisible_to_user ===
    // true`。这些条件对 batch 端点（全功能配置表）有意义，避免 summary /
    // custom_model / multimodal 等非对话条目塞满目录。
    //
    // 第二层（运行时，`listAllModels`）：硬性过滤 `isHidden === true`（兜底表
    // 路径没有解析器，在 `staticFallbackModels` 里过滤；远端路径由解析器过滤，
    // 但测试绕过解析器直接喂 `TraeRemoteModel[]`，故此处再补一刀保持一致性）+
    // `is_custom_model === true`（自定义模型，需用户在 IDE 内绑定供应商，本
    // 插件调不通，一律 4001）。
    //
    // ⚠️ `is_invisible_to_user` **不再由 `hideInternalModels` 控制**：新设计
    // 要求目录与官方 Auto Mode 选择器一致，隐藏模型不在目录中展示。
    const source = this.listAllModels()
    const disabled = this.options.accountPool?.disabledModelsFor(this.product.id)
    const disabledFiltered = disabled === undefined || disabled.size === 0
      ? source
      : source.filter((model) => !disabled.has(model.id))
    const listed = disabledFiltered.filter((model) => !isTraePlanRestricted(
      { ...this.fallbackIndex.get(model.id), ...this.remoteMeta.get(model.id) },
    ))
    const maxEnabled = this.product.maxMode === true
    return listed.map((model) => ({
      provider: this.product.id,
      id: model.id,
      name: model.name,
      // ⚠️ 逐模型判定（远端 `display_config.multimodal`）—— 早期这里硬编码
      // `['text']`，导致 DSH 在附件准入阶段就拒掉图片（Issue #IKHDKC）。
      inputModalities: this.inputModalitiesFor(this.routeFor(model.id, maxEnabled).meta),
    }))
  }

  async resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    await this.ensureRemoteModels()
    const route = this.routeFor(model)
    const remoteName = this.remoteMeta.get(model)?.name
    const resolved: LlmResolvedModelInfo = {
      provider,
      id: model,
      name: remoteName ?? this.fallbackIndex.get(model)?.name ?? model,
      // ⚠️ 与 listModels 同源：必须逐模型判定，否则准入闸门仍会拦下图。
      inputModalities: this.inputModalitiesFor(route.meta),
    }
    if (route.contextWindow !== undefined) resolved.context = { contextWindow: route.contextWindow }
    const maxTokens = this.maxOutputTokensFor(model, route)
    if (maxTokens !== undefined) resolved.defaultMaxTokens = maxTokens
    // 推理强度档位：远端 `reasoning_effort_config` 权威（见 reasoningFor）。
    const reasoning = this.reasoningFor(route.meta)
    if (reasoning !== undefined) resolved.reasoning = reasoning
    return resolved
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

  async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    // 无会话号的调用保留原始请求体，不发账单请求。宿主转发和独立端会用 user
    // 或 shared 拼出可跨对话复用的占位 ID，不能按它累计。此类请求和同一会话
    // 重叠的请求各自用单轮账单。正常串行对话仍按会话累计差额。
    const id = typeof options.sessionId === 'string' ? options.sessionId.trim() : ''
    if (!id || id.length > 200 || options.purpose !== undefined || id.startsWith('bench:')) {
      yield* this.streamTurn(options)
      return
    }
    const singleTurn = id.startsWith('forward:') || id.startsWith('standalone:') || this.activeBillingSessions.has(id)
    const sessionId = singleTurn ? randomUUID() : id
    if (!singleTurn) this.activeBillingSessions.add(id)
    try {
      yield* this.streamTurn(options, { sessionId, singleTurn })
    } finally {
      if (!singleTurn) this.activeBillingSessions.delete(id)
    }
  }

  private async *streamTurn(
    options: GenerateOptions,
    billing?: Pick<TraeBillingContext, 'sessionId' | 'singleTurn'>,
  ): AsyncIterable<StreamChunk> {
    // 0. 确保远端目录已加载 —— 发送时要用它决定该模型走哪个通道
    //    （`channelFor`）。`prepareCall` 通常已通过 `resolveModel` 触发过，
    //    这里只作兜底（已加载时是空操作）。
    await this.ensureRemoteModels()

    // 1. 获取凭据（过期则先静默续期）
    //
    // ⚠️ **必须传 `options.model`**：这是选号主路径，`resolveCredential` 会把
    // 它透传给 `getAvailableAccount` 的 `modelId` 过滤限流账号。传空串等于
    // 不按模型过滤，限流标记被忽略（用户报障「没有切换」的根因之一）。
    let credential = await this.options.resolveCredential(options.model)
    if (credential === undefined || isTraeExpired(credential)) {
      if (credential === undefined) {
        // All enabled accounts may simply be cooling down for this model. Check
        // that before refreshing: refreshing cannot produce a usable credential
        // while the model-scoped cooldown still excludes every account.
        this.options.throwIfAllAccountsRateLimited?.(options.model)
      }
      try {
        const expiredAccountId = credential && this.options.accountPool
          ? await this.options.accountPool.findAccountIdByCredential(this.product.id, credential.access_token).catch(() => '')
          : ''
        await this.options.refresh(expiredAccountId || undefined)
      } catch (error) {
        if (credential === undefined && !options.signal?.aborted) {
          this.options.throwIfAllAccountsRateLimited?.(options.model)
        }
        throw error
      }
      // ⚠️ 传 `options.model`：选号必须按**本轮的模型**过滤限流账号，
      // 否则刚标记的限流账号会被再次选中（见 options 类型处的说明）。
      credential = await this.options.resolveCredential(options.model)
    }
    if (credential === undefined || credential.access_token.length === 0) {
      this.options.throwIfAllAccountsRateLimited?.(options.model)
      throw new LlmError('trae: no usable credential; log in first', 'MISSING_CREDENTIAL')
    }

    // 2. 记录当前账号
    let currentAccountId = ''
    if (this.options.accountPool) {
      try {
        currentAccountId = await this.options.accountPool.findAccountIdByCredential(
          this.product.id,
          credential.access_token,
        )
        // Token 账本（第 2 期）：回报「本笔请求解析出的账号」（空串不回报）。
        if (currentAccountId !== '') reportLedgerAccount(this.product.id, currentAccountId)
      } catch {
        // 账号不匹配不影响请求
      }
    }

    // 3. 图片：按**模型**判定是否接受，并把字节读成 data URL
    //
    // ⚠️ **不能无条件拒绝**：实测（2026-09-21）TRAE 上游真的支持图片 ——
    // 远端目录里 `display_config.multimodal` 一直在声明该能力，且直发图片后
    // 模型确实读到了像素（红图答「红色」、蓝图答「蓝色」、无图答「无法确定」）。
    // 早期这里无条件抛错（理由「SOLO 通道不支持图片」），配合 `inputModalities`
    // 恒为 `['text']`，导致图片在**附件准入阶段**就被 DSH 拒掉（用户报障
    // Issue #IKHDKC）。
    //
    // 现在：`multimodal !== true` 的模型仍明确报错（实测 `DeepSeek-V4-Pro-Official`
    // 收到图后答「无法确定」、思考链说「但没有图片」，证明该标志是权威判据）；
    // `multimodal === true` 的模型读字节并转成 data URL 随请求发出。
    //
    // 宁可显式报错（DSH 会据此把图片投影成文本占位符），也不要静默吞掉。
    const maxEnabled = this.product.maxMode
    const imageRefs = new Map<string, unknown>()
    for (const message of options.messages) {
      if (Array.isArray(message.content)) collectImages(message.content, imageRefs)
    }
    // `imageUrls` 为 undefined 表示「本请求没有图片」；非 undefined（含空 Map）
    // 时序列化层会把带图的 user 消息升级为多模态 parts。空 Map 不能降级为
    // undefined —— 那会让「图片存在但字节读取失败」的占位符也被跳过。
    let imageUrls: Map<string, string> | undefined
    const routeForAccount = (active: TraeCredential) => {
      const route = this.routeFor(options.model, maxEnabled, active.uid ?? '')
      if (imageRefs.size > 0 && !this.inputModalitiesFor(route.meta).includes('image')) {
        throw new LlmError(
          `trae: model "${options.model}" does not accept image input.`,
          'UNSUPPORTED_CONTENT',
        )
      }
      return route
    }
    const firstUid = credential.uid
    const firstRoute = routeForAccount(credential)
    if (imageRefs.size > 0) {
      if (this.options.readImage === undefined) {
        throw new LlmError(
          'trae: image input requires the attachment service; '
          + 'confirm the profile loads @deepseek-ai/dsh-attachment-local.',
          'UNSUPPORTED_CONTENT',
        )
      }
      imageUrls = new Map()
      const readImage = this.options.readImage
      for (const [id, ref] of imageRefs) {
        // 先发缩放版本，拿不到再发原图（#1055）。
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

    // ⚠️ **tools / tool_choice 必须放进源的 OpenAI 对象里再交给
    // `transformToSOLOBody`**，不能在转换之后再补 —— SOLO 上游要求
    // `function.parameters` 是 **JSON 字符串**（OpenAI 标准是对象），
    // 那一步序列化发生在 `normalizeTools` 内部，只对**转换时已存在**的
    // tools 生效。若在转换后赋值，parameters 会保持对象形态发给上游，
    // 被反序列化拒绝（且错误信息不会指向这里）。
    //
    // ⚠️ 同理，messages 必须**先**经 `serializeTraeMessages` 转成 OpenAI
    // 传输格式（tool_calls / role:'tool' / 纯文本 content）。DSH 的
    // 原生 content 块（tool-call / tool-result / reasoning）不是 SOLO 认识的
    // 结构，原样下发会让模型看不到工具调用与工具结果（详见该函数注释）。
    const wireMessages = serializeTraeMessages(options.messages, imageUrls)

    // 沿用原有的重试条件。换号后重建该账号的请求体和通道头，附件只读一次。
    const sendFor = (active: TraeCredential) => this.send(
      active, options, wireMessages, active.uid === firstUid ? firstRoute : routeForAccount(active), billing?.sessionId,
    )
    // 401、限流等可能换号，必须从成功返回流的那个账号构造账单请求。
    const billingContextFor = (active: TraeCredential): TraeBillingContext | undefined => {
      if (!billing || !active.uid || !active.access_token) return undefined
      return { ...billing, base: this.product.agentHost, uid: active.uid, accessToken: active.access_token }
    }

    // 4. 发送请求（401/403 时刷新一次凭据后重试）
    let response = await sendFor(credential)
    let firstErrorText: string | undefined
    if (!response.ok && response.status === 403) firstErrorText = await response.text().catch(() => '')
    const firstKind = firstErrorText === undefined ? undefined : classifyTraeError(response.status, firstErrorText)
    if (!response.ok && (response.status === 401 || (response.status === 403
      && firstKind !== 'hard-plan' && firstKind !== 'quota-exceeded' && firstKind !== 'identity'))) {
      if (firstErrorText === undefined) discardResponseBody(response)
      firstErrorText = undefined
      await this.options.refresh(currentAccountId || undefined, 'auth')
      // 与主路径一致：按本模型选号（跳过正在限流的账号）。
      const refreshed = await this.options.resolveCredential(options.model)
      if (refreshed === undefined || refreshed.access_token.length === 0) {
        throw new LlmError('trae: credential expired and refresh failed', 'AUTH', { status: response.status })
      }
      credential = refreshed
      if (this.options.accountPool !== undefined) {
        currentAccountId = await this.options.accountPool.findAccountIdByCredential(this.product.id, credential.access_token).catch(() => '')
      }
      response = await sendFor(credential)
    }
    if (!response.ok) {
      let errorText = firstErrorText ?? await response.text().catch(() => '')
      let lastStatus = response.status
      let lastKind = classifyTraeError(response.status, errorText)
      noteKind(lastKind)

      if (this.options.accountPool && shouldRotateTraeAccount(lastKind)) {
        const tried = new Set<string>()
        if (currentAccountId) tried.add(currentAccountId)

        const maxRotate = TRAE_MAX_ROTATE - 1
        for (let round = 0; round < maxRotate; round++) {
          if (currentAccountId && recordsTraeRateLimit(lastKind)) {
            await this.options.accountPool.updateModelRateLimit(
              currentAccountId,
              options.model,
              traeRateLimitResetAtMs(lastKind, response.headers),
            )
          }
          const next = await this.options.accountPool.getAvailableAccount(
            this.product.id, options.model, tried,
          )
          if (!next || tried.has(next.entry.id)) break
          tried.add(next.entry.id)
          credential = next.credential as TraeCredential
          currentAccountId = next.entry.id
          response = await sendFor(credential)
          if (response.ok) {
            yield* this.consumeSse(response, options, billingContextFor(credential))
            return
          }
          errorText = await response.text().catch(() => '')
          lastStatus = response.status
          lastKind = classifyTraeError(response.status, errorText)
          noteKind(lastKind)
          if (!shouldRotateTraeAccount(lastKind)) break
        }
        throw new LlmError(
          `trae: 模型 ${options.model} 所有账号均不可用（${errorDetail(errorText)}）`
            + (lastKind === 'quota-exceeded' ? TRAE_QUOTA_ADVICE : ''),
          lastKind === 'quota-exceeded' ? 'QUOTA_EXCEEDED' : httpErrorCode(lastStatus),
          {
            status: lastStatus,
            ...(() => {
              const short = traeShortRateCooldownMs(lastKind, response.headers, Date.now())
              return short !== undefined && short > 0 ? { providerRetryAfterMs: short } : {}
            })(),
          },
        )
      }

      if (lastKind === 'quota-exceeded') {
        throw new LlmError(
          `trae: 积分不足（${errorDetail(errorText)}）${TRAE_QUOTA_ADVICE}`,
          'QUOTA_EXCEEDED',
          { status: lastStatus },
        )
      }
      if (lastKind === 'hard-plan') {
        throw new LlmError(`trae: 当前套餐不含该模型（${errorDetail(errorText)}）`, 'PERMISSION_DENIED', { status: lastStatus })
      }
      throw new LlmError(`trae: ${errorDetail(errorText)}`, httpErrorCode(lastStatus), { status: lastStatus })
    }

    // 5. 消费 SSE 流（SOLO → OpenAI 转换）
    //
    // ## 两条重试路径，共用同一个循环
    //
    // ① **空响应**（HTTP 200 但一个事件都没发）→ 重试一次（同账号）；
    // ② **流内可换号错误**（`event:error` 4008/4011，见
    //    {@link TraeRotatableStreamError}）→ **换号重发**。
    //
    // 两者都**只在尚未产出任何 chunk 时**才允许：`consumeSse` 保证空响应
    // 错误只在首个事件前抛；流内错误则由 `!gotAnyContent` 把关。因此不存在
    // 「已经吐了一半再重放」的重复计费与重复执行工具风险（对齐 CN 项目的
    // `TRAE_REMOTE_WORK_FALLBACK` 语义）。
    const triedStreamAccounts = new Set<string>()
    if (currentAccountId.length > 0) triedStreamAccounts.add(currentAccountId)
    let rotateBudget = TRAE_MAX_ROTATE - 1

    for (let attempt = 0; ; attempt++) {
      try {
        yield* this.consumeSse(response, options, billingContextFor(credential))
        return
      } catch (error) {
        // ② 流内可换号错误 → 标记当前账号 + 取下一个账号重发。
        if (error instanceof TraeRotatableStreamError) {
          noteKind(error.kind)
          // 无账号池、或换号预算用尽 → 直接报告上游额度或限流错误。
          if (this.options.accountPool === undefined || rotateBudget <= 0) {
            throw error
          }
          if (options.signal?.aborted) throw error

          rotateBudget -= 1
          // 标记当前账号在本模型上受限（UI 据此亮「限额重置」徽章）。
          //
          // ⚠️ 与 HTTP 层同款：只标记**该模型**，该账号在别的模型上仍可用。
          if (currentAccountId.length > 0) {
            await this.options.accountPool.updateModelRateLimit(
              currentAccountId,
              options.model,
              traeRateLimitResetAtMs(error.kind, response.headers),
            )
          }
          // 取下一个账号。
          //
          // ⚠️ **必须传真实 modelId 且传 `tried`**：
          // - 传空串会让限流过滤整体短路（`if (modelId.length === 0) return true`），
          //   刚标记的账号立刻又被选中 —— 换号形同虚设；
          // - 不传 `tried` 会在 A/B 之间反复空转（Qoder 已踩过，见
          //   `qoder-adapter.ts` 的 `switchAccountOnQuota` 注释）。
          const next = await this.options.accountPool.getAvailableAccount(
            this.product.id, options.model, triedStreamAccounts,
          )
          if (next === null || next === undefined || triedStreamAccounts.has(next.entry.id)) {
            throw error
          }
          triedStreamAccounts.add(next.entry.id)
          credential = next.credential as TraeCredential
          currentAccountId = next.entry.id
          response = await sendFor(credential)
          if (!response.ok) {
            const text = await response.text().catch(() => '')
            const kind = classifyTraeError(response.status, text)
            noteKind(kind)
            if (!shouldRotateTraeAccount(kind)) {
              throw new LlmError(`trae: ${errorDetail(text)}`, httpErrorCode(response.status), { status: response.status })
            }
            // 新账号在 HTTP 层就失败 → 继续下一轮（受 rotateBudget 约束）。
            continue
          }
          continue
        }

        // ① 空响应重试（同账号，一次）。
        const empty = error instanceof LlmError
          && error.message.includes('upstream returned no events')
        if (!empty || attempt >= 1) throw error
        noteKind('server')
        if (options.signal?.aborted) throw error
        response = await sendFor(credential)
        if (!response.ok) {
          const text = await response.text().catch(() => '')
          throw new LlmError(`trae: ${errorDetail(text)}`, httpErrorCode(response.status), { status: response.status })
        }
      }
    }
  }

  /** 发起一次 chat 请求；网络失败映射为可重试的 TRANSPORT 错误。 */
  private async send(
    credential: TraeCredential,
    options: GenerateOptions,
    wireMessages: ReturnType<typeof serializeTraeMessages>,
    route: ReturnType<TraeAdapter['routeFor']>,
    sessionId?: string,
  ): Promise<Response> {
    const openaiBody: Record<string, unknown> = {
      model: options.model,
      messages: wireMessages,
      stream: true,
    }
    if (options.tools !== undefined && options.tools.length > 0) {
      openaiBody.tools = options.tools.map((tool) => ({
        type: 'function' as const,
        function: {
          name: tool.name,
          description: tool.description,
          parameters: tool.parameters,
        },
      }))
    }
    if (options.temperature !== undefined) openaiBody.temperature = options.temperature
    // 目录、环境变量和调用方分别限制输出。窗口和档位使用同一次路由判定。
    const { maxMode, rawModel, contextWindow = TRAE_DEV_CONTEXT_TOKENS } = route
    const modelMaxTokens = this.maxOutputTokensFor(options.model, route)
      ?? Math.min(clampTraeMaxTokens(TRAE_DEFAULT_MAX_COMPLETION_TOKENS) ?? TRAE_DEFAULT_MAX_COMPLETION_TOKENS, contextWindow)
    const maxTokens = options.maxTokens !== undefined && Number.isFinite(options.maxTokens) && options.maxTokens > 0
      ? Math.min(options.maxTokens, modelMaxTokens) : modelMaxTokens
    openaiBody.max_tokens = maxTokens
    openaiBody.context_window_size = contextWindow
    openaiBody.prompt_max_tokens = contextWindow - maxTokens
    if (options.stop !== undefined && options.stop.length > 0) openaiBody.stop = options.stop

    // 换账号也可能从 Max 切回 Dev，不能沿用另一个通道独有的思考档位。
    const switched = route.meta !== this.remoteMeta.get(options.model)
    if (options.reasoningEffort !== undefined && (
      !switched || this.reasoningFor(route.meta)?.efforts.some(effort => effort.id === options.reasoningEffort)
    )) {
      openaiBody.reasoning_effort = options.reasoningEffort
    }

    // Max 路由：成套覆盖 `max_tokens` / `prompt_max_tokens` /
    // `context_window_size` 并注入 `strategy=max`（见 traeMaxModeFields）。
    //
    // 保留已收敛的客户端输出预算。
    if (maxMode) Object.assign(openaiBody, traeMaxModeFields(contextWindow, maxTokens, modelMaxTokens))

    // system 提示并入 messages 顶部（同样要在转换之前，以便 content 被规范化）。
    if (options.system !== undefined && options.system.length > 0) {
      openaiBody.messages = [
        { role: 'system', content: options.system },
        ...wireMessages,
      ]
    }

    // 一次性完成 OpenAI → SOLO 转换（含 messages 规范化、tools 序列化、
    // tool_choice 归一化、config_name 注入），并**按模型路由通道** ——
    // 同一模型只在列出它的通道里可调用（发错通道会得到流内 4001）。
    const channel = this.channelFor(route.meta)
    const bodyObj = transformToSOLOBody(openaiBody, undefined, channel)

    // 旧缓存或缺档时在首次发送前选择兼容端点，不能猜模型名或失败后重放。
    const rawChannel = rawModel ? channel : undefined
    if (rawModel) {
      bodyObj.model_name = rawModel
      bodyObj.config_source = 1
      if (sessionId) bodyObj.conversation_id = sessionId
    }
    if (sessionId) bodyObj.session_id = sessionId
    // #1055 用实际 SOLO JSON 的字节限额。文本历史仍由宿主压缩，出站这里只卸载图片。
    const body = serializeTraeRequestBody(bodyObj, options.purpose, this.options.logger)
    this.sendCount += 1
    const path = rawChannel ? TRAE_RAW_CHAT_PATH : TRAE_CHAT_PATH
    const headers = new Headers(rawChannel
      ? traeRawChatHeaders(credential, this.product, rawChannel, this.machineIdGeneration())
      : traeSOLOHeaders(credential, this.product, true, this.machineIdGeneration()))
    try {
      return await dispatchAttempt(() => this.fetchImpl(`${this.product.agentHost}${path}`, {
        method: 'POST',
        headers,
        body,
        signal: options.signal,
      })).then(checkQueuedResponse)
    } catch (error) {
      if (options.signal?.aborted) throw error
      if (isTransportError(error)) {
        throw new LlmError(`trae: transport error: ${errorMessage(error)}`, 'TRANSPORT', { cause: error as Error })
      }
      throw error
    }
  }

  /**
   * 当前应使用的机器指纹代次。
   *
   * **默认恒为 0（不轮换）** —— 只有显式设置
   * `DSH_TRAE_ROTATE_MACHINE_ID=1` 时才按每 4 次请求递增一代。
   *
   * 默认关闭的原因见 {@link deriveRotatingMachineId}：轮换能降低端点风控，
   * 但会让设备身份漂移，与「machine_id 登录后绝不变」的既定约束冲突。
   * 该开关是出现集中 401/风控时的第一个可尝试手段。
   */
  private machineIdGeneration(): number {
    if (process.env.DSH_TRAE_ROTATE_MACHINE_ID !== '1') return 0
    return Math.floor(this.sendCount / TRAE_MACHINE_ID_ROTATE_EVERY)
  }

  /**
   * 消费 SOLO 自定义 SSE 流，转为 OpenAI StreamChunk。
   *
   * SOLO 事件格式（solosse.go）：
   * ```
   * event:output
   * data:{"response":"<增量>","reasoning_content":"<思考增量>","tool_calls":<null|数组>}
   *
   * event:token_usage
   * data:{"prompt_tokens":21,"completion_tokens":142,...}
   *
   * event:done
   * data:{"finish_reason":"stop"}
   *
   * event:error
   * data:{"code":4008,"message":"quota exceeded"}
   * ```
   */
  private async *consumeSse(
    response: Response,
    options: GenerateOptions,
    billingContext: TraeBillingContext | undefined,
  ): AsyncIterable<StreamChunk> {
    if (!response.body) throw new LlmError('trae: empty model response body', 'EMPTY_RESPONSE')

    const blocks: Array<{ index: number; kind: 'text' | 'reasoning'; text: string }> = []
    let nextIndex = 0
    /**
     * 思考死循环检测（见 `createReasoningLoopDetector`）。命中后丢弃后续
     * reasoning 增量，收尾时发截断后的 block，并让 finish 报 max-tokens。
     */
    const loopGuard = isReasoningLoopGuardEnabled() ? createReasoningLoopDetector() : undefined
    let loopDetected = false
    /**
     * **正文**死循环检测（**独立实例**，见 `createReasoningLoopDetector`）。
     *
     * 真实缺陷（用户报障，2026-09-25）：唯一活动 session 出现**正文**循环，
     * 而旧实现只在 reasoning 分支调 `observe` → 正文循环完全看不见。
     *
     * ⚠️ 两个实例不可合并：判据看尾部 3000 字符窗口的行去重率，两条通道
     * 混进同一窗口会互相稀释，使守卫双双失效。
     *
     * ⚠️ 语义差异：实测正文循环的工具调用在循环正文**之后**到达且有效，
     * 故正文守卫**只截断文本**，绝不 `reader.cancel()`、绝不改 finish reason。
     */
    const proseLoopGuard = isReasoningLoopGuardEnabled() ? createReasoningLoopDetector() : undefined
    let proseLoopDetected = false
    // ⚠️ 此处**曾有** `proseHasThinkTag` 门禁变量，2026-09-27 **删除**。
    // 逐帧探测在跨帧时必然漏判（实测二分帧 7/11 漏）→ 收尾不切分 → 标签泄漏。
    // 现改为收尾**无条件**调用 `splitThinkTaggedContent`。
    /**
     * 纯空白思考抑制器（见 `createBlankReasoningSuppressor`）。与 `blocks` /
     * `loopGuard` 同生命周期：**每个 `stream()` 调用建一个实例**。
     *
     * 为什么必须延后建块：`BlockAssembler` 在**没有 `block-end`** 时同样会用
     * `partial.text` 组装出块，故只在出口过滤挡不住空 Think 块 —— 必须从一开始
     * 就不发任何 chunk（与「空名字 tool_call」同型修法）。
     */
    const suppressor = createBlankReasoningSuppressor()
    const proseSuppressor = createBlankReasoningSuppressor()
    const toolCalls = new Map<number, {
      index: number
      text: string
      callId?: string
      name?: string
      /** 是否已发过 `block-start`（名字可用的那一刻才发，见下方 tool_calls 分支）。 */
      announced: boolean
    }>()
    const toolOrder: number[] = []
    const toolIds = new Map<number, string>()
    let buffer = ''
    let streamEnded = false
    let explicitlyEndedWithoutReason = false
    /**
     * 连接是否在上游**没有**发送 `event:done` 的情况下自然结束（EOF）。
     *
     * ⚠️ 它不等于「正常结束」：只有 `event:done` 才能证明上游写完了整条回复。
     * EOF 时仍要先冲刷解码器并解析最后一条可能缺结尾空行的事件，再用
     * `!streamEnded` 把它归类为截断（见收尾的 `truncatedStream`）。
     */
    let eofReached = false
    let finishReason: 'stop' | 'tool_calls' | 'length' | undefined
    let usageFact: TraeUsageFact | undefined
    let streamCacheRead = 0
    let sessionMismatch = false
    // SSE 事件累积状态（跨行累积 event + data）
    let currentEvent = ''
    let currentData = ''
    let gotAnyContent = false
    /**
     * 是否收到过**任何**可解析的上游事件。
     *
     * ## 为什么需要它
     *
     * 上游有时会「会话创建成功、HTTP 200、然后一个事件都不发就结束流」
     * （CN 项目称之为 empty response，见 `main.py:3391-3408`）。这不是
     * 正常的空回复，而是可重试的瞬时故障。
     *
     * 关键是**只在首个模型事件之前**才允许重试：一旦已有 output / usage /
     * tool_calls 事件，重放请求会让上游**重复计费并可能重复执行工具**。
     * 因此本标记只在「一个事件都没收到」时才让调用方重试。
     */
    let sawAnyUpstreamEvent = false

    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let firstTokenReceived = false

    try {
      for (;;) {
        if (streamEnded) break
        let result
        try {
          const timeoutMs = firstTokenReceived ? resolveChunkTimeoutMs() : resolveFirstTokenTimeoutMs()
          const phase = firstTokenReceived ? 'chunk' : 'first-token'
          result = await readWithIdleTimeout(reader, timeoutMs, 'trae', options.signal, phase)
          if (!result.done) firstTokenReceived = true
        } catch (error) {
          if (options.signal?.aborted) throw error
          if (error instanceof LlmError) throw error
          if (isTransportError(error)) {
            throw new LlmError(`trae: sse transport error: ${errorMessage(error)}`, 'TRANSPORT', { cause: error as Error })
          }
          throw error
        }
        if (result.done) {
          // 上游直接关闭 body（没有 event:done）：先把 TextDecoder 里可能残留的
          // 多字节序列冲刷出来，并补一个空行，让最后一条缺少结尾空行的
          // `event:output` / `event:done` 仍按同一套 SSE 规则解析与分发。
          //
          // ⚠️ 这只是「把已到达的字节读完」，不代表正常结束；是否截断由收尾的
          // `truncatedStream`（`!streamEnded`）判定，绝不能在这里伪造 done。
          buffer += decoder.decode()
          buffer += '\n\n'
          eofReached = true
        } else {
          buffer += decoder.decode(result.value, { stream: true })
        }
        let newline: number
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)

          // 空行 = 事件分隔符 → 解析累积的事件
          if (line.trim().length === 0) {
            if (currentEvent.length > 0) {
              /**
               * `eofReached` 为真时，缓冲区里只可能剩下没有真实空行分隔的尾帧
               * （正常空行在前面的块循环里已经消费）。只有这种尾帧的 `done`
               * 需要额外要求 data 是完整 JSON 对象；真实分隔的裸 done 仍按
               * 原规则接受。
               */
              const isEofTail = eofReached
              const rawEvent = currentEvent
              const rawData = currentData
              currentEvent = ''
              currentData = ''
              /**
               * ⚠️ 校验必须**先于** `parseTraeSSELine`：`data: null` 能通过
               * JSON.parse，但共享解析器随后会读取 `null.finish_reason` 并抛
               * TypeError，后置校验根本来不及执行。无效尾帧按「未完成」跳过，
               * 由收尾逻辑决定 max-tokens / EMPTY_RESPONSE。
               */
              const isDone = rawEvent.trim() === 'done'
              const doneData = isDone ? parseCompleteJsonObject(rawData) : undefined
              if (isEofTail && isDone && doneData === undefined) {
                // 事件帧本身证明上游已开工；但绝不能因此允许重放请求。
                sawAnyUpstreamEvent = true
                continue
              }
              const ev = parseTraeSSELine(rawEvent, rawData)
              if (ev === undefined) continue
              // 任何**可解析**的上游事件（含 metadata / timing_cost）都算
              // 「上游确实开工了」——此后绝不重放请求（见 sawAnyUpstreamEvent）。
              sawAnyUpstreamEvent = true

              // 分发事件
              switch (ev.event) {
                case 'output': {
                  const delta: Record<string, unknown> = {}
                  if (ev.response !== undefined && ev.response.length > 0) {
                    delta.content = ev.response
                  }
                  if (ev.reasoningContent !== undefined && ev.reasoningContent.length > 0) {
                    delta.reasoning_content = ev.reasoningContent
                  }
                  if (ev.toolCalls !== undefined && ev.toolCalls.length > 0) {
                    delta.tool_calls = ev.toolCalls
                  }

                  if (Object.keys(delta).length > 0) {
                    // 思考或工具调用也代表这一轮已开始，后续错误不能再换账号重放。
                    gotAnyContent = true
                    // 按块类型分发
                    const textDelta = delta.content === undefined ? undefined : proseSuppressor.feed(delta.content as string)
                    if (textDelta !== undefined) {
                      let block = blocks.find(c => c.kind === 'text')
                      if (block === undefined) {
                        block = { index: nextIndex++, kind: 'text', text: '' }
                        blocks.push(block)
                        yield { type: 'block-start', index: block.index, blockType: 'text' }
                      }
                      // 正文死循环守卫（见 `proseLoopGuard` 注释）。命中后只停止
                      // 累积与发射，绝不 `reader.cancel()`、绝不改 finish reason。
                      if (proseLoopGuard !== undefined) {
                        if (proseLoopGuard.observe(textDelta)) proseLoopDetected = true
                      }
                      // ⚠️ **不要在这里逐帧探测 think 标签**（2026-09-27 移除）：
                      // 跨帧必然漏判（实测二分帧 7/11 漏）→ 收尾不切分 → 标签泄漏。
                      // 改为收尾无条件调用 `splitThinkTaggedContent`。
                      if (!proseLoopDetected) {
                        block.text += textDelta
                        yield { type: 'text-delta', index: block.index, text: textDelta }
                      }
                    }
                    if (delta.reasoning_content !== undefined) {
                      // 死循环守卫：命中后不再累积、不再发射。
                      //
                      // ⚠️ 这里**只跳过发射**：真正的止损（`reader.cancel()` +
                      // `break`）在本 chunk 的行循环**全部处理完之后**、外层
                      // `for (;;)` 末尾执行（见下方 ★ 止损块）—— 这样同一 chunk
                      // 里已到达的 `token_usage` / `done` 仍会被处理。
                      //
                      // ⚠️ 也**不能用 `continue`**（Task 2 审查发现，已独立复现）：
                      // 它会连带跳过本帧位于 reasoning 分支**之后**的处理。
                      // 本 provider 的 `usage` 走**独立** `token_usage` 事件、
                      // 不在此帧内，故被丢的是**同帧的 `tool_calls`**（一个
                      // `output` 事件确实可能同时携带两者，实测复现）。故用
                      // `if (!loopDetected)` 守卫分支体。
                      if (loopGuard !== undefined) {
                        if (loopGuard.observe(delta.reasoning_content as string)) loopDetected = true
                      }
                      if (!loopDetected) {
                        // 纯空白思考：`emit === undefined` ⇒ 本片一个 chunk 都不发，
                        // 于是既不建块、也不消耗 `nextIndex`（见 helper 注释）。
                        const emit = suppressor.feed(delta.reasoning_content as string)
                        if (emit !== undefined) {
                          let block = blocks.find(c => c.kind === 'reasoning')
                          if (block === undefined) {
                            block = { index: nextIndex++, kind: 'reasoning', text: '' }
                            blocks.push(block)
                            yield { type: 'block-start', index: block.index, blockType: 'reasoning' }
                          }
                          // ⚠️ **整块回写**（赋值，不是 `+=`）：helper 内部已累积全部文本。
                          block.text = suppressor.text()
                          yield { type: 'reasoning-delta', index: block.index, text: emit }
                        }
                      }
                    }
                    if (delta.tool_calls !== undefined) {
                      const calls = delta.tool_calls as Array<Record<string, unknown>>
                      for (const call of calls) {
                        const wireIndex = typeof call.index === 'number' ? call.index : 0
                        if (typeof call.id === 'string' && call.id.length > 0) toolIds.set(wireIndex, call.id)
                        const callId = toolIds.get(wireIndex) ?? `call_${wireIndex}`
                        let block = toolCalls.get(wireIndex)
                        if (block === undefined) {
                          block = { index: nextIndex++, text: '', callId, announced: false }
                          toolCalls.set(wireIndex, block)
                        }
                        block.callId = callId
                        const callFn = call.function
                        const fn = typeof callFn === 'object' && callFn !== null ? callFn as Record<string, unknown> : undefined
                        if (fn !== undefined && typeof fn.name === 'string' && fn.name.length > 0) {
                          block.name = fn.name
                        }
                        const fragment = fn !== undefined && typeof fn.arguments === 'string' ? fn.arguments : ''
                        block.text += fragment
                        // ⚠️ **名称为空前不发射任何 chunk**（与 `openai-compat.ts` /

                        // 不够 —— `BlockAssembler` 会把没有 block-end 的 partial
                        // 也组装成 `name:''`，污染会话后让下游端点以 400 拒绝请求。
                        if (!block.announced) {
                          if (!hasUsableToolName(block.name)) continue
                          block.announced = true
                          toolOrder.push(block.index)
                          yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
                          yield {
                            type: 'tool-call-delta',
                            index: block.index,
                            id: ToolCallId(callId),
                            name: block.name!,
                            argumentsDelta: block.text,
                          }
                          continue
                        }
                        yield {
                          type: 'tool-call-delta',
                          index: block.index,
                          id: ToolCallId(callId),
                          ...block.name !== undefined ? { name: block.name } : {},
                          argumentsDelta: fragment,
                        }
                      }
                    }
                  }
                  break
                }
                case 'token_usage': {
                  if (ev.usage !== undefined) {
                    const promptTokens = typeof ev.usage.prompt_tokens === 'number' ? ev.usage.prompt_tokens : 0
                    const completionTokens = typeof ev.usage.completion_tokens === 'number' ? ev.usage.completion_tokens : 0
                    const reasoningTokens = typeof ev.usage.reasoning_tokens === 'number' ? ev.usage.reasoning_tokens : undefined
                    // prompt_tokens 是**含缓存**的总量（#213 实测：prompt_tokens 4233
                    // 里已含 cache_read_input_tokens 4224），所以 inputTokens 只计
                    // 未命中部分，命中量单列 cacheReadTokens —— 与 openai-compat.ts
                    // 的 DSH 口径一致，否则缓存命中率恒为 0、账本全按 cacheMiss 计价。
                    const cachedTokens = traeCacheReadTokens(ev.usage)
                    streamCacheRead = Number.isSafeInteger(cachedTokens) && cachedTokens <= promptTokens ? cachedTokens : 0
                    usageFact = {
                      inputTokens: promptTokens,
                      outputTokens: completionTokens,
                      ...reasoningTokens !== undefined ? { reasoningTokens } : {},
                    }
                  }
                  break
                }
                case 'metadata':
                  if (ev.sessionId !== undefined && ev.sessionId !== billingContext?.sessionId) sessionMismatch = true
                  break
                case 'done':
                  // EOF 尾帧的数据完整性已在上方进入共享解析器前校验。
                  if (ev.finishReason !== undefined) {
                    finishReason = ev.finishReason as 'stop' | 'tool_calls' | 'length'
                  }
                  // A framed bare done or a complete done object without the
                  // reason field suffices for the scoped #1309 diagnostic.
                  // The generic parser also accepts bad data as a bare event;
                  // that does not prove an intentional reason-less terminal.
                  explicitlyEndedWithoutReason = (doneData === undefined && rawData.trim() === '')
                    || (doneData !== undefined && !Object.hasOwn(doneData, 'finish_reason'))
                  streamEnded = true
                  break
                case 'error': {
                  // 上游 `event:error` → 作为业务错误抛出。
                  //
                  // ⚠️ **这里曾经的注释是错的**（本次修复）：
                  // > 如果是配额/plan 限流等可换号的错误，**不应该**走到这里
                  // >（错误响应走 HTTP 400+ 路径）
                  //
                  // 该假设与同文件的实测记录矛盾 —— 上游**确实**用流内
                  // `event:error` 下发错误（4001「param is invalid」已实测，
                  // 见 `traeStreamErrorMessage` 与 README 的 4001 条目）。
                  // 后果：额度类错误在此直接抛 QUOTA_EXCEEDED，**换号代码一行
                  // 都不执行**（它只写在 `if (!response.ok)` 里），而该码不在
                  // DSH 的可重试集合 → 用户报障「不会切换账号」。
                  //
                  // 现在：**未产出任何内容**时给错误标记可换号，让外层换号重发；
                  // 已有输出则如实抛真实错误码（绝不重放，防重复计费）。
                  if (ev.errorCode !== undefined && ev.errorMessage !== undefined) {
                    const message = traeStreamErrorMessage(ev.errorCode, ev.errorMessage, options.model)
                    const embeddedStatus = traeEmbeddedClientStatus(ev.errorMessage)
                    if (embeddedStatus === undefined && isRotatableStreamError(ev.errorCode) && !gotAnyContent) {
                      throw new TraeRotatableStreamError(message, ev.errorCode === 4008 ? 'quota-exceeded' : 'identity')
                    }
                    // 4001（模型不可调用）不换号：换账号也是同一模型被拒。
                    throw new LlmError(
                      message,
                      embeddedStatus !== undefined ? 'INVALID_REQUEST' : ev.errorCode === 1005 ? 'PERMISSION_DENIED' : ev.errorCode === 4008 ? 'QUOTA_EXCEEDED' : 'SERVER',
                      embeddedStatus === undefined ? undefined : { status: embeddedStatus },
                    )
                  }
                  break
                }
              }
            }
            continue
          }

          // 行处理
          const trimmed = line.trim()
          if (trimmed.startsWith('event:')) {
            currentEvent = trimmed.slice(6).trim()
          } else if (trimmed.startsWith('data:')) {
            currentData += trimmed.slice(5) // SOLO data 可能会跨行拼接
          }
          // 注释行（":"）或其他忽略
        }
        // ★ 止损（终审 C1）：命中死循环后**中止上游**，否则 128000 token 照烧。
        // 原实现只跳过下行累积/发射，`for (;;)` 仍把流读到底 —— 实测上游
        // 200 帧被读 200 帧（守卫在 ~2304 字符即命中，99.5% 的额度仍被消耗）。
        //
        // ⚠️ 位置：内层行循环**之后**、外层 `for (;;)` 末尾 —— 同一 chunk 里已到达
        // 的 `token_usage` / `done` 事件因此仍会被处理，但命中后**立即**退出，
        // 不再读下一块。
        //
        // ⚠️ 只 cancel **reader**，绝不 abort `options.signal`：后者是调用方信号，
        // abort 会被上层报成「用户取消」而非**标记为不完整**的 `max-tokens`
        // （DSH 在 `max-tokens` 时**不自动重试**，由用户/上层决定是否继续）。
        // ⚠️ `.catch(() => {})` 不可省：连接已断时 `cancel()` 会抛错，不吞掉会把
        // 「正常止损」变成一次失败。
        if (loopDetected) {
          await reader.cancel().catch(() => {})
          break
        }
        if (eofReached) break
      }
    } finally {
      await reader.cancel().catch(() => {})
      reader.releaseLock()
    }

    // ── 空响应判定（可重试信号）──
    //
    // 一个上游事件都没收到 = 上游静默结束事件流，属于**可重试的瞬时故障**，
    // 不是「模型决定不说话」。抛 TRANSPORT 让 DSH 的常规重试机制接管，
    // 同时保留精确原因（CN 项目同样把该情形归类为 retryable empty response）。
    //
    // 注意：这里**不能**改成返回一个空的正常 finish —— 那会让用户看到
    // 「模型回复为空」这种毫无线索的结果，且不会触发任何重试。
    if (!sawAnyUpstreamEvent) {
      throw new LlmError(
        'trae: upstream returned no events (empty response before first model event)',
        'TRANSPORT',
      )
    }

    /**
     * 本次响应**实际会发出的 `block-end` 数量**（＝真正落进 assistant 消息的块数）。
     *
     * ⚠️ **不能写成 `blocks.length`**：`blocks` 里可能留着**不会发出**的条目 ——
     * 纯空白思考块（已被 `suppressor` 压制，连 `block-start` 都没发）、
     * 或被清洗成空串的块。用 `blocks.length` 会把「零块响应」误判成「有块」，
     * 于是静默结束的缺陷原样保留。
     *
     * 故此处**在每个 `block-end` 的发射点自增**，与下面三段发射逻辑逐条对齐。
     *
     * ⚠️ 上方 `!sawAnyUpstreamEvent` 的 TRANSPORT 抛错**先于**本判据：
     * 「一个上游事件都没收到」是更具体的可重试信号，不该被泛化的零块判据
     * （EMPTY_RESPONSE）覆盖 —— 与 `kind !== 'stop'` 不改写同一条道理。
     */
    let blockCount = 0
    /** 本步**最终发出的正文**，供 finish 归类判定「是否被上游停止串截断」。 */
    let emittedProse = ''
    // 按创建顺序关闭每个块
    const textBlock = blocks.find(block => block.kind === 'text')
    for (const index of toolOrder) {
      const block = [...toolCalls.values()].find(candidate => candidate.index === index)!
      // `toolOrder` 只收「名字已可用」的块，故此处名字必然可用；不回退成
      // `?? ''` —— 那会把空名字块写进会话，正是本次修复要根除的污染路径。
      if (!hasUsableToolName(block.name)) continue
      blockCount += 1
      yield {
        type: 'block-end',
        index,
        block: {
          type: 'tool-call',
          id: ToolCallId(block.callId ?? ''),
          name: block.name!,
          arguments: isTruncatedArguments(block.text) ? block.text : normalizeToolArguments(block.text),
        },
      }
    }
    if (textBlock !== undefined) {
      // ── think 标签归位（见 `splitThinkTaggedContent`）──
      // 标签**前**的内心独白 → reasoning 块；标签**后**的真正文 → 本 text 块。
      // 无标签时**逐字节不变**。
      //
      // ⚠️ **必须无条件调用，不得加「先探测有没有标签」的门禁**（2026-09-27 修）：
      // 标签会**跨帧**到达，任何逐帧探测都会漏判（实测二分帧 7/11 漏），
      // 漏了就不切分、标签原样泄漏。无标签时本函数返回 undefined，故普通响应
      // 逐字节不变（仅多一次字符串扫描）。
      let textOut = textBlock.text
      {
        const split = splitThinkTaggedContent(textBlock.text)
        if (split !== undefined) {
          // ⚠️ **必须同时喂 `suppressor`**：收尾以 `suppressor.text()` 为
          // reasoning 块的权威，只改 `blocks` 条目不生效。
          if (split.reasoning !== '') {
            const existing = blocks.find(candidate => candidate.kind === 'reasoning')
            if (existing === undefined) {
              blocks.push({ index: nextIndex++, kind: 'reasoning', text: split.reasoning })
            } else {
              existing.text += split.reasoning
            }
            suppressor.feed(split.reasoning)
          }
          textOut = split.text
        }
      }
      // ── 残留标签**兜底剥离**（见 `stripBareThinkCloseTag`）──
      //
      // ⚠️ **默认关闭**（`DSH_THINK_LEAK_STRIP=1` 才启用）。用户决定（2026-09-27）：
      // > 暂时不需要泄露过滤……**加了过滤可能有思考解析失败但是被过滤我们发现不了。**
      // 即兜底会**掩盖解析层的失败**；当前要让泄漏如实呈现以便观测。
      //
      // ⚠️ **必须在切分之后**：切分负责「解析」，本行只兜底纯标签块。
      //
      // ⚠️ **必须在 hex 切分之后**（顺序不可颠倒）：若放在切分之前，
      // `思考</think:6124c78e></think>` 这类「hex 后跟裸标签」的形态会漏 ——
      // 切分把裸标签留在正文侧，直接泄漏进 UI（审计实测到的真实缺陷）。
      // 放在末尾同时覆盖两种形态：切分产物再剥一次、纯裸标签块（无 hex）也在此剥离。
      textOut = stripBareThinkCloseTagIfEnabled(textOut)
      // 正文死循环截断：只保留循环前的干净前缀。
      // ⚠️ **不改 finish reason**：工具调用仍要被执行。
      const truncated = proseLoopDetected && proseLoopGuard?.cutAt !== undefined
        ? textOut.slice(0, proseLoopGuard.cutAt)
        : textOut
      // 行首 `course` / `课` 泄漏 token 清洗（见 `stripCourseLeak`）。
      const cleaned = stripCourseLeakIfEnabled(truncated)
      // ⚠️ 归位后正文可能为空串 —— 空块会污染会话，且 DSH 的
      // `EMPTY_RESPONSE` 契约禁止产出空内容块。思考段已归位，故仍有产出。
      if (cleaned.trim() !== '') {
        blockCount += 1
        emittedProse = cleaned
        yield { type: 'block-end', index: textBlock.index, block: { type: 'text', text: cleaned } }
      } else {
        yield { type: 'block-end', index: textBlock.index, block: { type: 'text', text: '' } }
      }
    }
    const reasoningBlock = blocks.find(block => block.kind === 'reasoning')
    // ⚠️ 判据收紧为 `trim() !== ''`：纯空白思考不得被算作「有 reasoning 产出」。
    if (reasoningBlock !== undefined && reasoningBlock.text.trim() !== '') {
      // 命中死循环时只保留循环前的干净前缀（`cutAt`）。`block-end` 是
      // **权威覆盖**（已由 `scripts/verify-blockend-override.ts` 实证）：
      // 即便前面已 yield 了全部重复 delta，这里发截断后的 block 即可，无需撤回。
      //
      // ⚠️ 文本以 helper 为权威（`suppressor.text()`），**不用**
      // `reasoningBlock.text` —— 两者累积口径若不一致，以 helper 为准才能
      // 保证落块内容与 wire 一致。
      const suppressedReasoning = suppressor.text()
      const reasoningText = loopDetected && loopGuard?.cutAt !== undefined
        ? suppressedReasoning.slice(0, loopGuard.cutAt)
        : suppressedReasoning
      // 行首 `course` / `课` 泄漏 token 清洗（见 `stripCourseLeak`）。
      const cleanedReasoning = stripCourseLeakIfEnabled(reasoningText)
      if (cleanedReasoning !== '') {
        blockCount += 1
        yield { type: 'block-end', index: reasoningBlock.index, block: { type: 'reasoning', text: cleanedReasoning } }
      }
    }
    // 丢弃了无名 tool-call 且没有留下任何可用调用时，报 max-tokens 而非 stop ——
    // 否则模型本意调工具、harness 却认为「正常答完了」（无报错中断）。
    const argsTruncated = [...toolCalls.values()].some(block => isTruncatedArguments(block.text))
    const droppedUnnamedCalls = [...toolCalls.values()].some(block => !block.announced)
    /**
     * 正文是否被**上游停止串**掐断（见 `isProseTruncatedByStopString`）。
     *
     * 上游把 `</think>` 当停止串：模型在正文里写它（哪怕包在反引号里）就会被
     * 掐断，但仍报 `finish_reason:"stop"` —— 我们据此判「正常答完」会让本轮
     * **没有任何报错就停住**。
     */
    const proseCutByStopString = finishReason === 'stop'
      && toolOrder.length === 0
      && isProseTruncatedByStopString(emittedProse)
    /**
     * 连接是否**被掐断**：既没有显式 `finish_reason` / `event:done`，也没有
     * 命中更具体的死循环错误。
     *
     * `blockCount > 0` 是必要门禁：只有 metadata / 空内容的提前 EOF 继续走
     * `EMPTY_RESPONSE`，不能被改写成 `max-tokens`。
     *
     * ⚠️ 收到 `event:done`（`streamEnded`）但没带 `finish_reason` 时仍按完成处理，
     * 继续报 `stop` —— 上游已明确宣告结束，不能把正常 done 误判成截断。
     */
    const truncatedStream = finishReason === undefined && !streamEnded && blockCount > 0
    // A completed tool call can still contain malformed JSON (including model-
    // emitted XML/DSML or an unmatched brace). That is not evidence of an output
    // token limit. Keep its raw arguments intact for diagnostics, but give the
    // caller the real failure instead of the host's misleading max-tokens UI.
    // An explicit length finish or an unfinished transport keeps the existing
    // truncation path. Never retry here: tool/text deltas may already be visible.
    const invalidCompletedTools = argsTruncated && finishReason !== 'length'
      && (finishReason !== undefined || streamEnded)
    /**
     * 思考死循环是否**是唯一的产出**（无正文、无工具调用）。
     */
    const reasoningLoopIsSoleOutput = loopDetected
      && emittedProse === ''
      && toolOrder.length === 0
    const reason = reasoningLoopIsSoleOutput
      // 思考死循环且无可见产出：报**有分辨力的 error**（见 REASONING_LOOP_CODE）。
      // ⚠️ 不能报 max-tokens —— UI 对它的固定文案是「已达到输出 token 上限」，
      // 把「检测到死循环」误导成「额度用满」（真实缺陷，Gitee !IKIZNK）。
      ? { kind: 'error' as const, failure: reasoningLoopFailure(
          loopGuard?.diagnostics,
          options.maxTokens,
          'reasoning',
        ) }
      // 循环命中但另有可见产出：只能报 max-tokens（保住内容），不能报 error。
      : loopDetected
        ? { kind: 'max-tokens' as const }
      : invalidCompletedTools
        ? { kind: 'error' as const, failure: {
            code: 'TOOL_ARGUMENTS_INVALID',
            message: 'trae: the completed tool call contains invalid JSON arguments; this is not an output token limit. Ask the model to correct the arguments or write large structured content to a file first.',
          } }
      : finishReason === 'length'
        || (finishReason === undefined && toolOrder.length > 0)
        || argsTruncated
        || proseCutByStopString
        || truncatedStream
        || (droppedUnnamedCalls && toolOrder.length === 0)
        ? { kind: 'max-tokens' as const }
        : finishReason === 'tool_calls' || toolOrder.length > 0
          ? { kind: 'tool-calls' as const }
          : { kind: 'stop' as const }
    // 正文和工具块都已交付，再结算一次用量。已有命中、无完整结束帧、回显
    // 不一致或主动取消时均不额外请求；任何账单故障都保留流内原值。
    if (usageFact) {
      let cacheRead = streamCacheRead
      if (billingContext && !sessionMismatch && streamEnded && !cacheRead && !options.signal?.aborted) {
        const delta = await this.billing.fetchDelta({
          ...billingContext, promptTokens: usageFact.inputTokens, signal: options.signal,
        })
        cacheRead = delta?.cacheReadTokens ?? 0
      }
      yield usageWithCacheRead(usageFact, cacheRead)
    }
    // 零内容块响应（例如本次只收到过那个被压制的空白 reasoning）否则会以
    // `stop` 收场 —— 那是 DSH `EMPTY_RESPONSE` 契约明令禁止的静默结束。
    // ⚠️ 传入的是**上面已算好的** `reason`（含 loopDetected / length /
    // 无名 tool-call 等全部既存判据）；helper 只在 `kind === 'stop'` 时改写。
    // #1309: 1214 can finish normally on the wire after emitting only reasoning.
    // Keep the reasoning and usage above, but don't call it an answer or infer a token cap.
    // EMPTY_RESPONSE would make the host's default policy replay an already-consumed turn.
    if (options.model === 'deepseek-v4.1-flash-1214'
      && (finishReason === 'stop' || (finishReason === undefined && explicitlyEndedWithoutReason))
      && reason.kind === 'stop' && blockCount > 0 && !emittedProse && toolOrder.length === 0) {
      options.signal?.throwIfAborted()
      yield { type: 'finish', reason: { kind: 'error', failure: {
        code: 'TRAE_REASONING_ONLY',
        message: 'TRAE 已结束回复，但只返回了思考内容，没有正文或工具调用（可能是上游截断或思考预算已用完；可降低思考档位后重试，或换用其他模型）。',
      } } }
      return
    }
    yield { type: 'finish', reason: resolveEmptyResponseReason(reason, blockCount) }
  }
}

/**
 * ⚠️ 改动 TRAE 体积限制前请先读完这段。
 *
 * ## 出站总字节预算（#1055）
 *
 * #1055 实测正文 29.83 MB 成功、31.15 MB 返回 413。普通和摘要请求共用
 * `serializeTraeRequestBody`，按最终 SOLO JSON 的 UTF-8 字节设置 28,000,000 字节上限。
 * 超限时按从旧到新的顺序把内联图片替换为可见的文字占位，保留文本消息和工具调用配对，
 * DSH 仍按自身的压缩点管理历史。每次发生替换记一条日志，只包含请求类型、图片张数
 * 和裁剪前后的字节数。替换旧图会改变请求前缀，触发时上游前缀缓存可能失效。
 * 图片用尽后仍超限的请求会在本地返回 413。
 *
 * ## 已删除的字符预算历史闸门（2026-10-04）
 *
 * 这里原先有一道「请求体字符预算」裁剪：超预算就从最早的非系统消息开始整轮丢弃
 * （`trimTraeHistory` + `resolveMaxHistoryChars` + `TRAE_MAX_CHARS_PER_TOKEN`，
 * 以及逃生舱 `DSH_TRAE_MAX_HISTORY_CHARS`）。它已被**整体删除**，理由三条：
 *
 * 1. **它的依据是从别的项目抄来的，未在本仓库实测**。原文写的是「对齐
 *    `Trae2api-cn` 的实测结论：上游在 query 超过约 500K 字符时会静默结束事件流」，
 *    于是把那个项目的 `TRAE_REMOTE_MAX_HISTORY_CHARS=480000` 抄成本插件写死的
 *    480,000。而 `480000 = 2.4 × 200000` —— 那是**声明窗口本身的量级**，
 *    不是量出来的字符天花板。
 * 2. **它守的是别人客户端的形态**。那两道闸门的另一道是
 *    `TRAE_REMOTE_QUERY_MAX_CHARS`（**扁平化 query** 的硬上限），而本插件的 trae
 *    链路里**根本没有 `query` 字段** —— 我们发的是 OpenAI 形状的 `messages[]`
 *    （上游那句 `Messages with role 'tool' must be a response to a preceding
 *    message with 'tool_calls'` 本身就证明它在逐条读 role）。
 * 3. **它的前提被本仓库的探针推翻了**。2026-10-04 的实发探针（请求体抓下来打印确认
 *    档位）在**常规档**（非 Max，`含 strategy=false context_window_size=false`）实测：
 *
 *    | 正文字符 | 服务端 `input_tokens` | 字符/token | 结果 |
 *    |---|---|---|---|
 *    | 40,398（标定） | 9,827 | 4.11 | 200 + 正中标记命中 |
 *    | **700,404** | 173,712 | 4.03 | **200 + 正中标记命中** |
 *    | **1,000,484** | 249,351 | 4.01 | **200 + 正中标记命中**（比 200K 窗口还多 24%） |
 *    | 900,303（中文正文） | 422,672 | 2.13 | 200 + 正中标记命中 |
 *
 *    ⇒ 「约 500K 字符即静默断流」被**证伪到 2 倍**（100 万字符仍完整送达）；
 *    ⚠️ 并**更正一处旧误标**：早先那次 900,303 字符的记录被写成「Max 档」，
 *    但探针构造适配器时没有注入远端元数据，而 `routeFor()` 要求远端
 *    `display_config.max_mode === true`（见本文件 `routeFor`）—— 它其实是**常规档**。
 *
 * ## 它造成的是**净损害**（这是删除的决定性理由）
 *
 * 引入 Max 模式（声明 1M tokens）后，写死的 480,000 没跟着涨，与 DSH 的压缩点
 * （`窗口 × 0.8`，1M → 800K tokens ≈ 170 万字符）**脱钩**：界面显示「才用了 8%」，
 * 适配器却每轮静默丢掉约四分之三的历史（真实会话量：1,898,903 字符 = 旧预算的
 * **396%**）。用户报障原文「trae 显示的上下文长度不对」——
 * **那正是这道闸门造成的**，不是任何上游限制造成的。
 *
 * 中间版本把它改成「声明窗口 × 系数」（系数 2 → 5），能让**实测内容**下不再误伤，
 * 但仍有两个消不掉的问题：
 *
 * - **字符闸门在数学上不可能被证明「永不先于 DSH 的压缩点生效」**：DSH 的界是
 *   token、闸门是字符，只要内容的字符/token 足够高（系数 5 ⇒ 6.25），任何**有限**
 *   系数都会被绕过。系数 5 只是把触发条件推到实测值（中文 2.13、英文/代码 4.0）
 *   之外，而不是消灭它。
 * - 当时全仓库**只有 trae 有这条「静默丢历史」的路径**：其余 13 个 provider 把 DSH 的
 *   压缩点当唯一真相；唯一的另一类体积防护（`src/image-budget.ts`，13 家共用）
 *   作用在**单张图的编码字节**上，且压不下去时**抛 `UNSUPPORTED_CONTENT`**（可见），
 *   而不是悄悄丢消息。
 *
 * ⇒ 因此删掉了整轮丢弃历史的路径。现在 TRAE 的字节预算只以可见占位替换旧图片，
 * DSH 的文本压缩点保持原样。
 *
 * ## 如果将来要考虑重新裁剪文本历史
 *
 * 先做**实发探针**，不要抄常数、也不要按窗口折算：
 *
 * 1. 用真实链路量出「多大体积开始出问题」，以及出问题时是**可见错误**还是
 *    **静默结束**。⚠️ 截至 2026-10-04：常规档已知 **100 万字符 / 24.9 万 tokens
 *    仍正常返回**（正中标记命中），「约 50 万字符」那条传闻已被证伪到 2 倍；
 *    真正的 **Max 档**（注入远端 `max_mode=true` 后的 1M 声明）与常规档 > 100 万
 *    字符**都还没探** —— 但闸门已删，这两点只在「想加回来」时才需要补；
 * 2. 若确实要设闸门，它**必须可观测**（记日志/上报），不能静默改语义；
 * 3. 当前出站字节预算的实测依据和适用范围见 `docs/issue-1055-trae-auth-routing.md`。
 *
 * 失败落点（**已知可见**，不是静默）：一个上游事件都没收到会抛 `TRANSPORT`
 * （"upstream returned no events"，见本文件 `stream()` 的 `!sawAnyUpstreamEvent`
 * 分支），并由 DSH 的常规重试接管（那次重试判据见 `isTransportError`）。
 *
 * ---
 *
 * 在 `ctx.llm` 上注册 TRAE provider 路由与适配器。
 */
export function registerTraeLlm(ctx: Context, options: TraeAdapterOptions): TraeAdapter {
  const product = options.product ?? TRAE
  const adapter = withQueueAccountRotation(product.id, options, scoped => new TraeAdapter(scoped))
  registerAdapterIdempotent(ctx.llm, [product.id], adapter)
  // 返回实例：Channel Pack 的「显示列表」需要它的 `listAllModels()`（不受用户黑名单
  // 影响的全量目录，带最终展示名/倍率）。DSH 的 `ctx.llm` 不透传自定义方法，
  // 故必须由调用方持有引用。
  return adapter
}
