import { useMemo, useState } from 'react'
import { Boxes, Search, SlidersHorizontal } from 'lucide-react'
import { Badge, Button, Card, Input } from '../../components/ui'
import { WorkbenchDialog } from '../../components/workbench-dialog'
import { t } from '../../i18n.mjs'
import { bytes, EvidenceFacts, Field, Heading, JobQueue, LicenseFacts, Notice, ResourceState, StageFact, VirtualList } from '../components'
import { useHub, useHubResource } from '../state'
import { moduleRoutes } from '../module-contracts'
import { realEvidence } from '../policy'
import type { CatalogView, LlmModel, ModelView, StudioProps } from '../types'

export default function Models(_props: StudioProps) {
  const hub = useHub(), catalog = useHubResource<{ catalog: CatalogView }>(moduleRoutes.catalog)
  const installed = useHubResource<{ models: LlmModel[] }>(hub.module('llm') ? '/llm/models' : null)
  const [tab, setTab] = useState('discover'), [query, setQuery] = useState(''), [kind, setKind] = useState(''), [tier, setTier] = useState('')
  const [license, setLicense] = useState(''), [commercial, setCommercial] = useState(''), [selectedId, setSelectedId] = useState(''), [review, setReview] = useState(false)
  const view = catalog.data?.catalog, all = view?.rows ?? []
  const rows = useMemo(() => all.filter(row => (!query || `${row.name} ${row.entry.family}`.toLocaleLowerCase().includes(query.toLocaleLowerCase()))
    && (!kind || row.entry.capabilities.includes(kind)) && (!tier || row.entry.tiers.includes(tier)) && (!license || row.entry.license.weights === license)
    && (!commercial || String(row.entry.license.commercialOk) === commercial)), [all, query, kind, tier, license, commercial])
  const selected = all.find(row => row.entry.id === selectedId) ?? rows[0]
  const kinds = [...new Set(all.flatMap(row => row.entry.capabilities))], tiers = [...new Set(all.flatMap(row => row.entry.tiers))]
  const licenses = [...new Set(all.map(row => row.entry.license.weights))]
  const picker = (label: string, value: string, change: (value: string) => void, options: string[]) => <Field label={label}><select value={value} onChange={event => change(event.target.value)}><option value="">{t('lh.models.all')}</option>{options.map(option => <option key={option} value={option}>{option}</option>)}</select></Field>
  return <><Heading page="models" /><div className="lh-tabs" role="group" aria-label={t('lh.nav.models')}>{['discover', 'installed', 'downloads'].map(name => <Button key={name} variant="ghost" aria-pressed={name === tab} onClick={() => setTab(name)}>{t(`lh.models.${name}`)}</Button>)}</div>
    {tab === 'discover' && <><ResourceState resource={catalog} /><div className="lh-model-layout"><section>
      <div className="lh-search"><Search size={16} /><Input aria-label={t('lh.models.search')} placeholder={t('lh.models.search')} value={query} onChange={event => setQuery(event.target.value)} /></div>
      <div className="lh-filter-grid">{picker(t('lh.models.kind'), kind, setKind, kinds)}{picker(t('lh.models.tier'), tier, setTier, tiers)}{picker(t('lh.models.license'), license, setLicense, licenses)}<Field label={t('lh.models.commercial')}><select value={commercial} onChange={event => setCommercial(event.target.value)}><option value="">{t('lh.models.all')}</option><option value="true">{t('lh.models.commercialYes')}</option><option value="false">{t('lh.models.commercialNo')}</option><option value="null">{t('lh.models.commercialUnknown')}</option></select></Field></div>
      {view ? <Notice warning={view.trust !== 'verified'}>{t(view.trust === 'verified' ? 'lh.models.catalogVerified' : view.trust === 'rejected' ? 'lh.models.catalogRejected' : 'lh.models.catalogUnknown')}</Notice> : <Notice>{t('lh.models.noCatalog')}</Notice>}
      <VirtualList rows={rows} className="lh-model-cards" estimate={245} render={row => <Card key={row.entry.id} className={`lh-card lh-model-card${row.entry.id === selected?.entry.id ? ' is-selected' : ''}`}><div className="lh-section-title"><div className="lh-title-icon"><span className="lh-icon-box"><Boxes size={22} /></span><div><h2>{row.name}</h2><p className="lh-help"><bdi>{row.entry.family} · {row.entry.quant} · {row.engineId}</bdi></p></div></div><EvidenceFacts evidence={row.entry.evidence} /></div><LicenseFacts license={row.entry.license} /><div className="lh-badges"><Badge>{bytes(row.fit.downloadBytes)}</Badge><Badge>{t('lh.models.ramBytes')}: {bytes(row.fit.ramBytes)}</Badge></div><div className="lh-stage-list"><StageFact label={t('lh.models.stage.downloaded')} value={row.stages.downloaded} /><StageFact label={t('lh.models.stage.filesVerified')} value={row.stages.filesVerified} /><StageFact label={t('lh.models.stage.processReady')} value={row.stages.processReady} /><StageFact label={t('lh.models.stage.inference')} value={realEvidence(row.stages.inferenceEvidence)} /></div><div className="lh-actions"><Button variant="outline" onClick={() => { setSelectedId(row.entry.id); setReview(true) }}>{t('lh.action.review')}</Button></div></Card>} />
    </section><aside className="lh-preparation"><Card className="lh-card"><span className="lh-overline">{t('lh.models.beforeDownload')}</span><h2>{t('lh.models.quant')}</h2>{selected && <Field label={t('lh.models.quant')}><select value={selected.entry.id} onChange={event => setSelectedId(event.target.value)}>{all.filter(row => row.entry.family === selected.entry.family).map(row => <option key={row.entry.id} value={row.entry.id}>{row.entry.quant}</option>)}</select></Field>}<Fit row={selected} /><p className="lh-help">{t('lh.models.fitHelp')}</p><Notice>{t('lh.models.locationHelp')}</Notice></Card></aside></div></>}
    {tab === 'installed' && <><ResourceState resource={installed} missing={!hub.module('llm')} />{!installed.data?.models.length && <Card className="lh-card"><p>{t('lh.models.noInstalled')}</p></Card>}<VirtualList rows={installed.data?.models ?? []} render={model => <Card className="lh-card" key={model.id}><div className="lh-section-title"><h2>{model.displayName}</h2><Badge>{model.loaded ? t('lh.models.stage.processReady') : t('lh.models.stage.downloaded')}</Badge></div><LicenseFacts license={model.license} /><EvidenceFacts evidence={model.evidence} /><p className="lh-help">{t('lh.models.stagesHelp')}</p></Card>} /></>}
    <JobQueue filter={job => /download|model|llm\.(install|verify|start)/.test(job.kind)} />
    {review && selected && <WorkbenchDialog title={t('lh.action.review')} onClose={() => setReview(false)}><div className="lh-dialog-body"><h3>{selected.name}</h3><Fit row={selected} /><LicenseFacts license={selected.entry.license} /><h3>{t('lh.models.artifacts')}</h3>{selected.entry.files.map(file => <div key={file.sha256} className="lh-artifact"><bdi>{file.name}</bdi><span>{bytes(file.size)}</span><code>{file.sha256}</code></div>)}<Notice>{t('lh.state.noCapability')}</Notice></div></WorkbenchDialog>}
  </>
}
function Fit({ row }: { row?: ModelView }) {
  return <><h3>{t('lh.models.fit')}</h3><dl className="lh-facts">{(['downloadBytes', 'ramBytes', 'vramBytes', 'stagingBytes', 'reserveBytes'] as const).map(key => <div key={key}><dt>{t(`lh.models.${key}`)}</dt><dd>{bytes(row?.fit[key])}</dd></div>)}</dl>{row && !row.fit.admission.allowed && <Notice warning>{t('lh.state.blocked')}<div className="lh-code-list">{row.fit.admission.reasonCodes.map(code => <bdi key={code}><code>{code}</code></bdi>)}</div></Notice>}</>
}
