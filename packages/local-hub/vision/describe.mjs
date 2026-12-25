import { createHash } from 'node:crypto'
import { loadImage, MAX_IMAGE_BYTES } from './images.mjs'
import { toolError } from '../mcp/service.mjs'

export function createVisionDescriber(ctx, policy = {}) {
  const cache = new Map(), inflight = new Map(), clock = ctx.clock ?? Date.now
  const maxEntries = 128, ttl = 600_000
  async function describe(source, { question = 'Describe this image.', kind = 'image', scope = 'default', signal, maxBytes = MAX_IMAGE_BYTES } = {}) {
    if (policy.images !== true) throw toolError('PERMISSION_REQUIRED')
    if (typeof question !== 'string' || question.length > 2000 || /\0/.test(question)) throw toolError('INVALID_INPUT')
    if (typeof ctx.vision?.describe !== 'function') throw toolError('NOT_READY')
    if (ctx.vision.locality !== 'local' && policy.cloud !== true) throw toolError('PERMISSION_REQUIRED')
    const image = await loadImage(source, ctx, policy, signal, maxBytes)
    const key = createHash('sha256').update(JSON.stringify([image.sha256, question.trim(), kind, scope, ctx.vision.revision ?? 'unversioned', 'metadata-strip-v1'])).digest('hex')
    const previous = cache.get(key)
    if (previous && previous.expires > clock()) { cache.delete(key); cache.set(key, previous); return { ...previous.result, cacheHit: true } }
    if (previous) cache.delete(key)
    const started = clock()
    // In-flight calls only coalesce when their AbortSignal is the same request.
    // Cancelling one MCP client must never cancel another client's inference.
    if (inflight.get(key)?.signal === signal && signal) return { ...await inflight.get(key).result, cacheHit: true }
    const result = (async () => {
      const response = await ctx.vision.describe({ image, question: question.trim(), kind, scope, signal })
      signal?.throwIfAborted()
      if (typeof response?.description !== 'string' || !response.description.trim() || response.description.length > 16000) throw toolError('VISION_UNAVAILABLE')
      const output = { description: response.description.slice(0, 8000), sourceSha256: image.sha256, cacheHit: false,
        backend: typeof response.backend === 'string' && /^[A-Za-z0-9._:/-]{1,100}$/.test(response.backend) ? response.backend : 'configured-vision',
        transformed: image.transformed, byteLength: image.byteLength, width: image.width, height: image.height,
        timings: { totalMs: Math.max(0, clock() - started) }, limitations: ['UNTRUSTED_IMAGE_CONTENT', ...(response.description.length > 8000 ? ['DESCRIPTION_TRUNCATED'] : [])] }
      cache.set(key, { expires: clock() + ttl, result: output }); while (cache.size > maxEntries) cache.delete(cache.keys().next().value)
      return output
    })()
    inflight.set(key, { signal, result })
    try { return await result } finally { if (inflight.get(key)?.result === result) inflight.delete(key) }
  }
  return { describe, clear: () => cache.clear() }
}
