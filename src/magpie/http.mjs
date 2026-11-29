import { assertRequestUrl, digest } from './source.mjs'
import { aborted, fail, waitFor } from './errors.mjs'

export async function defaultRequest(url, { signal, headers } = {}) {
  const response = await fetch(url, { method: 'GET', headers, redirect: 'manual', signal, credentials: 'omit', referrerPolicy: 'no-referrer' })
  return { status: response.status, headers: response.headers, body: response.body, cancel: () => response.body?.cancel() }
}
function header(response, name) { return typeof response.headers?.get === 'function' ? response.headers.get(name) : response.headers?.[name] }
function cancel(response) { Promise.resolve().then(() => response?.cancel?.()).catch(() => {}) }
export async function requestOfficial(request, initial, { signal, kind = 'asset', maxRedirects = 4 } = {}) {
  let url = initial
  for (let redirects = 0; ; redirects++) {
    aborted(signal)
    assertRequestUrl(url, { kind, initial, redirects })
    const pending = Promise.resolve().then(() => request(url, { signal, method: 'GET', redirect: 'manual', headers: { accept: kind === 'metadata' ? 'application/vnd.github+json' : 'application/octet-stream', 'accept-encoding': 'identity', 'user-agent': 'OFM-Optional-Magpie/1' } }))
    pending.then(response => { if (signal?.aborted) cancel(response) }, () => {})
    const response = await waitFor(pending, signal)
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      try {
        if (kind === 'metadata' || redirects >= maxRedirects) fail('MAGPIE_REDIRECT_DENIED')
        const location = header(response, 'location')
        if (typeof location !== 'string' || location.length > 8192) fail('MAGPIE_REDIRECT_DENIED')
        try { url = new URL(location, url).href } catch { fail('MAGPIE_REDIRECT_DENIED') }
        assertRequestUrl(url, { kind, initial, redirects: redirects + 1 })
      } finally { cancel(response) }
      continue
    }
    if (response.status !== 200) { cancel(response); fail(response.status === 429 ? 'MAGPIE_RATE_LIMITED' : 'MAGPIE_HTTP_FAILED') }
    const encoding = header(response, 'content-encoding')
    if (encoding && encoding !== 'identity') { cancel(response); fail('MAGPIE_ENCODING_INVALID') }
    return response
  }
}
export async function* chunks(response, { signal, maxBytes, expectedSize, onProgress } = {}) {
  const length = header(response, 'content-length')
  if (length !== null && length !== undefined && (!/^\d+$/.test(String(length)) || Number(length) > maxBytes || (expectedSize !== undefined && Number(length) !== expectedSize))) { cancel(response); fail('MAGPIE_SIZE_MISMATCH') }
  const body = response.body
  if (!body || typeof body[Symbol.asyncIterator] !== 'function') fail('MAGPIE_BODY_INVALID')
  const iterator = body[Symbol.asyncIterator](); let size = 0, complete = false
  try {
    for (;;) {
      const next = await waitFor(iterator.next(), signal)
      aborted(signal)
      if (next.done) { complete = true; break }
      if (!(next.value instanceof Uint8Array)) fail('MAGPIE_BODY_INVALID')
      const value = next.value
      size += value.byteLength
      if (size > maxBytes || (expectedSize !== undefined && size > expectedSize)) fail('MAGPIE_SIZE_MISMATCH')
      // Re-slice foreign transport chunks so every file write has a finite bound.
      for (let offset = 0; offset < value.length; offset += 65536) { aborted(signal); yield value.subarray(offset, offset + 65536) }
      try { onProgress?.(size) } catch {}
    }
    if (expectedSize !== undefined && size !== expectedSize) fail('MAGPIE_SIZE_MISMATCH')
  } finally {
    if (!complete) {
      // Do not await a foreign iterator.return() that ignores cancellation.
      Promise.resolve().then(() => iterator.return?.()).catch(() => {})
      cancel(response)
    }
  }
}
export async function readSmall(request, url, { signal, kind, maxBytes = 1024 * 1024, expectedSize, sha256 } = {}) {
  const response = await requestOfficial(request, url, { signal, kind })
  const pieces = []
  for await (const piece of chunks(response, { signal, maxBytes, expectedSize })) pieces.push(Buffer.from(piece))
  const bytes = Buffer.concat(pieces)
  if (sha256 && digest(bytes) !== sha256) fail('MAGPIE_CHECKSUM_MISMATCH')
  return bytes
}
