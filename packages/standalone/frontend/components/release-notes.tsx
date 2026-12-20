import { Fragment } from 'react'
import type { ReactNode } from 'react'
import { t } from '../i18n.mjs'
import './release-notes.css'

type ReleaseBlock =
  | { kind: 'heading'; level: 3 | 4; text: string }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'paragraph'; lines: string[] }
  | { kind: 'code'; text: string }
  | { kind: 'rule' }

/** Turn release Markdown into a small, inert block list. Nothing is injected as
 *  HTML; unknown markup stays visible text. */
export function releaseNotesBlocks(notes: string): ReleaseBlock[] {
  const blocks: ReleaseBlock[] = []
  let paragraph: string[] = []
  let list: { ordered: boolean; items: string[] } | null = null
  const flushParagraph = () => {
    if (paragraph.length > 0) blocks.push({ kind: 'paragraph', lines: paragraph })
    paragraph = []
  }
  const flushList = () => {
    if (list !== null) blocks.push({ kind: 'list', ordered: list.ordered, items: list.items })
    list = null
  }
  const lines = String(notes ?? '').replace(/\r\n?/g, '\n').split('\n')
  for (let index = 0; index < lines.length; index++) {
    const line = lines[index].trim()
    if (line === '') {
      flushParagraph()
      flushList()
      continue
    }
    if (line.startsWith('```')) {
      flushParagraph()
      flushList()
      const code: string[] = []
      index += 1
      while (index < lines.length && !lines[index].trim().startsWith('```')) code.push(lines[index++])
      blocks.push({ kind: 'code', text: code.join('\n') })
      continue
    }
    if (/^(?:---+|\*\*\*+|___+)$/.test(line)) {
      flushParagraph()
      flushList()
      blocks.push({ kind: 'rule' })
      continue
    }
    const heading = /^(#{1,6})\s+(.+?)\s*#*$/.exec(line)
    if (heading) {
      flushParagraph()
      flushList()
      blocks.push({ kind: 'heading', level: heading[1].length <= 2 ? 3 : 4, text: heading[2] })
      continue
    }
    const item = /^(?:([-*•])|(\d+)[.)])\s+(.+)$/.exec(line)
    if (item) {
      flushParagraph()
      const ordered = item[2] !== undefined
      if (list === null || list.ordered !== ordered) {
        flushList()
        list = { ordered, items: [] }
      }
      list.items.push(item[3])
      continue
    }
    flushList()
    paragraph.push(line)
  }
  flushParagraph()
  flushList()
  return blocks
}

function InlineText({ text }: { text: string }) {
  const nodes: ReactNode[] = []
  let cursor = 0
  for (const match of text.matchAll(/`[^`\n]+`|\*\*[^*\n]+\*\*|\[[^\]\n]+\]\(https?:\/\/[^\s)]+\)/g)) {
    const index = match.index ?? 0
    if (index > cursor) nodes.push(<Fragment key={`t${cursor}`}>{text.slice(cursor, index)}</Fragment>)
    const token = match[0]
    if (token.startsWith('`')) nodes.push(<code key={`c${index}`}>{token.slice(1, -1)}</code>)
    else if (token.startsWith('**')) nodes.push(<strong key={`b${index}`}><InlineText text={token.slice(2, -2)} /></strong>)
    else {
      const link = /^\[([^\]]+)\]\((https?:\/\/[^\s)]+)\)$/.exec(token)
      nodes.push(link
        ? <a key={`a${index}`} href={link[2]} target="_blank" rel="noopener noreferrer">{link[1]}</a>
        : <Fragment key={`x${index}`}>{token}</Fragment>)
    }
    cursor = index + token.length
  }
  if (cursor < text.length) nodes.push(<Fragment key={`t${cursor}`}>{text.slice(cursor)}</Fragment>)
  return <>{nodes}</>
}

export function ReleaseNotesContent({ notes, empty }: { notes: string; empty?: string }) {
  const blocks = releaseNotesBlocks(notes)
  if (blocks.length === 0) return <p className="rn-empty">{empty ?? t('upd.notesEmpty')}</p>
  return <div className="rn-content">
    {blocks.map((block, index) => {
      if (block.kind === 'heading') {
        const Heading = block.level === 3 ? 'h3' : 'h4'
        return <Heading key={index}><InlineText text={block.text} /></Heading>
      }
      if (block.kind === 'list') {
        const List = block.ordered ? 'ol' : 'ul'
        return <List key={index}>{block.items.map((item, itemIndex) =>
          <li key={itemIndex}><InlineText text={item} /></li>)}</List>
      }
      if (block.kind === 'code') return <pre key={index} className="rn-code"><code>{block.text}</code></pre>
      if (block.kind === 'rule') return <hr key={index} />
      return <p key={index}>{block.lines.map((line, lineIndex) =>
        <Fragment key={lineIndex}>{lineIndex > 0 && <br />}<InlineText text={line} /></Fragment>)}</p>
    })}
  </div>
}
