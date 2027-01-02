import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Compass, Copy, RefreshCw } from './system/icons'
import { Button } from './components/ui'
import { WorkbenchDialog } from './components/workbench-dialog'
import { t, numLocale } from './i18n.mjs'
import { GUIDE_TASKS, guideAvailability, guideFiltersFor, guideMeasurement, guideModelKey, guideRankScore, selectGuideModels, sortGuideModels } from '../../../src/model-guide.js'
import type { GuideFilters, GuideModel } from '../../../src/model-guide.js'
import type { Host, Summary } from './types'
import './guide.css'

const tasks = () => ({ code: t('guide.code'), creative: t('guide.creative'), document: t('guide.document'), vision: t('guide.images') })
const states = () => ({ available: t('guide.available'), listed: t('guide.listed'), unknown: t('guide.unprobed'), unavailable: t('guide.unavailable'), throttled: t('guide.throttled'), 'region-blocked': t('guide.region'), 'transport-unavailable': t('guide.transport') })
const sources = () => ({ manual: t('guide.manual'), probe: t('guide.probe'), passive: t('guide.passive'), listing: t('guide.listing') })
const prompts = () => ({ code: t('guide.promptCode'), creative: t('guide.promptCreative'), document: t('guide.promptDocument'), vision: t('guide.promptVision') })
const capacity = (value?: number) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value.toLocaleString(numLocale()) : t('guide.unknown')
const flag = (value?: boolean) => value === true ? t('guide.yes') : value === false ? t('guide.no') : t('guide.unknown')
const reasonText = (model: GuideModel, filters: GuideFilters) => [
  filters.vision === 'yes' && model.vision === true ? t('guide.reasonVision') : '',
  filters.reasoning === 'yes' && model.reasoning === true ? t('guide.reasonReasoning') : '',
  filters.minContext > 0 ? t('guide.reasonContext').replace('{n}', capacity(filters.minContext)) : '',
  filters.minOutput > 0 ? t('guide.reasonOutput').replace('{n}', capacity(filters.minOutput)) : '',
  filters.routable === 'yes' && model.routable === true ? t('guide.reasonRoutable') : '',
].filter(Boolean).join(' · ') || t('guide.reasonFacts')
const clearFilters: GuideFilters = { availability: 'all', routable: 'all', vision: 'all', reasoning: 'all', minContext: 0, minOutput: 0 }

function facts(model: GuideModel) {
  const measurement = guideMeasurement(model)
  return [
    [t('guide.score'), String(guideRankScore(model))],
    [t('guide.channel'), model.channel || t('guide.unknown')],
    [t('guide.context'), capacity(model.contextWindow)],
    [t('guide.output'), capacity(model.maxOutput)],
    [t('guide.vision'), flag(model.vision)],
    [t('guide.reasoning'), flag(model.reasoning)],
    [t('guide.availability'), states()[guideAvailability(model) as keyof ReturnType<typeof states>]],
    [t('guide.routable'), flag(model.routable)],
    [t('guide.source'), sources()[model.availabilitySource as keyof ReturnType<typeof sources>] || t('guide.unknown')],
    [t('guide.ttft'), measurement.ttftMs === undefined ? t('guide.unknown') : `${measurement.ttftMs.toLocaleString(numLocale())} ms`],
    [t('guide.measuredAt'), measurement.at === undefined ? t('guide.unknown') : new Date(measurement.at).toLocaleString(numLocale())],
    [t('guide.sample'), measurement.sample ?? t('guide.unknown')],
    [t('guide.cost'), t('guide.unknown')],
  ]
}

export function Guide({ summary, host, active }: { summary: Summary; host: Host; active: boolean }) {
  const [task, setTask] = useState('code')
  const [filters, setFilters] = useState(() => guideFiltersFor('code'))
  const [order, setOrder] = useState<'recommended' | 'ttft' | 'context' | 'name'>('recommended')
  const [catalog, setCatalog] = useState<GuideModel[]>(summary.catalog)
  const [pending, setPending] = useState(false)
  const [skeleton, setSkeleton] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [selected, setSelected] = useState<string[]>([])
  const [comparing, setComparing] = useState(false)
  const [visibleCount, setVisibleCount] = useState(18)
  const request = useRef<AbortController | undefined>(undefined)
  const generation = useRef(0)
  useEffect(() => { setCatalog(summary.catalog) }, [summary.catalog])
  const refresh = useCallback(async () => {
    if (request.current) return
    const controller = new AbortController()
    const current = ++generation.current
    request.current = controller
    setPending(true); setError('')
    const timer = window.setTimeout(() => { if (current === generation.current) setSkeleton(true) }, 200)
    try {
      const payload = await host.request<Summary>('/summary', undefined, 10_000, controller.signal)
      if (!Array.isArray(payload.catalog)) throw new Error(t('guide.failed'))
      if (current === generation.current && !controller.signal.aborted) setCatalog(payload.catalog)
    } catch (reason) {
      if (current === generation.current && !controller.signal.aborted) setError(reason instanceof Error ? reason.message : t('guide.failed'))
    } finally {
      window.clearTimeout(timer)
      if (current === generation.current) { request.current = undefined; setPending(false); setSkeleton(false) }
    }
  }, [host])
  useEffect(() => {
    if (active) void refresh()
    return () => { generation.current++; request.current?.abort(); request.current = undefined; setPending(false); setSkeleton(false); setComparing(false) }
  }, [active, refresh])
  const result = useMemo(() => selectGuideModels(catalog, filters), [catalog, filters])
  const ordered = useMemo(() => sortGuideModels(result.models, order), [result, order])
  const comparison = selected.map(key => catalog.find(model => guideModelKey(model) === key)).filter((model): model is GuideModel => !!model)
  useEffect(() => { setVisibleCount(18) }, [task, filters, order])
  useEffect(() => { setSelected(previous => previous.filter(key => catalog.some(model => guideModelKey(model) === key))) }, [catalog])
  const chooseTask = (next: string) => { setTask(next); setFilters(guideFiltersFor(next)); setNotice('') }
  const patch = (value: Partial<GuideFilters>) => setFilters(previous => ({ ...previous, ...value }))
  const prompt = prompts()[task as keyof ReturnType<typeof prompts>]
  const copyPrompt = async () => {
    try { await host.copy(prompt); setNotice(t('guide.copied')) } catch { setNotice(t('guide.copyFailed')) }
  }
  const select = (key: keyof GuideFilters, label: string, options: Record<string, string>) => <label>{label}<select value={String(filters[key])} onChange={event => patch({ [key]: event.target.value })}>
    {Object.entries(options).map(([value, name]) => <option key={value} value={value}>{name}</option>)}
  </select></label>
  const booleanOptions = { all: t('guide.all'), yes: t('guide.yes'), no: t('guide.no') }

  return <div className="guide-page">
    <header className="page-heading"><div><h1><Compass size={24} aria-hidden="true" />{t('guide.title')}</h1><p>{t('guide.sub')}</p></div>
      <div className="guide-actions"><Button variant="outline" disabled={pending} onClick={() => void refresh()}><RefreshCw size={15} />{t('guide.refresh')}</Button>
        <Button disabled={!comparison.length} onClick={() => setComparing(true)}>{t('guide.compare')} ({comparison.length}/3)</Button></div></header>
    <div className="guide-tasks" aria-label={t('guide.task')}>{GUIDE_TASKS.map(id => <Button key={id} variant={task === id ? 'default' : 'outline'} aria-pressed={task === id} onClick={() => chooseTask(id)}>{tasks()[id as keyof ReturnType<typeof tasks>]}</Button>)}</div>
    <section className="guide-toolbar" aria-label={t('guide.filters')}>
      {select('availability', t('guide.availability'), { all: t('guide.all'), ...states() })}
      {select('routable', t('guide.routable'), booleanOptions)}
      {select('vision', t('guide.vision'), booleanOptions)}
      {select('reasoning', t('guide.reasoning'), booleanOptions)}
      <label>{t('guide.minContext')}<input type="number" min={0} step={1} value={filters.minContext} onChange={event => patch({ minContext: Math.max(0, Number(event.target.value) || 0) })} /></label>
      <label>{t('guide.minOutput')}<input type="number" min={0} step={1} value={filters.minOutput} onChange={event => patch({ minOutput: Math.max(0, Number(event.target.value) || 0) })} /></label>
      <label>{t('guide.rank')}<select value={order} onChange={event => setOrder(event.target.value as typeof order)}>
        <option value="recommended">{t('guide.orderRecommended')}</option>
        <option value="ttft">{t('guide.orderTtft')}</option>
        <option value="context">{t('guide.orderContext')}</option>
        <option value="name">{t('guide.orderName')}</option>
      </select></label>
      <Button variant="ghost" onClick={() => setFilters(clearFilters)}>{t('guide.clear')}</Button>
    </section>
    <p className="guide-note">{t('guide.rankNote')}</p>
    {error && <div className="guide-error" role="alert"><p>{t('guide.failed')} {error}</p><Button variant="outline" disabled={pending} onClick={() => void refresh()}>{t('guide.retry')}</Button></div>}
    <div role="status" aria-live="polite" className="guide-note">{t('guide.results').replace('{n}', String(result.total))}{pending ? ` · ${t('guide.loading')}` : ''}</div>
    {notice && <div role="status" aria-live="polite" className="guide-note">{notice}</div>}
    {skeleton && <div className="guide-skeleton" aria-hidden="true"><span /><span /><span /></div>}
    <div className="guide-cards" aria-busy={pending}>
      {ordered.slice(0, visibleCount).map((model, index) => {
        const key = guideModelKey(model), checked = selected.includes(key)
        return <article className="guide-card" key={key}><h2><span className="guide-rank">#{index + 1}</span>{model.name || model.id}</h2><code className="guide-id">{model.id}</code>
          <p className="guide-reason">{reasonText(model, filters)}</p>
          <dl>{facts(model).map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
          <div className="guide-card-actions"><Button variant="ghost" onClick={() => void host.copy(model.id).then(() => setNotice(t('guide.copied'))).catch(() => setNotice(t('guide.copyFailed')))}>{t('guide.copyModelId')}</Button>
            <Button variant="ghost" onClick={() => host.navigate('models')}>{t('guide.openModels')}</Button>
            <Button variant="outline" aria-pressed={checked} disabled={!checked && selected.length >= 3} onClick={() => setSelected(previous => checked ? previous.filter(id => id !== key) : [...previous, key].slice(0, 3))}>{checked ? t('guide.remove') : t('guide.addCompare')}</Button></div></article>
      })}
    </div>
    {result.total > visibleCount && <div className="guide-more"><Button variant="outline" onClick={() => setVisibleCount(count => Math.min(count + 18, result.total))}>{t('guide.showMore')}</Button>
      <span className="guide-note">{t('guide.showing').replace('{shown}', String(Math.min(visibleCount, result.total))).replace('{total}', String(result.total))}</span></div>}
    {!result.total && <div className="guide-empty"><p>{t('guide.empty')}</p><Button onClick={() => setFilters(clearFilters)}>{t('guide.clear')}</Button></div>}
    {comparison.length > 0 && <section className="guide-compare-bar" aria-label={t('guide.compare')}><div><h2>{t('guide.compare')}</h2><span className="guide-note">{comparison.length}/3</span>
      <Button disabled={!comparison.length} onClick={() => setComparing(true)}>{t('guide.compare')}</Button></div>
      <ul>{comparison.map(model => <li key={guideModelKey(model)}><span>{model.name || model.id}</span><code>{model.id}</code>
        <Button variant="ghost" onClick={() => setSelected(previous => previous.filter(id => id !== guideModelKey(model)))}>{t('guide.remove')}</Button></li>)}</ul></section>}
    <section className="guide-prompt"><div className="guide-prompt-head"><h2>{t('guide.prompt')}</h2><Button variant="outline" onClick={() => void copyPrompt()}><Copy size={15} />{t('guide.copy')}</Button></div>
      {task === 'creative' && <p className="guide-note">{t('guide.creativeNote')}</p>}<textarea aria-label={t('guide.prompt')} rows={5} readOnly value={prompt} /></section>
    {comparing && <WorkbenchDialog title={t('guide.compare')} onClose={() => setComparing(false)}><div className="guide-comparison"><p>{t('guide.compareNote')}</p><div className="guide-table-scroll"><table><thead><tr><th>{t('guide.fact')}</th>{comparison.map(model => <th key={guideModelKey(model)}>{model.name || model.id}</th>)}</tr></thead><tbody>{facts(comparison[0] ?? { id: '' }).map(([label], index) => <tr key={label}><th scope="row">{label}</th>{comparison.map(model => <td key={guideModelKey(model)}>{facts(model)[index][1]}</td>)}</tr>)}</tbody></table></div></div></WorkbenchDialog>}
  </div>
}
