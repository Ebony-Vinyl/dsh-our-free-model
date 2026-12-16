import { observeStream } from './account-health.js'
import { AsyncLocalStorage } from 'node:async_hooks'
import { LlmError } from '@deepseek-ai/dsh-llm'
import { accountFailoverEnabled, accountResignOnceEnabled, isCredentialFailure } from './account-failover.js'
import type { AccountPool } from './account-pool.js'
import { pickSlot, type IdentitySlot } from './opencode-auth.js'
import { ModelQueuedError, QUEUE_MAX_ATTEMPTS, QUEUE_MAX_DELAY_MS } from './model-queue.js'
import { isAbnormalNetworkError } from './refresh.js'
import { reportLedgerAccount } from './token-ledger.js'

/**
 * 一次请求内最多做几次「凭据过期换号」。
 *
 * 取 EAC 账号渠道的账号量级（十个）：比它大没有意义（池里就这么多号），
 * 比它小会漏掉「前几个号都过期、靠后那个还能用」的真实情形。它同时是
 * 兜底的重试上限 —— 没有它，一个「凭据永远解析不出来的渠道」会让外层
 * 循环空转到 deadline。
 */
const CREDENTIAL_FAILOVER_MAX = 10

interface QueueOptions {
  accountPool?: AccountPool
  health?: AccountPool['health']
  resolveCredential?: (model?: string) => Promise<unknown>
  refresh?: (accountId?: string, reason?: 'auth', signal?: AbortSignal) => Promise<unknown>
  currentAccountId?: () => string | undefined
  nextAccount?: (model: string, tried: ReadonlySet<string>) => Promise<{ accountId: string; credential: unknown } | undefined>
  identitySlots?: (model?: string) => Promise<readonly IdentitySlot[]>
  onQueueWait?: (state: { provider: string; model: string; attempt: number; retryAfterMs: number; queueInfo: Readonly<Record<string, unknown>> }) => void
}

type Account = NonNullable<Awaited<ReturnType<AccountPool['getAvailableAccount']>>>
interface QueueRequest {
  owner: QueueOptions
  provider: string
  model: string
  tried: Set<string>
  credentialRefreshes: Set<string | undefined>
  authRefreshes: Set<string | undefined>
  /** 已发生的换号次数，用于 `CREDENTIAL_FAILOVER_MAX` 兜底。 */
  failovers: number
  /**
   * 已选定的下一跳账号（由集中层挑好、等适配器的 `resolveCredential` 取走）。
   *
   * ⚠️ 为什么必须「预挑好」而不是「只把当前账号加进 `tried` 让适配器自己重选」：
   * 各渠道在 `index.ts` 里注入的 `resolveCredential` 闭包直接捕获了**原始** `pool`
   * （`pool.getAvailableAccount(...)`），并不经过本模块包的排除代理 —— 光加 `tried`
   * 它照样可能把刚判死的账号再选回来，一直空转到 deadline。预挑 + 命中即返回，
   * 才能保证每次换号都真的前进一步。
   */
  pinned?: Account
  account?: Account
  slot?: IdentitySlot
}

const requests = new AsyncLocalStorage<QueueRequest>()

/** OpenCode 的槽在适配器内部选择，按实际发送的槽回报，不能猜账号池默认值。 */
export function reportQueueSlot(slot: IdentitySlot): void {
  const request = requests.getStore()
  if (request?.provider !== 'opencode') return
  request.slot = slot
  request.tried.add(slot.id)
}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted()
  return new Promise((resolve, reject) => {
    const finish = () => { signal?.removeEventListener('abort', abort); resolve() }
    const timer = setTimeout(finish, ms)
    const abort = () => { clearTimeout(timer); signal?.removeEventListener('abort', abort); reject(signal?.reason) }
    signal?.addEventListener('abort', abort, { once: true })
  })
}

/** 凭据覆盖只活在本次迭代的异步上下文，绝不改适配器的共享默认账号。 */
export function withQueueAccountRotation<O extends QueueOptions, A extends object>(
  provider: string,
  options: O,
  create: (options: O) => A,
  timing: { now?: () => number; sleep?: (ms: number, signal?: AbortSignal) => Promise<void> } = {},
): A {
  const now = timing.now ?? Date.now
  const sleep = timing.sleep ?? wait
  const active = () => {
    const request = requests.getStore()
    return request?.owner === options ? request : undefined
  }
  const remember = (request: QueueRequest, account: Account) => {
    request.account = account
    request.tried.add(account.entry.id)
    reportLedgerAccount(provider, account.entry.id)
  }
  const scoped: QueueOptions = { ...options }
  const pool = options.accountPool
  if (pool !== undefined) {
    scoped.accountPool = new Proxy(pool, {
      get(target, prop) {
        if (prop === 'getAvailableAccount') {
          return async (id: string, model: string, excluded?: ReadonlySet<string>) => {
            const request = active()
            const relevant = request !== undefined && id === provider && model === request.model
            const skipped = relevant ? new Set([...request.tried, ...excluded ?? []]) : excluded
            const account = await target.getAvailableAccount(id, model, skipped)
            if (account !== null && relevant) remember(request, account)
            return account
          }
        }
        const value = Reflect.get(target, prop, target)
        return typeof value === 'function' ? value.bind(target) : value
      },
    })
    if (options.nextAccount !== undefined) {
      scoped.nextAccount = async (model, tried) => {
        const request = active()
        const relevant = request !== undefined && model === request.model
        const next = await options.nextAccount!(model, relevant ? new Set([...tried, ...request.tried]) : tried)
        if (next !== undefined && relevant) {
          const entry = pool.listAccountsByProvider(provider).find(account => account.id === next.accountId)
          if (entry !== undefined) remember(request, { entry, credential: next.credential as Account['credential'] })
        }
        return next
      }
    }
    if (options.resolveCredential !== undefined) {
      scoped.resolveCredential = async model => {
        const request = active()
        if (request?.pinned !== undefined) {
          // 集中层已挑好下一跳账号：直接交付，绕开下面所有「重新选号」分支。
          const pinned = request.pinned
          request.pinned = undefined
          remember(request, pinned)
          return pinned.credential
        }
        if (request?.account !== undefined) {
          const others = new Set(pool.listAccountsByProvider(provider).filter(account => account.id !== request.account!.entry.id).map(account => account.id))
          if (options.nextAccount !== undefined) {
            // 复用原选号策略验证当前账号；不能用 scoped.nextAccount，它会排除当前已试账号。
            const next = await options.nextAccount(request.model, others)
              ?? await options.nextAccount(request.model, request.tried)
            if (next === undefined) {
              throw new LlmError(`${provider}: 当前账号不可用或无法确认余额，且没有符合渠道策略的备用账号`, 'QUEUE')
            }
            const entry = pool.listAccountsByProvider(provider).find(account => account.id === next.accountId && account.enabled
              && !((account.modelRateLimits?.[request.model] ?? 0) > Date.now()))
            if (entry === undefined) throw new LlmError(`${provider}: 当前请求的账号已移除、停用或受限`, 'QUEUE')
            remember(request, { entry, credential: next.credential as Account['credential'] })
            return next.credential
          }
          const next = await pool.getAvailableAccount(provider, request.model, others)
            ?? await pool.getAvailableAccount(provider, request.model, request.tried)
          if (next === null) throw new LlmError(`${provider}: 当前账号不可用，且没有可用的备用账号`, 'QUEUE')
          remember(request, next)
          return next.credential
        }
        const credential = await options.resolveCredential!(model)
        if (request !== undefined && credential !== null && typeof credential === 'object') {
          const field = provider === 'zcode' ? 'zcode_jwt' : 'access_token'
          const token = (credential as Record<string, unknown>)[field]
          if (typeof token === 'string' && token.length > 0) {
            const id = await pool.findAccountIdByIdentityField(provider, field, token).catch(() => '')
            const entry = pool.listAccountsByProvider(provider).find(account => account.id === id && account.enabled)
            if (entry !== undefined) remember(request, { entry, credential: credential as Account['credential'] })
          }
        }
        return credential
      }
    }
    if (options.currentAccountId !== undefined) {
      scoped.currentAccountId = () => active()?.account?.entry.id ?? options.currentAccountId!()
    }
  }
  if (options.refresh !== undefined) {
    scoped.refresh = async (accountId, reason, signal) => {
      const request = active()
      const id = accountId ?? request?.account?.entry.id
      if (request !== undefined) {
        // 初始凭据刷新和服务端认证续期各保留一次，预算跨排队重启并按账号隔离。
        const budget = reason === 'auth' ? request.authRefreshes : request.credentialRefreshes
        if (budget.has(id)) throw new LlmError(`${provider}: 当前账号已尝试${reason === 'auth' ? '认证续期' : '凭据刷新'}，停止重复刷新`, 'AUTH')
        budget.add(id)
      }
      return signal === undefined
        ? options.refresh!(id, reason)
        : options.refresh!(id, reason, signal)
    }
  }
  if (options.identitySlots !== undefined) {
    scoped.identitySlots = async () => {
      const request = active()
      const slots = await options.identitySlots!(request?.model)
      if (request?.slot === undefined) return slots
      const current = slots.find(slot => slot.id === request.slot!.id)
      return [...current === undefined ? [] : [current], ...slots.filter(slot => !request.tried.has(slot.id))]
    }
  }
  /**
   * 凭据类失败（`AUTH` / `MISSING_CREDENTIAL`）的集中恢复：先按需续签**一次**，
   * 再换到下一个账号。返回 `true` 表示外层应当重开本次请求。
   *
   * ## 为什么放在集中层而不是各适配器
   * 十个 EAC 渠道里换号能力参差：TRAE/LobsterAI/Cline/Loomy/Raccoon/Gemini 各自
   * 有 401/403 处理，而 MiniMax 有「过期就先 refresh」却**完全没有换号逻辑**。
   * 逐个适配器补一遍会把同一套语义写十份，且必然漏掉一两个；这里在
   * `resolveCredential` 的外层统一兜住，天然覆盖所有走账号池的渠道。
   *
   * ## 两个开关互相独立
   * 「过期自动换号」与「首次过期自动续签一次」是**两个独立**的偏好：只开续签
   * 不开换号 = 续签成功就用，失败就把原错误抛给用户；只开换号不开续签 =
   * 一个号过期就直接换下一个。任何一个都不隐含另一个。
   *
   * ## 不覆盖各渠道刻意的「不换号」判断
   * 本函数只在**错误已经抛到外层**时介入，所以 Qoder（仅业务码 `105`/401 才续期）
   * 与 ZCode（401/1002、3012 一律不换号）内部作出的决定不会被推翻 —— 它们自己
   * 处理完仍失败时才会走到这里，而那时换号正是期望行为。
   *
   * ## 「仅一次」如何保证
   * 复用 `request.authRefreshes`（原本给「服务端认证续期」记账的预算）：
   * 以账号 id 为键，同一账号在本次请求内最多续签一次，跨排队重启也不会重置。
   * 不新增任何字段，避免出现第二套刷新预算。
   */
  const recoverCredential = async (request: QueueRequest): Promise<boolean> => {
    const failover = accountFailoverEnabled()
    const resign = accountResignOnceEnabled()
    // 两个开关都关：**逐字保持原样**，错误一路向上，与未启用前完全一致。
    if (!failover && !resign) return false
    if (request.failovers >= CREDENTIAL_FAILOVER_MAX) return false
    const currentId = request.account?.entry.id ?? options.currentAccountId?.()

    // ---- 1) 首次发现该账号不可用 → 自动续签一次 ----
    if (resign && scoped.refresh !== undefined && !request.authRefreshes.has(currentId)) {
      try {
        // 走 `scoped.refresh` 而不是 `options.refresh`：预算记账只有这一处实现，
        // 适配器自己稍后再续期时会看到同一份预算，不会续签第二次。
        await scoped.refresh(currentId, 'auth')
        // 续签成功：把**同一账号**（新凭据）钉为下一跳并重试它。
        // ⚠️ 必须重新从池里读凭据：适配器手里的旧凭据副本仍是过期的那个。
        if (pool !== undefined && currentId !== undefined) {
          const entry = pool.listAccountsByProvider(provider).find(account => account.id === currentId)
          const credential = entry === undefined ? undefined : await pool.resolveCredentialForAccount(currentId)
          if (entry !== undefined && credential !== undefined) {
            request.pinned = { entry, credential: credential as Account['credential'] }
            return true
          }
        }
        // 没有账号池（或账号已不在池里）：让适配器自己重新解析一次凭据。
        request.account = undefined
        return true
      } catch (refreshError) {
        /**
         * 续签失败：两种失败的处理**必须不同**。
         *
         * - **网络错误**（断网/代理/DNS）：排除该账号、**不记任何不可用标记**。
         *   断网不是这个账号的错，把它记成「凭据过期」会因为一次网络抖动
         *   连锁判死十个账号；但本轮也不该在同一个号上反复空转，故继续往下
         *   换号。等网络恢复后下一次请求重新判断。
         * - **凭据确实失效**：同样继续换号；真正的「需要重新登录」由适配器
         *   自己抛的那条原始 `AUTH` 错误承载，这里不再另造一条。
         */
        if (!isAbnormalNetworkError(refreshError) && !failover) {
          // 续签失败且不允许换号：把原始凭据错误原样抛给用户。
          return false
        }
      }
    }

    // ---- 2) 换到下一个账号 / 槽位 ----
    if (!failover) return false
    request.failovers += 1
    // 当前账号本轮作废：所有选号路径都要绕开它。
    if (currentId !== undefined) request.tried.add(currentId)
    request.account = undefined

    // 渠道自定义选号优先（Loomy 的永久积分锁定等策略不能退回通用池绕过它）。
    if (options.nextAccount !== undefined) {
      const next = await options.nextAccount(request.model, new Set(request.tried))
      if (next === undefined) return false
      const entry = pool?.listAccountsByProvider(provider).find(account => account.id === next.accountId)
      if (entry === undefined) return false
      request.pinned = { entry, credential: next.credential as Account['credential'] }
      return true
    }
    if (pool !== undefined) {
      const next = await pool.getAvailableAccount(provider, request.model, request.tried)
      if (next === null) return false
      request.pinned = next
      return true
    }
    // 身份槽位渠道（OpenCode）：换的是「槽」而不是「账号」。
    if (options.identitySlots !== undefined) {
      if (request.slot !== undefined) request.tried.add(request.slot.id)
      const next = pickSlot(await options.identitySlots(request.model), request.model, request.tried)
      if (next === undefined) return false
      request.slot = next
      return true
    }
    return false
  }
  const adapter = create(scoped as O)

  const stream = async function* (input: unknown, open: () => AsyncIterable<unknown>): AsyncIterable<unknown> {
    const { model, signal } = input as { model: string; signal?: AbortSignal }
    const request: QueueRequest = { owner: options, provider, model, tried: new Set(), credentialRefreshes: new Set(), authRefreshes: new Set(), failovers: 0 }
    const deadline = now() + 30 * 60_000
    let attempts = 0, queued = 0, since: number | undefined
    let delivered = false
    for (;;) {
      signal?.throwIfAborted()
      if (now() >= deadline) throw new LlmError(`${provider}: 排队等待超时`, 'QUEUE')
      const iterator = observeStream(pool?.health ?? options.health, provider, model, signal, open)[Symbol.asyncIterator]()
      try {
        for (;;) {
          const step = await requests.run(request, () => iterator.next())
          if (step.done) return
          delivered = true
          yield step.value
        }
      } catch (error) {
        if (error instanceof ModelQueuedError && !delivered) {
          signal?.throwIfAborted()
          if (++attempts > QUEUE_MAX_ATTEMPTS || now() >= deadline) {
            throw new LlmError(`${provider}: 排队重试次数或等待时间已用尽`, 'QUEUE')
          }
          queued += 1
          since ??= now()
          if (queued >= 3 || now() - since >= 20_000) {
            queued = 0
            since = now()
            if (scoped.nextAccount !== undefined) {
              // Loomy 的永久积分锁定等策略属于渠道选号入口，不能退回通用池绕过它。
              const next = await requests.run(request, () => scoped.nextAccount!(model, request.tried))
              if (next !== undefined) continue
            } else if (pool !== undefined) {
              const next = await pool.getAvailableAccount(provider, model, request.tried)
              if (next !== null) {
                remember(request, next)
                continue
              }
            } else if (options.identitySlots !== undefined && request.slot !== undefined) {
              const next = pickSlot(await options.identitySlots(model), model, request.tried)
              if (next !== undefined) {
                request.slot = next
                request.tried.add(next.id)
                continue
              }
            }
          }
          const waitMs = Math.min(Math.max(100, error.retryAfterMs ?? 1_000), QUEUE_MAX_DELAY_MS, deadline - now())
          try {
            options.onQueueWait?.({ provider, model, attempt: attempts, retryAfterMs: waitMs, queueInfo: error.queueInfo })
          } catch {}
          await sleep(waitMs, signal)
          continue
        }
        // ---- 凭据类失败的集中恢复（过期自动换号 / 首次过期续签一次）----
        // ⚠️ 只在**尚未投递任何输出**时介入：已经 yield 过分片后再换号重放，
        // 会把同一段内容输出两遍。
        if (delivered || !isCredentialFailure(error)) throw error
        if (!await requests.run(request, () => recoverCredential(request))) throw error
      } finally {
        await requests.run(request, () => iterator.return?.())
      }
    }
  }

  return new Proxy(adapter, {
    get(target, prop) {
      const value = Reflect.get(target, prop, target)
      if (prop === 'stream' && typeof value === 'function') {
        return (input: unknown) => stream(input, () => value.call(target, input))
      }
      if (prop === 'prepareCall' && typeof value === 'function') {
        return async (...args: unknown[]) => {
          const call = await value.apply(target, args)
          return { ...call, stream: (input: unknown) => stream(input, () => call.stream(input)) }
        }
      }
      return typeof value === 'function' ? value.bind(target) : value
    },
  })
}
