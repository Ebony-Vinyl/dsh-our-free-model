import { useEffect, useState } from 'react'
import { ArrowUpRight, BookOpen, Check, FileText, Globe, History, Play, Search } from '../../system/icons'
import { Badge, Button, Card } from '../../components/ui'
import { t } from '../../i18n.mjs'
import { hubFailure } from '../api'
import { Empty, Field, Heading, Notice, number, ResourceState, Time } from '../components'
import { capabilityApi, useCapabilityAction } from '../capability-api'
import { useHub, useHubResource } from '../state'
import type { ResearchJob, ResearchPlan, ResearchReport, ResearchReportSummary } from '../capability-types'
import type { StudioProps } from '../types'
import '../capability.css'

const phases = ['plan', 'fetch', 'summarize', 'compose'] as const
function sourceUrl(value: string) {
  try { const parsed = new URL(value); return parsed.protocol === 'https:' && parsed.href.startsWith(`${parsed.origin}/`) ? parsed.href : undefined } catch { return undefined }
}
function researchFailure(reason: unknown) {
  return (reason as { code?: string })?.code === 'LH_NOT_READY' ? t('lh.research.fetchNotConfigured') : hubFailure(reason)
}
function CitationText({ text, indices }: { text: string; indices: Set<number> }) {
  return <>{text.split(/(\[\d+\])/g).map((part, index) => {
    const citation = /^\[(\d+)\]$/.exec(part), citationIndex = citation ? Number(citation[1]) : null
    if (citationIndex === null || !indices.has(citationIndex)) return <span key={index}>{part}</span>
    return <sup key={index}><a className="lh-research-marker" href={`#lh-research-citation-${citationIndex}`} aria-label={t.format('lh.research.goCitation', { value: citationIndex })} onClick={event => {
      const target = document.getElementById(`lh-research-citation-${citationIndex}`)
      if (target) { event.preventDefault(); target.scrollIntoView({ block: 'center' }); target.focus({ preventScroll: true }) }
    }}>{part}</a></sup>
  })}</>
}

export default function Research(_props: StudioProps) {
  const hub = useHub(), action = useCapabilityAction(researchFailure)
  const reports = useHubResource<{ reports: ResearchReportSummary[] }>('/research/reports')
  const [question, setQuestion] = useState(''), [plan, setPlan] = useState<ResearchPlan>(), [initialJob, setInitialJob] = useState<ResearchJob>()
  const [selectedReportId, setSelectedReportId] = useState('')
  const jobResource = useHubResource<{ job: ResearchJob }>(initialJob ? `/jobs/${encodeURIComponent(initialJob.id)}` : null)
  const job = jobResource.data?.job ?? initialJob, running = job?.state === 'queued' || job?.state === 'running'
  const reportId = job?.state === 'succeeded' && typeof job.result?.reportId === 'string' ? job.result.reportId : undefined
  const activeReportId = selectedReportId || reportId
  const report = useHubResource<ResearchReport>(activeReportId ? `/research/reports/${encodeURIComponent(activeReportId)}` : null)
  useEffect(() => { if (reportId) { setSelectedReportId(reportId); void reports.reload() } }, [reportId])
  useEffect(() => { if (!reportId && !selectedReportId && reports.data?.reports[0]) setSelectedReportId(reports.data.reports[0].id) }, [reportId, selectedReportId, reports.data])
  useEffect(() => {
    if (!running || jobResource.loading) return
    const timer = setTimeout(() => void jobResource.reload(), 1500)
    return () => clearTimeout(timer)
  }, [running, jobResource.loading, jobResource.data, jobResource.error, jobResource.reload])
  const generate = () => {
    if (!question.trim()) return
    setPlan(undefined); setInitialJob(undefined)
    void action.run('plan', signal => capabilityApi.research.plan(question.trim(), signal), setPlan)
  }
  const run = () => {
    if (!plan) return
    setInitialJob(undefined)
    void action.run('run', signal => capabilityApi.research.run(plan.planId, signal), value => { setInitialJob(value.job); hub.addJob(value.job) })
  }
  const completed = job?.state === 'succeeded', failed = job?.state === 'failed' || job?.state === 'cancelled'
  const currentPhase = action.busy === 'plan' ? 'plan' : job?.phase ?? (action.busy === 'run' ? 'fetch' : 'plan')
  const phaseIndex = Math.max(plan ? 1 : 0, phases.indexOf(currentPhase as typeof phases[number]))
  const busy = Boolean(action.busy) || running, citationIndices = new Set(report.data?.citations.map(citation => citation.index) ?? [])
  return <div className="lh-capability"><Heading page="research" />
    <div className="lh-cap-model"><Globe size={18} aria-hidden="true" /><div><span>{t('lh.research.currentModel')}</span><strong><bdi>{report.data?.model ?? hub.capability('research.report')?.modelId ?? t('lh.research.modelPending')}</bdi></strong></div></div>
    <Card className="lh-card lh-cap-input"><Field label={t('lh.research.question')}><textarea rows={3} value={question} disabled={busy} placeholder={t('lh.research.questionPlaceholder')} onChange={event => { setQuestion(event.target.value); setPlan(undefined); setInitialJob(undefined); action.clearError() }} /></Field><div className="lh-cap-toolbar"><Button busy={action.busy === 'plan'} disabled={action.locked || !question.trim() || busy} onClick={generate}><Search size={16} />{t('lh.research.generate')}</Button></div></Card>
    {action.error && <Notice error>{action.error}<div className="lh-actions"><Button size="sm" variant="outline" disabled={action.locked} onClick={plan ? run : generate}>{t('lh.action.retry')}</Button></div></Notice>}
    {(plan || busy || job) && <ol className="lh-research-stages" aria-label={t('lh.research.progress')} aria-live="polite">{phases.map((phase, index) => {
      const done = completed || (Boolean(plan) && index === 0) || (Boolean(job) && index < phaseIndex), active = !completed && !failed && busy && index === phaseIndex
      return <li key={phase} className={`${done ? 'is-done' : ''}${active ? ' is-active' : ''}`} aria-current={active ? 'step' : undefined}><span>{done ? <Check size={15} /> : index + 1}</span><div><strong>{t(`lh.research.phase.${phase}`)}</strong></div></li>
    })}</ol>}
    {action.busy === 'plan' && <ResourceState resource={{ loading: true, error: '', reload: generate }} />}
    {initialJob && <ResourceState resource={{ ...jobResource, loading: false }} />}
    {failed && <Notice error>{job?.errorCode ? hubFailure({ code: job.errorCode }) : t('lh.research.jobStopped')}</Notice>}
    {plan && <Card className="lh-card lh-cap-reveal" key={plan.planId}><div className="lh-section-title"><div className="lh-title-icon"><Search size={18} /><h2>{t('lh.research.plan')}</h2></div><Button busy={action.busy === 'run'} disabled={action.locked || busy} onClick={run}><Play size={15} />{t('lh.research.run')}</Button></div><div className="lh-cap-grid lh-research-plan"><section><h3>{t('lh.research.subqueries')}</h3>{plan.subqueries.length ? <ol className="lh-research-queries">{plan.subqueries.map((query, index) => <li key={query.id}><span className="lh-cap-index">{index + 1}</span><div><strong>{query.query}</strong><p>{query.rationale}</p></div></li>)}</ol> : <Empty>{t('lh.research.noQueries')}</Empty>}</section><section><div className="lh-section-title"><h3>{t('lh.research.sources')}</h3><Badge>{number(plan.sources.length, 0)}</Badge></div>{plan.sources.length ? <ul className="lh-research-sources">{plan.sources.map((source, index) => <li key={`${source.url}:${index}`}><Globe size={15} /><div>{sourceUrl(source.url) ? <a href={sourceUrl(source.url)} target="_blank" rel="noopener noreferrer">{source.title}<ArrowUpRight size={12} /></a> : <strong>{source.title}</strong>}<span>{source.host}</span></div></li>)}</ul> : <Empty>{t('lh.research.noSources')}</Empty>}</section></div></Card>}
    <Card className="lh-card lh-research-history"><div className="lh-section-title"><div className="lh-title-icon"><History size={18} /><h2>{t('lh.research.reports')}</h2></div><Badge>{number(reports.data?.reports.length ?? 0, 0)}</Badge></div><ResourceState resource={reports} />
      {!reports.loading && !reports.error && !reports.data?.reports.length ? <Empty>{t('lh.research.reportsEmpty')}</Empty> : null}
      {reports.data?.reports.length ? <ul className="lh-research-report-list">{reports.data.reports.map(item => <li key={item.id}><button type="button" className="lh-research-report-choice" aria-pressed={activeReportId === item.id} onClick={() => setSelectedReportId(item.id)}><span><strong>{item.question}</strong><span className="lh-help"><Time at={item.createdAt} /> · {t.format('lh.research.reportCounts', { sources: number(item.sourceCount, 0), citations: number(item.citationCount, 0) })}</span></span><Badge>{t(`lh.research.reportStatus.${item.status}`) === `lh.research.reportStatus.${item.status}` ? item.status : t(`lh.research.reportStatus.${item.status}`)}</Badge></button></li>)}</ul> : null}
    </Card>
    <Card className="lh-card lh-research-report"><div className="lh-section-title"><div className="lh-title-icon"><FileText size={18} /><h2>{t('lh.research.report')}</h2></div>{report.data && <Time at={report.data.createdAt} />}</div><ResourceState resource={report} />{running && <div className="lh-research-progress" role="status"><p>{t(`lh.research.phase.${phases[phaseIndex]}`)}</p><progress {...(job?.progress?.total ? { value: job.progress.done, max: job.progress.total } : {})} aria-label={t('lh.research.progress')} /></div>}
      {!report.data && !report.loading && !running && !action.busy && <Empty>{completed && !reportId ? t('lh.research.reportMissing') : t('lh.research.empty')}</Empty>}
      {report.data && <div className="lh-cap-reveal" key={`${report.data.createdAt}:${report.data.question.slice(0, 24)}`}><h3 className="lh-research-question">{report.data.question}</h3><div className="lh-research-summary"><span className="lh-help">{t('lh.research.summary')}</span><div className="lh-cap-prose"><CitationText text={report.data.summary} indices={citationIndices} /></div></div>{report.data.sections.map((section, index) => <section className="lh-research-section" key={index}><h3>{section.heading}</h3><div className="lh-cap-prose"><CitationText text={section.body} indices={citationIndices} /></div>{section.citations.length > 0 && <div className="lh-badges" aria-label={t('lh.research.citations')}>{section.citations.filter(citation => citationIndices.has(citation)).map(citation => <a className="lh-research-marker" key={citation} href={`#lh-research-citation-${citation}`}>[{citation}]</a>)}</div>}</section>)}<section className="lh-research-citations"><div className="lh-section-title"><div className="lh-title-icon"><BookOpen size={18} /><h2>{t('lh.research.citations')}</h2></div><Badge>{number(report.data.citations.length, 0)}</Badge></div>{report.data.citations.length ? <ol>{report.data.citations.map(citation => <li id={`lh-research-citation-${citation.index}`} key={citation.id} tabIndex={-1}><span className="lh-cap-index">{citation.index}</span><div><strong>{citation.title}</strong><span className="lh-help">{citation.host}</span>{sourceUrl(citation.url) ? <a href={sourceUrl(citation.url)} target="_blank" rel="noopener noreferrer"><bdi>{citation.url}</bdi><ArrowUpRight size={12} /></a> : <span>{citation.url}</span>}<p>{citation.excerpt}</p></div></li>)}</ol> : <Empty>{t('lh.research.noCitations')}</Empty>}</section></div>}
    </Card>
  </div>
}
