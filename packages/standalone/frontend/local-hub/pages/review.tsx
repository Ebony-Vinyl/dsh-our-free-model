import { displayModelName } from '../../eac-models'
import { useState } from 'react'
import { CheckCheck, ClipboardCheck, History, Sparkles } from '../../system/icons'
import { Badge, Button, Card } from '../../components/ui'
import { t } from '../../i18n.mjs'
import { Empty, Field, Heading, Notice, number, ResourceState, Time } from '../components'
import { capabilityApi, useCapabilityAction } from '../capability-api'
import { useHub, useHubResource } from '../state'
import type { ReviewHistoryEntry, ReviewImprovement, ReviewResult, ReviewRubric } from '../capability-types'
import type { StudioProps } from '../types'
import '../capability.css'

export default function Review(_props: StudioProps) {
  const hub = useHub(), rubrics = useHubResource<{ rubrics: ReviewRubric[] }>('/review/rubrics'), history = useHubResource<{ entries: ReviewHistoryEntry[] }>('/review/history'), action = useCapabilityAction()
  const [task, setTask] = useState(''), [answer, setAnswer] = useState(''), [rubricId, setRubricId] = useState('correctness')
  const [review, setReview] = useState<ReviewResult>(), [improvement, setImprovement] = useState<ReviewImprovement>()
  const reset = () => { setReview(undefined); setImprovement(undefined); action.clearError() }
  const run = () => {
    if (!task.trim() || !answer.trim()) return
    setReview(undefined); setImprovement(undefined)
    void action.run('review', signal => capabilityApi.review.run({ task: task.trim(), answer: answer.trim(), rubricId }, signal), value => {
      setReview(value)
      void history.reload()
    })
  }
  const improve = () => { if (review) void action.run('improve', signal => capabilityApi.review.improve(review.id, signal), setImprovement) }
  const severities = [...new Set(review?.issues.map(issue => issue.severity) ?? [])].sort((first, second) => {
    const ranks: Record<string, number> = { critical: 0, high: 1, error: 1, medium: 2, warning: 2, low: 3, info: 4 }
    return (ranks[first] ?? 5) - (ranks[second] ?? 5)
  })
  const rubric = rubrics.data?.rubrics.find(row => row.id === rubricId)
  const modelLabel = action.locked ? 'EAC' : displayModelName(improvement?.modelId ?? review?.judgeModel ?? hub.capability('review.judge')?.modelId ?? 'eac_models/eac/nemotron-3.5-lightning-30b-a3b')
  return <div className="lh-capability"><Heading page="review" />
    <div className="lh-cap-model"><ClipboardCheck size={18} aria-hidden="true" /><div><span>{t('lh.review.currentModel')}</span><strong><bdi>{modelLabel}</bdi></strong>{improvement?.escalated && <p>{t('lh.review.escalated')}</p>}</div></div>
    <ResourceState resource={rubrics} />
    {action.error && <Notice error>{action.error}<div className="lh-actions"><Button size="sm" variant="outline" disabled={action.locked} onClick={review ? improve : run}>{t('lh.action.retry')}</Button></div></Notice>}
    <div className="lh-cap-grid lh-review-grid">
      <Card className="lh-card"><div className="lh-title-icon lh-cap-card-title"><ClipboardCheck size={18} /><h2>{t('lh.review.input')}</h2></div><Field label={t('lh.review.task')}><textarea rows={4} value={task} disabled={Boolean(action.busy)} placeholder={t('lh.review.taskPlaceholder')} onChange={event => { setTask(event.target.value); reset() }} /></Field><Field label={t('lh.review.answer')}><textarea rows={8} value={answer} disabled={Boolean(action.busy)} placeholder={t('lh.review.answerPlaceholder')} onChange={event => { setAnswer(event.target.value); reset() }} /></Field><Field label={t('lh.review.rubric')} help={rubric?.description}><select value={rubricId} disabled={Boolean(action.busy)} onChange={event => { setRubricId(event.target.value); reset() }}>{['correctness', 'code', 'writing'].map(value => <option key={value} value={value}>{t(`lh.review.rubric.${value}`)}</option>)}</select></Field><Button className="lh-cap-full" busy={action.busy === 'review'} disabled={action.locked || !task.trim() || !answer.trim() || Boolean(action.busy)} onClick={run}><CheckCheck size={16} />{t('lh.review.run')}</Button></Card>
      <Card className="lh-card" aria-busy={action.busy === 'review'}><div className="lh-section-title"><h2>{t('lh.review.result')}</h2>{review && <Badge tone={review.verdict === 'pass' ? 'success' : 'warning'}>{t(`lh.review.verdict.${review.verdict}`)}</Badge>}</div>{action.busy === 'review' ? <ResourceState resource={{ loading: true, error: '', reload: run }} /> : review ? <div className="lh-cap-reveal" key={review.id}><div className="lh-cap-score-row"><div className="lh-cap-score"><strong>{number(review.score * 100, 0)}</strong><span>/ 100</span></div><span className="lh-cap-stamp">{t.format('lh.review.elapsed', { value: number(review.elapsedMs, 0) })}</span></div><div className="lh-cap-stack">{review.criteria.map(criterion => <article className="lh-review-criterion" key={criterion.id}><div className="lh-section-title"><strong>{criterion.label}</strong><span>{number(criterion.score * 100, 0)} / 100</span></div><progress value={criterion.score} max={1} aria-label={criterion.label} /><p>{criterion.reason}</p><span className="lh-help">{t.format('lh.review.weight', { value: number(criterion.weight * 100, 0) })}</span></article>)}</div></div> : <Empty>{t('lh.review.empty')}</Empty>}</Card>
      <Card className="lh-card"><div className="lh-section-title"><h2>{t('lh.review.issues')}</h2>{review && <Badge>{number(review.issues.length, 0)}</Badge>}</div>{!review ? <Empty>{t('lh.review.issuesEmpty')}</Empty> : !review.issues.length ? <Empty>{t('lh.review.noIssues')}</Empty> : <div className="lh-cap-reveal" key={review.id}>{severities.map(severity => <section className="lh-review-issue-group" key={severity}><h3><Badge tone={['critical', 'high', 'error', 'medium', 'warning'].includes(severity) ? 'warning' : 'neutral'}>{t(`lh.review.severity.${severity}`) === `lh.review.severity.${severity}` ? severity : t(`lh.review.severity.${severity}`)}</Badge></h3>{review.issues.filter(issue => issue.severity === severity).map((issue, index) => <article className={`lh-review-issue severity-${['critical', 'high', 'error'].includes(severity) ? 'high' : 'normal'}`} key={index}><strong>{issue.message}</strong>{issue.hint && <p>{issue.hint}</p>}</article>)}</section>)}</div>}</Card>
    </div>
    <Card className="lh-card lh-cap-footer"><div><h2>{t('lh.review.improvement')}</h2><p>{t('lh.review.improvementHelp')}</p></div><Button busy={action.busy === 'improve'} disabled={action.locked || !review || Boolean(action.busy)} onClick={improve}><Sparkles size={16} />{t('lh.review.improve')}</Button></Card>
    {action.busy === 'improve' && <ResourceState resource={{ loading: true, error: '', reload: improve }} />}
    {improvement && <Card className="lh-card lh-cap-reveal" key={`${improvement.modelId}:${improvement.final.score}:${improvement.rounds.length}`}><div className="lh-section-title"><h2>{t('lh.review.rounds')}</h2><Badge tone={improvement.final.verdict === 'pass' ? 'success' : 'warning'}>{t(`lh.review.verdict.${improvement.final.verdict}`)}</Badge></div><ol className="lh-review-timeline">{improvement.rounds.map(round => <li key={round.round}><span className="lh-review-round-number">{round.round}</span><div><strong>{t.format('lh.review.round', { value: round.round })}</strong><p>{number(round.score * 100, 0)} / 100</p></div><Badge tone={round.verdict === 'pass' ? 'success' : 'warning'}>{t(`lh.review.verdict.${round.verdict}`)}</Badge></li>)}</ol>{improvement.escalated && <Notice>{t('lh.review.escalated')} <bdi>{improvement.modelId}</bdi></Notice>}<h3>{t('lh.review.finalAnswer')}</h3><div className="lh-cap-prose">{improvement.final.answer}</div><p className="lh-help">{t.format('lh.review.finalScore', { value: number(improvement.final.score * 100, 0) })}</p></Card>}
    <Card className="lh-card"><div className="lh-section-title"><div className="lh-title-icon"><History size={18} /><h2>{t('lh.review.history')}</h2></div><Badge>{number(history.data?.entries.length ?? 0, 0)}</Badge></div><ResourceState resource={history} />
      {!history.loading && !history.error && !history.data?.entries.length ? <Empty>{t('lh.review.historyEmpty')}</Empty> : null}
      {history.data?.entries.length ? <ol className="lh-cap-history">{history.data.entries.map(entry => <li key={entry.id}><div><strong>{entry.task}</strong><span className="lh-help">{entry.answer}</span><span className="lh-help">{t(`lh.review.rubric.${entry.rubricId}`)} · <bdi>{entry.judgeModel}</bdi>{entry.escalated ? ` · ${t('lh.review.escalated')}` : ''} · <Time at={entry.at} /></span></div><Badge tone={entry.verdict === 'pass' ? 'success' : 'warning'}>{t(`lh.review.verdict.${entry.verdict}`)} · {number(entry.score * 100, 0)}</Badge></li>)}</ol> : null}
    </Card>
  </div>
}
