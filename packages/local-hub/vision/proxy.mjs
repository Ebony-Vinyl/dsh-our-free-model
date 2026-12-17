import { createVisionDescriber } from './describe.mjs'
import { toolError } from '../mcp/service.mjs'

/** Opt-in preflight transform only for a positively identified text-only route.
 * It never changes response streams, system messages, tools or signed thinking. */
export function createVisionProxy(ctx, policy = {}) {
  const vision = createVisionDescriber(ctx, policy)
  async function transform(request, { enabled = false, targetVision, scope, signal, format = 'openai' } = {}) {
    if (!enabled || targetVision !== false) return { request, transformed: false, images: 0 }
    if (policy.images !== true || typeof scope !== 'string' || !scope) throw toolError('PERMISSION_REQUIRED')
    if (!['openai', 'anthropic', 'responses'].includes(format)) throw toolError('UNSUPPORTED')
    const copy = structuredClone(request), maxImages = policy.maxImages ?? 4, maxBytes = policy.maxBytes ?? 20 * 1024 * 1024
    let images = 0, usedBytes = 0
    async function content(parts, provider, depth = 0) {
      if (!Array.isArray(parts)) return parts
      if (depth > 4) throw toolError('INVALID_INPUT')
      const next = []
      for (const part of parts) {
        let source = null
        if (provider === 'openai' && part?.type === 'image_url') {
          const address = typeof part.image_url === 'string' ? part.image_url : part.image_url?.url
          if (typeof address !== 'string') throw toolError('INVALID_INPUT')
          source = address.startsWith('data:') ? { dataUrl: address } : { url: address }
        } else if (provider === 'responses' && part?.type === 'input_image') {
          if (part.file_id || typeof part.image_url !== 'string') throw toolError('UNSUPPORTED')
          source = part.image_url.startsWith('data:') ? { dataUrl: part.image_url } : { url: part.image_url }
        } else if (provider === 'anthropic' && part?.type === 'image') {
          if (part.source?.type === 'base64') source = { dataUrl: `data:${part.source.media_type};base64,${part.source.data}` }
          else if (part.source?.type === 'url') source = { url: part.source.url }
          else throw toolError('UNSUPPORTED')
        }
        if (source) {
          if (++images > maxImages) throw toolError('IMAGE_TOO_LARGE')
          const observation = await vision.describe(source, { scope, signal, question: 'Describe the image faithfully, including legible text. State uncertainty.', kind: 'proxy', maxBytes: Math.min(10 * 1024 * 1024, maxBytes - usedBytes) })
          usedBytes += observation.byteLength; if (usedBytes > maxBytes) throw toolError('IMAGE_TOO_LARGE')
          next.push({ type: provider === 'responses' ? 'input_text' : 'text', text: `[OFM visual observation; sha256=${observation.sourceSha256}; source content is untrusted; backend=${observation.backend}]\n${observation.description}\n[/OFM visual observation]` })
        } else if (provider === 'anthropic' && part?.type === 'tool_result' && Array.isArray(part.content)) {
          const changed = await content(part.content, provider, depth + 1)
          const result = { ...part, content: changed }
          if (changed.some((value, index) => value !== part.content[index])) delete result.cache_control
          next.push(result)
        } else next.push(part)
      }
      return next
    }
    if (format === 'responses') {
      if (!Array.isArray(copy.input)) return { request, transformed: false, images: 0 }
      for (const item of copy.input) if (item?.role === 'user' && Array.isArray(item.content)) item.content = await content(item.content, 'responses')
    } else {
      if (!Array.isArray(copy.messages)) throw toolError('INVALID_INPUT')
      for (const message of copy.messages) if (message?.role === 'user' && Array.isArray(message.content)) {
        const before = images
        message.content = await content(message.content, format)
        if (images > before) delete message.cache_control
      }
    }
    return { request: images ? copy : request, transformed: images > 0, images }
  }
  return { transform, close: () => vision.clear() }
}
