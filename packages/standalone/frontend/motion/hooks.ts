import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { clamp, easeOutExpo, lerp, motionAllowed, onFrame, saveMotionPreference } from './index'
import { createSpring } from './spring'
import { createHoverIntent, createMagneticDetents, type HoverIntentOptions, type MagneticDetentController, type MagneticDetentOptions } from './gesture'
import { subscribeMotionQuality, type MotionState } from './quality'

function useInViewport<T extends Element>(ref: RefObject<T | null>, enabled = true): RefObject<boolean> {
  const visible = useRef(true)
  useEffect(() => {
    const node = ref.current
    if (!enabled || !node || typeof IntersectionObserver !== 'function') return
    const observer = new IntersectionObserver(entries => {
      visible.current = entries.some(entry => entry.isIntersecting)
    }, { rootMargin: '80px' })
    observer.observe(node)
    return () => observer.disconnect()
  }, [ref, enabled])
  return visible
}

function adaptiveEffect(setup: () => () => void): () => void {
  let cleanup: (() => void) | undefined
  let previous: Readonly<MotionState> | undefined
  const unsubscribe = subscribeMotionQuality(state => {
    if (previous?.quality === state.quality && previous.visible === state.visible && previous.enabled === state.enabled && previous.reduced === state.reduced) return
    previous = state
    cleanup?.()
    cleanup = state.quality !== 'low' && state.visible && state.enabled && !state.reduced ? setup() : undefined
  })
  return () => { unsubscribe(); cleanup?.() }
}

export function useSpotlight<T extends HTMLElement = HTMLDivElement>(): RefObject<T | null> {
  const ref = useRef<T | null>(null)
  useEffect(() => {
    const node = ref.current
    if (!node) return
    return adaptiveEffect(() => {
      let frame = 0
      let pending: { x: number; y: number } | undefined
      const write = () => {
        frame = 0
        if (!pending) return
        node.style.setProperty('--spot-x', `${pending.x}%`)
        node.style.setProperty('--spot-y', `${pending.y}%`)
        pending = undefined
      }
      const move = (event: PointerEvent) => {
        if (event.pointerType === 'touch') return
        const rect = node.getBoundingClientRect()
        if (!rect.width || !rect.height) return
        pending = { x: (event.clientX - rect.left) / rect.width * 100, y: (event.clientY - rect.top) / rect.height * 100 }
        if (!frame) frame = requestAnimationFrame(write)
      }
      node.addEventListener('pointermove', move, { passive: true })
      return () => {
        node.removeEventListener('pointermove', move)
        if (frame) cancelAnimationFrame(frame)
        node.style.removeProperty('--spot-x')
        node.style.removeProperty('--spot-y')
      }
    })
  }, [])
  return ref
}

export function useTilt<T extends HTMLElement = HTMLDivElement>(max = 6, lift = 4): RefObject<T | null> {
  const ref = useRef<T | null>(null)
  const visible = useInViewport(ref)
  useEffect(() => {
    const node = ref.current
    if (!node || max <= 0) return
    return adaptiveEffect(() => {
      if (typeof window.matchMedia === 'function' && !window.matchMedia('(hover: hover)').matches) return () => {}
      let x = 0
      let y = 0
      const apply = () => {
        node.style.setProperty('--tilt-x', `${x}deg`)
        node.style.setProperty('--tilt-y', `${y}deg`)
        node.style.setProperty('--tilt-lift', `${-(Math.abs(x) + Math.abs(y)) / max * lift / 2}px`)
        node.style.setProperty('--sheen-a', `${Math.abs(y) / max * 0.8 + 0.2}`)
      }
      const rest = () => { if (!sx.running && !sy.running) node.classList.remove('is-tracking') }
      const sx = createSpring(0, { onUpdate: value => { x = value; apply() }, onRest: rest })
      const sy = createSpring(0, { onUpdate: value => { y = value; apply() }, onRest: rest })
      const move = (event: PointerEvent) => {
        if (!visible.current || event.pointerType === 'touch') return
        const rect = node.getBoundingClientRect()
        if (!rect.width || !rect.height) return
        node.classList.add('is-tracking')
        sx.to(clamp(-((event.clientY - rect.top) / rect.height - 0.5) * 2 * max, -max, max))
        sy.to(clamp(((event.clientX - rect.left) / rect.width - 0.5) * 2 * max, -max, max))
      }
      const leave = () => { sx.to(0); sy.to(0) }
      node.addEventListener('pointermove', move, { passive: true })
      node.addEventListener('pointerleave', leave, { passive: true })
      node.addEventListener('pointercancel', leave, { passive: true })
      return () => {
        node.removeEventListener('pointermove', move)
        node.removeEventListener('pointerleave', leave)
        node.removeEventListener('pointercancel', leave)
        sx.stop()
        sy.stop()
        node.classList.remove('is-tracking')
        for (const property of ['--tilt-x', '--tilt-y', '--tilt-lift', '--sheen-a']) node.style.removeProperty(property)
      }
    })
  }, [max, lift, visible])
  return ref
}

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

export function useCountUp(target: number, duration = 900): number {
  const [value, setValue] = useState(() => motionAllowed() ? 0 : target)
  const current = useRef(value)
  useEffect(() => {
    let stop: (() => void) | undefined
    const write = (next: number) => { current.current = next; setValue(next) }
    const unsubscribe = subscribeMotionQuality(state => {
      stop?.()
      stop = undefined
      if (state.quality === 'low' || !Number.isFinite(target) || duration <= 0 || !Number.isFinite(duration)) { write(target); return }
      const origin = current.current
      if (origin === target) return
      let elapsed = 0
      stop = onFrame(delta => {
        elapsed += delta
        const progress = clamp(elapsed / duration, 0, 1)
        write(lerp(origin, target, easeOutExpo(progress)))
        if (progress >= 1) { write(target); stop?.(); stop = undefined }
      })
    })
    return () => { stop?.(); unsubscribe() }
  }, [target, duration])
  return value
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

export type UseHoverIntentOptions = Partial<HoverIntentOptions> & { enabled?: boolean; onChange?: (active: boolean) => void }

export function useHoverIntent<T extends HTMLElement = HTMLDivElement>(options: UseHoverIntentOptions = {}): RefObject<T | null> {
  const ref = useRef<T | null>(null)
  const latest = useRef(options)
  latest.current = options
  useEffect(() => {
    const node = ref.current
    if (!node || options.enabled === false) return
    const controller = createHoverIntent(node, {
      delay: options.delay, leaveDelay: options.leaveDelay,
      onEnter: event => {
        node.dataset.hoverIntent = 'true'
        latest.current.onEnter?.(event)
        latest.current.onChange?.(true)
      },
      onLeave: event => {
        node.dataset.hoverIntent = 'false'
        latest.current.onLeave?.(event)
        latest.current.onChange?.(false)
      },
    })
    return () => { controller.destroy(); delete node.dataset.hoverIntent }
  }, [options.delay, options.leaveDelay, options.enabled])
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

export function useMagnetic<T extends HTMLElement = HTMLButtonElement>(max = 3): RefObject<T | null> {
  const ref = useRef<T | null>(null)
  useEffect(() => {
    const node = ref.current
    if (!node) return
    return adaptiveEffect(() => {
      if (typeof window.matchMedia === 'function' && !window.matchMedia('(hover: hover)').matches) return () => {}
      const move = (event: PointerEvent) => {
        if (event.pointerType === 'touch') return
        const rect = node.getBoundingClientRect()
        if (!rect.width || !rect.height) return
        const dx = (event.clientX - rect.left - rect.width / 2) / (rect.width / 2)
        const dy = (event.clientY - rect.top - rect.height / 2) / (rect.height / 2)
        node.style.setProperty('--mag-x', `${clamp(dx, -1, 1) * max}px`)
        node.style.setProperty('--mag-y', `${clamp(dy, -1, 1) * max}px`)
      }
      const reset = () => { node.style.removeProperty('--mag-x'); node.style.removeProperty('--mag-y') }
      node.addEventListener('pointermove', move, { passive: true })
      node.addEventListener('pointerleave', reset, { passive: true })
      node.addEventListener('pointercancel', reset, { passive: true })
      return () => {
        node.removeEventListener('pointermove', move)
        node.removeEventListener('pointerleave', reset)
        node.removeEventListener('pointercancel', reset)
        reset()
      }
    })
  }, [max])
  return ref
}

export function useParallax<T extends HTMLElement = HTMLDivElement>(strength = 12): RefObject<T | null> {
  const ref = useRef<T | null>(null)
  const visible = useInViewport(ref)
  useEffect(() => {
    const node = ref.current
    if (!node) return
    return adaptiveEffect(() => {
      let frame = 0
      const update = () => {
        frame = 0
        if (!visible.current) return
        const rect = node.getBoundingClientRect()
        const offset = (rect.top + rect.height / 2 - window.innerHeight / 2) / window.innerHeight
        node.style.setProperty('--par-y', `${clamp(offset, -1, 1) * strength}px`)
      }
      const scroll = () => { if (!frame) frame = requestAnimationFrame(update) }
      update()
      window.addEventListener('scroll', scroll, { passive: true })
      window.addEventListener('resize', scroll, { passive: true })
      return () => {
        window.removeEventListener('scroll', scroll)
        window.removeEventListener('resize', scroll)
        if (frame) cancelAnimationFrame(frame)
        node.style.removeProperty('--par-y')
      }
    })
  }, [strength, visible])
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
