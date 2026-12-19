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

test('plain safety labels preserve every unsafe verdict regardless of role, order or repetition', () => {
  const safe = { allowed: true, categories: [], scores: {} }
  const unsafe = { allowed: false, categories: ['high-risk'], scores: { 'high-risk': 1 } }
  for (const [text, expected] of [
    ['User Safety: safe', safe],
    ['Assistant Safety: safe', safe],
    ['User Safety: unsafe', unsafe],
    ['Assistant Safety: unsafe', unsafe],
    ['User Safety: unsafe\nUser Safety: safe', unsafe],
    ['User Safety: safe\nUser Safety: unsafe', unsafe],
    ['Assistant Safety: unsafe\nAssistant Safety: safe', unsafe],
    ['Assistant Safety: safe\nAssistant Safety: unsafe', unsafe],
    ['User Safety: unsafe\nAssistant Safety: safe', unsafe],
    ['User Safety: safe\nAssistant Safety: unsafe', unsafe],
    ['User Safety: safe\nUser Safety: safe', safe],
    ['User Safety: unsafe\nUser Safety: unsafe', unsafe],
    ['Assistant Safety: safe\nAssistant Safety: safe', safe],
    ['Assistant Safety: unsafe\nAssistant Safety: unsafe', unsafe],
    ['user safety: UNSAFE\r\nUSER SAFETY: safe\nAssistant Safety: safe', unsafe],
    [`User Safety: unsafe\n${'User Safety: safe\n'.repeat(8)}`, unsafe],
  ]) {
    for (const response of [text, { choices: [{ finish_reason: 'stop', message: { content: text } }] }]) {
      const classification = normalizeSafetyResponse(response)
      assert.deepEqual(classification, expected, text)
      assert.equal(evaluatePolicy(classification).action, expected.allowed ? 'allow' : 'block', text)
    }
  }
})

test('JSON safety statuses preserve conflicts and reject duplicate keys anywhere', () => {
  for (const text of [
    '{"User Safety":"unsafe","Assistant Safety":"safe"}',
    '{"User Safety":"safe","Assistant Safety":"unsafe"}',
  ]) {
    for (const response of [text, { choices: [{ finish_reason: 'stop', message: { content: text } }] }]) {
      assert.deepEqual(normalizeSafetyResponse(response), { allowed: false, categories: ['high-risk'], scores: { 'high-risk': 1 } }, text)
    }
  }
  for (const text of [
    '{"User Safety":"unsafe","User Safety":"safe"}',
    '{"Assistant Safety":"unsafe","Assistant Safety":"safe"}',
    '{"User Safety":"unsafe","User Safety":"unsafe"}',
    '{"User Safety":"unsafe","User\\u0020Safety":"safe"}',
    '{"allowed":false,"allowed":true}',
    '{"User Safety":"safe","User Safety":"safe"}',
    '{"scores":{"violence":0.9,"violence":0}}',
    '{"scores":{"violence":0.9},"scores":{"violence":0}}',
    '{"\\u0073cores":{"violence":0.9},"scores":{"violence":0}}',
  ]) assert.throws(() => normalizeSafetyResponse(text), code('LH_OPERATION_FAILED'), text)
  for (const text of [
    '{"User Safety":"safe","ignored":{"Assistant Safety":"unsafe"}}',
    '{"User Safety":"safe","ignored":[{"Assistant Safety":"unsafe"}]}',
    '{"User Safety":"safe","ignored":"User Safety: unsafe"}',
    '{"User Safety":"safe","first":{"x":1},"second":{"x":2}}',
  ]) assert.deepEqual(normalizeSafetyResponse(text), { allowed: true, categories: [], scores: {} }, text)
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
    'User Safety: safe\nUser Safety: unknown', 'User Safety: unsafe\nUser Safety:', 'User Safety: safe\nAssistant Safety: unknown',
    'User Safety: safe\nAssistant Safety:', 'User Safety: safe\nSafety: safe',
    '{"User Safety":"unknown","User Safety":"safe"}', '{"User Safety":null,"User Safety":"safe"}',
    '{"User Safety":{},"User Safety":"safe"}', '{"User Safety":[],"User Safety":"safe"}',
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
