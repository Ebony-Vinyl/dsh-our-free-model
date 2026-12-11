import http from 'node:http'
import { isRecord } from '../contracts.mjs'
import { MediaError, aborted, mediaFail } from './errors.mjs'

export function loopbackUrl(address, protocol = 'http:') {
  let value
  try { value = new URL(address) } catch { mediaFail('INVALID_INPUT') }
  if (value.protocol !== protocol || value.hostname !== '127.0.0.1' || !value.port || value.username || value.password || value.hash) mediaFail('INVALID_INPUT')
  return value
}
// Explicit host injection only: direct numeric-loopback HTTP bypasses proxy env.
export async function directLoopbackFetch(address, options = {}) {
  const url = loopbackUrl(address)
  aborted(options.signal)
  return new Promise((resolve, reject) => {
    const request = http.request(url, { method: options.method ?? 'GET', headers: options.headers, signal: options.signal }, response => {
      const headers = new Headers()
      for (const [key, value] of Object.entries(response.headers)) if (value !== undefined) headers.set(key, Array.isArray(value) ? value.join(',') : value)
      const body = new ReadableStream({
        start(controller) {
          response.on('data', chunk => { controller.enqueue(chunk); response.pause() })
          response.on('end', () => controller.close())
          response.on('error', error => controller.error(error))
        },
        pull() { response.resume() },
        cancel() { response.destroy(); request.destroy() },
      })
      try {
        const noBody = [204, 205, 304].includes(response.statusCode)
        if (noBody) response.resume()
        resolve(new Response(noBody ? null : body, { status: response.statusCode, headers }))
      } catch (error) { response.destroy(); reject(error) }
    })
    request.on('error', reject)
    request.end(options.body)
  })
}
export async function boundedBytes(response, limit, signal) {
  if (!Number.isSafeInteger(limit) || limit < 1) mediaFail('INVALID_INPUT')
  const declared = response.headers.get('content-length')
  if (declared && (!/^\d+$/.test(declared) || Number(declared) > limit)) {
    await response.body?.cancel().catch(() => {})
    mediaFail('OUTPUT_TOO_LARGE')
  }
  const reader = response.body?.getReader(), chunks = []
  let size = 0
  try {
    while (reader) {
      aborted(signal)
      const next = await reader.read()
      if (next.done) break
      size += next.value.byteLength
      if (size > limit) mediaFail('OUTPUT_TOO_LARGE')
      chunks.push(Buffer.from(next.value))
    }
    aborted(signal)
    return Buffer.concat(chunks, size)
  } catch (error) { await reader?.cancel().catch(() => {}); throw error }
  finally { reader?.releaseLock() }
}
export async function requestJson(connection, relative, { method = 'GET', body, signal, limit = 2 * 1024 * 1024, timeoutMs = 30000 } = {}) {
  if (typeof connection.fetch !== 'function') mediaFail('HOST_PORT_MISSING')
  const base = loopbackUrl(connection.baseUrl)
  if (typeof relative !== 'string' || !relative.startsWith('/') || relative.startsWith('//') || relative.includes('\\')) mediaFail('INVALID_INPUT')
  const url = new URL(relative, base)
  if (url.origin !== base.origin) mediaFail('INVALID_INPUT')
  const timed = AbortSignal.timeout(timeoutMs), combined = signal ? AbortSignal.any([signal, timed]) : timed
  try {
    const response = await connection.fetch(url.href, {
      method, headers: { ...connection.headers, accept: 'application/json', ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: combined, redirect: 'error',
    })
    if (!response.ok) {
      await response.body?.cancel().catch(() => {})
      mediaFail(response.status === 429 ? 'QUEUE_FULL' : response.status === 401 || response.status === 403 ? 'UPSTREAM_AUTH' : response.status === 503 ? 'MODEL_MISSING' : 'UPSTREAM_ERROR')
    }
    const bytes = await boundedBytes(response, limit, combined)
    let value
    try { value = JSON.parse(bytes.toString('utf8')) } catch { mediaFail('UPSTREAM_ERROR') }
    if (!isRecord(value) && !Array.isArray(value)) mediaFail('UPSTREAM_ERROR')
    return value
  } catch (error) {
    if (signal?.aborted) mediaFail('CANCELLED')
    if (timed.aborted) mediaFail('TIMEOUT')
    if (error instanceof MediaError) throw error
    mediaFail('ENGINE_CRASHED')
  }
}
