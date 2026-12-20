import { createHash, randomUUID } from 'node:crypto'
import { LocalHubError, assertKeys, assertId, publicJson } from '../contracts.mjs'
import { chunkDocument, MAX_DOCUMENT_BYTES } from './chunk.mjs'
import { createBM25Index } from './bm25.mjs'
import { embeddingVectors, cosineSimilarity, reciprocalRankFusion } from './hybrid.mjs'
import { createRetrievalStore, validateDocumentInput, MAX_CHUNKS } from './store.mjs'
import { citationFor, answerMessages } from './citations.mjs'

const invalid = () => { throw new LocalHubError('LH_INVALID_INPUT', 400) }
const inputKeys = ['id', 'title', 'sourceUri', 'text', 'metadata']
const searchKeys = ['query', 'topK', 'keywordWeight', 'vectorWeight', 'rerank']
const queues = new WeakMap()

function searchInput(input, { answer = false } = {}) {
  assertKeys(input, answer ? ['query', 'topK', 'model'] : searchKeys)
  if (typeof input.query !== 'string' || !input.query.trim() || input.query.length > 8000) invalid()
  const topK = input.topK ?? (answer ? 5 : 10)
  if (!Number.isSafeInteger(topK) || topK < 1 || topK > (answer ? 20 : 100)) invalid()
  if (input.model !== undefined) assertId(input.model)
  if (input.rerank !== undefined && typeof input.rerank !== 'boolean') invalid()
  for (const key of ['keywordWeight', 'vectorWeight']) if (input[key] !== undefined && (!Number.isFinite(input[key]) || input[key] < 0 || input[key] > 1000)) invalid()
  if ((input.keywordWeight ?? 1) + (input.vectorWeight ?? 1) === 0) invalid()
  return { ...input, topK }
}

function completionText(result) {
  if (typeof result === 'string') return result
  return result?.answer ?? result?.text ?? result?.choices?.[0]?.message?.content
}

function boundedRows(rows, build, limit = rows.length) {
  let count = Math.min(rows.length, limit)
  while (true) {
    try { return publicJson(build(rows.slice(0, count), count < rows.length)) }
    catch (error) {
      if (!(error instanceof LocalHubError) || error.code !== 'LH_PUBLIC_DATA_UNSAFE' || count === 0) throw error
      count = Math.floor(count / 2)
    }
  }
}

export function createRetrievalModule(ctx, options = {}) {
  const store = createRetrievalStore(ctx.store)
  if (options.embed !== undefined && typeof options.embed !== 'function' || options.chat !== undefined && typeof options.chat !== 'function') invalid()
  const embed = options.embed
  if (!queues.has(ctx.store)) queues.set(ctx.store, { pending: Promise.resolve() })
  const queue = queues.get(ctx.store)
  let closed = false, closing = null, pending = Promise.resolve(), index = null, indexedChunks = null
  const controller = new AbortController(), active = new Set()
  const capabilities = ['rag.hybrid', 'rag.citations'].map(id => ({ id, state: 'experimental', evidence: { level: 'TESTED' } }))
  const available = () => { if (closed || ctx.signal?.aborted) throw new LocalHubError('LH_CLOSED', 503) }
  function serial(action) {
    const operation = queue.pending.then(() => { available(); return action() })
    pending = operation.catch(() => {})
    queue.pending = pending
    return operation
  }
  function guarded(action) {
    return (input, explicitSignal) => {
      const operation = (async () => {
        const signal = AbortSignal.any([controller.signal, ...[ctx.signal, input?.signal, explicitSignal].filter(Boolean)])
        try { available(); signal.throwIfAborted(); const value = await action(input ?? {}, signal); signal.throwIfAborted(); return value }
        catch (error) {
          if (closed || ctx.signal?.aborted) throw new LocalHubError('LH_CLOSED', 503)
          if (signal.aborted || error?.name === 'AbortError') throw new LocalHubError('LH_CANCELLED', 499)
          if (error instanceof LocalHubError) throw error
          throw new LocalHubError('LH_OPERATION_FAILED', 500)
        }
      })()
      active.add(operation)
      operation.then(() => active.delete(operation), () => active.delete(operation))
      return operation
    }
  }
  async function vectors(texts, dimension, signal, inputType = 'passage') {
    const result = []
    let expected = dimension
    for (let offset = 0; offset < texts.length; offset += 64) {
      signal.throwIfAborted()
      const batch = texts.slice(offset, offset + 64)
      const values = embeddingVectors(await embed({ texts: batch, inputType, signal }), batch.length, expected)
      signal.throwIfAborted()
      expected ??= values[0]?.length ?? null
      result.push(...values)
    }
    return result
  }
  async function search(input, signal) {
    if (input.rerank === true) throw new LocalHubError('LH_NOT_SUPPORTED', 400)
    if (!embed && input.keywordWeight === 0) invalid()
    let state = await store.load()
    if (!state.chunks.length) return []
    let vectorHits = []
    if (embed && input.vectorWeight !== 0) {
      const missing = state.chunks.filter(chunk => !chunk.hasVector)
      const values = await vectors(missing.map(chunk => chunk.text), state.dimension, signal)
      const [queryVector] = await vectors([input.query], state.dimension ?? values[0]?.length, signal, 'query')
      if (missing.length) {
        const mapped = new Map(missing.map((chunk, position) => [chunk.chunkId, values[position]]))
        const chunks = state.chunks.map(chunk => mapped.has(chunk.chunkId) ? { ...chunk, vector: mapped.get(chunk.chunkId) } : chunk)
        state = await store.save(state.documents, chunks)
      }
      for await (const row of store.vectors()) {
        signal.throwIfAborted()
        vectorHits.push({ chunkId: row.chunkId, score: cosineSimilarity(queryVector, row.values) })
      }
      vectorHits.sort((left, right) => right.score - left.score || left.chunkId.localeCompare(right.chunkId))
    }
    if (indexedChunks !== state.chunks) { index = createBM25Index(state.chunks); indexedChunks = state.chunks }
    const keywordHits = index.search(input.query), keywords = new Map(keywordHits.map(hit => [hit.chunkId, hit.score]))
    const vectorScores = new Map(vectorHits.map(hit => [hit.chunkId, hit.score]))
    const chunks = new Map(state.chunks.map(chunk => [chunk.chunkId, chunk])), documents = new Map(state.documents.map(document => [document.id, document]))
    return reciprocalRankFusion(keywordHits, vectorHits, input).slice(0, input.topK).map(hit => {
      const chunk = chunks.get(hit.chunkId), document = documents.get(chunk.documentId)
      return { chunkId: chunk.chunkId, documentId: document.id, title: document.title, text: chunk.text, score: hit.score,
        keywordScore: keywords.get(chunk.chunkId) ?? 0, vectorScore: vectorScores.get(chunk.chunkId) ?? null, citation: citationFor(chunk, document) }
    })
  }
  async function answer(input, signal) {
    const parsed = searchInput(input, { answer: true })
    const runtime = ctx.providers?.runtime
    const runtimeChat = typeof runtime?.chat === 'function' ? runtime.chat.bind(runtime) : null
    const chat = options.chat ?? runtimeChat
      ?? (typeof ctx.providers?.chat === 'function' ? ctx.providers.chat.bind(ctx.providers) : null)
    if (!chat) throw new LocalHubError('LH_NOT_READY', 503)
    let model = parsed.model
    if (model === undefined && !options.chat && runtimeChat && typeof runtime.models === 'function') {
      try {
        const rows = await runtime.models()
        model = Array.isArray(rows) ? rows.find(row => typeof row?.id === 'string' && row.id)?.id : undefined
      } catch { /* The chat port reports a missing model explicitly below. */ }
    }
    const results = await serial(() => search(parsed, signal))
    if (!results.length) return { answer: 'No matching source excerpts were found.', citations: [], usedChunks: 0, results: [] }
    let streamed = ''
    const result = await chat({ ...(model === undefined ? {} : { model }), messages: answerMessages(parsed.query, results),
      stream: false, max_tokens: 8192, signal }, frame => {
      const content = frame?.type === 'text-delta' ? frame.text : frame?.choices?.[0]?.delta?.content
      if (typeof content === 'string') streamed += content
      if (streamed.length > 16000) throw new LocalHubError('LH_BODY_TOO_LARGE', 413)
    }, { signal })
    const text = completionText(result) ?? streamed
    if (typeof text !== 'string' || !text.trim()) throw new LocalHubError('LH_INTERRUPTED', 502)
    if (text.length > 16000) throw new LocalHubError('LH_BODY_TOO_LARGE', 413)
    const cited = new Set([...text.matchAll(/\[(\d+)\]/g)].map(match => Number(match[1])))
    if ([...cited].some(number => number < 1 || number > results.length)) throw new LocalHubError('LH_INTERRUPTED', 502)
    if (!cited.size) throw new LocalHubError('LH_INTERRUPTED', 502)
    const usage = result && typeof result === 'object' && result.usage && typeof result.usage === 'object' && !Array.isArray(result.usage)
      ? result.usage : undefined
    return {
      answer: text, citations: results.map(row => row.citation), usedChunks: results.length, results,
      ...(usage ? { usage } : {}),
    }
  }
  const hostSearch = guarded((input, signal) => {
    const parsed = searchInput(input)
    return serial(async () => boundedRows(await search(parsed, signal), (results, truncated) => ({
      results, ...(truncated ? { truncated: true } : {}),
    })))
  })
  const hostAnswer = guarded((input, signal) => answer(input, signal))
  const host = Object.freeze({ search: hostSearch, answer: hostAnswer })
  if (ctx.shared && typeof ctx.shared.set === 'function') ctx.shared.set('retrieval', host)
  return {
    id: 'retrieval', engines: [], capabilities,
    routes: [
      { method: 'POST', path: '/rag/documents', bodyKeys: inputKeys, maxBodyBytes: MAX_DOCUMENT_BYTES * 8,
        handle: guarded(({ body }, signal) => serial(async () => {
          assertKeys(body, inputKeys)
          const input = validateDocumentInput(body), id = input.id ?? randomUUID()
          const state = await store.load(), previous = state.documents.find(document => document.id === id)
          let chunks = chunkDocument({ ...input, id })
          const retained = state.chunks.filter(chunk => chunk.documentId !== id)
          if (retained.length + chunks.length > MAX_CHUNKS) invalid()
          const embedded = embed ? await vectors(chunks.map(chunk => chunk.text), state.dimension, signal) : null
          chunks = chunks.map((chunk, position) => ({ ...chunk, vector: embedded?.[position] ?? null }))
          const timestamp = new Date(ctx.clock?.() ?? Date.now()).toISOString()
          const document = { id, title: input.title, sourceUri: input.sourceUri, metadata: input.metadata, bytes: input.bytes,
            charLength: input.text.length, chunkCount: chunks.length, contentHash: createHash('sha256').update(input.text).digest('hex'),
            createdAt: previous?.createdAt ?? timestamp, updatedAt: timestamp }
          signal.throwIfAborted()
          await store.save([...state.documents.filter(row => row.id !== id), document], [...retained, ...chunks])
          return boundedRows(chunks.map(({ text, vector, ...chunk }) => chunk), (rows, truncated) => ({ document, chunks: rows,
            ...(truncated ? { totalChunks: chunks.length, truncated: true } : {}) }), 100)
        })) },
      { method: 'GET', path: '/rag/documents', handle: guarded(({ query }) => serial(async () => {
        const parameters = Object.fromEntries(query ?? [])
        assertKeys(parameters, ['limit', 'cursor'])
        if (parameters.limit !== undefined && !/^[1-9]\d{0,2}$/.test(parameters.limit)
          || parameters.cursor !== undefined && !/^(?:0|[1-9]\d{0,5})$/.test(parameters.cursor)) invalid()
        const limit = Number(parameters.limit ?? 100), cursor = Number(parameters.cursor ?? 0)
        if (limit > 100) invalid()
        const documents = (await store.load()).documents
        if (cursor > documents.length) invalid()
        const page = documents.slice(cursor, cursor + limit)
        return boundedRows(page, rows => ({ documents: rows, total: documents.length,
          nextCursor: cursor + rows.length < documents.length ? String(cursor + rows.length) : null }))
      })) },
      { method: 'DELETE', path: '/rag/documents/:id', bodyKeys: [], handle: guarded(({ params, body }) => serial(async () => {
        if (body !== undefined && body !== null) assertKeys(body, [])
        const id = params?.id
        if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/.test(id) || id.includes('..')) invalid()
        const state = await store.load()
        if (!state.documents.some(document => document.id === id)) throw new LocalHubError('LH_NOT_FOUND', 404)
        await store.save(state.documents.filter(document => document.id !== id), state.chunks.filter(chunk => chunk.documentId !== id))
        return { deleted: true }
      })) },
      { method: 'POST', path: '/rag/search', bodyKeys: searchKeys, handle: guarded(({ body }, signal) => {
        const input = searchInput(body)
        return serial(async () => boundedRows(await search(input, signal), (results, truncated) => ({ results, ...(truncated ? { truncated: true } : {}) })))
      }) },
      { method: 'POST', path: '/rag/answer', bodyKeys: ['query', 'topK', 'model'], handle: guarded(async ({ body }, signal) => {
        return answer(body, signal)
      }) },
    ],
    async snapshot() {
      available()
      return serial(async () => {
        const state = await store.load()
        return { state: 'ready', documents: state.documents.length, chunks: state.chunks.length, vectorEnabled: Boolean(embed),
          vectorDimension: state.dimension, rerankSupported: false }
      })
    },
    close() {
      if (closing) return closing
      closed = true
      if (ctx.shared && typeof ctx.shared.delete === 'function') {
        try { if (ctx.shared.get('retrieval') === host) ctx.shared.delete('retrieval') } catch { /* optional */ }
      }
      controller.abort()
      closing = Promise.allSettled([...active, pending]).then(() => {})
      return closing
    },
  }
}
