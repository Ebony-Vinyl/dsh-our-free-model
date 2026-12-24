import { Fragment } from 'react'
import type { ReactNode } from 'react'
import { readmeLink } from './model'

export const README_LIMIT = 65536
export function markdownLines(text: string) {
  const bounded = text.slice(0, README_LIMIT).replace(/\r\n?/g, '\n')
  const lines = bounded.split('\n')
  return { lines: lines.slice(0, 1400).map(line => line.slice(0, 4096)), truncated: text.length > README_LIMIT || lines.length > 1400 || lines.some(line => line.length > 4096) }
}
function inline(text: string, repo: string, revision: string): ReactNode[] {
  const nodes: ReactNode[] = []
  // Deliberately small grammar. React escapes every text node; no HTML parser,
  // raw HTML, image element, eval or DOM insertion API is involved.
  const pattern = /(!?\[[^\]\n]{0,300}\]\([^\s)]{1,1200}\)|`[^`\n]{1,1000}`|\*\*[^*\n]{1,1000}\*\*|\*[^*\n]{1,1000}\*)/g
  let cursor = 0, match: RegExpExecArray | null, count = 0
  while ((match = pattern.exec(text)) && count++ < 160) {
    nodes.push(text.slice(cursor, match.index))
    const token = match[0], key = `${match.index}`
    if (token.startsWith('![')) nodes.push(<span key={key}>{token.slice(2, token.indexOf(']'))}</span>)
    else if (token.startsWith('[')) {
      const close = token.indexOf(']('), label = token.slice(1, close), href = readmeLink(token.slice(close + 2, -1), repo, revision)
      nodes.push(href ? <a key={key} href={href} target="_blank" rel="noopener noreferrer">{label}</a> : <span key={key}>{label}</span>)
    } else if (token.startsWith('`')) nodes.push(<code key={key}>{token.slice(1, -1)}</code>)
    else if (token.startsWith('**')) nodes.push(<strong key={key}>{token.slice(2, -2)}</strong>)
    else nodes.push(<em key={key}>{token.slice(1, -1)}</em>)
    cursor = match.index + token.length
  }
  nodes.push(text.slice(cursor))
  return nodes
}
export function SafeMarkdown({ text, repo, revision }: { text: string; repo: string; revision: string }) {
  const { lines } = markdownLines(text), blocks: ReactNode[] = []
  let code: string[] | null = null, list: { ordered: boolean; lines: string[] } | null = null, paragraph: string[] = []
  const flushParagraph = () => { if (paragraph.length) { blocks.push(<p key={blocks.length}>{inline(paragraph.join('\n'), repo, revision)}</p>); paragraph = [] } }
  const flushList = () => {
    if (!list) return
    const items = list.lines.map((line, index) => <li key={index}>{inline(line, repo, revision)}</li>)
    blocks.push(list.ordered ? <ol key={blocks.length}>{items}</ol> : <ul key={blocks.length}>{items}</ul>); list = null
  }
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) {
      flushParagraph(); flushList()
      if (code) { blocks.push(<pre key={blocks.length}><code>{code.join('\n')}</code></pre>); code = null } else code = []
      continue
    }
    if (code) { code.push(line); continue }
    const heading = line.match(/^(#{1,4})\s+(.+)$/), bullet = line.match(/^\s*(?:([-+*])|\d+[.)])\s+(.+)$/)
    if (heading) {
      flushParagraph(); flushList()
      const content = inline(heading[2], repo, revision)
      blocks.push(heading[1].length === 1 ? <h2 key={blocks.length}>{content}</h2> : <h3 key={blocks.length}>{content}</h3>)
    } else if (bullet) {
      flushParagraph()
      const ordered = !bullet[1]
      if (list && list.ordered !== ordered) flushList()
      list ??= { ordered, lines: [] }; list.lines.push(bullet[2])
    } else if (/^>\s?/.test(line)) {
      flushParagraph(); flushList(); blocks.push(<blockquote key={blocks.length}>{inline(line.replace(/^>\s?/, ''), repo, revision)}</blockquote>)
    } else if (/^\s*$/.test(line)) { flushParagraph(); flushList() }
    else { flushList(); paragraph.push(line) }
  }
  flushParagraph(); flushList()
  if (code) blocks.push(<pre key={blocks.length}><code>{code.join('\n')}</code></pre>)
  return <article className="lh-market-markdown">{blocks.map((block, index) => <Fragment key={index}>{block}</Fragment>)}</article>
}
