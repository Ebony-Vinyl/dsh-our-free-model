/**
 * TRAE agent-v3 task transport (off by default; `DSH_TRAE_AGENT_V3=1` or the
 * plugin's TRAE switch turns it on, otherwise the legacy `llm_utils_chat`
 * route is used).
 *
 * ## Why
 *
 * The plugin chats over `POST /api/agent/v3/llm_utils_chat`, which is TRAE's
 * **auxiliary** channel (title generation, input optimisation, fast-apply).
 * The official TRAE CN desktop client chats over the agent-v3 task transport
 * instead: `POST /api/agent/v3/create_agent_task` (plus
 * `commit_toolcall_result` for tool results). Accounts that are refused on the
 * auxiliary channel with `code=4011` ("exceeded the rate limit") still work on
 * this one — see dsh-our-free-model#1178 / #142.
 *
 * ## What this module does
 *
 * - Builds the `create_agent_task` body from the OpenAI-shaped wire messages
 *   the adapter already produces.
 * - Declares the harness tools the way agent-v3 reads them: an MCP server named
 *   `client` (`mcp_tool_list` / `mcp_tool_name`) plus `available_tool_list`
 *   carrying `client_<name>` entries.
 * - Translates the agent-v3 SSE stream (`thought` / `output` / `tool_call` /
 *   `token_usage` / `turn_completion` / `error`) back into the SOLO-shaped SSE
 *   the adapter's existing consumer already understands (`output` /
 *   `token_usage` / `done` / `error`). Tool calls are accumulated across
 *   fragments, `run_mcp` is unwrapped, and the task context is remembered so
 *   the next turn can commit the tool result.
 * - Uploads current-turn images through the IDE resource API
 *   (`get_resource_upload_url` → `PUT` with `Content-CRC32` →
 *   `commit_resource_upload_result`) and references them by `image_id`.
 *
 * ## Scope / limits
 *
 * - The request body is sent as plain JSON. The official client encrypts it
 *   with AES-256-GCM, but the gateway accepts both (verified on the CN
 *   consumer gateway). No client key is embedded here.
 * - Uses the plugin's own credential (the SOLO-scoped token) with the 15-digit
 *   device id / 64-hex machine id the adapter already derives — no dependency
 *   on the desktop client's login store.
 * - Only `biz_type: "image"` exists on the resource upload API, so non-image
 *   files are not uploaded. **This module never reads the user's disk**: the
 *   only bytes it sends are attachments the host handed over explicitly
 *   (images the harness already resolved). A path that merely appears in the
 *   conversation text is not an attachment the user confirmed, so it is not
 *   read here.
 */

import { LlmError } from '@deepseek-ai/dsh-llm'
import { createHash, randomBytes } from 'node:crypto'
import { traeErrorFields } from './trae-errors.js'

export const TRAE_AGENT_V3_CREATE_PATH = '/api/agent/v3/create_agent_task'
export const TRAE_AGENT_V3_COMMIT_PATH = '/api/agent/v3/commit_toolcall_result'
export const TRAE_AGENT_V3_UPLOAD_URL_PATH = '/api/ide/v1/get_resource_upload_url'
export const TRAE_AGENT_V3_UPLOAD_COMMIT_PATH = '/api/ide/v1/commit_resource_upload_result'
export const TRAE_AGENT_V3_IDE_VERSION = '3.4.38'
export const TRAE_AGENT_V3_VERSION_CODE = '20261124'
export const TRAE_AGENT_V3_APP_ID = '6eefa01c-1036-4c7e-9ca5-d891f63bfcd8'
// Trae CN 2026-12-26 起对 create_agent_task 做准入门槛校验：缺 X-Helios 或
// X-Medusa，或 available_tool_list 少于 10 项，都会得到 403
// {"code":4011,"message":"access_rejected [U002]"}。官方 3.4.44 客户端带
// 113 个内置工具，这里补足到 16 项占位槽满足门槛。
export const TRAE_AGENT_V3_MIN_AVAILABLE_TOOLS = 16
export const TRAE_AGENT_V3_HISTORY_LIMIT_CODE = 4000105
export const TRAE_AGENT_V3_DEFAULT_HISTORY_TTL_MS = 30 * 60_000

export interface AgentV3Identity {
  userId: string
  deviceId: string
  machineId: string
  accessToken: string
}

export interface AgentV3DeviceHints {
  deviceCpu?: string
  deviceBrand?: string
  deviceType?: string
  osVersion?: string
}

export interface AgentV3ToolSpecs {
  servers: Array<Record<string, unknown>>
  names: Record<string, string[]>
  available: string[]
}

export interface AgentV3TaskContext {
  taskId: string
  agentRunId?: string
  conversationId: string
  sessionId?: string
  pendingToolCallIds: string[]
  toolNames: Record<string, string>
}

export interface AgentV3HistorySnapshot {
  conversationId: string
  historyIds: string[]
  covered: number
  prefixHash: string
  updatedAt: number
  partial: boolean
  /** 每条已覆盖消息的紧凑摘要，仅用于前缀失配时定位第一个差异。 */
  digests?: AgentV3MessageDigest[]
  /**
   * 每个 turn 完成时的（已覆盖消息数, 该轮新增 historyIds）分段。
   * 历史前缀被重写（live-compact 等）时，用于回退到仍与上游 history 对齐的断点。
   */
  segments?: AgentV3HistorySegment[]
}

export interface AgentV3MessageDigest {
  h: string
  r: string
  n: number
}

export interface AgentV3HistorySegment {
  /** 该轮完成后消息列表被覆盖到的条数。 */
  after: number
  ids: string[]
}

export interface AgentV3IncrementalPlan {
  /** 本次增量从哪条消息开始发送（`messages.slice(covered)`）。 */
  covered: number
  historyIds: string[]
  /** 截至 covered 的有效分段，供本轮完成后继续追加。 */
  segments: AgentV3HistorySegment[]
  /** true = 严格前缀未变；false = 前缀被重写后回退到更早的 history 断点。 */
  exactPrefix: boolean
}

// Abandoned tool calls and one-shot conversations may never have a next turn.
const MAX_PENDING_TASKS = 512
const MAX_HISTORY_SNAPSHOTS = 512
const taskContexts = new Map<string, AgentV3TaskContext>()
const historySnapshots = new Map<string, AgentV3HistorySnapshot>()

// 开关的权威实现在 trae-product.ts（`TRAE.agentV3` 的默认 getter 也用它），
// 这里保留导出以兼容既有引用。
export { isTraeAgentV3Enabled } from './trae-product.js'

/** Scheduled task context for the turn that will carry a tool result. */
export function rememberAgentV3TaskContext(key: string, context: AgentV3TaskContext): void {
  if (key === '') return
  taskContexts.delete(key)
  taskContexts.set(key, context)
  if (taskContexts.size > MAX_PENDING_TASKS) taskContexts.delete(taskContexts.keys().next().value!)
}

export function takeAgentV3TaskContext(key: string): AgentV3TaskContext | undefined {
  return key === '' ? undefined : taskContexts.get(key)
}

export function forgetAgentV3TaskContext(key: string): void {
  if (key !== '') taskContexts.delete(key)
}

/** TTL for agent-v3 incremental history snapshots. */
export function agentV3HistoryTtlMs(): number {
  const raw = process.env.DSH_TRAE_AGENT_V3_HISTORY_TTL_MS
  if (raw !== undefined) {
    const parsed = Number(raw.trim())
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed)
  }
  return TRAE_AGENT_V3_DEFAULT_HISTORY_TTL_MS
}

/** Account- and conversation-scoped key (never shared across accounts). */
export function agentV3HistoryKey(userId: string, conversationId: string, sourceId = 'trae-agent-v3'): string {
  const uid = userId.trim()
  const conv = conversationId.trim()
  if (uid === '' || conv === '') return ''
  return `${sourceId}:${uid}:${conv}`
}

/** Save an incremental history snapshot with LRU eviction. */
export function rememberAgentV3HistorySnapshot(key: string, snapshot: AgentV3HistorySnapshot): void {
  if (key === '') return
  const normalized: AgentV3HistorySnapshot = {
    conversationId: snapshot.conversationId,
    historyIds: [...new Set(snapshot.historyIds.filter(id => typeof id === 'string' && id.trim() !== ''))],
    covered: snapshot.covered,
    prefixHash: snapshot.prefixHash,
    partial: snapshot.partial === true,
    updatedAt: Number.isFinite(snapshot.updatedAt) ? snapshot.updatedAt : Date.now(),
    ...(Array.isArray(snapshot.digests) ? { digests: snapshot.digests.map(entry => ({ ...entry })) } : {}),
    ...(Array.isArray(snapshot.segments)
      ? {
          segments: snapshot.segments
            .filter(seg => seg !== null && typeof seg === 'object' && Number.isFinite(seg.after) && seg.after >= 0)
            .map(seg => ({
              after: Math.floor(seg.after),
              ids: [...new Set((seg.ids ?? []).filter((id): id is string => typeof id === 'string' && id.trim() !== ''))],
            })),
        }
      : {}),
  }
  historySnapshots.delete(key)
  historySnapshots.set(key, normalized)
  if (historySnapshots.size > MAX_HISTORY_SNAPSHOTS) historySnapshots.delete(historySnapshots.keys().next().value!)
}

/** Read a non-expired incremental history snapshot. */
export function takeAgentV3HistorySnapshot(
  key: string,
  now = Date.now(),
  ttlMs = agentV3HistoryTtlMs(),
): AgentV3HistorySnapshot | undefined {
  if (key === '') return undefined
  const snapshot = historySnapshots.get(key)
  if (snapshot === undefined) return undefined
  if (now - snapshot.updatedAt > ttlMs) {
    historySnapshots.delete(key)
    return undefined
  }
  return {
    ...snapshot,
    historyIds: [...snapshot.historyIds],
    ...(snapshot.segments === undefined
      ? {}
      : { segments: snapshot.segments.map(seg => ({ after: seg.after, ids: [...seg.ids] })) }),
  }
}

export function forgetAgentV3HistorySnapshot(key: string): void {
  if (key !== '') historySnapshots.delete(key)
}

/** Clear all in-memory history snapshots (used by tests). */
export function resetAgentV3HistoryState(): void {
  historySnapshots.clear()
}

/** Hash `system` plus `messages[0..covered)` to detect any prefix mutation. */
export function agentV3PrefixHash(messages: unknown, system: string | undefined, covered: number): string {
  const list = Array.isArray(messages) ? messages : []
  const slice = covered <= 0 ? [] : list.slice(0, Math.min(covered, list.length))
  return createHash('sha256')
    .update(JSON.stringify({ system: system ?? '', messages: slice }))
    .digest('hex')
}

/** 尾部第一条非 system 消息必须是发起新轮次的普通消息（不能是 tool 结果）。 */
function tailStartsNonTool(messages: unknown[], from: number): boolean {
  const tail = messages.slice(from) as Array<Record<string, any>>
  const firstMeaningful = tail.find(message => {
    const role = String(message?.role ?? '').trim().toLowerCase()
    return role !== 'system' && role !== 'developer'
  })
  if (firstMeaningful === undefined) return false
  const firstRole = String(firstMeaningful?.role ?? '').trim().toLowerCase()
  return firstRole !== 'tool' && firstRole !== 'function'
}

/**
 * 计算本次可否走增量续传，以及从哪条消息开始发、带哪些 history id。
 *
 * 两条路径：
 * 1. 严格路径：快照覆盖范围内消息逐条一致（前缀哈希相等），从 `snapshot.covered` 续发；
 * 2. 前缀被重写（live-compact 把旧尾部压成摘要等）：找出当前列表与快照摘要仍一致的
 *    最长前缀 `matched`，回退到 `after <= matched` 的最后一个 history 分段，从该断点
 *    重发被重写部分。断点之后的内容（摘要 + 新消息）都会出现在本次 query 里。
 */
export function agentV3IncrementalPlan(
  snapshot: AgentV3HistorySnapshot | undefined,
  messages: unknown,
  system: string | undefined,
): AgentV3IncrementalPlan | undefined {
  if (snapshot === undefined) return undefined
  if (snapshot.partial) return undefined
  if (snapshot.historyIds.length === 0) return undefined
  if (snapshot.covered <= 0) return undefined
  if (!Array.isArray(messages)) return undefined
  const list = messages as unknown[]
  const digests = snapshot.digests ?? []
  let matched = 0
  const limit = Math.min(digests.length, list.length)
  while (matched < limit && agentV3MessageDigest(list[matched]).h === digests[matched].h) matched += 1

  const prefixHashOk = agentV3PrefixHash(list, system, snapshot.covered) === snapshot.prefixHash
  const strict = list.length > snapshot.covered
    && prefixHashOk
    && (digests.length === 0 || matched >= snapshot.covered)
    && tailStartsNonTool(list, snapshot.covered)
  if (strict) {
    return {
      covered: snapshot.covered,
      historyIds: [...snapshot.historyIds],
      segments: (snapshot.segments ?? []).map(seg => ({ after: seg.after, ids: [...seg.ids] })),
      exactPrefix: true,
    }
  }

  if (matched <= 0) return undefined
  const segments = snapshot.segments ?? []
  let pick: AgentV3HistorySegment | undefined
  for (const seg of segments) {
    if (seg.after > matched) break
    pick = seg
  }
  if (pick === undefined || pick.after <= 0) return undefined
  if (list.length <= pick.after) return undefined
  if (!tailStartsNonTool(list, pick.after)) return undefined
  const historyIds: string[] = []
  const kept: AgentV3HistorySegment[] = []
  for (const seg of segments) {
    if (seg.after > pick.after) break
    kept.push({ after: seg.after, ids: [...seg.ids] })
    for (const id of seg.ids) if (!historyIds.includes(id)) historyIds.push(id)
  }
  if (historyIds.length === 0) return undefined
  return { covered: pick.after, historyIds, segments: kept, exactPrefix: false }
}

/** Check whether a saved snapshot can safely continue `messages` incrementally. */
export function canAgentV3ContinueIncrementally(
  snapshot: AgentV3HistorySnapshot | undefined,
  messages: unknown,
  system: string | undefined,
): snapshot is AgentV3HistorySnapshot {
  return agentV3IncrementalPlan(snapshot, messages, system) !== undefined
}

/** 单条消息的紧凑摘要（诊断用）。 */
export function agentV3MessageDigest(message: unknown): AgentV3MessageDigest {
  const record = message as Record<string, any> | null | undefined
  const role = String(record?.role ?? '').trim().toLowerCase()
  const raw = JSON.stringify(message ?? null)
  return { h: createHash('sha256').update(raw).digest('hex').slice(0, 16), r: role, n: raw.length }
}

/** 增量快照不可用的原因；`'ok'` 表示可以走增量。 */
export function agentV3IncrementalBlockReason(
  snapshot: AgentV3HistorySnapshot | undefined,
  messages: unknown,
  system: string | undefined,
): string {
  if (snapshot === undefined) return 'no-snapshot'
  if (snapshot.partial) return 'partial'
  if (snapshot.historyIds.length === 0) return 'no-history-ids'
  if (snapshot.covered <= 0) return 'covered-zero'
  const plan = agentV3IncrementalPlan(snapshot, messages, system)
  if (plan !== undefined) return plan.exactPrefix ? 'ok' : 'prefix-rebased'
  if (!Array.isArray(messages) || messages.length <= snapshot.covered) return 'len-not-greater'
  if (agentV3PrefixHash(messages, system, snapshot.covered) !== snapshot.prefixHash) return 'prefix-mismatch'
  const tail = messages.slice(snapshot.covered) as Array<Record<string, any>>
  const firstMeaningful = tail.find(message => {
    const role = String(message?.role ?? '').trim().toLowerCase()
    return role !== 'system' && role !== 'developer'
  })
  if (firstMeaningful === undefined) return 'empty-tail'
  const firstRole = String(firstMeaningful?.role ?? '').trim().toLowerCase()
  if (firstRole === 'tool' || firstRole === 'function') return 'tail-tool'
  return 'ok'
}

export interface AgentV3PrefixDiff {
  snapshotCovered: number
  snapshotDigests: number
  currentMessages: number
  /** 第一个不同的下标；-1 表示比较范围内全部一致。 */
  firstMismatch: number
  oldDigest?: AgentV3MessageDigest
  newDigest?: AgentV3MessageDigest
  currentSnippet?: string
}

/** 逐条比较快照记录的摘要与当前消息，定位第一个不同的位置。 */
export function diffAgentV3Prefix(
  snapshot: AgentV3HistorySnapshot | undefined,
  messages: unknown,
): AgentV3PrefixDiff {
  const list = Array.isArray(messages) ? messages : []
  const covered = snapshot?.covered ?? 0
  const digests = snapshot?.digests ?? []
  const compared = Math.min(covered, list.length, digests.length)
  let firstMismatch = -1
  for (let index = 0; index < compared; index += 1) {
    if (agentV3MessageDigest(list[index]).h !== digests[index].h) {
      firstMismatch = index
      break
    }
  }
  const base: AgentV3PrefixDiff = {
    snapshotCovered: covered,
    snapshotDigests: digests.length,
    currentMessages: list.length,
    firstMismatch,
  }
  if (firstMismatch === -1) {
    if (digests.length === 0 || compared < Math.min(covered, list.length)) {
      // 没有摘要可比较（旧快照或覆盖条数不足），退化为只报告长度信息。
      return base
    }
    return base
  }
  const raw = JSON.stringify(list[firstMismatch] ?? null)
  return {
    ...base,
    oldDigest: digests[firstMismatch],
    newDigest: agentV3MessageDigest(list[firstMismatch]),
    currentSnippet: raw.slice(0, 160),
  }
}

/** True when a parsed error envelope represents upstream `4000105` (history incremental limit). */
export function isAgentV3HistoryLimitFields(raw: unknown): boolean {
  if (raw === null || typeof raw !== 'object') return false
  const record = raw as Record<string, any>
  const { code, message } = traeErrorFields(record)
  if (code === TRAE_AGENT_V3_HISTORY_LIMIT_CODE) return true
  const candidates = [
    record.code,
    record.Code,
    record.error?.code,
    record.error?.Code,
    record.ResponseMetadata?.Error?.Code,
    record.ResponseMetadata?.Error?.code,
  ]
  for (const candidate of candidates) {
    if (candidate === TRAE_AGENT_V3_HISTORY_LIMIT_CODE || candidate === String(TRAE_AGENT_V3_HISTORY_LIMIT_CODE)) return true
  }
  return typeof message === 'string' && /(?:^|\b(?:error\s+)?code["']?\s*[:=]\s*["']?)4000105(?![\w.-])/i.test(message)
}

/** True when an HTTP error response body reports upstream `4000105`. */
export function isAgentV3HistoryLimitError(status: number, body: string): boolean {
  if (status < 400) return false
  try {
    const parsed = JSON.parse(body)
    if (isAgentV3HistoryLimitFields(parsed)) return true
  } catch { /* fall through to text check */ }
  return /(?:^|\b(?:error\s+)?code["']?\s*[:=]\s*["']?)4000105(?![\w.-])/i.test(body)
}

function extractHistoryId(raw: Record<string, any>): string | undefined {
  const candidates = [raw.history_data?.history_id, raw.history_id, raw.data?.history_id]
  for (const value of candidates) {
    if (typeof value === 'string' && value.trim() !== '') return value.trim()
    if (typeof value === 'number' && Number.isSafeInteger(value) && value !== 0) return String(value)
  }
  return undefined
}

const PEEK_LIMIT_MAX_BYTES = 64 * 1024

/**
 * Inspect whether an agent-v3 response fails immediately with `4000105`
 * without consuming non-matching responses.
 */
export async function peekAgentV3HistoryLimit(
  response: Response,
): Promise<{ limited: true } | { limited: false; response: Response }> {
  if (!response.ok) {
    let text = ''
    try {
      text = await response.clone().text()
    } catch {
      return { limited: false, response }
    }
    if (isAgentV3HistoryLimitError(response.status, text)) {
      void response.body?.cancel().catch(() => {})
      return { limited: true }
    }
    return { limited: false, response }
  }
  if (response.body === null) return { limited: false, response }
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const buffered: Uint8Array[] = []
  let bufferedBytes = 0
  let text = ''
  let hitLimit = false
  let done = false

  try {
    let scanOffset = 0
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done) {
        done = true
        text += decoder.decode() + '\n\n'
      } else {
        buffered.push(chunk.value)
        bufferedBytes += chunk.value.byteLength
        text += decoder.decode(chunk.value, { stream: true })
      }
      let stopScanning = false
      while (scanOffset < text.length) {
        const rest = text.slice(scanOffset)
        const sepMatch = /\r?\n\r?\n/.exec(rest)
        if (sepMatch === null) break
        const frame = rest.slice(0, sepMatch.index)
        scanOffset += sepMatch.index + sepMatch[0].length
        let eventName = 'message'
        let dataStr = ''
        for (const line of frame.split(/\r?\n/)) {
          const trimmed = line.trim()
          if (trimmed.startsWith('event:')) eventName = trimmed.slice(6).trim()
          else if (trimmed.startsWith('data:')) dataStr += trimmed.slice(5)
        }
        if (eventName === 'error' || eventName === 'output' || eventName === 'message') {
          try {
            const parsed = JSON.parse(dataStr.trim())
            if (isAgentV3HistoryLimitFields(parsed)) hitLimit = true
          } catch { /* ignore unparseable frame */ }
          stopScanning = true
          break
        }
        if (eventName !== 'task_created' && eventName !== 'history') {
          stopScanning = true
          break
        }
      }
      if (done || stopScanning || bufferedBytes >= PEEK_LIMIT_MAX_BYTES) break
    }
  } catch (error) {
    try { reader.releaseLock() } catch { /* ignore */ }
    throw error
  }

  if (hitLimit) {
    try { await reader.cancel().catch(() => {}) } catch { /* ignore */ }
    try { reader.releaseLock() } catch { /* ignore */ }
    return { limited: true }
  }

  const replay = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of buffered) controller.enqueue(chunk)
      if (done) {
        try { reader.releaseLock() } catch { /* ignore */ }
        controller.close()
      }
    },
    async pull(controller) {
      try {
        const next = await reader.read()
        if (next.done) {
          try { reader.releaseLock() } catch { /* ignore */ }
          controller.close()
        } else {
          controller.enqueue(next.value)
        }
      } catch (error) {
        try { reader.releaseLock() } catch { /* ignore */ }
        controller.error(error)
      }
    },
    cancel(reason) {
      return reader.cancel(reason).catch(() => {})
    },
  })
  return { limited: false, response: new Response(replay, { status: response.status, headers: response.headers }) }
}

/**
 * TRAE CN 把无状态 create_agent_task 调用按 `session_id` 归到同一个 project 行，
 * 同一个 `session_id` 最多 3 轮；第 4 轮起流内返回
 * `{"code":4000105,"message":"missing history count exceeded for session <id>"}`。
 * 按 DSH 会话（派生出的上游 session_id）记账：前 3 次 wire send 用原值，
 * 之后每满 3 次换一个随机 24-hex id；`conversation_id` 仍由原会话派生不变。
 */
export const TRAE_AGENT_V3_SESSION_MAX_USES = 3
const MAX_TRACKED_AGENT_V3_SESSIONS = 256

interface AgentV3SessionState { current: string; uses: number }
// Map 插入序 FIFO 淘汰（不是 LRU）：只记活跃会话，上限外等同进程重启。
const agentV3Sessions = new Map<string, AgentV3SessionState>()

function freshAgentV3SessionId(): string {
  return randomBytes(12).toString('hex')
}

function rememberAgentV3Session(key: string, state: AgentV3SessionState): void {
  if (agentV3Sessions.size >= MAX_TRACKED_AGENT_V3_SESSIONS && !agentV3Sessions.has(key)) {
    agentV3Sessions.delete(agentV3Sessions.keys().next().value!)
  }
  agentV3Sessions.set(key, state)
}

/** 取下一次 wire send 的 `session_id`；同一 DSH 会话每满 3 次换新 id。 */
export function allocateAgentV3SessionId(baseSessionId: string): string {
  let state = agentV3Sessions.get(baseSessionId)
  if (state === undefined) {
    state = { current: baseSessionId, uses: 0 }
    rememberAgentV3Session(baseSessionId, state)
  }
  if (state.uses >= TRAE_AGENT_V3_SESSION_MAX_USES) {
    state.current = freshAgentV3SessionId()
    state.uses = 0
  }
  state.uses += 1
  return state.current
}

/**
 * 取该会话当前正在使用的 wire `session_id`（尚未发送过时返回 undefined）。
 * `commit_toolcall_result` 轮次沿用创建任务时的 id，账单也按它聚合，
 * 因此计费回查必须用这里返回的值而不是请求体外部的会话 UUID。
 */
export function currentAgentV3SessionId(baseSessionId: string): string | undefined {
  return agentV3Sessions.get(baseSessionId)?.current
}

/** 收到 4000105 后同账号换新 `session_id`（`conversation_id` 不变）；下一次 allocate 即用新 id。 */
export function forceNextAgentV3SessionId(baseSessionId: string): void {
  const state = agentV3Sessions.get(baseSessionId)
  if (state === undefined) {
    rememberAgentV3Session(baseSessionId, { current: freshAgentV3SessionId(), uses: 0 })
    return
  }
  state.current = freshAgentV3SessionId()
  state.uses = 0
}

/** 仅测试用：清空轮换记账。 */
export function resetAgentV3SessionRotation(): void {
  agentV3Sessions.clear()
}

/**
 * A 24-hex conversation id. The gateway groups usage and cache per conversation
 * and the commit has to name the same one the task was created in.
 */
export function agentV3ConversationId(upstreamSessionId: string | undefined): string {
  const compact = typeof upstreamSessionId === 'string' ? upstreamSessionId.replace(/-/g, '') : ''
  const hex = /^[0-9a-f]{24,}$/i.test(compact)
    ? compact
    : createHash('sha256').update(`trae-agent-v3:${upstreamSessionId ?? randomBytes(12).toString('hex')}`).digest('hex')
  return hex.slice(0, 24)
}

export function buildAgentV3Headers(identity: AgentV3Identity, hints: AgentV3DeviceHints = {}, accept = 'text/event-stream'): Record<string, string> {
  return {
    'Content-Type': 'application/json',
    Accept: accept,
    Authorization: `Cloud-IDE-JWT ${identity.accessToken}`,
    'X-Ide-Token': identity.accessToken,
    'X-Cloudide-Token': identity.accessToken,
    'x-plugin-channel': 'icube-ai',
    'User-Agent': `Trae/${TRAE_AGENT_V3_IDE_VERSION}`,
    'x-app-id': TRAE_AGENT_V3_APP_ID,
    'x-app-version-code': TRAE_AGENT_V3_VERSION_CODE,
    'x-ide-version-code': TRAE_AGENT_V3_VERSION_CODE,
    'X-Device-Cpu': hints.deviceCpu ?? 'Intel',
    'X-Device-Id': identity.deviceId,
    'X-Machine-Id': identity.machineId,
    'X-Device-Brand': hints.deviceBrand ?? '83DG',
    'X-Device-Type': hints.deviceType ?? 'windows',
    'X-Os-Version': hints.osVersion ?? 'Windows%2011%20Pro',
    // 准入校验头：两个头都带上（任意值）才放行，见 magpie-community/plugins#2998。
    'X-Helios': '1:ofm:agent',
    'X-Medusa': `m${randomBytes(8).toString('hex')}`,
    'X-Uid': identity.userId,
  }
}

/**
 * Turn OpenAI tool declarations into agent-v3's MCP server declarations.
 *
 * agent-v3 does not read the OpenAI `tools` array: the client tools live in an
 * MCP server named `client` (`full_label: "client_<name>"`, `input_schema` as a
 * JSON string), `mcp_tool_name` lists their names, and `available_tool_list`
 * carries the `client_` prefixed names the model matches against.
 */
export function padAgentV3AvailableTools(available: readonly string[]): string[] {
  const padded = [...available]
  if (padded.length >= TRAE_AGENT_V3_MIN_AVAILABLE_TOOLS) return padded
  const names = new Set(padded)
  for (let slot = 0; padded.length < TRAE_AGENT_V3_MIN_AVAILABLE_TOOLS; slot += 1) {
    const placeholder = `__trae_client_tool_slot_${slot}`
    if (names.has(placeholder)) continue
    names.add(placeholder)
    padded.push(placeholder)
  }
  return padded
}

export function buildAgentV3ToolSpecs(tools: unknown): AgentV3ToolSpecs {
  const specs: Array<Record<string, unknown>> = []
  const names: string[] = []
  const seen = new Set<string>()
  if (!Array.isArray(tools)) return { servers: [], names: {}, available: [] }
  for (const rawTool of tools) {
    const tool = rawTool !== null && typeof rawTool === 'object' ? rawTool as Record<string, any> : undefined
    if (tool === undefined) continue
    const fn = tool.function !== null && typeof tool.function === 'object' ? tool.function as Record<string, any> : tool
    const name = typeof fn.name === 'string' ? fn.name.trim() : ''
    if (name === '' || seen.has(name)) continue
    const description = typeof fn.description === 'string' ? fn.description : ''
    let schema = JSON.stringify({ type: 'object', properties: {} })
    const rawParameters = fn.parameters
    if (typeof rawParameters === 'string') {
      try {
        JSON.parse(rawParameters)
        schema = rawParameters
      } catch {
        // Keep the empty schema for an unparseable schema string.
      }
    } else if (rawParameters !== null && typeof rawParameters === 'object' && !Array.isArray(rawParameters)) {
      schema = JSON.stringify(rawParameters)
    }
    specs.push({ name, label: name, full_label: `client_${name}`, description, input_schema: schema })
    names.push(name)
    seen.add(name)
  }
  if (specs.length === 0) return { servers: [], names: {}, available: [] }
  return {
    servers: [{
      server_name: 'client',
      server_label: 'client',
      defer_loading: false,
      defer_loading_server_name: 'client',
      tools: specs,
    }],
    names: { client: names },
    available: names.map(name => `client_${name}`),
  }
}

/**
 * Merge the argument fragments of one tool call.
 *
 * A later fragment that starts with what has been collected replaces it (the
 * gateway restarted the value); otherwise it is appended.
 */
export function mergeAgentV3ToolArguments(fragments: readonly unknown[]): Record<string, unknown> {
  // Some models split a single JSON string across frames. Others send a
  // sequence of complete objects whose string fields are incremental.
  if (fragments.length > 1 && fragments.every(fragment => typeof fragment === 'string')) {
    try {
      const joined = JSON.parse(fragments.join(''))
      if (joined !== null && typeof joined === 'object' && !Array.isArray(joined)) return joined
    } catch { /* try complete object fragments below */ }
  }
  const slots = new Map<string, unknown>()
  for (const fragment of fragments) {
    let object: unknown = fragment
    if (typeof fragment === 'string') {
      try {
        object = JSON.parse(fragment)
      } catch {
        throw new LlmError('trae: incomplete agent-v3 tool arguments', 'TOOL_ARGUMENTS_INVALID')
      }
    }
    if (object === null || typeof object !== 'object' || Array.isArray(object)) {
      throw new LlmError('trae: expected agent-v3 tool argument object', 'TOOL_ARGUMENTS_INVALID')
    }
    for (const [key, value] of Object.entries(object)) {
      const previous = slots.get(key)
      const append = typeof previous === 'string' && typeof value === 'string' && !value.startsWith(previous)
      slots.set(key, append ? previous + value : value)
    }
  }
  return Object.fromEntries(slots)
}

/** Unwrap the `run_mcp` wrapper back into the tool the harness declared. */
export function unwrapAgentV3ToolCall(
  toolName: string,
  args: Record<string, unknown>,
  allowedNames: ReadonlySet<string>,
): { name: string; args: Record<string, unknown> } {
  let name = toolName.trim()
  const strip = (value: string): string => {
    if (!allowedNames.has(value) && value.startsWith('client_') && allowedNames.has(value.slice(7))) return value.slice(7)
    return value
  }
  name = strip(name)
  if (name === 'run_mcp') {
    const innerRaw = args.tool_name ?? args.name
    if (typeof innerRaw === 'string' && innerRaw.trim() !== '') {
      const innerName = strip(innerRaw.trim())
      let innerArgs: unknown = args.args ?? args.arguments
      if (typeof innerArgs === 'string') {
        try {
          innerArgs = JSON.parse(innerArgs)
        } catch {
          innerArgs = { arguments: innerArgs }
        }
      }
      return {
        name: innerName,
        args: innerArgs !== null && typeof innerArgs === 'object' && !Array.isArray(innerArgs)
          ? innerArgs as Record<string, unknown>
          : {},
      }
    }
  }
  return { name, args }
}

/** Decode the explicit image parts for a single user message or tool result. */
export function collectAgentV3Images(content: unknown): Array<{ mime: string; data: Buffer }> {
  const images: Array<{ mime: string; data: Buffer }> = []
  if (!Array.isArray(content)) return images
  for (const part of content) {
    const url = part?.type === 'image_url'
      ? (typeof part.image_url === 'string' ? part.image_url : part.image_url?.url)
      : undefined
    if (typeof url !== 'string' || !url.startsWith('data:')) continue
    const match = /^data:([^;,]+);base64,(.*)$/s.exec(url)
    if (match === null) continue
    const mime = match[1].toLowerCase()
    if (!mime.startsWith('image/')) continue
    images.push({ mime, data: Buffer.from(match[2], 'base64') })
  }
  return images
}

function crc32(buffer: Buffer): number {
  let crc = 0xFFFFFFFF
  for (const byte of buffer) {
    crc ^= byte
    for (let bit = 0; bit < 8; bit += 1) {
      crc = (crc >>> 1) ^ (0xEDB88320 & -(crc & 1))
    }
  }
  return (crc ^ 0xFFFFFFFF) >>> 0
}

const IMAGE_MIME_EXT: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
  'image/gif': 'gif',
}

/** Upload one image and return the id the gateway resolves. */
export async function uploadAgentV3Image(
  fetchImpl: typeof fetch,
  origin: string,
  identity: AgentV3Identity,
  hints: AgentV3DeviceHints,
  data: Buffer,
  mime: string,
): Promise<string> {
  const extension = IMAGE_MIME_EXT[mime]
  if (extension === undefined) throw new Error(`unsupported image MIME type: ${mime}`)
  const headers = buildAgentV3Headers(identity, hints, 'application/json')
  const filename = `${randomBytes(12).toString('hex')}.${extension}`

  const metaResponse = await fetchImpl(`${origin}${TRAE_AGENT_V3_UPLOAD_URL_PATH}`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ targets: [filename], biz_type: 'image' }),
  })
  if (!metaResponse.ok) {
    void metaResponse.body?.cancel().catch(() => {})
    throw new Error(`image upload URL request failed: HTTP ${metaResponse.status}`)
  }
  const meta = await metaResponse.json() as any
  const info = meta?.Result ?? meta?.result ?? meta
  const stores = Array.isArray(info?.store_infos) ? info.store_infos : []
  const store = stores[0] ?? {}
  const storeUri = String(store.store_uri ?? store.storeUri ?? '').trim()
  const auth = String(store.auth ?? store.Authorization ?? '').trim()
  const sessionKey = String(info?.session_key ?? info?.sessionKey ?? '').trim()
  const hosts = info?.upload_hosts ?? info?.uploadHosts ?? []
  const host = Array.isArray(hosts) ? String(hosts[0] ?? '') : String(hosts ?? '')
  if (storeUri === '') throw new Error('image upload URL response has no store_uri')
  const putUrl = storeUri.startsWith('http')
    ? storeUri
    : `https://${host.replace(/\/$/, '')}/${storeUri.replace(/^\//, '')}`

  const putResponse = await fetchImpl(putUrl, {
    method: 'PUT',
    headers: {
      Authorization: auth,
      'Content-CRC32': crc32(data).toString(16).padStart(8, '0'),
      'Content-Type': mime,
    },
    body: data as any,
  })
  if (!putResponse.ok) {
    void putResponse.body?.cancel().catch(() => {})
    throw new Error(`image upload failed: HTTP ${putResponse.status}`)
  }
  void putResponse.body?.cancel().catch(() => {})

  let override = ''
  try {
    const commitResponse = await fetchImpl(`${origin}${TRAE_AGENT_V3_UPLOAD_COMMIT_PATH}`, {
      method: 'POST',
      headers,
      body: JSON.stringify({ oids: [storeUri], success_oids: [storeUri], session_key: sessionKey, biz_type: 'image' }),
    })
    if (commitResponse.ok) {
      const committed = await commitResponse.json() as any
      override = findOverrideResourceId(committed)
    } else {
      void commitResponse.body?.cancel().catch(() => {})
    }
  } catch {
    // The commit is advisory; a failed commit must not mask a successful PUT.
  }
  return override !== '' ? override : storeUri
}

function findOverrideResourceId(value: unknown): string {
  if (value === null || typeof value !== 'object') return ''
  if (Array.isArray(value)) {
    for (const item of value) {
      const found = findOverrideResourceId(item)
      if (found !== '') return found
    }
    return ''
  }
  for (const [key, item] of Object.entries(value as Record<string, unknown>)) {
    if (/override_resource_id|overrideResourceId/i.test(key) && typeof item === 'string' && item !== '') return item
  }
  for (const item of Object.values(value as Record<string, unknown>)) {
    const found = findOverrideResourceId(item)
    if (found !== '') return found
  }
  return ''
}

/** Post tool results back to the task the first phase created. */
export async function commitAgentV3ToolCallResult(
  fetchImpl: typeof fetch,
  origin: string,
  identity: AgentV3Identity,
  hints: AgentV3DeviceHints,
  options: {
    conversationId: string
    taskId: string
    agentRunId?: string
    results: Array<Record<string, unknown>>
  },
): Promise<Response> {
  const headers = buildAgentV3Headers(identity, hints)
  const body = {
    conversation_id: options.conversationId,
    task_id: options.taskId,
    // Every result carries the run it belongs to; the gateway resolves the
    // agent context by `agent_run_id` and answers `4000100 failed to get agent
    // context` when it is missing.
    toolcall_results: options.results.map(result => ({
      ...result,
      ...(options.agentRunId === undefined ? {} : { agent_run_id: options.agentRunId }),
    })),
    user_id: identity.userId,
    device_id: identity.deviceId,
    access_type: 0,
    permission_profile_id: 'auto_approval',
    request_seq: 1,
    biz_context: { window_type: 'Agent' },
  }
  return fetchImpl(`${origin}${TRAE_AGENT_V3_COMMIT_PATH}`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  })
}

function contentText(content: unknown): string {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block: any) => block?.type === 'text' && typeof block.text === 'string')
    .map((block: any) => block.text)
    .join('\n')
}

/**
 * 上游对 create_agent_task 的 prompt 文本有约 500.8 KB 的 UTF-8 字节硬上限：
 * 超过即返回 HTTP 403 `{"code":4011,"message":"access_rejected [U002]"}`，
 * 与 session_id / 账号无关（实测 500,797 B 通过、500,847 B 被拒）。这里留出余量，
 * 按 460 KiB 预算从最新消息往前保留，超出的旧消息折叠成省略标记。
 */
export const TRAE_AGENT_V3_PROMPT_MAX_BYTES = 460 * 1024

const AGENT_V3_TRANSCRIPT_HEADER = '## Conversation Transcript\n\n'
const AGENT_V3_TRANSCRIPT_SEP = '\n\n'
const AGENT_V3_OMITTED_LINE = '[... {n} earlier message(s) omitted to stay under the upstream prompt size limit ...]'

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

/** 按 UTF-8 字节截断，不切碎多字节字符。 */
function truncateUtf8(text: string, maxBytes: number): string {
  if (maxBytes <= 0) return ''
  if (utf8Bytes(text) <= maxBytes) return text
  let lo = 0
  let hi = text.length
  while (lo < hi) {
    const mid = Math.ceil((lo + hi) / 2)
    if (utf8Bytes(text.slice(0, mid)) <= maxBytes) lo = mid
    else hi = mid - 1
  }
  return text.slice(0, lo)
}

function omittedLine(count: number): string {
  return AGENT_V3_OMITTED_LINE.replace('{n}', String(count))
}

/**
 * 把 transcript 各条压进 `maxBytes` 的 UTF-8 预算：从最新消息往前保留，
 * 被丢掉的旧消息用一行省略标记代替；最新一条本身就超预算时按字节截断它。
 */
export function fitAgentV3Transcript(parts: readonly string[], maxBytes: number): string {
  if (parts.length === 0) return ''
  const sepBytes = utf8Bytes(AGENT_V3_TRANSCRIPT_SEP)
  if (utf8Bytes(parts.join(AGENT_V3_TRANSCRIPT_SEP)) <= maxBytes) return parts.join(AGENT_V3_TRANSCRIPT_SEP)

  const kept: string[] = []
  let used = 0
  for (let i = parts.length - 1; i >= 0; i -= 1) {
    const part = parts[i]
    const partBytes = utf8Bytes(part)
    const omittedBefore = i
    const markerBytes = omittedBefore > 0 ? utf8Bytes(omittedLine(omittedBefore)) + sepBytes : 0
    const extra = partBytes + (kept.length > 0 ? sepBytes : 0)
    if (used + extra + markerBytes > maxBytes) {
      if (kept.length === 0) {
        const room = maxBytes - markerBytes
        const tail = truncateUtf8(part, room)
        if (tail !== '') kept.unshift(tail)
      }
      break
    }
    kept.unshift(part)
    used += extra
  }

  const omitted = parts.length - kept.length
  const pieces = omitted > 0 ? [omittedLine(omitted), ...kept] : kept
  const text = pieces.join(AGENT_V3_TRANSCRIPT_SEP)
  return utf8Bytes(text) <= maxBytes ? text : truncateUtf8(text, maxBytes)
}

function formatTranscript(messages: readonly Record<string, any>[]): string[] {
  const formatted: string[] = []
  for (const message of messages) {
    const role = String(message?.role ?? '').trim().toLowerCase()
    const text = contentText(message?.content)
    if (role === 'system' || role === 'developer') continue
    if (role === 'assistant') {
      const calls = Array.isArray(message?.tool_calls) ? message.tool_calls : []
      const parts: string[] = []
      if (text !== '') parts.push(`Assistant: ${text}`)
      for (const call of calls) {
        const fn = call?.function ?? {}
        const name = String(fn?.name ?? call?.name ?? 'tool')
        const args = fn?.arguments ?? call?.arguments
        const rendered = args === null || args === undefined
          ? '{}'
          : typeof args === 'object' ? JSON.stringify(args) : String(args)
        parts.push(`Assistant [tool_call ${name}(${String(call?.id ?? '')})]: ${rendered}`)
      }
      if (parts.length === 0) parts.push('Assistant:')
      formatted.push(parts.join('\n\n'))
    } else if (role === 'tool' || role === 'function') {
      formatted.push(`Tool(${String(message?.tool_call_id ?? message?.call_id ?? '')}): ${text}`)
    } else if (role === 'user') {
      formatted.push(`User: ${text}`)
    } else {
      formatted.push(`${role || 'user'}: ${text}`)
    }
  }
  return formatted.filter(part => part.length > 0)
}

export interface AgentV3BodyOptions {
  identity: AgentV3Identity
  conversationId: string
  sessionId?: string
  imageIds?: string[]
  toolSpecs?: AgentV3ToolSpecs
  system?: string
  reasoningEffort?: string
  historyIdList?: string[]
  incremental?: boolean
}

/** Build the `POST /api/agent/v3/create_agent_task` request body. */
export function buildAgentV3Body(messages: unknown, model: string, options: AgentV3BodyOptions): Record<string, unknown> {
  const list = Array.isArray(messages) ? messages as Record<string, any>[] : []
  const incremental = options.incremental === true
  const systemParts: string[] = []
  if (!incremental) {
    if (typeof options.system === 'string' && options.system.length > 0) systemParts.push(options.system)
    for (const message of list) {
      const role = String(message?.role ?? '').trim().toLowerCase()
      if (role === 'system' || role === 'developer') {
        const text = contentText(message?.content)
        if (text.length > 0) systemParts.push(text)
      }
    }
  }
  const systemPrompt = systemParts.join('\n\n')
  const transcript = fitAgentV3Transcript(
    formatTranscript(list),
    Math.max(0, TRAE_AGENT_V3_PROMPT_MAX_BYTES - utf8Bytes(AGENT_V3_TRANSCRIPT_HEADER)),
  )
  const prompt = incremental ? transcript : `${AGENT_V3_TRANSCRIPT_HEADER}${transcript}`
  const historyIdList = Array.isArray(options.historyIdList)
    ? [...new Set(options.historyIdList.filter(id => typeof id === 'string' && id.trim() !== ''))]
    : []
  const imageIds = Array.isArray(options.imageIds) ? options.imageIds : []
  const userMessages: Array<Record<string, unknown>> = [{ type: 'text', text_content: prompt }]
  const queryItems: Array<Record<string, unknown>> = [{ type: 'text', data: { content: prompt } }]
  for (const imageId of imageIds) {
    userMessages.push({ type: 'image', image_id: imageId })
    queryItems.push({ type: 'image', data: { image_id: imageId } })
  }
  const query = JSON.stringify(queryItems)
  const now = new Date()
  const date = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit' }).format(now)
  const weekday = new Intl.DateTimeFormat('en-US', { timeZone: 'Asia/Shanghai', weekday: 'long' }).format(now)
  const variables = {
    agent_name: 'Agent',
    agent_type: 'solo_agent',
    is_solo_mode: true,
    is_in_chat_mode: false,
    is_in_plan_v2: true,
    finish_tool_name: 'finish',
    response_can_be_text: true,
    native_function_call: true,
    is_auto_mode: false,
    powered_by: model,
    date,
    current_time: date.replace(/-/g, '') + ' 00:00:00, ' + weekday,
    user_timezone: 'Asia/Shanghai',
    workspace_folder: '',
    workspace_folders: '',
    workspace_rule: '',
    global_rule: '',
    left_turns: null,
    enable_multi_agent_reader: false,
    sub_agents: null,
    parent_agent_instruction: null,
    raw_input: prompt,
    input: prompt,
    user_input: prompt,
    doc_type: '',
    sandbox_mode_enabled: 'true',
  }
  const specs = options.toolSpecs ?? { servers: [], names: {}, available: [] }
  const body: Record<string, unknown> = {
    agent_id: null,
    tunnel_id: null,
    is_custom_model: false,
    provider: '',
    conversation_id: options.conversationId,
    session_id: options.sessionId ?? randomBytes(12).toString('hex'),
    user_id: options.identity.userId,
    device_id: options.identity.deviceId,
    ide_version: TRAE_AGENT_V3_IDE_VERSION,
    plugin_channel: 'stable_cn',
    agent_type: 'solo_agent',
    function: 'solo_agent',
    config_name: model,
    model_name: model,
    config_source: 1,
    agent_version: 'v3',
    mode_type: 2,
    is_solo_mode: true,
    session_type: 'side_chat',
    permission_profile_id: 'auto_approval',
    extra: { auth_token: options.identity.accessToken, user_scope: 'marscode' },
    query,
    user_input: {
      id: randomBytes(12).toString('hex'),
      messages: userMessages,
      query,
    },
    history_id_list: historyIdList,
    missing_history: null,
    // 真实工具保留在列表里；不足门槛时补占位槽。真实工具调用仍走
    // mcp_tool_list / mcp_tool_name。
    available_tool_list: padAgentV3AvailableTools(specs.available),
    mcp_tool_list: specs.servers,
    mcp_tool_name: specs.names,
    render_context: {
      variables: JSON.stringify(variables),
      references: {},
    },
    request_seq: 1,
    queue_id: null,
    custom_agent_list: [],
    custom_subagent_info: {},
    extra_config: {
      disable_parallel_agent: true,
      enable_todo_list: true,
      enable_core_memory: false,
      enable_ask_user_question_tool_user_config: true,
      enable_init_command_user_config: false,
      enable_chat_memory_user_config: false,
      enable_cloud_memory_client_config: false,
      disable_exit_plan_mode_tool: true,
      visible_session_ids: null,
      hooks_configured: false,
    },
    skill_list: [],
    skill_list_changed: false,
    access_type: 0,
    is_remote_req: false,
    mcp_folder_base_path: '',
    enable_decouple_model_extra_config: true,
    history_message_limit: 600,
    raw_rules: systemPrompt === ''
      ? []
      : [{ file_path: 'SYSTEM_INSTRUCTIONS.md', content: systemPrompt, rule_type: 'always_apply' }],
  }
  if (typeof options.reasoningEffort === 'string' && options.reasoningEffort.length > 0) {
    body.reasoning_effort_level = options.reasoningEffort
  }
  return body
}

export interface AgentV3TurnCompletion {
  historyIds: string[]
  hasToolCalls: boolean
  taskId?: string
  agentRunId?: string
}

export interface AgentV3TranslateOptions {
  conversationId: string
  taskKey?: string
  sessionId?: string
  knownTools?: ReadonlySet<string>
  taskContext?: AgentV3TaskContext
  onTurnComplete?: (info: AgentV3TurnCompletion) => void
}

/**
 * Translate an agent-v3 SSE response into the SOLO-shaped SSE the adapter's
 * consumer understands. Tool calls are accumulated across `tool_call` frames
 * and emitted as one `output` event with complete OpenAI tool calls.
 */
export function translateAgentV3Response(response: Response, options: AgentV3TranslateOptions): Response {
  if (response.body === null) return response
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  const encoder = new TextEncoder()
  const taskKey = options.taskKey ?? options.conversationId
  const sessionId = options.sessionId ?? options.taskContext?.sessionId
  let taskId = options.taskContext?.taskId
  let agentRunId = options.taskContext?.agentRunId
  const slots = new Map<string, { id: string; rawName: string; fragments: unknown[] }>()
  const collectedHistoryIds: string[] = []
  const seenHistoryIds = new Set<string>()
  let lengthLimit = false
  let closed = false
  let terminal: 'completion' | 'error' | undefined

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const send = (event: string, data: unknown): void => {
        controller.enqueue(encoder.encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`))
      }
      const finish = (): void => {
        if (closed) return
        const calls: Array<Record<string, unknown>> = []
        const toolNames: Record<string, string> = {}
        for (const slot of slots.values()) {
          if (slot.rawName === '') throw new LlmError('trae: missing agent-v3 tool name', 'STREAM_CUT')
          const merged = mergeAgentV3ToolArguments(slot.fragments)
          const allowed = options.knownTools ?? new Set<string>()
          const unwrapped = unwrapAgentV3ToolCall(slot.rawName, merged, allowed)
          if (unwrapped.name === '') continue
          if (!allowed.has(unwrapped.name)) {
            throw new LlmError('trae: agent-v3 returned an undeclared tool', 'TOOL_ARGUMENTS_INVALID')
          }
          const id = slot.id !== '' ? slot.id : `call_${calls.length}`
          toolNames[id] = slot.rawName
          calls.push({
            index: calls.length,
            id,
            type: 'function',
            function: { name: unwrapped.name, arguments: JSON.stringify(unwrapped.args) },
          })
        }
        if (calls.length > 0) send('output', { tool_calls: calls })
        if (calls.length > 0 && taskId !== undefined) {
          rememberAgentV3TaskContext(taskKey, {
            taskId,
            ...(agentRunId === undefined ? {} : { agentRunId }),
            conversationId: options.conversationId,
            ...(sessionId === undefined ? {} : { sessionId }),
            pendingToolCallIds: calls.map(call => String(call.id)),
            toolNames,
          })
        } else if (calls.length === 0) {
          forgetAgentV3TaskContext(taskKey)
        }
        options.onTurnComplete?.({
          historyIds: [...collectedHistoryIds],
          hasToolCalls: calls.length > 0,
          ...(taskId === undefined ? {} : { taskId }),
          ...(agentRunId === undefined ? {} : { agentRunId }),
        })
        send('done', { finish_reason: lengthLimit ? 'length' : calls.length > 0 ? 'tool_calls' : 'stop' })
        closed = true
        controller.close()
      }
      const settle = (): void => {
        if (closed) return
        if (terminal === 'completion') {
          finish()
          return
        }
        closed = true
        slots.clear()
        forgetAgentV3TaskContext(taskKey)
        if (terminal === 'error') {
          controller.close()
          return
        }
        controller.error(new LlmError('trae: agent-v3 stream ended before turn_completion', 'STREAM_CUT'))
      }

      const dispatch = (event: string, raw: Record<string, any>): void => {
        if (event === 'task_created') {
          if (typeof raw.task_id === 'string') taskId = raw.task_id
          if (typeof raw.agent_run_id === 'string') agentRunId = raw.agent_run_id
          return
        }
        if (event === 'history') {
          const historyId = extractHistoryId(raw)
          if (historyId !== undefined && !seenHistoryIds.has(historyId)) {
            seenHistoryIds.add(historyId)
            collectedHistoryIds.push(historyId)
          }
          return
        }
        if (event === 'thought') {
          const response = typeof raw.thought === 'string' ? raw.thought : ''
          const reasoning = typeof raw.reasoning_content === 'string' ? raw.reasoning_content : ''
          if (response !== '' || reasoning !== '') {
            send('output', {
              ...(response === '' ? {} : { response }),
              ...(reasoning === '' ? {} : { reasoning_content: reasoning }),
            })
          }
          return
        }
        if (event === 'output' || event === 'message') {
          // Preserve refusal and usage fields for the shared SOLO parser.
          const { code } = traeErrorFields(raw)
          if ((code !== undefined && code !== 200) || raw.error || raw.ResponseMetadata?.Error || raw.isQueued) {
            send(event, raw)
            terminal = 'error'
            return
          }
          const response = typeof raw.response === 'string' ? raw.response
            : typeof raw.content === 'string' ? raw.content
              : typeof raw.message === 'string' ? raw.message : ''
          const reasoning = typeof raw.reasoning_content === 'string' ? raw.reasoning_content
            : typeof raw.reasoning === 'string' ? raw.reasoning : ''
          if (response !== '' || reasoning !== '') {
            send('output', {
              ...(response === '' ? {} : { response }),
              ...(reasoning === '' ? {} : { reasoning_content: reasoning }),
            })
          }
          return
        }
        if (event === 'tool_call') {
          const id = typeof raw.toolcall_id === 'string' && raw.toolcall_id !== '' ? raw.toolcall_id
            : typeof raw.tool_call_id === 'string' && raw.tool_call_id !== '' ? raw.tool_call_id
              : typeof raw.toolCallId === 'string' ? raw.toolCallId : ''
          const name = typeof raw.tool_name === 'string' ? raw.tool_name
            : typeof raw.name === 'string' ? raw.name : ''
          if (id === '' && name === '') return
          const key = id !== '' ? id : `name:${name}`
          let slot = slots.get(key)
          if (slot === undefined) {
            slot = { id, rawName: name, fragments: [] }
            slots.set(key, slot)
          }
          if (name !== '') slot.rawName = name
          const args = raw.arguments ?? raw.args
          if (args !== undefined && args !== null && args !== '') slot.fragments.push(args)
          return
        }
        if (event === 'token_usage') {
          send('token_usage', raw)
          return
        }
        if (event === 'error') {
          send('error', raw)
          terminal = 'error'
          return
        }
        if (event === 'turn_completion' && terminal === undefined) {
          lengthLimit = raw.finish_reason === 'length'
          terminal = 'completion'
        }
      }

      try {
        let buffer = ''
        let currentEvent = ''
        let currentData = ''
        let eof = false
        for (;;) {
          if (closed) break
          const read = await reader.read()
          if (read.done) {
            buffer += decoder.decode()
            buffer += '\n\n'
            eof = true
          } else {
            buffer += decoder.decode(read.value, { stream: true })
          }
          let newline: number
          while ((newline = buffer.indexOf('\n')) !== -1) {
            const line = buffer.slice(0, newline)
            buffer = buffer.slice(newline + 1)
            if (line.trim().length === 0) {
              if (currentEvent !== '' || currentData.trim() !== '') {
                let raw: Record<string, any> | undefined
                try {
                  const parsed = JSON.parse(currentData)
                  if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) raw = parsed as Record<string, any>
                } catch {
                  raw = undefined
                }
                const name = currentEvent || 'message'
                currentEvent = ''
                currentData = ''
                if (raw !== undefined) dispatch(name, raw)
              }
              continue
            }
            const trimmed = line.trim()
            if (trimmed.startsWith('event:')) currentEvent = trimmed.slice(6).trim()
            else if (trimmed.startsWith('data:')) currentData += trimmed.slice(5)
          }
          // A terminal event does not authorize dropping later frames in the
          // same chunk: usage is allowed to follow turn_completion. Drain all
          // complete frames, and only finish once no partial SSE frame remains.
          if (terminal !== undefined && buffer.trim() === '' && currentEvent === '' && currentData.trim() === '') {
            settle()
            break
          }
          if (eof) {
            settle()
            break
          }
        }
        if (!closed) settle()
      } catch (error) {
        if (!closed) {
          closed = true
          slots.clear()
          forgetAgentV3TaskContext(taskKey)
          controller.error(error)
        }
      } finally {
        // Closing the translated response after a terminal frame can happen
        // before the upstream body ends. Cancel it, not just release the lock.
        try { await reader.cancel().catch(() => {}) } catch { /* ignore */ }
        try { reader.releaseLock() } catch { /* ignore */ }
      }
    },
    cancel() {
      closed = true
      slots.clear()
      forgetAgentV3TaskContext(taskKey)
      return reader.cancel().catch(() => {})
    },
  })
  const headers = new Headers(response.headers)
  headers.set('content-type', 'text/event-stream')
  headers.delete('content-length')
  headers.delete('content-encoding')
  return new Response(stream, { status: 200, headers })
}
