import test from 'node:test'
import assert from 'node:assert/strict'
import { LocalHubError } from '../../contracts.mjs'
import { extractResearchPage } from '../extract.mjs'
import { composeResearchReport, validateResearchCitations } from '../report.mjs'
import { createResearchPlan } from '../plan.mjs'

test('local planner makes two to four queries and bounds source count', () => {
  for (const question of ['What are the results?', 'Alpha versus beta? Risks? Sources?']) {
    const plan = createResearchPlan({ question })
    assert.ok(plan.subqueries.length >= 2 && plan.subqueries.length <= 4)
    assert.ok(plan.subqueries.every(value => value.query && value.rationale && value.id))
  }
  for (const value of [{ question: '' }, { question: 'x', maxSources: 13 }, { question: 'x', maxSources: 0 }, { question: 'x', maxSources: 1.5 }]) assert.throws(() => createResearchPlan(value), error => error.code === 'LH_INVALID_INPUT')
})

test('HTML extraction removes noise, decodes entities and records paragraph numbers', () => {
  const body = ['Evidence &amp; observations. ', 'Limitations &#x1f680; and findings. ', 'Final conclusion. '].map(text => text.repeat(60))
  const page = extractResearchPage({ url: 'https://example.com', contentType: 'text/html', text: `<html><head><title>A &amp; B</title><style>STYLE_NOISE</style></head><body><nav>NAV_NOISE<nav>NESTED_NAV_NOISE</nav></nav><script>const value = '<p>SCRIPT_NOISE</p>'</script><article>${body.map(text => `<p>${text}</p>`).join('')}</article><footer>FOOTER_NOISE</footer></body></html>` })
  assert.equal(page.title, 'A & B')
  assert.equal(page.paragraphs.length, 3)
  assert.deepEqual(page.paragraphs.map(value => value.index), [1, 2, 3])
  assert.ok(page.passages.length > 3)
  assert.ok(page.passages.every(value => value.text.length <= 1200 && value.paragraphs.length && value.paragraphStart <= value.paragraphEnd))
  assert.ok(page.passages.some(value => value.text.length >= 800))
  assert.doesNotMatch(page.passages.map(value => value.text).join(' '), /NOISE|<p>|<article>|&amp;/)
  assert.match(page.passages.map(value => value.text).join(' '), /🚀/)
  const plain = extractResearchPage({ url: 'https://example.com', title: 'Plain', contentType: 'text/plain', text: 'one paragraph\n\nsecond paragraph' })
  assert.equal(plain.paragraphs.length, 2)
  assert.deepEqual(plain.passages[0].paragraphs, [1, 2])
})

const input = () => ({ question: 'What is supported?', summary: 'A supported finding [1].', sections: [{ heading: 'Findings', body: 'Evidence supports the result [1].', citations: [1] }],
  sources: [{ url: 'https://example.com/article', title: 'Evidence', host: 'example.com', excerpt: 'The measured observation.' }] })

test('reports contain numbered citations and reject missing, mismatched and out-of-range references', () => {
  const report = composeResearchReport(input())
  assert.equal(validateResearchCitations(report), report)
  assert.equal(report.citations[0].index, 1)
  assert.equal(report.sections[0].citations[0], 1)
  for (const change of [
    value => { value.sections[0].body = 'Unsupported claim.' },
    value => { value.sections[0].body = 'Out-of-range [2].'; value.sections[0].citations = [2] },
    value => { value.sections[0].body = 'Missing zero [0].'; value.sections[0].citations = [0] },
    value => { value.sections[0].citations = [] },
    value => { value.summary = 'Unlisted reference [99].' },
  ]) {
    const value = input(); change(value)
    assert.throws(() => composeResearchReport(value), error => error instanceof LocalHubError && error.code === 'LH_OPERATION_FAILED')
  }
  const mismatched = input()
  mismatched.sources.push({ url: 'https://example.com/second', title: 'Second', host: 'example.com', excerpt: 'Second evidence.' })
  mismatched.sections[0].citations = [2]
  assert.throws(() => composeResearchReport(mismatched), error => error.details.reason === 'RESEARCH_CITATION_MISMATCH')
  const inferred = input()
  delete inferred.sections[0].citations
  assert.deepEqual(composeResearchReport(inferred).sections[0].citations, [1])
})
