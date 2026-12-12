import { useEffect, useState } from 'react'
import { Badge, Button, Card } from '../../components/ui'
import { t } from '../../i18n.mjs'
import { bytes, Confirm, Empty, JobProgress, Notice, Time, VirtualList } from '../components'
import { hubApi } from '../api'
import { useHub, useHubResource } from '../state'
import { capabilityState, realEvidence, terminal } from '../policy'
import { marketApi } from './api'
import { useMarketAction, useMarketResource } from './hooks'
import { CommercialBadge, MarketResourceState, PlanWarnings } from './shared'
import type { Job, LlmModel } from '../types'
import type { MarketImport, Selection } from '../../../../local-hub/market/ui-dtos'

export function MarketJobs({ requests, onResume }: { requests: Map<string, Selection>; onResume(request?: Selection): void }) {
  const hub = useHub(), action = useMarketAction(), [cancel, setCancel] = useState<Job>()
  const [requested, setRequested] = useState<string[]>([]), rows = hub.jobs.filter(job => job.kind === 'market.download')
  return <Card className="lh-card lh-job-queue" id="lh-market-jobs" tabIndex={-1}><h2>{t('lh.market.jobs')}</h2>
    <p className="lh-help">{t('lh.market.resumeHelp')}</p>
    {!rows.length && <Empty>{t('lh.job.empty')}</Empty>}
    <VirtualList rows={rows} estimate={140} render={job => <div key={job.id} className="lh-job-row"><div className="lh-job-line"><strong><bdi>{requests.get(job.id)?.id ?? job.kind}</bdi></strong><Badge>{t(`lh.job.${job.state}`)}</Badge><Time at={job.updatedAt} /></div><p className="lh-help"><bdi>{job.phase} · {job.id}</bdi></p>{!terminal(job) && <JobProgress job={job} />}
      {job.errorCode && <Notice error><code>{job.errorCode}</code></Notice>}
      <div className="lh-actions">{!terminal(job) && <Button size="sm" variant="outline" disabled={Boolean(action.pending) || requested.includes(job.id)} onClick={() => setCancel(job)}>{t(requested.includes(job.id) ? 'lh.job.cancelling' : 'lh.action.cancel')}</Button>}{['cancelled', 'failed'].includes(job.state) && <Button variant="outline" size="sm" onClick={() => onResume(requests.get(job.id))}>{t('lh.market.resume')}</Button>}</div>
    </div>} />
    {action.error && <Notice error>{action.error}</Notice>}
    {cancel && <Confirm title={t('lh.action.cancel')} busy={Boolean(action.pending)} onClose={() => setCancel(undefined)} onConfirm={() => { const jobId = cancel.id; void action.run('cancel', signal => hubApi.cancel(jobId, signal), result => { hub.addJob(result.job); setRequested(values => [...values, jobId]); setCancel(undefined) }) }}><p>{t('lh.job.cancelHelp')}</p></Confirm>}
  </Card>
}

export function MarketLibrary({ onModels }: { onModels(): void }) {
  const hub = useHub(), action = useMarketAction(), imports = useMarketResource('imports', marketApi.imports)
  const models = useHubResource<{ models: LlmModel[] }>(hub.module('llm') ? '/llm/models' : null)
  const [remove, setRemove] = useState<MarketImport>(), [runModel, setRunModel] = useState<{ row: MarketImport; stop: boolean }>()
  useEffect(() => { void imports.reload(); if (hub.module('llm')) void models.reload() }, [hub.revision])
  const engine = hub.status?.engines.find(row => row.descriptor.id === 'llamacpp')
  return <Card className="lh-card lh-market-imports"><div className="lh-section-title"><h2>{t('lh.market.imports')}</h2><Button size="sm" variant="outline" onClick={onModels}>{t('lh.market.modelsLink')}</Button></div>
    <MarketResourceState resource={imports} />
    {!imports.loading && imports.data?.imports.length === 0 && <Empty>{t('lh.market.noImports')}</Empty>}
    <VirtualList rows={imports.data?.imports ?? []} estimate={240} render={row => {
      const model = models.data?.models.find(item => item.id === row.id)
      const capability = hub.capabilities.find(item => item.id === 'llm.chat' && (!item.modelId || item.modelId === row.id) && (!item.engineId || item.engineId === 'llamacpp'))
      const canRun = row.runnable && model?.installed && realEvidence(model.evidence) && capabilityState(capability) === 'available' && ['ready', 'running'].includes(engine?.status.state ?? '')
      return <div className="lh-market-import" key={row.id}><div className="lh-section-title"><h3><bdi>{row.displayName}</bdi></h3><Time at={row.createdAt} /></div><p className="lh-help"><bdi>{row.repo} · {row.quant ?? '—'} · {bytes(row.files.reduce((sum, file) => sum + file.size, 0))}</bdi></p><Notice warning>{t('lh.market.importWarning')}</Notice><CommercialBadge value={row.license.commercialOk} /><PlanWarnings codes={row.warnings} />
        {!row.runnable && <p className="lh-help">{t('lh.market.manualEngine')}</p>}
        {row.runnable && !canRun && <p className="lh-help">{t('lh.market.engineUnavailable')}</p>}
        <div className="lh-actions">{canRun && <Button variant="outline" disabled={Boolean(action.pending)} onClick={() => setRunModel({ row, stop: model.loaded })}>{t(model.loaded ? 'lh.action.stop' : 'lh.action.start')}</Button>}<Button variant="outline" size="sm" disabled={Boolean(action.pending)} onClick={() => setRemove(row)}>{t('lh.market.remove')}</Button></div>
      </div>
    }} />
    {action.error && <Notice error>{action.error}</Notice>}
    {remove && <Confirm title={t('lh.market.remove')} busy={Boolean(action.pending)} onClose={() => setRemove(undefined)} onConfirm={() => { const row = remove; void action.run('remove', signal => marketApi.remove(row.id, signal), () => { setRemove(undefined); void imports.reload(); void models.reload(); void hub.refresh() }) }}><p>{t('lh.market.removeHelp')}</p><bdi>{remove.displayName}</bdi></Confirm>}
    {runModel && <Confirm title={t(runModel.stop ? 'lh.action.stop' : 'lh.action.start')} busy={Boolean(action.pending)} onClose={() => setRunModel(undefined)} onConfirm={() => { const intent = runModel; void action.run('engine', signal => intent.stop ? hubApi.llm.stop(signal) : hubApi.llm.start(intent.row.id, signal), job => { hub.addJob(job); setRunModel(undefined); void models.reload() }) }}><Notice warning>{t('lh.market.importWarning')}</Notice><bdi>{runModel.row.displayName}</bdi></Confirm>}
  </Card>
}
