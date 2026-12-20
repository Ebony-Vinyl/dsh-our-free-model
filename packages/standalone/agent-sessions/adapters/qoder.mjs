import path from 'node:path'
import {
  ACTIVE_WINDOW_MS, MAX_NAME, MAX_PREVIEW, MAX_PROMPT, MAX_TOOLS,
  addTokens, cleanMarkdown, collectRecentFiles, contentText, extractTaskPayload, firstMeaningfulLine,
  isRecord, normalizeAgentNode, parseTime, readSessionText, sanitizeText, stripPromptWrappers, toolHint,
} from '../shared.mjs'

function qoderModel(value) {
  if (typeof value === 'string') return value.trim()
  if (isRecord(value)) return String(value.id ?? value.modelId ?? value.name ?? value.model ?? '').trim()
  return ''
}

export function parseQoderSession(text, { filePath = '', mtimeMs = 0, now = Date.now() } = {}) {
  if (typeof text !== 'string' || !text) return []
  const records = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    try {
      const parsed = JSON.parse(line)
      if (isRecord(parsed)) records.push(parsed)
    } catch { /* Ignore malformed lines. */ }
  }
  if (!records.length) return []
  const sessionId = records.find(record => typeof record.sessionId === 'string' && record.sessionId.trim())?.sessionId
    ?? path.basename(filePath).replace(/\.jsonl$/i, '')
  let cwd = ''
  let model = ''
  for (const record of records) {
    if (record.type === 'workspace-directories' && Array.isArray(record.directories) && typeof record.directories[0] === 'string') {
      cwd = record.directories[0]
    }
    if (record.type === 'runtime-config' && record.model) model = qoderModel(record.model)
    if (typeof record.cwd === 'string' && record.cwd.trim() && !cwd) cwd = record.cwd
  }

  const groups = new Map()
  for (const record of records) {
    const sideKey = typeof record.agentId === 'string' && record.agentId.trim() && record.agentId !== sessionId
      ? record.agentId
      : record.isSidechain === true ? String(record.agentType ?? 'sidechain') : null
    const key = sideKey || '__main__'
    const list = groups.get(key) ?? []
    list.push(record)
    groups.set(key, list)
  }

  const nodes = []
  for (const [key, list] of groups) {
    const isSubagent = key !== '__main__'
    let groupModel = model
    let userPrompt = ''
    let lastAssistantText = ''
    let lastUserAt = 0
    let lastAssistantAt = 0
    let lastToolAt = 0
    let lastItem = ''
    let firstAt = 0
    let lastAt = 0
    let tokens = null
    let toolCount = 0
    let agentType = isSubagent ? key : 'main'
    const tools = []
    const openTools = new Map()
    for (const record of list) {
      const at = parseTime(record.timestamp)
      if (at) {
        if (!firstAt || at < firstAt) firstAt = at
        if (at > lastAt) lastAt = at
      }
      if (record.type === 'runtime-config' && record.model) groupModel = qoderModel(record.model)
      if (record.cwd && typeof record.cwd === 'string' && !cwd) cwd = record.cwd
      if (isSubagent && typeof record.agentType === 'string' && record.agentType.trim()) agentType = record.agentType.trim()
      if (record.type !== 'user' && record.type !== 'assistant') continue
      const message = isRecord(record.message) ? record.message : null
      if (!message) continue
      if (record.type === 'assistant') {
        if (typeof message.model === 'string' && message.model.trim() && !/^<.*>$/.test(message.model)) groupModel = message.model.trim()
        if (isRecord(message.usage)) {
          tokens = addTokens(tokens, {
            input_tokens: message.usage.input_tokens,
            output_tokens: message.usage.output_tokens,
            cache_read_input_tokens: message.usage.cache_read_input_tokens,
            cache_creation_input_tokens: message.usage.cache_creation_input_tokens,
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
      } else {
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
        const raw = contentText(content) || (typeof record.humanInput === 'string' ? record.humanInput : '')
        const cleaned = extractTaskPayload(stripPromptWrappers(raw))
        if (cleaned.trim()) {
          if (!userPrompt) userPrompt = cleaned
          lastUserAt = at || lastUserAt
          lastItem = 'user'
        }
      }
    }
    const age = mtimeMs ? Math.max(0, now - mtimeMs) : 0
    const recent = mtimeMs > 0 && age <= ACTIVE_WINDOW_MS
    let status
    if (openTools.size) status = recent ? 'waiting' : 'interrupted'
    else if (lastUserAt && lastUserAt > lastAssistantAt && lastUserAt > lastToolAt) status = recent ? 'running' : 'interrupted'
    else if (lastAssistantText) status = 'done'
    else status = 'interrupted'
    const startedAt = firstAt || mtimeMs || now
    const endedAt = status === 'done' ? (lastAssistantAt || lastAt || mtimeMs || now) : status === 'interrupted' ? (lastAt || mtimeMs || now) : null
    const prompt = sanitizeText(userPrompt || (isSubagent ? agentType : 'Main session'), MAX_PROMPT).trim()
    const name = firstMeaningfulLine(prompt, MAX_NAME) || (isSubagent ? agentType : 'Main session')
    const lastTool = [...tools].reverse().find(tool => tool.status === 'running')
    let activity
    if (status === 'done') activity = { kind: 'done', ...(endedAt ? { at: endedAt } : {}) }
    else if (status === 'interrupted') activity = { kind: 'interrupted', ...(endedAt ? { at: endedAt } : {}) }
    else if (lastTool) activity = { kind: 'tool', tool: lastTool.name, ...(lastTool.hint ? { hint: lastTool.hint } : {}), ...(lastTool.at ? { at: lastTool.at } : {}) }
    else if (lastItem === 'reasoning') activity = { kind: 'thinking', ...(lastAt ? { at: lastAt } : {}) }
    else activity = { kind: 'responding', ...(lastAt ? { at: lastAt } : {}) }
    const mainId = `qoder:${sessionId}`
    const id = isSubagent ? `${mainId}:${key}` : mainId
    nodes.push(normalizeAgentNode({
      id, parentId: isSubagent ? mainId : null, rootId: mainId,
      projectKey: cwd,
      name, role: isSubagent ? 'subagent' : 'main', agentType,
      source: 'qoder', agent: 'qoder', agentName: 'Qoder', capability: 'sessions',
      model: groupModel || 'unknown', status, activity, prompt,
      preview: cleanMarkdown(lastAssistantText, MAX_PREVIEW),
      startedAt, endedAt,
      durationMs: endedAt ? Math.max(0, endedAt - startedAt) : null,
      tokens,
      tools: tools.slice(-MAX_TOOLS).map(tool => ({
        name: tool.name, ...(tool.hint ? { hint: tool.hint } : {}), status: tool.status, ...(tool.at ? { at: tool.at } : {}),
      })),
      toolCount,
      depth: isSubagent ? 1 : 0,
      updatedAt: Math.max(lastAt || 0, mtimeMs || 0, firstAt || 0),
    }, { source: 'qoder', agent: 'qoder', agentName: 'Qoder' }))
  }
  return nodes
}

export default {
  id: 'qoder',
  name: 'Qoder',
  kind: 'ide',
  agent: 'qoder',
  capability: 'sessions',
  scan(context) {
    const roots = [
      path.join(context.home, '.qoder', 'projects'),
      context.dataDir ? path.join(context.dataDir, 'clients', 'qoder', 'projects') : null,
    ].filter(Boolean)
    const files = collectRecentFiles(roots, name => /\.jsonl$/i.test(name), { ...context, cap: 30, minFiles: 12 })
    const nodes = []
    for (const file of files) {
      const parse = () => {
        const text = readSessionText(file.path)
        return text ? parseQoderSession(text, { filePath: file.path, mtimeMs: file.mtimeMs, now: context.now }) : []
      }
      const parsed = context.fileCache
        ? context.fileCache.parse(file.path, file.mtimeMs, file.size, parse, context.now)
        : parse()
      nodes.push(...parsed)
    }
    return { nodes, edges: [], found: files.length > 0 }
  },
}
