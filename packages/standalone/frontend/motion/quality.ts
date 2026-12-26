export type MotionQuality = 'low' | 'balanced' | 'high'

export interface QualityEnvironment {
  reduced: boolean
  visible: boolean
  enabled: boolean
  hardwareConcurrency?: number
  deviceMemory?: number
}

export interface MotionState {
  quality: MotionQuality
  visible: boolean
  reduced: boolean
  enabled: boolean
}

export function evaluateQuality(environment: QualityEnvironment): MotionQuality {
  const { reduced, visible, enabled, hardwareConcurrency: cores, deviceMemory: memory } = environment
  if (reduced || !visible || !enabled) return 'low'
  if ((cores !== undefined && cores > 0 && cores <= 2) || (memory !== undefined && memory > 0 && memory <= 2)) return 'low'
  if (cores !== undefined && cores >= 8 && memory !== undefined && memory >= 8) return 'high'
  return 'balanced'
}

type Listener = (state: Readonly<MotionState>) => void
const listeners = new Set<Listener>()
let state: Readonly<MotionState> = { quality: 'low', visible: false, reduced: true, enabled: true }
let dispose: (() => void) | undefined
let reducedQuery: MediaQueryList | undefined

function readEnvironment(): QualityEnvironment {
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    return { reduced: true, visible: false, enabled: true }
  }
  let enabled = document.documentElement.dataset.motion !== 'off'
  if (!document.documentElement.dataset.motion) {
    try { enabled = window.localStorage?.getItem('ofm-motion') !== 'off' } catch { /* Session preference remains available. */ }
  }
  const hardware = window.navigator as Navigator & { deviceMemory?: number }
  return {
    reduced: reducedQuery?.matches ?? (typeof window.matchMedia !== 'function' || window.matchMedia('(prefers-reduced-motion: reduce)').matches),
    visible: !document.hidden,
    enabled,
    hardwareConcurrency: hardware.hardwareConcurrency,
    deviceMemory: hardware.deviceMemory,
  }
}

export function refreshMotionQuality(): Readonly<MotionState> {
  const environment = readEnvironment()
  const next: Readonly<MotionState> = {
    quality: evaluateQuality(environment), visible: environment.visible,
    reduced: environment.reduced, enabled: environment.enabled,
  }
  const changed = next.quality !== state.quality || next.visible !== state.visible || next.reduced !== state.reduced || next.enabled !== state.enabled
  state = next
  if (typeof document !== 'undefined') {
    const root = document.documentElement
    if (!root.dataset.motion) root.dataset.motion = next.enabled ? 'on' : 'off'
    if (root.dataset.quality !== next.quality) root.dataset.quality = next.quality
    const active = String(next.visible && next.enabled && !next.reduced)
    if (root.dataset.motionActive !== active) root.dataset.motionActive = active
  }
  if (changed) for (const listener of [...listeners]) listener(state)
  return state
}

export function getMotionState(): Readonly<MotionState> {
  return dispose ? state : refreshMotionQuality()
}

export function getMotionQuality(): MotionQuality {
  return getMotionState().quality
}

function listen(): () => void {
  reducedQuery = typeof window.matchMedia === 'function' ? window.matchMedia('(prefers-reduced-motion: reduce)') : undefined
  const sync = () => { refreshMotionQuality() }
  const storage = (event: StorageEvent) => {
    if (event.key !== 'ofm-motion' && event.key !== null) return
    document.documentElement.dataset.motion = event.newValue === 'off' ? 'off' : 'on'
    sync()
  }
  if (reducedQuery?.addEventListener) reducedQuery.addEventListener('change', sync)
  else reducedQuery?.addListener(sync)
  document.addEventListener('visibilitychange', sync)
  window.addEventListener('focus', sync)
  window.addEventListener('pageshow', sync)
  window.addEventListener('storage', storage)
  const observer = typeof MutationObserver === 'function' ? new MutationObserver(sync) : undefined
  observer?.observe(document.documentElement, { attributes: true, attributeFilter: ['data-motion'] })
  return () => {
    if (reducedQuery?.removeEventListener) reducedQuery.removeEventListener('change', sync)
    else reducedQuery?.removeListener(sync)
    reducedQuery = undefined
    document.removeEventListener('visibilitychange', sync)
    window.removeEventListener('focus', sync)
    window.removeEventListener('pageshow', sync)
    window.removeEventListener('storage', storage)
    observer?.disconnect()
  }
}

export function subscribeMotionQuality(listener: Listener): () => void {
  if (!dispose && typeof window !== 'undefined' && typeof document !== 'undefined') dispose = listen()
  refreshMotionQuality()
  listeners.add(listener)
  listener(state)
  return () => {
    listeners.delete(listener)
    if (listeners.size) return
    dispose?.()
    dispose = undefined
  }
}
