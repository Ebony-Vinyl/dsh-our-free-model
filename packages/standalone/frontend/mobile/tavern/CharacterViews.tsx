import {
  ArrowLeft,
  BookOpen,
  Check,
  Copy,
  Download,
  Ellipsis,
  FileImage,
  FileUp,
  ImagePlus,
  Pencil,
  Play,
  Plus,
  Search,
  Star,
  Trash2,
  X,
} from 'lucide-react'
import { useEffect, useMemo, useRef, useState } from 'react'
import { mobileApi } from '../api'
import { useMobileRuntime } from '../state'
import type { CharacterCard, CharacterInput, Lorebook } from '../types'
import {
  ActionSheet,
  Button,
  EmptyState,
  ErrorState,
  IconButton,
  PageHeader,
  Sheet,
  Skeleton,
  cx,
  useToast,
} from '../ui'
import {
  exportCharacterCardJson,
  exportCharacterCardPng,
  parseCharacterCardFile,
} from './character-card'
import {
  ChipInput,
  ConfirmSheet,
  FormSection,
  SwipeRow,
  TextAreaField,
  ToggleRow,
  compressImageFile,
  downloadBytes,
  downloadText,
  fetchImageAsPng,
  formatDate,
  readFileBytes,
  useLongPress,
  useUnsavedBack,
} from './helpers'

const emptyCharacter = (): CharacterInput => ({
  spec: 'ofm_mobile',
  name: '',
  tagline: '',
  description: '',
  personality: '',
  scenario: '',
  firstMessage: '',
  alternateGreetings: [],
  systemPrompt: '',
  postHistoryInstructions: '',
  exampleDialogue: '',
  creatorNotes: '',
  creator: '',
  characterVersion: '',
  tags: [],
  favorite: false,
  extensions: {},
})

function characterInput(card: CharacterCard): CharacterInput {
  const { id: _id, schemaVersion: _schema, createdAt: _created, updatedAt: _updated, avatarUrl: _avatarUrl, ...rest } = card
  return { ...rest }
}

function characterFromInput(input: CharacterInput): CharacterCard {
  const now = new Date().toISOString()
  return {
    schemaVersion: 1,
    id: input.id ?? '',
    spec: input.spec ?? 'ofm_mobile',
    name: input.name,
    tagline: input.tagline ?? '',
    description: input.description ?? '',
    personality: input.personality ?? '',
    scenario: input.scenario ?? '',
    firstMessage: input.firstMessage ?? '',
    alternateGreetings: input.alternateGreetings ?? [],
    systemPrompt: input.systemPrompt ?? '',
    postHistoryInstructions: input.postHistoryInstructions ?? '',
    exampleDialogue: input.exampleDialogue ?? '',
    creatorNotes: input.creatorNotes ?? '',
    creator: input.creator ?? '',
    characterVersion: input.characterVersion ?? '',
    tags: input.tags ?? [],
    avatarBlobId: input.avatarBlobId ?? null,
    favorite: input.favorite ?? false,
    extensions: input.extensions ?? {},
    createdAt: now,
    updatedAt: now,
  }
}

function characterMatches(card: CharacterCard, query: string, tag: string, onlyFavorite: boolean): boolean {
  if (onlyFavorite && !card.favorite) return false
  if (tag && !card.tags.includes(tag)) return false
  if (!query) return true
  const needle = query.toLowerCase()
  return [
    card.name,
    card.tagline,
    card.creator,
    card.description,
    card.tags.join(' '),
  ].some(value => value.toLowerCase().includes(needle))
}

export function CharacterListView({
  characters,
  loading,
  error,
  onRetry,
  onOpen,
  onCreate,
  onImport,
}: {
  characters: CharacterCard[]
  loading: boolean
  error: string
  onRetry(): void
  onOpen(card: CharacterCard): void
  onCreate(): void
  onImport(): void
}) {
  const runtime = useMobileRuntime()
  const toast = useToast()
  const [query, setQuery] = useState('')
  const [tag, setTag] = useState('')
  const [onlyFavorite, setOnlyFavorite] = useState(false)
  const [actionCard, setActionCard] = useState<CharacterCard | null>(null)
  const [deleteCard, setDeleteCard] = useState<CharacterCard | null>(null)
  const [deleting, setDeleting] = useState(false)
  const [duplicating, setDuplicating] = useState(false)
  const tags = useMemo(() => {
    const counts = new Map<string, number>()
    for (const card of characters) {
      for (const item of card.tags) counts.set(item, (counts.get(item) ?? 0) + 1)
    }
    return [...counts.entries()].sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0])).map(([name]) => name)
  }, [characters])
  const filtered = useMemo(
    () => characters.filter(card => characterMatches(card, query.trim(), tag, onlyFavorite)),
    [characters, onlyFavorite, query, tag],
  )

  const toggleFavorite = async (card: CharacterCard) => {
    try {
      await mobileApi.saveCharacter({ ...characterInput(card), id: card.id, favorite: !card.favorite })
      await runtime.refreshLibrary()
      toast.show(card.favorite ? '已取消收藏' : '已加入收藏', 'success')
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '无法更新收藏', 'danger')
    }
  }

  const duplicate = async (card: CharacterCard) => {
    setDuplicating(true)
    try {
      await mobileApi.saveCharacter({
        ...characterInput(card),
        name: `${card.name} 副本`.slice(0, 200),
        favorite: false,
        avatarDataUrl: undefined,
      })
      await runtime.refreshLibrary()
      toast.show('已复制角色', 'success')
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '复制失败', 'danger')
    } finally {
      setDuplicating(false)
    }
  }

  const confirmDelete = async () => {
    if (!deleteCard) return
    setDeleting(true)
    try {
      await mobileApi.removeCharacter(deleteCard.id)
      await runtime.refreshLibrary()
      toast.show('已删除角色', 'success')
      setDeleteCard(null)
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '删除失败', 'danger')
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div className="tavern-section tavern-section--characters" role="tabpanel" aria-label="角色">
      <div className="tavern-toolbar">
        <label className="tavern-search">
          <Search size={17} aria-hidden="true" />
          <span className="tavern-sr-only">搜索角色</span>
          <input
            type="search"
            value={query}
            placeholder="搜索角色、作者或标签…"
            onChange={event => setQuery(event.target.value)}
          />
          {query ? (
            <button type="button" aria-label="清除搜索" onClick={() => setQuery('')}><X size={15} /></button>
          ) : null}
        </label>
        <div className="tavern-toolbar-actions">
          <Button variant="secondary" size="sm" icon={<FileUp size={15} />} onClick={onImport}>导入</Button>
          <Button variant="primary" size="sm" icon={<Plus size={15} />} onClick={onCreate}>新建</Button>
        </div>
      </div>
      <div className="tavern-filter-row" aria-label="角色筛选">
        <button
          type="button"
          className={cx('tavern-filter-chip', onlyFavorite && 'is-active')}
          aria-pressed={onlyFavorite}
          onClick={() => setOnlyFavorite(value => !value)}
        >
          <Star size={14} fill={onlyFavorite ? 'currentColor' : 'none'} aria-hidden="true" />
          仅收藏
        </button>
        {tags.slice(0, 12).map(item => (
          <button
            key={item}
            type="button"
            className={cx('tavern-filter-chip', tag === item && 'is-active')}
            aria-pressed={tag === item}
            onClick={() => setTag(current => current === item ? '' : item)}
          >
            {item}
          </button>
        ))}
        {(tag || onlyFavorite) ? (
          <button type="button" className="tavern-filter-clear" onClick={() => { setTag(''); setOnlyFavorite(false) }}>
            清除筛选
          </button>
        ) : null}
      </div>

      {loading && !characters.length ? (
        <div className="tavern-character-grid" aria-label="正在加载角色">
          {Array.from({ length: 4 }, (_, index) => (
            <div className="tavern-character-card tavern-character-card--skeleton" key={index}>
              <Skeleton height={180} radius={16} />
              <Skeleton width="70%" height={18} />
              <Skeleton width="45%" height={14} />
            </div>
          ))}
        </div>
      ) : error && !characters.length ? (
        <ErrorState message={error} onRetry={onRetry} />
      ) : !characters.length ? (
        <EmptyState
          icon={<BookOpen size={42} />}
          title="还没有角色"
          description="创建一个角色，或从 Character Card 导入已有设定"
          action={<Button size="lg" icon={<Plus size={18} />} onClick={onCreate}>新建角色</Button>}
        />
      ) : !filtered.length ? (
        <EmptyState
          icon={<Search size={38} />}
          title="没有匹配的角色"
          description="试试其他关键词或清除筛选条件"
          action={<Button variant="secondary" onClick={() => { setQuery(''); setTag(''); setOnlyFavorite(false) }}>清除筛选</Button>}
        />
      ) : (
        <div className="tavern-character-grid">
          {filtered.map(card => (
            <CharacterCardItem
              key={card.id}
              card={card}
              onOpen={() => onOpen(card)}
              onFavorite={() => void toggleFavorite(card)}
              onActions={() => setActionCard(card)}
              onDelete={() => setDeleteCard(card)}
            />
          ))}
        </div>
      )}

      <ActionSheet
        open={Boolean(actionCard)}
        onClose={() => setActionCard(null)}
        title={actionCard?.name}
        items={actionCard ? [
          { label: '开始对话', icon: <Play size={19} />, onSelect: () => runtime.launchChat({ characterId: actionCard.id, create: true }) },
          { label: '查看详情', icon: <BookOpen size={19} />, onSelect: () => onOpen(actionCard) },
          { label: actionCard.favorite ? '取消收藏' : '收藏', icon: <Star size={19} />, onSelect: () => void toggleFavorite(actionCard) },
          { label: '复制角色', icon: <Copy size={19} />, disabled: duplicating, onSelect: () => void duplicate(actionCard) },
          { label: '导出 JSON', icon: <Download size={19} />, onSelect: () => downloadText(`${safeFilename(actionCard.name)}.json`, exportCharacterCardJson(actionCard), 'application/json') },
          { label: '删除角色', icon: <Trash2 size={19} />, danger: true, onSelect: () => setDeleteCard(actionCard) },
        ] : []}
      />
      <ConfirmSheet
        open={Boolean(deleteCard)}
        title="删除角色？"
        message={deleteCard ? `“${deleteCard.name}”将从角色库中永久移除，已有会话不会自动删除。` : undefined}
        confirmLabel="删除"
        busy={deleting}
        onConfirm={() => void confirmDelete()}
        onClose={() => { if (!deleting) setDeleteCard(null) }}
      />
    </div>
  )
}

function CharacterCardItem({
  card,
  onOpen,
  onFavorite,
  onActions,
  onDelete,
}: {
  card: CharacterCard
  onOpen(): void
  onFavorite(): void
  onActions(): void
  onDelete(): void
}) {
  const longPress = useLongPress(onActions)
  const cover = card.avatarUrl ?? (card.avatarBlobId ? mobileApi.blobUrl(card.avatarBlobId) : undefined)
  return (
    <SwipeRow
      actions={[
        { label: card.favorite ? '取消收藏' : '收藏', icon: <Star size={18} />, onSelect: onFavorite },
        { label: '删除', icon: <Trash2 size={18} />, danger: true, onSelect: onDelete },
      ]}
    >
      <article className="tavern-character-card">
        <div className="tavern-character-cover-wrap">
          <button
            type="button"
            className="tavern-character-cover"
            onClick={() => { if (!longPress.consumeLongPress()) onOpen() }}
            {...longPress.handlers}
            aria-label={`打开角色 ${card.name}`}
          >
            {cover ? (
              <img src={cover} alt="" loading="lazy" decoding="async" />
            ) : (
              <span className="tavern-character-placeholder" aria-hidden="true">
                {card.name.trim().slice(0, 1).toUpperCase() || '角'}
              </span>
            )}
          </button>
          <IconButton
            label={card.favorite ? '取消收藏' : '收藏'}
            tone="glass"
            className={cx('tavern-cover-favorite', card.favorite && 'is-active')}
            onClick={event => { event.stopPropagation(); onFavorite() }}
          >
            <Star size={17} fill={card.favorite ? 'currentColor' : 'none'} />
          </IconButton>
        </div>
        <button
          type="button"
          className="tavern-character-meta"
          onClick={() => { if (!longPress.consumeLongPress()) onOpen() }}
          {...longPress.handlers}
        >
          <strong>{card.name}</strong>
          <span>{card.creator || (card.tags.length ? card.tags.slice(0, 2).join(' · ') : '原创角色')}</span>
        </button>
      </article>
    </SwipeRow>
  )
}

function safeFilename(name: string): string {
  return name.replace(/[\\/:*?"<>|]+/g, '_').trim().slice(0, 60) || 'character'
}

export function CharacterDetailView({
  card,
  lorebooks,
  onBack,
  onEdit,
  onDeleted,
}: {
  card: CharacterCard
  lorebooks: Lorebook[]
  onBack(): void
  onEdit(): void
  onDeleted(): void
}) {
  const runtime = useMobileRuntime()
  const toast = useToast()
  const [menuOpen, setMenuOpen] = useState(false)
  const [deleteOpen, setDeleteOpen] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [exporting, setExporting] = useState(false)
  const [linkedOpen, setLinkedOpen] = useState(false)
  const cover = card.avatarUrl ?? (card.avatarBlobId ? mobileApi.blobUrl(card.avatarBlobId) : undefined)
  const linkedIds = useMemo(() => {
    const raw = card.extensions?.lorebookIds
    return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : []
  }, [card.extensions])
  const linked = lorebooks.filter(book => linkedIds.includes(book.id))

  const exportJson = () => {
    downloadText(`${safeFilename(card.name)}.json`, exportCharacterCardJson(card), 'application/json')
    toast.show('已导出 JSON 角色卡', 'success')
  }

  const exportPng = async () => {
    setExporting(true)
    try {
      const avatarUrl = cover ?? (card.avatarBlobId ? mobileApi.blobUrl(card.avatarBlobId) : null)
      const png = avatarUrl ? await fetchImageAsPng(avatarUrl) : null
      const bytes = exportCharacterCardPng(card, png)
      downloadBytes(`${safeFilename(card.name)}.png`, bytes, 'image/png')
      toast.show('已导出 PNG 角色卡', 'success')
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '导出失败', 'danger')
    } finally {
      setExporting(false)
    }
  }

  const duplicate = async () => {
    try {
      await mobileApi.saveCharacter({
        ...characterInput(card),
        name: `${card.name} 副本`.slice(0, 200),
        favorite: false,
        avatarDataUrl: undefined,
      })
      await runtime.refreshLibrary()
      toast.show('已复制角色', 'success')
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '复制失败', 'danger')
    }
  }

  const confirmDelete = async () => {
    setDeleting(true)
    try {
      await mobileApi.removeCharacter(card.id)
      await runtime.refreshLibrary()
      toast.show('已删除角色', 'success')
      setDeleteOpen(false)
      onDeleted()
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '删除失败', 'danger')
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div className="tavern-fullscreen">
      <div className="tavern-detail-cover">
        {cover ? <img src={cover} alt={`${card.name} 封面`} decoding="async" /> : <span aria-hidden="true">{card.name.slice(0, 1)}</span>}
        <div className="tavern-detail-topbar">
          <IconButton label="返回角色列表" tone="glass" onClick={onBack}><ArrowLeft size={21} /></IconButton>
          <div className="tavern-detail-top-actions">
            <IconButton label="编辑角色" tone="glass" onClick={onEdit}><Pencil size={19} /></IconButton>
            <IconButton label="更多操作" tone="glass" onClick={() => setMenuOpen(true)}><Ellipsis size={20} /></IconButton>
          </div>
        </div>
      </div>
      <div className="tavern-detail-scroll">
        <div className="tavern-detail-sheet">
          <header className="tavern-detail-heading">
            <div>
              <h1>{card.name}</h1>
              <p>{card.creator ? `作者：${card.creator}` : '原创角色'}{card.characterVersion ? ` · v${card.characterVersion}` : ''}</p>
            </div>
            <IconButton
              label={card.favorite ? '取消收藏' : '收藏'}
              className={cx('tavern-detail-favorite', card.favorite && 'is-active')}
              onClick={async () => {
                try {
                  await mobileApi.saveCharacter({ ...characterInput(card), id: card.id, favorite: !card.favorite })
                  await runtime.refreshLibrary()
                } catch (reason) {
                  toast.show(reason instanceof Error ? reason.message : '无法更新收藏', 'danger')
                }
              }}
            >
              <Star size={20} fill={card.favorite ? 'currentColor' : 'none'} />
            </IconButton>
          </header>
          {card.tagline ? <p className="tavern-detail-tagline">{card.tagline}</p> : null}
          {card.tags.length ? (
            <div className="tavern-tag-list">
              {card.tags.map(item => <span key={item} className="tavern-chip">{item}</span>)}
            </div>
          ) : null}

          <section className="tavern-detail-section">
            <h2>开场白</h2>
            <p className="tavern-prose">{card.firstMessage || '这个角色还没有设置开场白。'}</p>
          </section>
          {card.description ? (
            <section className="tavern-detail-section">
              <h2>角色设定</h2>
              <p className="tavern-prose">{card.description}</p>
            </section>
          ) : null}
          {card.personality ? (
            <section className="tavern-detail-section">
              <h2>性格</h2>
              <p className="tavern-prose">{card.personality}</p>
            </section>
          ) : null}
          {card.scenario ? (
            <section className="tavern-detail-section">
              <h2>场景</h2>
              <p className="tavern-prose">{card.scenario}</p>
            </section>
          ) : null}
          <section className="tavern-detail-section">
            <div className="tavern-section-title-row">
              <h2>绑定世界书</h2>
              <button type="button" className="tavern-text-button" onClick={() => setLinkedOpen(true)}>
                管理
              </button>
            </div>
            {linked.length ? (
              <div className="tavern-tag-list">
                {linked.map(book => (
                  <span key={book.id} className="tavern-chip tavern-chip--accent">
                    <BookOpen size={13} aria-hidden="true" /> {book.name}
                  </span>
                ))}
              </div>
            ) : (
              <p className="tavern-muted">尚未绑定世界书，可在管理中选择。</p>
            )}
          </section>
          <div className="tavern-detail-bottom-space" />
        </div>
      </div>
      <div className="tavern-detail-footer">
        <Button
          variant="primary"
          size="lg"
          full
          icon={<Play size={18} />}
          onClick={() => runtime.launchChat({ characterId: card.id, create: true })}
        >
          开始对话
        </Button>
        <Button variant="secondary" size="lg" icon={<Pencil size={18} />} onClick={onEdit}>编辑</Button>
      </div>

      <ActionSheet
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        title={card.name}
        items={[
          { label: '编辑角色', icon: <Pencil size={19} />, onSelect: onEdit },
          { label: '复制角色', icon: <Copy size={19} />, onSelect: () => void duplicate() },
          { label: '导出 JSON 角色卡', icon: <Download size={19} />, onSelect: exportJson },
          { label: '导出 PNG 角色卡', icon: <FileImage size={19} />, disabled: exporting, onSelect: () => void exportPng() },
          { label: '删除角色', icon: <Trash2 size={19} />, danger: true, onSelect: () => setDeleteOpen(true) },
        ]}
      />
      <ConfirmSheet
        open={deleteOpen}
        title="删除角色？"
        message={`“${card.name}”将从角色库中永久移除，已有会话不会自动删除。`}
        busy={deleting}
        onConfirm={() => void confirmDelete()}
        onClose={() => { if (!deleting) setDeleteOpen(false) }}
      />
      <LinkedLorebookSheet
        open={linkedOpen}
        onClose={() => setLinkedOpen(false)}
        card={card}
        lorebooks={lorebooks}
        initial={linkedIds}
      />
    </div>
  )
}

function LinkedLorebookSheet({
  open,
  onClose,
  card,
  lorebooks,
  initial,
}: {
  open: boolean
  onClose(): void
  card: CharacterCard
  lorebooks: Lorebook[]
  initial: string[]
}) {
  const runtime = useMobileRuntime()
  const toast = useToast()
  const [selected, setSelected] = useState<string[]>(initial)
  const [saving, setSaving] = useState(false)
  useEffect(() => { if (open) setSelected(initial) }, [initial, open])
  const save = async () => {
    setSaving(true)
    try {
      const extensions = { ...(card.extensions ?? {}), lorebookIds: selected }
      await mobileApi.saveCharacter({ ...characterInput(card), id: card.id, extensions })
      await runtime.refreshLibrary()
      toast.show('世界书绑定已更新', 'success')
      onClose()
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '保存失败', 'danger')
    } finally {
      setSaving(false)
    }
  }
  return (
    <Sheet
      open={open}
      onClose={onClose}
      title="绑定世界书"
      subtitle="选择在角色对话中生效的世界书"
      size="medium"
      footer={(
        <div className="tavern-sheet-actions">
          <Button variant="secondary" full onClick={onClose} disabled={saving}>取消</Button>
          <Button variant="primary" full busy={saving} icon={<Check size={16} />} onClick={() => void save()}>保存绑定</Button>
        </div>
      )}
    >
      {lorebooks.length ? (
        <div className="tavern-check-list">
          {lorebooks.map(book => {
            const checked = selected.includes(book.id)
            return (
              <label key={book.id} className="tavern-check-row">
                <input
                  type="checkbox"
                  checked={checked}
                  onChange={() => setSelected(prev => checked ? prev.filter(id => id !== book.id) : [...prev, book.id])}
                />
                <span className="tavern-check-mark" aria-hidden="true">{checked ? <Check size={14} /> : null}</span>
                <span>
                  <strong>{book.name}</strong>
                  <small>{book.entries.length} 个条目</small>
                </span>
              </label>
            )
          })}
        </div>
      ) : (
        <p className="tavern-muted">暂无世界书，请先在世界书分段中创建。</p>
      )}
    </Sheet>
  )
}

export function CharacterEditorView({
  card,
  lorebooks,
  onBack,
  onSaved,
}: {
  card?: CharacterCard
  lorebooks: Lorebook[]
  onBack(): void
  onSaved(card: CharacterCard): void
}) {
  const runtime = useMobileRuntime()
  const toast = useToast()
  const [value, setValue] = useState<CharacterInput>(() => card ? characterInput(card) : emptyCharacter())
  const [initial] = useState(() => JSON.stringify(card ? characterInput(card) : emptyCharacter()))
  const [avatarDataUrl, setAvatarDataUrl] = useState<string | null>(null)
  const [avatarPreview, setAvatarPreview] = useState<string | undefined>(() => card?.avatarUrl ?? (card?.avatarBlobId ? mobileApi.blobUrl(card.avatarBlobId) : undefined))
  const [avatarCleared, setAvatarCleared] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [advancedOpen, setAdvancedOpen] = useState(Boolean(card?.systemPrompt || card?.postHistoryInstructions || card?.exampleDialogue || card?.creatorNotes))
  const [greetingText, setGreetingText] = useState('')
  const fileRef = useRef<HTMLInputElement>(null)
  const linkedIds = Array.isArray(value.extensions?.lorebookIds)
    ? (value.extensions.lorebookIds as unknown[]).filter((item): item is string => typeof item === 'string')
    : []
  const dirty = avatarDataUrl !== null || avatarCleared || JSON.stringify(value) !== initial
  const guard = useUnsavedBack('character-editor', dirty, onBack)

  const patch = (next: Partial<CharacterInput>) => setValue(current => ({ ...current, ...next }))

  const pickAvatar = async (file: File) => {
    try {
      const dataUrl = await compressImageFile(file, 720, 960)
      setAvatarDataUrl(dataUrl)
      setAvatarPreview(dataUrl)
      setAvatarCleared(false)
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '无法处理图片', 'danger')
    }
  }

  const save = async () => {
    const name = value.name.trim()
    if (!name) {
      setError('请输入角色名称')
      return
    }
    setSaving(true)
    setError('')
    try {
      const payload: CharacterInput = {
        ...value,
        id: card?.id,
        name,
        ...(avatarDataUrl !== null ? { avatarDataUrl } : avatarCleared ? { avatarDataUrl: null } : {}),
      }
      const result = await mobileApi.saveCharacter(payload)
      await runtime.refreshLibrary()
      toast.show(card ? '角色已更新' : '角色已创建', 'success')
      onSaved(result.item ?? result.value ?? characterFromInput({ ...payload, id: card?.id ?? '' }))
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="tavern-fullscreen">
      <PageHeader
        title={card ? '编辑角色' : '新建角色'}
        back={guard.requestBack}
        action={<Button size="sm" variant="primary" busy={saving} onClick={() => void save()}>保存</Button>}
      />
      <div className="tavern-fullscreen-scroll">
        <div className="tavern-form">
          <FormSection title="头像与基本信息">
            <div className="tavern-avatar-editor">
              <button
                type="button"
                className="tavern-avatar-preview"
                onClick={() => fileRef.current?.click()}
                aria-label="选择角色头像"
              >
                {avatarPreview ? <img src={avatarPreview} alt="角色头像预览" /> : <ImagePlus size={28} />}
              </button>
              <div className="tavern-avatar-actions">
                <Button variant="secondary" size="sm" icon={<ImagePlus size={15} />} onClick={() => fileRef.current?.click()}>选择图片</Button>
                {avatarPreview ? (
                  <Button variant="ghost" size="sm" onClick={() => { setAvatarDataUrl(null); setAvatarPreview(undefined); setAvatarCleared(true) }}>
                    移除头像
                  </Button>
                ) : null}
                <span className="tavern-field-hint">自动压缩至 3:4 封面尺寸</span>
              </div>
              <input
                ref={fileRef}
                type="file"
                accept="image/*"
                className="tavern-file-input"
                onChange={event => {
                  const file = event.target.files?.[0]
                  if (file) void pickAvatar(file)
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
                placeholder="角色名称"
                onChange={event => patch({ name: event.target.value })}
              />
              {error && !value.name.trim() ? <span className="tavern-field-error">{error}</span> : null}
            </label>
            <label className="tavern-field">
              <span className="tavern-field-label">一句话简介</span>
              <input
                className="tavern-input"
                value={value.tagline ?? ''}
                maxLength={500}
                placeholder="用一句话概括这个角色"
                onChange={event => patch({ tagline: event.target.value })}
              />
            </label>
            <ChipInput label="标签" value={value.tags ?? []} onChange={next => patch({ tags: next })} hint="输入后按回车或逗号添加" />
            <ToggleRow label="收藏角色" checked={value.favorite ?? false} onChange={next => patch({ favorite: next })} />
          </FormSection>

          <FormSection title="角色设定" description="这些内容会作为角色设定进入对话上下文。">
            <TextAreaField label="描述" value={value.description ?? ''} onChange={next => patch({ description: next })} rows={5} maxLength={32000} placeholder="外貌、背景与核心设定…" />
            <TextAreaField label="性格" value={value.personality ?? ''} onChange={next => patch({ personality: next })} rows={3} maxLength={16000} placeholder="说话方式、性格特点…" />
            <TextAreaField label="场景" value={value.scenario ?? ''} onChange={next => patch({ scenario: next })} rows={3} maxLength={16000} placeholder="当前故事发生的环境…" />
          </FormSection>

          <FormSection title="对话内容">
            <TextAreaField label="开场白" value={value.firstMessage ?? ''} onChange={next => patch({ firstMessage: next })} rows={5} maxLength={32000} placeholder="角色说的第一句话…" />
            <div className="tavern-field">
              <span className="tavern-field-label">备用开场白</span>
              {(value.alternateGreetings ?? []).map((greeting, index) => (
                <div key={index} className="tavern-greeting-row">
                  <textarea
                    className="tavern-textarea"
                    rows={3}
                    maxLength={32000}
                    value={greeting}
                    aria-label={`备用开场白 ${index + 1}`}
                    onChange={event => {
                      const next = [...(value.alternateGreetings ?? [])]
                      next[index] = event.target.value
                      patch({ alternateGreetings: next })
                    }}
                  />
                  <IconButton
                    label={`删除备用开场白 ${index + 1}`}
                    tone="danger"
                    onClick={() => patch({ alternateGreetings: (value.alternateGreetings ?? []).filter((_, itemIndex) => itemIndex !== index) })}
                  >
                    <Trash2 size={17} />
                  </IconButton>
                </div>
              ))}
              <div className="tavern-inline-add">
                <input
                  className="tavern-input"
                  value={greetingText}
                  maxLength={32000}
                  placeholder="添加一段备用开场白…"
                  onChange={event => setGreetingText(event.target.value)}
                />
                <Button
                  variant="secondary"
                  size="sm"
                  icon={<Plus size={15} />}
                  disabled={!greetingText.trim() || (value.alternateGreetings?.length ?? 0) >= 32}
                  onClick={() => {
                    patch({ alternateGreetings: [...(value.alternateGreetings ?? []), greetingText.trim()] })
                    setGreetingText('')
                  }}
                >
                  添加
                </Button>
              </div>
            </div>
          </FormSection>

          <FormSection title="绑定世界书">
            {lorebooks.length ? (
              <div className="tavern-check-list">
                {lorebooks.map(book => {
                  const checked = linkedIds.includes(book.id)
                  return (
                    <label key={book.id} className="tavern-check-row">
                      <input
                        type="checkbox"
                        checked={checked}
                        onChange={() => {
                          const next = checked ? linkedIds.filter(id => id !== book.id) : [...linkedIds, book.id]
                          patch({ extensions: { ...(value.extensions ?? {}), lorebookIds: next } })
                        }}
                      />
                      <span className="tavern-check-mark" aria-hidden="true">{checked ? <Check size={14} /> : null}</span>
                      <span>
                        <strong>{book.name}</strong>
                        <small>{book.entries.length} 个条目</small>
                      </span>
                    </label>
                  )
                })}
              </div>
            ) : (
              <p className="tavern-muted">暂无世界书。可先保存角色，再在世界书页面创建并绑定。</p>
            )}
          </FormSection>

          <FormSection title="作者与高级设定">
            <div className="tavern-field-grid">
              <label className="tavern-field">
                <span className="tavern-field-label">作者</span>
                <input className="tavern-input" value={value.creator ?? ''} maxLength={200} onChange={event => patch({ creator: event.target.value })} />
              </label>
              <label className="tavern-field">
                <span className="tavern-field-label">版本</span>
                <input className="tavern-input" value={value.characterVersion ?? ''} maxLength={100} onChange={event => patch({ characterVersion: event.target.value })} />
              </label>
            </div>
            <Button variant="ghost" size="sm" onClick={() => setAdvancedOpen(value => !value)}>
              {advancedOpen ? '收起高级字段' : '展开高级字段（System Prompt / 示例对话 / 作者备注）'}
            </Button>
            {advancedOpen ? (
              <>
                <TextAreaField label="System Prompt" value={value.systemPrompt ?? ''} onChange={next => patch({ systemPrompt: next })} rows={4} maxLength={32000} />
                <TextAreaField label="历史后指令" value={value.postHistoryInstructions ?? ''} onChange={next => patch({ postHistoryInstructions: next })} rows={3} maxLength={16000} />
                <TextAreaField label="示例对话" value={value.exampleDialogue ?? ''} onChange={next => patch({ exampleDialogue: next })} rows={5} maxLength={32000} placeholder="<START>&#10;{{user}}: …&#10;{{char}}: …" />
                <TextAreaField label="作者备注" value={value.creatorNotes ?? ''} onChange={next => patch({ creatorNotes: next })} rows={3} maxLength={16000} />
              </>
            ) : null}
          </FormSection>
          {error && value.name.trim() ? <p className="tavern-form-error" role="alert">{error}</p> : null}
          <div className="tavern-form-footer">
            <Button variant="secondary" full onClick={guard.requestBack}>取消</Button>
            <Button variant="primary" full busy={saving} onClick={() => void save()}>保存角色</Button>
          </div>
        </div>
      </div>
      <ConfirmSheet
        open={guard.confirmOpen}
        title="放弃未保存的修改？"
        message="返回后，本次修改将不会保留。"
        confirmLabel="放弃修改"
        cancelLabel="继续编辑"
        onConfirm={guard.confirmDiscard}
        onClose={guard.cancelDiscard}
      />
    </div>
  )
}

export async function importCharacterFiles(
  files: File[],
  existing: CharacterCard[],
): Promise<{ added: number; skipped: number; errors: string[] }> {
  const existingNames = new Set(existing.map(card => `${card.name}\u0000${card.creator ?? ''}`))
  let added = 0
  let skipped = 0
  const errors: string[] = []
  for (const file of files) {
    try {
      const bytes = await readFileBytes(file)
      const input = await parseCharacterCardFile(bytes)
      const key = `${input.name.trim()}\u0000${(input.creator ?? '').trim()}`
      if (existingNames.has(key)) {
        skipped++
        continue
      }
      await mobileApi.saveCharacter({ ...input, favorite: false })
      existingNames.add(key)
      added++
    } catch (reason) {
      errors.push(`${file.name}：${reason instanceof Error ? reason.message : '无法读取'}`)
    }
  }
  return { added, skipped, errors }
}
