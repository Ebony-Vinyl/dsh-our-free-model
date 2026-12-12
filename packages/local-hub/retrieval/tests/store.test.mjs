import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { openHubStore } from '../../store.mjs'
import { removeOwned } from '../../../../src/plugin-platform/helpers/filesystem.mjs'
import { chunkDocument } from '../chunk.mjs'
import { createRetrievalStore } from '../store.mjs'
import { createRetrievalModule } from '../index.mjs'

async function fixture(t) {
  const root = path.join(import.meta.dirname, '.store-test-data')
  await fs.mkdir(root, { recursive: true })
  const directory = await fs.mkdtemp(path.join(root, 'store-'))
  const f = { directory, hub: await openHubStore({ dataDir: directory }) }
  f.disk = createRetrievalStore(f.hub)
  f.restart = async () => {
    await f.hub.close()
    f.hub = await openHubStore({ dataDir: directory })
    f.disk = createRetrievalStore(f.hub)
    return f.disk.load()
  }
  t.after(async () => {
    await f.hub.close()
    await removeOwned(root, directory)
    await fs.rmdir(root).catch(error => { if (!['ENOTEMPTY', 'ENOENT'].includes(error.code)) throw error })
  })
  return f
}

function snapshot(entries) {
  const documents = [], chunks = [], timestamp = '2026-12-12T00:00:00.000Z'
  for (const [id, text, vector] of entries) {
    const rows = chunkDocument({ id, text })
    chunks.push(...rows.map(row => ({ ...row, vector: vector ?? null })))
    documents.push({ id, title: id, sourceUri: null, metadata: {}, bytes: Buffer.byteLength(text), charLength: text.length,
      chunkCount: rows.length, contentHash: createHash('sha256').update(text).digest('hex'), createdAt: timestamp, updatedAt: timestamp })
  }
  return { documents, chunks }
}

const save = (disk, state) => disk.save(state.documents, state.chunks)
const without = (state, id) => ({ documents: state.documents.filter(row => row.id !== id), chunks: state.chunks.filter(row => row.documentId !== id) })
async function vectors(disk) { return Array.fromAsync(disk.vectors()) }

async function manifestFiles(hub) {
  const manifest = await hub.read('retrieval', 'chunks.json'), names = new Set(['documents.json', 'chunks.json'])
  for (const name of [...manifest.documentParts, ...manifest.chunkParts, ...manifest.vectorParts]) {
    names.add(name)
    for (const file of (await hub.read('retrieval', name)).files) names.add(file.name)
  }
  return { manifest, names }
}

async function assertClean(hub, { absentText = [], absentIds = [] } = {}) {
  const { manifest, names } = await manifestFiles(hub)
  const files = await fs.readdir(path.join(hub.dataDir, 'retrieval'))
  assert.deepEqual(files.sort(), [...names].sort(), 'every physical shard is reachable from the committed manifest')
  for (const name of files) {
    const text = await fs.readFile(path.join(hub.dataDir, 'retrieval', name), 'utf8')
    for (const marker of [...absentText, ...absentIds]) assert.ok(!text.includes(marker), `${name} retains ${marker}`)
  }
  const index = await hub.read('retrieval', 'documents.json')
  assert.equal(index.revision, manifest.revision)
  assert.deepEqual(index.documentParts, manifest.documentParts)
}

test('deletion removes text, vectors and legacy revisions while preserving a shard shared by surviving documents', async t => {
  const f = await fixture(t)
  const base = snapshot([['keeper-a', 'Marine keeper alpha.', [1, 0]], ['keeper-b', 'Marine keeper beta.', [0, 1]]])
  await save(f.disk, base)
  const common = (await vectors(f.disk)).map(row => row.chunkId)
  const commonShard = (await f.disk.load()).vectorFiles[0].name
  const secret = snapshot([['private', 'PRIVATE_CURRENT_9274', [0.5, 0.5]]])
  const current = await save(f.disk, { documents: [...base.documents, ...secret.documents], chunks: [...(await f.disk.load()).chunks, ...secret.chunks] })
  const priorFiles = await manifestFiles(f.hub)
  // Simulate files left behind by the previous implementation, including a
  // replaced version with different chunk IDs and sensitive document metadata.
  const legacy = snapshot([['private', 'PRIVATE_LEGACY_5931', [1, 1]]])
  await f.hub.write('retrieval', 'documents-legacy-0.json', { records: legacy.documents })
  await f.hub.write('retrieval', 'chunks-legacy-0.json', { records: legacy.chunks.map(({ vector, ...row }) => row) })
  await f.hub.write('retrieval', 'vectors-legacy-0.json', { records: legacy.chunks.map(row => ({ chunkId: row.chunkId, values: row.vector })) })
  await f.hub.write('retrieval', 'parts-legacy-0.json', { files: [{ name: 'chunks-legacy-0.json' }] })
  await save(f.disk, without(current, 'private'))
  assert.equal((await f.disk.load()).vectorFiles[0].name, commonShard)
  assert.deepEqual((await vectors(f.disk)).map(row => row.chunkId), common)
  await assertClean(f.hub, { absentText: ['PRIVATE_CURRENT_9274', 'PRIVATE_LEGACY_5931'], absentIds: [...secret.chunks, ...legacy.chunks].map(row => row.chunkId) })
  for (const name of priorFiles.names) {
    if (name.startsWith('chunks-') || name.startsWith('documents-')) {
      await assert.rejects(fs.access(path.join(f.hub.dataDir, 'retrieval', name)), { code: 'ENOENT' })
    }
  }
  const restarted = await f.restart()
  assert.deepEqual(restarted.documents.map(row => row.id), ['keeper-a', 'keeper-b'])
  assert.deepEqual((await vectors(f.disk)).map(row => row.chunkId), common)
  await assertClean(f.hub)
})

test('a mixed vector shard is rewritten without deleted rows and retains surviving vectors after restart', async t => {
  const f = await fixture(t)
  const input = snapshot([['private', 'PRIVATE_MIXED_2937', [1, 0]], ['keeper', 'Retained marine source.', [0, 1]]])
  const state = await save(f.disk, input), mixedShard = state.vectorFiles[0].name
  assert.equal(state.vectorFiles.length, 1)
  await save(f.disk, without(state, 'private'))
  await assert.rejects(fs.access(path.join(f.hub.dataDir, 'retrieval', mixedShard)), { code: 'ENOENT' })
  assert.deepEqual(await vectors(f.disk), [{ chunkId: input.chunks[1].chunkId, values: [0, 1] }])
  await assertClean(f.hub, { absentText: ['PRIVATE_MIXED_2937'], absentIds: [input.chunks[0].chunkId] })
  await f.restart()
  assert.deepEqual(await vectors(f.disk), [{ chunkId: input.chunks[1].chunkId, values: [0, 1] }])
  const empty = await save(f.disk, { documents: [], chunks: [] })
  assert.equal(empty.dimension, null)
  assert.deepEqual(await fs.readdir(path.join(f.hub.dataDir, 'retrieval')), ['chunks.json', 'documents.json'])
})

test('legacy hidden vector rows are compacted instead of remaining inside a live shard', async t => {
  const f = await fixture(t)
  const input = snapshot([['keeper', 'Legacy keeper source.', [0, 1]]])
  await save(f.disk, input)
  const state = await f.disk.load(), name = state.vectorFiles[0].name
  const data = await f.hub.read('retrieval', name)
  await f.hub.write('retrieval', name, { records: [...data.records, { chunkId: 'legacy-deleted-vector', values: [1, 0] }] })
  await save(f.disk, state)
  await assertClean(f.hub, { absentIds: ['legacy-deleted-vector'] })
  assert.deepEqual(await vectors(f.disk), data.records)
})

test('a failed authoritative commit preserves the complete old corpus and recovery removes staging shards', async t => {
  const f = await fixture(t)
  const input = snapshot([['private', 'PRECOMMIT_PRIVATE_3894', [1, 0]], ['keeper', 'Unchanged keeper source.', [0, 1]]])
  const state = await save(f.disk, input), before = await manifestFiles(f.hub)
  const faultyHub = { dataDir: f.hub.dataDir, read: f.hub.read, write: async (area, name, value) => {
    if (name === 'chunks.json') throw new Error('injected commit failure')
    await f.hub.write(area, name, value)
  } }
  await assert.rejects(save(createRetrievalStore(faultyHub), without(state, 'private')), { code: 'LH_STORAGE_FAILED' })
  assert.equal((await f.hub.read('retrieval', 'chunks.json')).revision, before.manifest.revision)
  for (const name of before.names) await fs.access(path.join(f.hub.dataDir, 'retrieval', name))
  const restored = await f.restart()
  assert.deepEqual(restored.documents, input.documents)
  assert.equal((await vectors(f.disk)).length, 2)
  await assertClean(f.hub)
  await save(f.disk, without(restored, 'private'))
  await assertClean(f.hub, { absentText: ['PRECOMMIT_PRIVATE_3894'], absentIds: [input.chunks[0].chunkId] })
})

test('a commit that persists before reporting failure is recovered from disk without reviving the deleted document', async t => {
  const f = await fixture(t)
  const input = snapshot([['private', 'AMBIGUOUS_PRIVATE_6215', [1, 0]], ['keeper', 'Ambiguous keeper source.', [0, 1]]])
  const state = await save(f.disk, input)
  const faultyHub = { dataDir: f.hub.dataDir, read: f.hub.read, write: async (area, name, value) => {
    await f.hub.write(area, name, value)
    if (name === 'chunks.json') throw new Error('injected late I/O failure')
  } }
  const disk = createRetrievalStore(faultyHub)
  await assert.rejects(save(disk, without(state, 'private')), { code: 'LH_STORAGE_FAILED' })
  assert.deepEqual((await disk.load()).documents.map(row => row.id), ['keeper'])
  await assertClean(f.hub, { absentText: ['AMBIGUOUS_PRIVATE_6215'], absentIds: [input.chunks[0].chunkId] })
  assert.equal((await f.restart()).documents.length, 1)
})

test('interrupted post-commit cleanup reports failure and restart finishes the sweep without corrupting the index', async t => {
  const f = await fixture(t)
  const input = snapshot([['private', 'CLEANUP_PRIVATE_8461', [1, 0]], ['keeper', 'Cleanup keeper source.', [0, 1]]])
  const state = await save(f.disk, input), realUnlink = fs.unlink.bind(fs)
  let removed = 0, injected = false
  const mock = t.mock.method(fs, 'unlink', async file => {
    if (path.dirname(file) === path.join(f.hub.dataDir, 'retrieval') && /^(?:documents|chunks|vectors|parts)-/.test(path.basename(file))) {
      if (removed++ === 1) {
        injected = true
        throw Object.assign(new Error('injected cleanup failure'), { code: 'EACCES' })
      }
    }
    return realUnlink(file)
  })
  await assert.rejects(save(f.disk, without(state, 'private')), { code: 'LH_STORAGE_FAILED' })
  assert.equal(injected, true)
  assert.equal((await f.hub.read('retrieval', 'chunks.json')).revision, 2)
  mock.mock.restore()
  const restored = await f.restart()
  assert.deepEqual(restored.documents.map(row => row.id), ['keeper'])
  assert.deepEqual(await vectors(f.disk), [{ chunkId: input.chunks[1].chunkId, values: [0, 1] }])
  await assertClean(f.hub, { absentText: ['CLEANUP_PRIVATE_8461'], absentIds: [input.chunks[0].chunkId] })
})

test('an interrupted first save without a commit recovers to an empty, clean corpus', async t => {
  const f = await fixture(t)
  const faultyHub = { dataDir: f.hub.dataDir, read: f.hub.read, write: async (area, name, value) => {
    if (name === 'chunks.json') throw new Error('injected first commit failure')
    await f.hub.write(area, name, value)
  } }
  await assert.rejects(save(createRetrievalStore(faultyHub), snapshot([['private', 'UNCOMMITTED_PRIVATE_7613', [1, 0]]])), { code: 'LH_STORAGE_FAILED' })
  assert.deepEqual((await f.restart()).documents, [])
  assert.deepEqual(await fs.readdir(path.join(f.hub.dataDir, 'retrieval')), ['documents.json'])
  assert.deepEqual((await f.hub.read('retrieval', 'documents.json')).documentParts, [])
})

test('vector readers keep their shards until iteration ends while a concurrent delete waits', async t => {
  const f = await fixture(t)
  const input = snapshot([['private', 'READ_PRIVATE_5186', [1, 0]], ['keeper', 'Read keeper source.', [0, 1]]])
  const state = await save(f.disk, input), reader = createRetrievalStore(f.hub)
  const iterator = reader.vectors(), first = await iterator.next()
  assert.equal(first.value.chunkId, input.chunks[0].chunkId)
  let finished = false
  const deletion = save(f.disk, without(state, 'private')).then(() => { finished = true })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(finished, false)
  assert.equal((await iterator.next()).value.chunkId, input.chunks[1].chunkId)
  await iterator.return()
  await deletion
  assert.deepEqual((await reader.load()).documents.map(row => row.id), ['keeper'])
  await assertClean(f.hub, { absentText: ['READ_PRIVATE_5186'], absentIds: [input.chunks[0].chunkId] })
})

test('concurrent deletes, replacements and writes across modules sharing a Hub retain every surviving document', async t => {
  const f = await fixture(t)
  const options = { embed: async ({ texts }) => texts.map(() => [1, 0]) }
  const modules = [createRetrievalModule({ store: f.hub }, options), createRetrievalModule({ store: f.hub }, options)]
  const call = (index, method, route, input = {}) => modules[index].routes.find(row => row.method === method && row.path === route).handle(input)
  t.after(async () => { for (const module of modules) await module.close() })
  await call(0, 'POST', '/rag/documents', { body: { id: 'private-a', text: 'CONCURRENT_PRIVATE_A_4273' } })
  await call(0, 'POST', '/rag/documents', { body: { id: 'private-b', text: 'CONCURRENT_PRIVATE_B_9172' } })
  await call(0, 'POST', '/rag/documents', { body: { id: 'keeper', text: 'Keeper original source.' } })
  // Prime both independent caches before racing their read/modify/write paths.
  await Promise.all(modules.map(module => module.snapshot()))
  await Promise.all([
    call(0, 'DELETE', '/rag/documents/:id', { params: { id: 'private-a' }, body: {} }),
    call(1, 'POST', '/rag/documents', { body: { id: 'new-a', text: 'New alpha source.' } }),
    call(1, 'DELETE', '/rag/documents/:id', { params: { id: 'private-b' }, body: {} }),
    call(0, 'POST', '/rag/documents', { body: { id: 'keeper', text: 'Keeper updated source.' } }),
    call(0, 'POST', '/rag/documents', { body: { id: 'new-b', text: 'New beta source.' } }),
  ])
  for (const module of modules) assert.equal((await module.snapshot()).documents, 3)
  const listed = await call(1, 'GET', '/rag/documents')
  assert.deepEqual(listed.documents.map(row => row.id).sort(), ['keeper', 'new-a', 'new-b'])
  const results = await call(0, 'POST', '/rag/search', { body: { query: 'updated' } })
  assert.equal(results.results[0].text, 'Keeper updated source.')
  assert.equal(new Set(results.results.map(row => row.chunkId)).size, 3)
  await assertClean(f.hub, { absentText: ['CONCURRENT_PRIVATE_A_4273', 'CONCURRENT_PRIVATE_B_9172', 'Keeper original source.'] })
  for (const module of modules) await module.close()
  const restored = await f.restart()
  assert.deepEqual(restored.documents.map(row => row.id).sort(), ['keeper', 'new-a', 'new-b'])
  assert.equal((await vectors(f.disk)).length, 3)
  await assertClean(f.hub)
})
