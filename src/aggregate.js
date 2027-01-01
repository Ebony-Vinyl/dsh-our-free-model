import { createHash } from 'node:crypto'
import { listingRows, mergeMetadata, menuFields } from './model-metadata.js'
﻿/**
 * Outbound wire for the aggregate lane: the user's own keys at third-party
 * providers.
 *
 * The other three lanes are fixed outlets — a pooled anonymous credential, a
 * co-paid relay, a keyless gateway — and each owns its own module. This lane is
 * the orthogonal one: the providers of `src/providers/registry.json`, each
 * reachable only with material the user pastes into the settings page. The
 * module therefore does three things and no more:
 *
 *   1. `buildAggregateCatalog` turns the settings section into catalog rows the
 *      picker and the router already understand — the shape the EAC and Kilo
 *      rows use, `channel: 'aggregate'`, one row per enabled provider/model.
 *   2. `resolveProvider` is the one place a provider's effective credential,
 *      base URL and headers are decided, so the poster and the two probes can
 *      never disagree about which host a key is sent to.
 *   3. `postAggregateStreamed` posts one turn with the discipline every other
 *      lane's poster uses — body shape sniffed before the Content-Type is
 *      believed, head replayed so no token is buffered, the shared readers
 *      owning the deadline — and, when a provider ignores `stream:true` and
 *      answers with one JSON document, synthesises the frame sequence the
 *      wire's decoder needs to see a complete turn.
 *
 * Wire shapes: the registry names a `format`, the plugin names a `wire`
 * (src/stream.js). openai-chat -> chat, openai-responses -> responses, and
 * anthropic-messages -> messages. The last mapping is the judgement worth
 * stating: Anthropic's SSE is a different event vocabulary, and the honest move
 * is not to fold it into OpenAI chunks — the plugin already has a complete
 * native consumer for it (`readStream(..., 'messages')` / `feedClaude` on the
 * response side, `buildPayload('messages', …)` on the request side, both
 * exercised by the free lane's own Messages models). Translating would
 * duplicate that shaper in reverse and lose what it carries: `system`
 * placement, interleaved text/tool_use block indices, `cache_read_input_tokens`
 * accounting, and stop reasons like `refusal` have no faithful chat equivalent.
 * An anthropic-messages row is therefore served on the messages wire end to
 * end, and the poster pushes the provider's own frames through untouched.
 *
 * Only the upstream menu controls reasoning. Output limits are independent.
 * Keys: every string that reaches a message — a classified failure, a body
 * snippet, a probe's answer — passes through `redact`, so a provider that
 * echoes the credential back (a 401 body usually does) still cannot put it in
 * front of the user, a log, or the harness's durable session log.
 *
 * @module src/aggregate.js
 */

import { pausedProvider, pausedEntry, eacUnavailable } from './eac-compat.js'
import { CODE, UpstreamError, classifyFailure, readHead, readRemainder, readSse, replayStream, sniffBody, transportCause } from './http.js'
import { egressFetch, providerProxy, proxiedFetch } from './egress.js'
import { parseRetryAfterMs } from './accounts/core/upstream-signals.js'
import { canAutoRouteLocal, localDirectFetch, managedLocalAt, hostLocalProvider, localStreamRequest, localUsageFrame } from './local-models.js'
import { chatEndpoint, customProvidersOf, defaultHeaders, getProvider, modelFormat, modelsEndpoint, providerModelId } from './providers/index.js'
import { displayModelName } from './catalog.js'
import { prepareChatReplay } from './messages.js'

/** The channel tag every aggregate row carries, the way EAC and Kilo rows do. */
export const AGGREGATE_CHANNEL = 'aggregate'

/** Maximum decoded response bytes buffered by the aggregate JSON endpoint. */
export const AGGREGATE_JSON_MAX_BYTES = 32 * 1024 * 1024

const EAC_ACCESS_TTL_MS = 20_000
const EAC_ACCESS_FAILURE_TTL_MS = 2_000
const EAC_STATUS_MAX_AGE_MS = 30_000
const EAC_STAR_REQUIRED_MESSAGE = 'Sign in to EAC and star the OFM repository on GitHub to use EAC models.'

let eacAccessReader = null
const eacAccessReaders = []
const eacAccessStates = new WeakMap()

/** Install the host-owned EAC status reader used by every EAC aggregate call. */
export function setEacAccessReader(reader) {
  if (reader !== null && typeof reader !== 'function') throw new TypeError('EAC access reader must be a function or null')
  if (reader === null) {
    eacAccessReaders.length = 0
    eacAccessReader = null
    return () => {}
  }
  if (reader === eacAccessReader) return () => {}
  const registration = { reader }
  eacAccessReaders.push(registration)
  eacAccessReader = reader
  let released = false
  return () => {
    if (released) return
    released = true
    const index = eacAccessReaders.indexOf(registration)
    if (index < 0) return
    eacAccessReaders.splice(index, 1)
    if (eacAccessReader === reader) eacAccessReader = eacAccessReaders.at(-1)?.reader ?? null
  }
}

function starRequired() {
  return new UpstreamError(EAC_STAR_REQUIRED_MESSAGE, CODE.starRequired, { status: 403, statusCode: 403 })
}

export function freshEacAuthorization(status) {
  if (!status || status.available !== true || status.mode !== 'worker'
    || status.authorized !== true || status.starred !== true || status.unverified === true
    || status.verificationFailure != null || status.regionUnavailable === true) return false
  const checkedAt = status.checkedAt
  const age = Date.now() - checkedAt
  return Number.isFinite(checkedAt) && age >= 0 && age <= EAC_STATUS_MAX_AGE_MS
}

// Project only at the boundary. A status change must neither mutate the
// catalog nor delete configured models. Listing never reuses the dispatch cache.
export function visibleModelRows(rows, status, catalog = rows) {
  rows = rows.filter(row => !pausedEntry(row))
  if (freshEacAuthorization(status)) return rows
  // The OpenAI projection drops channel metadata. Consult the source catalog
  // before returning those rows, without hiding a separate free lane for the same id.
  const gated = row => row.providerId === 'eac_models' || row.channel === 'eac'
    || row.id?.startsWith('eac_models/') || row.id?.startsWith('eac/magpie-')
    || row.id?.startsWith('eac/parakeet-')
  if (catalog === rows) return rows.filter(row => !gated(row))
  const hidden = new Set(catalog.filter(gated).map(row => row.id))
  for (const entry of catalog) if (!gated(entry)) hidden.delete(entry.id)
  return rows.filter(row => !gated(row) && !hidden.has(row.id))
}

function eacAccessState(reader) {
  let state = eacAccessStates.get(reader)
  if (!state) {
    state = { cache: null, inFlight: null }
    eacAccessStates.set(reader, state)
  }
  return state
}

async function eacAuthorized(access) {
  const reader = typeof access === 'function' ? access : eacAccessReader
  if (typeof reader !== 'function') return false
  const state = eacAccessState(reader)
  const now = Date.now()
  if (state.cache && state.cache.expiresAt > now) return state.cache.allowed
  const pending = state.inFlight ?? (state.inFlight = Promise.resolve().then(reader).then(status => {
    try {
      return {
        allowed: freshEacAuthorization(status),
        checkedAt: Number.isFinite(status?.checkedAt) ? status.checkedAt : null,
      }
    } catch { return { allowed: false, checkedAt: null } }
  }, () => ({ allowed: false, checkedAt: null })))
  const verdict = await pending
  if (state.inFlight === pending) state.inFlight = null
  const allowed = verdict.allowed === true
  const checked = Date.now()
  state.cache = {
    allowed,
    expiresAt: allowed
      ? Math.min(checked + EAC_ACCESS_TTL_MS, (Number.isFinite(verdict.checkedAt) ? verdict.checkedAt : checked - EAC_STATUS_MAX_AGE_MS - 1) + EAC_STATUS_MAX_AGE_MS)
      : checked + EAC_ACCESS_FAILURE_TTL_MS,
  }
  return allowed
}

export async function requireEacStar(providerId, access) {
  if (providerId === 'eac_models' && !(await eacAuthorized(access))) throw starRequired()
}

/** Registry `format` -> the plugin's wire vocabulary (src/stream.js). */
const WIRE_BY_FORMAT = Object.freeze({
  'openai-chat': 'chat',
  'openai-responses': 'responses',
  'anthropic-messages': 'messages',
})

const SNIFF_BYTES = 4096
const LISTING_TIMEOUT_MS = 15000
const TURN_TIMEOUT_MS = 300000
const USER_AGENT = 'dsh-our-free-model'

/** A trimmed non-empty string, or ''. */
function text(value) {
  return typeof value === 'string' && value.trim() !== '' ? value.trim() : ''
}

/** A positive finite number, or undefined — the catalog's own reading of one. */
function number(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : undefined
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The per-provider settings object, or null when the config names none. */
function settingFor(config, providerId) {
  const providers = config?.providers
  if (!isRecord(providers)) return null
  const setting = providers[providerId]
  return isRecord(setting) ? setting : null
}

/** The user-defined provider records in this config, indexed by id. */
function customMapOf(config) {
  const rows = customProvidersOf(config)
  return rows.length > 0 ? new Map(rows.map(row => [row.id, row])) : null
}

/** A base URL a request can actually be sent to. */
function hasPlaceholder(baseUrl) {
  return /\{[^}]*\}/.test(baseUrl)
}

/** The user's `baseUrl` override when present, else the registry's own, slash-trimmed. */
function effectiveBaseUrl(provider, setting) {
  const override = text(setting?.baseUrl)
  const base = override !== '' ? override : text(provider.baseUrl)
  return base.replace(/\/+$/, '')
}

// Legacy lists have no metadata scope. Re-saving the default URL or an
// empty optional field still refers to the same connection.
function staleLegacyListing(provider, before, after, keysChanged) {
  if (!Array.isArray(before.discovered) || provider.id === 'ofm_local' || managedLocalAt(provider.id, before)) return false
  const proxy = row => text(row.proxy).replace(/\/$/, '')
  return keysChanged || effectiveBaseUrl(provider, before) !== effectiveBaseUrl(provider, after) ||
    text(before.apiKey) !== text(after.apiKey) || proxy(before) !== proxy(after)
}

/** Drop stale probe results from a provider settings draft before saving it. */
export function invalidateProviderResults(provider, previous, next) {
  const keysChanged = JSON.stringify(previous.keys ?? null) !== JSON.stringify(next.keys ?? null)
  if (!keysChanged && next.proxy === previous.proxy && next.baseUrl === previous.baseUrl && next.apiKey === previous.apiKey) return
  delete next.lastTest
  if (next.modelMetadata || staleLegacyListing(provider, previous, next, keysChanged)) {
    delete next.modelMetadata
    delete next.discovered
  }
}

/**
 * The provider's model listing URL, moved by a `baseUrl` override when — and
 * only when — the declared listing actually lives under the registry base.
 * Three providers (cohere, deepinfra, ollama_cloud) publish their listing on
 * another path; rewriting a URL that never pointed at the override would invent
 * one, and a guessed listing URL is worse than none.
 */
function effectiveModelsUrl(provider, setting) {
  const declared = modelsEndpoint(provider)
  if (declared === null) return null
  const override = text(setting?.baseUrl).replace(/\/+$/, '')
  const registryBase = text(provider.baseUrl).replace(/\/+$/, '')
  if (override === '' || registryBase === '' || !declared.startsWith(registryBase)) return declared
  return `${override}${declared.slice(registryBase.length)}`
}

/**
 * Can this provider's row exist at all? A key is required exactly where the
 * registry declares one is: keyless and local providers are complete without
 * it, and the two credential flows the registry names but this lane cannot
 * drive — oauth and adc, whose tokens are minted by their own sign-in — are
 * never usable here, key pasted or not (`defaultHeaders` would not even send
 * it, so the row would be a guaranteed 401).
 */
function authUsable(provider, setting) {
  if (provider.auth.kind === 'oauth' || provider.auth.kind === 'adc') return false
  if (provider.auth.kind === 'apiKey') return enabledKeys(setting).length > 0 || text(setting?.apiKey) !== ''
  return true
}

/** The usable entries of a provider's multi-key list, in configured order. */
function enabledKeys(setting) {
  const keys = Array.isArray(setting?.keys) ? setting.keys : []
  return keys.filter(entry => isRecord(entry) && entry.enabled !== false && text(entry.apiKey) !== '')
}

// Weighted round-robin state for a provider's key pool. A fresh process starts
// at the first key; every call advances the same smooth schedule.
const keyRotation = new Map()

/**
 * Pick the API key for one request. With no key pool the legacy single
 * `apiKey` stays authoritative; otherwise the enabled keys share requests by
 * weight, interleaved smoothly rather than in blocks.
 */
export function pickAggregateKey(providerId, setting) {
  const keys = enabledKeys(setting)
  if (keys.length === 0) return text(setting?.apiKey)
  if (keys.length === 1) return text(keys[0].apiKey)
  const weights = keys.map(entry => {
    const weight = Number(entry.weight)
    return Number.isFinite(weight) && weight >= 0 ? weight : 1
  })
  const total = weights.reduce((sum, weight) => sum + weight, 0)
  if (total <= 0) return text(keys[0].apiKey)
  const names = keys.map((entry, index) => text(entry.id) || text(entry.name) || `#${index}`)
  const previous = keyRotation.get(providerId) ?? new Map()
  const current = keys.map((entry, index) => (previous.get(names[index]) ?? 0) + weights[index])
  let best = 0
  for (let index = 1; index < current.length; index += 1) if (current[index] > current[best]) best = index
  current[best] -= total
  keyRotation.set(providerId, new Map(names.map((name, index) => [name, current[index]])))
  return text(keys[best].apiKey)
}

/** The ids a provider should be served with, and where that list came from. */
function modelIdsFor(provider, setting, managed, custom) {
  const verified = provider.id === 'eac_models' ? new Set(provider.models.map(model => model.id)) : null
  const select = (ids, source) => {
    if (verified === null) return { ids, source }
    const filtered = ids.filter(id => verified.has(id))
    return filtered.length > 0 ? { ids: filtered, source } : { ids: [...verified], source: 'static' }
  }
  const override = stringList(setting?.models)
  if (override.length > 0) return select(override, 'static')
  if (Array.isArray(managed?.catalog)) {
    const ids = stringList(managed.catalog.filter(canAutoRouteLocal).map(row => row.modelId)).slice(0, 300)
    return select(ids, 'discovered')
  }
  // `discovered` is the optional cache a listing round writes back (see
  // `fetchProviderModels`): rows built from it are the only ones marked
  // 'discovered', so a picker can tell a live roster from a configured one.
  const snapshot = currentMetadata(provider.id, setting, custom)
  if (snapshot) return select(snapshot.rows.map(row => row.id), 'discovered')
  const discovered = setting?.modelMetadata ? [] : stringList(setting?.discovered)
  if (discovered.length > 0) return select(discovered, 'discovered')
  return { ids: provider.models.map(model => model.id), source: 'static' }
}

/** A de-duplicated list of non-empty trimmed strings from an untrusted array. */
function stringList(value) {
  if (!Array.isArray(value)) return []
  const seen = new Set()
  const ids = []
  for (const raw of value) {
    const id = text(raw)
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    ids.push(id)
  }
  return ids
}

function entryOf(provider, modelId, source, managed, evidence, meta = {}, custom) {
  const row = provider.models.find(model => model.id === modelId) ?? null
  const format = modelFormat(provider, modelId)
  const reportedVision = evidence?.capabilities?.vision
  const listedModalities = Array.isArray(meta.inputModalities) ? meta.inputModalities : undefined
  // A scope-bound listing from an ordinary user-key provider is capability
  // evidence for that exact model. Keep C10/managed-local and EAC checks on
  // their existing trusted evidence path; a remote listing must not elevate
  // those protected routes.
  const userKeyListing = provider.auth.kind === 'apiKey' && provider.id !== 'eac_models' && managed === null
    ? listedModalities : undefined
  const { id, inputModalities, ...menu } = menuFields({ ...meta, reasoning: meta.reasoning ?? row?.reasoning })
  const fields = userKeyListing ? { ...menu, inputModalities: userKeyListing } : menu
  const contextWindow = meta.contextWindow ?? number(row?.contextWindow)
  const label = text(evidence?.displayName) || text(row?.name) || displayModelName(modelId)
  const listedVision = userKeyListing?.includes('image')
  const visionEvidence = listedVision ?? (typeof reportedVision === 'boolean' ? reportedVision :
    typeof row?.vision === 'boolean' ? row.vision : null)
  return {
    id: providerModelId(provider.id, modelId, custom),
    name: provider.id === 'eac_models' ? label.replace(/^eac\//, '') : `${provider.name} ${label}`,
    channel: AGGREGATE_CHANNEL,
    providerId: provider.id,
    modelId,
    format,
    visionEvidence,
    c10Local: managed !== null && evidence?.scope !== 'remote',
    kind: text(row?.kind) || text(evidence?.kind) || 'chat',
    ...fields,
    vision: listedVision ?? (row?.vision === true || reportedVision === true),
    reasoning: meta.reasoning ?? row?.reasoning,
    contextWindow,
    maxOutput: meta.maxOutput ?? number(row?.maxOutput),
    wire: WIRE_BY_FORMAT[format],
    source,
    canDisableThinking: fields.efforts.includes('none'),
    regionSensitive: false,
  }
}

/**
 * Build catalog entries for every enabled provider/model in the user's config.
 *
 * @param {object} config - the plugin settings' `aggregate` section:
 *   { enabled: boolean, providers: { [providerId]: { enabled, apiKey, baseUrl?, models?: string[], discovered?: string[], addedAt? } } }
 * @returns {Array<object>} entries shaped like other lanes' rows, plus:
 *   { id: 'provider/model', name, channel:'aggregate', providerId, modelId, format, vision, reasoning, contextWindow, maxOutput, wire: 'chat'|'messages'|'responses', source: 'static'|'discovered' }
 */
export function buildAggregateCatalog(config) {
  // The section's own switch: a lane the user turned off contributes no rows at
  // all, whatever the per-provider flags say.
  if (config?.enabled === false) return []
  const providers = config?.providers
  const binding = hostLocalProvider(config)
  const custom = customMapOf(config)
  if (!isRecord(providers) && !binding) return []
  const entries = []
  if (binding) {
    const provider = getProvider('ofm_local')
    for (const row of binding.catalog.filter(canAutoRouteLocal).slice(0, 300)) entries.push(entryOf(provider, row.modelId, 'discovered', binding, row, undefined, custom))
  }
  for (const [key, setting] of Object.entries(providers ?? {})) {
    if (pausedProvider(key)) continue
    if (key === 'ofm_local') continue // A persisted config can never forge this provider.
    if (!isRecord(setting) || setting.enabled !== true) continue
    const provider = getProvider(key, custom)
    if (provider === null) continue
    if (!authUsable(provider, setting)) continue
    // A row whose endpoint cannot be composed is a picker entry that can never
    // answer; the registry's placeholder hosts and Azure-without-a-deployment
    // stay out until the user supplies a real base URL.
    const baseUrl = effectiveBaseUrl(provider, setting)
    if (!baseUrl || hasPlaceholder(baseUrl)) continue
    const managed = managedLocalAt(provider.id, setting, baseUrl)
    const evidence = new Map(Array.isArray(managed?.catalog) ? managed.catalog.filter(isRecord).map(row => [row.modelId, row]) : [])
    const { ids, source } = modelIdsFor(provider, setting, managed, custom)
    const metadata = new Map(currentMetadata(key, setting, custom)?.rows.map(row => [row.id, row]))
    for (const modelId of ids) entries.push(entryOf(provider, modelId, source, managed, evidence.get(modelId), metadata.get(modelId), custom))
  }
  return entries
}

/** Is this catalog entry an aggregate-lane row? */
export function isAggregateEntry(entry) {
  return entry?.channel === AGGREGATE_CHANNEL
}

/**
 * Resolve one provider's effective settings.
 *
 * Throws an `UpstreamError` whose code is outside the retryable set — the
 * aggregate lane's `LANE_LOCKED` shape: an unknown id, a switched-off provider,
 * an unusable credential flow or a missing key are states the user fixes in the
 * settings page, not transport faults to retry.
 *
 * @param {object} config - the plugin settings' `aggregate` section
 * @param {string} providerId - a registry provider id
 * @param {string} [modelId] - the bare model id for a routed turn
 * @returns {{providerId:string, provider:object, apiKey:string, baseUrl:string, format:string, wire:string, chatUrl:string, modelsUrl:string|null, headers:Record<string,string>, managedLocal:boolean, proxy:URL|null}}
 */
export function resolveProvider(config, providerId, modelId) {
  const id = text(providerId)
  if (pausedProvider(id)) throw eacUnavailable()
  const provider = id === '' ? null : getProvider(id, customMapOf(config))
  if (provider === null) {
    throw new UpstreamError(`the aggregate lane has no provider "${id === '' ? String(providerId ?? '') : id}"`, CODE.client)
  }
  if (id === 'ofm_local') {
    const binding = hostLocalProvider(config)
    if (!binding || config?.enabled === false) throw new UpstreamError('OFM Local is not ready', CODE.client)
    return { providerId: id, provider, apiKey: binding.credential, format: 'openai-chat', wire: 'chat', managedLocal: true, hostLocal: true, proxy: null }
  }
  const setting = settingFor(config, provider.id)
  if (setting?.enabled === false) {
    throw new UpstreamError(`"${provider.name}" is switched off in the aggregate settings`, CODE.client)
  }
  if (provider.auth.kind === 'oauth' || provider.auth.kind === 'adc') {
    throw new UpstreamError(`"${provider.name}" signs in with ${provider.auth.kind}, not with an API key, so the aggregate lane does not serve it`, CODE.credential)
  }
  const apiKey = pickAggregateKey(provider.id, setting)
  if (provider.auth.kind === 'apiKey' && apiKey === '') {
    throw new UpstreamError(`"${provider.name}" needs an API key: paste one in the aggregate settings (the provider issues them at ${provider.auth.url ?? 'its website'})`, CODE.credential)
  }
  const base = effectiveBaseUrl(provider, setting)
  const managed = managedLocalAt(provider.id, setting, base)
  const baseUrl = managed?.baseUrl ?? base
  if (baseUrl === '') {
    throw new UpstreamError(`"${provider.name}" has no base URL of its own — set one in the aggregate settings`, CODE.client)
  }
  if (hasPlaceholder(baseUrl)) {
    throw new UpstreamError(`"${provider.name}"'s base URL still carries a registry placeholder — set the real URL in the aggregate settings`, CODE.client)
  }
  const format = modelFormat(provider, modelId)
  const chatUrl = managed ? baseUrl + '/chat/completions' : chatEndpoint(provider, modelId, baseUrl)
  if (chatUrl === null) {
    throw new UpstreamError(`"${provider.name}" has no usable ${format} endpoint`, CODE.client)
  }
  // The provider's own declared headers first, credential last: a provider that
  // ships a `user-agent` (kimchi) or an `anthropic-beta` (minimax-cn) keeps it.
  const headers = defaultHeaders(provider, apiKey)
  if (headers['user-agent'] === undefined) headers['user-agent'] = USER_AGENT
  return {
    providerId: provider.id,
    provider,
    apiKey,
    baseUrl,
    format,
    wire: WIRE_BY_FORMAT[format],
    chatUrl,
    modelsUrl: managed ? baseUrl + '/models' : effectiveModelsUrl(provider, setting),
    managedLocal: !!managed,
    headers,
    proxy: managed ? null : providerProxy(setting?.proxy),
  }
}

/**
 * Remove a credential from anything that may reach a message.
 *
 * Providers echo credentials back — a 401 body routinely repeats the rejected
 * key — and this text is folded into failure messages the harness writes to its
 * durable session log. The comparison is a plain substring search because the
 * secret is known verbatim; there is nothing to normalise.
 */
function redact(value, apiKey) {
  let source = String(value ?? '')
  const key = text(apiKey)
  if (key === '') return source
  // Two spellings, because the text may already be JSON-encoded when it is
  // redacted: a key containing a quote or a backslash appears escaped there and
  // a raw-substring search would walk past it.
  const escaped = JSON.stringify(key).slice(1, -1)
  for (const needle of escaped === key ? [key] : [key, escaped]) {
    if (source.includes(needle)) source = source.split(needle).join('[redacted]')
  }
  return source
}

function decodeEscapedForScan(text) {
  return text.replace(/\\u([0-9a-fA-F]{4})|\\(["\\/bfnrt])/g, (_, hex, simple) => hex
    ? String.fromCharCode(parseInt(hex, 16))
    : ({ '"': '"', '\\': '\\', '/': '/', b: '\b', f: '\f', n: '\n', r: '\r', t: '\t' })[simple])
}

/** Redact decoded JSON string tokens with one forward scan. Unlike a regex,
 * this remains linear on malformed strings; non-string tokens stay untouched. */
export function redactJsonText(value, apiKey) {
  const key = text(apiKey)
  const source = String(value ?? '')
  if (key === '') return source
  const chunks = []
  let index = 0
  let changed = false
  while (index < source.length) {
    const quote = source.indexOf('"', index)
    if (quote < 0) { chunks.push(source.slice(index)); break }
    chunks.push(source.slice(index, quote))
    let end = quote + 1
    let escaped = false
    let closed = false
    while (end < source.length) {
      const code = source.charCodeAt(end)
      end += 1
      if (escaped) { escaped = false; continue }
      if (code === 92) { escaped = true; continue }
      if (code === 34) { closed = true; break }
    }
    if (!closed) return decodeEscapedForScan(source.slice(quote)).includes(key)
      ? null
      : (changed ? chunks.join('') + source.slice(quote) : source)
    const token = source.slice(quote, end)
    let decoded
    try { decoded = JSON.parse(token) } catch { return null }
    if (decoded.includes(key)) {
      chunks.push(JSON.stringify(decoded.split(key).join('[redacted]')))
      changed = true
    } else chunks.push(token)
    index = end
  }
  return changed ? chunks.join('') : source
}

const streamTailSize = key => Math.max(0, key.length - 1)

/** Redact a decoded string while retaining only the overlap that may join a
 * credential split across two SSE deltas. The returned value never contains a
 * complete key; the tail is deliberately kept for the next frame. */
function redactAcross(value, tail, key) {
  if (key === '') return value
  const combined = tail + value
  let result = ''
  let last = 0
  let index = combined.indexOf(key)
  while (index !== -1) {
    const end = index + key.length
    const startInValue = index - tail.length
    const endInValue = end - tail.length
    if (endInValue > 0) {
      result += value.slice(last, Math.max(last, startInValue)) + '[redacted]'
      last = Math.max(last, Math.min(value.length, endInValue))
    }
    index = combined.indexOf(key, end)
  }
  return result + value.slice(last)
}

function rememberStreamTail(tail, value, key) {
  const size = streamTailSize(key)
  return size === 0 ? '' : (tail + value).slice(-size)
}

/** Apply the same boundary-aware redaction to one SSE payload. JSON frames are
 * parsed only to inspect their strings; unchanged frames keep their original
 * bytes so the wire's decoder sees exactly what the provider sent. */
function redactSseFrame(raw, secret, state) {
  const key = text(secret)
  if (key === '') return raw
  let payload
  try { payload = JSON.parse(raw) } catch {
    const plain = redact(raw, key)
    if (decodeEscapedForScan(raw).includes(key)) return '[redacted]'
    state.tail = rememberStreamTail(state.tail, plain, key)
    return plain
  }
  let changed = false
  const walk = value => {
    if (typeof value === 'string') {
      const next = redactAcross(value, state.tail, key)
      state.tail = rememberStreamTail(state.tail, next, key)
      if (next !== value) changed = true
      return next
    }
    if (Array.isArray(value)) return value.map(walk)
    if (value !== null && typeof value === 'object') {
      const next = {}
      for (const [name, child] of Object.entries(value)) {
        next[name] = walk(child)
      }
      return next
    }
    return value
  }
  const next = walk(payload)
  return changed ? JSON.stringify(next) : raw
}

function scrubDiagnostic(value, secret) {
  if (typeof value === 'string') {
    const safe = redactJsonText(value, secret)
    return safe === null ? '[redacted]' : redact(safe, secret)
  }
  if (Array.isArray(value)) return value.map(item => scrubDiagnostic(item, secret))
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([name, item]) => [name, scrubDiagnostic(item, secret)]))
  }
  return value
}

async function readStreamChunk(reader, signal, timeoutMs) {
  if (signal?.aborted) throw new UpstreamError('request aborted', CODE.aborted)
  let timer, onAbort
  const pending = reader.read()
  const halted = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new UpstreamError('upstream stream idle past its deadline', CODE.timeout)), timeoutMs)
    timer.unref?.()
    onAbort = () => {
      void reader.cancel().catch(() => {})
      reject(new UpstreamError('request aborted', CODE.aborted))
    }
    signal?.addEventListener('abort', onAbort, { once: true })
  })
  try {
    return await Promise.race([pending, halted])
  } catch (error) {
    await reader.cancel().catch(() => {})
    pending.catch(() => {})
    throw error
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onAbort)
  }
}

function requireAggregateEnabled(config) {
  if (config?.enabled === false) throw new UpstreamError('the aggregate lane is switched off', CODE.client)
}

function requireVerifiedModel(providerId, modelId) {
  if (providerId === 'eac_models' && !getProvider(providerId).models.some(model => model.id === modelId)) {
    throw new UpstreamError('the EAC model is not verified', CODE.client, { status: 400 })
  }
}

/** Bound both successful and failed bodies, including chunked/decompressed responses. */
export async function readAggregateJson(response) {
  const tooLarge = () => new UpstreamError('aggregate JSON response exceeded the size limit', CODE.server, { status: 502 })
  if (Number(response.headers.get('content-length')) > AGGREGATE_JSON_MAX_BYTES) {
    await response.body?.cancel().catch(() => {})
    throw tooLarge()
  }
  if (response.body === null) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let bytes = 0
  let result = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      if (done) break
      bytes += value.byteLength
      if (bytes > AGGREGATE_JSON_MAX_BYTES) throw tooLarge()
      result += decoder.decode(value, { stream: true })
    }
    return result + decoder.decode()
  } catch (error) {
    await reader.cancel().catch(() => {})
    throw error
  } finally {
    reader.releaseLock()
  }
}

function safeJsonHeaders(response, secret) {
  const headers = new Headers()
  for (const name of ['content-type', 'x-request-id']) {
    const value = response.headers.get(name)
    if (value !== null) headers.set(name, redact(value, secret))
  }
  return headers
}

/**
 * Classify an upstream refusal, with the credential scrubbed out of whatever
 * the provider's body said about it.
 *
 * The body is redacted before it is truncated: slicing first could cut a key in
 * half and leave the front of it in the snippet.
 */
function classifyUpstream(status, bodyText, retryAfterMs, apiKey) {
  const safe = redactJsonText(bodyText, apiKey)
  let payload
  if (safe === null) payload = { error: { message: 'upstream response could not be safely redacted' } }
  else try { payload = JSON.parse(safe) } catch { payload = { error: { message: redact(safe, apiKey).slice(0, 300) || `HTTP ${status}` } } }
  const failure = classifyFailure(status, payload, retryAfterMs)
  // The classifier copies the envelope's own strings onto the error (`message`,
  // and the machine-readable `type`), so both are scrubbed: a hostile or merely
  // clumsy provider could echo the credential in either.
  for (const field of ['message', 'type']) {
    if (typeof failure[field] === 'string') failure[field] = redact(failure[field], apiKey)
  }
  return failure
}

/** `Retry-After` (seconds or HTTP-date) -> positive milliseconds, the conversion every poster applies. */
function retryAfterMs(response) {
  const delay = parseRetryAfterMs(response.headers.get('retry-after'))
  return delay !== undefined && delay > 0 ? Math.trunc(delay) : undefined
}

// Select one transport for every operation on this provider. A failed
// explicit proxy must never replay a model request over another transport.
function providerFetch(resolved) {
  if (resolved.managedLocal) return localDirectFetch
  if (resolved.proxy) return (url, init) => proxiedFetch(url, init, resolved.proxy)
  return egressFetch
}

function listingResponse(resolved, signal) {
  return providerFetch(resolved)(resolved.modelsUrl, {
    headers: { ...resolved.headers, accept: 'application/json' }, redirect: 'error', signal,
  })
}

// A 2xx error envelope can still carry partial rows. Some valid listings use error: null.
function isListingError(payload) {
  return Boolean(payload?.error) || payload?.type === 'error'
}

// Snapshot data persists with settings. Failed requests and in-flight work
// stay process-local. Never use a raw credential or endpoint as a cache key.
// The standalone host binds its own configuration lifetimes to the core.
// Other callers keep sharing by connection scope alone.
export const bindProviderLifetime = Symbol('bindProviderLifetime')
const discoveryState = () => ({ pending: new Map(), failures: new Map() })
const sharedDiscovery = discoveryState()
const byLifetime = new WeakMap()

function discoveryFor(lifetime) {
  if (!lifetime) return sharedDiscovery
  if (!byLifetime.has(lifetime)) byLifetime.set(lifetime, discoveryState())
  return byLifetime.get(lifetime)
}

const scopeFor = (id, setting, custom) => {
  const provider = getProvider(id, custom) ?? {}
  return createHash('sha256').update(JSON.stringify([
    id, effectiveBaseUrl(provider, setting), provider.modelsUrl, provider.auth?.kind,
    setting?.apiKey, setting?.accountId, setting?.proxy,
    Array.isArray(setting?.keys)
      ? setting.keys.map(entry => [
        text(entry?.id), text(entry?.name), text(entry?.apiKey), entry?.enabled !== false,
        Number.isFinite(Number(entry?.weight)) ? Number(entry.weight) : 1,
      ])
      : null,
  ])).digest('hex')
}

export function currentMetadata(id, setting, custom) {
  const snapshot = setting?.modelMetadata
  return snapshot && snapshot.scope === scopeFor(id, setting, custom) && Array.isArray(snapshot.rows) ? snapshot : undefined
}

export async function discoverModels(config, providerId, { signal, timeoutMs = LISTING_TIMEOUT_MS, force = false, lifetime } = {}) {
  if (pausedProvider(text(providerId))) throw eacUnavailable()
  let resolved
  try { resolved = resolveProvider(config, providerId) } catch { return null }
  if (!resolved.modelsUrl || signal?.aborted) return null
  const setting = config.providers?.[providerId]
  const custom = customMapOf(config)
  const scope = scopeFor(providerId, setting, custom)
  const prior = currentMetadata(providerId, setting, custom)
  if (!force && prior && Date.now() - prior.fetchedAt < 300000) return prior
  const { pending, failures } = discoveryFor(lifetime)
  const failure = failures.get(scope)
  if (failure?.until > Date.now()) return null
  if (pending.has(scope)) return pending.get(scope)
  const run = async () => {
    const deadline = AbortSignal.timeout(timeoutMs)
    const cancel = signal ? AbortSignal.any([signal, deadline]) : deadline
    for (const source of ['codex', 'plain']) {
      const url = new URL(resolved.modelsUrl)
      if (source === 'codex') url.searchParams.set('format', 'codex')
      const headers = { ...resolved.headers, accept: 'application/json' }
      if (prior?.source === source && typeof prior.etag === 'string' && prior.etag) headers['if-none-match'] = prior.etag
      const response = await providerFetch(resolved)(url.href, { headers, signal: cancel, redirect: 'error' })
      if (!response.ok) {
        await response.body?.cancel().catch(() => {})
        if (response.status === 304 && headers['if-none-match']) return { ...prior, fetchedAt: Date.now() }
        if (source === 'codex' && [400,404,405,406,422,501].includes(response.status)) continue
        return null
      }
      const safe = redactJsonText(await readAggregateJson(response), resolved.apiKey)
      if (safe === null) return null
      let payload
      try { payload = JSON.parse(safe) } catch { continue }
      if (isListingError(payload)) continue
      const rows = listingRows(payload)
      const parsed = rows && mergeMetadata(rows.slice(0, 300), prior?.rows)
      if (!parsed) continue
      const tag = response.headers.get('etag')
      const etag = tag && tag.length <= 512 && (!resolved.apiKey || !tag.includes(resolved.apiKey)) ? tag : undefined
      return { scope, source, etag, fetchedAt: Date.now(), rows: parsed }
    }
    return null
  }
  const task = run().catch(() => null).then(result => {
    if (result) failures.delete(scope)
    else if (!signal?.aborted) {
      const delay = Math.min(900000, (failure?.delay ?? 30000) * 2)
      if (failures.size >= 256) failures.delete(failures.keys().next().value)
      failures.set(scope, { delay, until: Date.now() + delay })
    }
    return result
  }).finally(() => pending.delete(scope))
  pending.set(scope, task)
  return task
}

export async function fetchProviderModels(config, providerId, options) {
  const snapshot = await discoverModels(config, providerId, { ...options, force: true })
  return snapshot?.rows.map(row => row.id) ?? null
}
/**
 * Verify a key with a cheap non-generating call: the provider's model listing.
 * Never throws — the settings page shows the answer, and a probe that throws is
 * a probe the page has to guard.
 *
 * A provider that declares no listing (Anthropic, OpenAI, …) cannot be verified
 * without spending a generation, and this lane does not spend the user's money
 * behind their back: the answer says so instead of guessing at a URL.
 *
 * @returns {Promise<{ok:boolean, status:number, message:string, modelCount?:number}>}
 */
export async function testProvider(config, providerId, { signal, timeoutMs = LISTING_TIMEOUT_MS } = {}) {
  if (pausedProvider(text(providerId))) throw eacUnavailable()
  let resolved
  try {
    resolved = resolveProvider(config, providerId)
  } catch (error) {
    return { ok: false, status: 0, message: String(error?.message ?? error) }
  }
  if (resolved.modelsUrl === null) {
    return {
      ok: false,
      status: 0,
      message: `"${resolved.provider.name}" declares no model listing, so its key cannot be verified without spending a generation`,
    }
  }
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  let callerAborted = false
  const onCallerAbort = () => { callerAborted = true; controller.abort() }
  signal?.addEventListener('abort', onCallerAbort, { once: true })
  try {
    const response = await listingResponse(resolved, controller.signal)
    const body = await readAggregateJson(response).catch(() => '')
    if (!response.ok) {
      const failure = classifyUpstream(response.status, body, retryAfterMs(response), resolved.apiKey)
      return { ok: false, status: response.status, message: failure.message }
    }
    const safe = redactJsonText(body, resolved.apiKey)
    let payload
    try { payload = safe === null ? null : JSON.parse(safe) } catch { payload = null }
    if (isListingError(payload)) {
      return { ok: false, status: response.status, message: `the listing answered HTTP ${response.status} with an error` }
    }
    const ids = modelIdsFrom(payload)
    if (ids === null) {
      return { ok: false, status: response.status, message: `the listing answered HTTP ${response.status} but its shape was not recognised` }
    }
    return { ok: true, status: response.status, message: `the key is accepted; ${ids.length} model(s) listed`, modelCount: ids.length }
  } catch (error) {
    if (callerAborted || signal?.aborted === true) return { ok: false, status: 0, message: 'request aborted' }
    if (error?.name === 'AbortError') return { ok: false, status: 0, message: `the provider did not answer within ${timeoutMs}ms` }
    return { ok: false, status: 0, message: redact(`the provider could not be reached: ${error?.message ?? error}${transportCause(error)}`, resolved.apiKey) }
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener?.('abort', onCallerAbort)
  }
}

/**
 * Read a model-listing document into ids, or null when the shape is not a
 * listing at all.
 *
 * Tolerant on purpose: the registry's endpoints speak several dialects — the
 * OpenAI `{data:[{id}]}`, Cohere's `{models:[{name}]}`, Ollama's
 * `{models:[{name}]}`, DeepInfra's `[{model_name}]` — and a row's id is the
 * first of those fields it actually carries.
 */
function modelIdsFrom(payload) {
  const rows = listingRows(payload)
  return rows ? mergeMetadata(rows)?.map(row => row.id) ?? null : null
}

/**
 * @param {object} options
 * @param {object} options.config
 * @param {string} options.providerId
 * @param {string} [options.modelId]
 * @param {string} options.path - endpoint appended to the resolved provider base URL
 * @param {object|string} options.body
 * @param {AbortSignal} [options.signal]
 * @param {number} [options.timeoutMs]
 * @returns {Promise<{status:number, headers:Headers, text:string}>}
 */
export async function postAggregateJson({ config, providerId, modelId, path, body, signal, timeoutMs = TURN_TIMEOUT_MS, access }) {
  if (pausedProvider(text(providerId))) throw eacUnavailable()
  requireAggregateEnabled(config)
  providerId = text(providerId)
  const endpoint = text(path)
  if (!endpoint.startsWith('/') || endpoint.startsWith('//') || /[\\?#\s]/.test(endpoint)) {
    throw new UpstreamError('aggregate request path must be a relative endpoint', CODE.client)
  }
  let outbound = body
  if (typeof outbound === 'string') {
    try { outbound = JSON.parse(outbound) }
    catch { throw new UpstreamError('aggregate request body is not valid JSON', CODE.client) }
  }
  if (!isRecord(outbound)) throw new UpstreamError('aggregate request body must be a JSON object', CODE.client)
  const model = text(modelId) || (providerId === 'eac_models' ? text(outbound.model) : '')
  requireVerifiedModel(providerId, model)
  await requireEacStar(providerId, access)
  const resolved = resolveProvider(config, providerId)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), timeoutMs)
  timer.unref?.()
  const onCallerAbort = () => controller.abort()
  signal?.addEventListener('abort', onCallerAbort, { once: true })
  if (signal?.aborted) controller.abort()
  const post = async (baseUrl, headers, secret, fetch, upstreamModel = model) => {
    try {
      const response = await fetch(baseUrl.replace(/\/+$/, '') + endpoint, {
        method: 'POST',
        headers: { ...headers, accept: 'application/json', 'content-type': 'application/json' },
        body: JSON.stringify({ ...outbound, ...(upstreamModel === '' ? {} : { model: upstreamModel }) }),
        redirect: 'error',
        signal: controller.signal,
      })
      const responseText = await readAggregateJson(response)
      if (!response.ok) throw classifyUpstream(response.status, responseText, retryAfterMs(response), secret)
      const safeText = redactJsonText(responseText, secret)
      if (safeText === null) throw new UpstreamError('aggregate response could not be safely redacted', CODE.server, { status: 502 })
      try { JSON.parse(safeText) } catch { throw new UpstreamError('aggregate response was not valid JSON', CODE.server, { status: 502 }) }
      return { status: response.status, headers: safeJsonHeaders(response, secret), text: safeText }
    } catch (error) {
      if (signal?.aborted) throw new UpstreamError('request aborted', CODE.aborted)
      if (controller.signal.aborted) throw new UpstreamError('aggregate JSON request timed out', CODE.timeout)
      if (error instanceof UpstreamError) throw error
      throw new UpstreamError(redact(`model request failed: ${error?.message ?? error}${transportCause(error)}`, secret), CODE.transport)
    }
  }
  try {
    if (resolved.hostLocal) {
      const binding = hostLocalProvider(config)
      if (!binding.catalog.some(row => row.modelId === model)) throw new UpstreamError('OFM Local model is not ready', CODE.client)
      try {
        return await binding.withConnection(model, connection => post(connection.baseUrl, connection.headers,
          connection.secret ?? binding.credential, localDirectFetch, connection.modelId ?? model), { signal: controller.signal })
      } catch (error) {
        if (error instanceof UpstreamError) throw error
        throw new UpstreamError(signal?.aborted ? 'OFM Local request cancelled' : controller.signal.aborted ? 'OFM Local request timed out' : 'OFM Local request failed',
          signal?.aborted ? CODE.aborted : controller.signal.aborted ? CODE.timeout : CODE.transport)
      }
    }
    return await post(resolved.baseUrl, resolved.headers, resolved.apiKey, providerFetch(resolved))
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', onCallerAbort)
  }
}

/**
 * POST one streaming completion to the provider and push raw SSE `data:`
 * payloads to `onData`.
 *
 * Catalog ids include the provider namespace; the provider only accepts its
 * own bare model id. When modelId is supplied it overrides body.model for
 * object and serialized JSON bodies alike. Routed bodies get `stream:true`;
 * a serialized body without modelId is posted as given. The response's shape,
 * not its Content-Type, decides how it is read, and the caller's signal is
 * the only deadline owner besides the shared readers' idle budget.
 *
 * A JSON answer to a streamed request is normalised into the frame sequence
 * the row's wire decodes: chat chunks for `chat`, Anthropic events for
 * `messages`, Responses events for `responses`.
 *
 * @param {object} options
 * @param {object} options.config - the plugin settings' `aggregate` section
 * @param {string} options.providerId - registry provider id
 * @param {string} [options.modelId] - the bare outbound model id and label for synthesised frames
 * @param {object|string} options.body - the request body the caller built for this wire
 * @param {object[]} [options.history] - harness history for the last tool follow-up only
 * @param {string} [options.session] - the stable upstream session id for this conversation; rides `x-session-id` so a provider that keeps per-session state cannot merge concurrent conversations
 * @param {AbortSignal} [options.signal]
 * @param {(payload: string) => void} options.onData - one `data:` payload, in order
 * @param {number} [options.timeoutMs] - idle budget handed to the shared readers
 * @returns {Promise<{status:number, replayState?:object}>}
 */
export async function postAggregateStreamed({ config, providerId, modelId, body, history, session, signal, onData, timeoutMs = TURN_TIMEOUT_MS, access }) {
  if (pausedProvider(text(providerId))) throw eacUnavailable()
  requireAggregateEnabled(config)
  providerId = text(providerId)
  let model = text(modelId)
  let outbound = body
  if (typeof outbound === 'string' && (model !== '' || providerId === 'eac_models')) {
    try { outbound = JSON.parse(outbound) }
    catch { throw new UpstreamError('aggregate request body is not valid JSON', CODE.client) }
    if (!isRecord(outbound)) throw new UpstreamError('aggregate request body must be a JSON object', CODE.client)
  }
  if (providerId === 'eac_models' && model === '') model = text(outbound?.model)
  requireVerifiedModel(providerId, model)
  await requireEacStar(providerId, access)
  if (providerId === 'ofm_local') {
    const binding = hostLocalProvider(config)
    if (!binding || !binding.catalog.some(row => row.modelId === modelId && canAutoRouteLocal(row))) throw new UpstreamError('OFM Local model is not ready', CODE.client)
    return binding.withConnection(modelId, async connection => {
      let outbound = body
      if (typeof outbound === 'string') { try { outbound = JSON.parse(outbound) } catch { throw new UpstreamError('invalid Local Hub request', CODE.client) } }
      return postCompatibleStreamed({
        url: connection.baseUrl + '/chat/completions', headers: connection.headers,
        body: JSON.stringify(localStreamRequest({ ...outbound, model: connection.modelId ?? modelId, stream: true })),
        model: modelId, wire: 'chat', signal, onData: raw => {
          let frame
          try { frame = JSON.parse(raw) } catch { onData(raw); return }
          const normalized = localUsageFrame(frame)
          onData(normalized === frame ? raw : JSON.stringify(normalized))
        }, timeoutMs, secret: connection.secret ?? binding.credential,
        label: 'OFM Local', fetch: localDirectFetch,
      })
    }, { signal }).catch(error => {
      if (signal?.aborted) throw new UpstreamError('OFM Local request cancelled', CODE.aborted)
      if (error instanceof UpstreamError && error.code === CODE.timeout) throw new UpstreamError('OFM Local request timed out', CODE.timeout)
      throw new UpstreamError('OFM Local request failed', CODE.transport)
    })
  }
  const resolved = resolveProvider(config, providerId, model)
  const prepared = prepareChatReplay(outbound, history, resolved.wire, resolved.chatUrl)
  const bodyText = typeof outbound === 'string' ? outbound
    : JSON.stringify({ ...prepared.body, ...(model === '' ? {} : { model }), stream: true })
  const result = await postCompatibleStreamed({
    url: resolved.chatUrl,
    headers: {
      ...resolved.headers,
      // The provider's gateway either ignores this or uses it to keep this
      // conversation's state separate from concurrent ones on the same key —
      // the free lane's session dimension, without its fingerprint family.
      ...(text(session) === '' ? {} : { 'x-session-id': text(session) }),
    },
    body: bodyText,
    model,
    wire: resolved.wire,
    signal,
    onData,
    timeoutMs,
    secret: resolved.apiKey,
    label: resolved.provider.name,
    fetch: providerFetch(resolved),
  })
  return prepared.replayState ? { ...result, replayState: prepared.replayState } : result
}

/**
 * POST one streaming completion to a resolved endpoint and push raw SSE `data:`
 * payloads to `onData`.
 *
 * The lane-neutral core `postAggregateStreamed` shares with the extension
 * channels: the URL, headers, body and wire are already decided by the caller
 * (the aggregate resolver, or an extension's `prepareChat`); this layer owns
 * the transport discipline — body-shape sniffing, head replay, the idle
 * deadline, the JSON-answer fold into the row's wire's frame sequence — and
 * the credential scrubbing (`secret`) on every refusal message.
 *
 * @param {object} options
 * @param {string} options.url - absolute endpoint
 * @param {Record<string, string>} options.headers - complete header set
 * @param {string} options.body - serialized request body (`stream: true` included)
 * @param {string} [options.model] - the bare outbound model id, labelling synthesised frames
 * @param {'chat'|'messages'|'responses'} [options.wire='chat']
 * @param {AbortSignal} [options.signal]
 * @param {(payload: string) => void} options.onData
 * @param {number} [options.timeoutMs]
 * @param {string} [options.secret] - the credential scrubbed from refusal text
 * @param {string} [options.label] - the lane name in error messages
 * @param {typeof egressFetch} [options.fetch] - transport selected by the lane resolver
 */
export async function postCompatibleStreamed({ url, headers, body, model = '', wire = 'chat', signal, onData, timeoutMs = TURN_TIMEOUT_MS, secret = '', label = 'the provider', fetch = egressFetch }) {
  let response
  try {
    const init = {
      method: 'POST',
      headers: {
        ...headers,
        accept: 'text/event-stream',
      },
      body,
      redirect: 'error',
      signal,
    }
    response = await fetch(url, init)
  } catch (error) {
    if (signal?.aborted === true || error?.name === 'AbortError') throw new UpstreamError('request aborted', CODE.aborted)
    const detail = `model request to ${label} failed: ${error?.message ?? error}${transportCause(error)}`
    throw new UpstreamError(redact(detail, secret), CODE.transport)
  }

  const setRetry = retryAfterMs(response)
  if (!response.ok) {
    const refusal = await readAggregateJson(response).catch(() => '')
    throw classifyUpstream(response.status, refusal, setRetry, secret)
  }
  if (response.body === null) throw new UpstreamError('model stream returned no body', CODE.empty)

  const head = await readHead(response.body, SNIFF_BYTES, { signal, timeoutMs })
  const shape = sniffBody(head.text)
  if (shape === 'empty') throw new UpstreamError('model stream returned no body', CODE.empty)
  if (shape === 'sse') {
    const state = { tail: '' }
    const safeOnData = raw => {
      try {
        onData(redactSseFrame(raw, secret, state))
      } catch (error) {
        throw error
      }
    }
    try {
      await readSse(replayStream(head), safeOnData, signal, timeoutMs)
    } catch (error) {
      if (error instanceof UpstreamError) {
        error.message = scrubDiagnostic(error.message, secret)
        if (typeof error.type === 'string') error.type = scrubDiagnostic(error.type, secret)
        if (error.details !== undefined) error.details = scrubDiagnostic(error.details, secret)
      }
      throw error
    }
    return { status: response.status, streamed: true }
  }

  // A provider that answered a stream request with one JSON document. Fold the
  // whole answer in, then emit the frame sequence its wire's decoder expects.
  let rawText = head.text
  let rawBytes = head.chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0)
  if (rawBytes > AGGREGATE_JSON_MAX_BYTES) {
    await head.reader.cancel().catch(() => {})
    throw new UpstreamError('unexpected non-stream response exceeded the size limit', CODE.server, { status: 502 })
  }
  if (!head.done) {
    try {
      while (true) {
        const row = await readStreamChunk(head.reader, signal, timeoutMs)
        if (row.done) break
        if (row.value !== undefined) {
          rawBytes += row.value.byteLength
          if (rawBytes > AGGREGATE_JSON_MAX_BYTES) throw new UpstreamError('unexpected non-stream response exceeded the size limit', CODE.server, { status: 502 })
          rawText += head.decoder.decode(row.value, { stream: true })
        }
      }
    } catch (error) {
      await head.reader.cancel().catch(() => {})
      if (error instanceof UpstreamError) throw error
      throw classifyStreamFailure(error, signal)
    }
  }
  const tail = head.decoder.decode()
  rawText += tail
  if (rawBytes > AGGREGATE_JSON_MAX_BYTES) throw new UpstreamError('unexpected non-stream response exceeded the size limit', CODE.server, { status: 502 })
  const safeText = redactJsonText(rawText, secret)
  if (safeText === null) throw new UpstreamError('unexpected non-stream response could not be safely redacted', CODE.server, { status: response.status })
  let payload
  try {
    payload = JSON.parse(safeText)
  } catch {
    // A 200 body that is not JSON is a hop speaking for the provider. Markup is
    // a front proxy (a WAF page, a CDN error), and replaying the identical body
    // draws it again — so it is not retryable SERVER.
    if (/^\s*<(!doctype|html[\s>])/i.test(rawText)) {
      throw new UpstreamError(
        `the provider's front proxy answered HTTP ${response.status} with an HTML error page`,
        CODE.client, { status: response.status })
    }
    throw new UpstreamError(`unexpected non-stream response: ${redact(safeText, secret).slice(0, 200)}`, CODE.server, { status: response.status })
  }
  if (payload?.error != null || payload?.type === 'error') {
    throw classifyUpstream(response.status, rawText, setRetry, secret)
  }
  for (const frame of synthesisedFrames(wire, payload, model)) onData(frame)
  return { status: response.status, streamed: false }
}

/**
 * The frames one JSON answer turns into, in the vocabulary of the row's wire.
 *
 * Each wire gets a terminal frame, always: a decoder that sees no terminal
 * event reads a finished turn as a stream the provider cut, which the harness
 * answers with a retry.
 */
function synthesisedFrames(wire, payload, model) {
  if (wire === 'messages') return anthropicFrames(payload, model)
  if (wire === 'responses') return responsesFrames(payload, model)
  return chatFrames(payload, model)
}

/** One `chat.completion.chunk` per field the chat decoder reads. */
function chatFrames(payload, model) {
  const choice = payload?.choices?.[0] ?? {}
  const message = choice.message ?? {}
  const frames = []
  const head = { id: text(payload?.id) || 'aggregate', object: 'chat.completion.chunk', created: number(payload?.created) ?? Math.floor(Date.now() / 1000), model }
  const reasoning = typeof message.reasoning_content === 'string' ? message.reasoning_content
    : typeof message.reasoning === 'string' ? message.reasoning : ''
  if (reasoning !== '') {
    frames.push(JSON.stringify({ ...head, choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: reasoning }, finish_reason: null }] }))
  }
  const content = typeof message.content === 'string' ? message.content
    // The same block-list rule `src/messages.js` uses when it reads text out
    // of a content array: each text-bearing part keeps its own line. Joining
    // with '' welded two blocks into "line oneline two", which is then the
    // answer the caller sees with no way to recover the boundary.
    : Array.isArray(message.content) ? message.content
      .map(part => (typeof part?.text === 'string' ? part.text : ''))
      .filter(part => part !== '').join('\n') : ''
  const refusal = typeof message.refusal === 'string' ? message.refusal : ''
  if (content !== '' && content !== refusal) {
    frames.push(JSON.stringify({ ...head, choices: [{ index: 0, delta: { role: 'assistant', content }, finish_reason: null }] }))
  }
  if (refusal !== '') {
    frames.push(JSON.stringify({ ...head, choices: [{ index: 0, delta: { role: 'assistant', refusal }, finish_reason: null }] }))
  }
  let index = 0
  for (const call of Array.isArray(message.tool_calls) ? message.tool_calls : []) {
    frames.push(JSON.stringify({
      ...head,
      choices: [{
        index: 0,
        delta: {
          tool_calls: [{
            index,
            id: text(call?.id) || `call_${index}`,
            type: 'function',
            function: { name: text(call?.function?.name), arguments: typeof call?.function?.arguments === 'string' ? call.function.arguments : '' },
          }],
        },
        finish_reason: null,
      }],
    }))
    index += 1
  }
  frames.push(JSON.stringify({
    ...head,
    choices: [{ index: 0, delta: {}, finish_reason: text(choice.finish_reason) || 'stop' }],
    ...payload?.usage === undefined ? {} : { usage: payload.usage },
  }))
  return frames
}

/** One Anthropic event sequence per block, plus the terminal pair. */
function anthropicFrames(payload, model) {
  const usage = isRecord(payload?.usage) ? payload.usage : undefined
  const frames = [JSON.stringify({
    type: 'message_start',
    message: {
      id: text(payload?.id) || 'aggregate',
      type: 'message',
      role: 'assistant',
      model,
      ...usage === undefined ? {} : { usage },
    },
  })]
  const blocks = Array.isArray(payload?.content) ? payload.content : []
  blocks.forEach((block, index) => {
    const type = text(block?.type)
    if (type === 'tool_use') {
      frames.push(JSON.stringify({ type: 'content_block_start', index, content_block: { type: 'tool_use', id: text(block?.id) || `toolu_${index}`, name: text(block?.name) } }))
      frames.push(JSON.stringify({ type: 'content_block_delta', index, delta: { type: 'input_json_delta', partial_json: JSON.stringify(block?.input ?? {}) } }))
    } else if (type === 'thinking' || type === 'redacted_thinking') {
      frames.push(JSON.stringify({ type: 'content_block_start', index, content_block: { type } }))
      const thinking = typeof block?.thinking === 'string' ? block.thinking : ''
      if (thinking !== '') frames.push(JSON.stringify({ type: 'content_block_delta', index, delta: { type: 'thinking_delta', thinking } }))
    } else {
      frames.push(JSON.stringify({ type: 'content_block_start', index, content_block: { type: type === '' ? 'text' : type } }))
      const value = typeof block?.text === 'string' ? block.text : ''
      if (value !== '') frames.push(JSON.stringify({ type: 'content_block_delta', index, delta: { type: 'text_delta', text: value } }))
    }
    frames.push(JSON.stringify({ type: 'content_block_stop', index }))
  })
  frames.push(JSON.stringify({
    type: 'message_delta',
    delta: { stop_reason: text(payload?.stop_reason) || 'end_turn', stop_sequence: payload?.stop_sequence ?? null },
    ...usage === undefined ? {} : { usage: { output_tokens: number(usage.output_tokens) ?? 0 } },
  }))
  frames.push(JSON.stringify({ type: 'message_stop' }))
  return frames
}

/** One Responses event sequence per output item, then the terminal frame. */
function responsesFrames(payload, model) {
  const frames = []
  const output = Array.isArray(payload?.output) ? payload.output : []
  output.forEach((item, outputIndex) => {
    const type = text(item?.type)
    if (type === 'reasoning') {
      const summary = Array.isArray(item?.summary) ? item.summary : []
      const delta = summary.map(part => (typeof part?.text === 'string' ? part.text : '')).join('')
      if (delta !== '') frames.push(JSON.stringify({ type: 'response.reasoning_summary_text.delta', item_id: text(item?.id), output_index: outputIndex, delta }))
      return
    }
    if (type === 'message') {
      const content = Array.isArray(item?.content) ? item.content : []
      const refusalTexts = new Set(content
        .filter(part => part?.type === 'refusal' && typeof part.refusal === 'string' && part.refusal !== '')
        .map(part => part.refusal))
      const emittedRefusals = new Set()
      const emitRefusal = delta => {
        if (delta === '' || emittedRefusals.has(delta)) return
        emittedRefusals.add(delta)
        frames.push(JSON.stringify({ type: 'response.refusal.delta', item_id: text(item?.id), output_index: outputIndex, delta }))
      }
      for (const part of content) {
        if (part?.type === 'refusal') {
          emitRefusal(typeof part.refusal === 'string' ? part.refusal : '')
          continue
        }
        const delta = typeof part?.text === 'string' ? part.text : ''
        if (delta === '') continue
        if (refusalTexts.has(delta)) emitRefusal(delta)
        else frames.push(JSON.stringify({ type: 'response.output_text.delta', item_id: text(item?.id), output_index: outputIndex, delta }))
      }
      return
    }
    if (type === 'function_call') {
      frames.push(JSON.stringify({ type: 'response.output_item.added', output_index: outputIndex, item }))
      frames.push(JSON.stringify({
        type: 'response.function_call_arguments.delta',
        item_id: text(item?.id),
        output_index: outputIndex,
        delta: typeof item?.arguments === 'string' ? item.arguments : '',
      }))
    }
  })
  frames.push(JSON.stringify({ type: 'response.completed', response: { ...payload, model: text(payload?.model) || model } }))
  return frames
}
