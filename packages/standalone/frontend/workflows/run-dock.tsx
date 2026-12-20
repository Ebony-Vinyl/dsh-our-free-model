import { useEffect, useMemo, useState } from 'react'
import { L, NODE_KINDS } from './catalog'
import { activityText, formatElapsed, formatTokens, shortModel, toolChips, usageTotal } from './live-format'
import { WfIcon } from './icons'
import type { NodeRun, NodeRunStatus, Workflow, WorkflowRun } from './types'

interface RunDockProps {
  run?: WorkflowRun | null
  workflow?: Workflow
  now?: number
  busy?: boolean
  onClose(): void
  onCancel(): void
  onRetry(): void
  onApprove(approved: boolean, note: string): void
}

const statusLabel = (status: string) => {
  const map: Record<string, string> = {
    queued: L('排队中', 'Queued'), running: L('运行中', 'Running'), waiting: L('等待审核', 'Waiting'),
    succeeded: L('运行成功', 'Succeeded'), failed: L('运行失败', 'Failed'), cancelled: L('已取消', 'Cancelled'),
    pending: L('等待', 'Pending'), skipped: L('已跳过', 'Skipped'),
  }
  return map[status] ?? status
}
const statusIcon = (status: NodeRunStatus | string) => {
  if (status === 'running') return 'loader'
  if (status === 'succeeded') return 'check'
  if (status === 'failed' || status === 'cancelled') return 'alert'
  if (status === 'waiting') return 'userCheck'
  return 'clock'
}
const formatDuration = (ms?: number | null) => {
  if (ms == null || !Number.isFinite(ms)) return '—'
  return ms < 1000 ? `${Math.round(ms)}ms` : `${(ms / 1000).toFixed(1)}s`
}
const stringifyOutput = (value: unknown) => {
  if (value === undefined) return ''
  if (typeof value === 'string') return value
  try { return JSON.stringify(value, null, 2) } catch { return String(value) }
}

export function RunDock({ run, workflow, now = Date.now(), busy = false, onClose, onCancel, onRetry, onApprove }: RunDockProps) {
  const [selected, setSelected] = useState('')
  const [note, setNote] = useState('')
  const [approvalError, setApprovalError] = useState('')
  const [tab, setTab] = useState<'output' | 'logs'>('output')
  const [copied, setCopied] = useState(false)
  const nodeOrder = workflow?.graph.nodes ?? []
  const graphIndex = new Map(nodeOrder.map((node, index) => [node.id, index]))
  const rows = nodeOrder.map(node => ({ node, record: run?.nodes[node.id] })).filter(row => row.record).sort((left, right) => {
    const a = left.record?.startedAt ? Date.parse(left.record.startedAt) : Number.MAX_SAFE_INTEGER
    const b = right.record?.startedAt ? Date.parse(right.record.startedAt) : Number.MAX_SAFE_INTEGER
    return a - b || (graphIndex.get(left.node.id) ?? 0) - (graphIndex.get(right.node.id) ?? 0)
  })
  useEffect(() => {
    if (!run) return
    if (selected && run.nodes[selected]) return
    const running = rows.find(row => row.record?.status === 'running' || row.record?.status === 'waiting')
    const failed = rows.find(row => row.record?.status === 'failed')
    setSelected(failed?.node.id ?? running?.node.id ?? rows.at(-1)?.node.id ?? nodeOrder[0]?.id ?? '')
  }, [run?.id, run?.status, rows.length])
  useEffect(() => { setCopied(false) }, [run?.id])
  const selectedRecord = run?.nodes[selected]
  const selectedNode = workflow?.graph.nodes.find(node => node.id === selected)
  const approvalNode = useMemo(() => Object.values(run?.nodes ?? {}).find(record => record.status === 'waiting' && record.approval?.decision === null), [run])
  const approvalNoteRequired = approvalNode?.approval?.noteRequired === true
  useEffect(() => { setNote(''); setApprovalError('') }, [run?.id, approvalNode?.nodeId])
  if (!run) return null
  const submitApproval = (approved: boolean) => {
    if (approvalNoteRequired && !note.trim()) {
      setApprovalError(L('请填写审批备注。', 'Enter an approval note.'))
      return
    }
    setApprovalError('')
    onApprove(approved, note)
  }
  const active = ['queued', 'running', 'waiting'].includes(run.status)
  const outputText = selectedRecord ? (selectedRecord.stream && selectedRecord.status === 'running' && !selectedRecord.output
    ? selectedRecord.stream
    : stringifyOutput(selectedRecord.output) || (selectedRecord.errorMessage ? '' : L('（此节点没有输出）', '(No output for this node)'))) : ''
  const tokenSummary = run.tokens ? `${run.tokens.total_tokens ?? (run.tokens.input_tokens ?? 0) + (run.tokens.output_tokens ?? 0)} ${L('tokens', 'tokens')}` : ''
  const selectedTools = toolChips(selectedRecord?.tools, 4)
  const selectedTokens = usageTotal(selectedRecord?.usage)
  const selectedElapsed = selectedRecord
    ? (selectedRecord.durationMs != null ? formatDuration(selectedRecord.durationMs) : formatElapsed(selectedRecord.startedAt, selectedRecord.completedAt, now))
    : ''
  const selectedActivity = selectedRecord ? activityText(selectedRecord.activity, selectedRecord.status) : ''
  return <section className="wf-dock" aria-label={L('运行监控', 'Run monitor')} data-testid="wf-run-dock">
    <header className="wf-dock-head">
      <div className="wf-dock-status">
        <span className={`wf-status-pill is-${run.status}`}><span className={`wf-status-icon is-${run.status}`}><WfIcon name={statusIcon(run.status)} size={13} /></span>{statusLabel(run.status)}</span>
        <strong>{run.workflowName}</strong>
        <code>{run.id.slice(0, 14)}</code>
        <span className="wf-dock-meta">{formatDuration(run.durationMs)} {tokenSummary && `· ${tokenSummary}`}</span>
      </div>
      <div className="wf-dock-actions">
        {active && <button type="button" className="wf-text-btn wf-danger" onClick={onCancel}><WfIcon name="stop" size={13} />{L('停止', 'Stop')}</button>}
        {!active && <button type="button" className="wf-text-btn" disabled={busy} onClick={onRetry}>
          <WfIcon name={busy ? 'loader' : 'refresh'} size={13} className={busy ? 'wf-spin' : undefined} />{L('再次运行', 'Run again')}
        </button>}
        <button type="button" className="wf-icon-btn" onClick={onClose} aria-label={L('关闭运行面板', 'Close run panel')}><WfIcon name="x" size={15} /></button>
      </div>
    </header>
    {run.status === 'waiting' && approvalNode && <div className="wf-approval-bar" role="status">
      <span className="wf-node-icon wf-tone-amber"><WfIcon name="userCheck" size={17} /></span>
      <div className="wf-approval-copy">
        <strong>{L('需要人工审核', 'Human approval required')}</strong>
        <p>{approvalNode.approval?.message}</p>
        {approvalNoteRequired && !approvalError && <small id="wf-approval-note-hint" className="wf-help">{L('必须填写备注后才能批准或拒绝。', 'A note is required before approving or rejecting.')}</small>}
        {approvalError && <small id="wf-approval-note-error" className="wf-field-error" role="alert">{approvalError}</small>}
      </div>
      <input
        className="wf-input wf-approval-note"
        data-required={approvalNoteRequired ? 'true' : undefined}
        value={note}
        onChange={event => {
          const value = event.target.value
          setNote(value)
          if (approvalError && value.trim()) setApprovalError('')
        }}
        placeholder={approvalNoteRequired ? L('备注（必填）', 'Note (required)') : L('备注（可选）', 'Note (optional)')}
        maxLength={2000}
        required={approvalNoteRequired}
        aria-required={approvalNoteRequired}
        aria-invalid={approvalError ? true : undefined}
        aria-describedby={approvalError ? 'wf-approval-note-error' : approvalNoteRequired ? 'wf-approval-note-hint' : undefined}
        aria-label={approvalNoteRequired ? L('审批备注（必填）', 'Approval note (required)') : L('审批备注（可选）', 'Approval note (optional)')}
      />
      <button type="button" className="wf-btn wf-btn-ghost" onClick={() => submitApproval(false)}>{L('拒绝', 'Reject')}</button>
      <button type="button" className="wf-btn wf-btn-primary" onClick={() => submitApproval(true)}><WfIcon name="check" size={14} />{L('批准继续', 'Approve')}</button>
    </div>}
    <div className="wf-dock-body">
      <div className="wf-dock-timeline" role="list">
        {rows.map(({ node, record }) => {
          const kind = NODE_KINDS[node.type]
          const elapsed = record!.status === 'running' || record!.status === 'waiting'
            ? formatElapsed(record!.startedAt, record!.completedAt, now)
            : formatDuration(record!.durationMs)
          return <button type="button" role="listitem" key={node.id} className={`wf-timeline-row is-${record!.status}${selected === node.id ? ' is-selected' : ''}`} onClick={() => setSelected(node.id)}>
            <span className={`wf-timeline-state is-${record!.status}`}><WfIcon name={record!.status === 'running' ? 'loader' : statusIcon(record!.status)} size={13} /></span>
            <span className={`wf-node-icon wf-tone-${kind.tone} wf-node-icon-sm`}><WfIcon name={kind.icon} size={14} /></span>
            <span className="wf-timeline-copy"><strong>{node.name}</strong><small>{statusLabel(record!.status)}</small></span>
            <span className="wf-timeline-time">{elapsed}</span>
          </button>
        })}
      </div>
      <div className="wf-dock-detail">
        <div className="wf-dock-detail-head">
          <div><span className="wf-dock-kind">{selectedNode ? NODE_KINDS[selectedNode.type].label : L('节点', 'Node')}</span><strong>{selectedNode?.name ?? selected ?? L('运行详情', 'Run details')}</strong></div>
          <div className="wf-dock-tabs">
            <button type="button" className={tab === 'output' ? 'is-active' : ''} onClick={() => setTab('output')}>{L('输出', 'Output')}</button>
            <button type="button" className={tab === 'logs' ? 'is-active' : ''} onClick={() => setTab('logs')}>{L('日志', 'Logs')}{selectedRecord?.logs?.length ? ` ${selectedRecord.logs.length}` : ''}</button>
          </div>
          {tab === 'output' && outputText && <button type="button" className="wf-text-btn" onClick={async () => { try { await navigator.clipboard.writeText(outputText); setCopied(true); setTimeout(() => setCopied(false), 1500) } catch {} }}>
            <WfIcon name={copied ? 'check' : 'copy'} size={13} />{copied ? L('已复制', 'Copied') : L('复制', 'Copy')}
          </button>}
        </div>
        {selectedRecord && (selectedRecord.model || selectedTokens != null || selectedActivity || selectedTools.length > 0) && <div className="wf-dock-live">
          <div className="wf-live-meta">
            {selectedRecord.model && <span title={selectedRecord.model}><WfIcon name="cpu" size={11} />{shortModel(selectedRecord.model)}</span>}
            {selectedElapsed && <span><WfIcon name="clock" size={11} />{selectedElapsed}</span>}
            {selectedTokens != null && <span><WfIcon name="activity" size={11} />{formatTokens(selectedTokens)}</span>}
          </div>
          {selectedActivity && <div className={`wf-live-activity${selectedRecord.status === 'running' || selectedRecord.status === 'waiting' ? ' is-running' : ''}`}>
            {selectedRecord.status === 'running' || selectedRecord.status === 'waiting' ? <span className="wf-pulse" /> : null}
            <span>{selectedActivity}</span>
          </div>}
          {selectedTools.length > 0 && <div className="wf-tool-row">{selectedTools.map(tool => <span key={tool.name} className={`wf-tool-chip is-${tool.status}`} title={tool.hint}>
            <i />{tool.name}{tool.count > 1 ? <b>{tool.count}</b> : null}
          </span>)}</div>}
        </div>}
        {tab === 'output' ? <div className="wf-dock-output" aria-live="polite">
          {selectedRecord?.status === 'failed' && <div className="wf-dock-error"><WfIcon name="alert" size={15} /><span>{selectedRecord.errorMessage || selectedRecord.error || L('节点执行失败', 'Node failed')}</span></div>}
          {selectedRecord?.status === 'skipped' && <p className="wf-help">{L('此节点未进入执行路径。', 'This node was not on an active execution path.')}</p>}
          {selectedRecord?.status === 'pending' && <p className="wf-help">{L('等待上游节点完成…', 'Waiting for upstream nodes…')}</p>}
          {selectedRecord?.status === 'running' && <span className="wf-streaming-badge"><span className="wf-pulse" />{L('实时输出', 'Live stream')}</span>}
          {outputText ? <pre className={`wf-output-pre${selectedRecord?.status === 'running' ? ' is-streaming' : ''}`}>{outputText}</pre> : selectedRecord?.status === 'succeeded' ? <p className="wf-help">{L('节点已完成，没有额外输出。', 'Node finished without extra output.')}</p> : null}
        </div> : <div className="wf-dock-logs">
          {!selectedRecord?.logs?.length && <p className="wf-help">{L('暂无日志。', 'No logs yet.')}</p>}
          {selectedRecord?.logs?.map((log, index) => <div key={index}><time>{new Date(log.at).toLocaleTimeString()}</time><code>{log.code}</code></div>)}
          {(selectedRecord?.approval || approvalNode) && <div className="wf-log-approval">
            <code>APPROVAL · {selectedRecord?.approval?.decision ?? L('等待决定', 'awaiting decision')}</code>
            {selectedRecord?.approval?.note && <p>{selectedRecord.approval.note}</p>}
          </div>}
        </div>}
      </div>
    </div>
  </section>
}
