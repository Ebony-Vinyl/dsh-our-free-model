import fs from 'node:fs'
import path from 'node:path'
import {
  ACTIVE_WINDOW_MS, MAX_NAME, MAX_PREVIEW, MAX_PROMPT, MAX_TOOLS,
  addTokens, cleanMarkdown, closeQuietly, extractTaskPayload, firstMeaningfulLine, isRecord,
  normalizeAgentNode, normalizeTokens, openSqlite, parseTime, readJsonFile, safeAll,
  sanitizeText, sqliteTables, stripPromptWrappers, toolHint, walkFiles,
} from '../shared.mjs'

const MAX_SESSIONS = 24
const STORAGE_ID = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,199}$/

function safeStorageId(value) {
  return typeof value === 'string' && STORAGE_ID.test(value) && value !== '.' && value !== '..' ? value : ''
}

function isInside(base, target) {
  const relative = path.relative(path.resolve(base), path.resolve(target))
  return Boolean(relative) && !relative.startsWith('..') && !path.isAbsolute(relative)
}

function safeStorageDirectory(root, ...segments) {
  if (!segments.length || segments.some(segment => !safeStorageId(segment))) return ''
  let base
  try { base = fs.realpathSync(root) } catch { return '' }
  let cursor = base
  for (const segment of segments) {
    cursor = path.join(cursor, segment)
    try {
      const stat = fs.lstatSync(cursor)
      if (stat.isSymbolicLink() || !stat.isDirectory()) return ''
    } catch { return '' }
  }
  return isInside(base, cursor) ? cursor : ''
}

function readStoredJson(directory, name) {
  if (!name.endsWith('.json') || path.basename(name) !== name || name.includes('\\')) return null
  const file = path.join(directory, name)
  if (path.dirname(file) !== directory) return null
  try {
    const stat = fs.lstatSync(file)
    if (stat.isSymbolicLink() || !stat.isFile()) return null
  } catch {
    return null
  }
  return readJsonFile(file, 512 * 1024)
}

function parseJson(value) {
  if (isRecord(value)) return value
  if (typeof value !== 'string' || !value.trim()) return null
  try {
    const parsed = JSON.parse(value)
    return isRecord(parsed) ? parsed : null
  } catch {
    return null
  }
}

function sessionModel(raw) {
  if (typeof raw === 'string') {
    const parsed = parseJson(raw)
    if (parsed) return [parsed.providerID ?? parsed.provider, parsed.modelID ?? parsed.id ?? parsed.model].filter(Boolean).join('/')
    return raw.trim()
  }
  if (isRecord(raw)) return [raw.providerID ?? raw.provider, raw.modelID ?? raw.id ?? raw.model].filter(Boolean).join('/')
  return ''
}

function messageRole(data) {
  return String(data?.role ?? '').toLowerCase()
}

function messageModel(data) {
  return sessionModel(data?.model ?? { providerID: data?.providerID, modelID: data?.modelID ?? data?.modelId })
}

function messageTime(data) {
  return parseTime(data?.time?.created ?? data?.time?.completed ?? data?.time)
}

function normalizePart(part) {
  if (!isRecord(part)) return null
  if (typeof part.kind === 'string' && ['text', 'reasoning', 'tool', 'step'].includes(part.kind)) return part
  if (part.type === 'text' && typeof part.text === 'string') return { kind: 'text', text: part.text }
  if (part.type === 'reasoning') return { kind: 'reasoning', text: typeof part.text === 'string' ? part.text : '' }
  if (part.type === 'tool') {
    const state = isRecord(part.state) ? part.state : {}
    const name = String(part.tool ?? state.tool ?? part.name ?? 'tool')
    const status = String(state.status ?? part.status ?? '').toLowerCase()
    return {
      kind: 'tool',
      name,
      hint: toolHint(name, state.input ?? part.input ?? part.args ?? ''),
      status: ['error', 'failed'].includes(status) ? 'error' : ['running', 'pending', 'streaming'].includes(status) ? 'running' : 'done',
      at: parseTime(part.time?.start ?? part.time?.created ?? state.time?.start),
    }
  }
  if (part.type === 'step-finish') return { kind: 'step' }
  return null
}

function buildOpenCodeNode({ row, firstMessages, lastMessages, firstParts, lastParts, sessionParts, runtime, now, mtimeMs }) {
  const id = String(row.id)
  const firstUser = firstMessages.find(message => messageRole(message.data) === 'user')
  const lastAssistant = lastMessages.find(message => messageRole(message.data) === 'assistant')
  const promptText = firstParts.filter(part => part.kind === 'text').map(part => part.text).join('\n\n')
  const prompt = sanitizeText(extractTaskPayload(stripPromptWrappers(promptText)), MAX_PROMPT).trim()
  const assistantText = lastParts.filter(part => part.kind === 'text').map(part => part.text).reverse().join('\n\n')
  const lastAssistantText = assistantText.trim() || String(lastAssistant?.data?.summary ?? '').trim()
  const openTool = [...lastParts, ...sessionParts].map(normalizePart).filter(Boolean).find(part => part.kind === 'tool' && part.status === 'running')
  const latestTools = []
  const seen = new Set()
  for (const raw of [...sessionParts, ...lastParts]) {
    const part = normalizePart(raw)
    if (!part || part.kind !== 'tool') continue
    const key = `${part.name}:${part.at}:${part.hint}`
    if (seen.has(key)) continue
    seen.add(key)
    latestTools.push({ name: part.name, ...(part.hint ? { hint: part.hint } : {}), status: part.status, ...(part.at ? { at: part.at } : {}) })
    if (latestTools.length >= MAX_TOOLS) break
  }
  let tokens = normalizeTokens({
    input_tokens: row.tokens_input,
    output_tokens: row.tokens_output,
    reasoning_tokens: row.tokens_reasoning,
    cache_read_input_tokens: row.tokens_cache_read,
    cache_creation_input_tokens: row.tokens_cache_write,
  })
  if (!tokens) {
    for (const message of [...lastMessages].reverse()) {
      tokens = addTokens(tokens, message.data?.tokens)
    }
  }
  const createdAt = Number(row.time_created) || messageTime(firstUser?.data) || mtimeMs || now
  const updatedAt = Number(row.time_updated) || messageTime(lastMessages[0]?.data) || mtimeMs || now
  const lastRole = messageRole(lastMessages[0]?.data)
  const recent = mtimeMs ? now - mtimeMs <= ACTIVE_WINDOW_MS : updatedAt >= now - ACTIVE_WINDOW_MS
  const errorMessage = lastMessages.find(message => message.data?.error)?.data?.error
  let status
  if (runtime) status = openTool ? 'waiting' : 'running'
  else if (errorMessage) status = 'failed'
  else if (openTool && recent) status = 'waiting'
  else if (lastRole === 'user' && recent) status = 'running'
  else if (lastAssistantText || lastRole === 'assistant') status = 'done'
  else if (row.time_archived) status = 'done'
  else status = recent ? 'running' : 'interrupted'
  const lastAssistantAt = messageTime(lastAssistant?.data) || updatedAt
  const startedAt = createdAt
  const endedAt = ['done', 'failed', 'interrupted'].includes(status) ? Math.max(updatedAt, lastAssistantAt) : null
  const model = messageModel(lastAssistant?.data) || messageModel(lastMessages[0]?.data) || sessionModel(row.model) || messageModel(firstUser?.data) || 'unknown'
  const title = typeof row.title === 'string' && row.title.trim() ? row.title.trim() : ''
  const name = title || firstMeaningfulLine(prompt, MAX_NAME) || 'OpenCode session'
  let activity
  if (status === 'failed') activity = { kind: 'failed', ...(typeof errorMessage === 'string' ? { label: sanitizeText(errorMessage, 160).trim() } : {}) }
  else if (status === 'interrupted') activity = { kind: 'interrupted' }
  else if (status === 'done') activity = { kind: 'done', ...(endedAt ? { at: endedAt } : {}) }
  else if (openTool) activity = { kind: 'tool', tool: openTool.name, ...(openTool.hint ? { hint: openTool.hint } : {}), ...(openTool.at ? { at: openTool.at } : {}) }
  else if (lastParts.some(part => part.type === 'reasoning') || lastMessages.some(message => message.data?.role === 'assistant' && message.data?.finish === undefined)) activity = { kind: 'thinking' }
  else activity = { kind: 'responding' }
  return normalizeAgentNode({
    id: `opencode:${id}`,
    parentId: row.parent_id ? `opencode:${row.parent_id}` : null,
    rootId: `opencode:${row.rootId || row.parent_id || id}`,
    projectKey: row.directory || '',
    name, role: row.parent_id ? 'subagent' : 'main', agentType: row.agent ? String(row.agent) : row.parent_id ? 'subagent' : 'main',
    source: 'opencode', agent: 'opencode', agentName: 'OpenCode', capability: 'sessions',
    model: model || 'unknown', status, activity, prompt,
    preview: cleanMarkdown(lastAssistantText, MAX_PREVIEW),
    startedAt, endedAt, durationMs: endedAt ? Math.max(0, endedAt - startedAt) : null,
    tokens, tools: latestTools, toolCount: latestTools.length,
    depth: row.parent_id ? 1 : 0,
    updatedAt,
  }, { source: 'opencode', agent: 'opencode', agentName: 'OpenCode' })
}

function recentPartRows(db, sessionId, limit = 60) {
  return safeAll(db, 'SELECT data FROM part WHERE session_id = ? ORDER BY time_created DESC LIMIT ?', sessionId, limit)
    .map(row => parseJson(row.data)).filter(isRecord)
}

function collectOpenCodeDb(db, context) {
  const tables = new Set(sqliteTables(db))
  if (!tables.has('session') || !tables.has('message') || !tables.has('part')) return null
  const sessionColumns = new Set(safeAll(db, 'pragma table_info(session)').map(row => row.name))
  const wanted = ['id', 'parent_id', 'title', 'directory', 'time_created', 'time_updated', 'tokens_input', 'tokens_output', 'tokens_reasoning', 'tokens_cache_read', 'tokens_cache_write', 'agent', 'model', 'time_archived']
    .filter(name => sessionColumns.has(name))
  const rows = safeAll(db, `SELECT ${wanted.join(', ')} FROM session ORDER BY time_updated DESC LIMIT 1500`)
  if (!rows.length) return { nodes: [], found: true }
  const byId = new Map(rows.map(row => [String(row.id), row]))
  const rootCache = new Map()
  const rootOf = id => {
    if (rootCache.has(id)) return rootCache.get(id)
    const seen = new Set()
    let cursor = id
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor)
      const row = byId.get(cursor)
      if (!row || !row.parent_id || !byId.has(String(row.parent_id))) break
      cursor = String(row.parent_id)
    }
    rootCache.set(id, cursor)
    return cursor
  }
  const cap = Math.min(MAX_SESSIONS, Math.max(8, Math.ceil((context.limit ?? 120) * 0.35)))
  const cutoff = context.now - (context.windowHours ?? 72) * 3_600_000
  const fresh = rows.filter(row => (Number(row.time_updated) || 0) >= cutoff)
  const selected = (fresh.length ? fresh : rows).slice(0, cap)
  const nodes = []
  for (const row of selected) {
    const rowWithRoot = { ...row, rootId: rootOf(String(row.id)) }
    const firstMessages = safeAll(db, 'SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created ASC LIMIT 6', String(row.id))
      .map(message => ({ id: String(message.id), data: parseJson(message.data) })).filter(message => isRecord(message.data))
    const lastMessages = safeAll(db, 'SELECT id, data FROM message WHERE session_id = ? ORDER BY time_created DESC LIMIT 12', String(row.id))
      .map(message => ({ id: String(message.id), data: parseJson(message.data) })).filter(message => isRecord(message.data))
    const firstUser = firstMessages.find(message => messageRole(message.data) === 'user')
    const lastAssistant = lastMessages.find(message => messageRole(message.data) === 'assistant')
    const firstParts = firstUser ? safeAll(db, 'SELECT data FROM part WHERE message_id = ? ORDER BY time_created ASC LIMIT 30', firstUser.id).map(part => normalizePart(parseJson(part.data))).filter(Boolean) : []
    const lastParts = lastAssistant ? safeAll(db, 'SELECT data FROM part WHERE message_id = ? ORDER BY time_created ASC LIMIT 60', lastAssistant.id).map(part => normalizePart(parseJson(part.data))).filter(Boolean) : []
    const sessionParts = recentPartRows(db, String(row.id), 60)
    const mtimeMs = Number(row.time_updated) || 0
    nodes.push(buildOpenCodeNode({ row: rowWithRoot, firstMessages, lastMessages, firstParts, lastParts, sessionParts, runtime: false, now: context.now, mtimeMs }))
  }
  return { nodes, found: true }
}

function collectOpenCodeStorage(context) {
  const roots = [
    path.join(context.home, '.local', 'share', 'opencode', 'storage'),
    context.env?.APPDATA ? path.join(context.env.APPDATA, 'opencode', 'storage') : null,
    path.join(context.home, '.opencode', 'storage'),
    context.dataDir ? path.join(context.dataDir, 'clients', 'opencode', 'storage') : null,
  ].filter(Boolean)
  const sessionFiles = []
  for (const root of roots) {
    const dir = path.join(root, 'session')
    if (!fs.existsSync(dir)) continue
    walkFiles(dir, name => name.endsWith('.json'), sessionFiles, 0, 800)
  }
  if (!sessionFiles.length) return { nodes: [], found: roots.some(root => fs.existsSync(root)) }
  const capped = sessionFiles.map(file => {
    let mtimeMs = 0
    try { mtimeMs = fs.statSync(file).mtimeMs } catch { /* ignore */ }
    return { file, mtimeMs }
  }).sort((left, right) => right.mtimeMs - left.mtimeMs).slice(0, 120)
  const nodes = []
  for (const { file, mtimeMs } of capped) {
    const session = readJsonFile(file, 512 * 1024)
    const sessionId = isRecord(session) ? safeStorageId(session.id) : ''
    if (!isRecord(session) || !sessionId) continue
    const storageRoot = roots.find(root => isInside(path.join(root, 'session'), file))
    const messageDir = storageRoot ? safeStorageDirectory(storageRoot, 'message', sessionId) : ''
    const messageFiles = messageDir ? fs.readdirSync(messageDir).filter(name => name.endsWith('.json')).slice(0, 60) : []
    const messages = messageFiles.map(name => readStoredJson(messageDir, name)).filter(isRecord)
      .map(data => ({ data, id: data.id, time: parseTime(data.time?.created) }))
      .sort((left, right) => left.time - right.time)
    const firstMessages = messages.slice(0, 6)
    const lastMessages = messages.slice(-12).reverse()
    const readParts = message => {
      const messageId = safeStorageId(message?.id)
      const dir = storageRoot && messageId ? safeStorageDirectory(storageRoot, 'part', messageId) : ''
      if (!dir) return []
      return fs.readdirSync(dir).filter(name => name.endsWith('.json')).slice(0, 60)
        .map(name => readStoredJson(dir, name)).filter(isRecord)
    }
    const firstUser = firstMessages.find(message => messageRole(message.data) === 'user')
    const lastAssistant = lastMessages.find(message => messageRole(message.data) === 'assistant')
    const firstParts = readParts(firstUser)
    const lastParts = readParts(lastAssistant)
    const sessionParts = lastMessages.flatMap(readParts).slice(-80)
    nodes.push(buildOpenCodeNode({
      row: {
        id: session.id, parent_id: session.parentID ?? session.parent_id ?? null,
        rootId: session.parentID ?? session.id, title: session.title, directory: session.directory,
        time_created: parseTime(session.time?.created), time_updated: parseTime(session.time?.updated),
        tokens_input: session.tokens?.input, tokens_output: session.tokens?.output, tokens_reasoning: session.tokens?.reasoning,
        tokens_cache_read: session.tokens?.cache?.read, tokens_cache_write: session.tokens?.cache?.write,
        agent: session.agent, model: session.model,
      },
      firstMessages, lastMessages, firstParts: firstParts.map(normalizePart).filter(Boolean),
      lastParts: lastParts.map(normalizePart).filter(Boolean),
      sessionParts: sessionParts.map(normalizePart).filter(Boolean),
      runtime: false, now: context.now, mtimeMs,
    }))
  }
  return { nodes, found: true }
}

export default {
  id: 'opencode',
  name: 'OpenCode',
  kind: 'cli',
  agent: 'opencode',
  capability: 'sessions',
  scan(context) {
    const dbFiles = [
      path.join(context.home, '.local', 'share', 'opencode', 'opencode.db'),
      context.env?.APPDATA ? path.join(context.env.APPDATA, 'opencode', 'opencode.db') : null,
      path.join(context.home, '.opencode', 'opencode.db'),
      context.dataDir ? path.join(context.dataDir, 'clients', 'opencode', 'opencode.db') : null,
    ].filter(Boolean)
    let found = false
    for (const file of dbFiles) {
      const db = openSqlite(file)
      if (!db) continue
      found = true
      try {
        const result = collectOpenCodeDb(db, context)
        if (result?.nodes?.length) return { nodes: result.nodes, edges: [], found: true }
      } finally {
        closeQuietly(db)
      }
    }
    const storage = collectOpenCodeStorage(context)
    return { nodes: storage.nodes, edges: [], found: found || storage.found }
  },
}
