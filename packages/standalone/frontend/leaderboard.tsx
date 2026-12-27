import { startTransition, useCallback, useEffect, useMemo, useRef, useState } from 'react'
import type { FormEvent } from 'react'
import {
  Activity, ArrowDown, ArrowDownToLine, ArrowUp, ArrowUpFromLine, BarChart3, Boxes,
  CircleAlert, CircleCheck, Clock3, ExternalLink, Info, LogIn, LogOut, Minus, Network,
  RefreshCw, ShieldCheck, Trash2, TrendingUp, Users, UsersRound, X,
} from './system/icons'
import { Badge, Button, Card, Input, Switch } from './components/ui'
import { t, numLocale } from './i18n.mjs'
import { formatNumber, formatCompact } from './format.mjs'
import {
  LEADERBOARD_PERIODS, avatarTone, leaderboardFilterUrl,
  monogram, nicknameIssue, readLeaderboardFilters, safeHttpUrl, seriesGeometry, sharePercent,
} from './leaderboard-data.mjs'
import type {
  Host, LeaderboardDevice, LeaderboardEntry, LeaderboardMe,
  LeaderboardOverview, LeaderboardPeriod, LeaderboardProfile,
  LeaderboardStatus, LeaderboardTop,
} from './types'
import './leaderboard.css'

type LeaderboardFilters = { period: LeaderboardPeriod }
type AccountForm = { contribute: boolean; public: boolean; nickname: string }
type AuthPhase = 'idle' | 'starting' | 'pending' | 'expired' | 'denied' | 'error'
type AuthPoll = { status: 'pending' | 'ok' | 'expired' | 'denied' | 'idle'; interval?: number; user?: LeaderboardProfile }
type TopState = { key: string; data?: LeaderboardTop; loading: boolean; error: string }
type MeState = { key?: string; data?: LeaderboardMe; loading: boolean; error: string }

const PERIODS = LEADERBOARD_PERIODS as LeaderboardPeriod[]
const PERIOD_KEYS: Record<LeaderboardPeriod, string> = {
  today: 'lb.period.today',
  yesterday: 'lb.period.yesterday',
  week: 'lb.period.week',
  month: 'lb.period.month',
  all: 'lb.period.all',
}
const DEFAULT_FILTERS: LeaderboardFilters = { period: 'today' }
const number = (value: number) => formatNumber(value, numLocale())
const compact = (value: number) => formatCompact(value, numLocale(), { trimTrailingZero: false })
const finite = (value: number | null | undefined) => Number.isFinite(value) ? Number(value) : 0
const percent = (value: number | null | undefined) => `${Math.round(finite(value) * 10) / 10}%`
const shareLabel = (value: number | null | undefined) => `${Math.round(sharePercent(value) * 10) / 10}%`

function when(value?: number | string | null) {
  if (value === null || value === undefined || value === '') return t('lb.common.never')
  const parsed = typeof value === 'number' ? value : Date.parse(value)
  if (!Number.isFinite(parsed)) return '—'
  return new Date(parsed).toLocaleString(numLocale(), { dateStyle: 'medium', timeStyle: 'short' })
}

function requestMessage(reason: unknown, fallback: string) {
  const error = reason as { name?: string; code?: string; status?: number; message?: string } | null
  if (error?.name === 'TimeoutError') return t('lb.error.timeout')
  if (error?.code === 'LEADERBOARD_UNAVAILABLE' || error?.status === 503) return t('lb.error.unavailable')
  const message = typeof error?.message === 'string' ? error.message.trim() : ''
  return message || fallback
}

function entryName(entry: LeaderboardEntry) {
  return entry.nickname?.trim() || entry.name?.trim() || t('lb.common.unknown')
}

function entryKey(entry: LeaderboardEntry) {
  return `${entry.rank}:${entryName(entry)}`
}

function nicknameError(issue: string | null) {
  if (issue === 'short') return t('lb.account.nicknameShort')
  if (issue === 'long') return t('lb.account.nicknameLong')
  if (issue === 'format') return t('lb.account.nicknameFormat')
  return ''
}

function Avatar({ name, size = 'md' }: { name: string; size?: 'sm' | 'md' | 'lg' }) {
  return <span className={`lb-avatar lb-avatar-${size} lb-avatar-tone-${avatarTone(name)}`} aria-hidden="true">{monogram(name)}</span>
}

function Trend({ value }: { value: number | null | undefined }) {
  if (value === null || value === undefined) return <span className="lb-trend is-none" title={t('lb.trend.noneLong')} aria-label={t('lb.trend.noneLong')}>—</span>
  if (value > 0) return <span className="lb-trend is-up" title={t.format('lb.trend.up', { n: number(value) })} aria-label={t.format('lb.trend.up', { n: number(value) })}>
    <ArrowUp size={11} /><span>{number(value)}</span></span>
  if (value < 0) return <span className="lb-trend is-down" title={t.format('lb.trend.down', { n: number(Math.abs(value)) })} aria-label={t.format('lb.trend.down', { n: number(Math.abs(value)) })}>
    <ArrowDown size={11} /><span>{number(Math.abs(value))}</span></span>
  return <span className="lb-trend is-flat" title={t('lb.trend.flat')} aria-label={t('lb.trend.flat')}><Minus size={11} /><span>0</span></span>
}

function LineChart({ values, label, empty }: { values: number[]; label: string; empty: boolean }) {
  const geometry = seriesGeometry(values)
  return <div className={`lb-line-chart${empty ? ' is-empty' : ''}`}>
    <svg viewBox="0 0 320 92" preserveAspectRatio="none" role="img" aria-label={label}>
      <path className="lb-chart-grid" d="M5 69H315M5 46H315M5 23H315" />
      {geometry ? <>
        <path className="lb-chart-area" d={geometry.area} />
        <path className="lb-chart-line" d={geometry.line} />
      </> : null}
    </svg>
    {empty && <span className="lb-chart-empty">{t('lb.hero.noData')}</span>}
  </div>
}

function SplitPanel({ input, output }: { input: number; output: number }) {
  const total = input + output
  const inputPercent = total > 0 ? (input / total) * 100 : 0
  const outputPercent = total > 0 ? (output / total) * 100 : 0
  return <article className="lb-viz lb-viz-split">
    <div className="lb-viz-head"><h3>{t('lb.hero.split')}</h3><span>{t('lb.hero.splitSub')}</span></div>
    <div className={`lb-split-bar${total === 0 ? ' is-empty' : ''}`} aria-hidden="true">
      <span className="lb-split-input" style={{ width: `${inputPercent}%` }} />
      <span className="lb-split-output" style={{ width: `${outputPercent}%` }} />
    </div>
    <div className="lb-split-legend">
      <span><ArrowDownToLine size={12} /><small>{t('lb.hero.input')}</small><strong>{compact(input)}</strong><em>{percent(inputPercent)}</em></span>
      <span><ArrowUpFromLine size={12} /><small>{t('lb.hero.output')}</small><strong>{compact(output)}</strong><em>{percent(outputPercent)}</em></span>
    </div>
  </article>
}

function HeroSkeleton() {
  return <section className="lb-hero lb-skeleton-hero" aria-busy="true">
    <span className="lb-sr-only">{t('lb.loading.ecosystem')}</span>
    <div className="lb-skeleton lb-skeleton-title" />
    <div className="lb-skeleton lb-skeleton-number" />
    <div className="lb-skeleton-grid">{Array.from({ length: 5 }, (_, index) => <span className="lb-skeleton" key={index} />)}</div>
    <div className="lb-skeleton lb-skeleton-chart" />
  </section>
}

function EcosystemHero({ overview, loading, error, onRetry }: {
  overview?: LeaderboardOverview
  loading: boolean
  error: string
  onRetry(): void
}) {
  if (loading && !overview) return <HeroSkeleton />
  if (!overview) return <section className="lb-hero lb-hero-error" aria-labelledby="lb-hero-title">
    <div className="lb-state-icon"><CircleAlert size={28} weight="duotone" /></div>
    <div><span className="lb-kicker">{t('lb.hero.kicker')}</span><h2 id="lb-hero-title">{t('lb.hero.unavailable')}</h2>
      <p>{error || t('lb.hero.unavailableHint')}</p></div>
    <Button variant="outline" onClick={onRetry}><RefreshCw size={14} />{t('lb.common.retry')}</Button>
  </section>

  const today = overview.today
  const trend = overview.trend7d ?? []
  const trendValues = trend.map(point => finite(point.tokens))
  const trendTotal = trendValues.reduce((sum, value) => sum + value, 0)
  const growth = overview.growth30d ?? []
  const growthValues = growth.map(point => finite(point.contributors))
  const growthFirst = growthValues[0] ?? 0
  const growthLast = growthValues[growthValues.length - 1] ?? 0
  const split = overview.split ?? { input: 0, output: 0 }
  const trendAria = t.format('lb.hero.trendAria', { values: trend.map(point => `${point.day} ${number(point.tokens)}`).join('; ') })
  const growthAria = t.format('lb.hero.growthAria', { from: growth[0]?.day ?? '—', to: growth[growth.length - 1]?.day ?? '—', n: number(growthLast) })

  return <section className="lb-hero" aria-labelledby="lb-hero-title">
    <div className="lb-hero-pulse">
      <span className="lb-kicker">{t('lb.hero.kicker')}</span>
      <h2 id="lb-hero-title">{t('lb.hero.title')}</h2>
      <div className="lb-hero-token">
        <span>{t('lb.hero.todayTokens')}</span>
        <strong title={number(finite(today.tokens))}>{compact(finite(today.tokens))}</strong>
        <small>{t.format('lb.hero.tokenExact', { n: number(finite(today.tokens)) })}</small>
      </div>
      <dl className="lb-pulse-grid">
        <div><dt><Users size={13} />{t('lb.hero.public')}</dt><dd>{number(finite(today.publicContributors))}</dd></div>
        <div><dt><ShieldCheck size={13} />{t('lb.hero.anonymous')}</dt><dd>{number(finite(today.anonymousContributors))}</dd></div>
      </dl>
      <p className="lb-hero-stamp"><Clock3 size={12} />{t.format('lb.hero.generated', { time: when(overview.generatedAt) })}</p>
    </div>
    <div className="lb-hero-visuals">
      <article className="lb-viz lb-viz-trend">
        <div className="lb-viz-head"><h3><TrendingUp size={14} />{t('lb.hero.trend7d')}</h3>
          <span>{t.format('lb.hero.trendTotal', { n: compact(trendTotal) })}</span></div>
        <LineChart values={trendValues} label={trendAria} empty={trendTotal === 0} />
        <div className="lb-chart-axis">{trend.map(point => <span key={point.day}>{point.day.slice(5).replace('-', '/')}</span>)}</div>
      </article>
      <SplitPanel input={finite(split.input)} output={finite(split.output)} />
      <article className="lb-viz lb-viz-growth">
        <div className="lb-viz-head"><h3><UsersRound size={14} />{t('lb.hero.growth30d')}</h3>
          <span>{t.format('lb.hero.growthDelta', { n: number(Math.max(0, growthLast - growthFirst)) })}</span></div>
        <LineChart values={growthValues} label={growthAria} empty={growthLast === 0} />
        <div className="lb-growth-foot"><strong>{number(growthLast)}</strong><span>{t('lb.hero.contributors')}</span>
          <small>{growth[0]?.day ?? '—'} <span aria-hidden="true">→</span> {growth[growth.length - 1]?.day ?? '—'}</small></div>
      </article>
    </div>
  </section>
}

function PodiumCard({ entry, mine }: { entry: LeaderboardEntry; mine: boolean }) {
  const name = entryName(entry)
  return <article className={`lb-podium-card lb-podium-rank-${entry.rank}`}>
    <div className="lb-podium-top"><span className="lb-podium-place">#{number(entry.rank)}</span><Trend value={entry.trend} /></div>
    <Avatar name={name} size="lg" />
    <div className="lb-podium-name"><h3>{name}</h3>{mine && <span className="lb-you">{t('lb.board.you')}</span>}</div>
    <div className="lb-podium-tokens"><strong title={number(finite(entry.tokens))}>{compact(finite(entry.tokens))}</strong><small>{t('lb.unit.tokens')}</small></div>
  </article>
}

function BoardRow({ entry, mine }: { entry: LeaderboardEntry; mine: boolean }) {
  const name = entryName(entry)
  return <li className={`lb-row${mine ? ' is-me' : ''}`}>
    <span className="lb-row-rank" data-label={t('lb.col.rank')}>{number(entry.rank)}</span>
    <Avatar name={name} size="sm" />
    <div className="lb-row-name"><strong>{name}</strong>{mine && <span className="lb-you">{t('lb.board.you')}</span>}</div>
    <span className="lb-row-tokens" data-label={t('lb.col.tokens')} title={number(finite(entry.tokens))}>{compact(finite(entry.tokens))}</span>
    <span className="lb-row-trend" data-label={t('lb.col.trend')}><Trend value={entry.trend} /></span>
  </li>
}

function BoardSkeleton() {
  return <div className="lb-board-skeleton" role="status" aria-busy="true">
    <span className="lb-sr-only">{t('lb.loading.board')}</span>
    <div className="lb-skeleton-podium">{Array.from({ length: 3 }, (_, index) => <span className="lb-skeleton" key={index} />)}</div>
    {Array.from({ length: 7 }, (_, index) => <div className="lb-skeleton-row" key={index}><span className="lb-skeleton" /><span className="lb-skeleton" /></div>)}
  </div>
}

function EmptyBoard({ signedIn, contribute, publiclyVisible, onAction }: {
  signedIn: boolean
  contribute: boolean
  publiclyVisible: boolean
  onAction(): void
}) {
  const action = !signedIn ? t('lb.empty.signIn') : !contribute ? t('lb.empty.join') : !publiclyVisible ? t('lb.empty.goPublic') : t('lb.empty.settings')
  return <div className="lb-empty">
    <span className="lb-empty-icon"><Users size={24} weight="duotone" /></span>
    <h3>{t('lb.empty.usersTitle')}</h3><p>{t('lb.empty.usersCopy')}</p>
    <Button variant="outline" onClick={onAction}>{action}</Button>
  </div>
}

function LeaderboardBoard({ filters, top, loading, error, status, me, onFilters, onRetry, onAction }: {
  filters: LeaderboardFilters
  top?: LeaderboardTop
  loading: boolean
  error: string
  status?: LeaderboardStatus
  me?: LeaderboardMe
  onFilters(patch: Partial<LeaderboardFilters>): void
  onRetry(): void
  onAction(): void
}) {
  const entries = top?.entries ?? []
  const signedIn = status?.signedIn === true
  const contribute = status?.user?.contribute === true
  const publiclyVisible = status?.user?.public === true && Boolean(status?.user?.nickname)
  const myRank = me?.public === true && Number.isSafeInteger(me.rank) ? me.rank : null
  const mine = (entry: LeaderboardEntry) => myRank !== null && entry.rank === myRank
  return <Card className="lb-board" aria-busy={loading}>
    <div className="lb-board-head">
      <div><h2>{t('lb.board.title')}</h2><p>{t('lb.board.sub')}</p></div>
      <Badge>{t.format('lb.board.count', { n: number(entries.length) })}</Badge>
    </div>
    <div className="lb-board-controls">
      <div className="lb-tabs" role="group" aria-label={t('lb.tabs.period')}>
        {PERIODS.map(period => <button key={period} type="button" aria-pressed={filters.period === period}
          onClick={() => onFilters({ period })}>{t(PERIOD_KEYS[period])}</button>)}
      </div>
    </div>
    {error && top && <div className="lb-board-error" role="alert"><CircleAlert size={15} /><span>{error}</span>
      <Button variant="ghost" onClick={onRetry}>{t('lb.common.retry')}</Button></div>}
    {loading && !top ? <BoardSkeleton />
      : !top ? <div className="lb-empty"><span className="lb-empty-icon"><CircleAlert size={24} /></span>
        <h3>{t('lb.board.unavailable')}</h3><p>{error || t('lb.board.unavailableHint')}</p>
        <Button variant="outline" onClick={onRetry}><RefreshCw size={14} />{t('lb.common.retry')}</Button></div>
        : entries.length === 0 ? <EmptyBoard signedIn={signedIn} contribute={contribute}
          publiclyVisible={publiclyVisible} onAction={onAction} />
        : <>
          {loading && <span className="lb-refreshing" role="status">{t('lb.loading.board')}</span>}
          <div className="lb-podium">{entries.slice(0, 3).map(entry =>
            <PodiumCard key={entryKey(entry)} entry={entry} mine={mine(entry)} />)}</div>
          {entries.length > 3 && <div className="lb-list-wrap">
            <div className="lb-list-head" aria-hidden="true">
              <span>{t('lb.col.rank')}</span><span /><span>{t('lb.col.contributor')}</span>
              <span>{t('lb.col.tokens')}</span><span>{t('lb.col.trend')}</span>
            </div>
            <ol className="lb-list">
              {entries.slice(3).map(entry => <BoardRow key={entryKey(entry)} entry={entry} mine={mine(entry)} />)}
            </ol>
          </div>}
          <div className="lb-board-foot">
            <span>{t.format('lb.board.showing', { n: number(Math.min(100, entries.length)) })}</span>
            <span>{t.format('lb.board.generated', { time: when(top.generatedAt) })}</span>
            {me?.rank && me.public && <span>{t.format('lb.board.yourRank', { rank: number(me.rank), total: number(me.participants ?? 0) })}</span>}
          </div>
        </>}
  </Card>
}

function PersonalSkeleton() {
  return <Card className="lb-personal" aria-busy="true">
    <span className="lb-sr-only">{t('lb.loading.personal')}</span>
    <div className="lb-skeleton lb-skeleton-title" /><div className="lb-skeleton-grid">{Array.from({ length: 4 }, (_, index) => <span className="lb-skeleton" key={index} />)}</div>
    <div className="lb-skeleton lb-skeleton-chart" />
  </Card>
}

function PersonalPanel({ status, me, period, loading, error, onRetry, onSignIn }: {
  status?: LeaderboardStatus
  me?: LeaderboardMe
  period: LeaderboardPeriod
  loading: boolean
  error: string
  onRetry(): void
  onSignIn(): void
}) {
  if (!status?.signedIn) return <Card className="lb-personal lb-personal-locked" id="lb-personal">
    <span className="lb-empty-icon"><ShieldCheck size={24} weight="duotone" /></span>
    <div><h2>{t('lb.personal.lockedTitle')}</h2><p>{t('lb.personal.lockedCopy')}</p></div>
    <Button variant="outline" onClick={onSignIn}><LogIn size={14} />{t('lb.auth.signIn')}</Button>
  </Card>
  if (loading && !me) return <div id="lb-personal"><PersonalSkeleton /></div>
  if (!me) return <Card className="lb-personal" id="lb-personal"><div className="lb-personal-error">
    <CircleAlert size={18} /><div><h2>{t('lb.personal.unavailable')}</h2><p>{error || t('lb.personal.unavailableHint')}</p></div>
    <Button variant="outline" onClick={onRetry}>{t('lb.common.retry')}</Button></div></Card>

  const personal = me.personal
  const days = personal.days ?? []
  const dayMax = Math.max(1, ...days.map(day => finite(day.tokens)))
  const models = [...(personal.models ?? [])].sort((left, right) => finite(right.tokens) - finite(left.tokens))
  const success = personal.success
  const successText = success.rate === null || success.rate === undefined ? '—' : `${Math.round(finite(success.rate) * 1000) / 10}%`
  const hasUsage = finite(personal.totals?.all?.tokens) > 0 || finite(personal.totals?.all?.requests) > 0
  const periodRows = [
    { id: 'today', label: t('lb.period.today'), total: personal.totals?.today },
    { id: 'week', label: t('lb.period.week'), total: personal.totals?.week },
    { id: 'month', label: t('lb.period.month'), total: personal.totals?.month },
    { id: 'all', label: t('lb.period.all'), total: personal.totals?.all },
  ]

  return <Card className="lb-personal" id="lb-personal">
    <div className="lb-personal-head"><div><span className="lb-kicker">{t('lb.personal.kicker')}</span><h2>{t('lb.personal.title')}</h2>
      <p>{t('lb.personal.sub')}</p></div><div className="lb-personal-badges">
      <Badge tone={me.public ? 'success' : 'neutral'} dot>{me.public ? t('lb.account.publicOn') : t('lb.personal.notRanked')}</Badge>
      <Badge>{t('lb.personal.localOnly')}</Badge></div></div>
    {error && <div className="lb-inline-alert" role="alert"><CircleAlert size={15} /><span>{error}</span>
      <Button variant="ghost" onClick={onRetry}>{t('lb.common.retry')}</Button></div>}
    <div className="lb-personal-rank">
      {me.public ? me.rank ? <span>{t.format('lb.personal.rankFor', { rank: number(me.rank), total: number(me.participants ?? 0), period: t(PERIOD_KEYS[period]) })}</span>
        : <span>{me.rankError ? t('lb.rank.unavailable') : t('lb.rank.noRank')}</span>
        : <span>{t('lb.personal.notRankedLong')}</span>}
      <small>{t.format('lb.personal.asOf', { time: when(personal.asOf), zone: personal.timeZone || 'UTC+8' })}</small>
    </div>
    <div className="lb-personal-totals">
      {periodRows.map(row => <div key={row.id}><span>{row.label}</span><strong title={number(finite(row.total?.tokens))}>{compact(finite(row.total?.tokens))}</strong>
        <small>{t.format('lb.personal.requests', { n: number(finite(row.total?.requests)) })}</small></div>)}
    </div>
    <div className="lb-personal-facts">
      <div><span>{t('lb.personal.success')}</span><strong>{successText}</strong>
        <small>{t.format('lb.personal.successDetail', { calls: number(finite(success.calls)), failed: number(finite(success.failed)) })}</small></div>
      <div><span>{t('lb.personal.topModel')}</span><strong title={personal.topModel?.name ?? undefined}>{personal.topModel?.name ?? '—'}</strong>
        <small>{personal.topModel ? t.format('lb.personal.topDetail', { tokens: compact(finite(personal.topModel.tokens)), calls: number(finite(personal.topModel.calls)) }) : t('lb.personal.noUsage')}</small></div>
      <div><span>{t('lb.personal.topChannel')}</span><strong title={personal.topChannel?.name ?? undefined}>{personal.topChannel?.name ?? '—'}</strong>
        <small>{personal.topChannel ? t.format('lb.personal.topDetail', { tokens: compact(finite(personal.topChannel.tokens)), calls: number(finite(personal.topChannel.calls)) }) : t('lb.personal.noUsage')}</small></div>
    </div>
    {hasUsage && !personal.trustedDays && <p className="lb-inline-note is-warn"><Info size={14} />{t('lb.personal.approximate')}</p>}
    {finite(personal.unknownCalls) > 0 && <p className="lb-inline-note"><Info size={14} />{t.format('lb.personal.unknownCalls', { n: number(finite(personal.unknownCalls)) })}</p>}
    <div className="lb-personal-grid">
      <section className="lb-personal-chart-panel" aria-labelledby="lb-personal-chart-title">
        <div className="lb-viz-head"><h3 id="lb-personal-chart-title"><BarChart3 size={14} />{t('lb.personal.chartTitle')}</h3>
          <span>{t.format('lb.personal.chartSub', { n: number(days.length) })}</span></div>
        <div className="lb-personal-chart-scroll">
          <div className="lb-personal-chart" role="group" aria-label={t.format('lb.personal.chartAria', { from: days[0]?.day ?? '—', to: days[days.length - 1]?.day ?? '—' })}>
            {days.map((day, index) => {
              const height = dayMax > 0 && finite(day.tokens) > 0 ? Math.max(3, (finite(day.tokens) / dayMax) * 100) : 0
              return <div className="lb-personal-day" key={day.day} tabIndex={0} aria-label={t.format('lb.personal.dayAria', { day: day.day, tokens: number(finite(day.tokens)) })}>
                <span className="lb-personal-track"><span className={height ? '' : 'is-zero'} style={{ height: `${height}%` }} /></span>
                <span className="lb-personal-date">{index === 0 || index === days.length - 1 || index % 5 === 0 ? day.day.slice(5).replace('-', '/') : ''}</span>
              </div>
            })}
          </div>
        </div>
        {days.every(day => finite(day.tokens) === 0) && <p className="lb-inline-empty">{t('lb.personal.chartEmpty')}</p>}
      </section>
      <section className="lb-personal-models" aria-labelledby="lb-personal-models-title">
        <div className="lb-viz-head"><h3 id="lb-personal-models-title"><Boxes size={14} />{t('lb.personal.modelsTitle')}</h3>
          <span>{t.format('lb.personal.modelsCount', { n: number(models.length) })}</span></div>
        {models.length === 0 ? <p className="lb-inline-empty">{t('lb.personal.modelsEmpty')}</p>
          : <ul className="lb-model-share">{models.map(model => <li key={model.name}>
            <div><span className="lb-share-name" title={model.name}>{model.name}</span><span>{shareLabel(model.share)}</span></div>
            <span className="lb-model-share-track" aria-hidden="true"><span style={{ width: `${sharePercent(finite(model.share))}%` }} /></span>
            <small>{t.format('lb.personal.modelMeta', { tokens: compact(finite(model.tokens)), calls: number(finite(model.calls)) })}</small>
          </li>)}</ul>}
      </section>
    </div>
    {loading && <span className="lb-refreshing" role="status">{t('lb.loading.personal')}</span>}
  </Card>
}

function DevicePanel({ phase, device, error, onCancel, onRetry }: {
  phase: AuthPhase
  device?: LeaderboardDevice
  error: string
  onCancel(): void
  onRetry(): void
}) {
  if (phase === 'starting') return <div className="lb-device is-starting" role="status">
    <span className="ui-spinner" aria-hidden="true" /><div><strong>{t('lb.auth.starting')}</strong><p>{t('lb.auth.startingHint')}</p></div></div>
  if (phase === 'expired' || phase === 'denied') return <div className="lb-device is-ended" role="alert">
    <CircleAlert size={18} /><div><strong>{phase === 'expired' ? t('lb.auth.expired') : t('lb.auth.denied')}</strong>
      <p>{phase === 'expired' ? t('lb.auth.expiredHint') : t('lb.auth.deniedHint')}</p></div>
    <Button variant="outline" onClick={onRetry}>{t('lb.auth.tryAgain')}</Button></div>
  if (phase === 'error') return <div className="lb-device is-ended" role="alert">
    <CircleAlert size={18} /><div><strong>{t('lb.auth.failed')}</strong><p>{error || t('lb.auth.failedHint')}</p></div>
    <Button variant="outline" onClick={onRetry}>{t('lb.auth.tryAgain')}</Button></div>
  if (!device) return null
  const href = safeHttpUrl(device.verificationUri)
  return <div className="lb-device" role="status">
    <div className="lb-device-head"><div><span>{t('lb.auth.codeLabel')}</span><strong>{device.userCode}</strong></div>
      <span className="lb-device-wait"><span className="status-dot" />{t('lb.auth.waiting')}</span></div>
    <p>{t('lb.auth.codeHint')}</p>
    {href && <code className="lb-device-url">{href}</code>}
    <div className="lb-device-actions">
      {href ? <a className="ui-button ui-button-outline lb-device-link" href={href} target="_blank" rel="noreferrer noopener">
        <ExternalLink size={14} />{t('lb.auth.open')}</a> : <span className="lb-device-link-fallback">{t('lb.auth.openFallback')}</span>}
      <span>{t.format('lb.auth.expires', { time: when(device.expiresAt) })}</span>
      <Button variant="ghost" onClick={onCancel}>{t('lb.auth.cancel')}</Button>
    </div>
  </div>
}

function AccountPanel({ status, statusLoading, statusError, onRetryStatus, form, nicknameInvalid,
  onContribute, onPublic, onNickname, onSave, saving, onLogout, loggingOut,
  onDelete, deleting, confirmDelete, onConfirmDelete, onCancelDelete, authPhase, authDevice,
  authError, onStartLogin, onCancelLogin, accountRef }: {
  status?: LeaderboardStatus
  statusLoading: boolean
  statusError: string
  onRetryStatus(): void
  form: AccountForm
  nicknameInvalid: string | null
  onContribute(next: boolean): void
  onPublic(next: boolean): void
  onNickname(value: string): void
  onSave(event: FormEvent<HTMLFormElement>): void
  saving: boolean
  onLogout(): void
  loggingOut: boolean
  onDelete(): void
  deleting: boolean
  confirmDelete: boolean
  onConfirmDelete(): void
  onCancelDelete(): void
  authPhase: AuthPhase
  authDevice?: LeaderboardDevice
  authError: string
  onStartLogin(): void
  onCancelLogin(): void
  accountRef: React.RefObject<HTMLDivElement | null>
}) {
  const signedIn = status?.signedIn === true
  const configured = status?.configured !== false && status?.localOnly !== true
  const nicknameMessage = nicknameError(nicknameInvalid)
  const publicBlocked = !form.contribute || !form.nickname.trim() || Boolean(nicknameInvalid)
  const saveDisabled = saving || (Boolean(form.nickname) && Boolean(nicknameInvalid)) || (form.public && publicBlocked)
  const publicLabel = form.contribute ? form.public ? t('lb.account.publicOn') : t('lb.account.publicOff') : t('lb.account.anonymous')
  return <Card className="lb-account" id="lb-account" ref={accountRef}>
    <div className="lb-account-head"><div><span className="lb-kicker">{t('lb.account.kicker')}</span>
      <h2>{signedIn ? t('lb.account.title') : t('lb.auth.title')}</h2>
      <p>{signedIn ? t('lb.account.sub') : t('lb.auth.sub')}</p></div>
      {signedIn && <Badge tone={form.contribute ? form.public ? 'success' : 'blue' : 'neutral'} dot>{publicLabel}</Badge>}</div>
    {statusLoading && !status ? <div className="lb-account-skeleton" role="status"><span className="lb-sr-only">{t('lb.loading.account')}</span>
      <span className="lb-skeleton" /><span className="lb-skeleton" /><span className="lb-skeleton" /></div> : null}
    {statusError && !status && <div className="lb-inline-alert" role="alert"><CircleAlert size={15} /><span>{statusError}</span>
      <Button variant="ghost" onClick={onRetryStatus}>{t('lb.common.retry')}</Button></div>}
    {statusError && status && <div className="lb-inline-alert" role="alert"><CircleAlert size={15} /><span>{statusError}</span>
      <Button variant="ghost" onClick={onRetryStatus}>{t('lb.common.retry')}</Button></div>}
    {status?.configured === false && <p className="lb-inline-note"><Info size={14} />{t('lb.account.notConfigured')}</p>}
    {status?.localOnly && <p className="lb-inline-note"><Info size={14} />{t('lb.account.localOnly')}</p>}
    {!signedIn ? <div className="lb-signed-out">
      {authPhase === 'idle' ? <div className="lb-sign-in-cta">
        <p>{t('lb.auth.copy')}</p>
        <Button onClick={onStartLogin} disabled={!configured}>
          <LogIn size={15} />{t('lb.auth.signIn')}</Button>
      </div> : null}
      {authPhase === 'pending' && authError && <div className="lb-inline-alert" role="alert"><CircleAlert size={15} /><span>{authError}</span></div>}
      <DevicePanel phase={authPhase} device={authDevice} error={authError} onCancel={onCancelLogin} onRetry={onStartLogin} />
      <p className="lb-security-note"><ShieldCheck size={14} />{t('lb.auth.security')}</p>
    </div> : <div className="lb-sharing">
      <div className="lb-account-user"><Avatar name={form.nickname || t('lb.account.member')} />
        <div><strong>{form.nickname || t('lb.account.member')}</strong><small>{status?.user?.createdAt ? t.format('lb.account.joined', { time: when(status.user.createdAt) }) : t('lb.auth.signedIn')}</small></div>
        <Badge>{publicLabel}</Badge></div>
      <form className="lb-consent-form" onSubmit={onSave}>
        <div className="lb-switch-row">
          <div><strong>{t('lb.account.contribute')}</strong><p id="lb-contribute-hint">{t('lb.account.contributeHint')}</p></div>
          <Switch checked={form.contribute} disabled={saving} aria-label={t('lb.account.contribute')}
            aria-describedby="lb-contribute-hint" onCheckedChange={onContribute} />
        </div>
        <div className="lb-switch-row">
          <div><strong>{t('lb.account.public')}</strong><p id="lb-public-hint">{publicBlocked ? t('lb.account.publicBlocked') : t('lb.account.publicHint')}</p></div>
          <Switch checked={form.public} disabled={saving || (!form.public && publicBlocked)} aria-label={t('lb.account.public')}
            aria-describedby="lb-public-hint" onCheckedChange={onPublic} />
        </div>
        <label className="lb-field"><span>{t('lb.account.nickname')}</span>
          <Input value={form.nickname} disabled={saving} autoComplete="nickname" spellCheck={false}
            placeholder={t('lb.account.nicknamePlaceholder')} aria-invalid={Boolean(nicknameInvalid) || undefined}
            aria-describedby="lb-nickname-hint" onChange={event => onNickname(event.target.value)} />
          <small id="lb-nickname-hint" className={nicknameInvalid ? 'is-invalid' : undefined}>
            {nicknameInvalid && (form.nickname || form.public) ? nicknameMessage : t('lb.account.nicknameHint')}</small>
        </label>
        <div className="lb-form-actions"><Button type="submit" busy={saving} disabled={saveDisabled}>
          {saving ? t('lb.account.saving') : t('lb.account.save')}</Button>
        </div>
      </form>
      {status?.lastError && <div className="lb-inline-alert" role="alert"><CircleAlert size={15} />
        <span>{t.format('lb.account.lastError', { message: status.lastError.message })}</span></div>}
      <div className="lb-account-actions">
        <Button variant="ghost" onClick={onLogout} busy={loggingOut} disabled={deleting}>
          <LogOut size={14} />{loggingOut ? t('lb.account.loggingOut') : t('lb.account.logout')}</Button>
      </div>
      <div className="lb-danger">
        <div><strong>{t('lb.account.delete')}</strong><p>{t('lb.account.deleteHint')}</p></div>
        {confirmDelete ? <div className="lb-delete-confirm" role="group" aria-labelledby="lb-delete-question">
          <p id="lb-delete-question">{t('lb.account.deleteConfirm')}</p>
          <div><Button variant="outline" className="lb-danger-button" busy={deleting} onClick={onConfirmDelete}>
            <Trash2 size={14} />{deleting ? t('lb.account.deleting') : t('lb.account.confirmDelete')}</Button>
            <Button variant="ghost" onClick={onCancelDelete} disabled={deleting}>{t('lb.common.cancel')}</Button></div>
        </div> : <Button variant="outline" className="lb-danger-button" onClick={onDelete} disabled={deleting}>
          <Trash2 size={14} />{t('lb.account.deleteAction')}</Button>}
      </div>
    </div>}
  </Card>
}

function RankDock({ status, me, period, loading, error, onRetry, onOpen }: {
  status?: LeaderboardStatus
  me?: LeaderboardMe
  period: LeaderboardPeriod
  loading: boolean
  error: string
  onRetry(): void
  onOpen(): void
}) {
  if (!status?.signedIn || loading) return null
  if (me?.public && me.rank !== null && me.rank !== undefined && me.rank <= 100) return null
  const name = status.user?.nickname?.trim() || t('lb.account.member')
  return <aside className="lb-rank-dock" aria-live="polite">
    <Avatar name={name} />
    <div className="lb-rank-copy"><span>{t.format('lb.rank.kickerFor', { period: t(PERIOD_KEYS[period]) })}</span>
      {error ? <strong>{t('lb.rank.unavailable')}</strong>
        : !me ? <strong>{t('lb.rank.loading')}</strong>
          : !me.public ? <strong>{t('lb.rank.notPublic')}</strong>
            : me.rankError ? <strong>{t('lb.rank.unavailable')}</strong>
              : me.rank === null || me.rank === undefined ? <strong>{t('lb.rank.noRank')}</strong>
              : <strong>{t.format('lb.rank.position', { rank: number(me.rank), total: number(me.participants ?? 0) })}</strong>}
      </div>
    {error ? <Button variant="ghost" onClick={onRetry}>{t('lb.common.retry')}</Button> : null}
    <Button variant="outline" onClick={onOpen}>{t('lb.rank.open')}</Button>
  </aside>
}

export function Leaderboard({ host, active }: { host: Host; active: boolean }) {
  const [filters, setFilters] = useState<LeaderboardFilters>(() => readLeaderboardFilters(window.location.search) as LeaderboardFilters)
  const [reload, setReload] = useState(0)
  const [status, setStatus] = useState<LeaderboardStatus>()
  const [statusLoading, setStatusLoading] = useState(true)
  const [statusError, setStatusError] = useState('')
  const [overview, setOverview] = useState<LeaderboardOverview>()
  const [overviewLoading, setOverviewLoading] = useState(true)
  const [overviewError, setOverviewError] = useState('')
  const [topState, setTopState] = useState<TopState>({ key: '', loading: true, error: '' })
  const [meState, setMeState] = useState<MeState>({ loading: false, error: '' })
  const [form, setForm] = useState<AccountForm>({ contribute: false, public: false, nickname: '' })
  const [formDirty, setFormDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [loggingOut, setLoggingOut] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [authPhase, setAuthPhase] = useState<AuthPhase>('idle')
  const [authDevice, setAuthDevice] = useState<LeaderboardDevice>()
  const [authError, setAuthError] = useState('')
  const [message, setMessage] = useState('')
  const [actionError, setActionError] = useState('')
  const accountRef = useRef<HTMLDivElement>(null)
  const topKey = filters.period
  const meKey = filters.period
  const signedIn = status?.signedIn === true
  const nicknameInvalid = form.nickname ? nicknameIssue(form.nickname) : null

  useEffect(() => {
    const pop = () => setFilters(readLeaderboardFilters(window.location.search) as LeaderboardFilters)
    window.addEventListener('popstate', pop)
    return () => window.removeEventListener('popstate', pop)
  }, [])

  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    setStatusLoading(true)
    host.request<LeaderboardStatus>('/leaderboard/status', undefined, 15000, controller.signal)
      .then(value => { if (!controller.signal.aborted) { setStatus(value); setStatusError('') } })
      .catch(reason => { if (!controller.signal.aborted) setStatusError(requestMessage(reason, t('lb.error.status'))) })
      .finally(() => { if (!controller.signal.aborted) setStatusLoading(false) })
    return () => controller.abort()
  }, [active, host, reload])

  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    setOverviewLoading(true)
    host.request<LeaderboardOverview>('/leaderboard/overview', undefined, 20000, controller.signal)
      .then(value => { if (!controller.signal.aborted) { setOverview(value); setOverviewError('') } })
      .catch(reason => { if (!controller.signal.aborted) setOverviewError(requestMessage(reason, t('lb.error.overview'))) })
      .finally(() => { if (!controller.signal.aborted) setOverviewLoading(false) })
    return () => controller.abort()
  }, [active, host, reload])

  useEffect(() => {
    if (!active) return
    const controller = new AbortController()
    setTopState(previous => previous.key === topKey
      ? { ...previous, loading: true, error: '' }
      : { key: topKey, loading: true, error: '' })
    const query = new URLSearchParams({ period: filters.period })
    host.request<LeaderboardTop>(`/leaderboard/top?${query.toString()}`, undefined, 20000, controller.signal)
      .then(value => { if (!controller.signal.aborted) setTopState({ key: topKey, data: value, loading: false, error: '' }) })
      .catch(reason => { if (!controller.signal.aborted) setTopState(previous => ({
        key: topKey, data: previous.key === topKey ? previous.data : undefined,
        loading: false, error: requestMessage(reason, t('lb.error.board')),
      })) })
    return () => controller.abort()
  }, [active, filters.period, host, reload, topKey])

  useEffect(() => {
    if (!active || !signedIn) { setMeState({ loading: false, error: '' }); return }
    const controller = new AbortController()
    setMeState(previous => previous.key === meKey
      ? { ...previous, loading: true, error: '' }
      : { key: meKey, loading: true, error: '' })
    const query = new URLSearchParams({ period: filters.period })
    host.request<LeaderboardMe>(`/leaderboard/me?${query.toString()}`, undefined, 20000, controller.signal)
      .then(value => { if (!controller.signal.aborted) setMeState({ key: meKey, data: value, loading: false, error: '' }) })
      .catch(reason => { if (!controller.signal.aborted) setMeState({ key: meKey, loading: false, error: requestMessage(reason, t('lb.error.personal')) }) })
    return () => controller.abort()
  }, [active, filters.period, host, meKey, reload, signedIn])

  useEffect(() => {
    if (!status?.signedIn) {
      setForm({ contribute: false, public: false, nickname: '' })
      setFormDirty(false)
      return
    }
    if (!status.user || formDirty) return
    setForm({ contribute: Boolean(status.user.contribute), public: Boolean(status.user.public), nickname: status.user.nickname ?? '' })
  }, [status?.signedIn, status?.user?.contribute, status?.user?.public, status?.user?.nickname, formDirty])

  useEffect(() => {
    if (!status?.device) return
    const device = status.device
    setAuthDevice(previous => previous?.userCode === device.userCode ? { ...previous, ...device } : device)
    setAuthPhase(previous => previous === 'idle' || previous === 'starting' ? 'pending' : previous)
    setAuthError('')
  }, [status?.device?.userCode, status?.device?.expiresAt, status?.device?.interval, status?.device?.verificationUri])

  useEffect(() => {
    if (!active || authPhase !== 'pending' || !authDevice) return
    let cancelled = false
    let timer: number | undefined
    const wait = () => Math.max(3, Number(authDevice.interval) || 5) * 1000
    const poll = async () => {
      if (cancelled) return
      if (Date.now() >= authDevice.expiresAt) {
        setAuthDevice(undefined)
        setAuthPhase('expired')
        return
      }
      if (document.hidden) { timer = window.setTimeout(poll, wait()); return }
      try {
        const result = await host.request<AuthPoll>('/leaderboard/auth/poll', undefined, 15000)
        if (cancelled) return
        if (result.status === 'ok') {
          setAuthDevice(undefined)
          setAuthPhase('idle')
          setAuthError('')
          if (result.user) setStatus(previous => previous ? { ...previous, signedIn: true, user: result.user ?? null, device: null } : previous)
          setMessage(t('lb.auth.success'))
          setReload(value => value + 1)
        } else if (result.status === 'pending') {
          timer = window.setTimeout(poll, Math.max(3, Number(result.interval) || Number(authDevice.interval) || 5) * 1000)
        } else {
          setAuthDevice(undefined)
          setAuthPhase(result.status)
        }
      } catch (reason) {
        if (!cancelled) {
          setAuthPhase('error')
          setAuthError(requestMessage(reason, t('lb.error.authPoll')))
        }
      }
    }
    timer = window.setTimeout(poll, wait())
    return () => { cancelled = true; window.clearTimeout(timer) }
  }, [active, authDevice?.expiresAt, authDevice?.interval, authDevice?.userCode, authPhase, host])

  useEffect(() => {
    if (!active) return
    const timer = window.setInterval(() => { if (!document.hidden) setReload(value => value + 1) }, 60000)
    return () => window.clearInterval(timer)
  }, [active])

  const changeFilters = useCallback((patch: Partial<LeaderboardFilters>) => {
    const next = { ...filters, ...patch }
    const url = leaderboardFilterUrl(window.location.href, next)
    if (url.href !== window.location.href) history.replaceState(history.state, '', url)
    startTransition(() => setFilters(next))
  }, [filters])

  const refresh = useCallback(() => {
    setMessage('')
    setActionError('')
    setReload(value => value + 1)
  }, [])

  const focusAccount = useCallback((focus = true) => {
    const target = accountRef.current
    if (!target) return
    const behavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
    target.scrollIntoView({ block: 'start', behavior })
    if (focus) window.setTimeout(() => target.querySelector<HTMLElement>('button, input')?.focus({ preventScroll: true }), 0)
  }, [])

  const startLogin = async () => {
    if (authPhase === 'starting' || authPhase === 'pending' || status?.configured === false || status?.localOnly) return
    setAuthPhase('starting')
    setAuthError('')
    setMessage('')
    try {
      const device = await host.request<LeaderboardDevice>('/leaderboard/auth/start', {}, 20000)
      setAuthDevice(device)
      setAuthPhase('pending')
    } catch (reason) {
      setAuthPhase('error')
      setAuthError(requestMessage(reason, t('lb.error.authStart')))
    }
  }

  const cancelLogin = async () => {
    setAuthError('')
    try {
      await host.request('/leaderboard/auth/cancel', {}, 15000)
      setAuthDevice(undefined)
      setAuthPhase('idle')
    } catch (reason) {
      setAuthError(requestMessage(reason, t('lb.error.authCancel')))
    }
  }

  const updateContribute = (next: boolean) => {
    setFormDirty(true)
    setForm(current => ({ ...current, contribute: next, public: next ? current.public : false }))
  }

  const updatePublic = (next: boolean) => {
    setFormDirty(true)
    setForm(current => ({ ...current, public: next }))
  }

  const updateNickname = (nickname: string) => {
    setFormDirty(true)
    setForm(current => ({ ...current, nickname }))
  }

  const saveConsent = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault()
    if (saving) return
    const nickname = form.nickname.trim()
    const issue = form.nickname ? nicknameIssue(form.nickname) : null
    if ((form.nickname && issue) || (form.public && (!form.contribute || issue || !nickname))) {
      setActionError(nicknameError(issue) || t('lb.account.publicBlocked'))
      return
    }
    setSaving(true)
    setActionError('')
    setMessage('')
    try {
      const result = await host.request<{ user: LeaderboardProfile }>('/leaderboard/consent', {
        contribute: form.contribute,
        public: form.contribute ? form.public : false,
        nickname: nickname || null,
      }, 20000)
      setStatus(previous => previous ? { ...previous, user: result.user } : previous)
      setForm({ contribute: Boolean(result.user.contribute), public: Boolean(result.user.public), nickname: result.user.nickname ?? '' })
      setFormDirty(false)
      setMessage(t('lb.account.saved'))
      setReload(value => value + 1)
    } catch (reason) {
      setActionError(requestMessage(reason, t('lb.error.consent')))
    } finally {
      setSaving(false)
    }
  }

  const logout = async () => {
    if (loggingOut || deleting) return
    setLoggingOut(true)
    setActionError('')
    setMessage('')
    try {
      await host.request('/leaderboard/logout', {}, 15000)
      setStatus(previous => previous ? { ...previous, signedIn: false, user: null, device: null } : previous)
      setMeState({ loading: false, error: '' })
      setAuthDevice(undefined)
      setAuthPhase('idle')
      setConfirmDelete(false)
      setMessage(t('lb.account.loggedOut'))
      setReload(value => value + 1)
    } catch (reason) {
      setActionError(requestMessage(reason, t('lb.error.logout')))
    } finally {
      setLoggingOut(false)
    }
  }

  const deleteData = async () => {
    if (deleting || loggingOut) return
    setDeleting(true)
    setActionError('')
    setMessage('')
    try {
      await host.request('/leaderboard/delete', {}, 30000)
      setStatus(previous => previous ? {
        ...previous, signedIn: false, user: null, device: null, lastError: null,
      } : previous)
      setMeState({ loading: false, error: '' })
      setAuthDevice(undefined)
      setAuthPhase('idle')
      setConfirmDelete(false)
      setForm({ contribute: false, public: false, nickname: '' })
      setFormDirty(false)
      setMessage(t('lb.account.deleted'))
      setReload(value => value + 1)
    } catch (reason) {
      setActionError(requestMessage(reason, t('lb.error.delete')))
    } finally {
      setDeleting(false)
    }
  }

  const join = () => {
    focusAccount(false)
    if (!signedIn && status?.configured !== false && !status?.localOnly) void startLogin()
  }

  const openRank = () => {
    if (meState.data?.public) {
      const behavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth'
      document.getElementById('lb-personal')?.scrollIntoView({ block: 'start', behavior })
      return
    }
    focusAccount()
  }

  if (!active) return null
  const top = topState.key === topKey ? topState.data : undefined
  const topError = topState.key === topKey ? topState.error : ''
  const topLoading = topState.key !== topKey || topState.loading
  const currentMe = meState.key === meKey ? meState : undefined
  const me = signedIn ? currentMe?.data : undefined
  const meLoading = signedIn && !me && (!currentMe || currentMe.loading)
  const meError = signedIn ? currentMe?.error ?? '' : ''
  const stale = Boolean(overview?.stale || top?.stale)
  const publicDegraded = Boolean(overviewError || topError)
  const publicUnavailable = Boolean((overviewError && !overview) || (topError && !top))
  const refreshing = statusLoading || overviewLoading || topLoading || meLoading
  const showRankDock = signedIn && !meLoading && (Boolean(meError) || !me || !me.public || me.rank === null || me.rank === undefined || me.rank > 100)
  const staleTime = top?.fetchedAt || overview?.fetchedAt
    || (top?.generatedAt && Date.parse(top.generatedAt)) || overview?.generatedAt
  const serviceTone = stale || publicDegraded ? 'warning' : !status || status.configured === false ? 'neutral' : 'success'
  const serviceLabel = stale ? t('lb.status.stale')
    : publicUnavailable ? t('lb.status.unavailable')
      : publicDegraded ? t('lb.status.degraded')
        : !status ? statusError ? t('lb.status.unknown') : t('lb.status.connecting')
          : status.configured === false ? t('lb.status.notConfigured') : t('lb.status.live')

  return <div className={`lb-page${showRankDock ? ' has-rank-dock' : ''}`} data-testid="leaderboard-ready">
    <header className="dashboard-heading lb-heading">
      <div><div className="heading-eyebrow">{t('lb.eyebrow')}</div><h1>{t('lb.title')}</h1><p>{t('lb.sub')}</p></div>
      <div className="lb-head-actions"><Badge tone={serviceTone} dot>{serviceLabel}</Badge>
        <Button variant="outline" busy={refreshing} onClick={refresh}>
          <RefreshCw size={15} className={refreshing ? 'spinning' : ''} />{refreshing ? t('lb.refreshing') : t('lb.refresh')}</Button></div>
    </header>
    {message && <p className="lb-feedback" role="status"><CircleCheck size={14} />{message}</p>}
    {actionError && <div className="channel-error" role="alert"><CircleAlert size={16} /><span>{actionError}</span>
      <Button variant="ghost" aria-label={t('lb.common.dismiss')} onClick={() => setActionError('')}><X size={14} /></Button></div>}
    {stale && <div className="lb-stale-banner" role="status"><Clock3 size={18} />
      <div><strong>{t('lb.stale.title')}</strong><p>{t.format('lb.stale.detail', { time: when(staleTime) })}</p></div>
      <Button variant="ghost" onClick={refresh}>{t('lb.common.retry')}</Button></div>}
    <EcosystemHero overview={overview} loading={overviewLoading} error={overviewError} onRetry={refresh} />
    {overviewError && overview && <div className="lb-inline-alert" role="alert"><CircleAlert size={15} /><span>{overviewError}</span>
      <Button variant="ghost" onClick={refresh}>{t('lb.common.retry')}</Button></div>}
    <LeaderboardBoard filters={filters} top={top} loading={topLoading} error={topError} status={status} me={me}
      onFilters={changeFilters} onRetry={refresh} onAction={join} />
    <div className="lb-lower">
      <PersonalPanel status={status} me={me} period={filters.period} loading={meLoading} error={meError}
        onRetry={refresh} onSignIn={join} />
      <AccountPanel status={status} statusLoading={statusLoading} statusError={statusError} onRetryStatus={refresh}
        form={form} nicknameInvalid={nicknameInvalid} onContribute={updateContribute} onPublic={updatePublic}
        onNickname={updateNickname} onSave={saveConsent} saving={saving}
        onLogout={logout} loggingOut={loggingOut} onDelete={() => { setConfirmDelete(true); setActionError('') }}
        deleting={deleting} confirmDelete={confirmDelete} onConfirmDelete={deleteData}
        onCancelDelete={() => setConfirmDelete(false)} authPhase={authPhase} authDevice={authDevice} authError={authError}
        onStartLogin={startLogin} onCancelLogin={cancelLogin} accountRef={accountRef} />
    </div>
    <div className="lb-footnotes">
      <p>{t('lb.footnote.privacy')}</p>
      <p>{t('lb.footnote.ranking')}</p>
      <p>{t('lb.footnote.time')}</p>
    </div>
    <RankDock status={status} me={me} period={filters.period} loading={meLoading || !signedIn} error={meError}
      onRetry={refresh} onOpen={openRank} />
  </div>
}
