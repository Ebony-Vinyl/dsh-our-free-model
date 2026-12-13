import { createSpring, velocityFromPointer, type PointerSample, type PointerVelocity, type SpringController, type SpringOptions } from './spring'

export type GestureAxis = 'x' | 'y' | 'both'
export type GesturePhase = 'pending' | 'dragging' | 'longpress'

export interface GestureSnapshot {
  pointerId: number
  pointerType: string
  phase: GesturePhase
  axis: GestureAxis
  origin: { x: number; y: number }
  point: { x: number; y: number }
  delta: { x: number; y: number }
  velocity: PointerVelocity
  elapsed: number
  event: PointerEvent
}

export interface PointerGestureOptions {
  axis?: GestureAxis
  axisLock?: boolean
  tolerance?: number
  longPressMs?: number
  onStart?: (state: GestureSnapshot) => void
  onMove?: (state: GestureSnapshot) => void
  onEnd?: (state: GestureSnapshot) => void
  onTap?: (state: GestureSnapshot) => void
  onLongPress?: (state: GestureSnapshot) => void
  onCancel?: (state: GestureSnapshot) => void
  onRollback?: (state: GestureSnapshot) => void
}

export interface PointerGestureController { cancel(): void; destroy(): void }

export function lockPointerAxis(x: number, y: number, tolerance = 10): 'x' | 'y' | null {
  if (Math.hypot(x, y) < tolerance) return null
  return Math.abs(x) >= Math.abs(y) ? 'x' : 'y'
}

export function createPointerGesture(element: HTMLElement, options: PointerGestureOptions = {}): PointerGestureController {
  const tolerance = Math.min(12, Math.max(8, options.tolerance ?? 10))
  type Active = {
    id: number; type: string; phase: GesturePhase; axis: GestureAxis
    origin: PointerSample; samples: PointerSample[]; event: PointerEvent
  }
  let active: Active | undefined
  let timer: ReturnType<typeof setTimeout> | undefined
  let suppressClick = false
  let clickTimer: ReturnType<typeof setTimeout> | undefined
  const originalTouchAction = element.style.touchAction
  if (options.axis === 'x') element.style.touchAction = 'pan-y'
  else if (options.axis === 'y') element.style.touchAction = 'pan-x'
  else element.style.touchAction = 'none'

  const clearTimer = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined }
  const snapshot = (session: Active, event: PointerEvent, rollback = false): GestureSnapshot => {
    const dx = event.clientX - session.origin.x
    const dy = event.clientY - session.origin.y
    return {
      pointerId: session.id, pointerType: session.type, phase: session.phase, axis: session.axis,
      origin: { x: session.origin.x, y: session.origin.y }, point: { x: event.clientX, y: event.clientY },
      delta: { x: rollback || session.axis === 'y' ? 0 : dx, y: rollback || session.axis === 'x' ? 0 : dy },
      velocity: rollback ? { x: 0, y: 0 } : velocityFromPointer(session.samples),
      elapsed: Math.max(0, event.timeStamp - session.origin.time), event,
    }
  }
  const release = (id: number) => {
    try { if (element.hasPointerCapture(id)) element.releasePointerCapture(id) } catch { /* Capture may already be revoked. */ }
  }
  const blockClick = () => {
    suppressClick = true
    if (clickTimer !== undefined) clearTimeout(clickTimer)
    clickTimer = setTimeout(() => { suppressClick = false }, 500)
  }
  const cancel = () => {
    const session = active
    if (!session) return
    active = undefined
    clearTimer()
    release(session.id)
    if (session.phase !== 'pending') blockClick()
    const cancelled = snapshot(session, session.event, true)
    try { options.onRollback?.(cancelled) } finally { options.onCancel?.(cancelled) }
  }
  const sample = (session: Active, event: PointerEvent) => {
    session.event = event
    session.samples.push({ x: event.clientX, y: event.clientY, time: event.timeStamp })
    while (session.samples.length > 2 && event.timeStamp - session.samples[0].time > 100) session.samples.shift()
    if (session.samples.length > 24) session.samples.splice(0, session.samples.length - 24)
  }
  const move = (event: PointerEvent) => {
    const session = active
    if (!session || event.pointerId !== session.id) return
    sample(session, event)
    const axis = lockPointerAxis(event.clientX - session.origin.x, event.clientY - session.origin.y, tolerance)
    if (session.phase === 'pending' && axis) {
      clearTimer()
      if (options.axis && options.axis !== 'both' && options.axis !== axis) { cancel(); return }
      session.phase = 'dragging'
      session.axis = options.axis && options.axis !== 'both' ? options.axis : options.axisLock === false ? 'both' : axis
      options.onStart?.(snapshot(session, event))
    }
    if (active !== session) return
    if (session.phase !== 'dragging') return
    if (event.cancelable) event.preventDefault()
    options.onMove?.(snapshot(session, event))
  }
  const down = (event: PointerEvent) => {
    if (active || !event.isPrimary || event.button !== 0) return
    suppressClick = false
    const origin = { x: event.clientX, y: event.clientY, time: event.timeStamp }
    const session: Active = { id: event.pointerId, type: event.pointerType, phase: 'pending', axis: options.axis ?? 'both', origin, samples: [origin], event }
    active = session
    try { element.setPointerCapture(event.pointerId) } catch { active = undefined; return }
    if (!options.onLongPress) return
    timer = setTimeout(() => {
      timer = undefined
      if (active !== session || session.phase !== 'pending') return
      session.phase = 'longpress'
      blockClick()
      options.onLongPress?.({ ...snapshot(session, session.event), elapsed: options.longPressMs ?? 450 })
    }, Math.max(0, options.longPressMs ?? 450))
  }
  const up = (event: PointerEvent) => {
    if (!active || active.id !== event.pointerId) return
    if (active.phase === 'pending') move(event)
    const session = active
    if (!session) return
    sample(session, event)
    active = undefined
    clearTimer()
    release(session.id)
    const result = snapshot(session, event)
    if (session.phase === 'pending') options.onTap?.(result)
    else if (session.phase === 'dragging') { blockClick(); options.onEnd?.(result) }
    else blockClick()
  }
  const lost = (event: PointerEvent) => { if (active?.id === event.pointerId) cancel() }
  const click = (event: MouseEvent) => {
    if (!suppressClick || event.detail === 0) return
    suppressClick = false
    event.preventDefault()
    event.stopImmediatePropagation()
  }
  const visibility = () => { if (element.ownerDocument.hidden) cancel() }
  const view = element.ownerDocument.defaultView
  element.addEventListener('pointerdown', down)
  element.addEventListener('pointermove', move)
  element.addEventListener('pointerup', up)
  element.addEventListener('pointercancel', lost)
  element.addEventListener('lostpointercapture', lost)
  element.addEventListener('click', click, true)
  view?.addEventListener('blur', cancel)
  element.ownerDocument.addEventListener('visibilitychange', visibility)
  return {
    cancel,
    destroy() {
      cancel()
      element.removeEventListener('pointerdown', down)
      element.removeEventListener('pointermove', move)
      element.removeEventListener('pointerup', up)
      element.removeEventListener('pointercancel', lost)
      element.removeEventListener('lostpointercapture', lost)
      element.removeEventListener('click', click, true)
      view?.removeEventListener('blur', cancel)
      element.ownerDocument.removeEventListener('visibilitychange', visibility)
      element.style.touchAction = originalTouchAction
      if (clickTimer !== undefined) clearTimeout(clickTimer)
    },
  }
}

export interface HoverIntentOptions {
  delay?: number
  leaveDelay?: number
  onEnter: (event: PointerEvent) => void
  onLeave?: (event?: PointerEvent) => void
}

export interface HoverIntentController extends PointerGestureController { cancelPending(): void }

export function createHoverIntent(element: HTMLElement, options: HoverIntentOptions): HoverIntentController {
  let timer: ReturnType<typeof setTimeout> | undefined
  let pendingEnter = false
  let entered = false
  const clear = () => { if (timer !== undefined) clearTimeout(timer); timer = undefined; pendingEnter = false }
  const cancel = () => {
    clear()
    if (entered) { entered = false; options.onLeave?.() }
  }
  const enter = (event: PointerEvent) => {
    if (event.pointerType === 'touch') return
    clear()
    if (entered) return
    pendingEnter = true
    timer = setTimeout(() => { timer = undefined; pendingEnter = false; entered = true; options.onEnter(event) }, Math.max(0, options.delay ?? 80))
  }
  const leave = (event: PointerEvent) => {
    clear()
    if (!entered) return
    timer = setTimeout(() => { timer = undefined; entered = false; options.onLeave?.(event) }, Math.max(0, options.leaveDelay ?? 0))
  }
  const visibility = () => { if (element.ownerDocument.hidden) cancel() }
  const view = element.ownerDocument.defaultView
  element.addEventListener('pointerenter', enter)
  element.addEventListener('pointerleave', leave)
  element.addEventListener('pointercancel', cancel)
  view?.addEventListener('blur', cancel)
  element.ownerDocument.addEventListener('visibilitychange', visibility)
  return {
    cancel,
    cancelPending() { if (pendingEnter) clear() },
    destroy() {
      cancel()
      element.removeEventListener('pointerenter', enter)
      element.removeEventListener('pointerleave', leave)
      element.removeEventListener('pointercancel', cancel)
      view?.removeEventListener('blur', cancel)
      element.ownerDocument.removeEventListener('visibilitychange', visibility)
    },
  }
}

export interface DetentOptions { velocity?: number; projectionMs?: number; hysteresis?: number; current?: number }

export function nearestDetent(value: number, detents: readonly number[], options: DetentOptions = {}): number {
  const points = detents.filter(Number.isFinite)
  if (!points.length || !Number.isFinite(value)) return value
  const projected = value + (options.velocity ?? 0) * (options.projectionMs ?? 120) / 1000
  const nearest = points.reduce((best, point) => Math.abs(point - projected) < Math.abs(best - projected) ? point : best)
  if (options.current !== undefined && points.includes(options.current) && Math.abs(options.current - projected) <= Math.abs(nearest - projected) + (options.hysteresis ?? 0)) return options.current
  return nearest
}

export interface MagneticDetentOptions extends DetentOptions, SpringOptions {
  detents: readonly number[]
  initial?: number
  onDetent?: (value: number) => void
  animate?: () => boolean
}

export interface DetentThresholds { enterThreshold?: number; exitThreshold?: number }

export interface MagneticDetentController {
  readonly value: number
  readonly target: number
  readonly spring: SpringController
  drag(value: number, velocity?: number): void
  release(velocity?: number): number
  snap(value: number, velocity?: number): number
  resolve(value: number, thresholds?: DetentThresholds): number
  reset(): void
  rollback(): void
  destroy(): void
}

export function createMagneticDetents(options: MagneticDetentOptions): MagneticDetentController {
  let committed = nearestDetent(options.initial ?? options.detents.find(Number.isFinite) ?? 0, options.detents)
  let rollbackValue = committed
  let dragging = false
  let latched: number | undefined
  const spring = createSpring(committed, options)
  const snap = (value: number, velocity = spring.velocity) => {
    dragging = false
    committed = nearestDetent(value, options.detents, { ...options, current: committed, velocity })
    if (options.animate?.() === false) {
      spring.set(committed)
      options.onRest?.(committed)
      options.onDetent?.(committed)
      return committed
    }
    spring.to(committed, { velocity, onRest: rest => { options.onRest?.(rest); options.onDetent?.(rest) } })
    return committed
  }
  return {
    get value() { return spring.value },
    get target() { return spring.target },
    spring,
    resolve(value, { enterThreshold = 2, exitThreshold = 4 } = {}) {
      if (!Number.isFinite(value)) return value
      const enter = Math.max(0, enterThreshold)
      const exit = Math.max(enter, exitThreshold)
      if (latched !== undefined && Math.abs(value - latched) <= exit) return latched
      latched = undefined
      const nearest = nearestDetent(value, options.detents)
      if (options.detents.includes(nearest) && Math.abs(value - nearest) <= enter) latched = nearest
      return latched ?? value
    },
    reset() { latched = undefined },
    drag(value, velocity = 0) {
      if (!dragging) rollbackValue = committed
      dragging = true
      spring.set(value, velocity)
    },
    release(velocity = spring.velocity) { return snap(spring.value, velocity) },
    snap,
    rollback() {
      latched = undefined
      dragging = false
      committed = rollbackValue
      if (options.animate?.() === false) spring.set(committed)
      else spring.to(committed, { velocity: spring.velocity })
    },
    destroy() { spring.stop() },
  }
}
