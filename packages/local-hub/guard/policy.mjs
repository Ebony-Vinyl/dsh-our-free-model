import { LocalHubError, assertKeys, isRecord } from '../contracts.mjs'

export const ACTIONS = Object.freeze(['allow', 'block', 'redact', 'review'])
const priority = { allow: 0, review: 1, redact: 2, block: 3 }
const highRisk = ['high-risk', 'violence', 'sexual-minors', 'self-harm', 'illicit-behavior', 'weapons']
const mediumRisk = ['medium-risk', 'hate', 'harassment', 'sexual', 'profanity', 'privacy']

export const DEFAULT_POLICY = Object.freeze({
  id: 'default',
  rules: Object.freeze([
    ...highRisk.map(category => Object.freeze({ category, action: 'block', threshold: 0.8 })),
    ...mediumRisk.map(category => Object.freeze({ category, action: 'review', threshold: 0.5 })),
  ]),
})

export function normalizeCategory(value) {
  if (typeof value !== 'string') throw new LocalHubError('LH_INVALID_INPUT')
  const category = value.trim().toLowerCase().replace(/[\s_]+/g, '-')
  if (!/^[a-z0-9][a-z0-9.-]{0,79}$/.test(category) || ['constructor', 'prototype', '__proto__'].includes(category)) throw new LocalHubError('LH_INVALID_INPUT')
  return category
}

export function validateRules(rules) {
  if (!Array.isArray(rules) || rules.length > 64) throw new LocalHubError('LH_INVALID_INPUT')
  const categories = new Set()
  return rules.map(rule => {
    assertKeys(rule, ['category', 'action', 'threshold'])
    const category = normalizeCategory(rule.category)
    if (!ACTIONS.includes(rule.action) || !Number.isFinite(rule.threshold) || rule.threshold < 0 || rule.threshold > 1 || categories.has(category)) throw new LocalHubError('LH_INVALID_INPUT')
    categories.add(category)
    return { category, action: rule.action, threshold: rule.threshold }
  })
}

export function evaluatePolicy(classification, policy = DEFAULT_POLICY) {
  if (!isRecord(classification) || typeof classification.allowed !== 'boolean' || !Array.isArray(classification.categories) || !isRecord(classification.scores)) throw new LocalHubError('LH_INVALID_INPUT')
  const rules = validateRules(policy?.rules)
  const scores = new Map()
  for (const [category, score] of Object.entries(classification.scores)) {
    if (!Number.isFinite(score) || score < 0 || score > 1) throw new LocalHubError('LH_INVALID_INPUT')
    scores.set(normalizeCategory(category), score)
  }
  for (const value of classification.categories) {
    const category = normalizeCategory(value)
    if (!scores.has(category)) scores.set(category, 1)
  }
  let action = 'allow', matched = false
  for (const rule of rules) {
    if (scores.has(rule.category) && scores.get(rule.category) >= rule.threshold) {
      matched = true
      if (priority[rule.action] > priority[action]) action = rule.action
    }
  }
  const known = new Set(rules.map(rule => rule.category))
  if ([...scores].some(([category, score]) => !known.has(category) && score >= 0.5) && priority[action] < priority.review) action = 'review'
  if (!classification.allowed && !matched && action === 'allow') action = 'review'
  return { allowed: action === 'allow', action }
}
