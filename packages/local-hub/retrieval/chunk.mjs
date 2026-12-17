import { createHash } from 'node:crypto'
import { LocalHubError, isRecord } from '../contracts.mjs'

export const MIN_CHUNK_CHARS = 800
export const TARGET_CHUNK_CHARS = 1000
export const MAX_CHUNK_CHARS = 1200
export const MAX_DOCUMENT_BYTES = 2 * 1024 * 1024

const invalid = () => { throw new LocalHubError('LH_INVALID_INPUT', 400) }

function pageRanges(text, pages) {
  if (pages !== undefined) {
    if (!Array.isArray(pages) || pages.length > 20000) invalid()
    let previousEnd = 0
    return pages.map(page => {
      if (!page || !Number.isSafeInteger(page.pageNumber) || page.pageNumber < 1
        || !Number.isSafeInteger(page.charStart) || !Number.isSafeInteger(page.charEnd)
        || page.charStart < previousEnd || page.charEnd <= page.charStart || page.charEnd > text.length) invalid()
      previousEnd = page.charEnd
      return { pageNumber: page.pageNumber, charStart: page.charStart, charEnd: page.charEnd }
    })
  }
  if (!text.includes('\f')) return []
  const ranges = []
  let charStart = 0, pageNumber = 1
  for (const match of text.matchAll(/\f/g)) {
    ranges.push({ pageNumber: pageNumber++, charStart, charEnd: match.index + 1 })
    charStart = match.index + 1
  }
  if (charStart < text.length) ranges.push({ pageNumber, charStart, charEnd: text.length })
  return ranges
}

function safeOffset(text, offset) {
  const code = text.charCodeAt(offset)
  return code >= 0xdc00 && code <= 0xdfff ? offset - 1 : offset
}

export function chunkDocument({ id, text, metadata = {} }) {
  if (typeof id !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,119}$/.test(id)
    || id.includes('..') || typeof text !== 'string' || !text.trim() || !isRecord(metadata)) invalid()
  if (Buffer.byteLength(text, 'utf8') > MAX_DOCUMENT_BYTES) throw new LocalHubError('LH_BODY_TOO_LARGE', 413)
  const pages = pageRanges(text, metadata.pages)
  const boundaries = [...text.matchAll(/(?:\r?\n[\t ]*){2,}|\f/g)].map(match => match.index + match[0].length)
  const chunks = []
  let charStart = 0, boundaryIndex = 0, pageIndex = 0
  while (charStart < text.length) {
    let charEnd = text.length
    if (text.length - charStart > MAX_CHUNK_CHARS) {
      const low = charStart + MIN_CHUNK_CHARS
      const high = Math.min(charStart + MAX_CHUNK_CHARS, Math.max(low, text.length - MIN_CHUNK_CHARS))
      const target = Math.min(charStart + TARGET_CHUNK_CHARS, high)
      while (boundaryIndex < boundaries.length && boundaries[boundaryIndex] < low) boundaryIndex++
      let chosen = null
      for (let index = boundaryIndex; index < boundaries.length && boundaries[index] <= high; index++) {
        if (chosen === null || Math.abs(boundaries[index] - target) < Math.abs(chosen - target)) chosen = boundaries[index]
      }
      if (chosen === null) {
        const candidate = text.slice(low, high + 1).matchAll(/\s+/g)
        for (const match of candidate) {
          const offset = low + match.index + match[0].length
          if (offset <= high && (chosen === null || Math.abs(offset - target) < Math.abs(chosen - target))) chosen = offset
        }
      }
      charEnd = safeOffset(text, chosen ?? target)
      if (charEnd < low) charEnd += 2
    }
    const content = text.slice(charStart, charEnd)
    const contentHash = createHash('sha256').update(content).digest('hex')
    while (pageIndex < pages.length && pages[pageIndex].charEnd <= charStart) pageIndex++
    const overlapping = []
    for (let index = pageIndex; index < pages.length && pages[index].charStart < charEnd; index++) overlapping.push(pages[index])
    chunks.push({ chunkId: `${id}-${chunks.length}-${contentHash.slice(0, 16)}`, documentId: id, text: content,
      charStart, charEnd, pageStart: overlapping[0]?.pageNumber ?? null, pageEnd: overlapping.at(-1)?.pageNumber ?? null, contentHash })
    charStart = charEnd
  }
  return chunks
}
