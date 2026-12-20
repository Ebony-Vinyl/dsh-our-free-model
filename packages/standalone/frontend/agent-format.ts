import { getLocale } from './i18n.mjs'

export type AgentStatus = 'running' | 'waiting' | 'done' | 'failed' | 'interrupted' | 'idle'
export type AgentActivityKind = 'tool' | 'thinking' | 'responding' | 'waiting' | 'idle' | 'done' | 'failed' | 'interrupted'

export interface AgentActivity {
  kind: AgentActivityKind
  tool?: string
  hint?: string
  label?: string
  at?: number
}

export interface AgentToolCall {
  name: string
  hint?: string
  status: 'running' | 'done' | 'error'
  at?: number
}

export interface AgentTokenUsage {
  input: number
  output: number
  reasoning: number
  cached: number
  total: number
}

export interface AgentNode {
  id: string
  parentId: string | null
  rootId: string
  projectId: string
  name: string
  role: 'main' | 'subagent'
  agentType: string
  nickname?: string
  agentPath?: string
  source: string
  agentName: string
  capability?: 'sessions' | 'runtime'
  model: string
  status: AgentStatus
  activity: AgentActivity
  prompt: string
  preview: string
  startedAt: number | null
  endedAt: number | null
  durationMs: number | null
  tokens: AgentTokenUsage | null
  tools: AgentToolCall[]
  toolCount: number
  depth: number
  updatedAt: number
}

export interface AgentCounts {
  total: number
  subagents: number
  running: number
  waiting: number
  failed: number
  done: number
  interrupted: number
}

export interface AgentProjectSummary {
  id: string
  name: string
  running: number
  waiting: number
  failed: number
  done: number
  total: number
  updatedAt?: string
  sources?: { source: string; name: string; count: number }[]
}

export interface AgentSourceInfo {
  id: string
  name: string
  kind?: string
  status?: 'sessions' | 'runtime' | 'not-found'
  sessions?: number
  running?: number
}

export interface AgentGraphEdge {
  from: string
  to: string
  kind: 'message' | 'depends'
}

export interface AgentGraphResponse {
  at: string
  counts: Partial<AgentCounts>
  projects: AgentProjectSummary[]
  project: { id: string; name: string; running: number; waiting: number; failed: number; done: number; total: number } | null
  agents: AgentNode[]
  edges?: AgentGraphEdge[]
  sources?: AgentSourceInfo[]
}

export interface AgentGraphSummaryResponse {
  at?: string
  counts?: Partial<AgentCounts>
  project?: { id: string; name: string } | null
  projectCount?: number
}

export const T = (zh: string, en: string): string => getLocale() === 'en' ? en : zh

export const SOURCE_NAMES: Record<string, string> = {
  codex: 'Codex', claude: 'Claude Code', gemini: 'Gemini CLI', qwen: 'Qwen Code', dsh: 'DSH',
  zcode: 'ZCode', qoder: 'Qoder', trae: 'TRAE', cursor: 'Cursor', opencode: 'OpenCode',
  cline: 'Cline', roo: 'Roo Code', kilo: 'Kilo Code', windsurf: 'Windsurf', kiro: 'Kiro',
  code: 'VS Code', runtime: 'Workbench',
}

export function sourceLabel(source?: string | null, fallback?: string | null): string {
  const id = String(source ?? '').toLowerCase()
  const known = SOURCE_NAMES[id]
  if (known) return known
  const value = String(fallback ?? '').trim()
  if (value) return value
  if (!id) return T('智能体', 'Agent')
  return id.slice(0, 1).toUpperCase() + id.slice(1)
}

export function normalizeMs(value?: number | null): number | null {
  if (value == null || !Number.isFinite(value) || value <= 0) return null
  return value < 1e12 ? value * 1000 : value
}

export function compactTokens(value?: number | null): string {
  if (value == null || !Number.isFinite(value) || value <= 0) return ''
  if (value >= 1e9) return `${trimZero((value / 1e9).toFixed(2))}B`
  if (value >= 1e6) return `${trimZero((value / 1e6).toFixed(1))}M`
  if (value >= 1e3) return `${trimZero((value / 1e3).toFixed(1))}K`
  return String(Math.round(value))
}

function trimZero(value: string): string {
  return value.replace(/\.0+$/, '').replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '')
}

export function formatDuration(ms?: number | null): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${Math.max(0, Math.round(ms))}ms`
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  const hours = Math.floor(minutes / 60)
  return `${hours}h ${minutes % 60}m`
}

export function formatElapsed(
  startedAt?: number | null,
  endedAt?: number | null,
  durationMs?: number | null,
  now = Date.now(),
): string {
  const start = normalizeMs(startedAt)
  const end = normalizeMs(endedAt)
  if (end != null && durationMs != null && Number.isFinite(durationMs) && durationMs >= 0) return formatDuration(durationMs)
  if (start != null) return formatDuration(Math.max(0, (end ?? now) - start))
  if (durationMs != null && Number.isFinite(durationMs) && durationMs >= 0) return formatDuration(durationMs)
  return ''
}

export function shortModel(model?: string | null): string {
  const value = String(model ?? '').trim()
  if (!value) return ''
  if (value.length <= 26) return value
  const slash = value.lastIndexOf('/')
  const tail = slash >= 0 ? value.slice(slash + 1) : value
  return tail.length > 26 ? `${tail.slice(0, 25)}…` : tail
}

export function isActiveStatus(status?: string | null): boolean {
  return status === 'running' || status === 'waiting'
}

export function statusLabel(status?: string | null): string {
  switch (status) {
    case 'running': return T('运行中', 'Running')
    case 'waiting': return T('等待工具', 'Waiting')
    case 'done': return T('已完成', 'Done')
    case 'failed': return T('失败', 'Failed')
    case 'interrupted': return T('已中断', 'Interrupted')
    case 'idle': return T('空闲', 'Idle')
    default: return T('未知', 'Unknown')
  }
}

export type StatusTone = 'run' | 'wait' | 'ok' | 'err' | 'idle'

export function statusTone(status?: string | null): StatusTone {
  if (status === 'running') return 'run'
  if (status === 'waiting') return 'wait'
  if (status === 'done') return 'ok'
  if (status === 'failed') return 'err'
  return 'idle'
}

export function activityText(activity?: AgentActivity | null): string {
  if (!activity) return ''
  switch (activity.kind) {
    case 'tool': {
      const tool = String(activity.tool ?? '').trim()
      const hint = String(activity.hint ?? '').trim()
      if (tool && hint) return T(`调用 ${tool} · ${hint}`, `Calling ${tool} · ${hint}`)
      if (tool) return T(`调用 ${tool}`, `Calling ${tool}`)
      if (hint) return hint
      return activity.label || T('调用工具', 'Using a tool')
    }
    case 'thinking': return activity.label || T('思考中', 'Thinking')
    case 'responding': return activity.label || T('生成回复', 'Writing a response')
    case 'waiting': return activity.label || T('等待中', 'Waiting')
    case 'idle': return activity.label || T('空闲', 'Idle')
    case 'done': return activity.label || T('已完成', 'Done')
    case 'failed': return activity.label || T('失败', 'Failed')
    case 'interrupted': return activity.label || T('已中断', 'Interrupted')
    default: return activity.label || ''
  }
}

export function identityName(node: AgentNode): string {
  return sourceLabel(node.source, node.agentName)
}

export function identityRole(node: AgentNode): string {
  if (node.role === 'main') return T('主智能体', 'Main agent')
  const type = String(node.agentType ?? '').trim()
  const nickname = String(node.nickname ?? '').trim()
  if (nickname && type && nickname !== type) return `${nickname} · ${type}`
  if (nickname) return `${nickname} · ${T('子智能体', 'Subagent')}`
  if (type && type !== 'subagent' && type !== 'main') return `${type} · ${T('子智能体', 'Subagent')}`
  return T('子智能体', 'Subagent')
}

export function tokenTotal(tokens?: AgentTokenUsage | null): number {
  if (!tokens) return 0
  if (Number.isFinite(tokens.total) && tokens.total > 0) return tokens.total
  return Math.max(0, (tokens.input ?? 0) + (tokens.output ?? 0) + (tokens.reasoning ?? 0))
}

export function tokenBreakdown(tokens?: AgentTokenUsage | null): { key: string; label: string; value: number }[] {
  if (!tokens) return []
  const rows: { key: string; label: string; value: number }[] = []
  if ((tokens.input ?? 0) > 0) rows.push({ key: 'input', label: T('输入', 'Input'), value: tokens.input })
  if ((tokens.output ?? 0) > 0) rows.push({ key: 'output', label: T('输出', 'Output'), value: tokens.output })
  if ((tokens.reasoning ?? 0) > 0) rows.push({ key: 'reasoning', label: T('推理', 'Reasoning'), value: tokens.reasoning })
  if ((tokens.cached ?? 0) > 0) rows.push({ key: 'cached', label: T('缓存', 'Cached'), value: tokens.cached })
  return rows
}

export interface ToolSummaryRow {
  name: string
  count: number
  hint?: string
  status: 'running' | 'done' | 'error'
}

/** Most recent unique tools first, with counts across the bounded session window. */
export function toolSummary(tools?: AgentToolCall[] | null, limit = 3): ToolSummaryRow[] {
  const list = Array.isArray(tools) ? tools.filter(row => row && typeof row.name === 'string' && row.name) : []
  if (!list.length) return []
  const ordered = [...list]
  if (ordered.some(row => row.at != null)) {
    ordered.sort((a, b) => (b.at ?? 0) - (a.at ?? 0))
  } else {
    // The adapter returns recent calls oldest → newest when timestamps are absent.
    ordered.reverse()
  }
  const map = new Map<string, ToolSummaryRow>()
  for (const row of ordered) {
    const existing = map.get(row.name)
    if (existing) existing.count += 1
    else map.set(row.name, { name: row.name, count: 1, hint: row.hint, status: row.status })
    if (row.status === 'running' && map.get(row.name)?.status !== 'error') map.get(row.name)!.status = 'running'
    if (row.status === 'error' && (map.get(row.name)?.status ?? 'done') !== 'running') map.get(row.name)!.status = 'error'
  }
  return [...map.values()].slice(0, Math.max(1, limit))
}

export interface FoldInfo {
  parentId: string
  count: number
  running: number
  errorCount: number
  previews: string[]
  memberIds: string[]
}

export interface AgentCardItem {
  id: string
  kind: 'agent' | 'fold'
  agent?: AgentNode
  fold?: FoldInfo
  parentId: string | null
  depth: number
  children: AgentCardItem[]
  width: number
  height: number
  span: number
  x: number
  y: number
}

export interface AgentGraphEdgePath {
  id: string
  from: string
  to: string
  kind: 'spawn' | 'message' | 'depends'
  path: string
  active: boolean
  folded: boolean
}

export interface AgentGraphLayout {
  items: AgentCardItem[]
  roots: AgentCardItem[]
  edges: AgentGraphEdgePath[]
  width: number
  height: number
  byId: Map<string, AgentCardItem>
  memberToCard: Map<string, string>
}

export interface AgentViewOptions {
  status?: 'all' | 'running'
  source?: string
  focusId?: string | null
  foldDone?: boolean
  collapsed?: Record<string, boolean>
  expandedFolds?: Record<string, boolean>
  links?: AgentGraphEdge[]
}

export const AGENT_CARD_W = 272
export const AGENT_CARD_H = 178
export const AGENT_FOLD_H = 78
const GAP_X = 28
const GAP_Y = 52
const PAD = 28

function chunk<T>(items: T[], size: number): T[][] {
  const out: T[][] = []
  for (let index = 0; index < items.length; index += size) out.push(items.slice(index, index + size))
  return out
}

function uniqueById(agents: AgentNode[]): AgentNode[] {
  const seen = new Set<string>()
  const out: AgentNode[] = []
  for (const agent of Array.isArray(agents) ? agents : []) {
    if (!agent || typeof agent.id !== 'string' || seen.has(agent.id)) continue
    seen.add(agent.id)
    out.push(agent)
  }
  return out
}

/** Applies source, focus and running filters in a predictable order. */
export function selectVisibleAgents(agents: AgentNode[], options: AgentViewOptions = {}): AgentNode[] {
  const base = uniqueById(agents).filter(agent => !options.source || options.source === 'all' || agent.source === options.source)
  if (!base.length) return []
  const byId = new Map(base.map(agent => [agent.id, agent]))
  const focusId = options.focusId && byId.has(options.focusId) ? options.focusId : null
  if (focusId) {
    const keep = new Set<string>([focusId])
    const seen = new Set<string>([focusId])
    let cursor = byId.get(focusId)?.parentId ?? null
    while (cursor && byId.has(cursor) && !seen.has(cursor)) {
      seen.add(cursor)
      keep.add(cursor)
      cursor = byId.get(cursor)?.parentId ?? null
    }
    const children = new Map<string, AgentNode[]>()
    for (const agent of base) {
      if (!agent.parentId) continue
      const list = children.get(agent.parentId) ?? []
      list.push(agent)
      children.set(agent.parentId, list)
    }
    const stack = [focusId]
    while (stack.length) {
      const id = stack.pop()!
      for (const child of children.get(id) ?? []) {
        if (keep.has(child.id)) continue
        keep.add(child.id)
        stack.push(child.id)
      }
    }
    return base.filter(agent => keep.has(agent.id))
  }
  if (options.status === 'running') return base.filter(agent => isActiveStatus(agent.status))
  return base
}

function buildChildrenMap(agents: AgentNode[]): Map<string, AgentNode[]> {
  const ids = new Set(agents.map(agent => agent.id))
  const children = new Map<string, AgentNode[]>()
  for (const agent of agents) {
    const parent = agent.parentId && ids.has(agent.parentId) && agent.parentId !== agent.id ? agent.parentId : null
    if (!parent) continue
    // Break parent cycles so a corrupt session file cannot loop the graph.
    let cursor: string | null = parent
    const seen = new Set<string>([agent.id])
    let cyclic = false
    while (cursor) {
      if (seen.has(cursor)) { cyclic = true; break }
      seen.add(cursor)
      const next = agents.find(row => row.id === cursor)?.parentId ?? null
      cursor = next && ids.has(next) ? next : null
    }
    if (cyclic) continue
    const list = children.get(parent) ?? []
    list.push(agent)
    children.set(parent, list)
  }
  for (const list of children.values()) {
    list.sort((a, b) => (normalizeMs(a.startedAt) ?? 0) - (normalizeMs(b.startedAt) ?? 0) || a.id.localeCompare(b.id))
  }
  return children
}

function sortRoots(agents: AgentNode[]): AgentNode[] {
  return [...agents].sort((a, b) => {
    const active = Number(isActiveStatus(b.status)) - Number(isActiveStatus(a.status))
    if (active) return active
    return (normalizeMs(a.startedAt) ?? 0) - (normalizeMs(b.startedAt) ?? 0) || a.id.localeCompare(b.id)
  })
}

function descendantsOf(id: string, children: Map<string, AgentNode[]>): AgentNode[] {
  const out: AgentNode[] = []
  const seen = new Set<string>([id])
  const stack = [...(children.get(id) ?? [])]
  while (stack.length) {
    const next = stack.pop()!
    if (seen.has(next.id)) continue
    seen.add(next.id)
    out.push(next)
    for (const child of children.get(next.id) ?? []) stack.push(child)
  }
  return out
}

function isSettled(id: string, byId: Map<string, AgentNode>, children: Map<string, AgentNode[]>, seen = new Set<string>()): boolean {
  if (seen.has(id)) return true
  seen.add(id)
  const node = byId.get(id)
  if (!node || isActiveStatus(node.status)) return false
  return (children.get(id) ?? []).every(child => isSettled(child.id, byId, children, seen))
}

/**
 * Builds the visible agent forest, applying manual collapses and auto-folding
 * finished sibling branches into one aggregate card.
 */
export function buildAgentForest(rawAgents: AgentNode[], options: AgentViewOptions = {}): AgentCardItem[] {
  const agents = selectVisibleAgents(rawAgents, options)
  if (!agents.length) return []
  const byId = new Map(agents.map(agent => [agent.id, agent]))
  const children = buildChildrenMap(agents)
  const visibleIds = new Set(agents.map(agent => agent.id))
  const focusPath = new Set<string>()
  if (options.focusId && byId.has(options.focusId)) {
    let cursor: string | null = options.focusId
    while (cursor) {
      focusPath.add(cursor)
      cursor = byId.get(cursor)?.parentId ?? null
    }
  }

  const foldFor = (parentId: string, members: AgentNode[], depth: number): AgentCardItem => {
    const all = members.flatMap(member => [member, ...descendantsOf(member.id, children)])
    const unique = new Map(all.map(member => [member.id, member]))
    const list = [...unique.values()]
    const fold: FoldInfo = {
      parentId,
      count: list.length,
      running: list.filter(member => isActiveStatus(member.status)).length,
      errorCount: list.filter(member => member.status === 'failed').length,
      previews: members.slice(0, 2).map(member => member.name || member.agentType || T('未命名任务', 'Untitled task')),
      memberIds: list.map(member => member.id),
    }
    return {
      id: `fold:${parentId}${members[0] ? `:${members[0].id}` : ''}`,
      kind: 'fold', fold, parentId, depth, children: [],
      width: AGENT_CARD_W, height: AGENT_FOLD_H, span: AGENT_CARD_W, x: 0, y: 0,
    }
  }

  const convert = (agent: AgentNode, depth: number, ancestors: Set<string>): AgentCardItem => {
    const item: AgentCardItem = {
      id: agent.id, kind: 'agent', agent, parentId: agent.parentId && visibleIds.has(agent.parentId) ? agent.parentId : null,
      depth, children: [], width: AGENT_CARD_W, height: AGENT_CARD_H, span: AGENT_CARD_W, x: 0, y: 0,
    }
    const nextAncestors = new Set(ancestors)
    nextAncestors.add(agent.id)
    const kids = (children.get(agent.id) ?? []).filter(child => !nextAncestors.has(child.id))
    if (!kids.length) return item

    if (options.collapsed?.[agent.id]) {
      item.children = [foldFor(agent.id, kids, depth + 1)]
      return item
    }

    let foldMembers: AgentNode[] = []
    let remaining = kids
    if (options.foldDone && !options.expandedFolds?.[agent.id]) {
      foldMembers = kids.filter(child => !focusPath.has(child.id) && isSettled(child.id, byId, children))
      if (foldMembers.length < 2) foldMembers = []
      if (foldMembers.length) {
        const folded = new Set(foldMembers.map(member => member.id))
        remaining = kids.filter(child => !folded.has(child.id))
      }
    }
    const converted = remaining.map(child => convert(child, depth + 1, nextAncestors))
    if (foldMembers.length) converted.push(foldFor(agent.id, foldMembers, depth + 1))
    item.children = converted
    return item
  }

  const linkedChildren = new Set<string>()
  for (const list of children.values()) for (const child of list) linkedChildren.add(child.id)
  const roots = sortRoots(agents.filter(agent => !linkedChildren.has(agent.id)))
  return roots.map(root => convert(root, 0, new Set()))
}

function measureItem(item: AgentCardItem, cols: number): void {
  for (const child of item.children) measureItem(child, cols)
  let span = item.width
  for (const band of chunk(item.children, cols)) {
    const width = band.reduce((sum, child) => sum + child.span, 0) + GAP_X * Math.max(0, band.length - 1)
    span = Math.max(span, width)
  }
  item.span = span
}

function placeItem(item: AgentCardItem, left: number, row: number, placed: AgentCardItem[], cols: number): number {
  item.x = left + (item.span - item.width) / 2
  item.y = PAD + row * (AGENT_CARD_H + GAP_Y)
  placed.push(item)
  let nextRow = row + 1
  for (const band of chunk(item.children, cols)) {
    const width = band.reduce((sum, child) => sum + child.span, 0) + GAP_X * Math.max(0, band.length - 1)
    let cursor = left + (item.span - width) / 2
    let bandBottom = nextRow
    for (const child of band) {
      const used = placeItem(child, cursor, nextRow, placed, cols)
      cursor += child.span + GAP_X
      bandBottom = Math.max(bandBottom, nextRow + used)
    }
    nextRow = bandBottom
  }
  return Math.max(1, nextRow - row)
}

function verticalPath(from: AgentCardItem, to: AgentCardItem): string {
  const sx = from.x + from.width / 2
  const sy = from.y + from.height
  const tx = to.x + to.width / 2
  const ty = to.y
  const span = Math.max(20, ty - sy)
  const stub = Math.min(10, span / 4)
  const curve = Math.max(18, (span - stub * 2) / 2)
  return `M ${round(sx)} ${round(sy)} L ${round(sx)} ${round(sy + stub)} C ${round(sx)} ${round(sy + stub + curve)}, ${round(tx)} ${round(ty - stub - curve)}, ${round(tx)} ${round(ty - stub)} L ${round(tx)} ${round(ty)}`
}

function crossPath(from: AgentCardItem, to: AgentCardItem): string {
  const fromMidY = from.y + Math.min(from.height, AGENT_CARD_H) / 2
  const toMidY = to.y + Math.min(to.height, AGENT_CARD_H) / 2
  const rightward = to.x + to.width / 2 >= from.x + from.width / 2
  const sx = rightward ? from.x + from.width : from.x
  const tx = rightward ? to.x : to.x + to.width
  const dx = tx - sx
  const bend = Math.max(52, Math.abs(dx) * 0.42)
  if (Math.abs(dx) < 48) {
    const side = from.x <= to.x ? from.x + from.width : from.x
    const txSide = from.x <= to.x ? to.x + to.width : to.x
    const out = Math.max(56, Math.abs((txSide - side) / 2) + 32)
    return `M ${round(side)} ${round(fromMidY)} C ${round(side + out)} ${round(fromMidY)}, ${round(txSide + out)} ${round(toMidY)}, ${round(txSide)} ${round(toMidY)}`
  }
  return `M ${round(sx)} ${round(fromMidY)} C ${round(sx + (rightward ? bend : -bend))} ${round(fromMidY)}, ${round(tx - (rightward ? bend : -bend))} ${round(toMidY)}, ${round(tx)} ${round(toMidY)}`
}

function round(value: number): number {
  return Math.round(value * 100) / 100
}

export function layoutAgentGraph(
  rawAgents: AgentNode[],
  options: AgentViewOptions & { viewWidth?: number } = {},
): AgentGraphLayout {
  const roots = buildAgentForest(rawAgents, options)
  const viewWidth = Math.max(360, options.viewWidth ?? 960)
  const columns = Math.max(1, Math.min(4, Math.floor((viewWidth - 40 + GAP_X) / (AGENT_CARD_W + GAP_X))))
  for (const root of roots) measureItem(root, columns)
  const placed: AgentCardItem[] = []
  const maxRootSpan = Math.max(AGENT_CARD_W, ...roots.map(root => root.span))
  let rootRow = 0
  for (const band of chunk(roots, columns)) {
    const width = band.reduce((sum, root) => sum + root.span, 0) + GAP_X * Math.max(0, band.length - 1)
    let cursor = PAD + Math.max(0, (maxRootSpan - width) / 2)
    let bandBottom = rootRow
    for (const root of band) {
      const used = placeItem(root, cursor, rootRow, placed, columns)
      cursor += root.span + GAP_X
      bandBottom = Math.max(bandBottom, rootRow + used)
    }
    rootRow = bandBottom
  }

  const items = placed.sort((a, b) => a.depth - b.depth || a.y - b.y || a.x - b.x)
  const byId = new Map(items.map(item => [item.id, item]))
  const memberToCard = new Map<string, string>()
  for (const item of items) {
    if (item.kind !== 'fold') continue
    for (const id of item.fold?.memberIds ?? []) memberToCard.set(id, item.id)
  }
  const cardFor = (id: string): AgentCardItem | undefined => byId.get(id) ?? byId.get(memberToCard.get(id) ?? '')
  const isActiveCard = (item?: AgentCardItem): boolean => {
    if (!item) return false
    if (item.kind === 'fold') return (item.fold?.running ?? 0) > 0
    return isActiveStatus(item.agent?.status)
  }

  const edges: AgentGraphEdgePath[] = []
  const walk = (item: AgentCardItem) => {
    for (const child of item.children) {
      edges.push({
        id: `spawn:${item.id}->${child.id}`,
        from: item.id, to: child.id, kind: 'spawn', folded: child.kind === 'fold',
        path: verticalPath(item, child), active: isActiveCard(child) || isActiveCard(item),
      })
      walk(child)
    }
  }
  for (const root of roots) walk(root)

  for (const [index, link] of (options.links ?? []).entries()) {
    const from = cardFor(link.from)
    const to = cardFor(link.to)
    if (!from || !to || from.id === to.id) continue
    if (from.kind !== 'agent') continue
    edges.push({
      id: `link:${link.kind}:${index}:${from.id}->${to.id}`,
      from: from.id, to: to.id, kind: link.kind === 'depends' ? 'depends' : 'message', folded: false,
      path: crossPath(from, to), active: isActiveCard(to),
    })
  }

  let width = 0
  let height = 0
  for (const item of items) {
    width = Math.max(width, item.x + item.width)
    height = Math.max(height, item.y + item.height)
  }
  return {
    items: items.sort((a, b) => a.y - b.y || a.x - b.x),
    roots, edges, width: width + PAD, height: height + PAD, byId, memberToCard,
  }
}

export function fitCamera(
  layout: AgentGraphLayout,
  viewportWidth: number,
  viewportHeight: number,
): { x: number; y: number; zoom: number } {
  const width = Math.max(1, viewportWidth)
  const height = Math.max(1, viewportHeight)
  if (!layout.items.length) return { x: 0, y: 0, zoom: 1 }
  const innerW = Math.max(1, layout.width - PAD * 2)
  const innerH = Math.max(1, layout.height - PAD * 2)
  const zoom = Math.max(0.42, Math.min(1.08, (width - 44) / innerW, (height - 44) / innerH))
  const x = (width - layout.width * zoom) / 2
  const y = (height - layout.height * zoom) / 2
  return { x, y, zoom }
}

/** Smallest pan that brings a card fully into view; useful for "follow new tasks". */
export function panToShowCard(
  camera: { x: number; y: number; zoom: number },
  card: AgentCardItem,
  viewportWidth: number,
  viewportHeight: number,
  margin = 24,
): { x: number; y: number; zoom: number } {
  const left = camera.x + card.x * camera.zoom
  const top = camera.y + card.y * camera.zoom
  const right = left + card.width * camera.zoom
  const bottom = top + card.height * camera.zoom
  let dx = 0
  let dy = 0
  if (right - left >= viewportWidth - margin * 2) dx = margin - left
  else if (left < margin) dx = margin - left
  else if (right > viewportWidth - margin) dx = viewportWidth - margin - right
  if (bottom - top >= viewportHeight - margin * 2) dy = margin - top
  else if (top < margin) dy = margin - top
  else if (bottom > viewportHeight - margin) dy = viewportHeight - margin - bottom
  if (!dx && !dy) return camera
  return { ...camera, x: camera.x + dx, y: camera.y + dy }
}

export function descendantsInList(agents: AgentNode[], id: string): AgentNode[] {
  const valid = uniqueById(agents)
  const children = buildChildrenMap(valid)
  const root = valid.find(agent => agent.id === id)
  if (!root) return []
  return [root, ...descendantsOf(id, children)]
}

export function summarizeAgents(agents: AgentNode[], projectName?: string | null): string {
  const list = uniqueById(agents)
  const counts = agentCounts(list)
  const lines: string[] = []
  lines.push(`## ${T('智能体图谱', 'Agent graph')}${projectName ? ` · ${projectName}` : ''}`)
  lines.push(T(
    `运行中 ${counts.running} · 等待 ${counts.waiting} · 完成 ${counts.done} · 失败 ${counts.failed} · 共 ${counts.total}`,
    `${counts.running} running · ${counts.waiting} waiting · ${counts.done} done · ${counts.failed} failed · ${counts.total} total`,
  ))
  const now = Date.now()
  const byId = new Map(list.map(agent => [agent.id, agent]))
  const children = buildChildrenMap(list)
  const linked = new Set<string>()
  for (const rows of children.values()) for (const row of rows) linked.add(row.id)
  const roots = sortRoots(list.filter(agent => !linked.has(agent.id)))
  const rendered = new Set<string>()
  const render = (agent: AgentNode, depth: number) => {
    if (rendered.has(agent.id)) return
    rendered.add(agent.id)
    const pad = '  '.repeat(depth)
    const elapsed = formatElapsed(agent.startedAt, agent.endedAt, agent.durationMs, now)
    const tokens = compactTokens(tokenTotal(agent.tokens))
    const meta = [agent.model ? shortModel(agent.model) : '', elapsed, tokens ? `${tokens} tokens` : ''].filter(Boolean).join(' · ')
    lines.push(`${pad}- **${agent.name || identityName(agent)}** — ${identityName(agent)} / ${identityRole(agent)} · ${statusLabel(agent.status)}${meta ? ` · ${meta}` : ''}`)
    const activity = activityText(agent.activity)
    if (activity) lines.push(`${pad}  - ${activity}`)
    if (agent.prompt) lines.push(`${pad}  - ${T('职责', 'Task')}: ${clip(agent.prompt.replace(/\s+/g, ' '), 160)}`)
    if (agent.toolCount > 0) {
      const tools = toolSummary(agent.tools, 3).map(row => `${row.name}${row.count > 1 ? ` ×${row.count}` : ''}`).join(', ')
      if (tools) lines.push(`${pad}  - ${T('工具', 'Tools')}: ${tools}`)
    }
    for (const child of children.get(agent.id) ?? []) render(byId.get(child.id) ?? child, depth + 1)
  }
  for (const root of roots) render(root, 0)
  for (const agent of list) if (!rendered.has(agent.id)) render(agent, 0)
  return lines.join('\n')
}

export function agentCounts(agents: AgentNode[]): AgentCounts {
  const counts: AgentCounts = { total: 0, subagents: 0, running: 0, waiting: 0, failed: 0, done: 0, interrupted: 0 }
  for (const agent of agents) {
    counts.total += 1
    if (agent.role === 'subagent') counts.subagents += 1
    if (agent.status === 'running') counts.running += 1
    else if (agent.status === 'waiting') counts.waiting += 1
    else if (agent.status === 'failed') counts.failed += 1
    else if (agent.status === 'done') counts.done += 1
    else if (agent.status === 'interrupted') counts.interrupted += 1
  }
  return counts
}

export function clip(value: string, limit: number): string {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  if (text.length <= limit) return text
  return `${text.slice(0, Math.max(0, limit - 1)).trimEnd()}…`
}

export function timeAgo(value?: number | null, now = Date.now()): string {
  const stamp = normalizeMs(value)
  if (!stamp) return ''
  const delta = Math.max(0, now - stamp)
  if (delta < 60_000) return T('刚刚', 'just now')
  const minutes = Math.floor(delta / 60_000)
  if (minutes < 60) return T(`${minutes} 分钟前`, `${minutes}m ago`)
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return T(`${hours} 小时前`, `${hours}h ago`)
  return T(`${Math.floor(hours / 24)} 天前`, `${Math.floor(hours / 24)}d ago`)
}
