/** 账号渠道测试使用带来源的 ID，允许同名模型并列显示。 */
export const testModelIdFor = model => model.testModelId ?? model.id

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

/** Match the public provider/model directory without adding rows to the call roster. */
export function filterProviderDirectory(registry, query = '') {
  const needle = query.trim().toLocaleLowerCase()
  return registry.flatMap(provider => {
    const models = (provider.modelCatalog ?? provider.models ?? []).map(model => typeof model === 'string' ? { id: model, name: model } : model)
    const providerText = `${provider.name ?? ''} ${provider.id ?? ''} ${provider.category ?? ''} ${provider.format ?? ''}`.toLocaleLowerCase()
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
