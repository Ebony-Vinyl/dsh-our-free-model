import { openHubStore } from './store.mjs'
import { createEvents } from './events.mjs'
import { createJobs } from './jobs.mjs'
import { createRegistry } from './registry.mjs'
import { createHubApi } from './api.mjs'
import { ENGINE_STATES, SCHEMA_VERSION, fail, publicJson } from './contracts.mjs'
import { createHostPorts } from './shared/host-ports.mjs'
import { createArchive } from './shared/archive.mjs'

export async function createLocalHub({ dataDir, factories, ports = {}, logger = console, clock = Date.now, store: suppliedStore } = {}) {
  const controller = new AbortController()
  const store = suppliedStore ?? await openHubStore({ dataDir })
  const events = createEvents({ clock })
  const hostPorts = createHostPorts({ dataDir: store.dataDir, verifyExecutable: ports.verifyExecutable, signal: controller.signal })
  let jobs, registry, closing
  const safeLogger = Object.freeze({ warn: code => logger.warn?.(typeof code === 'string' && /^LH_[A-Z_]+$/.test(code) ? code : 'LH_OPERATION_FAILED') })
  try {
    jobs = await createJobs({ store, events, clock })
    const ctx = Object.freeze({
      dataDir: store.dataDir, store, jobs, events, clock, signal: controller.signal, logger: safeLogger,
      downloads: ports.downloads ?? null, catalog: ports.catalog ?? null, hardware: ports.hardware ?? null,
      archive: ports.archive ?? createArchive({ dataDir: store.dataDir }), network: ports.network ?? hostPorts.network, process: ports.process ?? hostPorts.process,
      providers: ports.providers ?? null, voice: ports.voice ?? null, mcp: ports.mcp ?? null, gateway: ports.gateway ?? null,
    })
    registry = await createRegistry(ctx, { ...(factories ? { factories } : {}) })
    ports.gateway?.bindRegistry?.(registry)
    async function status() {
      const engines = []
      for (const engine of registry.engines()) {
        const raw = await engine.status()
        if (!raw || !ENGINE_STATES.includes(raw.state)) fail('LH_INVALID_MODULE', 500)
        const state = { state: raw.state }
        for (const key of ['version', 'backend', 'errorCode']) if (typeof raw[key] === 'string') state[key] = raw[key]
        engines.push({ descriptor: engine.describe(), status: state })
      }
      return publicJson({ schemaVersion: SCHEMA_VERSION, state: controller.signal.aborted ? 'closed' : 'ready', modules: await registry.snapshot(), engines, jobs: { active: jobs.active() } })
    }
    const handleRequest = createHubApi({ ctx, registry, status })
    return Object.freeze({
      ctx, registry, status, handleRequest,
      close() {
        closing ??= (async () => {
          controller.abort()
          // Close SSE immediately so listener.close cannot wait on idle clients.
          events.close()
          const errors = []
          for (const close of [() => jobs.close(), () => registry.close(), () => ctx.process?.close?.(), () => hostPorts.process.close(), () => ports.gateway?.close?.(), () => store.close()]) {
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
    await registry?.close().catch(() => {})
    await hostPorts.process.close().catch(() => {})
    events.close()
    await store.close().catch(() => {})
    throw error
  }
}
