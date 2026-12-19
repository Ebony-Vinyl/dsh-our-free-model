import { useEffect, useRef, useState } from 'react'
import { CircleStop, ImagePlus, Send, X } from '../../system/icons'
import { Badge, Button, Card, Input } from '../../components/ui'
import { t } from '../../i18n.mjs'
import { CapabilityBadge, Empty, Field, Heading, Notice, ResourceState, number } from '../components'
import { hubFailure, hubStream } from '../api'
import { readEventStream } from '../events'
import { capabilityState, realEvidence } from '../policy'
import { useHub, useHubResource } from '../state'
import type { LlmModel, StudioProps } from '../types'

type Reply = { role: 'user' | 'assistant'; text: string; reasoning: string; tools: { name: string; arguments: string; id?: string }[]; state: 'done' | 'streaming' | 'cancelled' | 'error'; image?: string }
type Chunk = { choices?: { delta?: { content?: string; reasoning_content?: string; reasoning?: string; tool_calls?: { index: number; id?: string; function?: { name?: string; arguments?: string } }[] }; finish_reason?: string | null }[]; usage?: { prompt_tokens?: number; completion_tokens?: number } }
export default function Chat(_props: StudioProps) {
  const hub = useHub(), models = useHubResource<{ models: LlmModel[] }>(hub.module('llm') ? '/llm/models' : null)
  const [modelId, setModelId] = useState(''), [draft, setDraft] = useState(''), [image, setImage] = useState(''), [messages, setMessages] = useState<Reply[]>([])
  const [busy, setBusy] = useState(false), [error, setError] = useState(''), [context, setContext] = useState<number | null>(null)
  const stream = useRef<AbortController | null>(null), input = useRef<HTMLInputElement>(null)
  const model = models.data?.models.find(row => row.id === modelId)
  const available = capabilityState(hub.capability('llm.chat')) === 'available' && model?.installed && realEvidence(model.evidence)
  const vision = available && model.vision === true && capabilityState(hub.capability('llm.vision')) === 'available'
  useEffect(() => () => { stream.current?.abort() }, [])
  const chooseModel = (id: string) => { stream.current?.abort(); stream.current = null; setBusy(false); setModelId(id); setMessages([]); setContext(null); setImage('') }
  const attach = async (file?: File) => {
    if (!file || !vision) return
    if (!['image/png', 'image/jpeg', 'image/webp'].includes(file.type) || file.size > 32768) { setError(hubFailure({ code: 'LH_INVALID_INPUT' })); return }
    const bytes = new Uint8Array(await file.arrayBuffer()); let binary = ''
    for (const byte of bytes) binary += String.fromCharCode(byte)
    setImage(`data:${file.type};base64,${btoa(binary)}`)
  }
  const send = async () => {
    if (!available || !draft.trim() || busy) return
    const previous = messages.filter(row => row.state === 'done')
    // Tool requests are displayed for review only; this playground does not
    // execute tools or silently submit invented tool results back to the model.
    if (previous.some(row => row.tools.length)) { setError(t('lh.chat.toolReview')); return }
    const user: Reply = { role: 'user', text: draft.trim(), reasoning: '', tools: [], state: 'done', ...(image ? { image } : {}) }
    const wire = [...previous, user].map(row => ({ role: row.role, content: row.image ? [{ type: 'text', text: row.text }, { type: 'image_url', image_url: { url: row.image } }] : row.text }))
    const body = { modelId, messages: wire, maxTokens: 1024, temperature: .7 }
    if (new TextEncoder().encode(JSON.stringify(body)).length > 64 * 1024) { setError(hubFailure({ code: 'LH_INVALID_INPUT' })); return }
    const controller = new AbortController(); stream.current = controller
    setBusy(true); setError(''); setDraft(''); setImage('')
    const reply: Reply = { role: 'assistant', text: '', reasoning: '', tools: [], state: 'streaming' }
    const base = [...previous, user]
    let flushTimer: ReturnType<typeof setTimeout> | undefined, ended = false, responseDone = false
    const flush = () => { flushTimer = undefined; if (!controller.signal.aborted && stream.current === controller) setMessages([...base, { ...reply, tools: reply.tools.map(tool => ({ ...tool })) }]) }
    setMessages([...base, { ...reply }])
    try {
      const response = await hubStream('/llm/chat', controller.signal, body)
      await readEventStream(response, controller.signal, frame => {
        if (frame.data === '[DONE]') { responseDone = true; return }
        const value = JSON.parse(frame.data)
        if (frame.type === 'error' || frame.type === 'cancelled') { reply.state = frame.type === 'cancelled' ? 'cancelled' : 'error'; throw Object.assign(new Error('Chat interrupted'), { code: value.error?.code }) }
        if (frame.type === 'done') { ended = true; reply.state = 'done'; if (stream.current === controller && !controller.signal.aborted && Number.isSafeInteger(value.usage?.prompt_tokens)) setContext(value.usage.prompt_tokens); return }
        const chunk = value as Chunk
        for (const choice of chunk.choices ?? []) {
          const delta = choice.delta
          reply.text += delta?.content ?? ''; reply.reasoning += delta?.reasoning_content ?? delta?.reasoning ?? ''
          for (const tool of delta?.tool_calls ?? []) {
            if (!Number.isSafeInteger(tool.index) || tool.index < 0 || tool.index > 63) throw Object.assign(new Error('Invalid tool index'), { code: 'LH_INVALID_STREAM' })
            reply.tools[tool.index] ??= { name: '', arguments: '' }; const item = reply.tools[tool.index]
            item.name += tool.function?.name ?? ''; item.arguments += tool.function?.arguments ?? ''; if (tool.id) item.id = tool.id
          }
        }
        if (reply.text.length + reply.reasoning.length + reply.tools.reduce((sum, item) => sum + (item?.arguments.length ?? 0), 0) > 128000) throw Object.assign(new Error('Bounded transcript exceeded'), { code: 'LH_INVALID_STREAM' })
        if (!flushTimer) flushTimer = setTimeout(flush, 50)
      })
      if (!ended || !responseDone) throw Object.assign(new Error('Missing terminal'), { code: 'LH_INTERRUPTED' })
    } catch (reason) { reply.state = controller.signal.aborted ? 'cancelled' : 'error'; if (!controller.signal.aborted) setError(hubFailure(reason)) }
    finally {
      if (flushTimer) clearTimeout(flushTimer)
      if (stream.current === controller) { setMessages([...base, { ...reply, tools: reply.tools.filter(Boolean).map(tool => ({ ...tool })) }]); stream.current = null; setBusy(false) }
    }
  }
  return <><Heading page="chat" action={<CapabilityBadge capability={hub.capability('llm.chat')} />} /><ResourceState resource={models} />
    <Card className="lh-card"><Field label={t('lh.chat.model')}><select value={modelId} onChange={event => chooseModel(event.target.value)}><option value="">—</option>{models.data?.models.filter(row => row.installed).map(row => <option key={row.id} value={row.id}>{row.displayName}</option>)}</select></Field>
      <div className="lh-chat-messages" aria-busy={busy}>{!messages.length ? <Empty>{t('lh.chat.noMessages')}</Empty> : messages.map((row, index) => <article className={`lh-chat-message lh-chat-${row.role}`} key={index}><strong>{t(`lh.chat.${row.role}`)}</strong>{row.reasoning && <details><summary>{t('lh.chat.reasoning')}</summary><pre>{row.reasoning}</pre></details>}<p>{row.text}</p>{row.tools.length > 0 && <details><summary>{t('lh.chat.tools')}</summary>{row.tools.map((tool, number) => <pre key={number}><bdi>{tool.name}</bdi>{'\n'}{tool.arguments}</pre>)}<Notice>{t('lh.chat.toolReview')}</Notice></details>}{['error', 'cancelled'].includes(row.state) && <Badge>{t(`lh.job.${row.state === 'error' ? 'failed' : 'cancelled'}`)}</Badge>}</article>)}</div>
      <Field label={t('lh.chat.prompt')}><textarea rows={3} maxLength={8000} value={draft} onChange={event => setDraft(event.target.value)} /></Field>
      {vision && <><input ref={input} type="file" hidden accept="image/png,image/jpeg,image/webp" onChange={event => void attach(event.target.files?.[0])} /><Button variant="outline" onClick={() => input.current?.click()}><ImagePlus size={16} />{t('lh.chat.attach')}</Button>{image && <Button variant="ghost" onClick={() => setImage('')}><X size={13} />{t('lh.action.delete')}</Button>}</>}
      <div className="lh-actions">{available ? <Button disabled={!draft.trim() || busy} onClick={() => void send()}><Send size={15} />{t('lh.chat.send')}</Button> : <Notice>{t('lh.state.noCapability')}</Notice>}{busy && <Button variant="outline" onClick={() => stream.current?.abort()}><CircleStop size={15} />{t('lh.action.cancel')}</Button>}{messages.length > 0 && <Button variant="outline" onClick={() => chooseModel(modelId)}>{t('lh.chat.new')}</Button>}</div>
      {error && <Notice error>{error}</Notice>}<p className="lh-help">{t('lh.chat.context')}: {number(context, 0)} / {number(model?.context, 0)}</p>
    </Card>
  </>
}
