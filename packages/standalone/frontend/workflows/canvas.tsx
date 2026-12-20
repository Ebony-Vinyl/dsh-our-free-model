import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, DragEvent as ReactDragEvent, PointerEvent as ReactPointerEvent } from 'react'
import { L, NODE_KINDS, NODE_WIDTH, nextEdgeId, nodePorts, portLabel, summarizeNode } from './catalog'
import {
  TASK_CARD_HEIGHT, TASK_CARD_WIDTH, activityText, collectTaskLive, flowBandOffset, formatTokens,
  nodeRunElapsed, replaceTaskDependency, shortModel, taskDependencyPath, toolChips,
  usageTotal, wouldCreateTaskCycle,
} from './live-format'
import { TASK_DIFFICULTY_LABEL, TASK_STATUS_LABEL, layoutTasksCompact } from './task-utils'
import { WfIcon } from './icons'
import type {
  NodeRun, NodeType, Point, WorkflowEdge, WorkflowGraph, WorkflowNode, WorkflowRun, WorkflowTask,
  WorkflowViewport,
} from './types'

const MIN_ZOOM = 0.28
const MAX_ZOOM = 2.1
const GRID = 8
const PORT_Y = 60
const PORT_STEP = 24
const clamp = (value: number, min: number, max: number) => Math.min(max, Math.max(min, value))
const snap = (value: number) => Math.round(value / GRID) * GRID
const distance = (ax: number, ay: number, bx: number, by: number) => Math.hypot(ax - bx, ay - by)

export function outputPortY(node: WorkflowNode, port: string): number {
  const outputs = nodePorts(node).outputs
  const index = Math.max(0, outputs.indexOf(port))
  return node.position.y + PORT_Y + index * PORT_STEP
}
export function inputPortY(node: WorkflowNode): number {
  return node.position.y + PORT_Y
}
function portX(node: WorkflowNode, direction: 'in' | 'out'): number {
  return direction === 'in' ? node.position.x : node.position.x + NODE_WIDTH
}
function bezierPath(sx: number, sy: number, tx: number, ty: number): string {
  const delta = Math.max(58, Math.abs(tx - sx) * 0.46)
  return `M ${sx} ${sy} C ${sx + delta} ${sy}, ${tx - delta} ${ty}, ${tx} ${ty}`
}
function flowEdgePath(edge: WorkflowEdge, byId: Map<string, WorkflowNode>): string | null {
  const source = byId.get(edge.source), target = byId.get(edge.target)
  if (!source || !target) return null
  return bezierPath(portX(source, 'out'), outputPortY(source, edge.sourcePort), portX(target, 'in'), inputPortY(target))
}
function taskPortPoint(task: WorkflowTask, direction: 'in' | 'out'): Point {
  const position = task.position ?? { x: 0, y: 0 }
  return { x: position.x + (direction === 'out' ? TASK_CARD_WIDTH : 0), y: position.y + TASK_CARD_HEIGHT / 2 }
}
function positionedTasks(tasks: WorkflowTask[]): WorkflowTask[] {
  const laid = layoutTasksCompact(tasks)
  const original = new Map(tasks.map(task => [task.id, task]))
  return laid.map(row => {
    const saved = original.get(row.id)?.position
    return saved ? { ...row, position: { ...saved } } : row
  })
}

interface PortHit { nodeId: string; port: 'in' | 'out'; sourcePort: string }
interface TaskPortHit { taskId: string; port: 'in' | 'out' }
function hitFlowPort(clientX: number, clientY: number, port: 'in' | 'out'): PortHit | null {
  const element = document.elementFromPoint(clientX, clientY)
  const direct = element?.closest<HTMLElement>('[data-port]')
  if (direct?.dataset.nodeId && direct.dataset.port === port) {
    return { nodeId: direct.dataset.nodeId, port, sourcePort: direct.dataset.sourcePort || (port === 'out' ? 'out' : 'in') }
  }
  const card = (direct ?? element)?.closest<HTMLElement>('[data-node-card]')
  const nodeId = card?.dataset.nodeCard
  if (!nodeId) return null
  if (port === 'in') return card?.dataset.nodeType === 'trigger' ? null : { nodeId, port: 'in', sourcePort: 'in' }
  return { nodeId, port: 'out', sourcePort: card?.dataset.firstOutput || 'out' }
}
function hitTaskPort(clientX: number, clientY: number, port: 'in' | 'out'): TaskPortHit | null {
  const element = document.elementFromPoint(clientX, clientY)
  const direct = element?.closest<HTMLElement>('[data-task-port]')
  if (direct?.dataset.taskId && direct.dataset.taskPort === port) return { taskId: direct.dataset.taskId, port }
  const card = (direct ?? element)?.closest<HTMLElement>('[data-task-card]')
  const taskId = card?.dataset.taskId
  return taskId ? { taskId, port } : null
}

interface Marquee { start: Point; current: Point; additive: boolean }
interface FlowConnecting {
  kind: 'new-forward' | 'new-backward' | 'reconnect-source' | 'reconnect-target'
  edgeId?: string
  sourceId?: string
  sourcePort?: string
  targetId?: string
  origin?: WorkflowEdge
  x: number
  y: number
  hoverNodeId?: string
  hoverPort?: 'in' | 'out'
  hoverSourcePort?: string
  valid: boolean
}
interface TaskConnecting {
  kind: 'new-forward' | 'new-backward' | 'reconnect-source' | 'reconnect-target'
  from?: string
  to?: string
  sourceTaskId?: string
  targetTaskId?: string
  x: number
  y: number
  hoverTaskId?: string
  valid: boolean
}
type Interaction =
  | { type: 'pan'; pointerId: number; startX: number; startY: number; vx: number; vy: number; moved: boolean }
  | { type: 'marquee'; pointerId: number; start: Point; additive: boolean; moved: boolean }
  | { type: 'node'; pointerId: number; start: Point; originals: Map<string, Point>; moved: boolean }
  | { type: 'task'; pointerId: number; taskId: string; start: Point; originals: Map<string, Point>; moved: boolean }
  | { type: 'flow-connect'; pointerId: number; startClientX: number; startClientY: number; start: Point; kind: FlowConnecting['kind']; edgeId?: string; sourceId?: string; sourcePort?: string; targetId?: string; origin?: WorkflowEdge }
  | { type: 'task-connect'; pointerId: number; startClientX: number; startClientY: number; start: Point; kind: TaskConnecting['kind']; from?: string; to?: string; sourceTaskId?: string; targetTaskId?: string }

export interface CanvasProps {
  graph: WorkflowGraph
  viewport: WorkflowViewport
  layer: 'all' | 'plan' | 'flow'
  selectedNodeIds: Set<string>
  selectedEdgeId: string | null
  selectedTaskId: string | null
  selectedDependency: { from: string; to: string } | null
  run?: WorkflowRun | null
  now: number
  onViewport(viewport: WorkflowViewport, transient?: boolean): void
  onGraph(graph: WorkflowGraph, transient?: boolean): void
  onGestureStart(): void
  onSelectNodes(nodes: string[], edge?: string | null): void
  onSelectTask(id: string | null): void
  onSelectDependency(dep: { from: string; to: string } | null): void
  onAddNode(type: NodeType, point: Point): void
  onAddTask(point?: Point): void
  onDeleteTask?(id: string): void
  onOpenPalette(): void
  onNotice?(message: string): void
}

export function WorkflowCanvas({
  graph, viewport, layer, selectedNodeIds, selectedEdgeId, selectedTaskId, selectedDependency,
  run, now, onViewport, onGraph, onGestureStart, onSelectNodes, onSelectTask, onSelectDependency,
  onAddNode, onAddTask, onDeleteTask, onOpenPalette, onNotice,
}: CanvasProps) {
  const container = useRef<HTMLDivElement>(null)
  const interaction = useRef<Interaction | null>(null)
  const spaceDown = useRef(false)
  const [marquee, setMarquee] = useState<Marquee | null>(null)
  const [connecting, setConnecting] = useState<FlowConnecting | null>(null)
  const [taskConnecting, setTaskConnecting] = useState<TaskConnecting | null>(null)
  const [dragOver, setDragOver] = useState(false)
  const [paletteMenu, setPaletteMenu] = useState<Point | null>(null)
  const [hovered, setHovered] = useState('')
  const lastClient = useRef({ x: 0, y: 0 })

  const defaultModel = graph.settings.defaultModel ?? ''
  const showPlan = layer !== 'flow'
  const showFlow = layer !== 'plan'
  const flowOffset = useMemo(() => flowBandOffset(graph.tasks ?? []), [graph.tasks])
  const tasks = useMemo(() => positionedTasks(graph.tasks ?? []), [graph.tasks])
  const displayNodes = useMemo(() => graph.nodes.map(node => flowOffset
    ? { ...node, position: { x: node.position.x, y: node.position.y + flowOffset } }
    : node), [graph.nodes, flowOffset])
  const nodeById = useMemo(() => new Map(displayNodes.map(node => [node.id, node])), [displayNodes])
  const taskById = useMemo(() => new Map(tasks.map(task => [task.id, task])), [tasks])
  const dependencies = useMemo(() => tasks.flatMap(task => (task.dependsOn ?? [])
    .filter(from => taskById.has(from))
    .map(from => ({ from, to: task.id }))), [tasks, taskById])
  const taskLinks = useMemo(() => showPlan && showFlow ? tasks.flatMap(task => (task.nodeIds ?? [])
    .filter(nodeId => nodeById.has(nodeId))
    .map(nodeId => ({ taskId: task.id, nodeId }))) : [], [showPlan, showFlow, tasks, nodeById])

  const latest = useRef({
    graph, viewport, displayNodes, nodeById, tasks, taskById, flowOffset,
    selectedNodeIds, onViewport, onGraph, onGestureStart, onSelectNodes, onSelectTask, onSelectDependency, onNotice,
  })
  latest.current = {
    graph, viewport, displayNodes, nodeById, tasks, taskById, flowOffset,
    selectedNodeIds, onViewport, onGraph, onGestureStart, onSelectNodes, onSelectTask, onSelectDependency, onNotice,
  }

  const toWorld = useCallback((clientX: number, clientY: number, view = latest.current.viewport): Point => {
    const rect = container.current?.getBoundingClientRect()
    if (!rect) return { x: 0, y: 0 }
    return { x: (clientX - rect.left - view.x) / view.zoom, y: (clientY - rect.top - view.y) / view.zoom }
  }, [])

  const selectNodeByKeyboard = useCallback((id: string, additive = false) => {
    const state = latest.current
    let next = [id]
    if (additive) {
      const selected = new Set(state.selectedNodeIds)
      if (selected.has(id)) selected.delete(id)
      else selected.add(id)
      next = [...selected]
    }
    state.onSelectNodes(next, null)
    state.onSelectTask(null)
    state.onSelectDependency(null)
  }, [])

  const selectTaskByKeyboard = useCallback((id: string) => {
    const state = latest.current
    state.onSelectTask(id)
    state.onSelectNodes([], null)
    state.onSelectDependency(null)
  }, [])

  const nudgeNodeByKeyboard = useCallback((id: string, dx: number, dy: number) => {
    const state = latest.current
    const ids = state.selectedNodeIds.has(id) ? state.selectedNodeIds : new Set([id])
    if (!state.selectedNodeIds.has(id)) selectNodeByKeyboard(id)
    state.onGestureStart()
    state.onGraph({
      ...state.graph,
      nodes: state.graph.nodes.map(node => ids.has(node.id)
        ? { ...node, position: { x: node.position.x + dx, y: node.position.y + dy } }
        : node),
    })
  }, [selectNodeByKeyboard])

  const nudgeTaskByKeyboard = useCallback((id: string, dx: number, dy: number) => {
    const state = latest.current
    if (!state.tasks.some(task => task.id === id)) return
    selectTaskByKeyboard(id)
    state.onGestureStart()
    state.onGraph({
      ...state.graph,
      tasks: (state.graph.tasks ?? []).map(task => {
        if (task.id !== id) return task
        const current = task.position ?? state.tasks.find(row => row.id === id)?.position ?? { x: 0, y: 0 }
        return { ...task, position: { x: current.x + dx, y: current.y + dy } }
      }),
    })
  }, [selectTaskByKeyboard])

  useEffect(() => {
    const release = () => {
      spaceDown.current = false
      container.current?.classList.remove('is-space')
    }
    const down = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (event.code === 'Space' && !target?.closest('input, textarea, select, button, a, [contenteditable="true"], dialog[open]')) {
        spaceDown.current = true
        container.current?.classList.add('is-space')
        event.preventDefault()
      }
    }
    const up = (event: KeyboardEvent) => {
      if (event.code === 'Space') release()
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    window.addEventListener('blur', release)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('blur', release)
      release()
    }
  }, [])

  useEffect(() => {
    const element = container.current
    if (!element) return
    const wheel = (event: WheelEvent) => {
      event.preventDefault()
      const rect = element.getBoundingClientRect()
      const current = latest.current.viewport
      if (event.shiftKey && !event.ctrlKey && !event.metaKey) {
        latest.current.onViewport({ ...current, x: current.x - event.deltaY - event.deltaX }, true)
        return
      }
      const px = event.clientX - rect.left, py = event.clientY - rect.top
      const worldX = (px - current.x) / current.zoom, worldY = (py - current.y) / current.zoom
      const factor = Math.exp(-event.deltaY * (event.ctrlKey || event.metaKey ? 0.004 : 0.0014))
      const zoom = clamp(current.zoom * factor, MIN_ZOOM, MAX_ZOOM)
      latest.current.onViewport({ x: px - worldX * zoom, y: py - worldY * zoom, zoom }, true)
    }
    element.addEventListener('wheel', wheel, { passive: false })
    return () => element.removeEventListener('wheel', wheel)
  }, [])

  const finishFlowConnection = useCallback((active: Extract<Interaction, { type: 'flow-connect' }>, event: PointerEvent) => {
    const state = latest.current
    const wantPort: 'in' | 'out' = active.kind === 'new-forward' || active.kind === 'reconnect-target' ? 'in' : 'out'
    const hit = hitFlowPort(event.clientX, event.clientY, wantPort)
    const moved = distance(event.clientX, event.clientY, active.startClientX, active.startClientY) > 10
    const edges = state.graph.edges
    const valid = Boolean(hit && (() => {
      if (active.kind === 'new-forward') {
        return hit.nodeId !== active.sourceId
          && !edges.some(edge => edge.source === active.sourceId && edge.sourcePort === active.sourcePort && edge.target === hit.nodeId)
      }
      if (active.kind === 'new-backward') {
        return hit.nodeId !== active.targetId
          && !edges.some(edge => edge.source === hit.nodeId && edge.sourcePort === hit.sourcePort && edge.target === active.targetId)
      }
      if (active.kind === 'reconnect-source' && active.origin) {
        return hit.nodeId !== active.origin.target
          && !edges.some(edge => edge.id !== active.edgeId && edge.source === hit.nodeId && edge.sourcePort === hit.sourcePort && edge.target === active.origin!.target)
      }
      if (active.kind === 'reconnect-target' && active.origin) {
        return hit.nodeId !== active.origin.source
          && !edges.some(edge => edge.id !== active.edgeId && edge.source === active.origin!.source && edge.sourcePort === active.origin!.sourcePort && edge.target === hit.nodeId)
      }
      return false
    })())
    if (hit && valid) {
      const id = active.edgeId ?? nextEdgeId(edges)
      let next: WorkflowEdge[]
      if (active.kind === 'new-forward') {
        next = [...edges, { id, source: active.sourceId!, sourcePort: active.sourcePort!, target: hit.nodeId, targetPort: 'in' }]
      } else if (active.kind === 'new-backward') {
        next = [...edges, { id, source: hit.nodeId, sourcePort: hit.sourcePort, target: active.targetId!, targetPort: 'in' }]
      } else if (active.kind === 'reconnect-source' && active.origin) {
        next = edges.map(edge => edge.id === active.edgeId ? { ...edge, source: hit.nodeId, sourcePort: hit.sourcePort } : edge)
      } else {
        next = edges.map(edge => edge.id === active.edgeId ? { ...edge, target: hit.nodeId, targetPort: 'in' } : edge)
      }
      state.onGestureStart()
      state.onGraph({ ...state.graph, edges: next })
      state.onSelectNodes([], id)
      state.onSelectTask(null)
      state.onSelectDependency(null)
    } else if (!hit && moved && active.edgeId && active.kind.startsWith('reconnect')) {
      state.onGestureStart()
      state.onGraph({ ...state.graph, edges: edges.filter(edge => edge.id !== active.edgeId) })
      state.onSelectNodes([], null)
      state.onNotice?.(L('连接已断开', 'Connection removed'))
    }
    setConnecting(null)
  }, [])

  const finishTaskConnection = useCallback((active: Extract<Interaction, { type: 'task-connect' }>, event: PointerEvent) => {
    const state = latest.current
    const wantPort: 'in' | 'out' = active.kind === 'new-forward' || active.kind === 'reconnect-target' ? 'in' : 'out'
    const hit = hitTaskPort(event.clientX, event.clientY, wantPort)
    const moved = distance(event.clientX, event.clientY, active.startClientX, active.startClientY) > 10
    let nextFrom: string | undefined
    let nextTo: string | undefined
    if (hit) {
      if (active.kind === 'new-forward') { nextFrom = active.sourceTaskId; nextTo = hit.taskId }
      else if (active.kind === 'new-backward') { nextFrom = hit.taskId; nextTo = active.targetTaskId }
      else if (active.kind === 'reconnect-source') { nextFrom = hit.taskId; nextTo = active.to }
      else { nextFrom = active.from; nextTo = hit.taskId }
    }
    const valid = Boolean(nextFrom && nextTo && nextFrom !== nextTo && (() => {
      const after = active.kind.startsWith('reconnect') && active.from && active.to
        ? replaceTaskDependency(state.tasks, active.from, active.to)
        : state.tasks
      if (after.find(task => task.id === nextTo)?.dependsOn?.includes(nextFrom)) return false
      return !wouldCreateTaskCycle(after, nextFrom, nextTo)
    })())
    if (valid && nextFrom && nextTo) {
      const nextTasks = active.kind.startsWith('reconnect') && active.from && active.to
        ? replaceTaskDependency(state.tasks, active.from, active.to, nextFrom, nextTo)
        : state.tasks.map(task => task.id === nextTo
          ? { ...task, dependsOn: [...(task.dependsOn ?? []).filter(id => id !== nextFrom), nextFrom] }
          : task)
      state.onGestureStart()
      state.onGraph({ ...state.graph, tasks: nextTasks })
      state.onSelectDependency({ from: nextFrom, to: nextTo })
      state.onSelectTask(null)
      state.onSelectNodes([], null)
    } else if (!hit && moved && active.kind.startsWith('reconnect') && active.from && active.to) {
      const nextTasks = replaceTaskDependency(state.tasks, active.from, active.to)
      state.onGestureStart()
      state.onGraph({ ...state.graph, tasks: nextTasks })
      state.onSelectDependency(null)
      state.onNotice?.(L('依赖已断开', 'Dependency removed'))
    }
    setTaskConnecting(null)
  }, [])

  const finishInteraction = useCallback(() => {
    const active = interaction.current
    if (!active) return
    interaction.current = null
    if (active.type === 'marquee') {
      const state = latest.current
      if (!active.moved) {
        state.onSelectNodes([], null)
      } else {
        const start = active.start
        const current = toWorld(lastClient.current.x, lastClient.current.y)
        const x1 = Math.min(start.x, current.x), x2 = Math.max(start.x, current.x)
        const y1 = Math.min(start.y, current.y), y2 = Math.max(start.y, current.y)
        const hits = state.displayNodes.filter(node => {
          const nx2 = node.position.x + NODE_WIDTH, ny2 = node.position.y + 118
          return nx2 >= x1 && node.position.x <= x2 && ny2 >= y1 && node.position.y <= y2
        }).map(node => node.id)
        state.onSelectNodes(active.additive ? [...new Set([...state.selectedNodeIds, ...hits])] : hits, null)
        state.onSelectTask(null)
        state.onSelectDependency(null)
      }
      setMarquee(null)
    }
    if (active.type === 'pan') {
      container.current?.classList.remove('is-panning')
      if (active.moved) latest.current.onViewport(latest.current.viewport, false)
    }
    if ((active.type === 'node' || active.type === 'task') && active.moved) latest.current.onGraph(latest.current.graph, false)
  }, [toWorld])

  useEffect(() => {
    const move = (event: PointerEvent) => {
      const active = interaction.current
      if (!active || active.pointerId !== event.pointerId) return
      lastClient.current = { x: event.clientX, y: event.clientY }
      const state = latest.current
      if (active.type === 'pan') {
        const dx = event.clientX - active.startX, dy = event.clientY - active.startY
        if (Math.abs(dx) + Math.abs(dy) > 2) active.moved = true
        state.onViewport({ ...state.viewport, x: active.vx + dx, y: active.vy + dy }, true)
      } else if (active.type === 'marquee') {
        const current = toWorld(event.clientX, event.clientY)
        if (Math.abs(current.x - active.start.x) + Math.abs(current.y - active.start.y) > 3) active.moved = true
        setMarquee({ start: active.start, current, additive: active.additive })
      } else if (active.type === 'node') {
        const current = toWorld(event.clientX, event.clientY)
        const dx = current.x - active.start.x, dy = current.y - active.start.y
        if (!active.moved) {
          if (Math.abs(dx * state.viewport.zoom) + Math.abs(dy * state.viewport.zoom) < 3) return
          active.moved = true
          state.onGestureStart()
        }
        const nodes = state.graph.nodes.map(node => {
          const original = active.originals.get(node.id)
          return original ? { ...node, position: { x: snap(original.x + dx), y: snap(original.y + dy) } } : node
        })
        state.onGraph({ ...state.graph, nodes }, true)
      } else if (active.type === 'task') {
        const current = toWorld(event.clientX, event.clientY)
        const dx = current.x - active.start.x, dy = current.y - active.start.y
        if (!active.moved) {
          if (Math.abs(dx * state.viewport.zoom) + Math.abs(dy * state.viewport.zoom) < 3) return
          active.moved = true
          state.onGestureStart()
        }
        const nextTasks = state.tasks.map(task => {
          const original = active.originals.get(task.id)
          return original && task.position
            ? { ...task, position: { x: snap(original.x + dx), y: snap(original.y + dy) } }
            : task
        })
        state.onGraph({ ...state.graph, tasks: nextTasks }, true)
      } else if (active.type === 'flow-connect') {
        const current = toWorld(event.clientX, event.clientY)
        const hit = hitFlowPort(event.clientX, event.clientY, active.kind === 'new-forward' || active.kind === 'reconnect-target' ? 'in' : 'out')
        const edges = state.graph.edges
        let valid = false
        if (hit) {
          if (active.kind === 'new-forward') valid = hit.nodeId !== active.sourceId && !edges.some(edge => edge.source === active.sourceId && edge.sourcePort === active.sourcePort && edge.target === hit.nodeId)
          else if (active.kind === 'new-backward') valid = hit.nodeId !== active.targetId && !edges.some(edge => edge.source === hit.nodeId && edge.sourcePort === hit.sourcePort && edge.target === active.targetId)
          else if (active.kind === 'reconnect-source' && active.origin) valid = hit.nodeId !== active.origin.target && !edges.some(edge => edge.id !== active.edgeId && edge.source === hit.nodeId && edge.sourcePort === hit.sourcePort && edge.target === active.origin!.target)
          else if (active.origin) valid = hit.nodeId !== active.origin.source && !edges.some(edge => edge.id !== active.edgeId && edge.source === active.origin!.source && edge.sourcePort === active.origin!.sourcePort && edge.target === hit.nodeId)
        }
        setConnecting({
          kind: active.kind, edgeId: active.edgeId, sourceId: active.sourceId, sourcePort: active.sourcePort,
          targetId: active.targetId, origin: active.origin, x: current.x, y: current.y,
          hoverNodeId: hit?.nodeId, hoverPort: hit?.port, hoverSourcePort: hit?.sourcePort, valid,
        })
      } else if (active.type === 'task-connect') {
        const current = toWorld(event.clientX, event.clientY)
        const hit = hitTaskPort(event.clientX, event.clientY, active.kind === 'new-forward' || active.kind === 'reconnect-target' ? 'in' : 'out')
        let nextFrom: string | undefined, nextTo: string | undefined
        if (hit) {
          if (active.kind === 'new-forward') { nextFrom = active.sourceTaskId; nextTo = hit.taskId }
          else if (active.kind === 'new-backward') { nextFrom = hit.taskId; nextTo = active.targetTaskId }
          else if (active.kind === 'reconnect-source') { nextFrom = hit.taskId; nextTo = active.to }
          else { nextFrom = active.from; nextTo = hit.taskId }
        }
        let valid = false
        if (nextFrom && nextTo && nextFrom !== nextTo) {
          const after = active.kind.startsWith('reconnect') && active.from && active.to
            ? replaceTaskDependency(state.tasks, active.from, active.to)
            : state.tasks
          valid = !after.find(task => task.id === nextTo)?.dependsOn?.includes(nextFrom)
            && !wouldCreateTaskCycle(after, nextFrom, nextTo)
        }
        setTaskConnecting({
          kind: active.kind, from: active.from, to: active.to, sourceTaskId: active.sourceTaskId,
          targetTaskId: active.targetTaskId, x: current.x, y: current.y, hoverTaskId: hit?.taskId, valid,
        })
      }
    }
    const up = (event: PointerEvent) => {
      const active = interaction.current
      if (!active || active.pointerId !== event.pointerId) return
      if (active.type === 'flow-connect') { finishFlowConnection(active, event); interaction.current = null; return }
      if (active.type === 'task-connect') { finishTaskConnection(active, event); interaction.current = null; return }
      finishInteraction()
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', up)
    window.addEventListener('pointercancel', up)
    return () => { window.removeEventListener('pointermove', move); window.removeEventListener('pointerup', up); window.removeEventListener('pointercancel', up) }
  }, [finishFlowConnection, finishInteraction, finishTaskConnection, toWorld])

  const onBackgroundPointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button === 2) return
    if (paletteMenu) { setPaletteMenu(null); return }
    const target = event.target as HTMLElement
    const isPan = event.button === 1 || spaceDown.current || event.altKey
    if (!isPan && (
      target.closest('[data-node-card]') || target.closest('[data-task-card]')
      || target.closest('[data-edge-hit]') || target.closest('[data-task-edge-hit]')
      || target.closest('[data-edge-handle-hit]') || target.closest('[data-dep-handle-hit]')
      || target.closest('[data-port]') || target.closest('[data-task-port]')
      || target.closest('.wf-canvas-chrome') || target.closest('.wf-quick-palette')
    )) return
    if (isPan) {
      interaction.current = { type: 'pan', pointerId: event.pointerId, startX: event.clientX, startY: event.clientY, vx: viewport.x, vy: viewport.y, moved: false }
      container.current?.classList.add('is-panning')
      event.preventDefault()
    } else if (showFlow) {
      const start = toWorld(event.clientX, event.clientY)
      interaction.current = { type: 'marquee', pointerId: event.pointerId, start, additive: event.shiftKey, moved: false }
      setMarquee({ start, current: start, additive: event.shiftKey })
    }
  }

  const onBackgroundPointerUp = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0 || interaction.current) return
    const target = event.target as HTMLElement
    if (target.closest('[data-node-card]') || target.closest('[data-task-card]') || target.closest('[data-edge-hit]')
      || target.closest('[data-task-edge-hit]') || target.closest('[data-port]') || target.closest('[data-task-port]')
      || target.closest('.wf-canvas-chrome') || target.closest('.wf-quick-palette')) return
    onSelectNodes([], null); onSelectTask(null); onSelectDependency(null)
  }

  const onNodePointerDown = (event: ReactPointerEvent<HTMLDivElement>, node: WorkflowNode) => {
    if (event.button !== 0 || spaceDown.current || event.altKey) return
    event.stopPropagation()
    const state = latest.current
    let nextSelected: Set<string>
    if (event.shiftKey || event.metaKey || event.ctrlKey) {
      nextSelected = new Set(state.selectedNodeIds)
      if (nextSelected.has(node.id)) nextSelected.delete(node.id)
      else nextSelected.add(node.id)
    } else if (state.selectedNodeIds.has(node.id)) {
      nextSelected = new Set(state.selectedNodeIds)
    } else {
      nextSelected = new Set([node.id])
    }
    state.onSelectNodes([...nextSelected], null)
    state.onSelectTask(null)
    state.onSelectDependency(null)
    const originals = new Map<string, Point>()
    for (const id of nextSelected) {
      const display = state.nodeById.get(id)
      if (display) originals.set(id, { x: display.position.x, y: display.position.y - state.flowOffset })
    }
    interaction.current = { type: 'node', pointerId: event.pointerId, start: toWorld(event.clientX, event.clientY), originals, moved: false }
  }

  const onTaskPointerDown = (event: ReactPointerEvent<HTMLDivElement>, task: WorkflowTask) => {
    if (event.button !== 0 || spaceDown.current || event.altKey) return
    event.stopPropagation()
    const state = latest.current
    state.onSelectTask(task.id)
    state.onSelectNodes([], null)
    state.onSelectDependency(null)
    const originals = new Map<string, Point>()
    const displayTask = state.taskById.get(task.id)
    if (displayTask?.position) originals.set(task.id, { ...displayTask.position })
    interaction.current = { type: 'task', pointerId: event.pointerId, taskId: task.id, start: toWorld(event.clientX, event.clientY), originals, moved: false }
  }

  const onFlowPortPointerDown = (event: ReactPointerEvent<HTMLButtonElement>, node: WorkflowNode, direction: 'in' | 'out', sourcePort = 'out') => {
    if (event.button !== 0) return
    event.stopPropagation()
    event.preventDefault()
    const point = toWorld(event.clientX, event.clientY)
    if (direction === 'in') {
      const incoming = [...latest.current.graph.edges].reverse().find(edge => edge.target === node.id)
      if (incoming) {
        interaction.current = {
          type: 'flow-connect', pointerId: event.pointerId, startClientX: event.clientX, startClientY: event.clientY,
          start: point, kind: 'reconnect-target', edgeId: incoming.id, origin: incoming,
        }
        setConnecting({ kind: 'reconnect-target', edgeId: incoming.id, origin: incoming, x: point.x, y: point.y, valid: true })
        return
      }
    }
    const kind: FlowConnecting['kind'] = direction === 'out' ? 'new-forward' : 'new-backward'
    interaction.current = {
      type: 'flow-connect', pointerId: event.pointerId, startClientX: event.clientX, startClientY: event.clientY,
      start: point, kind, ...(direction === 'out' ? { sourceId: node.id, sourcePort } : { targetId: node.id }),
    }
    setConnecting({
      kind, x: point.x, y: point.y, valid: false,
      ...(direction === 'out' ? { sourceId: node.id, sourcePort } : { targetId: node.id }),
    })
  }

  const onTaskPortPointerDown = (event: ReactPointerEvent<HTMLButtonElement>, task: WorkflowTask, direction: 'in' | 'out') => {
    if (event.button !== 0) return
    event.stopPropagation()
    event.preventDefault()
    const point = toWorld(event.clientX, event.clientY)
    if (direction === 'in') {
      const dependencies = latest.current.taskById.get(task.id)?.dependsOn ?? []
      if (dependencies.length === 1) {
        const from = dependencies[0]
        interaction.current = {
          type: 'task-connect', pointerId: event.pointerId, startClientX: event.clientX, startClientY: event.clientY,
          start: point, kind: 'reconnect-target', from, to: task.id,
        }
        setTaskConnecting({ kind: 'reconnect-target', from, to: task.id, x: point.x, y: point.y, valid: true })
        return
      }
    }
    const kind: TaskConnecting['kind'] = direction === 'out' ? 'new-forward' : 'new-backward'
    interaction.current = {
      type: 'task-connect', pointerId: event.pointerId, startClientX: event.clientX, startClientY: event.clientY,
      start: point, kind, ...(direction === 'out' ? { sourceTaskId: task.id } : { targetTaskId: task.id }),
    }
    setTaskConnecting({
      kind, x: point.x, y: point.y, valid: false,
      ...(direction === 'out' ? { sourceTaskId: task.id } : { targetTaskId: task.id }),
    })
  }

  const onEdgeEndpointPointerDown = (event: ReactPointerEvent<SVGCircleElement>, edge: WorkflowEdge, endpoint: 'source' | 'target', point: Point) => {
    if (event.button !== 0) return
    event.stopPropagation()
    event.preventDefault()
    const kind: FlowConnecting['kind'] = endpoint === 'source' ? 'reconnect-source' : 'reconnect-target'
    interaction.current = {
      type: 'flow-connect', pointerId: event.pointerId, startClientX: event.clientX, startClientY: event.clientY,
      start: point, kind, edgeId: edge.id, origin: edge,
    }
    setConnecting({ kind, edgeId: edge.id, origin: edge, x: point.x, y: point.y, valid: true })
  }

  const onDepEndpointPointerDown = (event: ReactPointerEvent<SVGCircleElement>, from: string, to: string, endpoint: 'source' | 'target', point: Point) => {
    if (event.button !== 0) return
    event.stopPropagation()
    event.preventDefault()
    const kind: TaskConnecting['kind'] = endpoint === 'source' ? 'reconnect-source' : 'reconnect-target'
    interaction.current = {
      type: 'task-connect', pointerId: event.pointerId, startClientX: event.clientX, startClientY: event.clientY,
      start: point, kind, from, to,
    }
    setTaskConnecting({ kind, from, to, x: point.x, y: point.y, valid: true })
  }

  const onDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDragOver(false)
    const type = event.dataTransfer.getData('application/x-ofm-node') as NodeType
    if (!type || !(type in NODE_KINDS)) return
    onAddNode(type, toWorld(event.clientX, event.clientY))
  }

  const marqueeStyle = marquee ? {
    left: Math.min(marquee.start.x, marquee.current.x), top: Math.min(marquee.start.y, marquee.current.y),
    width: Math.abs(marquee.current.x - marquee.start.x), height: Math.abs(marquee.current.y - marquee.start.y),
  } : undefined

  const hoveredIsNode = hovered.startsWith('node:')
  const hoveredIsTask = hovered.startsWith('task:')
  const hoveredId = hovered.slice(hovered.indexOf(':') + 1)
  const selectedTask = selectedTaskId ? taskById.get(selectedTaskId) : undefined
  const selectedTaskNodeIds = new Set(selectedTask?.nodeIds ?? [])

  const snapFlowPoint = (state: FlowConnecting): Point | null => {
    if (!state.hoverNodeId) return null
    const node = nodeById.get(state.hoverNodeId)
    if (!node) return null
    if (state.kind === 'new-forward' || state.kind === 'reconnect-target') return { x: portX(node, 'in'), y: inputPortY(node) }
    return { x: portX(node, 'out'), y: outputPortY(node, state.hoverSourcePort ?? 'out') }
  }
  const flowTempPath = (state: FlowConnecting): string | null => {
    const snapPoint = snapFlowPoint(state)
    const terminal = snapPoint ?? { x: state.x, y: state.y }
    if (state.kind === 'new-forward') {
      const source = state.sourceId ? nodeById.get(state.sourceId) : undefined
      if (!source) return null
      return bezierPath(portX(source, 'out'), outputPortY(source, state.sourcePort ?? 'out'), terminal.x, terminal.y)
    }
    if (state.kind === 'new-backward') {
      const target = state.targetId ? nodeById.get(state.targetId) : undefined
      if (!target) return null
      return bezierPath(terminal.x, terminal.y, portX(target, 'in'), inputPortY(target))
    }
    if (!state.origin) return null
    if (state.kind === 'reconnect-source') {
      const target = nodeById.get(state.origin.target)
      if (!target) return null
      return bezierPath(terminal.x, terminal.y, portX(target, 'in'), inputPortY(target))
    }
    const source = nodeById.get(state.origin.source)
    if (!source) return null
    return bezierPath(portX(source, 'out'), outputPortY(source, state.origin.sourcePort), terminal.x, terminal.y)
  }

  const snapTaskPoint = (state: TaskConnecting): Point | null => {
    if (!state.hoverTaskId) return null
    const task = taskById.get(state.hoverTaskId)
    if (!task) return null
    if (state.kind === 'new-forward' || state.kind === 'reconnect-target') return taskPortPoint(task, 'in')
    return taskPortPoint(task, 'out')
  }
  const taskTempPath = (state: TaskConnecting): string | null => {
    const terminal = snapTaskPoint(state) ?? { x: state.x, y: state.y }
    if (state.kind === 'new-forward') {
      const task = state.sourceTaskId ? taskById.get(state.sourceTaskId) : undefined
      if (!task) return null
      const point = taskPortPoint(task, 'out')
      return bezierPath(point.x, point.y, terminal.x, terminal.y)
    }
    if (state.kind === 'new-backward') {
      const task = state.targetTaskId ? taskById.get(state.targetTaskId) : undefined
      if (!task) return null
      const point = taskPortPoint(task, 'in')
      return bezierPath(terminal.x, terminal.y, point.x, point.y)
    }
    if (!state.from || !state.to) return null
    if (state.kind === 'reconnect-source') {
      const target = taskById.get(state.to)
      if (!target) return null
      const point = taskPortPoint(target, 'in')
      return bezierPath(terminal.x, terminal.y, point.x, point.y)
    }
    const source = taskById.get(state.from)
    if (!source) return null
    const point = taskPortPoint(source, 'out')
    return bezierPath(point.x, point.y, terminal.x, terminal.y)
  }

  const flowConnectClass = connecting ? ' is-connecting' : ''
  const taskConnectClass = taskConnecting ? ' is-connecting-task' : ''
  const connectDirection = connecting
    ? (connecting.kind === 'new-forward' || connecting.kind === 'reconnect-target' ? 'forward' : 'backward')
    : undefined
  const taskConnectDirection = taskConnecting
    ? (taskConnecting.kind === 'new-forward' || taskConnecting.kind === 'reconnect-target' ? 'forward' : 'backward')
    : undefined

  const hasVisibleContent = (showPlan && tasks.length > 0) || (showFlow && displayNodes.length > 0)

  return <div
    ref={container}
    className={`wf-canvas${dragOver ? ' is-dragover' : ''}${flowConnectClass}${taskConnectClass}`}
    data-testid="wf-canvas"
    data-connect-dir={connectDirection}
    data-task-connect-dir={taskConnectDirection}
    onPointerDown={onBackgroundPointerDown}
    onPointerUp={onBackgroundPointerUp}
    onDoubleClick={event => {
      if ((event.target as HTMLElement).closest('[data-node-card],[data-task-card],[data-edge-hit],[data-task-edge-hit]')) return
      setPaletteMenu(toWorld(event.clientX, event.clientY))
    }}
    onDragOver={event => { if (Array.from(event.dataTransfer.types).includes('application/x-ofm-node')) { event.preventDefault(); setDragOver(true) } }}
    onDragLeave={() => setDragOver(false)}
    onDrop={onDrop}
  >
    <div className="wf-grid" style={{ backgroundPosition: `${viewport.x % (24 * viewport.zoom)}px ${viewport.y % (24 * viewport.zoom)}px`, backgroundSize: `${24 * viewport.zoom}px ${24 * viewport.zoom}px` }} />
    <div className="wf-world" style={{ transform: `translate(${viewport.x}px, ${viewport.y}px) scale(${viewport.zoom})` }}>
      {showFlow && (graph.groups ?? []).map(group => <div key={group.id} className={`wf-group wf-tone-${group.color ?? 'slate'}`} style={{ left: group.x, top: group.y + flowOffset, width: group.width, height: group.height }}>
        <span className="wf-group-label">{group.label || L('分组', 'Group')}</span>
      </div>)}
      <svg className="wf-edges" aria-hidden="true">
        <defs>
          <marker id="wf-arrow" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" /></marker>
          <marker id="wf-arrow-active" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" /></marker>
        </defs>

        {taskLinks.map(link => {
          const task = taskById.get(link.taskId), node = nodeById.get(link.nodeId)
          if (!task?.position || !node) return null
          const active = hoveredIsTask && hoveredId === task.id
            || selectedTaskId === task.id
            || (hoveredIsNode && hoveredId === node.id)
            || (selectedNodeIds.has(node.id) && Boolean(selectedTask))
            || selectedTaskNodeIds.has(node.id)
          const sx = task.position.x + TASK_CARD_WIDTH / 2
          const sy = task.position.y + TASK_CARD_HEIGHT
          const tx = node.position.x + NODE_WIDTH / 2
          const ty = node.position.y - 4
          const midY = sy + Math.max(24, (ty - sy) * 0.42)
          const d = `M ${sx} ${sy} C ${sx} ${midY}, ${tx} ${midY}, ${tx} ${ty}`
          return <path key={`${link.taskId}:${link.nodeId}`} d={d} className={`wf-task-link${active ? ' is-active' : ''}`} />
        })}

        {showPlan && dependencies.map(dep => {
          const source = taskById.get(dep.from), target = taskById.get(dep.to)
          if (!source?.position || !target?.position) return null
          const d = taskDependencyPath(source.position, target.position)
          const selected = selectedDependency?.from === dep.from && selectedDependency?.to === dep.to
          const active = selected || (hoveredIsTask && (hoveredId === dep.from || hoveredId === dep.to))
            || selectedTaskId === dep.from || selectedTaskId === dep.to
          const sp = taskPortPoint(source, 'out'), tp = taskPortPoint(target, 'in')
          const reconnecting = taskConnecting?.kind !== undefined && taskConnecting.kind.startsWith('reconnect')
            && taskConnecting.from === dep.from && taskConnecting.to === dep.to
          return <g key={`${dep.from}:${dep.to}`} className={`wf-task-edge-group${selected ? ' is-selected' : ''}${active ? ' is-active' : ''}${reconnecting ? ' is-reconnecting' : ''}`}>
            <path d={d} className="wf-task-edge" markerEnd="url(#wf-arrow)" />
            <path d={d} className="wf-task-edge-hit" data-task-edge-hit={`${dep.from}:${dep.to}`} onPointerDown={event => {
              if (event.button !== 0) return
              event.stopPropagation()
              onSelectDependency({ from: dep.from, to: dep.to })
              onSelectTask(null)
              onSelectNodes([], null)
            }} />
            <circle cx={sp.x} cy={sp.y} r={3.5} className="wf-dep-handle" />
            <circle cx={sp.x} cy={sp.y} r={10} className="wf-dep-handle-hit" data-dep-from={dep.from} data-dep-to={dep.to} data-dep-endpoint="source"
              onPointerDown={event => onDepEndpointPointerDown(event, dep.from, dep.to, 'source', sp)} />
            <circle cx={tp.x} cy={tp.y} r={3.5} className="wf-dep-handle" />
            <circle cx={tp.x} cy={tp.y} r={10} className="wf-dep-handle-hit" data-dep-from={dep.from} data-dep-to={dep.to} data-dep-endpoint="target"
              onPointerDown={event => onDepEndpointPointerDown(event, dep.from, dep.to, 'target', tp)} />
          </g>
        })}

        {showFlow && graph.edges.map(edge => {
          const path = flowEdgePath(edge, nodeById)
          if (!path) return null
          const selected = selectedEdgeId === edge.id
          const sourceNode = nodeById.get(edge.source)
          const targetNode = nodeById.get(edge.target)
          const sourceStatus = run?.nodes[edge.source]?.status
          const active = sourceStatus === 'succeeded' || sourceStatus === 'running'
          const sx = sourceNode ? portX(sourceNode, 'out') : 0
          const sy = sourceNode ? outputPortY(sourceNode, edge.sourcePort) : 0
          const tx = targetNode ? portX(targetNode, 'in') : 0
          const ty = targetNode ? inputPortY(targetNode) : 0
          const mid = sourceNode && targetNode ? { x: (sx + tx) / 2, y: (sy + ty) / 2 } : null
          const reconnecting = connecting?.edgeId === edge.id && connecting.kind.startsWith('reconnect')
          return <g key={edge.id} className={`wf-edge${selected ? ' is-selected' : ''}${active ? ' is-active' : ''}${reconnecting ? ' is-reconnecting' : ''}`}>
            <path d={path} className="wf-edge-line" markerEnd={active ? 'url(#wf-arrow-active)' : 'url(#wf-arrow)'} />
            <path d={path} className="wf-edge-hit" data-edge-hit={edge.id} onPointerDown={event => {
              if (event.button !== 0) return
              event.stopPropagation()
              onSelectNodes([], edge.id)
              onSelectTask(null)
              onSelectDependency(null)
            }} />
            {edge.label && mid && <text x={mid.x} y={mid.y - 9} textAnchor="middle" className="wf-edge-label">{edge.label}</text>}
            <circle cx={sx} cy={sy} r={4} className="wf-edge-handle" />
            <circle cx={sx} cy={sy} r={11} className="wf-edge-handle-hit" data-edge-id={edge.id} data-edge-endpoint="source"
              onPointerDown={event => onEdgeEndpointPointerDown(event, edge, 'source', { x: sx, y: sy })} />
            <circle cx={tx} cy={ty} r={4} className="wf-edge-handle" />
            <circle cx={tx} cy={ty} r={11} className="wf-edge-handle-hit" data-edge-id={edge.id} data-edge-endpoint="target"
              onPointerDown={event => onEdgeEndpointPointerDown(event, edge, 'target', { x: tx, y: ty })} />
          </g>
        })}

        {connecting && (() => {
          const d = flowTempPath(connecting)
          return d ? <path className={`wf-edge-temp${connecting.valid ? ' is-valid' : ''}${connecting.hoverNodeId && !connecting.valid ? ' is-invalid' : ''}`} d={d} /> : null
        })()}
        {taskConnecting && (() => {
          const d = taskTempPath(taskConnecting)
          return d ? <path className={`wf-edge-temp wf-task-edge-temp${taskConnecting.valid ? ' is-valid' : ''}${taskConnecting.hoverTaskId && !taskConnecting.valid ? ' is-invalid' : ''}`} d={d} /> : null
        })()}
      </svg>

      {showPlan && tasks.map(task => <TaskCanvasCard
        key={task.id}
        task={task}
        run={run}
        nodes={graph.nodes}
        defaultModel={defaultModel}
        now={now}
        selected={selectedTaskId === task.id}
        connecting={taskConnecting}
        onPointerDown={event => onTaskPointerDown(event, task)}
        onPortPointerDown={(event, direction) => onTaskPortPointerDown(event, task, direction)}
        onPointerEnter={() => setHovered(`task:${task.id}`)}
        onPointerLeave={() => setHovered(current => current === `task:${task.id}` ? '' : current)}
        onDelete={onDeleteTask ? () => onDeleteTask(task.id) : undefined}
        onKeyboardSelect={() => selectTaskByKeyboard(task.id)}
        onKeyboardNudge={(dx, dy) => nudgeTaskByKeyboard(task.id, dx, dy)}
      />)}

      {showFlow && displayNodes.map(node => <NodeCard
        key={node.id}
        node={node}
        defaultModel={defaultModel}
        selected={selectedNodeIds.has(node.id)}
        status={run?.nodes[node.id]}
        now={now}
        connecting={connecting}
        onPointerDown={event => onNodePointerDown(event, node)}
        onPortPointerDown={(event, direction, sourcePort) => onFlowPortPointerDown(event, node, direction, sourcePort)}
        onPointerEnter={() => setHovered(`node:${node.id}`)}
        onPointerLeave={() => setHovered(current => current === `node:${node.id}` ? '' : current)}
        onKeyboardSelect={additive => selectNodeByKeyboard(node.id, additive)}
        onKeyboardNudge={(dx, dy) => nudgeNodeByKeyboard(node.id, dx, dy)}
      />)}
      {marquee && <div className="wf-marquee" style={marqueeStyle} />}
    </div>
    {paletteMenu && (() => {
      const width = container.current?.clientWidth ?? 0
      const height = container.current?.clientHeight ?? 0
      const left = clamp(paletteMenu.x * viewport.zoom + viewport.x, 8, Math.max(8, width - 294))
      const top = clamp(paletteMenu.y * viewport.zoom + viewport.y, 8, Math.max(8, height - 286))
      return <QuickPalette style={{ left, top }} onClose={() => setPaletteMenu(null)} onAddTask={() => { onAddTask(paletteMenu); setPaletteMenu(null) }} onPick={type => {
        onAddNode(type, paletteMenu)
        setPaletteMenu(null)
      }} />
    })()}
    <div className="wf-canvas-chrome wf-zoom-badge">{Math.round(viewport.zoom * 100)}%</div>
    {!hasVisibleContent && <button type="button" className="wf-empty-canvas" onClick={() => layer === 'plan' ? onAddTask() : onOpenPalette()}>
      <WfIcon name="plus" size={20} /><strong>{layer === 'plan' ? L('添加第一个任务', 'Add your first task') : L('添加第一个节点', 'Add your first node')}</strong>
      <span>{L('点击或按 N 打开添加面板', 'Click or press N to open the palette')}</span>
    </button>}
  </div>
}

function TaskCanvasCard({ task, run, nodes, defaultModel, now, selected, connecting, onPointerDown, onPortPointerDown, onPointerEnter, onPointerLeave, onDelete, onKeyboardSelect, onKeyboardNudge }: {
  task: WorkflowTask
  run?: WorkflowRun | null
  nodes: WorkflowNode[]
  defaultModel: string
  now: number
  selected: boolean
  connecting: TaskConnecting | null
  onPointerDown(event: ReactPointerEvent<HTMLDivElement>): void
  onPortPointerDown(event: ReactPointerEvent<HTMLButtonElement>, direction: 'in' | 'out'): void
  onPointerEnter(): void
  onPointerLeave(): void
  onDelete?(): void
  onKeyboardSelect(): void
  onKeyboardNudge(dx: number, dy: number): void
}) {
  const live = collectTaskLive(task, run, nodes, defaultModel, now)
  const difficulty = task.difficulty === 'easy' ? 'easy' : task.difficulty === 'hard' ? 'hard' : task.difficulty === 'expert' ? 'expert' : 'medium'
  const tools = toolChips(live.tools, 2)
  const inbound = connecting && (connecting.kind === 'new-forward' || connecting.kind === 'reconnect-target')
  const outbound = connecting && (connecting.kind === 'new-backward' || connecting.kind === 'reconnect-source')
  const inboundInvalid = inbound && ((connecting.kind === 'new-forward' && connecting.sourceTaskId === task.id) || (connecting.kind === 'reconnect-target' && connecting.from === task.id))
  const outboundInvalid = outbound && ((connecting.kind === 'new-backward' && connecting.targetTaskId === task.id) || (connecting.kind === 'reconnect-source' && connecting.to === task.id))
  const hotIn = connecting?.hoverTaskId === task.id && inbound
  const hotOut = connecting?.hoverTaskId === task.id && outbound
  const statusIconName = task.status === 'done' ? 'check' : task.status === 'pending_acceptance' ? 'userCheck' : task.status === 'blocked' ? 'alert' : task.status === 'in_progress' ? 'loader' : 'clock'
  return <div
    role="group"
    tabIndex={0}
    aria-label={`${task.title || task.id}${selected ? `, ${L('已选择', 'selected')}` : ''}`}
    className={`wf-task-card wf-canvas-task wf-diff-${difficulty}${selected ? ' is-selected' : ''}${live.live ? ' is-live' : ''}${live.status === 'failed' ? ' has-run-error' : ''}`}
    style={{ left: task.position?.x ?? 0, top: task.position?.y ?? 0, width: TASK_CARD_WIDTH, height: TASK_CARD_HEIGHT }}
    data-task-card={task.id}
    data-task-id={task.id}
    onPointerDown={onPointerDown}
    onPointerEnter={onPointerEnter}
    onPointerLeave={onPointerLeave}
    onKeyDown={event => {
      if (event.target !== event.currentTarget) return
      if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); event.stopPropagation(); onKeyboardSelect(); return }
      const step = event.shiftKey ? 20 : 4
      const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0
      const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0
      if (dx !== 0 || dy !== 0) { event.preventDefault(); onKeyboardNudge(dx, dy) }
    }}
  >
    <button type="button" className={`wf-task-port wf-task-port-in${inbound ? ' is-compatible' : ''}${inboundInvalid ? ' is-incompatible' : ''}${hotIn ? (connecting?.valid ? ' is-drop-ok' : ' is-drop-bad') : ''}`}
      data-task-port="in" data-task-id={task.id} aria-label={L('依赖输入端口', 'Dependency input')} tabIndex={-1}
      onPointerDown={event => onPortPointerDown(event, 'in')} />
    <button type="button" className={`wf-task-port wf-task-port-out${outbound ? ' is-compatible' : ''}${outboundInvalid ? ' is-incompatible' : ''}${hotOut ? (connecting?.valid ? ' is-drop-ok' : ' is-drop-bad') : ''}`}
      data-task-port="out" data-task-id={task.id} aria-label={L('依赖输出端口', 'Dependency output')} tabIndex={-1}
      onPointerDown={event => onPortPointerDown(event, 'out')} />

    <div className="wf-card-head">
      <span className={`wf-task-status-dot is-${task.status}`} title={TASK_STATUS_LABEL[task.status]}><WfIcon name={statusIconName} size={11} className={task.status === 'in_progress' ? 'wf-spin' : undefined} /></span>
      <span className={`wf-task-status-label is-${task.status}`}>{TASK_STATUS_LABEL[task.status]}</span>
      {live.live && <span className="wf-live-pill"><i />{L('运行中', 'Running')}</span>}
      {live.status === 'failed' && <span className="wf-live-pill is-error">{L('失败', 'Failed')}</span>}
      <span className="wf-card-spacer" />
      <code className="wf-card-id">{task.id}</code>
      <span className={`wf-difficulty-pill is-${difficulty}`}><i />{TASK_DIFFICULTY_LABEL[task.difficulty] ?? task.difficulty}</span>
      {onDelete && <button type="button" className="wf-card-more" title={L('删除任务', 'Delete task')} aria-label={L('删除任务', 'Delete task')}
        onPointerDown={event => event.stopPropagation()} onClick={event => { event.stopPropagation(); onDelete() }}><WfIcon name="trash" size={12} /></button>}
    </div>

    <strong className="wf-task-card-title">{task.title}</strong>

    {live.hasRun ? <>
      <div className="wf-live-meta">
        {live.model && <span title={live.model}><WfIcon name="cpu" size={11} />{shortModel(live.model)}</span>}
        {live.elapsed && <span><WfIcon name="clock" size={11} />{live.elapsed}</span>}
        {live.tokens != null && <span><WfIcon name="activity" size={11} />{formatTokens(live.tokens)}</span>}
      </div>
      <div className={`wf-live-activity${live.live ? ' is-running' : ''}`}>
        {live.live ? <span className="wf-pulse" /> : <span className={`wf-live-dot is-${live.status}`} />}
        <span>{live.activity || live.statusLabel || L('等待运行', 'Waiting')}</span>
      </div>
      {tools.length > 0 ? <div className="wf-tool-row">{tools.map(tool => <span key={tool.name} className={`wf-tool-chip is-${tool.status}`} title={tool.hint}>
        <i />{tool.name}{tool.count > 1 ? <b>{tool.count}</b> : null}
      </span>)}</div> : <div className="wf-task-card-meta">
        {(task.nodeIds?.length ?? 0) > 0 && <span><WfIcon name="workflow" size={11} />{task.nodeIds!.length}</span>}
        {(task.dependsOn?.length ?? 0) > 0 && <span><WfIcon name="branch" size={11} />{task.dependsOn!.length}</span>}
        {task.estimateMinutes && <span><WfIcon name="clock" size={11} />{task.estimateMinutes}m</span>}
      </div>}
    </> : <>
      <p className="wf-task-card-sub">{task.description || task.acceptance || L('手动添加的任务', 'Manual task')}</p>
      <div className="wf-task-card-meta">
        {(task.dependsOn?.length ?? 0) > 0 && <span><WfIcon name="branch" size={11} />{task.dependsOn!.length} {L('前置', 'deps')}</span>}
        {(task.nodeIds?.length ?? 0) > 0 && <span><WfIcon name="workflow" size={11} />{task.nodeIds!.length} {L('节点', 'nodes')}</span>}
        {task.estimateMinutes && <span><WfIcon name="clock" size={11} />{task.estimateMinutes}m</span>}
        {task.acceptance && <span><WfIcon name="check" size={11} />{L('验收', 'Accept')}</span>}
      </div>
    </>}
    <span className={`wf-card-edge is-${live.hasRun ? live.status : task.status}`} aria-hidden="true" />
  </div>
}

function NodeCard({ node, defaultModel, selected, status, now, connecting, onPointerDown, onPortPointerDown, onPointerEnter, onPointerLeave, onKeyboardSelect, onKeyboardNudge }: {
  node: WorkflowNode
  defaultModel: string
  selected: boolean
  status?: NodeRun
  now: number
  connecting: FlowConnecting | null
  onPointerDown(event: ReactPointerEvent<HTMLDivElement>): void
  onPortPointerDown(event: ReactPointerEvent<HTMLButtonElement>, direction: 'in' | 'out', sourcePort?: string): void
  onPointerEnter(): void
  onPointerLeave(): void
  onKeyboardSelect(additive: boolean): void
  onKeyboardNudge(dx: number, dy: number): void
}) {
  const kind = NODE_KINDS[node.type]
  const outputs = nodePorts(node).outputs
  const state = status?.status ?? 'idle'
  const duration = nodeRunElapsed(status, now)
  const tokens = usageTotal(status?.usage)
  const model = status?.model || String(node.config?.model ?? '') || defaultModel || ''
  const summary = summarizeNode(node, defaultModel) || kind.description
  const summaryHasModel = Boolean(model && (summary.includes(model) || summary.includes(shortModel(model))))
  const activity = status?.activity ? activityText(status.activity, status.status) : ''
  const tools = toolChips(status?.tools, 2)
  const showLive = Boolean(status && state !== 'pending' && state !== 'skipped' && (model || duration || tokens != null || activity || tools.length > 0))
  const inbound = connecting && (connecting.kind === 'new-forward' || connecting.kind === 'reconnect-target')
  const outbound = connecting && (connecting.kind === 'new-backward' || connecting.kind === 'reconnect-source')
  const inboundInvalid = inbound && ((connecting.kind === 'new-forward' && connecting.sourceId === node.id) || (connecting.kind === 'reconnect-target' && connecting.origin?.source === node.id))
  const outboundInvalid = outbound && ((connecting.kind === 'new-backward' && connecting.targetId === node.id) || (connecting.kind === 'reconnect-source' && connecting.origin?.target === node.id))
  const hotIn = connecting?.hoverNodeId === node.id && connecting?.hoverPort === 'in'
  return <div
    role="group"
    tabIndex={0}
    aria-label={`${node.name || kind.label}${selected ? `, ${L('已选择', 'selected')}` : ''}`}
    className={`wf-node wf-tone-${kind.tone}${selected ? ' is-selected' : ''} wf-state-${state}${connecting?.hoverNodeId === node.id ? ' is-drop-target' : ''}`}
    style={{ left: node.position.x, top: node.position.y, width: NODE_WIDTH }}
    data-node-card={node.id}
    data-node-id={node.id}
    data-node-type={node.type}
    data-first-output={outputs[0] ?? 'out'}
    onPointerDown={onPointerDown}
    onPointerEnter={onPointerEnter}
    onPointerLeave={onPointerLeave}
    onKeyDown={event => {
      if (event.target !== event.currentTarget) return
      if (event.key === 'Enter' || event.key === ' ') {
        event.preventDefault(); event.stopPropagation()
        onKeyboardSelect(event.shiftKey || event.ctrlKey || event.metaKey)
        return
      }
      const step = event.shiftKey ? 20 : 4
      const dx = event.key === 'ArrowLeft' ? -step : event.key === 'ArrowRight' ? step : 0
      const dy = event.key === 'ArrowUp' ? -step : event.key === 'ArrowDown' ? step : 0
      if (dx !== 0 || dy !== 0) { event.preventDefault(); onKeyboardNudge(dx, dy) }
    }}
  >
    {node.type !== 'trigger' && <button type="button"
      className={`wf-port wf-port-in${inbound ? ' is-compatible' : ''}${inboundInvalid ? ' is-incompatible' : ''}${hotIn ? (connecting?.valid ? ' is-drop-ok' : ' is-drop-bad') : ''}`}
      data-port="in" data-node-id={node.id} aria-label={L('输入端口', 'Input port')} tabIndex={-1}
      onPointerDown={event => onPortPointerDown(event, 'in')} />}
    <div className="wf-node-head">
      <span className={`wf-node-icon wf-tone-${kind.tone}`}><WfIcon name={kind.icon} size={16} /></span>
      <div className="wf-node-title"><span className="wf-node-kind">{kind.label}</span><strong>{node.name}</strong></div>
      <span className="wf-node-dot" aria-hidden="true" />
    </div>
    <div className="wf-node-body">
      <div className="wf-node-summary">{summary}</div>
      {showLive && <div className="wf-node-live">
        <div className="wf-live-meta">
          {model && !summaryHasModel && <span title={model}><WfIcon name="cpu" size={11} />{shortModel(model)}</span>}
          {duration && <span><WfIcon name="clock" size={11} />{duration}</span>}
          {tokens != null && <span><WfIcon name="activity" size={11} />{formatTokens(tokens)}</span>}
        </div>
        {state !== 'idle' && <div className={`wf-live-activity${state === 'running' || state === 'waiting' ? ' is-running' : ''}`}>
          {state === 'running' || state === 'waiting' ? <span className="wf-pulse" /> : <span className={`wf-live-dot is-${state}`} />}
          <span>{activity || (state === 'succeeded' ? L('已完成', 'Done') : state === 'failed' ? L('失败', 'Failed') : state === 'waiting' ? L('等待确认', 'Waiting') : L('运行中', 'Running'))}</span>
        </div>}
        {tools.length > 0 && <div className="wf-tool-row">{tools.map(tool => <span key={tool.name} className={`wf-tool-chip is-${tool.status}`} title={tool.hint}>
          <i />{tool.name}{tool.count > 1 ? <b>{tool.count}</b> : null}
        </span>)}</div>}
      </div>}
      {state === 'running' && status?.stream && !activity && <div className="wf-node-stream">{status.stream.slice(-110)}</div>}
      {state === 'failed' && (status?.errorMessage || status?.error) && <div className="wf-node-error">{status.errorMessage || status.error}</div>}
    </div>
    {outputs.length > 0 && <div className="wf-node-outputs">
      {outputs.map((port, index) => {
        const hotOut = connecting?.hoverNodeId === node.id && connecting?.hoverPort === 'out' && connecting?.hoverSourcePort === port
        return <div key={port} className="wf-output-row" style={{ top: PORT_Y + index * PORT_STEP - 12 }}>
          {outputs.length > 1 && <span className="wf-output-label">{portLabel(port)}</span>}
          <button type="button"
            className={`wf-port wf-port-out${outbound ? ' is-compatible' : ''}${outboundInvalid ? ' is-incompatible' : ''}${hotOut ? (connecting?.valid ? ' is-drop-ok' : ' is-drop-bad') : ''}`}
            data-port="out" data-node-id={node.id} data-source-port={port} aria-label={`${L('输出端口', 'Output port')} ${port}`} tabIndex={-1}
            onPointerDown={event => onPortPointerDown(event, 'out', port)} />
        </div>
      })}
    </div>}
  </div>
}

function QuickPalette({ style, onClose, onPick, onAddTask }: { style: CSSProperties; onClose(): void; onPick(type: NodeType): void; onAddTask(): void }) {
  const groups = [
    ['trigger', 'prompt', 'llm', 'agent'] as NodeType[],
    ['knowledge', 'memory', 'tool', 'condition'] as NodeType[],
    ['loop', 'approval', 'code', 'output'] as NodeType[],
  ]
  return <div className="wf-quick-palette" style={style} onPointerDown={event => event.stopPropagation()}>
    <div className="wf-quick-head"><strong>{L('添加到画布', 'Add to canvas')}</strong><button type="button" onClick={onClose} aria-label={L('关闭', 'Close')}><WfIcon name="x" size={13} /></button></div>
    <button type="button" className="wf-quick-task" onClick={onAddTask}><WfIcon name="tree" size={14} /><span>{L('新建任务', 'New task')}</span><kbd>+</kbd></button>
    {groups.map((row, index) => <div className="wf-quick-grid" key={index}>{row.map(type => <button type="button" key={type} onClick={() => onPick(type)}>
      <WfIcon name={NODE_KINDS[type].icon} size={14} /><span>{NODE_KINDS[type].label}</span>
    </button>)}</div>)}
  </div>
}
