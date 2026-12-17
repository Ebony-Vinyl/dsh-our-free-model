/** Opt-in ROE A8 tiny CPU proof. prepare is the only mode with network access.
 * run consumes pinned cached assets, exercises committed adapters, and cleans
 * those assets/owned engines. Never use this helper for large models. */
import { request as httpsRequest } from 'node:https'
import { createWriteStream, writeFileSync } from 'node:fs'
import { mkdir, writeFile, readFile, open, rename, unlink } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { join, resolve, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import { freemem, totalmem, cpus } from 'node:os'
import { pipeline } from 'node:stream/promises'
import { Transform } from 'node:stream'
import { performance } from 'node:perf_hooks'
import { createLlamaCppEngine } from '../engines/llm/llamacpp.mjs'
import { createInferenceRouter } from '../inference/router.mjs'
import { createLocalProviderClient } from '../inference/provider.mjs'
import { readGguf } from '../inference/gguf.mjs'
import { createHostPorts } from '../shared/host-ports.mjs'
import { createArchive } from '../shared/archive.mjs'
import { hashFile, removeOwned, contained } from '../../../src/plugin-platform/helpers/filesystem.mjs'

const root = resolve('D:/our free model/.ofm-task-data/local-hub/cache/b2/cpu-smoke')
const evidence = resolve('D:/our free model/.ofm-task-data/local-hub/evidence/llm')
const repo = 'bartowski/SmolLM2-135M-Instruct-GGUF'
const cpu = Object.freeze({ name: 'llama-b12977-bin-win-cpu-x64.zip', size: 25598865, sha256: '1c61e1b217253870cd32b1f8b066c8d9873776b30a3f26720f33468361dd78f8', url: ['https://github.com/ggml-org/llama.cpp/releases/download/b12977/llama-b12977-bin-win-cpu-x64.zip'] })
const catalogPath = join(root, 'smoke-catalog.json')
const networkLog = []
const logNetwork = (url, purpose, status) => { networkLog.push({ at: new Date().toISOString(), host: url.hostname, url: `${url.origin}${url.pathname}`, purpose, status }); writeFileSync(join(evidence, 'network-log.json'), JSON.stringify(networkLog, null, 2)) }
const allowed = u => u.protocol === 'https:' && !u.username && !u.password && (['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com', 'hf-mirror.com'].includes(u.hostname) || u.hostname.endsWith('.hf.co'))
async function get(url, purpose, redirects = 0) {
  const target = new URL(url)
  if (!allowed(target) || redirects > 6) throw new Error('SMOKE_NETWORK_HOST_DENIED')
  return new Promise((resolveResult, reject) => {
    const req = httpsRequest(target, { method: 'GET', headers: { 'user-agent': 'OFM-Local-Hub-tiny-cpu-verification', accept: '*/*' }, timeout: 30000 }, response => {
      logNetwork(target, purpose, response.statusCode)
      if ([301, 302, 303, 307, 308].includes(response.statusCode)) {
        response.resume()
        let next
        try { next = new URL(response.headers.location, target) } catch { reject(new Error('SMOKE_REDIRECT_INVALID')); return }
        get(next, purpose, redirects + 1).then(resolveResult, reject); return
      }
      if (response.statusCode !== 200) { response.resume(); reject(new Error('SMOKE_DOWNLOAD_HTTP_FAILED')); return }
      resolveResult(response)
    })
    req.on('timeout', () => req.destroy(new Error('SMOKE_NETWORK_TIMEOUT')))
    req.on('error', reject); req.end()
  })
}
async function metadataJson(url) {
  const response = await get(url, 'pin public GGUF file revision/size/LFS digest')
  const chunks = []; let size = 0
  for await (const chunk of response) { size += chunk.length; if (size > 4 * 1024 ** 2) { response.destroy(); throw new Error('SMOKE_METADATA_LIMIT') } chunks.push(chunk) }
  const bytes = Buffer.concat(chunks)
  await writeFile(join(evidence, 'smollm2-repository-metadata.json'), bytes)
  return JSON.parse(bytes)
}
async function download(file) {
  if (file.size + cpu.size > 300000000 && file.name !== cpu.name) throw new Error('SMOKE_TOTAL_DOWNLOAD_LIMIT')
  const destination = contained(root, join(root, file.name)), partial = `${destination}.part`
  for (const path of [destination, partial]) {
    const existing = await hashFile(path).catch(() => null)
    if (existing?.sha256 === file.sha256 && existing.size === file.size) { if (path === partial) await rename(partial, destination); return }
  }
  const response = await get(file.url[0], `download pinned ${file.name}`)
  let size = 0; const hash = createHash('sha256')
  const budget = new Transform({ transform(chunk, _, callback) { size += chunk.length; if (size > file.size) { callback(new Error('SMOKE_SIZE_MISMATCH')); return } hash.update(chunk); callback(null, chunk) } })
  try {
    await pipeline(response, budget, createWriteStream(partial, { flags: 'wx', mode: 0o600 }), { signal: AbortSignal.timeout(180000) })
    if (size !== file.size || hash.digest('hex') !== file.sha256) throw new Error('SMOKE_HASH_MISMATCH')
    await rename(partial, destination)
  } catch (error) { await unlink(partial).catch(() => {}); throw error }
}
async function prepare() {
  if (freemem() < 600 * 1024 ** 2) throw new Error('SMOKE_NOT_RUN_LOW_FREE_RAM')
  await mkdir(root, { recursive: true }); await mkdir(evidence, { recursive: true })
  try { networkLog.push(...JSON.parse(await readFile(join(evidence, 'network-log.json'), 'utf8'))) } catch {}
  try {
    const data = await metadataJson(`https://hf-mirror.com/api/models/${repo}?blobs=true`)
    if (!/^[a-f0-9]{40}$/.test(data.sha)) throw new Error('SMOKE_REVISION_UNAVAILABLE')
    const selected = data.siblings?.find(f => /(?:^|\/)SmolLM2-135M-Instruct-Q4_K_M\.gguf$/i.test(f.rfilename))
    if (!selected?.lfs || !/^[a-f0-9]{64}$/.test(selected.lfs.sha256) || selected.size > 150 * 1024 ** 2) throw new Error('SMOKE_TINY_ASSET_UNAVAILABLE')
    const model = { name: selected.rfilename, size: selected.size, sha256: selected.lfs.sha256, url: [`https://hf-mirror.com/${repo}/resolve/${data.sha}/${selected.rfilename}`], repo, revision: data.sha }
    if (model.name.includes('/') || model.name.includes('\\')) throw new Error('SMOKE_ASSET_NAME_INVALID')
    const catalog = { evidenceOnly: true, engine: { trusted: true, entryId: 'smoke-llama-cpu', version: 'b12977', backend: 'cpu', file: cpu, capabilities: {} }, model }
    await writeFile(catalogPath, JSON.stringify(catalog, null, 2)); await writeFile(join(evidence, 'smoke-catalog.json'), JSON.stringify(catalog, null, 2))
    await download(cpu); await download(model)
    console.log('SMOKE_PREPARED_PINNED_ASSETS')
  } finally { await writeFile(join(evidence, 'network-log.json'), JSON.stringify(networkLog, null, 2)) }
}
async function run() {
  await mkdir(evidence, { recursive: true })
  const report = { at: new Date().toISOString(), status: 'NOT_RUN', evidenceLevel: 'SOURCE', command: ['node', 'packages/local-hub/bench/smoke-windows.mjs', 'run'], freeRamBefore: freemem(), timings: {}, transcript: [], artifacts: [], rerun: 'node packages/local-hub/bench/smoke-windows.mjs prepare; node packages/local-hub/bench/smoke-windows.mjs run', caveats: ['Dedicated b12977 CPU + SmolLM2-135M exception only. No competitor speed claim.', 'The smoke catalog is an evidence-only public SHA pin; production requires B1 signed-catalog trust.'] }
  if (process.platform !== 'win32' || process.arch !== 'x64' || report.freeRamBefore < 600 * 1024 ** 2) { report.reason = 'PLATFORM_OR_FREE_RAM_LIMIT'; await writeFile(join(evidence, 'smoke-result.json'), JSON.stringify(report, null, 2)); return }
  const catalog = JSON.parse(await readFile(catalogPath, 'utf8'))
  // Revalidate the hardcoded engine identity and the tiny model's digest/size.
  if (catalog.engine.file.sha256 !== cpu.sha256 || catalog.engine.file.size !== cpu.size || catalog.engine.file.name !== cpu.name || catalog.model.size > 150 * 1024 ** 2 || !/^[a-f0-9]{64}$/.test(catalog.model.sha256)) throw new Error('SMOKE_CATALOG_INVALID')
  for (const file of [cpu, catalog.model]) {
    const actual = await hashFile(contained(root, join(root, file.name)))
    if (actual.sha256 !== file.sha256 || actual.size !== file.size) throw new Error('SMOKE_CACHED_ASSET_INVALID')
    report.artifacts.push({ name: file.name, ...actual })
  }
  const controller = new AbortController(), timeout = setTimeout(() => controller.abort(), 120000)
  let engine, router, host
  const approved = new Map()
  try {
    host = createHostPorts({ dataDir: root, signal: controller.signal, verifyExecutable: async ({ path, sha256, size }) => { const f = approved.get(path); return !!f && f.sha256 === sha256 && f.size === size } })
    const archive = createArchive({ dataDir: root })
    const inspection = contained(root, join(root, 'pin-inspection'))
    report.phase = 'inspect-pinned-archive'
    await archive.extract(join(root, cpu.name), inspection, { maxFiles: 2048, maxBytes: 256 * 1024 ** 2, maxRatio: 100 })
    const pinnedServer = await hashFile(join(inspection, 'llama-server.exe'))
    catalog.engine.executables = [{ path: 'llama-server.exe', ...pinnedServer, reviewed: true }]
    await writeFile(join(evidence, 'smoke-executable-pin.json'), JSON.stringify({ sourceArchiveSha256: cpu.sha256, ...catalog.engine.executables[0] }, null, 2))
    await removeOwned(root, inspection)
    const ctx = { dataDir: root, signal: controller.signal, clock: Date.now, ...host, archive,
      catalog: { resolveEngine: async () => catalog.engine }, downloads: { ensure: async () => ({ files: [{ path: join(root, cpu.name), sha256: cpu.sha256, size: cpu.size }] }) },
      hardware: { snapshot: async () => ({ os: 'win32', arch: 'x64', cpu: { physicalCores: 4, logicalCores: cpus().length }, ram: { physicalBytes: totalmem(), availableBytes: freemem() }, devices: [] }) },
      events: { publish() {} }, logger: { info() {} } }
    const job = { signal: controller.signal, update() {}, log() {} }
    engine = createLlamaCppEngine(ctx, { readinessMs: 60000, pollMs: 100 })
    report.phase = 'install'
    let started = performance.now(); await engine.install({}, job); report.timings.installMs = performance.now() - started
    const ref = JSON.parse(await readFile(join(root, 'engines', 'llamacpp', 'active.json'), 'utf8'))
    for (const f of ref.files) approved.set(join(root, 'engines', ref.entryId, 'versions', ref.version, ...f.name.split('/')), f)
    await engine.verify(job)
    const modelPath = join(root, catalog.model.name), meta = await readGguf(modelPath)
    const dump = JSON.stringify(meta, null, 2)
    await writeFile(join(evidence, 'smollm2-gguf-metadata.json'), dump)
    report.metadataDumpSha256 = createHash('sha256').update(dump).digest('hex')
    router = createInferenceRouter(ctx, { engine, getModel: async id => ({ id, installed: true, modelPath, metadata: meta, tuning: { backend: 'cpu', context: 512, batch: 64, ubatch: 32, hostReserveBytes: 256 * 1024 ** 2 } }) })
    const provider = createLocalProviderClient(ctx, router)
    report.phase = 'start'
    started = performance.now(); await router.start('smollm2', { signal: controller.signal }); report.timings.readyMs = performance.now() - started
    let first = null, content = ''
    const sent = performance.now()
    report.phase = 'chat'
    const result = await provider.chat({ model: 'smollm2', messages: [{ role: 'user', content: 'Say hello in one short sentence.' }], max_tokens: 24, temperature: 0 }, frame => {
      const text = frame.choices?.[0]?.delta?.content
      if (text) { first ??= performance.now(); content += text }
    }, { signal: controller.signal, timeoutMs: 30000 })
    report.timings.ttftMs = first === null ? null : first - sent; report.timings.chatMs = performance.now() - sent
    report.transcript.push({ prompt: 'Say hello in one short sentence.', response: content, usage: result.usage })
    if (!content) throw new Error('SMOKE_NO_REAL_TEXT')
    report.phase = 'cancel'
    const cancel = new AbortController(); let cancelSeen = false
    started = performance.now()
    try { await provider.chat({ model: 'smollm2', messages: [{ role: 'user', content: 'Count all numbers from one to one hundred, one per line.' }], max_tokens: 256 }, frame => { if (frame.choices?.[0]?.delta?.content) cancel.abort() }, { signal: AbortSignal.any([controller.signal, cancel.signal]), timeoutMs: 30000 }) }
    catch { cancelSeen = cancel.signal.aborted }
    report.timings.cancelMs = performance.now() - started; report.cancelConfirmed = cancelSeen
    if (!cancelSeen) throw new Error('SMOKE_CANCELLATION_NOT_OBSERVED')
    report.metrics = await engine.metrics(); report.logCodes = engine.logTail().records.map(r => r.code)
    report.phase = 'stop'
    await router.unload('smollm2', { signal: controller.signal })
    report.stopConfirmed = engine.status().state === 'ready' && !(await engine.health()).ready
    if (!report.stopConfirmed) throw new Error('SMOKE_STOP_NOT_CONFIRMED')
    report.status = 'ok'; report.evidenceLevel = 'VERIFIED-REAL'; report.phase = 'complete'
  } catch (error) { report.status = 'error'; report.reason = /^SMOKE_[A-Z_]+$|^LH_[A-Z_]+$/.test(error.code ?? error.message) ? error.code ?? error.message : 'SMOKE_OPERATION_FAILED' }
  finally {
    clearTimeout(timeout); controller.abort()
    try { await router?.close(); await engine?.close(); await host?.process.close(); report.ownedProcessesClosed = true } catch { report.ownedProcessesClosed = false; report.status = 'error' }
    await writeFile(join(evidence, 'smoke-result.json'), JSON.stringify(report, null, 2))
    await writeFile(join(evidence, `smoke-result-${report.at.replace(/[:.]/g, '-')}.json`), JSON.stringify(report, null, 2))
    // Only explicitly assigned smoke-owned paths; removeOwned validates the
    // resolved containment and descendants before recursive removal on Windows.
    await removeOwned(root, join(root, 'engines')).catch(() => {})
    await removeOwned(root, join(root, 'pin-inspection')).catch(() => {})
    for (const f of [cpu, catalog.model]) await unlink(contained(root, join(root, f.name))).catch(() => {})
  }
  console.log(`SMOKE_${report.status.toUpperCase()}; evidence=${join(evidence, 'smoke-result.json')}`)
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const mode = process.argv[2]
  if (!['prepare', 'run'].includes(mode)) throw new Error('SMOKE_MODE_REQUIRED')
  try { if (mode === 'prepare') await prepare(); else await run() }
  catch (error) { console.log(/^SMOKE_[A-Z_]+$/.test(error.message) ? error.message : 'SMOKE_OPERATION_FAILED'); process.exitCode = 1 }
}
