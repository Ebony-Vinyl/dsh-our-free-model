import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { parseGrant, parseSources, parseTrust, officialSources, officialTrust } from './config.mjs'
import { readIndex } from './adapters.mjs'
import { readBytes, authorize } from './transport.mjs'
import { compareVersions, exact, fail, HASH, ID, json, need, objectHash, safeAbsolute, sha256, stableStringify, verifyIndex } from './security.mjs'

export { officialSources, officialTrust, stableStringify }
export const DEFAULT_LIMITS = Object.freeze({ maxIndexBytes: 16 * 1024 * 1024, maxCacheBytes: 64 * 1024 * 1024, maxHistoryRecords: 64, maxPackages: 10000, maxVersions: 256, maxFiles: 128, maxFileBytes: 4 * 1024 * 1024, maxArtifactBytes: 64 * 1024 * 1024, timeoutMs: 10000, ttlMs: 6 * 60 * 60 * 1000, maxStaleMs: 30 * 24 * 60 * 60 * 1000, maxLocks: 1024 })
const copy = value => structuredClone(value)
const errorCode = error => typeof error?.code === 'string' && /^[A-Z0-9_]+$/.test(error.code) ? error.code : 'SOURCE_FAILED'
function atomic(file, bytes) {
  safeAbsolute(file); fs.mkdirSync(path.dirname(file), { recursive: true }); safeAbsolute(file)
  const temporary = `${file}.${randomUUID()}.tmp`
  try { fs.writeFileSync(temporary, bytes, { flag: 'wx', mode: 0o600 }); safeAbsolute(file); fs.renameSync(temporary, file) }
  finally { if (fs.existsSync(temporary)) fs.unlinkSync(temporary) }
}
function readFile(file, maximum) { safeAbsolute(file); const stat = fs.lstatSync(file); need(stat.isFile() && stat.size <= maximum, 'CACHE_SIZE_LIMIT'); const bytes = fs.readFileSync(file); need(bytes.length <= maximum, 'CACHE_SIZE_LIMIT'); return bytes }

class SourceCatalog {
  #sources; #trust; #grants; #states = new Map(); #locks = new Map(); #revoked = new Set(); #closed = false; #refreshing = false; #generation = 0
  constructor({ directory, sources, trust, grants = [], network = {}, environment = process.env, limits = {}, clock = () => Date.now(), identityPolicy = {} } = {}) {
    this.directory = safeAbsolute(directory); fs.mkdirSync(this.directory, { recursive: true }); safeAbsolute(this.directory)
    exact(limits, Object.keys(DEFAULT_LIMITS)); this.limits = { ...DEFAULT_LIMITS, ...limits }
    for (const [key, value] of Object.entries(this.limits)) need(Number.isSafeInteger(value) && value > 0 && value <= DEFAULT_LIMITS[key], 'INVALID_SOURCE_LIMIT')
    this.clock = clock; this.network = copy(network); this.environment = { ...environment }; this.identityPolicy = copy(identityPolicy)
    this.#sources = parseSources(sources); this.#trust = parseTrust(trust)
    need(Array.isArray(grants) && grants.length <= 64, 'INVALID_SOURCE_GRANTS'); this.#grants = new Map()
    for (const grant of grants) { const row = parseGrant(grant); need(this.#sources.some(source => source.id === row.sourceId), 'SOURCE_NOT_FOUND'); need(!this.#grants.has(row.sourceId), 'DUPLICATE_SOURCE_GRANT'); this.#grants.set(row.sourceId, row) }
    // With no explicit grants, every built-in source is approved: the default
    // set is the official native index plus its legacy fallback, and approving
    // only the first would make the fallback unreachable by construction.
    if (sources === undefined) for (const source of this.#sources) this.#grants.set(source.id, { sourceId: source.id, enabled: true })
  }
  #access(source) {
    need(!this.#closed, 'SOURCES_CLOSED')
    const grant = this.#grants.get(source.id); need(grant?.enabled === true, 'SOURCE_NOT_APPROVED')
    need(!this.#revoked.has(source.authority), 'SOURCE_TRUST_REVOKED')
    const keys = (this.#trust.get(source.authority) ?? []).filter(key => !this.#revoked.has(`${source.authority}/${key.id}`))
    const unsigned = source.kind === 'local' && grant.unsignedLocal === true
    need(keys.length > 0 || unsigned, 'SOURCE_AUTHORITY_UNTRUSTED')
    return { keys, unsigned }
  }
  #verify(source, record, historical = false) {
    const { keys, unsigned } = this.#access(source)
    const mirror = source.mirrors.find(row => row.id === record.mirrorId); need(mirror, 'CACHE_MIRROR_MISMATCH')
    need(record.sourceFingerprint === source.fingerprint && Number.isSafeInteger(record.fetchedAt) && record.fetchedAt >= 0 && record.fetchedAt <= this.clock() && (historical || this.clock() - record.fetchedAt <= this.limits.maxStaleMs), 'CACHE_BINDING_INVALID')
    need(Buffer.byteLength(JSON.stringify(record.document)) <= this.limits.maxIndexBytes, 'INDEX_SIZE_LIMIT')
    const indexDigest = objectHash(record.document); need(record.indexDigest === indexDigest, 'CACHE_DIGEST_MISMATCH')
    let keyId = null, trustState
    if (record.signature) { keyId = verifyIndex(record.document, record.signature, keys); trustState = 'SIGNED_AUTHORITY' }
    else { need(unsigned, 'SIGNATURE_REQUIRED'); trustState = 'UNSIGNED_LOCAL_DEVELOPMENT' }
    const parsed = readIndex(record.document, { source, mirror, limits: this.limits, policy: this.identityPolicy })
    need(Date.parse(parsed.generatedAt) <= this.clock() + 5 * 60 * 1000, 'INDEX_FROM_FUTURE')
    const history = record.history ?? []
    need(Array.isArray(history) && history.length <= this.limits.maxHistoryRecords && (!historical || history.length === 0), 'CACHE_HISTORY_LIMIT')
    const historyRecords = history.map(saved => this.#verify(source, saved, true))
    const knownVersions = new Map()
    for (const item of [...historyRecords, parsed]) for (const row of item.rows) {
      const identity = `${row.id}/${row.version}`, digest = row.artifactDigest ?? row.legacyDigest
      need(!knownVersions.has(identity) || knownVersions.get(identity) === digest, 'IMMUTABLE_VERSION_CONFLICT'); knownVersions.set(identity, digest)
    }
    return { ...record, ...parsed, indexDigest, keyId, trustState, knownVersions, historyRecords }
  }
  #stillAuthorized(source, snapshot) {
    const { keys, unsigned } = this.#access(source)
    need(snapshot.sourceFingerprint === source.fingerprint && this.clock() - snapshot.fetchedAt <= this.limits.maxStaleMs, 'CACHE_BINDING_INVALID')
    if (snapshot.trustState === 'SIGNED_AUTHORITY') need(keys.some(key => key.id === snapshot.keyId), 'SOURCE_TRUST_REVOKED')
    else need(unsigned, 'SIGNATURE_REQUIRED')
  }
  #cachePath(source) { return path.join(this.directory, 'indexes', `${source.id}.json`) }
  #cached(source) {
    try { return this.#verify(source, json(readFile(this.#cachePath(source), this.limits.maxCacheBytes), this.limits.maxCacheBytes)) }
    catch (error) { if (error.code === 'ENOENT') return null; throw error }
  }
  #binding(source, snapshot) { return { sourceId: source.id, authority: source.authority, sourceKind: source.kind, locator: copy(source.locator ?? null), priority: source.priority, mirrorId: snapshot.mirrorId, indexDigest: snapshot.indexDigest, generatedAt: snapshot.generatedAt, fetchedAt: snapshot.fetchedAt, trust: snapshot.trustState, keyId: snapshot.keyId } }
  async #refreshOne(source, { force, offline, signal }) {
    const attempts = []
    let cached
    try { this.#access(source); cached = this.#cached(source) }
    catch (error) { attempts.push({ stage: 'cache', code: errorCode(error) }) }
    try {
      this.#access(source)
      if (cached && (offline || !force && this.clock() - cached.fetchedAt < this.limits.ttlMs)) return { source, snapshot: cached, state: offline || this.clock() - cached.fetchedAt >= this.limits.ttlMs ? 'stale' : 'cached', attempts }
      need(!offline, 'OFFLINE_CACHE_UNAVAILABLE')
      for (const mirror of source.mirrors) {
        if (signal?.aborted) fail('CANCELLED')
        try {
          this.#access(source)
          const common = { source, mirror, signal, timeoutMs: this.limits.timeoutMs, network: this.network, environment: this.environment }
          const indexRead = await readBytes(mirror.indexUrl, { ...common, maximum: this.limits.maxIndexBytes })
          const document = json(indexRead.bytes, this.limits.maxIndexBytes)
          const signature = mirror.signatureUrl ? (await readBytes(mirror.signatureUrl, { ...common, maximum: 1024 })).bytes.toString('utf8').trim() : ''
          const record = { sourceFingerprint: source.fingerprint, mirrorId: mirror.id, fetchedAt: this.clock(), document, signature, indexDigest: objectHash(document) }
          let checked = this.#verify(source, record)
          if (cached) {
            need(Date.parse(checked.generatedAt) >= Date.parse(cached.generatedAt), 'INDEX_ROLLBACK_DENIED')
            need(checked.generatedAt !== cached.generatedAt || checked.indexDigest === cached.indexDigest, 'INDEX_TIMESTAMP_CONFLICT')
            for (const row of checked.rows) {
              const prior = cached.knownVersions.get(`${row.id}/${row.version}`)
              if (prior) need(prior === (row.artifactDigest ?? row.legacyDigest), 'IMMUTABLE_VERSION_CONFLICT')
            }
            const currentIds = new Set(checked.rows.map(row => `${row.id}/${row.version}`))
            const historicalIds = new Set(cached.historyRecords.flatMap(item => item.rows.map(row => `${row.id}/${row.version}`)))
            const history = [...(cached.history ?? [])]
            if (cached.rows.some(row => !currentIds.has(`${row.id}/${row.version}`) && !historicalIds.has(`${row.id}/${row.version}`))) {
              history.push(Object.fromEntries(['sourceFingerprint', 'mirrorId', 'fetchedAt', 'document', 'signature', 'indexDigest'].map(key => [key, cached[key]])))
            }
            record.history = history.filter(saved => {
              const parsed = readIndex(saved.document, { source, mirror: source.mirrors.find(row => row.id === saved.mirrorId), limits: this.limits, policy: this.identityPolicy })
              return parsed.rows.some(row => !currentIds.has(`${row.id}/${row.version}`))
            })
            checked = this.#verify(source, record)
          }
          const cacheBytes = Buffer.from(JSON.stringify(record)); need(cacheBytes.length <= this.limits.maxCacheBytes, 'CACHE_HISTORY_LIMIT')
          atomic(this.#cachePath(source), cacheBytes)
          return { source, snapshot: checked, state: 'fresh', attempts: [...attempts, { stage: 'index', mirrorId: mirror.id, code: 'OK', redirects: indexRead.redirects }] }
        } catch (error) {
          if (signal?.aborted || error.code === 'CANCELLED') throw error
          attempts.push({ stage: 'index', mirrorId: mirror.id, code: errorCode(error) })
        }
      }
      if (cached) { this.#verify(source, cached); return { source, snapshot: cached, state: 'stale', attempts } }
      fail('SOURCE_UNAVAILABLE')
    } catch (error) {
      if (signal?.aborted || error.code === 'CANCELLED') throw error
      return { source, snapshot: null, state: 'unavailable', attempts: [...attempts, { stage: 'source', code: errorCode(error) }] }
    }
  }
  async refresh({ force = false, offline = false, signal } = {}) {
    need(!this.#closed, 'SOURCES_CLOSED'); need(!this.#refreshing, 'SOURCE_REFRESH_BUSY'); need(typeof force === 'boolean' && typeof offline === 'boolean', 'INVALID_REFRESH_OPTIONS')
    if (signal?.aborted) fail('CANCELLED')
    this.#refreshing = true
    try {
      const staged = new Map(); let next = 0
      const workers = await Promise.allSettled(Array.from({ length: Math.min(4, this.#sources.length) }, async () => {
        while (next < this.#sources.length) { const source = this.#sources[next++]; staged.set(source.id, await this.#refreshOne(source, { force, offline, signal })) }
      }))
      const failed = workers.find(result => result.status === 'rejected'); if (failed) throw failed.reason
      if (signal?.aborted) fail('CANCELLED')
      need(!this.#closed, 'SOURCES_CLOSED')
      // Same authority may have multiple transports, but immutable identities cannot disagree.
      const identities = new Map()
      for (const state of staged.values()) for (const row of state.snapshot?.rows ?? []) {
        const name = `${state.source.authority}/${row.id}/${row.version}`, digest = row.artifactDigest ?? row.legacyDigest
        const matches = identities.get(name) ?? []; matches.push({ state, digest }); identities.set(name, matches)
      }
      for (const matches of identities.values()) if (new Set(matches.map(item => item.digest)).size > 1) for (const { state } of matches) { state.state = 'unavailable'; state.snapshot = null; state.attempts.push({ stage: 'authority', code: 'IMMUTABLE_VERSION_CONFLICT' }) }
      this.#states = staged; this.#generation++
      return this.status()
    } finally { this.#refreshing = false }
  }
  status() {
    return { generation: this.#generation, sources: this.#sources.map(source => {
      const state = this.#states.get(source.id)
      let denied
      try { this.#access(source) } catch (error) { denied = errorCode(error) }
      return { sourceId: source.id, authority: source.authority, priority: source.priority, state: denied ? 'denied' : state?.state ?? 'not-loaded', ...(state?.snapshot ? this.#binding(source, state.snapshot) : {}), attempts: [...copy(state?.attempts ?? []), ...(denied ? [{ stage: 'authorization', code: denied }] : [])], excluded: copy(state?.snapshot?.exclusions ?? []) }
    }) }
  }
  #entries() {
    const rows = []
    for (const source of this.#sources) {
      const state = this.#states.get(source.id)
      if (!state?.snapshot) continue
      try { this.#stillAuthorized(source, state.snapshot) } catch { continue }
      for (const row of state.snapshot.rows) rows.push({ source, snapshot: state.snapshot, row })
    }
    return rows
  }
  async list({ query = '', sourceId, limit = 50, cursor, ...options } = {}) {
    need(typeof query === 'string' && query.length <= 256 && Number.isSafeInteger(limit) && limit > 0 && limit <= 500, 'INVALID_LIST_OPTIONS')
    need((sourceId === undefined || typeof sourceId === 'string' && ID.test(sourceId)) && (cursor === undefined || typeof cursor === 'string' && cursor.length <= 4096), 'INVALID_LIST_OPTIONS')
    await this.refresh(options)
    const search = query.toLocaleLowerCase(), all = this.#entries().filter(item => (!sourceId || item.source.id === sourceId) && `${item.row.id} ${item.row.manifest.name} ${item.row.manifest.description ?? ''}`.toLocaleLowerCase().includes(search))
    const latest = new Map()
    for (const item of all) { const key = `${item.source.authority}:${item.row.id}`; if (!latest.has(key) || compareVersions(item.row.version, latest.get(key).row.version) > 0) latest.set(key, item) }
    const items = [...latest.values()].sort((a, b) => b.source.priority - a.source.priority || a.source.id.localeCompare(b.source.id) || a.row.id.localeCompare(b.row.id))
    const viewDigest = objectHash({ query, sourceId: sourceId ?? null, rows: items.map(item => [item.source.id, item.row.id, item.snapshot.indexDigest]) })
    let offset = 0
    if (cursor) { let page; try { page = JSON.parse(Buffer.from(cursor, 'base64url')) } catch { fail('INVALID_CURSOR') }; need(page.digest === viewDigest && Number.isSafeInteger(page.offset) && page.offset >= 0 && page.offset <= items.length, 'CURSOR_STALE'); offset = page.offset }
    const selected = items.slice(offset, offset + limit).map(item => this.#public(item))
    return { items: selected, total: items.length, nextCursor: offset + limit < items.length ? Buffer.from(JSON.stringify({ digest: viewDigest, offset: offset + limit })).toString('base64url') : null, ...this.status() }
  }
  #public(item) { const { row, source, snapshot } = item; return { qualifiedId: `${source.id}:${row.id}`, id: row.id, version: row.version, format: row.format, nativeSupported: row.nativeSupported, compatibility: row.compatibility, manifest: copy(row.manifest), artifactDigest: row.artifactDigest, ...(row.legacyDigest ? { legacyDigest: row.legacyDigest } : {}), provenance: this.#binding(source, snapshot) } }
  async versions({ id, sourceId, ...options } = {}) {
    need(typeof id === 'string' && ID.test(id) && (sourceId === undefined || typeof sourceId === 'string' && ID.test(sourceId)), 'INVALID_PACKAGE_ID'); await this.refresh(options)
    return { items: this.#entries().filter(item => item.row.id === id && (!sourceId || item.source.id === sourceId)).sort((a, b) => b.source.priority - a.source.priority || compareVersions(b.row.version, a.row.version)).map(item => this.#public(item)), ...this.status() }
  }
  async resolve({ id, version, sourceId, artifactDigest, ...options } = {}) {
    need(version === undefined || typeof version === 'string' && /^\d+\.\d+\.\d+(?:-[\w.]+)?$/.test(version), 'INVALID_PACKAGE_VERSION')
    need(artifactDigest === undefined || typeof artifactDigest === 'string' && HASH.test(artifactDigest), 'INVALID_ARTIFACT_DIGEST')
    await this.versions({ id, sourceId, ...options })
    let candidates = this.#entries().filter(item => item.row.id === id && (!sourceId || item.source.id === sourceId) && (!version || item.row.version === version) && (!artifactDigest || item.row.artifactDigest === artifactDigest))
    need(candidates.length > 0, 'PACKAGE_NOT_FOUND')
    const authorities = new Set(candidates.map(item => item.source.authority)); need(authorities.size === 1 || sourceId, 'SOURCE_AMBIGUOUS')
    candidates.sort((a, b) => compareVersions(b.row.version, a.row.version) || b.source.priority - a.source.priority || a.source.id.localeCompare(b.source.id))
    const chosen = candidates[0]; this.#verify(chosen.source, chosen.snapshot)
    need(this.#locks.size < this.limits.maxLocks, 'SOURCE_LOCK_LIMIT')
    const lockId = randomUUID(), locked = { ...chosen, public: { ...this.#public(chosen), lockId } }
    this.#locks.set(lockId, locked)
    return copy(locked.public)
  }
  async *fetchArtifact({ resolution, offline = false, signal } = {}) {
    need(typeof offline === 'boolean', 'INVALID_FETCH_OPTIONS')
    const lock = this.#locks.get(resolution?.lockId)
    need(lock && stableStringify(resolution) === stableStringify(lock.public), 'SOURCE_LOCK_INVALID')
    const { source, snapshot, row } = lock
    this.#verify(source, snapshot)
    need(row.format === 'native' && row.nativeSupported, 'UNSUPPORTED_NATIVE_LEGACY_ADAPTER_REQUIRED')
    const mirrors = [...source.mirrors].sort((a, b) => (a.id === snapshot.mirrorId ? -1 : b.id === snapshot.mirrorId ? 1 : 0))
    let total = 0
    for (const file of row.files) {
      if (signal?.aborted) fail('CANCELLED'); this.#stillAuthorized(source, snapshot)
      const cacheFile = path.join(this.directory, 'artifacts', source.id, row.artifactDigest, ...file.path.split('/'))
      let bytes, attempts = []
      try { bytes = readFile(cacheFile, file.bytes); need(bytes.length === file.bytes && sha256(bytes) === file.sha256, 'ARTIFACT_CACHE_DIGEST_MISMATCH') }
      catch (error) { if (error.code !== 'ENOENT') attempts.push({ stage: 'artifact-cache', code: errorCode(error) }); bytes = null }
      if (!bytes && !offline) for (const mirror of mirrors) {
        try {
          this.#stillAuthorized(source, snapshot)
          const url = new URL(file.remotePath, mirror.artifactBaseUrl).href; authorize(url, mirror, source)
          const fetched = await readBytes(url, { source, mirror, signal, timeoutMs: this.limits.timeoutMs, maximum: file.bytes, network: this.network, environment: this.environment })
          need(fetched.bytes.length === file.bytes && sha256(fetched.bytes) === file.sha256, 'ARTIFACT_RESOURCE_DIGEST_MISMATCH')
          bytes = fetched.bytes; attempts.push({ stage: 'artifact', mirrorId: mirror.id, code: 'OK', redirects: fetched.redirects }); break
        } catch (error) { if (signal?.aborted || error.code === 'CANCELLED') throw error; attempts.push({ stage: 'artifact', mirrorId: mirror.id, code: errorCode(error) }) }
      }
      if (!bytes) { const error = new Error(offline ? 'OFFLINE_ARTIFACT_UNAVAILABLE' : 'ARTIFACT_UNAVAILABLE'); error.code = error.message; error.attempts = attempts; throw error }
      this.#stillAuthorized(source, snapshot)
      if (file.path === 'artifact.json') need(stableStringify(json(bytes, this.limits.maxFileBytes)) === stableStringify(row.descriptor), 'ARTIFACT_DESCRIPTOR_LOCK_MISMATCH')
      total += bytes.length; need(total <= this.limits.maxArtifactBytes, 'ARTIFACT_TOTAL_LIMIT')
      atomic(cacheFile, bytes)
      yield { path: file.path, bytes, sha256: file.sha256, expectedBytes: file.bytes, provenance: { ...this.#binding(source, snapshot), attempts } }
    }
  }
  setGrant(grant) { const checked = parseGrant(grant); need(this.#sources.some(source => source.id === checked.sourceId), 'SOURCE_NOT_FOUND'); this.#grants.set(checked.sourceId, checked); this.#generation++; return this.status() }
  revokeTrust(authority, keyId) { need(ID.test(authority) && (keyId === undefined || ID.test(keyId)), 'INVALID_TRUST_REVOCATION'); this.#revoked.add(keyId ? `${authority}/${keyId}` : authority); this.#generation++; return this.status() }
  release(lockId) { return this.#locks.delete(lockId) }
  close() { this.#closed = true; this.#locks.clear(); this.#states.clear() }
}

/** Only the trusted host can construct configuration/grants or call mutation methods. */
export async function openSources(options) { return new SourceCatalog(options) }
