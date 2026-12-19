import { createWebSearchPort } from '../../local-hub/shared/web-search.mjs'
import { createResearchFetcher, validateResearchUrl } from '../../local-hub/research/fetch.mjs'
import { extractResearchPage } from '../../local-hub/research/extract.mjs'

const MAX_SOURCES = 4
const MAX_QUERY_LENGTH = 300

function safeHttps(value) {
  try {
    const url = new URL(value)
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null
  } catch { return null }
}

function compact(text, limit = 320) {
  return String(text ?? '').replace(/\s+/g, ' ').trim().slice(0, limit)
}

export function createMobileWebSearch({
  search = createWebSearchPort(),
  fetchPage = createResearchFetcher({ allowPublicHosts: true }),
  emit = () => {},
  timeoutMs = 20_000,
} = {}) {
  return async function runSearch({ query, signal }) {
    const cleaned = compact(query, MAX_QUERY_LENGTH)
    if (!cleaned) return { sources: [], status: 'search_failed', message: 'Empty search query' }
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(new Error('search timeout')), timeoutMs)
    const combined = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal
    try {
      emit({ type: 'status', phase: 'searching', query: cleaned })
      const hits = await search({ query: cleaned, signal: combined })
      if (!Array.isArray(hits)) throw new Error('search returned no rows')
      const candidates = hits
        .map(hit => ({ url: safeHttps(hit?.url), title: compact(hit?.title, 300) }))
        .filter(hit => hit.url && hit.title)
        .filter((hit, index, rows) => rows.findIndex(other => other.url === hit.url) === index)
        .slice(0, MAX_SOURCES)
      if (!candidates.length) {
        emit({ type: 'status', phase: 'search_failed', message: 'No usable public HTTPS results' })
        return { sources: [], status: 'search_failed', message: 'No usable public HTTPS results' }
      }
      const sources = []
      for (const candidate of candidates) {
        if (combined.aborted) break
        emit({ type: 'status', phase: 'reading', query: candidate.title })
        try {
          validateResearchUrl(candidate.url)
          const page = await fetchPage({ url: candidate.url, signal: combined })
          const extracted = extractResearchPage(page)
          const snippet = compact(extracted.passages?.[0]?.text ?? '', 500)
          if (!snippet) continue
          sources.push({
            index: sources.length + 1,
            title: compact(extracted.title || candidate.title, 300),
            url: page.url,
            snippet,
          })
          if (sources.length >= MAX_SOURCES) break
        } catch (error) {
          if (combined.aborted) throw error
        }
      }
      if (!sources.length) {
        emit({ type: 'status', phase: 'search_failed', message: 'Search results could not be read safely' })
        return { sources: [], status: 'search_failed', message: 'Search results could not be read safely' }
      }
      emit({ type: 'sources', sources })
      return { sources, status: 'ok' }
    } catch (error) {
      if (signal?.aborted) throw error
      const message = error?.code === 'RESEARCH_PRIVATE_ADDRESS' || error?.code === 'LH_FORBIDDEN'
        ? 'Search target was rejected by the SSRF boundary'
        : 'Web search was unavailable; answering without it'
      emit({ type: 'status', phase: 'search_failed', message })
      return { sources: [], status: 'search_failed', message }
    } finally {
      clearTimeout(timer)
    }
  }
}

export function summarizeWebFailure(result) {
  if (!result || result.status === 'ok') return null
  return result.message || 'Web search was unavailable'
}
