import { parentPort, workerData } from 'node:worker_threads'
import { createCredentials } from './credentials.mjs'
import { attachments } from './images.mjs'
import { toChatMessages, toToolDefs } from '../../../src/messages.js'
import {
  apply, toGenerateOptions, toResponsesGenerateOptions, normalizeReasoningEffort,
  responsesReasoningEffort, normalizeMaxTokens, responsesMaxOutputTokens, markGatewayChannel,
  collectGatewayModels, collectGatewayEffortViews, toOpenAiModels,
} from './business.mjs'

const cleanups = []
const adapters = new Map()
const routes = new Map()
const controllers = new Map()
let closed = false

function friendlyModelId(name) {
  if (!name) return ''
  let clean = String(name).trim()
  const idx = clean.indexOf(' · ')
  if (idx >= 0) clean = clean.slice(0, idx).trim()
  return clean.replace(/\s+/g, '-')
}

function modelAliases(provider, models) {
  const aliases = new Map()
  if (provider !== 'qoder' && provider !== 'qodercn') return aliases
  const unavailable = new Set(models.map(row => row.id.toLowerCase()))
  for (const row of models) {
    const alias = friendlyModelId(row.name)
    const key = alias.toLowerCase()
    if (!key || unavailable.has(key)) continue
    if (aliases.has(key)) {
      aliases.delete(key)
      unavailable.add(key)
    } else aliases.set(key, { alias, model: row.id })
  }
  return aliases
}
const send = message => parentPort.postMessage(message)
const logger = Object.fromEntries(['info', 'warn', 'error'].map(level => [level, message => send({ type: 'log', level, message: String(message) })]))
const credentials = createCredentials(workerData.dataDir)
const ctx = {
  platform: { channelHome: workerData.dataDir }, credentials, logger, attachments,
  connection: { fetch: { register(route) { routes.set(route.path, route) } } },
  get(name) { return this[name] },
  provide(name, value) {
    if (Object.hasOwn(this, name)) throw new Error(`服务重复注册：${name}`)
    this[name] = value
  },
  effect(body) {
    const cleanup = body()
    if (typeof cleanup === 'function') {
      if (closed) void cleanup()
      else cleanups.push(cleanup)
    }
    return cleanup
  },
  inject(names, body) { if (names.every(name => this[name] !== undefined)) return body(this) },
  emit() { send({ type: 'changed' }) },
  llm: {
    registerAdapter(providers, adapter) {
      for (const provider of providers) {
        if (adapters.has(provider)) throw new Error(`渠道重复注册：${provider}`)
        adapters.set(provider, adapter)
      }
    },
    listProviders() { return [...adapters.keys()].map(id => ({ id })) },
    async listModels(provider) { return await adapters.get(provider)?.listModels(provider) ?? [] },
    async resolveModel(provider, model, signal) {
      const adapter = adapters.get(provider)
      if (!adapter) throw Object.assign(new Error('渠道不存在'), { statusCode: 404 })
      return adapter.resolveModel(provider, model, signal)
    },
    async resolveModelInfo(provider, model, signal) { return this.resolveModel(provider, model, signal) },
    async *stream(options) {
      const adapter = adapters.get(options.provider)
      if (!adapter) throw Object.assign(new Error('渠道不存在'), { statusCode: 404 })
      const call = await adapter.prepareCall(options.provider, options.model, options.signal)
      yield* call.stream(options)
    },
  },
}

async function models() {
  const sources = Object.fromEntries([...adapters.keys()].map(provider => [provider, { ok: false, count: 0 }]))
  const onError = (provider, error) => logger.warn(`${provider} 模型目录读取失败：${error.message}`)
  const groups = (await Promise.all([...adapters.keys()].map(provider => collectGatewayModels({
    listProviders: () => [{ id: provider }],
    listModels: id => ctx.llm.listModels(id),
  }, onError)))).flat()
  for (const { provider, models } of groups) sources[provider] = { ok: true, count: models.length }
  const infos = new Map()
  const views = await collectGatewayEffortViews({
    async resolveModelInfo(provider, model) {
      const info = await ctx.llm.resolveModel(provider, model)
      infos.set(`${provider}/${model}`, info)
      return info
    },
  }, groups, onError)
  const aliasesByModel = new Map(groups.flatMap(({ provider, models }) =>
    [...modelAliases(provider, models).values()].map(({ alias, model }) => [`${provider}/${model}`, `${provider}/${alias}`]),
  ))
  const rows = toOpenAiModels(groups, views).flatMap(row => {
    const baseRow = {
      ...row, channel: row.owned_by, vision: row.input?.includes('image') === true,
      context_window: row.context_window ?? infos.get(row.id)?.context?.contextWindow,
      max_tokens: row.max_tokens ?? infos.get(row.id)?.defaultMaxTokens,
    }
    const alias = aliasesByModel.get(row.id)
    return alias === undefined ? [baseRow] : [{ ...baseRow, id: alias }, baseRow]
  })
  const accounts = (await ctx.accountPool.listAllAccounts()).filter(account => adapters.has(account.provider))
    .map(account => ({ id: account.id, provider: account.provider, enabled: account.enabled, refreshable: account.refreshable }))
  return { rows, sources, accounts }
}

async function rpc(call, signal) {
  const route = routes.get('/api/channel-pack')
  if (!route) throw new Error('渠道管理接口未注册')
  const response = await route.fetch(new Request('http://localhost/api/channel-pack', {
    method: 'POST', headers: { 'content-type': 'application/json' }, signal,
    body: JSON.stringify({ type: 'client-request', rpcId: 'standalone', method: 'channel-pack', payload: call }),
  }))
  const reply = await response.json()
  return reply.result
}

/**
 * Project the Anthropic/harness request shape onto the OpenAI body the channel
 * adapters parse. `/v1/messages` hands over harness messages and flat tools,
 * not an `openAi` body; without this the adapter rejects the turn for having no
 * messages and silently loses tools, max_tokens and temperature.
 */
function harnessBody(request) {
  const body = { messages: toChatMessages(Array.isArray(request.messages) ? request.messages : []) }
  if (Array.isArray(request.tools) && request.tools.length > 0) body.tools = toToolDefs(request.tools)
  if (typeof request.maxTokens === 'number') body.max_tokens = request.maxTokens
  if (typeof request.temperature === 'number') body.temperature = request.temperature
  if (typeof request.reasoningEffort === 'string' && request.reasoningEffort !== '') body.reasoning_effort = request.reasoningEffort
  if (request.toolChoice !== undefined) body.tool_choice = request.toolChoice
  return body
}

async function complete(request, id, signal) {
  const slash = request.model.indexOf('/')
  const provider = request.model.slice(0, slash)
  const incomingModel = request.model.slice(slash + 1)
  // 每次按启用的模型解析，原始 ID 优先，冲突的别名不公开也不接受。
  const models = await ctx.llm.listModels(provider)
  const model = models.find(row => row.id === incomingModel)?.id
    ?? modelAliases(provider, models).get(incomingModel.toLowerCase())?.model
  if (model === undefined) throw Object.assign(new Error('模型不存在或已停用'), { statusCode: 404 })
  const body = { ...(request.responsesBody ?? request.openAi ?? harnessBody(request)), model: `${provider}/${model}` }
  const resolved = await ctx.llm.resolveModel(provider, model, signal)
  const effort = normalizeReasoningEffort(request.responses ? responsesReasoningEffort(body) : body.reasoning_effort, resolved, provider, model,
    notice => logger.info(`${request.model}：思考档位 ${notice.requested} ${notice.applied ? `映射为 ${notice.applied}` : '使用模型默认'}`))
  const requested = request.responses ? responsesMaxOutputTokens(body) : body.max_completion_tokens ?? body.max_tokens
  const maxTokens = typeof requested === 'number' ? normalizeMaxTokens(requested, provider, model) : undefined
  const convert = request.responses ? toResponsesGenerateOptions : toGenerateOptions
  const options = await convert(body, signal, effort, maxTokens, { bridge: attachments }, dropped => logger.warn(`忽略无法表达的工具类型：${dropped.type}`))
  options.model = model
  options.sessionId = request.sessionId ?? `standalone:${String(body.user ?? body.conversation ?? 'shared')}`
  for await (const chunk of ctx.llm.stream(markGatewayChannel(options))) {
    if (signal.aborted) throw new Error('请求已取消')
    send({ type: 'chunk', id, chunk })
  }
}

parentPort.on('message', async message => {
  if (message.type === 'cancel') { controllers.get(message.id)?.abort(); return }
  if (message.type === 'close') {
    closed = true
    for (const controller of controllers.values()) controller.abort()
    credentials.dispose()
    for (const cleanup of cleanups.reverse()) { try { await cleanup() } catch {} }
    send({ type: 'closed' })
    return
  }
  const { id, type } = message
  const controller = new AbortController()
  controllers.set(id, controller)
  try {
    if (closed) throw new Error('渠道已停止')
    if (type === 'models') send({ type: 'result', id, value: await models() })
    else if (type === 'rpc') send({ type: 'result', id, value: await rpc(message.call, controller.signal) })
    else if (type === 'complete') { await complete(message.request, id, controller.signal); send({ type: 'result', id }) }
    else throw new Error('未知渠道操作')
  } catch (error) {
    const statusCode = error.failure?.status ?? error.statusCode ?? error.status
    const code = error.failure?.code ?? (statusCode === 400 || statusCode === 422 ? 'CLIENT_ERROR' : error.code)
    // 只传递渠道已解析的等待时间，不转发上游响应头或整份错误对象。
    const delay = error.failure?.providerRetryAfterMs
    send({ type: 'error', id, message: error.message, statusCode, code,
      ...(code === 'RATE_LIMIT' || statusCode === 429) && Number.isFinite(delay) && delay > 0
        ? { providerRetryAfterMs: delay } : {},
    })
  } finally { controllers.delete(id) }
})

apply(ctx, { disableOpencode: true, onHealth: sample => send({ type: 'health', sample }) })
send({ type: 'ready', providers: [...adapters.keys()] })
