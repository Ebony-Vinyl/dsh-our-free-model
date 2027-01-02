/**
 * Per-key request budgets for the local gateway.
 *
 * The limiter owns only ephemeral counters. Budget declarations live on the
 * hashed gateway-key record, so a revoked key cannot keep a counter alive and
 * a restart never grants a permanent over-budget state. Token admission uses
 * the request body size as a conservative estimate; actual usage, when a
 * caller can supply it, should replace the reservation through `settle`.
 */
const MINUTE = 60_000

function positive(value) {
  return Number.isSafeInteger(value) && value > 0
}

function limitsOf(principal) {
  const limits = principal?.limits
  if (!limits || typeof limits !== 'object') return null
  const rpm = positive(limits.rpm) ? limits.rpm : undefined
  const tpm = positive(limits.tpm) ? limits.tpm : undefined
  const concurrency = positive(limits.concurrency) ? limits.concurrency : undefined
  return rpm || tpm || concurrency ? { rpm, tpm, concurrency } : null
}

export function createGatewayLimiter({ now = Date.now } = {}) {
  const active = new Map()
  const windows = new Map()

  function windowFor(id) {
    let row = windows.get(id)
    if (!row) { row = { requests: [], tokens: [], tokensUsed: 0 }; windows.set(id, row) }
    const cutoff = now() - MINUTE
    while (row.requests.length && row.requests[0] <= cutoff) row.requests.shift()
    while (row.tokens.length && row.tokens[0].at <= cutoff) { row.tokensUsed -= row.tokens.shift().tokens }
    if (row.tokensUsed < 0) row.tokensUsed = 0
    return row
  }

  function reject(code, message, retryAfter) {
    return { ok: false, code, message, retryAfter }
  }

  /**
   * Reserve one request. The returned `release` is idempotent and must run when
   * the response closes; the reservation is also dropped if admission fails.
   */
  function admit(principal, { estimateTokens = 0 } = {}) {
    const limits = limitsOf(principal)
    if (!limits) return { ok: true, release() {} }
    const id = principal.id
    if (typeof id !== 'string' || id === '') return reject('invalid_api_key', 'gateway key is not identifiable')
    const running = active.get(id) ?? 0
    if (limits.concurrency && running >= limits.concurrency) {
      return reject('concurrency_exceeded', `this API key allows ${limits.concurrency} concurrent request(s)`)
    }
    const row = windowFor(id)
    if (limits.rpm && row.requests.length >= limits.rpm) {
      const retryAfter = Math.max(1, Math.ceil((row.requests[0] + MINUTE - now()) / 1000))
      return reject('rate_limit_exceeded', `this API key allows ${limits.rpm} request(s) per minute`, retryAfter)
    }
    const tokens = Number.isSafeInteger(estimateTokens) && estimateTokens > 0 ? estimateTokens : 0
    if (limits.tpm && row.tokensUsed + tokens > limits.tpm) {
      const retryAfter = row.tokens[0] ? Math.max(1, Math.ceil((row.tokens[0].at + MINUTE - now()) / 1000)) : 1
      return reject('rate_limit_exceeded', `this API key allows ${limits.tpm} token(s) per minute`, retryAfter)
    }
    active.set(id, running + 1)
    row.requests.push(now())
    if (tokens) {
      row.tokens.push({ at: now(), tokens })
      row.tokensUsed += tokens
    }
    let released = false
    return {
      ok: true,
      estimatedTokens: tokens,
      release() {
        if (released) return
        released = true
        const current = active.get(id) ?? 0
        if (current <= 1) active.delete(id)
        else active.set(id, current - 1)
      },
    }
  }

  /** Record actual usage for the same request window without double counting. */
  function settle(principal, { estimatedTokens = 0, actualTokens = 0 } = {}) {
    const limits = limitsOf(principal)
    if (!limits?.tpm) return
    const id = principal.id
    if (typeof id !== 'string' || id === '') return
    const row = windowFor(id)
    const delta = Math.max(0, (Number.isSafeInteger(actualTokens) ? actualTokens : 0) - (Number.isSafeInteger(estimatedTokens) ? estimatedTokens : 0))
    if (!delta) return
    row.tokens.push({ at: now(), tokens: delta })
    row.tokensUsed += delta
  }

  function snapshot(id) {
    if (typeof id !== 'string' || !windows.has(id)) return null
    const row = windowFor(id)
    return { active: active.get(id) ?? 0, requestsLastMinute: row.requests.length, tokensLastMinute: row.tokensUsed }
  }

  return { admit, settle, snapshot }
}
