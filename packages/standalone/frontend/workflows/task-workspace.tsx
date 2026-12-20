import { useMemo, useState } from 'react'
import type { DragEvent as ReactDragEvent } from 'react'
import { L } from './catalog'
import { WfIcon } from './icons'
import { collectTaskLive, formatTokens, shortModel, toolChips } from './live-format'
import {
  TASK_DIFFICULTY_LABEL, TASK_STATUSES, TASK_STATUS_LABEL, layoutTasks, taskCounts, taskDependents,
} from './task-utils'
import type { TaskStatus, Workflow, WorkflowModel, WorkflowRun, WorkflowTask } from './types'

const TASK_W = 244
const TASK_H = 104

interface TaskWorkspaceProps {
  workflow: Workflow
  mode: 'dependency' | 'board'
  onMode(mode: 'dependency' | 'board'): void
  selectedTaskId: string
  onSelectTask(id: string): void
  onTasksChange(tasks: WorkflowTask[]): void
  onAddTask(): void
  onAiGenerate(): void
  onAssessDifficulty(): void
  onSuggestDependencies(): void
  onSyncRun(): void
  canSyncRun: boolean
  busy: string
  run?: WorkflowRun | null
  models: WorkflowModel[]
  planModel: string
  onPlanModelChange(model: string): void
  now?: number
}

const difficultyTone = (difficulty: string) => difficulty === 'easy' ? 'easy' : difficulty === 'hard' ? 'hard' : difficulty === 'expert' ? 'expert' : 'medium'
const statusIcon = (status: TaskStatus) => status === 'done' ? 'check' : status === 'pending_acceptance' ? 'userCheck' : status === 'blocked' ? 'alert' : status === 'in_progress' ? 'loader' : 'clock'

function edgePath(source: WorkflowTask, target: WorkflowTask) {
  const sx = (source.position?.x ?? 0) + TASK_W
  const sy = (source.position?.y ?? 0) + TASK_H / 2
  const tx = target.position?.x ?? 0
  const ty = (target.position?.y ?? 0) + TASK_H / 2
  const delta = Math.max(48, Math.abs(tx - sx) * 0.46)
  return `M ${sx} ${sy} C ${sx + delta} ${sy}, ${tx - delta} ${ty}, ${tx} ${ty}`
}

export function TaskWorkspace({
  workflow, mode, onMode, selectedTaskId, onSelectTask, onTasksChange, onAddTask,
  onAiGenerate, onAssessDifficulty, onSuggestDependencies, onSyncRun, canSyncRun, busy, run,
  models, planModel, onPlanModelChange, now = Date.now(),
}: TaskWorkspaceProps) {
  const tasks = workflow.graph.tasks ?? []
  const counts = useMemo(() => taskCounts(tasks), [tasks])
  const positioned = useMemo(() => layoutTasks(tasks), [tasks])
  const byId = useMemo(() => new Map(positioned.map(task => [task.id, task])), [positioned])
  const [hovered, setHovered] = useState('')
  const [dragging, setDragging] = useState('')
  const [dropTarget, setDropTarget] = useState<TaskStatus | ''>('')

  const moveTask = (taskId: string, status: TaskStatus) => {
    if (!tasks.some(task => task.id === taskId)) return
    const current = tasks.find(task => task.id === taskId)
    if (!current || current.status === status) return
    onTasksChange(tasks.map(task => task.id === taskId ? { ...task, status } : task))
  }
  const graphWidth = Math.max(760, ...positioned.map(task => (task.position?.x ?? 0) + TASK_W + 72))
  const graphHeight = Math.max(420, ...positioned.map(task => (task.position?.y ?? 0) + TASK_H + 88))

  const renderCard = (task: WorkflowTask, board = false) => {
    const dependencies = task.dependsOn ?? []
    const dependents = taskDependents(task.id, tasks)
    const doneDeps = dependencies.filter(id => byId.get(id)?.status === 'done').length
    const linkedRunNodes = (task.nodeIds ?? []).map(id => run?.nodes[id]).filter(Boolean)
    const runFailed = linkedRunNodes.some(node => node?.status === 'failed')
    const runWaiting = linkedRunNodes.some(node => node?.status === 'waiting')
    const live = collectTaskLive(task, run, workflow.graph.nodes, workflow.graph.settings.defaultModel ?? '', now)
    const tools = toolChips(live.tools, 2)
    return <div
      key={task.id}
      role="group"
      tabIndex={0}
      aria-label={`${task.title || task.id}${selectedTaskId === task.id ? `, ${L('已选择', 'selected')}` : ''}`}
      draggable={board}
      className={`wf-task-card wf-diff-${difficultyTone(task.difficulty)}${selectedTaskId === task.id ? ' is-selected' : ''}${hovered === task.id ? ' is-hovered' : ''}${runFailed ? ' has-run-error' : ''}`}
      onClick={() => onSelectTask(task.id)}
      onKeyDown={event => {
        if (event.target !== event.currentTarget) return
        if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); onSelectTask(task.id) }
      }}
      onPointerEnter={() => setHovered(task.id)}
      onPointerLeave={() => setHovered('')}
      onDragStart={event => {
        if (!board) return
        event.dataTransfer.setData('application/x-ofm-task', task.id)
        event.dataTransfer.effectAllowed = 'move'
        setDragging(task.id)
      }}
      onDragEnd={() => { setDragging(''); setDropTarget('') }}
    >
      <div className="wf-task-card-top">
        <span className={`wf-difficulty-pill is-${difficultyTone(task.difficulty)}`}>
          <i /><span>{TASK_DIFFICULTY_LABEL[task.difficulty] ?? task.difficulty}</span>
        </span>
        <span className={`wf-task-status-dot is-${task.status}`} title={TASK_STATUS_LABEL[task.status]}><WfIcon name={statusIcon(task.status)} size={11} /></span>
        <span className={`wf-task-status-label is-${task.status}`}>{TASK_STATUS_LABEL[task.status]}</span>
        <code>{task.id}</code>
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
          <span>{live.activity || live.statusLabel || task.description || L('等待运行', 'Waiting')}</span>
        </div>
        {tools.length > 0 && <div className="wf-tool-row">{tools.map(tool => <span key={tool.name} className={`wf-tool-chip is-${tool.status}`} title={tool.hint}>
          <i />{tool.name}{tool.count > 1 ? <b>{tool.count}</b> : null}
        </span>)}</div>}
      </> : <div className="wf-task-card-meta">
        <span title={L('前置依赖', 'Dependencies')}><WfIcon name="branch" size={11} />{doneDeps}/{dependencies.length}</span>
        {dependents.length > 0 && <span title={L('后续任务', 'Dependents')}><WfIcon name="tree" size={11} />{dependents.length}</span>}
        {(task.nodeIds?.length ?? 0) > 0 && <span title={L('关联流程节点', 'Linked nodes')}><WfIcon name="workflow" size={11} />{task.nodeIds!.length}</span>}
        {task.estimateMinutes && <span title={L('预计耗时', 'Estimate')}><WfIcon name="clock" size={11} />{task.estimateMinutes}m</span>}
        {runWaiting && <span className="is-warn" title={L('等待人工审核', 'Waiting for approval')}><WfIcon name="userCheck" size={11} /></span>}
      </div>}
      <div className="wf-task-card-foot">
        {task.acceptance && <span className="wf-task-acceptance" title={task.acceptance}><WfIcon name="check" size={11} />{L('有验收标准', 'Acceptance')}</span>}
        {board && <TaskQuickActions task={task} onMove={moveTask} />}
      </div>
    </div>
  }

  return <section className="wf-task-workspace" data-testid="wf-task-workspace">
    <header className="wf-task-toolbar">
      <div className="wf-task-toolbar-main">
        <div className="wf-segmented wf-task-view-toggle" role="tablist" aria-label={L('任务视图', 'Task view')}>
          <button type="button" role="tab" aria-selected={mode === 'dependency'} className={mode === 'dependency' ? 'is-active' : ''} onClick={() => onMode('dependency')}><WfIcon name="tree" size={13} />{L('依赖图', 'Dependencies')}</button>
          <button type="button" role="tab" aria-selected={mode === 'board'} className={mode === 'board' ? 'is-active' : ''} onClick={() => onMode('board')}><WfIcon name="layers" size={13} />{L('任务看板', 'Task board')}</button>
        </div>
        <div className="wf-task-summary">
          <strong>{counts.total}</strong> {L('个任务', 'tasks')}
          <span className="is-todo">{L('待办', 'To do')} {counts.todo}</span>
          <span className="is-accept">{L('待验收', 'Pending acceptance')} {counts.pending_acceptance}</span>
          <span className="is-done">{L('已完成', 'Done')} {counts.done}</span>
        </div>
      </div>
      <div className="wf-task-toolbar-actions">
        <label className="wf-plan-ai">
          <span>{L('规划 AI', 'Plan AI')}</span>
          <select className="wf-select" value={planModel} onChange={event => onPlanModelChange(event.target.value)} aria-label={L('生成计划的 AI', 'Planning AI')}>
            <option value="">{L('自动选择', 'Auto')}</option>
            {planModel && !models.some(row => row.id === planModel) && <option value={planModel}>{planModel}</option>}
            {models.map(row => <option key={row.id} value={row.id}>{row.id}</option>)}
          </select>
        </label>
        {canSyncRun && <button type="button" className="wf-btn wf-btn-ghost" disabled={Boolean(busy)} onClick={onSyncRun}>{busy === 'task-sync' ? <WfIcon name="loader" size={14} className="wf-spin" /> : <WfIcon name="refresh" size={14} />}{L('同步运行结果', 'Sync run')}</button>}
        <button type="button" className="wf-btn wf-btn-ghost" disabled={Boolean(busy) || tasks.length === 0} onClick={onAssessDifficulty}>{busy === 'task-assess' ? <WfIcon name="loader" size={14} className="wf-spin" /> : <WfIcon name="cpu" size={14} />}{L('AI 评估难度', 'AI difficulty')}</button>
        <button type="button" className="wf-btn wf-btn-ghost" disabled={Boolean(busy) || tasks.length < 2} onClick={onSuggestDependencies}>{busy === 'task-deps' ? <WfIcon name="loader" size={14} className="wf-spin" /> : <WfIcon name="branch" size={14} />}{L('AI 优化依赖', 'AI dependencies')}</button>
        <button type="button" className="wf-btn wf-btn-ai" disabled={Boolean(busy)} onClick={onAiGenerate}>{busy === 'task-generate' ? <WfIcon name="loader" size={14} className="wf-spin" /> : <WfIcon name="magic" size={14} />}{L('AI 生成', 'AI build')}</button>
        <button type="button" className="wf-btn" onClick={onAddTask}><WfIcon name="plus" size={14} />{L('添加任务', 'Add task')}</button>
      </div>
    </header>

    {!tasks.length ? <div className="wf-task-empty">
      <span className="wf-task-empty-icon"><WfIcon name="tree" size={30} /></span>
      <h2>{L('还没有任务依赖图', 'No task graph yet')}</h2>
      <p>{L('导入 Markdown 或输入任务描述，AI 会拆分任务、判定难度并自动连好依赖关系；你也可以手动添加任务。', 'Import Markdown or describe the task; AI will split it, rate difficulty and draw the dependency graph. You can also add tasks manually.')}</p>
      <div><button type="button" className="wf-btn wf-btn-ai" onClick={onAiGenerate}><WfIcon name="magic" size={14} />{L('AI 一键拆解', 'AI plan tasks')}</button><button type="button" className="wf-btn" onClick={onAddTask}><WfIcon name="plus" size={14} />{L('手动添加', 'Add manually')}</button></div>
    </div> : mode === 'dependency' ? <div className="wf-task-graph-scroll">
      <div className="wf-task-legend">
        <span><i className="wf-legend-arrow" />{L('前置任务 → 后续任务', 'Dependency → dependent')}</span>
        <span><i className="wf-legend-dot is-easy" />{L('简单', 'Easy')}</span>
        <span><i className="wf-legend-dot is-medium" />{L('中等', 'Medium')}</span>
        <span><i className="wf-legend-dot is-hard" />{L('困难', 'Hard')}</span>
        <span><i className="wf-legend-dot is-expert" />{L('专家级', 'Expert')}</span>
      </div>
      <div className="wf-task-graph" style={{ width: graphWidth, height: graphHeight }} data-testid="wf-task-dependency-graph">
        <svg className="wf-task-edges" width={graphWidth} height={graphHeight} aria-hidden="true">
          <defs>
            <marker id="wf-task-arrow" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" /></marker>
            <marker id="wf-task-arrow-active" viewBox="0 0 10 10" refX="8.5" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse"><path d="M 0 0 L 10 5 L 0 10 z" /></marker>
          </defs>
          {positioned.flatMap(target => (target.dependsOn ?? []).map(sourceId => {
            const source = byId.get(sourceId)
            if (!source) return null
            const active = hovered === source.id || hovered === target.id || selectedTaskId === source.id || selectedTaskId === target.id
            return <path key={`${sourceId}:${target.id}`} d={edgePath(source, target)} className={`wf-task-edge${active ? ' is-active' : ''}`} markerEnd={active ? 'url(#wf-task-arrow-active)' : 'url(#wf-task-arrow)'} />
          }))}
        </svg>
        {positioned.map(task => <div key={task.id} className="wf-task-node" style={{ left: task.position?.x ?? 0, top: task.position?.y ?? 0, width: TASK_W }}>{renderCard(task)}</div>)}
      </div>
    </div> : <div className="wf-task-board" data-testid="wf-task-board">
      {TASK_STATUSES.map(status => {
        const rows = tasks.filter(task => task.status === status)
        return <section key={status} className={`wf-board-column is-${status}${dropTarget === status ? ' is-drop-target' : ''}`}
          onDragOver={event => { if (dragging) { event.preventDefault(); setDropTarget(status) } }}
          onDragLeave={() => setDropTarget(current => current === status ? '' : current)}
          onDrop={event => { event.preventDefault(); const id = event.dataTransfer.getData('application/x-ofm-task'); if (id) moveTask(id, status); setDragging(''); setDropTarget('') }}>
          <header><span className={`wf-task-status-dot is-${status}`}><WfIcon name={statusIcon(status)} size={11} /></span><strong>{TASK_STATUS_LABEL[status]}</strong><span>{rows.length}</span></header>
          <div className="wf-board-cards">
            {rows.map(task => renderCard(task, true))}
            {!rows.length && <div className="wf-board-empty">{L('拖拽任务到这里', 'Drop tasks here')}</div>}
          </div>
        </section>
      })}
    </div>}
  </section>
}

function TaskQuickActions({ task, onMove }: { task: WorkflowTask; onMove(taskId: string, status: TaskStatus): void }) {
  const actions: { label: string; next: TaskStatus }[] = task.status === 'todo' ? [{ label: L('开始', 'Start'), next: 'in_progress' }]
    : task.status === 'in_progress' ? [{ label: L('提交验收', 'Review'), next: 'pending_acceptance' }]
      : task.status === 'pending_acceptance' ? [{ label: L('通过', 'Accept'), next: 'done' }, { label: L('退回', 'Return'), next: 'in_progress' }]
        : task.status === 'blocked' ? [{ label: L('恢复', 'Resume'), next: 'todo' }] : []
  if (!actions.length) return null
  return <span className="wf-task-quick-actions">{actions.map(action => <button type="button" key={action.next} className={action.next === 'done' ? 'is-primary' : ''}
    onClick={event => { event.stopPropagation(); onMove(task.id, action.next) }}>{action.label}</button>)}</span>
}
