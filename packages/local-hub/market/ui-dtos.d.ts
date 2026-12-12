/** Exact B7/B9 management DTOs. All sizes are bytes; unknown is null. */
export type Gated = boolean | 'auto' | 'manual' | null
export type Facet = { id: string; count: number }
export type Facets = { tasks: Facet[]; libraries: Facet[]; licenses: Facet[]; tags: Facet[] }
export type MarketModel = {
  id: string; author: string; name: string; downloads: number | null; likes: number | null; trendingScore: number | null
  pipelineTag: string | null; library: string | null; tags: string[]; license: string; commercialOk: boolean | null
  gated: Gated; lastModified: string | null; createdAt: string | null; usedStorage: number | null
  safetensors?: { total: number | null; parameters: Record<string, number> }
}
export type Freshness = { stale: boolean; fetchedAt: string }
export type SearchResponse = Freshness & { models: MarketModel[]; nextCursor: string | null; facets: Facets }
export type DetailResponse = Freshness & { model: MarketModel & {
  revision: string; disabled: boolean; cardData: { license: string[]; language: string[]; datasets: string[]; base_model: string[] }
  readme: string; readmeTruncated: boolean
} }
export type FileKind = 'weights' | 'config' | 'readme' | 'mmproj' | 'other'
export type MarketFile = { path: string; size: number | null; sha256: string | null; type: 'file' | 'directory' | 'unknown'; isLfs: boolean; quant: string | null; kind: FileKind }
export type FilesResponse = Freshness & { id: string; revision: string; files: MarketFile[] }
export type FacetsResponse = Facets & Freshness & { scope: 'last-search-page' }
export type Selection = { id: string; fileNames?: string[]; quant?: string }
export type DownloadPlan = { id: string; revision: string; files: {
  name: string; size: number; sha256: string | null; isLfs: boolean; quant: string | null; kind: FileKind; urls: string[]; redirectHosts: string[]
}[]; totalBytes: number; warnings: string[]; license: string; commercialOk: boolean | null; gated: Gated; stale: boolean }
export type DownloadRequest = Selection & { acknowledgeLicense: true; gatedToken?: string }
export type DownloadResponse = { jobId: string }
export type MarketImport = { id: string; repo: string; revision: string; displayName: string; file: string; files: {
  name: string; size: number; sha256: string; upstreamSha256: string | null; kind: FileKind; quant: string | null
}[]; license: { code: 'unknown'; weights: string; commercialOk: boolean | null }; gated: Gated; userApproved: true; trusted: false; source: 'market';
  createdAt: string; warnings: string[]; quant: string | null; runnable: boolean }
export type ImportsResponse = { imports: MarketImport[] }
export type TokenStatus = { configured: boolean }
export type MarketJobResult = { importId: string; files: { name: string; size: number; sha256: string; upstreamSha256: string | null }[];
  totalBytes: number; warnings: string[]; trusted: false; source: 'market' }
export type MarketLlmRowExtra = { source: 'market'; trusted: false; userApproved: true; warnings: { code: string }[] }
