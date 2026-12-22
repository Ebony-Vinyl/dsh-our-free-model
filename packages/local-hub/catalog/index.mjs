import * as fs from 'node:fs/promises'
import path from 'node:path'
import { verify, createHash } from 'node:crypto'
import { json, publicKey, safeAbsolute } from '../../../src/plugin-platform/sources/security.mjs'
import { protectDirectory, boundary, writeAtomic, managerLock } from '../../../src/plugin-platform/helpers/filesystem.mjs'
import { fail } from '../contracts.mjs'
import { validateDocument, validateEngineEntry, validateModelEntry, validatePublicUrl, normalizeEngineId } from './schema.mjs'
import builtinData from './builtin.json' with { type: 'json' }
export { calculateFit } from './fit.mjs'
export { validateDocument, validateEngineEntry, validateModelEntry } from './schema.mjs'

export const BUILTIN_CATALOG = validateDocument(builtinData)
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
// Only exact, source-reviewed bundled rows carry local admission. A registration
// or an edited document cannot acquire trust by copying a reviewed:true flag.
const reviewedBuiltins = new Map([...BUILTIN_CATALOG.models, ...BUILTIN_CATALOG.engines]
  .filter(row => row.reviewed === true).map(row => [row.id, digest(JSON.stringify(row))]))
export function verifySignedCatalog(bytes, signature, keys) {
  // Native source verifyIndex signs canonical JSON. This protocol intentionally
  // signs the EXACT response bytes; reuse its bounded JSON and Ed25519 key parser.
  if (!(bytes instanceof Uint8Array) || bytes.byteLength > 2 * 1024 * 1024 || typeof signature !== 'string' || !/^[A-Za-z0-9+/]{86}==$/.test(signature)) fail('LH_INVALID_INPUT')
  const key = keys.find(row => verify(null, bytes, publicKey(row.spki), Buffer.from(signature, 'base64')))
  if (!key) fail('LH_FORBIDDEN', 403)
  return { document: validateDocument(json(bytes, 2 * 1024 * 1024)), keyId: key.id, sha256: digest(bytes) }
}
async function limitedBody(response, max, signal) {
  if (!response.ok) { await response.body?.cancel(); fail('LH_OPERATION_FAILED', 502) }
  const chunks = []; let size = 0
  for await (const chunk of response.body ?? []) {
    signal?.throwIfAborted(); size += chunk.byteLength
    if (size > max) { await response.body?.cancel().catch(() => {}); fail('LH_BODY_TOO_LARGE', 413) }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks)
}
export async function createCatalogService({ dataDir, trustKeys = [], network = null, refreshSource = null, startupSignal,
  builtin = BUILTIN_CATALOG, builtinTrusted = false, clock = Date.now } = {}) {
  let document = validateDocument(builtin), currentDigest = digest(Buffer.from(JSON.stringify(document))), closed = false, refreshing = false
  let documentTrusted = builtinTrusted === true
  let installedResolver = null
  const registered = new Map()
  let storage = null, unlock = null
  if (dataDir) {
    storage = await protectDirectory(safeAbsolute(path.join(dataDir, 'state', 'catalog')), { signal: startupSignal })
    unlock = await managerLock(storage)
    try {
      const file = await boundary(storage, 'accepted.json')
      const saved = JSON.parse(await fs.readFile(file, 'utf8'))
      if (typeof saved?.payload !== 'string') fail('LH_STORAGE_UNSAFE', 500)
      const next = verifySignedCatalog(Buffer.from(saved.payload, 'utf8'), saved.signature, trustKeys)
      if (Date.parse(next.document.generatedAt) < Date.parse(document.generatedAt)) fail('LH_INVALID_INPUT')
      document = next.document; currentDigest = next.sha256; documentTrusted = true
    } catch (error) {
      if (error.code !== 'ENOENT') {
        await unlock()
        if (error instanceof SyntaxError || ['LH_INVALID_INPUT', 'LH_FORBIDDEN'].includes(error.code)) fail('LH_STORAGE_UNSAFE', 500)
        throw error
      }
    }
  }
  const assertOpen = () => { if (closed) fail('LH_CLOSED', 503) }
  function entries() { return [...document.models, ...document.engines, ...registered.values()] }
  function trustedEntry(row) {
    return Boolean(row && [...document.models, ...document.engines].some(entry => entry === row)
      && (documentTrusted || reviewedBuiltins.get(row.id) === digest(JSON.stringify(row))))
  }
  async function resolveInstalledModel(id) {
    assertOpen()
    const missing = { trusted: false, modelId: id, path: null, sha256: null, files: [], engineId: null, capabilities: [] }
    const model = entries().find(row => row.kind === 'model' && row.id === id)
    if (!model || !installedResolver || !trustedEntry(model) || model.bindings?.length !== 1) return missing
    try {
      const result = await installedResolver({ entryId: id })
      if (!result?.files?.length || result.files.length !== model.files.length) return missing
      for (const expected of model.files) if (!result.files.some(file => file.name === expected.name && file.sha256 === expected.sha256 && file.size === expected.size && typeof file.path === 'string' && path.isAbsolute(file.path))) return missing
      const primary = result.files.find(file => file.name === model.bindings[0].params.weights)
      if (!primary) return missing
      return { trusted: true, modelId: id, path: primary.path, sha256: primary.sha256, files: result.files, engineId: model.bindings[0].engineId, capabilities: [...model.capabilities] }
    } catch { return missing }
  }
  return Object.freeze({
    snapshot() { assertOpen(); return { ...structuredClone(document), registered: structuredClone([...registered.values()]), trust: { source: 'builtin-or-verified-refresh', verified: documentTrusted, sha256: currentDigest } } },
    list({ kind } = {}) { assertOpen(); return structuredClone(entries().filter(row => !kind || row.kind === kind)) },
    get(id) { assertOpen(); return structuredClone(entries().find(row => row.id === id) ?? null) },
    // Host-only compatibility projection. A schema-valid registration does not
    // acquire document trust; engine admission additionally requires every pin.
    getAdmitted(id) {
      assertOpen()
      const row = entries().find(entry => entry.id === id)
      if (!row) return null
      const trusted = trustedEntry(row)
      const reviewed = trusted && (row.kind !== 'engine' || Boolean(row.executables?.length) && row.executables.every(pin => pin.reviewed === true))
      return { ...structuredClone(row), reviewed }
    },
    async listModels({ kind } = {}) { assertOpen(); return structuredClone(entries().filter(row => row.kind === 'model' && (!kind || row.modelKind === kind))) },
    async getModel(id) { assertOpen(); return structuredClone(entries().find(row => row.kind === 'model' && row.id === id) ?? null) },
    bindInstalledDownloads(downloads) {
      assertOpen()
      if (installedResolver || typeof downloads?.resolveInstalled !== 'function') fail('LH_NOT_READY', 503)
      installedResolver = request => downloads.resolveInstalled(request)
    },
    resolveInstalledModel,
    async installedModels() {
      assertOpen()
      const rows = []
      for (const model of entries().filter(row => row.kind === 'model')) {
        const resolved = await resolveInstalledModel(model.id)
        if (resolved.trusted) rows.push({ modelId: model.id, engineId: resolved.engineId, quant: model.quant, path: resolved.path, sha256: resolved.sha256, capabilities: resolved.capabilities })
      }
      return rows
    },
    async resolveModel({ modelId, engineId } = {}) {
      assertOpen()
      const model = entries().find(row => row.kind === 'model' && row.id === modelId)
      const binding = model?.bindings?.find(row => normalizeEngineId(row.engineId) === normalizeEngineId(engineId))
      return { trusted: Boolean(model && binding && Object.keys(binding.params).length > 0 && trustedEntry(model)), entryId: model?.id ?? null,
        files: model?.files.map(file => ({ name: file.name, size: file.size, sha256: file.sha256, url: [...file.urls] })) ?? [], bindings: binding ? structuredClone(binding) : null }
    },
    isTrusted(id) { assertOpen(); return trustedEntry(entries().find(row => row.id === id)) },
    async resolveEngine({ engineId, version, os, arch, backend } = {}) {
      assertOpen()
      const row = entries().find(item => item.kind === 'engine' && (item.id === engineId || normalizeEngineId(item.family) === normalizeEngineId(engineId))
        && [item.version, item.release].includes(version) && item.platforms.includes(os) && item.arch === arch && item.backends.includes(backend))
      if (!row) return { trusted: false, entryId: null, version: version ?? null, backend: backend ?? null, file: null, executables: [], capabilities: [] }
      const file = row.files.find(item => item.role === 'engine')
      const executables = structuredClone(row.executables ?? [])
      return { trusted: trustedEntry(row) && Boolean(file) && executables.length > 0 && executables.every(item => item.reviewed === true),
        entryId: row.id, version: row.release ?? row.version, backend,
        file: file ? { name: file.name, size: file.size, sha256: file.sha256, url: [...file.urls] } : null, executables, capabilities: [...row.capabilities] }
    },
    register(entry) {
      assertOpen()
      const valid = entry.kind === 'engine' ? validateEngineEntry(entry) : validateModelEntry(entry)
      if (entries().some(row => row.id === valid.id)) fail('LH_DUPLICATE_ID', 409)
      registered.set(valid.id, valid)
      return () => registered.delete(valid.id)
    },
    async refresh({ bytes, signature, signal } = {}) {
      assertOpen()
      if (refreshing) fail('LH_BUSY', 409)
      refreshing = true
      try {
        if (bytes === undefined) {
          if (!refreshSource || typeof network?.fetch !== 'function') fail('LH_NOT_READY', 503)
          const address = validatePublicUrl(refreshSource.url), sigAddress = validatePublicUrl(refreshSource.signatureUrl)
          const opts = { method: 'GET', credentials: 'omit', redirect: 'error', headers: { Accept: 'application/json' }, signal: AbortSignal.any([AbortSignal.timeout(20_000), ...(signal ? [signal] : [])]) }
          bytes = await limitedBody(await network.fetch(address.href, opts), 2 * 1024 * 1024, signal)
          signature = (await limitedBody(await network.fetch(sigAddress.href, opts), 200, signal)).toString('utf8').trim()
        }
        const next = verifySignedCatalog(bytes, signature, trustKeys)
        assertOpen()
        const nextAt = Date.parse(next.document.generatedAt), oldAt = Date.parse(document.generatedAt)
        if (nextAt < oldAt || (nextAt === oldAt && next.sha256 !== currentDigest) || nextAt > clock() + 5 * 60_000) fail('LH_INVALID_INPUT', 409)
        if ([...registered.keys()].some(id => [...next.document.models, ...next.document.engines].some(row => row.id === id))) fail('LH_DUPLICATE_ID', 409)
        signal?.throwIfAborted()
        if (storage) await writeAtomic(storage, 'accepted.json', { payload: Buffer.from(bytes).toString('utf8'), signature })
        document = next.document; currentDigest = next.sha256; documentTrusted = true
        return { generatedAt: document.generatedAt, sha256: currentDigest, models: document.models.length, engines: document.engines.length, keyId: next.keyId }
      } finally { refreshing = false }
    },
    async close() { if (closed) return; closed = true; await unlock?.() },
  })
}
