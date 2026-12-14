import { LocalHubError, assertKeys, isRecord } from '../contracts.mjs'

export const CONFIDENCE_KIND = 'model-reported'

export function validateDecisionOptions(options) {
  if (!Array.isArray(options) || !options.length || options.length > 64
    || options.some(choice => typeof choice !== 'string' || !choice.trim() || choice.length > 160 || /[\u0000-\u001f]/.test(choice))
    || new Set(options).size !== options.length) throw new LocalHubError('LH_INVALID_INPUT')
  return [...options]
}

export function extractDecisionJson(response) {
  let value = response
  if (isRecord(value) && Array.isArray(value.choices)) {
    if (value.choices.length !== 1 || value.choices[0]?.finish_reason === 'length') throw new LocalHubError('LH_INVALID_INPUT')
    value = value.choices[0]?.message?.content
  }
  if (typeof value === 'string') {
    if (value.length > 16000) throw new LocalHubError('LH_INVALID_INPUT')
    try { value = JSON.parse(value) } catch { throw new LocalHubError('LH_INVALID_INPUT') }
  }
  assertKeys(value, ['choice', 'confidence', 'reason'])
  return value
}

export function validateDecisionResponse(response, options) {
  const candidates = validateDecisionOptions(options)
  const value = extractDecisionJson(response)
  if (!candidates.includes(value.choice) || !Number.isFinite(value.confidence) || value.confidence < 0 || value.confidence > 1
    || typeof value.reason !== 'string' || !value.reason.trim() || value.reason.length > 2000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(value.reason)) throw new LocalHubError('LH_INVALID_INPUT')
  return { choice: value.choice, confidence: value.confidence, reason: value.reason }
}
