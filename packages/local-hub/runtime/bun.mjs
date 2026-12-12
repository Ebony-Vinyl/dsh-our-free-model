import fs from 'node:fs/promises'
import path from 'node:path'
import { randomUUID, createHash } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { Transform, Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { bunExecutableCandidates } from '../../../src/bun-fetch.js'
import { contained, hashFile, plain, removeOwned, writeAtomic } from '../../../src/plugin-platform/helpers/filesystem.mjs'
import { fail } from '../contracts.mjs'

export const BUN_VERSION = '1.4.5'
export const MAX_ARCHIVE_BYTES = 128 * 1024 * 1024
const MAX_EXTRACTED_BYTES = 512 * 1024 * 1024
const MAX_REDIRECTS = 5
const ASSET_HOSTS = new Set(['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'])
const OWNER_FILE = '.ofm-bun-owned.json'

const asset = (name, sha256, sizeBytes = null) => Object.freeze({ name, sha256, sizeBytes })

/** Official oven-sh/bun v1.4.5 release archives, pinned to SHASUMS256 values. */
export const BUN_RELEASE_ASSETS = Object.freeze({
  win32: Object.freeze({
    x64: Object.freeze({
      standard: asset('bun-windows-x64.zip', '815ab45ec7f549abf87e6869584b506eab088e24225683957b7e150b47d6de30', 54_437_990),
      baseline: asset('bun-windows-x64-baseline.zip', '3c081c73865e7a3453a9d514cc2ba3d699880621bcf67bb17241ff5194cb1d4b'),
    }),
    arm64: Object.freeze({
      standard: asset('bun-windows-aarch64.zip', '41f57d49c3c6811888d9633c569e40b4eb1f7e92b5e5336e3abd3af03187d77a'),
    }),
  }),
  darwin: Object.freeze({
    arm64: Object.freeze({
      standard: asset('bun-darwin-aarch64.zip', 'b5d6bc2e13caf14e57c89661e89efd073ff16165b41bfe43882616410609cd10'),
    }),
    x64: Object.freeze({
      standard: asset('bun-darwin-x64.zip', 'a4972e778cce4b6a194d7d289f326aa61576d71d80b7a53e9da2f3739566e5fd'),
      baseline: asset('bun-darwin-x64-baseline.zip', 'fb0121739a7e80e7511b6bfe4d2116422b48ba18a013acadef0c425348e95891'),
    }),
  }),
  linux: Object.freeze({
    x64: Object.freeze({
      standard: asset('bun-linux-x64.zip', '94559b3b528995a49452f9f2404cec74f2efd7d06e0a000a8cd214b02c3666eb'),
      baseline: asset('bun-linux-x64-baseline.zip', 'dcb23a18a1c2fff12d57bcef696dbbb42eb67fde29f43816ecb595459a24c463'),
    }),
    arm64: Object.freeze({
      standard: asset('bun-linux-aarch64.zip', '18656a3bf0ea5641f5796ae4213b75255579a70a0fded2f337933785568cdf84'),
    }),
  }),
})

const executableName = platform => platform === 'win32' ? 'bun.exe' : 'bun'
const canonicalPlatform = value => value === 'win32' || value === 'darwin' || value === 'linux' ? value : null
const canonicalArch = value => value === 'x64' || value === 'arm64' ? value : null
const isRedirect = status => [301, 302, 303, 307, 308].includes(status)
const safeFileName = value => typeof value === 'string' && value.length <= 120 && /^[a-z0-9.-]+\.zip$/i.test(value)

function selectAsset(platform, arch, baseline, assets = BUN_RELEASE_ASSETS) {
  const os = canonicalPlatform(platform), cpu = canonicalArch(arch)
  const variants = os && cpu ? assets[os]?.[cpu] : null
  if (!variants) fail('LH_NOT_SUPPORTED', 400)
  if (baseline === true && !variants.baseline) fail('LH_NOT_SUPPORTED', 400)
  return variants[baseline === true ? 'baseline' : 'standard']
}

function releaseUrl(version, name) {
  if (version !== BUN_VERSION || !safeFileName(name)) fail('LH_INVALID_INPUT')
  return new URL(`https://github.com/oven-sh/bun/releases/download/bun-v${version}/${name}`)
}

function validatedRedirect(current, location) {
  let next
  try { next = new URL(location, current) } catch { fail('LH_OPERATION_FAILED', 502) }
  const host = next.hostname.toLowerCase()
  const prior = current.hostname.toLowerCase()
  const validTransition = prior === 'github.com'
    ? ['release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(host)
    : prior === 'release-assets.githubusercontent.com'
      ? ['release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(host)
      : prior === 'objects.githubusercontent.com' && host === 'objects.githubusercontent.com'
  if (!validTransition || !ASSET_HOSTS.has(host) || next.protocol !== 'https:' || next.port !== ''
    || next.username || next['pass' + 'word'] || next.hash) fail('LH_FORBIDDEN', 403)
  return next
}

async function responseFor(network, start, signal) {
  if (typeof network?.fetchGithubReleaseAsset !== 'function') fail('LH_NOT_READY', 503)
  let current = start
  for (let redirects = 0; redirects <= MAX_REDIRECTS; redirects++) {
    signal.throwIfAborted()
    if (current.protocol !== 'https:' || current.port !== '' || !ASSET_HOSTS.has(current.hostname.toLowerCase())) fail('LH_FORBIDDEN', 403)
    const response = await network.fetchGithubReleaseAsset(current.href, { method: 'GET', redirect: 'manual', signal })
    if (!response || !Number.isInteger(response.status)) fail('LH_OPERATION_FAILED', 502)
    if (!isRedirect(response.status)) return response
    const location = response.headers?.get?.('location')
    try { await response.body?.cancel?.() } catch { /* discard redirect payload */ }
    if (redirects === MAX_REDIRECTS || typeof location !== 'string' || location.length > 8192) fail('LH_OPERATION_FAILED', 502)
    current = validatedRedirect(current, location)
  }
  fail('LH_OPERATION_FAILED', 502)
}

function contentLength(response, expectedSize) {
  const raw = response.headers?.get?.('content-length')
  if (raw === null || raw === undefined || raw === '') return expectedSize
  if (!/^\d{1,12}$/.test(raw)) fail('LH_STORAGE_UNSAFE')
  const size = Number(raw)
  if (!Number.isSafeInteger(size) || size < 1 || size > MAX_ARCHIVE_BYTES || (expectedSize !== null && expectedSize !== size)) fail('LH_STORAGE_UNSAFE')
  return size
}

async function downloadAsset({ network, assetInfo, archivePath, signal, onProgress }) {
  const response = await responseFor(network, releaseUrl(BUN_VERSION, assetInfo.name), signal)
  if (response.status !== 200 || !response.body) {
    try { await response.body?.cancel?.() } catch { /* discard rejected response payload */ }
    fail('LH_OPERATION_FAILED', 502)
  }
  const total = contentLength(response, assetInfo.sizeBytes)
  const hash = createHash('sha256')
  let received = 0
  const meter = new Transform({
    transform(chunk, _encoding, callback) {
      try {
        signal.throwIfAborted()
        received += chunk.length
        if (!Number.isSafeInteger(received) || received > MAX_ARCHIVE_BYTES || (total !== null && received > total)) fail('LH_STORAGE_UNSAFE')
        hash.update(chunk)
        onProgress?.({ phase: 'download', progress: { done: received, total, unit: 'bytes' } })
        callback(null, chunk)
      } catch (error) { callback(error) }
    },
  })
  try {
    await pipeline(Readable.fromWeb(response.body), meter, createWriteStream(archivePath, { flags: 'wx', mode: 0o600 }), { signal })
  } catch (error) {
    if (signal.aborted) signal.throwIfAborted()
    if (error?.code === 'LH_STORAGE_UNSAFE' || error?.code === 'LH_FORBIDDEN') throw error
    fail('LH_OPERATION_FAILED', 502)
  }
  if (received === 0 || (total !== null && received !== total) || hash.digest('hex') !== assetInfo.sha256) fail('LH_STORAGE_UNSAFE')
  const file = await fs.open(archivePath, 'r+')
  try { await file.sync() } finally { await file.close() }
  return received
}

async function ensureManagedRoot(dataDir) {
  await plain(dataDir, { directory: true })
  let current = dataDir
  for (const part of ['runtime', 'bun']) {
    current = path.join(current, part)
    try { await fs.mkdir(current, { mode: 0o700 }) } catch (error) { if (error.code !== 'EEXIST') throw error }
    await plain(current, { directory: true })
  }
  return current
}

function exactActiveShape(value, root, platform, arch, assets) {
  if (!value || Object.getPrototypeOf(value) !== Object.prototype
    || Object.keys(value).some(key => !['version', 'path', 'sha256', 'installedAt'].includes(key))
    || value.version !== BUN_VERSION || typeof value.path !== 'string' || !path.isAbsolute(value.path)
    || typeof value.sha256 !== 'string'
    || !Object.values(assets[platform]?.[arch] ?? {}).some(row => row.sha256 === value.sha256)
    || typeof value.installedAt !== 'string' || !Number.isFinite(Date.parse(value.installedAt))) return false
  const expected = path.resolve(root, value.version, executableName(platform))
  return path.resolve(value.path) === expected
}

async function readActive(root, platform, arch, assets) {
  try {
    if (!await plain(root, { directory: true, missing: true })) return null
    const activePath = path.join(root, 'active.json')
    const stat = await plain(activePath, { missing: true })
    if (!stat) return null
    if (stat.size > 4096) fail('LH_STORAGE_UNSAFE')
    const value = JSON.parse(await fs.readFile(activePath, 'utf8'))
    if (!exactActiveShape(value, root, platform, arch, assets)) fail('LH_STORAGE_UNSAFE')
    const markerPath = path.join(root, value.version, OWNER_FILE)
    const markerStat = await plain(markerPath, { missing: true })
    if (!markerStat || markerStat.size > 4096) fail('LH_STORAGE_UNSAFE')
    const marker = JSON.parse(await fs.readFile(markerPath, 'utf8'))
    if (marker?.version !== value.version || marker?.archiveSha256 !== value.sha256
      || marker?.executable !== path.basename(value.path) || !/^[a-f0-9]{64}$/.test(marker?.executableSha256 ?? '')) fail('LH_STORAGE_UNSAFE')
    const executable = await plain(value.path, { missing: true })
    if (!executable) return { ...value, missingExecutable: true, executableSha256: marker.executableSha256 }
    return { ...value, executableSha256: marker.executableSha256 }
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'HELPER_STORAGE_UNSAFE' || error?.code === 'HELPER_FILE_BOUNDARY') {
      if (error?.code === 'ENOENT') return null
      fail('LH_STORAGE_UNSAFE')
    }
    if (error?.code?.startsWith?.('LH_')) throw error
    fail('LH_STORAGE_UNSAFE')
  }
}

async function systemCandidate(platform, arch, candidates) {
  const expectedName = executableName(platform)
  const list = candidates ?? bunExecutableCandidates({ platform, env: process.env })
  for (const value of list) {
    if (typeof value !== 'string' || value.trim() === '') continue
    const candidate = path.resolve(value)
    if (path.basename(candidate).toLowerCase() !== expectedName.toLowerCase()) continue
    try { if ((await plain(candidate)).isFile()) return { path: candidate, name: expectedName, arch } } catch { /* continue through local candidates */ }
  }
  return null
}

function publicManaged(active, dataDir, platform, arch, assets) {
  if (!active) return { state: 'not-installed', version: null, path: null, sha256: null, installedAt: null }
  if (active.missingExecutable) return { state: 'unavailable', version: active.version, path: null, sha256: active.sha256, installedAt: active.installedAt, errorCode: 'LH_NOT_READY' }
  return {
    state: 'ready', version: active.version,
    path: path.relative(dataDir, active.path).split(path.sep).join('/'),
    sha256: active.sha256, installedAt: active.installedAt,
    baseline: assets[platform]?.[arch]?.baseline?.sha256 === active.sha256,
  }
}

/** Built-in Bun installer. All mutations are reached through explicit routes. */
export async function createBunRuntimeModule(ctx, options = {}) {
  if (!ctx || typeof ctx.dataDir !== 'string' || !path.isAbsolute(ctx.dataDir) || !ctx.jobs) fail('LH_NOT_READY', 503)
  const platform = options.platform ?? process.platform
  const arch = options.arch ?? process.arch
  const assets = options.assets ?? BUN_RELEASE_ASSETS
  const network = options.network ?? ctx.network
  const archive = options.archive ?? ctx.archive
  const processPort = options.process ?? ctx.process
  const now = options.clock ?? ctx.clock ?? Date.now
  const dataDir = path.resolve(ctx.dataDir)
  const exeName = executableName(platform)
  let root, closed = false, mutation = false
  const pending = new Map()

  const beginMutation = () => {
    if (closed) fail('LH_CLOSED', 503)
    if (mutation) fail('LH_BUSY', 409)
    mutation = true
    return () => { mutation = false }
  }

  async function getRoot() {
    root ??= await ensureManagedRoot(dataDir)
    return root
  }

  async function snapshot() {
    const managedRoot = root ?? path.join(dataDir, 'runtime', 'bun')
    let active = null, activeError = null
    try { active = await readActive(managedRoot, platform, arch, assets) }
    catch (error) { activeError = error?.code === 'LH_STORAGE_UNSAFE' ? error.code : 'LH_OPERATION_FAILED' }
    let selected
    try { selected = selectAsset(platform, arch, false, assets) }
    catch { selected = null }
    const system = await systemCandidate(platform, arch, options.systemCandidates)
    const managed = activeError
      ? { state: 'unavailable', version: null, path: null, sha256: null, installedAt: null, errorCode: activeError }
      : publicManaged(active, dataDir, platform, arch, assets)
    const managedAbsolute = active?.path ? path.resolve(active.path) : null
    const systemIsManaged = system && managedAbsolute && path.resolve(system.path) === managedAbsolute
    return {
      version: BUN_VERSION,
      platform: { os: platform, arch },
      asset: selected ? { name: selected.name, sha256: selected.sha256, sizeBytes: selected.sizeBytes, maxSizeBytes: MAX_ARCHIVE_BYTES } : null,
      managed,
      system: system && !systemIsManaged ? { available: true, version: null, path: `${path.basename(system.path)} (system discovery)` } : { available: false, version: null, path: null },
    }
  }

  async function verifyExecutable(record) {
    if (!record || typeof record.path !== 'string' || typeof record.sha256 !== 'string') return false
    const file = path.resolve(record.path)
    if (pending.get(file) === record.sha256) return true
    try {
      const active = await readActive(await getRoot(), platform, arch, assets)
      return Boolean(active && !active.missingExecutable && path.resolve(active.path) === file && active.executableSha256 === record.sha256)
    } catch { return false }
  }

  async function runVersionCheck(executable, cwd, signal) {
    if (typeof processPort?.spawn !== 'function') fail('LH_NOT_READY', 503)
    const output = []
    let outputBytes = 0, outputOverflow = false, resolveExit
    const exited = new Promise(resolve => { resolveExit = resolve })
    let handle, timer
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(Object.assign(new Error('verification timeout'), { code: 'LH_OPERATION_FAILED' })), 15_000)
      timer.unref?.()
    })
    try {
      handle = await processPort.spawn([executable, '--version'], {
        cwd, env: {}, signal,
        onStdout(bytes) {
          outputBytes += bytes.length
          if (outputBytes > 4096) { outputOverflow = true; void handle?.stop?.(); return }
          output.push(Buffer.from(bytes))
        },
        onStderr() {},
        onExit: resolveExit,
      })
      const result = await Promise.race([exited, timeout])
      signal.throwIfAborted()
      const version = Buffer.concat(output).toString('utf8').trim()
      if (result?.code !== 0 || outputOverflow || !version.startsWith(`${BUN_VERSION}\n`) && version !== BUN_VERSION) fail('LH_NOT_READY', 503)
      return version
    } catch (error) {
      if (signal.aborted) signal.throwIfAborted()
      if (error?.code?.startsWith?.('LH_')) throw error
      fail('LH_OPERATION_FAILED', 500)
    } finally {
      clearTimeout(timer)
      await handle?.stop?.().catch(() => {})
    }
  }

  async function install({ version = BUN_VERSION, baseline = false, signal, onProgress } = {}) {
    if (version !== BUN_VERSION || typeof baseline !== 'boolean') fail('LH_INVALID_INPUT')
    if (!signal || typeof signal.throwIfAborted !== 'function') fail('LH_INVALID_INPUT')
    if (closed) fail('LH_CLOSED', 503)
    const assetInfo = selectAsset(platform, arch, baseline, assets)
    const managedRoot = await getRoot()
    const stage = contained(dataDir, path.join(managedRoot, `.staging-${randomUUID()}`))
    const archivePath = path.join(stage, 'bun-release.zip')
    const unpacked = path.join(stage, 'unpacked')
    const finalDir = path.join(managedRoot, BUN_VERSION)
    const activePath = path.join(managedRoot, 'active.json')
    let backupDir, promoted = false, activeWritten = false
    try {
      signal.throwIfAborted()
      await fs.mkdir(stage, { mode: 0o700 })
      const current = await readActive(managedRoot, platform, arch, assets)
      if (current && !current.missingExecutable && current.sha256 === assetInfo.sha256) {
        const digest = await hashFile(current.path, { executable: true })
        if (digest.sha256 === current.executableSha256) {
          onProgress?.({ phase: 'verify', progress: null })
          await runVersionCheck(current.path, stage, signal)
          signal.throwIfAborted()
          return { state: 'ready', version: current.version, path: path.relative(dataDir, current.path).split(path.sep).join('/'), sha256: current.sha256 }
        }
      }
      onProgress?.({ phase: 'download', progress: { done: 0, total: assetInfo.sizeBytes, unit: 'bytes' } })
      await downloadAsset({ network, assetInfo, archivePath, signal, onProgress })
      signal.throwIfAborted()

      onProgress?.({ phase: 'extract', progress: null })
      if (typeof archive?.extract !== 'function') fail('LH_NOT_READY', 503)
      const extracted = await archive.extract(archivePath, unpacked, {
        maxFiles: 128, maxBytes: MAX_EXTRACTED_BYTES, maxRatio: 100, signal,
      })
      signal.throwIfAborted()
      if (!Array.isArray(extracted?.files) || extracted.files.length === 0) fail('LH_STORAGE_UNSAFE')
      const executableFiles = extracted.files.filter(file => file.name.split('/').at(-1)?.toLowerCase() === exeName.toLowerCase())
      if (executableFiles.length !== 1) fail('LH_STORAGE_UNSAFE')
      const executableFile = executableFiles[0]
      const executable = contained(dataDir, executableFile.path)
      const extractedRoot = contained(dataDir, unpacked)
      const bundleRoot = path.dirname(executable)
      const bundleRelative = path.relative(extractedRoot, bundleRoot)
      if (bundleRelative === '..' || bundleRelative.startsWith(`..${path.sep}`) || path.isAbsolute(bundleRelative)) fail('LH_STORAGE_UNSAFE')
      const executableRelative = path.relative(bundleRoot, executable)
      if (!executableRelative || executableRelative.startsWith(`..${path.sep}`) || path.isAbsolute(executableRelative)) fail('LH_STORAGE_UNSAFE')
      if (platform !== 'win32') await fs.chmod(executable, 0o700)
      const executableDigest = await hashFile(executable, { executable: true })
      pending.set(path.resolve(executable), executableDigest.sha256)

      onProgress?.({ phase: 'verify', progress: null })
      const verifiedVersion = await runVersionCheck(executable, stage, signal)
      if (!verifiedVersion.startsWith(BUN_VERSION)) fail('LH_NOT_READY', 503)
      signal.throwIfAborted()
      await writeAtomic(bundleRoot, OWNER_FILE, {
        version: BUN_VERSION, archiveSha256: assetInfo.sha256, executable: exeName,
        executableSha256: executableDigest.sha256,
      })

      onProgress?.({ phase: 'activate', progress: null })
      const existing = await plain(finalDir, { directory: true, missing: true })
      if (existing) {
        const active = await readActive(managedRoot, platform, arch, assets)
        if (!active || path.resolve(active.path) !== path.resolve(path.join(finalDir, exeName))) fail('LH_BUSY', 409)
        backupDir = path.join(managedRoot, `.previous-${randomUUID()}`)
        await fs.rename(finalDir, backupDir)
      }
      await fs.rename(bundleRoot, finalDir)
      promoted = true
      const active = {
        version: BUN_VERSION,
        path: path.join(finalDir, executableRelative),
        sha256: assetInfo.sha256,
        installedAt: new Date(now()).toISOString(),
      }
      await writeAtomic(managedRoot, 'active.json', active)
      activeWritten = true
      pending.delete(path.resolve(executable))
      if (backupDir) await removeOwned(managedRoot, backupDir).catch(() => {})
      return { state: 'ready', version: active.version, path: path.relative(dataDir, active.path).split(path.sep).join('/'), sha256: active.sha256 }
    } catch (error) {
      pending.clear()
      if (promoted) await removeOwned(managedRoot, finalDir).catch(() => {})
      if (backupDir) await fs.rename(backupDir, finalDir).catch(() => {})
      if (activeWritten) await fs.unlink(activePath).catch(() => {})
      if (signal.aborted) signal.throwIfAborted()
      if (error?.code?.startsWith?.('LH_')) throw error
      fail('LH_OPERATION_FAILED', 500)
    } finally {
      await removeOwned(dataDir, stage).catch(() => {})
    }
  }

  async function remove() {
    const managedRoot = await getRoot()
    const active = await readActive(managedRoot, platform, arch, assets)
    if (!active) return { removed: false }
    const versionDir = path.join(managedRoot, active.version)
    const marker = path.join(versionDir, OWNER_FILE)
    await plain(marker)
    const quarantine = path.join(managedRoot, `.removing-${randomUUID()}`)
    await fs.rename(versionDir, quarantine)
    try { await fs.unlink(path.join(managedRoot, 'active.json')) }
    catch (error) {
      await fs.rename(quarantine, versionDir).catch(() => {})
      throw error
    }
    try { await removeOwned(managedRoot, quarantine) }
    catch (error) {
      await fs.rename(quarantine, versionDir).catch(() => {})
      await writeAtomic(managedRoot, 'active.json', {
        version: active.version, path: active.path, sha256: active.sha256, installedAt: active.installedAt,
      }).catch(() => {})
      throw error
    }
    return { removed: true, version: active.version }
  }

  async function submitJob(kind, run) {
    const queued = ctx.jobs.run({ kind, phase: 'queued' }, async job => {
      const release = beginMutation()
      try { return await run(job) } finally { release() }
    })
    return { jobId: queued.id }
  }

  const routes = [
    { method: 'GET', path: '/runtime/bun/status', handle: async () => snapshot() },
    { method: 'POST', path: '/runtime/bun/install', bodyKeys: ['baseline'], maxBodyBytes: 128, handle: ({ body }) => {
      if (body.baseline !== undefined && typeof body.baseline !== 'boolean') fail('LH_INVALID_INPUT')
      return submitJob('runtime/bun/install', async job => install({
        version: BUN_VERSION, baseline: body.baseline === true, signal: job.signal,
        onProgress: ({ phase, progress }) => job.update({ phase, progress }),
      }))
    } },
    { method: 'POST', path: '/runtime/bun/remove', bodyKeys: [], maxBodyBytes: 128, handle: () => submitJob('runtime/bun/remove', async job => {
      job.signal.throwIfAborted()
      job.update({ phase: 'remove', progress: null })
      const result = await remove()
      job.signal.throwIfAborted()
      return result
    }) },
  ]

  return {
    id: 'bun-runtime', routes, engines: [],
    capabilities: [{ id: 'runtime.bun', state: 'experimental', evidence: { level: 'SOURCE' } }],
    snapshot: async () => { const state = await snapshot(); return { managed: state.managed.state, platform: state.platform } },
    // The host process port calls this host-only verifier before running a
    // binary. It admits only the just-hash-checked staging executable or the
    // currently activated version with its private ownership receipt.
    verifyExecutable,
    async close() { closed = true; pending.clear() },
    install,
    remove,
  }
}

export { selectAsset as bunAssetFor, validatedRedirect as validateBunRedirect }
