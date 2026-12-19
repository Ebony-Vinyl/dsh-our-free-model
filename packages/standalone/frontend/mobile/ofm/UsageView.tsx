import {
  Activity,
  BarChart3,
  CircleAlert,
  Gauge,
  Layers3,
  RefreshCw,
  ShieldCheck,
  TrendingUp,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import { useMobileRuntime } from '../state'
import type { MobileModel, MobileStats, MobileSummary } from '../types'
import { Badge, Button, Card, EmptyState, ErrorState, SectionHeader, Segmented, Skeleton, cx } from '../ui'
import type { UsageRange } from './helpers'
import {
  compactNumber,
  dayKeysForRange,
  fullNumber,
  LANE_META,
  laneOf,
  shortDay,
  successfulRate,
} from './helpers'

interface UsageProps {
  summary?: MobileSummary
  stats?: MobileStats
  loading: boolean
  refreshing: boolean
  error: string
  hardError: string
  onRefresh(): void
}

type DayModelRow = {
  model: string
  input?: number
  output?: number
  reasoning?: number
  calls?: number
  failed?: number
}

type DayRow = {
  day: string
  total: number
  models?: DayModelRow[] | Record<string, Omit<DayModelRow, 'model'>>
}

const RANGE_LABELS: { value: UsageRange; zh: string; en: string }[] = [
  { value: 'today', zh: '今日', en: 'Today' },
  { value: '7d', zh: '7 天', en: '7 days' },
  { value: '30d', zh: '30 天', en: '30 days' },
]

const SERIES_COLORS = ['#4d6bfe', '#8857f6', '#17a8c9', '#22a06b', '#f09a37', '#e64b8b', '#64748b']

function tokensOf(row: { input?: number; output?: number; reasoning?: number }): number {
  return (Number(row.input) || 0) + (Number(row.output) || 0)
}

function dayModels(day: DayRow): DayModelRow[] {
  const rows = day.models
  if (!rows) return []
  if (Array.isArray(rows)) return rows
  return Object.entries(rows).map(([model, row]) => ({ ...row, model }))
}

export function UsageView({ summary, stats, loading, refreshing, error, hardError, onRefresh }: UsageProps) {
  const runtime = useMobileRuntime()
  const lang = runtime.lang
  const [range, setRange] = useState<UsageRange>('7d')

  const days = useMemo<DayRow[]>(() => {
    const source = new Map(((stats?.days ?? []) as DayRow[]).map(entry => [entry.day, entry]))
    return dayKeysForRange(range).map(day => source.get(day) ?? { day, total: 0, models: [] })
  }, [range, stats])

  const rangeModels = useMemo(() => {
    const totals = new Map<string, { model: string; tokens: number; calls: number; failed: number; input: number; output: number; reasoning: number }>()
    for (const day of days) {
      for (const row of dayModels(day)) {
        const current = totals.get(row.model) ?? {
          model: row.model, tokens: 0, calls: 0, failed: 0, input: 0, output: 0, reasoning: 0,
        }
        current.input += Number(row.input) || 0
        current.output += Number(row.output) || 0
        current.reasoning += Number(row.reasoning) || 0
        current.tokens += tokensOf(row)
        current.calls += Number(row.calls) || 0
        current.failed += Number(row.failed) || 0
        totals.set(row.model, current)
      }
    }
    return [...totals.values()].sort((left, right) => right.tokens - left.tokens || right.calls - left.calls)
  }, [days])

  const periodTotals = useMemo(() => {
    const input = rangeModels.reduce((sum, row) => sum + row.input, 0)
    const output = rangeModels.reduce((sum, row) => sum + row.output, 0)
    const reasoning = rangeModels.reduce((sum, row) => sum + row.reasoning, 0)
    const calls = rangeModels.reduce((sum, row) => sum + row.calls, 0)
    const failed = rangeModels.reduce((sum, row) => sum + row.failed, 0)
    const fallbackTokens = days.reduce((sum, day) => sum + (Number(day.total) || 0), 0)
    const tokens = rangeModels.length > 0 ? input + output : fallbackTokens
    return { input, output, reasoning, calls, failed, tokens }
  }, [days, rangeModels])

  const catalog = summary?.catalog ?? []
  const nameFor = (id: string) => catalog.find(model => model.id === id || model.testModelId === id)?.name ?? id
  const modelFor = (id: string): MobileModel | undefined => catalog.find(model => model.id === id || model.testModelId === id)

  const sourceStats = useMemo(() => {
    const totals = new Map<string, { lane: string; tokens: number; calls: number; models: Set<string> }>()
    for (const row of rangeModels) {
      const model = modelFor(row.model)
      const lane = model ? laneOf(model) : 'extension'
      const current = totals.get(lane) ?? { lane, tokens: 0, calls: 0, models: new Set<string>() }
      current.tokens += row.tokens
      current.calls += row.calls
      current.models.add(row.model)
      totals.set(lane, current)
    }
    return [...totals.values()].sort((left, right) => right.tokens - left.tokens)
  }, [catalog, rangeModels])

  const topSeries = rangeModels.slice(0, 5)
  const seriesIds = topSeries.map(row => row.model)
  const chartMax = Math.max(1, ...days.map(day => tokensOf({
    input: dayModels(day).reduce((sum, row) => sum + (Number(row.input) || 0), 0),
    output: dayModels(day).reduce((sum, row) => sum + (Number(row.output) || 0), 0),
    reasoning: dayModels(day).reduce((sum, row) => sum + (Number(row.reasoning) || 0), 0),
  })))

  if (loading && !stats) {
    return (
      <div className="m-stack ofm-view" aria-busy="true">
        <Skeleton height={40} radius={12} />
        <div className="ofm-metrics">
          {[0, 1, 2, 3].map(index => <Skeleton key={index} height={96} radius={20} />)}
        </div>
        <Skeleton height={260} radius={22} />
        <Skeleton height={220} radius={22} />
      </div>
    )
  }

  if (hardError && !stats) return <ErrorState message={hardError} onRetry={onRefresh} />

  const lifetimeRate = successfulRate(stats)
  const rangeSuccess = periodTotals.calls > 0
    ? Math.max(0, Math.min(1, 1 - periodTotals.failed / periodTotals.calls))
    : null
  const totalForShare = Math.max(1, rangeModels.reduce((sum, row) => sum + row.tokens, 0))
  const hasBreakdown = rangeModels.length > 0
  const rangeTitle = RANGE_LABELS.find(item => item.value === range)

  return (
    <div className="m-stack ofm-view">
      <div className="ofm-usage-toolbar">
        <Segmented
          value={range}
          values={RANGE_LABELS.map(item => ({ value: item.value, label: lang === 'zh' ? item.zh : item.en }))}
          onChange={next => setRange(next as UsageRange)}
          label={lang === 'zh' ? '用量时间范围' : 'Usage time range'}
          className="m-grow"
        />
        <Button
          variant="ghost"
          size="sm"
          busy={refreshing}
          icon={<RefreshCw size={15} />}
          onClick={onRefresh}
          aria-label={lang === 'zh' ? '刷新用量' : 'Refresh usage'}
        >
          {lang === 'zh' ? '刷新' : 'Refresh'}
        </Button>
      </div>

      {error ? <div className="ofm-inline-banner is-warning" role="status"><CircleAlert size={16} /><span>{error}</span></div> : null}

      <div className="ofm-metrics">
        <Card className="ofm-metric" tone="elevated">
          <span className="ofm-metric-icon is-blue"><BarChart3 size={18} /></span>
          <strong className="ofm-metric-value">{compactNumber(periodTotals.tokens, lang)}</strong>
          <span className="ofm-metric-label">{lang === 'zh' ? `${rangeTitle?.zh} Token` : `${rangeTitle?.en} tokens`}</span>
          <small>{lang === 'zh' ? `输出 ${compactNumber(periodTotals.output, lang)}` : `Output ${compactNumber(periodTotals.output, lang)}`}</small>
        </Card>
        <Card className="ofm-metric" tone="elevated">
          <span className="ofm-metric-icon is-green"><ShieldCheck size={18} /></span>
          <strong className="ofm-metric-value">{rangeSuccess === null ? '—' : `${Math.round(rangeSuccess * 100)}%`}</strong>
          <span className="ofm-metric-label">{lang === 'zh' ? '所选时段成功率' : 'Period success'}</span>
          <small>{lang === 'zh' ? `累计 ${lifetimeRate === null ? '—' : `${Math.round(lifetimeRate * 100)}%`}` : `Lifetime ${lifetimeRate === null ? '—' : `${Math.round(lifetimeRate * 100)}%`}`}</small>
        </Card>
        <Card className="ofm-metric" tone="elevated">
          <span className="ofm-metric-icon is-orange"><CircleAlert size={18} /></span>
          <strong className="ofm-metric-value">{fullNumber(periodTotals.failed, lang)}</strong>
          <span className="ofm-metric-label">{lang === 'zh' ? '失败调用' : 'Failed calls'}</span>
          <small>{lang === 'zh' ? `累计回合失败 ${fullNumber(stats?.failedTurns ?? 0, lang)}` : `${fullNumber(stats?.failedTurns ?? 0, lang)} failed turns lifetime`}</small>
        </Card>
        <Card className="ofm-metric" tone="elevated">
          <span className="ofm-metric-icon is-violet"><TrendingUp size={18} /></span>
          <strong className="ofm-metric-value">{fullNumber(stats?.recoveredTurns ?? 0, lang)}</strong>
          <span className="ofm-metric-label">{lang === 'zh' ? '自动恢复回合' : 'Recovered turns'}</span>
          <small>{lang === 'zh' ? `累计 ${fullNumber(stats?.turns ?? 0, lang)} 回合` : `${fullNumber(stats?.turns ?? 0, lang)} turns lifetime`}</small>
        </Card>
      </div>

      <section>
        <SectionHeader
          title={lang === 'zh' ? 'Token 趋势' : 'Token trend'}
          subtitle={hasBreakdown
            ? (lang === 'zh' ? '按模型堆叠，空白日期按 0 显示' : 'Stacked by model; empty days show as zero')
            : (lang === 'zh' ? '当前时段没有逐模型明细' : 'No per-model breakdown in this period')}
        />
        <Card className="ofm-chart-card" tone="elevated">
          {days.every(day => (Number(day.total) || 0) === 0) && rangeModels.length === 0 ? (
            <EmptyState
              icon={<Activity size={23} />}
              title={lang === 'zh' ? '这个时段还没有用量' : 'No usage in this period'}
              description={lang === 'zh' ? '发起一次模型请求后，趋势会立即出现在这里。' : 'Run a model request and its trend will appear here.'}
            />
          ) : (
            <>
              <div className="ofm-chart-legend" aria-label={lang === 'zh' ? '图例' : 'Legend'}>
                {(hasBreakdown ? topSeries.map((row, index) => ({ id: row.model, label: nameFor(row.model), color: SERIES_COLORS[index % SERIES_COLORS.length] })) : [{ id: 'total', label: lang === 'zh' ? '全部 Token' : 'All tokens', color: SERIES_COLORS[0] }]).map(item => (
                  <span key={item.id}><i style={{ background: item.color }} aria-hidden="true" />{item.label}</span>
                ))}
              </div>
              <div className="ofm-bar-chart" role="img" aria-label={lang === 'zh' ? `${rangeTitle?.zh} Token 柱状堆叠图` : `${rangeTitle?.en} stacked token bar chart`}>
                {days.map(day => {
                  const rows = dayModels(day)
                  const dayTokens = hasBreakdown ? tokensOf({
                    input: rows.reduce((sum, row) => sum + (Number(row.input) || 0), 0),
                    output: rows.reduce((sum, row) => sum + (Number(row.output) || 0), 0),
                    reasoning: rows.reduce((sum, row) => sum + (Number(row.reasoning) || 0), 0),
                  }) : Number(day.total) || 0
                  const height = dayTokens > 0 ? Math.max(5, (dayTokens / chartMax) * 100) : 2
                  const isToday = day.day === dayKeysForRange('today')[0]
                  const labelEvery = range === '30d' ? 6 : range === '7d' ? 1 : 1
                  const dayIndex = days.findIndex(item => item.day === day.day)
                  return (
                    <div className="ofm-bar-column" key={day.day}>
                      <div className="ofm-bar-track" title={`${day.day}: ${compactNumber(dayTokens, lang)}`}>
                        <div className={cx('ofm-bar-stack', isToday && 'is-today')} style={{ height: `${height}%` }}>
                          {hasBreakdown ? rows
                            .slice()
                            .sort((left, right) => {
                              const leftIndex = seriesIds.indexOf(left.model)
                              const rightIndex = seriesIds.indexOf(right.model)
                              return (leftIndex < 0 ? 99 : leftIndex) - (rightIndex < 0 ? 99 : rightIndex)
                            })
                            .map(row => {
                              const tokens = tokensOf(row)
                              if (tokens <= 0) return null
                              const index = seriesIds.indexOf(row.model)
                              const color = index >= 0 ? SERIES_COLORS[index % SERIES_COLORS.length] : SERIES_COLORS[6]
                              return (
                                <span
                                  key={row.model}
                                  style={{ height: `${(tokens / Math.max(1, dayTokens)) * 100}%`, background: color }}
                                  title={`${nameFor(row.model)}: ${compactNumber(tokens, lang)}`}
                                />
                              )
                            }) : <span style={{ height: '100%', background: SERIES_COLORS[0] }} />}
                        </div>
                      </div>
                      <span className={cx('ofm-bar-label', isToday && 'is-today')}>
                        {range === 'today' || dayIndex % labelEvery === 0 ? shortDay(day.day, lang, range === '7d') : ''}
                      </span>
                    </div>
                  )
                })}
              </div>
              <div className="ofm-chart-foot">
                <span>{lang === 'zh' ? '输入' : 'Input'} {compactNumber(periodTotals.input, lang)}</span>
                <span>{lang === 'zh' ? '输出' : 'Output'} {compactNumber(periodTotals.output, lang)}</span>
                <span>{lang === 'zh' ? '推理' : 'Reasoning'} {compactNumber(periodTotals.reasoning, lang)}</span>
              </div>
            </>
          )}
        </Card>
      </section>

      <section>
        <SectionHeader
          title={lang === 'zh' ? '按模型用量' : 'Usage by model'}
          subtitle={rangeModels.length > 0
            ? (lang === 'zh' ? `${rangeModels.length} 个模型在所选时段有调用` : `${rangeModels.length} models active in this period`)
            : (lang === 'zh' ? '暂无模型明细' : 'No model details yet')}
        />
        <Card className="ofm-model-usage-card" tone="elevated">
          {rangeModels.length === 0 ? (
            <p className="ofm-muted-copy">{lang === 'zh' ? '所选时段没有按模型统计的数据。' : 'No per-model usage for this period.'}</p>
          ) : (
            <div className="ofm-model-usage-list">
              {rangeModels.map((row, index) => {
                const share = row.tokens > 0 ? row.tokens / totalForShare : 0
                return (
                  <div className="ofm-model-usage-row" key={row.model}>
                    <div className="ofm-model-usage-head">
                      <span className="ofm-usage-rank">{index + 1}</span>
                      <div className="m-grow">
                        <strong>{nameFor(row.model)}</strong>
                        <code>{row.model}</code>
                      </div>
                      <div className="ofm-usage-numbers">
                        <strong>{compactNumber(row.tokens, lang)}</strong>
                        <small>{Math.round(share * 100)}%</small>
                      </div>
                    </div>
                    <div className="ofm-usage-bar" aria-hidden="true">
                      <span style={{ width: `${Math.max(2, share * 100)}%`, background: SERIES_COLORS[index % SERIES_COLORS.length] }} />
                    </div>
                    <div className="ofm-usage-meta">
                      <span>{lang === 'zh' ? `调用 ${fullNumber(row.calls, lang)}` : `${fullNumber(row.calls, lang)} calls`}</span>
                      <span>{lang === 'zh' ? `输出 ${compactNumber(row.output, lang)}` : `Out ${compactNumber(row.output, lang)}`}</span>
                      <span>{lang === 'zh' ? `推理 ${compactNumber(row.reasoning, lang)}` : `Think ${compactNumber(row.reasoning, lang)}`}</span>
                      {row.failed > 0 ? <span className="is-danger">{lang === 'zh' ? `失败 ${fullNumber(row.failed, lang)}` : `${fullNumber(row.failed, lang)} failed`}</span> : null}
                    </div>
                  </div>
                )
              })}
            </div>
          )}
        </Card>
      </section>

      <section>
        <SectionHeader
          title={lang === 'zh' ? '来源渠道用量' : 'Usage by source'}
          subtitle={lang === 'zh' ? '按模型所属来源汇总所选时段' : 'Selected period grouped by model source'}
        />
        <Card className="ofm-source-usage-card" tone="elevated">
          {sourceStats.length === 0 ? (
            <p className="ofm-muted-copy">{lang === 'zh' ? '暂无来源统计。' : 'No source statistics yet.'}</p>
          ) : (
            <div className="ofm-source-list">
              {sourceStats.map(item => {
                const meta = LANE_META[item.lane as keyof typeof LANE_META]
                const share = periodTotals.tokens > 0 ? item.tokens / periodTotals.tokens : 0
                return (
                  <div className="ofm-source-row is-static" key={item.lane}>
                    <span className={`ofm-source-dot is-${item.lane}`} aria-hidden="true" />
                    <span className="ofm-source-copy">
                      <span><strong>{meta ? (lang === 'zh' ? meta.zh : meta.en) : item.lane}</strong><small>{item.models.size} {lang === 'zh' ? '个模型' : 'models'} · {fullNumber(item.calls, lang)} {lang === 'zh' ? '次调用' : 'calls'}</small></span>
                      <span className="ofm-source-track" aria-hidden="true"><span style={{ width: `${Math.max(4, share * 100)}%` }} /></span>
                    </span>
                    <span className="ofm-source-value">
                      <strong>{compactNumber(item.tokens, lang)}</strong>
                      <small>{Math.round(share * 100)}%</small>
                    </span>
                  </div>
                )
              })}
            </div>
          )}
        </Card>
      </section>

      {stats?.logicalEstimated || stats?.requestFailuresEstimated ? (
        <div className="ofm-inline-banner" role="note">
          <Gauge size={15} />
          <span>{lang === 'zh' ? '部分失败或回合统计来自估算，仅用于观察趋势。' : 'Some failure or turn counts are estimated and intended for trend observation.'}</span>
        </div>
      ) : null}

      <div className="ofm-usage-footnote">
        <Layers3 size={14} />
        <span>{lang === 'zh' ? '统计数据来自本地服务，每 30 秒刷新；刷新失败时保留上次成功数据。' : 'Stats come from your local service and refresh every 30 seconds; stale data stays visible on failure.'}</span>
      </div>
    </div>
  )
}
