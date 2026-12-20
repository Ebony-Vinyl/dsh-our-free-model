import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import {
  Activity, AlertCircle, ArrowLeft, Bot, Check, CheckCheck, ChevronDown, ChevronRight, Clock, Copy, Cpu,
  Eye, EyeOff, Info, ListTree, Loader2, Maximize2, Minus, Network, Plus, RefreshCw, Sparkles, Wrench, X,
} from './system/icons'
import { ProviderIcon } from './components/provider-icon'
import { failureMessage, management } from './management'
import {
  AGENT_CARD_H, AGENT_CARD_W, T, activityText, agentCounts, buildAgentForest, clip, compactTokens,
  fitCamera, formatElapsed, identityName, identityRole, isActiveStatus, layoutAgentGraph, panToShowCard,
  selectVisibleAgents, shortModel, sourceLabel, statusLabel, statusTone, summarizeAgents, timeAgo,
  tokenBreakdown, tokenTotal, toolSummary,
  type AgentCardItem, type AgentCounts, type AgentGraphResponse, type AgentGraphSummaryResponse, type AgentNode,
  type AgentSourceInfo, type FoldInfo,
} from './agent-format'
import './agent-graph.css'

const VIEW_KEY = 'ofm-agent-graph-view'
const FOLD_KEY = 'ofm-agent-graph-fold'
const FOLLOW_KEY = 'ofm-agent-graph-follow'

function readPref(key: string, fallback: string): string {
  try { return window.localStorage?.getItem(key) ?? fallback } catch { return fallback }
}
function writePref(key: string, value: string): void {
  try { window.localStorage?.setItem(key, value) } catch { /* Preference is best-effort. */ }
}
function errorName(reason: unknown): string {
  return reason && typeof reason === 'object' && 'name' in reason ? String((reason as { name?: unknown }).name) : ''
}

export interface AgentGraphSummary {
  counts?: { running?: number; waiting?: number; failed?: number; done?: number; total?: number }
  project?: { id: string; name: string } | null
  projectCount?: number
  error?: string
  refresh(): void
}

const SUMMARY_POLL_MS = 12000
interface SummaryCache {
  data?: AgentGraphSummaryResponse
  error?: string
  at: number
  listeners: Set<() => void>
  active: number
  timer?: ReturnType<typeof setTimeout>
  controller?: AbortController
  loading?: Promise<void>
  visibilityBound: boolean
}
const summaryCache: SummaryCache = {
  at: 0,
  listeners: new Set(),
  active: 0,
  visibilityBound: false,
}

function notifySummary() {
  for (const listener of summaryCache.listeners) {
    try { listener() } catch { /* A stale subscriber must not break polling. */ }
  }
}

function loadAgentGraphSummary(): Promise<void> {
  if (summaryCache.loading) return summaryCache.loading
  const controller = new AbortController()
  summaryCache.controller = controller
  let task: Promise<void>
  task = management<AgentGraphSummaryResponse>('/workbench/agent-graph?summary=1', undefined, controller.signal)
    .then(value => {
      if (controller.signal.aborted) return
      summaryCache.data = value
      summaryCache.error = ''
      summaryCache.at = Date.now()
      notifySummary()
    })
    .catch(reason => {
      if (controller.signal.aborted || errorName(reason) === 'AbortError') return
      summaryCache.error = failureMessage(reason)
      notifySummary()
    })
    .finally(() => {
      if (summaryCache.controller === controller) summaryCache.controller = undefined
      if (summaryCache.loading === task) summaryCache.loading = undefined
    })
  summaryCache.loading = task
  return task
}

function stopSummaryTimer() {
  if (summaryCache.timer) clearTimeout(summaryCache.timer)
  summaryCache.timer = undefined
}

function abortSummaryLoad() {
  summaryCache.controller?.abort()
  summaryCache.controller = undefined
  summaryCache.loading = undefined
}

function scheduleSummary() {
  if (summaryCache.timer || summaryCache.active <= 0) return
  summaryCache.timer = setTimeout(() => {
    summaryCache.timer = undefined
    if (summaryCache.active <= 0) return
    if (typeof document === 'undefined' || !document.hidden) void loadAgentGraphSummary()
    scheduleSummary()
  }, SUMMARY_POLL_MS)
}

function bindSummaryVisibility() {
  if (summaryCache.visibilityBound || typeof document === 'undefined') return
  summaryCache.visibilityBound = true
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) {
      stopSummaryTimer()
      abortSummaryLoad()
      return
    }
    if (summaryCache.active > 0) {
      void loadAgentGraphSummary()
      scheduleSummary()
    }
  })
}

/** Lightweight live summary shared by the Agents page and the console top bar.
 *  One request feeds every mounted subscriber instead of polling the filesystem
 *  once per page surface. */
export function useAgentGraphSummary(active = true): AgentGraphSummary {
  const [snapshot, setSnapshot] = useState<{ data?: AgentGraphSummaryResponse; error?: string }>(() => ({
    data: summaryCache.data,
    error: summaryCache.error,
  }))
  const refresh = useCallback(() => {
    if (summaryCache.active > 0) void loadAgentGraphSummary()
  }, [])
  useEffect(() => {
    bindSummaryVisibility()
    const update = () => setSnapshot({ data: summaryCache.data, error: summaryCache.error })
    summaryCache.listeners.add(update)
    if (!active) {
      update()
      return () => { summaryCache.listeners.delete(update) }
    }
    summaryCache.active += 1
    if ((!summaryCache.data || Date.now() - summaryCache.at > SUMMARY_POLL_MS)
      && (typeof document === 'undefined' || !document.hidden)) void loadAgentGraphSummary()
    scheduleSummary()
    return () => {
      summaryCache.listeners.delete(update)
      summaryCache.active = Math.max(0, summaryCache.active - 1)
      if (summaryCache.active === 0) {
        stopSummaryTimer()
        abortSummaryLoad()
        summaryCache.data = undefined
        summaryCache.error = undefined
        summaryCache.at = 0
      }
    }
  }, [active])
  return {
    counts: snapshot.data?.counts,
    project: snapshot.data?.project,
    projectCount: snapshot.data?.projectCount,
    error: snapshot.error || undefined,
    refresh,
  }
}

function StatusPill({ status, compact = false }: { status: string; compact?: boolean }) {
  const tone = statusTone(status)
  return <span className={`ag-status is-${tone}${compact ? ' is-compact' : ''}`}>
    {status === 'running'
      ? <Loader2 size={11} className="ag-spin" aria-hidden="true" />
      : <i className="ag-status-dot" aria-hidden="true" />}
    {statusLabel(status)}
  </span>
}

function SourceIcon({ source, name, size = 15 }: { source: string; name?: string; size?: number }) {
  return <span className="ag-source-icon"><ProviderIcon id={source} name={sourceLabel(source, name)} size={size} /></span>
}

function AgentCardView({ item, now, selected, focused, onSelect, onFocus }: {
  item: AgentCardItem
  now: number
  selected: boolean
  focused: boolean
  onSelect(id: string): void
  onFocus(id: string): void
}) {
  const agent = item.agent
  if (!agent) return null
  const active = isActiveStatus(agent.status)
  const elapsed = formatElapsed(agent.startedAt, agent.endedAt, agent.durationMs, now)
  const tokens = compactTokens(tokenTotal(agent.tokens))
  const tools = toolSummary(agent.tools, 3)
  const rawActivity = activityText(agent.activity)
  const activity = rawActivity || (active ? statusLabel(agent.status) : clip(agent.preview, 96)) || statusLabel(agent.status)
  const runtimeOnly = agent.capability === 'runtime'
  const model = shortModel(agent.model)
  return <div
    role="button"
    tabIndex={0}
    aria-label={`${agent.name || identityName(agent)} · ${statusLabel(agent.status)}`}
    aria-pressed={selected}
    className={`ag-card is-${statusTone(agent.status)}${selected ? ' is-selected' : ''}${focused ? ' is-focused' : ''}${active ? ' is-active' : ''}`}
    style={{ left: item.x, top: item.y, width: item.width, height: item.height }}
    onClick={() => onSelect(agent.id)}
    onDoubleClick={() => onFocus(agent.id)}
    onKeyDown={event => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onSelect(agent.id) }
    }}
  >
    <div className="ag-card-top">
      <span className="ag-identity">
        <SourceIcon source={agent.source} name={agent.agentName} size={15} />
        <span className="ag-identity-text">
          <strong>{identityName(agent)}</strong>
          <small>{identityRole(agent)}</small>
        </span>
      </span>
      <StatusPill status={agent.status} />
    </div>
    <div className="ag-card-title" title={agent.name}>{agent.name || identityRole(agent)}</div>
    <div className={`ag-activity${active ? ' is-live' : ''}`} title={rawActivity || activity}>
      <span className={`ag-activity-mark${active ? ' is-live' : ''}`} aria-hidden="true" />
      <span>{activity}</span>
    </div>
    <div className="ag-meta">
      {model && <span className="ag-meta-item is-model" title={agent.model}><Cpu size={11} aria-hidden="true" /><span>{model}</span></span>}
      {runtimeOnly && !model && <span className="ag-meta-item"><Info size={11} aria-hidden="true" /><span>{T('仅运行状态', 'Runtime only')}</span></span>}
      {elapsed && <span className="ag-meta-item" title={T('已用时间', 'Elapsed')}><Clock size={11} aria-hidden="true" /><span>{elapsed}</span></span>}
      {tokens && <span className="ag-meta-item" title={T('Token 用量', 'Token usage')}><Activity size={11} aria-hidden="true" /><span>{tokens}</span></span>}
    </div>
    {tools.length > 0 && <div className="ag-tools">
      {tools.map(tool => <span key={tool.name} className={`ag-tool is-${tool.status}`} title={tool.hint || tool.name}>
        <i aria-hidden="true" />{clip(tool.name, 15)}{tool.count > 1 ? <b>×{tool.count}</b> : null}
      </span>)}
    </div>}
  </div>
}

function FoldCardView({ item, onExpand, onFocus }: {
  item: AgentCardItem
  onExpand(fold: FoldInfo): void
  onFocus(id: string): void
}) {
  const fold = item.fold
  if (!fold) return null
  const foldLabel = fold.running > 0
    ? T(`${fold.count} 个智能体 · ${fold.running} 运行中`, `${fold.count} agents · ${fold.running} running`)
    : T(`${fold.count} 个已完成`, `${fold.count} finished`)
  return <div
    role="button"
    tabIndex={0}
    className={`ag-fold${fold.errorCount > 0 ? ' has-error' : ''}`}
    style={{ left: item.x, top: item.y, width: item.width, height: item.height }}
    onClick={() => onExpand(fold)}
    onDoubleClick={() => fold.memberIds[0] && onFocus(fold.memberIds[0])}
    onKeyDown={event => {
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onExpand(fold) }
    }}
  >
    <span className="ag-fold-icon"><CheckCheck size={15} weight="duotone" aria-hidden="true" /></span>
    <span className="ag-fold-copy">
      <strong>{foldLabel}</strong>
      <small>{fold.previews.join(' · ')}{fold.errorCount > 0 ? ` · ${fold.errorCount} ${T('失败', 'failed')}` : ''}</small>
    </span>
    <ChevronDown size={14} aria-hidden="true" />
  </div>
}

function LoadingSkeleton({ rows = 3 }: { rows?: number }) {
  return <div className="ag-skeleton" aria-busy="true">
    {Array.from({ length: rows }).map((_, index) => <div className="ag-skeleton-card" key={index} style={{ '--i': String(index) } as React.CSSProperties}>
      <span /><span /><span /><span />
    </div>)}
  </div>
}

function TreeView({ forest, collapsed, selectedId, now, onSelect, onToggleCollapse, onExpandFold }: {
  forest: AgentCardItem[]
  collapsed: Record<string, boolean>
  selectedId: string | null
  now: number
  onSelect(id: string): void
  onToggleCollapse(id: string): void
  onExpandFold(fold: FoldInfo): void
}) {
  const rows: { item: AgentCardItem; depth: number }[] = []
  const walk = (items: AgentCardItem[], depth: number) => {
    for (const item of items) {
      rows.push({ item, depth })
      if (item.kind === 'agent' && item.agent && item.children.length > 0 && !collapsed[item.agent.id]) walk(item.children, depth + 1)
    }
  }
  walk(forest, 0)
  return <div className="ag-tree" role="tree" aria-label={T('智能体层级', 'Agent hierarchy')}>
    {rows.map(({ item, depth }) => {
      const guide = depth > 0 ? <span className="ag-tree-guide" style={{ left: 20 + (depth - 1) * 22 }} aria-hidden="true" /> : null
      if (item.kind === 'fold') {
        const fold = item.fold
        if (!fold) return null
        const foldLabel = fold.running > 0
          ? T(`${fold.count} 个智能体 · ${fold.running} 运行中`, `${fold.count} agents · ${fold.running} running`)
          : T(`${fold.count} 个已完成`, `${fold.count} finished`)
        return <div key={item.id} className="ag-tree-row is-fold" style={{ paddingLeft: 12 + depth * 22 }}>
          {guide}
          <button type="button" className="ag-tree-chevron" aria-label={T('展开已完成分支', 'Expand finished branch')} onClick={() => onExpandFold(fold)}>
            <ChevronRight size={14} aria-hidden="true" />
          </button>
          <span className="ag-fold-icon"><CheckCheck size={14} weight="duotone" aria-hidden="true" /></span>
          <span className="ag-tree-main">
            <strong>{foldLabel}</strong>
            <small>{fold.previews.join(' · ')}{fold.errorCount > 0 ? ` · ${fold.errorCount} ${T('失败', 'failed')}` : ''}</small>
          </span>
        </div>
      }
      const agent = item.agent
      if (!agent) return null
      const active = isActiveStatus(agent.status)
      const elapsed = formatElapsed(agent.startedAt, agent.endedAt, agent.durationMs, now)
      const tokens = compactTokens(tokenTotal(agent.tokens))
      const model = shortModel(agent.model)
      const hasKids = item.children.length > 0
      const isCollapsed = Boolean(collapsed[agent.id])
      return <div
        key={agent.id}
        role="treeitem"
        aria-selected={selectedId === agent.id}
        aria-expanded={hasKids ? !isCollapsed : undefined}
        tabIndex={0}
        className={`ag-tree-row${selectedId === agent.id ? ' is-selected' : ''}${active ? ' is-active' : ''}`}
        style={{ paddingLeft: 12 + depth * 22 }}
        onClick={() => onSelect(agent.id)}
        onKeyDown={event => {
          if (event.target !== event.currentTarget) return
          if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onSelect(agent.id) }
        }}
      >
        {guide}
        <button
          type="button"
          className={`ag-tree-chevron${hasKids ? '' : ' is-empty'}`}
          disabled={!hasKids}
          aria-label={isCollapsed ? T('展开', 'Expand') : T('折叠', 'Collapse')}
          onClick={event => { event.stopPropagation(); if (hasKids) onToggleCollapse(agent.id) }}
        >
          {hasKids ? (isCollapsed ? <ChevronRight size={14} aria-hidden="true" /> : <ChevronDown size={14} aria-hidden="true" />) : <span />}
        </button>
        <SourceIcon source={agent.source} name={agent.agentName} size={16} />
        <span className="ag-tree-main">
          <span className="ag-tree-title">
            <span className={`ag-activity-mark${active ? ' is-live' : ''}`} aria-hidden="true" />
            <strong>{agent.name || identityRole(agent)}</strong>
          </span>
          <small>{identityName(agent)} · {identityRole(agent)}{agent.activity ? ` · ${clip(activityText(agent.activity), 64)}` : ''}</small>
        </span>
        <span className="ag-tree-meta">
          {model && <span className="ag-meta-item is-model" title={agent.model}><Cpu size={11} aria-hidden="true" /><span>{model}</span></span>}
          {elapsed && <span className="ag-meta-item" title={T('已用时间', 'Elapsed')}><Clock size={11} aria-hidden="true" /><span>{elapsed}</span></span>}
          {tokens && <span className="ag-meta-item" title={T('Token 用量', 'Token usage')}><Activity size={11} aria-hidden="true" /><span>{tokens}</span></span>}
          {agent.toolCount > 0 && <span className="ag-meta-item" title={T('工具调用', 'Tool calls')}><Wrench size={11} aria-hidden="true" /><span>{agent.toolCount}</span></span>}
          <StatusPill status={agent.status} compact />
        </span>
      </div>
    })}
  </div>
}

function DetailPanel({ agent, open, now, focused, onClose, onFocus, onClearFocus, onCopy, onOpenClients, copied }: {
  agent?: AgentNode
  open: boolean
  now: number
  focused: boolean
  onClose(): void
  onFocus(id: string): void
  onClearFocus(): void
  onCopy(): void
  onOpenClients?: () => void
  copied: boolean
}) {
  if (!agent) return null
  const active = isActiveStatus(agent.status)
  const elapsed = formatElapsed(agent.startedAt, agent.endedAt, agent.durationMs, now)
  const tokens = compactTokens(tokenTotal(agent.tokens))
  const breakdown = tokenBreakdown(agent.tokens)
  const tools = [...(agent.tools ?? [])].reverse().slice(0, 8)
  const activity = activityText(agent.activity)
  const runtimeOnly = agent.capability === 'runtime'
  return <aside className={`ag-detail${open ? ' is-open' : ''}`} aria-hidden={!open} inert={!open} aria-label={T('智能体详情', 'Agent details')}>
    <header className="ag-detail-head">
      <span className="ag-detail-icon"><ProviderIcon id={agent.source} name={sourceLabel(agent.source, agent.agentName)} size={19} /></span>
      <div className="ag-detail-title">
        <strong>{agent.name || identityRole(agent)}</strong>
        <small>{identityName(agent)} · {identityRole(agent)}</small>
      </div>
      <button type="button" className="ag-icon-btn" onClick={onClose} aria-label={T('关闭详情', 'Close details')}><X size={16} aria-hidden="true" /></button>
    </header>
    <div className="ag-detail-scroll">
      <div className="ag-detail-status">
        <StatusPill status={agent.status} />
        {runtimeOnly
          ? <span className="ag-capability"><Info size={12} aria-hidden="true" />{T('仅运行状态', 'Runtime only')}</span>
          : <span className="ag-detail-time">{timeAgo(agent.updatedAt, now)}</span>}
      </div>
      {activity && <div className={`ag-detail-activity${active ? ' is-live' : ''}`}>
        <span className={`ag-activity-mark${active ? ' is-live' : ''}`} aria-hidden="true" />
        <span>{activity}</span>
      </div>}

      <section className="ag-detail-section">
        <h4>{T('职责', 'Responsibility')}</h4>
        <p className={agent.prompt ? 'ag-detail-prose' : 'ag-muted'}>{agent.prompt || T('未记录提示词', 'No prompt recorded')}</p>
      </section>
      {agent.preview && <section className="ag-detail-section">
        <h4>{T('最近输出', 'Latest output')}</h4>
        <p className="ag-detail-prose is-clipped">{agent.preview}</p>
      </section>}

      <section className="ag-detail-grid" aria-label={T('运行信息', 'Runtime')}>
        <div><span>{T('模型', 'Model')}</span><strong title={agent.model}>{agent.model || '—'}</strong></div>
        <div><span>{T('耗时', 'Elapsed')}</span><strong>{elapsed || '—'}</strong></div>
        <div><span>{T('Token', 'Tokens')}</span><strong>{tokens || '—'}</strong></div>
        <div><span>{T('开始时', 'Started')}</span><strong>{timeAgo(agent.startedAt, now) || '—'}</strong></div>
      </section>
      {breakdown.length > 0 && <div className="ag-token-split">
        {breakdown.map(row => <span key={row.key}><i>{row.label}</i><b>{compactTokens(row.value)}</b></span>)}
      </div>}

      <section className="ag-detail-section">
        <div className="ag-detail-section-head">
          <h4>{T('最近工具', 'Recent tools')}</h4>
          {agent.toolCount > 0 && <span>{agent.toolCount}</span>}
        </div>
        {tools.length > 0 ? <ul className="ag-tool-list">
          {tools.map((tool, index) => <li key={`${tool.name}:${tool.at ?? index}`} className={`is-${tool.status}`}>
            <span className="ag-tool-dot" aria-hidden="true" />
            <div>
              <strong>{tool.name}</strong>
              {tool.hint && <small>{tool.hint}</small>}
            </div>
            {tool.at != null && <time>{timeAgo(tool.at, now)}</time>}
          </li>)}
        </ul> : <p className="ag-muted">{runtimeOnly
          ? T('该客户端只提供运行状态，未读取会话内容。', 'This client exposes runtime state only; session details are not available.')
          : T('暂无工具调用记录', 'No tool calls recorded')}</p>}
      </section>
    </div>
    <footer className="ag-detail-actions">
      {focused
        ? <button type="button" className="ag-btn is-primary" onClick={onClearFocus}><ArrowLeft size={14} aria-hidden="true" />{T('显示全部', 'Show all')}</button>
        : <button type="button" className="ag-btn is-primary" onClick={() => onFocus(agent.id)}><Maximize2 size={14} aria-hidden="true" />{T('聚焦此智能体', 'Focus agent')}</button>}
      <button type="button" className="ag-btn" onClick={onCopy}>{copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}{copied ? T('已复制', 'Copied') : T('复制摘要', 'Copy summary')}</button>
      {onOpenClients && <button type="button" className="ag-btn is-ghost" onClick={onOpenClients}><Bot size={14} aria-hidden="true" />{T('客户端', 'Clients')}</button>}
    </footer>
  </aside>
}

export interface AgentGraphProps {
  active: boolean
  initialProject?: string
  onOpenClients?: () => void
}

export function AgentGraph({ active, initialProject, onOpenClients }: AgentGraphProps) {
  const [data, setData] = useState<AgentGraphResponse>()
  const [projectRows, setProjectRows] = useState<AgentGraphResponse['projects']>([])
  const [loading, setLoading] = useState(active)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [projectId, setProjectId] = useState(initialProject ?? '')
  const [source, setSource] = useState('all')
  const [statusFilter, setStatusFilter] = useState<'all' | 'running'>('all')
  const [view, setView] = useState<'graph' | 'tree'>(() => readPref(VIEW_KEY, 'graph') === 'tree' ? 'tree' : 'graph')
  const [foldDone, setFoldDone] = useState(() => readPref(FOLD_KEY, '0') === '1')
  const [follow, setFollow] = useState(() => readPref(FOLLOW_KEY, '1') !== '0')
  const [collapsed, setCollapsed] = useState<Record<string, boolean>>({})
  const [expandedFolds, setExpandedFolds] = useState<Record<string, boolean>>({})
  const [detail, setDetail] = useState<{ id: string; open: boolean } | null>(null)
  const [focusId, setFocusId] = useState<string | null>(null)
  const [camera, setCamera] = useState({ x: 0, y: 0, zoom: 1 })
  const [cameraTouched, setCameraTouched] = useState(false)
  const [viewport, setViewport] = useState({ w: 960, h: 620 })
  const [now, setNow] = useState(() => Date.now())
  const [refreshTick, setRefreshTick] = useState(0)
  const [copied, setCopied] = useState(false)
  const [toast, setToast] = useState('')
  const [panning, setPanning] = useState(false)

  const stageRef = useRef<HTMLDivElement | null>(null)
  const treeRef = useRef<HTMLDivElement | null>(null)
  const treeScrollRef = useRef(0)
  const panRef = useRef<{ pointerId: number; startX: number; startY: number; camX: number; camY: number; moved: boolean } | null>(null)
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const seenIdsRef = useRef<Set<string>>(new Set())
  const manualRef = useRef(false)
  const resolvedProjectRef = useRef(initialProject ?? '')
  const centeredFocusRef = useRef<string | null>(null)
  const layoutRef = useRef<ReturnType<typeof layoutAgentGraph> | null>(null)

  useEffect(() => {
    if (active && !data) setLoading(true)
  }, [active, data])

  useEffect(() => {
    if (!initialProject) return
    if (initialProject === resolvedProjectRef.current) return
    resolvedProjectRef.current = initialProject
    setData(undefined)
    setLoading(true)
    setError('')
    setProjectId(initialProject)
  }, [initialProject])

  useEffect(() => {
    if (!active) return
    let disposed = false
    let controller: AbortController | undefined
    let timer: ReturnType<typeof setTimeout> | undefined
    function schedule() {
      if (disposed) return
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => { void load(true) }, 6000)
    }
    async function load(silent: boolean) {
      if (disposed) return
      if (typeof document !== 'undefined' && document.hidden) { schedule(); return }
      controller?.abort()
      const current = new AbortController()
      controller = current
      const manual = manualRef.current
      if (manual) setBusy(true)
      try {
        const requested = projectId || resolvedProjectRef.current
        const params = new URLSearchParams()
        if (requested) params.set('project', requested)
        params.set('windowHours', '72')
        const value = await management<AgentGraphResponse>(`/workbench/agent-graph?${params.toString()}`, undefined, current.signal)
        if (disposed || current.signal.aborted) return
        if (!requested && value.project?.id) resolvedProjectRef.current = value.project.id
        setData(value)
        setProjectRows(value.projects ?? [])
        setError('')
        setNow(Date.now())
        setLoading(false)
      } catch (reason) {
        if (disposed || current.signal.aborted || errorName(reason) === 'AbortError') return
        setError(failureMessage(reason))
        setLoading(false)
      } finally {
        if (!disposed && !current.signal.aborted) {
          if (manual) { manualRef.current = false; setBusy(false) }
          schedule()
        }
      }
    }
    void load(false)
    const onVisible = () => {
      if (typeof document !== 'undefined' && !document.hidden) void load(true)
    }
    if (typeof document !== 'undefined') document.addEventListener('visibilitychange', onVisible)
    return () => {
      disposed = true
      controller?.abort()
      if (timer) clearTimeout(timer)
      if (typeof document !== 'undefined') document.removeEventListener('visibilitychange', onVisible)
    }
  }, [active, projectId, refreshTick])

  const agents = useMemo(() => data?.agents ?? [], [data?.agents])
  const projects = data?.projects ?? projectRows
  const project = data?.project
  const hasData = Boolean(data)
  const currentProjectId = projectId || resolvedProjectRef.current || project?.id || ''
  const sourceRows = useMemo(() => {
    const counts = new Map<string, number>()
    for (const agent of agents) {
      const key = agent.source || 'runtime'
      counts.set(key, (counts.get(key) ?? 0) + 1)
    }
    const known = new Map((data?.sources ?? []).map((row: AgentSourceInfo) => [row.id, row.name]))
    return [...counts.entries()]
      .map(([key, count]) => ({ source: key, name: sourceLabel(key, known.get(key)), count }))
      .sort((left, right) => right.count - left.count || left.name.localeCompare(right.name))
  }, [agents, data?.sources])

  useEffect(() => {
    if (source !== 'all' && !sourceRows.some(row => row.source === source)) setSource('all')
  }, [source, sourceRows])

  const activeFocusId = focusId && agents.some(agent => agent.id === focusId) ? focusId : null
  const viewOptions = useMemo(() => ({
    source: source === 'all' ? undefined : source,
    status: statusFilter,
    focusId: activeFocusId,
    foldDone,
    collapsed,
    expandedFolds,
    links: data?.edges ?? [],
  }), [source, statusFilter, activeFocusId, foldDone, collapsed, expandedFolds, data?.edges])
  const visibleAgents = useMemo(
    () => selectVisibleAgents(agents, { source: viewOptions.source, status: viewOptions.status, focusId: viewOptions.focusId }),
    [agents, viewOptions.source, viewOptions.status, viewOptions.focusId],
  )
  const layout = useMemo(() => layoutAgentGraph(agents, { ...viewOptions, viewWidth: viewport.w }), [agents, viewOptions, viewport.w])
  layoutRef.current = layout
  const forest = useMemo(() => buildAgentForest(agents, viewOptions), [agents, viewOptions])
  const focusAgent = activeFocusId ? agents.find(agent => agent.id === activeFocusId) ?? null : null
  const detailAgent = detail?.id ? agents.find(agent => agent.id === detail.id) : undefined
  const detailOpen = Boolean(detail?.open && detailAgent)
  const fallbackCounts = useMemo(() => agentCounts(agents), [agents])
  const counts: Partial<AgentCounts> = data?.counts ?? {}
  const running = counts.running ?? fallbackCounts.running
  const waiting = counts.waiting ?? fallbackCounts.waiting
  const done = counts.done ?? fallbackCounts.done
  const total = counts.total ?? fallbackCounts.total
  const hasActive = useMemo(() => agents.some(agent => isActiveStatus(agent.status)), [agents])
  const emptyProject = !loading && agents.length === 0
  const emptyFiltered = agents.length > 0 && visibleAgents.length === 0

  useEffect(() => {
    if (focusId && !agents.some(agent => agent.id === focusId)) setFocusId(null)
    if (detail && !agents.some(agent => agent.id === detail.id)) setDetail(null)
  }, [agents, focusId, detail])

  useEffect(() => {
    if (!hasActive) return
    const id = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(id)
  }, [hasActive])

  useEffect(() => {
    if (!toast) return
    const id = setTimeout(() => setToast(''), 2400)
    return () => clearTimeout(id)
  }, [toast])

  useEffect(() => () => {
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current)
  }, [])

  useEffect(() => {
    if (view !== 'graph') return
    const element = stageRef.current
    if (!element) return
    const measure = () => {
      const rect = element.getBoundingClientRect()
      const w = Math.max(320, Math.round(rect.width))
      const h = Math.max(360, Math.round(rect.height))
      setViewport(prev => Math.abs(prev.w - w) < 2 && Math.abs(prev.h - h) < 2 ? prev : { w, h })
    }
    measure()
    if (typeof ResizeObserver !== 'function') return
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [view, hasData, loading])

  useEffect(() => {
    if (view !== 'graph' || !hasData || viewport.w < 100 || layout.items.length === 0) return
    if (activeFocusId) {
      if (centeredFocusRef.current === activeFocusId) return
      const card = layout.byId.get(activeFocusId) ?? layout.byId.get(layout.memberToCard.get(activeFocusId) ?? '')
      if (!card) return
      const panelWidth = viewport.w > 820 && detailOpen ? 376 : 0
      const available = Math.max(300, viewport.w - panelWidth - 40)
      const zoom = Math.max(0.68, Math.min(1.12, Math.min(available / (AGENT_CARD_W * 1.55), (viewport.h - 70) / (AGENT_CARD_H * 2.2))))
      setCamera({
        x: (viewport.w - panelWidth) / 2 - (card.x + card.width / 2) * zoom,
        y: viewport.h / 2 - (card.y + card.height / 2) * zoom,
        zoom,
      })
      setCameraTouched(true)
      centeredFocusRef.current = activeFocusId
      return
    }
    centeredFocusRef.current = null
    if (!cameraTouched) setCamera(fitCamera(layout, viewport.w, viewport.h))
  }, [view, hasData, viewport.w, viewport.h, layout, activeFocusId, cameraTouched, detailOpen])

  useEffect(() => {
    const ids = new Set(layout.items.filter(item => item.kind === 'agent' && item.agent).map(item => item.id))
    const previous = seenIdsRef.current
    if (follow && view === 'graph' && !activeFocusId && previous.size > 0 && viewport.w > 0) {
      const fresh = layout.items.filter(item => item.kind === 'agent' && item.agent && !previous.has(item.id))
      if (fresh.length > 0) {
        const newest = [...fresh].sort((left, right) => (right.agent?.updatedAt ?? 0) - (left.agent?.updatedAt ?? 0))[0]
        setCamera(prev => panToShowCard(prev, newest, viewport.w, viewport.h))
      }
    }
    seenIdsRef.current = ids
  }, [layout, follow, view, activeFocusId, viewport.w, viewport.h])

  useEffect(() => {
    if (view !== 'graph' || !hasData) return
    const element = stageRef.current
    if (!element) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      const rect = element.getBoundingClientRect()
      if (event.ctrlKey || event.metaKey || event.altKey) {
        const px = event.clientX - rect.left
        const py = event.clientY - rect.top
        const factor = Math.exp(-event.deltaY * (event.deltaMode === 1 ? 0.05 : 0.0015))
        setCamera(prev => {
          const zoom = Math.min(1.8, Math.max(0.35, prev.zoom * factor))
          const wx = (px - prev.x) / prev.zoom
          const wy = (py - prev.y) / prev.zoom
          return { x: px - wx * zoom, y: py - wy * zoom, zoom }
        })
        setCameraTouched(true)
      } else {
        setCamera(prev => ({ ...prev, x: prev.x - event.deltaX, y: prev.y - event.deltaY }))
        setCameraTouched(true)
      }
    }
    element.addEventListener('wheel', onWheel, { passive: false })
    return () => element.removeEventListener('wheel', onWheel)
  }, [view, hasData])

  useEffect(() => {
    if (view !== 'tree') return
    const frame = requestAnimationFrame(() => {
      if (treeRef.current) treeRef.current.scrollTop = treeScrollRef.current
    })
    return () => cancelAnimationFrame(frame)
  }, [view])

  const openDetail = useCallback((id: string) => {
    if (closeTimerRef.current) { clearTimeout(closeTimerRef.current); closeTimerRef.current = null }
    setDetail({ id, open: true })
  }, [])

  const closeDetail = useCallback(() => {
    setDetail(prev => prev ? { ...prev, open: false } : prev)
    if (closeTimerRef.current) clearTimeout(closeTimerRef.current)
    closeTimerRef.current = setTimeout(() => {
      setDetail(current => current && !current.open ? null : current)
    }, 210)
  }, [])

  const clearFocus = useCallback(() => {
    centeredFocusRef.current = null
    setFocusId(null)
    setCameraTouched(false)
    seenIdsRef.current = new Set()
  }, [])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return
      if ((event.target as Element | null)?.closest?.('dialog[open]') || document.querySelector('dialog[open]')) return
      if (detail) closeDetail()
      else if (focusId) clearFocus()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [detail, focusId, closeDetail, clearFocus])

  const manualRefresh = () => {
    manualRef.current = true
    setRefreshTick(value => value + 1)
  }

  const focusAgentById = (id: string) => {
    centeredFocusRef.current = null
    setFocusId(id)
    setCameraTouched(false)
    openDetail(id)
  }

  const toggleCollapse = (id: string) => {
    seenIdsRef.current = new Set()
    setCollapsed(prev => {
      const next = { ...prev }
      if (next[id]) delete next[id]
      else next[id] = true
      return next
    })
    setCameraTouched(false)
  }

  const expandFold = (fold: FoldInfo) => {
    seenIdsRef.current = new Set()
    setExpandedFolds(prev => ({ ...prev, [fold.parentId]: true }))
    setCollapsed(prev => {
      if (!prev[fold.parentId]) return prev
      const next = { ...prev }
      delete next[fold.parentId]
      return next
    })
    setCameraTouched(false)
  }

  const changeProject = (next: string) => {
    resolvedProjectRef.current = next
    setProjectId(next)
    setData(undefined)
    setLoading(true)
    setError('')
    setBusy(false)
    setSource('all')
    setStatusFilter('all')
    setFocusId(null)
    setDetail(null)
    setCollapsed({})
    setExpandedFolds({})
    setCamera({ x: 0, y: 0, zoom: 1 })
    setCameraTouched(false)
    seenIdsRef.current = new Set()
    centeredFocusRef.current = null
  }

  const changeSource = (next: string) => {
    seenIdsRef.current = new Set()
    setSource(next)
    setFocusId(null)
    centeredFocusRef.current = null
    setCameraTouched(false)
  }

  const changeStatusFilter = (next: 'all' | 'running') => {
    seenIdsRef.current = new Set()
    setStatusFilter(next)
    setFocusId(null)
    centeredFocusRef.current = null
    setCameraTouched(false)
  }

  const toggleFoldDone = () => {
    const next = !foldDone
    setFoldDone(next)
    writePref(FOLD_KEY, next ? '1' : '0')
    setExpandedFolds({})
    seenIdsRef.current = new Set()
    setCameraTouched(false)
  }

  const toggleFollow = () => {
    const next = !follow
    setFollow(next)
    writePref(FOLLOW_KEY, next ? '1' : '0')
  }

  const switchView = (next: 'graph' | 'tree') => {
    setView(next)
    writePref(VIEW_KEY, next)
  }

  const zoomBy = (factor: number) => {
    const panelWidth = viewport.w > 820 && detailOpen ? 376 : 0
    const cx = (viewport.w - panelWidth) / 2
    const cy = viewport.h / 2
    setCamera(prev => {
      const zoom = Math.min(1.8, Math.max(0.35, prev.zoom * factor))
      const wx = (cx - prev.x) / prev.zoom
      const wy = (cy - prev.y) / prev.zoom
      return { x: cx - wx * zoom, y: cy - wy * zoom, zoom }
    })
    setCameraTouched(true)
  }

  const fitView = () => {
    setCamera(fitCamera(layoutRef.current ?? layout, viewport.w, viewport.h))
    setCameraTouched(false)
  }

  const copySummary = async () => {
    const list = visibleAgents
    if (list.length === 0) { setToast(T('暂无可复制的智能体', 'No agents to copy')); return }
    try {
      await navigator.clipboard.writeText(summarizeAgents(list, data?.project?.name))
      setCopied(true)
      setToast(T('已复制摘要', 'Summary copied'))
      setTimeout(() => setCopied(false), 1600)
    } catch {
      setToast(T('复制失败', 'Copy failed'))
    }
  }

  const onStagePointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 && event.button !== 1) return
    const target = event.target as HTMLElement
    if (target.closest('button, a, input, select, .ag-card, .ag-fold, .ag-detail, .ag-focus-chip, .ag-state')) return
    panRef.current = { pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, camX: camera.x, camY: camera.y, moved: false }
    try { event.currentTarget.setPointerCapture(event.pointerId) } catch { /* Pointer capture is optional. */ }
    event.preventDefault()
    setPanning(true)
  }

  const onStagePointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pan = panRef.current
    if (!pan || pan.pointerId !== event.pointerId) return
    const dx = event.clientX - pan.startX
    const dy = event.clientY - pan.startY
    if (!pan.moved && Math.abs(dx) + Math.abs(dy) < 3) return
    pan.moved = true
    setCamera(prev => ({ ...prev, x: pan.camX + dx, y: pan.camY + dy }))
    setCameraTouched(true)
  }

  const onStagePointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    const pan = panRef.current
    if (!pan || pan.pointerId !== event.pointerId) return
    panRef.current = null
    setPanning(false)
    try { event.currentTarget.releasePointerCapture(event.pointerId) } catch { /* Pointer capture is optional. */ }
    if (!pan.moved && detail) closeDetail()
  }

  if (!active) return null

  const resetFilters = () => {
    seenIdsRef.current = new Set()
    setSource('all')
    setStatusFilter('all')
    setFocusId(null)
    centeredFocusRef.current = null
    setCameraTouched(false)
  }

  const header = <header className="ag-head">
    <div className="ag-title">
      <span className="ag-title-icon"><Network size={17} weight="duotone" aria-hidden="true" /></span>
      <strong>{T('子智能体', 'Subagents')}</strong>
      <span className="ag-counts" aria-live="polite">
        {hasData ? <>
          {hasActive && <i className="ag-live-dot" aria-hidden="true" />}
          <b>{running}</b> {T('运行中', 'running')}
          {waiting > 0 && <><span className="ag-count-sep">·</span><b>{waiting}</b> {T('等待', 'waiting')}</>}
          <span className="ag-count-sep">·</span><b>{done}</b> {T('已完成', 'done')}
        </> : <span className="ag-counts-loading">{T('正在读取', 'Loading')}</span>}
      </span>
    </div>
    <div className="ag-head-actions">
      <label className="ag-project">
        <span className="ag-sr-only">{T('项目', 'Project')}</span>
        <select
          value={currentProjectId}
          onChange={event => changeProject(event.target.value)}
          aria-label={T('选择项目', 'Select project')}
          disabled={projects.length <= 1 && !projectId}
        >
          {(projects.length > 0 ? projects : project ? [project] : []).map(row =>
            <option key={row.id} value={row.id}>{row.name}{row.running > 0 ? ` · ${row.running}` : ''}</option>)}
          {project && !projects.some(row => row.id === project.id) && <option value={project.id}>{project.name}</option>}
        </select>
      </label>
      <button type="button" className="ag-icon-btn" onClick={manualRefresh} disabled={busy} aria-label={T('刷新', 'Refresh')} title={T('刷新', 'Refresh')}>
        <RefreshCw size={15} className={busy ? 'ag-spin' : undefined} aria-hidden="true" />
      </button>
    </div>
  </header>

  if (loading && !data) return <div className="ag-root" data-testid="agent-graph">
    {header}
    <LoadingSkeleton rows={3} />
  </div>

  if (error && !data) return <div className="ag-root" data-testid="agent-graph">
    {header}
    <div className="ag-state is-error">
      <AlertCircle size={24} aria-hidden="true" />
      <strong>{T('无法读取智能体会话', 'Could not read agent sessions')}</strong>
      <p>{error}</p>
      <button type="button" className="ag-btn is-primary" onClick={manualRefresh}><RefreshCw size={14} aria-hidden="true" />{T('重试', 'Retry')}</button>
    </div>
  </div>

  const sourceChips = sourceRows.length > 0 && <div className="ag-sources" role="group" aria-label={T('按 Agent 筛选', 'Filter by agent')}>
    <button type="button" className={`ag-chip${source === 'all' ? ' is-active' : ''}`} aria-pressed={source === 'all'} onClick={() => changeSource('all')}>
      {T('全部 Agent', 'All agents')}<b>{agents.length}</b>
    </button>
    {sourceRows.map(row => <button
      type="button"
      key={row.source}
      className={`ag-chip${source === row.source ? ' is-active' : ''}`}
      aria-pressed={source === row.source}
      title={row.name}
      onClick={() => changeSource(row.source)}
    >
      <ProviderIcon id={row.source} name={row.name} size={13} />
      <span>{row.name}</span><b>{row.count}</b>
    </button>)}
  </div>

  const toolbar = <div className="ag-toolbar">
    <div className="ag-toolbar-group">
      <div className="ag-seg" role="group" aria-label={T('状态筛选', 'Status filter')}>
        <button type="button" className={statusFilter === 'running' ? 'is-active' : ''} aria-pressed={statusFilter === 'running'} onClick={() => changeStatusFilter('running')}>
          <span className="ag-live-dot" aria-hidden="true" />{T('运行中', 'Running')}
        </button>
        <button type="button" className={statusFilter === 'all' ? 'is-active' : ''} aria-pressed={statusFilter === 'all'} onClick={() => changeStatusFilter('all')}>
          {T('全部', 'All')}
        </button>
      </div>
      {sourceChips}
    </div>
    <div className="ag-toolbar-group">
      <div className="ag-seg" role="group" aria-label={T('视图', 'View')}>
        <button type="button" className={view === 'graph' ? 'is-active' : ''} aria-pressed={view === 'graph'} onClick={() => switchView('graph')}>
          <Network size={14} aria-hidden="true" />{T('图谱', 'Graph')}
        </button>
        <button type="button" className={view === 'tree' ? 'is-active' : ''} aria-pressed={view === 'tree'} onClick={() => switchView('tree')}>
          <ListTree size={14} aria-hidden="true" />{T('树形', 'Tree')}
        </button>
      </div>
      <button type="button" className={`ag-icon-btn${foldDone ? ' is-on' : ''}`} aria-pressed={foldDone} title={T('折叠已完成', 'Fold finished')} aria-label={T('折叠已完成', 'Fold finished')} onClick={toggleFoldDone}>
        <CheckCheck size={15} aria-hidden="true" />
      </button>
      <button type="button" className={`ag-icon-btn${follow ? ' is-on' : ''}`} aria-pressed={follow} title={T('跟随新任务', 'Follow new tasks')} aria-label={T('跟随新任务', 'Follow new tasks')} onClick={toggleFollow}>
        {follow ? <Eye size={15} aria-hidden="true" /> : <EyeOff size={15} aria-hidden="true" />}
      </button>
      <button type="button" className="ag-icon-btn" onClick={() => void copySummary()} title={T('复制摘要', 'Copy summary')} aria-label={T('复制摘要', 'Copy summary')}>
        {copied ? <Check size={15} aria-hidden="true" /> : <Copy size={15} aria-hidden="true" />}
      </button>
      {view === 'graph' && <>
        <span className="ag-tool-sep" aria-hidden="true" />
        <button type="button" className="ag-icon-btn" onClick={() => zoomBy(1 / 1.16)} aria-label={T('缩小', 'Zoom out')} title={T('缩小', 'Zoom out')}>
          <Minus size={15} aria-hidden="true" />
        </button>
        <span className="ag-zoom-label">{Math.round(camera.zoom * 100)}%</span>
        <button type="button" className="ag-icon-btn" onClick={() => zoomBy(1.16)} aria-label={T('放大', 'Zoom in')} title={T('放大', 'Zoom in')}>
          <Plus size={15} aria-hidden="true" />
        </button>
        <button type="button" className="ag-icon-btn" onClick={fitView} aria-label={T('适应画布', 'Fit view')} title={T('适应画布', 'Fit view')}>
          <Maximize2 size={15} aria-hidden="true" />
        </button>
      </>}
    </div>
  </div>

  const emptyState = (emptyProject || emptyFiltered) ? <div className={`ag-state${view === 'graph' ? ' is-overlay' : ''}${emptyProject ? '' : ' is-filtered'}`}>
    {emptyProject ? <Bot size={26} weight="duotone" aria-hidden="true" /> : <Activity size={22} aria-hidden="true" />}
    <strong>{emptyProject
      ? T('这个项目还没有可显示的 Agent 会话', 'No agent sessions in this project yet')
      : statusFilter === 'running' && !activeFocusId && source === 'all'
        ? T('当前没有运行中的子智能体', 'No subagents running right now')
        : T('没有匹配的智能体', 'No matching agents')}</strong>
    {emptyProject && <p>{T('运行任一受支持的 Agent 后会自动出现在这里。', 'Run any supported agent and its sessions will appear here.')}</p>}
    {emptyProject
      ? onOpenClients && <button type="button" className="ag-btn" onClick={onOpenClients}><Bot size={14} aria-hidden="true" />{T('管理客户端', 'Manage clients')}</button>
      : <button type="button" className="ag-btn" onClick={resetFilters}>{T('显示全部', 'Show all')}</button>}
  </div> : null

  const graphView = <div
    ref={stageRef}
    className={`ag-stage${panning ? ' is-panning' : ''}`}
    onPointerDown={onStagePointerDown}
    onPointerMove={onStagePointerMove}
    onPointerUp={onStagePointerUp}
    onPointerCancel={onStagePointerUp}
  >
    <div
      className="ag-grid"
      style={{ backgroundPosition: `${camera.x % (24 * camera.zoom)}px ${camera.y % (24 * camera.zoom)}px`, backgroundSize: `${24 * camera.zoom}px ${24 * camera.zoom}px` }}
      aria-hidden="true"
    />
    <div className="ag-world" style={{ transform: `translate(${camera.x}px, ${camera.y}px) scale(${camera.zoom})`, transformOrigin: '0 0' }}>
      <svg className="ag-edges" width={layout.width} height={layout.height} aria-hidden="true">
        {layout.edges.map(edge => <path
          key={edge.id}
          d={edge.path}
          className={`ag-edge is-${edge.kind}${edge.active ? ' is-active' : ''}${edge.folded ? ' is-folded' : ''}`}
        />)}
      </svg>
      {layout.items.map(item => item.kind === 'fold'
        ? <FoldCardView key={item.id} item={item} onExpand={expandFold} onFocus={focusAgentById} />
        : <AgentCardView
          key={item.id}
          item={item}
          now={now}
          selected={detail?.id === item.id}
          focused={activeFocusId === item.id}
          onSelect={openDetail}
          onFocus={focusAgentById}
        />)}
    </div>
    {focusAgent && <div className="ag-focus-chip">
      <Sparkles size={13} aria-hidden="true" />
      <span>{T('聚焦', 'Focus')} · {clip(focusAgent.name || identityRole(focusAgent), 34)}</span>
      <button type="button" onClick={clearFocus}>{T('显示全部', 'Show all')}</button>
    </div>}
    {emptyState}
  </div>

  const treeView = <div
    ref={treeRef}
    className="ag-tree-wrap"
    onScroll={event => { treeScrollRef.current = event.currentTarget.scrollTop }}
  >
    {emptyState ?? <TreeView
      forest={forest}
      collapsed={collapsed}
      selectedId={detail?.id ?? null}
      now={now}
      onSelect={openDetail}
      onToggleCollapse={toggleCollapse}
      onExpandFold={expandFold}
    />}
  </div>

  return <div className="ag-root" data-testid="agent-graph">
    {header}
    {error && data && <div className="ag-stale" role="status">
      <AlertCircle size={14} aria-hidden="true" />
      <span>{error}</span>
      <button type="button" onClick={manualRefresh}>{T('重试', 'Retry')}</button>
    </div>}
    {toolbar}
    {view === 'graph' ? graphView : treeView}
    {detailAgent && <DetailPanel
      agent={detailAgent}
      open={detailOpen}
      now={now}
      focused={activeFocusId === detailAgent.id}
      onClose={closeDetail}
      onFocus={focusAgentById}
      onClearFocus={clearFocus}
      onCopy={() => void copySummary()}
      onOpenClients={onOpenClients}
      copied={copied}
    />}
    {toast && <div className="ag-toast" role="status">{toast}</div>}
  </div>
}
