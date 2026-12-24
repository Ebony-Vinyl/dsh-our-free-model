import { openHubStore } from './store.mjs'
import { createEvents } from './events.mjs'
import { createJobs } from './jobs.mjs'
import { createRegistry } from './registry.mjs'
import { createHubApi } from './api.mjs'
import { ENGINE_STATES, SCHEMA_VERSION, fail, publicJson } from './contracts.mjs'
import { createHostPorts } from './shared/host-ports.mjs'
import { createArchive } from './shared/archive.mjs'
import { createHardwareCatalogDownloadsServices } from './catalog/module.mjs'
import { createCatalogNetwork } from './shared/catalog-network.mjs'
import { createHubSecrets } from './shared/secrets.mjs'
import { createAgentMcpMount } from './mcp/mount.mjs'
import { createAgentVoicePort, createAgentVisionPort } from './shared/agent-host.mjs'

// Return a management-only diagnostic for known private-storage failures. This
// object deliberately exposes no registry, model gateway, audio or agent route.
export function pausedHubForStorageError(error) {
  // The desktop already owns service.lock. An occupied or unverifiable
  // Studio lock must keep Studio closed without blocking the management UI.
  let code
  if (error?.code === 'HELPER_MANAGER_LOCKED') {
    code = 'LH_BUSY'
  } else if (['HELPER_RECOVERY_REQUIRED', 'HELPER_STORAGE_UNSAFE', 'HELPER_FILE_BOUNDARY', 'LH_STORAGE_UNSAFE', 'SYMLINK_DENIED', 'DL_STATE_INVALID', 'EEXIST', 'ENOTDIR'].includes(error?.code)) {
    code = 'LH_STORAGE_UNSAFE'
  } else if (['HELPER_STORAGE_FAILED', 'LH_STORAGE_FAILED', 'EACCES', 'EPERM', 'EROFS', 'ENOSPC', 'EBUSY'].includes(error?.code)) {
    code = 'LH_STORAGE_FAILED'
  } else {
    return null
  }
  return Object.freeze({ code, handleRequest: createHubApi({ unavailable: code }) })
}

export async function createLocalHub({ dataDir, factories, ports = {}, createServices, serviceOptions, logger = console, clock = Date.now, store: suppliedStore, startupSignal, onStartupStage } = {}) {
  const controller = new AbortController()
  const cancelStartup = () => controller.abort()
  startupSignal?.throwIfAborted()
  onStartupStage?.('LOCAL_HUB_STORAGE')
  const store = suppliedStore ?? await openHubStore({ dataDir, signal: startupSignal })
  const events = createEvents({ clock })
  const hostSecrets = createHubSecrets({ dataDir: store.dataDir, signal: controller.signal })
  // SSE closes immediately during shutdown. Module cleanup may still publish a
  // final stopped state; discard that update once the hub signal is aborted.
  const moduleEvents = Object.freeze({ ...events, publish: (type, data) => controller.signal.aborted ? null : events.publish(type, data) })
  let jobs, registry, hostPorts, services, closing, voiceService, agentMcp, agentVoice, marketModels
  const safeLogger = Object.freeze({ warn: code => logger.warn?.(typeof code === 'string' && /^LH_[A-Z_]+$/.test(code) ? code : 'LH_OPERATION_FAILED') })
  try {
    startupSignal?.addEventListener('abort', cancelStartup, { once: true })
    startupSignal?.throwIfAborted()
    onStartupStage?.('LOCAL_HUB_INIT')
    jobs = await createJobs({ store, events, clock })
    const catalogNetwork = createCatalogNetwork({ signal: controller.signal })
    const foundation = Object.freeze({ dataDir: store.dataDir, store, jobs, events: moduleEvents, clock, signal: controller.signal, logger: safeLogger, network: ports.network ?? catalogNetwork })
    // B1 supplies this factory before feature boot. No builder import/path
    // discovery occurs here, and its private ports never become public DTOs.
    const servicesFactory = createServices ?? (factories ? null : ctx => createHardwareCatalogDownloadsServices(ctx, serviceOptions))
    services = await servicesFactory?.(foundation)
    startupSignal?.throwIfAborted()
    const verifyExecutable = async record => {
      const verifiers = [ports.verifyExecutable, services?.verifyExecutable, ...(registry?.engines().map(engine => engine.verifyExecutable?.bind(engine)) ?? []), registry?.verifyExecutable?.bind(registry)]
      for (const verify of verifiers) if (typeof verify === 'function' && await verify(record) === true) return true
      return false
    }
    hostPorts = createHostPorts({ dataDir: store.dataDir, verifyExecutable, signal: controller.signal })
    const deferredPort = port => typeof port === 'function' ? port() ?? null : port ?? null
    const catalog = ports.catalog ?? services?.catalog ?? null
    const admittedCatalog = typeof catalog?.getAdmitted === 'function'
      ? Object.freeze({ ...catalog, get: id => catalog.getAdmitted(id), async refresh(input) {
        const result = await catalog.refresh(input)
        moduleEvents.publish('catalog.updated', { sha256: result.sha256 })
        return result
      } }) : catalog
    agentVoice = createAgentVoicePort({ voice: () => voiceService, selection: ports.agentVoiceSelection, playback: ports.playback, signal: controller.signal })
    const agentVision = createAgentVisionPort({ modelId: ports.agentVisionModelId, catalog: () => admittedCatalog, client: () => registry?.module('llm')?.client })
    const ctx = Object.freeze({
      ...foundation,
      // Host-only service locator for modules in the same Local Hub. Values
      // never enter an HTTP DTO; modules use it to compose retrieval, memory,
      // code review and workflows without importing each other's internals.
      shared: new Map(),
      downloads: ports.downloads ?? services?.downloads ?? null, catalog: admittedCatalog, hardware: ports.hardware ?? services?.hardware ?? null,
      archive: ports.archive ?? createArchive({ dataDir: store.dataDir, signal: controller.signal }), network: ports.network ?? Object.freeze({ ...catalogNetwork, ...hostPorts.network }), process: ports.process ?? hostPorts.process,
      providers: ports.providers ?? null,
      get voice() { return deferredPort(ports.voice) ?? agentVoice }, get vision() { return deferredPort(ports.vision) ?? agentVision },
      get agents() { return deferredPort(ports.agents) }, get mcp() { return deferredPort(ports.mcp) ?? agentMcp ?? null },
      get marketModels() { return deferredPort(ports.marketModels) ?? marketModels ?? null },
      connectors: ports.connectors ?? null,
      secrets: ports.secrets ?? hostSecrets.secrets, withStateKey: ports.withStateKey ?? hostSecrets.withStateKey,
      modelLocations: ports.modelLocations ?? Object.freeze({ snapshot: () => ({ changeSupported: false, userSelected: false }), choose: async () => fail('LH_NOT_READY', 503) }),
      gateway: ports.gateway ?? null,
      exposeMarketModels(value) {
        if (marketModels || !value || typeof value.resolve !== 'function' || typeof value.list !== 'function' || typeof value.isApproved !== 'function') fail('LH_INVALID_MODULE')
        marketModels = value
      },
      exposeVoice(value) { if (voiceService) fail('LH_DUPLICATE_ID'); voiceService = value },
    })
    if (!ports.mcp && typeof ports.agentOrigin === 'function') agentMcp = createAgentMcpMount(ctx, { origin: ports.agentOrigin, resolvePolicy: ports.agentPolicy })
    registry = await createRegistry(ctx, { ...(factories ? { factories } : {}) })
    startupSignal?.throwIfAborted()
    ports.gateway?.bindRegistry?.(registry)
    async function status() {
      const engines = []
      for (const engine of registry.engines()) {
        try {
          const raw = await engine.status()
          if (!raw || !ENGINE_STATES.includes(raw.state)) fail('LH_INVALID_MODULE', 500)
          const state = { state: raw.state }
          for (const key of ['version', 'backend', 'errorCode']) if (typeof raw[key] === 'string') state[key] = raw[key]
          engines.push({ descriptor: engine.describe(), status: state })
        } catch (error) {
          engines.push({ descriptor: engine.describe(), status: { state: 'error', errorCode: error?.code ?? 'LH_OPERATION_FAILED' } })
        }
      }
      return publicJson({ schemaVersion: SCHEMA_VERSION, state: controller.signal.aborted ? 'closed' : 'ready', modules: await registry.snapshot(), engines, jobs: { active: jobs.active() } })
    }
    const handleRequest = createHubApi({ ctx, registry, status })
    return Object.freeze({
      ctx, registry, status, handleRequest,
      createAudioAdapter: fallback => voiceService?.createAudioAdapter(fallback) ?? fallback,
      handleAgentRequest: (req, res) => ctx.mcp?.handle?.(req, res) ?? false,
      restoreAgentBindings: () => ctx.mcp?.restorePrivateBindings?.(startupSignal),
      close() {
        closing ??= (async () => {
          controller.abort()
          // Close SSE immediately so listener.close cannot wait on idle clients.
          events.close()
          const errors = []
          for (const close of [() => jobs.close(), () => agentMcp?.close(), () => agentVoice?.close(), () => registry.close(), () => ctx.process?.close?.(), () => hostPorts.process.close(), () => ports.gateway?.close?.(), () => services?.close?.(), () => hostSecrets.close(), () => store.close()]) {
            try { await close() } catch { errors.push(true) }
          }
          if (errors.length) fail('LH_OPERATION_FAILED', 500)
        })()
        return closing
      },
    })
  } catch (error) {
    controller.abort()
    await jobs?.close().catch(() => {})
    await agentMcp?.close().catch(() => {})
    await agentVoice?.close().catch(() => {})
    await registry?.close().catch(() => {})
    await hostPorts?.process.close().catch(() => {})
    await services?.close?.().catch(() => {})
    await hostSecrets.close().catch(() => {})
    events.close()
    await store.close().catch(() => {})
    throw error
  } finally {
    startupSignal?.removeEventListener('abort', cancelStartup)
  }
}
