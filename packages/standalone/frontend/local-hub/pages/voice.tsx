import { useEffect, useRef, useState } from 'react'
import { AudioLines, CircleStop, Headphones, Play, Plus, ShieldCheck, Volume2 } from 'lucide-react'
import { Badge, Button, Card, Input, Switch } from '../../components/ui'
import { WorkbenchDialog } from '../../components/workbench-dialog'
import { management } from '../../management'
import { t } from '../../i18n.mjs'
import { CapabilityBadge, Confirm, Empty, Field, Heading, Notice, ResourceState, number } from '../components'
import { hubApi, hubFailure, hubRequest, hubStream } from '../api'
import { useHub, useHubResource } from '../state'
import { capabilityState } from '../policy'
import { PcmPlayer, playPcm } from '../audio'
import type { StudioProps, VoiceProfile, VoiceProvider } from '../types'

export default function Voice(_props: StudioProps) {
  const hub = useHub(), active = hub.module('voice')
  const profiles = useHubResource<{ profiles: VoiceProfile[] }>(active ? '/voice/profiles' : null)
  const providers = useHubResource<{ providers: VoiceProvider[] }>(active ? '/voice/providers' : null)
  const [profileId, setProfileId] = useState(''), [draft, setDraft] = useState(''), [cloudConsent, setCloudConsent] = useState(false)
  const [playing, setPlaying] = useState(false), [buffered, setBuffered] = useState(0), [error, setError] = useState('')
  const [edit, setEdit] = useState<VoiceProfile | 'new'>(), [revoke, setRevoke] = useState<VoiceProfile>()
  const player = useRef<PcmPlayer | null>(null), stream = useRef<AbortController | null>(null), session = useRef('')
  const profile = profiles.data?.profiles.find(row => row.id === profileId) ?? profiles.data?.profiles[0]
  const binding = profile?.bindings.find(row => row.capabilities.includes('tts'))
  const provider = providers.data?.providers.find(row => row.id === binding?.engineId)
  const cloud = provider?.id === 'nvidia' || provider?.status.backend === 'cloud'
  const canSpeak = capabilityState(hub.capability('voice.fetch-stream')) === 'available'
    && capabilityState(hub.capability(`voice.engine.${provider?.id}`)) === 'available'
    && Boolean(profile && !profile.consent.revokedAt && provider && ['ready', 'running'].includes(provider.status.state))
  const canEdit = capabilityState(hub.capability('voice.profiles')) === 'available'
  const stop = () => {
    stream.current?.abort(); player.current?.stop(); setPlaying(false); setBuffered(0)
    const current = session.current; session.current = ''
    if (current) void hubApi.voice.stop(current).catch(() => {})
  }
  useEffect(() => () => { stream.current?.abort(); player.current?.close(); const current = session.current; if (current) void hubApi.voice.stop(current).catch(() => {}) }, [])
  useEffect(() => { stop(); setCloudConsent(false) }, [profile?.id])
  const speak = async () => {
    if (!canSpeak || !draft.trim() || playing || (cloud && !cloudConsent) || !profile || !provider) return
    if (/[\[\]<>]/.test(draft)) { setError(hubFailure({ code: 'LH_INVALID_INPUT' })); return }
    stop(); setError(''); const controller = new AbortController(); stream.current = controller
    player.current ??= new PcmPlayer(); setPlaying(true)
    try {
      await player.current.open() // user gesture, before ticket/network awaits
      const ticket = await hubApi.voice.ticket(controller.signal)
      session.current = crypto.randomUUID()
      const response = await hubStream('/voice/stream', controller.signal, { ticket: ticket.ticket, sessionId: session.current, profileId: profile.id,
        engineId: provider.id, text: draft.trim(), language: profile.languages[0], style: { emotion: 'neutral', speed: 1 }, trialAcknowledged: Boolean(cloud && cloudConsent), cloudAuthorized: Boolean(cloud && cloudConsent) }, 'application/vnd.ofm.voice+pcm;version=1')
      await playPcm(response, player.current, controller.signal, setBuffered)
    } catch (reason) { if (!controller.signal.aborted) setError(hubFailure(reason)) }
    finally { if (stream.current === controller) { stream.current = null; session.current = ''; setPlaying(false); setBuffered(0) } }
  }
  return <><Heading page="voice" action={<CapabilityBadge capability={hub.capability('voice.fetch-stream')} />} /><ResourceState resource={profiles} missing={!active} /><ResourceState resource={providers} />
    <div className="lh-voice-layout"><Card className="lh-card lh-voice-library"><div className="lh-section-title"><h2>{t('lh.voice.profiles')}</h2>{canEdit && <Button size="icon" variant="outline" aria-label={t('lh.voice.new')} onClick={() => setEdit('new')}><Plus size={15} /></Button>}</div>
      {!profiles.data?.profiles.length && <Empty>{t('lh.voice.noProfiles')}</Empty>}
      {profiles.data?.profiles.map(row => <button key={row.id} className={`lh-voice-choice${row.id === profile?.id ? ' is-active' : ''}`} aria-pressed={row.id === profile?.id} onClick={() => setProfileId(row.id)}><span className="lh-icon-box"><AudioLines size={19} /></span><span><strong>{row.name}</strong><small>{row.languages.join(' · ')}</small></span>{row.consent.revokedAt && <ShieldCheck size={16} />}</button>)}
      <div className="lh-divider" /><h3>{t('lh.voice.provider')}</h3>{providers.data?.providers.map(row => <div key={row.id} className="lh-provider"><span>{row.descriptor.displayName}</span><Badge>{t(`lh.engine.${row.status.state}`)}</Badge></div>)}
    </Card><div className="lh-voice-editor"><Card className="lh-card"><h2>{t('lh.voice.text')}</h2><Field label={t('lh.voice.text')}><textarea rows={6} maxLength={1000} value={draft} onChange={event => setDraft(event.target.value)} /></Field><div className="lh-section-title"><div className="lh-badges"><Badge>{t('lh.voice.neutral')}</Badge></div><span className="lh-help">{number(Array.from(draft).length, 0)} / 1000</span></div><p className="lh-help">{t('lh.voice.syntax')}</p><div className="lh-form-grid"><Field label={t('lh.voice.profile')}><select value={profile?.id ?? ''} disabled={!profiles.data?.profiles.length} onChange={event => setProfileId(event.target.value)}><option value="" disabled>{t('lh.voice.noProfiles')}</option>{profiles.data?.profiles.map(row => <option key={row.id} value={row.id}>{row.name}</option>)}</select></Field><Field label={t('lh.voice.speed')}><Input readOnly value="1.0×" /></Field></div>
      <div className="lh-reference"><h3>{t('lh.voice.reference')}</h3><p>{t('lh.voice.referenceHelp')}</p><p className="lh-help">{t('lh.voice.noClone')}</p></div>
      {cloud && <><Notice warning>{t('lh.voice.nvidiaNotice')}</Notice><label className="lh-checkbox"><input type="checkbox" checked={cloudConsent} onChange={event => setCloudConsent(event.target.checked)} />{t('lh.voice.cloudConsent')}</label></>}
      {canSpeak ? <div className="lh-actions"><Button onClick={() => void speak()} busy={playing} disabled={!draft.trim() || (cloud && !cloudConsent)}><Play size={16} />{t('lh.voice.preview')}</Button>{playing && <Button variant="outline" onClick={stop}><CircleStop size={16} />{t('lh.voice.stop')}</Button>}</div> : <Notice>{t('lh.state.noCapability')}</Notice>}
      {error && <Notice error>{error}</Notice>}<p className="lh-help">{t('lh.voice.noAutoplay')}</p>{playing && <p role="status">{t.format('lh.voice.buffer', { value: number(buffered, 0) })}</p>}
      {canEdit && profile && <div className="lh-actions"><Button variant="outline" onClick={() => setEdit(profile)}>{t('lh.voice.edit')}</Button><Button variant="outline" onClick={() => setRevoke(profile)}>{t('lh.action.delete')}</Button></div>}
    </Card><Card className="lh-card"><div className="lh-section-title"><h2><Headphones size={17} /> {t('lh.voice.latency')}</h2><Badge>{t('lh.state.notMeasured')}</Badge></div><p className="lh-latency">— <small>ms</small></p><p className="lh-help">{t('lh.voice.latencyHelp')}</p></Card><Card className="lh-card"><h2>{t('lh.voice.dictation')}</h2><p>{t('lh.state.noCapability')}</p></Card></div></div>
    {edit && <ProfileEditor profile={edit === 'new' ? undefined : edit} providers={providers.data?.providers ?? []} onClose={() => setEdit(undefined)} onSaved={() => { setEdit(undefined); void profiles.reload() }} />}
    {revoke && <Confirm title={t('lh.action.delete')} onClose={() => setRevoke(undefined)} busy={Boolean(hub.pending)} onConfirm={() => void hub.run('voice.delete', signal => management(`/local-hub/voice/profiles/${encodeURIComponent(revoke.id)}`, {}, signal, { method: 'DELETE' }), () => { setRevoke(undefined); void profiles.reload() })}><p>{t('lh.voice.referenceHelp')}</p><strong>{revoke.name}</strong></Confirm>}
  </>
}
function ProfileEditor({ profile, providers, onClose, onSaved }: { profile?: VoiceProfile; providers: VoiceProvider[]; onClose(): void; onSaved(): void }) {
  const hub = useHub(), [name, setName] = useState(profile?.name ?? ''), [consent, setConsent] = useState(false)
  const provider = providers.find(row => row.id === profile?.bindings[0]?.engineId) ?? providers.find(row => row.id !== 'nvidia')
  const save = () => {
    if (!consent || !name.trim() || !provider) return
    // New profiles need a complete engine-owned binding. If not published,
    // creation stays unavailable instead of guessing a model or weight digest.
    if (!profile) return
    const next = { ...profile, name: name.trim() }
    void hub.run('voice.profile', signal => management(`/local-hub/voice/profiles/${encodeURIComponent(profile.id)}`, { profile: next, expectedRevision: profile.revision }, signal, { method: 'PUT' }), onSaved)
  }
  return <WorkbenchDialog title={t(profile ? 'lh.voice.edit' : 'lh.voice.new')} onClose={onClose} busy={Boolean(hub.pending)}><div className="lh-dialog-body"><Field label={t('lh.voice.name')}><Input value={name} maxLength={80} onChange={event => setName(event.target.value)} /></Field><Notice>{t('lh.voice.referenceHelp')}</Notice><label className="lh-checkbox"><input type="checkbox" checked={consent} onChange={event => setConsent(event.target.checked)} />{t('lh.voice.consent')}</label>{profile ? <Button onClick={save} busy={Boolean(hub.pending)} disabled={!consent || !name.trim()}>{t('lh.action.save')}</Button> : <Notice>{t('lh.state.noCapability')}</Notice>}</div></WorkbenchDialog>
}
