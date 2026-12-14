import { randomUUID } from 'node:crypto'
import { LocalHubError, assertKeys } from '../contracts.mjs'

export const MAX_SOURCES = 12
export const MAX_FETCH_PAGES = 24

export function createResearchPlan(input) {
  assertKeys(input, ['question', 'maxSources'])
  if (typeof input.question !== 'string' || !input.question.trim() || input.question.length > 8000 || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(input.question)) throw new LocalHubError('LH_INVALID_INPUT', 400)
  const maxSources = input.maxSources ?? 6
  if (!Number.isSafeInteger(maxSources) || maxSources < 1 || maxSources > MAX_SOURCES) throw new LocalHubError('LH_INVALID_INPUT', 400)
  const question = input.question.trim()
  const topics = question.split(/[?？;；\n]+|\s+(?:versus|vs\.?|compared with)\s+/i).map(value => value.trim()).filter(Boolean)
  const queries = [...new Set([
    ...topics.slice(0, 2),
    `${question} primary sources evidence`,
    `${question} limitations latest findings`,
  ])].slice(0, 4)
  return {
    planId: randomUUID(), question, maxSources,
    subqueries: queries.map((query, position) => ({ id: `query-${position + 1}`, query,
      rationale: position === 0 ? 'Establish the question and relevant facts' : position === queries.length - 1 ? 'Check limitations and recent findings' : 'Find independent primary evidence' })),
    sources: [],
  }
}
