import {
  BookOpen,
  Check,
  Copy,
  Download,
  Ellipsis,
  FileUp,
  Pencil,
  Plus,
  Search,
  Trash2,
  X,
} from 'lucide-react'
import { useMemo, useRef, useState } from 'react'
import { mobileApi } from '../api'
import { useMobileRuntime } from '../state'
import type {
  CharacterCard,
  Lorebook,
  LorebookInput,
  LoreEntry,
  SelectiveLogic,
} from '../types'
import {
  ActionSheet,
  Badge,
  Button,
  EmptyState,
  ErrorState,
  IconButton,
  PageHeader,
  Skeleton,
  Toggle,
  cx,
  useToast,
} from '../ui'
import {
  ChipInput,
  ConfirmSheet,
  Field,
  FormSection,
  NumberField,
  SelectField,
  SwipeRow,
  TextAreaField,
  ToggleRow,
  downloadText,
  estimateTokens,
  formatDate,
  formatDateTime,
  newLocalId,
  readFileText,
  useLongPress,
  useUnsavedBack,
} from './helpers'

const SELECTIVE_OPTIONS: { value: SelectiveLogic; label: string }[] = [
  { value: 'and_any', label: '次要关键词任一命中' },
  { value: 'and_all', label: '次要关键词全部命中' },
  { value: 'not_all', label: '次要关键词未全部命中' },
  { value: 'not_any', label: '次要关键词均未命中' },
]

const POSITION_OPTIONS: { value: LoreEntry['position']; label: string }[] = [
  { value: 'before_char', label: '角色设定之前' },
  { value: 'after_char', label: '角色设定之后' },
  { value: 'before_history', label: '历史消息之前' },
  { value: 'after_history', label: '历史消息之后' },
]

const emptyEntry = (order = 0): LoreEntry => ({
  id: newLocalId('lore'),
  keys: [],
  secondaryKeys: [],
  selectiveLogic: 'and_any',
  content: '',
  enabled: true,
  constant: false,
  caseSensitive: false,
  order,
  position: 'after_char',
  depth: 4,
  probability: 100,
  scanDepth: null,
  group: '',
  comment: '',
})

function safeFilename(name: string): string {
  return name.replace(/[\\/:*?"<>|]+/g, '_').trim().slice(0, 60) || 'lorebook'
}

function validateLorebookExport(book: Lorebook | LorebookInput): Record<string, unknown> {
  const entries = (book.entries ?? []).map((entry, index) => ({
    id: entry.id ?? newLocalId('lore'),
    keys: entry.keys ?? [],
    secondaryKeys: entry.secondaryKeys ?? [],
    selectiveLogic: entry.selectiveLogic ?? 'and_any',
    content: entry.content ?? '',
    enabled: entry.enabled ?? true,
    constant: entry.constant ?? false,
    caseSensitive: entry.caseSensitive ?? false,
    order: Number.isFinite(entry.order) ? entry.order : index,
    position: entry.position ?? 'after_char',
    depth: entry.depth ?? 4,
    probability: entry.probability ?? 100,
    scanDepth: entry.scanDepth ?? null,
    group: entry.group ?? '',
    comment: entry.comment ?? '',
  }))
  return {
    schemaVersion: 1,
    spec: 'ofm_lorebook',
    name: book.name,
    description: book.description ?? '',
    entries,
  }
}

function exportLorebookJson(book: Lorebook | LorebookInput): string {
  return JSON.stringify(validateLorebookExport(book), null, 2)
}

function text(value: unknown, field: string, max: number, required = false): string {
  if (value === undefined || value === null) {
    if (required) throw new Error(`世界书缺少字段：${field}`)
    return ''
  }
  if (typeof value !== 'string') throw new Error(`世界书字段 ${field} 必须是文本`)
  if (value.length > max) throw new Error(`世界书字段 ${field} 超出长度限制`)
  return value
}

function stringArray(value: unknown, field: string, maxItems: number, maxLength: number): string[] {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) throw new Error(`世界书字段 ${field} 必须是数组`)
  if (value.length > maxItems) throw new Error(`世界书字段 ${field} 条目过多`)
  return value.map((item, index) => {
    if (typeof item !== 'string') throw new Error(`世界书字段 ${field}[${index}] 必须是文本`)
    if (item.length > maxLength) throw new Error(`世界书字段 ${field}[${index}] 超出长度限制`)
    return item
  })
}

function clampNumber(value: unknown, min: number, max: number, fallback: number, integer = true): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback
  const clamped = Math.max(min, Math.min(max, value))
  return integer ? Math.trunc(clamped) : clamped
}

function parseLorebookJson(raw: string): LorebookInput {
  if (raw.length > 4 * 1024 * 1024) throw new Error('世界书 JSON 过大')
  let parsed: unknown
  try {
    parsed = JSON.parse(raw)
  } catch {
    throw new Error('无法解析世界书 JSON')
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('世界书根节点必须是对象')
  const source = parsed as Record<string, unknown>
  const name = text(source.name, 'name', 200, true).trim()
  if (!name) throw new Error('世界书名称不能为空')
  const rawEntries = source.entries
  if (rawEntries !== undefined && !Array.isArray(rawEntries)) throw new Error('世界书 entries 必须是数组')
  const entries = (rawEntries as unknown[] | undefined ?? []).slice(0, 2000).map((item, index) => {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new Error(`第 ${index + 1} 个条目必须是对象`)
    const entry = item as Record<string, unknown>
    const id = typeof entry.id === 'string' && /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/.test(entry.id)
      ? entry.id
      : newLocalId('lore')
    const position = POSITION_OPTIONS.some(option => option.value === entry.position)
      ? entry.position as LoreEntry['position']
      : 'after_char'
    const selectiveLogic = SELECTIVE_OPTIONS.some(option => option.value === entry.selectiveLogic)
      ? entry.selectiveLogic as SelectiveLogic
      : 'and_any'
    const rawDepth = entry.scanDepth
    const scanDepth = rawDepth === null || rawDepth === undefined || rawDepth === ''
      ? null
      : clampNumber(Number(rawDepth), 1, 100, 4)
    return {
      id,
      keys: stringArray(entry.keys, 'keys', 64, 200).map(value => value.trim()).filter(Boolean),
      secondaryKeys: stringArray(entry.secondaryKeys, 'secondaryKeys', 64, 200).map(value => value.trim()).filter(Boolean),
      selectiveLogic,
      content: text(entry.content, 'content', 32000),
      enabled: entry.enabled !== false,
      constant: entry.constant === true,
      caseSensitive: entry.caseSensitive === true,
      order: clampNumber(entry.order, -10000, 10000, index),
      position,
      depth: clampNumber(entry.depth, 0, 1000, 4),
      probability: clampNumber(entry.probability, 0, 100, 100, false),
      scanDepth,
      group: text(entry.group, 'group', 120),
      comment: text(entry.comment, 'comment', 1000),
    } satisfies LoreEntry
  })
  return {
    name,
    description: text(source.description, 'description', 4000),
    entries,
  }
}

function tokenCount(book: Lorebook): number {
  return book.entries.reduce((sum, entry) => sum + estimateTokens(entry.content), 0)
}

function entrySearch(entry: LoreEntry, query: string): boolean {
  if (!query) return true
  const needle = query.toLowerCase()
  return [
    entry.keys.join(' '),
    entry.secondaryKeys.join(' '),
    entry.content,
    entry.comment,
    entry.group,
  ].some(value => value.toLowerCase().includes(needle))
}

export function LorebookListView({
  lorebooks,
  characters,
  loading,
  error,
  onRetry,
  onOpen,
  onCreate,
  onImport,
}: {
  lorebooks: Lorebook[]
  characters: CharacterCard[]
  loading: boolean
  error: string
  onRetry(): void
  onOpen(book: Lorebook): void
  onCreate(): void
  onImport(): void
}) {
  const runtime = useMobileRuntime()
  const toast = useToast()
  const [query, setQuery] = useState('')
  const [onlyEnabled, setOnlyEnabled] = useState(false)
  const [actionBook, setActionBook] = useState<Lorebook | null>(null)
  const [deleteBook, setDeleteBook] = useState<Lorebook | null>(null)
  const [deleting, setDeleting] = useState(false)

  const bindingCount = (bookId: string) => characters.filter(card => {
    const ids = card.extensions?.lorebookIds
    return Array.isArray(ids) && ids.includes(bookId)
  }).length

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase()
    return lorebooks
      .filter(book => !needle || [book.name, book.description, ...book.entries.map(entry => `${entry.keys.join(' ')} ${entry.content}`)]
        .some(value => value.toLowerCase().includes(needle)))
      .filter(book => !onlyEnabled || book.entries.some(entry => entry.enabled))
      .sort((left, right) => Date.parse(right.updatedAt) - Date.parse(left.updatedAt))
  }, [lorebooks, onlyEnabled, query])

  const toggleEnabled = async (book: Lorebook) => {
    const hasEnabled = book.entries.some(entry => entry.enabled)
    try {
      await mobileApi.saveLorebook({
        id: book.id,
        name: book.name,
        description: book.description,
        entries: book.entries.map(entry => ({ ...entry, enabled: !hasEnabled })),
      })
      await runtime.refreshLibrary()
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '无法更新世界书', 'danger')
    }
  }

  const duplicate = async (book: Lorebook) => {
    try {
      await mobileApi.saveLorebook({
        name: `${book.name} 副本`.slice(0, 200),
        description: book.description,
        entries: book.entries.map(entry => ({ ...entry, id: newLocalId('lore') })),
      })
      await runtime.refreshLibrary()
      toast.show('已复制世界书', 'success')
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '复制失败', 'danger')
    }
  }

  const confirmDelete = async () => {
    if (!deleteBook) return
    setDeleting(true)
    try {
      await mobileApi.removeLorebook(deleteBook.id)
      await runtime.refreshLibrary()
      toast.show('已删除世界书', 'success')
      setDeleteBook(null)
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '删除失败', 'danger')
    } finally {
      setDeleting(false)
    }
  }

  return (
    <div className="tavern-section" role="tabpanel" aria-label="世界书">
      <div className="tavern-toolbar">
        <label className="tavern-search">
          <Search size={17} aria-hidden="true" />
          <span className="tavern-sr-only">搜索世界书</span>
          <input
            type="search"
            value={query}
            placeholder="搜索世界书或条目…"
            onChange={event => setQuery(event.target.value)}
          />
          {query ? <button type="button" aria-label="清除搜索" onClick={() => setQuery('')}><X size={15} /></button> : null}
        </label>
        <div className="tavern-toolbar-actions">
          <Button variant="secondary" size="sm" icon={<FileUp size={15} />} onClick={onImport}>导入</Button>
          <Button variant="primary" size="sm" icon={<Plus size={15} />} onClick={onCreate}>新建</Button>
        </div>
      </div>
      <div className="tavern-filter-row">
        <button
          type="button"
          className={cx('tavern-filter-chip', onlyEnabled && 'is-active')}
          aria-pressed={onlyEnabled}
          onClick={() => setOnlyEnabled(value => !value)}
        >
          仅已启用
        </button>
      </div>

      {loading && !lorebooks.length ? (
        <div className="tavern-stack">
          {Array.from({ length: 3 }, (_, index) => (
            <div key={index} className="tavern-lorebook-card">
              <Skeleton width={44} height={44} radius={12} />
              <div className="tavern-lorebook-card-copy">
                <Skeleton width="55%" height={18} />
                <Skeleton width="75%" height={14} />
              </div>
            </div>
          ))}
        </div>
      ) : error && !lorebooks.length ? (
        <ErrorState message={error} onRetry={onRetry} />
      ) : !lorebooks.length ? (
        <EmptyState
          icon={<BookOpen size={42} />}
          title="还没有世界书"
          description="把角色与世界观设定整理成可复用的条目"
          action={<Button size="lg" icon={<Plus size={18} />} onClick={onCreate}>新建世界书</Button>}
        />
      ) : !filtered.length ? (
        <EmptyState
          icon={<Search size={38} />}
          title="没有匹配的世界书"
          description="换个关键词或清除筛选"
          action={<Button variant="secondary" onClick={() => { setQuery(''); setOnlyEnabled(false) }}>清除筛选</Button>}
        />
      ) : (
        <div className="tavern-stack">
          {filtered.map(book => {
            const enabled = book.entries.some(entry => entry.enabled)
            const bound = bindingCount(book.id)
            return (
              <LorebookRow
                key={book.id}
                book={book}
                enabled={enabled}
                bound={bound}
                onOpen={() => onOpen(book)}
                onToggle={() => void toggleEnabled(book)}
                onActions={() => setActionBook(book)}
                onDelete={() => setDeleteBook(book)}
              />
            )
          })}
        </div>
      )}

      <ActionSheet
        open={Boolean(actionBook)}
        onClose={() => setActionBook(null)}
        title={actionBook?.name}
        items={actionBook ? [
          { label: '编辑世界书', icon: <Pencil size={19} />, onSelect: () => onOpen(actionBook) },
          { label: '复制世界书', icon: <Copy size={19} />, onSelect: () => void duplicate(actionBook) },
          { label: '导出 JSON', icon: <Download size={19} />, onSelect: () => downloadText(`${safeFilename(actionBook.name)}.lorebook.json`, exportLorebookJson(actionBook)) },
          { label: '删除世界书', icon: <Trash2 size={19} />, danger: true, onSelect: () => setDeleteBook(actionBook) },
        ] : []}
      />
      <ConfirmSheet
        open={Boolean(deleteBook)}
        title="删除世界书？"
        message={deleteBook ? `“${deleteBook.name}”及其 ${deleteBook.entries.length} 个条目将被永久移除。` : undefined}
        busy={deleting}
        onConfirm={() => void confirmDelete()}
        onClose={() => { if (!deleting) setDeleteBook(null) }}
      />
    </div>
  )
}

function LorebookRow({
  book,
  enabled,
  bound,
  onOpen,
  onToggle,
  onActions,
  onDelete,
}: {
  book: Lorebook
  enabled: boolean
  bound: number
  onOpen(): void
  onToggle(): void
  onActions(): void
  onDelete(): void
}) {
  const longPress = useLongPress(onActions)
  return (
    <SwipeRow
      actions={[
        { label: '更多', icon: <Ellipsis size={18} />, onSelect: onActions },
        { label: '删除', icon: <Trash2 size={18} />, danger: true, onSelect: onDelete },
      ]}
    >
      <article className="tavern-lorebook-card" {...longPress.handlers}>
        <button
          type="button"
          className="tavern-lorebook-card-main"
          onClick={() => { if (!longPress.consumeLongPress()) onOpen() }}
          aria-label={`打开世界书 ${book.name}`}
        >
          <span className="tavern-lorebook-icon" aria-hidden="true"><BookOpen size={21} /></span>
          <span className="tavern-lorebook-card-copy">
            <strong>{book.name}</strong>
            <small>{book.entries.length} 个条目 · 绑定 {bound} 个角色 · 更新于 {formatDate(book.updatedAt)}</small>
          </span>
        </button>
        <div className="tavern-lorebook-card-controls">
          <Toggle checked={enabled} onChange={onToggle} label={`${book.name} 启用状态`} />
          <IconButton label={`${book.name} 更多操作`} onClick={() => { if (!longPress.consumeLongPress()) onActions() }}>
            <Ellipsis size={19} />
          </IconButton>
        </div>
      </article>
    </SwipeRow>
  )
}

export function LorebookDetailView({
  book,
  characters,
  onBack,
  onEdit,
  onEditEntry,
  onChanged,
}: {
  book: Lorebook
  characters: CharacterCard[]
  onBack(): void
  onEdit(): void
  onEditEntry(entry?: LoreEntry, index?: number): void
  onChanged(): Promise<void>
}) {
  const runtime = useMobileRuntime()
  const toast = useToast()
  const [query, setQuery] = useState('')
  const [actionEntry, setActionEntry] = useState<{ entry: LoreEntry; index: number } | null>(null)
  const [deleteEntry, setDeleteEntry] = useState<{ entry: LoreEntry; index: number } | null>(null)
  const [saving, setSaving] = useState(false)
  const [menuOpen, setMenuOpen] = useState(false)
  const [deleteBookOpen, setDeleteBookOpen] = useState(false)
  const fileRef = useRef<HTMLInputElement>(null)
  const bound = characters.filter(card => {
    const ids = card.extensions?.lorebookIds
    return Array.isArray(ids) && ids.includes(book.id)
  })
  const tokens = tokenCount(book)
  const budget = 4096
  const ratio = Math.min(1, tokens / budget)
  const filtered = useMemo(
    () => book.entries.map((entry, index) => ({ entry, index })).filter(({ entry }) => entrySearch(entry, query.trim().toLowerCase())),
    [book.entries, query],
  )

  const duplicateEntry = async (entry: LoreEntry, index: number) => {
    setSaving(true)
    try {
      const next = [...book.entries]
      next.splice(index + 1, 0, { ...entry, id: newLocalId('lore'), comment: `${entry.comment} 副本`.trim(), order: entry.order + 1 })
      await mobileApi.saveLorebook({ id: book.id, name: book.name, description: book.description, entries: next })
      await runtime.refreshLibrary()
      await onChanged()
      toast.show('已复制条目', 'success')
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '复制失败', 'danger')
    } finally {
      setSaving(false)
    }
  }

  const confirmDeleteEntry = async () => {
    if (!deleteEntry) return
    setSaving(true)
    try {
      const next = book.entries.filter((_, index) => index !== deleteEntry.index)
      await mobileApi.saveLorebook({ id: book.id, name: book.name, description: book.description, entries: next })
      await runtime.refreshLibrary()
      await onChanged()
      toast.show('已删除条目', 'success')
      setDeleteEntry(null)
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '删除失败', 'danger')
    } finally {
      setSaving(false)
    }
  }

  const deleteBook = async () => {
    setSaving(true)
    try {
      await mobileApi.removeLorebook(book.id)
      await runtime.refreshLibrary()
      toast.show('已删除世界书', 'success')
      setDeleteBookOpen(false)
      onBack()
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '删除失败', 'danger')
    } finally {
      setSaving(false)
    }
  }

  const importIntoBook = async (file: File) => {
    try {
      const parsed = parseLorebookJson(await readFileText(file))
      const importedEntries = (parsed.entries ?? []).map((entry, index) => ({
        ...entry,
        id: book.entries.some(existing => existing.id === entry.id) ? newLocalId('lore') : entry.id,
        order: book.entries.length + index,
      }))
      if (book.entries.length + importedEntries.length > 2000) throw new Error('世界书最多 2000 个条目')
      await mobileApi.saveLorebook({
        id: book.id,
        name: book.name,
        description: book.description,
        entries: [...book.entries, ...importedEntries],
      })
      await runtime.refreshLibrary()
      await onChanged()
      toast.show(`已导入 ${importedEntries.length} 个条目`, 'success')
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '导入失败', 'danger')
    }
  }

  return (
    <div className="tavern-fullscreen">
      <PageHeader
        title={book.name}
        subtitle={`${book.entries.length} 个条目 · 更新于 ${formatDate(book.updatedAt)}`}
        back={onBack}
        action={(
          <IconButton label="世界书更多操作" onClick={() => setMenuOpen(true)}>
            <Ellipsis size={20} />
          </IconButton>
        )}
      />
      <div className="tavern-fullscreen-scroll">
        <div className="tavern-stack">
          <section className="tavern-lorebook-hero">
            <div className="tavern-section-title-row">
              <div>
                <h2>世界书信息</h2>
                <p>{book.description || '尚未填写简介'}</p>
              </div>
              <Button variant="secondary" size="sm" icon={<Pencil size={14} />} onClick={onEdit}>编辑</Button>
            </div>
            {bound.length ? (
              <div className="tavern-tag-list">
                {bound.map(card => <span key={card.id} className="tavern-chip tavern-chip--accent">{card.name}</span>)}
              </div>
            ) : (
              <p className="tavern-muted">尚未绑定角色，可在角色编辑页中选择这本世界书。</p>
            )}
            <div className="tavern-budget">
              <div className="tavern-budget-head">
                <span>令牌预算</span>
                <strong>{tokens} / {budget} tokens</strong>
              </div>
              <div className="tavern-budget-track" role="progressbar" aria-valuemin={0} aria-valuemax={budget} aria-valuenow={tokens} aria-label="世界书令牌预算">
                <span className={cx(ratio > 0.8 && 'is-warning')} style={{ width: `${Math.round(ratio * 100)}%` }} />
              </div>
              <p>{ratio > 0.8 ? '已超过 80% 预算，建议精简条目。' : '估算值，实际占用随分词器变化。'}</p>
            </div>
          </section>

          <div className="tavern-toolbar">
            <label className="tavern-search">
              <Search size={17} aria-hidden="true" />
              <span className="tavern-sr-only">搜索条目</span>
              <input
                type="search"
                value={query}
                placeholder="搜索关键词、内容或备注…"
                onChange={event => setQuery(event.target.value)}
              />
              {query ? <button type="button" aria-label="清除搜索" onClick={() => setQuery('')}><X size={15} /></button> : null}
            </label>
            <Button variant="primary" size="sm" icon={<Plus size={15} />} onClick={() => onEditEntry(emptyEntry(book.entries.length), book.entries.length)}>
              新建条目
            </Button>
          </div>
          <div className="tavern-entry-list-heading">
            <span>条目列表</span>
            <Button variant="ghost" size="sm" icon={<FileUp size={14} />} onClick={() => fileRef.current?.click()}>导入条目 JSON</Button>
          </div>
          <input
            ref={fileRef}
            type="file"
            accept=".json,application/json"
            className="tavern-file-input"
            onChange={event => {
              const file = event.target.files?.[0]
              if (file) void importIntoBook(file)
              event.target.value = ''
            }}
          />
          {!book.entries.length ? (
            <EmptyState
              icon={<BookOpen size={40} />}
              title="还没有条目"
              description="创建关键词触发的设定条目，或导入条目 JSON"
              action={<Button icon={<Plus size={17} />} onClick={() => onEditEntry(emptyEntry(0), 0)}>新建条目</Button>}
            />
          ) : !filtered.length ? (
            <EmptyState icon={<Search size={36} />} title="没有匹配的条目" description="换一个关键词试试" />
          ) : (
            <div className="tavern-entry-list">
              {filtered.map(({ entry, index }) => (
                <EntryRowWithActions
                  key={entry.id}
                  entry={entry}
                  onOpen={() => onEditEntry(entry, index)}
                  onActions={() => setActionEntry({ entry, index })}
                  onDuplicate={() => void duplicateEntry(entry, index)}
                  onDelete={() => setDeleteEntry({ entry, index })}
                />
              ))}
            </div>
          )}
        </div>
      </div>

      <ActionSheet
        open={menuOpen}
        onClose={() => setMenuOpen(false)}
        title={book.name}
        items={[
          { label: '编辑世界书信息', icon: <Pencil size={19} />, onSelect: onEdit },
          { label: '新建条目', icon: <Plus size={19} />, onSelect: () => onEditEntry(emptyEntry(book.entries.length), book.entries.length) },
          { label: '导入条目到当前世界书', icon: <FileUp size={19} />, onSelect: () => fileRef.current?.click() },
          { label: '导出世界书 JSON', icon: <Download size={19} />, onSelect: () => downloadText(`${safeFilename(book.name)}.lorebook.json`, exportLorebookJson(book)) },
          { label: '删除世界书', icon: <Trash2 size={19} />, danger: true, onSelect: () => setDeleteBookOpen(true) },
        ]}
      />
      <ActionSheet
        open={Boolean(actionEntry)}
        onClose={() => setActionEntry(null)}
        title={actionEntry ? actionEntry.entry.comment || '条目操作' : undefined}
        items={actionEntry ? [
          { label: '编辑条目', icon: <Pencil size={19} />, onSelect: () => onEditEntry(actionEntry.entry, actionEntry.index) },
          { label: '复制条目', icon: <Copy size={19} />, onSelect: () => void duplicateEntry(actionEntry.entry, actionEntry.index) },
          { label: '删除条目', icon: <Trash2 size={19} />, danger: true, onSelect: () => setDeleteEntry(actionEntry) },
        ] : []}
      />
      <ConfirmSheet
        open={Boolean(deleteEntry)}
        title="删除条目？"
        message={deleteEntry ? `“${deleteEntry.entry.comment || deleteEntry.entry.keys[0] || '未命名条目'}”将从世界书中移除。` : undefined}
        busy={saving}
        onConfirm={() => void confirmDeleteEntry()}
        onClose={() => { if (!saving) setDeleteEntry(null) }}
      />
      <ConfirmSheet
        open={deleteBookOpen}
        title="删除世界书？"
        message={`“${book.name}”及其 ${book.entries.length} 个条目将被永久移除。`}
        busy={saving}
        onConfirm={() => void deleteBook()}
        onClose={() => { if (!saving) setDeleteBookOpen(false) }}
      />
    </div>
  )
}

function EntryRowWithActions({
  entry,
  onOpen,
  onActions,
  onDuplicate,
  onDelete,
}: {
  entry: LoreEntry
  onOpen(): void
  onActions(): void
  onDuplicate(): void
  onDelete(): void
}) {
  const longPress = useLongPress(onActions)
  return (
    <SwipeRow
      actions={[
        { label: '复制', icon: <Copy size={18} />, onSelect: onDuplicate },
        { label: '删除', icon: <Trash2 size={18} />, danger: true, onSelect: onDelete },
      ]}
    >
      <button
        type="button"
        className="tavern-entry-row"
        onClick={() => { if (!longPress.consumeLongPress()) onOpen() }}
        {...longPress.handlers}
        aria-label={`编辑条目 ${entry.comment || entry.keys[0] || '未命名'}`}
      >
        <span className={cx('tavern-entry-dot', entry.enabled && 'is-enabled')} aria-hidden="true" />
        <span className="tavern-entry-copy">
          <strong>{entry.comment || entry.keys.slice(0, 3).join('、') || '未命名条目'}</strong>
          <small>
            {entry.constant ? '常驻' : `${entry.keys.length} 个关键词`} · 优先级 {entry.order} · 深度 {entry.depth}
          </small>
          <span className="tavern-entry-preview">{entry.content || '（无内容）'}</span>
        </span>
        <Badge tone={entry.enabled ? 'success' : 'neutral'}>{entry.enabled ? '启用' : '停用'}</Badge>
      </button>
    </SwipeRow>
  )
}

export function LorebookEditorView({
  book,
  initialEntry,
  initialEntryIndex,
  onBack,
  onSaved,
}: {
  book?: Lorebook
  initialEntry?: LoreEntry
  initialEntryIndex?: number
  onBack(): void
  onSaved(book: Lorebook): void
}) {
  const runtime = useMobileRuntime()
  const toast = useToast()
  const [value, setValue] = useState<LorebookInput>(() => {
    const base: LorebookInput = book
      ? { name: book.name, description: book.description, entries: book.entries.map(entry => ({ ...entry })) }
      : { name: '', description: '', entries: [] }
    if (!initialEntry) return base
    const entries = [...(base.entries ?? [])]
    const index = initialEntryIndex !== undefined && initialEntryIndex >= 0 && initialEntryIndex <= entries.length
      ? initialEntryIndex
      : entries.length
    entries.splice(index, 0, { ...initialEntry })
    return { ...base, entries }
  })
  const [initial] = useState(() => JSON.stringify(book
    ? { name: book.name, description: book.description, entries: book.entries }
    : { name: '', description: '', entries: [] }))
  const [query, setQuery] = useState('')
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const [deleteEntry, setDeleteEntry] = useState<{ entry: LoreEntry; index: number } | null>(null)
  const [importMode, setImportMode] = useState<'replace' | 'append'>('append')
  const fileRef = useRef<HTMLInputElement>(null)
  const dirty = JSON.stringify(value) !== initial
  const guard = useUnsavedBack(`lorebook-editor-${book?.id ?? 'new'}`, dirty, onBack)
  const filtered = (value.entries ?? [])
    .map((entry, index) => ({ entry, index }))
    .filter(({ entry }) => entrySearch(entry, query.trim().toLowerCase()))

  const patchEntry = (index: number, next: LoreEntry) => {
    setValue(current => {
      const entries = [...(current.entries ?? [])]
      entries[index] = next
      return { ...current, entries }
    })
  }

  const addEntry = () => {
    setValue(current => ({
      ...current,
      entries: [...(current.entries ?? []), emptyEntry((current.entries ?? []).length)],
    }))
  }

  const duplicateEntry = (index: number) => {
    setValue(current => {
      const entries = [...(current.entries ?? [])]
      const source = entries[index]
      if (!source) return current
      entries.splice(index + 1, 0, { ...source, id: newLocalId('lore'), comment: `${source.comment} 副本`.trim(), order: source.order + 1 })
      return { ...current, entries }
    })
  }

  const removeEntry = (index: number) => {
    setValue(current => ({
      ...current,
      entries: (current.entries ?? []).filter((_, itemIndex) => itemIndex !== index),
    }))
    setDeleteEntry(null)
  }

  const save = async () => {
    const name = value.name.trim()
    if (!name) {
      setError('请输入世界书名称')
      return
    }
    if ((value.entries ?? []).length > 2000) {
      setError('世界书最多 2000 个条目')
      return
    }
    setSaving(true)
    setError('')
    try {
      const result = await mobileApi.saveLorebook({
        ...value,
        id: book?.id,
        name,
        entries: (value.entries ?? []).map(entry => ({
          ...entry,
          keys: entry.keys.map(item => item.trim()).filter(Boolean),
          secondaryKeys: entry.secondaryKeys.map(item => item.trim()).filter(Boolean),
        })),
      })
      await runtime.refreshLibrary()
      toast.show(book ? '世界书已更新' : '世界书已创建', 'success')
      if (result.item ?? result.value) onSaved((result.item ?? result.value) as Lorebook)
      else onBack()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  const importEntries = async (file: File) => {
    try {
      const parsed = parseLorebookJson(await readFileText(file))
      const entries = (parsed.entries ?? []).map(entry => ({ ...entry, id: newLocalId('lore') }))
      setValue(current => {
        const existing = importMode === 'replace' ? [] : (current.entries ?? [])
        return {
          ...current,
          name: current.name || parsed.name,
          entries: [...existing, ...entries].slice(0, 2000),
        }
      })
      toast.show(`已${importMode === 'replace' ? '替换为' : '追加'} ${entries.length} 个条目，保存后生效`, 'success')
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '导入失败', 'danger')
    }
  }

  return (
    <div className="tavern-fullscreen">
      <PageHeader
        title={book ? '编辑世界书' : '新建世界书'}
        back={guard.requestBack}
        action={<Button size="sm" variant="primary" busy={saving} onClick={() => void save()}>保存</Button>}
      />
      <div className="tavern-fullscreen-scroll">
        <div className="tavern-form">
          <FormSection title="世界书信息">
            <label className="tavern-field">
              <span className="tavern-field-label">名称 *</span>
              <input
                className={cx('tavern-input', error && !value.name.trim() && 'is-invalid')}
                value={value.name}
                maxLength={200}
                placeholder="例如：星港世界观"
                onChange={event => setValue(current => ({ ...current, name: event.target.value }))}
              />
              {error && !value.name.trim() ? <span className="tavern-field-error">{error}</span> : null}
            </label>
            <TextAreaField
              label="描述"
              value={value.description ?? ''}
              onChange={next => setValue(current => ({ ...current, description: next }))}
              rows={3}
              maxLength={4000}
              placeholder="这本世界书的使用范围与说明…"
            />
          </FormSection>

          <section className="tavern-form-section">
            <div className="tavern-section-title-row">
              <div>
                <h2>条目（{(value.entries ?? []).length}）</h2>
                <p>关键词命中时，条目内容会注入对话上下文。</p>
              </div>
              <Button variant="primary" size="sm" icon={<Plus size={15} />} onClick={addEntry}>新增条目</Button>
            </div>
            <div className="tavern-inline-tools">
              <label className="tavern-search">
                <Search size={16} aria-hidden="true" />
                <span className="tavern-sr-only">搜索条目</span>
                <input type="search" value={query} placeholder="筛选条目…" onChange={event => setQuery(event.target.value)} />
              </label>
              <select
                className="tavern-select tavern-select--compact"
                aria-label="导入方式"
                value={importMode}
                onChange={event => setImportMode(event.target.value as 'replace' | 'append')}
              >
                <option value="append">追加导入</option>
                <option value="replace">替换现有条目</option>
              </select>
              <Button variant="secondary" size="sm" icon={<FileUp size={15} />} onClick={() => fileRef.current?.click()}>导入 JSON</Button>
              <input
                ref={fileRef}
                type="file"
                accept=".json,application/json"
                className="tavern-file-input"
                onChange={event => {
                  const file = event.target.files?.[0]
                  if (file) void importEntries(file)
                  event.target.value = ''
                }}
              />
            </div>
            {!(value.entries ?? []).length ? (
              <div className="tavern-inline-empty">
                <BookOpen size={32} aria-hidden="true" />
                <strong>还没有条目</strong>
                <p>点击“新增条目”添加第一条关键词设定。</p>
                <Button size="sm" icon={<Plus size={15} />} onClick={addEntry}>新增条目</Button>
              </div>
            ) : !filtered.length ? (
              <p className="tavern-muted">没有匹配“{query}”的条目。</p>
            ) : (
              <div className="tavern-entry-editor-list">
                {filtered.map(({ entry, index }) => (
                  <article key={entry.id} className="tavern-entry-editor-card">
                    <div className="tavern-entry-editor-head">
                      <div className="tavern-entry-editor-title">
                        <span className={cx('tavern-entry-dot', entry.enabled && 'is-enabled')} aria-hidden="true" />
                        <strong>{entry.comment || entry.keys.slice(0, 2).join('、') || `条目 ${index + 1}`}</strong>
                      </div>
                      <div className="tavern-entry-editor-actions">
                        <Toggle
                          checked={entry.enabled}
                          onChange={next => patchEntry(index, { ...entry, enabled: next })}
                          label={`${entry.comment || `条目 ${index + 1}`} 启用`}
                        />
                        <IconButton label="复制条目" onClick={() => duplicateEntry(index)}><Copy size={17} /></IconButton>
                        <IconButton label="删除条目" tone="danger" onClick={() => setDeleteEntry({ entry, index })}><Trash2 size={17} /></IconButton>
                      </div>
                    </div>
                    <div className="tavern-entry-editor-fields">
                      <ChipInput
                        label="触发关键词"
                        value={entry.keys}
                        onChange={keys => patchEntry(index, { ...entry, keys })}
                        placeholder="输入关键词后按回车"
                      />
                      <TextAreaField
                        label="内容"
                        value={entry.content}
                        onChange={content => patchEntry(index, { ...entry, content })}
                        rows={4}
                        maxLength={32000}
                        placeholder="命中时注入的设定内容…"
                      />
                      <details className="tavern-entry-advanced">
                        <summary>高级设置（次要关键词、逻辑、顺序、深度、概率等）</summary>
                        <div className="tavern-entry-advanced-body">
                          <ChipInput
                            label="次要关键词"
                            value={entry.secondaryKeys}
                            onChange={secondaryKeys => patchEntry(index, { ...entry, secondaryKeys })}
                            placeholder="可选，输入后按回车"
                          />
                          <SelectField
                            label="次要关键词逻辑"
                            value={entry.selectiveLogic}
                            onChange={next => patchEntry(index, { ...entry, selectiveLogic: next as SelectiveLogic })}
                          >
                            {SELECTIVE_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                          </SelectField>
                          <SelectField
                            label="插入位置"
                            value={entry.position}
                            onChange={next => patchEntry(index, { ...entry, position: next as LoreEntry['position'] })}
                          >
                            {POSITION_OPTIONS.map(option => <option key={option.value} value={option.value}>{option.label}</option>)}
                          </SelectField>
                          <div className="tavern-field-grid tavern-field-grid--three">
                            <NumberField label="优先级" value={entry.order} min={-10000} max={10000} onChange={next => patchEntry(index, { ...entry, order: next ?? 0 })} />
                            <NumberField label="插入深度" value={entry.depth} min={0} max={1000} onChange={next => patchEntry(index, { ...entry, depth: next ?? 0 })} />
                            <NumberField label="触发概率 %" value={entry.probability} min={0} max={100} step={5} onChange={next => patchEntry(index, { ...entry, probability: Math.max(0, Math.min(100, next ?? 100)) })} />
                          </div>
                          <div className="tavern-field-grid">
                            <NumberField label="扫描深度（留空=跟随全局）" value={entry.scanDepth} min={1} max={100} onChange={next => patchEntry(index, { ...entry, scanDepth: next })} />
                            <label className="tavern-field">
                              <span className="tavern-field-label">分组</span>
                              <input
                                className="tavern-input"
                                value={entry.group}
                                maxLength={120}
                                onChange={event => patchEntry(index, { ...entry, group: event.target.value })}
                              />
                            </label>
                          </div>
                          <label className="tavern-field">
                            <span className="tavern-field-label">标题 / 备注</span>
                            <input
                              className="tavern-input"
                              value={entry.comment}
                              maxLength={1000}
                              placeholder="便于在列表中识别"
                              onChange={event => patchEntry(index, { ...entry, comment: event.target.value })}
                            />
                          </label>
                          <div className="tavern-toggle-group">
                            <ToggleRow label="常驻注入" hint="不依赖关键词，始终参与上下文" checked={entry.constant} onChange={constant => patchEntry(index, { ...entry, constant })} />
                            <ToggleRow label="区分大小写" checked={entry.caseSensitive} onChange={caseSensitive => patchEntry(index, { ...entry, caseSensitive })} />
                          </div>
                        </div>
                      </details>
                    </div>
                  </article>
                ))}
              </div>
            )}
          </section>
          {(value.entries ?? []).length ? (
            <div className="tavern-inline-tools">
              <Button
                variant="secondary"
                size="sm"
                icon={<Download size={15} />}
                onClick={() => downloadText(
                  `${safeFilename(value.name || 'lorebook')}.lorebook.json`,
                  exportLorebookJson(value),
                )}
              >
                导出当前世界书 JSON
              </Button>
            </div>
          ) : null}
          {error && value.name.trim() ? <p className="tavern-form-error" role="alert">{error}</p> : null}
          <div className="tavern-form-footer">
            <Button variant="secondary" full onClick={guard.requestBack}>取消</Button>
            <Button variant="primary" full busy={saving} onClick={() => void save()}>保存世界书</Button>
          </div>
        </div>
      </div>
      <ConfirmSheet
        open={Boolean(deleteEntry)}
        title="删除条目？"
        message={deleteEntry ? `“${deleteEntry.entry.comment || deleteEntry.entry.keys[0] || '未命名条目'}”将被移除。` : undefined}
        onConfirm={() => deleteEntry && removeEntry(deleteEntry.index)}
        onClose={() => setDeleteEntry(null)}
      />
      <ConfirmSheet
        open={guard.confirmOpen}
        title="放弃未保存的修改？"
        message="返回后，本次世界书修改将不会保留。"
        confirmLabel="放弃修改"
        cancelLabel="继续编辑"
        onConfirm={guard.confirmDiscard}
        onClose={guard.cancelDiscard}
      />
    </div>
  )
}

export async function importLorebookFiles(files: File[]): Promise<{ added: number; skipped: number; errors: string[] }> {
  let added = 0
  let skipped = 0
  const errors: string[] = []
  for (const file of files) {
    try {
      const parsed = parseLorebookJson(await readFileText(file))
      await mobileApi.saveLorebook(parsed)
      added++
    } catch (reason) {
      const message = reason instanceof Error ? reason.message : '无法读取'
      if (message.includes('已经存在')) skipped++
      errors.push(`${file.name}：${message}`)
    }
  }
  return { added, skipped, errors }
}
