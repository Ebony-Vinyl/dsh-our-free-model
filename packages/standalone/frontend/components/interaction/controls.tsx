import * as React from 'react'
import { hapticFeedback, useMagneticDetents, usePointerDrag } from './hooks'
import type { DragSample, PointerDragOptions } from './hooks'
import './interaction.css'

const clamp = (value: number, min: number, max: number) => Math.max(min, Math.min(max, value))
export type SliderProps = Omit<React.HTMLAttributes<HTMLDivElement>, 'onChange' | 'defaultValue'> & {
  value?: number; defaultValue?: number; min?: number; max?: number; step?: number; disabled?: boolean
  orientation?: 'horizontal' | 'vertical'; detents?: readonly number[]
  onValueChange?: (value: number) => void; onValueCommit?: (value: number) => void
  formatValue?: (value: number) => string
}

export function Slider({ value: controlledValue, defaultValue, min = 0, max = 100, step = 1,
  disabled = false, orientation = 'horizontal', detents, onValueChange, onValueCommit, formatValue,
  className = '', onKeyDown, onBlur, style, ...props }: SliderProps) {
  const upper = Math.max(min, max)
  const span = upper - min
  const interval = Number.isFinite(step) && step > 0 ? step : 1
  const normalize = (next: number) => next >= upper ? upper : next <= min ? min
    : clamp(Number((min + Math.round((next - min) / interval) * interval).toFixed(8)), min, upper)
  const [localValue, setLocalValue] = React.useState(defaultValue ?? min)
  const value = normalize(controlledValue ?? localValue)
  const current = React.useRef(value)
  const committed = React.useRef(value)
  current.current = value
  const root = React.useRef<HTMLDivElement>(null)
  const origin = React.useRef(value)
  const vertical = orientation === 'vertical'
  const magnetic = useMagneticDetents({ detents: detents ?? [min, min + span / 2, upper],
    enterThreshold: span * .018, exitThreshold: span * .04 })
  const change = (next: number) => {
    next = normalize(next)
    if (next === current.current) return
    current.current = next
    if (controlledValue === undefined) setLocalValue(next)
    onValueChange?.(next)
  }
  const commit = () => {
    if (committed.current !== current.current) { committed.current = current.current; hapticFeedback(); onValueCommit?.(current.current) }
  }
  const atPointer = (sample: DragSample) => {
    const node = root.current
    if (!node || !span) return value
    const bounds = node.getBoundingClientRect()
    const rtl = getComputedStyle(node).direction === 'rtl'
    let ratio = vertical ? 1 - (sample.y - bounds.top) / Math.max(1, bounds.height) : (sample.x - bounds.left) / Math.max(1, bounds.width)
    if (!vertical && rtl) ratio = 1 - ratio
    return magnetic.snap(min + clamp(ratio, 0, 1) * span)
  }
  const drag = usePointerDrag<HTMLDivElement>({ axis: vertical ? 'y' : 'x', disabled,
    onPress: () => { origin.current = current.current; root.current?.focus({ preventScroll: true }); magnetic.reset() },
    onTap: sample => { change(atPointer(sample)); commit(); magnetic.reset() },
    onStart: sample => change(atPointer(sample)), onMove: sample => change(atPointer(sample)), onEnd: commit,
    onCancel: () => { change(origin.current); magnetic.reset() },
  }, root)
  const percent = span ? (value - min) / span * 100 : 0
  return <div {...props} {...drag.dragProps} ref={root} role="slider" tabIndex={disabled ? -1 : props.tabIndex ?? 0}
    aria-valuemin={min} aria-valuemax={upper} aria-valuenow={value} aria-valuetext={formatValue?.(value)}
    aria-disabled={disabled || undefined} aria-orientation={orientation}
    className={`ofm-slider ${vertical ? 'is-vertical' : ''} ${drag.dragging ? 'is-dragging' : ''} ${className}`}
    style={{ ...style, '--ofm-slider-value': `${percent}%` } as React.CSSProperties}
    onClick={event => {
      props.onClick?.(event)
    }}
    onKeyDown={event => {
      onKeyDown?.(event)
      if (event.defaultPrevented || disabled || event.altKey || event.ctrlKey || event.metaKey) return
      const rtl = root.current && getComputedStyle(root.current).direction === 'rtl'
      const page = Math.max(interval, span / 10)
      const changes: Record<string, number> = { ArrowUp: interval, ArrowDown: -interval,
        ArrowRight: rtl ? -interval : interval, ArrowLeft: rtl ? interval : -interval,
        PageUp: page, PageDown: -page }
      let next = changes[event.key] === undefined ? undefined : current.current + changes[event.key]
      if (event.key === 'Home') next = min
      if (event.key === 'End') next = upper
      if (event.key === 'Escape' && drag.dragging) { event.preventDefault(); event.stopPropagation(); drag.cancel(); return }
      if (next === undefined) return
      event.preventDefault(); change(next); magnetic.reset()
    }} onKeyUp={event => {
      props.onKeyUp?.(event)
      if (['ArrowUp', 'ArrowDown', 'ArrowRight', 'ArrowLeft', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key)) commit()
    }} onBlur={event => { onBlur?.(event); commit() }}>
    <span className="ofm-slider-track" aria-hidden="true"><span className="ofm-slider-fill" /></span>
    <span className="ofm-slider-thumb" aria-hidden="true" />
  </div>
}

export type SegmentOption = { value: string; label: React.ReactNode; disabled?: boolean; 'aria-label'?: string }
export type SegmentedControlProps = Omit<React.HTMLAttributes<HTMLDivElement>, 'onChange' | 'defaultValue'> & {
  options: readonly SegmentOption[]; value?: string; defaultValue?: string
  onValueChange?: (value: string) => void; disabled?: boolean
}

export function SegmentedControl({ options, value: controlledValue, defaultValue, onValueChange,
  disabled = false, className = '', onKeyDown, ...props }: SegmentedControlProps) {
  const [local, setLocal] = React.useState(defaultValue ?? options.find(option => !option.disabled)?.value ?? '')
  const value = controlledValue ?? local
  const selectedIndex = options.findIndex(option => option.value === value)
  const enabled = options.map((option, index) => !disabled && !option.disabled ? index : -1).filter(index => index >= 0)
  const root = React.useRef<HTMLDivElement>(null)
  const start = React.useRef(value)
  const draggingIndex = React.useRef(selectedIndex)
  const didDrag = React.useRef(false)
  const magnetic = useMagneticDetents({ detents: enabled, enterThreshold: .4, exitThreshold: .65 })
  const select = (index: number, feedback = true) => {
    const option = options[index]
    if (!option || option.disabled || disabled || option.value === value) return
    if (controlledValue === undefined) setLocal(option.value)
    if (feedback) hapticFeedback()
    onValueChange?.(option.value)
  }
  const atPointer = (sample: DragSample) => {
    const buttons = root.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]')
    if (!buttons?.length) return
    const centers = Array.from(buttons, button => { const bounds = button.getBoundingClientRect(); return bounds.left + bounds.width / 2 })
    let coordinate = centers.reduce((best, center, index) => Math.abs(sample.x - center) < Math.abs(sample.x - centers[best]) ? index : best, 0)
    const rtl = centers.length > 1 && centers[1] < centers[0]
    const neighbor = sample.x >= centers[coordinate] ? coordinate + (rtl ? -1 : 1) : coordinate + (rtl ? 1 : -1)
    if (centers[neighbor] !== undefined) coordinate += (sample.x - centers[coordinate]) / (centers[neighbor] - centers[coordinate]) * (neighbor - coordinate)
    const index = Math.round(magnetic.snap(coordinate))
    if (!enabled.includes(index) || index === draggingIndex.current) return
    draggingIndex.current = index; select(index, false)
  }
  const drag = usePointerDrag<HTMLDivElement>({ axis: 'x', disabled,
    onPress: () => { start.current = value; draggingIndex.current = selectedIndex; didDrag.current = false; magnetic.reset() },
    onStart: sample => { didDrag.current = true; atPointer(sample) }, onMove: atPointer,
    onTap: sample => {
      const buttons = root.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]')
      const index = Array.from(buttons ?? []).findIndex(button => {
        const rect = button.getBoundingClientRect()
        return sample.x >= rect.left && sample.x <= rect.right && sample.y >= rect.top && sample.y <= rect.bottom
      })
      if (index < 0) return
      select(index); buttons?.[index]?.focus({ preventScroll: true })
    },
    onEnd: () => {
      const buttons = root.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]')
      buttons?.[draggingIndex.current]?.focus({ preventScroll: true })
    },
    onCancel: () => {
      if (!didDrag.current) return
      if (controlledValue === undefined) setLocal(start.current)
      onValueChange?.(start.current); magnetic.reset()
    },
  }, root)
  return <div {...props} {...drag.dragProps} ref={root} role="radiogroup" aria-disabled={disabled || undefined}
    className={`ofm-segmented ${className}`} onKeyDown={event => {
      onKeyDown?.(event)
      if (event.defaultPrevented || !enabled.length || disabled) return
      if (event.key === 'Escape' && drag.dragging) { event.preventDefault(); event.stopPropagation(); drag.cancel(); return }
      const currentIndex = Number((event.target as HTMLElement).closest('[data-segment-index]')?.getAttribute('data-segment-index') ?? selectedIndex)
      const position = Math.max(0, enabled.indexOf(currentIndex))
      const rtl = root.current && getComputedStyle(root.current).direction === 'rtl'
      let next: number | undefined
      if (event.key === 'ArrowRight' || event.key === 'ArrowDown') next = enabled[(position + (rtl && event.key === 'ArrowRight' ? -1 : 1) + enabled.length) % enabled.length]
      if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') next = enabled[(position + (rtl && event.key === 'ArrowLeft' ? 1 : -1) + enabled.length) % enabled.length]
      if (event.key === 'Home') next = enabled[0]
      if (event.key === 'End') next = enabled.at(-1)
      if (next === undefined) return
      event.preventDefault(); select(next)
      root.current?.querySelectorAll<HTMLButtonElement>('[role="radio"]')[next]?.focus()
    }}>{options.map((option, index) => <button key={option.value} type="button" role="radio"
      aria-checked={option.value === value} aria-label={option['aria-label']} disabled={disabled || option.disabled}
      tabIndex={index === (enabled.includes(selectedIndex) ? selectedIndex : enabled[0]) ? 0 : -1}
      data-segment-index={index} className={option.value === value ? 'is-selected' : undefined}
      onClick={event => { if (event.detail === 0) select(index) }}>{option.label}</button>)}</div>
}

export type DragHandleProps = Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, 'onDrag' | 'onDragStart' | 'onDragEnd'> &
  PointerDragOptions & {
    onKeyboardMove?: (direction: 'left' | 'right' | 'up' | 'down', amount: number) => void
    onKeyboardStart?: () => void; onKeyboardCommit?: () => void; onKeyboardCancel?: () => void
  }

export function DragHandle({ axis = 'lock', tolerance, disabled, onPress, onTap, onStart, onMove, onEnd, onCancel, onKeyboardMove,
  onKeyboardStart, onKeyboardCommit, onKeyboardCancel, onKeyDown, className = '', children, style, ...props }: DragHandleProps) {
  const [grabbed, setGrabbed] = React.useState(false)
  const drag = usePointerDrag<HTMLButtonElement>({ axis, tolerance, disabled, onPress, onTap, onStart,
    onMove, onEnd: sample => { hapticFeedback(); onEnd?.(sample) }, onCancel })
  const descriptionId = React.useId()
  return <>
    <button type="button" {...props} {...drag.dragProps} disabled={disabled}
      className={`ofm-drag-handle ${drag.dragging || grabbed ? 'is-dragging' : ''} ${className}`}
      aria-pressed={grabbed || drag.dragging} aria-describedby={[props['aria-describedby'], descriptionId].filter(Boolean).join(' ')}
      style={{ ...style, touchAction: axis === 'x' ? 'pan-y' : axis === 'y' ? 'pan-x' : 'none' }}
      onKeyDown={event => {
        onKeyDown?.(event)
        if (event.defaultPrevented || disabled) return
        if (event.key === 'Escape' && (grabbed || drag.dragging)) {
          event.preventDefault(); event.stopPropagation()
          if (grabbed) onKeyboardCancel?.()
          setGrabbed(false); drag.cancel(); return
        }
        if (event.key === ' ' || event.key === 'Enter') {
          event.preventDefault()
          if (event.repeat) return
          if (grabbed) onKeyboardCommit?.(); else onKeyboardStart?.()
          setGrabbed(!grabbed); hapticFeedback(); return
        }
        const directions: Record<string, 'left' | 'right' | 'up' | 'down'> = { ArrowLeft: 'left', ArrowRight: 'right', ArrowUp: 'up', ArrowDown: 'down' }
        if (!grabbed || !directions[event.key]) return
        const direction = directions[event.key]
        if ((axis === 'x' && ['up', 'down'].includes(direction)) || (axis === 'y' && ['left', 'right'].includes(direction))) return
        event.preventDefault(); onKeyboardMove?.(direction, event.shiftKey ? 10 : 1)
      }}>{children ?? <span aria-hidden="true">⠿</span>}</button>
    <span id={descriptionId} className="ofm-sr-only">{typeof document !== 'undefined' && document.documentElement.lang.startsWith('zh')
      ? '按空格或回车开始移动，方向键调整，空格确认，Escape 取消。'
      : 'Press Space or Enter to move, arrow keys to adjust, Space to confirm, Escape to cancel.'}</span>
  </>
}
