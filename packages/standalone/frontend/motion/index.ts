import { getMotionState, refreshMotionQuality } from './quality'

export * from './quality'
export * from './spring'
export * from './gesture'

export const clamp = (value: number, min: number, max: number) => value < min ? min : value > max ? max : value

export const lerp = (from: number, to: number, t: number) => from + (to - from) * t

/** 系统的减少动效偏好。每次调用都重新读取，用户改系统设置后无需刷新。 */
export function reduced(): boolean {
  return getMotionState().reduced
}

/** 用户的动效开关，存在 localStorage['ofm-motion']（'off' 表示关闭，缺省为开）。 */
export function motionPreference(): boolean {
  try { return window.localStorage?.getItem('ofm-motion') !== 'off' } catch { return true }
}

export function saveMotionPreference(on: boolean): void {
  try { window.localStorage?.setItem('ofm-motion', on ? 'on' : 'off') } catch { /* 存储不可用时仅本次会话生效 */ }
  if (typeof document !== 'undefined') document.documentElement.dataset.motion = on ? 'on' : 'off'
  refreshMotionQuality()
}

/** 动效是否应该运行：系统允许 + 用户允许 + 页面可见。 */
export function motionAllowed(): boolean {
  const state = getMotionState()
  return state.quality !== 'low' && state.enabled && state.visible && !state.reduced
}

/**
 * 共享 rAF 循环。
 *
 * 没有订阅者时停表；订阅方负责质量与可见性变化时退订。
 */
type Tick = (delta: number) => void
const ticks = new Set<Tick>()
let frame = 0
let last = 0
let ticking = false

function loop(now: number) {
  frame = 0
  ticking = true
  const delta = last ? Math.min(now - last, 48) : 16
  last = now
  for (const tick of [...ticks]) {
    if (!ticks.has(tick)) continue
    try { tick(delta) } catch { ticks.delete(tick) }
  }
  ticking = false
  frame = ticks.size ? requestAnimationFrame(loop) : 0
  if (!ticks.size) last = 0
}

/** 订阅共享循环，返回退订函数。 */
export function onFrame(tick: Tick): () => void {
  ticks.add(tick)
  if (!frame && !ticking) frame = requestAnimationFrame(loop)
  return () => {
    ticks.delete(tick)
    if (!ticks.size && frame) { cancelAnimationFrame(frame); frame = 0; last = 0 }
  }
}

/** 数字滚动用的缓出曲线（指数衰减），比线性自然。 */
export function easeOutExpo(t: number): number {
  return t >= 1 ? 1 : 1 - Math.pow(2, -10 * clamp(t, 0, 1))
}
