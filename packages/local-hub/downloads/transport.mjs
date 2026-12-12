import { setTimeout as delay } from 'node:timers/promises'
import { validatePublicUrl } from '../catalog/schema.mjs'

export class DownloadError extends Error {
  constructor(code) { super(code); this.code = code }
}
export const reject = code => { throw new DownloadError(code) }
export function validateDigest(value) { if (typeof value !== 'string' || !/^[a-f0-9]{64}$/.test(value)) reject('DL_INVALID_INPUT'); return value }
export function combine(...signals) { return AbortSignal.any(signals.filter(Boolean)) }

// A slot remains held until its response body has been consumed or cancelled.
export function createLimiter(maximum = 4) {
  let active = 0
  const queue = []
  function pump() {
    while (active < maximum && queue.length) {
      const next = queue.shift()
      next.signal?.removeEventListener('abort', next.abort)
      if (next.signal?.aborted) { next.reject(next.signal.reason); continue }
      active++; next.resolve(() => { active--; pump() })
    }
  }
  return async function limited(signal, fn) {
    signal?.throwIfAborted()
    const release = await new Promise((resolve, rejectPromise) => {
      const item = { resolve, reject: rejectPromise, signal, abort: () => { const index = queue.indexOf(item); if (index !== -1) queue.splice(index, 1); rejectPromise(signal.reason) } }
      queue.push(item); signal?.addEventListener('abort', item.abort, { once: true }); pump()
    })
    try { signal?.throwIfAborted(); return await fn() } finally { release() }
  }
}
export function createTransport({ network, connections = 4, retries = 2, timeoutMs = 30_000, backoffMs = 250, bytesPerSecond = 0, clock = Date.now } = {}) {
  if (!Number.isInteger(retries) || retries < 0 || retries > 5 || !Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000
    || !Number.isFinite(backoffMs) || backoffMs < 0 || backoffMs > 10_000) reject('DL_INVALID_INPUT')
  const limited = createLimiter(connections)
  let nextByteAt = 0
  async function throttle(count, signal) {
    if (!bytesPerSecond) return
    const wait = Math.max(0, nextByteAt - clock())
    nextByteAt = Math.max(nextByteAt, clock()) + count * 1000 / bytesPerSecond
    if (wait) await delay(wait, undefined, { signal })
  }
  async function request(address, file, { method = 'GET', headers = {}, signal, consume } = {}) {
    if (typeof network?.fetch !== 'function') reject('DL_NETWORK_UNAVAILABLE')
    const hosts = [...new Set([...file.urls.map(value => new URL(value).hostname), ...(file.redirectHosts ?? [])])]
    validatePublicUrl(address, { hosts })
    return limited(signal, async () => {
      for (let attempt = 0; attempt <= retries; attempt++) {
        signal?.throwIfAborted()
        let current = address
        const requestSignal = combine(signal, AbortSignal.timeout(timeoutMs))
        try {
          let response
          for (let hop = 0; hop <= 5; hop++) {
            validatePublicUrl(current, { hosts, signedQuery: hop > 0 })
            // A gated model's transient Bearer never follows a cross-host redirect.
            const authorized = file.external && file.bearer && new URL(current).origin === new URL(address).origin
              && ['hf-mirror.com', 'huggingface.co'].includes(new URL(current).hostname)
            response = await network.fetch(current, { method, headers: { Accept: 'application/octet-stream', 'Accept-Encoding': 'identity', ...headers,
              ...(authorized ? { Authorization: `Bearer ${file.bearer}` } : {}) },
              credentials: 'omit', redirect: 'manual', referrerPolicy: 'no-referrer', signal: requestSignal })
            if ([301, 302, 303, 307, 308].includes(response.status)) {
              const location = response.headers.get('location'); await response.body?.cancel()
              if (!location || hop === 5) reject('DL_REDIRECT_DENIED')
              current = new URL(location, current).href
              try { validatePublicUrl(current, { hosts, signedQuery: true }) } catch { reject('DL_REDIRECT_DENIED') }
              continue
            }
            break
          }
          if ([429, 500, 502, 503, 504].includes(response.status)) {
            const retry = response.headers.get('retry-after'); await response.body?.cancel()
            if (attempt === retries) reject('DL_HTTP_RETRY_EXHAUSTED')
            const retryMs = /^\d+$/.test(retry ?? '') ? Number(retry) * 1000 : Math.max(0, Date.parse(retry) - clock()) || 0
            await delay(Math.min(10_000, Math.max(backoffMs * 2 ** attempt, retryMs)), undefined, { signal }); continue
          }
          return await consume(response, requestSignal, throttle)
        } catch (error) {
          signal?.throwIfAborted()
          if (error?.code === 'ENOSPC') reject('DL_DISK_FULL')
          if (error instanceof DownloadError || attempt === retries) throw error
          await delay(backoffMs * 2 ** attempt, undefined, { signal })
        }
      }
    })
  }
  return { request }
}
