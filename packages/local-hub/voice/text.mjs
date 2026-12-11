import { text, fail } from './validation.mjs'

const ABBREVIATIONS = new Set(['mr', 'mrs', 'ms', 'dr', 'prof', 'sr', 'jr', 'st', 'vs', 'etc', 'e.g', 'i.e', 'u.s', 'u.k', 'no', 'fig', 'inc'])
const ONES = ['zero','one','two','three','four','five','six','seven','eight','nine','ten','eleven','twelve','thirteen','fourteen','fifteen','sixteen','seventeen','eighteen','nineteen']
const TENS = ['','','twenty','thirty','forty','fifty','sixty','seventy','eighty','ninety']
function integerEn(n) {
  if (n < 20) return ONES[n]
  if (n < 100) return TENS[Math.floor(n / 10)] + (n % 10 ? ' ' + ONES[n % 10] : '')
  if (n < 1000) return ONES[Math.floor(n / 100)] + ' hundred' + (n % 100 ? ' ' + integerEn(n % 100) : '')
  for (const [unit, name] of [[1e9, 'billion'], [1e6, 'million'], [1e3, 'thousand']]) {
    if (n >= unit) return integerEn(Math.floor(n / unit)) + ' ' + name + (n % unit ? ' ' + integerEn(n % unit) : '')
  }
}
const ZH = '零一二三四五六七八九'
function integerZh(n) {
  if (n < 10) return ZH[n]
  for (const [unit, name] of [[1e8, '亿'], [1e4, '万'], [1e3, '千'], [100, '百'], [10, '十']]) {
    if (n >= unit) {
      const high = Math.floor(n / unit), rest = n % unit
      return (unit === 10 && high === 1 ? '' : integerZh(high)) + name + (rest ? (rest < unit / 10 ? '零' : '') + integerZh(rest) : '')
    }
  }
}
export function sanitizeSpeech(input, { stripMarkdown = true, stripEmoji = true, stripCode = true } = {}) {
  text(input, 32000, true)
  let value = input.replace(/<(think|analysis|reasoning)\b[^>]*>[\s\S]*?(?:<\/\1>|$)/gi, ' ')
  if (stripCode) value = value.replace(/(^|\n)[ \t]*(```+|~~~+)[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[^\n]*(?=\n|$)|$)/g, '$1 ').replace(/`[^`\n]*`/g, ' ')
  if (stripMarkdown) {
    value = value.split('\n').filter(line => !/^\s*\|.*\|\s*$/.test(line) && !/^\s*[-:]+\s*\|/.test(line)).join('\n')
    value = value.replace(/!\[[^\]]*\]\([^)]*\)/g, ' ').replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
      .replace(/^\s{0,3}(?:#{1,6}\s+|>\s*|[-*+]\s+|\d+[.)]\s+)/gm, '').replace(/[*_~]{1,3}/g, '')
  }
  if (stripEmoji) value = value.replace(/[\p{Extended_Pictographic}\p{Emoji_Presentation}\uFE0F\u200D]/gu, '')
  return value.replace(/<[^>]*>/g, ' ').replace(/[ \t]+/g, ' ').replace(/ *\n */g, '\n').trim()
}
export function normalizeSpeech(input, { language = 'en-US', numbers = true, abbreviations = true, ...policy } = {}) {
  let value = sanitizeSpeech(input, policy)
  const zh = language.startsWith('zh')
  if (abbreviations) {
    const table = zh ? { 'AI': '人工智能', 'API': '应用程序接口', 'CPU': '处理器', 'GPU': '图形处理器' }
      : { 'Dr.': 'Doctor', 'Mr.': 'Mister', 'Mrs.': 'Missus', 'Ms.': 'Miss', 'Prof.': 'Professor', 'e.g.': 'for example', 'i.e.': 'that is', 'vs.': 'versus' }
    for (const [from, to] of Object.entries(table)) value = value.replace(new RegExp(`(?<![A-Za-z])${from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?![A-Za-z])`, 'g'), to)
  }
  if (numbers) value = value.replace(/(?<![\w/.:])\d{1,10}(?:,\d{3})*(?:\.\d+)?%?(?![\w/.:])/g, token => {
    const percent = token.endsWith('%'), [whole, fraction] = token.replace(/[% ,]/g, '').split('.')
    let rendered
    if (whole.length > 1 && whole.startsWith('0')) rendered = [...whole].map(n => zh ? ZH[Number(n)] : ONES[Number(n)]).join(zh ? '' : ' ')
    else rendered = zh ? integerZh(Number(whole)) : integerEn(Number(whole))
    if (fraction) rendered += (zh ? '点' : ' point ') + [...fraction].map(n => zh ? ZH[Number(n)] : ONES[Number(n)]).join(zh ? '' : ' ')
    return percent ? (zh ? '百分之' + rendered : rendered + ' percent') : rendered
  })
  return value.replace(/…{2,}/g, '…').replace(/\s+/g, ' ').trim()
}

function protectedRanges(input) {
  const ranges = []
  for (const pattern of [/(^|\n)[ \t]*(```+|~~~+)[^\n]*\n[\s\S]*?(?:\n[ \t]*\2[^\n]*(?=\n|$)|$)/g, /`[^`\n]*`/g, /^\s*\|.*\|\s*$/gm, /https?:\/\/\S+/g]) {
    for (const match of input.matchAll(pattern)) ranges.push([match.index, match.index + match[0].length])
  }
  const stack = [], pairs = { '“': '”', '「': '」', '『': '』', '‘': '’', '"': '"' }
  let escaped = false
  for (let i = 0; i < input.length; i++) {
    const c = input[i]
    if (escaped) { escaped = false; continue }
    if (c === '\\') { escaped = true; continue }
    if (stack.length && c === stack.at(-1).end) { const open = stack.pop(); if (!stack.length) ranges.push([open.start, i + 1]) }
    else if (Object.hasOwn(pairs, c)) stack.push({ start: i, end: pairs[c] })
  }
  if (stack.length) ranges.push([stack[0].start, input.length])
  return ranges
}
function periodBoundary(input, at) {
  if (/\d/.test(input[at - 1] ?? '') && /\d/.test(input[at + 1] ?? '')) return false
  if (/[A-Za-z]/.test(input[at + 1] ?? '')) return false
  const word = input.slice(0, at).match(/([A-Za-z](?:[A-Za-z.]*)?)$/)?.[1]?.toLowerCase()
  if (ABBREVIATIONS.has(word) || /^[a-z]$/.test(word ?? '') || /^(?:[a-z]\.)+[a-z]$/.test(word ?? '')) return false
  return true
}

// Returns stable chunks plus a suffix to retain when final=false. Protected
// quotes/code/tables remain atomic; an oversize atomic span is rejected upstream.
export function chunkSpeech(input, { final = true, firstMin = 12, firstMax = 60, maxChars = 240, stripMarkdown = true, stripEmoji = true, stripCode = true, first = true } = {}) {
  if (firstMin < 1 || firstMax < firstMin || maxChars < firstMax) fail('LH_INVALID_INPUT')
  const value = sanitizeSpeech(input, { stripMarkdown, stripEmoji, stripCode })
  const ranges = protectedRanges(value), chunks = []
  let start = 0, safeSpace = -1
  const protectedAt = i => ranges.some(([a, b]) => i >= a && i < b)
  const emit = end => { const part = value.slice(start, end).trim(); if (part) { chunks.push(part); first = false }; start = end; safeSpace = -1 }
  for (let i = 0; i < value.length; i++) {
    if (protectedAt(i)) continue
    const char = value[i], part = value.slice(start, i + 1), length = part.trim().length
    if (/\s/.test(char)) safeSpace = i + 1
    const stable = /[。！？!?；;\n]/.test(char) || (char === '.' && periodBoundary(value, i))
    const enoughFirst = /[\u3400-\u9fff]/.test(part) ? length >= firstMin : part.trim().split(/\s+/).length >= 5
    const firstClause = first && enoughFirst && /[,，:：]/.test(char)
    if (stable || firstClause) { emit(i + 1); continue }
    const limit = first ? firstMax : maxChars
    if (length >= limit) {
      if (safeSpace > start) { emit(safeSpace); i = start - 1 }
      else if (/[\u3400-\u9fff]/.test(char)) emit(i + 1)
    }
  }
  if (final) emit(value.length)
  return { chunks, rest: value.slice(start).trim() }
}
export class SentenceChunker {
  #buffer = ''; #first = true
  constructor(options = {}) { this.options = options }
  push(delta, { final = false } = {}) {
    if (typeof delta !== 'string' || this.#buffer.length + delta.length > 32000) fail('LH_INVALID_INPUT')
    this.#buffer += delta
    // Wait for complete markup/UTF-16 pairs. The source is retained verbatim
    // until a safe chunk commits; sanitize only on complete answer/normal text.
    if (!final && (/(```|~~~)/.test(this.#buffer) || /<(?:think|analysis|speak)\b/i.test(this.#buffer) || /\[[^\]]*$/.test(this.#buffer) || /[\uD800-\uDBFF]$/.test(this.#buffer))) return []
    const result = chunkSpeech(this.#buffer, { ...this.options, first: this.#first, final })
    // Incremental callers supply plain visible text; markdown uses final mode.
    if (result.chunks.length || final) this.#buffer = result.rest + (/\s$/.test(this.#buffer) && result.rest ? ' ' : '')
    if (result.chunks.length) this.#first = false
    return result.chunks
  }
}
export function chunkStatistics(chunks) {
  const sizes = chunks.map(value => value.length).sort((a, b) => a - b)
  const percentile = p => sizes.length ? sizes[Math.ceil(sizes.length * p) - 1] : 0
  return { count: sizes.length, p50: percentile(0.5), p90: percentile(0.9), max: sizes.at(-1) ?? 0 }
}


