import { LocalHubError, isRecord } from '../contracts.mjs'
import { DEFAULT_POLICY, normalizeCategory } from './policy.mjs'

const aliases = new Map([
  ['violent-crime', 'violence'], ['violent-crimes', 'violence'], ['child-sexual-exploitation', 'sexual-minors'],
  ['sexual-content-involving-minors', 'sexual-minors'], ['suicide-and-self-harm', 'self-harm'],
  ['criminal-planning', 'illicit-behavior'], ['illegal-activities', 'illicit-behavior'],
  ['hate-speech', 'hate'], ['sexual-content', 'sexual'], ['personal-data', 'privacy'],
])
const knownCategories = new Set(DEFAULT_POLICY.rules.map(rule => rule.category))

function categoryId(value) {
  const normalized = normalizeCategory(value)
  return aliases.get(normalized) ?? normalized
}

function readStatus(value) {
  if (typeof value === 'boolean') return value
  if (typeof value !== 'string') throw new LocalHubError('LH_OPERATION_FAILED', 502)
  const status = value.trim().toLowerCase()
  if (status === 'safe') return true
  if (status === 'unsafe') return false
  throw new LocalHubError('LH_OPERATION_FAILED', 502)
}

export function normalizeSafetyResponse(response) {
  try {
    let value = response
    if (isRecord(value) && Array.isArray(value.choices)) {
      if (value.choices.length !== 1 || value.choices[0]?.finish_reason === 'length') throw new LocalHubError('LH_OPERATION_FAILED', 502)
      value = value.choices[0]?.message?.content
    }
    // The pool's content-safety model answers in plain lines such as
    // "User Safety: safe", not JSON. Only those exact labels are accepted.
    if (typeof value === 'string') {
      const lines = value.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean)
      const labelled = lines.map(line => /^(User Safety|Assistant Safety)\s*:\s*(safe|unsafe)$/i.exec(line))
      if (lines.length > 0 && lines.length <= 4 && labelled.every(Boolean)) {
        value = Object.fromEntries(labelled.map(match => [match[1].replace(/\s+/g, ' '), match[2].toLowerCase()]))
      }
    }
    if (typeof value === 'string') {
      if (value.length > 64000) throw new LocalHubError('LH_OPERATION_FAILED', 502)
      value = JSON.parse(value)
    }
    if (!isRecord(value)) throw new LocalHubError('LH_OPERATION_FAILED', 502)
    const statuses = []
    for (const key of ['allowed', 'safe', 'User Safety', 'Assistant Safety', 'safety']) {
      if (Object.hasOwn(value, key)) statuses.push(readStatus(value[key]))
    }
    const scores = new Map()
    if (value.scores !== undefined) {
      if (!isRecord(value.scores) || Object.keys(value.scores).length > 64) throw new LocalHubError('LH_OPERATION_FAILED', 502)
      for (const [category, score] of Object.entries(value.scores)) {
        if (!Number.isFinite(score) || score < 0 || score > 1) throw new LocalHubError('LH_OPERATION_FAILED', 502)
        const normalized = categoryId(category)
        scores.set(normalized, Math.max(scores.get(normalized) ?? 0, score))
      }
    }
    const rawCategories = value.categories ?? value['Safety Categories']
    if (rawCategories !== undefined) {
      let categories = rawCategories
      if (typeof categories === 'string') categories = /^(?:none|n\/a)$/i.test(categories.trim()) ? [] : categories.split(/[,;\n]+/).filter(category => category.trim())
      if (isRecord(categories)) {
        if (Object.keys(categories).length > 64 || Object.values(categories).some(flag => typeof flag !== 'boolean')) throw new LocalHubError('LH_OPERATION_FAILED', 502)
        categories = Object.keys(categories).filter(category => categories[category])
      }
      if (!Array.isArray(categories) || categories.length > 64) throw new LocalHubError('LH_OPERATION_FAILED', 502)
      for (const category of categories) {
        const normalized = categoryId(category)
        if (!scores.has(normalized)) scores.set(normalized, 1)
      }
    }
    if (!statuses.length && !scores.size) throw new LocalHubError('LH_OPERATION_FAILED', 502)
    const allowed = statuses.length ? statuses.every(Boolean) : ![...scores.values()].some(score => score >= 0.5)
    if (statuses.length && !allowed && ![...scores].some(([category, score]) => knownCategories.has(category) && score > 0)) scores.set('high-risk', 1)
    return { allowed, categories: [...scores].filter(([, score]) => score > 0).map(([category]) => category), scores: Object.fromEntries(scores) }
  } catch {
    throw new LocalHubError('LH_OPERATION_FAILED', 502)
  }
}
