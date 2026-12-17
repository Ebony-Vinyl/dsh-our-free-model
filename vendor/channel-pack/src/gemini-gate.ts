export const GEMINI_DEFAULT_MAX_CONCURRENT = 2
export const GEMINI_MAX_CONCURRENT_ENV = 'DSH_GEMINI_MAX_CONCURRENT'

function resolveLimit(): number {
  const raw = process.env[GEMINI_MAX_CONCURRENT_ENV]
  const parsed = raw === undefined || raw.trim() === '' ? Number.NaN : Number.parseInt(raw, 10)
  return Number.isFinite(parsed) && parsed >= 1 ? Math.trunc(parsed) : GEMINI_DEFAULT_MAX_CONCURRENT
}

export type GateRelease = () => void

export class StreamGate {
  private readonly limit: number
  private active = 0
  private readonly waiting: Array<() => void> = []

  constructor(limit: number = resolveLimit()) {
    this.limit = Number.isFinite(limit) ? Math.max(1, Math.trunc(limit)) : GEMINI_DEFAULT_MAX_CONCURRENT
  }

  get capacity(): number {
    return this.limit
  }

  get inFlight(): number {
    return this.active
  }

  async acquire(signal?: AbortSignal): Promise<GateRelease> {
    signal?.throwIfAborted()
    if (this.active < this.limit) {
      this.active += 1
      return this.makeRelease()
    }
    await new Promise<void>((resolve, reject) => {
      const waiter = () => {
        signal?.removeEventListener('abort', abort)
        resolve()
      }
      const abort = () => {
        const index = this.waiting.indexOf(waiter)
        if (index >= 0) this.waiting.splice(index, 1)
        signal?.removeEventListener('abort', abort)
        reject(signal?.reason ?? new DOMException('gemini: stream aborted while queued', 'AbortError'))
      }
      this.waiting.push(waiter)
      signal?.addEventListener('abort', abort, { once: true })
      if (signal?.aborted) abort()
    })
    return this.makeRelease()
  }

  private makeRelease(): GateRelease {
    let used = false
    return () => {
      if (used) return
      used = true
      this.active -= 1
      const next = this.waiting.shift()
      if (next !== undefined) {
        this.active += 1
        next()
      }
    }
  }
}

export const geminiStreamGate = new StreamGate()
