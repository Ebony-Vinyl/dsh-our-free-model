import {
  ArrowLeft,
  Check,
  ChevronRight,
  CircleAlert,
  LoaderCircle,
  RefreshCw,
  X,
} from 'lucide-react'
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react'
import { Component } from 'react'
import type {
  ButtonHTMLAttributes,
  CSSProperties,
  HTMLAttributes,
  InputHTMLAttributes,
  PointerEvent as ReactPointerEvent,
  ReactNode,
  TextareaHTMLAttributes,
} from 'react'

export const cx = (...values: Array<string | false | null | undefined>) => values.filter(Boolean).join(' ')

export function haptic(ms = 8) {
  try {
    if (document.documentElement.dataset.haptics === '0') return
    if (typeof navigator.vibrate === 'function' && window.matchMedia('(prefers-reduced-motion: no-preference)').matches) {
      navigator.vibrate(ms)
    }
  } catch { /* Optional hardware capability. */ }
}

export function LogoMark({ size = 36, label = 'Our Free Model' }: { size?: number; label?: string }) {
  return (
    <svg className="m-logo-mark" width={size} height={size} viewBox="0 0 48 48" role="img" aria-label={label}>
      <defs>
        <linearGradient id="m-logo-gradient" x1="7" y1="5" x2="42" y2="43" gradientUnits="userSpaceOnUse">
          <stop stopColor="#6C8CFF" />
          <stop offset=".52" stopColor="#4D6BFE" />
          <stop offset="1" stopColor="#875BF9" />
        </linearGradient>
      </defs>
      <rect width="48" height="48" rx="14" fill="url(#m-logo-gradient)" />
      <path d="M14.5 29.8c2.1-8.4 7.2-13.2 14.9-14.7-1.7 5.2.3 9.6 5.9 12.4-4.7.3-8.1 1.9-10.2 5-3.8 1-7.6.1-10.6-2.7Z" fill="white" fillOpacity=".96" />
      <circle cx="30.6" cy="17.7" r="2.1" fill="#DDE5FF" />
      <path d="M17.4 32.3c4.1 2.4 8.9 2.5 14.3.4" fill="none" stroke="white" strokeOpacity=".5" strokeWidth="2" strokeLinecap="round" />
    </svg>
  )
}

export function Spinner({ size = 18, label = '加载中' }: { size?: number; label?: string }) {
  return <LoaderCircle className="m-spin" size={size} aria-label={label} />
}

export function IconButton({
  label,
  children,
  className,
  tone = 'plain',
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  label: string
  children: ReactNode
  tone?: 'plain' | 'glass' | 'accent' | 'danger'
}) {
  return (
    <button
      type="button"
      aria-label={label}
      title={label}
      className={cx('m-icon-button', `m-icon-button--${tone}`, className)}
      {...props}
    >
      {children}
    </button>
  )
}

export function Button({
  children,
  variant = 'primary',
  size = 'md',
  busy = false,
  full = false,
  icon,
  className,
  disabled,
  onClick,
  ...props
}: ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: 'primary' | 'secondary' | 'ghost' | 'danger'
  size?: 'sm' | 'md' | 'lg'
  busy?: boolean
  full?: boolean
  icon?: ReactNode
}) {
  return (
    <button
      type="button"
      className={cx('m-button', `m-button--${variant}`, `m-button--${size}`, full && 'm-button--full', className)}
      disabled={disabled || busy}
      onClick={event => {
        haptic(6)
        onClick?.(event)
      }}
      {...props}
    >
      {busy ? <Spinner size={16} /> : icon}
      <span>{children}</span>
    </button>
  )
}

export function Card({
  children,
  className,
  tone = 'surface',
  as: Component = 'section',
  ...props
}: {
  children: ReactNode
  className?: string
  tone?: 'surface' | 'elevated' | 'tinted' | 'plain'
  as?: 'section' | 'article' | 'div'
} & HTMLAttributes<HTMLElement>) {
  return <Component className={cx('m-card', `m-card--${tone}`, className)} {...props}>{children}</Component>
}

export function SectionHeader({
  title,
  subtitle,
  action,
  className,
}: {
  title: string
  subtitle?: string
  action?: ReactNode
  className?: string
}) {
  return (
    <div className={cx('m-section-header', className)}>
      <div>
        <h2>{title}</h2>
        {subtitle ? <p>{subtitle}</p> : null}
      </div>
      {action}
    </div>
  )
}

export function Badge({
  children,
  tone = 'neutral',
  dot = false,
}: {
  children: ReactNode
  tone?: 'neutral' | 'accent' | 'success' | 'warning' | 'danger' | 'violet'
  dot?: boolean
}) {
  return <span className={cx('m-badge', `m-badge--${tone}`)}>{dot ? <span className="m-badge-dot" /> : null}{children}</span>
}

export function Toggle({
  checked,
  onChange,
  label,
  disabled = false,
}: {
  checked: boolean
  onChange(next: boolean): void
  label: string
  disabled?: boolean
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      className={cx('m-toggle', checked && 'is-on')}
      onClick={() => { haptic(8); onChange(!checked) }}
    >
      <span />
    </button>
  )
}

export function Segmented<Value extends string>({
  value,
  values,
  onChange,
  label,
  className,
}: {
  value: Value
  values: { value: Value; label: string }[]
  onChange(next: Value): void
  label: string
  className?: string
}) {
  const id = useId()
  return (
    <div className={cx('m-segmented', className)} role="radiogroup" aria-label={label}>
      {values.map(item => (
        <button
          key={item.value}
          type="button"
          role="radio"
          aria-checked={item.value === value}
          className={item.value === value ? 'is-selected' : ''}
          onClick={() => { haptic(5); onChange(item.value) }}
        >
          {item.value === value ? <span className="m-segmented-indicator" aria-hidden="true" /> : null}
          <span id={`${id}-${item.value}`}>{item.label}</span>
        </button>
      ))}
    </div>
  )
}

export function ListGroup({
  children,
  className,
  title,
}: {
  children: ReactNode
  className?: string
  title?: string
}) {
  return (
    <section className={cx('m-list-group-wrap', className)}>
      {title ? <h2 className="m-list-group-title">{title}</h2> : null}
      <div className="m-list-group">{children}</div>
    </section>
  )
}

export function ListRow({
  icon,
  title,
  subtitle,
  detail,
  trailing,
  onClick,
  destructive = false,
  disabled = false,
  className,
}: {
  icon?: ReactNode
  title: string
  subtitle?: string
  detail?: string
  trailing?: ReactNode
  onClick?: () => void
  destructive?: boolean
  disabled?: boolean
  className?: string
}) {
  const content = (
    <>
      {icon ? <span className="m-list-row-icon" aria-hidden="true">{icon}</span> : null}
      <span className="m-list-row-copy">
        <strong className={destructive ? 'is-destructive' : undefined}>{title}</strong>
        {subtitle ? <small>{subtitle}</small> : null}
      </span>
      {detail ? <span className="m-list-row-detail">{detail}</span> : null}
      {trailing ?? (onClick ? <ChevronRight className="m-list-row-chevron" size={17} aria-hidden="true" /> : null)}
    </>
  )
  return onClick
    ? <button type="button" className={cx('m-list-row', className)} onClick={() => { if (!disabled) haptic(5); onClick() }} disabled={disabled}>{content}</button>
    : <div className={cx('m-list-row', className)}>{content}</div>
}

export function PageHeader({
  title,
  subtitle,
  back,
  action,
  large = false,
  translucent = false,
}: {
  title: string
  subtitle?: string
  back?: () => void
  action?: ReactNode
  large?: boolean
  translucent?: boolean
}) {
  return (
    <header className={cx('m-page-header', large && 'm-page-header--large', translucent && 'm-page-header--translucent')}>
      <div className="m-page-header-bar">
        <span className="m-page-header-leading">
          {back ? <IconButton label="返回" onClick={back}><ArrowLeft size={22} /></IconButton> : null}
        </span>
        {!large ? (
          <div className="m-page-header-centered">
            <h1>{title}</h1>
            {subtitle ? <p>{subtitle}</p> : null}
          </div>
        ) : <span />}
        <span className="m-page-header-trailing">{action}</span>
      </div>
      {large ? (
        <div className="m-page-header-copy">
          <h1>{title}</h1>
          {subtitle ? <p>{subtitle}</p> : null}
        </div>
      ) : null}
    </header>
  )
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon?: ReactNode
  title: string
  description?: string
  action?: ReactNode
}) {
  return (
    <div className="m-empty">
      {icon ? <span className="m-empty-icon">{icon}</span> : null}
      <strong>{title}</strong>
      {description ? <p>{description}</p> : null}
      {action}
    </div>
  )
}

export function ErrorState({ message, onRetry }: { message: string; onRetry?: () => void }) {
  return (
    <div className="m-error-state" role="alert">
      <span className="m-error-state-icon"><CircleAlert size={22} /></span>
      <strong>暂时无法完成</strong>
      <p>{message}</p>
      {onRetry ? <Button variant="secondary" size="sm" icon={<RefreshCw size={15} />} onClick={onRetry}>重试</Button> : null}
    </div>
  )
}

export function Skeleton({ width, height = 16, radius = 8, className }:
  { width?: number | string; height?: number; radius?: number; className?: string }) {
  return <span className={cx('m-skeleton', className)} style={{ width, height, borderRadius: radius }} aria-hidden="true" />
}

export function Avatar({
  src,
  name,
  size = 44,
  className,
}: {
  src?: string
  name: string
  size?: number
  className?: string
}) {
  const initials = name.trim().slice(0, 2).toUpperCase() || 'OF'
  const hue = [...name].reduce((sum, char) => sum + char.charCodeAt(0), 0) % 360
  return (
    <span
      className={cx('m-avatar', className)}
      style={{ width: size, height: size, '--avatar-hue': hue } as CSSProperties}
      aria-label={name}
    >
      {src ? <img src={src} alt="" /> : <span>{initials}</span>}
    </span>
  )
}

export function TextField({
  label,
  hint,
  error,
  className,
  ...props
}: InputHTMLAttributes<HTMLInputElement> & { label?: string; hint?: string; error?: string; className?: string }) {
  const id = useId()
  return (
    <label className={cx('m-field', className)} htmlFor={props.id ?? id}>
      {label ? <span className="m-field-label">{label}</span> : null}
      <input id={props.id ?? id} className={cx('m-input', error && 'is-invalid')} {...props} />
      {error ? <span className="m-field-error">{error}</span> : hint ? <span className="m-field-hint">{hint}</span> : null}
    </label>
  )
}

export function TextArea({
  label,
  hint,
  error,
  className,
  ...props
}: TextareaHTMLAttributes<HTMLTextAreaElement> & { label?: string; hint?: string; error?: string; className?: string }) {
  const id = useId()
  return (
    <label className={cx('m-field', className)} htmlFor={props.id ?? id}>
      {label ? <span className="m-field-label">{label}</span> : null}
      <textarea id={props.id ?? id} className={cx('m-textarea', error && 'is-invalid')} {...props} />
      {error ? <span className="m-field-error">{error}</span> : hint ? <span className="m-field-hint">{hint}</span> : null}
    </label>
  )
}

export function Sheet({
  open,
  onClose,
  title,
  subtitle,
  children,
  footer,
  size = 'auto',
  dismissible = true,
}: {
  open: boolean
  onClose(): void
  title?: string
  subtitle?: string
  children: ReactNode
  footer?: ReactNode
  size?: 'auto' | 'medium' | 'large' | 'full'
  dismissible?: boolean
}) {
  const titleId = useId()
  const panel = useRef<HTMLDivElement>(null)
  const drag = useRef<{ pointerId: number; startY: number; lastY: number; lastAt: number; velocity: number } | null>(null)
  const [dy, setDy] = useState(0)
  const [dragging, setDragging] = useState(false)
  const [visible, setVisible] = useState(open)
  const [entered, setEntered] = useState(open)

  useEffect(() => {
    if (open) {
      setVisible(true)
      setDy(0)
      const frame = window.requestAnimationFrame(() => setEntered(true))
      return () => window.cancelAnimationFrame(frame)
    }
    setEntered(false)
    const timer = window.setTimeout(() => setVisible(false), 360)
    return () => window.clearTimeout(timer)
  }, [open])

  useEffect(() => {
    if (!visible) return
    const previous = document.activeElement as HTMLElement | null
    const overflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && dismissible) onClose()
      if (event.key !== 'Tab' || !panel.current) return
      const focusable = Array.from(panel.current.querySelectorAll<HTMLElement>(
        'button:not(:disabled), a[href], input:not(:disabled), textarea:not(:disabled), select:not(:disabled), [tabindex]:not([tabindex="-1"])',
      )).filter(element => element.getClientRects().length > 0)
      if (focusable.length === 0) {
        event.preventDefault()
        panel.current.focus()
        return
      }
      const first = focusable[0]
      const last = focusable[focusable.length - 1]
      const active = document.activeElement
      if (event.shiftKey && (active === first || !panel.current.contains(active))) {
        event.preventDefault()
        last.focus()
      } else if (!event.shiftKey && (active === last || !panel.current.contains(active))) {
        event.preventDefault()
        first.focus()
      }
    }
    window.addEventListener('keydown', key)
    const frame = window.requestAnimationFrame(() => {
      if (panel.current && !panel.current.contains(document.activeElement)) {
        const target = panel.current.querySelector<HTMLElement>('input:not(:disabled), textarea:not(:disabled)')
          ?? panel.current.querySelector<HTMLElement>('button:not(:disabled)')
        ;(target ?? panel.current).focus({ preventScroll: true })
      }
    })
    return () => {
      window.cancelAnimationFrame(frame)
      document.body.style.overflow = overflow
      window.removeEventListener('keydown', key)
      previous?.focus?.({ preventScroll: true })
    }
  }, [dismissible, onClose, visible])

  const down = (event: ReactPointerEvent<HTMLDivElement>) => {
    if (!dismissible || event.button !== 0) return
    event.currentTarget.setPointerCapture(event.pointerId)
    drag.current = { pointerId: event.pointerId, startY: event.clientY, lastY: event.clientY, lastAt: performance.now(), velocity: 0 }
    setDragging(true)
  }
  const move = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = drag.current
    if (!state || state.pointerId !== event.pointerId) return
    const now = performance.now()
    const deltaTime = Math.max(1, now - state.lastAt)
    state.velocity = (event.clientY - state.lastY) / deltaTime
    state.lastY = event.clientY
    state.lastAt = now
    const raw = Math.max(0, event.clientY - state.startY)
    const height = panel.current?.offsetHeight ?? 320
    const resisted = raw <= height ? raw : height * 0.65 + Math.sqrt(raw - height) * 4
    setDy(resisted)
  }
  const up = (event: ReactPointerEvent<HTMLDivElement>) => {
    const state = drag.current
    if (!state || state.pointerId !== event.pointerId) return
    drag.current = null
    setDragging(false)
    const height = panel.current?.offsetHeight ?? 320
    const projected = dy + state.velocity * 220
    if (projected > Math.min(140, height * 0.28) || state.velocity > 0.65) onClose()
    else setDy(0)
  }

  if (!visible) return null
  const style = {
    '--m-sheet-dy': `${open ? dy : 120}px`,
    '--m-sheet-progress': String(Math.max(0, Math.min(1, 1 - dy / 320))),
  } as CSSProperties

  return (
    <div className={cx('m-sheet-layer', entered && open && 'is-open', visible && 'is-visible')} style={style}>
      <button
        type="button"
        className="m-sheet-backdrop"
        aria-label="关闭"
        tabIndex={-1}
        onClick={() => { if (dismissible) onClose() }}
      />
      <div
        ref={panel}
        className={cx('m-sheet', `m-sheet--${size}`, dragging && 'is-dragging')}
        role="dialog"
        aria-modal="true"
        aria-labelledby={title ? titleId : undefined}
        tabIndex={-1}
      >
        <div
          className="m-sheet-grab"
          onPointerDown={down}
          onPointerMove={move}
          onPointerUp={up}
          onPointerCancel={up}
        >
          <span className="m-sheet-handle" aria-hidden="true" />
        </div>
        {title ? (
          <div className="m-sheet-heading">
            <div>
              <h2 id={titleId}>{title}</h2>
              {subtitle ? <p>{subtitle}</p> : null}
            </div>
            {dismissible ? <IconButton label="关闭" tone="glass" onClick={onClose}><X size={18} /></IconButton> : null}
          </div>
        ) : dismissible ? (
          <IconButton label="关闭" tone="glass" className="m-sheet-close" onClick={onClose}><X size={18} /></IconButton>
        ) : null}
        <div className="m-sheet-body">{children}</div>
        {footer ? <div className="m-sheet-footer">{footer}</div> : null}
      </div>
    </div>
  )
}

export function ActionSheet({
  open,
  onClose,
  title,
  items,
}: {
  open: boolean
  onClose(): void
  title?: string
  items: { label: string; icon?: ReactNode; danger?: boolean; disabled?: boolean; onSelect(): void }[]
}) {
  return (
    <Sheet open={open} onClose={onClose} title={title} size="auto">
      <div className="m-action-sheet">
        {items.map(item => (
          <button
            key={item.label}
            type="button"
            disabled={item.disabled}
            className={item.danger ? 'is-danger' : undefined}
            onClick={() => {
              haptic(7)
              onClose()
              item.onSelect()
            }}
          >
            {item.icon}
            <span>{item.label}</span>
          </button>
        ))}
        <Button variant="secondary" full onClick={onClose}>取消</Button>
      </div>
    </Sheet>
  )
}

type Toast = { id: number; message: string; tone: 'neutral' | 'success' | 'danger' }
const ToastContext = createContext<{ show(message: string, tone?: Toast['tone']): void } | null>(null)

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Toast[]>([])
  const show = useCallback((message: string, tone: Toast['tone'] = 'neutral') => {
    const id = Date.now() + Math.random()
    setItems(rows => [...rows.slice(-2), { id, message, tone }])
    window.setTimeout(() => setItems(rows => rows.filter(row => row.id !== id)), 3200)
  }, [])
  return (
    <ToastContext.Provider value={{ show }}>
      {children}
      <div className="m-toast-stack" aria-live="polite" aria-atomic="true">
        {items.map(item => (
          <button
            type="button"
            key={item.id}
            className={cx('m-toast', `m-toast--${item.tone}`)}
            onClick={() => setItems(rows => rows.filter(row => row.id !== item.id))}
          >
            {item.tone === 'success' ? <Check size={17} /> : item.tone === 'danger' ? <CircleAlert size={17} /> : null}
            <span>{item.message}</span>
          </button>
        ))}
      </div>
    </ToastContext.Provider>
  )
}

export function useToast() {
  const value = useContext(ToastContext)
  if (!value) throw new Error('ToastProvider missing')
  return value
}

export function ProgressBar({ value, label }: { value: number; label?: string }) {
  const clamped = Math.max(0, Math.min(1, value))
  return (
    <div className="m-progress" role="progressbar" aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.round(clamped * 100)} aria-label={label}>
      <span style={{ transform: `scaleX(${clamped})` }} />
    </div>
  )
}

export class ErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false }

  static getDerivedStateFromError() {
    return { failed: true }
  }

  componentDidCatch(error: unknown) {
    console.error('OFM mobile UI error', error)
  }

  render() {
    if (!this.state.failed) return this.props.children
    return (
      <div className="m-connect-state">
        <div className="m-connect-hero">
          <LogoMark size={64} />
          <div>
            <h1>界面遇到了一点问题</h1>
            <p>你的对话与角色数据仍保存在本机服务中，可以安全地重新加载手机端。</p>
          </div>
        </div>
        <Button size="lg" full icon={<RefreshCw size={18} />} onClick={() => location.reload()}>重新加载</Button>
      </div>
    )
  }
}
