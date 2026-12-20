import { useCallback, useEffect, useRef, useState } from 'react'
import { Brain, Check, Download, Eye, Pencil, Pin, Plus, RefreshCw, Search, Sparkles, Trash2, Upload, X } from './system/icons'
import { Badge, Button, Card, Input, Switch } from './components/ui'
import { WorkbenchDialog } from './components/workbench-dialog'
import { failureMessage, management } from './management'
import { getLocale, t } from './i18n.mjs'
import { collectAllMemoryPages, MEMORY_PAGE_LIMIT, memoryListPath, mergeMemoryRows, nextMemoryOffset } from './memory-export.mjs'
import './memory-panel.css'

const T = (zh: string, en: string) => getLocale() === 'en' ? en : zh

interface MemoryEntry {
  id: string; text: string; kind: string; scope: string; project?: string; tags: string[]
  importance: number; pinned: boolean; archived: boolean; source?: { type?: string; ref?: string }
  createdAt: string; updatedAt: string; lastUsedAt?: string; useCount?: number
}
interface MemoryList { memories: MemoryEntry[]; total: number; stats: { total: number; active: number; pinned: number; projects: number }; truncated?: boolean }

const KIND_LABEL: Record<string, string> = {
  fact: T('事实', 'Fact'), preference: T('偏好', 'Preference'), decision: T('决策', 'Decision'),
  procedure: T('流程', 'Procedure'), note: T('笔记', 'Note'),
}
const emptyDraft = (): Partial<MemoryEntry> => ({ text: '', kind: 'fact', scope: 'global', project: '', tags: [], importance: 0.5, pinned: false })

function MemoryEditor({ entry, onClose, onSaved }: { entry?: MemoryEntry; onClose(): void; onSaved(): Promise<void> }) {
  const [draft, setDraft] = useState<Partial<MemoryEntry>>(entry ? { ...entry, tags: [...(entry.tags ?? [])], project: entry.project ?? '' } : emptyDraft())
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const live = useRef(true)
  useEffect(() => () => { live.current = false }, [])
  const save = async () => {
    if (busy || !live.current) return
    if (!String(draft.text ?? '').trim()) { setError(T('请输入记忆内容', 'Enter memory text')); return }
    if (draft.scope === 'project' && !String(draft.project ?? '').trim()) {
      setError(T('请填写项目标识', 'Enter a project identifier')); return
    }
    setBusy(true); setError('')
    try {
      const body = {
        text: String(draft.text).trim(), kind: draft.kind, scope: draft.scope,
        ...(draft.scope === 'project' && draft.project?.trim() ? { project: draft.project.trim() } : {}),
        ...(entry && draft.scope !== 'project' ? { project: null } : {}),
        tags: Array.isArray(draft.tags) ? draft.tags : [], importance: Number(draft.importance ?? 0.5),
        pinned: draft.pinned === true, ...(entry ? {} : { source: { type: 'manual' } }),
      }
      if (entry) await management(`/local-hub/memory/${encodeURIComponent(entry.id)}`, { ...body, expectedUpdatedAt: entry.updatedAt }, undefined, { method: 'PUT' })
      else await management('/local-hub/memory', body)
      if (!live.current) return
      await onSaved(); if (live.current) onClose()
    } catch (reason) { if (live.current) setError(failureMessage(reason)) }
    finally { if (live.current) setBusy(false) }
  }
  return <WorkbenchDialog title={entry ? T('编辑记忆', 'Edit memory') : T('新建记忆', 'New memory')} onClose={onClose} busy={busy}>
    <form className="wb-form mem-form" onSubmit={event => { event.preventDefault(); void save() }}>
      <label>{T('内容', 'Text')}<textarea className="mem-textarea" rows={5} maxLength={8000} required value={String(draft.text ?? '')} onChange={event => setDraft({ ...draft, text: event.target.value })} placeholder={T('写一条可复用的记忆…', 'Write a reusable memory…')} /></label>
      <div className="wb-form-grid">
        <label>{T('类型', 'Kind')}<select value={draft.kind} onChange={event => setDraft({ ...draft, kind: event.target.value })}>{Object.entries(KIND_LABEL).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
        <label>{T('范围', 'Scope')}<select value={draft.scope} onChange={event => setDraft({ ...draft, scope: event.target.value })}><option value="global">{T('全局', 'Global')}</option><option value="project">{T('项目', 'Project')}</option></select></label>
      </div>
      {draft.scope === 'project' && <label>{T('项目标识', 'Project')}<Input value={String(draft.project ?? '')} maxLength={120} onChange={event => setDraft({ ...draft, project: event.target.value })} placeholder={T('例如：dsh-our-free-model', 'e.g. dsh-our-free-model')} /></label>}
      <div className="wb-form-grid">
        <label>{T('标签（逗号分隔）', 'Tags (comma separated)')}<Input value={(draft.tags ?? []).join(', ')} onChange={event => setDraft({ ...draft, tags: event.target.value.split(',').map(row => row.trim()).filter(Boolean).slice(0, 16) })} /></label>
        <label>{T('重要度', 'Importance')}<Input type="number" min={0} max={1} step={0.1} value={draft.importance ?? 0.5} onChange={event => setDraft({ ...draft, importance: Math.min(1, Math.max(0, Number(event.target.value))) })} /></label>
      </div>
      <div className="wb-form-switch"><span>{T('置顶', 'Pin')}</span><Switch checked={draft.pinned === true} aria-label={T('置顶', 'Pin')} onCheckedChange={pinned => setDraft({ ...draft, pinned })} /></div>
      {error && <p className="wb-error" role="alert">{error}</p>}
      <div className="wb-form-actions"><Button variant="outline" disabled={busy} onClick={onClose}>{t('action.cancel')}</Button><Button type="submit" busy={busy}><Check size={15} />{T('保存记忆', 'Save memory')}</Button></div>
    </form>
  </WorkbenchDialog>
}

function DistillDialog({ onClose, onSaved }: { onClose(): void; onSaved(): Promise<void> }) {
  const [text, setText] = useState('')
  const [title, setTitle] = useState('')
  const [kind, setKind] = useState('note')
  const [scope, setScope] = useState('global')
  const [project, setProject] = useState('')
  const [models, setModels] = useState<{ id: string }[]>([])
  const [model, setModel] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [result, setResult] = useState<{ memories: MemoryEntry[]; saved: number; inputTruncated?: boolean; inputChars?: number; processedChars?: number } | null>(null)
  useEffect(() => {
    let alive = true
    void management<{ models: { id: string }[] }>('/local-hub/workflow-models').then(value => {
      if (!alive) return
      const rows = Array.isArray(value.models) ? value.models.filter(row => row?.id) : []
      setModels(rows)
      setModel(previous => previous || rows[0]?.id || '')
    }).catch(reason => { if (alive) setError(failureMessage(reason)) })
    return () => { alive = false }
  }, [])
  const submit = async () => {
    if (!text.trim() || busy) return
    if (!model) { setError(T('请选择一个用于蒸馏的模型。', 'Choose a model for distillation.')); return }
    setBusy(true); setError('')
    try {
      const value = await management<{ memories: MemoryEntry[]; saved: number; inputTruncated?: boolean; inputChars?: number; processedChars?: number }>('/local-hub/memory/distill', {
        text: text.trim(), ...(title.trim() ? { title: title.trim() } : {}), kind, scope, model,
        ...(scope === 'project' && project.trim() ? { project: project.trim() } : {}), save: true,
      }, undefined, { timeoutMs: 120000 })
      setResult(value); await onSaved()
    } catch (reason) { setError(failureMessage(reason)) }
    finally { setBusy(false) }
  }
  return <WorkbenchDialog title={T('用 AI 蒸馏记忆', 'Distill memories with AI')} onClose={onClose} busy={busy}>
    <div className="wb-form mem-form">
      {!result ? <>
        <p className="mem-help">{T('粘贴记录，AI 会提取可复用的长期记忆。', 'Paste material; AI extracts reusable memories.')}</p>
        <label>{T('素材', 'Material')}<textarea className="mem-textarea" rows={10} maxLength={64000} value={text} onChange={event => setText(event.target.value)} placeholder={T('粘贴要蒸馏的文本…', 'Paste material to distill…')} /></label>
        <label>{T('标题（可选）', 'Title (optional)')}<Input value={title} maxLength={120} onChange={event => setTitle(event.target.value)} /></label>
        <div className="wb-form-grid">
          <label>{T('默认类型', 'Default kind')}<select value={kind} onChange={event => setKind(event.target.value)}>{Object.entries(KIND_LABEL).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select></label>
          <label>{T('范围', 'Scope')}<select value={scope} onChange={event => setScope(event.target.value)}><option value="global">{T('全局', 'Global')}</option><option value="project">{T('项目', 'Project')}</option></select></label>
        </div>
        {scope === 'project' && <label>{T('项目标识', 'Project')}<Input value={project} onChange={event => setProject(event.target.value)} /></label>}
        <label>{T('蒸馏模型', 'Distill model')}<select value={model} disabled={busy || models.length === 0} onChange={event => setModel(event.target.value)}>
          <option value="">{T('选择模型…', 'Choose a model…')}</option>
          {models.map(row => <option key={row.id} value={row.id}>{row.id}</option>)}
        </select></label>
        {models.length === 0 && !error && <p className="mem-help">{T('当前没有可用模型。请先配置模型或聚合渠道。', 'No model is available yet. Configure a model or an aggregate provider first.')}</p>}
        {error && <p className="wb-error" role="alert">{error}</p>}
        <div className="wb-form-actions"><Button variant="outline" disabled={busy} onClick={onClose}>{T('取消', 'Cancel')}</Button><Button busy={busy} disabled={!text.trim() || !model} onClick={() => void submit()}><Sparkles size={15} weight="duotone" />{T('蒸馏并保存', 'Distill & save')}</Button></div>
      </> : <>
        <div className="mem-distill-result"><span className="mem-result-icon"><Check size={18} weight="duotone" /></span><div><strong>{T(`已蒸馏 ${result.memories.length} 条，新增 ${result.saved} 条`, `Distilled ${result.memories.length}, saved ${result.saved} new`)}</strong><p>{T('重复项已跳过。', 'Duplicates skipped.')}</p></div></div>
        {result.inputTruncated && <p className="mem-help">{T(`素材共 ${result.inputChars ?? '—'} 个字符，本次仅处理前 ${result.processedChars ?? '—'} 个。`, `Only the first ${result.processedChars ?? '—'} of ${result.inputChars ?? '—'} characters were processed.`)}</p>}
        <div className="mem-result-list">{result.memories.map(row => <div key={row.id}><Badge>{KIND_LABEL[row.kind] ?? row.kind}</Badge><p>{row.text}</p></div>)}</div>
        <div className="wb-form-actions"><Button onClick={onClose}>{T('完成', 'Done')}</Button></div>
      </>}
    </div>
  </WorkbenchDialog>
}

function ContextDialog({ onClose }: { onClose(): void }) {
  const [query, setQuery] = useState('')
  const [scope, setScope] = useState('')
  const [project, setProject] = useState('')
  const [maxChars, setMaxChars] = useState(4000)
  const [busy, setBusy] = useState(false)
  const [result, setResult] = useState<{ text: string; memories: { id: string; text: string; kind: string; score: number }[]; truncated: boolean } | null>(null)
  const [error, setError] = useState('')
  const preview = async () => {
    if (busy) return
    if (scope === 'project' && !project.trim()) {
      setError(T('请输入项目名称或路径。', 'Enter a project name or path.'))
      return
    }
    setBusy(true); setError('')
    try {
      const value = await management<{ text: string; memories: any[]; truncated: boolean }>('/local-hub/memory/context', {
        query: query.trim(), ...(scope ? { scope } : {}), ...(scope === 'project' ? { project: project.trim() } : {}), maxChars,
      })
      setResult(value)
    } catch (reason) { setError(failureMessage(reason)) }
    finally { setBusy(false) }
  }
  return <WorkbenchDialog title={T('预览记忆上下文', 'Preview memory context')} onClose={onClose} busy={busy}>
    <div className="wb-form mem-form">
      <div className="wb-form-grid">
        <label>{T('问题 / 主题', 'Query / topic')}<Input value={query} onChange={event => setQuery(event.target.value)} placeholder={T('例如：用户的代码审查偏好', 'e.g. user review preferences')} /></label>
        <label>{T('范围', 'Scope')}<select value={scope} onChange={event => setScope(event.target.value)}><option value="">{T('全部', 'All')}</option><option value="global">{T('全局', 'Global')}</option><option value="project">{T('项目', 'Project')}</option></select></label>
        {scope === 'project' && <label>{T('项目', 'Project')}<Input value={project} onChange={event => setProject(event.target.value)} placeholder={T('项目名称或路径', 'Project name or path')} /></label>}
      </div>
      <label>{T('最大字符数', 'Max characters')}<Input type="number" min={256} max={16000} step={256} value={maxChars} onChange={event => setMaxChars(Number(event.target.value))} /></label>
      <div className="wb-form-actions"><Button variant="outline" busy={busy} onClick={() => void preview()}><Eye size={15} />{T('生成预览', 'Preview')}</Button><Button onClick={onClose}>{T('关闭', 'Close')}</Button></div>
      {error && <p className="wb-error" role="alert">{error}</p>}
      {result && <><p className="mem-help">{T(`命中 ${result.memories.length} 条记忆${result.truncated ? '（已按预算截断）' : ''}`, `${result.memories.length} memories${result.truncated ? ' (truncated to fit budget)' : ''}`)}</p><pre className="mem-context-pre">{result.text || T('没有匹配的记忆。', 'No matching memories.')}</pre></>}
    </div>
  </WorkbenchDialog>
}

export function MemoryPanel({ active, refreshToken = 0, onLoadingChange }: { active: boolean; refreshToken?: number; onLoadingChange?(loading: boolean): void }) {
  const [query, setQuery] = useState('')
  const [appliedQuery, setAppliedQuery] = useState('')
  const [kind, setKind] = useState('')
  const [scope, setScope] = useState('')
  const [list, setList] = useState<MemoryList | null>(null)
  const [nextOffset, setNextOffset] = useState<number | null>(null)
  const [loading, setLoading] = useState(false)
  const [loadingMore, setLoadingMore] = useState(false)
  const [listError, setListError] = useState('')
  const [editor, setEditor] = useState<MemoryEntry | 'new' | null>(null)
  const [distillOpen, setDistillOpen] = useState(false)
  const [contextOpen, setContextOpen] = useState(false)
  const [removeId, setRemoveId] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const [importMode, setImportMode] = useState<'skip' | 'replace'>('skip')
  const fileInput = useRef<HTMLInputElement>(null)
  const requestId = useRef(0)
  const requestController = useRef<AbortController | null>(null)
  const loadMoreLock = useRef(false)
  const refreshTokenRef = useRef(refreshToken)
  const rows = list?.memories ?? []
  useEffect(() => { onLoadingChange?.(loading) }, [loading, onLoadingChange])
  useEffect(() => {
    const timer = window.setTimeout(() => setAppliedQuery(query.trim()), 250)
    return () => window.clearTimeout(timer)
  }, [query])
  const loadFirst = useCallback(async (clear = true, wanted = MEMORY_PAGE_LIMIT) => {
    if (!active) {
      setLoading(false)
      setLoadingMore(false)
      loadMoreLock.current = false
      return
    }
    const generation = ++requestId.current
    requestController.current?.abort()
    const controller = new AbortController()
    requestController.current = controller
    loadMoreLock.current = false
    setLoadingMore(false)
    setLoading(true)
    setListError('')
    if (clear) {
      setList(null)
      setNextOffset(null)
    }
    try {
      const requested = Math.max(MEMORY_PAGE_LIMIT, Math.min(500, Number.isSafeInteger(wanted) ? wanted : MEMORY_PAGE_LIMIT))
      const page = await management<MemoryList>(
        memoryListPath({ query: appliedQuery, kind, scope }, { offset: 0, limit: requested }),
        undefined,
        controller.signal,
      )
      if (generation !== requestId.current || controller.signal.aborted) return
      setList(page)
      setNextOffset(nextMemoryOffset(0, page))
    } catch (reason) {
      if (generation !== requestId.current || controller.signal.aborted) return
      setListError(failureMessage(reason))
    } finally {
      if (generation === requestId.current) {
        setLoading(false)
        requestController.current = null
      }
    }
  }, [active, appliedQuery, kind, scope])
  useEffect(() => {
    void loadFirst(true)
    return () => {
      requestId.current += 1
      requestController.current?.abort()
      requestController.current = null
      loadMoreLock.current = false
    }
  }, [loadFirst])
  useEffect(() => {
    if (!active || editor || distillOpen || contextOpen || busy || loading || loadingMore) return
    const timer = window.setInterval(() => {
      if (!document.hidden) void loadFirst(false, Math.max(MEMORY_PAGE_LIMIT, rows.length))
    }, 30000)
    return () => window.clearInterval(timer)
  }, [active, editor, distillOpen, contextOpen, busy, loading, loadingMore, loadFirst, rows.length])
  useEffect(() => {
    if (refreshTokenRef.current === refreshToken) return
    refreshTokenRef.current = refreshToken
    if (active) void loadFirst(false, Math.max(MEMORY_PAGE_LIMIT, rows.length))
  }, [refreshToken, active, loadFirst, rows.length])
  const loadMore = async () => {
    if (!active || loading || loadMoreLock.current || nextOffset === null || query.trim() !== appliedQuery) return
    const generation = requestId.current
    const offset = nextOffset
    const controller = new AbortController()
    requestController.current = controller
    loadMoreLock.current = true
    setLoadingMore(true)
    setListError('')
    try {
      const page = await management<MemoryList>(
        memoryListPath({ query: appliedQuery, kind, scope }, { offset, limit: MEMORY_PAGE_LIMIT }),
        undefined,
        controller.signal,
      )
      if (generation !== requestId.current || controller.signal.aborted) return
      setList(current => current ? { ...page, memories: mergeMemoryRows(current.memories, page.memories) } : page)
      setNextOffset(nextMemoryOffset(offset, page))
    } catch (reason) {
      if (generation !== requestId.current || controller.signal.aborted) return
      setListError(failureMessage(reason))
    } finally {
      if (generation === requestId.current) {
        loadMoreLock.current = false
        setLoadingMore(false)
        requestController.current = null
      }
    }
  }
  const reload = async () => { await loadFirst(false, Math.max(MEMORY_PAGE_LIMIT, rows.length)) }
  const notice = (message: string) => { setStatus(message); setError('') }
  const togglePin = async (row: MemoryEntry) => {
    setBusy(row.id); setError('')
    try { await management(`/local-hub/memory/${encodeURIComponent(row.id)}`, { expectedUpdatedAt: row.updatedAt, pinned: !row.pinned }, undefined, { method: 'PUT' }); await reload(); notice(row.pinned ? T('已取消置顶', 'Unpinned') : T('已置顶', 'Pinned')) }
    catch (reason) { setError(failureMessage(reason)) }
    finally { setBusy('') }
  }
  const remove = async (row: MemoryEntry) => {
    setBusy(row.id); setError('')
    try { await management(`/local-hub/memory/${encodeURIComponent(row.id)}`, {}, undefined, { method: 'DELETE' }); setRemoveId(''); await reload(); notice(T('记忆已删除', 'Memory deleted')) }
    catch (reason) { setError(failureMessage(reason)) }
    finally { setBusy('') }
  }
  const exportMemories = async () => {
    setBusy('export'); setError('')
    try {
      const all: MemoryEntry[] = await collectAllMemoryPages(
        (offset: number) => management<{ memories: MemoryEntry[]; total?: number; nextOffset?: number; revision?: number }>(`/local-hub/memory/export?offset=${offset}&limit=500`),
        {
          invalid: T('记忆导出分页响应异常，请重试。', 'Memory export returned invalid pagination; retry.'),
          incomplete: T('记忆导出不完整，未生成文件，请重试。', 'Memory export was incomplete; no file was saved. Retry.'),
          changed: T('导出期间记忆发生变化，请重试。', 'Memories changed during export; retry.'),
        },
      )
      const blob = new Blob([JSON.stringify({ version: 1, exportedAt: new Date().toISOString(), memories: all }, null, 2)], { type: 'application/json' })
      const url = URL.createObjectURL(blob)
      const anchor = document.createElement('a'); anchor.href = url; anchor.download = `ofm-memories-${new Date().toISOString().slice(0, 10)}.json`; anchor.click()
      setTimeout(() => URL.revokeObjectURL(url), 1000)
      notice(T(`已导出 ${all.length} 条记忆`, `Exported ${all.length} memories`))
    } catch (reason) { setError(failureMessage(reason)) }
    finally { setBusy('') }
  }
  const importFile = async (file?: File) => {
    if (!file) return
    setBusy('import'); setError('')
    try {
      if (file.size > 12 * 1024 * 1024) throw new Error(T('导入文件过大', 'Import file is too large'))
      const parsed = JSON.parse(await file.text())
      const memories = Array.isArray(parsed) ? parsed : parsed?.memories
      if (!Array.isArray(memories)) throw new Error(T('JSON 中缺少 memories 数组', 'The JSON does not contain a memories array'))
      const result = await management<{ imported: number; skipped: number; total: number }>('/local-hub/memory/import', { memories, mode: importMode })
      await reload(); notice(T(`已导入 ${result.imported} 条，跳过 ${result.skipped} 条`, `Imported ${result.imported}, skipped ${result.skipped}`))
    } catch (reason) { setError(reason instanceof SyntaxError ? T('文件不是有效 JSON', 'The file is not valid JSON') : failureMessage(reason)) }
    finally { setBusy(''); if (fileInput.current) fileInput.current.value = '' }
  }
  return <div className="mem-panel" data-testid="memory-panel">
    <div className="mem-stats" role="group" aria-label={T('记忆统计', 'Memory stats')}>
      <div className="mem-stat"><span>{T('记忆总数', 'Total')}</span><strong>{list?.stats.total ?? '—'}</strong></div>
      <div className="mem-stat"><span>{T('活跃', 'Active')}</span><strong>{list?.stats.active ?? '—'}</strong></div>
      <div className="mem-stat"><span>{T('置顶', 'Pinned')}</span><strong>{list?.stats.pinned ?? '—'}</strong></div>
      <div className="mem-stat"><span>{T('项目', 'Projects')}</span><strong>{list?.stats.projects ?? '—'}</strong></div>
    </div>
    <div className="mem-toolbar">
      <div className="mem-toolbar-main">
        <label className="wb-search"><Search size={16} /><Input aria-label={T('搜索记忆', 'Search memories')} placeholder={T('搜索内容、标签或项目…', 'Search text, tags or projects…')} value={query} onChange={event => setQuery(event.target.value)} /></label>
        <select aria-label={T('按类型筛选', 'Filter by kind')} value={kind} onChange={event => setKind(event.target.value)}><option value="">{T('全部类型', 'All kinds')}</option>{Object.entries(KIND_LABEL).map(([id, label]) => <option key={id} value={id}>{label}</option>)}</select>
        <select aria-label={T('按范围筛选', 'Filter by scope')} value={scope} onChange={event => setScope(event.target.value)}><option value="">{T('全部范围', 'All scopes')}</option><option value="global">{T('全局', 'Global')}</option><option value="project">{T('项目', 'Project')}</option></select>
        <Button variant="outline" disabled={!active || Boolean(busy)} onClick={() => setDistillOpen(true)}><Sparkles size={15} weight="duotone" />{T('AI 蒸馏', 'AI distill')}</Button>
        <Button disabled={!active || Boolean(busy)} onClick={() => setEditor('new')}><Plus size={15} />{T('新建记忆', 'New memory')}</Button>
      </div>
      <div className="mem-toolbar-secondary">
        <Button variant="outline" disabled={!active || Boolean(busy)} onClick={() => setContextOpen(true)}><Eye size={15} />{T('预览上下文', 'Preview context')}</Button>
        <select aria-label={T('导入模式', 'Import mode')} value={importMode} onChange={event => setImportMode(event.target.value as 'skip' | 'replace')}><option value="skip">{T('导入：跳过重复', 'Import: skip')}</option><option value="replace">{T('导入：替换重复', 'Import: replace')}</option></select>
        <input ref={fileInput} type="file" accept="application/json,.json" hidden onChange={event => void importFile(event.target.files?.[0])} />
        <Button variant="outline" busy={busy === 'import'} disabled={!active || Boolean(busy)} onClick={() => fileInput.current?.click()}><Upload size={15} />{T('导入', 'Import')}</Button>
        <Button variant="outline" busy={busy === 'export'} disabled={Boolean(busy)} onClick={() => void exportMemories()}><Download size={15} />{T('导出', 'Export')}</Button>
      </div>
    </div>
    {(error || listError) && <div className="wb-feedback wb-error" role="alert"><span>{error || listError}</span><Button variant="outline" onClick={() => { setError(''); void reload() }}><RefreshCw size={14} />{t('action.retry')}</Button></div>}
    {status && <div className="wb-feedback wb-status" role="status"><Check size={16} /><span>{status}</span></div>}
    {list && list.total > rows.length && <div className="mem-toolbar-main"><span className="mem-help">{T(`已显示 ${rows.length} / ${list.total} 条`, `Showing ${rows.length} of ${list.total}`)}</span>{nextOffset !== null && <Button variant="outline" size="sm" busy={loadingMore} disabled={!active || loading || query.trim() !== appliedQuery || Boolean(busy)} onClick={() => void loadMore()}>{T('加载更多', 'Load more')}</Button>}</div>}
    {loading && !list && <div className="mem-loading" role="status"><RefreshCw size={18} className="mem-spin" />{T('正在读取记忆…', 'Loading memories…')}</div>}
    {!loading && list && !rows.length && <div className="mem-empty"><span className="mem-empty-icon"><Brain size={26} weight="duotone" /></span><strong>{query || kind || scope ? T('没有匹配的记忆', 'No matching memories') : T('还没有长期记忆', 'No long-term memories yet')}</strong><p>{query || kind || scope ? T('调整筛选条件或关键词。', 'Adjust the filter or query.') : T('手动添加，或从对话和文档中蒸馏。', 'Add one manually or distill from conversations and docs.')}</p>{(query || kind || scope) && <Button variant="outline" onClick={() => { setQuery(''); setAppliedQuery(''); setKind(''); setScope('') }}>{t('action.clearFilters')}</Button>}</div>}
    <div className="mem-list">
      {rows.map(row => <Card key={row.id} className={`mem-card${row.pinned ? ' is-pinned' : ''}`}>
        <div className="mem-card-head">
          <div className="mem-badges"><Badge tone={row.kind === 'decision' ? 'blue' : row.kind === 'preference' ? 'success' : 'neutral'}>{KIND_LABEL[row.kind] ?? row.kind}</Badge>{row.pinned && <Badge tone="warning"><Pin size={10} />{T('置顶', 'Pinned')}</Badge>}{row.scope === 'project' && <Badge>{T('项目', 'Project')} · {row.project || '—'}</Badge>}<span className="mem-importance" title={T('重要度', 'Importance')}>{Math.round((row.importance ?? 0) * 100)}%</span></div>
          <div className="mem-actions"><Button size="sm" variant="ghost" title={row.pinned ? T('取消置顶', 'Unpin') : T('置顶', 'Pin')} disabled={Boolean(busy)} onClick={() => void togglePin(row)}><Pin size={14} /></Button><Button size="sm" variant="ghost" title={T('编辑', 'Edit')} disabled={Boolean(busy)} onClick={() => setEditor(row)}><Pencil size={14} /></Button><Button size="sm" variant="ghost" title={T('删除', 'Delete')} disabled={Boolean(busy)} onClick={() => setRemoveId(row.id)}><Trash2 size={14} /></Button></div>
        </div>
        <p className="mem-text">{row.text}</p>
        <div className="mem-card-foot"><span>{row.tags.map(tag => <code key={tag}>#{tag}</code>)}</span><small>{new Date(row.updatedAt).toLocaleString()}{row.useCount ? ` · ${T('已召回', 'recalled')} ${row.useCount} ${T('次', 'times')}` : ''}</small></div>
        {removeId === row.id && <div className="mem-confirm"><span>{T('删除这条记忆？', 'Delete this memory?')}</span><Button variant="outline" size="sm" onClick={() => setRemoveId('')}>{T('取消', 'Cancel')}</Button><Button variant="outline" size="sm" busy={busy === row.id} onClick={() => void remove(row)}><Trash2 size={13} />{T('删除', 'Delete')}</Button></div>}
      </Card>)}
    </div>
    {editor && <MemoryEditor entry={editor === 'new' ? undefined : editor} onClose={() => setEditor(null)} onSaved={async () => { await reload(); notice(editor === 'new' ? T('记忆已创建', 'Memory created') : T('记忆已更新', 'Memory updated')) }} />}
    {distillOpen && <DistillDialog onClose={() => setDistillOpen(false)} onSaved={async () => { await reload() }} />}
    {contextOpen && <ContextDialog onClose={() => setContextOpen(false)} />}
  </div>
}
