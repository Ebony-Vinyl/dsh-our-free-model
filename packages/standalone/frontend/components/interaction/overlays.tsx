import * as React from 'react'
import { createPortal } from 'react-dom'
import { focusableElements, hapticFeedback, useDismissableLayer, useHoverIntent, useLatest, useSafeTriangle } from './hooks'
import './interaction.css'

type TriggerProps = React.HTMLAttributes<HTMLElement> & { ref?: React.Ref<HTMLElement>; disabled?: boolean }
type Placement = 'bottom-start' | 'bottom-end' | 'top-start' | 'top-end' | 'right-start' | 'left-start'
export type PopoverProps = {
  trigger: React.ReactElement<TriggerProps>; children: React.ReactNode
  open?: boolean; defaultOpen?: boolean; onOpenChange?: (open: boolean) => void
  placement?: Placement; hover?: boolean; disabled?: boolean
  role?: 'dialog' | 'menu'; className?: string; 'aria-label'?: string
}
type PopupState = { close: (restore?: boolean) => void; closeAll: () => void; contentRef: React.RefObject<HTMLDivElement | null> }
const PopupContext = React.createContext<PopupState | null>(null)

function assignRef<T>(ref: React.Ref<T> | undefined, node: T | null) {
  if (typeof ref === 'function') return ref(node)
  if (ref) ref.current = node
}

export function Popover({ trigger, children, open: controlledOpen, defaultOpen = false, onOpenChange,
  placement = 'bottom-start', hover = false, disabled = false, role = 'dialog', className = '', 'aria-label': label }: PopoverProps) {
  const [localOpen, setLocalOpen] = React.useState(defaultOpen)
  const open = (controlledOpen ?? localOpen) && !disabled
  const [portalHost, setPortalHost] = React.useState<HTMLElement | null>(null)
  const triggerRef = React.useRef<HTMLElement | null>(null)
  const contentRef = React.useRef<HTMLDivElement>(null)
  const initial = React.useRef<'first' | 'last'>('first')
  const id = React.useId()
  const parent = React.useContext(PopupContext)
  const latest = useLatest({ controlledOpen, onOpenChange })
  const setOpen = React.useCallback((next: boolean) => {
    if (latest.current.controlledOpen === undefined) setLocalOpen(next)
    latest.current.onOpenChange?.(next)
  }, [latest])
  const close = React.useCallback((restore = true) => {
    setOpen(false)
    if (restore) triggerRef.current?.focus({ preventScroll: true })
  }, [setOpen])
  const closeAll = () => { if (parent) { close(false); parent.closeAll() } else close() }
  const intent = useHoverIntent({ onChange: next => { if (next) setOpen(true) }, disabled: disabled || !!trigger.props.disabled || !hover })
  const safe = useSafeTriangle({ triggerRef, contentRef, onClose: () => close(false) })
  useDismissableLayer(contentRef, triggerRef, open && !!portalHost, close)
  React.useLayoutEffect(() => { setPortalHost(parent?.contentRef.current ?? triggerRef.current?.closest('dialog') ?? document.body) }, [parent?.contentRef])
  React.useEffect(() => { if (!open) safe.cancel() }, [open, safe.cancel])
  React.useLayoutEffect(() => {
    const node = contentRef.current, anchor = triggerRef.current
    if (!open || !node || !anchor) return
    if (typeof node.showPopover === 'function' && !node.matches(':popover-open')) node.showPopover()
    const position = () => {
      const rect = anchor.getBoundingClientRect(), popup = node.getBoundingClientRect(), gap = 6, margin = 8
      const viewport = window.visualViewport
      const left = viewport?.offsetLeft ?? 0, top = viewport?.offsetTop ?? 0
      const width = viewport?.width ?? window.innerWidth, height = viewport?.height ?? window.innerHeight
      let x = placement.endsWith('end') ? rect.right - popup.width : rect.left
      let y = placement.startsWith('top') ? rect.top - popup.height - gap : rect.bottom + gap
      if (placement.startsWith('right') || placement.startsWith('left')) {
        x = placement.startsWith('right') ? rect.right + gap : rect.left - popup.width - gap; y = rect.top
        if (x + popup.width > left + width - margin) x = rect.left - popup.width - gap
        if (x < left + margin) x = rect.right + gap
      } else {
        if (y + popup.height > top + height - margin && rect.top - popup.height - gap >= top + margin) y = rect.top - popup.height - gap
        if (y < top + margin) y = rect.bottom + gap
      }
      node.style.left = `${Math.max(left + margin, Math.min(x, left + width - popup.width - margin))}px`
      node.style.top = `${Math.max(top + margin, Math.min(y, top + height - popup.height - margin))}px`
      node.style.visibility = 'visible'
    }
    position()
    const frame = requestAnimationFrame(() => {
      if (hover && !anchor.matches(':focus')) return
      const items = role === 'menu' ? menuItems(node) : focusableElements(node)
      const target = initial.current === 'last' ? items.at(-1) : items[0]
      ;(target ?? node).focus({ preventScroll: true })
    })
    const observer = typeof ResizeObserver === 'function' ? new ResizeObserver(position) : null
    observer?.observe(node); observer?.observe(anchor)
    window.addEventListener('resize', position); window.addEventListener('scroll', position, true)
    window.visualViewport?.addEventListener('resize', position)
    return () => {
      cancelAnimationFrame(frame); observer?.disconnect()
      window.removeEventListener('resize', position); window.removeEventListener('scroll', position, true)
      window.visualViewport?.removeEventListener('resize', position)
      if (typeof node.hidePopover === 'function' && node.matches(':popover-open')) node.hidePopover()
    }
  }, [open, portalHost, placement, role, hover])
  const buffer = React.useRef('')
  const bufferTime = React.useRef(0)
  const onKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    if (role !== 'menu' || (event.target as HTMLElement).closest('[role="menu"]') !== event.currentTarget) return
    const items = menuItems(event.currentTarget)
    const index = items.indexOf(document.activeElement as HTMLElement)
    let next: HTMLElement | undefined
    if (event.key === 'ArrowDown') next = items[(index + 1) % items.length]
    if (event.key === 'ArrowUp') next = items[(index - 1 + items.length) % items.length]
    if (event.key === 'Home') next = items[0]
    if (event.key === 'End') next = items.at(-1)
    if (event.key === 'ArrowLeft' && (placement === 'right-start' || placement === 'left-start')) {
      event.preventDefault(); event.stopPropagation(); close(); return
    }
    if (event.key === 'Tab') { close(); return }
    if (event.key.length === 1 && !event.ctrlKey && !event.metaKey && !event.altKey && event.key !== ' ') {
      const now = performance.now()
      buffer.current = now - bufferTime.current > 500 ? event.key : buffer.current + event.key
      bufferTime.current = now
      const query = buffer.current.toLocaleLowerCase()
      const repeated = [...query].every(character => character === query[0])
      const search = repeated ? query[0] : query
      next = [...items.slice(index + 1), ...items.slice(0, index + 1)].find(item => item.textContent?.trim().toLocaleLowerCase().startsWith(search))
    }
    if (next) { event.preventDefault(); event.stopPropagation(); next.focus() }
  }
  const mergedRef = React.useCallback((node: HTMLElement | null) => {
    triggerRef.current = node; intent.ref(node); assignRef(trigger.props.ref, node)
  }, [intent.ref, trigger.props.ref])
  const anchor = React.cloneElement(trigger, {
    ref: mergedRef,
    'aria-haspopup': role, 'aria-expanded': open, 'aria-controls': open ? id : undefined,
    onClick: event => {
      trigger.props.onClick?.(event)
      if (!event.defaultPrevented && !disabled && !trigger.props.disabled) { initial.current = 'first'; setOpen(!open) }
    },
    onKeyDown: event => {
      trigger.props.onKeyDown?.(event)
      if (event.defaultPrevented || disabled || trigger.props.disabled) return
      if ((role === 'menu' && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) || event.key === 'ArrowRight' && placement === 'right-start') {
        event.preventDefault(); event.stopPropagation(); initial.current = event.key === 'ArrowUp' ? 'last' : 'first'; setOpen(true)
      }
    },
    onPointerEnter: event => { trigger.props.onPointerEnter?.(event); safe.cancel() },
    onPointerLeave: event => {
      trigger.props.onPointerLeave?.(event)
      intent.cancelPending()
      if (hover && open) safe.onPointerLeave(event)
    },
  })
  return <>{anchor}{open && portalHost && createPortal(
    <PopupContext.Provider value={{ close, closeAll, contentRef }}>
      <div ref={contentRef} id={id} role={role} aria-label={label} tabIndex={-1} popover="manual"
        className={`ofm-popover ${role === 'menu' ? 'ofm-menu' : ''} ${className}`} style={{ visibility: 'hidden' }}
        onKeyDown={onKeyDown} onPointerEnter={safe.onPointerEnter}
        onPointerLeave={hover ? safe.onPointerLeave : undefined}>
        {children}
      </div>
    </PopupContext.Provider>, portalHost)}</>
}

function menuItems(root: HTMLElement) {
  return Array.from(root.querySelectorAll<HTMLElement>('[role="menuitem"],[role="menuitemcheckbox"],[role="menuitemradio"]'))
    .filter(item => !item.matches(':disabled,[aria-disabled="true"]') && item.closest('[role="menu"]') === root && item.getClientRects().length > 0)
}

export function Menu(props: Omit<PopoverProps, 'role'>) { return <Popover {...props} role="menu" /> }
export function Submenu(props: Omit<PopoverProps, 'role'>) { return <Menu placement="right-start" hover {...props} /> }
export function MenuItem({ children, onSelect, onClick, disabled, className = '', ...props }:
  React.ButtonHTMLAttributes<HTMLButtonElement> & { onSelect?: (event: React.MouseEvent<HTMLButtonElement>) => void }) {
  const popup = React.useContext(PopupContext)
  return <button type="button" role="menuitem" tabIndex={-1} disabled={disabled}
    className={`ofm-menu-item ${className}`} {...props} onClick={event => {
      onClick?.(event)
      if (event.defaultPrevented || disabled) return
      onSelect?.(event)
      if (!event.defaultPrevented && !props['aria-haspopup']) { hapticFeedback(); popup?.closeAll() }
    }}>{children}</button>
}
export function MenuSeparator() { return <div role="separator" className="ofm-menu-separator" /> }

export function Tooltip({ className = '', tip, children, onFocus, onBlur, onPointerEnter, onPointerLeave, onKeyDown, ...props }:
  React.HTMLAttributes<HTMLSpanElement> & { tip: string }) {
  const id = React.useId()
  const intent = useHoverIntent()
  const [focused, setFocused] = React.useState(false)
  const [dismissed, setDismissed] = React.useState(false)
  const open = !dismissed && (focused || intent.open)
  const child = React.isValidElement<TriggerProps>(children) && children.type !== React.Fragment ? children : null
  const focusableChild = child && !child.props.disabled && (child.props.tabIndex !== undefined
    ? child.props.tabIndex >= 0 : typeof child.type !== 'string' || ['button', 'a', 'input', 'select', 'textarea'].includes(child.type))
  const wrapperTabIndex = props.tabIndex ?? (focusableChild ? undefined : 0)
  const describedBy = [child?.props['aria-describedby'], open ? id : undefined].filter(Boolean).join(' ') || undefined
  const content = child ? React.cloneElement(child, { 'aria-describedby': describedBy }) : children
  return <span {...props} ref={intent.ref} className={`ui-tooltip ofm-tooltip ${className}`} data-tip={tip}
    tabIndex={wrapperTabIndex} aria-describedby={[props['aria-describedby'], wrapperTabIndex !== undefined && open ? id : undefined].filter(Boolean).join(' ') || undefined}
    onFocus={event => { onFocus?.(event); setFocused(true); setDismissed(false) }}
    onBlur={event => { onBlur?.(event); if (!event.currentTarget.contains(event.relatedTarget)) { setFocused(false); setDismissed(false) } }}
    onPointerEnter={event => { onPointerEnter?.(event); setDismissed(false) }}
    onPointerLeave={onPointerLeave}
    onKeyDown={event => {
      onKeyDown?.(event)
      if (!event.defaultPrevented && event.key === 'Escape' && open) { event.preventDefault(); event.stopPropagation(); setDismissed(true); intent.setOpen(false) }
    }}>{content}{open && <span id={id} role="tooltip" className="ofm-tooltip-content">{tip}</span>}</span>
}
