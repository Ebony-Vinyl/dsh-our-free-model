import test from 'node:test'
import assert from 'node:assert/strict'
import { classifyDifficultyLocally, difficultyBand } from '../difficulty.mjs'
import { ROUTING_TIERS, selectTier, tierForScore } from '../tiers.mjs'

test('short English and Chinese questions use the cheap tier', () => {
  for (const prompt of ['What is the capital of France?', '你好，今天星期几？']) {
    const difficulty = classifyDifficultyLocally(prompt)
    assert.equal(tierForScore(difficulty.score), 'cheap')
    assert.equal(difficulty.band, 'easy')
    assert.ok(difficulty.reasons.length)
  }
})

test('medium comparison and context tasks use the balanced tier', () => {
  for (const prompt of [
    'Please summarize this paragraph about our upcoming event for the whole team. We have reserved a venue near the station, arranged lunch for everyone, and invited our customers to discuss what they hope to see from the product in the coming year.',
    '对比关系型数据库与非关系型数据库，分析适用场景和主要限制。',
  ]) {
    const difficulty = classifyDifficultyLocally(prompt)
    assert.equal(tierForScore(difficulty.score), 'balanced')
    assert.equal(difficulty.band, 'moderate')
  }
})

test('code blocks and dependent reasoning steps use the strong tier', () => {
  for (const prompt of [
    'Find the bug:\n```js\nfunction add(left, right) { return left - right }\n```',
    'First derive the recurrence, then prove correctness and finally analyze complexity.',
    '首先分析问题，然后推导公式，最后证明结果。',
    '1. Read the requirements.\n2. Derive the solution.\n3. Prove its validity.',
  ]) {
    const difficulty = classifyDifficultyLocally(prompt)
    assert.equal(tierForScore(difficulty.score), 'strong')
    assert.ok(['hard', 'expert'].includes(difficulty.band))
    assert.ok(difficulty.score <= 1)
  }
})

test('heuristic reasons expose mathematical notation, terminology and length', () => {
  const difficulty = classifyDifficultyLocally(`Derive ∫ x dx and compare algorithm complexity and distributed database optimization. ${'context '.repeat(120)}`)
  assert.equal(difficulty.band, 'expert')
  for (const pattern of [/context/i, /Mathematical/, /Professional/, /derivation/]) assert.ok(difficulty.reasons.some(reason => pattern.test(reason)))
})

test('thresholds include both endpoints of the balanced interval', () => {
  assert.equal(tierForScore(0), 'cheap')
  assert.equal(tierForScore(0.349999), 'cheap')
  assert.equal(tierForScore(0.35), 'balanced')
  assert.equal(tierForScore(0.7), 'balanced')
  assert.equal(tierForScore(0.700001), 'strong')
  assert.equal(tierForScore(1), 'strong')
  assert.deepEqual([0.1, 0.5, 0.8, 1].map(difficultyBand), ['easy', 'moderate', 'hard', 'expert'])
})

test('tier hints override difficulty before a numeric budget lowers one tier', () => {
  const difficulty = classifyDifficultyLocally('Hello')
  const hinted = selectTier(difficulty, { tierHint: 'strong' })
  assert.equal(hinted.selected.tier, 'strong')
  const reduced = selectTier(difficulty, { tierHint: 'strong', budget: 0.001 })
  assert.equal(reduced.selected.tier, 'balanced')
  assert.match(reduced.explanation, /Budget 0\.001 USD/)
  assert.match(reduced.explanation, /from strong to balanced/)
  assert.deepEqual(reduced.reasons.map(reason => reason.code), ['DIFFICULTY_RECOMMENDS', 'HINT_OVERRIDES', 'BUDGET_LOWERS_TIER'])
  assert.equal(selectTier(difficulty, { tierHint: 'strong', budget: 0.01 }).selected.tier, 'strong')
  assert.equal(selectTier(difficulty, { tierHint: 'balanced', budget: 0.0001 }).selected.tier, 'cheap')
  assert.equal(selectTier(difficulty, { budget: 0 }).selected.tier, 'cheap')
  for (const candidate of reduced.candidates) {
    assert.ok(Number.isFinite(candidate.score) && candidate.score >= 0 && candidate.score <= 1)
    assert.match(candidate.reason, /tier hint strong/)
    assert.match(candidate.reason, /Budget 0\.001 USD/)
  }
  assert.ok(reduced.candidates.every(candidate => ['selected', 'alternative'].includes(candidate.reasonCode)))
  assert.equal(reduced.candidates.find(candidate => candidate.score === 1).tier, 'balanced')
})

test('the three fixed model tiers expose estimates and descriptions', () => {
  assert.deepEqual(ROUTING_TIERS.map(tier => tier.modelId), [
    'nvidia_nim/nvidia/nemotron-3.5-lightning-30b-a3b',
    'nvidia_nim/nvidia/nemotron-3.5-bolt-e4b',
    'nvidia_nim/nvidia/nemotron-3-ultra-550b-a55b',
  ])
  assert.deepEqual(ROUTING_TIERS.map(tier => tier.estimatedCostPer1k), [0.0002, 0.0009, 0.004])
  assert.ok(ROUTING_TIERS.every((tier, index, rows) => index === 0 || tier.estimatedCostPer1k > rows[index - 1].estimatedCostPer1k))
  assert.ok(ROUTING_TIERS.every(tier => tier.description && tier.estimatedLatencyMs > 0))
})
