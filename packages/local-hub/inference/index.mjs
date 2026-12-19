import { createLlamaCppEngine } from '../engines/llm/llamacpp.mjs'
import { createInferenceRouter } from './router.mjs'
import { createLocalProviderClient } from './provider.mjs'
import { createOllamaFacade } from './ollama.mjs'
import { createManagementChatRoute } from './management-chat.mjs'
import { createBenchmarkRoutes } from '../bench/management.mjs'
import { LocalHubError, assertId } from '../contracts.mjs'
import { withMarketInferencePorts } from '../market/inference.mjs'

/** Explicit factory for B0 registry. Resolvers return host-private chosen paths;
 * their public projection never contains those paths, argv or session tokens. */
export function createLlmModule(ctx, options = {}) {
  const engine = options.engine ?? createLlamaCppEngine(ctx, options.engineOptions)
  const baseGetModel = options.getModel ?? (async (id, opts) => {
    if (!ctx.catalog?.resolveInstalledModel) throw new LocalHubError('LH_NOT_READY', 503)
    return ctx.catalog.resolveInstalledModel(id, opts)
  })
  const baseListModels = options.listModels ?? (async () => ctx.catalog?.installedModels ? ctx.catalog.installedModels() : [])
  const { getModel, listModels } = withMarketInferencePorts({ getModel: baseGetModel, listModels: baseListModels }, () => ctx.marketModels)
  const router = options.router ?? createInferenceRouter(ctx, { engine, getModel, ...options.routerOptions })
  engine.withModel = router.withModel
  const client = createLocalProviderClient(ctx, router)
  const ollama = createOllamaFacade({ router, client, listModels, getModel })
  const capabilities = ['llm.chat', 'llm.vision', 'llm.tuning', 'llm.benchmark'].map(id => ({ id, state: 'experimental', engineId: 'llamacpp', evidence: { level: 'TESTED' } }))
  const job = (kind, phase, action) => { if (!ctx.jobs?.run) throw new LocalHubError('LH_NOT_READY', 503); return ctx.jobs.run({ kind, phase }, action) }
  async function models() {
    const loaded = router.snapshot().modelId
    return (await listModels()).map(m => ({ id: m.id, displayName: m.displayName ?? m.id, family: m.family ?? null, quant: m.quant ?? null,
      size: m.size ?? null, context: m.context ?? null, installed: m.installed === true, loaded: loaded === m.id,
      vision: m.verifiedCapabilities?.includes('vision') ? true : m.mmproj ? null : false,
      source: m.source ?? 'catalog', trusted: m.source === 'market' ? false : m.trusted ?? true, userApproved: m.source === 'market' && m.userApproved === true,
      warnings: structuredClone(m.warnings ?? []),
      evidence: m.evidence ?? { level: 'TESTED' }, state: 'experimental', license: m.license ?? { code: 'MIT', weights: 'unknown', commercialOk: null } }))
  }
  const routes = [
    createManagementChatRoute(ctx, client),
    ...createBenchmarkRoutes(ctx, { engine, router, getModel, ...options.benchmarkOptions }),
    { method: 'GET', path: '/llm/models', handle: async () => ({ models: await models() }) },
    { method: 'GET', path: '/llm/runtime', handle: () => ({ engine: engine.status(), inference: router.snapshot() }) },
    { method: 'GET', path: '/llm/metrics', handle: () => engine.metrics() },
    { method: 'GET', path: '/llm/slots', handle: async () => ({ slots: await engine.slots() }) },
    { method: 'GET', path: '/llm/logs', handle: ({ query }) => engine.logTail(query?.get?.('cursor') ?? undefined) },
    { method: 'POST', path: '/llm/install', bodyKeys: ['version', 'backend', 'os', 'arch'], handle: ({ body }) => job('llm.install', 'resolving', j => engine.install(body, j)) },
    { method: 'POST', path: '/llm/verify', bodyKeys: [], handle: () => job('llm.verify', 'hashing', j => engine.verify(j)) },
    { method: 'POST', path: '/llm/start', bodyKeys: ['modelId'], handle: ({ body }) => router.startJob(assertId(body.modelId)) },
    { method: 'POST', path: '/llm/stop', bodyKeys: ['modelId'], handle: ({ body }) => router.stopJob(body.modelId ? assertId(body.modelId) : undefined) },
  ]
  return { id: 'llm', routes, engines: [engine], capabilities, snapshot: async () => ({ engine: engine.status(), inference: router.snapshot(), models: await models() }), close: router.close,
    // Host-only handles: never serialize these values to management.
    router, client, ollama, modelRows: models }
}
