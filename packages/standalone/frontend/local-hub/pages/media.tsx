import { useEffect, useState } from 'react'
import { Image as ImageIcon, Film } from '../../system/icons'
import { Badge, Button, Card, Input } from '../../components/ui'
import { WorkbenchDialog } from '../../components/workbench-dialog'
import { t } from '../../i18n.mjs'
import { bytes, CapabilityBadge, Confirm, Empty, Field, Heading, JobQueue, Notice, ResourceState, Time, VirtualList } from '../components'
import { hubApi } from '../api'
import { useHub, useHubResource } from '../state'
import { capabilityState, realEvidence } from '../policy'
import type { CatalogDto, InstalledDto } from '../wire'
import type { MediaAsset, StudioProps, Workflow } from '../types'

export default function MediaStudio({ kind, navigate }: StudioProps & { kind: 'image' | 'video' }) {
  const hub = useHub(), active = hub.module('media')
  const workflows = useHubResource<{ workflows: Workflow[] }>(active ? '/media/workflows' : null)
  const gallery = useHubResource<{ items: MediaAsset[]; total: number; quotaBytes: number; usedBytes: number }>(active ? `/media/gallery?kind=${kind}&limit=60` : null)
  const catalog = useHubResource<CatalogDto>(hub.module('hardware-catalog-downloads') ? '/catalog' : null), installed = useHubResource<InstalledDto>(hub.module('hardware-catalog-downloads') ? '/models' : null)
  const [workflowId, setWorkflowId] = useState(''), [values, setValues] = useState<Record<string, unknown>>({}), [selected, setSelected] = useState<MediaAsset>(), [remove, setRemove] = useState(false)
  const options = workflows.data?.workflows.filter(row => row.kind === kind) ?? []
  const workflow = options.find(row => row.id === workflowId) ?? options[0]
  const capability = hub.capability(kind === 'image' ? 'media.images.generate' : 'media.videos.generate')
  const model = catalog.data?.models.find(row => row.id === workflow?.modelId)
  const installedModel = installed.data?.models.find(row => row.id === workflow?.modelId)
  const engine = hub.status?.engines.find(row => row.descriptor.id === installedModel?.engineId && row.status.state === 'running')
  const available = capabilityState(capability) === 'available' && Boolean(workflow && model?.trusted && model.fit.fits && realEvidence(model.evidence) && engine)
  const fields = Object.entries(workflow?.inputs ?? {}).filter(([name, spec]) => !spec.modelFile && !['inputImage', 'maskImage'].includes(name))
  useEffect(() => { setValues({}) }, [workflow?.id])
  useEffect(() => { if (active && !hub.jobs.some(job => job.state === 'running' && job.kind.startsWith('media'))) void gallery.reload() }, [hub.jobs, active])
  return <><Heading page={kind} title={t(`lh.media.${kind}Title`)} description={t('lh.media.description')} action={<CapabilityBadge capability={capability} />} />
    <ResourceState resource={workflows} missing={!active} />
    <div className="lh-media-layout"><Card className="lh-card lh-media-controls"><h2>{t('lh.media.parameters')}</h2><Field label={t('lh.media.workflow')}><select value={workflow?.id ?? ''} onChange={event => setWorkflowId(event.target.value)} disabled={!options.length}><option value="" disabled>{t('lh.state.empty')}</option>{options.map(row => <option key={row.id} value={row.id}>{row.id}</option>)}</select></Field><Field label={t('lh.media.model')}><Input value={workflow?.modelId ?? '—'} readOnly /></Field>
      {fields.map(([name, spec]) => <Field key={name} label={name === 'prompt' ? t('lh.media.prompt') : name === 'negative' ? t('lh.media.negative') : name}>
        {['prompt', 'negative'].includes(name) ? <textarea rows={name === 'prompt' ? 4 : 2} value={String(values[name] ?? '')} onChange={event => setValues(state => ({ ...state, [name]: event.target.value }))} />
          : (spec.enum ?? spec.choices) ? <select value={String(values[name] ?? spec.default ?? '')} onChange={event => setValues(state => ({ ...state, [name]: event.target.value }))}>{(spec.enum ?? spec.choices ?? []).map(choice => <option key={choice}>{choice}</option>)}</select>
          : ['integer', 'number'].includes(spec.type) ? <Input type="number" value={typeof values[name] === 'number' ? values[name] as number : typeof spec.default === 'number' ? spec.default : ''} min={spec.min} max={spec.max} step={spec.step ?? (spec.type === 'integer' ? 1 : 'any')} onChange={event => setValues(state => ({ ...state, [name]: event.target.value === '' ? '' : Number(event.target.value) }))} />
          : <Input value={String(values[name] ?? spec.default ?? '')} onChange={event => setValues(state => ({ ...state, [name]: event.target.value }))} />}
      </Field>)}
      {!available && <Notice warning>{t('lh.media.fitWarning')}</Notice>}
      {available && workflow && engine ? <Button disabled={Boolean(hub.pending) || !String(values.prompt ?? '').trim() || Boolean(workflow.inputs.inputImage || workflow.inputs.maskImage)} busy={Boolean(hub.pending)} onClick={() => void hub.run('media.generate', signal => hubApi.media.generate(kind, { engineId: engine.descriptor.id, modelId: workflow.modelId, workflowId: workflow.id, params: values }, signal), value => hub.addJob(value.job))}>{t('lh.media.generate')}</Button> : <Notice>{t('lh.state.noCapability')}</Notice>}<Button variant="outline" onClick={() => navigate('models')}>{t('lh.action.chooseModel')}</Button>
    </Card><div className="lh-media-stage"><Card className="lh-card lh-canvas"><span className="lh-empty-icon">{kind === 'image' ? <ImageIcon size={34} /> : <Film size={34} />}</span><h2>{t('lh.media.canvas')}</h2><p>{t('lh.media.noAssets')}</p><Badge className="lh-experimental">{t('lh.state.experimental')}</Badge></Card><div className="lh-section-title"><h2>{t('lh.media.gallery')}</h2><span className="lh-help">{bytes(gallery.data?.usedBytes)} / {bytes(gallery.data?.quotaBytes)}</span></div><ResourceState resource={gallery} />
      <VirtualList rows={gallery.data?.items ?? []} className="lh-gallery" estimate={190} render={asset => <button className="lh-gallery-item" key={asset.id} onClick={() => setSelected(asset)}><Asset asset={asset} thumbnail /><span>{asset.kind} · {asset.width} × {asset.height}</span><Time at={asset.createdAt} /></button>} />
    </div></div>{available && <div className="lh-actions">{hub.jobs.filter(job => job.kind.startsWith('media') && job.state === 'failed').slice(0, 5).map(job => <Button key={job.id} variant="outline" disabled={Boolean(hub.pending)} onClick={() => void hub.run('media.retry', signal => hubApi.media.retry(job.id, signal), value => hub.addJob(value.job))}>{t('lh.media.retry')} · <bdi>{job.kind}</bdi></Button>)}</div>}<JobQueue filter={job => job.kind.startsWith('media')} />
    {selected && !remove && <WorkbenchDialog title={t('lh.media.details')} onClose={() => setSelected(undefined)}><div className="lh-dialog-body"><Asset asset={selected} /><dl className="lh-facts"><div><dt>{t('lh.models.downloadBytes')}</dt><dd>{bytes(selected.size)}</dd></div><div><dt>SHA-256</dt><dd className="lh-wrap"><bdi>{selected.sha256}</bdi></dd></div></dl><Time at={selected.createdAt} /><Button variant="outline" onClick={() => setRemove(true)}>{t('lh.action.delete')}</Button></div></WorkbenchDialog>}
    {selected && remove && <Confirm title={t('lh.action.delete')} onClose={() => setRemove(false)} busy={Boolean(hub.pending)} onConfirm={() => void hub.run('media.delete', signal => hubApi.media.remove(selected.id, signal), () => { setSelected(undefined); setRemove(false); void gallery.reload() })}><p>{t('lh.media.deleteHelp')}</p></Confirm>}
  </>
}
function Asset({ asset, thumbnail = false }: { asset: MediaAsset; thumbnail?: boolean }) {
  // Same-origin authenticated asset IDs only; no remote URLs or data URLs in DTOs.
  const source = `/api/management/local-hub/media/gallery/${encodeURIComponent(asset.id)}/file`
  if (asset.kind === 'video') return thumbnail ? <div className="lh-video-placeholder"><Film size={25} /></div> : <video src={source} controls preload="metadata" aria-label={t('lh.media.details')} />
  return <img src={source} alt={t('lh.media.details')} loading="lazy" decoding="async" />
}
