import {
  Archive,
  BookHeart,
  Check,
  ChevronRight,
  Download,
  LoaderCircle,
  Pencil,
  Search,
  Settings2,
  Sparkles,
  Trash,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useState } from 'react'
import { mobileApi } from '../api'
import type { ChatRecord, MobileLibrarySnapshot } from '../types'
import { Button, Sheet, cx } from '../ui'

interface SessionSettingsSheetProps {
  open: boolean
  onClose(): void
  chat: ChatRecord | null
  library?: MobileLibrarySnapshot
  text(zh: string, en: string): string
  onUpdated(chat: ChatRecord): void
  onToast(message: string, tone?: 'neutral' | 'success' | 'danger'): void
  onExport(): void
  onShare(): void
  onDeleteChat(): void
  onSummarize(): Promise<void>
}

type Tab = 'context' | 'prompt' | 'data'

export function SessionSettingsSheet({
  open,
  onClose,
  chat,
  library,
  text,
  onUpdated,
  onToast,
  onExport,
  onShare,
  onDeleteChat,
  onSummarize,
}: SessionSettingsSheetProps) {
  const [tab, setTab] = useState<Tab>('context')
  const [title, setTitle] = useState('')
  const [characterIds, setCharacterIds] = useState<string[]>([])
  const [personaId, setPersonaId] = useState<string | null>(null)
  const [lorebookIds, setLorebookIds] = useState<string[]>([])
  const [presetId, setPresetId] = useState<string | null>(null)
  const [regexEnabled, setRegexEnabled] = useState(true)
  const [reasoningEffort, setReasoningEffort] = useState('off')
  const [authorNote, setAuthorNote] = useState('')
  const [saving, setSaving] = useState(false)
  const [summarizing, setSummarizing] = useState(false)
  const [error, setError] = useState('')

  useEffect(() => {
    if (!open || !chat) return
    setTitle(chat.title)
    setCharacterIds(chat.characterIds?.length ? chat.characterIds : chat.characterId ? [chat.characterId] : [])
    setPersonaId(chat.personaId)
    setLorebookIds(chat.lorebookIds ?? [])
    setPresetId(chat.presetId)
    setRegexEnabled((chat.regexScriptIds ?? []).length > 0)
    setAuthorNote(chat.authorNote || '')
    setReasoningEffort(chat.reasoningEffort ?? 'off')
    setError('')
  }, [chat, library?.settings?.defaultPresetId, open])

  const characters = library?.characters ?? []
  const personas = library?.personas ?? []
  const lorebooks = library?.lorebooks ?? []
  const presets = library?.presets ?? []
  const regexScripts = library?.regexScripts ?? []

  const selectedCharacter = characters.find(item => item.id === (characterIds[0] ?? chat?.characterId))
  const selectedPersona = personas.find(item => item.id === personaId)
  const selectedPreset = presets.find(item => item.id === presetId)

  const toggleCharacter = (id: string) => {
    setCharacterIds(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id])
  }

  const toggleLore = (id: string) => {
    setLorebookIds(current => current.includes(id) ? current.filter(item => item !== id) : [...current, id])
  }

  const save = async () => {
    if (!chat) return
    setSaving(true)
    setError('')
    try {
      const primaryCharacter = characterIds[0] ?? null
      const patch = {
        title: title.trim() || chat.title,
        characterId: primaryCharacter,
        characterIds,
        personaId,
        lorebookIds,
        presetId,
        reasoningEffort,
        regexScriptIds: regexEnabled
          ? (chat.regexScriptIds?.length ? chat.regexScriptIds : regexScripts.filter(item => item.enabled).map(item => item.id))
          : [],
        authorNote,
      }
      const updated = await mobileApi.patchChat(chat.id, patch)
      onUpdated(updated)
      onToast(text('会话设置已保存', 'Chat settings saved'), 'success')
      onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : text('保存失败', 'Save failed'))
    } finally {
      setSaving(false)
    }
  }

  const summarize = async () => {
    if (!chat) return
    setSummarizing(true)
    setError('')
    try {
      await onSummarize()
      onToast(text('摘要已生成', 'Summary generated'), 'success')
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : text('摘要生成失败', 'Summary failed'))
    } finally {
      setSummarizing(false)
    }
  }

  const tabs: { id: Tab; zh: string; en: string }[] = [
    { id: 'context', zh: '上下文', en: 'Context' },
    { id: 'prompt', zh: '提示词', en: 'Prompt' },
    { id: 'data', zh: '数据', en: 'Data' },
  ]

  return (
    <Sheet open={open} onClose={onClose} title={text('会话设置', 'Chat settings')} subtitle={chat?.title} size="large">
      {!chat ? null : (
        <div className="mc-settings-sheet">
          <div className="mc-settings-tabs" role="tablist" aria-label={text('设置分区', 'Settings sections')}>
            {tabs.map(item => (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={tab === item.id}
                className={tab === item.id ? 'is-selected' : undefined}
                onClick={() => setTab(item.id)}
              >
                {text(item.zh, item.en)}
              </button>
            ))}
          </div>

          {tab === 'context' ? (
            <div className="mc-settings-body" role="tabpanel">
              <label className="mc-settings-field">
                <span>{text('会话标题', 'Chat title')}</span>
                <input value={title} maxLength={200} onChange={event => setTitle(event.target.value)} />
              </label>
              <div className="mc-settings-section">
                <div className="mc-settings-section-head">
                  <strong>{text('角色', 'Character')}</strong>
                  <span>{selectedCharacter ? selectedCharacter.name : text('无角色', 'None')}</span>
                </div>
                <div className="mc-option-grid">
                  <button type="button" className={cx('mc-option-chip', !characterIds.length && 'is-selected')} onClick={() => setCharacterIds([])}>
                    {text('无角色', 'None')}
                  </button>
                  {characters.map(character => (
                    <button
                      key={character.id}
                      type="button"
                      className={cx('mc-option-chip', characterIds[0] === character.id && 'is-selected')}
                      onClick={() => toggleCharacter(character.id)}
                    >
                      <span>{character.name}</span>
                      {characterIds[0] === character.id ? <Check size={14} /> : null}
                    </button>
                  ))}
                </div>
                {!characters.length ? <p className="mc-settings-hint">{text('还没有角色，可前往酒馆创建。', 'No characters yet. Create one in Tavern.')}</p> : null}
              </div>
              <div className="mc-settings-section">
                <div className="mc-settings-section-head"><strong>{text('Persona', 'Persona')}</strong><span>{selectedPersona?.name || text('未选择', 'None')}</span></div>
                <div className="mc-option-grid">
                  <button type="button" className={cx('mc-option-chip', !personaId && 'is-selected')} onClick={() => setPersonaId(null)}>{text('无', 'None')}</button>
                  {personas.map(persona => (
                    <button key={persona.id} type="button" className={cx('mc-option-chip', personaId === persona.id && 'is-selected')} onClick={() => setPersonaId(persona.id)}>
                      <span>{persona.name}</span>
                      {personaId === persona.id ? <Check size={14} /> : null}
                    </button>
                  ))}
                </div>
              </div>
              <div className="mc-settings-section">
                <div className="mc-settings-section-head"><strong>{text('世界书', 'Lorebooks')}</strong><span>{lorebookIds.length} {text('已选', 'selected')}</span></div>
                <div className="mc-option-grid">
                  {lorebooks.map(book => (
                    <button key={book.id} type="button" className={cx('mc-option-chip', lorebookIds.includes(book.id) && 'is-selected')} onClick={() => toggleLore(book.id)}>
                      <span>{book.name}</span>
                      {lorebookIds.includes(book.id) ? <Check size={14} /> : null}
                    </button>
                  ))}
                  {!lorebooks.length ? <p className="mc-settings-hint">{text('还没有世界书', 'No lorebooks yet')}</p> : null}
                </div>
              </div>
              <div className="mc-settings-section">
                <div className="mc-settings-section-head"><strong>{text('生成预设', 'Preset')}</strong><span>{selectedPreset?.name || text('默认', 'Default')}</span></div>
                <div className="mc-option-grid">
                  <button type="button" className={cx('mc-option-chip', !presetId && 'is-selected')} onClick={() => setPresetId(null)}>{text('默认', 'Default')}</button>
                  {presets.map(preset => (
                    <button key={preset.id} type="button" className={cx('mc-option-chip', presetId === preset.id && 'is-selected')} onClick={() => setPresetId(preset.id)}>
                      <span>{preset.name}</span>
                      {presetId === preset.id ? <Check size={14} /> : null}
                    </button>
                  ))}
                </div>
              </div>
            </div>
          ) : null}

          {tab === 'prompt' ? (
            <div className="mc-settings-body" role="tabpanel">
              <label className="mc-switch-row">
                <span>
                  <strong>{text('启用正则脚本', 'Enable regex scripts')}</strong>
                  <small>{text('对当前会话输出应用已启用的正则规则', 'Apply enabled output regex scripts to this chat')}</small>
                </span>
                <input type="checkbox" checked={regexEnabled} onChange={event => setRegexEnabled(event.target.checked)} />
              </label>
              <label className="mc-settings-field">
                <span>{text('Author Note', 'Author note')}</span>
                <textarea
                  value={authorNote}
                  maxLength={8000}
                  rows={5}
                  placeholder={text('给模型的额外指示，仅用于当前会话…', 'Extra guidance for this chat…')}
                  onChange={event => setAuthorNote(event.target.value)}
                />
              </label>
              <label className="mc-settings-field">
                <span>{text('思考强度', 'Reasoning effort')}</span>
                <select value={reasoningEffort} onChange={event => setReasoningEffort(event.target.value)}>
                  {[
                    ['off', text('关闭', 'Off')],
                    ['minimal', text('极简', 'Minimal')],
                    ['low', text('低', 'Low')],
                    ['medium', text('中', 'Medium')],
                    ['high', text('高', 'High')],
                    ['xhigh', text('很高', 'XHigh')],
                    ['max', text('最大', 'Max')],
                  ].map(([value, label]) => <option key={value} value={value}>{label}</option>)}
                </select>
              </label>
              <div className="mc-settings-section">
                <div className="mc-settings-section-head"><strong>{text('会话摘要', 'Chat summary')}</strong></div>
                <p className="mc-settings-summary">{chat.summary || text('尚未生成摘要', 'No summary yet')}</p>
                <Button variant="secondary" size="sm" busy={summarizing} icon={<Sparkles size={15} />} onClick={() => void summarize()}>
                  {text('生成摘要', 'Generate summary')}
                </Button>
              </div>
              {selectedPreset ? (
                <div className="mc-preset-preview">
                  <div><span>{text('温度', 'Temperature')}</span><strong>{selectedPreset.temperature}</strong></div>
                  <div><span>{text('最大输出', 'Max tokens')}</span><strong>{selectedPreset.maxTokens}</strong></div>
                  <div><span>{text('思考强度', 'Reasoning')}</span><strong>{selectedPreset.reasoningEffort}</strong></div>
                </div>
              ) : null}
            </div>
          ) : null}

          {tab === 'data' ? (
            <div className="mc-settings-body" role="tabpanel">
              <div className="mc-data-actions">
                <button type="button" onClick={onExport}><Download size={19} /><span>{text('导出 Markdown', 'Export Markdown')}</span><ChevronRight size={17} /></button>
                <button type="button" onClick={onShare}><Sparkles size={19} /><span>{text('分享对话', 'Share chat')}</span><ChevronRight size={17} /></button>
                <button type="button" className="is-danger" onClick={onDeleteChat}><Trash size={19} /><span>{text('删除会话', 'Delete chat')}</span><ChevronRight size={17} /></button>
              </div>
              <div className="mc-settings-meta">
                <span>{text('模型', 'Model')}: {chat.model || '—'}</span>
                <span>{text('消息数', 'Messages')}: {chat.nodes.length}</span>
                <span>{text('创建时间', 'Created')}: {new Date(chat.createdAt).toLocaleDateString()}</span>
              </div>
            </div>
          ) : null}

          {error ? <div className="mc-inline-error" role="alert">{error}</div> : null}
          <div className="mc-settings-footer">
            <Button variant="secondary" onClick={onClose}>{text('取消', 'Cancel')}</Button>
            <Button busy={saving} onClick={() => void save()}>{text('保存', 'Save')}</Button>
          </div>
        </div>
      )}
    </Sheet>
  )
}
