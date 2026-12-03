import fs from 'node:fs'
import path from 'node:path'

export class OAuthDeferred extends Error {
  constructor(retryAt, reason = 'rate_limited') {
    super('GitHub authorization temporarily deferred')
    this.name = 'OAuthDeferred'
    this.retryAt = retryAt
    this.reason = reason
  }
}

export class OAuthGovernor {
  constructor({ now = Date.now, wait = ms => new Promise(resolve => setTimeout(resolve, ms)), statePath = '', spacingMs = 2500, refreshSpacingMs = 6000, maxWaitMs = 20000 } = {}) {
    Object.assign(this, { now, wait, statePath, spacingMs, refreshSpacingMs, maxWaitMs })
    this.until = 0
    this.strikes = 0
    this.nextAt = 0
    this.refreshAt = 0
    this.busy = false
    this.interactiveWaiting = 0
    this.sent = 0
    this.denied = 0
    try {
      const saved = JSON.parse(fs.readFileSync(statePath, 'utf8'))
      if (Number.isFinite(saved.until) && Number.isInteger(saved.strikes)) {
        this.until = Math.max(0, saved.until)
        this.strikes = Math.max(0, Math.min(10, saved.strikes))
      }
    } catch {}
  }
  persist() {
    if (!this.statePath) return
    const temp = `${this.statePath}.${process.pid}.tmp`
    try {
      fs.mkdirSync(path.dirname(this.statePath), { recursive: true })
      fs.writeFileSync(temp, JSON.stringify({ until: this.until, strikes: this.strikes }), { mode: 0o600 })
      fs.renameSync(temp, this.statePath)
    } catch {} finally { try { fs.unlinkSync(temp) } catch {} }
  }
  defer(at, reason) { this.denied++; throw new OAuthDeferred(at, reason) }
  limit(response) {
    const now = this.now()
    const header = response.headers?.get?.('retry-after')
    let delay = /^\d+$/.test(header ?? '') ? Number(header) * 1000 : Date.parse(header ?? '') - now
    const reset = Number(response.headers?.get?.('x-ratelimit-reset')) * 1000
    if (response.headers?.get?.('x-ratelimit-remaining') === '0' && Number.isFinite(reset)) delay = Math.max(delay || 0, reset - now)
    this.strikes++
    delay = Math.max(Number.isFinite(delay) ? delay : 0, Math.min(900000, 60000 * 2 ** Math.min(this.strikes - 1, 4)))
    this.until = Math.max(this.until, now + delay)
    this.persist()
    return this.until
  }
  async run(task, { interactive = false, signal } = {}) {
    const started = this.now()
    if (interactive && this.interactiveWaiting >= 12) return this.defer(this.now() + 30000, 'queue_full')
    if (interactive) this.interactiveWaiting++
    try {
      for (;;) {
        if (signal?.aborted) throw signal.reason ?? new Error('authorization request cancelled')
        const now = this.now()
        if (this.until > now) return this.defer(this.until, 'rate_limited')
        const readyAt = Math.max(this.nextAt, interactive ? 0 : this.refreshAt)
        if (!interactive && (this.busy || this.interactiveWaiting > 0 || readyAt > now)) return this.defer(Math.max(readyAt, now + 60000), 'refresh_budget')
        if (!this.busy && readyAt <= now) break
        if (now - started >= this.maxWaitMs) return this.defer(Math.max(readyAt, now + 5000), 'queue_timeout')
        await this.wait(Math.min(100, Math.max(1, readyAt - now)))
      }
      this.busy = true
      this.nextAt = this.now() + this.spacingMs
      if (!interactive) this.refreshAt = this.now() + this.refreshSpacingMs
      this.sent++
      try {
        const response = await task()
        if (response.status === 429 || (response.status === 403 && (response.headers?.get?.('retry-after') || response.headers?.get?.('x-ratelimit-remaining') === '0'))) {
          return this.defer(this.limit(response), 'rate_limited')
        }
        // A non-throttled invalid-code response also proves the endpoint recovered.
        if (response.status < 500 && this.strikes) { this.strikes = 0; this.until = 0; this.persist() }
        return response
      } finally { this.busy = false }
    } finally { if (interactive) this.interactiveWaiting-- }
  }
  snapshot() {
    return { retryAt: this.until, nextAt: this.nextAt, refreshAt: this.refreshAt, busy: this.busy, interactiveWaiting: this.interactiveWaiting, sent: this.sent, deferred: this.denied }
  }
}
