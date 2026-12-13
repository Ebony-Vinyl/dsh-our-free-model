import { createHash } from 'node:crypto'
import { assertKeys, isRecord } from '../contracts.mjs'
import { requestJson } from './transport.mjs'
import { MediaError, aborted, mediaFail, pause } from './errors.mjs'
import { diskPreflight } from './storage.mjs'

const requestKeys = ['prompt', 'negative', 'width', 'height', 'seed', 'steps', 'cfg', 'sampler', 'scheduler', 'batch', 'strength', 'model', 'initImage', 'maskImage', 'frames', 'fps']
export function normalizeGeneration(input, { kind = 'image' } = {}) {
  assertKeys(input, requestKeys)
  const value = { prompt: '', negative: '', width: kind === 'video' ? 512 : 1024, height: kind === 'video' ? 288 : 1024,
    seed: 42, steps: 20, cfg: 6, sampler: 'euler', scheduler: 'normal', batch: 1, strength: 0.6, ...input }
  for (const key of ['prompt', 'negative']) if (typeof value[key] !== 'string' || value[key].length > 12000 || value[key].includes('\0')) mediaFail('INVALID_INPUT')
  for (const [key, min, max] of [['width', 64, 2048], ['height', 64, 2048], ['steps', 1, 150], ['batch', 1, 4], ['seed', 0, Number.MAX_SAFE_INTEGER]]) {
    if (!Number.isSafeInteger(value[key]) || value[key] < min || value[key] > max) mediaFail('INVALID_INPUT')
  }
  if (value.width % 8 || value.height % 8 || !Number.isFinite(value.cfg) || value.cfg < 0 || value.cfg > 30 || !Number.isFinite(value.strength) || value.strength < 0 || value.strength > 1) mediaFail('INVALID_INPUT')
  for (const key of ['sampler', 'scheduler']) if (typeof value[key] !== 'string' || !/^[a-zA-Z0-9_.-]{1,60}$/.test(value[key])) mediaFail('INVALID_INPUT')
  if (kind === 'video') {
    value.frames ??= 17; value.fps ??= 24
    if (value.batch !== 1 || !Number.isSafeInteger(value.frames) || value.frames < 1 || value.frames > 121 || (value.frames - 1) % 4 || !Number.isSafeInteger(value.fps) || value.fps < 1 || value.fps > 60) mediaFail('INVALID_INPUT')
  } else if (value.frames !== undefined || value.fps !== undefined) mediaFail('INVALID_INPUT')
  return value
}
export function decodeBase64(value, limit = 64 * 1024 * 1024) {
  if (typeof value !== 'string' || value.length > Math.ceil(limit / 3) * 4 + 4) mediaFail('OUTPUT_TOO_LARGE')
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value)) mediaFail('OUTPUT_INVALID')
  const bytes = Buffer.from(value, 'base64')
  if (!bytes.length || bytes.length > limit) mediaFail('OUTPUT_TOO_LARGE')
  return bytes
}
export function nativeRequest(value, mode) {
  const result = {
    prompt: value.prompt, negative_prompt: value.negative, width: value.width, height: value.height,
    seed: value.seed, strength: value.strength,
    sample_params: { sample_method: value.sampler, scheduler: value.scheduler, sample_steps: value.steps, guidance: { txt_cfg: value.cfg } },
    output_format: mode === 'video' ? 'webm' : 'png', preview: 'none',
  }
  if (value.model !== undefined) result.model = structuredClone(value.model)
  if (value.initImage) result.init_image = value.initImage
  if (mode === 'inpaint') result.mask_image = value.maskImage
  if (mode === 'video') { result.video_frames = value.frames; result.fps = value.fps }
  else { result.batch_count = value.batch; result.embed_image_metadata = false }
  return result
}
const safeUpstreamId = value => typeof value === 'string' && /^[a-zA-Z0-9_-]{1,160}$/.test(value)
export function createSdcppClient(engine, { pollMs = 350, timeoutMs = 60 * 60 * 1000, cancelTimeoutMs = 15000, maxArtifactBytes = 64 * 1024 * 1024, dataDir, stopOnCancel = () => engine.stop() } = {}) {
  let capabilities
  const call = (relative, options) => engine.withConnection(connection => requestJson(connection, relative, options))
  async function health(signal) {
    const [caps, options, models] = await Promise.all([call('/sdcpp/v1/capabilities', { signal }), call('/sdapi/v1/options', { signal }), call('/sdapi/v1/sd-models', { signal })])
    capabilities = caps
    return { ready: true, version: typeof caps.version === 'string' ? caps.version.slice(0, 80) : null,
      capabilities: caps, options, models } // private verification capture, never a DTO
  }
  async function modelFiles(signal) {
    const payload = await call('/sdcpp/v1/model-files', { signal })
    if (!Array.isArray(payload.files)) mediaFail('ENGINE_INCOMPATIBLE')
    return payload.files.filter(file => isRecord(file) && typeof file.id === 'string' && typeof file.category === 'string')
      .map(file => ({ id: file.id, category: file.category, name: file.name })) // omit upstream path/root
  }
  async function selectModel(model, signal) {
    if (model === undefined) return undefined
    assertKeys(model, ['recipe', 'models'])
    if (typeof model.recipe !== 'string' || !/^[a-zA-Z0-9_.-]{1,128}$/.test(model.recipe) || !isRecord(model.models) || !Object.keys(model.models).length) mediaFail('INVALID_INPUT')
    const files = await modelFiles(signal), recipes = await call('/sdcpp/v1/recipes', { signal })
    if (!Array.isArray(recipes.recipes) || !recipes.recipes.some(recipe => recipe.id === model.recipe)) mediaFail('MODEL_MISSING')
    const recipe = recipes.recipes.find(item => item.id === model.recipe)
    if (Array.isArray(recipe.slots) && recipe.slots.some(slot => slot.required && !model.models[slot.id]) || Array.isArray(recipe.required_any) && recipe.required_any.some(slots => !slots.some(slot => model.models[slot]))) mediaFail('MODEL_MISSING')
    for (const [slot, id] of Object.entries(model.models)) {
      if (!/^[a-z0-9_]{1,60}$/.test(slot) || typeof id !== 'string' || id.startsWith('/') || /^[a-z]:/i.test(id) || id.includes('..') || id.includes('\\') || !files.some(file => file.id === id)) mediaFail('MODEL_MISSING')
    }
    return structuredClone(model)
  }
  async function cancel(upstreamId) {
    const deadline = Date.now() + cancelTimeoutMs
    try {
      await call(`/sdcpp/v1/jobs/${upstreamId}/cancel`, { method: 'POST', body: {}, timeoutMs: Math.min(cancelTimeoutMs, 10000) })
      while (Date.now() < deadline) {
        const value = await call(`/sdcpp/v1/jobs/${upstreamId}`, { timeoutMs: Math.min(cancelTimeoutMs, 10000), limit: Math.ceil(maxArtifactBytes * 1.4) + 65536 })
        if (['cancelled', 'completed', 'failed'].includes(value.status)) return
        await pause(Math.min(pollMs, 500))
      }
    } catch {}
    // A cancellation must settle only after backend termination or terminal state.
    try { await stopOnCancel() } catch { mediaFail('CANCEL_UNCONFIRMED') }
  }
  async function generate(mode, input, job) {
    const kind = mode === 'video' ? 'video' : 'image', value = normalizeGeneration(input, { kind })
    if (mode !== 'txt2img' && mode !== 'video' && !value.initImage) mediaFail('INVALID_INPUT')
    if (mode === 'inpaint' && !value.maskImage) mediaFail('INVALID_INPUT')
    for (const key of ['initImage', 'maskImage']) if (value[key]) decodeBase64(value[key], 8 * 1024 * 1024)
    aborted(job.signal)
    job.update({ phase: 'preflight' })
    if (dataDir) await diskPreflight(dataDir, kind === 'video' ? 512 * 1024 ** 2 : value.width * value.height * 8 * value.batch)
    value.model = await selectModel(value.model, job.signal)
    const request = nativeRequest(value, mode)
    let upstream
    try { upstream = await call(`/sdcpp/v1/${kind === 'video' ? 'vid_gen' : 'img_gen'}`, { method: 'POST', body: request, signal: job.signal }) }
    catch (error) {
      // POST transport failure is ambiguous; never retry potentially accepted work.
      if (error.reason !== 'QUEUE_FULL' && error.reason !== 'UPSTREAM_AUTH') {
        try { await stopOnCancel() } catch { mediaFail('CANCEL_UNCONFIRMED') }
      }
      throw error
    }
    if (!safeUpstreamId(upstream.id)) { await stopOnCancel(); mediaFail('UPSTREAM_ERROR') }
    job.log('MEDIA_SUBMITTED')
    const deadline = Date.now() + timeoutMs
    try {
      while (Date.now() < deadline) {
        aborted(job.signal)
        const result = await call(`/sdcpp/v1/jobs/${upstream.id}`, { signal: job.signal, limit: Math.ceil(maxArtifactBytes * 1.4) + 65536 })
        if (result.status === 'failed') mediaFail(result.error?.code === 'out_of_memory' ? 'INSUFFICIENT_VRAM' : 'UPSTREAM_ERROR')
        if (result.status === 'cancelled') mediaFail('CANCELLED')
        if (result.status === 'completed') {
          job.update({ phase: 'postprocess', progress: null })
          const items = kind === 'video' ? [result.result] : result.result?.images
          if (!Array.isArray(items) || !items.length || items.length > value.batch) mediaFail('OUTPUT_INVALID')
          let aggregate = 0
          const artifacts = items.map((item, index) => {
            const bytes = decodeBase64(item.b64_json, maxArtifactBytes)
            if ((aggregate += bytes.length) > maxArtifactBytes) mediaFail('OUTPUT_TOO_LARGE')
            return { bytes, mime: kind === 'video' ? item.mime_type : 'image/png', seed: value.seed + index, width: value.width, height: value.height,
              ...(kind === 'video' ? { frames: item.frame_count, fps: item.fps } : {}) }
          })
          return { artifacts, parameters: value, workflowHash: createHash('sha256').update(JSON.stringify(request)).digest('hex') }
        }
        if (!['queued', 'generating', 'running'].includes(result.status)) mediaFail('UPSTREAM_ERROR')
        const progress = result.progress
        const done = Number.isFinite(progress?.completed) && progress.completed >= 0 ? progress.completed : 0
        const total = Number.isFinite(progress?.total) && progress.total >= done ? progress.total : null
        job.update({ phase: ['loading', 'load'].includes(progress?.stage) ? 'load' : 'generate', progress: { done, total, unit: 'step' } })
        await pause(pollMs, job.signal)
      }
      mediaFail('TIMEOUT')
    } catch (error) {
      // Includes schema/transport errors after submission: drain or terminate first.
      await cancel(upstream.id)
      if (job.signal?.aborted) mediaFail('CANCELLED')
      throw error
    }
  }
  return {
    health, modelFiles,
    async models(signal) { const files = await modelFiles(signal); return { checkpoints: files.filter(file => ['checkpoints', 'diffusion_models'].includes(file.category)), vae: files.filter(file => file.category === 'vae'), upscale: files.filter(file => ['upscale_models', 'upscalers'].includes(file.category)) } },
    txt2img: (value, job) => generate('txt2img', value, job), img2img: (value, job) => generate('img2img', value, job),
    inpaint: (value, job) => generate('inpaint', value, job), video: (value, job) => generate('video', value, job),
    async upscale(value, job) {
      // Not a documented standalone native route at R4's source pin. Never silently
      // claim support or execute DGL; opt in only if a future live server advertises it.
      if (!capabilities) await health(job.signal)
      if (!capabilities?.endpoints?.includes('/sdapi/v1/extra-single-image')) mediaFail('ENGINE_INCOMPATIBLE')
      assertKeys(value, ['image', 'upscaler', 'scale'])
      decodeBase64(value.image, 8 * 1024 * 1024)
      if (![2, 4].includes(value.scale) || typeof value.upscaler !== 'string') mediaFail('INVALID_INPUT')
      const available = await call('/sdapi/v1/upscalers', { signal: job.signal })
      if (!Array.isArray(available) || !available.some(item => item.name === value.upscaler)) mediaFail('MODEL_MISSING')
      const result = await call('/sdapi/v1/extra-single-image', { method: 'POST', body: { image: value.image, upscaler_1: value.upscaler, upscaling_resize: value.scale }, signal: job.signal, limit: Math.ceil(maxArtifactBytes * 1.4) })
      return { artifacts: [{ bytes: decodeBase64(result.image, maxArtifactBytes), mime: 'image/png' }], parameters: { scale: value.scale }, workflowHash: createHash('sha256').update('sdcpp-upscale-v1').digest('hex') }
    },
  }
}
