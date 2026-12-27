import * as fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { safeAbsolute } from '../../../src/plugin-platform/sources/security.mjs'
import { protectDirectory, plain, boundary, writeAtomic, hashFile, managerLock, removeOwned } from '../../../src/plugin-platform/helpers/filesystem.mjs'
import { validateCatalogFile } from '../catalog/schema.mjs'
import { isId } from '../contracts.mjs'
import { GiB } from '../hardware/index.mjs'
import { createTransport, DownloadError, reject, validateDigest, combine } from './transport.mjs'
import { validateExternalFiles } from './external.mjs'
import { filePath } from '../market/normalize.mjs'
export { DownloadError } from './transport.mjs'

const sha = bytes => createHash('sha256').update(bytes).digest('hex')
const strongEtag = value => typeof value === 'string' && /^"[^\r\n]{0,300}"$/.test(value) ? value : null
const safeCode = error => error instanceof DownloadError ? error.code : error?.code === 'ENOSPC' ? 'DL_DISK_FULL' : 'DL_TRANSFER_FAILED'
const fileIdentity = file => sha(JSON.stringify({ sha256: file.sha256, size: file.size, ...(file.upstreamSha256 === null ? { urls: file.urls } : {}) }))

export async function createDownloadService({ dataDir, modelRoot = path.join(dataDir, 'models'), catalog, network = null, events = null,
  signal, clock = Date.now, quotaBytes = 100 * GiB, maxConnections = 4, segmentBytes = 8 * 1024 ** 2, largeFileBytes = 32 * 1024 ** 2,
  mirrorOrder = ['hf-mirror.com', 'modelscope.cn', 'huggingface.co', 'github.com'], bytesPerSecond = 0,
  statfs = fs.statfs, secureDirectory = protectDirectory, writeChunk, canRemoveInstalled = () => false, transportOptions = {} } = {}) {
  if (!catalog || !Number.isSafeInteger(quotaBytes) || quotaBytes <= 0 || !Number.isSafeInteger(segmentBytes) || segmentBytes < 1
    || segmentBytes > 16 * 1024 ** 2 || !Number.isSafeInteger(largeFileBytes) || largeFileBytes < 1 || !Number.isFinite(bytesPerSecond) || bytesPerSecond < 0
    || !Number.isInteger(maxConnections) || maxConnections < 1 || maxConnections > 4) reject('DL_INVALID_INPUT')
  const transport = createTransport({ ...transportOptions, network, connections: maxConnections, bytesPerSecond, clock })
  const root = await secureDirectory(safeAbsolute(path.join(dataDir, 'downloads')), { signal })
  const models = await secureDirectory(safeAbsolute(modelRoot), { signal })
  const content = path.join(models, 'sha256')
  await fs.mkdir(content, { recursive: true, mode: 0o700 }); await plain(content, { directory: true })
  const layouts = path.join(models, 'market-layouts')
  await fs.mkdir(layouts, { recursive: true, mode: 0o700 }); await plain(layouts, { directory: true })
  const unlockRoot = await managerLock(root)
  let unlockModels
  try { unlockModels = await managerLock(models) } catch (error) { await unlockRoot(); throw error }
  const unlock = async () => { try { await unlockModels() } finally { await unlockRoot() } }
  const shutdown = new AbortController(), active = new Map(), records = new Map(), reservations = new Map(), leases = new Map(), layoutTasks = new Map()
  let closed = false, installed = { schemaVersion: 1, files: {} }, admission = Promise.resolve(), manifestWrites = Promise.resolve()
  const combined = combine(signal, shutdown.signal)
  const check = () => { if (closed) reject('DL_CLOSED') }
  const diskFile = async (name, missing = true) => { const file = await boundary(content, name); await plain(file, { missing }); return file }
  try {
    const parsed = JSON.parse(await fs.readFile(await boundary(root, 'installed.json'), 'utf8'))
    if (parsed?.schemaVersion !== 1 || !parsed.files || typeof parsed.files !== 'object' || Array.isArray(parsed.files)) reject('DL_STATE_INVALID')
    for (const [key, row] of Object.entries(parsed.files)) {
      validateDigest(key)
      if (!Number.isSafeInteger(row?.size) || row.size <= 0 || !Array.isArray(row.entries) || !row.entries.every(isId) || !Number.isFinite(Date.parse(row.verifiedAt))) reject('DL_STATE_INVALID')
    }
    installed = parsed
  } catch (error) {
    if (error.code !== 'ENOENT') {
      await unlock()
      if (error instanceof SyntaxError || error.code === 'DL_INVALID_INPUT') reject('DL_STATE_INVALID')
      throw error
    }
  }

  const publicRecord = row => ({ id: row.sha256, entryId: row.entryId, name: row.name, sha256: row.computedSha256 ?? row.sha256, size: row.size,
    ...(row.external ? { source: 'market', upstreamSha256: row.upstreamSha256, warnings: row.upstreamSha256 === null ? ['UPSTREAM_SHA256_UNAVAILABLE'] : [] } : {}),
    state: row.state, progress: { done: row.done ?? 0, total: row.size, unit: 'bytes' }, errorCode: row.errorCode ?? null, updatedAt: row.updatedAt })
  const emit = row => { try { events?.publish('downloads.updated', publicRecord(row)) } catch {} }
  function validateRecord(row, expected) {
    if (!row || row.schemaVersion !== 1 || row.sha256 !== expected || !/^[a-f0-9]{64}$/.test(row.identity) || !Number.isSafeInteger(row.size) || row.size <= 0
      || typeof row.name !== 'string' || !isId(row.entryId)
      || !Array.isArray(row.ranges) || row.ranges.length > 100000 || !Number.isSafeInteger(row.done) || row.done < 0 || row.done > row.size
      || !['queued', 'running', 'paused', 'cancelled', 'failed', 'verified'].includes(row.state)
      || (![null, undefined].includes(row.errorCode) && !/^DL_[A-Z_]{1,60}$/.test(row.errorCode))
      || (row.source !== null && !['hf-mirror.com', 'modelscope.cn', 'huggingface.co', 'github.com'].includes(row.source))
      || (row.etag !== null && strongEtag(row.etag) !== row.etag) || !Number.isFinite(Date.parse(row.updatedAt))) reject('DL_STATE_INVALID')
    try { filePath(row.name) } catch { reject('DL_STATE_INVALID') }
    if (row.external !== undefined) {
      if (row.external !== true || !(row.upstreamSha256 === null || row.upstreamSha256 === row.sha256)) reject('DL_STATE_INVALID')
      const valid = validateExternalFiles([{ name: row.name, size: row.size, sha256: row.upstreamSha256, urls: row.urls, redirectHosts: row.redirectHosts }])[0]
      if (valid.sha256 !== row.sha256 || fileIdentity(valid) !== row.identity) reject('DL_STATE_INVALID')
      if (row.computedSha256 !== undefined) validateDigest(row.computedSha256)
    }
    return row
  }
  async function save(row) {
    row.updatedAt = new Date(clock()).toISOString()
    row.saveChain ??= Promise.resolve()
    const { saveChain, ...fields } = row
    const snapshot = structuredClone(fields)
    const next = row.saveChain.then(() => writeAtomic(root, `${row.sha256}.json`, snapshot))
    row.saveChain = next.catch(() => {})
    try { await next } catch { reject('DL_STORAGE_FAILED') }
    emit(row)
  }
  async function commitManifest(edit) {
    const next = manifestWrites.then(async () => {
      const copy = structuredClone(installed)
      edit(copy)
      await writeAtomic(root, 'installed.json', copy)
      installed = copy
    })
    manifestWrites = next.catch(() => {})
    try { await next } catch { reject('DL_STORAGE_FAILED') }
  }
  async function usage() {
    let bytes = 0
    for (const name of await fs.readdir(content)) {
      if (!/^(?:[a-f0-9]{64}|\.[a-f0-9]{64}\.part|\.[a-f0-9]{64}\.\d+\.bad)$/.test(name)) continue
      try { bytes += (await plain(await diskFile(name, false))).size } catch (error) { if (error.code !== 'ENOENT') throw error }
    }
    let count = 0
    async function layoutUsage(directory) {
      for (const name of await fs.readdir(directory)) {
        if (++count > 32768) reject('DL_STATE_INVALID')
        const file = path.join(directory, name), stat = await fs.lstat(file)
        if (stat.isSymbolicLink()) reject('DL_STATE_INVALID')
        if (stat.isDirectory()) await layoutUsage(file)
        else { await plain(file); bytes += stat.size }
      }
    }
    await plain(layouts, { directory: true }); await layoutUsage(layouts)
    return bytes
  }
  async function reserve(file) {
    const prior = admission
    let release
    admission = new Promise(resolve => { release = resolve })
    await prior
    try {
      const disk = await statfs(content), free = Number(disk.bavail) * Number(disk.bsize)
      const reserved = [...reservations.values()].reduce((sum, value) => sum + value, 0)
      // Full artifact + 20% for resume too: sparse apparent size is not a reservation.
      const required = Math.ceil(file.size * 1.2)
      if (!Number.isFinite(free) || free < required + reserved) reject('DL_DISK_SPACE')
      if (await usage() + reserved + required > quotaBytes) reject('DL_QUOTA')
      if (Number(disk.type) === 0x4d44 && file.size > 0xffffffff) reject('DL_FILESYSTEM_LIMIT')
      reservations.set(file.sha256, required)
    } finally { release() }
  }
  async function loadRecord(file, entryId) {
    let row = records.get(file.sha256)
    if (!row) {
      try { row = JSON.parse(await fs.readFile(await boundary(root, `${file.sha256}.json`), 'utf8')) }
      catch (error) { if (error.code !== 'ENOENT') reject('DL_STATE_INVALID') }
    }
    if (row) { validateRecord(row, file.sha256); if (row.identity !== fileIdentity(file)) reject('DL_STATE_INVALID') }
    row ??= { schemaVersion: 1, identity: fileIdentity(file), sha256: file.sha256, size: file.size, name: file.name,
      entryId, ranges: [], done: 0, etag: null, source: null, state: 'queued',
      ...(file.external ? { external: true, upstreamSha256: file.upstreamSha256, urls: [...file.urls], redirectHosts: [...file.redirectHosts] } : {}) }
    row.entryId = entryId; row.name = file.name; records.set(file.sha256, row)
    return row
  }
  async function installedResult(file, entryId) {
    const record = records.get(file.sha256)
    const expectedDigest = file.upstreamSha256 === null ? record?.computedSha256 : file.sha256
    if (!expectedDigest) return null
    validateDigest(expectedDigest)
    const target = await diskFile(expectedDigest)
    if (!(await plain(target, { missing: true }))) return null
    const actual = await hashFile(target)
    if (actual.size !== file.size || actual.sha256 !== expectedDigest) {
      await fs.rename(target, await diskFile(`.${expectedDigest}.${clock()}.bad`)); await commitManifest(next => { delete next.files[expectedDigest] })
      reject('DL_HASH_MISMATCH')
    }
    await commitManifest(next => {
      const info = next.files[expectedDigest] ?? { size: file.size, entries: [], verifiedAt: new Date(clock()).toISOString() }
      if (!info.entries.includes(entryId)) info.entries.push(entryId)
      next.files[expectedDigest] = info
    })
    return { path: target, sha256: expectedDigest, size: file.size, ...(file.external ? { upstreamSha256: file.upstreamSha256, warnings: file.upstreamSha256 === null ? ['UPSTREAM_SHA256_UNAVAILABLE'] : [] } : {}) }
  }
  async function transfer(file, entryId, task) {
    const row = await loadRecord(file, entryId)
    let handle
    try {
      task.signal.throwIfAborted()
      const existing = await installedResult(file, entryId)
      if (existing) { row.state = 'verified'; row.done = file.size; await save(row); return existing }
      await reserve(file)
      const partial = await diskFile(`.${file.sha256}.part`)
      try { handle = await fs.open(partial, 'r+') } catch (error) { if (error.code !== 'ENOENT') throw error; handle = await fs.open(partial, 'wx+', 0o600) }
      const safeRanges = []
      for (const range of row.ranges) {
        if (!Number.isSafeInteger(range.start) || !Number.isSafeInteger(range.end) || range.start < 0 || range.end >= file.size || range.end < range.start
          || range.end - range.start + 1 > segmentBytes || !/^[a-f0-9]{64}$/.test(range.sha256)) continue
        const data = Buffer.alloc(range.end - range.start + 1), read = await handle.read(data, 0, data.length, range.start)
        if (read.bytesRead === data.length && sha(data) === range.sha256 && !safeRanges.some(other => other.start <= range.end && range.start <= other.end)) safeRanges.push(range)
      }
      row.ranges = safeRanges; row.done = safeRanges.reduce((sum, range) => sum + range.end - range.start + 1, 0)
      row.state = 'running'; row.errorCode = null; await save(row)
      const urls = [...file.urls].sort((a, b) => {
        const rank = url => { const index = mirrorOrder.indexOf(new URL(url).hostname); return index === -1 ? 99 : index }
        return rank(a) - rank(b)
      })
      let completed = false, lastError
      for (const address of urls) {
        for (let changed = 0; changed < 2; changed++) {
          task.signal.throwIfAborted()
          try {
            const metadata = await transport.request(address, file, { method: 'HEAD', signal: task.signal, consume: async response => {
              if ([405, 501].includes(response.status)) return { etag: null }
              if (!response.ok) reject('DL_HTTP_STATUS')
              const length = response.headers.get('content-length')
              if (length !== null && Number(length) !== file.size) reject('DL_SIZE_MISMATCH')
              return { etag: strongEtag(response.headers.get('etag')) }
            } })
            const host = new URL(address).hostname
            if ((row.source !== null && row.source !== host) || row.etag !== metadata.etag || (!metadata.etag && row.ranges.length)) {
              await handle.truncate(0); row.ranges = []; row.done = 0
            }
            row.source = host; row.etag = metadata.etag; await save(row)
            try { await ranged(address, file, row, handle, task) }
            catch (error) {
              if (error.code !== 'DL_RANGE_UNSUPPORTED') throw error
              await handle.truncate(0); row.ranges = []; row.done = 0; await save(row)
              await full(address, file, row, handle, task)
            }
            completed = true; break
          } catch (error) {
            task.signal.throwIfAborted(); lastError = error
            if (error.code === 'ENOSPC' || error.code === 'DL_DISK_FULL' || error.code === 'DL_HASH_MISMATCH') throw error
            if (error.code !== 'DL_SOURCE_CHANGED') break
            row.etag = null
          }
        }
        if (completed) break
      }
      if (!completed) throw lastError ?? new DownloadError('DL_TRANSFER_FAILED')
      await handle.sync(); await handle.close(); handle = null
      task.signal.throwIfAborted()
      const actual = await hashFile(partial)
      if (actual.size !== file.size || file.upstreamSha256 !== null && actual.sha256 !== file.sha256) {
        await fs.rename(partial, await diskFile(`.${file.sha256}.${clock()}.bad`))
        row.ranges = []; row.done = 0
        reject(actual.size !== file.size ? 'DL_SIZE_MISMATCH' : 'DL_HASH_MISMATCH')
      }
      const target = await diskFile(actual.sha256)
      task.signal.throwIfAborted()
      const exists = await plain(target, { missing: true })
      if (exists) {
        const current = await hashFile(target)
        if (current.sha256 !== actual.sha256 || current.size !== actual.size) reject('DL_HASH_MISMATCH')
        await fs.unlink(partial)
      } else await fs.rename(partial, target)
      if (file.upstreamSha256 === null) row.computedSha256 = actual.sha256
      await commitManifest(next => {
        const entries = [...new Set([...(next.files[actual.sha256]?.entries ?? []), entryId])]
        next.files[actual.sha256] = { size: file.size, entries, verifiedAt: new Date(clock()).toISOString() }
      })
      row.state = 'verified'; row.done = file.size; await save(row)
      return { path: target, sha256: actual.sha256, size: file.size, ...(file.external ? { upstreamSha256: file.upstreamSha256, warnings: file.upstreamSha256 === null ? ['UPSTREAM_SHA256_UNAVAILABLE'] : [] } : {}) }
    } catch (error) {
      row.state = task.signal.aborted ? task.intent ?? 'paused' : 'failed'
      row.errorCode = task.signal.aborted ? null : safeCode(error)
      await save(row).catch(() => {})
      if (task.signal.aborted) throw task.signal.reason
      throw new DownloadError(safeCode(error))
    } finally { await handle?.close().catch(() => {}); reservations.delete(file.sha256) }
  }
  async function write(handle, buffer, offset) {
    let done = 0
    while (done < buffer.length) {
      const result = writeChunk ? await writeChunk(handle, buffer.subarray(done), offset + done) : await handle.write(buffer, done, buffer.length - done, offset + done)
      if (!result?.bytesWritten) reject('DL_DISK_FULL')
      done += result.bytesWritten
    }
  }
  function notify(task, row, inFlight, force = false) {
    if (!force && task.lastProgressAt !== undefined && clock() - task.lastProgressAt < 100) return
    task.lastProgressAt = clock()
    const done = Math.min(row.size, row.done + [...inFlight.values()].reduce((sum, value) => sum + value, 0))
    for (const listener of task.listeners) { try { listener(done) } catch {} }
  }
  async function ranged(address, file, row, handle, task) {
    const ranges = []
    for (let start = 0; start < file.size; start += segmentBytes) {
      const end = Math.min(file.size - 1, start + segmentBytes - 1)
      if (!row.ranges.some(range => range.start === start && range.end === end)) ranges.push({ start, end })
    }
    const group = new AbortController(), inflight = new Map(), requestSignal = combine(task.signal, group.signal)
    let cursor = 0, firstError
    const worker = async () => {
      while (cursor < ranges.length) {
        requestSignal.throwIfAborted()
        const range = ranges[cursor++]
        await transport.request(address, file, { signal: requestSignal, headers: { Range: `bytes=${range.start}-${range.end}`, ...(row.etag ? { 'If-Range': row.etag } : {}) },
          consume: async (response, bodySignal, throttle) => {
            if (response.status === 200) { await response.body?.cancel(); reject('DL_RANGE_UNSUPPORTED') }
            if (response.status !== 206) { await response.body?.cancel(); reject('DL_HTTP_STATUS') }
            const match = response.headers.get('content-range')?.match(/^bytes (\d+)-(\d+)\/(\d+)$/)
            if (!match || Number(match[1]) !== range.start || Number(match[2]) !== range.end || Number(match[3]) !== file.size) { await response.body?.cancel(); reject('DL_RANGE_INVALID') }
            const etag = strongEtag(response.headers.get('etag'))
            if (row.etag && etag !== row.etag) { await response.body?.cancel(); reject('DL_SOURCE_CHANGED') }
            if (/text\/html/i.test(response.headers.get('content-type') ?? '') || file.upstreamSha256 !== null && /application\/json/i.test(response.headers.get('content-type') ?? '') || !['identity', null].includes(response.headers.get('content-encoding'))) { await response.body?.cancel(); reject('DL_CONTENT_INVALID') }
            const hash = createHash('sha256'); let count = 0
            try {
              for await (const chunk of response.body ?? []) {
                bodySignal.throwIfAborted()
                const buffer = Buffer.from(chunk)
                if (count + buffer.length > range.end - range.start + 1) reject('DL_SIZE_MISMATCH')
                await throttle(buffer.length, bodySignal); await write(handle, buffer, range.start + count)
                hash.update(buffer); count += buffer.length; inflight.set(range.start, count); notify(task, row, inflight)
              }
              if (count !== range.end - range.start + 1) reject('DL_TRUNCATED')
              await handle.sync(); requestSignal.throwIfAborted()
              row.ranges.push({ ...range, sha256: hash.digest('hex') }); row.done += count; inflight.delete(range.start)
              await save(row); notify(task, row, inflight, true)
            } finally { inflight.delete(range.start) }
          } })
      }
    }
    const count = file.size >= largeFileBytes ? maxConnections : 1
    const results = await Promise.allSettled(Array.from({ length: count }, () => worker().catch(error => { firstError ??= error; group.abort(error); throw error })))
    if (results.some(result => result.status === 'rejected')) throw firstError
  }
  async function full(address, file, row, handle, task) {
    await transport.request(address, file, { signal: task.signal, consume: async (response, bodySignal, throttle) => {
      if (response.status !== 200) { await response.body?.cancel(); reject('DL_HTTP_STATUS') }
      if (/text\/html/i.test(response.headers.get('content-type') ?? '') || file.upstreamSha256 !== null && /application\/json/i.test(response.headers.get('content-type') ?? '') || !['identity', null].includes(response.headers.get('content-encoding'))) { await response.body?.cancel(); reject('DL_CONTENT_INVALID') }
      let count = 0
      for await (const chunk of response.body ?? []) {
        bodySignal.throwIfAborted(); const buffer = Buffer.from(chunk)
        if (count + buffer.length > file.size) reject('DL_SIZE_MISMATCH')
        await throttle(buffer.length, bodySignal); await write(handle, buffer, count); count += buffer.length
        notify(task, { ...row, done: count }, new Map())
      }
      if (count !== file.size) reject('DL_TRUNCATED')
      await handle.truncate(file.size); row.done = count; notify(task, row, new Map(), true)
    } })
  }
  async function attach(file, entryId, job, progress) {
    job.signal?.throwIfAborted(); check()
    let task = active.get(file.sha256)
    if (!task) {
      const controller = new AbortController()
      task = { controller, signal: combine(combined, controller.signal), listeners: new Set(), consumers: 0, intent: null }
      active.set(file.sha256, task)
      task.promise = transfer(file, entryId, task).finally(() => { active.delete(file.sha256) })
    }
    task.consumers++; task.listeners.add(progress)
    try {
      const result = await new Promise((resolve, rejectPromise) => {
        const abort = () => rejectPromise(job.signal.reason)
        job.signal?.addEventListener('abort', abort, { once: true })
        task.promise.then(resolve, rejectPromise).finally(() => job.signal?.removeEventListener('abort', abort))
      })
      const info = installed.files[result.sha256]
      if (info && !info.entries.includes(entryId)) await commitManifest(next => { if (!next.files[result.sha256].entries.includes(entryId)) next.files[result.sha256].entries.push(entryId) })
      return result
    } finally {
      task.listeners.delete(progress); task.consumers--
      if (!task.consumers && active.has(file.sha256)) { task.controller.abort(new DownloadError('DL_CANCELLED')); await task.promise.catch(() => {}) }
    }
  }
  async function ensure({ entryId, fileNames } = {}, job = {}) {
    check()
    const entry = await catalog.get(entryId)
    if (!entry) reject('DL_ENTRY_NOT_FOUND')
    if (typeof catalog.isTrusted !== 'function' || !await catalog.isTrusted(entryId)) reject('DL_CATALOG_UNTRUSTED')
    if (fileNames !== undefined && (!Array.isArray(fileNames) || !fileNames.length || new Set(fileNames).size !== fileNames.length || fileNames.some(name => !entry.files.some(file => file.name === name)))) reject('DL_INVALID_INPUT')
    const selected = entry.files.filter(file => !fileNames || fileNames.includes(file.name)).map(validateCatalogFile)
    return ensureSelected(selected, entryId, job)
  }
  async function ensureSelected(selected, entryId, job) {
    const total = selected.reduce((sum, file) => sum + file.size, 0), progress = new Map(), files = []
    if (!Number.isSafeInteger(total)) reject('DL_INVALID_INPUT')
    // Admit all shards/projectors together before creating the first partial.
    // Per-file reservations below still serialize concurrent jobs' actual writes.
    const missing = selected.filter(file => !installed.files[file.sha256])
    if (missing.length) {
      const needed = Math.ceil(missing.reduce((sum, file) => sum + file.size, 0) * 1.2)
      const disk = await statfs(content), free = Number(disk.bavail) * Number(disk.bsize)
      const reserved = [...reservations.values()].reduce((sum, value) => sum + value, 0)
      if (!Number.isFinite(free) || free < needed + reserved) reject('DL_DISK_SPACE')
      if (await usage() + reserved + needed > quotaBytes) reject('DL_QUOTA')
    }
    for (const file of selected) {
      const update = done => { progress.set(file.sha256, done); job.update?.({ phase: 'download', progress: { done: Math.min(total, [...progress.values()].reduce((sum, value) => sum + value, 0)), total, unit: 'bytes' } }) }
      files.push(await attach(file, entryId, job, update)); update(file.size)
    }
    return { files }
  }
  async function ensureExternal({ files, token } = {}, job = {}) {
    check()
    const selected = validateExternalFiles(files, token)
    const entryId = `market/${sha(JSON.stringify(selected.map(file => ({ name: file.name, sha256: file.sha256, size: file.size }))))}`
    const result = await ensureSelected(selected, entryId, job)
    return { files: result.files.map((file, i) => ({ name: selected[i].name, ...file, upstreamSha256: selected[i].upstreamSha256,
      warnings: selected[i].upstreamSha256 === null ? ['UPSTREAM_SHA256_UNAVAILABLE'] : [] })) }
  }
  async function resolveExternal({ sha256, size } = {}) {
    check(); validateDigest(sha256)
    if (!Number.isSafeInteger(size) || size <= 0 || installed.files[sha256]?.size !== size) return null
    const target = await diskFile(sha256), actual = await hashFile(target)
    if (actual.sha256 !== sha256 || actual.size !== size) reject('DL_HASH_MISMATCH')
    return { path: target, sha256, size }
  }
  async function resolveExternalLayout(input) {
    check()
    if (!Array.isArray(input) || !input.length || input.length > 128) reject('DL_INVALID_INPUT')
    const files = input.map(file => ({ name: filePath(file.name), size: file.size, sha256: validateDigest(file.sha256) }))
    if (new Set(files.map(file => file.name.toLowerCase())).size !== files.length || files.some(file => !Number.isSafeInteger(file.size) || file.size <= 0)) reject('DL_INVALID_INPUT')
    const key = sha(JSON.stringify(files)), total = files.reduce((sum, file) => sum + file.size, 0)
    if (!Number.isSafeInteger(total)) reject('DL_INVALID_INPUT')
    if (layoutTasks.has(key)) return layoutTasks.get(key)
    const task = (async () => {
      const target = path.join(layouts, key), staging = path.join(layouts, `.${key}.part`)
      async function inspect(directory) {
        const found = []
        for (const file of files) {
          const location = await boundary(directory, file.name), actual = await hashFile(location)
          if (actual.sha256 !== file.sha256 || actual.size !== file.size) reject('DL_HASH_MISMATCH')
          found.push({ ...file, path: location })
        }
        return { files: found }
      }
      await plain(layouts, { directory: true })
      if (await fs.lstat(target).catch(error => error.code === 'ENOENT' ? null : Promise.reject(error))) { await plain(target, { directory: true }); return inspect(target) }
      await removeOwned(layouts, staging)
      await reserve({ sha256: key, size: total })
      try {
        await fs.mkdir(staging, { mode: 0o700 }); await plain(staging, { directory: true })
        for (const file of files) {
          combined.throwIfAborted()
          const source = await resolveExternal(file)
          if (!source) reject('DL_NOT_FOUND')
          const destination = await boundary(staging, file.name, { createParents: true })
          await fs.copyFile(source.path, destination, fs.constants.COPYFILE_EXCL | fs.constants.COPYFILE_FICLONE)
          const handle = await fs.open(destination, 'r+'); try { await handle.sync() } finally { await handle.close() }
        }
        await inspect(staging); combined.throwIfAborted()
        await fs.rename(staging, target)
        return inspect(target)
      } finally { reservations.delete(key); await removeOwned(layouts, staging) }
    })()
    layoutTasks.set(key, task)
    try { return await task } finally { layoutTasks.delete(key) }
  }
  async function control(digest, intent) {
    check(); validateDigest(digest)
    const task = active.get(digest)
    if (task) { task.intent = intent; task.controller.abort(new DownloadError('DL_CANCELLED')); await task.promise.catch(() => {}) }
    let row = records.get(digest)
    if (!row) {
      try { row = validateRecord(JSON.parse(await fs.readFile(await boundary(root, `${digest}.json`), 'utf8')), digest) } catch (error) { if (error.code === 'ENOENT') reject('DL_NOT_FOUND'); throw error }
      records.set(digest, row)
    }
    if (row.state === 'verified') reject('DL_ALREADY_VERIFIED')
    row.state = intent; await save(row)
    return publicRecord(row)
  }
  return Object.freeze({
    ensure, ensureExternal,
    resolveExternal, resolveExternalLayout,
    async resolveInstalled({ entryId } = {}) {
      check()
      const entry = await catalog.get(entryId)
      if (!entry || !await catalog.isTrusted(entryId)) return null
      const files = []
      for (const candidate of entry.files.map(validateCatalogFile)) {
        if (!installed.files[candidate.sha256]) return null
        const result = await installedResult(candidate, entryId)
        if (!result) return null
        files.push({ name: candidate.name, ...result })
      }
      return { files }
    },
    async list() {
      check()
      for (const name of await fs.readdir(root)) if (/^[a-f0-9]{64}\.json$/.test(name) && !records.has(name.slice(0, 64))) {
        try { const row = validateRecord(JSON.parse(await fs.readFile(await boundary(root, name), 'utf8')), name.slice(0, 64)); if (row.state === 'running') row.state = 'paused'; records.set(row.sha256, row) } catch { reject('DL_STATE_INVALID') }
      }
      return [...records.values()].map(publicRecord)
    },
    installed() { check(); return Object.entries(installed.files).map(([sha256, row]) => ({ sha256, size: row.size, entryIds: [...row.entries], verifiedAt: row.verifiedAt, state: 'downloaded-verified' })) },
    pause: digest => control(digest, 'paused'), cancel: digest => control(digest, 'cancelled'),
    async resume(digest, job) {
      check(); validateDigest(digest)
      let row = records.get(digest)
      if (!row) {
        const statePath = await boundary(root, `${digest}.json`)
        let raw
        try { raw = await fs.readFile(statePath, 'utf8') } catch (error) { if (error?.code === 'ENOENT') reject('DL_NOT_FOUND'); throw error }
        try { row = validateRecord(JSON.parse(raw), digest) } catch (error) { if (error instanceof SyntaxError) reject('DL_STATE_INVALID'); throw error }
      }
      if (row.external) return ensureExternal({ files: [{ name: row.name, size: row.size, sha256: row.upstreamSha256, urls: row.urls, redirectHosts: row.redirectHosts }] }, job)
      return ensure({ entryId: row.entryId, fileNames: [row.name] }, job)
    },
    retain(digest) { check(); validateDigest(digest); leases.set(digest, (leases.get(digest) ?? 0) + 1); let done = false; return () => { if (!done) { done = true; leases.set(digest, leases.get(digest) - 1) } } },
    async remove(digest, { installed: removeInstalled = false } = {}) {
      check(); validateDigest(digest)
      if (active.has(digest) || leases.get(digest)) reject('DL_BUSY')
      if (removeInstalled && !await canRemoveInstalled(digest)) reject('DL_IN_USE_OR_UNKNOWN')
      if (removeInstalled) { await fs.unlink(await diskFile(digest)).catch(error => { if (error.code !== 'ENOENT') throw error }); await commitManifest(next => { delete next.files[digest] }) }
      for (const name of await fs.readdir(content)) if (name === `.${digest}.part` || new RegExp(`^\\.${digest}\\.\\d+\\.bad$`).test(name)) await fs.unlink(await diskFile(name, false))
      const stateFile = await boundary(root, `${digest}.json`); await fs.unlink(stateFile).catch(error => { if (error.code !== 'ENOENT') throw error }); records.delete(digest)
      return { removed: digest }
    },
    async cleanup({ olderThanMs = 7 * 86400_000 } = {}) {
      check(); if (!Number.isFinite(olderThanMs) || olderThanMs < 0) reject('DL_INVALID_INPUT')
      let removed = 0
      for (const name of await fs.readdir(content)) {
        const match = name.match(/^\.([a-f0-9]{64})(?:\.part|\.\d+\.bad)$/)
        if (!match || active.has(match[1]) || leases.get(match[1])) continue
        const target = await diskFile(name, false), info = await plain(target)
        if (clock() - info.mtimeMs > olderThanMs) { await fs.unlink(target); removed++ }
      }
      return { removed }
    },
    async close() { if (closed) return; closed = true; shutdown.abort(new DownloadError('DL_CLOSED')); await Promise.allSettled([...active.values()].map(row => row.promise)); await Promise.allSettled([...layoutTasks.values()]); await manifestWrites; await unlock() },
  })
}
