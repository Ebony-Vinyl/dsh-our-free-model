import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { defaultRangeExtractor, useWindowVirtualizer } from '@tanstack/react-virtual'
import { Blocks, Check, ChevronDown, ChevronUp, CircleAlert, FileText, Layers3, Pencil, Play, Plus, RefreshCw, Save, Search, Terminal, Trash2, Users, WandSparkles } from './system/icons'
import { Badge, Button, Input, Switch } from './components/ui'
import { WorkbenchDialog } from './components/workbench-dialog'
import { failureMessage, management } from './management'
import { t, numLocale, getLocale } from './i18n.mjs'
import { isScopedResource } from './library-resource-state.mjs'
import { MemoryPanel } from './memory-panel'

type ResourceKind = 'mcp' | 'prompt' | 'skill' | 'agent'
interface Resource { id: string; kind: ResourceKind; name: string; content: string; enabled: boolean; clientId?: string }
interface ProfileClient { id: string; mode: 'gateway' | 'native'; model: string; cwd: string; executable: string }
interface Profile { id: string; name: string; clients: ProfileClient[] }
interface ProfileChange { field: 'mode' | 'model' | 'cwd' | 'executable'; before: string; after: string }
interface ProfilePreview { ok: true; id: string; name: string; changedClients: number; changedFields: number;
  clients: { id: string; name: string; changes: ProfileChange[] }[] }
interface LibraryData { profiles: Profile[]; resources: Resource[] }
const libraryScroll = new Map<string, number>()
const L = (zh: string, en: string) => getLocale() === 'en' ? en : zh
type LibraryFilters = { tab: 'resources' | 'profiles' | 'memory'; search: string; kind: string }
const readLibraryFilters = (): LibraryFilters => {
  const params = new URL(window.location.href).searchParams
  const tab = params.get('library-tab')
  return {
    tab: tab === 'profiles' || tab === 'memory' ? tab : 'resources',
    search: params.get('library-search') ?? '',
    kind: ['mcp', 'prompt', 'skill', 'agent'].find(value => value === params.get('library-kind')) ?? 'all',
  }
}
function LibraryList<T extends { id: string }>({ items, render, context, active, children, pinned }: {
  items: T[]; render(item: T, index: number): ReactNode; context: string; active: boolean; children: ReactNode; pinned: string[]
}) {
  const list = useRef<HTMLElement>(null)
  const [margin, setMargin] = useState(0)
  const [focused, setFocused] = useState('')
  const virtual = items.length > 40
  const rows = useWindowVirtualizer({
    count: virtual ? items.length : 0, estimateSize: () => 90, overscan: 5, scrollMargin: margin,
    getItemKey: index => items[index]?.id ?? index, enabled: active && virtual,
    rangeExtractor: range => [...new Set([...defaultRangeExtractor(range), ...[focused, ...pinned].map(id => items.findIndex(row => row.id === id)).filter(index => index >= 0)])].sort((a, b) => a - b),
  })
  useLayoutEffect(() => {
    const element = list.current
    if (!element || !active) return
    const measure = () => setMargin(element.getBoundingClientRect().top + window.scrollY)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    if (element.parentElement) observer.observe(element.parentElement)
    return () => observer.disconnect()
  }, [active, context, items.length > 0])
  useLayoutEffect(() => {
    if (!active) return
    const position = libraryScroll.get(context) ?? 0
    window.scrollTo({ top: position, behavior: 'instant' })
    const frame = requestAnimationFrame(() => window.scrollTo({ top: position, behavior: 'instant' }))
    const save = () => {
      libraryScroll.delete(context); libraryScroll.set(context, window.scrollY)
      if (libraryScroll.size > 80) libraryScroll.delete(libraryScroll.keys().next().value!)
    }
    window.addEventListener('scroll', save, { passive: true })
    window.addEventListener('ofm:before-navigate', save)
    window.addEventListener('ofm:library-before-filter', save)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('scroll', save)
      window.removeEventListener('ofm:before-navigate', save)
      window.removeEventListener('ofm:library-before-filter', save)
    }
  }, [active, context, items.length > 0])
  const tab = context.split(':')[0]
  return <section className={`lib-list m-reveal is-revealed${virtual ? ' lib-list-virtual' : ''}`} ref={list} role="tabpanel" id={`lib-panel-${tab}`} aria-labelledby={`lib-tab-${tab}`} data-virtualized={virtual || undefined}
    onFocusCapture={event => setFocused(event.target.closest<HTMLElement>('[data-resource-id]')?.dataset.resourceId ?? '')}
    onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused('') }}
    onKeyDown={event => {
      const target = event.target as HTMLElement
      if (target !== target.closest('[data-resource-id]') || !['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) return
      event.preventDefault()
      const index = items.findIndex(item => item.id === target.dataset.resourceId)
      const next = Math.max(0, Math.min(items.length - 1, event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : index + (event.key === 'ArrowDown' ? 1 : -1)))
      setFocused(items[next]?.id ?? '')
      if (virtual) rows.scrollToIndex(next, { align: 'auto' })
      requestAnimationFrame(() => Array.from(list.current?.querySelectorAll<HTMLElement>('[data-resource-id]') ?? []).find(element => element.dataset.resourceId === items[next]?.id)?.focus({ preventScroll: virtual }))
    }}>
    {virtual ? <div className="lib-list-size" style={{ height: rows.getTotalSize() }}>{rows.getVirtualItems().map(row => <div className="lib-list-virtual-row" key={row.key} data-index={row.index} ref={rows.measureElement}
      style={{ transform: `translateY(${row.start - margin}px)` }}>{render(items[row.index], row.index)}</div>)}</div> : items.map(render)}
    {children}
  </section>
}
const kinds = [
  { id: 'mcp', name: 'MCP', icon: Blocks },
  { id: 'prompt', name: t('lib.kindPrompt'), icon: FileText },
  { id: 'skill', name: t('lib.kindSkill'), icon: WandSparkles },
  { id: 'agent', name: 'Agent', icon: Users },
] as const
const isObject = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value)
const validName = (value: string) => !!value && value.length <= 80 && !/[\x00-\x1f\x7f<>:"/\\|?*]/.test(value)
  && !value.endsWith('.') && !value.includes('..') && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(value)
  && !['__proto__', 'prototype', 'constructor'].includes(value)

function validateMcp(content: string, name: string) {
  let value: unknown
  try { value = JSON.parse(content) } catch { throw new Error(t('lib.mcpInvalidJson')) }
  if (!isObject(value)) throw new Error(t('lib.mcpObject'))
  const wrapped = Object.hasOwn(value, 'mcpServers')
  if (wrapped && (Object.keys(value).length !== 1 || !isObject(value.mcpServers))) throw new Error(t('lib.mcpWrapped'))
  const servers = wrapped ? Object.entries(value.mcpServers as Record<string, unknown>) : [[name, value] as const]
  if (!servers.length || servers.length > 64) throw new Error(t('lib.mcpServersRange'))
  for (const [serverName, server] of servers) {
    if (!/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(serverName) || !validName(serverName)) throw new Error(t('lib.mcpServerName'))
    if (!isObject(server)) throw new Error(t('lib.mcpServerObject'))
    if (Object.keys(server).some(key => !['type', 'command', 'args', 'env', 'cwd', 'url', 'httpUrl', 'headers'].includes(key))) throw new Error(t('lib.mcpFields'))
    const stdio = Object.hasOwn(server, 'command')
    const remote = Object.hasOwn(server, 'url') || Object.hasOwn(server, 'httpUrl')
    if (stdio === remote || (Object.hasOwn(server, 'url') && Object.hasOwn(server, 'httpUrl'))) throw new Error(t('lib.mcpTransport'))
    if (stdio) {
      if (typeof server.command !== 'string' || !server.command.trim()) throw new Error(t('lib.mcpCommand'))
      if (server.type !== undefined && server.type !== 'stdio') throw new Error(t('lib.mcpStdioType'))
      if (server.args !== undefined && (!Array.isArray(server.args) || server.args.some(arg => typeof arg !== 'string'))) throw new Error(t('lib.mcpArgs'))
      if (Object.hasOwn(server, 'headers')) throw new Error(t('lib.mcpHeadersHttp'))
    } else {
      if (['args', 'env', 'cwd'].some(key => Object.hasOwn(server, key))) throw new Error(t('lib.mcpHttpFields'))
      if (server.type !== undefined && !['http', 'streamable-http', 'sse'].includes(String(server.type))) throw new Error(t('lib.mcpHttpType'))
      try {
        const url = new URL(String(server.httpUrl ?? server.url))
        if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.hash) throw new Error()
      } catch { throw new Error(t('lib.mcpUrl')) }
    }
    for (const field of ['env', 'headers']) {
      if (server[field] !== undefined && (!isObject(server[field]) || Object.values(server[field]).some(item => typeof item !== 'string'))) throw new Error(t.format('lib.mcpMap', { field }))
    }
  }
}

function ResourceEditor({ resource, onClose, onSaved }: { resource?: Resource; onClose(): void; onSaved(): Promise<void> }) {
  const [kind, setKind] = useState<ResourceKind>(resource?.kind ?? 'mcp')
  const [name, setName] = useState(resource?.name ?? '')
  const [content, setContent] = useState(resource?.content ?? '')
  const [enabled, setEnabled] = useState(resource?.enabled ?? true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const lock = useRef(false)
  const live = useRef(true)
  const controller = useRef<AbortController | null>(null)
  useEffect(() => { live.current = true; return () => { live.current = false; controller.current?.abort() } }, [])
  const submit = async () => {
    if (lock.current) return
    setError('')
    const trimmedName = name.trim()
    try {
      if (!validName(trimmedName)) throw new Error(t('lib.nameInvalid'))
      if (!content.trim()) throw new Error(t('lib.contentRequired'))
      if (new TextEncoder().encode(content).byteLength > 1024 * 1024) throw new Error(t('lib.contentTooBig'))
      if (kind === 'mcp') validateMcp(content, trimmedName)
      lock.current = true; setBusy(true)
      controller.current = new AbortController()
      await management('/library/resources/save', { ...(resource ? { id: resource.id } : {}), kind, name: trimmedName, content, enabled }, controller.current.signal)
      if (!live.current) return
      await onSaved()
      if (live.current) onClose()
    } catch (reason) { if (live.current) setError(failureMessage(reason)) }
    finally { lock.current = false; if (live.current) setBusy(false) }
  }
  return <WorkbenchDialog title={resource ? t('lib.editTitle') : t('lib.newTitle')} busy={busy} onClose={onClose}>
    <form className="wb-form lib-editor" onSubmit={event => { event.preventDefault(); void submit() }}>
      <div className="wb-form-grid">
        <label>{t('lib.name')}<Input autoFocus required maxLength={80} value={name} disabled={busy} onChange={event => setName(event.target.value)} /></label>
        <label>{t('lib.type')}<select aria-label={t('lib.type')} value={kind} disabled={busy} onChange={event => setKind(event.target.value as ResourceKind)}>{kinds.map(row => <option value={row.id} key={row.id}>{row.name}</option>)}</select></label>
      </div>
      <label>{kind === 'mcp' ? t('lib.mcpJson') : t('lib.markdown')}
        <textarea aria-label={kind === 'mcp' ? t('lib.mcpJson') : t('lib.markdown')} className="lib-content" rows={12} spellCheck={false} autoComplete="off" required value={content} disabled={busy}
          placeholder={kind === 'mcp' ? '{\n  "command": "npx",\n  "args": [],\n  "env": {}\n}' : ''} onChange={event => setContent(event.target.value)} /></label>
      <div className="wb-form-switch"><span>{t('lib.enable')}</span><Switch checked={enabled} disabled={busy} aria-label={t('lib.enable')} onCheckedChange={setEnabled} /></div>
      {error && <p className="wb-error" role="alert"><CircleAlert size={15} />{error}</p>}
      <div className="wb-form-actions"><Button variant="outline" disabled={busy} onClick={onClose}>{t('action.cancel')}</Button><Button type="submit" busy={busy}><Save size={15} />{t('lib.saveResource')}</Button></div>
    </form>
  </WorkbenchDialog>
}

function ProfileEditor({ onClose, onSaved }: { onClose(): void; onSaved(): Promise<void> }) {
  const [name, setName] = useState('')
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const lock = useRef(false)
  const live = useRef(true)
  const controller = useRef<AbortController | null>(null)
  useEffect(() => { live.current = true; return () => { live.current = false; controller.current?.abort() } }, [])
  const submit = async () => {
    if (lock.current) return
    setError('')
    if (!validName(name.trim())) { setError(t('lib.profileNameInvalid')); return }
    lock.current = true; setBusy(true)
    try {
      controller.current = new AbortController()
      await management('/library/profiles/save', { name: name.trim() }, controller.current.signal)
      if (!live.current) return
      await onSaved()
      if (live.current) onClose()
    } catch (reason) { if (live.current) setError(failureMessage(reason)) }
    finally { lock.current = false; if (live.current) setBusy(false) }
  }
  return <WorkbenchDialog title={t('lib.saveProfileTitle')} onClose={onClose} busy={busy}>
    <form className="wb-form" onSubmit={event => { event.preventDefault(); void submit() }}>
      <label>{t('lib.profileName')}<Input autoFocus required maxLength={80} value={name} disabled={busy} onChange={event => setName(event.target.value)} /></label>
      {error && <p className="wb-error" role="alert"><CircleAlert size={15} />{error}</p>}
      <div className="wb-form-actions"><Button variant="outline" disabled={busy} onClick={onClose}>{t('action.cancel')}</Button><Button type="submit" busy={busy}><Save size={15} />{t('lib.saveProfile')}</Button></div>
    </form>
  </WorkbenchDialog>
}

export function Library({ active }: { active: boolean }) {
  const [data, setData] = useState<LibraryData>()
  const [loadError, setLoadError] = useState('')
  const [loading, setLoading] = useState(false)
  const [stale, setStale] = useState(false)
  const [showLoading, setShowLoading] = useState(false)
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({})
  const [filters, setFilters] = useState(readLibraryFilters)
  const { tab, search, kind } = filters
  const filterRef = useRef(filters)
  filterRef.current = filters
  const changeFilters = (patch: Partial<LibraryFilters>, replace = false) => {
    window.dispatchEvent(new Event('ofm:library-before-filter'))
    const next = { ...filterRef.current, ...patch }
    const defaults: LibraryFilters = { tab: 'resources', search: '', kind: 'all' }
    const url = new URL(window.location.href)
    for (const key of Object.keys(next) as (keyof LibraryFilters)[]) {
      if (next[key] === defaults[key]) url.searchParams.delete(`library-${key}`)
      else url.searchParams.set(`library-${key}`, next[key])
    }
    if (url.href !== window.location.href) window.history[replace ? 'replaceState' : 'pushState'](window.history.state, '', url)
    filterRef.current = next; setFilters(next)
  }
  const setSearch = (value: string) => changeFilters({ search: value }, true)
  const setKind = (value: string) => changeFilters({ kind: value })
  useEffect(() => {
    const pop = () => { const next = readLibraryFilters(); filterRef.current = next; setFilters(next) }
    window.addEventListener('popstate', pop)
    return () => window.removeEventListener('popstate', pop)
  }, [])
  const [editor, setEditor] = useState<Resource | 'new'>()
  const [profileEditor, setProfileEditor] = useState(false)
  const [expanded, setExpanded] = useState('')
  const [removing, setRemoving] = useState('')
  const [preview, setPreview] = useState<ProfilePreview>()
  const [previewError, setPreviewError] = useState('')
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [status, setStatus] = useState('')
  const live = useRef(true)
  const lock = useRef(false)
  const read = useRef<AbortController | null>(null)
  const write = useRef<AbortController | null>(null)
  const loadSequence = useRef(0)
  const writeSequence = useRef(0)
  const editorTrigger = useRef<HTMLElement | null>(null)
  const byteCache = useRef(new WeakMap<Resource, number>())
  const backup = useRef<LibraryData | undefined>(undefined)
  const lastError = useRef('')
  const reload = async () => {
    if (!live.current) return
    const sequence = ++loadSequence.current
    read.current?.abort()
    const controller = new AbortController()
    read.current = controller
    setLoading(true); setStale(true)
    try {
      const result = await management<LibraryData>('/library', undefined, controller.signal)
      if (!live.current || controller.signal.aborted || sequence !== loadSequence.current) return
      setData(result); setLoadError(''); setStale(false)
    } catch (reason) {
      if (live.current && !controller.signal.aborted && sequence === loadSequence.current) setLoadError(failureMessage(reason))
    } finally {
      if (live.current && sequence === loadSequence.current) setLoading(false)
    }
  }
  useEffect(() => {
    live.current = active
    if (active) void reload()
    return () => {
      live.current = false
      ++loadSequence.current; ++writeSequence.current
      read.current?.abort(); write.current?.abort()
      lock.current = false
      if (backup.current) { setData(backup.current); backup.current = undefined }
      setBusy(''); setLoading(false)
    }
  }, [active])
  useEffect(() => {
    if (!loading) { setShowLoading(false); return }
    const timer = window.setTimeout(() => setShowLoading(true), 200)
    return () => window.clearTimeout(timer)
  }, [loading])
  const editorOpen = active && (!!editor || profileEditor)
  useEffect(() => {
    if (!editorOpen) return
    const trigger = editorTrigger.current
    return () => { if (trigger?.isConnected) trigger.focus({ preventScroll: true }) }
  }, [editorOpen])
  const resources = data?.resources ?? [], profiles = data?.profiles ?? []
  const deferredSearch = useDeferredValue(search)
  const needle = deferredSearch.trim().toLowerCase()
  const visibleResources = useMemo(() => resources.filter(row => (kind === 'all' || row.kind === kind) && row.name.toLowerCase().includes(needle)), [data?.resources, kind, needle])
  const visibleProfiles = useMemo(() => profiles.filter(row => row.name.toLowerCase().includes(needle)), [data?.profiles, needle])
  const resourceBytes = (resource: Resource) => {
    let value = byteCache.current.get(resource)
    if (value === undefined) {
      value = new TextEncoder().encode(resource.content).byteLength
      byteCache.current.set(resource, value)
    }
    return value.toLocaleString(numLocale())
  }
  const blocked = !!busy || !data || !!editor || profileEditor || !!preview
  const openEditor = (resource?: Resource) => {
    if (resource && isScopedResource(resource)) return
    editorTrigger.current = document.activeElement as HTMLElement
    setError(''); setStatus('')
    if (resource) setEditor(resource)
    else if (tab === 'resources') setEditor('new')
    else setProfileEditor(true)
  }
  const run = async (path: string, body: object, id: string, message: string) => {
    if (lock.current || !live.current) return false
    lock.current = true; setBusy(id); setError(''); setStatus('')
    const sequence = ++writeSequence.current
    ++loadSequence.current
    read.current?.abort()
    setLoading(false)
    const controller = new AbortController()
    write.current = controller
    const previous = data
    backup.current = previous
    setRowErrors(current => ({ ...current, [id]: '' }))
    if (path === '/library/resources/save') {
      const resource = body as Resource
      setData(current => current ? { ...current, resources: current.resources.map(row => row.id === id ? { ...row, enabled: resource.enabled } : row) } : current)
    }
    try {
      const result = await management<{ ok?: boolean; clients?: ProfileClient[] }>(path, body, controller.signal)
      if (!live.current || controller.signal.aborted || sequence !== writeSequence.current) return
      backup.current = undefined
      setStatus(path.endsWith('/apply')
        ? result.ok === true ? Array.isArray(result.clients) ? t.format('lib.appliedClients', { n: result.clients.length }) : t('lib.applied') : t('lib.applyIndeterminate')
        : message)
      setRemoving('')
      if (path.endsWith('/remove')) setData(current => current ? {
        resources: path.includes('/resources/') ? current.resources.filter(row => row.id !== id) : current.resources,
        profiles: path.includes('/profiles/') ? current.profiles.filter(row => row.id !== id) : current.profiles,
      } : current)
      await reload()
      return true
    } catch (reason) {
      if (!live.current || controller.signal.aborted || sequence !== writeSequence.current) return
      if (previous) setData(previous)
      backup.current = undefined
      const failure = failureMessage(reason)
      lastError.current = failure
      setError(failure)
      setRowErrors(current => ({ ...current, [id]: failure }))
      setStale(true)
      return false
    } finally { if (sequence === writeSequence.current) { lock.current = false; if (live.current) setBusy('') } }
  }
  const openPreview = async (profile: Profile) => {
    if (lock.current || !live.current) return
    lock.current = true; setBusy(`preview:${profile.id}`); setError(''); setStatus(''); setPreviewError(''); lastError.current = ''
    try {
      const result = await management<ProfilePreview>('/library/profiles/preview', { id: profile.id })
      if (live.current) setPreview(result)
    } catch (reason) {
      const failure = failureMessage(reason)
      lastError.current = failure
      if (live.current) setError(failure)
    } finally { lock.current = false; if (live.current) setBusy('') }
  }
  const applyPreview = async () => {
    if (!preview) return
    setPreviewError('')
    const ok = await run('/library/profiles/apply', { id: preview.id }, `apply:${preview.id}`, '')
    if (ok && live.current) setPreview(undefined)
    else if (live.current) setPreviewError(lastError.current || t('lib.applyFailed'))
  }
  const selectTab = (next: typeof tab) => { changeFilters({ tab: next, search: '' }); setRemoving(''); setError(''); setStatus('') }
  const saved = async (message: string) => { await reload(); if (live.current) { setStatus(message); setError('') } }
  const renderEmpty = () => <>
      {!data && showLoading && <div className="wb-empty" role="status"><RefreshCw size={22} /><strong>{t('lib.reading')}</strong></div>}
      {data && !(tab === 'resources' ? visibleResources.length : visibleProfiles.length) && <div className="wb-empty"><Layers3 size={24} />
        <strong>{needle || (tab === 'resources' && kind !== 'all') ? t('lib.noMatch') : tab === 'resources' ? t('lib.noResources') : t('lib.noProfiles')}</strong>
        {needle || (tab === 'resources' && kind !== 'all') ? <><small>{t('cb.noMatchHint')}</small><div className="plugin-actions">
          <Button variant="outline" onClick={() => changeFilters({ search: '', kind: 'all' })}>{t('action.clearFilters')}</Button>
          {kind !== 'all' && tab === 'resources' && <Button variant="ghost" onClick={() => setKind('all')}>{t('lib.allTypes')}</Button>}
          {needle && <Button variant="ghost" onClick={() => setSearch('')}>{t('action.clearSearch')}</Button>}</div></>
          : <Button variant="outline" disabled={blocked} onClick={() => openEditor()}><Plus size={15} />{tab === 'resources' ? t('lib.newResource') : t('lib.saveCurrent')}</Button>}</div>}
  </>
  const renderResource = (resource: Resource, index: number) => {
        const type = kinds.find(row => row.id === resource.kind)!
        const scoped = isScopedResource(resource)
        return <div className="lib-resource" key={resource.id} data-resource-id={resource.id} tabIndex={0} style={{ '--i': String(index) } as CSSProperties}>
          <div className="lib-resource-row">
            <span className={`wb-app-icon ${resource.kind === 'skill' || resource.kind === 'agent' ? 'is-green' : ''}`}><type.icon size={20} /></span>
            <div className="lib-name"><strong>{resource.name}</strong><small>{t.format('lib.bytes', { n: resourceBytes(resource) })}{scoped && ` · ${L('来源绑定', 'Source-bound')}: ${resource.clientId} · ${L('只读', 'Read-only')}`}</small></div>
            <Badge>{type.name}</Badge><Switch checked={resource.enabled} disabled={blocked || scoped}
              aria-label={scoped ? L(`来源绑定 ${resource.clientId}，只读`, `Source-bound ${resource.clientId}, read-only`) : t.format('lib.enableResource', { name: resource.name })}
              onCheckedChange={enabled => { if (!scoped) void run('/library/resources/save', { id: resource.id, kind: resource.kind, name: resource.name, content: resource.content, enabled }, resource.id, enabled ? t('lib.resourceEnabled') : t('lib.resourceDisabled')) }} />
            {scoped
              ? <div className="lib-actions"><Badge title={L('由 Agent 绑定管理；请通过绑定的回滚或重新配置操作修改。', 'Managed by an agent binding; modify it through the binding rollback or reconfigure flow.')}>{L('只读', 'Read-only')}</Badge></div>
              : <div className="lib-actions"><Button variant="ghost" aria-label={t.format('lib.editResourceAria', { name: resource.name })} title={t('lib.editResource')} disabled={blocked} onClick={() => openEditor(resource)}><Pencil size={15} /></Button>
                <Button variant="ghost" className="wb-danger" aria-label={t.format('lib.deleteResourceAria', { name: resource.name })} title={t('lib.deleteResource')} disabled={blocked} onClick={() => setRemoving(resource.id)}><Trash2 size={15} /></Button></div>}
          </div>
          {rowErrors[resource.id] && <p className="wb-error lib-row-error" role="alert">{rowErrors[resource.id]}</p>}
          {!scoped && removing === resource.id && <div className="wb-remove lib-confirm"><span>{t.format('lib.confirmDeleteResource', { name: resource.name })}</span><Button variant="outline" disabled={!!busy} onClick={() => setRemoving('')}>{t('action.cancel')}</Button>
            <Button variant="outline" className="wb-danger" busy={busy === resource.id} disabled={!!busy} onClick={() => void run('/library/resources/remove', { id: resource.id }, resource.id, t('lib.resourceDeleted'))}><Trash2 size={14} />{t('action.confirmDelete')}</Button></div>}
        </div>
  }
  const renderProfile = (profile: Profile, index: number) => <div className="lib-profile" key={profile.id} data-resource-id={profile.id} tabIndex={0} style={{ '--i': String(index) } as CSSProperties}>
        <div className="lib-profile-row"><span className="wb-app-icon is-green"><Layers3 size={20} /></span><div className="lib-name"><strong>{profile.name}</strong><small>{t.format('lib.clientsCount', { n: profile.clients.length })}</small></div>
          <div className="lib-actions"><Button variant="ghost" aria-label={t.format('lib.viewProfile', { name: profile.name })} title={t('lib.viewClients')} aria-expanded={expanded === profile.id} aria-controls={`lib-clients-${profile.id}`} onClick={() => setExpanded(expanded === profile.id ? '' : profile.id)}>{expanded === profile.id ? <ChevronUp size={16} /> : <ChevronDown size={16} />}</Button>
            <Button variant="outline" busy={busy === `preview:${profile.id}`} disabled={blocked} onClick={() => void openPreview(profile)}><Play size={14} />{t('lib.apply')}</Button>
            <Button variant="ghost" className="wb-danger" aria-label={t.format('lib.deleteProfile', { name: profile.name })} title={t('lib.deleteProfile')} disabled={blocked} onClick={() => setRemoving(profile.id)}><Trash2 size={15} /></Button></div></div>
        {expanded === profile.id && <div className="lib-profile-clients" id={`lib-clients-${profile.id}`}>{profile.clients.map(client => <div className="lib-profile-client" key={client.id}>
          <Terminal size={15} /><strong>{client.id}</strong><Badge>{client.mode === 'gateway' ? t('lib.modeGateway') : t('lib.modeNative')}</Badge>
          <dl><div><dt>{t('lib.model')}</dt><dd>{client.model || t('lib.clientDefault')}</dd></div><div><dt>{t('lib.cwd')}</dt><dd>{client.cwd || t('lib.default')}</dd></div><div><dt>{t('lib.executable')}</dt><dd>{client.executable || t('lib.autoDetect')}</dd></div></dl>
        </div>)}</div>}
        {rowErrors[profile.id] && <p className="wb-error lib-row-error" role="alert">{rowErrors[profile.id]}</p>}
        {removing === profile.id && <div className="wb-remove lib-confirm"><span>{t.format('lib.confirmDeleteProfile', { name: profile.name })}</span><Button variant="outline" disabled={!!busy} onClick={() => setRemoving('')}>{t('action.cancel')}</Button>
          <Button variant="outline" className="wb-danger" busy={busy === profile.id} disabled={!!busy} onClick={() => void run('/library/profiles/remove', { id: profile.id }, profile.id, t('lib.profileDeleted'))}><Trash2 size={14} />{t('action.confirmDelete')}</Button></div>}
      </div>
  const list = useMemo(() => {
    if (tab === 'resources') return <LibraryList items={visibleResources} render={renderResource} context={`${tab}:${needle}:${kind}`} active={active} pinned={[removing, editor && editor !== 'new' ? editor.id : '']}>
      {renderEmpty()}
    </LibraryList>
    if (tab === 'profiles') return <LibraryList items={visibleProfiles} render={renderProfile} context={`${tab}:${needle}`} active={active} pinned={[expanded, removing]}>
      {renderEmpty()}
    </LibraryList>
    return null
  }, [data, tab, needle, kind, active, visibleResources, visibleProfiles, removing, editor, profileEditor, preview, expanded, busy, rowErrors, showLoading])
  const tabs = [
    ['resources', t('lib.resources'), resources.length],
    ['profiles', t('lib.profiles'), profiles.length],
    ['memory', getLocale() === 'en' ? 'Memory' : '记忆', null],
  ] as const
  return <div className="wb-page lib-page" aria-busy={loading}>
    <header className="wb-heading"><div><h1>{t('nav.library')}</h1></div>
      <Button variant="outline" aria-label={t('lib.refresh')} title={t('lib.refresh')} busy={showLoading} disabled={!!busy || loading || !!editor || profileEditor} onClick={() => void reload()}><RefreshCw size={15} />{t('action.refresh')}</Button></header>
    <div className="lib-tabs" role="tablist" aria-label={t('lib.tabsAria')}>
      {tabs.map(([id, name, count]) =>
        <button key={id} type="button" role="tab" id={`lib-tab-${id}`} aria-controls={`lib-panel-${id}`} aria-selected={tab === id} tabIndex={tab === id ? 0 : -1}
          onClick={() => selectTab(id)} onKeyDown={event => {
            if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return
            event.preventDefault()
            const index = tabs.findIndex(row => row[0] === tab)
            const next = event.key === 'Home' ? tabs[0][0] : event.key === 'End' ? tabs[tabs.length - 1][0] : tabs[(index + (event.key === 'ArrowRight' ? 1 : -1) + tabs.length) % tabs.length][0]
            selectTab(next); document.getElementById(`lib-tab-${next}`)?.focus()
          }}>{name}{count !== null && <span>{data ? needle || id === 'resources' && kind !== 'all' ? `${id === 'resources' ? visibleResources.length : visibleProfiles.length} / ${count}` : count : '—'}</span>}</button>)}
    </div>
    {tab === 'memory'
      ? <div id="lib-panel-memory" role="tabpanel" aria-labelledby="lib-tab-memory"><MemoryPanel active={active} /></div>
      : <>
        <div className="wb-toolbar lib-toolbar" data-search-pending={search !== deferredSearch || undefined}>
          <label className="wb-search"><Search size={16} /><Input aria-label={tab === 'resources' ? t('lib.searchResources') : t('lib.searchProfiles')} placeholder={tab === 'resources' ? t('lib.searchResourcesPlaceholder') : t('lib.searchProfilesPlaceholder')} value={search} onChange={event => setSearch(event.target.value)} /></label>
          {tab === 'resources' && <select aria-label={t('lib.resourceType')} value={kind} onChange={event => setKind(event.target.value)}><option value="all">{t('lib.allTypes')}</option>{kinds.map(row => <option value={row.id} key={row.id}>{row.name}</option>)}</select>}
          <Button className="lib-create" disabled={blocked || !data} onClick={() => openEditor()}>
            {tab === 'resources' ? <Plus size={15} /> : <Save size={15} />}{tab === 'resources' ? t('lib.newResource') : t('lib.saveCurrent')}</Button>
        </div>
        {(error || loadError) && <div className="wb-feedback wb-error" role="alert"><CircleAlert size={16} /><span>{error || loadError}</span>{loadError && <Button variant="outline" disabled={!!busy || loading} onClick={() => void reload()}>{t('action.retry')}</Button>}</div>}
        {data && stale && <div className="plugin-stale" role="status" data-state="stale">{t('plugins.stats.cached')}{showLoading && <> · {t('action.refresh')}</>}</div>}
        {status && <div className="wb-feedback wb-status" role="status"><Check size={16} /><span>{status}</span></div>}
        {list}
      </>}
    {editor && active && <ResourceEditor resource={editor === 'new' ? undefined : editor} onClose={() => setEditor(undefined)} onSaved={() => saved(t('lib.resourceSaved'))} />}
    {preview && <WorkbenchDialog title={t('lib.previewTitle')} onClose={() => setPreview(undefined)} busy={!!busy} className="lib-preview-dialog">
      <div className="lh-dialog-body lib-preview">
        <div className="lib-preview-summary"><span className="lib-preview-icon"><Layers3 size={18} /></span><div><strong>{preview.name}</strong><p>{preview.changedFields
          ? t.format('lib.previewSummary', { clients: preview.changedClients, fields: preview.changedFields })
          : t('lib.previewNoChanges')}</p></div></div>
        {preview.clients.filter(row => row.changes.length).map(row => <section className="lib-preview-client" key={row.id}>
          <h3>{row.name}</h3>
          {row.changes.map(change => <div className="lib-preview-change" key={change.field}>
            <span className="lib-preview-field">{t(`lib.field.${change.field}`)}</span>
            <span className="lib-preview-values"><span className="lib-preview-before" title={change.before || t('lib.previewEmpty')}>{change.before || t('lib.previewEmpty')}</span><span className="lib-preview-arrow" aria-hidden="true">→</span><span className="lib-preview-after">{change.after || t('lib.previewEmpty')}</span></span>
          </div>)}
        </section>)}
        {!preview.changedFields && <p className="lh-help">{t('lib.previewIdentical')}</p>}
        {previewError && <div className="wb-feedback wb-error" role="alert"><CircleAlert size={16} /><span>{previewError}</span></div>}
        <div className="lib-preview-actions">
          <Button variant="outline" disabled={!!busy} onClick={() => setPreview(undefined)}>{t('action.cancel')}</Button>
          <Button busy={busy === `apply:${preview.id}`} disabled={!!busy || !preview.changedFields} onClick={() => void applyPreview()}><Check size={14} />{t('lib.confirmApply')}</Button>
        </div>
      </div>
    </WorkbenchDialog>}
    {profileEditor && active && <ProfileEditor onClose={() => setProfileEditor(false)} onSaved={() => saved(t('lib.profileSaved'))} />}
  </div>
}
