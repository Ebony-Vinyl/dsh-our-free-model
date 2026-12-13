import { management } from '../management'
import { t } from '../i18n.mjs'
import type { HubStatus, Capability, Job, LlmModel, Workflow, MediaAsset, VoiceProfile, VoiceProvider, QqStatus, QqCredentialsStatus } from './types'

export const hubRequest = <T,>(path: string, body?: unknown, signal?: AbortSignal, timeoutMs = 30000,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' = body === undefined ? 'GET' : 'POST') => management<T>(`/local-hub${path}`, body, signal, { timeoutMs, method })
export const hubStream = (path: string, signal: AbortSignal, body?: unknown, accept = 'text/event-stream') => management<Response>(`/local-hub${path}`, body, signal,
  { responseType: 'stream', timeoutMs: 15000, headers: { Accept: accept } })
const id = (value: string) => encodeURIComponent(value)
export async function acceptedJob(value: Job | { job: Job } | { jobId: string }, signal?: AbortSignal): Promise<Job> {
  if ('job' in value) return value.job
  if ('jobId' in value) return (await hubRequest<{ job: Job }>(`/jobs/${id(value.jobId)}`, undefined, signal)).job
  return value
}
export const hubApi = {
  status: (signal?: AbortSignal) => hubRequest<HubStatus>('/status', undefined, signal),
  capabilities: (signal?: AbortSignal) => hubRequest<{ capabilities: Capability[] }>('/capabilities', undefined, signal),
  jobs: (signal?: AbortSignal) => hubRequest<{ jobs: Job[] }>('/jobs', undefined, signal),
  cancel: (jobId: string, signal?: AbortSignal) => hubRequest<{ job: Job }>(`/jobs/${id(jobId)}/cancel`, {}, signal),
  llm: {
    models: (signal?: AbortSignal) => hubRequest<{ models: LlmModel[] }>('/llm/models', undefined, signal),
    start: (modelId: string, signal?: AbortSignal) => hubRequest<Job>('/llm/start', { modelId }, signal),
    stop: (signal?: AbortSignal) => hubRequest<Job>('/llm/stop', {}, signal),
    verify: (signal?: AbortSignal) => hubRequest<Job>('/llm/verify', {}, signal),
  },
  media: {
    workflows: (signal?: AbortSignal) => hubRequest<{ workflows: Workflow[] }>('/media/workflows', undefined, signal),
    gallery: (signal?: AbortSignal) => hubRequest<{ items: MediaAsset[]; total: number; quotaBytes: number; usedBytes: number }>('/media/gallery', undefined, signal),
    generate: (kind: 'image' | 'video', body: { engineId: string; modelId: string; workflowId: string; params: Record<string, unknown> }, signal?: AbortSignal) => hubRequest<{ job: Job }>(`/media/${kind === 'image' ? 'images' : 'videos'}`, body, signal),
    remove: (assetId: string, signal?: AbortSignal) => hubRequest<{ removed?: boolean }>(`/media/gallery/${id(assetId)}/delete`, {}, signal),
    retry: (jobId: string, signal?: AbortSignal) => hubRequest<{ job: Job }>(`/media/jobs/${id(jobId)}/retry`, {}, signal),
    asset: (assetId: string, signal?: AbortSignal) => management<Blob>(`/local-hub/media/gallery/${id(assetId)}/file`, undefined, signal, { responseType: 'blob' }),
  },
  voice: {
    profiles: (signal?: AbortSignal) => hubRequest<{ profiles: VoiceProfile[] }>('/voice/profiles', undefined, signal),
    providers: (signal?: AbortSignal) => hubRequest<{ providers: VoiceProvider[] }>('/voice/providers', undefined, signal),
    ticket: (signal?: AbortSignal) => hubRequest<{ ticket: string; expiresAt: number }>('/voice/stream/ticket', {}, signal),
    stop: (sessionId: string, signal?: AbortSignal) => hubRequest<unknown>(`/voice/stream/${id(sessionId)}/cancel`, {}, signal),
  },
  qq: {
    status: (signal?: AbortSignal) => hubRequest<QqStatus>('/connectors/qq/status', undefined, signal),
    credentials: (signal?: AbortSignal) => hubRequest<QqCredentialsStatus>('/connectors/qq/credentials', undefined, signal),
    saveCredentials: (body: { appId: string; clientSecret: string; confirmOverwrite: boolean }, signal?: AbortSignal) => hubRequest<QqCredentialsStatus>('/connectors/qq/credentials', body, signal),
    deleteCredentials: (signal?: AbortSignal) => management<QqCredentialsStatus>('/local-hub/connectors/qq/credentials', {}, signal, { method: 'DELETE' }),
    connect: (modelId: string, signal?: AbortSignal) => hubRequest<{ job: Job }>('/connectors/qq/connect', { defaultModelId: modelId, approvedModelIds: [modelId], streaming: false }, signal),
    test: (inboundRef: string, text: string, signal?: AbortSignal) => hubRequest<{ job: Job }>('/connectors/qq/test-message', { inboundRef, text }, signal),
    pairing: (inboundRef: string, signal?: AbortSignal) => hubRequest<{ code: string; expiresAt: number }>('/connectors/qq/pairing-code', { inboundRef }, signal),
    approve: (approvalId: string, signal?: AbortSignal) => hubRequest<unknown>('/connectors/qq/pairing-approve', { approvalId }, signal),
    stop: (signal?: AbortSignal) => hubRequest<{ job: Job }>('/connectors/qq/stop', {}, signal),
    logout: (signal?: AbortSignal) => hubRequest<{ job: Job }>('/connectors/qq/logout', {}, signal),
  },
}
export function hubFailure(reason: unknown): string {
  const code = (reason as { code?: string })?.code
  if (code && /^[A-Z][A-Z0-9_]{1,80}$/.test(code)) {
    const key = `lh.error.${code}`
    if (t(key) !== key) return t(key)
  }
  if (reason instanceof DOMException && reason.name === 'TimeoutError') return t('manage.timeout')
  return t('lh.error.generic')
}
