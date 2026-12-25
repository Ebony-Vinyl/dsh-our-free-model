import { displayModelName } from '../../eac-models'
import { useEffect, useId, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { ArrowLeftRight, Eye, ImagePlus, ListFilter, ScanLine, Upload, X } from '../../system/icons'
import { Badge, Button, Card, Input } from '../../components/ui'
import { t } from '../../i18n.mjs'
import { bytes, Empty, Field, Heading, Notice, number, ResourceState } from '../components'
import { capabilityApi, useCapabilityAction } from '../capability-api'
import type { VisionComparison, VisionDescription, VisionExtraction, VisionImage } from '../capability-types'
import type { StudioProps } from '../types'
import '../capability.css'

type VisionMode = 'describe' | 'extract' | 'compare'
type PreviewImage = { file: File; url: string }
const modes = [{ id: 'describe', Icon: Eye }, { id: 'extract', Icon: ListFilter }, { id: 'compare', Icon: ArrowLeftRight }] as const
const model = 'eac_models/eac/nemotron-3.5-super-vl-120b-a12b'
function encodeImage(file: File, signal: AbortSignal) {
  return new Promise<VisionImage>((resolve, reject) => {
    const reader = new FileReader()
    const abort = () => { reader.abort(); reject(new DOMException('Aborted', 'AbortError')) }
    const cleanup = () => signal.removeEventListener('abort', abort)
    reader.onload = () => { cleanup(); resolve({ imageBase64: String(reader.result).split(',')[1], mime: file.type as VisionImage['mime'] }) }
    reader.onerror = () => { cleanup(); reject(reader.error) }
    reader.onabort = cleanup
    if (signal.aborted) { abort(); return }
    signal.addEventListener('abort', abort, { once: true }); reader.readAsDataURL(file)
  })
}
function fieldValue(value: unknown): string { return typeof value === 'string' ? value : JSON.stringify(value) ?? '—' }

export default function Vision(_props: StudioProps) {
  const action = useCapabilityAction(), tabsId = useId(), inputRef = useRef<HTMLInputElement>(null), imagesRef = useRef<PreviewImage[]>([])
  const [mode, setMode] = useState<VisionMode>('describe'), [images, setImages] = useState<PreviewImage[]>([]), [dragging, setDragging] = useState(false), [fileError, setFileError] = useState('')
  const [prompt, setPrompt] = useState(''), [schema, setSchema] = useState(''), [question, setQuestion] = useState('')
  const [description, setDescription] = useState<VisionDescription>(), [extraction, setExtraction] = useState<VisionExtraction>(), [comparison, setComparison] = useState<VisionComparison>()
  useEffect(() => () => { for (const image of imagesRef.current) URL.revokeObjectURL(image.url) }, [])
  const reset = () => { setDescription(undefined); setExtraction(undefined); setComparison(undefined); action.clearError() }
  const updateImages = (next: PreviewImage[]) => {
    for (const image of imagesRef.current) if (!next.some(candidate => candidate.url === image.url)) URL.revokeObjectURL(image.url)
    imagesRef.current = next; setImages(next); reset()
  }
  const acceptFiles = (files: File[]) => {
    if (action.busy || !files.length) return
    const limit = mode === 'compare' ? 4 - images.length : 1
    if (files.length > limit) { setFileError(t(mode === 'compare' ? 'lh.vision.tooManyCompare' : 'lh.vision.tooManySingle')); return }
    if (files.some(file => !['image/png', 'image/jpeg', 'image/webp'].includes(file.type))) { setFileError(t('lh.vision.invalidType')); return }
    if (files.some(file => file.size > 4 * 1024 ** 2 || file.size === 0)) { setFileError(t('lh.vision.invalidSize')); return }
    setFileError('')
    const next = files.map(file => ({ file, url: URL.createObjectURL(file) }))
    updateImages(mode === 'compare' ? [...images, ...next] : next)
  }
  const selected = mode === 'compare' ? images : images.slice(0, 1), fields = [...new Set(schema.split(/[,，]/).map(value => value.trim()).filter(Boolean))]
  const ready = mode === 'compare' ? selected.length >= 2 && selected.length <= 4 && Boolean(question.trim()) : selected.length === 1 && (mode !== 'extract' || fields.length > 0)
  const resultKey = mode === 'describe'
    ? `${mode}:${description?.elapsedMs ?? 'empty'}:${description?.description.slice(0, 32) ?? ''}`
    : mode === 'extract'
      ? `${mode}:${extraction?.model ?? 'empty'}:${extraction?.fields.length ?? 0}:${extraction?.fields.map(field => field.name).join(',') ?? ''}`
      : `${mode}:${comparison?.answer.slice(0, 32) ?? 'empty'}:${comparison?.differences.length ?? 0}`
  const run = () => {
    if (!ready) return
    reset()
    void action.run(mode, async signal => {
      const encoded = await Promise.all(selected.map(image => encodeImage(image.file, signal)))
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError')
      if (mode === 'describe') return { kind: 'describe' as const, value: await capabilityApi.vision.describe({ ...encoded[0], ...(prompt.trim() ? { prompt: prompt.trim() } : {}) }, signal) }
      if (mode === 'extract') return { kind: 'extract' as const, value: await capabilityApi.vision.extract({ ...encoded[0], schema: fields }, signal) }
      return { kind: 'compare' as const, value: await capabilityApi.vision.compare({ images: encoded, question: question.trim() }, signal) }
    }, result => { if (result.kind === 'describe') setDescription(result.value); else if (result.kind === 'extract') setExtraction(result.value); else setComparison(result.value) })
  }
  const changeMode = (next: VisionMode) => { if (action.busy) return; setMode(next); setFileError(''); action.clearError() }
  const tabKeys = (event: KeyboardEvent<HTMLDivElement>) => {
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key) || action.busy) return
    event.preventDefault()
    const current = modes.findIndex(tab => tab.id === mode), next = event.key === 'Home' ? 0 : event.key === 'End' ? modes.length - 1 : (current + (event.key === 'ArrowRight' ? 1 : -1) + modes.length) % modes.length
    changeMode(modes[next].id); document.getElementById(`${tabsId}-${modes[next].id}`)?.focus()
  }
  return <div className="lh-capability"><Heading page="vision" />
    <div className="lh-cap-model"><ScanLine size={18} aria-hidden="true" /><div><span>{t('lh.vision.currentModel')}</span><strong><bdi>{action.locked ? 'EAC' : displayModelName(description?.model ?? extraction?.model ?? comparison?.model ?? model)}</bdi></strong></div></div>
    <div className="lh-tabs lh-vision-tabs" role="tablist" aria-label={t('lh.vision.mode')} onKeyDown={tabKeys}>{modes.map(({ id, Icon }) => <Button key={id} id={`${tabsId}-${id}`} role="tab" aria-selected={mode === id} aria-controls={`${tabsId}-panel`} tabIndex={mode === id ? 0 : -1} variant="ghost" disabled={Boolean(action.busy)} onClick={() => changeMode(id)}><Icon size={16} />{t(`lh.vision.tab.${id}`)}</Button>)}</div>
    {fileError && <Notice error>{fileError}</Notice>}{action.error && <Notice error>{action.error}<div className="lh-actions"><Button size="sm" variant="outline" disabled={action.locked} onClick={run}>{t('lh.action.retry')}</Button></div></Notice>}
    <div role="tabpanel" id={`${tabsId}-panel`} aria-labelledby={`${tabsId}-${mode}`} className="lh-cap-grid lh-vision-layout">
      <Card className="lh-card"><div className="lh-section-title"><h2>{t('lh.vision.images')}</h2><Badge>{t.format(mode === 'compare' ? 'lh.vision.imageCountCompare' : 'lh.vision.imageCountSingle', { count: selected.length })}</Badge></div>
        <div className={`lh-vision-drop${dragging ? ' is-dragging' : ''}`} onDragOver={event => { event.preventDefault(); if (!action.busy) setDragging(true) }} onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false) }} onDrop={event => { event.preventDefault(); setDragging(false); acceptFiles([...event.dataTransfer.files]) }}><Upload size={25} aria-hidden="true" /><strong>{t('lh.vision.drop')}</strong><p>{t('lh.vision.imageHelp')}</p><Button variant="outline" disabled={Boolean(action.busy) || (mode === 'compare' && images.length >= 4)} onClick={() => inputRef.current?.click()}><ImagePlus size={15} />{t('lh.vision.choose')}</Button><input className="lh-sr-only" ref={inputRef} type="file" tabIndex={-1} aria-label={t('lh.vision.choose')} accept="image/png,image/jpeg,image/webp" multiple={mode === 'compare'} onChange={event => { acceptFiles([...(event.target.files ?? [])]); event.target.value = '' }} /></div>
        {selected.length ? <div className="lh-vision-previews">{selected.map((image, index) => <figure key={image.url}><div><img src={image.url} alt={t.format('lh.vision.preview', { value: index + 1, name: image.file.name })} /><Button size="icon" variant="outline" aria-label={t.format('lh.vision.remove', { name: image.file.name })} disabled={Boolean(action.busy)} onClick={() => { updateImages(images.filter(candidate => candidate.url !== image.url)); setFileError('') }}><X size={14} /></Button></div><figcaption><strong>{image.file.name}</strong><span>{bytes(image.file.size)}</span></figcaption></figure>)}</div> : <Empty>{t('lh.vision.imagesEmpty')}</Empty>}
        <div className="lh-divider" />
        {mode === 'describe' && <Field label={t('lh.vision.prompt')} help={t('lh.vision.promptHelp')}><textarea rows={3} value={prompt} disabled={Boolean(action.busy)} placeholder={t('lh.vision.promptPlaceholder')} onChange={event => { setPrompt(event.target.value); setDescription(undefined) }} /></Field>}
        {mode === 'extract' && <Field label={t('lh.vision.fields')} help={t('lh.vision.fieldsHelp')}><Input value={schema} disabled={Boolean(action.busy)} placeholder={t('lh.vision.fieldsPlaceholder')} onChange={event => { setSchema(event.target.value); setExtraction(undefined) }} /></Field>}
        {mode === 'compare' && <Field label={t('lh.vision.question')} help={t('lh.vision.compareHelp')}><textarea rows={3} value={question} disabled={Boolean(action.busy)} placeholder={t('lh.vision.questionPlaceholder')} onChange={event => { setQuestion(event.target.value); setComparison(undefined) }} /></Field>}
        <Button className="lh-cap-full" disabled={action.locked || !ready || Boolean(action.busy)} busy={Boolean(action.busy)} onClick={run}><ScanLine size={16} />{t(`lh.vision.run.${mode}`)}</Button>
      </Card>
      <Card className="lh-card lh-vision-result" aria-busy={Boolean(action.busy)}><div className="lh-title-icon lh-cap-card-title"><Eye size={18} /><h2>{t(`lh.vision.result.${mode}`)}</h2></div>{action.busy ? <ResourceState resource={{ loading: true, error: '', reload: run }} /> : <div className="lh-cap-reveal" key={resultKey}>
        {mode === 'describe' && (description ? <><div className="lh-cap-prose">{description.description}</div><div className="lh-badges"><Badge>{t.format('lh.vision.elapsed', { value: number(description.elapsedMs, 0) })}</Badge></div><details className="lh-cap-details"><summary>{t('lh.vision.usage')}</summary><pre className="lh-cap-json">{description.usage ? JSON.stringify(description.usage, null, 2) : t('lh.vision.noUsage')}</pre></details></> : <Empty>{t('lh.vision.empty.describe')}</Empty>)}
        {mode === 'extract' && (extraction ? extraction.fields.length ? <div className="lh-table-scroll"><table><thead><tr><th>{t('lh.vision.field')}</th><th>{t('lh.vision.value')}</th><th>{t('lh.vision.confidence')}</th></tr></thead><tbody>{extraction.fields.map((field, index) => <tr key={`${field.name}:${index}`}><th>{field.name}</th><td className="lh-cap-prose">{fieldValue(field.value)}</td><td><div className="lh-vision-confidence"><span>{number(field.confidence * 100, 0)}%</span><progress max={1} value={field.confidence} aria-label={t.format('lh.vision.fieldConfidence', { name: field.name })} /></div></td></tr>)}</tbody></table></div> : <Empty>{t('lh.vision.noFields')}</Empty> : <Empty>{t('lh.vision.empty.extract')}</Empty>)}
        {mode === 'compare' && (comparison ? <><div className="lh-cap-prose">{comparison.answer}</div><h3>{t('lh.vision.differences')}</h3>{comparison.differences.length ? <ol className="lh-vision-differences">{comparison.differences.map((difference, index) => <li key={index}><span className="lh-cap-index">{index + 1}</span><div><strong>{difference.region}</strong><p>{difference.description}</p></div></li>)}</ol> : <Empty>{t('lh.vision.noDifferences')}</Empty>}</> : <Empty>{t('lh.vision.empty.compare')}</Empty>)}
      </div>}</Card>
    </div>
  </div>
}
