import {
  Archive,
  ArchiveRestore,
  BrainCircuit,
  Check,
  Ellipsis,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Sparkles,
  Trash2,
  X,
} from 'lucide-react'
import { useMemo, useState } from 'react'
import { mobileApi } from '../api'
import { useMobileRuntime } from '../state'
import type {
  ChatListRow,
  MemoryInput,
  MemoryItem,
  MemoryType,
} from '../types'
import {
  ActionSheet,
  Badge,
  Button,
  EmptyState,
  ErrorState,
  IconButton,
  PageHeader,
  Sheet,
  Skeleton,
  Toggle,
  cx,
  useToast,
} from '../ui'
import {
  ChipInput,
  ConfirmSheet,
  NumberField,
  SelectField,
  SwipeRow,
  TextAreaField,
  formatDate,
  formatDateTime,
  useLongPress,
  useUnsavedBack,
} from './helpers'

type MemoryFilter = 'all' | 'auto' | 'manual' | 'pinned' | 'archived'

const TYPE_LABELS: Record<MemoryType, string> = {
  fact: '事实',
  preference: '偏好',
  event: '事件',
  relation: '关系',
  other: '其他',
}

const FILTERS: { value: MemoryFilter; label: string }[] = [
  { value: 'all', label: '全部' },
  { value: 'auto', label: '自动' },
  { value: 'manual', label: '手动' },
  { value: 'pinned', label: '已固定' },
  { value: 'archived', label: '归档' },
]

function isAutoMemory(memory: MemoryItem): boolean {
  return Boolean(memory.sourceChatId) && (memory.sourceNodeIds?.length ?? 0) > 0
}

function memoryMatches(memory: MemoryItem, query: string, filter: MemoryFilter): boolean {
  if (filter === 'archived' && !memory.archived) return false
  if (filter !== 'archived' && memory.archived) return false
  if (filter === 'auto' && !isAutoMemory(memory)) return false
  if (filter === 'manual' && isAutoMemory(memory)) return false
  if (filter === 'pinned' && !memory.pinned) return false
  if (!query) return true
  const needle = query.toLowerCase()
  return [
    memory.content,
    memory.keywords.join(' '),
    TYPE_LABELS[memory.type],
  ].some(value => value.toLowerCase().includes(needle))
}

export function MemoryListView({
  memories,
  loading,
  error,
  onRetry,
  onCreate,
  onEdit,
}: {
  memories: MemoryItem[]
  loading: boolean
  error: string
  onRetry(): void
  onCreate(): void
  onEdit(memory: MemoryItem): void
}) {
  const runtime = useMobileRuntime()
  const toast = useToast()
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<MemoryFilter>('all')
  const [selected, setSelected] = useState<MemoryItem | null>(null)
  const [actionMemory, setActionMemory] = useState<MemoryItem | null>(null)
  const [deleteMemory, setDeleteMemory] = useState<MemoryItem | null>(null)
  const [extractOpen, setExtractOpen] = useState(false)
  const [chats, setChats] = useState<ChatListRow[]>([])
  const [chatsLoading, setChatsLoading] = useState(false)
  const [selectedChatId, setSelectedChatId] = useState('')
  const [extracting, setExtracting] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [busyId, setBusyId] = useState('')
  const autoMemory = runtime.settings?.autoMemory ?? false
  const memoryEnabled = runtime.settings?.memoryEnabled ?? true
  const filtered = useMemo(
    () => memories
      .filter(memory => memoryMatches(memory, query.trim().toLowerCase(), filter))
      .sort((left, right) => Number(right.pinned) - Number(left.pinned) || Date.parse(right.updatedAt) - Date.parse(left.updatedAt)),
    [filter, memories, query],
  )
  const counts = useMemo(() => ({
    all: memories.filter(memory => !memory.archived).length,
    auto: memories.filter(memory => !memory.archived && isAutoMemory(memory)).length,
    manual: memories.filter(memory => !memory.archived && !isAutoMemory(memory)).length,
    pinned: memories.filter(memory => !memory.archived && memory.pinned).length,
    archived: memories.filter(memory => memory.archived).length,
  }), [memories])

  const updateMemory = async (memory: MemoryItem, patch: Partial<MemoryInput>, success: string) => {
    setBusyId(memory.id)
    try {
      await mobileApi.saveMemory({
        id: memory.id,
        content: memory.content,
        type: memory.type,
        keywords: memory.keywords,
        importance: memory.importance,
        pinned: memory.pinned,
        archived: memory.archived,
        characterId: memory.characterId,
        sourceChatId: memory.sourceChatId,
        sourceNodeIds: memory.sourceNodeIds,
        ...patch,
      })
      await runtime.refreshLibrary()
      toast.show(success, 'success')
      if (selected?.id === memory.id) setSelected({ ...memory, ...patch } as MemoryItem)
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '更新失败', 'danger')
    } finally {
      setBusyId('')
    }
  }

  const confirmDelete = async () => {
    if (!deleteMemory) return
    setDeleting(true)
    try {
      await mobileApi.removeMemory(deleteMemory.id)
      await runtime.refreshLibrary()
      toast.show('已删除记忆', 'success')
      if (selected?.id === deleteMemory.id) setSelected(null)
      setDeleteMemory(null)
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '删除失败', 'danger')
    } finally {
      setDeleting(false)
    }
  }

  const openExtract = async () => {
    setExtractOpen(true)
    setChatsLoading(true)
    try {
      const result = await mobileApi.chats({ archived: false })
      setChats(result.chats)
      setSelectedChatId(result.chats[0]?.id ?? '')
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '无法读取会话', 'danger')
    } finally {
      setChatsLoading(false)
    }
  }

  const extract = async () => {
    if (!selectedChatId) return
    setExtracting(true)
    try {
      const result = await mobileApi.extractMemories(selectedChatId)
      await runtime.refreshLibrary()
      toast.show(result.items.length ? `提取了 ${result.items.length} 条新记忆` : '没有发现新的记忆', 'success')
      setExtractOpen(false)
    } catch (reason) {
      toast.show(reason instanceof Error ? reason.message : '提取失败', 'danger')
    } finally {
      setExtracting(false)
    }
  }

  return (
    <div className="tavern-section" role="tabpanel" aria-label="记忆">
      <div className="tavern-toolbar">
        <label className="tavern-search">
          <Search size={17} aria-hidden="true" />
          <span className="tavern-sr-only">搜索记忆</span>
          <input
            type="search"
            value={query}
            placeholder="搜索记忆、关键词或类型…"
            onChange={event => setQuery(event.target.value)}
          />
          {query ? <button type="button" aria-label="清除搜索" onClick={() => setQuery('')}><X size={15} /></button> : null}
        </label>
        <div className="tavern-toolbar-actions">
          <Button variant="secondary" size="sm" icon={<Sparkles size={15} />} onClick={() => void openExtract()}>提取</Button>
          <Button variant="primary" size="sm" icon={<Plus size={15} />} onClick={onCreate}>新建</Button>
        </div>
      </div>

      <section className="tavern-memory-switch-card">
        <div>
          <strong>自动记忆</strong>
          <p>{autoMemory ? '对话结束后自动记录可复用信息。' : '关闭后新对话不再自动写入记忆，已有记忆保留。'}</p>
        </div>
        <Toggle
          checked={autoMemory}
          disabled={!memoryEnabled}
          label="自动记忆"
          onChange={async next => {
            try {
              await runtime.saveMobileSettings({ autoMemory: next })
              toast.show(next ? '已开启自动记忆' : '已关闭自动记忆', 'success')
            } catch (reason) {
              toast.show(reason instanceof Error ? reason.message : '无法更新设置', 'danger')
            }
          }}
        />
      </section>
      {!memoryEnabled ? (
        <div className="tavern-inline-notice" role="status">
          记忆功能已在设置中关闭。可在“我的”中开启记忆后使用。
        </div>
      ) : null}

      <div className="tavern-filter-row tavern-filter-row--scroll" role="tablist" aria-label="记忆筛选">
        {FILTERS.map(item => (
          <button
            key={item.value}
            type="button"
            role="tab"
            aria-selected={filter === item.value}
            className={cx('tavern-filter-chip', filter === item.value && 'is-active')}
            onClick={() => setFilter(item.value)}
          >
            {item.label}
            <span>{counts[item.value]}</span>
          </button>
        ))}
      </div>

      {loading && !memories.length ? (
        <div className="tavern-timeline">
          {Array.from({ length: 3 }, (_, index) => (
            <div key={index} className="tavern-memory-card">
              <Skeleton width="65%" height={18} />
              <Skeleton width="100%" height={40} />
              <Skeleton width="40%" height={13} />
            </div>
          ))}
        </div>
      ) : error && !memories.length ? (
        <ErrorState message={error} onRetry={onRetry} />
      ) : !memories.length ? (
        <EmptyState
          icon={<BrainCircuit size={42} />}
          title="还没有记忆"
          description="记忆用于在后续对话中记住角色与用户的长期信息，可按需手动添加或从会话提取。"
          action={<Button size="lg" icon={<Plus size={18} />} onClick={onCreate}>新建记忆</Button>}
        />
      ) : !filtered.length ? (
        <EmptyState
          icon={<Search size={36} />}
          title="没有匹配的记忆"
          description="调整筛选条件或搜索关键词"
          action={<Button variant="secondary" onClick={() => { setQuery(''); setFilter('all') }}>查看全部</Button>}
        />
      ) : (
        <div className="tavern-timeline">
          {filtered.map(memory => (
            <MemoryCard
              key={memory.id}
              memory={memory}
              busy={busyId === memory.id}
              onOpen={() => setSelected(memory)}
              onEdit={() => onEdit(memory)}
              onPin={() => void updateMemory(memory, { pinned: !memory.pinned }, memory.pinned ? '已取消固定' : '已固定')}
              onArchive={() => void updateMemory(memory, { archived: !memory.archived }, memory.archived ? '已恢复记忆' : '已归档')}
              onActions={() => setActionMemory(memory)}
              onDelete={() => setDeleteMemory(memory)}
            />
          ))}
        </div>
      )}

      <p className="tavern-memory-footnote">
        记忆保存在本机服务中，会按相关性、重要性和预算进入对话上下文。可在设置中调整记忆数量与预算。
      </p>

      <MemoryDetailSheet
        memory={selected}
        onClose={() => setSelected(null)}
        onEdit={memory => { setSelected(null); onEdit(memory) }}
        onPin={memory => void updateMemory(memory, { pinned: !memory.pinned }, memory.pinned ? '已取消固定' : '已固定')}
        onArchive={memory => void updateMemory(memory, { archived: !memory.archived }, memory.archived ? '已恢复记忆' : '已归档')}
        onDelete={memory => { setSelected(null); setDeleteMemory(memory) }}
        onOpenChat={chatId => runtime.launchChat({ chatId })}
      />
      <ActionSheet
        open={Boolean(actionMemory)}
        onClose={() => setActionMemory(null)}
        title={actionMemory ? TYPE_LABELS[actionMemory.type] : undefined}
        items={actionMemory ? [
          { label: '查看详情', icon: <Search size={19} />, onSelect: () => setSelected(actionMemory) },
          { label: '编辑记忆', icon: <Pencil size={19} />, onSelect: () => onEdit(actionMemory) },
          { label: actionMemory.pinned ? '取消固定' : '固定记忆', icon: actionMemory.pinned ? <PinOff size={19} /> : <Pin size={19} />, onSelect: () => void updateMemory(actionMemory, { pinned: !actionMemory.pinned }, actionMemory.pinned ? '已取消固定' : '已固定') },
          { label: actionMemory.archived ? '恢复记忆' : '归档记忆', icon: actionMemory.archived ? <ArchiveRestore size={19} /> : <Archive size={19} />, onSelect: () => void updateMemory(actionMemory, { archived: !actionMemory.archived }, actionMemory.archived ? '已恢复记忆' : '已归档') },
          { label: '删除记忆', icon: <Trash2 size={19} />, danger: true, onSelect: () => setDeleteMemory(actionMemory) },
        ] : []}
      />
      <ConfirmSheet
        open={Boolean(deleteMemory)}
        title="删除记忆？"
        message={deleteMemory ? `“${deleteMemory.content.slice(0, 80)}${deleteMemory.content.length > 80 ? '…' : ''}”将被永久删除。` : undefined}
        busy={deleting}
        onConfirm={() => void confirmDelete()}
        onClose={() => { if (!deleting) setDeleteMemory(null) }}
      />
      <Sheet
        open={extractOpen}
        onClose={() => { if (!extracting) setExtractOpen(false) }}
        title="从会话提取记忆"
        subtitle="扫描所选会话的消息，提取尚未记录的事实、偏好与事件。"
        size="medium"
        footer={(
          <div className="tavern-sheet-actions">
            <Button variant="secondary" full onClick={() => setExtractOpen(false)} disabled={extracting}>取消</Button>
            <Button variant="primary" full busy={extracting} disabled={!selectedChatId} onClick={() => void extract()}>开始提取</Button>
          </div>
        )}
      >
        {chatsLoading ? (
          <p className="tavern-muted">正在读取会话…</p>
        ) : chats.length ? (
          <div className="tavern-pick-list" role="radiogroup" aria-label="选择会话">
            {chats.map(chat => (
              <button
                key={chat.id}
                type="button"
                role="radio"
                aria-checked={selectedChatId === chat.id}
                className={cx('tavern-pick-row', selectedChatId === chat.id && 'is-selected')}
                onClick={() => setSelectedChatId(chat.id)}
              >
                <span>
                  <strong>{chat.title || '未命名会话'}</strong>
                  <small>{chat.messageCount} 条消息 · {formatDate(chat.lastMessageAt)}</small>
                </span>
                {selectedChatId === chat.id ? <Check size={18} aria-hidden="true" /> : null}
              </button>
            ))}
          </div>
        ) : (
          <p className="tavern-muted">还没有可提取的会话。先与角色对话后再回来。</p>
        )}
      </Sheet>
    </div>
  )
}

function MemoryCard({
  memory,
  busy,
  onOpen,
  onEdit,
  onPin,
  onArchive,
  onActions,
  onDelete,
}: {
  memory: MemoryItem
  busy: boolean
  onOpen(): void
  onEdit(): void
  onPin(): void
  onArchive(): void
  onActions(): void
  onDelete(): void
}) {
  const longPress = useLongPress(onActions)
  const automatic = isAutoMemory(memory)
  return (
    <SwipeRow
      actions={[
        { label: memory.pinned ? '取消固定' : '固定', icon: memory.pinned ? <PinOff size={18} /> : <Pin size={18} />, onSelect: onPin },
        { label: '删除', icon: <Trash2 size={18} />, danger: true, onSelect: onDelete },
      ]}
    >
      <article
        className={cx('tavern-memory-item', memory.archived && 'is-archived', busy && 'is-busy')}
        {...longPress.handlers}
      >
        <span
          className={cx('tavern-memory-dot', automatic ? 'is-auto' : 'is-manual', memory.pinned && 'is-pinned')}
          aria-hidden="true"
        >
          {memory.pinned ? <Pin size={9} /> : null}
        </span>
        <button
          type="button"
          className="tavern-memory-card"
          onClick={() => { if (!longPress.consumeLongPress()) onOpen() }}
          aria-label={`打开记忆：${memory.content.slice(0, 30)}`}
        >
          <div className="tavern-memory-card-head">
            <div className="tavern-tag-list">
              <Badge tone={automatic ? 'accent' : 'neutral'}>{automatic ? '自动' : '手动'}</Badge>
              <Badge tone={memory.type === 'preference' ? 'violet' : memory.type === 'event' ? 'warning' : 'neutral'}>
                {TYPE_LABELS[memory.type]}
              </Badge>
              {memory.pinned ? <Badge tone="success">已固定</Badge> : null}
              {memory.archived ? <Badge tone="neutral">已归档</Badge> : null}
            </div>
            <IconButton label="记忆操作" onClick={event => { event.stopPropagation(); onActions() }}>
              <Ellipsis size={18} />
            </IconButton>
          </div>
          <p className="tavern-memory-content">{memory.content}</p>
          {memory.keywords.length ? (
            <div className="tavern-tag-list tavern-tag-list--compact">
              {memory.keywords.slice(0, 4).map(keyword => <span key={keyword} className="tavern-chip tavern-chip--small">{keyword}</span>)}
            </div>
          ) : null}
          <footer className="tavern-memory-meta">
            <span>重要性 {memory.importance}%</span>
            <span>{memory.sourceChatId ? '来自会话' : '手动记录'}</span>
            <span>{formatDate(memory.updatedAt)}</span>
          </footer>
          <div className="tavern-memory-actions" aria-label="快捷操作">
            <button type="button" onClick={event => { event.stopPropagation(); onEdit() }}><Pencil size={14} /> 编辑</button>
            <button type="button" onClick={event => { event.stopPropagation(); onPin() }}>{memory.pinned ? '取消固定' : '固定'}</button>
            <button type="button" onClick={event => { event.stopPropagation(); onArchive() }}>{memory.archived ? '恢复' : '归档'}</button>
          </div>
        </button>
      </article>
    </SwipeRow>
  )
}

function MemoryDetailSheet({
  memory,
  onClose,
  onEdit,
  onPin,
  onArchive,
  onDelete,
  onOpenChat,
}: {
  memory: MemoryItem | null
  onClose(): void
  onEdit(memory: MemoryItem): void
  onPin(memory: MemoryItem): void
  onArchive(memory: MemoryItem): void
  onDelete(memory: MemoryItem): void
  onOpenChat(chatId: string): void
}) {
  return (
    <Sheet
      open={Boolean(memory)}
      onClose={onClose}
      title={memory ? TYPE_LABELS[memory.type] : undefined}
      subtitle={memory ? `${isAutoMemory(memory) ? '自动提取' : '手动记录'} · 更新于 ${formatDateTime(memory.updatedAt)}` : undefined}
      size="medium"
      footer={memory ? (
        <div className="tavern-sheet-actions">
          <Button variant="secondary" full icon={<Pencil size={16} />} onClick={() => onEdit(memory)}>编辑</Button>
          <Button variant="secondary" full icon={memory.pinned ? <PinOff size={16} /> : <Pin size={16} />} onClick={() => onPin(memory)}>
            {memory.pinned ? '取消固定' : '固定'}
          </Button>
        </div>
      ) : undefined}
    >
      {memory ? (
        <div className="tavern-memory-detail">
          <p className="tavern-memory-detail-content">{memory.content}</p>
          <dl className="tavern-definition-list">
            <div><dt>类型</dt><dd>{TYPE_LABELS[memory.type]}</dd></div>
            <div><dt>重要性</dt><dd>{memory.importance}%</dd></div>
            <div><dt>状态</dt><dd>{memory.archived ? '已归档' : memory.pinned ? '已固定' : '正常'}</dd></div>
            <div><dt>来源</dt><dd>{memory.sourceChatId ? '会话提取' : '手动记录'}</dd></div>
            <div><dt>日期</dt><dd>{formatDate(memory.createdAt)}</dd></div>
          </dl>
          {memory.keywords.length ? (
            <div className="tavern-tag-list">
              {memory.keywords.map(keyword => <span key={keyword} className="tavern-chip">{keyword}</span>)}
            </div>
          ) : null}
          {memory.sourceChatId ? (
            <Button
              variant="secondary"
              full
              onClick={() => {
                const chatId = memory.sourceChatId
                if (chatId) onOpenChat(chatId)
              }}
            >
              打开来源会话
            </Button>
          ) : null}
          <div className="tavern-sheet-actions">
            <Button variant="secondary" full icon={memory.archived ? <ArchiveRestore size={16} /> : <Archive size={16} />} onClick={() => onArchive(memory)}>
              {memory.archived ? '恢复记忆' : '归档记忆'}
            </Button>
            <Button variant="danger" full icon={<Trash2 size={16} />} onClick={() => onDelete(memory)}>删除</Button>
          </div>
        </div>
      ) : null}
    </Sheet>
  )
}

export function MemoryEditorView({
  memory,
  onBack,
  onSaved,
}: {
  memory?: MemoryItem
  onBack(): void
  onSaved(memory: MemoryItem): void
}) {
  const runtime = useMobileRuntime()
  const toast = useToast()
  const [value, setValue] = useState<MemoryInput>(() => memory
    ? {
      id: memory.id,
      type: memory.type,
      content: memory.content,
      keywords: [...memory.keywords],
      importance: memory.importance,
      pinned: memory.pinned,
      archived: memory.archived,
      characterId: memory.characterId,
      sourceChatId: memory.sourceChatId,
      sourceNodeIds: [...memory.sourceNodeIds],
    }
    : {
      type: 'fact',
      content: '',
      keywords: [],
      importance: 50,
      pinned: false,
      archived: false,
      characterId: null,
      sourceChatId: null,
      sourceNodeIds: [],
    })
  const [initial] = useState(() => JSON.stringify(memory ?? {
    type: 'fact', content: '', keywords: [], importance: 50, pinned: false, archived: false, characterId: null, sourceChatId: null,
  }))
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const dirty = JSON.stringify(value) !== initial
  const guard = useUnsavedBack(`memory-editor-${memory?.id ?? 'new'}`, dirty, onBack)

  const save = async () => {
    if (!value.content.trim()) {
      setError('请输入记忆内容')
      return
    }
    setSaving(true)
    setError('')
    try {
      const result = await mobileApi.saveMemory({ ...value, id: memory?.id, content: value.content.trim() })
      await runtime.refreshLibrary()
      toast.show(memory ? '记忆已更新' : '记忆已创建', 'success')
      if (result.item ?? result.value) onSaved((result.item ?? result.value) as MemoryItem)
      else onBack()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : '保存失败')
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="tavern-fullscreen">
      <PageHeader
        title={memory ? '编辑记忆' : '新建记忆'}
        back={guard.requestBack}
        action={<Button size="sm" variant="primary" busy={saving} onClick={() => void save()}>保存</Button>}
      />
      <div className="tavern-fullscreen-scroll">
        <div className="tavern-form">
          <section className="tavern-form-section">
            <div className="tavern-form-fields">
              <label className="tavern-field">
                <span className="tavern-field-label">记忆内容 *</span>
                <textarea
                  className={cx('tavern-textarea', error && !value.content.trim() && 'is-invalid')}
                  rows={6}
                  maxLength={8000}
                  value={value.content}
                  placeholder="例如：用户喜欢简短、直接的回答。"
                  onChange={event => setValue(current => ({ ...current, content: event.target.value }))}
                />
                {error && !value.content.trim() ? <span className="tavern-field-error">{error}</span> : null}
              </label>
              <div className="tavern-field-grid">
                <SelectField label="记忆类型" value={value.type ?? 'fact'} onChange={next => setValue(current => ({ ...current, type: next as MemoryType }))}>
                  {(Object.keys(TYPE_LABELS) as MemoryType[]).map(type => (
                    <option key={type} value={type}>{TYPE_LABELS[type]}</option>
                  ))}
                </SelectField>
                <NumberField
                  label="重要性 %"
                  value={value.importance ?? 50}
                  min={0}
                  max={100}
                  onChange={next => setValue(current => ({ ...current, importance: Math.max(0, Math.min(100, next ?? 50)) }))}
                />
              </div>
              <ChipInput
                label="关键词"
                value={value.keywords ?? []}
                onChange={keywords => setValue(current => ({ ...current, keywords }))}
                hint="用于检索与匹配相关记忆"
              />
              <div className="tavern-toggle-group">
                <div className="tavern-toggle-row">
                  <div className="tavern-toggle-copy"><strong>固定记忆</strong><span>固定后优先保留在上下文中</span></div>
                  <Toggle checked={value.pinned ?? false} label="固定记忆" onChange={next => setValue(current => ({ ...current, pinned: next }))} />
                </div>
                <div className="tavern-toggle-row">
                  <div className="tavern-toggle-copy"><strong>归档记忆</strong><span>归档后不参与日常检索</span></div>
                  <Toggle checked={value.archived ?? false} label="归档记忆" onChange={next => setValue(current => ({ ...current, archived: next }))} />
                </div>
              </div>
            </div>
          </section>
          {error && value.content.trim() ? <p className="tavern-form-error" role="alert">{error}</p> : null}
          <div className="tavern-form-footer">
            <Button variant="secondary" full onClick={guard.requestBack}>取消</Button>
            <Button variant="primary" full busy={saving} onClick={() => void save()}>保存记忆</Button>
          </div>
        </div>
      </div>
      <ConfirmSheet
        open={guard.confirmOpen}
        title="放弃未保存的修改？"
        message="返回后，本次记忆修改将不会保留。"
        confirmLabel="放弃修改"
        cancelLabel="继续编辑"
        onConfirm={guard.confirmDiscard}
        onClose={guard.cancelDiscard}
      />
    </div>
  )
}
