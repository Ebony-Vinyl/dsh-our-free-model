import { RESOURCE_RESPONSE } from './candidate-operations.mjs'
import { createCandidatePagesBridge } from './candidate-pages.mjs'

const pageBridges = new WeakMap()
function pagesFor(candidate) {
  let bridge = pageBridges.get(candidate)
  if (!bridge) {
    bridge = createCandidatePagesBridge({ candidate }); pageBridges.set(candidate, bridge)
    candidate.onClose?.(() => bridge.dispose())
  }
  return bridge
}
export const isCandidatePageResource = action => /^pages\/assets\/[a-f0-9]{64}\/[A-Za-z0-9._@+/-]+$/.test(action)

function writable(res, signal) {
  if (signal.aborted || res.destroyed) return Promise.resolve()
  return new Promise(resolve => {
    const done = () => { res.removeListener('drain', done); res.removeListener('close', done); signal.removeEventListener('abort', done); resolve() }
    res.once('drain', done); res.once('close', done); signal.addEventListener('abort', done, { once: true })
  })
}

// Both hosts call this only after their existing local owner admission fence.
// No raw authority/transport/worker objects are accepted in a JSON request.
export async function serveCandidateRpc(candidatePromise, req, res, action) {
  const send = (status, value) => { const text = JSON.stringify(value); res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' }); res.end(text) }
  if (!candidatePromise) return send(503, { error: 'NATIVE_CANDIDATE_NOT_ENABLED' })
  const controller = new AbortController(), abort = () => controller.abort()
  req.once('aborted', abort); res.once('close', abort)
  let stream, candidate
  try {
    candidate = await candidatePromise
    if (['GET', 'HEAD'].includes(req.method) && isCandidatePageResource(action)) {
      const [, , ticket, ...parts] = action.split('/')
      return await pagesFor(candidate).serveResource(req, res, ticket, parts.join('/'))
    }
    if (action === 'mcp') return await candidate.serveMcp(req, res)
    if (req.method === 'GET' && action === 'status') return send(200, candidate.status())
    const pageAction = /^pages\/(open|rpc|close)$/.exec(action)?.[1]
    if (req.method !== 'POST' || action !== 'rpc' && !pageAction) return send(404, { error: 'NATIVE_CANDIDATE_ROUTE_NOT_FOUND' })
    if (!/^application\/json(?:\s*;|$)/i.test(String(req.headers['content-type'] ?? ''))) return send(415, { error: 'CANDIDATE_JSON_REQUIRED' })
    const declared = req.headers['content-length']
    if (declared !== undefined && (!/^\d+$/.test(declared) || Number(declared) > 256 * 1024)) { req.resume(); return send(413, { error: 'CANDIDATE_REQUEST_TOO_LARGE' }) }
    let length = 0; const chunks = []
    for await (const chunk of req) { length += chunk.length; if (length > 256 * 1024) throw Object.assign(new Error(), { code: 'CANDIDATE_REQUEST_TOO_LARGE' }); chunks.push(chunk) }
    let input
    try { input = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(Buffer.concat(chunks))) } catch { throw Object.assign(new Error(), { code: 'CANDIDATE_INVALID_JSON' }) }
    if (pageAction) return send(200, await pagesFor(candidate)[pageAction](input, { signal: controller.signal }))
    if (!input || typeof input !== 'object' || Array.isArray(input) || typeof input.method !== 'string' || Object.keys(input).some(key => !['method', 'packageId', 'providerId', 'params'].includes(key))) throw Object.assign(new Error(), { code: 'CANDIDATE_INVALID_PARAMS' })
    const value = await candidate.dispatch(input, { signal: controller.signal })
    if (value?.[RESOURCE_RESPONSE]) {
      const { response } = value
      stream = response.body
      // Chunked EOF is sent only after F26 has checked the final checksum. A
      // Content-Length could let a client accept all bytes before that check.
      res.writeHead(200, { 'content-type': response.resource.mimeType, 'content-disposition': `attachment; filename="ofm-resource-${response.resource.id}"`,
        'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox",
        'x-ofm-sha256': response.resource.sha256, 'x-ofm-byte-length': String(response.resource.byteLength),
      })
      try {
        for await (const bytes of stream) { if (controller.signal.aborted) break; if (!res.write(bytes)) await writable(res, controller.signal) }
        if (!controller.signal.aborted) res.end()
      } finally { await response.cancel() }
      return
    }
    if (!value || typeof value[Symbol.asyncIterator] !== 'function') return send(200, value)
    stream = value
    res.writeHead(200, { 'content-type': 'application/x-ndjson; charset=utf-8', 'cache-control': 'no-store', 'x-ofm-evidence': 'mechanism-fixtures' })
    for await (const event of stream) {
      if (controller.signal.aborted) break
      if (!res.write(JSON.stringify(event) + '\n')) await writable(res, controller.signal)
    }
    res.end()
  } catch (error) {
    const code = /^[A-Z][A-Z0-9_]{1,100}$/.test(error?.code) ? error.code : 'NATIVE_CANDIDATE_FAILED'
    candidate?.recordFailure?.(code)
    if (res.destroyed) return
    if (!res.headersSent) send(/TOO_LARGE/.test(code) ? 413 : /NOT_FOUND/.test(code) ? 404 : /NOT_READY|NOT_ENABLED|CHANGING|BUSY/.test(code) ? 503 : /FORBIDDEN|DENIED|SCOPE|UNAVAILABLE/.test(code) ? 403 : /EXPIRED/.test(code) ? 410 : /INVALID|CONTRACT/.test(code) ? 400 : 500, { error: code })
    else res.destroy()
  } finally { controller.abort(); try { await stream?.return?.() } catch { /* Original response or disconnect retains its outcome. */ }; req.removeListener('aborted', abort); res.removeListener('close', abort) }
}

