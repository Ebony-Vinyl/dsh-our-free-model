import type { StreamChunk } from '@deepseek-ai/dsh-llm'
import { setTimeout as sleep } from 'node:timers/promises'
import { discardResponseBody } from '../../../src/response-body.js'

/**
 * 从 TRAE 的**计费结算接口**补回「缓存命中」数字。
 *
 * ## 为什么需要回查（2026-12-11，PR 作者提供的两轮观测）
 *
 * TRAE 的 SSE `token_usage` 帧里 `cache_read_input_tokens` 可能为 0，但同一轮的
 * 计费账单（`/api/v1/commercial/get_session_usage`）会给出真实的 `cache_read_token`。
 * 实测数据（同一个 `session_id` 连打两轮）：
 *
 * | 轮次 | SSE `prompt_tokens` | SSE `cache_read_input_tokens` | 账单 `input_token` | 账单 `cache_read_token` |
 * |---|---|---|---|---|
 * | 1 | 1728 | 0 | 1728 | 0 |
 * | 2 | 1742 | 0 | 3470（累计） | **1664** |
 *
 * 也就是说：SSE 的 0 不代表「没命中缓存」，它只是**这个字段上游不填**。不查账单
 * 就等于把「命中 95%」长期显示成 0%，账本全按 cacheMiss 计价。
 *
 * ## 与 Go 端 `traework2api/internal/billing` 的关系
 *
 * 本文件是那份已验证实现的 TypeScript 移植，**对账模型逐条对齐**（见
 * {@link TraeBillingClient.fetchDelta}）。不照抄的部分及原因：
 *
 * - **不移植 `egresslimit` 注入**：插件的出站速率闸不在这一层（见 Go 侧
 *   `SetEgressLimiter` 的注释），回查请求直接走 `fetchImpl`。
 * - **串行化改用 per-key promise 链**：Node 单线程，没有 Go 的
 *   `sync.Mutex` 与分片需要；同一 key 的「登记 → 查询 → 提交」用链式
 *   promise 串起来，语义等价且不会因表满而失去互斥保证
 *   （Go 侧为此专门用固定分片锁，见其 `shardCount` 注释）。
 * - **总时限覆盖排队与重试**：仅在账单落后或明确为空时最多查三次。
 *
 * ## 安全性质（缺一不可，都是踩过坑的）
 *
 * 1. **不伪造**：账单与本地预期累计对不上就整条丢弃。宁可少报，也不能把别的
 *    turn 的缓存算到这轮头上 —— 账单按 `session_id` 累计，并发/重试会串账。
 * 2. **失败静默**：网络/鉴权/格式/空记录一律返回 `undefined`，调用方保留 SSE
 *    原值，主链路完全不受影响。只留低基数、限频的诊断计数。
 * 3. **有界并发**：同键排队计入上限，拿不到名额直接跳过。
 * 4. **同一截止时间**：排队、退避、网络和读取共用一个中止信号，调用方也可取消。
 */

/** 计费结算接口路径（与 Go 端 `billing.Path` 一致）。 */
export const TRAE_BILLING_PATH = '/api/v1/commercial/get_session_usage'

// 只在消息内容发完后回查。保留落账等待窗口，尾部附加等待总计不超过 1.5 秒。
export const TRAE_BILLING_TIMEOUT_MS = 1_500

/** 账单响应体上限。单条记录只有几百字节，给 256KB 足够。 */
const MAX_BODY_BYTES = 256 << 10

/** 回查并发上限（全局，跨会话共享）。 */
const MAX_CONCURRENT_LOOKUPS = 16

/**
 * 最多记住多少个会话的对账状态。
 *
 * 达到上限后**不再登记新会话**（也不淘汰：淘汰正在被持有的状态会丢血缘，
 * 让下轮的差值算错）。未登记的会话因此**持续不回填** —— 这是有意的安全降级：
 * 宁可长期不回填，也不乱记账。与 Go 端 `maxTracked` 同值同语义。
 */
const MAX_TRACKED_SESSIONS = 4096

/**
 * 一个会话最多挂多少待确认轮次。超了说明账单长时间不可用，直接丢掉待确认
 * 列表并标记缺口，避免内存无界；下一次成功只重对齐、不报数。
 */
const MAX_PENDING_ROUNDS = 32

/** 同一类失败日志的最小间隔（限频，避免上游故障时刷爆日志）。 */
const DIAG_LOG_INTERVAL_MS = 60_000

/**
 * 内部重试的等待序列（首查立即发）。
 *
 * 两次等待合计 1.2 秒，受同一次回查的 1.5 秒截止时间约束。
 * 与 Go 端 `retryDelays` 同值，便于两边交叉验证。
 */
const RETRY_DELAYS_MS: readonly number[] = [0, 300, 900]

/** 回查失败分类（诊断用，低基数）。 */
export type TraeBillingFailKind =
  /** 建请求/传输层失败（含超时、连接被拒）。 */
  | 'network'
  /** 上游返回非 2xx（detail 里带状态码）。 */
  | 'status'
  /** 响应体读不出或 JSON 解析失败（含超大响应）。 */
  | 'parse'
  /** 拿到了合法响应但账单还没落账（input_token <= 0）。 */
  | 'empty'
  /** 账单与本地累计对不上（差额/多轮/缺口重对齐）。 */
  | 'reconcile'
  /** 回查并发已满，本次旁路被跳过。 */
  | 'skipped'

/** 一次 turn 的账单口径。 */
export interface TraeBillingUsage {
  /** 该 turn 的 prompt 总量（账单累计值）。 */
  inputTokens: number
  /** 输出 token（账单累计值，仅供参考，不回写台账）。 */
  outputTokens: number
  /** 命中缓存的 token（账单累计值）。 */
  cacheReadTokens: number
  /** 写入缓存的 token（账单累计值）。 */
  cacheWriteTokens: number
}

/** 本轮**可归属**的增量结果（对账通过才会产出）。 */
export interface TraeBillingDelta {
  /** 本轮命中的缓存量（累计差值，已通过全部校验）。 */
  cacheReadTokens: number
}

/**
 * 一个会话的累计对账状态。
 *
 * 为什么记「累计期望值」而不是「上一次账单」：账单按 session 累计，且**落账有
 * 延迟** —— 上一轮刚结束就查，可能还是上上轮的数值。用「与上一次账单做差」在
 * 延迟下会算错（同一轮被重复采纳，或者两轮合并）。改成拿「我们这边的累计 prompt
 * 和」与账单一比，对不上就重试；账单一次落多轮也自然能对上。
 *
 * 区分「已确认累计」与「待确认轮次」：`confirmedInput` / `confirmedCacheRead` 是
 * **账单已经落账**的累计值；`pending` 是已受理但还没在账单里看到的轮次。回查失败
 * 时本轮留在 `pending` 里，绝不允许下一轮把这份累计命中「代偿」掉。
 */
interface SessionTracker {
  /** 账单已确认的累计 prompt（input_token）。 */
  confirmedInput: number
  /** 已归属给台账的累计 cache_read。 */
  confirmedCacheRead: number
  /** 待确认轮次（按登记顺序，每项是该轮 prompt）。 */
  pending: number[]
  /** 长期失败后置位：下一次成功回查只做重对齐，不报数。 */
  gap: boolean
}

/** 账单接口的响应外壳。只解我们需要的两层，其余字段忽略 —— 上游加字段不该让我们解析失败。 */
interface BillingWire {
  user_usage_group_by_session?: {
    session_id?: unknown
    extra_info?: {
      cache_read_token?: unknown
      cache_write_token?: unknown
      input_token?: unknown
      output_token?: unknown
    }
    credits_float?: unknown
  }
}

/** 安全的非负整数读取；非法值返回 0（上游给 null / 字符串都不该让我们崩）。 */
function asCount(value: unknown): number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : 0
}

/** 按 key 串行化的 promise 链（Node 单线程下的「同一 key 互斥」）。 */
class KeyedSerialQueue {
  private readonly tails = new Map<string, Promise<unknown>>()

  async run<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.tails.get(key) ?? Promise.resolve()
    // 前一个任务失败不能打断链：用 catch 把错误吞在这里，错误由各自任务自己上报。
    const next = previous.catch(() => undefined).then(task)
    this.tails.set(key, next)
    try {
      return await next
    } finally {
      // 只有「链尾仍是自己」时才清理，避免把后来者的尾巴删掉。
      if (this.tails.get(key) === next) this.tails.delete(key)
    }
  }
}

/** 低基数诊断计数 + 日志限频。 */
class Diagnostics {
  private readonly counts = new Map<TraeBillingFailKind, number>()
  private readonly lastLogAt = new Map<TraeBillingFailKind, number>()
  private readonly warn: (message: string) => void

  constructor(warn: (message: string) => void) {
    this.warn = warn
  }

  note(kind: TraeBillingFailKind, detail?: string): void {
    const total = (this.counts.get(kind) ?? 0) + 1
    this.counts.set(kind, total)
    const now = Date.now()
    const last = this.lastLogAt.get(kind)
    if (last !== undefined && now - last < DIAG_LOG_INTERVAL_MS) return
    this.lastLogAt.set(kind, now)
    // detail 必须是**低基数**短语（状态码、阶段名），调用方保证不含 access token /
    // session id / 请求响应报文。
    const suffix = detail === undefined || detail.length === 0 ? '' : ` detail=${detail}`
    try {
      this.warn(`[trae-billing] 回查失败 kind=${kind}${suffix} 累计=${total}`)
    } catch { /* 诊断出口已关闭时不影响对话。 */ }
  }

  snapshot(): Record<TraeBillingFailKind, number> {
    return {
      network: this.counts.get('network') ?? 0,
      status: this.counts.get('status') ?? 0,
      parse: this.counts.get('parse') ?? 0,
      empty: this.counts.get('empty') ?? 0,
      reconcile: this.counts.get('reconcile') ?? 0,
      skipped: this.counts.get('skipped') ?? 0,
    }
  }
}

/** 回查入参。空值一律视为「不查」，由调用方负责判空（这里再兜一次）。 */
export interface TraeBillingLookup {
  /** agent 网关基址（`https://trae-api-cn.mchost.guru`）。**不是** `api.trae.cn`。 */
  base: string
  /** 账号 access token（`Cloud-IDE-JWT` 前缀由本模块加）。 */
  accessToken: string
  /** 账号 uid。同一 session_id 在不同账号下是两份账单，必须进 key。 */
  uid: string
  /** 账单口径的 session_id（**必须是上游实际聚合的那个**）。 */
  sessionId: string
  /** 本轮 SSE 报的 prompt_tokens（含缓存）。 */
  promptTokens: number
  signal?: AbortSignal
  /** 单次请求的独立账单不需要保留跨轮历史。 */
  singleTurn?: boolean
}

/**
 * TRAE 计费账单回查客户端。
 *
 * 零值不可用，用构造器创建。实例应在适配器生命周期内复用 —— 它会记住每个会话的
 * 累计对账状态，每次新建等于每轮都从零开始，多轮会话的差值就永远算不出来。
 */
export class TraeBillingClient {
  private readonly http: typeof fetch
  private readonly queue = new KeyedSerialQueue()
  private readonly sessions = new Map<string, SessionTracker>()
  private readonly diag: Diagnostics
  private inFlight = 0

  constructor(options: {
    /** 注入 fetch（便于测试与复用宿主的 fetch 实现）。 */
    fetchImpl?: typeof fetch
    /** 诊断日志出口（默认静默：旁路增强的失败不该污染用户可见输出）。 */
    warn?: (message: string) => void
  } = {}) {
    this.http = options.fetchImpl ?? fetch
    this.diag = new Diagnostics(options.warn ?? (() => {}))
  }

  /** 各失败类型的累计次数（诊断/测试用）。 */
  failures(): Record<TraeBillingFailKind, number> {
    return this.diag.snapshot()
  }

  /**
   * 取「本轮」的账单增量。
   *
   * 返回 `undefined` 表示**拿不到可归属的数据**，调用方必须保留 SSE 原值。注意这
   * 包含「账单正常但还没追上」—— 那不是错误，只是还没落账。
   *
   * 对账模型（与 Go 端 `FetchDelta` 逐条对齐）：
   *
   * ```
   * confirmedInput/CR  账单**已经确认落账**的累计值
   * pending            已受理但还没在账单里确认的轮次
   * want = confirmedInput + sum(pending)
   * ```
   *
   * 同一 (账号, gateway, session) 的「登记 → 查询 → 提交」整段串行，因此不存在
   * 「较旧快照覆盖已确认新基线」的窗口。
   */
  async fetchDelta(lookup: TraeBillingLookup): Promise<TraeBillingDelta | undefined> {
    const base = typeof lookup.base === 'string' ? lookup.base.trim().replace(/\/+$/, '') : ''
    const token = typeof lookup.accessToken === 'string' ? lookup.accessToken.trim() : ''
    const sessionId = typeof lookup.sessionId === 'string' ? lookup.sessionId.trim() : ''
    const uid = typeof lookup.uid === 'string' ? lookup.uid.trim() : ''
    const promptTokens = lookup.promptTokens
    if (!base || !uid || !token || !sessionId || !Number.isSafeInteger(promptTokens) || promptTokens <= 0) return undefined
    if (lookup.signal?.aborted || this.inFlight >= MAX_CONCURRENT_LOOKUPS) {
      this.diag.note('skipped')
      return undefined
    }
    const key = JSON.stringify([base, uid, sessionId])
    const timeout = new AbortController()
    const timer = setTimeout(() => timeout.abort(), TRAE_BILLING_TIMEOUT_MS)
    const signal = lookup.signal ? AbortSignal.any([lookup.signal, timeout.signal]) : timeout.signal
    this.inFlight++
    try {
      return await interruptible(this.queue.run(key, async () => {
        if (signal.aborted) return undefined
        const tracker = lookup.singleTurn ? newTracker() : this.sessionState(key)
        if (!tracker) { this.diag.note('skipped'); return undefined }
        return this.reconcile(tracker, base, token, sessionId, promptTokens, signal)
      }), signal)
    } catch {
      this.diag.note('network', signal.aborted ? 'cancelled' : 'request')
      return undefined
    } finally {
      clearTimeout(timer)
      this.inFlight--
    }
  }

  /** 串行区内执行的登记 + 查询 + 提交。 */
  private async reconcile(
    tracker: SessionTracker,
    base: string,
    accessToken: string,
    sessionId: string,
    promptTokens: number,
    signal: AbortSignal,
  ): Promise<TraeBillingDelta | undefined> {
    // 上次长期失败留下的缺口：本次成功只做重对齐，不报数。
    if (tracker.gap) {
      const bill = await this.fetchUntil(base, accessToken, sessionId, 0, signal)
      if (bill === undefined) return undefined
      tracker.confirmedInput = bill.inputTokens
      tracker.confirmedCacheRead = bill.cacheReadTokens
      tracker.pending = []
      tracker.gap = false
      this.diag.note('reconcile', 'gap-realign')
      return undefined
    }

    tracker.pending.push(promptTokens)
    let want = tracker.confirmedInput
    for (const pending of tracker.pending) want += pending

    const bill = await this.fetchUntil(base, accessToken, sessionId, want, signal)
    if (bill === undefined) {
      // 本轮（以及之前失败的各轮）留在 pending 里：账单没落账不等于没发生。
      if (tracker.pending.length > MAX_PENDING_ROUNDS) {
        tracker.pending = []
        tracker.gap = true
        this.diag.note('reconcile', 'pending-overflow')
      }
      return undefined
    }

    if (bill.inputTokens > want) {
      // 账单里有我们没登记的轮次（并发请求、重试、会话被重置）：整体重对齐，
      // 本轮不报数 —— 宁可少一轮，也不能把别人的算进来。
      this.diag.note('reconcile', 'bill-ahead')
      tracker.confirmedInput = bill.inputTokens
      tracker.confirmedCacheRead = bill.cacheReadTokens
      tracker.pending = []
      return undefined
    }

    // 账单正好追到 want。
    if (tracker.pending.length > 1) {
      // 一张账单追上多轮：累计 cache_read 无法归属到某一轮，整段不报数并重对齐。
      this.diag.note('reconcile', 'multi-round')
      tracker.confirmedInput = bill.inputTokens
      tracker.confirmedCacheRead = bill.cacheReadTokens
      tracker.pending = []
      return undefined
    }

    const deltaRead = bill.cacheReadTokens - tracker.confirmedCacheRead
    if (deltaRead < 0 || deltaRead > promptTokens) {
      // cache_read 回落 / 增量超过本轮 prompt：账单被重置或串了会话，丢弃重对齐。
      this.diag.note('reconcile', 'cache-delta')
      tracker.confirmedInput = bill.inputTokens
      tracker.confirmedCacheRead = bill.cacheReadTokens
      tracker.pending = []
      return undefined
    }

    tracker.confirmedInput = bill.inputTokens
    tracker.confirmedCacheRead = bill.cacheReadTokens
    tracker.pending = []
    return { cacheReadTokens: deltaRead }
  }

  /**
   * 取/建某个会话的对账状态。调用方必须持有该 key 的串行保证。
   *
   * 表满时不登记、返回 `undefined`：状态丢失后**持续不回填**（不是只少报一轮）。
   * 这是有意的安全降级，理由见 {@link MAX_TRACKED_SESSIONS}。
   */
  private sessionState(key: string): SessionTracker | undefined {
    const existing = this.sessions.get(key)
    if (existing !== undefined) return existing
    if (this.sessions.size >= MAX_TRACKED_SESSIONS) return undefined
    const tracker = newTracker()
    this.sessions.set(key, tracker)
    return tracker
  }


  /** 只有账单仍为空或落后时才重查。网络、状态码及格式错误立即降级。 */
  private async fetchUntil(
    base: string, accessToken: string, sessionId: string, want: number, signal: AbortSignal,
  ): Promise<TraeBillingUsage | undefined> {
    try {
      for (const delay of RETRY_DELAYS_MS) {
        if (delay) await sleep(delay, undefined, { signal })
        signal.throwIfAborted()
        const request = this.http(`${base}${TRAE_BILLING_PATH}`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: `Cloud-IDE-JWT ${accessToken}` },
          body: JSON.stringify({ session_id: sessionId }),
          signal,
          redirect: 'error',
        })
        const response = await interruptible(request.then(reply => {
          if (signal.aborted) {
            discardResponseBody(reply)
            signal.throwIfAborted()
          }
          return reply
        }), signal)
        if (!response.ok) {
          discardResponseBody(response)
          this.diag.note('status', String(response.status))
          return undefined
        }
        const record = (await readBill(response, signal))?.user_usage_group_by_session
        if (signal.aborted) return undefined
        if (!record || (record.session_id !== undefined && record.session_id !== sessionId)) {
          this.diag.note('parse', 'session')
          return undefined
        }
        const extra = record.extra_info
        const inputTokens = asCount(extra?.input_token)
        if (!inputTokens) {
          if (extra?.input_token !== 0) { this.diag.note('parse', 'input'); return undefined }
          this.diag.note('empty')
          continue
        }
        if (inputTokens < want) { this.diag.note('reconcile', 'bill-lagging'); continue }
        const read = extra?.cache_read_token
        if (typeof read !== 'number' || !Number.isSafeInteger(read) || read < 0 || read > inputTokens) {
          this.diag.note('parse', 'cache')
          return undefined
        }
        return { inputTokens, cacheReadTokens: read, outputTokens: asCount(extra?.output_token),
          cacheWriteTokens: asCount(extra?.cache_write_token) }
      }
    } catch {
      this.diag.note('network', signal.aborted ? 'cancelled' : 'request')
    }
    return undefined
  }
}

function newTracker(): SessionTracker {
  return { confirmedInput: 0, confirmedCacheRead: 0, pending: [], gap: false }
}

// 部分宿主注入的 fetch 不处理 signal。队列、响应头和读取都受同一个截止时间约束。
function interruptible<T>(operation: Promise<T>, signal: AbortSignal): Promise<T> {
  return new Promise((resolve, reject) => {
    const abort = () => reject(signal.reason)
    signal.addEventListener('abort', abort, { once: true })
    operation.then(resolve, reject).finally(() => signal.removeEventListener('abort', abort))
    if (signal.aborted) abort()
  })
}

async function readBill(response: Response, signal: AbortSignal): Promise<BillingWire | undefined> {
  if (!response.body || Number(response.headers.get('content-length')) > MAX_BODY_BYTES) {
    discardResponseBody(response)
    return undefined
  }
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let bytes = 0
  let done = false
  try {
    while (!signal.aborted) {
      const chunk = await interruptible(reader.read(), signal)
      if (chunk.done) {
        done = true
        try { return JSON.parse(Buffer.concat(chunks, bytes).toString('utf8')) as BillingWire }
        catch { return undefined }
      }
      bytes += chunk.value.byteLength
      if (bytes > MAX_BODY_BYTES) return undefined
      if (chunk.value.byteLength) chunks.push(chunk.value)
    }
  } finally {
    if (!done) void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

/**
 * 把真实命中量并进一条 usage。
 *
 * ## 为什么不能只加 `cacheReadTokens`
 *
 * DSH 的 `token-meter` 在 `normalizeUsage` 里做**自洽校验**（`turn-usage.ts:91-113`）：
 * 已知 prompt 必须等于 `inputTokens + cacheReadTokens + cacheWriteTokens`，且当
 * `totalTokens` 存在时 `totalTokens - outputTokens` 也必须与之一致，否则**整条
 * usage 被丢弃**（该轮 token 全部记为不可用）。
 *
 * 所以补命中量时必须同步把 `inputTokens` 拆成「未命中部分」并把 `totalTokens`
 * 重算成同一个口径 —— 只塞一个 `cacheReadTokens` 会让整轮用量消失，比不补更糟。
 *
 * 口径与 `openai-compat.ts` / `gemini-messages.ts` 一致：`inputTokens` **只含未命中**，
 * 命中量单列 `cacheReadTokens`，`totalTokens` = prompt 总量 + 输出。
 *
 * ⚠️ `cacheReadTokens` 为 0 时**仍然**要带 `totalTokens`。这听起来反直觉（没有命中
 * 就没有要拆的东西），但 `normalizeUsage` 的 else 分支要求「`totalTokens` 缺失时
 * `cacheReadTokens` 与 `cacheWriteTokens` **都**必须存在」，否则整条丢弃。旧实现
 * 恰好落在这一支（只给 input/output），所以 Trae 的 usage 在 DSH 里一直是不可用状态
 * —— 这也是「命中率恒为 0」的另一半成因（不只是上游字段为 0）。
 */
export function usageWithCacheRead(
  base: { inputTokens: number; outputTokens: number; reasoningTokens?: number },
  cacheReadTokens: number,
): StreamChunk {
  const uncached = Math.max(0, base.inputTokens - cacheReadTokens)
  const totalTokens = uncached + cacheReadTokens + base.outputTokens
  return {
    type: 'usage',
    usage: {
      inputTokens: uncached,
      outputTokens: base.outputTokens,
      totalTokens,
      ...cacheReadTokens > 0 ? { cacheReadTokens } : {},
      ...base.reasoningTokens !== undefined && base.reasoningTokens > 0
        ? { reasoningTokens: base.reasoningTokens }
        : {},
    },
  }
}
