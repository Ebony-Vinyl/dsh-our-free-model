/**
 * 限流标记重测（retest）与重置（reset）。
 *
 * 背景：账号卡片上的「限额重置」只是**一次 429 事件的快照**——它记录的是
 * 服务端当时给出的"预计恢复时间"，而不是该账号此刻的真实可用性。服务端
 * 常在重置时间到达前提前放行，于是出现「显示超额使用但发消息正常回复」。
 * 本模块让用户能主动验证并清理这些过期标记。
 *
 * 两个动作，语义严格区分：
 *
 * - **重测（retest）**：按标记逐个发最小对话请求。TRAE 遇到冷却或明确拒绝时停止。
 *   只有请求正常完成才清除该模型的标记；仍被拒绝（限流）则保留标记，并把
 *   原因回传给 UI。这样标记始终反映"最近一次实测结果"。
 * - **重置（reset）**：不做任何网络请求，直接清除标记。用于用户已知额度
 *   已恢复、只想清掉显示的情况。
 *
 * 两点关键设计：
 *
 * 1. **不传 accountPool 给适配器**。适配器只在拿到 accountPool 时才会切换
 *    账号、写限流标记；探测必须只针对**指定账号**、且不能产生副作用，否则
 *    "重测 A 账号"会顺带污染其他账号的标记。
 * 2. **停用账号也要能重测**。用户明确要求这一点，因此凭据解析走
 *    `resolveCredentialForAccount`（按 id，不检查 enabled），而非
 *    `getAvailableAccount`（自动选择，只认启用账号）。
 */

import { isSupportedProvider } from './channel-pack-store.js'
import { credentialRef } from '@deepseek-ai/dsh-credentials'
import { createUserMessage, LlmError } from '@deepseek-ai/dsh-llm'
import { LobsteraiAdapter } from './lobsterai-adapter.js'
import { QoderAdapter } from './qoder-adapter.js'
import { ClineAdapter } from './cline-adapter.js'
import { ZcodeAdapter, ZcodeAdmissionError } from './zcode-adapter.js'
import { TraeAdapter, TraeLimitTracker } from './trae-adapter.js'
import { isTraeAccessRejected } from './trae-errors.js'
import { isRateLimited, parseRateLimitError } from './rate-limit.js'
import { lobsteraiProductById } from './lobsterai-product.js'
import { qoderProductById } from './qoder-product.js'
import { clineProductById } from './cline-product.js'
import { zcodeProductById } from './zcode-product.js'
import { GeminiAdapter } from './gemini-adapter.js'
import { MinimaxAdapter } from './minimax-adapter.js'
import { RaccoonAdapter } from './raccoon-adapter.js'
import { LoomyAdapter } from './loomy-adapter.js'
import { TRAE } from './trae-product.js'
import {
  traeChatIdentitySeed, isTraePlanRestricted, TRAE_BATCH_MODELS_PATH,
  parseTraeBatchModelList, traeSOLOHeaders, traeCatalogHosts, traeCatalogRequestBody,
  TRAE_CATALOG_REFERER,
} from './trae.js'
import { GEMINI, GEMINI_DEFAULT_PROJECT, GEMINI_SESSION_LANE_SMOKE } from './gemini.js'
import { LOOMY } from './loomy-product.js'
import { MINIMAX } from './minimax-product.js'
import { RACCOON } from './raccoon-product.js'
import type { LobsteraiCredential } from './lobsterai.js'
import type { QoderCredential } from './qoder.js'
import type { ClineCredential } from './cline.js'
import type { ZcodeCredential } from './zcode.js'
import type { TraeCredential, TraeRemoteModel } from './trae.js'
import type { GeminiCredential } from './gemini.js'
import type { LoomyCredential } from './loomy.js'
import type { MinimaxCredential } from './minimax.js'
import type { RaccoonCredential } from './raccoon.js'
import type {
  ProbeAccountResult,
  ProbeModelResult,
  ProviderAccountEntry,
  RpcResetResponse,
  RpcRetestResponse,
  RpcTestAccountResponse,
} from './types.js'

/**
 * TRAE 的 provider id。
 */
const TRAE_PROVIDER_ID = 'trae'

/**
 * 探测可能涉及的凭据联合类型。
 *
 * 提为具名别名而非在各处重复多元联合：新增 provider 时只需改这一处，
 * 避免签名与实现漂移（本文件已**四次**因「分派表没跟上新增 provider」出缺陷）。
 */
type ProbeCredential =
  | LobsteraiCredential
  | QoderCredential
  | ClineCredential
  | ZcodeCredential
  | TraeCredential
  | GeminiCredential
  | MinimaxCredential
  | RaccoonCredential

/** 探测请求的提示语（与 e2e 探针保持一致，最大化可比性）。 */
const PROBE_PROMPT = '只回答两个字：收到'

/**
 * 探测请求的 system 提示。
 *
 * ⚠️ **不可省略，也刻意不随产品切换**（真实缺陷，用户报障）。
 *
 * 实测（2026-09-25，同一凭据各发一次最小请求）：
 */
const PROBE_SYSTEM = 'You are a helpful assistant.'

/**
 * 单次探测的超时（毫秒）。
 */
const PROBE_TIMEOUT_MS = 120_000

/**
 * 「测试」候选链最多试几个模型。
 *
 * 只测目录第一个模型会把「目录首个是自动路由占位模型」误报成「账号不可用」：
 * TRAE 的目录第一个是 `doubao-for-auto`，实测回 `3003 model service is
 * unavailable`，而同样凭据下前 12 个模型里有 10 个是通的（#681）。
 */
const PROBE_CANDIDATES_MAX = 4

/** 候选链里单次尝试的超时。 */
const PROBE_ATTEMPT_TIMEOUT_MS = 20_000

/**
 * 候选链的总预算。
 *
 * 客户端给 `account.test` 的 RPC 超时是 90s，4 次尝试必须留在里面，否则
 * 「测试」会以超时收场 —— 那比一次明确的失败更难排查。
 */
const PROBE_TOTAL_BUDGET_MS = 80_000

/**
 * 重测/重置所需的最小账号池接口。
 *
 * 只声明实际用到的方法，使本模块可脱离 Cordis 上下文单测；
 * 真实的 {@link AccountPool} 结构上即满足此接口。
 */
export interface ProbePool {
  /** 按 id 查找账号（含已停用）。 */
  findAccount(id: string): ProviderAccountEntry | undefined
  /** 列出某 provider 的全部账号（含已停用）。 */
  listAccountsByProvider(provider: string): ProviderAccountEntry[]
  /** 按 id 解析凭据（不检查 enabled）。 */
  resolveCredentialForAccount(id: string): Promise<ProbeCredential | undefined>
  /** 清除限流标记；modelIds 省略时清除全部。返回清除条数。 */
  clearModelRateLimits(accountId: string, modelIds?: readonly string[]): Promise<number>
  /**
   * 写入/更新某账号某模型的限流重置时刻。
   */
  updateModelRateLimit(accountId: string, modelId: string, resetAtMs: number): Promise<void>
}

/** 探测依赖注入点（测试可覆盖）。 */
export interface ProbeDeps {
  /** 发起探测请求的函数；默认使用真实适配器。 */
  probe?: (entry: ProviderAccountEntry, modelId: string) => Promise<ProbeModelResult>
  /** 单次探测超时；默认 {@link PROBE_TIMEOUT_MS}。 */
  timeoutMs?: number
  /**
   * TRAE 的 agent-v3 / agent-v5 通道开关（RPC 层读用户偏好/环境变量后传入）。
   * 探测必须与真实对话走同一条上游通道：旧 `llm_utils_chat` 被上游 403 U002
   * 拒绝时，用旧通道探测会把可用账号一律报成「测试失败」。
   */
  traeAgentV3?: boolean
  traeAgentV5?: boolean
  /**
   * 出网实现（渠道的 `network.fetch`，含插件出口代理）。
   *
   * 探测同样属于面板触发的网络请求，裸 `fetch` 会绕开出口代理（#762 同因）。
   * 省略时回落到全局 `fetch`（单测/无出口环境即此路径）。
   */
  fetchImpl?: typeof fetch
}

/**
 * 判断一次探测失败是否**属于限流**。
 *
 * 区分限流与其他失败（鉴权过期、网络中断）很重要：只有限流才算
 * "标记仍然有效"，其他失败说明"无法确认"，两种都应该保留标记，
 * 但回传给用户的文案不同。
 */
function isRateLimitFailure(error: unknown): boolean {
  if (error instanceof LlmError) {

    // 是 'QUOTA'——两者都认，避免因词汇差异把限流误判成"未知错误"。
    if (error.code === 'RATE_LIMIT' || error.code === 'QUOTA_EXCEEDED' || error.code === 'QUOTA') return true
  }
  const message = error instanceof Error ? error.message : String(error)
  return isRateLimited(message)
}

/** TRAE 探针目录拉取的单次超时（毫秒）。目录很小，正常一次往返即可返回。 */
const PROBE_TRAE_CATALOG_TIMEOUT_MS = 15_000

/**
 * 用**探针自己的凭据**拉一次 TRAE 模型目录（探针专用：不读也不写全局目录缓存，
 * 不触碰任何别的账号）。
 *
 * 为什么探测必须带目录：TRAE 的模型路由（Dev / Max / 直连 raw chat）来自目录里
 * 每个模型的 `rawModelName` / `maxModeRoute`。没有目录时适配器只能拿
 * `fallbackModels` 兜底，此时 `rawModelName` 缺失 → 请求落到 SOLO 端点
 * `/api/agent/v3/llm_utils_chat` 并带 `config_name`，上游可能返回
 * `4011`（"requests have exceeded the rate limit"），于是「测试」把一个好好
 * 的账号报成被限流，且重测永远清不掉标记。
 *
 * 失败时抛错（而不是返回空数组）：返回空数组会让适配器静默回退到 SOLO 路由，
 * 再次得到那条与真实原因无关的 4011。抛错则如实上报为「无法确认：…」。
 */
async function probeTraeCatalog(
  credential: TraeCredential,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
): Promise<TraeRemoteModel[]> {
  const hosts = traeCatalogHosts(TRAE)
  const body = JSON.stringify(traeCatalogRequestBody())
  let lastFailure = ''
  for (let index = 0; index < hosts.length; index += 1) {
    const host = hosts[index]
    let response: Response
    try {
      response = await fetchImpl(`${host}${TRAE_BATCH_MODELS_PATH}`, {
        redirect: 'manual',
        method: 'POST',
        headers: traeSOLOHeaders(credential, TRAE, false, 0, TRAE_CATALOG_REFERER),
        body,
        signal,
      })
    } catch (error) {
      if (signal.aborted) throw error
      lastFailure = `${host} ${error instanceof Error ? error.message : String(error)}`
      continue
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      lastFailure = `${host} HTTP ${response.status}`
      // 4xx 是凭据/请求问题，换域名只会掩盖；只有 5xx 才回退旧域名。
      if (response.status < 500) throw new Error(`TRAE 目录拉取失败：HTTP ${response.status}`)
      continue
    }
    const models = parseTraeBatchModelList(await response.json() as unknown, TRAE.channels)
    if (models.length === 0) throw new Error('TRAE 目录拉取失败：响应中没有可用模型')
    return models
  }
  throw new Error(`TRAE 目录拉取失败：${lastFailure || '网络不可用'}`)
}

/** 用真实适配器对指定账号的指定模型发一次最小请求。 */
async function probeWithAdapter(
  entry: ProviderAccountEntry,
  credential: ProbeCredential,
  modelId: string,
  timeoutMs: number,
  scope: ProbeScope,
  fetchImpl?: typeof fetch,
  preferences: Pick<ProbeDeps, 'traeAgentV3' | 'traeAgentV5'> = {},
): Promise<ProbeModelResult> {
  if (!isSupportedProvider(entry.provider)) throw new Error('provider-unsupported: 不支持此渠道')
  // 客户端要显示耗时，而它此前一直读 `value.ms` —— 服务端从没返回过这个字段，
  // 于是界面永远显示「连接正常（— ms）」（#681）。
  const startedAt = Date.now()
  let signal = AbortSignal.timeout(timeoutMs)
  const ref = credentialRef(entry.credentialRef)

  // 刻意不传 accountPool / fetchRemoteModels：
  // - 不传 accountPool → 只测这一个账号，且探测本身不写限流标记；
  // - 不传 fetchRemoteModels → 避免为一次探测额外拉取远端模型目录。
  //   **唯一例外是 TRAE**：它的模型路由（raw chat / Max）取自目录里的
  //   `rawModelName`，缺目录会回退到 SOLO 端点并吃到与账号状态无关的 4011；
  //   故 TRAE 分支用本次探测的凭据现拉一份私有目录（`probeTraeCatalog`）。
  //
  // refresh 设为 no-op：探测不应触发全局续期流程（那会影响其他账号与
  // 其他并发会话），凭据真的过期就让它以 AUTH 失败并如实上报。
  //
  // **七条产品线各自选适配器**，顺序不能颠倒也不能漏判：

  // - LobsterAI → LobsteraiAdapter（自己的端点与头族）；
  // - Qoder 系（qoder / qodercn）→ QoderAdapter（WASM 加密体 + 签名头族）；
  // - Cline → ClineAdapter（WorkOS 凭据 + 自己的端点）；
  // - ZCode（智谱）→ ZcodeAdapter（Anthropic Messages 体 + 阿里云 captcha 参数）；
  // - TRAE → TraeAdapter（SOLO 格式请求体 + Cloud-IDE-JWT 头族）；

  //
  // ⚠️ **这个分派表已四次因「新增 provider 没同步」而出缺陷**，改它前先读完：
  //

  // 2. 加了 lobsterai 分支后**仍漏掉 trae** → TRAE 账号同样落入 else，

  //    缺陷时发现，实测 `productById('trae')` 与 `lobsteraiProductById('trae')`
  //    均为 undefined）；
  // 3. 加了 trae 分支后**仍漏掉 qoder / qodercn / cline** → 三者同样落入

  //    凭据。它们的「重测 / 重置」按钮**确实会渲染**（`RATE_LIMIT_CAPABILITIES`
  //    对未登记的 provider 默认视为有限流，当时只有 loomy 显式登记为 false），
  //    且 Qoder 的额度受限**每次都会**写 `modelRateLimits`（按 UTC+8 当日
  //    24:00 标记），于是「点重测 → 拿到签名错误 → 标记也清不掉」成为稳定
  //    可复现的死循环；
  // 4. 补上 qoder / qodercn / cline 之后**仍漏掉 zcode**（本次）→ 同型第 4 次。
  //    它的写入点 `zcode-adapter.ts` 的 `switchAccountOnQuota()` 与 Qoder
  //    **完全同款**（同样按 UTC+8 当日 24:00 标记该模型），而那个写入点是
  //    在本分支建立**之后**才进 master 的 —— 正是「清单靠记忆维护」必漏的情形。
  //
  // ⚠️ **判据是「该 provider 会不会写 `modelRateLimits`」**（写了才有重测按钮、
  // 才需要在这里分派）。但**不要靠记忆维护清单**，直接机械核对写入方：
  //
  //     grep -n 'updateModelRateLimit(' src/*.ts
  //
  // 命中者（除 `account-pool.ts` 的定义与 `account-probe.ts` 自身的回写）的每个

  // 积分耗尽时静默降级、**不写**标记，故它落 else 无害（`retestAccount`
  // 取不到 modelId 时根本不构造适配器）。新增 provider 时务必同步本分支，
  // 并补 `tests/unit/account-probe-adapter.spec.ts` 的对应用例。
  const lobsteraiProduct = lobsteraiProductById(entry.provider)
  const qoderProduct = qoderProductById(entry.provider)
  const clineProduct = clineProductById(entry.provider)
  const zcodeProduct = zcodeProductById(entry.provider)
  let adapter:
    | LobsteraiAdapter
    | QoderAdapter
    | ClineAdapter
    | ZcodeAdapter
    | TraeAdapter
    | GeminiAdapter
    | LoomyAdapter
    | MinimaxAdapter
    | RaccoonAdapter
  if (lobsteraiProduct !== undefined) {
    adapter = new LobsteraiAdapter({
      credentialRef: ref,
      resolveCredential: async () => credential as LobsteraiCredential,
      refresh: async () => {},
      product: lobsteraiProduct,
    })
  } else if (qoderProduct !== undefined) {
    // Qoder 国际版与中国版**共用同一个适配器类**，差异全在 product 配置里
    // （区域端点、client_id、模型表）。探测只发一次最小纯文本请求，不涉及
    // 工具/图片，故除了 product 之外无需注入其它钩子；`uid` 由凭据自身携带
    // （旧凭据缺 uid 时适配器会明确报错，而不是发出必然失败的请求）。
    adapter = new QoderAdapter({
      credentialRef: ref,
      resolveCredential: async () => credential as QoderCredential,
      refresh: async () => {},
      product: qoderProduct,
    })
  } else if (clineProduct !== undefined) {
    adapter = new ClineAdapter({
      credentialRef: ref,
      resolveCredential: async () => credential as ClineCredential,
      refresh: async () => {},
      product: clineProduct,
    })
  } else if (zcodeProduct !== undefined) {
    // ZCode 的免费额度通道（`/zcode-plan/anthropic`）**按需**要 captcha：
    // 默认先不带验证头探一次，被 `3007` 拒才产出（需要验证时复用同一个 param
    // 必再得 `3007`）。
    // ⇒ 探测路径若上游当下不要验证，**不会**拉起浏览器；要验证才拉。
    //
    // ⚠️ 已知取舍：探测路径**没有** `mintCaptcha` 透传通道（`ProbeDeps` 里没有
    // 这一项），故**一旦上游索要验证**，这里的适配器就**自建**一个常驻浏览器
    // （上游不要验证时压根不 mint，也就不会拉）。若宿主里已有 `index.ts`
    // 注入的那台（`zcode.mintCaptcha`），短时会并存两台（约 200MB/台）。

    // （UTC+8 当日 24:00）会一直清不掉。
    // 后续若要消除这层浪费，应给 `ProbeDeps` 加一条 `mintCaptcha` 透传，
    // 与 `index.ts` 的 `zcode.mintCaptcha` 共用同一台常驻浏览器。
    adapter = new ZcodeAdapter({
      credentialRef: ref,
      resolveCredential: async () => credential as ZcodeCredential,
      refresh: async () => {},
      product: zcodeProduct,
      ...(fetchImpl === undefined ? {} : { fetchImpl }),
    })
  } else if (entry.provider === LOOMY.id) {
    // Loomy（讯飞）→ LoomyAdapter。
    //
    // 它此前**没有分支**，于是「测试」必然落到 else 抛
    // `Unsupported probe adapter: loomy`，而客户端又把原因读成空串，用户看到的
    // 是一句「测试失败：」后面什么都没有（#681）。
    //
    // 探测场景下 `accountPool` / `fetchRemoteModels` 都可缺省：`loadModels()`
    // 会退回 `product.fallbackModels`，`providerCatalogVisible` 在
    // `accountPool === undefined` 时直接返回 true。`refresh` 同样置空 ——
    // Loomy 没有 refresh 端点，凭据真过期就让它以 AUTH 失败如实上报。
    adapter = new LoomyAdapter({
      credentialRef: ref,
      resolveCredential: async () => credential as LoomyCredential,
      refresh: async () => {},
      product: LOOMY,
    })
  } else if (entry.provider === TRAE_PROVIDER_ID) {
    // TRAE 只有一个产品（`TRAE` 常量），没有 productById 式的查表，
    // 故直接按 provider id 判定。不传 product → TraeAdapter 内部默认用 TRAE。
    //
    // ⚠️ **必须**给 TRAE 注入 `fetchRemoteModels`（唯一的例外，见函数开头注释）：
    // TRAE 的 raw chat / Max 路由来自目录里的 `rawModelName`，缺目录时适配器按
    // `fallbackModels` 兜底，`rawModelName` 缺失 → 打到 SOLO 端点并带
    // `config_name`，上游恒定回 4011，把健康账号报成限流。目录用本次探测的
    // 同一个凭据现拉（`probeTraeCatalog`），不碰全局目录缓存，也不涉及别的账号。
    let catalog: TraeRemoteModel[]
    try {
      scope.total.throwIfAborted()
      const identity = traeChatIdentitySeed(credential as TraeCredential)
      if (scope.identity !== identity) {
        scope.identity = identity
        scope.catalog = undefined
      }
      scope.catalog ??= probeTraeCatalog(credential as TraeCredential,
        AbortSignal.any([scope.total, AbortSignal.timeout(PROBE_TRAE_CATALOG_TIMEOUT_MS)]), fetchImpl)
      catalog = await scope.catalog
      const selected = catalog.find(model => model.id === modelId)
      if (!selected) throw new Error(`TRAE 目录中没有模型 ${modelId}（可能已下架或该账号无权限）`)
      if (isTraePlanRestricted(selected)) throw new Error('当前套餐不可用该模型')
      // 目录只占整轮预算，对话另计单次预算。
      signal = AbortSignal.any([scope.total, AbortSignal.timeout(timeoutMs)])
    } catch (error) {
      // 目录拿不到时**不要**把适配器放进流式循环：它会静默回退到兜底目录与
      // SOLO 端点，再拿回那条与账号状态无关的 4011。这里如实回报为「无法确认」。
      const message = error instanceof Error && error.name === 'TimeoutError' ? 'TRAE 目录拉取超时'
        : error instanceof Error && /^(TRAE 目录|当前套餐)/.test(error.message) ? error.message : 'TRAE 目录拉取失败'
      return { modelId, ok: false, message: `无法确认：${message}`, ms: Date.now() - startedAt }
    }
    adapter = new TraeAdapter({
      credentialRef: ref,
      probeAccountId: entry.id,
      limitTracker: scope.traeLimits,
      resolveCredential: async () => credential as TraeCredential,
      refresh: async () => {},
      ...(fetchImpl === undefined ? {} : { fetchImpl }),
      fetchRemoteModels: async () => catalog,
      product: {
        ...TRAE, agentV3: preferences.traeAgentV3 ?? TRAE.agentV3,
        agentV5: preferences.traeAgentV5 ?? TRAE.agentV5, agentIncremental: false,
      },
    })
  } else if (entry.provider === GEMINI.id) {
    // Gemini（Cloud Code Assist）→ GeminiAdapter。
    //
    // ⚠️ 与 zcode 同因：GeminiAdapter 的限流/额度路径**会写** `modelRateLimits`
    //（见 `gemini-adapter.ts` 的 `updateModelRateLimit` 调用），故必须有分支。

    // 探测必然失败，而账号卡片上的「重测」永远清不掉那个标记。
    //
    // 探测只发一次最小纯文本请求，不涉及图片/工具，故除 product 与 lane 外
    // 无需其它钩子。
    //
    // ⚠️ lane 必须是 `smoke`：原版实测冒烟路径与推理路径的 sessionId **不同**
    //（同 prompt 同预算下取值不同，说明 lane 进了哈希）。不传会让探测流量与
    // 真实推理混进同一个会话，污染会话归并与 thoughtSignature 回填。
    //
    // ⚠️ `project` **显式钉兜底串**，与上面「刻意不传 accountPool / fetchRemoteModels」
    // 同一个理由：探测是**轻量存活检查**，要的是一次到推理端点的真请求。
    // 若走自动探测，会先多打一次 `loadCodeAssist`，且 LCA 失败（限流/网络抖动）
    // 会让探测报「项目号探测失败」而不是它真正要报的「账号仍受限」—— 反而掩盖
    // 了用户点「重测」想知道的答案。探测**不写**任何东西（不传 persistProject）。
    adapter = new GeminiAdapter({
      credentialRef: ref,
      resolveCredential: async () => credential as GeminiCredential,
      refresh: async () => {},
      sessionLane: GEMINI_SESSION_LANE_SMOKE,
      project: GEMINI_DEFAULT_PROJECT,
      product: GEMINI,
    })
  } else if (entry.provider === MINIMAX.id) {
    // MiniMax (#1159): its adapter writes `modelRateLimits` on quota, so a
    // missing branch is the same dead loop the earlier providers had --
    // "测试" throws `Unsupported probe adapter: minimax` and "重测" can never
    // clear the mark. Probe only: no accountPool / fetchRemoteModels, and
    // refresh is a no-op so a probe never starts a global renewal.
    adapter = new MinimaxAdapter({
      credentialRef: ref,
      resolveCredential: async () => credential as MinimaxCredential,
      refresh: async () => {},
    })
  } else if (entry.provider === RACCOON.id) {
    // Raccoon (#1159): the same write point (`updateModelRateLimit`) as
    // MiniMax. `refresh` here is a real endpoint, but probing must not renew:
    // the account card's own action owns that.
    adapter = new RaccoonAdapter({
      credentialRef: ref,
      resolveCredential: async () => credential as RaccoonCredential,
      refresh: async () => {},
    })
  } else {
    throw new Error(`Unsupported probe adapter: ${entry.provider}`)
  }

  try {
    for await (const _chunk of adapter.stream({
      provider: entry.provider,
      model: modelId,
      messages: [createUserMessage({
        content: [{ type: 'text', text: PROBE_PROMPT }],
        source: { kind: 'user' },
      })],

      // 「first message is not system prompt」（伪装成安全策略拦截），
      // 使重测恒不可用。详见 PROBE_SYSTEM 的注释。
      system: PROBE_SYSTEM,
      signal,
    })) {
      // 消费整个流即可：能正常结束就说明服务端接受并完成了这次请求
      //（未被限流）。即使正文为空（少数模型只回 finish）也不算限流。
    }
    return { modelId, ok: true, ms: Date.now() - startedAt }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    if (entry.provider === TRAE_PROVIDER_ID && error instanceof LlmError) {
      // 这些结果不能靠接着探测其它候选模型来确认。明确拒绝和已产生输出也不能重放。
      if (error.code === 'RATE_LIMIT') {
        scope.stop = 'refused'
        const until = scope.traeLimits?.probeUntil(entry.id, modelId)
        return { modelId, ok: false, message: `仍受限：${message}`, ms: Date.now() - startedAt,
          ...(until === undefined ? {} : { resetTimeMs: until }) }
      }
      if (error.code === 'STREAM_CUT' || isTraeAccessRejected({ message })) {
        scope.stop = 'refused'
        return { modelId, ok: false, message: `无法确认：${message}`, ms: Date.now() - startedAt }
      }
    }
    if (!(error instanceof ZcodeAdmissionError) && isRateLimitFailure(error)) {

      // 把它往后推。这里必须把它解析出来一并回传，否则调用方只能保留存储里的旧值，
      // 旧值过期后 UI 就不再渲染「限额重置」（表现为"重测说仍受限、卡片却没有"）。
      // 解析失败（文案无时间）时不带该字段，调用方按「无法确认」处理、保留原标记。
      const parsed = parseRateLimitError(message, modelId)
      return {
        modelId,
        ok: false,
        message: `仍受限：${message}`,
        ...(parsed !== null ? { resetTimeMs: parsed.resetTimeMs } : {}),
        ms: Date.now() - startedAt,
      }
    }
    return { modelId, ok: false, message: `无法确认：${message}`, ms: Date.now() - startedAt }
  }
}

// 仅探测冷却跨 RPC 复用。和业务选号隔离，按宿主池分开，不保存凭据或目录。
const traeProbeLimits = new WeakMap<ProbePool, TraeLimitTracker>()

/** 每次测试或重测独享目录与停止原因。 */
interface ProbeScope {
  total: AbortSignal
  identity?: string
  catalog?: Promise<TraeRemoteModel[]>
  traeLimits?: TraeLimitTracker
  stop?: 'refused' | 'cooling'
}

function makeDefaultProbe(pool: ProbePool, timeoutMs: number, fetchImpl?: typeof fetch,
  scope: ProbeScope = { total: AbortSignal.timeout(Math.min(timeoutMs, PROBE_TOTAL_BUDGET_MS)) },
  preferences: Pick<ProbeDeps, 'traeAgentV3' | 'traeAgentV5'> = {}) {
  return async (entry: ProviderAccountEntry, modelId: string): Promise<ProbeModelResult> => {
    if (entry.provider === TRAE_PROVIDER_ID) {
      scope.traeLimits = traeProbeLimits.get(pool)
      if (!scope.traeLimits) {
        scope.traeLimits = new TraeLimitTracker()
        traeProbeLimits.set(pool, scope.traeLimits)
      }
      const until = scope.traeLimits.probeUntil(entry.id, modelId)
      if (until !== undefined) {
        scope.stop = 'cooling'
        const seconds = Math.max(1, Math.ceil((until - Date.now()) / 1000))
        return { modelId, ok: false, resetTimeMs: until, ms: 0,
          message: `仍受限：TRAE 模型 ${modelId} 正在冷却，${seconds} 秒后可重试。本次未发送请求。` }
      }
    }
    const credential = await pool.resolveCredentialForAccount(entry.id)
    if (credential === undefined) {
      return { modelId, ok: false, message: '无法确认：凭据不可用' }
    }
    return probeWithAdapter(entry, credential, modelId, timeoutMs, scope, fetchImpl, preferences)
  }
}

/**
 * 重测单个账号：只清除实测成功的标记，未探测的模型保持原状。
 */
export async function retestAccount(
  pool: ProbePool,
  accountId: string,
  deps: ProbeDeps = {},
): Promise<ProbeAccountResult> {
  const entry = pool.findAccount(accountId)
  if (entry === undefined) {
    return { accountId, tested: 0, cleared: [], stillLimited: [], error: `账号 ${accountId} 不存在` }
  }

  const modelIds = Object.keys(entry.modelRateLimits ?? {})
  const result: ProbeAccountResult = {
    accountId,
    nickname: entry.nickname,
    tested: 0,
    cleared: [],
    stillLimited: [],
  }
  if (modelIds.length === 0) return result

  const timeoutMs = deps.timeoutMs ?? PROBE_TIMEOUT_MS
  const scope: ProbeScope = { total: AbortSignal.timeout(Math.min(timeoutMs, PROBE_TOTAL_BUDGET_MS)) }
  const probe = deps.probe ?? makeDefaultProbe(pool, timeoutMs, deps.fetchImpl, scope, deps)
  for (const modelId of modelIds) {
    const outcome = await probe(entry, modelId)
    if (scope.stop === 'cooling') {
      result.error = outcome.message
      break
    }
    result.tested++
    if (outcome.ok) result.cleared.push(modelId)
    else result.stillLimited.push(outcome)
    if (scope.stop) break
  }

  // 只有实测通过的模型才清除标记；仍受限/无法确认的一律保留。
  if (result.cleared.length > 0) {
    await pool.clearModelRateLimits(accountId, result.cleared)
  }

  // 把**新时刻**写回存储。不写回的话，存储会一直停在第一次撞限流的旧时刻；
  // 旧时刻过期后 UI 不再渲染「限额重置」（卡片空白），而账号实际仍在受限，
  // 选号逻辑也会误判为可用。上游时刻是滚动的，每次重测都可能往后推。
  for (const outcome of result.stillLimited) {
    if (outcome.resetTimeMs === undefined) continue
    await pool.updateModelRateLimit(accountId, outcome.modelId, outcome.resetTimeMs)
  }
  return result
}

/**
 * 重测某 provider 下的**全部**账号（含已停用账号）。
 *
 * 顺序执行而非并发：探测会真实消耗模型额度，并发发起容易触发真正想验证的
 * 限流，反而得到假阳性。
 */
export async function retestAllAccounts(
  pool: ProbePool,
  provider: string,
  deps: ProbeDeps = {},
): Promise<RpcRetestResponse> {
  const entries = pool.listAccountsByProvider(provider)
  const accounts: ProbeAccountResult[] = []
  for (const entry of entries) {
    accounts.push(await retestAccount(pool, entry.id, deps))
  }
  return {
    accounts,
    clearedCount: accounts.reduce((sum, a) => sum + a.cleared.length, 0),
  }
}

/**
 * 挑一个「测试」要用的模型 id（纯函数，无 IO —— 便于单测覆盖优先级）。
 *
 * 优先级：调用方显式指定 > 已有的限流标记 > 全量目录第一个。
 *
 * ## 为什么标记优先于目录
 *
 * ## 为什么没有目录时返回空串而不是猜一个
 *
 * 猜错的模型名会得到 404，把「账号不可用」与「模型名不对」两件事混成同一条
 * 报错，用户据此会去做完全错误的动作（重新登录）。故调用方拿到空串时应
 * **如实报错**，而不是发出去。
 *
 * @param catalogIds 该 provider 的全量模型目录（调用方按需读取，可为空数组）。
 */
export function pickTestModel(
  entry: ProviderAccountEntry,
  catalogIds: readonly string[],
  requested?: string,
): string {
  if (typeof requested === 'string' && requested !== '') return requested
  const marked = Object.keys(entry.modelRateLimits ?? {})[0]
  if (marked !== undefined) return marked
  return catalogIds[0] ?? ''
}

/**
 * 挑出「测试」要依次尝试的模型 id（纯函数，无 IO）。
 *
 * 优先级：调用方显式指定（**只测它**）> 已有的限流标记 > 全量目录顺序，
 * 去重后截断到 {@link PROBE_CANDIDATES_MAX}。
 *
 * ## 为什么要一串而不是一个
 *
 * `catalogIds[0]` 不一定可调用：TRAE 的目录第一个是 `doubao-for-auto`
 * （`solo_coder` 自动路由占位模型），实测回 `3003 model service is
 * unavailable`，而同凭据下前 12 个模型里 10 个是通的。只测第一个会把
 * 「账号好好的」报成「账号不可用」（#681）。
 */
export function pickTestModels(
  entry: ProviderAccountEntry,
  catalogIds: readonly string[],
  requested?: string,
  max: number = PROBE_CANDIDATES_MAX,
): string[] {
  // 显式指定即「我只想知道这个模型通不通」，不要自作主张换成别的。
  if (typeof requested === 'string' && requested !== '') return [requested]
  const seen = new Set<string>()
  const picked: string[] = []
  for (const id of [...Object.keys(entry.modelRateLimits ?? {}), ...catalogIds]) {
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    picked.push(id)
    if (picked.length >= max) break
  }
  return picked
}

/**
 * 「测试」单个账号，按候选链逐个试，**第一个成功即停**。
 *
 * 优先返回成功或终止探测的拒绝原因，其余失败返回第一次结果。`tried` 列出
 * 实际试过的每一个，`ms` 是整条链的总耗时 —— 也就是用户实际等了多久。
 *
 * 预算：单次 20s，整条链 80s。客户端给这个 RPC 的超时是 90s，超出就会以
 * 「超时」收场，那比一次明确的失败更难排查。
 */
export async function testAccountCandidates(
  pool: ProbePool,
  accountId: string,
  modelIds: readonly string[],
  deps: ProbeDeps = {},
): Promise<RpcTestAccountResponse> {
  const startedAt = Date.now()
  const tried: { modelId: string; ok: boolean; message?: string }[] = []
  const scope: ProbeScope = { total: AbortSignal.timeout(PROBE_TOTAL_BUDGET_MS) }
  let value: RpcTestAccountResponse | undefined
  for (const [index, modelId] of modelIds.entries()) {
    const remaining = PROBE_TOTAL_BUDGET_MS - (Date.now() - startedAt)
    if (remaining <= 0) break
    // 最后一个候选拿走剩余预算：只有一个候选时不该被 20s 截断。
    const timeoutMs = index === modelIds.length - 1 ? remaining : Math.min(remaining, PROBE_ATTEMPT_TIMEOUT_MS)
    const probe = deps.probe ?? makeDefaultProbe(pool, timeoutMs, deps.fetchImpl, scope, deps)
    const outcome = await testAccount(pool, accountId, modelId, { ...deps, probe })
    if (scope.stop !== 'cooling') {
      tried.push({ modelId: outcome.modelId, ok: outcome.ok, ...outcome.message === undefined ? {} : { message: outcome.message } })
    }
    value ??= outcome
    if (outcome.ok || scope.stop) {
      value = outcome
      break
    }
  }
  return {
    ...value ?? { accountId, modelId: modelIds[0] ?? '', ok: false, message: '没有可测试的模型' },
    ms: Date.now() - startedAt,
    tried,
  }
}

/**
 * 「测试」单个账号：无需已有标记，不做存储写入。TRAE 探测冷却中直接报告剩余时间。
 *
 * ## 与 {@link retestAccount} 的区别（这是本函数存在的全部理由）
 *
 * `retestAccount` 的触发条件是 `Object.keys(entry.modelRateLimits ?? {})`：
 * 账号没有限流标记时它在 `modelIds.length === 0` 处**提前返回，一次请求都不发**。
 * 于是「这个账号到底还能不能用」在**没有历史 429** 时没有任何手动探活入口 ——
 * 用户点「重测」看到瞬间返回，会以为按钮失灵（真实报障：
 * 「重测按钮你确认过会发请求吗，为什么响应这么快？」）。
 *
 * `testAccount` 不看标记、不下发清除指令、不写回重置时刻：它只回答
 * 「这一发请求成功了吗」。故它**不需要** `modelRateLimits` 存在，
 * 也不改变任何存储状态 —— 这一点与重测是硬性区别，不可为了复用而合并。
 *
 * @param modelId 要测的模型 id，由 {@link pickTestModel} 决定。
 */
export async function testAccount(
  pool: ProbePool,
  accountId: string,
  modelId: string,
  deps: ProbeDeps = {},
): Promise<RpcTestAccountResponse> {
  const entry = pool.findAccount(accountId)
  if (entry === undefined) {
    return { accountId, modelId, ok: false, message: `账号 ${accountId} 不存在` }
  }

  const probe = deps.probe ?? makeDefaultProbe(pool, deps.timeoutMs ?? PROBE_TIMEOUT_MS, deps.fetchImpl, undefined, deps)
  let outcome: ProbeModelResult
  try {
    outcome = await probe(entry, modelId)
  } catch (error) {
    // 探测函数本身抛错（凭据解析异常等）：如实回报，不冒泡成 handler-failed。
    const reason = error instanceof Error ? error.message : String(error)
    return { accountId, modelId, ok: false, message: `无法确认：${reason}` }
  }

  return {
    accountId,
    ...entry.nickname === undefined ? {} : { nickname: entry.nickname },
    modelId: outcome.modelId,
    ok: outcome.ok,
    ...outcome.message === undefined ? {} : { message: outcome.message },
    ...outcome.resetTimeMs === undefined ? {} : { resetTimeMs: outcome.resetTimeMs },
  }
}

/**
 * 重置单个账号：不测试，直接清除该账号的全部限流标记。
 * @returns 清除的标记条数与涉及的账号数（此处恒为 0 或 1）。
 */
export async function resetAccount(pool: ProbePool, accountId: string): Promise<RpcResetResponse> {
  const cleared = await pool.clearModelRateLimits(accountId)
  return { clearedCount: cleared, accountCount: cleared > 0 ? 1 : 0 }
}

/** 重置某 provider 下全部账号（含已停用账号）的限流标记。 */
export async function resetAllAccounts(pool: ProbePool, provider: string): Promise<RpcResetResponse> {
  const entries = pool.listAccountsByProvider(provider)
  let clearedCount = 0
  let accountCount = 0
  for (const entry of entries) {
    const cleared = await pool.clearModelRateLimits(entry.id)
    if (cleared > 0) {
      clearedCount += cleared
      accountCount++
    }
  }
  return { clearedCount, accountCount }
}
