import * as fs from 'node:fs/promises'
import path from 'node:path'
import { randomBytes, randomUUID } from 'node:crypto'
import { hashFile, writeAtomic, removeOwned } from '../../../../src/plugin-platform/helpers/filesystem.mjs'
import { MEDIA_DESCRIPTORS, releaseFor } from './descriptors.mjs'
import { mediaArgv, mediaEnvironment } from './launch.mjs'
import { mediaHostPorts, requirePorts } from '../../media/host-ports.mjs'
import { createMediaProxy } from '../../media/proxy.mjs'
import { requestJson } from '../../media/transport.mjs'
import { projectMediaInventory } from '../../media/inventory.mjs'
import { boundary, plain, privateRoot, ownedDirectory, diskPreflight, contained } from '../../media/storage.mjs'
import { aborted, mediaFail, safeReason, pause } from '../../media/errors.mjs'

async function treeManifest(root, maxFiles = 30000, maxBytes = 12 * 1024 ** 3) {
  const files = []; let bytes = 0
  async function visit(relative = '') {
    const directory = relative ? path.join(root, ...relative.split('/')) : root
    await plain(directory, { directory: true })
    for (const name of await fs.readdir(directory)) {
      if (!/^[^\\/:\u0000-\u001f]+$/.test(name) || /[. ]$/.test(name)) mediaFail('STORAGE_UNSAFE')
      const item = relative ? `${relative}/${name}` : name, target = contained(root, path.join(root, ...item.split('/')))
      const stat = await fs.lstat(target)
      if (stat.isSymbolicLink()) mediaFail('STORAGE_UNSAFE')
      if (stat.isDirectory()) await visit(item)
      else {
        await plain(target)
        if (files.length >= maxFiles || (bytes += stat.size) > maxBytes) mediaFail('STORAGE_UNSAFE')
        files.push({ name: item, ...await hashFile(target) })
      }
    }
  }
  await visit()
  return files.sort((a, b) => a.name.localeCompare(b.name))
}
export function createMediaEngine(ctx, id, options = {}) {
  const descriptor = MEDIA_DESCRIPTORS.find(value => value.id === id)
  if (!descriptor) mediaFail('INVALID_INPUT')
  const ports = mediaHostPorts(ctx, options.ports), logs = []
  const resolveRelease = options.resolveRelease ?? releaseFor
  let root, active, handle, proxy, inFlight, closing, busy = false, closed = false, exitObserved = false
  let state = 'not-installed', errorCode
  const lifecycle = new AbortController()
  const signalFor = signal => AbortSignal.any([lifecycle.signal, ...(ctx.signal ? [ctx.signal] : []), ...(signal ? [signal] : [])])
  const log = code => { logs.push({ at: new Date((ctx.clock ?? Date.now)()).toISOString(), code }); if (logs.length > 100) logs.shift() }
  async function initialize() {
    root ??= await ownedDirectory(await privateRoot(ctx.dataDir, options.protectDirectory), `engines/${id}`)
    if (!active) {
      const file = await boundary(root, 'active.json')
      const stat = await plain(file, { missing: true })
      if (stat) {
        if (stat.size > 8 * 1024 * 1024) mediaFail('INTEGRITY_FAILED')
        const saved = JSON.parse(await fs.readFile(file, 'utf8'))
        const entry = resolveRelease(saved.entryId, options.platform)
        if (saved.version !== entry.version || !/^[a-f0-9-]{36}$/.test(saved.installId) || !Array.isArray(saved.files) || saved.files.length > 30000) mediaFail('INTEGRITY_FAILED')
        active = { ...saved, entry }
        state = 'ready'
      }
    }
    return root
  }
  async function mutate(operation) {
    if (closed) mediaFail('CLOSED')
    if (busy) mediaFail('QUEUE_FULL')
    busy = true
    const execution = (async () => {
      try { return await operation() }
      catch (error) {
        errorCode = safeReason(error); log(errorCode)
        state = handle || ['INTEGRITY_FAILED', 'STORAGE_UNSAFE', 'ENGINE_CRASHED', 'CANCEL_UNCONFIRMED'].includes(errorCode) ? 'error' : active ? 'ready' : 'not-installed'
        throw error
      }
      finally { busy = false }
    })()
    inFlight = execution
    try { return await execution } finally { if (inFlight === execution) inFlight = null }
  }
  async function verifyFiles() {
    await initialize()
    if (!active) mediaFail('ENGINE_NOT_READY')
    const versionRoot = await ownedDirectory(root, `versions/${active.installId}`)
    for (const record of active.files) {
      const file = await boundary(versionRoot, record.name), actual = await hashFile(file)
      if (actual.sha256 !== record.sha256 || actual.size !== record.size) mediaFail('INTEGRITY_FAILED')
    }
    const executable = await boundary(versionRoot, active.entry.executable)
    await plain(executable)
    if (active.entry.main) await plain(await boundary(versionRoot, active.entry.main))
    return versionRoot
  }
  async function capture(signal) {
    if (!proxy || !handle || exitObserved) mediaFail('ENGINE_NOT_READY')
    return proxy.withConnection(async connection => {
      if (id === 'comfyui') {
        const objectInfo = await requestJson(connection, '/object_info', { signal, limit: 24 * 1024 * 1024 })
        const health = await requestJson(connection, '/system_stats', { signal })
        if (!objectInfo.SaveImage || !objectInfo.KSampler || !health.system) mediaFail('ENGINE_INCOMPATIBLE')
        return { objectInfo, health }
      }
      const capabilities = await requestJson(connection, '/sdcpp/v1/capabilities', { signal })
      const settings = await requestJson(connection, '/sdapi/v1/options', { signal })
      const models = await requestJson(connection, '/sdapi/v1/sd-models', { signal })
      if (!capabilities || !Array.isArray(models)) mediaFail('ENGINE_INCOMPATIBLE')
      return { capabilities, options: settings, models }
    })
  }
  async function stopOwned() {
    await proxy?.close(); proxy = null
    if (handle) {
      state = 'stopping'
      await handle.stop() // host contract: confirmed whole owned tree termination
      handle = null
    }
    state = active ? 'ready' : 'not-installed'
    if (root) await fs.unlink(await boundary(root, 'session-key')).catch(error => { if (error.code !== 'ENOENT') throw error })
  }
  return {
    describe: () => structuredClone(descriptor),
    status: async () => {
      if (!busy && !closed) await initialize()
      return { state, ...(active ? { version: active.version, backend: active.entry.backend } : {}), ...(errorCode ? { errorCode } : {}) }
    },
    install: (plan, job) => mutate(async () => {
      requirePorts(ports, ['ensure', 'extractArchive'])
      if (handle) mediaFail('QUEUE_FULL')
      const entry = resolveRelease(plan.entryId, options.platform)
      if (entry.engineId !== id) mediaFail('INVALID_INPUT')
      // Keep the Pro portable admission guard until that vendor layout is
      // reviewed and verified; host archive support alone does not clear it.
      if (entry.format === '7z') mediaFail('UNSUPPORTED_7Z')
      await initialize(); state = 'installing'
      const signal = signalFor(job.signal)
      aborted(signal); job.update({ phase: 'preflight' })
      await diskPreflight(root, entry.files.reduce((sum, file) => sum + file.size, 0) + entry.maxExtractedBytes)
      const downloaded = await ports.ensure({ entryId: entry.id, fileNames: entry.files.map(file => file.name) }, { ...job, signal })
      if (!Array.isArray(downloaded?.files) || downloaded.files.length !== entry.files.length) mediaFail('INTEGRITY_FAILED')
      const installId = randomUUID(), stagingParent = await ownedDirectory(root, 'staging'), staging = contained(stagingParent, path.join(stagingParent, installId))
      let promoted = false
      try {
        for (const expected of entry.files) {
          aborted(signal)
          const item = downloaded.files.find(file => file.sha256 === expected.sha256 && file.size === expected.size)
          if (!item) mediaFail('INTEGRITY_FAILED')
          const relative = path.relative(ctx.dataDir, item.path).split(path.sep).join('/')
          const safePath = await boundary(ctx.dataDir, relative)
          const actual = await hashFile(safePath)
          if (actual.sha256 !== expected.sha256 || actual.size !== expected.size) mediaFail('INTEGRITY_FAILED')
          job.update({ phase: 'load' })
          await ports.extractArchive(safePath, staging, { maxFiles: 10000, maxBytes: entry.maxExtractedBytes, maxRatio: 500, signal })
        }
        aborted(signal)
        const files = await treeManifest(staging, 10000, entry.maxExtractedBytes)
        if (!files.some(file => file.name === entry.executable) || entry.main && !files.some(file => file.name === entry.main)) mediaFail('ENGINE_INCOMPATIBLE')
        const versions = await ownedDirectory(root, 'versions'), destination = contained(versions, path.join(versions, installId))
        await fs.rename(staging, destination); promoted = true
        const saved = { entryId: entry.id, version: entry.version, installId, archiveSha256: entry.files.map(file => file.sha256), files }
        aborted(signal)
        await writeAtomic(root, 'active.json', saved)
        active = { ...saved, entry }; state = 'ready'; errorCode = undefined
        return { engineId: id, version: entry.version, state: 'ready', experimental: true }
      } finally { if (!promoted) await removeOwned(root, staging).catch(() => {}) }
    }),
    verify: job => mutate(async () => {
      await verifyFiles(); aborted(signalFor(job.signal))
      const sample = proxy ? await capture(signalFor(job.signal)) : null
      const record = { version: active.version, archiveSha256: active.archiveSha256, fileSha256: active.files, captured: sample, inference: 'NOT_RUN' }
      await writeAtomic(root, 'verification.json', record)
      return { engineId: id, version: active.version, integrity: 'sha256', healthCaptured: sample !== null, experimental: true, inference: 'NOT_RUN' }
    }),
    start: (_request, job) => mutate(async () => {
      requirePorts(ports, ['spawn', 'reservePort', 'fetch'])
      if (handle) mediaFail('QUEUE_FULL')
      const versionRoot = await verifyFiles(), signal = signalFor(job.signal)
      aborted(signal); state = 'starting'
      const data = await ownedDirectory(root, 'data')
      for (const name of ['models', 'input', 'output', 'temp', 'user', 'cache']) await ownedDirectory(data, name)
      const keyFile = await boundary(root, 'session-key'), engineToken = randomBytes(32).toString('hex')
      await fs.unlink(keyFile).catch(error => { if (error.code !== 'ENOENT') throw error })
      await fs.writeFile(keyFile, engineToken, { flag: 'wx', mode: 0o600 })
      let reservation
      try {
        reservation = await ports.reservePort({ host: '127.0.0.1' })
        const argv = mediaArgv(active.entry, versionRoot, data, reservation.port, keyFile)
        await reservation.release()
        exitObserved = false
        handle = await ports.spawn(argv, { cwd: data, env: mediaEnvironment(data), signal,
          onStdout: () => {}, onStderr: () => {}, onExit: () => { exitObserved = true; state = 'error'; errorCode = 'ENGINE_CRASHED'; log(errorCode) } })
        if (!Number.isSafeInteger(handle?.pid) || handle.pid < 1 || typeof handle.stop !== 'function') mediaFail('ENGINE_INCOMPATIBLE')
        aborted(signal)
        proxy = await createMediaProxy({ engine: id, target: `http://127.0.0.1:${reservation.port}`, fetch: ports.fetch,
          headers: id === 'sdcpp' ? { authorization: `Bearer ${engineToken}` } : {} })
        const readiness = AbortSignal.any([signal, AbortSignal.timeout(options.startTimeoutMs ?? 120000)])
        let sample
        while (!readiness.aborted) {
          if (exitObserved) mediaFail('ENGINE_CRASHED')
          try { sample = await capture(readiness); break } catch (error) {
            if (error.reason === 'ENGINE_INCOMPATIBLE' || error.reason === 'UPSTREAM_AUTH') throw error
            await pause(250, signal)
          }
        }
        if (!sample) mediaFail('TIMEOUT')
        aborted(signal)
        await writeAtomic(root, 'health.json', { version: active.version, archiveSha256: active.archiveSha256, captured: sample, inference: 'NOT_RUN' })
        state = 'running'; errorCode = undefined
        return { engineId: id, state: 'running', experimental: true }
      } catch (error) { await stopOwned(); throw error }
      finally { await reservation?.release() }
    }),
    stop: () => mutate(stopOwned),
    async health() { try { await capture(signalFor()); return { ready: true, experimental: true } } catch { return { ready: false, experimental: true } } },
    async models(signal) {
      if (closed || !proxy || !handle || exitObserved) return []
      return proxy.withConnection(async connection => {
        const value = await requestJson(connection, id === 'sdcpp' ? '/sdcpp/v1/model-files' : '/object_info',
          { signal: signalFor(signal), limit: id === 'sdcpp' ? 2 * 1024 * 1024 : 24 * 1024 * 1024 })
        return projectMediaInventory(id, value)
      })
    },
    async verifyExecutable(record) {
      await initialize()
      if (!active) return false
      const versionRoot = await ownedDirectory(root, `versions/${active.installId}`)
      const expected = active.files.find(file => file.name === active.entry.executable)
      return Boolean(expected && record.path === await boundary(versionRoot, active.entry.executable) && record.sha256 === expected.sha256 && record.size === expected.size)
    },
    withConnection(fn) { if (!proxy || !handle || exitObserved) mediaFail('ENGINE_NOT_READY'); return proxy.withConnection(fn) },
    logTail: () => ({ logs: structuredClone(logs) }),
    close() {
      closing ??= (async () => { closed = true; lifecycle.abort(); await inFlight?.catch(() => {}); await stopOwned() })()
      return closing
    },
  }
}
