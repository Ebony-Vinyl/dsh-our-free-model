import test from 'node:test'
import assert from 'node:assert/strict'
import { LocalHubError } from '../../contracts.mjs'
import { DEFAULT_POLICY, evaluatePolicy, validateRules } from '../policy.mjs'

const classification = (category, score, allowed = true) => ({ allowed, categories: [category], scores: { [category]: score } })
const invalid = error => error instanceof LocalHubError && error.code === 'LH_INVALID_INPUT'

test('default policy uses inclusive high and medium risk thresholds', () => {
  assert.deepEqual(evaluatePolicy(classification('high-risk', 0.799)), { allowed: true, action: 'allow' })
  assert.deepEqual(evaluatePolicy(classification('high-risk', 0.8)), { allowed: false, action: 'block' })
  assert.deepEqual(evaluatePolicy(classification('medium-risk', 0.499)), { allowed: true, action: 'allow' })
  assert.deepEqual(evaluatePolicy(classification('medium-risk', 0.5)), { allowed: false, action: 'review' })
  assert.deepEqual(evaluatePolicy({ allowed: true, categories: [], scores: {} }), { allowed: true, action: 'allow' })
})

test('unknown positive category and unsafe below threshold require review', () => {
  assert.deepEqual(evaluatePolicy(classification('future-category', 1)), { allowed: false, action: 'review' })
  assert.deepEqual(evaluatePolicy(classification('future-category', 0.1)), { allowed: true, action: 'allow' })
  assert.deepEqual(evaluatePolicy(classification('high-risk', 0.2, false)), { allowed: false, action: 'review' })
  assert.deepEqual(evaluatePolicy({ allowed: false, categories: [], scores: {} }), { allowed: false, action: 'review' })
})

test('explicit allow, block, review and redact rules resolve by strongest action', () => {
  const policy = { id: 'custom', rules: validateRules([
    { category: 'first', action: 'allow', threshold: 0 },
    { category: 'second', action: 'review', threshold: 0.5 },
    { category: 'third', action: 'redact', threshold: 0.5 },
    { category: 'fourth', action: 'block', threshold: 1 },
  ]) }
  assert.deepEqual(evaluatePolicy(classification('first', 0, false), policy), { allowed: true, action: 'allow' })
  assert.deepEqual(evaluatePolicy(classification('second', 0.5), policy), { allowed: false, action: 'review' })
  assert.deepEqual(evaluatePolicy(classification('third', 0.5), policy), { allowed: false, action: 'redact' })
  assert.deepEqual(evaluatePolicy({ allowed: false, categories: ['first', 'second', 'third', 'fourth'], scores: { first: 1, second: 1, third: 1, fourth: 1 } }, policy), { allowed: false, action: 'block' })
  assert.ok(Object.isFrozen(DEFAULT_POLICY.rules))
})

test('policy validation rejects invalid actions, thresholds, duplicate categories and unsafe names', () => {
  for (const rule of [
    { category: 'violence', action: 'ignore', threshold: 0.5 },
    { category: 'violence', action: 'block', threshold: -0.1 },
    { category: 'violence', action: 'block', threshold: 1.1 },
    { category: 'violence', action: 'block', threshold: '0.5' },
    { category: 'violence', action: 'block', threshold: NaN },
    { category: '__proto__', action: 'allow', threshold: 0 },
    { category: 'violence', action: 'block', threshold: 0.5, extra: true },
  ]) assert.throws(() => validateRules([rule]), invalid)
  assert.throws(() => validateRules([{ category: 'HIGH RISK', action: 'block', threshold: 1 }, { category: 'high-risk', action: 'review', threshold: 0 }]), invalid)
  assert.throws(() => evaluatePolicy(classification('violence', Infinity)), invalid)
})
