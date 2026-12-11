import * as fs from 'node:fs/promises'
import path from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { writeAtomic } from '../../../src/plugin-platform/helpers/filesystem.mjs'
import { isRecord } from '../contracts.mjs'
import { boundary, plain, privateRoot, ownedDirectory, diskPreflight } from './storage.mjs'
import { aborted, mediaFail } from './errors.mjs'

const extensions = { 'image/png': 'png', 'image/jpeg': 'jpg', 'image/webp': 'webp', 'video/webm': 'webm', 'video/mp4': 'mp4' }
const idPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/
function checkId(id) { if (typeof id !== 'string' || !idPattern.test(id)) mediaFail('INVALID_INPUT'); return id }
export function validateMedia(bytes, mime) {
  if (!Buffer.isBuffer(bytes) || bytes.length < 12 || !extensions[mime]) mediaFail('OUTPUT_INVALID')
  const good = mime === 'image/png' ? bytes.length >= 33 && bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && bytes.toString('ascii', 12, 16) === 'IHDR'
    : mime === 'image/jpeg' ? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
      : mime === 'image/webp' ? bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP'
        : mime === 'video/webm' ? bytes.readUInt32BE(0) === 0x1a45dfa3
          : bytes.toString('ascii', 4, 8) === 'ftyp'
  if (!good) mediaFail('OUTPUT_INVALID')
  if (mime === 'image/png') {
    const width = bytes.readUInt32BE(16), height = bytes.readUInt32BE(20)
    if (!width || !height || width > 16384 || height > 16384 || width * height > 64 * 1024 * 1024) mediaFail('OUTPUT_INVALID')
    return { width, height }
  }
  return {}
}
function metadata(value) {
  if (!isRecord(value)) mediaFail('INVALID_INPUT')
  const result = {}
  for (const key of ['prompt', 'negative']) {
    if (value[key] !== undefined) {
      if (typeof value[key] !== 'string' || value[key].length > 12000 || value[key].includes('\0')) mediaFail('INVALID_INPUT')
      result[key] = value[key]
    }
  }
  for (const key of ['seed', 'width', 'height', 'frames', 'fps', 'steps', 'cfg', 'strength', 'batch', 'batchIndex']) if (value[key] !== undefined) {
    if (!Number.isFinite(value[key]) || value[key] < 0) mediaFail('INVALID_INPUT')
    result[key] = value[key]
  }
  for (const key of ['modelId', 'engineId', 'workflowId', 'workflowHash', 'templateHash', 'sampler', 'scheduler', 'parentJobId', 'inputId', 'maskId']) if (value[key] !== undefined) {
    if (typeof value[key] !== 'string' || !/^[a-zA-Z0-9_.\/-]{1,180}$/.test(value[key]) || value[key].includes('..')) mediaFail('INVALID_INPUT')
    result[key] = value[key]
  }
  if (value.componentSha256 !== undefined) {
    if (!Array.isArray(value.componentSha256) || value.componentSha256.length > 20 || value.componentSha256.some(item => !/^[a-f0-9]{64}$/.test(item))) mediaFail('INVALID_INPUT')
    result.componentSha256 = [...value.componentSha256]
  }
  return result
}
export function createMediaGallery({ dataDir, quotaBytes = 4 * 1024 ** 3, maxArtifactBytes = 64 * 1024 ** 2, clock = Date.now, protectDirectory, preflight = diskPreflight } = {}) {
  let directory, tail = Promise.resolve()
  async function root() { return directory ??= await ownedDirectory(await privateRoot(dataDir, protectDirectory), 'gallery') }
  const serialized = operation => { const next = tail.then(operation); tail = next.catch(() => {}); return next }
  async function read(id) {
    checkId(id)
    const file = await boundary(await root(), `${id}.json`), stat = await plain(file, { missing: true })
    if (!stat) mediaFail('MODEL_MISSING')
    if (stat.size > 64 * 1024) mediaFail('STORAGE_UNSAFE')
    const value = JSON.parse(await fs.readFile(file, 'utf8'))
    if (value.id !== id || !extensions[value.mime] || value.file !== `${id}.${extensions[value.mime]}` || !Number.isSafeInteger(value.size) || value.size < 1 || value.size > maxArtifactBytes || !/^[a-f0-9]{64}$/.test(value.sha256)) mediaFail('STORAGE_UNSAFE')
    return value
  }
  function dto(value, includeMetadata = false) {
    const result = { id: value.id, handle: `gallery/${value.id}`, kind: value.kind, mime: value.mime, size: value.size, sha256: value.sha256,
      createdAt: value.createdAt, experimental: true, width: value.width ?? null, height: value.height ?? null,
      frames: value.frames ?? null, fps: value.fps ?? null, preview: value.kind === 'image' ? 'original' : null }
    if (includeMetadata) result.metadata = metadata(value.metadata)
    return result
  }
  async function entries() {
    const names = await fs.readdir(await root())
    if (names.length > 20000) mediaFail('INSUFFICIENT_DISK')
    const result = []
    for (const name of names) if (name.endsWith('.json') && idPattern.test(name.slice(0, -5))) result.push(await read(name.slice(0, -5)))
    return result
  }
  return {
    save: (artifact, inputMetadata = {}, signal) => serialized(async () => {
      aborted(signal)
      const { bytes, mime } = artifact, dimensions = validateMedia(bytes, mime)
      if (bytes.length > maxArtifactBytes) mediaFail('OUTPUT_TOO_LARGE')
      const savedMetadata = metadata(inputMetadata), location = await root()
      const all = await entries(), used = all.reduce((sum, value) => sum + value.size + Buffer.byteLength(JSON.stringify(value)), 0)
      if (used + bytes.length + Buffer.byteLength(JSON.stringify(savedMetadata)) > quotaBytes) mediaFail('INSUFFICIENT_DISK')
      await preflight(location, bytes.length + 64 * 1024)
      const id = randomUUID(), file = `${id}.${extensions[mime]}`, target = await boundary(location, file), pending = await boundary(location, `.${id}.partial`)
      let originalSaved = false, sidecarSaved = false
      try {
        const handle = await fs.open(pending, 'wx', 0o600)
        try { await handle.writeFile(bytes); await handle.sync() } finally { await handle.close() }
        aborted(signal)
        await fs.rename(pending, target); originalSaved = true
        const record = { id, file, kind: mime.startsWith('video/') ? 'video' : 'image', mime, size: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'), createdAt: new Date(clock()).toISOString(), metadata: savedMetadata,
          ...Object.fromEntries(['width', 'height', 'frames', 'fps'].filter(key => Number.isFinite(artifact[key]) && artifact[key] > 0).map(key => [key, artifact[key]])), ...dimensions }
        aborted(signal)
        await writeAtomic(location, `${id}.json`, record); sidecarSaved = true
        aborted(signal)
        return dto(record)
      } catch (error) {
        if (sidecarSaved) await fs.unlink(await boundary(location, `${id}.json`)).catch(() => {})
        if (originalSaved) await fs.unlink(target).catch(() => {})
        throw error
      } finally { await fs.unlink(pending).catch(() => {}) }
    }),
    async list({ limit = 60, offset = 0, kind } = {}) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 100 || !Number.isInteger(offset) || offset < 0 || offset > 10000 || kind !== undefined && !['image', 'video'].includes(kind)) mediaFail('INVALID_INPUT')
      const all = (await entries()).filter(value => !kind || value.kind === kind).sort((a, b) => b.createdAt.localeCompare(a.createdAt))
      return { items: all.slice(offset, offset + limit).map(value => dto(value)), total: all.length, quotaBytes, usedBytes: all.reduce((sum, value) => sum + value.size, 0) }
    },
    get: async id => dto(await read(id), true),
    async readArtifact(id, signal) {
      aborted(signal)
      const record = await read(id), file = await boundary(await root(), record.file), before = await plain(file)
      if (before.size !== record.size) mediaFail('INTEGRITY_FAILED')
      const handle = await fs.open(file, 'r'), chunks = []
      let count = 0
      try {
        for await (const chunk of handle.createReadStream({ autoClose: false })) {
          aborted(signal)
          count += chunk.length
          if (count > record.size || count > maxArtifactBytes) mediaFail('INTEGRITY_FAILED')
          chunks.push(chunk)
        }
      } finally { await handle.close() }
      const bytes = Buffer.concat(chunks, count), after = await plain(file)
      if (before.size !== after.size || before.mtimeMs !== after.mtimeMs || before.ino !== after.ino || count !== record.size || createHash('sha256').update(bytes).digest('hex') !== record.sha256) mediaFail('INTEGRITY_FAILED')
      aborted(signal)
      validateMedia(bytes, record.mime)
      return { bytes, mime: record.mime }
    },
    delete: id => serialized(async () => {
      const record = await read(id), location = await root()
      await fs.unlink(await boundary(location, record.file)).catch(error => { if (error.code !== 'ENOENT') throw error })
      await fs.unlink(await boundary(location, `${id}.json`))
      return { id, deleted: true }
    }),
    async ready() { await root() },
  }
}
