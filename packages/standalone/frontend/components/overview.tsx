import { memo, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { providers } from 'ofm-provider-list'
import { displayModelName } from '../eac-models'
import { Activity, ArrowRight, ArrowUpRight, Boxes, Cable, Check, CircleAlert, CircleCheck, Clock, Copy, Gauge, Handshake, Layers3, Monitor, Network, Puzzle, RefreshCw, Route, Terminal, Zap } from '../system/icons'
import { Badge, Button, Card } from './ui'
import { t, numLocale } from '../i18n.mjs'
import { formatNumber, formatCompact } from '../format.mjs'
import { usageDays } from '../usage-data.mjs'
import '../usage.css'
import { useAnimatedNumber, useReveal } from '../motion/hooks'
import type { Host, LocalStudioPage, Page, Snapshot } from '../types'

const number = (value: number) => formatNumber(value, numLocale())
const compact = (value: number) => formatCompact(value, numLocale(), { trimTrailingZero: false })
const emptyTrend: number[] = []

export const AnimatedNumber = memo(function AnimatedNumber({ value, format = number, active = true }: {
  value: number; format?(value: number): string; active?: boolean
}) {
  const display = useCallback((next: number) => format(Math.round(next)), [format])
  const ref = useAnimatedNumber<HTMLSpanElement>(value, { format: display, duration: 700, enabled: active })
  const formatted = format(value)
  return <span className="animated-number" ref={ref} aria-label={formatted} />
})

/** 把一串数字压成一条通栏趋势带（viewBox 宽 100 高 26，preserveAspectRatio=none 拉伸）。 */
function sparkGeometry(values: number[]): { line: string; area: string } | undefined {
  if (values.length < 2 || values.every(value => value === 0)) return undefined
  const max = Math.max(1, ...values)
  const points = values.map((value, index) => {
    const x = (index / (values.length - 1)) * 100
    const y = 22 - (value / max) * 18
    return [x, y] as const
  })
  const line = points.map(([left, top]) => `${left.toFixed(1)},${top.toFixed(1)}`).join(' ')
  return { line, area: `0,26 ${line} 100,26` }
}

const MetricCard = memo(function MetricCard({ name, value, detail, icon: Icon, trend, format = number }: {
  name: string; value: number; detail: string; format?(value: number): string
  icon: typeof Boxes; trend: number[]
}) {
  const spark = sparkGeometry(trend)
  return <Card className="ov-metric">
    <div><span>{name}</span><div className="ov-metric-icon"><Icon size={17} weight="duotone" /></div></div>
    <strong><AnimatedNumber value={value} format={format} /></strong><p>{detail}</p>
    {spark ? <svg className="ov-spark" viewBox="0 0 100 26" preserveAspectRatio="none" aria-hidden="true">
      <polygon points={spark.area} /><polyline points={spark.line} />
    </svg> : null}
  </Card>
})

export function Overview({ summary, stats, host, openStudio }: Snapshot & { host: Host; openStudio(page: LocalStudioPage): void }) {
  const [refreshing, setRefreshing] = useState(false)
  const [copied, setCopied] = useState(false)
  const endpoint = `${summary.baseUrl}/v1`
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  useEffect(() => () => { if (copyTimer.current) clearTimeout(copyTimer.current) }, [])

  const routable = summary.catalog.filter(model => model.routable).length
  const totalTokens = stats.grand.input + stats.grand.output
  const todayId = new Date().toDateString()
  const days: Snapshot['stats']['days'] = useMemo(() => usageDays(stats.days, 7, new Date(todayId)), [stats.days, todayId])
  const dailyTrend = useMemo(() => days.map(day => day.total), [days])
  const total = dailyTrend.reduce((sum, count) => sum + count, 0)
  const max = Math.max(1, ...dailyTrend)
  const hasHistory = stats.requests > 0 || stats.turns > 0 || stats.models.length > 0 || stats.days.length > 0
  const failures = [...stats.samples].reverse().filter(row => row.ok === false).slice(0, 4)
  const channelState = summary.channels.state
  const ChannelIcon = channelState === 'ready' ? CircleCheck : channelState === 'failed' ? CircleAlert : Clock

  const metricRows = [
    { name: t('ov.metricModels'), value: routable, icon: Boxes, detail: t('ov.metricModelsDetail'), trend: emptyTrend },
    { name: t('ov.metricTurns'), value: stats.turns, icon: Layers3, detail: t.format('ov.metricRequests', { n: number(stats.requests) }), trend: emptyTrend },
    { name: t('ov.metricTokens'), value: totalTokens, format: compact, icon: Zap, detail: t.format('ov.metricTokensDetail', { input: compact(stats.grand.input), output: compact(stats.grand.output) }), trend: dailyTrend },
    { name: t('ov.metricRecovered'), value: stats.recoveredTurns, icon: Activity, detail: t.format('ov.metricRecoveredDetail', { n: number(stats.failedTurns) }), trend: emptyTrend },
  ]

  const sources = [
    { name: t('ov.sourceAnonymous'), sub: t('ov.sourceAnonymousSub'), icon: Zap, count: summary.catalog.filter(row => row.channel === 'anonymous' || row.channel === 'kilo').length, page: 'models' as const },
    { name: t('ov.sourceChannels'), sub: t.format('ov.sourceChannelsSub', { n: providers.length }), icon: Network, count: summary.catalog.filter(row => !['anonymous', 'kilo', 'eac'].includes(row.channel)).length, page: 'channels' as const },
    { name: t('ov.sourceEac'), sub: summary.eacAuth?.local ? t('ov.sourceEacSaved') : t('ov.sourceEacEmpty'), icon: Handshake, count: summary.catalog.filter(row => row.channel === 'eac').length, page: 'eac' as const },
  ]

  const quickNav: { page: Page; label: string; detail: string; icon: typeof Boxes }[] = [
    { page: 'quota', label: t('ov.navQuota'), detail: t('ov.navQuotaHint'), icon: Gauge },
    { page: 'usage', label: t('ov.navUsage'), detail: t('ov.navUsageHint'), icon: Activity },
    { page: 'routing', label: t('ov.navRouting'), detail: t('ov.navRoutingHint'), icon: Route },
    { page: 'agents', label: t('ov.navAgents'), detail: t('ov.navAgentsHint'), icon: Monitor },
    { page: 'connection', label: t('ov.navGateway'), detail: t('ov.navGatewayHint'), icon: Cable },
    { page: 'plugins', label: t('ov.navPlugins'), detail: t('ov.navPluginsHint'), icon: Puzzle },
  ]

  const reveal = useReveal<HTMLDivElement>(sources.length)

  const copyEndpoint = () => {
    setCopied(false)
    void host.copy(endpoint).then(() => {
      setCopied(true)
      if (copyTimer.current) clearTimeout(copyTimer.current)
      copyTimer.current = setTimeout(() => setCopied(false), 2000)
    }).catch(host.error)
  }

  return <div className="dashboard" data-testid="overview-ready">
    <header className="dashboard-heading"><div><div className="heading-eyebrow">WORKSPACE / OVERVIEW</div><h1>{t('ov.heading')}</h1><p>{t('ov.sub')}</p></div>
      <Button variant="outline" disabled={refreshing} aria-busy={refreshing} onClick={() => {
        setRefreshing(true); void host.refresh().catch(host.error).finally(() => setRefreshing(false))
      }}><RefreshCw size={14} className={refreshing ? 'spinning' : ''} />{refreshing ? t('ov.updating') : t('ov.update')}</Button></header>

    <Card className="ov-quick-nav">
      <div className="card-heading"><div><h2>{t('ov.quickNavTitle')}</h2><p>{t('ov.quickNavSub')}</p></div></div>
      <div className="ov-quick-nav-grid">
        {quickNav.map(item => <button key={item.page} type="button" className="ov-quick-nav-tile" onClick={() => host.navigate(item.page)}>
          <span className="ov-quick-nav-icon"><item.icon size={17} weight="duotone" /></span>
          <span><strong>{item.label}</strong><small>{item.detail}</small></span>
          <ArrowUpRight size={14} aria-hidden="true" />
        </button>)}
      </div>
      <div className="ov-quick-nav-foot">
        <span>{t('ov.quickNavStudioHint')}</span>
        <button type="button" onClick={() => openStudio('overview')}>{t('ov.openStudio')} <ArrowRight size={13} /></button>
      </div>
    </Card>

    <div className="dashboard-metrics">{metricRows.map(metric => <MetricCard key={metric.name} {...metric} />)}</div>

    <div className="dashboard-main-grid">
      <Card className="ov-chart-panel">
        <div className="card-heading"><div><h2>{t('ov.chartTitle')}</h2><p>{t('ov.chartSub')}</p></div><Badge>{t('ov.chartBadge')}</Badge></div>
        <div className="ov-chart-total">{compact(total)} <span>Token</span></div>
        <div className="ov-chart" role="group" aria-label={t('ov.chartSub')}>
          <div className="chart-grid-lines"><span /><span /><span /><span /></div>
          {total > 0 ? days.map(({ day, total: tokens }) => <div className="ov-chart-col" key={day} role="img" tabIndex={0} aria-label={t.format('ov.dayTitle', { day, tokens: number(tokens) })}>
            <div className={`ov-chart-bar ${tokens === 0 ? 'zero' : ''}`} style={{ transform: `scaleY(${Math.max(0.02, tokens / max * 0.8)})` }} />
            <span>{day.slice(5).replace('-', '/')}</span>
            <small className="chart-tooltip" aria-hidden="true">{number(tokens)} Token</small>
          </div>) : <div className="ov-chart-empty">
            <Activity size={20} weight="duotone" />
            {hasHistory ? <span>{t('use.trendEmpty')}</span> : <>
              <span>{t('ov.chartEmpty')}</span><small>{t('ov.chartEmptyHint')}</small>
              <button onClick={() => host.navigate('connection')}>{t('ov.viewConfig')} <ArrowRight size={13} /></button>
            </>}
          </div>}
        </div>
        <div className="card-foot"><span>{t('ov.chartFoot')}</span><button onClick={() => host.navigate('usage')}>{t('ov.viewAllUsage')} <ArrowRight size={13} /></button></div>
      </Card>

      <Card className="ov-quick">
        <div className="ov-quick-icon"><Terminal size={19} weight="duotone" /></div>
        <h2>{t('nav.connection')}</h2><p>{t('ov.quickSub')}</p>
        <div className="ov-endpoint-heading">API BASE URL<span role="status">{copied && <span className="copy-feedback">{t('ov.apiCopied')}</span>}</span></div>
        <div className="ov-endpoint"><code title={endpoint}>{endpoint}</code>
          <Button variant="ghost" size="icon" aria-label={t('ov.copyApiTitle')} onClick={copyEndpoint} title={t('ov.copyApiTitle')}
            className={copied ? 'ov-copied' : ''}>
            {copied ? <Check size={15} /> : <Copy size={15} />}
          </Button>
        </div>
        <div className="connect-steps"><span>{t('ov.stepSession')}</span><span>{t('ov.stepAuth')}</span><span>{t('ov.stepBind')}</span></div>
        <Button className="connect-button" onClick={() => host.navigate('connection')}>{t('ov.viewConfig')} <ArrowUpRight size={15} /></Button>
        <div className="connection-footnote"><span className={`status-dot ${summary.settings.enabled ? '' : 'paused'}`} />{summary.settings.enabled ? t('ov.serviceEnabled') : t('ov.servicePaused')}</div>
      </Card>
    </div>

    <div className="dashboard-bottom-grid">
      <Card className="ov-panel">
        <div className="card-heading"><div><h2>{t('ov.sourcesTitle')}</h2><p>{t('ov.sourcesSub')}</p></div><Network size={16} /></div>
        <div className="ov-source-list m-reveal" ref={reveal}>{sources.map((source, index) => <button className="ov-source-row" key={source.name} onClick={() => host.navigate(source.page)}
          style={{ '--i': index } as React.CSSProperties}>
          <span className="ov-source-icon"><source.icon size={17} weight="duotone" /></span>
          <span><strong>{source.name}</strong><small>{source.sub}</small></span>
          <Badge>{t.format('ov.sourceModels', { n: source.count })}</Badge><ArrowRight size={13} />
        </button>)}</div>
      </Card>

      <Card className="ov-panel">
        <div className="card-heading"><div><h2>{t('ov.checkTitle')}</h2><p>{t('ov.checkSub')}</p></div>
          <Badge tone={failures.length ? 'warning' : 'success'}>{failures.length ? t('ov.checkFailures') : t('ov.checkClean')}</Badge></div>
        <div className="runtime-check" data-state={channelState}><ChannelIcon size={16} /><span>{t('ov.checkModule')}</span><strong>{channelState === 'ready' ? t('ov.moduleReady') : channelState === 'failed' ? t('ov.moduleFailed') : t('ov.moduleInit')}</strong></div>
        <div className="runtime-check"><RefreshCw size={16} /><span>{t('ov.checkRefresh')}</span><strong>{summary.automaticRefresh ? t.format('ov.refreshEvery', { n: summary.settings.probeIntervalMinutes }) : t('ov.refreshPaused')}</strong></div>
        {failures.length ? <div className="ov-failure-list">{failures.map((row, index) =>
          <div key={`${row.at}-${index}`} className="ov-failure-row">
            <span>{row.model ? displayModelName(row.model, row.paused) : t('ov.failureUnknownModel')}</span>
            <small>{t.format('ov.failureAt', { time: row.at ? new Date(row.at).toLocaleTimeString(numLocale()) : t('ov.timeUnknown') })}</small>
          </div>)}</div>
          : <div className="ov-runtime-empty"><CircleCheck size={16} /><span>{t('ov.failureEmpty')}</span></div>}
        <div className="card-foot"><span title={summary.dataDir}>{t('ov.dataFoot')}</span><button onClick={() => host.navigate('settings')}>{t('ov.openSettings')} <ArrowRight size={13} /></button></div>
      </Card>
    </div>
  </div>
}
