import path from 'node:path'
import {
  ACTIVE_WINDOW_MS, MAX_NAME, MAX_PREVIEW, MAX_PROMPT, MAX_TOOLS,
  addTokens, cleanMarkdown, collectRecentFiles, contentText, firstMeaningfulLine, isRecord, normalizeAgentNode,
  parseTime, readSessionText, sanitizeText, toolHint,
} from '../shared.mjs'

function dshModel(data) {
  const model = String(data?.model ?? '').trim()
  const provider = String(data?.provider ?? '').trim()
  if (!model) return provider
  if (!provider || model.includes('/')) return model
  return `${provider}/${model}`
}

export function parseDshSession(text, { mtimeMs = 0, now = Date.now() } = {}) {
  if (typeof text !== 'string' || !text) return null
  let header = null
  let title = ''
  let model = ''
  let prompt = ''
  let lastAssistantText = ''
  let lastAssistantAt = 0
  let lastUserAt = 0
  let lastAt = 0
  let firstAt = 0
  let tokens = null
  let toolCount = 0
  let lastTurn = ''
  let turnEndedAt = 0
  let lastTurnAt = 0
  let failureMessage = ''
  const tools = []
  const toolById = new Map()
  const seenCalls = new Set()

  const ensureTool = (callId, name, rawArgs, at) => {
    const id = String(callId || '')
    const toolName = String(name || 'tool').trim() || 'tool'
    if (id && toolById.has(id)) {
      const existing = toolById.get(id)
      if (!existing.hint && rawArgs !== undefined) existing.hint = toolHint(toolName, rawArgs)
      return existing
    }
    const item = { callId: id || `tool-${toolCount + 1}`, name: toolName, hint: toolHint(toolName, rawArgs), status: 'running', at: at || 0 }
    tools.push(item)
    if (id) toolById.set(id, item)
    if (!id || !seenCalls.has(item.callId)) {
      seenCalls.add(item.callId)
      toolCount++
    }
    return item
  }

  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    let event
    try { event = JSON.parse(line) } catch { continue }
    if (!isRecord(event)) continue
    const type = String(event.type ?? '')
    const at = parseTime(event.time)
    if (at) {
      if (!firstAt || at < firstAt) firstAt = at
      if (at > lastAt) lastAt = at
    }
    const data = isRecord(event.data) ? event.data : {}
    if (type === 'session') {
      header = event
      continue
    }
    if (type === 'session/title') {
      if (typeof data.title === 'string' && data.title.trim()) title = data.title
      continue
    }
    if (type === 'model/selection') {
      const next = dshModel(data)
      if (next) model = next
      continue
    }
    if (type === 'user/message') {
      const message = contentText(data.content) || (typeof data.text === 'string' ? data.text : '')
      if (!prompt && message.trim()) prompt = message
      lastUserAt = at || lastUserAt
      continue
    }
    if (type === 'assistant/message') {
      const message = isRecord(data.message) ? data.message : {}
      const content = Array.isArray(message.content) ? message.content : []
      let text = ''
      for (const block of content) {
        if (!isRecord(block)) continue
        if (block.type === 'text' && typeof block.text === 'string') text += block.text
        else if (block.type === 'tool-call' || block.type === 'tool_use' || block.type === 'tool_call') {
          ensureTool(block.id ?? block.callId, block.name, block.arguments ?? block.input, at)
        }
      }
      if (text.trim()) {
        lastAssistantText = text
        lastAssistantAt = at || lastAssistantAt
      }
      const usage = data.usage ?? data.usageMetadata
      if (usage) tokens = addTokens(tokens, usage)
      continue
    }
    if (type === 'tool/call') {
      ensureTool(data.callId ?? data.id, data.name, data.arguments ?? data.input, at)
      continue
    }
    if (type === 'tool/result') {
      const callId = String(data.callId ?? data.toolCallId ?? data.message?.toolCallId ?? data.message?.source?.callId ?? '')
      const item = callId ? toolById.get(callId) : [...tools].reverse().find(tool => tool.status === 'running')
      if (item) item.status = data.isError === true || data.message?.isError === true ? 'error' : 'done'
      continue
    }
    if (type === 'turn/start') {
      lastTurn = 'running'
      lastTurnAt = at || lastTurnAt
      continue
    }
    if (type === 'turn/end') {
      const reason = String(data.reason?.kind ?? data.reason ?? '').toLowerCase()
      if (['error', 'failed'].includes(reason)) {
        lastTurn = 'failed'
        failureMessage = sanitizeText(data.reason?.message ?? data.error ?? 'failed', 240).trim()
      } else if (['aborted', 'cancelled', 'interrupted'].includes(reason)) {
        lastTurn = 'interrupted'
      } else {
        lastTurn = 'done'
      }
      turnEndedAt = at || lastTurnAt
      lastTurnAt = at || lastTurnAt
    }
  }

  if (!header) return null
  const id = String(header.id ?? '').trim()
  if (!id) return null
  const cwd = typeof header.cwd === 'string' ? header.cwd : ''
  const parentId = String(header.parentSession ?? header.parentSessionId ?? header.parentId ?? '').trim() || null
  const rootId = String(header.rootSession ?? header.sessionId ?? parentId ?? id)
  const depthNum = Number.isInteger(header.delegationDepth) ? header.delegationDepth : parentId ? 1 : 0
  const isSubagent = Boolean(parentId || header.origin === 'subagent' || depthNum > 0)
  const age = mtimeMs ? Math.max(0, now - mtimeMs) : 0
  const recent = mtimeMs > 0 && age <= ACTIVE_WINDOW_MS
  const openTools = tools.filter(tool => tool.status === 'running')
  let status
  if (lastTurn === 'failed') status = 'failed'
  else if (lastTurn === 'interrupted') status = recent && lastUserAt > lastTurnAt ? (openTools.length ? 'waiting' : 'running') : 'interrupted'
  else if (lastTurn === 'done') status = 'done'
  else if (lastTurn === 'running' || lastUserAt > Math.max(lastTurnAt, lastAssistantAt)) status = recent ? (openTools.length ? 'waiting' : 'running') : (lastAssistantText ? 'done' : 'interrupted')
  else if (recent && openTools.length) status = 'waiting'
  else status = lastAssistantText ? 'done' : 'interrupted'

  const startedAt = parseTime(header.createdAt) || firstAt || mtimeMs || now
  const endedAt = status === 'done' ? Math.max(lastAssistantAt, turnEndedAt, lastAt) || mtimeMs : status === 'interrupted' ? Math.max(turnEndedAt, lastAt) || mtimeMs : status === 'failed' ? Math.max(turnEndedAt, lastAt) || mtimeMs : null
  const durationMs = endedAt ? Math.max(0, endedAt - startedAt) : null
  const cleanPrompt = sanitizeText(prompt || title || (isSubagent ? 'Subagent' : 'Main session'), MAX_PROMPT).trim()
  const name = firstMeaningfulLine(cleanPrompt, MAX_NAME) || firstMeaningfulLine(title, MAX_NAME) || (isSubagent ? 'Subagent' : 'Main session')
  const lastTool = [...tools].reverse().find(tool => tool.status === 'running')
  let activity
  if (status === 'failed') activity = { kind: 'failed', ...(failureMessage ? { label: failureMessage } : {}), ...(endedAt ? { at: endedAt } : {}) }
  else if (status === 'interrupted') activity = { kind: 'interrupted', ...(endedAt ? { at: endedAt } : {}) }
  else if (status === 'done') activity = { kind: 'done', ...(endedAt ? { at: endedAt } : {}) }
  else if (lastTool) activity = { kind: 'tool', tool: lastTool.name, ...(lastTool.hint ? { hint: lastTool.hint } : {}), ...(lastTool.at ? { at: lastTool.at } : {}) }
  else if (lastUserAt > lastAssistantAt) activity = { kind: 'thinking', ...(lastAt ? { at: lastAt } : {}) }
  else activity = { kind: 'responding', ...(lastAt ? { at: lastAt } : {}) }

  return normalizeAgentNode({
    id, parentId, rootId,
    projectKey: cwd,
    name, role: isSubagent ? 'subagent' : 'main',
    agentType: isSubagent ? String(header.agentPreset || 'subagent') : 'main',
    source: 'dsh', agent: 'dsh', agentName: 'DSH', capability: 'sessions',
    model: model || 'unknown', status, activity, prompt: cleanPrompt,
    preview: cleanMarkdown(lastAssistantText, MAX_PREVIEW),
    startedAt, endedAt, durationMs, tokens,
    tools: tools.slice(-MAX_TOOLS).map(tool => ({
      name: tool.name, ...(tool.hint ? { hint: tool.hint } : {}), status: tool.status, ...(tool.at ? { at: tool.at } : {}),
    })),
    toolCount,
    depth: isSubagent ? Math.max(1, depthNum) : 0,
    updatedAt: Math.max(lastAt || 0, parseTime(header.createdAt) || 0, mtimeMs || 0),
  }, { source: 'dsh', agent: 'dsh', agentName: 'DSH' })
}

export default {
  id: 'dsh',
  name: 'DSH',
  kind: 'cli',
  agent: 'dsh',
  capability: 'sessions',
  scan(context) {
    const roots = [
      path.join(context.home, '.dsh', 'sessions'),
      context.env?.DSH_HOME ? path.join(context.env.DSH_HOME, 'sessions') : null,
      context.dataDir ? path.join(context.dataDir, 'dsh', 'sessions') : null,
    ].filter(Boolean)
    const files = collectRecentFiles(roots, name => /^session\.v\d+\.jsonl(?:\.zstd?)?$/i.test(name) || /\.jsonl(?:\.zstd?)?$/i.test(name), { ...context, cap: 14, minFiles: 8 })
    const nodes = []
    for (const file of files) {
      const parse = () => {
        const text = readSessionText(file.path)
        return text ? parseDshSession(text, { mtimeMs: file.mtimeMs, now: context.now }) : null
      }
      const node = context.fileCache
        ? context.fileCache.parse(file.path, file.mtimeMs, file.size, parse, context.now)
        : parse()
      if (node) nodes.push(node)
    }
    return { nodes, edges: [], found: files.length > 0 }
  },
}
