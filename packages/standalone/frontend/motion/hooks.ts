import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { clamp, easeOutExpo, lerp, motionAllowed, onFrame, saveMotionPreference } from './index'
import { createMagneticDetents, type MagneticDetentController, type MagneticDetentOptions } from './gesture'
import { subscribeMotionQuality } from './quality'

export function useReveal<T extends HTMLElement = HTMLDivElement>(count = 0): RefObject<T | null> {
  const ref = useRef<T | null>(null)
  useEffect(() => {
    const node = ref.current
    if (!node) return
    if (!motionAllowed() || typeof IntersectionObserver !== 'function') {
      node.classList.add('is-revealed')
      return
    }
    node.classList.add('is-armed')
    const fallback = window.setTimeout(() => node.classList.add('is-revealed'), 400)
    const observer = new IntersectionObserver(entries => {
      if (!entries.some(entry => entry.isIntersecting)) return
      node.classList.add('is-revealed')
      window.clearTimeout(fallback)
      observer.disconnect()
    }, { rootMargin: '0px 0px 300% 0px' })
    observer.observe(node)
    return () => { window.clearTimeout(fallback); observer.disconnect() }
  }, [count])
  return ref
}

export interface AnimatedNumberOptions {
  format?: (value: number) => string
  duration?: number
  enabled?: boolean
}

export function useAnimatedNumber<T extends HTMLElement = HTMLSpanElement>(value: number, options: AnimatedNumberOptions = {}): RefObject<T | null> {
  const ref = useRef<T | null>(null)
  const current = useRef(0)
  const reservedWidth = useRef(0)
  const format = useRef(options.format)
  format.current = options.format
  const { duration = 900, enabled = true } = options
  useLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    const numeric = node.style.fontVariantNumeric
    const minimum = node.style.minInlineSize
    const display = node.style.display
    node.style.fontVariantNumeric = 'tabular-nums'
    if (window.getComputedStyle(node).display === 'inline') node.style.display = 'inline-block'
    return () => {
      node.style.fontVariantNumeric = numeric
      node.style.minInlineSize = minimum
      node.style.display = display
      reservedWidth.current = 0
    }
  }, [])
  useLayoutEffect(() => {
    const node = ref.current
    if (!node) return
    const write = (next: number) => {
      current.current = next
      const text = format.current ? format.current(next) : String(Math.round(next))
      if (node.textContent !== text) node.textContent = text
    }
    const origin = Number.isFinite(current.current) ? current.current : value
    write(value)
    // Reserve the final width once, so digit changes do not shift adjacent content.
    const range = node.ownerDocument.createRange()
    range.selectNodeContents(node)
    const width = range.getBoundingClientRect().width
    range.detach()
    reservedWidth.current = Math.max(reservedWidth.current, Math.ceil(width))
    if (reservedWidth.current > 0) node.style.minInlineSize = `${reservedWidth.current}px`
    current.current = origin
    let stop: (() => void) | undefined
    const unsubscribe = subscribeMotionQuality(state => {
      stop?.()
      stop = undefined
      if (!enabled || state.quality === 'low' || duration <= 0 || !Number.isFinite(duration) || !Number.isFinite(value)) { write(value); return }
      const from = current.current
      if (from === value) { write(value); return }
      write(from)
      let elapsed = 0
      stop = onFrame(delta => {
        elapsed += delta
        const progress = clamp(elapsed / duration, 0, 1)
        write(lerp(from, value, easeOutExpo(progress)))
        if (progress >= 1) { write(value); stop?.(); stop = undefined }
      })
    })
    return () => { stop?.(); unsubscribe() }
  }, [value, duration, enabled, options.format])
  return ref
}

export function useMagneticDetents(options: MagneticDetentOptions): RefObject<MagneticDetentController | null> {
  const ref = useRef<MagneticDetentController | null>(null)
  const latest = useRef(options)
  latest.current = options
  const detentsKey = options.detents.join(',')
  useEffect(() => {
    const controller = createMagneticDetents({
      ...latest.current,
      animate: () => motionAllowed() && latest.current.animate?.() !== false,
      onUpdate: (value, state) => latest.current.onUpdate?.(value, state),
      onRest: value => latest.current.onRest?.(value),
      onDetent: value => latest.current.onDetent?.(value),
    })
    ref.current = controller
    const unsubscribe = subscribeMotionQuality(state => {
      if (state.quality === 'low') controller.spring.set(controller.target)
    })
    return () => { unsubscribe(); controller.destroy(); ref.current = null }
  }, [detentsKey, options.initial, options.stiffness, options.damping, options.mass, options.precision, options.restSpeed, options.projectionMs, options.hysteresis])
  return ref
}

export function useMotionSetting(): [boolean, (next: boolean) => void] {
  const [on, setOn] = useState(() => {
    try { return window.localStorage?.getItem('ofm-motion') !== 'off' } catch { return true }
  })
  const toggle = useCallback((next: boolean) => { setOn(next); saveMotionPreference(next) }, [])
  useEffect(() => { saveMotionPreference(on) }, [on])
  return [on, toggle]
}
