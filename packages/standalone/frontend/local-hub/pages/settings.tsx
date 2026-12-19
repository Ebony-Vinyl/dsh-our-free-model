import { useState } from 'react'
import { ExternalLink, FileText, Globe, Lock, ShieldCheck } from '../../system/icons'
import { Badge, Button, Card } from '../../components/ui'
import { WorkbenchDialog } from '../../components/workbench-dialog'
import { t } from '../../i18n.mjs'
import notices from '../../../../../scripts/standalone-third-party.txt?raw'
import { EngineList, Heading, Notice, ResourceState, Time } from '../components'
import { useHub, useHubResource } from '../state'
import { hubRequest, acceptedJob } from '../api'
import { capabilityState } from '../policy'
import type { Job } from '../types'
import type { CatalogDto, LocationDto } from '../wire'
import { Confirm, bytes } from '../components'
import type { StudioProps } from '../types'

export default function Settings(_props: StudioProps) {
  const hub = useHub(), [tab, setTab] = useState('engines'), [showNotices, setShowNotices] = useState(false)
  const [command, setCommand] = useState<{ path: string; body: unknown; label: string }>()
  const catalog = useHubResource<CatalogDto>(hub.module('hardware-catalog-downloads') ? '/catalog' : null)
  const location = useHubResource<LocationDto>(hub.module('hardware-catalog-downloads') ? '/model-location' : null)
  const lifecycle = capabilityState(hub.capability('llm.tuning')) === 'available'
  const logs = useHubResource<{ records: { at?: string; code: string; cursor?: string }[]; cursor: string }>(tab === 'logs' && hub.module('llm') ? '/llm/logs' : null)
  const tabs = ['engines', 'licenses', 'network', 'data', 'logs']
  return <><Heading page="settings" /><div className="lh-tabs" role="group" aria-label={t('lh.nav.settings')}>{tabs.map(name => <Button key={name} variant="ghost" aria-pressed={tab === name} onClick={() => setTab(name)}>{t(`lh.settings.${name}`)}</Button>)}</div>
    {tab === 'engines' && <><EngineList />{lifecycle && <Card className="lh-card"><h2>llama.cpp</h2><div className="lh-actions"><Button variant="outline" disabled={Boolean(hub.pending)} onClick={() => setCommand({ path: '/llm/verify', body: {}, label: t('lh.action.verify') })}>{t('lh.action.verify')}</Button><Button variant="outline" disabled={Boolean(hub.pending)} onClick={() => setCommand({ path: '/llm/stop', body: {}, label: t('lh.action.stop') })}>{t('lh.action.stop')}</Button>{catalog.data?.engines.filter(row => row.family === 'llama.cpp' && row.trusted && row.executableTrustReady && row.release).map(row => <Button key={row.id} variant="outline" onClick={() => setCommand({ path: '/llm/install', body: { version: row.release, backend: row.backends[0], os: row.platforms[0], arch: row.arch }, label: `${t('lh.action.install')} ${row.displayName}` })}>{t('lh.action.install')} {row.displayName}</Button>)}</div></Card>}<Card className="lh-card"><h2>{t('lh.settings.versions')}</h2><p>{t('lh.settings.noRollback')}</p></Card><Card className="lh-card"><h2>{t('lh.settings.modules')}</h2><div className="lh-badges">{hub.status?.modules.map(module => <Badge key={module.id}><bdi>{module.id}</bdi></Badge>)}</div>{!hub.status?.modules.length && <p>{t('lh.state.noModule')}</p>}</Card></>}
    {tab === 'licenses' && <><Card className="lh-card"><h2><ShieldCheck size={18} /> {t('lh.settings.licenses')}</h2><p className="lh-help">{t('lh.models.fitHelp')}</p><Notice>{t('lh.models.commercialUnknown')}</Notice><div className="lh-table-scroll"><table><thead><tr><th>{t('lh.settings.engines')}</th><th>{t('lh.models.codeLicense')}</th><th>{t('lh.models.weightLicense')}</th><th>{t('lh.models.commercial')}</th></tr></thead><tbody>{hub.status?.engines.map(engine => <tr key={engine.descriptor.id}><th>{engine.descriptor.displayName}</th><td>{engine.descriptor.codeLicense}</td><td>—</td><td>{t('lh.models.commercialUnknown')}</td></tr>)}</tbody></table></div><a href="#local-studio-notices" onClick={event => { event.preventDefault(); setShowNotices(true) }}>{t('lh.settings.notices')} <ExternalLink size={13} /></a></Card><Notice warning>{t('lh.voice.nvidiaNotice')}</Notice></>}
    {tab === 'network' && <Card className="lh-card"><h2><Globe size={18} /> {t('lh.settings.network')}</h2><p>{t('lh.settings.networkHelp')}</p><dl className="lh-facts"><div><dt>Local Studio UI</dt><dd>same-origin /api/management/local-hub</dd></div></dl><Notice>{t('lh.state.unavailable')}</Notice><Notice warning>{t('lh.voice.nvidiaNotice')}</Notice></Card>}
    {tab === 'data' && <Card className="lh-card"><h2><Lock size={18} /> {t('lh.settings.data')}</h2><p>{location.data?.location.label ?? '—'} · {bytes(location.data?.location.availableBytes)}</p><p>{t('lh.models.locationHelp')}</p>{location.data?.location.changeSupported && capabilityState(hub.capability('local-hub/downloads')) === 'available' ? <Button onClick={() => setCommand({ path: '/model-location', body: {}, label: t('lh.models.location') })}>{t('lh.models.location')}</Button> : <Notice>{t('lh.state.unavailable')}</Notice>}</Card>}
    {tab === 'logs' && <Card className="lh-card"><div className="lh-section-title"><h2>{t('lh.settings.logs')}</h2><Button size="sm" variant="outline" onClick={logs.reload} disabled={!hub.module('llm')}>{t('lh.action.retry')}</Button></div><p className="lh-help">{t('lh.settings.logsHelp')}</p><ResourceState resource={logs} missing={!hub.module('llm')} />{!logs.data?.records.length && <p>{t('lh.settings.noLogs')}</p>}<div className="lh-log-tail">{logs.data?.records.slice(-100).map((record, index) => <p key={record.cursor ?? index}><Time at={record.at} /> <bdi><code>{record.code}</code></bdi></p>)}</div></Card>}
    {showNotices && <WorkbenchDialog title={t('lh.settings.notices')} onClose={() => setShowNotices(false)}><div id="local-studio-notices" className="lh-dialog-body"><pre className="lh-notices-text">{notices}</pre></div></WorkbenchDialog>}
    {command && <Confirm title={command.label} onClose={() => setCommand(undefined)} busy={Boolean(hub.pending)} onConfirm={() => void hub.run(command.path, async signal => acceptedJob(await hubRequest<Job | { jobId: string }>(command.path, command.body, signal), signal), job => { hub.addJob(job); setCommand(undefined) })}><p>{t('lh.models.stagesHelp')}</p></Confirm>}
  </>
}
