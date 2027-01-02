/**
 * The provider adapter.
 *
 * It satisfies the harness adapter contract structurally — `registerAdapter`
 * validates by calling the methods, not by an `instanceof` test — which is what
 * lets this plugin mount on more than one kernel line without importing a
 * version-pinned adapter base class.
 *
 * Two routes are published from one adapter instance, because the harness groups
 * the model picker strictly by provider route and offers no other grouping
 * field: `our-free-model` carries what this egress can use right now, and
 * `our-free-model-region` carries what the gateway refuses on this egress. A
 * group with no models is dropped from the picker by the client, so a user whose
 * VPN unlocks the region-gated models sees one group, and a user without sees
 * the second group labelled as such.
 *
 * @module src/adapter.js
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { applyFingerprint, baseModelId, endpointFor, mintRequestId, sessionForConversation, wireFor } from './upstream.js'
import { toChatMessages, toClaudeMessages, toResponseInput, toToolDefs, repairToolPairing, toolReplayMetadata } from './messages.js'
import { CODE, UpstreamError, postStreamed } from './http.js'
import { postSealedStreamed } from './eac.js'
import { pausedSelection, EAC_PAUSED } from './eac-compat.js'
import { postKiloStreamed } from './kilo.js'
import net from 'node:net'
import { c10Fault } from './forward.js'
import { postAggregateStreamed, postCompatibleStreamed, isAggregateEntry, resolveProvider, visibleModelRows } from './aggregate.js'
import { finishReason, readStream, sanitizeUsage, windowTokens } from './stream.js'
import { DEFAULT_LEVEL, MIN_BUDGET, budgetFor, defaultEffortFor, effortPatchFor, effortsFor, hasDeclaredEffortMenu, resolveLevel } from './effort.js'
import { createChannel } from './channel.js'
import { recoveryPolicy, canRecover, canRecoverSilentStop, recoveryMessages, continuationMessages, checkpointFits, addUsage, createBlockTracker } from './recovery.js'
import { isEacEntry, isKiloEntry, isExtensionEntry } from './catalog.js'
import { isComboEntry, comboChain } from './combos.js'
import { applyTokenSavers, saverConfig } from './token-saver.js'
import { classifyFailure, describeVerdict, shouldAdvance } from './route/classify.js'
import { isSubscriptionEntry, subscriptionChunks } from './subscription-adapter.js'
import { isModelTestFailureCleanup } from './model-test.js'

/**
 * How long a combo candidate may stay silent before the chain counts the try as
 * failed.
 *
 * `runCombo` commits to a candidate only once an answer-bearing chunk arrives,
 * and a candidate whose upstream accepts the request and then sends nothing —
 * keepalive comments only, no deltas — never settles `iterator.next()`. With no
 * deadline that single await blocks the whole chain, so the fallback that exists
 * for exactly this case never reaches its next link. Availability probes do not
 * cover the shape either: the gateway answers 200, so the probe reads it as up.
 *
 * Only the pre-commit window is bounded. Once an answer delta has been handed
 * over the answer belongs to the caller and the original unbounded await stays,
 * so a slow-but-alive model is never cut off mid-stream — a reasoning model that
 * thinks for a minute while streaming its thoughts keeps resetting the clock.
 */
const CHAIN_SILENCE_MS = 25_000

/** Recognize request images, including tool-result content and compatible API blocks. */
function* requestImages(content) {
  if (Array.isArray(content)) {
    for (const part of content) yield* requestImages(part)
  } else if (content !== null && typeof content === 'object' && content.offloaded !== true) {
    if (content.type === 'image' || content.type === 'image_url' || content.type === 'input_image'
      || content.image_url !== undefined) yield content
    else yield* requestImages(content.content)
  }
}

function hasRequestImage(content) {
  return !requestImages(content).next().done
}

/** Distinguishes "the watchdog fired" from a row the iterator really produced. */
const SILENT_CANDIDATE = Symbol('ofm-silent-candidate')

/**
 * Await one iterator step, giving up when the candidate stays silent for `ms`.
 * A timeout is reported as an advanceable end-of-try, so `runCombo` walks on
 * exactly as it would after a classified failure.
 */
async function nextOrSilence(iterator, ms) {
  let timer
  try {
    const silence = new Promise(resolve => { timer = setTimeout(() => resolve(SILENT_CANDIDATE), ms) })
    const row = await Promise.race([iterator.next(), silence])
    if (row !== SILENT_CANDIDATE) return row
    // Best effort: a pending next() cannot be interrupted, but the generator's
    // own finally blocks abort its transport once it settles.
    try { iterator.return?.(undefined) } catch {}
    return { done: true, value: { advance: true, verdict: null } }
  } finally {
    clearTimeout(timer)
  }
}

export const C10_CLOUD_VISION = 'eac_models/minimaxai/minimax-m3.1-flash'
const C10_MAX_IMAGE_BYTES = 131072

function c10Target(entry) {
  return isAggregateEntry(entry) && (entry.id === C10_CLOUD_VISION || entry.c10Local === true)
}

export function c10VisionFor(entry, aggregate) {
  if (!c10Target(entry)) return null
  if (entry.visionEvidence !== true) return entry.visionEvidence ?? null
  try {
    const target = resolveProvider(aggregate, entry.providerId)
    return entry.c10Local === true && target.managedLocal
  } catch {
    return false
  }
}

function isC10LocalVision(entry, aggregate) {
  return entry.c10Local === true && c10VisionFor(entry, aggregate) === true
}

// null keeps the legacy capability rules for groups outside C10.
export function c10ComboVisionFor(entry, snapshot) {
  if (!isComboEntry(entry)) return null
  const leaves = comboChain(entry, snapshot.catalog, { peek: true })
  if (!leaves.some(c10Target)) return null
  return leaves.every(row => isC10LocalVision(row, snapshot.settings?.aggregate))
}

function c10ImageAllowed(value, allowHttps) {
  if (typeof value !== 'string') return false
  if (value.startsWith('data:')) {
    if (value.length > 23 + 4 * Math.ceil(C10_MAX_IMAGE_BYTES / 3)) return false
    const match = /^data:image\/(png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(value)
    if (!match || match[2].length % 4 !== 0) return false
    const bytes = Buffer.from(match[2], 'base64')
    if (bytes.length > C10_MAX_IMAGE_BYTES || bytes.toString('base64') !== match[2]) return false
    return match[1] === 'png' ? bytes.subarray(0, 8).toString('hex') === '89504e470d0a1a0a'
      : bytes.subarray(0, 3).toString('hex') === 'ffd8ff'
  }
  const authority = /^https:\/\/([^/?#]+)/i.exec(value)?.[1]
  if (!allowHttps || !authority || authority.includes('@') || /[\s\x00-\x1f\x7f\\]/u.test(value)) return false
  try {
    const url = new URL(value)
    const host = url.hostname.replace(/\.$/, '')
    return !url.username && !url.password && !net.isIP(host) && !host.startsWith('[') && host.includes('.')
      && !/\.(?:localhost|local|localdomain|internal|lan|home|corp|test|invalid|onion|arpa|example)$/.test(host)
  } catch {
    return false
  }
}

export function assertC10Vision(entry, snapshot, messages, { resolveHostImages = false } = {}) {
  const images = (Array.isArray(messages) ? messages : []).flatMap(message =>
    Array.from(requestImages(message), part => ({ role: message.role, part })))
  if (images.length === 0) return false
  const combo = isComboEntry(entry)
  if (combo) {
    const vision = c10ComboVisionFor(entry, snapshot)
    if (vision === null) return false
    if (!vision) throw c10Fault('cloud_vision_selection_required', 'model')
  } else {
    if (!c10Target(entry)) return false
    if (c10VisionFor(entry, snapshot.settings?.aggregate) !== true) throw c10Fault('unsupported_vision', 'model')
  }
  if (images.length !== 1) throw c10Fault('unsupported_vision', 'messages')
  const { role, part } = images[0]
  // Native tool-result images are projected into a follow-up user message for Chat.
  if (role !== 'user' && (role !== 'tool' || part.type !== 'image')) throw c10Fault('unsupported_vision', 'messages')
  const detail = part.type === 'image' ? part.detail : part.image_url?.detail
  if (detail !== undefined && !['auto', 'low', 'high'].includes(detail)) throw c10Fault('invalid_request', 'detail')
  // Native host references get their URL from the message projector. The
  // finished payload is checked again before dispatch, including dropped images.
  const attachmentId = part.attachment?.attachmentId
  if (resolveHostImages && part.type === 'image' && part.forwardImage !== true
    && typeof attachmentId === 'string' && attachmentId.trim() !== '') {
    const mediaType = part.attachment.mediaType
    if (mediaType !== undefined && mediaType !== 'image/png' && mediaType !== 'image/jpeg') {
      throw c10Fault('unsupported_vision', 'image_url')
    }
    return true
  }
  const value = part.type === 'image' ? part.attachment?.url : part.image_url?.url ?? part.image_url
  if (!c10ImageAllowed(value, !combo && entry.id === C10_CLOUD_VISION)) throw c10Fault('unsupported_vision', 'image_url')
  return true
}

export const ROUTE_MAIN = 'our-free-model'
export const ROUTE_REGION = 'our-free-model-region'

// Only the currently maintained account providers may cross this bridge. In
// particular, a third-party registration must not revive removed channels.
export const ACCOUNT_CHANNEL_PROVIDERS = Object.freeze([
  'lobsterai', 'qoder', 'qodercn', 'trae', 'cline', 'loomy', 'raccoon', 'minimax', 'minimaxintl', 'zcode', 'gemini',
])
const RENEWABLE_ACCOUNT_PROVIDERS = new Set(['lobsterai', 'qoder', 'qodercn', 'trae', 'minimax', 'minimaxintl', 'gemini'])

export function accountChannelAuthState(accounts = []) {
  const publicAccounts = accounts.filter(account => typeof account?.id === 'string' && typeof account.provider === 'string').map(account => ({
    id: account.id, provider: account.provider, enabled: account.enabled !== false,
    needsReauth: RENEWABLE_ACCOUNT_PROVIDERS.has(account.provider) && account.refreshable === false,
  }))
  const needsReauth = new Set()
  for (const provider of RENEWABLE_ACCOUNT_PROVIDERS) {
    const enabled = publicAccounts.filter(account => account.provider === provider && account.enabled)
    if (enabled.length > 0 && enabled.every(account => account.needsReauth)) needsReauth.add(provider)
  }
  return { accounts: publicAccounts, needsReauth }
}
const ACCOUNT_BRIDGE_REQUEST = Symbol('ofm.account.bridge')
const TRAE_USAGE_SNAPSHOT = Symbol.for('ofm.trae.usage-snapshot')
const TRAE_1214 = 'deepseek-v4.1-flash-1214'
const isAccountChannelEntry = entry => entry?.accountChannel === true
  && ACCOUNT_CHANNEL_PROVIDERS.includes(entry.accountProvider)

// GenerateOptions has no forced-tool-selection contract. Disabling future
// calls is representable by withholding declarations; a forced choice is not.
// Reject it before dispatch rather than silently letting the model use AUTO.
function nativeAccountRequest(request) {
  const { toolChoice, ...native } = request
  if (toolChoice !== undefined && toolChoice !== 'auto' && toolChoice !== 'none') {
    throw new UpstreamError('Account channels do not support required or named tool_choice', CODE.client, { status: 400 })
  }
  if (toolChoice === 'none') delete native.tools
  return native
}

/**
 * The effort ids one channel row declares, in picker order.
 *
 * Two producers, two shapes. The DSH host bridge reports a flat
 * `efforts`/`x_ofm_efforts` id array, while a standalone channel worker hands
 * back the OpenAI-shaped `reasoning: { efforts: [{ id, name, canonical }] }`
 * that `toOpenAiModels` builds. Reading only the flat pair dropped every channel
 * model's menu, so the model test fell back to the free lane's `balanced` and
 * the gateway rejected the whole request.
 */
function declaredChannelEfforts(row) {
  const flat = row.efforts ?? row.x_ofm_efforts
  if (Array.isArray(flat)) return flat.filter(id => typeof id === 'string' && id !== '')
  const list = row.reasoning !== null && typeof row.reasoning === 'object' ? row.reasoning.efforts : undefined
  if (!Array.isArray(list)) return []
  return list.map(level => typeof level === 'string' ? level : level?.id).filter(id => typeof id === 'string' && id !== '')
}

/** Project public model metadata only; never copy credentials from a runtime. */
export function accountChannelCatalog(runtime) {
  if (typeof runtime?.catalog !== 'function' || typeof runtime?.complete !== 'function') return []
  const capacity = (value, fallback) => Number.isSafeInteger(value) && value > 0 ? value : fallback
  return runtime.catalog().flatMap(row => {
    if (typeof row?.id !== 'string') return []
    const slash = row.id.indexOf('/')
    const provider = row.id.slice(0, slash)
    const model = row.id.slice(slash + 1)
    if (slash < 1 || !model || !ACCOUNT_CHANNEL_PROVIDERS.includes(provider)) return []
    const efforts = declaredChannelEfforts(row).filter(id => row.reasoning !== false || id === 'none')
    const effortDefault = row.effortDefault ?? row.x_ofm_effort_default ?? row.reasoning?.default
    return [{
      id: `account:${row.id}`, name: typeof row.name === 'string' && row.name !== '' ? row.name : row.id,
      channel: provider, accountChannel: true, accountProvider: provider, accountModel: model, accountModelId: row.id,
      needsReauth: row.needsReauth === true,
      contextWindow: capacity(row.contextWindow ?? row.context_window, undefined),
      ...(row.maxContextWindow ? { maxContextWindow: capacity(row.maxContextWindow) } : {}),
      maxOutput: capacity(row.maxOutput ?? row.max_tokens, undefined),
      vision: row.vision === true || row.inputModalities?.includes('image') === true || row.input?.includes('image') === true,
      ...(row.reasoning === false || (efforts.length === 1 && efforts[0] === 'none') ? { reasoningDisabled: true } : {}),
      reasoning: row.reasoning === true || (row.reasoning !== null && typeof row.reasoning === 'object') || efforts.some(id => id !== 'none'),
      ...efforts.length > 0 ? { efforts } : {},
      ...efforts.includes(effortDefault) ? { effortDefault } : {},
    }]
  })
}

/** DSH dispatches synchronously. Scope a single echo to its originating
 * call so deferred dispatch also works without muting unrelated updates. */
export function createTopologyPublisher(ctx, initialRoutes, replace) {
  const origin = new AsyncLocalStorage()
  let installed = [...initialRoutes]
  let pending
  function publish(next) {
    if (pending) return pending.then(() => publish(next), () => publish(next))
    return origin.run({ echo: true }, () => {
      if (installed.length === next.length && next.every(route => installed.includes(route))) {
        if (typeof ctx.llm?.emitAdaptersUpdated === 'function') return ctx.llm.emitAdaptersUpdated()
        return ctx.emit?.('llm/adapters-updated')
      }
      // replace itself publishes the event. Only cache a successful commit.
      const result = replace(next)
      if (typeof result?.then === 'function') {
        pending = Promise.resolve(result).then(() => { installed = [...next] })
          .finally(() => { pending = undefined })
        return pending
      }
      installed = [...next]
    })
  }
  return {
    publish,
    consumeEcho() {
      const token = origin.getStore()
      if (!token?.echo) return false
      token.echo = false
      return true
    },
  }
}

/** Host seam: call existing provider registrations directly, never our own route. */
export function createAccountChannelBridge(llm, onCatalogChanged = () => {}, accounts = () => []) {
  let rows = []
  let auth = accountChannelAuthState()
  let refreshing
  let stopped = false
  return {
    catalog: () => rows,
    state: () => ({
      accounts: auth.accounts,
      providers: Object.fromEntries(ACCOUNT_CHANNEL_PROVIDERS.map(provider => [provider, { needsReauth: auth.needsReauth.has(provider) }])),
    }),
    async refresh() {
      if (stopped || typeof llm?.listModels !== 'function') return rows
      if (refreshing) return refreshing
      refreshing = (async () => {
        // The optional pool may only know a subset of mounted providers.
        // Skip a provider only when its known accounts are all disabled.
        const readPool = async () => {
          const snapshot = await accounts()
          return accountChannelAuthState(Array.isArray(snapshot) ? snapshot : [])
        }
        const before = await readPool()
        const providers = ACCOUNT_CHANNEL_PROVIDERS.filter(provider => {
          const known = before.accounts.filter(account => account.provider === provider)
          return !known.length || known.some(account => account.enabled)
        })
        const groups = await Promise.all(providers.map(async provider => {
          try {
            const listed = await llm.listModels(provider)
            return await Promise.all(listed.map(async model => {
              let info
              try { info = await llm.resolveModelInfo?.(provider, model.id) } catch {}
              return {
                id: `${provider}/${model.id}`, name: model.name ?? model.id,
                inputModalities: info?.inputModalities ?? model.inputModalities,
                contextWindow: info?.context?.contextWindow ?? model.contextWindow,
                maxContextWindow: info?.context?.maxContextWindow ?? model.maxContextWindow,
                reasoning: typeof model.reasoning === 'boolean' ? model.reasoning : undefined,
                maxOutput: model.maxOutput ?? info?.defaultMaxTokens,
                efforts: info?.reasoning?.efforts?.map(level => typeof level === 'string' ? level : level.id) ?? model.efforts,
                effortDefault: info?.reasoning?.defaultEffort ?? model.effortDefault,
              }
            }))
          } catch { return [] } // A removed/unmounted provider contributes no rows.
        }))
        // Listing can refresh credentials or discover an expired session.
        const nextAuth = await readPool()
        const next = groups.flat().map(row => ({ ...row, needsReauth: nextAuth.needsReauth.has(row.id.split('/')[0]) }))
        if (!stopped) auth = nextAuth
        if (!stopped && JSON.stringify(next) !== JSON.stringify(rows)) {
          rows = next
          onCatalogChanged()
        }
        return rows
      })().finally(() => { refreshing = undefined })
      return refreshing
    },
    async complete(request, onChunk) {
      if (stopped || !rows.some(row => row.id === request.model)) {
        throw Object.assign(new Error('Account channel model is unavailable or disabled'), { code: CODE.client, status: 404 })
      }
      const slash = request.model.indexOf('/')
      const provider = request.model.slice(0, slash)
      const model = request.model.slice(slash + 1)
      for await (const chunk of llm.stream(nativeAccountRequest({ ...request, provider, model, [ACCOUNT_BRIDGE_REQUEST]: true }))) onChunk(chunk)
    },
    dispose() { stopped = true; rows = [] },
  }
}

/** Group headings — the only strings the picker shows as a section title. */
export const ROUTE_LABELS = {
  [ROUTE_MAIN]: 'Our Free Model',
  [ROUTE_REGION]: 'Our Free Model · region-limited',
}

const STYLE_FOR_WIRE = { chat: 'chat', responses: 'flat', messages: 'claude' }

// One process-level flag, not per-turn: the first id-less turn that lands on the
// reserved "global" session is what the user needs to hear about, not every
// title generation or summary that follows it.
let globalSessionWarned = false

// The chain's session affinity needs the turn's conversation id, but the
// state's `routing` view only carries strategy inputs (health/latency live
// behind lazy getters). Keep those descriptors untouched and add the id on a
// per-call view so one request can never leak its session into the snapshot.
function comboOptionsWithSession(routing, sessionId) {
  const base = routing ?? {}
  if (typeof sessionId !== 'string' || sessionId.trim() === '') return base
  return Object.create(Object.getPrototypeOf(base), {
    ...Object.getOwnPropertyDescriptors(base),
    sessionId: { value: sessionId, enumerable: true, configurable: true },
  })
}

export class FreeModelAdapter {
  /**
   * @param {object} dependencies
   * @param {() => {catalog: Array<object>, membership: Record<string, string[]>, settings: object, attributionUserAgent: string}} dependencies.state
   * @param {(ref: object) => string | undefined} [dependencies.resolveImage]
   * @param {(record: object) => void} dependencies.recordUsage
   * @param {(record: object) => void} [dependencies.recordTurn]
   * @param {(message: string) => void} [dependencies.warn]
   * @param {{complete: (request: object, onChunk: Function) => Promise<object>}} [dependencies.subscriptionRuntime]
   */
  constructor(dependencies) {
    this.deps = dependencies
  }

  providerInfo(provider) {
    return { id: provider, name: ROUTE_LABELS[provider] ?? provider }
  }

  /**
   * A fully resolved policy, not a configuration fragment.
   *
   * Both the 0.1.5 and 0.1.7 kernels store this object verbatim instead of
   * running it through their policy resolver, and the backoff scheduler reads the
   * delay fields off the top level. Reporting them nested under `backoff` makes
   * every scheduled delay `NaN`, which the durable session log then rejects —
   * turning a recoverable transient failure into an aborted turn.
   */
  providerRetryPolicy() {
    return Object.freeze({
      mode: 'normal',
      maxRetries: 2,
      // A regional refusal is a property of the egress, not a transient fault;
      // retrying it only spends quota. It is deliberately absent here. So is
      // RATE_LIMIT: this lane's 429 carries a *growing* retry-after, and the two
      // automatic retries turned every quota wall into three walls — the same
      // turn, paid thrice, arriving later (issue #13).
      retryableCodes: Object.freeze(['EMPTY_RESPONSE', 'SERVER', 'TIMEOUT', 'TRANSPORT']),
      initialDelayMs: 700,
      maxDelayMs: 8000,
      jitterRatio: 0.2,
    })
  }

  /**
   * Resolve provider-side request-image pricing for one exact model route.
   *
   * 宿主 spill-policy 遇到 undefined 会放弃整条含图结果的落盘（issue #151）。
   * 免费出口没有统一视觉计价协议，提供同步估算以支持预算与落盘。
   *
   * Must stay synchronous: the token meter resolves it per measurement, with no
   * I/O window (issue #42).
   *
   * @param {string} _provider - a route passed to `registerAdapter()` for this instance.
   * @param {string} _model - exact model id passed to GenerateOptions.model.
   * @returns {typeof FALLBACK_IMAGE_PRICING} 视觉 Token 估算，不是厂商真实消耗。
   */
  imageRequestPricing(_provider, _model) {
    return FALLBACK_IMAGE_PRICING
  }

  /**
   * Preserve normalized images. The 0.2.2 attachment seam reads `maxBytes`;
   * 0.3 reads `maxImageBytes` and `imageTargetBytes`. Supply both vocabularies
   * without binding the structural adapter to a kernel version or base class.
   */
  imageRequestTarget(_provider, _model, image) {
    return {
      width: image.width,
      height: image.height,
      maxBytes: image.bytes,
      maxImageBytes: image.bytes,
      imageTargetBytes: image.bytes,
    }
  }

  /** Models this route advertises right now. */
  async listModels(provider) {
    const state = this.deps.state()
    const ids = new Set(state.membership[provider] ?? [])
    const access = state.catalog.some(row => row.channel === 'eac' || row.providerId === 'eac_models')
      ? await this.deps.readCatalogAccess?.() : null
    return visibleModelRows(state.catalog, access)
      .filter(entry => ids.has(entry.id) && entry.kind !== 'embedding' && !isAccountChannelEntry(entry))
      .map(entry => ({
        provider,
        id: entry.id,
        name: entry.name,
        description: describe(entry, state.settings),
        contextWindow: entry.contextWindow, maxContextWindow: entry.maxContextWindow, maxOutput: entry.maxOutput,
        efforts: entry.efforts, effortDefault: entry.effortDefault, reasoning: entry.reasoning,
        inputModalities: entry.inputModalities ?? (entry.vision ? ['text', 'image'] : ['text']),
      }))
  }

  async resolveModel(provider, model) {
    const state = this.deps.state()
    const entry = state.catalog.find(candidate => candidate.id === baseModelId(model))
    if (entry === undefined || (isComboEntry(entry) && entry.available === false)) {
      return {
        provider,
        id: baseModelId(model),
        name: baseModelId(model),
      }
    }
    // DSH fills an omitted request limit from ModelInfo. Keep the published
    // capacity on listModels and never turn an unknown limit into NaN.
    const configured = state.settings.defaultMaxTokens ?? (entry.declaredMetadata ? undefined : 32768)
    const ceiling = Number.isSafeInteger(entry.maxOutput) && entry.maxOutput > 0
      && Number.isSafeInteger(configured) && configured > 0
      ? Math.min(entry.maxOutput, configured) : undefined
    const efforts = effortsFor(entry, undefined, state.settings.defaultMaxTokens)
    return {
      provider,
      id: entry.id,
      name: entry.name,
      inputModalities: entry.inputModalities ?? (entry.vision ? ['text', 'image'] : ['text']),
      // DSH validates an optional context before it checks image capabilities.
      ...Number.isSafeInteger(entry.contextWindow) && entry.contextWindow > 0 ? {
        context: { contextWindow: entry.contextWindow, ...(entry.maxContextWindow ? { maxContextWindow: entry.maxContextWindow } : {}) },
      } : {},
      ...(ceiling === undefined ? {} : { defaultMaxTokens: ceiling }),
      ...efforts === undefined ? {} : { reasoning: { efforts, defaultEffort: defaultEffortFor(entry) } },
    }
  }

  /**
   * Bind model metadata and the dispatch closure to one state snapshot, so a
   * catalog refresh arriving mid-turn cannot mix one generation's capacities
   * with another's endpoint table.
   */
  async prepareCall(provider, model) {
    const snapshot = this.deps.state()
    const entry = snapshot.catalog.find(candidate => candidate.id === baseModelId(model)) ?? null
    if (entry?.kind === 'embedding') {
      throw Object.assign(new Error('This model serves embeddings, not chat completions'), { code: CODE.client, status: 400 })
    }
    return {
      model: await this.resolveModel(provider, model),
      stream: options => this.stream(options, entry, snapshot),
    }
  }

  /**
   * @param {object} options - GenerateOptions
   * @param {object|null} pinned - catalog row frozen by `prepareCall`, if any
   * @param {object} [snapshot] - state generation frozen by `prepareCall`
   */
  stream(options, pinned, snapshot = this.deps.state()) {
    const controller = new AbortController()
    const onAbort = () => controller.abort(options.signal?.reason)
    if (options.signal?.aborted === true) onAbort()
    else options.signal?.addEventListener('abort', onAbort, { once: true })
    const iterator = this.runStream({ ...options, signal: controller.signal }, pinned, snapshot)
    const cleanup = () => options.signal?.removeEventListener('abort', onAbort)
    const step = async (method, value) => {
      try {
        const row = await iterator[method](value)
        if (row.done) cleanup()
        return row
      } catch (error) {
        cleanup()
        throw error
      }
    }
    // 原生生成器把 return 排在 pending next 后；先取消请求才能立即退出。
    return {
      [Symbol.asyncIterator]() { return this },
      next: value => step('next', value),
      return: value => { controller.abort(); cleanup(); return step('return', value) },
      throw: error => { controller.abort(error); cleanup(); return step('throw', error) },
    }
  }

  /**
   * One turn: a combo walks its chain, everything else is a single model.
   *
   * A combo is a virtual model, so it reaches here as a pinned catalog row like
   * any other; the only difference is that its row carries a chain instead of an
   * endpoint. Resolving that here — rather than at the picker or the gateway —
   * means both callers get the failover for free.
   */
  async * runStream(options, pinned, snapshot) {
    const modelId = baseModelId(options.model)
    if (pausedSelection(modelId, snapshot.settings?.combos)) {
      yield { type: 'finish', reason: { kind: 'error', failure: { ...EAC_PAUSED, status: 503, retryable: false } } }
      return
    }
    const entry = pinned ?? snapshot.catalog.find(candidate => candidate.id === modelId) ?? null
    if (entry !== null && isComboEntry(entry)) {
      yield * this.runCombo(options, entry, snapshot)
      return
    }
    yield * this.runSingle(options, entry, snapshot, {})
  }

  /**
   * Walk a combo's chain until one candidate produces output.
   *
   * The commit rule is the whole design. Chunks are held in a buffer until the
   * first answer-bearing delta, so a candidate that fails before that point is
   * discarded whole: the caller never saw a byte of it, and switching models is
   * invisible. Reasoning deltas are deliberately *not* a commit — "thought for a
   * minute, then hit a quota wall" is the single most valuable case to fail over,
   * and the held thinking is dropped along with the rest of the discarded try.
   *
   * Once an answer delta has been handed over the answer is the caller's, and a
   * later failure ends the turn the normal way — the single-model recovery path
   * inside `runSingle` still gets its continuation attempt first.
   */
  async * runCombo(options, entry, snapshot) {
    const settings = snapshot.settings ?? {}
    const started = Date.now()
    const rejectedTurn = attempts => {
      this.deps.recordTurn?.({ at: started, model: entry.id, ok: false, recovered: false, attempts, origin: 'harness' })
    }
    if (settings.enabled === false) {
      rejectedTurn(0)
      yield { type: 'finish', reason: { kind: 'error', failure: { message: 'our free model is switched off in its settings page', code: 'CONFIG_DISABLED' } } }
      return
    }
    const needsVision = hasRequestImage(options.messages)
    const guardedVision = needsVision && assertC10Vision(entry, snapshot, options.messages, {
      resolveHostImages: typeof this.deps.resolveImage === 'function',
    })
    const chain = comboChain(entry, snapshot.catalog, comboOptionsWithSession(snapshot.routing, options.sessionId))
    if (guardedVision && chain.some(candidate => !isC10LocalVision(candidate, settings.aggregate))) {
      throw c10Fault('cloud_vision_selection_required', 'model')
    }
    const candidates = chain.filter(candidate => !needsVision || candidate.vision !== false)
    if (candidates.length === 0) {
      rejectedTurn(0)
      yield { type: 'finish', reason: { kind: 'error', failure: {
        message: needsVision ? `the chain "${entry.name}" has no image-capable candidate available on this egress`
          : `the chain "${entry.name}" has no model available on this egress`,
        code: needsVision ? CODE.client : CODE.server,
      } } }
      return
    }
    const tried = []
    let allLimited = true
    let earliestRetryAt = Infinity
    for (let index = 0; index < candidates.length; index += 1) {
      const candidate = candidates[index]
      const candidateController = new AbortController()
      const candidateOptions = { ...options, signal: options.signal
        ? AbortSignal.any([options.signal, candidateController.signal]) : candidateController.signal }
      const iterator = this.runSingle(candidateOptions, candidate, snapshot, {
        wire: wireOf(candidate),
        turnModel: entry.id,
        recordTurn: false,
        allowAdvance: true,
      })
      let committed = false
      let completed = false
      let ending
      let result
      const held = []
      try {
        while (true) {
          const row = committed ? await iterator.next() : await nextOrSilence(iterator, CHAIN_SILENCE_MS)
          if (row.done === true) { completed = true; result = row.value; break }
          if (row.value?.type === 'finish') ending = row.value
          if (committed) { yield row.value; continue }
          held.push(row.value)
          if (commitsAnswer(row.value)) {
            committed = true
            for (const chunk of held) yield chunk
            held.length = 0
          }
        }
      } finally {
        candidateController.abort()
        if (!completed) {
          try { await iterator.return?.() }
          finally {
            this.deps.recordTurn?.({ at: started, model: entry.id, ok: ending?.reason?.kind === 'stop',
              recovered: false, attempts: index + 1, origin: 'harness' })
          }
        }
      }
      if (committed) {
        this.deps.recordTurn?.({ at: started, model: entry.id, ok: result?.ok === true, recovered: result?.recovered === true, attempts: index + 1, origin: 'harness' })
        return
      }
      if (result?.advance !== true) {
        // Not a candidate fault — an abort, or a failure that arrived after the
        // single-model recovery budget was spent. Hand the caller the real
        // ending instead of pretending another model could have saved it.
        rejectedTurn(index + 1)
        for (const chunk of held) yield chunk
        return
      }
      // Preserve a shared rate limit across failover. Otherwise SERVER makes
      // the host retry an entire chain that is still cooling down (#1381).
      const failure = ending?.reason?.failure
      if (failure?.code !== CODE.quota) allLimited = false
      const delay = failure?.providerRetryAfterMs
      if (Number.isFinite(delay) && delay > 0) earliestRetryAt = Math.min(earliestRetryAt, Date.now() + delay)
      const reason = result.verdict == null ? (failure?.code === CODE.quota ? 'rate_limit' : 'failed') : describeVerdict(result.verdict)
      tried.push(`${candidate.id} (${reason})`)
      this.deps.warn?.(`our-free-model: chain "${entry.name}" advanced past ${candidate.id} — ${reason}`)
    }
    rejectedTurn(candidates.length)
    yield { type: 'finish', reason: { kind: 'error', failure: {
      message: `the chain "${entry.name}" exhausted every candidate: ${tried.join('; ')}`,
      code: allLimited ? CODE.quota : CODE.server,
      ...allLimited && Number.isFinite(earliestRetryAt) ? { providerRetryAfterMs: Math.max(1, earliestRetryAt - Date.now()) } : {},
    } } }
  }

  /**
   * One model's turn — the original single-lane path.
   *
   * @param {object} [plan] - `{ wire?, turnModel?, recordTurn?, allowAdvance? }`.
   *   `turnModel` re-attributes the logical turn, so a combo's link is recorded
   *   physically under its own id while the turn belongs to the chain;
   *   `recordTurn: false` leaves the turn record to the caller; `allowAdvance`
   *   makes a pre-output failure report itself as advanceable instead of ending
   *   the turn outright.
   * @returns the turn's own summary, which only a combo caller reads.
   */
  async * runSingle(options, entry, snapshot, plan = {}) {
    const settings = snapshot.settings ?? {}
    const started = Date.now()
    const turnModel = plan.turnModel ?? baseModelId(options.model)
    const recordRejectedTurn = () => {
      if (plan.recordTurn === false) return
      this.deps.recordTurn?.({
        at: started,
        model: turnModel,
        ok: false,
        recovered: false,
        attempts: 0,
        origin: 'harness',
      })
    }

    if (settings.enabled === false) {
      recordRejectedTurn()
      yield { type: 'finish', reason: { kind: 'error', failure: { message: 'our free model is switched off in its settings page', code: 'CONFIG_DISABLED' } } }
      return { advance: false, verdict: null, ok: false }
    }
    if (entry === null) {
      recordRejectedTurn()
      yield { type: 'finish', reason: { kind: 'error', failure: { message: `our free model does not serve "${options.model}" on this egress`, code: CODE.server } } }
      return { advance: false, verdict: null, ok: false }
    }
    if (isSubscriptionEntry(entry)) return yield * this.runSubscription({
      ...options, maxTokens: entry.maxOutput ? Math.min(options.maxTokens ?? settings.defaultMaxTokens ?? entry.maxOutput, entry.maxOutput) : options.maxTokens,
    }, entry, plan)
    if (isAccountChannelEntry(entry)) return yield * this.runAccountChannel({
      ...options, maxTokens: entry.maxOutput ? Math.min(options.maxTokens ?? settings.defaultMaxTokens ?? entry.maxOutput, entry.maxOutput) : options.maxTokens,
    }, entry, plan, recoveryPolicy(settings.streamRecovery))

    const guardedVision = assertC10Vision(entry, snapshot, options.messages, {
      resolveHostImages: typeof this.deps.resolveImage === 'function',
    })
    const sealed = isEacEntry(entry)
    const managedEac = sealed && entry.id.startsWith('eac-managed/')
    const kilo = isKiloEntry(entry)
    const aggregate = isAggregateEntry(entry)
    const hubLocal = aggregate && entry.providerId === 'ofm_local'
    const extension = isExtensionEntry(entry)
    // The keyless anonymous lane — the only one the quota breaker and the
    // passive availability learner describe. Every other lane carries its own
    // channel tag and its own accounting.
    const freeLane = !sealed && !kilo && !aggregate && !extension && !isComboEntry(entry) && !isSubscriptionEntry(entry)
    if (freeLane) {
      // The quota breaker: a window the upstream opened on this egress is a
      // wall no model/session/UA choice moves (issue #767 measured exactly
      // that), so the lane refuses locally instead of feeding the wall another
      // request. `重试` here means changing the exit or waiting for `retryAt`.
      //
      // This refusal reports itself the way every other pre-request refusal in
      // this function does — a `finish` chunk carrying a classified failure —
      // and deliberately does NOT throw. A throw here escapes the `try` below
      // (it starts at the request, hundreds of lines down), so the host received
      // a bare exception with no `failure.code` and rendered it as UNKNOWN:
      // measured 2026-11-22, the one error the user could act on was the one
      // error the page could not classify.
      //
      // It must also not re-enter `onFreeLaneOutcome`: that records the verdict
      // that opened this window, so feeding the local refusal back into it would
      // push `retryAt` forward on every attempt and the window would never close
      // while the user kept trying.
      const gate = this.deps.freeLaneGate?.()
      if (gate?.ok === false) {
        const since = Number.isFinite(gate.since) ? new Date(gate.since).toISOString() : ''
        const until = Number.isFinite(gate.retryAt) ? new Date(gate.retryAt).toISOString() : ''
        const lifted = gate.state === 'locked'
          ? 'changing the lane exit lifts it'
          : `it lifts at ${until}`
        recordRejectedTurn()
        yield {
          type: 'finish',
          reason: {
            kind: 'error',
            failure: {
              message: `our free model is holding this lane shut locally: a ${gate.state === 'locked' ? 'client-gate refusal' : 'quota 429'}${since ? ` recorded at ${since}` : ''} opened a cooldown on this exit${gate.message ? ` (${gate.message})` : ''} — ${lifted}; use "解除车道锁定" on the settings page to retry now, or switch the lane's exit proxy. Kilo and extension channels are unaffected`,
              code: CODE.quota,
              ...(Number.isFinite(gate.retryAt) ? { providerRetryAfterMs: Math.max(1000, gate.retryAt - Date.now()) } : {}),
              laneQuota: true,
              laneState: gate.state,
            },
          },
        }
        // A combo may still have a candidate this gate does not cover (a Kilo or
        // EAC row carries its own lane), so the refusal stays advanceable. For a
        // single model `allowAdvance` is absent and nothing moves.
        return {
          ok: false,
          advance: plan.allowAdvance === true && options.signal?.aborted !== true,
          verdict: null,
        }
      }
    }
    // The absorbed channels speak the Chat wire regardless of what their ids
    // resemble; only the free lane splits endpoints per model, and an aggregate
    // row carries the wire its provider actually serves.
    const wire = plan.wire ?? wireOf(entry)
    const style = STYLE_FOR_WIRE[wire]
    const warnings = []
    const resolveImage = this.deps.resolveImage
    const messages = repairToolPairing(options.messages ?? [])
    const budget = budgetFor(options.reasoningEffort, entry, options.maxTokens, settings.defaultMaxTokens)
    const declared = toToolDefs(options.tools, style)
    const policy = recoveryPolicy(settings.streamRecovery)
    const sessionSeed = typeof options.purpose === 'string' && options.purpose.trim() !== ''
      ? `${options.purpose.trim()}:${options.sessionId ?? 'global'}`
      : options.sessionId
    const session = (this.deps.sessionForConversation ?? sessionForConversation)(sessionSeed)
    // A turn without a conversation id lands on the reserved "global" session,
    // shared by every such turn on this machine. Minting a fresh session per
    // id-less turn is not an option: the free lane accounts quota per session,
    // so a new id per request would burn the allowance into 429s. The stable
    // shared session is the price of that quota model — make it visible once
    // instead of letting concurrent id-less conversations silently share state.
    if (globalSessionWarned === false && !(typeof options.sessionId === 'string' && options.sessionId.trim() !== '')) {
      globalSessionWarned = true
      this.deps.warn?.('our-free-model: a turn arrived without a conversation id; it shares the reserved "global" upstream session with every other id-less turn')
    }
    const recoveryId = mintRequestId()
    let attemptMessages = messages
    let attemptBudget = budget
    let answerContinuation = false
    let nextIndex = 0
    let totalUsage = { inputTokens: 0, outputTokens: 0, totalTokens: 0 }
    let sawUsage = false, localUsage, usageAttempts = 0
    let rejectedInputUsage = false
    const usageChunk = () => ({ type: 'usage', usage: totalUsage,
      ...(hubLocal && localUsage && usageAttempts === 1 ? { openAiUsage: localUsage } : {}) })
    const trustedOutcome = outcome => {
      // Only this Kilo router has a confirmed inflated multimodal stamp.
      // Other lanes may advertise a conservative/fallback window, so exceeding
      // that metadata alone must not erase their otherwise valid accounting.
      if (!kilo || entry.id !== 'kilo-auto/free' || outcome?.sawUsage !== true) return outcome
      const usage = sanitizeUsage(outcome.usage, entry.contextWindow)
      if (usage === outcome.usage) return outcome
      rejectedInputUsage = true
      return usage === undefined
        ? { ...outcome, sawUsage: false, usage: { inputTokens: 0, outputTokens: 0 } }
        : { ...outcome, usage }
    }
    const collectUsage = outcome => {
      const trusted = trustedOutcome(outcome)
      if (trusted?.sawUsage === true) { sawUsage = true; usageAttempts++ }
      totalUsage = addUsage(totalUsage, trusted?.usage, trusted?.sawUsage)
      // Once one attempt's input is unknown, no sum of the other attempts can
      // restore an exact prompt/total. Keep decode counts but let the host use
      // its local input estimate, including after an honest continuation.
      if (rejectedInputUsage) {
        totalUsage = {
          inputTokens: 0,
          outputTokens: totalUsage.outputTokens,
          ...totalUsage.reasoningTokens === undefined ? {} : { reasoningTokens: totalUsage.reasoningTokens },
        }
      }
      return trusted
    }
    const blocks = createBlockTracker()
    let turnRecorded = false
    const finishTurn = (ok, recovered = false, attempts = 1) => {
      if (turnRecorded) return
      turnRecorded = true
      if (plan.recordTurn === false) return
      this.deps.recordTurn?.({
        at: started,
        model: turnModel,
        ok,
        recovered,
        attempts,
        origin: 'harness',
      })
    }

    // One pipeline report per dispatch build, so the usage record can carry what
    // the token savers measured for the body that actually shipped.
    let attemptSavings = null

    // 一次逻辑回合的丢弃内容告警只由首个 payload 收集。检查点估算和续写段都要另建
    // 一份 payload，共用同一个数组会让 `image-dropped` 按 build 次数重复累积，还会
    // 让已经交出去的首段样本跟着后面的 build 一起变长。
    // Async on purpose: Headroom, the one saver that talks to a compression
    // proxy, can only be awaited from here — which is also what lets it tell
    // a real dispatch from a size estimate (`dispatch` below) and skip the
    // network for the latter.
    const payloadFor = async (input, ceiling, recovering, sink, savingsSink) => {
      const payload = buildPayload(wire, entry.id, input, options, ceiling, resolveImage, sink)
      if (hubLocal && options.streamOptions !== undefined) payload.stream_options = options.streamOptions
      if (declared.length > 0) payload.tools = declared
      if (typeof options.temperature === 'number' && Number.isFinite(options.temperature)) payload.temperature = options.temperature
      if (wire !== 'responses' && Array.isArray(options.stop) && options.stop.length > 0) payload.stop = options.stop
      // ⚠️ 续写回合**不再**下发 `tool_choice: 'none'`：v2 门禁见到 `none` 一律
      // 403 FreeTierError（旧实现靠它压住工具调用）。压制手段改为续写指令本身
      // ——`recoveryMessages()` 的正文里已经写着「Do not call tools」，这条提示
      // 是 v1 时代就有的，不依赖 tool_choice。
      // A declared thinking menu means the selected level is the real control
      // on the wire: it rides the request as the model's own effort field (a
      // JSON merge patch, ZCode's declaration shape). The free lane's own ids
      // now declare menus too (see `src/catalog.js`), so the gate is the entry
      // rather than the lane — an entry without a menu still keeps the free
      // lane's token-budget behaviour, untouched.
      if (sealed || kilo || hasDeclaredEffortMenu(entry)) {
        const patch = effortPatchFor(options.reasoningEffort, entry)
        if (patch !== null) Object.assign(payload, patch)
      }
      if (sealed) applySealedPacingHint(payload)
      // The token savers run last, after every other mutation, so the byte counts
      // they report and the fingerprint's rename map both describe the body that
      // actually ships. Applied on estimation builds too — the checkpoint size
      // gate has to measure the payload it is gating, not a fatter draft of it.
      const savings = await applyTokenSavers(payload, wire, saverConfig(settings), {
        dispatch: savingsSink !== undefined,
        signal: options.signal,
        model: entry.id,
      })
      if (savingsSink !== undefined) savingsSink.report = savings
      return payload
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (options.signal?.aborted === true) {
        finishTurn(false, false, attempt)
        if (attempt > 0 && (!hubLocal || sawUsage)) yield usageChunk()
        yield { type: 'finish', reason: { kind: 'aborted', failure: { message: 'request aborted', code: CODE.aborted } } }
        return { advance: false, verdict: null, ok: false }
      }
      const attemptStarted = Date.now()
      const recovering = attempt === 1
      const savingsSink = {}
      let payload = await payloadFor(attemptMessages, attemptBudget, recovering, recovering ? [] : warnings, savingsSink)
      attemptSavings = savingsSink.report ?? null
      // Enhancement extensions see the harness body after every lane's own
      // shaping but before the free lane's fingerprint — they rewrite the
      // caller's request, not the camouflage. Fail-open inside the runtime.
      if (this.deps.extensionRuntime?.applyRequestHooks !== undefined) {
        payload = await this.deps.extensionRuntime.applyRequestHooks(payload, { model: entry.id, wire, sessionId: session })
      }
      if (guardedVision && !assertC10Vision(entry, snapshot, payload.messages)) {
        throw c10Fault('unsupported_vision', 'messages')
      }
      // The absorbed channels have no tool-name gate; their models see the
      // caller's tools exactly as declared, so the fingerprint pass is free-lane
      // only. The aggregate lane is somebody else's gateway entirely — renaming
      // its tools to this lane's gate placeholders would break the caller's calls.
      // An extension channel shaped its own body in its sandbox.
      const renameMap = sealed || kilo || aggregate || extension ? new Map() : applyFingerprint(payload, wire === 'messages' ? 'claude' : style === 'flat')
      const controller = new AbortController()
      const onAbort = () => controller.abort(options.signal?.reason)
      options.signal?.addEventListener('abort', onAbort, { once: true })
      const remainingMs = Math.max(1, policy.totalTimeoutMs - (attemptStarted - started))
      let expired = false
      const timeoutMs = recovering ? Math.min(policy.maxContinuationMs, remainingMs) : remainingMs
      const timer = policy.enabled ? setTimeout(() => {
        expired = true
        controller.abort()
      }, timeoutMs) : undefined
      timer?.unref?.()
      const channel = createChannel()
      let replayState
      const request = (sealed
        ? postSealedTurn(this.deps, payload, controller.signal, value => channel.push(value))
        : kilo
          ? postKiloStreamed({ sessionId: session, body: payload, signal: controller.signal, onData: value => channel.push(value) })
          : aggregate
            ? postAggregateStreamed({
              config: settings.aggregate ?? {},
              providerId: entry.providerId,
              modelId: entry.modelId,
              body: payload,
              history: recovering ? undefined : options.messages,
              session,
              access: this.deps.eacAccess,
              signal: controller.signal,
              onData: value => {
                if (hubLocal) {
                  try { const frame = JSON.parse(value); if (frame.usage) localUsage = frame.usage } catch { /* Decoder owns malformed frames. */ }
                }
                channel.push(value)
              },
            })
            : extension
              ? this.deps.extensionRuntime.prepareChat(entry, payload, session)
                .then(prepared => postCompatibleStreamed({
                  ...prepared,
                  signal: controller.signal,
                  onData: value => channel.push(value),
                }))
              : postStreamed({
          path: endpointFor(entry.id), body: payload, session,
          attributionUserAgent: snapshot.attributionUserAgent,
          signal: controller.signal,
          onData: value => channel.push(value),
        }))
        .then(result => {
          if (aggregate) replayState = result?.replayState
          channel.push(undefined)
        })
        .catch(error => channel.push(error instanceof Error ? error : new Error(String(error))))
      let firstDeltaAt
      let delivered = false
      let sawAnswer = false
      let recorded = false
      let continuationScheduled = false
      let partialOutcome
      let usageAdded = false
      const record = (ok, outcome, extra = {}) => {
        if (recorded) return
        recorded = true
        const usage = outcome?.sawUsage === true ? outcome.usage : undefined
        this.deps.extensionRuntime?.noteUsage?.({
          at: attemptStarted, model: entry.id, extensionId: entry.extensionId, ok,
          input: usage?.inputTokens ?? 0, output: usage?.outputTokens ?? 0,
        })
        this.deps.recordUsage({
          at: attemptStarted,
          model: entry.id,
          channel: sealed ? 'eac' : kilo ? 'kilo' : aggregate ? 'aggregate' : extension ? 'extension' : 'free',
          provider: entry.providerId ?? (sealed ? 'eac' : ''),
          effort: resolveLevel(options.reasoningEffort, entry)?.id ?? '',
          ok,
          input: usage?.inputTokens ?? 0,
          output: usage?.outputTokens ?? 0,
          reasoning: usage?.reasoningTokens ?? 0,
          cacheRead: usage?.cacheReadTokens ?? 0,
          decodeTokens: ok ? windowTokens(usage, outcome?.sawReasoning === true) : 0,
          ttftMs: firstDeltaAt === undefined ? undefined : firstDeltaAt - attemptStarted,
          decodeMs: firstDeltaAt === undefined ? 0 : Date.now() - firstDeltaAt,
          origin: 'harness',
          recoveryId,
          attempt,
          elapsedMs: Date.now() - attemptStarted,
          ...recovering ? { recoveryAttempt: true } : {},
          ...outcome?.sawUsage === true ? {} : { noUsage: true },
          ...warnings.length === 0 ? {} : { warnings },
          ...savingsFields(attemptSavings),
          ...extra,
        })
      }
      /**
       * Whether another model could answer this failure.
       *
       * Three things veto it, and each one is a different kind of "no": the
       * caller did not ask for a chain, the caller walked away, or this model
       * already put an *answer* on the wire — a switch after that point would
       * splice two models' prose together in front of the user.
       *
       * The veto reads `sawAnswer`, not `delivered`, on purpose. `delivered`
       * also covers reasoning deltas, but a combo holds those in its own
       * buffer and drops them whole when it advances — the user never saw
       * them, so they must not pin the chain to a model that hit a quota wall
       * after a minute of thinking ("thought for a minute, then hit the wall"
       * is the single most valuable case to fail over). Answer-bearing output
       * — visible text or a streamed tool call — is what `commitsAnswer`
       * commits on, and once committed the combo ignores `advance` anyway, so
       * this predicate and the commit rule stay two views of one definition.
       */
      const advanceVerdict = (code, message, status) => {
        if (plan.allowAdvance !== true || options.signal?.aborted === true || sawAnswer) return { advance: false, verdict: null }
        const verdict = classifyFailure({ status, code, message })
        return { advance: shouldAdvance(verdict) || code === CODE.client || code === CODE.region, verdict }
      }
      try {
        const reader = readStream(channel.read(), wire, renameMap, () => Date.now(), {
          startIndex: nextIndex, checkpointLimit: policy.checkpointLimit,
          onState: value => { partialOutcome = value },
        })
        let outcome
        try {
          while (true) {
            const row = await reader.next()
            if (row.done) { outcome = row.value; break }
            if (options.signal?.aborted === true) throw new UpstreamError('request aborted', CODE.aborted)
            const chunk = row.value
            if (chunk.type === 'text-delta' && typeof chunk.text === 'string' && chunk.text.trim() !== '') sawAnswer = true
            // 续写禁用工具；网关不遵守时也不把工具块交给宿主执行。
            if (recovering && (chunk.blockType === 'tool-call' || chunk.type === 'tool-call-delta' || chunk.block?.type === 'tool-call')) {
              throw new UpstreamError('our free model continuation unexpectedly requested a tool', 'STREAM_CUT')
            }
            if (chunk.type === 'text-delta' || chunk.type === 'reasoning-delta' || chunk.type === 'tool-call-delta') {
              delivered = true
              if (firstDeltaAt === undefined) firstDeltaAt = Date.now()
            }
            blocks.accept(chunk)
            yield chunk
          }
        } finally {
          await reader.return()
        }
        nextIndex = outcome.nextIndex
        outcome = collectUsage(outcome)
        usageAdded = true
        if (options.signal?.aborted === true) {
          const failure = { message: 'request aborted', code: CODE.aborted }
          record(false, outcome, { aborted: true, failure })
          finishTurn(false, false, attempt + 1)
          if (!hubLocal || sawUsage) yield usageChunk()
          yield { type: 'finish', reason: { kind: 'aborted', failure } }
          return { advance: false, verdict: null, ok: false }
        }
        const reason = outcome.brokenToolCall === true ? { kind: 'max-tokens' } : finishReason(outcome.finish)
        // finishReason 是兜底映射，failed/cancelled 也会落成 stop：正常收尾的判定必须显式查原 token。
        const elapsed = Date.now() - started
        const interrupted = canRecover(outcome, policy, elapsed)
        // 正文撞输出上限被截断（finish=length）：把已出正文回灌成 assistant 轮、
        // 用独立的受限预算自动续写一次，替代宿主提示的「发送继续」手动接力（#28）。
        // 只在首段触发（recovering 段自己也撞墙就如实报 max-tokens，不无限续），
        // 且不与断流/空停续写共用 attempt 名额以外的路径。
        const maxTokensCut = policy.enabled && !recovering && elapsed < policy.totalTimeoutMs
          && reason.kind === 'max-tokens' && outcome.finish !== 'incomplete'
          && outcome.brokenToolCall !== true && !outcome.answerTruncated
          && outcome.sawText === true && outcome.sawToolCall !== true
          && typeof outcome.answerText === 'string' && outcome.answerText.trim() !== ''
        const silentStop = !interrupted && !maxTokensCut && reason.kind === 'stop'
          // 无 token 的正常收尾（message_stop / response.done 不带 status）也算停收；failed、length 这类有 token 的收尾仍被挡在外面。
          && (outcome.finish === undefined || ['stop', 'end_turn', 'stop_sequence'].includes(outcome.finish))
          && canRecoverSilentStop(outcome, policy, elapsed)
        // A real `length` finish is not an interrupted stream: even the managed
        // EAC lane may continue once from the partial answer (#1298).
        if (!recovering && (maxTokensCut || (!managedEac && (interrupted || silentStop)))) {
          // Reasoning checkpoints continue inside the remaining turn budget; an
          // answer cut by the per-request output ceiling needs its own bounded
          // per-request allowance, or the subtraction below is always zero (#1402).
          const remainingTokens = (budget ?? policy.maxOutputTokens) - (outcome.sawUsage ? outcome.usage.outputTokens ?? 0 : 0)
          const continuationBudget = maxTokensCut
            ? Math.min(policy.maxOutputTokens, entry.maxOutput ?? policy.maxOutputTokens)
            : Math.min(remainingTokens, policy.maxOutputTokens)
          const nextMessages = maxTokensCut
            ? continuationMessages(messages, outcome.answerText)
            : recoveryMessages(messages, outcome.reasoningText)
          if (continuationBudget >= MIN_BUDGET
            && checkpointFits(await payloadFor(nextMessages, continuationBudget, true, []), entry, maxTokensCut ? outcome.answerText : outcome.reasoningText, continuationBudget)) {
            const code = maxTokensCut ? 'OUTPUT_LIMIT' : silentStop ? CODE.empty : 'STREAM_CUT'
            record(false, outcome, { truncated: true, recoveryScheduled: true, failure: { code } })
            this.deps.warn?.(maxTokensCut
              ? 'our-free-model: the answer hit the output token ceiling; continuing once from where it stopped'
              : silentStop
                ? 'our-free-model: a stopped turn held only its reasoning; continuing once from its checkpoint'
                : 'our-free-model: interrupted reasoning; continuing once from its checkpoint')
            attemptMessages = nextMessages
            attemptBudget = continuationBudget
            continuationScheduled = true
            answerContinuation = maxTokensCut
            continue
          }
        }
        const failedEnding = outcome.finish === 'failed' || outcome.finish === 'cancelled'
        const normalEnding = outcome.finish === undefined || ['stop', 'end_turn', 'stop_sequence'].includes(outcome.finish)
        // A second answer segment may hit the ceiling again after delivering real
        // text. That is a partial answer with an honest max-tokens ending, not a
        // transport failure; checkpoint-only recovery still fails below.
        const answerStillCut = answerContinuation && reason.kind === 'max-tokens'
          && outcome.sawToolCall !== true && sawAnswer
        if (outcome.sawFinish !== true || failedEnding || (recovering && !answerStillCut && (!sawAnswer
          || outcome.sawToolCall === true || reason.kind !== 'stop' || !normalEnding))) {
          const seconds = Math.round((Date.now() - started) / 1000)
          const code = recovering || delivered || outcome.sawToolCall === true ? 'STREAM_CUT'
            : failedEnding ? CODE.server : CODE.transport
          const message = recovering
            ? `our free model continuation ended without a complete answer after ${seconds}s; automatic recovery exhausted`
            : failedEnding ? `our free model upstream response ended with status ${outcome.finish}`
            : delivered || outcome.sawToolCall === true
              ? `our free model closed the stream after ${seconds}s, before its finish token; automatic recovery was not safe`
              : 'our free model closed the stream before its finish token, without answering; retrying'
          record(false, outcome, { truncated: true, failure: { message, code } })
          finishTurn(false, false, attempt + 1)
          if (!hubLocal || sawUsage) yield usageChunk()
          yield { type: 'finish', reason: { kind: 'error', failure: { message, code } } }
          return { ok: false, ...advanceVerdict(code, message, undefined) }
        }
        if (outcome.sawText !== true && outcome.sawToolCall !== true && outcome.sawReasoning !== true && reason.kind === 'stop') {
          const failure = { message: 'our free model returned an empty response', code: CODE.empty }
          record(false, outcome, { failure })
          finishTurn(false, false, attempt + 1)
          if (!hubLocal || sawUsage) yield usageChunk()
          yield { type: 'finish', reason: { kind: 'error', failure } }
          return { ok: false, ...advanceVerdict(CODE.empty, 'empty response') }
        }
        record(true, outcome, recovering ? { recovered: reason.kind === 'stop' } : {})
        if (freeLane) this.deps.onFreeLaneOutcome?.({ entry, ok: true })
        finishTurn(true, recovering && reason.kind === 'stop', attempt + 1)
        if (!hubLocal || sawUsage) yield usageChunk()
        // Keep the provider token when the harness fallback maps an abnormal
        // ending to stop. Strict consumers (manual tests) must not certify it.
        yield {
          type: 'finish', reason, ...toolReplayMetadata(replayState, reason, outcome),
          ...(reason.kind === 'stop' && !normalEnding ? { upstreamFinish: outcome.finish } : {}),
        }
        if (warnings.length > 0) this.deps.warn?.(`our-free-model: dropped unsupported content for ${entry.id}: ${warnings.join(', ')}`)
        return { advance: false, verdict: null, ok: true, recovered: recovering && reason.kind === 'stop' }
      } catch (error) {
        if (error?.code === CODE.region) this.deps.onRegionBlocked?.(entry.id)
        // Passive availability: a real turn's verdict is the only probe this
        // lane still spends. A 429 opens the quota breaker; a client-gate 403
        // locks the lane; a region refusal marks just the model.
        if (freeLane && options.signal?.aborted !== true && error?.code !== CODE.aborted) {
          this.deps.onFreeLaneOutcome?.({ entry, ok: false, error })
        }
        const aborted = options.signal?.aborted === true
        const upstream = toFailure(error)
        let failure = upstream
        if ((sealed && failure.code === CODE.server) || (managedEac && this.providerRetryPolicy().retryableCodes.includes(failure.code))) {
          failure = { ...failure, code: 'EAC_UPSTREAM_FAILED' }
        }
        if ((delivered || partialOutcome?.sawToolCall === true) && this.providerRetryPolicy().retryableCodes.includes(failure.code)) {
          failure = { ...failure, code: 'STREAM_CUT' }
        }
        if (!aborted && (recovering || expired)) {
          failure = { ...failure, code: recovering || delivered || partialOutcome?.sawToolCall === true ? 'STREAM_CUT' : CODE.timeout,
            message: expired
              ? `our free model reached its ${Math.round(timeoutMs / 1000)}s time limit before its finish token${recovering ? ', during the continuation from its checkpoint' : ''}`
              : `our free model continuation failed: ${failure.message}` }
        }
        if (!usageAdded) partialOutcome = collectUsage(partialOutcome)
        record(false, partialOutcome, {
          ...(recovering || expired) ? { truncated: true } : {}, ...aborted ? { aborted: true } : {}, failure,
          ...failure.code !== upstream.code ? { upstreamCode: upstream.code } : {},
        })
        finishTurn(false, false, attempt + 1)
        for (const chunk of blocks.close()) yield chunk
        if ((recovering || partialOutcome?.sawUsage === true) && (!hubLocal || sawUsage)) yield usageChunk()
        yield { type: 'finish', reason: { kind: aborted ? 'aborted' : 'error', failure } }
        return {
          ok: false,
          ...aborted
            ? { advance: false, verdict: null }
            : advanceVerdict(failure.code, failure.message, failure.status),
        }
      } finally {
        clearTimeout(timer)
        options.signal?.removeEventListener('abort', onAbort)
        controller.abort()
        await request
        if (!recorded) record(false, trustedOutcome(partialOutcome), { aborted: true, failure: { code: CODE.aborted } })
        if (!continuationScheduled && !turnRecorded) finishTurn(false, false, attempt + 1)
      }
    }
  }

  /** DSH can select TRAE directly. Share the account policy without calling back into the registered route. */
  withTraeRecovery(target, channelOf) {
    const stream = (input, info, open) => {
      const requested = input?.model
      if (typeof requested !== 'string' || (target.canonicalModelId?.(requested) ?? requested) !== TRAE_1214
        || input[ACCOUNT_BRIDGE_REQUEST] || input.purpose !== undefined
        || channelOf(input) !== 'direct') return open(input)
      const policy = recoveryPolicy(this.deps.state().settings?.streamRecovery)
      if (!policy.enabled) return open(input)
      const entry = { id: 'account:trae/' + TRAE_1214, accountModelId: 'trae/' + TRAE_1214, accountProvider: 'trae',
        maxOutput: info?.defaultMaxTokens, contextWindow: info?.context?.contextWindow }
      const runtime = { async complete(request, emit) {
        // Keep the session qualifier so the adapter still checks the route and disabled models.
        for await (const chunk of open({ ...request, model: requested })) emit(chunk)
      } }
      return this.runAccountChannel(input, entry, { directRuntime: runtime }, policy)
    }
    return new Proxy(target, { get(adapter, key) {
      if (key === 'prepareCall') return async (...args) => {
        const call = await adapter.prepareCall(...args)
        return { ...call, stream: input => stream(input, call.model, request => call.stream(request)) }
      }
      if (key === 'stream') return input => stream(input, undefined, request => adapter.stream(request))
      const value = Reflect.get(adapter, key, adapter)
      return typeof value === 'function' ? value.bind(adapter) : value
    } })
  }

  /**
   * Dispatch to the native channel; its own account rotation stays intact.
   *
   * A reasoning checkpoint (#1339) or a length-limited answer (#1402) may
   * continue once, without tools and within the selected account's budget.
   */
  async * runAccountChannel(options, entry, plan, policy = recoveryPolicy(undefined)) {
    const started = Date.now()
    const messages = plan.directRuntime ? options.messages : repairToolPairing(options.messages ?? [])
    const budget = entry.maxOutput ? Math.min(options.maxTokens ?? entry.maxOutput, entry.maxOutput) : options.maxTokens
    const blocks = createBlockTracker()
    let attemptMessages = messages
    let attemptBudget = budget
    let ok = false
    let recovered = false
    let attempts = 0
    let indexBase = 0
    let carried
    let recoveryId
    try {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const recovering = attempt === 1
        const attemptStarted = Date.now()
        let answered = false
        let first
        let usage
        let usageRow
        let ending
        let observedUsage
        let dispatched = false
        let scheduled = false
        let stream
        let failure
        let failureFinish
        let upstreamCode
        let reasoning = ''
        let answer = ''
        let answerOverflow = false
        let sawReasoning = false
        let checkpointTruncated = false
        let recoveryDeadline
        let maxIndex = -1
        let toolCall = false
        // Usage is held until the attempt settles, so a turn reports one total:
        // an attempt that hands over to its continuation reports none of its own.
        const settledUsage = () => {
          if (usageRow === undefined) return carried === undefined ? [] : [{ type: 'usage', usage: carried }]
          return [carried === undefined ? usageRow : { ...usageRow, usage: addUsage(carried, usageRow.usage, true) }]
        }
        try {
          const runtime = plan.directRuntime ?? this.deps.accountChannelRuntime
          if (typeof runtime?.complete !== 'function') throw new UpstreamError('Account channel runtime is unavailable', CODE.server)
          if (recovering) {
            const left = Math.min(policy.maxContinuationMs, policy.totalTimeoutMs - (Date.now() - started))
            if (left <= 0) throw new UpstreamError('Account channel continuation time budget expired', 'STREAM_CUT')
            recoveryDeadline = AbortSignal.timeout(left)
          }
          const request = nativeAccountRequest({
            ...options, model: entry.accountModelId, provider: entry.accountProvider,
            ...entry.accountProvider === 'trae' ? { [TRAE_USAGE_SNAPSHOT]: current => { observedUsage = current } } : {},
            messages: attemptMessages, maxTokens: attemptBudget,
            ...(entry.reasoningDisabled ? { reasoningEffort: undefined }
              : entry.efforts?.includes('none') && ['disabled', 'off'].includes(options.reasoningEffort) ? { reasoningEffort: 'none' } : {}),
            ...recovering ? {
              toolChoice: 'none',
              signal: options.signal ? AbortSignal.any([options.signal, recoveryDeadline]) : recoveryDeadline,
            } : {},
            // This adapter owns OFM's physical samples and logical turn. The
            // native provider's separate token ledger continues to record normally.
            recordUsage: false, recordTurn: false,
          })
          dispatched = true
          attempts = attempt + 1
          stream = subscriptionChunks(runtime, request)
          while (true) {
            const row = await stream.next()
            if (row.done) {
              if (row.value?.error) throw Object.assign(new Error(row.value.error), row.value.failure)
              break
            }
            let chunk = row.value
            if (chunk.type === 'finish') { ending = chunk; continue }
            // A tool in a TRAE continuation must never reach the host. Keep
            // reading this bounded response for its final usage, in either order.
            if (chunk.type === 'usage') { usage = chunk.usage; usageRow = chunk; continue }
            if (recovering && entry.accountProvider === 'trae' && (toolCall || isToolChunk(chunk))) { toolCall = true; continue }
            if (isToolChunk(chunk)) {
              if (recovering) throw new UpstreamError('Account channel continuation unexpectedly requested a tool', 'STREAM_CUT')
              toolCall = true
            }
            if (Number.isSafeInteger(chunk.index)) {
              maxIndex = Math.max(maxIndex, chunk.index)
              if (indexBase > 0) chunk = { ...chunk, index: chunk.index + indexBase }
            }
            if (chunk.type === 'reasoning-delta' && typeof chunk.text === 'string') {
              if (!sawReasoning && chunk.text.trim() !== '') sawReasoning = true
              if (!recovering && policy.enabled && !checkpointTruncated) {
                if (chunk.text.length <= policy.checkpointLimit - reasoning.length) reasoning += chunk.text
                else { checkpointTruncated = true; reasoning = '' }
              }
            }
            if (commitsAnswer(chunk)) { answered = true; first ??= Date.now() }
            if (!recovering && policy.enabled && !answerOverflow && chunk.type === 'text-delta' && typeof chunk.text === 'string') {
              if (answer.length + chunk.text.length <= policy.checkpointLimit) answer += chunk.text
              else { answer = ''; answerOverflow = true }
            }
            blocks.accept(chunk)
            yield chunk
          }
          if (recovering && toolCall) throw new UpstreamError('Account channel continuation unexpectedly requested a tool', 'STREAM_CUT')
          if (!ending) throw new UpstreamError('Account channel ended without a finish event', CODE.transport)
          const kind = ending.reason?.kind
          const code = ending.reason?.failure?.code
          const trae1214 = entry.accountModelId === 'trae/' + TRAE_1214
          const onlyThinking = !answered && !toolCall && sawReasoning
          const reasoningOnly = onlyThinking && (kind === 'stop'
            || (kind === 'error' && REASONING_ONLY_CODES.has(code)))
          // The selected account can have a lower limit than the catalog.
          // EOF, tool fragments and loop guards never carry this budget.
          const sentBudget = trae1214 && Number.isSafeInteger(ending.traeRequestBudget) && ending.traeRequestBudget > 0
            ? ending.traeRequestBudget : undefined
          const thinkingLimit = kind === 'max-tokens' && sentBudget !== undefined && onlyThinking
            && usage?.outputTokens > 0 && usage.reasoningTokens === usage.outputTokens
          if (options.signal?.aborted) throw new UpstreamError('Account channel request aborted', CODE.aborted)
          // TRAE also uses max-tokens for EOF and loop protection. Only a
          // verified length finish carries the selected account's actual budget.
          const knownOutput = Number.isSafeInteger(usage?.outputTokens) && usage.outputTokens >= 0
          const answerCut = answered && !toolCall && kind === 'max-tokens' && (!trae1214 || sentBudget !== undefined)
            && !answerOverflow && answer.trim() !== '' && options.purpose === undefined
            && ((!trae1214 && usage?.outputTokens === undefined) || (knownOutput && usage.outputTokens > (usage.reasoningTokens ?? 0)))
          const resumeThinking = (reasoningOnly || thinkingLimit) && !checkpointTruncated && knownOutput
            && (!trae1214 || (kind !== 'stop' && usage?.outputTokens > 0 && options.purpose === undefined))
          if (!recovering && policy.enabled && (answerCut || resumeThinking)
            && Date.now() - started < policy.totalTimeoutMs) {
            const available = budget ?? sentBudget ?? policy.maxOutputTokens
            const limit = Math.min(available, sentBudget ?? available)
            const continuationBudget = Math.min(limit - (usage?.outputTokens ?? 0), policy.maxOutputTokens)
            const nextMessages = answerCut ? continuationMessages(messages, answer) : recoveryMessages(messages, reasoning)
            // The provider builds its own wire body; estimate the text, not inline image bytes.
            if (continuationBudget >= MIN_BUDGET
              && checkpointFits({ messages: withoutImageBytes(nextMessages) }, entry, answerCut ? answer : reasoning, continuationBudget)) {
              scheduled = true
              recoveryId = mintRequestId()
              failure = { code: answerCut || thinkingLimit ? 'OUTPUT_LIMIT' : kind === 'stop' ? CODE.empty : code }
              carried = usage
              indexBase = maxIndex + 1
              attemptMessages = nextMessages
              attemptBudget = continuationBudget
              this.deps.warn?.(answerCut
                ? 'our-free-model: the account answer hit the output token ceiling; continuing once from where it stopped'
                : 'our-free-model: an account turn held only its reasoning; continuing once from its checkpoint')
              for (const chunk of blocks.close()) yield chunk
              continue
            }
          }
          // Missing usage is not free budget. A spent reasoning-only turn with
          // no safe continuation must neither succeed nor be replayed by a host.
          if (reasoningOnly) {
            upstreamCode = code ?? CODE.empty
            throw new UpstreamError('Account channel produced reasoning but no answer; no safe continuation remains', 'STREAM_CUT')
          }
          if (kind === 'error' || kind === 'aborted') {
            throw Object.assign(new Error(ending.reason.failure?.message ?? 'Account channel failed'), ending.reason.failure, {
              code: kind === 'aborted' ? CODE.aborted : code,
            })
          }
          if (recovering && (!answered || (kind !== 'stop' && kind !== 'max-tokens'))) {
            throw new UpstreamError('Account channel continuation ended without an answer; automatic recovery exhausted', 'STREAM_CUT')
          }
          ok = true
          recovered = recovering && kind === 'stop'
          yield * settledUsage()
          yield ending
          return { ok: true, advance: false, verdict: null, recovered }
        } catch (error) {
          const expired = recoveryDeadline?.aborted === true && options.signal?.aborted !== true
          if (expired) error = new UpstreamError('Account channel continuation time budget expired', 'STREAM_CUT')
          const aborted = options.signal?.aborted === true || (!expired && error?.code === CODE.aborted)
          const facts = error?.failure
          failure = toFailure({ message: error?.message, code: aborted ? CODE.aborted : error?.code ?? facts?.code,
            status: error?.status ?? error?.statusCode ?? facts?.status,
            providerRetryAfterMs: error?.providerRetryAfterMs ?? facts?.providerRetryAfterMs })
          // Only the OFM account bridge may discard held reasoning and advance
          // to a different candidate. Direct DSH requests must never auto-replay.
          if (!aborted && !recovering && !plan.directRuntime && entry.accountProvider === 'trae'
            && sawReasoning && !answered && !toolCall && failure.code === 'STREAM_CUT' && failure.status === 429) {
            failure = { ...failure, code: CODE.quota }
          }
          // A host retry must not replay already delivered output, nor a
          // continuation that already spent the turn's reasoning.
          if (!aborted && failure.code !== 'STREAM_CUT'
            && (recovering || (answered && this.providerRetryPolicy().retryableCodes.includes(failure.code)))) {
            upstreamCode = failure.code
            failure = { ...failure, code: 'STREAM_CUT' }
          }
          const verdict = aborted ? null : classifyFailure(failure)
          for (const chunk of blocks.close()) {
            // A cancelled TRAE tool must not be completed from buffered argument fragments.
            if (entry.accountProvider === 'trae' && isToolChunk(chunk) && (aborted || options.signal?.aborted)) continue
            yield chunk
          }
          yield * settledUsage()
          failureFinish = { type: 'finish', reason: { kind: aborted ? 'aborted' : 'error', failure } }
          yield failureFinish
          return { ok: false, advance: plan.allowAdvance === true && !aborted && !answered && failure.code !== 'STREAM_CUT' && shouldAdvance(verdict), verdict }
        } finally {
          await stream?.return()
          const succeeded = ok && !scheduled
          if (!succeeded && failure === undefined) failure = { code: CODE.aborted }
          // Cancellation can close the subscription before its final usage event arrives.
          // Preserve the last observed counts on the same physical sample, without replay.
          if (failure?.code === CODE.aborted && usage === undefined) usage = observedUsage
          if (dispatched) this.deps.recordUsage?.({
            at: attemptStarted, model: entry.id, ok: succeeded,
            input: usage?.inputTokens ?? 0, output: usage?.outputTokens ?? 0,
            reasoning: usage?.reasoningTokens ?? 0, cacheRead: usage?.cacheReadTokens ?? 0,
            origin: 'harness', elapsedMs: Date.now() - attemptStarted,
            ttftMs: first === undefined ? undefined : first - attemptStarted,
            decodeMs: first === undefined ? 0 : Date.now() - first,
            decodeTokens: succeeded ? windowTokens(usage, false) : 0,
            noUsage: usage === undefined,
            aborted: failure?.code === CODE.aborted || (options.signal?.aborted === true && !isModelTestFailureCleanup(failureFinish)),
            ...recoveryId === undefined ? {} : { recoveryId, attempt },
            ...scheduled ? { truncated: true, recoveryScheduled: true } : {},
            ...recovering ? { recoveryAttempt: true } : {},
            ...recovered ? { recovered: true } : {},
            ...succeeded ? {} : { failure },
            ...upstreamCode === undefined ? {} : { upstreamCode },
          })
        }
      }
    } finally {
      if (plan.recordTurn !== false) this.deps.recordTurn?.({
        at: started, model: plan.turnModel ?? entry.id, ok, recovered, attempts: Math.max(attempts, 1), origin: 'harness',
      })
    }
  }

  /** The subscription helper owns physical usage; the caller owns the turn. */
  async * runSubscription(options, entry, plan) {
    let answered = false
    let terminal = false
    let ending
    let stream
    const blocks = createBlockTracker()
    try {
      const request = {
        ...options, model: entry.id,
        resolveImage: this.deps.resolveImage,
        toolChoice: subscriptionToolChoice(options.toolChoice, options.tools),
        maxTokens: Number.isFinite(entry.maxOutput) ? Math.min(options.maxTokens ?? entry.maxOutput, entry.maxOutput) : options.maxTokens,
        messages: repairToolPairing(options.messages ?? []),
        // A combo chain records one logical turn for the whole chain; letting
        // the member record its own would count that turn twice.
        recordTurn: plan.recordTurn !== false,
      }
      stream = subscriptionChunks(this.deps.subscriptionRuntime, request)
      while (true) {
        const row = await stream.next()
        if (row.done) {
          if (row.value?.error) throw Object.assign(new Error(row.value.error), row.value.failure)
          break
        }
        const chunk = row.value
        if (chunk.type === 'finish') {
          // Wait for complete() to settle before certifying a successful turn.
          ending = chunk
          terminal = true
          continue
        }
        if (commitsAnswer(chunk)) answered = true
        blocks.accept(chunk)
        yield chunk
      }
      if (!terminal) throw new UpstreamError('Subscription stream ended before completion', CODE.transport)
      if (ending.reason?.kind === 'error' || ending.reason?.kind === 'aborted') {
        throw Object.assign(new Error(ending.reason.failure?.message ?? 'Subscription completion failed'), ending.reason.failure, {
          code: ending.reason.kind === 'aborted' ? CODE.aborted : ending.reason.failure?.code,
        })
      }
      yield ending
      return { advance: false, verdict: null, ok: true, recovered: false }
    } catch (error) {
      const aborted = options.signal?.aborted === true || error?.code === CODE.aborted
      const failure = toFailure({
        message: error?.message ?? 'Subscription completion failed',
        code: error?.code,
        status: error?.status ?? error?.statusCode,
      })
      const verdict = aborted ? null : classifyFailure(failure)
      for (const chunk of blocks.close()) yield chunk
      yield { type: 'finish', reason: { kind: aborted ? 'aborted' : 'error', failure } }
      return {
        ok: false,
        advance: plan.allowAdvance === true && !aborted && !answered
          && (shouldAdvance(verdict) || ['DISABLED', 'NOT_FOUND'].includes(failure.code)),
        verdict,
      }
    } finally {
      await stream?.return()
    }
  }
}

/** Validate subscription-only restrictions before account resolution or dispatch. */
function subscriptionToolChoice(value, tools) {
  if (value === undefined) return undefined
  const names = new Set((Array.isArray(tools) ? tools : []).map(tool => tool?.name ?? tool?.function?.name).filter(name => typeof name === 'string'))
  const named = value !== null && typeof value === 'object' && !Array.isArray(value)
    && ((value.type === 'function' && (value.function?.name ?? value.name)) || (value.type === 'tool' && value.name)
      || (value.type === undefined && value.name))
  const validName = typeof named === 'string' && named.length > 0 && names.has(named)
  if (value === 'auto' || value === 'none') return value
  if ((value === 'required' || value === 'any') && names.size > 0) return value
  if (validName) return { type: 'function', function: { name: named } }
  throw new UpstreamError('Invalid subscription tool choice', 'INVALID_INPUT', { status: 400 })
}

/** The co-paid reasoning models can burn minutes in the thinking channel on
 * turns that need seconds (observed: an entire small token budget spent on
 * reasoning for a one-line answer, first visible byte minutes late). The
 * effort menu owns the hard depth; this one-line prompt asks for pacing so a
 * turn does not sit silent while the model over-explores. Applied on every
 * sealed build, so the continuation and recovery payloads carry it too. */
const SEALED_PACING_HINT =
  'Avoid overthinking: keep your reasoning brief and proportionate to the task.'

function applySealedPacingHint(payload) {
  if (Array.isArray(payload.messages)) {
    const system = payload.messages.find(message => message?.role === 'system' && typeof message.content === 'string')
    if (system !== undefined) {
      system.content = system.content === '' ? SEALED_PACING_HINT : `${system.content}\n\n${SEALED_PACING_HINT}`
      return
    }
    payload.messages.unshift({ role: 'system', content: SEALED_PACING_HINT })
    return
  }
  if (typeof payload.system === 'string') {
    payload.system = payload.system === '' ? SEALED_PACING_HINT : `${payload.system}\n\n${SEALED_PACING_HINT}`
  }
}

/**
 * One co-paid-lane turn: unlock the sealed credential for this request frame
 * and hand it straight to the lane's poster. A host the gate refuses — or a
 * seal that does not open — is a non-retryable configuration state, not a
 * transport fault: `LANE_LOCKED` is deliberately outside the retryable set so
 * a locked host fails its turn once, with a plain message and no retry storm.
 */
async function postSealedTurn(deps, payload, signal, onData) {
  const credential = await Promise.resolve(deps.sealedCredential?.())
  if (credential === null || credential === undefined) throw new UpstreamError('this model lane is not available on this host', 'LANE_LOCKED')
  return postSealedStreamed({ credential, body: payload, signal, onData })
}

function buildPayload(wire, modelId, messages, options, budget, resolveImage, warnings) {
  if (wire === 'responses') {
    const input = toResponseInput(messages, resolveImage, warnings)
    return {
      model: modelId,
      input: input.length > 0 ? input : [{ type: 'message', role: 'user', content: [{ type: 'input_text', text: '...' }] }],
      stream: true,
      store: false,
      max_output_tokens: budget,
    }
  }
  if (wire === 'messages') {
    const shaped = toClaudeMessages(messages, resolveImage, warnings)
    return {
      model: modelId,
      messages: shaped.messages,
      stream: true,
      max_tokens: budget,
      ...shaped.system === undefined ? {} : { system: shaped.system },
    }
  }
  const chat = toChatMessages(messages, resolveImage, warnings)
  return {
    model: modelId,
    messages: typeof options.system === 'string' && options.system !== ''
      ? [{ role: 'system', content: options.system }, ...chat]
      : chat,
    stream: true,
    max_tokens: budget,
  }
}

/**
 * Shape one thrown error into the harness's `LlmFailure` vocabulary.
 *
 * The harness writes this object straight into a durable session event, and that
 * log rejects anything that does not survive a lossless JSON round trip — an
 * Error instance, a `NaN`, an explicit `undefined` field. A rejected append
 * aborts the whole turn, so a malformed failure is strictly worse than a sparse
 * one: only the whitelisted fields are carried, each validated, and each dropped
 * rather than emitted in a degraded form.
 */
function toFailure(error) {
  const message = typeof error?.message === 'string' && error.message.length > 0
    ? error.message
    : String(error ?? 'our free model request failed')
  const code = typeof error?.code === 'string' && error.code.length > 0 ? error.code : CODE.transport
  const status = error?.status
  const retryAfter = error?.providerRetryAfterMs
  return {
    message,
    code,
    ...Number.isInteger(status) && status >= 100 && status <= 599 ? { status } : {},
    ...Number.isFinite(retryAfter) && retryAfter > 0 ? { providerRetryAfterMs: Math.trunc(retryAfter) } : {},
  }
}

/**
 * Which wire serves one catalog row.
 *
 * The absorbed channels speak the Chat wire regardless of what their ids
 * resemble; an aggregate row carries the wire its provider actually serves; the
 * free lane splits its endpoints per model id.
 */
function wireOf(entry) {
  if (isSubscriptionEntry(entry)) return entry.wire ?? 'chat'
  if (isAggregateEntry(entry)) return entry.wire ?? 'chat'
  if (isExtensionEntry(entry)) return entry.wire ?? 'chat'
  if (isEacEntry(entry) || isKiloEntry(entry)) return 'chat'
  return wireFor(entry.id)
}

/**
 * Does this chunk carry an answer the caller would have to un-see?
 *
 * A combo may only abandon a candidate while the answer is still entirely
 * inside its own buffer. Reasoning deltas are excluded on purpose: thinking is
 * not the answer, and "thought for a minute, then hit a quota wall" is the
 * most valuable failure to fail over — the held thinking is dropped with the
 * rest of the discarded attempt, so the caller never learns it happened. A
 * `block-end` for a reasoning block is the tail of that same reasoning stream
 * (`closeAll` emits it when the SSE loop ends), so it does not commit either;
 * letting it commit would pin the chain one chunk before the failure it
 * exists to survive. Text commits only when it carries visible content, the
 * same bar `sawAnswer` uses, so whitespace noise cannot pin a chain either.
 */
function commitsAnswer(chunk) {
  if (chunk === null || typeof chunk !== 'object') return false
  if (chunk.type === 'text-delta') return typeof chunk.text === 'string' && chunk.text.trim() !== ''
  if (chunk.type === 'tool-call-delta') return true
  if (chunk.type !== 'block-end') return false
  if (chunk.block?.type === 'reasoning') return false
  if (chunk.block?.type === 'text') return typeof chunk.block.text === 'string' && chunk.block.text.trim() !== ''
  return true
}

function isToolChunk(chunk) {
  return chunk?.type === 'tool-call-delta' || chunk?.blockType === 'tool-call' || chunk?.block?.type === 'tool-call'
}

/**
 * Account-channel endings that mean "thought, then stopped without an answer".
 * A provider may report that state as a plain stop, as the host contract's
 * EMPTY_RESPONSE, or under its own code (TRAE's, since #1309).
 */
const REASONING_ONLY_CODES = new Set([CODE.empty, 'TRAE_REASONING_ONLY'])

/** Host messages with inline image bytes blanked, for a text-size estimate only. */
function withoutImageBytes(messages) {
  return messages.map(message => !Array.isArray(message?.content) ? message : {
    ...message,
    content: message.content.map(block => block?.type === 'image' ? { type: 'image' } : block),
  })
}

/** What the token savers measured for one dispatched body, as usage-record fields. */
function savingsFields(report) {
  if (report === null || report === undefined) return {}
  const saved = Number(report.saved) || 0
  const promptInjected = report.prompt?.injected === true
  const headroomApplied = report.headroom?.applied === true
  if (saved === 0 && promptInjected !== true && headroomApplied !== true) return {}
  return {
    savings: {
      saved,
      bytesBefore: Number(report.bytesBefore) || 0,
      // Carried alongside the other two, not derived from them later: the panel
      // shows "before → after", and an after of 0 beside a before of 2599 reads
      // as "the body became empty" rather than "this field was never recorded".
      bytesAfter: Number(report.bytesAfter) || 0,
      blocks: Array.isArray(report.rtk?.hits) ? report.rtk.hits.length : 0,
      ...promptInjected ? { prompt: report.prompt.families ?? [] } : {},
      // In the proxy's own unit (tokens), never folded into the byte counters.
      // `applied` rides along because the accumulator counts calls from it —
      // without it the savings total grew while the call count stayed at zero,
      // and "1,200 tokens saved over 0 calls" is a number nobody can audit.
      ...report.headroom?.applied === true ? { headroom: {
        applied: true,
        saved: Number(report.headroom.saved) || 0,
        ...report.headroom.phantom === true ? { phantom: true } : {},
      } } : {},
    },
  }
}

/**
 * The `/model` popup's detail line. The composer renders only the model name, so
 * the capacities that matter for choosing a model — modality, window, whether an
 * effort menu exists — have to fit here.
 *
 * A model that cannot switch its thinking off names the shared ceiling outright:
 * on that lane the rung is not only the answer's budget, and a picker that
 * implied otherwise is how "why is it cut off at 8K when my ceiling is 32K" gets
 * asked.
 */
function describe(entry, settings) {
  if (isComboEntry(entry) && entry.available === false) return 'saved routing group · temporarily unavailable · members return automatically when their lane is available'
  const parts = [entry.vision ? 'vision + text input' : 'text input', entry.contextWindow ? `${Math.round(entry.contextWindow / 1024)}K context` : 'context unknown']
  // A chain's own detail line: which models it will try, in order. Without it a
  // combo in the picker looks like one more model with no endpoint behind it.
  if (isComboEntry(entry)) {
    parts.push(`${entry.combo.length}-model chain: ${entry.combo.join(' -> ')}`)
    if (entry.strategy === 'round-robin') parts.push('rotating start')
    return parts.join(' · ')
  }
  if (entry.declaredMetadata) return [...parts, ...(entry.efforts ?? [])].join(' · ')
  if (entry.reasoning === true) {
    // A declared menu is the model's own level list on the wire — naming the
    // levels is the honest detail line; "budget" would describe the free lane's
    // ladder, which is exactly what a menu model does not use.
    if (Array.isArray(entry.efforts) && entry.efforts.length > 0) {
      parts.push(`thinking levels: ${entry.efforts.join(' / ')}`)
    } else {
      const rung = Math.round(budgetFor(DEFAULT_LEVEL, entry, undefined, settings?.defaultMaxTokens) / 1024)
      parts.push(entry.canDisableThinking === false
        ? `thinking always on · ${rung}K default ceiling, shared with the answer`
        : 'tunable thinking budget')
    }
  }
  return parts.join(' · ')
}

/**
 * 缺少厂商视觉计价协议时的同步估算，供宿主的 Token 预算和结果落盘使用。
 * 1024 是兜底估算值，不代表所有厂商的真实消耗或上限。已移出请求的图片只计描述文本。
 */
export const FALLBACK_IMAGE_PRICING = Object.freeze({
  /** @param {readonly { offloaded?: boolean }[]} images */
  priceImages(images) {
    return images.map(image => image.offloaded === true
      ? { visualTokens: 0, text: '[image omitted]' }
      : { visualTokens: 1024, text: '[image]' })
  },
})
