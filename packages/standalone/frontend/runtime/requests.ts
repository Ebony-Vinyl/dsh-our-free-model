type Flight = { controller: AbortController; consumers: Set<symbol>; promise: Promise<unknown> }
const flights = new Map<string, Flight>()

export function deduplicate<T>(key: string, request: (signal: AbortSignal) => Promise<T>, signal?: AbortSignal): Promise<T> {
  if (signal?.aborted) return Promise.reject(signal.reason)
  let flight = flights.get(key)
  if (!flight) {
    const controller = new AbortController()
    const next: Flight = { controller, consumers: new Set(), promise: Promise.resolve() }
    next.promise = Promise.resolve().then(() => request(controller.signal)).finally(() => {
      if (flights.get(key) === next) flights.delete(key)
    })
    flights.set(key, next)
    flight = next
  }
  const shared = flight
  const consumer = Symbol()
  shared.consumers.add(consumer)
  return new Promise<T>((resolve, reject) => {
    let settled = false
    const release = () => {
      shared.consumers.delete(consumer)
      signal?.removeEventListener('abort', abort)
      if (!shared.consumers.size && flights.get(key) === shared) {
        flights.delete(key)
        shared.controller.abort()
      }
    }
    const finish = (apply: () => void) => {
      if (settled) return
      settled = true
      release()
      apply()
    }
    const abort = () => finish(() => reject(signal?.reason ?? new DOMException('Aborted', 'AbortError')))
    signal?.addEventListener('abort', abort, { once: true })
    shared.promise.then(value => finish(() => resolve(value as T)), reason => finish(() => reject(reason)))
  })
}

export function resetRequests() {
  for (const flight of flights.values()) flight.controller.abort()
  flights.clear()
}
