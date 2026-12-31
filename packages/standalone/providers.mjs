import { isDeepStrictEqual } from 'node:util'
import { listProviders, getProvider, isUserProvider, mergeCustomProviderUpdate, normalizeCustomProvider, customProvidersOf, publicKeyList, normalizeKeyPool } from '../../src/providers/index.js'
import { bindProviderLifetime, currentMetadata, discoverModels, testProvider } from '../../src/aggregate.js'
import { canAutoRouteLocal, createLocalModels, localDefaultAfter, managedLocalAt, normalizeLocalBaseUrl } from '../../src/local-models.js'
import { maskProxyUrl, providerProxy } from '../../src/egress.js'
import { isDeniedChannel } from '../../src/magpie-policy.js'

const EN = {
  '模型清单必须为不超过 300 项的模型名称数组': 'The model list must be an array of up to 300 model names',
  '供应商配置已变更，请刷新后重试': 'Provider settings changed. Refresh and try again.',
  '请选择供应商': 'Select a provider',
  '此渠道不在本应用的提供范围内': 'This channel is not offered by this app',
  '未知供应商': 'Unknown provider',
  'OFM Local 由本地工坊管理': 'OFM Local is managed by Local Studio',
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

function customSummary(provider) {
  return {
    id: provider.id, name: provider.name, category: 'custom', format: provider.format,
    authKind: provider.auth.kind, baseUrl: provider.baseUrl, modelCount: provider.models.length,
    models: provider.models.map(model => model.id),
    modelCatalog: provider.models.map(model => ({
      id: model.id, name: model.name ?? model.id, contextWindow: null, vision: false, reasoning: false,
    })),
    website: provider.website ?? '', notes: provider.notes ?? '', credentialUrl: '',
    local: false, custom: true,
  }
}

// Legacy lists have no scope in modelMetadata. Compare the effective source
// so re-saving a default URL or an empty optional field keeps a valid list.
function staleLegacyListing(provider, before, after) {
  if (!Array.isArray(before.discovered) || provider.id === 'ofm_local' || managedLocalAt(provider.id, before)) return false
  const text = value => typeof value === 'string' ? value.trim() : ''
  const base = row => (text(row.baseUrl) || provider.baseUrl || '').replace(/\/+$/, '')
  const proxy = row => text(row.proxy).replace(/\/$/, '')
  return base(before) !== base(after) || text(before.apiKey) !== text(after.apiKey) || proxy(before) !== proxy(after)
}

export function publicProviders(section) {
  const custom = customProvidersOf(section)
  return Object.fromEntries(Object.entries(section?.providers ?? {})
    .filter(([id]) => isUserProvider({ id })).map(([id, value]) => {
    const keys = publicKeyList(value.keys)
    const hasKey = (typeof value.apiKey === 'string' && value.apiKey !== '') || keys.some(key => key.enabled && key.hasKey)
    return [id, {
      enabled: value.enabled !== false,
      hasKey,
      keyHint: value.apiKey ? `…${value.apiKey.slice(-4)}` : (keys.find(key => key.hasKey)?.keyHint ?? ''),
      keys,
      baseUrl: value.baseUrl ?? '',
      hasProxy: typeof value.proxy === 'string' && value.proxy !== '',
      proxyHint: maskProxyUrl(value.proxy),
      metadata: currentMetadata(id, value, custom)?.rows, models: value.models ?? [], discovered: value.discovered ?? [],
      lastTest: value.lastTest ? { ...value.lastTest, message: String(value.lastTest.message ?? '').replaceAll(value.apiKey || '\0', '[redacted]') } : undefined,
    }]
  }))
}

// Track committed inputs, including absence. Result-only writes (including
// managed catalog probes) must not invalidate a concurrent operation.
export function createProviderLifetimes() {
  const versions = new Map()
  const tests = new WeakMap()
  function lifetime(id, setting) {
    const inputs = setting && [
      setting.enabled !== false, setting.baseUrl, setting.apiKey, setting.accountId, setting.proxy,
      Array.isArray(setting.models) ? setting.models.slice() : [], managedLocalAt(id, setting)?.baseUrl,
      Array.isArray(setting.keys) ? setting.keys.map(entry => ({ ...entry })) : [],
    ]
    const previous = versions.get(id)
    if (previous && isDeepStrictEqual(previous.inputs, inputs)) return previous.token
    const token = {}
    versions.set(id, { inputs, token })
    return token
  }
  return {
    lifetime,
    // Observe intermediate commits even when a later save restores the original values.
    committed(before, after) {
      for (const id of versions.keys()) {
        if (before.providers?.[id] !== after.providers?.[id]) lifetime(id, after.providers?.[id])
      }
    },
    recordTest(before, after) {
      const token = tests.get(before) ?? {}
      tests.set(before, token)
      tests.set(after, token)
    },
    onlyTestChanged: (before, after) => tests.has(before) && tests.get(before) === tests.get(after),
  }
}

export function createProviderManagement({ stores, runtime, persist, localModels, lifetimes = createProviderLifetimes() }) {
  const empty = {}
  const readAggregate = () => stores.settings.get().aggregate ?? empty
  const writeAggregate = aggregate => {
    const previous = readAggregate()
    persist({ aggregate })
    lifetimes.committed(previous, readAggregate())
    runtime.syncAggregateCatalog()
  }
  runtime[bindProviderLifetime]?.(lifetimes.lifetime)
  function currentProvider(id, token, signal) {
    signal?.throwIfAborted()
    const current = readAggregate().providers?.[id]
    if (lifetimes.lifetime(id, current) !== token) throw fail('供应商配置已变更，请刷新后重试', 409)
    return current
  }
  // D supplies its shared instance so legacy discovery and local actions share
  // the same cache and provider lock. Standalone callers can still use this factory.
  const locals = localModels ?? createLocalModels({
    readAggregate, onlyTestChanged: lifetimes.onlyTestChanged,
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
    const provider = getProvider(id, customProvidersOf(readAggregate()))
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
      const section = stores.settings.get().aggregate
      const custom = customProvidersOf(section).filter(isUserProvider)
      return {
        registry: [
          ...listProviders().filter(isUserProvider).map(provider => ({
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
          ...custom.map(customSummary),
        ],
        configured: publicProviders(section),
      }
    },
    save(patch) {
      const provider = get(patch.providerId)
      if (!['apiKey', 'none'].includes(provider.auth.kind)) throw fail('此渠道请使用订阅账号导入')
      for (const name of Object.keys(patch)) if (!['providerId', 'enabled', 'apiKey', 'baseUrl', 'models', 'proxy', 'keys'].includes(name)) throw fail('不支持的供应商设置字段')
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
      if (patch.keys !== undefined) {
        try { next.keys = normalizeKeyPool(patch.keys, previous.keys) } catch { throw fail('API Key 格式无效') }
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
      const keysChanged = JSON.stringify(previous.keys ?? null) !== JSON.stringify(next.keys ?? null)
      if (next.proxy !== previous.proxy || next.baseUrl !== previous.baseUrl || next.apiKey !== previous.apiKey || keysChanged) {
        delete next.lastTest
        if (next.modelMetadata || staleLegacyListing(provider, previous, next)) {
          delete next.modelMetadata
          delete next.discovered
        }
      }
      return write(provider.id, next)
    },
    saveCustom({ customProvider } = {}) {
      const section = readAggregate()
      const customProviders = { ...(section.customProviders ?? {}) }
      const candidateId = typeof customProvider?.id === 'string' ? customProvider.id.trim().toLowerCase() : ''
      const previous = candidateId !== '' && Object.hasOwn(customProviders, candidateId) ? customProviders[candidateId] : undefined
      let provider
      try { provider = normalizeCustomProvider(mergeCustomProviderUpdate(customProvider, previous)) } catch (error) { throw fail(String(error?.message ?? error)) }
      customProviders[provider.id] = {
        ...provider,
        ...(previous?.createdAt ? { createdAt: previous.createdAt } : { createdAt: Date.now() }),
      }
      const providers = { ...(section.providers ?? {}) }
      const existing = { ...(providers[provider.id] ?? {}) }
      delete existing.baseUrl
      delete existing.models
      if (previous && ['format', 'baseUrl', 'auth', 'models', 'headers', 'modelsUrl'].some(field => JSON.stringify(previous[field]) !== JSON.stringify(provider[field]))) {
        delete existing.lastTest
        delete existing.modelMetadata
        delete existing.discovered
      }
      providers[provider.id] = { enabled: true, ...existing }
      writeAggregate({ ...section, customProviders, providers })
      return { provider: customSummary(provider), configured: publicProviders(stores.settings.get().aggregate) }
    },
    removeCustom({ providerId } = {}) {
      if (typeof providerId !== 'string' || providerId === '') throw fail('请选择供应商')
      const section = readAggregate()
      const customProviders = { ...(section.customProviders ?? {}) }
      if (!Object.hasOwn(customProviders, providerId)) throw fail('未知供应商')
      delete customProviders[providerId]
      const providers = { ...(section.providers ?? {}) }
      delete providers[providerId]
      writeAggregate({ ...section, customProviders, providers })
      return { configured: publicProviders(stores.settings.get().aggregate) }
    },
    remove({ providerId }) {
      const { id } = get(providerId)
      // Preserve the management route's Local Studio restriction after lookup.
      if (id === 'ofm_local') throw fail('OFM Local 由本地工坊管理', 403)
      return write(id, null)
    },
    async test({ providerId }, signal) {
      const { id } = get(providerId)
      const section = readAggregate()
      const started = section.providers?.[id]
      const token = lifetimes.lifetime(id, started)
      const result = await testProvider(section, id, { signal })
      const current = currentProvider(id, token, signal)
      if (current && current.lastTest === started.lastTest) {
        const next = { ...current, lastTest: { ...result, at: Date.now() } }
        write(id, next)
        lifetimes.recordTest(current, next)
      }
      return result
    },
    async discover({ providerId }, signal) {
      const { id } = get(providerId)
      const section = readAggregate()
      const started = section.providers?.[id]
      const token = lifetimes.lifetime(id, started)
      if (managedLocalAt(id, started) && started.enabled === true) {
        try {
          const view = await locals.refresh({ providerId: id }, { signal })
          currentProvider(id, token, signal)
          const local = view.providers.find(row => row.id === id)
          if (local.status === 'online') return { models: local.models.filter(canAutoRouteLocal).map(row => row.modelId) }
        } catch (error) {
          if (error?.code === 'busy' || error?.code === 'stale_configuration') {
            throw Object.assign(error, { statusCode: 409, en: error.message })
          }
          if (error?.code !== 'request_timeout') throw error
          currentProvider(id, token, signal)
        }
        return { models: null, note: '供应商没有可用的模型列表接口' }
      }
      const snapshot = await discoverModels(section, id, { signal, force: true, lifetime: token })
      const current = currentProvider(id, token, signal)
      const ids = snapshot?.rows.map(row => row.id) ?? null
      if (ids === null) return { models: null, note: '供应商没有可用的模型列表接口' }
      if (current && current.discovered === started.discovered && current.modelMetadata === started.modelMetadata) {
        write(id, { ...current, discovered: ids, modelMetadata: snapshot })
      }
      return { models: ids, metadata: snapshot.rows }
    },
  }
}
