import { protectedRefresh } from './private-operations.js'
/**
 * MiniMax Code 认证服务。
 *
 * 登录走 **OAuth 设备码 + PKCE**（见 `minimax-oauth.ts`），
 * 续期走 `refresh_token` grant。
 *
 * ⚠️ **`refreshAll` 只按 `refreshable` 过滤，不看 `enabled`**
 * （AGENTS.md「续期不得按 enabled 过滤」的真实缺陷教训）。
 */

import { discardResponseBody } from '../../../src/response-body.js'
import { Service } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { withCredentialWriteLock } from './credential-write-lock.js'
import type { Context } from '@deepseek-ai/cordis'
import type { AccountPool } from './account-pool.js'
import {
  shouldRefreshNow,
  syncAccountExpiry,
  type ExpiryAccessors,
} from './expiry-sync.js'
import { SerialQueue } from './serial-queue.js'
import {
  MINIMAX,
  MINIMAX_MODELS_PATH,
  MINIMAX_REQUEST_TIMEOUT_MS,
  type MinimaxProduct,
} from './minimax-product.js'
import {
  fallbackToEntry,
  isMinimaxRefreshable,
  minimaxCredentialExpiresAtMs,
  minimaxHeaders,
  normalizeMinimaxModel,
  type MinimaxCredential,
  type MinimaxModelEntry,
} from './minimax.js'
import {
  MinimaxRefreshResponseError,
  pollMinimaxDeviceToken,
  refreshMinimaxCredential,
  startMinimaxDeviceAuthorization,
  type MinimaxDeviceAuthorization,
} from './minimax-oauth.js'

/**
 * 过期信息提取器（供共享实现 `syncAccountExpiry` 用）。
 *
 * ⚠️ `identityOf` 的语义是「**凭据内容**」（这里是 access_token）而**不是** ref 名
 * —— 传 ref 名会恒匹配失败且**静默无报错**（`src/expiry-sync.ts:67` 记录的坑）。
 *
 * ⚠️ `refreshableOf` 提供时共享实现会据此写池里的 `refreshable`。
 * MiniMax **确实有** refresh 端点，故提供它是**诚实**的
 *（与 Loomy 相反 —— 那边恒 false 故刻意不提供）。
 */
export const MINIMAX_EXPIRY_ACCESSORS: ExpiryAccessors<MinimaxCredential> = {
  expiresAtOf: (credential) => minimaxCredentialExpiresAtMs(credential),
  refreshableOf: (credential) => isMinimaxRefreshable(credential),
  identityOf: (credential) => credential.access_token,
}

/** refresh_token 已失效，需要重新登录。 */
export class MinimaxRefreshTokenExpiredError extends Error {
  constructor(message: string) {
    super(message)
    // ⚠️ `name` **必须**是 `'RefreshTokenExpiredError'`（真实缺陷，2026-09-29 修正）。
    //
    // `src/refresh.ts:23` 的终态判据是结构化比较：
    //   `if (error.name === 'RefreshTokenExpiredError') return true`
    //   `return /refresh[_ ]?token/i.test(error.message)`
    //
    // 早期这里写 `'MinimaxRefreshTokenExpiredError'` ⇒ 第一个分支**恒不命中**，
    // 只能靠第二个分支的**文案正则**兜底。而 `refresh()` 里
    // 「凭据未配置，请先登录」不含 `refresh_token` ⇒ 一旦走到那里，
    // `RefreshScheduler` 会把它当成**可重试**错误而**无限重试**。
    // 文案一改即静默退化，极难排查。
    //
    // 八个既有 provider 的同类类**一律**用 `'RefreshTokenExpiredError'`
    // （`cline-auth.ts:79`、`qoder-auth.ts:83`、`lobsterai-auth.ts:88`、
    // `loomy-auth.ts:78`、`raccoon-auth.ts:79`、`trae-auth.ts:81`、

    // 之所以能跨模块这样判，是因为判据是**字符串**而非 `instanceof`
    //（各模块的同名类是不同 identity，`instanceof` 会穿透）。
    this.name = 'RefreshTokenExpiredError'
  }
}

/** 解析凭据 JSON；形状不对返回 undefined（不抛错）。 */
export function parseMinimaxCredential(value: string): MinimaxCredential | undefined {
  try {
    const parsed = JSON.parse(value) as MinimaxCredential
    return typeof parsed === 'object' && parsed !== null
      && typeof parsed.access_token === 'string' && parsed.access_token.length > 0
      ? parsed
      : undefined
  } catch {
    return undefined
  }
}

/** 认证服务选项。 */
export interface MinimaxAuthOptions {
  /** 产品配置；默认 {@link MINIMAX}。 */
  product?: MinimaxProduct
  /** 服务名覆盖（默认由产品 id 派生为 `minimaxAuth`）。 */
  serviceName?: string
  /** 注入的 fetch（测试用）。 */
  fetchImpl?: typeof fetch
  /** 注入的 sleep（测试用）。 */
  sleep?: (ms: number) => Promise<void>
}

/** 登录流程句柄。 */
export interface StartedMinimaxLoginFlow {
  /** 用户点开的授权链接（**含 user_code**）。 */
  loginUrl: string
  /** 授权完成后的凭据。 */
  result: Promise<MinimaxCredential>
  /** 放弃本次登录。 */
  close: () => void
}

/** MiniMax Code 认证服务。 */
export class MinimaxAuth extends Service {
  /** 本实例所属的产品配置。 */
  readonly product: MinimaxProduct
  /** 本实例默认读写的凭据 ref 名称。 */
  readonly credentialRefName: string

  private lastRefreshError: string | undefined

  // 读取、续期、凭据保存及账号池回写共享同一把 ref 锁。
  // generation 让已排队的调用复用刚提交的结果，即使新令牌仍在 1h 提前续期窗口内。
  // A rotated refresh token may already be spent when persistence fails. Keep the
  // new grant in memory and retry its save before sending the old token again.
  // Adapted from magpie-community/plugins packages/minimax/index.mjs (MIT, ../NOTICE.md).
  private readonly refreshStates = new Map<string, { queue: SerialQueue; generation: number; unsaved?: { previous: string; credential: MinimaxCredential } }>()

  private refreshStateFor(refName: string): { queue: SerialQueue; generation: number; unsaved?: { previous: string; credential: MinimaxCredential } } {
    let state = this.refreshStates.get(refName)
    if (state === undefined) {
      state = { queue: new SerialQueue(), generation: 0 }
      this.refreshStates.set(refName, state)
    }
    return state
  }

  constructor(ctx: Context, private readonly options: MinimaxAuthOptions = {}) {
    const product = options.product ?? MINIMAX
    super(ctx, options.serviceName ?? `our-free-model:${product.id}Auth`)
    this.product = product
    this.credentialRefName = product.defaultCredentialRef
  }

  private get fetchImpl(): typeof fetch {
    return this.options.fetchImpl ?? fetch
  }

  /** 申请设备码（供 RPC 提前拿到 loginUrl）。 */
  async fetchDeviceAuthorization(): Promise<MinimaxDeviceAuthorization> {
    return startMinimaxDeviceAuthorization(this.fetchImpl, this.product)
  }

  /**
   * 两步式登录：**立即**返回 `loginUrl`，后台轮询。
   *
   * ⚠️ 不能在这里阻塞等授权完成 —— 前端 `window.open` 只在
   * transient activation 窗口内有效（见 AGENTS.md「两步式登录」）。
   */
  async startLogin(): Promise<StartedMinimaxLoginFlow> {
    const auth = await this.fetchDeviceAuthorization()
    let aborted = false
    const controller = new AbortController()
    const result = pollMinimaxDeviceToken(auth, {
      fetcher: this.fetchImpl,
      ...this.options.sleep === undefined ? {} : { sleep: this.options.sleep },
      signal: controller.signal,
      product: this.product,
    })
    // 与 `cline-auth.ts:230-233` 同理：结果可能早于调用方 `await` 而落定，
    // 先挂空处理器避免「未处理的拒绝」告警（错误仍会传给真正的消费者）。
    //
    // ⚠️ 本例**必然**会走到这里：`close()` → `controller.abort()` →
    // `pollMinimaxDeviceToken` 里的 `options.signal?.throwIfAborted()`
    // 会 reject（用户关掉登录弹窗就是这条路径）。缺这一句时，
    // 若调用方在 `await result` 之前就放弃，Node 会报 `unhandledRejection`。
    result.catch(() => {})
    return {
      loginUrl: auth.verificationUriComplete,
      result,
      close: () => {
        aborted = true
        controller.abort()
      },
    }
  }

  /**
   * 落盘凭据（登录成功后调用）。
   *
   * ⚠️ 返回 `accountId` 供调用方构造展示名。
   */
  async persistLogin(
    credential: MinimaxCredential,
    options: { refName: string; nickname?: string },
  ): Promise<{ accountId?: string }> {
    const payload: MinimaxCredential = {
      ...credential,
      ...options.nickname === undefined ? {} : { nickname: options.nickname },
    }
    const state = this.refreshStateFor(options.refName)
    await state.queue.run(async () => {
      await this.saveCredential(options.refName, payload)
      state.unsaved = undefined
      state.generation++
      this.lastRefreshError = undefined
    })
    return { ...credential.account_id === undefined ? {} : { accountId: credential.account_id } }
  }

  /** 解析默认单凭据。 */
  private async resolveDefaultCredential(): Promise<MinimaxCredential | undefined> {
    const resolved = await this.ctx.credentials.resolve(credentialRef(this.credentialRefName))
    if (!resolved) return undefined
    return parseMinimaxCredential(resolved.value)
  }

  /** 续期默认单凭据；独立调用仍强制续期，已排队的调用复用新结果。 */
  async refresh(): Promise<void> {
    try {
      await this.refreshStoredCredential(this.credentialRefName, {
        force: true,
        missingIsTerminal: true,
      })
      this.lastRefreshError = undefined
    } catch (error) {
      this.lastRefreshError = error instanceof Error ? error.message : String(error)
      throw error
    }
  }

  /**
   * 续期指定 ref（RPC / 聊天重试），只读写该 ref。
   * 与批量续期、默认凭据续期及登录保存共享整段操作锁。
   */
  async refreshAccountCredential(
    refName: string,
    pool?: AccountPool,
    accountId?: string,
    reason?: 'auth',
  ): Promise<void> {
    await this.refreshStoredCredential(refName, { pool, accountId, force: pool === undefined || reason === 'auth' })
  }

  /** 批量续期：只按 refreshable 过滤，不看 enabled。 */
  async refreshAll(pool: AccountPool): Promise<void> {
    // 在读取账号池之前记录代次：等待 listAccounts 时完成的续期也应被复用。
    const generations = new Map(
      [...this.refreshStates].map(([refName, state]) => [refName, state.generation]),
    )
    const accounts = await pool.listAccounts(this.product.id)
    for (const entry of accounts) {
      if (!entry.refreshable) continue
      await this.refreshStoredCredential(entry.credentialRef, {
        pool,
        accountId: entry.id,
        batch: true,
        generation: generations.get(entry.credentialRef) ?? 0,
      })
    }
  }

  private async resolveStored(refName: string) {
    try {
      return await this.ctx.credentials.resolve(credentialRef(refName))
    } catch {
      throw new Error('MiniMax 凭据读取失败')
    }
  }

  private async saveCredential(refName: string, credential: MinimaxCredential, expected?: string): Promise<void> {
    try {
      await withCredentialWriteLock(this.ctx.credentials, refName, async () => {
        const ref = credentialRef(refName)
        if (expected !== undefined) {
          const current = await this.ctx.credentials.resolve(ref)
          if (!current || JSON.stringify(parseMinimaxCredential(current.value)) !== expected) {
            throw new Error('续期期间凭据已移除或变更')
          }
        }
        await this.ctx.credentials.set(ref, JSON.stringify(credential))
      })
    } catch {
      // 未确认写入时不推进代次，也不把存储后端的错误原文传给日志或 RPC。
      throw new Error('MiniMax 凭据保存失败')
    }
  }

  /** 复用依据是实际未过期；提前 1h 续期的窗口不等于凭据已经失效。 */
  private canReuseCredential(credential: MinimaxCredential | undefined): boolean {
    if (credential === undefined || !isMinimaxRefreshable(credential)) return false
    const expiresAt = minimaxCredentialExpiresAtMs(credential)
    return expiresAt !== undefined && Number.isFinite(expiresAt) && expiresAt > Date.now()
  }

  private async refreshStoredCredential(
    refName: string,
    options: {
      pool?: AccountPool
      accountId?: string
      force?: boolean
      batch?: boolean
      generation?: number
      missingIsTerminal?: boolean
    } = {},
  ): Promise<void> {
    const state = this.refreshStateFor(refName)
    const generation = options.generation ?? state.generation
    await state.queue.run(async () => {
      try {
        // 等锁时上一轮可能已标记终态。按锁内现值对账，避免每次定时检查都写盘。
        const current = options.accountId ? options.pool?.findAccount(options.accountId) : undefined
        if (options.batch && (!current?.refreshable || current.credentialRef !== refName)) return
        const resolved = await this.resolveStored(refName)
        let credential = resolved === undefined ? undefined : parseMinimaxCredential(resolved.value)
        let recovered = false
        if (state.unsaved !== undefined) {
          if (credential !== undefined && JSON.stringify(credential) === state.unsaved.previous) {
            await this.saveCredential(refName, state.unsaved.credential, state.unsaved.previous)
            credential = state.unsaved.credential
            state.unsaved = undefined
            state.generation++
            recovered = this.canReuseCredential(credential)
          } else {
            // 删除、重新登录或外部替换后，绝不能覆盖新的状态。
            state.unsaved = undefined
          }
        }
        if (credential === undefined) {
          if (options.batch) {
            await options.pool?.updateAccount(options.accountId ?? '', { refreshable: false })
            return
          }
          if (options.missingIsTerminal) {
            throw new MinimaxRefreshTokenExpiredError('凭据未配置，请先登录')
          }
          throw new Error(resolved === undefined ? '凭据未配置' : '凭据解析失败')
        }
        if (!isMinimaxRefreshable(credential)) {
          throw new MinimaxRefreshTokenExpiredError('凭据缺少 refresh_token，请重新登录')
        }
        const reuse = recovered || (state.generation !== generation && this.canReuseCredential(credential))
        const next = reuse || (!options.force && !shouldRefreshNow(minimaxCredentialExpiresAtMs(credential)))
          ? credential
          : await this.refreshAndPersist(refName, credential)
        await syncAccountExpiry({
          pool: options.pool,
          provider: this.product.id,
          tag: `[${this.product.id}]`,
          accountId: options.accountId,
          credential: next,
          accessors: MINIMAX_EXPIRY_ACCESSORS,
          current,
          warn: () => this.ctx.logger?.warn?.('[minimax] 凭据已确认，回写账号池有效期失败'),
        })
        if (next !== credential) state.generation++
        if (next !== credential && !options.batch && options.pool !== undefined) {
          this.ctx.logger?.info?.(`[${this.product.id}] 账号 ${options.accountId ?? ''} 已续期`)
        }
      } catch (error) {
        if (error instanceof MinimaxRefreshTokenExpiredError && options.pool && options.accountId) {
          try {
            await options.pool.updateAccount(options.accountId, { refreshable: false })
            this.ctx.logger?.warn?.(`[minimax] 账号 ${options.accountId} 已标记为不可续期，请重新登录`)
          } catch {
            this.ctx.logger?.warn?.(`[minimax] 账号 ${options.accountId} 不可续期，状态保存失败`)
          }
        } else if (options.batch) {
          this.ctx.logger?.warn?.(`[minimax] 账号 ${options.accountId} 续期失败，稍后重试`)
        }
        if (!options.batch) throw error
      }
    })
  }

  /**
   * 仅在持有 ref 锁时调用。网络返回后复读存储，避免覆盖外部已替换的凭据。
   * 新凭据实际未过期就复用；已过期则最多重试一次，持续变更不写旧结果。
   */
  private async refreshAndPersist(
    refName: string,
    credential: MinimaxCredential,
  ): Promise<MinimaxCredential> {
    return protectedRefresh(credential.refresh_token!, async markConsumed => {
      const current = await this.resolveStored(refName)
      if (!current || JSON.stringify(parseMinimaxCredential(current.value)) !== JSON.stringify(credential)) {
        throw new Error('续期前登录状态已改变')
      }
      return this.refreshLocked(refName, credential, markConsumed)
    }, this.ctx)
  }

  private async refreshLocked(refName: string, credential: MinimaxCredential, markConsumed: () => void, retry = true): Promise<MinimaxCredential> {
    const attempted = credential
    let result: { credential: MinimaxCredential } | { error: unknown }
    try {
      result = { credential: await this.refreshCredentialFor(attempted) }
    } catch (error) {
      result = { error }
    }
    const state = this.refreshStateFor(refName)
    if ('credential' in result) state.unsaved = { previous: JSON.stringify(attempted), credential: result.credential }
    const resolved = await this.resolveStored(refName)
    const latest = resolved === undefined ? undefined : parseMinimaxCredential(resolved.value)
    if (latest && latest.access_token === attempted.access_token && latest.refresh_token === attempted.refresh_token) {
      if ('error' in result) throw result.error
      const merged = { ...latest, ...result.credential, nickname: latest.nickname, account_id: latest.account_id }
      state.unsaved = { previous: JSON.stringify(latest), credential: merged }
      await this.saveCredential(refName, merged, JSON.stringify(latest))
      state.unsaved = undefined
      return merged
    } else {
      state.unsaved = undefined
      // 即使新的访问令牌仍可用，当前刷新令牌也不能在它到期后再次发送。
      const conflict = latest !== undefined && attempted.refresh_token === latest.refresh_token
      if (conflict) markConsumed()
      if (latest !== undefined && this.canReuseCredential(latest)) return latest
      if (latest === undefined || !isMinimaxRefreshable(latest)) {
        throw new Error('续期期间凭据已移除或变更，未覆盖当前凭据')
      }
      if (conflict) {
        throw new Error('续期期间访问令牌发生冲突，请重新登录')
      }
      if (retry) return protectedRefresh(latest.refresh_token!, markNext => this.refreshLocked(refName, latest, markNext, false), this.ctx)
      throw new Error('续期期间凭据持续变更，请稍后重试')
    }
  }

  /** 续期给定凭据的纯网络接口；存储协调由持有 ref 锁的调用方负责。 */
  async refreshCredentialFor(credential: MinimaxCredential): Promise<MinimaxCredential> {
    if (!isMinimaxRefreshable(credential)) {
      throw new MinimaxRefreshTokenExpiredError('凭据缺少 refresh_token，请重新登录')
    }
    try {
      return await refreshMinimaxCredential(
        credential.refresh_token as string,
        this.fetchImpl,
        this.product,
      )
    } catch (error) {
      if (error instanceof MinimaxRefreshResponseError) {
        if (error.terminal) throw new MinimaxRefreshTokenExpiredError('refresh_token 已失效，请重新登录')
        throw error
      }
      throw new Error('MiniMax 续期请求或响应异常，请稍后重试')
    }
  }

  /**
   * 拉取远端模型目录（给定凭据）。
   *
   * ⚠️ **测试专用入口**（无需账号池）：`fetchModels` 是它的薄包装。
   */
  async fetchModelsWith(credential: MinimaxCredential): Promise<readonly MinimaxModelEntry[]> {
    const raw = await this.fetchRawModels(credential)
    return raw ?? this.product.fallbackModels.map(fallbackToEntry)
  }

  /**
   * 拉取**裸**远端目录：拿到就是拿到，拿不到一律 `undefined`（**不**回退兜底表）。
   *
   * 这是全插件唯一一处真正解析远端模型目录的地方；两个公开入口的差别只在
   * 「拿不到时回吐什么」：
   * - {@link fetchModelsWith} / {@link fetchModels} ⇒ **展示侧**语义，回退兜底表；
   * - {@link fetchRemoteModelsOnly} ⇒ **接线侧**语义，回 `[]`。
   *
   * ⚠ 把这个区分做在**这里**（而不是让接线自己去比对结果与兜底表）是刻意的：
   * 兜底表内容可以被改写，若远端下发的恰好与兜底表相同，「比较内容」的判据会把
   * 一次成功的拉取误判为失败。只有「解析函数返回了几个条目」这个**内部事实**
   * 能可靠区分两者。
   */
  private async fetchRawModels(credential: MinimaxCredential): Promise<readonly MinimaxModelEntry[] | undefined> {
    try {
      const url = new URL(`${this.product.apiHost}${MINIMAX_MODELS_PATH}`)
      url.searchParams.set('region', this.product.region)
      url.searchParams.set('buildEnv', this.product.buildEnv)
      let response = await this.fetchImpl(url.toString(), {
        headers: minimaxHeaders(credential),
        signal: AbortSignal.timeout(MINIMAX_REQUEST_TIMEOUT_MS),
      })
      // 社区实现：目录拒绝账号时只重试一次公开目录，不携带凭据。
      if (response.status === 401 || response.status === 403) {
        discardResponseBody(response)
        response = await this.fetchImpl(url.toString(), {
          headers: { Accept: 'application/json' },
          signal: AbortSignal.timeout(MINIMAX_REQUEST_TIMEOUT_MS),
        })
      }
      if (!response.ok) {
        discardResponseBody(response)
        return undefined
      }
      const body: unknown = await response.json().catch(() => undefined)
      const entries = parseMinimaxModelsPayload(body)
      // ⚠️ 远端成功但解析出 0 条时也回退兜底表（避免空列表让整个 provider 消失）
      if (entries.length === 0) {
        // ⚠️ **必须留日志**：否则无法区分「远端坏了」与「远端返回 0 条」，
        // 两者都静默给出兜底表，排查时只知道「模型列表不对」却找不到原因。
        // 目录是展示信息，故仍不抛错（不该让整个 provider 报错）。
        this.ctx.logger?.warn?.(
          `[${this.product.id}] 远端模型目录解析出 0 条，已回退兜底表`,
        )
        return undefined
      }
      return entries
    } catch (error) {
      // ⚠️ 远端失败静默回退，但**必须留日志**（同上：否则无从排查）。
      this.ctx.logger?.warn?.(
        `[${this.product.id}] 远端模型目录获取失败，已回退兜底表：`
        + `${error instanceof Error ? error.message : String(error)}`,
      )
      return undefined
    }
  }

  /** 拉取远端模型目录（账号池版本）。 */
  async fetchModels(pool?: AccountPool): Promise<readonly MinimaxModelEntry[]> {
    const credential = await this.resolveModelsCredential(pool)
    if (credential === undefined) return this.product.fallbackModels.map(fallbackToEntry)
    return this.fetchModelsWith(credential)
  }

  /** 目录拉取用哪份凭据：账号池优先，其次插件自存的默认凭据。 */
  private async resolveModelsCredential(
    pool?: AccountPool,
  ): Promise<MinimaxCredential | undefined> {
    if (pool !== undefined) {
      // ⚠ `getAvailableAccount` 返回 **`{ entry, credential }`**（两层），
      // **不是**「账号条目本身」—— 照抄既有 provider 的写法：
      // `const available = await pool.getAvailableAccount(id, ''); available?.credential`
      const available = await pool.getAvailableAccount(this.product.id, '')
      if (available) return available.credential as unknown as MinimaxCredential
    }
    return await this.resolveDefaultCredential()
  }
  /**
   * 只取**真远端**目录；未登录 / 上游失败 / 解析出 0 条 ⇒ `[]`。
   *
   * ⚠ 与 {@link fetchModels} 的区别是**不回退兜底表**，专供适配器与本地桥使用。
   *
   * 为什么必须有这条：适配器判「这次拿到目录了吗」的判据是「返回空数组」。
   * 若接线用 `fetchModels()`（失败时回吐兜底表），那个判据**永不命中**
   * ⇒ 兜底表被当成远端结果写进 `remoteModels` 并永久缓存，用户登录 /
   * 网络恢复后**再也不会重拉**（连失败冷却都不会开），只能重启 DSH。
   * 「回退兜底表」这件事只应由**展示侧**（适配器）做一次。
   *
   * 日志语义与 {@link fetchModelsWith} 一致（失败 / 解析 0 条都留 warn），
   * 只是**不**把兜底表当结果返回。
   */
  async fetchRemoteModelsOnly(pool?: AccountPool): Promise<readonly MinimaxModelEntry[]> {
    const credential = await this.resolveModelsCredential(pool)
    if (credential === undefined) return []
    return (await this.fetchRawModels(credential)) ?? []
  }
}

/**
 * 解析远端目录响应。
 *
 * 校验（照 asar `parseSnapshot`）：`providers[]` 含 `providerId === 'minimax'`、
 * `config.models` 是非空对象；逐条经 {@link normalizeMinimaxModel} 归一。
 */
export function parseMinimaxModelsPayload(payload: unknown): readonly MinimaxModelEntry[] {
  if (typeof payload !== 'object' || payload === null || Array.isArray(payload)) return []
  const providers = (payload as Record<string, unknown>).providers
  if (!Array.isArray(providers)) return []
  const minimax = providers.find(
    (p): p is Record<string, unknown> =>
      typeof p === 'object' && p !== null && (p as Record<string, unknown>).providerId === 'minimax',
  )
  if (minimax === undefined) return []
  const config = minimax.config
  if (typeof config !== 'object' || config === null) return []
  const models = (config as Record<string, unknown>).models
  if (typeof models !== 'object' || models === null || Array.isArray(models)) return []

  const out: MinimaxModelEntry[] = []
  for (const [id, raw] of Object.entries(models as Record<string, unknown>)) {
    // ⚠️ 把对象的 **key** 注入为 `id`（长名），条目自带的 `name` 是短名。
    // 两者都要保留 —— 合并会丢失官方展示名。
    const withId = typeof raw === 'object' && raw !== null && !Array.isArray(raw)
      ? { ...raw as Record<string, unknown>, id }
      : { id }
    const entry = normalizeMinimaxModel(withId)
    if (entry !== undefined) out.push(entry)
  }
  // ⚠️ 按远端 model_order 排序（若提供），否则保持对象插入序
  const order = (config as Record<string, unknown>).model_order
  if (Array.isArray(order)) {
    const index = new Map<string, number>()
    order.forEach((id, i) => { if (typeof id === 'string') index.set(id, i) })
    out.sort((a, b) => (index.get(a.id) ?? Number.MAX_SAFE_INTEGER)
      - (index.get(b.id) ?? Number.MAX_SAFE_INTEGER))
  }
  return out
}
