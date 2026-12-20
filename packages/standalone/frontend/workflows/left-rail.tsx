import { useMemo, useState } from 'react'
import { L, NODE_KINDS, PALETTE_GROUPS } from './catalog'
import { WfIcon } from './icons'
import { getLocale } from '../i18n.mjs'
import type { NodeType, WorkflowSummary, WorkflowTemplate } from './types'

interface LeftRailProps {
  tab: 'workflows' | 'nodes'
  onTab(tab: 'workflows' | 'nodes'): void
  workflows: WorkflowSummary[]
  templates: WorkflowTemplate[]
  currentId: string
  loading: boolean
  onSelect(id: string): void
  onCreate(): void
  onAiCreate(): void
  onUseTemplate(templateId: string): void
  onDelete(id: string): void
  onDuplicate(id: string): void
  onAddNode(type: NodeType): void
}

const relativeTime = (iso: string) => {
  const delta = Date.now() - Date.parse(iso)
  if (!Number.isFinite(delta)) return ''
  const minutes = Math.floor(delta / 60000)
  if (minutes < 1) return L('刚刚', 'just now')
  if (minutes < 60) return L(`${minutes} 分钟前`, `${minutes}m ago`)
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return L(`${hours} 小时前`, `${hours}h ago`)
  return L(`${Math.floor(hours / 24)} 天前`, `${Math.floor(hours / 24)}d ago`)
}

const TEMPLATE_ZH: Record<string, { name: string; description: string }> = {
  'deep-research': { name: '深度研究简报', description: '研究主题、由评论者挑战初稿，再产出简洁的研究简报。' },
  'code-review-delivery': { name: '代码审查与审批', description: '审查改动、生成修复计划、等待人工批准后交付。' },
  'rag-answer': { name: '知识库问答', description: '基于本地知识库回答问题并附带引用。' },
  'memory-brief': { name: '记忆感知简报', description: '召回相关长期记忆，生成个性化简报并保存新决策。' },
  'multi-agent-delivery': { name: '多 Agent 软件交付', description: '规划、实现、审查、按需修复，并由人工审批交付。' },
  'batch-content': { name: '批量内容生成', description: '按大纲循环生成各章节，再统一润色为完整文档。' },
}

export function WorkflowLeftRail({ tab, onTab, workflows, templates, currentId, loading, onSelect, onCreate, onAiCreate, onUseTemplate, onDelete, onDuplicate, onAddNode }: LeftRailProps) {
  const [query, setQuery] = useState('')
  const [confirmId, setConfirmId] = useState('')
  const [templateQuery, setTemplateQuery] = useState('')
  const needle = query.trim().toLowerCase()
  const visibleWorkflows = useMemo(() => workflows.filter(row => !needle || `${row.name} ${row.description}`.toLowerCase().includes(needle)), [workflows, needle])
  const visibleTemplates = useMemo(() => templates.filter(row => !templateQuery.trim() || `${row.name} ${row.description} ${row.category}`.toLowerCase().includes(templateQuery.trim().toLowerCase())), [templates, templateQuery])

  return <aside id="wf-rail-panel" className="wf-rail" aria-label={L('工作流资源', 'Workflow resources')}>
    <div className="wf-rail-tabs" role="tablist">
      <button type="button" role="tab" aria-selected={tab === 'workflows'} className={tab === 'workflows' ? 'is-active' : ''} onClick={() => onTab('workflows')}>
        <WfIcon name="workflow" size={15} />{L('工作流', 'Workflows')}<span>{workflows.length}</span>
      </button>
      <button type="button" role="tab" aria-selected={tab === 'nodes'} className={tab === 'nodes' ? 'is-active' : ''} onClick={() => onTab('nodes')}>
        <WfIcon name="layers" size={15} />{L('节点', 'Nodes')}<span>{Object.keys(NODE_KINDS).length}</span>
      </button>
    </div>
    {tab === 'workflows' ? <div className="wf-rail-body">
      <div className="wf-rail-actions">
        <div className="wf-search"><WfIcon name="search" size={14} /><input value={query} onChange={event => setQuery(event.target.value)} placeholder={L('搜索工作流…', 'Search workflows…')} aria-label={L('搜索工作流', 'Search workflows')} /></div>
        <button type="button" className="wf-new-btn wf-new-btn-ai" onClick={onAiCreate}><WfIcon name="magic" size={15} />{L('AI 一键生成工作流', 'AI one-click workflow')}</button>
        <button type="button" className="wf-new-btn" onClick={onCreate}><WfIcon name="plus" size={15} />{L('新建工作流', 'New workflow')}</button>
      </div>
      <div className="wf-rail-list" role="list">
        {loading && !workflows.length && <div className="wf-rail-empty"><WfIcon name="loader" size={18} className="wf-spin" />{L('正在读取工作流…', 'Loading workflows…')}</div>}
        {!loading && !visibleWorkflows.length && <div className="wf-rail-empty"><WfIcon name="workflow" size={20} /><span>{query ? L('没有匹配的工作流', 'No matching workflows') : L('还没有工作流', 'No workflows yet')}</span></div>}
        {visibleWorkflows.map(row => <div key={row.id} role="listitem" className={`wf-rail-item${row.id === currentId ? ' is-current' : ''}`}>
          <button type="button" className="wf-rail-item-main" onClick={() => onSelect(row.id)}>
            <span className="wf-rail-item-icon wf-tone-violet"><WfIcon name="workflow" size={15} /></span>
            <span className="wf-rail-item-copy"><strong>{row.name}</strong><small>{row.taskCount > 0 ? `${row.taskDone}/${row.taskCount} ${L('任务', 'tasks')} · ${relativeTime(row.updatedAt)}` : `${row.nodeCount} ${L('节点', 'nodes')} · ${relativeTime(row.updatedAt)}`}</small></span>
            {row.taskPendingAcceptance > 0 && <span className="wf-task-pending-pill" title={L(`${row.taskPendingAcceptance} 个任务待验收`, `${row.taskPendingAcceptance} tasks pending acceptance`)}>{row.taskPendingAcceptance}</span>}
            {row.lastRun && <span className={`wf-run-dot is-${row.lastRun.status}`} title={row.lastRun.status} />}
          </button>
          <div className="wf-rail-item-tools">
            <button type="button" title={L('复制', 'Duplicate')} onClick={() => onDuplicate(row.id)}><WfIcon name="copy" size={13} /></button>
            <button type="button" title={L('删除', 'Delete')} onClick={() => setConfirmId(row.id)}><WfIcon name="trash" size={13} /></button>
          </div>
          {confirmId === row.id && <div className="wf-rail-confirm">
            <span>{L('删除此工作流？', 'Delete this workflow?')}</span>
            <button type="button" className="wf-text-btn wf-danger" onClick={() => { onDelete(row.id); setConfirmId('') }}>{L('删除', 'Delete')}</button>
            <button type="button" className="wf-text-btn" onClick={() => setConfirmId('')}>{L('取消', 'Cancel')}</button>
          </div>}
        </div>)}
      </div>
      <div className="wf-template-section">
        <div className="wf-rail-section-head">
          <div><strong>{L('模板', 'Templates')}</strong></div>
          <WfIcon name="magic" size={15} />
        </div>
        <div className="wf-search wf-search-sm"><WfIcon name="search" size={13} /><input value={templateQuery} onChange={event => setTemplateQuery(event.target.value)} placeholder={L('筛选模板…', 'Filter templates…')} aria-label={L('筛选模板', 'Filter templates')} /></div>
        <div className="wf-template-list">
          {visibleTemplates.map(raw => {
            const template = getLocale() === 'en' ? raw : { ...raw, ...(TEMPLATE_ZH[raw.id] ?? {}) }
            return <button type="button" key={template.id} className="wf-template-card" onClick={() => onUseTemplate(template.id)}>
              <span className="wf-template-icon wf-tone-amber"><WfIcon name="sparkles" size={14} /></span>
              <span className="wf-template-copy"><strong>{template.name}</strong><small>{template.description}</small></span>
              <span className="wf-template-plus"><WfIcon name="plus" size={13} /></span>
            </button>
          })}
        </div>
      </div>
    </div> : <div className="wf-rail-body">
      <p className="wf-rail-note">{L('点击添加到画布中央，或拖拽到画布指定位置。', 'Click to add at the canvas center, or drag onto the canvas.')}</p>
      <div className="wf-palette">
        {PALETTE_GROUPS.map(group => <section key={group.id} className="wf-palette-group">
          <h3>{group.label}</h3>
          <div className="wf-palette-grid">
            {group.types.map(type => {
              const kind = NODE_KINDS[type]
              return <button type="button" key={type} draggable
                className={`wf-palette-node wf-tone-${kind.tone}`}
                onDragStart={event => { event.dataTransfer.setData('application/x-ofm-node', type); event.dataTransfer.effectAllowed = 'copy' }}
                onClick={() => onAddNode(type)} title={kind.description}>
                <span className="wf-node-icon"><WfIcon name={kind.icon} size={16} /></span>
                <span><strong>{kind.label}</strong><small>{kind.description}</small></span>
              </button>
            })}
          </div>
        </section>)}
      </div>
    </div>}
    <div className="wf-rail-foot">
      <span><kbd>Space</kbd> {L('平移', 'Pan')}</span>
      <span><kbd>⌘/Ctrl</kbd>+<kbd>↵</kbd> {L('运行', 'Run')}</span>
    </div>
  </aside>
}
