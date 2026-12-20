import path from 'node:path'
import {
  ACTIVE_WINDOW_MS, MAX_NAME, MAX_PREVIEW, MAX_PROMPT, MAX_TOOLS,
  addTokens, cleanMarkdown, collectRecentFiles, contentText, extractTaskPayload, firstMeaningfulLine,
  isRecord, normalizeAgentNode, parseTime, readSessionText, sanitizeText, stripPromptWrappers, toolHint,
} from '../shared.mjs'

function sessionIdFromPath(filePath) {
  const base = path.basename(filePath).replace(/\.jsonl$/i, '')
  const parts = filePath.split(/[\\/]/)
  const subagentIndex = parts.lastIndexOf('subagents')
  if (subagentIndex > 0) return parts[subagentIndex - 1] || base
  return base
}

function foldClaudeRecords(records, { id, parentId, rootId, isSubagent, agentType, filePath, mtimeMs, now }) {
  let model = ''
  let cwd = ''
  let tokens = null
  let userPrompt = ''
  let lastAssistantText = ''
  let lastUserAt = 0
  let lastAssistantAt = 0
  let lastToolAt = 0
  let lastItem = ''
  let firstAt = 0
  let lastAt = 0
  let toolCount = 0
  const tools = []
  const openTools = new Map()

  for (const record of records) {
    if (!isRecord(record)) continue
    const at = parseTime(record.timestamp)
    if (at) {
      if (!firstAt || at < firstAt) firstAt = at
      if (at > lastAt) lastAt = at
    }
    if (typeof record.cwd === 'string' && record.cwd.trim()) cwd = record.cwd
    const message = isRecord(record.message) ? record.message : null
    if (!message) continue
    const role = String(record.type ?? message.role ?? '').toLowerCase()
    if (role === 'assistant') {
      if (typeof message.model === 'string' && message.model.trim() && !/^<.*>$/.test(message.model)) model = message.model.trim()
      const usage = isRecord(message.usage) ? message.usage : null
      if (usage) {
        tokens = addTokens(tokens, {
          input_tokens: usage.input_tokens,
          output_tokens: usage.output_tokens,
          cache_read_input_tokens: usage.cache_read_input_tokens,
          cache_creation_input_tokens: usage.cache_creation_input_tokens,
        })
      }
      const content = Array.isArray(message.content) ? message.content : []
      let turnText = ''
      for (const block of content) {
        if (!isRecord(block)) continue
        if (block.type === 'text' && typeof block.text === 'string') turnText += block.text
        else if (block.type === 'thinking') lastItem = 'reasoning'
        else if (block.type === 'tool_use') {
          toolCount++
          const name = String(block.name ?? 'tool').trim() || 'tool'
          const callId = String(block.id ?? `tool-${toolCount}`)
          const item = { callId, name, hint: toolHint(name, block.input ?? ''), status: 'running', at: at || lastAt || 0 }
          tools.push(item)
          openTools.set(callId, item)
          lastToolAt = at || lastToolAt
          lastItem = 'tool'
        } else if (block.type === 'tool_result') {
          const callId = String(block.tool_use_id ?? block.toolUseId ?? '')
          const item = openTools.get(callId)
          if (item) {
            item.status = block.is_error === true || block.isError === true ? 'error' : 'done'
            openTools.delete(callId)
          }
          lastItem = 'tool_output'
        }
      }
      if (turnText.trim()) {
        lastAssistantText = turnText
        lastAssistantAt = at || lastAssistantAt
        lastItem = 'message'
      }
    } else if (role === 'user') {
      const content = message.content
      const hasToolResult = Array.isArray(content) && content.some(block => isRecord(block) && block.type === 'tool_result')
      if (hasToolResult) {
        for (const block of content) {
          if (!isRecord(block) || block.type !== 'tool_result') continue
          const callId = String(block.tool_use_id ?? block.toolUseId ?? '')
          const item = openTools.get(callId)
          if (item) {
            item.status = block.is_error === true || block.isError === true ? 'error' : 'done'
            openTools.delete(callId)
          }
        }
        lastItem = 'tool_output'
        continue
      }
      const cleaned = extractTaskPayload(stripPromptWrappers(contentText(content)))
      if (cleaned.trim()) {
        if (!userPrompt) userPrompt = cleaned
        lastUserAt = at || lastUserAt
        lastItem = 'user'
      }
    }
  }

  if (!model && !userPrompt && !lastAssistantText && !tools.length && !records.length) return null
  const age = mtimeMs ? Math.max(0, now - mtimeMs) : 0
  const recent = mtimeMs > 0 && age <= ACTIVE_WINDOW_MS
  let status
  if (openTools.size) status = recent ? 'waiting' : 'interrupted'
  else if (lastUserAt && lastUserAt > lastAssistantAt && lastUserAt > lastToolAt) status = recent ? 'running' : 'interrupted'
  else if (lastAssistantText) status = 'done'
  else status = 'interrupted'

  const startedAt = firstAt || mtimeMs || now
  const endedAt = status === 'done' ? (lastAssistantAt || lastAt || mtimeMs || now) : status === 'interrupted' ? (lastAt || mtimeMs || now) : null
  const durationMs = endedAt ? Math.max(0, endedAt - startedAt) : null
  const prompt = sanitizeText(userPrompt || (isSubagent ? agentType || 'Subagent' : 'Main session'), MAX_PROMPT).trim()
  const name = firstMeaningfulLine(prompt, MAX_NAME) || agentType || 'Session'
  const lastTool = [...tools].reverse().find(tool => tool.status === 'running')
  let activity
  if (status === 'done') activity = { kind: 'done', ...(endedAt || lastAt ? { at: endedAt || lastAt } : {}) }
  else if (status === 'interrupted') activity = { kind: 'interrupted', ...(endedAt || lastAt ? { at: endedAt || lastAt } : {}) }
  else if (lastTool) activity = { kind: 'tool', tool: lastTool.name, ...(lastTool.hint ? { hint: lastTool.hint } : {}), ...(lastTool.at ? { at: lastTool.at } : {}) }
  else if (lastItem === 'reasoning') activity = { kind: 'thinking', ...(lastAt ? { at: lastAt } : {}) }
  else activity = { kind: 'responding', ...(lastAt ? { at: lastAt } : {}) }

  return normalizeAgentNode({
    id, parentId: parentId || null, rootId: rootId || parentId || id,
    projectKey: cwd,
    name, role: isSubagent ? 'subagent' : 'main', agentType: isSubagent ? (agentType || 'subagent') : 'main',
    source: 'claude', agent: 'claude', agentName: 'Claude Code', capability: 'sessions',
    model: model || 'unknown', status, activity, prompt,
    preview: cleanMarkdown(lastAssistantText, MAX_PREVIEW),
    startedAt, endedAt, durationMs, tokens,
    tools: tools.slice(-MAX_TOOLS).map(tool => ({
      name: tool.name, ...(tool.hint ? { hint: tool.hint } : {}), status: tool.status, ...(tool.at ? { at: tool.at } : {}),
    })),
    toolCount,
    depth: isSubagent ? 1 : 0,
    updatedAt: Math.max(lastAt || 0, mtimeMs || 0, firstAt || 0),
  }, { source: 'claude', agent: 'claude', agentName: 'Claude Code' })
}

export function parseClaudeSession(text, { filePath = '', mtimeMs = 0, now = Date.now() } = {}) {
  if (typeof text !== 'string' || !text) return []
  const records = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const parsed = JSON.parse(line)
      if (isRecord(parsed)) records.push(parsed)
    } catch { /* Ignore partial lines. */ }
  }
  if (!records.length) return []
  const parts = filePath.split(/[\\/]/)
  const subagentIndex = parts.lastIndexOf('subagents')
  const sessionId = records.find(record => typeof record.sessionId === 'string' && record.sessionId.trim())?.sessionId
    ?? sessionIdFromPath(filePath)
  if (subagentIndex > 0) {
    const parentSessionId = parts[subagentIndex - 1] || sessionId
    const base = path.basename(filePath).replace(/\.jsonl$/i, '')
    const fileAgent = base.replace(/^agent-/i, '')
    const first = records.find(record => typeof record.agentType === 'string' || typeof record.agentId === 'string')
    const agentType = String(first?.agentType ?? first?.agentId ?? fileAgent ?? 'subagent').trim() || 'subagent'
    const node = foldClaudeRecords(records, {
      id: `claude:${parentSessionId}:${fileAgent || agentType}`,
      parentId: `claude:${parentSessionId}`,
      rootId: `claude:${parentSessionId}`,
      isSubagent: true, agentType, filePath, mtimeMs, now,
    })
    if (node) node.depth = Math.max(1, Number.isInteger(first?.depth) ? first.depth : 1)
    return node ? [node] : []
  }

  const mainRecords = []
  const sideRecords = new Map()
  for (const record of records) {
    if (record.isSidechain === true || (typeof record.agentId === 'string' && record.agentId.trim() && record.agentId !== sessionId)) {
      const key = String(record.agentId ?? record.agentType ?? 'sidechain')
      const list = sideRecords.get(key) ?? []
      list.push(record)
      sideRecords.set(key, list)
    } else {
      mainRecords.push(record)
    }
  }
  const mainId = `claude:${sessionId}`
  const nodes = []
  const main = foldClaudeRecords(mainRecords, {
    id: mainId, parentId: null, rootId: mainId, isSubagent: false, agentType: 'main', filePath, mtimeMs, now,
  })
  if (main) nodes.push(main)
  for (const [key, list] of sideRecords) {
    const first = list.find(record => typeof record.agentType === 'string') ?? list[0]
    const agentType = String(first?.agentType ?? first?.agentId ?? key ?? 'subagent').trim() || 'subagent'
    const sub = foldClaudeRecords(list, {
      id: `claude:${sessionId}:${key}`,
      parentId: mainId,
      rootId: mainId,
      isSubagent: true, agentType, filePath, mtimeMs, now,
    })
    if (sub) nodes.push(sub)
  }
  return nodes
}

export default {
  id: 'claude',
  name: 'Claude Code',
  kind: 'cli',
  agent: 'claude',
  capability: 'sessions',
  scan(context) {
    const roots = [
      path.join(context.home, '.claude', 'projects'),
      context.env?.CLAUDE_CONFIG_DIR ? path.join(context.env.CLAUDE_CONFIG_DIR, 'projects') : null,
      context.dataDir ? path.join(context.dataDir, 'clients', 'claude', 'projects') : null,
    ].filter(Boolean)
    const files = collectRecentFiles(roots, name => /\.jsonl$/i.test(name), { ...context, cap: 30, minFiles: 12 })
    const nodes = []
    for (const file of files) {
      const parse = () => {
        const text = readSessionText(file.path)
        return text ? parseClaudeSession(text, { filePath: file.path, mtimeMs: file.mtimeMs, now: context.now }) : []
      }
      const parsed = context.fileCache
        ? context.fileCache.parse(file.path, file.mtimeMs, file.size, parse, context.now)
        : parse()
      nodes.push(...parsed)
    }
    return { nodes, edges: [], found: files.length > 0 }
  },
}
