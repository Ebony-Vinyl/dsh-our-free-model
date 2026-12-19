import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import crypto from 'node:crypto'
import { createModelRuntime, createRuntimeStores } from '../../src/core/runtime.js'
import { ROUTE_MAIN, ROUTE_REGION } from '../../src/adapter.js'
import { modelAvailability } from '../../src/model-test.js'
import { STATE } from '../../src/probe.js'
import { buildModelVisibility, isModelHidden } from '../../src/store.js'
import { openAiMediaRows, publicModelRows as publicCoreModelRows } from '../../src/core/completion.js'
import { createEacMultimodal } from '../../src/multimodal.js'
import { createAudioHttp } from '../../src/audio-http.js'
import { normalizeLocalBaseUrl } from '../../src/local-models.js'
import { generateKey, rankLanAddresses, startForwardServer, startLanRelay } from '../../src/forward.js'
import { createEmbeddingsForward } from './embeddings-forward.mjs'
import { setEacAccessReader, visibleModelRows } from '../../src/aggregate.js'
import { isLoopbackHost } from '../../src/trust.js'
import { setFreeLaneProxies, setFreeLaneMaxTries } from '../../src/egress.js'
import { createManagement } from './management.mjs'
import { createMobileStore } from './mobile/store.mjs'
import { createMobileService } from './mobile/service.mjs'
import { createMobileGateway } from './mobile/gateway.mjs'
import { createStandaloneEac } from './eac.mjs'
import { createChannelRuntime } from './channels/runtime.mjs'
import { createSubscriptions } from '../../src/subscriptions.js'
import { createSubscriptionRuntime } from '../../src/subscription-completion.js'
import { createMagpieEngine, findAgentCli } from '../../src/magpie-engine.js'
import { createExtensionRuntime } from '../../src/extensions.js'
import { resolveProductionMode } from '../../src/plugin-platform/production-config.mjs'
import {
  CANDIDATE_CAPABILITIES, prepareCandidateDirectory, openCandidateHost, createProductionNativeCandidate,
  createNativeProductModels, createUsageReadModel, createOptionalWorkbench, openMarketStats,
} from '../../src/plugin-platform/dist/host.mjs'
import { builtinDescriptors } from '../../src/plugins.js'
import { combineSubscriptionRuntimes, createMagpieModels } from '../../src/magpie-models.js'
import { createLocalHub, pausedHubForStorageError } from '../local-hub/index.mjs'
import { createGateway as createLocalGateway } from '../local-hub/gateway.mjs'
import { createEacAudioPort } from '../local-hub/shared/providers.mjs'
import { createManagedAgentPorts } from '../local-hub/shared/agent-host.mjs'

const PRODUCT = 'our-free-model-standalone'
const VERSION = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version

export function resolveStandaloneDataDir(env = process.env, home = os.homedir()) {
  const configured = typeof env.OFM_HOME === 'string' ? env.OFM_HOME.trim() : ''
  return configured === '' ? path.join(home, '.our-free-model') : path.resolve(configured)
}

/** 内核自动释放的互斥端点，串行化同一数据目录的锁检查与回收。 */
async function acquireProcessGuard(dataDir) {
  // 其他平台保留原来的保守文件锁行为，不使用会遗留文件的 Unix Socket。
  if (process.platform !== 'win32' && process.platform !== 'linux') return null
  let canonical = fs.realpathSync.native(dataDir)
  if (process.platform === 'win32') canonical = canonical.toLowerCase()
  const id = crypto.createHash('sha256').update(canonical).digest('hex')
  const address = process.platform === 'win32' ? `\\\\.\\pipe\\ofm-service-lock-${id}` : `\0ofm-service-lock-${id}`
  const server = net.createServer(socket => socket.destroy())
  try {
    await new Promise((resolve, reject) => {
      server.once('error', reject)
      server.listen(address, resolve)
    })
  } catch (error) {
    if (error.code === 'EADDRINUSE') {
      throw Object.assign(new Error('数据目录已被服务占用'), { code: 'EEXIST', cause: error })
    }
    throw error
  }
  server.unref()
  return () => new Promise((resolve, reject) => server.close(error => error ? reject(error) : resolve()))
}

async function acquireServiceLock(dataDir) {
  const releaseGuard = await acquireProcessGuard(dataDir)
  const lockFile = path.join(dataDir, 'service.lock')
  const token = crypto.randomUUID()
  let lock
  let ownedStat
  const removeOwnedLock = () => {
    try {
      const current = fs.lstatSync(lockFile)
      if (current.isFile() && current.dev === ownedStat.dev && current.ino === ownedStat.ino) {
        fs.unlinkSync(lockFile)
      }
    } catch (error) {
      if (error.code !== 'ENOENT') throw error
    }
  }
  try {
    try { lock = fs.openSync(lockFile, 'wx', 0o600) }
    catch (error) {
      if (error.code !== 'EEXIST' || !releaseGuard) throw error
      const previousStat = fs.lstatSync(lockFile)
      if (!previousStat.isFile()) throw error
      const previous = fs.readFileSync(lockFile, 'utf8')
      let owner
      try { owner = JSON.parse(previous) } catch { throw error }
      if (owner?.product !== PRODUCT || !Number.isSafeInteger(owner.pid) || owner.pid <= 0) throw error
      // 只有 ESRCH 能证明进程已经退出；无权限、PID 复用等情况均保留原锁。
      let exited = false
      try { process.kill(owner.pid, 0) }
      catch (probeError) { exited = probeError.code === 'ESRCH' }
      if (!exited) throw error
      const current = fs.lstatSync(lockFile)
      if (current.dev !== previousStat.dev || current.ino !== previousStat.ino ||
          fs.readFileSync(lockFile, 'utf8') !== previous) throw error
      fs.unlinkSync(lockFile)
      lock = fs.openSync(lockFile, 'wx', 0o600)
    }
    ownedStat = fs.fstatSync(lock)
    fs.writeFileSync(lock, JSON.stringify({ pid: process.pid, product: PRODUCT, token }))
  } catch (error) {
    try {
      if (lock !== undefined) {
        fs.closeSync(lock)
        if (ownedStat) removeOwnedLock()
      }
    } finally { await releaseGuard?.() }
    throw error
  }
  return async () => {
    try {
      // 在关闭文件句柄前核对归属，避免异常替换的锁被本实例清理。
      const current = JSON.parse(fs.readFileSync(lockFile, 'utf8'))
      if (current?.token === token && current.pid === process.pid && current.product === PRODUCT) removeOwnedLock()
    } catch (error) {
      if (error.code !== 'ENOENT' && !(error instanceof SyntaxError)) throw error
    } finally {
      try { fs.closeSync(lock) } finally { await releaseGuard?.() }
    }
  }
}

/** 直接创建核心和 HTTP 服务，不加载插件入口、Cordis 或 DSH 凭据。 */
export async function startStandalone({
  dataDir = resolveStandaloneDataDir(), host = '127.0.0.1', port,
  logger = console, refresh = true, probe, lanEnabled, lanPort, mobileEnabled, mobilePort,
  startRelay = startLanRelay,
  workbenchOptions, subscriptionOptions,
  // The desktop updater judges the host it runs on (`win32` + `x64` only). It
  // already takes `platform`/`arch` at its own boundary, so they are threaded
  // through here rather than re-derived: a test runner is never a Windows x64
  // host, and the update flow has to be exercisable where CI actually runs.
  desktopPlatform = process.platform, desktopArch = process.arch,
  nativeCandidate, optionalWorkbenchOptions, c10, localHubOptions, isolateHubStorageFailure = false,
  eacAccess: eacAccessOverride, onStartupStage,
} = {}) {
  if (!isLoopbackHost(host)) throw new TypeError('the standalone service binds a loopback address only')
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) throw new TypeError('dataDir must be an absolute path')
  // `auto` is an explicit opt-in for the sibling extension checkout. It keeps
  // the native product path independent from the optional Magpie workspace.
  let nativeDirectory = dataDir
  const productionMode = resolveProductionMode({ nativeCandidate, env: process.env })
  // `auto` reads and verifies every built-in artifact before the store opens:
  // seconds warm, minutes cold. Awaiting it here delayed the management
  // listener itself, so the desktop window had no market page to say "starting"
  // on. The candidate therefore resolves in the background and every consumer
  // receives the promise, not the result.
  let nativeCandidateOptions
  let nativeCandidatePurpose
  let explicitSnapshot
  if (productionMode.enabled) {
    nativeDirectory = path.join(dataDir, 'native-product')
    if (productionMode.candidateOptions.extensionsRoot !== undefined) {
      // A source build carries a snapshot the extension runtime restores during
      // construction, so this one cannot be handed over later.
      nativeCandidate = await createProductionNativeCandidate({ ...productionMode.candidateOptions, dataDir: nativeDirectory, logger })
      explicitSnapshot = nativeCandidate.snapshot
      nativeCandidateOptions = Promise.resolve(nativeCandidate)
    } else {
      nativeCandidateOptions = createProductionNativeCandidate({ ...productionMode.candidateOptions, dataDir: nativeDirectory, logger })
    }
  } else if (nativeCandidate) {
    if (nativeCandidate.purpose === 'product') nativeDirectory = path.join(dataDir, 'native-product')
    explicitSnapshot = nativeCandidate.snapshot
    nativeCandidateOptions = Promise.resolve(nativeCandidate)
  }
  if (nativeCandidateOptions) {
    nativeCandidateOptions = nativeCandidateOptions.then(options => {
      nativeCandidatePurpose = options.purpose
      if (options.purpose === 'product') nativeDirectory = path.join(dataDir, 'native-product')
      prepareCandidateDirectory(nativeDirectory, options)
      return { ...options, dataDir: nativeDirectory }
    })
  }
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
    throw new TypeError('port must be an integer between 0 and 65535')
  }
  if (lanEnabled !== undefined && typeof lanEnabled !== 'boolean') throw new TypeError('lanEnabled must be a boolean')
  if (lanPort !== undefined && (!Number.isInteger(lanPort) || lanPort < 0 || lanPort > 65535)) {
    throw new TypeError('lanPort must be an integer between 0 and 65535')
  }
  if (mobileEnabled !== undefined && typeof mobileEnabled !== 'boolean') throw new TypeError('mobileEnabled must be a boolean')
  if (mobilePort !== undefined && (!Number.isInteger(mobilePort) || mobilePort < 0 || mobilePort > 65535)) {
    throw new TypeError('mobilePort must be an integer between 0 and 65535')
  }
  if (typeof desktopPlatform !== 'string' || desktopPlatform === '') throw new TypeError('desktopPlatform must be a non-empty string')
  if (typeof desktopArch !== 'string' || desktopArch === '') throw new TypeError('desktopArch must be a non-empty string')
  // Report phase names only. Standalone callers still receive the original
  // errors and the desktop host never needs to parse their localized messages.
  onStartupStage?.('DATA_DIRECTORY_CREATE')
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  onStartupStage?.('DATA_DIRECTORY_LOCK')
  const releaseLock = await acquireServiceLock(dataDir)
  let stores
  let runtime
  let media
  let localHub
  let localGateway
  let listener
  let management
  let info
  let channels
  let subscriptions
  let magpieEngine
  let optionalWorkbench
  let extensions
  let marketStatsClient
  let nativeCandidateReady
  let nativeModels
  let magpieModels
  let eac
  // The management server and both inference listeners share a synchronous
  // view. A directory read must not trigger a network request.
  const readAccess = c10?.mode === 'demo' && typeof c10.catalogStatus === 'function' ? c10.catalogStatus : () => eac?.cached()
  const visibleRows = () => visibleModelRows(runtime.publicModelRows(), readAccess(), runtime.state().catalog)
  let releaseEacAccess
  let timer
  let refreshInFlight
  let closing
  let stopped = false
  let relay
  let relayTarget
  let relayRequestedPort
  let relayError = null
  let relayChanges = Promise.resolve()
  let mobileStore
  let mobileService
  let mobileGateway
  let mobileRequestedPort
  let mobileError = null
  let mobileChanges = Promise.resolve()
  const mobileState = () => {
    const value = stores?.settings.get() ?? {}
    const addresses = mobileGateway ? mobileGateway.addresses() : rankLanAddresses(os.networkInterfaces())
    return {
      enabled: value.standaloneMobileEnabled === true,
      running: mobileGateway !== undefined,
      host: mobileGateway?.host ?? '0.0.0.0',
      requestedPort: value.standaloneMobilePort ?? 0,
      port: mobileGateway?.port ?? null,
      addresses,
      baseUrls: mobileGateway ? mobileGateway.baseUrls() : [],
      error: mobileError,
    }
  }
  const lanState = () => {
    const value = stores.settings.get()
    const addresses = rankLanAddresses(os.networkInterfaces())
    return {
      enabled: value.standaloneLanEnabled === true,
      running: relay !== undefined,
      host: relay?.host ?? '0.0.0.0',
      requestedPort: value.standaloneLanPort ?? 0,
      port: relay?.port ?? null,
      addresses,
      baseUrls: relay ? addresses.map(address => `http://${address}:${relay.port}/v1`) : [],
      error: relayError,
    }
  }
  async function closeRelay() {
    const current = relay
    const target = relayTarget
    relay = undefined
    relayTarget = undefined
    relayRequestedPort = undefined
    await Promise.all([current?.close(), target?.close()])
  }
  async function closeMobileGateway() {
    const current = mobileGateway
    mobileGateway = undefined
    mobileRequestedPort = undefined
    await current?.close()
  }
  /**
   * Apply the stored exit pool to the egress layer.
   *
   * The pool is module-level state in `src/egress.js`, not a store this service
   * owns, so it has to be pushed after every settings write and once at startup.
   * A stored entry that no longer parses is dropped rather than failing the boot:
   * the lane then falls back to the global outlet.
   */
  function applyFreeLaneExits() {
    const lane = stores.settings.get().freeLane ?? {}
    const proxies = Array.isArray(lane.proxies) ? lane.proxies : []
    const legacy = String(lane.proxyUrl ?? '').trim()
    const effective = proxies.length > 0 ? proxies : (legacy === '' ? [] : [legacy])
    try {
      setFreeLaneProxies(effective)
      setFreeLaneMaxTries(lane.maxTries)
    } catch (error) {
      logger.warn?.(`our-free-model standalone: a lane exit address is invalid (${error?.message ?? error}); the lane keeps its current exits`)
      try { setFreeLaneProxies([]) } catch { /* nothing left to clear */ }
    }
  }
  function reconcileRelay() {
    relayChanges = relayChanges.then(async () => {
      const value = stores.settings.get()
      const wantedPort = value.standaloneLanPort ?? 0
      relayError = null
      if (stopped || value.enabled === false || value.standaloneLanEnabled !== true) {
        await closeRelay()
        return
      }
      if (relay && relayRequestedPort === wantedPort) return
      await closeRelay()
      try {
        if (typeof value.standaloneLanKey !== 'string' || value.standaloneLanKey === '' ||
            value.standaloneLanKey === value.forwardKey) {
          settingsPersist({ standaloneLanKey: generateKey() })
        }
        // The shared relay targets IPv4 loopback. An IPv6 management bind needs
        // a separate inference-only loopback target, with no management handler.
        if (listener.server.address().address !== '127.0.0.1') {
          relayTarget = await startForwardServer({
            config: () => ({
              host: '127.0.0.1', port: 0,
              enabled: !stopped && stores.settings.get().enabled !== false,
              key: stores.settings.get().forwardKey,
            }),
            complete: runtime.complete, modelRows: runtime.publicModelRows, media,
          })
        }
        const targetPort = relayTarget?.port ?? listener.port
        const started = await startRelay({
          config: () => ({
            enabled: !stopped && stores.settings.get().enabled !== false && stores.settings.get().standaloneLanEnabled === true,
            host: '0.0.0.0', port: wantedPort, targetPort,
            lanKey: stores.settings.get().standaloneLanKey,
            localKey: stores.settings.get().forwardKey,
          }),
          log: message => logger.warn?.(`our-free-model standalone LAN: ${message}`),
        })
        relay = started
        relayRequestedPort = wantedPort
        if (stopped || stores.settings.get().enabled === false || stores.settings.get().standaloneLanEnabled !== true) await closeRelay()
      } catch (error) {
        await closeRelay()
        relayError = `LAN relay could not start (${/^[A-Z0-9_]+$/.test(error.code ?? '') ? error.code : 'START_FAILED'})`
        logger.warn?.(relayError)
      }
    })
    return relayChanges
  }
  function reconcileMobile() {
    mobileChanges = mobileChanges.then(async () => {
      const value = stores?.settings.get() ?? {}
      const wantedPort = value.standaloneMobilePort ?? 0
      mobileError = null
      if (stopped || value.standaloneMobileEnabled !== true || !management || !mobileService) {
        await closeMobileGateway()
        return
      }
      if (mobileGateway && mobileRequestedPort === wantedPort) return
      await closeMobileGateway()
      try {
        const gateway = createMobileGateway({ mobile: mobileService, management, info: () => info(), host: '0.0.0.0', port: wantedPort })
        await gateway.start()
        mobileGateway = gateway
        mobileRequestedPort = wantedPort
        if (stopped || stores.settings.get().standaloneMobileEnabled !== true) await closeMobileGateway()
      } catch (error) {
        await closeMobileGateway()
        mobileError = `Mobile gateway could not start (${/^[A-Z0-9_]+$/.test(error.code ?? '') ? error.code : 'START_FAILED'})`
        logger.warn?.(mobileError)
      }
    })
    return mobileChanges
  }
  function settingsPersist(patch) {
    const previous = stores.settings.get()
    stores.settings.update(patch)
    stores.settings.flush()
    if (stores.settings.writeFailed) {
      stores.settings.value = previous
      throw new Error('could not persist the standalone LAN settings')
    }
  }
  try {
    onStartupStage?.('SERVICE_STORAGE')
    stores = createRuntimeStores({ dataDir, logger })
    marketStatsClient = await openMarketStats({ dataDir })
    const { settings } = stores
    const savedPort = settings.get().standalonePort
    const requestedPort = port ?? (Number.isInteger(savedPort) && savedPort >= 0 && savedPort <= 65535 ? savedPort : 18900)
    const existingKey = settings.get().forwardKey
    const key = typeof existingKey === 'string' && existingKey !== '' ? existingKey : generateKey()
    const savedLanPort = settings.get().standaloneLanPort
    const savedMobilePort = settings.get().standaloneMobilePort
    settings.update({
      forwardKey: key,
      managementKey: typeof settings.get().managementKey === 'string' && settings.get().managementKey !== ''
        && settings.get().managementKey !== key ? settings.get().managementKey : generateKey(),
      standaloneLanEnabled: lanEnabled ?? settings.get().standaloneLanEnabled === true,
      standaloneLanPort: lanPort ?? (Number.isInteger(savedLanPort) && savedLanPort >= 0 && savedLanPort <= 65535 ? savedLanPort : 0),
      standaloneMobileEnabled: mobileEnabled ?? settings.get().standaloneMobileEnabled === true,
      standaloneMobilePort: mobilePort ?? (Number.isInteger(savedMobilePort) && savedMobilePort >= 0 && savedMobilePort <= 65535 ? savedMobilePort : 0),
      ...probe === undefined ? {} : { standaloneProbe: probe === true },
    })
    settings.flush()
    if (settings.writeFailed) throw new Error('could not persist the standalone API key')
    onStartupStage?.('RUNTIME_INIT')
    eac = createStandaloneEac({
      dataDir,
      ...process.env.OFM_TEST_UPSTREAM ? { openExternal: async () => false } : {},
      onSaved: () => { void runtime?.refreshSealedLane().catch(error => logger.warn?.(`EAC 清单刷新失败：${error.message}`)) },
    })
    const eacAccess = typeof eacAccessOverride === 'function' ? eacAccessOverride : () => eac.status()
    releaseEacAccess = setEacAccessReader(eacAccess)
    subscriptions = createSubscriptions({ dataDir, ...subscriptionOptions })
    const subscriptionRuntime = createSubscriptionRuntime({ subscriptions, stats: stores.stats, logger })
    // The model workspace: the same embedded engine the plugin's settings page
    // uses, so both products answer "which providers, which models" the same way.
    magpieEngine = createMagpieEngine({ dataDir, logger })
    optionalWorkbench = createOptionalWorkbench({ dataDir, logger, managerOptions: { timeoutMs: 600000, ...optionalWorkbenchOptions } })
    // The extension runtime is created just below; the lazy reference gives the
    // magpie lane the enhancement-hook seam without reordering boot.
    let extensionHookRuntime = null
    magpieModels = createMagpieModels({
      engine: magpieEngine, stats: stores.stats, logger,
      onChanged: () => runtime?.syncAggregateCatalog?.(),
      extensionRuntime: () => extensionHookRuntime,
    })
    // The OFM extension platform, same as the plugin's: the marketplace client,
    // the sandboxed channel host, and the lane they contribute.
    extensions = createExtensionRuntime({
      dataDir, logger, hostVersion: VERSION,
      // A product candidate installs its built-ins through the store and carries
      // no snapshot; only a source-built candidate still restores one.
      ...(nativeCandidateOptions ? { nativeHost: CANDIDATE_CAPABILITIES, ...(explicitSnapshot ? { nativeSnapshot: explicitSnapshot } : {}) } : {}),
      onCatalogChanged: () => { try { runtime?.syncExtensionCatalog?.() } catch { /* boot ordering */ } },
    })
    extensionHookRuntime = extensions
    // Built-ins register through the same kernel a third-party plugin uses.
    for (const descriptor of builtinDescriptors()) extensions.registerBuiltin(descriptor)
    if (nativeCandidateOptions) {
      nativeCandidateReady = nativeCandidateOptions.then(options => {
        // Bound before the store opens: its provider surfaces read usage through
        // this port from their first request.
        options.bindUsageReadModel?.(createUsageReadModel({ stats: stores.stats, catalog: () => runtime?.catalog ?? [] }))
        return openCandidateHost({ directory: options.dataDir, options, extensions, ready: extensions.init(), hostVersion: VERSION })
      })
      nativeCandidateReady.then(async candidate => {
        if (nativeCandidatePurpose !== 'product' || stopped) return
        // Scopes come from the live runtime: a store install or disable changes
        // the provider set while the service is up.
        nativeModels = createNativeProductModels({ candidate, scopesOf: () => candidate.providerScopes(), stats: stores.stats, logger, onChanged: () => runtime?.syncAggregateCatalog?.() })
        await nativeModels.refresh()
      }).catch(error => logger.warn?.(`our-free-model standalone: native candidate unavailable (${error?.code ?? 'CANDIDATE_FAILED'})`))
    }
    // The catalog may not have a native runtime yet; the delegation makes the
    // combined subscription lane read it when it lands instead of capturing it
    // undefined at boot.
    const nativeSubscriptionRuntime = {
      handles: id => nativeModels?.handles?.(id) === true,
      catalog: () => nativeModels?.catalog?.() ?? [],
      routingQuota: () => nativeModels?.routingQuota?.() ?? {},
      complete: (request, onChunk) => {
        if (!nativeModels) throw Object.assign(new Error('Native model not found'), { code: 'NOT_FOUND', statusCode: 404 })
        return nativeModels.complete(request, onChunk)
      },
    }
    const combinedSubscriptionRuntime = combineSubscriptionRuntimes(nativeSubscriptionRuntime, magpieModels, subscriptionRuntime)
    localGateway = createLocalGateway({ settings, onChanged: () => { if (!stopped) runtime?.syncAggregateCatalog?.() } })
    runtime = createModelRuntime({
      ...stores, settings: localGateway.runtimeSettings, logger, attributionUserAgent: `${PRODUCT}/${VERSION}`,
      sealedCredential: eac.credential,
      subscriptionRuntime: combinedSubscriptionRuntime,
      extensionRuntime: extensions,
      eacAccess,
      readCatalogAccess: readAccess,
      accountChannelRuntime: {
        catalog: () => channels?.publicModelRows() ?? [],
        state: () => channels?.state(),
        refresh: () => channels?.refresh(),
        complete: (request, onChunk) => channels.complete(request, onChunk),
      },
    })
    onStartupStage?.('CHANNEL_INIT')
    channels = await createChannelRuntime({
      dataDir, logger, stats: stores.stats,
      onCatalogChanged: () => runtime?.syncAggregateCatalog(),
    })
    onStartupStage?.('RUNTIME_INIT')
    const core = runtime
    const channelRows = () => channels.publicModelRows()
    core.syncAggregateCatalog()
    const completeState = () => {
      const base = core.state()
      const accountRows = channelRows()
      const catalog = [...base.catalog.filter(row => !row.accountChannel), ...accountRows]
      const bridgeIds = new Map(base.catalog.filter(row => row.accountChannel).map(row => [row.accountModelId, row.id]))
      const modelTestIds = new Map(accountRows.map(row => [row, bridgeIds.get(row.id)]))
      // Keep raw native rows and their identity-collision evidence for the
      // existing direct API. Combo dispatch and management tests use the
      // source-qualified bridge IDs to distinguish the native provider.
      const familyKeysById = new Map(base.visibility.familyKeysById)
      for (const row of accountRows) familyKeysById.set(row.id, null)
      const visibility = buildModelVisibility(base.settings, familyKeysById)
      const available = stores.availability.get()
      const settings = base.settings
      const expose = settings?.exposeRegionModels !== false
      const verdictOf = entry => modelAvailability(modelTestIds.get(entry) ?? entry.id, available, Boolean(entry.channel)).availability
      const probeable = catalog.filter(entry => !entry.channel)
      const refusedAll = probeable.length > 0 && probeable.every(entry => verdictOf(entry) === STATE.unavailable)
      const usable = refusedAll ? catalog : catalog.filter(entry => verdictOf(entry) !== STATE.unavailable)
      const main = []
      const region = []
      for (const entry of usable) {
        if (entry.needsReauth === true) continue
        if (isModelHidden(entry, settings, visibility)) continue
        if (verdictOf(entry) !== STATE.regionBlocked) main.push(entry)
        else if (expose) region.push(entry)
      }
      const routableRows = new Set([...main, ...region])
      const membership = {}
      if (main.length > 0) membership[ROUTE_MAIN] = [...new Set(main.map(entry => entry.id))]
      if (region.length > 0) membership[ROUTE_REGION] = [...new Set(region.map(entry => entry.id))]
      return { ...base, catalog, visibility, membership, routableRows, modelTestIds }
    }
    const publicRows = () => {
      const snapshot = completeState()
      const coreRoutable = core.catalog.filter(row => snapshot.routableRows.has(row))
      const coreMembership = { [ROUTE_MAIN]: [...new Set(coreRoutable.map(row => row.id))] }
      return [
        ...publicCoreModelRows({ ...snapshot, catalog: coreRoutable, membership: coreMembership }),
        ...channelRows().filter(row => snapshot.routableRows.has(row)),
      ]
    }
    runtime = {
      ...core,
      get egress() { return core.egress },
      get gatewayLatency() { return core.gatewayLatency },
      // Routing editors use source-qualified account refs, while state() and
      // publicModelRows() retain the established native direct-model surface.
      get catalog() { return core.catalog },
      state: completeState,
      publicModelRows: publicRows,
      complete: (request, onChunk) => channels.handles(request.model) ? channels.complete(request, onChunk) : core.complete(request, onChunk),
      async refreshCatalog(options) {
        if (stopped) return
        const [result, channelResult] = await Promise.all([core.refreshCatalog(options), channels.refresh(options).catch(error => { if (!stopped) throw error })])
        if (options?.report) return { ...result, sources: { ...result.sources, ...channelResult?.sources } }
      },
    }
    const eacModels = createEacMultimodal()
    const defaultLocalBaseUrls = c10?.mode === 'demo' ? Object.fromEntries(
      Object.entries(c10.defaultLocalBaseUrls ?? {}).map(([provider, value]) => {
        const url = normalizeLocalBaseUrl(value)
        if (!['127.0.0.1', '[::1]'].includes(new URL(url).hostname)) throw new TypeError('demo runners must be on loopback')
        return [provider, url]
      }),
    ) : undefined
    media = {
      combos: () => settings.get().combos,
      mode: c10?.mode === 'demo' ? 'demo' : 'live', eacModels, defaultLocalBaseUrls,
      audio: createAudioHttp({ service: eacModels }),
      // The main listener and the IPv4 target for IPv6 management share this service's access reader.
      embeddings: createEmbeddingsForward({
        aggregate: () => settings.get().aggregate ?? {},
        catalog: () => runtime.publicModelRows(),
        access: eacAccess,
        log: logger,
      }),
      listedModelRows: visibleRows,
      openAiModelRows: () => visibleModelRows(openAiMediaRows(runtime.publicModelRows(), runtime.state(), eacModels), readAccess(), runtime.state().catalog),
    }
    let unavailableHub
    localHub = await createLocalHub({
      ...localHubOptions, dataDir, logger, onStartupStage,
      ports: {
        ...localHubOptions?.ports,
        gateway: localGateway,
        providers: { ...localHubOptions?.ports?.providers, eacAudio: createEacAudioPort() },
        agents: localHubOptions?.ports?.agents ?? createManagedAgentPorts({ dataDir, workbench: () => management?.workbench, library: () => management?.library, nativeSelection: localHubOptions?.nativeAgentSelection }),
        agentOrigin: () => listener ? `http://${host === '::1' ? '[::1]' : host}:${listener.port}` : null,
      },
    }).catch(error => {
      // Desktop can still offer its management UI if *only* the optional hub
      // rejects its storage. Do not change ACLs, reopen it elsewhere, or treat
      // unexpected initialization errors as success. Core storage is outside
      // this boundary and remains mandatory.
      if (!isolateHubStorageFailure) throw error
      unavailableHub = pausedHubForStorageError(error)
      if (!unavailableHub) throw error
      localGateway.close()
      logger.warn?.(`our-free-model standalone: Local Studio paused (${unavailableHub.code})`)
    })
    if (localHub) media.audio = createAudioHttp({ service: localHub.createAudioAdapter(eacModels) })
    onStartupStage?.('MANAGEMENT_INIT')
    mobileStore = createMobileStore({ dataDir })
    info = () => ({
      product: PRODUCT, version: VERSION, dataDir,
      baseUrl: `http://${host === '::1' ? '[::1]' : host}:${listener?.port ?? requestedPort}`,
      automaticRefresh: refresh,
      networkMode: process.env.OFM_TEST_UPSTREAM ? 'fixture' : 'live',
      capabilities: { anonymous: true, kilo: true, eac: true, accountChannels: true, webUi: true, lan: true, mobile: true, modelWorkspace: true },
      lan: lanState(),
      mobile: mobileState(),
    })
    mobileService = createMobileService({ store: mobileStore, runtime, info })
    management = createManagement({
      stores, runtime, channels, eac, readAccess, subscriptions, workbenchOptions, extensions, marketStatsClient, nativeCandidate: nativeCandidateReady,
      magpieEngine, magpieModels, optionalWorkbench, media, localHub: localHub ?? unavailableHub,
      mobile: mobileService,
      desktopPlatform, desktopArch,
      onEngineStarted: () => { settings.update({ magpieEnabled: true }); settings.flush() },
      onSubscriptionsChanged: () => runtime?.syncAggregateCatalog?.(),
      info,
      onSettingsChanged: async () => {
        // The free lane's exit pool is module-level state in the egress layer, so
        // it has to be re-applied after every write — the settings route only
        // validates and stores.
        applyFreeLaneExits()
        if (!refreshInFlight) scheduleRefresh()
        await reconcileRelay()
        await reconcileMobile()
      },
    })
    onStartupStage?.('PORT_BIND')
    listener = await startForwardServer({
      config: () => ({ host, port: requestedPort, enabled: settings.get().enabled !== false, key: settings.get().forwardKey }),
      complete: runtime.complete,
      modelRows: runtime.publicModelRows, media,
      health: () => ({
        ok: true, service: PRODUCT, product: 'standalone', version: VERSION,
        capabilities: { anonymous: true, kilo: true, eac: true, accountChannels: true, webUi: true },
      }),
      handleRequest: async (req, res) => await localHub?.handleAgentRequest(req, res) || management.handleRequest(req, res),
      log: message => logger.warn?.(`our-free-model standalone: ${message}`),
    })
    onStartupStage?.('SERVICE_FINALIZE')
    management.setPort(listener.port)
    await localHub?.restoreAgentBindings()
    settings.update({ standalonePort: listener.port })
    settings.flush()
    // Resume the workspace only when it was running at the last shutdown: the
    // engine is a child process, and starting one nobody asked for would spend
    // memory on every launch.
    if (!optionalWorkbench && settings.get().magpieEnabled === true) {
      void magpieEngine.start().then(() => magpieModels.refresh()).catch(() => {
        logger.warn?.('our-free-model standalone: model workspace could not resume')
      })
      // Same readiness warning as the plugin: the engine connects Claude through
      // the locally installed Claude Code CLI.
      if (findAgentCli('claude') === undefined) {
        logger.warn?.('our-free-model standalone: 未检测到 Claude Code CLI —— 在模型工作台连接 Claude 前请先安装（npm i -g @anthropic-ai/claude-code）。(Claude Code CLI not found; install it before connecting Claude)')
      }
    }
    void (nativeCandidateReady ?? extensions.init()).catch(error => {
      logger.warn?.(`our-free-model standalone: extension mount failed (${error?.message ?? error})`)
    })
    if (!process.env.OFM_TEST_UPSTREAM) extensions.startWatching({ intervalMs: 2000 })
    void extensions.refreshRegistry().catch(() => {})
    // The marketplace index refreshes on its own cadence too: an update that
    // lands upstream should reach the Installed tab without the user opening
    // the market first. The TTL cache keeps ticks cheap; failures are silent.
    const registryTimer = setInterval(() => {
      void extensions.refreshRegistry().catch(() => {})
      // Same contract as the plugin side: the automatic updater rides the
      // registry tick and only ever installs a soaked, still-enabled update.
      if (settings.get().autoUpdateExtensions === true) void extensions.autoUpdate().catch(() => {})
    }, 6 * 60 * 60 * 1000)
    registryTimer.unref?.()
    applyFreeLaneExits()
    await reconcileRelay()
    await reconcileMobile()

    function scheduleRefresh() {
      clearTimeout(timer)
      if (stopped || !refresh) return
      const minutes = Number(settings.get().probeIntervalMinutes)
      timer = setTimeout(() => { void refreshModels() }, (Number.isFinite(minutes) && minutes > 0 ? Math.max(1, minutes) : 15) * 60_000)
      timer.unref?.()
    }
    function refreshModels(force = false) {
      if (refreshInFlight) return refreshInFlight
      // Automatic availability probing is disabled by owner policy: periodic and
      // boot refreshes only reload the listing. The management "probe" action
      // still asks for an explicit probe through the runtime API.
      refreshInFlight = runtime.refreshCatalog({ probe: false, force })
        .catch(error => {
          if (!stopped) logger.warn?.(`our-free-model standalone: catalog refresh failed (${error?.message ?? error})`)
        })
        .finally(() => { refreshInFlight = undefined; scheduleRefresh() })
      return refreshInFlight
    }
    // 启动与周期刷新只更新清单，不自动探测；手动“探测可用性”仍走运行时 API。
    const ready = Promise.all([channels.ready, refresh ? refreshModels(false) : Promise.resolve()])
    return {
      product: PRODUCT, version: VERSION, dataDir,
      url: `http://${host === '::1' ? '[::1]' : host}:${listener.port}`,
      managementUrl: `http://${host === '::1' ? '[::1]' : host}:${listener.port}/${management.bootstrapFragment}`,
      // Available only to an owner holding this in-process service object.
      // HTTP clients still have exactly the existing authentication surface.
      createManagementBootstrap() {
        if (stopped) throw new Error('Standalone service is stopping')
        return `http://${host === '::1' ? '[::1]' : host}:${listener.port}/${management.mintBootstrap()}`
      },
      port: listener.port,
      keyFile: path.join(dataDir, 'settings.json'),
      runtime, channels, localHub, ready,
      get lan() { return lanState() },
      get mobile() { return mobileState() },
      close() {
        if (closing !== undefined) return closing
        stopped = true
        clearTimeout(timer)
        clearInterval(registryTimer)
        const managementClosing = management.dispose()
        eac.dispose()
        magpieModels?.close()
        nativeModels?.close()
        const engineClosing = magpieEngine?.close()
        const nativeClosing = nativeCandidateReady === undefined
          ? Promise.resolve()
          : nativeCandidateReady.then(candidate => candidate.close()).catch(() => {})
            .then(() => nativeCandidateOptions.then(options => options.close?.())).catch(() => {})
        const extensionsClosing = Promise.resolve(nativeClosing).then(() => extensions?.dispose())
        runtime.dispose()
        closing = (async () => {
          try {
            await Promise.all([relayChanges, mobileChanges])
            await Promise.all([localHub?.close(), managementClosing, closeRelay(), closeMobileGateway(), listener.close(), channels.close(), engineClosing, optionalWorkbench?.close(), extensionsClosing])
            await marketStatsClient?.close?.()
          } finally {
            try { releaseEacAccess?.(); stores.dispose() } finally { await releaseLock() }
          }
        })()
        return closing
      },
    }
  } catch (error) {
    stopped = true
    clearTimeout(timer)
    await management?.dispose()
    await localHub?.close().catch(() => {})
    localGateway?.close()
    nativeModels?.close()
    await nativeCandidateReady?.then(candidate => candidate.close()).catch(() => {})
    await nativeCandidateOptions?.then(options => options.close?.()).catch(() => {})
    eac?.dispose()
    releaseEacAccess?.()
    magpieModels?.close()
    await magpieEngine?.close()
    await optionalWorkbench?.close()
    await extensions?.dispose()
    await marketStatsClient?.close?.()
    runtime?.dispose()
    await relayChanges
    await mobileChanges
    await closeRelay()
    await closeMobileGateway()
    await mobileStore?.close().catch(() => {})
    if (listener) await listener.close()
    await channels?.close()
    try { stores?.dispose() } finally { await releaseLock() }
    throw error
  }
}
