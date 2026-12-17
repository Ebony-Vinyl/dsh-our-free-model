import { randomUUID } from 'node:crypto'
import { LocalHubError, isRecord, publicJson } from '../contracts.mjs'
import { MAX_SOURCES } from './plan.mjs'

const invalid = reason => { throw new LocalHubError('LH_OPERATION_FAILED', 502, undefined, { reason, stage: 'compose' }) }
const references = value => [...value.matchAll(/\[(\d+)\]/g)].map(match => Number(match[1]))

export function validateResearchCitations(report) {
  if (!isRecord(report) || !Array.isArray(report.citations) || !report.citations.length || report.citations.length > MAX_SOURCES
    || !Array.isArray(report.sections) || !report.sections.length) invalid('RESEARCH_CITATIONS_MISSING')
  const valid = new Set()
  for (const citation of report.citations) {
    if (!isRecord(citation) || !Number.isSafeInteger(citation.index) || citation.index < 1 || citation.index > report.citations.length || valid.has(citation.index)) invalid('RESEARCH_CITATION_RANGE')
    valid.add(citation.index)
  }
  if (typeof report.summary !== 'string' || references(report.summary).some(index => !valid.has(index))) invalid('RESEARCH_CITATION_RANGE')
  for (const section of report.sections) {
    if (!isRecord(section) || typeof section.body !== 'string' || !Array.isArray(section.citations)) invalid('RESEARCH_CITATIONS_MISSING')
    const cited = new Set(section.citations), inline = new Set(references(section.body))
    if (!cited.size || !inline.size) invalid('RESEARCH_CITATIONS_MISSING')
    if (cited.size !== section.citations.length || [...cited].some(index => !Number.isSafeInteger(index) || !valid.has(index)) || [...inline].some(index => !valid.has(index))) invalid('RESEARCH_CITATION_RANGE')
    if ([...inline].some(index => !cited.has(index)) || [...cited].some(index => !inline.has(index))) invalid('RESEARCH_CITATION_MISMATCH')
  }
  return report
}

export function composeResearchReport({ question, summary, sections, sources, model = 'host-injected', createdAt = new Date().toISOString(), id = randomUUID() }) {
  if (typeof summary !== 'string' || !summary.trim() || summary.length > 8000 || !Array.isArray(sections) || !sections.length || sections.length > 12
    || !Array.isArray(sources) || !sources.length || sources.length > MAX_SOURCES || typeof model !== 'string' || !/^[\w./:-]{1,160}$/.test(model)) invalid('RESEARCH_REPORT_INVALID')
  const citations = sources.map((source, position) => ({ id: `source-${position + 1}`, index: position + 1, url: source.url,
    title: source.title, host: source.host, excerpt: source.excerpt?.slice(0, 500) ?? '' }))
  const projected = sections.map(section => {
    if (!isRecord(section) || typeof section.heading !== 'string' || !section.heading.trim() || section.heading.length > 200
      || typeof section.body !== 'string' || !section.body.trim() || section.body.length > 8000) invalid('RESEARCH_REPORT_INVALID')
    return { heading: section.heading.trim(), body: section.body.trim(), citations: section.citations ?? [...new Set(references(section.body))] }
  })
  const report = { id, question, summary: summary.trim(), sections: projected, citations,
    sources: sources.map(source => ({ url: source.url, title: source.title, host: source.host })), model, createdAt }
  validateResearchCitations(report)
  return publicJson(report)
}
