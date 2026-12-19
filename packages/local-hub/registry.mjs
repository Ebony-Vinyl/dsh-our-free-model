import { assertId, fail, publicJson, validateCapability, validateEngine } from './contracts.mjs'
import { createConnectorsModule } from './connectors/index.mjs'
import { createHardwareCatalogDownloadsModule } from './catalog/module.mjs'
import { createHubLlmModule } from './shared/llm-host.mjs'
import { createMediaModule } from './media/index.mjs'
import { createVoiceModule } from './voice/index.mjs'
import { createAgentsModule } from './agents/index.mjs'
import { createRetrievalModule } from './retrieval/index.mjs'
import { createGuardModule } from './guard/index.mjs'
import { createStructuredModule } from './structured/index.mjs'
import { createNvidiaHostPorts } from './shared/nvidia-ports.mjs'
import { createWebSearchPort } from './shared/web-search.mjs'
import { createRouterModule } from './router/index.mjs'
import { createReviewModule } from './review/index.mjs'
import { createResearchModule } from './research/index.mjs'
import { createResearchFetcher } from './research/fetch.mjs'
import { createVisionManagement } from './vision/management.mjs'
import { createWorkflowsModule } from './workflows/index.mjs'
import { createMemoryModule } from './memory/index.mjs'
import { createCodeReviewModule } from './code-review/index.mjs'

// Integration owner adds reviewed static imports here as feature branches merge.
export const MODULE_FACTORIES = Object.freeze([createHardwareCatalogDownloadsModule, createHubLlmModule, createMediaModule,
  ctx => createVoiceModule(ctx, { expose: ctx.exposeVoice }), createAgentsModule, createConnectorsModule,
  ctx => createRetrievalModule(ctx, retrievalPorts(ctx)), ctx => createGuardModule(ctx, nvidiaPorts(ctx)), createStructuredModule,
  ctx => createRouterModule(ctx, nvidiaPorts(ctx)), ctx => createReviewModule(ctx, nvidiaPorts(ctx)),
  ctx => createResearchModule(ctx, researchPorts(ctx)), ctx => createVisionManagement(ctx, nvidiaPorts(ctx)),
  ctx => createMemoryModule(ctx, { embed: retrievalPorts(ctx).embed, chat: ctx.providers?.runtime?.chat }),
  createCodeReviewModule, createWorkflowsModule])

/** Research reaches arbitrary public sites found by the search port; every
 * request still passes the private-address, credential and DNS-pinning checks. */
export const RESEARCH_ALLOWED_HOSTS = undefined
const searchCache = new WeakMap()
function retrievalPorts(ctx) {
  const ports = nvidiaPorts(ctx)
  const chat = ctx.providers?.runtime?.chat ?? ctx.providers?.chat
  const embed = typeof ports.embed === 'function' ? async input => {
    const provider = ctx.providers?.nvidiaAggregate?.()?.providers?.nvidia_nim
    if (!provider || provider.enabled === false || (!provider.apiKey && !provider.baseUrl)) {
      throw new Error('EMBEDDING_UNAVAILABLE')
    }
    return ports.embed(input)
  } : undefined
  return { ...ports, ...(chat ? { chat } : {}), ...(embed ? { embed } : {}) }
}
function researchPorts(ctx) {
  const ports = nvidiaPorts(ctx)
  if (!ports.chat) return { model: null }
  if (!searchCache.has(ctx)) searchCache.set(ctx, createWebSearchPort())
  return { ...ports, search: searchCache.get(ctx), fetchPage: createResearchFetcher({ allowPublicHosts: true }),
    allowPublicHosts: true, model: ports.models?.chat ?? null }
}

/** One host-only port set per hub. The aggregate config stays behind a
 * getter, so a settings change is visible without copying credentials. */
const portCache = new WeakMap()
function nvidiaPorts(ctx) {
  if (!portCache.has(ctx)) {
    const read = ctx.providers?.nvidiaAggregate
    portCache.set(ctx, typeof read === 'function' ? createNvidiaHostPorts({ aggregate: read, signal: ctx.signal }) : {})
  }
  return portCache.get(ctx)
}
const METHODS = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'HEAD']
const CORE_PATH = /^\/(?:status|capabilities|jobs|events)(?:\/|$)|^\/engines$/
/** Vision routes carry base64 images: 4 * ceil(4MiB / 3) * 4 + 64KiB. */
export const MAX_ROUTE_BODY_BYTES = 24 * 1024 * 1024

export async function createRegistry(ctx, { factories = MODULE_FACTORIES } = {}) {
  const modules = new Map(), engines = new Map(), capabilities = new Map(), routes = new Map()
  let closed = false
  try {
    for (const factory of factories) {
      if (typeof factory !== 'function') fail('LH_INVALID_MODULE')
      const module = await factory(ctx)
      if (!module || typeof module.close !== 'function') fail('LH_INVALID_MODULE')
      // Own the instance before validation, so invalid/duplicate modules also close.
      const owned = module
      try {
        assertId(module.id)
        if (modules.has(module.id)) fail('LH_DUPLICATE_ID')
        if (!Array.isArray(module.routes) || !Array.isArray(module.engines) || !Array.isArray(module.capabilities) || typeof module.snapshot !== 'function') fail('LH_INVALID_MODULE')
        for (const engine of module.engines) {
          validateEngine(engine)
          const id = engine.describe().id
          if (engines.has(id)) fail('LH_DUPLICATE_ID')
          engines.set(id, engine)
        }
        for (const capability of module.capabilities) {
          const value = validateCapability(capability)
          if (capabilities.has(value.id)) fail('LH_DUPLICATE_ID')
          capabilities.set(value.id, value)
        }
        for (const route of module.routes) {
          if (!route || !METHODS.includes(route.method) || typeof route.handle !== 'function' || typeof route.path !== 'string'
            || !/^\/(?:[a-zA-Z0-9._-]+|:[a-zA-Z][a-zA-Z0-9]*)(?:\/(?:[a-zA-Z0-9._-]+|:[a-zA-Z][a-zA-Z0-9]*))*$/.test(route.path)
            || CORE_PATH.test(route.path) || route.path.includes('..')
            || (route.bodyKeys !== undefined && (!Array.isArray(route.bodyKeys) || route.bodyKeys.some(key => typeof key !== 'string')))
            || (route.maxBodyBytes !== undefined && (!Number.isSafeInteger(route.maxBodyBytes) || route.maxBodyBytes < 1 || route.maxBodyBytes > MAX_ROUTE_BODY_BYTES))) fail('LH_INVALID_MODULE')
          const key = `${route.method} ${route.path.replace(/:[^/]+/g, ':')}`
          const overlaps = existing => {
            if (existing.method !== route.method) return false
            const left = existing.path.split('/'), right = route.path.split('/')
            return left.length === right.length && left.every((part, index) => part === right[index] || part.startsWith(':') || right[index].startsWith(':'))
          }
          if (routes.has(key) || [...routes.values()].some(overlaps)) fail('LH_DUPLICATE_ID')
          routes.set(key, Object.freeze({ ...route, moduleId: module.id }))
        }
        modules.set(module.id, module)
      } catch (error) { await Promise.resolve().then(() => owned.close()).catch(() => {}); throw error }
    }
  } catch (error) {
    for (const module of [...modules.values()].reverse()) await Promise.resolve().then(() => module.close()).catch(() => {})
    throw error
  }
  return Object.freeze({
    moduleIds: () => [...modules.keys()],
    module: id => modules.get(id) ?? null, // Host-only adapters; never an HTTP DTO.
    engine: id => engines.get(id) ?? null,
    engines: () => [...engines.values()], // Host-only; never return directly from an HTTP route.
    routes: () => [...routes.values()],
    capabilities: ({ includeHidden = false } = {}) => [...capabilities.values()].filter(item => includeHidden || item.state !== 'hidden').map(item => structuredClone(item)),
    setCapability(value) {
      if (closed) fail('LH_CLOSED', 503)
      value = validateCapability(value)
      if (!capabilities.has(value.id)) fail('LH_NOT_FOUND', 404)
      capabilities.set(value.id, value)
      ctx.events?.publish('capability.updated', value)
      return structuredClone(value)
    },
    async snapshot() {
      const result = []
      for (const module of modules.values()) {
        try { result.push({ id: module.id, state: publicJson(await module.snapshot()) }) }
        catch (error) { result.push({ id: module.id, state: { state: 'error', errorCode: error?.code ?? 'LH_OPERATION_FAILED' } }) }
      }
      return result
    },
    async close() {
      if (closed) return
      closed = true
      const results = await Promise.allSettled([...modules.values()].reverse().map(module => Promise.resolve().then(() => module.close())))
      if (results.some(result => result.status === 'rejected')) fail('LH_OPERATION_FAILED', 500)
    },
  })
}
