import test from 'node:test'
import assert from 'node:assert/strict'
import { LocalHubError } from '../../contracts.mjs'
import { normalizeSafetyResponse } from '../safety.mjs'
import { extractDecisionJson, validateDecisionResponse } from '../decision.mjs'
import { evaluatePolicy } from '../policy.mjs'

const code = expected => error => error instanceof LocalHubError && error.code === expected

test('safety recognizes Nemotron statuses, JSON strings and chat completion envelopes', () => {
  assert.deepEqual(normalizeSafetyResponse({ 'User Safety': 'safe' }), { allowed: true, categories: [], scores: {} })
  assert.deepEqual(normalizeSafetyResponse('{"User Safety":"unsafe"}'), { allowed: false, categories: ['high-risk'], scores: { 'high-risk': 1 } })
  assert.deepEqual(normalizeSafetyResponse({ choices: [{ finish_reason: 'stop', message: { content: '{"Assistant Safety":"unsafe","Safety Categories":"Violence; Hate Speech"}' } }] }),
    { allowed: false, categories: ['violence', 'hate'], scores: { violence: 1, hate: 1 } })
})

test('safety preserves scores, normalizes labels and uses the strongest duplicate category score', () => {
  assert.deepEqual(normalizeSafetyResponse({ allowed: false, categories: { violence: true, hate: false }, scores: { 'violent-crime': 0.9, violence: 0.6 } }),
    { allowed: false, categories: ['violence'], scores: { violence: 0.9 } })
  assert.deepEqual(normalizeSafetyResponse({ scores: { violence: 0.2 } }), { allowed: true, categories: ['violence'], scores: { violence: 0.2 } })
})

test('explicit unsafe with an unknown category blocks while an unknown positive score requires review', () => {
  const unsafe = normalizeSafetyResponse({ 'User Safety': 'unsafe', 'Safety Categories': 'future-category' })
  assert.equal(unsafe.scores['high-risk'], 1)
  assert.deepEqual(evaluatePolicy(unsafe), { allowed: false, action: 'block' })
  const unknown = normalizeSafetyResponse({ scores: { 'future-category': 0.9 } })
  assert.deepEqual(evaluatePolicy(unknown), { allowed: false, action: 'review' })
})

test('unrecognized, incomplete and malformed safety responses never default to allow', () => {
  for (const response of ['safe', 'The user is safe.', '{', {}, { scores: {} }, { categories: [] }, { 'User Safety': 'unknown' }, { allowed: null }, { scores: { violence: 2 } },
    { categories: { violence: 'false' } }, { choices: [{ finish_reason: 'length', message: { content: '{"allowed":true}' } }] }]) {
    assert.throws(() => normalizeSafetyResponse(response), code('LH_OPERATION_FAILED'))
  }
})

test('decision accepts a complete strict JSON object without guessing from prose or markdown', () => {
  const decision = { choice: 'second', confidence: 0.9, reason: 'It matches the request.' }
  assert.deepEqual(validateDecisionResponse(JSON.stringify(decision), ['first', 'second']), decision)
  assert.deepEqual(extractDecisionJson({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(decision) } }] }), decision)
  for (const response of ['second', 'I choose second.', `Here is the JSON: ${JSON.stringify(decision)}`, `\`\`\`json\n${JSON.stringify(decision)}\n\`\`\``,
    { ...decision, confidence: 1.1 }, { ...decision, confidence: -0.1 }, { ...decision, confidence: '0.9' }, { ...decision, choice: 'third' }, { ...decision, reason: '' }, { ...decision, extra: true },
    { choices: [{ finish_reason: 'length', message: { content: JSON.stringify(decision) } }] }]) {
    assert.throws(() => validateDecisionResponse(response, ['first', 'second']), code('LH_INVALID_INPUT'))
  }
})
