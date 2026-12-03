/**
 * Model candidates and health tracking for the Gemini (Cloud Code Assist) lane.
 *
 * Why this exists (measured against the live free-tier accounts, 2026-12-03):
 *
 * - `v1internal:fetchAvailableModels` lists 13 models and reports
 *   `quotaInfo.remainingFraction = 1` for EVERY one of them — including a model
 *   that was answering `503 "No capacity available for model ... on the server"`
 *   in the very same minute. The listing therefore cannot decide usability.
 * - Capacity loss is per-model, not per-account: in one sample,
 *   `gemini-3.8-flash-tiered` returned 503 while `gemini-3-flash`,
 *   `gemini-2.5-flash`, `gemini-3.1-flash-lite` and `gemini-3.5-flash-lite`
 *   all returned 200 on the same credential.
 * - `tieredModelIds` shows the upstream intends `gemini-3.8-flash-tiered` to be
 *   the sole `flash`/`pro` representative, so every request piles onto it and it
 *   saturates first. Pinning it (as the shipped adapter does) makes the whole
 *   lane fail whenever that single model is out of capacity.
 *
 * The fix is to treat the model id as a *candidate list* with health memory:
 * start from the caller's preferred model, fall through the documented
 * alternatives, and put a model on a short cooldown after an availability
 * refusal so later turns stop hammering it.
 *
 * @module gemini-models
 */

/** A model id plus the capability facts this lane needs. */
export interface GeminiCandidate {
  /** Wire model id, e.g. `gemini-3-flash`. */
  id: string
  /** Human label used by the picker and diagnostics. */
  name: string
  /** Upstream output ceiling; absent when unknown. */
  maxOutputTokens?: number
  /** Whether the upstream advertises thinking support. */
  supportsThinking?: boolean
}

/**
 * Ordered fallbacks after the preferred model.
 *
 * Ordered by observed availability on free-tier accounts (2026-12-03): the 3.8
 * tiered variant saturates first, while these answered 200 in the same sample.
 * `gemini-3-flash` leads because it is the newest non-tiered variant that still
 * supports thinking.
 */
export const GEMINI_FALLBACK_MODEL_IDS: readonly string[] = [
  'gemini-3-flash',
  'gemini-2.5-flash',
  'gemini-3.1-flash-lite',
  'gemini-3.5-flash-lite',
]

/** Environment variable holding a comma-separated override of the chain. */
export const GEMINI_MODEL_CHAIN_ENV = 'DSH_GEMINI_MODEL_CHAIN'

/**
 * How long a model stays deprioritised after an availability refusal.
 *
 * Samples taken ~15 s apart on one credential (2026-12-03) show capacity
 * rotating between models minute by minute:
 *
 *   round 1: tiered 503, 3-flash 200, 2.5-flash 200
 *   round 2: all three 503
 *   round 3: 3-flash 200, 2.5-flash 503, tiered timed out
 *
 * So an unavailable model recovers on the order of a minute. The cooldown must
 * be short enough to retry soon (it only demotes a model within a request and
 * between nearby turns), and the lane must be willing to walk the whole chain
 * inside ONE request rather than failing the turn.
 */
export const GEMINI_MODEL_COOLDOWN_MS = 45 * 1000

/** Statuses that mean "this model has no capacity right now". */
const UNAVAILABLE_STATUSES = new Set([429, 503])

/**
 * Does this failure mean the model itself is unavailable (worth trying another
 * model) rather than the request/credential being wrong?
 *
 * @param status - HTTP status from the upstream
 * @param text - response body, used to recognise the capacity wording
 */
export function isModelUnavailable(status: number, text: string): boolean {
  if (UNAVAILABLE_STATUSES.has(status)) return true
  // 404 on the wire model id means the id is not served; a different candidate
  // may still work, so it participates in the same fallback.
  if (status === 404) return true
  const lower = text.toLowerCase()
  return lower.includes('no capacity available') || lower.includes('resource_exhausted')
}

/** Per-model cooldown bookkeeping, shared across streams in one process. */
export class GeminiModelHealth {
  private readonly until = new Map<string, number>()

  constructor(private readonly cooldownMs: number = GEMINI_MODEL_COOLDOWN_MS) {}

  /** Mark a model unavailable for {@link cooldownMs}. */
  penalise(id: string, now: number = Date.now()): void {
    this.until.set(id, now + this.cooldownMs)
  }

  /** Clear a model's cooldown after it answered successfully. */
  clear(id: string): void {
    this.until.delete(id)
  }

  /** Is the model currently deprioritised? */
  isCoolingDown(id: string, now: number = Date.now()): boolean {
    const at = this.until.get(id)
    if (at === undefined) return false
    if (now >= at) {
      this.until.delete(id)
      return false
    }
    return true
  }

  /** Ids currently cooling down, for diagnostics. */
  cooling(): readonly string[] {
    const now = Date.now()
    return [...this.until.entries()].filter(([, at]) => at > now).map(([id]) => id)
  }
}

/** The health ledger every Gemini stream shares. */
export const geminiModelHealth = new GeminiModelHealth()

/**
 * Build the ordered candidate list for one request.
 *
 * The caller's preferred id always comes first (it may be user-pinned), then the
 * chain, with models currently cooling down pushed to the back rather than
 * dropped — a stale cooldown must never make the lane unusable.
 *
 * @param preferred - model id the caller asked for
 * @param health - health ledger to consult
 * @param extra - additional ids to consider, e.g. from `fetchAvailableModels`
 */
export function buildModelChain(
  preferred: string,
  health: GeminiModelHealth = geminiModelHealth,
  extra: readonly string[] = [],
): string[] {
  const override = process.env[GEMINI_MODEL_CHAIN_ENV]
  const chain =
    override !== undefined && override.trim() !== ''
      ? override.split(',').map(s => s.trim()).filter(s => s !== '')
      : [...GEMINI_FALLBACK_MODEL_IDS]

  const seen = new Set<string>()
  const ordered: string[] = []
  for (const id of [preferred, ...chain, ...extra]) {
    if (id === '' || seen.has(id)) continue
    seen.add(id)
    ordered.push(id)
  }

  const ready = ordered.filter(id => !health.isCoolingDown(id))
  const cooling = ordered.filter(id => health.isCoolingDown(id))
  return [...ready, ...cooling]
}
