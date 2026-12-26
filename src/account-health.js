// One policy for physical inference attempts. Routing still owns the decision
// to retry or rotate. Never pass a response body, headers or a credential to emit.
import { createHash } from 'node:crypto'
import { classifyFailure, MAX_PROVIDER_COOLDOWN_MS, TRANSIENT_COOLDOWN_MS } from './route/classify.js'
import { parseRetryAfterMs } from './accounts/core/upstream-signals.js'

export const healthId = (...parts) => createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 32)
export const HEALTH_KINDS = Object.freeze(['rate_limit', 'queue', 'quota', 'auth', 'identity', 'restricted', 'unavailable', 'upstream', 'client', 'unknown'])
const aliases = new Map([
  ['rate_limit', ['RATE_LIMIT', 'RATE_LIMITED', 'soft-rate', 'free_usage_limit']],
  ['queue', ['QUEUE', 'QUEUED', 'MODEL_QUEUED']],
  ['quota', ['QUOTA_EXCEEDED', 'QUOTA_EXHAUSTED', 'quota-exceeded', 'hard-credit', 'quota', 'BILLING']],
  ['auth', ['AUTH', 'AUTH_REQUIRED', 'UNAUTHORIZED', 'session-dead', 'MISSING_CREDENTIAL', 'INVALID_CREDENTIAL']],
  ['identity', ['DEVICE_VERIFICATION', 'IDENTITY_REQUIRED', 'identity']],
  ['restricted', ['ACCOUNT_RESTRICTED', 'account-restricted']],
  ['unavailable', ['hard-plan', 'not-found', 'NOT_FOUND', 'MODEL_NOT_FOUND', 'PERMISSION_DENIED', 'banned', 'suspended', 'DISABLED']],
  ['upstream', ['server', 'SERVER', 'TRANSPORT', 'NETWORK_ERROR', 'TIMEOUT', 'INCOMPLETE_STREAM', 'TRUNCATED_STREAM', 'STREAM_CUT', 'EMPTY_RESPONSE', 'ECONNRESET', 'ETIMEDOUT', 'ENOTFOUND']],
  ['client', ['client', 'body-too-large', 'INVALID_INPUT', 'UNSUPPORTED_CONTENT', 'CLIENT_ERROR', 'CONTENT_BLOCKED']],
].flatMap(([kind, codes]) => codes.map(code => [code, kind])))

export function classifyAttempt(provider, { status, code, kind, business } = {}) {
  if (provider === 'trae') {
    if (Number(business) === 4011) return 'identity'
    if (Number(business) === 4008) return 'quota'
  }
  if (aliases.has(kind)) return aliases.get(kind)
  if (aliases.has(code)) return aliases.get(code)
  // No free-form error text is inspected, retained or used as a key.
  const verdict = classifyFailure({ status, code: typeof code === 'string' && code.length < 64 ? code : undefined })
  return ({ billing: 'quota', auth: 'auth', permission: 'unavailable', unavailable: 'unavailable',
    rate_limit: 'rate_limit', overloaded: 'upstream', timeout: 'upstream', upstream: 'upstream',
    invalid_request: 'client', context_window: 'client' })[verdict.kind] ?? 'unknown'
}

// Keep explicit daily resets and provider limits separate from retry hints.
// The account pool's actual deadline is authoritative when a channel sets it.
export const QUOTA_FALLBACK_MS = 3_600_000
export const RATE_FALLBACK_MS = 60_000
export const RACCOON_CAP_MS = 15 * RATE_FALLBACK_MS
export function cooldownMs(provider, kind, hint) {
  const fallback = { rate_limit: RATE_FALLBACK_MS, queue: 1000, quota: QUOTA_FALLBACK_MS,
    identity: RATE_FALLBACK_MS, upstream: TRANSIENT_COOLDOWN_MS }[kind]
  if (!fallback) return 0
  // TRAE #1183: 4008 is an exhausted quota, even on a 429 response.
  if (provider === 'trae' && kind === 'quota') return fallback
  const cap = provider === 'raccoon' ? RACCOON_CAP_MS : MAX_PROVIDER_COOLDOWN_MS
  if (!Number.isSafeInteger(hint) || hint < 0 || (hint === 0 && !['trae', 'cline'].includes(provider))) return fallback
  return Math.min(Math.trunc(hint), cap)
}

export function retryHintMs(value, now = Date.now()) {
  if (typeof value !== 'string') return
  const hint = parseRetryAfterMs(value, now)
  if (Number.isSafeInteger(hint) && hint > 0) return hint
}

export function breakerThreshold(env = process.env) {
  // Observation only unless explicitly enabled. No new account rotation.
  if (env.OFM_ACCOUNT_BREAKER !== '1') return 0
  const n = Number(env.OFM_ACCOUNT_BREAKER_FAILURES)
  return Number.isInteger(n) && n >= 2 && n <= 100 ? n : 5
}

/** One breaker per account and model. Generation identity protects a new
 * circuit from late completions from the previous generation. */
export function createAccountHealth({ emit, threshold = breakerThreshold(), now = Date.now } = {}) {
  const circuits = new Map()
  return { begin(scope, provider, id, model) {
    if (!id || !model) return
    const account = healthId(scope, provider, id)
    const target = healthId(model)
    const key = account + target
    const started = now()
    let firstMs, settled = false
    const generation = circuits.get(key)
    if (generation?.until > started || generation?.probe) {
      throw Object.assign(new Error('Account temporarily unavailable after repeated upstream failures'), {
        code: 'ACCOUNT_CIRCUIT_OPEN', statusCode: 503, providerRetryAfterMs: Math.max(1, generation.until - started),
      })
    }
    const probe = Boolean(generation?.until)
    if (probe) generation.probe = true
    return {
      first() { firstMs ??= Math.max(0, now() - started) },
      finish(failure) {
        if (settled) return
        settled = true
        const at = now()
        const cancelled = failure?.aborted || ['ABORTED', 'CANCELLED'].includes(failure?.code)
        const kind = cancelled ? 'cancelled' : failure ? classifyAttempt(provider, failure) : 'ok'
        const delay = cooldownMs(provider, kind, failure?.retryAfterMs)
        const marked = Number.isSafeInteger(failure?.until)
        const until = marked ? (failure.until > at ? failure.until : 0) : delay ? at + delay : 0
        const current = circuits.get(key)
        if (threshold && (!current?.until || current === generation && probe)) {
          if (cancelled && current?.probe) current.probe = false
          else if (kind === 'upstream') {
            const misses = (current?.misses ?? 0) + 1
            if (!current && circuits.size >= 1024) circuits.delete(circuits.keys().next().value)
            circuits.set(key, { misses, until: misses >= threshold ? Math.max(at + 1000, until) : 0, probe: false })
          } else if (!cancelled) circuits.delete(key)
        }
        const openUntil = circuits.get(key)?.until ?? 0
        try {
          emit?.({
            at, account, target, kind, firstMs, elapsedMs: Math.max(0, at - started),
            cooldownUntil: Math.max(until, openUntil), openUntil, enforced: marked || openUntil > at,
          })
        } catch { /* A failed observer must never replace the inference result. */ }
      },
    }
  } }
}
