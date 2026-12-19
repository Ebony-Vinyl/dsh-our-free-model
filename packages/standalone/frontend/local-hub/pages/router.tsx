import { useState } from 'react'
import { ArrowRight, Check, GitBranch, Gauge, History, Play, Sparkles } from 'lucide-react'
import { Badge, Button, Card, Input } from '../../components/ui'
import { numLocale, t } from '../../i18n.mjs'
import { Empty, Field, Heading, Notice, number, ResourceState, Time } from '../components'
import { capabilityApi, useCapabilityAction } from '../capability-api'
import { useHubResource } from '../state'
import type { RouterHistoryEntry, RouterPlan, RouterProfile, RouterResult, RouterTier } from '../capability-types'
import type { StudioProps } from '../types'
import '../capability.css'

const cost = (value: number) => value > 0 && value < 0.0001 ? '<0.0001' : new Intl.NumberFormat(numLocale(), { minimumFractionDigits: 4, maximumFractionDigits: 4 }).format(value)
const reasonText = (plan: Pick<RouterPlan, 'reasons'>) => (plan.reasons ?? []).map(reason => t.format(`lh.router.reason.${reason.code}`, reason.values)).join(' ')

export default function Router(_props: StudioProps) {
  const profiles = useHubResource<{ profiles: RouterProfile[] }>('/router/profiles'), history = useHubResource<{ entries: RouterHistoryEntry[] }>('/router/history'), action = useCapabilityAction()
  const [prompt, setPrompt] = useState(''), [tierHint, setTierHint] = useState('auto'), [budget, setBudget] = useState('')
  const [plan, setPlan] = useState<RouterPlan>(), [result, setResult] = useState<RouterResult>()
  const defaultProfile = profiles.data?.profiles.find(profile => profile.id === 'default') ?? profiles.data?.profiles[0]
  const defaultModel = defaultProfile?.tiers.find(row => row.tier === defaultProfile.defaultTier)?.modelId
  const validBudget = !budget || (Number.isFinite(Number(budget)) && Number(budget) > 0)
  const reset = () => { setPlan(undefined); setResult(undefined); action.clearError() }
  const generate = () => {
    if (!prompt.trim() || !validBudget) return
    setPlan(undefined); setResult(undefined)
    void action.run('route-plan', signal => capabilityApi.router.plan({ prompt: prompt.trim(), ...(tierHint === 'auto' ? {} : { tierHint: tierHint as RouterTier }), ...(budget ? { budget: Number(budget) } : {}) }, signal), value => {
      setPlan(value)
      void history.reload()
    })
  }
  const execute = () => { if (plan) void action.run('execute', signal => capabilityApi.router.execute(plan.planId, signal), value => {
    setResult(value)
    void history.reload()
  }) }
  return <div className="lh-capability"><Heading page="router" />
    <div className="lh-cap-model"><GitBranch size={18} aria-hidden="true" /><div><span>{t('lh.router.currentModel')}</span><strong><bdi>{plan?.modelId ?? defaultModel ?? t('lh.router.modelPending')}</bdi></strong><p>{plan ? reasonText(plan) : t('lh.router.modelReason')}</p></div></div>
    <Card className="lh-card lh-cap-input"><Field label={t('lh.router.task')}><textarea rows={3} value={prompt} disabled={Boolean(action.busy)} placeholder={t('lh.router.taskPlaceholder')} onChange={event => { setPrompt(event.target.value); reset() }} /></Field>
      <div className="lh-cap-toolbar"><div className="lh-cap-controls"><Field label={t('lh.router.tierHint')}><select value={tierHint} disabled={Boolean(action.busy)} onChange={event => { setTierHint(event.target.value); reset() }}>{['auto', 'cheap', 'balanced', 'strong'].map(tier => <option key={tier} value={tier}>{t(`lh.router.tier.${tier}`)}</option>)}</select></Field><div><div className="lh-router-budgets" role="group" aria-label={t('lh.router.budget')}>{['', '0.01', '0.05', '0.2'].map(value => <Button key={value} variant="outline" size="sm" aria-pressed={budget === value} disabled={Boolean(action.busy)} onClick={() => { setBudget(value); reset() }}>{value ? t.format('lh.router.budgetValue', { value }) : t('lh.router.budgetAuto')}</Button>)}</div><Field label={t('lh.router.customBudget')}><Input type="number" min="0.000001" step="any" value={budget} invalid={!validBudget} disabled={Boolean(action.busy)} placeholder={t('lh.router.budgetPlaceholder')} onChange={event => { setBudget(event.target.value); reset() }} /></Field></div></div><Button disabled={action.blockPlan || !prompt.trim() || !validBudget || Boolean(action.busy)} busy={action.busy === 'route-plan'} onClick={generate}><Sparkles size={16} />{t('lh.router.generate')}<ArrowRight size={15} /></Button></div>
    </Card>
    <ResourceState resource={profiles} />
    {action.error && <Notice error>{action.error}<div className="lh-actions"><Button variant="outline" size="sm" disabled={plan ? action.locked : action.blockPlan} onClick={plan ? execute : generate}>{t('lh.action.retry')}</Button></div></Notice>}
    {action.busy === 'route-plan' && <ResourceState resource={{ loading: true, error: '', reload: generate }} />}
    {!plan && !action.busy && <Card className="lh-card"><Empty>{t('lh.router.empty')}</Empty></Card>}
    {plan && <><div className="lh-cap-grid lh-router-grid">
      <Card className="lh-card"><div className="lh-section-title"><div className="lh-title-icon"><Gauge size={18} /><h2>{t('lh.router.difficulty')}</h2></div><Badge>{t(`lh.router.band.${plan.difficulty.band}`)}</Badge></div>
        <div className="lh-cap-score"><strong>{number(plan.difficulty.score * 100, 0)}</strong><span>/ 100</span></div><progress max={1} value={plan.difficulty.score} aria-label={t('lh.router.difficulty')} /><ul className="lh-cap-reasons">{plan.difficulty.reasons.map((reason, index) => <li key={index}>{reason}</li>)}</ul>
      </Card>
      <Card className="lh-card"><div className="lh-section-title"><h2>{t('lh.router.candidates')}</h2><Badge>{number(plan.candidates.length, 0)}</Badge></div><div className="lh-cap-stack">{plan.candidates.map(candidate => {
        const selected = candidate.modelId === plan.modelId, profile = profiles.data?.profiles.flatMap(row => row.tiers).find(row => row.modelId === candidate.modelId)
        return <article key={`${candidate.tier}:${candidate.modelId}`} className={`lh-route-candidate${selected ? ' is-selected' : ''}`}><div className="lh-section-title"><Badge>{t(`lh.router.tier.${candidate.tier}`)}</Badge>{selected && <span className="lh-cap-selected"><Check size={13} />{t('lh.router.selected')}</span>}<span className="lh-help">{number(candidate.score * 100, 0)} / 100</span></div><strong className="lh-cap-model-id"><bdi>{candidate.modelId}</bdi></strong><p>{candidate.reasonCode === 'selected' ? t('lh.router.candidateSelected') : t('lh.router.candidateAlternative')}</p><div className="lh-cap-meta"><span>{selected ? t.format('lh.router.costValue', { value: cost(plan.estimatedCost) }) : profile ? t.format('lh.router.costPer1k', { value: cost(profile.estimatedCostPer1k) }) : t('lh.router.costUnavailable')}</span><span>{t.format('lh.router.latencyValue', { value: number(selected ? plan.estimatedLatencyMs : profile?.estimatedLatencyMs, 0) })}</span></div></article>
      })}</div></Card>
      <Card className="lh-card"><div className="lh-title-icon lh-cap-card-title"><Sparkles size={18} /><h2>{t('lh.router.explanation')}</h2></div><dl className="lh-facts"><div><dt>{t('lh.router.intent')}</dt><dd>{plan.intent}</dd></div><div><dt>{t('lh.router.tierHint')}</dt><dd>{t(`lh.router.tier.${plan.tier}`)}</dd></div><div><dt>{t('lh.router.estimatedCost')}</dt><dd>{t.format('lh.router.costValue', { value: cost(plan.estimatedCost) })}</dd></div><div><dt>{t('lh.router.estimatedLatency')}</dt><dd>{t.format('lh.router.latencyValue', { value: number(plan.estimatedLatencyMs, 0) })}</dd></div></dl><ul className="lh-cap-reasons">{plan.reasons?.map((reason, index) => <li key={index}>{reasonText({ reasons: [reason] })}</li>)}</ul></Card>
    </div><Card className="lh-card lh-cap-footer"><div><h2>{t('lh.router.ready')}</h2><p className="lh-help"><bdi>{plan.modelId}</bdi></p></div><Button busy={action.busy === 'execute'} disabled={action.locked || Boolean(action.busy)} onClick={execute}><Play size={15} />{t('lh.router.execute')}</Button></Card></>}
    {result && <Card className="lh-card"><div className="lh-section-title"><h2>{t('lh.router.answer')}</h2><Badge>{t.format('lh.router.elapsed', { value: number(result.elapsedMs, 0) })}</Badge></div><div className="lh-cap-prose">{result.answer}</div><details className="lh-cap-details"><summary>{t('lh.router.usage')}</summary><pre className="lh-cap-json">{result.usage ? JSON.stringify(result.usage, null, 2) : t('lh.router.noUsage')}</pre></details></Card>}
    <Card className="lh-card"><div className="lh-section-title"><div className="lh-title-icon"><History size={18} /><h2>{t('lh.router.history')}</h2></div><Badge>{number(history.data?.entries.length ?? 0, 0)}</Badge></div><ResourceState resource={history} />
      {!history.loading && !history.error && !history.data?.entries.length ? <Empty>{t('lh.router.historyEmpty')}</Empty> : null}
      {history.data?.entries.length ? <ol className="lh-cap-history">{history.data.entries.map(entry => <li key={entry.id}><div><strong>{entry.prompt}</strong><span className="lh-help"><bdi>{entry.modelId}</bdi> · {t(`lh.router.tier.${entry.tier}`)} · {t(`lh.router.band.${entry.difficulty.band}`)}</span><Time at={entry.at} /></div><Badge>{t(`lh.router.outcome.${entry.outcome}`) === `lh.router.outcome.${entry.outcome}` ? entry.outcome : t(`lh.router.outcome.${entry.outcome}`)}</Badge></li>)}</ol> : null}
    </Card>
  </div>
}
