import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import {
  AlertTriangle, Check, CheckCircle2, ChevronRight, CircleDot, Clock, Code2, Copy, ExternalLink,
  FileDiff, FolderGit2, GitMerge, GitPullRequest, History, Info, Loader2, MessageSquare, Play, Plus, RefreshCw,
  Search, ShieldAlert, SquarePen, Terminal, Trash2, X, ThumbsUp, ThumbsDown, RotateCcw, Ban, Sparkles, ArrowRight,
} from '../system/icons'
import { WorkbenchDialog } from '../components/workbench-dialog'
import { getLocale } from '../i18n.mjs'
import { management, failureMessage } from '../management'
import type { Host } from '../types'
import { crApi, crError } from './api'
import type { ReviewFinding, ReviewRecord, ReviewStats, WorkspaceRow } from './api'
import { commandPollDelay, createLatestGuard, reviewTargetKey, shouldBootstrapCommandState, shouldClearReply } from './client-state.mjs'
import './code-review.css'

const T = (zh: string, en: string) => getLocale() === 'en' ? en : zh
const SEVERITY_ORDER = ['critical', 'major', 'minor', 'info', 'nitpick']
const SEVERITY_LABEL: Record<string, string> = { critical: T('严重', 'Critical'), major: T('重要', 'Major'), minor: T('次要', 'Minor'), info: T('信息', 'Info'), nitpick: T('细节', 'Nitpick') }
const relativeTime = (iso?: string) => {
  if (!iso) return ''
  const delta = Date.now() - Date.parse(iso)
  if (!Number.isFinite(delta)) return ''
  if (delta < 60_000) return T('刚刚', 'just now')
  if (delta < 3_600_000) return T(`${Math.floor(delta / 60_000)} 分钟前`, `${Math.floor(delta / 60_000)}m ago`)
  if (delta < 86_400_000) return T(`${Math.floor(delta / 3_600_000)} 小时前`, `${Math.floor(delta / 3_600_000)}h ago`)
  return T(`${Math.floor(delta / 86_400_000)} 天前`, `${Math.floor(delta / 86_400_000)}d ago`)
}
function useLatestGuard() {
  const ref = useRef<ReturnType<typeof createLatestGuard> | null>(null)
  if (!ref.current) ref.current = createLatestGuard()
  return ref.current
}
const commandCheatSheet = [
  { command: '@coderabbitai review', desc: T('对当前 MR 触发一次完整审查', 'Trigger a full review on the merge request') },
  { command: '@coderabbitai pause', desc: T('暂停后续 push 的自动审查', 'Pause automatic reviews for future pushes') },
  { command: '@coderabbitai resume', desc: T('恢复自动审查', 'Resume automatic reviews') },
  { command: '@coderabbitai ignore', desc: T('忽略当前 MR 的自动审查', 'Ignore automatic reviews for this merge request') },
  { command: '@coderabbitai configuration', desc: T('查看仓库的 CodeRabbit 配置', 'Show the repository configuration') },
  { command: '@coderabbitai full review', desc: T('忽略增量缓存，完整复查', 'Force a full review') },
  { command: '@coderabbitai summary', desc: T('重新生成 MR 摘要', 'Regenerate the merge request summary') },
  { command: '@coderabbitai help', desc: T('列出可用命令', 'List available commands') },
]

function Spinner() { return <Loader2 size={15} className="cr-spin" aria-hidden="true" /> }

function Notice({ kind = 'info', children }: { kind?: 'info' | 'warn' | 'error' | 'success'; children: ReactNode }) {
  return <div className={`cr-notice is-${kind}`} role={kind === 'error' ? 'alert' : 'status'}>
    {kind === 'error' ? <AlertTriangle size={15} /> : kind === 'success' ? <CheckCircle2 size={15} /> : <Info size={15} />}
    <div>{children}</div>
  </div>
}

function SeverityBadge({ severity }: { severity: string }) {
  const key = String(severity ?? 'info').toLowerCase()
  return <span className={`cr-severity is-${key}`}><span className="cr-severity-dot" />{SEVERITY_LABEL[key] ?? severity}</span>
}

function StatCard({ label, value, tone = 'neutral' }: { label: string; value: number | string; tone?: string }) {
  return <div className={`cr-stat cr-stat-${tone}`}><span>{label}</span><strong>{value}</strong></div>
}

function FindingCard({ finding, reviewId, onFix, onIgnore, gitlab, onThread, onReply, expanded, onToggle }: {
  finding: ReviewFinding; reviewId: string
  onFix(finding: ReviewFinding): void
  onIgnore?(finding: ReviewFinding): void
  gitlab?: boolean
  onThread?(finding: ReviewFinding, action: 'resolve' | 'reopen'): void
  onReply?(finding: ReviewFinding, body: string): Promise<boolean>
  expanded: boolean; onToggle(): void
}) {
  const [reply, setReply] = useState('')
  const replyRef = useRef('')
  const [replying, setReplying] = useState(false)
  const [sending, setSending] = useState(false)
  const severity = String(finding.severity ?? 'info').toLowerCase()
  const updateReply = (value: string) => {
    replyRef.current = value
    setReply(value)
  }
  const sendReply = async () => {
    if (sending || !replyRef.current.trim() || !onReply) return
    const draft = replyRef.current
    setSending(true)
    try {
      const delivered = await onReply(finding, draft.trim())
      if (shouldClearReply(delivered, replyRef.current, draft)) {
        replyRef.current = ''
        setReply('')
        setReplying(false)
      }
    } finally { setSending(false) }
  }
  return <article className={`cr-finding is-${severity}${finding.ignored ? ' is-ignored' : ''}${finding.resolved ? ' is-resolved' : ''}`} data-finding-id={finding.id}>
    <div className="cr-finding-bar" />
    <div className="cr-finding-main">
      <button type="button" className="cr-finding-head" onClick={onToggle} aria-expanded={expanded}>
        <span className="cr-finding-chevron"><ChevronRight size={15} /></span>
        <span className="cr-finding-title">
          <span className="cr-finding-meta"><SeverityBadge severity={finding.severity} />{finding.category && <span className="cr-category">{finding.category}</span>}
            <code className="cr-file">{finding.file}{finding.line ? `:${finding.line}` : ''}</code></span>
          <strong>{finding.title}</strong>
        </span>
        {finding.resolved && <span className="cr-state-pill is-resolved"><Check size={11} />{T('已解决', 'Resolved')}</span>}
        {finding.ignored && <span className="cr-state-pill is-ignored"><Ban size={11} />{T('已忽略', 'Ignored')}</span>}
      </button>
      {expanded && <div className="cr-finding-body">
        {finding.body && <p className="cr-finding-text">{finding.body}</p>}
        {finding.codegenInstructions && <div className="cr-fix-hint"><Sparkles size={13} /><div><strong>{T('修复建议', 'Fix guidance')}</strong><p>{finding.codegenInstructions}</p></div></div>}
        {finding.replies?.length ? <div className="cr-replies">{finding.replies.map((line, index) => <p key={index}>{line}</p>)}</div> : null}
        <div className="cr-finding-actions">
          <button type="button" className="cr-btn cr-btn-primary-soft" onClick={() => onFix(finding)}><Sparkles size={13} />{T('用 AI 修复', 'Fix with AI')}</button>
          {onIgnore && <button type="button" className="cr-btn" onClick={() => onIgnore(finding)}>{finding.ignored ? <RotateCcw size={13} /> : <Ban size={13} />}{finding.ignored ? T('取消忽略', 'Unignore') : T('忽略', 'Ignore')}</button>}
          {gitlab && onThread && <button type="button" className="cr-btn" onClick={() => onThread(finding, finding.resolved ? 'reopen' : 'resolve')}>{finding.resolved ? <RotateCcw size={13} /> : <Check size={13} />}{finding.resolved ? T('重新打开', 'Reopen') : T('标记已解决', 'Resolve')}</button>}
          {gitlab && onReply && <button type="button" className="cr-btn" disabled={sending} onClick={() => setReplying(value => !value)}><MessageSquare size={13} />{T('回复', 'Reply')}</button>}
          {finding.url && <a className="cr-btn" href={finding.url} target="_blank" rel="noreferrer"><ExternalLink size={13} />GitLab</a>}
        </div>
        {replying && <div className="cr-reply-box">
          <textarea className="cr-textarea" rows={3} value={reply} readOnly={sending} aria-busy={sending} onChange={event => updateReply(event.target.value)} placeholder={T('回复 CodeRabbit 讨论…', 'Reply to the CodeRabbit thread…')} />
          <div className="cr-reply-actions">
            <button type="button" className="cr-btn" disabled={sending} onClick={() => setReplying(false)}>{T('取消', 'Cancel')}</button>
            <button type="button" className="cr-btn cr-btn-primary" disabled={!reply.trim() || sending} onClick={() => void sendReply()}>{sending ? <Spinner /> : <MessageSquare size={13} />}{T('发送回复', 'Send reply')}</button>
          </div>
        </div>}
      </div>}
    </div>
  </article>
}

function PromptDialog({ open, title, prompt, onClose, onChange, onCopy, onOpenWorkflow }: {
  open: boolean; title: string; prompt: string; onClose(): void; onChange(value: string): void
  onCopy(): Promise<boolean> | boolean; onOpenWorkflow?(): Promise<boolean> | boolean
}) {
  const [copyState, setCopyState] = useState<'idle' | 'copied' | 'failed'>('idle')
  useEffect(() => { if (open) setCopyState('idle') }, [open])
  if (!open) return null
  return <WorkbenchDialog title={title} onClose={onClose}>
    <div className="cr-modal">
      <div className="cr-modal-intro"><span className="cr-icon-badge is-violet"><Sparkles size={17} weight="duotone" /></span>
        <div><strong>{T('修复提示词', 'Fix prompt')}</strong><p>{T('复制到任意 Agent 中使用。', 'Copy it into any agent.')}</p></div></div>
      <textarea className="cr-textarea cr-prompt-area" rows={14} value={prompt} onChange={event => { onChange(event.target.value); setCopyState('idle') }} spellCheck={false} />
      {copyState === 'copied' && <Notice kind="success">{T('提示词已复制到剪贴板。', 'Prompt copied to clipboard.')}</Notice>}
      {copyState === 'failed' && <Notice kind="error">{T('无法访问剪贴板，请手动选择文本复制。', 'Clipboard unavailable; select the text manually.')}</Notice>}
      <div className="cr-modal-actions">
        <button type="button" className="cr-btn" onClick={onClose}>{T('关闭', 'Close')}</button>
        {onOpenWorkflow && <button type="button" className="cr-btn" onClick={async () => {
          const copied = await onOpenWorkflow()
          if (!copied) setCopyState('failed')
        }}><ArrowRight size={13} />{T('复制并前往工作流', 'Copy & open workflows')}</button>}
        <button type="button" className="cr-btn cr-btn-primary" onClick={async () => {
          const copied = await onCopy()
          setCopyState(copied ? 'copied' : 'failed')
        }}>{copyState === 'copied' ? <Check size={13} /> : <Copy size={13} />}{copyState === 'copied' ? T('已复制', 'Copied') : T('复制提示词', 'Copy prompt')}</button>
      </div>
    </div>
  </WorkbenchDialog>
}

function CommandDialog({ open, mr, state, busy, error = '', onClose, onRun }: {
  open: boolean; mr?: any; state?: any; busy: boolean; onClose(): void
  error?: string
  onRun(action: 'pause' | 'resume' | 'cancel', until?: number): void
}) {
  const [timer, setTimer] = useState('none')
  useEffect(() => { if (open) setTimer('none') }, [open])
  if (!open) return null
  const until = timer === 'none' ? undefined : Date.now() + (timer === '1h' ? 3600_000 : timer === '1d' ? 86_400_000 : 7 * 86_400_000)
  return <WorkbenchDialog title={T('暂停 / 恢复审查', 'Pause / resume reviews')} onClose={onClose} busy={busy}>
    <div className="cr-modal">
      {mr ? <>
        <div className="cr-modal-intro"><span className="cr-icon-badge is-amber"><Clock size={17} weight="duotone" /></span>
          <div><strong>{mr.title || `${mr.repo} !${mr.iid}`}</strong><p>{T('命令会以你的 GitLab 账号发布到该 MR。', 'Posted to this MR as your GitLab account.')}</p></div></div>
        <div className="cr-command-grid">
          <button type="button" className="cr-command-option" disabled={busy} onClick={() => onRun('pause', until)}>
            <ThumbsDown size={16} /><div><strong>{T('暂停自动审查', 'Pause reviews')}</strong><small>{T('发布 @coderabbitai pause', 'Posts @coderabbitai pause')}</small></div>
          </button>
          <button type="button" className="cr-command-option" disabled={busy} onClick={() => onRun('resume')}>
            <ThumbsUp size={16} /><div><strong>{T('恢复自动审查', 'Resume reviews')}</strong><small>{T('发布 @coderabbitai resume', 'Posts @coderabbitai resume')}</small></div>
          </button>
        </div>
        <label className="cr-field"><span>{T('暂停后自动恢复（可选，仅暂停时生效）', 'Optional timed resume (applies to pause)')}</span>
          <select className="cr-select" value={timer} onChange={event => setTimer(event.target.value)}>
            <option value="none">{T('手动恢复', 'Resume manually')}</option>
            <option value="1h">{T('1 小时后', 'After 1 hour')}</option>
            <option value="1d">{T('1 天后', 'After 1 day')}</option>
            <option value="7d">{T('7 天后', 'After 7 days')}</option>
          </select>
        </label>
        <p className="cr-help">{T('定时恢复需要保持本页面或 OFM 服务运行。', 'Timed resume needs this page or the OFM service running.')}</p>
      </> : <Notice>{T('请先选择一个 GitLab MR。', 'Select a GitLab merge request first.')}</Notice>}
      {state?.message && <Notice kind="success">{state.message}</Notice>}
      {error && <Notice kind="error">{error}</Notice>}
      {state?.timer && <Notice kind="warn">{T('已设定自动恢复：', 'Timed resume scheduled: ')}{new Date(state.timer.until).toLocaleString()}<button type="button" className="cr-link-btn" disabled={busy} onClick={() => onRun('cancel')}>{T('取消计时', 'Cancel timer')}</button></Notice>}
      <div className="cr-modal-actions"><button type="button" className="cr-btn" onClick={onClose}>{T('关闭', 'Close')}</button></div>
    </div>
  </WorkbenchDialog>
}

export default function CodeReview({ host }: { host?: Host }) {
  const [workspaces, setWorkspaces] = useState<WorkspaceRow[]>([])
  const [cli, setCli] = useState({ coderabbit: false, glab: false, git: false })
  const [workspaceId, setWorkspaceId] = useState('')
  const [status, setStatus] = useState<WorkspaceRow | null>(null)
  const [statusError, setStatusError] = useState('')
  const [reviews, setReviews] = useState<ReviewRecord[]>([])
  const [activeReview, setActiveReview] = useState<ReviewRecord | null>(null)
  const [models, setModels] = useState<{ id: string }[]>([])
  const [loading, setLoading] = useState(true)
  const [workspaceLoading, setWorkspaceLoading] = useState(false)
  const [activeReviewLoading, setActiveReviewLoading] = useState(false)
  const [error, setError] = useState('')
  const [toast, setToast] = useState('')
  const [railOpen, setRailOpen] = useState(false)
  const railRef = useRef<HTMLElement>(null)
  const mainRef = useRef<HTMLElement>(null)
  const railToggleRef = useRef<HTMLButtonElement>(null)
  const [tab, setTab] = useState<'triage' | 'gitlab' | 'usage' | 'commands'>('triage')
  const [newPath, setNewPath] = useState('')
  const [adding, setAdding] = useState(false)
  const [showPath, setShowPath] = useState(false)
  const [config, setConfig] = useState({ scope: 'uncommitted', base: '', mode: 'auto', focus: '', model: '' })
  const [reviewJob, setReviewJob] = useState<{ jobId: string; reviewId: string; phase: string; workspaceId: string } | null>(null)
  const [startingReview, setStartingReview] = useState(false)
  const [severityFilter, setSeverityFilter] = useState('open')
  const [findingQuery, setFindingQuery] = useState('')
  const [expanded, setExpanded] = useState('')
  const [showIgnored, setShowIgnored] = useState(false)
  const [promptDialog, setPromptDialog] = useState<{ title: string; prompt: string; findingIds: string[] } | null>(null)
  const [inbox, setInbox] = useState<any[]>([])
  const [inboxState, setInboxState] = useState<'idle' | 'loading' | 'ready' | 'unconfigured' | 'error'>('idle')
  const [inboxError, setInboxError] = useState('')
  const [mrQuery, setMrQuery] = useState('')
  const [activeMr, setActiveMr] = useState<ReviewRecord | null>(null)
  const [mrTarget, setMrTarget] = useState<{ repo: string; iid: number; url: string; title?: string } | null>(null)
  const [mrDiffs, setMrDiffs] = useState<{ rows: { file: string; status: string; diff: string; limited?: boolean }[]; more?: boolean } | null>(null)
  const [mrLoading, setMrLoading] = useState(false)
  const [usage, setUsage] = useState<{ installed: boolean; text: string; error?: string } | null>(null)
  const [commandState, setCommandState] = useState<any>(null)
  const [commandOpen, setCommandOpen] = useState(false)
  const [commandBusy, setCommandBusy] = useState(false)
  const [commandError, setCommandError] = useState('')
  const [commandQuery, setCommandQuery] = useState('')
  const [copiedCommand, setCopiedCommand] = useState('')
  const jobPoll = useRef<ReturnType<typeof setTimeout> | null>(null)
  const alive = useRef(true)
  const reviewStartLock = useRef(false)
  const commandBusyRef = useRef(false)
  const selectedWorkspaceRef = useRef('')
  const localReviewTargetRef = useRef('')
  const mrTargetRef = useRef('')
  const workspaceGate = useLatestGuard()
  const reviewGate = useLatestGuard()
  const inboxGate = useLatestGuard()
  const mrGate = useLatestGuard()
  const usageGate = useLatestGuard()
  const jobGate = useLatestGuard()
  const fixPromptGate = useLatestGuard()
  const commandGate = useLatestGuard()

  useEffect(() => {
    alive.current = true
    return () => { alive.current = false; if (jobPoll.current) clearTimeout(jobPoll.current) }
  }, [])
  useEffect(() => { if (!toast) return; const t = setTimeout(() => setToast(''), 2600); return () => clearTimeout(t) }, [toast])
  useEffect(() => { if (!error) return; /* error stays until dismissed or next action */ }, [error])
  useEffect(() => {
    if (!railOpen) return
    const panel = railRef.current
    const main = mainRef.current
    main?.setAttribute('inert', '')
    const frame = requestAnimationFrame(() => {
      const first = panel?.querySelector<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])')
      ;(first ?? panel)?.focus()
    })
    const onKey = (event: KeyboardEvent) => {
      if (document.querySelector('dialog[open]')) return
      if (event.key === 'Escape') {
        event.preventDefault()
        main?.removeAttribute('inert')
        setRailOpen(false)
        requestAnimationFrame(() => railToggleRef.current?.focus())
        return
      }
      if (event.key !== 'Tab' || !panel) return
      const items = [...panel.querySelectorAll<HTMLElement>('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], [tabindex]:not([tabindex="-1"])')]
        .filter(item => item.offsetParent !== null)
      if (!items.length) { event.preventDefault(); panel.focus(); return }
      const first = items[0]
      const last = items[items.length - 1]
      const active = document.activeElement
      if (event.shiftKey && (active === first || !panel.contains(active))) { event.preventDefault(); last.focus() }
      else if (!event.shiftKey && (active === last || !panel.contains(active))) { event.preventDefault(); first.focus() }
    }
    window.addEventListener('keydown', onKey)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('keydown', onKey)
      main?.removeAttribute('inert')
    }
  }, [railOpen])

  const notify = (message: string) => setToast(message)

  const loadUsage = useCallback(async (id: string, selectionToken?: number) => {
    const token = usageGate.begin()
    const current = () => alive.current && usageGate.isCurrent(token)
      && (selectionToken === undefined || workspaceGate.isCurrent(selectionToken))
    try { const value = await crApi.usage(id); if (current()) setUsage(value) }
    catch { if (current()) setUsage({ installed: cli.coderabbit, text: '', error: 'USAGE_UNAVAILABLE' }) }
  }, [cli.coderabbit, usageGate, workspaceGate])

  const loadReview = useCallback(async (id: string, selectionToken?: number) => {
    const token = reviewGate.begin()
    fixPromptGate.invalidate()
    localReviewTargetRef.current = ''
    const current = () => alive.current && reviewGate.isCurrent(token)
      && (selectionToken === undefined || workspaceGate.isCurrent(selectionToken))
    setError('')
    setActiveReviewLoading(true)
    try {
      const result = await crApi.review(id)
      if (current()) {
        localReviewTargetRef.current = reviewTargetKey(result.review)
        setActiveReview(result.review)
      }
    } catch (reason) {
      if (current()) setError(crError(reason))
    } finally {
      if (current()) setActiveReviewLoading(false)
    }
  }, [reviewGate, workspaceGate, fixPromptGate])

  const loadWorkspaceData = useCallback(async (id: string, suppliedToken?: number) => {
    const token = suppliedToken ?? workspaceGate.begin()
    if (!workspaceGate.isCurrent(token)) return
    setError('')
    setWorkspaceLoading(true)
    try {
      const [statusResult, reviewsResult] = await Promise.allSettled([
        crApi.status(id),
        crApi.reviews({ workspaceId: id, limit: 30 }),
      ])
      if (!alive.current || !workspaceGate.isCurrent(token)) return
      if (statusResult.status === 'rejected') {
        setStatus(null)
        setStatusError(crError(statusResult.reason))
      } else {
        setStatus(statusResult.value)
        setStatusError('')
      }
      if (reviewsResult.status === 'rejected') {
        setReviews([])
        setActiveReview(null)
        setActiveReviewLoading(false)
        setError(crError(reviewsResult.reason))
        fixPromptGate.invalidate()
        localReviewTargetRef.current = ''
      } else {
        const rows = reviewsResult.value.reviews
        setReviews(rows)
        const first = rows[0]
        if (first) await loadReview(first.id, token)
        else {
          setActiveReview(null)
          setActiveReviewLoading(false)
          fixPromptGate.invalidate()
          localReviewTargetRef.current = ''
        }
      }
      if (alive.current && workspaceGate.isCurrent(token)) {
        fixPromptGate.invalidate()
        void loadUsage(id, token)
      }
    } catch (reason) {
      if (alive.current && workspaceGate.isCurrent(token)) setError(crError(reason))
    } finally {
      if (alive.current && workspaceGate.isCurrent(token)) setWorkspaceLoading(false)
    }
  }, [loadReview, loadUsage, workspaceGate, fixPromptGate])

  const selectWorkspace = useCallback(async (id: string) => {
    const selection = workspaceGate.begin()
    selectedWorkspaceRef.current = id
    reviewGate.invalidate()
    inboxGate.invalidate()
    mrGate.invalidate()
    usageGate.invalidate()
    fixPromptGate.invalidate()
    localReviewTargetRef.current = ''
    mrTargetRef.current = ''
    setRailOpen(false)
    setActiveReviewLoading(false)
    setWorkspaceId(id)
    setStatus(null); setStatusError(''); setReviews([]); setActiveReview(null); setUsage(null)
    try { localStorage.setItem('ofm-code-review-workspace', id) } catch {}
    setActiveMr(null); setMrTarget(null); setMrDiffs(null); setMrLoading(false); setInbox([]); setInboxState('idle')
    await loadWorkspaceData(id, selection)
  }, [workspaceGate, reviewGate, inboxGate, mrGate, usageGate, fixPromptGate, loadWorkspaceData])

  const loadInbox = useCallback(async (id = workspaceId) => {
    const token = inboxGate.begin()
    setInboxState('loading'); setInboxError('')
    try {
      const result = await crApi.inbox(id || undefined)
      if (!alive.current || !inboxGate.isCurrent(token) || selectedWorkspaceRef.current !== id) return
      if (!result.hostConfigured) { setInbox([]); setInboxState('unconfigured'); return }
      setInbox(result.mrs); setInboxState('ready')
    } catch (reason) {
      if (alive.current && inboxGate.isCurrent(token) && selectedWorkspaceRef.current === id) {
        setInboxState('error'); setInboxError(crError(reason))
      }
    }
  }, [workspaceId, inboxGate])

  useEffect(() => {
    let cancelled = false
    void (async () => {
      setLoading(true); setError('')
      try {
        const [workspaceResult, modelResult] = await Promise.all([
          crApi.workspaces(),
          management<{ models: { id: string }[] }>('/local-hub/workflow-models').catch(() => ({ models: [] })),
        ])
        if (cancelled) return
        setWorkspaces(workspaceResult.workspaces); setCli(workspaceResult.cli); setModels(modelResult.models)
        let saved = ''
        try { saved = localStorage.getItem('ofm-code-review-workspace') ?? '' } catch {}
        const first = workspaceResult.workspaces.find(row => row.id === saved) ?? workspaceResult.workspaces[0]
        if (first) {
          selectedWorkspaceRef.current = first.id
          setWorkspaceId(first.id)
          await loadWorkspaceData(first.id, workspaceGate.begin())
        }
      } catch (reason) { if (!cancelled) setError(crError(reason)) }
      finally { if (!cancelled) setLoading(false) }
    })()
    return () => { cancelled = true }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  useEffect(() => {
    if (tab === 'gitlab' && workspaceId && inboxState === 'idle') void loadInbox(workspaceId)
  }, [tab, workspaceId, inboxState, loadInbox])

  const loadCommands = useCallback(async () => {
    if (commandBusyRef.current) return
    const token = commandGate.begin()
    try {
      const result = await crApi.commands()
      if (alive.current && commandGate.isCurrent(token)) setCommandState(result.state)
    } catch { /* retry from the usage tab */ }
  }, [commandGate])

  const tickCommands = useCallback(async () => {
    if (commandBusyRef.current) return
    const token = commandGate.begin()
    try {
      const result = await crApi.tick()
      if (alive.current && commandGate.isCurrent(token)) setCommandState(result.state)
    } catch { /* next tick retries */ }
  }, [commandGate])

  useEffect(() => {
    if (shouldBootstrapCommandState(alive.current)) void loadCommands()
  }, [loadCommands])

  useEffect(() => {
    const delay = commandPollDelay(commandState)
    if (delay === null) return
    const timer = setInterval(() => { void tickCommands() }, delay)
    return () => clearInterval(timer)
  }, [commandState?.timer?.until, tickCommands])

  useEffect(() => {
    if (tab !== 'usage' || !workspaceId) return
    void loadUsage(workspaceId)
    void loadCommands()
  }, [tab, workspaceId, loadUsage, loadCommands])

  const addWorkspace = async () => {
    if (!newPath.trim() || adding) return
    setAdding(true); setError('')
    try {
      const result = await crApi.addWorkspace(newPath.trim())
      const listed = await crApi.workspaces()
      setWorkspaces(listed.workspaces); setCli(listed.cli); setNewPath(''); setShowPath(false)
      await selectWorkspace(result.workspace.id)
      notify(T('工作区已添加', 'Workspace added'))
    } catch (reason) { setError(crError(reason)) }
    finally { setAdding(false) }
  }

  const removeWorkspace = async (id: string) => {
    try {
      await crApi.removeWorkspace(id)
      const listed = await crApi.workspaces()
      setWorkspaces(listed.workspaces)
      if (selectedWorkspaceRef.current === id) {
        const next = listed.workspaces[0]
        if (next) await selectWorkspace(next.id)
        else {
          selectedWorkspaceRef.current = ''
          workspaceGate.invalidate()
          reviewGate.invalidate()
          inboxGate.invalidate()
          mrGate.invalidate()
          usageGate.invalidate()
          fixPromptGate.invalidate()
          localReviewTargetRef.current = ''
          mrTargetRef.current = ''
          setRailOpen(false)
          setWorkspaceLoading(false)
          setActiveReviewLoading(false)
          setWorkspaceId(''); setStatus(null); setReviews([]); setActiveReview(null); setUsage(null)
          setActiveMr(null); setMrTarget(null); setMrDiffs(null); setMrLoading(false); setInbox([]); setInboxState('idle')
        }
      }
      notify(T('工作区已移除', 'Workspace removed'))
    } catch (reason) { setError(crError(reason)) }
  }

  const pollJob = useCallback(async (jobId: string, reviewId: string, workspace: string, jobToken: number) => {
    try {
      const result = await crApi.job(jobId)
      if (!alive.current || !jobGate.isCurrent(jobToken)) return
      if (['succeeded', 'failed', 'cancelled'].includes(result.job.state)) {
        setReviewJob(prev => prev?.jobId === jobId ? null : prev)
        if (result.job.state === 'succeeded') {
          if (selectedWorkspaceRef.current === workspace) {
            const selection = workspaceGate.begin()
            await loadWorkspaceData(workspace, selection)
            if (alive.current && workspaceGate.isCurrent(selection) && selectedWorkspaceRef.current === workspace) {
              await loadReview(reviewId, selection)
            }
          }
          if (selectedWorkspaceRef.current === workspace) notify(T('代码审查完成', 'Code review finished'))
        } else if (result.job.state === 'failed') {
          if (selectedWorkspaceRef.current === workspace) {
            setError(T(`审查失败：${result.job.errorCode ?? '未知错误'}`, `Review failed: ${result.job.errorCode ?? 'unknown error'}`))
          }
        } else if (selectedWorkspaceRef.current === workspace) notify(T('审查已取消', 'Review cancelled'))
        return
      }
      setReviewJob(prev => prev?.jobId === jobId ? { ...prev, phase: result.job.phase } : prev)
      jobPoll.current = setTimeout(() => void pollJob(jobId, reviewId, workspace, jobToken), 700)
    } catch {
      if (alive.current && jobGate.isCurrent(jobToken)) {
        jobPoll.current = setTimeout(() => void pollJob(jobId, reviewId, workspace, jobToken), 1200)
      }
    }
  }, [jobGate, workspaceGate, loadReview, loadWorkspaceData])

  const startReview = async () => {
    if (!workspaceId || reviewJob || reviewStartLock.current) return
    const workspace = workspaceId
    const jobToken = jobGate.begin()
    reviewStartLock.current = true
    setStartingReview(true)
    fixPromptGate.invalidate()
    localReviewTargetRef.current = ''
    setError(''); setActiveReview(null)
    try {
      const result = await crApi.localReview(workspace, {
        scope: config.scope, ...(config.scope !== 'uncommitted' && config.base.trim() ? { base: config.base.trim() } : {}),
        mode: config.mode, ...(config.focus.trim() ? { focus: config.focus.trim() } : {}), ...(config.model ? { model: config.model } : {}),
      })
      if (!alive.current || !jobGate.isCurrent(jobToken)) return
      setReviewJob({ jobId: result.job.id, reviewId: result.reviewId, phase: 'preflight', workspaceId: workspace })
      void pollJob(result.job.id, result.reviewId, workspace, jobToken)
    } catch (reason) {
      if (alive.current && jobGate.isCurrent(jobToken) && selectedWorkspaceRef.current === workspace) setError(crError(reason))
    } finally {
      reviewStartLock.current = false
      if (alive.current) setStartingReview(false)
    }
  }

  const openFixPrompt = async (review: ReviewRecord, findingIds?: string[]) => {
    const workspace = selectedWorkspaceRef.current
    const expected = reviewTargetKey(review)
    const isMr = Boolean(review.mr?.repo && review.mr?.iid)
    const targetMatches = () => (isMr ? mrTargetRef.current : localReviewTargetRef.current) === expected
    if (!targetMatches()) return
    const token = fixPromptGate.begin()
    try {
      const options = { ...(findingIds ? { findingIds } : {}), includeNits: true, mode: 'copy' as const }
      const result = review.mr?.repo && review.mr?.iid
        ? await crApi.gitlabFixPrompt(review.mr.repo, review.mr.iid, options)
        : await crApi.fixPrompt(review.id, options)
      if (!alive.current || !fixPromptGate.isCurrent(token)
        || selectedWorkspaceRef.current !== workspace || !targetMatches()) return
      setPromptDialog({ title: findingIds?.length === 1 ? T('修复单个问题', 'Fix one finding') : T('修复全部问题', 'Fix all issues'), prompt: result.prompt, findingIds: result.findingIds ?? findingIds ?? [] })
    } catch (reason) {
      if (alive.current && fixPromptGate.isCurrent(token)
        && selectedWorkspaceRef.current === workspace && targetMatches()) setError(crError(reason))
    }
  }

  const toggleIgnore = async (review: ReviewRecord, finding: ReviewFinding) => {
    const workspace = selectedWorkspaceRef.current
    const token = reviewGate.begin()
    try {
      const result = await crApi.ignore(review.id, finding.id, !finding.ignored)
      if (!alive.current || !reviewGate.isCurrent(token) || selectedWorkspaceRef.current !== workspace) return
      if (review === activeMr) setActiveMr(result.review)
      else setActiveReview(result.review)
    } catch (reason) {
      if (alive.current && reviewGate.isCurrent(token) && selectedWorkspaceRef.current === workspace) setError(crError(reason))
    }
  }

  const openMr = async (mr: any) => {
    const token = mrGate.begin()
    fixPromptGate.invalidate()
    mrTargetRef.current = reviewTargetKey({ mr: { repo: mr.repo, iid: mr.iid } })
    setMrLoading(true); setMrDiffs(null); setActiveMr(null)
    setMrTarget({ repo: mr.repo, iid: mr.iid, url: mr.url, title: mr.title })
    try {
      const [reviewResult, diffResult] = await Promise.all([
        crApi.mr(mr.repo, mr.iid),
        crApi.diffs(mr.repo, mr.iid).catch(() => null),
      ])
      if (!alive.current || !mrGate.isCurrent(token)) return
      mrTargetRef.current = reviewTargetKey(reviewResult.review)
      setActiveMr(reviewResult.review); setMrDiffs(diffResult)
    } catch (reason) { if (alive.current && mrGate.isCurrent(token)) setError(crError(reason)) }
    finally { if (alive.current && mrGate.isCurrent(token)) setMrLoading(false) }
  }

  const refreshMrTarget = async (target: { repo: string; iid: number }, token: number) => {
    try {
      const result = await crApi.mr(target.repo, target.iid)
      if (alive.current && mrGate.isCurrent(token)) setActiveMr(result.review)
    } catch (reason) {
      if (alive.current && mrGate.isCurrent(token)) setError(crError(reason))
    }
  }

  const refreshMr = async () => {
    if (!mrTarget) return
    await refreshMrTarget(mrTarget, mrGate.begin())
  }

  const threadAction = async (finding: ReviewFinding, action: 'resolve' | 'reopen') => {
    if (!mrTarget) return
    const target = mrTarget
    const token = mrGate.begin()
    try {
      await crApi.thread({ repo: target.repo, iid: target.iid, discussionId: finding.id, action })
      if (!alive.current || !mrGate.isCurrent(token)) return
      await refreshMrTarget(target, token)
      if (alive.current && mrGate.isCurrent(token)) {
        notify(action === 'resolve' ? T('讨论已标记为已解决', 'Discussion resolved') : T('讨论已重新打开', 'Discussion reopened'))
      }
    } catch (reason) { if (alive.current && mrGate.isCurrent(token)) setError(crError(reason)) }
  }

  const replyToFinding = async (finding: ReviewFinding, body: string) => {
    if (!mrTarget) return false
    const target = mrTarget
    const token = mrGate.begin()
    try {
      await crApi.thread({ repo: target.repo, iid: target.iid, discussionId: finding.id, action: 'reply', body })
      if (alive.current && mrGate.isCurrent(token)) {
        await refreshMrTarget(target, token)
        if (alive.current && mrGate.isCurrent(token)) notify(T('回复已发布', 'Reply posted'))
      }
      return true
    } catch (reason) {
      if (alive.current && mrGate.isCurrent(token)) setError(crError(reason))
      return false
    }
  }

  const runCommand = async (
    action: 'pause' | 'resume' | 'cancel',
    until?: number,
    explicitTarget?: { repo: string; iid: number; url: string },
  ) => {
    const target = explicitTarget ?? (action === 'cancel' && commandState?.timer
      ? { repo: commandState.timer.repo, iid: commandState.timer.iid, url: commandState.timer.url }
      : mrTarget)
    if (!target || commandBusyRef.current) return
    const token = commandGate.begin()
    commandBusyRef.current = true
    setCommandBusy(true)
    setCommandError('')
    try {
      const result = await crApi.command({ action, repo: target.repo, iid: target.iid, url: target.url, ...(until ? { until } : {}) })
      if (!alive.current || !commandGate.isCurrent(token)) return
      setCommandState(result.state)
      setCommandError('')
      setError('')
      notify(result.state.message || T('命令状态已更新', 'Command state updated'))
    } catch (reason) {
      if (alive.current && commandGate.isCurrent(token)) {
        const message = crError(reason)
        setCommandError(message)
        setError(message)
      }
    } finally {
      commandBusyRef.current = false
      if (alive.current) setCommandBusy(false)
    }
  }

  const copyPrompt = async () => {
    if (!promptDialog) return false
    try {
      await navigator.clipboard.writeText(promptDialog.prompt)
      return true
    } catch {
      return false
    }
  }

  const copyCommand = async (command: string) => {
    try { await navigator.clipboard.writeText(command); setCopiedCommand(command); setTimeout(() => setCopiedCommand(''), 1500) }
    catch { notify(T('无法访问剪贴板', 'Clipboard unavailable')) }
  }

  const currentJob = reviewJob?.workspaceId === workspaceId ? reviewJob : null
  const currentReview = tab === 'gitlab' ? activeMr : activeReview
  const findings = useMemo(() => {
    const list = (currentReview?.findings ?? []).filter(finding => {
      if (!showIgnored && finding.ignored) return false
      if (findingQuery.trim() && !`${finding.title} ${finding.body} ${finding.file} ${finding.category ?? ''}`.toLowerCase().includes(findingQuery.trim().toLowerCase())) return false
      if (severityFilter === 'open') return !finding.ignored && !finding.resolved
      if (severityFilter === 'all') return true
      if (severityFilter === 'resolved') return finding.resolved && !finding.ignored
      if (severityFilter === 'ignored') return finding.ignored
      return String(finding.severity).toLowerCase() === severityFilter
    })
    return list
  }, [currentReview, findingQuery, severityFilter, showIgnored])
  const stats = (currentReview?.stats ?? { total: 0, open: 0, resolved: 0, ignored: 0, bySeverity: {} }) as ReviewStats
  const filteredMrs = useMemo(() => inbox.filter(mr => !mrQuery.trim() || `${mr.title} ${mr.repo} !${mr.iid} ${mr.author ?? ''}`.toLowerCase().includes(mrQuery.trim().toLowerCase())), [inbox, mrQuery])
  const workspace = workspaces.find(row => row.id === workspaceId)
  const filteredCommands = commandCheatSheet.filter(row => !commandQuery.trim() || `${row.command} ${row.desc}`.toLowerCase().includes(commandQuery.trim().toLowerCase()))

  return <div className="cr-page" data-testid="code-review">
    <aside ref={railRef} id="cr-rail-panel" className={`cr-rail${railOpen ? ' is-open' : ''}`} tabIndex={-1}>
      <div className="cr-rail-head">
        <span className="cr-brand"><GitPullRequest size={18} weight="duotone" /></span>
        <div><strong>{T('代码审查', 'Code Review')}</strong></div>
      </div>
      <div className="cr-rail-scroll">
        <section className="cr-rail-section">
          <div className="cr-section-head"><span>{T('工作区', 'Workspaces')}</span><button type="button" className="cr-icon-btn" title={T('添加工作区', 'Add workspace')} onClick={() => setShowPath(value => !value)}><Plus size={15} /></button></div>
          {showPath && <div className="cr-add-workspace">
            <input className="cr-input" value={newPath} autoFocus placeholder={T('Git 仓库的绝对路径', 'Absolute path to a Git repository')} onChange={event => setNewPath(event.target.value)} onKeyDown={event => { if (event.key === 'Enter') void addWorkspace() }} />
            <div><button type="button" className="cr-btn" onClick={() => { setShowPath(false); setNewPath('') }}>{T('取消', 'Cancel')}</button><button type="button" className="cr-btn cr-btn-primary" disabled={!newPath.trim() || adding} onClick={() => void addWorkspace()}>{adding ? <Spinner /> : <Plus size={13} />}{T('添加', 'Add')}</button></div>
          </div>}
          {!workspaces.length && !loading && <p className="cr-rail-empty">{T('添加一个本地 Git 仓库后即可开始审查。', 'Add a local Git repository to start reviewing.')}</p>}
          <div className="cr-workspace-list">
            {workspaces.map(row => <div key={row.id} className={`cr-workspace${row.id === workspaceId ? ' is-active' : ''}`}>
              <button type="button" className="cr-workspace-main" onClick={() => void selectWorkspace(row.id)}>
                <span className="cr-workspace-icon"><FolderGit2 size={15} /></span>
                <span className="cr-workspace-copy"><strong>{row.name}</strong><small><GitMerge size={11} />{row.branch || 'unknown'}{row.dirty && <i>{T('有改动', 'changed')}</i>}</small></span>
              </button>
              <button type="button" className="cr-icon-btn cr-workspace-remove" title={T('移除工作区', 'Remove workspace')} onClick={() => void removeWorkspace(row.id)}><Trash2 size={13} /></button>
            </div>)}
          </div>
        </section>
        <section className="cr-rail-section">
          <div className="cr-section-head"><span>{T('本地审查历史', 'Local review history')}</span><button type="button" className="cr-icon-btn" onClick={() => workspaceId && void loadWorkspaceData(workspaceId)}><RefreshCw size={13} /></button></div>
          {!reviews.length && !loading && !workspaceLoading && <p className="cr-rail-empty">{T('还没有本地审查记录。', 'No local reviews yet.')}</p>}
          <div className="cr-history-list">
            {reviews.map(review => <button type="button" key={review.id} className={`cr-history-row${activeReview?.id === review.id && tab === 'triage' ? ' is-active' : ''}`} onClick={() => { setRailOpen(false); setTab('triage'); setActiveReview(null); void loadReview(review.id); setExpanded('') }}>
              <span className={`cr-history-dot is-${review.status}`} />
              <span className="cr-history-copy"><strong>{review.branch}</strong><small>{relativeTime(review.completedAt)} · {review.engine === 'ofm' ? 'OFM' : 'CodeRabbit'} · {review.stats?.open ?? 0} {T('待处理', 'open')}</small></span>
              <ChevronRight size={13} />
            </button>)}
          </div>
        </section>
        <section className="cr-rail-section cr-cli-section">
          <div className="cr-section-head"><span>{T('本地工具', 'Local tools')}</span></div>
          {[['git', cli.git], ['coderabbit', cli.coderabbit], ['glab', cli.glab]].map(([name, ok]) => <div className="cr-cli-row" key={String(name)}><span className={`cr-cli-dot${ok ? ' is-on' : ''}`} /><code>{name}</code><span>{ok ? T('可用', 'Ready') : T('未检测到', 'Not found')}</span></div>)}
          {!cli.coderabbit && <p className="cr-rail-hint">{T('没有 CodeRabbit CLI 时可用 OFM 模型。', 'Use OFM models when the CLI is unavailable.')}</p>}
        </section>
      </div>
    </aside>
    {railOpen && <button type="button" className="cr-rail-scrim" aria-label={T('关闭工作区面板', 'Close workspace panel')} onClick={() => { mainRef.current?.removeAttribute('inert'); setRailOpen(false); requestAnimationFrame(() => railToggleRef.current?.focus()) }} />}
    <main ref={mainRef} className="cr-main">
      <header className="cr-header">
        <button ref={railToggleRef} type="button" className="cr-btn cr-mobile-rail-toggle" aria-label={T('打开工作区面板', 'Open workspace panel')} aria-expanded={railOpen} aria-controls="cr-rail-panel" onClick={() => setRailOpen(value => !value)}>
          <FolderGit2 size={14} /><span>{workspace?.name ?? T('工作区', 'Workspaces')}</span>
        </button>
        <div className="cr-header-left">
          <h1>{workspace?.name ?? T('选择工作区', 'Choose a workspace')}<span className="cr-branch-badge"><GitMerge size={12} />{status?.branch ?? workspace?.branch ?? '—'}</span></h1>
          <p>{status ? (status.dirty ? T(`${status.changes?.length ?? 0} 个文件有未提交改动`, `${status.changes?.length ?? 0} changed file(s)`) : T('工作区干净', 'Working tree is clean')) : statusError || ((loading || workspaceLoading) && workspaceId ? T('正在读取工作区…', 'Loading workspace…') : workspaceId && !loading ? T('工作区状态不可用', 'Workspace status unavailable') : '')}</p>
        </div>
        <div className="cr-header-badge"><span className={`cr-cli-dot${cli.coderabbit ? ' is-on' : ''}`} />CodeRabbit CLI {cli.coderabbit ? T('已安装', 'installed') : T('未安装', 'unavailable')}</div>
      </header>
      <div className="cr-tabs" role="tablist">
        {([
          ['triage', T('问题处理', 'Triage'), ShieldAlert],
          ['gitlab', T('GitLab MR', 'GitLab MRs'), GitPullRequest],
          ['usage', T('额度与计时', 'Usage & timers'), Clock],
          ['commands', T('命令速查', 'Commands'), Terminal],
        ] as const).map(([id, label, Icon]) => <button type="button" role="tab" key={id} aria-selected={tab === id} className={tab === id ? 'is-active' : ''} onClick={() => { setTab(id); if (id === 'gitlab' && workspaceId && inboxState === 'idle') void loadInbox(workspaceId) }}>
          <Icon size={15} />{label}
          {id === 'gitlab' && inbox.length > 0 && <span className="cr-tab-count">{inbox.length}</span>}
          {id === 'triage' && activeReview && activeReview.stats?.open > 0 && <span className="cr-tab-count is-warn">{activeReview.stats.open}</span>}
        </button>)}
      </div>
      {error && <div className="cr-banner is-error" role="alert"><AlertTriangle size={15} /><span>{error}</span><button type="button" onClick={() => setError('')}><X size={14} /></button></div>}
      {tab === 'triage' && <>
        <section className="cr-config-bar">
          <div className="cr-config-field"><label>{T('审查范围', 'Scope')}</label><select className="cr-select" value={config.scope} onChange={event => setConfig({ ...config, scope: event.target.value })}>
            <option value="uncommitted">{T('未提交改动', 'Uncommitted')}</option>
            <option value="committed">{T('已提交改动', 'Committed')}</option>
            <option value="all">{T('全部改动', 'All changes')}</option>
          </select></div>
          {config.scope !== 'uncommitted' && <div className="cr-config-field"><label>{T('基准分支', 'Base branch')}</label>
            <select className="cr-select" value={config.base} onChange={event => setConfig({ ...config, base: event.target.value })}>
              <option value="">{T('自动（默认分支）', 'Auto (default branch)')}</option>
              {(status?.baseCandidates ?? []).map(base => <option key={base} value={base}>{base}</option>)}
            </select></div>}
          <div className="cr-config-field"><label>{T('审查引擎', 'Engine')}</label><select className="cr-select" value={config.mode} onChange={event => setConfig({ ...config, mode: event.target.value })}>
            <option value="auto">{T('自动选择', 'Auto')}</option>
            <option value="coderabbit">CodeRabbit CLI</option>
            <option value="ofm">OFM {T('模型', 'model')}</option>
          </select></div>
          {config.mode !== 'coderabbit' && <div className="cr-config-field"><label>{T('审查模型', 'Model')}</label><select className="cr-select" value={config.model} onChange={event => setConfig({ ...config, model: event.target.value })}>
            <option value="">{T('自动', 'Auto')}</option>
            {models.map(row => <option key={row.id} value={row.id}>{row.id}</option>)}
          </select></div>}
          <div className="cr-config-field cr-config-focus"><label>{T('关注点（可选）', 'Focus (optional)')}</label><input className="cr-input" value={config.focus} maxLength={300} placeholder={T('例如：并发安全、权限校验', 'e.g. concurrency, auth checks')} onChange={event => setConfig({ ...config, focus: event.target.value })} /></div>
          <button type="button" className="cr-btn cr-btn-primary cr-run-btn" disabled={!workspaceId || Boolean(reviewJob) || startingReview} onClick={() => void startReview()}>
            {reviewJob || startingReview ? <Spinner /> : <Play size={14} />}{currentJob ? T(`${currentJob.phase}…`, `${currentJob.phase}…`) : reviewJob ? T('其他工作区正在审查', 'Review running in another workspace') : startingReview ? T('正在提交审查…', 'Starting review…') : T('开始审查', 'Start review')}
          </button>
        </section>
        {loading && !workspaceId ? <div className="cr-empty"><span className="cr-processing-ring"><Spinner /></span><h2>{T('正在读取工作区…', 'Loading workspaces…')}</h2></div>
          : !workspaceId ? <div className="cr-empty"><FolderGit2 size={30} weight="duotone" /><h2>{T('先添加一个 Git 工作区', 'Add a Git workspace first')}</h2><p>{T('添加本地仓库后即可开始审查。', 'Add a local repository to start reviewing.')}</p><button type="button" className="cr-btn cr-btn-primary" onClick={() => { setRailOpen(true); setShowPath(true) }}><Plus size={14} />{T('添加工作区', 'Add workspace')}</button></div>
          : currentJob ? <div className="cr-empty"><span className="cr-processing-ring"><Spinner /></span><h2>{T('正在审查变更…', 'Reviewing changes…')}</h2><p>{T('阶段：', 'Phase: ')}{currentJob.phase}</p></div>
          : startingReview ? <div className="cr-empty"><span className="cr-processing-ring"><Spinner /></span><h2>{T('正在提交审查…', 'Starting review…')}</h2></div>
          : (workspaceLoading || activeReviewLoading) ? <div className="cr-empty"><span className="cr-processing-ring"><Spinner /></span><h2>{workspaceLoading ? T('正在读取工作区…', 'Loading workspace…') : T('正在读取审查结果…', 'Loading review…')}</h2></div>
          : !activeReview ? <div className="cr-empty"><FileDiff size={30} weight="duotone" /><h2>{T('还没有审查结果', 'No review yet')}</h2><p>{T('选择范围并点击“开始审查”。', 'Pick a scope and start a review.')}</p></div>
          : <div className="cr-triage">
            <div className="cr-review-summary">
              <div className="cr-review-head">
                <div>
                  <div className="cr-review-meta">
                    <span className="cr-meta-pill">{activeReview.engine === 'ofm' ? 'OFM' : 'CodeRabbit'}</span>
                    <span>{activeReview.scope}{activeReview.base ? ` · ${T('基准', 'base')} ${activeReview.base}` : ''}</span>
                  </div>
                  <h2>{activeReview.summary || T('审查已完成', 'Review completed')}</h2>
                  <p>{activeReview.branch} · {new Date(activeReview.completedAt).toLocaleString()} · {activeReview.status}</p>
                </div>
                <div className="cr-summary-actions">
                  {(stats.open > 0 || (stats.bySeverity?.nitpick ?? 0) > 0) && <button type="button" className="cr-btn cr-btn-primary-soft" onClick={() => void openFixPrompt(activeReview)}><Sparkles size={14} />{T('修复全部问题', 'Fix all issues')}</button>}
                  <button type="button" className="cr-btn" onClick={() => void openFixPrompt(activeReview, findings.filter(row => !row.resolved && !row.ignored).map(row => row.id))} disabled={!findings.length}><Code2 size={14} />{T('生成本页修复提示', 'Prompt for visible')}</button>
                </div>
              </div>
              <div className="cr-stat-grid">
                <StatCard label={T('待处理', 'Open')} value={stats.open} tone={stats.open ? 'warn' : 'ok'} />
                <StatCard label={T('严重 / 重要', 'Critical / major')} value={(stats.bySeverity?.critical ?? 0) + (stats.bySeverity?.major ?? 0)} tone={(stats.bySeverity?.critical ?? 0) + (stats.bySeverity?.major ?? 0) ? 'err' : 'neutral'} />
                <StatCard label={T('已解决', 'Resolved')} value={stats.resolved} tone="ok" />
                <StatCard label={T('已忽略', 'Ignored')} value={stats.ignored} tone="neutral" />
              </div>
            </div>
            {activeReview.truncated && <Notice kind="warn">{activeReview.omittedFindings
              ? T(`审查结果较多，仅显示了前 ${activeReview.findings.length} 条问题，另有 ${activeReview.omittedFindings} 条未展示。`, `The review is large; only the first ${activeReview.findings.length} findings are shown and ${activeReview.omittedFindings} were omitted.`)
              : T('审查结果较多，部分内容已截断显示。', 'The review is large; some content was truncated.')}</Notice>}
            <div className="cr-filter-bar">
              <div className="cr-segmented">
                {[['open', T('待处理', 'Open')], ['all', T('全部', 'All')], ['critical', T('严重', 'Critical')], ['major', T('重要', 'Major')], ['minor', T('次要', 'Minor')], ['nitpick', T('细节', 'Nitpick')], ['resolved', T('已解决', 'Resolved')], ['ignored', T('已忽略', 'Ignored')]].map(([id, label]) => <button type="button" key={id} className={severityFilter === id ? 'is-active' : ''} onClick={() => setSeverityFilter(id)}>{label}</button>)}
              </div>
              <label className="cr-search"><Search size={14} /><input value={findingQuery} onChange={event => setFindingQuery(event.target.value)} placeholder={T('搜索文件、标题或正文…', 'Search files, titles or body…')} /></label>
              <label className="cr-check"><input type="checkbox" checked={showIgnored} onChange={event => setShowIgnored(event.target.checked)} />{T('显示已忽略', 'Show ignored')}</label>
            </div>
            <div className="cr-findings">
              {!findings.length && <div className="cr-inline-empty"><CheckCircle2 size={22} /><strong>{severityFilter === 'open' ? T('没有待处理问题', 'No open findings') : T('没有匹配的问题', 'No matching findings')}</strong>{severityFilter !== 'open' && <span>{T('调整筛选条件或搜索关键词。', 'Adjust the filter or search query.')}</span>}</div>}
              {findings.map(finding => <FindingCard key={finding.id} finding={finding} reviewId={activeReview.id} expanded={expanded === finding.id} onToggle={() => setExpanded(expanded === finding.id ? '' : finding.id)}
                onFix={value => void openFixPrompt(activeReview, [value.id])} onIgnore={value => void toggleIgnore(activeReview, value)} />)}
            </div>
          </div>}
      </>}
      {tab === 'gitlab' && <div className="cr-gitlab-layout">
        <section className="cr-mr-list-pane">
          <div className="cr-pane-head">
            <div><strong>{T('合并请求', 'Merge requests')}</strong></div>
            <button type="button" className="cr-icon-btn" onClick={() => void loadInbox(workspaceId)}><RefreshCw size={14} /></button>
          </div>
          <label className="cr-search"><Search size={14} /><input value={mrQuery} onChange={event => setMrQuery(event.target.value)} placeholder={T('搜索 MR…', 'Search merge requests…')} /></label>
          {inboxState === 'loading' && <div className="cr-pane-state"><Spinner />{T('正在读取 GitLab…', 'Loading GitLab…')}</div>}
          {inboxState === 'unconfigured' && <Notice kind="warn"><strong>{T('GitLab 尚未配置', 'GitLab is not configured')}</strong><p>{T('设置 GITLAB_HOST，或执行 glab auth login。', 'Set GITLAB_HOST or run glab auth login.')}</p></Notice>}
          {inboxState === 'error' && <Notice kind="error">{inboxError}<button type="button" className="cr-link-btn" onClick={() => void loadInbox(workspaceId)}>{T('重试', 'Retry')}</button></Notice>}
          {inboxState === 'ready' && !filteredMrs.length && <div className="cr-pane-state">{T('没有匹配的合并请求。', 'No matching merge requests.')}</div>}
          {filteredMrs.map(mr => <button type="button" key={`${mr.repo}!${mr.iid}`} className={`cr-mr-row${mrTarget?.repo === mr.repo && mrTarget?.iid === mr.iid ? ' is-active' : ''}`} onClick={() => void openMr(mr)}>
            <span className={`cr-mr-state${mr.draft ? ' is-draft' : ''}`}><GitPullRequest size={14} /></span>
            <span className="cr-mr-copy"><strong>{mr.title}</strong><small>{mr.repo} !{mr.iid} · {mr.author}{mr.mine ? ` · ${T('我创建的', 'mine')}` : ''}</small><small>{mr.branch} → {mr.base}</small></span>
            <time>{relativeTime(mr.updated)}</time>
          </button>)}
        </section>
        <section className="cr-mr-detail-pane">
          {!mrTarget && <div className="cr-empty"><GitPullRequest size={30} weight="duotone" /><h2>{T('选择一个合并请求', 'Select a merge request')}</h2><p>{T('查看审查结论、讨论和 Diff。', 'Inspect findings, threads and diffs.')}</p></div>}
          {mrTarget && mrLoading && <div className="cr-empty"><Spinner /><h2>{T('正在读取 MR…', 'Loading merge request…')}</h2></div>}
          {mrTarget && !mrLoading && <>
            <div className="cr-mr-detail-head">
              <div><span className="cr-mr-ref">{mrTarget.repo} !{mrTarget.iid}</span><h2>{activeMr?.mr?.title ?? mrTarget.title ?? T('合并请求', 'Merge request')}</h2>
                {activeMr?.mr && <p><GitMerge size={12} />{activeMr.mr.branch} → {activeMr.mr.base}{activeMr.mr.url && <a href={activeMr.mr.url} target="_blank" rel="noreferrer">{T('在 GitLab 打开', 'Open in GitLab')}<ExternalLink size={11} /></a>}</p>}</div>
              <div className="cr-summary-actions">
                <button type="button" className="cr-btn" disabled={!activeMr} onClick={() => { setCommandError(''); setCommandOpen(true) }}><Clock size={13} />{T('暂停 / 恢复', 'Pause / resume')}</button>
                <button type="button" className="cr-btn" onClick={() => void refreshMr()}><RefreshCw size={13} />{T('刷新', 'Refresh')}</button>
              </div>
            </div>
            {activeMr && <>
              {activeMr.truncated && <Notice kind="warn">{activeMr.omittedFindings
                ? T(`内容较多，仅显示了前 ${activeMr.findings.length} 条发现，另有 ${activeMr.omittedFindings} 条未展示。`, `Too much content; only the first ${activeMr.findings.length} findings are shown and ${activeMr.omittedFindings} were omitted.`)
                : T('此 MR 的内容过多，部分发现或活动已截断。', 'This MR has too much content; some findings or activity were truncated.')}</Notice>}
              <div className="cr-stat-grid">
                <StatCard label={T('待讨论', 'Open threads')} value={stats.open} tone={stats.open ? 'warn' : 'ok'} />
                <StatCard label={T('已解决', 'Resolved')} value={stats.resolved} tone="ok" />
                <StatCard label={T('安全问题', 'Security')} value={activeMr.gitlabStats?.security ?? 0} tone={(activeMr.gitlabStats?.security ?? 0) ? 'err' : 'neutral'} />
                <StatCard label={T('合并风险', 'Merge risk')} value={activeMr.gitlabStats?.risk || '—'} tone="neutral" />
              </div>
              {activeMr.summary && <div className="cr-mr-summary"><p>{activeMr.summary}</p></div>}
              <div className="cr-mr-section-head"><h3>{T('CodeRabbit 发现', 'CodeRabbit findings')}</h3><span>{activeMr.findings.length}</span>
                <button type="button" className="cr-btn" disabled={!activeMr.findings.length} onClick={() => void openFixPrompt(activeMr)}><Sparkles size={13} />{T('生成修复提示', 'Build fix prompt')}</button></div>
              <div className="cr-findings">
                {!activeMr.findings.length && <div className="cr-inline-empty"><CheckCircle2 size={22} /><strong>{T('没有 CodeRabbit 讨论', 'No CodeRabbit threads')}</strong><span>{activeMr.summaryText || T('这个 MR 上还没有可处理的 CodeRabbit 发现。', 'No actionable CodeRabbit findings on this MR yet.')}</span></div>}
                {activeMr.findings.map(finding => <FindingCard key={finding.id} finding={finding} reviewId={activeMr.id} gitlab expanded={expanded === finding.id} onToggle={() => setExpanded(expanded === finding.id ? '' : finding.id)}
                  onFix={value => void openFixPrompt(activeMr, [value.id])} onThread={(value, action) => void threadAction(value, action)} onReply={(value, body) => replyToFinding(value, body)} />)}
              </div>
              {activeMr.activity?.length ? <details className="cr-activity"><summary><History size={14} />{T('活动记录', 'Activity')} <span>{activeMr.activity.length}</span></summary>
                <div>{activeMr.activity.slice(0, 60).map((row, index) => <div className="cr-activity-row" key={index}><span><strong>{row.who}</strong><small>{row.kind} · {new Date(row.date).toLocaleString()}</small></span><p>{row.body}</p></div>)}</div>
              </details> : null}
              {mrDiffs && <details className="cr-diffs" open={mrDiffs.rows.length <= 6}><summary><FileDiff size={14} />{T('文件 Diff', 'File diffs')} <span>{mrDiffs.rows.length}{mrDiffs.more ? '+' : ''}</span></summary>
                <div className="cr-diff-list">{mrDiffs.rows.map(row => <details key={row.file} className="cr-diff-row"><summary><span className={`cr-diff-status is-${row.status}`}>{row.status}</span><code>{row.file}</code>{row.limited && <small>{T('已截断', 'limited')}</small>}</summary><pre>{row.diff}</pre></details>)}</div>
              </details>}
            </>}
          </>}
        </section>
      </div>}
      {tab === 'usage' && <div className="cr-usage">
        <div className="cr-usage-grid">
          <section className="cr-card">
            <div className="cr-card-head"><h2>CodeRabbit CLI {T('额度', 'usage')}</h2><button type="button" className="cr-btn" disabled={!workspaceId} onClick={() => workspaceId && void loadUsage(workspaceId)}><RefreshCw size={13} />{T('刷新', 'Refresh')}</button></div>
            {!usage && <p className="cr-help">{T('正在读取额度…', 'Loading usage…')}</p>}
            {usage && !usage.installed && <Notice kind="warn">{T('未检测到 CodeRabbit CLI，仍可使用 OFM 模型审查。', 'CodeRabbit CLI not found; OFM models remain available.')}</Notice>}
            {usage?.installed && !usage.error && <pre className="cr-usage-pre">{usage.text || T('CLI 没有返回额度信息。', 'The CLI returned no usage information.')}</pre>}
            {usage?.error && <Notice kind="warn">{T('无法读取 CLI 额度，请确认 coderabbit auth status 正常。', 'Could not read CLI usage; check coderabbit auth status.')}</Notice>}
          </section>
          <section className="cr-card">
            <div className="cr-card-head"><h2>{T('暂停与自动恢复', 'Pause & timed resume')}</h2></div>
            {commandState?.timer ? <>
              <div className="cr-timer-card">
                <Clock size={18} /><div><strong>{commandState.timer.repo} !{commandState.timer.iid}</strong><span>{T('计划恢复时间', 'Scheduled resume')} {new Date(commandState.timer.until).toLocaleString()}</span></div>
              </div>
              <div className="cr-card-actions">
                <button type="button" className="cr-btn" disabled={commandBusy} onClick={() => void runCommand('cancel', undefined, commandState.timer)}><X size={13} />{T('取消计时', 'Cancel timer')}</button>
                <button type="button" className="cr-btn" disabled={commandBusy} onClick={() => void runCommand('resume', undefined, commandState.timer)}><Play size={13} />{T('立即恢复审查', 'Resume now')}</button>
              </div>
            </> : <p className="cr-help">{T('暂无定时恢复。可在 GitLab MR 中设置。', 'No timed resume scheduled. Set one from a GitLab MR.')}</p>}
            {commandState?.message && <Notice kind="info">{commandState.message}</Notice>}
          </section>
        </div>
        <p className="cr-usage-note">{T('CLI 与 GitLab 额度独立；没有 CodeRabbit CLI 时使用 OFM 模型审查。', 'CLI and GitLab quotas are separate. Without the CLI, OFM models review locally.')}</p>
      </div>}
      {tab === 'commands' && <div className="cr-commands">
        <div className="cr-commands-head"><div><h2>CodeRabbit {T('命令速查', 'commands')}</h2><p>{T('复制后在 MR 评论中发布。', 'Copy and post in an MR comment.')}</p></div>
          <label className="cr-search"><Search size={14} /><input value={commandQuery} onChange={event => setCommandQuery(event.target.value)} placeholder={T('搜索命令…', 'Search commands…')} /></label></div>
        <div className="cr-command-list">
          {filteredCommands.map(row => <div className="cr-command-card" key={row.command}>
            <code>{row.command}</code><p>{row.desc}</p>
            <button type="button" className="cr-btn" onClick={() => void copyCommand(row.command)}>{copiedCommand === row.command ? <Check size={13} /> : <Copy size={13} />}{copiedCommand === row.command ? T('已复制', 'Copied') : T('复制', 'Copy')}</button>
          </div>)}
        </div>
        <Notice kind="info">{T('命令是请求，不代表 CodeRabbit 已确认。', 'Commands are requests, not proof of acknowledgment.')}</Notice>
      </div>}
    </main>
    {toast && <div className="cr-toast" role="status">{toast}</div>}
    <PromptDialog open={Boolean(promptDialog)} title={promptDialog?.title ?? ''} prompt={promptDialog?.prompt ?? ''}
      onClose={() => setPromptDialog(null)} onChange={prompt => promptDialog && setPromptDialog({ ...promptDialog, prompt })}
      onCopy={copyPrompt} onOpenWorkflow={host ? async () => { const copied = await copyPrompt(); if (copied) { setPromptDialog(null); host.navigate('workflows') } return copied } : undefined} />
    <CommandDialog open={commandOpen} mr={mrTarget && activeMr ? { repo: mrTarget.repo, iid: mrTarget.iid, title: activeMr.mr?.title ?? mrTarget.title, url: mrTarget.url } : mrTarget} state={commandState}
      busy={commandBusy} error={commandError} onClose={() => setCommandOpen(false)} onRun={(action, until) => void runCommand(action, until)} />
  </div>
}
