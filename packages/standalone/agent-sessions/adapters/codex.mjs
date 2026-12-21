import fs from 'node:fs'
import path from 'node:path'
import {
  ACTIVE_WINDOW_MS, HOUR_MS, MAX_NAME, MAX_PREVIEW, MAX_PROMPT, MAX_TOOLS,
  cleanMarkdown, collectRecentFiles, contentText, extractTaskPayload, firstMeaningfulLine, isRecord,
  normalizeAgentNode, normalizeTokens, parseTime, readSessionText, sanitizeText, stripPromptWrappers,
  toolHint, toolStatusFromOutput,
} from '../shared.mjs'

const THREAD_RE = /rollout-.*?-([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.jsonl(?:\.zst)?$/i

function agentTypeFromPath(agentPath, agentRole) {
  const trimmed = String(agentPath ?? '').replace(/[\\/]+$/, '')
  const last = trimmed.split(/[\\/]/).filter(Boolean).at(-1)
  return String(last || agentRole || 'subagent').slice(0, 64)
}

function recentDayRoots(root, windowHours, now) {
  if (!fs.existsSync(root)) return []
  const cutoff = now - (windowHours ?? 72) * HOUR_MS
  const days = []
  let years
  try { years = fs.readdirSync(root, { withFileTypes: true }).filter(entry => entry.isDirectory() && /^\d{4}$/.test(entry.name)) } catch { return [] }
  for (const year of years) {
    const yearPath = path.join(root, year.name)
    let months
    try { months = fs.readdirSync(yearPath, { withFileTypes: true }).filter(entry => entry.isDirectory() && /^\d{2}$/.test(entry.name)) } catch { continue }
    for (const month of months) {
      const monthPath = path.join(yearPath, month.name)
      let dates
      try { dates = fs.readdirSync(monthPath, { withFileTypes: true }).filter(entry => entry.isDirectory() && /^\d{2}$/.test(entry.name)) } catch { continue }
      for (const date of dates) {
        const at = Date.parse(`${year.name}-${month.name}-${date.name}T23:59:59.999Z`)
        if (Number.isFinite(at)) days.push({ path: path.join(monthPath, date.name), at })
      }
    }
  }
  if (!days.length) return [root]
  const fresh = days.filter(day => day.at >= cutoff).sort((left, right) => right.at - left.at)
  if (fresh.length) return fresh.map(day => day.path)
  return days.sort((left, right) => right.at - left.at).slice(0, 2).map(day => day.path)
}

export function parseCodexSession(text, { filePath = '', mtimeMs = 0, now = Date.now() } = {}) {
  if (typeof text !== 'string' || !text) return null
  let meta = null
  let model = ''
  let cwd = ''
  let originator = ''
  let modelProvider = ''
  let metaTimestamp = 0
  let threadSource = ''
  let spawn = null
  let parentId = ''
  let agentPath = ''
  let nickname = ''
  let agentRole = ''
  let depth = 0
  let sessionId = ''
  const userParts = []
  const agentPrompts = []
  const interAgent = []
  let lastAssistantText = ''
  let lastAssistantAt = 0
  let lastResponseType = ''
  let tokens = null
  let toolCount = 0
  let failedMessage = ''
  let aborted = false
  const tools = []
  const openTools = new Map()
  const lifecycle = []
  let firstAt = 0
  let lastAt = 0

  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue
    let event
    try { event = JSON.parse(line) } catch { continue }
    if (!isRecord(event)) continue
    const at = parseTime(event.timestamp)
    if (at) {
      if (!firstAt || at < firstAt) firstAt = at
      if (at > lastAt) lastAt = at
    }
    const payload = isRecord(event.payload) ? event.payload : {}
    if (event.type === 'session_meta') {
      if (meta) {
        if (!cwd && typeof payload.cwd === 'string' && payload.cwd.trim()) cwd = payload.cwd
        if (!modelProvider && typeof payload.model_provider === 'string' && payload.model_provider.trim()) modelProvider = payload.model_provider
        if (!metaTimestamp) metaTimestamp = parseTime(payload.timestamp)
        continue
      }
      meta = payload
      sessionId = String(payload.session_id ?? payload.id ?? '').trim()
      cwd = typeof payload.cwd === 'string' ? payload.cwd : cwd
      originator = typeof payload.originator === 'string' ? payload.originator : originator
      modelProvider = typeof payload.model_provider === 'string' ? payload.model_provider : modelProvider
      threadSource = typeof payload.thread_source === 'string' ? payload.thread_source : threadSource
      spawn = isRecord(payload.source?.subagent?.thread_spawn) ? payload.source.subagent.thread_spawn : null
      if (!spawn && isRecord(payload.source?.subagent)) spawn = payload.source.subagent
      parentId = String(payload.parent_thread_id ?? spawn?.parent_thread_id ?? '').trim()
      agentPath = String(spawn?.agent_path ?? payload.agent_path ?? '').trim()
      nickname = String(spawn?.agent_nickname ?? payload.agent_nickname ?? '').trim()
      agentRole = String(spawn?.agent_role ?? payload.agent_role ?? '').trim()
      depth = Number.isInteger(spawn?.depth) ? Math.max(0, spawn.depth) : parentId ? 1 : 0
      metaTimestamp = parseTime(payload.timestamp)
      continue
    }
    if (event.type === 'turn_context') {
      if (typeof payload.model === 'string' && payload.model.trim()) model = payload.model.trim()
      if (typeof payload.cwd === 'string' && payload.cwd.trim()) cwd = payload.cwd
      continue
    }
    if (event.type === 'event_msg') {
      if (payload.type === 'thread_settings_applied' && typeof payload.thread_settings?.model === 'string') {
        model = payload.thread_settings.model
      }
      if (payload.type === 'task_started') {
        lifecycle.push({ type: 'started', at: parseTime(payload.started_at) || at })
      } else if (payload.type === 'task_complete') {
        const ended = parseTime(payload.completed_at) || at
        lifecycle.push({ type: 'completed', at: ended, durationMs: Number.isFinite(payload.duration_ms) ? payload.duration_ms : null })
        if (typeof payload.last_agent_message === 'string' && payload.last_agent_message.trim()) {
          lastAssistantText = payload.last_agent_message.trim()
          lastAssistantAt = ended || at || lastAssistantAt
        }
      } else if (payload.type === 'turn_aborted' || payload.type === 'interrupted') {
        aborted = true
        lifecycle.push({ type: 'aborted', at })
      } else if (payload.type === 'error') {
        failedMessage = sanitizeText(payload.message ?? payload.error ?? payload.code ?? 'error', 240).trim()
        lifecycle.push({ type: 'error', at })
      } else if (payload.type === 'token_count') {
        const normalized = normalizeTokens(payload.info?.total_token_usage ?? payload.info?.last_token_usage)
        if (normalized) tokens = normalized
      }
      continue
    }
    if (event.type === 'response_item') {
      const type = payload.type
      if (type === 'message') {
        const role = payload.role
        const rawText = contentText(payload.content) || (typeof payload.text === 'string' ? payload.text : '')
        if (role === 'user' && rawText.trim()) {
          const cleaned = stripPromptWrappers(rawText)
          if (cleaned.trim()) userParts.push(cleaned)
          lastResponseType = 'user'
        } else if (role === 'assistant' && rawText.trim()) {
          lastAssistantText = rawText
          lastAssistantAt = at || lastAssistantAt
          lastResponseType = 'message'
        }
      } else if (type === 'agent_message') {
        const cleaned = extractTaskPayload(stripPromptWrappers(contentText(payload.content)))
        interAgent.push({
          author: typeof payload.author === 'string' ? payload.author : '',
          recipient: typeof payload.recipient === 'string' ? payload.recipient : '',
          at,
          text: cleaned,
        })
        if (cleaned.trim()) {
          agentPrompts.push(cleaned)
          if (!lastAssistantText) {
            lastAssistantText = cleaned
            lastAssistantAt = at || lastAssistantAt
          }
        }
        lastResponseType = 'agent_message'
      } else if (type === 'reasoning') {
        lastResponseType = 'reasoning'
      } else if (type === 'function_call' || type === 'custom_tool_call' || type === 'local_shell_call') {
        toolCount++
        const name = String(payload.name ?? (type === 'local_shell_call' ? 'local_shell' : 'tool')).trim() || 'tool'
        const callId = String(payload.call_id ?? payload.id ?? `tool-${toolCount}`)
        const rawInput = payload.arguments ?? payload.input ?? payload.action ?? payload
        const status = payload.status === 'failed' || payload.status === 'error' ? 'error' : payload.status === 'completed' ? 'done' : 'running'
        const item = { callId, name, hint: toolHint(name, rawInput), status, at: at || lastAt || 0 }
        tools.push(item)
        if (status === 'running') openTools.set(callId, item)
        else openTools.delete(callId)
        lastResponseType = 'tool'
      } else if (type === 'function_call_output' || type === 'custom_tool_call_output' || type === 'local_shell_call_output') {
        const callId = String(payload.call_id ?? payload.id ?? '')
        const item = openTools.get(callId)
        if (item) {
          item.status = toolStatusFromOutput(payload.output ?? payload)
          openTools.delete(callId)
        }
        lastResponseType = 'tool_output'
      }
    }
  }

  if (!meta) return null
  const match = THREAD_RE.exec(path.basename(filePath))
  const id = String(meta.id ?? match?.[1] ?? meta.session_id ?? '').trim()
  if (!id) return null
  const rootId = sessionId || parentId || id
  if (!parentId && threadSource === 'subagent') parentId = rootId
  const isSubagent = Boolean(parentId || threadSource === 'subagent')
  const effectiveParent = parentId && parentId !== id ? parentId : null
  const age = mtimeMs ? Math.max(0, now - mtimeMs) : 0
  const recent = mtimeMs > 0 && age <= ACTIVE_WINDOW_MS
  const lastLifecycle = lifecycle.at(-1)
  let status
  if (lastLifecycle?.type === 'error') status = 'failed'
  else if (lastLifecycle?.type === 'aborted') status = 'interrupted'
  else if (lastLifecycle?.type === 'completed') status = 'done'
  else if (lastLifecycle?.type === 'started') status = recent ? (openTools.size ? 'waiting' : 'running') : 'interrupted'
  else if (recent && (openTools.size || lastResponseType !== 'message')) status = openTools.size ? 'waiting' : 'running'
  else if (lastAssistantText) status = 'done'
  else status = 'interrupted'

  const promptCandidates = isSubagent ? [...agentPrompts, ...userParts] : [...userParts, ...agentPrompts]
  const prompt = sanitizeText(
    promptCandidates.find(value => value.trim()) ?? (isSubagent ? agentPath || nickname || 'Subagent' : originator || 'Main session'),
    MAX_PROMPT,
  ).trim()
  const agentType = isSubagent ? agentTypeFromPath(agentPath, agentRole) : 'main'
  const name = firstMeaningfulLine(prompt, MAX_NAME) || (isSubagent ? agentType : 'Main session')
  const startedAt = (lifecycle[0]?.at || firstAt || metaTimestamp || mtimeMs || now) ?? null
  let endedAt = null
  if (lastLifecycle && lastLifecycle.type !== 'started') endedAt = lastLifecycle.at || lastAt || mtimeMs || null
  else if (status === 'done') endedAt = lastAssistantAt || lastAt || mtimeMs || null
  else if (status === 'interrupted') endedAt = lastAt || mtimeMs || null
  const durationMs = startedAt && endedAt
    ? Math.max(0, endedAt - startedAt)
    : status === 'done' && Number.isFinite(lastLifecycle?.durationMs) ? lastLifecycle.durationMs : null
  const lastTool = [...tools].reverse().find(tool => tool.status === 'running')
  let activity
  if (status === 'failed') activity = { kind: 'failed', ...(failedMessage ? { label: failedMessage } : {}), ...(endedAt || lastAt ? { at: endedAt || lastAt } : {}) }
  else if (status === 'interrupted') activity = { kind: 'interrupted', ...(endedAt || lastAt ? { at: endedAt || lastAt } : {}) }
  else if (status === 'done') activity = { kind: 'done', ...(endedAt || lastAt ? { at: endedAt || lastAt } : {}) }
  else if (lastTool) activity = { kind: 'tool', tool: lastTool.name, ...(lastTool.hint ? { hint: lastTool.hint } : {}), ...(lastTool.at ? { at: lastTool.at } : {}) }
  else if (lastResponseType === 'reasoning' || lastResponseType === 'user') activity = { kind: 'thinking', ...(lastAt ? { at: lastAt } : {}) }
  else activity = { kind: 'responding', ...(lastAt ? { at: lastAt } : {}) }

  return {
    node: normalizeAgentNode({
      id, parentId: effectiveParent, rootId,
      projectKey: cwd,
      name, role: isSubagent ? 'subagent' : 'main', agentType,
      ...(nickname ? { nickname } : {}),
      ...(agentPath ? { agentPath } : {}),
      source: 'codex', agent: 'codex', agentName: 'Codex', capability: 'sessions',
      model: model || modelProvider || 'unknown',
      status, activity, prompt,
      preview: cleanMarkdown(lastAssistantText, MAX_PREVIEW),
      startedAt, endedAt, durationMs, tokens,
      tools: tools.slice(-MAX_TOOLS).map(tool => ({
        name: tool.name, ...(tool.hint ? { hint: tool.hint } : {}), status: tool.status, ...(tool.at ? { at: tool.at } : {}),
      })),
      toolCount,
      depth: isSubagent ? Math.max(1, depth) : 0,
      updatedAt: Math.max(lastAt || 0, metaTimestamp || 0, mtimeMs || 0),
    }, { source: 'codex', agent: 'codex', agentName: 'Codex' }),
    interAgent,
    cwd,
  }
}

export default {
  id: 'codex',
  name: 'Codex',
  kind: 'cli',
  agent: 'codex',
  capability: 'sessions',
  scan(context) {
    const roots = [
      path.join(context.home, '.codex', 'sessions'),
      context.env?.CODEX_HOME ? path.join(context.env.CODEX_HOME, 'sessions') : null,
      context.dataDir ? path.join(context.dataDir, 'clients', 'codex', 'sessions') : null,
      context.dataDir ? path.join(context.dataDir, 'clients', 'codex-desktop', 'sessions') : null,
    ].filter(Boolean)
    const dayRoots = roots.flatMap(root => recentDayRoots(root, context.windowHours, context.now))
    const files = collectRecentFiles(dayRoots, name => /\.jsonl(?:\.zst)?$/i.test(name), { ...context, cap: 20, minFiles: 14 })
    const nodes = []
    const edges = []
    const messages = []
    for (const file of files) {
      const parse = () => {
        const text = readSessionText(file.path)
        return text ? parseCodexSession(text, { filePath: file.path, mtimeMs: file.mtimeMs, now: context.now }) : null
      }
      const parsed = context.fileCache
        ? context.fileCache.parse(file.path, file.mtimeMs, file.size, parse, context.now)
        : parse()
      if (!parsed) continue
      nodes.push(parsed.node)
      for (const message of parsed.interAgent) {
        messages.push({ ...message, ownerPath: parsed.node.agentPath || '/root', ownerId: parsed.node.id, rootId: parsed.node.rootId })
      }
    }
    const byRoot = new Map()
    for (const node of nodes) {
      const scope = node.rootId || node.id
      const rows = byRoot.get(scope) ?? []
      rows.push(node)
      byRoot.set(scope, rows)
    }
    const edgeSet = new Set()
    for (const message of messages) {
      const rows = byRoot.get(message.rootId) ?? []
      const byPath = new Map()
      const mainNode = rows.find(node => node.role === 'main') ?? rows.find(node => !node.parentId)
      if (mainNode) byPath.set('/root', mainNode.id)
      for (const node of rows) if (node.agentPath) byPath.set(node.agentPath, node.id)
      const from = byPath.get(message.author) ?? (message.ownerPath === message.author ? message.ownerId : null)
      const to = byPath.get(message.recipient)
      if (!from || !to || from === to) continue
      const key = `${from}->${to}`
      if (edgeSet.has(key)) continue
      edgeSet.add(key)
      edges.push({ from, to, kind: 'message' })
    }
    return { nodes, edges, found: files.length > 0 }
  },
}
