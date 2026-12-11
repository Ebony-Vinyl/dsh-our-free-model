import { randomUUID } from 'node:crypto'
import { assertKeys, isRecord } from '../contracts.mjs'
import { createMediaEngine } from '../engines/media/index.mjs'
import { MEDIA_RELEASES } from '../engines/media/descriptors.mjs'
import { MEDIA_MODELS } from './models.mjs'
import { createSdcppClient, decodeBase64 } from './sdcpp.mjs'
import { createComfyClient } from './comfy/client.mjs'
import { createComfyRunner } from './comfy/runner.mjs'
import { WORKFLOW_SCHEMAS, prepareWorkflow } from './comfy/workflows.mjs'
import { createMediaGallery } from './gallery.mjs'
import { createMediaJobs } from './jobs.mjs'
import { mediaFail } from './errors.mjs'

const services = new WeakMap()
export function mediaService(module) { const value = services.get(module); if (!value) mediaFail('HOST_PORT_MISSING'); return value }
const requestKeys = ['engineId', 'modelId', 'workflowId', 'params', 'inputId', 'maskId']
const defaultWorkflow = { 'sdxl-base-1.0': 'sdxl-txt2img', 'flux1-schnell': 'flux-schnell-txt2img', 'wan21-t2v-1p3b': 'wan21-1p3b-txt2vid', 'wan22-ti2v-5b': 'wan22-5b-txt2vid' }

export async function createMediaModule(ctx, options = {}) {
  const engines = options.engines ?? new Map(['sdcpp', 'comfyui'].map(id => [id, createMediaEngine(ctx, id, options.engineOptions)]))
  const gallery = options.gallery ?? createMediaGallery({ dataDir: ctx.dataDir, clock: ctx.clock, ...options.galleryOptions })
  const light = options.lightClient ?? createSdcppClient(engines.get('sdcpp'), { dataDir: ctx.dataDir })
  const pro = options.proClient ?? createComfyClient(engines.get('comfyui'))
  const runner = options.proRunner ?? createComfyRunner(pro, { stopOnCancel: () => engines.get('comfyui').stop() })
  const resolveModel = options.resolveModel ?? (ctx.catalog?.resolveModel ? input => ctx.catalog.resolveModel(input) : null)
  let closed = false
  async function normalized(input, kind) {
    assertKeys(input, requestKeys)
    const { engineId = 'sdcpp', modelId, workflowId = defaultWorkflow[modelId], params = {}, inputId, maskId } = input
    const model = MEDIA_MODELS.find(item => item.id === modelId), schema = WORKFLOW_SCHEMAS.find(item => item.id === workflowId)
    if (!engines.has(engineId) || !model || !model.engineIds.includes(engineId) || !schema || schema.kind !== kind || schema.modelId !== modelId || !isRecord(params)) mediaFail('INVALID_INPUT')
    const publicKeys = Object.entries(schema.inputs).filter(([, spec]) => !spec.modelFile).map(([key]) => key).filter(key => !['inputImage', 'maskImage'].includes(key))
    if (Object.keys(params).some(key => !publicKeys.includes(key))) mediaFail('INVALID_INPUT')
    if (schema.inputs.inputImage && !inputId || schema.inputs.maskImage && !maskId || !schema.inputs.inputImage && inputId || !schema.inputs.maskImage && maskId) mediaFail('INVALID_INPUT')
    if (engineId === 'sdcpp' && workflowId.startsWith('ltx')) mediaFail('ENGINE_INCOMPATIBLE')
    for (const id of [inputId, maskId]) if (id !== undefined) { const item = await gallery.get(id); if (item.kind !== 'image') mediaFail('INVALID_INPUT') }
    if (typeof resolveModel !== 'function') mediaFail('HOST_PORT_MISSING')
    const resolved = await resolveModel({ modelId, engineId })
    if (!resolved?.trusted || resolved.bindings?.engineId !== engineId || !isRecord(resolved.bindings.component) || !Array.isArray(resolved.files) || !resolved.files.length || resolved.files.some(file => !/^[a-f0-9]{64}$/.test(file.sha256) || !Number.isSafeInteger(file.size) || file.size < 1)) mediaFail('MODEL_MISSING')
    if (engineId === 'comfyui') {
      for (const [key, spec] of Object.entries(schema.inputs)) if (spec.modelFile && typeof resolved.bindings.component[key] !== 'string') mediaFail('MODEL_MISSING')
    } else if (typeof resolved.bindings.component.recipe !== 'string' || !isRecord(resolved.bindings.component.models) || !Object.keys(resolved.bindings.component.models).length) mediaFail('MODEL_MISSING')
    return { kind, engineId, modelId, workflowId, params: structuredClone(params), ...(inputId ? { inputId } : {}), ...(maskId ? { maskId } : {}),
      bindings: structuredClone(resolved.bindings), componentSha256: resolved.files.map(file => file.sha256), minimumVramBytes: model.minVramGB * 1024 ** 3 }
  }
  async function execute(request, job) {
    const params = { ...(request.bindings.params ?? {}), ...request.params }, schema = WORKFLOW_SCHEMAS.find(value => value.id === request.workflowId)
    if (request.engineId === 'comfyui') {
      const objectInfo = await pro.objectInfo(job.signal)
      if (request.inputId) { const image = await gallery.readArtifact(request.inputId, job.signal); params.inputImage = await pro.upload(image.bytes, image.mime, job.signal) }
      if (request.maskId) { const image = await gallery.readArtifact(request.maskId, job.signal); params.maskImage = await pro.upload(image.bytes, image.mime, job.signal) }
      for (const [name, value] of Object.entries(request.bindings.component)) {
        if (!schema.inputs[name]?.modelFile) mediaFail('MODEL_MISSING')
        params[name] = value
      }
      return runner.run(await prepareWorkflow(request.workflowId, params, objectInfo, { outputId: randomUUID() }), job)
    }
    const values = Object.fromEntries(Object.entries(schema.inputs).filter(([name, spec]) => !spec.modelFile && !['inputImage', 'maskImage'].includes(name)).map(([name, spec]) => [name, spec.default]))
    Object.assign(values, params, { model: request.bindings.component })
    if (request.inputId) values.initImage = (await gallery.readArtifact(request.inputId, job.signal)).bytes.toString('base64')
    if (request.maskId) values.maskImage = (await gallery.readArtifact(request.maskId, job.signal)).bytes.toString('base64')
    if (request.workflowId.includes('upscale')) {
      // Current Light binary does not advertise this; native client reports the
      // precise unsupported capability instead of silently using an image job.
      const image = await gallery.readArtifact(request.inputId, job.signal)
      return light.upscale({ image: image.bytes.toString('base64'), upscaler: request.bindings.component.upscaler, scale: 4 }, job)
    }
    return request.kind === 'video' ? light.video(values, job) : request.workflowId.includes('inpaint') ? light.inpaint(values, job)
      : request.workflowId.includes('img2img') ? light.img2img(values, job) : light.txt2img(values, job)
  }
  const queue = createMediaJobs(ctx, { engines, gallery, execute, ...options.queueOptions })
  async function generate(input, kind) { if (closed) mediaFail('CLOSED'); return queue.submit(await normalized(input, kind)) }
  const routes = [
    { method: 'GET', path: '/media/models', handle: () => ({ models: structuredClone(MEDIA_MODELS) }) },
    { method: 'GET', path: '/media/workflows', handle: () => ({ workflows: WORKFLOW_SCHEMAS.map(({ id, kind, modelId, state, inputs, modelFiles, sha256 }) => ({ id, kind, modelId, state, inputs, modelFiles, sha256 })) }) },
    { method: 'GET', path: '/media/status', handle: async () => ({ experimental: true, queue: queue.snapshot(), engines: await Promise.all([...engines].map(async ([id, engine]) => ({ id, ...await engine.status() }))) }) },
    { method: 'GET', path: '/engines/media', handle: async () => ({ engines: await Promise.all([...engines.values()].map(async engine => ({ descriptor: engine.describe(), status: await engine.status() }))), releases: MEDIA_RELEASES.map(({ id, engineId, backend, version, files, unavailableReason, format }) => ({ id, engineId, backend, version: version ?? null, size: files.reduce((sum, file) => sum + file.size, 0), experimental: true, unavailableReason: unavailableReason ?? (format === '7z' ? 'UNSUPPORTED_7Z' : null) })) }) },
    { method: 'GET', path: '/engines/media/:id/models', handle: async ({ params, signal }) => {
      const engine = engines.get(params.id)
      if (!engine) mediaFail('INVALID_INPUT')
      return { models: await engine.models(signal) }
    } },
    { method: 'POST', path: '/media/images', bodyKeys: requestKeys, handle: async ({ body }) => ({ job: await generate(body, 'image') }) },
    { method: 'POST', path: '/media/videos', bodyKeys: requestKeys, handle: async ({ body }) => ({ job: await generate(body, 'video') }) },
    { method: 'POST', path: '/media/jobs/:id/retry', bodyKeys: [], handle: async ({ params }) => ({ job: await queue.retry(params.id) }) },
    { method: 'GET', path: '/media/gallery', handle: ({ query }) => gallery.list({ limit: Number(query?.get?.('limit') ?? 60), offset: Number(query?.get?.('offset') ?? 0), ...(query?.get?.('kind') ? { kind: query.get('kind') } : {}) }) },
    { method: 'POST', path: '/media/gallery/import', bodyKeys: ['b64', 'mime'], maxBodyBytes: 1024 * 1024, handle: async ({ body, signal }) => {
      if (!['image/png', 'image/jpeg', 'image/webp'].includes(body.mime)) mediaFail('INVALID_INPUT')
      return { item: await gallery.save({ bytes: decodeBase64(body.b64, 750 * 1024), mime: body.mime }, {}, signal) }
    } },
    { method: 'GET', path: '/media/gallery/:id', handle: async ({ params }) => ({ item: await gallery.get(params.id) }) },
    { method: 'POST', path: '/media/gallery/:id/delete', bodyKeys: [], handle: ({ params }) => gallery.delete(params.id) },
    { method: 'GET', path: '/media/gallery/:id/file', handle: async ({ params, res, signal }) => {
      const value = await gallery.readArtifact(params.id, signal)
      res.writeHead(200, { 'content-type': value.mime, 'content-length': value.bytes.length, 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-disposition': 'inline' })
      res.end(value.bytes)
    } },
  ]
  for (const action of ['install', 'verify', 'start', 'stop']) routes.push({ method: 'POST', path: `/engines/media/:id/${action}`, bodyKeys: action === 'install' ? ['entryId'] : [],
    handle: ({ params, body }) => {
      const engine = engines.get(params.id)
      if (!engine) mediaFail('INVALID_INPUT')
      return { job: ctx.jobs.run({ kind: `media.engine.${action}`, phase: 'preflight' }, job => action === 'install' || action === 'start' ? engine[action](body, job) : engine[action](job)) }
    } })
  const module = {
    id: 'media', routes, engines: [...engines.values()],
    capabilities: ['images.generate', 'images.edit', 'images.inpaint', 'images.upscale', 'videos.generate'].map(id => ({ id: `media.${id}`, state: 'experimental', evidence: { level: 'SOURCE' } })),
    snapshot: async () => ({ experimental: true, queue: queue.snapshot(), models: MEDIA_MODELS.length, workflows: WORKFLOW_SCHEMAS.length }),
    async close() { if (closed) return; closed = true; await queue.close(); const result = await Promise.allSettled([...engines.values()].map(engine => engine.close())); if (result.some(item => item.status === 'rejected')) mediaFail('ENGINE_CRASHED') },
  }
  services.set(module, { generate, queue, gallery, jobs: ctx.jobs })
  return module
}
