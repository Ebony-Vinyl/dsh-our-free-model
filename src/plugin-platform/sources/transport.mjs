import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { openResponse, validateNetwork } from '../transport/network.mjs'
import { fail, need, safeAbsolute } from './security.mjs'

export function checkedUrl(value) {
  need(typeof value === 'string' && value.length <= 4096, 'INVALID_SOURCE_URL')
  let url
  try { url = new URL(value) } catch { fail('INVALID_SOURCE_URL') }
  need(!url.username && !url.password && !url.hash && !url.search && !/%(?:25|2f|5c|2e|00)/i.test(url.pathname), 'INVALID_SOURCE_URL')
  need(url.protocol === 'https:' || url.protocol === 'file:' || url.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname), 'SOURCE_TRANSPORT_DENIED')
  if (url.protocol === 'file:') need(!url.hostname, 'LOCAL_AUTHORITY_DENIED')
  return url
}
export function authorize(value, mirror, source) {
  const url = checkedUrl(value)
  need(url.protocol !== 'file:' || source.kind === 'local', 'LOCAL_SOURCE_REQUIRED')
  need(mirror.allowedUrls.some(prefix => url.origin === prefix.origin && url.protocol === prefix.protocol && url.host === prefix.host && (url.pathname === prefix.pathname || prefix.pathname.endsWith('/') && url.pathname.startsWith(prefix.pathname))), 'SOURCE_URL_DENIED')
  return url
}
export async function readBytes(value, { source, mirror, signal, timeoutMs, maximum, network, environment, maxRedirects = 4, acceptEncoding = 'identity' }) {
  need(Number.isSafeInteger(maximum) && maximum >= 0, 'INVALID_BYTE_LIMIT')
  const controller = new AbortController(), abort = () => controller.abort()
  if (signal?.aborted) fail('CANCELLED')
  signal?.addEventListener('abort', abort, { once: true })
  let expired = false
  const timer = setTimeout(() => { expired = true; controller.abort() }, timeoutMs)
  const active = controller.signal
  let response
  try {
    let url = authorize(value, mirror, source)
    for (let redirects = 0; ; redirects++) {
      if (active.aborted) fail(expired ? 'SOURCE_TIMEOUT' : 'CANCELLED')
      if (url.protocol === 'file:') {
        const file = safeAbsolute(fileURLToPath(url)), stat = fs.lstatSync(file)
        need(stat.isFile() && stat.size <= maximum, 'SOURCE_SIZE_LIMIT')
        const chunks = []; let size = 0
        for await (const chunk of fs.createReadStream(file, { signal: active, highWaterMark: 65536 })) { size += chunk.length; need(size <= maximum, 'SOURCE_SIZE_LIMIT'); chunks.push(chunk) }
        return { bytes: Buffer.concat(chunks), redirects, finalUrl: url.href }
      }
      response = await openResponse(url, { method: 'GET', headers: { accept: '*/*', ...(acceptEncoding === 'identity' ? {} : { 'accept-encoding': acceptEncoding }) }, body: undefined, network: validateNetwork(structuredClone(network)), environment, signal: active })
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        need(redirects < maxRedirects, 'SOURCE_REDIRECT_LIMIT')
        need(typeof response.headers.location === 'string', 'INVALID_SOURCE_REDIRECT')
        const next = authorize(new URL(response.headers.location, url).href, mirror, source)
        need(url.protocol !== 'https:' || next.protocol === 'https:', 'SOURCE_REDIRECT_DOWNGRADE')
        need(next.protocol !== 'file:', 'SOURCE_REDIRECT_DENIED')
        response.close(); response = null; url = next; continue
      }
      need(response.status === 200, `SOURCE_HTTP_${response.status}`)
      const length = response.headers['content-length']
      if (length !== undefined) need(/^\d+$/.test(length) && Number(length) <= maximum, 'SOURCE_SIZE_LIMIT')
      const chunks = []; let size = 0
      for await (const chunk of response.bytes) { size += chunk.length; need(size <= maximum, 'SOURCE_SIZE_LIMIT'); chunks.push(Buffer.from(chunk)) }
      return { bytes: Buffer.concat(chunks), redirects, finalUrl: url.href }
    }
  } catch (error) {
    if (active.aborted) fail(expired ? 'SOURCE_TIMEOUT' : 'CANCELLED')
    if (error.code && /^(SOURCE_|INVALID_|LOCAL_|SYMLINK_|CANCELLED)/.test(error.code)) throw error
    fail('SOURCE_IO_FAILED')
  } finally { clearTimeout(timer); signal?.removeEventListener('abort', abort); response?.close() }
}
