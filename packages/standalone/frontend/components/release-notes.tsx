import { Fragment } from 'react'
import { t } from '../i18n.mjs'
import './release-notes.css'

type ReleaseBlock =
  | { kind: 'heading'; level: 3 | 4; text: string }
  | { kind: 'list'; ordered: boolean; items: string[] }
  | { kind: 'paragraph'; lines: string[] }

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
  for (const raw of String(notes ?? '').replace(/\r\n?/g, '\n').split('\n')) {
    const line = raw.trim()
    if (line === '') {
      flushParagraph()
      flushList()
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
  return <>{text.split(/(`[^`\n]+`)/g).map((part, index) =>
    part.length > 2 && part.startsWith('`') && part.endsWith('`')
      ? <code key={index}>{part.slice(1, -1)}</code>
      : <Fragment key={index}>{part}</Fragment>)}</>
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
      return <p key={index}>{block.lines.map((line, lineIndex) =>
        <Fragment key={lineIndex}>{lineIndex > 0 && <br />}<InlineText text={line} /></Fragment>)}</p>
    })}
  </div>
}
