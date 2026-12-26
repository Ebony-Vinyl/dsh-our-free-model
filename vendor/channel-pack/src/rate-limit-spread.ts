/**
 * 「限流打散」（Rate-limit spread）—— 三个**可选**开关的持久化与状态。
 *
 * ## 它做什么
 *
 * 第三方渠道在短时间窗口内对同一模型有速率限制，突发集中请求会把该模型的
 * 可用账号在一个窗口里全部打满，随后用户看到「可用账号均在短时限流中」。
 * 前两个开关都在**问题出现之前**降低突发度，而不是出现后再补救：
 *
 * - `delay`：每次真实发出请求前，等待 50–100ms 的随机时长（错开峰值）。
 *   若观测到「本来就已经慢」，则**不再**额外制造延迟。
 * - `rotation`：多账号时按序轮转挑选账号（而不是永远压着列表第一个可用账号），
 *   把负载分摊到多个账号上。
 * - `primaryOnly`：自动选号**只用主账号**（手动顺序里第一个启用账号）。
 *   主账号限流 / 额度不足 / 凭据失效时直接失败，不自动换到备用账号。
 *
 * ## 为什么是独立文档，而不是塞进 state.json
 *
 * 与 `permanent-lock-store.ts` / `badge-preferences.ts` 同因：
 * `$DSH_HOME/channel-pack/state.json` 是 dsh home 级、多 profile 共享、且
 * 整体替换语义的文档。同机上另一条工作区里的旧版本代码不认识新字段，它做
 * 任何一次整体写入都会把新字段静默抹掉。独立文档的读写者只有本文件，
 * 跨工作区天然互不干扰。
 *
 * ## 默认关闭
 *
 * 三个开关**默认都为 `false`**：这是新增行为，不能在用户没有明确打开时
 * 改变既有延迟与选号顺序。缺键 / 损坏 / 非布尔一律回落 `false`。
 */

import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { resolveChannelPackHome } from './channel-pack-store.js'

/** 独立文档的文件名（与 state.json 同目录）。 */
export const RATE_LIMIT_SPREAD_FILE = 'rate-limit-spread.json'

const SCHEMA = 'channel-pack/rate-limit-spread/v1'

/** 三个开关的权威取值（持久化形态）。 */
export interface RateLimitSpreadConfig {
  /** 请求前制造 50–100ms 随机延迟。默认 `false`。 */
  delay: boolean
  /** 多账号按序轮转分摊。默认 `false`。 */
  rotation: boolean
  /**
   * 自动选号只用手动顺序里的第一个启用账号。默认 `false`。
   *
   * 与 `rotation` 同时为 `true` 时本开关优先（不会自动清掉已保存的
   * `rotation` 值）；备用账号仍可用于显式的手动测试 / 操作。
   */
  primaryOnly: boolean
}

/** 缺省：三个开关都关。 */
export const DEFAULT_RATE_LIMIT_SPREAD: RateLimitSpreadConfig = Object.freeze({
  delay: false,
  rotation: false,
  primaryOnly: false,
})

/** 把磁盘上读到的任意值归一化成合法配置；非法一律回落默认。 */
export function sanitizeRateLimitSpread(raw: unknown): RateLimitSpreadConfig {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ...DEFAULT_RATE_LIMIT_SPREAD }
  const record = raw as Record<string, unknown>
  return {
    delay: record.delay === true,
    rotation: record.rotation === true,
    primaryOnly: record.primaryOnly === true,
  }
}

/** 偏好文档后端的种类：文件（正常）或内存（无法定位 dsh home 时的显式降级）。 */
export type RateLimitSpreadStoreKind = 'file' | 'memory'

/** 后端读写接口（同步读、异步写，与其它偏好文档同款约定）。 */
export interface RateLimitSpreadStore {
  readonly kind: RateLimitSpreadStoreKind
  /** 载入配置；文档不存在 / 损坏 / 字段非法时返回默认值。 */
  load(): RateLimitSpreadConfig
  /** 写入配置（原子写：tmp + rename）。 */
  save(config: RateLimitSpreadConfig): Promise<void>
}

/** 仅内存后端：无法定位 dsh home 时的显式降级。 */
class MemoryRateLimitSpreadStore implements RateLimitSpreadStore {
  readonly kind = 'memory' as const
  private config: RateLimitSpreadConfig = { ...DEFAULT_RATE_LIMIT_SPREAD }

  load(): RateLimitSpreadConfig {
    return { ...this.config }
  }

  async save(config: RateLimitSpreadConfig): Promise<void> {
    this.config = { ...config }
  }
}

/** 文件后端：`$DSH_HOME/channel-pack/rate-limit-spread.json`。 */
class FileRateLimitSpreadStore implements RateLimitSpreadStore {
  readonly kind = 'file' as const
  private readonly path: string
  private readonly logger: { warn(message: string): void } | undefined

  constructor(
    path: string,
    logger: { warn(message: string): void } | undefined,
  ) {
    this.path = path
    this.logger = logger
  }

  load(): RateLimitSpreadConfig {
    try {
      if (!existsSync(this.path)) return { ...DEFAULT_RATE_LIMIT_SPREAD }
      const parsed = JSON.parse(readFileSync(this.path, 'utf-8')) as unknown
      const record = typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
        ? (parsed as Record<string, unknown>)
        : undefined
      return sanitizeRateLimitSpread(record === undefined ? parsed : {
        delay: record.delay,
        rotation: record.rotation,
        primaryOnly: record.primaryOnly,
      })
    } catch (error) {
      // 损坏时回落默认而不是抛错：这是可逆的请求调节，读不到就按「全关」
      //（等价于旧行为），不该让整个 RPC 端点连坐失败。
      this.logger?.warn(`[channel-pack] 读取 ${this.path} 失败，限流打散按默认（全关）处理: ${String(error)}`)
      return { ...DEFAULT_RATE_LIMIT_SPREAD }
    }
  }

  async save(config: RateLimitSpreadConfig): Promise<void> {
    mkdirSync(join(this.path, '..'), { recursive: true })
    const tmp = `${this.path}.${process.pid}.tmp`
    try {
      writeFileSync(tmp, JSON.stringify({ schema: SCHEMA, ...config }, null, 2), 'utf-8')
      renameSync(tmp, this.path)
    } catch (error) {
      try { rmSync(tmp, { force: true }) } catch { /* preserve the original failure */ }
      throw error
    }
  }
}

/**
 * 创建后端。
 *
 * home 的解析与账号池 / 偏好文档**同一个函数**（`resolveChannelPackHome`），
 * 保证各份文档永远落在同一目录。
 */
export function createRateLimitSpreadStore(ctx: Context): RateLimitSpreadStore {
  const home = resolveChannelPackHome(ctx)
  if (home === undefined) {
    ctx.logger?.warn?.('[channel-pack] 无法定位 DSH home，限流打散开关仅存在于内存中')
    return new MemoryRateLimitSpreadStore()
  }
  return new FileRateLimitSpreadStore(join(home, 'channel-pack', RATE_LIMIT_SPREAD_FILE), ctx.logger)
}

/**
 * 「本次请求是否已经慢到不该再加延迟」的有界滚动窗口。
 *
 * 复用 `src/health-stats.js` 里既有的口碑（首字节 ≥3000ms 视为慢），但那边
 * 是订阅/渠道级的异步统计，请求路径上没有同步可读的句柄，故这里在进程内
 * 维护一个轻量窗口：按 `provider+model` 分桶，每桶保留最近 N 次耗时。
 *
 * 判定：样本数 ≥ 5 且慢样本占比 > 50% ⇒ 认定「本就慢」，不再额外制造延迟。
 * 阈值与 `src/health-stats.js:120-123` 的 `slow` 判据保持一致。
 */
export class LatencyWindow {
  private readonly buckets = new Map<string, number[]>()
  private static readonly MAX_BUCKETS = 64
  private static readonly SAMPLES = 20
  private static readonly MIN_SAMPLES = 5
  private static readonly SLOW_MS = 3000
  private readonly slowMs: number
  private readonly samples: number
  private readonly minSamples: number

  constructor(
    slowMs: number = LatencyWindow.SLOW_MS,
    samples: number = LatencyWindow.SAMPLES,
    minSamples: number = LatencyWindow.MIN_SAMPLES,
  ) {
    this.slowMs = slowMs
    this.samples = samples
    this.minSamples = minSamples
  }

  /** 记录一次真实请求的耗时（毫秒）。 */
  record(provider: string, model: string, elapsedMs: number): void {
    if (!Number.isFinite(elapsedMs) || elapsedMs < 0) return
    const key = `${provider}/${model}`
    let bucket = this.buckets.get(key)
    if (bucket === undefined) {
      if (this.buckets.size >= LatencyWindow.MAX_BUCKETS) {
        // 有界：淘汰最早插入的桶，防止长期运行下无限增长。
        const oldest = this.buckets.keys().next().value
        if (oldest !== undefined) this.buckets.delete(oldest)
      }
      bucket = []
      this.buckets.set(key, bucket)
    }
    bucket.push(elapsedMs)
    if (bucket.length > this.samples) bucket.shift()
  }

  /** 该 provider+model 是否已经足够慢，以致不该再加人为延迟。 */
  alreadySlow(provider: string, model: string): boolean {
    const bucket = this.buckets.get(`${provider}/${model}`)
    if (bucket === undefined || bucket.length < this.minSamples) return false
    const slow = bucket.filter(ms => ms >= this.slowMs).length
    return slow > bucket.length / 2
  }

  /** 清空（测试用）。 */
  clear(): void {
    this.buckets.clear()
  }
}

/** 本次要施加的延迟毫秒数；`random` 可注入以便测试确定性。 */
export function spreadDelayMs(random: () => number = Math.random): number {
  const r = random()
  const bounded = Number.isFinite(r) ? Math.min(Math.max(r, 0), 1) : 0
  // 落在 [50, 100) 之间。
  return 50 + Math.min(49, Math.floor(bounded * 50))
}

/**
 * 运行期的「限流打散」控制器。
 *
 * 同时持有：配置（与磁盘文档同步）+ 轮转游标 + 延迟窗口。
 * **请求路径与 RPC 读的是同一份实例**，避免出现「RPC 说开着、请求路径还是旧值」。
 *
 * 所有状态都在进程内，重启即回到磁盘文档里的配置、游标归零、窗口清空
 * （延迟窗口是短期观测，重启清空无害；游标归零只是从首个候选重新起步）。
 */
export class RateLimitSpread {
  private config: RateLimitSpreadConfig = { ...DEFAULT_RATE_LIMIT_SPREAD }
  /** 按 `provider/model` 记的轮转游标（下一个候选的下标起点）。 */
  private readonly cursors = new Map<string, { nextId: string }>()
  private static readonly MAX_CURSORS = 256
  private readonly window: LatencyWindow
  /** 测试注入点：恒定返回同一值，替代随机源。 */
  private readonly random: () => number

  constructor(options: {
    config?: RateLimitSpreadConfig
    window?: LatencyWindow
    random?: () => number
  } = {}) {
    if (options.config !== undefined) this.config = { ...options.config }
    this.window = options.window ?? new LatencyWindow()
    this.random = options.random ?? Math.random
  }

  /** 当前配置（副本）。 */
  state(): RateLimitSpreadConfig {
    return { ...this.config }
  }

  /** 更新配置并返回生效值。 */
  setConfig(next: Partial<RateLimitSpreadConfig>): RateLimitSpreadConfig {
    this.config = sanitizeRateLimitSpread({ ...this.config, ...next })
    if (!this.config.rotation) this.cursors.clear()
    return { ...this.config }
  }

  /** B1：本次请求应加的延迟毫秒数；开关关或观测已慢时为 0。 */
  delayMsFor(provider: string, model: string): number {
    if (!this.config.delay) return 0
    if (this.window.alreadySlow(provider, model)) return 0
    return spreadDelayMs(this.random)
  }

  /** 记录一次真实请求的耗时（供 B1 的抑制判据）。 */
  recordLatency(provider: string, model: string, elapsedMs: number): void {
    this.window.record(provider, model, elapsedMs)
  }

  /** B2：开关是否打开。 */
  get rotationEnabled(): boolean {
    return this.config.rotation
  }

  /**
   * 「仅用主账号」开关是否打开。
   *
   * 选择语义由 {@link AccountPool.getAvailableAccount} 落实：打开时即使
   * `rotation` 也为 `true`，也只尝试手动顺序里的第一个启用账号。
   */
  get primaryOnlyEnabled(): boolean {
    return this.config.primaryOnly === true
  }

  /**
   * B2：在**已按既有规则过滤好的**候选列表里，按轮转游标挑一个。
   *
   * 游标只在选中后前进一格。单候选/空候选时与旧行为完全一致
   *（取第 0 个），因此不会改变只有一个账号时的表现。
   *
   * @returns 选中的下标；空列表返回 -1。
   */
  pickIndex(entries: readonly string[], provider: string, model: string): number {
    return this.reserveTurn(entries, provider, model).start
  }

  // Reserve before credential resolution so concurrent requests start at
  // different accounts. Only this reservation can correct its own fallback.
  reserveTurn(entries: readonly string[], provider: string, model: string) {
    if (!this.config.rotation || entries.length < 2) {
      return { start: entries.length ? 0 : -1, selected: (_id: string) => {} }
    }
    const key = `${provider}/${model}`
    const previous = this.cursors.get(key)
    const start = previous ? Math.max(0, entries.indexOf(previous.nextId)) : 0
    if (!previous && this.cursors.size >= RateLimitSpread.MAX_CURSORS) {
      const oldest = this.cursors.keys().next().value
      if (oldest !== undefined) this.cursors.delete(oldest)
    }
    const turn = { nextId: entries[(start + 1) % entries.length] }
    this.cursors.set(key, turn)
    return {
      start,
      selected: (id: string) => {
        if (id === entries[start] || this.cursors.get(key) !== turn) return
        const chosen = entries.indexOf(id)
        if (chosen >= 0) turn.nextId = entries[(chosen + 1) % entries.length]
      },
    }
  }

  /** 清空游标与窗口（测试用）。 */
  reset(): void {
    this.cursors.clear()
    this.window.clear()
  }
}
