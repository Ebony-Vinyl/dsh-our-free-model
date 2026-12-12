import * as fs from 'node:fs/promises'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { protectDirectory, boundary, plain, writeAtomic } from '../../../src/plugin-platform/helpers/filesystem.mjs'

export const HF_TOKEN_KEY = 'market.huggingface.token'
export const HF_ORIGINS = Object.freeze(['https://hf-mirror.com', 'https://huggingface.co'])
export const CACHE_TTL = Object.freeze({ search: 300_000, detail: 1_800_000, tree: 1_800_000, readme: 3_600_000 })
export const README_BYTES = 64 * 1024
const hash = text => createHash('sha256').update(text).digest('hex')
const MAX_CACHE = 128, MAX_DISK_BYTES = 16 * 1024 ** 2
export class HfError extends Error { constructor(code, status = 502) { super(code); this.code = code; this.status = status } }
const bad = () => { throw new HfError('HF_INVALID_INPUT', 400) }
export function repoId(id) {
  if (typeof id !== 'string' || id.length > 160 || !/^[A-Za-z0-9][A-Za-z0-9._-]*\/[A-Za-z0-9][A-Za-z0-9._-]*$/.test(id) || id.includes('..') || id.endsWith('.')) bad()
  return id
}
export function hfHost(host) {
  return ['hf-mirror.com', 'huggingface.co', 'us.aws.cdn.hf.co'].includes(host)
    || /^cdn-lfs(?:-[a-z0-9]+)*\.(?:hf\.co|hf-mirror\.com)$/.test(host)
    || /^(?:[a-z0-9](?:[a-z0-9-]*[a-z0-9])?\.)+xethub\.hf\.co$/.test(host)
}
export function hfUrl(input, { signed = false } = {}) {
  let url
  try { url = new URL(input) } catch { bad() }
  if (typeof input !== 'string' || input.length > (signed ? 8000 : 2400) || !hfHost(url.hostname) || url.protocol !== 'https:' || url.port || url.username || url.password || url.hash
    || /[\u0000-\u0020\\]/.test(input) || /%(?:2f|5c|00|2e)/i.test(url.pathname) || url.pathname.split('/').includes('..')) bad()
  return url
}
export function validateToken(token) {
  if (typeof token !== 'string' || !/^[A-Za-z0-9_.-]{8,512}$/.test(token)) bad()
  return token
}
function revision(value) { if (!/^(?:main|[a-f0-9]{40})$/.test(value)) bad(); return value }
function safeText(value, max) { if (typeof value !== 'string' || value.length > max || /[\u0000-\u001f]/.test(value)) bad(); return value }
const etagValue = value => typeof value === 'string' && /^(?:W\/)?"[^\r\n]{0,300}"$/.test(value) ? value : null
export function searchQuery({ q = '', sort = 'trendingScore', filters = [], limit = 30, cursor, gated } = {}) {
  safeText(q, 200)
  if (!['trendingScore', 'downloads', 'likes', 'lastModified', 'createdAt'].includes(sort) || !Number.isInteger(limit) || limit < 1 || limit > 30
    || !Array.isArray(filters) || filters.length > 12 || filters.some(value => typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:+-]{0,99}$/.test(value)) || (gated !== undefined && typeof gated !== 'boolean')) bad()
  const query = new URLSearchParams({ search: q, limit: String(limit), sort, direction: '-1', full: 'true' })
  for (const filter of filters) query.append('filter', filter)
  if (gated !== undefined) query.set('gated', String(gated))
  if (cursor) query.set('cursor', safeText(cursor, 1600))
  return query
}
export function retryAfter(value, now) {
  const ms = /^\d+(?:\.\d+)?$/.test(value ?? '') ? Number(value) * 1000 : Date.parse(value) - now
  return Number.isFinite(ms) ? Math.max(0, Math.min(5000, ms)) : 0
}
async function readBody(response, max, signal, truncate = false) {
  const chunks = []; let size = 0, truncated = false
  try {
    for await (const chunk of response.body ?? []) {
      signal.throwIfAborted()
      const data = Buffer.from(chunk), remaining = max - size
      if (data.length > remaining) {
        if (!truncate) throw new HfError('HF_RESPONSE_TOO_LARGE')
        chunks.push(data.subarray(0, remaining)); size = max; truncated = true; break
      }
      chunks.push(data); size += data.length
    }
  } finally { await response.body?.cancel().catch(() => {}) }
  return { bytes: Buffer.concat(chunks, size), truncated }
}

/** No network at construction. The host supplies the sole policy transport.
 * Authenticated responses are memory-only; public disk cache is bounded. */
export async function createHfClient({ dataDir, network, secrets, signal: hubSignal, clock = Date.now,
  timeoutMs = 10_000, retries = 1, origins = HF_ORIGINS, sleep = delay, secureDirectory = protectDirectory } = {}) {
  if (!Number.isInteger(retries) || retries < 0 || retries > 2 || !Number.isFinite(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000
    || !origins.length || origins.some(origin => !HF_ORIGINS.includes(origin))) bad()
  const memory = new Map(), shutdown = new AbortController(), tasks = new Set()
  let root, closed = false, diskWrites = Promise.resolve()
  async function cacheRoot() { return root ??= await secureDirectory(path.join(dataDir, 'state', 'market-cache')) }
  function remember(key, entry) { memory.delete(key); memory.set(key, entry); while (memory.size > MAX_CACHE) memory.delete(memory.keys().next().value) }
  async function cached(key, authenticated, max) {
    if (memory.has(key)) return memory.get(key)
    if (authenticated || !dataDir) return null
    const directory = await cacheRoot(), file = await boundary(directory, `${key}.json`), stat = await plain(file, { missing: true })
    if (!stat || stat.size > max * 2 + 4096) return null
    let entry
    try { entry = JSON.parse(await fs.readFile(file, 'utf8')) } catch { throw new HfError('HF_CACHE_INVALID') }
    if (entry.schemaVersion !== 1 || !Number.isFinite(entry.at) || entry.at > clock() + 60_000 || !HF_ORIGINS.includes(entry.origin)
      || (entry.etag !== null && etagValue(entry.etag) !== entry.etag) || Buffer.byteLength(JSON.stringify(entry.data)) > max * 2) throw new HfError('HF_CACHE_INVALID')
    remember(key, entry); return entry
  }
  async function store(key, entry, authenticated) {
    remember(key, entry)
    if (authenticated || !dataDir) return
    const next = diskWrites.then(async () => {
      const directory = await cacheRoot()
      await writeAtomic(directory, `${key}.json`, entry)
      const rows = []
      for (const name of await fs.readdir(directory)) if (/^[a-f0-9]{64}\.json$/.test(name)) {
        const stat = await plain(await boundary(directory, name)); rows.push({ name, size: stat.size, at: stat.mtimeMs })
      }
      rows.sort((a, b) => b.at - a.at)
      let bytes = 0
      for (let i = 0; i < rows.length; i++) { bytes += rows[i].size; if (i >= MAX_CACHE || bytes > MAX_DISK_BYTES) await fs.unlink(await boundary(directory, rows[i].name)) }
    })
    diskWrites = next.catch(() => {}); await next
  }
  async function request(origin, suffix, { token, previous, max, text, signal }) {
    for (let attempt = 0; attempt <= retries; attempt++) {
      signal.throwIfAborted()
      const timeout = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      try {
        let current = hfUrl(origin + suffix), response
        for (let hop = 0; hop <= 3; hop++) {
          const sameHost = current.origin === origin
          const headers = { Accept: text ? 'text/markdown, text/plain' : 'application/json',
            ...(sameHost && token ? { Authorization: `Bearer ${token}` } : {}),
            ...(sameHost && previous?.origin === origin && previous.etag ? { 'If-None-Match': previous.etag } : {}) }
          response = await network.fetch(current.href, { method: 'GET', headers, credentials: 'omit', redirect: 'manual', referrerPolicy: 'no-referrer', signal: timeout })
          if (![301, 302, 303, 307, 308].includes(response.status)) break
          const location = response.headers.get('location'); await response.body?.cancel()
          if (!location || hop === 3) throw new HfError('HF_REDIRECT_DENIED')
          try { current = hfUrl(new URL(location, current).href, { signed: true }) } catch { throw new HfError('HF_REDIRECT_DENIED') }
        }
        if (response.status === 304 && previous) { await response.body?.cancel(); return { ...previous, at: clock() } }
        if ([401, 403, 404].includes(response.status)) { await response.body?.cancel(); throw new HfError(response.status === 404 ? 'HF_NOT_FOUND' : 'HF_ACCESS_DENIED', response.status) }
        if ([429, 500, 502, 503, 504].includes(response.status)) {
          const wait = retryAfter(response.headers.get('retry-after'), clock()); await response.body?.cancel()
          if (attempt === retries) throw new HfError(response.status === 429 ? 'HF_RATE_LIMITED' : 'HF_UNAVAILABLE', response.status)
          await sleep(Math.max(wait, 100 * 2 ** attempt), undefined, { signal }); continue
        }
        if (!response.ok) { await response.body?.cancel(); throw new HfError('HF_HTTP_STATUS') }
        const { bytes, truncated } = await readBody(response, max, timeout, text)
        let data
        try { data = text ? new TextDecoder().decode(bytes) : JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)) } catch { throw new HfError('HF_RESPONSE_INVALID') }
        let nextCursor = null
        const next = response.headers.get('link')?.match(/<([^>]+)>;\s*rel="?next"?/i)?.[1]
        if (next) {
          const link = hfUrl(new URL(next, origin).href)
          // HF mirrors retain the official origin in Link. Extract only the
          // opaque cursor; never dial that URL or inherit its other parameters.
          if (!HF_ORIGINS.includes(link.origin) || link.pathname !== '/api/models') throw new HfError('HF_RESPONSE_INVALID')
          nextCursor = link.searchParams.get('cursor')
          if (nextCursor) safeText(nextCursor, 1600)
        }
        return { schemaVersion: 1, data, at: clock(), origin, etag: etagValue(response.headers.get('etag')), truncated, nextCursor }
      } catch (error) {
        signal.throwIfAborted()
        if (error instanceof HfError || attempt === retries) throw error
        await sleep(100 * 2 ** attempt, undefined, { signal })
      }
    }
  }
  async function load(kind, suffix, options = {}) {
    if (closed) throw new HfError('HF_CLOSED', 503)
    const signal = AbortSignal.any([shutdown.signal, ...(hubSignal ? [hubSignal] : []), ...(options.signal ? [options.signal] : [])])
    signal.throwIfAborted()
    if (typeof network?.fetch !== 'function') throw new HfError('HF_NOT_READY', 503)
    const token = options.token === undefined ? await secrets?.get?.(HF_TOKEN_KEY) : options.token
    if (token) validateToken(token)
    const authenticated = !!token, key = hash(`${authenticated ? hash(token) : 'public'}:${kind}:${suffix}`)
    const max = kind === 'readme' ? README_BYTES : 2 * 1024 ** 2
    const previous = await cached(key, authenticated, max)
    const dto = (entry, stale) => ({ data: structuredClone(entry.data), stale, fetchedAt: new Date(entry.at).toISOString(), truncated: !!entry.truncated, nextCursor: entry.nextCursor ?? null })
    if (previous && clock() - previous.at < CACHE_TTL[kind]) return dto(previous, false)
    let failure
    for (const origin of origins) {
      try {
        const entry = await request(origin, suffix, { token, previous, max, text: kind === 'readme', signal })
        signal.throwIfAborted(); await store(key, entry, authenticated); return dto(entry, false)
      } catch (error) {
        signal.throwIfAborted(); failure = error
        if (['HF_ACCESS_DENIED', 'HF_REDIRECT_DENIED', 'HF_RESPONSE_INVALID', 'HF_RESPONSE_TOO_LARGE'].includes(error.code)) throw error
      }
    }
    if (previous && !['HF_NOT_FOUND', 'HF_ACCESS_DENIED'].includes(failure?.code)) return dto(previous, true)
    throw failure instanceof HfError ? failure : new HfError('HF_UNAVAILABLE', 503)
  }
  function tracked(kind, suffix, options) {
    const task = load(kind, suffix, options); tasks.add(task); task.finally(() => tasks.delete(task)).catch(() => {}); return task
  }
  return Object.freeze({
    search(input, options) {
      return tracked('search', `/api/models?${searchQuery(input)}`, options)
    },
    detail(id, options) { return tracked('detail', `/api/models/${repoId(id)}`, options) },
    tree(id, rev = 'main', options) { return tracked('tree', `/api/models/${repoId(id)}/tree/${revision(rev)}?recursive=true&limit=1000`, options) },
    readme(id, rev = 'main', options) { return tracked('readme', `/${repoId(id)}/raw/${revision(rev)}/README.md`, options) },
    invalidate() { memory.clear() },
    async close() { if (closed) return; closed = true; shutdown.abort(); await Promise.allSettled([...tasks]); await diskWrites; memory.clear() },
  })
}
