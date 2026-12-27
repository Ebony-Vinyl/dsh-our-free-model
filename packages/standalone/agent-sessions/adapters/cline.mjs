import fs from 'node:fs'
import path from 'node:path'
import {
  ACTIVE_WINDOW_MS, MAX_NAME, MAX_PREVIEW, MAX_PROMPT, MAX_TOOLS,
  addTokens, cleanMarkdown, contentText, extractTaskPayload, firstMeaningfulLine, isRecord,
  normalizeAgentNode, parseJsonArg, parseTime, readJsonFile, sanitizeText,
  stripPromptWrappers, toolHint,
} from '../shared.mjs'

function hostBases(home, env = {}) {
  const bases = []
  if (env.APPDATA) {
    for (const host of ['Code', 'Code - Insiders', 'Cursor', 'Windsurf', 'Trae', 'Qoder']) {
      bases.push(path.join(env.APPDATA, host, 'User', 'globalStorage'))
    }
  }
  bases.push(path.join(home, '.config', 'Code', 'User', 'globalStorage'))
  bases.push(path.join(home, '.config', 'Code - Insiders', 'User', 'globalStorage'))
  bases.push(path.join(home, 'Library', 'Application Support', 'Code', 'User', 'globalStorage'))
  return bases
}

function parseApiHistory(value) {
  if (Array.isArray(value)) return value
  if (isRecord(value) && Array.isArray(value.messages)) return value.messages
  return []
}

function parseUiMessages(value) {
  if (Array.isArray(value)) return value
  if (isRecord(value) && Array.isArray(value.messages)) return value.messages
  return []
}

function historyFromApi(messages) {
  let prompt = ''
  let preview = ''
  let toolCount = 0
  let tokens = null
  let firstAt = 0
  let lastAt = 0
  let lastRole = ''
  const tools = []
  const openTools = new Map()
  for (const message of messages) {
    if (!isRecord(message)) continue
    const role = String(message.role ?? '').toLowerCase()
    const at = parseTime(message.timestamp ?? message.ts)
    if (at) {
      if (!firstAt || at < firstAt) firstAt = at
      if (at > lastAt) lastAt = at
    }
    const content = message.content
    if (role === 'user') {
      if (Array.isArray(content)) {
        const results = content.filter(block => isRecord(block) && block.type === 'tool_result')
        if (results.length) {
          for (const block of results) {
            const item = openTools.get(String(block.tool_use_id ?? block.toolUseId ?? ''))
            if (item) {
              item.status = block.is_error === true || block.isError === true ? 'error' : 'done'
              openTools.delete(String(block.tool_use_id ?? block.toolUseId ?? ''))
            }
          }
          lastRole = 'tool'
          continue
        }
      }
      const text = stripPromptWrappers(contentText(content) || (typeof content === 'string' ? content : ''))
      if (!prompt && text.trim()) prompt = text
      lastRole = 'user'
    } else if (role === 'assistant') {
      const usage = message.usage ?? message.tokens
      if (usage) tokens = addTokens(tokens, usage)
      const blocks = Array.isArray(content) ? content : [{ type: 'text', text: content }]
      let text = ''
      for (const block of blocks) {
        if (!isRecord(block)) continue
        if (block.type === 'text' && typeof block.text === 'string') text += block.text
        else if (block.type === 'tool_use') {
          toolCount++
          const name = String(block.name ?? 'tool')
          const callId = String(block.id ?? `tool-${toolCount}`)
          const item = { callId, name, hint: toolHint(name, block.input ?? ''), status: 'running', at }
          tools.push(item)
          openTools.set(callId, item)
        } else if (block.type === 'tool_result') {
          const callId = String(block.tool_use_id ?? block.toolUseId ?? '')
          const item = openTools.get(callId)
          if (item) {
            item.status = block.is_error === true || block.isError === true ? 'error' : 'done'
            openTools.delete(callId)
          }
        }
      }
      if (text.trim()) preview = text
      lastRole = 'assistant'
    }
  }
  return { prompt, preview, tools, toolCount, tokens, openTools, firstAt, lastAt, lastRole }
}

function extractParent(value) {
  if (!isRecord(value)) return ''
  const id = value.parentTaskId ?? value.parent_task_id ?? value.parentId ?? value.parentTask ?? value.parent_task
  return typeof id === 'string' ? id.trim() : ''
}

function modelFromMetadata(metadata) {
  if (!isRecord(metadata)) return ''
  const usage = metadata.model_usage ?? metadata.modelUsage
  if (isRecord(usage)) {
    const keys = Object.keys(usage)
    if (keys.length) return String(keys.at(-1))
  }
  return String(metadata.modelId ?? metadata.model_id ?? metadata.model ?? '').trim()
}

function tokenFromMetadata(metadata) {
  if (!isRecord(metadata)) return null
  let tokens = null
  const usage = metadata.model_usage ?? metadata.modelUsage
  if (isRecord(usage)) {
    for (const row of Object.values(usage)) {
      if (!isRecord(row)) continue
      tokens = addTokens(tokens, {
        input_tokens: row.tokensIn ?? row.inputTokens ?? row.input_tokens,
        output_tokens: row.tokensOut ?? row.outputTokens ?? row.output_tokens,
        cache_read_input_tokens: row.cacheReads ?? row.cache_read_input_tokens,
        cache_creation_input_tokens: row.cacheWrites ?? row.cache_creation_input_tokens,
      })
    }
  }
  if (!tokens) tokens = addTokens(null, metadata.tokens ?? metadata.usage ?? metadata)
  return tokens
}

function createClineAdapter({ id, name: agentName, extensions, agent }) {
  return {
    id,
    name: agentName,
    kind: 'extension',
    agent,
    capability: 'sessions',
    scan(context) {
      const taskDirs = new Map()
      const historyRows = []
      let found = false
      for (const base of hostBases(context.home, context.env)) {
        for (const extension of extensions) {
          const root = path.join(base, extension, 'tasks')
          const historyFile = path.join(base, extension, 'taskHistory.json')
          if (fs.existsSync(historyFile)) {
            found = true
            const history = readJsonFile(historyFile, 4 * 1024 * 1024)
            if (Array.isArray(history)) {
              for (const entry of history) if (isRecord(entry) && entry.id) historyRows.push(entry)
            }
          }
          if (!fs.existsSync(root)) continue
          found = true
          for (const entry of fs.readdirSync(root, { withFileTypes: true }).slice(0, 300)) {
            if (!entry.isDirectory()) continue
            const dir = path.join(root, entry.name)
            let mtimeMs = 0
            for (const file of ['api_conversation_history.json', 'ui_messages.json', 'task_metadata.json', 'history_item.json']) {
              try {
                const stat = fs.statSync(path.join(dir, file))
                if (stat.isFile() && stat.mtimeMs > mtimeMs) mtimeMs = stat.mtimeMs
              } catch { /* optional file */ }
            }
            if (!mtimeMs) continue
            const key = path.resolve(dir)
            if (!taskDirs.has(key)) taskDirs.set(key, { dir, taskId: entry.name, mtimeMs })
          }
        }
      }
      const nodes = []
      for (const entry of [...historyRows].sort((left, right) => (parseTime(right.ts) || 0) - (parseTime(left.ts) || 0)).slice(0, 30)) {
        const taskId = String(entry.id)
        if ([...taskDirs.values()].some(row => row.taskId === taskId)) continue
        const at = parseTime(entry.ts ?? entry.timestamp) || context.now
        const prompt = sanitizeText(extractTaskPayload(stripPromptWrappers(String(entry.task ?? entry.prompt ?? ''))), MAX_PROMPT).trim()
        if (!prompt) continue
        const tokens = addTokens(null, { input_tokens: entry.tokensIn ?? entry.tokens_in, output_tokens: entry.tokensOut ?? entry.tokens_out })
        const rawStatus = String(entry.status ?? '').toLowerCase()
        const status = ['failed', 'error'].includes(rawStatus) ? 'failed' : ['cancelled', 'interrupted'].includes(rawStatus) ? 'interrupted' : 'done'
        const parentId = extractParent(entry)
        nodes.push(normalizeAgentNode({
          id: `${id}:${taskId}`,
          parentId: parentId ? `${id}:${parentId}` : null,
          rootId: `${id}:${parentId || taskId}`,
          name: firstMeaningfulLine(prompt, MAX_NAME) || `${agentName} task`,
          role: parentId ? 'subagent' : 'main', agentType: parentId ? `${id}-subagent` : 'main',
          source: id, agent, agentName, capability: 'sessions',
          model: String(entry.modelId ?? entry.model ?? 'unknown'),
          status, activity: { kind: status === 'failed' ? 'failed' : status === 'interrupted' ? 'interrupted' : 'done', ...(at ? { at } : {}) },
          prompt, preview: '', startedAt: at, endedAt: at, durationMs: null,
          tokens, tools: [], toolCount: Number.isFinite(entry.totalToolUseCount) ? entry.totalToolUseCount : 0,
          depth: parentId ? 1 : 0, updatedAt: at,
        }, { source: id, agent, agentName }))
      }
      const cutoff = context.now - (context.windowHours ?? 72) * 3_600_000
      const sorted = [...taskDirs.values()].sort((left, right) => right.mtimeMs - left.mtimeMs)
      const fresh = sorted.filter(row => row.mtimeMs >= cutoff)
      const selected = (fresh.length ? fresh : sorted).slice(0, Math.min(30, Math.max(10, Math.ceil((context.limit ?? 120) * 0.35))))
      for (const row of selected) {
        const api = parseApiHistory(readJsonFile(path.join(row.dir, 'api_conversation_history.json'), 12 * 1024 * 1024))
        const ui = parseUiMessages(readJsonFile(path.join(row.dir, 'ui_messages.json'), 12 * 1024 * 1024))
        const metadata = readJsonFile(path.join(row.dir, 'task_metadata.json'), 4 * 1024 * 1024)
        const history = readJsonFile(path.join(row.dir, 'history_item.json'), 1024 * 1024)
        const parsed = historyFromApi(api)
        let prompt = parsed.prompt
        let preview = parsed.preview
        let firstAt = parsed.firstAt
        let lastAt = parsed.lastAt
        let lastRole = parsed.lastRole
        let parentId = extractParent(metadata) || extractParent(history) || ''
        let statusFromMeta = String(metadata?.status ?? history?.status ?? '').toLowerCase()
        let apiModel = ''
        for (const message of ui) {
          if (!isRecord(message)) continue
          const at = parseTime(message.ts ?? message.timestamp)
          if (at) {
            if (!firstAt || at < firstAt) firstAt = at
            if (at > lastAt) lastAt = at
          }
          parentId = parentId || extractParent(message)
          if (!prompt && typeof message.text === 'string' && ['say', 'ask'].includes(message.type) && (message.say === 'task' || message.say === 'text' || message.ask === 'tool')) prompt = message.text
          if (typeof message.text === 'string' && ['say'].includes(message.type) && message.say === 'text' && message.text.trim()) {
            preview = message.text
            lastRole = 'assistant'
          }
          if (message.type === 'say' && message.say === 'api_req_started' && typeof message.text === 'string') {
            const info = parseJsonArg(message.text)
            if (info?.model || info?.modelId) {
              apiModel = info.model ?? info.modelId
            }
          }
        }
        const historyTask = typeof history?.task === 'string' ? history.task.trim() : ''
        const summaryText = [metadata?.summary, history?.summary, metadata?.title].find(value => typeof value === 'string' && value.trim()) ?? ''
        prompt = prompt || historyTask || ''
        preview = preview || (summaryText && summaryText.trim() !== prompt ? summaryText.trim() : '') || (historyTask && !parsed.prompt ? historyTask : '') || ''
        const metadataModel = apiModel || modelFromMetadata(metadata)
        let model = String(metadataModel || history?.modelId || history?.model || '').trim()
        if (model && model.includes('/')) model = model
        else if (metadataModel) model = metadataModel
        const tokens = tokenFromMetadata(metadata) ?? addTokens(null, {
          input_tokens: history?.tokensIn ?? history?.tokens_in,
          output_tokens: history?.tokensOut ?? history?.tokens_out,
        })
        const recent = context.now - row.mtimeMs <= ACTIVE_WINDOW_MS
        const openTools = [...parsed.openTools.values()].filter(tool => tool.status === 'running')
        let status
        const metaStatus = statusFromMeta
        if (['failed', 'error'].includes(metaStatus)) status = 'failed'
        else if (['cancelled', 'canceled', 'aborted', 'interrupted'].includes(metaStatus)) status = 'interrupted'
        else if (['completed', 'complete', 'done', 'success', 'resolved'].includes(metaStatus)) status = 'done'
        else if (['running', 'active', 'in_progress', 'in-progress'].includes(metaStatus)) status = recent ? (openTools.length ? 'waiting' : 'running') : 'interrupted'
        else if (openTools.length) status = recent ? 'waiting' : 'interrupted'
        else if (lastRole === 'user' && recent) status = 'running'
        else if (preview || lastRole === 'assistant') status = 'done'
        else status = recent ? 'running' : 'interrupted'
        const startedAt = parseTime(history?.ts ?? metadata?.createdAt) || firstAt || row.mtimeMs || context.now
        const endedAt = ['done', 'failed', 'interrupted'].includes(status) ? (lastAt || row.mtimeMs || context.now) : null
        const cleanPrompt = sanitizeText(extractTaskPayload(stripPromptWrappers(prompt || history?.task || row.taskId)), MAX_PROMPT).trim()
        const name = firstMeaningfulLine(cleanPrompt, MAX_NAME) || `${agentName} task`
        const lastTool = [...parsed.tools].reverse().find(tool => tool.status === 'running')
        let activity
        if (status === 'failed') activity = { kind: 'failed' }
        else if (status === 'interrupted') activity = { kind: 'interrupted' }
        else if (status === 'done') activity = { kind: 'done', ...(endedAt ? { at: endedAt } : {}) }
        else if (lastTool) activity = { kind: 'tool', tool: lastTool.name, ...(lastTool.hint ? { hint: lastTool.hint } : {}), ...(lastTool.at ? { at: lastTool.at } : {}) }
        else activity = { kind: lastRole === 'user' ? 'thinking' : 'responding' }
        nodes.push(normalizeAgentNode({
          id: `${id}:${row.taskId}`,
          parentId: parentId ? `${id}:${parentId}` : null,
          rootId: `${id}:${parentId || row.taskId}`,
          projectKey: metadata?.cwd || metadata?.workspace || '',
          name, role: parentId ? 'subagent' : 'main', agentType: parentId ? `${id}-subagent` : 'main',
          source: id, agent, agentName, capability: 'sessions',
          model: model || 'unknown', status, activity, prompt: cleanPrompt,
          preview: cleanMarkdown(preview, MAX_PREVIEW),
          startedAt, endedAt, durationMs: endedAt ? Math.max(0, endedAt - startedAt) : null,
          tokens, tools: parsed.tools.slice(-MAX_TOOLS).map(tool => ({
            name: tool.name, ...(tool.hint ? { hint: tool.hint } : {}), status: tool.status, ...(tool.at ? { at: tool.at } : {}),
          })),
          toolCount: parsed.toolCount,
          depth: parentId ? 1 : 0,
          updatedAt: Math.max(lastAt || 0, row.mtimeMs || 0),
        }, { source: id, agent, agentName }))
      }
      return { nodes, edges: [], found }
    },
  }
}

const cline = createClineAdapter({ id: 'cline', name: 'Cline', agent: 'cline', extensions: ['saoudrizwan.claude-dev'] })
const roo = createClineAdapter({ id: 'roo', name: 'Roo Code', agent: 'roo', extensions: ['rooveterinaryinc.roo-cline', 'rooveterinaryinc.roo-cline-nightly'] })
const kilo = createClineAdapter({ id: 'kilo', name: 'Kilo Code', agent: 'kilo', extensions: ['kilocode.kilo-code', 'kilocode.kilo-code-nightly'] })

export default [cline, roo, kilo]
