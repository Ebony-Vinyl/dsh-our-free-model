import { useDeferredValue, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { CSSProperties, ReactNode } from 'react'
import { defaultRangeExtractor, useWindowVirtualizer } from '@tanstack/react-virtual'
import { createPortal } from 'react-dom'
import { AlertCircle, Boxes, Check, Download, ExternalLink, Eye, Loader2, Lock, Network, Puzzle, RefreshCw, Search, ShieldAlert, ShieldCheck, Trash2, Upload, X } from './system/icons'
import { Button } from './components/ui'
import { t, numLocale } from './i18n.mjs'
import { marketConnection, marketFreshness, withMarketStat } from './market-stats-data.mjs'
import { mergeNativeRegistryEntry, presentationUrl } from './native-data.mjs'
import { compareVersions } from '../../../src/semver.js'
import type { Host, PluginMarketStat, PluginMarketStats, PluginPage, PluginRecord, PluginRegistryEntry, PluginUpdate, PluginVersion, RegistryMeta, Summary } from './types'

interface Marketplace {
  installed: PluginRecord[]
  /** The native installation store's own roster. Missing on a host that did not
   *  send one; never treat that as an empty store. */
  native?: { available: boolean; starting?: boolean; error?: string; packages: { id: string; version: string; enabled: boolean }[] }
  registry: { generatedAt: string; plugins: PluginRegistryEntry[] } | null
  registryError: string
  marketStats?: PluginMarketStats
  pages: PluginPage[]
  audit: { at: string; action: string; id: string; version?: string; enabled?: boolean; key?: string }[]
  updates?: PluginUpdate[]
  registryMeta?: RegistryMeta
  settings: { developerPlugins: boolean; autoUpdateExtensions: boolean }
}

interface MarketMutation {
  record?: Pick<PluginRecord, 'id' | 'version' | 'enabled' | 'pinnedVersion'>
  installed?: PluginRecord[]
  registry?: Marketplace['registry']
  nativeInstall?: boolean
  nativeToggle?: boolean
  nativeUninstall?: boolean
  removed?: boolean
}

function applyMarketMutation(current: Marketplace, result: MarketMutation, id: string, uninstall: boolean): Marketplace {
  const { record } = result
  const installed = result.installed ?? current.installed
  const native = current.native
  if (native && (result.nativeInstall || result.nativeToggle || result.nativeUninstall)) {
    let packages = native.packages
    if (result.nativeUninstall && result.removed) {
      packages = packages.filter(row => row.id !== id)
    } else if (record) {
      const updated = { id: record.id, version: record.version, enabled: record.enabled }
      packages = packages.some(row => row.id === id)
        ? packages.map(row => row.id === id ? updated : row)
        : [...packages, updated]
    }
    return { ...current, installed, native: { ...native, packages } }
  }
  const registry = result.registry === undefined ? current.registry : result.registry
  if (!registry || result.registry || (!record && !uninstall)) return { ...current, installed, registry }
  const plugins = registry.plugins.map(row => {
    if (row.id !== id) return row
    return {
      ...row, installed: !!record, installedVersion: record?.version, enabled: record?.enabled === true,
      pinnedVersion: record?.pinnedVersion,
      updateAvailable: !!record && !record.pinnedVersion && compareVersions(record.version, row.version) < 0,
    }
  })
  return { ...current, installed, registry: { ...registry, plugins } }
}

type Tab = 'installed' | 'discover' | 'builtin'
type KindFilter = 'all' | 'channel' | 'enhancement' | 'page'
type MarketSort = 'registry' | 'name' | 'likes' | 'downloads' | 'weekDownloads' | 'weekUses'
type MarketFilters = { tab: Tab; search: string; kind: KindFilter; sort: MarketSort }
const readMarketFilters = (): MarketFilters => {
  const params = new URL(window.location.href).searchParams
  return {
    tab: params.get('plugins-tab') === 'discover' ? 'discover' : params.get('plugins-tab') === 'builtin' ? 'builtin' : 'installed',
    search: params.get('plugins-search') ?? '',
    kind: (['channel', 'enhancement', 'page'] as KindFilter[]).find(value => value === params.get('plugins-kind')) ?? 'all',
    sort: (['name', 'likes', 'downloads', 'weekDownloads', 'weekUses'] as MarketSort[]).find(value => value === params.get('plugins-sort')) ?? 'registry',
  }
}
const marketScroll = new Map<string, number>()
type MarketRequest = <T = unknown>(path: string, body?: unknown, timeoutMs?: number, signal?: AbortSignal) => Promise<T>

function PluginGrid<T extends { id: string }>({ items, render, context, active, empty, pinned }: {
  items: T[]; render(item: T, index: number): ReactNode; context: string; active: boolean; empty: ReactNode; pinned: string[]
}) {
  const grid = useRef<HTMLDivElement>(null)
  const [layout, setLayout] = useState({ columns: 1, margin: 0 })
  const [focused, setFocused] = useState('')
  const virtual = items.length > 40
  const pinnedRows = [focused, ...pinned].map(id => items.findIndex(item => item.id === id)).filter(index => index >= 0).map(index => Math.floor(index / layout.columns))
  const rows = useWindowVirtualizer({
    count: virtual ? Math.ceil(items.length / layout.columns) : 0,
    estimateSize: () => 330, overscan: 3, scrollMargin: layout.margin,
    getItemKey: index => items[index * layout.columns]?.id ?? index,
    rangeExtractor: range => [...new Set([...defaultRangeExtractor(range), ...pinnedRows])].sort((a, b) => a - b),
    enabled: active && virtual,
  })
  useLayoutEffect(() => {
    const element = grid.current
    if (!element || !active) return
    const measure = () => {
      const width = element.clientWidth
      const columns = window.innerWidth <= 720 ? 1 : Math.max(1, Math.floor((width + 12) / 332))
      const margin = element.getBoundingClientRect().top + window.scrollY
      setLayout(previous => previous.columns === columns && Math.abs(previous.margin - margin) < 1 ? previous : { columns, margin })
    }
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    if (element.parentElement) observer.observe(element.parentElement)
    window.addEventListener('resize', measure)
    return () => { observer.disconnect(); window.removeEventListener('resize', measure) }
  }, [active, context])
  useLayoutEffect(() => {
    if (!active) return
    const position = marketScroll.get(context) ?? 0
    window.scrollTo({ top: position, behavior: 'instant' })
    const frame = requestAnimationFrame(() => window.scrollTo({ top: position, behavior: 'instant' }))
    const save = () => {
      marketScroll.delete(context); marketScroll.set(context, window.scrollY)
      if (marketScroll.size > 80) marketScroll.delete(marketScroll.keys().next().value!)
    }
    window.addEventListener('scroll', save, { passive: true })
    window.addEventListener('ofm:before-navigate', save)
    window.addEventListener('ofm:market-before-filter', save)
    return () => {
      cancelAnimationFrame(frame)
      window.removeEventListener('scroll', save)
      window.removeEventListener('ofm:before-navigate', save)
      window.removeEventListener('ofm:market-before-filter', save)
    }
  }, [active, context])
  useEffect(() => { rows.measure() }, [layout.columns])
  return <div ref={grid} className={`plugin-grid${virtual ? ' plugin-grid-virtual' : ''}`} data-virtualized={virtual || undefined}
    onFocusCapture={event => setFocused(event.target.closest<HTMLElement>('[data-plugin-id]')?.dataset.pluginId ?? '')}
    onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget)) setFocused('') }}
    onKeyDown={event => {
      const target = event.target as HTMLElement
      if (target !== target.closest('[data-plugin-id]')) return
      const index = items.findIndex(item => item.id === (event.target as HTMLElement).dataset.pluginId)
      const delta = event.key === 'ArrowDown' ? layout.columns : event.key === 'ArrowUp' ? -layout.columns : event.key === 'ArrowRight' ? 1 : event.key === 'ArrowLeft' ? -1 : 0
      if (!delta && event.key !== 'Home' && event.key !== 'End') return
      event.preventDefault()
      const next = Math.max(0, Math.min(items.length - 1, event.key === 'Home' ? 0 : event.key === 'End' ? items.length - 1 : index + delta))
      setFocused(items[next]?.id ?? '')
      if (virtual) rows.scrollToIndex(Math.floor(next / layout.columns), { align: 'auto' })
      requestAnimationFrame(() => Array.from(grid.current?.querySelectorAll<HTMLElement>('[data-plugin-id]') ?? []).find(element => element.dataset.pluginId === items[next]?.id)?.focus({ preventScroll: virtual }))
    }}>
    {items.length === 0 ? empty : virtual ? <div className="plugin-grid-size" style={{ height: rows.getTotalSize() }}>
      {rows.getVirtualItems().map(row => <div key={row.key} data-index={row.index} ref={rows.measureElement} className="plugin-grid-row"
        style={{ gridTemplateColumns: `repeat(${layout.columns}, minmax(0, 1fr))`, transform: `translateY(${row.start - layout.margin}px)` }}>
        {items.slice(row.index * layout.columns, (row.index + 1) * layout.columns).map((item, index) => render(item, row.index * layout.columns + index))}
      </div>)}
    </div> : items.map(render)}
  </div>
}

/** `plugins.<group>.<id>`, or `fallback` for an id the dictionary does not know. */
function label(group: string, id: string, fallback = id): string {
  const key = `plugins.${group}.${id}`
  const text = t(key)
  return text === key ? fallback : text
}

function kindLabel(record: { kinds?: string[]; kind?: string }): string {
  const kinds = record.kinds ?? []
  if (kinds.includes('channel') && kinds.includes('page')) return t('plugins.kind.channelPage')
  if (kinds.includes('enhancement') && kinds.includes('page')) return t('plugins.kind.enhancementPage')
  return label('kind', kinds[0] ?? record.kind ?? '', t('plugins.kind.other'))
}

function kindOf(record: { kinds?: string[]; kind?: string; type?: string }): KindFilter {
  const kinds = record.kinds ?? []
  if (kinds.includes('channel')) return 'channel'
  if (kinds.includes('enhancement')) return 'enhancement'
  if (kinds.includes('page')) return 'page'
  const type = record.type ?? record.kind ?? ''
  return type === 'channel' || type === 'enhancement' || type === 'page' ? type : 'all'
}

function stateLabel(state: string): string {
  return label('state', state)
}

function sourceLabel(source: string | undefined, builtin = false): string {
  if (builtin || source === 'builtin') return t('plugins.source.builtin')
  if (source === 'native') return t('plugins.source.native')
  if (source === 'registry' || source === 'market') return t('plugins.source.registry')
  if (source === 'local') return t('plugins.source.local')
  if (source === undefined || source === '') return t('plugins.source.unknown')
  return source
}

function verificationLabel(verified: boolean | undefined): string {
  if (verified === true) return t('plugins.verify.verified')
  if (verified === false) return t('plugins.verify.failed')
  return t('plugins.verify.unknown')
}

function freshnessLabel(value: number | undefined): string {
  if (!Number.isFinite(value) || value === undefined || value <= 0) return t('plugins.fresh.unknown')
  const age = Date.now() - value
  if (age < 60_000) return t('plugins.fresh.justNow')
  if (age < 3_600_000) return t.format('plugins.fresh.minutes', { n: Math.max(1, Math.floor(age / 60_000)) })
  if (age < 86_400_000) return t.format('plugins.fresh.hours', { n: Math.max(1, Math.floor(age / 3_600_000)) })
  return t.format('plugins.fresh.days', { n: Math.max(1, Math.floor(age / 86_400_000)) })
}

function permissionsText(record: { permissions?: { network?: string[]; secrets?: string[]; storage?: boolean } }): string {
  const permissions = record.permissions ?? {}
  const parts = []
  if ((permissions.network ?? []).length > 0) parts.push(t.format('plugins.perm.networkCount', { n: permissions.network?.length }))
  if ((permissions.secrets ?? []).length > 0) parts.push(t.format('plugins.perm.secretCount', { n: permissions.secrets?.length }))
  if (permissions.storage === true) parts.push(t('plugins.perm.storage'))
  return parts.length === 0 ? t('plugins.perm.none') : parts.join(' · ')
}

function permissionList(record: { permissions?: { network?: string[]; secrets?: string[]; storage?: boolean } }): string[] {
  const permissions = record.permissions ?? {}
  const rows: string[] = []
  for (const origin of permissions.network ?? []) rows.push(t.format('plugins.perm.network', { origin }))
  for (const key of permissions.secrets ?? []) rows.push(t.format('plugins.perm.secret', { key }))
  if (permissions.storage === true) rows.push(t('plugins.perm.storageDetail'))
  return rows
}

/* 安装弹窗按行首挑图标。行首取自同一模板（占位符留空），换语言后前缀仍与 permissionList 产出的行一致。 */
const NETWORK_ROW_PREFIX = t.format('plugins.perm.network', { origin: '' })
const SECRET_ROW_PREFIX = t.format('plugins.perm.secret', { key: '' })

function dependencyList(record: { requires?: string[]; provides?: string[] }): string[] {
  const rows: string[] = []
  for (const requirement of record.requires ?? []) rows.push(t.format('plugins.dep.requires', { name: requirement }))
  for (const capability of record.provides ?? []) rows.push(t.format('plugins.dep.provides', { name: capability }))
  return rows
}

function compatibilityLabel(entry: PluginRegistryEntry): string {
  if (entry.installable) return t('plugins.compat.ok')
  if (entry.apiCompatible === false) return entry.apiVersion ? t.format('plugins.compat.api', { version: entry.apiVersion }) : t('plugins.compat.apiAny')
  if (entry.minHost) return t.format('plugins.compat.host', { version: entry.minHost })
  return t('plugins.compat.no')
}

function defaultsOf(record: PluginRecord): Record<string, unknown> {
  const values: Record<string, unknown> = {}
  for (const field of record.config) values[field.key] = field.default
  return { ...values, ...record.values }
}

/** 签名市场的封面横幅。服务端按摘要校验字节；加载失败只是没有横幅，卡片照常。
 *  字节到位后淡入 —— 一张慢图不应该把卡片骨架撕开一个洞。 */
function PluginCover({ id, kind }: { id: string; kind: string }) {
  const [failed, setFailed] = useState(false)
  const [loaded, setLoaded] = useState(false)
  if (failed) return null
  return <div className={`plugin-cover ${kind}${loaded ? ' loaded' : ''}`}>
    <img src={`/api/management/plugins/cover?id=${encodeURIComponent(id)}`} alt="" loading="lazy" decoding="async"
      onLoad={() => setLoaded(true)} onError={() => setFailed(true)} />
  </div>
}

/** soak 倒计时的一句话：就绪的更新与仍在窗口里的更新读法不同。 */
function soakHint(update: PluginUpdate | undefined): string {
  if (update === undefined) return ''
  if (update.ready) return t('plugins.soak.ready')
  const hours = Math.max(1, Math.ceil(update.soakRemainingMs / 3_600_000))
  return t.format('plugins.soak.waiting', { hours })
}

export function Plugins({ summary, host, active }: { summary: Summary; host: Host; active: boolean }) {
  const [data, setData] = useState<Marketplace>()
  const [filters, setFilters] = useState(readMarketFilters)
  const { tab, search, kind: kindFilter, sort: marketSort } = filters
  const filterRef = useRef(filters)
  filterRef.current = filters
  const changeFilters = (patch: Partial<MarketFilters>, replace = false) => {
    window.dispatchEvent(new Event('ofm:market-before-filter'))
    const next = { ...filterRef.current, ...patch }
    const defaults: MarketFilters = { tab: 'installed', search: '', kind: 'all', sort: 'registry' }
    const url = new URL(window.location.href)
    for (const key of Object.keys(next) as (keyof MarketFilters)[]) {
      if (next[key] === defaults[key]) url.searchParams.delete(`plugins-${key}`)
      else url.searchParams.set(`plugins-${key}`, next[key])
    }
    if (url.href !== window.location.href) window.history[replace ? 'replaceState' : 'pushState'](window.history.state, '', url)
    filterRef.current = next
    setFilters(next)
  }
  const setTab = (value: Tab) => changeFilters({ tab: value })
  const setSearch = (value: string) => changeFilters({ search: value }, true)
  const setKindFilter = (value: KindFilter) => changeFilters({ kind: value })
  const setMarketSort = (value: MarketSort) => changeFilters({ sort: value })
  useEffect(() => {
    const pop = () => { const next = readMarketFilters(); filterRef.current = next; setFilters(next) }
    window.addEventListener('popstate', pop)
    return () => window.removeEventListener('popstate', pop)
  }, [])
  const [busy, setBusy] = useState('')
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [installTarget, setInstallTarget] = useState<PluginRegistryEntry>()
  const [installVersion, setInstallVersion] = useState('')
  const [installError, setInstallError] = useState('')
  const [versionTarget, setVersionTarget] = useState<PluginRecord>()
  const [history, setHistory] = useState<PluginVersion[]>()
  const [historyError, setHistoryError] = useState('')
  const [historyAttempt, setHistoryAttempt] = useState(0)
  const [versionError, setVersionError] = useState('')
  const [rollbackVersion, setRollbackVersion] = useState('')
  const mutationBusy = useRef(false)
  const loadSequence = useRef(0)
  const actionSequence = useRef(0)
  const readController = useRef<AbortController | null>(null)
  const controllers = useRef(new Set<AbortController>())
  const activeRef = useRef(active)
  const backup = useRef<Marketplace | undefined>(undefined)
  const dialogTrigger = useRef<HTMLElement | null>(null)
  const configTrigger = useRef<HTMLElement | null>(null)
  const [loading, setLoading] = useState(false)
  const [stale, setStale] = useState(data !== undefined)
  const [showLoading, setShowLoading] = useState(false)
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({})
  const [openConfig, setOpenConfig] = useState('')
  const [drafts, setDrafts] = useState<Record<string, Record<string, unknown>>>({})
  const [secretDrafts, setSecretDrafts] = useState<Record<string, string>>({})
  const [developerPath, setDeveloperPath] = useState('')
  const [developerAck, setDeveloperAck] = useState(false)
  const [updateProgress, setUpdateProgress] = useState<{ done: number; total: number } | null>(null)
  const request: MarketRequest = async <T,>(path: string, body?: unknown, timeoutMs?: number, signal?: AbortSignal) => {
    const controller = new AbortController()
    const abort = () => controller.abort()
    signal?.addEventListener('abort', abort, { once: true })
    if (signal?.aborted || !activeRef.current) controller.abort()
    controllers.current.add(controller)
    try {
      if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError')
      const value = await host.request<T>(path, body, timeoutMs, controller.signal)
      if (controller.signal.aborted) throw new DOMException('Aborted', 'AbortError')
      return value
    } finally { controllers.current.delete(controller); signal?.removeEventListener('abort', abort) }
  }
  useEffect(() => {
    activeRef.current = active
    return () => {
      activeRef.current = false
      ++loadSequence.current
      ++actionSequence.current
      controllers.current.forEach(controller => controller.abort())
      mutationBusy.current = false
      if (backup.current) { setData(backup.current); backup.current = undefined }
      setBusy('')
      setLoading(false)
      setUpdateProgress(null)
    }
  }, [active, host])
  useEffect(() => {
    if (!loading) { setShowLoading(false); return }
    const timer = window.setTimeout(() => setShowLoading(true), 200)
    return () => window.clearTimeout(timer)
  }, [loading])

  const openInstall = (entry: PluginRegistryEntry) => {
    if (busy !== '' || entry.pinnedVersion) return
    dialogTrigger.current = document.activeElement as HTMLElement
    setInstallTarget(entry)
    setInstallVersion(entry.version)
    setInstallError('')
  }

  const load = async (quiet = false, reconcile = false) => {
    if (!activeRef.current || mutationBusy.current && !reconcile) return false
    readController.current?.abort()
    const controller = new AbortController()
    readController.current = controller
    const sequence = ++loadSequence.current
    setLoading(true)
    setStale(true)
    try {
      const value = await request<Marketplace>('/plugins', undefined, 30_000, controller.signal)
      if (sequence !== loadSequence.current || controller.signal.aborted) return false
      setData(value)
      setStale(false)
      if (!quiet) setError('')
      return true
    } catch (reason) {
      if (sequence === loadSequence.current && !controller.signal.aborted && activeRef.current) setError(reason instanceof Error ? reason.message : t('plugins.err.load'))
      return false
    } finally {
      if (sequence === loadSequence.current) setLoading(false)
    }
  }

  useEffect(() => { if (active) void load() }, [active, host])
  // A native store installs the shipped built-ins on first boot; that is
  // minutes, not milliseconds. Keep asking while it says starting, or the page
  // would leave every native card disabled forever after one early look.
  useEffect(() => {
    if (!active || mutationBusy.current || data?.native?.starting !== true) return
    const timer = window.setTimeout(() => { void load(true) }, 3000)
    return () => window.clearTimeout(timer)
  }, [active, data?.native?.starting, data, busy])
  useEffect(() => { if (notice === '') return; const timer = window.setTimeout(() => setNotice(''), 5000); return () => window.clearTimeout(timer) }, [notice])

  const act = async (path: string, body: unknown, key: string, inlineError?: (message: string) => void): Promise<boolean> => {
    if (busy !== '' || mutationBusy.current) return false
    mutationBusy.current = true
    const sequence = ++actionSequence.current
    const id = (body as { id?: string }).id ?? ''
    ++loadSequence.current // Invalidate reads started before this mutation.
    readController.current?.abort()
    setLoading(false)
    setRowErrors(current => ({ ...current, [id]: '' }))
    setBusy(key)
    setError('')
    setNotice('')
    inlineError?.('')
    try {
      const result = await request<MarketMutation>(path, body, 120_000)
      if (sequence !== actionSequence.current) return false
      // Apply the authoritative mutation response even when the follow-up GET
      // fails. Never show an old pin/version as if the operation did not happen.
      setData(current => current && applyMarketMutation(current, result, result.record?.id ?? id, path === '/plugins/uninstall'))
      const loaded = await load(true, true)
      if (sequence !== actionSequence.current || !activeRef.current) return false
      try { await host.refresh() } catch { if (activeRef.current && sequence === actionSequence.current) setError(t('plugins.err.navRefresh')) }
      if (sequence !== actionSequence.current || !activeRef.current) return false
      if (!loaded) setError(t('plugins.err.listRefresh'))
      return true
    } catch (reason) {
      if (sequence !== actionSequence.current || !activeRef.current) return false
      const message = reason instanceof Error ? reason.message : t('plugins.err.action')
      setRowErrors(current => ({ ...current, [id]: message }))
      setError(message)
      inlineError?.(message)
      // A timeout may occur after the server committed. Reconcile without
      // closing the dialog or losing the user's selection/error.
      await load(true, true)
      return false
    } finally {
      if (sequence === actionSequence.current) { mutationBusy.current = false; setBusy('') }
    }
  }

  const managedRecord = versionTarget === undefined ? undefined : data?.installed.find(record => record.id === versionTarget.id)
  const dialogOpen = active && (versionTarget !== undefined || installTarget !== undefined)
  useEffect(() => {
    if (!dialogOpen) return
    const modal = document.querySelector<HTMLElement>('.plugin-modal')
    const trigger = dialogTrigger.current
    const overflow = document.body.style.overflow
    const padding = document.body.style.paddingRight
    const scrollbar = window.innerWidth - document.documentElement.clientWidth
    document.body.style.overflow = 'hidden'
    if (scrollbar > 0) document.body.style.paddingRight = `${scrollbar + parseFloat(getComputedStyle(document.body).paddingRight || '0')}px`
    const focusable = () => Array.from(modal?.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), textarea:not(:disabled), [tabindex="0"]') ?? []).filter(element => element.getClientRects().length)
    focusable()[0]?.focus({ preventScroll: true })
    const trap = (event: KeyboardEvent) => {
      if (event.key !== 'Tab') return
      const targets = focusable(), first = targets[0], last = targets.at(-1)
      if (!first) { event.preventDefault(); modal?.focus(); return }
      if (!modal?.contains(document.activeElement) || event.shiftKey && document.activeElement === first || !event.shiftKey && document.activeElement === last) {
        event.preventDefault(); (event.shiftKey ? last : first)?.focus()
      }
    }
    document.addEventListener('keydown', trap)
    return () => {
      document.removeEventListener('keydown', trap)
      document.body.style.overflow = overflow
      document.body.style.paddingRight = padding
      if (trigger?.isConnected) trigger.focus({ preventScroll: true })
    }
  }, [dialogOpen])
  useEffect(() => {
    if (!openConfig) return
    const trigger = configTrigger.current
    return () => { if (trigger?.isConnected) trigger.focus({ preventScroll: true }) }
  }, [openConfig])
  useEffect(() => {
    if (versionTarget === undefined && installTarget === undefined) return
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== 'Escape' || busy !== '') return
      if (installTarget !== undefined) setInstallTarget(undefined)
      else if (versionTarget !== undefined) setVersionTarget(undefined)
    }
    window.addEventListener('keydown', onKeyDown)
    return () => window.removeEventListener('keydown', onKeyDown)
  }, [versionTarget, installTarget, busy])
  useEffect(() => {
    if (versionTarget === undefined) return
    const controller = new AbortController()
    setHistory(undefined)
    setHistoryError('')
    void request<{ id: string; versions: PluginVersion[] }>(`/plugins/history?id=${encodeURIComponent(versionTarget.id)}`, undefined, 30_000, controller.signal)
      .then(result => { if (!controller.signal.aborted) setHistory(result.versions) })
      .catch(reason => { if (!controller.signal.aborted && activeRef.current) setHistoryError(reason instanceof Error ? reason.message : t('plugins.err.history')) })
    return () => controller.abort()
  }, [versionTarget?.id, historyAttempt, active])

  const openVersions = (record: PluginRecord) => {
    if (busy !== '') return
    dialogTrigger.current = document.activeElement as HTMLElement
    setVersionTarget(record)
    setRollbackVersion('')
    setVersionError('')
    setHistory(undefined)
    setHistoryError('')
  }

  const pinVersion = async (record: PluginRecord) => {
    const version = record.pinnedVersion ? null : record.version
    if (await act('/plugins/pin', { id: record.id, version }, `pin:${record.id}`, setVersionError)) {
      setNotice(version === null ? t('plugins.notice.unpinned') : t.format('plugins.notice.pinned', { version }))
      setHistoryAttempt(current => current + 1)
    }
  }

  const rollback = async (record: PluginRecord) => {
    const selected = history?.find(candidate => candidate.version === rollbackVersion && candidate.rollbackAvailable === true)
    if (!selected) return
    if (await act('/plugins/rollback', { id: record.id, version: selected.version }, `rollback:${record.id}`, setVersionError)) {
      setNotice(t.format('plugins.notice.rolledBack', { version: selected.version }))
      setRollbackVersion('')
      setHistoryAttempt(current => current + 1)
    }
  }

  const deferredSearch = useDeferredValue(search)
  const needle = deferredSearch.trim().toLowerCase()
  const matches = (record: { name?: string; id?: string; description?: string; summary?: string; author?: string; tags?: string[] }) =>
    needle === '' || [record.name, record.id, record.description, record.summary, record.author, ...(record.tags ?? [])]
      .some(value => String(value ?? '').toLowerCase().includes(needle))

  /* A native install lands in the store, not the VM lock, so the Installed tab —
     which reads that lock — would never list it. Merge the store's roster in. */
  const nativeStore = data?.native
  const nativeById = useMemo(() => new Map((nativeStore?.packages ?? []).map(row => [row.id, row])), [nativeStore])
  const vmInstalled = useMemo(() => (data?.installed ?? []).filter(record => record.builtin !== true), [data?.installed])
  const registryRows = useMemo(() => (data?.registry?.plugins ?? []).map(entry => mergeNativeRegistryEntry(entry, nativeById.get(entry.id))), [data?.registry, nativeById])
  const registryById = useMemo(() => new Map(registryRows.map(entry => [entry.id, entry])), [registryRows])
  const vmIds = useMemo(() => new Set(vmInstalled.map(record => record.id)), [vmInstalled])
  const nativeInstalledRows = useMemo<PluginRecord[]>(() => (nativeStore?.packages ?? [])
    .filter(row => !vmIds.has(row.id))
    .map(row => {
      const entry = registryById.get(row.id)
      return {
        id: row.id, name: entry?.name ?? row.id, version: row.version, pinnedVersion: undefined,
        kind: entry?.kind ?? 'channel', kinds: entry?.kinds ?? [], type: entry?.type ?? entry?.kind ?? 'channel',
        description: entry?.description ?? '', author: entry?.author ?? '', license: entry?.license ?? '',
        homepage: entry?.homepage ?? '', repository: entry?.repository ?? '', icon: entry?.icon ?? '',
        permissions: entry?.permissions ?? { network: [], secrets: [], storage: false },
        config: entry?.config ?? [], hooks: entry?.hooks ?? [], enabled: row.enabled === true,
        builtin: false, essential: false, source: 'native', verified: true, installedAt: '',
        state: row.enabled === true ? 'enabled' : 'disabled', error: '', apiVersion: entry?.apiVersion ?? '3',
        requires: entry?.requires ?? [], provides: entry?.provides ?? [], selfTestAvailable: false,
        secrets: [], values: {}, pages: entry?.pages ?? [], pageCount: entry?.pages?.length ?? 0,
        fileCount: entry?.fileCount ?? 0, modelCount: entry?.models?.length, nativeOwned: true,
      }
    }), [nativeStore, vmIds, registryById])
  const installedAll = useMemo(() => [...vmInstalled, ...nativeInstalledRows], [vmInstalled, nativeInstalledRows])
  const installed = useMemo(() => installedAll.filter(matches), [installedAll, needle])
  const builtins = useMemo(() => (data?.installed ?? []).filter(record => record.builtin === true && matches(record)), [data?.installed, needle])
  const kindCounts = useMemo(() => {
    const counts: Record<KindFilter, number> = { all: registryRows.length, channel: 0, enhancement: 0, page: 0 }
    for (const entry of registryRows) {
      const kind = kindOf(entry)
      if (kind !== 'all') counts[kind] += 1
    }
    return counts
  }, [registryRows])
  const statsById = useMemo(() => new Map((data?.marketStats?.items ?? []).map(stat => [stat.itemId, stat])), [data?.marketStats])
  const registry = useMemo(() => {
    const rows = registryRows.filter(entry => matches(entry) && (kindFilter === 'all' || kindOf(entry) === kindFilter))
    if (marketSort === 'registry') return rows
    return rows.sort((left, right) => {
      // numLocale() 在中文界面给 zh-CN，与原先的 zh-Hans-CN 解析为同一拼音排序；英文界面按 en-US 排序。
      if (marketSort === 'name') return left.name.localeCompare(right.name, numLocale()) || left.id.localeCompare(right.id)
      const metric = marketSort === 'likes' ? 'likeCount' : marketSort
      const leftValue = statsById.get(left.id)?.[metric]
      const rightValue = statsById.get(right.id)?.[metric]
      const a = typeof leftValue === 'number' ? leftValue : Number.NEGATIVE_INFINITY
      const b = typeof rightValue === 'number' ? rightValue : Number.NEGATIVE_INFINITY
      return b - a || left.id.localeCompare(right.id)
    })
  }, [registryRows, needle, kindFilter, marketSort, statsById])

  const updatesById = useMemo(() => new Map((data?.updates ?? []).map(update => [update.id, update])), [data])
  const registryMeta = data?.registryMeta
  const updateCandidates = useMemo(() => installedAll
    .filter(record => record.builtin !== true && !record.pinnedVersion)
    .filter(record => {
      const entry = registryById.get(record.id)
      return entry !== undefined && !entry.pinnedVersion && entry.installed && entry.updateAvailable && entry.installable
    }), [installedAll, registryById])
  const installChoices = installTarget === undefined ? [] : [...new Map([
    { version: installTarget.version, installable: installTarget.installable, permissions: installTarget.permissions, requires: installTarget.requires, provides: installTarget.provides, minHost: installTarget.minHost, apiVersion: installTarget.apiVersion },
    ...(installTarget.versions ?? []),
  ].map(candidate => [candidate.version, candidate])).values()]
  const installSelection = installChoices.find(candidate => candidate.version === installVersion)
  const installIsNative = installTarget?.nativeArtifact !== undefined
  const nativeStoreReady = nativeStore?.available === true
  const nativeStoreStarting = installIsNative && !nativeStoreReady && nativeStore?.starting === true
  const nativeStoreBroken = installIsNative && !nativeStoreReady && !nativeStoreStarting
  const selectedInstallable = installSelection?.installable === true && !installTarget?.pinnedVersion
    && !nativeStoreStarting && !nativeStoreBroken
  const installDisclosure = installSelection ?? {}
  const sourceUrl = installTarget?.sourceUrl && presentationUrl(installTarget.sourceUrl)
  const homepage = installTarget?.homepage && presentationUrl(installTarget.homepage)
  const repository = installTarget?.repository && presentationUrl(installTarget.repository)

  const openPluginPage = (record: PluginRecord, page: PluginRecord['pages'][number]) => {
    host.navigate(`plugin:${record.id}:${page.id}`)
  }

  const saveConfig = async (record: PluginRecord) => {
    const values = drafts[record.id] ?? defaultsOf(record)
    if (await act('/plugins/config', { id: record.id, values }, `config:${record.id}`)) {
      setOpenConfig('')
      setNotice(t('plugins.notice.configSaved'))
    }
  }

  const saveSecret = async (record: PluginRecord, key: string) => {
    const value = secretDrafts[`${record.id}:${key}`] ?? ''
    if (await act('/plugins/secret', { id: record.id, key, value }, `secret:${record.id}:${key}`)) {
      setSecretDrafts(current => ({ ...current, [`${record.id}:${key}`]: '' }))
      setNotice(t('plugins.notice.secretSaved'))
    }
  }

  const selfTest = async (record: PluginRecord) => {
    if (busy !== '' || mutationBusy.current) return
    mutationBusy.current = true
    const sequence = ++actionSequence.current
    setBusy(`self:${record.id}`)
    try {
      const result = await request<{ ok: boolean; message: string }>('/plugins/self-test', { id: record.id }, 60_000)
      if (sequence !== actionSequence.current) return
      setNotice(result.ok
        ? result.message ? t.format('plugins.notice.selfTestPassedWith', { message: result.message }) : t('plugins.notice.selfTestPassed')
        : t.format('plugins.notice.selfTestFailed', { message: result.message }))
    } catch (reason) {
      if (sequence === actionSequence.current && activeRef.current) setError(reason instanceof Error ? reason.message : t('plugins.err.selfTest'))
    } finally {
      if (sequence === actionSequence.current) { mutationBusy.current = false; setBusy('') }
    }
  }

  const toggleLike = async (itemId: string, liked: boolean) => {
    if (busy !== '' || mutationBusy.current) return
    const snapshot = data?.marketStats
    const previous = snapshot?.items.find(stat => stat.itemId === itemId)
    if (!snapshot || !previous) return
    mutationBusy.current = true
    const sequence = ++actionSequence.current
    backup.current = data
    ++loadSequence.current
    readController.current?.abort()
    setLoading(false)
    setBusy(`like:${itemId}`)
    setError('')
    setRowErrors(current => ({ ...current, [itemId]: '' }))
    setData(current => current === undefined ? current : { ...current, marketStats: { ...snapshot, items: snapshot.items.map(stat => stat.itemId !== itemId ? stat : {
      ...previous, liked: !liked, likeCount: previous.likeCount === null ? null : Math.max(0, previous.likeCount + (liked ? -1 : 1)),
    }) } })
    try {
      const result = await request<PluginMarketStat>(`/plugins/market-stats/${liked ? 'unlike' : 'like'}`, {
        id: itemId,
        idempotencyKey: `market-${crypto.randomUUID()}`,
      })
      if (sequence !== actionSequence.current) return
      if (!result.known) throw new Error(t.format('plugins.err.statsUnavailable', { reason: result.reason ?? t('plugins.err.statsUnknownReason') }))
      setData(current => current === undefined ? current : {
        ...current,
        marketStats: withMarketStat(current.marketStats, result),
      })
    } catch (reason) {
      if (sequence !== actionSequence.current || !activeRef.current) return
      setData(current => current === undefined ? current : { ...current, marketStats: snapshot })
      const message = reason instanceof Error ? reason.message : t('plugins.err.like')
      setRowErrors(current => ({ ...current, [itemId]: message }))
      setError(message)
    } finally {
      if (sequence === actionSequence.current) { backup.current = undefined; mutationBusy.current = false; setBusy('') }
    }
  }

  const installLocal = async () => {
    if (developerPath.trim() === '' || !developerAck) return
    if (await act('/plugins/install-local', { path: developerPath.trim(), acknowledgeUnsigned: true }, 'install-local')) {
      setDeveloperPath('')
      setDeveloperAck(false)
    }
  }

  const toggleDeveloper = async () => {
    if (data === undefined || busy !== '') return
    await act('/settings', { developerPlugins: data.settings.developerPlugins !== true }, 'developer')
  }

  const toggleAutoUpdate = async () => {
    if (data === undefined || busy !== '') return
    await act('/settings', { autoUpdateExtensions: data.settings.autoUpdateExtensions !== true }, 'autoupdate')
  }

  const refreshRegistry = async () => {
    if (await act('/plugins/registry/refresh', {}, 'refresh')) setNotice(t('plugins.notice.registryRefreshed'))
  }

  /** 迁移助手：导出已安装清单（id、版本、启停、配置；密钥永不导出）。 */
  const exportShelf = () => {
    if (installedAll.length === 0) { setNotice(t('plugins.notice.nothingToExport')); return }
    const shelf = {
      version: 1,
      exportedAt: new Date().toISOString(),
      host: summary?.version ?? '',
      plugins: installedAll.map(record => ({
        id: record.id,
        version: record.version,
        enabled: record.enabled === true,
        config: record.nativeOwned ? undefined : record.values ?? {},
      })),
    }
    const blob = new Blob([JSON.stringify(shelf, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `ofm-plugins-${new Date().toISOString().slice(0, 10)}.json`
    link.click()
    URL.revokeObjectURL(url)
    setNotice(t('plugins.notice.exported'))
  }

  /** 迁移助手：按清单逐个从签名市场重装并恢复配置；一个失败不拖累其余。 */
  const importShelf = async (file: File) => {
    if (busy !== '' || mutationBusy.current) return
    mutationBusy.current = true
    const sequence = ++actionSequence.current
    let shelf: { plugins?: { id?: unknown; enabled?: unknown; config?: unknown }[] }
    try { shelf = JSON.parse(await file.text()) } catch {
      if (sequence === actionSequence.current && activeRef.current) { mutationBusy.current = false; setError(t('plugins.err.importJson')) }
      return
    }
    if (sequence !== actionSequence.current || !activeRef.current) return
    const entries = Array.isArray(shelf?.plugins)
      ? shelf.plugins.filter(row => row !== null && typeof row === 'object' && typeof row.id === 'string')
      : []
    if (entries.length === 0) { mutationBusy.current = false; setError(t('plugins.err.importEmpty')); return }
    ++loadSequence.current
    readController.current?.abort()
    setLoading(false)
    setBusy('import')
    setError('')
    let restored = 0
    let failed = 0
    try {
      for (const entry of entries) {
        if (sequence !== actionSequence.current || !activeRef.current) return
        try {
          const result = await request<MarketMutation>('/plugins/install', { id: entry.id }, 120_000)
          if (!result.nativeInstall && entry.config !== null && typeof entry.config === 'object' && !Array.isArray(entry.config)) {
            await request('/plugins/config', { id: entry.id, values: entry.config }, 30_000)
          }
          if (typeof entry.enabled === 'boolean' && result.record?.enabled !== entry.enabled) {
            await request('/plugins/toggle', { id: entry.id, enabled: entry.enabled }, 60_000)
          }
          restored += 1
        } catch {
          failed += 1
        }
      }
      await load(true, true)
      if (sequence !== actionSequence.current || !activeRef.current) return
      await host.refresh()
      if (sequence !== actionSequence.current || !activeRef.current) return
      setNotice(failed > 0 ? t.format('plugins.notice.restoredPartial', { n: restored, failed }) : t.format('plugins.notice.restored', { n: restored }))
    } catch (reason) {
      if (sequence === actionSequence.current && activeRef.current) setError(reason instanceof Error ? reason.message : t('plugins.err.navRefresh'))
    } finally {
      if (sequence === actionSequence.current) { mutationBusy.current = false; setBusy('') }
    }
  }

  /** 全部更新：逐个装，一个被拒绝不拖累其余 —— 与 DSH 控制台同一契约。 */
  const updateAll = async () => {
    if (busy !== '' || mutationBusy.current || updateCandidates.length === 0) return
    mutationBusy.current = true
    const sequence = ++actionSequence.current
    ++loadSequence.current
    readController.current?.abort()
    setLoading(false)
    setBusy('update-all')
    setError('')
    setNotice('')
    setUpdateProgress({ done: 0, total: updateCandidates.length })
    const failed: string[] = []
    try {
      let done = 0
      for (const record of updateCandidates) {
        if (sequence !== actionSequence.current || !activeRef.current) return
        try {
          const result = await request<MarketMutation>('/plugins/install', { id: record.id }, 120_000)
          if (sequence !== actionSequence.current || !activeRef.current) return
          setData(current => current && applyMarketMutation(current, result, record.id, false))
        } catch (reason) {
          failed.push(t.format('plugins.err.updateItem', { name: record.name, reason: reason instanceof Error ? reason.message : t('plugins.err.update') }))
        }
        if (sequence !== actionSequence.current || !activeRef.current) return
        done += 1
        setUpdateProgress({ done, total: updateCandidates.length })
      }
      await load(true, true)
      if (sequence !== actionSequence.current || !activeRef.current) return
      try { await host.refresh() } catch { if (sequence === actionSequence.current && activeRef.current) setError(t('plugins.err.updateNavRefresh')) }
      if (sequence !== actionSequence.current || !activeRef.current) return
      setNotice(failed.length > 0
        ? t.format('plugins.notice.updatedPartial', { n: updateCandidates.length - failed.length, failed: failed.length })
        : t.format('plugins.notice.updated', { n: updateCandidates.length - failed.length }))
      if (failed.length > 0) setError(failed.join(t('plugins.err.updateSeparator')))
    } catch (reason) {
      if (sequence === actionSequence.current && activeRef.current) setError(reason instanceof Error ? reason.message : t('plugins.err.update'))
    } finally {
      if (sequence === actionSequence.current) { mutationBusy.current = false; setBusy(''); setUpdateProgress(null) }
    }
  }

  const renderConfig = (record: PluginRecord) => {
    const values = drafts[record.id] ?? defaultsOf(record)
    const set = (key: string, value: unknown) => setDrafts(current => ({ ...current, [record.id]: { ...values, [key]: value } }))
    return <div className="plugin-config">
      {record.config.length === 0 && <p className="plugin-muted">{t('plugins.config.empty')}</p>}
      {record.config.map(field => <label className="plugin-field" key={field.key}>
        <span>{field.label}{field.description ? <small>{field.description}</small> : null}</span>
        {field.type === 'toggle'
          ? <input type="checkbox" checked={values[field.key] === true} onChange={event => set(field.key, event.target.checked)} />
          : field.type === 'select'
            ? <select value={String(values[field.key] ?? '')} onChange={event => set(field.key, event.target.value)}>
              {(field.options ?? []).map(option => <option value={option} key={option}>{option}</option>)}
            </select>
            : <input type={field.type === 'number' ? 'number' : field.type === 'password' ? 'password' : 'text'}
              value={String(values[field.key] ?? '')} onChange={event => set(field.key, field.type === 'number' ? Number(event.target.value) : event.target.value)} />}
      </label>)}
      <div className="plugin-actions"><Button onClick={() => { void saveConfig(record) }} disabled={busy !== ''}>{busy === `config:${record.id}` ? t('plugins.saving') : t('plugins.config.save')}</Button>
        <Button variant="ghost" onClick={() => setOpenConfig('')}>{t('plugins.config.collapse')}</Button></div>
    </div>
  }

  const renderSecrets = (record: PluginRecord) => record.secrets.length === 0 ? null : <div className="plugin-secrets">
    {record.secrets.map(secret => <label className="plugin-field" key={secret.key}>
      <span>{secret.key}<small>{secret.hasValue ? t.format('plugins.secret.saved', { hint: secret.hint }) : t('plugins.secret.unset')}</small></span>
      <div className="plugin-secret-row">
        <input type="password" autoComplete="off" placeholder={secret.hasValue ? t('plugins.secret.replace') : t('plugins.secret.enter')}
          value={secretDrafts[`${record.id}:${secret.key}`] ?? ''}
          onChange={event => setSecretDrafts(current => ({ ...current, [`${record.id}:${secret.key}`]: event.target.value }))} />
        <Button onClick={() => { void saveSecret(record, secret.key) }} disabled={busy !== ''}>{t('action.save')}</Button>
      </div>
    </label>)}
  </div>

  const renderInstalledCard = (record: PluginRecord, index: number) => {
    const update = registryById.get(record.id)
    const marketStat = statsById.get(record.id)
    const pages = record.pages ?? []
    const kind = kindOf(record)
    return <article className={`plugin-card kind-${kind}`} key={record.id} data-plugin-id={record.id} tabIndex={0} style={{ '--i': String(index) } as CSSProperties}>
      {update?.cover !== undefined && <PluginCover id={record.id} kind={kind} />}
      <header>
        <span className="plugin-icon"><Puzzle size={18} /></span>
        <div className="plugin-title"><strong>{record.name}</strong>
          <span className="plugin-sub">{record.id} · v{record.version} · {kindLabel(record)}</span>
        </div>
        <span className={`plugin-state ${record.state}`}>{record.builtin ? t('plugins.builtin') : stateLabel(record.state)}</span>
      </header>
      {record.description && <p className="plugin-description">{record.description}</p>}
      <div className="plugin-meta">
        <span>{permissionsText(record)}</span>
        <span className="plugin-provenance">{t.format('plugins.provenance', { source: sourceLabel(record.source, record.builtin) })}</span>
        <span className={record.verified === false ? 'plugin-provenance warning' : 'plugin-provenance'}>{verificationLabel(record.verified)}</span>
        {(record.requires ?? []).length > 0 && <span>{t.format('plugins.meta.requires', { n: record.requires.length })}</span>}
        {(record.provides ?? []).length > 0 && <span>{t.format('plugins.meta.provides', { n: record.provides.length })}</span>}
        {record.modelCount !== undefined && <span>{t.format('plugins.meta.models', { n: record.modelCount })}</span>}
        {record.pageCount > 0 && <span>{t.format('plugins.meta.pages', { n: record.pageCount })}</span>}
        {record.source === 'local' && <span className="plugin-badge warning">{t('plugins.badge.developer')}</span>}
        {record.verified === false && <span className="plugin-badge warning">{t('plugins.badge.unverified')}</span>}
        {record.pinnedVersion && <span className="plugin-badge warning"><Lock size={12} />{t.format('plugins.pinnedVersion', { version: record.pinnedVersion })}</span>}
      </div>
      {renderMarketStats(record.id, marketStat)}
      {record.error && <p className="plugin-error"><AlertCircle size={14} />{record.error}</p>}
      {rowErrors[record.id] && <p className="plugin-error" role="alert">{rowErrors[record.id]}</p>}
      <div className="plugin-actions">
        {pages.map(page => <Button key={page.id} onClick={() => openPluginPage(record, page)}><ExternalLink size={14} />{t.format('plugins.action.openPage', { title: page.title })}</Button>)}
        {!record.builtin && <Button variant={record.enabled ? 'ghost' : 'default'} onClick={() => { void act('/plugins/toggle', { id: record.id, enabled: !record.enabled }, `toggle:${record.id}`) }} disabled={busy !== ''} busy={busy === `toggle:${record.id}`}>
          {record.enabled ? t('plugins.action.disable') : t('plugins.action.enable')}
        </Button>}
        {record.nativeOwned !== true && record.config.length > 0 && <Button variant="ghost" onClick={event => { configTrigger.current = event.currentTarget; setOpenConfig(openConfig === record.id ? '' : record.id) }}>{openConfig === record.id ? t('plugins.action.hideConfig') : t('plugins.action.configure')}</Button>}
        {record.nativeOwned !== true && record.selfTestAvailable && <Button variant="ghost" onClick={() => { void selfTest(record) }} disabled={busy !== ''}>{busy === `self:${record.id}` ? t('plugins.action.selfTesting') : t('plugins.action.selfTest')}</Button>}
        {record.nativeOwned !== true && !record.builtin && <Button variant="ghost" onClick={() => openVersions(record)} disabled={busy !== ''}>{t('plugins.action.versions')}</Button>}
        {record.nativeOwned !== true && !record.builtin && <Button variant="ghost" onClick={() => void pinVersion(record)} disabled={busy !== ''}>{busy === `pin:${record.id}` ? t('plugins.saving') : record.pinnedVersion ? t('plugins.action.unpin') : t('plugins.action.pin')}</Button>}
        {!record.pinnedVersion && update?.updateAvailable && update.installable && <Button onClick={() => openInstall(update)} disabled={busy !== ''}>{t.format('plugins.action.updateTo', { version: update.version })}</Button>}
        {record.pinnedVersion ? <p className="plugin-soak">{t('plugins.pinnedHint')}</p>
          : update?.updateAvailable && <p className="plugin-soak">{(update.changelog ?? [])[0] ?? ''}{(update.changelog ?? []).length > 0 ? ' · ' : ''}{soakHint(updatesById.get(record.id))}</p>}
        {record.nativeOwned === true && <p className="plugin-soak">{t('plugins.nativeManaged')}</p>}
        {!record.builtin && <Button variant="ghost" className="danger" onClick={() => { if (window.confirm(record.nativeOwned === true ? t.format('plugins.confirm.uninstallNative', { name: record.name }) : t.format('plugins.confirm.uninstall', { name: record.name }))) void act('/plugins/uninstall', { id: record.id }, `uninstall:${record.id}`) }} disabled={busy !== ''} busy={busy === `uninstall:${record.id}`}>
          {busy !== `uninstall:${record.id}` && <Trash2 size={14} />}{t('plugins.action.uninstall')}
        </Button>}
      </div>
      {openConfig === record.id && renderConfig(record)}
      {renderSecrets(record)}
    </article>
  }

  const renderRegistryCard = (entry: PluginRegistryEntry, index: number) => {
    const kind = kindOf(entry)
    const marketStat = statsById.get(entry.id)
    /* A native card may only offer the install once the store that owns it is
       mounted. "Not ready" is not "not installed": an uninstalled native row is
       absent from the roster by design. */
    const nativeRow = entry.nativeArtifact !== undefined
    const storeStarting = nativeRow && !nativeStoreReady && nativeStore?.starting === true
    const storeBroken = nativeRow && !nativeStoreReady && !storeStarting
    const blocked = entry.installable === false || storeStarting || storeBroken
    const blockedLabel = storeStarting ? t('plugins.native.startingLabel') : storeBroken ? t('plugins.native.brokenLabel') : t('plugins.incompatibleLabel')
    const blockedHint = storeStarting
      ? t('plugins.native.startingHint')
      : storeBroken
        ? t.format('plugins.native.brokenHint', { error: nativeStore?.error ?? 'NATIVE_STATUS_UNAVAILABLE' })
        : t('plugins.incompatibleHint')
    return <article className={`plugin-card kind-${kind}`} key={entry.id} data-plugin-id={entry.id} tabIndex={0} style={{ '--i': String(index) } as CSSProperties}>
      {entry.cover !== undefined && <PluginCover id={entry.id} kind={kind} />}
      <header>
        <span className="plugin-icon"><Puzzle size={18} /></span>
        <div className="plugin-title"><strong>{entry.name}</strong>
          <span className="plugin-sub">{entry.id} · v{entry.version} · {kindLabel(entry)}</span>
        </div>
        {entry.installed && <span className="plugin-state ready">{entry.updateAvailable ? t('plugins.status.updatable') : t('plugins.status.installed')}</span>}
      </header>
      {entry.summary && <p className="plugin-description">{entry.summary}</p>}
      <div className="plugin-meta">
        <span>{permissionsText(entry)}</span>
        <span className="plugin-provenance">{t.format('plugins.provenance', { source: sourceLabel(entry.source) })}</span>
        <span className={entry.verified === false ? 'plugin-provenance warning' : 'plugin-provenance'}>{verificationLabel(entry.verified)}</span>
        {(entry.requires ?? []).length > 0 && <span>{t.format('plugins.meta.requires', { n: entry.requires.length })}</span>}
        {(entry.provides ?? []).length > 0 && <span>{t.format('plugins.meta.provides', { n: entry.provides.length })}</span>}
        {entry.pages.length > 0 && <span>{t.format('plugins.meta.pages', { n: entry.pages.length })}</span>}
        {entry.author && <button type="button" className="plugin-meta-btn" title={t.format('plugins.authorTitle', { author: entry.author })} onClick={() => { setTab('discover'); setSearch(entry.author ?? '') }}>{entry.author}</button>}
        {(entry.tags ?? []).slice(0, 3).map(tag => <button type="button" className="plugin-tag" key={tag} onClick={() => { setTab('discover'); setSearch(tag) }}>{tag}</button>)}
      </div>
      {renderMarketStats(entry.id, marketStat)}
      {rowErrors[entry.id] && <p className="plugin-error" role="alert">{rowErrors[entry.id]}</p>}
      <div className="plugin-actions">
        {!entry.installed && <Button onClick={() => openInstall(entry)} disabled={blocked || busy !== ''} title={blocked ? blockedHint : undefined}>{blocked ? blockedLabel : <><Download size={14} />{t('plugins.action.install')}</>}</Button>}
        {entry.installed && !entry.pinnedVersion && entry.updateAvailable && <Button onClick={() => openInstall(entry)} disabled={blocked || busy !== ''} title={blocked ? blockedHint : undefined}>{t.format('plugins.action.updateTo', { version: entry.version })}</Button>}
        {entry.installed && entry.pinnedVersion ? <span className="plugin-muted"><Lock size={14} />{t.format('plugins.pinnedPaused', { version: entry.pinnedVersion })}</span>
          : entry.installed && !entry.updateAvailable && <span className="plugin-muted"><Check size={14} />{t('plugins.upToDate')}</span>}
        {entry.installed && !nativeRow && <Button variant="ghost" onClick={() => { const record = installedAll.find(item => item.id === entry.id); if (record) openVersions(record) }} disabled={busy !== ''}>{t('plugins.action.versions')}</Button>}
      </div>
    </article>
  }

  const renderMarketStats = (itemId: string, stat: PluginMarketStat | undefined) => {
    const freshness = marketFreshness(data?.marketStats, stat)
    const unknown = t('action.unknown')
    return <div className="plugin-market-stats" data-known={stat?.known === true ? 'true' : 'false'}>
    {stat?.known === true
      ? <span className="plugin-market-counts">{t.format('plugins.stats.counts', {
        likes: stat.likeCount?.toLocaleString() ?? unknown,
        downloads: stat.downloads?.toLocaleString() ?? unknown,
        weekDownloads: stat.weekDownloads?.toLocaleString() ?? unknown,
        weekUses: stat.weekUses?.toLocaleString() ?? unknown,
        recommended: stat.recommendedAt ? new Date(stat.recommendedAt).toLocaleDateString() : unknown,
        updated: stat.updatedAt ? new Date(stat.updatedAt).toLocaleDateString() : unknown,
        magpie: stat.externalMagpieUsers?.toLocaleString() ?? unknown,
        freshness: freshness === 'stale' ? t('plugins.stats.cached') : freshness === 'fresh' ? t('plugins.stats.live') : t('plugins.fresh.unknown'),
      })}{stat.sampledAt ? t.format('plugins.stats.sampledAt', { at: new Date(stat.sampledAt).toLocaleString() }) : ''}</span>
      : <span className="plugin-market-counts unknown">{stat?.reason ? t.format('plugins.stats.unknownWith', { reason: stat.reason }) : t('plugins.stats.unknown')}</span>}
    <Button variant="ghost" className="plugin-like" onClick={() => { if (stat?.known === true && typeof stat.liked === 'boolean') void toggleLike(itemId, stat.liked) }} disabled={busy !== '' || stat?.known !== true || typeof stat.liked !== 'boolean'}>
      {stat?.liked === true ? t('plugins.stats.unlike') : t('plugins.stats.like')}{stat?.known === true && stat.likeCount !== null ? ` · ${stat.likeCount.toLocaleString()}` : ''}
    </Button>
  </div>
  }

  const renderBuiltinCard = (record: PluginRecord, index: number) => <article className="plugin-card builtin" key={record.id} data-plugin-id={record.id} tabIndex={0} style={{ '--i': String(index) } as CSSProperties}>
    <header>
      <span className="plugin-icon"><Boxes size={18} /></span>
      <div className="plugin-title"><strong>{record.name}</strong><span className="plugin-sub">{record.id} · {kindLabel(record)}</span></div>
      <span className="plugin-state ready">{t('plugins.builtin')}</span>
    </header>
    {record.description && <p className="plugin-description">{record.description}</p>}
    <div className="plugin-meta">
      <span className="plugin-provenance">{t.format('plugins.provenance', { source: sourceLabel(record.source, true) })}</span>
      {record.modelCount !== undefined && record.modelCount > 0 && <span>{t.format('plugins.meta.contributions', { n: record.modelCount })}</span>}
      <span>{record.provides?.join(' · ') || t('plugins.meta.core')}</span>
    </div>
  </article>

  const skeleton = (count = 6) => <div className="plugin-grid" aria-hidden="true">
    {Array.from({ length: count }, (_, index) => <div className="plugin-skel" key={index} style={{ '--i': String(index) } as CSSProperties}>
      <i style={{ width: '44%' }} /><i style={{ width: '72%' }} /><i style={{ width: '88%' }} /><i style={{ width: '56%' }} />
    </div>)}
  </div>

  const clearFilters = () => changeFilters({ search: '', kind: 'all' })
  const filtersActive = needle !== '' || kindFilter !== 'all'
  const statsConnection = marketConnection(data?.marketStats)
  const gridContext = `${tab}:${needle}:${kindFilter}:${marketSort}`
  const empty = (message: string) => <div className="plugin-empty"><p>{filtersActive ? t('plugins.empty.noMatch') : message}</p>
    {filtersActive && <div className="plugin-actions"><Button variant="ghost" onClick={clearFilters}>{t('action.clearFilters')}</Button>
      {kindFilter !== 'all' && <Button variant="ghost" onClick={() => setKindFilter('all')}>{t('plugins.filter.all')}</Button>}
      {needle !== '' && <Button variant="ghost" onClick={() => setSearch('')}>{t('action.clearSearch')}</Button>}</div>}
    {filtersActive && <small>{t('cb.noMatchHint')}</small>}
    {!filtersActive && tab === 'installed' && <Button variant="ghost" onClick={() => setTab('discover')}>{t('plugins.tab.discover')}</Button>}
  </div>
  const cards = useMemo(() => data === undefined ? null : tab === 'installed'
    ? <PluginGrid items={installed} render={renderInstalledCard} active={active} context={gridContext} pinned={[openConfig, installTarget?.id ?? '', versionTarget?.id ?? '']} empty={empty(t('plugins.empty.installed'))} />
    : tab === 'discover'
      ? <PluginGrid items={registry} render={renderRegistryCard} active={active} context={gridContext} pinned={[installTarget?.id ?? '', versionTarget?.id ?? '']} empty={empty(t('plugins.empty.registry'))} />
      : <PluginGrid items={builtins} render={renderBuiltinCard} active={active} context={gridContext} pinned={[]} empty={empty(t('plugins.empty.builtin'))} />,
  [data, tab, active, gridContext, installed, registry, builtins, openConfig, installTarget?.id, versionTarget?.id, busy, rowErrors, drafts, secretDrafts, host])

  return <section className="plugins-page" data-testid="plugins-page" aria-busy={loading}>
    <header className="plugins-header">
      <div><h1>{t('plugins.heading')}</h1>
        <p>{t('plugins.intro')}</p></div>
      <div className="plugin-actions">
        <Button variant="ghost" onClick={() => void load()} disabled={busy !== '' || loading}><RefreshCw className={showLoading ? 'spin' : undefined} size={14} />{t('action.refresh')}</Button>
        <Button variant="ghost" onClick={() => void refreshRegistry()} disabled={busy !== ''}>{busy === 'refresh' ? <Loader2 className="spin" size={14} /> : <RefreshCw size={14} />}{t('plugins.refreshRegistry')}</Button>
        <label className="plugin-import" title={t('plugins.importTitle')}>
          <input type="file" accept="application/json,.json" disabled={busy !== ''}
            onChange={event => { const file = event.target.files?.[0]; if (file !== undefined) void importShelf(file); event.target.value = '' }} />
          <Upload size={14} />{t('plugins.import')}
        </label>
        <Button variant="ghost" onClick={exportShelf} disabled={busy !== ''} title={t('plugins.exportTitle')}><Download size={14} />{t('plugins.export')}</Button>
        <Button onClick={() => void updateAll()} disabled={busy !== '' || updateProgress !== null || updateCandidates.length === 0} title={updateCandidates.length === 0 ? t('plugins.updateAllNone') : undefined}>
          {updateProgress !== null ? t.format('plugins.updateAllProgress', { done: updateProgress.done, total: updateProgress.total }) : updateCandidates.length > 0 ? t.format('plugins.updateAllCount', { n: updateCandidates.length }) : t('plugins.updateAll')}
        </Button>
      </div>
      <div className="plugins-subrow">
        <label className="plugin-switch" title={t('plugins.autoUpdateTitle')}>
          <input type="checkbox" checked={data?.settings.autoUpdateExtensions === true} onChange={() => void toggleAutoUpdate()} disabled={busy !== ''} /><span>{t('plugins.autoUpdate')}</span>
        </label>
        {registryMeta?.source ? <span className="plugin-source" title={t.format('plugins.index.title', { source: registryMeta.source, generatedAt: registryMeta.generatedAt || '—' })}>
          {t.format('plugins.index.source', { source: registryMeta.source === 'bundled' ? t('plugins.index.bundled') : (() => { try { return new URL(registryMeta.source).hostname } catch { return registryMeta.source } })() })}
          <small>{freshnessLabel(registryMeta.fetchedAt)}</small>
        </span> : <span className="plugin-source stale">{t('plugins.index.unknown')}</span>}
      </div>
    </header>

    {data && error && <div className="notice error-notice" role="alert"><AlertCircle size={16} /><span>{error}</span></div>}
    {notice && <div className="notice" role="status">{notice}<button className="text-button" onClick={() => setNotice('')}>{t('action.close')}</button></div>}
    {data && stale && <div className="plugin-stale" role="status" data-state="stale">{t('plugins.stats.cached')}{showLoading && <> · {t('action.refresh')}</>}</div>}
    {data?.registryError && <div className="notice" role="status"><ShieldAlert size={16} /><span>{t.format('plugins.registryUnavailable', { error: data.registryError })}</span></div>}
    {data?.native?.starting === true && <div className="notice" role="status"><Loader2 className="spin" size={16} /><span>{t('plugins.native.startingNotice')}</span></div>}
    {data?.native?.available === false && data?.native?.starting !== true && data?.native?.error
      && <div className="notice error-notice" role="status"><AlertCircle size={16} /><span>{t.format('plugins.native.brokenNotice', { error: data.native.error })}</span></div>}

    {data && <div className="plugin-market-connection" role="status" data-state={statsConnection.state}><strong>{statsConnection.title}</strong><span>{statsConnection.detail}</span></div>}

    <div className="plugins-toolbar" data-search-pending={search !== deferredSearch || undefined}>
      <div className="plugin-tabs" role="tablist">
        {([['installed', t.format('plugins.tab.installed', { n: installed.length })], ['discover', t('plugins.tab.discover')], ['builtin', t.format('plugins.tab.builtin', { n: builtins.length })]] as [Tab, string][]).map(([id, label]) =>
          <button key={id} role="tab" aria-selected={tab === id} className={tab === id ? 'selected' : ''} onClick={() => setTab(id)}>{label}</button>)}
      </div>
      <label className="plugin-search"><Search size={15} /><input type="search" aria-label={t('plugins.search')} placeholder={t('plugins.search')} value={search} onChange={event => setSearch(event.target.value)} /></label>
    </div>

    {tab === 'discover' && <div className="plugin-kindbar" role="group" aria-label={t('plugins.filter.aria')}>
      {([['all', t('plugins.filter.all')], ['channel', t('plugins.filter.channel')], ['enhancement', t('plugins.filter.enhancement')], ['page', t('plugins.filter.page')]] as [KindFilter, string][]).map(([id, label]) =>
        <button key={id} type="button" aria-pressed={kindFilter === id} className={kindFilter === id ? 'selected' : ''}
          onClick={() => setKindFilter(id)}>{label}<span className="plugin-kindcount">{kindCounts[id]}</span></button>)}
      {filtersActive && <button type="button" className="plugin-clear" onClick={clearFilters}><X size={13} />{t('action.clearFilters')}</button>}
      <label className="plugin-market-sort">{t('plugins.sort.label')}
        <select value={marketSort} onChange={event => setMarketSort(event.target.value as MarketSort)} aria-label={t('plugins.sort.aria')}>
          <option value="registry">{t('plugins.sort.registry')}</option>
          <option value="name">{t('plugins.sort.name')}</option>
          <option value="likes">{t('plugins.sort.likes')}</option>
          <option value="downloads">{t('plugins.sort.downloads')}</option>
          <option value="weekDownloads">{t('plugins.sort.weekDownloads')}</option>
          <option value="weekUses">{t('plugins.sort.weekUses')}</option>
        </select>
      </label>
      <span className="plugin-result-count" role="status">{registry.length.toLocaleString(numLocale())} / {registryRows.length.toLocaleString(numLocale())}</span>
    </div>}

    {data === undefined ? <>
        {error && <div className="plugin-load-error" role="alert"><AlertCircle size={16} /><span>{error}</span><Button variant="ghost" onClick={() => void load()} disabled={busy !== ''}><RefreshCw size={14} />{t('action.retry')}</Button></div>}
        {showLoading && skeleton()}
      </>
      : cards}

    <section className="plugin-developer">
      <header><div><h2>{t('plugins.dev.title')}</h2><p>{t('plugins.dev.intro')}</p></div>
        <label className="plugin-switch"><input type="checkbox" checked={data?.settings.developerPlugins === true} onChange={() => void toggleDeveloper()} disabled={busy !== ''} /><span>{t('plugins.dev.allow')}</span></label>
      </header>
      {data?.settings.developerPlugins === true && <div className="plugin-developer-form">
        <label className="plugin-field"><span>{t('plugins.dev.dir')}<small>{t('plugins.dev.dirHint')}</small></span>
          <input type="text" placeholder="D:\\plugins\\my-plugin" value={developerPath} onChange={event => setDeveloperPath(event.target.value)} /></label>
        <label className="plugin-check"><input type="checkbox" checked={developerAck} onChange={event => setDeveloperAck(event.target.checked)} /><span>{t('plugins.dev.ack')}</span></label>
        <Button onClick={() => void installLocal()} disabled={busy !== '' || developerPath.trim() === '' || !developerAck}><Upload size={14} />{t('plugins.dev.install')}</Button>
      </div>}
    </section>

    <section className="plugin-audit">
      <h2>{t('plugins.audit.title')}</h2>
      {data === undefined || data.audit.length === 0 ? <p className="plugin-muted">{t('plugins.audit.empty')}</p> : <ul>{data.audit.slice().reverse().slice(0, 20).map((entry, index) =>
        <li key={`${entry.at}-${index}`}><span>{new Date(entry.at).toLocaleString()}</span><strong>{label('auditAction', entry.action)}</strong><code>{entry.id}</code>{entry.version && <span>v{entry.version}</span>}{entry.enabled !== undefined && <span>{entry.enabled ? t('plugins.audit.enabled') : t('plugins.audit.disabled')}</span>}</li>)}</ul>}
    </section>

    {active && versionTarget !== undefined && createPortal(<div className="plugin-modal-backdrop" role="presentation" onClick={() => { if (busy === '') setVersionTarget(undefined) }}>
      <div className="plugin-modal" role="dialog" tabIndex={-1} aria-modal="true" aria-label={t('plugins.action.versions')} data-testid="plugin-version-dialog" aria-busy={busy !== '' || history === undefined && !historyError} onClick={event => event.stopPropagation()}>
        <header><h2>{t.format('plugins.versions.heading', { name: versionTarget.name })}</h2><button className="text-button" onClick={() => setVersionTarget(undefined)} disabled={busy !== ''} aria-label={t('plugins.versions.close')}><X size={16} /></button></header>
        {managedRecord === undefined ? <p className="plugin-error" role="alert">{t('plugins.versions.gone')}</p> : <>
          <p className="plugin-sub">{managedRecord.pinnedVersion
            ? t.format('plugins.versions.summaryPinned', { id: managedRecord.id, version: managedRecord.version, pinned: managedRecord.pinnedVersion })
            : t.format('plugins.versions.summary', { id: managedRecord.id, version: managedRecord.version })}</p>
          <div className="plugin-actions"><Button variant="ghost" onClick={() => void pinVersion(managedRecord)} disabled={busy !== ''}>{busy.startsWith('pin:') ? t('plugins.saving') : managedRecord.pinnedVersion ? t('plugins.action.unpin') : t('plugins.action.pin')}</Button></div>
          <p className="plugin-muted">{t('plugins.versions.hint')}</p>
          {versionError && <p className="plugin-error" role="alert">{versionError}</p>}
          {historyError && <div className="plugin-load-error" role="alert"><span>{historyError}</span><Button variant="ghost" onClick={() => setHistoryAttempt(value => value + 1)} disabled={busy !== ''}>{t('plugins.versions.retry')}</Button></div>}
          {history === undefined && !historyError && <p className="plugin-muted" role="status">{t('plugins.versions.loading')}</p>}
          {history !== undefined && <>
            <ul className="plugin-version-list" aria-label={t('plugins.versions.listAria')}>{history.map(candidate => <li key={candidate.version}>
              <strong>v{candidate.version}</strong>
              <span>{candidate.current ? t('plugins.versions.current') : candidate.source === 'registry' ? t('plugins.source.registry') : t('plugins.versions.local')}{candidate.pinned ? ` · ${t('plugins.versions.pinned')}` : ''}{candidate.installable === false && !candidate.current ? ` · ${t('plugins.versions.unavailable')}${candidate.minHost ? t.format('plugins.versions.needsHost', { version: candidate.minHost }) : ''}` : ''}</span>
              {candidate.publishedAt && <small>{new Date(candidate.publishedAt).toLocaleString()}</small>}
            </li>)}</ul>
            {history.some(candidate => candidate.rollbackAvailable === true) ? <>
              <label className="plugin-field"><span>{t('plugins.rollback.label')}</span><select aria-label={t('plugins.rollback.aria')} value={rollbackVersion} onChange={event => { setRollbackVersion(event.target.value); setVersionError('') }} disabled={busy !== ''}>
                <option value="">{t('plugins.rollback.choose')}</option>
                {history.filter(candidate => candidate.rollbackAvailable === true).map(candidate => <option key={candidate.version} value={candidate.version}>{candidate.version}</option>)}
              </select></label>
              {rollbackVersion && <div className="plugin-permissions"><strong>{t.format('plugins.rollback.heading', { version: rollbackVersion })}</strong><p className="plugin-muted">{t('plugins.rollback.warning')}</p>
                <ul>{[...permissionList(history.find(candidate => candidate.version === rollbackVersion) ?? {}), ...dependencyList(history.find(candidate => candidate.version === rollbackVersion) ?? {})].map(row => <li key={row}>{row}</li>)}</ul>
                <Button onClick={() => void rollback(managedRecord)} disabled={busy !== ''}>{busy.startsWith('rollback:') ? t('plugins.rollback.busy') : t('plugins.rollback.confirm')}</Button>
              </div>}
            </> : <p className="plugin-muted">{t('plugins.rollback.none')}</p>}
          </>}
        </>}
        <div className="plugin-actions"><Button variant="ghost" onClick={() => setVersionTarget(undefined)} disabled={busy !== ''}>{t('action.close')}</Button></div>
      </div>
    </div>, document.body)}

    {active && installTarget !== undefined && createPortal(<div className="plugin-modal-backdrop" role="presentation" onClick={() => { if (busy === '') setInstallTarget(undefined) }}>
      <div className="plugin-modal" role="dialog" tabIndex={-1} aria-modal="true" aria-busy={busy !== ''} aria-label={t('plugins.install.aria')} onClick={event => event.stopPropagation()}>
        <header><h2>{installTarget.installed ? t.format('plugins.install.headingUpdate', { name: installTarget.name }) : t.format('plugins.install.heading', { name: installTarget.name })}</h2><button className="text-button" onClick={() => setInstallTarget(undefined)} disabled={busy !== ''} aria-label={t('action.close')}><X size={16} /></button></header>
        <div className="plugin-modal-band">
          <span className={`plugin-kindchip kind-${kindOf(installTarget)}`}>{kindLabel(installTarget)}</span>
          {installTarget.cover !== undefined && <img className="plugin-modal-cover" src={`/api/management/plugins/cover?id=${encodeURIComponent(installTarget.id)}`} alt="" />}
        </div>
        <p className="plugin-sub">{installTarget.id} · v{installVersion} · {installTarget.author || t('plugins.install.unknownAuthor')}</p>
        {installChoices.length > 0 && <label className="plugin-field"><span>{t('plugins.install.version')}<small>{t('plugins.install.versionHint')}</small></span>
          <select aria-label={t('plugins.install.version')} value={installVersion} onChange={event => { setInstallVersion(event.target.value); setInstallError('') }} disabled={busy !== ''}>
            {installChoices.map(candidate => <option value={candidate.version} key={candidate.version} disabled={candidate.installable !== true}>{candidate.version}{candidate.version === installTarget.version ? t('plugins.install.latest') : ''}{candidate.installable !== true ? t('plugins.install.incompatibleSuffix') : ''}</option>)}
          </select>
        </label>}
        <div className="plugin-modal-facts">
          <span className={installSelection?.installable ? '' : 'plugin-provenance warning'}>{installSelection?.installable ? t('plugins.install.compatible') : t('plugins.install.incompatible')}</span>
          {installTarget.installedVersion && <span>{t.format('plugins.install.installedVersion', { version: installTarget.installedVersion })}</span>}
          {installTarget.pinnedVersion && <span>{t.format('plugins.pinnedVersion', { version: installTarget.pinnedVersion })}</span>}
          {installSelection?.apiVersion && <span>{t.format('plugins.install.api', { version: installSelection.apiVersion })}</span>}
        </div>
        {installTarget.summary && <p>{installTarget.summary}</p>}
        {(installTarget.tags ?? []).length > 0 && <div className="plugin-meta">{(installTarget.tags ?? []).map(tag => <span className="plugin-tag" key={tag}>{tag}</span>)}</div>}
        <div className="plugin-modal-facts">
          {installTarget.license && <span><ShieldCheck size={13} />{installTarget.license}</span>}
          {typeof installTarget.publishedAt === 'string' && installTarget.publishedAt !== '' && <span><Eye size={13} />{t.format('plugins.install.published', { date: new Date(installTarget.publishedAt).toLocaleDateString() })}</span>}
          {(installTarget.models?.length ?? 0) > 0 && <span><Puzzle size={13} />{t.format('plugins.meta.models', { n: installTarget.models?.length })}</span>}
          {installTarget.pages.length > 0 && <span><ExternalLink size={13} />{t.format('plugins.meta.pages', { n: installTarget.pages.length })}</span>}
        </div>
        {(installTarget.models ?? []).length > 0 && <div className="plugin-models">
          {installTarget.models?.slice(0, 12).map(model => <span className="plugin-model" key={model.id} title={model.id}>{model.name ?? model.id}</span>)}
          {(installTarget.models?.length ?? 0) > 12 && <span className="plugin-muted">+{installTarget.models!.length - 12}</span>}
        </div>}
        <div className="plugin-permissions">
          <strong>{t('plugins.install.permissions')}</strong>
          {permissionList(installDisclosure).length === 0 ? <p className="plugin-muted"><ShieldCheck size={14} />{t('plugins.install.noPermissions')}</p> : <ul>{permissionList(installDisclosure).map(row => <li key={row}>{row.startsWith(NETWORK_ROW_PREFIX) ? <Network size={12} /> : row.startsWith(SECRET_ROW_PREFIX) ? <Lock size={12} /> : null}{row}</li>)}</ul>}
        </div>
        <div className="plugin-permissions">
          <strong>{t('plugins.install.dependencies')}</strong>
          {dependencyList(installDisclosure).length === 0
            ? <p className="plugin-muted">{t('plugins.install.noDependencies')}</p>
            : <ul>{dependencyList(installDisclosure).map(row => <li key={row}>{row}</li>)}</ul>}
        </div>
        {(installTarget.changelog ?? []).length > 0 && <div className="plugin-changelog">
          <strong>{t('plugins.install.changelog')}</strong>
          <ul>{installTarget.changelog?.map((row, index) => <li key={index} className={index === 0 ? 'latest' : ''}>{row}</li>)}</ul>
        </div>}
        <p className="plugin-muted">{t('plugins.install.verifyNote')}</p>
        {installIsNative && (nativeStoreReady
          ? <p className="plugin-muted">{t('plugins.install.nativeNote')}</p>
          : <p className="plugin-error" role="status">{nativeStoreStarting
            ? t('plugins.install.nativeStarting')
            : t.format('plugins.install.nativeBroken', { error: nativeStore?.error ?? 'NATIVE_STATUS_UNAVAILABLE' })}</p>)}
        {(sourceUrl || homepage || repository) && <div className="plugin-actions">
          {sourceUrl && <a className="plugin-link" href={sourceUrl} target="_blank" rel="noopener noreferrer"><ExternalLink size={13} />{t('plugins.install.viewSource')}</a>}
          {homepage && homepage !== sourceUrl && <a className="plugin-link" href={homepage} target="_blank" rel="noopener noreferrer"><ExternalLink size={13} />{t('plugins.install.homepage')}</a>}
          {repository && repository !== homepage && repository !== sourceUrl && <a className="plugin-link" href={repository} target="_blank" rel="noopener noreferrer"><ExternalLink size={13} />{t('plugins.install.repository')}</a>}
        </div>}
        <div className="plugin-actions">
          {installError && <p className="plugin-error" role="alert">{installError}</p>}
          <Button onClick={() => { void (async () => { if (await act('/plugins/install', { id: installTarget.id, version: installVersion }, `install:${installTarget.id}`, setInstallError)) setInstallTarget(undefined) })() }} disabled={busy !== '' || !selectedInstallable}>
          {busy.startsWith('install:') ? <Loader2 className="spin" size={14} /> : <Download size={14} />}{installTarget.installed ? t('plugins.install.confirmUpdate') : t('plugins.install.confirm')}
        </Button><Button variant="ghost" onClick={() => setInstallTarget(undefined)} disabled={busy !== ''}>{t('action.cancel')}</Button></div>
      </div>
    </div>, document.body)}
  </section>
}
