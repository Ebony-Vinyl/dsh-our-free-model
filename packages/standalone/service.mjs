import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import net from 'node:net'
import crypto from 'node:crypto'
import { createModelRuntime, createRuntimeStores } from '../../src/core/runtime.js'
import { ROUTE_MAIN, ROUTE_REGION } from '../../src/adapter.js'
import { modelAvailability } from '../../src/model-test.js'
import { STATE } from '../../src/probe.js'
import { buildModelVisibility, isModelHidden, recordGatewayUsage } from '../../src/store.js'
import { openAiMediaRows, publicModelRows as publicCoreModelRows } from '../../src/core/completion.js'
import { createEacMultimodal } from '../../src/multimodal.js'
import { createAudioHttp } from '../../src/audio-http.js'
import { normalizeLocalBaseUrl } from '../../src/local-models.js'
import { generateKey, rankLanAddresses, startForwardServer, startLanRelay } from '../../src/forward.js'
import { resolveTls, tlsPathsOf } from '../../src/tls.js'
import { createEmbeddingsForward } from './embeddings-forward.mjs'
import { setEacAccessReader, visibleModelRows } from '../../src/aggregate.js'
import { isLoopbackHost } from '../../src/trust.js'
import { setFreeLaneProxies, setFreeLaneMaxTries, startEgressRelay, egressOutlet } from '../../src/egress.js'
import { setEacSettingsReader } from '../../src/eac.js'
import { createManagement } from './management.mjs'
import { createStandaloneEac } from './eac.mjs'
import { createChannelRuntime } from './channels/runtime.mjs'
import { createSubscriptions } from '../../src/subscriptions.js'
import { createSubscriptionRuntime } from '../../src/subscription-completion.js'
import { createMagpieEngine, findAgentCli } from '../../src/magpie-engine.js'
import { hasLegacyOptionalWorkbench } from '../../src/magpie-legacy.js'
import { createExtensionRuntime } from '../../src/extensions.js'
import { resolveProductionMode } from '../../src/plugin-platform/production-config.mjs'
import { startNativeChannelSnapshot } from '../../src/plugin-platform/channel-snapshot.mjs'
import { authenticateGatewayKey, gatewayKeyAllows } from '../../src/gateway-keys.js'
import { createGatewayLimiter } from '../../src/gateway-limits.js'
import { readTraeMaxContextPreference, withTraeMaxContextPreference } from '../../src/trae-max-context.mjs'
import {
  CANDIDATE_CAPABILITIES, prepareCandidateDirectory, openCandidateHost, createProductionNativeCandidate,
  createNativeProductModels, createUsageReadModel, createOptionalWorkbench, openMarketStats,
} from '../../src/plugin-platform/dist/host.mjs'
import { builtinDescriptors } from '../../src/plugins.js'
import { combineSubscriptionRuntimes, createMagpieModels } from '../../src/magpie-models.js'
import { createRuntimeHostPorts } from '../local-hub/shared/runtime-ports.mjs'
import { createLocalHub, pausedHubForStorageError } from '../local-hub/index.mjs'
import { createGateway as createLocalGateway } from '../local-hub/gateway.mjs'
import { createMediaGateway } from '../local-hub/media/gateway.mjs'
import { createEacAudioPort } from '../local-hub/shared/providers.mjs'
import { createManagedAgentPorts } from '../local-hub/shared/agent-host.mjs'
import { createHubApi, sendHubError } from '../local-hub/api.mjs'
import { LocalHubError } from '../local-hub/contracts.mjs'
import { createLeaderboard } from '../../src/leaderboard/service.mjs'

const PRODUCT = 'our-free-model-standalone'
const VERSION = JSON.parse(fs.readFileSync(new URL('./package.json', import.meta.url), 'utf8')).version

function localOptimizeConfig(section) {
  const config = section ?? {}
  const enabled = config.enabled !== false
  if (!enabled) return null
  const out = { enabled: true }
  for (const kind of ['quota', 'prefix', 'title', 'suggestion', 'filepath']) out[kind] = config[kind] !== false
  return out
}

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

/** Run cleanup steps in order; a rejected or throwing step never skips later steps. */
export async function runCleanupSteps(steps) {
  const errors = []
  for (const step of steps) {
    try {
      await step()
    } catch (error) {
      errors.push(error)
    }
  }
  return errors
}

/** 直接创建核心和 HTTP 服务，不加载插件入口、Cordis 或 DSH 凭据。 */
export async function startStandalone({
  dataDir = resolveStandaloneDataDir(), host = '127.0.0.1', port,
  logger = console, refresh = true, probe, lanEnabled, lanPort,
  startRelay = startLanRelay,
  workbenchOptions, subscriptionOptions,
  // The desktop updater judges the host it runs on (`win32` + `x64` only). It
  // already takes `platform`/`arch` at its own boundary, so they are threaded
  // through here rather than re-derived: a test runner is never a Windows x64
  // host, and the update flow has to be exercisable where CI actually runs.
  desktopPlatform = process.platform, desktopArch = process.arch,
  nativeCandidate, optionalWorkbenchOptions, c10, localHubOptions, isolateHubStorageFailure = false, backgroundLocalHub = false,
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
  if (port !== undefined && (!Number.isInteger(port) || port < 0 || port > 65535)) {
    throw new TypeError('port must be an integer between 0 and 65535')
  }
  if (lanEnabled !== undefined && typeof lanEnabled !== 'boolean') throw new TypeError('lanEnabled must be a boolean')
  if (lanPort !== undefined && (!Number.isInteger(lanPort) || lanPort < 0 || lanPort > 65535)) {
    throw new TypeError('lanPort must be an integer between 0 and 65535')
  }
  if (typeof desktopPlatform !== 'string' || desktopPlatform === '') throw new TypeError('desktopPlatform must be a non-empty string')
  if (typeof desktopArch !== 'string' || desktopArch === '') throw new TypeError('desktopArch must be a non-empty string')
  // Report phase names only. Standalone callers still receive the original
  // errors and the desktop host never needs to parse their localized messages.
  onStartupStage?.('DATA_DIRECTORY_CREATE')
  fs.mkdirSync(dataDir, { recursive: true, mode: 0o700 })
  onStartupStage?.('DATA_DIRECTORY_LOCK')
  const releaseLock = await acquireServiceLock(dataDir)
  const startup = new AbortController()
  let stores
  let runtime
  let media
  let localHub
  let localGateway
  let listener
  let management
  let leaderboard
  let channels
  let subscriptions
  let magpieEngine
  let optionalWorkbench
  let extensions
  let marketStatsClient
  let nativeCandidateReady
  let nativeModels
  let publishedTraeScan
  let requestedTraeMaxContext
  const readNativeTraeMaxContext = () => readTraeMaxContextPreference(dataDir)
  const refreshNativeModelsForTraePreference = async () => {
    if (stopped || !nativeModels) return
    const preference = readNativeTraeMaxContext()
    if (requestedTraeMaxContext !== undefined) {
      requestedTraeMaxContext = preference
      return
    }
    if (preference === publishedTraeScan?.preference) return
    requestedTraeMaxContext = preference
    try {
      // Retry once if a refresh reused an older scan or all TRAE listings failed.
      let attempts = 0
      while (!stopped && attempts < 2) {
        if (publishedTraeScan?.preference === requestedTraeMaxContext && !publishedTraeScan.failed) return
        const requested = requestedTraeMaxContext
        await nativeModels.refresh()
        attempts = requested === requestedTraeMaxContext ? attempts + 1 : 0
      }
    } finally {
      requestedTraeMaxContext = undefined
    }
  }
  let magpieModels
  let eac
  let releaseEacSettings
  let egressRelay
  let egressFingerprint = ''
  let egressChanges = Promise.resolve()
  // The management server and both inference listeners share a synchronous
  // view. A directory read must not trigger a network request.
  const readAccess = c10?.mode === 'demo' && typeof c10.catalogStatus === 'function' ? c10.catalogStatus : () => eac?.cached()
  function reconcileEgress() {
    const change = egressChanges.then(async () => {
      const value = stores.settings.get().egress ?? {}
      const enabled = value.enabled === true
      const mode = value.mode === 'client' ? 'client' : 'subscription'
      const url = String(value.url ?? '').trim()
      const fingerprint = `${mode}\n${url}\n${String(value.mihomoPath ?? '').trim()}\n${value.subscriptionIntervalSeconds ?? 86400}`
      if (egressRelay && enabled && mode === 'subscription' && egressFingerprint === fingerprint && !egressRelay.dead) return
      if (egressRelay) {
        const closing = egressRelay
        egressRelay = undefined
        egressFingerprint = ''
        await closing.close().catch(() => {})
      }
      if (stopped || !enabled || mode === 'client' || url === '' || egressOutlet() !== null) return
      try {
        const relayHandle = await startEgressRelay({
          config: () => value,
          dataDir,
          log: message => logger.info?.(`our-free-model standalone egress: ${message}`),
        })
        if (stopped) await relayHandle.close().catch(() => {})
        else {
          egressRelay = relayHandle
          egressFingerprint = fingerprint
        }
      } catch {
        logger.warn?.('our-free-model standalone: EAC subscription outlet could not start')
      }
    })
    egressChanges = change.catch(() => {})
    return change
  }
  const visibleRows = () => visibleModelRows(runtime.publicModelRows(), readAccess(), runtime.state().catalog)
  let releaseEacAccess
  let timer
  let registryTimer
  let refreshInFlight
  let closing
  let stopped = false
  let relay
  let relayTarget
  let relayRequestedPort
  let relayError = null
  let relayChanges = Promise.resolve()
  let tls = null
  let tlsError = ''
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
      baseUrls: relay ? addresses.map(address => `${relay.secure ? 'https' : 'http'}://${address}:${relay.port}/v1`) : [],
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
    const change = relayChanges.then(async () => {
      const value = stores.settings.get()
      const wantedPort = value.standaloneLanPort ?? 0
      relayError = null
      if (stopped || value.enabled === false || value.standaloneLanEnabled !== true) {
        await closeRelay()
        return
      }
      if (relay && relayRequestedPort === wantedPort) return
      await closeRelay()
      if (stopped) return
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
            tls,
          })
        }
        if (stopped) { await closeRelay(); return }
        const targetPort = relayTarget?.port ?? listener.port
        const started = await startRelay({
          config: () => ({
            enabled: !stopped && stores.settings.get().enabled !== false && stores.settings.get().standaloneLanEnabled === true,
            host: '0.0.0.0', port: wantedPort, targetPort,
            lanKey: stores.settings.get().standaloneLanKey,
            localKey: stores.settings.get().forwardKey,
            targetSecure: listener.secure === true,
          }),
          tls,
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
    relayChanges = change.catch(() => {})
    return change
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
  function createAsyncLocalHub({ dataDir, logger, gateway, localHubOptions, workbench, library, agentOrigin, onReady, onStartupStage }) {
    const ports = localHubOptions?.ports
    const startup = new AbortController()
    let active, ready, closing, restored
    async function restore(hub) {
      if (startup.signal.aborted || !agentOrigin()) return
      restored ??= Promise.resolve(hub.restoreAgentBindings()).catch(error => {
        restored = undefined
        throw error
      })
      return restored
    }
    async function open() {
      const hub = await createLocalHub({
        ...localHubOptions, dataDir, logger, onStartupStage, startupSignal: startup.signal,
        ports: {
          ...ports, gateway, agentOrigin,
          providers: {
            ...createRuntimeHostPorts({ runtime, candidateReady: nativeCandidateReady }),
            ...ports?.providers,
            eacAudio: createEacAudioPort(),
          },
          agents: ports?.agents ?? createManagedAgentPorts({
            dataDir, workbench, library, nativeSelection: localHubOptions?.nativeAgentSelection,
          }),
        },
      })
      try {
        await restore(hub)
        startup.signal.throwIfAborted()
        onReady?.(hub)
        active = hub
        return hub
      } catch (error) {
        await hub.close()
        throw error
      }
    }
    return Object.freeze({
      get current() { return active },
      start() {
        if (startup.signal.aborted) return Promise.reject(new LocalHubError('LH_CLOSED', 503))
        if (!ready) {
          ready = open()
          void ready.catch(() => { if (!startup.signal.aborted) logger.warn?.('LH_NOT_READY') })
        }
        return ready
      },
      async restoreAgentBindings() {
        if (!ready) return
        const hub = await ready
        if (hub) await restore(hub)
      },
      handleRequest(req, res, admission) {
        if (active) return active.handleRequest(req, res, admission)
        if (!admission.authenticated) sendHubError(req, res, new LocalHubError('LH_UNAUTHORIZED', 401))
        else if (!admission.privileged) sendHubError(req, res, new LocalHubError('LH_FORBIDDEN', 403))
        else sendHubError(req, res, new LocalHubError(closing ? 'LH_CLOSED' : backgroundLocalHub ? 'LH_STARTING' : 'LH_NOT_READY', 503))
        return true
      },
      handleAgentRequest(req, res) {
        if (active) return active.handleAgentRequest(req, res)
        if (!new URL(req.url, 'http://127.0.0.1').pathname.startsWith('/api/local-hub-agents/')) return false
        sendHubError(req, res, new LocalHubError(closing ? 'LH_CLOSED' : 'LH_NOT_READY', 503))
        return true
      },
      close() {
        if (closing) return closing
        startup.abort()
        active = undefined
        closing = (async () => {
          const hub = await ready?.catch(() => null)
          await restored?.catch(() => {})
          if (hub) await hub.close()
          else gateway.close()
        })()
        return closing
      },
    })
  }
  try {
    onStartupStage?.('SERVICE_STORAGE')
    if (productionMode.enabled) {
      nativeDirectory = path.join(dataDir, 'native-product')
      nativeCandidateOptions = createProductionNativeCandidate({ ...productionMode.candidateOptions, dataDir: nativeDirectory, logger, signal: startup.signal })
      // Source builds supply the snapshot required by the extension runtime's constructor.
      if (productionMode.candidateOptions.extensionsRoot !== undefined) explicitSnapshot = (await nativeCandidateOptions).snapshot
    } else if (nativeCandidate) {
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
      void nativeCandidateOptions.catch(() => {})
    }
    stores = createRuntimeStores({ dataDir, logger })
    marketStatsClient = await openMarketStats({ dataDir })
    try { leaderboard = createLeaderboard({ dataDir }) }
    catch { logger.warn?.('our-free-model leaderboard: disabled') }
    const { settings } = stores
    const savedPort = settings.get().standalonePort
    const requestedPort = port ?? (Number.isInteger(savedPort) && savedPort >= 0 && savedPort <= 65535 ? savedPort : 18900)
    const existingKey = settings.get().forwardKey
    const key = typeof existingKey === 'string' && existingKey !== '' ? existingKey : generateKey()
    const savedLanPort = settings.get().standaloneLanPort
    settings.update({
      forwardKey: key,
      managementKey: typeof settings.get().managementKey === 'string' && settings.get().managementKey !== ''
        && settings.get().managementKey !== key ? settings.get().managementKey : generateKey(),
      standaloneLanEnabled: lanEnabled ?? settings.get().standaloneLanEnabled === true,
      standaloneLanPort: lanPort ?? (Number.isInteger(savedLanPort) && savedLanPort >= 0 && savedLanPort <= 65535 ? savedLanPort : 0),
      ...probe === undefined ? {} : { standaloneProbe: probe === true },
    })
    settings.flush()
    if (settings.writeFailed) throw new Error('could not persist the standalone API key')
    releaseEacSettings = setEacSettingsReader(() => settings.get())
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
    optionalWorkbench = hasLegacyOptionalWorkbench(dataDir)
      ? createOptionalWorkbench({ dataDir, logger, managerOptions: { timeoutMs: 600000, ...optionalWorkbenchOptions } })
      : undefined
    // The extension runtime is created just below; the lazy reference gives the
    // magpie lane the enhancement-hook seam without reordering boot.
    let extensionHookRuntime = null
    magpieModels = magpieEngine.status().retired && optionalWorkbench === undefined ? undefined : createMagpieModels({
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
        startup.signal.throwIfAborted()
        // Bound before the store opens: its provider surfaces read usage through
        // this port from their first request.
        options.bindUsageReadModel?.(createUsageReadModel({ stats: stores.stats, catalog: () => runtime?.catalog ?? [] }))
        return openCandidateHost({ directory: options.dataDir, options, extensions, ready: extensions.init(), hostVersion: VERSION })
      })
      nativeCandidateReady.then(async candidate => {
        if (nativeCandidatePurpose !== 'product' || stopped) return
        // Scopes come from the live runtime: a store install or disable changes
        // the provider set while the service is up.
        let scan
        const productCandidate = withTraeMaxContextPreference(candidate, method => {
          if (method !== 'models.list') return readNativeTraeMaxContext()
          scan.attempted = true
          return scan.preference
        }, () => { scan.listed = true })
        nativeModels = createNativeProductModels({
          candidate: productCandidate, stats: stores.stats, logger,
          scopesOf: () => {
            // Consume the preference once for this whole scan, even if no TRAE account is ready.
            scan = { preference: readNativeTraeMaxContext(), attempted: false, listed: false }
            return candidate.providerScopes()
          },
          onRefreshed: () => {
            publishedTraeScan = { preference: scan.preference, failed: scan.attempted && !scan.listed }
          },
          onChanged: () => { if (!stopped) runtime?.syncAggregateCatalog() },
        })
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
      onSealedStarRequired: eac.invalidateVerification,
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
      onCatalogChanged: () => {
        runtime?.syncAggregateCatalog()
        void refreshNativeModelsForTraePreference().catch(error => logger.warn?.(`our-free-model standalone: native TRAE model catalog refresh failed (${error?.code ?? 'CATALOG_FAILED'})`))
      },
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
    let localHubReady
    localHub = createAsyncLocalHub({
      dataDir, logger, gateway: localGateway, localHubOptions,
      workbench: () => management?.workbench, library: () => management?.library,
      agentOrigin: () => listener ? `${listener.secure ? 'https' : 'http'}://${host === '::1' ? '[::1]' : host}:${listener.port}` : null,
      onReady: hub => {
        media.audio = createAudioHttp({ service: hub.createAudioAdapter(eacModels) })
        const mediaModule = hub.registry?.module?.('media')
        if (mediaModule) media.images = createMediaGateway(mediaModule).images
      },
      onStartupStage: backgroundLocalHub ? undefined : onStartupStage,
    })
    onStartupStage?.('MANAGEMENT_INIT')
    const managementCandidate = nativeCandidateReady?.then(candidate => withTraeMaxContextPreference(candidate, readNativeTraeMaxContext))
    managementCandidate?.catch(() => {})
    const nativeChannelSnapshot = managementCandidate
      ? startNativeChannelSnapshot(managementCandidate, { logger })
      : undefined
    management = createManagement({
      stores, runtime, channels, eac, leaderboard, readAccess, subscriptions, workbenchOptions, extensions, marketStatsClient,
      nativeCandidate: managementCandidate, nativeChannels: () => nativeChannelSnapshot?.list() ?? [],
      magpieEngine, magpieModels, optionalWorkbench, media,
      localHub: {
        async handleRequest(req, res, admission) {
          if (isolateHubStorageFailure && !backgroundLocalHub && !localHub.current && !unavailableHub) {
            await localHubReady?.catch?.(() => {})
          }
          const hub = localHub.current ?? unavailableHub
          return hub ? hub.handleRequest(req, res, admission) : localHub.handleRequest(req, res, admission)
        },
      },
      desktopPlatform, desktopArch,
      onEngineStarted: () => { settings.update({ magpieEnabled: true }); settings.flush() },
      onSubscriptionsChanged: () => runtime?.syncAggregateCatalog?.(),
      info: () => ({
        product: PRODUCT, version: VERSION, dataDir,
        baseUrl: `${listener?.secure ? 'https' : 'http'}://${host === '::1' ? '[::1]' : host}:${listener?.port ?? requestedPort}`,
        tls: { enabled: Boolean(tls), error: tlsError },
        automaticRefresh: refresh,
        networkMode: process.env.OFM_TEST_UPSTREAM ? 'fixture' : 'live',
        capabilities: { anonymous: true, kilo: true, eac: true, accountChannels: true, webUi: true, lan: true, modelWorkspace: true },
        lan: lanState(),
      }),
      onSettingsChanged: async () => {
        // The free lane's exit pool is module-level state in the egress layer, so
        // it has to be re-applied after every write — the settings route only
        // validates and stores.
        applyFreeLaneExits()
        if (!refreshInFlight) scheduleRefresh()
        await Promise.all([reconcileRelay(), reconcileEgress()])
      },
    })
    onStartupStage?.('PORT_BIND')
    const gatewayLimiter = createGatewayLimiter()
    try {
      tls = resolveTls(stores.settings.get())
      tlsError = ''
    } catch (error) {
      tls = null
      tlsError = String(error?.code ?? error?.message ?? error)
      logger.warn?.(`our-free-model standalone: TLS material is unusable (${tlsError}); the listener stays on HTTP`)
    }
    listener = await startForwardServer({
      config: () => ({ host, port: requestedPort, enabled: settings.get().enabled !== false, key: settings.get().forwardKey }),
      complete: runtime.complete,
      modelRows: runtime.publicModelRows, media,
      authenticate: key => {
        try { return authenticateGatewayKey(settings.get().gatewayKeys ?? [], key) } catch { return null }
      },
      authorize: ({ principal, scope, model }) => gatewayKeyAllows(principal, { scope, model }),
      gatewayAdmit: ({ principal, estimateTokens }) => gatewayLimiter.admit(principal, { estimateTokens }),
      gatewaySettle: ({ principal, estimatedTokens, actualTokens }) => gatewayLimiter.settle(principal, { estimatedTokens, actualTokens }),
      onGatewayUsage: event => {
        try { recordGatewayUsage(stores.stats, event.principal?.id, { tokens: event.tokens, estimatedTokens: event.estimatedTokens, status: event.status }) } catch { /* telemetry never blocks inference */ }
      },
      optimize: () => localOptimizeConfig(settings.get().localOptimize),
      health: () => ({
        ok: true, service: PRODUCT, product: 'standalone', version: VERSION,
        capabilities: { anonymous: true, kilo: true, eac: true, accountChannels: true, webUi: true },
      }),
      handleRequest: async (req, res) => await localHub?.handleAgentRequest(req, res) || management.handleRequest(req, res),
      log: message => logger.warn?.(`our-free-model standalone: ${message}`),
      tls,
    })
    onStartupStage?.('SERVICE_FINALIZE')
    management.setPort(listener.port)
    localHubReady = localHub.start().catch(error => {
      if (stopped || (!isolateHubStorageFailure && !backgroundLocalHub)) throw error
      unavailableHub = pausedHubForStorageError(error)
      if (!unavailableHub && backgroundLocalHub) {
        // Do not forward module messages, paths or arbitrary error codes.
        const code = 'LH_OPERATION_FAILED'
        unavailableHub = Object.freeze({ code, handleRequest: createHubApi({ unavailable: code }) })
      }
      if (!unavailableHub) throw error
      localGateway.close()
      logger.warn?.(`our-free-model standalone: Local Studio paused (${unavailableHub.code})`)
      return unavailableHub
    })
    void localHubReady.catch(() => {})
    void localHub.restoreAgentBindings().catch(() => {})
    if (isolateHubStorageFailure && !backgroundLocalHub) await localHubReady
    settings.update({ standalonePort: listener.port })
    settings.flush()
    // Resume the workspace only when it was running at the last shutdown: the
    // engine is a child process, and starting one nobody asked for would spend
    // memory on every launch.
    if (!optionalWorkbench && settings.get().magpieEnabled === true && !magpieEngine.status().retired) {
      void magpieEngine.start().then(() => magpieModels?.refresh()).catch(() => {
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
    registryTimer = setInterval(() => {
      void extensions.refreshRegistry().catch(() => {})
      // Same contract as the plugin side: the automatic updater rides the
      // registry tick and only ever installs a soaked, still-enabled update.
      if (settings.get().autoUpdateExtensions === true) void extensions.autoUpdate().catch(() => {})
    }, 6 * 60 * 60 * 1000)
    registryTimer.unref?.()
    applyFreeLaneExits()
    await reconcileRelay()
    void reconcileEgress()

    function scheduleRefresh() {
      clearTimeout(timer)
      if (stopped || !refresh) return
      const minutes = Number(settings.get().probeIntervalMinutes)
      timer = setTimeout(() => { void refreshModels(true) }, (Number.isFinite(minutes) && minutes > 0 ? Math.max(1, minutes) : 15) * 60_000)
      timer.unref?.()
    }
    function refreshModels(periodic = false) {
      if (refreshInFlight) return refreshInFlight
      // Automatic probing is opt-in. When `autoProbeModels` is on, the periodic
      // and boot refreshes walk every probeable free-lane row; otherwise they
      // only reload the listing. The management "probe" action remains manual.
      const autoProbe = settings.get().autoProbeModels === true
      refreshInFlight = runtime.refreshCatalog({ probe: autoProbe, autoProbe, force: false, periodic })
        .catch(error => {
          if (!stopped) logger.warn?.(`our-free-model standalone: catalog refresh failed (${error?.message ?? error})`)
        })
        .finally(() => { refreshInFlight = undefined; scheduleRefresh() })
      return refreshInFlight
    }
    // 启动与周期刷新默认只更新清单；开启 autoProbeModels 后才自动探测。
    if (refresh) runtime.startSealedRefresh()
    const ready = Promise.all([channels.ready, refresh ? refreshModels() : Promise.resolve(), localHubReady])
    void ready.catch(() => {})
    return {
      product: PRODUCT, version: VERSION, dataDir,
      url: `${listener.secure ? 'https' : 'http'}://${host === '::1' ? '[::1]' : host}:${listener.port}`,
      managementUrl: `${listener.secure ? 'https' : 'http'}://${host === '::1' ? '[::1]' : host}:${listener.port}/${management.bootstrapFragment}`,
      // Available only to an owner holding this in-process service object.
      // HTTP clients still have exactly the existing authentication surface.
      createManagementBootstrap() {
        if (stopped) throw new Error('Standalone service is stopping')
        return `${listener.secure ? 'https' : 'http'}://${host === '::1' ? '[::1]' : host}:${listener.port}/${management.mintBootstrap()}`
      },
      port: listener.port,
      keyFile: path.join(dataDir, 'settings.json'),
      runtime, channels, get localHub() { return localHub.current ?? unavailableHub }, localHubReady, ready,
      get lan() { return lanState() },
      close() {
        if (closing !== undefined) return closing
        stopped = true
        startup.abort()
        clearTimeout(timer)
        clearInterval(registryTimer)
        const closers = []
        const start = step => {
          try { closers.push(Promise.resolve(step())) }
          catch (error) { closers.push(Promise.reject(error)) }
        }
        // Start every closer before awaiting so one failure cannot skip the rest.
        start(() => localHub.close())
        start(() => management.dispose())
        start(() => leaderboard?.dispose())
        start(() => closeRelay())
        start(() => listener.close())
        start(() => channels.close())
        start(() => eac.dispose())
        start(() => magpieModels?.close())
        start(() => nativeModels?.close())
        start(() => nativeChannelSnapshot?.close())
        start(() => magpieEngine?.close())
        start(() => optionalWorkbench?.close())
        start(() => marketStatsClient?.close?.())
        start(() => runtime.dispose())
        const nativeClosing = nativeCandidateReady === undefined
          ? Promise.resolve()
          : nativeCandidateReady.then(candidate => candidate.close()).catch(() => {})
            .then(() => nativeCandidateOptions.then(options => options.close?.())).catch(() => {})
        closers.push(Promise.resolve(nativeClosing).then(() => extensions?.dispose()))
        closers.push((async () => {
          await Promise.allSettled([relayChanges, egressChanges])
          const pending = egressRelay
          egressRelay = undefined
          await pending?.close().catch(() => {})
        })())
        closing = (async () => {
          const errors = []
          try {
            const results = await Promise.allSettled(closers)
            for (const result of results) if (result.status === 'rejected') errors.push(result.reason)
          } finally {
            errors.push(...await runCleanupSteps([
              () => releaseEacAccess?.(),
              () => releaseEacSettings?.(),
              () => stores.dispose(),
              () => releaseLock(),
            ]))
          }
          if (errors.length > 0) throw errors[0]
        })()
        return closing
      },
    }
  } catch (error) {
    stopped = true
    startup.abort()
    clearTimeout(timer)
    clearInterval(registryTimer)
    const cleanupErrors = await runCleanupSteps([
      () => management?.dispose(),
      () => leaderboard?.dispose(),
      () => localHub?.close(),
      () => localGateway?.close(),
      () => nativeModels?.close(),
      () => nativeCandidateReady?.then(candidate => candidate.close()),
      () => nativeCandidateOptions?.then(options => options.close?.()),
      () => eac?.dispose(),
      () => releaseEacAccess?.(),
      () => releaseEacSettings?.(),
      () => magpieModels?.close(),
      () => magpieEngine?.close(),
      () => optionalWorkbench?.close(),
      () => extensions?.dispose(),
      () => marketStatsClient?.close?.(),
      () => runtime?.dispose(),
      () => relayChanges,
      () => egressChanges,
      async () => {
        const pending = egressRelay
        egressRelay = undefined
        await pending?.close().catch(() => {})
      },
      () => closeRelay(),
      () => listener?.close(),
      () => channels?.close(),
      () => stores?.dispose(),
      () => releaseLock(),
    ])
    if (cleanupErrors.length > 0) {
      const reasons = cleanupErrors.map(error => String(error?.code ?? error?.message ?? error)).join('; ').slice(0, 500)
      try { logger.warn?.(`our-free-model standalone: startup cleanup reported ${cleanupErrors.length} error(s): ${reasons}`) } catch { /* keep the original startup error */ }
    }
    throw error
  }
}
