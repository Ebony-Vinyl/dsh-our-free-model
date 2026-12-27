import { useEffect, useMemo, useRef, useState } from 'react'
import { BarChart3, CircleAlert, Clock3, Gauge, RefreshCw, Search, ShieldAlert } from './system/icons'
import { Badge, Button, Card, Input } from './components/ui'
import { ProviderIcon } from './components/provider-icon'
import { t, numLocale } from './i18n.mjs'
import { formatNumber, formatCompact } from './format.mjs'
import type { Host, QuotaAccount, QuotaView, QuotaWindow } from './types'
import './quota.css'

const number = (value: number) => formatNumber(value, numLocale())
const compact = (value: number) => formatCompact(value, numLocale())
const when = (value?: number | null) => value ? new Date(value).toLocaleString(numLocale()) : '—'
const percent = (value?: number | null) => value === null || value === undefined ? null : Math.max(0, Math.min(100, value))
const sourceLabel = (source?: string) => source === 'official' ? t('quota.sourceOfficial')
  : source === 'local-ledger' ? t('quota.sourceLocal') : source === 'estimated' ? t('quota.sourceEstimated') : t('quota.sourceUnknown')
const sourceTone = (source?: string) => source === 'official' ? 'success' : source === 'local-ledger' ? 'blue' : source === 'estimated' ? 'warning' : 'neutral'
const stateLabel = (state?: string) => state === 'ready' ? t('quota.stateReady')
  : state === 'error' ? t('quota.stateError') : state === 'disabled' ? t('quota.stateDisabled')
    : state === 'expired' ? t('quota.stateExpired') : t('quota.stateUnknown')
const kindLabel = (kind?: string) => kind === 'native' ? t('quota.kindNative')
  : kind === 'channel' ? t('quota.kindClassic') : t('quota.kindSubscription')
const alertLabel = (kind?: string) => t(`quota.alert.${kind ?? 'unknown'}`)
const alertText = (alert: QuotaView['alerts'][number]) => t.locale === 'zh' ? alert.message
  : [alertLabel(alert.kind), alert.accountId, alert.windowId,
      typeof alert.remaining === 'number' ? `${Math.round(alert.remaining)}%` : ''].filter(Boolean).join(' · ')

function Ring({ window, size = 92 }: { window: QuotaWindow; size?: number }) {
  const value = percent(window.remainingPercent)
  const radius = (size - 12) / 2
  const circumference = 2 * Math.PI * radius
  const remain = value ?? 0
  return <div className="quota-ring" style={{ width: size, height: size }}>
    <svg viewBox={`0 0 ${size} ${size}`} role="img" aria-label={`${window.label} ${value === null ? t('quota.remainingUnknown') : `${Math.round(value)}%`}`}>
      <circle className="quota-ring-track" cx={size / 2} cy={size / 2} r={radius} />
      {value !== null && <circle className="quota-ring-value" cx={size / 2} cy={size / 2} r={radius}
        strokeDasharray={`${circumference}`} strokeDashoffset={circumference * (1 - remain / 100)} />}
    </svg>
    <span><strong>{value === null ? '—' : `${Math.round(value)}%`}</strong><small>{window.remaining !== null && window.remaining !== undefined ? compact(window.remaining) : ''}</small></span>
  </div>
}

function Meter({ window, ring }: { window: QuotaWindow; ring: boolean }) {
  const value = percent(window.remainingPercent)
  return <div className="quota-window">
    <div className="quota-window-head"><span>{window.label}</span><Badge tone={window.state === 'known' ? 'neutral' : 'warning'}>{window.state === 'known' ? (window.unit === 'percent' ? t('quota.unitPercent') : window.unit) : t('quota.stateUnknown')}</Badge></div>
    {ring ? <Ring window={window} /> : <div className="quota-bar">
      <div className="quota-bar-track"><span style={{ width: `${value ?? 0}%` }} data-known={value !== null} /></div>
      <div className="quota-bar-labels"><span>{value === null ? t('quota.remainingUnknown') : t.format('quota.remainingKnown', { value: String(Math.round(value)) })}</span>
        <span>{window.remaining !== null && window.remaining !== undefined ? `${compact(window.remaining)}${window.limit !== null && window.limit !== undefined ? ` / ${compact(window.limit)}` : ''}` : window.used !== null && window.used !== undefined ? t.format('quota.used', { value: compact(window.used) }) : '—'}</span></div>
    </div>}
    <div className="quota-window-meta"><span>{window.resetsAt ? t.format('quota.resetsAt', { time: when(window.resetsAt) }) : t('quota.noResets')}</span><span>{window.unit}</span></div>
  </div>
}

function AccountCard({ account, ring, selected, onSelect }: { account: QuotaAccount; ring: boolean; selected: boolean; onSelect(): void }) {
  const windows = account.windows ?? []
  const worst = windows.filter(row => row.remainingPercent !== null).sort((left, right) => (left.remainingPercent ?? 101) - (right.remainingPercent ?? 101))[0]
  return <Card className={`quota-card quota-account-card ${selected ? 'is-selected' : ''}`} data-quota-account={account.key}>
    <button type="button" className="quota-card-button" aria-pressed={selected} onClick={onSelect}>
      <div className="quota-card-head"><div><strong>{account.account.name}</strong><span>{account.provider.name}</span></div>
        <Badge tone={account.source?.stale ? 'warning' : sourceTone(account.source?.kind)}>{account.source?.stale ? t('quota.stale') : sourceLabel(account.source?.kind)}</Badge></div>
      <div className="quota-card-state"><span className={`status-dot ${account.account.state === 'ready' && account.source?.stale !== true ? 'ok' : 'warn'}`} />{stateLabel(account.account.state)}
        {account.account.plan && <span>{account.account.plan}</span>}
        {worst && <span>{t.format('quota.lowest', { value: String(Math.round(worst.remainingPercent ?? 0)) })}</span>}</div>
      <div className="quota-card-windows">{windows.length === 0 ? <p className="quota-empty">{t('quota.windowEmpty')}</p>
        : windows.slice(0, 3).map(window => <Meter key={window.id} window={window} ring={ring} />)}
      {windows.length > 3 ? <p className="quota-note">{t.format('quota.moreWindows', { n: String(windows.length - 3) })}</p> : null}</div>
      <div className="quota-card-foot"><span>{account.usage ? t.format('quota.localUsageLine', { calls: number(account.usage.calls), tokens: compact(account.usage.total) }) : t('quota.localUsageUnknown')}</span>
        <span>{when(account.observedAt)}</span></div>
    </button>
  </Card>
}

function ProviderCard({ provider, ring, selected, onSelect }: { provider: QuotaView['providers'][number]; ring: boolean; selected?: string; onSelect(key: string): void }) {
  const worst = provider.accounts.flatMap(account => account.windows.map(window => ({ account, window })))
    .filter(row => row.window.remainingPercent !== null && row.window.remainingPercent !== undefined)
    .sort((left, right) => (left.window.remainingPercent ?? 101) - (right.window.remainingPercent ?? 101))[0]
  const source = provider.accounts.find(account => account.source?.kind === 'official')?.source?.kind
  return <Card className="quota-provider-card" data-quota-provider={provider.key}>
    <header className="quota-provider-head">
      <span className="provider-logo"><ProviderIcon id={provider.id} name={provider.name} size={22} /></span>
      <div className="quota-provider-title"><h2>{provider.name}</h2><span>{kindLabel(provider.kind)} · {t.format('quota.providerAccounts', { n: String(provider.accounts.length) })}</span></div>
      <div className="quota-provider-badges"><Badge tone={source === 'official' ? 'success' : 'neutral'}>{source === 'official' ? t('quota.sourceOfficial') : t('quota.partlyUnknown')}</Badge>
        {provider.nearExhaustion > 0 && <Badge tone="warning">{t.format('quota.nearBadge', { n: String(provider.nearExhaustion) })}</Badge>}
        {provider.abnormal > 0 && <Badge tone="warning">{t.format('quota.abnormalBadge', { n: String(provider.abnormal) })}</Badge>}</div>
    </header>
    {worst && <div className="quota-provider-worst"><span>{t.format('quota.worst', { account: worst.account.account.name, window: worst.window.label })}</span><strong>{Math.round(worst.window.remainingPercent ?? 0)}%</strong></div>}
    <div className="quota-provider-accounts">{provider.accounts.map(account =>
      <AccountCard key={account.key} account={account} ring={ring} selected={account.key === selected} onSelect={() => onSelect(account.key)} />)}</div>
  </Card>
}

function Detail({ account }: { account: QuotaAccount }) {
  const history = account.history ?? []
  const recent = history.slice(-20)
  return <Card className="quota-detail">
    <div className="quota-detail-head"><div><span className="heading-eyebrow">QUOTA DETAIL</span><h2>{account.account.name}</h2><p>{account.provider.name} · {account.provider.id}</p></div>
      <Badge tone={sourceTone(account.source?.kind)}>{sourceLabel(account.source?.kind)}</Badge></div>
    <div className="quota-detail-grid">
      <div><span>{t('quota.detailStatus')}</span><strong>{stateLabel(account.account.state)}</strong></div>
      <div><span>{t('quota.detailPlan')}</span><strong>{account.account.plan ?? t('quota.sourceUnknown')}</strong></div>
      <div><span>{t('quota.detailLastRefresh')}</span><strong>{when(account.observedAt)}</strong></div>
      <div><span>{t('quota.detailSource')}</span><strong>{sourceLabel(account.source?.kind)}</strong></div>
      <div><span>{t('quota.detailRequests')}</span><strong>{account.usage ? number(account.usage.calls) : '—'}</strong></div>
      <div><span>{t('quota.detailTokens')}</span><strong>{account.usage ? compact(account.usage.total) : '—'}</strong></div>
    </div>
    {account.source?.error && <p className="quota-alert-inline"><CircleAlert size={15} />{account.source.error.message}</p>}
    <h3>{t('quota.windows')}</h3>
    <div className="quota-detail-windows">{account.windows.length === 0 ? <p className="quota-empty">{t('quota.detailWindowHint')}</p>
      : account.windows.map(window => <Meter key={window.id} window={window} ring={false} />)}</div>
    <h3>{t('quota.history')}</h3>
    {recent.length === 0 ? <p className="quota-empty">{t('quota.historyEmpty')}</p>
      : <div className="quota-history">{recent.map((point, index) => <div key={`${point.at}-${index}`} className="quota-history-row">
        <span>{when(point.at)}</span><span>{Object.entries(point.windows).map(([id, value]) => `${id} ${Math.round(Number(value))}`).join(' · ') || t('quota.noReadings')}</span>
        <span>{point.credits === null ? '—' : compact(point.credits)}</span></div>)}</div>}
  </Card>
}

export function Quota({ host, active }: { host: Host; active: boolean }) {
  const [data, setData] = useState<QuotaView>()
  const [error, setError] = useState('')
  const [refreshing, setRefreshing] = useState(false)
  const [ring, setRing] = useState(false)
  const [search, setSearch] = useState('')
  const [selected, setSelected] = useState<string>()
  const [message, setMessage] = useState('')
  const [autoMinutes, setAutoMinutes] = useState(0)
  const [thresholds, setThresholds] = useState<number[]>([50, 20, 10])
  const generation = useRef(0)
  const load = async (force = false): Promise<boolean> => {
    const started = ++generation.current
    try {
      const value = force
        ? await host.request('/quota/refresh', {}, 180000) as QuotaView
        : await host.request('/quota', undefined, 15000) as QuotaView
      if (started !== generation.current) return false
      setData(value)
      setAutoMinutes(value.settings?.autoRefreshMinutes ?? 0)
      setThresholds(value.settings?.thresholds ?? [50, 20, 10])
      setError('')
      return true
    } catch (reason) {
      if (started === generation.current) setError(reason instanceof Error ? reason.message : t('quota.readFailed'))
      return false
    }
  }
  useEffect(() => {
    if (!active) { generation.current++; return }
    void load()
    const timer = window.setInterval(() => { if (!document.hidden) void load() }, 30000)
    return () => { generation.current++; window.clearInterval(timer) }
  }, [active])
  const refresh = async () => {
    if (refreshing) return
    setRefreshing(true); setMessage(''); setError('')
    try {
      const ok = await load(true)
      setMessage(ok ? t('quota.refreshed') : '')
    } finally { setRefreshing(false) }
  }
  const updateAuto = async (minutes: number) => {
    const previous = autoMinutes
    setAutoMinutes(minutes)
    try {
      const value = await host.request('/quota/settings', { autoRefreshMinutes: minutes }, 15000) as QuotaView
      setData(value)
      setMessage(minutes > 0 ? t.format('quota.autoSavedOn', { n: String(minutes) }) : t('quota.autoSavedOff'))
    } catch (reason) {
      setAutoMinutes(previous)
      setError(reason instanceof Error ? reason.message : t('quota.saveAutoFailed'))
    }
  }
  const updateThresholds = async (next: number[]) => {
    const previous = thresholds
    setThresholds(next)
    try {
      const value = await host.request('/quota/settings', { thresholds: next }, 15000) as QuotaView
      setData(value)
      setMessage(t('quota.thresholdSaved'))
    } catch (reason) {
      setThresholds(previous)
      setError(reason instanceof Error ? reason.message : t('quota.saveThresholdFailed'))
    }
  }
  const autoOptions = useMemo(() => [...new Set([0, 5, 15, 30, 60, autoMinutes].filter(value => Number.isFinite(value) && value >= 0))].sort((a, b) => a - b), [autoMinutes])
  const thresholdChoices = useMemo(() => [...new Set([50, 20, 10, ...thresholds])].sort((a, b) => b - a), [thresholds])
  const providers = useMemo(() => (data?.providers ?? []).map(provider => ({ ...provider, accounts: provider.accounts.filter(account => {
    const needle = search.trim().toLowerCase()
    return needle === '' || `${account.provider.name} ${account.provider.id} ${account.account.name} ${account.account.id}`.toLowerCase().includes(needle)
  }) })).filter(provider => provider.accounts.length > 0), [data, search])
  const accountCount = providers.reduce((total, provider) => total + provider.accounts.length, 0)
  const selectedAccount = data?.accounts.find(account => account.key === selected)
  if (!active) return null
  const summary = data?.summary
  // The backend's near-exhaustion count uses the 20% band; keep the KPI hint
  // aligned with the number it describes rather than with the lowest alert chip.
  const nearThreshold = 20
  return <div className="quota-page">
    <header className="dashboard-heading"><div><div className="heading-eyebrow">WORKSPACE / QUOTA</div><h1>{t('quota.title')}</h1>
      <p>{t('quota.sub')}</p></div>
      <div className="quota-head-actions"><select aria-label={t('quota.auto')} value={autoMinutes} onChange={event => { void updateAuto(Number(event.target.value)) }}>
        {autoOptions.map(minutes => <option key={minutes} value={minutes}>{minutes === 0 ? t('quota.autoOff') : t.format('quota.autoEvery', { n: String(minutes) })}</option>)}
      </select><Button variant="outline" disabled={refreshing} onClick={() => { void refresh() }}><RefreshCw size={15} className={refreshing ? 'spinning' : ''} />{refreshing ? t('quota.refreshing') : t('quota.refresh')}</Button></div>
    </header>
    {error && <div className="channel-error" role="alert"><CircleAlert size={16} /><span>{error}</span><Button variant="ghost" onClick={() => { void load() }}>{t('quota.retry')}</Button></div>}
    {message && <p className="quota-feedback" role="status">{message}</p>}
    <div className="quota-metrics">
      <Card><span>{t('quota.providers')}</span><strong>{summary?.providers ?? '—'}</strong><small>{t.format('quota.accountsCount', { n: String(summary?.accounts ?? 0) })}</small></Card>
      <Card><span>{t('quota.healthy')}</span><strong>{summary?.healthy ?? '—'}</strong><small>{t.format('quota.abnormal', { n: String(summary?.abnormal ?? 0) })}</small></Card>
      <Card><span>{t('quota.near')}</span><strong>{summary?.nearExhaustion ?? '—'}</strong><small>{t.format('quota.thresholdHint', { n: String(nearThreshold) })}</small></Card>
      <Card><span>{t('quota.upcoming')}</span><strong>{summary?.upcomingResets ?? '—'}</strong><small>{t('quota.upcomingHint')}</small></Card>
      <Card><span>{t('quota.credits')}</span><strong>{summary?.credits?.length ? summary.credits.map(row => `${compact(row.amount)} ${row.unit}`).join(' · ') : '—'}</strong><small>{t('quota.creditsHint')}</small></Card>
      <Card><span>{t('quota.local')}</span><strong>{summary?.localUsage ? compact(summary.localUsage.total) : '—'}</strong><small>{t.format('quota.localHint', { week: summary?.localUsage?.week ? compact(summary.localUsage.week) : '—', month: summary?.localUsage?.month ? compact(summary.localUsage.month) : '—' })}</small></Card>
    </div>
    {summary?.availableQuota?.length ? <p className="quota-note">{t.format('quota.available', { list: summary.availableQuota.map(row => `${compact(row.amount)} ${row.unit}`).join(' · ') })}</p> : null}
    <div className="quota-thresholds"><span>{t('quota.thresholds')}</span>{thresholdChoices.map(value => <button key={value} type="button" aria-pressed={thresholds.includes(value)}
      onClick={() => void updateThresholds(thresholds.includes(value) ? thresholds.filter(item => item !== value) : [...thresholds, value].sort((a, b) => b - a))}>{value}%</button>)}</div>
    <div className="quota-toolbar"><div className="quota-search"><Search size={16} /><Input aria-label={t('quota.searchAria')} placeholder={t('quota.search')} value={search} onChange={event => setSearch(event.target.value)} /></div>
      <div className="quota-view-toggle" role="group" aria-label={t('quota.view')}><button type="button" aria-pressed={!ring} onClick={() => setRing(false)}><BarChart3 size={15} />{t('quota.bars')}</button><button type="button" aria-pressed={ring} onClick={() => setRing(true)}><Gauge size={15} />{t('quota.rings')}</button></div>
      <span>{t.format('quota.showing', { providers: String(providers.length), accounts: String(accountCount) })}</span></div>
    {data?.alerts?.length ? <section className="quota-alerts" aria-label={t('quota.alerts')}><div className="quota-section-head"><h2><ShieldAlert size={17} />{t('quota.alerts')}</h2><span>{t.format('quota.alertsCount', { n: String(data.alerts.length) })}</span></div>
      <div className="quota-alert-list">{data.alerts.slice(0, 12).map(alert => <div key={alert.id} className={`quota-alert ${alert.severity}`}><Badge tone={alert.severity === 'critical' || alert.severity === 'warning' ? 'warning' : 'neutral'}>{alertLabel(alert.kind)}</Badge><span>{alertText(alert)}</span></div>)}</div></section> : null}
    <div className={`quota-layout ${selectedAccount ? 'has-detail' : ''}`}><section className="quota-grid" aria-label={t('quota.cardsAria')}>
      {!data ? <p className="quota-empty" role="status">{t('quota.loading')}</p> : providers.length === 0 ? <p className="quota-empty">{t('quota.empty')}</p>
        : providers.map(provider => <ProviderCard key={provider.key} provider={provider} ring={ring} selected={selected} onSelect={key => setSelected(key === selected ? undefined : key)} />)}
    </section>{selectedAccount && <Detail account={selectedAccount} />}</div>
    <footer className="quota-foot"><span><Clock3 size={14} />{t('quota.foot')}</span><span>{data ? t.format('quota.updatedAt', { time: when(data.generatedAt) }) : ''}</span></footer>
  </div>
}
