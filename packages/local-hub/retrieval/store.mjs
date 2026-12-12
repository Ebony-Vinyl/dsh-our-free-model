import path from 'node:path'
import fs from 'node:fs/promises'
import { createHash, randomUUID } from 'node:crypto'
import { boundary } from '../../../src/plugin-platform/helpers/filesystem.mjs'
import { LocalHubError, isRecord, publicJson } from '../contracts.mjs'
import { MAX_DOCUMENT_BYTES, MAX_CHUNK_CHARS } from './chunk.mjs'
import { validateVector } from './hybrid.mjs'

export const MAX_CHUNKS = 20000
const invalid = () => { throw new LocalHubError('LH_INVALID_INPUT', 400) }
const storageFailure = error => {
  if (error instanceof LocalHubError) return error
  return new LocalHubError(['HELPER_FILE_BOUNDARY', 'HELPER_STORAGE_UNSAFE'].includes(error?.code) ? 'LH_STORAGE_UNSAFE' : 'LH_STORAGE_FAILED', 500)
}
const FILE_PATTERN = /^(?:documents|chunks|vectors|parts)-[a-zA-Z0-9-]+\.json$/
const sessions = new WeakMap()

export function validateDocumentInput(input) {
  if (!isRecord(input) || Object.keys(input).some(key => !['id', 'title', 'sourceUri', 'text', 'metadata'].includes(key))) invalid()
  if (input.id !== undefined && (typeof input.id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/.test(input.id) || input.id.includes('..'))) invalid()
  if (typeof input.text !== 'string' || !input.text.trim()) invalid()
  const bytes = Buffer.byteLength(input.text, 'utf8')
  if (bytes > MAX_DOCUMENT_BYTES) throw new LocalHubError('LH_BODY_TOO_LARGE', 413)
  const title = input.title ?? input.id ?? 'Untitled document', sourceUri = input.sourceUri ?? null
  if (typeof title !== 'string' || !title.trim() || title.length > 512 || /[\u0000-\u001f]/.test(title)
    || sourceUri !== null && (typeof sourceUri !== 'string' || sourceUri.length > 2048 || /[\u0000-\u001f]/.test(sourceUri))
    || input.metadata !== undefined && !isRecord(input.metadata)) invalid()
  let metadata
  try {
    metadata = publicJson(input.metadata ?? {}, { maxBytes: 16 * 1024 })
    if (nodes(metadata) > 8000) invalid()
    publicJson({ title, sourceUri })
  } catch { invalid() }
  return { ...input, title, sourceUri, metadata, bytes }
}

function validateSnapshot(documents, chunks) {
  if (!Array.isArray(documents) || !Array.isArray(chunks) || chunks.length > MAX_CHUNKS || documents.length > MAX_CHUNKS) invalid()
  const documentMap = new Map(), counts = new Map(), chunkIds = new Set()
  for (const document of documents) {
    if (!isRecord(document) || typeof document.id !== 'string' || documentMap.has(document.id)
      || !Number.isSafeInteger(document.bytes) || document.bytes < 1 || document.bytes > MAX_DOCUMENT_BYTES
      || !Number.isSafeInteger(document.charLength) || document.charLength < 1
      || !Number.isSafeInteger(document.chunkCount) || document.chunkCount < 1
      || !/^[a-f0-9]{64}$/.test(document.contentHash) || !Number.isFinite(Date.parse(document.createdAt)) || !Number.isFinite(Date.parse(document.updatedAt))) invalid()
    validateDocumentInput({ id: document.id, title: document.title, sourceUri: document.sourceUri, text: 'validate', metadata: document.metadata })
    documentMap.set(document.id, document)
  }
  let dimension = null
  for (const chunk of chunks) {
    const document = documentMap.get(chunk?.documentId)
    if (!document || typeof chunk.chunkId !== 'string' || chunkIds.has(chunk.chunkId) || typeof chunk.text !== 'string'
      || !chunk.text.length || chunk.text.length > MAX_CHUNK_CHARS || !Number.isSafeInteger(chunk.charStart) || chunk.charStart < 0
      || chunk.charEnd !== chunk.charStart + chunk.text.length || chunk.charEnd > document.charLength
      || chunk.contentHash !== createHash('sha256').update(chunk.text).digest('hex') || chunk.hasVector !== undefined && typeof chunk.hasVector !== 'boolean'
      || [chunk.pageStart, chunk.pageEnd].some(page => page !== null && (!Number.isSafeInteger(page) || page < 1))
      || (chunk.pageStart === null) !== (chunk.pageEnd === null) || chunk.pageStart !== null && chunk.pageEnd < chunk.pageStart) invalid()
    const previousEnd = counts.get(chunk.documentId)?.charEnd ?? 0
    if (previousEnd !== chunk.charStart) invalid()
    const prior = counts.get(chunk.documentId), hash = prior?.hash ?? createHash('sha256')
    hash.update(chunk.text)
    counts.set(chunk.documentId, { charEnd: chunk.charEnd, count: (prior?.count ?? 0) + 1, bytes: (prior?.bytes ?? 0) + Buffer.byteLength(chunk.text), hash })
    chunkIds.add(chunk.chunkId)
    if (Array.isArray(chunk.vector)) {
      validateVector(chunk.vector, dimension)
      dimension ??= chunk.vector.length
    }
  }
  for (const document of documents) {
    const entry = counts.get(document.id)
    if (entry?.count !== document.chunkCount || entry.charEnd !== document.charLength || entry.bytes !== document.bytes || entry.hash.digest('hex') !== document.contentHash) invalid()
  }
  return { documents, chunks, dimension }
}

function nodes(value) {
  if (!value || typeof value !== 'object') return 1
  return 1 + Object.values(value).reduce((total, child) => total + nodes(child), 0)
}

function groups(rows) {
  const result = []
  let batch = [], bytes = 2, count = 1
  for (const row of rows) {
    const checked = publicJson(row, { maxBytes: 512 * 1024 }), size = Buffer.byteLength(JSON.stringify(checked)) + 1, cost = nodes(checked)
    if (cost > 9900 || size > 500 * 1024) invalid()
    if (batch.length && (count + cost > 9900 || bytes + size > 500 * 1024)) {
      result.push(batch); batch = []; bytes = 2; count = 1
    }
    batch.push(checked); count += cost; bytes += size
  }
  if (batch.length) result.push(batch)
  return result
}

export function createRetrievalStore(store) {
  if (!store || typeof store.read !== 'function' || typeof store.write !== 'function') throw new LocalHubError('LH_NOT_READY', 503)
  if (typeof store.dataDir !== 'string' || !path.isAbsolute(store.dataDir)) throw new LocalHubError('LH_STORAGE_UNSAFE', 500)
  // The Hub store owns the process lock. Share its in-process lock across
  // retrieval instances so a sweep cannot remove another writer's staging files.
  if (!sessions.has(store)) sessions.set(store, { pending: Promise.resolve(), generation: 0 })
  const session = sessions.get(store)
  let state = null, revision = 0, generation = -1
  async function acquire() {
    const previous = session.pending
    let release
    session.pending = new Promise(resolve => { release = resolve })
    await previous
    return release
  }
  async function serial(action) {
    const release = await acquire()
    try { return await action() } finally { release() }
  }
  async function read(name, fallback = null) {
    if (name !== 'documents.json' && name !== 'chunks.json' && !FILE_PATTERN.test(name)) throw new LocalHubError('LH_STORAGE_UNSAFE', 500)
    try { await boundary(store.dataDir, `retrieval/${name}`); return await store.read('retrieval', name, fallback) }
    catch (error) { throw storageFailure(error) }
  }
  async function write(name, value) {
    try { await boundary(store.dataDir, `retrieval/${name}`); await store.write('retrieval', name, value) }
    catch (error) {
      if (error?.code === 'HELPER_FILE_BOUNDARY' || error?.code === 'HELPER_STORAGE_UNSAFE') throw new LocalHubError('LH_STORAGE_UNSAFE', 500)
      throw storageFailure(error)
    }
  }
  async function load() {
    if (state && generation === session.generation) return state
    state = null
    try {
      const [index, data] = await Promise.all([read('documents.json').catch(error => {
        if (error.code === 'LH_STORAGE_FAILED') return null
        throw error
      }), read('chunks.json')])
      if (data === null) {
        if (index !== null) await write('documents.json', { version: 1, revision: 0, documentParts: [] })
        await sweep(new Set())
        revision = 0
        generation = session.generation
        return state = { documents: [], chunks: [], dimension: null, vectorFiles: [] }
      }
      if (!isRecord(data) || data.version !== 1 || !Number.isSafeInteger(data.revision) || data.revision < 1) invalid()
      const documentFiles = await files(data.documentParts), chunkFiles = await files(data.chunkParts), vectorFiles = await files(data.vectorParts)
      const documents = await records(documentFiles), chunks = await records(chunkFiles)
      const restored = validateSnapshot(documents, chunks)
      if (data.dimension !== null && (!Number.isSafeInteger(data.dimension) || data.dimension < 1 || data.dimension > 8192)) invalid()
      const ids = new Set(chunks.filter(chunk => chunk.hasVector).map(chunk => chunk.chunkId)), vectorIds = new Set()
      for (const file of vectorFiles) {
        if (!Array.isArray(file.chunkIds) || file.chunkIds.some(id => typeof id !== 'string')) invalid()
        for (const id of file.chunkIds) {
          if (!ids.has(id) || vectorIds.has(id)) invalid()
          vectorIds.add(id)
        }
      }
      if (ids.size !== vectorIds.size || Boolean(ids.size) !== Boolean(data.dimension)) invalid()
      revision = data.revision
      if (index?.revision !== revision || JSON.stringify(index?.documentParts) !== JSON.stringify(data.documentParts)) {
        await write('documents.json', { version: 1, revision, documentParts: data.documentParts })
      }
      await sweep(reachable(data, documentFiles, chunkFiles, vectorFiles))
      generation = session.generation
      return state = { ...restored, dimension: data.dimension, vectorFiles }
    } catch (error) {
      if (error instanceof LocalHubError && error.code.startsWith('LH_STORAGE_')) throw error
      throw new LocalHubError('LH_STORAGE_FAILED', 500)
    }
  }
  function reachable(data, ...descriptors) {
    return new Set([...data.documentParts, ...data.chunkParts, ...data.vectorParts, ...descriptors.flat().map(file => file.name)])
  }
  async function sweep(live) {
    try {
      const directory = path.dirname(await boundary(store.dataDir, 'retrieval/chunks.json'))
      for (const name of await fs.readdir(directory)) {
        if (!FILE_PATTERN.test(name) || live.has(name)) continue
        const file = await boundary(store.dataDir, `retrieval/${name}`)
        await fs.unlink(file).catch(error => { if (error.code !== 'ENOENT') throw error })
      }
    } catch (error) { throw storageFailure(error) }
  }
  async function files(parts) {
    if (!Array.isArray(parts) || parts.length > MAX_CHUNKS) invalid()
    const result = []
    for (const name of parts) {
      const part = await read(name)
      if (!Array.isArray(part?.files) || part.files.length > 1000) invalid()
      for (const descriptor of part.files) {
        if (!isRecord(descriptor) || !FILE_PATTERN.test(descriptor.name)) invalid()
        result.push(descriptor)
      }
    }
    if (result.length > MAX_CHUNKS) invalid()
    return result
  }
  async function records(descriptors) {
    const result = []
    for (const descriptor of descriptors) {
      const data = await read(descriptor.name)
      if (!Array.isArray(data?.records)) invalid()
      result.push(...data.records)
      if (result.length > MAX_CHUNKS) invalid()
    }
    return result
  }
  async function readVectorRows(descriptor, dimension) {
    const data = await read(descriptor.name)
    if (!Array.isArray(data?.records)) throw new LocalHubError('LH_STORAGE_FAILED', 500)
    const ids = new Set(descriptor.chunkIds), seen = new Set(), rows = []
    for (const row of data.records) {
      if (!ids.has(row?.chunkId)) continue
      if (seen.has(row.chunkId)) throw new LocalHubError('LH_STORAGE_FAILED', 500)
      seen.add(row.chunkId)
      try { validateVector(row.values, dimension) } catch { throw new LocalHubError('LH_STORAGE_FAILED', 500) }
      rows.push(row)
    }
    if (seen.size !== ids.size) throw new LocalHubError('LH_STORAGE_FAILED', 500)
    return { rows, count: data.records.length }
  }
  async function writeRows(prefix, tag, rows) {
    const descriptors = []
    for (const [index, batch] of groups(rows).entries()) {
      const name = `${prefix}-${tag}-${index}.json`
      await write(name, { records: batch })
      descriptors.push({ name, ...(prefix === 'vectors' ? { chunkIds: batch.map(row => row.chunkId) } : {}) })
    }
    return descriptors
  }
  async function writeParts(tag, descriptors) {
    const result = []
    let position = 0
    for (let offset = 0; offset < descriptors.length; offset += 1000) {
      for (const batch of groups(descriptors.slice(offset, offset + 1000))) {
        const name = `parts-${tag}-${position++}.json`
        await write(name, { files: batch })
        result.push(name)
      }
    }
    return result
  }
  return Object.freeze({
    load: () => serial(load),
    async *vectors() {
      const release = await acquire()
      try {
        const current = await load()
        for (const descriptor of current.vectorFiles) {
          yield* (await readVectorRows(descriptor, current.dimension)).rows
        }
      } finally { release() }
    },
    save: (documents, chunks) => serial(async () => {
      if (chunks.length > MAX_CHUNKS) invalid()
      const previous = await load(), checked = validateSnapshot(documents, chunks), nextRevision = revision + 1
      const tag = `${nextRevision}-${randomUUID().slice(0, 8)}`
      const vectorRows = chunks.filter(chunk => Array.isArray(chunk.vector)).map(chunk => ({ chunkId: chunk.chunkId, values: chunk.vector }))
      const textChunks = chunks.map(({ vector, ...chunk }) => ({ ...chunk, hasVector: Array.isArray(vector) || chunk.hasVector === true }))
      const newVectorIds = new Set(vectorRows.map(row => row.chunkId))
      const remaining = new Set(textChunks.filter(chunk => chunk.hasVector && !newVectorIds.has(chunk.chunkId)).map(chunk => chunk.chunkId))
      const dimension = textChunks.some(chunk => chunk.hasVector) ? checked.dimension ?? previous.dimension : null
      if (checked.dimension !== null && previous.dimension !== null && checked.dimension !== previous.dimension) invalid()
      try {
        const retainedFiles = [], retainedIds = new Set()
        for (const descriptor of previous.vectorFiles) {
          const chunkIds = descriptor.chunkIds.filter(id => remaining.has(id))
          if (!chunkIds.length) continue
          const { rows, count } = await readVectorRows(descriptor, previous.dimension)
          // A shared shard is reused only when every physical record remains live.
          // Older manifests may already hide deleted records inside a live shard.
          if (chunkIds.length === descriptor.chunkIds.length && count === chunkIds.length) retainedFiles.push(descriptor)
          else {
            const keep = new Set(chunkIds)
            retainedFiles.push(...await writeRows('vectors', `${tag}-retained-${retainedFiles.length}`, rows.filter(row => keep.has(row.chunkId))))
          }
          for (const id of chunkIds) retainedIds.add(id)
        }
        if (retainedIds.size !== remaining.size) invalid()
        const vectorFiles = [...retainedFiles, ...await writeRows('vectors', tag, vectorRows)]
        const documentFiles = await writeRows('documents', tag, documents), chunkFiles = await writeRows('chunks', tag, textChunks)
        const documentParts = await writeParts(`${tag}-documents`, documentFiles), chunkParts = await writeParts(`${tag}-chunks`, chunkFiles)
        const vectorParts = await writeParts(`${tag}-vectors`, vectorFiles)
        const data = { version: 1, revision: nextRevision, dimension, documentParts, chunkParts, vectorParts }
        await write('documents.json', { version: 1, revision: nextRevision, documentParts })
        await write('chunks.json', data)
        revision = nextRevision
        // The atomic commit is also the recovery record: only its transitive
        // references survive. Never reclaim a file before this commit succeeds.
        generation = ++session.generation
        await sweep(reachable(data, documentFiles, chunkFiles, vectorFiles))
        return state = { documents: structuredClone(documents), chunks: textChunks, dimension, vectorFiles }
      } catch (error) {
        // A failed write may have committed before reporting an I/O error.
        // Reload the authoritative manifest before any further reads or writes;
        // recovery repairs the index and retries any unfinished sweep.
        state = null
        session.generation++
        throw storageFailure(error)
      }
    }),
  })
}
