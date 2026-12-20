import { randomUUID } from 'node:crypto'
import { LocalHubError, isRecord, publicJson } from '../contracts.mjs'

export const KINDS = Object.freeze(['fact', 'preference', 'decision', 'procedure', 'note'])
export const SCOPES = Object.freeze(['global', 'project'])
export const SOURCE_TYPES = Object.freeze(['manual', 'workflow', 'chat', 'import', 'distill'])
export const MAX_ENTRIES = 5000
export const MAX_STORE_BYTES = 16 * 1024 * 1024
export const MAX_TEXT = 8000
export const MAX_TAGS = 16
export const MAX_TAG = 32
export const MAX_PROJECT = 120
export const MAX_VECTOR_DIMENSION = 512

const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/

export const invalid = (reason = 'INVALID_INPUT') => {
  throw new LocalHubError('LH_INVALID_INPUT', 400, undefined, { reason })
}
export const tooLarge = (reason = 'MEMORY_LIMIT') => {
  throw new LocalHubError('LH_BODY_TOO_LARGE', 413, undefined, { reason })
}
export const notFound = () => { throw new LocalHubError('LH_NOT_FOUND', 404) }

export function assertKeys(value, keys, reason = 'INVALID_INPUT') {
  if (!isRecord(value) || Object.keys(value).some(key => !keys.includes(key))) invalid(reason)
  return value
}

export function uuid(value, reason = 'INVALID_ID') {
  if (typeof value !== 'string' || !UUID.test(value)) invalid(reason)
  return value.toLowerCase()
}

export function cleanText(value, { min = 1, max = MAX_TEXT, reason = 'INVALID_TEXT' } = {}) {
  if (typeof value !== 'string') invalid(reason)
  const text = value.trim()
  if (text.length < min || text.length > max || CONTROL.test(text)) invalid(reason)
  return text
}

export function cleanProject(value) {
  if (value === undefined || value === null) return undefined
  if (typeof value !== 'string') invalid('INVALID_PROJECT')
  const project = value.trim()
  if (!project) return undefined
  if (project.length > MAX_PROJECT || CONTROL.test(project) || project.includes('\\')
    || /^[a-zA-Z]:/.test(project) || project.split('/').includes('..')) invalid('INVALID_PROJECT')
  return project
}

export function cleanKind(value, fallback = 'note') {
  if (value === undefined) return fallback
  if (!KINDS.includes(value)) invalid('INVALID_KIND')
  return value
}

export function cleanScope(value, fallback = 'global') {
  if (value === undefined) return fallback
  if (!SCOPES.includes(value)) invalid('INVALID_SCOPE')
  return value
}

export function cleanTags(value) {
  if (value === undefined) return []
  if (!Array.isArray(value) || value.length > MAX_TAGS) invalid('INVALID_TAGS')
  const tags = [], seen = new Set()
  for (const item of value) {
    if (typeof item !== 'string') invalid('INVALID_TAGS')
    const tag = item.trim()
    if (!tag || tag.length > MAX_TAG || CONTROL.test(tag)) invalid('INVALID_TAGS')
    const key = tag.toLowerCase()
    if (!seen.has(key)) { seen.add(key); tags.push(tag) }
  }
  return tags
}

export function cleanImportance(value) {
  if (value === undefined) return 0.5
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) invalid('INVALID_IMPORTANCE')
  return value
}

export function cleanBoolean(value, fallback = false, reason = 'INVALID_BOOLEAN') {
  if (value === undefined) return fallback
  if (typeof value !== 'boolean') invalid(reason)
  return value
}

export function cleanTime(value, fallback, reason = 'INVALID_TIME') {
  if (value === undefined) return fallback
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) invalid(reason)
  return new Date(Date.parse(value)).toISOString()
}

export function cleanSource(value, fallbackType = 'manual') {
  if (value === undefined) return { type: fallbackType }
  if (!isRecord(value) || Object.keys(value).some(key => !['type', 'ref'].includes(key))) invalid('INVALID_SOURCE')
  if (!SOURCE_TYPES.includes(value.type)) invalid('INVALID_SOURCE')
  let ref
  if (value.ref !== undefined) {
    if (typeof value.ref !== 'string') invalid('INVALID_SOURCE')
    ref = value.ref.trim()
    if (!ref || ref.length > 200 || CONTROL.test(ref) || /^(?:[a-z]:\\|\/(?:[^/]|$)|https?:\/\/(?:localhost|127\.))/i.test(ref)) invalid('INVALID_SOURCE')
  }
  return ref ? { type: value.type, ref } : { type: value.type }
}

export function cleanModel(value) {
  if (value === undefined) return undefined
  if (typeof value !== 'string') invalid('INVALID_MODEL')
  const model = value.trim()
  if (!model || model.length > 200 || CONTROL.test(model) || /[\r\n]/.test(model)) invalid('INVALID_MODEL')
  try { publicJson({ model }) } catch { invalid('INVALID_MODEL') }
  return model
}

export function assertPublicEntry(entry) {
  try {
    publicJson({
      id: entry.id, text: entry.text, kind: entry.kind, scope: entry.scope,
      ...(entry.project === undefined ? {} : { project: entry.project }),
      tags: entry.tags, importance: entry.importance, pinned: entry.pinned, archived: entry.archived,
      source: entry.source, createdAt: entry.createdAt, updatedAt: entry.updatedAt,
      ...(entry.lastUsedAt === undefined ? {} : { lastUsedAt: entry.lastUsedAt }),
      useCount: entry.useCount,
    }, { maxBytes: 64 * 1024 })
  } catch {
    invalid('UNSAFE_MEMORY_TEXT')
  }
}

export function view(entry) {
  return {
    id: entry.id, text: entry.text, kind: entry.kind, scope: entry.scope,
    ...(entry.project === undefined ? {} : { project: entry.project }),
    tags: [...entry.tags], importance: entry.importance, pinned: entry.pinned, archived: entry.archived,
    source: { ...entry.source }, createdAt: entry.createdAt, updatedAt: entry.updatedAt,
    ...(entry.lastUsedAt === undefined ? {} : { lastUsedAt: entry.lastUsedAt }), useCount: entry.useCount,
  }
}

export function parseVector(value) {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_VECTOR_DIMENSION
    || value.some(item => typeof item !== 'number' || !Number.isFinite(item))
    || !value.some(item => item !== 0)) return null
  return value.slice()
}

export function parseCreate(input, { now, source } = {}) {
  assertKeys(input, ['text', 'kind', 'scope', 'project', 'tags', 'importance', 'pinned', 'source'])
  const scope = cleanScope(input.scope, 'global')
  const project = scope === 'project' ? cleanProject(input.project) : undefined
  if (scope === 'project' && project === undefined) invalid('INVALID_PROJECT')
  const entry = {
    id: randomUUID(),
    text: cleanText(input.text),
    kind: cleanKind(input.kind, 'note'),
    scope,
    ...(project === undefined ? {} : { project }),
    tags: cleanTags(input.tags),
    importance: cleanImportance(input.importance),
    pinned: cleanBoolean(input.pinned, false, 'INVALID_PINNED'),
    archived: false,
    source: source === undefined ? cleanSource(input.source, 'manual') : cleanSource(source),
    createdAt: now,
    updatedAt: now,
    useCount: 0,
  }
  assertPublicEntry(entry)
  return entry
}

export function parseUpdate(input, existing, { now } = {}) {
  assertKeys(input, ['expectedUpdatedAt', 'text', 'kind', 'scope', 'project', 'tags', 'importance', 'pinned', 'archived'])
  if (input.expectedUpdatedAt !== undefined && input.expectedUpdatedAt !== existing.updatedAt) {
    throw new LocalHubError('LH_BUSY', 409, undefined, { reason: 'STALE_UPDATE' })
  }
  const mutable = ['text', 'kind', 'scope', 'project', 'tags', 'importance', 'pinned', 'archived']
  if (!mutable.some(key => Object.hasOwn(input, key))) invalid('EMPTY_UPDATE')
  const next = {
    ...existing,
    text: Object.hasOwn(input, 'text') ? cleanText(input.text) : existing.text,
    kind: Object.hasOwn(input, 'kind') ? cleanKind(input.kind) : existing.kind,
    scope: Object.hasOwn(input, 'scope') ? cleanScope(input.scope) : existing.scope,
    tags: Object.hasOwn(input, 'tags') ? cleanTags(input.tags) : existing.tags,
    importance: Object.hasOwn(input, 'importance') ? cleanImportance(input.importance) : existing.importance,
    pinned: Object.hasOwn(input, 'pinned') ? cleanBoolean(input.pinned, false, 'INVALID_PINNED') : existing.pinned,
    archived: Object.hasOwn(input, 'archived') ? cleanBoolean(input.archived, false, 'INVALID_ARCHIVED') : existing.archived,
    updatedAt: now,
  }
  if (Object.hasOwn(input, 'project')) {
    const project = cleanProject(input.project)
    if (project === undefined) delete next.project
    else next.project = project
  }
  if (next.scope === 'global') delete next.project
  else if ((Object.hasOwn(input, 'scope') || Object.hasOwn(input, 'project')) && !next.project) invalid('INVALID_PROJECT')
  if (next.text !== existing.text) delete next.vector
  assertPublicEntry(next)
  return next
}

export function parseImportEntry(input, { now, defaultSource = 'import', legacyProjectFallback = false } = {}) {
  assertKeys(input, ['id', 'text', 'kind', 'scope', 'project', 'tags', 'importance', 'pinned', 'archived',
    'source', 'createdAt', 'updatedAt', 'lastUsedAt', 'useCount'])
  const id = input.id === undefined ? randomUUID() : uuid(input.id)
  const createdAt = cleanTime(input.createdAt, now)
  const updatedAt = cleanTime(input.updatedAt, createdAt)
  const lastUsedAt = input.lastUsedAt === undefined ? undefined : cleanTime(input.lastUsedAt)
  const scope = cleanScope(input.scope, 'global')
  const project = scope === 'project' ? cleanProject(input.project) : undefined
  if (scope === 'project' && project === undefined && !legacyProjectFallback) invalid('INVALID_PROJECT')
  if (input.useCount !== undefined && (!Number.isSafeInteger(input.useCount) || input.useCount < 0 || input.useCount > 1_000_000_000)) {
    invalid('INVALID_USE_COUNT')
  }
  const entry = {
    id,
    text: cleanText(input.text),
    kind: cleanKind(input.kind, 'note'),
    scope: scope === 'project' && project === undefined ? 'global' : scope,
    ...(project === undefined ? {} : { project }),
    tags: cleanTags(input.tags),
    importance: cleanImportance(input.importance),
    pinned: cleanBoolean(input.pinned, false, 'INVALID_PINNED'),
    archived: cleanBoolean(input.archived, false, 'INVALID_ARCHIVED'),
    source: cleanSource(input.source, defaultSource),
    createdAt,
    updatedAt,
    ...(lastUsedAt === undefined ? {} : { lastUsedAt }),
    useCount: input.useCount ?? 0,
  }
  assertPublicEntry(entry)
  return entry
}

export function normalizeText(value) {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/g, ' ').trim()
}
