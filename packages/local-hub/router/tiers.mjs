export const ROUTING_TIERS = Object.freeze([
  Object.freeze({ tier: 'cheap', modelId: 'nvidia_nim/nvidia/nemotron-3.5-lightning-30b-a3b',
    description: 'Fast answers for short questions and straightforward tasks.', estimatedCostPer1k: 0.0002, estimatedLatencyMs: 250 }),
  Object.freeze({ tier: 'balanced', modelId: 'nvidia_nim/nvidia/nemotron-3.5-bolt-e4b',
    description: 'Balanced reasoning for analysis, comparison and medium tasks.', estimatedCostPer1k: 0.0009, estimatedLatencyMs: 800 }),
  Object.freeze({ tier: 'strong', modelId: 'nvidia_nim/nvidia/nemotron-3-ultra-550b-a55b',
    description: 'Deeper reasoning for code, multi-step tasks and expert problems.', estimatedCostPer1k: 0.004, estimatedLatencyMs: 2500 }),
])

export const ROUTING_PROFILES = Object.freeze([
  Object.freeze({ id: 'default', name: 'Difficulty routing',
    description: 'Choose a model by difficulty, then apply the tier hint and budget. Costs are relative estimates.',
    tiers: ROUTING_TIERS, defaultTier: 'balanced' }),
])

export function tierForScore(score) {
  return score < 0.35 ? 'cheap' : score <= 0.7 ? 'balanced' : 'strong'
}

export function selectTier(difficulty, { tierHint, budget } = {}) {
  const recommended = tierForScore(difficulty.score)
  let tier = tierHint ?? recommended
  const reasons = [{ code: 'DIFFICULTY_RECOMMENDS', values: { score: difficulty.score.toFixed(2), tier: recommended } }]
  if (tierHint !== undefined) reasons.push({ code: 'HINT_OVERRIDES', values: { tier: tierHint, recommended } })
  const hinted = ROUTING_TIERS.find(candidate => candidate.tier === tier)
  if (budget !== undefined && budget < hinted.estimatedCostPer1k) {
    const previous = tier
    const position = ROUTING_TIERS.findIndex(candidate => candidate.tier === tier)
    tier = ROUTING_TIERS[Math.max(0, position - 1)].tier
    reasons.push({ code: previous === tier ? 'BUDGET_KEEPS_LOWEST' : 'BUDGET_LOWERS_TIER',
      values: { budget, previous, cost: hinted.estimatedCostPer1k, tier } })
  }
  const selectedIndex = ROUTING_TIERS.findIndex(candidate => candidate.tier === tier)
  const explain = reason => {
    if (reason.code === 'DIFFICULTY_RECOMMENDS') return `Difficulty score ${reason.values.score} recommends ${reason.values.tier}.`
    if (reason.code === 'HINT_OVERRIDES') return `The tier hint ${reason.values.tier} overrides the recommendation ${reason.values.recommended}.`
    if (reason.code === 'BUDGET_KEEPS_LOWEST') return `Budget ${reason.values.budget} USD is below the ${reason.values.previous} estimate, so the cheapest tier stays selected.`
    return `Budget ${reason.values.budget} USD is below the ${reason.values.previous} estimate, so it drops from ${reason.values.previous} to ${reason.values.tier}.`
  }
  const explanation = reasons.map(explain).join(' ')
  const candidates = ROUTING_TIERS.map((candidate, index) => ({ modelId: candidate.modelId, tier: candidate.tier,
    score: Number((1 - Math.abs(index - selectedIndex) * 0.3).toFixed(2)),
    reason: `${candidate.tier === tier ? 'Selected' : 'Alternative'} ${candidate.tier}. ${explanation}`,
    reasonCode: candidate.tier === tier ? 'selected' : 'alternative' }))
  return { selected: ROUTING_TIERS[selectedIndex], candidates, explanation, reasons }
}
