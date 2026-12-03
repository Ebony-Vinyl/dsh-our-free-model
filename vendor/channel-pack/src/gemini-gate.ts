/**
 * Per-process concurrency gate for Gemini (Cloud Code Assist) streams.
 *
 * Why this exists (measured against the live accounts, 2026-12-03):
 *
 * - All three pooled accounts report `quotaInfo.remainingFraction = 1` with a
 *   reset ~7 days out, so the 429s are not a quota exhaustion.
 * - Sequential requests — including a full DSH-shaped body (166 KiB system
 *   prompt + 20 tool declarations + multi-turn history + maxOutputTokens 64000)
 *   — succeed on every account, twelve in a row.
 * - Two requests in flight also succeed.
 * - Four in flight: one 429. Eight in flight: one 429. The rejected request
 *   returns in ~1.5 s while a real generation takes 4-5 s, so it is a fast
 *   refusal from the upstream's concurrency accounting, not a slow rejection.
 * - DSH overlaps a main turn with a session-title request (~84 ms apart), and
 *   this adapter retries a 429 by switching endpoint with no wait, so a single
 *   429 re-fires immediately and the burst feeds itself.
 *
 * The gate holds one slot for an entire `stream()` call, retries and account
 * rotation included, so a retry cannot become a second concurrent request.
 *
 * @module gemini-gate
 */

/** Default ceiling; the measured safe value on a free-tier account. */
export const GEMINI_DEFAULT_MAX_CONCURRENT = 2

/** Environment variable that overrides {@link GEMINI_DEFAULT_MAX_CONCURRENT}. */
export const GEMINI_MAX_CONCURRENT_ENV = 'DSH_GEMINI_MAX_CONCURRENT'

function resolveLimit(): number {
  const raw = process.env[GEMINI_MAX_CONCURRENT_ENV]
  const parsed = raw === undefined || raw.trim() === '' ? Number.NaN : Number.parseInt(raw, 10)
  if (!Number.isFinite(parsed) || parsed < 1) return GEMINI_DEFAULT_MAX_CONCURRENT
  return Math.trunc(parsed)
}

/** Releases the held slot; idempotent so a double call cannot corrupt the count. */
export type GateRelease = () => void

/**
 * A counting semaphore shared by every Gemini stream in this process.
 *
 * Deliberately process-global rather than per-adapter: one adapter instance
 * serves all lanes, and the overlapping requests that trigger the 429 come
 * from different call sites (main turn, session title, retries).
 */
export class StreamGate {
  private readonly limit: number
  private active = 0
  private readonly waiting: Array<() => void> = []

  constructor(limit: number = resolveLimit()) {
    this.limit = Math.max(1, Math.trunc(limit))
  }

  /** Current ceiling, for diagnostics. */
  get capacity(): number {
    return this.limit
  }

  /** Slots currently held, for diagnostics. */
  get inFlight(): number {
    return this.active
  }

  /**
   * Wait for a free slot.
   *
   * @returns the release function for that slot
   */
  async acquire(): Promise<GateRelease> {
    if (this.active < this.limit) {
      this.active += 1
      return this.makeRelease()
    }
    await new Promise<void>(resolve => {
      this.waiting.push(resolve)
    })
    return this.makeRelease()
  }

  private makeRelease(): GateRelease {
    let used = false
    return () => {
      if (used) return
      used = true
      if (this.active > 0) this.active -= 1
      const next = this.waiting.shift()
      if (next !== undefined && this.active < this.limit) {
        this.active += 1
        next()
      }
    }
  }
}

/** The gate every Gemini stream shares. */
export const geminiStreamGate = new StreamGate()
