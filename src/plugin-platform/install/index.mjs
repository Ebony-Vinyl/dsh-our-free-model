import * as fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { inspect } from 'node:util'
import { assertContract } from '../../../packages/plugin-sdk/src/index.mjs'
import { inspectPackage } from '../loader.mjs'
import { requireAdmission, requireCompatible } from '../capabilities.mjs'
import { protectDirectory, plain, boundary, contained, removeOwned, managerLock, writeAtomic } from './disk.mjs'
import { resolvePlan, metadata, validateResolution } from './plan.mjs'
import { relativeFile, packageId, exactVersion, HASH } from './paths.mjs'
import { fail, safeError, checkAbort, bounded, waitFor, leased } from './errors.mjs'
export { InstallError } from './errors.mjs'

const clone = value => structuredClone(value)
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const stable = value => JSON.stringify(value, (_key, row) => row && typeof row === 'object' && !Array.isArray(row) ? Object.fromEntries(Object.keys(row).sort().map(key => [key, row[key]])) : row)
const fresh = () => ({ format: 'ofm-install-state/1', revision: 0, active: {}, builtins: {}, history: {}, retained: {}, settings: {}, credentialEpochs: {} })
const runtimeOwners = new WeakSet()
const recordCount = state => Object.keys(state.active).length + Object.keys(state.builtins).length + Object.keys(state.retained).length + Object.values(state.history).reduce((n, rows) => n + rows.length, 0)
const dataId = value => { if (typeof value !== 'string' || !/^[a-f0-9-]{36}$/.test(value)) fail('INSTALL_RECOVERY_REQUIRED'); return value }

function checkJsonDepth(value, maxDepth = 64) {
  const stack = [[value, 0]]
  while (stack.length) {
    const [node, depth] = stack.pop()
    if (depth > maxDepth) fail('INSTALL_RECOVERY_REQUIRED')
    if (node && typeof node === 'object') {
      for (const child of Object.values(node)) if (child && typeof child === 'object') stack.push([child, depth + 1])
    }
  }
}

async function readJson(file, maximum = 16 * 1024 * 1024) {
  const stat = await plain(file); if (stat.size > maximum) fail('INSTALL_RECOVERY_REQUIRED')
  try {
    const value = JSON.parse(await fs.readFile(file, 'utf8'))
    checkJsonDepth(value)
    return value
  } catch { fail('INSTALL_RECOVERY_REQUIRED') }
}
async function ancestors(input) {
  let cursor = path.resolve(input)
  for (;;) {
    const stat = await fs.lstat(cursor).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error))
    if (stat?.isSymbolicLink()) fail('INSTALL_STORAGE_UNSAFE')
    const next = path.dirname(cursor); if (next === cursor) return; cursor = next
  }
}

/** One trusted host owns all runtime mutations and all on-disk installation state. */
class InstallStore {
  #root; #sources; #runtime; #verify; #migrations; #preflight; #authorize; #phasePort; #release
  #state = fresh(); #identities = { format: 'ofm-install-identities/1', versions: {} }; #plans = new Map(); #tail = Promise.resolve()
  #closed = false; #closing = false; #faulted = false; #closePromise; #operations = new Set()
  constructor(root, release, options) {
    this.#root = root; this.#release = release; this.#sources = options.sources; this.#runtime = options.runtime
    this.#verify = options.verifyArtifact; this.#migrations = options.migrations ?? {}; this.#preflight = options.preflight; this.#authorize = options.authorize; this.#phasePort = options.onPhase
  }
  [inspect.custom]() { return this.snapshot() }
  toJSON() { return this.snapshot() }
  #open() { if (this.#closed || this.#closing) fail('INSTALL_CLOSED'); if (this.#faulted) fail('INSTALL_RECOVERY_REQUIRED') }
  #artifact(hash) { if (!HASH.test(hash)) fail('INSTALL_RECOVERY_REQUIRED'); return contained(this.#root, path.join(this.#root, 'artifacts', hash)) }
  #data(id, generation) { packageId(id); dataId(generation); return contained(this.#root, path.join(this.#root, 'data', id, generation)) }
  #record(row, id) {
    if (!row || row.id !== id || !HASH.test(row.artifactDigest) || !HASH.test(row.runtimeContentSha256) || row.manifest?.id !== id || row.manifest.version !== row.version || typeof row.enabled !== 'boolean' || !row.resolution || row.resolution.format !== 'native' || row.resolution.nativeSupported !== true || typeof row.resolution.lockId !== 'string' || row.resolution.artifactDigest !== row.artifactDigest || row.resolution.id !== id || row.resolution.version !== row.version || stable(row.manifest) !== stable(row.resolution.manifest) || typeof row.provenance?.sourceId !== 'string' || typeof row.provenance?.authority !== 'string' || !HASH.test(row.provenance?.indexDigest) || !['builtin', 'overlay'].includes(row.origin)) fail('INSTALL_RECOVERY_REQUIRED')
    packageId(id); exactVersion(row.version); dataId(row.dataId); assertContract('ManifestV3', row.manifest)
    if (metadata(row.manifest).dataVersion !== row.dataVersion || stable(row.provenance) !== stable(row.resolution.provenance)) fail('INSTALL_RECOVERY_REQUIRED')
  }
  async restore(signal) {
    for (const name of ['artifacts', 'staging', 'data']) { const dir = path.join(this.#root, name); await fs.mkdir(dir, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error }); await plain(dir, { directory: true }) }
    if (await plain(path.join(this.#root, 'state.json'), { missing: true })) {
      const state = await readJson(path.join(this.#root, 'state.json'))
      if (state.format !== 'ofm-install-state/1' || !Number.isSafeInteger(state.revision) || state.revision < 0 || ['active', 'builtins', 'history', 'retained', 'settings'].some(key => !state[key] || Array.isArray(state[key]) || typeof state[key] !== 'object') || Object.keys(state.active).length > 256 || Object.keys(state.settings).length > 512) fail('INSTALL_RECOVERY_REQUIRED')
      if (state.credentialEpochs !== undefined) {
        if (!state.credentialEpochs || typeof state.credentialEpochs !== 'object' || Array.isArray(state.credentialEpochs) || Object.keys(state.credentialEpochs).length > 4096) fail('INSTALL_RECOVERY_REQUIRED')
        for (const [id, epoch] of Object.entries(state.credentialEpochs)) { packageId(id); dataId(epoch) }
      }
      for (const key of ['active', 'builtins', 'retained']) for (const [id, row] of Object.entries(state[key])) this.#record(row, id)
      for (const [id, rows] of Object.entries(state.history)) { if (!Array.isArray(rows) || rows.length > 32) fail('INSTALL_RECOVERY_REQUIRED'); for (const row of rows) this.#record(row, id) }
      for (const [id, setting] of Object.entries(state.settings)) { packageId(id); if (setting.pin !== null && setting.pin !== undefined) exactVersion(setting.pin); if (setting.channel !== undefined && !['stable', 'preview'].includes(setting.channel)) fail('INSTALL_RECOVERY_REQUIRED') }
      this.#state = state
    }
    if (await plain(path.join(this.#root, 'identities.json'), { missing: true })) {
      const identities = await readJson(path.join(this.#root, 'identities.json'))
      if (identities.format !== 'ofm-install-identities/1' || !identities.versions || typeof identities.versions !== 'object' || Array.isArray(identities.versions) || Object.keys(identities.versions).length > 4096) fail('INSTALL_RECOVERY_REQUIRED')
      for (const [key, value] of Object.entries(identities.versions)) { const at = key.lastIndexOf('@'); packageId(key.slice(0, at)); exactVersion(key.slice(at + 1)); if (!HASH.test(value)) fail('INSTALL_RECOVERY_REQUIRED') }
      this.#identities = identities
    }
    const records = [...Object.values(this.#state.active), ...Object.values(this.#state.builtins), ...Object.values(this.#state.retained), ...Object.values(this.#state.history).flat()]
    if (records.length > 1024) fail('INSTALL_RECOVERY_REQUIRED')
    for (const row of records) {
      checkAbort(signal)
      if (this.#identities.versions[`${row.id}@${row.version}`] !== row.artifactDigest) fail('INSTALL_RECOVERY_REQUIRED')
      await plain(this.#data(row.id, row.dataId), { directory: true })
    }
    this.#assertGraph(this.#state.active)
    if (await plain(path.join(this.#root, 'journal.json'), { missing: true })) {
      const journal = await readJson(path.join(this.#root, 'journal.json'))
      if (journal.format !== 'ofm-install-journal/1' || typeof journal.transactionId !== 'string' || !['resolving', 'fetching', 'verified', 'prepared', 'committed', 'runtimeApplied', 'done', 'rolledBack', 'failed'].includes(journal.phase)) fail('INSTALL_RECOVERY_REQUIRED')
      if (journal.beforeDigest !== undefined && (![journal.beforeDigest, journal.afterDigest].every(value => HASH.test(value)) || ![journal.beforeDigest, journal.afterDigest].includes(digest(stable(this.#state))))) fail('INSTALL_RECOVERY_REQUIRED')
    }
    for (const name of await fs.readdir(path.join(this.#root, 'staging'))) await removeOwned(this.#root, path.join(this.#root, 'staging', name))
    await this.#cleanData()
    // The committed state is authoritative. Never call migration/preflight/business
    // hooks on restart; reverify immutable bytes and mount metadata only.
    if (this.#runtime.listInstalled().length) fail('INSTALL_RUNTIME_NOT_EMPTY')
    try {
      const verified = new Set(), activeInputs = new Map()
      for (const row of records) {
        if (verified.has(row.artifactDigest)) continue
        const { input } = await this.#verified(row, undefined, signal)
        verified.add(row.artifactDigest)
        if (this.#state.active[row.id] === row) activeInputs.set(row.id, input)
      }
      for (const row of Object.values(this.#state.active)) {
        checkAbort(signal)
        await this.#runtime.install(activeInputs.get(row.id), { enabled: row.enabled })
      }
    }
    catch (error) { for (const row of Object.values(this.#state.active)) await this.#runtime.uninstall(row.id).catch(() => {}); throw safeError(error, 'INSTALL_RECOVERY_REQUIRED') }
    await writeAtomic(this.#root, 'state.json', this.#state); await writeAtomic(this.#root, 'identities.json', this.#identities)
  }
  async #cleanData() {
    const retained = new Set()
    for (const rows of [Object.values(this.#state.active), Object.values(this.#state.builtins), Object.values(this.#state.retained), ...Object.values(this.#state.history)]) for (const row of rows) retained.add(`${row.id}/${row.dataId}`)
    const parent = path.join(this.#root, 'data')
    await plain(parent, { directory: true })
    for (const id of await fs.readdir(parent)) {
      packageId(id); const dir = path.join(parent, id); await plain(dir, { directory: true })
      for (const generation of await fs.readdir(dir)) if (!retained.has(`${id}/${generation}`)) await removeOwned(this.#root, path.join(dir, generation))
    }
  }
  async #verified(row, directory = this.#artifact(row.artifactDigest), signal) {
    checkAbort(signal)
    await ancestors(directory)
    let files = 0, directories = 0, bytes = 0
    const visit = async (parent, prefix = '') => {
      await plain(parent, { directory: true }); if (++directories > 1024) fail('INSTALL_ARTIFACT_LIMIT')
      for (const name of await fs.readdir(parent)) {
        checkAbort(signal); const relative = prefix + name; relativeFile(relative)
        const file = path.join(parent, name), stat = await fs.lstat(file)
        if (stat.isDirectory() && !stat.isSymbolicLink()) await visit(file, relative + '/')
        else { await plain(file); if (++files > 129 || stat.size > 4 * 1024 * 1024 || (bytes += stat.size) > 68 * 1024 * 1024) fail('INSTALL_ARTIFACT_LIMIT') }
      }
    }
    await visit(directory)
    let checked
    try { checked = await leased(portSignal => this.#verify(directory, { expectedDigest: row.artifactDigest, provenance: clone(row.provenance), signal: portSignal }), signal) } catch (error) { throw safeError(error, 'INSTALL_VERIFY_FAILED') }
    const descriptor = checked?.descriptor, runtime = checked?.runtime
    if (descriptor?.digest !== row.artifactDigest || descriptor.id !== row.id || descriptor.version !== row.version || !runtime?.manifest || stable(runtime.manifest) !== stable(row.manifest) || runtime.runtimeContentSha256 !== descriptor.runtimeContentSha256 || (row.runtimeContentSha256 !== undefined && row.runtimeContentSha256 !== runtime.runtimeContentSha256)) fail('INSTALL_IDENTITY_MISMATCH')
    const input = { root: path.join(directory, 'files'), manifest: runtime.manifest, files: runtime.files, runtimeContentSha256: runtime.runtimeContentSha256, artifactDigest: descriptor.digest }
    const inspected = inspectPackage(input)
    requireAdmission(input.manifest, 'install', this.#runtime.identityPolicy); requireCompatible(input.manifest, this.#runtime.host)
    return { descriptor, runtime, input: inspected.descriptor }
  }
  async #mount(row) { const checked = await this.#verified(row); await this.#runtime.install(checked.input, { enabled: row.enabled }) }
  #queue(operation) {
    this.#open(); const result = this.#tail.then(() => { this.#open(); return operation() }); this.#tail = result.catch(() => {}); return result
  }
  snapshot() { return { ...clone(this.#state), closed: this.#closed, recoveryRequired: this.#faulted } }
  history(id) { packageId(id); return clone(this.#state.history[id] ?? []) }
  async plan(requests, { signal, channel, timeoutMs, timeoutCeiling } = {}) {
    this.#open(); if (channel !== undefined && !['stable', 'preview'].includes(channel)) fail('INSTALL_INVALID_INPUT')
    if (this.#plans.size >= 32) fail('INSTALL_PLAN_LIMIT')
    const controller = new AbortController(), abort = () => controller.abort(), timer = setTimeout(abort, bounded(timeoutMs, 60_000, timeoutCeiling)); timer.unref(); signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort(); this.#operations.add(controller)
    let plan
    try { plan = await resolvePlan({ sources: this.#sources, runtime: this.#runtime, state: clone(this.#state), requests, signal: controller.signal, channel }); this.#open(); this.#plans.set(plan.id, clone(plan)); return clone(plan) }
    catch (error) { if (plan) this.#releasePlan(plan); throw safeError(error, 'INSTALL_RESOLVE_FAILED') }
    finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); this.#operations.delete(controller) }
  }
  #releasePlan(plan) { this.#plans.delete(plan.id); for (const row of plan.items) this.#sources.release?.(row.resolution.lockId) }
  async #phase(transaction, phase, signal) {
    const row = { ...transaction, format: 'ofm-install-journal/1', phase }
    await writeAtomic(this.#root, 'journal.json', row)
    if (this.#phasePort) await leased(portSignal => this.#phasePort(clone(row), { signal: portSignal }), signal)
    checkAbort(signal)
  }
  async #download(resolution, transaction, signal) {
    await plain(path.join(this.#root, 'artifacts'), { directory: true }); await plain(path.join(this.#root, 'staging'), { directory: true })
    const target = this.#artifact(resolution.artifactDigest)
    const cached = await plain(target, { directory: true, missing: true })
    const stage = path.join(this.#root, 'staging', randomUUID()); await fs.mkdir(stage, { mode: 0o700 })
    let iterator, total = 0; const seen = new Set()
    try {
      await this.#phase(transaction, 'fetching', signal)
      const stream = this.#sources.fetchArtifact({ resolution, signal }); iterator = stream[Symbol.asyncIterator]()
      for (;;) {
        const next = await waitFor(Promise.resolve(iterator.next()), signal); if (next.done) break
        const file = next.value; relativeFile(file.path)
        if (file.path !== 'artifact.json' && !file.path.startsWith('files/')) fail('INSTALL_FILE_BOUNDARY')
        const folded = file.path.toLowerCase()
        if (seen.has(folded) || seen.size >= 129 || !(file.bytes instanceof Uint8Array) || !Number.isSafeInteger(file.expectedBytes) || file.expectedBytes !== file.bytes.byteLength || file.bytes.byteLength > 4 * 1024 * 1024 || !HASH.test(file.sha256) || digest(file.bytes) !== file.sha256) fail('INSTALL_ARTIFACT_BYTES_INVALID')
        seen.add(folded); total += file.bytes.byteLength; if (total > 68 * 1024 * 1024) fail('INSTALL_ARTIFACT_LIMIT')
        const output = await boundary(stage, file.path, { createParents: true }), handle = await fs.open(output, 'wx', 0o600)
        try { checkAbort(signal); await handle.writeFile(file.bytes); await handle.sync() } finally { await handle.close() }
      }
      const checked = await this.#verified(resolution, stage, signal); checkAbort(signal)
      if (cached) return await this.#verified(resolution, target, signal)
      await fs.rename(stage, target); return checked
    } finally {
      if (iterator?.return) Promise.resolve().then(() => iterator.return()).catch(() => {})
      await removeOwned(this.#root, stage).catch(() => {})
    }
  }
  async #newData(id, source, signal) {
    const generation = randomUUID(), target = this.#data(id, generation), parent = path.dirname(target)
    await plain(path.join(this.#root, 'data'), { directory: true })
    await fs.mkdir(parent, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error }); await plain(parent, { directory: true }); checkAbort(signal)
    await fs.mkdir(target, { mode: 0o700 }); await plain(target, { directory: true })
    if (source) {
      const sourceRoot = this.#data(id, source); await ancestors(sourceRoot); await plain(sourceRoot, { directory: true }); let count = 0, bytes = 0, directories = 0
      const visit = async (directory, prefix = '') => {
        if (++directories > 1024) fail('INSTALL_DATA_LIMIT')
        for (const name of await fs.readdir(directory)) {
          checkAbort(signal); const relative = prefix + name, input = path.join(directory, name), stat = await fs.lstat(input)
          relativeFile(relative)
          if (stat.isDirectory() && !stat.isSymbolicLink()) await visit(input, relative + '/')
          else { await plain(input); if (++count > 256 || stat.size > 4 * 1024 * 1024 || (bytes += stat.size) > 64 * 1024 * 1024) fail('INSTALL_DATA_LIMIT'); const output = await boundary(target, relative, { createParents: true }); await fs.copyFile(input, output, 1) }
        }
      }
      await visit(sourceRoot)
    }
    return generation
  }
  #dataPort(id, generation, signal) {
    const root = this.#data(id, generation)
    let tail = Promise.resolve()
    const queued = operation => { const result = tail.then(operation); tail = result.catch(() => {}); return result }
    const usage = async () => {
      const names = new Map(); let bytes = 0, directories = 0
      const visit = async (directory, prefix = '') => {
        if (++directories > 1024) fail('INSTALL_DATA_LIMIT')
        checkAbort(signal)
        for (const name of await fs.readdir(directory)) {
          const relative = prefix + name; relativeFile(relative)
          const file = path.join(directory, name), stat = await fs.lstat(file)
          if (stat.isDirectory() && !stat.isSymbolicLink()) await visit(file, relative + '/')
          else { await plain(file); if (names.has(relative.toLowerCase()) || names.size >= 256 || stat.size > 4 * 1024 * 1024 || (bytes += stat.size) > 64 * 1024 * 1024) fail('INSTALL_DATA_LIMIT'); names.set(relative.toLowerCase(), { relative, size: stat.size }) }
        }
      }
      await ancestors(root); await plain(root, { directory: true }); await visit(root); return { names, bytes }
    }
    return Object.freeze({
      read: relative => queued(async () => { checkAbort(signal); await ancestors(root); const file = await boundary(root, relative), stat = await plain(file); if (stat.size > 4 * 1024 * 1024) fail('INSTALL_DATA_LIMIT'); checkAbort(signal); return fs.readFile(file) }),
      write: (relative, bytes) => queued(async () => {
        checkAbort(signal); relativeFile(relative)
        if (!(typeof bytes === 'string' || bytes instanceof Uint8Array) || Buffer.byteLength(bytes) > 4 * 1024 * 1024) fail('INSTALL_DATA_LIMIT')
        const current = await usage(), prior = current.names.get(relative.toLowerCase())
        if ((prior && prior.relative !== relative) || (!prior && current.names.size >= 256) || current.bytes - (prior?.size ?? 0) + Buffer.byteLength(bytes) > 64 * 1024 * 1024) fail('INSTALL_DATA_LIMIT')
        const file = await boundary(root, relative, { createParents: true }), temporary = await boundary(root, `${randomUUID()}.next`)
        let handle
        try { checkAbort(signal); handle = await fs.open(temporary, 'wx', 0o600); await handle.writeFile(bytes); await handle.sync(); await handle.close(); handle = null; checkAbort(signal); await fs.rename(temporary, file) }
        finally { await handle?.close().catch(() => {}); await fs.unlink(temporary).catch(() => {}) }
      }),
      remove: relative => queued(async () => { checkAbort(signal); await ancestors(root); const file = await boundary(root, relative); await plain(file); checkAbort(signal); await fs.unlink(file) }),
    })
  }
  async #prepareRecord(item, transaction, signal) {
    const resolution = item.resolution; validateResolution(resolution, this.#runtime)
    const identity = `${resolution.id}@${resolution.version}`, known = this.#identities.versions[identity]
    if (known && known !== resolution.artifactDigest) fail('INSTALL_IMMUTABLE_VERSION_CONFLICT')
    if (!known && Object.keys(this.#identities.versions).length >= 4096) fail('INSTALL_IDENTITY_LIMIT')
    const checked = await this.#download(resolution, transaction, signal)
    this.#identities.versions[identity] = resolution.artifactDigest; await writeAtomic(this.#root, 'identities.json', this.#identities)
    await this.#phase(transaction, 'verified', signal)
    const current = item.builtin ? this.#state.builtins[resolution.id] : (this.#state.retained[resolution.id] ?? this.#state.active[resolution.id]), info = metadata(resolution.manifest)
    const generation = await this.#newData(resolution.id, current?.dataId, signal)
    if (current && current.dataVersion !== info.dataVersion) {
      const migration = this.#migrations[info.migrationId]
      if (!info.migrationId || !migration || migration.from !== current.dataVersion || migration.to !== info.dataVersion || typeof migration.run !== 'function' || (migration.packageId !== undefined && migration.packageId !== resolution.id)) fail('INSTALL_MIGRATION_REQUIRED')
      await leased(portSignal => migration.run({ packageId: resolution.id, from: current.dataVersion, to: info.dataVersion, data: this.#dataPort(resolution.id, generation, portSignal), signal: portSignal }), signal)
    }
    if (this.#preflight) {
      const decision = await leased(portSignal => this.#preflight({ descriptor: clone(checked.descriptor), runtime: clone(checked.runtime), signal: portSignal }), signal)
      if (decision !== true) fail('INSTALL_PREFLIGHT_FAILED')
    }
    if (this.#authorize) {
      const decision = await leased(portSignal => this.#authorize({ resolution: clone(resolution), permissions: clone(resolution.manifest.permissions), signal: portSignal }), signal)
      if (decision !== true) fail('INSTALL_AUTHORIZATION_REQUIRED')
    }
    // A migration/preflight may have awaited while a host revoked the source.
    // Resolve again explicitly within the SAME source/authority and exact digest;
    // this is a fresh grant/trust check, never a fallback or persisted-lock reuse.
    await this.#checkSource(resolution, signal)
    checkAbort(signal)
    return { id: resolution.id, version: resolution.version, artifactDigest: resolution.artifactDigest, runtimeContentSha256: checked.runtime.runtimeContentSha256, manifest: clone(resolution.manifest), provenance: clone(resolution.provenance), resolution: clone(resolution), dataVersion: info.dataVersion, dataId: generation, enabled: this.#state.active[resolution.id]?.enabled ?? true, origin: item.builtin ? 'builtin' : 'overlay' }
  }
  async #checkSource(resolution, signal) {
    let refreshed
    try {
      refreshed = await waitFor(Promise.resolve().then(() => this.#sources.resolve({ id: resolution.id, version: resolution.version, sourceId: resolution.provenance.sourceId, artifactDigest: resolution.artifactDigest, signal })), signal)
      validateResolution(refreshed, this.#runtime)
      if (refreshed.provenance.authority !== resolution.provenance.authority || refreshed.provenance.sourceId !== resolution.provenance.sourceId || refreshed.artifactDigest !== resolution.artifactDigest || stable(refreshed.manifest) !== stable(resolution.manifest)) fail('INSTALL_IDENTITY_MISMATCH')
    } finally { if (refreshed) this.#sources.release?.(refreshed.lockId) }
    checkAbort(signal)
  }
  async #sync(before, after) {
    const ids = new Set([...Object.keys(before.active), ...Object.keys(after.active)])
    for (const id of ids) {
      if (stable(before.active[id]) === stable(after.active[id])) continue
      if (before.active[id] && after.active[id] && stable({ ...before.active[id], enabled: false }) === stable({ ...after.active[id], enabled: false })) {
        // Disabling is a removal action even if policy has since tightened.
        // The runtime's enable port performs its separate admission check.
        if (after.active[id].enabled) await this.#runtime.enable(id)
        else await this.#runtime.disable(id)
      }
      else if (after.active[id]) await this.#mount(after.active[id])
      else if (this.#runtime.listInstalled().some(row => row.manifest.id === id)) await this.#runtime.uninstall(id)
    }
  }
  async #commit(before, after, transaction, signal) {
    if (Object.keys(after.active).length > 256 || Object.keys(after.settings).length > 512 || recordCount(after) > 1024) fail('INSTALL_STORE_LIMIT')
    after.revision = before.revision + 1
    transaction.beforeDigest = digest(stable(before)); transaction.afterDigest = digest(stable(after))
    await this.#phase(transaction, 'prepared', signal)
    // No cancellation is honored across the durable commit/runtime reconciliation
    // boundary. Completion is finite; a later abort cannot create a half decision.
    await writeAtomic(this.#root, 'state.json', after); this.#state = after
    try {
      await this.#phase(transaction, 'committed')
      await this.#sync(before, after)
      await this.#phase(transaction, 'runtimeApplied'); await this.#phase(transaction, 'done')
    } catch (error) {
      try { await writeAtomic(this.#root, 'state.json', before); this.#state = before; await this.#sync(after, before); await this.#phase(transaction, 'rolledBack') }
      catch { this.#faulted = true; fail('INSTALL_RECOVERY_REQUIRED') }
      throw safeError(error, 'INSTALL_RUNTIME_FAILED')
    }
    await this.#cleanData()
    return this.snapshot()
  }
  apply(publicPlan, { signal, timeoutMs, timeoutCeiling } = {}) {
    return this.#queue(async () => {
      const plan = this.#plans.get(publicPlan?.id)
      if (!plan || stable(plan) !== stable(publicPlan)) fail('INSTALL_PLAN_INVALID')
      if (plan.baseRevision !== this.#state.revision) { this.#releasePlan(plan); fail('INSTALL_PLAN_STALE') }
      const controller = new AbortController(), abort = () => controller.abort(), timer = setTimeout(abort, bounded(timeoutMs, 60_000, timeoutCeiling)); timer.unref(); signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort()
      this.#operations.add(controller)
      const before = clone(this.#state), after = clone(before), transaction = { transactionId: randomUUID(), kind: 'apply' }
      try {
        checkAbort(controller.signal); await this.#phase(transaction, 'resolving', controller.signal)
        for (const item of plan.items) {
          const record = await this.#prepareRecord(item, transaction, controller.signal), id = record.id
          if (before.active[id]) after.history[id] = [clone(before.active[id]), ...(after.history[id] ?? [])].slice(0, 32)
          if (item.builtin) after.builtins[id] = clone(record)
          // Registering a builtin cannot silently replace an already active overlay.
          if (!item.builtin || !before.active[id] || before.active[id].origin === 'builtin') after.active[id] = record
          delete after.retained[id]
        }
        for (const item of plan.items) await this.#checkSource(item.resolution, controller.signal)
        this.#assertGraph(after.active)
        return await this.#commit(before, after, transaction, controller.signal)
      } catch (error) {
        if (!this.#faulted && this.#state.revision === before.revision) { await this.#phase(transaction, 'failed').catch(() => {}); await this.#cleanData().catch(() => {}) }
        throw safeError(error)
      } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); this.#operations.delete(controller); this.#releasePlan(plan) }
    })
  }
  async install(request, options) { return this.apply(await this.plan([request], options), options) }
  async update(ids, options = {}) { const selected = ids ?? Object.keys(this.#state.active); if (!Array.isArray(selected) || !selected.length) fail('INSTALL_INVALID_INPUT'); return this.apply(await this.plan(selected.map(id => ({ id })), options), options) }
  #assertGraph(active) {
    for (const row of Object.values(active)) for (const dep of metadata(row.manifest).packageDependencies) {
      const target = active[dep.id]
      if (!target || (row.enabled && !target.enabled) || !(dep.range === target.version || metadataRange(dep.range, target.version)) || (dep.sourceId && dep.sourceId !== target.provenance.sourceId) || (dep.artifactDigest && dep.artifactDigest !== target.artifactDigest)) fail('INSTALL_DEPENDENCY_IN_USE')
    }
    const seen = new Set(), visiting = new Set()
    const visit = id => { if (visiting.has(id)) fail('INSTALL_DEPENDENCY_CYCLE'); if (seen.has(id)) return; visiting.add(id); for (const dep of metadata(active[id].manifest).packageDependencies) visit(dep.id); visiting.delete(id); seen.add(id) }
    for (const id of Object.keys(active)) visit(id)
  }
  rollback(id, { artifactDigest, signal, timeoutMs } = {}) {
    packageId(id)
    return this.#queue(async () => {
      const controller = new AbortController(), abort = () => controller.abort(), timer = setTimeout(abort, bounded(timeoutMs)); timer.unref()
      signal?.addEventListener('abort', abort, { once: true }); if (signal?.aborted) abort(); this.#operations.add(controller)
      try {
      checkAbort(controller.signal); const before = clone(this.#state), after = clone(before), current = before.active[id]
      const target = (before.history[id] ?? []).find(row => !artifactDigest || row.artifactDigest === artifactDigest)
      if (!current || !target) fail('INSTALL_ROLLBACK_UNAVAILABLE')
      await this.#verified(target, undefined, controller.signal)
      const generation = await this.#newData(id, current.dataVersion === target.dataVersion ? current.dataId : target.dataId, controller.signal)
      after.active[id] = { ...clone(target), dataId: generation, enabled: current.enabled }; after.history[id] = [clone(current), ...(before.history[id] ?? []).filter(row => row !== target)].slice(0, 32)
      this.#assertGraph(after.active)
      return await this.#commit(before, after, { transactionId: randomUUID(), kind: 'rollback' }, controller.signal)
      } catch (error) { if (!this.#faulted) await this.#cleanData().catch(() => {}); throw safeError(error) }
      finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); this.#operations.delete(controller); controller.abort() }
    })
  }
  #change(id, change, kind) {
    packageId(id); return this.#queue(async () => { const before = clone(this.#state), after = clone(before); await change(after); this.#assertGraph(after.active); return this.#commit(before, after, { transactionId: randomUUID(), kind }) })
  }
  pin(id, version) { if (version !== null) exactVersion(version); return this.#change(id, after => { after.settings[id] = { ...after.settings[id], pin: version } }, 'pin') }
  setChannel(id, channel) { if (!['stable', 'preview'].includes(channel)) fail('INSTALL_INVALID_INPUT'); return this.#change(id, after => { after.settings[id] = { ...after.settings[id], channel } }, 'channel') }
  disable(id) { return this.#change(id, after => { if (!after.active[id]) fail('INSTALL_NOT_INSTALLED'); after.active[id].enabled = false }, 'disable') }
  enable(id) { return this.#change(id, after => { if (!after.active[id]) fail('INSTALL_NOT_INSTALLED'); after.active[id].enabled = true }, 'enable') }
  uninstall(id, { data = 'retain' } = {}) {
    if (!['retain', 'delete'].includes(data)) fail('INSTALL_INVALID_INPUT')
    return this.#change(id, async after => {
      const current = after.active[id]; if (!current) fail('INSTALL_NOT_INSTALLED')
      if (data === 'retain') after.retained[id] = clone(current)
      else {
        delete after.retained[id]; delete after.history[id]
        if (after.builtins[id]) after.builtins[id].dataId = await this.#newData(id)
        // Committed with the uninstall decision. The host reconciles this
        // durable epoch with its separate credential vault before any business
        // is admitted, including recovery after a crash between the two stores.
        after.credentialEpochs ??= {}
        if (!Object.hasOwn(after.credentialEpochs, id) && Object.keys(after.credentialEpochs).length >= 4096) fail('INSTALL_STORE_LIMIT')
        after.credentialEpochs[id] = randomUUID()
      }
      if (current.origin === 'overlay' && after.builtins[id]) after.active[id] = { ...clone(after.builtins[id]), enabled: current.enabled }
      else delete after.active[id]
    }, 'uninstall')
  }
  readData(id, relative) { this.#open(); packageId(id); const row = this.#state.active[id] ?? this.#state.retained[id]; if (!row) fail('INSTALL_DATA_UNAVAILABLE'); return this.#dataPort(id, row.dataId).read(relative) }
  writeData(id, relative, bytes) { return this.#queue(async () => { packageId(id); const row = this.#state.active[id]; if (!row) fail('INSTALL_NOT_INSTALLED'); return this.#dataPort(id, row.dataId).write(relative, bytes) }) }
  close() {
    if (this.#closePromise) return this.#closePromise
    this.#closing = true; for (const controller of this.#operations) controller.abort()
    this.#closePromise = (async () => {
      await this.#tail
      for (const plan of this.#plans.values()) this.#releasePlan(plan)
      for (const row of Object.values(this.#state.active)) if (this.#runtime.listInstalled().some(item => item.manifest.id === row.id)) await this.#runtime.uninstall(row.id)
      await this.#release(); this.#closed = true
    })()
    return this.#closePromise
  }
}

import { satisfiesProviderApiRange as metadataRange } from '../../../packages/plugin-sdk/src/index.mjs'
export async function openInstallStore(options) {
  let release, claimedRuntime
  try {
    if (!options || typeof options.verifyArtifact !== 'function' || !options.sources || ['versions', 'resolve', 'fetchArtifact'].some(key => typeof options.sources[key] !== 'function') || !options.runtime || ['install', 'uninstall', 'enable', 'disable', 'listInstalled'].some(key => typeof options.runtime[key] !== 'function') || typeof options.directory !== 'string' || !path.isAbsolute(options.directory)) fail('INSTALL_TRUSTED_PORT_REQUIRED')
    checkAbort(options.signal)
    if (options.runtime.listInstalled().length) fail('INSTALL_RUNTIME_NOT_EMPTY')
    if (runtimeOwners.has(options.runtime)) fail('INSTALL_RUNTIME_OWNED')
    runtimeOwners.add(options.runtime); claimedRuntime = options.runtime
    await ancestors(options.directory)
    const exists = await fs.lstat(options.directory).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error)); let initialized = false
    if (exists) {
      if (!exists.isDirectory() || exists.isSymbolicLink()) fail('INSTALL_STORAGE_UNSAFE')
      const files = await fs.readdir(options.directory)
      if (files.length && !(await plain(path.join(options.directory, 'store.json'), { missing: true }))) fail('INSTALL_STORAGE_UNSAFE')
      if (files.length) {
        const marker = await readJson(path.join(options.directory, 'store.json'))
        if (marker.format !== 'ofm-install-root/1' || marker.initialized !== true) fail('INSTALL_RECOVERY_REQUIRED')
        initialized = true
        if (!(await plain(path.join(options.directory, 'state.json'), { missing: true })) || !(await plain(path.join(options.directory, 'identities.json'), { missing: true }))) fail('INSTALL_RECOVERY_REQUIRED')
      }
    }
    const directory = await protectDirectory(options.directory); release = await managerLock(directory)
    if (!initialized) await writeAtomic(directory, 'store.json', { format: 'ofm-install-root/1', initialized: false })
    const unlock = release
    release = async () => { await unlock(); runtimeOwners.delete(options.runtime) }
    // Finish creating both files and the root marker before honoring a late
    // cancellation. An interrupted first initialization cannot be reopened.
    const store = new InstallStore(directory, release, options); await store.restore(initialized ? options.signal : undefined)
    await writeAtomic(directory, 'store.json', { format: 'ofm-install-root/1', initialized: true }); return store
  } catch (error) { await release?.().catch(() => {}); if (claimedRuntime) runtimeOwners.delete(claimedRuntime); throw safeError(error, 'INSTALL_STORAGE_FAILED') }
}
