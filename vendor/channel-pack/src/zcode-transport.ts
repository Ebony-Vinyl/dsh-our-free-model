/*
 * Portions adapted from https://github.com/magpie-community/plugins/blob/6390850/packages/zcode/index.mjs
 * MIT License
 * Copyright (c) 2026 magpie-community contributors
 *
 * Permission is hereby granted, free of charge, to any person obtaining a copy
 * of this software and associated documentation files (the "Software"), to deal
 * in the Software without restriction, including without limitation the rights
 * to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
 * copies of the Software, and to permit persons to whom the Software is
 * furnished to do so, subject to the following conditions:
 *
 * The above copyright notice and this permission notice shall be included in all
 * copies or substantial portions of the Software.
 *
 * THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
 * IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
 * FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
 * AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
 * LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
 * OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
 * SOFTWARE.
 */
/**
 * ZCode 的**通道传输层**：只回答「这个模型走哪条腿、用什么凭据」。
 *
 * ## 为什么单独一个文件
 *
 * ZCode 的两条通道（`start-plan` 积分 / `coding-plan` 订阅）**响应格式完全相同**
 * —— 官方配置 `resources/config/provider/zcode-builtin.json` 里两条
 * `providerRules` 的 `api.type` 都是 `anthropic-messages`（2026-10-03 实测）。
 * 只有**端点与凭据**不同。
 *
 * ⇒ 本文件只管选路与组装；SSE 解析复用 `zcode-anthropic.ts`（**不改动它**）。
 *
 * ## 通道定义（全部来自 2026-10-03 的实测与官方配置逆向）
 *
 * | 通道 | 端点 | 凭据 |
 * |---|---|---|
 * | `start-plan` | `zcode.z.ai/api/v1/zcode-plan/anthropic/v1/messages` | `zcode_jwt` |
 * | `coding-plan` | `api.z.ai` 或 `open.bigmodel.cn` 的 Anthropic 端点 | 已有 key 或项目令牌 |
 *
 * ⚠ **积分制（`start-plan`）无论账号是 bigmodel 还是 zai，都发 `zcode.z.ai`**
 * （官方分派表规则 2/5）—— **不要**因为账号是国际版就改域名。
 *
 * ⚠ `coding-plan` 的 api-key **不是登录时下发的**，是用 OAuth access_token 换取的
 * （逆向官方 `AccountProviderApiKeyResolver`），见 {@link fetchCodingPlanApiKey}。
 */

import { resolveZcodeAppVersion, type ZcodeCredential } from './zcode.js'
import { createHash } from 'node:crypto'
import { discardResponseBody } from '../../../src/response-body.js'
import { readZcodeErrorBody } from '../../../src/accounts/providers/zcode/upstream-error.js'
import { buildZcodeHeaders, zcodeMessagesUrl } from './zcode-upstream.js'

/** ZCode 的两条上游通道。 */
export type ZcodeChannel = 'start-plan' | 'coding-plan'

/** 一条通道的可用性与它承载的模型。 */
export interface ZcodeChannelInfo {
  readonly channel: ZcodeChannel
  /** 凭据是否具备该通道所需的字段。 */
  readonly available: boolean
  /** 该通道承载的模型（小写 model id）。 */
  readonly models: readonly string[]
}

/**
 * Z.ai 的业务 origin；BigModel 使用 `https://bigmodel.cn`。
 */
export const ZCODE_BIZ_ORIGIN = 'https://api.z.ai'

/** 两条通道各自承载的模型（键为小写 model id）。 */
const CHANNEL_MODELS: Readonly<Record<ZcodeChannel, readonly string[]>> = {
  'start-plan': ['glm-5.4', 'glm-5.3-flash', 'glm-5.2', 'glm-5-turbo'],
  // ⚠ 只开官方 `builtinModelIds` 确认过的两个（`GLM-5.3` / `GLM-5.3-Flash`）。
  //   远端 `GET api.z.ai/api/anthropic/v1/models` 实测有 11 个，但官方做了白名单
  //   限制；其余 9 个订阅是否覆盖**未验证**（见设计文档 §9 的待实测清单）。
  'coding-plan': ['glm-5.3', 'glm-5.3-flash'],
}

/** 该凭据能否走这条通道。 */
function available(credential: ZcodeCredential, channel: ZcodeChannel): boolean {
  if (channel === 'start-plan') {
    return typeof credential.zcode_jwt === 'string' && credential.zcode_jwt.length > 0
  }
  return validLocation(credential.coding_plan_location)
    || (typeof credential.coding_plan_key_zai === 'string' && credential.coding_plan_key_zai.length > 0)
    || (typeof credential.coding_plan_key_bigmodel === 'string' && credential.coding_plan_key_bigmodel.length > 0)
}

/** 列出两条通道的可用性与模型。 */
export function describeChannels(credential: ZcodeCredential): ZcodeChannelInfo[] {
  return (['start-plan', 'coding-plan'] as const).map((channel) => ({
    channel,
    available: available(credential, channel),
    models: CHANNEL_MODELS[channel],
  }))
}

/**
 * 这个模型优先走哪条通道。
 *
 * ⚠ **start-plan 优先**（用户 2026-10-03 决定）：积分是白给的，
 * 不该被「订阅额度」先消耗掉。失败时的换腿重试由调用方（适配器）负责。
 *
 * ⚠ 判据是**模型是否属于该通道**；凭据缺失时退回 `start-plan`
 * （保守：那是已验证可用的一条腿），**不抛错**。
 */
export function resolveChannelFor(credential: ZcodeCredential, model: string): ZcodeChannel {
  const key = model.trim().toLowerCase()
  const inChannel = (channel: ZcodeChannel): boolean => CHANNEL_MODELS[channel].includes(key)
  if (inChannel('start-plan') && available(credential, 'start-plan')) return 'start-plan'
  if (inChannel('coding-plan') && available(credential, 'coding-plan')) return 'coding-plan'
  return 'start-plan'
}

/**
 * 组装一条通道的请求（URL + 头 + 凭据）。
 *
 * ## 凭据按通道取
 * | 通道 | Authorization |
 * |---|---|
 * | `start-plan` | `Bearer <zcode_jwt>` |
 * | `coding-plan` | `Bearer <coding_plan_key_zai ?? coding_plan_key_bigmodel>` |
 *
 * ⚠ **缺 key 时不返回 `Authorization`，而不是抛错** —— 调用方据此判定
 * 「该通道不可用」并换腿，不该在这里炸掉整条请求。
 * `describeChannels` 已经能提前判，这里是最后一道。
 *
 * ⚠ **coding-plan 不带 `HTTP-Referer`** —— 那是 `zcode.z.ai` 专属头，
 * 发到 `api.z.ai` 上没有意义（2026-10-03 实测该网关只认
 * `Authorization` + `anthropic-version`）。
 *
 * @param body 请求体。**仅供将来加通道专属头时用**，当前两条通道都用
 *   调用方自己带上的 body，故不参与组装。
 */
export function buildChannelRequest(
  credential: ZcodeCredential,
  channel: ZcodeChannel,
  body: string,
): { url: string, headers: Record<string, string> } {
  // ⚠ 每次都新建（`buildZcodeHeaders` 内部即新建对象），调用方改返回值
  //   不会污染下一次调用。
  const headers = buildZcodeHeaders(credential, { json: true })
  const token = channel === 'coding-plan'
    ? (credential.coding_plan_key_zai ?? credential.coding_plan_key_bigmodel)
    : credential.zcode_jwt
  if (typeof token === 'string' && token.length > 0) {
    headers.Authorization = `Bearer ${token}`
    // 社区实现对订阅网关同时发送两种认证头；免费通道仍只发送 Bearer。
    if (channel === 'coding-plan') headers['x-api-key'] = token
  }
  if (channel === 'coding-plan') delete headers['HTTP-Referer']
  void body
  const isBigmodel = channel === 'coding-plan' && !credential.coding_plan_key_zai
    && (!!credential.coding_plan_key_bigmodel || credential.coding_plan_location?.site === 'bigmodel')
  return { url: isBigmodel ? 'https://open.bigmodel.cn/api/anthropic/v1/messages' : zcodeMessagesUrl(channel), headers }
}

/** 换取结果；`key` 为 undefined 时 `reason` 说明卡在哪一步。 */
export interface ZcodeApiKeyResult {
  readonly key: string | undefined
  readonly reason?: 'no-oauth-token' | 'no-org' | 'no-key' | 'no-secret' | 'http-error'
  readonly location?: NonNullable<ZcodeCredential['coding_plan_location']>
  readonly businessToken?: string
  readonly site?: 'zai' | 'bigmodel'
}

/**
 * 官方写死取用的那个 key 名。
 *
 * ⚠ 正式值是 **`zcode-api-key`**（官方 `resolveBizApiKey` 里 `g.name === yE`，
 * 其中 `yE = "zcode-api-key"`，2026-10-03 从 `app.asar` 的 `out/host/index.js`
 * 常量表读出）—— **不是 `zcode`**。写错会让换取永远返回 `no-key`。
 */
const API_KEY_NAME = 'zcode-api-key'

type PlanLocation = NonNullable<ZcodeCredential['coding_plan_location']>
function validLocation(location: ZcodeCredential['coding_plan_location']): location is PlanLocation {
  return !!location && (location.site === 'zai' || location.site === 'bigmodel')
    && [location.org, location.project, location.apiKeyId].every(v => typeof v === 'string' && v.length > 0)
}

// Adapted from magpie-community/plugins packages/zcode/index.mjs (MIT); see zcode-magpie-license.txt.
// 只缓存短期令牌，哈希账号身份避免把登录令牌作为 Map 的明文键。
type ProjectToken = { key: string; exp: number; renew: number }
const projectTokens = new Map<string, ProjectToken>()
const pendingProjectTokens = new Map<string, Promise<ProjectToken>>()
const discoveredPlans = new Map<string, Partial<ZcodeCredential>>()
const pendingDiscoveries = new Map<string, Promise<Partial<ZcodeCredential>>>()

function waitForCaller<T>(work: Promise<T>, signal?: AbortSignal): Promise<T> {
  if (!signal) return work
  if (signal.aborted) return Promise.reject(signal.reason)
  return new Promise<T>((resolve, reject) => {
    const abort = () => { cleanup(); reject(signal.reason) }
    const cleanup = () => signal.removeEventListener('abort', abort)
    signal.addEventListener('abort', abort, { once: true })
    work.then(value => { cleanup(); resolve(value) }, error => { cleanup(); reject(error) })
  })
}

function cacheId(credential: ZcodeCredential): string {
  return createHash('sha256').update(JSON.stringify([
    credential.zcode_jwt, credential.user_id,
    credential.bigmodel_access_token, credential.zai_access_token,
    credential.coding_plan_business_token, credential.coding_plan_location,
  ])).digest('hex')
}

function remember<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (!map.has(key) && map.size >= 100) map.delete(map.keys().next().value as K)
  map.set(key, value)
}

/** 存量账号没有位置时按需查已有 key；绝不创建云端 key。 */
export async function discoverCodingPlan(credential: ZcodeCredential, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<ZcodeCredential> {
  signal?.throwIfAborted()
  if (available(credential, 'coding-plan')) return credential
  if (!credential.zai_access_token && !credential.bigmodel_access_token) return credential
  const id = cacheId(credential)
  const cached = discoveredPlans.get(id)
  if (cached) return { ...credential, ...cached }
  let pending = pendingDiscoveries.get(id)
  if (!pending) {
    pending = (async () => {
      const result = await fetchCodingPlanApiKey(credential, fetchImpl)
      const patch: Partial<ZcodeCredential> = result.location
        ? { coding_plan_location: result.location, coding_plan_business_token: result.businessToken }
        : result.key ? result.site === 'bigmodel' ? { coding_plan_key_bigmodel: result.key } : { coding_plan_key_zai: result.key } : {}
      if (result.location || result.key) remember(discoveredPlans, id, patch)
      return patch
    })()
    pendingDiscoveries.set(id, pending)
    void pending.finally(() => { if (pendingDiscoveries.get(id) === pending) pendingDiscoveries.delete(id) }).catch(() => {})
  }
  const patch = await waitForCaller(pending, signal)
  return { ...credential, ...patch }
}

/** 将短期令牌临时注入本次请求的凭据，绝不写回凭据存储。 */
export async function resolveCodingPlanCredential(credential: ZcodeCredential, fetchImpl: typeof fetch, signal?: AbortSignal): Promise<ZcodeCredential> {
  signal?.throwIfAborted()
  if (credential.coding_plan_key_zai || credential.coding_plan_key_bigmodel) return credential
  const location = credential.coding_plan_location
  if (!validLocation(location)) return credential
  const token = credential.coding_plan_business_token
    ?? (location.site === 'bigmodel' ? credential.bigmodel_access_token : credential.zai_access_token)
  if (!token) throw new Error('ZCode 订阅业务登录态缺失')
  const id = cacheId(credential)
  const cached = projectTokens.get(id)
  if (cached && Date.now() < cached.renew) return { ...credential, [location.site === 'bigmodel' ? 'coding_plan_key_bigmodel' : 'coding_plan_key_zai']: cached.key }
  let pending = pendingProjectTokens.get(id)
  if (!pending) {
    pending = (async () => {
      const asked = Date.now()
      const origin = location.site === 'bigmodel' ? 'https://bigmodel.cn' : ZCODE_BIZ_ORIGIN
      const url = `${origin}/api/biz/v1/organization/${encodeURIComponent(location.org)}/projects/${encodeURIComponent(location.project)}/api_keys/${encodeURIComponent(location.apiKeyId)}/access_tokens`
      let response: Response
      try {
        response = await fetchImpl(url, { method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': `ZCode/${resolveZcodeAppVersion(credential.app_version)}`, Authorization: `Bearer ${token.replace(/^Bearer\s+/i, '')}` }, body: JSON.stringify({ clientType: 'zcode', clientVersion: resolveZcodeAppVersion(credential.app_version) }), signal: AbortSignal.timeout(20_000) })
      } catch {
        if (cached && cached.exp > Date.now()) return { ...cached, renew: Math.min(cached.exp, Date.now() + 5_000) }
        throw new Error('ZCode 项目令牌服务无法连接')
      }
      const raw = await response.json().catch(() => undefined)
      const data = unwrapBizData(raw) as { enable?: unknown; accessToken?: unknown; expiresAt?: unknown; expiresIn?: unknown } | undefined
      if (!response.ok || !data || data.enable === false) throw new Error('ZCode 项目令牌申请失败')
      const times = [Number(data.expiresAt) * 1000, asked + Number(data.expiresIn) * 1000].filter(n => Number.isFinite(n) && n > 0)
      const exp = Math.min(...times)
      if (typeof data.accessToken !== 'string' || !data.accessToken.trim() || !Number.isFinite(exp) || exp <= Date.now()) throw new Error('ZCode 项目令牌响应无效')
      return { key: data.accessToken.trim(), exp, renew: Math.max(asked, exp - 120_000) }
    })()
    pendingProjectTokens.set(id, pending)
    void pending.finally(() => { if (pendingProjectTokens.get(id) === pending) pendingProjectTokens.delete(id) }).catch(() => {})
  }
  const resolved = await waitForCaller(pending, signal)
  remember(projectTokens, id, resolved)
  return { ...credential, [location.site === 'bigmodel' ? 'coding_plan_key_bigmodel' : 'coding_plan_key_zai']: resolved.key }
}

/** 官方挑「默认机构 / 默认项目」时用的名字关键词（常量 `F2` / `B2`）。 */
const DEFAULT_ORG_NAME = '默认机构'
const DEFAULT_PROJECT_NAME = '默认项目'

/** `getCustomerInfo` 里与挑 org/project 有关的子集。 */
interface CustomerInfoProject {
  projectId?: unknown
  projectName?: unknown
  projectType?: unknown
}
interface CustomerInfoOrg {
  organizationId?: unknown
  organizationName?: unknown
  projects?: unknown
}

/**
 * 从响应里挑出 `{organizationId, projectId}`。
 *
 * ## 逐字对应官方 `pickOrgAndProject`（`out/host/index.js` 的 `l_e`）
 * ```js
 * organizations.map(o => ({ organization: o,
 *   projects: (o.projects ?? []).filter(p => String(p.projectType ?? '').trim() !== '2') }))
 *   .filter(({organization, projects}) => organization.organizationId && projects.length)
 * org  = 第一个 organizationName 含「默认机构」的，否则 [0]
 * proj = 该 org 内第一个 projectName 含「默认项目」的，否则 projects[0]
 * ```
 *
 * ⚠ **响应是 `data.organizations`（数组）**，不是 `data.organizationId` ——
 *   2026-10-03 实测确认（`HTTP 200` + `msg "Operation successful"`，但顶层取不到）。
 *   按后者写会永远取不到 org，换取必然失败。
 *
 * ⚠ **`projectType === '2'` 必须过滤** —— 那是非项目类条目，
 *   不过滤会取到错的 `projectId`。
 */
function pickOrgAndProject(data: unknown): { organizationId: string, projectId: string } | undefined {
  // ⚠ 只认 `data.organizations`（官方响应形状，2026-10-03 实测）。
  //   早期实现还兼容「直接传裸数组」，但那个分支**没有调用方、也没有测试覆盖**
  //   （反向验证：改掉它，全部用例仍绿 ⇒ 它是不可验证的死分支）⇒ 已删。
  const orgs = Array.isArray((data as { organizations?: unknown })?.organizations)
    ? (data as { organizations: CustomerInfoOrg[] }).organizations
    : []
  const candidates = orgs
    .map((o) => ({
      organization: o,
      projects: (Array.isArray(o.projects) ? o.projects as CustomerInfoProject[] : [])
        .filter((p) => String(p.projectType ?? '').trim() !== '2'),
    }))
    .filter((c) => typeof c.organization.organizationId === 'string'
      && c.organization.organizationId.length > 0
      && c.projects.length > 0)
  if (candidates.length === 0) return undefined
  const target = candidates.find((c) => String(c.organization.organizationName ?? '').includes(DEFAULT_ORG_NAME))
    ?? candidates[0]
  if (target === undefined) return undefined
  const organizationId = String(target.organization.organizationId)
  const project = target.projects.find((p) => String(p.projectName ?? '').includes(DEFAULT_PROJECT_NAME))
    ?? target.projects[0]
  const projectId = project?.projectId
  if (typeof projectId !== 'string' || projectId.length === 0) return undefined
  return { organizationId, projectId }
}

/** 换取链路的请求头（官方 `createBizAuthHeaders` 同款）。 */
function bizHeaders(token: string, credential: ZcodeCredential): Record<string, string> {
  return {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
    'User-Agent': `ZCode/${resolveZcodeAppVersion(credential.app_version)}`,
    'X-Platform': 'win32',
    ...(typeof credential.device_mid === 'string' && credential.device_mid.length > 0
      ? { 'X-Device-Mid': credential.device_mid }
      : {}),
  }
}

/** 发一个 GET 并解 JSON；任何失败都返回 undefined（**不抛**）。 */
async function getJson(
  url: string,
  headers: Record<string, string>,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): Promise<unknown> {
  try {
    const res = await fetchImpl(url, { method: 'GET', headers, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000) })
    if (!res.ok) {
      discardResponseBody(res)
      return undefined
    }
    return await res.json() as unknown
  } catch {
    return undefined
  }
}

/** 业务接口可能返回裸数据或 { success, code, data } 包装。 */
function unwrapBizData(value: unknown): unknown {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return value
  const envelope = value as Record<string, unknown>
  if (!Object.prototype.hasOwnProperty.call(envelope, 'data')) return value
  if (envelope.success === false) return undefined
  if (envelope.code != null && !['0', '200'].includes(String(envelope.code))) return undefined
  return envelope.data
}

/**
 * 查找已有 coding-plan 密钥。Z.ai 先交换业务身份；复制被拒时保留项目位置。
 *
 * ## 链路来源（逆向官方 `app.asar` 的 `AccountProviderApiKeyResolver`）
 * ```
 * ① GET {origin}/api/biz/customer/getCustomerInfo                    → org + project
 * ② GET {origin}/api/biz/v1/organization/{o}/projects/{p}/api_keys  → 找名为 zcode-api-key 的
 * ③ GET {origin}/…/api_keys/copy/{apiKey}                           → secretKey
 * ④ key = `{apiKey}.{secretKey}`
 * ```
 *
 * ⚠ **api-key 不是登录时下发的** —— 官方用 OAuth access_token 现换
 * （`loadCodingPlanApiKey` → `resolveProviderApiKey`）。这也正是
 * 「装了 IDE 的用户走 ② 路径有 key、纯插件登录用户需要自己换」的原因。
 *
 * ⚠ 不在云上创建 key：业务身份交换和项目令牌申请会使用 POST，均不创建密钥。
 * 官方实现在 ② 找不到时会 `POST` 建一个 —— **本实现不复刻那一支**。
 * 代价：从未建过 key 的账号拿不到（`reason='no-key'`），
 * 该账号的 coding-plan 通道标记为不可用，**不影响 start-plan**。
 */
export async function fetchCodingPlanApiKey(
  credential: ZcodeCredential,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<ZcodeApiKeyResult> {
  signal?.throwIfAborted()
  const site = credential.bigmodel_access_token ? 'bigmodel' : 'zai'
  const token = site === 'bigmodel' ? credential.bigmodel_access_token : credential.zai_access_token
  if (typeof token !== 'string' || token.length === 0) return { key: undefined, reason: 'no-oauth-token' }
  const origin = site === 'bigmodel' ? 'https://bigmodel.cn' : ZCODE_BIZ_ORIGIN
  let businessToken = token
  if (site === 'zai') {
    try {
      const response = await fetchImpl(`${origin}/api/auth/z/login`, {
        method: 'POST', headers: { 'Content-Type': 'application/json', 'User-Agent': `ZCode/${resolveZcodeAppVersion(credential.app_version)}`, 'X-ZCode-App-Version': resolveZcodeAppVersion(credential.app_version) },
        body: JSON.stringify({ token }), signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000),
      })
      if (!response.ok) discardResponseBody(response)
      const value = response.ok ? unwrapBizData(await response.json()) : undefined
      const exchanged = (value as { access_token?: unknown } | undefined)?.access_token
      if (typeof exchanged === 'string' && exchanged.trim()) businessToken = exchanged.trim()
    } catch { signal?.throwIfAborted() /* 兼容已有直接接受登录令牌的上游。 */ }
  }
  const headers = bizHeaders(businessToken.replace(/^Bearer\s+/i, ''), credential)
  if (site === 'bigmodel') headers.Authorization = businessToken

  // ① 组织与项目
  const info = unwrapBizData(await getJson(
    `${origin}/api/biz/customer/getCustomerInfo`,
    headers,
    fetchImpl,
    signal,
  ))
  signal?.throwIfAborted()
  const picked = pickOrgAndProject(info)
  if (picked === undefined) return { key: undefined, reason: 'no-org' }
  const { organizationId: org, projectId: proj } = picked

  // ② 列出 api_keys（★ 只 GET，不建）
  const listUrl = `${origin}/api/biz/v1/organization/${encodeURIComponent(org)}`
    + `/projects/${encodeURIComponent(proj)}/api_keys`
  const list = unwrapBizData(await getJson(listUrl, headers, fetchImpl, signal))
  signal?.throwIfAborted()
  const entries = Array.isArray(list) ? list as Array<{ name?: unknown, apiKey?: unknown }> : []
  const apiKeyRaw = entries.find((e) => e.name === API_KEY_NAME)?.apiKey
  const apiKey = typeof apiKeyRaw === 'string' ? apiKeyRaw.trim() : ''
  if (apiKey.length === 0) return { key: undefined, reason: 'no-key' }

  // ③ copy 取 secretKey
  let copied: { secretKey?: unknown } | undefined
  try {
    const response = await fetchImpl(`${listUrl}/copy/${encodeURIComponent(apiKey)}`, { method: 'GET', headers, signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(20_000)]) : AbortSignal.timeout(20_000) })
    const body = await response.json().catch(() => undefined) as { code?: unknown } | undefined
    if ([403, 404].includes(response.status) || [403, 404].includes(Number(body?.code))) {
      return { key: undefined, location: { site, org, project: proj, apiKeyId: apiKey }, businessToken, site }
    }
    if (!response.ok) return { key: undefined, reason: 'http-error' }
    copied = unwrapBizData(body) as { secretKey?: unknown } | undefined
  } catch { signal?.throwIfAborted(); return { key: undefined, reason: 'http-error' } }
  const secret = typeof copied?.secretKey === 'string' ? copied.secretKey.trim() : ''
  if (secret.length === 0) return { key: undefined, reason: 'no-secret' }

  return { key: `${apiKey}.${secret}`, site }
}

/**
 * 是否因「额度/资源包用尽」而换另一条通道重试。
 *
 * ## 只认这两个业务码（且必须配 429）
 * - `1005` 余额不足
 * - `1113` 无可用资源包（ultra/coding-plan 侧的余额不足）
 *
 * ⚠ **必须连状态码一起判**：这两个码只在 429 里表示「额度用尽」；
 * 别的端点复用同一码时语义不同，无脑换腿会白烧另一条通道的额度。
 *
 * ⚠ **不认**：
 * - `401` / `1002`（凭据失效）—— 换通道也是**同一份凭据**，救不了；
 * - `3012`（风控）—— 重试会**加重账号冷却惩罚**：30 分钟 → 24 小时 → 停用；
 * - `3009`（并发限流）—— 走既有退避即可，换腿治不了并发。
 */
export function shouldFallbackToOtherChannel(status: number, body: string): boolean {
  if (status !== 429) return false
  const { codes } = readZcodeErrorBody(body)
  return codes.has('1005') || codes.has('1113')
}
