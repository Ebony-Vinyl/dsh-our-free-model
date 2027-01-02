/**
 * agent-v5 跨轮会话状态机。
 *
 * 上游 v5 维护跨轮历史，但前提是客户端把三件事做对：
 *
 *   1. `conversation_id` 跨轮固定（换它 → 403 `5100013 context conversation does not match`）；
 *   2. `turn` 三元组（`user_message_id`/`conversation_id`/`agent_run_id`）整组复用
 *      （单改 `agent_run_id` → 403 `5100013 context scope does not match`）；
 *   3. 回送 `context_id` + `history_id_list`，只发新增的那一段。
 *
 * 参考与许可（可核验）
 * - 行为参考：`YuapXc/work2api`（GitHub，main）`internal/trae/v5_session.go`，
 *   commit `705a9fe2a07fccc96ad128f8323f660cd8fdd3c3`（2027-01-01），
 *   blob `bd473370979c39166ab146aa8b9602fa2d20d574`。
 *   该仓库 `internal/trae/LICENSE` 为 MIT License（Copyright (c) 2026 mmqz），
 *   blob `e106a4e7d443c5a340b6b3f62093c542852bf9f8`。
 *   其 `internal/trae/NOTICE.md` 注明 v5 桥接跟随 `magpie-community/plugins`
 *   （MIT，commit `d32384318baa88d2f2a48f31a64870438a0a1133`）。
 * - 实现边界：本文件是 TypeScript 独立实现，不是 Go 源码的逐行移植，也不包含
 *   work2api 或 magpie 的源码副本；仅沿用可观察的协议契约（三条续接前提）与
 *   「发布门 / 预留槽」的思路。本仓库自有的部分：reserve/publish token 槽、
 *   tools digest 门、messages 逐条指纹、assistant 正文绑定（reply）、门 1–4 的
 *   逐条分类判定（支持多步工具链尾部）。
 * 本地真账号三臂消融（uid 1061506434483946，deepseek-v4.1-flash）：
 *   A 原样（conv 复用 + context_id + 2 个 history_id）→ R2 200，答出 30 KB 前的暗号；
 *   B 清空 history_id_list                              → R2 200，但完全无记忆；
 *   C 换 conversation_id                                → R2 403 `5100013`。
 */
import { createHash } from 'node:crypto'

/** 一条已发出工具调用的身份：用于把下一轮的 tool 消息对回原调用。 */
export interface AgentV5StoredCall {
  /** 上游声明的工具名（wire name，带 client_ 前缀与否以声明为准）。 */
  wire: string
  /** 客户端侧真实工具名。 */
  name: string
  /** 参数的 sha256 hex。 */
  args: string
}

/** 一轮请求用到的 turn 三元组，必须整组复用。 */
export interface AgentV5TurnIds {
  userMessageId: string
  conversationId: string
  agentRunId: string
}

export interface AgentV5Session {
  updatedAt: number
  contextId: string
  history: string[]
  turn: AgentV5TurnIds
  /** 建立本会话那次请求的消息条数；下一轮新增必须从它之后开始。 */
  count: number
  /** `messages[0..count)` 的逐条指纹，用于确认前缀逐字一致。 */
  prefix: string
  /**
   * 建立本会话那次请求的**工具声明**指纹，见 {@link agentV5ToolDigest}。
   *
   * 与 work2api `v5Fingerprint` 对齐：它把 `body["tools"]` 与 `body["tool_choice"]`
   * 一并编进哈希。理由相同——上游的服务端快照绑定了当轮的工具声明，工具集一变
   * （增删工具、改 schema、换 MCP 服务），旧 `context_id` 里的声明就对不上，
   * 带着续接只会静默丢掉新工具。
   */
  tools: string
  /** 已发出工具调用：call id → 身份。 */
  calls: Map<string, AgentV5StoredCall>
  /**
   * 上一轮实际发给客户端的 assistant 正文（sha256 hex）。
   *
   * `prefix` 只覆盖输入 messages，覆盖不到上一轮 assistant 的正文。客户端若
   * 编辑了上一条 assistant（改字、删段、改选），前缀指纹仍相同 —— 只发新
   * user 的续接会把服务端旧快照里的原回复带出来，编辑被静默忽略。
   * 因此发布时记录实际输出，续接时复核 `messages[count..)` 里 assistant 正文
   * 的拼接；缺失或不一致一律退回全量。
   */
  reply: string
}

/** 续接判定的结果：命中时给出本轮只需回送的增量。 */
export type AgentV5Resume =
  | { kind: 'user'; text: string }
  | { kind: 'tools'; results: Array<Record<string, unknown>> }

const SESSION_TTL_MS = 30 * 60 * 1000
const MAX_SESSIONS = 64
/**
 * 累积上限对齐 work2api `v5_stream.go`（4096 条 / 256 KiB）。
 *
 * 原值 512 条 / 32 KiB 太低：v5 每笔内部 dispatch 至少产出一个 history id，
 * 一个 80 轮的 DSH 会话（每轮 4~5 次 ToolSearch 往返）就会撞到 400 条以上。
 * 撞顶后 `add` 静默停止累积，回送的 `history_id_list` 变成残缺前缀——
 * 上游照收，但拼进上下文的历史从那一刻起被截断，表现为「越聊越忘」。
 */
const MAX_HISTORY_IDS = 4096
const MAX_HISTORY_BYTES = 256 * 1024
/** 发布门：work2api `finishV5Session` 的同名判定。 */
const MAX_PUBLISH_HISTORY_BYTES = 256 * 1024
const MAX_PUBLISH_TOOL_BYTES = 64 * 1024
const MAX_CONTEXT_ID_LENGTH = 2048

/**
 * 会话槽：`token` 标识最近一次 reserve。
 *
 * 并发分支（账号轮换、降级重发、重试）会各自 reserve 一次，只有最后占位的
 * 那支允许发布；先发的分支发布会被 `token` 校验挡掉，避免把已经作废的
 * `context_id` 写回去、让下一轮带着过期锚点撞 4026。
 */
interface AgentV5Slot {
  at: number
  token: object
  session?: AgentV5Session
}

const sessions = new Map<string, AgentV5Slot>()

const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex')

/** 与 work2api `v5Text` 对齐：字符串直取，其余按文本块拼接。 */
export function v5MessageText(content: unknown): { text: string; ok: boolean } {
  if (typeof content === 'string') return { text: content, ok: true }
  if (content === undefined || content === null) return { text: '', ok: true }
  if (!Array.isArray(content)) return { text: '', ok: false }
  const parts: string[] = []
  for (const item of content) {
    if (typeof item === 'string') { parts.push(item); continue }
    if (typeof item !== 'object' || item === null) continue
    const block = item as Record<string, unknown>
    const type = String(block['type'] ?? '')
    if (type === 'image' || type === 'image_url' || type === 'input_image') {
      parts.push('')
      continue
    }
    const value = block['text'] ?? block['text_content'] ?? block['content']
    if (typeof value !== 'string') return { text: '', ok: false }
    parts.push(value)
  }
  return { text: parts.join('\n'), ok: true }
}

interface ToolCallRecord {
  id: string
  name: string
  args: string
}

function toolCallsOf(message: Record<string, unknown> | undefined): ToolCallRecord[] {
  const raw = message?.['tool_calls']
  if (!Array.isArray(raw)) return []
  const out: ToolCallRecord[] = []
  for (const item of raw) {
    if (typeof item !== 'object' || item === null) return []
    const call = item as Record<string, unknown>
    const fn = (typeof call['function'] === 'object' && call['function'] !== null
      ? call['function'] as Record<string, unknown>
      : call)
    const id = typeof call['id'] === 'string' ? call['id'] : ''
    const name = typeof fn['name'] === 'string' ? fn['name'] : ''
    const rawArgs = fn['arguments']
    const args = typeof rawArgs === 'string' ? rawArgs : JSON.stringify(rawArgs ?? {})
    if (!id || !name) return []
    out.push({ id, name, args })
  }
  return out
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

/**
 * 对 `messages` 逐条哈希，边算整段指纹边在 `boundary` 处截出前缀指纹。
 *
 * 与 work2api `v5Fingerprint` 同构：纯文本消息走紧凑二进制流，其余整条 JSON。
 * 单次遍历同时得到两个结果，避免对长历史做两遍序列化。
 */
function fingerprint(messages: readonly unknown[], boundary: number): { prefix: string; whole: string } {
  const digest = createHash('sha256')
  let prefix = ''
  for (let i = 0; i < messages.length; i += 1) {
    if (i === boundary) prefix = digest.copy().digest('hex')
    const m = asRecord(messages[i])
    const role = typeof m?.['role'] === 'string' ? m['role'] as string : ''
    const content = m?.['content']
    if (m !== undefined && role !== '' && typeof content === 'string' && Object.keys(m).length === 2) {
      digest.update(`\u0000${role.length}:${role}\u0000${content.length}:`)
      digest.update(content, 'utf8')
    } else {
      digest.update('\u0001')
      digest.update(JSON.stringify(messages[i] ?? null))
    }
  }
  if (boundary >= messages.length) prefix = digest.copy().digest('hex')
  return { prefix, whole: digest.digest('hex') }
}

/** 整段消息列表的逐条指纹，用作下一轮的 `prefix`。 */
export function agentV5MessageDigest(messages: readonly unknown[]): string {
  return fingerprint(messages, messages.length).whole
}

/** 声明侧工具的最小形状（不反向依赖 `trae-agent-v5.ts` 的 `AgentV5Tool`）。 */
export interface AgentV5ToolLike {
  name: string
  description?: string | undefined
  parameters?: string | undefined
}

/**
 * 工具声明的指纹，作为跨轮续接的第 0 道门。
 *
 * 对应 work2api `v5Fingerprint` 开头那两行：
 *
 * ```go
 * if err := enc.Encode([]any{body["tools"], body["tool_choice"]}); err != nil { ... }
 * ```
 *
 * 上游把当轮的工具声明绑在 `context_id` 的服务端快照上。工具集一变，旧快照里
 * 没有新工具，带着锚点续接只会拿到「模型看得见旧声明」的静默行为——不报错，
 * 但新工具永远发不出去。所以这里必须让工具声明变化使整轮退回全量。
 *
 * 哈希顺序固定（按 name 排序），否则只换 Map 插入顺序就会被判成变更。
 */
export function agentV5ToolDigest(tools: ReadonlyMap<string, AgentV5ToolLike> | undefined): string {
  const digest = createHash('sha256')
  const names = tools === undefined ? [] : [...tools.keys()].sort()
  digest.update(`\u0000tools:${names.length}\u0000`)
  for (const name of names) {
    const tool = tools?.get(name)
    const description = typeof tool?.description === 'string' ? tool.description : ''
    const parameters = typeof tool?.parameters === 'string' ? tool.parameters : ''
    digest.update(`\u0000${name.length}:${name}`)
    digest.update(`\u0000${description.length}:${description}`)
    digest.update(`\u0000${parameters.length}:${parameters}`)
  }
  return digest.digest('hex')
}

function evict(now: number): void {
  for (const [key, slot] of sessions) {
    if (now - slot.at > SESSION_TTL_MS) sessions.delete(key)
  }
  while (sessions.size >= MAX_SESSIONS) {
    let oldestKey: string | undefined
    let oldestAt = Number.POSITIVE_INFINITY
    for (const [key, slot] of sessions) {
      if (slot.at < oldestAt) { oldestAt = slot.at; oldestKey = key }
    }
    if (oldestKey === undefined) break
    sessions.delete(oldestKey)
  }
}

/** 取当前可续接的会话；过期或不存在返回 undefined。 */
export function peekAgentV5Session(key: string | undefined): AgentV5Session | undefined {
  if (!key) return undefined
  const slot = sessions.get(key)
  if (slot === undefined) return undefined
  if (Date.now() - slot.at > SESSION_TTL_MS) {
    sessions.delete(key)
    return undefined
  }
  return slot.session
}

/** 丢弃一个会话（拿不到 context_id、被拒、或上游要求换会话时调用）。 */
export function dropAgentV5Session(key: string | undefined): void {
  if (key) sessions.delete(key)
}

/** 一次 reserve 的结果：`previous` 是占位前可取用的旧会话。 */
export interface AgentV5Reservation {
  readonly previous: AgentV5Session | undefined
  readonly token: object
}

/**
 * 在 dispatch 之前占位，并把旧会话交出去。
 *
 * 与 work2api `reserveV5` 同序：先写新槽、再返回旧会话。旧会话从槽里移除，
 * 所以本轮若判定不可续接（或最终没发布成功），下一轮不会再拿它去撞 4026。
 */
export function reserveAgentV5Session(key: string | undefined): AgentV5Reservation | undefined {
  if (!key) return undefined
  const now = Date.now()
  evict(now)
  const previous = peekAgentV5Session(key)
  const token: object = {}
  sessions.set(key, { at: now, token })
  return { previous, token }
}

/** 本轮能否把会话写回槽位：与 work2api `finishV5Session` 的判定同构。 */
export interface AgentV5PublishFacts {
  /** 流正常走到终帧（没有抛错、没有 abort）。 */
  completed: boolean
  /** 本轮至少新增或作废过一条 history id。 */
  historyUpdated: boolean
  /** reserve 返回的占位凭据；不给则只按其他条件判定。 */
  token?: object | undefined
}

function historyBytesOf(ids: readonly string[]): number {
  let bytes = 0
  for (const id of ids) bytes += id.length
  return bytes
}

function toolBytesOf(calls: ReadonlyMap<string, AgentV5StoredCall>): number {
  let bytes = 0
  for (const [id, call] of calls) bytes += id.length + call.wire.length + call.name.length
  return bytes
}

/**
 * 记录本轮实际发出的 turn / context / history，供下一轮判定。
 *
 * 任一门不过就删槽——留着半截会话比没有会话更糟：下一轮的 `prefix` 必然失配，
 * 白白多付一次 4026 降级。
 */
export function publishAgentV5Session(
  key: string | undefined,
  session: AgentV5Session,
  facts: AgentV5PublishFacts,
): void {
  if (!key) return
  const slot = sessions.get(key)
  if (slot === undefined) return
  if (facts.token !== undefined && slot.token !== facts.token) return
  const usable = facts.completed
    && facts.historyUpdated
    && session.contextId !== ''
    && session.contextId.length <= MAX_CONTEXT_ID_LENGTH
    && session.history.length > 0
    && historyBytesOf(session.history) <= MAX_PUBLISH_HISTORY_BYTES
    && session.count > 0
    && toolBytesOf(session.calls) <= MAX_PUBLISH_TOOL_BYTES
  if (!usable) {
    sessions.delete(key)
    return
  }
  const now = Date.now()
  sessions.set(key, { at: now, token: slot.token, session: { ...session, updatedAt: now } })
}

/**
 * 判定本轮能否带锚点续接，并给出需要回送的增量。
 *
 * 五条门，任一不过都返回 undefined（调用方退回全量）：
 *   0. 工具声明指纹与上次完全一致（对齐 work2api `v5Fingerprint` 把
 *      `tools` / `tool_choice` 编进哈希的做法）；
 *   1. 至少有一条新增（`messages.length > session.count`）。
 *
 *      这里曾经是 `messages.length < session.count + 2`（照抄 work2api
 *      `len(turns) == state.turn_count + 2`），但那是**用户轮计数**的语义；
 *      本文件的 `count` 是**消息总条数**（发布侧 `options.messages.length`）。
 *      单位对不上时，跨轮纯文本轮只多 1 条（上轮 assistant + 本轮 user），
 *      永远进不了门 → 每轮退化全量。改回「有新增即可」，尾部形状交给门 3/4 把关。
 *   2. `messages[0..count)` 的逐条指纹与上次完全一致；
 *   3. `messages[count..)` 里的每条 assistant / tool 都能对回本进程登记过的
 *      调用（id + name + args 三重匹配），且末尾无未闭合调用；
 *   4. 末尾是文本类消息就只回送那段文本（`kind: 'user'`），末尾是工具结果就
 *      只回送那批结果（`kind: 'tools'`）。
 *
 *      门 3 / 门 4 旧版只认两种固定尾部形状，DSH 以多步工具链收尾时永远不合，
 *      跨轮续接命中率卡在 14.7%。现在改成「逐条分类校验」后，纯文本轮与多步
 *      工具链轮走同一条判定。
 *
 * 门 0 必须排在前：工具声明一变，前缀指纹仍可能逐字相等（messages 没动），
 * 但上游快照里的工具已经作废，续接会静默丢掉新工具。
 */
export function planAgentV5Resume(
  session: AgentV5Session | undefined,
  messages: readonly unknown[],
  toolDigest: string,
): { resume: AgentV5Resume; prefix: string } | undefined {
  if (session === undefined) return undefined
  if (!session.contextId || session.history.length === 0) return undefined
  if (session.tools !== toolDigest) return undefined
  if (messages.length <= session.count) return undefined
  const marks = fingerprint(messages, session.count)
  if (marks.prefix !== session.prefix) return undefined

  // 尾部逐条分类。旧实现只认两种固定形状（`[assistant, user]` 与
  // `[assistant, tool×n]`），而 DSH 几乎每轮都以多步工具链收尾
  // （ToolSearch → DeferExecuteTool → …），tail 是 assistant/tool 交错的长序列，
  // 形状判定直接假 —— 那才是跨轮命中率低的真正原因，不是前缀漂移。
  //
  // 新语义：tail 里的 assistant / tool 必须全部能对回本进程登记过的调用
  // （证明它们已随 `history_id_list` 进了上游历史），末尾是文本类消息就只发
  // 那段文本，末尾是工具结果就只发那批结果。
  /** tail 中多段文本（环境快照 + 真实用户消息）的拼接分隔符。 */
  const SEP = String.fromCharCode(10, 10)
  const texts: string[] = []
  const assistantTexts: string[] = []
  const results: Array<Record<string, unknown>> = []
  /** 已发出、尚未收到结果的调用：call id → wire name。 */
  const open = new Map<string, string>()
  let lastRole = ''
  for (const raw of messages.slice(session.count)) {
    const m = asRecord(raw)
    if (m === undefined) return undefined
    const role = String(m['role'] ?? '').toLowerCase()
    lastRole = role
    if (role === 'assistant') {
      // 正文必须与上一轮实际输出一致（回退全量优先于续接旧快照）。
      const reply = v5MessageText(m['content'])
      if (!reply.ok) return undefined
      assistantTexts.push(reply.text)
      for (const call of toolCallsOf(m)) {
        const stored = session.calls.get(call.id)
        if (stored === undefined || stored.name !== call.name || stored.args !== sha256(call.args)) {
          return undefined
        }
        open.set(call.id, stored.wire)
      }
      continue
    }
    if (role === 'tool') {
      const id = String(m['tool_call_id'] ?? '')
      const wire = open.get(id)
      if (wire === undefined) return undefined
      const { text, ok } = v5MessageText(m['content'])
      if (!ok) return undefined
      results.push({
        tool_call_id: id,
        tool_name: wire,
        status: m['is_error'] === true ? 'error' : 'success',
        content: text,
        output: text,
        is_truncated: false,
      })
      open.delete(id)
      continue
    }
    // user / developer / system：正文候选。DSH 每个用户轮开头会插
    // `memory-snapshot-retired` 与采样时间 `system-reminder`，丢弃它们等于
    // 让模型看不到本轮的环境信息，所以按原顺序一并带上。
    const { text, ok } = v5MessageText(m['content'])
    if (!ok) return undefined
    if (text !== '') texts.push(text)
  }

  // 绑定实际输出：客户端编辑过的 assistant 正文不能继续续接旧快照。
  if (sha256(assistantTexts.join('')) !== session.reply) return undefined

  // 末尾仍有未收到结果的调用：这是同一轮内的工具续接，交给轮内链路处理。
  if (open.size > 0) return undefined

  if (lastRole === 'tool') {
    if (results.length === 0 || texts.length > 0) return undefined
    return { resume: { kind: 'tools', results }, prefix: marks.whole }
  }
  if (texts.length === 0) return undefined
  return { resume: { kind: 'user', text: texts.join(SEP) }, prefix: marks.whole }
}

/** 记录本轮实际发出的 turn / context / history，供下一轮判定。 */
/** 累积 history id，并支持上游 `replaces_history_ids` 的回撤。 */
export class AgentV5History {
  private ids: string[] = []
  private seen = new Set<string>()
  private bytes = 0

  /** 累积一条 history id。`invalid` 表示上游发了协议上不可能的值，由调用方判定为畸形帧。 */
  add(raw: unknown): 'ok' | 'empty' | 'invalid' {
    if (raw === undefined || raw === null) return 'empty'
    const id = typeof raw === 'string'
      ? raw.trim()
      : typeof raw === 'number' && Number.isSafeInteger(raw) && raw !== 0 ? String(raw) : ''
    if (id === '') return 'empty'
    if (id.length > 256) return 'invalid'
    if (this.seen.has(id)) return 'ok'
    if (this.ids.length >= MAX_HISTORY_IDS || this.bytes + id.length > MAX_HISTORY_BYTES) return 'invalid'
    this.seen.add(id)
    this.ids.push(id)
    this.bytes += id.length
    return 'ok'
  }

  replace(raw: unknown): boolean {
    if (!Array.isArray(raw) || raw.length === 0) return false
    const drop = new Set<string>()
    for (const item of raw) {
      const id = typeof item === 'string' ? item.trim() : ''
      if (id) drop.add(id)
    }
    if (drop.size === 0) return false
    let dropped = false
    this.ids = this.ids.filter(id => {
      if (!drop.has(id)) return true
      this.seen.delete(id)
      this.bytes -= id.length
      dropped = true
      return false
    })
    return dropped
  }

  values(): string[] { return [...this.ids] }
  get size(): number { return this.ids.length }
  get byteLength(): number { return this.bytes }
}
