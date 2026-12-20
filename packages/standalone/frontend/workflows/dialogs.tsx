import { useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { WorkbenchDialog } from '../components/workbench-dialog'
import { L } from './catalog'
import { wfApi, workflowError } from './api'
import { hasWorkflowErrorReason } from './errors.mjs'
import { WfIcon } from './icons'
import { MarkdownPreview } from './markdown-preview'
import { ModelRecommendationPanel } from './model-dialog'
import { TASK_DIFFICULTY_LABEL } from './task-utils'
import type {
  AiPlan, MarkdownConvertResult, ModelRecommendation, Workflow, WorkflowModel, WorkflowRun,
} from './types'

function ModalActions({ children }: { children: ReactNode }) {
  return <div className="wf-modal-actions">{children}</div>
}

function validationMessage(row: { code: string; message?: string }): string {
  if (hasWorkflowErrorReason(row.code)) {
    return workflowError({ code: row.code, details: { reason: row.code } })
  }
  return row.message || row.code
}

interface RunField { key: string; label?: string; type?: string; required?: boolean; default?: unknown }

export function RunInputDialog({ workflow, busy, onStart, onClose }: { workflow: Workflow; busy: boolean; onStart(input: Record<string, unknown>): void; onClose(): void }) {
  const trigger = workflow.graph.nodes.find(node => node.type === 'trigger')
  const fields: RunField[] = Array.isArray(trigger?.config?.inputs) && trigger!.config.inputs.length
    ? trigger!.config.inputs
    : [{ key: 'input', label: L('输入', 'Input'), type: 'text', required: false, default: '' }]
  const [values, setValues] = useState<Record<string, string | boolean>>(() => Object.fromEntries(fields.map(field => [field.key, field.type === 'boolean' ? field.default === true : typeof field.default === 'object' ? JSON.stringify(field.default) : String(field.default ?? '')])))
  const [error, setError] = useState('')
  const submit = () => {
    const input: Record<string, unknown> = {}
    for (const field of fields) {
      const value = values[field.key]
      if (field.type === 'boolean') { input[field.key] = value === true; continue }
      const text = String(value ?? '')
      if (!text.trim()) {
        if (field.required) { setError(L(`请填写「${field.label || field.key}」`, `Fill in "${field.label || field.key}"`)); return }
        continue
      }
      if (field.type === 'number') {
        const number = Number(text)
        if (!Number.isFinite(number)) { setError(L(`「${field.label || field.key}」需要数字`, `"${field.label || field.key}" must be a number`)); return }
        input[field.key] = number
      } else if (field.type === 'json') {
        try { input[field.key] = JSON.parse(text) } catch { setError(L(`「${field.label || field.key}」不是有效 JSON`, `"${field.label || field.key}" is not valid JSON`)); return }
      } else input[field.key] = text
    }
    setError('')
    onStart(input)
  }
  return <WorkbenchDialog title={L('运行工作流', 'Run workflow')} onClose={onClose} busy={busy}>
    <div className="wf-modal">
      <div className="wf-modal-intro">
        <span className="wf-node-icon wf-tone-emerald"><WfIcon name="play" size={18} /></span>
        <div><strong>{workflow.name}</strong><p>{L('填写开始节点的输入参数。运行将复用 OFM 的模型路由、免费车道与扩展工具。', 'Fill in the start inputs. The run reuses OFM routing, free lanes and extension tools.')}</p></div>
      </div>
      <div className="wf-form-grid">
        {fields.map(field => <label className="wf-field" key={field.key}>
          <span className="wf-field-label">{field.label || field.key}{field.required && <em>*</em>}</span>
          {field.type === 'boolean'
            ? <label className="wf-check-line"><input type="checkbox" checked={values[field.key] === true} onChange={event => setValues(state => ({ ...state, [field.key]: event.target.checked }))} /><span>{L('启用', 'Enabled')}</span></label>
            : field.type === 'text' || field.type === 'json'
              ? <textarea className="wf-input" rows={field.type === 'json' ? 5 : 3} value={String(values[field.key] ?? '')} onChange={event => setValues(state => ({ ...state, [field.key]: event.target.value }))} placeholder={field.type === 'json' ? '{ }' : ''} />
              : <input className="wf-input" type={field.type === 'number' ? 'number' : 'text'} value={String(values[field.key] ?? '')} onChange={event => setValues(state => ({ ...state, [field.key]: event.target.value }))} />}
        </label>)}
      </div>
      {error && <p className="wf-form-error" role="alert"><WfIcon name="alert" size={14} />{error}</p>}
      <ModalActions>
        <button type="button" className="wf-btn wf-btn-ghost" disabled={busy} onClick={onClose}>{L('取消', 'Cancel')}</button>
        <button type="button" className="wf-btn wf-btn-primary" disabled={busy} onClick={submit}>{busy ? <WfIcon name="loader" size={14} className="wf-spin" /> : <WfIcon name="play" size={14} />}{busy ? L('启动中…', 'Starting…') : L('开始运行', 'Start run')}</button>
      </ModalActions>
    </div>
  </WorkbenchDialog>
}

export function AiDialog({ open, workflow, models, defaultMode, initialDocument, planModel, onPlanModelChange, onClose, onApply, onCreate, applying = false, applyError = '', onClearApplyError }: {
  open: boolean
  workflow?: Workflow
  models: WorkflowModel[]
  defaultMode?: 'create' | 'edit'
  initialDocument?: string
  planModel?: string
  onPlanModelChange?(model: string): void
  onClose(): void
  onApply(plan: AiPlan): void
  onCreate(plan: AiPlan): void
  applying?: boolean
  applyError?: string
  onClearApplyError?(): void
}) {
  const [prompt, setPrompt] = useState('')
  const [mode, setMode] = useState<'create' | 'edit'>(defaultMode ?? (workflow ? 'edit' : 'create'))
  const [model, setModel] = useState(planModel ?? '')
  const [documentText, setDocumentText] = useState('')
  const [documentName, setDocumentName] = useState('')
  const [preserveModels, setPreserveModels] = useState(true)
  const [busy, setBusy] = useState(false)
  const [recommending, setRecommending] = useState(false)
  const [recommendation, setRecommendation] = useState<ModelRecommendation>()
  const [recommendError, setRecommendError] = useState('')
  const [error, setError] = useState('')
  const [plan, setPlan] = useState<AiPlan>()
  const [usedModel, setUsedModel] = useState('')
  const controller = useRef<AbortController | undefined>(undefined)
  const recommendController = useRef<AbortController | undefined>(undefined)
  const fileInput = useRef<HTMLInputElement | null>(null)
  useEffect(() => () => { controller.current?.abort(); recommendController.current?.abort() }, [])
  useEffect(() => {
    if (!open) return
    setPlan(undefined); setError(''); setRecommendation(undefined); setRecommendError('')
    setMode(defaultMode ?? (workflow ? 'edit' : 'create'))
    setPreserveModels((defaultMode ?? (workflow ? 'edit' : 'create')) === 'edit')
    setDocumentText(initialDocument ?? '')
    setDocumentName(initialDocument ? L('附加文档', 'Attached document') : '')
    setPrompt(''); setModel(planModel ?? '')
  }, [open, defaultMode, initialDocument, workflow?.id])
  useEffect(() => { if (open) setModel(planModel ?? '') }, [planModel, open])
  if (!open) return null
  const suggestions = [
    L('读取代码变更，审查问题并生成修复计划，最后人工审批', 'Review code changes, plan fixes and require human approval'),
    L('先检索知识库，再用两个模型交叉评审并输出报告', 'Retrieve knowledge, cross-review with two models and output a report'),
    L('多 Agent 协作完成开发任务：规划、实现、审查、修复', 'Multi-agent delivery: plan, build, review and fix'),
    L('召回长期记忆，生成个性化简报并保存关键决策', 'Recall memories, write a briefing and save the key decision'),
  ]
  const canGenerate = Boolean(prompt.trim() || documentText.trim() || (mode === 'edit' && workflow?.graph.document?.trim()))

  const importDocument = async (file?: File | null) => {
    if (!file) return
    setError('')
    if (file.size > 256 * 1024) { setError(L('Markdown 文件不能超过 256 KB。', 'Markdown file must be 256 KB or smaller.')); return }
    try {
      const text = await file.text()
      if (text.includes('\u0000')) throw new Error('binary')
      setDocumentText(text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'))
      setDocumentName(file.name)
    } catch { setError(L('无法读取这个文件。', 'Could not read this file.')) }
  }
  const useCurrentDocument = () => {
    if (!workflow?.graph.document) return
    setDocumentText(workflow.graph.document)
    setDocumentName(L('当前工作流文档', 'Current workflow document'))
  }
  const recommend = async () => {
    if (recommending) return
    const abort = new AbortController(); recommendController.current = abort
    setRecommending(true); setRecommendError(''); setRecommendation(undefined)
    try {
      const result = await wfApi.recommendModel({
        prompt: prompt.trim(), document: documentText || workflow?.graph.document || '',
        tasks: workflow?.graph.tasks, graph: workflow?.graph,
        ...(model ? { model } : {}),
        ...(workflow?.graph.settings.defaultModel ? { preferred: workflow.graph.settings.defaultModel } : {}),
      }, abort.signal)
      if (!abort.signal.aborted) { setRecommendation(result.recommendation); setModel(result.recommendation.model) }
    } catch (reason) { if (!abort.signal.aborted) setRecommendError(workflowError(reason)) }
    finally { if (recommendController.current === abort) { recommendController.current = undefined; setRecommending(false) } }
  }
  const generate = async () => {
    if (!canGenerate || busy) return
    onClearApplyError?.()
    const abort = new AbortController(); controller.current = abort
    setBusy(true); setError(''); setPlan(undefined)
    try {
      const result = await wfApi.ai({
        prompt: prompt.trim(), mode, ...(model ? { model } : {}),
        ...(documentText.trim() || (mode === 'edit' && workflow?.graph.document?.trim())
          ? { document: documentText.trim() ? documentText : workflow!.graph.document }
          : {}),
        preserveModels,
        ...(mode === 'edit' && workflow ? { current: { name: workflow.name, description: workflow.description, graph: workflow.graph } } : {}),
      }, abort.signal)
      if (!abort.signal.aborted) { setPlan(result.plan); setUsedModel(result.model) }
    } catch (reason) { if (!abort.signal.aborted) setError(workflowError(reason)) }
    finally { if (controller.current === abort) { controller.current = undefined; setBusy(false) } }
  }
  const apply = () => {
    if (!plan) return
    if (mode === 'edit') onApply(plan); else onCreate(plan)
  }
  const taskCount = plan?.graph.tasks?.length ?? 0
  const depCount = plan?.graph.tasks?.reduce((sum, task) => sum + (task.dependsOn?.length ?? 0), 0) ?? 0
  const difficultyCounts = (plan?.graph.tasks ?? []).reduce<Record<string, number>>((counts, task) => {
    counts[task.difficulty] = (counts[task.difficulty] ?? 0) + 1
    return counts
  }, {})
  return <WorkbenchDialog title={L('AI 一键生成工作流', 'AI workflow builder')} onClose={onClose} busy={busy || applying}>
    <div className="wf-modal wf-ai-modal">
      {!plan ? <>
        <div className="wf-modal-intro">
          <span className="wf-node-icon wf-tone-violet"><WfIcon name="magic" size={18} /></span>
          <div><strong>{L('用自然语言或 Markdown 生成可编辑工作流', 'Build an editable workflow from text or Markdown')}</strong><p>{L('AI 会同时生成流程节点、任务难度、依赖图和 Markdown 文档；生成后仍可自由修改。', 'AI builds graph nodes, task difficulty, dependency graph and Markdown together; everything stays editable.')}</p></div>
        </div>
        <div className="wf-ai-mode">
          <button type="button" className={mode === 'create' ? 'is-active' : ''} onClick={() => { setMode('create'); setPreserveModels(false) }}><WfIcon name="plus" size={14} />{L('生成新工作流', 'Create new')}</button>
          <button type="button" className={mode === 'edit' ? 'is-active' : ''} disabled={!workflow} onClick={() => { setMode('edit'); setPreserveModels(true) }}><WfIcon name="edit" size={14} />{L('修改当前工作流', 'Edit current')}</button>
        </div>
        <label className="wf-field">
          <span className="wf-field-label">{L('描述你的目标', 'Describe your goal')}</span>
          <textarea className="wf-input wf-ai-prompt" rows={5} maxLength={8000} value={prompt} autoFocus
            placeholder={L('例如：把“上线一个带测试和代码审查的登录页”拆成任务、标出难度并生成可执行工作流。', 'e.g. Turn "ship a login page with tests and code review" into tasks, difficulty and an executable workflow.')}
            onChange={event => setPrompt(event.target.value)} onKeyDown={event => { if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') void generate() }} />
        </label>
        <div className="wf-ai-suggestions">
          {suggestions.map(suggestion => <button type="button" key={suggestion} onClick={() => setPrompt(suggestion)}>{suggestion}</button>)}
        </div>
        <div className="wf-ai-doc-source">
          <div><span className="wf-field-label">{L('Markdown 文档（可选）', 'Markdown document (optional)')}</span><small>{documentText ? `${documentName || L('已加载文档', 'Document')} · ${documentText.length.toLocaleString()} chars` : L('导入 .md 文件，或复用当前工作流文档。', 'Import a .md file or reuse the current workflow document.')}</small></div>
          <input ref={fileInput} type="file" hidden accept=".md,.markdown,text/markdown,text/plain" onChange={event => { void importDocument(event.target.files?.[0]); event.target.value = '' }} />
          <div className="wf-ai-doc-actions">
            <button type="button" className="wf-btn wf-btn-ghost" onClick={() => fileInput.current?.click()}><WfIcon name="text" size={14} />{L('导入 MD', 'Import MD')}</button>
            {workflow?.graph.document && <button type="button" className="wf-btn wf-btn-ghost" onClick={useCurrentDocument}><WfIcon name="copy" size={14} />{L('使用当前文档', 'Use current')}</button>}
            {documentText && <button type="button" className="wf-text-btn" onClick={() => { setDocumentText(''); setDocumentName('') }}>{L('移除', 'Remove')}</button>}
          </div>
        </div>
        <div className="wf-ai-model-row">
          <label className="wf-field">
            <span className="wf-field-label">{L('生成计划的 AI（可自由选择）', 'Planning AI (free choice)')}</span>
            <select className="wf-select" value={model} onChange={event => { setModel(event.target.value); onPlanModelChange?.(event.target.value) }}>
              <option value="">{L('自动选择（第一个可用模型）', 'Auto (first available model)')}</option>
              {model && !models.some(row => row.id === model) && <option value={model}>{model}</option>}
              {models.map(row => <option key={row.id} value={row.id}>{row.id}</option>)}
            </select>
          </label>
          <button type="button" className="wf-btn wf-btn-ai" disabled={recommending || models.length === 0} onClick={() => void recommend()}>
            {recommending ? <WfIcon name="loader" size={14} className="wf-spin" /> : <WfIcon name="cpu" size={14} />}{L('AI 推荐模型', 'AI recommend')}
          </button>
        </div>
        {recommendError && <p className="wf-form-error" role="alert"><WfIcon name="alert" size={14} />{recommendError}</p>}
        {recommendation && <ModelRecommendationPanel recommendation={recommendation} current={model} onUse={setModel} onKeep={() => setRecommendation(undefined)} />}
        {mode === 'edit' && <label className="wf-check-line"><input type="checkbox" checked={preserveModels} onChange={event => setPreserveModels(event.target.checked)} /><span>{L('保留当前模型预设（工作流默认模型和节点已选模型）', 'Preserve current model presets (workflow default and chosen node models)')}</span></label>}
        {error && <p className="wf-form-error" role="alert"><WfIcon name="alert" size={14} />{error}</p>}
        <ModalActions>
          <button type="button" className="wf-btn wf-btn-ghost" disabled={busy} onClick={onClose}>{L('取消', 'Cancel')}</button>
          <button type="button" className="wf-btn wf-btn-primary" disabled={busy || !canGenerate} onClick={() => void generate()}>
            {busy ? <WfIcon name="loader" size={14} className="wf-spin" /> : <WfIcon name="magic" size={14} />}{busy ? L('正在规划任务与流程…', 'Planning tasks and flow…') : L('一键生成', 'Generate')}
          </button>
        </ModalActions>
      </> : <>
        <div className="wf-ai-plan-head">
          <span className="wf-node-icon wf-tone-emerald"><WfIcon name="check" size={18} /></span>
          <div><h3>{plan.name}</h3><p>{plan.description}</p></div>
        </div>
        {plan.explanation && <p className="wf-ai-explanation">{plan.explanation}</p>}
        <div className="wf-ai-summary-row">
          <span><WfIcon name="layers" size={14} />{plan.graph.nodes.length} {L('个节点', 'nodes')}</span>
          <span><WfIcon name="branch" size={14} />{plan.graph.edges.length} {L('条连接', 'edges')}</span>
          <span><WfIcon name="tree" size={14} />{taskCount} {L('个任务', 'tasks')}</span>
          <span><WfIcon name="workflow" size={14} />{depCount} {L('条依赖', 'deps')}</span>
          <span><WfIcon name="cpu" size={14} />{usedModel}</span>
        </div>
        {!plan.validation.ok && <div className="wf-ai-issues is-error"><strong>{L('需要修正', 'Needs fixes')}</strong>{plan.validation.errors.map((row, index) => <span key={index}>{validationMessage(row)}</span>)}</div>}
        {plan.validation.warnings.length > 0 && <div className="wf-ai-issues is-warning"><strong>{L('提示', 'Notes')}</strong>{plan.validation.warnings.slice(0, 5).map((row, index) => <span key={index}>{validationMessage(row)}</span>)}</div>}
        {taskCount > 0 && <div className="wf-ai-task-preview">
          <div className="wf-ai-section-head"><span>{L('任务与难度', 'Tasks & difficulty')}</span><div>{Object.entries(difficultyCounts).map(([key, value]) => <span key={key} className={`wf-difficulty-pill is-${key}`}>{TASK_DIFFICULTY_LABEL[key as keyof typeof TASK_DIFFICULTY_LABEL] ?? key} {value}</span>)}</div></div>
          <div className="wf-ai-task-list">
            {(plan.graph.tasks ?? []).map(task => <div key={task.id} className="wf-ai-task-row">
              <span className={`wf-difficulty-pill is-${task.difficulty}`}>{TASK_DIFFICULTY_LABEL[task.difficulty] ?? task.difficulty}<b>{task.difficultyScore}</b></span>
              <div><strong>{task.title}</strong><small>{task.description || task.difficultyReason || '—'}</small>{task.dependsOn?.length > 0 && <span className="wf-ai-task-deps">{L('依赖', 'Depends on')} {task.dependsOn.join(', ')}</span>}</div>
            </div>)}
          </div>
        </div>}
        {plan.graph.document && <details className="wf-ai-doc-preview"><summary><WfIcon name="text" size={13} />{L('查看生成的 Markdown 文档', 'View generated Markdown')}</summary><MarkdownPreview markdown={plan.graph.document} /></details>}
        {applyError && <p className="wf-form-error" role="alert"><WfIcon name="alert" size={14} />{applyError}</p>}
        <div className="wf-ai-node-list">
          {plan.graph.nodes.map(node => <div key={node.id}><code>{node.id}</code><strong>{node.name}</strong><span>{node.type}</span></div>)}
        </div>
        <ModalActions>
          <button type="button" className="wf-btn wf-btn-ghost" disabled={applying} onClick={() => { onClearApplyError?.(); setPlan(undefined) }}><WfIcon name="edit" size={14} />{L('返回修改', 'Edit prompt')}</button>
          <button type="button" className="wf-btn wf-btn-primary" disabled={applying} onClick={apply}>
            {applying ? <WfIcon name="loader" size={14} className="wf-spin" /> : <WfIcon name="check" size={14} />}
            {applying ? L('正在创建…', 'Creating…') : mode === 'edit' ? L('应用到当前画布', 'Apply to canvas') : L('创建并进入编辑', 'Create and edit')}
          </button>
        </ModalActions>
      </>}
    </div>
  </WorkbenchDialog>
}

export function HistoryDialog({ open, runs, onClose, onLoad }: { open: boolean; runs: WorkflowRun[]; onClose(): void; onLoad(id: string): void }) {
  if (!open) return null
  return <WorkbenchDialog title={L('运行历史', 'Run history')} onClose={onClose}>
    <div className="wf-modal wf-history-modal">
      {!runs.length && <p className="wf-help">{L('这个工作流还没有运行记录。', 'This workflow has not been run yet.')}</p>}
      <div className="wf-history-list">
        {runs.map(run => <button type="button" key={run.id} className="wf-history-row" onClick={() => { onLoad(run.id); onClose() }}>
          <span className={`wf-status-dot is-${run.status}`} />
          <span className="wf-history-copy"><strong>{run.status === 'succeeded' ? L('运行成功', 'Succeeded') : run.status === 'failed' ? L('运行失败', 'Failed') : run.status === 'cancelled' ? L('已取消', 'Cancelled') : L('进行中', 'Active')}</strong><small>{new Date(run.startedAt).toLocaleString()} · {run.id.slice(0, 14)}</small></span>
          <span className="wf-history-meta">{Array.isArray(Object.values(run.nodes)) ? Object.values(run.nodes).length : 0} {L('节点', 'nodes')}</span>
          <WfIcon name="chevronRight" size={14} />
        </button>)}
      </div>
      <ModalActions><button type="button" className="wf-btn wf-btn-ghost" onClick={onClose}>{L('关闭', 'Close')}</button></ModalActions>
    </div>
  </WorkbenchDialog>
}

export function ValidationDialog({ open, errors, warnings, onClose }: { open: boolean; errors: { code: string; message?: string; nodeId?: string }[]; warnings: { code: string; message?: string; nodeId?: string }[]; onClose(): void }) {
  if (!open) return null
  const rows = [...errors.map(row => ({ ...row, severity: 'error' })), ...warnings.map(row => ({ ...row, severity: 'warning' }))]
  return <WorkbenchDialog title={L('运行前检查', 'Pre-run checks')} onClose={onClose}>
    <div className="wf-modal">
      {!rows.length && <p className="wf-help">{L('没有问题，可以运行。', 'Everything looks good; ready to run.')}</p>}
      <div className="wf-issue-list">
        {rows.map((row, index) => <div key={index} className={`wf-issue-row is-${row.severity}`}>
          <WfIcon name={row.severity === 'error' ? 'alert' : 'shieldAlert'} size={15} />
          <div><strong>{validationMessage(row)}</strong>{row.nodeId && <code>{row.nodeId}</code>}</div>
        </div>)}
      </div>
      <ModalActions><button type="button" className="wf-btn wf-btn-primary" onClick={onClose}>{L('知道了', 'Done')}</button></ModalActions>
    </div>
  </WorkbenchDialog>
}

export function TextToMarkdownDialog({ open, existingDocument, onClose, onApply }: {
  open: boolean
  existingDocument: string
  onClose(): void
  onApply(markdown: string, mode: 'replace' | 'append'): void
}) {
  const [text, setText] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<MarkdownConvertResult>()
  const controller = useRef<AbortController | undefined>(undefined)
  useEffect(() => {
    if (!open) return
    setText(''); setError(''); setResult(undefined); setBusy(false)
    return () => controller.current?.abort()
  }, [open])
  if (!open) return null
  const convert = async () => {
    if (!text.trim() || busy) return
    const abort = new AbortController(); controller.current = abort
    setBusy(true); setError(''); setResult(undefined)
    try {
      const converted = await wfApi.textToMarkdown(text, abort.signal)
      if (!abort.signal.aborted) setResult(converted)
    } catch (reason) { if (!abort.signal.aborted) setError(workflowError(reason)) }
    finally { if (controller.current === abort) { controller.current = undefined; setBusy(false) } }
  }
  const append = (markdown: string) => existingDocument.trim() ? `${existingDocument.replace(/\s+$/, '')}\n\n---\n\n${markdown}` : markdown
  return <WorkbenchDialog title={L('文字转 Markdown 文档', 'Convert text to Markdown')} onClose={onClose} busy={busy}>
    <div className="wf-modal wf-convert-modal">
      {!result ? <>
        <div className="wf-modal-intro">
          <span className="wf-node-icon wf-tone-amber"><WfIcon name="text" size={18} /></span>
          <div><strong>{L('把零散文字整理成结构化文档', 'Turn raw text into a structured document')}</strong><p>{L('本地解析标题、段落、列表和代码块，不消耗模型额度；结果随后还可以交给 AI 拆解任务。', 'Parse headings, paragraphs, lists and code blocks locally without using model credits; then ask AI to plan tasks from it.')}</p></div>
        </div>
        <label className="wf-field">
          <span className="wf-field-label">{L('输入文字', 'Input text')}</span>
          <textarea className="wf-input wf-convert-input" rows={12} maxLength={262144} value={text} autoFocus
            placeholder={L('把需求、会议记录或任务清单粘贴到这里…', 'Paste requirements, meeting notes or a task list here…')}
            onChange={event => setText(event.target.value)} />
        </label>
        {error && <p className="wf-form-error" role="alert"><WfIcon name="alert" size={14} />{error}</p>}
        <ModalActions>
          <button type="button" className="wf-btn wf-btn-ghost" disabled={busy} onClick={onClose}>{L('取消', 'Cancel')}</button>
          <button type="button" className="wf-btn wf-btn-primary" disabled={busy || !text.trim()} onClick={() => void convert()}>
            {busy ? <WfIcon name="loader" size={14} className="wf-spin" /> : <WfIcon name="magic" size={14} />}{busy ? L('正在转换…', 'Converting…') : L('转换为 Markdown', 'Convert to Markdown')}
          </button>
        </ModalActions>
      </> : <>
        <div className="wf-ai-plan-head">
          <span className="wf-node-icon wf-tone-emerald"><WfIcon name="check" size={18} /></span>
          <div><h3>{result.title}</h3></div>
        </div>
        <div className="wf-ai-summary-row">
          <span><WfIcon name="text" size={14} />{result.stats.headings} {L('个标题', 'headings')}</span>
          <span><WfIcon name="userCheck" size={14} />{result.stats.tasksOpen} {L('个待办项', 'open tasks')}</span>
          <span><WfIcon name="fileCode" size={14} />{result.stats.words} {L('词', 'words')}</span>
        </div>
        <div className="wf-convert-preview"><MarkdownPreview markdown={result.markdown} /></div>
        <ModalActions>
          <button type="button" className="wf-btn wf-btn-ghost" onClick={() => setResult(undefined)}><WfIcon name="edit" size={14} />{L('重新输入', 'Edit text')}</button>
          {existingDocument.trim() && <button type="button" className="wf-btn" onClick={() => { onApply(append(result.markdown), 'append'); onClose() }}>{L('追加到文档', 'Append')}</button>}
          <button type="button" className="wf-btn wf-btn-primary" onClick={() => { onApply(result.markdown, 'replace'); onClose() }}><WfIcon name="check" size={14} />{L('应用为文档', 'Use document')}</button>
        </ModalActions>
      </>}
    </div>
  </WorkbenchDialog>
}
