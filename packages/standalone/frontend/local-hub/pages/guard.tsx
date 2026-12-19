import { displayModelName } from '../../eac-models'
import { useEffect, useState } from 'react'
import { History, ListChecks, Save, ShieldAlert, ShieldCheck, ShieldQuestion, SlidersHorizontal } from '../../system/icons'
import { Badge, Button, Card } from '../../components/ui'
import { t } from '../../i18n.mjs'
import { Empty, Field, Heading, Notice, number, ResourceState } from '../components'
import { capabilityApi, useCapabilityAction } from '../capability-api'
import { useHub, useHubResource } from '../state'
import type { GuardAudit, GuardDecideRequest, GuardDecideResult, GuardDecision, GuardPolicy, GuardStage } from '../capability-types'
import type { StudioProps } from '../types'
import '../capability.css'

const ACTION_TONE: Record<string, 'success' | 'warning' | 'neutral'> = {
  allow: 'success', review: 'warning', redact: 'warning', block: 'neutral',
}
function parseRulesJson(source: string): GuardPolicy['rules'] | null {
  try {
    const value: unknown = JSON.parse(source)
    if (!Array.isArray(value) || value.length > 64) return null
    const categories = new Set<string>()
    return value.map(rule => {
      if (!rule || typeof rule !== 'object' || Array.isArray(rule) || Object.keys(rule).some(key => !['category', 'action', 'threshold'].includes(key))) throw new Error()
      const row = rule as Record<string, unknown>, category = typeof row.category === 'string' ? row.category.trim().toLowerCase().replace(/[\s_]+/g, '-') : ''
      if (!/^[a-z0-9][a-z0-9.-]{0,79}$/.test(category) || ['constructor', 'prototype', '__proto__'].includes(category)
        || !['allow', 'block', 'redact', 'review'].includes(String(row.action)) || typeof row.threshold !== 'number'
        || !Number.isFinite(row.threshold) || row.threshold < 0 || row.threshold > 1 || categories.has(category)) throw new Error()
      categories.add(category)
      return { category, action: row.action as GuardPolicy['rules'][number]['action'], threshold: row.threshold }
    })
  } catch { return null }
}

function StructuredDecision() {
  const action = useCapabilityAction()
  const [input, setInput] = useState(''), [optionsText, setOptionsText] = useState('')
  const [threshold, setThreshold] = useState(''), [fallback, setFallback] = useState('')
  const [result, setResult] = useState<GuardDecideResult>()
  const options = [...new Set(optionsText.split(/[,，\r\n]+/).map(value => value.trim()).filter(Boolean))]
  const optionsError = options.length < 2 || options.length > 20 ? t('lh.guard.decide.optionsCountInvalid')
    : options.some(value => value.length > 160 || /[\u0000-\u001f]/.test(value)) ? t('lh.guard.decide.optionInvalid') : ''
  const thresholdValue = threshold.trim() === '' ? undefined : Number(threshold)
  const thresholdInvalid = thresholdValue !== undefined && (!Number.isFinite(thresholdValue) || thresholdValue < 0 || thresholdValue > 1)
  const decision = useHub().capability('routing.decide')
  const canRun = !action.locked && !!decision && Boolean(input.trim()) && input.length <= 16000 && !optionsError && !thresholdInvalid && (!fallback || options.includes(fallback))
  const changed = () => { setResult(undefined); action.clearError() }
  const run = () => {
    if (!canRun || action.busy) return
    const body: GuardDecideRequest = { input: input.trim(), options,
      ...(thresholdValue === undefined ? {} : { threshold: thresholdValue }), ...(fallback ? { fallback } : {}) }
    setResult(undefined)
    void action.run('decide', signal => capabilityApi.guard.decide(body, signal), setResult)
  }
  const hasConfidence = result && typeof result.confidence === 'number' && Number.isFinite(result.confidence) && result.confidence >= 0 && result.confidence <= 1
  return <section className="lh-guard-decide" aria-labelledby="lh-guard-decide-title">
    <div className="lh-title-icon lh-cap-card-title"><ListChecks size={18} aria-hidden="true" /><h2 id="lh-guard-decide-title">{t('lh.guard.decide.title')}</h2></div>
    <p className="lh-help">{t('lh.guard.decide.description')}</p>
    <div className="lh-cap-grid lh-guard-decide-grid">
      <Card className="lh-card"><form onSubmit={event => { event.preventDefault(); run() }}>
        <Field label={t('lh.guard.decide.input')}><textarea rows={6} maxLength={16000} required value={input} disabled={Boolean(action.busy)} placeholder={t('lh.guard.decide.inputPlaceholder')} onChange={event => { setInput(event.target.value); changed() }} /></Field>
        <Field label={t('lh.guard.decide.options')} help={t('lh.guard.decide.optionsHelp')}><textarea rows={4} required value={optionsText} disabled={Boolean(action.busy)} aria-invalid={Boolean(optionsText.trim() && optionsError)} placeholder={t('lh.guard.decide.optionsPlaceholder')} onChange={event => {
          const source = event.target.value
          setOptionsText(source)
          if (!source.split(/[,，\r\n]+/).some(value => value.trim() === fallback)) setFallback('')
          changed()
        }} /></Field>
        {optionsText.trim() && optionsError && <Notice error>{optionsError}</Notice>}
        <div className="lh-guard-decide-controls">
          <Field label={t('lh.guard.decide.threshold')} help={t('lh.guard.decide.thresholdHelp')}><input type="number" min={0} max={1} step="any" value={threshold} placeholder="0.7" disabled={Boolean(action.busy)} aria-invalid={thresholdInvalid} onChange={event => { setThreshold(event.target.value); changed() }} /></Field>
          <Field label={t('lh.guard.decide.fallback')} help={t('lh.guard.decide.fallbackHelp')}><select value={fallback} disabled={Boolean(action.busy)} onChange={event => { setFallback(event.target.value); changed() }}><option value="">{t('lh.guard.decide.noFallback')}</option>{options.map(option => <option key={option} value={option}>{option}</option>)}</select></Field>
        </div>
        {thresholdInvalid && <Notice error>{t('lh.guard.decide.thresholdInvalid')}</Notice>}
        {action.error && <Notice error>{action.error}</Notice>}
        <Button type="submit" className="lh-cap-full" busy={action.busy === 'decide'} disabled={!canRun || Boolean(action.busy)}><ListChecks size={16} />{t('lh.guard.decide.run')}</Button>
      </form></Card>
      <Card className="lh-card" aria-busy={action.busy === 'decide'} aria-live="polite">
        <h3>{t('lh.guard.decide.result')}</h3>
        {action.busy === 'decide' ? <ResourceState resource={{ loading: true, error: '', reload: run }} /> : !result ? <Empty>{t('lh.guard.decide.empty')}</Empty> : <div className="lh-cap-reveal" key={`${result.decision}:${result.confidence}:${result.fallbackUsed}`}>
          {result.fallbackUsed ? <Notice warning>{t('lh.guard.decide.fallbackUsed')}</Notice> : result.decision === null ? <Notice warning>{t('lh.guard.decide.noDecision')}</Notice> : null}
          <dl className="lh-facts">
            <div><dt>{t('lh.guard.decide.choice')}</dt><dd><bdi>{result.decision ?? t('lh.guard.decide.choiceEmpty')}</bdi></dd></div>
            <div><dt>{t('lh.guard.decide.confidence')}</dt><dd><bdi>{hasConfidence ? String(result.confidence) : t('lh.guard.decide.notProvided')}</bdi></dd></div>
            <div><dt>{t('lh.guard.decide.appliedThreshold')}</dt><dd>{number(result.threshold, 20)}</dd></div>
            <div><dt>{t('lh.guard.decide.model')}</dt><dd><bdi>{action.locked ? 'EAC' : displayModelName(result.model)}</bdi></dd></div>
          </dl>
          <p className="lh-help">{t('lh.guard.decide.confidenceHelp')}</p>
          <h3>{t('lh.guard.decide.reason')}</h3><p className="lh-cap-prose">{result.reason}</p>
          <details className="lh-cap-details"><summary>{t('lh.guard.decide.rawJson')}</summary><pre className="lh-cap-json">{JSON.stringify(result, null, 2)}</pre></details>
        </div>}
      </Card>
    </div>
  </section>
}

export default function Guard(_props: StudioProps) {
  const policies = useHubResource<{ policies: GuardPolicy[] }>('/guard/policies')
  const audit = useHubResource<GuardAudit>('/guard/audit'), action = useCapabilityAction(), policyAction = useCapabilityAction()
  const [text, setText] = useState(''), [stage, setStage] = useState<GuardStage>('input')
  const [policyId, setPolicyId] = useState('default'), [fastScreen, setFastScreen] = useState(true)
  const [newPolicyId, setNewPolicyId] = useState('')
  const [decision, setDecision] = useState<GuardDecision>(), [rulesText, setRulesText] = useState('[]'), [policySaved, setPolicySaved] = useState(false), [policyValidationError, setPolicyValidationError] = useState('')
  const selectedPolicy = policies.data?.policies.find(policy => policy.id === policyId)
  useEffect(() => { if (selectedPolicy) { setRulesText(JSON.stringify(selectedPolicy.rules, null, 2)); setPolicySaved(false); setPolicyValidationError('') } }, [selectedPolicy?.id])
  const savePolicy = () => {
    const rules = parseRulesJson(rulesText)
    if (!rules) { setPolicySaved(false); setPolicyValidationError(t('lh.guard.rulesInvalid')); return }
    const target = newPolicyId.trim() || policyId
    if (!/^[a-z0-9][a-z0-9.-]{0,79}$/.test(target)) { setPolicySaved(false); setPolicyValidationError(t('lh.guard.policyIdInvalid')); return }
    setPolicyValidationError('')
    policyAction.clearError(); setPolicySaved(false)
    void policyAction.run('save-policy', signal => capabilityApi.guard.updatePolicy(target, rules, signal), value => {
      policies.setData(current => ({ policies: [...(current?.policies ?? []).filter(row => row.id !== value.policy.id), value.policy] }))
      setPolicyId(value.policy.id)
      setNewPolicyId('')
      setPolicySaved(true)
    })
  }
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
    <div className="lh-cap-model">{icon}<div><span>{t('lh.guard.currentModel')}</span><strong><bdi>{action.locked ? 'EAC' : displayModelName(decision?.model ?? 'eac/nemotron-3.5-content-safety')}</bdi></strong></div></div>
    <ResourceState resource={policies} />
    {action.error && <Notice error>{action.error}<div className="lh-actions"><Button size="sm" variant="outline" disabled={action.locked} onClick={run}>{t('lh.action.retry')}</Button></div></Notice>}
    <div className="lh-cap-grid lh-review-grid">
      <Card className="lh-card">
        <div className="lh-title-icon lh-cap-card-title"><ShieldCheck size={18} /><h2>{t('lh.guard.input')}</h2></div>
        <Field label={t('lh.guard.text')}><textarea rows={8} value={text} disabled={Boolean(action.busy)} placeholder={t('lh.guard.textPlaceholder')} onChange={event => { setText(event.target.value); setDecision(undefined) }} /></Field>
        <Field label={t('lh.guard.stage')}><select value={stage} disabled={Boolean(action.busy)} onChange={event => setStage(event.target.value as GuardStage)}><option value="input">{t('lh.guard.stage.input')}</option><option value="output">{t('lh.guard.stage.output')}</option></select></Field>
        <Field label={t('lh.guard.policy')}><select value={policyId} disabled={Boolean(action.busy)} onChange={event => { setPolicyId(event.target.value); setDecision(undefined) }}>{(policies.data?.policies ?? []).map(policy => <option key={policy.id} value={policy.id}>{policy.id}</option>)}</select></Field>
        <label className="lh-guard-toggle"><input type="checkbox" checked={fastScreen} disabled={Boolean(action.busy)} onChange={event => setFastScreen(event.target.checked)} />{t('lh.guard.fastScreen')}</label>
        <p className="lh-help">{t('lh.guard.streamNote')}</p>
        <Button className="lh-cap-full" busy={action.busy === 'screen'} disabled={action.locked || !text.trim() || Boolean(action.busy)} onClick={run}><ShieldCheck size={16} />{t('lh.guard.run')}</Button>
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
      <Card className="lh-card lh-guard-policy"><div className="lh-title-icon lh-cap-card-title"><SlidersHorizontal size={18} /><h2>{t('lh.guard.editPolicy')}</h2></div>
        <Field label={t('lh.guard.policy')}><select value={policyId} disabled={Boolean(policyAction.busy)} onChange={event => { setPolicyId(event.target.value); setPolicySaved(false) }}>{(policies.data?.policies ?? []).map(policy => <option key={policy.id} value={policy.id}>{policy.id}</option>)}</select></Field>
        <Field label={t('lh.guard.newPolicyId')} help={t('lh.guard.newPolicyIdHelp')}><input value={newPolicyId} disabled={Boolean(policyAction.busy)} placeholder={t('lh.guard.newPolicyIdPlaceholder')} onChange={event => { setNewPolicyId(event.target.value); setPolicySaved(false); setPolicyValidationError('') }} /></Field>
        <Field label={t('lh.guard.rulesJson')} help={t('lh.guard.rulesHelp')}><textarea rows={12} spellCheck={false} value={rulesText} disabled={!selectedPolicy || Boolean(policyAction.busy)} aria-invalid={Boolean(rulesText.trim() && !parseRulesJson(rulesText))} onChange={event => { setRulesText(event.target.value); setPolicySaved(false); setPolicyValidationError(''); policyAction.clearError() }} /></Field>
        {!parseRulesJson(rulesText) && <Notice error>{policyValidationError || t('lh.guard.rulesInvalid')}</Notice>}{policyAction.error && <Notice error>{policyAction.error}</Notice>}{policySaved && <Notice>{t('lh.guard.policySaved')}</Notice>}
        <Button disabled={!selectedPolicy || !parseRulesJson(rulesText) || Boolean(policyAction.busy)} busy={policyAction.busy === 'save-policy'} onClick={savePolicy}><Save size={15} />{t('lh.guard.savePolicy')}</Button>
      </Card>
    </div>
    <StructuredDecision />
  </div>
}
