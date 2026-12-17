import { discardResponseBody } from '../../../../src/response-body.js'
import { randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readdir, lstat, readFile, rename, chmod } from 'node:fs/promises'
import { join, dirname, relative, isAbsolute, sep } from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { hashFile, plain, contained, boundary, writeAtomic, removeOwned } from '../../../../src/plugin-platform/helpers/filesystem.mjs'
import { LocalHubError } from '../../contracts.mjs'
import { readGguf } from '../../inference/gguf.mjs'
import { tuneLlamaServer } from '../../inference/tuner.mjs'

const problem = (code = 'LH_OPERATION_FAILED', status = 503) => new LocalHubError(code, status)
const must = value => { if (!value) throw problem('LH_NOT_READY'); return value }
const validName = n => typeof n === 'string' && /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,100}$/.test(n)
const noopJob = () => ({ signal: new AbortController().signal, update() {}, log() {} })

/** Whitelist only. Never enumerate/inherit the parent environment. */
export function cleanLlamaEnvironment(executable, dataDir, { platform = process.platform, systemRoot = process.env.SystemRoot ?? 'C:\\Windows' } = {}) {
  const bin = dirname(executable), temp = join(dataDir, 'engines', 'llamacpp', 'data', 'tmp')
  return platform === 'win32'
    ? { SystemRoot: systemRoot, WINDIR: systemRoot, PATH: `${bin};${join(systemRoot, 'System32')}`, TEMP: temp, TMP: temp, HOME: temp, USERPROFILE: temp }
    : { PATH: `${bin}:/usr/bin:/bin`, HOME: temp, TMPDIR: temp, LANG: 'C.UTF-8', LD_LIBRARY_PATH: bin }
}

export function parsePrometheus(text) {
  if (Buffer.byteLength(text) > 256 * 1024) throw problem('LH_BODY_TOO_LARGE')
  const values = []
  for (const line of text.split(/\r?\n/)) {
    const match = /^([a-zA-Z_:][a-zA-Z0-9_:]*)(?:\{[^\n]*\})?\s+([-+\deE.]+)(?:\s+\d+)?$/.exec(line)
    if (match && Number.isFinite(Number(match[2])) && values.length < 512) values.push({ name: match[1], value: Number(match[2]) })
  }
  return values
}

export async function resolveOfficialAsset(ctx, request) {
  const resolve = must(ctx.catalog?.resolveEngine?.bind(ctx.catalog))
  const asset = await resolve({ engineId: 'llamacpp', ...request })
  // Trust/signature policy belongs to B1. This adapter additionally fixes the
  // official release identity, size and digest, never a 'latest' redirect.
  if (!asset || asset.trusted !== true || !validName(asset.version) || !validName(asset.backend)
    || !validName(asset.entryId) || !asset.file || !/^[a-f0-9]{64}$/.test(asset.file.sha256)
    || !Number.isSafeInteger(asset.file.size) || asset.file.size <= 0 || !validName(asset.file.name)) throw problem('LH_INVALID_INPUT')
  const urls = asset.file.url ?? []
  if (!urls.length || urls.some(u => {
    try { const v = new URL(u); return v.protocol !== 'https:' || v.host !== 'github.com' || v.search || v.hash || !v.pathname.startsWith(`/ggml-org/llama.cpp/releases/download/${asset.version}/`) }
    catch { return true }
  })) throw problem('LH_INVALID_INPUT')
  if (!Array.isArray(asset.executables) || !asset.executables.length || asset.executables.some(e => typeof e.path !== 'string' || !/^[a-zA-Z0-9._/-]+$/.test(e.path) || e.path.split('/').some(s => ['.', '..', ''].includes(s)) || !/^[a-f0-9]{64}$/.test(e.sha256) || !Number.isSafeInteger(e.size) || e.size <= 0)) throw problem('LH_NOT_READY')
  return asset
}

async function fileManifest(root) {
  const result = []
  async function visit(directory) {
    for (const name of await readdir(directory)) {
      if (result.length > 2048 || name.includes(':')) throw problem('LH_STORAGE_UNSAFE')
      const path = contained(root, join(directory, name)), stat = await lstat(path)
      if (stat.isSymbolicLink()) throw problem('LH_STORAGE_UNSAFE')
      if (stat.isDirectory()) await visit(path)
      else { await plain(path); result.push({ name: relative(root, path).split(sep).join('/'), ...await hashFile(path) }) }
    }
  }
  await visit(root); return result
}

export function createLlamaCppEngine(ctx, { resolveAsset = resolveOfficialAsset, metadata = readGguf, tune = tuneLlamaServer, readinessMs = 60000, pollMs = 100, graceMs = 2000, maxRestarts = 2, restartWindowMs = 60000, restartDelayMs = 250 } = {}) {
  const root = join(ctx.dataDir, 'engines', 'llamacpp')
  let state = 'not-installed', installed = null, child = null, connection = null, active = null, launchRequest = null
  let closed = false, intentionalStop = false, restarting = false, epoch = 0, restartTimes = [], closePromise, operation = false, loadMs = null
  const records = [], now = ctx.clock ?? Date.now
  const log = code => { records.push({ cursor: String((Number(records.at(-1)?.cursor) || 0) + 1), at: new Date(now()).toISOString(), code }); if (records.length > 200) records.shift(); ctx.logger?.info?.(code) }
  const publicStatus = () => ({ state, ...(installed ? { version: installed.version, backend: installed.backend } : {}), ...(state === 'error' ? { errorCode: 'LH_OPERATION_FAILED' } : {}) })
  const describe = () => ({ id: 'llamacpp', kinds: ['llm', 'vlm'], displayName: 'llama.cpp', codeLicense: 'MIT', distribution: 'download', platforms: [{ os: 'win32', arch: 'x64', backend: 'cpu' }, { os: 'win32', arch: 'x64', backend: 'vulkan' }, { os: 'win32', arch: 'x64', backend: 'cuda' }, { os: 'linux', arch: 'x64', backend: 'cpu' }, { os: 'linux', arch: 'x64', backend: 'cuda' }, { os: 'darwin', arch: 'arm64', backend: 'metal' }] })
  async function exclusive(fn) {
    if (closed) throw problem('LH_CLOSED')
    if (operation) throw problem('LH_BUSY', 409)
    operation = true
    try { return await fn() } finally { operation = false }
  }
  async function readInstalled() {
    if (installed) return installed
    const file = join(root, 'active.json')
    if (!await plain(file, { missing: true })) throw problem('LH_NOT_READY')
    const value = JSON.parse(await readFile(file, 'utf8'))
    if (!validName(value.version) || !validName(value.backend) || !validName(value.entryId) || !Array.isArray(value.files) || value.files.length > 2048 || !/^[a-f0-9]{64}$/.test(value.archiveSha256)) throw problem('LH_STORAGE_UNSAFE')
    installed = value; return installed
  }
  async function verifyFiles(job) {
    const ref = await readInstalled(), dir = await boundary(join(ctx.dataDir, 'engines', ref.entryId, 'versions'), `${ref.version}/receipt.json`)
    const folder = dirname(dir)
    let server = null
    for (const file of ref.files) {
      job?.signal?.throwIfAborted()
      if (!/^[a-f0-9]{64}$/.test(file.sha256)) throw problem('LH_STORAGE_UNSAFE')
      const path = await boundary(folder, file.name)
      const actual = await hashFile(path)
      if (actual.sha256 !== file.sha256 || actual.size !== file.size) throw problem('LH_STORAGE_UNSAFE')
      if (file.name === ref.serverName) server = path
    }
    return must(server)
  }
  async function install(plan, job = noopJob()) {
    return exclusive(async () => {
      if (child) throw problem('LH_BUSY', 409)
      const previous = installed
      state = 'installing'; job.update({ phase: 'resolving' })
      let staging
      try {
        const asset = await resolveAsset(ctx, plan)
        const ensure = must(ctx.downloads?.ensure?.bind(ctx.downloads)), extract = must(ctx.archive?.extract?.bind(ctx.archive))
        job.signal.throwIfAborted()
        const result = await ensure({ entryId: asset.entryId, fileNames: [asset.file.name] }, job)
        const archive = result.files?.find(f => f.sha256 === asset.file.sha256 && f.size === asset.file.size)
        if (!archive) throw problem('LH_STORAGE_UNSAFE')
        const actual = await hashFile(archive.path)
        if (actual.sha256 !== asset.file.sha256 || actual.size !== asset.file.size) throw problem('LH_STORAGE_UNSAFE')
        const assetRoot = contained(ctx.dataDir, join(ctx.dataDir, 'engines', asset.entryId)), versionsRoot = join(assetRoot, 'versions')
        await mkdir(versionsRoot, { recursive: true, mode: 0o700 }); await mkdir(join(root, 'staging'), { recursive: true, mode: 0o700 })
        await plain(root, { directory: true }); await plain(versionsRoot, { directory: true }); await plain(join(root, 'staging'), { directory: true })
        staging = contained(root, join(root, 'staging', randomUUID()))
        job.update({ phase: 'extracting' })
        await extract(archive.path, staging, { maxFiles: 2048, maxBytes: asset.maxExtractedBytes ?? Math.min(asset.file.size * 12, 2 * 1024 ** 3), maxRatio: 100 })
        job.signal.throwIfAborted()
        const files = await fileManifest(staging)
        for (const executable of asset.executables) {
          const actual = files.find(f => f.name === executable.path)
          if (!actual || actual.sha256 !== executable.sha256 || actual.size !== executable.size) throw problem('LH_STORAGE_UNSAFE')
          if (process.platform !== 'win32') await chmod(await boundary(staging, executable.path), 0o700)
        }
        const server = files.find(f => asset.executables.some(e => e.path === f.name) && /(?:^|\/)llama-server(?:\.exe)?$/.test(f.name))
        if (!server) throw problem('LH_NOT_READY')
        const ref = { entryId: asset.entryId, version: asset.version, backend: asset.backend, archiveSha256: asset.file.sha256, serverName: server.name, files, build: asset.capabilities ?? {} }
        await writeAtomic(staging, 'receipt.json', ref)
        job.signal.throwIfAborted()
        const target = contained(ctx.dataDir, join(versionsRoot, asset.version))
        if (await plain(target, { directory: true, missing: true })) throw problem('LH_BUSY', 409)
        await rename(staging, target); staging = null
        await writeAtomic(root, 'active.json', ref)
        installed = ref; state = 'ready'; log('LLM_INSTALLED')
        return publicStatus()
      } catch (error) { installed = previous; state = previous ? 'ready' : 'error'; log('LLM_INSTALL_FAILED'); throw error }
      finally { if (staging) await removeOwned(root, staging) }
    })
  }
  async function verify(job = noopJob()) {
    return exclusive(async () => { await verifyFiles(job); state = child ? 'running' : 'ready'; return { verified: true, ...publicStatus() } })
  }
  async function request(path, init = {}, privateConn = connection) {
    if (!privateConn) throw problem('LH_NOT_READY')
    const fetch = must(ctx.network?.loopbackFetch?.bind(ctx.network))
    return fetch(`${privateConn.baseUrl}${path}`, { ...init, redirect: 'error', headers: { ...privateConn.headers, ...(init.headers ?? {}) }, signal: init.signal ?? AbortSignal.timeout(5000) })
  }
  async function halt() {
    intentionalStop = true; epoch++; connection = null; active = null
    const owned = child
    if (owned) {
      state = 'stopping'
      try { await owned.stop(graceMs); child = null }
      catch { state = 'error'; throw problem('LH_OPERATION_FAILED') }
    }
    state = installed ? 'ready' : 'not-installed'
  }
  async function launch(req, job, isRestart = false) {
    job.signal.throwIfAborted()
    if (!req || typeof req.modelId !== 'string' || !req.modelId || typeof req.modelPath !== 'string' || !isAbsolute(req.modelPath)) throw problem('LH_INVALID_INPUT')
    if (req.source === 'market') {
      const approved = await ctx.marketModels?.resolve?.(req.modelId)
      if (req.userApproved !== true || req.trusted !== false || !approved || approved.userApproved !== true || approved.trusted !== false
        || approved.path !== req.modelPath || approved.sha256 !== req.sha256) throw problem('LH_NOT_READY')
    }
    const executable = await verifyFiles(job)
    const reserve = must(ctx.process?.reservePort?.bind(ctx.process)), spawn = must(ctx.process?.spawn?.bind(ctx.process))
    const reservation = await reserve({ host: '127.0.0.1' })
    const token = randomBytes(32).toString('hex')
    let owned, sessionEpoch
    const started = now()
    try {
      const parsed = req.metadata ?? await metadata(req.modelPath, { signal: job.signal })
      const profile = await tune(parsed, ctx, { ...req.tuning, modelPath: req.modelPath, mmproj: req.mmproj, token, port: reservation.port }, installed.build)
      if (profile.refused) {
        if (profile.reason === 'MEMORY_BUDGET') throw new LocalHubError('LH_MEMORY_BUDGET', 409, profile.diagnostics)
        throw problem('LH_NOT_SUPPORTED')
      }
      const argv = [executable, ...profile.argv, '--metrics', '--no-webui']
      const temp = join(root, 'data', 'tmp'); await mkdir(temp, { recursive: true, mode: 0o700 })
      job.signal.throwIfAborted(); state = 'starting'; intentionalStop = false; sessionEpoch = ++epoch
      const privateConn = { baseUrl: `http://127.0.0.1:${reservation.port}`, headers: { authorization: `Bearer ${token}` } }
      // release immediately before spawn: reservePort cannot hand off an FD to
      // llama-server. Correct-token models + wrong-token rejection detect races.
      await reservation.release()
      owned = await spawn(argv, { cwd: join(root, 'data'), env: {}, signal: job.signal,
        onStdout: () => log('LLM_STDOUT'), onStderr: () => log('LLM_STDERR'),
        onExit: () => {
          if (sessionEpoch !== epoch || intentionalStop) return
          connection = null; active = null; child = null; state = 'error'; log('LLM_CRASH')
          void boundedRestart(req)
        } })
      child = owned
      const deadline = now() + readinessMs
      let healthy = false
      while (now() < deadline) {
        job.signal.throwIfAborted()
        if (sessionEpoch !== epoch || state === 'error') throw problem('LH_NOT_READY')
        try {
          const health = await request('/health', { signal: AbortSignal.any([job.signal, AbortSignal.timeout(2000)]) }, privateConn)
          if (health.ok) {
            await health.body?.cancel()
            const models = await request('/v1/models', { signal: AbortSignal.any([job.signal, AbortSignal.timeout(2000)]) }, privateConn)
            if (models.ok && Array.isArray((await models.json()).data)) {
              const rejected = await request('/v1/models', { headers: { authorization: `Bearer ${randomBytes(32).toString('hex')}` }, signal: AbortSignal.any([job.signal, AbortSignal.timeout(2000)]) }, privateConn)
              const denied = [401, 403].includes(rejected.status); await rejected.body?.cancel()
              if (!denied) throw problem('LH_UNAUTHORIZED')
              healthy = true; break
            }
            await models.body?.cancel()
          } else await health.body?.cancel()
        } catch (error) { if (error.code === 'LH_UNAUTHORIZED') throw error; job.signal.throwIfAborted() }
        await delay(pollMs, undefined, { signal: job.signal })
      }
      if (!healthy) throw problem('LH_NOT_READY')
      job.signal.throwIfAborted()
      connection = privateConn; active = { id: req.modelId, vision: !!req.mmproj,
        ...(req.source === 'market' ? { source: 'market', trusted: false, userApproved: true, warnings: [{ code: 'MARKET_UNTRUSTED' }] } : {}) }; launchRequest = req
      state = 'running'; loadMs = now() - started; log(isRestart ? 'LLM_RESTARTED' : 'LLM_READY')
      return { ...publicStatus(), modelId: active.id, loadMs, tuning: { tier: profile.tier, explanation: profile.explanation, warnings: profile.warnings, estimates: profile.estimates, resolved: profile.resolved } }
    } catch (error) {
      if (owned) {
        try { await owned.stop(graceMs); if (child === owned) child = null }
        catch { child = owned; log('LLM_STOP_FAILED') }
      }
      connection = null; active = null; state = 'error'; throw error
    } finally { await reservation.release() }
  }
  async function boundedRestart(req) {
    if (closed || intentionalStop || restarting || operation) return
    restarting = true
    try {
      while (!closed && !intentionalStop) {
        restartTimes = restartTimes.filter(t => now() - t < restartWindowMs)
        if (restartTimes.length >= maxRestarts) { log('LLM_RESTART_LIMIT'); return }
        restartTimes.push(now()); await delay(restartDelayMs)
        if (closed || intentionalStop || operation) return
        try { await launch(req, noopJob(), true); return } catch { log('LLM_RESTART_FAILED') }
      }
    } finally { restarting = false }
  }
  async function start(req, job = noopJob()) {
    return exclusive(async () => { if (child) throw problem('LH_BUSY', 409); restartTimes = []; return launch(req, job) })
  }
  async function stop() { return exclusive(async () => { launchRequest = null; await halt(); return publicStatus() }) }
  async function health() {
    if (!connection || state !== 'running') return { ready: false, state }
    try { const res = await request('/health'); await res.body?.cancel(); return { ready: res.ok, state } } catch { return { ready: false, state: 'error' } }
  }
  async function models() { return active ? [{ id: active.id, engineId: 'llamacpp', kind: active.vision ? 'vlm' : 'llm', loaded: true, vision: active.vision,
    ...(active.source === 'market' ? { source: 'market', trusted: false, userApproved: true, warnings: structuredClone(active.warnings) } : {}), evidence: { level: 'TESTED' } }] : [] }
  async function metrics() {
    const res = await request('/metrics')
    if (!res.ok) { discardResponseBody(res); throw problem('LH_NOT_READY') }
    return { samples: parsePrometheus(await res.text()), loadMs }
  }
  async function slots() {
    const res = await request('/slots')
    if (!res.ok) { discardResponseBody(res); throw problem('LH_NOT_READY') }
    const raw = await res.json(); if (!Array.isArray(raw)) throw problem('LH_OPERATION_FAILED')
    return raw.slice(0, 32).map(s => ({ id: Number.isSafeInteger(s.id) ? s.id : null, processing: s.is_processing === true, context: Number.isSafeInteger(s.n_ctx) ? s.n_ctx : null }))
  }
  async function withConnection(fn) { if (!connection || state !== 'running') throw problem('LH_NOT_READY'); return fn({ baseUrl: connection.baseUrl, headers: { ...connection.headers } }) }
  const logTail = cursor => ({ records: records.filter(r => !cursor || Number(r.cursor) > Number(cursor)).map(r => ({ ...r })), cursor: records.at(-1)?.cursor ?? '0' })
  function close() {
    closePromise ??= (async () => { closed = true; intentionalStop = true; launchRequest = null; await halt() })()
    return closePromise
  }
  ctx.signal?.addEventListener('abort', () => { void close() }, { once: true })
  return { describe, status: publicStatus, install, verify, start, stop, health, models, withConnection, metrics, slots, logTail, close }
}
