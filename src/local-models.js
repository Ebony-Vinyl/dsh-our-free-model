import http from 'node:http'
import https from 'node:https'
import { addAbortListener } from 'node:events'
import { isIP } from 'node:net'
import { Readable } from 'node:stream'
import { CODE } from './http.js'

const defaults = {
  ollama: 'http://127.0.0.1:11434/v1',
  lmstudio: 'http://127.0.0.1:1234/v1',
  llamacpp: 'http://127.0.0.1:8080/v1',
}
const providerIds = Object.keys(defaults)
// Config-scoped, host-only Local Hub binding. JSON/structuredClone cannot carry
// connections or temporary credentials into settings or management DTOs.
const hostLocalBindings = new WeakMap()
export function attachHostLocalProvider(config, binding) {
  if (!config || typeof config !== 'object' || !binding || typeof binding.withConnection !== 'function'
    || typeof binding.credential !== 'string' || binding.credential.length < 32 || !Array.isArray(binding.catalog)) throw new TypeError('invalid host local provider')
  hostLocalBindings.set(config, binding)
  return config
}
export function hostLocalProvider(config) { return config && typeof config === 'object' ? hostLocalBindings.get(config) ?? null : null }

/** Request local stream accounting by default, retaining explicit caller options. */
export function localStreamRequest(body) {
  return { ...body, stream: body.stream ?? true,
    ...(body.stream === false ? {} : { stream_options: { include_usage: true, ...body.stream_options } }) }
}

/** llama-server may report native token counts instead of an OpenAI usage object. */
export function localUsageFrame(frame) {
  if (frame?.usage != null) return frame
  const prompt = frame?.timings?.prompt_n ?? frame?.tokens_evaluated
  const completion = frame?.timings?.predicted_n ?? frame?.tokens_predicted
  if (!Number.isSafeInteger(prompt) || prompt < 0 || !Number.isSafeInteger(completion) || completion < 0) return frame
  return { ...frame, usage: { prompt_tokens: prompt, completion_tokens: completion, total_tokens: prompt + completion } }
}

const maxModels = 300
const maxJsonBytes = 4 * 1024 * 1024
const requestMs = 3000
const probeMs = 8000
const unloadMs = 15000
const benchmarkMs = 30000

const messages = {
  invalid_request: 'Invalid local model request',
  invalid_local_address: 'Enter an HTTP(S) loopback or supported private IP address',
  model_not_found: 'Model not found in the local catalog',
  capability_disabled: 'The local provider must be enabled and managed',
  unsupported_operation: 'The runner does not support this operation for the selected model',
  busy: 'Another action is running on this provider',
  stale_configuration: 'Local provider configuration changed during the action',
  request_timeout: 'Local model action was cancelled',
  upstream_invalid_api_key: 'The runner requires authentication',
  upstream_access_denied: 'The runner denied access',
  upstream_rate_limited: 'The runner rate limited the request',
  upstream_timeout: 'The runner did not respond in time',
  upstream_unavailable: 'The runner is unavailable',
  upstream_invalid_response: 'The runner returned an invalid response',
  settings_write_failed: 'Unable to save local model settings',
  internal_error: 'Local model action failed',
}

const fault = (code, param = null) => Object.assign(new Error(messages[code]), { code, param })
const isRecord = value => value !== null && typeof value === 'object' && !Array.isArray(value)
const string = value => typeof value === 'string' && value.trim() ? value.trim() : null
const count = value => Number.isSafeInteger(value) && value >= 0 ? value : null
const flag = value => typeof value === 'boolean' ? value : null
const idOf = value => typeof value === 'string' && value === value.trim() && value.length > 0 &&
  value.length <= 300 && !/[\u0000-\u001f\u007f]/.test(value) ? value : null

function parseLocalUrl(raw) {
  const invalid = () => fault('invalid_local_address', 'baseUrl')
  if (typeof raw !== 'string' || raw.length > 2048 || /[\u0000-\u001f\u007f\\?#]/.test(raw)) throw invalid()
  const match = /^https?:\/\/(\[[a-f\d:.]+\]|[a-z\d.]+)(?::\d+)?(\/[a-z\d._~/-]*)?$/i.exec(raw.trim())
  if (!match) throw invalid()
  let url
  try { url = new URL(raw.trim()) } catch { throw invalid() }
  const host = match[1].toLowerCase()
  const path = (match[2] ?? '').replace(/\/+$/, '')
  if (path.includes('//') || /(?:^|\/)\.{1,2}(?:\/|$)/.test(path)) throw invalid()

  if (host === 'localhost') {
    url.hostname = '127.0.0.1'
  } else if (host === url.hostname && isIP(host) === 4) {
    const [a, b] = host.split('.').map(Number)
    if (!(a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168))) throw invalid()
  } else {
    const ip = url.hostname.slice(1, -1)
    if (!host.startsWith('[') || isIP(ip) !== 6 || !(ip === '::1' || /^f[cd][\da-f]{2}:/.test(ip))) throw invalid()
  }
  return url
}

/** @param {string} raw @returns {string} */
export function normalizeLocalBaseUrl(raw) {
  const url = parseLocalUrl(raw)
  const path = url.pathname.replace(/\/+$/, '')
  return url.origin + (path.endsWith('/v1') ? path : path + '/v1')
}

/** Request a numeric local target without inheriting the global fetch/HTTP proxy. */
/** @param {string} url @param {RequestInit} init @returns {Promise<Response>} */
export async function localDirectFetch(url, init) {
  const target = parseLocalUrl(url)
  const headers = Object.fromEntries(new Headers(init.headers))
  headers['accept-encoding'] = 'identity'
  const request = target.protocol === 'https:' ? https.request : http.request
  return new Promise((resolve, reject) => {
    const req = request(target, { method: init.method, headers, signal: init.signal, agent: false, rejectUnauthorized: true }, res => {
      const status = res.statusCode
      if (status >= 300 && status < 400) {
        res.destroy()
        reject(fault('upstream_invalid_response'))
        return
      }
      try {
        const noBody = init.method === 'HEAD' || status === 204 || status === 205
        if (noBody) res.resume()
        resolve(new Response(noBody ? null : Readable.toWeb(res), {
          status,
          headers: res.headersDistinct ? Object.entries(res.headersDistinct).flatMap(([name, values]) =>
            values.map(value => [name, value])) : res.headers,
        }))
      } catch {
        res.destroy()
        reject(fault('upstream_invalid_response'))
      }
    })
    req.on('error', reject)
    req.end(init.body ?? undefined)
  })
}

/** An address-bound marker opts a provider into the managed transport. */
export function managedLocalAt(providerId, setting, effectiveBase = setting?.baseUrl || defaults[providerId]) {
  if (!Object.hasOwn(defaults, providerId) || !isRecord(setting?.managedLocal)) return null
  try {
    const address = normalizeLocalBaseUrl(effectiveBase)
    const managed = setting.managedLocal
    return managed.baseUrl === address ? managed : null
  } catch {
    return null
  }
}

export function canAutoRouteLocal(model) {
  return model?.scope !== 'remote' && ['chat', 'unknown'].includes(model?.kind) && model?.capabilities?.chat !== false
}

/** Keep the default only while its confirmed model is also routable. */
export function localDefaultAfter(defaultId, providerId, setting) {
  const prefix = providerId + '/'
  if (typeof defaultId !== 'string' || !defaultId.startsWith(prefix)) return defaultId ?? null
  const bareId = defaultId.slice(prefix.length)
  const catalog = managedLocalAt(providerId, setting)?.catalog
  const manual = Array.isArray(setting?.models) ? setting.models.filter(value => string(value)) : []
  const confirmed = Array.isArray(catalog) && catalog.some(row => row?.modelId === bareId && canAutoRouteLocal(row))
  return setting?.enabled === true && confirmed && (!manual.length || manual.some(value => value.trim() === bareId))
    ? defaultId : null
}

const requestErrors = new Map([
  [401, 'upstream_invalid_api_key'], [403, 'upstream_access_denied'], [429, 'upstream_rate_limited'],
])
const errorStatus = {
  invalid_local_address: 'unsupported',
  unsupported_operation: 'unsupported',
  upstream_invalid_api_key: 'auth_required',
  upstream_access_denied: 'auth_required',
  upstream_timeout: 'timeout',
  upstream_invalid_response: 'invalid_response',
}

const fullWeekdays = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday']

function safeRetryAfter(value) {
  if (value === null) return undefined
  if (/^[0-9]+$/.test(value)) return Number.isFinite(Number(value) * 1000) ? value : undefined

  // HTTP dates are GMT, including the asctime form that omits the zone.
  // Round-trip the date to reject values that Date silently corrects.
  const date = new Date(value.endsWith(' GMT') ? value : value + ' GMT')
  if (Number.isNaN(date.getTime())) return undefined
  const canonical = date.toUTCString()
  const [weekday, day, month, year, time] = canonical.split(/[ ,]+/)
  const rfc850 = fullWeekdays[date.getUTCDay()] + ', ' + day + '-' + month + '-' + year.slice(-2) + ' ' + time + ' GMT'
  const asctime = weekday + ' ' + month + ' ' + String(Number(day)).padStart(2) + ' ' + time + ' ' + year
  return /^[0-9]{4}$/.test(year) && [canonical, rfc850, asctime].includes(value) ? value : undefined
}

function cancelIfAborted(signal) {
  if (signal?.aborted) throw fault('request_timeout')
}

async function readJson(response) {
  if (!response.body || Number(response.headers.get('content-length')) > maxJsonBytes) {
    await response.body?.cancel().catch(() => {})
    throw fault('upstream_invalid_response')
  }
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8', { fatal: true })
  let size = 0
  let raw = ''
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxJsonBytes) throw fault('upstream_invalid_response')
      raw += decoder.decode(value, { stream: true })
    }
    const payload = JSON.parse(raw + decoder.decode())
    if (!isRecord(payload)) throw fault('upstream_invalid_response')
    return payload
  } catch {
    throw fault('upstream_invalid_response')
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

function runnerRequest(fetch, baseUrl, { signal, timeout }) {
  return async (path, { body, optional = false, health = false, readBody = true } = {}) => {
    const deadline = AbortSignal.any([timeout, AbortSignal.timeout(requestMs)])
    const requestSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
    const base = path.startsWith('/v1/') ? baseUrl : baseUrl.slice(0, -3)
    try {
      requestSignal.throwIfAborted()
      const start = performance.now()
      const response = await fetch(base + (path.startsWith('/v1/') ? path.slice(3) : path), {
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? { accept: 'application/json' } :
          { accept: 'application/json', 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'manual',
        signal: requestSignal,
      })
      const latencyMs = Math.max(0, Math.round(performance.now() - start))
      const missing = response.status === 404 || response.status === 405
      const loading = health && response.status === 503
      if (!response.ok && !loading) {
        await response.body?.cancel().catch(() => {})
        if (missing && optional) return null
        const code = requestErrors.get(response.status) ?? (missing ? 'unsupported_operation' :
          response.status >= 500 ? 'upstream_unavailable' : 'upstream_invalid_response')
        const error = fault(code)
        if (code === 'upstream_rate_limited') {
          const retryAfter = safeRetryAfter(response.headers.get('retry-after'))
          if (retryAfter !== undefined) throw Object.assign(error, { retryAfter })
        }
        throw error
      }
      if (!readBody) {
        await response.body?.cancel().catch(() => {})
        return { latencyMs }
      }
      const payload = await readJson(response)
      requestSignal.throwIfAborted()
      return { payload, latencyMs, loading }
    } catch (error) {
      cancelIfAborted(signal)
      if (deadline.aborted) throw fault('upstream_timeout')
      if (Object.hasOwn(messages, error?.code)) throw error
      throw fault('upstream_unavailable')
    }
  }
}

function list(payload, key, modelId) {
  if (payload.error || !Array.isArray(payload[key])) throw fault('upstream_invalid_response')
  // Bad identities cannot be used as evidence that a specific model is absent.
  if (payload[key].some(row => !modelId(row))) throw fault('upstream_invalid_response')
  return payload[key]
}

const ollamaId = row => idOf(row?.model) ?? idOf(row?.name)
const openAiId = row => idOf(row?.id)
const lmKey = row => idOf(row?.key)
const remote = row => !!(string(row.remote_model) || string(row.remote_host) || row.source === 'remote')
const runtimeStates = new Set(['loaded', 'unloaded', 'loading', 'sleeping'])
const canUnload = new Set(['ollama-native', 'lmstudio-v1', 'llamacpp-router'])

function catalogRows(rows, getId, project) {
  const byId = new Map()
  for (const row of rows) {
    const id = getId(row)
    if (!byId.has(id)) byId.set(id, project(row, id))
    if (byId.size === maxModels) break
  }
  return [...byId.values()]
}

function runtime(state = 'unknown', { instanceIds = [], residentBytes = null, vramBytes = null } = {}) {
  return { state, instanceIds, residentBytes, vramBytes, checkedAt: null }
}

function model(modelId, fields = {}) {
  const {
    name, kind = 'unknown', scope = 'visible-only', vision = null, size, quantization, parameterLabel, parameterCount,
  } = fields
  const basename = value => value.split(/[/\\]/).filter(Boolean).at(-1)
  return {
    modelId, displayName: (basename(string(name) ?? modelId) ?? 'Model').slice(0, 300), kind, scope,
    capabilities: { chat: kind === 'unknown' ? null : kind === 'chat', vision },
    metadata: {
      sizeBytes: count(size), quantization: string(quantization)?.slice(0, 300) ?? null,
      parameterLabel: string(parameterLabel)?.slice(0, 300) ?? null,
      parameterCount: count(parameterCount),
    },
  }
}

function knownKind(type) {
  if (['llm', 'vlm', 'chat', 'completion'].includes(type)) return 'chat'
  if (['embedding', 'embeddings'].includes(type)) return 'embedding'
  if (type === 'decision') return 'decision'
  return string(type) ? 'other' : 'unknown'
}

function ollamaModel(row, modelId) {
  const capabilities = Array.isArray(row.capabilities) && row.capabilities.length &&
    row.capabilities.every(value => typeof value === 'string') ? row.capabilities : null
  const vision = capabilities ? capabilities.includes('vision') : null
  let kind = 'unknown'
  if (vision || capabilities?.includes('completion')) kind = 'chat'
  else if (capabilities?.includes('embedding')) kind = 'embedding'
  else if (capabilities) kind = 'other'
  const details = row.details
  return model(modelId, {
    kind, vision, scope: remote(row) ? 'remote' : 'installed-local',
    size: row.size, quantization: details?.quantization_level, parameterLabel: details?.parameter_size,
  })
}

function ollamaRuntime(payload, models) {
  const rows = list(payload, 'models', ollamaId)
  const loaded = new Map(rows.map(row => [ollamaId(row), row]))
  return new Map(models.map(({ modelId }) => {
    const row = loaded.get(modelId)
    return [modelId, row ? runtime('loaded', { residentBytes: count(row.size), vramBytes: count(row.size_vram) }) :
      runtime('unloaded')]
  }))
}

async function probeOllama(request, preferredId) {
  const tags = await request('/api/tags', { optional: true })
  if (!tags) return probeCompatible(request, 'openai-compat')
  const rows = list(tags.payload, 'models', ollamaId)
  const catalog = catalogRows(rows, ollamaId, ollamaModel)
  const ps = await request('/api/ps', { optional: true })
  const running = ps ? ollamaRuntime(ps.payload, catalog) : new Map()
  const candidates = catalog.filter(row => row.scope !== 'remote' && row.capabilities.vision === null)
  candidates.sort((a, b) => Number(b.modelId === preferredId) - Number(a.modelId === preferredId) ||
    Number(running.get(b.modelId)?.state === 'loaded') - Number(running.get(a.modelId)?.state === 'loaded'))
  const catalogById = new Map(catalog.map(row => [row.modelId, row]))
  const detailsById = new Map(rows.map(row => [ollamaId(row), row.details]))
  for (const row of preferredId === false ? [] : candidates.slice(0, 4)) {
    try {
      const shown = await request('/api/show', { body: { model: row.modelId }, optional: true })
      if (shown && !shown.payload.error) {
        const evidence = ollamaModel({ ...shown.payload, details: { ...detailsById.get(row.modelId), ...shown.payload.details } }, row.modelId)
        Object.assign(catalogById.get(row.modelId), {
          kind: evidence.kind, capabilities: evidence.capabilities, scope: evidence.scope,
          metadata: { ...evidence.metadata, sizeBytes: row.metadata.sizeBytes },
        })
      }
    } catch (error) {
      if (error.code === 'request_timeout' || errorStatus[error.code] === 'auth_required') throw error
      // Show is supplemental. A failed lookup leaves capability unknown.
      break
    }
  }
  return { protocol: 'ollama-native', catalog, running, latencyMs: tags.latencyMs }
}

function lmModel(row, id, native) {
  return model(id, {
    kind: knownKind(row.type), scope: remote(row) ? 'remote' : native ? 'installed-local' : 'visible-only',
    name: row.display_name, vision: flag(row.capabilities?.vision) ?? (row.type === 'vlm' ? true : null),
    size: row.size_bytes, parameterLabel: row.params_string, quantization: native ? row.quantization?.name : row.quantization,
  })
}

function lmResult(result, native) {
  const identity = native ? lmKey : openAiId
  const rows = list(result.payload, native ? 'models' : 'data', identity)
  const running = new Map()
  const instanceOwners = new Map()
  const ambiguous = new Set()
  for (const row of rows) {
    const id = identity(row)
    if (!native) {
      running.set(id, runtime(row.state === 'not-loaded' ? 'unloaded' : row.state === 'loaded' ? 'loaded' : 'unknown'))
      continue
    }
    if (running.has(id)) ambiguous.add(id)
    const ids = Array.isArray(row.loaded_instances) ? row.loaded_instances.map(instance => idOf(instance?.id)) : null
    const uniqueIds = new Set(ids)
    // A valid ID is still evidence of a claim when its row is incomplete or repeated.
    for (const instance of uniqueIds) {
      if (instance === null) continue
      if (!instanceOwners.has(instance)) instanceOwners.set(instance, new Set())
      instanceOwners.get(instance).add(id)
    }
    const complete = ids && !uniqueIds.has(null) && uniqueIds.size === ids.length
    running.set(id, complete ? runtime(ids.length ? 'loaded' : 'unloaded', { instanceIds: ids }) : runtime())
  }
  for (const owners of instanceOwners.values()) {
    if (owners.size > 1) {
      for (const id of owners) ambiguous.add(id)
    }
  }
  for (const id of ambiguous) running.set(id, runtime())
  return {
    protocol: native ? 'lmstudio-v1' : 'lmstudio-v0', latencyMs: result.latencyMs,
    catalog: catalogRows(rows, identity, (row, id) => lmModel(row, id, native)),
    running, instanceOwners,
  }
}

async function probeLmStudio(request) {
  const v1 = await request('/api/v1/models', { optional: true })
  if (v1) return lmResult(v1, true)
  const v0 = await request('/api/v0/models', { optional: true })
  return v0 ? lmResult(v0, false) : probeCompatible(request, 'openai-compat')
}

function llamaModel(row, id) {
  const modalities = row.architecture?.input_modalities
  const vision = Array.isArray(modalities) && modalities.length && modalities.every(value => typeof value === 'string')
    ? modalities.includes('image') : flag(row.multimodal)
  return model(id, {
    kind: knownKind(row.type), scope: remote(row) ? 'remote' : 'visible-only', vision, size: row.meta?.size,
    parameterCount: row.meta?.n_params, quantization: row.meta?.quantization,
  })
}

function llamaResult(result, rows) {
  return {
    protocol: 'llamacpp-router', latencyMs: result.latencyMs,
    catalog: catalogRows(rows, openAiId, llamaModel),
    running: new Map(rows.map(row => [row.id, runtime(runtimeStates.has(row.status?.value) ? row.status.value : 'unknown')])),
  }
}

async function probeLlama(request) {
  const health = await request('/health', { optional: true, health: true })
  if (health?.loading) {
    if (/^Loading model\.?$/i.test(health.payload.error?.message ?? health.payload.status ?? '')) {
      return { status: 'loading', latencyMs: health.latencyMs }
    }
    throw fault('upstream_unavailable')
  }
  if (health && health.payload.status !== 'ok') throw fault('upstream_invalid_response')
  const router = await request('/models', { optional: true })
  if (router) {
    const rows = list(router.payload, 'data', openAiId)
    if (rows.some(row => runtimeStates.has(row.status?.value))) return llamaResult(router, rows)
  }
  const compatible = await probeCompatible(request, health ? 'llamacpp-single' : 'openai-compat')
  return { ...compatible, latencyMs: health?.latencyMs ?? compatible.latencyMs }
}

async function probeCompatible(request, protocol) {
  const result = await request('/v1/models')
  const rows = list(result.payload, 'data', openAiId)
  return {
    protocol, latencyMs: result.latencyMs,
    catalog: catalogRows(rows, openAiId, protocol === 'llamacpp-single' ? llamaModel : (row, id) =>
      model(id, { kind: knownKind(row.type), scope: remote(row) ? 'remote' : 'visible-only' })),
    running: new Map(),
  }
}

const probes = { ollama: probeOllama, lmstudio: probeLmStudio, llamacpp: probeLlama }

function validate(input, allowed, optionalProvider = false) {
  if (!isRecord(input)) throw fault('invalid_request')
  if (Object.keys(input).some(key => !allowed.includes(key))) throw fault('invalid_request')
  if (input.providerId !== undefined || !optionalProvider) {
    if (typeof input.providerId !== 'string' || !Object.hasOwn(defaults, input.providerId)) {
      throw fault('invalid_request', 'providerId')
    }
  }
  for (const key of ['modelId', 'instanceId']) {
    if (Object.hasOwn(input, key) && !idOf(input[key])) throw fault('invalid_request', key)
  }
  return input
}


/**
 * @typedef {'ollama' | 'lmstudio' | 'llamacpp'} LocalProviderId
 * @typedef {{enabled?: boolean, apiKey?: string, baseUrl?: string, models?: string[],
 *   discovered?: string[], addedAt?: number, managedLocal?: object}} ProviderSetting
 * @typedef {{enabled?: boolean, providers?: Record<string, ProviderSetting>,
 *   localDefaultModelId?: string | null, multimodal?: object}} AggregateSetting
 * @param {{readAggregate: () => Readonly<AggregateSetting>,
 *   commitAggregate: (expected: Readonly<AggregateSetting>, next: AggregateSetting) => boolean,
 *   fetch?: typeof localDirectFetch, defaultBaseUrls?: Partial<Record<LocalProviderId, string>>,
 *   benchmark?: (id: string, context: {signal: AbortSignal}) =>
 *     Promise<{ttftMs: number | null, totalMs: number}>}} options
 */
export function createLocalModels({ readAggregate, commitAggregate, fetch = localDirectFetch, defaultBaseUrls = {}, benchmark }) {
  const defaultUrls = Object.fromEntries(providerIds.map(id => [id, normalizeLocalBaseUrl(defaultBaseUrls[id] ?? defaults[id])]))
  const cache = new Map()
  const locks = new Set()

  function target(aggregate, id) {
    const setting = aggregate.providers?.[id]
    const raw = setting?.baseUrl || defaultUrls[id]
    let baseUrl = ''
    try { baseUrl = normalizeLocalBaseUrl(raw) } catch { /* An address from legacy settings may need editing. */ }
    return { setting, baseUrl, managed: managedLocalAt(id, setting, baseUrl || raw) }
  }

  function cached(id, { setting, baseUrl, managed }) {
    const prior = cache.get(id)
    if (!prior || prior.baseUrl !== baseUrl) return null
    if (prior.setting === setting) return prior
    // Legacy edits to the manual roster or last probe do not change the runner.
    return managed && prior.setting?.managedLocal === managed && prior.setting.enabled === setting?.enabled ? prior : null
  }

  function view(id, aggregate) {
    const binding = target(aggregate, id)
    const { setting, baseUrl, managed } = binding
    const prior = cached(id, binding)
    const enabled = setting?.enabled === true
    const status = prior?.status ?? (baseUrl ? 'unchecked' : 'unsupported')
    const protocol = prior?.protocol ?? managed?.protocol ?? null
    const stored = Array.isArray(managed?.catalog) ? managed.catalog.filter(row => idOf(row?.modelId)) : []
    const catalog = prior?.catalog ?? stored
    const catalogAt = prior?.catalogAt ?? managed?.catalogAt ?? null
    const defaultModelId = localDefaultAfter(aggregate.localDefaultModelId, id, setting)
    const manual = Array.isArray(setting?.models) ? setting.models.map(string).filter(Boolean) : []
    const routed = new Set(Array.isArray(managed?.catalog) ?
      managed.catalog.filter(canAutoRouteLocal).map(row => row.modelId) : [])
    const models = catalog.map(row => {
      const live = prior?.running?.get(row.modelId)
      const state = live ? { ...live, instanceIds: [...live.instanceIds], checkedAt: live.state === 'unknown' ? null : prior.checkedAt } : runtime()
      const selectable = enabled && routed.has(row.modelId) && (!manual.length || manual.includes(row.modelId))
      return {
        ...row, capabilities: { ...row.capabilities }, metadata: { ...row.metadata },
        id: id + '/' + row.modelId, runtime: state,
        operations: {
          select: selectable,
          test: selectable && aggregate.enabled !== false && typeof benchmark === 'function',
          unload: enabled && !!managed && row.scope !== 'remote' && status === 'online' &&
            canUnload.has(protocol) && (state.state === 'loaded' || state.state === 'sleeping'),
        },
      }
    })
    return {
      id, enabled, managed: !!managed, baseUrl, status, protocol, models, catalogAt,
      checkedAt: prior?.checkedAt ?? null, latencyMs: prior?.latencyMs ?? null,
      stale: catalogAt !== null && status !== 'online',
      defaultModelId: defaultModelId?.startsWith(id + '/') ? defaultModelId : null,
      operations: { refresh: true, configure: true },
    }
  }

  function snapshot() {
    const aggregate = readAggregate()
    const providers = providerIds.map(id => view(id, aggregate))
    return { defaultModelId: providers.find(provider => provider.defaultModelId)?.defaultModelId ?? null, providers }
  }

  async function exclusively(ids, work) {
    if (ids.some(id => locks.has(id))) throw fault('busy', 'providerId')
    for (const id of ids) locks.add(id)
    try { return await work() } finally { for (const id of ids) locks.delete(id) }
  }

  function assertCurrent(start, id, signal) {
    cancelIfAborted(signal)
    const current = readAggregate()
    if (current.enabled !== start.enabled || current.providers?.[id] !== start.providers?.[id]) {
      throw fault('stale_configuration', 'providerId')
    }
    return current
  }

  function save(expected, next) {
    let committed
    try { committed = commitAggregate(expected, next) } catch { throw fault('settings_write_failed') }
    if (!committed) throw fault('stale_configuration', 'providerId')
  }

  function saveProvider(aggregate, id, setting) {
    const localDefaultModelId = localDefaultAfter(aggregate.localDefaultModelId, id, setting)
    save(aggregate, { ...aggregate, providers: { ...aggregate.providers, [id]: setting }, localDefaultModelId })
  }

  async function probe(id, binding, signal, preferredId) {
    cancelIfAborted(signal)
    const timeout = AbortSignal.timeout(probeMs)
    const checkedAt = () => new Date().toISOString()
    try {
      if (!binding.baseUrl) throw fault('invalid_local_address', 'baseUrl')
      const result = await probes[id](runnerRequest(fetch, binding.baseUrl, { signal, timeout }), preferredId)
      cancelIfAborted(signal)
      if (timeout.aborted) throw fault('upstream_timeout')
      return { status: 'online', ...result, code: null, checkedAt: checkedAt() }
    } catch (error) {
      cancelIfAborted(signal)
      const code = Object.hasOwn(messages, error?.code) ? error.code : 'internal_error'
      return { status: errorStatus[code] ?? 'offline', code, checkedAt: checkedAt() }
    }
  }

  async function refreshOne(start, id, signal) {
    const binding = target(start, id)
    const prior = cached(id, binding)
    const chosen = start.localDefaultModelId
    const result = await probe(id, binding, signal, chosen?.startsWith(id + '/') ? chosen.slice(id.length + 1) : null)
    const current = assertCurrent(start, id, signal)
    const catalogAt = result.catalog ? result.checkedAt : prior?.catalogAt ?? binding.managed?.catalogAt ?? null
    if (result.catalog && binding.setting?.enabled === true && binding.managed) {
      saveProvider(current, id, {
        ...binding.setting, managedLocal: { baseUrl: binding.baseUrl, protocol: result.protocol, catalogAt, catalog: result.catalog },
      })
    }
    cache.set(id, {
      ...result, catalogAt, baseUrl: binding.baseUrl, setting: readAggregate().providers?.[id],
      unloadedInstances: prior?.unloadedInstances,
      catalog: result.catalog ?? prior?.catalog,
      protocol: result.protocol ?? prior?.protocol ?? binding.managed?.protocol,
    })
  }

  function requireModel(start, id, modelId, operation) {
    const provider = view(id, start)
    if (!provider.enabled || !provider.managed) throw fault('capability_disabled', 'providerId')
    if (operation === 'test' && start.enabled === false) throw fault('capability_disabled', 'providerId')
    const row = provider.models.find(row => row.modelId === modelId)
    if (!row) throw fault('model_not_found', 'modelId')
    if (operation === 'unload') {
      if (!canUnload.has(provider.protocol) || row.scope === 'remote') throw fault('unsupported_operation', 'modelId')
    } else if (!row.operations[operation]) {
      throw fault('unsupported_operation', 'modelId')
    }
    return { row, provider }
  }

  async function readRuntime(request, provider) {
    switch (provider.protocol) {
      case 'ollama-native': {
        const result = await request('/api/ps')
        return { running: ollamaRuntime(result.payload, provider.models), latencyMs: result.latencyMs }
      }
      case 'lmstudio-v1':
        return lmResult(await request('/api/v1/models'), true)
      case 'llamacpp-router': {
        const result = await request('/models')
        return llamaResult(result, list(result.payload, 'data', openAiId))
      }
    }
  }

  function rememberRuntime(id, binding, result, error) {
    const prior = cached(id, binding)
    cache.set(id, {
      ...prior, ...binding,
      checkedAt: new Date().toISOString(), latencyMs: result?.latencyMs ?? null,
      status: error ? errorStatus[error.code] ?? 'offline' : 'online',
      running: result?.running,
    })
  }

  async function unloadModel(start, id, modelId, instanceId, signal) {
    const binding = target(start, id)
    const { provider } = requireModel(start, id, modelId, 'unload')
    const request = runnerRequest(fetch, binding.baseUrl, { signal, timeout: AbortSignal.timeout(unloadMs) })
    const lm = provider.protocol === 'lmstudio-v1'
    if (!lm && instanceId !== undefined) throw fault('invalid_request', 'instanceId')

    let before
    try {
      before = await readRuntime(request, provider)
    } catch (error) {
      assertCurrent(start, id, signal)
      rememberRuntime(id, binding, null, error)
      throw error
    }
    assertCurrent(start, id, signal)
    const live = before.running.get(modelId)
    const owners = lm && instanceId !== undefined ? before.instanceOwners.get(instanceId) : null
    if (owners && (owners.size !== 1 || !owners.has(modelId))) {
      rememberRuntime(id, binding, before)
      throw fault('invalid_request', 'instanceId')
    }
    const currentModel = before.catalog?.find(row => row.modelId === modelId)
    if (before.catalog && (!currentModel || currentModel.scope === 'remote')) {
      throw fault('unsupported_operation', 'modelId')
    }
    const result = (outcome, evidence, error) => {
      assertCurrent(start, id, signal)
      rememberRuntime(id, binding, evidence, error)
      if (outcome === 'unloaded' && lm) {
        const entry = cache.get(id)
        const history = entry.unloadedInstances ?? new Map()
        history.delete(instanceId)
        history.set(instanceId, modelId)
        if (history.size > maxModels) history.delete(history.keys().next().value)
        entry.unloadedInstances = history
      }
      return { outcome, provider: view(id, readAggregate()) }
    }
    if (live?.state === 'unloaded') return result('already_unloaded', before)
    if (live?.state !== 'loaded' && live?.state !== 'sleeping') {
      rememberRuntime(id, binding, before)
      throw fault('unsupported_operation', 'modelId')
    }
    let action
    if (lm) {
      if (instanceId === undefined && live.instanceIds.length !== 1) throw fault('invalid_request', 'instanceId')
      const instance = instanceId ?? live.instanceIds[0]
      if (!live.instanceIds.includes(instance)) {
        if (cached(id, binding)?.unloadedInstances?.get(instance) === modelId ||
            provider.models.find(row => row.modelId === modelId)?.runtime.instanceIds.includes(instance)) {
          return result('already_unloaded', before)
        }
        throw fault('invalid_request', 'instanceId')
      }
      instanceId = instance
      action = ['/api/v1/models/unload', { instance_id: instance }]
    } else if (provider.protocol === 'ollama-native') {
      action = ['/api/generate', { model: modelId, keep_alive: 0, stream: false }]
    } else {
      action = ['/models/unload', { model: modelId }]
    }

    let refused
    try {
      await request(action[0], { body: action[1], readBody: false })
    } catch (error) {
      assertCurrent(start, id, signal)
      refused = error
    }

    let after
    try {
      after = await readRuntime(request, provider)
    } catch (error) {
      if (refused && (errorStatus[refused.code] === 'auth_required' || refused.code === 'upstream_rate_limited')) {
        assertCurrent(start, id, signal)
        rememberRuntime(id, binding, null, refused)
        throw refused
      }
      return result('unconfirmed', null, error)
    }
    const confirmed = after.running.get(modelId)
    const unloaded = lm
      ? ['unloaded', 'loaded'].includes(confirmed?.state) && !after.instanceOwners.has(instanceId)
      : confirmed?.state === 'unloaded'
    if (unloaded && refused?.code !== 'upstream_rate_limited') {
      return result('unloaded', after)
    }
    if (refused && ['unsupported_operation', 'upstream_invalid_api_key', 'upstream_access_denied', 'upstream_rate_limited'].includes(refused.code)) {
      assertCurrent(start, id, signal)
      rememberRuntime(id, binding, after)
      throw refused
    }
    return result('unconfirmed', after)
  }

  return {
    snapshot,
    async refresh(input, { signal } = {}) {
      const { providerId } = validate(input, ['providerId'], true)
      const ids = providerId ? [providerId] : providerIds
      return exclusively(ids, async () => {
        const start = readAggregate()
        const outcomes = await Promise.allSettled(ids.map(id => refreshOne(start, id, signal)))
        const rejected = outcomes.find(outcome => outcome.status === 'rejected')
        if (rejected) throw rejected.reason
        return snapshot()
      })
    },
    async configure(input, { signal } = {}) {
      const { providerId: id, baseUrl: raw, enabled } = validate(input, ['providerId', 'baseUrl', 'enabled'])
      if (raw === undefined && enabled === undefined) throw fault('invalid_request')
      if (raw !== undefined && typeof raw !== 'string') throw fault('invalid_request', 'baseUrl')
      if (enabled !== undefined && typeof enabled !== 'boolean') throw fault('invalid_request', 'enabled')
      return exclusively([id], () => {
        cancelIfAborted(signal)
        const aggregate = readAggregate()
        const binding = target(aggregate, id)
        const baseUrl = raw === undefined ? binding.baseUrl : raw === '' ? defaultUrls[id] : normalizeLocalBaseUrl(raw)
        if (!baseUrl) throw fault('invalid_local_address', 'baseUrl')
        const prior = baseUrl === binding.baseUrl ? cached(id, binding) : null
        const turningOn = enabled ?? (binding.setting?.enabled === true)
        const same = baseUrl === binding.baseUrl
        const confirmed = same && prior?.status === 'online' && prior.catalog
        const managedLocal = same ? binding.managed : null
        const next = {
          ...binding.setting, baseUrl, enabled: turningOn, addedAt: binding.setting?.addedAt ?? Date.now(),
          managedLocal: {
            baseUrl,
            protocol: turningOn && confirmed ? prior.protocol : managedLocal?.protocol ?? null,
            catalogAt: turningOn && confirmed ? prior.catalogAt : managedLocal?.catalogAt ?? null,
            catalog: turningOn && confirmed ? prior.catalog : managedLocal?.catalog ?? null,
          },
        }
        if (!same) {
          delete next.discovered
          delete next.lastTest
        }
        saveProvider(aggregate, id, next)
        if (prior) cache.set(id, { ...prior, setting: readAggregate().providers?.[id] })
        else cache.delete(id)
        return snapshot()
      })
    },
    async select(input, { signal } = {}) {
      const { providerId: id, modelId } = validate(input, ['providerId', 'modelId'])
      if (!modelId) throw fault('invalid_request', 'modelId')
      return exclusively([id], () => {
        cancelIfAborted(signal)
        const aggregate = readAggregate()
        const { row } = requireModel(aggregate, id, modelId, 'select')
        if (aggregate.localDefaultModelId !== row.id) save(aggregate, { ...aggregate, localDefaultModelId: row.id })
        return snapshot()
      })
    },
    async unload(input, { signal } = {}) {
      const { providerId: id, modelId, instanceId } = validate(input, ['providerId', 'modelId', 'instanceId'])
      if (!modelId) throw fault('invalid_request', 'modelId')
      return exclusively([id], () => {
        cancelIfAborted(signal)
        return unloadModel(readAggregate(), id, modelId, instanceId, signal)
      })
    },
    async test(input, { signal } = {}) {
      const { providerId: id, modelId } = validate(input, ['providerId', 'modelId'])
      return exclusively([id], async () => {
        cancelIfAborted(signal)
        const start = readAggregate()
        const binding = target(start, id)
        let checked
        let timing
        if (modelId === undefined) {
          checked = await probe(id, binding, signal, false)
        } else {
          const { row } = requireModel(start, id, modelId, 'test')
          const deadline = AbortSignal.timeout(benchmarkMs)
          const testSignal = signal ? AbortSignal.any([signal, deadline]) : deadline
          try {
            timing = await untilAborted(testSignal, () => benchmark(row.id, { signal: testSignal }))
            testSignal.throwIfAborted()
            if (!validTime(timing?.totalMs) || (timing.ttftMs !== null &&
                (!validTime(timing.ttftMs) || timing.ttftMs > timing.totalMs))) throw fault('upstream_invalid_response')
            checked = { status: 'online', code: null }
          } catch (error) {
            cancelIfAborted(signal)
            const code = deadline.aborted ? 'upstream_timeout' : benchmarkCode(error)
            checked = { status: errorStatus[code] ?? 'offline', code }
            timing = null
          }
        }
        assertCurrent(start, id, signal)
        return {
          providerId: id, modelId: modelId ?? null, status: checked.status, code: checked.code,
          checkedAt: checked.checkedAt ?? new Date().toISOString(), latencyMs: checked.latencyMs ?? null,
          ttftMs: timing?.ttftMs ?? null, totalMs: timing?.totalMs ?? null,
        }
      })
    },
  }
}

const validTime = value => typeof value === 'number' && Number.isFinite(value) && value >= 0

async function untilAborted(signal, operate) {
  signal.throwIfAborted()
  let subscription
  const aborted = new Promise((_, reject) => {
    subscription = addAbortListener(signal, () => reject(signal.reason))
  })
  try { return await Promise.race([operate(), aborted]) }
  finally { subscription[Symbol.dispose]() }
}

function benchmarkCode(error) {
  if (Object.hasOwn(messages, error?.code)) return error.code
  const httpCode = requestErrors.get(error?.status)
  if (httpCode) return httpCode
  if (error?.status === 504 || error?.code === CODE.timeout) return 'upstream_timeout'
  if (error?.code === CODE.empty) return 'upstream_invalid_response'
  return 'upstream_unavailable'
}
