import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createWorkbench } from '../../standalone/workbench.mjs'
import { createWorkbenchLibrary, resolveWorkbenchDataDir } from '../../standalone/library.mjs'
import { createAgentSessionGraph } from '../../standalone/agent-sessions.mjs'
import { serveCandidateRpc, isCandidatePageResource } from '../../../src/plugin-platform/dist/host.mjs'
import { rejectionFor } from '../../../src/trust.js'
import { createProductLocalHub } from './product.mjs'
import { API_PREFIX as HUB_PREFIX } from '../api.mjs'

const STUDIO_PREFIX = '/api/our-free-model/studio'
const BODY_LIMIT = 8 * 1024 * 1024
const webRoot = fileURLToPath(new URL('../../standalone/web/', import.meta.url))
const securityHeaders = Object.freeze({
  'cache-control': 'no-store',
  'x-content-type-options': 'nosniff',
  'referrer-policy': 'no-referrer',
})
const studioCsp = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; frame-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'"

function json(res, status, value) {
  if (res.headersSent || res.destroyed) return
  const body = JSON.stringify(value)
  res.writeHead(status, { ...securityHeaders, 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) })
  res.end(body)
}

async function readJson(req, limit = BODY_LIMIT) {
  if (!/^application\/json(?:\s*;|$)/i.test(req.headers['content-type'] ?? '')) {
    throw Object.assign(new Error('A JSON request body is required'), { statusCode: 415 })
  }
  const declared = req.headers['content-length']
  if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > limit)) {
    req.resume?.()
    throw Object.assign(new Error('The request body is too large'), { statusCode: 413 })
  }
  let size = 0
  const chunks = []
  for await (const chunk of req) {
    size += chunk.length
    if (size > limit) {
      req.resume?.()
      throw Object.assign(new Error('The request body is too large'), { statusCode: 413 })
    }
    chunks.push(chunk)
  }
  try {
    const body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks, size)))
    if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error()
    return body
  } catch {
    throw Object.assign(new Error('The request body must be a JSON object'), { statusCode: 400 })
  }
}

function sendError(res, error) {
  const status = Number(error?.statusCode)
  const code = typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]{1,60}$/.test(error.code) ? error.code : 'STUDIO_OPERATION_FAILED'
  const statusCode = Number.isInteger(status) && status >= 400 && status <= 599 ? status : 500
  const message = statusCode < 500 ? String(error?.en ?? error?.message ?? code).slice(0, 300) : 'Local Studio request failed'
  json(res, statusCode, { error: { code, message } })
}

function studioAdmission(req, connection, onRejection, peer) {
  const rejection = rejectionFor(req, connection, onRejection, peer)
  if (rejection !== undefined || peer !== undefined) return rejection
  // Older kernels can authenticate via the connection service. A structural
  // loopback check alone cannot establish an owner for management operations.
  try {
    if (typeof connection?.admit === 'function' || typeof connection?.requestRejection === 'function') return undefined
    return 401
  } catch { return 503 }
}

function loadAssets(directory) {
  try {
    const page = fs.readFileSync(path.join(directory, 'studio.html'))
    const manifest = JSON.parse(fs.readFileSync(path.join(directory, 'assets.json'), 'utf8'))
    if (!Array.isArray(manifest) || manifest.some(name => typeof name !== 'string' || !/^[\w-]+\.(?:js|css)$/.test(name))) return null
    const assets = new Map()
    for (const name of manifest) {
      const bytes = fs.readFileSync(path.join(directory, name))
      assets.set(name, { bytes, type: name.endsWith('.css') ? 'text/css; charset=utf-8' : 'text/javascript; charset=utf-8' })
    }
    return { page, assets }
  } catch {
    return null
  }
}

export function createPluginStudio({
  dataDir, logger = console, settings, runtime, eac, eacAccess,
  gateway, localHubOptions, nativeCandidate, eacAuth, testModel, onReady, assetsDirectory = webRoot,
  getForward, forwardKey, getAgentOrigin, version, usageStats, workbenchOptions = {},
}) {
  if (dataDir) dataDir = resolveWorkbenchDataDir(dataDir)
  let assets
  const staticAssets = () => {
    if (assets === undefined) assets = loadAssets(assetsDirectory)
    return assets
  }
  const workbench = runtime ? createWorkbench({
    ...workbenchOptions,
    dataDir,
    info: () => ({ enabled: settings.get().enabled !== false && Boolean(getForward()), baseUrl: getForward()?.url ?? 'http://127.0.0.1:0' }),
    key: forwardKey,
    modelRows: () => runtime.publicModelRows(),
  }) : null
  const agentSessions = dataDir ? createAgentSessionGraph({ dataDir, ...(workbench ? { workbench } : {}) }) : undefined
  const library = workbench ? createWorkbenchLibrary({ dataDir, workbench }) : null
  workbench?.setLibrary(library)
  let closed = false
  let closing
  const hub = createProductLocalHub({
    dataDir, logger, settings, eac, eacAccess, gateway, localHubOptions, runtime,
    candidateReady: nativeCandidate, onReady,
    workbench: () => workbench,
    library: () => library,
    agentOrigin: getAgentOrigin,
  })
  const ready = hub.start()
  let nativeReason = nativeCandidate ? 'NATIVE_CANDIDATE_STARTING' : 'NATIVE_CANDIDATE_NOT_ENABLED'
  if (nativeCandidate) {
    void Promise.resolve(nativeCandidate).then(candidate => {
      nativeReason = typeof candidate?.dispatch === 'function' ? null : 'NATIVE_CANDIDATE_UNAVAILABLE'
    }, () => { nativeReason = 'NATIVE_CANDIDATE_UNAVAILABLE' })
  }

  function health() {
    const hubReadyNow = Boolean(hub.current) && !closed
    const forward = getForward()
    const capabilities = {
      localHub: hubReadyNow,
      pages: staticAssets() !== null,
      eac: typeof eacAuth?.status === 'function',
      native: nativeReason === null,
      library: library !== null,
      ownerSession: true,
      apiKeys: false,
      mcp: hubReadyNow && typeof getAgentOrigin === 'function' && Boolean(getAgentOrigin()),
    }
    const reasons = {}
    if (!capabilities.localHub) reasons.localHub = closed ? 'LH_CLOSED' : 'LH_NOT_READY'
    if (!capabilities.pages) reasons.pages = 'STUDIO_ASSETS_UNAVAILABLE'
    if (!capabilities.eac) reasons.eac = 'EAC_UNAVAILABLE'
    if (!capabilities.native) reasons.native = nativeReason
    if (!capabilities.library) reasons.library = 'LIBRARY_UNAVAILABLE'
    if (!capabilities.mcp) reasons.mcp = closed ? 'LH_CLOSED' : forward ? 'MCP_NOT_READY' : 'FORWARD_DISABLED'
    return {
      ok: true,
      version,
      capabilities,
      reasons,
      forward: { running: Boolean(forward), port: forward?.port ?? 0 },
    }
  }

  async function handle(req, res, peer, connection, onRejection) {
    let url
    try { url = new URL(req.url ?? '/', 'http://127.0.0.1') } catch { json(res, 400, { error: 'invalid request URL' }); return }
    const markerAt = url.pathname.indexOf(STUDIO_PREFIX)
    if (markerAt < 0) return false
    const pathname = url.pathname.slice(markerAt)
    if (pathname !== STUDIO_PREFIX && !pathname.startsWith(`${STUDIO_PREFIX}/`)) return false
    const method = String(req.method ?? 'GET').toUpperCase()
    const routePath = pathname.slice(STUDIO_PREFIX.length) || '/'
    const nativePageAsset = ['GET', 'HEAD'].includes(method) && routePath.startsWith('/api/native/')
      && isCandidatePageResource(routePath.slice('/api/native/'.length))
    if (closed) { json(res, 503, { error: { code: 'LH_CLOSED', message: 'Local Studio is stopping' } }); return true }

    const rejection = studioAdmission(req, connection, onRejection, peer)
    if (rejection !== undefined && (!nativePageAsset || peer !== undefined)) {
      json(res, rejection, { error: { code: rejection === 401 ? 'unauthorized' : rejection === 503 ? 'admission unavailable' : 'forbidden' } })
      return true
    }

    if (routePath === '/' && ['GET', 'HEAD'].includes(method)) {
      if (!staticAssets()) { json(res, 503, { error: { code: 'STUDIO_ASSETS_UNAVAILABLE' } }); return true }
      if (pathname === STUDIO_PREFIX) {
        res.writeHead(302, { ...securityHeaders, location: `studio/${url.search}` })
        res.end()
        return true
      }
      res.writeHead(200, {
        ...securityHeaders,
        'content-type': 'text/html; charset=utf-8',
        'content-length': assets.page.length,
        'content-security-policy': studioCsp,
        'x-frame-options': 'SAMEORIGIN',
      })
      res.end(method === 'HEAD' ? undefined : assets.page)
      return true
    }

    const assetMatch = /^\/assets\/([\w-]+\.(?:js|css))$/.exec(routePath)
    if (assetMatch && ['GET', 'HEAD'].includes(method)) {
      const asset = staticAssets()?.assets.get(assetMatch[1])
      if (!asset) { json(res, 404, { error: { code: 'STUDIO_ASSET_NOT_FOUND' } }); return true }
      res.writeHead(200, { ...securityHeaders, 'content-type': asset.type, 'content-length': asset.bytes.length, 'content-security-policy': studioCsp })
      res.end(method === 'HEAD' ? undefined : asset.bytes)
      return true
    }

    try {
      if (routePath === '/api/health' && method === 'GET') {
        return json(res, 200, health())
      }
      if (routePath === '/api/info' && method === 'GET') return json(res, 200, {
        product: 'our-free-model', ...health(),
      })
      if (routePath === '/api/summary' && method === 'GET') {
        // Match the same public model list the workbench validates on save.
        const catalog = (runtime?.publicModelRows() ?? []).map(({ id, name }) => ({ id, name: name ?? id, routable: true }))
        return json(res, 200, { catalog })
      }
      if (routePath === '/api/stats' && method === 'GET') {
        if (!usageStats) return json(res, 503, { error: { code: 'STATS_UNAVAILABLE' } })
        return json(res, 200, usageStats())
      }
      if (routePath === '/api/eac/status' && method === 'GET') {
        if (typeof eacAuth?.status !== 'function') return json(res, 503, { error: { code: 'EAC_UNAVAILABLE' } })
        const { available, authorized, starred, repo } = await eacAuth.status() ?? {}
        return json(res, 200, { available, authorized, starred, repo })
      }
      if ((routePath === '/api/models/test' || routePath === '/api/bench') && method === 'POST') {
        const body = await readJson(req, 64 * 1024)
        if (settings.get().enabled === false || typeof testModel !== 'function') return json(res, 503, { error: { code: 'MODEL_TEST_UNAVAILABLE' } })
        if (typeof body.model !== 'string' || body.model.length > 300
          || body.effort !== undefined && (typeof body.effort !== 'string' || body.effort.length > 100)) {
          return json(res, 400, { error: { code: 'INVALID_MODEL_TEST' } })
        }
        const controller = new AbortController()
        const abort = () => controller.abort()
        req.once?.('aborted', abort); res.once?.('close', abort)
        try {
          const result = await testModel(body.model, body.effort || undefined, { signal: controller.signal })
          if (!controller.signal.aborted) return json(res, 200, result)
          return true
        } finally { req.removeListener?.('aborted', abort); res.removeListener?.('close', abort) }
      }
      if (routePath === '/api/workbench' && method === 'GET') {
        if (!workbench) return json(res, 503, { error: { code: 'WORKBENCH_UNAVAILABLE' } })
        return json(res, 200, { clients: workbench.clients() })
      }
      if (routePath === '/api/workbench/agent-graph' && method === 'GET') {
        if (!agentSessions) return json(res, 503, { error: { code: 'AGENT_SESSIONS_UNAVAILABLE' } })
        const search = new URL(req.url ?? '/', 'http://localhost').searchParams
        const options = { ...(search.get('project') ? { project: search.get('project') } : {}) }
        if (search.get('summary') === '1') return json(res, 200, agentSessions.summary(options))
        return json(res, 200, agentSessions.graph(options))
      }
      if (routePath.startsWith('/api/workbench/clients/') && method === 'POST') {
        if (!workbench) return json(res, 503, { error: { code: 'WORKBENCH_UNAVAILABLE' } })
        const body = await readJson(req)
        const action = routePath.slice('/api/workbench/clients/'.length)
        if (action === 'save') return json(res, 200, workbench.save(body))
        if (action === 'launch') return json(res, 200, await workbench.launch(body))
        if (action === 'stop') return json(res, 200, await workbench.stop(body))
        return json(res, 404, { error: { code: 'WORKBENCH_ACTION_NOT_FOUND' } })
      }
      if (routePath === '/api/library' && method === 'GET') {
        if (!library) return json(res, 503, { error: { code: 'LIBRARY_UNAVAILABLE' } })
        return json(res, 200, library.list())
      }
      if (routePath.startsWith('/api/library/') && method === 'POST') {
        if (!library) return json(res, 503, { error: { code: 'LIBRARY_UNAVAILABLE' } })
        const action = routePath.slice('/api/library/'.length)
        const actions = {
          'profiles/save': 'saveProfile', 'profiles/preview': 'previewProfile', 'profiles/apply': 'applyProfile', 'profiles/remove': 'removeProfile',
          'resources/save': 'saveResource', 'resources/remove': 'removeResource',
        }
        if (!Object.hasOwn(actions, action)) return json(res, 404, { error: { code: 'LIBRARY_ACTION_NOT_FOUND' } })
        return json(res, 200, library[actions[action]](await readJson(req, 1024 * 1024 + 8192)))
      }
      if (routePath.startsWith('/api/native/')) {
        const action = routePath.slice('/api/native/'.length)
        return serveCandidateRpc(nativeCandidate, req, res, action)
      }
      if (routePath === '/api/local-hub' || routePath.startsWith('/api/local-hub/')) {
        const internalPath = `${HUB_PREFIX}${routePath.slice('/api/local-hub'.length)}`
        await hub.handleRequest(req, res, { pathname: internalPath, authenticated: true, privileged: true })
        return true
      }
      return json(res, 404, { error: { code: 'STUDIO_ROUTE_NOT_FOUND' } })
    } catch (error) {
      if (!res.headersSent && !res.destroyed) sendError(res, error)
      return true
    }
  }

  return Object.freeze({
    handle,
    ready,
    restoreAgentBindings: hub.restoreAgentBindings,
    handleAgentRequest: hub.handleAgentRequest,
    close() {
      if (closing) return closing
      closed = true
      closing = hub.close().finally(() => workbench?.dispose())
      return closing
    },
  })
}
