import { useEffect, useRef, useState } from 'react'
import { WorkbenchDialog } from '../components/workbench-dialog'
import { wfApi, workflowError } from './api'
import { L } from './catalog'
import { WfIcon } from './icons'
import type { ModelRecommendation, Workflow, WorkflowModel } from './types'

export function ModelRecommendationPanel({ recommendation, current, onUse, onKeep }: {
  recommendation: ModelRecommendation
  current: string
  onUse(model: string): void
  onKeep(): void
}) {
  return <div className="wf-model-recommendation">
    <div className="wf-model-rec-head">
      <span className="wf-node-icon wf-tone-violet"><WfIcon name="magic" size={16} /></span>
      <div>
        <strong>{recommendation.model}</strong>
      </div>
      {current === recommendation.model && <span className="wf-chip is-ok"><WfIcon name="check" size={12} />{L('当前已选', 'Selected')}</span>}
    </div>
    {recommendation.reason && <p>{recommendation.reason}</p>}
    <div className="wf-model-rec-meta">
      {recommendation.contextWindow && <span>{L('上下文', 'Context')} {recommendation.contextWindow.toLocaleString()}</span>}
      {recommendation.efforts?.length > 0 && <span>{L('思考档位', 'Efforts')} {recommendation.efforts.join(' / ')}</span>}
    </div>
    <div className="wf-model-rec-actions">
      <button type="button" className="wf-btn wf-btn-primary" onClick={() => onUse(recommendation.model)}><WfIcon name="check" size={13} />{L('采用推荐', 'Use recommendation')}</button>
      {recommendation.alternatives?.map(model => <button type="button" key={model} className="wf-chip" onClick={() => onUse(model)}>{model}</button>)}
      <button type="button" className="wf-text-btn" onClick={onKeep}>{L('保留当前预设', 'Keep current preset')}</button>
    </div>
  </div>
}

export function WorkflowModelDialog({ open, workflow, models, planModel = '', onPlanModelChange, onClose, onApply }: {
  open: boolean
  workflow: Workflow
  models: WorkflowModel[]
  planModel?: string
  onPlanModelChange?(model: string): void
  onClose(): void
  onApply(model: string): void
}) {
  const current = workflow.graph.settings.defaultModel ?? ''
  const [selected, setSelected] = useState(current)
  const [recommendation, setRecommendation] = useState<ModelRecommendation>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const controller = useRef<AbortController | undefined>(undefined)
  useEffect(() => {
    if (!open) return
    setSelected(workflow.graph.settings.defaultModel ?? '')
    setRecommendation(undefined)
    setError('')
    setBusy(false)
    return () => controller.current?.abort()
  }, [open, workflow.id, workflow.graph.settings.defaultModel])
  if (!open) return null

  const recommend = async () => {
    if (busy) return
    const abort = new AbortController(); controller.current = abort
    setBusy(true); setError('')
    try {
      const result = await wfApi.recommendModel({
        prompt: workflow.description || workflow.name,
        document: workflow.graph.document ?? '',
        tasks: workflow.graph.tasks ?? [],
        graph: workflow.graph,
        ...(planModel ? { model: planModel } : {}),
        ...(selected || current ? { preferred: selected || current } : {}),
      }, abort.signal)
      if (!abort.signal.aborted) setRecommendation(result.recommendation)
    } catch (reason) { if (!abort.signal.aborted) setError(workflowError(reason)) }
    finally { if (controller.current === abort) { controller.current = undefined; setBusy(false) } }
  }
  const modelNodes = workflow.graph.nodes.filter(node => ['llm', 'agent', 'knowledge', 'memory', 'code_review'].includes(node.type))
  const explicit = modelNodes.filter(node => node.config?.model).length
  const inheriting = modelNodes.length - explicit

  return <WorkbenchDialog title={L('工作流模型', 'Workflow model')} onClose={onClose} busy={busy}>
    <div className="wf-modal wf-model-modal">
      <div className="wf-modal-intro">
        <span className="wf-node-icon wf-tone-blue"><WfIcon name="cpu" size={18} /></span>
        <div><strong>{L('为整个工作流选择默认模型', 'Choose a default model for this workflow')}</strong><p>{L('未单独指定模型的 AI 节点会自动继承这里；节点里已经选好的模型预设保持不变。', 'AI nodes without their own model inherit this choice. Explicit node model presets stay unchanged.')}</p></div>
      </div>
      <label className="wf-field">
        <span className="wf-field-label">{L('工作流默认模型', 'Workflow default model')}</span>
        <select className="wf-select" aria-label={L('工作流默认模型', 'Workflow default model')} value={selected} onChange={event => setSelected(event.target.value)}>
          <option value="">{L('不设置默认（节点各自选择）', 'No default (choose per node)')}</option>
          {selected && !models.some(row => row.id === selected) && <option value={selected}>{selected}</option>}
          {models.map(row => <option key={row.id} value={row.id}>{row.id}{row.contextWindow ? ` · ${Math.round(row.contextWindow / 1000)}k` : ''}</option>)}
        </select>
        <span className="wf-field-hint">{L(`当前 ${explicit} 个节点使用自定义预设，${inheriting} 个节点可继承默认模型。`, `${explicit} nodes use explicit presets; ${inheriting} can inherit the default.`)}</span>
      </label>
      <div className="wf-model-ai-row">
        <div><strong>{L('让 AI 根据文档、任务难度和流程推荐', 'Let AI recommend from document, task difficulty and graph')}</strong><p>{L('推荐只会在你确认后采用；也可以一眼回到当前预设。', 'Nothing changes until you apply it; keep the current preset at any time.')}</p></div>
        <div className="wf-model-ai-controls">
          <label>
            <span className="wf-field-label">{L('生成推荐的 AI', 'Recommendation AI')}</span>
            <select className="wf-select" value={planModel} onChange={event => onPlanModelChange?.(event.target.value)} aria-label={L('选择生成推荐的 AI', 'Choose recommendation AI')}>
              <option value="">{L('自动选择', 'Auto')}</option>
              {planModel && !models.some(row => row.id === planModel) && <option value={planModel}>{planModel}</option>}
              {models.map(row => <option key={row.id} value={row.id}>{row.id}</option>)}
            </select>
          </label>
          <button type="button" className="wf-btn wf-btn-ai" disabled={busy || models.length === 0} onClick={() => void recommend()}>
            {busy ? <WfIcon name="loader" size={14} className="wf-spin" /> : <WfIcon name="magic" size={14} />}
            {busy ? L('正在分析…', 'Analyzing…') : L('AI 智能推荐', 'Recommend with AI')}
          </button>
        </div>
      </div>
      {error && <p className="wf-form-error" role="alert"><WfIcon name="alert" size={14} />{error}</p>}
      {recommendation && <ModelRecommendationPanel recommendation={recommendation} current={selected}
        onUse={model => setSelected(model)} onKeep={() => setRecommendation(undefined)} />}
      <div className="wf-modal-actions">
        <button type="button" className="wf-btn wf-btn-ghost" disabled={busy} onClick={onClose}>{L('取消', 'Cancel')}</button>
        <button type="button" className="wf-btn wf-btn-primary" disabled={busy} onClick={() => { onApply(selected); onClose() }}><WfIcon name="save" size={14} />{L('保存模型', 'Save model')}</button>
      </div>
    </div>
  </WorkbenchDialog>
}
