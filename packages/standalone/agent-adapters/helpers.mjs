import fs from 'node:fs'
import path from 'node:path'
import { randomUUID } from 'node:crypto'
import { restrictPermissions } from '../../../src/open-external.js'
import { editConfig, parseConfig } from '../../local-hub/agents/formats.mjs'

const MAX_CONFIG = 2 * 1024 * 1024
const fail = code => { throw Object.assign(new Error(code), { code }) }

export function expandPath(template, { home, env = process.env, platform = process.platform } = {}) {
  if (typeof template !== 'string' || template === '') fail('ADAPTER_PATH_UNAVAILABLE')
  let value = template
  if (value === '~') value = home
  else if (value.startsWith('~/') || value.startsWith('~\\')) value = path.join(home, value.slice(2))
  value = value.replace(/%([A-Za-z_][A-Za-z0-9_]*)%/g, (_, name) => env[name] ?? '')
  value = value.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, (_, name) => env[name] ?? '')
  if (value === '' || !path.isAbsolute(value) || /[\0\r\n]/.test(value)) fail('ADAPTER_PATH_UNAVAILABLE')
  if (value.split(/[\\/]/).some(piece => piece === '..')) fail('ADAPTER_PATH_UNSAFE')
  return path.resolve(value)
}

export function adapterPath(adapter, context) {
  if (typeof adapter.path === 'function') return adapter.path(context)
  const template = adapter.paths?.[context.platform] ?? adapter.paths?.default
  return expandPath(template, context)
}

export function readConfig(file, format) {
  let text
  try { text = fs.readFileSync(file, 'utf8') } catch (error) {
    if (error.code === 'ENOENT') return { exists: false, text: '', value: {} }
    throw error
  }
  if (text.length > MAX_CONFIG) fail('ADAPTER_CONFIG_TOO_LARGE')
  try { return { exists: true, text, value: parseConfig(text, format) } }
  catch { fail('ADAPTER_CONFIG_MALFORMED') }
}

export function writeConfigText(file, text, mode = 0o600) {
  writeAtomic(file, text, mode)
}

function writeAtomic(file, text, mode = 0o600) {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  const temporary = `${file}.${randomUUID()}.tmp`
  try {
    fs.writeFileSync(temporary, text, { mode, flag: 'wx' })
    fs.chmodSync(temporary, mode)
    restrictPermissions(temporary)
    fs.renameSync(temporary, file)
  } finally {
    try { fs.unlinkSync(temporary) } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
}

export function snapshotFile(file) {
  let info
  try { info = fs.lstatSync(file) } catch (error) {
    if (error.code === 'ENOENT') {
      const snapshot = { path: file, existed: false, bytes: '' }
      Object.defineProperty(snapshot, 'mode', { value: 0o600, enumerable: false })
      return snapshot
    }
    throw error
  }
  if (info.isSymbolicLink()) fail('ADAPTER_UNSAFE_PATH')
  if (!info.isFile()) fail('ADAPTER_UNSAFE_PATH')
  try {
    const bytes = fs.readFileSync(file)
    const snapshot = { path: file, existed: true, bytes: bytes.toString('base64') }
    Object.defineProperty(snapshot, 'mode', { value: info.mode & 0o777, enumerable: false })
    return snapshot
  } catch (error) { throw error }
}

export function restoreFile(snapshot) {
  if (snapshot.existed) {
    writeAtomic(snapshot.path, Buffer.from(snapshot.bytes, 'base64'), snapshot.mode ?? 0o600)
    return
  }
  try { fs.unlinkSync(snapshot.path) } catch (error) { if (error.code !== 'ENOENT') throw error }
}

export function applyFields(file, format, fields, context) {
  const before = readConfig(file, format)
  const snapshot = snapshotFile(file)
  let text = before.text
  if (!before.exists) text = format === 'toml' ? '' : '{}\n'
  for (const field of fields) {
    const value = typeof field.value === 'function' ? field.value(context) : field.value
    if (value === undefined) continue
    text = editConfig(text, format, field.path, value, field.remove === true)
  }
  writeAtomic(file, text)
  return { file, format, before: snapshot }
}

export function journalPath(dataDir, id) {
  return path.join(dataDir, 'agent-adapters', `${id}.json`)
}

export function loadJournal(dataDir, id) {
  try {
    const value = JSON.parse(fs.readFileSync(journalPath(dataDir, id), 'utf8'))
    if (!value || value.format !== 'ofm-agent-adapter/1' || !Array.isArray(value.files)) fail('ADAPTER_JOURNAL_CORRUPT')
    return value
  } catch (error) {
    if (error.code === 'ENOENT') return null
    throw error
  }
}

export function saveJournal(dataDir, id, entry) {
  writeAtomic(journalPath(dataDir, id), `${JSON.stringify(entry, null, 2)}\n`)
}

export function clearJournal(dataDir, id) {
  try { fs.unlinkSync(journalPath(dataDir, id)) } catch (error) { if (error.code !== 'ENOENT') throw error }
}

export function fieldsReader(file, format, fields) {
  const config = readConfig(file, format)
  const out = {}
  for (const field of fields) {
    let node = config.value
    for (const key of field.path) node = node?.[key]
    out[field.role ?? field.path.join('.')] = node
  }
  return { exists: config.exists, values: out }
}
