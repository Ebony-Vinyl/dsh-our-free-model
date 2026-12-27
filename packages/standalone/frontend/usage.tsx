import { displayModelName } from './eac-models'
import { startTransition, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react'
import { Activity, ArrowDownToLine, ArrowUpFromLine, ChevronLeft, ChevronRight, CircleAlert, Layers3, RefreshCw, Search, RotateCcw, X } from './system/icons'
import { Badge, Button, Card, Input } from './components/ui'
import { t, numLocale } from './i18n.mjs'
import { formatNumber, formatCompact } from './format.mjs'
import { AnimatedNumber } from './components/overview'
import { usageDays, usageModels, usageSamples } from './usage-data.mjs'
import type { Host, Stats, UsageModel } from './types'
import { renderHealth } from './health'
import './usage.css'

const number = (value: number) => formatNumber(value, numLocale())
const compact = (value: number) => formatCompact(value, numLocale())
const measured = (value?: number | null) => value != null && Number.isFinite(value) ? number(value) : '—'
const readUsageFilters = () => {
  const params = new URL(window.location.href).searchParams
  const page = Number(params.get('usage-page'))
  return {
    period: [7, 14, 30].find(value => value === Number(params.get('usage-period'))) ?? 14,
    search: params.get('usage-search') ?? '',
    sort: ['calls', 'tokens', 'failedTurns', 'name'].find(value => value === params.get('usage-sort')) ?? 'calls',
    page: Number.isSafeInteger(page) && page > 0 ? page : 1,
  }
}

export function Usage({ stats, host, active }: { stats: Stats; host: Host; active: boolean }) {
  const [period, setPeriod] = useState(() => readUsageFilters().period)
  const [search, setSearch] = useState(() => readUsageFilters().search)
  const [sort, setSort] = useState(() => readUsageFilters().sort)
  const [page, setPage] = useState(() => readUsageFilters().page)
  const [refreshing, setRefreshing] = useState(false)
  const [showSkeleton, setShowSkeleton] = useState(false)
  const [retainedStats, setRetainedStats] = useState<Stats>()
  const [message, setMessage] = useState('')
  const [error, setError] = useState('')
  const [sampleSearch, setSampleSearch] = useState('')
  const generation = useRef(0)
  const refreshingRef = useRef(false)
  const activeRef = useRef(active)
  activeRef.current = active
  const deferredSearch = useDeferredValue(search)
  const filtering = deferredSearch !== search
  const displayedStats = retainedStats ?? stats
  const english = document.documentElement.lang.startsWith('en')
  const changeFilters = (patch: Partial<ReturnType<typeof readUsageFilters>>) => {
    const next = { period, search, sort, page, ...patch }
    const defaults = { period: 14, search: '', sort: 'calls', page: 1 }
    const url = new URL(window.location.href)
    for (const [key, value] of Object.entries(next)) {
      const name = `usage-${key}`
      if (value === defaults[key as keyof typeof defaults]) url.searchParams.delete(name)
      else url.searchParams.set(name, String(value))
    }
    if (url.href !== window.location.href) {
      if (patch.search !== undefined) history.replaceState(history.state, '', url)
      else history.pushState(history.state, '', url)
    }
    if (patch.search !== undefined) setSearch(patch.search)
    startTransition(() => {
      if (patch.period !== undefined) setPeriod(patch.period)
      if (patch.sort !== undefined) setSort(patch.sort)
      if (patch.page !== undefined) setPage(patch.page)
    })
  }
  useEffect(() => {
    const pop = () => {
      const next = readUsageFilters()
      setSearch(next.search)
      startTransition(() => { setPeriod(next.period); setSort(next.sort); setPage(next.page) })
    }
    window.addEventListener('popstate', pop)
    return () => window.removeEventListener('popstate', pop)
  }, [])
  useEffect(() => {
    if (!refreshing) { setShowSkeleton(false); return }
    const timer = window.setTimeout(() => setShowSkeleton(true), 200)
    return () => window.clearTimeout(timer)
  }, [refreshing])
  useEffect(() => {
    if (!active) {
      generation.current++
      refreshingRef.current = false
      setRefreshing(false); setRetainedStats(undefined); setMessage(''); setError('')
    }
    return () => { generation.current++ }
  }, [active])
  const todayId = new Date().toDateString()
  const days: { day: string; total: number }[] = useMemo(() => usageDays(displayedStats.days, period, new Date(todayId)), [displayedStats.days, period, todayId])
  const windowTotal = days.reduce((sum, day) => sum + day.total, 0)
  const max = Math.max(1, ...days.map(day => day.total))
  const models: { total: number; pages: number; page: number; rows: UsageModel[] } = useMemo(
    () => usageModels(displayedStats.models, { search: deferredSearch, sort, page }), [displayedStats.models, deferredSearch, sort, page])
  const samples = useMemo(
    () => usageSamples(displayedStats.samples ?? [], { search: sampleSearch }), [displayedStats.samples, sampleSearch])
  useEffect(() => { if (page !== models.page) setPage(models.page) }, [page, models.page])
  const hasHistory = displayedStats.requests > 0 || displayedStats.turns > 0 || displayedStats.models.length > 0 || displayedStats.days.length > 0
  const metrics = [
    { name: t('use.metricTurns'), value: displayedStats.turns, detail: t('use.metricTurnsDetail'), icon: Layers3 },
    { name: t('use.metricRequests'), value: displayedStats.requests, detail: t('use.metricRequestsDetail'), icon: Activity },
    { name: t('use.metricInput'), value: displayedStats.grand.input, format: compact, detail: t('use.metricReported'), icon: ArrowDownToLine },
    { name: t('use.metricOutput'), value: displayedStats.grand.output, format: compact, detail: t('use.metricReported'), icon: ArrowUpFromLine },
    { name: t('use.metricFailed'), value: displayedStats.failedTurns, detail: t('use.metricFailedDetail'), icon: CircleAlert },
    { name: t('use.metricRecovered'), value: displayedStats.recoveredTurns, detail: t('use.metricRecoveredDetail'), icon: RotateCcw },
  ]
  const refresh = async () => {
    if (refreshingRef.current || !activeRef.current) return
    const started = ++generation.current
    const isCurrent = () => started === generation.current && activeRef.current
    refreshingRef.current = true
    setRetainedStats(stats); setRefreshing(true); setMessage(''); setError('')
    try {
      await host.refresh()
      if (isCurrent()) setMessage(t('use.updated'))
    } catch (reason) {
      if (isCurrent()) setError(reason instanceof Error ? reason.name === 'TimeoutError' ? t('use.refreshTimeout')
        : reason instanceof TypeError && /fetch/i.test(reason.message) ? t('use.unreachable')
        : reason.message : t('use.refreshFailed'))
    } finally {
      if (isCurrent()) { refreshingRef.current = false; setRefreshing(false); setRetainedStats(undefined) }
    }
  }
  if (!active) return null
  return <div className="usage-browser" data-testid="usage-ready">
    <header className="dashboard-heading"><div><div className="heading-eyebrow">WORKSPACE / USAGE</div>
      <h1>{t('use.heading')}</h1><p>{t('use.sub')}</p></div>
      <Button variant="outline" disabled={refreshing} onClick={() => { void refresh() }}>
        <RefreshCw size={15} className={refreshing ? 'spinning' : ''} />{refreshing ? t('use.updating') : t('use.update')}
      </Button>
    </header>
    {refreshing && <p className="usage-stale" role="status" data-testid="usage-stale">
      {english ? 'Refreshing · showing previous data' : '正在刷新 · 显示上次数据'}</p>}
    {showSkeleton && !hasHistory && <div className="usage-delayed-skeleton" role="status" aria-label={t('ui.loading')}>
      <span /><span /><span /></div>}
    {message && <p className="usage-feedback" role="status">{message}</p>}
    {error && <div className="channel-error" role="alert"><CircleAlert size={16} /><span>{error}</span>
      <Button variant="ghost" aria-label={t('use.closeError')} onClick={() => setError('')}><X size={15} /></Button></div>}
    <div className="usage-metrics">{metrics.map(metric => <Card className="ov-metric" key={metric.name}>
      <div><span>{metric.name}</span><div className="ov-metric-icon"><metric.icon size={15} /></div></div>
      <strong title={number(metric.value)} data-metric={metric.name}>
        <AnimatedNumber value={metric.value} format={metric.format ?? number} active={active} />
      </strong><p>{metric.detail}</p>
    </Card>)}</div>
    <div className="usage-scope"><span>{t('use.scopeNote')}</span>
      <span>{t('use.requestFailures')} <strong data-testid="usage-request-failures"><AnimatedNumber value={displayedStats.requestFailures} active={active} /></strong></span>
      <span>{t('use.reasoningTokens')} <strong><AnimatedNumber value={displayedStats.grand.reasoning} active={active} /></strong></span>
      <span>{t('use.cacheReadTokens')} <strong><AnimatedNumber value={displayedStats.grand.cacheRead ?? 0} active={active} /></strong></span>
      <span>{t('use.cacheWriteTokens')} <strong><AnimatedNumber value={displayedStats.grand.cacheWrite ?? 0} active={active} /></strong></span></div>
    {(displayedStats.logicalEstimated || displayedStats.requestFailuresEstimated) && <p className="usage-estimated" role="note">
      <CircleAlert size={15} /><span>{t('use.estimateNote')}
        {displayedStats.logicalEstimated && t('use.estimateTurns')}
        {displayedStats.requestFailuresEstimated && t('use.estimateFailures')}
        {t('use.estimateFoot')}</span></p>}
    <Card className="usage-trend">
      <div className="card-heading"><div><h2>{t('use.chartTitle')}</h2><p>{t.format('use.chartSub', { n: period })}</p></div>
        <div className="channel-filters" role="group" aria-label={t('use.rangeAria')}>{[7, 14, 30].map(count =>
          <button key={count} aria-pressed={period === count} onClick={() => changeFilters({ period: count })}>{t.format('use.days', { n: count })}</button>)}</div>
      </div>
      <div className="usage-window-total"><strong data-testid="usage-window-total"><AnimatedNumber value={windowTotal} active={active} /></strong><span>{t('use.windowTotal')}</span></div>
      <p className="usage-scroll-hint">{t('use.scrollHint')}</p>
      <div className="usage-trend-scroll"><div className="usage-trend-chart" style={{ minWidth: period * 35 }}
        role="group" aria-label={t.format('use.trendAria', { n: period, days: days.map(day => `${day.day} ${number(day.total)}`).join('；') })}>
        {days.map(day => <div className="usage-day" key={day.day} tabIndex={0}
          aria-label={t.format('use.dayAria', { day: day.day, tokens: number(day.total) })}>
          <div className="usage-day-track"><div className={`usage-day-bar ${day.total ? '' : 'zero'}`} style={{ transform: `scaleY(${Math.max(0.01, day.total / max)})` }} />
            <small className="chart-tooltip" aria-hidden="true">{number(day.total)} Token</small></div>
          <span>{day.day.slice(5).replace('-', '/')}</span>
        </div>)}
      </div></div>
      {windowTotal === 0 && <div className="usage-window-empty" role="status">{hasHistory ? t('use.trendEmpty') : t('use.usageEmpty')}
        <Button variant="ghost" onClick={() => hasHistory && period < 30 ? changeFilters({ period: 30 }) : host.navigate('models')}>
          {hasHistory && period < 30 ? t.format('use.days', { n: 30 }) : t('nav.models')}</Button></div>}
      <div className="card-foot"><span>{days[0].day} — {days[days.length - 1].day} · {t('use.localDay')}</span><span>{t('use.reportNote')}</span></div>
    </Card>
    <Card className="usage-health" data-testid="usage-health">
      <div className="card-heading"><div><h2>{t('health.title')}</h2><p>{t.format('health.period', { n: period })}</p></div></div>
      {renderHealth(displayedStats.health?.[period])}
    </Card>
    <Card className="usage-samples-panel" data-testid="usage-samples">
      <div className="card-heading">
        <div><h2>{t('use.samplesTitle')}</h2><p>{t('use.samplesSub')}</p></div>
        <Badge>{t.format('use.samplesShown', { shown: number(samples.rows.length), total: number(samples.total) })}</Badge>
      </div>
      <div className="usage-model-search">
        <Search size={16} />
        <Input type="search" aria-label={t('use.samplesSearch')} placeholder={t('use.samplesSearch')}
          value={sampleSearch} onChange={event => setSampleSearch(event.target.value)} />
        {sampleSearch && <Button variant="ghost" onClick={() => setSampleSearch('')}><X size={14} />{t('use.clearSearch')}</Button>}
      </div>
      {samples.rows.length === 0
        ? <div className="usage-empty"><Activity size={22} /><p>{t('use.samplesEmpty')}</p></div>
        : <div className="usage-sample-list">
          {samples.rows.map((sample, index) => {
            const failed = sample.ok === false
            const recovered = sample.recovered === true
            const at = Number.isFinite(sample.at) ? new Date(Number(sample.at)).toLocaleString(numLocale()) : '—'
            const status = recovered ? t('use.sampleRecovered') : failed ? t('use.sampleFailed') : t('use.sampleOk')
            const unknownTokens = sample.unknownTokens === true || (sample.noUsage === true && sample.input === undefined && sample.output === undefined)
            const unknownCost = sample.unknownCost === true || (sample.ok === true && (sample.input === undefined || sample.output === undefined))
            const tags = [
              sample.code ? t.format('use.sampleError', { code: sample.code }) : '',
              sample.upstreamCode ? t.format('use.sampleUpstream', { code: sample.upstreamCode }) : '',
              sample.status ? t.format('use.sampleHttp', { status: sample.status }) : '',
              sample.attempt !== undefined ? t.format('use.sampleAttempt', { n: sample.attempt }) : '',
              sample.recoveryAttempt ? t('use.sampleRecoveryAttempt') : '',
              sample.recoveryId ? t.format('use.sampleRecovery', { id: sample.recoveryId }) : '',
              unknownTokens ? t('use.sampleUnknownTokens') : '',
              unknownCost ? t('use.sampleUnknownCost') : '',
              sample.truncated ? t('use.sampleTruncated') : '',
              sample.noUsage ? t('use.sampleNoUsage') : '',
              sample.aborted ? t('use.sampleAborted') : '',
              sample.origin ? t.format('use.sampleOrigin', { origin: sample.origin }) : '',
            ].filter(Boolean)
            return <article className={`usage-sample${failed ? ' is-failed' : ''}${recovered ? ' is-recovered' : ''}`} key={`${sample.at ?? ''}:${sample.model ?? ''}:${index}`}>
              <div className="usage-sample-head">
                <div><strong>{sample.model ?? '—'}</strong><time dateTime={Number.isFinite(sample.at) ? new Date(Number(sample.at)).toISOString() : undefined}>{at}</time></div>
                <Badge tone={recovered ? 'success' : failed ? 'warning' : 'neutral'} dot>{status}</Badge>
              </div>
              <div className="usage-sample-facts">
                {sample.input !== undefined || sample.output !== undefined
                  ? <span>{t.format('use.sampleTokens', { input: number(sample.input ?? 0), output: number(sample.output ?? 0) })}</span> : null}
                {sample.ttftMs !== undefined && sample.ttftMs !== null
                  ? <span>{t.format('use.sampleTtft', { ms: number(sample.ttftMs) })}</span> : null}
                {sample.elapsedMs !== undefined
                  ? <span>{t.format('use.sampleElapsed', { ms: number(sample.elapsedMs) })}</span> : null}
                {sample.saved !== undefined
                  ? <span>{t.format('use.sampleSaved', { n: number(sample.saved) })}</span> : null}
              </div>
              {tags.length > 0 && <div className="usage-sample-tags">{tags.map((tag, tagIndex) => <span key={`${tag}:${tagIndex}`}>{tag}</span>)}</div>}
              {sample.detail && <p className="usage-sample-detail">{sample.detail}</p>}
            </article>
          })}
        </div>}
    </Card>
    <Card className="usage-samples-panel" data-testid="usage-route-log">
      <div className="card-heading"><div><h2>{t('use.routeTitle')}</h2><p>{t('use.routeSub')}</p></div>
        <Badge>{number(displayedStats.routeLog?.length ?? 0)}</Badge></div>
      {(displayedStats.routeLog ?? []).length === 0
        ? <div className="usage-empty"><Activity size={22} /><p>{t('use.routeEmpty')}</p></div>
        : <div className="usage-sample-list">{(displayedStats.routeLog ?? []).slice().reverse().slice(0, 60).map((row, index) =>
          <article className="usage-sample" key={`${row.at}:${row.model}:${index}`}>
            <div className="usage-sample-head"><div><strong>{row.model}</strong><time>{Number.isFinite(row.at) ? new Date(row.at).toLocaleString(numLocale()) : '—'}</time></div>
              <Badge tone={row.ok ? 'success' : 'warning'} dot>{row.ok ? t('use.sampleOk') : t('use.sampleFailed')}</Badge></div>
            <div className="usage-sample-facts"><span>{row.policy}</span><span>{t.format('use.routeAttempts', { n: number(row.attempts) })}</span>
              {row.recovered && <span>{t('use.sampleRecovered')}</span>}</div>
            {row.decisions?.length > 0 && <div className="usage-sample-tags">{row.decisions.map((decision, at) =>
              <span key={`${decision.accountId}:${at}`}>{decision.accountId ?? '—'} · {decision.ok ? 'ok' : (decision.code ?? decision.status ?? 'failed')}</span>)}</div>}
          </article>)}</div>}
    </Card>
    <Card className="usage-model-panel">
      <div className="card-heading"><div><h2>{t('use.byModel')}</h2><p>{t('use.byModelSub')}</p></div>
        <Badge>{t.format('use.modelCount', { n: number(displayedStats.models.length) })}</Badge></div>
      <div className="usage-model-filters"><div className="usage-model-search"><Search size={16} />
        <Input type="search" aria-label={t('use.searchLabel')} placeholder={t('use.searchPlaceholder')} value={search}
          onChange={event => changeFilters({ search: event.target.value, page: 1 })} /></div>
        <select aria-label={t('use.sortAria')} value={sort} onChange={event => changeFilters({ sort: event.target.value, page: 1 })}>
          <option value="calls">{t('use.sortRequests')}</option><option value="tokens">{t('use.sortTokens')}</option>
          <option value="failedTurns">{t('use.sortFailed')}</option><option value="name">{t('use.sortName')}</option>
        </select>
        {search && <Button variant="ghost" onClick={() => changeFilters({ search: '', page: 1 })}><X size={14} />{t('use.clearSearch')}</Button>}
      </div>
      {models.total ? <><p className="usage-scroll-hint">{t('use.tableScrollHint')}</p>
      <div className="usage-model-scroll" tabIndex={0} role="region" aria-label={t('use.tableAria')} aria-busy={filtering}>
        <table className="usage-model-table"><thead><tr>
          <th scope="col">{t('use.colModel')}</th><th scope="col">{t('use.colTurns')}</th><th scope="col">{t('use.colRequests')}</th><th scope="col">{t('use.colInput')}</th>
          <th scope="col">{t('use.colOutput')}</th><th scope="col">{t('use.colFailedTurns')}</th><th scope="col">{t('use.colRecovered')}</th><th scope="col">{t('use.colTtft')}</th><th scope="col">{t('use.colSpeed')}</th>
        </tr></thead><tbody>{models.rows.map((model, index) => <tr key={model.model + ':' + index} data-usage-model={model.model}>
          <td><strong title={model.paused ? t('lh.eacModels.maintenance') : undefined}>{model.paused ? t('lh.eacModels.preview') : displayModelName(model.name)}</strong>
            <code>{displayModelName(model.model, model.paused)}</code></td><td>{number(model.turns)}</td>
          <td>{number(model.calls)}<small>{t.format('use.failedSmall', { n: number(model.failed) })}</small></td>
          <td>{number(model.input)}</td><td>{number(model.output)}</td><td>{number(model.failedTurns)}</td>
          <td>{number(model.recoveredTurns)}</td><td>{measured(model.avgTtftMs)}<small>ms</small></td><td>{measured(model.tps)}<small>Token/s</small></td>
        </tr>)}</tbody></table>
      </div></> : <div className="usage-empty"><Activity size={25} /><h3>{search.trim() ? t('use.emptyMatched') : t('use.emptyNoRecords')}</h3>
        <p>{search.trim() ? t('use.emptyMatchedHint') : t('use.emptyRecordsHint')}</p>
        {search.trim() ? <Button variant="outline" onClick={() => changeFilters({ search: '', page: 1 })}>{t('use.clearSearch')}</Button>
          : <Button variant="outline" onClick={() => host.navigate('models')}>{t('nav.models')}</Button>}</div>}
      <div className="usage-pagination"><span data-testid="usage-model-count" aria-live="polite" aria-busy={filtering}>{t.format('use.pageCount', { shown: number(models.total), total: number(displayedStats.models.length) })}</span>
        <span>{t.format('use.pageLabel', { page: models.page, pages: models.pages })}</span><Button variant="outline" aria-label={t('use.prevPageAria')} disabled={models.page === 1}
          onClick={() => changeFilters({ page: models.page - 1 })}><ChevronLeft size={15} />{t('use.prevPage')}</Button>
        <Button variant="outline" aria-label={t('use.nextPageAria')} disabled={models.page === models.pages}
          onClick={() => changeFilters({ page: models.page + 1 })}>{t('use.nextPage')}<ChevronRight size={15} /></Button></div>
    </Card>
    <p className="footnote">{t('use.footnote')}</p>
  </div>
}
