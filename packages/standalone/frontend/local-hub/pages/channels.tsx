import { useEffect, useRef, useState } from 'react'
import { Radio, ShieldCheck } from '../../system/icons'
import { Badge, Button, Card, Input } from '../../components/ui'
import { t } from '../../i18n.mjs'
import { CapabilityBadge, Confirm, Empty, Field, Heading, JobQueue, Notice, ResourceState, Time } from '../components'
import { hubApi } from '../api'
import { capabilityState, realEvidence } from '../policy'
import { useHub, useHubResource } from '../state'
import type { LlmModel, QqCredentialsStatus, QqStatus, StudioProps } from '../types'

const steps = ['account', 'transport', 'pairing', 'test'] as const
export default function Channels(_props: StudioProps) {
  const hub = useHub(), active = hub.module('connectors')
  const resource = useHubResource<QqStatus>(active ? '/connectors/qq/status' : null)
  const credentials = useHubResource<QqCredentialsStatus>(active ? '/connectors/qq/credentials' : null)
  const models = useHubResource<{ models: LlmModel[] }>(hub.module('llm') ? '/llm/models' : null)
  const [step, setStep] = useState(0), [text, setText] = useState(''), [inboundRef, setInboundRef] = useState('')
  const [appId, setAppId] = useState(''), [modelId, setModelId] = useState(''), [credentialAction, setCredentialAction] = useState<'overwrite' | 'delete'>()
  const secretInput = useRef<HTMLInputElement>(null)
  const [pairCode, setPairCode] = useState<{ code: string; expiresAt: number }>(), [approve, setApprove] = useState('')
  const capability = hub.capability('connectors.qq.official'), available = capabilityState(capability) === 'available'
  const channel = resource.data?.channel
  const canStore = active && Boolean(credentials.data) && !credentials.error
  useEffect(() => { if (active) void resource.reload() }, [hub.revision, active])
  useEffect(() => () => { if (secretInput.current) secretInput.current.value = '' }, [])
  const saveCredentials = (overwrite = false) => {
    if (!canStore || hub.pending || !secretInput.current?.value || !/^[a-zA-Z0-9_-]{4,64}$/.test(appId)) return
    if (credentials.data?.configured && !overwrite) { setCredentialAction('overwrite'); return }
    // The write-only secret stays in this input until submission. It is never
    // placed in React state, a URL, a log, or browser persistence.
    const clientSecret = secretInput.current.value; secretInput.current.value = ''
    setCredentialAction(undefined)
    void hub.run('qq.credentials', signal => hubApi.qq.saveCredentials({ appId, clientSecret, confirmOverwrite: overwrite }, signal), value => { credentials.setData(value); setAppId(''); void resource.reload() })
  }
  return <><Heading page="channels" action={<CapabilityBadge capability={capability} />} /><ResourceState resource={resource} missing={!active} /><Notice warning>{t('lh.channels.safety')}</Notice>
    <div className="lh-section-title"><h2>QQ Official Bot</h2><Badge className="lh-experimental">{t('lh.state.experimental')}</Badge><Badge>{t('lh.state.notRun')}</Badge></div>
    <div className="lh-wizard-steps" role="group" aria-label="QQ">{steps.map((name, index) => <button key={name} className={step === index ? 'is-active' : ''} aria-pressed={step === index} onClick={() => setStep(index)}><span>{index + 1}</span>{t(`lh.channels.${name}`)}</button>)}</div>
    <Card className="lh-card lh-wizard"><h2>{t(`lh.channels.${steps[step]}`)}</h2>
      {step === 0 && <><ResourceState resource={credentials} /><Field label={t('lh.channels.appId')}><Input disabled={!canStore || Boolean(hub.pending)} value={appId} maxLength={64} autoComplete="off" onChange={event => setAppId(event.target.value)} /></Field><Field label={t('lh.channels.appSecret')}><input className="ui-input" ref={secretInput} type="password" disabled={!canStore || Boolean(hub.pending)} maxLength={4096} autoComplete="new-password" /></Field>{canStore ? <><Notice>{t('lh.channels.credentialHelp')}</Notice><div className="lh-actions"><Button disabled={!appId || Boolean(hub.pending)} busy={hub.pending === 'qq.credentials'} onClick={() => saveCredentials()}>{t('lh.action.save')}</Button>{credentials.data?.configured && <Button variant="outline" disabled={Boolean(hub.pending)} onClick={() => setCredentialAction('delete')}>{t('lh.channels.removeCredentials')}</Button>}</div><p className="lh-help">{credentials.data?.appIdMasked ?? t('lh.state.unverified')}</p></> : <Notice>{t('lh.channels.noCredentials')}</Notice>}</>}
      {step === 1 && <><div className="lh-title-icon"><Radio size={25} /><h3>{t('lh.channels.websocket')}</h3></div><p>{t('lh.channels.webhook')}</p><Badge>{channel?.state ?? '—'}</Badge><Field label={t('lh.channels.model')}><select value={modelId} onChange={event => setModelId(event.target.value)}><option value="">—</option>{models.data?.models.filter(row => row.installed && realEvidence(row.evidence)).map(row => <option key={row.id} value={row.id}>{row.displayName}</option>)}</select></Field><p className="lh-help">{t('lh.channels.modelHelp')}</p>{available ? <Button disabled={!credentials.data?.configured || !modelId || Boolean(hub.pending)} onClick={() => void hub.run('qq.connect', signal => hubApi.qq.connect(modelId, signal), value => { hub.addJob(value.job); void resource.reload() })}>{t('lh.channels.connect')}</Button> : <Notice>{t('lh.state.noCapability')}</Notice>}{channel && channel.state !== 'stopped' && <Button variant="outline" disabled={Boolean(hub.pending)} onClick={() => void hub.run('qq.stop', signal => hubApi.qq.stop(signal), value => hub.addJob(value.job))}>{t('lh.action.stop')}</Button>}</>}
      {step === 2 && <>{!channel?.pairingRequests.length && <Empty>{t('lh.channels.noPairing')}</Empty>}{channel?.pairingRequests.map(request => <div className="lh-pairing" key={request.approvalId}><div className="lh-section-title"><Badge>{request.scene}</Badge><Time at={new Date(request.expiresAt).toISOString()} /></div><p><bdi>{request.actorFingerprint} · {request.conversationFingerprint}</bdi></p>{available && <Button variant="outline" onClick={() => setApprove(request.approvalId)}>{t('lh.channels.allow')}</Button>}</div>)}{pairCode && <p role="status"><bdi><code>{pairCode.code}</code></bdi><Time at={new Date(pairCode.expiresAt).toISOString()} /></p>}</>}
      {step === 3 && <><Field label={t('lh.channels.pairing')}><select value={inboundRef} onChange={event => setInboundRef(event.target.value)}><option value="">—</option>{resource.data?.observed.map(row => <option key={row.inboundRef} value={row.inboundRef}>{row.scene} · {row.conversationFingerprint}</option>)}</select></Field><Field label={t('lh.channels.testText')}><Input maxLength={1000} value={text} onChange={event => setText(event.target.value)} /></Field>{available ? <div className="lh-actions"><Button disabled={!text.trim() || !inboundRef || Boolean(hub.pending)} onClick={() => void hub.run('qq.test', signal => hubApi.qq.test(inboundRef, text, signal), value => hub.addJob(value.job))}>{t('lh.channels.test')}</Button><Button variant="outline" disabled={!inboundRef || Boolean(hub.pending)} onClick={() => void hub.run('qq.pairing', signal => hubApi.qq.pairing(inboundRef, signal), setPairCode)}>{t('lh.channels.issueCode')}</Button></div> : <Notice>{t('lh.state.noCapability')}</Notice>}</>}
      <div className="lh-dialog-footer"><Button variant="outline" disabled={step === 0} onClick={() => setStep(index => index - 1)}>{t('lh.action.previous')}</Button><Button variant="outline" disabled={step === 3} onClick={() => setStep(index => index + 1)}>{t('lh.action.next')}</Button></div>
    </Card><JobQueue filter={job => job.kind.startsWith('connectors')} />
    {approve && <Confirm title={t('lh.channels.allow')} onClose={() => setApprove('')} busy={Boolean(hub.pending)} onConfirm={() => void hub.run('qq.approve', signal => hubApi.qq.approve(approve, signal), () => { setApprove(''); void resource.reload() })}><p>{t('lh.channels.safety')}</p></Confirm>}
    {credentialAction && <Confirm title={t(credentialAction === 'delete' ? 'lh.channels.removeCredentials' : 'lh.channels.replaceCredentials')} onClose={() => setCredentialAction(undefined)} busy={Boolean(hub.pending)} onConfirm={() => { if (credentialAction === 'overwrite') saveCredentials(true); else void hub.run('qq.credentials.delete', signal => hubApi.qq.deleteCredentials(signal), value => { credentials.setData(value); setCredentialAction(undefined); if (secretInput.current) secretInput.current.value = ''; void resource.reload() }) }}><p>{t('lh.channels.replaceHelp')}</p><bdi>{credentials.data?.appIdMasked}</bdi></Confirm>}
  </>
}
