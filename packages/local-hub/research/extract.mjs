import { LocalHubError } from '../contracts.mjs'
import { MAX_PAGE_BYTES } from './fetch.mjs'

const entities = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', copy: '©', reg: '®' }
function decode(value) {
  return value.replace(/&(#x[\da-f]+|#\d+|[a-z]+);/gi, (original, entity) => {
    if (entity[0] !== '#') return entities[entity.toLowerCase()] ?? original
    const code = entity[1].toLowerCase() === 'x' ? Number.parseInt(entity.slice(2), 16) : Number.parseInt(entity.slice(1), 10)
    return code > 0 && code <= 0x10ffff && !(code >= 0xd800 && code <= 0xdfff) ? String.fromCodePoint(code) : ' '
  })
}
const clean = value => decode(value).replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim()

export function extractResearchPage(page) {
  if (!page || typeof page.text !== 'string' || Buffer.byteLength(page.text) > MAX_PAGE_BYTES) throw new LocalHubError('LH_BODY_TOO_LARGE', 413)
  const html = /^(?:text\/html|application\/xhtml\+xml)(?:;|$)/i.test(page.contentType ?? '')
  const title = clean(html ? page.text.match(/<title\b[^>]*>([\s\S]*?)<\/title\s*>/i)?.[1]?.replace(/<[^>]*>/g, ' ') ?? page.title ?? '' : page.title ?? '').slice(0, 300)
  let text = page.text
  if (html) {
    text = text.replace(/<!--[\s\S]*?-->/g, '').replace(/<(script|style|noscript|template)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, '')
    const excluded = new Set(['head', 'nav', 'footer', 'aside', 'svg', 'form'])
    const stack = []
    let cursor = 0, extracted = ''
    for (const match of text.matchAll(/<\/?([a-z][\w:-]*)\b[^>]*>/gi)) {
      if (!stack.length) extracted += text.slice(cursor, match.index)
      const name = match[1].toLowerCase(), closing = match[0].startsWith('</')
      if (excluded.has(name)) {
        if (!closing && !match[0].endsWith('/>')) stack.push(name)
        else if (closing && stack.includes(name)) stack.splice(stack.lastIndexOf(name))
      }
      if (!stack.length && /^(?:p|div|section|article|main|h[1-6]|li|ul|ol|blockquote|br|hr|tr)$/.test(name)) extracted += '\n'
      cursor = match.index + match[0].length
    }
    if (!stack.length) extracted += text.slice(cursor)
    text = extracted
  }
  const paragraphs = text.split(/\n+/).map(clean).filter(Boolean).map((value, position) => ({ index: position + 1, text: value }))
  const fragments = []
  for (const paragraph of paragraphs) {
    let remaining = paragraph.text
    while (remaining.length > 1200) {
      let boundary = remaining.lastIndexOf(' ', 1000)
      if (boundary < 800) boundary = 1000
      fragments.push({ text: remaining.slice(0, boundary), paragraph: paragraph.index })
      remaining = remaining.slice(boundary).trim()
    }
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
