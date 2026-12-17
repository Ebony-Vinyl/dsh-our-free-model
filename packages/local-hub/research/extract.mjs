import { LocalHubError } from '../contracts.mjs'
import { MAX_PAGE_BYTES } from './fetch.mjs'

const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', copy: '©', reg: '®' }
function decode(value) {
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (original, entity) => {
    if (entity[0] !== '#') return Object.hasOwn(entities, entity.toLowerCase()) ? entities[entity.toLowerCase()] : original
    const code = entity[1].toLowerCase() === 'x' ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10)
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ' '
  })
}
const clean = value => decode(value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()

export const RESEARCH_PARSE_LIMITS = Object.freeze({ tags: 32768, tagChars: 1024 * 1024, rawChars: 1024 * 1024, outputChars: 256 * 1024, titleChars: 4096 })
const excluded = new Set(['head', 'nav', 'footer', 'aside', 'svg', 'form', 'template'])
const rawExcluded = new Set(['script', 'style', 'noscript'])
const breaks = new Set(['p', 'div', 'section', 'article', 'main', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'li', 'ul', 'ol', 'blockquote', 'br', 'hr', 'tr'])
const tagStart = value => value !== undefined && /[a-z]/i.test(value)
const tagChar = value => value !== undefined && /[\w:-]/.test(value)
const tagBoundary = value => value !== undefined && /[\s/>]/.test(value)

function extractHtml(html) {
  const chunks = [], titleChunks = [], stack = [], tops = new Map()
  let cursor = 0, tags = 0, tagChars = 0, rawChars = 0, outputChars = 0, titleChars = 0
  let raw = '', nonHeadDepth = 0, inTitle = false, titleComplete = false
  const append = (start, end) => {
    if (inTitle && !nonHeadDepth && titleChars < RESEARCH_PARSE_LIMITS.titleChars) {
      const value = html.slice(start, Math.min(end, start + RESEARCH_PARSE_LIMITS.titleChars - titleChars))
      titleChunks.push(value); titleChars += value.length
    }
    if (!stack.length && outputChars < RESEARCH_PARSE_LIMITS.outputChars) {
      const value = html.slice(start, Math.min(end, start + RESEARCH_PARSE_LIMITS.outputChars - outputChars))
      if (value) chunks.push(value)
      outputChars += value.length
    }
  }
  // Every markup character is examined once. An unfinished or over-budget token
  // ends extraction, so a later '<' can never restart a scan of the same suffix.
  const markupEnd = (start, comment) => {
    const limit = Math.min(html.length, start + RESEARCH_PARSE_LIMITS.tagChars - tagChars)
    let quote = ''
    for (let index = start + 1; index < limit; index++) {
      const value = html[index]
      if (comment) {
        if (index >= start + 4 && value === '>' && html[index - 1] === '-' && html[index - 2] === '-') return index + 1
      } else if (quote) {
        if (value === quote) quote = ''
      } else if (value === '"' || value === "'") quote = value
      else if (value === '>') return index + 1
    }
    return -1
  }
  while (cursor < html.length && outputChars < RESEARCH_PARSE_LIMITS.outputChars) {
    const start = html.indexOf('<', cursor)
    if (start === -1) {
      if (raw) rawChars += html.length - cursor
      else append(cursor, html.length)
      break
    }
    if (!raw) append(cursor, start)
    if (outputChars === RESEARCH_PARSE_LIMITS.outputChars) break
    const closing = html[start + 1] === '/'
    const nameStart = start + (closing ? 2 : 1)
    if (raw) {
      rawChars += start - cursor + 1
      if (rawChars > RESEARCH_PARSE_LIMITS.rawChars) break
      // Raw blocks recognize only their own closing tag. Embedded HTML, quotes
      // and repeated opening tags cannot expose their contents or grow a stack.
      if (!closing || html.slice(nameStart, nameStart + raw.length).toLowerCase() !== raw || !tagBoundary(html[nameStart + raw.length])) {
        cursor = start + 1
        continue
      }
    }
    const comment = !raw && html.startsWith('<!--', start)
    const declaration = html[start + 1] === '!' || html[start + 1] === '?'
    if (!comment && !declaration && !tagStart(html[nameStart])) {
      append(start, start + 1)
      cursor = start + 1
      continue
    }
    if (++tags > RESEARCH_PARSE_LIMITS.tags) break
    const end = markupEnd(start, comment)
    if (end === -1) break
    tagChars += end - start
    cursor = end
    if (comment || declaration) continue
    let nameEnd = nameStart
    while (nameEnd < end && tagChar(html[nameEnd])) nameEnd++
    const name = html.slice(nameStart, nameEnd).toLowerCase()
    if (raw) { raw = ''; continue }
    if (rawExcluded.has(name)) { if (!closing) raw = name; continue }
    if (inTitle && !nonHeadDepth && titleChars < RESEARCH_PARSE_LIMITS.titleChars) { titleChunks.push(' '); titleChars++ }
    if (name === 'title' && !nonHeadDepth) {
      if (closing && inTitle) { inTitle = false; titleComplete = true }
      else if (!closing && !titleComplete && !inTitle) inTitle = true
    }
    if (excluded.has(name)) {
      if (!closing && html[end - 2] !== '/') {
        stack.push({ name, previous: tops.get(name) })
        tops.set(name, stack.length - 1)
        if (name !== 'head') nonHeadDepth++
      } else if (closing && tops.has(name)) {
        const target = tops.get(name)
        // An outer ancestor close inside a template cannot end its inert block.
        if (tops.has('template') && target < tops.get('template')) continue
        // Each frame is pushed and popped at most once, including mismatched
        // ancestor closes; no repeated includes/lastIndexOf over a deep stack.
        while (stack.length > target) {
          const frame = stack.pop()
          if (frame.previous === undefined) tops.delete(frame.name)
          else tops.set(frame.name, frame.previous)
          if (frame.name !== 'head') nonHeadDepth--
        }
      }
    }
    if (!stack.length && breaks.has(name)) { chunks.push('\n'); outputChars++ }
  }
  return { text: chunks.join(''), title: titleComplete ? clean(titleChunks.join('')).slice(0, 300) : undefined }
}

export function extractResearchPage(page) {
  if (!page || typeof page.text !== 'string' || page.text.length > MAX_PAGE_BYTES || Buffer.byteLength(page.text) > MAX_PAGE_BYTES) throw new LocalHubError('LH_BODY_TOO_LARGE', 413)
  const html = /^(?:text\/html|application\/xhtml\+xml)(?:;|$)/i.test(page.contentType ?? '')
  const extracted = html ? extractHtml(page.text) : { text: page.text.slice(0, RESEARCH_PARSE_LIMITS.outputChars) }
  const title = extracted.title ?? clean((page.title ?? '').slice(0, RESEARCH_PARSE_LIMITS.titleChars)).slice(0, 300)
  const text = extracted.text
  const paragraphs = text.split(/\n+/).map(clean).filter(Boolean).map((value, position) => ({ index: position + 1, text: value }))
  const fragments = []
  for (const paragraph of paragraphs) {
    let offset = 0
    while (paragraph.text.length - offset > 1200) {
      let boundary = paragraph.text.slice(offset, offset + 1001).lastIndexOf(' ')
      if (boundary < 800) boundary = 1000
      fragments.push({ text: paragraph.text.slice(offset, offset + boundary), paragraph: paragraph.index })
      offset += boundary
      while (paragraph.text[offset] === ' ') offset++
    }
    const remaining = paragraph.text.slice(offset)
    if (remaining) fragments.push({ text: remaining, paragraph: paragraph.index })
  }
  const passages = []
  let pending = '', indices = []
  const flush = () => {
    if (!pending) return
    passages.push({ index: passages.length + 1, text: pending, paragraphs: [...new Set(indices)], paragraphStart: indices[0], paragraphEnd: indices.at(-1) })
    pending = ''; indices = []
  }
  for (const fragment of fragments) {
    if (pending.length + fragment.text.length + 1 > 1200) flush()
    pending += (pending ? '\n' : '') + fragment.text
    indices.push(fragment.paragraph)
    if (pending.length >= 800) flush()
  }
  flush()
  return { url: page.url, title, paragraphs, passages }
}
