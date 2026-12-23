import { listProviders, getProvider, isUserProvider } from '../../src/providers/index.js'
import { currentMetadata, discoverModels, testProvider } from '../../src/aggregate.js'
import { canAutoRouteLocal, createLocalModels, localDefaultAfter, managedLocalAt, normalizeLocalBaseUrl } from '../../src/local-models.js'
import { maskProxyUrl, providerProxy } from '../../src/egress.js'
import { isDeniedChannel } from '../../src/magpie-policy.js'

const EN = {
  '模型清单必须为不超过 300 项的模型名称数组': 'The model list must be an array of up to 300 model names',
  '请选择供应商': 'Select a provider',
  '此渠道不在本应用的提供范围内': 'This channel is not offered by this app',
  '未知供应商': 'Unknown provider',
  '此渠道请使用订阅账号导入': 'Import a subscription account for this channel instead',
  '不支持的供应商设置字段': 'Unsupported provider setting field',
  'enabled 必须为布尔值': 'enabled must be a boolean',
  'API Key 格式无效': 'Invalid API key format',
  '代理地址无效': 'Invalid proxy URL. Use HTTP, HTTPS, SOCKS5 or SOCKS5H.',
  'API 地址无效': 'Invalid API URL',
  '托管运行器需要 HTTP(S) 回环或受支持的私网 IP 地址': 'Managed runners require an HTTP(S) loopback or supported private IP address',
  '请输入有效的 HTTP 或 HTTPS 地址': 'Enter a valid HTTP or HTTPS URL',
  'API 地址不能包含凭据、查询参数或片段': 'The API URL cannot contain credentials, query parameters or fragments',
  '供应商没有可用的模型列表接口': 'The provider has no model-listing endpoint',
}
const fail = (message, statusCode = 400) => Object.assign(new Error(message), { statusCode, en: EN[message] })
const modelsOf = value => {
  if (!Array.isArray(value) || value.length > 300 || value.some(id => typeof id !== 'string' || !id.trim() || id.length > 300 || /[\0\r\n]/.test(id))) {
    throw fail('模型清单必须为不超过 300 项的模型名称数组')
  }
  return [...new Set(value.map(id => id.trim()))]
}

export function publicProviders(section) {
  return Object.fromEntries(Object.entries(section?.providers ?? {})
    .filter(([id]) => isUserProvider({ id })).map(([id, value]) => [id, {
    enabled: value.enabled !== false,
    hasKey: typeof value.apiKey === 'string' && value.apiKey !== '',
    keyHint: value.apiKey ? `…${value.apiKey.slice(-4)}` : '',
    baseUrl: value.baseUrl ?? '',
    hasProxy: typeof value.proxy === 'string' && value.proxy !== '',
    proxyHint: maskProxyUrl(value.proxy),
    metadata: currentMetadata(id, value)?.rows, models: value.models ?? [], discovered: value.discovered ?? [],
    lastTest: value.lastTest ? { ...value.lastTest, message: String(value.lastTest.message ?? '').replaceAll(value.apiKey || '\0', '[redacted]') } : undefined,
  }]))
}

export function createProviderManagement({ stores, runtime, persist, localModels }) {
  const empty = {}
  const readAggregate = () => stores.settings.get().aggregate ?? empty
  const writeAggregate = aggregate => {
    persist({ aggregate })
    runtime.syncAggregateCatalog()
  }
  // D supplies its shared instance so legacy discovery and local actions share
  // the same cache and provider lock. Standalone callers can still use this factory.
  const locals = localModels ?? createLocalModels({
    readAggregate,
    commitAggregate(expected, next) {
      if (readAggregate() !== expected) return false
      writeAggregate(next)
      return true
    },
  })
  const get = id => {
    if (typeof id !== 'string') throw fail('请选择供应商')
    // A channel this build does not offer is unknown here, exactly as it is
    // absent from the directory above.
    if (isDeniedChannel(id)) throw fail('此渠道不在本应用的提供范围内')
    const provider = getProvider(id)
    if (!isUserProvider(provider)) throw fail('未知供应商')
    return provider
  }
  function write(id, value) {
    const section = readAggregate()
    const providers = { ...section.providers }
    if (value === null) delete providers[id]
    else providers[id] = value
    const currentDefault = section.localDefaultModelId
    const localDefaultModelId = localDefaultAfter(currentDefault, id, value)
    writeAggregate({ ...section, providers, ...(currentDefault === undefined ? {} : { localDefaultModelId }) })
    return { configured: publicProviders(stores.settings.get().aggregate) }
  }
  return {
    list() {
      return {
        registry: listProviders().filter(isUserProvider).map(provider => ({
          id: provider.id, name: provider.name, category: provider.category, format: provider.format,
          authKind: provider.auth.kind, baseUrl: provider.baseUrl ?? '', modelCount: provider.models.length,
          models: provider.models.map(model => model.id),
          modelCatalog: provider.models.map(model => ({
            id: model.id,
            name: model.name ?? model.id,
            contextWindow: model.contextWindow ?? null,
            vision: model.vision === true,
            reasoning: model.reasoning === true,
          })),
          website: provider.website ?? '',
          notes: provider.notes ?? '', credentialUrl: provider.auth.url ?? '', local: provider.local === true,
        })),
        configured: publicProviders(stores.settings.get().aggregate),
      }
    },
    save(patch) {
      const provider = get(patch.providerId)
      if (!['apiKey', 'none'].includes(provider.auth.kind)) throw fail('此渠道请使用订阅账号导入')
      for (const name of Object.keys(patch)) if (!['providerId', 'enabled', 'apiKey', 'baseUrl', 'models', 'proxy'].includes(name)) throw fail('不支持的供应商设置字段')
      const previous = stores.settings.get().aggregate?.providers?.[provider.id] ?? {}
      const next = { enabled: true, ...previous, addedAt: previous.addedAt ?? Date.now() }
      if (patch.enabled !== undefined) {
        if (typeof patch.enabled !== 'boolean') throw fail('enabled 必须为布尔值')
        next.enabled = patch.enabled
      }
      if (patch.apiKey !== undefined) {
        if (typeof patch.apiKey !== 'string' || patch.apiKey.length > 8192 || /[\0\r\n]/.test(patch.apiKey)) throw fail('API Key 格式无效')
        next.apiKey = patch.apiKey.trim()
      }
      if (patch.proxy !== undefined) {
        try { providerProxy(patch.proxy) } catch { throw fail('代理地址无效') }
        next.proxy = patch.proxy.trim()
      }
      if (patch.baseUrl !== undefined) {
        if (typeof patch.baseUrl !== 'string' || patch.baseUrl.length > 2048) throw fail('API 地址无效')
        const raw = patch.baseUrl.trim()
        if (raw) {
          let parsed
          try { parsed = new URL(raw) } catch { throw fail('请输入有效的 HTTP 或 HTTPS 地址') }
          if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.hash || parsed.search) throw fail('API 地址不能包含凭据、查询参数或片段')
        }
        next.baseUrl = raw.replace(/\/+$/, '')
        const managed = managedLocalAt(provider.id, previous)
        if (managed) {
          try {
            next.baseUrl = normalizeLocalBaseUrl(raw || provider.baseUrl)
          } catch {
            throw fail('托管运行器需要 HTTP(S) 回环或受支持的私网 IP 地址')
          }
          if (next.baseUrl !== managed.baseUrl) {
            delete next.discovered
            next.managedLocal = { baseUrl: next.baseUrl, protocol: null, catalogAt: null, catalog: null }
          }
        }
      }
      if (patch.models !== undefined) next.models = modelsOf(patch.models)
      // A changed endpoint or credential invalidates the old connectivity verdict.
      if (next.proxy !== previous.proxy || next.baseUrl !== previous.baseUrl || next.apiKey !== previous.apiKey) {
        delete next.lastTest
        if (next.modelMetadata) {
          delete next.modelMetadata
          delete next.discovered
        }
      }
      return write(provider.id, next)
    },
    remove({ providerId }) { get(providerId); return write(providerId, null) },
    async test({ providerId }, signal) {
      get(providerId)
      const started = stores.settings.get().aggregate?.providers?.[providerId]
      const result = await testProvider(stores.settings.get().aggregate, providerId, { signal })
      const current = stores.settings.get().aggregate?.providers?.[providerId]
      if (current && current === started && !signal?.aborted) write(providerId, { ...current, lastTest: { ...result, at: Date.now() } })
      return result
    },
    async discover({ providerId }, signal) {
      const { id } = get(providerId)
      const started = readAggregate().providers?.[id]
      if (managedLocalAt(id, started) && started.enabled === true) {
        try {
          const view = await locals.refresh({ providerId: id }, { signal })
          const local = view.providers.find(row => row.id === id)
          if (local.status === 'online') return { models: local.models.filter(canAutoRouteLocal).map(row => row.modelId) }
        } catch (error) {
          if (error?.code === 'busy' || error?.code === 'stale_configuration') {
            throw Object.assign(error, { statusCode: 409, en: error.message })
          }
          if (error?.code !== 'request_timeout') throw error
        }
        return { models: null, note: '供应商没有可用的模型列表接口' }
      }
      const snapshot = await discoverModels(readAggregate(), id, { signal, force: true })
      const ids = snapshot?.rows.map(row => row.id) ?? null
      if (ids === null) return { models: null, note: '供应商没有可用的模型列表接口' }
      const current = readAggregate().providers?.[id]
      if (current && current === started && !signal?.aborted) write(id, { ...current, discovered: ids, modelMetadata: snapshot })
      return { models: ids, metadata: snapshot.rows }
    },
  }
}
