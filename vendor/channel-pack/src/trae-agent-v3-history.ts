/**
 * One adapter per host/profile. A trusted host session owns exactly one live
 * reservation. Taking it consumes the old snapshot before any asynchronous
 * work. Only a terminal accepted by the host can publish the next baseline.
 */
import { createHash, randomBytes } from 'node:crypto'
import type { AgentV3TaskContext } from './trae-agent-v3.js'

const TTL = 30 * 60_000
const MAX_SESSIONS = 512
const MAX_DIAGNOSTIC_MESSAGES = 128
const freshId = () => randomBytes(12).toString('hex')
type Message = Record<string, unknown>

export class AgentHistoryIds {
  private readonly ids = new Set<string>()
  private bytes = 0
  valid = true

  add(raw: unknown): void {
    if (!this.valid) return
    const id = typeof raw === 'string' ? raw.trim() : Number.isSafeInteger(raw) && raw !== 0 ? String(raw) : ''
    if (this.ids.has(id)) return
    const size = Buffer.byteLength(id)
    if (!size || size > 256 || this.ids.size >= 512 || this.bytes + size > 32_768) {
      this.valid = false
      this.ids.clear()
      return
    }
    this.bytes += size
    this.ids.add(id)
  }

  values(): string[] { return [...this.ids] }
}

interface Snapshot {
  ids: string[]
  covered: number
  prefix: string
  conversation: string
  logged: boolean
  diagnostics: string[]
}

interface Session {
  account: string
  sessionId: string
  uses: number
  updated: number
  lastMismatchAt?: number
  snapshot?: Snapshot
  task?: AgentV3TaskContext
  /** 工具任务续接期间已累积的 history id，最终 stop 时并入 snapshot。 */
  taskHistoryIds?: string[]
  /** 工具任务续接期间 history id 已失效时，禁止最终 stop 发布不完整基线。 */
  taskHistoryInvalid?: boolean
}
interface Reservation {
  previous?: Session
  current?: Session
  valid: () => boolean
}

function fingerprint(messages: readonly Message[], semantics: string): string {
  return createHash('sha256').update(semantics).update(JSON.stringify(messages)).digest('hex')
}

// #1490: bounded in-memory per-message digests are useful for identifying
// compaction. They never authorize reusing a partial or rewritten prefix.
function messageDigest(message: Message): string {
  return createHash('sha256').update(JSON.stringify(message)).digest('hex')
}

export class AgentV3History {
  private readonly sessions = new Map<string, Reservation>()

  open(id: string, concurrent: boolean): Reservation | undefined {
    const previous = this.sessions.get(id)?.current
    this.sessions.delete(id)
    if (concurrent) return undefined
    const now = Date.now()
    const lease: Reservation = {
      previous: previous && now - previous.updated < TTL ? previous : undefined,
      valid: () => this.sessions.get(id) === lease,
    }
    this.sessions.set(id, lease)
    if (this.sessions.size > MAX_SESSIONS) this.sessions.delete(this.sessions.keys().next().value!)
    return lease
  }
}

export interface AgentV3PlanOptions {
  lease?: Reservation
  account: string
  baseSession?: string
  baseConversation: string
  incremental: boolean
  messages: readonly Message[]
  semantics: string
  pureText: boolean
  toolResults: readonly { toolCallId: string }[]
  retry: boolean
  warn?: (message: string) => void
}

/** Version and baseline are captured together. No lookup of "latest" history at commit time. */
export function planAgentV3Turn(options: AgentV3PlanOptions) {
  const { lease, account, baseSession, incremental, messages, semantics, pureText, retry } = options
  const reusable = !!account && lease !== undefined && lease.valid()
  const previous = reusable && !retry && lease.previous?.account === account ? lease.previous : undefined
  // A second dispatch (e.g. account rotation) cannot recover the consumed baseline.
  if (lease) lease.previous = undefined
  const task = previous?.task && options.toolResults.some(result =>
    previous.task!.pendingToolCallIds.includes(result.toolCallId)) ? previous.task : undefined
  const snapshot = incremental && pureText && !task ? previous?.snapshot : undefined
  const tail = snapshot ? messages.slice(snapshot.covered) : []
  const resume = snapshot && tail.length > 0 && tail.every(m => m.role === 'user')
    && snapshot.prefix === fingerprint(messages.slice(0, snapshot.covered), semantics) ? snapshot : undefined
  const conversationId = task?.conversationId ?? resume?.conversation
    ?? (incremental ? freshId() : options.baseConversation)
  const rotate = retry || (incremental && !resume && !task) || (previous?.uses ?? 0) >= 3
  const sessionId = task?.sessionId ?? (rotate ? freshId() : previous?.sessionId ?? baseSession ?? freshId())
  const ids = new AgentHistoryIds()
  for (const id of (task ? previous?.taskHistoryIds ?? [] : resume?.ids ?? [])) ids.add(id)
  const baseIds = ids.values()
  const state: Session = {
    account, sessionId, uses: task ? previous!.uses : rotate ? 1 : (previous?.uses ?? 0) + 1, updated: Date.now(),
    lastMismatchAt: previous?.lastMismatchAt,
    ...(task && previous?.taskHistoryInvalid ? { taskHistoryInvalid: true } : {}),
  }
  if (snapshot && !resume && (state.lastMismatchAt === undefined || state.updated - state.lastMismatchAt >= TTL)) {
    state.lastMismatchAt = state.updated
    const mismatch = snapshot.diagnostics.findIndex((digest, index) =>
      index >= messages.length || messageDigest(messages[index]!) !== digest)
    const reason = mismatch < 0 ? '基线或新增消息不匹配' : `首处差异在第 ${mismatch + 1} 条`
    options.warn?.(`trae: agent-v3 历史已重建（${reason}，原消息数=${snapshot.covered}）`)
  }
  // Keep wire rotation accounting even on failure, but never retain a failed snapshot/task.
  if (reusable) lease.current = state
  let complete = false
  let pending: AgentV3TaskContext | undefined
  let answer = ''
  return {
    conversationId, sessionId, task,
    messages: resume ? tail : messages,
    historyIds: baseIds,
    translate: {
      conversationId,
      onHistory: (id: unknown) => ids.add(id),
      onComplete(context?: AgentV3TaskContext) {
        complete = true
        pending = context
      },
      onError() {
        complete = false
        pending = undefined
      },
    },
    block(block: { type: string; text?: string }) {
      if (block.type === 'text') answer += block.text ?? ''
    },
    accept(kind: string) {
      if (!complete || !lease?.valid() || lease.current !== state) return
      state.updated = Date.now()
      if (kind === 'tool-calls' && pending) {
        state.task = { ...pending, sessionId }
        if (ids.valid) state.taskHistoryIds = ids.values()
        else state.taskHistoryInvalid = true
        return
      }
      // 工具调用会话在最终 stop 时同样保存增量基线：wireMessages 含 assistant
      // tool_calls 与 tool 结果，下一轮只追加新的 user 消息即可续传。
      if (!incremental || !pureText || pending || state.taskHistoryInvalid || !answer.trim() || kind !== 'stop') return
      const merged = ids.values()
      if (!ids.valid || merged.length <= baseIds.length) return
      const baseline = [...messages, { role: 'assistant', content: answer }]
      state.snapshot = {
        ids: merged,
        covered: baseline.length,
        prefix: fingerprint(baseline, semantics),
        diagnostics: baseline.slice(0, MAX_DIAGNOSTIC_MESSAGES).map(messageDigest),
        conversation: conversationId,
        logged: !!resume,
      }
      if (resume && !resume.logged) {
        options.warn?.(`trae: agent-v3 增量续传已生效（history_ids=${baseIds.length}，本次只发 ${tail.length} 条消息）`)
      }
    },
  }
}

export type AgentV3Lease = ReturnType<AgentV3History['open']>
export type AgentV3Plan = ReturnType<typeof planAgentV3Turn>
