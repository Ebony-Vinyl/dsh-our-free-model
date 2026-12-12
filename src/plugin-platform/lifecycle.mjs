import { platformError } from './capabilities.mjs'

/** Backoff is per package, never a global shutdown after one worker crashes. */
export class CrashCircuit {
  #failures = new Map()
  constructor({ crashLimit = 3, crashWindowMs = 60000, cooldownMs = 30000, now = Date.now } = {}) {
    for (const value of [crashLimit, crashWindowMs, cooldownMs]) if (!Number.isSafeInteger(value) || value < 1) throw new TypeError('invalid crash circuit limits')
    Object.assign(this, { crashLimit, crashWindowMs, cooldownMs, now })
  }
  assertReady(packageId) {
    const state = this.#failures.get(packageId)
    if (state?.openUntil > this.now()) throw platformError('CIRCUIT_OPEN')
  }
  failed(packageId) {
    const time = this.now(), previous = this.#failures.get(packageId)
    const times = [...(previous?.times ?? []).filter(value => time - value < this.crashWindowMs), time]
    this.#failures.set(packageId, { times, openUntil: times.length >= this.crashLimit ? time + this.cooldownMs : 0 })
  }
  reset(packageId) { this.#failures.delete(packageId) }
  state(packageId) { return structuredClone(this.#failures.get(packageId) ?? { times: [], openUntil: 0 }) }
}

export function abortable(promise, signal) {
  if (!signal) return promise
  if (signal.aborted) return Promise.reject(platformError('CANCELLED'))
  return new Promise((resolve, reject) => {
    const abort = () => { cleanup(); reject(platformError('CANCELLED')) }
    const cleanup = () => signal.removeEventListener('abort', abort)
    signal.addEventListener('abort', abort, { once: true })
    promise.then(value => { cleanup(); resolve(value) }, error => { cleanup(); reject(error) })
  })
}
