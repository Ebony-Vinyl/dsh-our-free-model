import { useEffect, useId, useRef, useState } from 'react'
import { Download, KeyRound, X } from '../../system/icons'
import { Badge, Button, Card, Input } from '../../components/ui'
import { t } from '../../i18n.mjs'
import { bytes, Empty, Field, Notice, number } from '../components'
import { useHub, useHubResource } from '../state'
import { marketApi } from './api'
import { useMarketAction, useMarketResource } from './hooks'
import { canDownloadPlan, ggufPlan, needsToken, pinnedRepo, selection, totalFileBytes } from './model'
import { markdownLines, SafeMarkdown } from './markdown'
import { CommercialBadge, FreshnessNotice, GatedBadge, MarketResourceState, PlanWarnings } from './shared'
import type { DownloadPlan, MarketFile, Selection } from '../../../../local-hub/market/ui-dtos'
import type { LocationDto } from '../wire'

export function MarketDetail({ id, initialSelection, allowed, tokenConfigured, busy, error, onDownload, onToken, onClose }: {
  id: string; initialSelection?: Selection; allowed: boolean; tokenConfigured: boolean | null; busy: boolean; error: string;
  onDownload(value: Selection): void; onToken(): void; onClose(): void
}) {
  const hub = useHub(), dialog = useRef<HTMLDialogElement>(null), title = useId(), preview = useMarketAction()
  const detail = useMarketResource(id, signal => marketApi.detail(id, signal)), files = useMarketResource(id, signal => marketApi.files(id, signal))
  const location = useHubResource<LocationDto>(hub.module('hardware-catalog-downloads') ? '/model-location' : null)
  const [tab, setTab] = useState('readme'), [fullReadme, setFullReadme] = useState(false)
  const readme = useMarketResource(fullReadme ? id : null, signal => marketApi.readme(id, signal))
  const [names, setNames] = useState<string[]>([]), [projector, setProjector] = useState(''), [quant, setQuant] = useState('')
  const [plan, setPlan] = useState<DownloadPlan>(), [acknowledged, setAcknowledged] = useState(false)
  const model = detail.data?.model, all = files.data?.files ?? [], projectors = all.filter(file => file.kind === 'mmproj' && file.type === 'file')
  const quantizations = [...new Set(all.filter(file => file.kind === 'weights' && /\.gguf$/i.test(file.path)).map(file => file.quant).filter((value): value is string => Boolean(value)))]
  const markdown = readme.data?.text ?? model?.readme ?? '', stale = detail.data?.stale || files.data?.stale || readme.data?.stale
  const request = selection(id, names, projector), revisionMismatch = Boolean(plan && model && plan.revision !== model.revision || files.data && model && files.data.revision !== model.revision)
  const ready = canDownloadPlan(plan, acknowledged, allowed && !busy && !stale && !revisionMismatch && !detail.error && !files.error, location.data?.location.availableBytes, !plan || !needsToken(plan.gated) || tokenConfigured === true)
  useEffect(() => {
    const node = dialog.current, previous = document.activeElement
    node?.showModal()
    return () => { node?.close(); if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true }) }
  }, [])
  useEffect(() => {
    if (!initialSelection?.fileNames || !files.data) return
    const tree = files.data.files, existing = initialSelection.fileNames.filter(name => tree.some(file => file.path === name))
    setNames(existing.filter(name => !tree.some(file => file.path === name && file.kind === 'mmproj')))
    setProjector(existing.find(name => tree.some(file => file.path === name && file.kind === 'mmproj')) ?? '')
    setTab('files')
  }, [initialSelection, files.data])
  const reset = () => { setPlan(undefined); setAcknowledged(false) }
  const changeNames = (next: string[]) => { setNames(next); reset() }
  const chooseQuant = (value: string) => {
    setQuant(value)
    const representative = all.find(file => file.kind === 'weights' && file.quant === value && /\.gguf$/i.test(file.path))
    changeNames(representative ? [representative.path] : [])
  }
  const makePlan = () => void preview.run('plan', signal => marketApi.plan(request, signal), value => { setPlan(value); setAcknowledged(false); setTab('plan') })
  const contents = <>
    <div className="lh-market-detail-summary"><h3><bdi>{id}</bdi></h3><div className="lh-badges">{model && <><Badge>{model.license === 'unknown' ? '—' : model.license}</Badge><CommercialBadge value={model.commercialOk} /><GatedBadge model={model} /></>}<Badge className="lh-experimental">{t('lh.state.experimental')}</Badge></div>
      <p className="lh-help">{t('lh.market.revision')}: <bdi><code>{model?.revision ?? '—'}</code></bdi></p>{model && <a href={pinnedRepo(id, model.revision)} target="_blank" rel="noopener noreferrer">{t('lh.market.upstream')} ↗</a>}
    </div>
    <MarketResourceState resource={detail} /><FreshnessNotice value={detail.data} />
    {model?.disabled && <Notice error>{t('lh.state.blocked')}</Notice>}
    <div className="lh-tabs" role="group" aria-label={t('lh.market.details')}>{['readme', 'files', 'plan'].map(value => <Button key={value} variant="ghost" aria-pressed={tab === value} onClick={() => setTab(value)}>{t(`lh.market.${value}`)}</Button>)}</div>
    {tab === 'readme' && <>
      <details className="lh-market-metadata"><summary>{t('lh.market.metadata')}</summary><dl className="lh-facts">{(['license', 'language', 'base_model', 'datasets'] as const).map(key => <div key={key}><dt>{t(`lh.market.${key === 'base_model' ? 'baseModel' : key}`)}</dt><dd><bdi>{model?.cardData[key]?.join(', ') || '—'}</bdi></dd></div>)}</dl><p className="lh-help">{t('lh.market.tags')}</p><div className="lh-market-tags">{model?.tags.map(tag => <span key={tag}><bdi>{tag}</bdi></span>)}</div></details>
      <p className="lh-help">{t('lh.market.readmeHelp')}</p><MarketResourceState resource={readme} />{readme.data?.stale && <Notice warning>{t('lh.market.stale')}</Notice>}
      {markdown ? <SafeMarkdown text={markdown} repo={id} revision={model?.revision ?? ''} /> : !detail.loading && <Empty />}
      {(readme.data?.truncated || markdownLines(markdown).truncated) && <Notice>{t('lh.market.truncated')}</Notice>}
      {model?.readmeTruncated && !readme.data && <Button variant="outline" disabled={readme.loading} onClick={() => setFullReadme(true)}>{t('lh.market.readmeMore')}</Button>}
    </>}
    {tab === 'files' && <>
      <MarketResourceState resource={files} /><FreshnessNotice value={files.data} />
      <div className="lh-market-selection"><Field label={t('lh.market.chooseQuant')}><select value={quant} onChange={event => chooseQuant(event.target.value)} disabled={!quantizations.length || Boolean(preview.pending) || busy}><option value="">—</option>{quantizations.map(value => <option key={value}>{value}</option>)}</select></Field>
        {projectors.length > 1 && <Field label={t('lh.market.projector')} help={t('lh.market.projectorHelp')}><select value={projector} disabled={busy || Boolean(preview.pending)} onChange={event => { setProjector(event.target.value); reset() }}><option value="">—</option>{projectors.map(file => <option value={file.path} key={file.path}>{file.path}</option>)}</select></Field>}
      </div><p className="lh-help">{t('lh.market.chooseFiles')}</p>
      <MarketFiles files={all} selected={names} onChange={changeNames} disabled={busy || Boolean(preview.pending)} />
      <p className="lh-help">{t('lh.market.previewHelp')}</p>
    </>}
    {tab === 'plan' && <>
      {!plan ? <Notice>{t('lh.market.chooseFiles')}</Notice> : <Card className="lh-card lh-market-plan" data-testid="market-plan">
        <div className="lh-section-title"><h3>{t('lh.market.plan')}</h3><strong>{bytes(plan.totalBytes)}</strong></div><p className="lh-help">{t('lh.market.revision')}: <bdi><code>{plan.revision}</code></bdi></p>
        <div className="lh-market-plan-files">{plan.files.map(file => <div key={file.name}><bdi>{file.name}</bdi><span>{bytes(file.size)}</span><code title={file.sha256 ?? undefined}>{file.sha256 ? file.sha256.slice(0, 12) + '…' : '—'}</code></div>)}</div>
        <div className="lh-badges"><Badge>{plan.license}</Badge><CommercialBadge value={plan.commercialOk} /><GatedBadge model={plan} /></div>
        <PlanWarnings codes={plan.warnings} />{plan.stale && <Notice warning>{t('lh.market.stale')}</Notice>}{revisionMismatch && <Notice error>{t('lh.market.planChanged')}</Notice>}
        <p>{t('lh.market.disk')}: <strong>{bytes(location.data?.location.availableBytes)}</strong></p><p className="lh-help">{t('lh.market.diskHelp')}</p>
        {location.error && <Notice warning>{location.error}</Notice>}
        {location.data?.location.availableBytes != null && location.data.location.availableBytes < plan.totalBytes && <Notice warning>{t('lh.market.diskLow')}</Notice>}
        {!ggufPlan(plan) && <Notice>{t('lh.market.manualEngine')}</Notice>}
        <p className="lh-help">{t('lh.market.noAutoStart')}</p>
        {needsToken(plan.gated) && <Notice warning><p>{t('lh.market.gated')}</p><Button variant="outline" size="sm" onClick={onToken}><KeyRound size={14} />{t('lh.market.token')}: {t(tokenConfigured ? 'lh.market.tokenSaved' : tokenConfigured === false ? 'lh.market.tokenAbsent' : 'lh.market.tokenUnknown')}</Button></Notice>}
        <label className="lh-checkbox"><input type="checkbox" checked={acknowledged} onChange={event => setAcknowledged(event.target.checked)} disabled={busy} /><span>{t('lh.market.acknowledge')}</span></label>
        {!allowed && <Notice>{t('lh.market.downloadUnavailable')}</Notice>}
        <Button disabled={!ready || model?.disabled || Boolean(preview.pending)} busy={busy} onClick={() => { if (ready) onDownload(request) }}><Download size={15} />{t(ggufPlan(plan) ? 'lh.market.download' : 'lh.market.downloadOnly')}</Button>
      </Card>}
    </>}
    {preview.error && <Notice error>{preview.error}</Notice>}{error && <Notice error>{error}</Notice>}
  </>
  return <dialog ref={dialog} className="wb-dialog lh-market-dialog" aria-labelledby={title} onCancel={event => { event.preventDefault(); if (!busy) onClose() }} onClick={event => { if (event.currentTarget === event.target && !busy) onClose() }} onKeyDown={event => {
    if (event.key !== 'Tab') return
    const controls = [...event.currentTarget.querySelectorAll<HTMLElement>('button:not(:disabled), a[href], input:not(:disabled), select:not(:disabled), summary, [tabindex="0"]')].filter(node => node.getClientRects().length > 0)
    const first = controls[0], last = controls.at(-1)
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
    else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
  }}>
    <header><h2 id={title}>{t('lh.market.details')}</h2><Button variant="ghost" size="icon" aria-label={t('lh.action.close')} disabled={busy} onClick={onClose}><X size={18} /></Button></header>
    <div className="lh-dialog-body lh-studio">{contents}</div>
    <div className="lh-dialog-footer"><Button variant="outline" disabled={busy || Boolean(preview.pending) || !names.length || !all.some(file => names.includes(file.path) && file.kind === 'weights') || model?.disabled || revisionMismatch} busy={Boolean(preview.pending)} onClick={makePlan}>{t('lh.market.preview')}</Button><Button variant="outline" disabled={busy} onClick={onClose}>{t('lh.action.close')}</Button></div>
  </dialog>
}

export function MarketFiles({ files, selected, onChange, disabled = false }: { files: MarketFile[]; selected: string[]; onChange(value: string[]): void; disabled?: boolean }) {
  const [query, setQuery] = useState(''), [page, setPage] = useState(0)
  const filtered = files.filter(file => file.path.toLowerCase().includes(query.toLowerCase())), rows = filtered.slice(page * 40, (page + 1) * 40), total = totalFileBytes(files)
  return <section className="lh-market-files" data-testid="market-files">
    <div className="lh-section-title"><strong>{t.format('lh.market.fileCount', { count: number(files.length, 0), selected: number(selected.length, 0) })}</strong><span>{t('lh.market.total')}: {total.unknown ? '—' : bytes(total.known)}</span></div>
    {total.unknown && <p className="lh-help">{t.format('lh.market.totalUnknown', { size: bytes(total.known) })}</p>}
    <Input aria-label={t('lh.market.fileSearch')} placeholder={t('lh.market.fileSearch')} value={query} onChange={event => { setQuery(event.target.value); setPage(0) }} />
    <div className="lh-table-scroll" role="region" aria-label={t('lh.market.files')} tabIndex={0}><table><thead><tr><th><span className="lh-sr-only">{t('lh.market.select')}</span></th>{['path', 'quant', 'size', 'sha256', 'lfs', 'kind'].map(key => <th key={key}>{key === 'sha256' ? 'SHA-256' : t(`lh.market.${key}`)}</th>)}</tr></thead><tbody>{rows.map(file => <tr key={file.path}>
      <td><input type="checkbox" aria-label={`${t('lh.market.select')} ${file.path}`} checked={selected.includes(file.path)} disabled={disabled || file.type !== 'file' || selected.length >= 128 && !selected.includes(file.path) || file.kind === 'mmproj'} onChange={event => onChange(event.target.checked ? [...selected, file.path] : selected.filter(name => name !== file.path))} /></td>
      <td><bdi>{file.path}</bdi></td><td>{file.quant ?? '—'}</td><td>{bytes(file.size)}</td><td><code title={file.sha256 ?? undefined}>{file.sha256 ? file.sha256.slice(0, 12) + '…' : '—'}</code></td><td>{t(file.isLfs ? 'lh.market.yes' : 'lh.market.no')}</td><td>{t(`lh.market.kind.${file.kind}`)}</td>
    </tr>)}</tbody></table></div>
    {!rows.length && <Empty />}
    {filtered.length > 40 && <><p className="lh-help">{t('lh.market.fileLimit')}</p><div className="lh-actions"><Button variant="outline" size="sm" disabled={!page} onClick={() => setPage(value => value - 1)}>{t('lh.market.previous')}</Button><Button variant="outline" size="sm" disabled={(page + 1) * 40 >= filtered.length} onClick={() => setPage(value => value + 1)}>{t('lh.market.next')}</Button></div></>}
  </section>
}
