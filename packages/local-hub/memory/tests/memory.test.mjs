import test from 'node:test'
import assert from 'node:assert/strict'
import { publicJson } from '../../contracts.mjs'
import { createMemoryModule } from '../index.mjs'
import { collectAllMemoryPages, memoryListPath, mergeMemoryRows, nextMemoryOffset } from '../../../standalone/frontend/memory-export.mjs'

const START = Date.parse('2026-12-19T00:00:00.000Z')
const UUID = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-5][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/

function createStore() {
  const files = new Map()
  return {
    files,
    async read(area, name, fallback = null) {
      const key = `${area}/${name}`
      return files.has(key) ? structuredClone(files.get(key)) : structuredClone(fallback)
    },
    async write(area, name, value) {
      files.set(`${area}/${name}`, structuredClone(value))
    },
    async list(area) {
      return [...files.keys()].filter(key => key.startsWith(`${area}/`)).map(key => key.slice(area.length + 1)).sort()
    },
    async remove(area, name) {
      return files.delete(`${area}/${name}`)
    },
  }
}

function storedMemoryState(store) {
  const manifest = store.files.get('memory/memories.json')
  if (!manifest) return { memories: [], vectorIds: new Set() }
  if (Array.isArray(manifest.memories)) {
    return { memories: manifest.memories, vectorIds: new Set(manifest.memories.filter(row => row.vector).map(row => row.id)) }
  }
  const memories = []
  for (const name of manifest.parts ?? []) memories.push(...(store.files.get(`memory/${name}`)?.memories ?? []))
  const vectorIds = new Set()
  for (const name of manifest.vectorParts ?? []) {
    for (const row of store.files.get(`memory/${name}`)?.vectors ?? []) vectorIds.add(row.id)
  }
  return { memories, vectorIds }
}

function fixture(t, options = {}, store = createStore()) {
  let now = START
  const controller = new AbortController()
  const shared = new Map()
  const ctx = { store, signal: controller.signal, clock: () => now, shared }
  const module = createMemoryModule(ctx, options)
  t.after(async () => { await module.close(); controller.abort() })
  const call = (method, path, { body, params, query, signal } = {}) => {
    const route = module.routes.find(row => row.method === method && row.path === path)
    assert.ok(route, `missing route ${method} ${path}`)
    return route.handle({ body, params, query: query ? new URLSearchParams(query) : undefined, signal })
  }
  return { store, ctx, module, call, shared, advance: ms => { now += ms }, now: () => now }
}

const createBody = (text, extra = {}) => ({ text, ...extra })

test('module exposes stable route contracts and experimental capabilities', async t => {
  const f = await fixture(t)
  assert.equal(f.module.id, 'memory')
  assert.deepEqual(f.module.engines, [])
  assert.deepEqual(f.module.capabilities.map(row => [row.id, row.state, row.evidence.level]), [
    ['memory.recall', 'experimental', 'TESTED'],
    ['memory.distill', 'experimental', 'TESTED'],
  ])
  assert.deepEqual(f.module.routes.find(row => row.method === 'POST' && row.path === '/memory').bodyKeys,
    ['text', 'kind', 'scope', 'project', 'tags', 'importance', 'pinned', 'source'])
  assert.deepEqual(f.module.routes.find(row => row.method === 'PUT').bodyKeys,
    ['expectedUpdatedAt', 'text', 'kind', 'scope', 'project', 'tags', 'importance', 'pinned', 'archived'])
  assert.deepEqual(f.module.routes.find(row => row.path === '/memory/search').bodyKeys,
    ['query', 'topK', 'scope', 'project', 'kinds', 'includeArchived'])
  assert.deepEqual(f.module.routes.find(row => row.path === '/memory/context').bodyKeys,
    ['query', 'scope', 'project', 'maxChars'])
  assert.deepEqual(f.module.routes.find(row => row.path === '/memory/distill').bodyKeys,
    ['text', 'title', 'kind', 'scope', 'project', 'model', 'save'])
  assert.ok(f.shared.has('memory'))
  const snapshot = await f.module.snapshot()
  assert.deepEqual(snapshot, { state: 'ready', count: 0, active: 0, vectorEnabled: false, revision: 0 })
  publicJson(snapshot)
})

test('create, list, filter, update, delete and validation keep public DTOs safe', async t => {
  const f = await fixture(t)
  const first = await f.call('POST', '/memory', { body: createBody('Project uses SQLite for storage', {
    kind: 'fact', scope: 'project', project: 'acme/app', tags: ['Arch', 'architecture', 'arch'], importance: 0.7,
  }) })
  assert.match(first.memory.id, UUID)
  assert.deepEqual(first.memory.tags, ['Arch', 'architecture'])
  assert.deepEqual(first.memory.source, { type: 'manual' })
  assert.equal(first.memory.archived, false)
  assert.equal(first.memory.updatedAt, new Date(START).toISOString())
  publicJson(first)

  f.advance(60_000)
  const second = await f.call('POST', '/memory', { body: createBody('User prefers dark mode', {
    kind: 'preference', importance: 0.9,
  }) })
  const third = await f.call('POST', '/memory', { body: createBody('Old note to archive', { kind: 'note' }) })
  await f.call('PUT', '/memory/:id', { params: { id: third.memory.id }, body: { archived: true, expectedUpdatedAt: third.memory.updatedAt } })

  const listed = await f.call('GET', '/memory', { query: { limit: '1' } })
  assert.equal(listed.memories.length, 1)
  assert.equal(listed.total, 2)
  assert.deepEqual(listed.stats, { total: 3, active: 2, pinned: 0, projects: 1 })
  publicJson(listed)

  const scoped = await f.call('GET', '/memory', { query: { scope: 'project', project: 'acme/app' } })
  assert.deepEqual(scoped.memories.map(row => row.id), [first.memory.id])
  const found = await f.call('GET', '/memory', { query: { query: '   SQLITE  ' } })
  assert.deepEqual(found.memories.map(row => row.id), [first.memory.id])
  const withArchived = await f.call('GET', '/memory', { query: { includeArchived: 'true' } })
  assert.equal(withArchived.total, 3)
  const byKind = await f.call('GET', '/memory', { query: { kind: 'preference' } })
  assert.deepEqual(byKind.memories.map(row => row.id), [second.memory.id])

  f.advance(60_000)
  const updated = await f.call('PUT', '/memory/:id', {
    params: { id: first.memory.id },
    body: { expectedUpdatedAt: first.memory.updatedAt, text: 'Project uses SQLite for local storage', pinned: true },
  })
  assert.equal(updated.memory.text, 'Project uses SQLite for local storage')
  assert.equal(updated.memory.pinned, true)
  assert.notEqual(updated.memory.updatedAt, first.memory.updatedAt)
  publicJson(updated)
  await assert.rejects(f.call('PUT', '/memory/:id', {
    params: { id: first.memory.id }, body: { expectedUpdatedAt: first.memory.updatedAt, text: 'Stale write' },
  }), { code: 'LH_BUSY' })
  await assert.rejects(f.call('PUT', '/memory/:id', { params: { id: first.memory.id }, body: {} }), { code: 'LH_INVALID_INPUT' })

  assert.deepEqual(await f.call('DELETE', '/memory/:id', { params: { id: second.memory.id } }), { deleted: true })
  await assert.rejects(f.call('DELETE', '/memory/:id', { params: { id: second.memory.id } }), { code: 'LH_NOT_FOUND' })
  await assert.rejects(f.call('PUT', '/memory/:id', { params: { id: 'not-a-uuid' }, body: { pinned: true } }), { code: 'LH_INVALID_INPUT' })

  for (const body of [
    { text: '' }, { text: 'a'.repeat(8001) }, { text: 'ok', kind: 'unknown' }, { text: 'ok', scope: 'tenant' },
    { text: 'ok', importance: 1.1 }, { text: 'ok', tags: Array(17).fill('x') }, { text: 'ok', tags: ['x'.repeat(33)] },
    { text: 'C:\\Users\\private\\secret.txt' }, { text: 'see http://localhost:9000/admin' }, { text: 'ok', extra: true },
  ]) await assert.rejects(f.call('POST', '/memory', { body }), { code: 'LH_INVALID_INPUT' })
})

test('search ranks lexical, importance, pinned and CJK matches with filters', async t => {
  const f = await fixture(t)
  const storage = await f.call('POST', '/memory', { body: createBody('The project uses SQLite for local storage and offline sync', {
    kind: 'fact', importance: 0.6, tags: ['database'],
  }) })
  f.advance(86_400_000)
  const pinned = await f.call('POST', '/memory', { body: createBody('SQLite local storage keeps the desktop app offline', {
    kind: 'fact', importance: 0.5, pinned: true, scope: 'project', project: 'acme/app',
  }) })
  const preference = await f.call('POST', '/memory', { body: createBody('User prefers dark mode and compact interface density', {
    kind: 'preference', importance: 0.95,
  }) })
  const archived = await f.call('POST', '/memory', { body: createBody('SQLite storage experiment that was archived') })
  await f.call('PUT', '/memory/:id', { params: { id: archived.memory.id }, body: { archived: true } })
  const cjk = await f.call('POST', '/memory', { body: createBody('项目采用本地优先架构，数据保存在用户设备中', {
    kind: 'decision', tags: ['架构'], importance: 0.8,
  }) })

  const storageHits = await f.call('POST', '/memory/search', { body: { query: 'SQLite storage', topK: 5 } })
  publicJson(storageHits)
  assert.equal(storageHits.results.length, 2)
  assert.equal(storageHits.results[0].memory.id, pinned.memory.id)
  assert.equal(storageHits.results[1].memory.id, storage.memory.id)
  assert.ok(storageHits.results[0].signals.lexical > 0)
  assert.ok(storageHits.results[0].signals.recency > 0 && storageHits.results[0].signals.recency <= 1)
  assert.ok(storageHits.results[0].signals.importance <= 1)
  assert.ok(storageHits.results.every(row => !Object.hasOwn(row.signals, 'embedding')),
    'default production-style memory module runs lexical search without embedding signals')
  assert.ok(!storageHits.results.some(row => row.memory.id === archived.memory.id))

  const preferenceHits = await f.call('POST', '/memory/search', { body: { query: 'dark compact', kinds: ['preference'] } })
  assert.deepEqual(preferenceHits.results.map(row => row.memory.id), [preference.memory.id])

  const projectHits = await f.call('POST', '/memory/search', { body: { query: 'sqlite', scope: 'project', project: 'acme/app' } })
  assert.deepEqual(projectHits.results.map(row => row.memory.id), [pinned.memory.id])

  const cjkHits = await f.call('POST', '/memory/search', { body: { query: '本地架构' } })
  assert.equal(cjkHits.results[0].memory.id, cjk.memory.id)
  assert.ok(cjkHits.results[0].signals.lexical > 0)

  const archivedHits = await f.call('POST', '/memory/search', { body: { query: 'archived experiment', includeArchived: true } })
  assert.ok(archivedHits.results.some(row => row.memory.id === archived.memory.id))

  for (const body of [{ query: '' }, { query: 'x', topK: 0 }, { query: 'x', topK: 51 }, { query: 'x', kinds: [] }, { query: 'x', kinds: ['bad'] }, { query: 'x', extra: 1 }]) {
    await assert.rejects(f.call('POST', '/memory/search', { body }), { code: 'LH_INVALID_INPUT' })
  }
})

test('context builds a bounded prompt and records usage', async t => {
  const f = await fixture(t)
  const sqlite = await f.call('POST', '/memory', { body: createBody('The project uses SQLite for local storage', {
    kind: 'fact', tags: ['db'], importance: 0.7,
  }) })
  const pinned = await f.call('POST', '/memory', { body: createBody('Always answer in concise Chinese when asked in Chinese', {
    kind: 'preference', pinned: true, importance: 0.9,
  }) })
  await f.call('POST', '/memory', { body: createBody('x'.repeat(600), { kind: 'note' }) })

  const context = await f.call('POST', '/memory/context', { body: { query: 'sqlite', maxChars: 260 } })
  publicJson(context)
  assert.ok(context.text.startsWith('Long-term memory:\n'))
  assert.ok(context.text.length <= 260)
  assert.ok(context.memories.length >= 1)
  assert.equal(context.memories[0].id, sqlite.memory.id)
  assert.ok(!('tags' in context.memories[0]))
  assert.equal(typeof context.truncated, 'boolean')

  const first = await f.call('GET', '/memory', { query: { query: 'SQLite' } })
  assert.equal(first.memories[0].useCount, 1)
  assert.ok(first.memories[0].lastUsedAt)
  const second = await f.call('POST', '/memory/context', { body: { query: 'sqlite' } })
  assert.equal(second.memories[0].id, sqlite.memory.id)
  const after = await f.call('GET', '/memory', { query: { query: 'SQLite' } })
  assert.equal(after.memories[0].useCount, 2)

  const pinFirst = await f.call('POST', '/memory/context', { body: {} })
  assert.equal(pinFirst.memories[0].id, pinned.memory.id)
  const none = await f.call('POST', '/memory/context', { body: { query: 'nothing-matches-this' } })
  assert.ok(Array.isArray(none.memories))
  await assert.rejects(f.call('POST', '/memory/context', { body: { maxChars: 100 } }), { code: 'LH_INVALID_INPUT' })
  await assert.rejects(f.call('POST', '/memory/context', { body: { maxChars: 32001 } }), { code: 'LH_INVALID_INPUT' })
})

test('distill validates model JSON, deduplicates, supports preview and reports upstream failures', async t => {
  let requests = 0
  const reply = (text) => async request => {
    requests++
    assert.equal(request.stream, false)
    assert.equal(request.messages[0].role, 'system')
    assert.match(request.messages[1].content, /Material:/)
    return { text }
  }
  const f = await fixture(t, { chat: reply('```json\n{"memories":[{"text":"Project uses SQLite","kind":"fact","importance":0.8,"tags":["db","DB"]},{"text":"User prefers dark mode","kind":"preference","importance":0.9,"tags":["ui"]},{"text":"Project uses SQLite","kind":"fact"},{"text":""}]}\n```') })

  const first = await f.call('POST', '/memory/distill', {
    body: { text: 'notes about the project', title: 'Session notes', scope: 'project', project: 'acme/app', model: 'openai/gpt-5-mini' },
  })
  publicJson(first)
  assert.equal(first.saved, 2)
  assert.equal(first.model, 'openai/gpt-5-mini')
  assert.deepEqual(first.memories.map(row => row.tags), [['db'], ['ui']])
  assert.ok(first.memories.every(row => row.source.type === 'distill' && row.scope === 'project' && row.project === 'acme/app'))
  assert.equal(requests, 1)

  const repeat = await f.call('POST', '/memory/distill', { body: { text: 'same notes' } })
  assert.equal(repeat.saved, 0)
  assert.equal(repeat.memories.length, 2)

  const preview = await f.call('POST', '/memory/distill', { body: { text: 'preview only', save: false } })
  assert.equal(preview.saved, 0)
  assert.equal(preview.memories.length, 2)
  assert.equal((await f.call('GET', '/memory')).total, 2)

  const filters = await f.call('POST', '/memory/search', { body: { query: 'sqlite', kinds: ['fact'] } })
  assert.equal(filters.results[0].memory.id, first.memories[0].id)
})

test('distill handles invalid JSON, missing chat and transport failures without corrupting state', async t => {
  const noChat = await fixture(t)
  await assert.rejects(noChat.call('POST', '/memory/distill', { body: { text: 'notes' } }), { code: 'LH_NOT_READY' })

  const invalid = await fixture(t, { chat: async () => ({ text: 'not json at all' }) })
  await assert.rejects(invalid.call('POST', '/memory/distill', { body: { text: 'notes' } }), { code: 'LH_INTERRUPTED' })
  assert.equal((await invalid.call('GET', '/memory')).total, 0)

  const failing = await fixture(t, { chat: async () => { throw new Error('upstream down') } })
  await assert.rejects(failing.call('POST', '/memory/distill', { body: { text: 'notes' } }), { code: 'LH_OPERATION_FAILED' })

  const partial = await fixture(t, { chat: async () => ({ text: JSON.stringify({ memories: [
    { text: 'Safe memory', kind: 'fact' }, { text: 'C:\\secret.txt', kind: 'fact' }, { kind: 'fact' },
  ] }) }) })
  const result = await partial.call('POST', '/memory/distill', { body: { text: 'notes' } })
  assert.equal(result.saved, 1)
  assert.equal(result.memories[0].text, 'Safe memory')
})

test('export and import round-trip with skip/replace modes and persist across restarts', async t => {
  const store = createStore()
  const first = await fixture(t, {}, store)
  const a = await first.call('POST', '/memory', { body: createBody('Alpha memory', { kind: 'fact', tags: ['a'] }) })
  const b = await first.call('POST', '/memory', { body: createBody('Beta memory', { kind: 'note' }) })
  const exported = await first.call('GET', '/memory/export')
  publicJson(exported)
  assert.equal(exported.version, 1)
  assert.ok(Number.isSafeInteger(exported.revision))
  assert.equal(exported.memories.length, 2)
  assert.ok(exported.memories.every(row => !('vector' in row)))
  await first.module.close()

  const second = await fixture(t, {}, store)
  const imported = await second.call('POST', '/memory/import', { body: { memories: [
    { ...a.memory, text: 'Alpha replaced', updatedAt: new Date(START + 1000).toISOString() },
    { id: '11111111-1111-4111-8111-111111111111', text: 'Gamma imported', kind: 'procedure', tags: ['g'], createdAt: new Date(START).toISOString() },
    { text: '' }, { nope: true },
  ], mode: 'skip' } })
  assert.deepEqual(imported, { imported: 1, skipped: 3, total: 3 })
  assert.equal((await second.call('GET', '/memory', { query: { query: 'Alpha' } })).memories[0].text, 'Alpha memory')

  const replaced = await second.call('POST', '/memory/import', { body: { memories: [
    { ...a.memory, text: 'Alpha replaced' },
  ], mode: 'replace' } })
  assert.deepEqual(replaced, { imported: 1, skipped: 0, total: 3 })
  assert.equal((await second.call('GET', '/memory', { query: { query: 'Alpha' } })).memories[0].text, 'Alpha replaced')

  const generated = await second.call('POST', '/memory/import', { body: { memories: [
    { text: 'Generated id memory', kind: 'note' },
  ] } })
  assert.equal(generated.imported, 1)
  assert.equal(generated.total, 4)
  const invalidProjectImport = await second.call('POST', '/memory/import', { body: { memories: [
    { text: 'Project scope without project', scope: 'project' },
  ] } })
  assert.deepEqual(invalidProjectImport, { imported: 0, skipped: 1, total: 4 })

  await second.module.close()
  const third = await fixture(t, {}, store)
  const all = await third.call('GET', '/memory')
  assert.equal(all.total, 4)
  assert.ok(all.memories.some(row => row.id === b.memory.id && row.text === 'Beta memory'))

  await assert.rejects(third.call('POST', '/memory/import', { body: { memories: 'nope' } }), { code: 'LH_INVALID_INPUT' })
  await assert.rejects(third.call('POST', '/memory/import', { body: { memories: Array.from({ length: 5001 }, () => ({ text: 'x' })) } }), { code: 'LH_BODY_TOO_LARGE' })
  await assert.rejects(third.call('POST', '/memory/import', { body: { memories: [], mode: 'merge' } }), { code: 'LH_INVALID_INPUT' })
})

test('optional embeddings blend into ranking, persist vectors privately and degrade safely', async t => {
  const vectorOf = text => {
    const lower = String(text).toLowerCase()
    const values = [
      /sqlite|storage|database/.test(lower) ? 1 : 0,
      /dark|theme|interface|ui/.test(lower) ? 1 : 0,
      /架构|本地|设备/.test(lower) ? 1 : 0,
    ]
    return values.some(Boolean) ? values : [0.1, 0.1, 0.1]
  }
  const embed = async ({ texts }) => texts.map(vectorOf)
  const f = await fixture(t, { embed })
  assert.equal((await f.module.snapshot()).vectorEnabled, true)
  const sqlite = await f.call('POST', '/memory', { body: createBody('Project stores structured records in a database', { kind: 'fact' }) })
  const dark = await f.call('POST', '/memory', { body: createBody('User likes a dark theme and quiet workspace', { kind: 'preference' }) })
  const cjk = await f.call('POST', '/memory', { body: createBody('数据保存在用户设备中', { kind: 'note' }) })

  const hits = await f.call('POST', '/memory/search', { body: { query: 'database', topK: 3 } })
  publicJson(hits)
  assert.equal(hits.results[0].memory.id, sqlite.memory.id)
  assert.ok(hits.results[0].signals.embedding > 0.9)
  assert.equal(hits.results[1].signals.embedding, 0.5)
  assert.ok(hits.results.some(row => row.memory.id === dark.memory.id))

  const stored = storedMemoryState(f.store)
  assert.ok(stored.vectorIds.has(sqlite.memory.id))
  assert.ok(stored.memories.every(row => !('vector' in row)))
  const exported = await f.call('GET', '/memory/export')
  assert.ok(exported.memories.every(row => !('vector' in row)))
  const cjkHits = await f.call('POST', '/memory/search', { body: { query: '本地设备' } })
  assert.equal(cjkHits.results[0].memory.id, cjk.memory.id)
  assert.ok(cjkHits.results[0].signals.embedding > 0.9)

  await f.module.close()
  let embeddedTexts = 0
  const reopened = await fixture(t, {
    embed: async ({ texts }) => { embeddedTexts += texts.length; return texts.map(vectorOf) },
  }, f.store)
  const loaded = await reopened.call('POST', '/memory/search', { body: { query: 'database' } })
  assert.equal(loaded.results[0].memory.id, sqlite.memory.id)
  assert.ok(loaded.results[0].signals.embedding > 0.9)
  assert.equal(embeddedTexts, 1)

  const failingEmbed = await fixture(t, { embed: async () => { throw new Error('embedding unavailable') } })
  await failingEmbed.call('POST', '/memory', { body: createBody('Fallback lexical search still works') })
  const lexical = await failingEmbed.call('POST', '/memory/search', { body: { query: 'lexical search' } })
  assert.equal(lexical.results.length, 1)
  assert.equal('embedding' in lexical.results[0].signals, false)

  const wrongDimension = await fixture(t, { embed: async ({ texts }) => texts.map(() => Array.from({ length: 513 }, () => 1)) })
  await wrongDimension.call('POST', '/memory', { body: createBody('Oversized vectors are ignored safely') })
  const safe = await wrongDimension.call('POST', '/memory/search', { body: { query: 'oversized vectors' } })
  assert.equal(safe.results.length, 1)
  assert.equal('embedding' in safe.results[0].signals, false)
})

test('host-only handles work and closed modules reject routes and snapshots', async t => {
  const f = await fixture(t)
  const host = f.shared.get('memory')
  assert.ok(host)
  const saved = await host.save({ text: 'Workflow saved this memory' }, { source: { type: 'workflow', ref: 'run-42' } })
  assert.equal(saved.memory.source.type, 'workflow')
  assert.equal(saved.memory.source.ref, 'run-42')
  const listed = await host.list({ query: 'workflow' })
  assert.equal(listed.total, 1)
  const searched = await host.search({ query: 'workflow' })
  assert.equal(searched.results[0].memory.id, saved.memory.id)
  const context = await host.context({ query: 'workflow' })
  assert.match(context.text, /Workflow saved this memory/)
  await assert.rejects(host.save({ text: 'bad', source: { type: 'secret' } }), { code: 'LH_INVALID_INPUT' })
  assert.deepEqual(await host.remove(saved.memory.id), { deleted: true })

  await f.module.close()
  await f.module.close()
  await assert.rejects(f.call('GET', '/memory'), { code: 'LH_CLOSED' })
  await assert.rejects(f.call('POST', '/memory', { body: createBody('after close') }), { code: 'LH_CLOSED' })
  await assert.rejects(host.save({ text: 'after close' }), { code: 'LH_CLOSED' })
  await assert.rejects(f.module.snapshot(), { code: 'LH_CLOSED' })
})

test('corrupt storage fails closed without exposing internals', async t => {
  const store = createStore()
  store.files.set('memory/memories.json', { version: 1, revision: 1, memories: [{ bad: true }] })
  const f = await fixture(t, {}, store)
  await assert.rejects(f.call('GET', '/memory'), { code: 'LH_STORAGE_FAILED' })
  await assert.rejects(f.module.snapshot(), { code: 'LH_STORAGE_FAILED' })
})

test('large memory sets stay within the Local Hub public response budget and export can page', async t => {
  const f = await fixture(t)
  const text = '记'.repeat(7000)
  for (let index = 0; index < 20; index++) {
    await f.call('POST', '/memory', { body: createBody(`${index} ${text}`, { kind: 'note', importance: 0.5 }) })
  }
  const listed = await f.call('GET', '/memory')
  publicJson(listed)
  assert.equal(listed.total, 20)
  assert.ok(listed.memories.length < 20)
  assert.equal(listed.truncated, true)
  assert.ok(Buffer.byteLength(JSON.stringify(listed), 'utf8') <= 256 * 1024)

  const searched = await f.call('POST', '/memory/search', { body: { query: '记', topK: 20 } })
  publicJson(searched)
  assert.ok(searched.truncated === true)
  assert.ok(Buffer.byteLength(JSON.stringify(searched), 'utf8') <= 256 * 1024)

  const exported = await f.call('GET', '/memory/export', { query: { limit: '5' } })
  publicJson(exported)
  assert.equal(exported.total, 20)
  assert.equal(exported.offset, 0)
  assert.ok(exported.memories.length <= 5)
  assert.equal(exported.nextOffset, exported.memories.length)

  const context = await f.call('POST', '/memory/context', { body: { maxChars: 16000 } })
  publicJson(context)
  assert.ok(context.text.length <= 16000)
  assert.ok(context.memories.length > 0)
})

test('sharded storage respects the real store publicJson node limit', async t => {
  const base = createStore()
  const store = {
    ...base,
    async write(area, name, value) {
      publicJson(value, { maxBytes: 16 * 1024 * 1024 })
      return base.write(area, name, value)
    },
  }
  const f = await fixture(t, {}, store)
  const memories = Array.from({ length: 1500 }, (_, index) => ({ text: `Memory number ${index}`, kind: 'note' }))
  const imported = await f.call('POST', '/memory/import', { body: { memories } })
  assert.deepEqual(imported, { imported: 1500, skipped: 0, total: 1500 })
  const manifest = store.files.get('memory/memories.json')
  assert.ok(manifest.parts.length >= 8)
  assert.ok(manifest.parts.every(name => store.files.has(`memory/${name}`)))
  publicJson(manifest)
  const reopened = await fixture(t, {}, store)
  const listed = await reopened.call('GET', '/memory', { query: { limit: '10' } })
  assert.equal(listed.total, 1500)
  assert.equal(listed.memories.length, 10)
})

test('close aborts an in-flight distill request and waits for it to unwind', async t => {
  let aborted = false
  const chat = ({ signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => {
      aborted = true
      reject(new Error('aborted'))
    }, { once: true })
  })
  const f = await fixture(t, { chat })
  const pending = f.call('POST', '/memory/distill', { body: { text: 'pending notes' } })
  const closing = f.module.close()
  await assert.rejects(pending, { code: 'LH_CLOSED' })
  await closing
  assert.equal(aborted, true)
})

test('list and search trim results to stay under the publicJson node budget', async t => {
  const f = await fixture(t)
  const tags = Array.from({ length: 16 }, (_, index) => `tag-${index}`)
  const memories = Array.from({ length: 500 }, (_, index) => ({
    text: `Tagged memory ${index}`, kind: 'note', tags, importance: 0.5,
  }))
  assert.equal((await f.call('POST', '/memory/import', { body: { memories } })).total, 500)
  const listed = await f.call('GET', '/memory', { query: { limit: '500' } })
  publicJson(listed)
  assert.equal(listed.total, 500)
  assert.ok(listed.memories.length < 500)
  assert.equal(listed.truncated, true)
  const searched = await f.call('POST', '/memory/search', { body: { query: 'tagged memory', topK: 50 } })
  publicJson(searched)
  assert.ok(searched.results.length <= 50)
})

test('old memory partitions are reclaimed after recall and deletion', async t => {
  const f = await fixture(t)
  const created = await f.call('POST', '/memory', { body: createBody('SECRET_OLD_MEMORY') })
  const firstPart = f.store.files.get('memory/memories.json').parts[0]
  await f.call('POST', '/memory/context', { body: { query: 'SECRET_OLD_MEMORY' } })
  assert.equal(f.store.files.has(`memory/${firstPart}`), false, 'superseded shard must not retain old plaintext')
  await f.call('DELETE', '/memory/:id', { params: { id: created.memory.id } })
  const manifest = f.store.files.get('memory/memories.json')
  assert.deepEqual(manifest.parts, [])
  assert.deepEqual([...f.store.files.keys()].filter(key => /^memory\/(?:mem|vec)-/.test(key)), [])
})

test('transient shard cleanup failure is retried by the next serialized operation', async t => {
  const store = createStore()
  const originalRemove = store.remove
  let failing = true
  store.remove = async (...args) => {
    if (failing) throw new Error('transient remove failure')
    return originalRemove(...args)
  }
  const f = await fixture(t, {}, store)
  await f.call('POST', '/memory', { body: createBody('Sweep retry memory') })
  const firstPart = store.files.get('memory/memories.json').parts[0]
  await f.call('POST', '/memory/context', { body: { query: 'Sweep retry memory' } })
  assert.ok(store.files.has(`memory/${firstPart}`), 'failed removal keeps the shard until retry')
  assert.equal((await f.module.snapshot()).cleanupPending, true)
  failing = false
  await f.call('GET', '/memory')
  assert.equal(store.files.has(`memory/${firstPart}`), false, 'the next operation retries cleanup')
  assert.equal('cleanupPending' in (await f.module.snapshot()), false)
})

test('memory export walks beyond 20 pages and rejects incomplete pagination', async () => {
  const rows = Array.from({ length: 45 }, (_, index) => ({ id: `m-${index}` }))
  const all = await collectAllMemoryPages(async offset => {
    const memories = rows.slice(offset, offset + 2)
    return { memories, total: rows.length, ...(offset + memories.length < rows.length ? { nextOffset: offset + memories.length } : {}) }
  })
  assert.deepEqual(all, rows)
  await assert.rejects(collectAllMemoryPages(async () => ({ memories: [rows[0]], total: 2 })), /MEMORY_EXPORT_INCOMPLETE/)
  await assert.rejects(collectAllMemoryPages(async offset => ({ memories: [rows[0]], total: 2, nextOffset: offset })),
    /MEMORY_EXPORT_INVALID_PAGE/)
  await assert.rejects(collectAllMemoryPages(async offset => ({
    memories: [rows[offset]], total: 2, revision: offset === 0 ? 1 : 2,
    ...(offset === 0 ? { nextOffset: 1 } : {}),
  })), /MEMORY_EXPORT_CHANGED/)
  await assert.rejects(collectAllMemoryPages(async offset => ({
    memories: [rows[0]], total: 2, revision: 1,
    ...(offset === 0 ? { nextOffset: 1 } : {}),
  })), /MEMORY_EXPORT_INVALID_PAGE/)
})

test('project scope requires a project and switching to global clears it', async t => {
  const f = await fixture(t)
  await assert.rejects(f.call('POST', '/memory', { body: createBody('missing project', { scope: 'project' }) }),
    error => error.code === 'LH_INVALID_INPUT' && error.details?.reason === 'INVALID_PROJECT')
  const project = await f.call('POST', '/memory', { body: createBody('project fact', { scope: 'project', project: 'acme/app' }) })
  assert.equal(project.memory.project, 'acme/app')
  const global = await f.call('PUT', '/memory/:id', {
    params: { id: project.memory.id },
    body: { expectedUpdatedAt: project.memory.updatedAt, scope: 'global' },
  })
  assert.equal(global.memory.scope, 'global')
  assert.equal('project' in global.memory, false)
  const plain = await f.call('POST', '/memory', { body: createBody('global fact', { scope: 'global', project: 'ignored/project' }) })
  assert.equal('project' in plain.memory, false)
  const listed = await f.call('GET', '/memory', { query: {} })
  assert.equal(listed.stats.projects, 0)
})

test('legacy stored project-scope entries without a project load as global', async t => {
  const store = createStore()
  store.files.set('memory/memories.json', {
    version: 1,
    revision: 3,
    memories: [{
      id: '11111111-1111-4111-8111-111111111111',
      text: 'Legacy orphan project record',
      kind: 'note', scope: 'project', tags: [], importance: 0.5,
      pinned: false, archived: false, source: { type: 'manual' },
      createdAt: new Date(START).toISOString(), updatedAt: new Date(START).toISOString(), useCount: 0,
    }],
  })
  const f = await fixture(t, {}, store)
  const listed = await f.call('GET', '/memory')
  assert.equal(listed.total, 1)
  assert.equal(listed.memories[0].scope, 'global')
  assert.equal('project' in listed.memories[0], false)
  assert.equal((await f.module.snapshot()).revision, 3)
})

test('server-side filters and offset pagination cover more than 200 memories without gaps', async t => {
  const f = await fixture(t)
  const memories = Array.from({ length: 260 }, (_, index) => {
    const project = index % 4 === 0
    return {
      text: `${index % 3 === 0 ? 'needle' : 'other'} memory ${index}`,
      kind: index % 2 === 0 ? 'fact' : 'note',
      scope: project ? 'project' : 'global',
      ...(project ? { project: 'acme/app' } : {}),
      tags: index % 5 === 0 ? ['focus'] : [],
    }
  })
  assert.equal((await f.call('POST', '/memory/import', { body: { memories } })).total, 260)

  const first = await f.call('GET', '/memory', { query: { limit: '200', offset: '0' } })
  const second = await f.call('GET', '/memory', { query: { limit: '200', offset: '200' } })
  assert.equal(first.total, 260)
  assert.equal(first.memories.length, 200)
  assert.equal(second.memories.length, 60)
  assert.equal(new Set([...first.memories, ...second.memories].map(row => row.id)).size, 260)
  assert.equal(nextMemoryOffset(0, first), 200)
  assert.equal(nextMemoryOffset(200, second), null)
  assert.equal(mergeMemoryRows(first.memories, [...second.memories, first.memories[0]]).length, 260)

  assert.equal(memoryListPath({ query: ' needle ', kind: 'fact', scope: 'project' }),
    '/local-hub/memory?query=needle&kind=fact&scope=project&offset=0&limit=200')
  const filtered = await f.call('GET', '/memory', {
    query: { query: 'needle', kind: 'fact', scope: 'project', offset: '0', limit: '200' },
  })
  const expected = memories.filter((_, index) => index % 3 === 0 && index % 2 === 0 && index % 4 === 0).length
  assert.equal(filtered.total, expected)
  assert.equal(filtered.memories.length, expected)
  assert.ok(filtered.memories.every(row => row.kind === 'fact' && row.scope === 'project'
    && row.project === 'acme/app' && row.text.includes('needle')))
})

test('distill declares truncation at the 48000-character processing boundary', async t => {
  const requests = []
  const f = await fixture(t, {
    chat: async request => { requests.push(request); return { text: '{"memories":[]}' } },
  })
  const truncated = await f.call('POST', '/memory/distill', { body: { text: 'x'.repeat(48001), save: false } })
  assert.equal(truncated.inputTruncated, true)
  assert.equal(truncated.inputChars, 48001)
  assert.equal(truncated.processedChars, 48000)
  assert.equal(truncated.saved, 0)
  assert.equal(requests[0].messages[1].content, `Material:\n${'x'.repeat(48000)}`)

  const exact = await f.call('POST', '/memory/distill', { body: { text: 'x'.repeat(48000), save: false } })
  assert.equal(exact.inputTruncated, false)
  assert.equal('inputChars' in exact, false)
  assert.equal('processedChars' in exact, false)
  await assert.rejects(f.call('POST', '/memory/distill', { body: { text: 'x'.repeat(64001) } }), { code: 'LH_INVALID_INPUT' })
})
