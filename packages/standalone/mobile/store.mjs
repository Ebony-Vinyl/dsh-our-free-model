import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'

export const MOBILE_SCHEMA_VERSION = 1
export const MAX_BLOB_BYTES = 8 * 1024 * 1024
export const MAX_BLOB_TOTAL_BYTES = 256 * 1024 * 1024
export const MAX_BLOB_COUNT = 4096

const ID_RE = /^[A-Za-z0-9][A-Za-z0-9_-]{0,79}$/
const BLOB_ID_RE = /^[a-f0-9]{64}$/
const COLLECTIONS = ['devices', 'chats', 'characters', 'personas', 'lorebooks', 'memories', 'presets', 'regexScripts']
const JSON_LIMIT = 16 * 1024 * 1024

export class MobileError extends Error {
  constructor(status, code, message, headers = {}) {
    super(message)
    this.name = 'MobileError'
    this.statusCode = status
    this.code = code
    this.headers = headers
  }
}

export function mobileError(status, code, message, headers = {}) {
  return new MobileError(status, code, message, headers)
}

export function assertId(value, field = 'id') {
  if (typeof value !== 'string' || !ID_RE.test(value)) {
    throw mobileError(400, 'MOBILE_INVALID_ID', `${field} must be a safe identifier`)
  }
  return value
}

export function newId(prefix) {
  return `${prefix}_${crypto.randomBytes(12).toString('hex')}`
}

export function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false
  const prototype = Object.getPrototypeOf(value)
  return prototype === Object.prototype || prototype === null
}

export function boundedString(value, field, max = 4000, { optional = false, trim = false } = {}) {
  if (value === undefined && optional) return undefined
  if (typeof value !== 'string') throw mobileError(400, 'MOBILE_INVALID_FIELD', `${field} must be a string`)
  const text = trim ? value.trim() : value
  if (text.length > max) throw mobileError(413, 'MOBILE_FIELD_TOO_LARGE', `${field} exceeds ${max} characters`)
  return text
}

export function boundedStringArray(value, field, { maxItems = 256, maxLength = 512 } = {}) {
  if (!Array.isArray(value)) throw mobileError(400, 'MOBILE_INVALID_FIELD', `${field} must be an array`)
  if (value.length > maxItems) throw mobileError(413, 'MOBILE_FIELD_TOO_LARGE', `${field} has too many entries`)
  return value.map((entry, index) => boundedString(entry, `${field}[${index}]`, maxLength, { trim: true }).trim()).filter(Boolean)
}

export function boundedNumber(value, field, min, max, { integer = false } = {}) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min || value > max || integer && !Number.isInteger(value)) {
    throw mobileError(400, 'MOBILE_INVALID_FIELD', `${field} must be ${integer ? 'an integer' : 'a number'} from ${min} to ${max}`)
  }
  return value
}

function clone(value) {
  return structuredClone(value)
}

function emptyState() {
  return {
    schemaVersion: MOBILE_SCHEMA_VERSION,
    devices: [],
    chats: [],
    characters: [],
    personas: [],
    lorebooks: [],
    memories: [],
    presets: [],
    regexScripts: [],
    settings: {
      schemaVersion: 1,
      defaultModel: '',
      defaultPresetId: null,
      defaultPersonaId: null,
      defaultCharacterId: null,
      memoryEnabled: true,
      autoMemory: false,
      memoryTopK: 6,
      memoryBudget: 4000,
      historyDepth: 30,
      authorNote: '',
      streaming: true,
      haptics: true,
      updatedAt: new Date().toISOString(),
    },
  }
}

function validBlobId(value) {
  return typeof value === 'string' && BLOB_ID_RE.test(value)
}

function sanitizeBlobRef(value) {
  if (!isPlainObject(value) || !validBlobId(value.id) || !validBlobId(value.sha256)) return null
  return {
    id: value.id,
    sha256: value.sha256,
    name: boundedString(value.name ?? '', 'blob.name', 240, { optional: true }),
    mime: boundedString(value.mime ?? 'application/octet-stream', 'blob.mime', 128, { optional: true }),
    size: Number.isInteger(value.size) && value.size >= 0 && value.size <= MAX_BLOB_BYTES ? value.size : 0,
    ...(Number.isInteger(value.width) && value.width > 0 ? { width: value.width } : {}),
    ...(Number.isInteger(value.height) && value.height > 0 ? { height: value.height } : {}),
  }
}

function normalizeStoredState(raw) {
  const base = emptyState()
  if (!isPlainObject(raw) || raw.schemaVersion !== MOBILE_SCHEMA_VERSION) return base
  for (const key of COLLECTIONS) {
    if (Array.isArray(raw[key])) base[key] = raw[key].filter(item => isPlainObject(item) && typeof item.id === 'string' && ID_RE.test(item.id)).slice(0, 20000)
  }
  if (isPlainObject(raw.settings)) base.settings = { ...base.settings, ...raw.settings, schemaVersion: 1 }
  return base
}

function atomicWriteJson(file, value) {
  const text = JSON.stringify(value)
  if (Buffer.byteLength(text) > JSON_LIMIT) throw mobileError(413, 'MOBILE_STORE_TOO_LARGE', 'Mobile data exceeds the persistence limit')
  const temporary = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 })
  fs.writeFileSync(temporary, text, { mode: 0o600, flag: 'wx' })
  fs.renameSync(temporary, file)
}

export function createMobileStore({ dataDir, now = () => Date.now(), blobQuotaBytes = MAX_BLOB_TOTAL_BYTES, blobMaxBytes = MAX_BLOB_BYTES }) {
  if (typeof dataDir !== 'string' || !path.isAbsolute(dataDir)) throw new TypeError('dataDir must be an absolute path')
  const root = path.resolve(dataDir, 'mobile')
  const blobsDir = path.join(root, 'blobs')
  const stateFile = path.join(root, 'state.json')
  fs.mkdirSync(blobsDir, { recursive: true, mode: 0o700 })
  let state = emptyState()
  let corrupted = false
  try {
    if (fs.existsSync(stateFile)) {
      const raw = fs.readFileSync(stateFile, 'utf8')
      if (Buffer.byteLength(raw) > JSON_LIMIT) throw new Error('too large')
      state = normalizeStoredState(JSON.parse(raw))
    }
  } catch {
    corrupted = true
    const backup = `${stateFile}.corrupt-${now()}`
    try { fs.renameSync(stateFile, backup) } catch { /* keep serving a clean state */ }
  }
  let queue = Promise.resolve()
  let closed = false
  const run = fn => {
    const next = queue.then(() => {
      if (closed) throw mobileError(503, 'MOBILE_STORE_CLOSED', 'Mobile store is closed')
      return fn()
    })
    queue = next.catch(() => {})
    return next
  }
  const persist = () => {
    atomicWriteJson(stateFile, state)
  }
  const blobPath = id => {
    if (!validBlobId(id)) throw mobileError(400, 'MOBILE_INVALID_ID', 'Invalid blob id')
    const file = path.join(blobsDir, id)
    if (path.dirname(file) !== blobsDir) throw mobileError(400, 'MOBILE_INVALID_ID', 'Invalid blob path')
    return file
  }
  const blobStats = () => {
    let bytes = 0, count = 0
    for (const entry of fs.readdirSync(blobsDir, { withFileTypes: true })) {
      if (!entry.isFile() || !validBlobId(entry.name)) continue
      const stat = fs.statSync(path.join(blobsDir, entry.name))
      bytes += stat.size
      count++
    }
    return { count, bytes }
  }
  const removeBlobSync = id => {
    const file = blobPath(id)
    try { fs.unlinkSync(file) } catch (error) { if (error.code !== 'ENOENT') throw error }
    try { fs.unlinkSync(`${file}.json`) } catch (error) { if (error.code !== 'ENOENT') throw error }
  }
  const putBlobSync = (bytes, { name = '', mime = 'application/octet-stream', width, height } = {}) => {
    const buffer = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes)
    if (buffer.length === 0) throw mobileError(400, 'MOBILE_EMPTY_BLOB', 'Blob cannot be empty')
    if (buffer.length > blobMaxBytes) throw mobileError(413, 'MOBILE_BLOB_TOO_LARGE', `Blob exceeds ${blobMaxBytes} bytes`)
    const id = crypto.createHash('sha256').update(buffer).digest('hex')
    const file = blobPath(id)
    const metadataFile = `${file}.json`
    if (!fs.existsSync(file)) {
      const stats = blobStats()
      if (stats.count >= MAX_BLOB_COUNT) throw mobileError(413, 'MOBILE_BLOB_LIMIT', 'Too many stored blobs')
      if (stats.bytes + buffer.length > blobQuotaBytes) throw mobileError(413, 'MOBILE_BLOB_QUOTA', 'Mobile blob storage quota exceeded')
      const temporary = `${file}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`
      fs.writeFileSync(temporary, buffer, { mode: 0o600, flag: 'wx' })
      fs.renameSync(temporary, file)
      fs.writeFileSync(metadataFile, JSON.stringify({ name, mime, width, height }), { mode: 0o600 })
    }
    return {
      id, sha256: id,
      name: boundedString(name, 'blob.name', 240, { optional: true, trim: true }) || '',
      mime: boundedString(mime, 'blob.mime', 128, { optional: true, trim: true }) || 'application/octet-stream',
      size: buffer.length,
      ...(Number.isInteger(width) && width > 0 ? { width } : {}),
      ...(Number.isInteger(height) && height > 0 ? { height } : {}),
    }
  }
  const readBlobSync = id => {
    const file = blobPath(id)
    let stat
    try { stat = fs.lstatSync(file) } catch { throw mobileError(404, 'MOBILE_BLOB_NOT_FOUND', 'Blob not found') }
    if (!stat.isFile() || stat.size > blobMaxBytes) throw mobileError(404, 'MOBILE_BLOB_NOT_FOUND', 'Blob not found')
    return { bytes: fs.readFileSync(file), size: stat.size }
  }
  const readBlobMetaSync = id => {
    const file = `${blobPath(id)}.json`
    try {
      const value = JSON.parse(fs.readFileSync(file, 'utf8'))
      if (isPlainObject(value)) return value
    } catch { /* metadata is best-effort */ }
    return { mime: 'application/octet-stream' }
  }
  return {
    root,
    get corrupted() { return corrupted },
    snapshot() {
      return clone(state)
    },
    read(fn) {
      return run(() => fn(clone(state)))
    },
    write(fn) {
      return run(() => {
        const draft = clone(state)
        const result = fn(draft)
        atomicWriteJson(stateFile, draft)
        state = draft
        return result
      })
    },
    blobStats,
    blobQuotaBytes,
    putBlobSync,
    removeBlobSync,
    readBlobSync,
    readBlobMetaSync,
    exportBlobs(ids) {
      const result = {}
      for (const id of ids) {
        if (!validBlobId(id) || result[id]) continue
        try {
          const blob = readBlobSync(id)
          const meta = readBlobMetaSync(id)
          const ref = findBlobRef(state, id)
          result[id] = {
            name: meta.name ?? ref?.name ?? '',
            mime: meta.mime ?? ref?.mime ?? 'application/octet-stream',
            dataBase64: blob.bytes.toString('base64'),
          }
        } catch { /* missing blobs are simply not exported */ }
      }
      return result
    },
    async close() {
      closed = true
      await queue
    },
  }
}

function findBlobRef(state, id) {
  for (const character of state.characters) {
    if (character.avatarBlobId === id) return { name: 'avatar', mime: 'image/png' }
  }
  for (const persona of state.personas) {
    if (persona.avatarBlobId === id) return { name: 'avatar', mime: 'image/png' }
  }
  for (const chat of state.chats) {
    for (const node of chat.nodes ?? []) {
      for (const attachment of node.attachments ?? []) {
        if (attachment.id === id) return attachment
      }
    }
  }
  return null
}

export function dataUrlToBlob(dataUrl, limits = {}) {
  if (typeof dataUrl !== 'string' || dataUrl.length > 24 * 1024 * 1024) {
    throw mobileError(413, 'MOBILE_ATTACHMENT_TOO_LARGE', 'Attachment data is too large')
  }
  const match = /^data:([\w.+-]+\/[\w.+-]+);base64,([A-Za-z0-9+/=\r\n]+)$/.exec(dataUrl)
  if (!match) throw mobileError(400, 'MOBILE_INVALID_ATTACHMENT', 'Attachment must be a base64 data URL')
  const mime = match[1].toLowerCase()
  const officeMime = mime === 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
    || mime === 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    || mime === 'application/vnd.openxmlformats-officedocument.presentationml.presentation'
    || mime === 'application/msword'
    || mime === 'application/vnd.ms-excel'
    || mime === 'application/vnd.ms-powerpoint'
  if (!mime.startsWith('image/') && mime !== 'application/pdf' && mime !== 'text/plain' && mime !== 'application/octet-stream' && !officeMime) {
    throw mobileError(415, 'MOBILE_UNSUPPORTED_ATTACHMENT', 'Unsupported attachment media type')
  }
  const bytes = Buffer.from(match[2].replace(/\s+/g, ''), 'base64')
  if (bytes.length === 0) throw mobileError(400, 'MOBILE_INVALID_ATTACHMENT', 'Attachment is empty')
  if (bytes.length > (limits.maxBytes ?? MAX_BLOB_BYTES)) throw mobileError(413, 'MOBILE_ATTACHMENT_TOO_LARGE', 'Attachment is too large')
  return { bytes, mime }
}
