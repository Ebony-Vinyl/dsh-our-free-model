/** Manual, opt-in real CPU verification. Never discovered by the unit runner.
 * Run only after the orchestrator's reviewed archive commit and narrow exception.
 * Download: node .../cpu-smoke.mjs download
 * Offline run: OFM_LH_SMOKE=1 node .../cpu-smoke.mjs run
 */
import * as fs from 'node:fs/promises'
import { createWriteStream } from 'node:fs'
import path from 'node:path'
import { spawn, execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { pipeline } from 'node:stream/promises'
import { createHash } from 'node:crypto'
import { Transform } from 'node:stream'
import { createArchive } from '../../shared/archive.mjs'
import { contained, hashFile, plain, removeOwned } from '../../../../src/plugin-platform/helpers/filesystem.mjs'
import { inventory } from '../../engines/voice/runtime.mjs'
import { VOICE_CATALOG_CANDIDATES } from '../../engines/voice/catalog.mjs'
import { readWav } from '../wav.mjs'

const root = 'D:\\our free model\\.ofm-task-data\\local-hub\\cache\\b4\\smoke'
const evidence = 'D:\\our free model\\.ofm-task-data\\local-hub\\evidence\\voice'
const specs = VOICE_CATALOG_CANDIDATES.slice(0, 2).map(row => row.files[0])
const maxBytes = 300000000
const mode = process.argv[2]
const command = [process.execPath, ...process.argv.slice(1)]
const exec = promisify(execFile)
const networkLog = value => fs.appendFile(path.join(evidence, 'NETWORK_LOG.md'), `${new Date().toISOString()} ${value}\n`)
const cleanEnv = cwd => ({ SystemRoot: 'C:\\Windows', WINDIR: 'C:\\Windows', PATH: 'C:\\Windows\\System32', HOME: cwd, USERPROFILE: cwd, TEMP: cwd, TMP: cwd, OMP_NUM_THREADS: '2', LANG: 'C', LC_ALL: 'C' })
async function download(spec) {
  const file = path.join(root, spec.name)
  const existing = await fs.lstat(file).catch(() => null)
  if (existing) { const check = await hashFile(file); if (check.sha256 !== spec.sha256 || check.size !== spec.size) throw Error('digest_mismatch'); return file }
  let address = spec.url[0], response
  for (let redirects = 0; redirects <= 4; redirects++) {
    const target = new URL(address)
    if (target.protocol !== 'https:' || !['github.com', 'release-assets.githubusercontent.com', 'objects.githubusercontent.com'].includes(target.hostname)) throw Error('network_host_denied')
    await networkLog(`GET host=${target.hostname}; asset=${spec.name}; purpose=pinned_cpu_smoke_download`)
    response = await fetch(address, { redirect: 'manual', signal: AbortSignal.timeout(180000), headers: { 'user-agent': 'OFM-voice-smoke/1' } })
    if (response.status >= 300 && response.status < 400) { address = new URL(response.headers.get('location'), address).href; await response.body?.cancel(); continue }
    break
  }
  if (!response.ok || Number(response.headers.get('content-length')) > spec.size) throw Error('download_failed')
  let count = 0
  const hash = createHash('sha256'), limit = new Transform({ transform(chunk, _encoding, done) { count += chunk.length; if (count > spec.size) return done(Error('download_too_large')); hash.update(chunk); done(null, chunk) } })
  const temp = file + '.part'
  try {
    await pipeline(response.body, limit, createWriteStream(temp, { flags: 'wx', mode: 0o600 }))
    if (count !== spec.size || hash.digest('hex') !== spec.sha256) throw Error('digest_mismatch')
    await fs.rename(temp, file)
  } catch (error) { await fs.unlink(temp).catch(() => {}); throw error }
  return file
}
async function files(directory) {
  const all = []
  for (const entry of await fs.readdir(directory, { withFileTypes: true })) {
    const target = path.join(directory, entry.name)
    if (entry.isSymbolicLink()) throw Error('unsafe_file')
    if (entry.isDirectory()) all.push(...await files(target)); else { await plain(target); all.push(target) }
  }
  return all
}
async function run(executable, argv, cwd, name) {
  const started = performance.now(), output = [], errors = []
  let firstProgressMs = null, total = 0
  const child = spawn(executable, argv, { cwd, env: cleanEnv(cwd), shell: false, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] })
  const timer = setTimeout(() => { child.kill(); }, 90000)
  const result = await new Promise(resolve => {
    child.stdout.on('data', bytes => { total += bytes.length; if (total > 65536) child.kill(); else output.push(bytes); if (firstProgressMs === null && /sample=/.test(bytes.toString())) firstProgressMs = performance.now() - started })
    child.stderr.on('data', bytes => { total += bytes.length; if (total > 65536) child.kill(); else errors.push(bytes) })
    child.once('error', () => resolve({ code: null, error: 'spawn_failed' }))
    child.once('close', (code, signal) => resolve({ code, signal }))
  })
  clearTimeout(timer)
  const elapsedMs = performance.now() - started
  await fs.writeFile(path.join(evidence, `${name}.stdout.txt`), Buffer.concat(output))
  await fs.writeFile(path.join(evidence, `${name}.stderr.txt`), Buffer.concat(errors))
  return { ...result, elapsedMs, firstProgressMs, executable, argv, cwd, processClosed: child.exitCode !== null || child.signalCode !== null }
}
async function main() {
  if (process.platform !== 'win32' || process.arch !== 'x64' || !['download', 'inspect', 'run'].includes(mode)) throw Error('invalid_mode')
  if (specs.reduce((sum, row) => sum + row.size, 0) > maxBytes) throw Error('asset_budget')
  await fs.mkdir(root, { recursive: true }); await fs.mkdir(evidence, { recursive: true })
  const journal = { at: new Date().toISOString(), command, assets: specs, reviewed: false, status: 'NOT_RUN', asr: 'NOT_RUN', network: 'none during inspect/run', scope: 'manual direct CLI exception; production adapter still gated' }
  if (mode === 'download') {
    for (const spec of specs) { await download(spec); console.log(JSON.stringify({ downloaded: spec.name, bytes: spec.size, sha256: spec.sha256 })) }
    journal.status = 'DOWNLOADED_HASH_VERIFIED'; await fs.writeFile(path.join(evidence, 'cpu-download.json'), JSON.stringify(journal, null, 2)); return
  }
  for (const spec of specs) { const check = await hashFile(path.join(root, spec.name)); if (check.sha256 !== spec.sha256 || check.size !== spec.size) throw Error('digest_mismatch') }
  if (mode === 'inspect') {
    for (const spec of specs) {
      const { stdout } = await exec('C:\\Windows\\System32\\tar.exe', ['-tvf', path.join(root, spec.name)], { env: cleanEnv(root), windowsHide: true, timeout: 30000, maxBuffer: 4 * 1024 * 1024 })
      await fs.writeFile(path.join(evidence, spec.name + '.listing.txt'), stdout)
      console.log(JSON.stringify({ asset: spec.name, entries: stdout.trim().split(/\r?\n/).length, listing: path.join(evidence, spec.name + '.listing.txt') }))
    }
    return
  }
  if (process.env.OFM_LH_SMOKE !== '1') throw Error('explicit_smoke_opt_in_required')
  const archive = createArchive({ dataDir: root, signal: AbortSignal.timeout(300000) })
  try {
  journal.extraction = []
  for (const [index, spec] of specs.entries()) {
    const dest = path.join(root, index ? 'model' : 'runtime')
    const started = performance.now()
    if (!await fs.lstat(dest).catch(() => null)) await archive.extract(path.join(root, spec.name), dest, { maxFiles: 10000, maxBytes: 600 * 1024 * 1024, maxRatio: 50 })
    const records = await inventory(dest)
    await fs.writeFile(path.join(evidence, `cpu-${index ? 'model' : 'runtime'}-inventory.json`), JSON.stringify(records, null, 2))
    journal.extraction.push({ name: spec.name, elapsedMs: performance.now() - started, files: records.length, bytes: records.reduce((sum, row) => sum + row.size, 0) })
  }
  const runtimeFiles = await files(path.join(root, 'runtime')), modelFiles = await files(path.join(root, 'model'))
  const one = (list, base) => { const found = list.filter(file => path.basename(file) === base); if (found.length !== 1) throw Error('asset_missing_' + base); return found[0] }
  const executable = one(runtimeFiles, 'sherpa-onnx-offline-tts.exe')
  const member = path.relative(path.join(root, 'runtime'), executable).split(path.sep).join('/')
  const { stdout: archivedExe } = await exec('C:\\Windows\\System32\\tar.exe', ['-xOf', path.join(root, specs[0].name), '--', member], { env: cleanEnv(root), windowsHide: true, timeout: 30000, maxBuffer: 4 * 1024 * 1024, encoding: 'buffer' })
  journal.executable = { path: executable, member, ...await hashFile(executable), archiveSha256: specs[0].sha256 }
  if (archivedExe.length !== journal.executable.size || createHash('sha256').update(archivedExe).digest('hex') !== journal.executable.sha256) throw Error('executable_archive_digest_mismatch')
  await fs.writeFile(path.join(evidence, 'cpu-executable-pin.json'), JSON.stringify({ entryId: VOICE_CATALOG_CANDIDATES[0].id, version: '1.12.17', sourceArchive: specs[0], executable: { path: member, sha256: journal.executable.sha256, size: journal.executable.size }, review: 'evidence-only; catalog owner must admit pin', command, at: new Date().toISOString() }, null, 2))
  console.log(JSON.stringify({ phase: 'extracted_and_hash_verified', executable: journal.executable }))
  const cwd = path.join(root, 'session'); await fs.mkdir(cwd, { recursive: true })
  const model = one(modelFiles, 'model.int8.onnx'), voices = one(modelFiles, 'voices.bin'), tokens = one(modelFiles, 'tokens.txt')
  const data = path.join(path.dirname(model), 'espeak-ng-data')
  const lexicons = modelFiles.filter(file => /^lexicon-(us-en|zh)\.txt$/.test(path.basename(file)))
  const flags = [`--kokoro-model=${model}`, `--kokoro-voices=${voices}`, `--kokoro-tokens=${tokens}`, '--num-threads=2']
  if (await fs.lstat(data).catch(() => null)) flags.push(`--kokoro-data-dir=${data}`)
  if (lexicons.length) flags.push(`--kokoro-lexicon=${lexicons.join(',')}`)
  journal.runs = []
  for (const [locale, sid, sentence] of [['en', 0, 'The local voice test is ready.'], ['zh', 46, '本地语音测试已经准备好了。']]) {
    const wav = path.join(evidence, `cpu-${locale}.wav`)
    await fs.unlink(wav).catch(error => { if (error.code !== 'ENOENT') throw error })
    const started = performance.now()
    const result = await run(executable, [...flags, `--sid=${sid}`, `--output-filename=${wav}`, sentence], cwd, 'cpu-' + locale)
    result.ttfbMs = null; result.ttfbReason = 'pinned CLI writes complete WAV after inference; progress callback is not delivered PCM'
    if (result.code === 0) {
      const bytes = await fs.readFile(wav), parsed = readWav(bytes)
      result.firstAudioMs = performance.now() - started
      result.firstAudioDefinition = 'complete WAV read and PCM validated after CLI close; includes cold model load and inference; no device playback measurement'
      result.wav = { path: wav, ...await hashFile(wav), sampleRate: parsed.sampleRate, durationMs: parsed.durationMs }
      if (!parsed.pcm.some(byte => byte !== 0)) throw Error('silent_audio')
    }
    journal.runs.push(result)
    console.log(JSON.stringify({ locale, code: result.code, firstAudioMs: result.firstAudioMs, wav: result.wav }))
  }
  journal.status = journal.runs.every(row => row.code === 0 && row.processClosed && row.wav) ? 'VERIFIED-REAL-CLI-TTS' : 'FAILED'
  } finally {
    contained(path.dirname(root), root)
    await removeOwned(path.dirname(root), root)
    journal.cleanup = { cacheAndExtractedAssetsRemoved: true, at: new Date().toISOString() }
    await fs.writeFile(path.join(evidence, 'cpu-smoke.json'), JSON.stringify(journal, null, 2))
  }
  await fs.writeFile(path.join(evidence, 'cpu-smoke.json'), JSON.stringify(journal, null, 2))
  console.log(JSON.stringify({ status: journal.status, evidence: path.join(evidence, 'cpu-smoke.json'), timingMs: journal.runs.map(row => row.elapsedMs) }))
  if (journal.status !== 'VERIFIED-REAL-CLI-TTS') process.exitCode = 1
}
try { await main() } catch (error) {
  await fs.mkdir(evidence, { recursive: true })
  await fs.writeFile(path.join(evidence, `cpu-${mode ?? 'unknown'}-failure.json`), JSON.stringify({ at: new Date().toISOString(), command, status: 'FAILED', reason: /^[A-Za-z0-9_-]{1,120}$/.test(error.message) ? error.message : error.code ?? error.name }, null, 2))
  console.error(JSON.stringify({ status: 'FAILED', reason: error.code ?? error.name })); process.exitCode = 1
}

