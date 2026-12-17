export type LocalProviderId = 'ollama' | 'lmstudio' | 'llamacpp'
export type LocalStatus = 'unchecked' | 'online' | 'loading' | 'offline' | 'auth_required'
  | 'timeout' | 'invalid_response' | 'unsupported'
type LocalProtocol = 'ollama-native' | 'lmstudio-v1' | 'lmstudio-v0'
  | 'llamacpp-router' | 'llamacpp-single' | 'openai-compat'

export interface LocalModel {
  id: string
  modelId: string
  displayName: string
  kind: 'chat' | 'embedding' | 'decision' | 'other' | 'unknown'
  scope: 'installed-local' | 'visible-only' | 'remote'
  capabilities: { chat: boolean | null; vision: boolean | null }
  metadata: {
    sizeBytes: number | null
    quantization: string | null
    parameterLabel: string | null
    parameterCount: number | null
  }
  runtime: {
    state: 'loaded' | 'unloaded' | 'loading' | 'sleeping' | 'unknown'
    instanceIds: string[]
    residentBytes: number | null
    vramBytes: number | null
    checkedAt: string | null
  }
  operations: { select: boolean; unload: boolean; test: boolean }
}

export interface LocalProvider {
  id: LocalProviderId
  enabled: boolean
  managed: boolean
  baseUrl: string
  status: LocalStatus
  protocol: LocalProtocol | null
  checkedAt: string | null
  catalogAt: string | null
  stale: boolean
  latencyMs: number | null
  defaultModelId: string | null
  operations: { refresh: true; configure: true }
  models: LocalModel[]
}

export interface LocalModelsView { defaultModelId: string | null; providers: LocalProvider[] }
export interface LocalUnloadResult {
  outcome: 'unloaded' | 'already_unloaded' | 'unconfirmed'
  provider: LocalProvider
}
export interface LocalTestResult {
  providerId: LocalProviderId
  modelId: string | null
  status: LocalStatus
  code: string | null
  checkedAt: string
  latencyMs: number | null
  ttftMs: number | null
  totalMs: number | null
}

export interface MultimodalConfig {
  enabled: boolean
  defaultVoice: string
  endpoints?: Record<string, { endpoint?: string; functionId?: string }>
}

type AudioModel = { id: string; label: string; status: 'disabled' | 'no_key' | 'configured' | 'mock' }
type Voice = { id: string; language: 'en-US' | 'zh-CN' }
type SpeechModel = AudioModel & { voices: Voice[]; formats: ['wav']; speeds: [1] }
type AsrModel = AudioModel & { languages: ['en-US']; inputFormats: ['wav']; formats: ['json', 'verbose_json'] }
export type ChatModel = { id: string; label: string; vision: boolean | null; local: boolean }

export interface MultimodalView {
  error?: { code: string; message: string }
  mode: 'live' | 'demo'
  gatewayBaseUrl: string
  forwardEnabled: boolean
  hasKey: boolean
  eacEnabled: boolean
  config: MultimodalConfig
  speechModels: SpeechModel[]
  asrModels: AsrModel[]
  chatModels: ChatModel[]
}

export interface ProbeResult {
  status: 'reachable' | 'disabled' | 'no_key' | 'auth_denied' | 'rate_limited'
    | 'timeout' | 'network_error' | 'invalid_response' | 'unsupported'
  latencyMs: number | null
  code: string | null
}

export interface StudioReply { model: string; text: string }
export interface Transcription { text: string; task?: 'transcribe'; language?: 'en-US'; duration?: number }
