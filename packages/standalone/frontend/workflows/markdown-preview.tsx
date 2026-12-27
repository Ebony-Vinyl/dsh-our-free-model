import { Fragment } from 'react'
import type { ReactNode } from 'react'
import { L } from './catalog'

const SAFE_URL = /^https?:\/\//i

function renderPlain(text: string, key: string): ReactNode[] {
  const parts = text.split(/(https?:\/\/[^\s<>()]+)/g)
  return parts.map((part, index) => {
    if (!part) return null
    if (SAFE_URL.test(part)) return <a key={`${key}:${index}`} href={part} target="_blank" rel="noreferrer">{part}</a>
    return <Fragment key={`${key}:${index}`}>{part}</Fragment>
  })
}

function renderInline(text: string, keyPrefix: string): ReactNode[] {
  const pattern = /(\*\*[^*\n]+\*\*|`[^`\n]+`|\[[^\]\n]+\]\((https?:\/\/[^)\s]+)\)|<https?:\/\/[^>\s]+>)/g
  const nodes: ReactNode[] = []
  let cursor = 0
  let match: RegExpExecArray | null
  let index = 0
  while ((match = pattern.exec(text))) {
    if (match.index > cursor) nodes.push(...renderPlain(text.slice(cursor, match.index), `${keyPrefix}:t${index}`))
    const token = match[0]
    if (token.startsWith('**')) nodes.push(<strong key={`${keyPrefix}:b${index}`}>{token.slice(2, -2)}</strong>)
    else if (token.startsWith('`')) nodes.push(<code key={`${keyPrefix}:c${index}`}>{token.slice(1, -1)}</code>)
    else if (token.startsWith('<')) {
      const url = token.slice(1, -1)
      nodes.push(<a key={`${keyPrefix}:a${index}`} href={url} target="_blank" rel="noreferrer">{url}</a>)
    } else {
      const link = /^\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)$/.exec(token)
      if (link) nodes.push(<a key={`${keyPrefix}:l${index}`} href={link[2]} target="_blank" rel="noreferrer">{link[1]}</a>)
      else nodes.push(token)
    }
    cursor = match.index + token.length
    index++
  }
  if (cursor < text.length) nodes.push(...renderPlain(text.slice(cursor), `${keyPrefix}:t${index}`))
  return nodes
}

export function MarkdownPreview({ markdown }: { markdown: string }) {
  const source = String(markdown ?? '').replace(/\r\n?/g, '\n')
  if (!source.trim()) return <p className="wf-md-empty">{L('这里会实时预览 Markdown 文档。', 'Live preview of the Markdown document appears here.')}</p>
  const lines = source.split('\n')
  const blocks: ReactNode[] = []
  let index = 0
  let blockId = 0

  while (index < lines.length) {
    const line = lines[index]
    if (!line.trim()) { index++; continue }
    const fence = /^```(.*)$/.exec(line)
    if (fence) {
      const code: string[] = []
      index++
      while (index < lines.length && !/^```/.test(lines[index])) { code.push(lines[index]); index++ }
      if (index < lines.length) index++
      blocks.push(<pre key={`b${blockId++}`} className="wf-md-code"><code>{code.join('\n')}</code></pre>)
      continue
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line)
    if (heading) {
      const level = heading[1].length
      const Tag = `h${Math.min(level + 1, 6)}` as 'h2' | 'h3' | 'h4' | 'h5' | 'h6'
      blocks.push(<Tag key={`b${blockId++}`}>{renderInline(heading[2], `h${blockId}`)}</Tag>)
      index++
      continue
    }
    if (/^\s*>\s?/.test(line)) {
      const quote: string[] = []
      while (index < lines.length && /^\s*>\s?/.test(lines[index])) { quote.push(lines[index].replace(/^\s*>\s?/, '')); index++ }
      blocks.push(<blockquote key={`b${blockId++}`}>{quote.map((row, rowIndex) => <Fragment key={rowIndex}>{renderInline(row, `q${blockId}:${rowIndex}`)}{rowIndex < quote.length - 1 && <br />}</Fragment>)}</blockquote>)
      continue
    }
    if (/^\s*[-*+]\s+\[[ xX]\]\s+/.test(line)) {
      const items: { done: boolean; text: string }[] = []
      while (index < lines.length) {
        const item = /^\s*[-*+]\s+\[([ xX])\]\s+(.+)$/.exec(lines[index])
        if (!item) break
        items.push({ done: item[1].toLowerCase() === 'x', text: item[2] }); index++
      }
      blocks.push(<ul key={`b${blockId++}`} className="wf-md-checks">{items.map((item, itemIndex) => <li key={itemIndex} className={item.done ? 'is-done' : ''}><span className="wf-md-check" aria-hidden="true">{item.done ? '✓' : ''}</span><span>{renderInline(item.text, `ck${blockId}:${itemIndex}`)}</span></li>)}</ul>)
      continue
    }
    if (/^\s*[-*+]\s+/.test(line)) {
      const items: string[] = []
      while (index < lines.length) {
        const item = /^\s*[-*+]\s+(.+)$/.exec(lines[index])
        if (!item) break
        items.push(item[1]); index++
      }
      blocks.push(<ul key={`b${blockId++}`}>{items.map((item, itemIndex) => <li key={itemIndex}>{renderInline(item, `ul${blockId}:${itemIndex}`)}</li>)}</ul>)
      continue
    }
    if (/^\s*\d+[.)]\s+/.test(line)) {
      const items: string[] = []
      while (index < lines.length) {
        const item = /^\s*\d+[.)]\s+(.+)$/.exec(lines[index])
        if (!item) break
        items.push(item[1]); index++
      }
      blocks.push(<ol key={`b${blockId++}`}>{items.map((item, itemIndex) => <li key={itemIndex}>{renderInline(item, `ol${blockId}:${itemIndex}`)}</li>)}</ol>)
      continue
    }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      blocks.push(<hr key={`b${blockId++}`} />); index++; continue
    }
    const paragraph: string[] = []
    while (index < lines.length && lines[index].trim() && !/^(#{1,6})\s+|^```|^\s*>\s?|^\s*[-*+]\s+|^\s*\d+[.)]\s+|^\s*(-{3,}|\*{3,})\s*$/.test(lines[index])) {
      paragraph.push(lines[index]); index++
    }
    if (paragraph.length) blocks.push(<p key={`b${blockId++}`}>{paragraph.map((row, rowIndex) => <Fragment key={rowIndex}>{renderInline(row, `p${blockId}:${rowIndex}`)}{rowIndex < paragraph.length - 1 && <br />}</Fragment>)}</p>)
    else index++
  }
  return <div className="wf-md-rendered">{blocks}</div>
}
