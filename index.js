import { modelFeatures } from './src/model-metadata.js'
import { recordAccountHealth } from './src/health-stats.js'
/**
 * Our Free Model — plugin entry (Host half).
 *
 * Wiring: one adapter instance, two provider routes (usable now / region-limited
 * on this egress), a live-catalog + availability-probe loop behind them, the
 * browser-facing JSON API the settings page reads, and the OpenAI-compatible
 * forward listener.
 *
 * On top of the model lane the plugin owns a small distribution channel of its
 * own: after an installed version changes, it reads that exact version's
 * introduction from the GitHub release artifact for the announcement center;
 * an in-app self-updater verifies and installs new releases from the same
 * repository, and a self hot-reload swaps the running plugin for the code now
 * on disk. All of them report to the browser over one
 * Server-Sent-Events route, because the kernel has no notification service and
 * the settings page should not have to poll.
 *
 * Every harness facility is reached through `ctx`, and only the one the plugin
 * cannot exist without is declared in `inject`, so a composition that omits the
 * rest degrades a feature rather than failing the plugin: no web server means no
 * in-app dashboard, no attachments means image blocks fall back to the text
 * projection the runtime already performs. See `inject` below.
 *
 * @module index.js
 */

import { discardResponseBody } from './src/response-body.js'
import { randomUUID } from 'node:crypto'
import os from 'node:os'
import path from 'node:path'
import { resolveTls, tlsPathsOf } from './src/tls.js'
import fs from 'node:fs'
import { fileURLToPath } from 'node:url'
import { externalUrl, openExternal } from './src/open-external.js'
import { findBunExecutable } from './src/bun-fetch.js'
import { ROUTE_LABELS, ROUTE_MAIN, ROUTE_REGION, createAccountChannelBridge, createTopologyPublisher } from './src/adapter.js'
import {
  DATA_DIR_NAME, resolveDshHome, publicModelVisibility, validateModelVisibility,
  visibilityLaneOf, isModelHiddenByGroup, isModelHiddenByLane, isModelHiddenByAllowlist,
  hiddenIdsFor, visibleIdsFor, updatePromptView, updatePromptPatch, recordGatewayUsage,
} from './src/store.js'
import { createGatewayLimiter } from './src/gateway-limits.js'
import { normalizeChannelPreferences } from './src/channel-preferences.js'
import { isEacEntry, isKiloEntry } from './src/catalog.js'
import { STATE } from './src/probe.js'
import { createEmbeddingsForward } from './src/embeddings-forward.js'
import { pausedProvider, pausedSelection, EAC_PAUSED, eacUnavailable } from './src/eac-compat.js'
import { createEacMultimodal } from './src/multimodal.js'
import { createAudioHttp } from './src/audio-http.js'
import { generateKey, rankLanAddresses, startForwardServer, startLanRelay } from './src/forward.js'
import { chanGatewayCredential, chanGatewayEnabled, chanGatewayPort, startChanRelay } from './src/chan-relay.js'
import { createSessionHeaderAttacher } from './src/session-header.js'
import { CODE, UpstreamError } from './src/http.js'
import { egressActive, egressFetch, outletLabel, readOutletSelection, startEgressRelay, normalizeSubscriptionInterval, setFreeLaneProxies, setFreeLaneMaxTries, freeLaneProxyActive, freeLaneExitSnapshot, clearLaneExits, laneProxyEcho, providerProxy, maskProxyUrl } from './src/egress.js'
import { directFetch, eacProxyStatus, eacStatusFailure, eacNetworkDiagnostics, setEacSettingsReader } from './src/eac.js'
import { clearEacUser, readEacUser, writeEacUser } from './src/eac-user.js'
import { createEacLoginLink, createEacLoginPoller, eacGatewayRoot, eacLoginFailure } from './src/eac-login.js'
import { unlockSealedLane } from './src/vault.js'
import { DEFAULT_LEVEL, budgetLadder, hasDeclaredEffortMenu } from './src/effort.js'
import { readPerf, readSeries, siteRootFor, modelAvailability } from './src/model-test.js'
import { ReleaseAnnouncementStore, createFeedback, fetchReleaseIntro } from './src/feed.js'
import { releaseNotesPubliclyAllowed } from './packages/standalone/release-notes.mjs'
import { createPickStats } from './src/picks.js'
import { PluginUpdater, installationIsManaged, normalizeUpdateSource } from './src/updater.js'
import { compareVersions } from './src/semver.js'
import { selfReload, watchPackage, isReloading, hostLoader, canSafelyHotReload } from './src/reload.js'
import { rejectionFor, isLoopbackHost, bindConnectionAdmission } from './src/trust.js'
import { resolveAttributionUserAgent } from './adapter/kernel.js'
import { buildAggregateCatalog, discoverModels, isAggregateEntry, setEacAccessReader, testProvider, freshEacAuthorization, visibleModelRows } from './src/aggregate.js'
import { comboSettingsView, COMBO_STAYS, COMBO_STRATEGIES, hasComboCycle, isComboEntry, listedComboMembers, normalizeCombos, previewCombo } from './src/combos.js'
import { getProvider, isUserProvider, listProviders, eacModelPreview, customProvidersOf, mergeCustomProviderUpdate, normalizeKeyPool, normalizeCustomProvider, publicKeyList } from './src/providers/index.js'
import { addSavings, describeSavingsTotal, emptySavings, saverConfig, savingsPercent } from './src/token-saver.js'
import { CAVEMAN_LEVELS, PONYTAIL_LEVELS } from './src/token-saver.js'
import { buildCompressEndpoint, probeHeadroom } from './src/token-saver/headroom.js'
import { OPTIMIZATIONS } from './src/local-optimize.js'
import { createModelRuntime, createRuntimeStores, openAiMediaRows } from './src/core.js'
import { createSubscriptions } from './src/subscriptions.js'
import { createSubscriptionRuntime } from './src/subscription-completion.js'
import { isSubscriptionEntry } from './src/subscription-adapter.js'
import { createMagpieEngine, findAgentCli } from './src/magpie-engine.js'
import { hasLegacyOptionalWorkbench } from './src/magpie-legacy.js'
import { createExtensionRuntime } from './src/extensions.js'
import { resolveProductionMode } from './src/plugin-platform/production-config.mjs'
import { startNativeChannelSnapshot } from './src/plugin-platform/channel-snapshot.mjs'
import { createQuotaCenter } from './src/quota-center.mjs'
import { authenticateGatewayKey, createGatewayKey, gatewayKeyAllows, listGatewayKeys, revokeGatewayKey } from './src/gateway-keys.js'
import { readTraeMaxContextPreference, resolveTraeMaxContextHome, withTraeMaxContextPreference } from './src/trae-max-context.mjs'
import { createGateway as createLocalGateway } from './packages/local-hub/gateway.mjs'
import { createMediaGateway } from './packages/local-hub/media/gateway.mjs'
import { createPluginStudio } from './packages/local-hub/shared/plugin-studio.mjs'
import { nativeMarketStatus, nativeMarketRow, isNativeMarketInstallation, installNativeMarketRow, uninstallNativeMarketRow, setNativeMarketEnabled } from './src/native-market.js'
import {
  CANDIDATE_CAPABILITIES, prepareCandidateDirectory, openCandidateHost, createProductionNativeCandidate,
  createNativeProductModels, createUsageReadModel, createOptionalWorkbench, workbenchHttpFailure, openMarketStats,
  serveCandidateRpc, isCandidatePageResource,
} from './src/plugin-platform/dist/host.mjs'
import { builtinDescriptors } from './src/plugins.js'
import { createMagpieModels, combineSubscriptionRuntimes } from './src/magpie-models.js'
import { DISCLAIMER, DISCLAIMER_VERSION, disclaimerAcknowledged } from './src/disclaimer.js'
import { createLeaderboard } from './src/leaderboard/service.mjs'
import { createLeaderboardApi } from './src/leaderboard/api.mjs'

export { fromOpenAiMessages } from './src/core.js'
import { buildStats } from './src/core.js'
export { buildStats }

export const name = 'our-free-model'

/** The installed package directory — the self-updater and hot reload operate here. */
const PKG_URL = new URL('./', import.meta.url)
const PKG_DIR = fileURLToPath(PKG_URL)
const ENTRY_URL = new URL('index.js', import.meta.url).href

/** Published version of the installed package, read once at load. */
function readPackageVersion() {
  try {
    return String(JSON.parse(fs.readFileSync(path.join(PKG_DIR, 'package.json'), 'utf8')).version ?? '')
  } catch {
    return ''
  }
}

// Bind the version to this module generation. Re-registering cached old exports
// after a failed reload must not pick up the new package.json still on disk.
export const version = readPackageVersion()

export async function loadChannelPack({
  importPack = attempt => import(new URL(`./vendor/channel-pack/pack.js${attempt === 1 ? '' : `?ofm-retry=${attempt}`}`, import.meta.url)),
  isStopped = () => false,
  wait = delay => new Promise(resolve => setTimeout(resolve, delay)),
} = {}) {
  let failure
  for (let attempt = 1; attempt <= 3; attempt += 1) {
    if (isStopped()) return
    try {
      return await importPack(attempt)
    } catch (error) {
      failure = error
      if (isStopped()) return
      if (attempt < 3) await wait(150 * attempt)
    }
  }
  const message = String(failure?.message ?? failure)
  const missingHost = message.match(/Cannot find (?:package|module) ['"](@deepseek-ai\/[^/'"\s]+)/)?.[1]
  throw new Error(`Channel pack import failed after 3 attempts${missingHost
    ? `; missing host package "${missingHost}". Update or repair DeepSeek Harness.`
    : `: ${message}`}`, { cause: failure })
}

/**
 * `llm` is what the plugin exists for, so it is the only hard requirement of the
 * plugin itself.
 *
 * Cordis withholds from a context any service its fiber does not name in
 * `inject`, and keeps that fiber PENDING while a named one is absent — which is
 * how v1.2.1 stayed permanently inactive on a composition with no HTTP server,
 * the surface issue #4 reported. So nothing else may be named here: a headless
 * composition would rather serve models without a settings page than serve
 * nothing.
 *
 * What that costs and what still works:
 * - `webServer` — the in-app dashboard and the SSE push channel. Reached through
 *   a nested `ctx.inject` fiber (see the browser-facing API section), which pends
 *   on its own and never blocks the lane above.
 * - `timer` (`ctx.interval`) — nothing. The background loops are plain unref'd
 *   timers (see `every`), because reading a mixin off an undeclared service
 *   throws rather than answering `undefined`.
 * - `connection`, `attachments` — one feature each: the fence falls back to its
 *   structural replica, image blocks to the text projection. Both are read with
 *   `ctx.get()`, which is the opportunistic lookup that answers `undefined`.
 */
export const inject = ['llm']

/** Where the plugin's own announcement copy lives; bump it to re-announce. */
export const ANNOUNCEMENT_VERSION = '2026-12-23.1'

/**
 * Who owns the plugin's bytes — the distribution mode:
 *
 * - `self` (default): the plugin updates itself from its repository, reads the
 *   installed version's GitHub release introduction after an update, and hot-reloads.
 * - `managed`: the plugin arrived through a distribution pack (an EAC
 *   integration pack, a Mojobox install). The pack manager owns the bytes now,
 *   so the in-app updater, the version-announcement channel and the hot reload stand
 *   down — two writers to one installed directory is a corrupted install. The
 *   model lane is untouched; this is about who ships the code, not what it does.
 *
 * `config.distribution` (what a pack's bundle patch passes) outranks the
 * settings file, and the settings API never accepts the field back, so an
 * install that shipped managed stays managed.
 */
const MANAGED_MESSAGE = 'this installation is managed; updates are handled by the pack that installed it'

/** Effective distribution mode: config override first, then the settings file. */
function distributionOf(config, settings) {
  if (config?.distribution === 'managed' || settings.get().distribution === 'managed') return 'managed'
  return 'self'
}

export function apply(ctx, config) {
  const logger = ctx.logger ?? console
  const home = resolveDshHome()
  const nativeCandidateOptions = config?.nativeCandidate
  const productionMode = resolveProductionMode({ nativeCandidate: nativeCandidateOptions, env: process.env })
  // `auto` builds the candidate from the shipped bundle. That build reads and
  // verifies every built-in artifact: seconds on a warm cache, tens of seconds
  // cold, and it can fail outright. Returning it made the whole plugin wait for
  // it — no routes existed during that window, so every settings call read the
  // host's `not found`, and a failed build took the entire plugin down with it.
  // The candidate therefore resolves in the background: `deps.nativeCandidate`
  // is already a promise every caller awaits (`nativeMarketStatus` reports
  // `starting` until it lands), so only the store's own consumers wait.
  //
  // A source build still resolves before mounting: its candidate carries a
  // snapshot the extension runtime has to restore during construction, so it
  // cannot be handed over later. Only the shipped-bundle path — the one every
  // install takes — is deferred.
  if (productionMode.enabled) {
    // A source build resolves before mounting: its candidate carries a snapshot
    // the extension runtime restores during construction, so it cannot be
    // handed over later. Only the shipped bundle is deferred below.
    if (productionMode.candidateOptions.extensionsRoot !== undefined) {
      const productDataDir = path.resolve(home, DATA_DIR_NAME), nativeDirectory = path.join(productDataDir, 'native-product')
      return createProductionNativeCandidate({ ...productionMode.candidateOptions, dataDir: nativeDirectory, logger }).then(candidate => apply(ctx, { ...config, nativeCandidate: { ...candidate, dataDir: nativeDirectory }, nativeProductDataDir: productDataDir }))
    }
  }
  const explicitCandidate = productionMode.enabled ? undefined : nativeCandidateOptions
  if (explicitCandidate && (typeof explicitCandidate.dataDir !== 'string' || !path.isAbsolute(explicitCandidate.dataDir))) throw new TypeError('native candidate requires an absolute isolated dataDir')
  const productDataDir = productionMode.enabled ? path.resolve(home, DATA_DIR_NAME) : undefined
  const nativeDirectory = productionMode.enabled ? path.join(productDataDir, 'native-product') : explicitCandidate?.dataDir
  const dataDir = config?.nativeProductDataDir ?? (productionMode.enabled ? productDataDir : (explicitCandidate ? explicitCandidate.dataDir : path.resolve(home, DATA_DIR_NAME)))
  if (explicitCandidate) prepareCandidateDirectory(explicitCandidate.dataDir, explicitCandidate)
  fs.mkdirSync(dataDir, { recursive: true })
  const packageVersion = version

  // Environment readiness: the official free lane's POST inference needs a
  // local Bun, and a user who never learns that reads only a failed turn.
  // The boot probe exists for this one log line; the summary re-reads the
  // machine on every request, because installing Bun while the process stays
  // up must clear the warning without a restart.
  const bunAvailable = () => findBunExecutable() !== undefined
  if (!bunAvailable()) {
    logger.warn?.('our-free-model: 未检测到本机 Bun —— OpenCode 免费车道无法推理。请安装 Bun（https://bun.sh 或 npm i -g bun）后重启，或把可执行文件路径写入 OUR_FREE_MODEL_BUN。(Bun not found: the OpenCode free lane cannot run inference)')
  }

  // A hot reload re-enters apply with fresh stores; the generation counter lives
  // on globalThis so the new instance knows it replaced a predecessor, and does
  // the post-swap bookkeeping itself (the old closure must not touch stores
  // after its own dispose — that would race the new instance's writes).
  const generation = (globalThis[Symbol.for('our-free-model.generation')] ?? 0) + 1
  globalThis[Symbol.for('our-free-model.generation')] = generation

  const stores = createRuntimeStores({ dataDir, logger })
  // The candidate's own options, resolved off the boot path for `auto`: the
  // shipped bundle has to be read and every built-in verified before the store
  // can open, and doing that inline kept the plugin's routes unregistered for
  // the whole build. An explicit candidate arrives already resolved.
  const startup = new AbortController()
  const candidateOptions = productionMode.enabled
    ? createProductionNativeCandidate({ ...productionMode.candidateOptions, dataDir: nativeDirectory, logger, signal: startup.signal })
      .then(options => { prepareCandidateDirectory(nativeDirectory, options); return { ...options, dataDir: nativeDirectory } })
    : (explicitCandidate !== undefined ? Promise.resolve(explicitCandidate) : undefined)
  const { settings, stats, availability } = stores
  let leaderboard
  try { leaderboard = createLeaderboard({ dataDir }) }
  catch { logger.warn?.('our-free-model leaderboard: disabled') }
  const previousInstalledVersion = String(settings.get().installedVersion ?? '')
  const releaseEacSettings = setEacSettingsReader(() => settings.get())
  ctx.effect(() => () => releaseEacSettings(), 'our-free-model: EAC settings')

  // Manual and package-manager installs bypass the in-app upgrade callback.
  // Reconcile with this module's version, including ordinary hot reloads, but
  // let a pending self-upgrade record success only after its transaction commits.
  const pendingUpgrade = globalThis[Symbol.for('our-free-model.pending-upgrade')]
  if (packageVersion !== '' && pendingUpgrade?.version !== packageVersion
    && settings.get().installedVersion !== packageVersion) {
    settings.update({ installedVersion: packageVersion })
    settings.flush()
  }

  if (generation > 1) {
    settings.update({ reloadedAt: Date.now(), reloadCount: generation - 1 })
    settings.flush()
  } else {
    // Before issue #761 the only "already seen" marker lived in the browser's
    // origin-scoped localStorage. A settings file from that build can carry an
    // old reloadedAt with no acknowledgement beside it; adopting it here keeps
    // a plain process restart (a new desktop port is a new origin) from
    // replaying a stale notice. A genuinely new reload writes a new timestamp.
    const stored = settings.get()
    const at = Number(stored.reloadedAt ?? 0)
    const seen = Number(stored.reloadNoticeSeen ?? 0)
    if (Number.isSafeInteger(at) && at > 0 && seen === 0) {
      settings.update({ reloadNoticeSeen: at })
      settings.flush()
    }
  }

  /** `managed` stands down everything that would rewrite the installed bytes. */
  const distribution = distributionOf(config, settings)
  const managed = distribution === 'managed'
    || installationIsManaged(PKG_DIR)

  let forward = null
  let forwardError = ''
  let pluginStudio = null
  // Non-fatal: the listener is up, but not where the settings asked for it.
  let forwardNotice = ''
  /** The optional LAN relay: a second door, with a key of its own. */
  let relay = null
  let relayError = ''
  /** The optional egress outlet (subscription or single client), off by
   *  default. Named `outlet*` so the `egress` IP/country snapshot stays clear. */
  let outletRelay = null
  let outletError = ''
  /** Last reading of the outlet's own view of itself, cached for `/summary`. */
  let outletNode = { node: '', delayMs: 0, at: 0 }

  // ── the co-paid lane ────────────────────────────────────────────────────────
  /**
   * The sealed lane is invisible until the host gate passes and the seal opens,
   * both re-checked per use. Its roster persists under `sealIds` in the catalog
   * store so a desktop restart offline still shows what it served last. A host
   * the gate refuses never exposes that list through the runtime, and no
   * entry or request of the lane is observable — but the
   * persisted list survives the refusal, and the refusal itself is logged, so
   * an empty EAC group has a reason in the log instead of silence.
   */
  const profileNameOf = () => {
    const context = typeof ctx.get === 'function' ? ctx.get('profileContext') : undefined
    return typeof context?.name === 'string' ? context.name : undefined
  }
  const sealedCredentialOf = () => unlockSealedLane({ profileName: profileNameOf() })

  // ── the pool snapshot (settings-page gauge) ─────────────────────────────────
  // The co-paid gateway publishes aggregate, non-sensitive numbers (provisioned
  // capacity, live traffic) at `{mount}/pool`; this proxy exists so the browser
  // never needs the gateway URL — the seal stays server-side. Thirty seconds
  // of server-side cache keeps a settings page that re-mounts often from
  // turning into a request flood, while staying fresh enough for the load
  // verdict to mean something. A host without the lane — or a gateway that
  // does not answer — throws a tagged reason, and the route answers 404 with
  // that reason, which the client shows as a muted diagnostic line. The
  // outbound hop rides directFetch, the lane's own node:http(s) transport: if
  // global fetch is wrapped or broken in this composition, the lane still is.
  const poolError = reason => Object.assign(new Error(`pool: ${reason}`), { code: 'POOL_UNAVAILABLE', reason })
  // A snapshot this young still describes the same day; under load the panel
  // shows it rather than blanking while the gateway is slow to answer.
  const POOL_STALE_MS = 10 * 60_000
  let poolCache = { at: 0, data: null }
  async function fetchPoolSnapshot() {
    if (poolCache.data !== null && Date.now() - poolCache.at < 30_000) return poolCache.data
    const credential = sealedCredentialOf()
    if (credential === null || credential.mode !== 'worker') throw poolError('no-lane')
    const gatewayRoot = eacGatewayRoot(credential)
    const controller = new AbortController()
    // The gateway may be genuinely slow when it is saturated (that is what the
    // verdict is about); twenty seconds is the patience this hop gets.
    const timer = setTimeout(() => controller.abort(), 20_000)
    timer.unref?.()
    try {
      const response = await directFetch(`${gatewayRoot}/pool`, { headers: { accept: 'application/json' }, signal: controller.signal })
      if (!response.ok) {
        discardResponseBody(response)
        throw poolError('gateway-status')
      }
      const data = await response.json()
      // The gateway may answer a degraded snapshot: stars unreachable means
      // pool/poolSource come back null/'unavailable' while the live counters
      // stay real. That is still a valid snapshot — only the in-flight core
      // is required, and the panel renders the rest as it finds it.
      if (data?.ok !== true || !Number.isFinite(data.inflight)) throw poolError('malformed')
      poolCache = { at: Date.now(), data }
      return data
    } catch (error) {
      if (poolCache.data !== null && Date.now() - poolCache.at < POOL_STALE_MS) return poolCache.data
      throw error?.code === 'POOL_UNAVAILABLE' ? error : poolError('unreachable')
    } finally {
      clearTimeout(timer)
    }
  }

  // ── the GitHub authorization gate on the co-paid lane ───────────────────────
  // One per-user token (src/eac-user.js) is what the gateway's GitHub gate
  // mints after login + star, and these four hops are the settings page's whole
  // relationship with that gate. The token never reaches the browser: the page
  // sees a login name and a verdict, the file and the signed wire keep the
  // credential. `cached` is the sync bit /summary can carry.
  const eacAuthCache = { at: 0, data: { available: false, authorized: false, login: '' } }
  let statusGeneration = 0
  const publishAccess = next => {
    const changed = freshEacAuthorization(eacAuthCache.data) !== freshEacAuthorization(next)
    eacAuthCache.data = next
    eacAuthCache.at = Date.now()
    if (changed && !disposed) emitTopology()
    return next
  }
  async function eacAuthStatus() {
    const generation = ++statusGeneration
    const credential = sealedCredentialOf()
    if (credential === null || credential.mode !== 'worker') {
      return publishAccess({ available: false, authorized: false, login: '', mode: credential?.mode ?? null })
    }
    const local = readEacUser()
    const base = {
      available: true,
      mode: 'worker',
      local: local !== null,
      login: local?.login ?? '',
      avatar: local?.avatar ?? '',
      savedAt: local?.savedAt ?? 0,
    }
    const egress = await eacProxyStatus(`${eacGatewayRoot(credential)}/auth/status`)
    const signal = AbortSignal.timeout(15_000)
    let response
    try {
      response = await directFetch(`${eacGatewayRoot(credential)}/auth/status`, {
        headers: { accept: 'application/json', ...(local === null ? {} : { 'x-ofm-user': local.token }) },
        signal,
      })
      if (!response.ok) {
        discardResponseBody(response)
        throw new Error('gateway-status')
      }
      const data = await response.json()
      if (typeof data?.authorized !== 'boolean') throw new Error('bad answer')
      const result = {
        ...base,
        configured: data.configured === true,
        required: data.required === true,
        authorized: data.authorized === true,
        login: typeof data.login === 'string' && data.login !== '' ? data.login : base.login,
        avatar: typeof data.avatar === 'string' && data.avatar !== '' ? data.avatar : base.avatar,
        starred: local !== null ? (typeof data.starred === 'boolean' ? data.starred : null) : false,
        ...(data.unverified || data.lastCheckError ? { unverified: true } : {}),
        lastCheck: Number.isFinite(data.lastCheck) ? data.lastCheck : 0,
        reason: typeof data.reason === 'string' ? data.reason : null,
        repo: typeof data.repo === 'string' ? data.repo : '',
        network: { gateway: 'reachable', egress }, checkedAt: Date.now(),
      }
      return generation === statusGeneration ? publishAccess(result) : eacAuthCache.data
    } catch (error) {
      const fallback = {
        ...base, authorized: local !== null, checkedAt: Date.now(),
        ...eacStatusFailure(error, { response, timedOut: signal.aborted, egress }),
      }
      return generation === statusGeneration ? publishAccess(fallback) : eacAuthCache.data
    }
  }
  const refreshEacModels = () => {
    void modelRuntime.refreshSealedLane().catch(() => logger.warn?.('our-free-model: EAC listing refresh failed'))
  }
  const eacLoginPoller = createEacLoginPoller({
    credentialOf: sealedCredentialOf, fetch: directFetch,
    readUser: readEacUser, writeUser: writeEacUser,
    onSaved: saved => {
      statusGeneration++
      publishAccess({ available: true, local: true, authorized: true, login: saved.login, avatar: saved.avatar, savedAt: saved.savedAt })
      refreshEacModels()
    },
  })
  const eacAuth = {
    /** Fresh read; the settings page calls this on mount and after actions. */
    status: eacAuthStatus,
    /** The last verdict, for the sync /summary document. */
    cached: () => eacAuthCache.data,
    /** Begin a login: mint the link code, hand the URL to the system browser. */
    async start() {
      const credential = sealedCredentialOf()
      if (credential === null || credential.mode !== 'worker') return { error: 'no-lane' }
      const link = createEacLoginLink()
      const prepared = await eacLoginPoller.prepare(link)
      if (prepared.error !== undefined) return prepared
      return eacAuth.open(link)
    },
    open: link => eacLoginPoller.open(link, url => openExternal(url, { desktopShell: true })),
    /** Collect the token the browser flow just produced. */
    poll: link => eacLoginPoller.poll(link),
    cancel: link => eacLoginPoller.cancel(link),
    /** Revoke server-side, then forget locally. Local removal is the part that
     * must always happen — a gateway that cannot be reached must not leave the
     * user logged in on this machine. */
    async logout() {
      eacLoginPoller.reset()
      const credential = sealedCredentialOf()
      const local = readEacUser()
      if (local !== null && credential !== null && credential.mode === 'worker') {
        try {
          const response = await directFetch(`${eacGatewayRoot(credential)}/auth/logout`, {
            method: 'POST',
            headers: { accept: 'application/json', 'x-ofm-user': local.token },
            signal: AbortSignal.timeout(8000),
          })
          discardResponseBody(response)
        } catch { /* local removal below is what the user asked for */ }
      }
      const cleared = clearEacUser()
      statusGeneration++
      publishAccess({ available: credential !== null && credential.mode === 'worker', authorized: false, login: '', local: false })
      if (cleared) refreshEacModels()
      return { ok: cleared }
    },
  }
  const releaseEacAccess = setEacAccessReader(() => eacAuth.status())
  ctx.effect(() => () => releaseEacAccess(), 'our-free-model: EAC star gate')

  // ── push channel ────────────────────────────────────────────────────────────
  const push = createPushHub({ logger })

  /** Set of announcement ids the user has acknowledged. */
  const ackedIds = () => new Set(Array.isArray(settings.get().announcementsAcked) ? settings.get().announcementsAcked : [])

  const fetchReleaseIntroFor = typeof config?.releaseNotesFetch === 'function'
    ? (version, options) => config.releaseNotesFetch(version, options)
    : (version, options) => fetchReleaseIntro(version, options)
  const releaseAnnouncements = new ReleaseAnnouncementStore({
    cacheFile: path.join(dataDir, 'release-announcements.json'),
    fetchIntro: fetchReleaseIntroFor,
    onArrival: items => {
      push.emit('announcements', { items, unread: feedView().unread })
      refreshUpdatePush?.()
    },
    log: message => logger.info?.(message),
  })
  releaseAnnouncements.load()
  ctx.effect(() => () => releaseAnnouncements.dispose(), 'our-free-model: release announcements')
  if (!managed && packageVersion !== '' && previousInstalledVersion !== ''
    && compareVersions(packageVersion, previousInstalledVersion) > 0) {
    releaseAnnouncements.noteUpdate(packageVersion)
  }

  // The recommendation page's star counts. Not part of release announcements:
  // this is a read of GitHub's public numbers, and a failure here only ever
  // costs the page its figures.
  const picks = createPickStats({
    cacheFile: path.join(dataDir, 'picks.json'),
    log: message => logger.info?.(message),
  })

  // The feedback form's server half: device-flow sign-in against the project's
  // `persist` writes through the settings store, so the token survives a restart
  // on this machine only — it is never sent back to the page.
  const feedback = createFeedback({
    settings: () => settings.get(),
    persist: patch => { settings.update(patch); settings.flush() },
  })

  /**
   * The announcement view the settings page reads. Announcements are release
   * introductions fetched from GitHub only after this install's version changes.
   * A managed install leaves the release channel to its pack.
   */
  const MANAGED_FEED_VIEW = { items: [], unread: 0, fetchedAt: 0, source: 'managed', error: '', lastError: '' }
  function feedView() {
    return managed ? MANAGED_FEED_VIEW : releaseAnnouncements.view({ ackedIds: ackedIds() })
  }

  const updater = new PluginUpdater({
    pkgDir: PKG_DIR,
    dataDir,
    settings: () => settings.get(),
    log: message => logger.info?.(message),
    runningVersion: packageVersion,
  })
  /** Update versions we have already pushed a notification for. */
  let updateNotifiedFor = typeof settings.get().updateNotifiedFor === 'string' ? settings.get().updateNotifiedFor : ''

  let latestReleaseIntro = null
  async function hydrateLatestReleaseIntro(version) {
    if (managed || typeof version !== 'string' || version === '') return ''
    if (latestReleaseIntro?.version === version) return latestReleaseIntro.html
    try {
      const intro = await fetchReleaseIntroFor(version)
      if (intro !== null && intro !== undefined && intro.version === version && typeof intro.html === 'string') {
        latestReleaseIntro = { version, html: intro.html, source: String(intro.source ?? '') }
      }
    } catch { /* release notes are optional display text */ }
    return latestReleaseIntro?.version === version ? latestReleaseIntro.html : ''
  }

  /** Push an `update` event once per version (manual checks force a re-push). */
  // Signed manifest notes stay authoritative; when they are empty, fall back to
  // the introduction attached to that exact GitHub release artifact.
  function updateNotes(status) {
    const signed = typeof status.notes === 'string' ? status.notes.trim() : ''
    if (signed !== '' && releaseNotesPubliclyAllowed(signed)) return signed
    if (managed || !status.latest) return ''
    return latestReleaseIntro?.version === status.latest ? latestReleaseIntro.html : ''
  }
  /** The status payload, including the per-version prompt gate the browser uses. */
  function updateView() {
    const hotReloadAvailable = canSafelyHotReload(hostLoader(ctx), PKG_URL.href)
    const status = {
      ...updater.status(),
      hotReloadAvailable,
      autoReloadWatch: !managed && hotReloadAvailable && settings.get().autoReloadWatch === true,
      autoCheck: !managed && Number(settings.get().updateCheckHours ?? 6) > 0,
    }
    status.notes = updateNotes(status)
    if (managed) {
      return { ...status, managed: true, available: false, latest: '', prompt: updatePromptView(settings.get(), '', false) }
    }
    return {
      ...status,
      notifiedFor: updateNotifiedFor,
      prompt: updatePromptView(settings.get(), status.latest, status.available === true),
    }
  }
  async function checkForUpdates() {
    const result = await updater.check()
    const signed = updater.status().notes
    if (typeof signed !== 'string' || signed.trim() === '' || !releaseNotesPubliclyAllowed(signed)) {
      await hydrateLatestReleaseIntro(result.latest)
    }
    return result
  }
  function pushUpdate(force = false) {
    if (disposed || managed) return
    const status = updater.status()
    if (status.available !== true || status.latest === '') return
    if (!force && status.latest === updateNotifiedFor) return
    updateNotifiedFor = status.latest
    settings.update({ updateNotifiedFor: status.latest })
    push.emit('update', {
      current: status.current,
      latest: status.latest,
      notes: updateNotes(status),
      available: true,
      restartRequired: status.restartRequired === true,
      prompt: updatePromptView(settings.get(), status.latest, true),
    })
  }
  let refreshUpdatePush = undefined
  /** Set when this generation is disposed; late async callbacks must stand down. */
  let disposed = false

  // The successor offers a notification callback, but only the caller that
  // confirmed selfReload() and committed the outcome may invoke it. Booting a
  // replacement is not yet evidence that every fiber started successfully.
  if (pendingUpgrade?.version === packageVersion) {
    pendingUpgrade.notify = () => {
      if (disposed) return
      settings.update({ installedVersion: packageVersion })
      settings.flush()
      push.emit('upgraded', { version: packageVersion, clientChanged: true })
    }
  }

  const magpieEngine = createMagpieEngine({ dataDir, logger })
  // New installations have no download entry. Only a store written by an
  // earlier release keeps its existing optional workbench manageable.
  const optionalWorkbench = hasLegacyOptionalWorkbench(dataDir)
    ? createOptionalWorkbench({ dataDir, logger, managerOptions: { timeoutMs: 600000 } })
    : undefined
  // The extension runtime is created a few lines below; the lazy reference
  // gives the magpie lane the enhancement-hook seam without reordering boot.
  let extensionHookRuntime = null
  const magpieModels = magpieEngine.status().retired && optionalWorkbench === undefined ? undefined : createMagpieModels({
    engine: magpieEngine, stats, logger,
    onChanged: () => modelRuntime.syncAggregateCatalog(),
    extensionRuntime: () => extensionHookRuntime,
  })
  let subscriptions
  let subscriptionRuntime
  try {
    subscriptions = createSubscriptions({ dataDir })
    subscriptionRuntime = createSubscriptionRuntime({ subscriptions, stats, logger })
  } catch {
    // A broken private sidecar must not disable the anonymous model lane.
    subscriptions = undefined
    logger.warn?.('our-free-model: private subscription storage is unavailable')
  }
  let nativeModels
  let publishedTraeScan
  let requestedTraeMaxContext
  const readNativeTraeMaxContext = () => readTraeMaxContextPreference(resolveTraeMaxContextHome(ctx, home))
  const refreshNativeModelsForTraePreference = async () => {
    if (disposed || !nativeModels) return
    const preference = readNativeTraeMaxContext()
    if (requestedTraeMaxContext !== undefined) {
      // Keep the latest value even if it changes back while a scan is running.
      requestedTraeMaxContext = preference
      return
    }
    if (preference === publishedTraeScan?.preference) return
    requestedTraeMaxContext = preference
    try {
      // One retry if we joined an older scan or all TRAE listings failed.
      // Only a new preference can start another pass after that.
      let attempts = 0
      while (!disposed && attempts < 2) {
        if (requestedTraeMaxContext === publishedTraeScan?.preference && !publishedTraeScan.failed) return
        const requested = requestedTraeMaxContext
        await nativeModels.refresh()
        attempts = requested === requestedTraeMaxContext ? attempts + 1 : 0
      }
    } finally {
      requestedTraeMaxContext = undefined
    }
  }
  const nativeModelProxy = { catalog: () => nativeModels?.catalog() ?? [], handles: id => nativeModels?.handles(id) === true, complete: (...args) => nativeModels.complete(...args) }
  subscriptionRuntime = combineSubscriptionRuntimes(nativeModelProxy, magpieModels, subscriptionRuntime)
  // The OFM extension platform: the marketplace's client side. Created before
  // the model runtime so the extension lane exists for the first merge; the
  // async mount (worker starts, registry warm-up) lands through the callback.
  const extensions = createExtensionRuntime({
    dataDir,
    logger,
    hostVersion: packageVersion,
    ...(candidateOptions !== undefined ? { nativeHost: CANDIDATE_CAPABILITIES, ...(explicitCandidate?.snapshot ? { nativeSnapshot: explicitCandidate.snapshot } : {}) } : {}),
    onCatalogChanged: () => {
      if (disposed) return
      try { modelRuntime.syncExtensionCatalog() } catch { /* the runtime may not exist yet during boot */ }
    },
  })
  // The host owns the optional endpoint and anonymous identity. A missing or
  // malformed endpoint leaves the local extension runtime fully operational.
  const marketStatsClient = process.env.OFM_MARKET_STATS_ENDPOINT?.trim()
    ? openMarketStats({ dataDir }).catch(() => undefined) : undefined
  // Built-ins register through the same kernel as installed plugins. The DSH
  // client renders channel/enhancement contributions; page contributions are
  // a desktop-console surface.
  for (const descriptor of builtinDescriptors()) extensions.registerBuiltin(descriptor)
  // One init for both the store and the extension mount: `openCandidateHost`
  // awaits it before touching the runtime, and the mount loop below starts the
  // installed plugins from the same promise. Calling `extensions.init()` twice
  // would remount every worker.
  const extensionsReady = extensions.init()
  let candidatePurpose
  const nativeCandidateReady = candidateOptions === undefined ? undefined : candidateOptions.then(options => {
    startup.signal.throwIfAborted()
    candidatePurpose = options.purpose
    // Bound before the store opens: its provider surfaces read usage through
    // this port from their first request.
    options.bindUsageReadModel?.(createUsageReadModel({ stats: stores.stats, catalog: () => modelRuntime.catalog }))
    return openCandidateHost({ directory: options.dataDir, options, extensions, ready: extensionsReady, hostVersion: packageVersion })
  })
  const managementCandidate = nativeCandidateReady?.then(candidate => withTraeMaxContextPreference(candidate, readNativeTraeMaxContext))
  managementCandidate?.catch(() => {})
  const nativeChannelSnapshot = managementCandidate
    ? startNativeChannelSnapshot(managementCandidate, { logger })
    : undefined
  const quotaCenter = createQuotaCenter({
    stores, subscriptions, nativeCandidate: managementCandidate, logger,
    usageReadModel: createUsageReadModel({ stats: stores.stats, catalog: () => modelRuntime.catalog }),
  })
  nativeCandidateReady?.then(async candidate => {
    if (candidatePurpose !== 'product' || disposed) return
    let scan
    const productCandidate = withTraeMaxContextPreference(candidate, method => {
      if (method !== 'models.list') return readNativeTraeMaxContext()
      scan.attempted = true
      return scan.preference
    }, () => { scan.listed = true })
    // Scopes come from the live runtime, not a boot-time snapshot: installing or
    // disabling a package through the store changes the provider set while the
    // process is up, and the catalog has to follow.
    nativeModels = createNativeProductModels({
      candidate: productCandidate, stats: stores.stats, logger,
      scopesOf: () => {
        // Use one preference across all accounts, including an empty catalog.
        scan = { preference: readNativeTraeMaxContext(), attempted: false, listed: false }
        return candidate.providerScopes()
      },
      onRefreshed: ({ catalogChanged }) => {
        if (disposed) return
        // Announce the first mount and explicit preference transitions even when
        // no model rows changed. Record the scan before a synchronous host echo.
        const announce = catalogChanged || publishedTraeScan?.preference !== scan.preference
        publishedTraeScan = { preference: scan.preference, failed: scan.attempted && !scan.listed }
        if (announce) modelRuntime.syncAggregateCatalog()
      },
    })
    await nativeModels.refresh()
  }).catch(error => logger.warn?.(`our-free-model: isolated native candidate unavailable (${error.code ?? 'CANDIDATE_FAILED'})`))
  extensionHookRuntime = extensions
  const accountChannelRuntime = createAccountChannelBridge(ctx.llm, () => {
    if (!disposed) modelRuntime.syncAggregateCatalog()
  }, () => {
    // accountPool belongs to the optional channel-pack fiber. This fiber only
    // declares `llm`, so Cordis requires an opportunistic service lookup.
    const pool = typeof ctx.get === 'function' ? ctx.get('accountPool') : undefined
    return pool?.listAllAccounts?.() ?? []
  })
  const localGateway = createLocalGateway({
    settings,
    onChanged: () => { if (!disposed) modelRuntime?.syncAggregateCatalog?.() },
  })
  const modelRuntime = createModelRuntime({
    ...stores,
    settings: localGateway.runtimeSettings,
    logger,
    subscriptionRuntime,
    accountChannelRuntime,
    extensionRuntime: extensions,
    eacAccess: () => eacAuth.status(),
    // The composer may be opened without ever mounting our settings page.
    readCatalogAccess: () => {
      const cached = eacAuth.cached()
      if (freshEacAuthorization(cached) || !readEacUser()) return cached
      return eacAuth.status()
    },
    attributionUserAgent: 'deepseek-harness',
    resolveImage: imageResolver(ctx, logger),
    sealedCredential: () => {
      const lane = sealedCredentialOf()
      return lane?.mode === 'worker' ? { ...lane, userToken: readEacUser()?.token ?? null } : lane
    },
    onSealedStarRequired: () => {
      statusGeneration++
      publishAccess({ ...eacAuthCache.data, unverified: true })
    },
    onSealedUnavailable: () => logger.warn?.('our-free-model: the sealed lane is not available in this composition (no recognized host profile); its models stay hidden'),
    onTopology: () => emitTopology(),
  })
  const { state, adapter, refreshCatalog, refreshAvailability, watchEgress, fetchListing, publicModelRows, syncAggregateCatalog, clearLaneBreaker, laneGate } = modelRuntime
  const runForwarded = modelRuntime.complete
  const eacModels = createEacMultimodal()
  const media = {
    combos: () => settings.get().combos,
    enabled: () => settings.get().enabled !== false,
    audio: createAudioHttp({ service: eacModels }),
    embeddings: createEmbeddingsForward({
      aggregate: () => settings.get().aggregate ?? {},
      catalog: publicModelRows,
      access: () => eacAuth.status(),
    }),
    listedModelRows: () => visibleModelRows(publicModelRows(), eacAuth.cached(), state().catalog),
    openAiModelRows: () => visibleModelRows(openAiMediaRows(publicModelRows(), state(), eacModels), eacAuth.cached(), state().catalog),
  }
  ctx.effect(() => () => accountChannelRuntime.dispose(), 'our-free-model: account channel bridge')
  const initialRoutes = [ROUTE_MAIN, ROUTE_REGION]
  const topology = createTopologyPublisher(ctx, initialRoutes, next => registration.replace(next))
  ctx.on?.('llm/adapters-updated', () => {
    if (disposed || topology.consumeEcho()) return
    void accountChannelRuntime.refresh().catch(error => logger.warn?.(`our-free-model: account catalog unavailable (${error?.message ?? error})`))
    void refreshNativeModelsForTraePreference().catch(error => logger.warn?.(`our-free-model: native TRAE model catalog refresh failed (${error.code ?? 'CATALOG_FAILED'})`))
  })

  // DSH pi-ai supplies a per-request Headers object. Older hosts without
  // this event still accept an explicit session from a gateway client.
  const gatewayPort = chanGatewayPort(process.env)
  const configuredPort = process.env.DSH_OPENAI_GATEWAY_PORT?.trim()
  if (chanGatewayEnabled(process.env) && (!configuredPort || configuredPort === String(gatewayPort))) {
    const attachSessionHeader = createSessionHeaderAttacher({ gatewayPort })
    ctx.on?.('llm-pi-ai/request-headers', (request, headers, next) => {
      attachSessionHeader(request, headers)
      return typeof next === 'function' ? next() : headers
    })
  }

  // ── registration ────────────────────────────────────────────────────────────
  const routes = () => Object.keys(state().membership)
  const registration = ctx.llm.registerAdapter(initialRoutes, adapter)
  ctx.llm.registerConfigurableProviders?.([
    { provider: ROUTE_MAIN, displayName: ROUTE_LABELS[ROUTE_MAIN], settingsNs: ctx.fiber?.entry?.options?.id ?? name, settingsPath: [] },
  ])

  // Advertise a probe endpoint for the in-app "detect models" button. It offers
  // what the picker itself advertises — a model the gateway refuses to route at
  // all must not be addable to a profile just because it still appears in the
  // upstream listing. Automatic availability probing is disabled by owner
  // policy, so discovery refreshes the listing only.
  ctx.llm.registerModelDiscovery?.(ctx.fiber?.entry?.options?.id ?? name, async () => {
    await refreshCatalog({ probe: false, force: true })
    const advertised = new Set(Object.values(state().membership).flat())
    return modelRuntime.catalog
      .filter(entry => advertised.has(entry.id))
      .map(entry => ({
        id: entry.id,
        name: entry.name,
        contextWindow: entry.contextWindow,
        maxTokens: entry.maxOutput,
        ...modelFeatures(entry), maxOutput: entry.maxOutput,
        inputModalities: entry.inputModalities ?? (entry.vision ? ['text', 'image'] : ['text']),
      }))
  })

  ctx.on?.('loader/volatile-update', emitTopology)

  /**
   * A freshly started outlet needs a moment before its nodes carry traffic: the
   * first read comes back empty. Retry a few times so the settings page gets a
   * reading; no availability probe is fired here (automatic probing is off).
   */
  async function settleOutletWatch() {
    let lastError
    for (let attempt = 0; attempt < 4; attempt++) {
      await new Promise(resolve => setTimeout(resolve, attempt === 0 ? 2500 : 5000))
      if (disposed) return
      try {
        if (await watchEgress()) {
          // The exit answers, but url-test may not have ranked a node yet: read
          // the selection now, and once more a beat later so the settings page
          // does not sit on an empty node until the next periodic tick.
          await readOutletStatus().catch(() => {})
          const later = setTimeout(() => {
            if (!disposed) void readOutletStatus().catch(() => {})
          }, 5000)
          later.unref?.()
          return
        }
      } catch (error) {
        lastError = error
      }
    }
    logger.warn?.(
      `our-free-model: egress changed but the new exit never answered; leaving verdicts alone`
      + (lastError ? ` (${lastError?.message ?? lastError})` : ''),
    )
  }

  // ── forward listener ────────────────────────────────────────────────────────
  // Both reconciles get a serialisation gate: two callers (the boot refresh and
  // every settings POST) used to overlap, and whichever bind finished last wrote
  // its entry-time snapshot of the settings back over the other one - rolling
  // the user's just-saved `enabled` edits back, or leaving an orphan listener
  // behind. The waiter re-runs after the first settles; the early-exit below
  // makes that rerun free when nothing changed.
  let forwardSyncInFlight = null
  async function syncForward() {
    while (forwardSyncInFlight !== null) await forwardSyncInFlight.catch(() => {})
    const run = syncForwardOnce()
    forwardSyncInFlight = run
    try { await run } finally { if (forwardSyncInFlight === run) forwardSyncInFlight = null }
  }
  async function syncForwardOnce() {
    const desired = settings.get().forward ?? {}
    const tlsPaths = tlsPathsOf(settings.get())
    const wanted = desired.enabled === true
    // A listener already bound where the settings want it is left alone. Two
    // callers reconcile the same state — the boot refresh and every settings
    // POST — and the second one used to close and re-bind the port anyway,
    // resetting whatever request was in flight on the old socket.
    if (forward !== null && wanted
      && forward.host === (desired.host || '127.0.0.1')
      && forward.requestedPort === (Number.isFinite(Number(desired.port)) ? Math.trunc(Number(desired.port)) : 0)
      && forward.tlsCertPath === tlsPaths.certPath
      && forward.tlsKeyPath === tlsPaths.keyPath) return
    if (forward === null && !wanted) return
    let tls = null
    if (wanted) {
      // Validate the new configuration before closing the listener that is
      // already serving. A bad TLS path or a mismatched pair must leave the
      // previous door open and put the error on the settings page, not take the
      // whole gateway down while the user is editing settings.
      if (!isLoopbackHost(desired.host || '127.0.0.1')) {
        forwardError = 'the forward listener binds a loopback address only'
        logger.warn?.(`our-free-model: forward listener not started (${forwardError})`)
        return
      }
      try {
        tls = resolveTls(settings.get())
      } catch (error) {
        forwardError = `TLS material is unusable (${String(error?.code ?? error?.message ?? error)})`
        logger.warn?.(`our-free-model: forward listener not started (${forwardError})`)
        return
      }
    }
    if (forward !== null) {
      const closing = forward
      forward = null
      await closing.close().catch(() => {})
    }
    if (!wanted) {
      forwardError = ''
      forwardNotice = ''
      return
    }
    try {
      const gatewayLimiter = createGatewayLimiter()
      forward = await startForwardServer({
        config: () => {
          const current = settings.get().forward ?? {}
          return { host: current.host || '127.0.0.1', port: current.port ?? 0, enabled: current.enabled === true, key: forwardKey() }
        },
        complete: (request, onChunk) => runForwarded(request, onChunk),
        modelRows: publicModelRows, media,
        authenticate: key => gatewayPrincipal(key),
        authorize: ({ principal, scope, model }) => gatewayKeyAllows(principal, { scope, model }),
        gatewayAdmit: ({ principal, estimateTokens }) => gatewayLimiter.admit(principal, { estimateTokens }),
        gatewaySettle: ({ principal, estimatedTokens, actualTokens }) => gatewayLimiter.settle(principal, { estimatedTokens, actualTokens }),
        onGatewayUsage: event => {
          try { recordGatewayUsage(stats, event.principal?.id, { tokens: event.tokens, estimatedTokens: event.estimatedTokens, status: event.status }) } catch { /* telemetry never blocks inference */ }
        },
        // Read per request, not captured: the settings page can flip a switch
        // while the listener is up, and a captured snapshot would keep answering
        // a disabled optimization until the next restart.
        optimize: () => optimizeConfig(settings.get().localOptimize),
        handleRequest: async (req, res) => pluginStudio ? pluginStudio.handleAgentRequest(req, res) : false,
        log: message => logger.warn?.(`our-free-model forward: ${message}`),
        onTrace: event => logger.info?.(`our-free-model request: ${JSON.stringify(event)}`),
        tls,
      })
      forward.tlsCertPath = tlsPaths.certPath
      forward.tlsKeyPath = tlsPaths.keyPath
      forwardError = ''
      // Keep the requested configuration; the bound port belongs to runtime state.
      forwardNotice = forward.fellBack === true && forward.bindError !== null
        ? `port ${forward.requestedPort} is not available on this machine (${forward.bindError.code}); the listener is on port ${forward.port} instead`
        : ''
      if (forwardNotice !== '') logger.warn?.(`our-free-model forward: ${forwardNotice}`)
      void pluginStudio?.restoreAgentBindings?.().catch(error => logger.warn?.(`our-free-model: Local Studio agent bindings unavailable (${error?.code ?? 'NOT_READY'})`))
    } catch (error) {
      forwardError = String(error?.message ?? error)
      logger.warn?.(`our-free-model: forward listener could not start (${forwardError})`)
    }
  }

  function forwardKey() {
    const current = settings.get()
    if (typeof current.forwardKey === 'string' && current.forwardKey !== '') return current.forwardKey
    const minted = generateKey()
    settings.update({ forwardKey: minted })
    settings.flush()
    return minted
  }

  function gatewayKeyRecords() {
    const value = settings.get().gatewayKeys
    return Array.isArray(value) ? value : []
  }

  function gatewayPrincipal(key) {
    try { return authenticateGatewayKey(gatewayKeyRecords(), key) } catch { return null }
  }

  /**
   * The relay's own key. Never the local one: a key that has to travel to other
   * devices on a network is a key that will eventually leak, and a leak must
   * cost a rotation here rather than every tool already wired to the local port.
   */
  function relayKey() {
    const current = settings.get()
    if (typeof current.forwardLanKey === 'string' && current.forwardLanKey !== '') return current.forwardLanKey
    const minted = generateKey()
    settings.update({ forwardLanKey: minted })
    settings.flush()
    return minted
  }

  /**
   * IPv4 addresses another machine on this network could dial, best first.
   *
   * Read fresh on every ask — the panel polls it while the relay is on — because
   * the answer is a property of the machine's interfaces and they change under a
   * laptop that switched networks. The ordering lives in `rankLanAddresses`
   * (`src/forward.js`), next to the relay it describes.
   */
  function lanAddresses() {
    return rankLanAddresses(os.networkInterfaces())
  }

  /**
   * Reconcile the optional LAN relay.
   *
   * Deliberately not folded into `syncForward`: the two doors have separate
   * lives, and toggling the relay must not close and re-bind the local port
   * under a request that is already in flight on it.
   */
  let relaySyncInFlight = null
  async function syncRelay() {
    while (relaySyncInFlight !== null) await relaySyncInFlight.catch(() => {})
    const run = syncRelayOnce()
    relaySyncInFlight = run
    try { await run } finally { if (relaySyncInFlight === run) relaySyncInFlight = null }
  }
  async function syncRelayOnce() {
    const desired = settings.get().forward ?? {}
    const lan = desired.lan ?? {}
    const wanted = lan.enabled === true
    const host = String(lan.host ?? '').trim() || '0.0.0.0'
    const port = Number.isFinite(Number(lan.port)) && Number(lan.port) > 0 ? Math.trunc(Number(lan.port)) : 0
    const tlsPaths = tlsPathsOf(settings.get())
    const secure = forward?.secure === true
    if (relay !== null && wanted && forward !== null && relay.host === host && relay.port === port
      && relay.secure === secure && relay.tlsCertPath === tlsPaths.certPath && relay.tlsKeyPath === tlsPaths.keyPath) return
    if (relay === null && !wanted) return
    let tls = null
    if (wanted && forward !== null && desired.enabled === true) {
      // Validate before closing the relay that is already answering: a bad
      // certificate must leave the old door open and surface the error.
      if (port !== 0 && port === forward.port) {
        relayError = 'the LAN relay needs a port of its own'
        logger.warn?.(`our-free-model: LAN relay not started (${relayError})`)
        return
      }
      try {
        tls = resolveTls(settings.get())
      } catch (error) {
        relayError = `TLS material is unusable (${String(error?.code ?? error?.message ?? error)})`
        logger.warn?.(`our-free-model: LAN relay not started (${relayError})`)
        return
      }
    }
    if (relay !== null) {
      const closing = relay
      relay = null
      await closing.close().catch(() => {})
    }
    if (!wanted) {
      relayError = ''
      return
    }
    // Without the local listener there is nothing to relay to, and a relay on
    // the local port would dial itself. Both are settings mistakes worth naming
    // here rather than surfacing as a socket error later.
    if (desired.enabled !== true || forward === null) {
      relayError = 'the local forward listener is not running'
      return
    }
    try {
      relay = await startLanRelay({
        config: () => {
          const current = settings.get().forward ?? {}
          const currentLan = current.lan ?? {}
          return {
            enabled: currentLan.enabled === true,
            host: String(currentLan.host ?? '').trim() || '0.0.0.0',
            port: currentLan.port ?? 0,
            lanKey: relayKey(),
            localKey: forwardKey(),
            targetPort: forward?.port ?? 0,
            targetSecure: forward?.secure === true,
          }
        },
        tls,
        log: message => logger.warn?.(`our-free-model lan relay: ${message}`),
        onTrace: event => logger.info?.(`our-free-model request: ${JSON.stringify(event)}`),
      })
      relay.tlsCertPath = tlsPaths.certPath
      relay.tlsKeyPath = tlsPaths.keyPath
      relayError = ''
      // The port that was actually bound goes back into the settings, so the
      // address the page shows is the address that answers. Out of the CURRENT
      // settings — not the entry-time snapshot: an overlapped save during the
      // bind would otherwise be rolled back to the values this run started with.
      const settledForward = settings.get().forward ?? {}
      settings.update({ forward: { ...settledForward, lan: { ...(settledForward.lan ?? {}), port: relay.port } } })
      settings.flush()
    } catch (error) {
      relayError = String(error?.message ?? error)
      logger.warn?.(`our-free-model: LAN relay could not start (${relayError})`)
    }
  }

  // ── the channels' gateway relay ─────────────────────────────────────────────
  /**
   * The absorbed pack serves every 白嫖 provider through one OpenAI-compatible
   * gateway on the loopback. The relay is this plugin's own door in front of
   * it: callers authenticate with `chanGateway.relay.key` and the forwarded
   * hop is re-stamped with the gateway's own credential, which never leaves
   * the host. Off until asked for; the settings page owns the switch.
   */
  let chanRelay = null
  let chanRelayError = ''
  let chanRelaySyncInFlight = null

  function chanRelayKey() {
    const relay = settings.get().chanGateway?.relay ?? {}
    if (typeof relay.key === 'string' && relay.key !== '') return relay.key
    const minted = generateKey()
    settings.update({ chanGateway: { ...(settings.get().chanGateway ?? {}), relay: { ...(settings.get().chanGateway?.relay ?? {}), key: minted } } })
    settings.flush()
    return minted
  }

  function rotateChanRelayKey() {
    const minted = generateKey()
    settings.update({ chanGateway: { ...(settings.get().chanGateway ?? {}), relay: { ...(settings.get().chanGateway?.relay ?? {}), key: minted } } })
    settings.flush()
    return minted
  }

  /** The gateway's address and credential, read fresh: both can move (env). */
  function chanGatewayTarget() {
    return {
      port: chanGatewayPort(process.env),
      enabledByEnv: chanGatewayEnabled(process.env),
      credential: chanGatewayCredential({ profileContext: optional('profileContext'), env: process.env }),
    }
  }

  async function syncChanRelay() {
    while (chanRelaySyncInFlight !== null) await chanRelaySyncInFlight.catch(() => {})
    const run = syncChanRelayOnce()
    chanRelaySyncInFlight = run
    try { await run } finally { if (chanRelaySyncInFlight === run) chanRelaySyncInFlight = null }
  }
  async function syncChanRelayOnce() {
    const relay = settings.get().chanGateway?.relay ?? {}
    const wanted = relay.enabled === true
    const host = String(relay.host ?? '').trim() || '127.0.0.1'
    const port = Number.isFinite(Number(relay.port)) && Number(relay.port) > 0 ? Math.trunc(Number(relay.port)) : 0
    const target = chanGatewayTarget()
    if (chanRelay !== null && wanted && chanRelay.host === host && chanRelay.port === port) return
    if (chanRelay === null && !wanted) return
    if (chanRelay !== null) {
      const closing = chanRelay
      chanRelay = null
      await closing.close().catch(() => {})
    }
    if (!wanted) { chanRelayError = ''; return }
    if (port !== 0 && target.port === port) {
      chanRelayError = 'the relay needs a port of its own (the gateway listens on ' + target.port + ')'
      logger.warn?.(`our-free-model: channel gateway relay not started (${chanRelayError})`)
      return
    }
    try {
      chanRelay = await startChanRelay({
        config: () => {
          const current = settings.get().chanGateway?.relay ?? {}
          const targetNow = chanGatewayTarget()
          return {
            enabled: current.enabled === true,
            host: String(current.host ?? '').trim() || '127.0.0.1',
            port: current.port ?? 0,
            lanKey: chanRelayKey(),
            gatewayHost: '127.0.0.1',
            gatewayPort: targetNow.port,
            gatewayKey: targetNow.credential?.key ?? '',
          }
        },
        log: message => logger.warn?.(`our-free-model channel relay: ${message}`),
      })
      chanRelayError = ''
      // The bound port goes back into the settings, so the page shows the
      // address that actually answers (the OS picks when 0 was asked for).
      const settled = settings.get().chanGateway ?? {}
      settings.update({ chanGateway: { ...settled, relay: { ...(settled.relay ?? {}), port: chanRelay.port } } })
      settings.flush()
    } catch (error) {
      chanRelayError = String(error?.message ?? error)
      logger.warn?.(`our-free-model: channel gateway relay could not start (${chanRelayError})`)
    }
  }

  function chanRelayStatus() {
    const relay = settings.get().chanGateway?.relay ?? {}
    const target = chanGatewayTarget()
    return {
      relay: {
        enabled: relay.enabled === true,
        running: chanRelay !== null,
        host: chanRelay?.host ?? (String(relay.host ?? '').trim() || '127.0.0.1'),
        port: chanRelay?.port ?? relay.port ?? 0,
        hasKey: typeof relay.key === 'string' && relay.key !== '',
        error: chanRelayError,
      },
      gateway: {
        port: target.port,
        enabledByEnv: target.enabledByEnv,
        keyFound: target.credential !== null,
        keyFromEnv: target.credential?.fromEnv === true,
        keyPath: target.credential?.path ?? '',
      },
    }
  }


  // ── egress outlet ───────────────────────────────────────────────────────────
  /** One gateway round trip at a time; the panel polls, the throttle decides. */
  let latencyMeasureInFlight = null
  /**
   * Which node the outlet is carrying traffic on, and what it costs to reach the
   * gateway through it. Purely informational: every failure is a missing reading,
   * never an error, because the outlet itself may be perfectly healthy while the
   * controller call that describes it is not.
   */
  /**
   * The settings page asks "how long does opencode take to answer right now", and
   * the honest answer is a real round trip through the outlet — not the age of the
   * last catalog refresh. Re-reading the listing is the cheapest call that proves
   * the whole path (it is the same request the catalog uses, and free), so it is
   * reused here, throttled so a panel left open cannot turn into a loop.
   */
  async function measureGatewayLatency() {
    if (modelRuntime.gatewayLatency.at !== 0 && Date.now() - modelRuntime.gatewayLatency.at < 60_000) return
    if (latencyMeasureInFlight !== null) return await latencyMeasureInFlight.catch(() => {})
    const run = fetchListing()
      .then(() => {})
      .catch(error => {
        logger.debug?.(`our-free-model: gateway latency reading failed (${error?.message ?? error})`)
      })
    latencyMeasureInFlight = run
    try { await run } finally { if (latencyMeasureInFlight === run) latencyMeasureInFlight = null }
  }

  async function readOutletStatus() {
    const relay = outletRelay
    if (relay === null) {
      outletNode = { node: '', delayMs: 0, at: 0 }
      return { node: '', nodeDelayMs: 0, nodeAt: 0, latencyMs: 0, latencyAt: 0 }
    }
    await measureGatewayLatency().catch(() => {})
    const selection = await readOutletSelection(relay).catch(() => null)
    // A settled read is cached for `/summary`, which cannot await a round trip.
    if (outletRelay === relay) {
      outletNode = { node: selection?.node ?? '', delayMs: selection?.delayMs ?? 0, at: Date.now() }
    }
    return {
      node: selection?.node ?? '',
      nodeDelayMs: selection?.delayMs ?? 0,
      nodeAt: Date.now(),
      latencyMs: modelRuntime.gatewayLatency.ms,
      latencyAt: modelRuntime.gatewayLatency.at,
    }
  }
  // Same serialisation gate as the two listeners above: the boot chain and every
  // settings POST call this, and overlapping runs would leak a spawned mihomo
  // (the loser overwrites `outletRelay` while the winner's child still runs).
  let outletSyncInFlight = null
  /** What the currently running outlet was started with — restart on change. */
  let outletFingerprint = ''
  async function syncEgress() {
    while (outletSyncInFlight !== null) await outletSyncInFlight.catch(() => {})
    const run = syncEgressOnce()
    outletSyncInFlight = run
    try { await run } finally { if (outletSyncInFlight === run) outletSyncInFlight = null }
  }
  /**
   * Apply the settings file's lane exit pool to the egress layer.
   *
   * Boot-time sync; the settings route re-applies on every `freeLane` patch
   * through `sanitizeSettings` (which is where a bad address fails the write).
   * A stored entry that no longer parses is dropped with one log line — the lane
   * falls back to the global outlet rather than failing every turn.
   */
  function syncFreeLaneProxies() {
    const lane = settings.get().freeLane ?? {}
    const proxies = Array.isArray(lane.proxies) ? lane.proxies : []
    const legacy = String(lane.proxyUrl ?? '').trim()
    const effective = proxies.length > 0 ? proxies : (legacy === '' ? [] : [legacy])
    try {
      setFreeLaneProxies(effective)
      setFreeLaneMaxTries(lane.maxTries)
    } catch (error) {
      logger.warn?.(`our-free-model: an OpenCode lane exit address is invalid (${error?.message ?? error}); the lane keeps its current exits`)
      try { setFreeLaneProxies([]) } catch { /* nothing left to clear */ }
    }
  }
  syncFreeLaneProxies()
  async function syncEgressOnce() {
    const desired = settings.get().egress ?? {}
    const wanted = desired.enabled === true
    const mode = desired.mode === 'client' ? 'client' : 'subscription'
    const url = String(desired.url ?? '').trim()
    const mihomoPath = String(desired.mihomoPath ?? '').trim()
    const subscriptionIntervalSeconds = desired.subscriptionIntervalSeconds ?? 86400
    const fingerprint = `${mode}\n${url}\n${mihomoPath}\n${mode === 'subscription' ? subscriptionIntervalSeconds : ''}`
    if (outletRelay !== null && wanted && outletFingerprint === fingerprint && !outletRelay.dead) return
    if (outletRelay === null && !wanted) return
    if (outletRelay !== null) {
      const closing = outletRelay
      outletRelay = null
      outletFingerprint = ''
      await closing.close().catch(() => {})
      // The way out changed under every fetch: re-detect the exit so the pill and
      // the model verdicts describe the path the next request actually takes.
      void settleOutletWatch()
    }
    if (!wanted) {
      outletError = ''
      return
    }
    if (url === '') {
      outletError = 'the outlet needs a subscription or proxy URL'
      logger.warn?.(`our-free-model: egress outlet not started (${outletError})`)
      return
    }
    try {
      outletRelay = await startEgressRelay({
        config: () => {
          const current = settings.get().egress ?? {}
          return {
            mode: current.mode === 'client' ? 'client' : 'subscription',
            url: String(current.url ?? '').trim(),
            mihomoPath: String(current.mihomoPath ?? '').trim(),
            subscriptionIntervalSeconds: current.subscriptionIntervalSeconds,
          }
        },
        dataDir,
        log: message => logger.info?.(`our-free-model egress: ${message}`),
        onDead: scheduleOutletRestart,
      })
      outletFingerprint = fingerprint
      outletError = ''
      outletUpSince = Date.now()
      logger.info?.(`our-free-model: egress outlet up (${outletLabel(url)} via ${mode})`)
      // Same as the close path: the exit IP, its country and the region-gated
      // verdicts all moved with the outlet, so settle them now instead of at the
      // next periodic watch.
      void settleOutletWatch()
    } catch (error) {
      outletError = String(error?.message ?? error)
      logger.warn?.(`our-free-model: egress outlet could not start (${outletError})`)
    }
  }

  // A managed mihomo that dies mid-run used to leave the outlet bricked until
  // the user touched the settings page: the relay stays up but its dial port is
  // gone, so every upstream turn fails. syncEgressOnce already restarts a dead
  // relay with an unchanged fingerprint — this only calls it, with a backoff so
  // a mihomo that dies at boot cannot spin into a start/exit loop. A run that
  // lasted two minutes counts as healthy and resets the ladder.
  const OUTLET_STABLE_MS = 120_000
  let outletUpSince = 0
  let outletRestartAttempts = 0
  let outletRestartTimer = null
  function scheduleOutletRestart() {
    if (outletRestartTimer !== null) return
    if (Date.now() - outletUpSince >= OUTLET_STABLE_MS) outletRestartAttempts = 0
    const delay = Math.min(15_000 * 2 ** outletRestartAttempts, 600_000)
    outletRestartAttempts += 1
    logger.warn?.(`our-free-model: egress outlet went down; restarting in ${Math.round(delay / 1000)}s (attempt ${outletRestartAttempts})`)
    outletRestartTimer = setTimeout(() => {
      outletRestartTimer = null
      void syncEgress().catch(() => {})
    }, delay)
    outletRestartTimer.unref?.()
  }

  // ── hot reload + in-app upgrade ─────────────────────────────────────────────
  /**
   * Swap the running plugin for the code on disk. Called for explicit reloads
   * for development. A failed ordinary reload only restores runtime state;
   * it must never overwrite current edits with an unrelated upgrade backup.
   */
  async function reloadFromDisk() {
    const status = updater.status()
    if (status.applying) throw new Error('an upgrade is already running')
    if (status.recoveryRequired) throw new Error('restore the retained upgrade backup before reloading')
    if (status.restartRequired || !canSafelyHotReload(hostLoader(ctx), PKG_URL.href)) {
      return { ok: false, error: 'safe hot reload is unavailable in this host; restart the host to load installed files', restored: true, restartRequired: true }
    }
    const result = await selfReload(ctx, { logger, packageUrl: PKG_URL.href, entryUrl: ENTRY_URL })
    if (result.ok) return result
    throw new Error(result.error)
  }

  async function applyUpgrade(version) {
    if (managed) throw httpError(409, MANAGED_MESSAGE)
    if (isReloading()) throw new Error('a reload is already in progress')
    if (updater.status().restartRequired) throw new Error('the installed version is ready; restart the host before applying another update')
    const pendingKey = Symbol.for('our-free-model.pending-upgrade')
    let pending
    let resumeEngine
    try {
      const result = await updater.apply({
        version,
        // The optional workbench has its own data-directory executable and can
        // keep using the proxy while the owned legacy process releases its image.
        beforeInstall: async () => { resumeEngine = await magpieEngine.pauseForUpgrade() },
        activate: async (installed, candidateUrl) => {
          if (!canSafelyHotReload(hostLoader(ctx), PKG_URL.href)) {
            return { ok: false, error: 'safe hot reload is unavailable in this host; restart the host to load installed files', restored: true, restartRequired: true }
          }
          pending = { version: installed.version }
          globalThis[pendingKey] = pending
          return selfReload(ctx, { logger, packageUrl: PKG_URL.href, entryUrl: candidateUrl, expectedVersion: installed.version })
        },
      })
      if (typeof result?.version === 'string' && result.version !== ''
        && compareVersions(result.version, packageVersion) > 0) {
        releaseAnnouncements.noteUpdate(result.version)
      }
      // Notification uses the successor's stores and hub. The predecessor's
      // effects have already been disposed by the swap.
      try { pending?.notify?.() } catch (error) { logger.warn?.(`our-free-model: upgrade notification failed (${error?.message ?? error})`) }
      if (result.restartRequired === true) {
        settings.update({ installedVersion: result.version })
        settings.flush()
        push.emit('upgraded', { version: result.version, restartRequired: true })
      }
      return { ...result, reloaded: result.restartRequired !== true }
    } finally {
      if (globalThis[pendingKey] === pending) globalThis[pendingKey] = undefined
      if (resumeEngine && !disposed) {
        void resumeEngine({ restart: !updater.status().recoveryRequired })
          .then(status => status?.state === 'ready' ? magpieModels?.refresh() : undefined)
          .catch(error => logger.warn?.(`our-free-model: workbench restart after upgrade failed (${error?.message ?? error})`))
      }
    }
  }

  /**
   * Watch the installed package and hot-reload when its files change.
   * Off by default; the settings page flips it for development and demos.
   */
  let watcher = undefined
  function syncWatcher() {
    const safeReload = canSafelyHotReload(hostLoader(ctx), PKG_URL.href)
    if (!managed && settings.get().autoReloadWatch === true && !safeReload) {
      settings.update({ autoReloadWatch: false })
      settings.flush()
      logger.warn?.('our-free-model: disabled automatic hot reload because this host does not expose a safe package-module cache')
    }
    const wanted = !managed && settings.get().autoReloadWatch === true && safeReload
    if (wanted && watcher === undefined) {
      watcher = watchPackage(PKG_DIR, {
        logger,
        onChange: () => {
          const status = updater.status()
          if (isReloading() || status.applying || status.recoveryRequired) return
          logger.info?.('our-free-model: watched files changed; hot-reloading')
          void reloadFromDisk().catch(error => logger.warn?.(`our-free-model: hot reload failed (${error?.message ?? error})`))
        },
      })
    } else if (!wanted && watcher !== undefined) {
      watcher()
      watcher = undefined
    }
  }

  // ── browser-facing API ──────────────────────────────────────────────────────
  /**
   * Read a service the composition may or may not mount.
   *
   * `ctx.get` is cordis' opportunistic lookup: it answers `undefined` instead of
   * throwing when the service is absent — and also while it is merely not
   * provided yet, which matters because plugins load before the browser half has
   * published anything. So a service read this way is a snapshot: `connection` is
   * therefore resolved per request below, and `webServer` gets its own fiber (see
   * the `ctx.inject` at the end of this section).
   */
  const optional = service => (typeof ctx.get === 'function' ? ctx.get(service) : undefined)
  const fenceConnection = bindConnectionAdmission(ctx)
  // ── the absorbed free-channel pack ──────────────────────────────────────────
  /**
   * The 白嫖 channels — LobsterAI
   * (有道), Qoder / Qoder CN (阿里系), TRAE (字节), Cline, Loomy (讯飞), Raccoon
   * (商汤), MiniMax Code, ZCode (智谱) and Gemini (Google) — are
   * carried with local integration adaptations from the plugin that shipped them, vendored under
   * `vendor/channel-pack` (provenance in `vendor/channel-pack/NOTICE.md`). Mounting the
   * pack keeps every login flow, account pool, credit claim, model blacklist
   * and its local OpenAI gateway working as they were validated upstream,
   * instead of being re-implemented here and drifting.
   *
   * The pack runs on a fiber of its own, after `credentials`, `commands` and
   * `llm` exist. A composition without them — a headless TUI, the offline test
   * harness — keeps the free lane and loses only the channels, the same trade
   * this plugin makes for every optional service. `channelPack` is the state
   * bit `/summary` reports so the page can say *why* the channel list is empty
   * instead of showing nothing.
   */
  let channelPack = { state: 'pending', error: '' }
  ctx.inject(['credentials', 'commands', 'llm'], scoped => {
    let stopped = false
    scoped.effect(() => () => { stopped = true }, 'our-free-model: channel pack')
    // Dynamic import: the pack's own imports (the kernel's llm and credential
    // modules) are host-provided, and a composition that lacks them must still
    // load this plugin's free lane. `pack.js` is the bundled form of the
    // vendored tree (see scripts/build-channel-pack.mjs) — one file, so the
    // release manifest stays inside its file cap.
    void loadChannelPack({ isStopped: () => stopped }).then(pack => {
      if (stopped) return
      pack.apply(scoped, {
        disableOpencode: true,
        wrapTrae: (target, channelOf) => adapter.withTraeRecovery(target, channelOf),
        onHealth: sample => { if (!stopped) recordAccountHealth(stats, sample) },
        outlet: { active: egressActive, fetch: egressFetch },
      })
      channelPack = { state: 'ready', error: '' }
      void accountChannelRuntime.refresh().catch(error => logger.warn?.(`our-free-model: account catalog unavailable (${error?.message ?? error})`))
      logger.info?.('our-free-model: free-channel pack mounted (10 account providers)')
    }).catch(error => {
      if (stopped) return
      channelPack = { state: 'failed', error: String(error?.message ?? error).slice(0, 300) }
      logger.error?.(`our-free-model: free-channel pack unavailable (${channelPack.error})`)
    })
  })

  const logAdmissionRejection = surface => ({ status, source, reason }) => {
    // Fixed fields only: headers, request URLs and admission errors may contain
    // credentials. JSON API and SSE must report the same admission boundary.
    logger.warn?.(`our-free-model: ${surface} admission rejected status=${status} source=${source} reason=${reason}`)
  }
  const api = createApiRoutes({
    settings, stats, availability, leaderboard, catalog: () => modelRuntime.catalog, state, syncWatcher,
    refreshCatalog, refreshAvailability, syncForward, syncRelay, syncEgress, clearLaneBreaker, laneGate,
    extensions, marketStatsClient, nativeCandidate: managementCandidate,
    nativeChannels: () => nativeChannelSnapshot?.list() ?? [], studio: () => pluginStudio,
    bunAvailable,
    onVisibilityChanged: emitTopology,
    pool: fetchPoolSnapshot,
    eacAuth,
    picks,
    feedback,
    magpieEngine, optionalWorkbench,
    magpieModels,
    onEngineStarted: () => {
      settings.update({ magpieEnabled: true })
      settings.flush()
    },
    subscriptions, quota: quotaCenter,
    onSubscriptionsChanged: syncAggregateCatalog,
    // The sealed credential names the lane's base (`…/eac/v1`); the perf route
    // derives the site root from it so the metrics endpoint is found without a
    // second hard-coded address.
    sealedCredential: sealedCredentialOf,
    // ── the aggregate lane's settings surface ────────────────────────────────
    // The registry is static data; the configured half is the settings file with
    // every key masked. Writing one provider rebuilds the catalog and re-emits
    // the topology, because a provider the picker cannot see is a provider the
    // user cannot use, and the picker is driven by `llm/adapters-updated`.
    providers: {
      registry: () => publicProviderRegistry(settings.get().aggregate),
      configured: () => publicAggregate(settings.get().aggregate),
      get: id => getProvider(id, customProvidersOf(settings.get().aggregate)),
      save: async patch => {
        if (patch === null || typeof patch !== 'object') throw httpError(400, 'the request body must be a JSON object')
        const id = manualProviderId(patch.providerId)
        const provider = getProvider(id, customProvidersOf(settings.get().aggregate))
        if (!isUserProvider(provider)) throw httpError(400, `unknown provider "${id}"`)
        const section = settings.get().aggregate ?? {}
        const providers = { ...(section.providers ?? {}) }
        const previous = providers[id] ?? {}
        const next = { ...previous, addedAt: Number.isFinite(previous.addedAt) && previous.addedAt > 0 ? previous.addedAt : Date.now() }
        if (patch.enabled !== undefined) next.enabled = patch.enabled === true
        // An absent field keeps the stored value; an empty string clears it. That
        // is the difference between "the page did not touch the key" and "the user
        // emptied the box", and conflating them silently kept a key the user
        // believed they had removed.
        if (typeof patch.apiKey === 'string') next.apiKey = patch.apiKey.trim().slice(0, 512)
        if (typeof patch.baseUrl === 'string') {
          const url = patch.baseUrl.trim()
          if (url !== '' && !/^https?:\/\//i.test(url)) throw httpError(400, 'baseUrl must be an http(s) URL')
          next.baseUrl = url.slice(0, 512)
        }
        // #832: per-provider proxy override. An absent field keeps the stored
        // value; an empty string clears it (same convention as apiKey/baseUrl).
        // Validate through the same parser the lane uses so a typo fails the
        // write, not the first turn. Credentials are stored, never echoed.
        if (patch.proxy !== undefined) {
          try { providerProxy(patch.proxy) } catch { throw httpError(400, 'proxy must be a valid http(s), socks5 or socks5h URL') }
          next.proxy = patch.proxy.trim()
        }
        if (patch.keys !== undefined) {
          try { next.keys = normalizeKeyPool(patch.keys, previous.keys) } catch (error) { throw httpError(400, String(error?.message ?? 'invalid key pool')) }
        }
        const keysChanged = JSON.stringify(previous.keys ?? null) !== JSON.stringify(next.keys ?? null)
        if (next.proxy !== previous.proxy || next.baseUrl !== previous.baseUrl || next.apiKey !== previous.apiKey || keysChanged) {
          delete next.lastTest
          if (next.modelMetadata) {
            delete next.modelMetadata
            delete next.discovered
          }
        }
        if (Array.isArray(patch.models)) next.models = patch.models.map(value => String(value ?? '').trim()).filter(value => value !== '').slice(0, 300)
        providers[id] = next
        settings.update({ aggregate: { ...section, providers } })
        settings.flush()
        syncAggregateCatalog()
        return publicAggregate(settings.get().aggregate)
      },
      saveCustom: async ({ customProvider } = {}) => {
        const section = settings.get().aggregate ?? {}
        const customProviders = { ...(section.customProviders ?? {}) }
        const candidateId = typeof customProvider?.id === 'string' ? customProvider.id.trim().toLowerCase() : ''
        const previous = candidateId !== '' && Object.hasOwn(customProviders, candidateId) ? customProviders[candidateId] : undefined
        let provider
        try { provider = normalizeCustomProvider(mergeCustomProviderUpdate(customProvider, previous)) } catch (error) { throw httpError(400, String(error?.message ?? error)) }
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
        settings.update({ aggregate: { ...section, customProviders, providers } })
        settings.flush()
        syncAggregateCatalog()
        return publicAggregate(settings.get().aggregate)
      },
      removeCustom: async id => {
        const providerId = manualProviderId(id)
        const section = settings.get().aggregate ?? {}
        const customProviders = { ...(section.customProviders ?? {}) }
        if (!Object.hasOwn(customProviders, providerId)) throw httpError(400, 'unknown provider')
        delete customProviders[providerId]
        const providers = { ...(section.providers ?? {}) }
        delete providers[providerId]
        settings.update({ aggregate: { ...section, customProviders, providers } })
        settings.flush()
        syncAggregateCatalog()
        return publicAggregate(settings.get().aggregate)
      },
      remove: async id => {
        const providerId = manualProviderId(id)
        if (!isUserProvider({ id: providerId })) throw httpError(400, 'unknown provider')
        const section = settings.get().aggregate ?? {}
        const providers = { ...(section.providers ?? {}) }
        delete providers[providerId]
        settings.update({ aggregate: { ...section, providers } })
        settings.flush()
        syncAggregateCatalog()
        return publicAggregate(settings.get().aggregate)
      },
      test: async id => {
        const providerId = manualProviderId(id)
        if (!isUserProvider(getProvider(providerId, customProvidersOf(settings.get().aggregate)))) throw httpError(400, `unknown provider "${providerId}"`)
        const started = settings.get().aggregate?.providers?.[providerId]
        const result = await testProvider(settings.get().aggregate ?? {}, providerId)
        // The verdict is persisted so the page can show "verified 3 minutes ago"
        // without spending a probe on every mount. It is a reading, not a
        // credential, so it rides the public section as-is.
        const section = settings.get().aggregate ?? {}
        const providers = { ...(section.providers ?? {}) }
        if (started && providers[providerId] === started) {
          providers[providerId] = { ...providers[providerId], lastTest: { at: Date.now(), ok: result.ok === true, status: result.status ?? 0, message: String(result.message ?? '').slice(0, 300) } }
          settings.update({ aggregate: { ...section, providers } })
          settings.flush()
        }
        return result
      },
      discover: async id => {
        const providerId = manualProviderId(id)
        if (!isUserProvider(getProvider(providerId, customProvidersOf(settings.get().aggregate)))) throw httpError(400, `unknown provider "${providerId}"`)
        const started = settings.get().aggregate ?? {}
        const snapshot = await discoverModels(started, providerId, { force: true })
        const ids = snapshot?.rows.map(row => row.id) ?? null
        if (ids === null) return { models: null, note: 'this provider declares no model listing' }
        const section = settings.get().aggregate ?? {}
        const providers = { ...(section.providers ?? {}) }
        if (providers[providerId] !== undefined && providers[providerId] === started.providers?.[providerId]) {
          providers[providerId] = { ...providers[providerId], discovered: ids, modelMetadata: snapshot }
          settings.update({ aggregate: { ...section, providers } })
          settings.flush()
          syncAggregateCatalog()
        }
        return { models: ids, metadata: snapshot.rows }
      },
    },
    // ── fallback chains ─────────────────────────────────────────────────────
    combos: {
      list: () => {
        const current = state()
        return {
          ...comboSettingsView(settings.get().combos, current.routing.paused),
          suggestion: modelRuntime.suggestCombo(),
          // Every id a chain may reference, with the display name the picker uses —
          // the editor offers a searchable list instead of a free-text field, so a
          // typo cannot become a chain link that silently never resolves.
          models: visibleModelRows(current.catalog, eacAuth.cached()).map(entry => ({
            id: entry.id, name: entry.name, channel: entry.channel ?? 'free', vision: entry.vision === true,
            contextWindow: entry.contextWindow, maxOutput: entry.maxOutput,
            ...(isComboEntry(entry) ? { available: entry.available !== false, stays: entry.stays ?? 'off', listed: entry.listed !== false } : {}),
          })),
          usable: current.catalog.filter(isComboEntry).map(publicCombo),
          strategies: [...COMBO_STRATEGIES],
        }
      },
      preview: patch => {
        // Preview accepts only what a save or import could keep: an empty or
        // duplicated member list, and weights that do not describe the selected
        // members, used to be clamped or ignored here.
        const models = patch?.models
        const strategy = patch?.strategy ?? 'fallback'
        const weights = patch?.weights
        if (patch === null || typeof patch !== 'object' || Array.isArray(patch)
          || !Array.isArray(models) || models.length < 1 || models.length > 100
          || new Set(models).size !== models.length
          || models.some(id => typeof id !== 'string' || id.trim() === '' || id.length > 300)
          || !COMBO_STRATEGIES.includes(strategy)
          || (weights !== undefined && (weights === null || typeof weights !== 'object' || Array.isArray(weights)
            || Object.keys(weights).some(id => !models.includes(id))
            || Object.values(weights).some(weight => !Number.isFinite(weight) || weight < 0 || weight > 1000)))) {
          throw httpError(400, '预览参数无效')
        }
        const { entry, order } = previewCombo(normalizeCombos(settings.get().combos), models, strategy, state(), weights)
        return { capacity: entry ? publicCombo(entry) : null, order }
      },
      save: async patch => {
        if (patch === null || typeof patch !== 'object') throw httpError(400, 'the request body must be a JSON object')
        const rows = normalizeCombos(patch.combos)
        if (hasComboCycle(rows)) throw httpError(400, '嵌套路由组形成循环引用')
        // Stored as entered. Links that name nothing right now are kept on purpose:
        // a chain that reaches an EAC model is still correct on a day the lane is
        // closed, and dropping the link would quietly rewrite the user's chain.
        const previous = settings.get()
        try {
          settings.update({ combos: rows })
          settings.flush()
          if (settings.writeFailed) throw new Error('could not persist routing settings; check data directory permissions and disk space')
        } catch (error) {
          settings.value = previous
          throw Object.assign(httpError(500, 'could not persist routing settings; check data directory permissions and disk space'), { code: 'ROUTING_PERSIST_FAILED' })
        }
        const catalog = syncAggregateCatalog()
        return { ...comboSettingsView(rows, state().routing.paused), usable: catalog.filter(isComboEntry).map(publicCombo) }
      },
      import: async patch => {
        if (patch === null || typeof patch !== 'object' || !Array.isArray(patch.combos)
          || patch.combos.length === 0 || patch.combos.length > 1000) {
          throw httpError(400, '路由组配置无效')
        }
        const previous = normalizeCombos(settings.get().combos)
        const rows = patch.combos
        const names = new Set(previous.map(row => row.name.normalize('NFKC').trim().toLowerCase()))
        for (const row of rows) {
          if (row === null || typeof row !== 'object' || Array.isArray(row)
            || Object.keys(row).some(key => !['id', 'name', 'models', 'strategy', 'stickyLimit', 'weights', 'enabled', 'stays', 'listed', 'context', 'compact'].includes(key))
            || typeof row.name !== 'string' || !row.name.trim() || row.name.length > 120 || /[\0\r\n]/.test(row.name)
            || !Array.isArray(row.models) || row.models.length === 0 || row.models.length > 100
            || row.models.some(id => typeof id !== 'string' || !id.trim() || id.length > 300 || id === row.id)
            || new Set(row.models).size !== row.models.length
            || row.strategy !== undefined && !COMBO_STRATEGIES.includes(row.strategy)
            || row.stickyLimit !== undefined && (!Number.isInteger(row.stickyLimit) || row.stickyLimit < 1 || row.stickyLimit > 100)
            || row.weights !== undefined && (row.weights === null || typeof row.weights !== 'object' || Array.isArray(row.weights)
              || Object.keys(row.weights).length > 100
              || Object.keys(row.weights).some(id => !row.models.includes(id))
              || Object.entries(row.weights).some(([id, value]) => typeof id !== 'string' || id.length === 0 || id.length > 300
                || !Number.isFinite(Number(value)) || Number(value) < 0 || Number(value) > 1000))
            || row.enabled !== undefined && typeof row.enabled !== 'boolean'
            || row.stays !== undefined && !COMBO_STAYS.includes(row.stays)
            || row.listed !== undefined && typeof row.listed !== 'boolean'
            || row.context !== undefined && (!Number.isSafeInteger(row.context) || row.context < 1 || row.context > 100_000_000)
            || row.compact !== undefined && (!Number.isSafeInteger(row.compact) || row.compact < 1 || row.compact > 100_000_000)
            || row.id !== undefined && (typeof row.id !== 'string' || !/^combo:[a-z0-9][a-z0-9_-]{0,95}$/.test(row.id))) {
            throw httpError(400, '路由组配置无效')
          }
          const key = row.name.normalize('NFKC').trim().toLowerCase()
          if (names.has(key)) throw Object.assign(httpError(409, '路由组名称或 ID 重复，请修改后重试'), { code: 'ROUTING_IMPORT_CONFLICT' })
          names.add(key)
        }
        const combined = normalizeCombos([...previous, ...rows])
        if (combined.length !== previous.length + rows.length) {
          throw Object.assign(httpError(409, '路由组名称或 ID 重复，请修改后重试'), { code: 'ROUTING_IMPORT_CONFLICT' })
        }
        const known = new Set([...state().catalog.map(entry => entry.id), ...combined.map(row => row.id)])
        if (rows.some(row => row.models.some(id => !known.has(id)))) throw httpError(400, '所选模型或路由组已不存在，请刷新模型清单')
        if (hasComboCycle(combined)) throw httpError(400, '嵌套路由组形成循环引用')
        const previousSettings = settings.get()
        try {
          settings.update({ combos: combined })
          settings.flush()
          if (settings.writeFailed) throw new Error('could not persist routing settings')
        } catch {
          settings.value = previousSettings
          throw Object.assign(httpError(500, '无法保存路由组，请检查数据目录权限和磁盘空间'), { code: 'ROUTING_PERSIST_FAILED' })
        }
        const catalog = syncAggregateCatalog()
        return { combos: combined, usable: catalog.filter(isComboEntry).map(publicCombo), imported: rows.length }
      },
    },
    // ── token savers ────────────────────────────────────────────────────────
    tokenSaver: {
      get: () => ({ ...publicTokenSaver(settings.get().tokenSaver), savings: buildStats(stats.get(), state().catalog).savings }),
      set: async patch => {
        if (patch === null || typeof patch !== 'object') throw httpError(400, 'the request body must be a JSON object')
        const current = settings.get().tokenSaver ?? {}
        const prompts = { ...(current.prompts ?? {}) }
        if (patch.prompts !== null && typeof patch.prompts === 'object') {
          if (patch.prompts.caveman !== undefined) {
            const level = String(patch.prompts.caveman)
            if (!CAVEMAN_LEVELS.includes(level)) throw httpError(400, `caveman level must be one of ${CAVEMAN_LEVELS.join(', ')}`)
            prompts.caveman = level
          }
          if (patch.prompts.ponytail !== undefined) {
            const level = String(patch.prompts.ponytail)
            if (!PONYTAIL_LEVELS.includes(level)) throw httpError(400, `ponytail level must be one of ${PONYTAIL_LEVELS.join(', ')}`)
            prompts.ponytail = level
          }
        }
        let headroom
        if (patch.headroom !== null && typeof patch.headroom === 'object') {
          const previous = saverConfig({ tokenSaver: current }).headroom
          headroom = { ...previous }
          if (patch.headroom.enabled !== undefined) headroom.enabled = patch.headroom.enabled === true
          if (patch.headroom.compressUserMessages !== undefined) headroom.compressUserMessages = patch.headroom.compressUserMessages === true
          if (patch.headroom.url !== undefined) {
            const url = String(patch.headroom.url ?? '').trim()
            // An empty URL is legal — it is how the section is switched off —
            // but anything set must be a URL this module would actually dial.
            // Reject an oversized URL instead of persisting a truncated one:
            // the connection test runs against the full address the user typed.
            if (url.length > 512) throw httpError(400, 'the Headroom URL must be at most 512 characters')
            if (url !== '' && buildCompressEndpoint(url) === '') {
              throw httpError(400, 'the Headroom URL must be a credential-free http(s) address')
            }
            headroom.url = url
          }
          if (patch.headroom.timeoutMs !== undefined) {
            const timeout = Number(patch.headroom.timeoutMs)
            if (!Number.isFinite(timeout) || timeout <= 0 || timeout > 60000) throw httpError(400, 'the Headroom timeout must be between 1 and 60000 ms')
            headroom.timeoutMs = Math.trunc(timeout)
          }
        }
        settings.update({ tokenSaver: {
          ...current,
          prompts,
          ...headroom === undefined ? {} : { headroom },
          ...patch.enabled === undefined ? {} : { enabled: patch.enabled === true },
          ...patch.rtk === undefined ? {} : { rtk: patch.rtk === true },
        } })
        settings.flush()
        return publicTokenSaver(settings.get().tokenSaver)
      },
    },
    // ── the five local answers ──────────────────────────────────────────────
    localOptimize: {
      get: () => publicLocalOptimize(settings.get().localOptimize),
      set: async patch => {
        if (patch === null || typeof patch !== 'object') throw httpError(400, 'the request body must be a JSON object')
        const current = settings.get().localOptimize ?? {}
        const next = { ...current }
        if (patch.enabled !== undefined) next.enabled = patch.enabled === true
        for (const kind of OPTIMIZATION_KINDS) if (patch[kind] !== undefined) next[kind] = patch[kind] === true
        settings.update({ localOptimize: next })
        settings.flush()
        return publicLocalOptimize(settings.get().localOptimize)
      },
    },
    // Connection recipes for the local gateway, generated from the live port and
    // key so the page never shows a stale address after a port fallback.
    clients: () => clientSnippets({
      forward: { running: forward !== null, port: forward?.port ?? 0, secure: forward?.secure === true, lan: { running: relay !== null, port: relay?.port ?? 0, addresses: lanAddresses(), secure: relay?.secure === true } },
      key: settings.get().forwardKey ?? '',
      lanKey: settings.get().forwardLanKey ?? '',
      models: visibleModelRows(publicModelRows(), eacAuth.cached(), state().catalog).map(row => row.id),
    }),
    // The absorbed channel pack's liveness, for the 白嫖接入 page: the page
    // renders its channel grid from this bit plus the pack's own RPC.
    channels: () => ({ ...channelPack, ...accountChannelRuntime.state() }),
    chanRelay: {
      status: chanRelayStatus,
      apply: async patch => {
        const current = settings.get().chanGateway ?? {}
        const relay = { ...(current.relay ?? {}) }
        if (patch === null || typeof patch !== 'object') throw httpError(400, 'the request body must be a JSON object')
        if (patch.enabled !== undefined) relay.enabled = patch.enabled === true
        if (patch.host !== undefined) {
          const host = String(patch.host ?? '').trim()
          if (host !== '' && host !== '127.0.0.1' && host !== 'localhost' && host !== '0.0.0.0' && host !== '::') {
            throw httpError(400, 'host must be one of 127.0.0.1, localhost, 0.0.0.0, ::')
          }
          relay.host = host === 'localhost' ? '127.0.0.1' : host
        }
        if (patch.port !== undefined) {
          const port = Number(patch.port)
          if (!Number.isInteger(port) || port < 0 || port > 65535) throw httpError(400, 'port must be an integer between 0 and 65535')
          relay.port = port
        }
        settings.update({ chanGateway: { ...current, relay } })
        settings.flush()
        await syncChanRelay()
        return chanRelayStatus()
      },
      key: () => chanRelayKey(),
      rotate: rotateChanRelayKey,
    },
    // Whether the co-paid lane is open on this host at all — the settings page's
    // one-bit answer to "why do I see no EAC group" (issue #60). Reads the gate,
    // not the listing: a closed gate and a dead relay are different sentences.
    laneAvailable: () => sealedCredentialOf() !== null,
    forwardInfo: () => ({
      running: forward !== null,
      secure: forward?.secure === true,
      port: forward?.port ?? 0,
      error: forwardError,
      notice: forwardNotice,
      egress: modelRuntime.egress,
      lan: {
        running: relay !== null,
        secure: relay?.secure === true,
        port: relay?.port ?? 0,
        host: relay?.host ?? '',
        error: relayError,
        addresses: lanAddresses(),
      },
    }),
    // The subscription URL is a credential: only its masked label ever leaves
    // this process. `active` mirrors what egressFetch is actually doing right
    // now (direct until the relay finishes starting, direct again once closed).
    egressInfo: () => ({
      running: outletRelay !== null,
      active: outletRelay !== null,
      mode: outletRelay?.mode ?? '',
      outlet: outletRelay === null ? '' : outletLabel(outletRelay.url ?? ''),
      // Cached readings: `/summary` is synchronous, so the live controller call
      // lives in `outletStatus` below and only the last answer is echoed here.
      node: outletNode.node,
      nodeDelayMs: outletNode.delayMs,
      nodeAt: outletNode.at,
      latencyMs: modelRuntime.gatewayLatency.ms,
      latencyAt: modelRuntime.gatewayLatency.at,
      // `dead` is the managed mihomo dying after startup — surfaced through the
      // same field so the settings page shows why traffic fell back to direct.
      error: outletError !== '' ? outletError : (outletRelay?.dead ?? ''),
    }),
    // The settings page polls this while the outlet is on: which node url-test is
    // carrying traffic on is mihomo's own state, and it changes without anything
    // else in this process moving.
    outletStatus: () => readOutletStatus(),
    rotateKey: () => {
      const minted = generateKey()
      settings.update({ forwardKey: minted })
      settings.flush()
      return minted
    },
    rotateLanKey: () => {
      const minted = generateKey()
      settings.update({ forwardLanKey: minted })
      settings.flush()
      return minted
    },
    testModel: (id, effort, options) => modelRuntime.testModel(id, effort, options),
    meta: () => ({
      version: packageVersion,
      distribution,
      restartRequired: updater.status().restartRequired === true,
      generation,
      reloadedAt: settings.get().reloadedAt ?? 0,
      reloadCount: settings.get().reloadCount ?? 0,
      reloadNoticeSeen: settings.get().reloadNoticeSeen ?? 0,
      dataDir,
      autoReloadWatch: settings.get().autoReloadWatch === true,
      lastReload: globalThis[Symbol.for('our-free-model.last-reload')] ?? undefined,
      purgeSample: globalThis[Symbol.for('our-free-model.purge-sample')] ?? undefined,
    }),
    announcements: {
      view: feedView,
      /** Persist the complete acked set the caller assembled (full-replace
       *  semantics: the caller decides additions *and* clearings). */
      ack: ids => {
        settings.update({ announcementsAcked: [...ids] })
        settings.flush()
        return feedView()
      },
      refresh: () => releaseAnnouncements.refresh(),
    },
    update: {
      status: updateView,
      check: async () => {
        if (managed) throw httpError(409, MANAGED_MESSAGE)
        const result = await checkForUpdates()
        pushUpdate(true)
        return result
      },
      prompt: action => {
        if (managed) throw httpError(409, MANAGED_MESSAGE)
        const status = updater.status()
        if (status.available !== true) throw httpError(409, 'no update is available to prompt')
        const previous = settings.get()
        settings.update(updatePromptPatch(previous, action, status.latest))
        settings.flush()
        if (settings.writeFailed === true) {
          settings.value = previous
          throw httpError(500, 'could not persist update prompt preference')
        }
        return updateView()
      },
      reschedule: syncAutomaticUpdateCheck,
      apply: applyUpgrade,
    },
    hotReload: () => {
      if (managed) throw httpError(409, MANAGED_MESSAGE)
      return reloadFromDisk()
    },
    /** Fixed for this generation; the settings API cannot flip it (see below). */
    managedDistribution: managed,
    push,
    connection: fenceConnection,
    onAdmissionRejection: logAdmissionRejection('settings API'),
    /** Read on every ask, so a machine that changed networks answers with the
     *  interfaces it has now rather than the ones the relay started on. */
    lanAddresses,
    logger,
  })

  // The dashboard half runs in its own fiber so that a composition without an
  // HTTP server cannot take the model lane down with it.
  //
  // `ctx.inject(deps, callback)` is cordis' "run this once these services exist":
  // the callback pends while `webServer` is absent *or merely not provided yet*,
  // and is re-run if the service is replaced. That pending is the whole point —
  // reading `ctx.get('webServer')` once at apply time answered `undefined` in the
  // real web composition (plugins load before the browser half publishes it), the
  // routes never registered, and the settings page had no data source while a web
  // server was busy serving it.
  ctx.inject(['webServer'], scoped => {
    const server = scoped.webServer
    scoped.effect(() => server.register({ kind: 'prefix', path: '/api/our-free-model', auth: 'required', handler: api }), 'our-free-model: api routes')
    // The events stream is an exact route: exact dispatch outranks the prefix, so
    // the hub's handler owns the socket while every other path still lands on the
    // JSON API.
    scoped.effect(() => server.register({ kind: 'exact', path: '/api/our-free-model/events', auth: 'required', handler: eventsRoute }), 'our-free-model: events stream')
    // The Hub belongs to this plugin generation. A webServer rebind only
    // remounts the routes and must never open a second store or gateway.
    if (!pluginStudio && !disposed) {
      const baseUrl = () => {
        if (!forward) return null
        const address = String(forward.server.address()?.address ?? forward.host)
        return `${forward.secure ? 'https' : 'http'}://${address.includes(':') && !address.startsWith('[') ? `[${address}]` : address}:${forward.port}`
      }
      pluginStudio = createPluginStudio({
        dataDir, logger, settings, runtime: modelRuntime, eac: eacModels,
        eacAccess: () => eacAuth.status(), gateway: localGateway,
        onReady: hub => {
          media.audio = createAudioHttp({ service: hub.createAudioAdapter(eacModels) })
          const mediaModule = hub.registry?.module?.('media')
          if (mediaModule) media.images = createMediaGateway(mediaModule).images
        },
        nativeCandidate: managementCandidate,
        eacAuth: { status: () => eacAuth.status() },
        usageStats: () => buildStats(stats.get(), modelRuntime.catalog),
        testModel: (id, effort, options) => modelRuntime.testModel(id, effort, options),
        getForward: () => forward ? { url: baseUrl(), port: forward.port } : null,
        forwardKey,
        getAgentOrigin: baseUrl,
        version: packageVersion,
      })
    }
    logger.info?.('our-free-model: settings API mounted at /api/our-free-model')
  })

  /** Adopt one request as a live push stream, after the trust fence. */
  function eventsRoute(req, res, peer) {
    const rejection = rejectionFor(req, fenceConnection, logAdmissionRejection('events'), peer)
    if (rejection !== undefined) {
      res.writeHead(rejection, { 'content-type': 'text/plain; charset=utf-8' })
      res.end(rejection === 401 ? 'unauthorized' : rejection === 503 ? 'admission unavailable' : 'forbidden')
      return
    }
    push.attach(req, res, helloPayload(), peer?.signal)
  }

  function helloPayload() {
    return {
      version: packageVersion,
      announcements: { unread: feedView().unread, fetchedAt: feedView().fetchedAt },
      update: { available: updater.status().available, latest: updater.status().latest },
      reloadedAt: settings.get().reloadedAt ?? 0,
    }
  }

  // ── boot + background loop ──────────────────────────────────────────────────
  ctx.effect(() => () => {
    startup.abort()
    nativeModels?.close()
    nativeChannelSnapshot?.close()
    quotaCenter.close()
    const nativeClosing = nativeCandidateReady?.then(candidate => candidate.close()).catch(() => {}).finally(() => candidateOptions?.then(options => options.close?.()).catch(() => {}))
    const extensionsClosing = Promise.resolve(nativeClosing).then(() => extensions.dispose())
    magpieModels?.close()
    const closing = magpieEngine.close()
    const studioClosing = pluginStudio?.close()
    const marketClosing = marketStatsClient?.then(client => client?.close())
    const leaderboardClosing = leaderboard?.dispose()
    modelRuntime.dispose()
    stores.dispose()
    return Promise.all([closing, optionalWorkbench?.close(), extensionsClosing, nativeClosing, studioClosing, marketClosing, leaderboardClosing])
      .finally(() => localGateway.close())
  }, 'our-free-model: stores')

  ctx.effect(() => {
    if (!optionalWorkbench && settings.get().magpieEnabled === true && !magpieEngine.status().retired) {
      void magpieEngine.start().then(() => magpieModels.refresh()).catch(() => {
        logger.warn?.('our-free-model: model workspace could not resume')
      })
      // The engine connects Claude through the locally installed Claude Code
      // CLI; its own downloader cannot reach the release host from every
      // network, so a pre-installed CLI is the practical requirement. Warn at
      // boot — the user's first failed connect is too late to learn it.
      if (findAgentCli('claude') === undefined) {
        logger.warn?.('our-free-model: 未检测到 Claude Code CLI —— 在模型工作台连接 Claude 前请先安装（npm i -g @anthropic-ai/claude-code）。(Claude Code CLI not found; install it before connecting Claude in the model workspace)')
      }
    }
  }, 'our-free-model: model workspace')

  ctx.effect(() => {
    // The extension mount: start every installed, enabled extension (its
    // catalog lands through onCatalogChanged → syncExtensionCatalog), then
    // warm the marketplace cache in the background — a cold registry only
    // means an empty Discover tab, never a blocked lane.
    void (nativeCandidateReady ?? extensionsReady).catch(error => {
      logger.warn?.(`our-free-model: extension mount failed (${error?.message ?? error})`)
    })
    void extensions.refreshRegistry().catch(() => {})
    // The marketplace index refreshes on its own cadence too: an update that
    // lands upstream should reach the Installed tab without the user opening
    // the market first. The TTL cache keeps ticks cheap; failures are silent —
    // the next tick retries and the last good view keeps serving.
    const registryTimer = setInterval(() => {
      void extensions.refreshRegistry().catch(() => {})
      // The automatic updater rides the same tick: it only installs what the
      // soak has already cleared, so no extra network touch beyond the
      // refresh's own fetches, and a failure is next tick's retry.
      if (settings.get().autoUpdateExtensions === true) void extensions.autoUpdate().catch(() => {})
    }, 6 * 60 * 60 * 1000)
    registryTimer.unref?.()
    return () => clearInterval(registryTimer)
  }, 'our-free-model: extensions')

  ctx.effect(() => () => {
    void forward?.close().catch(() => {})
    void relay?.close().catch(() => {})
    void chanRelay?.close().catch(() => {})
    void outletRelay?.close().catch(() => {})
  }, 'our-free-model: forward listener')

  ctx.effect(() => () => { registration() }, 'our-free-model: adapter routes')

  ctx.effect(() => () => {
    disposed = true
    eacLoginPoller.reset()
    // The geography-reprobe timer belongs to this generation; without this it
    // outlives teardown and fires a forced probe round after the stores it
    // reads have been disposed (the rejection gets swallowed, quota burned).
    modelRuntime.dispose()
    push.dispose()
    watcher?.()
  }, 'our-free-model: push + watcher')

  ctx.effect(() => {
    void (async () => {
      modelRuntime.setAttributionUserAgent(await resolveAttributionUserAgent(logger))
      if (disposed) return
      // First: the catalog refresh and its probe round below go through
      // egressFetch, so the outlet must be carrying traffic before they run.
      await syncEgress()
      if (disposed) return
      // The listeners next, ahead of the round that goes out: they answer local
      // sockets and nothing in them depends on the gateway. Binding them after
      // the full listing + probe round meant a lane that stalled held the port
      // down for the whole round — the settings page still said it was on, and
      // it only started when the user clicked 应用, whose POST calls
      // `syncForward()` by itself.
      await syncForward()
      if (disposed) return
      await syncRelay()
      if (disposed) return
      await syncChanRelay()
      if (disposed) return
      modelRuntime.startSealedRefresh()
      // Every await here is a chance for teardown to have run underneath this
      // boot: a resumed refresh would force a probe round against stores it
      // disposed. The round is boot's only network step, so it is the one held
      // to a failure of its own — a throw here used to take the watcher, the
      // topology event and the upgrade marker below down with it, reported as
      // a single "startup refresh failed" line.
      try {
        await refreshCatalog({ probe: false, force: true })
      } catch (error) {
        logger.warn?.(`our-free-model: startup refresh failed (${error?.message ?? error})`)
      }
      if (disposed) return
      syncWatcher()
      emitTopology()
      push.emit('hello', helloPayload())
    })().catch(error => logger.warn?.(`our-free-model: startup refresh failed (${error?.message ?? error})`))
  }, 'our-free-model: boot refresh')

  /**
   * Run one task every `ms` for as long as this generation lives.
   *
   * A plain unref'd timer chain, on purpose. `ctx.interval` is a mixin over the
   * `timer` service, and reading it from a fiber that did not name `timer` in
   * `inject` throws inside the real cordis proxy (`cannot get property "timer"
   * without inject`) instead of answering `undefined` — that one read is what
   * stopped the whole plugin from activating. `timer` is not worth declaring on a
   * headless composition, and the mixin adds nothing here beyond `setTimeout` plus
   * a disposer: it must not hold the process open, and `disposed` ends it when the
   * fiber goes away. Without any loop the catalog would be read once at boot,
   * so a model added, removed or renamed upstream would keep its boot-time
   * position until a manual refresh.
   */
  // `ms` may be a function: the period is re-read on every re-arm, so an
  // interval changed on the settings page takes effect from the next cycle
  // instead of echoing a number the running timer will never observe.
  function every(task, ms) {
    const period = () => typeof ms === 'function' ? ms() : ms
    let handle = setTimeout(function tick() {
      if (disposed) return
      task()
      handle = setTimeout(tick, period())
      handle.unref?.()
    }, period())
    handle.unref?.()
    ctx.effect(() => () => clearTimeout(handle), 'our-free-model: interval')
  }

  // Automatic availability probing is opt-in (`autoProbeModels`). The default
  // loop only refreshes the listing and reads the egress; with the switch on,
  // the same interval walks every probeable free-lane row once and records an
  // `auto` verdict. `/reprobe` remains the manual one-model path.
  every(() => {
    void (async () => {
      await watchEgress()
      // throttleListing: the periodic round may keep the cached roster when it
      // just refreshed — the upstream listing is read at most once per window.
      // Owner opt-in: probing spends real requests on the upstream. Default
      // off; the settings switch `autoProbeModels` turns the same interval
      // into a probe round that can retire dead ids.
      const autoProbe = settings.get().autoProbeModels === true
      await refreshCatalog({ probe: autoProbe, autoProbe, throttleListing: true, periodic: true })
    })().catch(error => logger.warn?.(`our-free-model: periodic refresh failed (${error?.message ?? error})`))
  }, () => positiveOr(settings.get().probeIntervalMinutes, 15, 1) * 60_000)
  // A failing egress watch means the network is down, which is worth one line —
  // and only the first of a streak, or a dead link would write every two minutes
  // until the next restart. A success resets the flag for the next outage.
  let egressWarned = false
  every(() => {
    void watchEgress()
      .then(() => {
        egressWarned = false
        // url-test re-ranks on its own 5-minute cycle; the node shown on the
        // settings page follows the same cadence as the exit reading.
        void readOutletStatus().catch(() => {})
      })
      .catch(error => {
        if (!egressWarned) logger.warn?.(`our-free-model: egress watch failed (${error?.message ?? error})`)
        egressWarned = true
      })
  }, 120_000)
  // The first update check waits for boot. Later checks follow their own
  // interval, measured from the last automatic attempt.
  const firstUpdateCheckAt = performance.now() + 40_000
  let lastAutomaticUpdateCheckAt
  let automaticUpdateTimer
  function syncAutomaticUpdateCheck() {
    clearTimeout(automaticUpdateTimer)
    const hours = settings.get().updateCheckHours ?? 6
    if (managed || disposed || Number(hours) <= 0) return
    const dueAt = lastAutomaticUpdateCheckAt === undefined ? firstUpdateCheckAt
      : lastAutomaticUpdateCheckAt + positiveOr(hours, 6) * 3_600_000
    // Node turns delays above its limit into a one-millisecond timer.
    const delay = Math.min(0x7fffffff, Math.max(1, dueAt - performance.now()))
    automaticUpdateTimer = setTimeout(() => {
      if (disposed) return
      const now = performance.now()
      if (now >= dueAt) {
        lastAutomaticUpdateCheckAt = now
        void checkForUpdates().then(() => pushUpdate(false)).catch(() => {})
      }
      syncAutomaticUpdateCheck()
    }, delay)
    automaticUpdateTimer.unref?.()
  }
  ctx.effect(() => {
    syncAutomaticUpdateCheck()
    return () => clearTimeout(automaticUpdateTimer)
  }, 'our-free-model: automatic update check')

  // Keep the module-level "notified" marker in sync with the stored one so a
  // reload does not re-toast the same version.
  refreshUpdatePush = () => pushUpdate(false)
  if (!managed && releaseAnnouncements.pendingVersion !== '') void releaseAnnouncements.refresh()

  function emitTopology() {
    if (disposed) return
    const warn = error => logger.warn?.(`our-free-model: catalog notification failed (${error?.message ?? error})`)
    try { topology.publish(routes())?.catch?.(warn) } catch (error) { warn(error) }
  }
}

// ── helpers ─────────────────────────────────────────────────────────────────

/**
 * An error the settings API presents with its own status line, not a bare 500.
 * Used where a refusal is the *correct* answer — a managed install declining to
 * update itself — so the page can say why instead of blaming a fault.
 */
function httpError(statusCode, message) {
  const error = new Error(message)
  error.statusCode = statusCode
  return error
}

/**
 * A period that cannot become a hot loop.
 *
 * `setTimeout(fn, NaN)` is `setTimeout(fn, 1)` in Node, and a settings file the
 * user edits by hand (the only way in on a headless composition) can carry
 * anything. Both timers below take their period from a stored number, so the
 * guard belongs here rather than in each caller.
 */function positiveOr(value, fallback, floor = 1) {
  const number = Number(value)
  if (!Number.isFinite(number) || number <= 0) return fallback
  return Math.max(floor, Math.trunc(number))
}

/**
 * Coerce the settings a timer or the wire reads.
 *
 * The settings page's own cleared input field posts `0`: on the output ceiling
 * that read as `min(model capacity, 0)` and every turn came back capped at the
 * 512-token floor, and on a period it asked for a probe round a minute. A value
 * that is not a positive number is "the user did not set one", so it falls back
 * to what ships rather than being clamped into an extreme.
 */
function sanitizeSettings(patch, current) {
  const next = { ...patch }
  const positive = (key, fallback) => {
    if (next[key] === undefined) return
    const value = Number(next[key])
    next[key] = Number.isFinite(value) && value > 0 ? Math.trunc(value) : (Number(current[key]) || fallback)
  }
  positive('probeIntervalMinutes', 15)
  positive('feedPollMinutes', 30)
  positive('defaultMaxTokens', 32768)
  if (next.autoProbeModels !== undefined) next.autoProbeModels = next.autoProbeModels === true
  for (const key of ['tlsCertPath', 'tlsKeyPath']) {
    if (next[key] === undefined) continue
    if (typeof next[key] !== 'string' || next[key].length > 2048 || /[\u0000-\u001f]/.test(next[key])) {
      throw httpError(400, `${key} must be a string without control characters`)
    }
    next[key] = next[key].trim()
    if (next[key] !== '' && !path.isAbsolute(next[key])) throw httpError(400, `${key} must be an absolute path`)
  }
  const tlsCertPath = next.tlsCertPath ?? current.tlsCertPath ?? ''
  const tlsKeyPath = next.tlsKeyPath ?? current.tlsKeyPath ?? ''
  if ((tlsCertPath === '') !== (tlsKeyPath === '')) {
    throw httpError(400, 'TLS needs both a certificate and a key path')
  }
  if (tlsCertPath !== '' && tlsKeyPath !== '') {
    try {
      resolveTls({ tlsCertPath, tlsKeyPath }, { env: {} })
    } catch (error) {
      throw httpError(400, `TLS material is unusable (${String(error?.code ?? error?.message ?? error)})`)
    }
  }
  if (next.updateCheckHours !== undefined) {
    // Zero is a real answer here: it means "stop checking for updates".
    const hours = Number(next.updateCheckHours)
    next.updateCheckHours = Number.isFinite(hours) && hours >= 0 ? Math.trunc(hours) : (Number(current.updateCheckHours) || 6)
  }
  if (next.updateSource !== undefined) next.updateSource = normalizeUpdateSource(next.updateSource)
  if (next.freeLane !== undefined) {
    // The lane's exits are addresses the egress layer validates on save: a typo
    // must fail the write, not the first turn. `proxies` is the pool; `proxyUrl`
    // is the pre-pool single-address field and is folded in when the list is
    // empty, so an older settings file keeps working.
    const incoming = next.freeLane
    const merged = { ...(current.freeLane ?? {}), ...(incoming && typeof incoming === 'object' ? incoming : {}) }
    const proxyUrl = String(merged.proxyUrl ?? '').trim()
    const rawProxies = Array.isArray(merged.proxies) ? merged.proxies : []
    const proxies = rawProxies.map(entry => String(entry ?? '').trim()).filter(entry => entry !== '')
    const effective = proxies.length > 0 ? proxies : (proxyUrl === '' ? [] : [proxyUrl])
    // `setFreeLaneProxies` throws on an address it cannot parse, which is the
    // intended contract: a typo must fail the write. It has to fail as a 400,
    // though — the generic handler maps a bare throw to 500, and "500" tells the
    // user the plugin broke rather than that their address is wrong.
    try {
      setFreeLaneProxies(effective)
    } catch (error) {
      throw httpError(400, String(error?.message ?? error))
    }
    const maxTries = Number(merged.maxTries)
    const tries = Number.isFinite(maxTries) ? Math.min(8, Math.max(1, Math.trunc(maxTries))) : 3
    setFreeLaneMaxTries(tries)
    next.freeLane = { ...merged, proxies, proxyUrl, maxTries: tries }
  }
  return next
}

/**
 * Resolve an image attachment into a data URL the provider can accept.
 *
 * The attachment service exposes a host path, not bytes; reading it here keeps the
 * plugin free of a second credential path. An unresolvable image is reported as a
 * warning and dropped — the runtime has already text-projected files, and a
 * text-only model never sees an image block in the first place.
 */
function imageResolver(ctx, logger) {
  if (typeof ctx.get !== 'function') return undefined
  const cache = new Map()
  const MAX_IMAGE_BYTES = 8 * 1024 * 1024
  return ref => {
    // Looked up per call, not once at apply time: this is the third instance of
    // the same cordis trap the release note describes for `webServer` and
    // `connection` — a service that plugins load before is not provided yet, so a
    // one-shot read silently cost the whole feature (here: image attachments,
    // with nothing in the log to say so).
    const attachments = ctx.get('attachments')
    if (attachments === undefined || typeof attachments.imageHostPath !== 'function') return undefined
    const id = String(ref?.attachmentId ?? '')
    if (id === '') return undefined
    const media = typeof ref.mediaType === 'string' ? ref.mediaType : 'image/png'
    const cacheKey = JSON.stringify([id, media])
    const cached = cache.get(cacheKey)
    if (cached !== undefined) return cached
    try {
      const hostPath = attachments.imageHostPath(ref)
      if (typeof hostPath !== 'string' || hostPath === '') return undefined
      const size = fs.statSync(hostPath).size
      if (size > MAX_IMAGE_BYTES) { logger.warn?.(`our-free-model: image ${id} is ${size} bytes, above the ${MAX_IMAGE_BYTES} send limit`); return undefined }
      const url = `data:${media};base64,${fs.readFileSync(hostPath).toString('base64')}`
      if (cache.size > 48) cache.clear()
      cache.set(cacheKey, url)
      return url
    } catch (error) {
      logger.warn?.(`our-free-model: could not read image ${id} (${error?.message ?? error})`)
      return undefined
    }
  }
}

/**
 * The settings page's HTTP surface.
 *
 * Every route runs the trust fence first: the connection service's own
 * admission when the composition mounts it (the same check the kernel applies
 * to `/api`), otherwise the structural replica in src/trust.js. The plugin's
 * prefix outranks `/api` in webServer's longest-prefix dispatch, so without
 * this fence these routes would answer callers the app itself would refuse.
 */
/** The fixed failure classes the pool proxy may surface to the client. */
const POOL_REASONS = new Set(['no-lane', 'gateway-status', 'malformed', 'unreachable'])

// ── per-model performance figures ─────────────────────────────────────────────
// The roster asks for these on every mount, and they are hourly samples: a
// minute of staleness costs nothing, while an outbound hop per page load is
// pure load on the site. The in-flight promise is shared as well, so a burst of
// mounts costs one request rather than one each.
const PERF_FRESH_MS = 60_000
let perfCache = { at: 0, data: null }
let perfPending = null
function perfSnapshot(root, fetchImpl) {
  if (root === null || root === undefined) return Promise.resolve({ models: {} })
  if (perfCache.data !== null && Date.now() - perfCache.at < PERF_FRESH_MS) return Promise.resolve(perfCache.data)
  if (perfPending !== null) return perfPending
  perfPending = readPerf({ root, fetch: fetchImpl })
    .then(data => {
      // Only a non-empty answer is worth keeping: caching "the site did not
      // answer" would hide a recovery for a full minute.
      if (Object.keys(data.models).length > 0) perfCache = { at: Date.now(), data }
      return data
    })
    .finally(() => { perfPending = null })
  return perfPending
}

// Only public registry IDs belong in the statistics request. Local installs,
// store records and their configuration stay inside the host.
async function readMarketStats(client, registry) {
  const ids = [...new Set((registry?.plugins ?? []).map(row => row.id))]
  const batches = []
  for (let start = 0; start < ids.length; start += 100) batches.push(ids.slice(start, start + 100))
  const chunks = await Promise.all(batches.map(async batch => {
    try { return await client?.stats(batch) ?? { reason: 'endpoint-unconfigured' } }
    catch { return { reason: 'unavailable' } }
  }))
  const items = chunks.flatMap((chunk, index) => {
    const rows = new Map((Array.isArray(chunk.items) ? chunk.items : []).map(row => [row?.itemId, row]))
    return batches[index].map(itemId => {
      const row = rows.get(itemId)
      if (row?.known === true) return { ...row, freshness: chunk.freshness ?? 'unknown' }
      return {
        itemId, known: false, reason: row?.reason ?? chunk.reason ?? 'unavailable',
        sampledAt: chunk.sampledAt ?? null, likeCount: null, liked: null, downloads: null,
        weekDownloads: null, weekUses: null, recommendedAt: null, updatedAt: null, externalMagpieUsers: null,
      }
    })
  })
  return {
    items,
    freshness: chunks.some(chunk => chunk.freshness === 'stale') ? 'stale'
      : chunks.length && chunks.every(chunk => chunk.freshness === 'fresh') ? 'fresh' : 'unknown',
    sampledAt: chunks.map(chunk => chunk.sampledAt).filter(Boolean).sort().at(-1) ?? null,
  }
}

export function createApiRoutes(deps) {
  const leaderboardApi = createLeaderboardApi(deps.leaderboard)
  return async function handler(req, res, peer) {
    const url = new URL(req.url ?? '/', 'http://localhost')
    const marker = '/api/our-free-model'
    const markerAt = url.pathname.indexOf(marker)
    const apiPrefix = markerAt >= 0 ? url.pathname.slice(0, markerAt + marker.length) : marker
    const routePath = url.pathname.slice(markerAt >= 0 ? apiPrefix.length : 0).replace(/\/+$/, '') || '/'
    const method = String(req.method ?? 'GET').toUpperCase()
    const studio = routePath === '/studio' || routePath.startsWith('/studio/') ? deps.studio?.() : null
    if (studio) return studio.handle(req, res, peer, deps.connection, deps.onAdmissionRejection)
    const rejection = rejectionFor(req, deps.connection, deps.onAdmissionRejection, peer)
    const send = (status, payload) => {
      const body = JSON.stringify(payload)
      res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
      res.end(body)
    }
    // Sandboxed extension assets carry a per-run HMAC capability in their path.
    // They have an opaque origin and cannot send the host's authentication.
    // The engine validates the capability and serves only that plugin's files.
    const pluginAsset = ['GET', 'HEAD'].includes(method)
      && /^\/engine\/ui\/_magpie\/plugin\/[a-f0-9]{32}\/[^?]+$/.test(routePath)
    const nativePageAsset = ['GET', 'HEAD'].includes(method) && routePath.startsWith('/native/') && isCandidatePageResource(routePath.slice('/native/'.length))
    if (pluginAsset && !deps.optionalWorkbench && deps.magpieEngine?.status().state !== 'ready') {
      return send(503, { error: 'Model workspace is unavailable' })
    }
    if (rejection !== undefined && !pluginAsset && !nativePageAsset) return send(rejection, {
      error: rejection === 401 ? 'unauthorized' : rejection === 503 ? 'admission unavailable' : 'forbidden',
    })
    try {
      if (routePath.startsWith('/native/')) return await serveCandidateRpc(deps.nativeCandidate, req, res, routePath.slice('/native/'.length))
      if (routePath === '/leaderboard' || routePath.startsWith('/leaderboard/')) {
        const suffix = routePath.slice('/leaderboard'.length) || '/'
        const result = await leaderboardApi.dispatch({ method, path: suffix, query: url.searchParams, readBody: () => readJson(req) })
        return send(result.status, result.body)
      }
      if (routePath === '/engine/optional' && method === 'GET') {
        if (!deps.optionalWorkbench) {
          const retired = deps.magpieEngine?.status?.().retired === true
          return send(retired ? 410 : 503, { error: retired ? 'MAGPIE_ENGINE_RETIRED' : 'MAGPIE_OPTIONAL_NOT_AVAILABLE' })
        }
        return send(200, await deps.optionalWorkbench.snapshot())
      }
      if (routePath.startsWith('/engine/optional/') && method === 'POST') {
        if (!deps.optionalWorkbench) {
          const retired = deps.magpieEngine?.status?.().retired === true
          return send(retired ? 410 : 503, { error: retired ? 'MAGPIE_ENGINE_RETIRED' : 'MAGPIE_OPTIONAL_NOT_AVAILABLE' })
        }
        const input = await readJson(req), controller = new AbortController(), abort = () => controller.abort()
        req.once('aborted', abort); res.once('close', abort)
        try { return send(200, await deps.optionalWorkbench.dispatch(routePath.slice('/engine/optional/'.length), input, { signal: controller.signal })) }
        finally { req.removeListener('aborted', abort); res.removeListener('close', abort) }
      }
      if (routePath === '/engine/status' && method === 'GET') {
        return send(200, { ...(deps.magpieEngine?.status() ?? { state: 'unavailable', available: false }), optional: deps.optionalWorkbench !== undefined })
      }
      if (routePath === '/engine/start' && method === 'POST') {
        if (deps.optionalWorkbench) return send(200, (await deps.optionalWorkbench.dispatch('enable')).status)
        if (!deps.magpieEngine) return send(503, { error: 'Model workspace is unavailable' })
        if (deps.magpieEngine.status().retired) return send(410, { error: 'MAGPIE_ENGINE_RETIRED' })
        await deps.magpieEngine.start()
        await deps.magpieModels?.refresh()
        deps.onEngineStarted?.()
        return send(200, deps.magpieEngine.status())
      }
      if (routePath === '/engine/refresh' && method === 'POST') {
        if (deps.optionalWorkbench) return send(200, await deps.optionalWorkbench.snapshot())
        if (!deps.magpieEngine) return send(503, { error: 'Model workspace is unavailable' })
        await deps.magpieModels?.refresh()
        return send(200, { ok: true })
      }
      if (routePath === '/engine/ui' || routePath.startsWith('/engine/ui/')) {
        if (!deps.magpieEngine) return send(503, { error: 'Model workspace is unavailable' })
        // Authentication above applies to every asset and engine operation.
        if (routePath === '/engine/ui' && !url.pathname.endsWith('/')) {
          res.writeHead(302, { location: `${apiPrefix}/engine/ui/` + url.search })
          return res.end()
        }
        res.once?.('finish', () => {
          if (!deps.optionalWorkbench && method === 'POST') void deps.magpieModels?.refresh().catch(() => {})
        })
        const upstreamPath = url.pathname.slice(`${apiPrefix}/engine/ui`.length) || '/'
        if (deps.optionalWorkbench) return await deps.optionalWorkbench.withConnection(connection => deps.magpieEngine.proxy(req, res, upstreamPath + url.search, { connection }))
        return await deps.magpieEngine.proxy(req, res, upstreamPath + url.search)
      }
      if (method === 'GET' && routePath === '/summary') {
        return send(200, buildSummary(deps))
      }
      if (method === 'GET' && routePath === '/stats') {
        return send(200, buildStats(deps.stats.get(), deps.catalog()))
      }
      if (method === 'GET' && routePath === '/quota' && deps.quota) {
        return send(200, await deps.quota.view())
      }
      if (method === 'POST' && routePath === '/quota/refresh' && deps.quota) {
        const body = (await readJson(req)) ?? {}
        const controller = new AbortController()
        const abort = () => controller.abort()
        req.once('aborted', abort)
        res.once('close', abort)
        try {
          await deps.quota.refresh({ signal: controller.signal,
            includeSubscriptions: body?.includeSubscriptions !== false,
            includeNative: body?.includeNative !== false,
            includeLegacy: body?.includeLegacy !== false })
          if (!controller.signal.aborted) return send(200, await deps.quota.view())
          return
        } finally {
          req.removeListener('aborted', abort)
          res.removeListener('close', abort)
        }
      }
      if (method === 'POST' && routePath === '/quota/settings' && deps.quota) {
        deps.quota.setSettings(await readJson(req))
        return send(200, await deps.quota.view())
      }
      // Per-model performance figures for the roster's cards. The site's own
      // metrics endpoint is public but sends no CORS headers, so the page
      // cannot call it directly — this is the server-side hop. One request
      // answers every model, and the map holds only models whose figure is
      // trustworthy (see src/model-test.js); an absent model draws no strip.
      //
      // Cached for a minute and de-duplicated while in flight: the roster asks
      // on every mount, and the figures are hourly samples — a fresh outbound
      // request per page load buys nothing but load on the site.
      if (method === 'GET' && routePath === '/perf') {
        const credential = deps.sealedCredential?.() ?? null
        const root = siteRootFor(credential?.base)
        return send(200, await perfSnapshot(root, deps.perfFetch ?? directFetch))
      }
      // One model's hourly trend series, for the charts behind 详情. Separate
      // from `/perf` because it is per model: the roster would otherwise pay
      // twelve requests to draw twelve strips nobody has expanded yet.
      if (method === 'GET' && routePath === '/perf/series') {
        const modelId = url.searchParams.get('model') ?? ''
        const credential = deps.sealedCredential?.() ?? null
        const root = siteRootFor(credential?.base)
        const series = await readSeries({ root, modelId, fetch: deps.perfFetch ?? directFetch })
        return send(200, series === null ? { series: null } : series)
      }
      if (method === 'GET' && routePath === '/outlet') {
        return send(200, await deps.outletStatus())
      }
      if (routePath === '/subscriptions' || routePath.startsWith('/subscriptions/')) {
        const action = routePath.slice('/subscriptions'.length)
        const mutations = { '/import': 'import', '/import-local': 'importLocal', '/quota': 'refreshQuota',
          '/enabled': 'setEnabled', '/remove': 'remove' }
        if (!(method === 'GET' && (action === '' || action === '/discover'))
          && !(method === 'POST' && Object.hasOwn(mutations, action))) {
          return send(404, { error: 'not found' })
        }
        if (!deps.subscriptions) return send(503, { error: 'Subscription support is unavailable' })
        if (method === 'GET') {
          return send(200, { accounts: action === '/discover'
            ? await deps.subscriptions.discover() : deps.subscriptions.list() })
        }
        const body = await readJson(req)
        if (body === null || typeof body !== 'object' || Array.isArray(body)) {
          throw httpError(400, 'Invalid subscription request')
        }
        const controller = new AbortController()
        const abort = () => controller.abort()
        res.once?.('close', abort)
        try {
          await deps.subscriptions[mutations[action]](action === '/quota'
            ? { id: body.id, signal: controller.signal } : body)
          if (action !== '/quota') deps.onSubscriptionsChanged?.()
          if (!controller.signal.aborted) return send(200, { accounts: deps.subscriptions.list() })
          return
        } finally { res.removeListener?.('close', abort) }
      }
      // ── the aggregate lane ─────────────────────────────────────────────────
      if (method === 'GET' && routePath === '/providers') {
        const id = url.searchParams.get('id')
        if (id !== null && id !== '') {
          if (pausedProvider(id.trim())) throw eacUnavailable()
          const provider = deps.providers.get(id)
          if (provider === null || provider.id === 'ofm_local' || !isUserProvider(provider)) return send(404, { error: `unknown provider "${id}"` })
          return send(200, { provider, configured: deps.providers.configured().providers[provider.id] ?? null })
        }
        return send(200, { registry: deps.providers.registry(), configured: deps.providers.configured() })
      }
      if (method === 'POST' && ['/providers', '/providers/remove', '/providers/test', '/providers/discover', '/providers/custom', '/providers/custom/remove'].includes(routePath)) {
        const body = await readJson(req)
        const id = body?.providerId
        if (pausedProvider(String(id ?? '').trim())) throw eacUnavailable()
        if (routePath === '/providers/custom') return send(200, { ok: true, aggregate: await deps.providers.saveCustom(body) })
        if (routePath === '/providers/custom/remove') return send(200, { ok: true, aggregate: await deps.providers.removeCustom(id) })
        if (routePath === '/providers') return send(200, { ok: true, aggregate: await deps.providers.save(body) })
        if (routePath === '/providers/remove') return send(200, { ok: true, aggregate: await deps.providers.remove(id) })
        if (routePath === '/providers/test') return send(200, await deps.providers.test(id))
        return send(200, await deps.providers.discover(id))
      }
      // ── fallback chains ────────────────────────────────────────────────────
      if (method === 'GET' && routePath === '/combos') {
        return send(200, deps.combos.list())
      }
      if (method === 'POST' && routePath === '/combos') {
        const body = await readJson(req)
        return send(200, { ok: true, ...await deps.combos.save(body) })
      }
      if (method === 'POST' && routePath === '/combos/import') {
        return send(200, { ok: true, ...await deps.combos.import(await readJson(req)) })
      }
      if (method === 'POST' && routePath === '/combos/preview') {
        return send(200, deps.combos.preview(await readJson(req)))
      }
      // ── token savers ───────────────────────────────────────────────────────
      if (method === 'GET' && routePath === '/token-saver') {
        return send(200, deps.tokenSaver.get())
      }
      if (method === 'POST' && routePath === '/token-saver') {
        const body = await readJson(req)
        return send(200, { ok: true, tokenSaver: await deps.tokenSaver.set(body) })
      }
      if (method === 'POST' && routePath === '/token-saver/headroom-test') {
        const body = await readJson(req).catch(() => ({}))
        // The URL to test is the one on the form, which may not be saved yet —
        // testing the stored value here would answer a question the page is not
        // asking. Fall back to the stored one when the body carries nothing.
        const url = typeof body?.url === 'string' && body.url.trim() !== ''
          ? body.url.trim()
          : deps.settings.get().tokenSaver?.headroom?.url ?? ''
        const result = await probeHeadroom(url, { timeoutMs: 5000 })
        return send(200, result)
      }
      // ── the five local answers ─────────────────────────────────────────────
      if (method === 'GET' && routePath === '/local-optimize') {
        return send(200, deps.localOptimize.get())
      }
      if (method === 'POST' && routePath === '/local-optimize') {
        const body = await readJson(req)
        return send(200, { ok: true, localOptimize: await deps.localOptimize.set(body) })
      }
      // ── connection recipes ─────────────────────────────────────────────────
      if (method === 'GET' && routePath === '/clients') {
        return send(200, deps.clients())
      }
      if (method === 'GET' && routePath === '/meta') {
        return send(200, { ...deps.meta(), feed: { fetchedAt: deps.announcements.view().fetchedAt, source: deps.announcements.view().source, error: deps.announcements.view().error }, update: deps.update.status() })
      }
      if (method === 'POST' && routePath === '/reload-notice/ack') {
        const body = await readJson(req)
        const at = body?.at
        const current = Number(deps.settings.get().reloadedAt ?? 0)
        // Only the timestamp this process announced may be acknowledged: an
        // older page or a hand-written request must not pre-mark a future
        // reload as seen.
        if (typeof at !== 'number' || !Number.isSafeInteger(at) || at <= 0 || at !== current) {
          return send(400, { error: 'at must match the current reloadedAt' })
        }
        deps.settings.update({ reloadNoticeSeen: at })
        deps.settings.flush()
        if (deps.settings.writeFailed === true) return send(500, { error: 'could not persist settings' })
        return send(200, { ok: true, reloadNoticeSeen: at })
      }
      if (method === 'POST' && routePath === '/eac/login/start') {
        const started = await deps.eacAuth.start()
        if (started.error !== undefined) deps.logger?.warn?.(`our-free-model: eac login start failed (${started.error}${started.detail ? `: ${started.detail}` : ''})`)
        const failure = eacLoginFailure(started)
        return send(failure.status, failure.body)
      }
      if (method === 'POST' && routePath === '/eac/login/open') {
        const result = eacLoginFailure(await deps.eacAuth.open(url.searchParams.get('link') ?? ''))
        return send(result.status, result.body)
      }
      if (method === 'GET' && routePath === '/eac/login/poll') {
        const polled = await deps.eacAuth.poll(url.searchParams.get('link') ?? '')
        if (polled.error !== undefined) deps.logger?.warn?.(`our-free-model: eac login poll failed (${polled.error}${polled.detail ? `: ${polled.detail}` : ''})`)
        const failure = eacLoginFailure(polled)
        return send(failure.status, failure.body)
      }
      if (method === 'POST' && routePath === '/eac/login/cancel') {
        const cancelled = deps.eacAuth.cancel(url.searchParams.get('link') ?? '')
        return send(cancelled.error === undefined ? 200 : 400, cancelled)
      }
      if (method === 'GET' && routePath === '/eac/status') {
        return send(200, await deps.eacAuth.status())
      }
      if (method === 'GET' && routePath === '/eac/diagnostics') {
        const auth = await deps.eacAuth.status()
        return send(200, eacNetworkDiagnostics({ auth, settings: deps.settings.get(), egress: deps.egressInfo?.() }))
      }
      if (method === 'POST' && routePath === '/eac/logout') {
        return send(200, await deps.eacAuth.logout())
      }
      if (method === 'POST' && routePath === '/open-external') {
        const target = externalUrl((await readJson(req))?.url)
        if (target === null) return send(400, { error: 'bad-url' })
        let opened = false
        try { opened = await (deps.openExternal ?? openExternal)(target) === true } catch { /* manual link remains available */ }
        return send(200, { ok: true, opened })
      }
      if (method === 'GET' && routePath === '/pool') {
        try { return send(200, await deps.pool()) } catch (error) {
          const reason = POOL_REASONS.has(error?.reason) ? error.reason : 'unreachable'
          deps.logger?.warn?.(`our-free-model: pool snapshot unavailable (${reason})`)
          return send(404, { error: `pool unavailable (${reason})` })
        }
      }
      if (method === 'GET' && routePath === '/disclaimer') {
        return send(200, { ...DISCLAIMER, acknowledged: disclaimerAcknowledged(deps.settings.get()) })
      }
      if (method === 'POST' && routePath === '/disclaimer/ack') {
        deps.settings.update({ disclaimerAck: DISCLAIMER_VERSION })
        deps.settings.flush()
        return send(200, { ok: true, acknowledged: true })
      }
      if (method === 'GET' && routePath === '/announcement') {
        // A managed install also stands down the owner's onboarding copy: the
        // pack, not the plugin, speaks for what is new.
        const acknowledged = deps.managedDistribution === true || deps.settings.get().announcementAck === ANNOUNCEMENT_VERSION
        return send(200, { version: ANNOUNCEMENT_VERSION, acknowledged })
      }
      if (method === 'POST' && routePath === '/announcement/ack') {
        // Bounded like every other write to this file: the query string is
        // caller-controlled, and the comparison downstream only ever matches a
        // version id — nothing needs the whole string.
        deps.settings.update({ announcementAck: String(url.searchParams.get('version') ?? ANNOUNCEMENT_VERSION).slice(0, 64) })
        deps.settings.flush()
        return send(200, { ok: true })
      }
      if (method === 'GET' && routePath === '/announcements') {
        const view = deps.announcements.view()
        return send(200, { ...view, acked: [...ackedSet(deps)], notifyOs: deps.settings.get().notifyOs === true })
      }
      if (method === 'GET' && routePath === '/picks') {
        return send(200, await deps.picks.view())
      }
      // ── 反馈与许愿 ──────────────────────────────────────────────────────────
      // The page talks to these five routes and nothing else. Two properties are
      // load-bearing and easy to lose in a refactor:
      //
      //  · the sign-in token never appears in any response — `status` answers
      //    only `{signedIn, login}`, and the token itself stays in this process;
      //  · a failed submission is never reported as success. The proxy already
      //    refuses a missing receipt id, and a 401 from the collector is turned
      //    into a 401 here so the page can drop to "signed out" and keep the
      //    text the user typed.
      if (routePath === '/feedback' || routePath.startsWith('/feedback/')) {
        if (deps.feedback === undefined) return send(503, { error: '反馈服务不可用' })
        const action = routePath.slice('/feedback'.length)
        if (method === 'GET' && action === '') return send(200, deps.feedback.status())
        if (method === 'POST' && action === '/start') return send(200, await deps.feedback.start())
        if (method === 'POST' && action === '/poll') {
          const body = await readJson(req)
          return send(200, await deps.feedback.poll(body))
        }
        if (method === 'POST' && action === '/signout') return send(200, deps.feedback.signOut())
        if (method === 'POST' && action === '/submit') {
          const body = await readJson(req)
          if (body === null || typeof body !== 'object' || Array.isArray(body)) {
            return send(400, { error: 'the request body must be a JSON object' })
          }
          // The version is stamped here rather than trusted from the page: a
          // report is only actionable if it names the build that produced it.
          return send(200, await deps.feedback.submit({
            ...body,
            version: deps.meta?.().version ?? '',
            platform: typeof body.platform === 'string' ? body.platform : '',
          }))
        }
        return send(404, { error: 'not found' })
      }
      if (method === 'POST' && routePath === '/announcements/ack') {
        const body = await readJson(req)
        const acked = ackedSet(deps)
        if (body.all === true) {
          // "mark all read": every release announcement currently stored.
          for (const item of deps.announcements.view().items) acked.add(item.id)
        }
        if (typeof body.id === 'string' && body.id !== '') acked.add(body.id)
        deps.announcements.ack(acked)
        return send(200, { ok: true, view: deps.announcements.view() })
      }
      if (method === 'POST' && routePath === '/announcements/refresh') {
        // Managed installs poll no feed; a manual refresh is a polite no-op
        // rather than a network round the pack never asked for.
        if (deps.managedDistribution !== true) await deps.announcements.refresh()
        return send(200, { ok: true, view: deps.announcements.view() })
      }
      if (method === 'GET' && routePath === '/update/status') {
        return send(200, deps.update.status())
      }
      if (method === 'POST' && routePath === '/update/check') {
        const result = await deps.update.check()
        return send(200, { ...result, status: deps.update.status() })
      }
      if (method === 'POST' && routePath === '/update/apply') {
        const body = await readJson(req)
        const result = await deps.update.apply(body?.version === undefined ? undefined : String(body.version))
        return send(200, { ok: true, ...result })
      }
      if (method === 'POST' && routePath === '/update/prompt') {
        const body = await readJson(req)
        return send(200, { ok: true, status: deps.update.prompt(body?.action) })
      }
      if (method === 'POST' && routePath === '/reload') {
        // A managed install does not swap its own bytes; the pack owns them.
        if (deps.managedDistribution === true) return send(409, { error: 'this installation is managed; updates are handled by the pack that installed it' })
        const status = deps.update.status()
        if (status.applying || status.recoveryRequired) return send(409, {
          error: status.applying ? 'an upgrade is already running' : 'restore the retained upgrade backup before reloading',
        })
        if (status.restartRequired === true || status.hotReloadAvailable === false) return send(409, {
          error: 'safe hot reload is unavailable in this host; restart the host to reload plugin files', restartRequired: true,
        })
        // Answer first, then swap: the response rides an already-accepted
        // socket, but the client should not wait on the reload finishing. The
        // swap closure is `deps.hotReload`, applied inside `apply` — this
        // module-level handler has no access to the fiber's own context.
        send(202, { ok: true, note: 'hot reload started' })
        setTimeout(() => {
          Promise.resolve()
            .then(() => deps.hotReload())
            .catch(error => deps.logger?.warn?.(`our-free-model: hot reload failed (${error?.message ?? error})`))
        }, 50).unref?.()
        return
      }
      if (method === 'POST' && routePath === '/settings') {
        const patch = await readJson(req)
        const visibility = validateModelVisibility(patch)
        const current = deps.settings.get()
        const next = sanitizeSettings({ ...current, ...pick(patch, ['enabled', 'exposeRegionModels', 'probeIntervalMinutes', 'autoProbeModels', 'defaultMaxTokens', 'announcementAck', 'feedUrl', 'feedPollMinutes', 'notifyOs', 'updateCheckHours', 'updateSource', 'autoReloadWatch', 'freeLane', 'developerPlugins', 'autoUpdateExtensions', 'tlsCertPath', 'tlsKeyPath']), ...visibility }, current)
        if (next.autoReloadWatch === true && deps.update.status().hotReloadAvailable === false) next.autoReloadWatch = false
        if (patch.forward !== undefined) {
          const forward = { ...(current.forward ?? {}), ...pick(patch.forward, ['enabled', 'host', 'port']) }
          // The listener spends this machine's lane, and a routable bind address
          // would let the whole subnet spend it too. Refused here so the settings
          // page says why, and again in `syncForward` for a hand-edited file.
          if (forward.enabled === true && !isLoopbackHost(forward.host ?? '127.0.0.1')) {
            return send(400, { error: 'the forward listener binds a loopback address only' })
          }
          if (forward.port !== undefined) {
            const port = Number(forward.port)
            forward.port = Number.isFinite(port) && port >= 0 && port <= 65535 ? Math.trunc(port) : (current.forward?.port ?? 0)
          }
          // The LAN relay is a second door on the same feature, so it travels in
          // the same `forward` patch — but it does *not* inherit the loopback
          // rule, because reaching another machine is its entire purpose.
          if (patch.forward.lan !== undefined) {
            const lan = { ...(current.forward?.lan ?? {}), ...pick(patch.forward.lan, ['enabled', 'port']) }
            if (lan.port !== undefined) {
              const port = Number(lan.port)
              // Zero asks the OS to choose, which is the sane default here: the
              // local port is frequently taken on a machine that already runs
              // something else.
              lan.port = Number.isFinite(port) && port >= 0 && port <= 65535 ? Math.trunc(port) : (current.forward?.lan?.port ?? 0)
            }
            forward.lan = lan
          }
          next.forward = forward
        }
        if (patch.egress !== undefined) {
          const egressPatch = pick(patch.egress, ['enabled', 'mode', 'url', 'mihomoPath', 'subscriptionIntervalSeconds'])
          if (egressPatch.subscriptionIntervalSeconds !== undefined) {
            try { normalizeSubscriptionInterval(egressPatch.subscriptionIntervalSeconds) }
            catch (error) { return send(400, { error: error.message }) }
          }
          if (egressPatch.mode !== undefined && egressPatch.mode !== 'subscription' && egressPatch.mode !== 'client') {
            return send(400, { error: 'the egress mode is "subscription" or "client"' })
          }
          for (const key of ['url', 'mihomoPath']) {
            if (egressPatch[key] !== undefined) {
              const value = String(egressPatch[key]).trim()
              if (value.length > 2048) return send(400, { error: `the egress ${key} is too long` })
              egressPatch[key] = value
            }
          }
          const egress = { ...(current.egress ?? {}), ...egressPatch }
          if (egress.enabled === true && String(egress.url ?? '') === '') {
            return send(400, { error: 'the outlet needs a subscription or proxy URL' })
          }
          next.egress = egress
        }
        deps.settings.update(next)
        deps.settings.flush()
        if (deps.settings.writeFailed) {
          deps.settings.value = current
          return send(500, { error: 'could not persist settings' })
        }
        if (next.autoReloadWatch !== current.autoReloadWatch) deps.syncWatcher?.()
        if (next.updateCheckHours !== current.updateCheckHours) deps.update?.reschedule?.()
        if (Object.keys(visibility).length > 0) deps.onVisibilityChanged?.()
        await deps.syncForward()
        await deps.syncRelay()
        await deps.syncEgress()
        return send(200, { ok: true, settings: publicSettings(deps.settings.get(), deps.forwardInfo(), deps.egressInfo()) })
      }
      if (method === 'POST' && routePath === '/refresh') {
        // A listing refresh must not turn into a probe round; only /reprobe does.
        const { sources } = await deps.refreshCatalog({ probe: false, force: true, report: true }) ?? {}
        return send(200, { ok: true, ...buildSummary(deps), sources })
      }
      if (method === 'POST' && routePath === '/reprobe') {
        // One probe, one model: the caller's pick, or the roster head. The
        // quota breaker refuses while a window is open (the response names it).
        const body = await readJson(req).catch(() => ({}))
        const outcome = await deps.refreshAvailability(true, { model: typeof body?.model === 'string' ? body.model : undefined })
        return send(200, { ok: true, probe: outcome, ...buildSummary(deps) })
      }
      if (method === 'POST' && routePath === '/lane/clear') {
        // 换出口后重试一次：出口已变（或用户自备了新出口代理），把额度断路器
        // 和每个出口的冷却一起清掉，让下一次手动检测/真实回合重新出发。
        const cleared = deps.clearLaneBreaker()
        const exits = clearLaneExits()
        return send(200, { ok: true, cleared, exits, ...buildSummary(deps) })
      }
      if (method === 'POST' && routePath === '/lane/echo') {
        // 测试出口：打第三方回显服务，不打免费网关 —— 一次测试不花配额。
        // 请求体可带 `proxy` 指定测某一条出口；不带则测车道当前会选的那条。
        const body = await readJson(req).catch(() => ({}))
        try {
          const echo = await laneProxyEcho({
            signal: req.signal ?? undefined,
            proxy: typeof body?.proxy === 'string' ? body.proxy : undefined,
          })
          return send(200, { ok: true, ...echo })
        } catch (error) {
          return send(502, { ok: false, error: String(error?.message ?? error).slice(0, 200) })
        }
      }

      // ── the extension marketplace ───────────────────────────────────────────
      if (routePath === '/extensions' || routePath.startsWith('/extensions/')) {
        if (deps.extensions === undefined) return send(503, { error: 'the extension platform is unavailable' })
        const extensions = deps.extensions
        if (method === 'GET' && routePath === '/extensions/cover') {
          // The marketplace card's banner. An <img> cannot attach headers, so
          // the image rides the same admission fence as every fetch from the
          // settings page — same origin, same cookies, same gate. Failure is
          // a 404 the card renders without; a missing banner never breaks it.
          const image = await extensions.coverImage(url.searchParams.get('id') ?? '')
          if (image === null) return send(404, { error: 'no cover for this extension' })
          res.writeHead(200, {
            'content-type': image.contentType,
            'content-length': image.bytes.length,
            // Cosmetics only: a stale banner for a few minutes is invisible.
            'cache-control': 'private, max-age=600',
            'x-content-type-options': 'nosniff',
          })
          res.end(image.bytes)
          return
        }
        if (method === 'GET' && routePath === '/extensions') {
          // A first paint waits briefly for the boot warm-up and hears why a
          // read failed; `registryError` used to be structurally empty because
          // `registryView()` never throws.
          const status = await extensions.registryStatusSoon()
          // `updates` feeds the soak countdown on the Installed tab; `audit`
          // gives the page its own 最近操作 trail; the settings bit lets the
          // toolbar's auto-update switch render the value it will write.
          // Native rows in the market install through the plugin-platform store,
          // not `/extensions/install`. The page has to know two things before it
          // can offer that action: whether a store is mounted at all (without
          // one every `/native/rpc` call is 503 NATIVE_CANDIDATE_NOT_ENABLED),
          // and which package ids the store already owns, so an installed native
          // row reads 已安装 instead of offering 安装 forever.
          const [nativeStatus, marketStats] = await Promise.all([
            nativeMarketStatus(deps.nativeCandidate), readMarketStats(await deps.marketStatsClient, status.registry),
          ])
          return send(200, {
            installed: extensions.listInstalled().filter(record => record.builtin !== true),
            native: nativeStatus,
            marketStats,
            registry: status.registry,
            registryError: status.error,
            updates: extensions.updatesAvailable(),
            registryMeta: extensions.registryMeta(),
            audit: extensions.auditTail(30),
            autoUpdate: deps.settings.get().autoUpdateExtensions === true,
          })
        }
        if (method === 'POST' && ['/extensions/market-stats/like', '/extensions/market-stats/unlike', '/extensions/market-stats/download'].includes(routePath)) {
          const { id, idempotencyKey } = await readJson(req) ?? {}
          if (typeof id !== 'string' || !extensions.registryView()?.plugins?.some(row => row.id === id)) {
            return send(400, { error: 'MARKET_STATS_INVALID_ITEM' })
          }
          if (typeof idempotencyKey !== 'string' || !/^[A-Za-z0-9._:-]{1,160}$/.test(idempotencyKey)) {
            return send(400, { error: 'MARKET_STATS_EVENT_REQUIRED' })
          }
          const client = await deps.marketStatsClient
          const operation = routePath.split('/').at(-1)
          try {
            const result = operation === 'download'
              ? await client?.signal(id, 'download', idempotencyKey)
              : await client?.[operation](id, idempotencyKey)
            return send(200, result ?? { itemId: id, known: false, reason: 'endpoint-unconfigured', likeCount: null, liked: null, downloads: null })
          } catch {
            return send(503, { error: 'MARKET_STATS_UNAVAILABLE' })
          }
        }
        if (method === 'POST' && routePath === '/extensions/registry/refresh') {
          try {
            await extensions.refreshRegistry({ force: true })
            const status = await extensions.registryStatusSoon()
            return send(200, { ok: true, installed: extensions.listInstalled().filter(record => record.builtin !== true),
              registry: status.registry, registryError: status.error })
          } catch (error) {
            return send(502, { error: String(error?.message ?? error), installed: extensions.listInstalled().filter(record => record.builtin !== true) })
          }
        }
        if (method === 'POST' && routePath === '/extensions/install') {
          const body = await readJson(req)
          try {
            const id = String(body?.id ?? '')
            // A native row cannot go through `extensions.install`: that path is
            // the legacy VM installer, whose static scan admits only `ofm:sdk`
            // imports and rejects a native package's relative ones. Route it to
            // the installation store instead, which plans against the digest the
            // signed index published and verifies the bytes before mounting.
            const nativeRow = nativeMarketRow(extensions, id)
            const options = { version: typeof body?.version === 'string' ? body.version : undefined }
            const record = nativeRow !== undefined
              ? await installNativeMarketRow(deps.nativeCandidate, nativeRow, options)
              : await extensions.install(id, options)
            if (deps.marketStatsClient) {
              // A committed install gets one download event, outside the install transaction.
              void Promise.resolve(deps.marketStatsClient).then(client => {
                if (extensions.registryView()?.plugins?.some(row => row.id === id)) {
                  return client?.signal(id, 'download', `install-${randomUUID()}`)
                }
              }).catch(() => {})
            }
            return send(200, { ok: true, record, nativeInstall: nativeRow !== undefined, installed: extensions.listInstalled().filter(record => record.builtin !== true) })
          } catch (error) {
            return send(400, { error: String(error?.message ?? error) })
          }
        }
        if (method === 'GET' && routePath === '/extensions/history') {
          try {
            const id = url.searchParams.get('id') ?? ''
            return send(200, { id, versions: extensions.installedHistory(id) })
          } catch (error) { return send(400, { error: String(error?.message ?? error) }) }
        }
        if (method === 'POST' && routePath === '/extensions/pin') {
          const body = await readJson(req)
          try {
            const record = extensions.setPinnedVersion(String(body?.id ?? ''), body?.version === null ? null : String(body?.version ?? ''))
            return send(200, { ok: true, record, installed: extensions.listInstalled().filter(record => record.builtin !== true), registry: extensions.registryView() })
          } catch (error) { return send(400, { error: String(error?.message ?? error) }) }
        }
        if (method === 'POST' && routePath === '/extensions/rollback') {
          const body = await readJson(req)
          try {
            const record = await extensions.rollback(String(body?.id ?? ''), String(body?.version ?? ''))
            return send(200, { ok: true, record, installed: extensions.listInstalled().filter(record => record.builtin !== true) })
          } catch (error) { return send(400, { error: String(error?.message ?? error) }) }
        }
        if (method === 'POST' && routePath === '/extensions/uninstall') {
          const body = await readJson(req)
          try {
            const id = String(body?.id ?? '')
            if (await isNativeMarketInstallation(extensions, deps.nativeCandidate, id)) {
              const result = await uninstallNativeMarketRow(deps.nativeCandidate, id)
              return send(200, { ok: true, nativeUninstall: true, ...result, installed: extensions.listInstalled().filter(record => record.builtin !== true) })
            }
            await extensions.uninstall(id)
            return send(200, { ok: true, installed: extensions.listInstalled().filter(record => record.builtin !== true) })
          } catch (error) {
            return send(400, { error: String(error?.message ?? error) })
          }
        }
        if (method === 'POST' && routePath === '/extensions/toggle') {
          const body = await readJson(req)
          try {
            const id = String(body?.id ?? ''), enabled = body?.enabled === true
            if (await isNativeMarketInstallation(extensions, deps.nativeCandidate, id)) {
              const result = await setNativeMarketEnabled(deps.nativeCandidate, id, enabled)
              return send(200, { ok: true, nativeToggle: true, record: { ...result, state: result.enabled ? 'running' : 'stopped' }, installed: extensions.listInstalled().filter(record => record.builtin !== true) })
            }
            const record = await extensions.setEnabled(id, enabled)
            return send(200, { ok: true, record, installed: extensions.listInstalled().filter(record => record.builtin !== true) })
          } catch (error) {
            return send(400, { error: String(error?.message ?? error) })
          }
        }
        if (method === 'POST' && routePath === '/extensions/config') {
          const body = await readJson(req)
          try {
            const record = await extensions.saveConfig(String(body?.id ?? ''), body?.values ?? {})
            // `installed` travels with every mutation: the page renders its cards
            // from it, so a config write has to hand the new values back or the
            // control snaps to the state it was rendered with.
            return send(200, { ok: true, record, installed: extensions.listInstalled().filter(record => record.builtin !== true) })
          } catch (error) {
            return send(400, { error: String(error?.message ?? error) })
          }
        }
        if (method === 'POST' && routePath === '/extensions/secret') {
          const body = await readJson(req)
          try {
            const record = await extensions.saveSecret(String(body?.id ?? ''), String(body?.key ?? ''), body?.value)
            return send(200, { ok: true, record, installed: extensions.listInstalled().filter(record => record.builtin !== true) })
          } catch (error) {
            return send(400, { error: String(error?.message ?? error) })
          }
        }
        if (method === 'POST' && routePath === '/extensions/self-test') {
          // The manifest's optional selfTest(ctx) on demand; the verdict rides
          // back as data (a failed hook is a result, not an HTTP error), so the
          // card renders ✗ + reason instead of the page falling into the toast.
          const body = await readJson(req)
          try {
            return send(200, await extensions.runSelfTest(String(body?.id ?? '')))
          } catch (error) {
            return send(400, { error: String(error?.message ?? error) })
          }
        }
      }
      if (method === 'GET' && routePath === '/forward/key') {
        return send(200, { key: deps.settings.get().forwardKey ?? '' })
      }
      if (method === 'GET' && routePath === '/gateway/keys') {
        try {
          const usage = deps.stats?.get?.().gatewayKeys ?? {}
          return send(200, { keys: listGatewayKeys(deps.settings.get().gatewayKeys ?? []).map(key => ({
            ...key, ...(usage[key.id] && typeof usage[key.id] === 'object' ? { usage: usage[key.id] } : {}),
          })) })
        }
        catch { return send(500, { error: 'Stored gateway keys are invalid', code: 'INVALID_GATEWAY_KEY_STORE' }) }
      }
      if (method === 'GET' && routePath === '/channels/preferences') {
        return send(200, { preferences: normalizeChannelPreferences(deps.settings.get().channelPreferences) })
      }
      if (method === 'POST' && routePath === '/channels/preferences') {
        const body = await readJson(req)
        const preferences = normalizeChannelPreferences(body)
        deps.settings.update({ channelPreferences: preferences })
        deps.settings.flush()
        if (deps.settings.writeFailed) return send(500, { error: 'could not persist channel preferences' })
        return send(200, { preferences })
      }
      if (method === 'POST' && routePath === '/gateway/keys') {
        const body = await readJson(req)
        const previous = deps.settings.get().gatewayKeys ?? []
        try {
          const created = createGatewayKey(previous, body)
          deps.settings.update({ gatewayKeys: created.records })
          deps.settings.flush()
          if (deps.settings.writeFailed) {
            deps.settings.update({ gatewayKeys: previous })
            return send(500, { error: 'could not persist the gateway key', code: 'GATEWAY_KEY_PERSIST_FAILED' })
          }
          return send(200, { key: created.key, metadata: created.metadata, keys: listGatewayKeys(created.records) })
        } catch (error) {
          return send(400, { error: String(error?.message ?? error), code: error?.code ?? 'INVALID_GATEWAY_KEY' })
        }
      }
      if (method === 'POST' && routePath === '/gateway/keys/revoke') {
        const body = await readJson(req)
        const previous = deps.settings.get().gatewayKeys ?? []
        try {
          const records = revokeGatewayKey(previous, body?.id)
          deps.settings.update({ gatewayKeys: records })
          deps.settings.flush()
          if (deps.settings.writeFailed) {
            deps.settings.update({ gatewayKeys: previous })
            return send(500, { error: 'could not persist the gateway key revocation', code: 'GATEWAY_KEY_PERSIST_FAILED' })
          }
          return send(200, { keys: listGatewayKeys(records) })
        } catch (error) {
          return send(error?.code === 'NOT_FOUND' ? 404 : 400, { error: String(error?.message ?? error), code: error?.code ?? 'INVALID_GATEWAY_KEY' })
        }
      }
      if (method === 'POST' && routePath === '/forward/rotate') {
        return send(200, { key: deps.rotateKey() })
      }
      // The channels' gateway relay (the pack's loopback OpenAI endpoint,
   // re-exposed under this plugin's own key). Status never carries a secret;
      // the key routes are read by the same fence as every other route here.
      if (method === 'GET' && routePath === '/chan-gateway') {
        return send(200, deps.chanRelay.status())
      }
      if (method === 'POST' && routePath === '/chan-gateway/apply') {
        const body = await readJson(req)
        return send(200, await deps.chanRelay.apply(body))
      }
      if (method === 'GET' && routePath === '/chan-gateway/key') {
        return send(200, { key: deps.chanRelay.key() })
      }
      if (method === 'POST' && routePath === '/chan-gateway/rotate') {
        return send(200, { key: deps.chanRelay.rotate() })
      }
      if (method === 'GET' && routePath === '/forward/lan/key') {
        return send(200, { key: deps.settings.get().forwardLanKey ?? '' })
      }
      if (method === 'POST' && routePath === '/forward/lan/rotate') {
        return send(200, { key: deps.rotateLanKey() })
      }
      // The relay binds every interface, so which address a peer should dial is a
      // property of this machine right now — not of the moment the relay started.
      // The panel polls this while the relay is on: a laptop that switched
      // networks (or brought a VPN up) holds different addresses, and the one it
      // was showing is the one the user copies to the other machine.
      if (method === 'GET' && routePath === '/forward/lan/addresses') {
        return send(200, { addresses: deps.lanAddresses() })
      }
      // The subscription/proxy URL is a credential, so it lives outside every
      // routine payload and leaves the process only when the settings page asks
      // for it — the same shape as the forward keys above.
      if (method === 'GET' && routePath === '/egress/url') {
        return send(200, { url: deps.settings.get().egress?.url ?? '' })
      }
      if (method === 'POST' && routePath === '/bench') {
        const body = await readJson(req)
        if (pausedSelection(body?.model, deps.settings.get().combos)) throw eacUnavailable()
        const controller = new AbortController()
        const abort = () => controller.abort(new UpstreamError('Text test cancelled', CODE.aborted))
        res.once?.('close', abort)
        try {
          if (!body || typeof body !== 'object' || Array.isArray(body)) return send(400, { error: 'invalid body' })
          const result = await deps.testModel(String(body.model ?? ''), body.effort === undefined ? undefined : String(body.effort), { signal: controller.signal })
          if (!controller.signal.aborted) return send(200, result)
          return
        } catch (error) {
          if (!controller.signal.aborted) throw httpError(error.status === 404 ? 404 : error.code === CODE.timeout ? 504 : 502, String(error.message ?? error))
          return
        } finally { res.removeListener?.('close', abort) }
      }
      return send(404, { error: 'not found' })
    } catch (error) {
      if (routePath === '/engine/optional' || routePath.startsWith('/engine/optional/') || deps.optionalWorkbench && (
        routePath === '/engine/start' || routePath === '/engine/refresh' || routePath.startsWith('/engine/ui')
      )) {
        const failure = workbenchHttpFailure(error)
        return send(failure.status, { error: failure.error })
      }
      if (error?.code === EAC_PAUSED.code) return send(503, { error: EAC_PAUSED.message, code: EAC_PAUSED.code })
      const status = Number(error?.statusCode)
      const responseStatus = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500
      if (routePath === '/subscriptions' || routePath.startsWith('/subscriptions/')) {
        // Parse errors can quote an import body; never echo credential input.
        return send(responseStatus, { error: ({
          400: 'Invalid subscription request', 404: 'Subscription account not found',
          413: 'request body too large', 499: 'Subscription request aborted',
        })[responseStatus] ?? 'Subscription operation failed' })
      }
      return send(responseStatus, { error: String(error?.message ?? error), ...(error?.code === 'ROUTING_PERSIST_FAILED' ? { code: error.code } : {}) })
    }
  }
}

function ackedSet(deps) {
  const value = deps.settings.get().announcementsAcked
  return new Set(Array.isArray(value) ? value : [])
}

function pick(source, keys) {
  const out = {}
  for (const key of keys) if (source?.[key] !== undefined) out[key] = source[key]
  return out
}

/** The most a browser-API request body may weigh. The settings patch and the
 *  announcement acks are the largest real payloads here by orders of magnitude;
 *  without a cap, any caller past the fence could buffer unbounded bytes into
 *  the host process — a different standard than the forward listener's 8 MB. */
const MAX_API_BODY_BYTES = 1024 * 1024

async function readJson(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.length
    if (size > MAX_API_BODY_BYTES) throw httpError(413, 'request body too large')
    chunks.push(chunk)
  }
  if (chunks.length === 0) return {}
  const text = Buffer.concat(chunks).toString('utf8')
  try { return JSON.parse(text) } catch (error) {
    // A body that was sent but is not JSON is a client bug, not "no body":
    // answering {} made POST /settings a silent 200 no-op. Empty bodies stay
    // legal ({} above) because no-body POSTs are real routes here.
    throw httpError(400, `invalid JSON body (${error?.message ?? error})`)
  }
}


/**
 * The token-saver section as the browser may see it.
 *
 * Normalized rather than echoed: a stored level id that is not in the family's
 * list would otherwise reach a `<select>` with no matching option and render as
 * "off" while the pipeline was still using something else.
 */
function publicTokenSaver(section) {
  const config = saverConfig({ tokenSaver: section })
  return {
    enabled: config.enabled,
    rtk: config.rtk,
    prompts: { caveman: config.caveman, ponytail: config.ponytail },
    cavemanLevels: CAVEMAN_LEVELS,
    ponytailLevels: PONYTAIL_LEVELS,
    // The URL is not a credential in the key sense, but it is user input that
    // can carry one in its path — so it is echoed as configured, and the probe
    // route is what reports whether anything answers it.
    headroom: config.headroom,
  }
}

/**
 * The aggregate section with every key replaced by a fingerprint.
 *
 * A provider key is a bearer credential for somebody else's account — the one
 * thing in this document that must never be echoed. It stays in the 0600
 * settings file; `hasKey` plus the last four characters are all the panel needs
 * to tell "configured" from "not configured" and to let a user recognise which
 * key is stored. The value itself is served only to the page that set it, and
 * only as a mask.
 */
function publicAggregate(section) {
  const providers = section?.providers ?? {}
  const out = {}
  for (const [id, value] of Object.entries(providers)) {
    if (id.trim() === 'ofm_local' || !isUserProvider({ id: id.trim() }) || value === null || typeof value !== 'object') continue
    const key = typeof value.apiKey === 'string' ? value.apiKey : ''
    const keys = publicKeyList(value.keys)
    out[id] = {
      enabled: value.enabled !== false,
      hasKey: key !== '' || keys.some(entry => entry.enabled && entry.hasKey),
      keyHint: key === '' ? (keys.find(entry => entry.hasKey)?.keyHint ?? '') : `…${key.slice(-4)}`,
      keys,
      baseUrl: typeof value.baseUrl === 'string' ? value.baseUrl : '',
      hasProxy: typeof value.proxy === 'string' && value.proxy !== '',
      proxyHint: maskProxyUrl(value.proxy),
      models: Array.isArray(value.models) ? value.models : [],
      discovered: Array.isArray(value.discovered) ? value.discovered : [],
      addedAt: Number.isFinite(value.addedAt) ? value.addedAt : 0,
      lastTest: value.lastTest ?? null,
    }
  }
  return { enabled: section?.enabled !== false, providers: out }
}

function manualProviderId(value) {
  const id = String(value ?? '').trim()
  if (id === 'ofm_local') throw httpError(403, 'OFM Local is managed by Local Studio')
  return id
}

/** The provider registry, compact enough for one settings page to hold. */
function publicProviderRegistry(section) {
  const custom = customProvidersOf(section).filter(isUserProvider)
  return [
    ...listProviders().filter(provider => provider.id !== 'ofm_local' && isUserProvider(provider)).map(provider => ({
      id: provider.id,
      name: provider.name,
      category: provider.category,
      authKind: provider.auth?.kind ?? 'apiKey',
      credentialUrl: provider.auth?.url ?? '',
      baseUrl: provider.baseUrl ?? '',
      baseUrlOverrideEnv: provider.baseUrlOverrideEnv ?? '',
      format: provider.format,
      website: provider.website ?? '',
      notes: provider.notes ?? '',
      local: provider.local === true,
      modelCount: Array.isArray(provider.models) ? provider.models.length : 0,
      models: (Array.isArray(provider.models) ? provider.models : []).map(model => ({
        id: model.id,
        name: model.name ?? model.id,
        contextWindow: model.contextWindow ?? null,
        vision: model.vision === true,
        reasoning: model.reasoning === true,
      })),
    })),
    ...custom.map(provider => ({
      id: provider.id,
      name: provider.name,
      category: 'custom',
      authKind: provider.auth?.kind ?? 'apiKey',
      credentialUrl: '',
      baseUrl: provider.baseUrl ?? '',
      baseUrlOverrideEnv: '',
      format: provider.format,
      website: provider.website ?? '',
      notes: provider.notes ?? '',
      local: false,
      custom: true,
      modelCount: Array.isArray(provider.models) ? provider.models.length : 0,
      models: (Array.isArray(provider.models) ? provider.models : []).map(model => ({
        id: model.id,
        name: model.name ?? model.id,
        contextWindow: null,
        vision: false,
        reasoning: false,
      })),
    })),
  ]
}

/** The five local answers, in evaluation order. */
const OPTIMIZATION_KINDS = OPTIMIZATIONS

/**
 * The local-optimization switches as the browser may see them.
 *
 * Each kind is reported individually even when the section is off, because the
 * page shows five separate switches: a master switch that silently blanked them
 * would look like the per-kind values had been lost.
 */
function publicLocalOptimize(section) {
  const config = section ?? {}
  const out = { enabled: config.enabled !== false }
  for (const kind of OPTIMIZATION_KINDS) out[kind] = config[kind] !== false
  return out
}

/** The switches in the shape `tryOptimizations` wants. */
function optimizeConfig(section) {
  const publicView = publicLocalOptimize(section)
  return publicView.enabled === true ? publicView : null
}

/**
 * Connection recipes for the local gateway.
 *
 * Generated rather than stored: the port can move when the requested one is
 * taken, so a snippet baked into the page at mount time is a snippet that lies
 * after a restart. Everything here is derived from what the listeners actually
 * bound and the keys they actually demand.
 */
function clientSnippets({ forward, key, lanKey, models }) {
  const running = forward.running === true
  const scheme = forward.secure === true ? 'https' : 'http'
  const base = running ? `${scheme}://127.0.0.1:${forward.port}` : `${scheme}://127.0.0.1:<forward-port>`
  const lanAddress = forward.lan.running === true && forward.lan.addresses.length > 0
    ? `${forward.lan.secure === true ? 'https' : 'http'}://${forward.lan.addresses[0]}:${forward.lan.port}`
    : ''
  const shownKey = key === '' ? '<forward-key>' : key
  const shownLanKey = lanKey === '' ? '<lan-key>' : lanKey
  const sample = models[0] ?? 'deepseek-v4-flash-free'
  const snippets = [
    {
      id: 'claude-code',
      name: 'Claude Code',
      language: 'bash',
      body: [
        `export ANTHROPIC_BASE_URL=${base}`,
        `export ANTHROPIC_AUTH_TOKEN=${shownKey}`,
        `export ANTHROPIC_MODEL=${sample}`,
        '# the gateway speaks /v1/messages natively — no translation shim needed',
      ].join('\n'),
    },
    {
      id: 'codex',
      name: 'Codex CLI',
      language: 'toml',
      body: [
        '# ~/.codex/config.toml',
        'model_provider = "ofm"',
        `model = "${sample}"`,
        '',
        '[model_providers.ofm]',
        'name = "Our Free Model"',
        `base_url = "${base}/v1"`,
        'wire_api = "responses"',
        `env_key = "OFM_API_KEY"`,
      ].join('\n'),
    },
    {
      id: 'openai-sdk',
      name: 'OpenAI SDK / any OpenAI-compatible tool',
      language: 'python',
      body: [
        'from openai import OpenAI',
        `client = OpenAI(base_url="${base}/v1", api_key="${shownKey}")`,
        `client.chat.completions.create(model="${sample}", messages=[{"role": "user", "content": "hi"}])`,
      ].join('\n'),
    },
    {
      id: 'anthropic-sdk',
      name: 'Anthropic SDK',
      language: 'python',
      body: [
        'from anthropic import Anthropic',
        `client = Anthropic(base_url="${base}", api_key="${shownKey}")`,
        `client.messages.create(model="${sample}", max_tokens=1024, messages=[{"role": "user", "content": "hi"}])`,
      ].join('\n'),
    },
    {
      id: 'curl',
      name: 'curl',
      language: 'bash',
      body: [
        `curl ${base}/v1/chat/completions \\`,
        `  -H "authorization: Bearer ${shownKey}" \\`,
        '  -H "content-type: application/json" \\',
        `  -d '{"model":"${sample}","messages":[{"role":"user","content":"hi"}]}'`,
        '',
        '# the Anthropic surface answers on the same port:',
        `curl ${base}/v1/messages \\`,
        `  -H "x-api-key: ${shownKey}" \\`,
        '  -H "anthropic-version: 2023-06-01" \\',
        '  -H "content-type: application/json" \\',
        `  -d '{"model":"${sample}","max_tokens":1024,"messages":[{"role":"user","content":"hi"}]}'`,
      ].join('\n'),
    },
  ]
  if (lanAddress !== '') {
    snippets.push({
      id: 'lan',
      name: 'Another device on your network',
      language: 'bash',
      body: [
        `# the LAN relay is up on this machine; its key is not the local one`,
        `export OPENAI_BASE_URL=${lanAddress}/v1`,
        `export OPENAI_API_KEY=${shownLanKey}`,
      ].join('\n'),
    })
  }
  return {
    running,
    baseUrl: base,
    lanUrl: lanAddress,
    key: shownKey,
    models,
    snippets,
  }
}

function publicCombo(entry) {
  return {
    id: entry.id, name: entry.name, models: entry.combo,
    contextWindow: entry.contextWindow, maxOutput: entry.maxOutput, vision: entry.vision === true,
    stays: entry.stays ?? 'off', listed: entry.listed !== false,
    ...(entry.compact ? { compact: entry.compact } : {}),
    available: entry.available !== false, missingModels: entry.missingModels ?? [],
  }
}

function publicSettings(settings, forwardInfo, egressInfo) {
  return {
    ...publicModelVisibility(settings),
    enabled: settings.enabled !== false,
    exposeRegionModels: settings.exposeRegionModels !== false,
    probeIntervalMinutes: settings.probeIntervalMinutes ?? 15,
    autoProbeModels: settings.autoProbeModels === true,
    defaultMaxTokens: settings.defaultMaxTokens ?? 32768,
    tlsCertPath: typeof settings.tlsCertPath === 'string' ? settings.tlsCertPath : '',
    tlsKeyPath: typeof settings.tlsKeyPath === 'string' ? settings.tlsKeyPath : '',
    announcementAck: settings.announcementAck ?? '',
    feedUrl: typeof settings.feedUrl === 'string' ? settings.feedUrl : '',
    feedPollMinutes: settings.feedPollMinutes ?? 30,
    notifyOs: settings.notifyOs === true,
    updateCheckHours: settings.updateCheckHours ?? 6,
    updateSource: normalizeUpdateSource(settings.updateSource),
    autoReloadWatch: settings.autoReloadWatch === true,
    reloadedAt: settings.reloadedAt ?? 0,
    reloadCount: settings.reloadCount ?? 0,
    tokenSaver: publicTokenSaver(settings.tokenSaver),
    aggregate: publicAggregate(settings.aggregate),
    combos: normalizeCombos(settings.combos).map(combo => ({
      id: combo.id,
      name: combo.name,
      models: combo.models,
      strategy: combo.strategy,
      stickyLimit: combo.stickyLimit,
      ...(combo.weights && Object.keys(combo.weights).length ? { weights: combo.weights } : {}),
      ...(combo.stays ? { stays: combo.stays } : {}),
      ...(combo.listed === false ? { listed: false } : {}),
      ...(combo.context ? { context: combo.context } : {}),
      ...(combo.compact ? { compact: combo.compact } : {}),
      enabled: combo.enabled,
    })),
    forward: {
      ...(settings.forward ?? {}),
      running: forwardInfo.running,
      secure: forwardInfo.secure === true,
      actualPort: forwardInfo.port,
      error: forwardInfo.error,
      notice: forwardInfo.notice ?? '',
      lan: {
        ...(settings.forward?.lan ?? {}),
        running: forwardInfo.lan?.running === true,
        secure: forwardInfo.lan?.secure === true,
        actualPort: forwardInfo.lan?.port ?? 0,
        host: forwardInfo.lan?.host ?? '',
        error: forwardInfo.lan?.error ?? '',
        addresses: forwardInfo.lan?.addresses ?? [],
      },
    },
    // A subscription link is not an endpoint, it is a bearer credential: the
    // path of the URL *is* the token, which is why it is handled like the
    // forward keys and not like `feedUrl`. Stored as given, but never echoed —
    // `urlLabel` is the masked host for the panel, `hasUrl` says whether one is
    // set at all, and the value itself is served only by `GET /egress/url`, on
    // the settings page's own ask (see src/egress.js `outletLabel`).
    egress: {
      ...pick(settings.egress ?? {}, ['enabled', 'mode', 'mihomoPath']),
      subscriptionIntervalSeconds: settings.egress?.subscriptionIntervalSeconds ?? 86400,
      hasUrl: String(settings.egress?.url ?? '') !== '',
      urlLabel: outletLabel(settings.egress?.url ?? ''),
      outlet: egressInfo?.outlet ?? '',
      running: egressInfo?.running === true,
      active: egressInfo?.active === true,
      // The node url-test is carrying traffic on, its last measured delay, and
      // how long reaching the gateway took. All three are readings, not state.
      node: egressInfo?.node ?? '',
      nodeDelayMs: egressInfo?.nodeDelayMs ?? 0,
      latencyMs: egressInfo?.latencyMs ?? 0,
      latencyAt: egressInfo?.latencyAt ?? 0,
      error: egressInfo?.error ?? '',
    },
  }
}

function buildSummary(deps) {
  const state = deps.state()
  const snapshot = deps.availability.get()
  const forwardInfo = deps.forwardInfo()
  const update = deps.update.status()
  const feedView = deps.announcements.view()
  const defaultMaxTokens = deps.settings.get().defaultMaxTokens
  // Read per summary, not captured at boot: a process that outlived the Bun
  // installation must stop claiming the transport is unavailable. A plain
  // boolean is still accepted for compositions and tests that predate the
  // function form.
  const bunReady = typeof deps.bunAvailable === 'function' ? deps.bunAvailable() : deps.bunAvailable !== false
  // Lanes that carry no availability verdict of their own. The absorbed channels
  // and the aggregate lane are named by a listing round that already succeeded,
  // and a combo is a view over rows that were themselves named — none of them is
  // pinged. A listing is not an inference verdict; explicit tests add their own samples.
  const unprobed = entry => isEacEntry(entry) || isKiloEntry(entry) || isAggregateEntry(entry) || isComboEntry(entry) || isSubscriptionEntry(entry)
  const eacAuth = deps.eacAuth?.cached?.() ?? null
  const listedHidden = listedComboMembers(state.settings?.combos ?? [])
  return {
    engine: {
      available: deps.magpieEngine?.status?.().available === true,
      retired: deps.magpieEngine?.status?.().retired === true,
      optional: deps.optionalWorkbench !== undefined,
    },
    eacPreview: freshEacAuthorization(eacAuth) ? eacModelPreview() : [],
    catalog: visibleModelRows(state.catalog, eacAuth)
      .filter(entry => entry.channel === 'combo' || !listedHidden.has(entry.id))
      .map(entry => ({
      ...entry,
      hiddenByUser: hiddenIdsFor(entry, state.visibility).length > 0,
      hiddenIds: hiddenIdsFor(entry, state.visibility),
      visibleIds: visibleIdsFor(entry, state.visibility),
      hiddenByGroup: isModelHiddenByGroup(entry, state.settings),
      hiddenByLane: isModelHiddenByLane(entry, state.visibility),
      hiddenByAllowlist: isModelHiddenByAllowlist(entry, state.visibility),
      visibilityLane: visibilityLaneOf(entry),
      ...modelAvailability(entry.id, snapshot, unprobed(entry), { bunAvailable: bunReady }),
      // What each rung of the effort menu will really put on the wire for this
      // model, so the page never shows a 32K "output ceiling" beside a call that
      // was cut off at 8K. A model with no effort menu has no ladder to show;
      // a menu model's rungs are flat (its level, not the ladder, is the wire
      // control), which is what the card's "default ceiling" tag then reads.
      ...(entry.reasoning === true ? { budgets: budgetLadder(entry, undefined, defaultMaxTokens) } : {}),
      // `null` here is what the picker does not advertise; the roster still lists
      // those models, because "the probe refused it" is the user's only evidence.
      route: (state.membership[ROUTE_MAIN] ?? []).includes(entry.id) ? ROUTE_MAIN
        : (state.membership[ROUTE_REGION] ?? []).includes(entry.id) ? ROUTE_REGION : null,
    })),
    settings: publicSettings(deps.settings.get(), forwardInfo, deps.egressInfo()),
    egress: forwardInfo.egress ?? snapshot.egress ?? null,
    outlet: deps.egressInfo(),
    // The free lane's quota breaker and its exit: what the page's lane card
    // renders as the countdown / lock banner, and the proxy seam issue #708's
    // bypass reduces to. `lane` is null until a real verdict exists.
    lane: snapshot.lane ?? null,
    // The breaker's own verdict, evaluated now: `{ok: true}` unless a recorded
    // window is still open. The raw `lane` row above says what was recorded
    // (and when); this says whether it still binds, so the page can decide
    // whether to offer the release button without re-deriving the rules. It is
    // also where the 30-minute read-side clamp shows up: an oversized window
    // written by an older build reports as open only until `retryAt` here.
    laneGate: deps.laneGate?.() ?? { ok: true },
    freeLane: {
      proxyActive: freeLaneProxyActive(),
      proxyConfigured: (Array.isArray(deps.settings.get().freeLane?.proxies) && deps.settings.get().freeLane.proxies.length > 0)
        || String(deps.settings.get().freeLane?.proxyUrl ?? '').trim() !== '',
      // The configured exits with their live cooldown, so the page can show
      // which route is spent and for how long. Labels are masked (protocol, host,
      // port only) — an exit URL routinely carries credentials in its userinfo.
      exits: freeLaneExitSnapshot(),
      maxTries: Number(deps.settings.get().freeLane?.maxTries) || 3,
      transport: process.env.OUR_FREE_MODEL_FREE_TRANSPORT ?? 'auto',
    },
    // Environment readiness for the free lane: the official POST inference
    // needs a local Bun, and a user who never learns that reads only a failed
    // turn. Re-probed on each summary read (see `bunReady` above), so the pill
    // disappears as soon as the executable is installed.
    bun: bunReady,
    catalogSyncedAt: deps.settings.get().catalogSyncedAt ?? 0,
    probedAt: snapshot.at ?? 0,
    announcementVersion: ANNOUNCEMENT_VERSION,
    disclaimerVersion: DISCLAIMER_VERSION,
    version: deps.meta().version,
    distribution: deps.meta().distribution,
    announcements: { unread: feedView.unread, fetchedAt: feedView.fetchedAt },
    // One bit for the settings page: false with an empty EAC group means the
    // gate never opened (a host the kernel gave no profile context), which is a
    // different sentence from "the relay is down" (issue #60).
    laneAvailable: deps.laneAvailable?.() === true,
    // The last GitHub-authorization verdict (the settings page refreshes it via
    // /eac/status on mount). `authorized: false` with the lane available is the
    // one state the model cards badge as locked.
    eacAuth,
    // Whether the absorbed free-channel pack is live on this host, and its
    // failure reason when it is not (see the mount in `apply`).
    channels: deps.channels?.() ?? { state: 'unknown', error: '' },
    nativeChannels: deps.nativeChannels?.() ?? [],
    extensions: deps.extensions !== undefined ? { installed: deps.extensions.listInstalled().filter(record => record.builtin !== true) } : null,
    update: { available: update.available, latest: update.latest, current: update.current, checkedAt: update.checkedAt, applying: update.applying, managed: update.managed === true },
  }
}

/**
 * Server-push channel: one Server-Sent-Events route that every open web surface
 * subscribes to. See src/push.js history: inlined to stay inside the release
 * set's 80-file cap.
 */
const HEARTBEAT_MS = 25_000

export function createPushHub({ logger = console, heartbeatMs = HEARTBEAT_MS } = {}) {
  /** @type {Set<import('node:http').ServerResponse>} */
  const clients = new Set()
  let heartbeat = undefined

  function startHeartbeat() {
    if (heartbeat !== undefined || clients.size === 0) return
    heartbeat = setInterval(() => {
      for (const res of clients) {
        if (res.writableEnded === true || res.destroyed === true) { clients.delete(res); continue }
        res.write(': ping\n\n')
      }
      if (clients.size === 0) stopHeartbeat()
    }, heartbeatMs)
    heartbeat.unref?.()
  }

  function stopHeartbeat() {
    if (heartbeat === undefined) return
    clearInterval(heartbeat)
    heartbeat = undefined
  }

  return {
    /** @returns {number} how many surfaces are currently attached */
    get size() { return clients.size },
    /**
     * Adopt one request as a live event stream. The route handler has already
     * passed the trust fence; this takes ownership of the response.
     */
    attach(req, res, hello, signal) {
      res.writeHead(200, {
        'content-type': 'text/event-stream; charset=utf-8',
        'cache-control': 'no-cache, no-transform',
        connection: 'keep-alive',
        'x-accel-buffering': 'no',
      })
      res.write(': connected\n\n')
      if (hello !== undefined) this.sendTo(res, 'hello', hello)
      clients.add(res)
      startHeartbeat()
      const drop = () => {
        req.off('close', drop)
        res.off('close', drop)
        signal?.removeEventListener('abort', onAbort)
        clients.delete(res)
        if (clients.size === 0) stopHeartbeat()
      }
      const onAbort = () => {
        drop()
        if (!res.writableEnded && !res.destroyed) res.end()
      }
      req.once('close', drop)
      res.once('close', drop)
      if (signal?.aborted) onAbort()
      else signal?.addEventListener('abort', onAbort, { once: true })
    },
    sendTo(res, event, data) {
      if (res.writableEnded === true || res.destroyed === true) { clients.delete(res); return }
      try {
        res.write(`event: ${event}\ndata: ${JSON.stringify(data ?? {})}\n\n`)
      } catch (error) {
        clients.delete(res)
        logger.debug?.(`our-free-model push: dropped client (${error?.message ?? error})`)
      }
    },
    /** Broadcast one event to every attached surface. */
    emit(event, data) {
      for (const res of [...clients]) this.sendTo(res, event, data)
    },
    /** Close every stream; called from the fiber dispose so a hot reload or
     *  uninstall never leaves a half-open response behind. */
    dispose() {
      for (const res of [...clients]) {
        try { res.end() } catch { /* already gone */ }
      }
      clients.clear()
      stopHeartbeat()
    },
  }
}

