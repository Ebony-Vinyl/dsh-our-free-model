import {
  Archive,
  Check,
  ClockArrowUp,
  LoaderCircle,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  Trash,
  X,
} from 'lucide-react'
import { createPortal } from 'react-dom'
import { useEffect, useMemo, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import { mobileApi } from '../api'
import type { ChatListRow } from '../types'
import { Button, EmptyState, IconButton, Sheet, Skeleton, cx, haptic } from '../ui'
import { formatDateGroup } from './chatUtils'

interface HistoryDrawerProps {
  open: boolean
  onClose(): void
  activeId: string | null
  refreshKey: number
  online: boolean
  text(zh: string, en: string): string
  onSelect(id: string): void
  onNew(): void
  onChanged(): void
  onToast(message: string, tone?: 'neutral' | 'success' | 'danger'): void
}

export function HistoryDrawer({
  open,
  onClose,
  activeId,
  refreshKey,
  online,
  text,
  onSelect,
  onNew,
  onChanged,
  onToast,
}: HistoryDrawerProps) {
  const [query, setQuery] = useState('')
  const [rows, setRows] = useState<ChatListRow[]>([])
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState('')
  const [menuRow, setMenuRow] = useState<ChatListRow | null>(null)
  const [showArchived, setShowArchived] = useState(false)
  const [renameRow, setRenameRow] = useState<ChatListRow | null>(null)
  const [renameValue, setRenameValue] = useState('')
  const [deleteRow, setDeleteRow] = useState<ChatListRow | null>(null)
  const [busyId, setBusyId] = useState('')
  const [touchStart, setTouchStart] = useState<{ x: number; y: number } | null>(null)
  const [longPressed, setLongPressed] = useState(false)
  const requestRef = useRef<AbortController | null>(null)
  const longPressRef = useRef<number | undefined>(undefined)

  const load = (search: string, signal: AbortSignal) => {
    setLoading(true)
    setError('')
    return mobileApi.chats({ q: search.trim() || undefined, archived: showArchived }, signal)
      .then(value => {
        if (signal.aborted) return
        setRows(value.chats)
      })
      .catch(reason => {
        if (signal.aborted) return
        setError(reason instanceof Error ? reason.message : text('无法加载会话', 'Unable to load chats'))
      })
      .finally(() => {
        if (!signal.aborted) setLoading(false)
      })
  }

  useEffect(() => {
    if (!open) return
    requestRef.current?.abort()
    const controller = new AbortController()
    requestRef.current = controller
    const timer = window.setTimeout(() => { void load(query, controller.signal) }, query ? 220 : 0)
    return () => {
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [open, query, refreshKey, showArchived])

  useEffect(() => {
    if (!open) {
      setMenuRow(null)
      setRenameRow(null)
      setDeleteRow(null)
      setQuery('')
      setShowArchived(false)
    }
  }, [open])

  const groups = useMemo(() => {
    const locale = document.documentElement.lang?.startsWith('en') ? 'en' : 'zh'
    const map = new Map<string, ChatListRow[]>()
    for (const row of rows) {
      const key = row.pinned ? (locale === 'en' ? 'Pinned' : '已置顶') : formatDateGroup(row.lastMessageAt || row.updatedAt, locale)
      const list = map.get(key) ?? []
      list.push(row)
      map.set(key, list)
    }
    return Array.from(map.entries())
  }, [rows])

  const patchRow = async (row: ChatListRow, patch: Partial<ChatListRow>) => {
    if (!online) {
      onToast(text('当前离线，无法修改会话', 'Offline — cannot update chat'), 'danger')
      return
    }
    setBusyId(row.id)
    try {
      if (patch.archived !== undefined) await mobileApi.patchChat(row.id, { archived: patch.archived })
      else if (patch.pinned !== undefined) await mobileApi.patchChat(row.id, { pinned: patch.pinned })
      onChanged()
      await load(query, new AbortController().signal)
      onToast(patch.archived ? text('已归档', 'Archived') : patch.pinned ? text('已置顶', 'Pinned') : text('已取消置顶', 'Unpinned'), 'success')
    } catch (reason) {
      onToast(reason instanceof Error ? reason.message : text('操作失败', 'Action failed'), 'danger')
    } finally {
      setBusyId('')
    }
  }

  const saveRename = async () => {
    const row = renameRow
    const title = renameValue.trim()
    if (!row || !title) return
    setBusyId(row.id)
    try {
      await mobileApi.patchChat(row.id, { title })
      setRenameRow(null)
      onChanged()
      await load(query, new AbortController().signal)
      onToast(text('已重命名', 'Renamed'), 'success')
    } catch (reason) {
      onToast(reason instanceof Error ? reason.message : text('重命名失败', 'Rename failed'), 'danger')
    } finally {
      setBusyId('')
    }
  }

  const confirmDelete = async () => {
    const row = deleteRow
    if (!row) return
    setBusyId(row.id)
    try {
      await mobileApi.deleteChat(row.id)
      setDeleteRow(null)
      setRows(current => current.filter(item => item.id !== row.id))
      onChanged()
      if (activeId === row.id) onNew()
      onToast(text('会话已删除', 'Chat deleted'), 'success')
    } catch (reason) {
      onToast(reason instanceof Error ? reason.message : text('删除失败', 'Delete failed'), 'danger')
    } finally {
      setBusyId('')
    }
  }

  const rowMenu = (row: ChatListRow) => {
    haptic(10)
    setLongPressed(true)
    window.setTimeout(() => setLongPressed(false), 350)
    setMenuRow(row)
  }

  const startPress = (event: ReactPointerEvent<HTMLButtonElement>, row: ChatListRow) => {
    setTouchStart({ x: event.clientX, y: event.clientY })
    window.clearTimeout(longPressRef.current)
    longPressRef.current = window.setTimeout(() => rowMenu(row), 480)
  }
  const movePress = (event: ReactPointerEvent<HTMLButtonElement>) => {
    if (!touchStart) return
    if (Math.hypot(event.clientX - touchStart.x, event.clientY - touchStart.y) > 10) {
      window.clearTimeout(longPressRef.current)
      setTouchStart(null)
    }
  }
  const endPress = () => {
    window.clearTimeout(longPressRef.current)
    setTouchStart(null)
  }

  return createPortal(
    <>
      <div className={cx('mc-drawer-layer', open && 'is-open')} aria-hidden={!open}>
        <button type="button" className="mc-drawer-backdrop" tabIndex={-1} aria-label={text('关闭历史', 'Close history')} onClick={onClose} />
        <aside className="mc-drawer" role="dialog" aria-modal="true" aria-label={text('历史会话', 'Chat history')} aria-hidden={!open}>
          <div className="mc-drawer-head">
            <div className="mc-drawer-brand">
              <span className="mc-drawer-wordmark">OFM</span>
              <span>{text('对话历史', 'Chats')}</span>
            </div>
            <IconButton label={text('关闭', 'Close')} onClick={onClose}><X size={20} /></IconButton>
          </div>
          <button type="button" className="mc-new-chat" onClick={() => { haptic(6); onNew(); onClose() }}>
            <Plus size={17} />
            <span>{text('新建对话', 'New chat')}</span>
          </button>
          <label className="mc-drawer-search">
            <Search size={17} aria-hidden="true" />
            <input
              value={query}
              onChange={event => setQuery(event.target.value)}
              placeholder={text('搜索会话', 'Search chats')}
              aria-label={text('搜索会话', 'Search chats')}
            />
            {query ? <button type="button" aria-label={text('清空', 'Clear')} onClick={() => setQuery('')}><X size={14} /></button> : null}
          </label>
          <div className="mc-drawer-filters" role="tablist" aria-label={text('会话范围', 'Chat scope')}>
            <button type="button" role="tab" aria-selected={!showArchived} className={!showArchived ? 'is-selected' : undefined} onClick={() => setShowArchived(false)}>
              {text('全部会话', 'All chats')}
            </button>
            <button type="button" role="tab" aria-selected={showArchived} className={showArchived ? 'is-selected' : undefined} onClick={() => setShowArchived(true)}>
              {text('已归档', 'Archived')}
            </button>
          </div>
          <div className="mc-drawer-list">
            {loading && !rows.length ? (
              <div className="mc-history-skeleton" aria-label={text('加载中', 'Loading')}>
                {Array.from({ length: 7 }).map((_, index) => (
                  <div key={index} className="mc-history-skeleton-row">
                    <Skeleton width="72%" height={16} />
                    <Skeleton width="46%" height={12} />
                  </div>
                ))}
              </div>
            ) : error ? (
              <div className="mc-drawer-state" role="alert">
                <strong>{text('无法加载历史', 'Unable to load history')}</strong>
                <p>{error}</p>
                <Button variant="secondary" size="sm" onClick={() => { void load(query, new AbortController().signal) }}>{text('重试', 'Retry')}</Button>
              </div>
            ) : !rows.length ? (
              <EmptyState
                icon={<ClockArrowUp size={26} />}
                title={query ? text('没有匹配的会话', 'No matching chats') : text('还没有对话', 'No chats yet')}
                description={query ? text('尝试其他关键词', 'Try another keyword') : text('开始一段新的对话', 'Start a new conversation')}
              />
            ) : groups.map(([group, items]) => (
              <section key={group} className="mc-history-group">
                <h3>{group}</h3>
                {items.map(row => (
                  <div key={row.id} className={cx('mc-history-row', row.id === activeId && 'is-active')}>
                    <button
                      type="button"
                      className="mc-history-main"
                      onClick={() => { if (longPressed) return; haptic(5); onSelect(row.id); onClose() }}
                      onPointerDown={event => startPress(event, row)}
                      onPointerMove={movePress}
                      onPointerUp={endPress}
                      onPointerCancel={endPress}
                      onContextMenu={event => { event.preventDefault(); rowMenu(row) }}
                      disabled={busyId === row.id}
                    >
                      <span className="mc-history-title">
                        {row.pinned ? <Pin size={13} aria-label={text('已置顶', 'Pinned')} /> : null}
                        <strong>{row.title || text('新对话', 'New chat')}</strong>
                      </span>
                      <small>
                        {row.preview || text('暂无消息', 'No messages')}
                        {row.messageCount ? ` · ${row.messageCount}` : ''}
                      </small>
                    </button>
                    <button type="button" className="mc-history-more" aria-label={text('更多操作', 'More actions')} onClick={() => rowMenu(row)}>
                      {busyId === row.id ? <LoaderCircle size={16} className="m-spin" /> : <span>⋯</span>}
                    </button>
                  </div>
                ))}
              </section>
            ))}
          </div>
          <div className="mc-drawer-foot">
            <span>{rows.length} {text('个会话', 'chats')}</span>
            <span>{online ? text('已连接', 'Connected') : text('离线', 'Offline')}</span>
          </div>
        </aside>
      </div>

      <Sheet open={Boolean(menuRow)} onClose={() => setMenuRow(null)} title={menuRow?.title || text('会话操作', 'Chat actions')} size="auto">
        <div className="mc-action-list">
          <button type="button" onClick={() => { if (!menuRow) return; const row = menuRow; setMenuRow(null); void patchRow(row, { pinned: !row.pinned }) }}>
            {menuRow?.pinned ? <PinOff size={19} /> : <Pin size={19} />}
            <span>{menuRow?.pinned ? text('取消置顶', 'Unpin') : text('置顶', 'Pin')}</span>
          </button>
          <button type="button" onClick={() => { if (!menuRow) return; setRenameValue(menuRow.title); setRenameRow(menuRow); setMenuRow(null) }}>
            <Pencil size={19} />
            <span>{text('重命名', 'Rename')}</span>
          </button>
          <button type="button" onClick={() => { if (!menuRow) return; const row = menuRow; setMenuRow(null); void patchRow(row, { archived: !row.archived }) }}>
            <Archive size={19} />
            <span>{menuRow?.archived ? text('取消归档', 'Unarchive') : text('归档', 'Archive')}</span>
          </button>
          <button type="button" className="is-danger" onClick={() => { if (!menuRow) return; setDeleteRow(menuRow); setMenuRow(null) }}>
            <Trash size={19} />
            <span>{text('删除', 'Delete')}</span>
          </button>
        </div>
      </Sheet>

      <Sheet open={Boolean(renameRow)} onClose={() => setRenameRow(null)} title={text('重命名会话', 'Rename chat')} size="auto">
        <div className="mc-rename-form">
          <input
            value={renameValue}
            onChange={event => setRenameValue(event.target.value)}
            maxLength={200}
            autoFocus
            aria-label={text('会话标题', 'Chat title')}
            onKeyDown={event => { if (event.key === 'Enter' && !event.nativeEvent.isComposing) void saveRename() }}
          />
          <div className="mc-sheet-actions">
            <Button variant="secondary" onClick={() => setRenameRow(null)}>{text('取消', 'Cancel')}</Button>
            <Button disabled={!renameValue.trim() || busyId === renameRow?.id} onClick={() => void saveRename()}>{text('保存', 'Save')}</Button>
          </div>
        </div>
      </Sheet>

      <Sheet open={Boolean(deleteRow)} onClose={() => setDeleteRow(null)} title={text('删除会话？', 'Delete chat?')} size="auto">
        <div className="mc-confirm">
          <div className="mc-confirm-icon"><Trash size={22} /></div>
          <p>{text('此操作会永久删除该会话及其消息，无法撤销。', 'This permanently deletes the chat and its messages. This cannot be undone.')}</p>
          <strong>{deleteRow?.title}</strong>
          <div className="mc-sheet-actions">
            <Button variant="secondary" onClick={() => setDeleteRow(null)}>{text('取消', 'Cancel')}</Button>
            <Button variant="danger" disabled={busyId === deleteRow?.id} onClick={() => void confirmDelete()}>{text('删除', 'Delete')}</Button>
          </div>
        </div>
      </Sheet>
    </>,
    document.body,
  )
}
