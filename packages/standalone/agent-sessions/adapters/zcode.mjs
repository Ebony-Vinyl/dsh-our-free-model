import fs from 'node:fs'
import path from 'node:path'
import {
  ACTIVE_WINDOW_MS, MAX_NAME, MAX_PREVIEW, MAX_PROMPT, MAX_TOOLS,
  cleanMarkdown, clipHint, closeQuietly, extractTaskPayload, firstMeaningfulLine, isRecord,
  isLocalSessionPath, isProcessAlive, normalizeAgentNode, normalizeTokens, openSqlite, parseTime, readJsonFile, safeAll, safeGet, sanitizeText,
  sqliteTables, stripPromptWrappers, toolHint, walkFiles,
} from '../shared.mjs'

const MAX_SESSIONS = 24

function parseJson(value) {
  if (isRecord(value)) return value
  if (typeof value !== 'string' || !value.trim()) return null
  try { return JSON.parse(value) } catch { return null }
}

function formatModel(provider, model) {
  const m = String(model ?? '').trim()
  const p = String(provider ?? '').trim()
  if (!m) return p
  if (!p || m.includes('/')) return m
  return `${p}/${m}`
}

function zcodeStatus(value, openTools, recent) {
  const status = String(value ?? '').toLowerCase()
  if (['failed', 'error', 'errored'].includes(status)) return 'failed'
  if (['cancelled', 'canceled', 'aborted', 'interrupted'].includes(status)) return 'interrupted'
  if (['completed', 'complete', 'succeeded', 'success', 'done'].includes(status)) return 'done'
  if (['running', 'in_progress', 'in-progress', 'pending', 'queued'].includes(status)) return recent ? (openTools ? 'waiting' : 'running') : 'interrupted'
  return null
}

function partText(parts) {
  return parts.filter(part => part?.type === 'text' && typeof part.text === 'string').map(part => part.text).join('\n')
}

function toolStatus(value) {
  const status = String(value ?? '').toLowerCase()
  if (['error', 'failed', 'failure'].includes(status)) return 'error'
  if (['running', 'pending', 'in_progress', 'in-progress'].includes(status)) return 'running'
  return 'done'
}

function collectZCodeRuntime(context) {
  const dbFile = path.join(context.home, '.zcode', 'cli', 'db', 'db.sqlite')
  const nodes = []
  let found = false
  const db = openSqlite(dbFile)
  if (db) {
    found = true
    try {
      const tables = new Set(sqliteTables(db))
      if (tables.has('session')) {
        const cutoff = context.now - (context.windowHours ?? 72) * 3_600_000
        const sessionCap = Math.min(MAX_SESSIONS, Math.max(8, Math.ceil((context.limit ?? 120) * 0.35)))
        const columns = new Set(safeAll(db, 'pragma table_info(session)').map(row => row.name))
        const selectCols = ['id', 'parent_id', 'title', 'directory', 'owner_project_path', 'time_created', 'time_updated', 'last_outcome']
          .filter(name => columns.has(name)).join(', ')
        const deletedClause = columns.has('time_deleted') ? 'WHERE COALESCE(time_deleted, 0) = 0' : ''
        const allSessions = safeAll(db, `SELECT ${selectCols} FROM session ${deletedClause} ORDER BY time_updated DESC LIMIT 2000`)
        const byId = new Map(allSessions.map(row => [String(row.id), row]))
        const runtimeIds = new Set()
        if (tables.has('session_runtime_presence')) {
          for (const row of safeAll(db, 'SELECT session_id, process_id FROM session_runtime_presence LIMIT 1000')) {
            const sessionId = String(row.session_id)
            const sessionRow = byId.get(sessionId)
            const updated = Number(sessionRow?.time_updated) || 0
            const outcome = String(sessionRow?.last_outcome ?? '').toLowerCase()
            if (!updated || updated < context.now - 10 * 60_000) continue
            if (['completed', 'complete', 'done', 'failed', 'error', 'cancelled', 'aborted', 'interrupted'].includes(outcome)) continue
            if (isProcessAlive(Number(row.process_id)) || updated >= context.now - 2 * 60_000) runtimeIds.add(sessionId)
          }
        }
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
        const recentRows = allSessions.filter(row => (Number(row.time_updated) || 0) >= cutoff)
        const selected = []
        const selectedIds = new Set()
        const pushSelected = row => {
          if (!row || selectedIds.has(String(row.id))) return
          selectedIds.add(String(row.id))
          selected.push(row)
        }
        for (const id of runtimeIds) pushSelected(byId.get(id))
        for (const row of recentRows) {
          if (selected.length >= sessionCap + runtimeIds.size) break
          pushSelected(row)
        }
        if (!selected.length) {
          for (const row of allSessions.slice(0, Math.min(12, sessionCap))) pushSelected(row)
        }
        const includeIds = new Set(selected.map(row => String(row.id)))
        for (const row of [...selected]) {
          let parent = row.parent_id ? byId.get(String(row.parent_id)) : null
          const guard = new Set()
          while (parent && !guard.has(String(parent.id))) {
            guard.add(String(parent.id))
            includeIds.add(String(parent.id))
            parent = parent.parent_id ? byId.get(String(parent.parent_id)) : null
          }
        }
        const hasMessages = tables.has('message')
        const hasParts = tables.has('part')
        const hasTurnUsage = tables.has('turn_usage')
        const hasModelUsage = tables.has('model_usage')
        const hasToolUsage = tables.has('tool_usage')
        for (const row of allSessions) {
          const id = String(row.id)
          if (!includeIds.has(id)) continue
          const isDetailed = selectedIds.has(id)
          let firstMessages = []
          let lastMessages = []
          let turnRows = []
          let modelRows = []
          let turnTotals = null
          let modelTotals = null
          let toolRows = []
          let toolCount = 0
          let firstPromptParts = []
          let lastAssistantParts = []
          if (isDetailed && hasMessages) {
            firstMessages = safeAll(db, 'SELECT id, data FROM message WHERE session_id = ? ORDER BY sequence ASC LIMIT 8', id)
              .map(message => ({ id: message.id, data: parseJson(message.data) })).filter(message => isRecord(message.data))
            lastMessages = safeAll(db, 'SELECT id, data FROM message WHERE session_id = ? ORDER BY sequence DESC LIMIT 12', id)
              .map(message => ({ id: message.id, data: parseJson(message.data) })).filter(message => isRecord(message.data))
            if (hasParts) {
              const firstUser = firstMessages.find(message => message.data.role === 'user')
              if (firstUser) firstPromptParts = safeAll(db, 'SELECT data FROM part WHERE message_id = ? ORDER BY sequence ASC LIMIT 10', String(firstUser.id))
                .map(part => parseJson(part.data)).filter(isRecord)
              const lastAssistant = lastMessages.find(message => message.data.role === 'assistant')
              if (lastAssistant) lastAssistantParts = safeAll(db, 'SELECT data FROM part WHERE message_id = ? ORDER BY sequence DESC LIMIT 60', String(lastAssistant.id))
                .map(part => parseJson(part.data)).filter(isRecord)
            }
          }
          if (hasTurnUsage) {
            turnRows = safeAll(db, 'SELECT input_tokens, output_tokens, reasoning_tokens, cache_read_input_tokens, cache_creation_input_tokens, computed_total_tokens, status, started_at, completed_at FROM turn_usage WHERE session_id = ? ORDER BY started_at DESC, rowid DESC LIMIT 200', id)
            turnTotals = safeGet(db, 'SELECT SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens, SUM(reasoning_tokens) AS reasoning_tokens, SUM(cache_read_input_tokens) AS cache_read_input_tokens, SUM(cache_creation_input_tokens) AS cache_creation_input_tokens, SUM(computed_total_tokens) AS computed_total_tokens FROM turn_usage WHERE session_id = ?', id)
          }
          if (hasModelUsage) {
            modelRows = safeAll(db, 'SELECT provider_id, model_id, input_tokens, output_tokens, reasoning_tokens, cache_read_input_tokens, cache_creation_input_tokens, computed_total_tokens, status, started_at, completed_at FROM model_usage WHERE session_id = ? ORDER BY started_at DESC LIMIT 120', id)
            modelTotals = safeGet(db, 'SELECT SUM(input_tokens) AS input_tokens, SUM(output_tokens) AS output_tokens, SUM(reasoning_tokens) AS reasoning_tokens, SUM(cache_read_input_tokens) AS cache_read_input_tokens, SUM(cache_creation_input_tokens) AS cache_creation_input_tokens, SUM(computed_total_tokens) AS computed_total_tokens FROM model_usage WHERE session_id = ?', id)
          }
          if (hasToolUsage) {
            toolRows = safeAll(db, 'SELECT tool_name, status, started_at, completed_at FROM tool_usage WHERE session_id = ? ORDER BY started_at DESC LIMIT 24', id)
            const count = safeGet(db, 'SELECT COUNT(*) AS count FROM tool_usage WHERE session_id = ?', id)
            toolCount = Number(count?.count) || 0
          }

          const messageRoles = lastMessages.map(message => String(message.data.role ?? '').toLowerCase()).filter(Boolean)
          const lastRole = messageRoles[0] ?? ''
          const assistantMessage = lastMessages.find(message => String(message.data.role ?? '').toLowerCase() === 'assistant')?.data
          const userMessage = firstMessages.find(message => String(message.data.role ?? '').toLowerCase() === 'user')?.data
          const modelSelection = assistantMessage?.modelSelection ?? assistantMessage?.model ?? userMessage?.modelSelection
          const model = formatModel(
            modelRows[0]?.provider_id ?? modelSelection?.providerId ?? modelSelection?.provider ?? assistantMessage?.providerId,
            modelRows[0]?.model_id ?? modelSelection?.modelId ?? modelSelection?.model ?? assistantMessage?.modelId,
          )
          const latestTurn = turnRows[0] ?? null
          const updatedMs = Number(row.time_updated) || 0
          const liveRecent = updatedMs >= context.now - 10 * 60_000
          const runtime = runtimeIds.has(id)
            && liveRecent
            && !/^(completed|complete|done|failed|error|cancelled|aborted|interrupted)$/.test(String(latestTurn?.status ?? '').toLowerCase())
          const status = runtime
            ? (toolRows.some(tool => toolStatus(tool.status) === 'running') ? 'waiting' : 'running')
            : zcodeStatus(latestTurn?.status ?? row.last_outcome, toolRows.some(tool => toolStatus(tool.status) === 'running'), liveRecent)
              ?? (liveRecent && lastRole === 'user' ? 'running' : assistantMessage ? 'done' : 'interrupted')

          let tokens = null
          if (turnTotals) tokens = normalizeTokens(turnTotals)
          if (!tokens && modelTotals) tokens = normalizeTokens(modelTotals)

          const prompt = sanitizeText(extractTaskPayload(stripPromptWrappers(partText(firstPromptParts))), MAX_PROMPT).trim()
          const previewText = partText([...lastAssistantParts].reverse())
          const title = typeof row.title === 'string' && row.title.trim() ? row.title.trim() : ''
          const name = title || firstMeaningfulLine(prompt, MAX_NAME) || 'ZCode session'

          const hintByCall = new Map()
          for (const part of lastAssistantParts) {
            if (part.type !== 'tool') continue
            const callId = String(part.callID ?? part.callId ?? part.id ?? '')
            const hint = toolHint(part.tool ?? '', part.state?.input ?? part.input ?? '')
            if (callId) hintByCall.set(callId, hint)
            else hintByCall.set(`${part.tool}:${hint}`, hint)
          }
          const tools = toolRows.map(tool => {
            const name = String(tool.tool_name ?? 'tool')
            const hint = hintByCall.get(name) ?? [...hintByCall.entries()].find(([key]) => key.startsWith(`${name}:`))?.[1] ?? ''
            return {
              name,
              ...(hint ? { hint: clipHint(hint) } : {}),
              status: toolStatus(tool.status),
              ...(Number.isFinite(tool.started_at) ? { at: tool.started_at } : {}),
            }
          }).slice(0, MAX_TOOLS).reverse()
          if (!tools.length) {
            for (const part of [...lastAssistantParts].reverse()) {
              if (part.type !== 'tool') continue
              const name = String(part.tool ?? 'tool')
              const hint = toolHint(name, part.state?.input ?? part.input ?? '')
              tools.push({ name, ...(hint ? { hint } : {}), status: toolStatus(part.state?.status), ...(Number.isFinite(part.time?.start) ? { at: part.time.start } : {}) })
              if (tools.length >= MAX_TOOLS) break
            }
            tools.reverse()
          }
          const openTool = [...tools].reverse().find(tool => tool.status === 'running')
          let activity
          if (status === 'failed') activity = { kind: 'failed', ...(latestTurn?.status ? { label: String(latestTurn.status) } : {}) }
          else if (status === 'interrupted') activity = { kind: 'interrupted' }
          else if (status === 'done') activity = { kind: 'done' }
          else if (openTool) activity = { kind: 'tool', tool: openTool.name, ...(openTool.hint ? { hint: openTool.hint } : {}), ...(openTool.at ? { at: openTool.at } : {}) }
          else if (lastRole === 'user') activity = { kind: 'thinking' }
          else activity = { kind: 'responding' }

          const startedAt = Number(row.time_created) || null
          const endedAt = ['done', 'failed', 'interrupted'].includes(status) ? Math.max(Number(row.time_updated) || 0, ...turnRows.map(turn => Number(turn.completed_at) || 0)) || startedAt : null
          nodes.push(normalizeAgentNode({
            id: `zcode:${id}`,
            parentId: row.parent_id ? `zcode:${row.parent_id}` : null,
            rootId: `zcode:${rootOf(id)}`,
            projectKey: row.directory || row.owner_project_path || '',
            name, role: row.parent_id ? 'subagent' : 'main', agentType: row.parent_id ? 'zcode-subagent' : 'main',
            source: 'zcode', agent: 'zcode', agentName: 'ZCode', capability: 'sessions',
            model: model || 'unknown', status, activity, prompt,
            preview: cleanMarkdown(previewText, MAX_PREVIEW),
            startedAt, endedAt,
            durationMs: startedAt && endedAt ? Math.max(0, endedAt - startedAt) : null,
            tokens, tools, toolCount: toolCount || tools.length,
            depth: row.parent_id ? 1 : 0,
            updatedAt: Number(row.time_updated) || startedAt || context.now,
          }, { source: 'zcode', agent: 'zcode', agentName: 'ZCode' }))
        }
      }
    } finally {
      closeQuietly(db)
    }
  }
  return { nodes, found }
}

function collectZCodeMetadata(context, existingIds) {
  const root = path.join(context.home, '.zcode', 'cli', 'agents')
  if (!fs.existsSync(root)) return { nodes: [], found: false }
  let allowedRoot
  try { allowedRoot = fs.realpathSync(root) } catch { return { nodes: [], found: false } }
  const files = []
  walkFiles(root, name => name === 'metadata.json', files, 0, 600)
  const rows = []
  for (const file of files) {
    try {
      const stat = fs.statSync(file)
      if (stat.size <= 0 || stat.size > 512 * 1024) continue
      rows.push({ path: file, mtimeMs: stat.mtimeMs })
    } catch { /* ignore */ }
  }
  rows.sort((left, right) => right.mtimeMs - left.mtimeMs)
  const cutoff = context.now - (context.windowHours ?? 72) * 3_600_000
  const fresh = rows.filter(row => row.mtimeMs >= cutoff)
  const selected = fresh.length
    ? fresh.slice(0, Math.min(80, Math.max(12, context.limit ?? 120)))
    : rows.slice(0, 12)
  const nodes = []
  for (const file of selected) {
    const meta = readJsonFile(file.path, 512 * 1024)
    if (!isRecord(meta)) continue
    const id = `zcode:${String(meta.childSessionId || meta.agentId || path.basename(path.dirname(file.path)))}`
    if (existingIds.has(id)) continue
    const statusMap = { completed: 'done', success: 'done', running: 'running', pending: 'running', failed: 'failed', error: 'failed', cancelled: 'interrupted', aborted: 'interrupted', interrupted: 'interrupted' }
    const rawStatus = String(meta.status ?? '').toLowerCase()
    const metaUpdatedAt = parseTime(meta.updatedAt) || file.mtimeMs
    const status = ['running', 'pending'].includes(rawStatus)
      ? (context.now - metaUpdatedAt <= ACTIVE_WINDOW_MS ? 'running' : 'interrupted')
      : statusMap[rawStatus] ?? (meta.completedAt ? 'done' : 'interrupted')
    const profile = isRecord(meta.profileSnapshot) ? meta.profileSnapshot : {}
    const modelSelection = profile.modelSelection ?? meta.modelSelection
    const model = formatModel(modelSelection?.providerId ?? modelSelection?.provider ?? meta.provider, modelSelection?.modelId ?? modelSelection?.model ?? meta.model)
    const prompt = sanitizeText(meta.prompt || meta.description || 'Subagent', MAX_PROMPT).trim()
    const tokens = normalizeTokens({
      total_tokens: meta.totalTokens ?? meta.usage?.totalTokens ?? meta.usage?.total,
      input_tokens: meta.usage?.inputTokens ?? meta.usage?.input,
      output_tokens: meta.usage?.outputTokens ?? meta.usage?.output,
    })
    const createdAt = parseTime(meta.createdAt) || file.mtimeMs
    const completedAt = parseTime(meta.completedAt) || parseTime(meta.updatedAt) || (status === 'running' ? 0 : file.mtimeMs)
    nodes.push(normalizeAgentNode({
      id,
      parentId: meta.parentSessionId ? `zcode:${meta.parentSessionId}` : null,
      rootId: `zcode:${meta.parentSessionId || meta.childSessionId || meta.agentId}`,
      projectKey: meta.cwd || meta.workspaceRoot || '',
      name: firstMeaningfulLine(meta.description || prompt, MAX_NAME) || 'ZCode subagent',
      role: 'subagent', agentType: String(profile.id || profile.name || 'subagent'),
      source: 'zcode', agent: 'zcode', agentName: 'ZCode', capability: 'sessions',
      model: model || 'unknown', status,
      activity: status === 'failed' ? { kind: 'failed', ...(meta.error ? { label: sanitizeText(meta.error, 160).trim() } : {}) }
        : status === 'done' ? { kind: 'done' } : status === 'interrupted' ? { kind: 'interrupted' } : { kind: 'thinking' },
      prompt,
      preview: cleanMarkdown(readTextFile(meta.outputFile, allowedRoot) || readTextFile(meta.taskOutputFile, allowedRoot) || '', MAX_PREVIEW),
      startedAt: createdAt, endedAt: completedAt || null,
      durationMs: Number.isFinite(meta.totalDurationMs) ? meta.totalDurationMs : (createdAt && completedAt ? Math.max(0, completedAt - createdAt) : null),
      tokens, tools: [], toolCount: Number.isFinite(meta.totalToolUseCount) ? meta.totalToolUseCount : 0,
      depth: 1, updatedAt: completedAt || createdAt,
    }, { source: 'zcode', agent: 'zcode', agentName: 'ZCode' }))
  }
  return { nodes, found: rows.length > 0 }
}

function readTextFile(file, allowedRoot) {
  if (typeof file !== 'string' || !file || !path.isAbsolute(file) || !allowedRoot || !isLocalSessionPath(file)) return ''
  const candidate = path.resolve(file)
  const lexical = path.relative(allowedRoot, candidate)
  if (!lexical || lexical.startsWith('..') || path.isAbsolute(lexical)) return ''
  try {
    const resolved = fs.realpathSync(candidate)
    const relative = path.relative(allowedRoot, resolved)
    if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return ''
    const stat = fs.statSync(resolved)
    if (!stat.isFile() || stat.size > 256 * 1024) return ''
    return fs.readFileSync(resolved, 'utf8')
  } catch {
    return ''
  }
}

function collectZCodeTasksIndex(context) {
  const file = path.join(context.home, '.zcode', 'v2', 'tasks-index.sqlite')
  const db = openSqlite(file)
  if (!db) return { nodes: [], found: false }
  try {
    const tables = new Set(sqliteTables(db))
    if (!tables.has('tasks')) return { nodes: [], found: true }
    const rows = safeAll(db, 'SELECT task_id, title, workspace_path, task_status, provider, model, forked_from_task_id, created_at, updated_at FROM tasks ORDER BY updated_at DESC LIMIT ?', Math.min(80, Math.max(10, context.limit ?? 120)))
    const nodes = rows.map(row => {
      const statusMap = { completed: 'done', success: 'done', done: 'done', running: 'running', in_progress: 'running', pending: 'running', failed: 'failed', error: 'failed', cancelled: 'interrupted', aborted: 'interrupted' }
      const status = statusMap[String(row.task_status ?? '').toLowerCase()] ?? 'done'
      const updatedAt = Number(row.updated_at) || context.now
      return normalizeAgentNode({
        id: `zcode:${row.task_id}`,
        parentId: row.forked_from_task_id ? `zcode:${row.forked_from_task_id}` : null,
        rootId: `zcode:${row.forked_from_task_id || row.task_id}`,
        projectKey: row.workspace_path || '',
        name: firstMeaningfulLine(row.title || 'ZCode task', MAX_NAME) || 'ZCode task',
        role: row.forked_from_task_id ? 'subagent' : 'main',
        agentType: row.forked_from_task_id ? 'zcode-subagent' : 'main',
        source: 'zcode', agent: 'zcode', agentName: 'ZCode', capability: 'sessions',
        model: formatModel(row.provider, row.model) || 'unknown', status,
        activity: status === 'failed' ? { kind: 'failed' } : status === 'running' ? { kind: 'running' } : { kind: 'done' },
        prompt: sanitizeText(row.title || '', MAX_PROMPT), preview: '',
        startedAt: Number(row.created_at) || null,
        endedAt: status === 'running' ? null : updatedAt,
        durationMs: null, tokens: null, tools: [], toolCount: 0,
        depth: row.forked_from_task_id ? 1 : 0, updatedAt,
      }, { source: 'zcode', agent: 'zcode', agentName: 'ZCode' })
    })
    return { nodes, found: true }
  } finally {
    closeQuietly(db)
  }
}

export default {
  id: 'zcode',
  name: 'ZCode',
  kind: 'cli',
  agent: 'zcode',
  capability: 'sessions',
  scan(context) {
    const fromDb = collectZCodeRuntime(context)
    const nodes = [...fromDb.nodes]
    const ids = new Set(nodes.map(node => node.id))
    const metadata = collectZCodeMetadata(context, ids)
    nodes.push(...metadata.nodes)
    let found = fromDb.found || metadata.found
    if (!nodes.length) {
      const tasks = collectZCodeTasksIndex(context)
      nodes.push(...tasks.nodes)
      found = found || tasks.found
    }
    return { nodes, edges: [], found }
  },
}
