import fs from 'node:fs'
import path from 'node:path'
import {
  ACTIVE_WINDOW_MS, AGENT_META, MAX_NAME, MAX_PREVIEW, MAX_PROMPT, MAX_TOOLS,
  addTokens, cleanMarkdown, collectRecentFiles, contentText, extractTaskPayload, firstMeaningfulLine, isRecord,
  normalizeAgentNode, parseTime, readSessionText, sanitizeText, stripPromptWrappers, toolHint, toolStatusFromOutput,
} from '../shared.mjs'

export function parseGenericJsonl(text, { filePath = '', mtimeMs = 0, now = Date.now() } = {}) {
  if (typeof text !== 'string' || !text) return null
  let meta = {}
  let prompt = ''
  let lastAssistant = ''
  let lastUserAt = 0
  let lastAssistantAt = 0
  let lastAt = 0
  let firstAt = 0
  let tokens = null
  let toolCount = 0
  let explicitStatus = ''
  let failure = ''
  const tools = []
  const openTools = new Map()
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    let event
    try { event = JSON.parse(line) } catch { continue }
    if (!isRecord(event)) continue
    const at = parseTime(event.at ?? event.timestamp ?? event.time)
    if (at) {
      if (!firstAt || at < firstAt) firstAt = at
      if (at > lastAt) lastAt = at
    }
    const type = String(event.type ?? '').toLowerCase()
    if (type === 'session' || type === 'meta') {
      meta = { ...meta, ...event }
      continue
    }
    if (type === 'message' || event.role) {
      if (event.role === 'user' || type === 'user') {
        const raw = stripPromptWrappers(contentText(event.content) || String(event.text ?? ''))
        if (!prompt && raw.trim()) prompt = raw
        lastUserAt = at || lastUserAt
      } else if (['assistant', 'model', 'ai'].includes(String(event.role ?? type).toLowerCase())) {
        const text = contentText(event.content) || String(event.text ?? '')
        if (text.trim()) {
          lastAssistant = text
          lastAssistantAt = at || lastAssistantAt
        }
        if (event.model) meta.model = String(event.model)
        if (event.usage) tokens = addTokens(tokens, event.usage)
      }
      continue
    }
    if (type === 'tool' || type === 'tool_call') {
      toolCount++
      const name = String(event.name ?? event.tool ?? 'tool')
      const callId = String(event.callId ?? event.id ?? `tool-${toolCount}`)
      const item = { callId, name, hint: toolHint(name, event.input ?? event.args ?? event.arguments ?? event.hint ?? ''), status: event.status === 'error' || event.isError ? 'error' : event.status === 'running' ? 'running' : 'done', at }
      tools.push(item)
      if (item.status === 'running') openTools.set(callId, item)
      continue
    }
    if (type === 'tool_result') {
      const callId = String(event.callId ?? event.id ?? '')
      const item = openTools.get(callId)
      if (item) {
        item.status = toolStatusFromOutput(event.output ?? event.result ?? event)
        openTools.delete(callId)
      }
      continue
    }
    if (type === 'status') {
      explicitStatus = String(event.status ?? '').toLowerCase()
      if (explicitStatus === 'failed') failure = sanitizeText(event.error ?? event.message ?? '', 160).trim()
      continue
    }
    if (type === 'tokens' || type === 'usage') {
      tokens = addTokens(tokens, event.usage ?? event)
      continue
    }
    if (type === 'end' || type === 'session_end') {
      explicitStatus = String(event.status ?? 'done').toLowerCase()
      continue
    }
    if (type === 'session_meta') continue
  }
  if (!meta.id && !prompt && !lastAssistant && !tools.length) return null
  const sourceAgent = String(meta.agent ?? meta.agentId ?? 'generic')
  const agentName = String(meta.agentName ?? AGENT_META[sourceAgent]?.name ?? 'Agent')
  const id = String(meta.id ?? path.basename(filePath).replace(/\.jsonl$/i, ''))
  const recent = mtimeMs ? now - mtimeMs <= ACTIVE_WINDOW_MS : lastAt >= now - ACTIVE_WINDOW_MS
  const openTool = [...tools].reverse().find(tool => tool.status === 'running')
  let status
  if (['failed', 'error'].includes(explicitStatus) || failure) status = 'failed'
  else if (['cancelled', 'aborted', 'interrupted'].includes(explicitStatus)) status = 'interrupted'
  else if (['done', 'completed', 'succeeded', 'success'].includes(explicitStatus)) status = 'done'
  else if (['running', 'in_progress', 'waiting', 'pending'].includes(explicitStatus)) status = recent ? (openTool || explicitStatus === 'waiting' ? 'waiting' : 'running') : 'interrupted'
  else if (openTool && recent) status = 'waiting'
  else if (lastUserAt > lastAssistantAt && recent) status = 'running'
  else if (lastAssistant) status = 'done'
  else status = recent ? 'running' : 'interrupted'
  const startedAt = parseTime(meta.startedAt ?? meta.createdAt) || firstAt || mtimeMs || now
  const endedAt = ['done', 'failed', 'interrupted'].includes(status)
    ? (parseTime(meta.endedAt ?? meta.completedAt) || Math.max(lastAssistantAt, lastAt) || mtimeMs || now) : null
  const cleanPrompt = sanitizeText(extractTaskPayload(prompt || meta.prompt || meta.goal || ''), MAX_PROMPT).trim()
  const name = firstMeaningfulLine(meta.name || meta.title || cleanPrompt, MAX_NAME) || agentName
  let activity
  if (status === 'failed') activity = { kind: 'failed', ...(failure ? { label: failure } : {}) }
  else if (status === 'interrupted') activity = { kind: 'interrupted' }
  else if (status === 'done') activity = { kind: 'done', ...(endedAt ? { at: endedAt } : {}) }
  else if (openTool) activity = { kind: 'tool', tool: openTool.name, ...(openTool.hint ? { hint: openTool.hint } : {}), ...(openTool.at ? { at: openTool.at } : {}) }
  else if (lastUserAt > lastAssistantAt) activity = { kind: 'thinking' }
  else activity = { kind: 'responding' }
  return normalizeAgentNode({
    id: `generic:${id}`,
    parentId: meta.parentId ? `generic:${meta.parentId}` : null,
    rootId: `generic:${meta.parentId ?? meta.rootId ?? id}`,
    projectKey: meta.cwd ?? meta.projectKey ?? '',
    projectName: meta.projectName,
    name, role: meta.parentId ? 'subagent' : 'main', agentType: String(meta.agentType ?? (meta.parentId ? 'subagent' : 'main')),
    source: 'generic', agent: sourceAgent, agentName, capability: 'sessions',
    model: String(meta.model ?? 'unknown'), status, activity, prompt: cleanPrompt,
    preview: cleanMarkdown(lastAssistant, MAX_PREVIEW),
    startedAt, endedAt, durationMs: endedAt ? Math.max(0, endedAt - startedAt) : null,
    tokens, tools: tools.slice(-MAX_TOOLS), toolCount,
    depth: meta.parentId ? 1 : 0, updatedAt: Math.max(lastAt || 0, mtimeMs || 0),
  }, { source: 'generic', agent: sourceAgent, agentName })
}

export default {
  id: 'generic',
  name: 'Agent JSONL',
  kind: 'generic',
  agent: 'generic',
  capability: 'sessions',
  scan(context) {
    const roots = [
      path.join(context.home, '.ofm', 'agent-sessions'),
      context.dataDir ? path.join(context.dataDir, 'agent-sessions') : null,
      ...(Array.isArray(context.extraRoots) ? context.extraRoots : []),
    ].filter(Boolean)
    const present = roots.some(root => {
      try { return fs.statSync(root).isDirectory() } catch { return false }
    })
    const files = collectRecentFiles(roots, name => /\.jsonl$/i.test(name), { ...context, cap: 30, minFiles: 10 })
    const nodes = []
    for (const file of files) {
      const parse = () => {
        const text = readSessionText(file.path)
        return text ? parseGenericJsonl(text, { filePath: file.path, mtimeMs: file.mtimeMs, now: context.now }) : null
      }
      const node = context.fileCache
        ? context.fileCache.parse(file.path, file.mtimeMs, file.size, parse, context.now)
        : parse()
      if (node) nodes.push(node)
    }
    return { nodes, edges: [], found: nodes.length > 0 || files.length > 0, present }
  },
}
