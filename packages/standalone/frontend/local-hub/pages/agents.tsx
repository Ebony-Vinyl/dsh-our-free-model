import { useState } from 'react'
import { Bot, Eye, ScanLine, ShieldCheck, Volume2 } from 'lucide-react'
import { Badge, Button, Card, Switch } from '../../components/ui'
import { t } from '../../i18n.mjs'
import { CapabilityBadge, Empty, Heading, JobQueue, Notice, ResourceState, VirtualList } from '../components'
import { moduleRoutes } from '../module-contracts'
import { useHub, useHubResource } from '../state'
import type { AgentRow, StudioProps } from '../types'

export default function Agents(_props: StudioProps) {
  const hub = useHub(), [detected, setDetected] = useState(false), [selected, setSelected] = useState<string[]>([])
  const [scopes, setScopes] = useState({ mouth: true, eyes: true, autoSpeak: false, routeChange: false })
  const rows = useHubResource<{ agents: AgentRow[] }>(detected ? moduleRoutes.agents : null)
  const capability = hub.capability('agents.configure')
  const detect = () => { setDetected(true); if (detected) void rows.reload() }
  return <><Heading page="agents" action={moduleRoutes.agents ? <Button variant="outline" onClick={detect}><ScanLine size={16} />{t('lh.agents.detect')}</Button> : <CapabilityBadge capability={capability} />} />
    <Notice><strong>{t('lh.agents.permission')}</strong><p>{t('lh.agents.modeHelp')}</p></Notice><ResourceState resource={rows} />
    <div className="lh-agent-layout"><section>{!rows.data?.agents.length ? <Card className="lh-card"><Empty>{t('lh.agents.noAgents')}</Empty></Card> : <VirtualList rows={rows.data.agents} className="lh-agent-grid" estimate={240} render={agent => <Card key={agent.id} className="lh-card lh-agent-card"><div className="lh-section-title"><span className="lh-icon-box"><Bot size={24} /></span><input type="checkbox" aria-label={agent.name} checked={selected.includes(agent.id)} disabled={agent.mode === 'UNSUPPORTED' || agent.mode === 'MANUAL' || agent.detection !== 'detected'} onChange={event => setSelected(ids => event.target.checked ? [...ids, agent.id] : ids.filter(id => id !== agent.id))} /></div><div className="lh-section-title"><h2>{agent.name}</h2><Badge>{agent.mode}</Badge></div><p><bdi>{agent.version ?? '—'}</bdi></p><div className="lh-badges">{agent.capabilityIds.map(id => <Badge key={id}><bdi>{id}</bdi></Badge>)}</div><p className="lh-help"><bdi>{agent.connection}</bdi></p>{agent.reasonCodes.map(reason => <p className="lh-help" key={reason}><bdi><code>{reason}</code></bdi></p>)}</Card>} />}</section>
      <aside><Card className="lh-card lh-agent-review"><span className="lh-overline">REVIEW BEFORE APPLY</span><h2>{t('lh.agents.review')}</h2><p className="lh-help">{t('lh.agents.reviewHelp')}</p>{(['mouth', 'eyes', 'autoSpeak', 'routeChange'] as const).map(key => <div className="lh-switch-row" key={key}><span>{t(`lh.agents.${key}`)}</span><Switch aria-label={t(`lh.agents.${key}`)} checked={scopes[key]} onCheckedChange={value => setScopes(state => ({ ...state, [key]: value }))} /></div>)}<div className="lh-divider" /><p>{t('lh.agents.noPlan')}</p><Notice>{t('lh.state.noCapability')}</Notice></Card></aside></div>
    <JobQueue filter={job => /agents|mouth|eyes/.test(job.kind)} />
  </>
}
