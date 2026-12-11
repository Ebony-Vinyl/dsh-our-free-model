import { assertKeys, isRecord } from '../contracts.mjs'
import { mediaService } from './index.mjs'
import { mediaFail } from './errors.mjs'

const modelId = value => {
  if (typeof value !== 'string') mediaFail('INVALID_INPUT')
  const id = value.replace(/^ofm_local\//, '')
  if (!/^[a-zA-Z0-9._-]{1,100}$/.test(id)) mediaFail('INVALID_INPUT')
  return id
}
function options(value = {}) {
  assertKeys(value, ['engine', 'seed', 'steps', 'cfg', 'sampler', 'scheduler', 'negative_prompt', 'workflow'])
  const params = Object.fromEntries(['seed', 'steps', 'cfg', 'sampler', 'scheduler'].filter(key => value[key] !== undefined).map(key => [key, value[key]]))
  if (value.negative_prompt !== undefined) params.negative = value.negative_prompt
  return { engineId: value.engine ?? 'sdcpp', ...(value.workflow ? { workflowId: value.workflow } : {}), params }
}
/** B0 mounts this host-only adapter AFTER its existing forwardKey/body fence. */
export function createMediaGateway(module, { imageTimeoutMs = 10 * 60 * 1000, maxBase64ResponseBytes = 64 * 1024 ** 2 } = {}) {
  const service = mediaService(module)
  return {
    async images(body, { signal } = {}) {
      assertKeys(body, ['model', 'prompt', 'n', 'size', 'response_format', 'ofm'])
      const n = body.n ?? 1, size = body.size ?? '1024x1024', format = body.response_format ?? 'b64_json'
      if (!Number.isInteger(n) || n < 1 || n > 4 || typeof size !== 'string' || !/^\d{2,4}x\d{2,4}$/.test(size) || !['b64_json', 'file_path'].includes(format)) mediaFail('INVALID_INPUT')
      const [width, height] = size.split('x').map(Number), config = options(body.ofm)
      const job = await service.generate({ modelId: modelId(body.model), ...config, params: { ...config.params, prompt: body.prompt, batch: n, width, height } }, 'image')
      let timer, abort
      try {
        const terminal = await Promise.race([service.jobs.wait(job.id), new Promise((resolve, reject) => {
          timer = setTimeout(() => reject(Object.assign(new Error('TIMEOUT'), { reason: 'TIMEOUT' })), imageTimeoutMs)
          abort = () => reject(Object.assign(new Error('CANCELLED'), { reason: 'CANCELLED' }))
          signal?.addEventListener('abort', abort, { once: true })
          if (signal?.aborted) abort()
        })])
        if (terminal.state !== 'succeeded' || !Array.isArray(terminal.result?.outputs)) mediaFail(terminal.state === 'cancelled' ? 'CANCELLED' : 'UPSTREAM_ERROR')
        const data = []; let count = 0
        for (const item of terminal.result.outputs) {
          if (format === 'file_path') data.push({ file_path: item.handle }) // opaque hub handle, never an OS path or URL
          else {
            const output = await service.gallery.readArtifact(item.id, signal)
            const encoded = output.bytes.toString('base64')
            if ((count += encoded.length) > maxBase64ResponseBytes) mediaFail('OUTPUT_TOO_LARGE')
            data.push({ b64_json: encoded })
          }
        }
        return { created: Math.floor(Date.now() / 1000), data }
      } catch (error) {
        await service.jobs.cancel(job.id)
        await service.jobs.wait(job.id)
        if (error.reason === 'TIMEOUT') mediaFail('TIMEOUT')
        if (signal?.aborted) mediaFail('CANCELLED')
        throw error
      } finally { clearTimeout(timer); if (abort) signal?.removeEventListener('abort', abort) }
    },
    async videos(body) {
      assertKeys(body, ['model', 'prompt', 'negative', 'width', 'height', 'frames', 'fps', 'seed', 'steps', 'cfg', 'ofm'])
      const config = options(body.ofm), params = { ...config.params }
      for (const key of ['prompt', 'negative', 'width', 'height', 'frames', 'fps', 'seed', 'steps', 'cfg']) if (body[key] !== undefined) params[key] = body[key]
      const job = await service.generate({ modelId: modelId(body.model), ...config, params }, 'video')
      return { id: job.id, object: 'video.job', status: job.state, experimental: true }
    },
  }
}
