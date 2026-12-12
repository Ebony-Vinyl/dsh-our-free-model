import test from 'node:test'
import assert from 'node:assert/strict'
import { performance } from 'node:perf_hooks'
import { LocalHubError } from '../../contracts.mjs'
import { extractResearchPage, RESEARCH_PARSE_LIMITS } from '../extract.mjs'
import { MAX_PAGE_BYTES } from '../fetch.mjs'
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

const extractHtml = text => extractResearchPage({ url: 'https://example.com', contentType: 'text/html', title: 'Fallback', text })

test('HTML scanning retains headings, quoted attributes and safe text around excluded blocks', () => {
  const page = extractHtml(`<!doctype html><html><head><title>A &amp; B &#169;</title></head><body>
    <!-- <title>COMMENT_NOISE</title><p>COMMENT_NOISE</p> -->
    <h1 data-label="a > b">Heading &lt;one&gt;</h1><p>Page &#50; &mdash; evidence.</p>
    <script>const noise = '<title>SCRIPT_NOISE</title><nav>NOISE';</SCRIPT>
    <style>STYLE_NOISE { content: '<p>NOISE'; }</style><noscript>NOSCRIPT_NOISE</noscript>
    <template>TEMPLATE_NOISE<template>NESTED_NOISE</template>TAIL_NOISE</template>
    <nav>NAV_NOISE<aside>ASIDE_NOISE</nav><footer>FOOTER_NOISE</footer><form>FORM_NOISE</form><svg>SVG_NOISE</svg>
    <p>Final &quot;finding&quot; &unknown; &#x1f680;.</p></body></html>`)
  assert.equal(page.title, 'A & B ©')
  assert.deepEqual(page.paragraphs, [
    { index: 1, text: 'Heading <one>' },
    { index: 2, text: 'Page 2 — evidence.' },
    { index: 3, text: 'Final "finding" &unknown; 🚀.' },
  ])
  assert.deepEqual(page.passages[0].paragraphs, [1, 2, 3])
  assert.equal(page.passages[0].paragraphStart, 1)
  assert.equal(page.passages[0].paragraphEnd, 3)
  assert.doesNotMatch(JSON.stringify(page), /NOISE/)
})

test('512 KiB tag-dense unclosed exclusion blocks finish within 2000 ms and never expose their contents', t => {
  const size = 512 * 1024
  for (const name of ['script', 'style', 'noscript', 'template']) {
    const prefix = '<h1>Safe heading</h1><p>Safe evidence.</p>'
    const payload = `<${name}>SCRIPT_NOISE<title>SCRIPT_TITLE_NOISE</title>`
    const text = prefix + payload.repeat(Math.ceil((size - prefix.length) / payload.length)).slice(0, size - prefix.length)
    assert.equal(Buffer.byteLength(text), size)
    const start = performance.now()
    const page = extractHtml(text)
    const elapsed = performance.now() - start
    t.diagnostic(`${name}: ${size} bytes extracted in ${elapsed.toFixed(2)} ms (limit 2000 ms)`)
    assert.ok(elapsed < 2000, `${name}: ${elapsed.toFixed(2)} ms exceeded the parsing time budget`)
    assert.deepEqual(page.paragraphs.map(value => value.text), ['Safe heading', 'Safe evidence.'])
    assert.equal(page.title, 'Fallback')
    assert.doesNotMatch(JSON.stringify(page), /NOISE/)
  }
})

test('unfinished tags, comments and raw-block closing lookalikes discard the unsafe remainder', () => {
  for (const tail of [
    '<script>SCRIPT_NOISE</scripture><p>NOISE</p>',
    '<script/>SCRIPT_NOISE',
    '<style>STYLE_NOISE</style:fake><p>NOISE</p>',
    '<noscript>NOSCRIPT_NOISE</noscript-fake><p>NOISE</p>',
    '<!-- COMMENT_NOISE<p>NOISE</p>',
    '<div data-value="ATTRIBUTE_NOISE><p>NOISE</p>',
    '<head><template></head>TEMPLATE_NOISE',
    '<nav><template></nav>TEMPLATE_NOISE',
    '<script'.repeat(65536) + 'NOISE',
    '<title>'.repeat(65536) + 'TITLE_NOISE',
  ]) {
    const page = extractHtml('<p>Safe prefix.</p>' + tail)
    assert.deepEqual(page.paragraphs, [{ index: 1, text: 'Safe prefix.' }])
    assert.equal(page.title, 'Fallback')
    assert.doesNotMatch(JSON.stringify(page), /NOISE/)
  }
})

test('tag count and cumulative markup budgets stop at an already extracted safe prefix', () => {
  const prefix = '<p>Safe prefix.</p>'
  const largeTag = `<div data-value="${'x'.repeat(4096)}"></div>`
  for (const tail of [
    '<i>'.repeat(RESEARCH_PARSE_LIMITS.tags) + '<p>OVER_BUDGET</p>',
    largeTag.repeat(Math.ceil(RESEARCH_PARSE_LIMITS.tagChars / largeTag.length)) + '<p>OVER_BUDGET</p>',
    `<div data-value="${'x'.repeat(RESEARCH_PARSE_LIMITS.tagChars)}">OVER_BUDGET</div>`,
  ]) {
    assert.ok(Buffer.byteLength(prefix + tail) <= MAX_PAGE_BYTES)
    const page = extractHtml(prefix + tail)
    assert.deepEqual(page.paragraphs, [{ index: 1, text: 'Safe prefix.' }])
    assert.doesNotMatch(JSON.stringify(page), /OVER_BUDGET/)
  }
})

test('raw excluded text budget stops oversized unclosed blocks safely', () => {
  const prefix = '<p>Safe prefix.</p>'
  const text = prefix + '<script>' + 'SCRIPT_NOISE'.repeat(Math.ceil(RESEARCH_PARSE_LIMITS.rawChars / 12))
  assert.ok(Buffer.byteLength(text) <= MAX_PAGE_BYTES)
  const page = extractHtml(text)
  assert.deepEqual(page.paragraphs, [{ index: 1, text: 'Safe prefix.' }])
  assert.doesNotMatch(JSON.stringify(page), /SCRIPT_NOISE/)
})

test('output and title budgets bound HTML and plain text while retaining passage numbering', () => {
  for (const contentType of ['text/html', 'text/plain']) {
    const page = extractResearchPage({ url: 'https://example.com', contentType, title: 't'.repeat(10000),
      text: 'x'.repeat(RESEARCH_PARSE_LIMITS.outputChars) + 'OVER_BUDGET' })
    assert.equal(page.title.length, 300)
    assert.equal(page.paragraphs.length, 1)
    assert.equal(page.paragraphs[0].text.length, RESEARCH_PARSE_LIMITS.outputChars)
    assert.equal(page.passages.map(value => value.text).join('').length, RESEARCH_PARSE_LIMITS.outputChars)
    assert.ok(page.passages.every(value => value.text.length <= 1200 && value.paragraphStart === 1 && value.paragraphEnd === 1))
    assert.doesNotMatch(JSON.stringify(page), /OVER_BUDGET/)
  }
  const title = extractHtml(`<head><title>${' '.repeat(RESEARCH_PARSE_LIMITS.titleChars)}OVER_BUDGET</title></head><p>Evidence.</p>`)
  assert.equal(title.title, '')
  assert.equal(title.paragraphs[0].text, 'Evidence.')
  const entities = extractHtml('<p>&constructor; &amp; &#x1f680;</p>')
  assert.equal(entities.paragraphs[0].text, '&constructor; & 🚀')
  const nestedTitle = extractHtml('<head><title>Safe <template>TITLE_NOISE</template> title</title></head><p>Evidence.</p>')
  assert.equal(nestedTitle.title, 'Safe title')
})

test('deep excluded stacks tolerate unmatched and ancestor closing tags without leaking content', () => {
  const page = extractHtml('<p>Before.</p>' + '<nav>'.repeat(4096) + '</aside>'.repeat(4096)
    + 'NAV_NOISE<aside>ASIDE_NOISE</nav>' + '</nav>'.repeat(4095) + '<p>After.</p>')
  assert.deepEqual(page.paragraphs, [{ index: 1, text: 'Before.' }, { index: 2, text: 'After.' }])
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
