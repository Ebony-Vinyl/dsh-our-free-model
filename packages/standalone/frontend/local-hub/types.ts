import type { Host, LocalStudioPage } from '../types'
export type { LocalStudioPage }
export type Evidence = { level: 'SOURCE' | 'BUILT' | 'TESTED' | 'INTEGRATED' | 'VERIFIED-REAL'; ref?: string; at?: string }
export type Capability = { id: string; state: 'hidden' | 'experimental' | 'available'; evidence: Evidence; engineId?: string; modelId?: string }
export type Job = { id: string; kind: string; state: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled'; phase: string;
  progress: { done: number; total: number | null; unit: string } | null; errorCode?: string; createdAt: string; updatedAt: string;
  evidence?: Evidence; result?: Record<string, unknown>; logs?: { at: string; code: string }[] }
export type EngineStatus = { state: 'not-installed' | 'installing' | 'ready' | 'starting' | 'running' | 'stopping' | 'error'; version?: string; backend?: string; errorCode?: string }
export type Engine = { descriptor: { id: string; kinds: string[]; displayName: string; codeLicense: string;
  platforms: { os: string; arch: string; backend: string }[]; distribution: 'download' | 'external' }; status: EngineStatus }
export type HubStatus = { schemaVersion: 1; state: 'ready'; modules: { id: string; state: unknown }[]; engines: Engine[]; jobs: { active: number } }
export type BunRuntimeStatus = {
  version: string
  platform: { os: string; arch: string }
  asset: { name: string; sha256: string; sizeBytes: number | null; maxSizeBytes: number } | null
  managed: { state: 'ready' | 'not-installed' | 'unavailable'; version: string | null; path: string | null; sha256: string | null;
    installedAt: string | null; baseline?: boolean; errorCode?: string }
  system: { available: boolean; version: string | null; path: string | null }
}
export type HubEvent<T = unknown> = { id: string; type: string; at: string; data: T }
export type Admission = { allowed: boolean; reasonCodes: string[] }
export type ModelEntry = { id: string; family: string; params: number; activeParams?: number; auxiliaryParams?: { name: string; params: number }[];
  files: { name: string; size: number; sha256: string; url: string[] }[]; quant: string; minVramGB: number | null; minRamGB: number | null;
  ctxMax: number | null; mmproj?: string; license: { code: string; weights: string; commercialOk: boolean | null };
  capabilities: string[]; tiers: string[]; evidence?: Evidence }
export type Metric = { value: number | null; unit: string; source: 'measured' | 'estimated' | 'unavailable'; collectedAt: string | null; reasonCode: string | null; evidence?: Evidence | null }
export type HardwareView = { collectedAt: string; cpu: { label: string; cores: number | null; threads: number | null }; ram: { totalBytes: number | null; availableBytes: number | null };
  gpus: { id: string; label: string; memoryMode: 'dedicated' | 'shared' | 'unknown'; totalBytes: number | null; availableBytes: number | null; backends: string[] }[];
  locations: { id: string; label: string; freeBytes: number | null; writable: boolean | null; isSystem: boolean }[] }
export type ModelView = { entry: ModelEntry; name: string; engineId: string; installed: boolean;
  stages: { downloaded: boolean; filesVerified: boolean; processReady: boolean; inferenceEvidence: Evidence | null };
  fit: { ramBytes: number | null; vramBytes: number | null; downloadBytes: number; stagingBytes: number | null; reserveBytes: number | null; source: 'estimated'; admission: Admission };
  partial: { jobId: string; resumable: boolean; doneBytes: number } | null }
export type CatalogView = { version: string; trust: 'verified' | 'rejected' | 'unknown'; updatedAt: string | null; rows: ModelView[]; nextCursor: string | null }
export type LlmModel = { id: string; displayName: string; family: string | null; quant: string | null; size: number | null; context: number | null;
  installed: boolean; loaded: boolean; vision: boolean | null; evidence: Evidence; state: string; license: ModelEntry['license'] }
export type Workflow = { id: string; kind: 'image' | 'video'; modelId: string; state: string;
  inputs: Record<string, { type: string; default?: unknown; min?: number; max?: number; step?: number; enum?: string[]; choices?: string[]; required?: boolean; modelFile?: boolean }>; sha256: string }
export type MediaAsset = { id: string; handle: string; kind: 'image' | 'video'; mime: string; size: number; sha256: string; createdAt: string; width: number; height: number;
  frames?: number; fps?: number; preview: 'original' | null; experimental: boolean }
export type VoiceProfile = { schema: 'ofm.voice-profile/1'; id: string; revision: number; name: string; kind: 'stock' | 'designed' | 'clone'; languages: string[];
  bindings: { engineId: string; voiceId: string; modelId: string; modelDigest: string | null; referenceId: string | null; parameters: Record<string, unknown>; capabilities: string[] }[];
  consent: { basis: string; recordId: string; acceptedAt: string; evidenceSha256: string | null; purpose: string; allowsCloud: boolean; allowRedistribution: boolean; revokedAt: string | null };
  references: unknown[]; tags: string[]; emotionPresets: Record<string, unknown>; storage: { localOnly: true; encrypted: false; retentionDays: number | null; watermark: string };
  verification: { implementation: string; realRun: string; evidenceId: string | null } }
export type VoiceProvider = { id: string; descriptor: Engine['descriptor']; status: EngineStatus; capabilities: Record<string, unknown>; voices: { id: string; language?: string }[] }
export type AgentRow = { id: string; name: string; version: string | null; detection: 'detected' | 'not-found' | 'permission-denied'; mode: 'AUTO' | 'SEMI' | 'MANUAL' | 'UNSUPPORTED';
  connection: 'not-installed' | 'configured' | 'verified' | 'error'; capabilityIds: string[]; reasonCodes: string[]; restartRequired: boolean }
export type AgentPlan = { id: string; revision: string; expiresAt: string; agentIds: string[];
  changes: { agentId: string; fileLabel: string; summaryCodes: string[]; redactedDiff: string }[]; admission: Admission }
export type MonitorView = { engineId: string | null; collectedAt: string; metrics: Record<string, Metric>;
  series: { id: string; unit: string; source: Metric['source']; points: { at: string; value: number | null }[] }[];
  context: { usedTokens: number | null; limitTokens: number | null; source: Metric['source'] } | null }
export type QqStatus = { channel: { id: string; state: string; configured: boolean; errorCode: string | null; reason: string; activeMessages: number; pendingMessages: number;
  realAccount: 'NOT_RUN'; capabilityState: 'experimental'; pairingRequests: { approvalId: string; scene: string; actorFingerprint: string; conversationFingerprint: string; expiresAt: number }[] };
  observed: { inboundRef: string; scene: string; actorFingerprint: string; conversationFingerprint: string; replyDeadline: number; state: string }[] }
export type QqCredentialsStatus = { configured: boolean; appIdMasked?: string; updatedAt?: string }
export type StudioProps = { host: Host; navigate(page: LocalStudioPage): void }
