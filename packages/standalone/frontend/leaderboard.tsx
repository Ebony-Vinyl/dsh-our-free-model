import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react'
import type { FormEvent, ReactNode } from 'react'
import {
  ArrowDown, ArrowUp, Check, CircleAlert, CircleCheck, Clock3, Copy, ExternalLink,
  Info, LogIn, LogOut, RefreshCw, ShieldCheck, Trash2, Trophy, Users, X,
} from './system/icons'
import { Badge, Button, Card, Input, SegmentedControl, Switch } from './components/ui'
import { useModalDialog } from './components/interaction/hooks'
import { useAnimatedNumber } from './motion/hooks'
import { t, numLocale } from './i18n.mjs'
import { formatNumber, formatCompact } from './format.mjs'
import { management } from './management'
import { LEADERBOARD_PERIODS, createLeaderboardSession, leaderboardName, leaderboardNicknameIssue, leaderboardRows } from '../../../src/leaderboard-session.js'
import type { LeaderboardFailure, LeaderboardLogin, LeaderboardPart, LeaderboardPeriod, LeaderboardState } from '../../../src/leaderboard-session.js'
import {
  avatarTone, leaderboardPeriodUrl, monogram, readLeaderboardPeriod, safeHttpUrl, seriesGeometry, sharePercent,
} from './leaderboard-data.mjs'
import type { Host, LeaderboardEntry, LeaderboardOverview, LeaderboardRank, LeaderboardTop } from './types'
import './leaderboard.css'

type Session = ReturnType<typeof createLeaderboardSession>
type Maybe = number | null | undefined
type Part<T> = Omit<LeaderboardPart, 'data'> & { data: T | null }

// Outlives the page, so opening it again cannot shorten a rate limit.
const rateLimits = new Map<string, number>()

const known = (value: Maybe): value is number => typeof value === 'number' && Number.isFinite(value)
const exact = (value: Maybe) => known(value) ? formatNumber(value, numLocale()) : '—'
const compact = (value: Maybe) => known(value) ? formatCompact(value, numLocale(), { trimTrailingZero: false }) : '—'
const periodName = (period: LeaderboardPeriod) => t(`lb.period.${period}`)

function when(value: string | null) {
  const at = Date.parse(value ?? '')
  return Number.isFinite(at) ? new Date(at).toLocaleString(numLocale(), { dateStyle: 'medium', timeStyle: 'short' }) : '—'
}

const failureText = (failure: LeaderboardFailure) => t(`lb.error.${failure.kind}`)

/** By contract a 409 means nothing was deleted. Without a clear answer the outcome is unknown. */
function deleteText(failure: LeaderboardFailure) {
  if (failure.kind === 'conflict') return t('lb.delete.changed')
  const unsure = ['timeout', 'unavailable', 'unauthorized', 'unknown'].includes(failure.kind)
  return t.format(unsure ? 'lb.delete.unconfirmed' : 'lb.delete.failed', { reason: failureText(failure) })
}

/** Settings errors carry the service's own wording, which names the rule that failed. */
function actionText({ action, failure }: NonNullable<LeaderboardState['actionError']>) {
  if (action === 'delete') return deleteText(failure)
  if (action === 'logout') return `${t('lb.error.logout')} ${failureText(failure)}`
  if (action === 'cancel') return `${t('lb.error.authCancel')} ${failureText(failure)}`
  const detail = failure.message && ['invalid', 'conflict'].includes(failure.kind)
    ? t.format('lb.error.server', { message: failure.message }) : failureText(failure)
  return `${t('lb.error.settings')} ${detail}`
}

/** Seconds until `at`, ticking only while there is something left to count. */
function useSecondsUntil(at: number | null) {
  const [now, setNow] = useState(Date.now)
  const left = at === null ? 0 : Math.max(0, Math.ceil((at - now) / 1000))
  useEffect(() => {
    if (at === null) return
    setNow(Date.now())
    const timer = window.setInterval(() => {
      setNow(Date.now())
      if (Date.now() >= at) window.clearInterval(timer)
    }, 1000)
    return () => window.clearInterval(timer)
  }, [at])
  return left
}

function CountUp({ value }: { value: number }) {
  const format = useCallback((next: number) => compact(Math.round(next)), [])
  const ref = useAnimatedNumber<HTMLSpanElement>(value, { format, duration: 700 })
  return <span ref={ref} title={exact(value)} aria-label={exact(value)} />
}

function RetryButton({ failure, onRetry }: { failure: LeaderboardFailure | null; onRetry(): void }) {
  const left = useSecondsUntil(failure?.retryAt ?? null)
  return <Button variant="outline" disabled={left > 0} onClick={onRetry}>
    <RefreshCw size={14} />{left > 0 ? t.format('lb.common.retryIn', { n: left }) : t('lb.common.retry')}</Button>
}

function ActionAlert({ error, onDismiss }: { error: NonNullable<LeaderboardState['actionError']>; onDismiss(): void }) {
  const left = useSecondsUntil(error.failure.retryAt)
  return <div className="lb-alert" role="alert"><CircleAlert size={16} />
    <span>{actionText(error)}{left > 0 && ` ${t.format('lb.common.retryIn', { n: left })}`}</span>
    <Button variant="ghost" size="icon" aria-label={t('lb.common.dismiss')} onClick={onDismiss}><X size={14} /></Button></div>
}

function Alert({ failure, onRetry }: { failure: LeaderboardFailure; onRetry(): void }) {
  return <div className="lb-alert" role="alert"><CircleAlert size={16} /><span>{failureText(failure)}</span>
    <RetryButton failure={failure} onRetry={onRetry} /></div>
}

/** Nothing to show for a block: it failed, or a switch interrupted it. */
function Unavailable({ title, failure, onRetry }: { title: string; failure: LeaderboardFailure | null; onRetry(): void }) {
  return <div className="lb-empty" role={failure ? 'alert' : undefined}><CircleAlert size={24} /><h3>{title}</h3>
    {failure && <p>{failureText(failure)}</p>}<RetryButton failure={failure} onRetry={onRetry} /></div>
}

function Skeleton({ label, rows }: { label: string; rows: number }) {
  return <div className="lb-skeletons" role="status" aria-busy="true"><span className="lb-sr-only">{label}</span>
    {Array.from({ length: rows }, (_, index) => <span className="lb-skeleton" key={index} />)}</div>
}

function Avatar({ name }: { name: string }) {
  return <span className={`lb-avatar lb-avatar-tone-${avatarTone(name)}`} aria-hidden="true">{monogram(name)}</span>
}

function Trend({ value }: { value: number | null }) {
  const label = value === null ? t('lb.trend.none') : value === 0 ? t('lb.trend.flat')
    : t.format(value > 0 ? 'lb.trend.up' : 'lb.trend.down', { n: exact(Math.abs(value)) })
  const tone = value === null ? 'is-none' : value > 0 ? 'is-up' : value < 0 ? 'is-down' : 'is-flat'
  return <span className={`lb-trend ${tone}`} title={label} aria-label={label} role="img">
    {value === null ? '—' : value === 0 ? '0' : <>{value > 0 ? <ArrowUp size={12} /> : <ArrowDown size={12} />}{exact(Math.abs(value))}</>}
  </span>
}

// ── signed out ───────────────────────────────────────────────────────────────

function Scope() {
  return <section className="lb-scope" aria-labelledby="lb-scope-title"><h3 id="lb-scope-title"><ShieldCheck size={15} />{t('lb.scope.title')}</h3>
    <ul><li>{t('lb.scope.collect')}</li><li>{t('lb.scope.public')}</li><li>{t('lb.scope.never')}</li><li>{t('lb.scope.leave')}</li></ul></section>
}

function LoginCode({ login, session, copy }: { login: LeaderboardLogin; session: Session; copy(value: string): Promise<void> }) {
  const [copied, setCopied] = useState<'' | 'done' | 'failed'>('')
  const left = useSecondsUntil(login.deadline)
  const retry = useSecondsUntil(login.retryAt)
  useEffect(() => {
    if (copied !== 'done') return
    const timer = window.setTimeout(() => setCopied(''), 2000)
    return () => window.clearTimeout(timer)
  }, [copied])
  const device = login.device
  if (!device) return null
  const href = safeHttpUrl(device.verificationUri)
  return <div className="lb-device">
    <span className="lb-label" id="lb-code-label">{t('lb.auth.codeLabel')}</span>
    <code className="lb-code" aria-labelledby="lb-code-label">{device.userCode}</code>
    <div className="lb-actions">
      <Button variant="outline" onClick={() => { copy(device.userCode).then(() => setCopied('done'), () => setCopied('failed')) }}>
        {copied === 'done' ? <Check size={14} /> : <Copy size={14} />}{copied === 'done' ? t('lb.auth.copied') : t('lb.auth.copyCode')}</Button>
      {href ? <a className="ui-button ui-button-default" href={href} target="_blank" rel="noreferrer noopener">
        <ExternalLink size={14} />{t('lb.auth.open')}</a> : <span>{t('lb.auth.openFallback')}</span>}
    </div>
    {copied === 'failed' && <p className="lb-note is-error" role="alert">{t('lb.auth.copyFailed')}</p>}
    <p className="lb-note">{t('lb.auth.codeHint')}</p>
    <div className="lb-device-foot">
      <span role="status">{login.error && retry > 0
        ? t.format(login.error.kind === 'rateLimited' ? 'lb.auth.limited' : 'lb.auth.retrying', { n: retry }) : t('lb.auth.waiting')}</span>
      <span className="lb-mono"><Clock3 size={13} />{t.format('lb.auth.remaining', { time: `${Math.floor(left / 60)}:${String(left % 60).padStart(2, '0')}` })}</span>
      <Button variant="ghost" onClick={() => void session.cancelLogin()}>{t('lb.auth.cancel')}</Button>
    </div>
  </div>
}

function LoginEnded({ login, session }: { login: LeaderboardLogin; session: Session }) {
  const left = useSecondsUntil(login.retryAt)
  const hint = login.error ? failureText(login.error) : t(`lb.auth.${login.phase}Hint`)
  return <div className="lb-ended"><div role="alert"><strong>{t(`lb.auth.${login.phase}`)}</strong><p>{hint}</p></div>
    <Button disabled={left > 0} onClick={() => void session.startLogin()}>
      {left > 0 ? t.format('lb.common.retryIn', { n: left }) : t('lb.auth.again')}</Button></div>
}

function SignedOut({ state, session, copy }: { state: LeaderboardState; session: Session; copy(value: string): Promise<void> }) {
  const { login } = state
  const starting = login.phase === 'starting'
  return <Card className="lb-gate">
    <div className="lb-gate-main"><Trophy size={26} weight="duotone" /><h2>{t('lb.gate.title')}</h2><p>{t('lb.gate.copy')}</p>
      <p className="lb-callout"><Info size={15} /><span>{t('lb.auth.sameAccount')}</span></p>
      {login.phase === 'waiting' ? <LoginCode key={login.device?.userCode} login={login} session={session} copy={copy} />
        : login.phase === 'idle' || starting ? <Button size="lg" busy={starting} disabled={state.busy !== ''} onClick={() => void session.startLogin()}>
          {!starting && <LogIn size={15} />}{starting ? t('lb.auth.starting') : t('lb.auth.signIn')}</Button>
          : <LoginEnded login={login} session={session} />}
      <p className="lb-note">{t('lb.auth.security')}</p></div>
    <Scope />
  </Card>
}

// ── contributing ─────────────────────────────────────────────────────────────

/** Data is off the page while access is being checked or changed. */
const checking = (state: LeaderboardState) => state.loading || state.busy !== ''

function RankCard({ state, onRetry }: { state: LeaderboardState; onRetry(): void }) {
  const { data, loading, error } = state.rank as Part<LeaderboardRank>
  let body: ReactNode
  if (!data) body = loading || checking(state) ? <Skeleton label={t('lb.loading.rank')} rows={1} />
    : <Unavailable title={t('lb.rank.unavailable')} failure={error} onRetry={onRetry} />
  else if (!data.public) {
    const hidden = !state.user?.public
    body = <div className="lb-rank-none"><strong>{hidden ? t('lb.rank.notPublic') : t('lb.rank.none')}</strong>
      <p>{hidden ? t('lb.rank.notPublicHint') : t('lb.rank.noneHint')}</p></div>
  } else body = <dl className="lb-rank-facts">
    <div className="lb-rank-main"><dt className="lb-sr-only">{t('lb.col.rank')}</dt><dd>#{exact(data.rank)}<small>{t.format('lb.rank.participants', { n: exact(data.participants) })}</small></dd></div>
    <div><dt>{t('lb.col.tokens')}</dt><dd title={exact(data.tokens)}>{compact(data.tokens)}</dd></div>
    <div><dt>{t('lb.rank.requests')}</dt><dd>{exact(data.requests)}</dd></div>
  </dl>
  return <Card className="lb-rank" aria-busy={loading || undefined}><h2>{t.format('lb.rank.title', { period: periodName(state.period) })}</h2>{body}</Card>
}

function LineChart({ values, label }: { values: (number | null)[]; label: string }) {
  const geometry = seriesGeometry(values)
  if (!geometry) return <p className="lb-nodata">{t('lb.hero.noData')}</p>
  return <svg className="lb-chart" viewBox="0 0 320 92" preserveAspectRatio="none" role="img" aria-label={label}>
    <path className="lb-chart-grid" d="M5 69H315M5 46H315M5 23H315" />
    <path className="lb-chart-area" d={geometry.area} /><path className="lb-chart-line" d={geometry.line} /></svg>
}

const shortDay = (day: string) => day.slice(5).replace('-', '/')
const shareLabel = (value: number | null) => value === null ? '—' : `${Math.round(value * 10) / 10}%`

function Shares({ title, value }: { title: string; value: unknown }) {
  const rows = leaderboardRows(value)
  return <article className="lb-viz"><h3>{title}</h3>
    {rows.length === 0 ? <p className="lb-nodata">{t('lb.hero.noData')}</p> : <ul className="lb-shares">{rows.map((row, index) => {
      const percent = sharePercent(row.share)
      const name = leaderboardName(row.name)
      return <li key={index}><span title={name}>{name}</span><b title={`${exact(row.tokens)} ${t('lb.unit.tokens')}`}>{shareLabel(percent)}</b>
        <i aria-hidden="true"><i style={{ width: `${percent ?? 0}%` }} /></i></li>
    })}</ul>}</article>
}

function Split({ input, output }: { input: number | null; output: number | null }) {
  const total = known(input) && known(output) ? input + output : 0
  return <article className="lb-viz"><h3>{t('lb.hero.split')}</h3>
    {input === null && output === null ? <p className="lb-nodata">{t('lb.hero.noData')}</p> : <>
      <div className="lb-split" aria-hidden="true">{total > 0 && <><i style={{ width: `${(input! / total) * 100}%` }} /><i style={{ width: `${(output! / total) * 100}%` }} /></>}</div>
      <dl className="lb-split-legend"><div><dt>{t('lb.hero.input')}</dt><dd title={exact(input)}>{compact(input)}</dd></div>
        <div><dt>{t('lb.hero.output')}</dt><dd title={exact(output)}>{compact(output)}</dd></div></dl></>}
  </article>
}

function Overview({ state, onRetry }: { state: LeaderboardState; onRetry(): void }) {
  const { data, loading, error } = state.overview as Part<LeaderboardOverview>
  if (!data) return <Card className="lb-hero"><h2>{t('lb.hero.title')}</h2>{loading || checking(state)
    ? <Skeleton label={t('lb.loading.overview')} rows={3} /> : <Unavailable title={t('lb.hero.unavailable')} failure={error} onRetry={onRetry} />}</Card>
  const { today, trend7d, growth30d } = data
  const latest = growth30d[growth30d.length - 1]
  return <Card className="lb-hero" aria-busy={loading || undefined}>
    <h2>{t('lb.hero.title')}</h2>
    {error && <Alert failure={error} onRetry={onRetry} />}
    <dl className="lb-kpis">
      <div className="is-main"><dt>{t('lb.hero.todayTokens')}</dt><dd><CountUp value={today.tokens} /></dd></div>
      <div><dt>{t('lb.hero.public')}</dt><dd>{exact(today.publicContributors)}</dd></div>
      <div><dt>{t('lb.hero.anonymous')}</dt><dd>{exact(today.anonymousContributors)}</dd></div>
    </dl>
    <div className="lb-vizzes">
      <article className="lb-viz is-wide"><h3>{t('lb.hero.trend7d')}</h3>
        <LineChart values={trend7d.map(point => point.tokens)} label={t.format('lb.hero.trendAria', { values: trend7d.map(point => `${point.day} ${exact(point.tokens)}`).join('; ') })} />
        <div className="lb-axis" aria-hidden="true">{trend7d.map(point => <span key={point.day}>{shortDay(point.day)}</span>)}</div></article>
      <article className="lb-viz is-wide"><h3>{t('lb.hero.growth30d')}{latest && known(latest.contributors) && <small>{t.format('lb.hero.latest', { n: exact(latest.contributors) })}</small>}</h3>
        <LineChart values={growth30d.map(point => point.contributors)} label={t.format('lb.hero.growthAria', { values: growth30d.map(point => `${point.day} ${exact(point.contributors)}`).join('; ') })} />
        <div className="lb-axis" aria-hidden="true">{growth30d.length > 1 && [growth30d[0], latest].map(point => <span key={point.day}>{shortDay(point.day)}</span>)}</div></article>
      <Shares title={t('lb.hero.modelShare')} value={data.modelShare} />
      <Shares title={t('lb.hero.channelShare')} value={data.channelShare} />
      <Split input={data.split.input} output={data.split.output} />
    </div>
    <p className="lb-note">{t.format('lb.hero.generated', { time: when(data.generatedAt) })}</p>
  </Card>
}

const entryName = (entry: LeaderboardEntry) => String(entry.nickname ?? '').trim() || t('lb.common.unknown')
const channelName = (entry: LeaderboardEntry) => leaderboardName(entry.topChannel).toUpperCase()

function PodiumCard({ entry, place }: { entry: LeaderboardEntry; place: number }) {
  const name = entryName(entry)
  return <li className={`lb-podium-card is-place-${place}`}>
    <div className="lb-podium-top"><span className="lb-medal">#{exact(entry.rank)}</span><Trend value={entry.trend} /></div>
    <Avatar name={name} /><h3 title={name}>{name}</h3>
    <p className="lb-podium-tokens"><strong title={exact(entry.tokens)}>{compact(entry.tokens)}</strong> {t('lb.unit.tokens')}</p>
    <dl><div><dt>{t('lb.col.requests')}</dt><dd>{exact(entry.requests)}</dd></div>
      <div><dt>{t('lb.col.topModel')}</dt><dd title={leaderboardName(entry.topModel)}>{leaderboardName(entry.topModel)}</dd></div>
      <div><dt>{t('lb.col.topChannel')}</dt><dd>{channelName(entry)}</dd></div></dl>
  </li>
}

const COLUMNS = ['rank', 'contributor', 'tokens', 'requests', 'topModel', 'topChannel', 'trend']

/** Explicit roles keep the table readable once narrow screens restack it with CSS grid. */
function BoardTable({ entries }: { entries: LeaderboardEntry[] }) {
  return <table className="lb-table" role="table"><thead role="rowgroup"><tr role="row">
    {COLUMNS.map(column => <th key={column} role="columnheader" scope="col" className={`is-${column}`}>{t(`lb.col.${column}`)}</th>)}</tr></thead>
    <tbody role="rowgroup">{entries.map((entry, index) => {
      const cells: ReactNode[] = [
        exact(entry.rank), <><Avatar name={entryName(entry)} /><span title={entryName(entry)}>{entryName(entry)}</span></>,
        <span title={exact(entry.tokens)}>{compact(entry.tokens)}</span>, exact(entry.requests),
        <span title={leaderboardName(entry.topModel)}>{leaderboardName(entry.topModel)}</span>, channelName(entry), <Trend value={entry.trend} />,
      ]
      return <tr role="row" key={`${entry.rank}:${index}`}>{COLUMNS.map((column, cell) =>
        <td key={column} role="cell" className={`is-${column}`} data-label={t(`lb.col.${column}`)}>{cells[cell]}</td>)}</tr>
    })}</tbody></table>
}

function Board({ state, onPeriod, onRetry }: { state: LeaderboardState; onPeriod(period: string): void; onRetry(): void }) {
  const { data, loading, error } = state.top as Part<LeaderboardTop>
  const entries: LeaderboardEntry[] = leaderboardRows(data?.entries)
  const podium = entries.length >= 3 ? entries.slice(0, 3) : []
  const rest = entries.slice(podium.length)
  return <Card className="lb-board" aria-busy={loading || undefined}>
    <div className="lb-board-head"><div><h2>{t('lb.board.title')}</h2><p>{t('lb.board.sub')}</p></div>
      {data && <Badge>{t.format('lb.board.count', { n: exact(entries.length) })}</Badge>}</div>
    <SegmentedControl className="lb-periods" aria-label={t('lb.tabs.period')} value={state.period} onValueChange={onPeriod}
      options={LEADERBOARD_PERIODS.map(value => ({ value, label: periodName(value as LeaderboardPeriod) }))} />
    {!data ? loading || checking(state) ? <Skeleton label={t('lb.loading.board')} rows={6} />
      : <Unavailable title={t('lb.board.unavailable')} failure={error} onRetry={onRetry} />
      : <>
        {error && <Alert failure={error} onRetry={onRetry} />}
        {entries.length === 0 ? <div className="lb-empty"><Users size={24} weight="duotone" /><h3>{t('lb.board.emptyTitle')}</h3><p>{t('lb.board.emptyCopy')}</p></div> : <>
          {podium.length > 0 && <ol className="lb-podium">{podium.map((entry, index) => <PodiumCard key={index} entry={entry} place={index + 1} />)}</ol>}
          {rest.length > 0 && <BoardTable entries={rest} />}</>}
        <p className="lb-note">{t.format('lb.board.generated', { time: when(data.generatedAt) })}</p>
      </>}
  </Card>
}

// ── settings ─────────────────────────────────────────────────────────────────

const ISSUES = { short: 'lb.account.nicknameShort', long: 'lb.account.nicknameLong', format: 'lb.account.nicknameFormat', reserved: 'lb.account.nicknameReserved' }

/** The session owns this dialog. It closes by itself once another login is on the page. */
function DeleteDialog({ state, session }: { state: LeaderboardState; session: Session }) {
  const dialog = useRef<HTMLDialogElement>(null)
  const busy = state.busy === 'delete'
  const close = session.closeDelete
  // The trap focuses the first control, so Cancel comes before the red button.
  useModalDialog(dialog, true, close)
  const failure = state.actionError?.action === 'delete' ? state.actionError.failure : null
  const left = useSecondsUntil(failure?.retryAt ?? null)
  return <dialog ref={dialog} className="wb-dialog lb-delete" aria-modal="true" aria-labelledby="lb-delete-title" aria-describedby="lb-delete-copy" aria-busy={busy || undefined}
    onCancel={event => { event.preventDefault(); close() }}>
    <header><h2 id="lb-delete-title">{t('lb.delete.title')}</h2></header>
    <div className="lb-delete-body"><p id="lb-delete-copy">{t('lb.delete.copy')}</p>
      {failure && <p className="lb-note is-error" role="alert">{deleteText(failure)}</p>}</div>
    <footer><Button variant="outline" disabled={busy} onClick={close}>{t('lb.common.cancel')}</Button>
      <Button className="lb-danger" busy={busy} disabled={left > 0 || state.loading} onClick={() => void session.deleteAccount()}>
        {!busy && <Trash2 size={14} />}{busy ? t('lb.delete.busy') : left > 0 ? t.format('lb.common.retryIn', { n: left }) : t('lb.delete.confirm')}</Button></footer>
  </dialog>
}

function Settings({ state, session }: { state: LeaderboardState; session: Session }) {
  const user = state.user!
  const saved = user.nickname ?? ''
  const [draft, setDraft] = useState(saved)
  useEffect(() => setDraft(saved), [saved])
  const busy = checking(state)
  const issue = draft === '' ? null : leaderboardNicknameIssue(draft)
  const keep = draft === '' && user.public
  const canPublish = user.contribute && draft !== '' && !issue
  const save = (event: FormEvent) => { event.preventDefault(); void session.saveNickname(draft) }
  return <Card className="lb-settings">
    <div className="lb-board-head"><div><h2>{t('lb.account.title')}</h2><p>{saved || t('lb.account.member')}</p></div>
      <Badge tone={user.public ? 'success' : user.contribute ? 'blue' : 'neutral'} dot>
        {t(user.public ? 'lb.account.statePublic' : user.contribute ? 'lb.account.stateAnonymous' : 'lb.account.stateOff')}</Badge></div>
    <div className="lb-switch"><div><strong>{t('lb.account.contribute')}</strong><p id="lb-contribute-hint">{t('lb.account.contributeHint')}</p></div>
      <Switch checked={user.contribute} disabled={busy} aria-busy={state.busy === 'contribute' || undefined} aria-label={t('lb.account.contribute')}
        aria-describedby="lb-contribute-hint" onCheckedChange={next => void session.setContribute(next)} /></div>
    <div className="lb-switch"><div><strong>{t('lb.account.public')}</strong><p id="lb-public-hint">{user.public || canPublish ? t('lb.account.publicHint') : t('lb.account.publicBlocked')}</p></div>
      <Switch checked={user.public} disabled={busy || (!user.public && !canPublish)} aria-busy={state.busy === 'public' || undefined} aria-label={t('lb.account.public')}
        aria-describedby="lb-public-hint" onCheckedChange={next => void session.setPublic(next, draft)} /></div>
    <form className="lb-nickname" onSubmit={save}><label htmlFor="lb-nickname">{t('lb.account.nickname')}</label>
      <div><Input id="lb-nickname" value={draft} disabled={state.busy !== ''} invalid={Boolean(issue) || keep} autoComplete="off" spellCheck={false}
        placeholder={t('lb.account.nicknamePlaceholder')} aria-describedby="lb-nickname-hint" onChange={event => setDraft(event.target.value)} />
        <Button type="submit" variant="outline" busy={state.busy === 'nickname'} disabled={busy || Boolean(issue) || keep || draft === saved}>
          {state.busy === 'nickname' ? t('lb.account.saving') : t('lb.account.save')}</Button></div>
      <p id="lb-nickname-hint" className={`lb-note${issue || keep ? ' is-error' : ''}`}>{keep ? t('lb.account.nicknameKeep') : issue ? t(ISSUES[issue]) : t('lb.account.nicknameHint')}</p></form>
    <div className="lb-account-row"><Button variant="ghost" disabled={busy} onClick={() => void session.logout()}><LogOut size={14} />{t('lb.account.logout')}</Button></div>
    <div className="lb-account-row"><p>{t('lb.account.deleteHint')}</p>
      <Button variant="outline" className="lb-danger-outline" disabled={busy} onClick={session.askDelete}><Trash2 size={14} />{t('lb.account.delete')}</Button></div>
  </Card>
}

export function Leaderboard({ host, active }: { host: Host; active: boolean }) {
  const session = useMemo(() => createLeaderboardSession({
    period: readLeaderboardPeriod(window.location.search), limits: rateLimits,
    // A leaderboard 401 carries its own code. Only a console 401 may sign the console out.
    call: (path, body, { signal, timeoutMs }) => management(`/leaderboard${path}`, body, signal, { timeoutMs, sessionOnly401: true }),
  }), [])
  const state = useSyncExternalStore(session.subscribe, session.getState)
  useEffect(() => {
    if (!active) return
    const visible = () => { if (!document.hidden) session.visible() }
    session.open()
    document.addEventListener('visibilitychange', visible)
    return () => { document.removeEventListener('visibilitychange', visible); session.close() }
  }, [active, session])
  useEffect(() => {
    const pop = () => session.setPeriod(readLeaderboardPeriod(window.location.search))
    window.addEventListener('popstate', pop)
    return () => window.removeEventListener('popstate', pop)
  }, [session])

  if (!active) return null
  const { view, busy, notice, actionError } = state
  const refresh = () => void session.refresh()
  const refreshing = state.loading || state.top.loading || state.rank.loading || state.overview.loading
  const changePeriod = (period: string) => {
    const url = leaderboardPeriodUrl(window.location.href, period)
    if (url.href !== window.location.href) history.replaceState(history.state, '', url)
    session.setPeriod(period)
  }
  return <div className="lb-page" data-testid="leaderboard-ready" data-view={view}>
    <header className="dashboard-heading">
      <div><div className="heading-eyebrow">{t('lb.eyebrow')}</div><h1>{t('lb.title')}</h1><p>{t('lb.sub')}</p></div>
      <Button variant="outline" busy={refreshing} disabled={busy !== ''} onClick={refresh}>
        {!refreshing && <RefreshCw size={15} />}{refreshing ? t('lb.refreshing') : t('lb.refresh')}</Button>
    </header>
    {notice && <div className="lb-notice" role="status"><CircleCheck size={16} /><span>{t(`lb.notice.${notice}`)}</span>
      <Button variant="ghost" size="icon" aria-label={t('lb.common.dismiss')} onClick={session.dismiss}><X size={14} /></Button></div>}
    {actionError && !state.deletion && <ActionAlert error={actionError} onDismiss={session.dismiss} />}
    {state.statusError && view !== 'unavailable' && <Alert failure={state.statusError} onRetry={refresh} />}
    {view === 'loading' && <Card><Skeleton label={t('lb.loading.status')} rows={4} /></Card>}
    {view === 'unavailable' && <Card><Unavailable title={t('lb.unavailable.title')} failure={state.statusError} onRetry={refresh} /></Card>}
    {view === 'signed-out' && <SignedOut state={state} session={session} copy={host.copy} />}
    {(view === 'idle' || view === 'active') && <div className="lb-layout">
      <div className="lb-main">{view === 'idle'
        ? <Card className="lb-gate is-join"><div className="lb-gate-main"><Trophy size={26} weight="duotone" /><h2>{t('lb.join.title')}</h2><p>{t('lb.join.copy')}</p>
          <Button size="lg" busy={busy === 'contribute'} disabled={checking(state)} onClick={() => void session.setContribute(true)}>{t('lb.join.action')}</Button>
          <p className="lb-note">{t('lb.join.wait')}</p></div><Scope /></Card>
        : <><RankCard state={state} onRetry={refresh} /><Overview state={state} onRetry={refresh} />
          <Board state={state} onPeriod={changePeriod} onRetry={refresh} /></>}</div>
      <aside className="lb-side"><Settings key={state.sessionVersion} state={state} session={session} /></aside>
    </div>}
    {state.deletion && <DeleteDialog state={state} session={session} />}
  </div>
}
