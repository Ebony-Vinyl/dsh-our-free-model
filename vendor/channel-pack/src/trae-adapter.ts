import { cooldownMs } from '../../../src/account-health.js'
import { dispatchAttempt, noteKind } from './account-health.js'
import { createHash, randomUUID } from 'node:crypto'
import { withQueueAccountRotation } from './queue-rotation.js'
import { throwIfModelQueued } from './model-queue.js'
import { deadModelIdsFor } from './dead-model-store.js'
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
  isTraeRefreshable,
  parseTraeSSELine,
  observeTraePayload,
  buildOpenAIChunk,
  OPENAI_DONE,
  readStringField,
  readNumberField,
  isTraeModelCallable,
  isTraePlanRestricted,
  traeMaxModeFields,
  traeMaxWindow,
  traeRawChatHeaders,
  traeSessionModel,
  traeSOLOHeaders,
  traeChatDeviceId,
  traeChatIdentitySeed,
  traeChatMachineId,
  transformToSOLOBody,
  type TraeCredential,
  type TraeSSEEvent,
  type TraeReasoningConfig,
  type TraeRemoteModel,
} from './trae.js'
import { TRAE, isTruthyFlag, type TraeFallbackModel, type TraeProduct } from './trae-product.js'
import { TraeBillingClient, usageWithCacheRead } from './trae-billing.js'
import { isTraeAccessRejected, classifyTraeFields, parseTraeErrorBody, recordsTraeRateLimit, shouldRotateTraeAccount, traeBusinessCode, traeEmbeddedClientStatus, type TraeErrorFields, type TraeErrorKind } from './trae-errors.js'
import { sendTraeRemoteSession } from './trae-remote-session.js'
import { projectRequestImage, type ImageRequestTarget } from './image-budget.js'
import { normalizeHarnessMessages } from './message-shape.js'
import { retryAfterMsFromResponse } from './retry-after.js'
import { createBlankReasoningSuppressor, createReasoningLoopDetector, hasUsableToolName, isProseTruncatedByStopString, isReasoningLoopGuardEnabled, isTruncatedArguments, normalizeToolArguments, readWithIdleTimeout, reasoningLoopFailure, resolveEmptyResponseReason, resolveToolPairing, splitThinkTaggedContent, stripBareThinkCloseTagIfEnabled, stripCourseLeakFromHistoryContent, stripCourseLeakIfEnabled } from './sse.js'
import {
  registerAdapterIdempotent,
  TRAE_DISPATCH_ACCOUNT,
} from './llm-register-compat.js'
import { reportLedgerAccount } from './token-ledger.js'
import {
  agentV3ConversationId,
  buildAgentV3Body,
  sealAgentV3Task,
  V3_PROMPT_SEEN,
  buildAgentV3ToolSpecs,
  collectAgentV3Images,
  commitAgentV3ToolCallResult,
  TRAE_AGENT_V3_CREATE_PATH,
  translateAgentV3Response,
  uploadAgentV3Image,
  type AgentV3Identity,
} from './trae-agent-v3.js'
import { AgentV5Refusal, runAgentV5 } from './trae-agent-v5.js'
import { AgentV3History, planAgentV3Turn, type AgentV3Lease, type AgentV3Plan } from './trae-agent-v3-history.js'

function personalTraeAccount(active: TraeCredential | undefined): boolean {
  if (!active?.uid || active.enterprise_id?.trim()) return false
  if (!active.api_host) return true
  try { return !/^console\.enterprise\.trae\.(cn|ai)$/.test(new URL(active.api_host.trim()).hostname.toLowerCase().replace(/\.+$/, '')) }
  catch { return false }
}

function agentModel(model: string, accountId: string): string {
  return accountId && model.endsWith('#' + accountId) ? model.slice(0, -accountId.length - 1) : model
}

interface TraeSendResult {
  legacy?: boolean
  response: Response
  maxTokens: number
  billingSessionId?: string
  promptLength?: number
  v3?: AgentV3Plan
  retryV5?: (renewed: TraeCredential) => Promise<Response>
}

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

// 非 solo_ 前缀但属于 IDE 原生对话/工具的通道：带 __dev/__max 明细时走
// llm_raw_chat（#1357/#1400 钉住的既有行为）。solo_* 通道按前缀判定，
// code_review_summary 等 SOLO 专用 function 不在此列（#1426）。
const TRAE_RAW_IDE_EXTRA_FUNCTIONS = new Set([
  'chat_v3', 'builder_v3', 'git_ai', 'code_reviewer',
  'multimodal', 'system_diagnosis',
])
function traeUsesRawChat(channel: string): boolean {
  return channel.startsWith('solo_') || TRAE_RAW_IDE_EXTRA_FUNCTIONS.has(channel)
}

/** 单次请求最多换几个账号（含首次），防雪崩。 */
const TRAE_MAX_ROTATE = 3

const TRAE_REFUSAL_WINDOW = 30 * 60_000

type TraeHold = {
  kind: TraeErrorKind
  since: number
  observed: number
  until: number
  sustained: boolean
}

/** 仅保留近期拒绝的原因和时间。账号池的解禁时间仍是选号的唯一依据。 */
export class TraeLimitTracker {
  private readonly recent = new Map<string, TraeHold>()

  private key(account: string, model: string): string { return JSON.stringify([account, model]) }

  refused(account: string, model: string, kind: TraeErrorKind, headers: Response['headers']): TraeHold {
    const now = Date.now()
    const key = this.key(account, model)
    const prior = this.recent.get(key)
    const continuing = kind === 'identity' && prior?.kind === 'identity'
      && now >= prior.observed && now - prior.observed <= 2 * TRAE_REFUSAL_WINDOW
    const since = continuing ? prior.since : now
    const sustained = continuing && now - since >= TRAE_REFUSAL_WINDOW
    const retry = retryAfterMsFromResponse(headers, now)
    // 4011 并不能证明账号已耗尽积分或凭据已失效。上游指定的等待时间优先。
    const delay = kind === 'soft-rate' || kind === 'identity' || kind === 'not-found'
      ? cooldownMs('trae', kind === 'identity' ? 'identity' : 'rate_limit', retry ?? (sustained ? TRAE_REFUSAL_WINDOW : undefined))
      : cooldownMs('trae', 'quota')
    const hold = { kind, since, observed: now, until: now + delay, sustained }
    if (account) {
      this.recent.delete(key)
      this.recent.set(key, hold)
      if (this.recent.size > 512) this.recent.delete(this.recent.keys().next().value!)
    }
    return hold
  }

  answered(account: string, model: string): void { this.recent.delete(this.key(account, model)) }

  /** 清除、覆盖或重启后不把旧记录套在新的限流标记上。 */
  lookup(account: string, model: string, until: number): TraeHold | undefined {
    const hold = this.recent.get(this.key(account, model))
    return hold?.until === until ? hold : undefined
  }
}

function rateLimitAdvice(hold: TraeHold | undefined): { providerRetryAfterMs?: number } {
  if (!hold || (hold.kind !== 'identity' && hold.kind !== 'soft-rate')) return {}
  const delay = hold.until - hold.observed
  return delay > 0 ? { providerRetryAfterMs: delay } : {}
}

function limitMessage(reason: string, hold?: TraeHold, waitMs = rateLimitAdvice(hold).providerRetryAfterMs): string {
  if (!hold) return reason
  const delay = Math.ceil((waitMs ?? 0) / 1000)
  const when = delay > 0 ? `，${delay} 秒后可重试` : ''
  return hold.sustained
    ? `trae: 该账号使用此模型持续收到 4011${when}。请先检查 TRAE 服务状态或改用其他模型。`
    : `${reason}${when}`
}

/** 上游明确拒绝且未产生输出或用量。交给外层统一记录本次拒绝。 */
class TraeRotatableStreamError extends Error {
  constructor(message: string, readonly kind: 'quota-exceeded' | 'identity' | 'soft-rate', readonly fields: TraeErrorFields) { super(message) }
}

/** 只有读取器确认零事件时才允许重试。远端错误文案不能触发重发。 */
class TraeEmptyStreamError extends LlmError {}

/** 登录在开流时已失效。只允许同一账号在没有输出和用量时续期一次。 */
class TraeSignInExpired extends LlmError {
  constructor() {
    super('trae: 登录已失效，请在渠道页续期或重新登录（code=1001）', 'AUTH', { status: 401 })
  }
}

/**
 * agent-v3 的 `session_id` 轮次用尽（4000105 missing history count exceeded）。
 * 同账号换新 session_id 重发一次，不写冷却、不换号、不 refresh。
 */
class TraeAgentV3SessionExhausted extends LlmError {
  constructor(message: string) {
    super(message, 'INVALID_REQUEST', { status: 400 })
  }
}

/**
 * The legacy SOLO route refused the request with `access_rejected [U002]`.
 *
 * TRAE gates `create_agent_task` behind its own admission check, so the
 * agent-v3 transport is not covered by whatever closed the legacy route. The
 * adapter uses this signal to serve the turn through agent-v3 instead of
 * ending the request with a bare 403.
 */
class TraeAccessRejected extends LlmError {
  constructor(message: string, readonly exact = true) {
    super(exact ? message : 'trae: 4011 access_rejected', 'PERMISSION_DENIED', { status: 403 })
  }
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
  historyProfile?: () => string | undefined
  limitTracker?: TraeLimitTracker
  credentialRef: CredentialRef
  wrapRegistered?: Parameters<typeof registerAdapterIdempotent>[4]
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
  /** 老版本的单账号登录没有池条目，只能回查同一份默认登录。 */
  resolveDefaultCredential?: () => Promise<TraeCredential | undefined>
  /** 多号全冷却时抛出池诊断或返回应显示的等待。仅末次为额度类拒绝时传入本次明确返回 4008 的账号。 */
  throwIfAllAccountsRateLimited?: (modelId: string, lastUntil?: number, quota4008?: ReadonlySet<string>) => number | void
  /** 静默续期凭据。 */
  refresh: (accountId?: string, reason?: 'auth', rejected?: TraeCredential, signal?: AbortSignal) => Promise<void>
  /** 动态拉取远端模型列表；失败时回退到 `product.fallbackModels`。 */
  fetchRemoteModels?: (force?: boolean) => Promise<TraeRemoteModel[]>
  /** 真实选号后按 UID 查询同一批目录，缺失时不可借用其他账号的档位。 */
  modelForAccount?: (uid: string, model: string, accountId?: string) => TraeRemoteModel | undefined
  isCatalogCurrent?: (models: readonly TraeRemoteModel[]) => boolean
  freshCatalog?: (models: readonly TraeRemoteModel[]) => boolean
  hasCatalogSnapshot?: (models: readonly TraeRemoteModel[]) => boolean
  unavailableAccounts?: (model: string) => ReadonlySet<string>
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

/** Keep per-result status and image parts off the legacy OpenAI wire. */
interface TraeToolResult {
  toolCallId: string
  content: string
  isError: boolean
  parts?: Array<Record<string, unknown>>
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
  currentResults?: TraeToolResult[],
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
      if (currentResults) currentResults.length = 0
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
      (block): block is { type: string; toolCallId: unknown; content: unknown; isError?: unknown } =>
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
      const toolCallId = String(result.toolCallId)
      const output = contentToText(result.content) || (innerParts !== undefined ? TOOL_RESULT_IMAGE_TEXT : '(no output)')
      wire.push({ role: 'tool', tool_call_id: toolCallId, content: output })
      currentResults?.push({ toolCallId, content: output, isError: result.isError === true, parts: innerParts })
    }
    // A result-only commit would silently drop a new user instruction.
    if (currentResults && (parts !== undefined || text.trim())) currentResults.length = 0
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
  const { code, message } = parseTraeErrorBody(body)
  return [code === undefined ? '' : 'code=' + code, message].filter(Boolean).join(' ') || 'upstream error'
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
function traeStreamErrorMessage(code: number | undefined, message: string, model: string): string {
  if (code === undefined) return 'trae: ' + message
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

interface TraeToolBlock {
  index: number
  callId?: string
  wireIndex?: number
  name?: string
  text: string
  announced: boolean
  pending?: { raw: string; cumulative: string }
}

/**
 * 有些事件给出增量，有些再次给出同一次调用从头到当前的全部参数。
 * 普通增量立即发送。只有两种解释都可能时，暂存尚未发出的后缀。
 * 若原样拼接是完整对象，优先保留它（包括首键相同的嵌套对象）。
 */
function appendTraeArguments(block: TraeToolBlock, piece: string): string {
  if (!piece) return ''
  const prev = block.pending?.cumulative ?? block.text
  const snapshot = prev !== '' && piece.length >= prev.length && piece.startsWith(prev)
    && prev.trimStart().startsWith('{')
  if (!snapshot && !block.pending) {
    block.text += piece
    return piece
  }
  block.pending = {
    raw: (block.pending?.raw ?? block.text) + piece,
    cumulative: snapshot ? piece : prev + piece,
  }
  return ''
}

/** ID 标识一次调用，序号可用于随后省略 ID 的分片。冲突时不能猜测参数归属。 */
class TraeToolStream {
  readonly blocks: TraeToolBlock[] = []
  readonly announced: TraeToolBlock[] = []
  private readonly byId = new Map<string, TraeToolBlock>()
  private readonly byIndex = new Map<number, TraeToolBlock>()
  ambiguous = false

  private identify(call: Record<string, unknown>, nextIndex: () => number): TraeToolBlock | undefined {
    const id = typeof call.id === 'string' && call.id.length > 0 ? call.id : undefined
    if (id && call.tool_call_id && call.tool_call_id !== id) return undefined
    const n = typeof call.index === 'number' && Number.isSafeInteger(call.index) && call.index >= 0 ? call.index : undefined
    if (call.index != null && n === undefined) return undefined
    const named = id ? this.byId.get(id) : undefined
    const indexed = n === undefined ? undefined : this.byIndex.get(n)
    let block = named ?? indexed
    if (!block && this.blocks.length) {
      // 序号和 ID 可能分两帧才给齐。没有直接匹配时，只能补全唯一相容的块。
      // 已经给出不同 ID 或序号的块必须保持独立，哪怕名称和参数完全相同。
      for (const candidate of this.blocks) {
        if ((id && candidate.callId) || (n !== undefined && candidate.wireIndex !== undefined)) continue
        if (block) return undefined
        block = candidate
      }
    }
    if (block && ((id && block.callId && block.callId !== id)
      || (n !== undefined && block.wireIndex !== undefined && block.wireIndex !== n)
      || (named && indexed && named !== indexed))) return undefined
    if (!block) {
      block = { index: nextIndex(), text: '', announced: false }
      this.blocks.push(block)
    }
    if (id) { block.callId = id; this.byId.set(id, block) }
    if (n !== undefined) { block.wireIndex = n; this.byIndex.set(n, block) }
    return block
  }

  private *start(block: TraeToolBlock): Generator<StreamChunk> {
    block.announced = true
    this.announced.push(block)
    yield { type: 'block-start', index: block.index, blockType: 'tool-call' }
    yield { type: 'tool-call-delta', index: block.index, id: ToolCallId(block.callId!), name: block.name!, argumentsDelta: block.text }
  }

  *push(call: Record<string, unknown>, nextIndex: () => number): Generator<StreamChunk> {
    if (this.ambiguous) return
    const block = this.identify(call, nextIndex)
    const fn = call.function as Record<string, unknown> | undefined
    const name = typeof fn?.name === 'string' && hasUsableToolName(fn.name) ? fn.name : undefined
    if (!block || (name && block.name && name !== block.name)
      || (fn?.arguments != null && typeof fn.arguments !== 'string')) {
      this.ambiguous = true
      return
    }
    if (name) block.name = name
    const piece = typeof fn?.arguments === 'string' ? fn.arguments : ''
    const previous = block.pending?.cumulative ?? block.text
    if (piece !== previous && piece.trimStart().startsWith('{') && parseCompleteJsonObject(piece)
      && parseCompleteJsonObject(previous)) {
      // 同一调用带有两份不相同的完整实参，不能拼成两个调用或挑选其中一个执行。
      this.ambiguous = true
      return
    }
    const delta = appendTraeArguments(block, piece)
    if (!block.callId || !block.name) return
    if (!block.announced) yield* this.start(block)
    else if (delta) yield {
      type: 'tool-call-delta', index: block.index, id: ToolCallId(block.callId), name: block.name, argumentsDelta: delta,
    }
  }

  *flush(complete: boolean): Generator<StreamChunk> {
    for (const block of this.blocks) {
      if (!block.name) continue
      if (!block.callId) {
        const generated = 'call_' + (block.wireIndex ?? block.index)
        if (this.byId.has(generated)) { this.ambiguous = true; return }
        this.byId.set(generated, block)
        block.callId = generated
      }
      if (complete && !block.text && !block.pending) {
        block.text = '{}'
        if (block.announced) yield {
          type: 'tool-call-delta', index: block.index, id: ToolCallId(block.callId), name: block.name, argumentsDelta: block.text,
        }
      }
      if (block.pending) {
        const { raw, cumulative } = block.pending
        const final = complete && !parseCompleteJsonObject(raw) && parseCompleteJsonObject(cumulative) ? cumulative : raw
        const delta = final.slice(block.text.length)
        block.text = final
        if (block.announced && delta) yield {
          type: 'tool-call-delta', index: block.index, id: ToolCallId(block.callId), name: block.name, argumentsDelta: delta,
        }
      }
      if (!block.announced) yield* this.start(block)
    }
  }
}

/** 同一轮的用量事件是累计快照。缺项、回退和零值不能清掉已报告的消耗。 */
class TraeUsageFact {
  private promptTokens = 0
  private confirmedHits = 0
  private readonly pendingHits = new Set<number>()
  outputTokens = 0
  reasoningTokens?: number

  add(row: Record<string, unknown>, cacheReads: readonly number[]): void {
    this.promptTokens = Math.max(this.promptTokens, Number(row.prompt_tokens ?? 0))
    this.outputTokens = Math.max(this.outputTokens, Number(row.completion_tokens ?? 0))
    this.reasoningTokens = Math.max(this.reasoningTokens ?? 0, Number(row.reasoning_tokens ?? 0)) || undefined
    for (const n of cacheReads) {
      if (n <= this.promptTokens) this.confirmedHits = Math.max(this.confirmedHits, n)
      else this.pendingHits.add(n)
    }
  }

  // 缓存先到时只知道输入下界，不能拿它限制下一帧。结算时用最终总量
  // 验证这些读数。例如命中 10、30 后才报总量 20，仍应保留命中 10。
  get cacheReadTokens(): number {
    let hits = this.confirmedHits
    for (const n of this.pendingHits) {
      if (!this.promptTokens || n <= this.promptTokens) hits = Math.max(hits, n)
    }
    return hits
  }

  get inputTokens(): number { return this.promptTokens || this.cacheReadTokens }
}

function hasTraeUsage(usage: TraeUsageFact | undefined): boolean {
  return !!usage && (usage.inputTokens > 0 || usage.outputTokens > 0 || (usage.reasoningTokens ?? 0) > 0)
}

// 单次物理调用的临时快照。取消信号可能先关闭宿主的输出通道，
// 此时宿主仍可在原有的结算点读取已经核实的计数。快照本身不入账。
const TRAE_USAGE_SNAPSHOT = Symbol.for('ofm.trae.usage-snapshot')
function updateUsageSnapshot(options: GenerateOptions, fact: TraeUsageFact): void {
  const sink = (options as GenerateOptions & { [TRAE_USAGE_SNAPSHOT]?: (usage: unknown) => void })[TRAE_USAGE_SNAPSHOT]
  if (!sink || !hasTraeUsage(fact)) return
  const chunk = usageWithCacheRead(fact, fact.cacheReadTokens)
  if (chunk.type === 'usage') sink(chunk.usage)
}

// 取消时保留标准 AbortError 名称，也让宿主准确识别终止原因。
function checkTraeCancellation(signal?: AbortSignal): void {
  if (!signal?.aborted) return
  const reason = signal.reason
  const error = new LlmError('trae: 请求已取消', 'ABORTED', reason instanceof Error ? { cause: reason } : {})
  error.name = 'AbortError'
  throw error
}

/** 非 2xx 响应也可能是事件流。逐帧核对用量，读断时不能丢掉已经收到的字节。 */
async function readTraeRefusal(response: Response, options: GenerateOptions) {
  const usage = new TraeUsageFact()
  let committed = false
  let interrupted = false
  let text = ''
  const observe = (raw: Record<string, unknown>) => observeTraePayload(raw, false, (row, hits) => {
    if (Number(row.total_tokens) > 0) committed = true
    usage.add(row, hits)
    updateUsageSnapshot(options, usage)
  }, () => { committed = true })
  const reader = response.body?.getReader()
  if (reader) {
    const decoder = new TextDecoder()
    let tail = ''
    const frame = (part: string) => {
      const data = part.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith('data:'))
        .map(line => line.slice(5)).join('')
      const row = parseCompleteJsonObject(data)
      if (row) observe(row)
    }
    try {
      for (;;) {
        const result = await readWithIdleTimeout(reader, resolveChunkTimeoutMs(), 'trae', options.signal)
        const chunk = result.done ? decoder.decode() : decoder.decode(result.value, { stream: true })
        text += chunk
        if (text.trimStart().startsWith('{')) {
          if (chunk.trimEnd().endsWith('}')) {
            const raw = parseCompleteJsonObject(text)
            if (raw) observe(raw)
          }
        } else {
          const parts = (tail + chunk).split(/\r?\n[ \t]*\r?\n/)
          tail = parts.pop() ?? ''
          for (const part of parts) frame(part)
        }
        if (result.done) break
        if (text.length > 1_048_576) { interrupted = true; break }
      }
    } catch {
      interrupted = true
    } finally {
      if (tail) frame(tail)
      await reader.cancel().catch(() => {})
      reader.releaseLock()
    }
  }
  return { text, usage, committed, interrupted }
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
 * 把宿主给的会话 ID 按「账号 uid + 会话 ID」派生成标准 RFC-4122 UUID（v5 形状）。
 *
 * 将宿主会话映射为账号内稳定的 UUID，避免换号时沿用上一个账号的会话。
 * 4011 可能还有其他原因，不能根据会话格式直接判定。
 */
export function traeConversationId(
  credential: Partial<Pick<TraeCredential, 'uid' | 'machine_id' | 'device_id'>>,
  sessionId: string | undefined,
): string | undefined {
  const sid = typeof sessionId === 'string' ? sessionId.trim() : ''
  if (sid.length === 0) return undefined
  const identity = traeChatIdentitySeed(credential)
  const seed = credential.uid?.trim() ? `${identity}:${sid}` : JSON.stringify([identity, sid])
  const hex = createHash('sha256').update(`trae-conversation:${seed}`, 'utf8').digest('hex').slice(0, 32).split('')
  hex[12] = '5'
  hex[16] = ((Number.parseInt(hex[16]!, 16) & 3) | 8).toString(16)
  const s = hex.join('')
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20, 32)}`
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
  private usingFallback = true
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
  private readonly limits: TraeLimitTracker
  private readonly activeBillingSessions = new Map<string, number>()
  // 适配器随宿主 profile 注册；不跨实例、profile 或账号记录共享历史、任务和计费轮换。
  private readonly v3Until = new Map<string, { until: number }>()
  private readonly agentHistory = new AgentV3History()

  /**
   * agent-v3 任务通道开关。每次发送时读取产品配置（挂载时可绑定到渠道偏好），
   * 因此界面上的开关保存后对下一次请求立即生效。
   */
  private get allowsV3(): boolean {
    const env = process.env.DSH_TRAE_AGENT_V3
    return env === undefined ? (this.product.agentV3Fallback ?? this.product.agentV3 !== false) : isTruthyFlag(env)
  }

  private rememberV3(key: string, until: number): void {
    const now = Date.now()
    if (until <= now) return
    for (const [id, record] of this.v3Until) if (record.until <= now) this.v3Until.delete(id)
    this.v3Until.delete(key)
    if (this.v3Until.size >= 256) this.v3Until.delete(this.v3Until.keys().next().value!)
    this.v3Until.set(key, { until })
  }

  private get agentV3Enabled(): boolean {
    return this.product.agentV3 === true
  }

  /**
   * 原生 agent-v5 通道开关。每次发送时读取产品配置，界面开关保存后立即生效。
   */
  private get agentV5Enabled(): boolean {
    return this.product.agentV5 === true
  }

  /** agent-v3 历史快照增量续接开关（实验性，默认关闭）。 */
  private get agentIncrementalEnabled(): boolean {
    return this.product.agentIncremental === true
  }

  constructor(private readonly options: TraeAdapterOptions) {
    super()
    this.product = options.product ?? TRAE
    this.limits = options.limitTracker ?? new TraeLimitTracker()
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

  /** 显式刷新同时绕过适配器与账号服务的目录缓存。 */
  refreshCatalog(): Promise<boolean> { return this.ensureRemoteModels(true) }

  private async ensureRemoteModels(force = false): Promise<boolean> {
    const fetchRemote = this.options.fetchRemoteModels
    if (fetchRemote === undefined) return false
    if (!force && this.remoteModels !== undefined) {
      if (this.options.isCatalogCurrent?.(this.remoteModels) !== false) return !this.usingFallback
      // 上一组账号的失败冷却不能阻止新启用账号加载自己的目录。
      this.catalogGate.reset()
    }
    // 闸门：并发去重 + 失败/空结果冷却（依据见 src/remote-catalog-gate.ts）。
    // Trae 的目录超时上限 30s（src/trae.ts:68），失败不冷却会被 buildModelCatalog
    // 放大成「每模型一次」。
    return this.catalogGate.run(async () => {
      const models = await fetchRemote(force)
      if (this.options.isCatalogCurrent?.(models) === false) {
        // 请求期间可能更换账号。迟到的目录既不能覆盖新登录，也不能恢复备用模型。
        this.remoteModels = []
        this.remoteMeta = new Map()
        this.usingFallback = false
        return false
      }
      const fresh = this.options.freshCatalog?.(models) ?? models.length > 0
      if (models.length === 0 && !this.options.freshCatalog) return false
      this.usingFallback = !fresh && models.length === 0 && !this.options.hasCatalogSnapshot?.(models)
      this.remoteMeta = new Map(models.map((model) => [model.id, model]))
      this.remoteModels = models
      return fresh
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
  private routeFor(model: string, enabled = this.product.maxMode, uid?: string, accountId?: string) {
    const accountMeta = (uid || accountId) ? this.options.modelForAccount?.(uid ?? '', model, accountId) : undefined
    // 展示可比较所有账号。实际发送时，只要有可信的目录，就必须命中当前账号的条目。
    if ((uid || accountId) && this.options.hasCatalogSnapshot && !this.usingFallback
      && (!accountMeta || isTraePlanRestricted(accountMeta))) {
      throw new LlmError('trae: 当前账号的目录中没有可用的该模型，请刷新模型列表或更换模型。', 'INVALID_REQUEST')
    }
    const dev = accountMeta ?? this.remoteMeta.get(model)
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
      .filter((model) => model.isHidden !== true && isTraeModelCallable(model))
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
    const source = this.usingFallback || this.remoteModels === undefined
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
    if (!await providerCatalogVisible(this.options.accountPool, this.product.id)) {
      // RPC 还会查询 listAllModels，最后一个账号移除后不能再读出旧目录。
      this.remoteMeta = new Map()
      this.remoteModels = undefined
      this.usingFallback = true
      this.catalogGate.reset()
      return []
    }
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

  canonicalModelId(model: string): string {
    return traeSessionModel(model, this.product.channels)?.model ?? model
  }

  async resolveModel(provider: string, model: string, _signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    await this.ensureRemoteModels()
    const canonical = this.canonicalModelId(model)
    const route = this.routeFor(canonical)
    const remoteName = this.remoteMeta.get(canonical)?.name
    const resolved: LlmResolvedModelInfo = {
      provider,
      id: model,
      name: remoteName ?? this.fallbackIndex.get(canonical)?.name ?? canonical,
      // ⚠️ 与 listModels 同源：必须逐模型判定，否则准入闸门仍会拦下图。
      inputModalities: this.inputModalitiesFor(route.meta),
    }
    if (route.contextWindow !== undefined) resolved.context = { contextWindow: route.contextWindow }
    const maxTokens = this.maxOutputTokensFor(canonical, route)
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
    const shared = id.startsWith('forward:') || id.startsWith('standalone:')
    const active = this.activeBillingSessions.get(id) ?? 0
    const singleTurn = shared || active > 0
    const sessionId = singleTurn ? randomUUID() : id
    const lease = shared ? undefined : this.agentHistory.open(id, active > 0)
    this.activeBillingSessions.set(id, active + 1)
    try {
      yield* this.streamTurn(options, { sessionId, singleTurn }, lease)
    } finally {
      const remaining = this.activeBillingSessions.get(id)! - 1
      if (remaining) this.activeBillingSessions.set(id, remaining)
      else this.activeBillingSessions.delete(id)
    }
  }

  private async *streamTurn(
    options: GenerateOptions,
    billing?: Pick<TraeBillingContext, 'sessionId' | 'singleTurn'>,
    lease?: AgentV3Lease,
  ): AsyncIterable<StreamChunk> {
    // 0. 确保远端目录已加载 —— 发送时要用它决定该模型走哪个通道
    //    （`channelFor`）。`prepareCall` 通常已通过 `resolveModel` 触发过，
    //    这里只作兜底（已加载时是空操作）。
    const initialProfile = this.options.historyProfile?.()
    const { signal } = options
    // 直连适配器无需取目录或选号，已有有效登录时由 fetch 接收原始取消信号。
    // 账号池和远端目录则必须在第一次异步操作前停止。
    const cancelledAtEntry = signal?.aborted
    if (this.options.accountPool || this.options.fetchRemoteModels) {
      signal?.throwIfAborted()
      await this.ensureRemoteModels()
      signal?.throwIfAborted()
    }
    const legacy = traeSessionModel(options.model, this.product.channels)
    if (legacy) {
      const meta = this.remoteMeta.get(legacy.model) ?? this.fallbackIndex.get(legacy.model)
      if (this.options.accountPool?.disabledModelsFor?.(this.product.id)?.has(legacy.model)
        || deadModelIdsFor(this.product.id).has(legacy.model) || isTraePlanRestricted(meta)
        || (meta && (!isTraeModelCallable(meta) || meta.isHidden))) {
        throw new LlmError('trae: 会话中的模型已停用或不可用，请重新选择', 'INVALID_REQUEST')
      }
      options = { ...options, model: legacy.model }
    }

    // 1. 获取凭据（过期则先静默续期）
    //
    // ⚠️ **必须传 `options.model`**：这是选号主路径，`resolveCredential` 会把
    // 它透传给 `getAvailableAccount` 的 `modelId` 过滤限流账号。传空串等于
    // 不按模型过滤，限流标记被忽略（用户报障「没有切换」的根因之一）。
    let credential = await this.options.resolveCredential(options.model)
    if (!cancelledAtEntry) signal?.throwIfAborted()
    if (credential === undefined || isTraeExpired(credential)) {
      signal?.throwIfAborted()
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
        signal?.throwIfAborted()
        await this.options.refresh(expiredAccountId || undefined, undefined, undefined, signal)
      } catch (error) {
        signal?.throwIfAborted()
        if (credential === undefined && !options.signal?.aborted) {
          this.options.throwIfAllAccountsRateLimited?.(options.model)
        }
        throw error
      }
      // ⚠️ 传 `options.model`：选号必须按**本轮的模型**过滤限流账号，
      // 否则刚标记的限流账号会被再次选中（见 options 类型处的说明）。
      signal?.throwIfAborted()
      credential = await this.options.resolveCredential(options.model)
      signal?.throwIfAborted()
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
      const route = this.routeFor(options.model, maxEnabled, active.uid ?? '', currentAccountId)
      if (imageRefs.size > 0 && !this.inputModalitiesFor(route.meta).includes('image')) {
        throw new LlmError(
          `trae: model "${options.model}" does not accept image input.`,
          'UNSUPPORTED_CONTENT',
        )
      }
      return route
    }
    if (imageRefs.size > 0) {
      signal?.throwIfAborted()
      routeForAccount(credential)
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
        signal?.throwIfAborted()
        // 先发缩放版本，拿不到再发原图（#1055）。
        const projected = await projectRequestImage(ref, {
          readImageRequest: this.options.readImageRequest,
          pixelBudget: this.product.imagePixelBudget,
          maxBytes: this.product.imageMaxBytes,
        })
        signal?.throwIfAborted()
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
    //
    // `currentResults` collects the tool results the agent produced during this
    // turn. The legacy SOLO route reports them inline, but agent-v3 reports
    // them through a separate commit endpoint, so the array is what the
    // agent-v3 transport reads the turn's tool history from.
    //
    // 默认通道也可能在序列化后切换到 v3，必须提前收集本轮结果。
    const currentResults: TraeToolResult[] = []
    const wireMessages = serializeTraeMessages(options.messages, imageUrls, currentResults)

    // The legacy SOLO and v5 routes can be refused outright with
    // `access_rejected [U002]`. agent-v3 posts to a different endpoint that
    // has its own admission check, so it still serves the turn when the
    // legacy route no longer does. Once the refusal is seen, the rest of the
    // turn goes through agent-v3 instead of the route that just refused it.
    let legacyRefusal: TraeAccessRejected | undefined
    let delivered = false
    let fallbackUsed = false
    const initialAccountId = currentAccountId
    const baseModel = agentModel(options.model, initialAccountId)
    let holdKey!: string
    let sticky: { until: number } | undefined
    const clearSticky = () => {
      if (sticky && this.v3Until.get(holdKey) === sticky) this.v3Until.delete(holdKey)
    }
    const checkTaskLength = (code?: number) => {
      if (code === 4011 && (dispatched.promptLength ?? 0) > V3_PROMPT_SEEN) {
        throw new LlmError('trae: context length exceeded，当前对话过长，请压缩后重试。', 'CONTEXT_LENGTH', { status: 400 })
      }
    }
    const armFallback = (error: TraeAccessRejected, fromV5 = false) => {
      if (delivered) throw new LlmError(error.message, 'STREAM_CUT')
      checkTaskLength(4011)
      if (!error.exact || !this.allowsV3 || (!dispatched.legacy && !fromV5) || fallbackUsed || !personalTraeAccount(credential) || skipV5) throw legacyRefusal ?? error
      fallbackUsed = true
      legacyRefusal = error
    }

    // 沿用原有的重试条件。换号后重建该账号的请求体和通道头，附件只读一次。
    let dispatched!: TraeSendResult
    let sessionExhaustedRetried = false
    let skipV5 = false
    const sendFor = async (active: TraeCredential, first = false) => {
      if (!first || !cancelledAtEntry) signal?.throwIfAborted()
      const route = routeForAccount(active)
      if (legacyRefusal && !personalTraeAccount(active)) legacyRefusal = undefined
      holdKey = JSON.stringify([initialProfile, currentAccountId, active.uid])
      sticky = this.v3Until.get(holdKey)
      if (sticky && (!this.allowsV3 || sticky.until <= Date.now())) {
        clearSticky()
        sticky = undefined
      }
      if (sticky && !legacyRefusal && personalTraeAccount(active)) {
        try {
          const model = route.meta?.id ? agentModel(route.meta.id, initialAccountId) : baseModel
          const direct = await this.sendAgentV3(active, options, wireMessages, currentAccountId, billing?.sessionId, currentResults, lease, sessionExhaustedRetried, model)
          if (direct) {
            dispatched = direct
            return direct.response
          }
        } catch (error) {
          clearSticky()
          throw error
        }
      }
      sticky = undefined
      dispatched = await this.send(active, options, wireMessages, route, currentAccountId, baseModel, initialAccountId, billing?.sessionId,
        legacy?.channel, currentResults, lease, sessionExhaustedRetried, skipV5, legacyRefusal)
      return dispatched.response
    }
    // 401、限流等可能换号，必须从成功返回流的那个账号构造账单请求。
    const billingContextFor = (active: TraeCredential): TraeBillingContext | undefined => {
      if (!billing || !active.uid || !active.access_token || !dispatched.billingSessionId) return undefined
      return {
        ...billing,
        sessionId: dispatched.billingSessionId,
        base: this.product.agentHost,
        uid: active.uid,
        accessToken: active.access_token,
      }
    }

    // 4. 发送请求（401/403 时刷新一次凭据后重试）
    const triedAccounts = new Set<string>()
    if (currentAccountId.length > 0) triedAccounts.add(currentAccountId)
    const firstResponse = await sendFor(credential, true)
    let response = firstResponse
    let authRetried = false
    const renewRejected = async (rejected: TraeCredential, error: TraeSignInExpired) => {
      options.signal?.throwIfAborted()
      if (authRetried || !rejected.uid || !isTraeRefreshable(rejected)) throw error
      authRetried = true
      // 预检和续期都固定在收到拒绝的账号上，不能再次轮询选到其他账号。
      const pool = this.options.accountPool
      const activeRef = () => {
        const row = currentAccountId ? pool?.findAccount?.(currentAccountId) : undefined
        return row?.provider === this.product.id && row.enabled && row.refreshable !== false
          && (row.suspendedUntil ?? 0) <= Date.now() && (row.modelRateLimits?.[options.model] ?? 0) <= Date.now()
          ? row.credentialRef : undefined
      }
      const ref = activeRef()
      const legacyLogin = pool && !currentAccountId ? this.options.resolveDefaultCredential : undefined
      if (pool && !ref && !legacyLogin) throw error
      let renewed: TraeCredential | undefined
      try {
        if (legacyLogin) {
          const current = await legacyLogin()
          if (current?.uid !== rejected.uid || current.access_token !== rejected.access_token
            || current.refresh_token !== rejected.refresh_token) throw error
        }
        options.signal?.throwIfAborted()
        await this.options.refresh(currentAccountId || undefined, 'auth', rejected, signal)
        signal?.throwIfAborted()
        renewed = legacyLogin ? await legacyLogin()
          : pool ? await pool.resolveCredentialForAccount(currentAccountId) as TraeCredential | undefined
          : await this.options.resolveCredential(options.model)
      } catch {
        options.signal?.throwIfAborted()
        throw error
      }
      options.signal?.throwIfAborted()
      if (activeRef() !== ref || !renewed?.access_token || renewed.access_token === rejected.access_token
        || renewed.uid !== rejected.uid || isTraeExpired(renewed)) throw error
      return renewed
    }

    // 5. 单账号尝试状态机
    //
    // HTTP 非 2xx、流内首事件前的 4008/4011、空响应与账号轮换都在同一循环
    // 里处理。任何一个候选账号失败后，先记健康分类并持久化该账号的模型
    // 限流，再决定是重试当前账号还是换下一个账号；这样 HTTP 层换号后不会
    // 丢失流内错误重试，流内换号后也不会把 HTTP 错误响应当成 SSE 读取。
    //
    // 空响应只在首个上游事件之前重试一次；流内错误由 consumeSse 的
    // !gotAnyContent 把关，已吐出的内容永远不会被重放。
    let rotateBudget = TRAE_MAX_ROTATE - 1
    let emptyRetried = false
    const limitKey = () => currentAccountId || (credential?.uid ? 'legacy:' + credential.uid : '')
    const quota4008 = new Set<string>()
    const recordRefusal = async (kind: TraeErrorKind, fields: TraeErrorFields): Promise<TraeHold | undefined> => {
      options.signal?.throwIfAborted()
      noteKind(kind)
      if (!recordsTraeRateLimit(kind)) return undefined
      const hold = this.limits.refused(limitKey(), options.model, kind, response.headers)
      if (this.options.accountPool && currentAccountId) {
        if (kind === 'quota-exceeded' && traeBusinessCode(fields) === 4008) quota4008.add(currentAccountId)
        await this.options.accountPool.updateModelRateLimit(currentAccountId, options.model, hold.until)
        options.signal?.throwIfAborted()
      }
      return hold
    }
    const finalAdvice = (hold?: TraeHold) => {
      if (hold && currentAccountId) {
        const waitMs = this.options.throwIfAllAccountsRateLimited?.(options.model, hold.until,
          hold.kind === 'quota-exceeded' ? quota4008 : undefined)
        if (typeof waitMs === 'number') return { providerRetryAfterMs: waitMs }
      }
      return rateLimitAdvice(hold)
    }

    for (;;) {
      if (!response.ok) {
        clearSticky()
        const status = response.status
        if (status >= 300 && status < 400) {
          void response.body?.cancel().catch(() => {})
          throw new LlmError('trae: 拒绝上游重定向。', 'PERMISSION_DENIED', { status })
        }
        const { text, usage, committed, interrupted } = await readTraeRefusal(response, options)
        const measured = hasTraeUsage(usage)
        if (measured) yield usageWithCacheRead(usage, usage.cacheReadTokens)
        checkTraeCancellation(options.signal)
        if (interrupted) throw new LlmError('trae: 上游错误响应中途断开，无法确认是否消耗，已停止自动重试。', 'STREAM_CUT')
        if (measured || committed) {
          throw new LlmError('trae: 上游拒绝时已产生输出或用量，已停止自动重试。', 'STREAM_CUT')
        }
        throwIfModelQueued(text, response.headers)
        const fields = parseTraeErrorBody(text)
        const kind = classifyTraeFields(status, fields)
        if (kind === 'identity' && (status === 403 || status === 200)) checkTaskLength(fields.code)
        if (kind === 'session-dead' || (status === 403 && kind === 'client')) {
          if (fields.code === 1001) {
            credential = await renewRejected(credential, new TraeSignInExpired())
            response = await sendFor(credential)
            continue
          }
          if (response === firstResponse && !authRetried) {
            authRetried = true
            await this.options.refresh(currentAccountId || undefined, 'auth', undefined, signal)
            options.signal?.throwIfAborted()
            // 与主路径一致：按本模型选号（跳过正在限流的账号）。
            const refreshed = await this.options.resolveCredential(options.model)
            if (refreshed === undefined || refreshed.access_token.length === 0) {
              throw new LlmError('trae: credential expired and refresh failed', 'AUTH', { status: response.status })
            }
            credential = refreshed
            if (this.options.accountPool !== undefined) {
              currentAccountId = await this.options.accountPool.findAccountIdByCredential(this.product.id, credential.access_token).catch(() => '')
              if (currentAccountId.length > 0) triedAccounts.add(currentAccountId)
            }
            response = await sendFor(credential)
            continue
          }
        }
        if (fields.code === 4000105) {
          if (!sessionExhaustedRetried && dispatched.v3 && !dispatched.v3.task && billing) {
            sessionExhaustedRetried = true
            skipV5 = true
            response = await sendFor(credential)
            continue
          }
          throw new LlmError(`trae: ${errorDetail(text)}`, 'INVALID_REQUEST', { status: 400 })
        }
        if (kind === 'access-rejected') {
          armFallback(new TraeAccessRejected(`trae: ${errorDetail(text)}`, isTraeAccessRejected(fields)))
          response = await sendFor(credential)
          continue
        }

        const hold = await recordRefusal(kind, fields)

        if (this.options.accountPool && shouldRotateTraeAccount(kind)) {
          const next = rotateBudget > 0
            ? await this.options.accountPool.getAvailableAccount(this.product.id, options.model, triedAccounts)
            : null
          if (next && !triedAccounts.has(next.entry.id)) {
            rotateBudget -= 1
            triedAccounts.add(next.entry.id)
            credential = next.credential as TraeCredential
            currentAccountId = next.entry.id
            response = await sendFor(credential)
            continue
          }
          const advice = finalAdvice(hold)
          throw new LlmError(
            limitMessage(`trae: 模型 ${options.model} 暂不可用（${errorDetail(text)}）`, hold, advice.providerRetryAfterMs)
              + (kind === 'quota-exceeded' ? TRAE_QUOTA_ADVICE : ''),
            kind === 'quota-exceeded' ? 'QUOTA_EXCEEDED' : kind === 'identity' ? 'RATE_LIMIT' : httpErrorCode(status),
            { status, ...advice },
          )
        }

        if (kind === 'quota-exceeded') {
          throw new LlmError(
            `trae: 积分不足（${errorDetail(text)}）${TRAE_QUOTA_ADVICE}`,
            'QUOTA_EXCEEDED',
            { status },
          )
        }
        if (kind === 'hard-plan') {
          throw new LlmError(`trae: 当前套餐不含该模型（${errorDetail(text)}）`, 'PERMISSION_DENIED', { status })
        }
        const code = kind === 'identity' ? 'RATE_LIMIT' : kind === 'body-too-large' ? 'CONTEXT_LENGTH' : httpErrorCode(status)
        throw new LlmError(limitMessage(`trae: ${errorDetail(text)}`, hold), code, {
          status: kind === 'body-too-large' ? 413 : status, ...rateLimitAdvice(hold),
        })
      }

      try {
        for await (const chunk of this.consumeSse(response, options, billingContextFor(credential), dispatched.maxTokens)) {
          // 消费者也可能在两个分片之间取消。只允许结算已知用量，不再交付工具或成功结束。
          if (signal?.aborted && chunk.type !== 'usage') continue
          if (chunk.type === 'block-end') dispatched.v3?.block(chunk.block)
          if (chunk.type === 'finish') dispatched.v3?.accept(chunk.reason.kind)
          if (chunk.type === 'finish' && (chunk.reason.kind === 'stop' || chunk.reason.kind === 'tool-calls')) {
            // Replace the record on success without extending its original TTL.
            if (sticky && this.v3Until.get(holdKey) === sticky) this.rememberV3(holdKey, sticky.until)
            else if (legacyRefusal && dispatched.promptLength) this.rememberV3(holdKey, Date.now() + 3_600_000)
            this.limits.answered(limitKey(), options.model)
          }
          delivered = true
          yield chunk
          // 调用方处理完终止事件后再来读时，不能用迟到的取消改写已交付的结果。
          if (chunk.type === 'finish') return
        }
        checkTraeCancellation(signal)
        return
      } catch (error) {
        clearSticky()
        if (error instanceof AgentV5Refusal) {
          checkTraeCancellation(signal)
          if (error.action === 'agent-v3') {
            armFallback(new TraeAccessRejected(error.message), true)
            response = await sendFor(credential)
            continue
          }
          if (error.action === 'fallback' && !skipV5) {
            skipV5 = true
            response = await sendFor(credential)
            continue
          }
          const { kind, status } = error
          if (kind === 'body-too-large' && !error.committed) throw new LlmError(error.message, 'CONTEXT_LENGTH', { status: 413 })
          if (kind === 'access-rejected' || kind === 'hard-plan') {
            throw new LlmError(error.message, 'PERMISSION_DENIED', { status: 403 })
          }
          const expired = kind === 'session-dead'
            || (error.code === 1001 && (kind === 'none' || kind === 'client' || kind === 'server'))
          if (expired && !error.committed && dispatched.retryV5) {
            credential = await renewRejected(credential, new TraeSignInExpired())
            response = await dispatched.retryV5(credential)
            continue
          }
          // A continuation can be throttled after a paid first response.
          // Persist the hold even though that turn must not be replayed.
          if (error.retryAfter) response.headers.set('retry-after', error.retryAfter)
          const hold = !error.committed || status === 429 || kind === 'soft-rate'
            ? await recordRefusal(kind, { code: error.code }) : undefined
          if (error.committed) throw new LlmError(error.message, 'STREAM_CUT', { status, ...rateLimitAdvice(hold) })
          const code = kind === 'quota-exceeded' ? 'QUOTA_EXCEEDED'
            : kind === 'identity' || kind === 'soft-rate' ? 'RATE_LIMIT'
              : status === 401 || error.code === 1001 ? 'AUTH'
                : status === 403 ? 'PERMISSION_DENIED'
                  : status >= 500 ? 'SERVER' : 'INVALID_REQUEST'
          throw new LlmError(error.message, code, { status, ...rateLimitAdvice(hold) })
        }
        if (error instanceof TraeAccessRejected) {
          armFallback(error)
          response = await sendFor(credential)
          continue
        }
        if (error instanceof TraeSignInExpired) {
          credential = await renewRejected(credential, error)
          response = await sendFor(credential)
          continue
        }
        if (error instanceof TraeRotatableStreamError) {
          if (options.signal?.aborted) throw error
          if (error.kind === 'identity') checkTaskLength(error.fields.code)
          const hold = await recordRefusal(error.kind, error.fields)
          const next = rotateBudget > 0
            ? await this.options.accountPool?.getAvailableAccount(this.product.id, options.model, triedAccounts)
            : undefined
          if (!next || triedAccounts.has(next.entry.id)) {
            const advice = finalAdvice(hold)
            // 流内只有数字字段 4008 已附核对提示。双号均确认时补齐正文码的提示。
            const textQuota = error.kind === 'quota-exceeded' && error.fields.code !== 4008
              && quota4008.size === 2 && advice.providerRetryAfterMs !== undefined
            throw new LlmError(limitMessage(error.message + (textQuota ? TRAE_QUOTA_ADVICE : ''), hold, advice.providerRetryAfterMs),
              error.kind === 'quota-exceeded' ? 'QUOTA_EXCEEDED' : 'RATE_LIMIT', advice)
          }
          rotateBudget -= 1
          triedAccounts.add(next.entry.id)
          credential = next.credential as TraeCredential
          currentAccountId = next.entry.id
          response = await sendFor(credential)
          continue
        }

        if (error instanceof TraeAgentV3SessionExhausted) {
          if (options.signal?.aborted) throw error
          if (!sessionExhaustedRetried && dispatched.v3 && !dispatched.v3.task && billing) {
            sessionExhaustedRetried = true
            skipV5 = true
            response = await sendFor(credential)
            continue
          }
          throw error
        }
        if (!(error instanceof TraeEmptyStreamError) || emptyRetried || options.signal?.aborted) throw error
        emptyRetried = true
        noteKind('server')
        response = await sendFor(credential)
      }
    }
  }

  /** 发起一次 chat 请求；网络失败映射为可重试的 TRANSPORT 错误。 */
  private async send(
    credential: TraeCredential,
    options: GenerateOptions,
    wireMessages: ReturnType<typeof serializeTraeMessages>,
    route: ReturnType<TraeAdapter['routeFor']>,
    accountId: string,
    baseModel: string,
    initialAccountId: string,
    sessionId?: string,
    legacyChannel?: string,
    currentResults?: readonly TraeToolResult[],
    lease?: AgentV3Lease,
    retryV3 = false,
    skipV5 = false,
    legacyRefusal?: TraeAccessRejected,
  ): Promise<TraeSendResult> {
    // 换号后仍走 v3，使用新账号重建身份和会话，不再探测远程或旧通道。
    if (legacyRefusal) {
      if (!this.allowsV3 || !personalTraeAccount(credential)) throw legacyRefusal
      const sent = await this.sendAgentV3(credential, options, wireMessages, accountId, sessionId, currentResults ?? [], lease, retryV3, route.meta?.id ? agentModel(route.meta.id, initialAccountId) : baseModel)
      if (!sent) throw legacyRefusal
      return sent
    }
    // #1460：官方 3.4.38 Agent 的 remote chat-session 传输。默认关闭；
    // 只有显式 DSH_TRAE_REMOTE_SESSION=1 且本轮是无工具/无图片的纯文本时
    // 才启用，失败或不适用的请求原样回落到既有 llm_utils_chat/raw_chat。
    if (!skipV5 && !retryV3 && (currentResults === undefined || currentResults.length === 0)) {
      let remoteDispatched = false
      const remoteFetch: typeof fetch = (input, init) => {
        if (remoteDispatched) return this.fetchImpl(input, init)
        remoteDispatched = true
        return dispatchAttempt(() => {
          const dispatched = (options as GenerateOptions & { [TRAE_DISPATCH_ACCOUNT]?: { id: string } })[TRAE_DISPATCH_ACCOUNT]
          if (dispatched) dispatched.id = accountId
          if (accountId) reportLedgerAccount(this.product.id, accountId)
          return this.fetchImpl(input, init)
        }, accountId)
      }
      const remote = await sendTraeRemoteSession(credential, {
        model: route.meta?.id ?? options.model,
        configName: route.meta?.id,
        messages: wireMessages,
        system: options.system,
        tools: options.tools,
        signal: options.signal,
        fetchImpl: remoteFetch,
        logger: this.options.logger,
      })
      if (remote !== undefined) return { response: remote, maxTokens: 0 }
    }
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
    const selectedChannel = route.meta?.function || legacyChannel
    if (currentResults && (!selectedChannel || selectedChannel === 'solo_agent')) {
      if (this.agentV5Enabled && !skipV5) {
        const sent = await this.sendAgentV5(credential, options, wireMessages, accountId, baseModel)
        if (sent !== undefined) return sent
      }
      if (this.agentV3Enabled && this.allowsV3 && personalTraeAccount(credential)) {
        const sent = await this.sendAgentV3(credential, options, wireMessages, accountId, sessionId, currentResults, lease, retryV3, baseModel)
        if (sent !== undefined) return sent
      }
    }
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
    const channel = selectedChannel || this.channelFor(route.meta)
    const bodyObj = transformToSOLOBody(openaiBody, undefined, channel)

    // 旧缓存或缺档时在首次发送前选择兼容端点，不能猜模型名或失败后重放。
    //
    // #1426：是否走 RAW（llm_raw_chat）取决于**通道是不是 IDE 原生对话通道**，
    // 不能只看「有没有 __dev 明细」。3.2.6 的判据 `rawModel ? channel` 把
    // `code_review_summary` 这类 SOLO 专用 function 也推到 RAW —— RAW 不回缓存
    // 计数，同账号 SOLO 83% 命中时 RAW 恒 0。code_review_summary 等 SOLO 工具
    // 通道走 llm_utils_chat；solo_* 与 chat_v3/builder_v3/git_ai/code_reviewer/
    // multimodal/system_diagnosis 是 IDE 原生通道，保留 RAW（#1357/#1400）。
    // 通道选择与 model_name/config_source 请求体改写必须同源，否则 SOLO 会收到
    // model_name=...__dev 而 404。
    const useRawChat = !!rawModel && traeUsesRawChat(channel)
    const rawChannel = useRawChat ? channel : undefined
    const upstreamSessionId = sessionId ? traeConversationId(credential, sessionId) : undefined
    if (useRawChat) {
      bodyObj.model_name = rawModel
      bodyObj.config_source = 1
      if (upstreamSessionId) bodyObj.conversation_id = upstreamSessionId
    }
    if (upstreamSessionId) bodyObj.session_id = upstreamSessionId
    // #1055 用实际 SOLO JSON 的字节限额。文本历史仍由宿主压缩，出站这里只卸载图片。
    const body = serializeTraeRequestBody(bodyObj, options.purpose, this.options.logger)
    if (!options.signal?.aborted) this.sendCount += 1
    const path = rawChannel ? TRAE_RAW_CHAT_PATH : TRAE_CHAT_PATH
    const headers = new Headers(rawChannel
      ? traeRawChatHeaders(credential, this.product, rawChannel, this.machineIdGeneration())
      : traeSOLOHeaders(credential, this.product, true, this.machineIdGeneration()))
    try {
      const response = await dispatchAttempt(() => {
        const dispatched = (options as GenerateOptions & { [TRAE_DISPATCH_ACCOUNT]?: { id: string } })[TRAE_DISPATCH_ACCOUNT]
        if (dispatched || accountId) options.signal?.throwIfAborted()
        if (dispatched) dispatched.id = accountId
        if (accountId) reportLedgerAccount(this.product.id, accountId)
        return this.fetchImpl(`${this.product.agentHost}${path}`, { method: 'POST', headers, body, signal: options.signal, redirect: 'manual' })
      }, accountId)
      return { legacy: true, response, maxTokens, billingSessionId: upstreamSessionId }
    } catch (error) {
      if (options.signal?.aborted) throw error
      if (isTransportError(error)) {
        throw new LlmError(`trae: transport error: ${errorMessage(error)}`, 'TRANSPORT', { cause: error as Error })
      }
      throw error
    }
  }

  /**
   * 原生 agent-v5 通道：把完整对话（含工具结果）扁平化后发给
   * `/api/agent/v5/generate`，返回已翻译为 SOLO SSE 的 Response；
   * 仅缺失必要身份时跳过。发出请求后的回退由 AgentV5Refusal 统一裁决。
   */
  private async sendAgentV5(
    credential: TraeCredential,
    options: GenerateOptions,
    wireMessages: ReturnType<typeof serializeTraeMessages>,
    accountId: string,
    baseModel: string,
  ): Promise<TraeSendResult | undefined> {
    const uid = typeof credential.uid === 'string' ? credential.uid.trim() : ''
    if (uid === '' || credential.access_token.length === 0) return undefined

    const identity: AgentV3Identity = {
      userId: uid,
      deviceId: traeChatDeviceId(credential),
      machineId: traeChatMachineId(credential),
      accessToken: credential.access_token,
    }
    const hints = {
      deviceCpu: this.product.deviceCpu,
      deviceBrand: this.product.deviceBrand,
      deviceType: this.product.deviceType,
      osVersion: this.product.osVersion,
    }
    const trackedFetch: typeof fetch = (input, init) => dispatchAttempt(() => {
      options.signal?.throwIfAborted()
      const dispatched = (options as GenerateOptions & { [TRAE_DISPATCH_ACCOUNT]?: { id: string } })[TRAE_DISPATCH_ACCOUNT]
      if (dispatched) dispatched.id = accountId
      if (accountId) reportLedgerAccount(this.product.id, accountId)
      return this.fetchImpl(input, { ...init, redirect: 'manual', signal: init?.signal ?? options.signal })
    }, accountId)

    try {
      const imageIds: string[] = []
      try {
        const lastMessage = wireMessages.at(-1)
        for (const image of collectAgentV3Images(lastMessage?.role === 'user' ? lastMessage.content : undefined)) {
          imageIds.push(await uploadAgentV3Image(trackedFetch, this.product.agentHost, identity, hints, image.data, image.mime))
        }
      } catch (error) {
        options.signal?.throwIfAborted()
        throw new LlmError('trae: agent-v5 image upload failed', 'UNSUPPORTED_CONTENT')
      }
      // Keep the original route, account and uploaded images across the one
      // permitted credential renewal. Only the login token changes.
      const budget = { dispatches: 0, reduced: false }
      const send = (active: TraeCredential) => runAgentV5({
        stopFetch: (input, init) => this.fetchImpl(input, init),
        origin: this.product.agentHost,
        identity: { ...identity, accessToken: active.access_token },
        hints,
        fetchImpl: trackedFetch,
        model: baseModel,
        messages: wireMessages,
        ...(options.system === undefined ? {} : { system: options.system }),
        ...(options.tools === undefined ? {} : { tools: options.tools }),
        ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: options.reasoningEffort }),
        imageIds,
        ...(options.signal === undefined ? {} : { signal: options.signal }),
      }, budget)
      return { response: await send(credential), maxTokens: 0, retryV5: send }
    } catch (error) {
      if (options.signal?.aborted) throw error
      if (isTransportError(error)) {
        throw new LlmError(`trae: transport error: ${errorMessage(error)}`, 'TRANSPORT', { cause: error as Error })
      }
      throw error
    }
  }

  /**
   * agent-v3 task transport (off by default; `DSH_TRAE_AGENT_V3=1` enables it).
   *
   * Returns `undefined` when the path does not apply (switch off, a model
   * outside the `solo_agent` roster) so
   * the caller falls back to the existing `llm_utils_chat` route unchanged.
   */
  private async sendAgentV3(
    credential: TraeCredential,
    options: GenerateOptions,
    wireMessages: ReturnType<typeof serializeTraeMessages>,
    accountId: string,
    sessionId: string | undefined,
    toolResults: readonly TraeToolResult[],
    lease: AgentV3Lease,
    retry: boolean,
    model: string,
  ): Promise<TraeSendResult | undefined> {
    const uid = typeof credential.uid === 'string' ? credential.uid.trim() : ''
    if (uid === '' || credential.access_token.length === 0) return undefined

    const identity: AgentV3Identity = {
      userId: uid,
      deviceId: traeChatDeviceId(credential),
      machineId: traeChatMachineId(credential),
      accessToken: credential.access_token,
    }
    const hints = {
      deviceCpu: this.product.deviceCpu,
      deviceBrand: this.product.deviceBrand,
      deviceType: this.product.deviceType,
      osVersion: this.product.osVersion,
    }
    const upstreamSessionId = traeConversationId(credential, sessionId)
    const account = this.options.accountPool && !accountId ? ''
      : createHash('sha256').update(JSON.stringify([
        this.product.id, this.product.agentHost, this.options.historyProfile?.(), accountId,
        this.options.accountPool?.findAccount?.(accountId)?.credentialRef ?? this.options.credentialRef, uid,
      ])).digest('hex')
    const pureText = options.messages.length === wireMessages.length
      && options.messages.every(m => ['system', 'developer', 'assistant', 'user'].includes(m.role)
        && (typeof m.content === 'string' || (Array.isArray(m.content) && m.content.every(b => b.type === 'text'))))
      && wireMessages.every(m => typeof m.content === 'string' && !m.tool_calls)
      && wireMessages.at(-1)?.role === 'user'
    const plan = planAgentV3Turn({
      lease, account, baseSession: upstreamSessionId, baseConversation: agentV3ConversationId(upstreamSessionId),
      incremental: this.agentIncrementalEnabled, messages: wireMessages, pureText,
      semantics: JSON.stringify([options.system, model, options.tools, options.toolHistory, options.reasoningEffort]),
      toolResults, retry,
      warn: message => this.options.logger?.warn?.(message),
    })
    const { conversationId } = plan
    const toolSpecs = buildAgentV3ToolSpecs(options.tools)
    const knownTools = new Set(toolSpecs.known)
    const trackedFetch: typeof fetch = (input, init) => dispatchAttempt(() => {
      options.signal?.throwIfAborted()
      const dispatched = (options as GenerateOptions & { [TRAE_DISPATCH_ACCOUNT]?: { id: string } })[TRAE_DISPATCH_ACCOUNT]
      if (dispatched) dispatched.id = accountId
      if (accountId) reportLedgerAccount(this.product.id, accountId)
      return this.fetchImpl(input, { ...init, redirect: 'manual', signal: init?.signal ?? options.signal })
    }, accountId)

    try {
      // Phase 2: a conversation carrying tool results commits them against the
      // task the previous turn created.
      const context = plan.task
      const result = (response: Response): TraeSendResult => ({
        response: response.ok
          ? translateAgentV3Response(response, { ...plan.translate, knownTools, taskContext: context })
          : response,
        maxTokens: 0, billingSessionId: plan.sessionId, v3: plan,
      })
      if (toolResults.length > 0 && context !== undefined) {
        const pending = new Set(context.pendingToolCallIds)
        const chosen = toolResults.filter(result => pending.has(result.toolCallId))
        if (chosen.length > 0) {
          // Tool-result images (`read_image` 等): agent-v3 的 commit 按「每条结果」
          // 携带图片（`images: [{url, media_type}]`，`url` 为上传后的资源 id），
          // 只回传文本的话模型会答「看不到图片内容」。
          const results: Array<Record<string, unknown>> = []
          for (const result of chosen) {
            const images: Array<{ url: string; media_type: string }> = []
            for (const { data, mime } of collectAgentV3Images(result.parts)) {
              try {
                const imageId = await uploadAgentV3Image(trackedFetch, this.product.agentHost, identity, hints, data, mime)
                images.push({ url: imageId, media_type: mime })
              } catch (error) {
                options.signal?.throwIfAborted()
                throw new LlmError('trae: agent-v3 tool-result image upload failed', 'UNSUPPORTED_CONTENT')
              }
            }
            results.push({
              toolcall_id: result.toolCallId,
              toolcall_name: context.toolNames[result.toolCallId] ?? 'tool',
              toolcall_resp: result.content,
              toolcall_status: result.isError ? 'error' : 'success',
              is_truncated: false,
              ...images.length > 0 ? { images } : {},
            })
          }
          const response = await commitAgentV3ToolCallResult(trackedFetch, this.product.agentHost, identity, hints, {
            conversationId: context.conversationId || conversationId,
            taskId: context.taskId,
            ...(context.agentRunId === undefined ? {} : { agentRunId: context.agentRunId }),
            results,
          })
          return result(response)
        }
      }

      const imageIds: string[] = []
      try {
        const lastMessage = wireMessages.at(-1)
        for (const image of collectAgentV3Images(lastMessage?.role === 'user' ? lastMessage.content : undefined)) {
          imageIds.push(await uploadAgentV3Image(trackedFetch, this.product.agentHost, identity, hints, image.data, image.mime))
        }
      } catch (error) {
        options.signal?.throwIfAborted()
        throw new LlmError('trae: agent-v3 image upload failed', 'UNSUPPORTED_CONTENT')
      }
      const body = buildAgentV3Body(plan.messages, model, {
        identity, conversationId, sessionId: plan.sessionId, historyIds: plan.historyIds, imageIds, toolSpecs,
        ...(options.system === undefined || plan.historyIds.length ? {} : { system: options.system }),
        ...(options.reasoningEffort === undefined ? {} : { reasoningEffort: String(options.reasoningEffort) }),
      })
      const sent = result(await trackedFetch(`${this.product.agentHost}${TRAE_AGENT_V3_CREATE_PATH}`, {
        method: 'POST', redirect: 'manual', ...sealAgentV3Task(body, identity, hints),
      }))
      sent.promptLength = JSON.parse((body.render_context as { variables: string }).variables).input.length
      return sent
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
    sentBudget = 0,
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
    const tools = new TraeToolStream()
    const toolCalls = tools.blocks
    const toolOrder = tools.announced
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
    let totalReported = false
    const hasConsumption = () => totalReported || hasTraeUsage(usageFact)
    const collectUsage = (row: Record<string, unknown>, cacheReads: readonly number[]) => {
      // 单独的总数能证明请求已消耗，不能据此猜测输入和输出的比例。
      if (Number(row.total_tokens) > 0) totalReported = true
      if (row.prompt_tokens === undefined && row.completion_tokens === undefined
        && row.reasoning_tokens === undefined && cacheReads.length === 0) return
      usageFact ??= new TraeUsageFact()
      usageFact.add(row, cacheReads)
      updateUsageSnapshot(options, usageFact)
    }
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
    let pending: { refusal: TraeSSEEvent; isFirstUpstreamEvent: boolean } | { error: unknown } | undefined
    let mixedOutput = false
    let jsonResponse = false
    let refusalTimer: ReturnType<typeof setTimeout> | undefined
    let cancelling: Promise<void> | undefined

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
          if (error instanceof AgentV5Refusal || (error instanceof LlmError && error.code === 'TOOL_ARGUMENTS_INVALID')) {
            if (usageFact && hasTraeUsage(usageFact)) yield usageWithCacheRead(usageFact, usageFact.cacheReadTokens)
            checkTraeCancellation(options.signal)
            throw error
          }
          if (pending || gotAnyContent || hasConsumption()) {
            if (usageFact && hasTraeUsage(usageFact)) yield usageWithCacheRead(usageFact, usageFact.cacheReadTokens)
            checkTraeCancellation(options.signal)
            throw new LlmError('trae: 上游连接在输出后中断，请检查已收到的内容。', 'STREAM_CUT', { cause: error as Error })
          }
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
        // 上游有时直接给出 JSON 拒绝，甚至把 Content-Type 标成事件流。
        // 只识别流开头的对象，完整后走同一套用量、排队和错误处理。
        if (!sawAnyUpstreamEvent && !currentEvent && !currentData && buffer.trimStart().startsWith('{')) {
          const raw = buffer.trim()
          if (raw.length > 65_536) throw new LlmError('trae: 上游返回了过大的非流式响应', 'STREAM_CUT')
          if (!raw.endsWith('}') || !parseCompleteJsonObject(raw)) {
            if (!eofReached) continue
            throw new LlmError('trae: 未收到完整的上游响应', 'STREAM_CUT')
          }
          currentEvent = 'message'
          currentData = raw
          jsonResponse = true
          buffer = '\n'
        }
        let newline: number
        while ((newline = buffer.indexOf('\n')) !== -1) {
          const line = buffer.slice(0, newline)
          buffer = buffer.slice(newline + 1)

          // 空行 = 事件分隔符 → 解析累积的事件
          if (line.trim().length === 0) {
            if (currentEvent.length > 0 || currentData.trim().length > 0) {
              /**
               * `eofReached` 为真时，缓冲区里只可能剩下没有真实空行分隔的尾帧
               * （正常空行在前面的块循环里已经消费）。只有这种尾帧的 `done`
               * 需要额外要求 data 是完整 JSON 对象；真实分隔的裸 done 仍按
               * 原规则接受。
               */
              const isEofTail = eofReached
              const rawEvent = currentEvent || 'message'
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
              let ev: TraeSSEEvent | undefined
              let frameOutput = false
              try {
                ev = parseTraeSSELine(rawEvent, rawData, collectUsage, response.headers, () => {
                  gotAnyContent = frameOutput = true
                })
              } catch (error) {
                // 排队与错误帧后仍可能有用量。收完本轮再决定能否换号或续期。
                pending ??= { error }
                sawAnyUpstreamEvent = true
                continue
              }
              if (ev === undefined) continue
              if (frameOutput && (pending || ev.event === 'error')) mixedOutput = true
              if (pending) {
                if (ev.event === 'done') streamEnded = true
                continue
              }
              // 任何**可解析**的上游事件（含 metadata / timing_cost）都算
              // 「上游确实开工了」——此后绝不重放请求（见 sawAnyUpstreamEvent）。
              const isFirstUpstreamEvent = !sawAnyUpstreamEvent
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
                      for (const call of calls) yield* tools.push(call, () => nextIndex++)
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
                case 'error':
                  if (ev.errorCode !== undefined || ev.errorMessage !== undefined) pending = { refusal: ev, isFirstUpstreamEvent }
                  break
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
        if (pending && !streamEnded && refusalTimer === undefined) {
          // 完整 JSON 已经收齐。事件流的拒绝后可能跟随用量，也可能保持长连接。
          // 限定收尾时间，且必须等待异步取消完成才能开始下一次排队尝试。
          if (jsonResponse) break
          refusalTimer = setTimeout(() => {
            if (currentData.trim() || buffer.trim()) mixedOutput = true
            cancelling = reader.cancel().catch(() => {})
          }, Math.min(1000, Math.max(1, resolveChunkTimeoutMs() - 1)))
        }
      }
    } finally {
      if (refusalTimer !== undefined) clearTimeout(refusalTimer)
      await (cancelling ?? reader.cancel().catch(() => {}))
      reader.releaseLock()
    }

    if (pending || options.signal?.aborted) {
      // 拒绝/排队时的全零占位不是交付。提前发出会阻止排队，也会把下次用量锁到前一个账号。
      if (usageFact && hasTraeUsage(usageFact)) yield usageWithCacheRead(usageFact, usageFact.cacheReadTokens)
      checkTraeCancellation(options.signal)
    }
    if (pending) {
      if (mixedOutput) throw new LlmError('trae: 上游同时返回内容与拒绝，已停止重试。', 'STREAM_CUT')
      if ('error' in pending) {
        if (!gotAnyContent && !hasConsumption()) throw pending.error
        throw new LlmError('trae: 输出后收到异常事件，已停止重试。', 'STREAM_CUT', { cause: pending.error as Error })
      }
      const ev = pending.refusal
      const detail = ev.errorMessage ?? '上游拒绝了请求'
      const message = traeStreamErrorMessage(ev.errorCode, detail, options.model)
      const fields = { code: ev.errorCode, message: detail }
      const kind = classifyTraeFields(200, fields)
      if (!gotAnyContent && !hasConsumption() && (kind === 'quota-exceeded' || kind === 'identity' || kind === 'soft-rate')) {
        throw new TraeRotatableStreamError(message, kind, fields)
      }
      const status = traeEmbeddedClientStatus(detail)
      if (kind === 'body-too-large') throw new LlmError(message, 'CONTEXT_LENGTH', { status: 413 })
      if (ev.errorCode === 1001 && !gotAnyContent && !hasConsumption()) {
        throw new TraeSignInExpired()
      }
      if (hasConsumption() && !gotAnyContent) throw new LlmError(message, 'STREAM_CUT')
      if (Number(ev.errorCode) === 4000105) {
        // 零输出零用量：同账号换新 session_id 重发一次；已产出内容后不重放。
        if (!gotAnyContent && !hasConsumption()) throw new TraeAgentV3SessionExhausted(message)
        throw new LlmError(message, 'INVALID_REQUEST', { status: 400 })
      }
      if (kind === 'access-rejected') {
        if (!pending.isFirstUpstreamEvent || gotAnyContent || hasConsumption()) throw new LlmError(message, 'STREAM_CUT')
        throw new TraeAccessRejected(message, isTraeAccessRejected(fields))
      }
      if (kind === 'quota-exceeded') throw new LlmError(message, 'QUOTA_EXCEEDED')
      if (kind === 'hard-plan') throw new LlmError(message, 'PERMISSION_DENIED')
      if (kind === 'identity') throw new LlmError(message, 'STREAM_CUT')
      if (kind === 'soft-rate') throw new LlmError(message, 'STREAM_CUT', { status: 429 })
      if (status !== undefined) throw new LlmError(message, 'INVALID_REQUEST', { status })
      throw new LlmError(message, gotAnyContent ? 'STREAM_CUT' : 'SERVER')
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
      throw new TraeEmptyStreamError(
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
    if (!tools.ambiguous) yield* tools.flush(streamEnded && finishReason !== 'length')
    if (tools.ambiguous) {
      if (usageFact) yield usageWithCacheRead(usageFact, usageFact.cacheReadTokens)
      throw new LlmError('trae: 无法确认分片所属的工具调用，已停止处理。', 'STREAM_CUT')
    }
    for (const block of toolOrder) {
      const index = block.index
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
      let cacheRead = usageFact.cacheReadTokens
      if (billingContext && !sessionMismatch && streamEnded && !cacheRead && !options.signal?.aborted) {
        const delta = await this.billing.fetchDelta({
          ...billingContext, promptTokens: usageFact.inputTokens, signal: options.signal,
        })
        cacheRead = delta?.cacheReadTokens ?? 0
      }
      yield usageWithCacheRead(usageFact, cacheRead)
    }
    checkTraeCancellation(options.signal)
    if (hasConsumption() && blockCount === 0) {
      throw new LlmError('trae: 上游已报告用量但没有返回可用内容，已停止自动重试。', 'STREAM_CUT')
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
      yield { type: 'finish', ...sentBudget > 0 ? { traeRequestBudget: sentBudget } : {}, reason: { kind: 'error', failure: {
        code: 'TRAE_REASONING_ONLY',
        message: 'TRAE 已结束回复，但只返回了思考内容，没有正文或工具调用（可能是上游截断或思考预算已用完；可降低思考档位后重试，或换用其他模型）。',
      } } }
      return
    }
    // 只有供应商明确返回 length 才能交给宿主评估剩余预算。断流、工具残片和
    // 循环保护也使用 max-tokens，但都不能证明可以续写。
    const confirmedLimit = options.model === 'deepseek-v4.1-flash-1214' && finishReason === 'length'
      && !loopDetected && !droppedUnnamedCalls && blockCount > 0 && toolOrder.length === 0
    yield { type: 'finish', reason: resolveEmptyResponseReason(reason, blockCount),
      ...confirmedLimit && sentBudget > 0 ? { traeRequestBudget: sentBudget } : {},
    }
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
  const queueModelKey = (model: string) => traeSessionModel(model, product.channels)?.model ?? model
  const adapter = withQueueAccountRotation(product.id, { ...options, queueModelKey }, scoped => new TraeAdapter(scoped))
  registerAdapterIdempotent(ctx.llm, [product.id], adapter, undefined, options.wrapRegistered, ctx)
  // 返回实例：Channel Pack 的「显示列表」需要它的 `listAllModels()`（不受用户黑名单
  // 影响的全量目录，带最终展示名/倍率）。DSH 的 `ctx.llm` 不透传自定义方法，
  // 故必须由调用方持有引用。
  return adapter
}
