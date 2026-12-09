import * as fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { protectDirectory, managerLock, plain, contained, removeOwned, hashFile, writeAtomic } from '../plugin-platform/helpers/filesystem.mjs'
import { validatePlan, slotId, verifyReleaseSignature } from './source.mjs'
import { aborted, bounded, fail, safe } from './errors.mjs'

const ID = /^[a-f0-9]{64}$/, STAGE = /^[a-f0-9-]{36}$/
const empty = () => ({ format: 'ofm-magpie-store/1', active: null, previous: null, records: [], journal: null, lastError: null })
async function json(file, maximum = 1024 * 1024) {
  const info = await plain(file)
  if (info.size > maximum) fail('MAGPIE_STORE_CORRUPT')
  try { return JSON.parse(await fs.readFile(file, 'utf8')) } catch { fail('MAGPIE_STORE_CORRUPT') }
}
export async function openEngineStore({ directory, maxVersions = 8, maxStoreBytes = 1024 * 1024 * 1024 } = {}) {
  bounded(maxVersions, 8, 32); bounded(maxStoreBytes, 1024 * 1024 * 1024, 8 * 1024 * 1024 * 1024)
  let release
  try {
    const root = await protectDirectory(directory)
    release = await managerLock(root)
    const store = new EngineStore(root, release, { maxVersions, maxStoreBytes })
    await store.restore()
    return store
  } catch (error) { await release?.().catch(() => {}); throw safe(error, error.code === 'HELPER_MANAGER_LOCKED' ? 'MAGPIE_STORE_LOCKED' : 'MAGPIE_STORAGE_FAILED') }
}
class EngineStore {
  #root; #release; #closed = false; #state = empty(); #limits
  constructor(root, release, limits) { this.#root = root; this.#release = release; this.#limits = limits }
  #assert() { if (this.#closed) fail('MAGPIE_CLOSED') }
  #under(group, id) {
    if (!['versions', 'staging', 'data'].includes(group) || !(group === 'staging' ? STAGE : ID).test(id ?? '')) fail('MAGPIE_STORE_CORRUPT')
    return contained(this.#root, path.join(this.#root, group, id))
  }
  async #save() { await writeAtomic(this.#root, 'state.json', this.#state) }
  snapshot() { this.#assert(); return structuredClone(this.#state) }
  async restore() {
    for (const group of ['versions', 'staging', 'data']) {
      const directory = path.join(this.#root, group)
      await fs.mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
      await plain(directory, { directory: true })
    }
    const file = path.join(this.#root, 'state.json')
    if (await plain(file, { missing: true })) this.#state = await json(file)
    const state = this.#state
    if (state.format !== 'ofm-magpie-store/1' || !Array.isArray(state.records) || state.records.length > this.#limits.maxVersions || (state.active !== null && !ID.test(state.active)) || (state.previous !== null && !ID.test(state.previous))) fail('MAGPIE_STORE_CORRUPT')
    if (state.lastError !== null && (typeof state.lastError !== 'string' || !/^MAGPIE_[A-Z_]{1,80}$/.test(state.lastError))) fail('MAGPIE_STORE_CORRUPT')
    const seen = new Set()
    for (const record of state.records) {
      validatePlan(record.plan)
      if (record.id !== slotId(record.plan) || seen.has(record.id) || typeof record.installedAt !== 'string') fail('MAGPIE_STORE_CORRUPT')
      seen.add(record.id)
    }
    if ((state.active && !seen.has(state.active)) || (state.previous && !seen.has(state.previous))) fail('MAGPIE_STORE_CORRUPT')
    if (state.journal) {
      const journal = state.journal
      if (!['install', 'activate', 'remove'].includes(journal.kind) || !ID.test(journal.slot)) fail('MAGPIE_STORE_CORRUPT')
      if (journal.kind === 'install' && !seen.has(journal.slot)) await removeOwned(this.#root, this.#under('versions', journal.slot))
      if (journal.kind === 'remove') {
        if (seen.has(journal.slot)) fail('MAGPIE_STORE_CORRUPT')
        await removeOwned(this.#root, this.#under('versions', journal.slot))
        if (journal.purgeData === true) await removeOwned(this.#root, this.#under('data', journal.slot))
      }
      state.journal = null; state.lastError = 'MAGPIE_RECOVERY_INTERRUPTED'
    }
    // Staging is never replayed, promoted, downloaded, or executed during restore.
    for (const id of await fs.readdir(path.join(this.#root, 'staging'))) await removeOwned(this.#root, this.#under('staging', id))
    for (const id of await fs.readdir(path.join(this.#root, 'versions'))) {
      const directory = this.#under('versions', id)
      await plain(directory, { directory: true })
      if (!seen.has(id)) await removeOwned(this.#root, directory)
    }
    await this.#save()
  }
  record(id) { this.#assert(); return structuredClone(this.#state.records.find(record => record.id === id) ?? null) }
  resolve(version) {
    this.#assert()
    if (version === undefined || version === null) return this.record(this.#state.active ?? this.#state.records.at(-1)?.id)
    const found = this.#state.records.filter(row => row.id === version || row.plan.tag === version)
    if (found.length !== 1) fail('MAGPIE_VERSION_UNAVAILABLE')
    return structuredClone(found[0])
  }
  async beginInstall(plan) {
    this.#assert(); validatePlan(plan)
    if (this.#state.journal) fail('MAGPIE_BUSY')
    if (this.record(plan.planId)) fail('MAGPIE_ALREADY_INSTALLED')
    if (this.#state.records.some(row => row.plan.platform === plan.platform && row.plan.tag === plan.tag && (row.plan.releaseId !== plan.releaseId || row.plan.asset.sha256 !== plan.asset.sha256 || row.plan.asset.id !== plan.asset.id || row.plan.asset.size !== plan.asset.size))) fail('MAGPIE_VERSION_CONFLICT')
    if (this.#state.records.length >= this.#limits.maxVersions || this.#state.records.reduce((sum, row) => sum + row.plan.asset.size + (row.plan.checksum?.size ?? 0) + (row.plan.signature?.size ?? 0), 0) + plan.asset.size + (plan.checksum?.size ?? 0) + (plan.signature?.size ?? 0) > this.#limits.maxStoreBytes) fail('MAGPIE_STORE_LIMIT')
    const id = randomUUID()
    const prior = structuredClone(this.#state)
    this.#state.journal = { kind: 'install', slot: plan.planId, stage: id, phase: 'downloading' }; this.#state.lastError = null
    try { await this.#save() } catch (error) { this.#state = prior; throw error }
    const directory = this.#under('staging', id)
    try { await fs.mkdir(directory, { mode: 0o700 }) } catch (error) { this.#state = prior; await this.#save(); throw error }
    return { id, slot: plan.planId, directory }
  }
  async writeBytes(stage, name, bytes) {
    this.#assert()
    if (!['SHA256SUMS', 'SHA256SUMS.sig'].includes(name) || !Buffer.isBuffer(bytes) || bytes.length > 1024 * 1024) fail('MAGPIE_INVALID_INPUT')
    const directory = this.#stage(stage), handle = await fs.open(path.join(directory, name), 'wx', 0o600)
    try { await handle.writeFile(bytes); await handle.sync() } finally { await handle.close() }
  }
  #stage(stage) {
    if (!stage || this.#state.journal?.kind !== 'install' || this.#state.journal.stage !== stage.id || this.#state.journal.slot !== stage.slot) fail('MAGPIE_TRANSACTION_INVALID')
    return this.#under('staging', stage.id)
  }
  async writeExecutable(stage, iterable, plan, signal) {
    this.#assert(); validatePlan(plan)
    const directory = this.#stage(stage)
    if (stage.slot !== plan.planId) fail('MAGPIE_TRANSACTION_INVALID')
    await plain(directory, { directory: true })
    const handle = await fs.open(path.join(directory, 'engine'), 'wx', 0o700), hash = createHash('sha256'); let size = 0
    try {
      for await (const piece of iterable) {
        aborted(signal)
        if (!(piece instanceof Uint8Array) || piece.byteLength > 65536) fail('MAGPIE_BODY_INVALID')
        size += piece.byteLength
        if (size > plan.asset.size) fail('MAGPIE_SIZE_MISMATCH')
        hash.update(piece)
        let offset = 0
        while (offset < piece.byteLength) { const { bytesWritten } = await handle.write(piece, offset, piece.byteLength - offset); if (!bytesWritten) fail('MAGPIE_STORAGE_FAILED'); offset += bytesWritten }
      }
      aborted(signal)
      if (size !== plan.asset.size) fail('MAGPIE_SIZE_MISMATCH')
      if (hash.digest('hex') !== plan.asset.sha256) fail('MAGPIE_CHECKSUM_MISMATCH')
      await handle.sync()
    } finally { await handle.close() }
  }
  async commitInstall(stage, plan) {
    this.#assert()
    const directory = this.#stage(stage), name = plan.platform.startsWith('win32-') ? 'magpie.exe' : 'magpie'
    await fs.rename(path.join(directory, 'engine'), path.join(directory, name))
    const record = { id: plan.planId, plan: structuredClone(plan), installedAt: new Date().toISOString() }
    await writeAtomic(directory, 'install.json', record)
    await fs.rename(directory, this.#under('versions', plan.planId))
    const before = structuredClone(this.#state)
    this.#state.records.push(record); this.#state.journal = null; this.#state.lastError = null
    try { await this.#save() } catch (error) { this.#state = before; throw error }
    return structuredClone(record)
  }
  async abortInstall(stage, code) {
    this.#assert()
    if (this.#state.journal?.kind !== 'install' || this.#state.journal.stage !== stage?.id) return
    await removeOwned(this.#root, this.#under('staging', stage.id))
    if (!this.record(stage.slot)) await removeOwned(this.#root, this.#under('versions', stage.slot))
    this.#state.journal = null; this.#state.lastError = code; await this.#save()
  }
  async inspect(id, trustedKeys) {
    this.#assert()
    const record = this.record(id)
    if (!record) fail('MAGPIE_VERSION_UNAVAILABLE')
    const directory = this.#under('versions', id), name = record.plan.platform.startsWith('win32-') ? 'magpie.exe' : 'magpie'
    await plain(directory, { directory: true })
    const expected = ['install.json', name, ...(record.plan.checksum ? ['SHA256SUMS'] : []), ...(record.plan.signature ? ['SHA256SUMS.sig'] : [])].sort()
    if (JSON.stringify((await fs.readdir(directory)).sort()) !== JSON.stringify(expected)) fail('MAGPIE_STORE_CORRUPT')
    const marker = await json(path.join(directory, 'install.json'))
    if (JSON.stringify(marker) !== JSON.stringify(record)) fail('MAGPIE_STORE_CORRUPT')
    const executable = path.join(directory, name), actual = await hashFile(executable, { executable: true })
    if (actual.size !== record.plan.asset.size || actual.sha256 !== record.plan.asset.sha256) fail('MAGPIE_CHECKSUM_MISMATCH')
    const readArtifact = async (entry, name) => {
      if (!entry) return null
      const file = path.join(directory, name), stat = await plain(file)
      if (stat.size !== entry.size || stat.size > 1024 * 1024) fail('MAGPIE_SIZE_MISMATCH')
      return fs.readFile(file)
    }
    const sums = await readArtifact(record.plan.checksum, 'SHA256SUMS'), signature = await readArtifact(record.plan.signature, 'SHA256SUMS.sig')
    const verification = verifyReleaseSignature(record.plan, sums, signature, trustedKeys)
    return { record, executable, verification, bytesReady: true }
  }
  async dataDirectory(id) {
    this.#assert()
    if (!this.record(id)) fail('MAGPIE_VERSION_UNAVAILABLE')
    const directory = this.#under('data', id)
    await fs.mkdir(directory, { mode: 0o700 }).catch(error => { if (error.code !== 'EEXIST') throw error })
    await plain(directory, { directory: true })
    return directory
  }
  async beginActivation(id) {
    this.#assert()
    if (!this.record(id)) fail('MAGPIE_VERSION_UNAVAILABLE')
    if (this.#state.journal) fail('MAGPIE_BUSY')
    this.#state.journal = { kind: 'activate', slot: id }
    try { await this.#save() } catch (error) { this.#state.journal = null; throw error }
  }
  async finishActivation(id, success) {
    this.#assert()
    if (this.#state.journal?.kind !== 'activate' || this.#state.journal.slot !== id) fail('MAGPIE_TRANSACTION_INVALID')
    const prior = structuredClone(this.#state)
    if (success && this.#state.active !== id) { this.#state.previous = this.#state.active; this.#state.active = id }
    this.#state.journal = null; this.#state.lastError = success ? null : 'MAGPIE_LAUNCH_FAILED'
    try { await this.#save() } catch (error) { this.#state = prior; throw error }
  }
  async restoreSelection({ active, previous }) {
    this.#assert()
    for (const id of [active, previous]) if (id !== null && !this.record(id)) fail('MAGPIE_VERSION_UNAVAILABLE')
    this.#state.active = active; this.#state.previous = previous; this.#state.journal = null; this.#state.lastError = 'MAGPIE_LAUNCH_FAILED'
    await this.#save()
  }
  async remove(id, { purgeData = false } = {}) {
    this.#assert()
    if (this.#state.journal) fail('MAGPIE_BUSY')
    if (!this.record(id)) fail('MAGPIE_VERSION_UNAVAILABLE')
    this.#state.records = this.#state.records.filter(row => row.id !== id)
    if (this.#state.active === id) this.#state.active = null
    if (this.#state.previous === id) this.#state.previous = null
    this.#state.journal = { kind: 'remove', slot: id, purgeData: purgeData === true }
    await this.#save()
    await removeOwned(this.#root, this.#under('versions', id))
    if (purgeData === true) await removeOwned(this.#root, this.#under('data', id))
    this.#state.journal = null; this.#state.lastError = null; await this.#save()
    return { removed: id, dataRetained: purgeData !== true }
  }
  async close() { if (this.#closed) return; this.#closed = true; await this.#release() }
}
