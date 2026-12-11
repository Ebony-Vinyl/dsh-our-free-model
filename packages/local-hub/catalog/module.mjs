import path from 'node:path'
import { fail, LocalHubError } from '../contracts.mjs'
import { createHardwareService } from '../hardware/index.mjs'
import { createCatalogService } from './index.mjs'
import { createExecutableTrustVerifier } from './executable-trust.mjs'
import { calculateFit } from './fit.mjs'
import { createDownloadService } from '../downloads/index.mjs'

/** B0 calls once before constructing the frozen registry context. No external I/O. */
export async function createHardwareCatalogDownloadsServices(ctx, options = {}) {
  const modelRoot = options.modelRoot ?? path.join(ctx.dataDir, 'models')
  const hardware = createHardwareService({ modelRoot, clock: ctx.clock, ...options.hardware })
  const catalog = await createCatalogService({ dataDir: ctx.dataDir, clock: ctx.clock, network: ctx.network, ...options.catalog })
  let downloads
  try {
    downloads = await createDownloadService({ dataDir: ctx.dataDir, modelRoot, catalog, network: ctx.network, events: ctx.events,
      signal: ctx.signal, clock: ctx.clock, ...options.downloads })
  } catch (error) { await catalog.close(); throw error }
  catalog.bindInstalledDownloads(downloads)
  const verifyExecutable = createExecutableTrustVerifier({ dataDir: ctx.dataDir, catalog })
  let closing
  return Object.freeze({ hardware, catalog, downloads, verifyExecutable,
    close() { closing ??= (async () => { try { await downloads.close() } finally { await catalog.close() } })(); return closing },
  })
}
const boundaryError = error => {
  if (error instanceof LocalHubError) return error
  const code = error?.code
  if (['DL_INVALID_INPUT', 'DL_STATE_INVALID'].includes(code)) return new LocalHubError('LH_INVALID_INPUT', 400)
  if (code === 'DL_NOT_FOUND' || code === 'DL_ENTRY_NOT_FOUND') return new LocalHubError('LH_NOT_FOUND', 404)
  if (['DL_BUSY', 'DL_ALREADY_VERIFIED', 'DL_IN_USE_OR_UNKNOWN'].includes(code)) return new LocalHubError('LH_BUSY', 409)
  if (['DL_CATALOG_UNTRUSTED', 'DL_NETWORK_UNAVAILABLE'].includes(code)) return new LocalHubError('LH_NOT_READY', 503)
  if (['DL_DISK_FULL', 'DL_DISK_SPACE', 'DL_QUOTA', 'DL_FILESYSTEM_LIMIT'].includes(code)) return new LocalHubError('LH_STORAGE_FAILED', 507)
  return new LocalHubError('LH_OPERATION_FAILED', 500)
}
const guarded = handler => async request => { try { return await handler(request) } catch (error) { throw boundaryError(error) } }
const publicFiles = files => files.map(file => ({ name: file.name, size: file.size, sha256: file.sha256 }))

/** Explicit B0 registry factory. Host authentication fences every returned route. */
export async function createHardwareCatalogDownloadsModule(ctx) {
  if (!ctx.hardware || !ctx.catalog || !ctx.downloads || !ctx.jobs) fail('LH_NOT_READY', 503)
  const { hardware, catalog, downloads } = ctx
  let closed = false
  async function job(kind, run) {
    const queued = await ctx.jobs.run({ kind }, async context => {
      try { return await run(context) } catch (error) { throw boundaryError(error) }
    })
    return { jobId: queued.id }
  }
  async function catalogSnapshot() {
    const document = await catalog.snapshot(), machine = await hardware.snapshot()
    const rows = [...document.models, ...document.engines, ...(document.registered ?? [])]
    const models = [], engines = []
    for (const entry of rows) {
      const base = { id: entry.id, displayName: entry.displayName, family: entry.family, version: entry.version,
        experimental: entry.experimental, evidence: entry.evidence ?? { level: 'SOURCE' }, license: structuredClone(entry.license),
        capabilities: [...entry.capabilities], platforms: [...entry.platforms], backends: [...entry.backends],
        files: publicFiles(entry.files), trusted: await catalog.isTrusted(entry.id) }
      if (entry.kind === 'model') models.push({ ...base, kind: entry.modelKind, params: entry.params, activeParams: entry.activeParams ?? null,
        auxiliaryParams: entry.auxiliaryParams ?? [], quant: entry.quant, ctxMax: entry.ctxMax, minVramGB: entry.minVramGB, minRamGB: entry.minRamGB,
        mmproj: entry.mmproj ?? null, tiers: [...entry.tiers], fit: calculateFit(entry, machine) })
      else engines.push({ ...base, arch: entry.arch, release: entry.release ?? null, executableTrustReady: Boolean(entry.executables?.length && entry.executables.every(file => file.reviewed === true)) })
    }
    return { schemaVersion: 1, generatedAt: document.generatedAt, trust: document.trust, models, engines }
  }
  const route = (method, suffix, handle, bodyKeys) => ({ method, path: suffix, ...(method === 'POST' ? { bodyKeys: bodyKeys ?? [] } : {}), handle: guarded(handle) })
  return {
    id: 'hardware-catalog-downloads', engines: [],
    capabilities: ['hardware', 'catalog', 'downloads'].map(id => ({ id: `local-hub/${id}`, state: 'experimental', evidence: { level: 'TESTED' } })),
    routes: [
      route('GET', '/hardware', async () => ({ hardware: await hardware.snapshot() })),
      route('POST', '/hardware/refresh', async () => job('hardware/refresh', async context => {
        context.update({ phase: 'probe' }); const snapshot = await hardware.snapshot({ refresh: true }); context.signal.throwIfAborted()
        return { refreshedAt: snapshot.timestamp }
      })),
      route('GET', '/catalog', catalogSnapshot),
      route('POST', '/catalog/refresh', async () => job('catalog/refresh', context => catalog.refresh({ signal: context.signal }))),
      route('GET', '/downloads', async () => ({ downloads: await downloads.list() })),
      route('POST', '/downloads/start', async ({ body }) => job('downloads/start', async context => {
        const result = await downloads.ensure({ entryId: body.entryId, ...(body.fileNames === undefined ? {} : { fileNames: body.fileNames }) }, context)
        return { files: result.files.map(file => ({ sha256: file.sha256, size: file.size })), state: 'downloaded-verified' }
      }), ['entryId', 'fileNames']),
      route('POST', '/downloads/pause', async ({ body }) => job('downloads/pause', () => downloads.pause(body.id)), ['id']),
      route('POST', '/downloads/resume', async ({ body }) => job('downloads/resume', async context => {
        const result = await downloads.resume(body.id, context)
        return { files: result.files.map(file => ({ sha256: file.sha256, size: file.size })), state: 'downloaded-verified' }
      }), ['id']),
      route('POST', '/downloads/cancel', async ({ body }) => job('downloads/cancel', () => downloads.cancel(body.id)), ['id']),
      route('POST', '/downloads/remove', async ({ body }) => job('downloads/remove', () => downloads.remove(body.id, { installed: body.installed === true })), ['id', 'installed']),
      route('GET', '/models', async () => ({ models: await downloads.installed() })),
    ],
    async snapshot() { return { state: closed ? 'closed' : 'ready', hardware: 'on-demand', catalog: 'explicit-refresh', downloads: (await downloads.list()).length } },
    async close() { if (closed) return; closed = true; try { await downloads.close() } finally { await catalog.close() } },
  }
}
