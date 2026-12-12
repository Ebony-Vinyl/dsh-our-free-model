import { fail, LocalHubError, assertKeys } from '../contracts.mjs'
import { createHfClient, HfError, HF_TOKEN_KEY, validateToken, repoId, searchQuery } from './hf.mjs'
import { normalizeModel, normalizeDetail, normalizeFiles, facets, downloadPlan } from './normalize.mjs'
import { createMarketImports } from './imports.mjs'

function boundaryError(error) {
  if (error instanceof LocalHubError) throw error
  if (error instanceof HfError) {
    const codes = { HF_INVALID_INPUT: ['LH_INVALID_INPUT', 400], HF_NOT_FOUND: ['LH_NOT_FOUND', 404], HF_ACCESS_DENIED: ['LH_FORBIDDEN', 403], HF_RATE_LIMITED: ['LH_RATE_LIMITED', 429], HF_NOT_READY: ['LH_NOT_READY', 503], HF_CLOSED: ['LH_CLOSED', 503] }
    const [code, status] = codes[error.code] ?? ['LH_OPERATION_FAILED', 502]; fail(code, status)
  }
  fail('LH_OPERATION_FAILED', 500)
}
const wrap = fn => async input => { try { return await fn(input) } catch (error) { boundaryError(error) } }
function keys(query, allowed) { assertKeys(Object.fromEntries(query), allowed) }
function searchOptions(query) {
  keys(query, ['q', 'sort', 'filter', 'task', 'library', 'license', 'gated', 'limit', 'cursor'])
  const filters = [...query.getAll('filter'), ...['task', 'library'].map(key => query.get(key)).filter(Boolean), ...(query.has('license') ? [`license:${query.get('license')}`] : [])]
  const gated = query.get('gated')
  if (gated !== null && !['true', 'false'].includes(gated)) fail('LH_INVALID_INPUT')
  const input = { q: query.get('q') ?? '', sort: query.get('sort') ?? 'trendingScore', filters, limit: query.has('limit') ? Number(query.get('limit')) : 30,
    ...(gated !== null ? { gated: gated === 'true' } : {}), ...(query.has('cursor') ? { cursor: query.get('cursor') } : {}) }
  searchQuery(input); return input
}
export async function createMarketModule(ctx, options = {}) {
  const client = options.client ?? await createHfClient(ctx)
  let imports
  try { imports = await createMarketImports(ctx) } catch (error) { await client.close(); throw error }
  let closed = false, tokenConfigured = null, lastSearchInput = { limit: 30 }
  const shutdown = new AbortController()
  const signalFor = signal => AbortSignal.any([shutdown.signal, ...(ctx.signal ? [ctx.signal] : []), ...(signal ? [signal] : [])])
  async function detail(id, signal, token, includeReadme = false) {
    const response = await client.detail(repoId(id), { signal, ...(token !== undefined ? { token } : {}) })
    let readme = { data: '', truncated: false, stale: false }
    if (includeReadme) {
      try { readme = await client.readme(id, response.data.sha, { signal }) } catch (error) { if (error.code !== 'HF_NOT_FOUND') throw error }
    }
    return { model: normalizeDetail(response.data, { readme: readme.data, truncated: readme.truncated }), stale: response.stale || readme.stale, fetchedAt: response.fetchedAt }
  }
  async function plan(input, signal, token) {
    assertKeys(input, ['id', 'fileNames', 'quant'])
    const data = await detail(input.id, signal, token)
    const response = await client.tree(input.id, data.model.revision, { signal, ...(token !== undefined ? { token } : {}) })
    return { ...downloadPlan(data.model, normalizeFiles(response.data), input), stale: data.stale || response.stale }
  }
  const routes = [
    { method: 'GET', path: '/market/search', handle: async ({ query, signal }) => {
      const input = searchOptions(query), response = await client.search(input, { signal: signalFor(signal) })
      if (!Array.isArray(response.data) || response.data.length > 30) throw new HfError('HF_RESPONSE_INVALID')
      const models = response.data.map(normalizeModel).filter(row => input.gated === undefined || (input.gated ? row.gated === true || ['auto', 'manual'].includes(row.gated) : row.gated === false))
      lastSearchInput = input
      return { models, stale: response.stale, fetchedAt: response.fetchedAt, nextCursor: response.nextCursor, facets: facets(models) }
    } },
    { method: 'GET', path: '/market/models/:id', handle: ({ params, query, signal }) => { keys(query, []); return detail(params.id, signalFor(signal), undefined, true) } },
    { method: 'GET', path: '/market/models/:id/files', handle: async ({ params, query, signal }) => {
      keys(query, []); const activeSignal = signalFor(signal), data = await detail(params.id, activeSignal)
      const response = await client.tree(params.id, data.model.revision, { signal: activeSignal })
      return { id: params.id, revision: data.model.revision, files: normalizeFiles(response.data), stale: data.stale || response.stale, fetchedAt: response.fetchedAt }
    } },
    { method: 'GET', path: '/market/models/:id/readme', handle: async ({ params, query, signal, res }) => {
      keys(query, []); const activeSignal = signalFor(signal), data = await detail(params.id, activeSignal)
      const response = await client.readme(params.id, data.model.revision, { signal: activeSignal })
      const bytes = Buffer.from(response.data)
      res.writeHead(200, { 'content-type': 'text/markdown; charset=utf-8', 'content-length': bytes.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff',
        'content-security-policy': "default-src 'none'; sandbox", 'x-ofm-stale': String(data.stale || response.stale), 'x-ofm-truncated': String(response.truncated) })
      res.end(bytes)
    } },
    { method: 'GET', path: '/market/facets', handle: async ({ query, signal }) => {
      keys(query, [])
      const response = await client.search(lastSearchInput, { signal: signalFor(signal) })
      if (!Array.isArray(response.data) || response.data.length > 30) throw new HfError('HF_RESPONSE_INVALID')
      const models = response.data.map(normalizeModel).filter(row => lastSearchInput.gated === undefined || (lastSearchInput.gated ? row.gated === true || ['auto', 'manual'].includes(row.gated) : row.gated === false))
      return { ...facets(models), stale: response.stale, fetchedAt: response.fetchedAt, scope: 'last-search-page' }
    } },
    { method: 'POST', path: '/market/download-plan', bodyKeys: ['id', 'fileNames', 'quant'], maxBodyBytes: 16 * 1024, handle: ({ body, signal }) => plan(body, signalFor(signal)) },
    { method: 'POST', path: '/market/download', bodyKeys: ['id', 'fileNames', 'quant', 'acknowledgeLicense', 'gatedToken'], maxBodyBytes: 16 * 1024, handle: async ({ body, signal }) => {
      if (body.acknowledgeLicense !== true) fail('LH_FORBIDDEN', 403)
      if (body.fileNames === undefined && body.quant === undefined) fail('LH_INVALID_INPUT')
      if (typeof ctx.downloads?.ensureExternal !== 'function' || typeof ctx.jobs?.run !== 'function') fail('LH_NOT_READY', 503)
      let token = body.gatedToken !== undefined ? validateToken(body.gatedToken) : await ctx.secrets?.get?.(HF_TOKEN_KEY)
      const requested = { id: body.id, ...(body.fileNames !== undefined ? { fileNames: body.fileNames } : {}), ...(body.quant !== undefined ? { quant: body.quant } : {}) }
      const selected = await plan(requested, signalFor(signal), token ?? null)
      if (selected.stale) fail('LH_NOT_READY', 503)
      const job = ctx.jobs.run({ kind: 'market.download', phase: 'download' }, async job => {
        try {
          const result = await ctx.downloads.ensureExternal({ files: selected.files, ...(token ? { token } : {}) }, job)
          job.signal.throwIfAborted()
          if (selected.files.some(file => /-\d{5}-of-\d{5}\.gguf$/i.test(file.name))) {
            if (!ctx.downloads.resolveExternalLayout) fail('LH_NOT_READY', 503)
            job.update({ phase: 'layout' })
            await ctx.downloads.resolveExternalLayout(result.files.filter(file => selected.files.some(row => row.name === file.name && row.kind === 'weights')))
            job.signal.throwIfAborted()
          }
          const row = await imports.register(selected, result, { signal: job.signal })
          return { importId: row.id, files: row.files.map(file => ({ name: file.name, size: file.size, sha256: file.sha256, upstreamSha256: file.upstreamSha256 })), totalBytes: selected.totalBytes, warnings: row.warnings, trusted: false, source: 'market' }
        } catch (error) { boundaryError(error) } finally { token = null }
      })
      return { jobId: job.id }
    } },
    { method: 'GET', path: '/market/imports', handle: ({ query }) => { keys(query, []); return { imports: imports.list() } } },
    { method: 'DELETE', path: '/market/imports/:id', bodyKeys: [], maxBodyBytes: 128, handle: ({ params }) => imports.remove(params.id) },
    { method: 'POST', path: '/market/token', bodyKeys: ['token'], maxBodyBytes: 1024, handle: async ({ body }) => {
      if (!ctx.secrets?.set) fail('LH_NOT_READY', 503)
      const token = validateToken(body.token); await ctx.secrets.set(HF_TOKEN_KEY, token); client.invalidate(); tokenConfigured = true; return { configured: true }
    } },
    { method: 'DELETE', path: '/market/token', bodyKeys: [], maxBodyBytes: 128, handle: async () => {
      if (!ctx.secrets?.delete) fail('LH_NOT_READY', 503)
      await ctx.secrets.delete(HF_TOKEN_KEY); client.invalidate(); tokenConfigured = false; return { configured: false }
    } },
  ].map(route => ({ ...route, handle: wrap(route.handle) }))
  ctx.exposeMarketModels?.(imports)
  return { id: 'market', routes, engines: [], capabilities: [{ id: 'market.browse', state: 'experimental', evidence: { level: 'TESTED' } }, { id: 'market.download', state: 'experimental', evidence: { level: 'TESTED' } }],
    snapshot: () => ({ importsCount: imports.list().length, tokenConfigured, downloadSupported: typeof ctx.downloads?.ensureExternal === 'function' }),
    // Private resolver: the registry must never serialize this member.
    marketModels: imports,
    async close() { if (closed) return; closed = true; shutdown.abort(); await client.close(); await imports.close() } }
}
