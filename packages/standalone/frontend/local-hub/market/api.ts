import { management } from '../../management'
import { hubRequest, hubStream } from '../api'
import type { DetailResponse, DownloadPlan, DownloadResponse, FilesResponse, ImportsResponse, SearchResponse, Selection, TokenStatus } from '../../../../local-hub/market/ui-dtos'

const modelPath = (id: string) => `/market/models/${encodeURIComponent(id)}`
export const marketApi = {
  search: (path: string, signal: AbortSignal) => hubRequest<SearchResponse>(path, undefined, signal),
  detail: (id: string, signal: AbortSignal) => hubRequest<DetailResponse>(modelPath(id), undefined, signal),
  files: (id: string, signal: AbortSignal) => hubRequest<FilesResponse>(`${modelPath(id)}/files`, undefined, signal),
  plan: (body: Selection, signal: AbortSignal) => hubRequest<DownloadPlan>('/market/download-plan', body, signal),
  download: (body: Selection, signal: AbortSignal) => hubRequest<DownloadResponse>('/market/download', { ...body, acknowledgeLicense: true }, signal),
  imports: (signal: AbortSignal) => hubRequest<ImportsResponse>('/market/imports', undefined, signal),
  remove: (id: string, signal: AbortSignal) => management<{ removed: string }>(`/local-hub/market/imports/${encodeURIComponent(id)}`, {}, signal, { method: 'DELETE' }),
  token: (token: string, signal: AbortSignal) => hubRequest<TokenStatus>('/market/token', { token }, signal),
  clearToken: (signal: AbortSignal) => management<TokenStatus>('/local-hub/market/token', {}, signal, { method: 'DELETE' }),
  async readme(id: string, signal: AbortSignal) {
    const response = await hubStream(`${modelPath(id)}/readme`, signal, undefined, 'text/markdown')
    if (!response.body || !response.headers.get('content-type')?.startsWith('text/markdown')) throw Object.assign(new Error(), { code: 'LH_INVALID_INPUT' })
    const reader = response.body.getReader(), decoder = new TextDecoder()
    let size = 0, text = '', limited = false
    try {
      while (true) {
        signal.throwIfAborted()
        const part = await reader.read()
        if (part.done) break
        const remaining = 65536 - size
        text += decoder.decode(part.value.subarray(0, remaining), { stream: true }); size += part.value.length
        if (size > 65536) { limited = true; await reader.cancel(); break }
      }
      text += decoder.decode()
    } finally { reader.releaseLock() }
    return { text, stale: response.headers.get('x-ofm-stale') === 'true', truncated: limited || response.headers.get('x-ofm-truncated') === 'true' }
  },
}
