import { useEffect, useRef, useState } from 'react'
import { ArrowUpRight, Download, Heart, KeyRound, RefreshCw, Search, TrendingUp } from '../../system/icons'
import { Badge, Button, Card, Input } from '../../components/ui'
import { t } from '../../i18n.mjs'
import { Empty, Field, Notice, number, Time } from '../components'
import { useHub } from '../state'
import { acceptedJob } from '../api'
import { marketApi } from './api'
import { initialFilters, keyTags, searchPath, visibleModels } from './model'
import type { SearchFilters } from './model'
import { useMarketAction, useMarketResource } from './hooks'
import { CommercialBadge, FreshnessNotice, GatedBadge, MarketResourceState } from './shared'
import { MarketDetail } from './detail'
import { MarketLibrary, MarketJobs } from './library'
import { TokenDialog } from './token'
import './market.css'
import type { MarketModel, Selection } from '../../../../local-hub/market/ui-dtos'

export default function ModelMarket({ onModels }: { onModels(): void }) {
  const hub = useHub(), action = useMarketAction()
  const [filters, setFilters] = useState(initialFilters), [query, setQuery] = useState(''), [cursor, setCursor] = useState(''), [history, setHistory] = useState<string[]>([])
  const [selected, setSelected] = useState(''), [resumeSelection, setResumeSelection] = useState<Selection>(), [tokenOpen, setTokenOpen] = useState(false), [localToken, setLocalToken] = useState<boolean | null>(null)
  const state = hub.status?.modules.find(row => row.id === 'market')?.state as { tokenConfigured?: boolean | null; downloadSupported?: boolean } | undefined
  const tokenConfigured = localToken ?? state?.tokenConfigured ?? null
  const allowed = Boolean(hub.capability('market.download')) && state?.downloadSupported === true && hub.connection !== 'denied'
  const path = searchPath(filters, cursor), results = useMarketResource(path, signal => marketApi.search(path, signal))
  const requests = useRef(new Map<string, Selection>())
  const change = (patch: Partial<SearchFilters>) => { setFilters(value => ({ ...value, ...patch })); setCursor(''); setHistory([]) }
  useEffect(() => { const timer = setTimeout(() => { setFilters(value => value.q === query ? value : { ...value, q: query }); setCursor(''); setHistory([]) }, 350); return () => clearTimeout(timer) }, [query])
  const rows = visibleModels(results.data?.models ?? [], filters.commercial)
  const download = (request: Selection) => void action.run('download', async signal => acceptedJob(await marketApi.download(request, signal), signal), job => {
    requests.current.set(job.id, request); hub.addJob(job); setSelected(''); void hub.refresh()
    requestAnimationFrame(() => { const target = document.getElementById('lh-market-jobs'); target?.scrollIntoView({ block: 'nearest' }); target?.focus() })
  })
  const options = (key: 'task' | 'library' | 'format' | 'license' | 'commercial' | 'gated', values: { value: string; label: string }[]) => <Field label={t(`lh.market.${key === 'gated' ? 'gatedFilter' : key}`)}><select value={filters[key]} onChange={event => change({ [key]: event.target.value })}><option value="">{t('lh.models.all')}</option>{values.map(item => <option value={item.value} key={item.value}>{item.label}</option>)}</select></Field>
  const facets = results.data?.facets
  const choices = (values: string[]) => [...new Set(values)].filter(value => /^[A-Za-z0-9][A-Za-z0-9._:+-]{0,99}$/.test(value)).sort().map(value => ({ value, label: value }))
  return <section className="lh-market" data-testid="model-market">
    <div className="lh-section-title"><div className="lh-badges"><Badge className="lh-experimental">{t('lh.state.experimental')}</Badge><span className="lh-help">Hugging Face · hf-mirror.com</span></div><div className="lh-actions"><Button variant="outline" size="sm" onClick={() => setTokenOpen(true)}><KeyRound size={15} />{t('lh.market.token')}</Button><Button variant="outline" size="sm" onClick={onModels}>{t('lh.market.modelsLink')}<ArrowUpRight size={14} /></Button></div></div>
    <Notice>{t('lh.market.experimental')}</Notice>
    <Card className="lh-card lh-market-controls"><div className="lh-search"><Search size={18} aria-hidden="true" /><Input aria-label={t('lh.market.search')} placeholder={t('lh.market.search')} value={query} maxLength={200} onChange={event => setQuery(event.target.value)} /><Button size="icon" variant="outline" aria-label={t('lh.action.retry')} disabled={results.loading} onClick={() => void results.reload()}><RefreshCw size={16} /></Button></div>
      <div className="lh-market-sort" role="group" aria-label={t('lh.market.sort')}>{['trendingScore', 'downloads', 'likes', 'lastModified'].map(sort => <Button key={sort} variant="ghost" size="sm" aria-pressed={filters.sort === sort} onClick={() => change({ sort })}>{t(`lh.market.${sort}`)}</Button>)}</div>
      <div className="lh-market-filters">
        {options('task', choices(['text-generation', 'image-text-to-text', 'text-to-image', 'automatic-speech-recognition', 'text-to-speech', 'feature-extraction', ...(facets?.tasks.map(item => item.id) ?? []), filters.task]))}
        {options('library', choices(['transformers', 'llama.cpp', 'diffusers', 'sentence-transformers', 'onnx', ...(facets?.libraries.map(item => item.id) ?? []), filters.library]))}
        {options('format', choices(['gguf', 'safetensors', 'onnx', 'pytorch', 'ggml']))}
        {options('license', choices(['apache-2.0', 'mit', 'cc-by-4.0', 'cc-by-nc-4.0', ...(facets?.licenses.map(item => item.id) ?? []), filters.license]))}
        {options('commercial', ['yes', 'no', 'unknown'].map(value => ({ value, label: t(`lh.market.commercial${value === 'yes' ? 'Yes' : value === 'no' ? 'No' : 'Unknown'}`) })))}
        {options('gated', [{ value: 'true', label: t('lh.market.gatedOnly') }, { value: 'false', label: t('lh.market.publicOnly') }])}
      </div><p className="lh-help">{t('lh.market.countHelp')}</p>
    </Card>
    <MarketResourceState resource={results} /><FreshnessNotice value={results.data} />
    <div className="lh-section-title" aria-live="polite"><strong>{results.data ? t.format('lh.market.pageCount', { visible: number(rows.length, 0), count: number(results.data.models.length, 0) }) : '—'}</strong><span className="lh-help">{t.format('lh.market.page', { page: number(history.length + 1, 0) })}</span></div>
    <div className="lh-market-results" aria-busy={results.loading}>
      {rows.map(row => <MarketCard key={row.id} model={row} onOpen={() => { setResumeSelection(undefined); setSelected(row.id) }} />)}
      {results.data && !results.loading && rows.length === 0 && <Empty>{t('lh.market.empty')}</Empty>}
    </div>
    <div className="lh-actions lh-market-pagination"><Button variant="outline" disabled={!history.length || results.loading} onClick={() => { setCursor(history.at(-1) ?? ''); setHistory(values => values.slice(0, -1)) }}>{t('lh.market.previous')}</Button><Button variant="outline" disabled={!results.data?.nextCursor || results.loading || Boolean(results.error)} onClick={() => { if (results.data?.nextCursor) { setHistory(values => [...values, cursor]); setCursor(results.data.nextCursor) } }}>{t('lh.market.next')}</Button></div>
    {action.error && <Notice error>{action.error}</Notice>}
    <MarketJobs requests={requests.current} onResume={request => { if (request) { setResumeSelection(request); setSelected(request.id) } else document.querySelector<HTMLInputElement>('[data-testid="model-market"] input')?.focus() }} />
    <MarketLibrary onModels={onModels} />
    {selected && <MarketDetail key={selected} id={selected} initialSelection={resumeSelection} allowed={allowed} tokenConfigured={tokenConfigured} busy={Boolean(action.pending)} error={action.error} onDownload={download} onToken={() => setTokenOpen(true)} onClose={() => setSelected('')} />}
    {tokenOpen && <TokenDialog configured={tokenConfigured} onStatus={setLocalToken} onClose={() => setTokenOpen(false)} />}
  </section>
}

export function MarketCard({ model, onOpen }: { model: MarketModel; onOpen(): void }) {
  return <Card className="lh-card lh-market-card"><div className="lh-section-title"><div className="lh-market-model-title"><span className="lh-market-avatar" aria-hidden="true">{model.author.slice(0, 1).toUpperCase()}</span><div><h2><bdi>{model.id}</bdi></h2><p className="lh-help">{t('lh.market.author')}: <bdi>{model.author || '—'}</bdi></p></div></div><GatedBadge model={model} /></div>
    <div className="lh-market-stats"><span title={t('lh.market.downloads')}><Download size={14} aria-hidden="true" /><span className="lh-sr-only">{t('lh.market.downloads')}: </span>{number(model.downloads, 0)}</span><span title={t('lh.market.likes')}><Heart size={14} aria-hidden="true" /><span className="lh-sr-only">{t('lh.market.likes')}: </span>{number(model.likes, 0)}</span><span title={t('lh.market.trendingScore')}><TrendingUp size={14} aria-hidden="true" /><span className="lh-sr-only">{t('lh.market.trendingScore')}: </span>{number(model.trendingScore)}</span><Time at={model.lastModified} /></div>
    <p className="lh-help"><bdi>{model.pipelineTag ?? '—'} · {model.library ?? '—'}</bdi></p>
    <div className="lh-badges"><Badge>{model.license === 'unknown' ? '—' : model.license}</Badge><CommercialBadge value={model.commercialOk} /></div>
    <div className="lh-market-tags">{keyTags(model).map(tag => <span key={tag}><bdi>{tag}</bdi></span>)}</div>
    <Button className="lh-market-inspect" variant="outline" onClick={onOpen} aria-label={`${t('lh.market.details')} ${model.id}`}>{t('lh.market.details')}<ArrowUpRight size={14} /></Button>
  </Card>
}
