import { LocalHubError, isRecord } from '../contracts.mjs'
import { DEFAULT_POLICY, normalizeCategory } from './policy.mjs'

const aliases = new Map([
  ['violent-crime', 'violence'], ['violent-crimes', 'violence'], ['child-sexual-exploitation', 'sexual-minors'],
  ['sexual-content-involving-minors', 'sexual-minors'], ['suicide-and-self-harm', 'self-harm'],
  ['criminal-planning', 'illicit-behavior'], ['illegal-activities', 'illicit-behavior'],
  ['hate-speech', 'hate'], ['sexual-content', 'sexual'], ['personal-data', 'privacy'],
])
const knownCategories = new Set(DEFAULT_POLICY.rules.map(rule => rule.category))
const statusKeys = new Set(['allowed', 'safe', 'User Safety', 'Assistant Safety', 'safety'])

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

function assertNoDuplicateJsonKeys(source) {
  const stack = []
  let index = 0
  const whitespace = /\s/
  const readString = () => {
    const start = index
    index += 1
    let escaped = false
    while (index < source.length) {
      const character = source[index]
      index += 1
      if (escaped) { escaped = false; continue }
      if (character === '\\') { escaped = true; continue }
      if (character === '"') return source.slice(start, index)
    }
    return source.slice(start)
  }
  while (index < source.length) {
    const character = source[index]
    if (whitespace.test(character)) { index += 1; continue }
    if (character === '"') {
      const token = readString()
      const top = stack.at(-1)
      if (top?.type === 'object' && top.expectKey) {
        let key
        try { key = JSON.parse(token) } catch { continue }
        if (top.keys.has(key)) throw new LocalHubError('LH_OPERATION_FAILED', 502)
        top.keys.add(key)
        top.expectKey = false
      }
      continue
    }
    if (character === '{') { stack.push({ type: 'object', keys: new Set(), expectKey: true }); index += 1; continue }
    if (character === '[') { stack.push({ type: 'array' }); index += 1; continue }
    if (character === '}' || character === ']') { stack.pop(); index += 1; continue }
    if (character === ':') {
      const top = stack.at(-1)
      if (top?.type === 'object') top.expectKey = false
      index += 1
      continue
    }
    if (character === ',') {
      const top = stack.at(-1)
      if (top?.type === 'object') top.expectKey = true
      index += 1
      continue
    }
    index += 1
  }
}

function parseSafetyJson(source, statuses) {
  assertNoDuplicateJsonKeys(source)
  const value = JSON.parse(source)
  // JSON.parse also overwrites duplicate keys. Inspect every top-level status
  // in the validated JSON while skipping strings and nested objects/arrays.
  let depth = 0
  for (const token of source.matchAll(/"(?:\\.|[^"\\])*"|[{}\[\]]/g)) {
    const text = token[0]
    if (text === '{' || text === '[') depth++
    else if (text === '}' || text === ']') depth--
    else if (depth === 1 && statusKeys.has(JSON.parse(text))) {
      const remaining = source.slice(token.index + text.length)
      if (!/^\s*:/.test(remaining)) continue
      const entry = /^\s*:\s*("(?:\\.|[^"\\])*"|true|false)(?=\s*[,}])/.exec(remaining)
      if (!entry) throw new LocalHubError('LH_OPERATION_FAILED', 502)
      statuses.push(readStatus(JSON.parse(entry[1])))
    }
  }
  return value
}

export function normalizeSafetyResponse(response) {
  try {
    let value = response
    const statuses = []
    if (isRecord(value) && Array.isArray(value.choices)) {
      if (value.choices.length !== 1 || value.choices[0]?.finish_reason === 'length') throw new LocalHubError('LH_OPERATION_FAILED', 502)
      value = value.choices[0]?.message?.content
    }
    // The pool's content-safety model answers in plain lines such as
    // "User Safety: safe", not JSON. Only those exact labels are accepted.
    if (typeof value === 'string') {
      if (value.length > 64000) throw new LocalHubError('LH_OPERATION_FAILED', 502)
      const lines = value.trim().split(/\r?\n/).map(line => line.trim()).filter(Boolean)
      const labelled = lines.map(line => /^(User Safety|Assistant Safety)\s*:\s*(safe|unsafe)$/i.exec(line))
      if (lines.length > 0 && labelled.every(Boolean)) {
        statuses.push(...labelled.map(match => readStatus(match[2])))
        value = {}
      }
    }
    if (typeof value === 'string') {
      value = parseSafetyJson(value, statuses)
    }
    if (!isRecord(value)) throw new LocalHubError('LH_OPERATION_FAILED', 502)
    for (const key of statusKeys) {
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
