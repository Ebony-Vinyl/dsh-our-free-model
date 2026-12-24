export interface PointerSample {
  x: number
  y: number
  time: number
}

export interface PointerVelocity { x: number; y: number }

/** Pointer velocity uses pixels per second, matching spring velocity units. */
export function velocityFromPointer(samples: readonly PointerSample[], windowMs = 100): PointerVelocity {
  const last = samples.at(-1)
  if (!last || !Number.isFinite(last.time)) return { x: 0, y: 0 }
  let first = last
  for (let index = samples.length - 2; index >= 0; index--) {
    const sample = samples[index]
    if (last.time - sample.time > windowMs) break
    if (sample.time < first.time) first = sample
  }
  const elapsed = (last.time - first.time) / 1000
  if (elapsed <= 0) return { x: 0, y: 0 }
  const x = (last.x - first.x) / elapsed
  const y = (last.y - first.y) / elapsed
  return { x: Number.isFinite(x) ? x : 0, y: Number.isFinite(y) ? y : 0 }
}

export interface SpringState {
  value: number
  velocity: number
  target: number
  running: boolean
}

export interface SpringOptions {
  stiffness?: number
  damping?: number
  mass?: number
  precision?: number
  restSpeed?: number
  velocity?: number
  onUpdate?: (value: number, state: Readonly<SpringState>) => void
  onRest?: (value: number) => void
}

export interface SpringToOptions extends SpringOptions { signal?: AbortSignal }

export interface SpringController {
  readonly value: number
  readonly velocity: number
  readonly target: number
  readonly running: boolean
  to(target: number, options?: SpringToOptions): SpringController
  set(value: number, velocity?: number): void
  stop(): Readonly<SpringState>
}

const positive = (value: number | undefined, fallback: number) => value !== undefined && Number.isFinite(value) && value > 0 ? value : fallback

export function createSpring(initial: number, options: SpringOptions = {}): SpringController {
  let value = Number.isFinite(initial) ? initial : 0
  let target = value
  let velocity = Number.isFinite(options.velocity) ? options.velocity! : 0
  let settings = options
  let frame = 0
  let last: number | undefined
  let generation = 0
  let running = false
  let detachAbort: (() => void) | undefined
  const snapshot = (): SpringState => ({ value, velocity, target, running })
  const update = () => settings.onUpdate?.(value, snapshot())
  const halt = () => {
    generation++
    if (frame) cancelAnimationFrame(frame)
    frame = 0
    running = false
    last = undefined
    detachAbort?.()
    detachAbort = undefined
  }
  const tick = (now: number) => {
    frame = 0
    const currentGeneration = generation
    const elapsed = last === undefined ? 1 / 60 : Math.min(Math.max((now - last) / 1000, 0), 0.064)
    last = now
    const stiffness = positive(settings.stiffness, 210)
    const damping = positive(settings.damping, 26)
    const mass = positive(settings.mass, 1)
    const steps = Math.min(512, Math.max(1, Math.ceil(elapsed / Math.min(1 / 240, 0.25 / Math.sqrt(stiffness / mass), 0.25 * mass / damping))))
    const dt = elapsed / steps
    for (let index = 0; index < steps; index++) {
      velocity += ((target - value) * stiffness - velocity * damping) / mass * dt
      value += velocity * dt
    }
    if (!Number.isFinite(value) || !Number.isFinite(velocity) || (Math.abs(target - value) <= positive(settings.precision, 0.01) && Math.abs(velocity) <= positive(settings.restSpeed, 0.05))) {
      value = target
      velocity = 0
      halt()
      const settledGeneration = generation
      update()
      if (generation === settledGeneration) settings.onRest?.(value)
      return
    }
    update()
    if (generation === currentGeneration && running && !frame) frame = requestAnimationFrame(tick)
  }
  const controller: SpringController = {
    get value() { return value },
    get velocity() { return velocity },
    get target() { return target },
    get running() { return running },
    to(next, nextOptions = {}) {
      if (!Number.isFinite(next) || nextOptions.signal?.aborted) return controller
      generation++
      detachAbort?.()
      detachAbort = undefined
      target = next
      settings = { ...options, ...nextOptions }
      if (nextOptions.velocity !== undefined && Number.isFinite(nextOptions.velocity)) velocity = nextOptions.velocity
      if (nextOptions.signal) {
        const signal = nextOptions.signal
        const abort = () => { controller.stop() }
        signal.addEventListener('abort', abort, { once: true })
        detachAbort = () => signal.removeEventListener('abort', abort)
      }
      if (typeof requestAnimationFrame !== 'function') {
        value = target
        velocity = 0
        halt()
        const settledGeneration = generation
        update()
        if (generation === settledGeneration) settings.onRest?.(value)
        return controller
      }
      running = true
      if (!frame) frame = requestAnimationFrame(tick)
      return controller
    },
    set(next, nextVelocity = 0) {
      halt()
      if (!Number.isFinite(next)) return
      value = target = next
      velocity = Number.isFinite(nextVelocity) ? nextVelocity : 0
      update()
    },
    stop() { halt(); return snapshot() },
  }
  return controller
}

export function springTo(from: number | SpringController, target: number, options: SpringToOptions = {}): SpringController {
  const spring = typeof from === 'number' ? createSpring(from, options) : from
  return spring.to(target, options)
}
