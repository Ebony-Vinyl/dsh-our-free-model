import {
  Activity,
  ArrowUpRight,
  Boxes,
  Cable,
  CheckCircle2,
  CircleAlert,
  CloudCog,
  Cpu,
  Gauge,
  Layers3,
  MessageCircle,
  Puzzle,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  TriangleAlert,
  Wifi,
  Zap,
} from 'lucide-react'
import { useState } from 'react'
import { mobileApi } from '../api'
import { useMobileRuntime } from '../state'
import type { MobileModel, MobileStats, MobileSummary } from '../types'
import { Badge, Button, Card, ErrorState, SectionHeader, Skeleton, Toggle, cx, haptic } from '../ui'
import type { OfmSection, UsageRange } from './helpers'
import {
  compactNumber,
  failureDetail,
  failureSamples,
  fullNumber,
  LANE_META,
  laneOf,
  relativeTime,
  shortDay,
  sourceTotals,
  successfulRate,
  trendDays,
} from './helpers'

interface DashboardProps {
  summary?: MobileSummary
  stats?: MobileStats
  loading: boolean
  refreshing: boolean
  error: string
  hardError: string
  onRefresh(): void
  onNavigate(section: OfmSection): void
  onOpenClassic(page: string, title: string, subtitle?: string): void
  onOpenModel(model: MobileModel): void
}

function Sparkline({ stats, lang }: { stats?: MobileStats; lang: 'zh' | 'en' }) {
  const points = trendDays(stats, '7d')
  const values = points.map(point => point.total)
  const max = Math.max(1, ...values)
  const width = 132
  const height = 44
  const step = width / Math.max(1, values.length - 1)
  const coords = values.map((value, index) => {
    const x = index * step
    const y = height - 5 - (value / max) * (height - 12)
    return `${x.toFixed(1)},${y.toFixed(1)}`
  })
  const line = coords.join(' ')
  const area = `0,${height} ${line} ${width},${height}`
  const total = values.reduce((sum, value) => sum + value, 0)
  return (
    <div className="ofm-spark" role="img" aria-label={lang === 'zh' ? `近 7 日共 ${total} token` : `${total} tokens in the last 7 days`}>
      <div className="ofm-spark-top">
        <span>{lang === 'zh' ? '7 日 Token' : '7-day tokens'}</span>
        <strong>{compactNumber(total, lang)}</strong>
      </div>
      <svg viewBox={`0 0 ${width} ${height}`} preserveAspectRatio="none" aria-hidden="true">
        <defs>
          <linearGradient id="ofm-spark-fill" x1="0" y1="0" x2="0" y2="1">
            <stop offset="0" stopColor="rgba(255,255,255,.42)" />
            <stop offset="1" stopColor="rgba(255,255,255,0)" />
          </linearGradient>
        </defs>
        <polygon points={area} fill="url(#ofm-spark-fill)" />
        <polyline points={line} fill="none" stroke="rgba(255,255,255,.96)" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" vectorEffect="non-scaling-stroke" />
      </svg>
      <div className="ofm-spark-days" aria-hidden="true">
        {points.map((point, index) => (
          <span key={point.day}>{index === 0 || index === points.length - 1 || index === 3 ? shortDay(point.day, lang) : ''}</span>
        ))}
      </div>
    </div>
  )
}

export function DashboardView({
  summary,
  stats,
  loading,
  refreshing,
  error,
  hardError,
  onRefresh,
  onNavigate,
  onOpenClassic,
  onOpenModel,
}: DashboardProps) {
  const runtime = useMobileRuntime()
  const lang = runtime.lang
  const [serviceBusy, setServiceBusy] = useState(false)
  const [serviceError, setServiceError] = useState('')

  if (loading && !summary && !stats) {
    return (
      <div className="m-stack ofm-view" aria-busy="true">
        <Skeleton height={212} radius={26} />
        <div className="ofm-metrics">
          {[0, 1, 2, 3].map(index => <Skeleton key={index} height={104} radius={20} />)}
        </div>
        <Skeleton height={120} radius={20} />
        <Skeleton height={190} radius={20} />
      </div>
    )
  }

  if (hardError && !summary && !stats) {
    return <ErrorState message={hardError} onRetry={onRefresh} />
  }

  const catalog = summary?.catalog ?? []
  const routable = catalog.filter(model => model.routable)
  const sources = sourceTotals(catalog)
  const serviceEnabled = summary?.settings.enabled !== false
  const channelReady = summary?.channels?.state === 'ready'
  const channelState = summary?.channels?.state === 'failed'
    ? (lang === 'zh' ? '异常' : 'Failed')
    : channelReady ? (lang === 'zh' ? '运行正常' : 'Operational') : (lang === 'zh' ? '初始化中' : 'Starting')
  const rate = successfulRate(stats)
  const rateLabel = rate === null ? '—' : `${Math.round(rate * 100)}%`
  const failures = failureSamples(stats)
  const recentFailures = failures.length > 0 ? failures : []
  const contextRows = routable.filter(model => (model.contextWindow ?? 0) > 0)
  const maxContext = contextRows.reduce((value, model) => Math.max(value, model.contextWindow ?? 0), 0)
  const latestSample = (stats?.samples ?? []).slice(-1)[0]
  const syncedAt = summary?.catalogSyncedAt ? relativeTime(summary.catalogSyncedAt, lang) : (lang === 'zh' ? '尚未同步' : 'Not synced yet')

  const toggleService = async (next: boolean) => {
    if (serviceBusy) return
    const message = next
      ? (lang === 'zh' ? '启用模型转发服务？启用后客户端可以调用当前目录中的可用模型。' : 'Enable the model forwarding service? Clients will be able to call routable models.')
      : (lang === 'zh' ? '暂停模型转发服务？正在进行的请求可能中断，已保存的配置不会丢失。' : 'Pause the model forwarding service? In-flight requests may be interrupted; saved settings stay intact.')
    if (!window.confirm(message)) return
    setServiceBusy(true)
    setServiceError('')
    try {
      await runtime.saveServiceSettings({ enabled: next })
      haptic(12)
    } catch (reason) {
      setServiceError(reason instanceof Error ? reason.message : (lang === 'zh' ? '服务状态更新失败' : 'Could not update service state'))
    } finally {
      setServiceBusy(false)
    }
  }

  const quickActions: { label: string; detail: string; icon: React.ReactNode; tone: string; action: () => void }[] = [
    {
      label: lang === 'zh' ? '开始对话' : 'Chat',
      detail: lang === 'zh' ? '选择模型聊天' : 'Pick a model',
      icon: <MessageCircle size={21} />,
      tone: 'blue',
      action: () => runtime.launchChat({ create: true }),
    },
    {
      label: lang === 'zh' ? '模型目录' : 'Models',
      detail: lang === 'zh' ? `${routable.length} 个可路由` : `${routable.length} routable`,
      icon: <Boxes size={21} />,
      tone: 'violet',
      action: () => onNavigate('models'),
    },
    {
      label: lang === 'zh' ? '用量分析' : 'Usage',
      detail: lang === 'zh' ? '趋势与模型占比' : 'Trends and shares',
      icon: <Activity size={21} />,
      tone: 'cyan',
      action: () => onNavigate('usage'),
    },
    {
      label: lang === 'zh' ? '连接手机' : 'Connect phone',
      detail: lang === 'zh' ? '配对码与设备' : 'Pairing and devices',
      icon: <Cable size={21} />,
      tone: 'green',
      action: () => onNavigate('connect'),
    },
    {
      label: lang === 'zh' ? '模型工作台' : 'Workbench',
      detail: lang === 'zh' ? '打开经典工作台' : 'Open classic workspace',
      icon: <CloudCog size={21} />,
      tone: 'indigo',
      action: () => onOpenClassic('workspace', lang === 'zh' ? '模型工作台' : 'Model workspace'),
    },
    {
      label: lang === 'zh' ? '扩展市场' : 'Extensions',
      detail: lang === 'zh' ? '插件与市场' : 'Plugins and market',
      icon: <Puzzle size={21} />,
      tone: 'pink',
      action: () => onOpenClassic('plugins', lang === 'zh' ? '扩展市场' : 'Extensions'),
    },
  ]

  const dominantSource = sources.length > 0 ? Math.max(1, ...sources.map(item => item.count)) : 1

  return (
    <div className="m-stack ofm-view">
      <div className="ofm-refresh-row">
        <span className="ofm-sync-copy">
          <span className={cx('ofm-live-dot', summary?.automaticRefresh && 'is-live')} aria-hidden="true" />
          {summary?.automaticRefresh
            ? (lang === 'zh' ? `自动同步 · ${syncedAt}` : `Auto-synced · ${syncedAt}`)
            : (lang === 'zh' ? '自动同步已关闭' : 'Auto-sync off')}
        </span>
        <Button
          variant="ghost"
          size="sm"
          busy={refreshing}
          icon={<RefreshCw size={15} />}
          onClick={onRefresh}
          aria-label={lang === 'zh' ? '刷新仪表盘' : 'Refresh dashboard'}
        >
          {lang === 'zh' ? '刷新' : 'Refresh'}
        </Button>
      </div>

      {error ? (
        <div className="ofm-inline-banner is-warning" role="status">
          <CircleAlert size={16} />
          <span>{error}</span>
        </div>
      ) : null}

      <section className={cx('ofm-hero', !serviceEnabled && 'is-paused')} aria-label={lang === 'zh' ? '服务总览' : 'Service overview'}>
        <div className="ofm-hero-glow" aria-hidden="true" />
        <div className="ofm-hero-top">
          <div>
            <span className="ofm-hero-eyebrow">
              <Sparkles size={14} />
              {lang === 'zh' ? 'OUR FREE MODEL' : 'OUR FREE MODEL'}
            </span>
            <div className="ofm-hero-count">
              <strong>{routable.length}</strong>
              <span>{lang === 'zh' ? '个可路由模型' : 'routable models'}</span>
            </div>
          </div>
          <span className={cx('ofm-hero-status', !serviceEnabled && 'is-paused')}>
            <span aria-hidden="true" />
            {serviceEnabled ? (lang === 'zh' ? '服务在线' : 'Online') : (lang === 'zh' ? '已暂停' : 'Paused')}
          </span>
        </div>

        <div className="ofm-hero-facts">
          <div>
            <span>{lang === 'zh' ? '来源' : 'Sources'}</span>
            <strong>{sources.length > 0 ? (lang === 'zh' ? `${sources.length} 个渠道` : `${sources.length} channels`) : (lang === 'zh' ? '暂无' : 'None')}</strong>
          </div>
          <div>
            <span>{lang === 'zh' ? '最大上下文' : 'Max context'}</span>
            <strong>{maxContext > 0 ? compactNumber(maxContext, lang) : '—'}</strong>
          </div>
          <div>
            <span>{lang === 'zh' ? '渠道状态' : 'Channels'}</span>
            <strong>{channelState}</strong>
          </div>
        </div>

        <Sparkline stats={stats} lang={lang} />
      </section>

      <div className="ofm-metrics">
        <Card className="ofm-metric" tone="elevated">
          <span className="ofm-metric-icon is-blue"><Cpu size={18} /></span>
          <strong className="ofm-metric-value">{fullNumber(routable.length, lang)}</strong>
          <span className="ofm-metric-label">{lang === 'zh' ? '可路由模型' : 'Routable models'}</span>
          <small>{catalog.length > 0 ? (lang === 'zh' ? `共 ${catalog.length} 个目录项` : `${catalog.length} in catalog`) : (lang === 'zh' ? '等待目录同步' : 'Awaiting catalog')}</small>
        </Card>
        <Card className="ofm-metric" tone="elevated">
          <span className="ofm-metric-icon is-violet"><Gauge size={18} /></span>
          <strong className="ofm-metric-value">{fullNumber(stats?.turns, lang)}</strong>
          <span className="ofm-metric-label">{lang === 'zh' ? '累计回合' : 'Total turns'}</span>
          <small>{stats?.requests ? (lang === 'zh' ? `${compactNumber(stats.requests, lang)} 次请求` : `${compactNumber(stats.requests, lang)} requests`) : (lang === 'zh' ? '尚无请求记录' : 'No requests yet')}</small>
        </Card>
        <Card className="ofm-metric" tone="elevated">
          <span className="ofm-metric-icon is-cyan"><Zap size={18} /></span>
          <strong className="ofm-metric-value">
            {compactNumber((stats?.grand.input ?? 0) + (stats?.grand.output ?? 0), lang)}
          </strong>
          <span className="ofm-metric-label">{lang === 'zh' ? '累计 Token' : 'Total tokens'}</span>
          <small>{lang === 'zh' ? `输出 ${compactNumber(stats?.grand.output, lang)}` : `Output ${compactNumber(stats?.grand.output, lang)}`}</small>
        </Card>
        <Card className="ofm-metric" tone="elevated">
          <span className={cx('ofm-metric-icon', rate !== null && rate < 0.9 ? 'is-orange' : 'is-green')}>
            {rate !== null && rate < 0.9 ? <TriangleAlert size={18} /> : <ShieldCheck size={18} />}
          </span>
          <strong className="ofm-metric-value">{rateLabel}</strong>
          <span className="ofm-metric-label">{lang === 'zh' ? '成功率' : 'Success rate'}</span>
          <small>
            {stats?.recoveredTurns
              ? (lang === 'zh' ? `已恢复 ${fullNumber(stats.recoveredTurns, lang)} 回合` : `${fullNumber(stats.recoveredTurns, lang)} recovered`)
              : (lang === 'zh' ? `失败 ${fullNumber(stats?.failedTurns ?? 0, lang)} 回合` : `${fullNumber(stats?.failedTurns ?? 0, lang)} failed`)}
          </small>
        </Card>
      </div>

      <section>
        <SectionHeader
          title={lang === 'zh' ? '快捷操作' : 'Quick actions'}
          subtitle={lang === 'zh' ? '常用功能一步直达' : 'Jump straight to frequent tools'}
        />
        <div className="ofm-quick-grid">
          {quickActions.map(item => (
            <button
              type="button"
              key={item.label}
              className="ofm-quick"
              onClick={() => { haptic(6); item.action() }}
            >
              <span className={cx('ofm-quick-icon', `is-${item.tone}`)}>{item.icon}</span>
              <span className="ofm-quick-copy">
                <strong>{item.label}</strong>
                <small>{item.detail}</small>
              </span>
              <ArrowUpRight size={16} className="ofm-quick-arrow" aria-hidden="true" />
            </button>
          ))}
        </div>
      </section>

      <Card className="ofm-service-card" tone="elevated">
        <div className="ofm-service-main">
          <span className={cx('ofm-service-icon', serviceEnabled && 'is-on')}>
            {serviceEnabled ? <Wifi size={20} /> : <CloudCog size={20} />}
          </span>
          <div className="m-grow">
            <div className="ofm-service-title">
              <strong>{lang === 'zh' ? '模型转发服务' : 'Model forwarding'}</strong>
              <Badge tone={serviceEnabled ? 'success' : 'warning'} dot>{serviceEnabled ? (lang === 'zh' ? '运行中' : 'Running') : (lang === 'zh' ? '已暂停' : 'Paused')}</Badge>
            </div>
            <p>{lang === 'zh' ? '关闭后客户端与手机端将无法调用模型，随时可以重新启用。' : 'When off, clients and phones cannot call models. You can resume at any time.'}</p>
          </div>
          <Toggle
            checked={serviceEnabled}
            disabled={serviceBusy}
            label={lang === 'zh' ? '启用或暂停模型转发服务' : 'Enable or pause model forwarding'}
            onChange={next => { void toggleService(next) }}
          />
        </div>
        {serviceError ? <div className="ofm-inline-banner is-danger" role="alert"><CircleAlert size={15} /><span>{serviceError}</span></div> : null}
        <div className="ofm-service-meta">
          <span><Layers3 size={14} />{summary?.networkMode === 'fixture' ? (lang === 'zh' ? '测试模式' : 'Fixture mode') : (lang === 'zh' ? '实时网络' : 'Live network')}</span>
          <span><CheckCircle2 size={14} />{summary?.version ? `v${summary.version}` : 'OFM'}</span>
          <button type="button" onClick={() => onNavigate('console')}>
            {lang === 'zh' ? '控制台' : 'Console'} <ArrowUpRight size={13} />
          </button>
        </div>
      </Card>

      <section>
        <SectionHeader
          title={lang === 'zh' ? '来源渠道分布' : 'Source distribution'}
          subtitle={lang === 'zh' ? '按目录中的模型数量统计' : 'By model count in the catalog'}
          action={
            <button type="button" className="ofm-text-button" onClick={() => onNavigate('models')}>
              {lang === 'zh' ? '查看模型' : 'View models'}
            </button>
          }
        />
        <Card className="ofm-source-card" tone="elevated">
          {sources.length === 0 ? (
            <p className="ofm-muted-copy">{lang === 'zh' ? '目录同步后会显示各来源的模型分布。' : 'Source distribution appears after the catalog syncs.'}</p>
          ) : (
            <div className="ofm-source-list">
              {sources.map(item => {
                const meta = LANE_META[item.lane]
                const share = catalog.length > 0 ? item.count / catalog.length : 0
                const representative = catalog.find(model => laneOf(model) === item.lane)
                return (
                  <button
                    type="button"
                    className="ofm-source-row"
                    key={item.lane}
                    onClick={() => { if (representative) onOpenModel(representative); else onNavigate('models') }}
                  >
                    <span className={`ofm-source-dot is-${item.lane}`} aria-hidden="true" />
                    <span className="ofm-source-copy">
                      <span><strong>{lang === 'zh' ? meta.zh : meta.en}</strong><small>{item.routable}/{item.count} {lang === 'zh' ? '可路由' : 'routable'}</small></span>
                      <span className="ofm-source-track" aria-hidden="true"><span style={{ width: `${Math.max(8, (item.count / dominantSource) * 100)}%` }} /></span>
                    </span>
                    <span className="ofm-source-value">
                      <strong>{item.count}</strong>
                      <small>{Math.round(share * 100)}%</small>
                    </span>
                  </button>
                )
              })}
            </div>
          )}
        </Card>
      </section>

      <section>
        <SectionHeader
          title={lang === 'zh' ? '最近失败' : 'Recent failures'}
          subtitle={recentFailures.length > 0
            ? (lang === 'zh' ? `最近 ${recentFailures.length} 条失败样本` : `Latest ${recentFailures.length} failure samples`)
            : (lang === 'zh' ? '暂无需要处理的异常' : 'Nothing needs attention')}
          action={
            stats?.failedTurns ? (
              <Badge tone="warning">{fullNumber(stats.failedTurns, lang)} {lang === 'zh' ? '失败回合' : 'failed turns'}</Badge>
            ) : undefined
          }
        />
        <Card className="ofm-failures-card" tone="elevated">
          {recentFailures.length === 0 ? (
            <div className="ofm-calm-state">
              <span><ShieldCheck size={20} /></span>
              <div>
                <strong>{lang === 'zh' ? '运行平稳' : 'All clear'}</strong>
                <p>{latestSample?.at
                  ? (lang === 'zh' ? `最近一次请求在 ${relativeTime(latestSample.at, lang)}完成。` : `The last request finished ${relativeTime(latestSample.at, lang)}.`)
                  : (lang === 'zh' ? '发生失败时，这里会保留模型、原因与时间。' : 'Failures appear here with model, reason, and time.')}</p>
              </div>
            </div>
          ) : (
            <div className="ofm-failure-list">
              {recentFailures.map((sample, index) => (
                <div className="ofm-failure-row" key={`${sample.at ?? 'sample'}-${index}`}>
                  <span className="ofm-failure-icon"><CircleAlert size={16} /></span>
                  <div className="m-grow">
                    <strong>{sample.model ?? (lang === 'zh' ? '未知模型' : 'Unknown model')}</strong>
                    <p>{failureDetail(sample, lang)}</p>
                  </div>
                  <span className="ofm-failure-time">
                    {sample.at ? relativeTime(sample.at, lang) : '—'}
                    {sample.ms !== undefined ? <small>{Math.round(sample.ms)} ms</small> : null}
                  </span>
                </div>
              ))}
            </div>
          )}
        </Card>
      </section>
    </div>
  )
}
