import { startTransition, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { defaultRangeExtractor, useVirtualizer, type Range } from '@tanstack/react-virtual'
import { Boxes, Check, CircleAlert, CircleCheck, Copy, Eye, EyeOff, LoaderCircle, LockKeyhole, LogIn, Play, RefreshCw, Search, SlidersHorizontal, Square, Star, X } from './system/icons'
import { providers } from 'ofm-provider-list'
import { Badge, Button, Input } from './components/ui'
import { ProviderCredentialLink, type ProviderCredentialSource } from './components/provider-credential-link'
import { t, numLocale, providerText } from './i18n.mjs'
import { formatNumber, formatCompact } from './format.mjs'
import { describeProbe, directoryFormats, discoveryAccessStatus, filterModels, filterProviderDirectory, providerAuthLabel, providerDirectoryState, testModelIdFor } from './models-data.mjs'
import { useManagementResource } from './management'
import { useEacStatus } from './use-eac-status'
import { visibilityCopy } from './visibility-data.mjs'
import type { Host, LocalStudioPage, Model, ModelTestResult, ServiceSettings, Summary, VisibilityLane, VisibilityPolicy } from './types'
import { isEacModels, displayModelName, githubRepoUrl, needsEacModelsAuth, EAC_STATUS_MAX_AGE_MS } from './eac-models'
import './models.css'

const availabilityNames: Record<string, string> = {
  available: t('mdl.status.available'), listed: t('mdl.status.listed'), unknown: t('mdl.status.unknown'),
  unavailable: t('mdl.status.unavailable'), throttled: t('mdl.status.throttled'), 'region-blocked': t('mdl.status.region-blocked'),
}
// An inconclusive manual probe still made a request. The roster's “not probed” label is misleading here.
const probeStateName = (state: string) => state === 'unknown' ? t('mdl.probeUnconfirmed') : availabilityNames[state] ?? t('mdl.status.unknownState')
const sourceNames: Record<string, string> = { anonymous: t('mdl.channel.anonymous'), kilo: t('mdl.channel.kilo'), eac: t('mdl.channel.eac') }
const channelName = (id: string) => {
  if (sourceNames[id]) return sourceNames[id]
  const provider = providers.find(row => row.id === id)
  return provider ? providerText(provider, 'name') : id
}
const number = (value: number) => formatNumber(value, numLocale())
const capacity = (value?: number) => value && Number.isFinite(value) && value > 0
  ? formatCompact(value, numLocale(), { maxUnit: 'K' }) : t('mdl.unknown')
const VISIBILITY_LANES: VisibilityLane[] = ['free', 'kilo', 'eac', 'aggregate', 'subscription', 'combo', 'account', 'extension']
const emptyPolicy: VisibilityPolicy = { mode: 'blocklist', hiddenLanes: [], visibleIds: [] }
const initialFilters = { search: '', channel: 'all', capability: 'all', availability: 'all', access: 'all' }
const readFilters = () => {
  const params = new URL(window.location.href).searchParams
  return {
    search: params.get('models-search') ?? '',
    channel: params.get('models-channel') || 'all',
    capability: ['vision', 'text', 'reasoning'].find(value => value === params.get('models-capability')) ?? 'all',
    availability: Object.keys(availabilityNames).find(value => value === params.get('models-availability')) ?? 'all',
    access: ['routable', 'hidden'].find(value => value === params.get('models-access')) ?? 'all',
  }
}
type Operation = 'refresh' | 'probe' | 'test'
type TestState = { model: Model; state: 'pending' | 'success' | 'error' | 'cancelled'; result?: ModelTestResult; error?: string }
type RowVisibility = { id: string; hiddenByUser?: boolean; hiddenByAllowlist?: boolean }
type VisibilityDraft = { patch: Partial<ServiceSettings>; rows: Record<string, RowVisibility>; row?: RowVisibility; base: Summary; sequence: number; committed: boolean }
const scrollPositions = new Map<string, number>()
const rowHeight = 112
const estimateRowSize = () => rowHeight
const filterKey = (filters: typeof initialFilters) => JSON.stringify(filters)
const rememberScroll = (key: string, offset: number) => {
  scrollPositions.delete(key)
  scrollPositions.set(key, offset)
  if (scrollPositions.size > 80) scrollPositions.delete(scrollPositions.keys().next().value!)
}

type ProviderDirectoryModel = { id: string; name?: string; contextWindow?: number | null; vision?: boolean; reasoning?: boolean }
type ProviderDirectoryRow = ProviderCredentialSource & {
  format: string; formats?: string[]; modelCount?: number
  models?: (string | ProviderDirectoryModel)[]; modelCatalog?: ProviderDirectoryModel[]
}
type ProviderDirectoryConfiguration = { enabled?: boolean; hasKey?: boolean }
type ProviderDirectoryPayload = { registry: ProviderDirectoryRow[]; configured: Record<string, ProviderDirectoryConfiguration> }
function ProviderDirectory({ summary, host, active, activeModels, onOpenStudio, eac }: {
  summary: Summary; host: Host; active: boolean; activeModels: Model[]; onOpenStudio(page: LocalStudioPage): void
  eac: ReturnType<typeof useEacStatus>
}) {
  const { data, error, loading, reload } = useManagementResource<ProviderDirectoryPayload>('/providers', active)
  const [query, setQuery] = useState('')
  const { checking, refresh: checkEac } = eac
  const auth = summary.eacAuth
  const current = discoveryAccessStatus(auth)
  const registry = data?.registry ?? []
  const configured = data?.configured ?? {}
  const rows: { provider: ProviderDirectoryRow; models: ProviderDirectoryModel[] }[] = filterProviderDirectory(registry, query)
  const activeCount = useMemo(() => activeModels.reduce((counts, model) => {
    if (model.channel !== 'aggregate' || !model.routable) return counts
    const provider = model.providerId ?? model.id.split('/')[0]
    counts[provider] = (counts[provider] ?? 0) + 1
    return counts
  }, {} as Record<string, number>), [activeModels])
  if (!active) return null
  const status = (eac.error as { status?: number } | undefined)?.status
  const access = eac.error ? status === 404 ? 'noLane' : status && status < 500 ? 'unverified' : 'unreachable'
    : discoveryAccessStatus(eac.status)
  const outcome = checking ? 'checking' : !eac.manual ? '' : access === 'verified' ? current : access
  const nimReady = current === 'verified' && !eac.error && (!eac.status || access === 'verified')
  const nimStar = githubRepoUrl(summary.eacAuth?.repo ?? 'Ebony-Vinyl/dsh-our-free-model')
  return <section className="provider-discovery" aria-labelledby="provider-discovery-title">
    <div className="provider-discovery-heading">
      <div><h2 id="provider-discovery-title">{t('mdl.discovery.title')}</h2></div>
      <div className="provider-discovery-actions">
        <Button variant="outline" onClick={() => onOpenStudio('overview')}>{t('mdl.discovery.studio')}</Button>
        {!nimReady
          ? <Button variant="outline" onClick={() => host.navigate('eac')}><LogIn size={14} />{t('mdl.discovery.openEac')}</Button> : null}
        {nimStar && !nimReady
          ? <a className="ui-button ui-button-ghost" href={nimStar} target="_blank" rel="noopener noreferrer"><Star size={14} />{t('mdl.discovery.star')}</a> : null}
        <Button variant="ghost" disabled={checking} aria-busy={checking} onClick={() => void checkEac()}><RefreshCw size={14} className={checking ? 'spinning' : ''} />{checking ? t('mdl.discovery.checking') : t('mdl.discovery.checkEac')}</Button>
        <Button variant="outline" onClick={() => host.navigate('providers')}>{t('mdl.discovery.openProviders')}</Button>
      </div>
    </div>
    {outcome && <p className="provider-discovery-status" role="status" data-status={outcome}>{t(`mdl.discovery.${outcome}`)}</p>}
    <p className="provider-discovery-note">{t('mdl.discovery.catalogNote')}</p>
    <div className="provider-discovery-toolbar">
      <Input type="search" aria-label={t('mdl.discovery.search')} placeholder={t('mdl.discovery.search')} value={query} onChange={event => setQuery(event.target.value)} />
      <span role="status">{t('mdl.discovery.count').replace('{shown}', String(rows.length)).replace('{total}', String(registry.length))}</span>
    </div>
    {error && !data ? <div className="provider-discovery-error" role="status"><span>{error}</span><Button variant="ghost" disabled={loading} onClick={() => void reload()}>{t('action.retry')}</Button></div> : null}
    {loading && !data ? <p className="provider-discovery-empty" role="status">{t('ui.loading')}</p> : null}
    {!loading && data && rows.length === 0 ? <p className="provider-discovery-empty">{t('mdl.discovery.empty')}</p> : null}
    <div className="provider-discovery-grid">
      {rows.map(({ provider, models }) => {
        const state = providerDirectoryState(provider, configured[provider.id], summary.settings.enabled ? activeCount[provider.id] ?? 0 : 0, nimReady ? auth : undefined)
        const starLocked = state === 'star-required'
        const stateLabel = state === 'available' ? t('mdl.discovery.available')
          : state === 'star-required' ? t('mdl.discovery.starRequired')
            : state === 'disabled' ? t('mdl.discovery.disabled')
              : state === 'configured' ? t('mdl.discovery.configured') : t('mdl.discovery.setup')
        return <article className="provider-discovery-card" key={provider.id} data-provider-id={provider.id}>
          <div className="provider-discovery-card-head"><div><strong>{provider.name}</strong><code>{provider.id}</code></div>
            <Badge tone={state === 'available' ? 'success' : starLocked ? 'warning' : 'neutral'} dot>{stateLabel}</Badge></div>
          <div className="provider-discovery-meta">
            {directoryFormats(provider).map(format => <span key={format}>{format}</span>)}
            <span>{providerAuthLabel(provider.authKind)}</span>
          </div>
          {models.length > 0 && <details className="provider-discovery-models"><summary>{t.format('mdl.discovery.browse', { n: models.length })}</summary>
            <ul>{models.map(model => <li key={model.id}><span>{model.name ?? model.id}</span><code>{model.id}</code><span className="provider-discovery-facts">
              {model.vision && <Badge>{t('mdl.badgeVision')}</Badge>}{model.reasoning && <Badge tone="blue">{t('mdl.badgeThinking')}</Badge>}
              {!!model.contextWindow && <Badge>{t('mdl.context')} {capacity(model.contextWindow)}</Badge>}
            </span></li>)}</ul></details>}
          {starLocked ? <p className="provider-discovery-help">{t('mdl.discovery.nimHelp')}</p> : state === 'unconfigured' ? <p className="provider-discovery-help">{t('mdl.discovery.setupHelp')}</p> : null}
          <div className="provider-discovery-card-actions">
            <ProviderCredentialLink provider={provider} />
            {starLocked && <Button variant="outline" size="sm" onClick={() => host.navigate('eac')}><LogIn size={13} />{t('mdl.discovery.openEac')}</Button>}
            <Button variant="outline" size="sm" onClick={() => host.navigate('providers')}>{t('mdl.discovery.openProviders')}</Button>
          </div>
        </article>
      })}
    </div>
  </section>
}

export function Models({ summary: snapshot, host, active, onOpenStudio }: { summary: Summary; host: Host; active: boolean; onOpenStudio(page: LocalStudioPage): void }) {
  const [, tick] = useState(0)
  const locked = needsEacModelsAuth(snapshot.eacAuth)
  const checkedAt = snapshot.eacAuth?.checkedAt
  useEffect(() => {
    if (locked || checkedAt === undefined) return
    const timer = window.setTimeout(() => tick(n => n + 1),
      Math.max(1, checkedAt + EAC_STATUS_MAX_AGE_MS + 1 - Date.now()))
    return () => window.clearTimeout(timer)
  }, [checkedAt, locked])
  const summary = useMemo(() => ({ ...snapshot, eacPreview: [],
    catalog: snapshot.catalog.filter(row => !isEacModels(row) && (!locked || row.channel !== 'eac')) }), [snapshot, locked])
  const visibility = visibilityCopy(document.documentElement.lang)
  const [filters, setFilters] = useState(() => ({ ...readFilters(), search: '' }))
  const [search, setSearch] = useState(() => readFilters().search)
  const appliedFilters = useMemo(() => ({ ...filters, search }), [filters, search])
  const filtering = false
  const [operation, setOperation] = useState<Operation>()
  const [test, setTest] = useState<TestState>()
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [copied, setCopied] = useState<string>()
  const [focusedId, setFocusedId] = useState<string>()
  const [visibilitySaving, setVisibilitySaving] = useState(false)
  const [visibilityDraft, setVisibilityDraft] = useState<VisibilityDraft>()
  const [rowErrors, setRowErrors] = useState<Record<string, string>>({})
  const visibilityPending = useRef<number | undefined>(undefined)
  const visibilitySequence = useRef(0)
  const lifecycle = useRef(0)
  const settings = useMemo(() => ({ ...summary.settings, ...visibilityDraft?.patch }), [summary.settings, visibilityDraft])
  const scrollRef = useRef<HTMLDivElement>(null)
  const pending = useRef<AbortController | undefined>(undefined)
  const activeRef = useRef(active)
  activeRef.current = active
  const hasEac = summary.eacAuth?.available === true
  const eac = useEacStatus(host, { active, poll: hasEac, refreshSummary: true })
  const catalog = useMemo(() => {
    if (!visibilityDraft) return summary.catalog
    return summary.catalog.map(model => {
      const row = visibilityDraft.rows[testModelIdFor(model)]
      if (!row) return model
      const hiddenByUser = row.hiddenByUser ?? model.hiddenByUser
      const hiddenByAllowlist = row.hiddenByAllowlist ?? model.hiddenByAllowlist
      const hidden = hiddenByUser || hiddenByAllowlist || model.hiddenByGroup || model.hiddenByLane
      return { ...model, hiddenByUser, hiddenByAllowlist, routable: !hidden && model.routable }
    })
  }, [summary.catalog, visibilityDraft])
  const models = useMemo<Model[]>(() => filterModels(catalog, appliedFilters), [catalog, appliedFilters])
  const policy = settings.visibilityPolicy ?? emptyPolicy
  const laneRows = useMemo(() => Object.fromEntries(VISIBILITY_LANES.map(lane => [
    lane, summary.catalog.filter(model => model.visibilityLane === lane),
  ])) as Record<VisibilityLane, Model[]>, [summary.catalog])
  const knownPolicy = useMemo<VisibilityPolicy>(() => ({
    mode: policy.mode === 'allowlist' ? 'allowlist' : 'blocklist',
    hiddenLanes: VISIBILITY_LANES.filter(lane => (policy.hiddenLanes ?? []).includes(lane)),
    visibleIds: [...new Set((policy.visibleIds ?? []).filter(id => typeof id === 'string' && id !== ''))],
  }), [policy])
  const visibleCount = useMemo(() => catalog.filter(model => model.routable).length, [catalog])
  const channels = useMemo(() => [...new Set(['anonymous', 'kilo', 'eac', ...summary.catalog.map(model => model.channel), filters.channel])]
    .filter(id => id !== 'all'), [summary.catalog, filters.channel])
  const focusedIndex = useMemo(() => focusedId ? models.findIndex(model => testModelIdFor(model) === focusedId) : -1, [focusedId, models])
  const rangeExtractor = useCallback((range: Range) => {
    const visible = defaultRangeExtractor(range)
    return focusedIndex >= 0 ? [...new Set([...visible, focusedIndex])].sort((a, b) => a - b) : visible
  }, [focusedIndex])
  const getScrollElement = useCallback(() => scrollRef.current, [])
  const getItemKey = useCallback((index: number) => testModelIdFor(models[index]), [models])
  const virtual = useVirtualizer({
    count: models.length, getScrollElement,
    estimateSize: estimateRowSize, overscan: 5, enabled: active,
    getItemKey, rangeExtractor,
  })
  const scrollKey = filterKey(appliedFilters)
  const currentScrollKey = useRef(scrollKey)
  const scrollOffset = useRef(scrollPositions.get(scrollKey) ?? 0)
  const keyboardFocus = useRef<string | undefined>(undefined)
  const restoreFocus = (node: HTMLDivElement | null, id: string) => {
    if (node && keyboardFocus.current === id) {
      keyboardFocus.current = undefined
      node.focus({ preventScroll: true })
    }
  }
  useLayoutEffect(() => {
    if (!active) return
    const node = scrollRef.current
    currentScrollKey.current = scrollKey
    if (!node) return
    const offset = Math.min(scrollPositions.get(scrollKey) ?? 0, Math.max(0, models.length * rowHeight - node.clientHeight))
    scrollOffset.current = offset
    virtual.scrollToOffset(offset)
    return () => { rememberScroll(scrollKey, scrollOffset.current) }
  }, [active, scrollKey, models.length === 0, virtual])
  const rememberCurrentScroll = () => {
    rememberScroll(currentScrollKey.current, scrollRef.current?.scrollTop ?? scrollOffset.current)
  }
  const changeFilters = (patch: Partial<typeof initialFilters>) => {
    rememberCurrentScroll()
    const next = { ...filters, search, ...patch }
    const url = new URL(window.location.href)
    for (const [key, value] of Object.entries(next)) {
      const name = `models-${key}`
      if (value === initialFilters[key as keyof typeof initialFilters]) url.searchParams.delete(name)
      else url.searchParams.set(name, value)
    }
    if (url.href !== window.location.href) {
      if (Object.keys(patch).length === 1 && patch.search !== undefined) history.replaceState(history.state, '', url)
      else history.pushState(history.state, '', url)
    }
    if (patch.search !== undefined) setSearch(patch.search)
    startTransition(() => {
      if (Object.keys(patch).some(key => key !== 'search')) setFilters(previous => ({ ...previous, ...patch, search: '' }))
      setFocusedId(undefined)
    })
  }
  useEffect(() => {
    const pop = () => {
      rememberCurrentScroll()
      const next = readFilters()
      setSearch(next.search)
      startTransition(() => { setFilters({ ...next, search: '' }); setFocusedId(undefined) })
    }
    window.addEventListener('popstate', pop)
    return () => window.removeEventListener('popstate', pop)
  }, [])
  useEffect(() => {
    if (!active) {
      lifecycle.current++
      pending.current?.abort()
      pending.current = undefined
      setOperation(undefined)
      setTest(previous => previous?.state === 'pending' ? { ...previous, state: 'cancelled' } : previous)
      setVisibilityDraft(undefined)
      setVisibilitySaving(false)
    } else {
      setVisibilitySaving(visibilityPending.current !== undefined)
    }
    return () => { lifecycle.current++; pending.current?.abort(); pending.current = undefined }
  }, [active])
  useEffect(() => {
    if (active && scrollRef.current) {
      const max = Math.max(0, virtual.getTotalSize() - scrollRef.current.clientHeight)
      if (scrollRef.current.scrollTop > max) scrollRef.current.scrollTop = max
    }
  }, [models.length, active, virtual])
  useEffect(() => {
    if (!visibilityDraft?.committed || summary.catalog === visibilityDraft.base.catalog) return
    const matches = Object.entries(visibilityDraft.patch).every(([key, value]) => JSON.stringify(summary.settings[key as keyof ServiceSettings]) === JSON.stringify(value))
    const rowMatches = Object.values(visibilityDraft.rows).every(row => {
      const model = summary.catalog.find(item => testModelIdFor(item) === row.id)
      return !model || (row.hiddenByUser === undefined || row.hiddenByUser === model.hiddenByUser)
        && (row.hiddenByAllowlist === undefined || row.hiddenByAllowlist === model.hiddenByAllowlist)
    })
    if (matches && rowMatches) setVisibilityDraft(undefined)
  }, [summary, visibilityDraft])

  const navigateRows = (event: KeyboardEvent<HTMLDivElement>, index: number) => {
    if (event.target !== event.currentTarget) return
    if (event.key === 'Enter' && index >= 0) {
      event.preventDefault()
      const model = models[index]
      const hidden = model.hiddenByUser || model.hiddenByGroup || model.hiddenByLane || model.hiddenByAllowlist
      if (summary.settings.enabled && (model.routable || hidden) && !operation
        && !(isEacModels(model) && needsEacModelsAuth(summary.eacAuth))) void run('test', model)
      return
    }
    const pageSize = Math.max(1, Math.floor((scrollRef.current?.clientHeight ?? rowHeight) / rowHeight))
    const currentIndex = index >= 0 ? index : Math.floor((scrollRef.current?.scrollTop ?? 0) / rowHeight)
    const next = event.key === 'Home' ? 0 : event.key === 'End' ? models.length - 1
      : event.key === 'PageDown' ? currentIndex + pageSize
        : event.key === 'PageUp' ? currentIndex - pageSize
          : event.key === 'ArrowDown' ? index + 1 : event.key === 'ArrowUp' ? index - 1 : undefined
    if (next === undefined) return
    event.preventDefault()
    const target = Math.max(0, Math.min(models.length - 1, next))
    const id = testModelIdFor(models[target])
    keyboardFocus.current = id
    setFocusedId(id)
    virtual.scrollToIndex(target, { align: event.key === 'End' ? 'end' : 'auto' })
    const node = Array.from(scrollRef.current?.querySelectorAll<HTMLDivElement>('.model-table-row') ?? [])
      .find(row => row.dataset.index === String(target))
    if (node) { keyboardFocus.current = undefined; node.focus({ preventScroll: true }) }
  }

  const run = async (kind: Operation, model?: Model) => {
    if (pending.current || !activeRef.current) return
    if (kind === 'test' && model && isEacModels(model) && needsEacModelsAuth(summary.eacAuth)) return
    const controller = new AbortController()
    pending.current = controller
    setOperation(kind); setError(''); setMessage('')
    if (model) setTest({ model, state: 'pending' })
    const isCurrent = () => pending.current === controller && !controller.signal.aborted && activeRef.current
    try {
      if (kind === 'test' && model) {
        const result = await host.testModel(testModelIdFor(model), controller.signal)
        if (!isCurrent()) return
        setTest({ model, state: 'success', result })
        try {
          await host.refresh()
        } catch (reason) {
          if (!isCurrent()) return
          const detail = reason instanceof Error ? reason.name === 'TimeoutError' ? t('mdl.timeoutRetry') : reason.message : t('err.requestFailed')
          setError(t.format('mdl.testRefreshFailed', { detail }))
        }
      } else {
        const outcome = await host.refreshModels(kind === 'probe', controller.signal)
        if (!isCurrent()) return
        setMessage(kind === 'probe' ? describeProbe(outcome, t, probeStateName) : t('mdl.refreshDone'))
      }
    } catch (reason) {
      if (!isCurrent()) return
      const detail = reason instanceof Error ? reason.name === 'TimeoutError' ? t('mdl.timeoutRetry') : reason.message : t('err.operationFailed')
      if (kind === 'test' && model) setTest({ model, state: 'error', error: detail })
      else setError(detail)
    } finally {
      if (isCurrent()) { pending.current = undefined; setOperation(undefined) }
    }
  }

  const cancel = () => {
    pending.current?.abort()
    pending.current = undefined
    setOperation(undefined)
    setTest(previous => previous ? { ...previous, state: 'cancelled' } : previous)
  }

  const copyModelId = (model: Model) => {
    void host.copy(model.id).then(() => {
      if (activeRef.current) {
        setCopied(testModelIdFor(model))
        setTimeout(() => { if (activeRef.current) setCopied(undefined) }, 1800)
      }
    }).catch(host.error)
  }

  const saveVisibility = async (patch: Partial<ServiceSettings>, row?: RowVisibility) => {
    if (visibilityPending.current !== undefined || !activeRef.current) return
    const sequence = ++visibilitySequence.current
    const started = lifecycle.current
    const previousDraft = visibilityDraft
    const combinedPatch = { ...previousDraft?.patch, ...patch }
    const rows = { ...previousDraft?.rows, ...(row ? { [row.id]: { ...previousDraft?.rows[row.id], ...row } } : {}) }
    const isCurrent = () => activeRef.current && started === lifecycle.current && sequence === visibilitySequence.current
    visibilityPending.current = sequence
    setVisibilityDraft({ patch: combinedPatch, rows, row, base: previousDraft?.base ?? summary, sequence, committed: false })
    if (row) setRowErrors(previous => { const next = { ...previous }; delete next[row.id]; return next })
    setVisibilitySaving(true); setError(''); setMessage('')
    try {
      const saved = await host.saveSettings(patch)
      if (!isCurrent()) return
      const accepted = Object.fromEntries(Object.keys(combinedPatch).map(key => [key, saved[key as keyof ServiceSettings]])) as Partial<ServiceSettings>
      setVisibilityDraft(previous => previous?.sequence === sequence ? { ...previous, patch: accepted, committed: true } : previous)
      setMessage(visibility.saved)
      try { await host.refresh() } catch (reason) { if (isCurrent()) host.error(reason as Error) }
    } catch (reason) {
      if (!isCurrent()) return
      const detail = reason instanceof Error ? reason.message : t('err.saveFailed')
      setVisibilityDraft(previous => previous?.sequence === sequence ? previousDraft : previous)
      setError(detail)
      if (row) setRowErrors(previous => ({ ...previous, [row.id]: detail }))
    } finally {
      if (visibilityPending.current === sequence) visibilityPending.current = undefined
      if (activeRef.current && sequence === visibilitySequence.current) setVisibilitySaving(false)
    }
  }
  const savePolicy = (next: VisibilityPolicy, extra: Partial<ServiceSettings> = {}, row?: RowVisibility) => {
    const visibleIds = [...new Set(next.visibleIds)]
    if (visibleIds.length > 1000) {
      setError(visibility.allowlistTooLarge)
      return Promise.resolve()
    }
    return saveVisibility({
      visibilityPolicy: {
        mode: next.mode,
        hiddenLanes: VISIBILITY_LANES.filter(lane => next.hiddenLanes.includes(lane)),
        visibleIds,
      },
      ...extra,
    }, row)
  }
  const selectedIdsWithinLimit = (ids: string[]) => {
    if (new Set(ids).size <= 1000) return true
    setError(visibility.allowlistTooLarge)
    return false
  }
  const enterAllowlist = () => {
    if (knownPolicy.mode === 'allowlist') return
    const ids = [...new Set(summary.catalog
      .filter(model => model.routable)
      .map(model => model.id))]
    if (ids.length > 1000) {
      setError(visibility.allowlistTooLarge)
      return
    }
    const accepted = typeof window.confirm !== 'function'
      || window.confirm(visibility.allowlistConfirm.replace('{n}', number(ids.length)))
    if (accepted) void savePolicy({ ...knownPolicy, mode: 'allowlist', visibleIds: ids })
  }
  const setPolicyMode = (mode: VisibilityPolicy['mode']) => {
    if (mode === 'allowlist') enterAllowlist()
    else void savePolicy({ ...knownPolicy, mode })
  }
  const toggleLane = (lane: VisibilityLane) => {
    const hidden = knownPolicy.hiddenLanes.includes(lane)
    const legacy = lane === 'free' || lane === 'kilo'
      ? (summary.settings.hideFreeModels === true ? { hideFreeModels: false } : {})
      : lane === 'eac' ? (summary.settings.hideEacModels === true ? { hideEacModels: false } : {}) : {}
    void savePolicy({
      ...knownPolicy,
      hiddenLanes: hidden ? knownPolicy.hiddenLanes.filter(value => value !== lane) : [...knownPolicy.hiddenLanes, lane],
    }, legacy)
  }
  const onlyLane = (lane: VisibilityLane) => {
    const ids = [...new Set(laneRows[lane].map(model => model.id))]
    if (ids.length === 0) return
    if (ids.length > 1000) {
      setError(visibility.allowlistTooLarge)
      return
    }
    const accepted = typeof window.confirm !== 'function'
      || window.confirm(visibility.laneOnlyConfirm
        .replace('{lane}', visibility.lanes[lane])
        .replace('{n}', number(ids.length)))
    if (accepted) void savePolicy(
      {
        ...knownPolicy,
        mode: 'allowlist',
        hiddenLanes: knownPolicy.hiddenLanes.filter(value => value !== lane),
        visibleIds: ids,
      },
      {
        ...(lane === 'free' || lane === 'kilo' ? (summary.settings.hideFreeModels === true ? { hideFreeModels: false } : {}) : {}),
        ...(lane === 'eac' ? (summary.settings.hideEacModels === true ? { hideEacModels: false } : {}) : {}),
      },
    )
  }
  const resetBroadRules = () => {
    void savePolicy({ ...emptyPolicy, visibleIds: [] }, {
      ...(summary.settings.hideFreeModels === true ? { hideFreeModels: false } : {}),
      ...(summary.settings.hideEacModels === true ? { hideEacModels: false } : {}),
    })
  }
  const toggleModel = (model: Model) => {
    if (visibilityPending.current !== undefined) return
    const ids = settings.hiddenModelIds ?? []
    if (model.hiddenByUser) {
      const hidden = new Set(model.hiddenIds?.length ? model.hiddenIds : [model.id])
      void saveVisibility({ hiddenModelIds: ids.filter(id => !hidden.has(id)) }, { id: testModelIdFor(model), hiddenByUser: false })
      return
    }
    if (knownPolicy.mode === 'allowlist') {
      const toggleIds = model.visibleIds?.length ? model.visibleIds : [model.id]
      const selected = model.hiddenByAllowlist !== true
      const next = selected
        ? knownPolicy.visibleIds.filter(id => !toggleIds.includes(id))
        : [...knownPolicy.visibleIds, ...toggleIds]
      if (selectedIdsWithinLimit(next)) void savePolicy({ ...knownPolicy, visibleIds: [...new Set(next)] }, {}, { id: testModelIdFor(model), hiddenByAllowlist: selected })
      return
    }
    void saveVisibility({ hiddenModelIds: ids.includes(model.id) ? ids : [...ids, model.id] }, { id: testModelIdFor(model), hiddenByUser: true })
  }

  if (!active) return null
  const filtered = search !== '' || Object.entries(filters).some(([key, value]) => value !== initialFilters[key as keyof typeof initialFilters])
  const routable = visibleCount
  return <div className="model-browser" data-testid="models-ready">
    <header className="dashboard-heading">
      <div><div className="heading-eyebrow">WORKSPACE / MODELS</div><h1>{t('mdl.heading')}</h1>
        <p>{t.format('mdl.countLine', { total: number(summary.catalog.length), routable: number(routable) })}</p></div>
      <div className="actions">
        <Button variant="outline" disabled={!!operation} onClick={() => { void run('refresh') }}>
          <RefreshCw size={15} className={operation === 'refresh' ? 'spinning' : ''} />{operation === 'refresh' ? t('mdl.refreshing') : t('mdl.refresh')}
        </Button>
        <Button disabled={!!operation || !summary.settings.enabled} title={t('mdl.probeTitle')}
          onClick={() => { void run('probe') }}>
          {operation === 'probe' ? <LoaderCircle size={15} className="spinning" /> : <CircleCheck size={15} />}
          {operation === 'probe' ? t('mdl.probing') : t('mdl.probe')}
        </Button>
      </div>
    </header>
    <div className="model-summary">
      <span><span className={`status-dot ${summary.settings.enabled ? '' : 'paused'}`} />{summary.settings.enabled ? t('mdl.enabled') : t('mdl.paused')}</span>
      <span>{t.format('mdl.syncedAt', { at: summary.catalogSyncedAt ? new Date(summary.catalogSyncedAt).toLocaleString(numLocale(), { hour12: false }) : t('mdl.neverSynced') })}</span>
      <span>{t('mdl.probeNote')}</span>
    </div>
    <ProviderDirectory summary={summary} host={host} active={active} activeModels={catalog} onOpenStudio={onOpenStudio} eac={eac} />
    {error && <div className="channel-error" role="alert"><CircleAlert size={16} /><span>{error}</span>
      <Button variant="ghost" aria-label={t('mdl.closeError')} title={t('mdl.closeError')} onClick={() => setError('')}><X size={15} /></Button></div>}
    {message && <p className="model-feedback" role="status"><Check size={15} />{message}</p>}
    <div className="model-filters">
      <div className="model-search"><Search size={16} /><Input type="search" aria-label={t('mdl.searchLabel')} placeholder={t('mdl.searchPlaceholder')}
        value={search} onChange={event => changeFilters({ search: event.target.value })} /></div>
      <select aria-label={t('mdl.filterChannel')} value={filters.channel} onChange={event => changeFilters({ channel: event.target.value })}>
        <option value="all">{t('mdl.allChannels')}</option>{channels.map(id => <option value={id} key={id}>{channelName(id)}</option>)}
      </select>
      <select aria-label={t('mdl.filterCapability')} value={filters.capability} onChange={event => changeFilters({ capability: event.target.value })}>
        <option value="all">{t('mdl.allCapabilities')}</option><option value="text">{t('mdl.capabilityText')}</option><option value="vision">{t('mdl.capabilityVision')}</option><option value="reasoning">{t('mdl.capabilityReasoning')}</option>
      </select>
      <select aria-label={t('mdl.filterAvailability')} value={filters.availability} onChange={event => changeFilters({ availability: event.target.value })}>
        <option value="all">{t('mdl.allAvailability')}</option>{Object.entries(availabilityNames).map(([id, name]) => <option value={id} key={id}>{name}</option>)}
      </select>
    </div>
    <div className="model-list-toolbar">
      <div className="channel-filters" role="group" aria-label={t('mdl.filterAccess')}>
        {([['all', t('mdl.allModels')], ['routable', t('mdl.accessRoutable')], ['hidden', t('mdl.accessHidden')]] as const).map(([id, name]) =>
          <button key={id} aria-pressed={filters.access === id} onClick={() => changeFilters({ access: id })}>{name}</button>)}
      </div>
      <span role="status" data-testid="model-result-count" aria-busy={filtering}>{t.format('mdl.resultCount', { shown: number(models.length), total: number(summary.catalog.length) })}</span>
      {filtered && <Button variant="ghost" onClick={() => changeFilters(initialFilters)}><X size={14} />{t('mdl.clearFilters')}</Button>}
    </div>
    <section className="visibility-policy" aria-labelledby="visibility-policy-title" data-testid="visibility-policy">
      <div className="visibility-policy-heading">
        <div><h2 id="visibility-policy-title">{visibility.policyTitle}</h2><p>{visibility.policyHelp}</p></div>
        <div className="visibility-policy-modes" role="group" aria-label={visibility.policyTitle}>
          <button type="button" aria-pressed={knownPolicy.mode === 'blocklist'} disabled={visibilitySaving}
            onClick={() => setPolicyMode('blocklist')}>{visibility.blocklist}</button>
          <button type="button" aria-pressed={knownPolicy.mode === 'allowlist'} disabled={visibilitySaving}
            onClick={() => setPolicyMode('allowlist')}>{visibility.allowlist}</button>
        </div>
      </div>
      <p className="visibility-policy-summary" role="status">
        {knownPolicy.mode === 'allowlist'
          ? visibility.summaryAllowlist.replace('{visible}', number(visibleCount))
          : visibility.summaryBlocklist.replace('{lanes}', number(knownPolicy.hiddenLanes.length)).replace('{visible}', number(visibleCount))}
      </p>
      <div className="visibility-lanes" role="group" aria-label={visibility.lanesTitle}>
        {VISIBILITY_LANES.map(lane => {
          const count = laneRows[lane].length
          const hidden = knownPolicy.hiddenLanes.includes(lane)
          return <div className="visibility-lane" key={lane} aria-label={visibility.laneAria.replace('{lane}', visibility.lanes[lane])}>
            <span><strong>{visibility.lanes[lane]}</strong><small>{number(count)}</small></span>
            <button type="button" aria-pressed={hidden} disabled={visibilitySaving || count === 0}
              title={hidden ? visibility.laneShow.replace('{lane}', visibility.lanes[lane]) : visibility.laneHide.replace('{lane}', visibility.lanes[lane])}
              onClick={() => toggleLane(lane)}>{hidden ? visibility.show : visibility.hide}</button>
            <button type="button" disabled={visibilitySaving || count === 0}
              title={visibility.laneOnly.replace('{lane}', visibility.lanes[lane])}
              onClick={() => onlyLane(lane)}>{visibility.laneOnly.replace('{lane}', visibility.lanes[lane])}</button>
          </div>
        })}
      </div>
      <div className="visibility-policy-reset">
        <Button variant="ghost" disabled={visibilitySaving
          || (knownPolicy.mode === 'blocklist' && knownPolicy.hiddenLanes.length === 0
            && summary.settings.hideFreeModels !== true && summary.settings.hideEacModels !== true)}
          title={visibility.resetHelp} onClick={resetBroadRules}>{visibility.reset}</Button>
        <small>{visibility.resetHelp}</small>
      </div>
    </section>
    {test && <section className={`model-test-result model-test-${test.state}`} aria-label={t('mdl.testAria')} aria-live="polite">
      <div className="model-test-heading"><div><strong>
        {test.state === 'pending' ? t('mdl.testPending') : test.state === 'success' ? t('mdl.testSuccess') : test.state === 'cancelled' ? t('mdl.testCancelled') : t('mdl.testFailed')}
      </strong><span>{test.model.name}{test.result && ` · ${number(test.result.latencyMs)} ms`}</span></div>
        {test.state === 'pending' ? <Button variant="outline" data-testid="test-cancel" onClick={cancel}><Square size={14} />{t('mdl.testCancel')}</Button>
          : <Button variant="ghost" aria-label={t('mdl.closeTest')} title={t('mdl.closeTest')} onClick={() => setTest(undefined)}><X size={15} /></Button>}
      </div>
      {test.state === 'success' && <><pre>{test.result?.text}</pre>{test.result?.persisted === false && <p role="status">{t('mdl.testNotPersisted')}</p>}</>}
      {test.state === 'error' && <p>{test.error}</p>}
    </section>}
    {models.length ? <div className="model-table" role="table" aria-label={t('mdl.listAria')} aria-rowcount={models.length + 1} aria-colcount={5}>
      <div className="model-table-header" role="row"><span role="columnheader">{t('mdl.colModel')}</span><span role="columnheader">{t('mdl.colCapability')}</span>
        <span role="columnheader">{t('mdl.colLimits')}</span><span role="columnheader">{t('mdl.colState')}</span><span role="columnheader">{t('mdl.colActions')}</span></div>
      <div className="model-table-body">
      <div ref={scrollRef} className="model-scroll" role="rowgroup" tabIndex={0} aria-label={t('mdl.scrollAria')} aria-busy={filtering}
        onScroll={event => { scrollOffset.current = event.currentTarget.scrollTop; rememberScroll(currentScrollKey.current, scrollOffset.current) }}
        onKeyDown={event => navigateRows(event, -1)}>
        <div className="model-virtual-content" style={{ height: virtual.getTotalSize() }}>
          {virtual.getVirtualItems().map(item => {
            const model = models[item.index]
            const rowId = testModelIdFor(model)
            const testing = operation === 'test' && test !== undefined && testModelIdFor(test.model) === rowId
            const eacModelsLocked = isEacModels(model) && needsEacModelsAuth(summary.eacAuth)
            const eacModelsStarUrl = eacModelsLocked ? githubRepoUrl(summary.eacAuth?.repo) : undefined
            const eacRegionUnavailable = model.channel === 'eac' && summary.eacAuth?.regionUnavailable === true
            const state = eacRegionUnavailable ? 'region-blocked'
              : model.availabilitySource === 'listing' ? 'listed' : model.availability ?? 'unknown'
            const manual = !eacRegionUnavailable && model.availabilitySource === 'manual'
            const failed = manual && state === 'unknown'
            const availabilityName = eacRegionUnavailable ? t('mdl.status.eacRegionUnavailable')
              : failed ? t('mdl.status.manualFailed') : manual && state === 'available' ? t('mdl.status.manualOk') : availabilityNames[state] ?? t('mdl.status.unknownState')
            const hiddenForDisplay = model.hiddenByUser || model.hiddenByGroup || model.hiddenByLane || model.hiddenByAllowlist
            const selectedBlocked = knownPolicy.mode === 'allowlist' && model.hiddenByUser === true
              && (model.visibleIds?.some(id => knownPolicy.visibleIds.includes(id)) || knownPolicy.visibleIds.includes(model.id))
            const visibilityReason = selectedBlocked ? visibility.selectedBlocked
              : model.hiddenByGroup ? visibility.groupHidden
                : model.hiddenByLane ? visibility.laneHidden
                  : model.hiddenByAllowlist ? visibility.allowlistHidden
                    : model.hiddenByUser ? visibility.hidden : ''
            const disabledReason = !summary.settings.enabled ? t('mdl.pausedReason') : !model.routable && !hiddenForDisplay ? t('mdl.notPublicReason') : operation ? t('mdl.waitReason') : ''
            return <div role="row" aria-rowindex={item.index + 2} key={item.key} data-index={item.index} data-model-id={model.id}
              tabIndex={0} aria-busy={visibilitySaving && visibilityDraft?.row?.id === rowId}
              className="model-table-row" ref={node => restoreFocus(node, rowId)} style={{ transform: `translateY(${item.start}px)` }}
              onKeyDown={event => navigateRows(event, item.index)}
              onFocusCapture={() => setFocusedId(rowId)} onBlurCapture={event => {
                if (!event.currentTarget.contains(event.relatedTarget)) setFocusedId(undefined)
              }}>
              <div role="cell" className="model-identity"><strong>{displayModelName(model.name)}</strong><code>{displayModelName(model.id, model.channel === 'eac')}</code>
                {rowErrors[rowId] && <small className="model-row-error" role="alert" title={rowErrors[rowId]}>{rowErrors[rowId]}</small>}</div>
              <div role="cell" className="model-source"><span>{channelName(model.channel)}</span><div className="model-capabilities">
                 {model.pinned && <Badge tone="blue">{t('mdl.recommended')}</Badge>}
                {model.isNew && <Badge>{t('mdl.new')}</Badge>}
                {model.hot && <Badge tone="warning">{t('mdl.hot')}</Badge>}
                {model.fast && <Badge tone="success">{t('mdl.fast')}</Badge>}
                <Badge>{model.vision ? t('mdl.badgeVision') : t('mdl.badgeText')}</Badge>{model.reasoning && <Badge tone="blue">{t('mdl.badgeThinking')}</Badge>}</div></div>
              <div role="cell" className="model-limits"><span title={model.contextWindow ? `${model.contextWindow} Token` : undefined}>{capacity(model.contextWindow)}{model.maxContextWindow && model.contextWindow !== model.maxContextWindow ? ' / ' + capacity(model.maxContextWindow) : ''} <small>{t('mdl.context')}</small></span>
                <span title={model.maxOutput ? `${model.maxOutput} Token` : undefined}>{capacity(model.maxOutput)} <small>{t('mdl.output')}</small></span>
                {!!model.efforts?.length && <small>{model.efforts.map(id => id === model.effortDefault ? id + ' ✓' : id).join(' · ')}</small>}</div>
              <div role="cell" className="model-state">
                {eacModelsLocked && <div className="model-eac-lock" role="note">
                  <Badge tone="warning"><LockKeyhole size={12} aria-hidden="true" />{t('mdl.eacCatalogLocked')}</Badge>
                  <small className="model-eac-gate-copy">{t('mdl.eacCatalogGateExplain')}</small>
                </div>}
                {!eacModelsLocked && <Badge tone={state === 'available' ? 'success' : failed || ['unavailable', 'throttled', 'region-blocked'].includes(state) ? 'warning' : 'neutral'}
                  style={eacRegionUnavailable ? { whiteSpace: 'normal' } : undefined}>{availabilityName}</Badge>}
                {!eacModelsLocked && manual && state !== 'available' && model.detail && <small title={model.detail}
                  style={{ maxWidth: '100%', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>{model.detail}</small>}
                {!model.routable && <small>{visibilityReason || t('mdl.accessHidden')}</small>}
                {!eacModelsLocked && model.ttftMs != null && <small>{t.format('mdl.ttft', { ms: number(model.ttftMs) })}</small>}</div>
              <div role="cell" className={`model-row-actions${eacModelsLocked ? ' model-row-actions-locked' : ''}`}>
                {model.visibilityLane !== undefined && <Button variant="ghost"
                  disabled={visibilitySaving || (knownPolicy.mode === 'blocklist' && (model.hiddenByGroup === true || model.hiddenByLane === true))}
                  title={visibilityReason || (knownPolicy.mode === 'allowlist' ? visibility.allowlist : visibility.blocklist)}
                  aria-label={t.format('mdl.visibilityTitle', {
                    action: knownPolicy.mode === 'allowlist'
                      ? (model.hiddenByAllowlist ? visibility.show : visibility.hide)
                      : (model.hiddenByUser ? visibility.show : visibility.hide),
                    id: model.id,
                  })}
                  onClick={() => toggleModel(model)}>
                  {(knownPolicy.mode === 'allowlist' ? model.hiddenByAllowlist : model.hiddenByUser)
                    ? <Eye size={16} /> : <EyeOff size={16} />}
                </Button>}
                <Button variant="ghost" title={t.format('mdl.copyIdTitle', { id: displayModelName(model.id, model.channel === 'eac') })} aria-label={t.format('mdl.copyIdAria', { id: displayModelName(model.id, model.channel === 'eac') })} onClick={() => copyModelId(model)}
                  className={copied === rowId ? 'md-copy-done' : ''}>
                  {copied === rowId ? <Check size={16} /> : <Copy size={16} />}
                </Button>
                {eacModelsLocked && eacModelsStarUrl && <a className="ui-button ui-button-ghost model-eac-gate-link" href={eacModelsStarUrl} target="_blank"
                  rel="noopener noreferrer" aria-label={t('mdl.eacCatalogStarAria')} title={t('mdl.eacCatalogStarAria')}>
                  <Star size={13} aria-hidden="true" />{t('mdl.eacCatalogStarLink')}
                </a>}
                {eacModelsLocked && <Button variant="ghost" size="sm" className="model-eac-gate-link" aria-label={t('mdl.eacModelLoginAria')} title={t('mdl.eacModelLoginAria')}
                  onClick={() => host.navigate('eac')}><LogIn size={13} aria-hidden="true" />{t('mdl.eacModelLogin')}</Button>}
                <Button variant="outline" disabled={eacModelsLocked || !!disabledReason} title={eacModelsLocked ? t('mdl.eacCatalogGateExplain') : disabledReason || t.format('mdl.testModelTitle', { name: model.name })}
                  aria-label={t.format('mdl.testModelAria', { id: displayModelName(model.id, model.channel === 'eac') })} onClick={() => { void run('test', model) }}
                  className={testing ? 'md-testing' : ''}>
                  {testing ? <LoaderCircle size={14} className="spinning" /> : <Play size={14} />}{t('mdl.testButton')}
                </Button>
              </div>
            </div>
          })}
        </div>
      </div>
      </div>
    </div> : <div className="model-empty" aria-busy={filtering}><Boxes size={28} /><h2>{summary.catalog.length ? t('mdl.emptyMatched') : t('mdl.emptyCatalog')}</h2>
      <p>{summary.catalog.length ? t('mdl.emptyMatchedHint') : t('mdl.emptyCatalogHint')}</p>
      {filtered && <Button variant="outline" onClick={() => changeFilters(initialFilters)}><SlidersHorizontal size={15} />{t('mdl.clearFilters')}</Button>}
      {search.trim() && <Button variant="ghost" onClick={() => changeFilters({ search: '' })}>{t('action.clearSearch')}</Button>}
      {!summary.catalog.length && <Button variant="outline" disabled={!!operation} onClick={() => { void run('refresh') }}><RefreshCw size={15} />{t('mdl.refresh')}</Button>}
    </div>}
    <p className="footnote">{t('mdl.footnote')}</p>
  </div>
}
