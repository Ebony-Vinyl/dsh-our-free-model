import fs from 'node:fs'
import path from 'node:path'
import {
  MAX_NAME, MAX_PREVIEW, MAX_PROMPT,
  cleanMarkdown, closeQuietly, contentText, firstMeaningfulLine, isRecord, normalizeAgentNode, openSqlite,
  parseTime, safeAll, sanitizeText, sqliteTables,
} from '../shared.mjs'

function dbCandidates(home, env) {
  const files = [
    path.join(home, '.local', 'share', 'zed', 'threads', 'threads.db'),
    path.join(home, '.config', 'zed', 'threads', 'threads.db'),
    path.join(home, 'Library', 'Application Support', 'Zed', 'threads', 'threads.db'),
  ]
  if (env.LOCALAPPDATA) files.push(path.join(env.LOCALAPPDATA, 'Zed', 'threads', 'threads.db'))
  if (env.APPDATA) files.push(path.join(env.APPDATA, 'Zed', 'threads', 'threads.db'))
  return files
}

function rowToMessages(row) {
  for (const key of ['messages', 'data', 'json', 'content', 'conversation']) {
    const value = row[key]
    if (typeof value !== 'string') continue
    try {
      const parsed = JSON.parse(value)
      if (Array.isArray(parsed)) return parsed
      if (isRecord(parsed)) {
        if (Array.isArray(parsed.messages)) return parsed.messages
        if (Array.isArray(parsed.conversation)) return parsed.conversation
      }
    } catch { /* not JSON */ }
  }
  return []
}

export default {
  id: 'zed',
  name: 'Zed',
  kind: 'ide',
  agent: 'zed',
  capability: 'sessions',
  scan(context) {
    const files = dbCandidates(context.home, context.env)
    let present = false
    const nodes = []
    for (const file of files) {
      if (!fs.existsSync(file)) continue
      present = true
      const db = openSqlite(file)
      if (!db) continue
      try {
        if (!sqliteTables(db).includes('threads')) continue
        const columns = safeAll(db, 'pragma table_info(threads)').map(row => row.name)
        const rows = safeAll(db, `SELECT * FROM threads LIMIT ?`, Math.min(80, Math.max(10, context.limit ?? 120)))
        let mtimeMs = context.now
        try { mtimeMs = fs.statSync(file).mtimeMs } catch { /* optional */ }
        for (const row of rows) {
          const messages = rowToMessages(row)
          let prompt = ''
          let preview = ''
          let lastAt = parseTime(row.updated_at ?? row.updatedAt ?? row.timestamp ?? row.created_at ?? row.createdAt)
          let model = String(row.model ?? row.model_id ?? '').trim()
          let lastRole = ''
          for (const message of messages) {
            if (!isRecord(message)) continue
            const at = parseTime(message.timestamp ?? message.created_at ?? message.createdAt)
            if (at && at > lastAt) lastAt = at
            const role = String(message.role ?? message.type ?? '').toLowerCase()
            const text = contentText(message.content) || String(message.text ?? '')
            if (['user', 'human'].includes(role)) {
              if (!prompt && text.trim()) prompt = text
              lastRole = 'user'
            } else if (['assistant', 'ai', 'model'].includes(role)) {
              if (model && message.model) model = String(message.model)
              if (text.trim()) preview = text
              lastRole = 'assistant'
            }
          }
          const id = String(row.id ?? row.thread_id ?? row.threadId ?? `zed-${nodes.length + 1}`)
          if (messages.length === 0) continue
          const cleanPrompt = sanitizeText(prompt, MAX_PROMPT).trim()
          const status = lastRole === 'user' && lastAt && context.now - lastAt <= 120_000 ? 'running' : 'done'
          nodes.push(normalizeAgentNode({
            id: `zed:${id}`, parentId: row.parent_id ? `zed:${row.parent_id}` : null, rootId: `zed:${row.parent_id || id}`,
            projectKey: row.project_path ?? row.worktree ?? row.cwd ?? '',
            name: firstMeaningfulLine(row.title ?? row.summary ?? cleanPrompt, MAX_NAME) || 'Zed thread',
            role: row.parent_id ? 'subagent' : 'main', agentType: row.parent_id ? 'subagent' : 'main',
            source: 'zed', agent: 'zed', agentName: 'Zed', capability: 'sessions',
            model: model || 'unknown', status,
            activity: status === 'running' ? { kind: 'responding' } : { kind: 'done' },
            prompt: cleanPrompt, preview: cleanMarkdown(preview, MAX_PREVIEW),
            startedAt: parseTime(row.created_at ?? row.createdAt) || lastAt || mtimeMs,
            endedAt: status === 'running' ? null : lastAt || mtimeMs || context.now,
            durationMs: null, tokens: null, tools: [], toolCount: 0,
            depth: row.parent_id ? 1 : 0, updatedAt: lastAt || mtimeMs,
          }, { source: 'zed', agent: 'zed', agentName: 'Zed' }))
        }
      } finally {
        closeQuietly(db)
      }
    }
    return { nodes, edges: [], found: present, present }
  },
}
