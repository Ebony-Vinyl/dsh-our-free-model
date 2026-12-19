import { useId, useRef, useState } from 'react'
import type { ReactNode } from 'react'
import { useVirtualizer } from '@tanstack/react-virtual'
import { AlertCircle, ArrowUpRight, Check, Circle, HardDrive, Info, RefreshCw, ShieldCheck, X } from '../system/icons'
import { Badge, Button, Card, Spinner, Tooltip } from '../components/ui'
import { WorkbenchDialog } from '../components/workbench-dialog'
import { t, numLocale } from '../i18n.mjs'
import { hubApi, hubFailure } from './api'
import { StudioIcon } from './icon-map'
import { capabilityState, progressFraction, realEvidence, terminal } from './policy'
import { useHub } from './state'
import type { Capability, Evidence, HardwareView, Job, ModelEntry } from './types'

export const number = (value: number | null | undefined, maximumFractionDigits = 1) => value == null || !Number.isFinite(value) ? '—' : new Intl.NumberFormat(numLocale(), { maximumFractionDigits }).format(value)
export const bytes = (value: number | null | undefined) => value == null || !Number.isFinite(value) ? '—' : value >= 1024 ** 3 ? `${number(value / 1024 ** 3)} GiB` : value >= 1024 ** 2 ? `${number(value / 1024 ** 2)} MiB` : `${number(value)} B`
export function Time({ at }: { at?: string | null }) {
  if (!at || !Number.isFinite(Date.parse(at))) return <span>—</span>
  return <time dateTime={at} title={new Date(at).toISOString()}>{new Intl.DateTimeFormat(numLocale(), { dateStyle: 'short', timeStyle: 'short' }).format(new Date(at))}</time>
}
export function Heading({ page, title, description, action }: { page: string; title?: string; description?: string; action?: ReactNode }) {
  return <header className="lh-heading"><div className="lh-heading-main"><span className="lh-heading-mark" aria-hidden="true"><StudioIcon page={page} size={25} weight="duotone" /></span><div><h1>{title ?? t(`lh.${page}.title`)}</h1><p>{description ?? t(`lh.${page}.description`)}</p></div></div>{action && <div className="lh-actions">{action}</div>}</header>
}
export function Notice({ children, warning = false, error = false }: { children: ReactNode; warning?: boolean; error?: boolean }) {
  return <div className={`lh-notice${warning ? ' lh-warning' : ''}${error ? ' lh-error' : ''}`} role={error ? 'alert' : undefined}><AlertCircle size={16} aria-hidden="true" /><div>{children}</div></div>
}
export function Empty({ children, action }: { children?: ReactNode; action?: ReactNode }) {
  return <div className="lh-empty"><span className="lh-empty-icon"><Circle size={24} weight="duotone" aria-hidden="true" /></span><p>{children ?? t('lh.state.empty')}</p>{action}</div>
}
export function ResourceState({ resource, missing }: { resource: { loading: boolean; error: string; reload(): void }; missing?: boolean }) {
  if (resource.loading) return <div className="lh-loading" role="status" aria-busy="true"><Spinner />{t('lh.state.loading')}</div>
  if (resource.error) return <Notice error><p>{resource.error}</p><Button size="sm" variant="outline" onClick={resource.reload}><RefreshCw size={14} />{t('lh.action.retry')}</Button></Notice>
  if (missing) return <Notice>{t('lh.state.noModule')}</Notice>
  return null
}
export function CapabilityBadge({ capability }: { capability?: Capability }) {
  const state = capabilityState(capability)
  return <Badge tone={state === 'available' ? 'success' : 'neutral'} className={state === 'experimental' ? 'lh-experimental' : ''}>
    {state === 'available' ? <ShieldCheck size={12} /> : <Info size={12} />}{t(`lh.state.${state === 'hidden' ? 'unverified' : state}`)}</Badge>
}
export function EvidenceFacts({ evidence }: { evidence?: Evidence | null }) {
  return <span className="lh-evidence"><Badge tone={realEvidence(evidence) ? 'success' : 'neutral'}>{evidence?.level ?? t('lh.state.notRun')}</Badge>{evidence?.at && <Time at={evidence.at} />}{evidence?.ref && <bdi><code>{evidence.ref}</code></bdi>}</span>
}
export function Gate({ capability, allowed = true, reason, children }: { capability?: Capability; allowed?: boolean; reason?: string; children: ReactNode }) {
  if (capabilityState(capability) !== 'available') return <Notice>{t('lh.state.noCapability')}</Notice>
  return <>{children}{!allowed && <p className="lh-help">{reason ?? t('lh.state.blocked')}</p>}</>
}
export function Field({ label, children, help }: { label: string; children: ReactNode; help?: ReactNode }) {
  const id = useId()
  return <label className="lh-field"><span>{label}</span>{children}{help && <span className="lh-help" id={id}>{help}</span>}</label>
}
export function Confirm({ title, children, onClose, onConfirm, busy = false }: { title: string; children: ReactNode; onClose(): void; onConfirm(): void; busy?: boolean }) {
  return <WorkbenchDialog title={title} onClose={onClose} busy={busy}><div className="lh-dialog-body">{children}</div><div className="lh-dialog-footer"><Button variant="outline" disabled={busy} onClick={onClose}>{t('lh.action.back')}</Button><Button busy={busy} onClick={onConfirm}>{t('lh.action.confirm')}</Button></div></WorkbenchDialog>
}
export function VirtualList<T>({ rows, render, height = 540, estimate = 190, className = '' }: { rows: T[]; render(row: T, index: number): ReactNode; height?: number; estimate?: number; className?: string }) {
  // Separate component avoids conditional hook calls when a list crosses 50 rows.
  if (rows.length <= 50) return <div className={className}>{rows.map((row, index) => <div key={index}>{render(row, index)}</div>)}</div>
  return <Windowed rows={rows} render={render} height={height} estimate={estimate} className={className} />
}
function Windowed<T>({ rows, render, height, estimate, className }: { rows: T[]; render(row: T, index: number): ReactNode; height: number; estimate: number; className: string }) {
  const parent = useRef<HTMLDivElement>(null)
  const virtual = useVirtualizer({ count: rows.length, getScrollElement: () => parent.current, estimateSize: () => estimate, overscan: 4 })
  return <div ref={parent} className={`lh-windowed ${className}`} style={{ height }} tabIndex={0} role="region" aria-label={t('lh.state.count').replace('{count}', number(rows.length))}>
    <div style={{ height: virtual.getTotalSize(), position: 'relative' }}>{virtual.getVirtualItems().map(item => <div key={item.key} data-index={item.index} ref={virtual.measureElement} style={{ position: 'absolute', top: 0, left: 0, width: '100%', transform: `translateY(${item.start}px)` }}>{render(rows[item.index], item.index)}</div>)}</div>
  </div>
}
export function JobProgress({ job }: { job: Job }) {
  const ratio = progressFraction(job.progress)
  return <div className="lh-job-progress"><progress max={1} {...(ratio === undefined ? {} : { value: ratio })} aria-label={t('lh.job.title')} /><span>{ratio === undefined ? t('lh.job.indeterminate') : `${number(ratio * 100, 0)}%`}{job.progress?.unit === 'bytes' && ` · ${bytes(job.progress.done)} / ${bytes(job.progress.total)}`}</span></div>
}
export function JobQueue({ filter }: { filter?: (job: Job) => boolean }) {
  const hub = useHub(), rows = hub.jobs.filter(row => !filter || filter(row))
  const [confirm, setConfirm] = useState<Job>(), [cancelled, setCancelled] = useState<string[]>([])
  const cancel = () => {
    if (!confirm) return
    const jobId = confirm.id
    void hub.run('cancel:' + jobId, signal => hubApi.cancel(jobId, signal), value => { hub.addJob(value.job); setCancelled(ids => [...ids, jobId]); setConfirm(undefined) })
  }
  return <Card className="lh-card lh-job-queue"><div className="lh-section-title"><h2>{t('lh.job.title')}</h2><Badge>{number(rows.length)}</Badge></div>
    {!rows.length ? <Empty>{t('lh.job.empty')}</Empty> : <VirtualList rows={rows} estimate={118} render={job => <div className="lh-job-row" key={job.id}>
      <div className="lh-job-line"><strong><bdi>{job.kind}</bdi></strong><Badge tone={job.state === 'failed' ? 'warning' : 'neutral'}>{t(`lh.job.${job.state}`)}</Badge><Time at={job.updatedAt} /></div>
      <div className="lh-job-line"><span className="lh-help">{t('lh.job.phase')}: <bdi>{job.phase}</bdi></span>{!terminal(job) && <Button size="sm" variant="outline" disabled={Boolean(hub.pending) || cancelled.includes(job.id)} onClick={() => setConfirm(job)}>{cancelled.includes(job.id) ? t('lh.job.cancelling') : t('lh.action.cancel')}</Button>}</div>
      {!terminal(job) && <JobProgress job={job} />}{job.errorCode && <p className="lh-help">{hubFailure({ code: job.errorCode })} <code>{job.errorCode}</code></p>}
    </div>} />}
    {confirm && <Confirm title={t('lh.action.cancel')} busy={Boolean(hub.pending)} onClose={() => setConfirm(undefined)} onConfirm={cancel}><p>{t('lh.job.cancelHelp')}</p><bdi><code>{confirm.kind}</code></bdi></Confirm>}
  </Card>
}
export function LicenseFacts({ license }: { license: ModelEntry['license'] }) {
  return <div className="lh-badges"><Badge>{t('lh.models.codeLicense')}: <bdi>{license.code}</bdi></Badge><Badge>{t('lh.models.weightLicense')}: <bdi>{license.weights}</bdi></Badge><Badge tone={license.commercialOk === true ? 'success' : 'warning'}>{t(`lh.models.commercial${license.commercialOk === true ? 'Yes' : license.commercialOk === false ? 'No' : 'Unknown'}`)}</Badge></div>
}
export function HardwareCard({ hardware }: { hardware?: HardwareView | null }) {
  const location = hardware?.locations.find(row => !row.isSystem) ?? hardware?.locations[0]
  return <Card className="lh-card lh-hardware"><div className="lh-section-title"><div className="lh-title-icon"><HardDrive size={20} weight="duotone" /><div><h2>{t('lh.overview.computer')}</h2><span className="lh-help">{t('lh.overview.snapshot')}</span></div></div>{hardware && <Time at={hardware.collectedAt} />}</div>
    <h3>{hardware?.cpu.label ?? '—'}</h3>{hardware && <p>{t.format('lh.overview.threads', { cores: number(hardware.cpu.cores, 0), threads: number(hardware.cpu.threads, 0) })}</p>}
    {!hardware && <p>{t('lh.overview.noHardware')}</p>}
    {hardware?.gpus.map(gpu => <p key={gpu.id}>{t(gpu.memoryMode === 'dedicated' ? 'lh.overview.discreteGpu' : 'lh.overview.gpu')}{gpu.memoryMode === 'shared' && <span className="lh-help"> · {t('lh.overview.gpuShared')}</span>}</p>)}
    <div className="lh-resource-grid"><div><span className="lh-help">{t('lh.overview.ram')}</span><strong>{bytes(hardware?.ram.totalBytes)}</strong><p className="lh-help">{t.format('lh.overview.freeRam', { value: bytes(hardware?.ram.availableBytes) })}</p></div><div><span className="lh-help">{t('lh.overview.disk')} {location && <bdi>{location.label}</bdi>}</span><strong>{bytes(location?.freeBytes)}</strong><p className="lh-help">{t('lh.models.locationHelp')}</p></div></div>
    {hardware?.locations.filter(row => row.isSystem && row.freeBytes !== null && row.freeBytes < 20 * 1000 ** 3).map(row => <Notice key={row.id} warning>{t.format('lh.overview.lowDisk', { label: row.label, value: bytes(row.freeBytes) })}</Notice>)}
  </Card>
}
export function EngineList() {
  const hub = useHub()
  return <Card className="lh-card"><h2>{t('lh.settings.engines')}</h2>{!hub.status?.engines.length ? <Empty>{t('lh.settings.noEngines')}</Empty> : <div className="lh-list">{hub.status.engines.map(engine => <div key={engine.descriptor.id} className="lh-engine-row"><div><strong>{engine.descriptor.displayName}</strong><p className="lh-help"><bdi>{engine.status.version ?? '—'} · {engine.status.backend ?? '—'} · {engine.descriptor.codeLicense}</bdi></p></div><Badge>{t(`lh.engine.${engine.status.state}`)}</Badge><p className="lh-help">{t('lh.models.stagesHelp')}</p></div>)}</div>}</Card>
}
export function StageFact({ label, value }: { label: string; value: boolean }) {
  return <span className="lh-stage">{value ? <Check size={13} /> : <Circle size={13} />}<span>{label}</span><span className="lh-sr-only">{value ? t('lh.job.succeeded') : t('lh.state.unverified')}</span></span>
}
export function LinkAction({ children, onClick }: { children: ReactNode; onClick(): void }) {
  return <Button size="sm" variant="outline" onClick={onClick}>{children}<ArrowUpRight size={14} /></Button>
}
