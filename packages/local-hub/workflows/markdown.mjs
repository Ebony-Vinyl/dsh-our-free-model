import { MAX_DOCUMENT_BYTES } from './constants.mjs'

const HEADING = /^(#{1,6})\s+(.+?)\s*$/
const BULLET = /^(\s*)([-*+•·])\s+(.+)$/
const NUMBERED = /^(\s*)(\d+)[.)、]\s*(.+)$/
const CN_SECTION = /^(\s*)([一二三四五六七八九十百]+)[、.)]\s*(.+)$/
const CODE_START = /^(?:\s{4,}|\t|(?:async\s+)?function\s+|class\s+|(?:const|let|var)\s+|def\s+|import\s+|from\s+\S+\s+import\s+|#include\b|SELECT\s+|INSERT\s+|UPDATE\s+|DELETE\s+)/

const cjk = char => /[\u3400-\u9fff\uf900-\ufaff]/.test(char)
const safeText = value => value.replace(/\u0000/g, '')
const joinParagraph = lines => {
  let result = ''
  for (const raw of lines) {
    const line = raw.trim()
    if (!line) continue
    if (!result) { result = line; continue }
    const left = result.at(-1) ?? ''
    const right = line[0] ?? ''
    result += cjk(left) && cjk(right) ? line : ` ${line}`
  }
  return result
}

function normalizeMarkdownSource(input) {
  return safeText(String(input ?? ''))
    .replace(/^\uFEFF/, '')
    .replace(/\r\n?/g, '\n')
    .split('\n')
    .map(line => line.replace(/[ \t]+$/g, ''))
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function looksLikeMarkdown(text) {
  return /^(?:#{1,6}\s+\S|```|>\s+\S)/m.test(text)
    || /\*\*[^*\n]+\*\*|`[^`\n]+`|\[[^\]\n]+\]\([^)\n]+\)/.test(text)
}

function escapeAutolinks(text) {
  return text.replace(/(^|[^<(])(https?:\/\/[^\s<>()]+)/g, '$1<$2>')
}

function convertPlainLines(lines) {
  const blocks = []
  let paragraph = []
  let list = []
  let code = []
  let firstContent = ''
  let title = ''

  const flushParagraph = () => {
    if (!paragraph.length) return
    blocks.push({ type: 'paragraph', text: escapeAutolinks(joinParagraph(paragraph)) })
    paragraph = []
  }
  const flushList = () => {
    if (!list.length) return
    blocks.push({ type: 'list', lines: list })
    list = []
  }
  const flushCode = () => {
    if (!code.length) return
    const trimmed = code.map(line => line.replace(/^(?: {4}|\t)/, ''))
    blocks.push({ type: 'code', text: trimmed.join('\n') })
    code = []
  }
  const flushAll = () => { flushParagraph(); flushList(); flushCode() }

  for (let index = 0; index < lines.length; index++) {
    const raw = lines[index]
    const line = raw.trimEnd()
    if (!line.trim()) {
      flushAll()
      continue
    }
    const first = !firstContent
    if (first) firstContent = line.trim()

    if (CODE_START.test(line) && !BULLET.test(line) && !NUMBERED.test(line)) {
      flushParagraph(); flushList()
      code.push(line)
      continue
    }
    if (code.length) flushCode()

    const heading = HEADING.exec(line)
    if (heading) {
      flushParagraph(); flushList(); flushCode()
      blocks.push({ type: 'heading', level: heading[1].length, text: heading[2].trim() })
      continue
    }
    const bullet = BULLET.exec(line)
    if (bullet) {
      flushParagraph(); flushCode()
      list.push(`${bullet[1]}- ${bullet[3].trim()}`)
      continue
    }
    const numbered = NUMBERED.exec(line)
    if (numbered) {
      flushParagraph(); flushCode()
      list.push(`${numbered[1]}${numbered[2]}. ${numbered[3].trim()}`)
      continue
    }
    if (list.length) flushList()

    const chineseSection = CN_SECTION.exec(line)
    if (chineseSection) {
      flushParagraph(); flushCode()
      blocks.push({ type: 'heading', level: 2, text: `${chineseSection[2]}、${chineseSection[3].trim()}` })
      continue
    }

    const trimmed = line.trim()
    const labelled = /^([^:：]{1,40})[:：]\s*(.+)$/.exec(trimmed)
    if (!first && labelled && !/^https?:\/\//i.test(trimmed) && !/[.。!?！？]/.test(labelled[1])) {
      flushParagraph(); flushCode()
      blocks.push({ type: 'heading', level: 2, text: labelled[1].trim() })
      blocks.push({ type: 'paragraph', text: escapeAutolinks(labelled[2].trim()) })
      continue
    }
    const shortHeading = trimmed.length <= 90
      && !/[.。!?！？;；,，]$/.test(trimmed)
      && (/[:：]$/.test(trimmed) || /^[A-Z0-9 _./&-]{3,}$/.test(trimmed))
    if (!first && shortHeading) {
      flushParagraph(); flushCode()
      blocks.push({ type: 'heading', level: 2, text: trimmed.replace(/[:：]\s*$/, '') })
      continue
    }
    paragraph.push(line)
    if (first && trimmed.length <= 120 && !/[.。!?！？;；]$/.test(trimmed)) {
      title = trimmed
      paragraph = []
      blocks.push({ type: 'title', text: trimmed })
    } else if (first) {
      paragraph = []
      blocks.push({ type: 'title', text: trimmed })
      title = trimmed
    }
  }
  flushAll()
  return { blocks, title: title || firstContent || 'Document' }
}

export function markdownStats(markdown) {
  const source = normalizeMarkdownSource(markdown)
  let headings = 0
  let tasksOpen = 0
  let tasksDone = 0
  let words = 0
  let inCode = false
  for (const line of source.split('\n')) {
    if (/^\s*```/.test(line)) { inCode = !inCode; continue }
    if (inCode) continue
    if (HEADING.test(line)) headings++
    if (/^\s*[-*+]\s+\[ \]\s+/.test(line)) tasksOpen++
    if (/^\s*[-*+]\s+\[[xX]\]\s+/.test(line)) tasksDone++
    words += line.trim() ? line.trim().split(/\s+/).length : 0
  }
  return { headings, tasksOpen, tasksDone, words, characters: source.length }
}

export function textToMarkdown(input) {
  if (typeof input !== 'string' || !input.trim() || input.includes('\u0000')) throw new Error('MARKDOWN_INPUT_INVALID')
  if (Buffer.byteLength(input, 'utf8') > MAX_DOCUMENT_BYTES) throw new Error('WORKFLOW_DOCUMENT_TOO_LARGE')
  const normalized = normalizeMarkdownSource(input)
  const alreadyMarkdown = looksLikeMarkdown(normalized)
  if (alreadyMarkdown) {
    const firstHeading = normalized.split('\n').find(line => HEADING.test(line))
    const title = firstHeading ? HEADING.exec(firstHeading)[2].trim() : (normalized.split('\n').find(line => line.trim()) ?? 'Document')
    return { markdown: normalized, title, alreadyMarkdown: true, stats: markdownStats(normalized) }
  }

  const { blocks, title } = convertPlainLines(normalized.split('\n'))
  const out = []
  for (const block of blocks) {
    if (block.type === 'title') out.push(`# ${block.text}`)
    else if (block.type === 'heading') out.push(`${'#'.repeat(block.level)} ${block.text}`)
    else if (block.type === 'paragraph') out.push(block.text)
    else if (block.type === 'list') out.push(block.lines.join('\n'))
    else if (block.type === 'code') out.push(`\`\`\`\n${block.text}\n\`\`\``)
  }
  const markdown = out.join('\n\n').replace(/\n{3,}/g, '\n\n').trim()
  return { markdown, title, alreadyMarkdown: false, stats: markdownStats(markdown) }
}
