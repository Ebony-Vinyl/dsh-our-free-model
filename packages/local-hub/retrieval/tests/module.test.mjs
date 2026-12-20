import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import fs from 'node:fs/promises'
import path from 'node:path'
import { openHubStore } from '../../store.mjs'
import { createRegistry } from '../../registry.mjs'
import { createHubApi, API_PREFIX } from '../../api.mjs'
import { publicJson } from '../../contracts.mjs'
import { removeOwned } from '../../../../src/plugin-platform/helpers/filesystem.mjs'
import { createRetrievalModule } from '../index.mjs'
import { createRetrievalStore, MAX_CHUNKS } from '../store.mjs'
import { chunkDocument, MAX_DOCUMENT_BYTES } from '../chunk.mjs'

async function fixture(t, options = {}, context = {}) {
  const root = path.join(import.meta.dirname, '.module-test-data')
  await fs.mkdir(root, { recursive: true })
  const directory = await fs.mkdtemp(path.join(root, 'ofm-retrieval-'))
  const store = await openHubStore({ dataDir: directory })
  const controller = new AbortController()
  const ctx = { dataDir: directory, store, signal: controller.signal, clock: () => Date.now(), shared: new Map(), ...context }
  const module = createRetrievalModule(ctx, options)
  t.after(async () => {
    await module.close(); await store.close(); await removeOwned(root, directory)
    await fs.rmdir(root).catch(error => { if (!['ENOTEMPTY', 'ENOENT'].includes(error.code)) throw error })
  })
  const call = (method, route, body, params) => module.routes.find(row => row.method === method && row.path === route).handle({ body, params })
  return { directory, store, ctx, module, call }
}

async function listen(t, handle) {
  const server = http.createServer(handle)
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve) })
  t.after(async () => { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)) })
  return `http://127.0.0.1:${server.address().port}`
}

async function bodyOf(req) {
  const chunks = []
  for await (const chunk of req) chunks.push(chunk)
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

function termVector(text) {
  const words = text.toLowerCase().match(/[a-z]+/g) ?? []
  const vocabulary = [['ocean', 'sea', 'fish', 'water', 'marine', 'habitat'], ['code', 'software', 'bug', 'compiler'], ['fruit', 'apple', 'pear']]
  const values = vocabulary.map(terms => words.filter(word => terms.includes(word)).length)
  return values.some(Boolean) ? values : [0, 0, 1]
}

test('module advertises experimental capabilities and exact route contracts', async t => {
  const f = await fixture(t)
  assert.equal(f.module.id, 'retrieval')
  assert.deepEqual(f.module.engines, [])
  assert.deepEqual(f.module.capabilities.map(row => [row.id, row.state, row.evidence.level]), [
    ['rag.hybrid', 'experimental', 'TESTED'], ['rag.citations', 'experimental', 'TESTED'],
  ])
  assert.deepEqual(f.module.routes.find(row => row.path === '/rag/documents' && row.method === 'POST').bodyKeys, ['id', 'title', 'sourceUri', 'text', 'metadata'])
  assert.deepEqual(f.module.routes.find(row => row.method === 'DELETE').bodyKeys, [])
  assert.equal((await f.module.snapshot()).chunks, 0)
})

test('registers the retrieval host port used by workflow knowledge nodes and removes it on close', async t => {
  const f = await fixture(t)
  const host = f.ctx.shared.get('retrieval')
  assert.equal(typeof host?.search, 'function')
  assert.equal(typeof host?.answer, 'function')
  await f.call('POST', '/rag/documents', { id: 'host-doc', title: 'Host manual', text: 'Workflow knowledge searches this document.' })
  const result = await host.search({ query: 'knowledge', topK: 3 }, new AbortController().signal)
  assert.equal(result.results[0].documentId, 'host-doc')
  await f.module.close()
  assert.equal(f.ctx.shared.has('retrieval'), false)
})

test('documents can be added, replaced, searched, restarted and deleted with complete citations', async t => {
  const f = await fixture(t)
  const added = await f.call('POST', '/rag/documents', { id: 'manual', title: 'User manual', sourceUri: 'https://example.org/manual',
    text: 'Hybrid retrieval provides traceable citations.', metadata: { category: 'manual' } })
  assert.equal(added.chunks.length, 1)
  assert.equal(added.document.chunkCount, 1)
  assert.ok(!('text' in added.document))
  assert.ok(!('text' in added.chunks[0]))
  assert.ok(!('vector' in added.chunks[0]))
  const result = await f.call('POST', '/rag/search', { query: 'retrieval' })
  assert.equal(result.results[0].documentId, 'manual')
  assert.equal(result.results[0].vectorScore, null)
  assert.deepEqual(Object.keys(result.results[0].citation).sort(), ['chunkId', 'documentId', 'title', 'sourceUri', 'charStart', 'charEnd', 'pageStart', 'pageEnd'].sort())
  publicJson(result)
  const replacement = await f.call('POST', '/rag/documents', { id: 'manual', title: 'Revised manual', text: 'The revised guide covers updated features.' })
  assert.equal(replacement.document.createdAt, added.document.createdAt)
  assert.deepEqual((await f.call('POST', '/rag/search', { query: 'retrieval' })).results, [])
  await f.module.close()
  const reopened = createRetrievalModule(f.ctx)
  t.after(() => reopened.close())
  const documents = await reopened.routes.find(route => route.method === 'GET').handle({})
  assert.equal(documents.documents[0].title, 'Revised manual')
  assert.deepEqual(await reopened.routes.find(route => route.method === 'DELETE').handle({ params: { id: 'manual' }, body: {} }), { deleted: true })
  assert.equal((await reopened.snapshot()).chunks, 0)
  await assert.rejects(reopened.routes.find(route => route.method === 'DELETE').handle({ params: { id: 'manual' }, body: {} }), { code: 'LH_NOT_FOUND' })
})

test('document and aggregate chunk limits reject before writes; invalid search and unavailable ports fail explicitly', async t => {
  const f = await fixture(t)
  await assert.rejects(f.call('POST', '/rag/documents', { id: 'large', text: 'a'.repeat(MAX_DOCUMENT_BYTES + 1) }), { code: 'LH_BODY_TOO_LARGE' })
  await assert.rejects(createRetrievalStore(f.store).save([], Array(MAX_CHUNKS + 1).fill(null)), { code: 'LH_INVALID_INPUT' })
  assert.equal((await f.call('GET', '/rag/documents')).documents.length, 0)
  for (const input of [{ query: '' }, { query: 'test', topK: 101 }, { query: 'test', keywordWeight: -1 }, { query: 'test', keywordWeight: 0, vectorWeight: 0 }]) {
    await assert.rejects(f.call('POST', '/rag/search', input), { code: 'LH_INVALID_INPUT' })
  }
  await assert.rejects(f.call('POST', '/rag/search', { query: 'test', rerank: true }), { code: 'LH_NOT_SUPPORTED' })
  await assert.rejects(f.call('POST', '/rag/answer', { query: 'test' }), { code: 'LH_NOT_READY' })
  await f.module.close()
  await assert.rejects(f.call('GET', '/rag/documents'), { code: 'LH_CLOSED' })
})

test('a maximum-size document persists in publicJson-safe text shards and repairs a stale document index', async t => {
  const f = await fixture(t)
  const text = 'a'.repeat(MAX_DOCUMENT_BYTES)
  const added = await f.call('POST', '/rag/documents', { id: 'maximum', title: 'Maximum size', text })
  assert.ok(added.document.chunkCount > 2000)
  assert.equal(added.truncated, true)
  assert.equal(added.totalChunks, added.document.chunkCount)
  assert.equal(added.chunks.length, 100)
  publicJson(added)
  const manifest = await f.store.read('retrieval', 'chunks.json')
  assert.ok(manifest.chunkParts.length > 0)
  assert.ok(!('chunks' in manifest))
  await f.store.write('retrieval', 'documents.json', { version: 1, revision: 0, documentParts: [] })
  await f.module.close()
  const reopened = createRetrievalModule(f.ctx)
  t.after(() => reopened.close())
  assert.equal((await reopened.snapshot()).chunks, added.document.chunkCount)
  assert.equal((await f.store.read('retrieval', 'documents.json')).revision, manifest.revision)
})

test('real HTTP embedding and management servers exercise vector retrieval, persistence, weighted RRF and dimension rejection', async t => {
  let dimension = 3, requests = 0
  const embeddingUrl = await listen(t, async (req, res) => {
    const body = await bodyOf(req)
    requests++
    const vectors = body.texts.map(text => termVector(text).slice(0, dimension))
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ vectors }))
  })
  const embed = async ({ texts, signal }) => {
    const response = await fetch(embeddingUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ texts }), signal })
    return response.json()
  }
  const f = await fixture(t, { embed })
  const registry = await createRegistry(f.ctx, { factories: [() => f.module] })
  const api = createHubApi({ ctx: f.ctx, registry, status: async () => ({}) })
  const managementUrl = await listen(t, (req, res) => { void api(req, res, { authenticated: true, privileged: true }) })
  const request = async (route, body) => {
    const response = await fetch(managementUrl + API_PREFIX + route, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
    return { status: response.status, data: await response.json() }
  }
  assert.equal((await request('/rag/documents', { id: 'sea', title: 'Aquatic guide', text: 'Ocean sea fish water.' })).status, 200)
  assert.equal((await request('/rag/documents', { id: 'compiler', text: 'Software code bug compiler.' })).status, 200)
  const semantic = await request('/rag/search', { query: 'marine habitat', topK: 2 })
  assert.equal(semantic.status, 200)
  assert.equal(semantic.data.results[0].documentId, 'sea')
  assert.equal(semantic.data.results[0].keywordScore, 0)
  assert.equal(semantic.data.results[0].vectorScore, 1)
  const keywords = await request('/rag/search', { query: 'compiler', keywordWeight: 1, vectorWeight: 0 })
  assert.equal(keywords.data.results[0].documentId, 'compiler')
  assert.equal(keywords.data.results[0].vectorScore, null)
  const vectorFiles = (await fs.readdir(path.join(f.store.dataDir, 'retrieval'))).filter(name => name.startsWith('vectors-'))
  assert.ok(vectorFiles.length > 0)
  for (const file of vectorFiles) {
    const data = await f.store.read('retrieval', file)
    assert.ok(data.records.every(row => Array.isArray(row.values) && !('text' in row)))
  }
  dimension = 2
  const mismatch = await request('/rag/documents', { id: 'bad-dimension', text: 'Apple fruit.' })
  assert.equal(mismatch.status, 400)
  assert.equal(mismatch.data.error.code, 'LH_INVALID_INPUT')
  assert.equal((await f.module.snapshot()).documents, 2)
  const queryMismatch = await request('/rag/search', { query: 'marine' })
  assert.equal(queryMismatch.data.error.code, 'LH_INVALID_INPUT')
  dimension = 3
  await f.module.close()
  const reopened = createRetrievalModule(f.ctx, { embed })
  t.after(() => reopened.close())
  const persisted = await reopened.routes.find(route => route.path === '/rag/search').handle({ body: { query: 'marine', keywordWeight: 0 } })
  assert.equal(persisted.results[0].documentId, 'sea')
  assert.ok(requests >= 6)
})

test('answer generation calls a real HTTP chat port and returns source-number citations', async t => {
  const chatUrl = await listen(t, async (req, res) => {
    const request = await bodyOf(req), prompt = JSON.parse(request.messages[1].content)
    assert.equal(request.model, 'local-model')
    assert.equal(prompt.sources[0].number, 1)
    res.writeHead(200, { 'content-type': 'application/json' })
    const content = prompt.question.includes('invalid') ? 'Unsupported source [999].'
      : prompt.question.includes('uncited') ? 'A statement without source numbers.' : `${prompt.sources[0].text} [1]`
    res.end(JSON.stringify({ choices: [{ message: { content } }] }))
  })
  const f = await fixture(t, { chat: async ({ signal, ...request }) => {
    const response = await fetch(chatUrl, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(request), signal })
    return response.json()
  } })
  await f.call('POST', '/rag/documents', { id: 'answer', title: 'Knowledge', text: 'Hybrid search uses reciprocal rank fusion.' })
  const result = await f.call('POST', '/rag/answer', { query: 'hybrid search', model: 'local-model' })
  assert.match(result.answer, /\[1\]/)
  assert.equal(result.usedChunks, 1)
  assert.equal(result.citations[0].documentId, 'answer')
  publicJson(result)
  await assert.rejects(f.call('POST', '/rag/answer', { query: 'hybrid invalid', model: 'local-model' }), { code: 'LH_INTERRUPTED' })
  await assert.rejects(f.call('POST', '/rag/answer', { query: 'hybrid uncited', model: 'local-model' }), { code: 'LH_INTERRUPTED' })
})

test('workflow answer uses the runtime chat port and resolves a default model when omitted', async t => {
  let seen
  const f = await fixture(t, {}, { providers: { runtime: {
    models: async () => [{ id: 'runtime-default' }],
    chat: async (request, onChunk) => {
      seen = request
      onChunk?.({ type: 'text-delta', text: 'Runtime answer [1].' })
      return { text: 'Runtime answer [1].', usage: { total_tokens: 4 } }
    },
  } } })
  await f.call('POST', '/rag/documents', { id: 'runtime', title: 'Runtime guide', text: 'Workflow knowledge uses the runtime chat port.' })
  const host = f.ctx.shared.get('retrieval')
  const result = await host.answer({ query: 'runtime chat', topK: 3 }, new AbortController().signal)
  assert.equal(seen?.model, 'runtime-default')
  assert.match(result.answer, /\[1\]/)
  assert.equal(result.usedChunks, 1)
  assert.equal(result.citations[0].documentId, 'runtime')
  assert.equal(result.results[0].documentId, 'runtime')
  assert.deepEqual(result.usage, { total_tokens: 4 })
})

test('document pages remain within the public DTO budget and concurrent uploads retain every write', async t => {
  const f = await fixture(t)
  const chunks = [], documents = [], timestamp = new Date().toISOString()
  for (let position = 0; position < 103; position++) {
    const id = `page-${position}`, text = `Searchable reference number ${position}.`, chunk = chunkDocument({ id, text })[0]
    chunks.push({ ...chunk, vector: null })
    documents.push({ id, title: id, sourceUri: null, metadata: {}, bytes: Buffer.byteLength(text), charLength: text.length,
      chunkCount: 1, contentHash: chunk.contentHash, createdAt: timestamp, updatedAt: timestamp })
  }
  await createRetrievalStore(f.store).save(documents, chunks)
  const first = await f.module.routes.find(route => route.method === 'GET').handle({ query: new URLSearchParams() })
  assert.equal(first.documents.length, 100)
  assert.equal(first.total, 103)
  assert.equal(first.nextCursor, '100')
  publicJson(first)
  const second = await f.module.routes.find(route => route.method === 'GET').handle({ query: new URLSearchParams({ cursor: first.nextCursor }) })
  assert.equal(second.documents.length, 3)
  assert.equal(second.nextCursor, null)
  await Promise.all(['one', 'two', 'three'].map(id => f.call('POST', '/rag/documents', { id, text: `Concurrent document ${id}.` })))
  assert.equal((await f.module.snapshot()).documents, 106)
})

test('8192-dimensional vectors use separate bounded shards and updates do not retain duplicate vector hits', async t => {
  const embeddingUrl = await listen(t, async (req, res) => {
    const request = await bodyOf(req)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ vectors: request.texts.map(text => {
      const values = Array(8192).fill(0)
      for (const [index, value] of termVector(text).entries()) values[index] = value
      return values
    }) }))
  })
  const embed = async ({ texts, signal }) => (await fetch(embeddingUrl, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ texts }), signal })).json()
  const f = await fixture(t, { embed })
  const text = `${'Ocean sea fish water. '.repeat(70)}\n\n${'Software code compiler. '.repeat(70)}`
  await f.call('POST', '/rag/documents', { id: 'wide', text })
  await f.call('POST', '/rag/documents', { id: 'wide', text })
  const results = await f.call('POST', '/rag/search', { query: 'marine habitat' })
  assert.equal(new Set(results.results.map(row => row.chunkId)).size, results.results.length)
  assert.equal((await f.module.snapshot()).vectorDimension, 8192)
  const manifest = await f.store.read('retrieval', 'chunks.json')
  for (const name of manifest.vectorParts) {
    const part = await f.store.read('retrieval', name)
    for (const descriptor of part.files) {
      const shard = await f.store.read('retrieval', descriptor.name)
      assert.equal(shard.records.length, 1)
      assert.equal(shard.records[0].values.length, 8192)
      assert.ok(!('text' in shard.records[0]))
      publicJson(shard, { maxBytes: 512 * 1024 })
    }
  }
  await f.module.close()
  const reopened = createRetrievalModule(f.ctx, { embed })
  t.after(() => reopened.close())
  const persisted = await reopened.routes.find(route => route.path === '/rag/search').handle({ body: { query: 'marine habitat' } })
  assert.equal(persisted.results[0].documentId, 'wide')
  await reopened.routes.find(route => route.method === 'DELETE').handle({ params: { id: 'wide' }, body: {} })
  assert.equal((await reopened.snapshot()).vectorDimension, null)
})

test('a keyword-only corpus acquires embeddings through a real HTTP port when vectors become available', async t => {
  const embeddingUrl = await listen(t, async (req, res) => {
    const request = await bodyOf(req)
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ vectors: request.texts.map(termVector) }))
  })
  const f = await fixture(t)
  await f.call('POST', '/rag/documents', { id: 'upgrade', text: 'Ocean sea fish water.' })
  await f.module.close()
  const reopened = createRetrievalModule(f.ctx, { embed: async ({ texts, signal }) => (await fetch(embeddingUrl, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ texts }), signal })).json() })
  t.after(() => reopened.close())
  const result = await reopened.routes.find(route => route.path === '/rag/search').handle({ body: { query: 'marine habitat' } })
  assert.equal(result.results[0].documentId, 'upgrade')
  assert.equal(result.results[0].vectorScore, 1)
  assert.equal((await reopened.snapshot()).vectorDimension, 3)
})

test('hard-linked storage files are rejected by the existing boundary authority', async t => {
  const f = await fixture(t)
  await f.call('POST', '/rag/documents', { id: 'protected', text: 'Protected storage boundary.' })
  await f.module.close()
  const original = path.join(f.store.dataDir, 'retrieval', 'chunks.json'), duplicate = path.join(f.directory, 'manifest-copy.json')
  await fs.copyFile(original, duplicate)
  await fs.unlink(original)
  await fs.link(duplicate, original)
  const reopened = createRetrievalModule(f.ctx)
  await assert.rejects(reopened.snapshot(), { code: 'LH_STORAGE_UNSAFE' })
  await reopened.close()
  await fs.unlink(original)
  await fs.unlink(duplicate)
})
