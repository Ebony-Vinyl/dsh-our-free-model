import { createLlmModule } from '../inference/index.mjs'
import { fail } from '../contracts.mjs'

// B1 owns installed bytes and trust; B2 owns execution. This projection only
// adapts their field names, and never accepts a browser-supplied model path.
export function createCatalogInferencePorts(catalog) {
  async function getModel(id) {
    const installed = await catalog?.resolveInstalledModel?.(id)
    const row = await catalog?.getModel?.(id)
    if (!installed?.trusted || !row || !['llama.cpp', 'llama-cpp', 'llamacpp'].includes(installed.engineId)) fail('LH_NOT_READY', 503)
    const projector = row.mmproj ? installed.files?.find(file => file.name === row.mmproj) : null
    if (row.mmproj && !projector) fail('LH_NOT_READY', 503)
    return { id, displayName: row.displayName, family: row.family, quant: row.quant,
      size: row.files.reduce((sum, file) => sum + file.size, 0), context: row.ctxMax,
      installed: true, modelPath: installed.path, sha256: installed.sha256,
      ...(projector ? { mmproj: projector.path } : {}), license: row.license, evidence: row.evidence,
      verifiedCapabilities: row.evidence?.level === 'VERIFIED-REAL' ? row.capabilities : [] }
  }
  async function listModels() {
    const result = []
    for (const row of await catalog?.installedModels?.() ?? []) {
      if (!['llama.cpp', 'llama-cpp', 'llamacpp'].includes(row.engineId)) continue
      try { result.push(await getModel(row.modelId)) } catch { /* No stale or untrusted advertisement. */ }
    }
    return result
  }
  return { getModel, listModels }
}

export async function createHubLlmModule(ctx) {
  const ports = createCatalogInferencePorts(ctx.catalog)
  const module = createLlmModule(ctx, ports)
  let closed = false, pending = Promise.resolve()
  const refresh = () => {
    pending = pending.then(async () => {
      if (closed) return
      const models = await ports.listModels()
      if (!closed) ctx.gateway?.register?.({ engineId: module.engines[0].describe().id,
        models: models.map(row => ({ id: row.id, modelId: row.id, displayName: row.displayName,
          vision: row.verifiedCapabilities.includes('vision') ? true : row.mmproj ? null : false })) })
    }).catch(() => { ctx.logger?.warn?.('LH_NOT_READY') })
    return pending
  }
  const unsubscribe = ctx.events?.subscribe?.(event => {
    if ((event.type === 'downloads.updated' && ['verified', 'cancelled', 'failed'].includes(event.data?.state)) || event.type === 'catalog.updated') void refresh()
  })
  try { await refresh() } catch (error) { unsubscribe?.(); await module.close(); throw error }
  return { ...module, async close() {
    if (closed) return
    closed = true; unsubscribe?.(); await pending
    ctx.gateway?.unregister?.(module.engines[0].describe().id)
    await module.close()
  } }
}
