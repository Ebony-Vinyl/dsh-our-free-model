import { useMemo, useState } from 'react'
import { BookOpen, Database, FilePlus2, FileSearch, MessageSquareQuote, Trash2 } from '../../system/icons'
import { Badge, Button, Card, Input } from '../../components/ui'
import { t } from '../../i18n.mjs'
import { Empty, Field, Heading, Notice, number, ResourceState, Time, Confirm } from '../components'
import { capabilityApi, useCapabilityAction } from '../capability-api'
import { useHub, useHubResource } from '../state'
import type { RetrievalAnswer, RetrievalCitation, RetrievalDocument, RetrievalSearchHit } from '../capability-types'
import type { StudioProps } from '../types'
import '../capability.css'

function safeSource(value: string | null) {
  if (!value) return undefined
  try { const url = new URL(value); return url.protocol === 'https:' ? url.href : undefined } catch { return undefined }
}
function CitationText({ text, citations }: { text: string; citations: RetrievalCitation[] }) {
  return <>{text.split(/(\[\d+\])/g).map((part, index) => {
    const match = /^\[(\d+)\]$/.exec(part), citationNumber = match ? Number(match[1]) : 0
    if (!citationNumber || !citations[citationNumber - 1]) return <span key={index}>{part}</span>
    const id = `lh-retrieval-citation-${citationNumber}`
    return <sup key={index}><a className="lh-research-marker" href={`#${id}`} aria-label={t.format('lh.retrieval.goCitation', { value: citationNumber })} onClick={event => {
      const target = document.getElementById(id)
      if (target) { event.preventDefault(); target.scrollIntoView({ block: 'center' }); target.focus({ preventScroll: true }) }
    }}>{part}</a></sup>
  })}</>
}
function CitationList({ citations }: { citations: RetrievalCitation[] }) {
  if (!citations.length) return <Empty>{t('lh.retrieval.noCitations')}</Empty>
  return <ol className="lh-retrieval-citations">{citations.map((citation, index) => <li id={`lh-retrieval-citation-${index + 1}`} key={`${citation.chunkId}:${index}`} tabIndex={-1}>
    <span className="lh-cap-index">{index + 1}</span><div><strong>{citation.title}</strong><span className="lh-help"><bdi>{citation.documentId}</bdi> · {t.format('lh.retrieval.charRange', { start: citation.charStart, end: citation.charEnd })}{citation.pageStart !== null && ` · ${t.format('lh.retrieval.pageRange', { start: citation.pageStart, end: citation.pageEnd ?? citation.pageStart })}`}</span>
      {safeSource(citation.sourceUri) ? <a href={safeSource(citation.sourceUri)} target="_blank" rel="noopener noreferrer"><bdi>{citation.sourceUri}</bdi></a> : citation.sourceUri && <span><bdi>{citation.sourceUri}</bdi></span>}
    </div>
  </li>)}</ol>
}

export default function Retrieval(_props: StudioProps) {
  const hub = useHub(), [documentCursor, setDocumentCursor] = useState('0'), [documentPages, setDocumentPages] = useState<string[]>([])
  const documents = useHubResource<{ documents: RetrievalDocument[]; total: number; nextCursor: string | null }>(`/rag/documents?limit=100&cursor=${encodeURIComponent(documentCursor)}`)
  const action = useCapabilityAction()
  const [id, setId] = useState(''), [title, setTitle] = useState(''), [sourceUri, setSourceUri] = useState(''), [text, setText] = useState(''), [metadataText, setMetadataText] = useState('{}')
  const [query, setQuery] = useState(''), [topK, setTopK] = useState('5'), [answerModel, setAnswerModel] = useState('')
  const [answerModelUsed, setAnswerModelUsed] = useState('')
  const [hits, setHits] = useState<RetrievalSearchHit[]>(), [answer, setAnswer] = useState<RetrievalAnswer>(), [remove, setRemove] = useState<RetrievalDocument>()
  const [formError, setFormError] = useState('')
  const validTopK = Number.isInteger(Number(topK)) && Number(topK) >= 1 && Number(topK) <= 100
  const hintedModel = hub.capability('llm.chat')?.modelId
  const currentModel = answer ? answerModelUsed || t('lh.retrieval.hostModel') : answerModel.trim() || hintedModel || t('lh.retrieval.hostModel')
  const citations = answer?.citations ?? []
  const parsedMetadata = useMemo(() => {
    try { const value: unknown = JSON.parse(metadataText); return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null } catch { return null }
  }, [metadataText])
  const refreshDocuments = () => {
    setDocumentPages([])
    if (documentCursor === '0') void documents.reload()
    else setDocumentCursor('0')
  }
  const addDocument = () => {
    if (!text.trim() || !parsedMetadata) { setFormError(!parsedMetadata ? t('lh.retrieval.metadataInvalid') : t('lh.retrieval.textRequired')); return }
    setFormError(''); setHits(undefined); setAnswer(undefined)
    void action.run('add-document', signal => capabilityApi.retrieval.addDocument({ ...(id.trim() ? { id: id.trim() } : {}), ...(title.trim() ? { title: title.trim() } : {}), ...(sourceUri.trim() ? { sourceUri: sourceUri.trim() } : {}), text, metadata: parsedMetadata }, signal), () => {
      refreshDocuments(); setId(''); setTitle(''); setSourceUri(''); setText(''); setMetadataText('{}')
    })
  }
  const search = () => {
    if (!query.trim() || !validTopK) return
    setAnswer(undefined); setHits(undefined)
    void action.run(action.locked ? 'keyword-search' : 'search', signal => capabilityApi.retrieval.search({
      query: query.trim(), topK: Number(topK), ...(action.locked ? { vectorWeight: 0 } : {}),
    }, signal), result => setHits(result.results))
  }
  const generateAnswer = () => {
    if (!query.trim() || !validTopK || Number(topK) > 20) return
    setHits(undefined); setAnswer(undefined)
    const modelUsed = answerModel.trim() || hintedModel || t('lh.retrieval.hostModel')
    setAnswerModelUsed(modelUsed)
    void action.run('answer', signal => capabilityApi.retrieval.answer({ query: query.trim(), topK: Number(topK), ...(answerModel.trim() ? { model: answerModel.trim() } : {}) }, signal), setAnswer)
  }
  const deleteDocument = () => {
    if (!remove) return
    const target = remove
    void action.run('delete-document', signal => capabilityApi.retrieval.deleteDocument(target.id, signal), () => { setRemove(undefined); refreshDocuments() })
  }
  const inferredModelWhy = hintedModel ? t('lh.retrieval.modelReasonKnown') : t('lh.retrieval.modelReasonHost')
  return <div className="lh-capability"><Heading page="retrieval" />
    <div className="lh-cap-model"><Database size={18} aria-hidden="true" /><div><span>{t('lh.retrieval.currentModel')}</span><strong><bdi>{currentModel}</bdi></strong><p>{inferredModelWhy}</p></div></div>
    {formError && <Notice error>{formError}</Notice>}{action.error && <Notice error>{action.error}<div className="lh-actions"><Button size="sm" variant="outline" disabled={query.trim() ? Boolean(answer) && action.locked : action.blockIndex} onClick={query.trim() ? (answer ? generateAnswer : search) : addDocument}>{t('lh.action.retry')}</Button></div></Notice>}
    <div className="lh-cap-grid lh-retrieval-layout">
      <Card className="lh-card"><div className="lh-title-icon lh-cap-card-title"><FilePlus2 size={18} /><h2>{t('lh.retrieval.addTitle')}</h2></div>
        <div className="lh-retrieval-form-grid"><Field label={t('lh.retrieval.id')} help={t('lh.retrieval.idHelp')}><Input value={id} maxLength={120} disabled={Boolean(action.busy)} onChange={event => setId(event.target.value)} /></Field><Field label={t('lh.retrieval.documentTitle')}><Input value={title} maxLength={512} disabled={Boolean(action.busy)} onChange={event => setTitle(event.target.value)} /></Field></div>
        <Field label={t('lh.retrieval.sourceUri')}><Input value={sourceUri} maxLength={2048} disabled={Boolean(action.busy)} placeholder="https://…" onChange={event => setSourceUri(event.target.value)} /></Field>
        <Field label={t('lh.retrieval.text')} help={t('lh.retrieval.textHelp')}><textarea rows={7} value={text} disabled={Boolean(action.busy)} onChange={event => setText(event.target.value)} /></Field>
        <Field label={t('lh.retrieval.metadata')} help={t('lh.retrieval.metadataHelp')}><textarea rows={3} value={metadataText} disabled={Boolean(action.busy)} aria-invalid={metadataText.trim() !== '{}' && !parsedMetadata} onChange={event => setMetadataText(event.target.value)} /></Field>
        <Button className="lh-cap-full" busy={action.busy === 'add-document'} disabled={action.blockIndex || !text.trim() || !parsedMetadata || Boolean(action.busy)} onClick={addDocument}><FilePlus2 size={16} />{t('lh.retrieval.add')}</Button>
      </Card>
      <Card className="lh-card"><div className="lh-title-icon lh-cap-card-title"><FileSearch size={18} /><h2>{t('lh.retrieval.searchTitle')}</h2></div>
        <Field label={t('lh.retrieval.query')}><textarea rows={3} value={query} disabled={Boolean(action.busy)} onChange={event => setQuery(event.target.value)} /></Field>
        <div className="lh-retrieval-form-grid"><Field label={t('lh.retrieval.topK')} help={t('lh.retrieval.topKHelp')}><Input type="number" min="1" max="100" step="1" value={topK} invalid={!validTopK} disabled={Boolean(action.busy)} onChange={event => setTopK(event.target.value)} /></Field><Field label={t('lh.retrieval.answerModel')} help={t('lh.retrieval.answerModelHelp')}><Input value={answerModel} disabled={Boolean(action.busy)} placeholder={hintedModel ?? t('lh.retrieval.hostModel')} onChange={event => setAnswerModel(event.target.value)} /></Field></div>
        <div className="lh-actions"><Button variant="outline" busy={action.busy === 'search' || action.busy === 'keyword-search'} disabled={!query.trim() || !validTopK || Boolean(action.busy)} onClick={search}><FileSearch size={15} />{t(action.locked ? 'lh.eacModels.keywordSearch' : 'lh.retrieval.search')}</Button><Button busy={action.busy === 'answer'} disabled={action.locked || !query.trim() || !validTopK || Number(topK) > 20 || Boolean(action.busy)} onClick={generateAnswer}><MessageSquareQuote size={15} />{t('lh.retrieval.answer')}</Button></div>
      </Card>
    </div>
    {action.busy && ['search', 'keyword-search', 'answer', 'add-document', 'delete-document'].includes(action.busy) && <ResourceState resource={{ loading: true, error: '', reload: action.busy === 'answer' ? generateAnswer : action.busy === 'search' || action.busy === 'keyword-search' ? search : addDocument }} />}
    {hits !== undefined && <Card className="lh-card"><div className="lh-section-title"><h2>{t('lh.retrieval.results')}</h2><Badge>{number(hits.length, 0)}</Badge></div>{hits.length ? <ol className="lh-retrieval-results">{hits.map(hit => <li key={hit.chunkId}><div className="lh-section-title"><strong>{hit.title}</strong><Badge>{t.format('lh.retrieval.score', { value: number(hit.score, 4) })}</Badge></div><p className="lh-cap-prose">{hit.text}</p><p className="lh-help"><bdi>{hit.documentId}</bdi> · {t.format('lh.retrieval.charRange', { start: hit.citation.charStart, end: hit.citation.charEnd })}</p><details><summary>{t('lh.retrieval.rankDetails')}</summary><p className="lh-help">BM25 {number(hit.keywordScore, 4)} · {t('lh.retrieval.vectorScore')} {number(hit.vectorScore, 4)}</p></details></li>)}</ol> : <Empty>{t('lh.retrieval.noResults')}</Empty>}</Card>}
    {answer && <Card className="lh-card"><div className="lh-section-title"><h2>{t('lh.retrieval.answerResult')}</h2><Badge>{t.format('lh.retrieval.usedChunks', { value: number(answer.usedChunks, 0) })}</Badge></div><div className="lh-cap-prose"><CitationText text={answer.answer} citations={citations} /></div><section className="lh-retrieval-citation-block"><h3>{t('lh.retrieval.citations')}</h3><CitationList citations={citations} /></section></Card>}
    <Card className="lh-card"><div className="lh-section-title"><h2>{t('lh.retrieval.documents')}</h2><Badge>{number(documents.data?.total ?? 0, 0)}</Badge></div><ResourceState resource={documents} />
      {!documents.loading && !documents.error && !documents.data?.documents.length ? <Empty>{t('lh.retrieval.noDocuments')}</Empty> : null}
      {documents.data?.documents.length ? <ul className="lh-retrieval-documents">{documents.data.documents.map(document => <li key={document.id}><div><strong>{document.title}</strong><span className="lh-help"><bdi>{document.id}</bdi> · {t.format('lh.retrieval.documentMeta', { chunks: number(document.chunkCount, 0), chars: number(document.charLength, 0) })}</span><Time at={document.updatedAt} /></div><Button variant="outline" size="sm" disabled={Boolean(action.busy)} aria-label={t.format('lh.retrieval.deleteAria', { title: document.title })} onClick={() => setRemove(document)}><Trash2 size={14} />{t('lh.action.delete')}</Button></li>)}</ul> : null}
      <div className="lh-actions lh-retrieval-pagination"><Button size="sm" variant="outline" disabled={!documentPages.length || documents.loading} onClick={() => { const previous = documentPages.at(-1); if (previous !== undefined) { setDocumentPages(values => values.slice(0, -1)); setDocumentCursor(previous) } }}>{t('lh.action.previous')}</Button><Button size="sm" variant="outline" disabled={!documents.data?.nextCursor || documents.loading} onClick={() => { if (documents.data?.nextCursor) { setDocumentPages(values => [...values, documentCursor]); setDocumentCursor(documents.data.nextCursor) } }}>{t('lh.action.next')}</Button></div>
    </Card>
    {remove && <Confirm title={t('lh.retrieval.deleteTitle')} busy={action.busy === 'delete-document'} onClose={() => setRemove(undefined)} onConfirm={deleteDocument}><p>{t('lh.retrieval.deleteHelp')}</p><bdi>{remove.title}</bdi></Confirm>}
  </div>
}
