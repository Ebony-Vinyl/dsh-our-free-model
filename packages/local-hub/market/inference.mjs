import { fail } from '../contracts.mjs'

export const isMarketModel = id => typeof id === 'string' && /^market-[a-f0-9]{64}$/.test(id)
export function withMarketInferencePorts(base, getMarketModels) {
  async function getModel(id, options) {
    if (!isMarketModel(id)) return base.getModel(id, options)
    const row = await getMarketModels()?.resolve?.(id)
    if (!row || row.userApproved !== true || row.trusted !== false || row.source !== 'market' || !row.path || !/^[a-f0-9]{64}$/.test(row.sha256)) fail('LH_NOT_READY', 503)
    return { id, displayName: row.displayName, family: null, quant: row.quant, size: row.files?.reduce((sum, file) => sum + file.size, 0) ?? row.size,
      context: null, installed: true, modelPath: row.path, sha256: row.sha256, ...(row.mmproj ? { mmproj: row.mmproj } : {}), license: row.license,
      trusted: false, source: 'market', userApproved: true, repo: row.repo, revision: row.revision, file: row.file,
      warnings: [...new Set(['MARKET_UNTRUSTED', ...(row.warnings ?? [])])].map(code => ({ code })), verifiedCapabilities: [], evidence: { level: 'TESTED' } }
  }
  async function listModels() {
    const result = await base.listModels()
    for (const row of await getMarketModels()?.list?.() ?? []) {
      if (!isMarketModel(row.id) || !row.runnable) continue
      try { result.push(await getModel(row.id)) } catch { /* Missing/tampered/removed imports are not advertised. */ }
    }
    return result
  }
  return { getModel, listModels }
}
