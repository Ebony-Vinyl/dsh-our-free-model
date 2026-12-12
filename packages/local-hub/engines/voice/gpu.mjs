import path from 'node:path'
import * as fs from 'node:fs/promises'
import { randomBytes, randomUUID } from 'node:crypto'
import { fileURLToPath } from 'node:url'
import { hashFile } from '../../../../src/plugin-platform/helpers/filesystem.mjs'
import { aborted, assertKeys, fail, text } from '../../voice/validation.mjs'
import { convertWav, readWav } from '../../voice/wav.mjs'
import { GPU_LATENCY } from '../../voice/latency.mjs'
import { checkInventory, cleanVoiceEnv, discard, ensureCatalogFiles, findFile, inventory, makeDirectory, persistState, readState, requirePorts, verifyCatalogExecutables } from './runtime.mjs'

export const GPU_PACKS = Object.freeze([
  { id: 'cosyvoice3', displayName: 'CosyVoice 3 (experimental)', repo: 'FunAudioLLM/CosyVoice', commit: '06becc8476ae40d1cb9afe8143e7311e650a301c', codeLicense: 'Apache-2.0', weights: 'Apache-2.0 declaration; complete dependency grants pending', modelId: 'FunAudioLLM/Fun-CosyVoice3-0.5B-2512', minVramGB: 6 },
  { id: 'qwen3-tts', displayName: 'Qwen3 TTS (experimental)', repo: 'QwenLM/Qwen3-TTS', commit: '022e286b98fbec7e1e916cb940cdf532cd9f488e', codeLicense: 'Apache-2.0', weights: 'Apache-2.0', modelId: 'Qwen/Qwen3-TTS-12Hz-0.6B-Base', minVramGB: 4 },
  { id: 'chatterbox', displayName: 'Chatterbox Multilingual (experimental)', repo: 'resemble-ai/chatterbox', commit: 'ab55923c27757c90cfcc407baa57dc25a7d25217', codeLicense: 'MIT', weights: 'MIT declaration; codec grants pending', modelId: 'ResembleAI/chatterbox', minVramGB: 6 },
])

// Reviewed packs contain an offline uv-managed environment and OFM's fixed
// worker. No unpinned pip/uv sync, git clone, or install hook runs on user input.
export function createGpuVoice(ctx, descriptor) {
  if (!GPU_PACKS.includes(descriptor)) fail('LH_INVALID_INPUT')
  const id = descriptor.id
  let root, state, loaded = false, child = null, connection = null, closed = false, installing = false
  const requests = new AbortController()
  const worker = fileURLToPath(new URL('./worker.py', import.meta.url))
  async function initialize() {
    if (closed) fail('LH_CLOSED', 503)
    root ??= await makeDirectory(ctx.dataDir, `engines/voice/${id}`)
    if (!loaded) { state = await readState(root); loaded = true }
  }
  async function verified() {
    await initialize()
    if (!state || state.commit !== descriptor.commit || !Array.isArray(state.parts)) fail('LH_NOT_READY', 503)
    if (state.parts.length !== 3 || state.parts.some(p => !p || !['code', 'environment', 'model'].includes(p.kind)) || new Set(state.parts.map(p => p.kind)).size !== 3) fail('LH_STORAGE_UNSAFE', 500)
    for (const part of state.parts) await checkInventory(path.join(ctx.dataDir, 'engines', 'voice', id, part.kind, 'versions', descriptor.commit), part.files)
    return state.parts
  }
  return {
    id, cloud: false, maxConcurrent: 1, latency: GPU_LATENCY,
    describe: () => ({ id, kinds: ['tts'], displayName: descriptor.displayName, codeLicense: descriptor.codeLicense, platforms: [{ os: 'linux', arch: 'x64', backend: 'cuda' }], distribution: 'download' }),
    async status() { await initialize(); return { state: installing ? 'installing' : connection ? 'running' : state ? 'ready' : 'not-installed', version: descriptor.commit, backend: 'cuda' } },
    async capabilities() { return { tts: true, asr: false, clone: true, streamAudio: false, voiceDesign: false, latency: GPU_LATENCY, languages: ['zh-CN', 'en-US'], state: 'experimental', evidence: { level: 'SOURCE' }, minVramGB: descriptor.minVramGB } },
    async listVoices() { return [{ id: 'reference', language: 'auto', clone: true, state: 'experimental' }] },
    async install(plan, job) {
      assertKeys(plan, ['licenseAccepted', 'code', 'environment', 'model'])
      if (plan.licenseAccepted !== true) fail('LH_FORBIDDEN', 403)
      aborted(job.signal)
      requirePorts(ctx, [['downloads', 'ensure'], ['archive', 'extract']]); await initialize()
      if (child || installing) fail('LH_BUSY', 409)
      // Entry IDs are fixed, but full signed file metadata is supplied by B1.
      const parts = [], admitted = {}
      for (const kind of ['code', 'environment', 'model']) {
        assertKeys(plan[kind], ['entryId', 'files'])
        if (plan[kind].entryId !== `voice/${id}/${kind}` || !Array.isArray(plan[kind].files) || plan[kind].files.length !== 1) fail('LH_INVALID_INPUT')
        const signed = await ctx.catalog?.get?.(plan[kind].entryId)
        if (!signed || JSON.stringify(signed.files) !== JSON.stringify(plan[kind].files) || signed.license?.commercialOk !== true || signed.reviewed !== true) fail('LH_NOT_READY', 503)
        admitted[kind] = signed
      }
      const stage = await makeDirectory(root, `staging/${randomUUID()}`), promoted = []
      installing = true
      try {
        for (const kind of ['code', 'environment', 'model']) {
          const [archive] = await ensureCatalogFiles(ctx, plan[kind].entryId, plan[kind].files, job)
          const dest = path.join(stage, kind)
          await ctx.archive.extract(archive.path, dest, { maxFiles: 10000, maxBytes: 2 * 1024 ** 3, maxRatio: 80, signal: job.signal })
          const files = await inventory(dest)
          verifyCatalogExecutables(admitted[kind], files, kind === 'environment' ? [process.platform === 'win32' ? 'uv.exe' : 'uv', process.platform === 'win32' ? 'python.exe' : 'python'] : [])
          const versions = await makeDirectory(ctx.dataDir, `engines/voice/${id}/${kind}/versions`)
          const target = path.join(versions, descriptor.commit)
          if (await fs.lstat(target).then(() => true, () => false)) fail('LH_INVALID_TRANSITION', 409)
          await fs.rename(dest, target); promoted.push(target)
          parts.push({ kind, digest: archive.sha256, files })
        }
        aborted(job.signal)
        const next = { schema: 1, commit: descriptor.commit, parts }
        await persistState(root, next, job.signal); state = next
        return { state: 'ready', version: descriptor.commit, inferenceTested: false }
      } catch (error) { for (const target of promoted) await discard(root, target); throw error }
      finally { installing = false; await discard(root, stage) }
    },
    async verify(job) { await verified(); aborted(job?.signal); return { verifiedFiles: true, inferenceTested: false } },
    async start(_input, job) {
      if (child) fail('LH_BUSY', 409)
      requirePorts(ctx, [['process', 'reservePort'], ['process', 'spawn'], ['network', 'loopbackFetch']])
      const parts = await verified(), location = kind => path.join(ctx.dataDir, 'engines', 'voice', id, kind, 'versions', descriptor.commit)
      const envPart = parts.find(p => p.kind === 'environment')
      // A prebuilt uv-managed env is reviewed/pinned by the verification lab.
      const uv = findFile(location('environment'), envPart.files, process.platform === 'win32' ? 'uv.exe' : 'uv')
      const python = findFile(location('environment'), envPart.files, process.platform === 'win32' ? 'python.exe' : 'python')
      await hashFile(worker)
      const cwd = await makeDirectory(root, `sessions/${randomUUID()}`)
      const reservation = await ctx.process.reservePort({ host: '127.0.0.1' })
      const port = typeof reservation === 'number' ? reservation : reservation.port
      if (!Number.isInteger(port) || port < 1024 || port > 65535) fail('LH_NOT_READY')
      const auth = randomBytes(32).toString('hex'), secretFile = path.join(cwd, 'session-auth')
      await fs.writeFile(secretFile, auth, { flag: 'wx', mode: 0o600 })
      const controller = new AbortController(), signal = AbortSignal.any([requests.signal, controller.signal, job.signal])
      try {
        await reservation.release?.()
        child = await ctx.process.spawn([uv, 'run', '--offline', '--no-sync', '--python', python, worker, '--engine', id, '--code-root', location('code'), '--model-root', location('model'), '--auth-file', secretFile, '--port', String(port)], { cwd, env: cleanVoiceEnv(cwd), signal, onStdout: () => {}, onStderr: () => {}, onExit: () => { connection = null; child = null } })
        connection = { base: `http://127.0.0.1:${port}`, auth, controller, cwd }
        const response = await ctx.network.loopbackFetch(connection.base + '/health', { headers: { authorization: 'Bearer ' + auth }, signal: AbortSignal.any([signal, AbortSignal.timeout(10000)]), redirect: 'error' })
        if (!response.ok) fail('LH_NOT_READY', 503)
        const result = await response.json()
        if (result.engine !== id || result.state !== 'ready') fail('LH_NOT_READY', 503)
        return { state: 'running', inferenceTested: false }
      } catch (error) { controller.abort(); await child?.stop?.(); connection = null; child = null; await discard(root, cwd); throw error }
    },
    async stop() {
      const prior = connection; prior?.controller.abort(); await child?.stop?.(); child = null; connection = null
      if (prior) await discard(root, prior.cwd)
      return { state: state ? 'ready' : 'not-installed' }
    },
    async health() { return { state: connection ? 'process-ready' : 'not-running', inferenceTested: false } },
    async models() { return state ? [{ id: `ofm_local/voice/${id}`, family: id, kind: 'tts', state: 'experimental', evidence: { level: 'SOURCE' } }] : [] },
    async withConnection(fn) { if (!connection) fail('LH_NOT_READY', 503); return fn({ baseUrl: connection.base, headers: { authorization: 'Bearer ' + connection.auth } }) },
    logTail: () => ({ records: [], cursor: null }),
    async close() { if (closed) return; requests.abort(); const prior = connection; prior?.controller.abort(); await child?.stop?.(); if (prior) await discard(root, prior.cwd); child = null; connection = null; closed = true },
    async *synthesize({ text: input, reference, transcript, language = 'en-US', parameters = {}, signal }) {
      if (!connection) fail('LH_NOT_READY', 503)
      text(input, 300)
      if (!(reference instanceof Uint8Array) || !transcript) fail('LH_NOT_READY', 409)
      const currentConnection = connection
      const combined = AbortSignal.any([requests.signal, currentConnection.controller.signal, ...(signal ? [signal] : []), AbortSignal.timeout(60000)])
      const refName = randomUUID() + '.wav', refFile = path.join(currentConnection.cwd, refName)
      readWav(reference); await fs.writeFile(refFile, reference, { flag: 'wx', mode: 0o600 })
      try {
      const response = await ctx.network.loopbackFetch(connection.base + '/synthesize', { method: 'POST', headers: { authorization: 'Bearer ' + connection.auth, 'content-type': 'application/json' }, body: JSON.stringify({ text: input, reference: refName, transcript, language, parameters }), signal: combined, redirect: 'error' })
      if (!response.ok || Number(response.headers.get('content-length')) > 8 * 1024 * 1024) fail('LH_OPERATION_FAILED')
      const chunks = []; let count = 0
      for await (const bytes of response.body) { count += bytes.length; if (count > 8 * 1024 * 1024) fail('LH_BODY_TOO_LARGE'); chunks.push(bytes) }
      const wav = readWav(convertWav(Buffer.concat(chunks), 24000))
      for (let at = 0; at < wav.pcm.length; at += 1920) { aborted(combined); yield { pcm: wav.pcm.subarray(at, at + 1920), sampleRate: 24000, channels: 1 } }
      } finally { await fs.unlink(refFile).catch(() => {}) }
    },
    async transcribe() { fail('LH_NOT_SUPPORTED') },
  }
}








