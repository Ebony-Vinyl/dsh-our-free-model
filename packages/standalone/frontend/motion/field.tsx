import { useEffect } from 'react'
import { getMotionState, subscribeMotionQuality, type MotionQuality } from './quality'

type Particle = { x: number; y: number; vx: number; vy: number; r: number; a: number }
const HOST_ID = 'ofm-motion-field'

export function mountMotionField(): () => void {
  if (typeof document === 'undefined' || !document.body) return () => {}
  if (document.getElementById(HOST_ID)) return () => {}

  const host = document.createElement('div')
  host.id = HOST_ID
  host.className = 'm-field'
  host.setAttribute('aria-hidden', 'true')
  for (const name of ['aurora', 'grid', 'scan', 'grain']) {
    const layer = document.createElement('div')
    layer.className = `m-${name}`
    host.appendChild(layer)
  }
  document.body.appendChild(host)

  let canvas: HTMLCanvasElement | undefined
  let context: CanvasRenderingContext2D | null = null
  let particles: Particle[] = []
  let width = window.innerWidth
  let height = window.innerHeight
  let quality: MotionQuality = 'low'
  let timer: ReturnType<typeof setTimeout> | undefined
  let resizeTimer: ReturnType<typeof setTimeout> | undefined
  let frame = 0
  let last = 0
  let tint = '#000'
  let alpha = 0.45
  let destroyed = false

  const theme = () => {
    const dark = document.documentElement.dataset.theme === 'dark'
    tint = dark ? '#fff' : '#000'
    alpha = dark ? 1 : 0.45
  }
  const stop = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
    if (frame) cancelAnimationFrame(frame)
    frame = 0
    last = 0
  }
  const removeCanvas = () => {
    stop()
    canvas?.remove()
    canvas = undefined
    context = null
    particles = []
  }
  const resize = () => {
    width = window.innerWidth
    height = window.innerHeight
    if (!canvas || !context) return
    const dpr = Math.min(quality === 'high' ? 1.5 : 1, window.devicePixelRatio || 1)
    canvas.width = Math.round(width * dpr)
    canvas.height = Math.round(height * dpr)
    context.setTransform(dpr, 0, 0, dpr, 0, 0)
    const count = Math.round(Math.min(quality === 'high' ? 36 : 14, Math.max(8, width * height / (quality === 'high' ? 50000 : 110000))))
    particles = Array.from({ length: count }, () => ({
      x: Math.random() * width, y: Math.random() * height,
      vx: (Math.random() - 0.5) * 5, vy: -Math.random() * 7 - 2,
      r: Math.random() * 1.2 + 0.5, a: Math.random() * 0.3 + 0.08,
    }))
  }
  const draw = (now: number) => {
    frame = 0
    if (!context || destroyed || quality === 'low' || document.hidden) return
    const dt = last ? Math.min((now - last) / 1000, 0.12) : 0
    last = now
    context.clearRect(0, 0, width, height)
    context.fillStyle = tint
    for (const particle of particles) {
      particle.x += particle.vx * dt
      particle.y += particle.vy * dt
      if (particle.y < -4) particle.y = height + 4
      if (particle.x < -4) particle.x = width + 4
      if (particle.x > width + 4) particle.x = -4
      context.globalAlpha = particle.a * alpha
      context.fillRect(particle.x, particle.y, particle.r, particle.r)
    }
    context.globalAlpha = 1
    schedule()
  }
  const schedule = () => {
    if (destroyed || quality === 'low' || document.hidden || timer !== undefined || frame) return
    timer = setTimeout(() => {
      timer = undefined
      if (quality !== 'low' && !document.hidden && !destroyed) frame = requestAnimationFrame(draw)
    }, quality === 'high' ? 1000 / 24 : 1000 / 12)
  }
  const sync = () => {
    const state = getMotionState()
    const next = state.quality
    const changed = next !== quality
    quality = next
    if (next === 'low' || !state.visible || !state.enabled || width < 700) { removeCanvas(); return }
    if (!canvas) {
      canvas = document.createElement('canvas')
      canvas.className = 'm-dust'
      context = canvas.getContext('2d', { alpha: true })
      if (!context) { canvas = undefined; return }
      host.appendChild(canvas)
      resize()
    } else if (changed) resize()
    schedule()
  }
  const onResize = () => {
    if (resizeTimer !== undefined) clearTimeout(resizeTimer)
    resizeTimer = setTimeout(() => { resizeTimer = undefined; resize(); sync() }, 120)
  }
  theme()
  const unsubscribe = subscribeMotionQuality(sync)
  const observer = typeof MutationObserver === 'function' ? new MutationObserver(theme) : undefined
  observer?.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
  window.addEventListener('resize', onResize, { passive: true })

  return () => {
    destroyed = true
    unsubscribe()
    observer?.disconnect()
    window.removeEventListener('resize', onResize)
    if (resizeTimer !== undefined) clearTimeout(resizeTimer)
    removeCanvas()
    host.remove()
  }
}

export function useMotionField(): void {
  useEffect(() => mountMotionField(), [])
}
