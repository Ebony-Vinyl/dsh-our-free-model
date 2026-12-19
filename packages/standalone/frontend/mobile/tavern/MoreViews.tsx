import {
  Check,
  Copy,
  Download,
  Ellipsis,
  FileUp,
  ImagePlus,
  Pencil,
  Plus,
  Regex as RegexIcon,
  SlidersHorizontal,
  Trash2,
  UserRound,
  UsersRound,
} from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { mobileApi } from '../api'
import { useMobileRuntime } from '../state'
import type {
  CharacterCard,
  GenerationPreset,
  MobileBackup,
  Persona,
  PersonaInput,
  PresetInput,
  PromptModule,
  RegexInput,
  RegexScript,
} from '../types'
import {
  ActionSheet,
  Badge,
  Button,
  EmptyState,
  IconButton,
  PageHeader,
  Sheet,
  Toggle,
  cx,
  useToast,
} from '../ui'
import {
  ChipInput,
  ConfirmSheet,
  FormSection,
  NumberField,
  SelectField,
  SwipeRow,
  TextAreaField,
  ToggleRow,
  compressImageFile,
  downloadText,
  formatDate,
  newLocalId,
  readFileText,
  useLongPress,
  useUnsavedBack,
} from './helpers'

type MorePage = 'personas' | 'presets' | 'regex' | 'group' | 'backup'

export function MoreHubView({
  page,
  personas,
  presets,
  regexScripts,
  characters,
  onBack,
  onOpenPage,
  onEditPersona,
  onEditPreset,
  onEditRegex,
}: {
  page: MorePage
  personas: Persona[]
  presets: GenerationPreset[]
  regexScripts: RegexScript[]
  characters: CharacterCard[]
  onBack(): void
  onOpenPage(page: MorePage): void
  onEditPersona(persona?: Persona): void
  onEditPreset(preset?: GenerationPreset): void
  onEditRegex(script?: RegexScript): void
}) {
  if (page === 'personas') {
    return <PersonaListView personas={personas} onBack={onBack} onEdit={onEditPersona} />
  }
  if (page === 'presets') {
    return <PresetListView presets={presets} onBack={onBack} onEdit={onEditPreset} />
  }
  if (page === 'regex') {
    return <RegexListView scripts={regexScripts} onBack={onBack} onEdit={onEditRegex} />
  }
  if (page === 'group') {
    return <GroupChatView characters={characters} onBack={onBack} />
  }
  return <BackupView onBack={onBack} onOpenPage={onOpenPage} />
}

function PersonaListView({
  personas,
  onBack,
  onEdit,
}: {
  personas: Persona[]
  onBack(): void
  onEdit(persona?: Persona): void
}) {
  const runtime = useMobileRuntime()
  const toast = useToast()
  const [deleteTarget, setDeleteTarget] = useState<Persona | null>(null)
  const [deleting, setDeleting] = useState(false)
  const sorted = useMemo(
    () => [...personas].sort((left, right) => Number(right.default) - Number(left.default) || Date.parse(right.updatedAt) - Date.parse(left.updatedAt)),
    [personas],
  )
  const setDefault = async (persona: Persona) => {
    try {
      await mobileApi.savePersona({
        id: persona.id,
        name: persona.name,
        description: persona.description,
        default: true,
      })
      await runtime.saveMobileSettings({ defaultPersonaId: persona.id })
      await runtime.refreshLibrary()
      toast.show('已设为默认人格', 'success')
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '设置失败', 'danger')
    }
  }
  const duplicate = async (persona: Persona) => {
    try {
      await mobileApi.savePersona({
        name: `${persona.name} 副本`.slice(0, 200),
        description: persona.description,
        avatarDataUrl: undefined,
        default: false,
      })
      await runtime.refreshLibrary()
      toast.show('已复制人格', 'success')
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '复制失败', 'danger')
    }
  }
  const confirmDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      await mobileApi.removePersona(deleteTarget.id)
      await runtime.refreshLibrary()
      toast.show('已删除人格', 'success')
      setDeleteTarget(null)
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '删除失败', 'danger')
    } finally {
      setDeleting(false)
    }
  }
  return (
    <div className="tavern-fullscreen">
      <PageHeader
        title="人格 Persona"
        subtitle="描述你在对话中的身份"
        back={onBack}
        action={<Button size="sm" variant="primary" icon={<Plus size={15} />} onClick={() => onEdit()}>新建</Button>}
      />
      <div className="tavern-fullscreen-scroll">
        {!sorted.length ? (
          <EmptyState
            icon={<UserRound size={42} />}
            title="还没有人格"
            description="创建一个人格，让角色知道你是谁。"
            action={<Button size="lg" icon={<Plus size={18} />} onClick={() => onEdit()}>新建人格</Button>}
          />
        ) : (
          <div className="tavern-stack">
            {sorted.map(persona => {
              const avatar = persona.avatarUrl ?? (persona.avatarBlobId ? mobileApi.blobUrl(persona.avatarBlobId) : undefined)
              return (
                <SwipeRow
                  key={persona.id}
                  actions={[
                    { label: '复制', icon: <Copy size={18} />, onSelect: () => void duplicate(persona) },
                    { label: '删除', icon: <Trash2 size={18} />, danger: true, onSelect: () => setDeleteTarget(persona) },
                  ]}
                >
                  <article className="tavern-list-card">
                    <button type="button" className="tavern-list-card-main" onClick={() => onEdit(persona)}>
                      <span className="tavern-avatar-small">
                        {avatar ? <img src={avatar} alt="" loading="lazy" /> : <UserRound size={20} aria-hidden="true" />}
                      </span>
                      <span className="tavern-list-card-copy">
                        <strong>{persona.name}{persona.default ? ' · 默认' : ''}</strong>
                        <small>{persona.description || '未填写描述'}</small>
                      </span>
                    </button>
                    <div className="tavern-list-card-actions">
                      {persona.default ? <Badge tone="success">默认</Badge> : (
                        <Button variant="ghost" size="sm" onClick={() => void setDefault(persona)}>设为默认</Button>
                      )}
                      <IconButton label="编辑人格" onClick={() => onEdit(persona)}><Pencil size={18} /></IconButton>
                      <IconButton label="删除人格" tone="danger" onClick={() => setDeleteTarget(persona)}><Trash2 size={18} /></IconButton>
                    </div>
                  </article>
                </SwipeRow>
              )
            })}
          </div>
        )}
      </div>
      <ConfirmSheet
        open={Boolean(deleteTarget)}
        title="删除人格？"
        message={deleteTarget ? `“${deleteTarget.name}”将被永久删除，已有会话中记录的人格引用会失效。` : undefined}
        busy={deleting}
        onConfirm={() => void confirmDelete()}
        onClose={() => { if (!deleting) setDeleteTarget(null) }}
      />
    </div>
  )
}

export function PersonaEditorView({
  persona,
  onBack,
  onSaved,
}: {
  persona?: Persona
  onBack(): void
  onSaved(): void
}) {
  const runtime = useMobileRuntime()
  const toast = useToast()
  const [value, setValue] = useState<PersonaInput>(() => persona ? {
    id: persona.id,
    name: persona.name,
    description: persona.description,
    default: persona.default,
  } : { name: '', description: '', default: false })
  const [initial] = useState(() => JSON.stringify(persona ?? { name: '', description: '', default: false }))
  const [createdId, setCreatedId] = useState<string | undefined>(persona?.id)
  const [avatarDataUrl, setAvatarDataUrl] = useState<string | null>(null)
  const [avatarPreview, setAvatarPreview] = useState<string | undefined>(persona?.avatarUrl ?? (persona?.avatarBlobId ? mobileApi.blobUrl(persona.avatarBlobId) : undefined))
  const [avatarCleared, setAvatarCleared] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)
  const dirty = JSON.stringify(value) !== initial || avatarDataUrl !== null || avatarCleared
  const guard = useUnsavedBack(`persona-editor-${persona?.id ?? 'new'}`, dirty, onBack)
  const save = async () => {
    if (!value.name.trim()) {
      setError('请输入人格名称')
      return
    }
    setSaving(true)
    setError('')
    try {
      const result = await mobileApi.savePersona({
        ...value,
        id: createdId,
        name: value.name.trim(),
        ...(avatarDataUrl !== null ? { avatarDataUrl } : avatarCleared ? { avatarDataUrl: null } : {}),
      })
      const saved = result.item ?? result.value
      if (saved?.id) setCreatedId(saved.id)
      if (value.default && saved?.id) await runtime.saveMobileSettings({ defaultPersonaId: saved.id })
      else if (!value.default && saved && runtime.settings?.defaultPersonaId === saved.id) {
        await runtime.saveMobileSettings({ defaultPersonaId: null })
      }
      await runtime.refreshLibrary()
      toast.show(persona ? '人格已更新' : '人格已创建', 'success')
      onSaved()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="tavern-fullscreen">
      <PageHeader
        title={persona ? '编辑人格' : '新建人格'}
        back={guard.requestBack}
        action={<Button size="sm" variant="primary" busy={saving} onClick={() => void save()}>保存</Button>}
      />
      <div className="tavern-fullscreen-scroll">
        <div className="tavern-form">
          <FormSection title="人格信息">
            <div className="tavern-avatar-editor">
              <button type="button" className="tavern-avatar-preview" onClick={() => fileRef.current?.click()} aria-label="选择人格头像">
                {avatarPreview ? <img src={avatarPreview} alt="人格头像预览" /> : <ImagePlus size={28} />}
              </button>
              <div className="tavern-avatar-actions">
                <Button variant="secondary" size="sm" icon={<ImagePlus size={15} />} onClick={() => fileRef.current?.click()}>选择图片</Button>
                {avatarPreview ? (
                  <Button variant="ghost" size="sm" onClick={() => { setAvatarDataUrl(null); setAvatarPreview(undefined); setAvatarCleared(true) }}>移除头像</Button>
                ) : null}
              </div>
              <input
                ref={fileRef}
                type="file"
                accept="image/*"
                className="tavern-file-input"
                onChange={event => {
                  const file = event.target.files?.[0]
                  if (file) {
                    void compressImageFile(file, 512, 512).then(dataUrl => {
                      setAvatarDataUrl(dataUrl)
                      setAvatarPreview(dataUrl)
                      setAvatarCleared(false)
                    }).catch((reason: unknown) => toast.show(reason instanceof Error ? reason.message : '无法处理图片', 'danger'))
                  }
                  event.target.value = ''
                }}
              />
            </div>
            <label className="tavern-field">
              <span className="tavern-field-label">名称 *</span>
              <input
                className={cx('tavern-input', error && !value.name.trim() && 'is-invalid')}
                value={value.name}
                maxLength={200}
                placeholder="例如：旅行者"
                onChange={event => setValue(current => ({ ...current, name: event.target.value }))}
              />
              {error && !value.name.trim() ? <span className="tavern-field-error">{error}</span> : null}
            </label>
            <TextAreaField
              label="人格描述"
              value={value.description ?? ''}
              onChange={next => setValue(current => ({ ...current, description: next }))}
              rows={6}
              maxLength={16000}
              placeholder="你的身份、性格、背景与说话方式…"
            />
            <ToggleRow
              label="设为默认人格"
              hint="新会话将自动使用此人格"
              checked={value.default ?? false}
              onChange={next => setValue(current => ({ ...current, default: next }))}
            />
          </FormSection>
          {error && value.name.trim() ? <p className="tavern-form-error" role="alert">{error}</p> : null}
          <div className="tavern-form-footer">
            <Button variant="secondary" full onClick={guard.requestBack}>取消</Button>
            <Button variant="primary" full busy={saving} onClick={() => void save()}>保存人格</Button>
          </div>
        </div>
      </div>
      <ConfirmSheet
        open={guard.confirmOpen}
        title="放弃未保存的修改？"
        message="返回后，本次人格修改将不会保留。"
        confirmLabel="放弃修改"
        cancelLabel="继续编辑"
        onConfirm={guard.confirmDiscard}
        onClose={guard.cancelDiscard}
      />
    </div>
  )
}

function PresetListView({
  presets,
  onBack,
  onEdit,
}: {
  presets: GenerationPreset[]
  onBack(): void
  onEdit(preset?: GenerationPreset): void
}) {
  const runtime = useMobileRuntime()
  const toast = useToast()
  const [deleteTarget, setDeleteTarget] = useState<GenerationPreset | null>(null)
  const [deleting, setDeleting] = useState(false)
  const sorted = useMemo(
    () => [...presets].sort((left, right) => Number(right.default) - Number(left.default) || Date.parse(right.updatedAt) - Date.parse(left.updatedAt)),
    [presets],
  )
  const duplicate = async (preset: GenerationPreset) => {
    try {
      const { id: _id, schemaVersion: _schema, createdAt: _created, updatedAt: _updated, ...rest } = preset
      await mobileApi.savePreset({
        ...rest,
        name: `${preset.name} 副本`.slice(0, 200),
        default: false,
        prompts: preset.prompts.map(module => ({ ...module, id: newLocalId('prompt') })),
      })
      await runtime.refreshLibrary()
      toast.show('已复制预设', 'success')
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '复制失败', 'danger')
    }
  }
  const setDefault = async (preset: GenerationPreset) => {
    try {
      const { id, schemaVersion: _schema, createdAt: _created, updatedAt: _updated, ...rest } = preset
      await mobileApi.savePreset({ ...rest, id, default: true })
      await runtime.saveMobileSettings({ defaultPresetId: preset.id })
      await runtime.refreshLibrary()
      toast.show('已设为默认预设', 'success')
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '设置失败', 'danger')
    }
  }
  const confirmDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      await mobileApi.removePreset(deleteTarget.id)
      await runtime.refreshLibrary()
      toast.show('已删除预设', 'success')
      setDeleteTarget(null)
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '删除失败', 'danger')
    } finally {
      setDeleting(false)
    }
  }
  return (
    <div className="tavern-fullscreen">
      <PageHeader
        title="预设 Preset"
        subtitle="生成参数与提示词模块"
        back={onBack}
        action={<Button size="sm" variant="primary" icon={<Plus size={15} />} onClick={() => onEdit()}>新建</Button>}
      />
      <div className="tavern-fullscreen-scroll">
        {!sorted.length ? (
          <EmptyState
            icon={<SlidersHorizontal size={42} />}
            title="还没有预设"
            description="创建生成参数与提示词模板，按会话或默认生效。"
            action={<Button size="lg" icon={<Plus size={18} />} onClick={() => onEdit()}>新建预设</Button>}
          />
        ) : (
          <div className="tavern-stack">
            {sorted.map(preset => (
              <SwipeRow
                key={preset.id}
                actions={[
                  { label: '复制', icon: <Copy size={18} />, onSelect: () => void duplicate(preset) },
                  { label: '删除', icon: <Trash2 size={18} />, danger: true, onSelect: () => setDeleteTarget(preset) },
                ]}
              >
                <article className="tavern-list-card">
                  <button type="button" className="tavern-list-card-main" onClick={() => onEdit(preset)}>
                    <span className="tavern-avatar-small"><SlidersHorizontal size={20} /></span>
                    <span className="tavern-list-card-copy">
                      <strong>{preset.name}{preset.default ? ' · 默认' : ''}</strong>
                      <small>T {preset.temperature} · Top P {preset.topP} · {preset.maxTokens} tokens · {preset.reasoningEffort}</small>
                      <small>{preset.prompts.length} 个提示词模块 · 更新于 {formatDate(preset.updatedAt)}</small>
                    </span>
                  </button>
                  <div className="tavern-list-card-actions">
                    {preset.default ? <Badge tone="success">默认</Badge> : (
                      <Button variant="ghost" size="sm" onClick={() => void setDefault(preset)}>设为默认</Button>
                    )}
                    <IconButton label="编辑预设" onClick={() => onEdit(preset)}><Pencil size={18} /></IconButton>
                    <IconButton label="删除预设" tone="danger" onClick={() => setDeleteTarget(preset)}><Trash2 size={18} /></IconButton>
                  </div>
                </article>
              </SwipeRow>
            ))}
          </div>
        )}
      </div>
      <ConfirmSheet
        open={Boolean(deleteTarget)}
        title="删除预设？"
        message={deleteTarget ? `“${deleteTarget.name}”将被永久删除。` : undefined}
        busy={deleting}
        onConfirm={() => void confirmDelete()}
        onClose={() => { if (!deleting) setDeleteTarget(null) }}
      />
    </div>
  )
}

export function PresetEditorView({
  preset,
  onBack,
  onSaved,
}: {
  preset?: GenerationPreset
  onBack(): void
  onSaved(): void
}) {
  const runtime = useMobileRuntime()
  const toast = useToast()
  const [value, setValue] = useState<PresetInput>(() => preset ? {
    id: preset.id,
    name: preset.name,
    description: preset.description,
    temperature: preset.temperature,
    topP: preset.topP,
    maxTokens: preset.maxTokens,
    reasoningEffort: preset.reasoningEffort,
    historyDepth: preset.historyDepth,
    maxContext: preset.maxContext,
    authorNote: preset.authorNote,
    authorNoteDepth: preset.authorNoteDepth,
    prompts: preset.prompts.map(module => ({ ...module })),
    default: preset.default,
  } : {
    name: '',
    description: '',
    temperature: 0.7,
    topP: 0.95,
    maxTokens: 2048,
    reasoningEffort: 'off',
    historyDepth: 30,
    maxContext: null,
    authorNote: '',
    authorNoteDepth: 4,
    prompts: [],
    default: false,
  })
  const [initial] = useState(() => JSON.stringify(preset ?? {
    name: '', description: '', temperature: 0.7, topP: 0.95, maxTokens: 2048, reasoningEffort: 'off',
    historyDepth: 30, maxContext: null, authorNote: '', authorNoteDepth: 4, prompts: [], default: false,
  }))
  const [createdId, setCreatedId] = useState<string | undefined>(preset?.id)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const dirty = JSON.stringify(value) !== initial
  const guard = useUnsavedBack(`preset-editor-${preset?.id ?? 'new'}`, dirty, onBack)
  const patch = (next: Partial<PresetInput>) => setValue(current => ({ ...current, ...next }))
  const prompts = value.prompts ?? []
  const updatePrompt = (index: number, next: PromptModule) => {
    const list = [...prompts]
    list[index] = next
    patch({ prompts: list })
  }
  const save = async () => {
    if (!value.name.trim()) {
      setError('请输入预设名称')
      return
    }
    setSaving(true)
    setError('')
    try {
      const result = await mobileApi.savePreset({
        ...value,
        id: createdId,
        name: value.name.trim(),
        temperature: Math.max(0, Math.min(2, value.temperature ?? 0.7)),
        topP: Math.max(0, Math.min(1, value.topP ?? 0.95)),
        maxTokens: Math.max(16, Math.min(131072, Math.trunc(value.maxTokens ?? 2048))),
        historyDepth: Math.max(0, Math.min(200, Math.trunc(value.historyDepth ?? 30))),
        maxContext: value.maxContext === null || value.maxContext === undefined
          ? null
          : Math.max(512, Math.min(1048576, Math.trunc(value.maxContext))),
      })
      const saved = result.item ?? result.value
      if (saved?.id) setCreatedId(saved.id)
      if (value.default && saved?.id) await runtime.saveMobileSettings({ defaultPresetId: saved.id })
      else if (!value.default && saved && runtime.settings?.defaultPresetId === saved.id) {
        await runtime.saveMobileSettings({ defaultPresetId: null })
      }
      await runtime.refreshLibrary()
      toast.show(preset ? '预设已更新' : '预设已创建', 'success')
      onSaved()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="tavern-fullscreen">
      <PageHeader
        title={preset ? '编辑预设' : '新建预设'}
        back={guard.requestBack}
        action={<Button size="sm" variant="primary" busy={saving} onClick={() => void save()}>保存</Button>}
      />
      <div className="tavern-fullscreen-scroll">
        <div className="tavern-form">
          <FormSection title="基本信息">
            <label className="tavern-field">
              <span className="tavern-field-label">名称 *</span>
              <input
                className={cx('tavern-input', error && !value.name.trim() && 'is-invalid')}
                value={value.name}
                maxLength={200}
                onChange={event => patch({ name: event.target.value })}
              />
              {error && !value.name.trim() ? <span className="tavern-field-error">{error}</span> : null}
            </label>
            <TextAreaField label="描述" value={value.description ?? ''} onChange={next => patch({ description: next })} rows={2} maxLength={4000} />
            <ToggleRow label="设为默认预设" checked={value.default ?? false} onChange={next => patch({ default: next })} />
          </FormSection>
          <FormSection title="生成参数">
            <div className="tavern-field-grid">
              <NumberField label="Temperature (0–2)" value={value.temperature ?? 0.7} min={0} max={2} step={0.05} onChange={next => patch({ temperature: next ?? 0.7 })} />
              <NumberField label="Top P (0–1)" value={value.topP ?? 0.95} min={0} max={1} step={0.05} onChange={next => patch({ topP: next ?? 0.95 })} />
              <NumberField label="Max Tokens" value={value.maxTokens ?? 2048} min={16} max={131072} step={64} onChange={next => patch({ maxTokens: next ?? 2048 })} />
              <NumberField label="历史深度" value={value.historyDepth ?? 30} min={0} max={200} onChange={next => patch({ historyDepth: next ?? 30 })} />
              <NumberField label="最大上下文（留空=自动）" value={value.maxContext ?? null} min={512} max={1048576} step={512} onChange={next => patch({ maxContext: next })} />
              <SelectField label="推理强度" value={value.reasoningEffort ?? 'off'} onChange={next => patch({ reasoningEffort: next as PresetInput['reasoningEffort'] })}>
                <option value="off">off</option>
                <option value="minimal">minimal</option>
                <option value="low">low</option>
                <option value="medium">medium</option>
                <option value="high">high</option>
                <option value="xhigh">xhigh</option>
                <option value="max">max</option>
              </SelectField>
            </div>
            <TextAreaField label="作者注释 Author Note" value={value.authorNote ?? ''} onChange={next => patch({ authorNote: next })} rows={3} maxLength={4000} />
            <NumberField label="作者注释深度" value={value.authorNoteDepth ?? 4} min={0} max={200} onChange={next => patch({ authorNoteDepth: next ?? 4 })} />
          </FormSection>
          <FormSection title={`提示词模块（${prompts.length}）`}>
            <Button
              variant="secondary"
              size="sm"
              icon={<Plus size={15} />}
              disabled={prompts.length >= 64}
              onClick={() => patch({
                prompts: [...prompts, { id: newLocalId('prompt'), name: `模块 ${prompts.length + 1}`, role: 'system', content: '', enabled: true, order: prompts.length }],
              })}
            >
              新增提示词模块
            </Button>
            {prompts.map((module, index) => (
              <article key={module.id} className="tavern-prompt-card">
                <div className="tavern-entry-editor-head">
                  <strong>{module.name || `模块 ${index + 1}`}</strong>
                  <div className="tavern-entry-editor-actions">
                    <Toggle checked={module.enabled} onChange={enabled => updatePrompt(index, { ...module, enabled })} label={`${module.name} 启用`} />
                    <IconButton label="删除提示词模块" tone="danger" onClick={() => patch({ prompts: prompts.filter((_, itemIndex) => itemIndex !== index) })}>
                      <Trash2 size={17} />
                    </IconButton>
                  </div>
                </div>
                <div className="tavern-field-grid">
                  <label className="tavern-field">
                    <span className="tavern-field-label">名称</span>
                    <input className="tavern-input" value={module.name} maxLength={120} onChange={event => updatePrompt(index, { ...module, name: event.target.value })} />
                  </label>
                  <SelectField label="角色" value={module.role} onChange={next => updatePrompt(index, { ...module, role: next as PromptModule['role'] })}>
                    <option value="system">system</option>
                    <option value="user">user</option>
                    <option value="assistant">assistant</option>
                  </SelectField>
                  <SelectField label="插入标记" value={module.marker ?? ''} onChange={next => {
                    const { marker: _marker, ...rest } = module
                    updatePrompt(index, next ? { ...rest, marker: next as PromptModule['marker'] } : rest)
                  }}>
                    <option value="">无</option>
                    <option value="chat_history">chat_history</option>
                    <option value="lorebook">lorebook</option>
                    <option value="memory">memory</option>
                    <option value="summary">summary</option>
                  </SelectField>
                  <NumberField label="顺序" value={module.order} onChange={next => updatePrompt(index, { ...module, order: next ?? 0 })} />
                </div>
                <TextAreaField label="内容" value={module.content} onChange={content => updatePrompt(index, { ...module, content })} rows={3} maxLength={32000} />
              </article>
            ))}
          </FormSection>
          {error && value.name.trim() ? <p className="tavern-form-error" role="alert">{error}</p> : null}
          <div className="tavern-form-footer">
            <Button variant="secondary" full onClick={guard.requestBack}>取消</Button>
            <Button variant="primary" full busy={saving} onClick={() => void save()}>保存预设</Button>
          </div>
        </div>
      </div>
      <ConfirmSheet
        open={guard.confirmOpen}
        title="放弃未保存的修改？"
        message="返回后，本次预设修改将不会保留。"
        confirmLabel="放弃修改"
        cancelLabel="继续编辑"
        onConfirm={guard.confirmDiscard}
        onClose={guard.cancelDiscard}
      />
    </div>
  )
}

function RegexListView({
  scripts,
  onBack,
  onEdit,
}: {
  scripts: RegexScript[]
  onBack(): void
  onEdit(script?: RegexScript): void
}) {
  const runtime = useMobileRuntime()
  const toast = useToast()
  const [deleteTarget, setDeleteTarget] = useState<RegexScript | null>(null)
  const [deleting, setDeleting] = useState(false)
  const sorted = useMemo(
    () => [...scripts].sort((left, right) => left.order - right.order || left.name.localeCompare(right.name)),
    [scripts],
  )
  const toggle = async (script: RegexScript) => {
    try {
      await mobileApi.saveRegex({
        id: script.id,
        name: script.name,
        pattern: script.pattern,
        flags: script.flags,
        replacement: script.replacement,
        scope: script.scope,
        order: script.order,
        enabled: !script.enabled,
      })
      await runtime.refreshLibrary()
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '更新失败', 'danger')
    }
  }
  const duplicate = async (script: RegexScript) => {
    try {
      await mobileApi.saveRegex({
        name: `${script.name} 副本`.slice(0, 200),
        pattern: script.pattern,
        flags: script.flags,
        replacement: script.replacement,
        scope: script.scope,
        enabled: script.enabled,
        order: script.order + 1,
      })
      await runtime.refreshLibrary()
      toast.show('已复制正则', 'success')
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '复制失败', 'danger')
    }
  }
  const confirmDelete = async () => {
    if (!deleteTarget) return
    setDeleting(true)
    try {
      await mobileApi.removeRegex(deleteTarget.id)
      await runtime.refreshLibrary()
      toast.show('已删除正则', 'success')
      setDeleteTarget(null)
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '删除失败', 'danger')
    } finally {
      setDeleting(false)
    }
  }
  return (
    <div className="tavern-fullscreen">
      <PageHeader
        title="正则 Regex"
        subtitle="按顺序处理模型输出或提示词"
        back={onBack}
        action={<Button size="sm" variant="primary" icon={<Plus size={15} />} onClick={() => onEdit()}>新建</Button>}
      />
      <div className="tavern-fullscreen-scroll">
        {!sorted.length ? (
          <EmptyState
            icon={<RegexIcon size={42} />}
            title="还没有正则规则"
            description="用正则自动清理、替换或格式化对话文本。"
            action={<Button size="lg" icon={<Plus size={18} />} onClick={() => onEdit()}>新建正则</Button>}
          />
        ) : (
          <div className="tavern-stack">
            {sorted.map(script => (
              <SwipeRow
                key={script.id}
                actions={[
                  { label: '复制', icon: <Copy size={18} />, onSelect: () => void duplicate(script) },
                  { label: '删除', icon: <Trash2 size={18} />, danger: true, onSelect: () => setDeleteTarget(script) },
                ]}
              >
                <article className="tavern-list-card">
                  <button type="button" className="tavern-list-card-main" onClick={() => onEdit(script)}>
                    <span className="tavern-avatar-small"><RegexIcon size={20} /></span>
                    <span className="tavern-list-card-copy">
                      <strong>{script.name}</strong>
                      <code className="tavern-code-line">/{script.pattern}/{script.flags}</code>
                      <small>{script.scope === 'output' ? '模型输出' : '提示词'} · 顺序 {script.order} · 替换为 {script.replacement || '（空）'}</small>
                    </span>
                  </button>
                  <div className="tavern-list-card-actions">
                    <Toggle checked={script.enabled} onChange={() => void toggle(script)} label={`${script.name} 启用`} />
                    <IconButton label="编辑正则" onClick={() => onEdit(script)}><Pencil size={18} /></IconButton>
                    <IconButton label="删除正则" tone="danger" onClick={() => setDeleteTarget(script)}><Trash2 size={18} /></IconButton>
                  </div>
                </article>
              </SwipeRow>
            ))}
          </div>
        )}
      </div>
      <ConfirmSheet
        open={Boolean(deleteTarget)}
        title="删除正则规则？"
        message={deleteTarget ? `“${deleteTarget.name}”将被永久删除。` : undefined}
        busy={deleting}
        onConfirm={() => void confirmDelete()}
        onClose={() => { if (!deleting) setDeleteTarget(null) }}
      />
    </div>
  )
}

export function RegexEditorView({
  script,
  onBack,
  onSaved,
}: {
  script?: RegexScript
  onBack(): void
  onSaved(): void
}) {
  const runtime = useMobileRuntime()
  const toast = useToast()
  const [value, setValue] = useState<RegexInput>(() => script ? {
    id: script.id,
    name: script.name,
    pattern: script.pattern,
    flags: script.flags,
    replacement: script.replacement,
    scope: script.scope,
    enabled: script.enabled,
    order: script.order,
  } : {
    name: '',
    pattern: '',
    flags: 'g',
    replacement: '',
    scope: 'output',
    enabled: true,
    order: 0,
  })
  const [initial] = useState(() => JSON.stringify(script ?? {
    name: '', pattern: '', flags: 'g', replacement: '', scope: 'output', enabled: true, order: 0,
  }))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const dirty = JSON.stringify(value) !== initial
  const guard = useUnsavedBack(`regex-editor-${script?.id ?? 'new'}`, dirty, onBack)
  const patch = (next: Partial<RegexInput>) => setValue(current => ({ ...current, ...next }))

  const validate = (): string | null => {
    if (!value.name.trim()) return '请输入规则名称'
    if (!value.pattern) return '请输入正则表达式'
    if (!/^[gimsuy]*$/.test(value.flags ?? '')) return 'flags 只能包含 g i m s u y'
    if (new Set(value.flags ?? '').size !== (value.flags ?? '').length) return 'flags 不能重复'
    try {
      new RegExp(value.pattern, value.flags)
    } catch (reason) {
      return reason instanceof Error ? `正则表达式无效：${reason.message}` : '正则表达式无效'
    }
    return null
  }

  const save = async () => {
    const invalid = validate()
    if (invalid) {
      setError(invalid)
      return
    }
    setSaving(true)
    setError('')
    try {
      await mobileApi.saveRegex({
        ...value,
        id: script?.id,
        name: value.name.trim(),
        flags: value.flags ?? '',
        order: Math.trunc(value.order ?? 0),
      })
      await runtime.refreshLibrary()
      toast.show(script ? '正则已更新' : '正则已创建', 'success')
      onSaved()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }
  return (
    <div className="tavern-fullscreen">
      <PageHeader
        title={script ? '编辑正则' : '新建正则'}
        back={guard.requestBack}
        action={<Button size="sm" variant="primary" busy={saving} onClick={() => void save()}>保存</Button>}
      />
      <div className="tavern-fullscreen-scroll">
        <div className="tavern-form">
          <FormSection title="规则">
            <label className="tavern-field">
              <span className="tavern-field-label">名称 *</span>
              <input className={cx('tavern-input', error && !value.name.trim() && 'is-invalid')} value={value.name} maxLength={200} onChange={event => patch({ name: event.target.value })} />
            </label>
            <label className="tavern-field">
              <span className="tavern-field-label">正则表达式 *</span>
              <input className="tavern-input tavern-mono" value={value.pattern} maxLength={2000} placeholder="例如：\\*\\*(.+?)\\*\\*" onChange={event => patch({ pattern: event.target.value })} />
            </label>
            <div className="tavern-field-grid">
              <label className="tavern-field">
                <span className="tavern-field-label">Flags</span>
                <input className="tavern-input tavern-mono" value={value.flags ?? ''} maxLength={8} placeholder="g" onChange={event => patch({ flags: event.target.value })} />
                <span className="tavern-field-hint">可用 g i m s u y，不重复</span>
              </label>
              <NumberField label="顺序" value={value.order ?? 0} onChange={next => patch({ order: next ?? 0 })} />
            </div>
            <TextAreaField label="替换为" value={value.replacement} onChange={next => patch({ replacement: next })} rows={3} maxLength={4000} placeholder="留空表示删除匹配内容" />
            <div className="tavern-field-grid">
              <SelectField label="作用范围" value={value.scope ?? 'output'} onChange={next => patch({ scope: next as RegexInput['scope'] })}>
                <option value="output">模型输出</option>
                <option value="prompt">提示词</option>
              </SelectField>
            </div>
            <ToggleRow label="启用规则" checked={value.enabled ?? true} onChange={next => patch({ enabled: next })} />
          </FormSection>
          {error ? <p className="tavern-form-error" role="alert">{error}</p> : null}
          <div className="tavern-form-footer">
            <Button variant="secondary" full onClick={guard.requestBack}>取消</Button>
            <Button variant="primary" full busy={saving} onClick={() => void save()}>保存正则</Button>
          </div>
        </div>
      </div>
      <ConfirmSheet
        open={guard.confirmOpen}
        title="放弃未保存的修改？"
        message="返回后，本次正则修改将不会保留。"
        confirmLabel="放弃修改"
        cancelLabel="继续编辑"
        onConfirm={guard.confirmDiscard}
        onClose={guard.cancelDiscard}
      />
    </div>
  )
}

function GroupChatView({
  characters,
  onBack,
}: {
  characters: CharacterCard[]
  onBack(): void
}) {
  const runtime = useMobileRuntime()
  const toast = useToast()
  const [selected, setSelected] = useState<string[]>([])
  const [title, setTitle] = useState('')
  const [creating, setCreating] = useState(false)
  const [error, setError] = useState('')
  const [query, setQuery] = useState('')
  const filtered = characters.filter(card => !query.trim() || card.name.toLowerCase().includes(query.trim().toLowerCase()))

  const create = async () => {
    if (selected.length < 2) {
      setError('请至少选择两个角色')
      return
    }
    setCreating(true)
    setError('')
    try {
      const names = characters.filter(card => selected.includes(card.id)).map(card => card.name)
      const chat = await mobileApi.createChat({
        characterIds: selected,
        title: title.trim() || `${names.slice(0, 3).join('、')}${names.length > 3 ? ' 等' : ''}`,
        initialGreeting: true,
      })
      await runtime.refreshLibrary()
      toast.show('群聊已创建', 'success')
      runtime.launchChat({ chatId: chat.id })
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '创建群聊失败')
    } finally {
      setCreating(false)
    }
  }

  return (
    <div className="tavern-fullscreen">
      <PageHeader
        title="创建群聊"
        subtitle="选择两个或更多角色"
        back={onBack}
        action={<Button size="sm" variant="primary" busy={creating} onClick={() => void create()}>创建</Button>}
      />
      <div className="tavern-fullscreen-scroll">
        <div className="tavern-form">
          <FormSection title="群聊信息">
            <label className="tavern-field">
              <span className="tavern-field-label">群聊名称（可选）</span>
              <input className="tavern-input" value={title} maxLength={200} placeholder="留空将使用角色名自动生成" onChange={event => setTitle(event.target.value)} />
            </label>
          </FormSection>
          <FormSection title={`选择角色（已选 ${selected.length}）`}>
            {!characters.length ? (
              <EmptyState icon={<UsersRound size={38} />} title="还没有角色" description="先创建至少两个角色，再发起群聊。" />
            ) : (
              <>
                <input className="tavern-input" type="search" value={query} placeholder="搜索角色…" onChange={event => setQuery(event.target.value)} />
                <div className="tavern-check-list">
                  {filtered.map(card => {
                    const checked = selected.includes(card.id)
                    const avatar = card.avatarUrl ?? (card.avatarBlobId ? mobileApi.blobUrl(card.avatarBlobId) : undefined)
                    return (
                      <label key={card.id} className="tavern-check-row tavern-check-row--avatar">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => setSelected(prev => checked ? prev.filter(id => id !== card.id) : [...prev, card.id])}
                        />
                        <span className="tavern-check-mark" aria-hidden="true">{checked ? <Check size={14} /> : null}</span>
                        <span className="tavern-avatar-small">{avatar ? <img src={avatar} alt="" loading="lazy" /> : card.name.slice(0, 1)}</span>
                        <span>
                          <strong>{card.name}</strong>
                          <small>{card.tagline || card.creator || '原创角色'}</small>
                        </span>
                      </label>
                    )
                  })}
                </div>
              </>
            )}
          </FormSection>
          {error ? <p className="tavern-form-error" role="alert">{error}</p> : null}
          <div className="tavern-form-footer">
            <Button variant="secondary" full onClick={onBack}>取消</Button>
            <Button variant="primary" full busy={creating} disabled={selected.length < 2} icon={<UsersRound size={17} />} onClick={() => void create()}>
              创建群聊并开始
            </Button>
          </div>
        </div>
      </div>
    </div>
  )
}

function BackupView({
  onBack,
  onOpenPage,
}: {
  onBack(): void
  onOpenPage(page: MorePage): void
}) {
  const runtime = useMobileRuntime()
  const toast = useToast()
  const [exporting, setExporting] = useState(false)
  const [importing, setImporting] = useState(false)
  const [pendingImport, setPendingImport] = useState<{ name: string; backup: MobileBackup } | null>(null)
  const fileRef = useRef<HTMLInputElement>(null)

  const exportBackup = async () => {
    setExporting(true)
    try {
      const backup = await mobileApi.backup()
      const date = new Date().toISOString().slice(0, 10)
      downloadText(`ofm-mobile-backup-${date}.json`, JSON.stringify(backup, null, 2), 'application/json')
      toast.show('备份已导出', 'success')
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '导出失败', 'danger')
    } finally {
      setExporting(false)
    }
  }

  const readImport = async (file: File) => {
    try {
      if (file.size > 32 * 1024 * 1024) throw new Error('备份文件不能超过 32 MB')
      const text = await readFileText(file)
      let parsed: unknown
      try {
        parsed = JSON.parse(text)
      } catch {
        throw new Error('无法解析备份 JSON')
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('备份根节点必须是对象')
      const record = parsed as Record<string, unknown>
      if (record.schemaVersion !== 1) throw new Error('不支持的备份版本')
      for (const key of ['characters', 'personas', 'lorebooks', 'memories', 'presets', 'regexScripts', 'chats']) {
        if (record[key] !== undefined && !Array.isArray(record[key])) throw new Error(`备份字段 ${key} 必须是数组`)
      }
      setPendingImport({ name: file.name, backup: parsed as MobileBackup })
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '读取备份失败', 'danger')
    }
  }

  const confirmImport = async () => {
    if (!pendingImport) return
    setImporting(true)
    try {
      const result = await mobileApi.importBackup(pendingImport.backup)
      await runtime.refreshLibrary()
      toast.show(`导入完成：${result.imported.characters ?? 0} 角色、${result.imported.lorebooks ?? 0} 世界书、${result.imported.chats ?? 0} 会话`, 'success')
      setPendingImport(null)
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '导入失败', 'danger')
    } finally {
      setImporting(false)
    }
  }

  return (
    <div className="tavern-fullscreen">
      <PageHeader title="备份与导入导出" subtitle="角色卡、世界书与完整备份" back={onBack} />
      <div className="tavern-fullscreen-scroll">
        <div className="tavern-stack">
          <section className="tavern-info-card">
            <h2>完整备份</h2>
            <p>导出全部角色、世界书、记忆、人格、预设、正则、会话与头像附件。备份文件包含敏感对话内容，请妥善保管。</p>
            <Button variant="primary" full icon={<Download size={17} />} busy={exporting} onClick={() => void exportBackup()}>
              导出备份 JSON
            </Button>
          </section>
          <section className="tavern-info-card">
            <h2>导入备份</h2>
            <p>从完整备份 JSON 恢复数据。导入会替换当前角色、世界书、记忆、人格、预设、正则与会话集合，请先导出备份。</p>
            <Button variant="secondary" full icon={<FileUp size={17} />} disabled={importing} onClick={() => fileRef.current?.click()}>
              选择备份文件
            </Button>
            <input
              ref={fileRef}
              type="file"
              accept=".json,application/json"
              className="tavern-file-input"
              onChange={event => {
                const file = event.target.files?.[0]
                if (file) void readImport(file)
                event.target.value = ''
              }}
            />
          </section>
          <section className="tavern-info-card">
            <h2>单项导入导出</h2>
            <p>Character Card（JSON / PNG）与世界书 JSON 可在各自页面的“导入 / 导出”中处理。</p>
            <div className="tavern-sheet-actions">
              <Button variant="secondary" full onClick={() => onOpenPage('personas')}>人格与预设</Button>
              <Button variant="secondary" full onClick={() => onOpenPage('regex')}>正则规则</Button>
            </div>
          </section>
        </div>
      </div>
      <ConfirmSheet
        open={Boolean(pendingImport)}
        title="替换当前数据并导入？"
        message={pendingImport ? `将从“${pendingImport.name}”导入，并替换当前库中的对应集合。此操作无法撤销。` : undefined}
        confirmLabel="确认导入"
        danger
        busy={importing}
        onConfirm={() => void confirmImport()}
        onClose={() => { if (!importing) setPendingImport(null) }}
      />
    </div>
  )
}

