/*
Adapted renewal coordination from magpie-community/plugins packages/trae/index.mjs.
MIT License

Copyright (c) 2026 magpie-community contributors

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
*/

/**
 * TRAE（字节跳动 TRAE IDE）认证服务。
 *
 * 1. **续期是用 ExchangeToken（轮换 refreshToken）**，不是直接换新的 access_token。
 *    ExchangeToken 返回新 token + 新 refreshToken，旧 refreshToken 即刻失效。
 * 2. **凭据必须保留 machine_id / device_id**：续期时只改 token/expiresAt，
 *    这两个设备指纹字段**完全不动**。
 * 3. **GetUserInfo 用于登录后的默认凭据回填**，与续期无关。
 */

import { Service, type Context } from '@deepseek-ai/cordis'
import { discardResponseBody } from '../../../src/response-body.js'
import { credentialRef, type CredentialRef } from '@deepseek-ai/dsh-credentials'
import { withCredentialWriteLock } from './credential-write-lock.js'
import { LlmError } from '@deepseek-ai/dsh-llm'
import {
  TRAE_BATCH_MODELS_PATH,
  TRAE_EXCHANGE_PATH,
  TRAE_REQUEST_TIMEOUT_MS,
  TRAE_USER_INFO_PATH,
  applyTraeRefresh,
  isTraeExpired,
  isTraeRefreshable,
  readTraeBatchCatalog,
  isTraePlanRestricted,
  traeMaxWindow,
  traeRouteDetail,
  parseTraeExchangeResponse,
  parseTraeUserInfoResponse,
  traeCredentialExpiresAtMs,
  traeDisplayNickname,
  traeOAuthHeaders,
  traeSOLOHeaders,
  withTraePhone,
  type TraeCredential,
  type TraeRemoteModel,
} from './trae.js'
import { jwtExpiresAtMs } from './credential-expiry.js'
import { TRAE, type TraeProduct } from './trae-product.js'
import {
  buildTraeLoginURL,
  exchangeTraeCallback,
  runTraeLoginFlow,
  startTraeLoginFlow,
  type TraeLoginFlowOptions,
} from './trae-oauth.js'
import { classifyTraeError, isTraeTerminalError } from './trae-errors.js'
import { RefreshScheduler } from './refresh.js'
import { AccountPool } from './account-pool.js'
import {
  refreshAccountWithReconcile,
  syncAccountExpiry,
  type ExpiryAccessors,
} from './expiry-sync.js'

/**
 * TRAE 凭据 → 账号池有效期所需的提取器（`refreshAll` 与按需续期共用一份）。
 */
const TRAE_EXPIRY_ACCESSORS: ExpiryAccessors<TraeCredential> = {
  expiresAtOf: traeCredentialExpiresAtMs,
  refreshableOf: isTraeRefreshable,
  identityOf: (credential) => credential.access_token ?? '',
}

/**
 * TRAE 的默认凭据 ref。
 */
export const TRAE_CREDENTIAL_REF = 'TRAE_ACCESS_TOKEN'

/**
 * 续期被后端判定为终态（refresh_token 失效）时抛出的错误。
 */
export class RefreshTokenExpiredError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RefreshTokenExpiredError'
  }
}

/** 一次成功登录的结果。 */
export interface TraeLoginResult {
  /** 已存储的凭据 JSON 字符串。 */
  access: string
  /** 凭据过期的毫秒时间戳（无法解析时为 0）。 */
  expires: number
  /** 凭据值存储所用的凭据引用。 */
  ref: CredentialRef
  /** 打开的登录 URL。 */
  loginUrl: string
  /** 凭据是否携带 refresh_token。 */
  refreshable: boolean
}

/** 用于配置界面的只读登录状态。 */
export interface TraeLoginStatus {
  configured: boolean
  source?: string
  expiresAt?: number
  /** 存储的凭据是否可通过刷新令牌静默续期。 */
  refreshable: boolean
  /** 最近一次刷新失败的原因（如有）。 */
  refreshError?: string
}

declare module '@deepseek-ai/cordis' {
  interface Context {
    'our-free-model:traeAuth': TraeAuth
  }
}

type TraeAccountCatalog = { uid: string; models: Map<string, TraeRemoteModel>; retained: boolean }

/** 从存储值解析凭据 JSON；解析失败返回 undefined。 */
function parseCredential(value: string): TraeCredential | undefined {
  try {
    const parsed = JSON.parse(value) as TraeCredential
    return typeof parsed === 'object' && parsed !== null && typeof parsed.access_token === 'string'
      ? parsed
      : undefined
  } catch {
    return undefined
  }
}

/** `TraeAuth` 的构造选项。 */
export interface TraeAuthOptions {
  /** 注入的 fetch（测试用）。 */
  fetcher?: typeof fetch
  /** 产品配置；默认 {@link TRAE}。 */
  product?: TraeProduct
  /** 服务名覆盖（默认由产品 id 派生为 `traeAuth`）。 */
  serviceName?: string
  /** 多账号目录刷新的总截止时间（毫秒）；默认等于单请求超时。 */
  catalogTimeoutMs?: number
  /** 多账号目录刷新的并发上限；默认 4。 */
  catalogConcurrency?: number
}

const TRAE_CATALOG_CONCURRENCY = 4

/**
 * TRAE 认证服务：回调登录 + ExchangeToken 续期。
 */
export class TraeAuth extends Service {
  /** 本实例所属的产品配置。 */
  readonly product: TraeProduct

  /** 本实例默认读写的凭据 ref 名称（`TRAE_ACCESS_TOKEN`）。 */
  readonly credentialRefName: string

  private readonly scheduler = new RefreshScheduler(
    () => this.refresh(),
    (error) => {
      if (error instanceof RefreshTokenExpiredError) {
        this.markRefreshTokenInvalid()
        return
      }
      this.lastRefreshError = error instanceof Error ? error.message : String(error)
    },
  )
  // Coordinate in-flight rotations by reference and session. The credential
  // provider has no compare-and-set for refs, so re-read just before writing.
  private readonly generations = new Map<string, number>()
  private lifecycleGeneration = 0
  private catalogGeneration = 0
  private readonly renewing = new Map<string, {
    access: string; refresh: string | undefined; generation: number; lifecycle: number
    callers: Set<AbortSignal | undefined>; promise: Promise<TraeCredential>
  }>()
  private readonly unsaved = new Map<string, { snapshot: string; generation: number; lifecycle: number; next: TraeCredential }>()

  private invalidateSession(refName: string): void {
    this.generations.set(refName, (this.generations.get(refName) ?? 0) + 1)
    this.unsaved.delete(refName)
  }

  private renewStored(refName: string, original: TraeCredential, signal?: AbortSignal): Promise<TraeCredential> {
    signal?.throwIfAborted()
    const generation = this.generations.get(refName) ?? 0
    const lifecycle = this.lifecycleGeneration
    const pending = this.renewing.get(refName)
    if (pending && pending.generation === generation && pending.lifecycle === lifecycle
      && pending.access === original.access_token && pending.refresh === original.refresh_token) {
      pending.callers.add(signal)
      return pending.promise
    }
    const callers = new Set([signal])
    const ref = credentialRef(refName)
    const run = (async () => {
      const resolved = await this.ctx.credentials.resolve(ref)
      if (!resolved) throw new Error('凭据未配置')
      const current = parseCredential(resolved.value)
      if (!current) throw new Error('凭据解析失败')
      if (current.access_token !== original.access_token || current.refresh_token !== original.refresh_token) return current
      const snapshot = resolved.value
      const assertCurrent = async (): Promise<void> => {
        const latest = await this.ctx.credentials.resolve(ref)
        if ((this.generations.get(refName) ?? 0) !== generation || this.lifecycleGeneration !== lifecycle
          || !latest || latest.value !== snapshot) {
          throw new Error('Trae 续期已取消：凭据或登录会话已改变')
        }
      }
      await assertCurrent()
      // 只在交换前检查。无信号的签到、自动续期及仍在等待的会话继续共用这一次交换。
      // 交换发出后，服务商可能已经轮换令牌，必须完成原有的核验和保存。
      if (signal?.aborted && [...callers].every(caller => caller?.aborted)) {
        if (this.renewing.get(refName)?.callers === callers) this.renewing.delete(refName)
        signal.throwIfAborted()
      }
      const held = this.unsaved.get(refName)
      let next: TraeCredential
      try {
        next = held && held.snapshot === snapshot && held.generation === generation && held.lifecycle === lifecycle
          ? held.next : await this.refreshCredential(current)
      } catch (error) {
        // A refusal for an old session must not invalidate a newer sign-in.
        await assertCurrent()
        throw error
      }
      await withCredentialWriteLock(this.ctx.credentials, refName, async () => {
        await assertCurrent()
        this.unsaved.set(refName, { snapshot, generation, lifecycle, next })
        await this.ctx.credentials.set(ref, JSON.stringify(next))
      })
      const saved = this.unsaved.get(refName)
      if (saved?.next === next) this.unsaved.delete(refName)
      return next
    })()
    const entry = { access: original.access_token, refresh: original.refresh_token, generation, lifecycle, callers, promise: run }
    this.renewing.set(refName, entry)
    void run.finally(() => { if (this.renewing.get(refName) === entry) this.renewing.delete(refName) }).catch(() => {})
    return run
  }

  /** refresh_token 已被后端判定失效；登录/刷新成功时重置。 */
  private refreshTokenInvalid = false
  private lastRefreshError: string | undefined
  /** 登录会话是否仍处于活跃状态；logout()/stop() 置 false，防止在途刷新回写已登出凭据。 */
  private active = true

  /**
   * 模型目录缓存（含**空结果**）与拉取时刻。
   *
   * ⚠️ 为什么需要它：适配器的 `ensureRemoteModels` 是**只缓存非空结果**的
   * （全仓库四个适配器同一模式）—— 拉到空数组时 `remoteModels` 保持 undefined，
   * 于是**下一次** `listModels` / `resolveModel` 会再拉一次。
   *
   * 「未登录 TRAE」恰好就是恒空的情形：用户每打开一次模型选择器、每次
   * 解析模型都发起一次真实 HTTP 请求。用户报障的日志刷屏
   * （同一行 `fetchModels: calling …` 重复数十次）正是这么来的。
   *
   * 故这里**连同空结果一起缓存**，并给一个短 TTL（登录后 30s 内即可自愈，
   * 不需要用户重启宿主）。缓存的是「这次拉取的结果」，与是否有凭据无关 ——
   * 无凭据时直接返回空并缓存，避免重复走一遍凭据解析。
   */
  private modelsCache: {
    models: TraeRemoteModel[]
    byUid: Map<string, Map<string, TraeRemoteModel>>
    accounts: Map<string, TraeAccountCatalog | undefined>
    scope: string
    fresh: boolean
    at: number
  } | undefined

  private catalogScope(pool?: AccountPool): string {
    const enabled = pool?.listAccountsByProvider(this.product.id).filter(row => row.enabled) ?? []
    return JSON.stringify(enabled.map(row => [row.id, row.credentialRef]))
  }

  /** 启停、替换账号或超时都要使展示层和路由层同时失效。 */
  isCatalogCurrent(models: readonly TraeRemoteModel[], pool?: AccountPool): boolean {
    const cache = this.modelsCache
    return cache?.models === models && (!pool || cache.scope === this.catalogScope(pool))
      && Date.now() >= cache.at && Date.now() - cache.at < TraeAuth.MODELS_CACHE_TTL_MS
  }

  freshCatalog(models: readonly TraeRemoteModel[]): boolean {
    return this.modelsCache?.models === models && this.modelsCache.fresh
  }

  /** 空快照和未获取过快照的含义不同。只有后者才可以使用备用目录。 */
  hasCatalogSnapshot(models: readonly TraeRemoteModel[]): boolean {
    const cache = this.modelsCache
    return cache?.models === models && (cache.fresh || cache.byUid.size > 0)
  }

  /** 只从实际列出此模型的账号中选号。完全无快照时保留原有离线兜底。 */
  unavailableAccounts(model: string): Set<string> {
    const cache = this.modelsCache
    const ids = new Set<string>()
    if (cache && this.hasCatalogSnapshot(cache.models)) {
      for (const [id, row] of cache.accounts) {
        const route = row?.models.get(model)
        if (!route || isTraePlanRestricted(route)) ids.add(id)
      }
    }
    return ids
  }

  /** 对外只给本地账号 ID 和实际可见的条数，不返回供应商 UID 或凭据。 */
  catalogAccounts(visible: ReadonlySet<string>, pool?: AccountPool) {
    const cache = this.modelsCache
    if (!cache || !this.hasCatalogSnapshot(cache.models) || (pool && cache.scope !== this.catalogScope(pool))) return null
    return Array.from(cache.accounts, ([accountId, row]) => !row ? { accountId } : ({
      accountId, count: Array.from(row.models.keys()).filter(id => visible.has(id)).length,
      ...row.retained ? { retained: true } : {},
    }))
  }

  /** 合并目录用于展示。发请求只查实际账号的内存快照，不缓存令牌或另发请求。 */
  modelForAccount(uid: string, model: string, accountId?: string): TraeRemoteModel | undefined {
    if (accountId) {
      const row = this.modelsCache?.accounts.get(accountId)
      return row?.uid === uid ? row.models.get(model) : undefined
    }
    return this.modelsCache?.byUid.get(uid)?.get(model)
  }

  /** 模型目录缓存有效期（毫秒）。短 TTL：新登录的账号最多 30s 后可见。 */
  private static readonly MODELS_CACHE_TTL_MS = 30_000

  constructor(ctx: Context, private readonly options: TraeAuthOptions = {}) {
    const product = options.product ?? TRAE
    super(ctx, options.serviceName ?? `our-free-model:${product.id}Auth`)
    this.product = product
    this.credentialRefName = this.product.defaultCredentialRef
  }

  /** 注入的 fetch（测试用）；默认为全局 fetch。 */
  private get fetchImpl(): typeof fetch {
    return this.options.fetcher ?? fetch
  }

  /** 标记 refresh_token 已失效：停止重试，并向 status() 暴露 refreshable: false 与重新登录提示。 */
  private markRefreshTokenInvalid(): void {
    this.refreshTokenInvalid = true
    this.lastRefreshError = 'refresh_token 已失效，请重新登录'
  }

  /**
   * 运行完整登录流程并持久化凭据。
   */
  async login(
    flowOptions: { refName?: string; accountId?: string; pool?: AccountPool } & Partial<TraeLoginFlowOptions> = {},
  ): Promise<TraeLoginResult> {
    this.active = true
    const flow = await runTraeLoginFlow({
      product: this.product,
      ...this.options.fetcher === undefined ? {} : { fetcher: this.options.fetcher },
      ...flowOptions,
    })
    return this.persistLogin(flow, flowOptions)
  }

  /**
   * 两步式登录：起回调服务器并立即返回 loginUrl。
   */
  async startLogin(
    flowOptions: { refName?: string; accountId?: string; pool?: AccountPool } & Partial<TraeLoginFlowOptions> = {},
  ): Promise<{ loginUrl: string; result: Promise<TraeLoginResult>; close: () => Promise<void> }> {
    this.active = true
    const started = await startTraeLoginFlow({
      product: this.product,
      ...this.options.fetcher === undefined ? {} : { fetcher: this.options.fetcher },
      ...flowOptions,
    })
    let closed = false
    let persisting: Promise<TraeLoginResult> | undefined
    const result = started.result.then((flow) => {
      if (closed) throw new Error('TRAE 登录已取消')
      persisting = this.persistLogin(flow, flowOptions)
      return persisting
    })
    result.catch(() => {})
    return { loginUrl: started.loginUrl, result, close: async () => {
      closed = true
      await started.close()
      if (persisting) await persisting.catch(() => {})
    } }
  }

  /**
   * 持久化一次登录结果。
   */
  private async persistLogin(
    flow: { access: string; expires: number; loginUrl: string; refreshable: boolean },
    flowOptions: { refName?: string; accountId?: string; pool?: AccountPool } = {},
  ): Promise<TraeLoginResult> {
    const refName = flowOptions.refName ?? this.credentialRefName
    const ref = credentialRef(refName)
    this.invalidateSession(refName)
    await withCredentialWriteLock(this.ctx.credentials, String(ref), () => this.ctx.credentials.set(ref, flow.access))
    this.refreshTokenInvalid = false
    this.lastRefreshError = undefined
    // 新凭据落地 → 作废模型缓存，让新登录的账号立刻能列出模型
    // （否则未登录期间缓存的空结果会挡住最长 30s）。
    this.catalogGeneration++
    this.modelsCache = undefined
    this.scheduleRefresh()
    const credential = parseCredential(flow.access)
    if (flowOptions.accountId !== undefined && flowOptions.pool !== undefined) {
      await flowOptions.pool.addAccount({
        id: flowOptions.accountId,
        provider: this.product.id,
        // ⚠️ 用 `traeDisplayNickname`（手机号优先）而非直接取 `nickname`：
        // 服务端的 ScreenName 是**按 uid 自动生成的默认名**，多账号无法区分。
        // 见该函数的说明（用户报障 2026-09-27）。
        nickname: traeDisplayNickname(credential, flowOptions.accountId),
        enabled: true,
        credentialRef: flowOptions.refName ?? this.credentialRefName,
        createdAt: Date.now(),
        expiresAt: credential ? traeCredentialExpiresAtMs(credential) : undefined,
        refreshable: credential !== undefined && isTraeRefreshable(credential),
      })
    }
    return {
      access: flow.access,
      expires: flow.expires,
      ref,
      loginUrl: flow.loginUrl,
      refreshable: flow.refreshable,
    }
  }

  /** 报告凭据状态。 */
  async status(): Promise<TraeLoginStatus> {
    const ref = credentialRef(this.credentialRefName)
    const info = await this.ctx.credentials.describe(ref)
    if (!info.configured) return { configured: false, refreshable: false }
    let expiresAt: number | undefined
    let refreshable = false
    const resolved = await this.ctx.credentials.resolve(ref)
    if (resolved) {
      const credential = parseCredential(resolved.value)
      if (credential) {
        expiresAt = traeCredentialExpiresAtMs(credential)
        refreshable = isTraeRefreshable(credential) && !this.refreshTokenInvalid
      }
    }
    return {
      configured: true,
      source: info.source,
      expiresAt,
      refreshable,
      ...this.lastRefreshError === undefined ? {} : { refreshError: this.lastRefreshError },
    }
  }

  /**
   * 静默续期：ExchangeToken 换新。
   *
   * 终态判定：
   * - HTTP 401/403、或响应体命中 session-dead 标记 → 抛 RefreshTokenExpiredError
   * - 其余错误（网络抖动、5xx、429）→ 抛普通 Error，走可重试路径
   */
  async refresh(rejected?: TraeCredential, signal?: AbortSignal): Promise<void> {
    const ref = credentialRef(this.credentialRefName)
    const resolved = await this.ctx.credentials.resolve(ref)
    signal?.throwIfAborted()
    if (!resolved) throw new LlmError('未配置凭据，请先登录', 'MISSING_CREDENTIAL')
    const credential = parseCredential(resolved.value)
    if (!credential) throw new Error('凭据解析失败')
    if (rejected && (credential.uid !== rejected.uid || credential.access_token !== rejected.access_token
      || credential.refresh_token !== rejected.refresh_token)) return
    if (!isTraeRefreshable(credential)) {
      throw new RefreshTokenExpiredError('无 refresh_token，请重新登录')
    }
    try {
      await this.renewStored(this.credentialRefName, credential, signal)
      if (!this.active) return
      this.refreshTokenInvalid = false
      this.lastRefreshError = undefined
      this.scheduleRefresh()
    } catch (error) {
      if (error instanceof RefreshTokenExpiredError) this.markRefreshTokenInvalid()
      throw error
    }
  }

  /**
   * 按凭据 ref 续期指定账号的凭据。
   *
   * 同样**不触碰** `refreshTokenInvalid` / `lastRefreshError` / 调度器：
   * 那些状态属于单凭据路径，被多账号操作污染会让 UI 显示错误的失效提示。
   *
   * ⚠️ **必须回写账号池的 `expiresAt`**（issue !IKIRTT 的真实缺陷）：
   * UI 账号卡片的「有效期」读的正是池里的值，而不是凭据里 access_token 的真实
   * 过期时间。早期这里只 `credentials.set`，于是调用 `account.refresh` 后凭据确实续好了、
   * 界面却**一直显示「已过期」**，且没有任何自救手段（「重测」按钮的 refresh
   * 是刻意的 no-op）。TRAE 用 ExchangeToken 轮换 refreshToken，不回写还会让
   * 池里的 `refreshable` 与实际凭据脱节。
   *
   * @param pool 账号池；提供时会把新 `expiresAt` / `refreshable` 写回。
   * @param accountId 账号 id。**调用方已知时请显式传入** ——
   *   否则只能按凭据内容反查（代价高，且反查会跳过已停用账号）。
   */
  async refreshAccountCredential(
    refName: string,
    pool?: AccountPool,
    accountId?: string,
    rejected?: TraeCredential,
    signal?: AbortSignal,
  ): Promise<void> {
    const ref = credentialRef(refName)
    const resolved = await this.ctx.credentials.resolve(ref)
    signal?.throwIfAborted()
    if (!resolved) throw new Error('凭据未配置')
    const credential = parseCredential(resolved.value)
    if (!credential) throw new Error('凭据解析失败')
    // 拒绝可能迟于另一个调用的续期或重新登录。不能用新登录的凭据重复交换。
    if (rejected && (credential.uid !== rejected.uid || credential.access_token !== rejected.access_token
      || credential.refresh_token !== rejected.refresh_token)) return
    if (!isTraeRefreshable(credential)) {
      throw new RefreshTokenExpiredError('无 refresh_token，请重新登录')
    }
    const refreshed = await this.renewStored(refName, credential, signal)
    await syncAccountExpiry({
      pool,
      provider: this.product.id,
      credential: refreshed,
      accessors: TRAE_EXPIRY_ACCESSORS,
      accountId,
      tag: '[trae]',
      warn: (message) => this.ctx.logger?.warn?.(message),
    })
  }

  /**
   * 对一份凭据执行一次续期并返回新凭据（不触碰存储）。
   */
  private async refreshCredential(credential: TraeCredential): Promise<TraeCredential> {
    const host = credential.api_host ?? this.product.oauthHost
    const exchangeBody = {
      ClientID: this.product.clientId,
      RefreshToken: credential.refresh_token,
      ClientSecret: '-',
      UserID: '',
    }
    let response: Response
    try {
      response = await this.fetchImpl(`${host}${TRAE_EXCHANGE_PATH}`, {
        method: 'POST',
        headers: traeOAuthHeaders(this.product),
        body: JSON.stringify(exchangeBody),
        signal: AbortSignal.timeout(TRAE_REQUEST_TIMEOUT_MS),
      })
    } catch (error) {
      // 传输层失败：不能判为终态 —— 网络抖动不该让用户重新登录。
      throw new Error(`TRAE 续期网络失败：${error instanceof Error ? error.message : String(error)}`)
    }

    // 取文本再尝试解析（**不要**直接用 response.json()）：
    // 凭据失效时网关会返回 **HTML 错误页**而不是 JSON，`json()` 抛出的
    // `Unexpected token '<'` 对用户毫无意义，也看不出真正原因是凭据过期。
    const text = await response.text().catch(() => '')
    let parsed: Record<string, unknown> | undefined
    try {
      const candidate = JSON.parse(text) as unknown
      if (typeof candidate === 'object' && candidate !== null) {
        parsed = candidate as Record<string, unknown>
      }
    } catch {
      // 非 JSON：多半是网关 HTML 错误页（凭据失效的典型表现）。
      parsed = undefined
    }

    const exchange = parsed === undefined ? undefined : parseTraeExchangeResponse(parsed)
    if (exchange === undefined || exchange.accessToken.length === 0) {
      const kind = classifyTraeError(response.status, text)
      // 终态判定（三条独立依据，任一成立即需重新登录）：
      // - HTTP 401/403（状态码最权威）；
      // - 分类为 session-dead；
      // - 拿到了 2xx、响应体也是 JSON，却**没有** accessToken ——
      //   对齐 Go 的 `refresh_failed: no token in response — re-login required`
      //   与 `LobsteraiAuth.refreshCredential` 的同款处理：这不是瞬时故障，
      //   重试一万次也不会有 token，必须让调度器停下来并提示重新登录。
      const noTokenInSuccessResponse = response.ok && parsed !== undefined
      if (response.status === 401 || response.status === 403
        || isTraeTerminalError(kind) || noTokenInSuccessResponse) {
        throw new RefreshTokenExpiredError('TRAE refresh_token 已失效，请重新登录')
      }
      throw new Error(`TRAE 续期失败（HTTP ${response.status}）：${text.slice(0, 200)}`)
    }
    return applyTraeRefresh(credential, exchange)
  }

  /**
   * 批量续期本产品的所有账号。
   *
   * **包含已停用账号**（只按 `refreshable` 过滤）。
   *
   * ⚠️ **lead-time 过滤**（issue !IKIRTT）：早先这里是**无条件全量续期** ——
   * 定时器每 30 分钟就把每个账号的 refreshToken 轮换一次，与「凭据还剩多久」
   * 无关。现复用单凭据时代 `REFRESH_LEAD_MS` 的语义：**距过期不足 1 小时才刷**。
   * 跳过的账号仍会做一次**有效期对账**（见 `refreshAccountWithReconcile`），
   * 因为「不刷」与「不回写池值」正是 UI 假过期的两个来源，必须分开处理。
   */
  async refreshAll(pool: AccountPool): Promise<void> {
    const accounts = await pool.listAccounts(this.product.id)
    for (const entry of accounts) {
      if (!entry.refreshable) continue
      try {
        const ref = credentialRef(entry.credentialRef)
        const resolved = await this.ctx.credentials.resolve(ref)
        if (!resolved) {
          await pool.updateAccount(entry.id, { refreshable: false })
          continue
        }
        const credential = parseCredential(resolved.value)
        if (!credential || !isTraeRefreshable(credential)) {
          await pool.updateAccount(entry.id, { refreshable: false })
          continue
        }
        await refreshAccountWithReconcile({
          pool,
          provider: this.product.id,
          tag: '[trae]',
          accountId: entry.id,
          credential,
          accessors: TRAE_EXPIRY_ACCESSORS,
          current: entry,
          refresh: (c) => this.renewStored(entry.credentialRef, c),
          save: async () => {},
          warn: (message) => this.ctx.logger?.warn?.(message),
        })
      } catch (error) {
        if (error instanceof RefreshTokenExpiredError) {
          try {
            await pool.updateAccount(entry.id, { refreshable: false })
          } catch { /* 静默 */ }
          this.ctx.logger?.warn?.(`[trae] 账号 ${entry.id} 的 refresh_token 已失效，已标记为不可续期`)
        } else {
          this.ctx.logger?.warn?.(
            `[trae] 账号 ${entry.id} 续期失败: ${error instanceof Error ? error.message : String(error)}`,
          )
        }
      }
    }
  }

  /**
   * 一次性修复**老账号**的展示名：补 `GetUserInfo` 拿脱敏手机号并重算昵称。
   *
   * ## 为什么需要它（真实缺陷，用户报障 2026-09-27）
   *
   * > 用 trae provider 登录后用户名字显示无法区分各个用户，有其他名字昵称或者
   * > 手机尾号之类的信息可以区分吗？
   *
   * 服务端的 `ScreenName` 是**按 uid 自动生成的默认名**（`用户26815487395`
   * 这种），四个账号形态完全一致，一屏列出来认不出谁是谁。
   * `GetUserInfo` 会下发 `NonPlainTextMobile`（脱敏手机号），实测可区分。
   *
   * 光改代码只影响**新登录**的账号，已登录的老账号昵称仍是 ScreenName，
   * 故这里在启动时主动补一次 —— 与 `RaccoonAuth.repairAccountNicknames`
   * 同一模式（同因：服务端下发的名字是默认名）。
   *
   * ## 契约
   *
   * - **幂等**：昵称已是手机号时 `traeDisplayNickname` 会算出同一值，
   *   不触发写入（只在**确实变化**时落盘，否则每次启动都写一次文档）。
   * - **失败不阻塞**：逐账号 catch，任何异常只记 warn。
   * - **只读补字段**：不发续期、不动 token，只补 `phone` 与昵称。
   *
   * @returns 被修复的账号 id 列表（供日志）
   */
  async repairAccountNicknames(pool: AccountPool): Promise<string[]> {
    const repaired: string[] = []
    let entries: Awaited<ReturnType<AccountPool['listAccounts']>>
    try {
      entries = await pool.listAccounts(this.product.id)
    } catch {
      return repaired
    }

    for (const entry of entries) {
      try {
        const ref = credentialRef(entry.credentialRef)
        const resolved = await this.ctx.credentials.resolve(ref)
        if (!resolved) continue
        let credential = parseCredential(resolved.value)
        if (credential === undefined) continue

        // 缺 phone（且无 email）时补一次 GetUserInfo（只读）。
        if (
          (credential.phone === undefined || credential.phone.length === 0)
          && (credential.email === undefined || credential.email.length === 0)
        ) {
          const info = await this.fetchUserContact(credential)
          // ⚠️ **什么都没拿到就什么都不做**，不要退回去用凭据里的 ScreenName
          // 重算昵称 —— 那会用服务端的默认名覆盖掉用户在 Channel Pack 里手动改过的
          // 昵称（`account.update` 是允许改昵称的），属于无谓且有害的写入。
          if (info === undefined) continue
          credential = withTraePhone(credential, info.phone, info.email)
          const saved = await withCredentialWriteLock(this.ctx.credentials, entry.credentialRef, async () => {
            if ((await this.ctx.credentials.resolve(ref))?.value !== resolved.value) return false
            await this.ctx.credentials.set(ref, JSON.stringify(credential))
            return true
          })
          if (!saved) continue
        }

        const target = traeDisplayNickname(credential, entry.id)
        // ⚠️ 只在**确实变化**时写账号池：`updateAccount` 是整体 replace，
        // 每次启动都写会平白落盘一次（同 Raccoon 的处理）。
        if (target !== entry.nickname) {
          await pool.updateAccount(entry.id, { nickname: target })
          repaired.push(entry.id)
        }
      } catch (error) {
        this.ctx.logger?.warn?.(
          `[trae] 修复账号 ${entry.id} 的显示名失败（不影响使用）：`
          + `${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    return repaired
  }

  /**
   * 调 `GetUserInfo` 只取脱敏手机号 / 邮箱。
   *
   * ⚠️ 两者都没有时返回 `undefined` 而**不抛错**：它们只是展示信息，拿不到
   * 不应让启动流程失败（与 `exchangeTraeCallback` 对 GetUserInfo 的容错同原则）。
   * 返回 `undefined` 也让调用方能区分「确实没有」与「拿到了空值」，
   * 从而避免用服务端默认名覆盖用户手动改过的昵称。
   */
  private async fetchUserContact(
    credential: TraeCredential,
  ): Promise<{ phone?: string; email?: string } | undefined> {
    try {
      const host = credential.api_host ?? this.product.oauthHost
      const headers = traeOAuthHeaders(this.product)
      headers['X-Cloudide-Token'] = credential.access_token
      const response = await this.fetchImpl(`${host}${TRAE_USER_INFO_PATH}`, {
        method: 'POST',
        headers,
        body: JSON.stringify({ ReqSource: 'IDE', IDEVersion: this.product.ideVersion }),
        signal: AbortSignal.timeout(TRAE_REQUEST_TIMEOUT_MS),
      })
      if (!response.ok) {
        discardResponseBody(response)
        return undefined
      }
      const parsed = parseTraeUserInfoResponse(await response.json() as Record<string, unknown>)
      if (parsed === undefined) return undefined
      const phone = parsed.phone.length > 0 ? parsed.phone : undefined
      const email = parsed.email.length > 0 ? parsed.email : undefined
      return phone === undefined && email === undefined ? undefined : { phone, email }
    } catch {
      return undefined
    }
  }

  /** 移除已存储的凭据并停止任何待处理的刷新。 */
  async logout(): Promise<void> {
    this.invalidateSession(this.credentialRefName)
    this.active = false
    this.unsaved.delete(this.credentialRefName)
    this.scheduler.stop()
    await withCredentialWriteLock(this.ctx.credentials, this.credentialRefName, () =>
      this.ctx.credentials.unset(credentialRef(this.credentialRefName)))
    // 凭据已清除 → 作废模型缓存，避免登出后仍短暂列出上一个账号的模型。
    this.catalogGeneration++
    this.modelsCache = undefined
  }

  /** 停止刷新调度（不清理凭据）。 */
  stop(): void {
    this.lifecycleGeneration++
    this.active = false
    this.unsaved.clear()
    this.scheduler.stop()
  }

  /** 启动时若已有可刷新凭据则安排续期。 */
  scheduleRefresh(): void {
    void this.ctx.credentials.resolve(credentialRef(this.credentialRefName)).then((resolved) => {
      if (!resolved) return
      const credential = parseCredential(resolved.value)
      if (!credential || !isTraeRefreshable(credential)) return
      const expiresAt = traeCredentialExpiresAtMs(credential)
      if (expiresAt !== undefined) this.scheduler.arm(expiresAt)
    })
  }

  /** 从存储重载凭据，返回是否已过期。 */
  async checkExpired(): Promise<boolean> {
    const resolved = await this.ctx.credentials.resolve(credentialRef(this.credentialRefName))
    if (!resolved) return true
    const credential = parseCredential(resolved.value)
    return credential === undefined ? true : isTraeExpired(credential)
  }

  /**
   * 获取 TRAE 模型列表（`batch_get_detail_param`）。
   *
   * ## 日志约定（与其它 provider 对齐）
   *
   * **成功路径一律不打印**。早期这里用 `console.warn` 打了「calling / got N
   * models」，而本方法在冷启动阶段会被调用多次（每次 `listModels` /
   * `resolveModel` 都可能触发，见 `TraeAdapter.ensureRemoteModels`），
   * 于是整个日志被同一行刷屏 —— 用户报障「fetch 的 log 似乎太多了」。
   *
   * **「没有凭据」不是异常**：未登录 TRAE 的用户每次列模型都会走到这条分支，
   * 打日志只会制造噪声（用户报障「没有账号不需要显示 no credential
   * resolved from store」）。真正需要关注的失败（HTTP 非 2xx、网络异常）
   * 才记录。
   */
  async fetchModels(pool?: AccountPool, force = false): Promise<TraeRemoteModel[]> {
    // 命中缓存直接返回（**含空结果**）—— 见 `modelsCache` 的字段注释：
    // 适配器不缓存空结果，没有这一层就会在未登录时反复发真实请求。
    const cached = this.modelsCache
    if (!force && cached !== undefined && this.isCatalogCurrent(cached.models, pool)) {
      return cached.models
    }
    const scope = this.catalogScope(pool)
    const generation = this.catalogGeneration
    const catalog = await this.fetchModelsUncached(pool)
    if (scope !== this.catalogScope(pool) || generation !== this.catalogGeneration) return []
    if (cached !== this.modelsCache) return this.modelsCache?.scope === scope ? this.modelsCache.models : []
    this.modelsCache = { ...catalog, scope, at: Date.now() }
    return catalog.models
  }

  /** 真正发起一次拉取；日志与错误处理见 `fetchModels` 的注释。 */
  private async fetchModelsUncached(pool?: AccountPool) {
    const byUid = new Map<string, Map<string, TraeRemoteModel>>()
    // 多账号目录必须合并：不同账号对同一模型声明的窗口可能不同（实测有
    // 116K / 200K / 500K 并存）。只取「第一个可用账号」会让目录随账号
    // 顺序或限流切换而波动。这里按账号顺序各拉一次，再按能力合并取最优。
    const credentials: TraeCredential[] = []
    const owners: string[] = []
    const counts = new Map<string, TraeAccountCatalog | undefined>()
    if (pool) {
      const accounts = pool.listAccountsByProvider(this.product.id).filter((entry) => entry.enabled)
      for (const entry of accounts) {
        counts.set(entry.id, undefined)
        try {
          const resolved = await this.ctx.credentials.resolve(credentialRef(entry.credentialRef))
          if (!resolved) continue
          const credential = parseCredential(resolved.value)
          if (credential !== undefined && credential.access_token.length > 0) {
            credentials.push(credential)
            owners.push(entry.id)
          }
        } catch { /* 单个账号不可读不影响其余账号 */ }
      }
    }
    if (credentials.length === 0) {
      const resolved = await this.ctx.credentials.resolve(credentialRef(this.credentialRefName))
      const credential = resolved && parseCredential(resolved.value)
      if (credential?.access_token) credentials.push(credential)
    }

    const results = await this.fetchAccountModels(credentials)
    let merged: TraeRemoteModel[] = []
    for (let index = 0; index < credentials.length; index += 1) {
      const credential = credentials[index]
      const fresh = results[index]
      const owner = owners[index]
      const uid = credential.uid ?? ''
      const old = owner ? this.modelsCache?.accounts.get(owner) : undefined
      // 不把另一登录或另一账号的参数当作当前快照，也不把有效空列表当作请求失败。
      const previous = owner ? (old?.uid === uid ? old.models : undefined) : this.modelsCache?.byUid.get(uid)
      const snapshot = fresh !== undefined ? new Map(fresh.map(model => [model.id, model])) : uid ? previous : undefined
      if (!snapshot) continue
      if (uid) byUid.set(uid, snapshot)
      if (owner) counts.set(owner, { uid, models: snapshot, retained: fresh === undefined })
      merged = mergeTraeAccountModels(merged, [...snapshot.values()])
    }
    return { models: merged, byUid, accounts: counts, fresh: results.some(rows => rows !== undefined) }
  }

  /**
   * 并发拉取所有账号的模型目录（有界并发 + 总截止），结果保持输入顺序。
   *
   * 单个账号请求仍受 `TRAE_REQUEST_TIMEOUT_MS` 约束；总截止确保一个挂起的
   * 上游不能把多账号刷新拖成串行的 N × 30s。失败位置返回 `undefined`，
   * 由调用方决定是否沿用旧快照。
   */
  private async fetchAccountModels(credentials: readonly TraeCredential[]): Promise<Array<TraeRemoteModel[] | undefined>> {
    const results: Array<TraeRemoteModel[] | undefined> = new Array(credentials.length).fill(undefined)
    if (credentials.length === 0) return results
    const configuredTimeout = this.options.catalogTimeoutMs
    const timeoutMs = typeof configuredTimeout === 'number' && Number.isFinite(configuredTimeout) && configuredTimeout > 0
      ? Math.trunc(configuredTimeout)
      : TRAE_REQUEST_TIMEOUT_MS
    const configuredConcurrency = this.options.catalogConcurrency
    const concurrency = typeof configuredConcurrency === 'number' && Number.isFinite(configuredConcurrency) && configuredConcurrency > 0
      ? Math.trunc(configuredConcurrency)
      : TRAE_CATALOG_CONCURRENCY
    const deadline = new AbortController()
    const timer = setTimeout(() => deadline.abort(), timeoutMs)
    const aborted = new Promise<undefined>((resolve) => {
      if (deadline.signal.aborted) {
        resolve(undefined)
        return
      }
      deadline.signal.addEventListener('abort', () => resolve(undefined), { once: true })
    })
    let next = 0
    const worker = async (): Promise<void> => {
      while (!deadline.signal.aborted) {
        const index = next
        next += 1
        if (index >= credentials.length) return
        results[index] = await Promise.race([
          this.fetchModelsWithCredential(credentials[index], deadline.signal),
          aborted,
        ])
      }
    }
    try {
      await Promise.all(Array.from({ length: Math.min(concurrency, credentials.length) }, () => worker()))
    } finally {
      clearTimeout(timer)
    }
    return results
  }

  /** 用单个凭据拉取目录；失败返回 undefined，空目录返回 []。 */
  private async fetchModelsWithCredential(credential: TraeCredential, signal?: AbortSignal): Promise<TraeRemoteModel[] | undefined> {
    try {
      // ⚠️ 与 `get_detail_param`（单通道）不同，`batch_get_detail_param`
      // 的真实用途是**一次拉取全部 function 各自一套模型目录**。
      // 真实 CN IDE（Trae CN.exe 3.3.94）传的是全部 22 个 function，
      // 而不是只传几个聊天通道。只传聊天通道会让非聊天通道的条目
      // 在响应里出现位置错乱，甚至被解析器跳过。
      // 对齐真实 IDE 的做法：全部传，解析时只消费我们关心的那几条通道。
      const bodyObj = {
        functions: [
          'ui_builder_v2', 'solo_coder', 'chat_v3', 'solo_builder',
          'builder_v3', 'builder', 'chat', 'inline_chat', 'git_ai',
          'custom_agent_generation', 'utils', 'code_reviewer',
          'code_review_summary', 'solo_agent', 'solo_agent_remote',
          'solo_work_remote', 'solo_agent_lite', 'solo_work_lite',
          'solo_design_lite', 'solo_design_remote', 'multimodal',
          'system_diagnosis',
        ],
        agent_type: '',
        current_config_info: { config_name: '', is_custom_model: false },
        mode_type: 0,
        access_type: 0,
        ab_force_vids: '',
        ab_autotest_advanced_mode: 0,
        show_custom_model: true,
      }
      const url = `${this.product.agentHost}${TRAE_BATCH_MODELS_PATH}`
      const timeout = AbortSignal.timeout(TRAE_REQUEST_TIMEOUT_MS)
      const response = await this.fetchImpl(url, {
        method: 'POST',
        headers: traeSOLOHeaders(credential, this.product, false),
        body: JSON.stringify(bodyObj),
        signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
      })
      if (!response.ok) {
        discardResponseBody(response)
        // 非 2xx 是真实故障（凭据失效 / 上游异常），如实记录一次。
        this.warn(`fetchModels: HTTP ${response.status} ${response.statusText}`)
        return undefined
      }
      return readTraeBatchCatalog(await response.json() as unknown, this.product.channels)
    } catch (e) {
      this.warn(`fetchModels: ${e instanceof Error ? e.message : String(e)}`)
      return undefined
    }
  }

  /** 记录一条警告（经 `ctx.logger`，**仅失败路径**调用）。 */
  private warn(message: string): void {
    this.ctx.logger?.warn?.(`[trae-auth] ${message}`)
  }
}

/**
 * 合并多个账号返回的目录：同一模型 id 取能力最强的一条（窗口 → Max 窗口 →
 * 输出上限 → 推理档位），并保留能突破 Dev 上限的 Max 路由。
 */
function mergeTraeAccountModels(
  current: readonly TraeRemoteModel[],
  incoming: readonly TraeRemoteModel[],
): TraeRemoteModel[] {
  const byId = new Map(current.map((model) => [model.id, model]))
  for (const candidate of incoming) {
    const incumbent = byId.get(candidate.id)
    if (incumbent === undefined) {
      byId.set(candidate.id, candidate)
      continue
    }
    const best = strongerTraeModel(incumbent, candidate) ? incumbent : candidate
    const routes = [incumbent, candidate, incumbent.maxModeRoute, candidate.maxModeRoute]
      .filter((route): route is TraeRemoteModel => route !== undefined)
      .filter((route) => traeMaxWindow(route) !== undefined)
    const maxRoute = routes.sort((left, right) => (traeMaxWindow(right) ?? 0) - (traeMaxWindow(left) ?? 0)
      || traeRouteDetail(right, true) - traeRouteDetail(left, true))[0]
    byId.set(candidate.id, maxRoute !== undefined && maxRoute !== best ? { ...best, maxModeRoute: maxRoute } : best)
  }
  return [...byId.values()]
}

/** 能力比较：窗口越大越强；同窗口再看 Max 窗口、输出上限与推理档位。 */
function strongerTraeModel(left: TraeRemoteModel, right: TraeRemoteModel): boolean {
  const score = (model: TraeRemoteModel): number[] => [
    Number(!isTraePlanRestricted(model)),
    model.contextWindow ?? 0,
    traeMaxWindow(model) ?? 0,
    traeRouteDetail(model),
    model.maxOutputTokens ?? 0,
    model.reasoningConfig?.options?.length ?? 0,
  ]
  const l = score(left)
  const r = score(right)
  for (let index = 0; index < l.length; index += 1) {
    if (l[index] !== r[index]) return l[index] > r[index]
  }
  return true
}
