import { useEffect, useState } from 'react'
import { Bot, ScanLine } from 'lucide-react'
import { Badge, Button, Card, Switch } from '../../components/ui'
import { WorkbenchDialog } from '../../components/workbench-dialog'
import { t } from '../../i18n.mjs'
import { CapabilityBadge, Confirm, Empty, Heading, JobQueue, Notice, ResourceState, VirtualList } from '../components'
import { hubRequest } from '../api'
import { capabilityState } from '../policy'
import { useHub, useHubResource } from '../state'
import type { Job, StudioProps } from '../types'

type Agent = { agentId: string; name: string; version?: string; detected: boolean | null; mode: 'AUTO' | 'SEMI' | 'MANUAL'; reason: string; state: string; canPreview: boolean; lastError: string | null;
  capabilities: { mcp: boolean | null; hooks: boolean | null; instructions: boolean | null; providerBaseUrl: boolean | null }; activation: string }
type AgentView = { agents: Agent[]; mouth: { state: string; backendReady: boolean; enabled: boolean }; eyes: { state: string; backendReady: boolean; enabled: boolean } }
type Plan = { planId: string; agentId: string; state: 'preview'; experimental: boolean; activation: string; diff: { key: string; action: string }[];
  toggles: { mouth: boolean; eyes: boolean; instructions: boolean; provider: boolean; hooks: boolean } }
export default function Agents(_props: StudioProps) {
  const hub = useHub(), [detected, setDetected] = useState(false), [selected, setSelected] = useState('')
  const [scopes, setScopes] = useState({ mouth: true, eyes: true, autoSpeak: false, routeChange: false }), [plan, setPlan] = useState<Plan>()
  const [confirm, setConfirm] = useState<'apply' | 'rollback'>()
  const active = hub.module('agents')
  const rows = useHubResource<AgentView>(detected && active ? '/agents' : null)
  const journals = useHubResource<{ entries: { agentId: string; receiptId: string; state: string; experimental: boolean }[] }>(detected && active ? '/agents/journal' : null)
  const capability = hub.capability('agents.install'), canWrite = capabilityState(capability) === 'available'
  const agent = rows.data?.agents.find(row => row.agentId === selected)
  const detect = () => { setDetected(true); if (detected) void rows.reload() }
  const preview = () => { if (!agent?.canPreview) return; void hub.run('agents.preview', signal => hubRequest<Plan>('/agents/plan', { agentId: agent.agentId, mouth: scopes.mouth, eyes: scopes.eyes, instructions: true, provider: scopes.routeChange, hooks: scopes.autoSpeak }, signal), setPlan) }
  useEffect(() => { setPlan(undefined) }, [selected, scopes])
  return <><Heading page="agents" action={<Button variant="outline" disabled={!active || Boolean(hub.pending)} onClick={detect}><ScanLine size={16} />{t('lh.agents.detect')}</Button>} />
    <Notice><strong>{t('lh.agents.permission')}</strong><p>{t('lh.agents.modeHelp')}</p></Notice><ResourceState resource={rows} missing={!active} />
    {rows.data && <div className="lh-badges"><Badge>{t('lh.agents.mouth')}: {rows.data.mouth.state}</Badge><Badge>{t('lh.agents.eyes')}: {rows.data.eyes.state}</Badge></div>}
    <div className="lh-agent-layout"><section>{!rows.data?.agents.length ? <Card className="lh-card"><Empty>{t('lh.agents.noAgents')}</Empty></Card> : <VirtualList rows={rows.data.agents} className="lh-agent-grid" estimate={240} render={row => <Card key={row.agentId} className="lh-card lh-agent-card"><div className="lh-section-title"><span className="lh-icon-box"><Bot size={24} /></span><input type="radio" name="local-agent" aria-label={row.name} checked={selected === row.agentId} disabled={!row.canPreview} onChange={() => setSelected(row.agentId)} /></div><div className="lh-section-title"><h2>{row.name}</h2><Badge>{row.mode}</Badge></div><p><bdi>{row.version ?? '—'}</bdi></p><div className="lh-badges">{Object.entries(row.capabilities).map(([id, supported]) => <Badge key={id}><bdi>{id}</bdi>: {supported === null ? '—' : supported ? '✓' : '—'}</Badge>)}</div><p className="lh-help"><bdi>{row.state}</bdi></p><p className="lh-help"><bdi><code>{row.lastError ?? row.reason}</code></bdi></p></Card>} />}</section>
      <aside><Card className="lh-card lh-agent-review"><span className="lh-overline">REVIEW BEFORE APPLY</span><h2>{t('lh.agents.review')}</h2><p className="lh-help">{t('lh.agents.reviewHelp')}</p>{(['mouth', 'eyes', 'autoSpeak', 'routeChange'] as const).map(key => <div className="lh-switch-row" key={key}><span>{t(`lh.agents.${key}`)}</span><Switch aria-label={t(`lh.agents.${key}`)} checked={scopes[key]} onCheckedChange={value => setScopes(state => ({ ...state, [key]: value }))} /></div>)}<div className="lh-divider" />{agent?.canPreview ? <Button variant="outline" busy={hub.pending === 'agents.preview'} disabled={Boolean(hub.pending)} onClick={preview}>{t('lh.action.preview')}</Button> : <p>{t('lh.agents.noPlan')}</p>}<CapabilityBadge capability={capability} />{!canWrite && <Notice>{t('lh.state.noCapability')}</Notice>}{canWrite && selected && <div className="lh-actions"><Button variant="outline" disabled={Boolean(hub.pending)} onClick={() => setConfirm('rollback')}>{t('lh.action.rollback')}</Button><Button variant="outline" disabled={Boolean(hub.pending)} onClick={() => void hub.run('agents.test', signal => hubRequest('/agents/test', { agentId: selected }, signal), () => void rows.reload())}>{t('lh.action.test')}</Button></div>}</Card></aside></div>
    {journals.data?.entries.length ? <Card className="lh-card"><h2>{t('lh.agents.journal')}</h2>{journals.data.entries.map(row => <p key={`${row.agentId}:${row.receiptId}`}><bdi>{row.agentId}</bdi> · <bdi>{row.state}</bdi></p>)}</Card> : null}
    <JobQueue filter={job => /agents|mouth|eyes/.test(job.kind)} />
    {plan && !confirm && <WorkbenchDialog title={t('lh.agents.review')} onClose={() => setPlan(undefined)}><div className="lh-dialog-body"><p>{t('lh.agents.reviewHelp')}</p><pre className="lh-diff">{plan.diff.map(row => `${row.action} ${row.key}`).join('\n')}</pre><p><bdi>{plan.activation}</bdi></p>{canWrite ? <Button onClick={() => setConfirm('apply')}>{t('lh.agents.apply')}</Button> : <Notice>{t('lh.state.noCapability')}</Notice>}</div></WorkbenchDialog>}
    {confirm && <Confirm title={t(confirm === 'apply' ? 'lh.agents.apply' : 'lh.action.rollback')} onClose={() => setConfirm(undefined)} busy={Boolean(hub.pending)} onConfirm={() => void hub.run(`agents.${confirm}`, signal => hubRequest<{ job: Job }>(`/agents/${confirm}`, confirm === 'apply' ? { planId: plan?.planId } : { agentId: selected }, signal), value => { hub.addJob(value.job); setPlan(undefined); setConfirm(undefined); void journals.reload() })}><p>{t('lh.agents.reviewHelp')}</p><p>{agent?.name}</p></Confirm>}
  </>
}
