import { useState } from 'react'
import { ShieldCheck, ShieldAlert, ShieldQuestion, History } from '../../system/icons'
import { Badge, Button, Card } from '../../components/ui'
import { t } from '../../i18n.mjs'
import { Empty, Field, Heading, Notice, number, ResourceState } from '../components'
import { capabilityApi, useCapabilityAction } from '../capability-api'
import { useHubResource } from '../state'
import type { GuardAudit, GuardDecision, GuardPolicy, GuardStage } from '../capability-types'
import type { StudioProps } from '../types'
import '../capability.css'

const ACTION_TONE: Record<string, 'success' | 'warning' | 'neutral'> = {
  allow: 'success', review: 'warning', redact: 'warning', block: 'neutral',
}

export default function Guard(_props: StudioProps) {
  const policies = useHubResource<{ policies: GuardPolicy[] }>('/guard/policies')
  const audit = useHubResource<GuardAudit>('/guard/audit'), action = useCapabilityAction()
  const [text, setText] = useState(''), [stage, setStage] = useState<GuardStage>('input')
  const [policyId, setPolicyId] = useState('default'), [fastScreen, setFastScreen] = useState(true)
  const [decision, setDecision] = useState<GuardDecision>()
  const run = () => {
    if (!text.trim()) return
    setDecision(undefined)
    void action.run('screen', signal => capabilityApi.guard.pipeline({ text: text.trim(), stage, policyId, fastScreen }, signal), value => {
      setDecision(value)
      void audit.reload()
    })
  }
  const icon = decision?.action === 'allow' ? <ShieldCheck size={18} /> : decision?.action === 'block' ? <ShieldAlert size={18} /> : <ShieldQuestion size={18} />
  return <div className="lh-capability"><Heading page="guard" />
    <div className="lh-cap-model">{icon}<div><span>{t('lh.guard.currentModel')}</span><strong><bdi>{decision?.model ?? t('lh.guard.modelPending')}</bdi></strong></div></div>
    <ResourceState resource={policies} />
    {action.error && <Notice error>{action.error}<div className="lh-actions"><Button size="sm" variant="outline" onClick={run}>{t('lh.action.retry')}</Button></div></Notice>}
    <div className="lh-cap-grid lh-review-grid">
      <Card className="lh-card">
        <div className="lh-title-icon lh-cap-card-title"><ShieldCheck size={18} /><h2>{t('lh.guard.input')}</h2></div>
        <Field label={t('lh.guard.text')}><textarea rows={8} value={text} disabled={Boolean(action.busy)} placeholder={t('lh.guard.textPlaceholder')} onChange={event => { setText(event.target.value); setDecision(undefined) }} /></Field>
        <Field label={t('lh.guard.stage')}><select value={stage} disabled={Boolean(action.busy)} onChange={event => setStage(event.target.value as GuardStage)}><option value="input">{t('lh.guard.stage.input')}</option><option value="output">{t('lh.guard.stage.output')}</option></select></Field>
        <Field label={t('lh.guard.policy')}><select value={policyId} disabled={Boolean(action.busy)} onChange={event => setPolicyId(event.target.value)}>{(policies.data?.policies ?? [{ id: 'default', rules: [] }]).map(policy => <option key={policy.id} value={policy.id}>{policy.id}</option>)}</select></Field>
        <label className="lh-guard-toggle"><input type="checkbox" checked={fastScreen} disabled={Boolean(action.busy)} onChange={event => setFastScreen(event.target.checked)} />{t('lh.guard.fastScreen')}</label>
        <p className="lh-help">{t('lh.guard.streamNote')}</p>
        <Button className="lh-cap-full" busy={action.busy === 'screen'} disabled={!text.trim() || Boolean(action.busy)} onClick={run}><ShieldCheck size={16} />{t('lh.guard.run')}</Button>
      </Card>
      <Card className="lh-card" aria-busy={action.busy === 'screen'}>
        <div className="lh-section-title"><h2>{t('lh.guard.result')}</h2>{decision && <Badge tone={ACTION_TONE[decision.action] ?? 'neutral'} className={`lh-guard-action is-${decision.action}`}>{t(`lh.guard.action.${decision.action}`)}</Badge>}</div>
        {action.busy === 'screen' ? <ResourceState resource={{ loading: true, error: '', reload: run }} /> : !decision ? <Empty>{t('lh.guard.empty')}</Empty> : <div className="lh-cap-reveal" key={decision.requestId}>
          <dl className="lh-facts">
            <div><dt>{t('lh.guard.actionLabel')}</dt><dd>{t(`lh.guard.action.${decision.action}`)}</dd></div>
            <div><dt>{t('lh.guard.stageLabel')}</dt><dd>{t(`lh.guard.stage.${decision.audit.stage}`)}</dd></div>
            <div><dt>{t('lh.guard.policy')}</dt><dd>{decision.policyId}</dd></div>
            <div><dt>{t('lh.guard.requestId')}</dt><dd><bdi>{decision.requestId}</bdi></dd></div>
          </dl>
          <h3>{t('lh.guard.categories')}</h3>
          {decision.categories.length ? <ul className="lh-guard-categories">{decision.categories.map(category => <li key={category}><span>{category}</span><strong>{number((decision.scores[category] ?? 0) * 100, 0)} / 100</strong></li>)}</ul> : <Empty>{t('lh.guard.noCategories')}</Empty>}
          <h3>{t('lh.guard.fastScreenResult')}</h3>
          <p className="lh-help">{decision.fastScreen.used ? t.format('lh.guard.fastScreenUsed', { value: number(decision.fastScreen.latencyMs ?? 0, 0) }) : t('lh.guard.fastScreenSkipped')}{decision.escalated ? ` ${t('lh.guard.escalated')}` : ''}</p>
        </div>}
      </Card>
      <Card className="lh-card">
        <div className="lh-section-title"><h2><History size={16} />{t('lh.guard.audit')}</h2><Badge>{number(audit.data?.total ?? 0, 0)}</Badge></div>
        <ResourceState resource={audit} />
        {!audit.data?.entries.length ? <Empty>{t('lh.guard.auditEmpty')}</Empty> : <ol className="lh-guard-audit">{audit.data.entries.slice(0, 20).map(entry => <li key={entry.requestId}><Badge tone={ACTION_TONE[entry.action] ?? 'neutral'} className={`lh-guard-action is-${entry.action}`}>{t(`lh.guard.action.${entry.action}`)}</Badge><span>{t(`lh.guard.stage.${entry.stage}`)}</span><span className="lh-help">{entry.categories.join(', ') || t('lh.guard.noCategories')}</span></li>)}</ol>}
      </Card>
    </div>
  </div>
}
