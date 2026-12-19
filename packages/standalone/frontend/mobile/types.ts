import type {
  Host as DesktopHost,
  Model,
  Page,
  ServiceSettings as DesktopServiceSettings,
  Stats as DesktopStats,
  Summary as DesktopSummary,
} from '../types'

export type MobileTab = 'chat' | 'tavern' | 'ofm' | 'me'

export interface MobileGatewayState {
  enabled: boolean
  running: boolean
  host?: string
  port: number | null
  requestedPort?: number
  addresses: string[]
  baseUrls: string[]
  error?: string | null
}

export interface MobileServiceSettings extends DesktopServiceSettings {
  standaloneMobileEnabled?: boolean
  standaloneMobilePort?: number
}

export interface MobileSummary extends Omit<DesktopSummary, 'settings'> {
  settings: MobileServiceSettings
  mobile?: MobileGatewayState
}

export type MobileStats = DesktopStats
export type MobileModel = Model

export interface MobileSettings {
  schemaVersion: 1
  defaultModel: string
  defaultPresetId: string | null
  defaultPersonaId: string | null
  defaultCharacterId: string | null
  memoryEnabled: boolean
  autoMemory: boolean
  memoryTopK: number
  memoryBudget: number
  historyDepth: number
  authorNote: string
  streaming: boolean
  haptics: boolean
  updatedAt: string
}

export interface BlobRef {
  id: string
  sha256: string
  name: string
  mime: string
  size: number
  width?: number
  height?: number
}

export interface CharacterCard {
  schemaVersion: 1
  id: string
  spec: 'ofm_mobile' | 'chara_card_v2' | 'chara_card_v3'
  name: string
  tagline: string
  description: string
  personality: string
  scenario: string
  firstMessage: string
  alternateGreetings: string[]
  systemPrompt: string
  postHistoryInstructions: string
  exampleDialogue: string
  creatorNotes: string
  creator: string
  characterVersion: string
  tags: string[]
  avatarBlobId: string | null
  avatarUrl?: string | null
  favorite: boolean
  extensions: Record<string, unknown>
  createdAt: string
  updatedAt: string
}

export type CharacterInput = Partial<Omit<CharacterCard, 'schemaVersion' | 'createdAt' | 'updatedAt'>> & {
  name: string
  avatarDataUrl?: string | null
}

export interface Persona {
  schemaVersion: 1
  id: string
  name: string
  description: string
  avatarBlobId: string | null
  avatarUrl?: string | null
  default: boolean
  createdAt: string
  updatedAt: string
}

export type PersonaInput = Partial<Omit<Persona, 'schemaVersion' | 'createdAt' | 'updatedAt'>> & {
  name: string
  avatarDataUrl?: string | null
}

export type SelectiveLogic = 'and_any' | 'and_all' | 'not_all' | 'not_any'

export interface LoreEntry {
  id: string
  keys: string[]
  secondaryKeys: string[]
  selectiveLogic: SelectiveLogic
  content: string
  enabled: boolean
  constant: boolean
  caseSensitive: boolean
  order: number
  position: 'before_char' | 'after_char' | 'before_history' | 'after_history'
  depth: number
  probability: number
  scanDepth: number | null
  group: string
  comment: string
}

export interface Lorebook {
  schemaVersion: 1
  id: string
  name: string
  description: string
  entries: LoreEntry[]
  createdAt: string
  updatedAt: string
}

export type LorebookInput = Partial<Omit<Lorebook, 'schemaVersion' | 'createdAt' | 'updatedAt'>> & {
  name: string
}

export type MemoryType = 'fact' | 'preference' | 'event' | 'relation' | 'other'

export interface MemoryItem {
  schemaVersion: 1
  id: string
  type: MemoryType
  content: string
  keywords: string[]
  importance: number
  pinned: boolean
  archived: boolean
  characterId: string | null
  sourceChatId: string | null
  sourceNodeIds: string[]
  createdAt: string
  updatedAt: string
}

export type MemoryInput = Partial<Omit<MemoryItem, 'schemaVersion' | 'createdAt' | 'updatedAt'>> & {
  content: string
}

export interface PromptModule {
  id: string
  name: string
  role: 'system' | 'user' | 'assistant'
  content: string
  enabled: boolean
  order: number
  marker?: 'chat_history' | 'lorebook' | 'memory' | 'summary'
}

export interface GenerationPreset {
  schemaVersion: 1
  id: string
  name: string
  description: string
  temperature: number
  topP: number
  maxTokens: number
  reasoningEffort: 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'
  historyDepth: number
  maxContext: number | null
  authorNote: string
  authorNoteDepth: number
  prompts: PromptModule[]
  default: boolean
  createdAt: string
  updatedAt: string
}

export type PresetInput = Partial<Omit<GenerationPreset, 'schemaVersion' | 'createdAt' | 'updatedAt'>> & {
  name: string
}

export interface RegexScript {
  schemaVersion: 1
  id: string
  name: string
  pattern: string
  flags: string
  replacement: string
  scope: 'output' | 'prompt'
  enabled: boolean
  order: number
  createdAt: string
  updatedAt: string
}

export type RegexInput = Partial<Omit<RegexScript, 'schemaVersion' | 'createdAt' | 'updatedAt'>> & {
  name: string
  pattern: string
  replacement: string
}

export interface SourceCitation {
  index: number
  title: string
  url: string
  snippet?: string
}

export interface MessageNode {
  id: string
  parentId: string | null
  role: 'system' | 'user' | 'assistant'
  content: string
  reasoning: string
  attachments: BlobRef[]
  sources: SourceCitation[]
  state: 'done' | 'streaming' | 'cancelled' | 'error'
  model: string | null
  characterId: string | null
  reasoningEffort: string | null
  usage?: {
    input?: number
    output?: number
    reasoning?: number
    total?: number
  }
  error?: { code: string; message: string } | null
  createdAt: string
  updatedAt: string
}

export interface ChatRecord {
  schemaVersion: 1
  id: string
  title: string
  createdAt: string
  updatedAt: string
  lastMessageAt: string
  model: string | null
  characterId: string | null
  characterIds: string[]
  personaId: string | null
  lorebookIds: string[]
  presetId: string | null
  regexScriptIds: string[]
  activeLeafId: string | null
  nodes: MessageNode[]
  pinned: boolean
  archived: boolean
  folderId: string | null
  tags: string[]
  summary: string
  summaryUpdatedAt: string | null
  authorNote: string
  reasoningEffort?: string | null
  meta: Record<string, unknown>
}

export interface ChatListRow {
  id: string
  title: string
  preview: string
  updatedAt: string
  lastMessageAt: string
  model: string | null
  characterId: string | null
  characterIds: string[]
  pinned: boolean
  archived: boolean
  folderId: string | null
  tags: string[]
  messageCount: number
}

export interface ChatCreateInput {
  title?: string
  model?: string | null
  characterId?: string | null
  characterIds?: string[]
  personaId?: string | null
  lorebookIds?: string[]
  presetId?: string | null
  regexScriptIds?: string[]
  authorNote?: string
  initialGreeting?: boolean
}

export type ChatStreamAction = 'send' | 'regenerate' | 'continue'

export interface ChatStreamInput {
  chatId: string | null
  parentId: string | null
  action: ChatStreamAction
  model: string
  userText?: string
  attachments?: {
    name: string
    mime: string
    size: number
    dataUrl: string
  }[]
  options?: {
    thinking?: boolean
    reasoningEffort?: string
    search?: boolean
    temperature?: number
    maxTokens?: number
  }
  overrides?: {
    characterId?: string | null
    characterIds?: string[]
    personaId?: string | null
    lorebookIds?: string[]
    presetId?: string | null
    regexScriptIds?: string[]
    authorNote?: string
    reasoningEffort?: string | null
  }
}

export type ChatStreamEvent =
  | {
      type: 'start'
      chatId: string
      userNode: MessageNode | null
      assistantNode: MessageNode
      title?: string
    }
  | {
      type: 'status'
      phase: 'searching' | 'reading' | 'thinking' | 'composing' | 'saving' | 'search_failed'
      message?: string
      query?: string
    }
  | {
      type: 'sources'
      sources: SourceCitation[]
    }
  | {
      type: 'delta'
      content?: string
      reasoning?: string
    }
  | {
      type: 'usage'
      input?: number
      output?: number
      reasoning?: number
      total?: number
    }
  | {
      type: 'done'
      nodeId: string
      chatId: string
      title?: string
      activeLeafId?: string
      updatedAt?: string
    }
  | {
      type: 'error'
      code: string
      message: string
      nodeId?: string
    }

export interface MobileDevice {
  id: string
  name: string
  createdAt: string
  lastSeenAt: string
  expiresAt: string
  current?: boolean
}

export interface PairingCodeResult {
  code: string
  expiresAt: string
  urls: string[]
}

export interface MobileBackup {
  schemaVersion: 1
  exportedAt: string
  settings: MobileSettings
  characters: CharacterCard[]
  personas: Persona[]
  lorebooks: Lorebook[]
  memories: MemoryItem[]
  presets: GenerationPreset[]
  regexScripts: RegexScript[]
  chats: ChatRecord[]
  blobs?: Record<string, { name: string; mime: string; dataBase64: string }>
}

export interface MobileHost extends DesktopHost {
  navigate(page: Page): void
}

export interface MobileLibrarySnapshot {
  characters: CharacterCard[]
  personas: Persona[]
  lorebooks: Lorebook[]
  memories: MemoryItem[]
  presets: GenerationPreset[]
  regexScripts: RegexScript[]
  settings: MobileSettings
  storage?: {
    blobs: number
    bytes: number
    quotaBytes: number
  }
}

export interface MobileMutationResult<T> {
  item?: T
  value?: T
}

export type ChatLibraryCollection = 'characters' | 'personas' | 'lorebooks' | 'memories' | 'presets' | 'regexScripts'
