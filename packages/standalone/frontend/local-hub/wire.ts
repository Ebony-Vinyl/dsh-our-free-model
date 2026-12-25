// Public read models published by B1 ed45dfab. These are frontend type views;
// validation, fit estimates, trust and persistence remain backend authorities.
import type { Evidence, ModelEntry } from './types'
export type FitDto = { fits: boolean; tier: string; estimated: { vram: number; ram: number; disk: number }; reasons: string[] }
export type FileDto = { name: string; size: number; sha256: string }
export type CatalogBase = { id: string; displayName: string; family: string; version: string; experimental: boolean; evidence: Evidence;
  license: ModelEntry['license'] & { noticesUrl: string }; capabilities: string[]; platforms: string[]; backends: string[]; files: FileDto[]; trusted: boolean }
export type CatalogModel = CatalogBase & { kind: string; params: number; activeParams: number | null; auxiliaryParams: { name: string; params: number }[];
  quant: string; ctxMax: number | null; minVramGB: number | null; minRamGB: number | null; mmproj: string | null; tiers: string[]; fit: FitDto }
export type CatalogEngine = CatalogBase & { arch: string; release: string | null; executableTrustReady: boolean }
export type CatalogDto = { schemaVersion: 1; generatedAt: string; trust: { source: string; verified: boolean; sha256: string }; models: CatalogModel[]; engines: CatalogEngine[] }
export type DownloadDto = { id: string; entryId: string; name: string; sha256: string; size: number; state: 'queued' | 'running' | 'paused' | 'cancelled' | 'failed' | 'verified';
  progress: { done: number; total: number; unit: 'bytes' }; errorCode: string | null; updatedAt: string }
export type InstalledDto = { models: { id: string; modelId: string; displayName: string; engineId: string | null; quant: string; files: FileDto[]; license: ModelEntry['license'];
  capabilities: string[]; fit: FitDto; trusted: boolean; experimental: boolean; state: 'downloaded-verified'; inferenceState: 'not-verified' }[];
  artifacts: { sha256: string; size: number; entryIds: string[]; verifiedAt: string; state: 'downloaded-verified' }[] }
export type LocationDto = { location: { id: 'model-root'; label: string; userSelected: boolean; availableBytes: number | null; totalBytes: number | null; warningCodes: string[]; changeSupported: boolean } }
export type HardwareDto = { schemaVersion: 1; timestamp: string; os: string; arch: string;
  cpu: { model: string | null; logicalCores: number | null; physicalCores: number | null }; ram: { physicalBytes: number | null; availableBytes: number | null };
  devices: { id: string; name: string | null; unified: boolean | null; dedicatedBytes: number | null; sharedBytes: number | null; freeBytes: number | null; backendCandidates: string[] }[];
  volumes: { id: string; totalBytes: number | null; availableBytes: number | null; freeBytes: number | null }[];
  modelVolume: { id: string; totalBytes: number | null; availableBytes: number | null; freeBytes: number | null } | null; warnings: string[]; tiers: string[] }
