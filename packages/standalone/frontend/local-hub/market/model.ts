import type { DownloadPlan, Gated, MarketFile, MarketModel, Selection } from '../../../../local-hub/market/ui-dtos'

export type SearchFilters = { q: string; sort: string; task: string; library: string; format: string; license: string; gated: string; commercial: string }
export const initialFilters: SearchFilters = { q: '', sort: 'trendingScore', task: '', library: '', format: '', license: '', gated: '', commercial: '' }
export function searchPath(filters: SearchFilters, cursor = '') {
  const query = new URLSearchParams({ q: filters.q.trim().slice(0, 200), sort: filters.sort, limit: '30' })
  for (const key of ['task', 'library', 'license', 'gated'] as const) if (filters[key]) query.set(key, filters[key])
  if (filters.format) query.append('filter', filters.format)
  if (cursor) query.set('cursor', cursor)
  return `/market/search?${query}`
}
export function visibleModels(rows: MarketModel[], commercial: string) {
  return rows.slice(0, 30).filter(row => !commercial || (commercial === 'unknown' ? row.commercialOk == null : row.commercialOk === (commercial === 'yes')))
}
export const needsToken = (gated: Gated) => gated === true || gated === 'auto' || gated === 'manual'
export const keyTags = (row: MarketModel) => row.tags.filter(tag => /^(?:license:|base_model:|quant|gguf$|safetensors$|onnx$|Q[2-8]_|IQ\d|F16|BF16)/i.test(tag)).slice(0, 8)
export const totalFileBytes = (rows: MarketFile[]) => ({ known: rows.filter(row => row.type !== 'directory').reduce((total, row) => total + (row.size ?? 0), 0), unknown: rows.some(row => row.type !== 'directory' && row.size == null) })
export const ggufPlan = (plan: DownloadPlan) => plan.files.some(file => file.kind === 'weights' && /\.gguf$/i.test(file.name)) && plan.files.filter(file => file.kind === 'weights').every(file => /\.gguf$/i.test(file.name))
export function canDownloadPlan(plan: DownloadPlan | undefined, acknowledged: boolean, permitted: boolean, freeBytes?: number | null, gatedAllowed = true) {
  return Boolean(plan && permitted && acknowledged && gatedAllowed && !plan.stale && plan.files.length > 0 && plan.files.some(file => file.kind === 'weights')
    && !plan.warnings.some(code => ['PROJECTOR_SELECTION_REQUIRED', 'SELECTION_REQUIRED'].includes(code))
    && (freeBytes == null || plan.totalBytes <= freeBytes))
}
export function selection(id: string, files: string[], projector = ''): Selection {
  return { id, fileNames: [...new Set([...files, ...(projector ? [projector] : [])])].slice(0, 128) }
}
export function pinnedRepo(id: string, revision: string) {
  return `https://hf-mirror.com/${id.split('/').map(encodeURIComponent).join('/')}/tree/${encodeURIComponent(revision)}`
}
export function readmeLink(value: string, id: string, revision: string): string | null {
  try {
    // No data/javascript/file links, userinfo, nonstandard ports, or remote images.
    if (/^[\s\u0000-\u001f]*[^a-z#./]/i.test(value) || /[\u0000-\u001f\u007f\\]/.test(value)) return null
    const url = new URL(value, `${pinnedRepo(id, revision)}/`)
    return url.protocol === 'https:' && !url.username && !url.password && (!url.port || url.port === '443') ? url.href : null
  } catch { return null }
}
