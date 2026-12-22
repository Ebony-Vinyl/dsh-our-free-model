export const MEMORY_PAGE_LIMIT = 200

export function memoryListPath({ query = '', kind = '', scope = '' } = {}, { offset = 0, limit = MEMORY_PAGE_LIMIT } = {}) {
  const params = new URLSearchParams()
  const needle = typeof query === 'string' ? query.trim() : ''
  if (needle) params.set('query', needle)
  if (typeof kind === 'string' && kind) params.set('kind', kind)
  if (typeof scope === 'string' && scope) params.set('scope', scope)
  params.set('offset', String(offset))
  params.set('limit', String(limit))
  return `/local-hub/memory?${params}`
}

export function nextMemoryOffset(offset, page) {
  if (!Number.isSafeInteger(offset) || offset < 0 || !page || !Array.isArray(page.memories)
    || !Number.isSafeInteger(page.total) || page.total < 0 || !page.memories.length) return null
  const next = offset + page.memories.length
  return next < page.total ? next : null
}

export function mergeMemoryRows(previous, incoming) {
  const rows = new Map()
  for (const row of Array.isArray(previous) ? previous : []) if (row?.id) rows.set(row.id, row)
  for (const row of Array.isArray(incoming) ? incoming : []) if (row?.id) rows.set(row.id, row)
  return [...rows.values()]
}

export async function collectAllMemoryPages(fetchPage, messages = {}) {
  const all = []
  const seen = new Set()
  let offset = 0
  let expectedTotal
  let expectedRevision
  let pages = 0
  for (;;) {
    const page = await fetchPage(offset)
    if (!page || !Array.isArray(page.memories)) {
      throw new Error(messages.invalid ?? 'MEMORY_EXPORT_INVALID_PAGE')
    }
    if (page.revision !== undefined) {
      if (expectedRevision === undefined) expectedRevision = page.revision
      else if (page.revision !== expectedRevision) throw new Error(messages.changed ?? 'MEMORY_EXPORT_CHANGED')
    }
    if (expectedTotal === undefined && Number.isSafeInteger(page.total) && page.total >= 0) expectedTotal = page.total
    for (const row of page.memories) {
      if (row?.id === undefined) continue
      if (seen.has(row.id)) throw new Error(messages.invalid ?? 'MEMORY_EXPORT_INVALID_PAGE')
      seen.add(row.id)
    }
    all.push(...page.memories)
    pages += 1
    if (page.nextOffset === undefined) break
    if (!Number.isSafeInteger(page.nextOffset) || page.nextOffset <= offset || pages >= 10_000) {
      throw new Error(messages.invalid ?? 'MEMORY_EXPORT_INVALID_PAGE')
    }
    offset = page.nextOffset
  }
  if (expectedTotal !== undefined && (all.length !== expectedTotal || seen.size > all.length || (seen.size > 0 && seen.size !== all.length))) {
    throw new Error(messages.incomplete ?? 'MEMORY_EXPORT_INCOMPLETE')
  }
  return all
}
