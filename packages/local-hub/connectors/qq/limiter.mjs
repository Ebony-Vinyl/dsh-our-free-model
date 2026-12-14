import { reject } from '../contracts.mjs'
import { delay, realTimers } from './util.mjs'

export class TokenBucket {
  constructor({ capacity, perSecond, clock = Date.now }) { this.capacity = capacity; this.rate = perSecond / 1000; this.clock = clock; this.tokens = capacity; this.at = clock() }
  waitMs() { this.refill(); return this.tokens >= 1 ? 0 : Math.ceil((1 - this.tokens) / this.rate) }
  refill() { const at = this.clock(); this.tokens = Math.min(this.capacity, this.tokens + Math.max(0, at - this.at) * this.rate); this.at = at }
  take() { this.refill(); if (this.tokens < 1) return false; this.tokens--; return true }
}
export function createLimiter({ clock = Date.now, timers = realTimers } = {}) {
  const buckets = new Map()
  function bucket(key, capacity, perSecond) {
    if (!buckets.has(key)) {
      if (buckets.size >= 2048) {
        for (const [old, value] of buckets) if (clock() - value.at > 3_600_000) buckets.delete(old)
        if (buckets.size >= 2048) reject('BUSY')
      }
      buckets.set(key, new TokenBucket({ capacity, perSecond, clock }))
    }
    return buckets.get(key)
  }
  return {
    async acquire({ scene, target, endpoint = 'messages', deadline, signal }) {
      const rate = endpoint === 'upload_prepare' ? 10 : endpoint === 'files' || endpoint === 'stream_messages' ? 50 : 100
      const selected = [bucket('bot', 5, 5), bucket(`endpoint/${endpoint}`, rate, rate),
        bucket(`chat/${scene}/${target}`, scene.startsWith('guild') ? 5 : 2, scene.startsWith('guild') ? 5 : 1)]
      for (;;) {
        signal?.throwIfAborted()
        const ms = Math.max(...selected.map(value => value.waitMs()))
        if (clock() + ms >= deadline) reject('DEADLINE')
        if (!ms) { selected.forEach(value => value.take()); return }
        await delay(ms, signal, timers)
      }
    },
  }
}
