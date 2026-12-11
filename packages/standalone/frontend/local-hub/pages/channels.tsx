import { useState } from 'react'
import { Radio, ShieldCheck } from 'lucide-react'
import { Badge, Button, Card, Input } from '../../components/ui'
import { t } from '../../i18n.mjs'
import { CapabilityBadge, Confirm, Empty, Field, Heading, JobQueue, Notice, ResourceState, Time } from '../components'
import { hubApi } from '../api'
import { capabilityState } from '../policy'
import { useHub, useHubResource } from '../state'
import type { QqStatus, StudioProps } from '../types'

const steps = ['account', 'transport', 'pairing', 'test'] as const
export default function Channels(_props: StudioProps) {
  const hub = useHub(), active = hub.module('connectors')
  const resource = useHubResource<QqStatus>(active ? '/connectors/qq/status' : null)
  const [step, setStep] = useState(0), [text, setText] = useState(''), [inboundRef, setInboundRef] = useState('')
  const [pairCode, setPairCode] = useState<{ code: string; expiresAt: number }>(), [approve, setApprove] = useState('')
  const capability = hub.capability('connectors.qq.official'), available = capabilityState(capability) === 'available'
  const channel = resource.data?.channel
  return <><Heading page="channels" action={<CapabilityBadge capability={capability} />} /><ResourceState resource={resource} missing={!active} /><Notice warning>{t('lh.channels.safety')}</Notice>
    <div className="lh-section-title"><h2>QQ Official Bot</h2><Badge className="lh-experimental">{t('lh.state.experimental')}</Badge><Badge>{t('lh.state.notRun')}</Badge></div>
    <div className="lh-wizard-steps" role="group" aria-label="QQ">{steps.map((name, index) => <button key={name} className={step === index ? 'is-active' : ''} aria-pressed={step === index} onClick={() => setStep(index)}><span>{index + 1}</span>{t(`lh.channels.${name}`)}</button>)}</div>
    <Card className="lh-card lh-wizard"><h2>{t(`lh.channels.${steps[step]}`)}</h2>
      {step === 0 && <><Field label={t('lh.channels.appId')}><Input disabled value="" autoComplete="off" /></Field><Field label={t('lh.channels.appSecret')}><Input type="password" disabled value="" autoComplete="new-password" /></Field><Notice>{t('lh.channels.noCredentials')}</Notice><p className="lh-help">{channel?.configured ? t('lh.engine.ready') : t('lh.state.unverified')}</p></>}
      {step === 1 && <><div className="lh-title-icon"><Radio size={25} /><h3>{t('lh.channels.websocket')}</h3></div><p>{t('lh.channels.webhook')}</p><Notice>{t('lh.state.noCapability')}</Notice></>}
      {step === 2 && <>{!channel?.pairingRequests.length && <Empty>{t('lh.channels.noPairing')}</Empty>}{channel?.pairingRequests.map(request => <div className="lh-pairing" key={request.approvalId}><div className="lh-section-title"><Badge>{request.scene}</Badge><Time at={new Date(request.expiresAt).toISOString()} /></div><p><bdi>{request.actorFingerprint} · {request.conversationFingerprint}</bdi></p>{available && <Button variant="outline" onClick={() => setApprove(request.approvalId)}>{t('lh.channels.allow')}</Button>}</div>)}{pairCode && <p role="status"><bdi><code>{pairCode.code}</code></bdi><Time at={new Date(pairCode.expiresAt).toISOString()} /></p>}</>}
      {step === 3 && <><Field label={t('lh.channels.pairing')}><select value={inboundRef} onChange={event => setInboundRef(event.target.value)}><option value="">—</option>{resource.data?.observed.map(row => <option key={row.inboundRef} value={row.inboundRef}>{row.scene} · {row.conversationFingerprint}</option>)}</select></Field><Field label={t('lh.channels.testText')}><Input maxLength={1000} value={text} onChange={event => setText(event.target.value)} /></Field>{available ? <div className="lh-actions"><Button disabled={!text.trim() || !inboundRef || Boolean(hub.pending)} onClick={() => void hub.run('qq.test', signal => hubApi.qq.test(inboundRef, text, signal), value => hub.addJob(value.job))}>{t('lh.channels.test')}</Button><Button variant="outline" disabled={!inboundRef || Boolean(hub.pending)} onClick={() => void hub.run('qq.pairing', signal => hubApi.qq.pairing(inboundRef, signal), setPairCode)}>{t('lh.channels.issueCode')}</Button></div> : <Notice>{t('lh.state.noCapability')}</Notice>}</>}
      <div className="lh-dialog-footer"><Button variant="outline" disabled={step === 0} onClick={() => setStep(index => index - 1)}>{t('lh.action.previous')}</Button><Button variant="outline" disabled={step === 3} onClick={() => setStep(index => index + 1)}>{t('lh.action.next')}</Button></div>
    </Card><JobQueue filter={job => job.kind.startsWith('connectors')} />
    {approve && <Confirm title={t('lh.channels.allow')} onClose={() => setApprove('')} busy={Boolean(hub.pending)} onConfirm={() => void hub.run('qq.approve', signal => hubApi.qq.approve(approve, signal), () => { setApprove(''); void resource.reload() })}><p>{t('lh.channels.safety')}</p></Confirm>}
  </>
}
