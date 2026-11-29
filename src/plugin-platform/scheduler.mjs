import { platformError } from './capabilities.mjs'

const limit = (value, name) => {
  if (!Number.isSafeInteger(value) || value < 1) throw new TypeError(`${name} must be a positive integer`)
  return value
}

/** Bounded FIFO per key; a blocked account does not block unrelated accounts. */
export class BoundedScheduler {
  #queue = []
  #running = new Set()
  #providers = new Map()
  #accounts = new Map()
  #closed = false
  #idleWaiters = new Set()

  constructor({ maxConcurrent = 4, perProviderConcurrency = 2, perAccountConcurrency = 1, maxQueue = 1024 } = {}) {
    this.maxConcurrent = limit(maxConcurrent, 'maxConcurrent')
    this.perProviderConcurrency = limit(perProviderConcurrency, 'perProviderConcurrency')
    this.perAccountConcurrency = limit(perAccountConcurrency, 'perAccountConcurrency')
    this.maxQueue = limit(maxQueue, 'maxQueue')
  }

  schedule({ packageId, providerKey, accountKey, signal }, operation) {
    if (this.#closed) return Promise.reject(platformError('SCHEDULER_CLOSED'))
    if (signal?.aborted) return Promise.reject(platformError('CANCELLED'))
    if (this.#queue.length >= this.maxQueue) return Promise.reject(platformError('QUEUE_FULL'))
    return new Promise((resolve, reject) => {
      const job = { packageId, providerKey, accountKey, operation, resolve, reject, controller: new AbortController(), started: false, signal }
      job.abort = () => {
        if (job.started) job.controller.abort(platformError('CANCELLED'))
        else {
          this.#queue = this.#queue.filter(item => item !== job)
          this.#cleanup(job)
          reject(platformError('CANCELLED'))
          this.#drain()
        }
      }
      signal?.addEventListener('abort', job.abort, { once: true })
      this.#queue.push(job)
      this.#drain()
    })
  }

  #cleanup(job) { job.signal?.removeEventListener('abort', job.abort) }
  #count(map, key, delta) {
    const next = (map.get(key) ?? 0) + delta
    if (next === 0) map.delete(key)
    else map.set(key, next)
  }

  #drain() {
    while (!this.#closed && this.#running.size < this.maxConcurrent) {
      const index = this.#queue.findIndex(job => (this.#providers.get(job.providerKey) ?? 0) < this.perProviderConcurrency && (this.#accounts.get(job.accountKey) ?? 0) < this.perAccountConcurrency)
      if (index === -1) break
      const [job] = this.#queue.splice(index, 1)
      job.started = true
      this.#running.add(job)
      this.#count(this.#providers, job.providerKey, 1)
      this.#count(this.#accounts, job.accountKey, 1)
      Promise.resolve().then(() => job.operation(job.controller.signal)).then(async result => {
        job.resolve(result)
        // The iterator owns its slots until exhausted or cancelled.
        if (result && typeof result[Symbol.asyncIterator] === 'function' && result.completion) await result.completion
      }, job.reject).catch(() => {}).finally(() => {
        this.#running.delete(job)
        this.#count(this.#providers, job.providerKey, -1)
        this.#count(this.#accounts, job.accountKey, -1)
        this.#cleanup(job)
        this.#drain()
        if (this.#running.size === 0 && this.#queue.length === 0) {
          for (const resolve of this.#idleWaiters) resolve()
          this.#idleWaiters.clear()
        }
      })
    }
  }

  cancelPackage(packageId) {
    for (const job of [...this.#queue, ...this.#running]) if (job.packageId === packageId) job.abort()
  }

  close() {
    this.#closed = true
    for (const job of [...this.#queue, ...this.#running]) job.abort()
    if (this.#running.size === 0) return Promise.resolve()
    return new Promise(resolve => this.#idleWaiters.add(resolve))
  }

  snapshot() { return { queued: this.#queue.length, running: this.#running.size, providers: this.#providers.size, accounts: this.#accounts.size, closed: this.#closed } }
}
