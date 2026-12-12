import { lookup } from 'node:dns/promises'
import { request } from 'node:https'
import { isIP } from 'node:net'
import { LocalHubError } from '../contracts.mjs'

export const MAX_PAGE_BYTES = 2 * 1024 * 1024
export const FETCH_TIMEOUT_MS = 15000
const redirects = new Set([301, 302, 303, 307, 308])
const reject = (reason, code = 'LH_FORBIDDEN', status = 403) => { throw new LocalHubError(code, status, undefined, { reason, stage: 'fetch' }) }
const hostname = value => value.toLowerCase().replace(/\.$/, '').replace(/^\[|\]$/g, '')

export function isPublicResearchAddress(address) {
  const family = isIP(address)
  if (family === 4) {
    const parts = address.split('.').map(Number)
    const [first, second, third] = parts
    return !(first === 0 || first === 10 || first === 127 || first >= 224
      || first === 100 && second >= 64 && second <= 127
      || first === 169 && second === 254 || first === 172 && second >= 16 && second <= 31
      || first === 192 && (second === 168 || second === 0 || second === 88 && third === 99)
      || first === 198 && (second === 18 || second === 19 || second === 51 && third === 100)
      || first === 203 && second === 0 && third === 113)
  }
  if (family === 6) {
    const halves = address.toLowerCase().split('::')
    const leading = halves[0] ? halves[0].split(':') : []
    const trailing = halves[1] ? halves[1].split(':') : []
    const groups = halves.length === 2 ? [...leading, ...Array(8 - leading.length - trailing.length).fill('0'), ...trailing] : leading
    const first = Number.parseInt(groups[0], 16), second = Number.parseInt(groups[1], 16)
    return first >= 0x2000 && first <= 0x3fff && first !== 0x2002
      && !(first === 0x2001 && (second < 0x200 || second === 0xdb8))
      && !(first === 0x3fff && second < 0x1000)
  }
  return false
}

export function normalizeResearchHosts(allowedHosts) {
  if (allowedHosts === undefined) return undefined
  if (!Array.isArray(allowedHosts) || allowedHosts.length > 256) reject('RESEARCH_INVALID_HOSTS', 'LH_INVALID_INPUT', 400)
  return [...new Set(allowedHosts.map(value => {
    if (typeof value !== 'string' || !value || value.length > 253 || /[\s/@?#*]/.test(value)) reject('RESEARCH_INVALID_HOSTS', 'LH_INVALID_INPUT', 400)
    let parsed
    try { parsed = new URL(`https://${value}`) } catch { reject('RESEARCH_INVALID_HOSTS', 'LH_INVALID_INPUT', 400) }
    if (parsed.port || hostname(parsed.hostname) !== hostname(value)) reject('RESEARCH_INVALID_HOSTS', 'LH_INVALID_INPUT', 400)
    return hostname(parsed.hostname)
  }))]
}

export function validateResearchUrl(address, { allowedHosts } = {}) {
  if (typeof address !== 'string' || address.length > 4096) reject('RESEARCH_INVALID_URL', 'LH_INVALID_INPUT', 400)
  let target
  try { target = new URL(address) } catch { reject('RESEARCH_INVALID_URL', 'LH_INVALID_INPUT', 400) }
  if (target.protocol !== 'https:') reject('RESEARCH_HTTPS_REQUIRED')
  if (target.username || target['pass' + 'word']) reject('RESEARCH_CREDENTIALS_DENIED')
  const host = hostname(target.hostname)
  if (host === 'localhost' || /\.(?:localhost|local|internal)$/.test(host) || isIP(host) && !isPublicResearchAddress(host)) reject('RESEARCH_PRIVATE_ADDRESS')
  if (allowedHosts !== undefined && !allowedHosts.some(value => hostname(value) === host)) reject('RESEARCH_HOST_DENIED')
  target.hash = ''
  return target
}

export function researchRedirect(address, location, { allowedHosts } = {}) {
  if (typeof location !== 'string' || !location) reject('RESEARCH_REDIRECT_DENIED')
  const current = validateResearchUrl(address, { allowedHosts })
  let next
  try { next = new URL(location, current) } catch { reject('RESEARCH_REDIRECT_DENIED') }
  if (next.origin !== current.origin) reject('RESEARCH_REDIRECT_CROSS_ORIGIN')
  return validateResearchUrl(next.href, { allowedHosts }).href
}

export async function resolveResearchUrl(address, { allowedHosts, signal } = {}) {
  const target = validateResearchUrl(address, { allowedHosts })
  const host = hostname(target.hostname)
  let abort
  try {
    signal?.throwIfAborted()
    const interrupted = new Promise((_, rejectPromise) => {
      abort = () => rejectPromise(new LocalHubError('LH_CANCELLED', 499))
      signal?.addEventListener('abort', abort, { once: true })
    })
    const addresses = isIP(host) ? [{ address: host, family: isIP(host) }] : await Promise.race([lookup(host, { all: true, verbatim: true }), interrupted])
    signal?.throwIfAborted()
    createPinnedResearchLookup(addresses)
    return { target, addresses }
  } catch (error) {
    if (signal?.aborted) reject('RESEARCH_CANCELLED', 'LH_CANCELLED', 499)
    if (error instanceof LocalHubError) throw error
    reject('RESEARCH_DNS_FAILED', 'LH_OPERATION_FAILED', 502)
  } finally { if (abort) signal?.removeEventListener('abort', abort) }
}

export function createPinnedResearchLookup(addresses) {
  if (!Array.isArray(addresses) || !addresses.length || addresses.some(value => !isPublicResearchAddress(value.address) || isIP(value.address) !== value.family)) reject('RESEARCH_PRIVATE_ADDRESS')
  const pinned = { address: addresses[0].address, family: addresses[0].family }
  return (_host, configuration, callback) => callback(null, configuration.all ? [{ ...pinned }] : pinned.address, pinned.family)
}

const header = (response, name) => typeof response.headers?.get === 'function' ? response.headers.get(name) : response.headers?.[name]
async function discard(response) {
  if (typeof response.destroy === 'function') response.destroy()
  else { try { await response.body?.cancel() } catch {} }
}

export async function readResearchResponse(response, { url, allowedHosts, signal } = {}) {
  try {
    const status = response.statusCode ?? response.status
    if (redirects.has(status)) {
      const next = researchRedirect(url, header(response, 'location'), { allowedHosts })
      await discard(response)
      return { redirect: next }
    }
    if (!Number.isInteger(status) || status < 200 || status >= 300) reject('RESEARCH_HTTP_FAILED', 'LH_OPERATION_FAILED', 502)
    const contentType = String(header(response, 'content-type') ?? '').toLowerCase().split(';')[0].trim()
    if (!['text/html', 'application/xhtml+xml', 'text/plain'].includes(contentType)) reject('RESEARCH_CONTENT_TYPE_DENIED', 'LH_UNSUPPORTED_MEDIA_TYPE', 415)
    if (header(response, 'content-encoding') && header(response, 'content-encoding') !== 'identity') reject('RESEARCH_ENCODING_DENIED', 'LH_UNSUPPORTED_MEDIA_TYPE', 415)
    const declared = header(response, 'content-length')
    if (declared !== null && declared !== undefined && (!/^\d+$/.test(String(declared)) || Number(declared) > MAX_PAGE_BYTES)) reject('RESEARCH_PAGE_TOO_LARGE', 'LH_BODY_TOO_LARGE', 413)
    let bytes = 0
    const chunks = []
    for await (const chunk of response.body ?? response) {
      signal?.throwIfAborted()
      const buffer = Buffer.from(chunk)
      bytes += buffer.byteLength
      if (bytes > MAX_PAGE_BYTES) reject('RESEARCH_PAGE_TOO_LARGE', 'LH_BODY_TOO_LARGE', 413)
      chunks.push(buffer)
    }
    signal?.throwIfAborted()
    return { url, title: '', text: new TextDecoder('utf-8').decode(Buffer.concat(chunks, bytes)), contentType, bytes }
  } catch (error) {
    await discard(response)
    if (signal?.aborted) reject('RESEARCH_CANCELLED', 'LH_CANCELLED', 499)
    if (error instanceof LocalHubError) throw error
    reject('RESEARCH_RESPONSE_FAILED', 'LH_OPERATION_FAILED', 502)
  }
}

export function createResearchFetcher(options = {}) {
  const allowedHosts = normalizeResearchHosts(options.allowedHosts)
  const publicHosts = allowedHosts === undefined && options.allowPublicHosts === true
  return async function fetchResearchPage({ url, signal } = {}) {
    if (!allowedHosts?.length && !publicHosts) reject('RESEARCH_HOSTS_NOT_INJECTED', 'LH_NOT_READY', 503)
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS)
    const combined = AbortSignal.any([controller.signal, ...[signal].filter(Boolean)])
    try {
      let current = url
      for (let hop = 0; hop <= 5; hop++) {
        const { target, addresses } = await resolveResearchUrl(current, { allowedHosts, signal: combined })
        combined.throwIfAborted()
        const response = await new Promise((resolve, rejectPromise) => {
          const outgoing = request(target, { method: 'GET', agent: false, signal: combined,
            headers: { accept: 'text/html, application/xhtml+xml, text/plain', 'accept-encoding': 'identity', 'user-agent': 'OFM-Research/1' },
            lookup: createPinnedResearchLookup(addresses) }, resolve)
          outgoing.once('error', rejectPromise)
          outgoing.end()
        })
        const result = await readResearchResponse(response, { url: current, allowedHosts, signal: combined })
        if (!result.redirect) return result
        if (hop === 5) reject('RESEARCH_REDIRECT_LIMIT')
        current = result.redirect
      }
    } catch (error) {
      if (signal?.aborted) reject('RESEARCH_CANCELLED', 'LH_CANCELLED', 499)
      if (controller.signal.aborted) reject('RESEARCH_FETCH_TIMEOUT', 'LH_OPERATION_FAILED', 504)
      if (error instanceof LocalHubError) throw error
      reject('RESEARCH_FETCH_FAILED', 'LH_OPERATION_FAILED', 502)
    } finally { clearTimeout(timer) }
  }
}
