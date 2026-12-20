import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { management } from '../management'
import { readEventStream } from '../local-hub/events'
import { wfApi, workflowError } from './api'
import { WorkflowCanvas } from './canvas'
import { L, NODE_KINDS, NODE_WIDTH, autoLayoutGraph, defaultConfig, nextEdgeId, nextNodeId, nodePorts } from './catalog'
import { AiDialog, HistoryDialog, RunInputDialog, TextToMarkdownDialog, ValidationDialog } from './dialogs'
import { DocumentPanel } from './document-panel'
import { WfIcon } from './icons'
import { WorkflowInspector } from './inspector'
import { WorkflowLeftRail } from './left-rail'
import { WorkflowModelDialog } from './model-dialog'
import { createWorkflowLoader, flushBeforeChange, workflowDrafts } from './persistence.mjs'
import { RunDock } from './run-dock'
import { TaskWorkspace } from './task-workspace'
import { TASK_CARD_HEIGHT, TASK_CARD_WIDTH, flowBandOffset, layoutTasksCompact, nextTaskId } from './task-utils'
import type {
  NodeType, Point, ToolInfo, ValidationResult, Workflow, WorkflowEdge, WorkflowGraph, WorkflowModel,
  WorkflowNode, WorkflowRun, WorkflowSettings, WorkflowSummary, WorkflowTask, WorkflowTemplate, WorkflowVariable, WorkflowViewport,
} from './types'
import './workflows.css'

const BLANK_GRAPH: WorkflowGraph = {
  nodes: [
    { id: 'n-start', type: 'trigger', name: L('开始', 'Start'), position: { x: 80, y: 110 }, config: { inputs: [{ key: 'prompt', label: L('提示词', 'Prompt'), type: 'text', required: true, default: '' }] } },
    { id: 'n-output', type: 'output', name: L('输出', 'Output'), position: { x: 460, y: 110 }, config: { value: '{{ input }}' } },
  ],
  edges: [{ id: 'e1', source: 'n-start', sourcePort: 'out', target: 'n-output', targetPort: 'in' }],
  variables: [], settings: { timeoutMs: 30 * 60 * 1000, maxConcurrency: 4, errorPolicy: 'fail' },
  document: '', tasks: [],
}
const DEFAULT_VIEWPORT: WorkflowViewport = { x: 40, y: 32, zoom: 0.92 }
const EMPTY_VALIDATION: ValidationResult = { ok: true, errors: [], warnings: [] }
const clone = <T,>(value: T): T => JSON.parse(JSON.stringify(value))
const NARROW_LAYOUT_QUERY = '(max-width: 680px)'
const isNarrowLayout = () => typeof window !== 'undefined'
  && typeof window.matchMedia === 'function' && window.matchMedia(NARROW_LAYOUT_QUERY).matches
const IS_MAC = typeof navigator !== 'undefined' && /Macintosh|Mac OS/i.test(navigator.userAgent)
const MOD_LABEL = IS_MAC ? '⌘' : 'Ctrl'
const RUN_SHORTCUT = IS_MAC ? '⌘↵' : 'Ctrl+↵'
const REDO_SHORTCUT = IS_MAC ? '⇧⌘Z' : 'Ctrl+Y'
const sessionDraftKey = (id: string) => `ofm-workflow-draft:${id}`
const rememberSessionDraft = (id: string, draft: unknown) => {
  try { window.sessionStorage?.setItem(sessionDraftKey(id), JSON.stringify(draft)) } catch { /* Storage is optional. */ }
}
const readSessionDraft = (id: string): { workflow: Workflow; viewport: WorkflowViewport; conflict?: boolean; baseRevision?: number } | null => {
  try {
    const value = JSON.parse(window.sessionStorage?.getItem(sessionDraftKey(id)) ?? 'null')
    return value?.workflow?.id === id && value.workflow.graph && value.viewport ? value : null
  } catch { return null }
}
const clearSessionDraft = (id: string) => {
  try { window.sessionStorage?.removeItem(sessionDraftKey(id)) } catch { /* Storage is optional. */ }
}

interface WorkspaceRow { id: string; name: string; branch: string; dirty?: boolean }

function summaryOf(workflow: Workflow, lastRun: WorkflowSummary['lastRun'] = null): WorkflowSummary {
  const tasks = workflow.graph.tasks ?? []
  return {
    id: workflow.id, name: workflow.name, description: workflow.description, revision: workflow.revision,
    nodeCount: workflow.graph.nodes.length, edgeCount: workflow.graph.edges.length,
    taskCount: tasks.length,
    taskDone: tasks.filter(task => task.status === 'done').length,
    taskPendingAcceptance: tasks.filter(task => task.status === 'pending_acceptance').length,
    createdAt: workflow.createdAt, updatedAt: workflow.updatedAt, lastRun,
  }
}

function resolveTaskPositions(tasks: WorkflowTask[]): WorkflowTask[] {
  const laid = layoutTasksCompact(tasks)
  const saved = new Map(tasks.map(task => [task.id, task.position]))
  return laid.map(row => {
    const position = saved.get(row.id)
    return position ? { ...row, position: { ...position } } : row
  })
}

function canvasBounds(graph: WorkflowGraph, layer: 'all' | 'plan' | 'flow') {
  const tasks = resolveTaskPositions(graph.tasks ?? [])
  const offset = flowBandOffset(graph.tasks ?? [])
  const xs: number[] = [], ys: number[] = []
  if (layer !== 'flow') {
    for (const task of tasks) {
      if (!task.position) continue
      xs.push(task.position.x, task.position.x + TASK_CARD_WIDTH)
      ys.push(task.position.y, task.position.y + TASK_CARD_HEIGHT)
    }
  }
  if (layer !== 'plan') {
    for (const node of graph.nodes) {
      xs.push(node.position.x, node.position.x + NODE_WIDTH)
      ys.push(node.position.y + offset, node.position.y + offset + 132)
    }
  }
  if (xs.length === 0) return null
  return { minX: Math.min(...xs), maxX: Math.max(...xs), minY: Math.min(...ys), maxY: Math.max(...ys) }
}

function fitViewport(bounds: { minX: number; maxX: number; minY: number; maxY: number }, canvas: DOMRect): WorkflowViewport {
  const width = Math.max(320, bounds.maxX - bounds.minX)
  const height = Math.max(220, bounds.maxY - bounds.minY)
  const zoom = Math.min(1.05, Math.max(0.28, Math.min((canvas.width - 120) / width, (canvas.height - 170) / height)))
  return {
    x: (canvas.width - width * zoom) / 2 - bounds.minX * zoom,
    y: (canvas.height - height * zoom) / 2 - bounds.minY * zoom - 12,
    zoom,
  }
}

export default function Workflows() {
  const [library, setLibrary] = useState<{ workflows: WorkflowSummary[]; templates: WorkflowTemplate[] }>({ workflows: [], templates: [] })
  const [loading, setLoading] = useState(true)
  const [loadError, setLoadError] = useState('')
  const [workflow, setWorkflow] = useState<Workflow | null>(null)
  const [viewport, setViewport] = useState<WorkflowViewport>(DEFAULT_VIEWPORT)
  const [selectedNodes, setSelectedNodes] = useState<string[]>([])
  const [selectedEdgeId, setSelectedEdgeId] = useState<string | null>(null)
  const [selectedTaskId, setSelectedTaskId] = useState('')
  const [selectedDependency, setSelectedDependency] = useState<{ from: string; to: string } | null>(null)
  const [layer, setLayer] = useState<'all' | 'plan' | 'flow'>('all')
  const [panel, setPanel] = useState<'board' | 'document' | null>(null)
  const [taskView, setTaskView] = useState<'dependency' | 'board'>('board')
  const [railTab, setRailTab] = useState<'workflows' | 'nodes'>('workflows')
  const [inspectorOpen, setInspectorOpen] = useState(false)
  const [railOpen, setRailOpen] = useState(() => !isNarrowLayout())
  const [models, setModels] = useState<WorkflowModel[]>([])
  const [tools, setTools] = useState<ToolInfo[]>([])
  const [workspaces, setWorkspaces] = useState<WorkspaceRow[]>([])
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState('')
  const [saveConflict, setSaveConflict] = useState(false)
  const [validation, setValidation] = useState<ValidationResult>(EMPTY_VALIDATION)
  const [run, setRun] = useState<WorkflowRun | null>(null)
  const [runs, setRuns] = useState<WorkflowRun[]>([])
  const [dockOpen, setDockOpen] = useState(false)
  const [runInputOpen, setRunInputOpen] = useState(false)
  const [historyOpen, setHistoryOpen] = useState(false)
  const [aiOpen, setAiOpen] = useState(false)
  const [aiDefaultMode, setAiDefaultMode] = useState<'create' | 'edit'>('edit')
  const [aiInitialDocument, setAiInitialDocument] = useState<string | undefined>()
  const [aiApplyError, setAiApplyError] = useState('')
  const [planModel, setPlanModelState] = useState(() => {
    try { return window.localStorage?.getItem('ofm-workflow-plan-model') ?? '' } catch { return '' }
  })
  const [modelDialogOpen, setModelDialogOpen] = useState(false)
  const [convertOpen, setConvertOpen] = useState(false)
  const [validationOpen, setValidationOpen] = useState(false)
  const [pending, setPending] = useState('')
  const [toast, setToast] = useState('')
  const [now, setNow] = useState(() => Date.now())
  const [workflowLoader] = useState(createWorkflowLoader)

  const mountedRef = useRef(true)
  const aiCreateRef = useRef(false)
  const retryRef = useRef(false)
  const railToggleRef = useRef<HTMLButtonElement>(null)
  const panelCloseRef = useRef<HTMLButtonElement>(null)
  const panelTriggerRef = useRef<HTMLElement | null>(null)
  const workflowRef = useRef<Workflow | null>(null)
  const viewportRef = useRef(viewport)
  const dirtyRef = useRef(false)
  const savingRef = useRef<Promise<boolean> | null>(null)
  const saveConflictRef = useRef(false)
  const saveErrorRef = useRef('')
  const changeCounter = useRef(0)
  const undoStack = useRef<WorkflowGraph[]>([])
  const redoStack = useRef<WorkflowGraph[]>([])
  const gestureRef = useRef(false)
  const sseRef = useRef<AbortController | null>(null)
  const pollRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const activeRunRef = useRef<string>('')
  const refreshTimer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const refreshPending = useRef(false)
  const loadingRef = useRef(true)
  const fitOnReady = useRef('')
  workflowRef.current = workflow
  viewportRef.current = viewport

  const notify = useCallback((message: string) => setToast(message), [])
  const closeRailIfNarrow = useCallback(() => {
    if (!isNarrowLayout()) return
    setRailOpen(false)
    requestAnimationFrame(() => railToggleRef.current?.focus())
  }, [])
  useEffect(() => {
    if (!railOpen || !isNarrowLayout()) return
    const frame = requestAnimationFrame(() => {
      document.querySelector<HTMLElement>('#wf-rail-panel button, #wf-rail-panel input')?.focus()
    })
    return () => cancelAnimationFrame(frame)
  }, [railOpen])
  useEffect(() => {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return
    const media = window.matchMedia(NARROW_LAYOUT_QUERY)
    const onChange = (event: MediaQueryListEvent) => setRailOpen(!event.matches)
    media.addEventListener?.('change', onChange)
    return () => media.removeEventListener?.('change', onChange)
  }, [])
  const setPlanModel = useCallback((value: string) => {
    setPlanModelState(value)
    try {
      if (value) window.localStorage?.setItem('ofm-workflow-plan-model', value)
      else window.localStorage?.removeItem('ofm-workflow-plan-model')
    } catch { /* Preference is best-effort when storage is unavailable. */ }
  }, [])
  useEffect(() => {
    if (!toast) return
    const timer = setTimeout(() => setToast(''), 2600)
    return () => clearTimeout(timer)
  }, [toast])
  useEffect(() => {
    setNow(Date.now())
    if (!run || !['queued', 'running', 'waiting'].includes(run.status)) return
    const timer = setInterval(() => { if (!document.hidden) setNow(Date.now()) }, 1000)
    return () => clearInterval(timer)
  }, [run?.id, run?.status])

  const updateSummary = useCallback((next: Pick<Workflow, 'id' | 'name' | 'description' | 'revision' | 'updatedAt' | 'graph'>) => {
    const tasks = next.graph.tasks ?? []
    setLibrary(prev => ({
      ...prev,
      workflows: prev.workflows.map(row => row.id === next.id ? {
        ...row, name: next.name, description: next.description, revision: next.revision,
        updatedAt: next.updatedAt, nodeCount: next.graph.nodes.length, edgeCount: next.graph.edges.length,
        taskCount: tasks.length, taskDone: tasks.filter(task => task.status === 'done').length,
        taskPendingAcceptance: tasks.filter(task => task.status === 'pending_acceptance').length,
      } : row),
    }))
  }, [])

  const snapshotDraft = useCallback(() => {
    const current = workflowRef.current
    if (!current) return null
    return { workflow: current, viewport: viewportRef.current }
  }, [])

  const persist = useCallback(async (): Promise<boolean> => {
    if (saveConflictRef.current) return false
    if (savingRef.current) {
      const current = workflowRef.current
      if (current && dirtyRef.current) workflowDrafts.remember(current.id, snapshotDraft())
      return savingRef.current
    }
    if (!workflowRef.current || !dirtyRef.current) return true
    const target = workflowRef.current
    let settle: (value: boolean) => void = () => {}
    const loop = new Promise<boolean>(resolve => { settle = resolve })
    savingRef.current = loop
    setSaving(true)
    workflowDrafts.beginSave(target.id, snapshotDraft(), loop)
    void (async () => {
      let ok = true
      try {
        while (dirtyRef.current && workflowRef.current) {
          const current = workflowRef.current
          const counter = changeCounter.current
          dirtyRef.current = false
          workflowDrafts.remember(current.id, snapshotDraft())
          const graph: WorkflowGraph = { ...current.graph, viewport: viewportRef.current }
          try {
            const result = await wfApi.save(current.id, current.revision, { name: current.name, description: current.description, graph })
            if (workflowRef.current?.id !== current.id) return
            const next = { ...workflowRef.current, revision: result.workflow.revision, updatedAt: result.workflow.updatedAt }
            workflowRef.current = next
            setWorkflow(prev => prev && prev.id === next.id ? { ...prev, revision: next.revision, updatedAt: next.updatedAt } : prev)
            updateSummary(next)
            setSaveError('')
            saveErrorRef.current = ''
            saveConflictRef.current = false
            setSaveConflict(false)
            clearSessionDraft(current.id)
            if (changeCounter.current === counter) { setDirty(false); dirtyRef.current = false }
            else { dirtyRef.current = true; setDirty(true) }
          } catch (reason) {
            dirtyRef.current = true; setDirty(true)
            const message = workflowError(reason)
            setSaveError(message)
            saveErrorRef.current = message
            const failure = reason as { code?: string; details?: { reason?: string } } | null
            const conflict = failure?.code === 'LH_BUSY' && failure?.details?.reason === 'REVISION_CONFLICT'
            saveConflictRef.current = conflict
            setSaveConflict(conflict)
            if (conflict) rememberSessionDraft(current.id, { ...snapshotDraft(), conflict: true, baseRevision: current.revision })
            ok = false
            break
          }
        }
      } catch (reason) {
        dirtyRef.current = true; setDirty(true)
        const message = workflowError(reason)
        setSaveError(message)
        saveErrorRef.current = message
        ok = false
      } finally {
        const current = workflowRef.current
        const unsaved = current?.id === target.id && dirtyRef.current
          ? { workflow: current, viewport: viewportRef.current }
          : null
        workflowDrafts.finishSave(target.id, { ok, draft: unsaved, error: saveErrorRef.current })
        if (savingRef.current === loop) savingRef.current = null
        setSaving(false)
        settle(ok)
      }
    })()
    return loop
  }, [snapshotDraft, updateSummary])

  const forceSaveLatest = useCallback(async () => {
    const current = workflowRef.current
    if (!current || savingRef.current) return
    try {
      const latest = await wfApi.get(current.id)
      const local = workflowRef.current
      if (!local || local.id !== current.id) return
      const next = { ...local, revision: latest.workflow.revision, updatedAt: latest.workflow.updatedAt }
      workflowRef.current = next
      setWorkflow(prev => prev && prev.id === next.id ? { ...prev, revision: next.revision, updatedAt: next.updatedAt } : prev)
      saveConflictRef.current = false
      setSaveConflict(false)
      setSaveError('')
      saveErrorRef.current = ''
      dirtyRef.current = true
      setDirty(true)
      await persist()
    } catch (reason) { notify(workflowError(reason)) }
  }, [notify, persist])

  const discardConflict = useCallback(async () => {
    const current = workflowRef.current
    if (!current || savingRef.current) return
    try {
      const latest = await wfApi.get(current.id)
      if (workflowRef.current?.id !== current.id) return
      clearSessionDraft(current.id)
      workflowDrafts.clear(current.id)
      saveConflictRef.current = false
      setSaveConflict(false)
      dirtyRef.current = false
      setDirty(false)
      saveErrorRef.current = ''
      setSaveError('')
      workflowRef.current = latest.workflow
      setWorkflow(latest.workflow)
      updateSummary(latest.workflow)
      if (latest.workflow.graph.viewport) setViewport(latest.workflow.graph.viewport)
      undoStack.current = []; redoStack.current = []
      notify(L('已放弃本地修改并载入远端版本', 'Discarded local changes and loaded the remote version'))
    } catch (reason) { notify(workflowError(reason)) }
  }, [notify, updateSummary])

  const flushBeforeSwitch = useCallback(async (): Promise<boolean> => {
    let saved = false
    try {
      saved = await flushBeforeChange({
        dirty: dirtyRef.current,
        saving: Boolean(savingRef.current),
        save: persist,
      })
    } catch { saved = false }
    if (!saved) notify(saveErrorRef.current || L('保存失败，已保留当前修改', 'Save failed; your changes were kept.'))
    return saved
  }, [notify, persist])

  useEffect(() => {
    mountedRef.current = true
    return () => {
      mountedRef.current = false
      workflowLoader.invalidate()
    }
  }, [workflowLoader])

  useEffect(() => {
    if (!dirty || !workflow || saveConflict) return
    const timer = setTimeout(() => { void persist() }, 1050)
    return () => clearTimeout(timer)
  }, [dirty, saveConflict, workflow?.id, workflow?.revision, workflow?.graph, workflow?.name, workflow?.description, viewport.x, viewport.y, viewport.zoom, persist])

  useEffect(() => {
    const flush = () => { if ((dirtyRef.current || savingRef.current) && !saveConflictRef.current) void persist() }
    const onVisibility = () => { if (document.visibilityState === 'hidden') flush() }
    const onBeforeUnload = (event: BeforeUnloadEvent) => {
      if (!dirtyRef.current && !savingRef.current) return
      flush()
      event.preventDefault()
      event.returnValue = ''
    }
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', flush)
    window.addEventListener('beforeunload', onBeforeUnload)
    return () => {
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', flush)
      window.removeEventListener('beforeunload', onBeforeUnload)
      flush()
    }
  }, [persist])

  const stopRunStream = useCallback(() => {
    sseRef.current?.abort(); sseRef.current = null
    if (pollRef.current) { clearTimeout(pollRef.current); pollRef.current = null }
    if (refreshTimer.current) { clearTimeout(refreshTimer.current); refreshTimer.current = null }
  }, [])

  useEffect(() => () => { stopRunStream() }, [stopRunStream])

  const refreshRun = useCallback(async (runId: string) => {
    try {
      const result = await wfApi.runGet(runId)
      if (activeRunRef.current !== runId) return
      setRun(result.run)
      if (['succeeded', 'failed', 'cancelled'].includes(result.run.status)) {
        stopRunStream()
        setLibrary(prev => ({
          ...prev,
          workflows: prev.workflows.map(row => row.id === result.run.workflowId ? { ...row, lastRun: { id: result.run.id, status: result.run.status, startedAt: result.run.startedAt, completedAt: result.run.completedAt ?? null } } : row),
        }))
        void wfApi.runs(result.run.workflowId).then(value => setRuns(value.runs)).catch(() => {})
      }
    } catch { /* A transient refresh failure keeps the last known run visible. */ }
  }, [stopRunStream])

  const scheduleRunRefresh = useCallback((runId: string) => {
    refreshPending.current = true
    if (refreshTimer.current) return
    refreshTimer.current = setTimeout(() => {
      refreshTimer.current = null
      if (refreshPending.current) { refreshPending.current = false; void refreshRun(runId) }
    }, 110)
  }, [refreshRun])

  const subscribeRun = useCallback(async (runId: string) => {
    stopRunStream()
    activeRunRef.current = runId
    const controller = new AbortController(); sseRef.current = controller
    const poll = () => {
      if (controller.signal.aborted || activeRunRef.current !== runId) return
      pollRef.current = setTimeout(async () => {
        await refreshRun(runId)
        const current = run
        if (!controller.signal.aborted && activeRunRef.current === runId && (!current || !['succeeded', 'failed', 'cancelled'].includes(current.status))) poll()
      }, 900)
    }
    try {
      const response = await wfApi.events(runId, controller.signal)
      await readEventStream(response, controller.signal, frame => {
        let value: any
        try { value = JSON.parse(frame.data) } catch { return }
        const type = frame.type || value?.type
        if (type === 'snapshot') { setRun(value as WorkflowRun); return }
        if (type === 'node.delta' && typeof value.nodeId === 'string' && typeof value.delta === 'string') {
          setRun(previous => {
            if (!previous || previous.id !== runId) return previous
            const node = previous.nodes[value.nodeId]
            if (!node) return previous
            return { ...previous, nodes: { ...previous.nodes, [value.nodeId]: { ...node, status: 'running', stream: ((node.stream ?? '') + value.delta).slice(-16000) } } }
          })
          return
        }
        if (type === 'node.started' && typeof value.nodeId === 'string') {
          setRun(previous => {
            if (!previous || previous.id !== runId) return previous
            const node = previous.nodes[value.nodeId]
            if (!node) return previous
            return { ...previous, nodes: { ...previous.nodes, [value.nodeId]: { ...node, status: 'running', startedAt: value.at, ...(typeof value.model === 'string' ? { model: value.model } : {}) } } }
          })
          scheduleRunRefresh(runId)
          return
        }
        if (type === 'node.activity' && typeof value.nodeId === 'string') {
          setRun(previous => {
            if (!previous || previous.id !== runId) return previous
            const node = previous.nodes[value.nodeId]
            if (!node) return previous
            return {
              ...previous,
              nodes: {
                ...previous.nodes,
                [value.nodeId]: {
                  ...node,
                  ...(typeof value.model === 'string' ? { model: value.model } : {}),
                  ...(value.activity && typeof value.activity === 'object' ? { activity: value.activity } : {}),
                  ...(Array.isArray(value.tools) ? { tools: value.tools } : {}),
                  ...(value.usage && typeof value.usage === 'object' ? { usage: value.usage } : {}),
                  ...(Number.isFinite(value.steps) ? { steps: value.steps } : {}),
                },
              },
            }
          })
          return
        }
        if (type === 'node.skipped' && typeof value.nodeId === 'string') {
          setRun(previous => {
            if (!previous || previous.id !== runId) return previous
            const node = previous.nodes[value.nodeId]
            if (!node) return previous
            return { ...previous, nodes: { ...previous.nodes, [value.nodeId]: { ...node, status: 'skipped' } } }
          })
          return
        }
        if (['node.finished', 'run.created', 'run.started', 'run.waiting', 'run.completed', 'run.failed', 'run.cancelled'].includes(type)) {
          if (type === 'run.waiting') {
            const nodeId = typeof value.nodeId === 'string' ? value.nodeId : ''
            const eventMessage = typeof value.message === 'string' ? value.message : ''
            setRun(previous => {
              if (!previous || previous.id !== runId) return previous
              const node = nodeId ? previous.nodes[nodeId] : undefined
              if (!node) return { ...previous, status: 'waiting' }
              const approval = {
                ...(node.approval ?? {
                  message: eventMessage,
                  requestedAt: typeof value.at === 'string' ? value.at : new Date().toISOString(),
                  decision: null,
                }),
                ...(value.noteRequired === true ? { noteRequired: true } : {}),
              }
              return { ...previous, status: 'waiting', nodes: { ...previous.nodes, [nodeId]: { ...node, status: 'waiting', approval } } }
            })
          }
          if (type === 'run.completed' || type === 'run.failed' || type === 'run.cancelled') {
            void refreshRun(runId)
            return
          }
          scheduleRunRefresh(runId)
        }
      })
      if (!controller.signal.aborted && activeRunRef.current === runId) {
        const latest = await wfApi.runGet(runId).catch(() => null)
        if (latest) {
          setRun(latest.run)
          if (!['succeeded', 'failed', 'cancelled'].includes(latest.run.status)) poll()
        } else poll()
      }
    } catch {
      if (!controller.signal.aborted && activeRunRef.current === runId) poll()
    }
  }, [refreshRun, scheduleRunRefresh, stopRunStream])

  const loadWorkflow = useCallback(async (id: string, initial?: {
    layer?: 'all' | 'plan' | 'flow'; panel?: 'board' | 'document' | null; taskView?: 'board' | 'dependency'
  }) => {
    if (!mountedRef.current) return false
    return workflowLoader.load({
      flush: async () => mountedRef.current && await flushBeforeSwitch(),
      start: () => setPending('load'),
      fetch: async (signal: AbortSignal) => {
        await workflowDrafts.wait(id)
        if (signal.aborted) throw signal.reason ?? new DOMException('Aborted', 'AbortError')
        return wfApi.get(id, signal)
      },
      commit: (result: { workflow: Workflow }, isCurrent: () => boolean) => {
        if (!mountedRef.current) return
        const queuedDraft = workflowDrafts.peek(id)
        const persistedDraft = queuedDraft?.draft ? null : readSessionDraft(id)
        const pendingDraft = queuedDraft ?? (persistedDraft ? { draft: persistedDraft, error: '' } : null)
        const draft = pendingDraft?.draft ?? null
        const draftViewport = draft?.viewport ?? null
        const conflict = draft?.conflict === true || persistedDraft?.conflict === true
        const next = draft
          ? {
            ...result.workflow,
            name: draft.workflow.name,
            description: draft.workflow.description,
            graph: { ...draft.workflow.graph, ...(draftViewport ? { viewport: draftViewport } : {}) },
          }
          : result.workflow
        workflowRef.current = next
        setWorkflow(next)
        updateSummary(next)
        if (draftViewport) setViewport(draftViewport)
        else if (next.graph.viewport) setViewport(next.graph.viewport)
        undoStack.current = []; redoStack.current = []
        setSelectedNodes([]); setSelectedEdgeId(null)
        setSelectedTaskId(''); setSelectedDependency(null)
        setLayer(initial?.layer ?? 'all'); setPanel(initial?.panel ?? null); setTaskView(initial?.taskView ?? 'board')
        setInspectorOpen(false)
        closeRailIfNarrow()
        const restoredError = draft
          ? conflict
            ? L('远端已有更新。请选择覆盖远端或放弃本地修改；在此之前不会自动保存。', 'The remote workflow changed. Choose Overwrite remote or Discard local before saving.')
            : pendingDraft?.error || L('已恢复未保存的修改', 'Restored unsaved changes')
          : ''
        dirtyRef.current = Boolean(draft); setDirty(Boolean(draft))
        setSaveError(restoredError); saveErrorRef.current = restoredError
        saveConflictRef.current = conflict
        setSaveConflict(conflict)
        if (draft && conflict) {
          rememberSessionDraft(id, { ...draft, conflict: true, baseRevision: persistedDraft?.baseRevision })
        }
        if (draft) notify(restoredError || L('已恢复未保存的修改', 'Unsaved changes were restored'))
        activeRunRef.current = ''
        stopRunStream(); setRun(null); setDockOpen(false)
        setRuns([])
        void wfApi.runs(id).then(value => {
          if (isCurrent() && mountedRef.current && workflowRef.current?.id === id) setRuns(value.runs)
        }).catch(() => {})
        fitOnReady.current = draftViewport || next.graph.viewport ? '' : next.id
        if (!draftViewport && !next.graph.viewport) setViewport(DEFAULT_VIEWPORT)
      },
      fail: (reason: unknown) => notify(workflowError(reason)),
      finish: () => setPending(''),
    })
  }, [closeRailIfNarrow, flushBeforeSwitch, notify, stopRunStream, updateSummary, workflowLoader])

  const loadLibrary = useCallback(async (preferredId?: string) => {
    const listed = await wfApi.list()
    if (!mountedRef.current) return
    let workflows = listed.workflows
    if (!workflows.length) {
      const created = await wfApi.create({ name: L('未命名工作流', 'Untitled workflow'), graph: clone(BLANK_GRAPH) })
      if (!mountedRef.current) return
      workflows = [summaryOf(created.workflow)]
    }
    setLibrary({ workflows, templates: listed.templates })
    let initial: { layer: 'all' | 'plan' | 'flow'; panel: 'board' | 'document' | null; taskView?: 'board' | 'dependency' } = { layer: 'all', panel: null }
    let requestedId = preferredId
    try {
      requestedId ??= window.sessionStorage?.getItem('ofm-open-workflow') ?? undefined
      const requestedView = window.sessionStorage?.getItem('ofm-open-workflow-view')
      if (requestedView === 'documents') initial = { layer: 'all', panel: 'document' }
      else if (requestedView === 'tasks') initial = { layer: 'all', panel: 'board', taskView: 'dependency' }
      window.sessionStorage?.removeItem('ofm-open-workflow')
      window.sessionStorage?.removeItem('ofm-open-workflow-view')
    } catch { /* Storage is optional for cross-page opening. */ }
    await loadWorkflow(requestedId && workflows.some(row => row.id === requestedId) ? requestedId : workflows[0].id, initial)
  }, [loadWorkflow])

  useEffect(() => {
    const controller = new AbortController()
    let cursor = ''
    let attempt = 0
    let refreshAfterConnect = false
    let retryTimer: ReturnType<typeof setTimeout> | undefined
    const seen = new Set<string>()
    const wait = (ms: number) => new Promise<void>(resolve => {
      const done = () => { clearTimeout(retryTimer); retryTimer = undefined; controller.signal.removeEventListener('abort', done); resolve() }
      retryTimer = setTimeout(done, ms)
      controller.signal.addEventListener('abort', done, { once: true })
    })
    void (async () => {
      while (!controller.signal.aborted) {
        try {
          const response = await management<Response>(`/local-hub/events${cursor ? `?after=${encodeURIComponent(cursor)}` : ''}`, undefined, controller.signal, { responseType: 'stream', timeoutMs: 15000 })
          attempt = 0
          if (refreshAfterConnect) {
            refreshAfterConnect = false
            try {
              const listed = await wfApi.list()
              if (!controller.signal.aborted) setLibrary(previous => ({ ...previous, workflows: listed.workflows, templates: listed.templates }))
            } catch { /* The live subscription below still catches future events. */ }
          }
          await readEventStream(response, controller.signal, frame => {
            if (frame.id) cursor = frame.id
            if (frame.type !== 'workflow.created' || seen.has(frame.id)) return
            seen.add(frame.id)
            let value: any
            try { value = JSON.parse(frame.data) } catch { return }
            const payload = value?.data ?? value
            const workflowId = typeof payload?.workflowId === 'string' ? payload.workflowId : ''
            if (!workflowId || controller.signal.aborted) return
            const source = typeof payload?.source === 'string' ? payload.source : ''
            if (source !== 'mcp') {
              if (source === 'ui') {
                void wfApi.list().then(listed => {
                  if (!controller.signal.aborted) setLibrary(previous => ({ ...previous, workflows: listed.workflows, templates: listed.templates }))
                }).catch(() => {})
              }
              return
            }
            void (async () => {
              try {
                const listed = await wfApi.list()
                if (controller.signal.aborted) return
                setLibrary(previous => ({ ...previous, workflows: listed.workflows, templates: listed.templates }))
                if (workflowId !== workflowRef.current?.id) {
                  const loaded = await loadWorkflow(workflowId, { layer: 'all', panel: 'board' })
                  if (loaded) notify(L('Agent 已通过 MCP 生成工作流', 'Agent built a workflow via MCP'))
                }
              } catch { /* The next manual reload catches up if the event raced a save. */ }
            })()
          })
          if (!controller.signal.aborted) await wait(1200)
        } catch (reason) {
          if (controller.signal.aborted) break
          const failure = reason as { code?: string; status?: number } | null
          if (failure?.code === 'LH_REPLAY_EXPIRED' || failure?.status === 409) {
            cursor = ''
            seen.clear()
            attempt = 0
            refreshAfterConnect = true
            continue
          }
          await wait(Math.min(15000, 1000 * 2 ** Math.min(attempt++, 4)))
        }
      }
    })()
    return () => { controller.abort(); if (retryTimer) clearTimeout(retryTimer) }
  }, [loadWorkflow, notify])

  useEffect(() => {
    let alive = true
    void (async () => {
      setLoading(true); setLoadError('')
      try {
        const [modelsResult, toolsResult, workspaceResult] = await Promise.all([
          wfApi.models().catch(() => ({ models: [] })),
          wfApi.tools().catch(() => ({ tools: [] })),
          management<{ workspaces: WorkspaceRow[] }>('/local-hub/code-review/workspaces').catch(() => ({ workspaces: [] })),
        ])
        if (!alive) return
        setModels(modelsResult.models); setTools(toolsResult.tools); setWorkspaces(workspaceResult.workspaces ?? [])
        await loadLibrary()
      } catch (reason) { if (alive) setLoadError(workflowError(reason)) }
      finally { if (alive) { setLoading(false); loadingRef.current = false } }
    })()
    return () => { alive = false }
  }, [loadLibrary])

  useEffect(() => {
    if (!workflow || loading) return
    const controller = new AbortController()
    const timer = setTimeout(() => {
      void wfApi.validate(workflow.graph, true, controller.signal)
        .then(value => { if (!controller.signal.aborted) setValidation(value) })
        .catch(() => {})
    }, 420)
    return () => { controller.abort(); clearTimeout(timer) }
  }, [workflow?.graph, loading])

  const pushUndo = useCallback((graph: WorkflowGraph) => {
    undoStack.current.push(clone(graph))
    if (undoStack.current.length > 60) undoStack.current.shift()
    redoStack.current = []
  }, [])

  const applyGraph = useCallback((next: WorkflowGraph, transient = false) => {
    const current = workflowRef.current
    if (!current) return
    if (!transient && !gestureRef.current) pushUndo(current.graph)
    if (!transient) gestureRef.current = false
    const updated = { ...current, graph: next }
    workflowRef.current = updated
    setWorkflow(updated)
    changeCounter.current++
    dirtyRef.current = true
    setDirty(true)
  }, [pushUndo])

  const onGestureStart = useCallback(() => {
    if (!workflowRef.current || gestureRef.current) return
    pushUndo(workflowRef.current.graph)
    gestureRef.current = true
  }, [pushUndo])

  const onViewportChange = useCallback((next: WorkflowViewport, transient = false) => {
    viewportRef.current = next
    setViewport(next)
    if (!transient && workflowRef.current) { changeCounter.current++; dirtyRef.current = true; setDirty(true) }
  }, [])

  const undo = useCallback(() => {
    const current = workflowRef.current
    if (!current || !undoStack.current.length) return
    redoStack.current.push(clone(current.graph))
    const previous = undoStack.current.pop()!
    const updated = { ...current, graph: previous }
    workflowRef.current = updated; setWorkflow(updated)
    changeCounter.current++; dirtyRef.current = true; setDirty(true)
  }, [])

  const redo = useCallback(() => {
    const current = workflowRef.current
    if (!current || !redoStack.current.length) return
    undoStack.current.push(clone(current.graph))
    const next = redoStack.current.pop()!
    const updated = { ...current, graph: next }
    workflowRef.current = updated; setWorkflow(updated)
    changeCounter.current++; dirtyRef.current = true; setDirty(true)
  }, [])

  const patchWorkflow = useCallback((patch: { name?: string; description?: string }) => {
    const current = workflowRef.current
    if (!current) return
    const updated = {
      ...current,
      ...(patch.name !== undefined ? { name: patch.name } : {}),
      ...(patch.description !== undefined ? { description: patch.description } : {}),
    }
    workflowRef.current = updated; setWorkflow(updated)
    changeCounter.current++; dirtyRef.current = true; setDirty(true)
  }, [])

  const select = useCallback((nodes: string[], edge: string | null = null) => {
    setSelectedNodes(nodes); setSelectedEdgeId(edge)
    if (nodes.length || edge) {
      setSelectedTaskId(''); setSelectedDependency(null); setPanel(null); setInspectorOpen(true)
    }
  }, [])

  const selectTask = useCallback((id: string | null) => {
    setSelectedTaskId(id ?? '')
    if (id) {
      setSelectedNodes([]); setSelectedEdgeId(null); setSelectedDependency(null); setPanel(null); setInspectorOpen(true)
    }
  }, [])

  const selectDependency = useCallback((dependency: { from: string; to: string } | null) => {
    setSelectedDependency(dependency)
    if (dependency) {
      setSelectedNodes([]); setSelectedEdgeId(null); setSelectedTaskId(''); setInspectorOpen(false); setPanel(null)
    }
  }, [])

  const togglePanel = useCallback((next: 'board' | 'document') => {
    if (panel === next) { setPanel(null); return }
    closeRailIfNarrow()
    if (typeof document !== 'undefined' && document.activeElement instanceof HTMLElement) {
      panelTriggerRef.current = document.activeElement
    }
    if (next === 'board') setTaskView('board')
    setPanel(next); setInspectorOpen(false); setSelectedDependency(null)
  }, [closeRailIfNarrow, panel])

  useEffect(() => {
    if (!panel) return
    const trigger = panelTriggerRef.current
    const frame = requestAnimationFrame(() => panelCloseRef.current?.focus())
    return () => {
      cancelAnimationFrame(frame)
      if (trigger?.isConnected) trigger.focus()
    }
  }, [panel])

  const addNode = useCallback((type: NodeType, point?: Point) => {
    const current = workflowRef.current
    if (!current) return
    const canvas = document.querySelector('.wf-canvas')?.getBoundingClientRect()
    const view = viewportRef.current
    const offset = flowBandOffset(current.graph.tasks ?? [])
    const fallback = canvas ? { x: (canvas.width / 2 - view.x) / view.zoom, y: (canvas.height / 2 - view.y) / view.zoom } : { x: 260, y: 180 }
    const center = point ?? fallback
    const node: WorkflowNode = {
      id: nextNodeId(current.graph.nodes, type), type, name: NODE_KINDS[type].label,
      position: { x: Math.round((center.x - NODE_WIDTH / 2) / 8) * 8, y: Math.round((center.y - offset - 30) / 8) * 8 },
      config: defaultConfig(type),
    }
    applyGraph({ ...current.graph, nodes: [...current.graph.nodes, node] })
    setSelectedNodes([node.id]); setSelectedEdgeId(null); setSelectedTaskId(''); setSelectedDependency(null)
    setInspectorOpen(true)
  }, [applyGraph])

  const updateNode = useCallback((nodeId: string, patch: { name?: string; outputKey?: string; config?: Record<string, any> }) => {
    const current = workflowRef.current
    if (!current) return
    applyGraph({ ...current.graph, nodes: current.graph.nodes.map(node => node.id === nodeId ? { ...node, ...patch, ...(patch.outputKey === undefined && 'outputKey' in patch ? { outputKey: undefined } : {}) } : node) })
  }, [applyGraph])

  const updateEdge = useCallback((edgeId: string, patch: Partial<WorkflowEdge>) => {
    const current = workflowRef.current
    if (!current) return
    applyGraph({ ...current.graph, edges: current.graph.edges.map(edge => edge.id === edgeId ? { ...edge, ...patch } : edge) })
  }, [applyGraph])

  const updateWorkflowGraph = useCallback((patch: { variables?: WorkflowVariable[]; settings?: WorkflowSettings; tasks?: WorkflowTask[]; document?: string }) => {
    const current = workflowRef.current
    if (!current) return
    applyGraph({ ...current.graph, ...patch })
  }, [applyGraph])

  const updateTasks = useCallback((tasks: WorkflowTask[]) => updateWorkflowGraph({ tasks }), [updateWorkflowGraph])
  const updateDocument = useCallback((document: string) => updateWorkflowGraph({ document }), [updateWorkflowGraph])
  const updateTask = useCallback((taskId: string, patch: Partial<WorkflowTask>) => {
    const current = workflowRef.current
    if (!current) return
    applyGraph({ ...current.graph, tasks: (current.graph.tasks ?? []).map(task => task.id === taskId ? { ...task, ...patch } : task) })
  }, [applyGraph])
  const addTask = useCallback((point?: Point) => {
    const current = workflowRef.current
    if (!current) return
    const currentTasks = current.graph.tasks ?? []
    const offset = flowBandOffset(currentTasks)
    const positioned = resolveTaskPositions(currentTasks)
    const canvas = document.querySelector('.wf-canvas')?.getBoundingClientRect()
    const view = viewportRef.current
    const fallback = canvas ? { x: (canvas.width / 2 - view.x) / view.zoom, y: (canvas.height / 2 - view.y) / view.zoom } : { x: 280, y: 160 }
    const center = point ?? fallback
    const maxY = Math.max(24, offset - TASK_CARD_HEIGHT - 36)
    const position = {
      x: Math.max(24, Math.round((center.x - TASK_CARD_WIDTH / 2) / 8) * 8),
      y: Math.round(Math.max(24, Math.min(center.y - TASK_CARD_HEIGHT / 2, maxY)) / 8) * 8,
    }
    const task: WorkflowTask = {
      id: nextTaskId(currentTasks), title: L('新任务', 'New task'), description: '', difficulty: 'medium',
      difficultyScore: 50, difficultyReason: '', status: 'todo', dependsOn: [], acceptance: '', nodeIds: [], source: 'manual',
      position,
    }
    applyGraph({ ...current.graph, tasks: [...positioned, task] })
    setSelectedTaskId(task.id); setSelectedNodes([]); setSelectedEdgeId(null); setSelectedDependency(null)
    setLayer(currentLayer => currentLayer === 'flow' ? 'all' : currentLayer)
    setPanel(null); setInspectorOpen(true)
  }, [applyGraph])
  const deleteTask = useCallback((taskId: string) => {
    const current = workflowRef.current
    if (!current) return
    const tasks = (current.graph.tasks ?? [])
      .filter(task => task.id !== taskId)
      .map(task => ({ ...task, dependsOn: (task.dependsOn ?? []).filter(id => id !== taskId) }))
    applyGraph({ ...current.graph, tasks })
    setSelectedTaskId('')
    setSelectedDependency(dependency => dependency && (dependency.from === taskId || dependency.to === taskId) ? null : dependency)
  }, [applyGraph])
  const applyDefaultModel = useCallback((model: string) => {
    const current = workflowRef.current
    if (!current) return
    applyGraph({
      ...current.graph,
      settings: { ...current.graph.settings, ...(model ? { defaultModel: model } : { defaultModel: undefined }) },
    })
    notify(model ? L(`已设置工作流默认模型：${model}`, `Workflow default model: ${model}`) : L('已清除默认模型', 'Default model cleared'))
  }, [applyGraph, notify])
  const applyConvertedDocument = useCallback((markdown: string, mode: 'replace' | 'append') => {
    const current = workflowRef.current
    if (!current) return
    const existing = current.graph.document ?? ''
    const next = mode === 'append' && existing.trim() ? `${existing.replace(/\s+$/, '')}\n\n---\n\n${markdown}` : markdown
    applyGraph({ ...current.graph, document: next })
    notify(mode === 'append' ? L('已追加到 Markdown 文档', 'Appended to Markdown document') : L('已替换 Markdown 文档', 'Markdown document updated'))
  }, [applyGraph, notify])

  const deleteNode = useCallback((nodeId: string) => {
    const current = workflowRef.current
    if (!current) return
    applyGraph({
      ...current.graph,
      nodes: current.graph.nodes.filter(node => node.id !== nodeId),
      edges: current.graph.edges.filter(edge => edge.source !== nodeId && edge.target !== nodeId),
      tasks: (current.graph.tasks ?? []).map(task => ({ ...task, nodeIds: (task.nodeIds ?? []).filter(id => id !== nodeId) })),
    })
    setSelectedNodes([]); setSelectedEdgeId(null)
  }, [applyGraph])

  const deleteEdge = useCallback((edgeId: string) => {
    const current = workflowRef.current
    if (!current) return
    applyGraph({ ...current.graph, edges: current.graph.edges.filter(edge => edge.id !== edgeId) })
    setSelectedEdgeId(null)
  }, [applyGraph])

  const deleteSelection = useCallback(() => {
    const current = workflowRef.current
    if (!current) return
    if (selectedEdgeId) { deleteEdge(selectedEdgeId); return }
    if (!selectedNodes.length) return
    const selected = new Set(selectedNodes)
    applyGraph({
      ...current.graph,
      nodes: current.graph.nodes.filter(node => !selected.has(node.id)),
      edges: current.graph.edges.filter(edge => !selected.has(edge.source) && !selected.has(edge.target)),
      tasks: (current.graph.tasks ?? []).map(task => ({ ...task, nodeIds: (task.nodeIds ?? []).filter(id => !selected.has(id)) })),
    })
    setSelectedNodes([])
  }, [applyGraph, deleteEdge, selectedEdgeId, selectedNodes])

  const duplicateSelection = useCallback(() => {
    const current = workflowRef.current
    if (!current || !selectedNodes.length) return
    const selected = new Set(selectedNodes)
    const idMap = new Map<string, string>()
    const copies: WorkflowNode[] = current.graph.nodes.filter(node => selected.has(node.id)).map(node => {
      const id = nextNodeId(current.graph.nodes, node.type)
      let candidate = id
      while ([...current.graph.nodes.map(row => row.id), ...idMap.values()].includes(candidate)) candidate = `${id}-${Math.random().toString(36).slice(2, 5)}`
      idMap.set(node.id, candidate)
      return { ...clone(node), id: candidate, position: { x: node.position.x + 40, y: node.position.y + 40 } }
    })
    const newEdges: WorkflowEdge[] = current.graph.edges.filter(edge => selected.has(edge.source) && selected.has(edge.target)).map(edge => ({
      ...edge, id: nextEdgeId([...current.graph.edges, ...[]]), source: idMap.get(edge.source)!, target: idMap.get(edge.target)!,
    }))
    // Reassign unique edge ids sequentially.
    let edges = [...current.graph.edges]
    for (const edge of newEdges) { edge.id = nextEdgeId(edges); edges.push(edge) }
    applyGraph({ ...current.graph, nodes: [...current.graph.nodes, ...copies], edges })
    setSelectedNodes(copies.map(node => node.id)); setSelectedEdgeId(null)
  }, [applyGraph, selectedNodes])

  const alignSelection = useCallback((mode: 'left' | 'top' | 'horizontal') => {
    const current = workflowRef.current
    if (!current || selectedNodes.length < 2) return
    const selected = current.graph.nodes.filter(node => selectedNodes.includes(node.id))
    if (selected.length < 2) return
    let next = selected.map(node => ({ ...node }))
    if (mode === 'left') { const min = Math.min(...next.map(node => node.position.x)); next = next.map(node => ({ ...node, position: { ...node.position, x: min } })) }
    if (mode === 'top') { const min = Math.min(...next.map(node => node.position.y)); next = next.map(node => ({ ...node, position: { ...node.position, y: min } })) }
    if (mode === 'horizontal') {
      const sorted = [...next].sort((a, b) => a.position.x - b.position.x)
      const min = sorted[0].position.x, max = sorted.at(-1)!.position.x
      const gap = (max - min) / Math.max(1, sorted.length - 1)
      sorted.forEach((node, index) => { node.position = { x: Math.round(min + gap * index), y: node.position.y } })
    }
    const byId = new Map(next.map(node => [node.id, node]))
    applyGraph({ ...current.graph, nodes: current.graph.nodes.map(node => byId.get(node.id) ?? node) })
  }, [applyGraph, selectedNodes])

  const groupSelection = useCallback(() => {
    const current = workflowRef.current
    if (!current || !selectedNodes.length) return
    const selected = current.graph.nodes.filter(node => selectedNodes.includes(node.id))
    if (!selected.length) return
    const minX = Math.min(...selected.map(node => node.position.x)) - 28
    const minY = Math.min(...selected.map(node => node.position.y)) - 46
    const maxX = Math.max(...selected.map(node => node.position.x + NODE_WIDTH)) + 28
    const maxY = Math.max(...selected.map(node => node.position.y)) + 152
    const group = { id: `g-${Date.now().toString(36)}`, label: L(`分组 ${(current.graph.groups?.length ?? 0) + 1}`, `Group ${(current.graph.groups?.length ?? 0) + 1}`), x: minX, y: minY, width: maxX - minX, height: maxY - minY, color: 'indigo' }
    applyGraph({ ...current.graph, groups: [...(current.graph.groups ?? []), group] })
    notify(L('已创建分组', 'Group created'))
  }, [applyGraph, notify, selectedNodes])

  const connectSelected = useCallback(() => {
    const current = workflowRef.current
    if (!current || selectedNodes.length !== 2) return
    const [sourceId, targetId] = selectedNodes
    const source = current.graph.nodes.find(node => node.id === sourceId)
    const target = current.graph.nodes.find(node => node.id === targetId)
    if (!source || !target || sourceId === targetId) return
    const sourcePort = nodePorts(source).outputs[0] ?? 'out'
    if (current.graph.edges.some(edge => edge.source === sourceId && edge.sourcePort === sourcePort && edge.target === targetId)) {
      notify(L('这两个节点已经连接', 'These nodes are already connected'))
      return
    }
    const edge: WorkflowEdge = {
      id: nextEdgeId(current.graph.edges), source: sourceId, sourcePort, target: targetId, targetPort: 'in',
    }
    applyGraph({ ...current.graph, edges: [...current.graph.edges, edge] })
    notify(L('已连接所选节点', 'Selected nodes connected'))
  }, [applyGraph, notify, selectedNodes])

  const removeGroup = useCallback((groupId: string) => {
    const current = workflowRef.current
    if (!current) return
    applyGraph({ ...current.graph, groups: (current.graph.groups ?? []).filter(group => group.id !== groupId) })
  }, [applyGraph])

  const runAutoLayout = useCallback(() => {
    const current = workflowRef.current
    if (!current) return
    const tasks = current.graph.tasks ?? []
    applyGraph({
      ...current.graph,
      nodes: autoLayoutGraph(current.graph.nodes, current.graph.edges),
      ...(tasks.length ? { tasks: layoutTasksCompact(tasks) } : {}),
    })
    setSelectedDependency(null)
    notify(L('已重新排布计划与流程', 'Layout updated'))
  }, [applyGraph, notify])

  const fitView = useCallback((markDirty = true) => {
    const current = workflowRef.current
    const canvas = document.querySelector('.wf-canvas')?.getBoundingClientRect()
    if (!current || !canvas) return
    const bounds = canvasBounds(current.graph, layer)
    if (!bounds) { onViewportChange(DEFAULT_VIEWPORT, !markDirty); return }
    onViewportChange(fitViewport(bounds, canvas), !markDirty)
  }, [layer, onViewportChange])

  useEffect(() => {
    if (!workflow || loading || fitOnReady.current !== workflow.id) return
    const frame = window.requestAnimationFrame(() => {
      if (fitOnReady.current !== workflow.id) return
      fitOnReady.current = ''
      fitView(false)
    })
    return () => window.cancelAnimationFrame(frame)
  }, [fitView, loading, workflow?.id])

  const zoomBy = useCallback((factor: number) => {
    const canvas = document.querySelector('.wf-canvas')?.getBoundingClientRect()
    const current = viewportRef.current
    const cx = (canvas?.width ?? 800) / 2, cy = (canvas?.height ?? 600) / 2
    const zoom = Math.min(2.1, Math.max(0.28, current.zoom * factor))
    const wx = (cx - current.x) / current.zoom, wy = (cy - current.y) / current.zoom
    onViewportChange({ x: cx - wx * zoom, y: cy - wy * zoom, zoom }, false)
  }, [onViewportChange])

  const createBlank = useCallback(async () => {
    if (pending || saving) { notify(L('当前有操作正在进行', 'Another action is in progress')); return }
    setPending('create')
    try {
      if (!(await flushBeforeSwitch())) return
      const created = await wfApi.create({ name: L('未命名工作流', 'Untitled workflow'), graph: clone(BLANK_GRAPH) })
      setLibrary(prev => ({ ...prev, workflows: [summaryOf(created.workflow), ...prev.workflows] }))
      await loadWorkflow(created.workflow.id)
    } catch (reason) { notify(workflowError(reason)) }
    finally { setPending('') }
  }, [flushBeforeSwitch, loadWorkflow, notify, pending, saving])

  const useTemplate = useCallback(async (templateId: string) => {
    if (pending || saving) { notify(L('当前有操作正在进行', 'Another action is in progress')); return }
    setPending('template')
    try {
      if (!(await flushBeforeSwitch())) return
      const created = await wfApi.create({ templateId })
      setLibrary(prev => ({ ...prev, workflows: [summaryOf(created.workflow), ...prev.workflows] }))
      await loadWorkflow(created.workflow.id)
      notify(L('已从模板创建工作流', 'Workflow created from template'))
    } catch (reason) { notify(workflowError(reason)) }
    finally { setPending('') }
  }, [flushBeforeSwitch, loadWorkflow, notify, pending, saving])

  const duplicateWorkflow = useCallback(async (id: string) => {
    try {
      if (!(await flushBeforeSwitch())) return
      await workflowDrafts.wait(id)
      const result = await wfApi.duplicate(id)
      setLibrary(prev => ({ ...prev, workflows: [summaryOf(result.workflow), ...prev.workflows] }))
      await loadWorkflow(result.workflow.id)
    } catch (reason) { notify(workflowError(reason)) }
  }, [flushBeforeSwitch, loadWorkflow, notify])

  const deleteWorkflow = useCallback(async (id: string) => {
    try {
      if (workflowRef.current?.id === id && !(await flushBeforeSwitch())) return
      await workflowDrafts.wait(id)
      await wfApi.remove(id)
      workflowDrafts.clear(id)
      const remaining = library.workflows.filter(row => row.id !== id)
      setLibrary(prev => ({ ...prev, workflows: prev.workflows.filter(row => row.id !== id) }))
      if (workflowRef.current?.id === id) {
        if (remaining.length) await loadWorkflow(remaining[0].id)
        else await createBlank()
      }
      notify(L('工作流已删除', 'Workflow deleted'))
    } catch (reason) { notify(workflowError(reason)) }
  }, [createBlank, flushBeforeSwitch, library.workflows, loadWorkflow, notify])

  const requestRun = useCallback(async () => {
    if (!workflowRef.current || pending) return
    if (!(await flushBeforeSwitch())) return
    try {
      const check = await wfApi.validate({ ...workflowRef.current.graph, viewport: viewportRef.current }, true)
      setValidation(check)
      if (!check.ok) { setValidationOpen(true); return }
      setRunInputOpen(true)
    } catch (reason) { notify(workflowError(reason)) }
  }, [flushBeforeSwitch, notify, pending])

  const startRun = useCallback(async (input: Record<string, unknown>) => {
    const current = workflowRef.current
    if (!current) return
    setPending('run')
    try {
      if (!(await flushBeforeSwitch())) { setRunInputOpen(false); return }
      const result = await wfApi.run(current.id, input)
      activeRunRef.current = result.run.id
      setRun(result.run); setRunInputOpen(false); setDockOpen(true)
      void subscribeRun(result.run.id)
    } catch (reason) { notify(workflowError(reason)) }
    finally { setPending('') }
  }, [flushBeforeSwitch, notify, subscribeRun])

  const cancelRun = useCallback(async () => {
    if (!run) return
    try { const result = await wfApi.cancel(run.id); setRun(result.run) } catch (reason) { notify(workflowError(reason)) }
  }, [notify, run])

  const approveRun = useCallback(async (approved: boolean, note: string) => {
    if (!run) return
    try { await wfApi.approve(run.id, approved, note); await refreshRun(run.id) } catch (reason) { notify(workflowError(reason)) }
  }, [notify, refreshRun, run])

  const retryRun = useCallback(async () => {
    if (!run || retryRef.current) return
    retryRef.current = true
    setPending('retry')
    try {
      const result = await wfApi.retry(run.id)
      activeRunRef.current = result.run.id
      setRun(result.run); setDockOpen(true)
      void subscribeRun(result.run.id)
    } catch (reason) { notify(workflowError(reason)) }
    finally { retryRef.current = false; setPending('') }
  }, [notify, run, subscribeRun])

  const openHistoryRun = useCallback(async (id: string) => {
    stopRunStream(); activeRunRef.current = ''
    try {
      const result = await wfApi.runGet(id)
      setRun(result.run); setDockOpen(true)
      if (!['succeeded', 'failed', 'cancelled'].includes(result.run.status)) { activeRunRef.current = id; void subscribeRun(id) }
    } catch (reason) { notify(workflowError(reason)) }
  }, [notify, stopRunStream, subscribeRun])

  const runTaskAi = useCallback(async (mode: 'assess' | 'dependencies') => {
    const current = workflowRef.current
    if (!current || pending) return
    if (!(current.graph.tasks ?? []).length) { notify(L('请先生成或添加任务', 'Generate or add tasks first')); return }
    setPending(mode === 'assess' ? 'task-assess' : 'task-deps')
    try {
      const result = await wfApi.tasks({
        mode, prompt: current.description || current.name, document: current.graph.document ?? '',
        tasks: current.graph.tasks ?? [], graph: current.graph,
        ...(planModel ? { model: planModel } : {}),
      })
      const latest = workflowRef.current
      if (!latest || latest.id !== current.id) return
      applyGraph({ ...latest.graph, tasks: result.tasks })
      notify(mode === 'assess' ? L('AI 已重新评估任务难度', 'Task difficulty updated') : L('AI 已更新任务依赖', 'Task dependencies updated'))
    } catch (reason) { notify(workflowError(reason)) }
    finally { setPending('') }
  }, [applyGraph, notify, pending, planModel])
  const syncTasksFromRun = useCallback(() => {
    const current = workflowRef.current
    if (!current || !run || !['succeeded', 'failed', 'cancelled'].includes(run.status)) return
    let changed = 0
    const tasks = (current.graph.tasks ?? []).map(task => {
      const records = (task.nodeIds ?? []).map(id => run.nodes[id]).filter(Boolean)
      if (!records.length) return task
      const next: WorkflowTask['status'] = records.some(record => record?.status === 'failed') ? 'blocked'
        : records.every(record => record?.status === 'succeeded') ? 'pending_acceptance' : task.status
      if (next === task.status) return task
      changed++
      return { ...task, status: next }
    })
    if (changed) {
      applyGraph({ ...current.graph, tasks })
      notify(L(`已同步 ${changed} 个任务的运行状态`, `Updated ${changed} task statuses from the run`))
    } else notify(L('没有任务状态需要同步', 'No task statuses changed'))
  }, [applyGraph, notify, run])
  const openAi = useCallback((mode: 'create' | 'edit', document?: string) => {
    setAiDefaultMode(mode)
    setAiInitialDocument(document)
    setAiApplyError('')
    setAiOpen(true)
  }, [])

  const applyAiPlan = useCallback((plan: { name: string; description: string; graph: WorkflowGraph }) => {
    const current = workflowRef.current
    if (!current) return
    applyGraph(clone(plan.graph))
    patchWorkflow({ name: plan.name, description: plan.description })
    setAiOpen(false)
    setAiInitialDocument(undefined)
    setSelectedNodes([]); setSelectedEdgeId(null); setSelectedTaskId('')
    setSelectedDependency(null); setLayer('all'); setPanel(null)
    notify(L('已应用 AI 方案', 'AI plan applied'))
  }, [applyGraph, notify, patchWorkflow])

  const createFromAiPlan = useCallback(async (plan: { name: string; description: string; graph: WorkflowGraph }) => {
    if (aiCreateRef.current) return
    aiCreateRef.current = true
    setPending('ai-create')
    setAiApplyError('')
    try {
      if (!(await flushBeforeSwitch())) {
        setAiApplyError(saveErrorRef.current || L('请先处理当前工作流的保存问题，再创建新的工作流。', 'Resolve the current workflow save issue before creating another workflow.'))
        return
      }
      const created = await wfApi.create({ name: plan.name, description: plan.description, graph: clone(plan.graph) })
      setLibrary(prev => ({ ...prev, workflows: [summaryOf(created.workflow), ...prev.workflows] }))
      await loadWorkflow(created.workflow.id)
      setAiOpen(false)
      setAiInitialDocument(undefined)
      notify(L('已创建 AI 工作流', 'AI workflow created'))
    } catch (reason) { setAiApplyError(workflowError(reason)) }
    finally { aiCreateRef.current = false; setPending('') }
  }, [flushBeforeSwitch, loadWorkflow, notify])

  const deleteDependency = useCallback((dependency: { from: string; to: string }) => {
    const current = workflowRef.current
    if (!current) return
    applyGraph({
      ...current.graph,
      tasks: (current.graph.tasks ?? []).map(task => task.id === dependency.to
        ? { ...task, dependsOn: (task.dependsOn ?? []).filter(id => id !== dependency.from) }
        : task),
    })
    setSelectedDependency(null)
    notify(L('已断开依赖', 'Dependency removed'))
  }, [applyGraph, notify])

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      const editing = !!target && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable)
      if (target?.closest('dialog[open]') || document.querySelector('dialog[open]')) return
      if (panel) {
        if (event.key === 'Escape') { event.preventDefault(); setPanel(null) }
        return
      }
      const mod = event.metaKey || event.ctrlKey
      if (mod && event.key.toLowerCase() === 's') { event.preventDefault(); void persist(); return }
      if (editing) return
      if (mod && event.key === 'Enter') { event.preventDefault(); void requestRun(); return }
      if (mod && event.key.toLowerCase() === 'z') { event.preventDefault(); if (event.shiftKey) redo(); else undo(); return }
      if (mod && event.key.toLowerCase() === 'y') { event.preventDefault(); redo(); return }
      if (mod && event.key.toLowerCase() === 'd') { event.preventDefault(); duplicateSelection(); return }
      if (mod && event.key.toLowerCase() === 'a') { event.preventDefault(); if (workflowRef.current) select(workflowRef.current.graph.nodes.map(node => node.id)); return }
      if (event.key === 'Delete' || event.key === 'Backspace') {
        if (target?.closest('button, a, [role="button"], [role="dialog"], [role="tab"], [role="menuitem"], [role="treeitem"]')) return
        if (selectedDependency) { event.preventDefault(); deleteDependency(selectedDependency); return }
        if (selectedTaskId) { event.preventDefault(); deleteTask(selectedTaskId); return }
        if (selectedNodes.length || selectedEdgeId) { event.preventDefault(); deleteSelection() }
        return
      }
      if (event.key === 'Escape') {
        if (railOpen && isNarrowLayout()) {
          setRailOpen(false)
          requestAnimationFrame(() => railToggleRef.current?.focus())
          return
        }
        setSelectedNodes([]); setSelectedEdgeId(null); setSelectedTaskId(''); setSelectedDependency(null)
        setPanel(null); setValidationOpen(false); setModelDialogOpen(false); setConvertOpen(false)
        return
      }
      if (event.key.toLowerCase() === 'n' && !mod) { setPanel(null); setRailTab('nodes'); setRailOpen(true); return }
      if (event.key.toLowerCase() === 'f' && !mod) { fitView(true); return }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [deleteDependency, deleteSelection, deleteTask, duplicateSelection, fitView, panel, persist, railOpen, redo, requestRun, select, selectedDependency, selectedEdgeId, selectedNodes, selectedTaskId, undo])

  const selectedNodeObjects = useMemo(() => workflow?.graph.nodes.filter(node => selectedNodes.includes(node.id)) ?? [], [workflow?.graph.nodes, selectedNodes])
  const selectedNode = selectedNodeObjects.length === 1 ? selectedNodeObjects[0] : undefined
  const selectedEdge = selectedEdgeId ? workflow?.graph.edges.find(edge => edge.id === selectedEdgeId) : undefined
  const tasks = workflow?.graph.tasks ?? []
  const selectedTask = selectedTaskId ? tasks.find(task => task.id === selectedTaskId) : undefined
  const showInspector = inspectorOpen
  const defaultModel = workflow?.graph.settings.defaultModel ?? ''
  const hasDocument = Boolean(workflow?.graph.document?.trim())
  const canSyncRun = Boolean(run && ['succeeded', 'failed', 'cancelled'].includes(run.status) && tasks.length > 0)
  const saveLabel = saving ? L('保存中…', 'Saving…') : saveError ? L('保存失败', 'Save failed') : dirty ? L('有未保存修改', 'Unsaved changes') : L('已保存', 'Saved')

  if (loading && !workflow) return <div className="wf-page wf-loading-page"><div className="wf-loading-card"><WfIcon name="workflow" size={26} /><strong>{L('正在准备 Workflow Studio…', 'Preparing Workflow Studio…')}</strong><span className="wf-loader-bar" /></div></div>
  if (loadError && !workflow) return <div className="wf-page wf-loading-page"><div className="wf-loading-card is-error"><WfIcon name="alert" size={24} /><strong>{L('无法读取工作流', 'Could not load workflows')}</strong><p>{loadError}</p><button type="button" className="wf-btn wf-btn-primary" onClick={() => location.reload()}>{L('重试', 'Retry')}</button></div></div>
  if (!workflow) return null

  return <div className="wf-page" data-testid="workflow-studio">
    <header className="wf-topbar">
      <div className="wf-topbar-left">
        <button ref={railToggleRef} type="button" className={`wf-icon-btn wf-rail-toggle${railOpen ? ' is-on' : ''}`}
          title={railOpen ? L('收起工作流列表', 'Hide workflow list') : L('展开工作流列表', 'Show workflow list')}
          aria-label={railOpen ? L('收起工作流列表', 'Hide workflow list') : L('展开工作流列表', 'Show workflow list')}
          aria-controls="wf-rail-panel" aria-expanded={railOpen} onClick={() => setRailOpen(value => { if (!value) setPanel(null); return !value })}>
          <WfIcon name="panelLeft" size={17} />
        </button>
        <span className="wf-brand-mark"><WfIcon name="workflow" size={17} /></span>
        <div className="wf-title-block">
          <input className="wf-title-input" value={workflow.name} maxLength={120} aria-label={L('工作流名称', 'Workflow name')} onChange={event => patchWorkflow({ name: event.target.value })} onBlur={() => { if (!workflow.name.trim()) patchWorkflow({ name: L('未命名工作流', 'Untitled workflow') }) }} />
          <span className={`wf-save-state${dirty ? ' is-dirty' : ''}${saveError ? ' is-error' : ''}`} title={saveError || undefined}>
            {saving ? <WfIcon name="loader" size={12} className="wf-spin" /> : <span className="wf-save-dot" />}{saveLabel}
            {dirty && !saving && !saveConflict && <button type="button" className="wf-text-btn" onClick={() => void persist()}>{L('立即保存', 'Save now')}</button>}
            {dirty && !saving && saveConflict && <>
              <button type="button" className="wf-text-btn" onClick={() => void discardConflict()}>{L('放弃本地', 'Discard local')}</button>
              <button type="button" className="wf-text-btn wf-danger" onClick={() => void forceSaveLatest()}>{L('覆盖远端', 'Overwrite remote')}</button>
            </>}
          </span>
        </div>
        <button type="button" className={`wf-model-chip${defaultModel ? ' has-model' : ''}`} onClick={() => setModelDialogOpen(true)} title={L('选择工作流模型，或让 AI 根据任务推荐', 'Choose a workflow model or let AI recommend one')}>
          <WfIcon name="cpu" size={14} /><span>{defaultModel || L('未指定工作流模型', 'No workflow model')}</span><small>{L('AI 推荐', 'AI recommend')}</small>
        </button>
      </div>
      <div className="wf-topbar-actions">
        <button type="button" className={`wf-chip ${validation.ok ? 'is-ok' : 'is-error'}`} onClick={() => setValidationOpen(true)} title={L('查看校验结果', 'View validation')}>
          {validation.ok && !validation.warnings.length ? <WfIcon name="check" size={13} /> : <WfIcon name="shieldAlert" size={13} />}
          {validation.ok && !validation.warnings.length ? L('校验通过', 'Valid') : L(`${validation.errors.length} 错误 · ${validation.warnings.length} 提示`, `${validation.errors.length} errors · ${validation.warnings.length} notes`)}
        </button>
        <button type="button" className={`wf-btn wf-btn-ghost${panel === 'board' ? ' is-active' : ''}`} aria-expanded={panel === 'board'} aria-controls="wf-workspace-sheet" onClick={() => togglePanel('board')} title={L('任务看板', 'Task board')}>
          <WfIcon name="tree" size={14} />{L('看板', 'Board')}{tasks.length > 0 && <span className="wf-topbar-count">{tasks.length}</span>}
        </button>
        <button type="button" className={`wf-btn wf-btn-ghost${panel === 'document' ? ' is-active' : ''}`} aria-expanded={panel === 'document'} aria-controls="wf-workspace-sheet" onClick={() => togglePanel('document')} title={L('工作流文档', 'Workflow document')}>
          <WfIcon name="fileCode" size={14} />{L('文档', 'Doc')}{hasDocument && <i className="wf-tab-dot" />}
        </button>
        <button type="button" className="wf-btn wf-btn-ghost" onClick={() => setHistoryOpen(true)}><WfIcon name="history" size={14} />{L('历史', 'History')}</button>
        <button type="button" className="wf-btn wf-btn-ai" onClick={() => openAi(panel === 'document' && workflow.graph.document?.trim() ? 'create' : 'edit', panel === 'document' ? workflow.graph.document : undefined)}><WfIcon name="magic" size={14} />AI {L('生成', 'Build')}</button>
        <button type="button" className="wf-btn wf-btn-primary" disabled={Boolean(pending) || saving} onClick={() => void requestRun()}>
          {pending === 'run' ? <WfIcon name="loader" size={14} className="wf-spin" /> : <WfIcon name="play" size={14} />}{L('运行', 'Run')}<kbd>{RUN_SHORTCUT}</kbd>
        </button>
      </div>
    </header>
    {railOpen && <button type="button" className="wf-rail-scrim" aria-label={L('关闭工作流列表', 'Close workflow list')} onClick={closeRailIfNarrow} />}
    <div className={`wf-layout${railOpen ? '' : ' is-rail-closed'}`}>
      {railOpen && <WorkflowLeftRail
        tab={railTab} onTab={setRailTab} workflows={library.workflows} templates={library.templates}
        currentId={workflow.id} loading={loading}
        onSelect={id => { if (id !== workflow.id) void loadWorkflow(id); closeRailIfNarrow() }}
        onCreate={() => void createBlank()}
        onAiCreate={() => openAi('create')}
        onUseTemplate={id => void useTemplate(id)}
        onDelete={id => void deleteWorkflow(id)}
        onDuplicate={id => void duplicateWorkflow(id)}
        onAddNode={type => { addNode(type); closeRailIfNarrow() }}
      />}
      <main className="wf-stage">
        <div className="wf-stage-body">
          <div className="wf-canvas-wrap">
            <WorkflowCanvas
              graph={workflow.graph} viewport={viewport} layer={layer}
              selectedNodeIds={new Set(selectedNodes)} selectedEdgeId={selectedEdgeId}
              selectedTaskId={selectedTaskId || null} selectedDependency={selectedDependency}
              run={run} now={now}
              onViewport={onViewportChange} onGraph={applyGraph} onGestureStart={onGestureStart}
              onSelectNodes={select} onSelectTask={selectTask} onSelectDependency={selectDependency}
              onAddNode={(type, point) => addNode(type, point)} onAddTask={point => addTask(point)}
              onDeleteTask={deleteTask}
              onOpenPalette={() => { setRailTab('nodes'); setRailOpen(true) }}
              onNotice={notify}
            />
            <div className="wf-layer-switch" role="tablist" aria-label={L('画布图层', 'Canvas layers')}>
              {([
                ['all', L('全部', 'All'), tasks.length + workflow.graph.nodes.length],
                ['plan', L('计划', 'Plan'), tasks.length],
                ['flow', L('流程', 'Flow'), workflow.graph.nodes.length],
              ] as const).map(([id, label, count]) => <button key={id} type="button" role="tab" aria-selected={layer === id}
                className={layer === id ? 'is-active' : ''} onClick={() => setLayer(id)}>
                <span>{label}</span><small>{count}</small>
              </button>)}
            </div>
            <div className="wf-canvas-toolbar" role="toolbar" aria-label={L('画布工具', 'Canvas tools')}>
              <button type="button" title={`${L('撤销', 'Undo')} (${MOD_LABEL}Z)`} disabled={!undoStack.current.length} onClick={undo}><WfIcon name="undo" size={15} /></button>
              <button type="button" title={`${L('重做', 'Redo')} (${REDO_SHORTCUT})`} disabled={!redoStack.current.length} onClick={redo}><WfIcon name="redo" size={15} /></button>
              <span className="wf-toolbar-sep" />
              <button type="button" title={L('缩小', 'Zoom out')} onClick={() => zoomBy(0.86)}><WfIcon name="minus" size={15} /></button>
              <button type="button" title={L('放大', 'Zoom in')} onClick={() => zoomBy(1.16)}><WfIcon name="plus" size={15} /></button>
              <button type="button" title={`${L('适应画布', 'Fit view')} (F)`} onClick={() => fitView(true)}><WfIcon name="fit" size={15} /></button>
              <span className="wf-toolbar-sep" />
              <button type="button" title={L('自动排布', 'Auto layout')} onClick={runAutoLayout}><WfIcon name="layers" size={15} /></button>
              <button type="button" title={L('添加节点', 'Add node')} onClick={() => { setRailTab('nodes'); setRailOpen(true) }}><WfIcon name="plus" size={15} /></button>
              <button type="button" title={L('添加任务', 'Add task')} onClick={() => addTask()}><WfIcon name="tree" size={15} /></button>
              <span className="wf-toolbar-sep" />
              <button type="button" title={L('显示/隐藏属性面板', 'Toggle inspector')} className={inspectorOpen ? 'is-on' : ''} onClick={() => setInspectorOpen(value => !value)}><WfIcon name="panelRight" size={15} /></button>
            </div>
            {selectedDependency && <div className="wf-dep-bar" role="status">
              <span><WfIcon name="branch" size={13} /><bdi>{selectedDependency.from}</bdi><i>→</i><bdi>{selectedDependency.to}</bdi></span>
              <button type="button" className="wf-text-btn wf-danger" onClick={() => deleteDependency(selectedDependency)}><WfIcon name="trash" size={12} />{L('断开依赖', 'Remove')}</button>
              <button type="button" className="wf-icon-btn" aria-label={L('取消选择', 'Clear')} onClick={() => setSelectedDependency(null)}><WfIcon name="x" size={13} /></button>
            </div>}
            {selectedNodeObjects.length > 1 && <div className="wf-multiselect-bar">
              <strong>{selectedNodeObjects.length} {L('个节点已选', 'nodes selected')}</strong>
              {selectedNodes.length === 2 && <button type="button" onClick={connectSelected} title={L('将第一个选中的节点连接到第二个', 'Connect the first selected node to the second')}><WfIcon name="branch" size={13} />{L('连接所选', 'Connect')}</button>}
              <button type="button" onClick={() => alignSelection('left')}>{L('左对齐', 'Align left')}</button>
              <button type="button" onClick={() => alignSelection('top')}>{L('顶对齐', 'Align top')}</button>
              <button type="button" onClick={() => alignSelection('horizontal')}>{L('水平分布', 'Distribute')}</button>
              <button type="button" onClick={groupSelection}><WfIcon name="layers" size={13} />{L('分组', 'Group')}</button>
              <button type="button" onClick={duplicateSelection}><WfIcon name="copy" size={13} />{L('复制', 'Duplicate')}</button>
              <button type="button" className="wf-danger" onClick={deleteSelection}><WfIcon name="trash" size={13} />{L('删除', 'Delete')}</button>
            </div>}
          </div>
          {panel && <>
            <div className="wf-sheet-scrim" onClick={() => setPanel(null)} aria-hidden="true" />
            <section id="wf-workspace-sheet" className={`wf-sheet is-${panel}`} data-testid={panel === 'board' ? 'wf-board-sheet' : 'wf-doc-sheet'}
              role="dialog" aria-modal="false" aria-label={panel === 'board' ? L('任务看板', 'Task board') : L('工作流文档', 'Workflow document')}>
              <header className="wf-sheet-head">
                <div><span className="wf-sheet-icon"><WfIcon name={panel === 'board' ? 'tree' : 'fileCode'} size={15} /></span>
                  <strong>{panel === 'board' ? L('任务看板', 'Task board') : L('工作流文档', 'Workflow document')}</strong></div>
                <button ref={panelCloseRef} type="button" className="wf-icon-btn" onClick={() => setPanel(null)} aria-label={L('关闭', 'Close')}><WfIcon name="x" size={15} /></button>
              </header>
              <div className="wf-sheet-body">
                {panel === 'board' && <TaskWorkspace
                  workflow={workflow} mode={taskView}
                  onMode={mode => { setTaskView(mode); if (mode === 'dependency') { setPanel(null); setLayer('all') } }}
                  selectedTaskId={selectedTaskId}
                  onSelectTask={id => selectTask(id)}
                  onTasksChange={updateTasks} onAddTask={() => addTask()}
                  onAiGenerate={() => openAi('edit')}
                  onAssessDifficulty={() => void runTaskAi('assess')}
                  onSuggestDependencies={() => void runTaskAi('dependencies')}
                  onSyncRun={syncTasksFromRun} canSyncRun={canSyncRun} busy={pending} run={run}
                  models={models} planModel={planModel} onPlanModelChange={setPlanModel}
                />}
                {panel === 'document' && <DocumentPanel
                  workflow={workflow} busy={pending}
                  onDocumentChange={updateDocument}
                  onAiGenerate={() => openAi('create', workflow.graph.document)}
                  onOpenConvert={() => setConvertOpen(true)}
                />}
              </div>
            </section>
          </>}
          {showInspector && <aside className="wf-inspector-pane">
            {selectedNodeObjects.length > 1 ? <MultiSelectInspector count={selectedNodeObjects.length} onConnect={selectedNodes.length === 2 ? connectSelected : undefined} onDuplicate={duplicateSelection} onGroup={groupSelection} onDelete={deleteSelection} onClose={() => select([])} /> : <WorkflowInspector
              workflow={workflow}
              node={selectedNode}
              edge={selectedEdge}
              task={selectedTask}
              models={models} tools={tools} workspaces={workspaces}
              onClose={() => setInspectorOpen(false)}
              onNodeChange={patch => selectedNode && updateNode(selectedNode.id, patch)}
              onEdgeChange={patch => selectedEdge && updateEdge(selectedEdge.id, patch)}
              onWorkflowChange={patch => { if (patch.name !== undefined || patch.description !== undefined) patchWorkflow({ name: patch.name, description: patch.description }); if (patch.variables !== undefined || patch.settings !== undefined) updateWorkflowGraph(patch) }}
              onDeleteNode={() => selectedNode && deleteNode(selectedNode.id)}
              onDeleteEdge={() => selectedEdge && deleteEdge(selectedEdge.id)}
              onTaskChange={patch => selectedTask && updateTask(selectedTask.id, patch)}
              onDeleteTask={() => selectedTask && deleteTask(selectedTask.id)}
              onOpenModelDialog={() => setModelDialogOpen(true)}
            />}
          </aside>}
          {dockOpen && run && <RunDock run={run} workflow={workflow} now={now} busy={pending === 'retry'} onClose={() => setDockOpen(false)}
            onCancel={() => void cancelRun()} onRetry={() => void retryRun()} onApprove={(approved, note) => void approveRun(approved, note)} />}
          {toast && <div className="wf-toast" role="status">{toast}</div>}
        </div>
      </main>
    </div>
    {runInputOpen && <RunInputDialog workflow={workflow} busy={pending === 'run'} onClose={() => setRunInputOpen(false)} onStart={input => void startRun(input)} />}
    <AiDialog open={aiOpen} workflow={workflow} models={models} defaultMode={aiDefaultMode} initialDocument={aiInitialDocument} planModel={planModel} onPlanModelChange={setPlanModel}
      applying={pending === 'ai-create'} applyError={aiApplyError}
      onClearApplyError={() => setAiApplyError('')}
      onClose={() => { setAiOpen(false); setAiInitialDocument(undefined); setAiApplyError('') }}
      onApply={plan => applyAiPlan({ ...plan, graph: { ...plan.graph, viewport } })} onCreate={plan => void createFromAiPlan(plan)} />
    <HistoryDialog open={historyOpen} runs={runs} onClose={() => setHistoryOpen(false)} onLoad={id => void openHistoryRun(id)} />
    <ValidationDialog open={validationOpen} errors={validation.errors} warnings={validation.warnings} onClose={() => setValidationOpen(false)} />
    <WorkflowModelDialog open={modelDialogOpen} workflow={workflow} models={models} planModel={planModel} onPlanModelChange={setPlanModel} onClose={() => setModelDialogOpen(false)} onApply={applyDefaultModel} />
    <TextToMarkdownDialog open={convertOpen} existingDocument={workflow.graph.document ?? ''} onClose={() => setConvertOpen(false)} onApply={applyConvertedDocument} />
  </div>
}

function MultiSelectInspector({ count, onConnect, onDuplicate, onGroup, onDelete, onClose }: { count: number; onConnect?(): void; onDuplicate(): void; onGroup(): void; onDelete(): void; onClose(): void }) {
  return <div className="wf-inspector wf-multi-inspector">
    <div className="wf-inspector-head">
      <span className="wf-node-icon wf-tone-indigo"><WfIcon name="layers" size={18} /></span>
      <div><h2>{count} {L('个节点', 'nodes')}</h2></div>
      <button type="button" className="wf-icon-btn" onClick={onClose}><WfIcon name="x" size={15} /></button>
    </div>
    <div className="wf-multi-actions">
      {onConnect && <button type="button" className="wf-btn wf-btn-ghost" onClick={onConnect}><WfIcon name="branch" size={14} />{L('连接所选节点', 'Connect selected nodes')}</button>}
      <button type="button" className="wf-btn wf-btn-ghost" onClick={onGroup}><WfIcon name="layers" size={14} />{L('创建分组', 'Group selection')}</button>
      <button type="button" className="wf-btn wf-btn-ghost" onClick={onDuplicate}><WfIcon name="copy" size={14} />{L('复制节点', 'Duplicate nodes')}</button>
      <button type="button" className="wf-btn wf-btn-ghost wf-danger" onClick={onDelete}><WfIcon name="trash" size={14} />{L('删除所选', 'Delete selection')}</button>
    </div>
    <p className="wf-help">{L('拖动任一选中节点可整体移动。在画布空白处拖拽可框选更多节点。', 'Drag any selected node to move the group. Drag on empty canvas to marquee-select.')}</p>
  </div>
}
