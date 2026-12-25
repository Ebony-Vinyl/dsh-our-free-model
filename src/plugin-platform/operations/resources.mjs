import fs from 'node:fs/promises'
import path from 'node:path'
import { createReadStream } from 'node:fs'
import { createHash, randomUUID } from 'node:crypto'
import { deadline, fail, safe } from './errors.mjs'
import { assertDto, sameAccount } from './validation.mjs'

export class ResourceStore {
  constructor({ store, transport, authorize, now = Date.now, maxBytes = 64 * 1024 * 1024, maxStoreBytes = 512 * 1024 * 1024, maxResources = 1000, timeoutMs = 30_000 }) {
    Object.assign(this, { store, transport, authorize, now, maxBytes, maxStoreBytes, maxResources, timeoutMs })
    this.active = new Map(); this.usedBytes = 0; this.count = 0
  }
  async open() {
    for (const name of await fs.readdir(path.join(this.store.directory, 'blobs'))) {
      if (!/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}\.(?:part|blob)$/.test(name)) fail('CORRUPT_STORE')
      const [id, suffix] = [name.slice(0, name.lastIndexOf('.')), name.slice(name.lastIndexOf('.'))], file = this.store.file('blobs', id, suffix), info = await fs.lstat(file)
      if (!info.isFile() || info.isSymbolicLink()) fail('UNSAFE_STORE')
      if (suffix === '.part') await fs.unlink(file)
      else this.usedBytes += info.size
    }
    this.count = (await this.store.ids('resources')).length
    if (this.usedBytes > this.maxStoreBytes || this.count > this.maxResources) fail('RESOURCE_QUOTA_EXCEEDED')
  }
  async import(job, { plan, options, mimeType, expiresAt = job.expiresAt, expectedSha256, byteLength }, signal) {
    if (!this.transport || typeof this.transport.request !== 'function') fail('RESOURCE_TRANSPORT_NOT_READY')
    if (!/^[A-Za-z0-9.+-]+\/[A-Za-z0-9.+-]+$/.test(mimeType)) fail('INVALID_MIME_TYPE')
    if (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt <= this.now())) fail('RESOURCE_EXPIRED')
    if (job.expiresAt !== null && (expiresAt === null || expiresAt > job.expiresAt)) expiresAt = job.expiresAt
    if (expectedSha256 !== undefined && !/^[a-f0-9]{64}$/.test(expectedSha256)) fail('INVALID_DIGEST')
    if (byteLength !== undefined && (!Number.isSafeInteger(byteLength) || byteLength < 0 || byteLength > this.maxBytes)) fail('RESOURCE_TOO_LARGE')
    if (this.count >= this.maxResources || (byteLength !== undefined && this.usedBytes + byteLength > this.maxStoreBytes)) fail('RESOURCE_QUOTA_EXCEEDED')
    const id = randomUUID(), temporary = this.store.file('blobs', id, '.part'), target = this.store.file('blobs', id, '.blob')
    let response, handle, size = 0, reserved = 0, committed = false
    this.count++
    try {
      response = await this.transport.request(plan, { ...options, packageId: job.accountRef.packageId, accountRef: job.accountRef, signal, maxResponseBytes: this.maxBytes })
      const actualMime = String(response.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase()
      if (actualMime !== mimeType.toLowerCase()) fail('RESOURCE_MIME_MISMATCH')
      const reportedLength = response.headers['content-length']
      if (reportedLength !== undefined && (!/^\d+$/.test(reportedLength) || Number(reportedLength) > this.maxBytes)) fail('RESOURCE_TOO_LARGE')
      handle = await fs.open(temporary, 'wx', 0o600)
      const hash = createHash('sha256')
      for await (const chunk of response.body) {
        if (signal.aborted) throw safe(null, signal)
        size += chunk.byteLength; if (size > this.maxBytes) fail('RESOURCE_TOO_LARGE')
        if (this.usedBytes + chunk.byteLength > this.maxStoreBytes) fail('RESOURCE_QUOTA_EXCEEDED')
        this.usedBytes += chunk.byteLength; reserved += chunk.byteLength
        hash.update(chunk)
        let offset = 0
        while (offset < chunk.byteLength) { const written = await handle.write(chunk, offset, chunk.byteLength - offset); offset += written.bytesWritten; if (!written.bytesWritten) fail('RESOURCE_WRITE_FAILED') }
      }
      await response.completion
      const sha256 = hash.digest('hex')
      if ((byteLength !== undefined && size !== byteLength) || (expectedSha256 !== undefined && sha256 !== expectedSha256)) fail('RESOURCE_INTEGRITY_MISMATCH')
      await handle.sync(); await handle.close(); handle = null
      await fs.rename(temporary, target)
      const resource = assertDto('ResourceRef', { id, accountRef: job.accountRef, mimeType, byteLength: size, sha256, expiresAt,
        source: { packageId: job.accountRef.packageId, providerId: job.accountRef.providerId, operationId: job.jobId }, download: { kind: 'host', resourceId: id } })
      await this.store.write('resources', id, { schemaVersion: 1, resource })
      committed = true; return resource
    } catch (error) { throw safe(error, signal) }
    finally {
      await handle?.close(); await response?.cancel(); await fs.unlink(temporary).catch(() => {})
      if (!committed) { this.usedBytes -= reserved; this.count--; await fs.unlink(target).catch(() => {}) }
    }
  }
  async metadata(id, { scope, allowExpired = false, action = 'resource.read' } = {}) {
    let record; try { record = await this.store.read('resources', id) } catch (error) { if (error.code === 'ENOENT') fail('RESOURCE_NOT_FOUND'); throw error }
    if (record.schemaVersion !== 1) fail('RESOURCE_VERSION_NOT_READY')
    const resource = assertDto('ResourceRef', record.resource)
    if (resource.id !== id || resource.download.kind !== 'host' || resource.download.resourceId !== id || !sameAccount(resource.accountRef, { ...resource.accountRef, packageId: resource.source.packageId, providerId: resource.source.providerId })) fail('CORRUPT_STORE')
    await this.authorize(resource, scope, action, allowExpired)
    if (!allowExpired && resource.expiresAt !== null && resource.expiresAt <= this.now()) fail('RESOURCE_EXPIRED')
    return structuredClone(resource)
  }
  async list({ scope } = {}) {
    const resources = []
    for (const id of await this.store.ids('resources')) {
      try { resources.push(await this.metadata(id, { scope })) } catch (error) {
        if (!['RESOURCE_EXPIRED', 'FORBIDDEN', 'OPERATION_NOT_FOUND', 'OPERATION_EXPIRED', 'ADAPTER_NOT_READY', 'ADAPTER_VERSION_MISMATCH'].includes(error.code)) throw error
      }
    }
    return resources
  }
  async read(id, options = {}) {
    const resource = await this.metadata(id, options), file = this.store.file('blobs', id, '.blob'), info = await fs.lstat(file)
    if (!info.isFile() || info.isSymbolicLink() || info.size !== resource.byteLength) fail('RESOURCE_CORRUPTED')
    const scope = deadline(options.signal, options.timeoutMs ?? this.timeoutMs), store = this
    const stream = createReadStream(file, { highWaterMark: 64 * 1024 })
    const abort = () => stream.destroy(safe(null, scope.signal)); scope.signal.addEventListener('abort', abort, { once: true }); stream.on('error', () => {})
    if (scope.signal.aborted) abort()
    const iterator = (async function* () {
      let size = 0; const hash = createHash('sha256')
      try {
        for await (const chunk of stream) {
          if (scope.signal.aborted) throw safe(null, scope.signal)
          await store.authorize(resource, options.scope)
          if (resource.expiresAt !== null && resource.expiresAt <= store.now()) fail('RESOURCE_EXPIRED')
          hash.update(chunk); size += chunk.byteLength; yield chunk
        }
        if (size !== resource.byteLength || hash.digest('hex') !== resource.sha256) fail('RESOURCE_CORRUPTED')
      } finally { scope.close(); scope.signal.removeEventListener('abort', abort); stream.destroy(); store.active.delete(cancel) }
    })()
    const cancel = async () => { scope.controller.abort(); scope.close(); scope.signal.removeEventListener('abort', abort); stream.destroy(); store.active.delete(cancel); try { await iterator.return() } catch {} }
    this.active.set(cancel, id)
    return { resource, body: { [Symbol.asyncIterator]() { return this }, next: (...args) => iterator.next(...args), return: async () => { await cancel(); return { done: true } } }, cancel }
  }
  async remove(id, { scope } = {}) {
    const resource = await this.metadata(id, { scope, allowExpired: true, action: 'resource.remove' })
    for (const [cancel, activeId] of this.active) if (activeId === id) await cancel()
    const file = this.store.file('blobs', id, '.blob'), info = await fs.lstat(file)
    if (!info.isFile() || info.isSymbolicLink()) fail('UNSAFE_STORE')
    await fs.unlink(this.store.file('resources', id)); await fs.unlink(file)
    this.usedBytes -= info.size; this.count--
    return resource
  }
  async close() { await Promise.allSettled([...this.active.keys()].map(cancel => cancel())) }
  stats() { return { bytes: this.usedBytes, resources: this.count, activeReads: this.active.size } }
}
