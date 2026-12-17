import { assertContract } from '../../../packages/plugin-sdk/src/index.mjs'
import { fail } from './errors.mjs'

export function assertDto(name, value) { try { assertContract(name, value) } catch { fail(`INVALID_${name.replace(/([a-z])([A-Z])/g, '$1_$2').toUpperCase()}`) }; return value }
export const sameAccount = (left, right) => left?.packageId === right?.packageId && left?.providerId === right?.providerId && left?.accountId === right?.accountId
export function publicJson(value) {
  assertDto('JsonValue', value)
  const visit = entry => {
    if (typeof entry === 'string' && /^https?:\/\//i.test(entry)) {
      let url; try { url = new URL(entry) } catch { fail('PRIVATE_OUTPUT_DENIED') }
      if (url.username || url.password || url.search || url.hash) fail('PRIVATE_OUTPUT_DENIED')
    }
    if (Array.isArray(entry)) entry.forEach(visit)
    else if (entry && typeof entry === 'object') for (const [key, content] of Object.entries(entry)) {
      if (/^(?:authorization|cookie|password|token|access_token|refresh_token|api[-_]?key|signed[-_]?url)$/i.test(key)) fail('PRIVATE_OUTPUT_DENIED')
      visit(content)
    }
  }
  visit(value)
  if (Buffer.byteLength(JSON.stringify(value)) > 1024 * 1024) fail('OUTPUT_TOO_LARGE')
  return structuredClone(value)
}
const finite = value => typeof value === 'number' && Number.isFinite(value)
const index = value => Number.isSafeInteger(value) && value >= 0
const probability = value => finite(value) && value >= 0 && value <= 1
export function validateOutput(kind, value, input) {
  const output = publicJson(value)
  if (kind === 'embedding') {
    if (!Array.isArray(output?.vectors) || !output.vectors.length) fail('INVALID_EMBEDDING')
    const indices = new Set(), dimensions = new Set()
    for (const row of output.vectors) {
      if (!index(row.index) || indices.has(row.index) || !Array.isArray(row.values) || !row.values.length || row.values.some(value => !finite(value))) fail('INVALID_EMBEDDING')
      indices.add(row.index); dimensions.add(row.values.length)
    }
    if (dimensions.size !== 1 || (input?.dimensions !== undefined && !dimensions.has(input.dimensions))) fail('INVALID_EMBEDDING')
    const count = typeof input?.input === 'string' ? 1 : Array.isArray(input?.input) ? input.input.length : null
    if (count !== null && (count !== output.vectors.length || [...indices].some(value => value >= count))) fail('INVALID_EMBEDDING')
  }
  if (kind === 'rerank') {
    if (!Array.isArray(output?.results)) fail('INVALID_RERANK')
    const indices = new Set(); let previous = Infinity
    for (const row of output.results) {
      if (!index(row.index) || indices.has(row.index) || !finite(row.score) || row.score > previous || (Array.isArray(input?.documents) && row.index >= input.documents.length)) fail('INVALID_RERANK')
      previous = row.score; indices.add(row.index)
    }
    if (input?.topN !== undefined && output.results.length > input.topN) fail('INVALID_RERANK')
  }
  if (kind === 'decision') {
    if (!Array.isArray(output?.answers) || !output.answers.length) fail('INVALID_DECISION')
    const ids = new Set()
    for (const answer of output.answers) {
      if (typeof answer.id !== 'string' || !answer.id || ids.has(answer.id) || !['choice', 'score', 'boolean'].includes(answer.type)) fail('INVALID_DECISION')
      ids.add(answer.id)
      if (answer.refusal !== undefined) { if (typeof answer.refusal !== 'string' || !answer.refusal || answer.value !== undefined) fail('INVALID_DECISION'); continue }
      if ((answer.type === 'boolean' && typeof answer.value !== 'boolean') || (answer.type === 'score' && !finite(answer.value)) || (answer.type === 'choice' && (typeof answer.value !== 'string' || !answer.value))) fail('INVALID_DECISION')
      if (answer.probability !== undefined && !probability(answer.probability)) fail('INVALID_DECISION')
      if (answer.probabilities !== undefined) {
        if (!answer.probabilities || typeof answer.probabilities !== 'object' || Array.isArray(answer.probabilities)) fail('INVALID_DECISION')
        const values = Object.values(answer.probabilities)
        if (!values.length || values.some(value => !probability(value)) || Math.abs(values.reduce((sum, value) => sum + value, 0) - 1) > 1e-6) fail('INVALID_DECISION')
      }
    }
    if (Array.isArray(input?.questions) && (ids.size !== input.questions.length || input.questions.some(question => !ids.has(question.id)))) fail('INVALID_DECISION')
  }
  return output
}
