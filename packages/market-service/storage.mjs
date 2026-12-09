import fs from 'node:fs/promises'
import path from 'node:path'
import crypto from 'node:crypto'

const FORMAT = 'ofm-market-stats/1'
const MAX_BYTES = 16 * 1024 * 1024

const clone = value => structuredClone(value)

async function ensureDirectory(directory) {
  const root = path.resolve(directory)
  await fs.mkdir(root, { recursive: true, mode: 0o700 })
  return root
}

function emptyDocument(now) {
  return { format: FORMAT, schemaVersion: 1, revision: 0, updatedAt: now(), actors: {}, items: {}, events: {}, votes: {} }
}

function validateDocument(document) {
  if (document?.format !== FORMAT || document.schemaVersion !== 1) throw new Error('MARKET_STATS_CORRUPT')
  for (const key of ['revision']) if (!Number.isSafeInteger(document[key]) || document[key] < 0) throw new Error('MARKET_STATS_CORRUPT')
  const plainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)
  if (!Number.isFinite(Date.parse(document.updatedAt)) || !plainObject(document.actors) || !plainObject(document.items) || !plainObject(document.events) || !plainObject(document.votes) || (document.eventIds !== undefined && !plainObject(document.eventIds))) throw new Error('MARKET_STATS_CORRUPT')
  if (Object.keys(document.actors).length > 100_000 || Object.keys(document.items).length > 100_000 || Object.keys(document.events).length > 500_000) throw new Error('MARKET_STATS_LIMIT')
  for (const [itemId, item] of Object.entries(document.items)) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(itemId) || !Number.isSafeInteger(item.likeCount) || item.likeCount < 0 || !Number.isSafeInteger(item.downloads) || item.downloads < 0 || !Number.isSafeInteger(item.weekUses) || item.weekUses < 0) throw new Error('MARKET_STATS_CORRUPT')
  }
  if (document.eventIds && Object.keys(document.eventIds).length > 500_000) throw new Error('MARKET_STATS_LIMIT')
  return document
}

function migrate(document) {
  if (document?.format !== 'ofm-market-stats/0' || document.schemaVersion !== 0 || !Number.isSafeInteger(document.revision) || !document.actors || !document.items || !document.events || !document.votes) throw new Error('MARKET_STATS_CORRUPT')
  const items = Object.fromEntries(Object.entries(document.items).map(([id, item]) => [id, {
    likeCount: item.likeCount ?? 0,
    downloads: item.downloads ?? 0,
    weekUses: item.weekUses ?? 0,
  }]))
  const migrated = {
    format: FORMAT,
    schemaVersion: 1,
    revision: document.revision,
    updatedAt: document.updatedAt,
    actors: document.actors,
    items,
    events: document.events,
    votes: document.votes,
    eventIds: document.eventIds ?? {},
  }
  return validateDocument(migrated)
}

/**
 * A small, dependency-free durable store. Writes are serialized, fsynced and
 * atomically renamed. The format intentionally stores actor hashes and vote
 * state only; raw installation identifiers never reach disk.
 */
export async function openMarketStatsStore({ directory, now = () => new Date().toISOString() } = {}) {
  if (typeof directory !== 'string' || directory.trim() === '') throw new TypeError('MARKET_STATS_DIRECTORY_REQUIRED')
  const root = await ensureDirectory(directory)
  const file = path.join(root, 'state.json')
  const stage = path.join(root, '.state.next')
  const backup = path.join(root, 'state.json.bak')
  const lockFile = path.join(root, '.writer.lock')
  const owner = `${process.pid}:${crypto.randomUUID()}`
  let lockHandle
  try { lockHandle = await fs.open(lockFile, 'wx', 0o600) } catch (error) {
    if (error?.code === 'EEXIST') {
      const text = await fs.readFile(lockFile, 'utf8').catch(() => '')
      const pid = Number(text.split(':', 1)[0])
      let live = false
      if (Number.isSafeInteger(pid) && pid > 0) { try { process.kill(pid, 0); live = true } catch (probe) { live = probe?.code === 'EPERM' } }
      if (!live) { await fs.rm(lockFile, { force: true }); lockHandle = await fs.open(lockFile, 'wx', 0o600) }
      else throw new Error('MARKET_STATS_WRITER_LOCKED')
    } else throw error
  }
  try { await lockHandle.writeFile(owner); await lockHandle.sync() } catch (error) { await lockHandle.close().catch(() => {}); await fs.rm(lockFile, { force: true }).catch(() => {}); throw error }
  const releaseLock = async () => {
    await lockHandle.close().catch(() => {})
    const current = await fs.readFile(lockFile, 'utf8').catch(() => '')
    if (current === owner) await fs.rm(lockFile, { force: true })
  }
  const read = async target => JSON.parse(await fs.readFile(target, 'utf8'))
  let document, recoveredFromBackup = false, migratedFromV0 = false
  try {
    try {
      const loaded = await read(file)
      if (loaded?.format === 'ofm-market-stats/0') { document = migrate(loaded); migratedFromV0 = true }
      else document = validateDocument(loaded)
    } catch (error) {
      if (error?.code === 'ENOENT') {
        try {
          document = validateDocument(await read(backup))
          recoveredFromBackup = true
        } catch (backupError) {
          if (backupError?.code === 'ENOENT') document = emptyDocument(now)
          else throw backupError
        }
      }
      else {
        try { document = validateDocument(await read(backup)); recoveredFromBackup = true } catch { throw error }
      }
    }
    await fs.rm(stage, { force: true })
  } catch (error) { await releaseLock(); throw error }
  let closed = false
  let tail = Promise.resolve()
  const assertOpen = () => { if (closed) throw new Error('MARKET_STATS_CLOSED') }
  async function persist(next) {
    validateDocument(next)
    const bytes = JSON.stringify(next)
    if (Buffer.byteLength(bytes) > MAX_BYTES) throw new Error('MARKET_STATS_LIMIT')
    const handle = await fs.open(stage, 'wx', 0o600)
    try {
      await handle.writeFile(bytes)
      await handle.sync()
    } finally { await handle.close() }
    let renamed = false
    try {
      await fs.rename(stage, file)
      renamed = true
      document = next
      if (process.platform !== 'win32') {
        const parent = await fs.open(root, 'r')
        try { await parent.sync() } finally { await parent.close() }
      }
      const backupStage = `${backup}.${process.pid}.${crypto.randomUUID()}.next`
      try {
        const backupHandle = await fs.open(backupStage, 'wx', 0o600)
        try {
          await backupHandle.writeFile(bytes)
          await backupHandle.sync()
        } finally { await backupHandle.close() }
        await fs.rename(backupStage, backup)
        if (process.platform !== 'win32') {
          const parent = await fs.open(root, 'r')
          try { await parent.sync() } finally { await parent.close() }
        }
      } finally { await fs.rm(backupStage, { force: true }) }
    } catch (error) {
      if (renamed) throw new Error('MARKET_STATS_COMMIT_UNCERTAIN', { cause: error })
      throw error
    } finally { await fs.rm(stage, { force: true }) }
  }
  try {
    if (recoveredFromBackup) await persist(document)
    else if (migratedFromV0) {
      await fs.copyFile(file, `${file}.v0.bak`)
      await persist(document)
    }
    else if (!(await fs.stat(file).catch(() => null))) await persist(document)
  } catch (error) { await releaseLock(); throw error }
  const enqueue = operation => {
    assertOpen()
    const result = tail.then(() => { assertOpen(); return operation() })
    tail = result.catch(() => {})
    return result
  }
  return Object.freeze({
    get path() { return file },
    async read() { assertOpen(); await tail; return clone(document) },
    transact(mutator) {
      return enqueue(async () => {
        const next = clone(document)
        const result = await mutator(next)
        next.revision += 1
        next.updatedAt = now()
        await persist(next)
        return clone(result)
      })
    },
    async close() {
      if (closed) return
      closed = true
      await tail
      await releaseLock()
    },
  })
}

export { FORMAT as MARKET_STATS_FORMAT }
