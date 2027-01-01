/**
 * Provider registry for the aggregate lane.
 *
 * The plugin already owns three model lanes whose ids it mints itself: the
 * anonymous free lane, the EAC co-paid lane and the Kilo channel. This module
 * adds a fourth, orthogonal namespace — upstream providers a user reaches with
 * their own key, or no credential when the provider declares keyless access.
 * The data lives in `registry.json` so a provider can be added, corrected or
 * dropped in one diffable file; nothing in this module reaches the network, and
 * a record's `source` and optional `sourceUrl` identify its catalog or documentation.
 *
 * Composite ids are `provider/model`, e.g. `eac_models/eac/nemotron-3-super-120b-a12b`
 * (model ids may themselves contain slashes — `openai/gpt-oss-20b` is one model).
 * The registry's provider ids never collide with the ids the other lanes mint:
 * the free lane's ids carry no slash, and the channel lanes' `org/model` rows are
 * routed by their `channel` field before any parsing. One prefix is shared with
 * the EAC lane's rows (`openai/gpt-oss-20b` starts with the registry's `openai`
 * provider), so a caller that must be certain an id came from the aggregate lane
 * has to track that provenance itself — the parser can only reject prefixes that
 * name no provider.
 *
 * `registry.json` is read with `node:fs` rather than an import attribute: the
 * assertion keyword for JSON modules changed between the Node lines this plugin
 * supports (`assert` was replaced by `with`), and a plain parse at module load is
 * the one form every supported line accepts — the same reason `src/store.js`
 * parses JSON by hand.
 *
 * @module src/providers/index.js
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { pausedProvider } from '../eac-compat.js'
import { isDeniedChannel } from '../magpie-policy.js'

/** The three wire formats the registry can name. */
export const FORMAT_VALUES = Object.freeze(['openai-chat', 'openai-responses', 'anthropic-messages'])

/** How a provider authenticates; local endpoints may also require an API key. */
export const AUTH_KINDS = Object.freeze(['apiKey', 'none', 'oauth', 'adc'])

/**
 * Category values in the order `registry.json` sorts by (alphabetical, so a
 * regenerated file diffs only where the data changed). A picker is free to rank
 * them differently for display.
 */
export const CATEGORY_VALUES = Object.freeze(['apikey', 'free', 'free-tier', 'local', 'oauth'])

const REGISTRY_FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'registry.json')

/** Freeze the shared data so one caller cannot hand another a mutated record. */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object') return value
  for (const child of Object.values(value)) deepFreeze(child)
  return Object.freeze(value)
}

/** The parsed `registry.json` array, sorted by category then id. */
export const PROVIDERS = deepFreeze(JSON.parse(fs.readFileSync(REGISTRY_FILE, 'utf8')))

/**
 * The channels this build actually offers: the registry minus the excluded
 * account channels (WorkBuddy, Huawei Cloud). Excluding here rather than in
 * `registry.json` keeps one decision point — `src/magpie-policy.js` — so the
 * embedded engine and this directory cannot disagree, and a later registry
 * refresh cannot quietly reintroduce a channel the product does not carry.
 */
export const OFFERED_PROVIDERS = Object.freeze(PROVIDERS.filter(provider =>
  !isDeniedChannel(provider.id, `${provider.name} ${provider.notes ?? ''} ${provider.baseUrl ?? ''}`)))

/** Every offered registry id — the set `parseProviderModelId` validates prefixes against. */
export const PROVIDER_IDS = Object.freeze(new Set(OFFERED_PROVIDERS.map(provider => provider.id)))

const BY_ID = new Map(OFFERED_PROVIDERS.map(provider => [provider.id, provider]))

/**
 * Per-provider lowercase haystack for `listProviders({ search })`, built once so
 * repeated filtering in a settings page never re-walks the model lists.
 */
const SEARCH_TEXT = new Map(OFFERED_PROVIDERS.map(provider => [provider.id, [
  provider.id,
  provider.name,
  provider.website,
  provider.notes,
  provider.auth.env ?? '',
  ...provider.models.map(model => `${model.id} ${model.name}`),
].join(' ').toLowerCase()]))

const CUSTOM_ID_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/
const CUSTOM_RESERVED_IDS = new Set(['ofm_local', 'eac_models', 'eac'])
const CUSTOM_FORMATS = new Set(['openai-chat', 'openai-responses', 'anthropic-messages'])
const CUSTOM_HEADER_BLOCKLIST = new Set([
  'authorization', 'proxy-authorization', 'host', 'content-length', 'connection',
  'transfer-encoding', 'upgrade', 'cookie', 'set-cookie',
])

function customFail(message) {
  return Object.assign(new TypeError(message), { code: 'INVALID_CUSTOM_PROVIDER' })
}

/**
 * Validate a user-defined provider record. Custom providers share the registry
 * record shape so the aggregate lane, catalog picker and model-id parser can
 * treat them exactly like a registry row.
 */
export function normalizeCustomProvider(input) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) throw customFail('custom provider must be an object')
  const id = typeof input.id === 'string' ? input.id.trim().toLowerCase() : ''
  if (!CUSTOM_ID_RE.test(id) || CUSTOM_RESERVED_IDS.has(id) || PROVIDER_IDS.has(id)) throw customFail('custom provider id is invalid or reserved')
  const name = typeof input.name === 'string' ? input.name.trim() : ''
  if (name === '' || name.length > 80 || /[\0\r\n]/.test(name)) throw customFail('custom provider name must be 1 to 80 characters')
  if (!CUSTOM_FORMATS.has(input.format)) throw customFail('custom provider format must be openai-chat, openai-responses or anthropic-messages')
  const baseUrl = typeof input.baseUrl === 'string' ? input.baseUrl.trim().replace(/\/+$/, '') : ''
  if (baseUrl === '' || baseUrl.length > 512) throw customFail('custom provider baseUrl is required')
  let parsed
  try { parsed = new URL(baseUrl) } catch { throw customFail('custom provider baseUrl must be a valid URL') }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password || parsed.search || parsed.hash) {
    throw customFail('custom provider baseUrl cannot contain credentials, query or hash')
  }
  const rawModels = Array.isArray(input.models) ? input.models : []
  if (rawModels.length === 0 || rawModels.length > 300) throw customFail('custom provider needs 1 to 300 models')
  const seen = new Set()
  const models = []
  for (const raw of rawModels) {
    const entry = typeof raw === 'string' ? { id: raw } : (raw && typeof raw === 'object' ? raw : null)
    if (entry === null) throw customFail('custom provider models are invalid')
    const modelId = typeof entry.id === 'string' ? entry.id.trim() : ''
    if (modelId === '' || modelId.length > 200 || /[\0\r\n]/.test(modelId) || seen.has(modelId)) throw customFail('custom provider model ids are invalid or duplicated')
    seen.add(modelId)
    const modelName = typeof entry.name === 'string' && entry.name.trim() !== '' ? entry.name.trim().slice(0, 120) : undefined
    models.push(modelName === undefined ? { id: modelId } : { id: modelId, name: modelName })
  }
  const authKind = input.authKind ?? (input.auth && typeof input.auth === 'object' ? input.auth.kind : undefined) ?? 'apiKey'
  if (authKind !== 'apiKey' && authKind !== 'none') throw customFail('custom provider auth kind must be apiKey or none')
  const headers = {}
  if (input.headers !== undefined) {
    if (input.headers === null || typeof input.headers !== 'object' || Array.isArray(input.headers)) throw customFail('custom provider headers must be an object')
    const entries = Object.entries(input.headers)
    if (entries.length > 20) throw customFail('custom provider headers are limited to 20 entries')
    for (const [rawName, rawValue] of entries) {
      const headerName = rawName.trim().toLowerCase()
      if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(headerName) || CUSTOM_HEADER_BLOCKLIST.has(headerName)) throw customFail('custom provider header name is invalid')
      if (typeof rawValue !== 'string' || rawValue.length > 1024 || /[\0\r\n]/.test(rawValue)) throw customFail('custom provider header value is invalid')
      headers[headerName] = rawValue
    }
  }
  let modelsUrl = `${baseUrl}/models`
  if (typeof input.modelsUrl === 'string' && input.modelsUrl.trim() !== '') {
    const raw = input.modelsUrl.trim().replace(/\/+$/, '')
    let parsedModels
    try { parsedModels = new URL(raw) } catch { throw customFail('custom provider modelsUrl must be a valid URL') }
    if (!['http:', 'https:'].includes(parsedModels.protocol) || parsedModels.username || parsedModels.password || parsedModels.search || parsedModels.hash) throw customFail('custom provider modelsUrl is invalid')
    modelsUrl = raw
  }
  const notes = typeof input.notes === 'string' ? input.notes.trim().slice(0, 500) : ''
  const website = typeof input.website === 'string' ? input.website.trim().slice(0, 300) : ''
  if (isDeniedChannel(id, `${name} ${baseUrl} ${notes} ${website}`)) throw customFail('custom provider id is invalid or reserved')
  return {
    id, name, format: input.format, baseUrl,
    auth: { kind: authKind },
    models,
    headers,
    modelsUrl,
    category: 'custom',
    local: false,
    ...(notes ? { notes } : {}),
    ...(website ? { website } : {}),
  }
}

/**
 * Fill fields omitted by an edit form from the stored custom definition.
 * A plain default models URL follows baseUrl; an explicit custom URL and
 * caller-added headers survive an edit that does not mention them.
 */
export function mergeCustomProviderUpdate(input, previous) {
  if (input === null || typeof input !== 'object' || Array.isArray(input)
    || previous === null || typeof previous !== 'object' || Array.isArray(previous)) return input
  const merged = { ...input }
  if (merged.authKind === undefined && merged.auth === undefined && previous.auth?.kind !== undefined) merged.authKind = previous.auth.kind
  if (merged.headers === undefined && previous.headers !== undefined) merged.headers = previous.headers
  if (merged.website === undefined && typeof previous.website === 'string') merged.website = previous.website
  if (merged.notes === undefined && typeof previous.notes === 'string') merged.notes = previous.notes
  if (merged.modelsUrl === undefined && typeof previous.modelsUrl === 'string') {
    const previousBase = typeof previous.baseUrl === 'string' ? previous.baseUrl.trim().replace(/\/+$/, '') : ''
    const nextBase = typeof input.baseUrl === 'string' ? input.baseUrl.trim().replace(/\/+$/, '') : ''
    const previousModels = previous.modelsUrl.trim().replace(/\/+$/, '')
    if (previousModels !== `${previousBase}/models` || previousBase === nextBase) merged.modelsUrl = previous.modelsUrl
  }
  return merged
}

/** Read the user-defined providers from the settings' aggregate section. */
export function customProvidersOf(aggregate) {
  const source = aggregate?.customProviders
  if (source === null || typeof source !== 'object' || Array.isArray(source)) return []
  const rows = []
  for (const raw of Object.values(source)) {
    try { rows.push(normalizeCustomProvider(raw)) } catch { /* A malformed record contributes no provider. */ }
  }
  return rows
}

/** Masked view of a provider's key pool: never exposes the key itself. */
export function publicKeyList(value) {
  return (Array.isArray(value) ? value : []).filter(entry => entry && typeof entry === 'object').map((entry, index) => {
    const apiKey = typeof entry.apiKey === 'string' ? entry.apiKey : ''
    const weight = Number(entry.weight)
    return {
      id: typeof entry.id === 'string' && entry.id !== '' ? entry.id : `key-${index + 1}`,
      name: typeof entry.name === 'string' ? entry.name : '',
      hasKey: apiKey !== '', keyHint: apiKey ? `…${apiKey.slice(-4)}` : '',
      enabled: entry.enabled !== false,
      weight: Number.isFinite(weight) && weight >= 0 ? weight : 1,
    }
  })
}

/**
 * Validate a replacement key pool, carrying over stored secrets for entries
 * sent back without a plaintext (matched by id, then name, then position).
 */
export function normalizeKeyPool(value, previous) {
  if (!Array.isArray(value) || value.length > 50) throw customFail('key pool must be an array of at most 50 entries')
  const prior = Array.isArray(previous) ? previous.filter(entry => entry && typeof entry === 'object') : []
  const seen = new Set()
  const keys = []
  for (const [index, entry] of value.entries()) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw customFail('key entry must be an object')
    for (const name of Object.keys(entry)) if (!['id', 'name', 'apiKey', 'enabled', 'weight'].includes(name)) throw customFail('unsupported key entry field')
    const name = typeof entry.name === 'string' ? entry.name.trim() : ''
    if (name.length > 80 || /[\0\r\n]/.test(name)) throw customFail('key name is invalid')
    const priorId = typeof entry.id === 'string' && entry.id !== '' ? entry.id : ''
    const carried = priorId !== '' ? prior.find(row => row.id === priorId)
      : name !== '' ? prior.find(row => row.name === name) : prior[index]
    const id = priorId !== '' ? priorId
      : (typeof carried?.id === 'string' && carried.id !== '' && !seen.has(carried.id) ? carried.id : `key-${index + 1}`)
    if (seen.has(id)) throw customFail('duplicate key id')
    if (entry.apiKey !== undefined && typeof entry.apiKey !== 'string') throw customFail('apiKey must be a string')
    const apiKey = entry.apiKey === undefined
      ? (typeof carried?.apiKey === 'string' ? carried.apiKey.trim() : '')
      : entry.apiKey.trim()
    if (apiKey.length > 8192 || /[\0\r\n]/.test(apiKey)) throw customFail('apiKey is invalid')
    if (apiKey === '') continue
    const enabled = entry.enabled === undefined ? true : entry.enabled
    if (typeof enabled !== 'boolean') throw customFail('enabled must be a boolean')
    const weight = entry.weight === undefined ? 1 : Number(entry.weight)
    if (!Number.isFinite(weight) || weight < 0 || weight > 1000) throw customFail('weight must be between 0 and 1000')
    seen.add(id)
    keys.push({ id, ...(name !== '' ? { name } : {}), apiKey, enabled, weight })
  }
  return keys
}

function customIndex(custom) {
  if (custom === null || custom === undefined) return null
  if (custom instanceof Map) return custom
  if (Array.isArray(custom)) return new Map(custom.map(record => [record.id, record]))
  if (typeof custom === 'object') {
    const source = custom.customProviders && typeof custom.customProviders === 'object' ? custom.customProviders : custom
    return new Map(Object.values(source).map(record => [record.id, record]))
  }
  return null
}

function searchTextOf(provider) {
  const cached = SEARCH_TEXT.get(provider.id)
  if (cached !== undefined) return cached
  return [
    provider.id, provider.name, provider.website, provider.notes,
    provider.auth?.env ?? '',
    ...(provider.models ?? []).map(model => `${model.id} ${model.name ?? ''}`),
  ].join(' ').toLowerCase()
}

/** Accept either a record or an id and return the record, or null when unknown. */
function resolve(provider) {
  if (typeof provider === 'string') return BY_ID.get(provider.trim()) ?? null
  if (provider !== null && typeof provider === 'object' && typeof provider.id === 'string') {
    if (typeof provider.format === 'string' && provider.auth && typeof provider.auth === 'object') return provider
    return BY_ID.get(provider.id) ?? null
  }
  return null
}

/** One provider record by id, or null. */
export function getProvider(id, custom) {
  if (typeof id !== 'string') return null
  const key = id.trim()
  const hit = BY_ID.get(key)
  if (hit !== undefined) return hit
  return customIndex(custom)?.get(key) ?? null
}

// Provider configuration is a separate, user-managed surface. The EAC catalog
// has its own authenticated entry and never needs to expose the upstream host.
export function isUserProvider(provider) {
  return provider != null && !pausedProvider(provider.id)
}

// The offline evidence is retained for migration, never advertised as a usable catalog.
export function eacModelPreview() { return [] }

/**
 * Filter providers for a picker. Every option is optional and independent;
 * `search` matches id, name, website, notes, credential env and model ids.
 *
 * @param {{category?: string, format?: string, authKind?: string, search?: string}} [options]
 * @returns {Array<object>}
 */
export function listProviders({ category, format, authKind, search } = {}, custom) {
  const needle = typeof search === 'string' ? search.trim().toLowerCase() : ''
  const extra = customIndex(custom)
  const rows = extra === null ? OFFERED_PROVIDERS : [...OFFERED_PROVIDERS, ...extra.values()]
  return rows.filter(provider => {
    if (category !== undefined && provider.category !== category) return false
    if (format !== undefined && !providerFormats(provider).includes(format)) return false
    if (authKind !== undefined && provider.auth.kind !== authKind) return false
    if (needle === '') return true
    return searchTextOf(provider).includes(needle)
  })
}

/**
 * Compose the aggregate lane's id for one provider/model pair. Returns null when
 * the provider is unknown or the model id is empty, so a caller can never mint an
 * id that `parseProviderModelId` would refuse to read back.
 *
 * @param {string} providerId
 * @param {string} modelId
 * @returns {string|null}
 */
export function providerModelId(providerId, modelId, custom) {
  const id = typeof providerId === 'string' ? providerId.trim() : ''
  const model = typeof modelId === 'string' ? modelId.trim() : ''
  if (id === '' || model === '') return null
  const known = BY_ID.has(id) || customIndex(custom)?.has(id) === true
  if (!known) return null
  return `${id}/${model}`
}

/**
 * Read a composite id back. The prefix must name a registry provider — anything
 * else is null, which is what keeps the parser from claiming another lane's ids.
 *
 * @param {string} composite
 * @returns {{providerId: string, modelId: string}|null}
 */
export function parseProviderModelId(composite, custom) {
  if (typeof composite !== 'string') return null
  const text = composite.trim()
  const slash = text.indexOf('/')
  if (slash <= 0) return null
  const providerId = text.slice(0, slash)
  const modelId = text.slice(slash + 1).trim()
  if (modelId === '' || (!BY_ID.has(providerId) && customIndex(custom)?.has(providerId) !== true)) return null
  return { providerId, modelId }
}

/**
 * Minimal correct headers for one provider on its declared wire.
 *
 * Source-declared transport headers (the keyless OpenCode pool's
 * `x-opencode-client`, MiniMax's `anthropic-beta`) come first so the protocol
 * and credential headers below always win a collision. A key is only attached
 * for `apiKey` providers: `none` rows must not send an authorization header,
 * and `oauth`/`adc` credentials are minted by their own flow and injected by the
 * caller.
 *
 * @param {object|string} provider - a record or a provider id
 * @param {string} [apiKey]
 * @returns {Record<string, string>}
 */
export function defaultHeaders(provider, apiKey) {
  const record = resolve(provider)
  if (record === null) return {}
  const headers = {}
  for (const [name, value] of Object.entries(record.headers ?? {})) headers[name.toLowerCase()] = value
  if (record.format === 'anthropic-messages') headers['anthropic-version'] = '2023-06-01'
  headers['content-type'] = 'application/json'
  const key = typeof apiKey === 'string' ? apiKey.trim() : ''
  if (key !== '' && record.auth.kind === 'apiKey') {
    if (record.format === 'anthropic-messages') headers['x-api-key'] = key
    else headers.authorization = `Bearer ${key}`
  }
  return headers
}

/** Wire suffix per format: where a completion is posted on an OpenAI-style base. */
const CHAT_PATHS = Object.freeze({
  'openai-chat': '/chat/completions',
  'openai-responses': '/responses',
  'anthropic-messages': '/messages',
})

/** Protocols offered by the directory. The provider default stays first. */
export function providerFormats(provider) {
  return provider.responsesModels?.length ? [provider.format, 'openai-responses'] : [provider.format]
}

/** Only the bundled registry can opt a specific Chat model into Responses. */
export function modelFormat(provider, modelId) {
  return provider.format === 'openai-chat' && provider.responsesModels?.includes(modelId)
    ? 'openai-responses'
    : provider.format
}

/**
 * Full URL for a chat turn, using the configured base when supplied.
 * Azure deployments, for example, do not have a registry base.
 *
 * @param {object|string} provider - a record or a provider id
 * @param {string} [modelId] - the bare id, without the provider prefix
 * @param {string} [baseUrl] - effective base from the user's settings
 * @returns {string|null}
 */
export function chatEndpoint(provider, modelId, baseUrl) {
  const record = resolve(provider)
  if (record === null) return null
  const base = (baseUrl ?? record.baseUrl ?? '').trim().replace(/\/+$/, '')
  const suffix = CHAT_PATHS[modelFormat(record, modelId)]
  if (base === '' || suffix === undefined) return null
  return `${base}${suffix}`
}

/**
 * Full URL for the provider's model listing, or null when the sources do not
 * declare one. Only listings that were read from a source are carried: a guessed
 * URL is worse than none, because the caller can always ask the provider for
 * nothing instead of asking the wrong host.
 *
 * @param {object|string} provider - a record or a provider id
 * @returns {string|null}
 */
export function modelsEndpoint(provider) {
  const record = resolve(provider)
  if (record === null || typeof record.modelsUrl !== 'string') return null
  const url = record.modelsUrl.trim()
  return url === '' ? null : url
}
