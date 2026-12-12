import { createHash } from 'node:crypto'
import { ConnectorError, reject } from '../contracts.mjs'

export const digest = value => createHash('sha256').update(typeof value === 'string' || value instanceof Uint8Array ? value : JSON.stringify(value)).digest('hex')
export const realTimers = Object.freeze({ set: (fn, ms) => setTimeout(fn, ms), clear: timer => clearTimeout(timer) })
export async function delay(ms, signal, timers = realTimers) {
  signal?.throwIfAborted()
  await new Promise((resolve, rejectPromise) => {
    const finish = () => { signal?.removeEventListener('abort', abort); resolve() }
    const timer = timers.set(finish, Math.max(0, ms))
    const abort = () => { timers.clear(timer); signal?.removeEventListener('abort', abort); rejectPromise(new ConnectorError('CANCELLED')) }
    signal?.addEventListener('abort', abort, { once: true })
  })
}
export async function readJson(response, maxBytes = 1024 * 1024) {
  if (!response || !Number.isInteger(response.status)) reject('TRANSPORT')
  const declared = Number(response.headers?.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) { await response.body?.cancel(); reject('GATEWAY_PROTOCOL') }
  let size = 0
  const chunks = []
  if (!response.body) reject('GATEWAY_PROTOCOL')
  for await (const chunk of response.body) {
    size += chunk.byteLength
    if (size > maxBytes) reject('GATEWAY_PROTOCOL')
    chunks.push(chunk)
  }
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'))
    if (!value || typeof value !== 'object' || Array.isArray(value)) reject('GATEWAY_PROTOCOL')
    return value
  } catch (error) { if (error instanceof ConnectorError) throw error; reject('GATEWAY_PROTOCOL') }
}
export function retryAfter(response, clock = Date.now) {
  const value = response.headers?.get('retry-after')
  const seconds = Number(value)
  return Math.min(60_000, Math.max(100, value === null || value === undefined ? 1000 : Number.isFinite(seconds) ? seconds * 1000 : (Date.parse(value) - clock()) || 1000))
}
export const safeError = error => error instanceof ConnectorError ? error : new ConnectorError(error?.name === 'AbortError' ? 'CANCELLED' : 'TRANSPORT')
export const terminalAuth = error => ['AUTH_INVALID', 'BOT_UNAVAILABLE', 'PERMISSION'].includes(error?.code)
export function backoff(attempt, random = Math.random, base = 1000, cap = 60_000) {
  return Math.min(cap, base * 2 ** Math.min(attempt, 10)) * (0.75 + Math.max(0, Math.min(1, random())) * 0.5)
}
/** Never pass raw exceptions, URLs, IDs, credentials or text to the logger. */
export function audit(logger, { instance, scene, eventHash, outcome, errorCode, bytes, latency }) {
  const entry = { adapter: 'qq.official', instance: digest(instance).slice(0, 16) }
  if (['c2c', 'group', 'guild-channel', 'guild-dm'].includes(scene)) entry.scene = scene
  if (/^[a-f0-9]{64}$/.test(eventHash ?? '')) entry.eventHash = eventHash
  if (['accepted', 'ignored', 'failed', 'unknown', 'connected', 'stopped', 'pending'].includes(outcome)) entry.outcome = outcome
  if (errorCode && /^[A-Z_]{1,40}$/.test(errorCode)) entry.errorCode = errorCode
  for (const [key, value] of Object.entries({ bytes, latency })) if (Number.isFinite(value) && value >= 0) entry[key] = value
  logger?.info?.('LH_CONNECTOR_AUDIT', entry)
  return entry
}
