import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, ArrowRight, Check, CircleAlert, Network, Search, ShieldCheck, SlidersHorizontal } from '../system/icons'
import { providers } from 'ofm-provider-list'
import { shared } from 'ofm-shared-client'
import { Badge, Button, Card, Input } from './ui'
import { t as consoleT, bindT, providerText, getLocale } from '../i18n.mjs'
import { ProviderIcon } from './provider-icon'
import { renderHealth } from '../health'
import { management } from '../management'
import type { AccountHealth, NativeChannelRow, Summary } from '../types'

interface Status { closed?: boolean; accounts?: { total: number; enabled: number }; models?: { total: number; disabled: number } }
type Rpc = (method: string, payload?: object) => Promise<any>
interface ChannelPreferences { order: string[]; hidden: string[] }
const t = bindT((key: string) => shared.DICT[getLocale()][key] ?? key)

function CheckinLabel({ rpc, provider, status }: { rpc: Rpc; provider: string; status?: Status }) {
  const [state, setState] = useState('unknown')
  const visible = shared.supportsCheckinStatus(provider) && (status?.accounts?.total ?? 0) > 0
  useEffect(() => {
    if (!visible) { setState('unknown'); return }
    let current = true
    void rpc('checkin.status', { provider }).then(value => {
      if (!current) return
      const result = shared.validateChannelResult('checkin.status', value)
      setState(result.provider === provider ? result.state : 'unknown')
    }).catch(() => { if (current) setState('unknown') })
    return () => { current = false }
  }, [rpc, provider, status, visible])
  return visible ? <span data-checkin-state={state}>{t('chan.checkin.label')} <strong>{shared.checkinStateLabel(state, t)}</strong></span> : null
}

function renderAccountHealth(health?: AccountHealth | null) {
  return <div className="channel-account-health">{renderHealth(health, t('health.more'))}</div>
}

export function ChannelBrowser({ rpc, summary }: { rpc: Rpc; summary: Summary & { reload?(): void } }) {
  const [statuses, setStatuses] = useState<Record<string, Status>>()
  const [error, setError] = useState('')
  const [search, setSearch] = useState('')
  const [filter, setFilter] = useState('all')
  const [source, setSource] = useState<'classic' | 'native'>('classic')
  const [nativeKind, setNativeKind] = useState<'account' | 'tool' | 'all'>('account')
  const [preferences, setPreferences] = useState<ChannelPreferences>({ order: [], hidden: [] })
  const [managing, setManaging] = useState(false)
  const [selectedKeys, setSelectedKeys] = useState<string[]>([])
  const [showHidden, setShowHidden] = useState(false)
  const [usageModels, setUsageModels] = useState<{ model: string; calls?: number }[]>([])
  const [selected, select] = useState<string>()
  const [auto, setAuto] = useState<{ enabled: boolean; running?: boolean; ranToday?: boolean }>()
  const [busy, setBusy] = useState(false)
  const mounted = useRef(false)
  const sequence = useRef(0)
  const prefSequence = useRef(0)
  const detailHeading = useRef<HTMLHeadingElement>(null)
  const reload = useCallback(async () => {
    const started = ++sequence.current
    try {
      const value = shared.validateChannelResult('provider.status', await rpc('provider.status', { providers: providers.map(row => row.id) }))
      if (!mounted.current || started !== sequence.current) return
      setStatuses(value.statuses)
      setError('')
    } catch (failure) {
      if (mounted.current && started === sequence.current) setError(shared.channelFailure(failure, t))
    }
  }, [rpc])
  useEffect(() => {
    mounted.current = true
    void reload()
    void management<{ preferences: ChannelPreferences }>('/channels/preferences').then(value => {
      if (mounted.current && value?.preferences) setPreferences(value.preferences)
    }).catch(() => {})
    void management<{ models: { model: string; calls?: number }[] }>('/stats').then(value => {
      if (mounted.current && Array.isArray(value?.models)) setUsageModels(value.models)
    }).catch(() => {})
    void rpc('usage.autoCheckin', {}).then(value => {
      if (mounted.current) setAuto(value.autoCheckin)
    }).catch(() => {})
    const timer = setInterval(() => { if (!document.hidden) void reload() }, 45000)
    return () => { mounted.current = false; sequence.current++; clearInterval(timer) }
  }, [rpc, reload])
  useEffect(() => {
    if (selected) {
      window.scrollTo({ top: 0, behavior: 'instant' })
      detailHeading.current?.focus({ preventScroll: true })
    }
  }, [selected])
  const onChanged = useCallback(() => {
    void reload()
    window.dispatchEvent(new CustomEvent('ofm:channels'))
    summary.reload?.()
  }, [reload, summary.reload])
  const onError = useCallback((_provider: unknown, failure: Error) => { if (mounted.current) setError(shared.channelFailure(failure, t)) }, [])
  const isConnected = (provider: { id: string }) => (statuses?.[provider.id]?.accounts?.enabled ?? 0) > 0 && !statuses?.[provider.id]?.closed
  const connected = providers.filter(isConnected).length
  const accounts = Object.values(statuses ?? {}).reduce((sum, row) => sum + (row?.accounts?.total ?? 0), 0)
  const nativeChannels = summary.nativeChannels ?? []
  const nativeAccountChannels = nativeChannels.filter(row => row.kind !== 'tool')
  const nativeConnected = nativeAccountChannels.filter(row => row.state !== 'disabled' && row.accounts.enabled > 0).length
  const prefKey = (kind: 'classic' | 'native', id: string) => `${kind}:${id}`
  const usageByKey = useMemo(() => {
    const catalog = new Map(summary.catalog.map(row => [row.id, row]))
    const map = new Map<string, number>()
    for (const row of usageModels) {
      const entry = catalog.get(row.model)
      const key = entry?.packageId && entry?.providerId
        ? prefKey('native', `${entry.packageId}/${entry.providerId}`)
        : entry?.channel ? prefKey('classic', entry.channel) : ''
      if (key) map.set(key, (map.get(key) ?? 0) + (Number(row.calls) || 0))
    }
    return map
  }, [summary.catalog, usageModels])
  const orderIndex = useMemo(() => new Map(preferences.order.map((key, index) => [key, index])), [preferences.order])
  const hiddenSet = useMemo(() => new Set(preferences.hidden), [preferences.hidden])
  const compareRows = (kind: 'classic' | 'native', left: { id: string; name?: string }, right: { id: string; name?: string }, leftConnected: boolean, rightConnected: boolean) => {
    const leftKey = prefKey(kind, left.id), rightKey = prefKey(kind, right.id)
    const leftOrder = orderIndex.get(leftKey), rightOrder = orderIndex.get(rightKey)
    if (leftOrder !== undefined || rightOrder !== undefined) return (leftOrder ?? Number.MAX_SAFE_INTEGER) - (rightOrder ?? Number.MAX_SAFE_INTEGER)
    const leftUse = usageByKey.get(leftKey) ?? 0, rightUse = usageByKey.get(rightKey) ?? 0
    if (leftUse !== rightUse) return rightUse - leftUse
    if (leftConnected !== rightConnected) return rightConnected ? 1 : -1
    return 0
  }
  const selectedProvider = providers.find(row => row.id === selected)
  const rows = providers.filter(provider => {
    if (!showHidden && !managing && hiddenSet.has(prefKey('classic', provider.id))) return false
    return `${provider.name} ${provider.org} ${providerText(provider, 'name')} ${providerText(provider, 'org')}`.toLowerCase().includes(search.toLowerCase().trim())
      && (filter === 'all' || (filter === 'connected' ? isConnected(provider) : !isConnected(provider)))
  }).sort((left, right) => compareRows('classic', left, right, isConnected(left), isConnected(right)))
  // 分类标签展示全量数量；搜索后的匹配数量由结果栏单独展示。
  const counts: Record<string, number> = {
    all: providers.length,
    connected,
    pending: providers.filter(provider => {
      const status = statuses?.[provider.id]
      return !status || status.closed || (status.accounts?.enabled ?? 0) <= 0
    }).length,
  }
  const nativeNeedle = search.toLowerCase().trim()
  const nativeRows = nativeChannels.filter(row => {
    if (!showHidden && !managing && hiddenSet.has(prefKey('native', row.id))) return false
    if (nativeKind === 'account' && row.kind === 'tool') return false
    if (nativeKind === 'tool' && row.kind !== 'tool') return false
    const connected = row.state !== 'disabled' && row.accounts.enabled > 0
    const matchesFilter = filter === 'all' || (filter === 'connected' ? connected : !connected)
    return matchesFilter && `${row.name} ${row.providerId} ${row.packageId}`.toLowerCase().includes(nativeNeedle)
  }).sort((left, right) => compareRows('native', left, right, left.accounts.enabled > 0, right.accounts.enabled > 0))
  const openNative = () => {
    window.dispatchEvent(new CustomEvent('ofm:navigate', { detail: { page: 'native' } }))
  }
  const savePreferences = async (next: ChannelPreferences) => {
    const started = ++prefSequence.current
    const previous = preferences
    setPreferences(next)
    try {
      const value = await management<{ preferences: ChannelPreferences }>('/channels/preferences', next, undefined, { timeoutMs: 20000 })
      if (started === prefSequence.current && value?.preferences) setPreferences(value.preferences)
    } catch (failure) {
      if (started === prefSequence.current) {
        setPreferences(previous)
        setError(failure instanceof Error ? failure.message : t('chan.prefsFailed'))
      }
    }
  }
  const toggleSelected = (key: string) => setSelectedKeys(current => current.includes(key) ? current.filter(value => value !== key) : [...current, key])
  const applyOrder = (kind: 'classic' | 'native', currentRows: { id: string }[], move: 'top' | 'up' | 'down') => {
    const keys = currentRows.map(row => prefKey(kind, row.id))
    const chosen = keys.filter(key => selectedKeys.includes(key))
    if (!chosen.length) return
    const rest = keys.filter(key => !selectedKeys.includes(key))
    let nextKeys: string[]
    if (move === 'top') nextKeys = [...chosen, ...rest]
    else {
      const first = keys.indexOf(chosen[0]), last = keys.lastIndexOf(chosen[chosen.length - 1])
      const target = move === 'up'
        ? Math.max(0, keys.slice(0, first).filter(key => !selectedKeys.includes(key)).length - 1)
        : Math.min(rest.length, keys.slice(0, last + 1).filter(key => !selectedKeys.includes(key)).length + 1)
      nextKeys = [...rest.slice(0, target), ...chosen, ...rest.slice(target)]
    }
    const sourceKeys = new Set(keys)
    const other = preferences.order.filter(key => !sourceKeys.has(key))
    void savePreferences({ ...preferences, order: [...other, ...nextKeys] })
  }
  return <>
    <div className="channel-summary-strip">
      <div className="ch-metric"><span className="ch-metric-icon"><Network size={16} /></span>
        <div className="ch-metric-body"><span className="ch-metric-label">{t('cb.connectedChannels')}</span>
          <strong className="ch-metric-value">{statuses ? connected : <span className="ch-skeleton" />}<small> / {providers.length}</small></strong></div></div>
      <div className="ch-metric"><span className="ch-metric-icon"><ShieldCheck size={16} /></span>
        <div className="ch-metric-body"><span className="ch-metric-label">{t('cb.localAccounts')}</span>
          <strong className="ch-metric-value">{statuses ? accounts : <span className="ch-skeleton" />}</strong></div></div>
      <div className="ch-metric"><span className="ch-metric-icon"><Network size={16} /></span>
        <div className="ch-metric-body"><span className="ch-metric-label">{t('cb.sourceNative')}</span>
          <strong className="ch-metric-value">{nativeConnected}<small> / {nativeAccountChannels.length}</small></strong></div></div>
      <div className="checkin-control"><span className="status-dot" /><span>{auto?.running ? t('cb.checkinRunning') : auto?.ranToday ? t('cb.checkinDone') : t('cb.autoCheckin')}</span>
        <button type="button" role="switch" aria-label={t('cb.autoCheckin')} aria-checked={auto?.enabled === true}
          className={`ui-switch ${auto?.enabled ? 'on' : ''}`} disabled={!auto || busy} onClick={() => {
            setBusy(true)
            void rpc('usage.autoCheckin', { enabled: !auto?.enabled }).then(value => { if (mounted.current) setAuto(value.autoCheckin) })
              .catch(failure => { if (mounted.current) setError(failure.message) }).finally(() => { if (mounted.current) setBusy(false) })
          }}><span /></button>
      </div>
    </div>
    <shared.RateLimitSpreadControls t={t} rpc={rpc} enabled={!!statuses} />
    {error && <div className="channel-error" role="alert"><CircleAlert size={16} /><span>{error}</span><Button variant="ghost" onClick={() => { void reload() }}>{t('action.retry')}</Button></div>}
    <div className="channel-filters channel-source-tabs" role="tablist" aria-label={t('cb.sourceNative')}>
      <button type="button" role="tab" aria-selected={source === 'classic'}
        onClick={() => { setSource('classic'); select(undefined); setSelectedKeys([]); setFilter('all') }}>{t('cb.sourceClassic')}<span>{providers.length}</span></button>
      <button type="button" role="tab" aria-selected={source === 'native'}
        onClick={() => { setSource('native'); select(undefined); setSelectedKeys([]); setFilter('all') }}>{t('cb.sourceNative')}<span>{nativeAccountChannels.length}</span></button>
    </div>
    <div className="channel-manage-bar">
      <Button variant="outline" onClick={() => { setManaging(value => !value); setSelectedKeys([]) }}>{managing ? t('chan.manageDone') : t('chan.manageOrder')}</Button>
      <label className="channel-show-hidden"><input type="checkbox" checked={showHidden} onChange={event => setShowHidden(event.target.checked)} />{t('chan.showHidden')}{preferences.hidden.length ? ` (${preferences.hidden.length})` : ''}</label>
      {managing && selectedKeys.length > 0 && <>
        <span>{t.format('chan.selectedCount', { n: selectedKeys.length })}</span>
        <Button variant="ghost" onClick={() => applyOrder(source, source === 'native' ? nativeRows : rows, 'top')}>{t('chan.moveTop')}</Button>
        <Button variant="ghost" onClick={() => applyOrder(source, source === 'native' ? nativeRows : rows, 'up')}>{t('chan.moveUp')}</Button>
        <Button variant="ghost" onClick={() => applyOrder(source, source === 'native' ? nativeRows : rows, 'down')}>{t('chan.moveDown')}</Button>
        <Button variant="ghost" onClick={() => void savePreferences({ ...preferences, hidden: [...new Set([...preferences.hidden, ...selectedKeys])] })}>{t('chan.hide')}</Button>
        <Button variant="ghost" onClick={() => void savePreferences({ ...preferences, hidden: preferences.hidden.filter(key => !selectedKeys.includes(key)) })}>{t('chan.unhide')}</Button>
        <Button variant="ghost" onClick={() => setSelectedKeys([])}>{t('chan.clearSelection')}</Button>
      </>}
    </div>
    {source === 'native' ? <>
      <div className="channel-toolbar"><div className="channel-search"><Search size={17} /><Input aria-label={t('cb.searchChannels')} placeholder={t('cb.searchPlaceholder')} value={search} onChange={event => setSearch(event.target.value)} /></div>
        <div className="channel-filters" aria-label={t('cb.channelKind')}>{[['account', t('cb.kindAccount')], ['tool', t('cb.kindTool')], ['all', t('cb.kindAll')]].map(([id, label]) =>
          <button key={id} aria-pressed={nativeKind === id} onClick={() => setNativeKind(id as typeof nativeKind)}>{label}</button>)}</div>
        <div className="channel-filters" aria-label={t('cb.statusFilter')}>{[['all', t('mdl.allChannels')], ['connected', t('cb.connected')], ['pending', t('cb.pending')]].map(([id, label]) =>
          <button key={id} aria-pressed={filter === id} onClick={() => setFilter(id)}>{label}</button>)}</div>
      </div>
      <div className="channel-results-meta"><span>{t.format('cb.resultCount', { n: nativeRows.length })}</span><span>{t('cb.nativeHint')}</span></div>
      <div className="provider-grid">{nativeRows.map(provider => {
        const connected = provider.state !== 'disabled' && provider.accounts.enabled > 0
        const state = provider.state === 'disabled' ? t('cb.nativeState.disabled') : connected ? t('cb.nativeState.ready') : t('cb.nativeState.pending')
        return <Card className="provider-card channel-directory-row" key={provider.id}>
          <span className="provider-logo"><ProviderIcon id={provider.providerId} name={provider.name} size={18} /></span>
          <div className="channel-directory-name"><div className="channel-name-row">{managing && <input type="checkbox" aria-label={t('chan.select')} checked={selectedKeys.includes(prefKey('native', provider.id))} onChange={() => toggleSelected(prefKey('native', provider.id))} />}<h2>{provider.name}</h2>
            <button type="button" className="channel-hide" onClick={() => {
              const key = prefKey('native', provider.id)
              void savePreferences({ ...preferences, hidden: hiddenSet.has(key) ? preferences.hidden.filter(value => value !== key) : [...preferences.hidden, key] })
            }}>{hiddenSet.has(prefKey('native', provider.id)) ? t('chan.unhide') : t('chan.hide')}</button></div><div className="provider-org">{provider.packageId} / {provider.providerId}</div>
            <p className="provider-description">{provider.source?.source ?? provider.packageId}</p></div>
          <div className="provider-counts"><span>{t.format('cb.nativeAccountCount', { n: provider.accounts.total })}</span>
            <span>{t.format('cb.nativeAuthMethods', { n: provider.auth.methods })}</span>
            {provider.accounts.error > 0 && <span>{provider.accounts.error} error</span>}</div>
          <Badge tone={connected ? 'success' : 'neutral'}>{connected && <span className="status-dot" />}{state}</Badge>
          <Button variant="outline" className="provider-manage" onClick={openNative}>{t('cb.manageNative')}<ArrowRight size={14} /></Button>
        </Card>
      })}</div>
      {nativeRows.length === 0 && <Card className="channel-empty"><Search size={24} /><h2>{t('cb.noMatch')}</h2><p>{t('cb.noMatchHint')}</p><Button variant="outline" onClick={() => { setSearch(''); setFilter('all') }}>{t('cb.resetFilters')}</Button></Card>}
    </> : null}
    {source === 'classic' ? <>
    {selectedProvider ? <div className="provider-detail" data-testid="provider-detail">
      <div className="provider-detail-top"><Button variant="outline" onClick={() => select(undefined)}><ArrowLeft size={15} />{t('cb.backToAll')}</Button>
        <span>{t('cb.credentialNote')}</span></div>
      <div className="provider-detail-layout"><Card className="provider-detail-sidebar"><h2 tabIndex={-1} ref={detailHeading}>{providerText(selectedProvider, 'name')}</h2><p>{providerText(selectedProvider, 'org')}</p>
        <div className="detail-label">{t('cb.switchChannel')}</div>{providers.map(provider => <button className={`detail-provider-link ${provider.id === selected ? 'active' : ''}`} key={provider.id}
          onClick={() => select(provider.id)}><span>{providerText(provider, 'name')}</span>{provider.id === selected && <Check size={14} />}</button>)}</Card>
        <div className="provider-detail-main"><div className="provider-detail-description"><h2>{t('cb.accountsAndModels')}</h2><p>{t('cb.accountsAndModelsSub')}</p></div>
          <shared.ChannelCard key={selectedProvider.id} channel={selectedProvider} status={statuses?.[selectedProvider.id]} rpc={rpc} t={t} onChanged={onChanged} onError={onError}
            renderAccountHealth={renderAccountHealth} />
          <div className="detail-security-note"><ShieldCheck size={16} />{t('cb.securityNote')}</div>
        </div></div>
    </div> : <>
      <div className="channel-toolbar"><div className="channel-search"><Search size={17} /><Input aria-label={t('cb.searchChannels')} placeholder={t('cb.searchPlaceholder')} value={search} onChange={event => setSearch(event.target.value)} /></div>
        <div className="channel-filters" aria-label={t('cb.statusFilter')}>{[['all', t('mdl.allChannels')], ['connected', t('cb.connected')], ['pending', t('cb.pending')]].map(([id, label]) =>
          <button key={id} aria-pressed={filter === id} disabled={id !== 'all' && !statuses} onClick={() => setFilter(id)}>{label}<span>{id === 'all' || statuses ? counts[id] : '—'}</span></button>)}</div>
      </div>
      <div className="channel-results-meta"><span>{t.format('cb.resultCount', { n: rows.length })}</span><span><SlidersHorizontal size={13} />{t('cb.manageHint')}</span></div>
      <div className="provider-grid">{rows.map(provider => {
        const status = statuses?.[provider.id]
        const state = status?.closed ? t('cb.closed') : (status?.accounts?.enabled ?? 0) > 0 ? t('cb.connected') : t('cb.pending')
        return <Card className="provider-card channel-directory-row" key={provider.id}>
          <span className="provider-logo"><ProviderIcon id={provider.id} name={providerText(provider, 'name')} size={18} /></span>
          <div className="channel-directory-name"><div className="channel-name-row">{managing && <input type="checkbox" aria-label={t('chan.select')} checked={selectedKeys.includes(prefKey('classic', provider.id))} onChange={() => toggleSelected(prefKey('classic', provider.id))} />}<h2>{providerText(provider, 'name')}</h2>
            <button type="button" className="channel-hide" onClick={() => {
              const key = prefKey('classic', provider.id)
              void savePreferences({ ...preferences, hidden: hiddenSet.has(key) ? preferences.hidden.filter(value => value !== key) : [...preferences.hidden, key] })
            }}>{hiddenSet.has(prefKey('classic', provider.id)) ? t('chan.unhide') : t('chan.hide')}</button></div><div className="provider-org">{providerText(provider, 'org')}</div><p className="provider-description">{providerText(provider, 'note')}</p></div>
          <div className="provider-counts"><span>{t('cb.accounts')} <strong>{status ? status.accounts?.total ?? 0 : '—'}</strong></span>
            <span>{t('cb.models')} <strong>{status ? Math.max(0, (status.models?.total ?? 0) - (status.models?.disabled ?? 0)) : '—'}</strong></span>
            <CheckinLabel rpc={rpc} provider={provider.id} status={status} /></div>
          <Badge tone={state === t('cb.connected') ? 'success' : 'neutral'}>{state === t('cb.connected') && <span className="status-dot" />}{state}</Badge>
          <Button variant="outline" className="provider-manage" onClick={() => select(provider.id)}>{state === t('cb.connected') ? t('cb.manage') : t('cb.connect')}<ArrowRight size={14} /></Button>
        </Card>
      })}</div>
      {rows.length === 0 && <Card className="channel-empty"><Search size={24} /><h2>{t('cb.noMatch')}</h2><p>{t('cb.noMatchHint')}</p><Button variant="outline" onClick={() => { setSearch(''); setFilter('all') }}>{t('cb.resetFilters')}</Button></Card>}
    </>}
    </> : null}
  </>
}
