import { useCallback, useEffect, useRef, useState } from 'react'
import type {
  ChatCreateInput,
  ChatListRow,
  ChatRecord,
  ChatStreamEvent,
  ChatStreamInput,
  CharacterCard,
  CharacterInput,
  GenerationPreset,
  Lorebook,
  LorebookInput,
  MemoryInput,
  MemoryItem,
  MobileBackup,
  MobileDevice,
  MobileLibrarySnapshot,
  MobileMutationResult,
  MobileSettings,
  MobileSummary,
  PairingCodeResult,
  Persona,
  PersonaInput,
  PresetInput,
  RegexInput,
  RegexScript,
} from './types'
import type { MobileStats, MobileModel } from './types'
import type { ModelTestResult, ProbeOutcome } from '../types'

export class MobileApiError extends Error {
  status: number
  code?: string
  retryAfter?: string

  constructor(message: string, status = 0, code?: string, retryAfter?: string) {
    super(message)
    this.name = 'MobileApiError'
    this.status = status
    this.code = code
    this.retryAfter = retryAfter
  }
}

type RequestOptions = {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'
  body?: unknown
  signal?: AbortSignal
  timeoutMs?: number
  path?: string
  suppressUnauthorized?: boolean
}

function localeHeader() {
  try {
    return localStorage.getItem('ofm-lang') === 'en' ? 'en' : 'zh'
  } catch {
    return document.documentElement.lang.startsWith('en') ? 'en' : 'zh'
  }
}

export async function mobileRequest<T>(path: string, options: RequestOptions = {}): Promise<T> {
  const method = options.method ?? (options.body === undefined ? 'GET' : 'POST')
  const controller = new AbortController()
  const timeoutMs = options.timeoutMs ?? 30000
  const timer = window.setTimeout(() => controller.abort(new DOMException('Request timed out', 'TimeoutError')), timeoutMs)
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal
  const multipart = typeof FormData !== 'undefined' && options.body instanceof FormData
  const requestBody: BodyInit | undefined = options.body === undefined
    ? undefined
    : multipart
      ? options.body as FormData
      : JSON.stringify(options.body)
  let response: Response
  try {
    response = await fetch(`${options.path ?? '/api/management'}${path}`, {
      method,
      credentials: 'same-origin',
      cache: 'no-store',
      signal,
      headers: {
        'x-ofm-lang': localeHeader(),
        ...(options.body === undefined || multipart ? {} : { 'content-type': 'application/json' }),
      },
      body: requestBody,
    })
  } catch (reason) {
    if (signal.aborted) {
      const timeout = controller.signal.aborted && !options.signal?.aborted
      throw new MobileApiError(timeout ? '请求超时，请稍后重试' : '请求已取消', timeout ? 408 : 0, timeout ? 'TIMEOUT' : 'ABORTED')
    }
    throw new MobileApiError(reason instanceof Error ? reason.message : '无法连接到 Our Free Model 服务', 0, 'NETWORK')
  } finally {
    window.clearTimeout(timer)
  }

  const text = await response.text()
  let value: unknown = undefined
  if (text) {
    try { value = JSON.parse(text) } catch { /* handled below */ }
  }
  if (!response.ok) {
    const record = value && typeof value === 'object' ? value as Record<string, unknown> : {}
    const nested = record.error && typeof record.error === 'object' ? record.error as Record<string, unknown> : undefined
    const message = typeof record.error === 'string'
      ? record.error
      : typeof nested?.message === 'string'
        ? nested.message
        : typeof record.message === 'string'
          ? record.message
          : `请求失败（${response.status}）`
    const code = typeof record.code === 'string' ? record.code : typeof nested?.code === 'string' ? nested.code : undefined
    if (response.status === 401 && !options.suppressUnauthorized) window.dispatchEvent(new CustomEvent('ofm-mobile:unauthorized'))
    throw new MobileApiError(message, response.status, code, response.headers.get('retry-after') ?? undefined)
  }
  if (value && typeof value === 'object' && (value as { ok?: unknown }).ok === false) {
    const record = value as Record<string, unknown>
    const error = record.error && typeof record.error === 'object' ? record.error as Record<string, unknown> : undefined
    throw new MobileApiError(
      typeof record.error === 'string' ? record.error : typeof error?.message === 'string' ? error.message : '操作失败',
      response.status,
      typeof record.code === 'string' ? record.code : typeof error?.code === 'string' ? error.code : undefined,
    )
  }
  return value as T
}

export async function readSse(
  response: Response,
  signal: AbortSignal,
  onValue: (value: unknown) => void,
): Promise<void> {
  if (!response.body) throw new MobileApiError('服务没有返回流式响应', 500, 'EMPTY_STREAM')
  const reader = response.body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  let closed = false
  const cancel = () => { void reader.cancel().catch(() => {}) }
  signal.addEventListener('abort', cancel, { once: true })
  try {
    while (!closed) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      buffer = buffer.replace(/\r\n/g, '\n')
      let boundary = buffer.indexOf('\n\n')
      while (boundary >= 0) {
        const block = buffer.slice(0, boundary)
        buffer = buffer.slice(boundary + 2)
        const data = block.split('\n')
          .filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).trimStart())
          .join('\n')
        if (data) {
          if (data === '[DONE]') closed = true
          else {
            try { onValue(JSON.parse(data)) } catch { throw new MobileApiError('流式响应格式无效', 502, 'INVALID_STREAM') }
          }
        }
        boundary = buffer.indexOf('\n\n')
      }
    }
    const tail = decoder.decode()
    if (tail) buffer += tail
    const data = buffer.split('\n').filter(line => line.startsWith('data:')).map(line => line.slice(5).trimStart()).join('\n')
    if (data && data !== '[DONE]') {
      try { onValue(JSON.parse(data)) } catch { throw new MobileApiError('流式响应格式无效', 502, 'INVALID_STREAM') }
    }
  } finally {
    signal.removeEventListener('abort', cancel)
    try { reader.releaseLock() } catch { /* already released */ }
  }
}

export async function streamChat(
  input: ChatStreamInput,
  signal: AbortSignal,
  onEvent: (event: ChatStreamEvent) => void,
): Promise<void> {
  let response: Response
  try {
    response = await fetch('/api/management/mobile/chats/stream', {
      method: 'POST',
      credentials: 'same-origin',
      cache: 'no-store',
      signal,
      headers: { 'content-type': 'application/json', 'x-ofm-lang': localeHeader(), accept: 'text/event-stream' },
      body: JSON.stringify(input),
    })
  } catch (reason) {
    if (signal.aborted) return
    throw new MobileApiError(reason instanceof Error ? reason.message : '无法连接到服务', 0, 'NETWORK')
  }
  if (!response.ok) {
    let message = `发送失败（${response.status}）`
    let code: string | undefined
    try {
      const value = await response.json() as Record<string, unknown>
      const error = value.error && typeof value.error === 'object' ? value.error as Record<string, unknown> : undefined
      if (typeof value.error === 'string') message = value.error
      else if (typeof error?.message === 'string') message = error.message
      if (typeof value.code === 'string') code = value.code
      else if (typeof error?.code === 'string') code = error.code
    } catch { /* default message */ }
    if (response.status === 401) window.dispatchEvent(new CustomEvent('ofm-mobile:unauthorized'))
    throw new MobileApiError(message, response.status, code)
  }
  await readSse(response, signal, raw => {
    if (!raw || typeof raw !== 'object') return
    const event = raw as ChatStreamEvent
    if (typeof event.type !== 'string') return
    onEvent(event)
  })
}

export function useMobileResource<T>(
  loader: ((signal: AbortSignal) => Promise<T>) | null,
  deps: readonly unknown[],
  options: { interval?: number; enabled?: boolean } = {},
) {
  const [data, setData] = useState<T>()
  const [error, setError] = useState('')
  const [loading, setLoading] = useState(Boolean(loader && options.enabled !== false))
  const generation = useRef(0)
  const owner = useRef<AbortController | null>(null)
  const loaderRef = useRef(loader)
  loaderRef.current = loader
  const live = options.enabled !== false
  const reload = useCallback(async (quiet = false) => {
    const currentLoader = loaderRef.current
    if (!currentLoader || !live) return
    const current = ++generation.current
    owner.current?.abort()
    const controller = new AbortController()
    owner.current = controller
    if (!quiet) setLoading(true)
    try {
      const value = await currentLoader(controller.signal)
      if (!controller.signal.aborted && current === generation.current) {
        setData(value)
        setError('')
      }
    } catch (reason) {
      if (!controller.signal.aborted && current === generation.current) {
        setError(reason instanceof Error ? reason.message : '加载失败')
      }
    } finally {
      if (!controller.signal.aborted && current === generation.current) setLoading(false)
    }
  }, [live])
  useEffect(() => {
    if (!live || !loaderRef.current) {
      setLoading(false)
      return
    }
    void reload(false)
    const interval = options.interval
    const timer = interval ? window.setInterval(() => { void reload(true) }, interval) : undefined
    return () => {
      generation.current++
      owner.current?.abort()
      owner.current = null
      if (timer) window.clearInterval(timer)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [reload, live, options.interval, ...deps])
  return { data, error, loading, reload: () => reload(false), refresh: () => reload(true), setData }
}

const itemPath = (collection: string, id: string) => `/mobile/library/${collection}/${encodeURIComponent(id)}`

export const mobileApi = {
  summary: (signal?: AbortSignal, suppressUnauthorized = false) =>
    mobileRequest<MobileSummary>('/summary', { signal, suppressUnauthorized }),
  stats: (signal?: AbortSignal) => mobileRequest<MobileStats>('/stats', { signal }),
  saveServiceSettings: (patch: Record<string, unknown>) => mobileRequest<{ settings: MobileSummary['settings']; lan?: unknown }>('/settings', { body: patch }),
  refreshModels: (probe: boolean, signal?: AbortSignal) => mobileRequest<MobileSummary & { sources?: unknown; probe?: ProbeOutcome }>('/models/refresh', {
    body: { probe }, signal, timeoutMs: 300_000,
  }),
  testModel: (model: string, effort?: string, signal?: AbortSignal) => mobileRequest<ModelTestResult>('/models/test', {
    body: { model, ...(effort ? { effort } : {}) }, signal, timeoutMs: 330_000,
  }),
  apiKey: (signal?: AbortSignal) => mobileRequest<{ key: string }>('/key', { signal }),
  rotateKey: () => mobileRequest<{ key: string }>('/key/rotate', { body: { confirm: true } }),
  logout: () => mobileRequest<{ ok: true }>('/logout', { body: {}, suppressUnauthorized: true }),
  library: (signal?: AbortSignal) => mobileRequest<MobileLibrarySnapshot>('/mobile/library', { signal }),
  mobileSettings: (signal?: AbortSignal) => mobileRequest<MobileSettings>('/mobile/settings', { signal }),
  saveMobileSettings: (patch: Partial<MobileSettings>) => mobileRequest<MobileSettings>('/mobile/settings', { body: patch }),
  saveCharacter: (input: CharacterInput) => input.id
    ? mobileRequest<MobileMutationResult<CharacterCard>>(itemPath('characters', input.id), { method: 'PUT', body: input })
    : mobileRequest<MobileMutationResult<CharacterCard>>('/mobile/library/characters', { body: input }),
  removeCharacter: (id: string) => mobileRequest<{ removed: boolean }>(itemPath('characters', id), { method: 'DELETE' }),
  savePersona: (input: PersonaInput) => input.id
    ? mobileRequest<MobileMutationResult<Persona>>(itemPath('personas', input.id), { method: 'PUT', body: input })
    : mobileRequest<MobileMutationResult<Persona>>('/mobile/library/personas', { body: input }),
  removePersona: (id: string) => mobileRequest<{ removed: boolean }>(itemPath('personas', id), { method: 'DELETE' }),
  saveLorebook: (input: LorebookInput) => input.id
    ? mobileRequest<MobileMutationResult<Lorebook>>(itemPath('lorebooks', input.id), { method: 'PUT', body: input })
    : mobileRequest<MobileMutationResult<Lorebook>>('/mobile/library/lorebooks', { body: input }),
  removeLorebook: (id: string) => mobileRequest<{ removed: boolean }>(itemPath('lorebooks', id), { method: 'DELETE' }),
  saveMemory: (input: MemoryInput) => input.id
    ? mobileRequest<MobileMutationResult<MemoryItem>>(itemPath('memories', input.id), { method: 'PUT', body: input })
    : mobileRequest<MobileMutationResult<MemoryItem>>('/mobile/library/memories', { body: input }),
  removeMemory: (id: string) => mobileRequest<{ removed: boolean }>(itemPath('memories', id), { method: 'DELETE' }),
  savePreset: (input: PresetInput) => input.id
    ? mobileRequest<MobileMutationResult<GenerationPreset>>(itemPath('presets', input.id), { method: 'PUT', body: input })
    : mobileRequest<MobileMutationResult<GenerationPreset>>('/mobile/library/presets', { body: input }),
  removePreset: (id: string) => mobileRequest<{ removed: boolean }>(itemPath('presets', id), { method: 'DELETE' }),
  saveRegex: (input: RegexInput) => input.id
    ? mobileRequest<MobileMutationResult<RegexScript>>(itemPath('regexScripts', input.id), { method: 'PUT', body: input })
    : mobileRequest<MobileMutationResult<RegexScript>>('/mobile/library/regexScripts', { body: input }),
  removeRegex: (id: string) => mobileRequest<{ removed: boolean }>(itemPath('regexScripts', id), { method: 'DELETE' }),
  chats: (params: { q?: string; archived?: boolean; pinned?: boolean } = {}, signal?: AbortSignal) => {
    const query = new URLSearchParams()
    if (params.q) query.set('q', params.q)
    if (params.archived !== undefined) query.set('archived', String(params.archived))
    if (params.pinned !== undefined) query.set('pinned', String(params.pinned))
    const suffix = query.size ? `?${query}` : ''
    return mobileRequest<{ chats: ChatListRow[] }>(`/mobile/chats${suffix}`, { signal })
  },
  createChat: (input: ChatCreateInput, signal?: AbortSignal) => mobileRequest<ChatRecord>('/mobile/chats', { body: input, signal }),
  chat: (id: string, signal?: AbortSignal) => mobileRequest<ChatRecord>(`/mobile/chats/${encodeURIComponent(id)}`, { signal }),
  patchChat: (id: string, patch: Partial<Pick<ChatRecord, 'title' | 'model' | 'characterId' | 'characterIds' | 'personaId' | 'lorebookIds' | 'presetId' | 'regexScriptIds' | 'authorNote' | 'reasoningEffort' | 'pinned' | 'archived' | 'folderId' | 'tags' | 'activeLeafId'>>) =>
    mobileRequest<ChatRecord>(`/mobile/chats/${encodeURIComponent(id)}`, { method: 'PATCH', body: patch }),
  deleteChat: (id: string) => mobileRequest<{ removed: boolean }>(`/mobile/chats/${encodeURIComponent(id)}`, { method: 'DELETE' }),
  patchNode: (chatId: string, nodeId: string, patch: Partial<Pick<ChatRecord['nodes'][number], 'content' | 'reasoning' | 'state'>>) =>
    mobileRequest<ChatRecord>(`/mobile/chats/${encodeURIComponent(chatId)}/nodes/${encodeURIComponent(nodeId)}`, { method: 'PATCH', body: patch }),
  deleteNode: (chatId: string, nodeId: string) =>
    mobileRequest<ChatRecord>(`/mobile/chats/${encodeURIComponent(chatId)}/nodes/${encodeURIComponent(nodeId)}`, { method: 'DELETE' }),
  summarizeChat: (id: string, signal?: AbortSignal) =>
    mobileRequest<{ chat: ChatRecord; summary: string }>(`/mobile/chats/${encodeURIComponent(id)}/summarize`, { method: 'POST', body: {}, signal, timeoutMs: 180_000 }),
  extractMemories: (chatId: string, signal?: AbortSignal) =>
    mobileRequest<{ items: MemoryItem[] }>('/mobile/memories/extract', { method: 'POST', body: { chatId }, signal, timeoutMs: 180_000 }),
  backup: (signal?: AbortSignal) => mobileRequest<MobileBackup>('/mobile/backup', { signal, timeoutMs: 120_000 }),
  importBackup: (backup: MobileBackup) => mobileRequest<{ ok: true; imported: Record<string, number> }>('/mobile/backup/import', { body: backup, timeoutMs: 120_000 }),
  clearChats: () => mobileRequest<{ removed: number }>('/mobile/chats/clear', { method: 'POST', body: { confirm: true } }),
  pairingCode: (signal?: AbortSignal) => mobileRequest<PairingCodeResult>('/mobile/pairing-code', { method: 'POST', body: {}, signal }),
  devices: (signal?: AbortSignal) => mobileRequest<{ devices: MobileDevice[] }>('/mobile/devices', { signal }),
  revokeDevice: (id: string) => mobileRequest<{ removed: boolean }>('/mobile/devices/revoke', { body: { id } }),
  pair: (code: string, deviceName: string, signal?: AbortSignal) => mobileRequest<{ device: MobileDevice }>('/api/mobile/pair', {
    path: '', body: { code, deviceName }, signal, suppressUnauthorized: true,
  }),
  mobileSession: (signal?: AbortSignal) => mobileRequest<{ authenticated: boolean; device?: MobileDevice; gateway: boolean }>('/api/mobile/session', {
    path: '', signal, suppressUnauthorized: true,
  }),
  logoutDevice: () => mobileRequest<{ ok: true }>('/api/mobile/logout', { path: '', body: {}, suppressUnauthorized: true }),
  blobUrl: (id: string) => `/api/management/mobile/blobs/${encodeURIComponent(id)}`,
  modelRows: (summary?: MobileSummary): MobileModel[] => summary?.catalog ?? [],
}
