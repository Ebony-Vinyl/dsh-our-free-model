/**
 * Gemini（Cloud Code Assist）认证服务。
 *
 * 登录走**浏览器回调式 OAuth**（见 `gemini-oauth.ts`：本地 `createServer` 起回调、
 * 立即返回 `loginUrl`），续期走 `refresh_token` grant。
 *
 * 旧范式第一行是 `if (!entry.refreshable) continue` —— 那让这个布尔变成一道
 * **单向门**：任何一次把它写成 false 的路径都会让该账号此后**永远不进循环**，
 * 「自动续期没工作、重启也还是 401」，而凭据本体可能完全健康。
 * 现在的口径：`refreshable` 只是**凭据材料的镜像**，每轮由凭据本体对账得出；
 * 缺材料才写 false，凭据齐全而被误写成 false 时本轮**自动改回 true（自愈）**。
 *
 * 本方法**不看 `enabled`**：停用只应影响账号池的自动选号，不该让凭据烂掉。
 */

import { Service } from '@deepseek-ai/cordis'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { withCredentialWriteLock } from './credential-write-lock.js'
import type { Context } from '@deepseek-ai/cordis'
import type { AccountPool } from './account-pool.js'
import {
  refreshAccountWithReconcile,
  syncAccountExpiry,
  type ExpiryAccessors,
} from './expiry-sync.js'
import { SerialQueue } from './serial-queue.js'
import { ChannelNetworkError } from './channel-fetch.js'
import {
  GEMINI,
  geminiAccountLabel,
  geminiCredentialExpiresAtMs,
  isGeminiRefreshable,
  parseGeminiCredential,
  type GeminiCredential,
  type GeminiProduct,
} from './gemini.js'
import {
  credentialFromGeminiGrant,
  fetchGeminiUserInfo,
  GeminiTokenEndpointError,
  refreshGeminiCredential,
  startGeminiOAuthFlow,
  type StartedGeminiLoginFlow,
} from './gemini-oauth.js'

/**
 * 过期信息提取器（供共享实现 `refreshAccountWithReconcile` 用）。
 *
 * ⚠️ `identityOf` 的语义是「**凭据内容**」（这里取 access_token）而**不是** ref 名
 * —— 传 ref 名会恒匹配失败且**静默无报错**（`src/expiry-sync.ts:67` 记录的坑）。
 *
 * `refreshableOf` 是**诚实**的：Gemini 确实有 refresh 端点（`oauth2.googleapis.com/token`
 * 的 `refresh_token` grant），故提供它，让共享实现据此把池里的 `refreshable` 对账。
 */
export const GEMINI_EXPIRY_ACCESSORS: ExpiryAccessors<GeminiCredential> = {
  expiresAtOf: (credential) => geminiCredentialExpiresAtMs(credential),
  refreshableOf: (credential) => isGeminiRefreshable(credential),
  identityOf: (credential) => credential.access_token,
}

/** refresh_token 已失效，需要重新登录。 */
export class GeminiRefreshTokenExpiredError extends Error {
  constructor(message: string) {
    super(message)
    // ⚠️ `name` **必须**是 `'RefreshTokenExpiredError'`（与其余九个 provider 一致）。
    //
    // `src/refresh.ts:21` 的终态判据是结构化比较：
    //   `if (error.name === 'RefreshTokenExpiredError') return true`
    //   `return /refresh[_ ]?token/i.test(error.message)`
    //
    // 写成类名（`'GeminiRefreshTokenExpiredError'`）会让第一个分支**恒不命中**，
    // 只能靠第二个分支的**文案正则**兜底 —— 文案一改即静默退化成「可重试」，
    // `RefreshScheduler` 会无限重试一个永远不可能成功的续期。
    this.name = 'RefreshTokenExpiredError'
  }
}

/** 认证服务选项。 */
export interface GeminiAuthOptions {
  /** 产品配置；默认 {@link GEMINI}。 */
  product?: GeminiProduct
  /** 服务名覆盖（默认由产品 id 派生为 `geminiAuth`）。 */
  serviceName?: string
  /** 注入的 fetch（测试用）。 */
  fetchImpl?: typeof fetch
  /** 回调端口覆盖（0 = 动态端口，默认）。 */
  callbackPort?: number
}

/** 登录流程句柄（与 `gemini-oauth.ts` 同形，此处直接复用其类型）。 */
export type { StartedGeminiLoginFlow } from './gemini-oauth.js'

/** Gemini 认证服务。 */
export class GeminiAuth extends Service {
  /** 本实例所属的产品配置。 */
  readonly product: GeminiProduct
  /** 本实例默认读写的凭据 ref 名称。 */
  readonly credentialRefName: string

  /**
   * per-ref 续期互斥队列。
   *
   * ⚠️ 没有它时，「定时续期」与「按需续期」可能并发消费**同一份**
   * `refresh_token`：Google 对 refresh_token 有重放检测，交错请求会让其中一次
   * 拿到 `invalid_grant`，进而被误判成「终态失效」把好账号标死。
   */
  private readonly refreshQueues = new Map<string, SerialQueue>()
  /** 终态告警去重：同账号同服务端原因只告警一次。 */
  private readonly terminalWarned = new Map<string, string>()

  constructor(ctx: Context, private readonly options: GeminiAuthOptions = {}) {
    const product = options.product ?? GEMINI
    super(ctx, options.serviceName ?? `our-free-model:${product.id}Auth`)
    this.product = product
    this.credentialRefName = product.defaultCredentialRef
  }

  private get fetchImpl(): typeof fetch {
    return this.options.fetchImpl ?? fetch
  }

  private queueFor(refName: string): SerialQueue {
    let queue = this.refreshQueues.get(refName)
    if (queue === undefined) {
      queue = new SerialQueue()
      this.refreshQueues.set(refName, queue)
    }
    return queue
  }

  private async readCredential(refName: string): Promise<GeminiCredential | undefined> {
    const resolved = await this.ctx.credentials.resolve(credentialRef(refName))
    if (!resolved) return undefined
    return parseGeminiCredential(resolved.value)
  }

  /** 续期期间若凭据已删除或替换，丢弃旧请求结果。 */
  private async saveRefreshIfUnchanged(refName: string, original: string, next: GeminiCredential): Promise<boolean> {
    const ref = credentialRef(refName)
    return withCredentialWriteLock(this.ctx.credentials, refName, async () => {
      const current = await this.ctx.credentials.resolve(ref)
      if (!current || current.value !== original) return false
      await this.ctx.credentials.set(ref, JSON.stringify(next))
      return true
    })
  }

  /**
   * 两步式登录：**立即**返回 `loginUrl`，浏览器回调完成后落定 `result`。
   *
   * ⚠️ 不能在这里阻塞等授权完成 —— 前端 `window.open` 只在
   * transient activation 窗口内有效（见 AGENTS.md「两步式登录」）。
   */
  async startLogin(): Promise<StartedGeminiLoginFlow> {
    const started = await startGeminiOAuthFlow({
      fetcher: this.fetchImpl,
      ...this.options.callbackPort === undefined ? {} : { callbackPort: this.options.callbackPort },
      // 身份正常情况下从令牌响应的 `id_token` 解出（零额外请求）；这里的
      // userinfo 只是兜底。**兜底失败必须留日志** —— 2026-10-03 用户报障
      // 「昵称退化成池 id」时，失败被静默吞成 `{}`，现场零线索可查。
      onIdentityFailure: (reason) => {
        this.ctx.logger?.warn?.(
          `[gemini] 登录时兜底拉取账号身份失败（不影响登录，但昵称可能退化成账号 id）：${reason}`,
        )
      },
    })
    // 与 `cline-auth.ts:230-233` 同理：结果可能早于调用方 `await` 而落定，
    // 先挂空处理器避免「未处理的拒绝」告警（错误仍会传给真正的消费者）。
    started.result.catch(() => {})
    // 落盘交给调用方（RPC 的 `account.create` 分支要顺带回填 nickname/expiresAt/refreshable）。
    return started
  }

  /**
   * 落盘凭据（登录成功后调用）。
   *
   * ⚠️ 返回的 `accountId` 是 OIDC `sub` —— 它只适合当**稳定标识**
   *（换邮箱、改昵称都不影响），**不要**拿它拼展示名：`sub` 是 21 位数字，
   * 截前 8 位得到 `Gemini 10500520` 这种用户认不出的名字（2026-10-03 报障）。
   * 展示名走 `geminiAccountLabel`（邮箱优先，回退 `sub`）。
   */
  async persistLogin(
    credential: GeminiCredential,
    options: { refName: string },
  ): Promise<{ accountId?: string }> {
    await withCredentialWriteLock(this.ctx.credentials, options.refName, () =>
      this.ctx.credentials.set(credentialRef(options.refName), JSON.stringify(credential)))
    return credential.sub === undefined ? {} : { accountId: credential.sub }
  }

  /** 续期默认单凭据（`refreshTargets` 的兜底路径）。 */
  async refresh(): Promise<void> {
    const original = await this.ctx.credentials.resolve(credentialRef(this.credentialRefName))
    const credential = original ? parseGeminiCredential(original.value) : undefined
    if (credential === undefined) {
      throw new GeminiRefreshTokenExpiredError('凭据未配置，请先登录')
    }
    if (!isGeminiRefreshable(credential)) {
      throw new GeminiRefreshTokenExpiredError('凭据缺少 refresh_token，请重新登录')
    }
    const next = await this.refreshCredential(credential)
    await this.saveRefreshIfUnchanged(this.credentialRefName, original!.value, next)
  }

  /**
   * 续期**指定 ref**（RPC `account.refresh` / 定时器）。
   *
   * ⚠️ 只读写传入的 ref，**不碰**默认单凭据 ref。
   * 显式续期也用于上游 401，不能因为本地到期时间尚未到而跳过。
   */
  async refreshAccountCredential(
    refName: string,
    pool?: AccountPool,
    accountId?: string,
  ): Promise<void> {
    await this.queueFor(refName).run(async () => {
      const ref = credentialRef(refName)
      const original = await this.ctx.credentials.resolve(ref)
      const credential = original ? parseGeminiCredential(original.value) : undefined
      if (credential === undefined) throw new Error('凭据未配置')
      if (!isGeminiRefreshable(credential)) {
        throw new GeminiRefreshTokenExpiredError('凭据缺少 refresh_token，请重新登录')
      }
      const next = await this.refreshCredential(credential)
      if (!await this.saveRefreshIfUnchanged(refName, original!.value, next)) return
      await syncAccountExpiry({
        pool,
        provider: this.product.id,
        tag: `[${this.product.id}]`,
        accountId,
        credential: next,
        accessors: GEMINI_EXPIRY_ACCESSORS,
        warn: (message) => this.ctx.logger?.warn?.(message),
      })
    })
  }

  /**
   * 批量续期所有 Gemini 账号。
   *
   * **包含已停用账号**：停用只应影响自动选号，不该让凭据烂掉 ——
   * 否则用户重新启用时只能重新登录。
   *
   * 单账号失败不影响其他账号，但**必须留日志**：静默失败会让账号在 UI 上
   * 仍显示「可续期」却永远刷不动，无从排查。
   *
   * ⚠️ 判据读**凭据**，不读账号池里的 `refreshable`（见文件头注释）。
   */
  async refreshAll(pool: AccountPool): Promise<void> {
    const accounts = await pool.listAccounts(this.product.id)
    for (const entry of accounts) {
      // 与按需续期共用同一队列，直到新凭据保存和池状态对账完成才释放。
      await this.queueFor(entry.credentialRef).run(async () => {
        const ref = credentialRef(entry.credentialRef)
        let credential: GeminiCredential | undefined
        try {
          const resolved = await this.ctx.credentials.resolve(ref)
          if (!resolved) {
            // 凭据确实不存在：这才是「不可续期」的真实含义（写盘前先判，避免每轮重复写）。
            if (entry.refreshable) await pool.updateAccount(entry.id, { refreshable: false })
            return
          }
          credential = parseGeminiCredential(resolved.value)
          if (credential === undefined || !isGeminiRefreshable(credential)) {
            if (entry.refreshable) await pool.updateAccount(entry.id, { refreshable: false })
            return
          }
          if (!entry.refreshable) {
            // 池里说不能续、凭据说能续 —— 以凭据为准。这里**只记日志不回写**：
            // 下面 `refreshAccountWithReconcile` 的有效期对账本来就会把它改回来，
            // 多写一次只会让账号列表多一次无谓的整体落盘。
            this.ctx.logger?.info?.(
              `[gemini] 账号 ${entry.id} 的凭据具备续期材料，本轮恢复自动续期（此前的标记与凭据不符）`,
            )
          }
          await refreshAccountWithReconcile({
            pool,
            provider: this.product.id,
            tag: `[${this.product.id}]`,
            accountId: entry.id,
            credential,
            accessors: GEMINI_EXPIRY_ACCESSORS,
            current: entry,
            refresh: (c) => this.refreshCredential(c),
            save: async (c) => {
              if (!await this.saveRefreshIfUnchanged(entry.credentialRef, resolved.value, c)) {
                throw new Error('续期期间凭据已删除或更换，已丢弃旧结果')
              }
            },
            warn: (message) => this.ctx.logger?.warn?.(message),
            info: (message) => this.ctx.logger?.info?.(message),
          })
        } catch (error) {
          if (error instanceof GeminiRefreshTokenExpiredError) {
            const detail = error instanceof Error ? error.message : String(error)
            // ⚠️ **判终态前先确认「我刚才用的那一份 refresh_token 还是不是当前那一份」**。
            // 并发下服务端拒的是**旧的**那一份（它已因别人的成功请求而失效），
            // 而磁盘上此刻躺着一份**新的、可用**的凭据。这属于「他处已续成功」，
            // 不是「本账号不能续期」—— 不加这层判据，一次交错就会把好账号永久标死。
            const latest = await this.readCredential(entry.credentialRef).catch(() => undefined)
            if (latest !== undefined
              && isGeminiRefreshable(latest)
              && credential !== undefined
              && latest.refresh_token !== credential.refresh_token) {
              this.ctx.logger?.info?.(
                `[gemini] 账号 ${entry.id} 续期被拒但凭据已被他处更新（并发重放），`
                + `按最新凭据对账，不标记为不可续期`,
              )
              await syncAccountExpiry({
                pool,
                provider: this.product.id,
                credential: latest,
                accessors: GEMINI_EXPIRY_ACCESSORS,
                accountId: entry.id,
                current: entry,
                tag: `[${this.product.id}]`,
                warn: (message) => this.ctx.logger?.warn?.(message),
              })
              return
            }
            if (entry.refreshable) {
              try {
                await pool.updateAccount(entry.id, { refreshable: false })
              } catch {
                // 忽略 updateAccount 本身的错误
              }
            }
            const last = this.terminalWarned.get(entry.credentialRef)
            if (last !== detail) {
              this.terminalWarned.set(entry.credentialRef, detail)
              this.ctx.logger?.warn?.(
                `[gemini] 账号 ${entry.id} 的 refresh_token 已失效，已标记为不可续期（需重新登录）`
                + `；服务端原文：${detail}`,
              )
            }
          } else {
            // 非终态失败（网络抖动、5xx…）**必须留下日志**。
            this.ctx.logger?.warn?.(
              `[gemini] 账号 ${entry.id} 续期失败：`
              + `${error instanceof Error ? error.message : String(error)}`,
            )
          }
        }
      })
    }
  }

  /**
   * 一次性修复**老账号**的展示名（与 `RaccoonAuth` / `TraeAuth` 同一模式）。
   *
   * 成因：2026-10-03 之前的版本在解析令牌响应时丢掉了 `id_token`，身份只剩
   * 「userinfo 那次跨域请求」这一个失败面；它一失败（且当时**静默吞异常**），
   * 凭据就只落了 token 而无 `sub`/`email`，`geminiAccountLabel` 返 `undefined`，
   * 账号昵称于是退化成一串池 id（`gemini-6a53dbca`），用户认不出是谁。
   *
   * 光改代码只影响**新登录**的账号，故这里在启动时主动补一次。
   *
   * ## 契约
   *
   * - **幂等**：昵称已是目标值时不算变化，不触发写入。
   * - **失败不阻塞**：逐账号 catch，任何异常只记 warn。
   * - **只读补字段**：最多发一次 userinfo GET（不续期、不换 token），
   *   且**拿不到就什么都不做** —— 绝不退回去用凭据里的池 id 重算昵称，
   *   那会覆盖掉用户在 Channel Pack 里手动改过的昵称。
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
        let credential = parseGeminiCredential(resolved.value)
        if (credential === undefined) continue

        // 缺身份时补一次 userinfo（只读 GET）。注意此处**不写日志失败**——
        // 老账号的 access_token 可能早已过期，拿不到是常态，不值得刷告警。
        if (geminiAccountLabel(credential) === undefined) {
          const info = await fetchGeminiUserInfo(credential.access_token, { fetcher: this.fetchImpl })
          if (info.sub === undefined && info.email === undefined) continue
          credential = { ...credential }
          if (info.sub !== undefined) credential.sub = info.sub
          if (info.email !== undefined) credential.email = info.email
          if (!await this.saveRefreshIfUnchanged(entry.credentialRef, resolved.value, credential)) continue
        }

        const target = geminiAccountLabel(credential)
        // ⚠️ 只在**确实变化**时写账号池：`updateAccount` 是整体 replace，
        // 每次启动都写会平白落盘一次（同 Raccoon / Trae 的处理）。
        if (target !== undefined && target !== entry.nickname) {
          await pool.updateAccount(entry.id, { nickname: target })
          repaired.push(entry.id)
        }
      } catch (error) {
        this.ctx.logger?.warn?.(
          `[gemini] 修复账号 ${entry.id} 的显示名失败（不影响使用）：`
          + `${error instanceof Error ? error.message : String(error)}`,
        )
      }
    }
    return repaired
  }

  /**
   * 用 refresh_token 换取一份新凭据（**不触碰存储**）。
   *
   * 抽出来供 `refresh` / `refreshAccountCredential` / `refreshAll` 共用 ——
   * 一旦字段合并逻辑分叉，就会出现「某条路径丢了 sub/email」。
   */
  private async refreshCredential(credential: GeminiCredential): Promise<GeminiCredential> {
    const refreshToken = credential.refresh_token
    if (!refreshToken) {
      throw new GeminiRefreshTokenExpiredError('凭据缺少 refresh_token，请重新登录')
    }
    try {
      const grant = await refreshGeminiCredential(refreshToken, { fetcher: this.fetchImpl })
      // `credentialFromGeminiGrant` 保留 sub/email/cloudaicompanionProject，
      // 并在 Google 轮换 refresh_token 时回写新值。
      return credentialFromGeminiGrant(grant, credential)
    } catch (error) {
      // TLS 的 CERT_HAS_EXPIRED 属于网络故障，不能因文案含 expired 就废弃 refresh_token。
      if (error instanceof ChannelNetworkError) throw error
      if (error instanceof GeminiTokenEndpointError
        && error.status >= 400 && error.status < 500 && error.status !== 429
        && error.oauthCode === 'invalid_grant') {
        throw new GeminiRefreshTokenExpiredError('refresh_token 已失效，请重新登录')
      }
      throw error
    }
  }
}
