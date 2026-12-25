import { request } from 'node:https'

const ENDPOINT = 'https://cn.bing.com/search'
const USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36'
const MAX_BYTES = 2 * 1024 * 1024
const TIMEOUT_MS = 12000
const MAX_RESULTS = 12
const RESULT = /<li class="b_algo"[\s\S]*?<h2[^>]*>\s*<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/g
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'", nbsp: ' ' }

const decode = value => value.replace(/<[^>]+>/g, '')
  .replace(/&(amp|lt|gt|quot|#39|nbsp);/g, (_, name) => ENTITIES[name])
  .replace(/\s+/g, ' ').trim()

/** Search results are untrusted: only the hostname allowlist decides what may
 * be fetched afterwards, and Bing redirect wrappers are unwrapped first. */
function unwrap(href) {
  try {
    const target = new URL(href)
    const wrapped = target.searchParams.get('u')
    if (target.hostname.endsWith('bing.com') && wrapped?.startsWith('a1')) {
      const decoded = Buffer.from(wrapped.slice(2).replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')
      if (decoded.startsWith('http')) return decoded
    }
    return href
  } catch { return null }
}

async function get(query, signal) {
  const target = `${ENDPOINT}?q=${encodeURIComponent(query)}&setlang=en&count=20`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  const combined = AbortSignal.any([controller.signal, ...(signal ? [signal] : [])])
  try {
    const response = await new Promise((resolve, reject) => {
      const outgoing = request(target, { method: 'GET', agent: false, signal: combined,
        headers: { 'user-agent': USER_AGENT, accept: 'text/html,application/xhtml+xml',
          'accept-language': 'en-US,en;q=0.9,zh-CN;q=0.8', 'accept-encoding': 'identity' } }, resolve)
      outgoing.once('error', reject)
      outgoing.end()
    })
    if (response.statusCode !== 200) { response.resume(); throw Object.assign(new Error('status'), { code: 'SEARCH_HTTP_FAILED' }) }
    const chunks = []
    let bytes = 0
    for await (const chunk of response) {
      bytes += chunk.length
      if (bytes > MAX_BYTES) throw Object.assign(new Error('size'), { code: 'SEARCH_BODY_TOO_LARGE' })
      chunks.push(chunk)
    }
    return Buffer.concat(chunks, bytes).toString('utf8')
  } finally { clearTimeout(timer) }
}

export function createWebSearchPort() {
  return async function search({ query, signal } = {}) {
    if (typeof query !== 'string' || !query.trim() || query.length > 500) throw Object.assign(new Error('query'), { code: 'SEARCH_INVALID_QUERY' })
    const html = await get(query.trim(), signal)
    const rows = [], seen = new Set()
    RESULT.lastIndex = 0
    let match
    while ((match = RESULT.exec(html)) && rows.length < MAX_RESULTS) {
      const url = unwrap(match[1])
      const title = decode(match[2])
      if (!url || !title || seen.has(url)) continue
      try { if (new URL(url).protocol !== 'https:') continue } catch { continue }
      seen.add(url)
      rows.push({ url, title })
    }
    return rows
  }
}
