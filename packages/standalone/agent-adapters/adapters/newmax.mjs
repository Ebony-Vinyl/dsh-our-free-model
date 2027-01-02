/**
 * NewMax (newmax.cc), ported from Magpie's internal/agent/newmax.go
 * (revision 3bf298e7, MIT).
 *
 * NewMax keeps its settings in SQLite, newmax.db in its data folder
 * ($NEWMAX_USER_DATA_DIR when it is absolute, else ~/.newmax): the row `app`
 * of table `settings` holds every setting as JSON, `providers` among them.
 * Magpie adds the provider NewMax's own "import from magpie" makes —
 * magpie-gateway, an Anthropic base URL without /v1 (the Claude Code its SDK
 * runs posts to baseUrl + /v1/messages, as ANTHROPIC_AUTH_TOKEN carries the
 * key), its models and the id in providerOrder — and leaves the rest of the
 * row, and the fields NewMax added to that entry, as they are.
 *
 * The row is read and written in one transaction that waits on NewMax's own
 * (busy_timeout 5000, BEGIN IMMEDIATE), and only when something changes.
 * NewMax holds the row in memory while it runs and writes it back whole on
 * the next setting change, which loses what magpie wrote: quit NewMax first,
 * as Go's notice says (this runtime has no process list to refuse it).
 *
 * The database is opened through node:sqlite; a host Node without it refuses
 * with ADAPTER_UNSUPPORTED. A database that isn't there yet is
 * ADAPTER_CONFIG_MISSING (open NewMax once), one whose row isn't the JSON
 * NewMax reads is refused untouched. The journal snapshots newmax.db (and a
 * -wal/-shm beside it, when they are there) and disconnect restores them, so
 * a disconnect made after a checkpoint is not replayed on top.
 */
import fs from 'node:fs'
import path from 'node:path'
import { createRequire } from 'node:module'
import { editConfig } from '../../../local-hub/agents/formats.mjs'
import { snapshotFile } from '../helpers.mjs'

const require = createRequire(import.meta.url)
let DatabaseSync = null
try {
  ({ DatabaseSync } = require('node:sqlite'))
} catch { /* refused at apply when the host Node has none */ }

const fail = code => { throw Object.assign(new Error(code), { code }) }

const ID = 'magpie-gateway'
const MAX_MODELS = 20

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isFile(target) {
  try { return fs.statSync(target).isFile() } catch { return false }
}

function absoluteEnv(ctx, name) {
  const value = ctx.env?.[name]
  return typeof value === 'string' && value !== '' && path.isAbsolute(value) ? value : ''
}

function gatewayOf(ctx) {
  const baseUrl = ctx.gateway?.baseUrl
  const key = ctx.gateway?.key
  if (typeof baseUrl !== 'string' || baseUrl === '' || /[\0\r\n]/.test(baseUrl)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  if (typeof key !== 'string' || key === '' || /[\0\r\n]/.test(key)) fail('ADAPTER_GATEWAY_UNAVAILABLE')
  return { base: baseUrl.replace(/\/+$/, ''), key }
}

function modelId(ctx) {
  const model = ctx.model
  if (typeof model !== 'string' || model.trim() === '' || /[\0\r\n]/.test(model)) fail('ADAPTER_MODEL_REQUIRED')
  return model
}

// newMaxDir is $NEWMAX_USER_DATA_DIR (an absolute path only), else ~/.newmax
// on every system (configureAppDataPaths).
export function newMaxDir(ctx) {
  const custom = absoluteEnv(ctx, 'NEWMAX_USER_DATA_DIR')
  if (custom !== '') return custom
  return path.join(ctx.home, '.newmax')
}

export function newMaxPath(ctx) {
  return path.join(newMaxDir(ctx), 'newmax.db')
}

function newMaxApp(ctx) {
  if (ctx.platform !== 'darwin') return false
  for (const root of ['/Applications', path.join(ctx.home, 'Applications')]) {
    try {
      if (fs.statSync(path.join(root, 'NewMax.app')).isDirectory()) return true
    } catch {}
  }
  return false
}

// entryFor is magpie's provider: the gateway's root (NewMax appends /v1),
// the key, and the model picked, once, at most 20 — Go lists the catalog,
// which this runtime doesn't carry.
function entryFor(base, key, model) {
  const models = [model].slice(0, MAX_MODELS)
  return {
    id: ID, name: 'magpie', baseUrl: base, apiKey: key, apiKeys: [key],
    apiKeyRotationEnabled: false, apiKeyField: 'ANTHROPIC_AUTH_TOKEN', apiFormat: 'anthropic',
    models, enabledModels: models, enabled: true, canDelete: true,
  }
}

function parseRow(text) {
  let value
  try { value = JSON.parse(text) } catch { fail('ADAPTER_CONFIG_SCHEMA') }
  if (!isObject(value)) fail('ADAPTER_CONFIG_SCHEMA')
  const providers = value.providers
  if (providers !== undefined && providers !== null && !Array.isArray(providers)) fail('ADAPTER_CONFIG_SCHEMA')
  const order = value.providerOrder
  if (order !== undefined && order !== null &&
    (!Array.isArray(order) || order.some(item => typeof item !== 'string'))) fail('ADAPTER_CONFIG_SCHEMA')
  return value
}

function wire(row, entry) {
  const value = parseRow(row)
  const list = Array.isArray(value.providers) ? value.providers.map(item => item) : []
  const index = list.findIndex(item => isObject(item) && item.id === ID)
  let next = row
  if (index < 0) {
    list.push(entry)
    next = editConfig(next, 'json', ['providers'], list)
  } else {
    const kept = isObject(list[index]) ? { ...list[index] } : {}
    // the name, the on/off, and the fields NewMax added to the entry stay,
    // as Go's jsonSetKeys keeps every byte it doesn't write
    const merged = { ...kept, ...entry }
    for (const key of ['id', 'name', 'enabled', 'canDelete']) {
      if (kept[key] !== undefined) merged[key] = kept[key]
    }
    if (JSON.stringify(merged) !== JSON.stringify(kept)) {
      list[index] = merged
      next = editConfig(next, 'json', ['providers'], list)
    }
  }
  const order = Array.isArray(value.providerOrder) ? [...value.providerOrder] : []
  if (!order.includes(ID)) {
    if (order.length === 0) order.push('default')
    order.push(ID)
    next = editConfig(next, 'json', ['providerOrder'], order)
  }
  return next
}

function openDatabase(file) {
  try {
    return new DatabaseSync(file)
  } catch (error) {
    if (String(error?.message ?? '').includes('not a database')) fail('ADAPTER_CONFIG_SCHEMA')
    throw error
  }
}

function journalMode(db) {
  try {
    const row = db.prepare('PRAGMA journal_mode').get()
    return typeof row?.journal_mode === 'string' ? row.journal_mode.toLowerCase() : ''
  } catch { return '' }
}

export const newMax = {
  id: 'newmax', name: 'NewMax', format: 'json',
  path: newMaxPath,
  detect(ctx) {
    try { if (fs.statSync(newMaxDir(ctx)).isDirectory()) return true } catch {}
    return newMaxApp(ctx)
  },
  apply(ctx) {
    if (DatabaseSync === null) {
      throw Object.assign(new Error('NewMax stores its settings in SQLite and this Node has no node:sqlite'), { code: 'ADAPTER_UNSUPPORTED' })
    }
    const file = newMaxPath(ctx)
    if (!isFile(file)) {
      const error = new Error('NewMax has not made its settings yet: open NewMax once, quit it, then connect again')
      error.code = 'ADAPTER_CONFIG_MISSING'
      throw error
    }
    const { base, key } = gatewayOf(ctx)
    const model = modelId(ctx)
    // every touched file's bytes before the first write: the database, and a
    // -wal beside it when one is there (a -shm is a cache SQLite rebuilds)
    const snapshots = [file, `${file}-wal`].filter(target => target === file || isFile(target)).map(target => snapshotFile(target))
    const db = openDatabase(file)
    try {
      db.exec('PRAGMA busy_timeout = 5000')
      const found = db.prepare('SELECT value FROM settings WHERE key = ?').get('app')
      const row = found && typeof found.value === 'string' ? found.value : null
      // NewMax lays its presets under a row magpie makes
      const next = wire(row ?? '{}', entryFor(base, key, model))
      if (row !== null && next === row) {
        return snapshots.map(snapshot => ({ file: snapshot.path, format: 'json', before: snapshot }))
      }
      const wal = journalMode(db) === 'wal'
      db.exec('BEGIN IMMEDIATE')
      try {
        db.prepare("INSERT INTO settings (key, value) VALUES ('app', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(next)
        db.exec('COMMIT')
      } catch (error) {
        try { db.exec('ROLLBACK') } catch {}
        throw error
      }
      if (wal) {
        try { db.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get() } catch {}
      }
      return snapshots.map(snapshot => ({ file: snapshot.path, format: 'json', before: snapshot }))
    } finally {
      try { db.close() } catch {}
    }
  },
}

export default newMax
