import { useCallback, useEffect, useId, useRef, useState } from 'react'
import type {
  PointerEvent as ReactPointerEvent,
  ReactNode,
} from 'react'
import {
  Button,
  Sheet,
  TextArea,
  Toggle,
  cx,
  haptic,
} from '../ui'

export function formatDate(value?: string | null): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return new Intl.DateTimeFormat('zh-CN', {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
  }).format(date)
}

export function formatDateTime(value?: string | null): string {
  if (!value) return '—'
  const date = new Date(value)
  if (Number.isNaN(date.getTime())) return '—'
  return new Intl.DateTimeFormat('zh-CN', {
    month: 'short',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  }).format(date)
}

export function newLocalId(prefix: string): string {
  const random = typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 12)}`
  return `${prefix}_${random.replace(/-/g, '')}`
}

export function downloadBytes(filename: string, bytes: Uint8Array, mime: string): void {
  const blob = new Blob([bytes as unknown as BlobPart], { type: mime })
  const url = URL.createObjectURL(blob)
  const anchor = document.createElement('a')
  anchor.href = url
  anchor.download = filename
  anchor.rel = 'noopener'
  document.body.appendChild(anchor)
  anchor.click()
  anchor.remove()
  window.setTimeout(() => URL.revokeObjectURL(url), 1500)
}

export function downloadText(filename: string, text: string, mime = 'application/json'): void {
  downloadBytes(filename, new TextEncoder().encode(text), mime)
}

export async function readFileBytes(file: File): Promise<Uint8Array> {
  return new Uint8Array(await file.arrayBuffer())
}

export async function readFileText(file: File): Promise<string> {
  return new TextDecoder('utf-8').decode(await file.arrayBuffer())
}

function loadImage(source: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const image = new Image()
    image.decoding = 'async'
    image.onload = () => resolve(image)
    image.onerror = () => reject(new Error('无法读取图片'))
    image.src = source
  })
}

export async function compressImageFile(
  file: File,
  maxWidth = 768,
  maxHeight = 1024,
): Promise<string> {
  if (!file.type.startsWith('image/')) throw new Error('请选择图片文件')
  if (file.size > 8 * 1024 * 1024) throw new Error('图片不能超过 8 MB')
  const objectUrl = URL.createObjectURL(file)
  try {
    const image = await loadImage(objectUrl)
    if (!image.naturalWidth || !image.naturalHeight) throw new Error('图片尺寸无效')
    const scale = Math.min(1, maxWidth / image.naturalWidth, maxHeight / image.naturalHeight)
    const width = Math.max(1, Math.round(image.naturalWidth * scale))
    const height = Math.max(1, Math.round(image.naturalHeight * scale))
    const canvas = document.createElement('canvas')
    canvas.width = width
    canvas.height = height
    const context = canvas.getContext('2d')
    if (!context) throw new Error('无法处理图片')
    context.fillStyle = '#ffffff'
    context.fillRect(0, 0, width, height)
    context.drawImage(image, 0, 0, width, height)
    return canvas.toDataURL('image/jpeg', 0.86)
  } finally {
    URL.revokeObjectURL(objectUrl)
  }
}

function isPngBytes(bytes: Uint8Array): boolean {
  const signature = [137, 80, 78, 71, 13, 10, 26, 10]
  return bytes.length >= signature.length && signature.every((byte, index) => bytes[index] === byte)
}

export async function fetchImageAsPng(url: string): Promise<Uint8Array | null> {
  try {
    const response = await fetch(url, { credentials: 'same-origin', cache: 'no-store' })
    if (!response.ok) return null
    const bytes = new Uint8Array(await response.arrayBuffer())
    if (!bytes.length) return null
    if (isPngBytes(bytes)) return bytes
    const blob = new Blob([bytes as unknown as BlobPart], { type: response.headers.get('content-type') || 'image/jpeg' })
    const objectUrl = URL.createObjectURL(blob)
    try {
      const image = await loadImage(objectUrl)
      const canvas = document.createElement('canvas')
      canvas.width = Math.max(1, image.naturalWidth)
      canvas.height = Math.max(1, image.naturalHeight)
      const context = canvas.getContext('2d')
      if (!context) return null
      context.drawImage(image, 0, 0)
      const pngBlob = await new Promise<Blob | null>(resolve => canvas.toBlob(resolve, 'image/png'))
      return pngBlob ? new Uint8Array(await pngBlob.arrayBuffer()) : null
    } finally {
      URL.revokeObjectURL(objectUrl)
    }
  } catch {
    return null
  }
}

export function parseListText(text: string): string[] {
  return text
    .split(/[,，\n]/)
    .map(item => item.trim())
    .filter(Boolean)
}

export function estimateTokens(text: string): number {
  if (!text) return 0
  const cjk = (text.match(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) ?? []).length
  const rest = text.replace(/[\u3400-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, ' ')
  const words = rest.trim() ? rest.trim().split(/\s+/).length : 0
  return Math.max(1, cjk + Math.ceil(words * 1.3) + Math.ceil(rest.replace(/\s+/g, '').length * 0.25))
}

export function useUnsavedBack(
  id: string,
  dirty: boolean,
  onBack: () => void,
) {
  const [confirmOpen, setConfirmOpen] = useState(false)
  const dirtyRef = useRef(dirty)
  dirtyRef.current = dirty
  const onBackRef = useRef(onBack)
  onBackRef.current = onBack
  const marker = `ofm-tavern-layer:${id}`

  const ensureMarker = useCallback(() => {
    const state = window.history.state && typeof window.history.state === 'object'
      ? window.history.state as Record<string, unknown>
      : {}
    if (state.__ofmTavernLayer !== marker) {
      window.history.pushState({ ...state, __ofmTavernLayer: marker }, '')
    }
  }, [marker])

  useEffect(() => {
    ensureMarker()
    const pop = () => {
      const state = window.history.state as Record<string, unknown> | null
      if (state?.__ofmTavernLayer === marker) return
      if (dirtyRef.current) setConfirmOpen(true)
      else onBackRef.current()
    }
    window.addEventListener('popstate', pop)
    return () => {
      window.removeEventListener('popstate', pop)
      const state = window.history.state as Record<string, unknown> | null
      if (state?.__ofmTavernLayer === marker) window.history.back()
    }
  }, [ensureMarker, marker])

  const requestBack = useCallback(() => {
    if (dirtyRef.current) setConfirmOpen(true)
    else onBackRef.current()
  }, [])

  const cancelDiscard = useCallback(() => {
    setConfirmOpen(false)
    ensureMarker()
  }, [ensureMarker])

  const confirmDiscard = useCallback(() => {
    setConfirmOpen(false)
    onBackRef.current()
  }, [])

  return { requestBack, confirmOpen, cancelDiscard, confirmDiscard }
}

export function ConfirmSheet({
  open,
  title,
  message,
  confirmLabel = '删除',
  cancelLabel = '取消',
  danger = true,
  busy = false,
  onConfirm,
  onClose,
}: {
  open: boolean
  title: string
  message?: string
  confirmLabel?: string
  cancelLabel?: string
  danger?: boolean
  busy?: boolean
  onConfirm(): void
  onClose(): void
}) {
  return (
    <Sheet
      open={open}
      onClose={onClose}
      title={title}
      size="auto"
      dismissible={!busy}
      footer={(
        <div className="tavern-sheet-actions">
          <Button variant="secondary" full onClick={onClose} disabled={busy}>{cancelLabel}</Button>
          <Button variant={danger ? 'danger' : 'primary'} full busy={busy} onClick={onConfirm}>{confirmLabel}</Button>
        </div>
      )}
    >
      {message ? <p className="tavern-sheet-message">{message}</p> : null}
    </Sheet>
  )
}

export function ChipInput({
  label,
  value,
  onChange,
  placeholder,
  hint,
  maxItems = 64,
  maxLength = 200,
}: {
  label: string
  value: string[]
  onChange(next: string[]): void
  placeholder?: string
  hint?: string
  maxItems?: number
  maxLength?: number
}) {
  const id = useId()
  const [text, setText] = useState('')
  const add = (raw: string) => {
    const tokens = parseListText(raw)
    if (!tokens.length) return
    const next = [...value]
    for (const token of tokens) {
      const clean = token.slice(0, maxLength)
      if (clean && !next.includes(clean) && next.length < maxItems) next.push(clean)
    }
    onChange(next)
    setText('')
  }
  return (
    <div className="tavern-field">
      <label className="tavern-field-label" htmlFor={id}>{label}</label>
      <div className="tavern-chip-input">
        {value.map(token => (
          <span key={token} className="tavern-chip tavern-chip--editable">
            <span>{token}</span>
            <button
              type="button"
              className="tavern-chip-remove"
              aria-label={`移除 ${token}`}
              onClick={() => onChange(value.filter(item => item !== token))}
            >
              ×
            </button>
          </span>
        ))}
        <input
          id={id}
          className="tavern-chip-input-field"
          value={text}
          placeholder={placeholder ?? '输入后按回车或逗号添加'}
          onChange={event => setText(event.target.value)}
          onKeyDown={event => {
            if (event.key === 'Enter' || event.key === ',' || event.key === '，') {
              event.preventDefault()
              add(text)
            } else if (event.key === 'Backspace' && !text && value.length) {
              onChange(value.slice(0, -1))
            }
          }}
          onBlur={() => add(text)}
        />
      </div>
      {hint ? <span className="tavern-field-hint">{hint}</span> : null}
    </div>
  )
}

export function ToggleRow({
  label,
  hint,
  checked,
  onChange,
  disabled = false,
}: {
  label: string
  hint?: string
  checked: boolean
  onChange(next: boolean): void
  disabled?: boolean
}) {
  return (
    <div className="tavern-toggle-row">
      <div className="tavern-toggle-copy">
        <strong>{label}</strong>
        {hint ? <span>{hint}</span> : null}
      </div>
      <Toggle checked={checked} onChange={onChange} label={label} disabled={disabled} />
    </div>
  )
}

export function SelectField({
  label,
  value,
  onChange,
  children,
  hint,
}: {
  label: string
  value: string
  onChange(next: string): void
  children: ReactNode
  hint?: string
}) {
  const id = useId()
  return (
    <label className="tavern-field" htmlFor={id}>
      <span className="tavern-field-label">{label}</span>
      <select id={id} className="tavern-select" value={value} onChange={event => onChange(event.target.value)}>
        {children}
      </select>
      {hint ? <span className="tavern-field-hint">{hint}</span> : null}
    </label>
  )
}

export function useLongPress(onLongPress: () => void, delay = 500) {
  const timer = useRef<number | null>(null)
  const origin = useRef({ x: 0, y: 0 })
  const fired = useRef(false)
  const callback = useRef(onLongPress)
  callback.current = onLongPress
  const clear = () => {
    if (timer.current !== null) {
      window.clearTimeout(timer.current)
      timer.current = null
    }
  }
  useEffect(() => clear, [])
  return {
    handlers: {
      onPointerDown(event: ReactPointerEvent<HTMLElement>) {
        if (event.button !== 0) return
        fired.current = false
        origin.current = { x: event.clientX, y: event.clientY }
        clear()
        timer.current = window.setTimeout(() => {
          timer.current = null
          fired.current = true
          haptic(14)
          callback.current()
        }, delay)
      },
      onPointerMove(event: ReactPointerEvent<HTMLElement>) {
        if (timer.current === null) return
        if (Math.hypot(event.clientX - origin.current.x, event.clientY - origin.current.y) > 10) clear()
      },
      onPointerUp: clear,
      onPointerCancel: clear,
      onContextMenu(event: React.MouseEvent<HTMLElement>) {
        event.preventDefault()
        if (!fired.current) {
          fired.current = true
          callback.current()
        }
      },
    },
    consumeLongPress() {
      if (!fired.current) return false
      fired.current = false
      return true
    },
  }
}

export interface SwipeAction {
  label: string
  icon?: ReactNode
  danger?: boolean
  onSelect(): void
}

export function SwipeRow({ children, actions }: { children: ReactNode; actions: SwipeAction[] }) {
  const [offset, setOffset] = useState(0)
  const width = actions.length <= 1 ? 80 : 96
  const drag = useRef<{
    pointerId: number
    startX: number
    startY: number
    startOffset: number
    axis: 'x' | 'y' | null
    moved: boolean
  } | null>(null)
  const suppressClick = useRef(false)

  const down = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (event.button !== 0) return
    suppressClick.current = false
    drag.current = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      startOffset: offset,
      axis: null,
      moved: false,
    }
  }
  const move = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = drag.current
    if (!state || state.pointerId !== event.pointerId) return
    const dx = event.clientX - state.startX
    const dy = event.clientY - state.startY
    if (!state.axis && Math.hypot(dx, dy) > 6) state.axis = Math.abs(dx) > Math.abs(dy) ? 'x' : 'y'
    if (state.axis !== 'x') return
    state.moved = true
    if (!event.currentTarget.hasPointerCapture(event.pointerId)) {
      event.currentTarget.setPointerCapture(event.pointerId)
    }
    setOffset(Math.max(-width, Math.min(0, state.startOffset + dx)))
  }
  const up = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = drag.current
    if (!state || state.pointerId !== event.pointerId) return
    drag.current = null
    if (state.moved) {
      suppressClick.current = true
      setOffset(prev => prev < -width * 0.35 ? -width : 0)
    }
  }

  return (
    <div
      className="tavern-swipe"
      onPointerDown={down}
      onPointerMove={move}
      onPointerUp={up}
      onPointerCancel={up}
    >
      <div
        className="tavern-swipe-actions"
        style={{ width }}
        aria-hidden={offset === 0}
      >
        {actions.map(action => (
          <button
            key={action.label}
            type="button"
            tabIndex={offset === 0 ? -1 : 0}
            className={cx('tavern-swipe-action', action.danger && 'is-danger')}
            onClick={event => {
              event.stopPropagation()
              setOffset(0)
              action.onSelect()
            }}
          >
            {action.icon}
            <span>{action.label}</span>
          </button>
        ))}
      </div>
      <div
        className="tavern-swipe-content"
        style={{ transform: `translate3d(${offset}px, 0, 0)` }}
        onClickCapture={event => {
          if (suppressClick.current) {
            event.preventDefault()
            event.stopPropagation()
            suppressClick.current = false
            return
          }
          if (offset !== 0) {
            event.preventDefault()
            event.stopPropagation()
            setOffset(0)
          }
        }}
      >
        {children}
      </div>
    </div>
  )
}

export function FormSection({
  title,
  description,
  children,
}: {
  title: string
  description?: string
  children: ReactNode
}) {
  return (
    <section className="tavern-form-section">
      <div className="tavern-form-section-head">
        <h2>{title}</h2>
        {description ? <p>{description}</p> : null}
      </div>
      <div className="tavern-form-fields">{children}</div>
    </section>
  )
}

export function Field({ label, hint, children }: { label: string; hint?: string; children: ReactNode }) {
  return (
    <div className="tavern-field">
      <span className="tavern-field-label">{label}</span>
      {children}
      {hint ? <span className="tavern-field-hint">{hint}</span> : null}
    </div>
  )
}

export function TextAreaField({
  label,
  hint,
  value,
  onChange,
  rows = 4,
  maxLength,
  placeholder,
}: {
  label: string
  hint?: string
  value: string
  onChange(next: string): void
  rows?: number
  maxLength?: number
  placeholder?: string
}) {
  return (
    <TextArea
      label={label}
      hint={hint}
      value={value}
      rows={rows}
      maxLength={maxLength}
      placeholder={placeholder}
      onChange={event => onChange(event.target.value)}
    />
  )
}

export function NumberField({
  label,
  value,
  onChange,
  min,
  max,
  step = 1,
  hint,
}: {
  label: string
  value: number | null
  onChange(next: number | null): void
  min?: number
  max?: number
  step?: number
  hint?: string
}) {
  return (
    <label className="tavern-field">
      <span className="tavern-field-label">{label}</span>
      <input
        className="tavern-input"
        type="number"
        inputMode="decimal"
        min={min}
        max={max}
        step={step}
        value={value === null ? '' : value}
        onChange={event => {
          const raw = event.target.value
          if (raw === '') {
            onChange(null)
            return
          }
          const parsed = Number(raw)
          onChange(Number.isFinite(parsed) ? parsed : null)
        }}
      />
      {hint ? <span className="tavern-field-hint">{hint}</span> : null}
    </label>
  )
}
