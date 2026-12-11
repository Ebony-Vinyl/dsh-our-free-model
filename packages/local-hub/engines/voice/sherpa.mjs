import path from 'node:path'
import * as fs from 'node:fs/promises'
import { randomUUID } from 'node:crypto'
import { aborted, assertKeys, fail, number, text } from '../../voice/validation.mjs'
import { convertWav, readWav } from '../../voice/wav.mjs'
import { VOICE_CATALOG_CANDIDATES, SHERPA_VERSION } from './catalog.mjs'
import { CPU_OFFLINE_LATENCY } from '../../voice/latency.mjs'
import { checkInventory, discard, ensureCatalogFiles, findFile, inventory, makeDirectory, persistState, readState, requirePorts, runOwned, verifyCatalogExecutables } from './runtime.mjs'

export const SHERPA_DESCRIPTOR = Object.freeze({ id: 'sherpa-onnx-cpu', kinds: ['tts', 'asr'], displayName: 'sherpa-onnx CPU voice pack', codeLicense: 'Apache-2.0 (dependency grants per catalog)', platforms: [{ os: 'win32', arch: 'x64', backend: 'cpu' }], distribution: 'download' })

export function createSherpaVoice(ctx, { modelRoot = null } = {}) {
  let root, state = null, current = 'not-installed', errorCode = null, closed = false, busy = false, loaded = false
  const active = new Set(), requests = new AbortController()
  const candidate = wanted => VOICE_CATALOG_CANDIDATES.find(row => row.id === wanted)
  if (modelRoot) fail('LH_NOT_READY', 503) // model-root relocation is B1 authority
  async function initialize() {
    if (closed) fail('LH_CLOSED', 503)
    if (!root) root = await makeDirectory(ctx.dataDir, 'engines/voice/sherpa-onnx-1.12.17-win-x64')
    if (!loaded) { state = await readState(root); current = state ? 'ready' : 'not-installed'; loaded = true }
    return root
  }
  async function verifyFiles() {
    await initialize()
    if (!state || state.schema !== 1 || state.version !== SHERPA_VERSION || !Array.isArray(state.runtimeFiles) || !Array.isArray(state.modelFiles)) fail('LH_NOT_READY', 409)
    const runtime = path.join(root, 'versions', state.version)
    const model = path.join(ctx.dataDir, 'engines', 'voice', 'kokoro-int8-multi-lang-v1_0', 'versions', 'v1_0')
    await checkInventory(runtime, state.runtimeFiles); await checkInventory(model, state.modelFiles)
    const optional = {}
    for (const [kind, pack] of Object.entries(state.optional ?? {})) {
      const expectedEntry = kind === 'asr' ? 'voice/whisper-tiny-multilingual' : kind === 'vad' ? 'voice/silero-vad' : null
      const expectedVersion = kind === 'asr' ? 'tiny' : 'onnx-v1'
      if (!expectedEntry || pack.entryId !== expectedEntry || pack.version !== expectedVersion) fail('LH_STORAGE_UNSAFE', 500)
      const folder = path.join(ctx.dataDir, 'engines', ...expectedEntry.split('/'), 'versions', expectedVersion)
      await checkInventory(folder, pack.files); optional[kind] = { folder, ...pack }
    }
    return { runtime, model, optional }
  }
  async function execute(args, { signal, timeoutMs = 60000 } = {}) {
    aborted(signal)
    if (busy || current === 'installing') fail('LH_BUSY', 429)
    busy = true
    const controller = new AbortController(); active.add(controller)
    const combined = AbortSignal.any([controller.signal, requests.signal, ...(ctx.signal ? [ctx.signal] : []), ...(signal ? [signal] : [])])
    let work
    try {
      const location = await verifyFiles()
      work = await makeDirectory(root, `requests/${randomUUID()}`)
      return await args(location, work, combined, timeoutMs)
    } finally { if (work) await discard(root, work); active.delete(controller); busy = false }
  }
  return {
    id: 'sherpa-onnx-cpu', cloud: false, maxConcurrent: 1, latency: CPU_OFFLINE_LATENCY,
    describe: () => SHERPA_DESCRIPTOR,
    async status() { await initialize(); return { state: current, ...(state ? { version: state.version } : {}), backend: 'cpu', ...(errorCode ? { errorCode } : {}) } },
    async capabilities() { return { tts: true, speeds: [1], asr: false, clone: false, streamAudio: false, transport: 'sentence-buffered-cli', latency: CPU_OFFLINE_LATENCY, languages: ['zh-CN', 'en-US'], reference: null, maxTextChars: 300, evidence: { level: 'TESTED' }, state: 'experimental' } },
    async listVoices() { return [{ id: 'kokoro-0', language: 'en-US', clone: false }, { id: 'kokoro-46', language: 'zh-CN', clone: false }].map(row => ({ ...row, state: 'experimental', evidence: { level: 'SOURCE' } })) },
    async install(plan, job) {
      assertKeys(plan, ['runtimeEntryId', 'ttsEntryId', 'licenseAccepted', 'asrEntryId', 'vadEntryId'])
      if (plan.licenseAccepted !== true || plan.runtimeEntryId !== VOICE_CATALOG_CANDIDATES[0].id || plan.ttsEntryId !== VOICE_CATALOG_CANDIDATES[1].id) fail('LH_INVALID_INPUT')
      aborted(job.signal)
      requirePorts(ctx, [['downloads', 'ensure'], ['archive', 'extract']]); await initialize()
      if (busy || current === 'installing') fail('LH_BUSY', 429)
      if ((ctx.platform ?? process.platform) !== 'win32' || (ctx.arch ?? process.arch) !== 'x64') fail('LH_NOT_SUPPORTED')
      current = 'installing'
      let stage, installedRuntime, installedModel; const optionalOwned = []
      try {
        stage = await makeDirectory(root, `staging/${randomUUID()}`)
        const runtimeSpec = candidate(plan.runtimeEntryId), modelSpec = candidate(plan.ttsEntryId)
        const admittedRuntime = await ctx.catalog?.get?.(runtimeSpec.id), admittedModel = await ctx.catalog?.get?.(modelSpec.id)
        if (!admittedRuntime || !admittedModel || admittedRuntime.reviewed !== true || admittedModel.reviewed !== true) fail('LH_NOT_READY', 503)
        job.update({ phase: 'download' })
        const [runtimeArchive] = await ensureCatalogFiles(ctx, runtimeSpec.id, runtimeSpec.files, job)
        const [modelArchive] = await ensureCatalogFiles(ctx, modelSpec.id, modelSpec.files, job)
        const runtimeStage = path.join(stage, 'runtime'), modelStage = path.join(stage, 'model')
        job.update({ phase: 'extract' })
        await ctx.archive.extract(runtimeArchive.path, runtimeStage, { maxFiles: 10000, maxBytes: 600 * 1024 * 1024, maxRatio: 50, signal: job.signal })
        await ctx.archive.extract(modelArchive.path, modelStage, { maxFiles: 10000, maxBytes: 600 * 1024 * 1024, maxRatio: 50, signal: job.signal })
        aborted(job.signal)
        const runtimeFiles = await inventory(runtimeStage), modelFiles = await inventory(modelStage)
        verifyCatalogExecutables(admittedRuntime, runtimeFiles, ['sherpa-onnx-offline-tts.exe', ...(plan.asrEntryId ? ['sherpa-onnx-offline.exe'] : [])])
        verifyCatalogExecutables(admittedModel, modelFiles)
        findFile(runtimeStage, runtimeFiles, 'sherpa-onnx-offline-tts.exe')
        findFile(modelStage, modelFiles, 'model.int8.onnx')
        // The signed catalog/downloader must separately admit code/data licenses.
        // No bundled downloads and no automatic ASR with a missing digest.
        const versions = await makeDirectory(root, 'versions')
        const models = await makeDirectory(ctx.dataDir, 'engines/voice/kokoro-int8-multi-lang-v1_0/versions')
        const runtimeTarget = path.join(versions, SHERPA_VERSION), modelTarget = path.join(models, 'v1_0')
        if (await fs.lstat(runtimeTarget).then(() => true, () => false) || await fs.lstat(modelTarget).then(() => true, () => false)) fail('LH_INVALID_TRANSITION', 409)
        await fs.rename(runtimeStage, runtimeTarget); installedRuntime = runtimeTarget
        await fs.rename(modelStage, modelTarget); installedModel = modelTarget
        aborted(job.signal)
        const optional = {}
        for (const [kind, entryId] of [['asr', plan.asrEntryId], ['vad', plan.vadEntryId]]) {
          if (!entryId) continue
          if (entryId !== (kind === 'asr' ? 'voice/whisper-tiny-multilingual' : 'voice/silero-vad')) fail('LH_INVALID_INPUT')
          const signed = await ctx.catalog?.get?.(entryId)
          if (!signed || signed.license?.commercialOk !== true || signed.reviewed !== true) fail('LH_NOT_READY', 503)
          const downloads = await ensureCatalogFiles(ctx, entryId, signed.files, job)
          if (downloads.length !== 1) fail('LH_NOT_READY')
          const version = kind === 'asr' ? 'tiny' : 'onnx-v1'
          const folder = await makeDirectory(ctx.dataDir, `engines/${entryId}/versions`)
          const dest = path.join(folder, version)
          if (await fs.lstat(dest).then(() => true, () => false)) fail('LH_INVALID_TRANSITION', 409)
          optionalOwned.push(dest)
          if (kind === 'asr') await ctx.archive.extract(downloads[0].path, dest, { maxFiles: 10000, maxBytes: 500 * 1024 * 1024, maxRatio: 50, signal: job.signal })
          else { await fs.mkdir(dest, { mode: 0o700 }); await fs.copyFile(downloads[0].path, path.join(dest, 'silero_vad.onnx'), 1) }
          const files = await inventory(dest)
          verifyCatalogExecutables(signed, files)
          if (kind === 'asr') { findFile(dest, files, 'tiny-encoder.int8.onnx'); findFile(dest, files, 'tiny-decoder.int8.onnx'); findFile(dest, files, 'tiny-tokens.txt') }
          optional[kind] = { entryId, version, digest: downloads[0].sha256, files }
        }
        const next = { schema: 1, version: SHERPA_VERSION, modelDigest: modelArchive.sha256, runtimeFiles, modelFiles, optional, asr: Boolean(optional.asr), evidence: 'SOURCE' }
        await persistState(root, next, job.signal); state = next; current = 'ready'; errorCode = null
        return { state: 'ready', version: SHERPA_VERSION, inferenceTested: false }
      } catch (error) {
        for (const folder of optionalOwned) await discard(ctx.dataDir, folder).catch(() => {})
        if (installedRuntime) await discard(root, installedRuntime).catch(() => {})
        if (installedModel) await discard(ctx.dataDir, installedModel).catch(() => {})
        current = state ? 'ready' : 'error'; errorCode = 'LH_OPERATION_FAILED'; throw error
      } finally { if (stage) await discard(root, stage) }
    },
    async verify(job) { job?.update({ phase: 'verify' }); await verifyFiles(); aborted(job?.signal); return { verifiedFiles: true, inferenceTested: false } },
    async start(_request, job) {
      await verifyFiles()
      await execute(async ({ runtime }, work, signal) => {
        const exe = findFile(runtime, state.runtimeFiles, 'sherpa-onnx-offline-tts.exe')
        // CLI --help is a health probe, not model inference proof.
        await runOwned(ctx, exe, ['--help'], { cwd: work, signal, timeoutMs: 10000 })
      }, { signal: job?.signal })
      current = 'running'; return { state: current, version: SHERPA_VERSION }
    },
    async stop() { for (const controller of active) controller.abort(); current = state ? 'ready' : 'not-installed'; return { state: current } },
    async health() { await verifyFiles(); return { state: 'ready', version: SHERPA_VERSION, inferenceTested: false } },
    async models() { await initialize(); return state ? [{ id: 'ofm_local/voice/kokoro', family: 'kokoro', kind: 'tts', state: 'experimental', evidence: { level: 'SOURCE' } }] : [] },
    async withConnection() { fail('LH_NOT_SUPPORTED') }, logTail: () => ({ records: [], cursor: null }),
    async close() { if (closed) return; requests.abort(); for (const controller of active) controller.abort(); closed = true },
    async *synthesize({ text: input, voice = 'kokoro-0', speed = 1, signal }) {
      text(input, 300); number(speed, 0.5, 2)
      if (speed !== 1) fail('LH_NOT_SUPPORTED') // pinned CLI hard-codes Generate(..., speed=1.0)
      if (!/^kokoro-(?:0|46)$/.test(voice)) fail('LH_NOT_SUPPORTED')
      const bytes = await execute(async ({ runtime, model }, work, combined) => {
        const executable = findFile(runtime, state.runtimeFiles, 'sherpa-onnx-offline-tts.exe')
        const output = path.join(work, 'output.wav')
        const sid = voice.slice('kokoro-'.length)
        const modelFile = findFile(model, state.modelFiles, 'model.int8.onnx')
        const dataDirectory = path.join(path.dirname(modelFile), 'espeak-ng-data')
        if (!state.modelFiles.some(row => row.name.startsWith(path.relative(model, dataDirectory).split(path.sep).join('/') + '/'))) fail('LH_NOT_READY', 503)
        const flags = [`--kokoro-model=${modelFile}`, `--kokoro-voices=${findFile(model, state.modelFiles, 'voices.bin')}`, `--kokoro-tokens=${findFile(model, state.modelFiles, 'tokens.txt')}`, `--kokoro-data-dir=${dataDirectory}`, `--kokoro-lexicon=${findFile(model, state.modelFiles, 'lexicon-us-en.txt')},${findFile(model, state.modelFiles, 'lexicon-zh.txt')}`, '--num-threads=2', `--sid=${sid}`, `--output-filename=${output}`, input]
        await runOwned(ctx, executable, flags, { cwd: work, signal: combined, timeoutMs: CPU_OFFLINE_LATENCY.firstChunkBudgetMs })
        const result = await fs.readFile(output); readWav(result); return convertWav(result, 24000)
      }, { signal })
      const wav = readWav(bytes)
      for (let offset = 0; offset < wav.pcm.length; offset += 1920) { aborted(signal); yield { pcm: wav.pcm.subarray(offset, offset + 1920), sampleRate: 24000, channels: 1 } }
    },
    async transcribe({ audio, format = 'wav', language = 'en-US', signal }) {
      if (format !== 'wav' || !['en-US', 'en', 'zh-CN', 'zh', 'auto'].includes(language)) fail('LH_NOT_SUPPORTED')
      const parsed = readWav(audio, { maxSeconds: 60 })
      if (parsed.sampleRate !== 16000 || parsed.channels !== 1) fail('LH_INVALID_INPUT')
      return execute(async ({ runtime, optional }, work, combined) => {
        if (!optional.asr) fail('LH_NOT_READY', 503)
        const executable = findFile(runtime, state.runtimeFiles, 'sherpa-onnx-offline.exe')
        const input = path.join(work, 'input.wav'); await fs.writeFile(input, audio, { flag: 'wx', mode: 0o600 })
        const asr = optional.asr, lang = language.startsWith('zh') ? 'zh' : language === 'auto' ? 'auto' : 'en'
        const argv = [`--whisper-encoder=${findFile(asr.folder, asr.files, 'tiny-encoder.int8.onnx')}`, `--whisper-decoder=${findFile(asr.folder, asr.files, 'tiny-decoder.int8.onnx')}`, `--whisper-tokens=${findFile(asr.folder, asr.files, 'tiny-tokens.txt')}`, `--whisper-language=${lang}`, '--whisper-task=transcribe', '--num-threads=2', input]
        const { output } = await runOwned(ctx, executable, argv, { cwd: work, signal: combined, timeoutMs: 60000 })
        // Parse only the documented explicit JSON result, never stderr/path logs.
        const result = output.split(/\r?\n/).map(line => { try { return JSON.parse(line) } catch { return null } }).find(row => typeof row?.text === 'string')
        if (!result) fail('LH_NOT_SUPPORTED')
        return { text: text(result.text, 16000, true) }
      }, { signal })
    },
  }
}








