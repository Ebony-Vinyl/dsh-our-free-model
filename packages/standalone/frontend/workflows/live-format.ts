import { L } from './catalog'
import { TASK_CARD_HEIGHT, TASK_CARD_WIDTH, flowBandOffset, layoutTasksCompact } from './task-utils'
import type {
  LiveActivity, LiveTool, NodeRun, WorkflowNode, WorkflowRun, WorkflowTask,
} from './types'

export { TASK_CARD_HEIGHT, TASK_CARD_WIDTH, flowBandOffset, layoutTasksCompact }

const number = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) ? value : 0

export function formatTokens(value: number | null | undefined): string {
  if (value == null || !Number.isFinite(value) || value <= 0) return ''
  if (value >= 1e9) return `${(value / 1e9).toFixed(value >= 1e10 ? 0 : 1)}B`
  if (value >= 1e6) return `${(value / 1e6).toFixed(value >= 1e7 ? 0 : 1)}M`
  if (value >= 1e3) return `${(value / 1e3).toFixed(value >= 1e4 ? 0 : 1)}K`
  return String(Math.floor(value))
}

export function formatDuration(ms: number | null | undefined): string {
  if (ms == null || !Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  const seconds = Math.floor(ms / 1000)
  if (seconds < 60) return `${seconds}s`
  const minutes = Math.floor(seconds / 60)
  if (minutes < 60) return `${minutes}m ${seconds % 60}s`
  return `${Math.floor(minutes / 60)}h ${minutes % 60}m`
}

export function formatElapsed(startedAt?: string | null, endedAt?: string | null, now = Date.now(), durationMs?: number | null): string {
  if (durationMs != null && Number.isFinite(durationMs)) return formatDuration(durationMs)
  if (!startedAt) return ''
  const start = Date.parse(startedAt)
  if (!Number.isFinite(start)) return ''
  const end = endedAt ? Date.parse(endedAt) : now
  if (!Number.isFinite(end)) return ''
  return formatDuration(Math.max(0, end - start))
}

export function shortModel(model?: string | null): string {
  if (!model) return ''
  const clean = String(model).replace(/^ofm_local\//, '')
  if (clean.length <= 24) return clean
  const slash = clean.lastIndexOf('/')
  if (slash >= 0 && clean.length - slash - 1 >= 4) return clean.slice(slash + 1)
  return `${clean.slice(0, 21)}…`
}

export function usageTotal(usage?: Record<string, number> | null): number | null {
  if (!usage) return null
  const total = number(usage.total_tokens)
  if (total > 0) return total
  const input = number(usage.input_tokens) || number(usage.prompt_tokens)
  const output = number(usage.output_tokens) || number(usage.completion_tokens)
  const reasoning = number(usage.reasoning_tokens)
  const sum = input + output + reasoning
  return sum > 0 ? sum : null
}

export function mergeUsage(target: Record<string, number> | undefined, patch: Record<string, number> | undefined): Record<string, number> | undefined {
  if (!patch) return target
  const keys = ['prompt_tokens', 'completion_tokens', 'total_tokens', 'input_tokens', 'output_tokens', 'reasoning_tokens', 'cache_read_input_tokens', 'cache_write_input_tokens']
  const next: Record<string, number> = { ...(target ?? {}) }
  for (const key of keys) {
    const value = patch[key]
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) next[key] = value
  }
  return Object.keys(next).length > 0 ? next : target
}

export function activityText(activity?: LiveActivity | null, status?: string): string {
  if (activity) {
    if (activity.kind === 'tool' || activity.kind === 'tool_start' || activity.kind === 'tool_end') {
      const tool = activity.tool || activity.label || L('工具', 'tool')
      return activity.hint ? `${L('调用', 'Using')} ${tool} · ${activity.hint}` : `${L('调用', 'Using')} ${tool}`
    }
    if (activity.kind === 'model') return L('生成中', 'Generating')
    if (activity.kind === 'usage') return ''
    if (activity.kind === 'thinking') return L('思考中', 'Thinking')
    if (activity.kind === 'responding') return L('生成回复', 'Responding')
    if (activity.kind === 'waiting') return activity.label || L('等待确认', 'Waiting')
    if (activity.kind === 'done') return L('已完成', 'Done')
    if (activity.kind === 'failed') return L('执行失败', 'Failed')
    if (activity.kind === 'interrupted') return L('已中断', 'Interrupted')
    if (activity.kind === 'idle') return L('空闲', 'Idle')
    if (activity.label) return activity.label
  }
  switch (status) {
    case 'running': return L('运行中', 'Running')
    case 'waiting': return L('等待确认', 'Waiting')
    case 'succeeded': return L('已完成', 'Done')
    case 'failed': return L('执行失败', 'Failed')
    case 'cancelled': return L('已取消', 'Cancelled')
    case 'skipped': return L('已跳过', 'Skipped')
    default: return ''
  }
}

export function toolChips(tools: LiveTool[] | undefined, limit = 3): { name: string; count: number; status: LiveTool['status']; hint?: string }[] {
  if (!tools?.length) return []
  const map = new Map<string, { name: string; count: number; status: LiveTool['status']; hint?: string; order: number }>()
  tools.forEach((tool, index) => {
    const existing = map.get(tool.name)
    if (existing) {
      existing.count += 1
      existing.order = Math.max(existing.order, index)
      if (!existing.hint && tool.hint) existing.hint = tool.hint
      if (tool.status === 'running') existing.status = 'running'
      else if (tool.status === 'error' && existing.status !== 'running') existing.status = 'error'
    } else {
      map.set(tool.name, { name: tool.name, count: 1, status: tool.status, hint: tool.hint, order: index })
    }
  })
  return [...map.values()].sort((left, right) => right.order - left.order).slice(0, limit)
}

export interface TaskLiveState {
  hasRun: boolean
  live: boolean
  status: string
  statusLabel: string
  model: string
  elapsed: string
  tokens: number | null
  activity: string
  tools: LiveTool[]
}

const nodeStatusText = (status: string): string => {
  if (status === 'running' || status === 'waiting') return L('协作中', 'Working')
  if (status === 'failed') return L('执行失败', 'Failed')
  if (status === 'succeeded') return L('流程完成', 'Flow done')
  return ''
}

export function collectTaskLive(
  task: WorkflowTask,
  run: WorkflowRun | null | undefined,
  nodes: WorkflowNode[],
  defaultModel: string,
  now: number,
): TaskLiveState {
  const records = (task.nodeIds ?? []).map(id => run?.nodes[id]).filter((row): row is NodeRun => Boolean(row))
  if (!records.length || !run) {
    return { hasRun: false, live: false, status: task.status, statusLabel: '', model: '', elapsed: '', tokens: null, activity: '', tools: [] }
  }
  const primary = records.find(record => record.status === 'running' || record.status === 'waiting')
    ?? records.find(record => record.status === 'failed')
    ?? [...records].sort((left, right) => {
      const l = left.completedAt ? Date.parse(left.completedAt) : 0
      const r = right.completedAt ? Date.parse(right.completedAt) : 0
      return r - l
    })[0]
  const linked = nodes.find(node => primary?.nodeId === node.id)
  const model = primary?.model || (linked?.config?.model as string | undefined) || defaultModel || ''
  const status = primary.status
  const live = ['running', 'waiting'].includes(status) && run.status !== 'cancelled'
  const starts = records.map(record => record.startedAt ? Date.parse(record.startedAt) : NaN).filter(Number.isFinite)
  const ends = records.map(record => record.completedAt ? Date.parse(record.completedAt) : (live ? now : NaN)).filter(Number.isFinite)
  const span = starts.length > 0 && ends.length > 0 ? Math.max(0, Math.max(...ends) - Math.min(...starts)) : null
  const tokens = records.reduce<number | null>((sum, record) => {
    const value = usageTotal(record.usage)
    return value == null ? sum : (sum ?? 0) + value
  }, null)
  const allTools = records.flatMap(record => record.tools ?? [])
  const completedActivity = status === 'succeeded' ? nodeStatusText(status) : status === 'failed' ? L('执行失败', 'Failed') : ''
  const activity = primary.activity && !['done', 'failed'].includes(primary.activity.kind)
    ? activityText(primary.activity, primary.status)
    : completedActivity || (primary.activity ? activityText(primary.activity, primary.status) : nodeStatusText(status))
  return {
    hasRun: true,
    live,
    status,
    statusLabel: nodeStatusText(status),
    model,
    elapsed: span == null ? '' : formatDuration(span),
    tokens,
    activity,
    tools: allTools,
  }
}

export function nodeRunElapsed(record: NodeRun | undefined, now: number): string {
  if (!record) return ''
  if (record.durationMs != null) return formatDuration(record.durationMs)
  return formatElapsed(record.startedAt, record.completedAt, now)
}

export function taskDependencyPath(source: { x: number; y: number }, target: { x: number; y: number }): string {
  const sx = source.x + TASK_CARD_WIDTH
  const sy = source.y + TASK_CARD_HEIGHT / 2
  const tx = target.x
  const ty = target.y + TASK_CARD_HEIGHT / 2
  const delta = Math.max(54, Math.abs(tx - sx) * 0.46)
  return `M ${sx} ${sy} C ${sx + delta} ${sy}, ${tx - delta} ${ty}, ${tx} ${ty}`
}

export function wouldCreateTaskCycle(tasks: WorkflowTask[], sourceId: string, targetId: string): boolean {
  if (sourceId === targetId) return true
  const byId = new Map(tasks.map(task => [task.id, task]))
  const stack = [sourceId]
  const seen = new Set<string>()
  while (stack.length > 0) {
    const id = stack.pop()!
    if (id === targetId) return true
    if (seen.has(id)) continue
    seen.add(id)
    for (const dependency of byId.get(id)?.dependsOn ?? []) stack.push(dependency)
  }
  return false
}

export function hasTaskDependency(tasks: WorkflowTask[], sourceId: string, targetId: string): boolean {
  return Boolean(tasks.find(task => task.id === targetId)?.dependsOn?.includes(sourceId))
}

export function replaceTaskDependency(
  tasks: WorkflowTask[],
  oldSource: string,
  oldTarget: string,
  nextSource?: string,
  nextTarget?: string,
): WorkflowTask[] {
  return tasks.map(task => {
    let dependsOn = (task.dependsOn ?? []).filter(id => !(task.id === oldTarget && id === oldSource))
    if (nextSource && nextTarget && task.id === nextTarget && !dependsOn.includes(nextSource)) {
      dependsOn = [...dependsOn, nextSource]
    }
    const current = task.dependsOn ?? []
    return dependsOn.length === current.length && dependsOn.every((id, index) => id === current[index])
      ? task
      : { ...task, dependsOn }
  })
}
