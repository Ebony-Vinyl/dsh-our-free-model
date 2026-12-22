import { useEffect, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { NODE_KINDS, L, defaultConfig } from './catalog'
import { removeForcedJson, usesForcedJson } from './config-state.mjs'
import { WfIcon } from './icons'
import { TASK_DIFFICULTY_LABEL, TASK_DIFFICULTY_ORDER, TASK_STATUSES, TASK_STATUS_LABEL, taskDependents } from './task-utils'
import type {
  TaskDifficulty, ToolInfo, Workflow, WorkflowEdge, WorkflowModel, WorkflowNode, WorkflowSettings, WorkflowTask, WorkflowVariable,
} from './types'

interface InspectorProps {
  workflow: Workflow
  node?: WorkflowNode
  edge?: WorkflowEdge
  task?: WorkflowTask
  models: WorkflowModel[]
  tools: ToolInfo[]
  workspaces: { id: string; name: string; branch: string }[]
  onNodeChange(patch: { name?: string; outputKey?: string; config?: Record<string, any> }): void
  onEdgeChange(patch: Partial<WorkflowEdge>): void
  onWorkflowChange(patch: { name?: string; description?: string; variables?: WorkflowVariable[]; settings?: WorkflowSettings }): void
  onDeleteNode(): void
  onDeleteEdge(): void
  onTaskChange(patch: Partial<WorkflowTask>): void
  onDeleteTask(): void
  onOpenModelDialog(): void
  onClose?(): void
}

const inputClass = 'wf-input'
const selectClass = 'wf-select'

function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return <label className="wf-field"><span className="wf-field-label">{label}</span>{children}{hint && <span className="wf-field-hint">{hint}</span>}</label>
}

function NumberField({ value, min, max, step = 1, onChange }: { value: number | undefined; min?: number; max?: number; step?: number; onChange(value: number): void }) {
  return <input className={inputClass} type="number" value={value ?? ''} min={min} max={max} step={step}
    onChange={event => { const next = Number(event.target.value); if (Number.isFinite(next)) onChange(next) }} />
}

function Toggle({ checked, onChange, label }: { checked: boolean; onChange(value: boolean): void; label: string }) {
  return <button type="button" role="switch" aria-checked={checked} aria-label={label} className={`wf-switch${checked ? ' is-on' : ''}`} onClick={() => onChange(!checked)}><span /></button>
}

function JsonArea({ value, onChange, rows = 5, placeholder, validate }: {
  value: unknown; onChange(value: unknown): void; rows?: number; placeholder?: string; validate?(value: unknown): string | undefined
}) {
  const [text, setText] = useState(() => JSON.stringify(value ?? {}, null, 2))
  const [error, setError] = useState('')
  const dirty = useRef(false)
  const previous = useRef(value)
  useEffect(() => {
    let changed = false
    try { changed = JSON.stringify(value) !== JSON.stringify(previous.current) } catch { changed = true }
    if (!dirty.current || changed) {
      dirty.current = false
      setText(JSON.stringify(value ?? {}, null, 2))
      setError('')
    }
    previous.current = value
  }, [value])
  const commit = (next: string) => {
    setText(next)
    try {
      const parsed = JSON.parse(next)
      const invalid = validate?.(parsed)
      if (invalid) { setError(invalid); dirty.current = true; return }
      setError(''); onChange(parsed); dirty.current = false
    } catch { setError(L('JSON 格式无效', 'Invalid JSON')); dirty.current = true }
  }
  return <div className="wf-json-area">
    <textarea className={`${inputClass} wf-mono`} rows={rows} spellCheck={false} value={text} placeholder={placeholder}
      onChange={event => commit(event.target.value)} onBlur={() => { if (!error) dirty.current = false }} />
    {error && <span className="wf-field-error">{error}</span>}
  </div>
}

function TemplateArea({ value, onChange, rows = 5, placeholder, variables, nodes }: {
  value: string; onChange(value: string): void; rows?: number; placeholder?: string
  variables: WorkflowVariable[]; nodes: WorkflowNode[]
}) {
  const area = useRef<HTMLTextAreaElement>(null)
  const insert = (token: string) => {
    const element = area.current
    if (!element) { onChange(`${value}${token}`); return }
    const start = element.selectionStart ?? value.length, end = element.selectionEnd ?? value.length
    const next = `${value.slice(0, start)}${token}${value.slice(end)}`
    onChange(next)
    requestAnimationFrame(() => { element.focus(); const position = start + token.length; element.setSelectionRange(position, position) })
  }
  return <div className="wf-template-area">
    <textarea ref={area} className={`${inputClass} wf-mono`} rows={rows} spellCheck={false} value={value} placeholder={placeholder}
      onChange={event => onChange(event.target.value)} />
    <div className="wf-var-chips" aria-label={L('可用变量', 'Available variables')}>
      {['{{ input }}', '{{ input.text }}'].map(token => <button type="button" key={token} onClick={() => insert(token)}>{token}</button>)}
      {variables.map(variable => <button type="button" key={variable.name} onClick={() => insert(`{{ vars.${variable.name} }}`)}>{`{{ vars.${variable.name} }}`}</button>)}
      {nodes.slice(0, 6).map(node => <button type="button" key={node.id} onClick={() => insert(`{{ node.${node.outputKey ?? node.id}.text }}`)}>{`{{ node.${node.outputKey ?? node.id}.text }}`}</button>)}
    </div>
  </div>
}

export function WorkflowInspector({
  workflow, node, edge, task, models, tools, workspaces, onNodeChange, onEdgeChange, onWorkflowChange,
  onDeleteNode, onDeleteEdge, onTaskChange, onDeleteTask, onOpenModelDialog, onClose,
}: InspectorProps) {
  if (edge) return <EdgeInspector key={edge.id} edge={edge} onChange={onEdgeChange} onDelete={onDeleteEdge} onClose={onClose} />
  if (node) return <NodeInspector key={node.id} workflow={workflow} node={node} models={models} tools={tools} workspaces={workspaces}
    onChange={onNodeChange} onDelete={onDeleteNode} onClose={onClose} />
  if (task) return <TaskInspector key={task.id} workflow={workflow} task={task} onChange={onTaskChange} onDelete={onDeleteTask} onClose={onClose} />
  return <WorkflowSettingsPanel workflow={workflow} models={models} onChange={onWorkflowChange} onOpenModelDialog={onOpenModelDialog} onClose={onClose} />
}

function InspectorClose({ onClose }: { onClose?: () => void }) {
  if (!onClose) return null
  return <button type="button" className="wf-icon-btn" title={L('关闭设置', 'Close inspector')} aria-label={L('关闭设置', 'Close inspector')} onClick={onClose}><WfIcon name="x" size={15} /></button>
}

function Section({ title, children, action }: { title: string; children: ReactNode; action?: ReactNode }) {
  return <section className="wf-inspector-section">
    <div className="wf-inspector-section-head"><h3>{title}</h3>{action}</div>
    {children}
  </section>
}

function NodeInspector({ workflow, node, models, tools, workspaces, onChange, onDelete, onClose }: {
  workflow: Workflow; node: WorkflowNode; models: WorkflowModel[]; tools: ToolInfo[]; workspaces: { id: string; name: string; branch: string }[]
  onChange(patch: { name?: string; outputKey?: string; config?: Record<string, any> }): void
  onDelete(): void; onClose?: () => void
}) {
  const kind = NODE_KINDS[node.type]
  const config = node.config ?? {}
  const setConfig = (patch: Record<string, any>) => onChange({ config: { ...config, ...patch } })
  const modelValue = String(config.model ?? '')
  const selectedModel = models.find(row => row.id === modelValue)
  const defaultModel = workflow.graph.settings.defaultModel ?? ''
  const inheritLabel = defaultModel
    ? L(`继承工作流默认（${defaultModel}）`, `Inherit workflow default (${defaultModel})`)
    : L('继承工作流默认（未设置）', 'Inherit workflow default (unset)')
  const variables = workflow.graph.variables ?? []
  const promptNodes = workflow.graph.nodes.filter(row => row.id !== node.id && ['llm', 'agent', 'prompt', 'knowledge', 'code_review'].includes(row.type))

  return <div className="wf-inspector">
    <div className="wf-inspector-head">
      <span className={`wf-node-icon wf-tone-${kind.tone}`}><WfIcon name={kind.icon} size={18} /></span>
      <div><span className="wf-inspector-kind">{kind.label}</span><h2>{node.name}</h2></div>
      <div className="wf-inspector-head-actions">
        <button type="button" className="wf-icon-btn wf-danger" onClick={onDelete} title={L('删除节点', 'Delete node')}><WfIcon name="trash" size={15} /></button>
        <InspectorClose onClose={onClose} />
      </div>
    </div>
    <div className="wf-inspector-scroll">
      <Section title={L('基础', 'Basics')}>
        <Field label={L('节点名称', 'Node name')}><input className={inputClass} value={node.name} maxLength={80} onChange={event => onChange({ name: event.target.value })} /></Field>
        <Field label={L('输出变量名', 'Output key')} hint={L('下游可通过 {{ node.名称.* }} 引用；留空使用节点 ID。', 'Referenced downstream as {{ node.key.* }}; defaults to node ID.')}>
          <input className={inputClass} value={node.outputKey ?? ''} placeholder={node.id} maxLength={48}
            onChange={event => onChange({ outputKey: event.target.value.trim() || undefined })} />
        </Field>
      </Section>
      <Section title={L('配置', 'Configuration')}>
        {node.type === 'trigger' && <TriggerFields config={config} setConfig={setConfig} />}
        {node.type === 'prompt' && <TemplateArea value={String(config.template ?? '')} onChange={template => setConfig({ template })}
          variables={variables} nodes={promptNodes} rows={8} placeholder={L('支持 {{ input }}、{{ vars.name }} 与过滤器。', 'Supports {{ input }}, {{ vars.name }} and filters.')} />}
        {(node.type === 'llm' || node.type === 'agent') && <>
          <Field label={L('模型', 'Model')} hint={selectedModel?.contextWindow ? `${L('上下文', 'Context')} ${selectedModel.contextWindow.toLocaleString()}` : L('来自 OFM 统一模型路由', 'Routed by the unified OFM model runtime')}>
            <select className={selectClass} value={modelValue} onChange={event => setConfig({ model: event.target.value })}>
              <option value="">{inheritLabel}</option>
              {modelValue && !selectedModel && <option value={modelValue}>{modelValue}</option>}
              {models.map(row => <option value={row.id} key={row.id}>{row.id}</option>)}
            </select>
          </Field>
          <Field label={L('系统提示词', 'System prompt')}><TemplateArea value={String(config.system ?? '')} onChange={system => setConfig({ system })} variables={variables} nodes={promptNodes} rows={4} /></Field>
          <Field label={L('用户提示词', 'Prompt')}><TemplateArea value={String(config.prompt ?? '')} onChange={prompt => setConfig({ prompt })} variables={variables} nodes={promptNodes} rows={7} /></Field>
          <div className="wf-field-row">
            <Field label={L('温度', 'Temperature')}><NumberField value={config.temperature} min={0} max={2} step={0.1} onChange={temperature => setConfig({ temperature })} /></Field>
            <Field label={L('最大输出', 'Max tokens')}><NumberField value={config.maxTokens} min={1} step={128} onChange={maxTokens => setConfig({ maxTokens })} /></Field>
          </div>
          {node.type === 'llm' && <>
            <Field label={L('思考档位', 'Reasoning effort')}>
              <select disabled={!selectedModel?.efforts?.length || selectedModel.reasoning === false} className={selectClass} value={String(config.reasoningEffort ?? '')} onChange={event => setConfig({ reasoningEffort: event.target.value || undefined })}>
                <option value="">{selectedModel?.efforts?.length ? L('模型默认', 'Model default') : L('未声明', 'Not declared')}</option>
                {(selectedModel?.efforts ?? []).map(effort => <option value={effort} key={effort}>{effort}</option>)}
              </select>
            </Field>
            <p className="wf-help">{L('暂不支持强制 JSON 输出；请在提示词中说明所需 JSON 结构。', 'Forced JSON output is not supported; describe the required JSON structure in the prompt instead.')}</p>
            {usesForcedJson(config) && <div className="wf-inline-toggle">
              <span>{L('当前节点仍启用了已停用的强制 JSON 输出。', 'This node still enables the retired forced JSON output setting.')}</span>
              <button type="button" className="wf-text-btn" onClick={() => onChange({ config: removeForcedJson(config) })}>{L('移除此设置', 'Remove setting')}</button>
            </div>}
          </>}
          {node.type === 'agent' && <>
            <Field label={L('可用工具', 'Enabled tools')} hint={L('Agent 会在循环中按需调用所选工具。', 'The agent calls selected tools in a loop as needed.')}>
              <div className="wf-check-grid">
                {(tools.length ? tools : [{ name: 'web_search', description: L('公开网页搜索', 'Public web search'), inputSchema: {} }]).map(tool => {
                  const selected = Array.isArray(config.tools) && config.tools.includes(tool.name)
                  return <label key={tool.name} className={`wf-check-item${selected ? ' is-checked' : ''}`} title={tool.description}>
                    <input type="checkbox" checked={selected} onChange={event => {
                      const current = new Set<string>(Array.isArray(config.tools) ? config.tools : [])
                      if (event.target.checked) current.add(tool.name); else current.delete(tool.name)
                      setConfig({ tools: [...current] })
                    }} />
                    <span><strong>{tool.name}</strong><small>{tool.description || L('扩展工具', 'Extension tool')}</small></span>
                  </label>
                })}
              </div>
            </Field>
            <Field label={L('最大工具轮次', 'Max steps')}><NumberField value={config.maxSteps} min={1} max={16} onChange={maxSteps => setConfig({ maxSteps })} /></Field>
          </>}
        </>}
        {node.type === 'knowledge' && <>
          <Field label={L('检索问题', 'Query')}><TemplateArea value={String(config.query ?? '')} onChange={query => setConfig({ query })} variables={variables} nodes={promptNodes} rows={4} /></Field>
          <div className="wf-field-row">
            <Field label={L('模式', 'Mode')}><select className={selectClass} value={String(config.mode ?? 'answer')} onChange={event => setConfig({ mode: event.target.value })}>
              <option value="search">{L('仅检索片段', 'Retrieve excerpts')}</option><option value="answer">{L('生成引用回答', 'Answer with citations')}</option>
            </select></Field>
            <Field label={L('Top K', 'Top K')}><NumberField value={config.topK ?? 6} min={1} max={20} onChange={topK => setConfig({ topK })} /></Field>
          </div>
          {config.mode === 'answer' && <Field label={L('回答模型', 'Answer model')}>
            <select className={selectClass} value={modelValue} onChange={event => setConfig({ model: event.target.value })}>
            <option value="">{inheritLabel}</option>
              {models.map(row => <option value={row.id} key={row.id}>{row.id}</option>)}
            </select>
          </Field>}
        </>}
        {node.type === 'memory' && <MemoryFields config={config} setConfig={setConfig} models={models} defaultModel={defaultModel} />}
        {node.type === 'tool' && <>
          <Field label={L('工具', 'Tool')} hint={L('支持内置工具或已安装扩展工具（package/tool）。', 'Built-in tools or installed extension tools (package/tool).')}>
            <input className={inputClass} list="wf-tool-list" value={String(config.tool ?? '')} onChange={event => setConfig({ tool: event.target.value })} />
            <datalist id="wf-tool-list">{tools.map(tool => <option key={tool.name} value={tool.name} />)}</datalist>
          </Field>
          <Field label={L('输入参数', 'Input')} hint={L('JSON 或模板字符串，支持变量。', 'JSON or a template string with variables.')}>
            <JsonArea value={config.input ?? {}} onChange={input => setConfig({ input })} rows={5} />
          </Field>
        </>}
        {node.type === 'web_fetch' && <Field label={L('网页地址', 'Page URL')} hint={L('仅允许公网 HTTPS，自动拦截内网地址。', 'Public HTTPS only; private addresses are blocked.')}>
          <TemplateArea value={String(config.url ?? '')} onChange={url => setConfig({ url })} variables={variables} nodes={promptNodes} rows={2} />
        </Field>}
        {node.type === 'code' && <>
          <Field label={L('JavaScript', 'JavaScript')} hint={L('在隔离沙箱中运行，可访问 input / vars，必须 return 一个 JSON 值。', 'Runs in an isolated sandbox with input / vars; return a JSON value.')}>
            <textarea className={`${inputClass} wf-mono wf-code-area`} rows={10} spellCheck={false} value={String(config.code ?? '')} onChange={event => setConfig({ code: event.target.value })} />
          </Field>
          <Field label={L('输入', 'Input')}><JsonArea value={config.input ?? '{{ input }}'} onChange={input => setConfig({ input })} rows={3} /></Field>
          <Field label={L('超时（毫秒）', 'Timeout (ms)')}><NumberField value={config.timeoutMs ?? 5000} min={100} max={30000} step={500} onChange={timeoutMs => setConfig({ timeoutMs })} /></Field>
        </>}
        {node.type === 'condition' && <ConditionFields config={config} setConfig={setConfig} variables={variables} nodes={promptNodes} />}
        {node.type === 'switch' && <SwitchFields config={config} setConfig={setConfig} variables={variables} nodes={promptNodes} />}
        {node.type === 'loop' && <LoopFields config={config} setConfig={setConfig} variables={variables} nodes={promptNodes} models={models} defaultModel={defaultModel} />}
        {node.type === 'approval' && <>
          <Field label={L('审核说明', 'Message')}><TemplateArea value={String(config.message ?? '')} onChange={message => setConfig({ message })} variables={variables} nodes={promptNodes} rows={3} /></Field>
          <div className="wf-inline-toggle"><span>{L('必须填写备注', 'Require a note')}</span><Toggle checked={config.noteRequired === true} label={L('必须填写备注', 'Require a note')} onChange={noteRequired => setConfig({ noteRequired })} /></div>
        </>}
        {node.type === 'code_review' && <>
          <Field label={L('工作区', 'Workspace')} hint={L('留空时使用输入中的 diff 文本进行 OFM 模型审查。', 'Leave empty to review diff text from input with the OFM model.')}>
            <select className={selectClass} value={String(config.workspaceId ?? '')} onChange={event => setConfig({ workspaceId: event.target.value || undefined })}>
              <option value="">{L('不绑定工作区', 'No workspace')}</option>
              {workspaces.map(row => <option key={row.id} value={row.id}>{row.name} · {row.branch}</option>)}
            </select>
          </Field>
          <div className="wf-field-row">
            <Field label={L('审查范围', 'Scope')}><select className={selectClass} value={String(config.scope ?? 'uncommitted')} onChange={event => setConfig({ scope: event.target.value })}>
              <option value="uncommitted">{L('未提交变更', 'Uncommitted')}</option><option value="committed">{L('已提交变更', 'Committed')}</option><option value="all">{L('全部', 'All')}</option>
            </select></Field>
            <Field label={L('引擎', 'Engine')}><select className={selectClass} value={String(config.mode ?? 'auto')} onChange={event => setConfig({ mode: event.target.value })}>
              <option value="auto">{L('自动', 'Auto')}</option><option value="coderabbit">CodeRabbit</option><option value="ofm">OFM</option>
            </select></Field>
          </div>
          <Field label={L('基准分支', 'Base branch')}><input className={inputClass} value={String(config.base ?? '')} placeholder="main" onChange={event => setConfig({ base: event.target.value || undefined })} /></Field>
          <Field label={L('关注点', 'Focus')}><TemplateArea value={String(config.focus ?? '')} onChange={focus => setConfig({ focus })} variables={variables} nodes={promptNodes} rows={2} /></Field>
          <Field label={L('模型', 'Model')}>
            <select className={selectClass} value={modelValue} onChange={event => setConfig({ model: event.target.value || undefined })}>
              <option value="">{inheritLabel}</option>
              {models.map(row => <option value={row.id} key={row.id}>{row.id}</option>)}
            </select>
          </Field>
        </>}
        {node.type === 'output' && <Field label={L('返回内容', 'Value')} hint={L('可输出文本、对象或完整 JSON。', 'Return text, an object or full JSON.')}>
          <TemplateArea value={typeof config.value === 'string' ? config.value : JSON.stringify(config.value ?? '', null, 2)} onChange={value => setConfig({ value: value.startsWith('{') || value.startsWith('[') ? tryParse(value) ?? value : value })}
            variables={variables} nodes={promptNodes} rows={7} />
        </Field>}
        {node.type === 'parallel' && <p className="wf-help">{L('此节点会同时激活所有出发边，下游汇合节点会等待所有活跃分支完成。', 'This node activates every outgoing edge; downstream joins wait for all active branches.')}</p>}
      </Section>
    </div>
  </div>
}

function tryParse(text: string): unknown {
  try { return JSON.parse(text) } catch { return undefined }
}

function TriggerFields({ config, setConfig }: { config: Record<string, any>; setConfig(patch: Record<string, any>): void }) {
  const inputs = Array.isArray(config.inputs) ? config.inputs : []
  const update = (index: number, patch: Record<string, any>) => setConfig({ inputs: inputs.map((row: any, i: number) => i === index ? { ...row, ...patch } : row) })
  return <>
    <div className="wf-list-head"><span className="wf-field-label">{L('输入参数', 'Inputs')}</span><button type="button" className="wf-text-btn" onClick={() => setConfig({ inputs: [...inputs, { key: `input${inputs.length + 1}`, label: '', type: 'string', required: false, default: '' }] })}><WfIcon name="plus" size={13} />{L('添加', 'Add')}</button></div>
    {inputs.map((row: any, index: number) => <div className="wf-repeater" key={index}>
      <div className="wf-repeater-head"><strong>{row.label || row.key || `input${index + 1}`}</strong><button type="button" className="wf-icon-btn wf-danger" onClick={() => setConfig({ inputs: inputs.filter((_: unknown, i: number) => i !== index) })}><WfIcon name="trash" size={13} /></button></div>
      <div className="wf-field-row">
        <Field label="Key"><input className={inputClass} value={row.key ?? ''} onChange={event => update(index, { key: event.target.value })} /></Field>
        <Field label={L('标签', 'Label')}><input className={inputClass} value={row.label ?? ''} onChange={event => update(index, { label: event.target.value })} /></Field>
      </div>
      <div className="wf-field-row">
        <Field label={L('类型', 'Type')}><select className={selectClass} value={row.type ?? 'string'} onChange={event => update(index, { type: event.target.value })}>
          <option value="string">String</option><option value="text">Text</option><option value="number">Number</option><option value="boolean">Boolean</option><option value="json">JSON</option>
        </select></Field>
        <Field label={L('默认值', 'Default')}><input className={inputClass} value={typeof row.default === 'object' ? JSON.stringify(row.default) : String(row.default ?? '')} onChange={event => update(index, { default: row.type === 'json' ? tryParse(event.target.value) ?? event.target.value : event.target.value })} /></Field>
      </div>
      <label className="wf-check-line"><input type="checkbox" checked={row.required === true} onChange={event => update(index, { required: event.target.checked })} /><span>{L('必填', 'Required')}</span></label>
    </div>)}
  </>
}

function MemoryFields({ config, setConfig, models, defaultModel }: {
  config: Record<string, any>; setConfig(patch: Record<string, any>): void; models: WorkflowModel[]; defaultModel: string
}) {
  const mode = String(config.mode ?? 'recall')
  const inheritLabel = defaultModel
    ? L(`继承工作流默认（${defaultModel}）`, `Inherit workflow default (${defaultModel})`)
    : L('继承工作流默认（未设置）', 'Inherit workflow default (unset)')
  return <>
    <Field label={L('操作', 'Mode')}><select className={selectClass} value={mode} onChange={event => setConfig({ mode: event.target.value })}>
      <option value="recall">{L('召回记忆', 'Recall')}</option><option value="save">{L('保存记忆', 'Save')}</option><option value="distill">{L('蒸馏并保存', 'Distill & save')}</option>
    </select></Field>
    {mode === 'recall' && <Field label={L('检索问题', 'Query')}><input className={inputClass} value={String(config.query ?? '')} onChange={event => setConfig({ query: event.target.value })} /></Field>}
    {mode !== 'recall' && <Field label={L('记忆文本', 'Text')}><input className={inputClass} value={String(config.text ?? '')} placeholder="{{ input.text }}" onChange={event => setConfig({ text: event.target.value })} /></Field>}
    <div className="wf-field-row">
      <Field label={L('范围', 'Scope')}><select className={selectClass} value={String(config.scope ?? 'global')} onChange={event => setConfig({ scope: event.target.value })}>
        <option value="global">{L('全局', 'Global')}</option><option value="project">{L('项目', 'Project')}</option>
      </select></Field>
      <Field label={L('类型', 'Kind')}><select className={selectClass} value={String(config.kind ?? 'fact')} onChange={event => setConfig({ kind: event.target.value })}>
        <option value="fact">Fact</option><option value="preference">Preference</option><option value="decision">Decision</option><option value="procedure">Procedure</option><option value="note">Note</option>
      </select></Field>
    </div>
    {config.scope === 'project' && <Field label={L('项目标识', 'Project')}><input className={inputClass} value={String(config.project ?? '')} onChange={event => setConfig({ project: event.target.value || undefined })} /></Field>}
    {mode !== 'recall' && <Field label={L('标签（逗号分隔）', 'Tags (comma separated)')}><input className={inputClass} value={Array.isArray(config.tags) ? config.tags.join(', ') : ''} onChange={event => setConfig({ tags: event.target.value.split(',').map(row => row.trim()).filter(Boolean) })} /></Field>}
    {mode === 'save' && <Field label={L('重要度', 'Importance')}><NumberField value={config.importance ?? 0.5} min={0} max={1} step={0.1} onChange={importance => setConfig({ importance })} /></Field>}
    {mode === 'recall' && <Field label={L('上下文字符上限', 'Max context chars')}><NumberField value={config.maxChars ?? 4000} min={256} max={16000} step={256} onChange={maxChars => setConfig({ maxChars })} /></Field>}
    {mode === 'distill' && <Field label={L('蒸馏模型', 'Distill model')}>
      <select className={selectClass} value={String(config.model ?? '')} onChange={event => setConfig({ model: event.target.value || undefined })}>
        <option value="">{inheritLabel}</option>{models.map(row => <option value={row.id} key={row.id}>{row.id}</option>)}
      </select>
    </Field>}
  </>
}

function ConditionFields({ config, setConfig, variables, nodes }: { config: Record<string, any>; setConfig(patch: Record<string, any>): void; variables: WorkflowVariable[]; nodes: WorkflowNode[] }) {
  return <>
    <Field label={L('条件表达式', 'Expression')} hint={L('支持 && || !、比较、contains()、length()、empty()、exists()。', 'Supports && || !, comparisons, contains(), length(), empty(), exists().')}>
      <TemplateArea value={String(config.expression ?? '')} onChange={expression => setConfig({ expression })} variables={variables} nodes={nodes} rows={4} placeholder='contains(lower(input.text), "approved")' />
    </Field>
    <p className="wf-help">{L('true 分支走“是”，false 分支走“否”。', 'The true port routes on true; false routes otherwise.')}</p>
  </>
}

function SwitchFields({ config, setConfig, variables, nodes }: { config: Record<string, any>; setConfig(patch: Record<string, any>): void; variables: WorkflowVariable[]; nodes: WorkflowNode[] }) {
  const cases = Array.isArray(config.cases) ? config.cases : []
  const update = (index: number, patch: Record<string, any>) => setConfig({ cases: cases.map((row: any, i: number) => i === index ? { ...row, ...patch } : row) })
  return <>
    <Field label={L('分支值', 'Value')}><TemplateArea value={String(config.expression ?? '')} onChange={expression => setConfig({ expression })} variables={variables} nodes={nodes} rows={3} /></Field>
    <div className="wf-list-head"><span className="wf-field-label">{L('分支', 'Cases')}</span><button type="button" className="wf-text-btn" onClick={() => setConfig({ cases: [...cases, { id: `case${cases.length + 1}`, label: '', expression: '""' }] })}><WfIcon name="plus" size={13} />{L('添加', 'Add')}</button></div>
    {cases.map((row: any, index: number) => <div className="wf-repeater" key={index}>
      <div className="wf-repeater-head"><strong>{row.label || row.id}</strong><button type="button" className="wf-icon-btn wf-danger" onClick={() => setConfig({ cases: cases.filter((_: unknown, i: number) => i !== index) })}><WfIcon name="trash" size={13} /></button></div>
      <div className="wf-field-row">
        <Field label="ID"><input className={inputClass} value={row.id ?? ''} onChange={event => update(index, { id: event.target.value.replace(/[^a-zA-Z0-9_-]/g, '') })} /></Field>
        <Field label={L('标签', 'Label')}><input className={inputClass} value={row.label ?? ''} onChange={event => update(index, { label: event.target.value })} /></Field>
      </div>
      <Field label={L('匹配表达式', 'Match expression')}><input className={`${inputClass} wf-mono`} value={row.expression ?? ''} onChange={event => update(index, { expression: event.target.value })} /></Field>
    </div>)}
  </>
}

const LOOP_STEP_TYPES = ['prompt', 'llm', 'agent', 'knowledge', 'memory', 'tool', 'web_fetch', 'code'] as const

function LoopFields({ config, setConfig, variables, nodes, models, defaultModel }: {
  config: Record<string, any>; setConfig(patch: Record<string, any>): void; variables: WorkflowVariable[]; nodes: WorkflowNode[]; models: WorkflowModel[]; defaultModel: string
}) {
  const steps = Array.isArray(config.steps) ? config.steps : []
  const inheritLabel = defaultModel
    ? L(`继承工作流默认（${defaultModel}）`, `Inherit workflow default (${defaultModel})`)
    : L('继承工作流默认（未设置）', 'Inherit workflow default (unset)')
  const update = (index: number, patch: Record<string, any>) => setConfig({ steps: steps.map((row: any, i: number) => i === index ? { ...row, ...patch } : row) })
  const move = (index: number, direction: -1 | 1) => {
    const next = [...steps]
    const target = index + direction
    if (target < 0 || target >= next.length) return
    ;[next[index], next[target]] = [next[target], next[index]]
    setConfig({ steps: next })
  }
  return <>
    <Field label={L('迭代列表', 'Items')} hint={L('数组、JSON 字符串，或每行一项的文本模板。', 'An array, JSON string, or one item per line template.')}>
      <TemplateArea value={String(config.items ?? '')} onChange={items => setConfig({ items })} variables={variables} nodes={nodes} rows={3} />
    </Field>
    <div className="wf-field-row">
      <Field label={L('元素变量', 'Item var')}><input className={inputClass} value={String(config.itemVar ?? 'item')} onChange={event => setConfig({ itemVar: event.target.value.replace(/[^A-Za-z0-9_$]/g, '') || 'item' })} /></Field>
      <Field label={L('最大次数', 'Max iterations')}><NumberField value={config.maxIterations ?? 10} min={1} max={50} onChange={maxIterations => setConfig({ maxIterations })} /></Field>
    </div>
    <Field label={L('提前结束条件（可选）', 'Until condition (optional)')}><input className={`${inputClass} wf-mono`} value={String(config.until ?? '')} placeholder='contains(lower(accumulator.text), "done")' onChange={event => setConfig({ until: event.target.value || undefined })} /></Field>
    <div className="wf-list-head"><span className="wf-field-label">{L('循环步骤', 'Steps')}</span><button type="button" className="wf-text-btn" onClick={() => setConfig({ steps: [...steps, { type: 'llm', config: { model: '', prompt: '{{ input }}', maxTokens: 800 } }] })}><WfIcon name="plus" size={13} />{L('添加', 'Add')}</button></div>
    {steps.map((step: any, index: number) => <div className="wf-repeater" key={index}>
      <div className="wf-repeater-head">
        <strong>{index + 1}. {NODE_KINDS[step.type as keyof typeof NODE_KINDS]?.label ?? step.type}</strong>
        <div className="wf-repeater-actions">
          <button type="button" className="wf-icon-btn" disabled={index === 0} onClick={() => move(index, -1)}>↑</button>
          <button type="button" className="wf-icon-btn" disabled={index === steps.length - 1} onClick={() => move(index, 1)}>↓</button>
          <button type="button" className="wf-icon-btn wf-danger" onClick={() => setConfig({ steps: steps.filter((_: unknown, i: number) => i !== index) })}><WfIcon name="trash" size={13} /></button>
        </div>
      </div>
      <Field label={L('步骤类型', 'Step type')}><select className={selectClass} value={step.type} onChange={event => update(index, { type: event.target.value, config: defaultConfig(event.target.value as any) })}>
        {LOOP_STEP_TYPES.map(type => <option key={type} value={type}>{NODE_KINDS[type].label}</option>)}
      </select></Field>
      {(step.type === 'llm' || step.type === 'agent') && <Field label={L('模型', 'Model')}><select className={selectClass} value={String(step.config?.model ?? '')} onChange={event => update(index, { config: { ...(step.config ?? {}), model: event.target.value } })}>
        <option value="">{inheritLabel}</option>{models.map(row => <option key={row.id} value={row.id}>{row.id}</option>)}
      </select></Field>}
      {step.type === 'llm' && usesForcedJson(step.config) && <div className="wf-inline-toggle">
        <span>{L('此步骤仍启用了已停用的强制 JSON 输出。', 'This step still enables the retired forced JSON output setting.')}</span>
        <button type="button" className="wf-text-btn" onClick={() => update(index, { config: removeForcedJson(step.config) })}>{L('移除此设置', 'Remove setting')}</button>
      </div>}
      <Field label={L('步骤配置（JSON）', 'Step config (JSON)')}>
        <JsonArea value={step.config ?? {}} onChange={value => update(index, { config: value })} rows={5}
          validate={value => step.type === 'llm' && usesForcedJson(value)
            ? L('暂不支持强制 JSON 输出；请移除 "json": true，并在提示词中说明所需结构。', 'Forced JSON output is unsupported; remove "json": true and describe the required structure in the prompt.')
            : undefined} />
      </Field>
    </div>)}
  </>
}

function EdgeInspector({ edge, onChange, onDelete, onClose }: { edge: WorkflowEdge; onChange(patch: Partial<WorkflowEdge>): void; onDelete(): void; onClose?: () => void }) {
  return <div className="wf-inspector">
    <div className="wf-inspector-head">
      <span className="wf-node-icon wf-tone-slate"><WfIcon name="branch" size={18} /></span>
      <div><h2>{edge.sourcePort} → {edge.targetPort}</h2></div>
      <div className="wf-inspector-head-actions">
        <button type="button" className="wf-icon-btn wf-danger" onClick={onDelete}><WfIcon name="trash" size={15} /></button>
        <InspectorClose onClose={onClose} />
      </div>
    </div>
    <div className="wf-inspector-scroll">
      <Section title={L('连接设置', 'Connection')}>
        <Field label={L('标签', 'Label')}><input className={inputClass} value={edge.label ?? ''} maxLength={80} onChange={event => onChange({ label: event.target.value || undefined })} /></Field>
        <Field label={L('附加条件（可选）', 'Edge condition (optional)')} hint={L('条件为 false 时不激活该连接。', 'The edge is skipped when this expression is false.')}>
          <input className={`${inputClass} wf-mono`} value={edge.condition ?? ''} placeholder='contains(input.text, "urgent")' onChange={event => onChange({ condition: event.target.value || undefined })} />
        </Field>
        <dl className="wf-edge-meta">
          <div><dt>{L('源节点', 'Source')}</dt><dd>{edge.source}</dd></div>
          <div><dt>{L('端口', 'Port')}</dt><dd>{edge.sourcePort}</dd></div>
          <div><dt>{L('目标节点', 'Target')}</dt><dd>{edge.target}</dd></div>
        </dl>
      </Section>
    </div>
  </div>
}

function WorkflowSettingsPanel({ workflow, models, onChange, onOpenModelDialog, onClose }: {
  workflow: Workflow
  models: WorkflowModel[]
  onChange(patch: { name?: string; description?: string; variables?: WorkflowVariable[]; settings?: WorkflowSettings }): void
  onOpenModelDialog(): void
  onClose?: () => void
}) {
  const settings = workflow.graph.settings
  const variables = workflow.graph.variables ?? []
  return <div className="wf-inspector">
    <div className="wf-inspector-head">
      <span className="wf-node-icon wf-tone-slate"><WfIcon name="settings" size={18} /></span>
      <div><h2>{L('设置', 'Settings')}</h2></div>
      <InspectorClose onClose={onClose} />
    </div>
    <div className="wf-inspector-scroll">
      <Section title={L('基本信息', 'Overview')}>
        <Field label={L('名称', 'Name')}><input className={inputClass} value={workflow.name} maxLength={120} onChange={event => onChange({ name: event.target.value })} /></Field>
        <Field label={L('描述', 'Description')}><textarea className={inputClass} rows={3} value={workflow.description} maxLength={2000} onChange={event => onChange({ description: event.target.value })} /></Field>
      </Section>
      <Section title={L('模型', 'Model')} action={<button type="button" className="wf-text-btn" onClick={onOpenModelDialog}><WfIcon name="magic" size={13} />{L('AI 推荐', 'AI recommend')}</button>}>
        <Field label={L('工作流默认模型', 'Workflow default model')} hint={L('未单独指定模型的 AI 节点会自动继承；节点中已配置的模型预设保持不变。', 'AI nodes without their own model inherit it; explicit node presets stay unchanged.')}>
          <select className={selectClass} value={settings.defaultModel ?? ''} onChange={event => onChange({ settings: { ...settings, defaultModel: event.target.value || undefined } })}>
            <option value="">{L('不设置默认（节点各自选择）', 'No default (choose per node)')}</option>
            {settings.defaultModel && !models.some(row => row.id === settings.defaultModel) && <option value={settings.defaultModel}>{settings.defaultModel}</option>}
            {models.map(row => <option key={row.id} value={row.id}>{row.id}{row.contextWindow ? ` · ${Math.round(row.contextWindow / 1000)}k` : ''}</option>)}
          </select>
        </Field>
      </Section>
      <Section title={L('执行策略', 'Execution')}>
        <div className="wf-field-row">
          <Field label={L('超时（秒）', 'Timeout (s)')}><NumberField value={Math.round(settings.timeoutMs / 1000)} min={1} max={7200} onChange={value => onChange({ settings: { ...settings, timeoutMs: value * 1000 } })} /></Field>
          <Field label={L('并行度', 'Concurrency')}><NumberField value={settings.maxConcurrency} min={1} max={8} onChange={value => onChange({ settings: { ...settings, maxConcurrency: value } })} /></Field>
        </div>
        <Field label={L('失败策略', 'On error')}><select className={selectClass} value={settings.errorPolicy} onChange={event => onChange({ settings: { ...settings, errorPolicy: event.target.value as 'fail' | 'continue' } })}>
          <option value="fail">{L('停止整个运行', 'Fail the run')}</option><option value="continue">{L('继续其它分支', 'Continue other branches')}</option>
        </select></Field>
      </Section>
      <Section title={L('变量', 'Variables')} action={<button type="button" className="wf-text-btn" onClick={() => onChange({ variables: [...variables, { name: `var${variables.length + 1}`, type: 'string', default: '' }] })}><WfIcon name="plus" size={13} />{L('添加', 'Add')}</button>}>
        {!variables.length && <p className="wf-help">{L('变量可在提示词和条件中通过 {{ vars.name }} 引用，默认值会在运行时与输入合并。', 'Variables are referenced as {{ vars.name }} and merged with run input.')}</p>}
        {variables.map((variable, index) => <div className="wf-repeater" key={index}>
          <div className="wf-repeater-head"><strong>{variable.name}</strong><button type="button" className="wf-icon-btn wf-danger" onClick={() => onChange({ variables: variables.filter((_, i) => i !== index) })}><WfIcon name="trash" size={13} /></button></div>
          <div className="wf-field-row">
            <Field label={L('名称', 'Name')}><input className={inputClass} value={variable.name} onChange={event => onChange({ variables: variables.map((row, i) => i === index ? { ...row, name: event.target.value.replace(/[^A-Za-z0-9_$]/g, '') } : row) })} /></Field>
            <Field label={L('类型', 'Type')}><select className={selectClass} value={variable.type} onChange={event => onChange({ variables: variables.map((row, i) => i === index ? { ...row, type: event.target.value as WorkflowVariable['type'] } : row) })}>
              <option value="string">String</option><option value="number">Number</option><option value="boolean">Boolean</option><option value="json">JSON</option>
            </select></Field>
          </div>
          <Field label={L('默认值', 'Default')}><input className={inputClass} value={typeof variable.default === 'object' ? JSON.stringify(variable.default) : String(variable.default ?? '')}
            onChange={event => onChange({ variables: variables.map((row, i) => i === index ? { ...row, default: row.type === 'boolean' ? event.target.value === 'true' : row.type === 'number' ? Number(event.target.value) : row.type === 'json' ? tryParse(event.target.value) ?? event.target.value : event.target.value } : row) })} /></Field>
        </div>)}
      </Section>
    </div>
  </div>
}

function TaskInspector({ workflow, task, onChange, onDelete, onClose }: {
  workflow: Workflow
  task: WorkflowTask
  onChange(patch: Partial<WorkflowTask>): void
  onDelete(): void
  onClose?: () => void
}) {
  const tasks = workflow.graph.tasks ?? []
  const others = tasks.filter(row => row.id !== task.id)
  const dependents = taskDependents(task.id, tasks)
  const linkedNodes = workflow.graph.nodes.filter(node => (task.nodeIds ?? []).includes(node.id))
  const wouldCycle = (candidateId: string) => {
    const byId = new Map(tasks.map(row => [row.id, row]))
    const stack = [candidateId]
    const seen = new Set<string>()
    while (stack.length) {
      const id = stack.pop()!
      if (seen.has(id)) continue
      seen.add(id)
      if (id === task.id) return true
      for (const dependency of byId.get(id)?.dependsOn ?? []) stack.push(dependency)
    }
    return false
  }
  const toggleDependency = (candidateId: string) => {
    const current = task.dependsOn ?? []
    onChange({ dependsOn: current.includes(candidateId) ? current.filter(id => id !== candidateId) : [...current, candidateId] })
  }
  return <div className="wf-inspector wf-task-inspector">
    <div className="wf-inspector-head">
      <span className={`wf-node-icon wf-tone-${task.difficulty === 'easy' ? 'emerald' : task.difficulty === 'medium' ? 'blue' : task.difficulty === 'hard' ? 'amber' : 'rose'}`}><WfIcon name="tree" size={18} /></span>
      <div><span className="wf-inspector-kind">{task.id}</span><h2>{task.title}</h2></div>
      <div className="wf-inspector-head-actions">
        <button type="button" className="wf-icon-btn wf-danger" onClick={onDelete} title={L('删除任务', 'Delete task')}><WfIcon name="trash" size={15} /></button>
        <InspectorClose onClose={onClose} />
      </div>
    </div>
    <div className="wf-inspector-scroll">
      <Section title={L('任务信息', 'Task')}>
        <Field label={L('标题', 'Title')}><input className={inputClass} value={task.title} maxLength={140} onChange={event => onChange({ title: event.target.value })} /></Field>
        <Field label={L('描述', 'Description')}><textarea className={inputClass} rows={4} value={task.description} maxLength={4000} onChange={event => onChange({ description: event.target.value })} /></Field>
        <div className="wf-field-row">
          <Field label={L('状态', 'Status')}><select className={selectClass} value={task.status} onChange={event => onChange({ status: event.target.value as WorkflowTask['status'] })}>
            {TASK_STATUSES.map(status => <option key={status} value={status}>{TASK_STATUS_LABEL[status]}</option>)}
          </select></Field>
          <Field label={L('预计耗时（分钟）', 'Estimate (min)')}><NumberField value={task.estimateMinutes} min={1} max={100000} step={5} onChange={value => onChange({ estimateMinutes: value })} /></Field>
        </div>
        <Field label={L('验收标准', 'Acceptance criteria')}><textarea className={inputClass} rows={3} value={task.acceptance} maxLength={2000} placeholder={L('怎样的结果才算完成？', 'What proves this task is complete?')} onChange={event => onChange({ acceptance: event.target.value })} /></Field>
      </Section>
      <Section title={L('难度评估', 'Difficulty')}>
        <div className="wf-field-row">
          <Field label={L('难度档位', 'Level')}><select className={selectClass} value={task.difficulty} onChange={event => onChange({ difficulty: event.target.value as TaskDifficulty })}>
            {TASK_DIFFICULTY_ORDER.map(difficulty => <option key={difficulty} value={difficulty}>{TASK_DIFFICULTY_LABEL[difficulty]}</option>)}
          </select></Field>
          <Field label={L('难度分（1-100）', 'Score (1-100)')}><NumberField value={task.difficultyScore} min={1} max={100} onChange={value => onChange({ difficultyScore: Math.round(value) })} /></Field>
        </div>
        <div className="wf-task-score-bar" aria-hidden="true"><span style={{ width: `${Math.max(4, Math.min(100, task.difficultyScore))}%` }} /></div>
        <Field label={L('判定理由', 'Reason')}><textarea className={inputClass} rows={3} value={task.difficultyReason} maxLength={1000} onChange={event => onChange({ difficultyReason: event.target.value })} /></Field>
      </Section>
      <Section title={L('依赖关系', 'Dependencies')} action={<span className="wf-help">{L(`${task.dependsOn.length} 前置 · ${dependents.length} 后续`, `${task.dependsOn.length} before · ${dependents.length} after`)}</span>}>
        {!others.length && <p className="wf-help">{L('只有一个任务时还没有可连接的前置依赖。', 'Add another task to connect dependencies.')}</p>}
        {others.map(other => {
          const checked = (task.dependsOn ?? []).includes(other.id)
          const cycle = !checked && wouldCycle(other.id)
          return <label key={other.id} className={`wf-task-dep-option${cycle ? ' is-disabled' : ''}`} title={cycle ? L('会形成循环依赖', 'Would create a cycle') : undefined}>
            <input type="checkbox" checked={checked} disabled={cycle} onChange={() => toggleDependency(other.id)} />
            <span><strong>{other.title}</strong><small>{task.id} {L('依赖', 'depends on')} {other.id}</small></span>
            <span className={`wf-difficulty-pill is-${other.difficulty}`}>{TASK_DIFFICULTY_LABEL[other.difficulty] ?? other.difficulty}</span>
          </label>
        })}
        {dependents.length > 0 && <div className="wf-task-dependents"><span className="wf-field-label">{L('被以下任务依赖', 'Required by')}</span><div>{dependents.map(row => <span key={row.id} className="wf-chip">{row.title}</span>)}</div></div>}
      </Section>
      {linkedNodes.length > 0 && <Section title={L('关联流程节点', 'Linked nodes')}>
        <div className="wf-task-linked-nodes">{linkedNodes.map(node => <span key={node.id} className="wf-chip"><bdi>{node.name}</bdi><code>{node.id}</code></span>)}</div>
      </Section>}
    </div>
  </div>
}
