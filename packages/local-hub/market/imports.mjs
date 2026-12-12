import { createHash } from 'node:crypto'
import { assertKeys, fail } from '../contracts.mjs'
import { repoId } from './hf.mjs'
import { filePath } from './normalize.mjs'

const digest = data => createHash('sha256').update(data).digest('hex')
const STORE = 'market-imports.json'
export async function createMarketImports(ctx) {
  if (!ctx.store?.read || !ctx.store?.write) fail('LH_NOT_READY', 503)
  const saved = await ctx.store.read('state', STORE, { schemaVersion: 1, imports: [] })
  if (saved?.schemaVersion !== 1 || !Array.isArray(saved.imports) || saved.imports.length > 250) fail('LH_STORAGE_UNSAFE', 500)
  function validate(row) {
    assertKeys(row, ['id', 'repo', 'revision', 'displayName', 'file', 'files', 'license', 'gated', 'userApproved', 'trusted', 'source', 'createdAt', 'warnings', 'quant', 'runnable'])
    if (!/^market-[a-f0-9]{64}$/.test(row.id) || row.userApproved !== true || row.trusted !== false || row.source !== 'market'
      || !/^[a-f0-9]{40}$/.test(row.revision) || !Array.isArray(row.files) || !row.files.length || row.files.length > 128 || !Number.isFinite(Date.parse(row.createdAt))) fail('LH_STORAGE_UNSAFE', 500)
    repoId(row.repo); filePath(row.file)
    for (const file of row.files) {
      assertKeys(file, ['name', 'size', 'sha256', 'upstreamSha256', 'kind', 'quant'])
      filePath(file.name)
      if (!Number.isSafeInteger(file.size) || file.size <= 0 || !/^[a-f0-9]{64}$/.test(file.sha256) || !(file.upstreamSha256 === null || file.upstreamSha256 === file.sha256)) fail('LH_STORAGE_UNSAFE', 500)
    }
    if (!row.files.some(file => file.name === row.file) || !row.license || ![true, false, null].includes(row.license.commercialOk)
      || typeof row.license.weights !== 'string' || !Array.isArray(row.warnings) || row.warnings.some(w => !/^[A-Z_]{1,80}$/.test(w))) fail('LH_STORAGE_UNSAFE', 500)
    return structuredClone(row)
  }
  let rows = saved.imports.map(validate), writes = Promise.resolve(), closed = false
  const check = () => { if (closed) fail('LH_CLOSED', 503) }
  function edit(fn, signal) {
    check()
    const operation = writes.then(async () => {
      check(); signal?.throwIfAborted()
      const next = fn(structuredClone(rows))
      if (next.length > 250 || Buffer.byteLength(JSON.stringify(next)) > 800_000) fail('LH_RATE_LIMITED', 429)
      await ctx.store.write('state', STORE, { schemaVersion: 1, imports: next })
      // A cancellation during atomic write must revoke any just-persisted import.
      if (signal?.aborted) { await ctx.store.write('state', STORE, { schemaVersion: 1, imports: rows }); signal.throwIfAborted() }
      rows = next
      ctx.events?.publish?.('market.imports.updated', { count: rows.length })
    })
    writes = operation.catch(() => {}); return operation
  }
  return Object.freeze({
    list() { check(); return structuredClone(rows) },
    isApproved(id) { check(); return rows.some(row => row.id === id && row.userApproved === true && row.trusted === false && row.runnable) },
    async register(plan, result, { signal } = {}) {
      check()
      const files = plan.files.map(file => {
        const actual = result.files.find(item => item.name === file.name)
        if (!actual || actual.size !== file.size || !/^[a-f0-9]{64}$/.test(actual.sha256) || file.sha256 && actual.sha256 !== file.sha256) fail('LH_STORAGE_UNSAFE', 500)
        return { name: file.name, size: actual.size, sha256: actual.sha256, upstreamSha256: file.sha256, kind: file.kind, quant: file.quant }
      })
      const primary = files.find(file => file.kind === 'weights' && /\.gguf$/i.test(file.name)) ?? files[0]
      const sharded = /-\d{5}-of-\d{5}\.gguf$/i.test(primary.name)
      const ggufs = files.filter(file => file.kind === 'weights' && /\.gguf$/i.test(file.name))
      const runnable = primary.kind === 'weights' && /\.gguf$/i.test(primary.name) && (sharded || ggufs.length === 1)
      const row = validate({ id: `market-${digest(JSON.stringify({ repo: plan.id, revision: plan.revision, files: files.map(file => [file.name, file.sha256]) }))}`,
        repo: plan.id, revision: plan.revision, displayName: `${plan.id.split('/')[1]} · ${primary.quant ?? primary.name}`, file: primary.name, files,
        license: { code: 'unknown', weights: plan.license, commercialOk: plan.commercialOk }, gated: plan.gated, userApproved: true, trusted: false, source: 'market',
        createdAt: new Date((ctx.clock ?? Date.now)()).toISOString(), warnings: [...new Set([...plan.warnings, ...(runnable ? [] : ['NOT_A_RUNNABLE_GGUF'])])], quant: primary.quant, runnable })
      await edit(current => [...current.filter(item => item.id !== row.id), row], signal)
      return structuredClone(row)
    },
    async resolve(id) {
      check()
      const row = rows.find(row => row.id === id && row.userApproved === true && row.trusted === false && row.runnable)
      if (!row || typeof ctx.downloads?.resolveExternal !== 'function') return null
      const files = []
      for (const file of row.files) {
        const actual = await ctx.downloads.resolveExternal(file)
        if (!actual || actual.sha256 !== file.sha256 || actual.size !== file.size) return null
        files.push({ ...file, path: actual.path })
      }
      const primary = files.find(file => file.name === row.file)
      if (!primary || !rows.some(item => item.id === id)) return null
      let modelPath = primary.path
      if (/-\d{5}-of-\d{5}\.gguf$/i.test(primary.name)) {
        // llama.cpp discovers additional shards by sibling filename. B1 owns a
        // checked derived layout; no user path, symlink or second downloader.
        if (!ctx.downloads.resolveExternalLayout) fail('LH_NOT_READY', 503)
        const layout = await ctx.downloads.resolveExternalLayout(files.filter(file => file.kind === 'weights'))
        modelPath = layout.files.find(file => file.name === row.file)?.path
        if (!modelPath) fail('LH_STORAGE_UNSAFE', 500)
      }
      return { path: modelPath, sha256: primary.sha256, size: primary.size, repo: row.repo, revision: row.revision, file: row.file,
        license: structuredClone(row.license), userApproved: true, trusted: false, source: 'market', quant: row.quant, displayName: row.displayName,
        warnings: [...row.warnings], files, ...(files.find(file => file.kind === 'mmproj') ? { mmproj: files.find(file => file.kind === 'mmproj').path } : {}) }
    },
    async remove(id) {
      if (!/^market-[a-f0-9]{64}$/.test(id)) fail('LH_INVALID_INPUT')
      if (!rows.some(row => row.id === id)) fail('LH_NOT_FOUND', 404)
      await edit(current => current.filter(row => row.id !== id)); return { removed: id }
    },
    async close() { if (closed) return; await writes; closed = true },
  })
}
