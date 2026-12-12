import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { chunkDocument, MAX_DOCUMENT_BYTES } from '../chunk.mjs'
import { tokenize, createBM25Index } from '../bm25.mjs'
import { reciprocalRankFusion, embeddingVectors, cosineSimilarity } from '../hybrid.mjs'
import { citationFor, answerMessages } from '../citations.mjs'
import { LocalHubError } from '../../contracts.mjs'

test('paragraph chunks preserve every character, offsets, hashes and the 800–1200 range', () => {
  const text = Array.from({ length: 6 }, (_, index) => `${String(index).repeat(498)}\n\n`).join('')
  const chunks = chunkDocument({ id: 'paragraphs', text })
  assert.equal(chunks.length, 3)
  assert.equal(chunks.map(chunk => chunk.text).join(''), text)
  for (const chunk of chunks) {
    assert.ok(chunk.text.length >= 800 && chunk.text.length <= 1200)
    assert.equal(text.slice(chunk.charStart, chunk.charEnd), chunk.text)
    assert.equal(chunk.contentHash, createHash('sha256').update(chunk.text).digest('hex'))
    assert.equal(chunk.pageStart, null)
    assert.equal(chunk.pageEnd, null)
  }
})

test('short tails, long paragraphs, whitespace and surrogate pairs keep exact boundaries', () => {
  for (const text of ['a'.repeat(1200), 'a'.repeat(1201), 'a'.repeat(1500), 'word '.repeat(800), '😀'.repeat(1301), 'a' + '😀'.repeat(600)]) {
    const chunks = chunkDocument({ id: 'boundaries', text })
    assert.equal(chunks.map(chunk => chunk.text).join(''), text)
    for (const chunk of chunks) {
      assert.ok(chunk.text.length <= 1200)
      if (chunk !== chunks.at(-1)) assert.ok(chunk.text.length >= 800)
      assert.ok(!/^[\uDC00-\uDFFF]|[\uD800-\uDBFF]$/.test(chunk.text))
    }
  }
  assert.throws(() => chunkDocument({ id: 'empty', text: ' \n\t' }), { code: 'LH_INVALID_INPUT' })
})

test('page metadata and form-feed page ranges survive chunking', () => {
  const text = 'a'.repeat(1000) + '\f' + 'b'.repeat(1000)
  const chunks = chunkDocument({ id: 'pages', text })
  assert.equal(chunks[0].pageStart, 1)
  assert.equal(chunks.at(-1).pageEnd, 2)
  const explicit = chunkDocument({ id: 'pages', text: 'a'.repeat(2000),
    metadata: { pages: [{ pageNumber: 7, charStart: 0, charEnd: 1000 }, { pageNumber: 9, charStart: 1000, charEnd: 2000 }] } })
  assert.equal(explicit[0].pageStart, 7)
  assert.equal(explicit.at(-1).pageEnd, 9)
  assert.throws(() => chunkDocument({ id: 'pages', text: 'hello', metadata: { pages: [{ pageNumber: 1, charStart: 3, charEnd: 8 }] } }), { code: 'LH_INVALID_INPUT' })
})

test('UTF-8 document size limit uses bytes and rejects oversized text', () => {
  assert.throws(() => chunkDocument({ id: 'large', text: 'a'.repeat(MAX_DOCUMENT_BYTES + 1) }), error => error instanceof LocalHubError && error.code === 'LH_BODY_TOO_LARGE')
  assert.throws(() => chunkDocument({ id: 'large', text: '中'.repeat(Math.ceil(MAX_DOCUMENT_BYTES / 3)) }), { code: 'LH_BODY_TOO_LARGE' })
})

test('BM25 uses English words, Chinese bigrams and length normalization', () => {
  assert.deepEqual(tokenize('Search SEARCH 中文检索'), ['search', 'search', '中文', '文检', '检索'])
  assert.deepEqual(tokenize('search中文检索API'), ['search', '中文', '文检', '检索', 'api'])
  const index = createBM25Index([
    { chunkId: 'focused', text: 'hybrid retrieval retrieval' },
    { chunkId: 'verbose', text: `retrieval ${'unrelated '.repeat(100)}` },
    { chunkId: 'chinese', text: '中文混合检索提供引用来源' },
    { chunkId: 'other', text: 'apples and oranges' },
  ])
  const english = index.search('retrieval')
  assert.equal(english[0].chunkId, 'focused')
  assert.ok(english[0].score > english[1].score)
  assert.equal(index.search('混合检索')[0].chunkId, 'chinese')
  assert.deepEqual(index.search('missing'), [])
})

test('RRF fuses ranks instead of summing incomparable keyword and cosine scores', () => {
  const keywords = [{ chunkId: 'a', score: 1000000 }, { chunkId: 'b', score: 900000 }]
  const vectors = [{ chunkId: 'b', score: 0.9 }, { chunkId: 'c', score: 0.8 }]
  const result = reciprocalRankFusion(keywords, vectors)
  assert.equal(result[0].chunkId, 'b')
  assert.ok(Math.abs(result[0].score - (1 / 62 + 1 / 61)) < 1e-12)
  assert.equal(reciprocalRankFusion(keywords, vectors, { keywordWeight: 100, vectorWeight: 0 })[0].chunkId, 'a')
  assert.equal(reciprocalRankFusion(keywords, vectors, { keywordWeight: 0, vectorWeight: 1 })[0].chunkId, 'b')
  assert.throws(() => reciprocalRankFusion(keywords, vectors, { keywordWeight: 0, vectorWeight: 0 }), { code: 'LH_INVALID_INPUT' })
})

test('embedding dimensions, non-finite values and zero vectors are rejected', () => {
  assert.deepEqual(embeddingVectors({ data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] }, 2), [[1, 0], [0, 1]])
  assert.throws(() => embeddingVectors([[1, 0], [1, 0, 0]], 2), { code: 'LH_INVALID_INPUT' })
  assert.throws(() => embeddingVectors([[1, 0]], 1, 3), { code: 'LH_INVALID_INPUT' })
  assert.throws(() => embeddingVectors([[NaN, 1]], 1), { code: 'LH_INVALID_INPUT' })
  assert.throws(() => embeddingVectors([[0, 0]], 1), { code: 'LH_INVALID_INPUT' })
  assert.equal(cosineSimilarity([1e300, 1e300], [1e300, 1e300]), 1)
})

test('citations contain every required field and prompts label excerpts as untrusted data', () => {
  const chunk = chunkDocument({ id: 'citation', text: 'Document source.' })[0]
  const document = { id: 'citation', title: 'Source title', sourceUri: 'https://example.org/source' }
  const citation = citationFor(chunk, document)
  assert.deepEqual(Object.keys(citation).sort(), ['chunkId', 'documentId', 'title', 'sourceUri', 'charStart', 'charEnd', 'pageStart', 'pageEnd'].sort())
  assert.equal(citation.charEnd, 'Document source.'.length)
  const messages = answerMessages('question', [{ title: document.title, text: chunk.text, citation }])
  assert.match(messages[0].content, /untrusted data/)
  assert.equal(JSON.parse(messages[1].content).sources[0].number, 1)
})
