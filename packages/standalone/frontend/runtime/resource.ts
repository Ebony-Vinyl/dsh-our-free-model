import { startTransition, useEffect, useRef, useState } from 'react'

export const canRevalidate = () => !document.hidden && navigator.onLine !== false

export function stableFingerprint(value: unknown): string {
  return JSON.stringify(value, (_key, entry) => entry && typeof entry === 'object' && !Array.isArray(entry)
    ? Object.fromEntries(Object.keys(entry).sort().map(key => [key, entry[key]]))
    : entry) ?? 'undefined'
}

export function sameData(left: unknown, right: unknown): boolean {
  return left === right || stableFingerprint(left) === stableFingerprint(right)
}

type ResourceState<T> = { data?: T; error?: unknown; pending: boolean }
type ResourceOptions<T> = {
  request(signal: AbortSignal): Promise<T>
  interval: number
  merge?(incoming: T, previous: T | undefined, changed: boolean): T
}

export class Resource<T> {
  private state: ResourceState<T> = { pending: false }
  private listeners = new Set<() => void>()
  private controller?: AbortController
  private inFlight?: Promise<T>
  private refreshing = false
  private generation = 0
  private revision = 0
  private fingerprint?: string
  private failures = 0
  private timer?: number
  private stopPolling?: () => void
  private updatedAt = 0

  constructor(private options: ResourceOptions<T>) {}

  read = () => this.state
  subscribe = (listener: () => void) => {
    this.listeners.add(listener)
    return () => { this.listeners.delete(listener) }
  }

  private publish(next: ResourceState<T>) {
    if (next.data === this.state.data && next.error === this.state.error && next.pending === this.state.pending) return
    this.state = next
    for (const listener of this.listeners) listener()
  }

  update(updater: (previous: T) => T) {
    if (this.state.data === undefined) return
    this.revision++
    this.accept(updater(this.state.data))
  }

  private accept(value: T) {
    const fingerprint = stableFingerprint(value)
    const data = fingerprint === this.fingerprint ? this.state.data : value
    this.fingerprint = fingerprint
    this.publish({ data, pending: false })
  }

  revalidate = (): Promise<T> => {
    if (this.inFlight) return this.inFlight
    if (!canRevalidate()) return this.state.data !== undefined
      ? Promise.resolve(this.state.data)
      : Promise.reject(new DOMException('Revalidation paused', 'AbortError'))
    const generation = ++this.generation
    const revision = this.revision
    const controller = new AbortController()
    this.controller = controller
    this.publish({ ...this.state, pending: true })
    const pending = this.options.request(controller.signal).then(value => {
      controller.signal.throwIfAborted()
      if (generation !== this.generation) throw new DOMException('Superseded request', 'AbortError')
      const merged = this.options.merge?.(value, this.state.data, revision !== this.revision) ?? value
      this.failures = 0
      this.updatedAt = Date.now()
      this.accept(merged)
      return this.state.data as T
    }).catch(reason => {
      if (generation === this.generation && !controller.signal.aborted) {
        this.failures++
        this.publish({ ...this.state, pending: false, error: reason })
      }
      throw reason
    }).finally(() => {
      if (this.inFlight === pending) {
        this.inFlight = undefined
        this.controller = undefined
        this.refreshing = false
        this.schedule()
      }
    })
    this.inFlight = pending
    return pending
  }

  private schedule() {
    window.clearTimeout(this.timer)
    if (!this.stopPolling || !canRevalidate()) return
    const delay = Math.min(this.options.interval * 2 ** Math.min(this.failures, 5), 300000)
    this.timer = window.setTimeout(() => { void this.revalidate().catch(() => {}) }, delay)
  }

  private cancel() {
    this.generation++
    this.controller?.abort()
    this.controller = undefined
    this.inFlight = undefined
    this.refreshing = false
    window.clearTimeout(this.timer)
    this.publish({ ...this.state, pending: false })
  }

  refresh = () => {
    if (this.refreshing && this.inFlight) return this.inFlight
    this.cancel()
    this.refreshing = true
    return this.revalidate()
  }

  start = () => {
    this.stopPolling?.()
    const resume = () => {
      if (!canRevalidate()) { this.cancel(); return }
      void this.revalidate().catch(() => {})
    }
    const stop = () => {
      document.removeEventListener('visibilitychange', resume)
      window.removeEventListener('online', resume)
      window.removeEventListener('offline', resume)
      this.stopPolling = undefined
      this.cancel()
    }
    this.stopPolling = stop
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('online', resume)
    window.addEventListener('offline', resume)
    if (canRevalidate() && Date.now() - this.updatedAt >= this.options.interval) resume()
    else this.schedule()
    return stop
  }

  reset = () => {
    this.stopPolling?.()
    this.cancel()
    this.fingerprint = undefined
    this.updatedAt = 0
    this.failures = 0
    this.revision++
    this.publish({ pending: false })
  }
}

export function useResource<T>(resource: Resource<T>, active = true): ResourceState<T> {
  const [state, setState] = useState<ResourceState<T>>(() => ({ ...resource.read(), pending: false }))
  const previous = useRef(state)
  useEffect(() => {
    if (!active) return
    let timer: number | undefined
    const publish = (next: ResourceState<T>) => {
      const current = previous.current
      if (current.data === next.data && current.error === next.error && current.pending === next.pending) return
      previous.current = next
      startTransition(() => setState(next))
    }
    const update = () => {
      window.clearTimeout(timer)
      const next = resource.read()
      if (!next.pending) { publish(next); return }
      publish({ ...next, pending: previous.current.pending })
      timer = window.setTimeout(() => publish(resource.read()), 200)
    }
    update()
    const unsubscribe = resource.subscribe(update)
    return () => { unsubscribe(); window.clearTimeout(timer) }
  }, [resource, active])
  return state
}

export function useResourceData<T>(resource: Resource<T>, active = true): T | undefined {
  const [data, setData] = useState(() => resource.read().data)
  const previous = useRef(data)
  useEffect(() => {
    if (!active) return
    const update = () => {
      const next = resource.read().data
      if (previous.current === next) return
      previous.current = next
      startTransition(() => setData(next))
    }
    update()
    return resource.subscribe(update)
  }, [resource, active])
  return active ? resource.read().data : data
}

export function useResourceSelection<T, S>(resource: Resource<T>, select: (data: T | undefined) => S) {
  const [selected, setSelected] = useState(() => select(resource.read().data))
  const previous = useRef(selected)
  useEffect(() => {
    const update = () => {
      const next = select(resource.read().data)
      if (sameData(previous.current, next)) return
      previous.current = next
      startTransition(() => setSelected(next))
    }
    update()
    return resource.subscribe(update)
  }, [resource, select])
  return selected
}
