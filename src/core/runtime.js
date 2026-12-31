import { migrateEacSettings, pausedEntry, pausedRouteIds } from '../eac-compat.js'
import fs from 'node:fs'
import path from 'node:path'
import { FreeModelAdapter, ROUTE_MAIN, ROUTE_REGION, accountChannelCatalog } from '../adapter.js'
import { buildCatalog, buildEacCatalog, buildKiloCatalog, catalogFamilyKeys, freeListingRows, isEacEntry, isKiloEntry, parseListing, reviveKiloCatalog } from '../catalog.js'
import { bindProviderLifetime, discoverModels, currentMetadata, buildAggregateCatalog, isAggregateEntry } from '../aggregate.js'
import { routingHealth } from '../health-stats.js'
import { autoComboDraft, buildComboCatalog, isComboEntry, normalizeCombos, pruneRotation } from '../combos.js'
import { JsonStore, SETTINGS_INITIAL, STATS_INITIAL, buildModelVisibility, migrateStats, pruneDays, recordTurn, recordUsage, isModelHidden } from '../store.js'
import { STATE, detectEgress, probeCatalog } from '../probe.js'
import { CODE, UpstreamError, getJson } from '../http.js'
import { runModelTest, modelAvailability } from '../model-test.js'
import { DEFAULT_LEVEL, defaultEffortFor, hasDeclaredEffortMenu, resolveLevel } from '../effort.js'
import { fetchSealedListing } from '../eac.js'
import { fetchKiloListing } from '../kilo.js'
import { sessionForConversation } from '../upstream.js'
import { createForwardCompletion, publicModelRows } from './completion.js'
import { isSubscriptionEntry, subscriptionCatalog } from '../subscription-adapter.js'

const FALLBACK_CATALOG = buildCatalog([
  'deepseek-v4.1-flash-free', 'glm-5.3-flash-free', 'mimo-v2.6-flash-free',
  'nemotron-3.5-lightning-free', 'nemotron-3.5-super-vl-free', 'flint-40b-free',
])

/**
 * Select the rows one probe round may touch.
 *
 * `all` is the opt-in auto-probe path: every free-lane row, in catalog order,
 * so a round actually walks the roster instead of pinning the head forever.
 * The manual path keeps its one-model contract (#708).
 */
export function probeTargetsFor(models, onlyModel, all = false) {
  const probeable = models.filter(entry => !entry.channel && !isComboEntry(entry))
  if (typeof onlyModel === 'string' && onlyModel !== '') return probeable.filter(entry => entry.id === onlyModel)
  if (all === true) return probeable
  const pinned = probeable.filter(entry => entry.pinned === true).slice(0, 1)
  return pinned.length > 0 ? pinned : probeable.slice(0, 1)
}

/**
 * The free lane's quota breaker default (issue #708/#767): the upstream counts
 * usage per egress IP and answers an exhausted one with `FreeUsageLimitError`
 * and a `Retry-After` of hours. When a response carries no usable
 * `Retry-After`, the lane assumes this window rather than re-asking.
 */
const LANE_QUOTA_DEFAULT_MS = 6 * 60 * 60 * 1000

/**
 * How long a breaker may refuse traffic on one `Retry-After`'s word.
 *
 * The header is attacker-adjacent data: it arrives from the upstream, but also
 * from any CDN, WAF or proxy in front of it, and `Date.now() + retryAfter` was
 * taken at face value. Measured 2026-11-22: one 429 carrying `Retry-After:
 * 70411` opened a 19.6-hour window on an exit that answered 200 seventeen
 * minutes later — and because the gate sits in front of every request, that
 * lock was self-fulfilling for the rest of the day.
 *
 * 30 minutes is the same ceiling `src/route/classify.js` already applies to
 * this exact header (`MAX_PROVIDER_COOLDOWN_MS`). Being wrong here is cheap:
 * the worst case is one refused request that finds the wall still standing and
 * re-opens the window. Being wrong the other way costs the user a day.
 */
const LANE_QUOTA_MAX_MS = 30 * 60 * 1000

/** Clamp an upstream-requested window into `(0, LANE_QUOTA_MAX_MS]`. */
function laneWindowFor(retryAfterMs) {
  const asked = Number(retryAfterMs)
  if (!Number.isFinite(asked) || asked <= 0) return LANE_QUOTA_DEFAULT_MS
  return Math.min(Math.trunc(asked), LANE_QUOTA_MAX_MS)
}

/** 路径由产品入口决定；核心不解析 DSH_HOME，也不发现宿主服务。 */
export function createRuntimeStores({ dataDir, logger = console }) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) {
    throw new TypeError('dataDir must be an absolute path')
  }
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  const open = (file, initial, migrate) => new JsonStore(path.join(dataDir, file), structuredClone(initial), {
    log: message => logger.warn?.(message),
    migrate,
  })
  // Seed the recommended combo only for a genuinely fresh install. Existing
  // settings files that predate combos must not gain a new advertised model
  // merely because a new default was added to SETTINGS_INITIAL; user edits to
  // an existing `combos` field still win through JsonStore's normal merge.
  const settingsInitial = structuredClone(SETTINGS_INITIAL)
  const settingsPath = path.join(dataDir, 'settings.json')
  if (fs.existsSync(settingsPath)) settingsInitial.combos = []
  const settings = new JsonStore(settingsPath, settingsInitial, {
    migrate: migrateEacSettings,
    log: message => logger.warn?.(message),
  })
  const stats = open('stats.json', STATS_INITIAL, migrateStats)
  const availability = open('availability.json', { version: 1, at: 0, egress: null, results: {} })
  const catalogStore = open('catalog.json', { version: 1, at: 0, entries: FALLBACK_CATALOG.map(entry => entry.id) })
  return {
    settings, stats, availability, catalogStore,
    dispose() {
      settings.dispose(); stats.dispose(); availability.dispose(); catalogStore.dispose()
    },
  }
}

/**
 * 两个产品共同使用的模型运行时。宿主仅注入能力，不传入 Cordis ctx。
 * 创建不启动网络任务；入口先绑定本地监听器，再决定何时刷新和探测。
 * Optional subscriptionRuntime supplies catalog() and complete(request, onChunk);
 * its helper owns accounting. Call syncAggregateCatalog() after account mutations.
 */
export function createModelRuntime({
  settings, stats, availability, catalogStore,
  logger = console,
  attributionUserAgent = 'our-free-model',
  resolveImage,
  sealedCredential = () => null,
  onSealedUnavailable = () => {},
  onSealedStarRequired = () => {},
  onTopology = () => {},
  eacAccess = null,
  readCatalogAccess,
  subscriptionRuntime,
  accountChannelRuntime,
  extensionRuntime = null,
}) {
  let catalog = materializeCatalog(catalogStore.get().entries ?? [])
  // Keep directory capability rows across restarts, while accepting the bare
  // ids cached by older versions and rejecting their old stringification bug.
  let sealedCatalog = sealedCredential() === null ? [] : buildEacCatalog(
    (catalogStore.get().sealIds ?? []).filter(row => {
      const id = typeof row === 'string' ? row : row?.id
      return typeof id === 'string' && id !== '' && !id.includes('[object ')
    }),
  )
  let kiloCatalog = reviveKiloCatalog(catalogStore.get().kiloRows)
  /** The aggregate lane: one row per enabled provider/model the user configured.
   *  Derived from settings, not from a listing, so it is rebuilt on every merge. */
  let aggregateCatalog = []
  let accountEntries = accountChannelCatalog(accountChannelRuntime)
  let subscriptionEntries = []
  /** The virtual rows a combo contributes; rebuilt last, after every real lane. */
  let comboCatalog = []
  let paused = new Set()
  /** The extension lane: rows served by installed, enabled channel extensions. */
  let extensionCatalog = []
  /** The directory-confirmed full ids that may share a hidden-model family. */
  let familyKeysById = new Map()
  /** The free lane's own roster: the base every other lane is merged onto. */
  let freeCatalog = catalog
  let egress = availability.get().egress ?? null
  let gatewayLatency = { ms: 0, at: 0 }
  let disposed = false
  let providerLifetime
  const lifetime = new AbortController()
  let egressGeneration = 0

  /**
   * Rebuild the merged catalog from its parts, in precedence order.
   *
   * Rebuilt rather than appended to, because every one of these lists can shrink:
   * a provider the user switched off, a chain whose head was removed, a Kilo
   * model that went paid. Appending only ever grew the view, so a removed row
   * stayed dialable until the next full listing round happened to reset it.
   *
   * Combos come last on purpose — a chain's links have to already exist as real
   * rows, which is also what makes `buildComboCatalog` drop a link that is gone
   * instead of keeping a hopeful placeholder.
   */
  const rebuildCatalog = () => {
    // An extension that `replaces` a built-in lane takes its ids over, so the
    // lane it replaced must stand down or every model would appear twice.
    const replacedLane = extensionRuntime?.replacesLane ?? null
    const laneStandsDown = entry => replacedLane === 'kilo' && isKiloEntry(entry)
    const seen = new Set()
    const merged = []
    const candidates = []
    for (const entry of [...freeCatalog, ...sealedCatalog, ...kiloCatalog, ...aggregateCatalog, ...extensionCatalog, ...subscriptionEntries, ...accountEntries]) {
      if (entry === null || entry === undefined || laneStandsDown(entry)) continue
      candidates.push(entry)
      if (seen.has(entry.id)) continue
      seen.add(entry.id)
      merged.push(entry)
    }
    const combos = normalizeCombos(settings.get().combos)
    // Inspect the saved graph before resolving missing links. Never turn a
    // mixed chain into a working route to only the remaining provider.
    paused = pausedRouteIds(combos, merged)
    comboCatalog = buildComboCatalog(combos, merged, paused)
    pruneRotation(comboCatalog)
    for (const entry of comboCatalog) {
      candidates.push(entry)
      if (seen.has(entry.id)) continue
      seen.add(entry.id)
      merged.push(entry)
    }
    familyKeysById = catalogFamilyKeys(candidates)
    catalog = merged.filter(row => !paused.has(row.id))
  }
  const mergeCatalogs = () => {
    aggregateCatalog = buildAggregateCatalog(settings.get().aggregate ?? {})
    subscriptionEntries = subscriptionCatalog(subscriptionRuntime)
    accountEntries = accountChannelCatalog(accountChannelRuntime)
    extensionCatalog = extensionRuntime === null ? [] : extensionRuntime.catalog ?? []
    rebuildCatalog()
  }
  mergeCatalogs()
  const state = () => {
    const settingsSnapshot = settings.get()
    const memberCatalog = catalog, usage = stats.get()
    let health
    let latency
    const visibility = buildModelVisibility(settingsSnapshot, familyKeysById)
    return {
      catalog,
      membership: computeMembership(catalog, availability.get(), settingsSnapshot, visibility),
      settings: settingsSnapshot,
      visibility,
      attributionUserAgent,
      lane: laneRow(),
      routing: {
        paused,
        quota: subscriptionRuntime?.routingQuota?.() ?? {},
        // Resolve once, only if a strategy or an explicit preview needs it.
        get health() {
          return health ??= routingHealth(usage, memberCatalog, accountChannelRuntime?.state?.()?.accounts)
        },
        usage: Object.fromEntries(catalog.map(row => [row.id, usage.models?.[row.id]?.calls ?? 0])),
        // Average first-token latency per model, from the day buckets the
        // usage ledger already keeps. The `fast` strategy ranks by this.
        get latency() {
          return latency ??= (() => {
            const totals = new Map()
            for (const day of Object.values(usage?.days ?? {})) {
              for (const [id, row] of Object.entries(day?.models ?? {})) {
                const samples = Number(row?.ttftSamples) || 0
                if (samples <= 0) continue
                const current = totals.get(id) ?? { ms: 0, samples: 0 }
                current.ms += Number(row?.ttftMs) || 0
                current.samples += samples
                totals.set(id, current)
              }
            }
            return Object.fromEntries(catalog.map(row => {
              const current = totals.get(row.id)
              return [row.id, current ? Math.round(current.ms / current.samples) : null]
            }).filter(([, value]) => value !== null))
          })()
        },
      },
    }
  }
  const emitTopology = () => { if (!disposed) onTopology() }

  // ── the free lane's quota breaker and passive availability (#708/#767) ──────
  /**
   * The upstream counts the free tier per egress IP, and a burned one answers
   * every request — any model, any session — with `FreeUsageLimitError` and a
   * `Retry-After` of hours. Before the breaker, the lane learned this by
   * spending probes against the wall; now the wall is recorded once, from real
   * traffic, and every later request is refused locally until the window ends.
   * `state`:
   *   - `ok`      — no verdict against the current exit.
   *   - `quota`   — a real 429; `retryAt` is when the window ends.
   *   - `locked`  — the client gate (`FreeTierError`): no window, waiting
   *                 cannot help; a lane-exit change clears it.
   * An egress change clears the state either way: a new exit is a new bucket.
   */
  function laneRow() {
    return availability.get().lane ?? null
  }
  function setLaneState(laneState, extra = {}) {
    availability.edit(value => ({ ...value, lane: { state: laneState, at: Date.now(), ...extra } }))
    availability.flush()
    emitTopology()
  }
  function laneGate() {
    const lane = laneRow()
    if (!lane || lane.state === 'ok' || lane.state === undefined) return { ok: true }
    if (lane.state === 'quota') {
      if (!Number.isFinite(lane.retryAt) || lane.retryAt <= Date.now()) return { ok: true }
      // Clamp on read as well as on write. A window recorded by an older build
      // (or by this one before the cap existed) is already on disk, and the cap
      // is worthless if it only governs new verdicts: measured 2026-11-22, one
      // such row refused every request for 19.6 hours while the upstream was
      // answering 200. `at` is when the verdict was taken, so the effective
      // deadline is at most `LANE_QUOTA_MAX_MS` after it.
      const recorded = Number.isFinite(lane.at) ? lane.at : lane.retryAt
      const retryAt = Math.min(lane.retryAt, recorded + LANE_QUOTA_MAX_MS)
      if (retryAt <= Date.now()) return { ok: true }
      return { ok: false, state: 'quota', retryAt, since: lane.at, message: lane.message ?? '' }
    }
    if (lane.state === 'locked') {
      return { ok: false, state: 'locked', since: lane.at, message: lane.message ?? '' }
    }
    return { ok: true }
  }
  function clearLaneBreaker() {
    const lane = laneRow()
    if (!lane || lane.state === 'ok') return false
    setLaneState('ok')
    return true
  }
  function recordPassiveResult(model, resultState, extra = {}) {
    availability.edit(value => ({
      ...value,
      results: {
        ...value.results,
        [model]: { ...(value.results?.[model] ?? {}), state: resultState, source: 'passive', at: Date.now(), ...extra },
      },
    }))
    availability.flush()
  }
  function noteFreeLaneOutcome({ entry, ok, error } = {}) {
    if (disposed || !entry || entry.channel) return
    if (ok === true) {
      // A real success is the strongest signal the lane is open: clear any
      // breaker and record the model available from live traffic.
      const lane = laneRow()
      if (lane && lane.state !== 'ok') setLaneState('ok')
      recordPassiveResult(entry.id, STATE.available)
      return
    }
    const code = error?.code
    if (code === CODE.quota) {
      const retryAt = Date.now() + laneWindowFor(error?.providerRetryAfterMs)
      setLaneState('quota', { retryAt, message: String(error?.message ?? 'free usage limit reached').slice(0, 300) })
      recordPassiveResult(entry.id, STATE.throttled)
      return
    }
    if (code === CODE.laneLocked) {
      setLaneState('locked', { message: String(error?.message ?? 'the free tier answers this client only').slice(0, 300) })
      recordPassiveResult(entry.id, STATE.unavailable)
      return
    }
    if (code === CODE.region) recordPassiveResult(entry.id, STATE.regionBlocked)
  }

  const sessionFor = seed => sessionForConversation(seed, { storePath: typeof settings.file === 'string' ? path.join(path.dirname(settings.file), 'session-map.json') : undefined })
  const adapter = new FreeModelAdapter({
    sessionForConversation: sessionFor,
    state,
    resolveImage,
    subscriptionRuntime,
    accountChannelRuntime,
    sealedCredential,
    extensionRuntime,
    eacAccess,
    readCatalogAccess,
    recordUsage: record => {
      if (disposed) return
      recordUsage(stats, record)
      stats.edit(value => pruneDays(value, 120))
    },
    recordTurn: record => { if (!disposed) recordTurn(stats, record) },
    warn: message => logger.warn?.(message) ?? logger.log?.(message),
    freeLaneGate: laneGate,
    onFreeLaneOutcome: noteFreeLaneOutcome,
    onRegionBlocked: modelId => { if (!disposed) recordPassiveResult(modelId, STATE.regionBlocked) },
    // Automatic probing is disabled by owner policy: a region refusal from a
    // real turn stays a turn failure and never fires a background probe.
  })

  // 手动强制刷新不能借用一个因限流而跳过探测的普通刷新。
  let catalogRefresh = null
  let catalogRefreshForced = false
  let catalogRefreshProbed = false
  let catalogRefreshAutoProbe = false
  let catalogRefreshPeriodic = false
  async function refreshCatalog(opts) {
    // Automatic probing is opt-in: `probe` defaults to false, and only the
    // settings-backed `autoProbe` caller or an explicit manual action asks for
    // it. The manual path remains one model.
    const { probe = false, autoProbe = false, force = false, report = false, throttleListing = false, periodic = false } = opts ?? {}
    const shouldProbe = probe === true || autoProbe === true
    // 管理接口按需取本轮结果，其他调用仍返回模型数组。
    const result = value => report ? value : value.catalog
    if (disposed) return result({ catalog, sources: {} })
    while (catalogRefresh !== null) {
      const shared = catalogRefresh
      const sharedForced = catalogRefreshForced
      const sharedProbed = catalogRefreshProbed
      const sharedAutoProbe = catalogRefreshAutoProbe
      const sharedPeriodic = catalogRefreshPeriodic
      const value = await shared
      if (disposed || ((!force || sharedForced) && (!shouldProbe || sharedProbed)
        && (!autoProbe || sharedAutoProbe) && (periodic || !sharedPeriodic))) return result(value)
    }
    const run = refreshCatalogOnce({ probe: shouldProbe, autoProbe, force, throttleListing, periodic })
    catalogRefresh = run
    catalogRefreshPeriodic = periodic
    catalogRefreshForced = force
    catalogRefreshProbed = shouldProbe
    catalogRefreshAutoProbe = autoProbe
    try { return result(await run) } finally {
      if (catalogRefresh === run) {
        catalogRefresh = null; catalogRefreshForced = false; catalogRefreshProbed = false
        catalogRefreshAutoProbe = false
      }
    }
  }

  /** The listing GET is cheap but not free of the upstream's attention; a
   * fresh roster within this window keeps the refresh button honest without
   * re-asking the gateway (the probe-like churn issue #708 complained about). */
  const LISTING_MIN_INTERVAL_MS = 10 * 60_000
  let lastListingAt = 0
  // A failed request can leave a previous listing's throttle window open.
  let lastListingOk = false
  async function refreshCatalogOnce({ probe, autoProbe, force, throttleListing, periodic }) {
    const sources = {}
    if (throttleListing === true && !force && Date.now() - lastListingAt < LISTING_MIN_INTERVAL_MS && freeCatalog.length > 0) {
      sources.free = { ok: lastListingOk, count: freeCatalog.length, skipped: 'recent' }
    } else {
      let rows = []
      try {
        rows = freeListingRows(parseListing(await fetchListing()))
        lastListingAt = Date.now()
      } catch (error) {
        if (!disposed) logger.warn?.(`our-free-model: model listing refresh failed (${error?.message ?? error}); keeping the cached catalog`)
      }
      if (disposed) return { catalog, sources }
      // A paid-only listing is as unusable as an empty response.
      lastListingOk = rows.length > 0
      if (lastListingOk) {
        // Use the same bounded rows for the live view and the persisted cache.
        freeCatalog = buildCatalog(rows)
        const at = Date.now()
        catalogStore.update({ at, entries: rows })
        catalogStore.flush()
        settings.update({ catalogSyncedAt: at })
      } else {
        freeCatalog = materializeCatalog(catalogStore.get().entries ?? [])
      }
      sources.free = { ok: lastListingOk, count: freeCatalog.length }
    }
    if (!periodic) sources.sealed = await refreshSealedRoster()
    if (disposed) return { catalog, sources }
    sources.kilo = { ok: await refreshKiloRoster(), count: kiloCatalog.length }
    if (disposed) return { catalog, sources }
    const section = settings.get().aggregate
    if (section?.enabled) await Promise.all(Object.entries(section.providers ?? {}).map(async ([id, value]) => {
      if (id === 'eac_models' || !value?.enabled || value.managedLocal || (!value.modelMetadata && !value.discovered?.length)) return
      const generation = providerLifetime?.(id, value)
      const snapshot = await discoverModels(section, id, { signal: lifetime.signal, force, lifetime: generation })
      const latest = settings.get().aggregate
      const current = latest?.providers?.[id]
      if (disposed || !snapshot || snapshot === currentMetadata(id, value) || !current) return
      if (current !== value && (!generation || providerLifetime(id, current) !== generation ||
        current.modelMetadata !== value.modelMetadata || current.discovered !== value.discovered)) return
      const updated = { ...current, discovered: snapshot.rows.map(row => row.id), modelMetadata: snapshot }
      settings.update({ aggregate: { ...latest, providers: { ...latest.providers, [id]: updated } } })
      settings.flush?.()
    }))
    if (typeof accountChannelRuntime?.refresh === 'function') {
      try { await accountChannelRuntime.refresh() }
      catch (error) { logger.warn?.(`our-free-model: account catalog refresh failed (${error?.message ?? error})`) }
    }
    if (disposed) return { catalog, sources }
    mergeCatalogs()
    // #1249: a manual round probes one model (#708); auto-probe walks the
    // roster. Either way the caller needs the verdict, or why nothing was
    // probed, to tell the user what actually happened.
    const probed = probe ? await refreshAvailability(force, autoProbe === true
      ? { all: true, source: 'auto' } : undefined) : undefined
    emitTopology()
    return probe ? { catalog, sources, probe: probed } : { catalog, sources }
  }

  let sealedTimer
  let sealedRefresh
  function startSealedRefresh() {
    if (disposed || sealedTimer !== undefined) return
    sealedTimer = setInterval(() => {
      void refreshSealedLane().catch(() => {
        if (!disposed) logger.warn?.('our-free-model: periodic EAC listing refresh failed')
      })
    }, 30 * 60_000)
    sealedTimer.unref?.()
  }

  function refreshSealedRoster() {
    const credential = sealedCredential()
    if (credential === null) {
      sealedRefresh = undefined
      sealedCatalog = []
      onSealedUnavailable()
      return { ok: true, count: 0, skipped: true }
    }
    if (sealedRefresh && sealedRefresh.userToken === credential.userToken && sealedRefresh.base === credential.base) return sealedRefresh.promise
    const active = { base: credential.base, userToken: credential.userToken }
    sealedRefresh = active
    active.promise = loadSealedRoster(credential, active).finally(() => {
      if (sealedRefresh === active) sealedRefresh = undefined
    })
    return active.promise
  }

  async function loadSealedRoster(credential, active) {
    const stale = () => sealedRefresh !== active || (Object.hasOwn(credential, 'userToken') && sealedCredential()?.userToken !== credential.userToken)
    try {
      // Preserve per-model context/output/image metadata, including in the
      // persisted cache; reducing this to ids loses capabilities after reboot.
      const listing = await fetchSealedListing(credential, { signal: lifetime.signal })
      const rows = parseListing(listing)
      if (disposed) return
      // 独立应用授权变更时，旧账号正在返回的清单不得覆盖新状态。
      if (stale()) return { ok: false, count: sealedCatalog.length, skipped: true }
      const next = buildEacCatalog(rows)
      if (next.length === 0 && listing.data.length !== 0) return { ok: false, count: sealedCatalog.length }
      sealedCatalog = next
      catalogStore.update({ sealIds: rows })
      return { ok: true, count: sealedCatalog.length }
    } catch (error) {
      if (disposed) return
      if (stale()) return { ok: false, count: sealedCatalog.length, skipped: true }
      if (error?.code === CODE.starRequired) onSealedStarRequired()
      if (error?.code === CODE.credential) {
        sealedCatalog = []
        catalogStore.update({ sealIds: [] })
        logger.warn?.('our-free-model: the sealed lane refused its credential; its models are hidden until it is accepted again')
        return { ok: false, count: 0 }
      }
      logger.warn?.(`our-free-model: sealed lane listing failed (${error?.code ?? 'unknown'}); keeping its cached roster`)
      return { ok: false, count: sealedCatalog.length }
    }
  }

  async function refreshSealedLane() {
    if (disposed) return
    await refreshSealedRoster()
    if (disposed) return
    // The rebuild in `mergeCatalogs` drops a stale roster on its own: a closed
    // lane's rows vanish without a filter pass over the merged view.
    mergeCatalogs()
    emitTopology()
  }

  async function refreshKiloRoster() {
    try {
      const payload = await fetchKiloListing({ signal: lifetime.signal })
      if (disposed) return
      if (payload?.error || !Array.isArray(payload?.data)) throw new Error('invalid Kilo model listing')
      kiloCatalog = buildKiloCatalog(payload.data)
      catalogStore.update({ kiloRows: kiloCatalog })
      return true
    } catch (error) {
      if (!disposed) logger.warn?.(`our-free-model: Kilo channel listing failed (${error?.code ?? error?.message ?? 'unknown'}); keeping its cached roster`)
      return false
    }
  }

  async function fetchListing() {
    if (disposed) return { data: [] }
    const started = Date.now()
    const listing = await getJson('/inference/v1/models', {
      session: sessionFor('catalog:our-free-model'),
      attributionUserAgent,
      signal: lifetime.signal,
    })
    if (!disposed) gatewayLatency = { ms: Date.now() - started, at: Date.now() }
    return listing
  }

  let probeRound = null
  let probeRoundGeneration = 0
  let probeBackoffUntil = 0
  /**
   * One probe, one model — never a round.
   *
   * Before 2.8.1 a manual reprobe pinged every free model (concurrency 2), and
   * the upstream counts those the same as real turns: one button press spent
   * the lane's whole per-IP window (issue #708). Since then availability is
   * learned passively from real traffic, and the only probe left is this one:
   * the model the caller names, or the pinned head of the roster. The quota
   * breaker refuses the probe while a window is open — checking again cannot
   * change the answer, only spend the exit's next window sooner.
   */
  async function runProbeRound(onlyModel, { all = false, source = 'manual' } = {}) {
    const generation = egressGeneration
    // The absorbed channels get no per-model probes: their verdicts would be
    // spent against a different gateway than the one that serves them, and a
    // roster the listing named is advertised as-is. The aggregate lane is
    // excluded for a sharper reason — a probe there is a *real request to a
    // provider the user pays for*. A combo is excluded because it has no
    // endpoint of its own.
    const targets = probeTargetsFor(catalog, onlyModel, all)
    if (targets.length === 0) return {}
    const results = await probeCatalog(targets, { attributionUserAgent, signal: lifetime.signal }, (id, result) => {
      if (disposed || generation !== egressGeneration) return
      availability.edit(value => ({
        ...value,
        results: {
          ...value.results,
          [id]: {
            state: result.state,
            source,
            ...result.detail === undefined ? {} : { detail: result.detail },
            ...result.ttftMs === undefined ? {} : { ttftMs: result.ttftMs },
            latencyMs: result.latencyMs, startedAt: result.startedAt, at: Date.now(),
          },
        },
      }))
    }, 1)
    if (disposed || generation !== egressGeneration) return {}
    availability.update({ at: Date.now(), egress })
    availability.flush()
    const verdicts = Object.values(results)
    const allThrottled = verdicts.length > 0 && verdicts.every(row => row.state === STATE.throttled)
    if (allThrottled) {
      probeBackoffUntil = Date.now() + 30 * 60_000
      logger.warn?.('our-free-model: the manual probe hit the lane quota; the breaker now carries the window')
    } else {
      probeBackoffUntil = 0
    }
    emitTopology()
    return results
  }
  async function refreshAvailability(force = false, { model, all = false, source = 'manual' } = {}) {
    if (disposed) return {}
    if (!force && probeBackoffUntil > Date.now()) return { skipped: 'quota', retryAt: probeBackoffUntil }
    const gate = laneGate()
    if (!gate.ok) return { skipped: gate.state, retryAt: gate.retryAt, message: gate.message }
    if (probeRound !== null && probeRoundGeneration === egressGeneration) return probeRound
    probeRoundGeneration = egressGeneration
    const round = runProbeRound(model, { all, source })
    probeRound = round
    try { return await round } finally { if (probeRound === round) probeRound = null }
  }

  async function watchEgress() {
    if (disposed) return false
    const seen = await detectEgress({ signal: lifetime.signal })
    if (disposed || seen === undefined) return false
    const previous = availability.get().egress
    const changed = previous === null || previous === undefined
      || previous.ip !== seen.ip || (seen.country !== undefined && previous.country !== seen.country)
    egress = seen
    if (changed) {
      egressGeneration++
      // 保留历史记录，但旧出口的成功、拒绝和手动测量均不能代表新出口。
      const expire = rows => Object.fromEntries(Object.entries(rows ?? {}).map(([id, row]) => [id, { ...row, stale: true }]))
      availability.edit(value => ({
        ...value, egress: seen, at: 0,
        results: expire(value.results), manualResults: expire(value.manualResults),
        lane: { state: 'ok', at: Date.now() },
      }))
      availability.flush()
      probeBackoffUntil = 0
      emitTopology()
      // 出口变更即换桶：额度断路器与客户端锁随旧出口一起失效（issue #708 的
      // 换出口思路），但这是用户显式改出口触发的，一次出口变更只清一次。
      // 只使旧判定失效并通知选择器，不发送任何自动探测请求。
      logger.info?.(`our-free-model: egress changed to ${seen.ip}${seen.country ? ` (${seen.country})` : ''}; previous availability marked stale`)
    }
    return true
  }

  const latestTests = new Map()
  /**
   * The catalog row a management test names.
   *
   * The console lists a channel model under its bare id, because that is the id
   * the OpenAI surface serves, while the core catalog stores the same model under
   * its source-qualified bridge id. Matching one spelling only turned every
   * channel card test into a 404.
   */
  function findTestEntry(id) {
    const exact = catalog.find(candidate => candidate.id === id)
    if (exact !== undefined) return exact
    return catalog.find(candidate => candidate.accountChannel === true
      && candidate.accountModelId === id)
  }
  async function testModel(id, effort, { signal } = {}) {
    if (disposed) throw new UpstreamError('Model runtime stopped', CODE.aborted)
    if (settings.get().enabled === false) throw new UpstreamError('Inference is paused', CODE.client)
    const entry = findTestEntry(id)
    if (!entry) throw new UpstreamError('Unknown model "' + id + '"', CODE.client, { status: 404 })
    const key = entry.id
    const token = {}
    latestTests.set(key, token)
    const generation = egressGeneration
    // Account adapters validate the declared wire-level ids. Keep the
    // existing ladder default for entries without an account menu.
    const requested = effort === '' ? undefined : effort
    const selectedEffort = entry.declaredMetadata ? resolveLevel(requested, entry)?.id
      : entry.accountChannel === true && hasDeclaredEffortMenu(entry) && !entry.efforts.includes(requested)
      ? defaultEffortFor(entry)
      : requested === undefined ? DEFAULT_LEVEL : requested
    const linkedSignal = signal ? AbortSignal.any([signal, lifetime.signal]) : lifetime.signal
    const persist = row => {
      if (disposed || linkedSignal.aborted || latestTests.get(key) !== token || generation !== egressGeneration) return false
      availability.edit(value => ({ ...value, manualResults: { ...value.manualResults, [key]: row } }))
      availability.flush()
      emitTopology()
      return !availability.writeFailed
    }
    try {
      const measured = await runModelTest(testSignal => adapter.stream({
        provider: ROUTE_MAIN, model: entry.id,
        messages: [{ role: 'user', content: 'Reply with exactly: OK' }],
        reasoningEffort: selectedEffort, sessionId: 'bench:' + entry.id + ':' + selectedEffort,
        signal: testSignal,
      }, entry, state()), { signal: linkedSignal })
      if (linkedSignal.aborted || disposed) throw new UpstreamError('Text test cancelled', CODE.aborted)
      if (generation !== egressGeneration) throw new UpstreamError('Network egress changed during the text test; please test again', CODE.aborted)
      const persisted = persist({ state: STATE.available, source: 'manual', at: Date.now(), ttftMs: measured.ttftMs, latencyMs: measured.totalMs, sample: measured.sample })
      return { model: entry.id, effort: selectedEffort, ok: true, ...measured, persisted }
    } catch (error) {
      // Cancellation is a user action, not a fresh availability verdict. Other failures
      // remain unknown instead of silently banning a paid/region-gated route.
      if (error?.code !== CODE.aborted) persist({ state: STATE.unknown, source: 'manual', at: Date.now(), detail: String(error?.message ?? error).slice(0, 200) })
      throw error
    } finally {
      if (latestTests.get(key) === token) latestTests.delete(key)
    }
  }

  // Suggestions use only the normal, visible route. A static provider
  // catalog alone is not evidence that a local account was enabled.
  function suggestCombo() {
    const current = state()
    const visible = new Set(current.membership[ROUTE_MAIN] ?? [])
    const enabled = new Set((accountChannelRuntime?.state?.()?.accounts ?? [])
      .filter(a => a.enabled && !a.needsReauth).map(a => a.provider))
    const available = availability.get()
    const eligible = current.catalog.filter(row => {
      if (!visible.has(row.id) || pausedEntry(row) || row.needsReauth) return false
      if (row.accountChannel ? !enabled.has(row.accountProvider) : !row.subscriptionId) return false
      const result = modelAvailability(row.id, available, true)
      return result.availability === STATE.available || result.availabilitySource === 'listing'
    }).map(row => row.id)
    return autoComboDraft({ catalog: current.catalog, routing: { ...current.routing, eligible } },
      normalizeCombos(current.settings.combos))
  }

  return {
    [bindProviderLifetime](lookup) { providerLifetime = lookup },
    suggestCombo, testModel, state, adapter, refreshCatalog, refreshSealedLane, startSealedRefresh, refreshAvailability, watchEgress, fetchListing,
    laneGate, clearLaneBreaker,
    complete: createForwardCompletion({
      adapter, signal: lifetime.signal,
      state: () => {
        const snapshot = state()
        // Hiding advertisements must not invalidate requests using a saved id.
        const forwardSettings = {
          ...snapshot.settings, hiddenModelIds: [], hideFreeModels: false, hideEacModels: false,
          visibilityPolicy: { mode: 'blocklist', hiddenLanes: [], visibleIds: [] },
        }
        return { ...snapshot, membership: computeMembership(snapshot.catalog, availability.get(), forwardSettings,
          buildModelVisibility(forwardSettings, snapshot.visibility.familyKeysById)) }
      },
    }),
    publicModelRows: () => publicModelRows(state()),
    // A settings write that changes the aggregate lane or the chains (a key
    // saved, a subscription imported/toggled/removed, a combo edited) rebuilds
    // the merged view without an upstream listing round.
    syncAggregateCatalog() {
      if (disposed) return catalog
      mergeCatalogs()
      emitTopology()
      return catalog
    },
    // An extension install/enable/disable/uninstall lands here: the extension
    // runtime has already rebuilt its own rows, so this is a merge + announce.
    syncExtensionCatalog() {
      return this.syncAggregateCatalog()
    },
    get catalog() { return catalog },
    get egress() { return egress },
    get gatewayLatency() { return gatewayLatency },
    setAttributionUserAgent(value) { attributionUserAgent = value },
    dispose() {
      if (disposed) return
      disposed = true
      clearInterval(sealedTimer)
      lifetime.abort()
    },
  }
}

function materializeCatalog(ids) {
  const rebuilt = buildCatalog(ids)
  return rebuilt.length > 0 ? rebuilt : FALLBACK_CATALOG
}

export function computeMembership(catalog, availabilitySnapshot, settings, visibility) {
  const visibilityIndex = visibility ?? buildModelVisibility(settings, catalogFamilyKeys(catalog))
  const expose = settings?.exposeRegionModels !== false
  const verdictOf = entry => modelAvailability(entry.id, availabilitySnapshot, Boolean(entry.channel)).availability
  const probeable = catalog.filter(entry => !entry.channel)
  const refusedAll = probeable.length > 0 && probeable.every(entry => verdictOf(entry) === STATE.unavailable)
  let usable = catalog.filter(entry => verdictOf(entry) !== STATE.unavailable)
  if (refusedAll) usable = catalog
  const main = []
  const region = []
  for (const entry of usable) {
    if (entry.needsReauth === true || (isComboEntry(entry) && entry.available === false)) continue
    if (isModelHidden(entry, settings, visibilityIndex)) continue
    const verdict = verdictOf(entry)
    if (verdict !== STATE.regionBlocked) main.push(entry.id)
    else if (expose) region.push(entry.id)
  }
  const membership = {}
  if (main.length > 0) membership[ROUTE_MAIN] = main
  if (region.length > 0) membership[ROUTE_REGION] = region
  return membership
}
