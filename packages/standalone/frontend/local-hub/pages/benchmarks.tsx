import { useEffect, useState } from 'react'
import { Card, Badge, Button, Input } from '../../components/ui'
import { t } from '../../i18n.mjs'
import { Confirm, Field, Heading, JobQueue, Notice, number, ResourceState } from '../components'
import { hubRequest } from '../api'
import { capabilityState } from '../policy'
import { useHub, useHubResource } from '../state'
import type { Job, LlmModel, StudioProps } from '../types'

type Summary = { trialCount: number; ok: number; prefillTokS: number | null; decodeTokS: number | null; ttftMs: { median: number | null; p95: number | null } }
type BenchResult = { id: string; status: string; state: string; baseline: { status: string; metrics: Summary }; competitor: { engineId: string; status: string; metrics: Summary } | null;
  deltas: { decodePercent: number | null; prefillPercent: number | null; p95TtftPercent: number | null }; caveats: string[] }
export default function Benchmarks(_props: StudioProps) {
  const hub = useHub(), models = useHubResource<{ models: LlmModel[] }>(hub.module('llm') ? '/llm/models' : null)
  const [modelId, setModelId] = useState(''), [repetitions, setRepetitions] = useState(3), [operation, setOperation] = useState<'run' | 'compare'>(), [jobId, setJobId] = useState('')
  const result = useHubResource<{ result: BenchResult }>(jobId && hub.module('llm') ? `/llm/bench/${encodeURIComponent(jobId)}` : null)
  const jobState = hub.jobs.find(row => row.id === jobId)?.state
  useEffect(() => { if (jobId && jobState) void result.reload() }, [jobId, jobState])
  const available = capabilityState(hub.capability('llm.benchmark')) === 'available'
  return <><Heading page="benchmarks" /><Card className="lh-card"><div className="lh-form-grid"><Field label={t('lh.chat.model')}><select value={modelId} onChange={event => setModelId(event.target.value)}><option value="">—</option>{models.data?.models.filter(row => row.installed).map(model => <option key={model.id} value={model.id}>{model.displayName}</option>)}</select></Field><Field label={t('lh.benchmarks.repetitions')}><Input type="number" min={1} max={5} step={1} value={repetitions} onChange={event => setRepetitions(Number(event.target.value))} /></Field></div>{available ? <div className="lh-actions"><Button disabled={!modelId || Boolean(hub.pending)} onClick={() => setOperation('run')}>{t('lh.benchmarks.run')}</Button><Button variant="outline" disabled={!modelId || Boolean(hub.pending)} onClick={() => setOperation('compare')}>{t('lh.benchmarks.compare')}</Button></div> : <Notice>{t('lh.state.noCapability')}</Notice>}<p>{t('lh.benchmarks.caveat')}</p></Card>
    <ResourceState resource={result} /><Card className="lh-card"><div className="lh-section-title"><h2>OFM / Ollama</h2>{jobId && <Button variant="outline" onClick={result.reload}>{t('lh.action.retry')}</Button>}</div><div className="lh-table-scroll"><table><caption className="lh-help">{t('lh.benchmarks.caveat')}</caption><thead><tr><th>{t('lh.voice.provider')}</th><th>{t('lh.monitor.prefill')}</th><th>{t('lh.monitor.decode')}</th><th>p95 TTFT</th><th>{t('lh.job.state')}</th></tr></thead><tbody>{[{ name: 'OFM', row: result.data?.result.baseline }, { name: 'Ollama', row: result.data?.result.competitor }].map(({ name, row }) => <tr key={name}><th>{name}</th><td>{number(row?.metrics.prefillTokS)}</td><td>{number(row?.metrics.decodeTokS)}</td><td>{number(row?.metrics.ttftMs.p95)}</td><td><Badge>{row?.status ?? 'NOT_RUN'}</Badge></td></tr>)}<tr><th>Δ %</th><td>{number(result.data?.result.deltas.prefillPercent)}</td><td>{number(result.data?.result.deltas.decodePercent)}</td><td>{number(result.data?.result.deltas.p95TtftPercent)}</td><td>—</td></tr></tbody></table></div>{result.data?.result.caveats.map((text, index) => <p className="lh-help" key={index}>{text}</p>)}</Card><JobQueue filter={job => /bench/.test(job.kind)} />
    {operation && <Confirm title={t(operation === 'run' ? 'lh.benchmarks.run' : 'lh.benchmarks.compare')} onClose={() => setOperation(undefined)} busy={Boolean(hub.pending)} onConfirm={() => void hub.run('benchmarks', signal => hubRequest<{ job: Job }>(`/llm/bench/${operation}`, { modelId, repetitions, maxTokens: 128, concurrency: [1], ...(operation === 'compare' ? { competitor: 'ollama' } : {}) }, signal), value => { hub.addJob(value.job); setJobId(value.job.id); setOperation(undefined) })}><p>{t('lh.benchmarks.caveat')}</p></Confirm>}
  </>
}
