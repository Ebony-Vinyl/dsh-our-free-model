import { randomBytes } from 'node:crypto'
import { attachHostLocalProvider, normalizeLocalBaseUrl } from '../../src/local-models.js'
import { assertId, assertKeys, fail, publicJson } from './contracts.mjs'

/** In-memory registration only; selected routing and credentials stay with the host. */
export function createGateway({ settings, onChanged = () => {} } = {}) {
  const owners = new Map()
  const credential = randomBytes(32).toString('base64url')
  let closed = false, registry, version = 0, cached
  const binding = {
    credential, catalog: [],
    async withConnection(modelId, fn, { signal } = {}) {
      if (closed) fail('LH_CLOSED', 503)
      const item = owners.get(modelId)
      if (!item) fail('LH_NOT_READY', 503)
      const engine = registry?.engine(item.engineId)
      if (!engine) fail('LH_NOT_READY', 503)
      const invoke = async connection => {
        const baseUrl = normalizeLocalBaseUrl(connection.baseUrl)
        if (!['127.0.0.1', '[::1]'].includes(new URL(baseUrl).hostname)) fail('LH_INVALID_INPUT')
        const headers = Object.fromEntries(new Headers(connection.headers ?? {}))
        // Authentication belongs to the engine/session, never to persisted settings.
        if (typeof headers.authorization !== 'string' || !/^Bearer \S+$/.test(headers.authorization)) fail('LH_NOT_READY', 503)
        return fn({ baseUrl, headers, modelId: item.engineModelId, secret: headers.authorization.slice(7) })
      }
      if (typeof engine.withModel === 'function') return engine.withModel(item.engineModelId, invoke, { signal })
      if ((await engine.status()).state !== 'running') fail('LH_NOT_READY', 503)
      return engine.withConnection(invoke)
    },
  }
  function getSettings() {
    const source = settings.get()
    if (cached?.source === source && cached.version === version) return cached.value
    const aggregate = { ...(source.aggregate ?? {}), providers: source.aggregate?.providers ?? {} }
    if (!closed) attachHostLocalProvider(aggregate, binding)
    const value = { ...source, aggregate }
    cached = { source, version, value }
    return value
  }
  const runtimeSettings = settings ? new Proxy(settings, {
    get(target, key) {
      if (key === 'get') return getSettings
      const value = Reflect.get(target, key, target)
      return typeof value === 'function' ? value.bind(target) : value
    },
  }) : null
  function refresh() {
    // Factories can register models before the last module has finished.
    // Do not advertise them to the live listener until engines can serve them.
    binding.catalog = registry ? [...owners].map(([modelId, item]) => ({ modelId, displayName: item.displayName, scope: 'local', kind: 'chat', capabilities: { chat: true, vision: item.vision } })) : []
    version++; cached = null
    onChanged()
  }
  return Object.freeze({
    runtimeSettings,
    bindRegistry(value) { registry = value; refresh() },
    register({ engineId, models }) {
      if (closed) fail('LH_CLOSED', 503)
      assertId(engineId)
      if (!Array.isArray(models) || models.length > 300) fail('LH_INVALID_INPUT')
      const next = new Map([...owners].filter(([, row]) => row.engineId !== engineId))
      for (const model of models) {
        assertKeys(model, ['id', 'modelId', 'displayName', 'vision'])
        const id = assertId(model.id ?? model.modelId)
        const engineModelId = assertId(model.modelId ?? id)
        if (next.has(id)) fail('LH_DUPLICATE_ID', 409)
        if (typeof model.displayName !== 'string' || model.displayName.length > 200 || ![true, false, null, undefined].includes(model.vision)) fail('LH_INVALID_INPUT')
        next.set(id, { engineId, engineModelId, displayName: model.displayName, vision: model.vision ?? null })
      }
      owners.clear()
      for (const [id, row] of next) owners.set(id, row)
      refresh()
      return { models: [...owners.keys()].map(id => `ofm_local/${id}`) }
    },
    unregister(engineId) { for (const [id, row] of owners) if (row.engineId === engineId) owners.delete(id); refresh() },
    snapshot: () => publicJson({ providerId: 'ofm_local', models: [...owners.keys()].map(id => `ofm_local/${id}`) }),
    // Media hooks intentionally do not invent another HTTP listener.
    media: Object.freeze({ speech: null, transcriptions: null, images: null }),
    close() { if (closed) return; closed = true; owners.clear(); refresh() },
  })
}
