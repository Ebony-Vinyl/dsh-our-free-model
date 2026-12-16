/**
 * 账号「过期换号」与「首次过期自动续签一次」的**偏好**与**请求级状态**。
 *
 * ## 解决什么
 *
 * EAC 的十条账号渠道（TRAE、Cline、Qoder、Loomy…）都是「一次请求挂在一个账号
 * 上」。用户存在多个账号时，**某个账号的登录凭证过期**会让这次请求直接失败，
 * 哪怕池里还有别的可用账号 —— 用户看到的是「渠道不能用」，实际只是其中一个
 * 账号掉了。原本只有少数渠道（TRAE / Cline / Gemini 等）在自己内部实现了
 * 「401 → 续期 → 换号」，口径各自不同，MiniMax 干脆只续期不换号。
 *
 * 这里把两件事收成**一份策略**，供 `queue-rotation.ts` 的集中层调用：
 *
 * 1. **过期换号**：凭据过期/认证失败 ⇒ 把该账号记进本次请求的 `tried`，
 *    再走渠道自己的选号入口拿下一个。
 * 2. **首次过期自动续签一次**：第一次发现某账号过期时，先尝试续期**一次**；
 *    续不动才换号。每个账号在**一次请求**内最多续一次 —— 预算由
 *    `queue-rotation.ts` 既有的 `authRefreshes` 集合承载，本模块不另存状态。
 *
 * ## 为什么偏好要落**独立文档**
 *
 * `state.json` 是 dsh home 级、同机多 profile 共享，且本插件对它采用**整体替换**
 * 语义 —— 旧版本代码整份重写时会静默抹掉它不认识的键。独立文档无人争抢
 * （同 `trae-max-context.ts`、`auto-checkin.json` 的理由）。
 *
 * ## 默认值：**默认开启**（`enabled !== false`）
 *
 * 对齐 `auto-checkin.ts` 的既有惯例：只有**显式** `false` 才算关闭。缺文件、
 * 旧版本没写过这个键、JSON 损坏 —— 一律按开启处理。理由：
 *
 * - 这两个开关只影响**失败时**的选号路由，成功路径行为完全不变；
 * - 关掉它们的用户是「我就要钉死当前账号」，那是显式动作；
 * - 默认关闭等于绝大多数用户拿不到这个修复，问题原样留着。
 *
 * ## 为什么不持久化任何「哪个账号过期了」
 *
 * 过期是**即时的、可自愈的**事实（续签成功即恢复），把它落盘会制造出一个
 * 需要 TTL 回收、需要人工清理、且会跨重启误伤账号的额外状态。账号是否可用
 * 由账号池自己的 `suspendedUntil` / `modelRateLimits` 表达，本模块只负责
 * **一次请求内的路由**，不新增第二份「账号健康」账本。
 */

import type { Context } from '@deepseek-ai/cordis'
import { randomUUID } from 'node:crypto'
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { resolveChannelPackHome } from './channel-pack-store.js'
import { isTruthyFlag } from './trae-product.js'

/** 独立文档（与 `state.json` 同目录）。 */
export const ACCOUNT_FAILOVER_FILE = 'account-failover.json'

/** 文档 schema 标记（与本仓库其它状态文档同惯例）。 */
const SCHEMA = 'channel-pack/account-failover/v1'

/** 环境变量覆盖项（排查与运维用；给出即压过磁盘值）。 */
export const FAILOVER_ENV = 'DSH_ACCOUNT_FAILOVER'
export const RESIGN_ENV = 'DSH_ACCOUNT_RESIGN_ONCE'

/**
 * 生效中的两个开关。
 *
 * ⚠️ 两个开关**分开**而不是合成一个：换号只是「换个账号发同一份请求」，而
 * 自动续签会**真的向上游发起一次续期网络请求**（消耗一次刷新预算、可能触发
 * 上游风控）。风险不同，就该能分开关。
 */
export interface AccountFailoverPreference {
  /** 凭据过期/认证失败时自动换下一个账号。默认开。 */
  failover: boolean
  /** 首次发现账号过期时自动续签一次（每账号每请求仅一次）。默认开。 */
  resignOnce: boolean
}

/** 读取结果附带来源，供 RPC 与排查说明「为什么现在是这个值」。 */
export interface AccountFailoverState extends AccountFailoverPreference {
  /** 是否被环境变量压过（true 时界面上的开关写不动实际行为）。 */
  overriddenByEnv: boolean
}

function failoverFile(ctx: Context): string {
  const home = resolveChannelPackHome(ctx)
  if (home === undefined) throw new Error('无法定位 Channel Pack 配置目录')
  // 多 profile 共用此目录，旧版整份写回 state.json 时不会覆盖此偏好。
  return join(home, 'channel-pack', ACCOUNT_FAILOVER_FILE)
}

/**
 * 从**磁盘文档**读出两个开关，缺省一律 `true`。
 *
 * 单读一份文档而不是两份：两者同属「账号恢复策略」，分成两个文件只会让
 * 「只写了一边的旧版本」产生半新半旧的状态。
 */
function readFromDisk(ctx: Context): AccountFailoverPreference {
  try {
    const value = JSON.parse(readFileSync(failoverFile(ctx), 'utf8')) as Record<string, unknown>
    // `!== false`（而不是 `=== true`）：见文件头「默认开启」的理由。
    return { failover: value?.failover !== false, resignOnce: value?.resignOnce !== false }
  } catch {
    return { failover: true, resignOnce: true }
  }
}

/** 读出生效值（环境变量优先于磁盘）。 */
export function readAccountFailover(ctx: Context): AccountFailoverState {
  const envFailover = process.env[FAILOVER_ENV]
  const envResign = process.env[RESIGN_ENV]
  if (envFailover !== undefined || envResign !== undefined) {
    const disk = readFromDisk(ctx)
    return {
      failover: envFailover === undefined ? disk.failover : isTruthyFlag(envFailover),
      resignOnce: envResign === undefined ? disk.resignOnce : isTruthyFlag(envResign),
      overriddenByEnv: true,
    }
  }
  return { ...readFromDisk(ctx), overriddenByEnv: false }
}

/**
 * 写入偏好（**只写给出的那一个**，另一个保持磁盘现值）。
 *
 * 原子写：独占临时文件 + rename，避免同机多 profile 并发写时互相覆盖中间态。
 * 与 `trae-max-context.ts` 的实现逐字同构 —— 这里没有理由另造一套写法。
 */
export function writeAccountFailover(ctx: Context, patch: Partial<AccountFailoverPreference>): void {
  const current = readFromDisk(ctx)
  const next: AccountFailoverPreference = {
    failover: patch.failover ?? current.failover,
    resignOnce: patch.resignOnce ?? current.resignOnce,
  }
  const file = failoverFile(ctx)
  mkdirSync(dirname(file), { recursive: true })
  const tmp = `${file}.${randomUUID()}.tmp`
  try {
    writeFileSync(tmp, JSON.stringify(next) + '\n', { encoding: 'utf8', mode: 0o600, flag: 'wx' })
    renameSync(tmp, file)
  } catch (error) {
    try { unlinkSync(tmp) } catch { /* 文件可能尚未创建 */ }
    throw error
  }
}

/**
 * 模块级缓存：`queue-rotation.ts` 拿不到 `ctx`。
 *
 * ⚠️ 与 `dead-model-store.ts` 的 `configureDeadModelStore` 同构：注册期注入一次，
 * **未注入时回落到内存默认值（默认开）**。回落是刻意行为 —— 大量单测的 ctx 桩
 * 不装配本模块，让它们在「没有偏好文件」时按默认开跑，而不是抛错或静默关闭。
 *
 * 缓存的是**文档路径**而不是读出的值：开关是热路径上的分支判据，但用户改完
 * 应当立刻生效（RPC 写完下一次请求就该看到新值），故每次调用都重新读盘。
 * 读盘失败已在 `readFromDisk` 内吞掉并回落默认值，热路径不会因此抛错。
 */
let injectedContext: Context | undefined

/** 注册期调用一次。重复调用以最后一次为准（`ctx` 会随插件 fiber 重建）。 */
export function configureAccountFailover(ctx: Context): void {
  injectedContext = ctx
  /** 启动时就把文档读一遍：让「文件存在但损坏」在日志里留痕，而不是等热路径。 */
  try {
    readFromDisk(ctx)
  } catch { /* readFromDisk 自己已吞错，这里只为对称 */ }
}

/** 供测试与 dispose 复位（不改变磁盘内容）。 */
export function resetAccountFailoverContext(): void {
  injectedContext = undefined
}

/**
 * 热路径判据：当前是否启用「过期换号」。
 *
 * ⚠️ **绝不抛错**：调用点在推理请求的错误处理路径上，一次读盘失败不能让
 * 「本来要换号失败」再叠一层未捕获异常。任何异常一律回落到默认值（开启）。
 */
export function accountFailoverEnabled(): boolean {
  const ctx = injectedContext
  if (ctx === undefined) return true
  try {
    return readAccountFailover(ctx).failover
  } catch {
    return true
  }
}

/** 热路径判据：当前是否启用「首次过期自动续签一次」。契约同 `accountFailoverEnabled`。 */
export function accountResignOnceEnabled(): boolean {
  const ctx = injectedContext
  if (ctx === undefined) return true
  try {
    return readAccountFailover(ctx).resignOnce
  } catch {
    return true
  }
}

/**
 * 判定一个已抛出的失败是否属于「这个账号的凭据不能用了」。
 *
 * ## 为什么按错误码而不是按文案/状态码
 *
 * 各适配器已经把上游五花八门的响应收敛成了 `LlmError` 的 `code`：401/403 在
 * 大部分渠道收敛成 `AUTH`，而「一个能用的凭据都拿不到」收敛成
 * `MISSING_CREDENTIAL`。按文案匹配会随任何一条错误信息改字而静默失效；按
 * HTTP 状态码匹配则看不到 —— 集中层拿到的是适配器翻译后的错误对象，状态码
 * 已经在翻译时被丢掉了。
 *
 * ## 为什么**只有**这两个码
 *
 * - `AUTH`：凭据过期/被撤销 —— 正是本功能要处理的那一类。
 * - `MISSING_CREDENTIAL`：该账号的凭据已经取不出来（被清、被删、过期到无法
 *   自愈）—— 对**本次请求**而言与过期等价，同样该换号。
 *
 * ⚠️ 刻意**不含** `PERMISSION_DENIED`：Cline 的 403「该地区不可用」是账号与
 * 地区的关系，换账号并不能解决，盲目轮换只会让十个账号依次白撞（该判据见
 * `cline-adapter.ts` 中 `isClineRotatableFailure` 的注释）。也**不含**
 * `RATE_LIMIT` / `QUOTA_EXCEEDED`：那是额度问题，已由各渠道的排队与限流换号
 * 路径各自处理，不在本功能范围。
 */
export function isCredentialFailure(error: unknown): boolean {
  const code = (error as { code?: unknown } | null | undefined)?.code
  return code === 'AUTH' || code === 'MISSING_CREDENTIAL'
}
