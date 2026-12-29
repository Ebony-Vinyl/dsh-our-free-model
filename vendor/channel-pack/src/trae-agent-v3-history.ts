/**
 * agent-v3 历史快照增量续接（实验性，默认关闭）。
 *
 * 依据（真实账号实发确认）：v3 响应 `event:history` 帧的 `history_data.history_id`
 * 可以填进下一次请求的 `history_id_list`，`query` 只放新增消息，上游即接上全部
 * 历史。这样每轮不用重发整段 transcript：省积分、首包更快，也避开同一会话清空
 * history_id_list 全量重发触发的 `4000105 invalid request`。
 *
 * 风险：样本量小，仅在纯文本、连续用户轮次上尝试增量；工具轮、前缀变化或无法
 * 安全续接时自动换新 conversation_id 全量重建，避免模型失忆。
 */
import { createHash, randomBytes } from 'node:crypto'

export interface AgentV3HistorySnapshot {
  historyIds: string[]
  covered: number
  prefixHash: string
  updatedAt: number
}

export interface AgentV3HistoryPlan {
  historyIds: string[]
  /** 只包含新增消息，用于构造本轮 query 正文。 */
  messages: unknown[]
}

const snapshots = new Map<string, AgentV3HistorySnapshot>()
const rotations = new Map<string, { conversationId: string; updatedAt: number }>()
const MAX_ENTRIES = 1024
const MAX_HISTORY_IDS = 2000
const TTL_MS = 30 * 60 * 1000

function prune(now = Date.now()): void {
  for (const [key, value] of snapshots) {
    if (now - value.updatedAt > TTL_MS) snapshots.delete(key)
  }
  for (const [key, value] of rotations) {
    if (now - value.updatedAt > TTL_MS) rotations.delete(key)
  }
  while (snapshots.size > MAX_ENTRIES) snapshots.delete(snapshots.keys().next().value as string)
  while (rotations.size > MAX_ENTRIES) rotations.delete(rotations.keys().next().value as string)
}

function snapshotKey(uid: string, conversationId: string): string {
  return `${uid}:${conversationId}`
}

function rotationKey(uid: string, baseConversationId: string): string {
  return `${uid}:${baseConversationId}`
}

function prefixHash(messages: readonly unknown[]): string {
  return createHash('sha256').update(JSON.stringify(messages)).digest('hex')
}

function appendIds(base: readonly string[], add: readonly string[]): string[] {
  const seen = new Set<string>()
  const out: string[] = []
  for (const id of [...base, ...add]) {
    const value = String(id ?? '').trim()
    if (value === '' || seen.has(value)) continue
    seen.add(value)
    out.push(value)
  }
  return out.length > MAX_HISTORY_IDS ? out.slice(-MAX_HISTORY_IDS) : out
}

/** 当前活跃 conversation_id（可能因无法安全增量而轮换过）。 */
export function resolveAgentV3ConversationId(uid: string, baseConversationId: string): string {
  prune()
  return rotations.get(rotationKey(uid, baseConversationId))?.conversationId ?? baseConversationId
}

/** 丢弃旧快照并换新 conversation_id，下一轮全量重建。 */
export function rotateAgentV3ConversationId(uid: string, baseConversationId: string): string {
  prune()
  const previous = resolveAgentV3ConversationId(uid, baseConversationId)
  snapshots.delete(snapshotKey(uid, previous))
  const next = randomBytes(16).toString('hex')
  rotations.set(rotationKey(uid, baseConversationId), { conversationId: next, updatedAt: Date.now() })
  return next
}

export function hasAgentV3History(uid: string, conversationId: string): boolean {
  prune()
  const snapshot = snapshots.get(snapshotKey(uid, conversationId))
  return snapshot !== undefined && snapshot.historyIds.length > 0
}

/**
 * 判断本轮能否只发新增消息。只处理「已覆盖前缀未变 + 新增部分全是 user」的
 * 纯文本轮次；任何不满足的情况返回 undefined，由调用方全量重建。
 */
export function planAgentV3History(
  uid: string,
  conversationId: string,
  wireMessages: readonly unknown[],
): AgentV3HistoryPlan | undefined {
  prune()
  const snapshot = snapshots.get(snapshotKey(uid, conversationId))
  if (snapshot === undefined || snapshot.historyIds.length === 0) return undefined
  if (snapshot.covered <= 0 || snapshot.covered > wireMessages.length) return undefined
  if (snapshot.prefixHash !== prefixHash(wireMessages.slice(0, snapshot.covered))) return undefined
  const roleOf = (message: unknown): string =>
    String((message as Record<string, unknown>)?.role ?? '').trim().toLowerCase()
  let turnStart = wireMessages.length
  while (turnStart > 0 && roleOf(wireMessages[turnStart - 1]) === 'user') turnStart -= 1
  if (turnStart >= wireMessages.length) return undefined
  // 同一请求重放：上游历史里已有那次问答，只把最后一批用户消息再发一次。
  if (snapshot.covered === wireMessages.length) {
    return { historyIds: [...snapshot.historyIds], messages: wireMessages.slice(turnStart) }
  }
  // 新用户消息直接接在已覆盖前缀后（客户端丢了上一轮助手回复）。
  if (turnStart < snapshot.covered) {
    const tail = wireMessages.slice(snapshot.covered)
    if (tail.some(message => roleOf(message) !== 'user')) return undefined
    return { historyIds: [...snapshot.historyIds], messages: tail }
  }
  // 已覆盖前缀之后、最后一批用户消息之前，只能是上一轮助手回复（可省略）。
  for (let i = snapshot.covered; i < turnStart; i += 1) {
    if (roleOf(wireMessages[i]) !== 'assistant') return undefined
  }
  return { historyIds: [...snapshot.historyIds], messages: wireMessages.slice(turnStart) }
}

/** 响应成功收尾后写入快照；没有历史帧或本轮没有可见产出时清掉旧快照。 */
export function rememberAgentV3History(
  uid: string,
  conversationId: string,
  wireMessages: readonly unknown[],
  historyIds: readonly string[],
  incremental: boolean,
): void {
  prune()
  const key = snapshotKey(uid, conversationId)
  if (historyIds.length === 0) {
    snapshots.delete(key)
    return
  }
  const previous = incremental ? snapshots.get(key) : undefined
  const merged = appendIds(previous?.historyIds ?? [], historyIds)
  snapshots.set(key, {
    historyIds: merged,
    covered: wireMessages.length,
    prefixHash: prefixHash(wireMessages),
    updatedAt: Date.now(),
  })
}

export function forgetAgentV3History(uid: string, conversationId: string): void {
  snapshots.delete(snapshotKey(uid, conversationId))
}

/** 仅供测试重置内存状态。 */
export function resetAgentV3HistoryForTests(): void {
  snapshots.clear()
  rotations.clear()
}
