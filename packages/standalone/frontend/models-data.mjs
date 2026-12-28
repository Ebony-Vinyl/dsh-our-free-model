import { presentationUrl } from './native-data.mjs'

/** 账号渠道测试使用带来源的 ID，允许同名模型并列显示。 */
export const testModelIdFor = model => model.testModelId ?? model.id

/**
 * #1249：一轮只探 1 个模型（#708），提示要点名探了谁、结论是什么，或者为什么一个都没探。
 * 旧后端不回 `probe` 字段，客户端不能推断这次是否进行了探测。
 */
export function describeProbe(outcome, t, stateName) {
  if (outcome == null) return t('mdl.probeMissing')
  if (typeof outcome.skipped === 'string') {
    if (outcome.skipped === 'quota' && Number.isFinite(outcome.retryAt)) {
      return t.format('mdl.probeSkippedQuota', { time: new Date(outcome.retryAt).toLocaleTimeString() })
    }
    const message = typeof outcome.message === 'string' ? outcome.message.trim() : ''
    if (message) return t.format('mdl.probeSkipped', { detail: message })
    return t(outcome.skipped === 'locked' ? 'mdl.probeLocked' : 'mdl.probeSkippedOther')
  }
  const rows = Object.entries(outcome).filter(([, row]) => typeof row?.state === 'string')
  if (rows.length === 0) return t('mdl.probeNone')
  return rows.map(([model, row]) => {
    const latency = Number.isFinite(row.latencyMs) ? t.format('mdl.probeLatency', { seconds: (row.latencyMs / 1000).toFixed(1) }) : ''
    const verdict = t.format('mdl.probeResult', { model, state: stateName(row.state), latency })
    const detail = row.state === 'unknown' && typeof row.detail === 'string' ? row.detail.trim() : ''
    return detail ? `${verdict} — ${detail}` : verdict
  }).join('; ')
}

/** 筛选只影响当前视图，不改变模型开关或服务端目录。 */
export function filterModels(catalog, { search = '', channel = 'all', capability = 'all', availability = 'all', access = 'all' }) {
  const query = search.trim().toLocaleLowerCase()
  return catalog.filter(model =>
    (channel === 'all' || model.channel === channel)
    && (capability === 'all' || (capability === 'vision' ? model.vision : capability === 'reasoning' ? model.reasoning : !model.vision))
    && (availability === 'all' || (model.availability ?? 'unknown') === availability)
    && (access === 'all' || (access === 'routable' ? model.routable : !model.routable))
    && `${model.name} ${model.id}`.toLocaleLowerCase().includes(query))
}

/** Only the built-in registry supplies a key page. Never fall back to an editable endpoint. */
export function providerCredentialUrl(provider) {
  if (provider.authKind !== 'apiKey' || provider.local || provider.category === 'local' || provider.id === 'eac_models') return null
  const url = provider.credentialUrl
  return presentationUrl(url)?.startsWith('https://') ? url : null
}

/** Older management hosts only publish the primary format.
 * @param {{ format?: string, formats?: string[] }} provider
 */
export function directoryFormats(provider) {
  if (provider.formats?.length) return provider.formats
  return provider.format ? [provider.format] : []
}

export const providerAuthLabel = kind => kind === 'apiKey' || kind === 'apikey' ? 'API Key' : kind

/** Match the public provider/model directory without adding rows to the call roster. */
export function filterProviderDirectory(registry, query = '') {
  const needle = query.trim().toLocaleLowerCase()
  return registry.flatMap(provider => {
    const models = (provider.modelCatalog ?? provider.models ?? []).map(model => typeof model === 'string' ? { id: model, name: model } : model)
    const providerText = `${provider.name ?? ''} ${provider.id ?? ''} ${provider.category ?? ''} ${directoryFormats(provider).join(' ')}`.toLocaleLowerCase()
    if (!needle || providerText.includes(needle)) return [{ provider, models }]
    const matching = models.filter(model => `${model.name ?? ''} ${model.id}`.toLocaleLowerCase().includes(needle))
    return matching.length ? [{ provider, models: matching }] : []
  })
}

/** Keep the same freshness window as freshNvidiaAuthorization in src/aggregate.js. */
export function discoveryAccessStatus(auth, now = Date.now()) {
  if (auth?.verificationFailure === 'gateway-unreachable' || auth?.network?.gateway === 'unreachable') return 'unreachable'
  if (!auth || auth.unverified || auth.verificationFailure != null) return 'unverified'
  if (auth.available === false || auth.mode === null || auth.mode === 'direct') return 'noLane'
  if (auth.reason === 'unstarred') return 'needStar'
  if (auth.authorized === false && (!auth.local || auth.reason)) return 'loginRequired'
  if (auth.starred === false && (auth.local || auth.authorized === true)) return 'needStar'
  if (auth.authorized === false) return 'loginRequired'
  const age = now - auth.checkedAt
  if (auth.available === true && auth.mode === 'worker' && auth.authorized === true && auth.starred === true
      && Number.isFinite(auth.checkedAt) && age >= 0 && age <= 30_000) return 'verified'
  return 'unverified'
}

/** Local state labels stay conservative when no provider/model is in the active roster. */
export function providerDirectoryState(provider, configuration, activeModels, eac = {}) {
  if (provider.id === 'nvidia_nim' && discoveryAccessStatus(eac) !== 'verified') return 'star-required'
  if (configuration?.enabled === false) return 'disabled'
  if (provider.authKind === 'apiKey' && !configuration?.hasKey) return 'unconfigured'
  if (activeModels > 0) return 'available'
  if (configuration !== undefined) return 'configured'
  return 'unconfigured'
}
