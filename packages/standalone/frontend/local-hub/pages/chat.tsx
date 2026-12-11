import { useState } from 'react'
import { Card, Input } from '../../components/ui'
import { t } from '../../i18n.mjs'
import { CapabilityBadge, Empty, Field, Heading, Notice, ResourceState } from '../components'
import { useHub, useHubResource } from '../state'
import type { LlmModel, StudioProps } from '../types'

export default function Chat(_props: StudioProps) {
  const hub = useHub(), models = useHubResource<{ models: LlmModel[] }>(hub.module('llm') ? '/llm/models' : null)
  const [modelId, setModelId] = useState(''), [draft, setDraft] = useState('')
  return <><Heading page="chat" action={<CapabilityBadge capability={hub.capability('llm.chat')} />} /><ResourceState resource={models} />
    <Card className="lh-card"><Field label={t('lh.chat.model')}><select value={modelId} onChange={event => setModelId(event.target.value)}><option value="">—</option>{models.data?.models.filter(row => row.installed).map(row => <option key={row.id} value={row.id}>{row.displayName}</option>)}</select></Field><div className="lh-chat-messages"><Empty>{t('lh.chat.noMessages')}</Empty></div><Field label={t('lh.chat.prompt')}><textarea rows={3} value={draft} onChange={event => setDraft(event.target.value)} /></Field><Notice>{t('lh.chat.noRoute')}</Notice><p className="lh-help">{t('lh.chat.context')}: —</p></Card>
  </>
}
