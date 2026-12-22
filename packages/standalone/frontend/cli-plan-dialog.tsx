import { useEffect, useMemo, useRef, useState } from 'react'
import type { DragEvent as ReactDragEvent } from 'react'
import { WorkbenchDialog } from './components/workbench-dialog'
import { Badge, Button } from './components/ui'
import { management } from './management'
import { getLocale, t } from './i18n.mjs'
import { workflowError } from './workflows/api'
import { TASK_DIFFICULTY_LABEL, TASK_STATUS_LABEL, taskCounts } from './workflows/task-utils'
import type { AiPlan, TaskDifficulty, WorkflowModel, WorkflowTask } from './workflows/types'
import {
  AlertCircle, ArrowLeft, Blocks, Check, Copy, Cpu, FileText, GitBranch, Loader2, LoaderCircle,
  ShieldCheck, Sparkles, Terminal, Upload, UserCheck, WandSparkles, Workflow, X,
} from './system/icons'

export interface CliPlanClient {
  id: string
  name: string
  installed: boolean
  cwd: string
  model: string
  mode: 'gateway' | 'native'
  running?: boolean
  nativeOnly?: boolean
}

const NODE_W = 196
const NODE_H = 82
const DIFFICULTY_ORDER: TaskDifficulty[] = ['easy', 'medium', 'hard', 'expert']

function layoutDependencyPreview(tasks: WorkflowTask[]) {
  const byId = new Map(tasks.map(task => [task.id, task]))
  const indegree = new Map(tasks.map(task => [task.id, 0]))
  const outgoing = new Map<string, string[]>(tasks.map(task => [task.id, []]))
  for (const task of tasks) {
    for (const dependency of task.dependsOn ?? []) {
      if (!byId.has(dependency)) continue
      indegree.set(task.id, (indegree.get(task.id) ?? 0) + 1)
      outgoing.get(dependency)!.push(task.id)
    }
  }
  const queue = tasks.filter(task => indegree.get(task.id) === 0).map(task => task.id)
  const order: string[] = []
  while (queue.length) {
    const id = queue.shift()!
    order.push(id)
    for (const next of outgoing.get(id) ?? []) {
      const remaining = (indegree.get(next) ?? 0) - 1
      indegree.set(next, remaining)
      if (remaining === 0) queue.push(next)
    }
  }
  for (const task of tasks) if (!order.includes(task.id)) order.push(task.id)
  const levels = new Map<string, number>()
  for (const id of order) {
    const task = byId.get(id)!
    levels.set(id, (task.dependsOn ?? []).reduce((maximum, dependency) => Math.max(maximum, (levels.get(dependency) ?? -1) + 1), 0))
  }
  const rows = new Map<number, number>()
  const positions = new Map<string, { x: number; y: number }>()
  for (const task of tasks) {
    const level = levels.get(task.id) ?? 0
    const row = rows.get(level) ?? 0
    rows.set(level, row + 1)
    positions.set(task.id, { x: 18 + level * (NODE_W + 42), y: 18 + row * (NODE_H + 22) })
  }
  return {
    positions,
    width: Math.max(320, ...tasks.map(task => (positions.get(task.id)?.x ?? 0) + NODE_W + 18)),
    height: Math.max(150, ...tasks.map(task => (positions.get(task.id)?.y ?? 0) + NODE_H + 18)),
  }
}

function dependencyPath(sourceX: number, sourceY: number, targetX: number, targetY: number) {
  const delta = Math.max(26, Math.abs(targetX - sourceX) * 0.45)
  return `M ${sourceX} ${sourceY} C ${sourceX + delta} ${sourceY}, ${targetX - delta} ${targetY}, ${targetX} ${targetY}`
}

function DependencyPreview({ tasks }: { tasks: WorkflowTask[] }) {
  const layout = useMemo(() => layoutDependencyPreview(tasks), [tasks])
  const byId = useMemo(() => new Map(tasks.map(task => [task.id, task])), [tasks])
  const [hovered, setHovered] = useState('')
  const [selected, setSelected] = useState('')
  const focus = hovered || selected
  const linked = useMemo(() => {
    if (!focus) return null
    const set = new Set<string>([focus])
    for (const dependency of byId.get(focus)?.dependsOn ?? []) set.add(dependency)
    for (const task of tasks) if (task.dependsOn?.includes(focus)) set.add(task.id)
    return set
  }, [focus, tasks, byId])
  if (!tasks.length) return null
  return <div className="wb-plan-graph-wrap" data-testid="wb-plan-dependency-preview">
    <div className="wb-plan-section-head">
      <strong><GitBranch size={15} />{t('ag.planDependencyMap')}</strong>
      <span className="wb-plan-graph-hint">{t('ag.planGraphHint')}</span>
    </div>
    <div className="wb-plan-graph-legend">
      <span><i className="wb-plan-legend-line" />{t('ag.planDepFlow')}</span>
      {DIFFICULTY_ORDER.map(difficulty => <span key={difficulty}><i className={`wb-plan-legend-dot is-${difficulty}`} />{TASK_DIFFICULTY_LABEL[difficulty]}</span>)}
    </div>
    <div className="wb-plan-graph-scroll">
      <div className="wb-plan-graph" style={{ width: layout.width, height: layout.height }}>
        <svg className="wb-plan-edges" width={layout.width} height={layout.height} aria-hidden="true">
          <defs>
            <marker id="wb-plan-arrow" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" /></marker>
            <marker id="wb-plan-arrow-active" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" /></marker>
          </defs>
          {tasks.flatMap(target => (target.dependsOn ?? []).map(sourceId => {
            const source = layout.positions.get(sourceId)
            const destination = layout.positions.get(target.id)
            if (!source || !destination) return null
            const active = focus === sourceId || focus === target.id
            return <path key={`${sourceId}:${target.id}`} d={dependencyPath(source.x + NODE_W, source.y + NODE_H / 2, destination.x, destination.y + NODE_H / 2)}
              className={`wb-plan-edge${active ? ' is-active' : ''}${focus && !active ? ' is-dim' : ''}`}
              markerEnd={active ? 'url(#wb-plan-arrow-active)' : 'url(#wb-plan-arrow)'} />
          }))}
        </svg>
        {tasks.map(task => {
          const position = layout.positions.get(task.id)!
          return <button type="button" key={task.id}
            className={`wb-plan-node is-${task.difficulty}${focus === task.id ? ' is-focus' : ''}${linked && !linked.has(task.id) ? ' is-dim' : ''}`}
            style={{ left: position.x, top: position.y, width: NODE_W, height: NODE_H }}
            onClick={() => setSelected(current => current === task.id ? '' : task.id)}
            onMouseEnter={() => setHovered(task.id)} onMouseLeave={() => setHovered('')} onBlur={() => setHovered('')}>
            <span className="wb-plan-node-top">
              <span className={`wb-plan-diff is-${task.difficulty}`}>{TASK_DIFFICULTY_LABEL[task.difficulty]} <b>{task.difficultyScore}</b></span>
              <code>{task.id}</code>
            </span>
            <strong>{task.title}</strong>
            <span className="wb-plan-node-foot">
              <span className={`wb-plan-status is-${task.status}`}>{TASK_STATUS_LABEL[task.status]}</span>
              {(task.dependsOn?.length ?? 0) > 0 && <span><GitBranch size={11} />{task.dependsOn.length}</span>}
              {task.nodeIds?.length ? <span><Workflow size={11} />{task.nodeIds.length}</span> : null}
            </span>
          </button>
        })}
      </div>
    </div>
  </div>
}

function buildMcpInstruction(prompt: string, documentText: string) {
  const english = getLocale() === 'en'
  const goal = prompt.trim()
  const document = documentText.trim()
  if (!goal && !document) return ''
  if (english) {
    return [
      'Use the OFM MCP tool ofm-workflows/plan to create an editable AI workflow and save it to Workflow Studio.',
      goal ? `\nGoal:\n${goal}` : '',
      document ? `\nMarkdown document:\n${document}` : '',
      '\nRequirements: produce 3-14 workflow nodes, a Markdown requirements/acceptance document, and 1-24 tasks with difficulty (easy/medium/hard/expert), difficultyScore and an acyclic dependency DAG. Use a workflow default model or leave node models empty so they inherit it. After saving, summarise the workflow name, tasks and dependencies.',
    ].filter(Boolean).join('\n')
  }
  return [
    '请使用 OFM MCP 工具 ofm-workflows/plan 生成一个可编辑的 AI 工作流，并保存到 Workflow Studio。',
    goal ? `\n任务目标：\n${goal}` : '',
    document ? `\nMarkdown 文档：\n${document}` : '',
    '\n要求：生成 3-14 个流程节点、Markdown 需求与验收文档，并把工作拆成 1-24 个带难度（easy/medium/hard/expert）、难度分数和 acyclic 依赖关系的任务；设置工作流默认模型或保持节点模型为空以继承默认模型。保存后汇总工作流名称、任务和依赖关系。',
  ].filter(Boolean).join('\n')
}

export function CliPlanDialog({ client, models, mcpConfigured, mcpBusy, onConfigureMcp, copy, onCreated, onClose }: {
  client: CliPlanClient
  models: WorkflowModel[]
  mcpConfigured: boolean
  mcpBusy?: boolean
  onConfigureMcp(enabled: boolean): Promise<void>
  copy(value: string): Promise<void>
  onCreated(workflowId: string): void
  onClose(): void
}) {
  const [mode, setMode] = useState<'cli' | 'mcp'>('cli')
  const [model, setModelState] = useState(() => {
    try { return window.localStorage?.getItem('ofm-workflow-plan-model') || client.model || '' } catch { return client.model || '' }
  })
  const [prompt, setPrompt] = useState('')
  const [documentText, setDocumentText] = useState('')
  const [documentName, setDocumentName] = useState('')
  const [draggingFile, setDraggingFile] = useState(false)
  const [busy, setBusy] = useState(false)
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState('')
  const [plan, setPlan] = useState<AiPlan>()
  const [usedModel, setUsedModel] = useState('')
  const [usedCli, setUsedCli] = useState('')
  const [copied, setCopied] = useState(false)
  const controller = useRef<AbortController | undefined>(undefined)
  const fileInput = useRef<HTMLInputElement | null>(null)
  const copiedTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)

  useEffect(() => () => {
    controller.current?.abort()
    if (copiedTimer.current) clearTimeout(copiedTimer.current)
  }, [])
  useEffect(() => { setCopied(false) }, [prompt, documentText])

  const suggestions = [t('ag.planSuggestion1'), t('ag.planSuggestion2'), t('ag.planSuggestion3')]
  const canGenerate = Boolean(prompt.trim() || documentText.trim())
  const setModel = (value: string) => {
    setModelState(value)
    try {
      if (value) window.localStorage?.setItem('ofm-workflow-plan-model', value)
      else window.localStorage?.removeItem('ofm-workflow-plan-model')
    } catch { /* Preference persistence is optional. */ }
  }
  const instruction = useMemo(() => buildMcpInstruction(prompt, documentText), [prompt, documentText])
  const tasks = plan?.graph.tasks ?? []
  const counts = useMemo(() => taskCounts(tasks), [tasks])
  const dependencyCount = tasks.reduce((sum, task) => sum + (task.dependsOn?.length ?? 0), 0)
  const difficultyCounts = tasks.reduce<Record<string, number>>((accumulator, task) => {
    accumulator[task.difficulty] = (accumulator[task.difficulty] ?? 0) + 1
    return accumulator
  }, {})

  const importDocument = async (file?: File | null) => {
    if (!file) return
    setError('')
    if (file.size > 256 * 1024) { setError(t('ag.planErrorFileSize')); return }
    try {
      const text = await file.text()
      if (text.includes('\u0000')) throw new Error('binary')
      setDocumentText(text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'))
      setDocumentName(file.name)
    } catch { setError(t('ag.planErrorFileRead')) }
  }

  const onDrop = (event: ReactDragEvent<HTMLDivElement>) => {
    event.preventDefault()
    setDraggingFile(false)
    if (busy) return
    const file = event.dataTransfer.files?.[0]
    if (file) void importDocument(file)
  }

  const cancelGenerate = () => {
    controller.current?.abort()
    controller.current = undefined
    setBusy(false)
  }

  const generate = async () => {
    if (busy) return
    if (!canGenerate) { setError(t('ag.planErrorPrompt')); return }
    const abort = new AbortController()
    controller.current = abort
    setBusy(true); setError(''); setPlan(undefined); setCopied(false)
    try {
      const result = await management<{ plan: AiPlan; model: string; cli?: string }>('/local-hub/workflow-ai/cli-plan', {
        clientId: client.id,
        prompt: prompt.trim(),
        ...(model ? { model } : {}),
        ...(documentText.trim() ? { document: documentText } : {}),
        mode: 'create',
      }, abort.signal, { timeoutMs: 360000 })
      if (abort.signal.aborted) return
      if (!result?.plan?.graph) throw new Error(t('ag.planErrorInvalid'))
      setPlan(result.plan); setUsedModel(result.model || ''); setUsedCli(result.cli || client.name)
    } catch (reason) {
      if (!abort.signal.aborted) setError(workflowError(reason))
    } finally {
      if (controller.current === abort) { controller.current = undefined; setBusy(false) }
    }
  }

  const createWorkflow = async () => {
    if (!plan || creating) return
    setCreating(true); setError('')
    try {
      const created = await management<{ workflow: { id: string } }>('/local-hub/workflows', {
        name: plan.name, description: plan.description, graph: plan.graph,
      })
      onCreated(created.workflow.id)
    } catch (reason) {
      setError(workflowError(reason))
      setCreating(false)
    }
  }

  const configureMcp = async (enabled: boolean) => {
    setError('')
    try { await onConfigureMcp(enabled) }
    catch (reason) { setError(workflowError(reason)) }
  }

  const copyInstruction = async () => {
    if (!instruction) { setError(t('ag.planMcpNeedPrompt')); return }
    if (!mcpConfigured) { setError(t('ag.planMcpNeedConfigure')); return }
    try {
      await copy(instruction)
      setCopied(true); setError('')
      if (copiedTimer.current) clearTimeout(copiedTimer.current)
      copiedTimer.current = setTimeout(() => setCopied(false), 2200)
    } catch { setError(t('ag.mcpFailed')) }
  }

  const busyDialog = busy || creating || Boolean(mcpBusy)

  return <WorkbenchDialog title={t('ag.planTitle')} onClose={onClose} busy={busy || creating} className="wb-plan-dialog">
    <div className="wb-plan-body">
      {!plan ? <>
        <div className="wb-plan-intro">
          <span className={`wb-plan-intro-icon${mode === 'mcp' ? ' is-mcp' : ''}`}>{mode === 'cli' ? <WandSparkles size={20} /> : <Blocks size={20} />}</span>
          <div>
            <strong>{client.name} · {mode === 'cli' ? t('ag.planModeCli') : t('ag.planModeMcp')}</strong>
            <p>{mode === 'cli' ? t.format('ag.planIntroCli', { name: client.name }) : t('ag.planIntroMcp')}</p>
          </div>
        </div>
        <div className="wb-segments wb-plan-modes" role="tablist" aria-label={t('ag.planTitle')}>
          <button type="button" role="tab" aria-selected={mode === 'cli'} aria-pressed={mode === 'cli'} disabled={busyDialog} onClick={() => { setMode('cli'); setError('') }}><Terminal size={14} />{t('ag.planModeCli')}</button>
          <button type="button" role="tab" aria-selected={mode === 'mcp'} aria-pressed={mode === 'mcp'} disabled={busyDialog} onClick={() => { setMode('mcp'); setError('') }}><Blocks size={14} />{t('ag.planModeMcp')}</button>
        </div>

        <label className="wb-plan-field">
          <span className="wb-plan-label">{t('ag.planGoal')}</span>
          <textarea className="wb-plan-prompt" rows={5} maxLength={8000} value={prompt} autoFocus disabled={busy}
            placeholder={t('ag.planGoalPlaceholder')}
            onChange={event => setPrompt(event.target.value)}
            onKeyDown={event => { if (mode === 'cli' && (event.metaKey || event.ctrlKey) && event.key === 'Enter') void generate() }} />
        </label>
        <div className="wb-plan-suggestions">
          {suggestions.map(suggestion => <button type="button" key={suggestion} disabled={busy} onClick={() => setPrompt(suggestion)}>{suggestion}</button>)}
        </div>

        <div className={`wb-plan-doc${draggingFile ? ' is-dragging' : ''}`}
          onDragOver={event => { event.preventDefault(); if (!busy) setDraggingFile(true) }}
          onDragLeave={() => setDraggingFile(false)} onDrop={onDrop}>
          <div className="wb-plan-doc-head">
            <span><FileText size={15} />{t('ag.planDoc')}</span>
            <small>{documentText ? `${documentName || t('ag.planDoc')} · ${documentText.length.toLocaleString()} chars` : t('ag.planDocHint')}</small>
          </div>
          <input ref={fileInput} type="file" hidden accept=".md,.markdown,text/markdown,text/plain"
            onChange={event => { void importDocument(event.target.files?.[0]); event.target.value = '' }} />
          <div className="wb-plan-doc-actions">
            <Button variant="outline" disabled={busy} onClick={() => fileInput.current?.click()}><Upload size={14} />{t('ag.planImportMd')}</Button>
            {documentText && <button type="button" className="wb-plan-text-btn" disabled={busy} onClick={() => { setDocumentText(''); setDocumentName('') }}><X size={13} />{t('ag.planRemoveDoc')}</button>}
          </div>
        </div>

        {mode === 'cli' ? <>
          <div className="wb-plan-model-row">
            <label className="wb-plan-field">
              <span className="wb-plan-label">{t('ag.planModel')}</span>
              <select className="wb-plan-select" value={model} disabled={busy} onChange={event => setModel(event.target.value)}>
                <option value="">{t('ag.planAutoModel')}</option>
                {model && !models.some(row => row.id === model) && <option value={model}>{model}</option>}
                {models.map(row => <option key={row.id} value={row.id}>{row.id}{row.contextWindow ? ` · ${Math.round(row.contextWindow / 1000)}k` : ''}</option>)}
              </select>
            </label>
            <Badge tone="neutral"><Terminal size={12} />{client.name}</Badge>
            {models.length === 0 && <p className="wb-plan-hint is-warn"><AlertCircle size={14} />{t('ag.planNoModels')}</p>}
          </div>
          {busy && <div className="wb-plan-progress" role="status">
            <span className="wb-plan-progress-icon"><LoaderCircle size={18} /></span>
            <div><strong>{t.format('ag.planGenerating', { name: client.name })}</strong><p>{t('ag.planGeneratingHint')}</p></div>
            <Button variant="outline" onClick={cancelGenerate}><X size={14} />{t('ag.planCancel')}</Button>
          </div>}
          {error && <p className="wb-plan-error" role="alert"><AlertCircle size={15} />{error}</p>}
          <div className="wb-plan-actions">
            <Button variant="outline" disabled={busy} onClick={onClose}>{t('action.cancel')}</Button>
            <Button disabled={busy || !canGenerate || models.length === 0} busy={busy} onClick={() => void generate()}>
              <WandSparkles size={15} />{busy ? t.format('ag.planGenerating', { name: client.name }) : t('ag.planGenerate')}
            </Button>
          </div>
        </> : <>
          <div className={`wb-plan-mcp-card${mcpConfigured ? ' is-ready' : ''}`}>
            <div className="wb-plan-mcp-head">
              <span className="wb-plan-mcp-icon">{mcpConfigured ? <Check size={18} /> : <Blocks size={18} />}</span>
              <div>
                <strong>{t('ag.planMcpCardTitle')}</strong>
                <p>{t('ag.planMcpCardBody')}</p>
              </div>
              <Badge tone={mcpConfigured ? 'success' : 'neutral'} dot={mcpConfigured}>{mcpConfigured ? t('ag.planMcpReady') : t('ag.mcpNotConfigured')}</Badge>
            </div>
            <div className="wb-plan-mcp-meta">
              <span><ShieldCheck size={13} />{t('ag.mcpConfigured')}: {client.id}</span>
              {client.mode !== 'gateway' && <span className="is-warn"><AlertCircle size={13} />{t('ag.planMcpAttachNotice')}</span>}
            </div>
            {!client.installed && <p className="wb-plan-hint is-warn"><AlertCircle size={14} />{t('ag.planMcpNeedInstall')}</p>}
            {client.running && <p className="wb-plan-hint is-warn"><AlertCircle size={14} />{t('ag.planMcpNeedStop')}</p>}
            <div className="wb-plan-mcp-actions">
              <Button variant={mcpConfigured ? 'outline' : 'default'} busy={Boolean(mcpBusy)} disabled={!client.installed || Boolean(client.running)}
                onClick={() => void configureMcp(true)}>
                {mcpBusy ? <Loader2 size={14} className="wb-plan-spin" /> : <Blocks size={14} />}
                {mcpBusy ? t('ag.planMcpInstall') : mcpConfigured ? t('ag.planMcpReconfigure') : t('ag.planMcpConfigure')}
              </Button>
              {mcpConfigured && <button type="button" className="wb-plan-text-btn is-danger" disabled={Boolean(mcpBusy) || Boolean(client.running)} onClick={() => void configureMcp(false)}>{t('ag.mcpDisable')}</button>}
            </div>
          </div>
          <div className="wb-plan-instruction-block">
            <div className="wb-plan-instruction-head">
              <span>{t('ag.planMcpInstruction')}</span>
              <small>{t.format('ag.planMcpInstructionHint', { name: client.name })}</small>
            </div>
            <pre className="wb-plan-instruction" data-testid="wb-plan-mcp-instruction">{instruction || t('ag.planMcpNeedPrompt')}</pre>
          </div>
          {error && <p className="wb-plan-error" role="alert"><AlertCircle size={15} />{error}</p>}
          <div className="wb-plan-actions">
            <Button variant="outline" disabled={busyDialog} onClick={onClose}>{t('action.close')}</Button>
            <Button disabled={busyDialog || !instruction || !mcpConfigured} onClick={() => void copyInstruction()}>
              {copied ? <Check size={15} /> : <Copy size={15} />}{copied ? t('ag.planMcpCopied') : t('ag.planMcpCopy')}
            </Button>
          </div>
        </>}
      </> : <>
        <div className="wb-plan-preview-head">
          <span className="wb-plan-preview-icon"><Sparkles size={20} /></span>
          <div>
            <span className="wb-plan-overline">{t('ag.planPreview')}</span>
            <h3>{plan.name}</h3>
            {plan.description && <p>{plan.description}</p>}
          </div>
          <div className="wb-plan-preview-badges">
            <Badge tone="blue"><Terminal size={12} />{usedCli || client.name}</Badge>
            {usedModel && <Badge tone="neutral"><Cpu size={12} />{usedModel}</Badge>}
          </div>
        </div>
        {plan.explanation && <p className="wb-plan-explanation">{plan.explanation}</p>}
        <div className="wb-plan-metrics">
          <span><Workflow size={14} /><b>{plan.graph.nodes.length}</b>{t('ag.planNodes').replace('{n} ', '')}</span>
          <span><GitBranch size={14} /><b>{plan.graph.edges.length}</b>{t('ag.planEdges').replace('{n} ', '')}</span>
          <span><UserCheck size={14} /><b>{counts.total}</b>{t('ag.planTasks').replace('{n} ', '')}</span>
          <span><ShieldCheck size={14} /><b>{dependencyCount}</b>{t('ag.planDeps').replace('{n} ', '')}</span>
          <div className="wb-plan-difficulty-summary">
            {DIFFICULTY_ORDER.filter(difficulty => difficultyCounts[difficulty]).map(difficulty =>
              <span key={difficulty} className={`wb-plan-diff is-${difficulty}`}>{TASK_DIFFICULTY_LABEL[difficulty]} {difficultyCounts[difficulty]}</span>)}
          </div>
        </div>
        <DependencyPreview tasks={tasks} />
        {tasks.length > 0 && <div className="wb-plan-tasks">
          <div className="wb-plan-section-head"><strong><UserCheck size={15} />{t('ag.planTaskDetails')}</strong><span>{t('ag.planTasks').replace('{n}', String(tasks.length))}</span></div>
          <div className="wb-plan-task-list">
            {tasks.map(task => <div className="wb-plan-task-row" key={task.id}>
              <span className={`wb-plan-diff is-${task.difficulty}`}>{TASK_DIFFICULTY_LABEL[task.difficulty]} <b>{task.difficultyScore}</b></span>
              <div>
                <strong>{task.title}</strong>
                <small>{task.description || task.difficultyReason || '—'}</small>
                {(task.dependsOn?.length ?? 0) > 0 && <span className="wb-plan-task-deps"><GitBranch size={11} />{t('ag.planDependsOn')}: {task.dependsOn.join(', ')}</span>}
                {task.acceptance && <span className="wb-plan-task-accept"><Check size={11} />{t('ag.planAcceptance')}: {task.acceptance}</span>}
              </div>
              <span className={`wb-plan-status is-${task.status}`}>{TASK_STATUS_LABEL[task.status]}</span>
            </div>)}
          </div>
        </div>}
        {plan.graph.document && <details className="wb-plan-md">
          <summary><FileText size={14} />{t('ag.planDocument')}</summary>
          <pre>{plan.graph.document}</pre>
        </details>}
        <div className="wb-plan-node-list">
          <div className="wb-plan-section-head"><strong><Workflow size={15} />{t('ag.planNodesList')}</strong><span>{plan.graph.nodes.length}</span></div>
          <div className="wb-plan-node-chips">
            {plan.graph.nodes.map(node => <span key={node.id}><code>{node.id}</code><strong>{node.name}</strong><small>{node.type}</small></span>)}
          </div>
        </div>
        {error && <p className="wb-plan-error" role="alert"><AlertCircle size={15} />{error}</p>}
        <div className="wb-plan-actions">
          <Button variant="outline" disabled={creating} onClick={() => { setPlan(undefined); setError('') }}><ArrowLeft size={14} />{t('ag.planBack')}</Button>
          <Button busy={creating} disabled={creating} onClick={() => void createWorkflow()}>
            {creating ? <Loader2 size={14} className="wb-plan-spin" /> : <Workflow size={15} />}
            {creating ? t('ag.planCreating') : t('ag.planCreate')}
          </Button>
        </div>
      </>}
    </div>
  </WorkbenchDialog>
}
