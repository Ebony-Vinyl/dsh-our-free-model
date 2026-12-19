import {
  assertId, boundedNumber, boundedString, boundedStringArray, isPlainObject, mobileError, MOBILE_SCHEMA_VERSION, newId,
} from './store.mjs'

const iso = value => typeof value === 'string' && !Number.isNaN(Date.parse(value)) ? new Date(value).toISOString() : new Date().toISOString()
const bool = (value, fallback = false) => typeof value === 'boolean' ? value : fallback
const nullableId = (value, field) => value === null || value === undefined || value === '' ? null : assertId(value, field)
const safeKey = (value, field) => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9_.:-]{1,64}$/.test(value)) {
    throw mobileError(400, 'MOBILE_INVALID_FIELD', `${field} contains an unsupported key`)
  }
  return value
}

export function sanitizeExtensions(value) {
  if (value === undefined) return {}
  if (!isPlainObject(value)) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'extensions must be an object')
  const text = JSON.stringify(value)
  if (text.length > 64 * 1024) throw mobileError(413, 'MOBILE_FIELD_TOO_LARGE', 'extensions is too large')
  const seen = new WeakSet()
  const walk = (input, depth) => {
    if (depth > 8) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'extensions is nested too deeply')
    if (input === null || typeof input !== 'object') {
      if (typeof input === 'string' && input.length > 16000) throw mobileError(413, 'MOBILE_FIELD_TOO_LARGE', 'extensions value is too large')
      return input
    }
    if (seen.has(input)) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'extensions contains a cycle')
    seen.add(input)
    if (Array.isArray(input)) {
      if (input.length > 1024) throw mobileError(413, 'MOBILE_FIELD_TOO_LARGE', 'extensions array is too large')
      return input.map(item => walk(item, depth + 1))
    }
    if (!isPlainObject(input)) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'extensions contains a non-plain object')
    const out = {}
    for (const [key, entry] of Object.entries(input)) {
      if (key === '__proto__' || key === 'prototype' || key === 'constructor') throw mobileError(400, 'MOBILE_INVALID_FIELD', 'extensions contains a forbidden key')
      out[key] = walk(entry, depth + 1)
    }
    return out
  }
  return walk(value, 0)
}

export function normalizeCharacter(input, existing, now = new Date().toISOString()) {
  if (!isPlainObject(input)) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'Character must be an object')
  const name = boundedString(input.name, 'name', 200, { trim: true }).trim()
  if (!name) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'name is required')
  const spec = input.spec === 'chara_card_v2' || input.spec === 'chara_card_v3' ? input.spec : 'ofm_mobile'
  const pick = (camel, snake) => input[camel] ?? input[snake]
  return {
    schemaVersion: MOBILE_SCHEMA_VERSION,
    id: existing?.id ?? newId('char'),
    spec,
    name,
    tagline: boundedString(pick('tagline', 'tagline') ?? '', 'tagline', 500, { optional: true }),
    description: boundedString(pick('description', 'description') ?? '', 'description', 32000, { optional: true }),
    personality: boundedString(pick('personality', 'personality') ?? '', 'personality', 16000, { optional: true }),
    scenario: boundedString(pick('scenario', 'scenario') ?? '', 'scenario', 16000, { optional: true }),
    firstMessage: boundedString(pick('firstMessage', 'first_mes') ?? '', 'firstMessage', 32000, { optional: true }),
    alternateGreetings: boundedStringArray(pick('alternateGreetings', 'alternate_greetings') ?? [], 'alternateGreetings', { maxItems: 32, maxLength: 32000 }),
    systemPrompt: boundedString(pick('systemPrompt', 'system_prompt') ?? '', 'systemPrompt', 32000, { optional: true }),
    postHistoryInstructions: boundedString(pick('postHistoryInstructions', 'post_history_instructions') ?? '', 'postHistoryInstructions', 16000, { optional: true }),
    exampleDialogue: boundedString(pick('exampleDialogue', 'mes_example') ?? '', 'exampleDialogue', 32000, { optional: true }),
    creatorNotes: boundedString(pick('creatorNotes', 'creator_notes') ?? '', 'creatorNotes', 16000, { optional: true }),
    creator: boundedString(pick('creator', 'creator') ?? '', 'creator', 200, { optional: true }),
    characterVersion: boundedString(pick('characterVersion', 'character_version') ?? '', 'characterVersion', 100, { optional: true }),
    tags: boundedStringArray(input.tags ?? [], 'tags', { maxItems: 64, maxLength: 100 }),
    avatarBlobId: input.avatarBlobId === null || input.avatarBlobId === undefined ? existing?.avatarBlobId ?? null : assertId(input.avatarBlobId, 'avatarBlobId'),
    favorite: bool(input.favorite, existing?.favorite ?? false),
    extensions: input.extensions === undefined ? existing?.extensions ?? {} : sanitizeExtensions(input.extensions),
    ...(pick('characterBook', 'character_book') !== undefined
      ? { characterBook: sanitizeExtensions(pick('characterBook', 'character_book')) } : {}),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }
}

export function normalizePersona(input, existing, now = new Date().toISOString()) {
  if (!isPlainObject(input)) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'Persona must be an object')
  const name = boundedString(input.name, 'name', 200, { trim: true }).trim()
  if (!name) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'name is required')
  return {
    schemaVersion: MOBILE_SCHEMA_VERSION,
    id: existing?.id ?? newId('persona'),
    name,
    description: boundedString(input.description ?? '', 'description', 16000, { optional: true }),
    avatarBlobId: input.avatarBlobId === null || input.avatarBlobId === undefined ? existing?.avatarBlobId ?? null : assertId(input.avatarBlobId, 'avatarBlobId'),
    default: bool(input.default, existing?.default ?? false),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }
}

const LOGICS = new Set(['and_any', 'and_all', 'not_all', 'not_any'])
const POSITIONS = new Set(['before_char', 'after_char', 'before_history', 'after_history'])

export function normalizeLoreEntry(entry, index = 0) {
  if (!isPlainObject(entry)) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'Lore entry must be an object')
  const id = entry.id === undefined ? newId('lore') : assertId(entry.id, 'lore.id')
  const keys = boundedStringArray(entry.keys ?? [], 'keys', { maxItems: 64, maxLength: 200 }).map(value => value.trim()).filter(Boolean)
  const secondaryKeys = boundedStringArray(entry.secondaryKeys ?? [], 'secondaryKeys', { maxItems: 64, maxLength: 200 }).map(value => value.trim()).filter(Boolean)
  if (entry.keys !== undefined && !Array.isArray(entry.keys)) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'keys must be an array')
  if (entry.secondaryKeys !== undefined && !Array.isArray(entry.secondaryKeys)) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'secondaryKeys must be an array')
  return {
    id,
    keys,
    secondaryKeys,
    selectiveLogic: LOGICS.has(entry.selectiveLogic) ? entry.selectiveLogic : 'and_any',
    content: boundedString(entry.content ?? '', 'content', 32000, { optional: true }),
    enabled: bool(entry.enabled, true),
    constant: bool(entry.constant, false),
    caseSensitive: bool(entry.caseSensitive, false),
    order: Number.isFinite(entry.order) ? Math.max(-10000, Math.min(10000, Math.trunc(entry.order))) : index,
    position: POSITIONS.has(entry.position) ? entry.position : 'after_char',
    depth: Number.isFinite(entry.depth) ? Math.max(0, Math.min(1000, Math.trunc(entry.depth))) : 4,
    probability: Number.isFinite(entry.probability) ? Math.max(0, Math.min(100, entry.probability)) : 100,
    scanDepth: entry.scanDepth === null || entry.scanDepth === undefined ? null
      : Math.max(1, Math.min(100, Math.trunc(Number(entry.scanDepth) || 4))),
    group: boundedString(entry.group ?? '', 'group', 120, { optional: true }),
    comment: boundedString(entry.comment ?? '', 'comment', 1000, { optional: true }),
  }
}

export function normalizeLorebook(input, existing, now = new Date().toISOString()) {
  if (!isPlainObject(input)) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'Lorebook must be an object')
  const name = boundedString(input.name, 'name', 200, { trim: true }).trim()
  if (!name) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'name is required')
  if (input.entries !== undefined && !Array.isArray(input.entries)) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'entries must be an array')
  const entries = (input.entries ?? []).slice(0, 2000).map((entry, index) => normalizeLoreEntry(entry, index))
  if (new Set(entries.map(entry => entry.id)).size !== entries.length) throw mobileError(400, 'MOBILE_DUPLICATE_ID', 'Lore entry ids must be unique')
  return {
    schemaVersion: MOBILE_SCHEMA_VERSION,
    id: existing?.id ?? newId('lorebook'),
    name,
    description: boundedString(input.description ?? '', 'description', 4000, { optional: true }),
    entries,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }
}

const MEMORY_TYPES = new Set(['fact', 'preference', 'event', 'relation', 'other'])

export function normalizeMemory(input, existing, now = new Date().toISOString()) {
  if (!isPlainObject(input)) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'Memory must be an object')
  const content = boundedString(input.content, 'content', 8000, { trim: true }).trim()
  if (!content) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'content is required')
  return {
    schemaVersion: MOBILE_SCHEMA_VERSION,
    id: existing?.id ?? newId('mem'),
    type: MEMORY_TYPES.has(input.type) ? input.type : 'fact',
    content,
    keywords: boundedStringArray(input.keywords ?? [], 'keywords', { maxItems: 64, maxLength: 100 }).map(value => value.trim()).filter(Boolean),
    importance: Number.isFinite(input.importance) ? Math.max(0, Math.min(100, Math.trunc(input.importance))) : 50,
    pinned: bool(input.pinned, existing?.pinned ?? false),
    archived: bool(input.archived, existing?.archived ?? false),
    characterId: input.characterId === undefined ? existing?.characterId ?? null : nullableId(input.characterId, 'characterId'),
    sourceChatId: input.sourceChatId === undefined ? existing?.sourceChatId ?? null : nullableId(input.sourceChatId, 'sourceChatId'),
    sourceNodeIds: input.sourceNodeIds === undefined ? existing?.sourceNodeIds ?? [] : boundedStringArray(input.sourceNodeIds, 'sourceNodeIds', { maxItems: 128, maxLength: 80 }),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }
}

const EFFORTS = new Set(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
const ROLES = new Set(['system', 'user', 'assistant'])
const MARKERS = new Set(['chat_history', 'lorebook', 'memory', 'summary'])

export function normalizePromptModule(module, index = 0) {
  if (!isPlainObject(module)) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'Prompt module must be an object')
  const id = module.id === undefined ? newId('prompt') : assertId(module.id, 'prompt.id')
  return {
    id,
    name: boundedString(module.name ?? `Prompt ${index + 1}`, 'prompt.name', 120, { optional: true }),
    role: ROLES.has(module.role) ? module.role : 'system',
    content: boundedString(module.content ?? '', 'prompt.content', 32000, { optional: true }),
    enabled: bool(module.enabled, true),
    order: Number.isFinite(module.order) ? Math.trunc(module.order) : index,
    ...(MARKERS.has(module.marker) ? { marker: module.marker } : {}),
  }
}

export function normalizePreset(input, existing, now = new Date().toISOString()) {
  if (!isPlainObject(input)) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'Preset must be an object')
  const name = boundedString(input.name, 'name', 200, { trim: true }).trim()
  if (!name) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'name is required')
  if (input.prompts !== undefined && !Array.isArray(input.prompts)) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'prompts must be an array')
  return {
    schemaVersion: MOBILE_SCHEMA_VERSION,
    id: existing?.id ?? newId('preset'),
    name,
    description: boundedString(input.description ?? '', 'description', 4000, { optional: true }),
    temperature: Number.isFinite(input.temperature) ? Math.max(0, Math.min(2, input.temperature)) : existing?.temperature ?? 0.7,
    topP: Number.isFinite(input.topP) ? Math.max(0, Math.min(1, input.topP)) : existing?.topP ?? 0.95,
    maxTokens: Number.isFinite(input.maxTokens) ? Math.max(16, Math.min(131072, Math.trunc(input.maxTokens))) : existing?.maxTokens ?? 2048,
    reasoningEffort: EFFORTS.has(input.reasoningEffort) ? input.reasoningEffort : existing?.reasoningEffort ?? 'off',
    historyDepth: Number.isFinite(input.historyDepth) ? Math.max(0, Math.min(200, Math.trunc(input.historyDepth))) : existing?.historyDepth ?? 30,
    maxContext: input.maxContext === null || input.maxContext === undefined ? existing?.maxContext ?? null
      : Math.max(512, Math.min(1048576, Math.trunc(input.maxContext))),
    authorNote: boundedString(input.authorNote ?? '', 'authorNote', 4000, { optional: true }),
    authorNoteDepth: Number.isFinite(input.authorNoteDepth) ? Math.max(0, Math.min(200, Math.trunc(input.authorNoteDepth))) : 4,
    prompts: (input.prompts ?? []).slice(0, 64).map((module, index) => normalizePromptModule(module, index)),
    default: bool(input.default, existing?.default ?? false),
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }
}

const REGEX_FLAGS = /^[gimsuy]*$/

export function normalizeRegexScript(input, existing, now = new Date().toISOString()) {
  if (!isPlainObject(input)) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'Regex script must be an object')
  const name = boundedString(input.name, 'name', 200, { trim: true }).trim()
  if (!name) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'name is required')
  const pattern = boundedString(input.pattern, 'pattern', 2000)
  const flags = boundedString(input.flags ?? 'g', 'flags', 8, { optional: true })
  if (!REGEX_FLAGS.test(flags) || new Set(flags).size !== flags.length) {
    throw mobileError(400, 'MOBILE_INVALID_REGEX', 'flags may only contain unique g i m s u y characters')
  }
  try { new RegExp(pattern, flags) } catch { throw mobileError(400, 'MOBILE_INVALID_REGEX', 'pattern is not a valid regular expression') }
  if (/(?:\\[1-9]|\(\?(?:[=!]|<[=!]))/.test(pattern)) {
    throw mobileError(400, 'MOBILE_UNSAFE_REGEX', 'Backreferences and lookaround are not allowed in mobile regex scripts')
  }
  return {
    schemaVersion: MOBILE_SCHEMA_VERSION,
    id: existing?.id ?? newId('regex'),
    name,
    pattern,
    flags,
    replacement: boundedString(input.replacement ?? '', 'replacement', 4000, { optional: true }),
    scope: input.scope === 'prompt' ? 'prompt' : 'output',
    enabled: bool(input.enabled, true),
    order: Number.isFinite(input.order) ? Math.trunc(input.order) : 0,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }
}

const DEFAULT_SETTINGS = {
  schemaVersion: 1,
  defaultModel: '',
  defaultPresetId: null,
  defaultPersonaId: null,
  defaultCharacterId: null,
  memoryEnabled: true,
  autoMemory: false,
  memoryTopK: 6,
  memoryBudget: 4000,
  historyDepth: 30,
  authorNote: '',
  streaming: true,
  haptics: true,
}

export function normalizeMobileSettings(patch, current = {}, now = new Date().toISOString()) {
  if (!isPlainObject(patch)) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'Settings must be an object')
  const next = { ...DEFAULT_SETTINGS, ...current }
  const allowed = new Set([
    'defaultModel', 'defaultPresetId', 'defaultPersonaId', 'defaultCharacterId', 'memoryEnabled',
    'autoMemory', 'memoryTopK', 'memoryBudget', 'historyDepth', 'authorNote', 'streaming', 'haptics',
  ])
  for (const [key, value] of Object.entries(patch)) {
    if (key === 'schemaVersion' || key === 'updatedAt') continue
    if (!allowed.has(key)) throw mobileError(400, 'MOBILE_INVALID_SETTINGS', `Unsupported mobile settings field: ${key}`)
    if (key === 'defaultModel') next[key] = boundedString(value ?? '', key, 300, { trim: true })
    else if (key === 'defaultPresetId' || key === 'defaultPersonaId' || key === 'defaultCharacterId') next[key] = nullableId(value, key)
    else if (key === 'authorNote') next[key] = boundedString(value ?? '', key, 8000)
    else if (key === 'memoryTopK') next[key] = boundedNumber(value, key, 0, 32, { integer: true })
    else if (key === 'memoryBudget') next[key] = boundedNumber(value, key, 0, 64000, { integer: true })
    else if (key === 'historyDepth') next[key] = boundedNumber(value, key, 0, 200, { integer: true })
    else if (typeof value !== 'boolean') throw mobileError(400, 'MOBILE_INVALID_SETTINGS', `${key} must be a boolean`)
    else next[key] = value
  }
  return { ...next, schemaVersion: 1, updatedAt: now }
}

export function normalizeAttachmentRef(value, store) {
  if (!isPlainObject(value) || typeof value.id !== 'string' || !/^[a-f0-9]{64}$/.test(value.id)) {
    throw mobileError(400, 'MOBILE_INVALID_ATTACHMENT', 'Attachment reference is invalid')
  }
  const file = store.readBlobSync(value.id)
  return {
    id: value.id, sha256: value.id,
    name: boundedString(value.name ?? '', 'name', 240, { optional: true }),
    mime: boundedString(value.mime ?? 'application/octet-stream', 'mime', 128, { optional: true }),
    size: file.size,
    ...(Number.isInteger(value.width) && value.width > 0 ? { width: value.width } : {}),
    ...(Number.isInteger(value.height) && value.height > 0 ? { height: value.height } : {}),
  }
}

export function normalizeSources(value) {
  if (value === undefined) return []
  if (!Array.isArray(value)) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'sources must be an array')
  return value.slice(0, 32).map((source, index) => {
    if (!isPlainObject(source)) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'Source must be an object')
    let url
    try { url = new URL(String(source.url ?? '')) } catch { throw mobileError(400, 'MOBILE_INVALID_FIELD', 'Source URL is invalid') }
    if (url.protocol !== 'https:') throw mobileError(400, 'MOBILE_INVALID_FIELD', 'Source URL must use HTTPS')
    return {
      index: Number.isInteger(source.index) ? source.index : index + 1,
      title: boundedString(source.title ?? '', 'source.title', 300, { optional: true }),
      url: url.href,
      ...(typeof source.snippet === 'string' ? { snippet: source.snippet.slice(0, 500) } : {}),
    }
  })
}

export function normalizeUsage(value) {
  if (!isPlainObject(value)) return undefined
  const out = {}
  for (const key of ['input', 'output', 'reasoning', 'total']) {
    if (Number.isFinite(value[key]) && value[key] >= 0) out[key] = Math.trunc(value[key])
  }
  return Object.keys(out).length ? out : undefined
}

export function normalizeNode(input, existing, store, now = new Date().toISOString()) {
  if (!isPlainObject(input)) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'Message node must be an object')
  const role = ['system', 'user', 'assistant'].includes(input.role) ? input.role : existing?.role ?? 'user'
  const state = ['done', 'streaming', 'cancelled', 'error'].includes(input.state) ? input.state : existing?.state ?? 'done'
  const attachments = input.attachments === undefined
    ? existing?.attachments ?? []
    : Array.isArray(input.attachments) ? input.attachments.slice(0, 16).map(value => normalizeAttachmentRef(value, store)) : null
  if (attachments === null) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'attachments must be an array')
  const error = input.error === undefined ? existing?.error ?? null
    : input.error === null ? null
      : isPlainObject(input.error)
        ? { code: boundedString(input.error.code ?? 'ERROR', 'error.code', 80, { optional: true }), message: boundedString(input.error.message ?? '', 'error.message', 2000, { optional: true }) }
        : null
  if (input.error !== undefined && input.error !== null && !isPlainObject(input.error)) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'error must be an object or null')
  return {
    id: existing?.id ?? newId('node'),
    parentId: input.parentId === undefined ? existing?.parentId ?? null : nullableId(input.parentId, 'parentId'),
    role,
    content: boundedString(input.content ?? existing?.content ?? '', 'content', 256000, { optional: true }),
    reasoning: boundedString(input.reasoning ?? existing?.reasoning ?? '', 'reasoning', 256000, { optional: true }),
    attachments,
    sources: input.sources === undefined ? existing?.sources ?? [] : normalizeSources(input.sources),
    state,
    model: input.model === undefined ? existing?.model ?? null : input.model === null ? null : boundedString(input.model, 'model', 300, { trim: true }),
    characterId: input.characterId === undefined ? existing?.characterId ?? null : nullableId(input.characterId, 'characterId'),
    reasoningEffort: input.reasoningEffort === undefined ? existing?.reasoningEffort ?? null
      : input.reasoningEffort === null ? null : boundedString(input.reasoningEffort, 'reasoningEffort', 32, { trim: true }),
    ...(normalizeUsage(input.usage ?? existing?.usage) ? { usage: normalizeUsage(input.usage ?? existing?.usage) } : {}),
    error,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  }
}

export function assertChatTree(chat) {
  const ids = new Map(chat.nodes.map(node => [node.id, node]))
  if (ids.size !== chat.nodes.length) throw mobileError(400, 'MOBILE_DUPLICATE_ID', 'Node ids must be unique')
  for (const node of chat.nodes) {
    if (node.parentId === node.id) throw mobileError(400, 'MOBILE_INVALID_TREE', 'A node cannot be its own parent')
    if (node.parentId !== null && !ids.has(node.parentId)) throw mobileError(400, 'MOBILE_INVALID_TREE', 'Parent node does not exist')
    const seen = new Set([node.id])
    let cursor = node.parentId
    while (cursor !== null) {
      if (seen.has(cursor)) throw mobileError(400, 'MOBILE_INVALID_TREE', 'Chat tree contains a cycle')
      seen.add(cursor)
      cursor = ids.get(cursor).parentId
    }
  }
  if (chat.activeLeafId !== null && !ids.has(chat.activeLeafId)) {
    throw mobileError(400, 'MOBILE_INVALID_TREE', 'activeLeafId does not reference a node')
  }
}

export function chatPath(chat, leafId = chat.activeLeafId) {
  const nodes = new Map(chat.nodes.map(node => [node.id, node]))
  const path = []
  const seen = new Set()
  let cursor = leafId
  while (cursor !== null && cursor !== undefined) {
    if (seen.has(cursor)) break
    seen.add(cursor)
    const node = nodes.get(cursor)
    if (!node) break
    path.push(node)
    cursor = node.parentId
  }
  return path.reverse()
}

export function createChatRecord(input, store, now = new Date().toISOString()) {
  if (!isPlainObject(input)) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'Chat input must be an object')
  const id = newId('chat')
  return {
    schemaVersion: MOBILE_SCHEMA_VERSION,
    id,
    title: boundedString(input.title ?? 'New Chat', 'title', 200, { optional: true, trim: true }) || 'New Chat',
    createdAt: now,
    updatedAt: now,
    lastMessageAt: now,
    model: input.model === undefined || input.model === null ? null : boundedString(input.model, 'model', 300, { trim: true }),
    characterId: nullableId(input.characterId, 'characterId'),
    characterIds: boundedStringArray(input.characterIds ?? [], 'characterIds', { maxItems: 32, maxLength: 80 }),
    personaId: nullableId(input.personaId, 'personaId'),
    lorebookIds: boundedStringArray(input.lorebookIds ?? [], 'lorebookIds', { maxItems: 32, maxLength: 80 }),
    presetId: nullableId(input.presetId, 'presetId'),
    regexScriptIds: boundedStringArray(input.regexScriptIds ?? [], 'regexScriptIds', { maxItems: 64, maxLength: 80 }),
    activeLeafId: null,
    nodes: [],
    pinned: bool(input.pinned, false),
    archived: bool(input.archived, false),
    folderId: nullableId(input.folderId, 'folderId'),
    tags: boundedStringArray(input.tags ?? [], 'tags', { maxItems: 32, maxLength: 64 }),
    summary: '',
    summaryUpdatedAt: null,
    authorNote: boundedString(input.authorNote ?? '', 'authorNote', 8000, { optional: true }),
    reasoningEffort: EFFORTS.has(input.reasoningEffort) ? input.reasoningEffort : null,
    meta: isPlainObject(input.meta) ? sanitizeExtensions(input.meta) : {},
  }
}

export function applyChatPatch(chat, patch, now = new Date().toISOString()) {
  if (!isPlainObject(patch)) throw mobileError(400, 'MOBILE_INVALID_FIELD', 'Chat patch must be an object')
  const next = structuredClone(chat)
  const simpleStrings = { title: 200, model: 300, authorNote: 8000 }
  for (const [key, max] of Object.entries(simpleStrings)) {
    if (patch[key] === undefined) continue
    if (patch[key] === null && key !== 'title') next[key] = null
    else next[key] = boundedString(patch[key], key, max, { trim: key !== 'authorNote' })
  }
  for (const key of ['characterId', 'personaId', 'presetId', 'folderId', 'activeLeafId']) {
    if (patch[key] !== undefined) next[key] = nullableId(patch[key], key)
  }
  for (const key of ['characterIds', 'lorebookIds', 'regexScriptIds', 'tags']) {
    if (patch[key] !== undefined) next[key] = boundedStringArray(patch[key], key, { maxItems: key === 'regexScriptIds' ? 64 : 32, maxLength: 80 })
  }
  for (const key of ['pinned', 'archived']) {
    if (patch[key] !== undefined) {
      if (typeof patch[key] !== 'boolean') throw mobileError(400, 'MOBILE_INVALID_FIELD', `${key} must be a boolean`)
      next[key] = patch[key]
    }
  }
  if (patch.reasoningEffort !== undefined) {
    if (patch.reasoningEffort === null) next.reasoningEffort = null
    else if (EFFORTS.has(patch.reasoningEffort)) next.reasoningEffort = patch.reasoningEffort
    else throw mobileError(400, 'MOBILE_INVALID_FIELD', 'reasoningEffort is invalid')
  }
  if (patch.meta !== undefined) next.meta = sanitizeExtensions(patch.meta)
  assertChatTree(next)
  next.updatedAt = now
  return next
}
