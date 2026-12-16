import { createHash } from 'node:crypto'

// The retired provider is deliberately unavailable, including existing user
// overrides. The shared EAC account lane and independently operated providers
// are unaffected. Check this before resolving settings, retries or fallback.
export const EAC_PAUSED = Object.freeze({
  code: 'eac_service_unavailable',
  message: 'EAC 模型服务升级中，暂时不可用',
})
export function eacUnavailable() {
  return Object.assign(new Error(EAC_PAUSED.message), { code: EAC_PAUSED.code, status: 503, statusCode: 503, retryable: false })
}

// One-way fingerprints of historical *configuration field names* only.
// Never hash, read or forward key values here. Unrelated custom ids are left alone.
const isName = (value, length, fingerprint) => typeof value === 'string' && value.length === length
  && createHash('sha256').update(value).digest('hex') === fingerprint
export const isPreviousEngine = value => isName(value, 6, '8d4321d936320802386311d254c4af52951abb880b47fb077edf3d89c150b289')
export const isPreviousProvider = value => isName(value, 10, 'b705691b6eab82b65203fa46a61a20912726f9c047979a97a5cec3993606e113')
export const hasPreviousEacSetting = env => Object.keys(env).some(name => isName(name, 18, 'a0dfc1c8e945163fb10ad27619d8d2c5a85e6ddb8affa7e4e6aca031d92c7c6d'))
export const pausedProvider = id => id === 'eac_models' || isPreviousProvider(id)

const row = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const bareId = id => typeof id === 'string' && id[6] === '/' && isPreviousEngine(id.slice(0, 6)) ? 'eac/' + id.slice(7) : id

export function normalizeEacId(id) {
  if (typeof id !== 'string') return id
  const voicePrefix = 'ofm_local/voice/'
  if (id.startsWith(voicePrefix) && id.endsWith('-magpie') && isPreviousEngine(id.slice(voicePrefix.length, -7))) {
    return voicePrefix + 'eac-magpie'
  }
  if (id[10] === '/' && pausedProvider(id.slice(0, 10))) return 'eac_models/' + bareId(id.slice(11))
  if (id.endsWith('/magpie-tts-multilingual') || id.endsWith('/parakeet-ctc-1.1b-asr')) return bareId(id)
  return id
}

// Only for read-only views. A bare historical namespace can also belong to
// the shared lane, so it must never change the requested model or its routing.
export const normalizeEacDisplayId = id => bareId(normalizeEacId(id))

export function pausedModel(id) {
  const name = normalizeEacId(id)
  if (typeof name !== 'string') return false
  // A saved public ID can outlive the native/managed catalog row. Match only
  // its reserved provider or explicit managed namespace, never a bare model.
  if (name.startsWith('subscription:native:')) return pausedProvider(name.split(':', 4)[3])
  if (name.startsWith('subscription:') || name.startsWith('account:')) {
    const slash = name.indexOf('/')
    if (slash < 0) return false
    const namespace = name.indexOf('/', slash + 1)
    return (name.startsWith('account:') && pausedProvider(name.slice('account:'.length, slash)))
      || (namespace > slash && pausedProvider(name.slice(slash + 1, namespace)))
  }
  return name.startsWith('eac_models/') || name === 'eac/magpie-tts-multilingual'
    || name === 'eac/parakeet-ctc-1.1b-asr' || name.startsWith('ofm_local/voice/eac-magpie')
}

export function pausedEntry(row) {
  return pausedModel(row?.id) || pausedProvider(row?.providerId) || pausedProvider(row?.accountProvider)
    || pausedProvider(row?.subscriptionProvider) || pausedProvider(row?.channel)
}

// Check the original member ids before pruning a missing model. Mark all
// parents, including nested combos, without recursing through cyclic imports.
// Catalog entries can carry a provider on an opaque alias, even when the
// model id alone is not recognizable. Never match on the display name.
export function pausedRouteIds(combos, catalog = []) {
  const paused = new Set()
  const parents = new Map()
  const link = (id, members) => {
    if (!Array.isArray(members)) return
    for (const member of members) {
      if (pausedModel(member)) paused.add(member)
      if (!parents.has(member)) parents.set(member, [])
      parents.get(member).push(id)
    }
  }
  for (const entry of catalog) {
    if (pausedEntry(entry)) paused.add(entry.id)
    if (entry.channel === 'combo') link(entry.id, entry.combo)
  }
  for (const combo of combos) link(combo?.id, combo?.models)
  // Set iteration also visits parents added during the walk.
  for (const id of paused) for (const parent of parents.get(id) ?? []) paused.add(parent)
  return paused
}

export function pausedSelection(id, combos) {
  if (pausedModel(id)) return true
  if (!Array.isArray(combos) || !id?.startsWith?.('combo:')) return false
  return pausedRouteIds(combos).has(id)
}

export function migrateEacSettings(settings) {
  let changed = false
  const rename = (obj, key, convert = normalizeEacId) => {
    if (!Array.isArray(obj?.[key])) return
    const ids = obj[key].map(convert)
    if (ids.some((id, i) => id !== obj[key][i])) {
      obj[key] = [...new Set(ids)]
      changed = true
    }
  }
  const providers = settings.aggregate?.providers
  // Move the complete record once. Never combine an old key with a new URL,
  // or overwrite an explicitly configured replacement (including disabled).
  const previous = row(providers) && Object.keys(providers).find(isPreviousProvider)
  if (previous && !Object.hasOwn(providers, 'eac_models')) {
    providers.eac_models = providers[previous]
    delete providers[previous]
    changed = true
  }
  for (const field of ['models', 'discovered']) {
    rename(providers?.eac_models, field, bareId)
  }
  const endpoints = settings.aggregate?.multimodal?.endpoints
  if (row(endpoints)) for (const id of Object.keys(endpoints)) {
    const next = normalizeEacId(id)
    if (next === id) continue
    if (!Object.hasOwn(endpoints, next)) endpoints[next] = endpoints[id]
    delete endpoints[id]
    changed = true
  }
  rename(settings, 'hiddenModelIds')
  rename(settings.visibilityPolicy, 'visibleIds')
  if (Array.isArray(settings.combos)) for (const combo of settings.combos) rename(combo, 'models')
  // JsonStore schedules its atomic write only when the loaded root changes.
  return changed ? { ...settings } : settings
}
