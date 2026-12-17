/** Public B7 DTOs. Host-private file paths/connections are intentionally absent. */
export type EvidenceLevel = 'SOURCE' | 'BUILT' | 'TESTED' | 'INTEGRATED' | 'VERIFIED-REAL'
export interface Evidence { level: EvidenceLevel; ref?: string; at?: string }
export interface LicenseDto { code: string; weights: string; commercialOk: boolean | null; noticesUrl: string; weightsLicenseUrl?: string; weightsLicenseSha256?: string }
export interface FileDto { name: string; size: number; sha256: string }
export type FitReason = 'UNIFIED_MEMORY_SINGLE_BUDGET' | 'MOE_EXPERT_OFFLOAD_UNCALIBRATED' | 'GPU_FULL_OFFLOAD_DOES_NOT_FIT_CPU_ESTIMATE_USED'
  | 'MEMORY_ESTIMATE_UNCALIBRATED_4K_ONE_SLOT' | 'ENGINE_LOAD_CHECK_REQUIRED' | 'CONTEXT_EXCEEDS_MODEL_LIMIT' | 'RAM_AVAILABLE_UNKNOWN'
  | 'INSUFFICIENT_AVAILABLE_RAM' | 'BELOW_CATALOG_RAM_PROFILE' | 'DISK_AVAILABLE_UNKNOWN' | 'INSUFFICIENT_DISK_HEADROOM' | 'INSUFFICIENT_VRAM'
export interface FitDto { fits: boolean; tier: 'cpu' | 'gpu' | 'unified' | 'multi-gpu' | 'moe-offload'; estimated: { vram: number; ram: number; disk: number }; reasons: FitReason[] }
export interface CatalogBaseDto {
  id: string; displayName: string; family: string; version: string; experimental: boolean; evidence: Evidence; license: LicenseDto;
  capabilities: string[]; platforms: ('win32' | 'darwin' | 'linux')[]; backends: string[]; files: FileDto[]; trusted: boolean;
}
export interface ModelCatalogDto extends CatalogBaseDto {
  kind: 'llm' | 'vlm' | 'embedding' | 'rerank' | 'image' | 'video' | 'tts' | 'asr'; params: number; activeParams: number | null;
  auxiliaryParams: { name: string; params: number }[]; quant: string; ctxMax: number | null; minVramGB: number | null; minRamGB: number | null;
  mmproj: string | null; tiers: string[]; fit: FitDto;
}
export interface EngineCatalogDto extends CatalogBaseDto { arch: 'x64' | 'arm64'; release: string | null; executableTrustReady: boolean }
export interface CatalogDto { schemaVersion: 1; generatedAt: string; trust: { source: string; verified: boolean; sha256: string }; models: ModelCatalogDto[]; engines: EngineCatalogDto[] }
export type DownloadState = 'queued' | 'running' | 'paused' | 'cancelled' | 'failed' | 'verified'
export interface DownloadDto { id: string; entryId: string; name: string; sha256: string; size: number; state: DownloadState; progress: { done: number; total: number; unit: 'bytes' }; errorCode: string | null; updatedAt: string }
export interface ArtifactDto { sha256: string; size: number; entryIds: string[]; verifiedAt: string; state: 'downloaded-verified' }
export interface InstalledModelDto {
  id: string; modelId: string; displayName: string; engineId: string | null; quant: string; sha256: string; files: FileDto[]; capabilities: string[];
  license: LicenseDto; fit: FitDto; trusted: boolean; experimental: boolean; state: 'downloaded-verified'; inferenceState: 'not-verified';
}
export interface ModelsDto { models: InstalledModelDto[]; artifacts: ArtifactDto[] }
export interface ModelLocationDto { location: { id: 'model-root'; label: string; userSelected: boolean; availableBytes: number | null; totalBytes: number | null; warningCodes: string[]; changeSupported: boolean } }
export interface JobAcceptedDto { jobId: string }
export interface VolumeDto { id: string; filesystem: string | null; totalBytes: number | null; freeBytes: number | null; availableBytes: number | null; source: string }
export interface GpuDto {
  id: string; vendor: 'discrete-gpu' | 'amd' | 'intel' | 'apple' | 'unknown'; name: string | null; dedicatedBytes: number | null; sharedBytes: number | null;
  budgetBytes: number | null; freeBytes: number | null; driver: string | null; computeCapability: string | null; unified: boolean | null;
  backendCandidates: string[]; source: string; confidence: string; errors: string[];
}
export type CpuFlags = Record<'avx2' | 'avx512' | 'amx' | 'neon', boolean | null>
export interface HardwareSnapshot {
  schemaVersion: 1; timestamp: string; os: string; arch: string;
  cpu: { model: string | null; logicalCores: number | null; physicalCores: number | null; features: CpuFlags; osEnabledFeatures: CpuFlags; source: string; errors: string[] };
  ram: { physicalBytes: number; availableBytes: number; limitBytes: number | null; source: string };
  devices: GpuDto[]; volumes: VolumeDto[]; modelVolume: VolumeDto | null; warnings: string[]; errors: { probe: string; reason: string }[]; tiers: string[];
}
