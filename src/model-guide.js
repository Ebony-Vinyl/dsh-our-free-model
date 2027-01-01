/** @typedef {{ id: string, kind?: string, testModelId?: string, name?: string, channel?: string, route?: string | null, routable?: boolean, vision?: boolean, reasoning?: boolean, contextWindow?: number, maxOutput?: number, availability?: string, availabilityState?: string, availabilitySource?: string, ttftMs?: number | null, probedAt?: number, sample?: string }} GuideModel */
/** @typedef {{ availability: string, routable: string, vision: string, reasoning: string, minContext: number, minOutput: number }} GuideFilters */

export const GUIDE_TASKS = Object.freeze(['code', 'creative', 'document', 'vision'])

/** @param {string} task @returns {GuideFilters} */
export function guideFiltersFor(task) {
  return {
    availability: 'all', routable: 'yes', vision: task === 'vision' ? 'yes' : 'all',
    reasoning: task === 'code' || task === 'creative' ? 'yes' : 'all',
    minContext: task === 'document' ? 200_000 : 32_768,
    minOutput: task === 'vision' ? 0 : 8192,
  }
}

/** @param {unknown} value */
function guidePositive(value) {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined
}

/** @param {GuideModel} model */
export function guideModelKey(model) {
  return model.testModelId ?? `${model.channel ?? ''}:${model.id}`
}

/** @param {GuideModel} model */
export function guideAvailability(model) {
  if (model.availabilityState === 'transport-unavailable') return 'transport-unavailable'
  if (model.availability === 'unknown' && model.availabilitySource === 'listing') return 'listed'
  return ['available', 'listed', 'unavailable', 'throttled', 'region-blocked'].includes(model.availability ?? '')
    ? model.availability : 'unknown'
}

/** @param {GuideModel} model */
export function guideMeasurement(model) {
  const local = ['manual', 'probe', 'passive'].includes(model.availabilitySource ?? '')
  return {
    ttftMs: local && typeof model.ttftMs === 'number' && Number.isFinite(model.ttftMs) && model.ttftMs >= 0 ? model.ttftMs : undefined,
    at: local ? guidePositive(model.probedAt) : undefined,
    sample: local && typeof model.sample === 'string' && model.sample.trim() ? model.sample : undefined,
  }
}

/** @param {GuideModel} model */
function guideAvailabilityOrder(model) {
  if (model.routable !== true) return 3
  const state = guideAvailability(model)
  if (state === 'available') return 0
  return state === 'listed' || state === 'unknown' ? 1 : 2
}

/** @param {GuideModel} left @param {GuideModel} right */
export function compareGuideModels(left, right) {
  const state = guideAvailabilityOrder(left) - guideAvailabilityOrder(right)
  if (state) return state
  const leftTime = guideMeasurement(left).ttftMs
  const rightTime = guideMeasurement(right).ttftMs
  if (leftTime !== undefined && rightTime === undefined) return -1
  if (leftTime === undefined && rightTime !== undefined) return 1
  if (leftTime !== undefined && rightTime !== undefined && leftTime !== rightTime) return leftTime - rightTime
  return (guidePositive(right.contextWindow) ?? 0) - (guidePositive(left.contextWindow) ?? 0)
    || (guidePositive(right.maxOutput) ?? 0) - (guidePositive(left.maxOutput) ?? 0)
    || guideModelKey(left).localeCompare(guideModelKey(right), 'en')
}

/**
 * A transparent "best first" score for the task-filtered rows.
 *
 * This is not a benchmark: it orders what the page already knows. A live
 * success is worth the most, a listing-only model is usable but unproven, and
 * an unavailable/throttled verdict sinks the row. Inside a state, a measured
 * first token and a larger context add a bounded bonus, so a fast 1M model
 * edges out a slow 128K one without letting context alone outrank availability.
 *
 * @param {GuideModel} model
 */
export function guideRankScore(model) {
  const availability = guideAvailability(model)
  let score = ({ available: 60, listed: 40, unknown: 10, throttled: -10, 'region-blocked': -20, unavailable: -60, 'transport-unavailable': -60 })[availability] ?? 0
  if (model.routable === true) score += 10
  const ttft = guideMeasurement(model).ttftMs
  if (ttft !== undefined) score += Math.max(0, 25 - Math.min(25, ttft / 400))
  const context = guidePositive(model.contextWindow)
  if (context !== undefined) score += Math.min(15, Math.max(0, Math.log2(context / 32_768) * 3))
  if (model.vision === true) score += 2
  if (model.reasoning === true) score += 2
  return Math.round(score * 100) / 100
}

/**
 * Order the task-filtered rows. `recommended` uses {@link guideRankScore};
 * the other orders answer a single explicit question ("fastest first",
 * "largest context", "alphabetical") without pretending to be a ranking.
 *
 * @param {GuideModel[]} models
 * @param {'recommended'|'ttft'|'context'|'name'} order
 */
export function sortGuideModels(models, order = 'recommended') {
  const rows = [...models]
  if (order === 'ttft') {
    // Sort on the same local measurement the page displays: a listing-only
    // TTFT (or a zero-millisecond probe) must not outrank a real sample, and
    // "unknown" rows sort last instead of being treated as infinitely fast.
    const time = row => guideMeasurement(row).ttftMs ?? Infinity
    return rows.sort((left, right) => time(left) - time(right) || compareGuideModels(left, right))
  }
  if (order === 'context') return rows.sort((left, right) =>
    (guidePositive(right.contextWindow) ?? 0) - (guidePositive(left.contextWindow) ?? 0)
    || compareGuideModels(left, right))
  if (order === 'name') return rows.sort((left, right) =>
    String(left.name ?? left.id).localeCompare(String(right.name ?? right.id), 'en'))
  return rows.sort((left, right) => guideRankScore(right) - guideRankScore(left) || compareGuideModels(left, right))
}

/** @param {GuideModel[]} catalog @param {GuideFilters} filters */
export function selectGuideModels(catalog, filters) {
  const threshold = (/** @type {unknown} */ value) => guidePositive(value) ?? 0
  const matches = catalog.filter(model =>
    model.kind !== 'embedding'
    && (filters.availability === 'all' || guideAvailability(model) === filters.availability)
    && (filters.routable === 'all' || model.routable === (filters.routable === 'yes'))
    && (filters.vision === 'all' || model.vision === (filters.vision === 'yes'))
    && (filters.reasoning === 'all' || model.reasoning === (filters.reasoning === 'yes'))
    && (threshold(filters.minContext) === 0 || (guidePositive(model.contextWindow) ?? 0) >= threshold(filters.minContext))
    && (threshold(filters.minOutput) === 0 || (guidePositive(model.maxOutput) ?? 0) >= threshold(filters.minOutput)))
    .sort(compareGuideModels)
  return {
    total: matches.length,
    // Keep the complete fact-filtered list available to the page. The first
    // three rows remain a compact recommendation view for callers that need a
    // bounded result, while the guide itself can show every matching model.
    models: matches,
    recommendations: matches.slice(0, 3).map(model => ({
      model,
      reasons: {
        vision: filters.vision === 'yes', reasoning: filters.reasoning === 'yes',
        minContext: threshold(filters.minContext), minOutput: threshold(filters.minOutput),
        routable: model.routable === true,
      },
    })),
  }
}
