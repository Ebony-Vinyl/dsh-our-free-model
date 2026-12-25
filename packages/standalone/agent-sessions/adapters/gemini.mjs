import fs from 'node:fs'
import path from 'node:path'
import {
  ACTIVE_WINDOW_MS, MAX_NAME, MAX_PREVIEW, MAX_PROMPT, MAX_TOOLS,
  addTokens, cleanMarkdown, collectRecentFiles, closeQuietly, contentText, firstMeaningfulLine, isRecord,
  normalizeAgentNode, openSqlite, parseTime, readJsonFile, safeAll, sanitizeText,
  sqliteTables, stripPromptWrappers, toolHint,
} from '../shared.mjs'

function readTextSmall(file) {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size > 64 * 1024) return ''
    return fs.readFileSync(file, 'utf8').trim()
  } catch {
    return ''
  }
}

function projectMapping(tempRoot) {
  const map = new Map()
  const candidates = [
    path.join(tempRoot, 'projects.json'),
    path.join(path.dirname(tempRoot), 'projects.json'),
  ]
  for (const file of candidates) {
    const raw = readJsonFile(file, 1024 * 1024)
    if (!raw) continue
    if (isRecord(raw.projects) && isRecord(raw.projects)) {
      for (const [hash, value] of Object.entries(raw.projects)) {
        if (typeof value === 'string') map.set(hash, value)
        else if (isRecord(value) && typeof value.path === 'string') map.set(hash, value.path)
      }
    } else if (isRecord(raw)) {
      for (const [hash, value] of Object.entries(raw)) {
        if (typeof value === 'string') map.set(hash, value)
        else if (isRecord(value) && typeof value.path === 'string') map.set(hash, value.path)
      }
    } else if (Array.isArray(raw)) {
      for (const row of raw) {
        if (isRecord(row) && typeof row.hash === 'string' && typeof row.path === 'string') map.set(row.hash, row.path)
      }
    }
  }
  return map
}

function chatProjectCwd(file, projectHash, mapping) {
  const hashDir = path.dirname(path.dirname(file))
  const marker = readTextSmall(path.join(hashDir, '.project_root'))
  if (marker) return marker.split(/\r?\n/)[0].trim()
  const legacyMarker = readTextSmall(path.join(path.dirname(file), '.project_root'))
  if (legacyMarker) return legacyMarker.split(/\r?\n/)[0].trim()
  if (projectHash && mapping.has(projectHash)) return mapping.get(projectHash)
  return ''
}

export function parseChatJson(raw, { source, agent, agentName, filePath, mtimeMs, now, cwd = '' }) {
  if (!isRecord(raw)) return null
  const sessionId = String(raw.sessionId ?? raw.session_id ?? raw.id ?? path.basename(filePath).replace(/\.json$/i, ''))
  const messages = Array.isArray(raw.messages) ? raw.messages : Array.isArray(raw.history) ? raw.history : []
  if (!messages.length) return null
  let prompt = ''
  let lastAssistantText = ''
  let lastRole = ''
  let lastAt = 0
  let firstAt = 0
  let model = String(raw.model ?? '').trim()
  let tokens = null
  let toolCount = 0
  const tools = []
  let failedMessage = ''
  for (let index = 0; index < messages.length; index++) {
    const message = messages[index]
    if (!isRecord(message)) continue
    const at = parseTime(message.timestamp ?? message.time ?? message.createdAt)
    if (at) {
      if (!firstAt || at < firstAt) firstAt = at
      if (at > lastAt) lastAt = at
    }
    const type = String(message.type ?? message.role ?? '').toLowerCase()
    if (message.model) {
      const nextModel = typeof message.model === 'string' ? message.model : String(message.model.id ?? message.model.name ?? '')
      if (nextModel) model = nextModel
    }
    if (['user', 'human'].includes(type)) {
      const text = stripPromptWrappers(contentText(message.content) || (typeof message.text === 'string' ? message.text : ''))
      if (!prompt && text.trim()) prompt = text
      lastRole = 'user'
    } else if (['gemini', 'assistant', 'model', 'ai'].includes(type)) {
      const text = contentText(message.content) || (typeof message.text === 'string' ? message.text : '')
      if (text.trim()) lastAssistantText = text
      const usage = message.tokens ?? message.usageMetadata ?? message.usage
      if (usage) tokens = addTokens(tokens, {
        input_tokens: usage.input ?? usage.input_tokens ?? usage.promptTokenCount,
        output_tokens: usage.output ?? usage.output_tokens ?? usage.candidatesTokenCount,
        reasoning_tokens: usage.thoughts ?? usage.reasoning ?? usage.thoughtsTokenCount,
        cache_read_input_tokens: usage.cached ?? usage.cachedContentTokenCount,
        total_tokens: usage.total ?? usage.total_tokens ?? usage.totalTokenCount,
      })
      const calls = Array.isArray(message.toolCalls) ? message.toolCalls : Array.isArray(message.functionCalls) ? message.functionCalls : []
      for (const call of calls) {
        if (!isRecord(call)) continue
        toolCount++
        const name = String(call.name ?? call.tool ?? 'tool')
        const status = call.status === 'error' || call.error ? 'error'
          : ['running', 'pending', 'streaming'].includes(String(call.status ?? '').toLowerCase()) ? 'running'
            : call.result !== undefined || call.response !== undefined || call.status === 'completed' ? 'done' : 'running'
        tools.push({ name, hint: toolHint(name, call.args ?? call.arguments ?? call.input ?? ''), status, at })
      }
      lastRole = 'assistant'
    } else if (['error'].includes(type)) {
      failedMessage = sanitizeText(message.content ?? message.text ?? 'error', 200).trim()
      lastRole = 'error'
    }
  }
  const age = mtimeMs ? Math.max(0, now - mtimeMs) : 0
  const recent = mtimeMs > 0 && age <= ACTIVE_WINDOW_MS
  const openTool = tasksWhere(tools, tool => tool.status === 'running')
  let status
  if (failedMessage || lastRole === 'error') status = 'failed'
  else if (openTool.length) status = recent ? 'waiting' : 'interrupted'
  else if (lastRole === 'user') status = recent ? 'running' : 'interrupted'
  else if (lastAssistantText || lastRole === 'assistant') status = 'done'
  else status = recent ? 'running' : 'interrupted'
  const startedAt = parseTime(raw.startTime ?? raw.start_time ?? raw.createdAt) || firstAt || mtimeMs || now
  const endedAt = parseTime(raw.lastUpdated ?? raw.last_updated ?? raw.updatedAt) || lastAt || mtimeMs || now
  const cleanPrompt = sanitizeText(prompt || path.basename(filePath, '.json'), MAX_PROMPT).trim()
  const name = firstMeaningfulLine(cleanPrompt, MAX_NAME) || agentName
  let activity
  if (status === 'failed') activity = { kind: 'failed', ...(failedMessage ? { label: failedMessage } : {}) }
  else if (status === 'interrupted') activity = { kind: 'interrupted', ...(endedAt ? { at: endedAt } : {}) }
  else if (status === 'done') activity = { kind: 'done', ...(endedAt ? { at: endedAt } : {}) }
  else if (openTool.length) activity = { kind: 'tool', tool: openTool.at(-1).name, ...(openTool.at(-1).hint ? { hint: openTool.at(-1).hint } : {}) }
  else activity = { kind: lastRole === 'user' ? 'thinking' : 'responding', ...(lastAt ? { at: lastAt } : {}) }
  return normalizeAgentNode({
    id: `${agent}:${sessionId}`,
    parentId: raw.parentId ? `${agent}:${raw.parentId}` : null,
    rootId: `${agent}:${raw.parentId ?? sessionId}`,
    projectKey: cwd || (raw.projectHash ? `opaque:${agent}:${raw.projectHash}` : ''),
    projectName: cwd ? undefined : agentName,
    name, role: raw.parentId ? 'subagent' : 'main', agentType: raw.parentId ? 'subagent' : 'main',
    source, agent, agentName, capability: 'sessions',
    model: model || 'unknown', status, activity, prompt: cleanPrompt,
    preview: cleanMarkdown(lastAssistantText, MAX_PREVIEW),
    startedAt, endedAt, durationMs: endedAt ? Math.max(0, endedAt - startedAt) : null,
    tokens, tools: tools.slice(-MAX_TOOLS), toolCount,
    depth: raw.parentId ? 1 : 0, updatedAt: Math.max(lastAt || 0, endedAt || 0, mtimeMs || 0),
  }, { source, agent, agentName })
}

function tasksWhere(list, predicate) {
  return list.filter(predicate)
}

export function scanChatDirectory({ tempRoots, source, agent, agentName, context }) {
  const nodes = []
  let found = false
  for (const tempRoot of tempRoots) {
    if (!tempRoot || !fs.existsSync(tempRoot)) continue
    found = true
    const mapping = projectMapping(tempRoot)
    const files = collectRecentFiles([tempRoot], name => /\.json$/i.test(name) && !/^(projects|settings|config)\.json$/i.test(name), { ...context, cap: 30, minFiles: 10 })
    for (const file of files) {
      if (!/[\\/]chats[\\/]/i.test(file.path) && !/^session-/i.test(path.basename(file.path))) continue
      const raw = readJsonFile(file.path, 12 * 1024 * 1024)
      if (!raw) continue
      const projectHash = String(raw.projectHash ?? raw.project_hash ?? path.basename(path.dirname(path.dirname(file.path))))
      const cwd = chatProjectCwd(file.path, projectHash, mapping)
      const node = parseChatJson(raw, { source, agent, agentName, filePath: file.path, mtimeMs: file.mtimeMs, now: context.now, cwd })
      if (node) nodes.push(node)
    }
  }
  return { nodes, found }
}

function scanAntigravity(context) {
  const dbFile = path.join(context.home, '.gemini', 'antigravity', 'conversation_summaries.db')
  if (!fs.existsSync(dbFile)) return { nodes: [], found: false }
  const db = openSqlite(dbFile)
  if (!db) return { nodes: [], found: true }
  try {
    if (!sqliteTables(db).includes('conversation_summaries')) return { nodes: [], found: true }
    const columns = new Set(safeAll(db, 'pragma table_info(conversation_summaries)').map(row => row.name))
    const wanted = ['conversation_id', 'title', 'preview', 'step_count', 'last_modified_time', 'workspace_uris', 'status', 'agent_name', 'parent_conversation_id', 'nesting_depth', 'not_fully_idle']
      .filter(name => columns.has(name))
    if (!wanted.includes('conversation_id')) return { nodes: [], found: true }
    const rows = safeAll(db, `SELECT ${wanted.join(', ')} FROM conversation_summaries ORDER BY last_modified_time DESC LIMIT ?`, Math.min(60, Math.max(10, context.limit ?? 120)))
    const nodes = rows.map(row => {
      const id = String(row.conversation_id)
      const updatedAt = parseTime(row.last_modified_time) || context.now
      const recent = context.now - updatedAt <= ACTIVE_WINDOW_MS
      const rawStatus = String(row.status ?? '').toLowerCase()
      const status = ['failed', 'error'].includes(rawStatus) ? 'failed'
        : ['cancelled', 'interrupted', 'aborted'].includes(rawStatus) ? 'interrupted'
          : ['running', 'in_progress', 'pending'].includes(rawStatus) || Number(row.not_fully_idle) === 1 ? (recent ? 'running' : 'interrupted')
            : 'done'
      const workspace = typeof row.workspace_uris === 'string' ? row.workspace_uris.trim() : ''
      let projectKey = ''
      if (workspace) {
        try {
          const first = JSON.parse(workspace)
          const value = Array.isArray(first) ? first[0] : first
          if (typeof value === 'string') projectKey = value.startsWith('file://') ? value.slice(7) : value
        } catch {
          projectKey = workspace.startsWith('file://') ? workspace.slice(7) : workspace
        }
      }
      return normalizeAgentNode({
        id: `gemini:${id}`,
        parentId: row.parent_conversation_id ? `gemini:${row.parent_conversation_id}` : null,
        rootId: `gemini:${row.parent_conversation_id || id}`,
        projectKey,
        name: firstMeaningfulLine(row.title || row.preview || 'Antigravity session', MAX_NAME) || 'Antigravity session',
        role: row.parent_conversation_id ? 'subagent' : 'main',
        agentType: row.agent_name || (row.parent_conversation_id ? 'subagent' : 'antigravity'),
        source: 'gemini', agent: 'gemini', agentName: row.agent_name || 'Gemini', capability: 'sessions',
        model: 'unknown', status,
        activity: status === 'failed' ? { kind: 'failed' } : status === 'interrupted' ? { kind: 'interrupted' } : status === 'running' ? { kind: 'responding' } : { kind: 'done' },
        prompt: sanitizeText(row.preview || row.title || '', MAX_PROMPT),
        preview: cleanMarkdown(row.preview || '', MAX_PREVIEW),
        startedAt: updatedAt, endedAt: status === 'running' ? null : updatedAt, durationMs: null,
        tokens: null, tools: [], toolCount: 0,
        depth: Number.isInteger(row.nesting_depth) ? row.nesting_depth : row.parent_conversation_id ? 1 : 0,
        updatedAt,
      }, { source: 'gemini', agent: 'gemini', agentName: 'Gemini' })
    })
    return { nodes, found: true }
  } finally {
    closeQuietly(db)
  }
}

export default {
  id: 'gemini',
  name: 'Gemini',
  kind: 'cli',
  agent: 'gemini',
  capability: 'sessions',
  scan(context) {
    const tempRoots = [
      path.join(context.home, '.gemini', 'tmp'),
      context.env?.GEMINI_CLI_HOME ? path.join(context.env.GEMINI_CLI_HOME, '.gemini', 'tmp') : null,
      context.dataDir ? path.join(context.dataDir, 'clients', 'gemini', '.gemini', 'tmp') : null,
    ].filter(Boolean)
    const chats = scanChatDirectory({ tempRoots, source: 'gemini', agent: 'gemini', agentName: 'Gemini', context })
    const antigravity = scanAntigravity(context)
    return { nodes: [...chats.nodes, ...antigravity.nodes], edges: [], found: chats.found || antigravity.found }
  },
}
