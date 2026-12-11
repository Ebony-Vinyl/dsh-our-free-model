import { useState } from 'react'
import { ExternalLink, FileText, Globe, Lock, ShieldCheck } from 'lucide-react'
import { Badge, Button, Card } from '../../components/ui'
import { WorkbenchDialog } from '../../components/workbench-dialog'
import { t } from '../../i18n.mjs'
import notices from '../../../../../scripts/standalone-third-party.txt?raw'
import { EngineList, Heading, Notice, ResourceState, Time } from '../components'
import { useHub, useHubResource } from '../state'
import type { StudioProps } from '../types'

export default function Settings(_props: StudioProps) {
  const hub = useHub(), [tab, setTab] = useState('engines'), [showNotices, setShowNotices] = useState(false)
  const logs = useHubResource<{ records: { at?: string; code: string; cursor?: string }[]; cursor: string }>(tab === 'logs' && hub.module('llm') ? '/llm/logs' : null)
  const tabs = ['engines', 'licenses', 'network', 'data', 'logs']
  return <><Heading page="settings" /><div className="lh-tabs" role="group" aria-label={t('lh.nav.settings')}>{tabs.map(name => <Button key={name} variant="ghost" aria-pressed={tab === name} onClick={() => setTab(name)}>{t(`lh.settings.${name}`)}</Button>)}</div>
    {tab === 'engines' && <><EngineList /><Card className="lh-card"><h2>{t('lh.settings.versions')}</h2><p>{t('lh.settings.noRollback')}</p></Card><Card className="lh-card"><h2>{t('lh.settings.modules')}</h2><div className="lh-badges">{hub.status?.modules.map(module => <Badge key={module.id}><bdi>{module.id}</bdi></Badge>)}</div>{!hub.status?.modules.length && <p>{t('lh.state.noModule')}</p>}</Card></>}
    {tab === 'licenses' && <><Card className="lh-card"><h2><ShieldCheck size={18} /> {t('lh.settings.licenses')}</h2><p className="lh-help">{t('lh.models.fitHelp')}</p><Notice>{t('lh.models.commercialUnknown')}</Notice><div className="lh-table-scroll"><table><thead><tr><th>{t('lh.settings.engines')}</th><th>{t('lh.models.codeLicense')}</th><th>{t('lh.models.weightLicense')}</th><th>{t('lh.models.commercial')}</th></tr></thead><tbody>{hub.status?.engines.map(engine => <tr key={engine.descriptor.id}><th>{engine.descriptor.displayName}</th><td>{engine.descriptor.codeLicense}</td><td>—</td><td>{t('lh.models.commercialUnknown')}</td></tr>)}</tbody></table></div><a href="#local-studio-notices" onClick={event => { event.preventDefault(); setShowNotices(true) }}>{t('lh.settings.notices')} <ExternalLink size={13} /></a></Card><Notice warning>{t('lh.voice.nvidiaNotice')}</Notice></>}
    {tab === 'network' && <Card className="lh-card"><h2><Globe size={18} /> {t('lh.settings.network')}</h2><p>{t('lh.settings.networkHelp')}</p><dl className="lh-facts"><div><dt>Local Studio UI</dt><dd>same-origin /api/management/local-hub</dd></div></dl><Notice>{t('lh.state.unavailable')}</Notice><Notice warning>{t('lh.voice.nvidiaNotice')}</Notice></Card>}
    {tab === 'data' && <Card className="lh-card"><h2><Lock size={18} /> {t('lh.settings.data')}</h2><p>{t('lh.models.locationHelp')}</p><Notice>{t('lh.state.unavailable')}</Notice></Card>}
    {tab === 'logs' && <Card className="lh-card"><div className="lh-section-title"><h2>{t('lh.settings.logs')}</h2><Button size="sm" variant="outline" onClick={logs.reload} disabled={!hub.module('llm')}>{t('lh.action.retry')}</Button></div><p className="lh-help">{t('lh.settings.logsHelp')}</p><ResourceState resource={logs} missing={!hub.module('llm')} />{!logs.data?.records.length && <p>{t('lh.settings.noLogs')}</p>}<div className="lh-log-tail">{logs.data?.records.slice(-100).map((record, index) => <p key={record.cursor ?? index}><Time at={record.at} /> <bdi><code>{record.code}</code></bdi></p>)}</div></Card>}
    {showNotices && <WorkbenchDialog title={t('lh.settings.notices')} onClose={() => setShowNotices(false)}><div id="local-studio-notices" className="lh-dialog-body"><pre className="lh-notices-text">{notices}</pre></div></WorkbenchDialog>}
  </>
}
