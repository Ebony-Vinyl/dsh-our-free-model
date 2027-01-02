/**
 * 子代理模型白名单（`subagent-model-selection-settings.allowedModels`）同步。
 *
 * ## 根因
 *
 * `@deepseek-ai/dsh-tool-subagent`（0.2.2）在创建新会话时读取
 * `subagent-model-selection-settings` 的 `enabled` / `allowedModels`；`ctx.llm` 上
 * 注册的 OFM / Channel Pack 路由不会自动进入这份精确 `{ provider, model }` 名单
 * （issue #469）。本模块负责：枚举本插件已注册路由，与当前配置做只增不减的合并，
 * 再交给宿主 `ConfigEditor` 真正写入当前 profile 并触发 Loader 协调。
 *
 * ## 真实宿主契约（已按本机安装的 DSH 0.2.2-rc.1 包核对）
 *
 * `@deepseek-ai/dsh-config-editor` 发布根服务 `ctx.configEditor`：
 *
 * - `entries()` 返回当前 profile 根 Include 下唯一可寻址的活跃 Loader 条目；
 * - `edit(entry, (current, inherited) => next)` 先调用 `fiber.resolveConfig(next)` 做
 *   schema 校验，再用 YAML AST 编辑当前 profile 的 `cordis.patch.yml`（保留注释与
 *   其它条目），最后通过 `reconcileProfilePatches` 让 Loader 热协调；失败会回滚。
 *
 * 因此这里**绝不直接写 YAML**，也不生成旁路 JSON 让人二次搬运：RPC 直接调用真实
 * `ConfigEditor.edit()`。`edit` 回调同时拿到当前有效配置 `current` 与继承层
 * `inherited`，本模块把两侧 `allowedModels` 取并集后写回，避免只取 current 时丢掉
 * 继承层手写路由（#726 的退货原因）。`enabled` 和其它字段原样保留，绝不翻转。
 *
 * `ConfigEditor` 与 `loader` 的发布存在晚绑定，调用方通过嵌套 fiber 注入并在服务
 * 发布后才绑定；未发布时返回明确的 `config-editor-unavailable`，不伪装成功。
 *
 * ## Provider 范围
 *
 * `ctx.llm.listProviders()` 是宿主全局目录，可能混入外部插件/用户自建 provider。
 * 只枚举 Channel Pack 的 `modelAdapters` key 加 OFM 根适配器的公开路由；运行时
 * `listProviders()` 里不存在的项不调用 `listModels()`，外部 provider 不入表。
 */

/** DSH profile patch 条目 id / 子代理模型选择设置命名空间。 */
export const SUBAGENT_SETTINGS_ID = 'subagent-model-selection-settings'

/** OFM 主插件注册的两个公开 provider（与 `src/adapter.js` 的 ROUTE_MAIN/ROUTE_REGION 对齐）。 */
export const OFM_ROOT_SUBAGENT_PROVIDERS = Object.freeze(['our-free-model', 'our-free-model-region'] as const)

const MAX_ROUTE_ID_LENGTH = 512
const MAX_DISCOVERED_ROUTES = 200_000
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype'])

export type SubagentAllowlistErrorCode =
  | 'bad-request'
  | 'llm-unavailable'
  | 'llm-route-enumeration-failed'
  | 'config-editor-unavailable'
  | 'subagent-settings-unavailable'
  | 'config-apply-failed'

/** 带稳定错误码的校验/枚举/应用错误，RPC 层据此返回规范错误响应。 */
export class SubagentAllowlistError extends Error {
  readonly code: SubagentAllowlistErrorCode

  constructor(code: SubagentAllowlistErrorCode, message: string) {
    super(message)
    this.name = 'SubagentAllowlistError'
    this.code = code
  }
}

export interface SubagentAllowedRoute {
  provider: string
  model: string
  [key: string]: unknown
}

export interface SubagentAllowlistConfig {
  enabled?: boolean
  allowParentModel?: boolean
  allowedModels?: SubagentAllowedRoute[]
  [key: string]: unknown
}

export interface SubagentLlmRuntime {
  listProviders?(): readonly unknown[] | Promise<readonly unknown[]>
  listModels(provider: string): readonly unknown[] | Promise<readonly unknown[]>
}

/** `@deepseek-ai/cordis-plugin-loader` Entry 的最小结构（只用 id/name）。 */
export interface SubagentConfigEditorEntryLike {
  options: {
    id?: string
    name?: string
  }
}

/** `@deepseek-ai/dsh-config-editor` ConfigEditor 的最小结构契约。 */
export interface SubagentConfigEditorLike {
  entries(): readonly SubagentConfigEditorEntryLike[]
  edit(
    entry: SubagentConfigEditorEntryLike,
    change: (current: Record<string, unknown>, inherited: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void>
}

export interface SubagentAllowlistPlanInput {
  inheritedConfig: unknown
  overrideConfig: unknown
  discoveredRoutes: readonly unknown[]
}

export interface SubagentAllowlistPlan {
  config: SubagentAllowlistConfig & { allowedModels: SubagentAllowedRoute[] }
  discoveredCount: number
  existingCount: number
  added: number
  preserved: number
  total: number
  addedRoutes: SubagentAllowedRoute[]
}

function fail(code: SubagentAllowlistErrorCode, message: string): never {
  throw new SubagentAllowlistError(code, message)
}

function invalid(message: string): never {
  fail('bad-request', message)
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value) as unknown
  return prototype === Object.prototype || prototype === null
}

function isRuntimeRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

/** 只接受可无损 JSON 序列化的值，拒绝函数、BigInt、NaN、循环引用与原型污染键。 */
function cloneJsonValue(value: unknown, path: string, depth = 0): unknown {
  if (depth > 32) invalid(`${path} nesting is too deep`)
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return value
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalid(`${path} must be a finite number`)
    return value
  }
  if (Array.isArray(value)) {
    if (value.length > MAX_DISCOVERED_ROUTES) invalid(`${path} has too many items`)
    return value.map((item, index) => cloneJsonValue(item, `${path}[${index}]`, depth + 1))
  }
  if (!isPlainRecord(value)) invalid(`${path} must be a JSON value`)
  if (Object.getOwnPropertySymbols(value).length > 0) invalid(`${path} must not contain symbol keys`)
  const out: Record<string, unknown> = {}
  for (const key of Object.keys(value)) {
    if (DANGEROUS_KEYS.has(key)) invalid(`${path}.${key} is not allowed`)
    out[key] = cloneJsonValue(value[key], `${path}.${key}`, depth + 1)
  }
  return out
}

function routeIdOf(value: unknown, path: string): string {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ROUTE_ID_LENGTH) {
    invalid(`${path} must be a non-empty string of at most ${MAX_ROUTE_ID_LENGTH} characters`)
  }
  if (value.trim() !== value) invalid(`${path} must not have surrounding whitespace`)
  if (/[\u0000-\u001f\u007f]/.test(value)) invalid(`${path} must not contain control characters`)
  return value
}

function routeKey(provider: string, model: string): string {
  return JSON.stringify([provider, model])
}

function readRoute(raw: unknown, path: string): SubagentAllowedRoute {
  const cloned = cloneJsonValue(raw, path)
  if (!isPlainRecord(cloned)) invalid(`${path} must be an object`)
  if (!Object.hasOwn(cloned, 'provider') || !Object.hasOwn(cloned, 'model')) {
    invalid(`${path} must contain provider and model`)
  }
  routeIdOf(cloned.provider, `${path}.provider`)
  routeIdOf(cloned.model, `${path}.model`)
  return cloned as SubagentAllowedRoute
}

function readAllowedModels(raw: unknown, path: string): SubagentAllowedRoute[] {
  if (!Array.isArray(raw)) invalid(`${path} must be an array`)
  if (raw.length > MAX_DISCOVERED_ROUTES) invalid(`${path} has too many entries`)
  return raw.map((entry, index) => readRoute(entry, `${path}[${index}]`))
}

function readConfig(raw: unknown, path: string): { config: SubagentAllowlistConfig; allowedModels: SubagentAllowedRoute[] } {
  // Volatile settings may expose omitted optional fields as undefined.
  if (isPlainRecord(raw)) {
    const normalized = { ...raw }
    if (normalized.allowParentModel === undefined) delete normalized.allowParentModel
    if (normalized.defaultModel === undefined) delete normalized.defaultModel
    raw = normalized
  }
  const cloned = cloneJsonValue(raw, path)
  if (!isPlainRecord(cloned)) invalid(`${path} must be an object`)
  if (Object.hasOwn(cloned, 'allowParentModel') && typeof cloned.allowParentModel !== 'boolean') {
    invalid(`${path}.allowParentModel must be a boolean`)
  }
  if (Object.hasOwn(cloned, 'enabled') && typeof cloned.enabled !== 'boolean') {
    invalid(`${path}.enabled must be a boolean`)
  }
  const allowedModels = Object.hasOwn(cloned, 'allowedModels')
    ? readAllowedModels(cloned.allowedModels, `${path}.allowedModels`)
    : []
  return { config: cloned as SubagentAllowlistConfig, allowedModels }
}

function compareText(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0
}

function canonicalDiscoveredRoutes(raw: readonly unknown[]): SubagentAllowedRoute[] {
  if (!Array.isArray(raw)) invalid('discoveredRoutes must be an array')
  if (raw.length > MAX_DISCOVERED_ROUTES) invalid('discoveredRoutes has too many entries')
  const unique = new Map<string, SubagentAllowedRoute>()
  raw.forEach((entry, index) => {
    const route = readRoute(entry, `discoveredRoutes[${index}]`)
    unique.set(routeKey(route.provider, route.model), { provider: route.provider, model: route.model })
  })
  return [...unique.values()].sort((left, right) =>
    compareText(left.provider, right.provider) || compareText(left.model, right.model))
}

/** 严格校验将交给 ConfigEditor 的完整配置候选。 */
export function validateSubagentAllowlistConfig(raw: unknown): SubagentAllowlistConfig & { allowedModels: SubagentAllowedRoute[] } {
  const { config, allowedModels } = readConfig(raw, 'config')
  if (!Object.hasOwn(config, 'allowedModels')) invalid('config.allowedModels is required')
  const seen = new Set<string>()
  for (const [index, route] of allowedModels.entries()) {
    const key = routeKey(route.provider, route.model)
    if (seen.has(key)) invalid(`config.allowedModels[${index}] duplicates ${route.provider}/${route.model}`)
    seen.add(key)
  }
  if (config.enabled === true && config.allowParentModel === undefined && allowedModels.length === 0) {
    invalid('config.enabled cannot be true with an empty allowedModels')
  }
  return { ...config, allowedModels } as SubagentAllowlistConfig & { allowedModels: SubagentAllowedRoute[] }
}

/**
 * 构造增量合并计划，不触碰文件系统与 Loader。
 *
 * `inheritedConfig` 与 `overrideConfig` 都深拷贝校验，绝不修改调用方对象。
 */
export function buildSubagentAllowlistPlan(input: SubagentAllowlistPlanInput): SubagentAllowlistPlan {
  const inherited = readConfig(input.inheritedConfig, 'inheritedConfig')
  const override = readConfig(input.overrideConfig, 'overrideConfig')
  const discovered = canonicalDiscoveredRoutes(input.discoveredRoutes)

  const mergedConfig: Record<string, unknown> = { ...inherited.config, ...override.config }
  delete mergedConfig.allowedModels
  // ConfigEditor supplies the effective config as current. Restoring omitted
  // selection settings from a lower layer could authorize additional routes.
  for (const key of ['enabled', 'allowParentModel', 'defaultModel']) {
    if (!Object.hasOwn(override.config, key)) delete mergedConfig[key]
  }

  const allowed = new Map<string, SubagentAllowedRoute>()
  for (const route of [...inherited.allowedModels, ...override.allowedModels]) {
    allowed.set(routeKey(route.provider, route.model), route)
  }
  const existingCount = allowed.size
  const addedRoutes: SubagentAllowedRoute[] = []
  for (const route of discovered) {
    const key = routeKey(route.provider, route.model)
    if (allowed.has(key)) continue
    const next: SubagentAllowedRoute = { provider: route.provider, model: route.model }
    allowed.set(key, next)
    addedRoutes.push(next)
  }

  const config = validateSubagentAllowlistConfig({ ...mergedConfig, allowedModels: [...allowed.values()] })
  return {
    config,
    discoveredCount: discovered.length,
    existingCount,
    added: addedRoutes.length,
    preserved: allowed.size - addedRoutes.length,
    total: allowed.size,
    addedRoutes,
  }
}

/**
 * 枚举本插件 provider 作用域内、运行时确实注册且可列出的模型路由。
 *
 * 外部 provider 即使出现在 `listProviders()` 里也不会调用 `listModels()`；
 * 运行时目录没有的 scope 项同样不会被试探，保证「未注册路由不入表」。
 */
export async function collectRegisteredSubagentRoutes(
  llm: SubagentLlmRuntime | undefined,
  providerScope: Iterable<string>,
): Promise<SubagentAllowedRoute[]> {
  if (llm === undefined || llm === null) fail('llm-unavailable', 'llm 服务不可用')
  if (typeof llm.listProviders !== 'function' || typeof llm.listModels !== 'function') {
    fail('llm-route-enumeration-failed', 'llm 服务未提供 listProviders/listModels，无法枚举已注册路由')
  }
  const scope = new Set<string>()
  for (const provider of providerScope) scope.add(routeIdOf(provider, 'providerScope'))

  let rawProviders: unknown
  try {
    rawProviders = await llm.listProviders()
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    fail('llm-route-enumeration-failed', `读取已注册 provider 失败：${reason}`)
  }
  if (!Array.isArray(rawProviders)) {
    fail('llm-route-enumeration-failed', 'llm.listProviders() 返回值不是数组')
  }
  const registered = new Set<string>()
  for (const [index, entry] of rawProviders.entries()) {
    if (!isRuntimeRecord(entry) || typeof entry.id !== 'string' || entry.id.length === 0) {
      fail('llm-route-enumeration-failed', `llm.listProviders()[${index}] 缺少非空字符串 id`)
    }
    registered.add(routeIdOf(entry.id, `llm.listProviders()[${index}].id`))
  }

  const routes: SubagentAllowedRoute[] = []
  const selected = [...scope].filter(provider => registered.has(provider)).sort(compareText)
  for (const provider of selected) {
    let rawModels: unknown
    try {
      rawModels = await llm.listModels(provider)
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error)
      fail('llm-route-enumeration-failed', `读取 ${provider} 的模型目录失败：${reason}`)
    }
    if (!Array.isArray(rawModels)) {
      fail('llm-route-enumeration-failed', `llm.listModels(${provider}) 返回值不是数组`)
    }
    if (rawModels.length > MAX_DISCOVERED_ROUTES) {
      fail('llm-route-enumeration-failed', `${provider} 的模型目录过大`)
    }
    for (const [index, model] of rawModels.entries()) {
      if (!isRuntimeRecord(model) || typeof model.id !== 'string') {
        fail('llm-route-enumeration-failed', `${provider} 的模型目录第 ${index} 项缺少字符串 id`)
      }
      const modelId = routeIdOf(model.id, `${provider}.models[${index}].id`)
      if (routes.length >= MAX_DISCOVERED_ROUTES) {
        fail('llm-route-enumeration-failed', '已注册的模型路由过多')
      }
      routes.push({ provider, model: modelId })
    }
  }

  const unique = new Map<string, SubagentAllowedRoute>()
  for (const route of routes) unique.set(routeKey(route.provider, route.model), route)
  return [...unique.values()].sort((left, right) =>
    compareText(left.provider, right.provider) || compareText(left.model, right.model))
}

/** 把 Channel Pack 实际注册的渠道 + OFM 主路由组成不可由客户端扩大的 provider 作用域。 */
export function subagentRouteProviderScope(modelAdapters?: Readonly<Record<string, unknown>>): string[] {
  const scope = new Set<string>(OFM_ROOT_SUBAGENT_PROVIDERS)
  for (const provider of Object.keys(modelAdapters ?? {})) {
    if (provider.length > 0) scope.add(provider)
  }
  return [...scope].sort(compareText)
}

/**
 * 通过真实宿主 `ConfigEditor.edit()` 应用增量合并后的配置。
 *
 * 合并发生在 `edit` 回调中，因此使用的是 ConfigEditor 串行化之后的最新
 * `current` / `inherited` 快照；返回的 promise 在 profile patch 持久化且 Loader
 * 协调完成后才 resolve。失败时由 ConfigEditor 保留原文件并向调用方抛出。
 */
export async function applySubagentAllowlist(
  configEditor: SubagentConfigEditorLike | undefined,
  discoveredRoutes: readonly unknown[],
): Promise<SubagentAllowlistPlan & { entryId: typeof SUBAGENT_SETTINGS_ID }> {
  if (configEditor === undefined || configEditor === null) {
    fail('config-editor-unavailable', '宿主未提供配置编辑通道，无法保存子代理模型白名单')
  }
  if (typeof configEditor.entries !== 'function' || typeof configEditor.edit !== 'function') {
    fail('config-editor-unavailable', '宿主的配置编辑通道缺少 entries/edit 契约，无法保存子代理模型白名单')
  }

  let entries: readonly SubagentConfigEditorEntryLike[]
  try {
    entries = configEditor.entries()
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error)
    fail('config-apply-failed', `读取当前配置条目失败：${reason}`)
  }
  if (!Array.isArray(entries)) fail('config-apply-failed', '配置编辑通道 entries() 返回值不是数组')
  const matches = entries.filter((entry) => entry?.options?.id === SUBAGENT_SETTINGS_ID)
  if (matches.length === 0) {
    fail('subagent-settings-unavailable', '当前宿主未启用 subagent-model-selection-settings，无法写入子代理模型白名单')
  }
  if (matches.length > 1) {
    fail('subagent-settings-unavailable', '当前 profile 存在多个 subagent-model-selection-settings 条目，无法安全写入')
  }
  const entry = matches[0]
  const validRoutes = canonicalDiscoveredRoutes(discoveredRoutes)
  let plan: SubagentAllowlistPlan | undefined
  try {
    await configEditor.edit(entry, (current, inherited) => {
      const next = buildSubagentAllowlistPlan({
        inheritedConfig: inherited,
        overrideConfig: current,
        discoveredRoutes: validRoutes,
      })
      plan = next
      return next.config
    })
  } catch (error) {
    if (error instanceof SubagentAllowlistError) throw error
    const reason = error instanceof Error ? error.message : String(error)
    fail('config-apply-failed', `应用子代理白名单失败：${reason}`)
  }
  if (plan === undefined) fail('config-apply-failed', '配置编辑通道未执行合并回调')
  return { ...plan, entryId: SUBAGENT_SETTINGS_ID }
}
