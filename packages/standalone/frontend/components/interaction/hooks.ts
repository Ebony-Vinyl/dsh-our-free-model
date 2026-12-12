import * as React from 'react'
import { createPointerGesture, createHoverIntent, createMagneticDetents } from '../../motion/gesture'
import type { GestureSnapshot, HoverIntentController, MagneticDetentController, PointerGestureController } from '../../motion/gesture'
import './interaction.css'

export function useLatest<T>(value: T) {
  const ref = React.useRef(value)
  React.useLayoutEffect(() => { ref.current = value })
  return ref
}

const focusableSelector = 'a[href],area[href],button,input,select,textarea,iframe,[tabindex],[contenteditable="true"],audio[controls],video[controls]'
export function focusableElements(root: HTMLElement) {
  return Array.from(root.querySelectorAll<HTMLElement>(focusableSelector)).filter(node =>
    node.tabIndex >= 0 && !node.matches(':disabled,[aria-disabled="true"]') &&
    !node.closest('[hidden],[inert],[aria-hidden="true"]') && node.getClientRects().length > 0 &&
    getComputedStyle(node).visibility !== 'hidden')
}

type FocusEntry = { node: HTMLElement; token: symbol }
const focusStacks = new WeakMap<Document, FocusEntry[]>()
const isOpen = (node: HTMLElement) => node.isConnected && (!(node instanceof HTMLDialogElement) || node.open)

export function useFocusTrap<T extends HTMLElement>(ref: React.RefObject<T | null>, {
  active = true, initialFocus, onEscape, restoreFocus = true,
}: {
  active?: boolean
  initialFocus?: React.RefObject<HTMLElement | null> | (() => HTMLElement | null)
  onEscape?: (event: KeyboardEvent) => void
  restoreFocus?: boolean
} = {}) {
  const options = useLatest({ initialFocus, onEscape, restoreFocus })
  React.useLayoutEffect(() => {
    const node = ref.current
    if (!active || !node) return
    const doc = node.ownerDocument
    const previous = doc.activeElement instanceof HTMLElement ? doc.activeElement : null
    const stack = focusStacks.get(doc) ?? []
    const entry = { node, token: Symbol('focus-trap') }
    stack.push(entry); focusStacks.set(doc, stack)
    const originalTabIndex = node.getAttribute('tabindex')
    if (originalTabIndex === null) node.tabIndex = -1
    const isTop = () => stack.filter(item => isOpen(item.node)).at(-1) === entry
    const focusFirst = () => {
      const requested = options.current.initialFocus
      const initial = typeof requested === 'function' ? requested() : requested?.current
      const autofocus = node.querySelector<HTMLElement>('[autofocus]')
      const target = initial && node.contains(initial) ? initial : autofocus ?? focusableElements(node)[0] ?? node
      target.focus({ preventScroll: true })
    }
    const frame = requestAnimationFrame(() => { if (isTop()) focusFirst() })
    const keydown = (event: KeyboardEvent) => {
      if (!isTop() || event.defaultPrevented) return
      if (event.key === 'Escape') {
        event.preventDefault(); event.stopPropagation()
        options.current.onEscape?.(event)
        return
      }
      if (event.key !== 'Tab') return
      const items = focusableElements(node)
      const current = doc.activeElement
      const first = items[0], last = items.at(-1)
      if (!first || !last) { event.preventDefault(); node.focus(); return }
      if (!node.contains(current) || current === node || (event.shiftKey ? current === first : current === last)) {
        event.preventDefault(); (event.shiftKey ? last : first).focus()
      }
    }
    const focusin = (event: FocusEvent) => {
      if (isTop() && event.target instanceof Node && !node.contains(event.target)) focusFirst()
    }
    doc.addEventListener('keydown', keydown)
    doc.addEventListener('focusin', focusin)
    return () => {
      cancelAnimationFrame(frame)
      doc.removeEventListener('keydown', keydown); doc.removeEventListener('focusin', focusin)
      const index = stack.indexOf(entry)
      if (index >= 0) stack.splice(index, 1)
      if (originalTabIndex === null) node.removeAttribute('tabindex')
      queueMicrotask(() => {
        if (!options.current.restoreFocus || !previous?.isConnected) return
        const top = stack.filter(item => isOpen(item.node)).at(-1)
        if (!top || top.node.contains(previous)) previous.focus({ preventScroll: true })
      })
    }
  }, [active, ref, options])
}

type ScrollLock = { count: number; restore: () => void }
const scrollLocks = new WeakMap<Document, ScrollLock>()
export function useScrollLock(active = true) {
  React.useLayoutEffect(() => {
    if (!active || typeof document === 'undefined') return
    const doc = document
    const existing = scrollLocks.get(doc)
    if (existing) existing.count++
    else {
      const body = doc.body, root = doc.documentElement
      const saved = [[body, 'overflow'], [body, 'padding-right'], [root, 'overflow']] as const
      const styles = saved.map(([element, property]) => ({ element, property,
        value: element.style.getPropertyValue(property), priority: element.style.getPropertyPriority(property) }))
      const width = Math.max(0, window.innerWidth - root.clientWidth)
      const padding = parseFloat(getComputedStyle(body).paddingRight) || 0
      body.style.setProperty('overflow', 'hidden')
      root.style.setProperty('overflow', 'hidden')
      if (width) body.style.setProperty('padding-right', `${padding + width}px`)
      scrollLocks.set(doc, { count: 1, restore: () => styles.forEach(({ element, property, value, priority }) => {
        if (value) element.style.setProperty(property, value, priority)
        else element.style.removeProperty(property)
      }) })
    }
    return () => {
      const lock = scrollLocks.get(doc)
      if (lock && --lock.count === 0) { lock.restore(); scrollLocks.delete(doc) }
    }
  }, [active])
}

export function useModalDialog(ref: React.RefObject<HTMLDialogElement | null>, open: boolean, onEscape: () => void) {
  useFocusTrap(ref, { active: open, onEscape })
  useScrollLock(open)
  React.useLayoutEffect(() => {
    const node = ref.current
    if (!open || !node) return
    if (!node.open) node.showModal()
    return () => { if (node.open) node.close() }
  }, [open, ref])
}

export function hapticFeedback(duration = 10) {
  if (typeof navigator === 'undefined' || typeof navigator.vibrate !== 'function') return
  try { navigator.vibrate(Math.max(8, Math.min(12, duration))) } catch { /* Optional device capability. */ }
}

export type DragAxis = 'x' | 'y' | 'both' | 'lock'
export type DragSample = {
  x: number; y: number; deltaX: number; deltaY: number
  velocityX: number; velocityY: number; axis: 'x' | 'y' | 'both'
  pointerType: string; event: PointerEvent
}
export type PointerDragOptions = {
  axis?: DragAxis; tolerance?: number; disabled?: boolean
  onPress?: (sample: DragSample) => void
  onTap?: (sample: DragSample) => void
  onStart?: (sample: DragSample) => void
  onMove?: (sample: DragSample) => void
  onEnd?: (sample: DragSample) => void
  onCancel?: (sample: DragSample) => void
}
function dragSample(state: GestureSnapshot): DragSample {
  return { x: state.point.x, y: state.point.y, deltaX: state.delta.x, deltaY: state.delta.y,
    velocityX: state.velocity.x, velocityY: state.velocity.y, axis: state.axis,
    pointerType: state.pointerType, event: state.event }
}

export function usePointerDrag<T extends HTMLElement = HTMLElement>(options: PointerDragOptions & {
  longPressMs?: number; onLongPress?: (sample: DragSample) => void
} = {}, targetRef?: React.RefObject<T | null>) {
  const latest = useLatest(options)
  const [element, setElement] = React.useState<T | null>(null)
  const controller = React.useRef<PointerGestureController | null>(null)
  const [dragging, setDragging] = React.useState(false)
  const hasLongPress = Boolean(options.onLongPress)
  React.useLayoutEffect(() => {
    const node = targetRef?.current ?? element
    if (!node || options.disabled) return
    let alive = true
    const gesture = createPointerGesture(node, {
      axis: options.axis === 'lock' ? 'both' : options.axis,
      axisLock: options.axis === 'lock', tolerance: options.tolerance, longPressMs: options.longPressMs,
      onStart: state => { if (alive) setDragging(true); latest.current.onStart?.(dragSample(state)) },
      onMove: state => latest.current.onMove?.(dragSample(state)),
      onEnd: state => { if (alive) setDragging(false); latest.current.onEnd?.(dragSample(state)) },
      onTap: state => latest.current.onTap?.(dragSample(state)),
      onCancel: state => { if (alive) setDragging(false); latest.current.onCancel?.(dragSample(state)) },
      onLongPress: hasLongPress ? state => latest.current.onLongPress?.(dragSample(state)) : undefined,
    })
    controller.current = gesture
    return () => { alive = false; controller.current = null; gesture.destroy() }
  }, [element, targetRef, options.axis, options.tolerance, options.disabled, options.longPressMs, hasLongPress, latest])
  React.useEffect(() => { setDragging(false) }, [element, options.axis, options.tolerance, options.disabled, options.longPressMs, hasLongPress])
  return { dragging, cancel: () => controller.current?.cancel(), dragProps: {
    ref: setElement,
    onPointerDown(event: React.PointerEvent<T>) {
      if (latest.current.disabled || !event.isPrimary || event.button !== 0) return
      latest.current.onPress?.({ x: event.clientX, y: event.clientY, deltaX: 0, deltaY: 0,
        velocityX: 0, velocityY: 0, axis: latest.current.axis === 'x' || latest.current.axis === 'y' ? latest.current.axis : 'both',
        pointerType: event.pointerType, event: event.nativeEvent })
    },
  } }
}

type GestureAction = () => void | Promise<void>
export function useGesture<T extends HTMLElement = HTMLElement>(options: {
  disabled?: boolean; threshold?: number; longPressMs?: number; bufferMs?: number
  onTap?: (event: React.MouseEvent<T>) => void | Promise<void>
  onLongPress?: (sample: DragSample) => void | Promise<void>
  onSwipe?: (sample: DragSample) => void | Promise<void>
  onCancel?: (sample: DragSample) => void
  onError?: (error: unknown) => void
} = {}) {
  const latest = useLatest(options)
  const held = React.useRef(false)
  const running = React.useRef(false)
  const mounted = React.useRef(true)
  const queued = React.useRef<{ action: GestureAction; expires: number } | null>(null)
  const dispatch = (action: GestureAction) => {
    if (!mounted.current || latest.current.disabled) return
    if (running.current) { queued.current = { action, expires: performance.now() + (latest.current.bufferMs ?? 120) }; return }
    running.current = true
    let result: void | Promise<void>
    try { result = action() } catch (error) { running.current = false; latest.current.onError?.(error); return }
    Promise.resolve(result).finally(() => {
      running.current = false
      const next = queued.current; queued.current = null
      if (mounted.current && next && next.expires >= performance.now()) dispatch(next.action)
    }).catch(error => latest.current.onError?.(error))
  }
  React.useEffect(() => {
    mounted.current = true
    return () => { mounted.current = false; queued.current = null }
  }, [])
  React.useEffect(() => { if (options.disabled) queued.current = null }, [options.disabled])
  const drag = usePointerDrag<T>({ disabled: options.disabled, tolerance: options.threshold,
    longPressMs: options.longPressMs ?? 450,
    onPress: () => { held.current = false },
    onLongPress: options.onLongPress ? sample => {
      held.current = true; hapticFeedback(); dispatch(() => latest.current.onLongPress?.(sample))
    } : undefined,
    onEnd: sample => { if (!held.current) dispatch(() => latest.current.onSwipe?.(sample)) },
    onCancel: sample => { held.current = true; latest.current.onCancel?.(sample) },
  })
  return { ...drag, gestureProps: { ...drag.dragProps,
    onClick(event: React.MouseEvent<T>) {
      if (latest.current.disabled || (held.current && event.detail > 0)) { event.preventDefault(); return }
      dispatch(() => latest.current.onTap?.(event))
    },
    onContextMenu(event: React.MouseEvent<T>) { if (held.current && latest.current.onLongPress) event.preventDefault() },
  } }
}

export function useHoverIntent({ delay = 80, leaveDelay = 80, disabled = false, onChange }: {
  delay?: number; leaveDelay?: number; disabled?: boolean; onChange?: (open: boolean) => void
} = {}) {
  const [open, setOpenState] = React.useState(false)
  const [element, ref] = React.useState<HTMLElement | null>(null)
  const latest = useLatest({ onChange, disabled })
  const controller = React.useRef<HoverIntentController | null>(null)
  const quiet = React.useRef(false)
  const setOpen = React.useCallback((next: boolean) => {
    if (next) controller.current?.cancelPending()
    else {
      quiet.current = true; controller.current?.cancel(); quiet.current = false
    }
    setOpenState(next); latest.current.onChange?.(next)
  }, [latest])
  const cancel = React.useCallback(() => {
    quiet.current = true; controller.current?.cancel(); quiet.current = false
  }, [])
  React.useLayoutEffect(() => {
    if (!element || disabled) return
    const intent = createHoverIntent(element, {
      delay, leaveDelay, onEnter: () => setOpen(true), onLeave: () => { if (!quiet.current) setOpen(false) },
    })
    controller.current = intent
    return () => { quiet.current = true; intent.destroy(); controller.current = null; quiet.current = false }
  }, [element, disabled, delay, leaveDelay, setOpen])
  return { ref, open, setOpen, cancel, cancelPending: () => controller.current?.cancelPending() }
}

type Point = { x: number; y: number }
const inRect = (point: Point, rect: DOMRect, padding = 0) => point.x >= rect.left - padding && point.x <= rect.right + padding && point.y >= rect.top - padding && point.y <= rect.bottom + padding
const inTriangle = (p: Point, a: Point, b: Point, c: Point) => {
  const cross = (u: Point, v: Point, w: Point) => (u.x - w.x) * (v.y - w.y) - (v.x - w.x) * (u.y - w.y)
  const d = [cross(p, a, b), cross(p, b, c), cross(p, c, a)]
  return !(d.some(value => value < 0) && d.some(value => value > 0))
}
export function useSafeTriangle({ triggerRef, contentRef, onClose, expansion = 44, timeout = 400 }: {
  triggerRef: React.RefObject<HTMLElement | null>; contentRef: React.RefObject<HTMLElement | null>
  onClose: () => void; expansion?: number; timeout?: number
}) {
  const latest = useLatest(onClose)
  const cleanup = React.useRef<() => void>(() => {})
  const cancel = React.useCallback(() => { cleanup.current(); cleanup.current = () => {} }, [])
  React.useEffect(() => cancel, [cancel])
  return { cancel, onPointerEnter: cancel, onPointerLeave(event: React.PointerEvent) {
    if (event.pointerType === 'touch') return
    cancel()
    const trigger = triggerRef.current, content = contentRef.current
    if (!trigger || !content) { latest.current(); return }
    if (event.relatedTarget instanceof Node && (trigger.contains(event.relatedTarget) || content.contains(event.relatedTarget))) return
    const origin = { x: event.clientX, y: event.clientY }
    const rect = content.getBoundingClientRect(), source = trigger.getBoundingClientRect()
    const horizontal = rect.left >= source.right || rect.right <= source.left
    const edge = horizontal ? (rect.left >= source.right ? rect.left : rect.right) : (rect.top >= source.bottom ? rect.top : rect.bottom)
    const a = horizontal ? { x: edge, y: rect.top - expansion } : { x: rect.left - expansion, y: edge }
    const b = horizontal ? { x: edge, y: rect.bottom + expansion } : { x: rect.right + expansion, y: edge }
    const close = () => { cancel(); latest.current() }
    const move = (next: PointerEvent) => {
      if (next.target instanceof Node && (trigger.contains(next.target) || content.contains(next.target))) { cancel(); return }
      const p = { x: next.clientX, y: next.clientY }
      if (inRect(p, rect) || inRect(p, source)) { cancel(); return }
      if (!inRect(p, rect, expansion) && !inTriangle(p, origin, a, b)) close()
    }
    const timer = setTimeout(close, timeout)
    trigger.ownerDocument.addEventListener('pointermove', move)
    cleanup.current = () => { clearTimeout(timer); trigger.ownerDocument.removeEventListener('pointermove', move) }
  } }
}

export function useMagneticDetents({ detents, enterThreshold = 2, exitThreshold = 4, onDetent }: {
  detents: readonly number[]; enterThreshold?: number; exitThreshold?: number; onDetent?: (value: number) => void
}) {
  const latest = useLatest({ detents, enterThreshold, exitThreshold, onDetent })
  const latched = React.useRef<number | null>(null)
  const controller = React.useRef<MagneticDetentController | null>(null)
  const key = detents.join(',')
  React.useLayoutEffect(() => {
    const magnetic = createMagneticDetents({ detents: latest.current.detents })
    controller.current = magnetic
    return () => { magnetic.destroy(); controller.current = null }
  }, [key, latest])
  return { reset: () => { latched.current = null; controller.current?.reset() }, snap: (value: number) => {
    const resolved = controller.current?.resolve(value, latest.current) ?? value
    const detent = latest.current.detents.includes(resolved) ? resolved : null
    if (detent !== null && latched.current !== detent) {
      hapticFeedback(); latest.current.onDetent?.(detent)
    }
    latched.current = detent
    return resolved
  } }
}

type Layer = { node: HTMLElement; trigger: HTMLElement | null; close: (restore: boolean) => void }
const layers = new WeakMap<Document, Layer[]>()
export function useDismissableLayer(ref: React.RefObject<HTMLElement | null>, trigger: React.RefObject<HTMLElement | null>, active: boolean, onClose: (restore: boolean) => void) {
  const close = useLatest(onClose)
  React.useLayoutEffect(() => {
    const node = ref.current
    if (!active || !node) return
    const doc = node.ownerDocument, stack = layers.get(doc) ?? []
    const layer: Layer = { node, trigger: trigger.current, close: restore => close.current(restore) }
    stack.push(layer); layers.set(doc, stack)
    const pointerdown = (event: PointerEvent) => {
      if (stack.at(-1) !== layer || !(event.target instanceof Node)) return
      for (const entry of [...stack].reverse()) {
        if (entry.node.contains(event.target) || entry.trigger?.contains(event.target)) break
        entry.close(false)
      }
    }
    const keydown = (event: KeyboardEvent) => {
      if (stack.at(-1) !== layer || event.key !== 'Escape' || event.defaultPrevented) return
      event.preventDefault(); event.stopPropagation(); layer.close(true)
    }
    const focusin = (event: FocusEvent) => {
      if (stack.at(-1) !== layer || !(event.target instanceof Node)) return
      for (const entry of [...stack].reverse()) {
        if (entry.node.contains(event.target) || entry.trigger?.contains(event.target)) break
        entry.close(false)
      }
    }
    doc.addEventListener('pointerdown', pointerdown, true); doc.addEventListener('keydown', keydown, true)
    doc.addEventListener('focusin', focusin, true)
    return () => {
      doc.removeEventListener('pointerdown', pointerdown, true); doc.removeEventListener('keydown', keydown, true)
      doc.removeEventListener('focusin', focusin, true)
      const index = stack.indexOf(layer); if (index >= 0) stack.splice(index, 1)
    }
  }, [active, ref, trigger, close])
}
