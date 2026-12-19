import {
  Check,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Copy,
  LoaderCircle,
  Pencil,
  RefreshCw,
  RotateCcw,
  Trash,
  Volume2,
  VolumeX,
  X,
} from 'lucide-react'
import { createPortal } from 'react-dom'
import { memo, useEffect, useRef, useState } from 'react'
import type { PointerEvent as ReactPointerEvent } from 'react'
import type { BlobRef, ChatRecord, MessageNode, SourceCitation } from '../types'
import { cx, haptic } from '../ui'
import { MarkdownView } from './MarkdownView'
import {
  branchMap,
  copyText,
  formatTime,
  speakText,
  speechSynthesisAvailable,
  stopSpeaking,
} from './chatUtils'
import type { BranchInfo } from './chatUtils'

export type MessageMenuAction = 'copy' | 'edit' | 'regenerate' | 'continue' | 'speak' | 'branch' | 'delete'

function useLongPress(onOpen: (x: number, y: number) => void) {
  const timer = useRef<number | undefined>(undefined)
  const origin = useRef<{ x: number; y: number } | null>(null)
  const opened = useRef(false)
  const start = (event: ReactPointerEvent<HTMLElement>) => {
    if (event.pointerType === 'mouse' && event.button !== 0) return
    origin.current = { x: event.clientX, y: event.clientY }
    opened.current = false
    window.clearTimeout(timer.current)
    timer.current = window.setTimeout(() => {
      opened.current = true
      haptic(12)
      onOpen(origin.current?.x ?? event.clientX, origin.current?.y ?? event.clientY)
    }, 480)
  }
  const move = (event: ReactPointerEvent<HTMLElement>) => {
    if (!origin.current) return
    if (Math.hypot(event.clientX - origin.current.x, event.clientY - origin.current.y) > 10) {
      window.clearTimeout(timer.current)
      origin.current = null
    }
  }
  const end = () => {
    window.clearTimeout(timer.current)
    origin.current = null
  }
  const consumeClick = () => opened.current
  return {
    onPointerDown: start,
    onPointerMove: move,
    onPointerUp: end,
    onPointerCancel: end,
    onContextMenu: (event: React.MouseEvent) => {
      event.preventDefault()
      haptic(10)
      onOpen(event.clientX, event.clientY)
    },
    consumeClick,
  }
}

function AttachmentStrip({ attachments, align = 'start' }: { attachments: BlobRef[]; align?: 'start' | 'end' }) {
  if (!attachments.length) return null
  return (
    <div className={`mc-attachments mc-attachments--${align}`}>
      {attachments.map(file => {
        const image = file.mime.startsWith('image/')
        return image ? (
          <a key={file.id} className="mc-attachment-thumb" href={`/api/management/mobile/blobs/${encodeURIComponent(file.id)}`} target="_blank" rel="noopener noreferrer" aria-label={file.name || 'Image attachment'}>
            <img src={`/api/management/mobile/blobs/${encodeURIComponent(file.id)}`} alt={file.name || 'Image attachment'} loading="lazy" decoding="async" />
          </a>
        ) : (
          <a key={file.id} className="mc-attachment-doc" href={`/api/management/mobile/blobs/${encodeURIComponent(file.id)}`} target="_blank" rel="noopener noreferrer">
            <span className="mc-doc-icon">FILE</span>
            <span className="mc-doc-copy">
              <strong>{file.name || 'Document'}</strong>
              <small>{Math.max(1, Math.round(file.size / 1024))} KB</small>
            </span>
          </a>
        )
      })}
    </div>
  )
}

function SourceCards({ sources }: { sources: SourceCitation[] }) {
  const [open, setOpen] = useState(false)
  if (!sources.length) return null
  return (
    <div className="mc-sources">
      <button type="button" className="mc-sources-toggle" onClick={() => setOpen(value => !value)} aria-expanded={open}>
        <span>{sources.length} sources</span>
        <ChevronRight size={15} className={open ? 'is-open' : undefined} />
      </button>
      {open ? (
        <div className="mc-source-cards">
          {sources.map(source => (
            <a key={`${source.index}-${source.url}`} className="mc-source-card" href={source.url} target="_blank" rel="noopener noreferrer">
              <span className="mc-source-index">{source.index}</span>
              <span className="mc-source-copy">
                <strong>{source.title || source.url}</strong>
                {source.snippet ? <small>{source.snippet}</small> : null}
                <small className="mc-source-url">{source.url.replace(/^https?:\/\//, '')}</small>
              </span>
            </a>
          ))}
        </div>
      ) : null}
    </div>
  )
}

function BranchSwitcher({
  branch,
  disabled,
  onSelect,
}: {
  branch?: BranchInfo
  disabled: boolean
  onSelect(nodeId: string): void
}) {
  if (!branch || branch.siblings.length <= 1) return null
  const previous = branch.siblings[(branch.index - 1 + branch.siblings.length) % branch.siblings.length]
  const next = branch.siblings[(branch.index + 1) % branch.siblings.length]
  return (
    <div className="mc-branch" role="group" aria-label="Message branches">
      <button type="button" disabled={disabled} aria-label="Previous branch" onClick={() => onSelect(previous.id)}>
        <ChevronLeft size={16} />
      </button>
      <span>{branch.index + 1}/{branch.siblings.length}</span>
      <button type="button" disabled={disabled} aria-label="Next branch" onClick={() => onSelect(next.id)}>
        <ChevronRight size={16} />
      </button>
    </div>
  )
}

interface MessageItemProps {
  chatId: string
  node: MessageNode
  branch?: BranchInfo
  isLast: boolean
  streaming: boolean
  busy: boolean
  speakingId: string | null
  onSelectBranch(nodeId: string): void
  onEdit(node: MessageNode, text: string): void
  onRegenerate(node: MessageNode): void
  onContinue(node: MessageNode): void
  onDelete(node: MessageNode): void
  onToast(message: string): void
  onSpeak(node: MessageNode): void
}

const MessageItem = memo(function MessageItem({
  node,
  branch,
  isLast,
  streaming,
  busy,
  speakingId,
  onSelectBranch,
  onEdit,
  onRegenerate,
  onContinue,
  onDelete,
  onToast,
  onSpeak,
}: MessageItemProps) {
  const [menuOpen, setMenuOpen] = useState(false)
  const [menuPos, setMenuPos] = useState({ x: 0, y: 0 })
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(node.content)
  const [copied, setCopied] = useState(false)
  const menuRef = useRef<HTMLDivElement>(null)
  const longPress = useLongPress((x, y) => {
    setMenuPos({ x, y })
    setMenuOpen(true)
  })
  const suppressClick = useRef(false)
  const captureLongPressClick = () => {
    if (!longPress.consumeClick()) return false
    suppressClick.current = true
    window.setTimeout(() => { suppressClick.current = false }, 80)
    return true
  }
  const canSpeak = node.role === 'assistant' && speechSynthesisAvailable()

  useEffect(() => {
    if (!menuOpen) return
    const close = (event: MouseEvent | TouchEvent) => {
      if (menuRef.current && !menuRef.current.contains(event.target as Node)) setMenuOpen(false)
    }
    const key = (event: KeyboardEvent) => { if (event.key === 'Escape') setMenuOpen(false) }
    document.addEventListener('pointerdown', close)
    window.addEventListener('keydown', key)
    return () => {
      document.removeEventListener('pointerdown', close)
      window.removeEventListener('keydown', key)
    }
  }, [menuOpen])

  useEffect(() => {
    if (!editing) setDraft(node.content)
  }, [editing, node.content])

  const doCopy = async () => {
    const ok = await copyText(node.content)
    if (ok) {
      setCopied(true)
      window.setTimeout(() => setCopied(false), 1400)
      onToast('已复制 / Copied')
    }
    setMenuOpen(false)
  }

  const action = (key: MessageMenuAction) => {
    setMenuOpen(false)
    if (key === 'copy') void doCopy()
    else if (key === 'edit') {
      setDraft(node.content)
      setEditing(true)
    } else if (key === 'regenerate') onRegenerate(node)
    else if (key === 'continue') onContinue(node)
    else if (key === 'speak') onSpeak(node)
    else if (key === 'branch' && branch && branch.siblings.length > 1) {
      const next = branch.siblings[(branch.index + 1) % branch.siblings.length]
      onSelectBranch(next.id)
    }
    else if (key === 'delete') onDelete(node)
  }

  const submitEdit = () => {
    const text = draft.trim()
    if (!text || busy) return
    setEditing(false)
    onEdit(node, text)
  }

  const positionStyle = typeof window !== 'undefined'
    ? {
        left: `${Math.min(Math.max(12, menuPos.x - 90), window.innerWidth - 208)}px`,
        top: `${Math.min(Math.max(12, menuPos.y - 20), window.innerHeight - 340)}px`,
      }
    : undefined

  const menu = menuOpen ? createPortal(
    <div ref={menuRef} className="mc-context-menu" style={positionStyle} role="menu">
      {node.role === 'user' ? (
        <>
          <button type="button" role="menuitem" onClick={() => action('copy')}><Copy size={17} />复制</button>
          <button type="button" role="menuitem" onClick={() => action('edit')} disabled={busy}><Pencil size={17} />编辑</button>
          <button type="button" role="menuitem" onClick={() => action('regenerate')} disabled={busy}><RefreshCw size={17} />重新生成</button>
          {branch && branch.siblings.length > 1 ? (
            <button type="button" role="menuitem" onClick={() => action('branch')} disabled={busy}><ChevronRight size={17} />切换分支</button>
          ) : null}
          <button type="button" role="menuitem" className="is-danger" onClick={() => action('delete')} disabled={busy}><Trash size={17} />删除</button>
        </>
      ) : (
        <>
          <button type="button" role="menuitem" onClick={() => action('copy')} disabled={!node.content}><Copy size={17} />复制</button>
          <button type="button" role="menuitem" onClick={() => action('regenerate')} disabled={busy}><RefreshCw size={17} />重新生成</button>
          {node.state === 'cancelled' || node.state === 'done' ? (
            <button type="button" role="menuitem" onClick={() => action('continue')} disabled={busy}><RotateCcw size={17} />继续生成</button>
          ) : null}
          {canSpeak && node.content ? (
            <button type="button" role="menuitem" onClick={() => action('speak')}><Volume2 size={17} />朗读</button>
          ) : null}
          {branch && branch.siblings.length > 1 ? (
            <button type="button" role="menuitem" onClick={() => action('branch')} disabled={busy}><ChevronRight size={17} />切换分支</button>
          ) : null}
          <button type="button" role="menuitem" className="is-danger" onClick={() => action('delete')} disabled={busy}><Trash size={17} />删除</button>
        </>
      )}
    </div>,
    document.body,
  ) : null

  if (node.role === 'user') {
    return (
      <article
        className={cx('mc-message mc-message--user', isLast && 'is-last')}
        data-message-id={node.id}
        aria-label={`用户消息 ${formatTime(node.createdAt)}`}
      >
        <AttachmentStrip attachments={node.attachments} align="end" />
        {editing ? (
          <div className="mc-edit-card">
            <textarea
              value={draft}
              onChange={event => setDraft(event.target.value)}
              aria-label="编辑消息"
              rows={3}
              autoFocus
              onKeyDown={event => {
                if (event.key === 'Escape') setEditing(false)
                if (event.key === 'Enter' && !event.shiftKey && !event.nativeEvent.isComposing) {
                  event.preventDefault()
                  submitEdit()
                }
              }}
            />
            <div className="mc-edit-actions">
              <button type="button" onClick={() => setEditing(false)}>取消</button>
              <button type="button" className="is-primary" disabled={!draft.trim() || busy} onClick={submitEdit}>发送</button>
            </div>
          </div>
        ) : (
          <div
            className="mc-user-bubble"
            {...longPress}
            onClick={event => {
              if (suppressClick.current || captureLongPressClick()) {
                event.preventDefault()
                event.stopPropagation()
              }
            }}
          >
            {node.content ? <span>{node.content}</span> : null}
          </div>
        )}
        <div className="mc-message-meta">
          <BranchSwitcher branch={branch} disabled={busy} onSelect={onSelectBranch} />
          <span className="mc-message-time">{formatTime(node.createdAt)}</span>
          <div className={cx('mc-message-actions', isLast && 'is-visible')}>
            <button type="button" aria-label="复制消息" onClick={() => void doCopy()}>
              {copied ? <Check size={16} /> : <Copy size={16} />}
            </button>
            <button type="button" aria-label="编辑消息" disabled={busy} onClick={() => { setDraft(node.content); setEditing(true) }}>
              <Pencil size={16} />
            </button>
            <button type="button" aria-label="更多操作" onClick={() => { setMenuPos({ x: window.innerWidth - 40, y: 180 }); setMenuOpen(true) }}>
              <span aria-hidden="true">⋯</span>
            </button>
          </div>
        </div>
        {menu}
      </article>
    )
  }

  const hasReasoning = node.reasoning && node.reasoning.trim()
  const waiting = streaming && !node.content && !hasReasoning
  return (
    <article
      className={cx('mc-message mc-message--assistant', isLast && 'is-last')}
      data-message-id={node.id}
      aria-label={`助手消息 ${formatTime(node.createdAt)}`}
    >
      {hasReasoning ? (
        <details className="mc-reasoning" open={streaming || undefined}>
          <summary><span>思考过程</span><ChevronRight size={15} /></summary>
          <div className="mc-reasoning-body">{node.reasoning}</div>
        </details>
      ) : null}
      {node.content ? (
        <div
          className="mc-assistant-body"
          {...longPress}
          onClick={event => {
            if (suppressClick.current || captureLongPressClick()) {
              event.preventDefault()
              event.stopPropagation()
            }
          }}
        >
          <MarkdownView content={node.content} sources={node.sources} />
        </div>
      ) : null}
      {waiting ? (
        <div className="mc-waiting" aria-label="正在生成">
          <span /><span /><span />
        </div>
      ) : null}
      {node.state === 'error' ? (
        <div className="mc-inline-error" role="alert">
          <CircleAlert size={16} />
          <span>{node.error?.message || '生成失败，请重试'}</span>
          <button type="button" disabled={busy} onClick={() => onRegenerate(node)}>
            <RotateCcw size={14} /> 重试
          </button>
        </div>
      ) : null}
      {node.state === 'cancelled' ? <div className="mc-message-note">已停止生成</div> : null}
      <SourceCards sources={node.sources} />
      <div className="mc-message-meta">
        <BranchSwitcher branch={branch} disabled={busy} onSelect={onSelectBranch} />
        <span className="mc-message-time">{formatTime(node.createdAt)}</span>
        <div className={cx('mc-message-actions', isLast && 'is-visible')}>
          {node.content ? (
            <button type="button" aria-label="复制回答" onClick={() => void doCopy()}>
              {copied ? <Check size={16} /> : <Copy size={16} />}
            </button>
          ) : null}
          {canSpeak && node.content ? (
            <button type="button" aria-label={speakingId === node.id ? '停止朗读' : '朗读回答'} aria-pressed={speakingId === node.id} onClick={() => onSpeak(node)}>
              {speakingId === node.id ? <VolumeX size={16} /> : <Volume2 size={16} />}
            </button>
          ) : null}
          <button type="button" aria-label="重新生成" disabled={busy} onClick={() => onRegenerate(node)}>
            <RefreshCw size={16} />
          </button>
          {isLast && node.state === 'cancelled' ? (
            <button type="button" aria-label="继续生成" disabled={busy} onClick={() => onContinue(node)}>
              <RotateCcw size={16} />
            </button>
          ) : null}
          <button type="button" aria-label="更多操作" onClick={() => { setMenuPos({ x: window.innerWidth - 40, y: 180 }); setMenuOpen(true) }}>
            <span aria-hidden="true">⋯</span>
          </button>
        </div>
      </div>
      {menu}
    </article>
  )
})

export interface MessageListProps {
  chat: ChatRecord
  path: MessageNode[]
  streaming: boolean
  statusMessage: string
  onSelectBranch(nodeId: string): void
  onEdit(node: MessageNode, text: string): void
  onRegenerate(node: MessageNode): void
  onContinue(node: MessageNode): void
  onDelete(node: MessageNode): void
  onToast(message: string): void
  onStickyChange(sticky: boolean): void
  scrollToBottomSignal: number
}

export function MessageList({
  chat,
  path,
  streaming,
  statusMessage,
  onSelectBranch,
  onEdit,
  onRegenerate,
  onContinue,
  onDelete,
  onToast,
  onStickyChange,
  scrollToBottomSignal,
}: MessageListProps) {
  const scrollRef = useRef<HTMLDivElement>(null)
  const contentRef = useRef<HTMLDivElement>(null)
  const stickyRef = useRef(true)
  const lastTopRef = useRef(0)
  const [showJump, setShowJump] = useState(false)
  const [speakingId, setSpeakingId] = useState<string | null>(null)
  const branches = branchMap(chat)

  const scrollToBottom = (smooth = false) => {
    const el = scrollRef.current
    if (!el) return
    el.scrollTo({ top: el.scrollHeight, behavior: smooth ? 'smooth' : 'auto' })
  }

  useEffect(() => {
    const el = scrollRef.current
    const content = contentRef.current
    if (!el || !content) return
    const observer = new ResizeObserver(() => {
      if (stickyRef.current) scrollToBottom(false)
    })
    observer.observe(content)
    observer.observe(el)
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    if (typeof window === 'undefined' || !window.visualViewport) return
    const viewport = window.visualViewport
    const follow = () => { if (stickyRef.current) scrollToBottom(false) }
    viewport.addEventListener('resize', follow)
    return () => viewport.removeEventListener('resize', follow)
  }, [])

  useEffect(() => {
    if (stickyRef.current) scrollToBottom(false)
  }, [path.length, path[path.length - 1]?.content, path[path.length - 1]?.reasoning, statusMessage])

  useEffect(() => {
    if (scrollToBottomSignal) {
      stickyRef.current = true
      setShowJump(false)
      onStickyChange(true)
      scrollToBottom(true)
    }
  }, [scrollToBottomSignal])

  useEffect(() => {
    if (!path.length) stickyRef.current = true
  }, [chat.id])

  useEffect(() => {
    const el = scrollRef.current
    if (el) lastTopRef.current = el.scrollTop
  }, [chat.id])

  useEffect(() => () => stopSpeaking(), [chat.id])

  const onScroll = () => {
    const el = scrollRef.current
    if (!el) return
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight
    const nearBottom = distance < 40
    if (nearBottom) {
      stickyRef.current = true
      onStickyChange(true)
    } else if (el.scrollTop < lastTopRef.current) {
      stickyRef.current = false
      onStickyChange(false)
    }
    lastTopRef.current = el.scrollTop
    setShowJump(!nearBottom)
  }

  const handleSpeak = (node: MessageNode) => {
    if (speakingId === node.id) {
      stopSpeaking()
      setSpeakingId(null)
      return
    }
    const ok = speakText(node.content, () => setSpeakingId(null))
    if (ok) setSpeakingId(node.id)
    else onToast('当前浏览器不支持朗读 / Speech unavailable')
  }

  return (
    <div className="mc-message-region">
      <div className="mc-message-scroll" ref={scrollRef} onScroll={onScroll}>
        <div className="mc-message-column" ref={contentRef}>
          {path.map((node, index) => (
            <MessageItem
              key={node.id}
              chatId={chat.id}
              node={node}
              branch={branches.get(node.id)}
              isLast={index === path.length - 1}
              streaming={streaming && index === path.length - 1 && node.role === 'assistant'}
              busy={streaming}
              speakingId={speakingId}
            onSelectBranch={nodeId => {
              if (!streaming) onSelectBranch(nodeId)
            }}
              onEdit={onEdit}
              onRegenerate={onRegenerate}
              onContinue={onContinue}
              onDelete={onDelete}
              onToast={onToast}
              onSpeak={handleSpeak}
            />
          ))}
          {streaming && statusMessage ? (
            <div className="mc-stream-status" role="status" aria-live="polite">
              <LoaderCircle size={15} className="m-spin" />
              <span>{statusMessage}</span>
            </div>
          ) : null}
        </div>
      </div>
      {showJump ? (
        <button
          type="button"
          className="mc-jump-bottom"
          aria-label="回到最新消息"
          onClick={() => {
            stickyRef.current = true
            onStickyChange(true)
            scrollToBottom(true)
          }}
        >
          <span>↓</span>
        </button>
      ) : null}
    </div>
  )
}
