import DOMPurify from 'dompurify'
import hljs from 'highlight.js'
import { Marked } from 'marked'
import { memo, useEffect, useMemo, useRef, useState } from 'react'
import type { SourceCitation } from '../types'

const escapeHtml = (value: string) => value
  .replace(/&/g, '&amp;')
  .replace(/</g, '&lt;')
  .replace(/>/g, '&gt;')
  .replace(/"/g, '&quot;')
  .replace(/'/g, '&#39;')

const languageLabel = (lang: string) => {
  const clean = lang.trim().split(/\s+/)[0]?.replace(/^language-/, '') ?? ''
  return clean || 'text'
}

const markdown = new Marked({
  gfm: true,
  breaks: true,
  renderer: {
    html({ text }) {
      return escapeHtml(text)
    },
    code({ text, lang }) {
      const label = languageLabel(lang ?? '')
      const normalized = label.toLowerCase()
      if (normalized === 'mermaid') {
        return `<div class="mc-mermaid-block" data-mermaid="true"><div class="mc-code-head"><span>mermaid</span><button type="button" class="mc-copy-code" data-copy-code="true" aria-label="复制代码">复制</button></div><pre class="mc-code-fallback"><code>${escapeHtml(text)}</code></pre><div class="mc-mermaid-host" data-mermaid-code="${encodeURIComponent(text)}"></div></div>`
      }
      let highlighted = escapeHtml(text)
      if (normalized && normalized !== 'text' && normalized !== 'plain') {
        try {
          if (hljs.getLanguage(normalized)) {
            highlighted = hljs.highlight(text, { language: normalized, ignoreIllegals: true }).value
          }
        } catch {
          highlighted = escapeHtml(text)
        }
      }
      return `<div class="mc-code-block"><div class="mc-code-head"><span>${escapeHtml(label)}</span><button type="button" class="mc-copy-code" data-copy-code="true" aria-label="复制代码">复制</button></div><pre><code class="hljs language-${escapeHtml(normalized || 'text')}">${highlighted}</code></pre></div>`
    },
    table(token) {
      const header = token.header.map(cell => `<th>${this.parser.parseInline(cell.tokens)}</th>`).join('')
      const rows = token.rows.map(row => `<tr>${row.map(cell => `<td>${this.parser.parseInline(cell.tokens)}</td>`).join('')}</tr>`).join('')
      return `<div class="mc-table-wrap" role="region" aria-label="可横向滚动的表格" tabindex="0"><table><thead><tr>${header}</tr></thead><tbody>${rows}</tbody></table></div>`
    },
    link({ href, title, tokens }) {
      const text = this.parser.parseInline(tokens)
      const safeHref = /^(https?:|mailto:|tel:)/i.test(href) ? href : '#'
      return `<a href="${escapeHtml(safeHref)}"${title ? ` title="${escapeHtml(title)}"` : ''} target="_blank" rel="noopener noreferrer">${text}</a>`
    },
    image({ href, title, text }) {
      const safeHref = /^(https?:|data:image\/)/i.test(href) ? href : ''
      if (!safeHref) return escapeHtml(text)
      return `<img src="${escapeHtml(safeHref)}" alt="${escapeHtml(text)}"${title ? ` title="${escapeHtml(title)}"` : ''} loading="lazy" decoding="async">`
    },
  },
})

const katexCache = new Map<string, string>()
let katexLoader: Promise<typeof import('katex').default> | null = null
const loadKatex = () => {
  katexLoader ??= Promise.all([
    import('katex'),
    import('katex/dist/katex.min.css'),
  ]).then(([module]) => module.default)
  return katexLoader
}

const mermaidLoader = () => import('mermaid').then(module => module.default)
let mermaidQueue = Promise.resolve()
let mermaidId = 0
const renderMermaidSvg = (code: string) => {
  const result = mermaidQueue.then(async () => {
    const mermaid = await mermaidLoader()
    const dark = document.documentElement.dataset.theme === 'dark'
      || (!document.documentElement.dataset.theme && window.matchMedia('(prefers-color-scheme: dark)').matches)
    mermaid.initialize({
      startOnLoad: false,
      securityLevel: 'strict',
      theme: dark ? 'dark' : 'default',
      suppressErrorRendering: true,
    })
    const rendered = await mermaid.render(`ofm-mermaid-${mermaidId++}`, code.replace(/<((?:img|image)\s+)/gi, '&lt;$1'))
    return rendered.svg
  })
  mermaidQueue = result.then(() => undefined, () => undefined)
  return result
}

const prepareMarkdown = (content: string, sources?: SourceCitation[]) => {
  const map = new Map((sources ?? []).map(source => [source.index, source]))
  const withCitations = content.replace(/\[citation:(\d+)\]/g, (_match, raw: string) => {
    const source = map.get(Number(raw))
    return source ? `[${source.index}](${source.url})` : ''
  })
  const math: { tex: string; display: boolean }[] = []
  const protect = (text: string) => {
    const codeBlocks: string[] = []
    let result = text.replace(/```[\s\S]*?```/g, match => {
      const index = codeBlocks.push(match) - 1
      return `OFMCODEBLOCK${index}END`
    })
    result = result.replace(/\$\$([\s\S]+?)\$\$/g, (_match, tex: string) => {
      const index = math.push({ tex, display: true }) - 1
      return `\n\nOFMMATHBLOCK${index}END\n\n`
    })
    result = result.replace(/(^|[^\\$])\$([^$\n]+?)\$/g, (match, lead: string, tex: string) => {
      if (/^\s|\s$/.test(tex) && tex.includes('\n')) return match
      const index = math.push({ tex, display: false }) - 1
      return `${lead}OFMMATHINLINE${index}END`
    })
    return result.replace(/OFMCODEBLOCK(\d+)END/g, (_match, index: string) => codeBlocks[Number(index)] ?? '')
  }
  return { text: protect(withCitations), math }
}

function renderSanitized(markdownText: string) {
  const raw = markdown.parse(markdownText, { async: false }) as string
  return DOMPurify.sanitize(raw, {
    USE_PROFILES: { html: true },
    ADD_ATTR: ['target', 'rel', 'data-copy-code', 'data-mermaid-code', 'data-math-inline', 'data-math-display', 'aria-label', 'role', 'tabindex'],
  })
}

export const MarkdownView = memo(function MarkdownView({
  content,
  sources,
  className,
}: {
  content: string
  sources?: SourceCitation[]
  className?: string
}) {
  const rootRef = useRef<HTMLDivElement>(null)
  const [copied, setCopied] = useState('')
  const [themeVersion, setThemeVersion] = useState(0)
  const prepared = useMemo(() => prepareMarkdown(content, sources), [content, sources])
  const html = useMemo(() => {
    const mathBlocks: string[] = []
    const withMathPlaceholders = prepared.text.replace(/OFMMATHBLOCK(\d+)END/g, (_match, index: string) => {
      const item = prepared.math[Number(index)]
      if (!item) return ''
      const key = mathBlocks.push(`<div class="mc-math-display-placeholder" data-math-display="${encodeURIComponent(item.tex)}">$$${escapeHtml(item.tex)}$$</div>`) - 1
      return `\n\nOFMRAWBLOCK${key}END\n\n`
    })
    const rendered = renderSanitized(withMathPlaceholders)
    const restored = rendered.replace(/<p>\s*OFMRAWBLOCK(\d+)END\s*<\/p>/g, (_match, index: string) => mathBlocks[Number(index)] ?? '')
      .replace(/OFMRAWBLOCK(\d+)END/g, (_match, index: string) => mathBlocks[Number(index)] ?? '')
    return restored.replace(/OFMMATHINLINE(\d+)END/g, (_m, index: string) => {
      const item = prepared.math[Number(index)]
      return item ? `<span data-math-inline="${encodeURIComponent(item.tex)}">$${escapeHtml(item.tex)}$</span>` : ''
    })
  }, [prepared])

  useEffect(() => {
    const observer = new MutationObserver(() => setThemeVersion(value => value + 1))
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] })
    return () => observer.disconnect()
  }, [])

  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    let cancelled = false
    const mathNodes = Array.from(root.querySelectorAll<HTMLElement>('[data-math-inline], [data-math-display]'))
    if (mathNodes.length) {
      void loadKatex().then(katex => {
        if (cancelled) return
        for (const node of mathNodes) {
          const display = node.hasAttribute('data-math-display')
          const encoded = display ? node.dataset.mathDisplay : node.dataset.mathInline
          if (!encoded) continue
          const tex = decodeURIComponent(encoded)
          const key = `${display ? 'D' : 'I'}:${tex}`
          try {
            const rendered = katexCache.get(key)
              ?? katex.renderToString(tex, { displayMode: display, throwOnError: false, strict: 'ignore' })
            katexCache.set(key, rendered)
            node.innerHTML = rendered
            node.classList.add(display ? 'mc-math-block' : 'mc-math-inline')
          } catch { /* Keep the source fallback visible. */ }
        }
      }).catch(() => { /* Keep the source fallback visible. */ })
    }
    const mermaidNodes = Array.from(root.querySelectorAll<HTMLElement>('[data-mermaid-code]'))
    for (const node of mermaidNodes) {
      const encoded = node.dataset.mermaidCode
      if (!encoded) continue
      const code = decodeURIComponent(encoded)
      const block = node.closest<HTMLElement>('.mc-mermaid-block')
      const fallback = block?.querySelector<HTMLElement>('.mc-code-fallback')
      node.textContent = 'Rendering diagram…'
      void renderMermaidSvg(code).then(svg => {
        if (cancelled) return
        node.innerHTML = DOMPurify.sanitize(svg, { USE_PROFILES: { svg: true, svgFilters: true } })
        node.classList.add('mc-mermaid-rendered')
        fallback?.setAttribute('hidden', '')
      }).catch(() => {
        if (cancelled) return
        node.textContent = ''
        fallback?.removeAttribute('hidden')
        block?.classList.add('mc-mermaid-failed')
      })
    }
    return () => { cancelled = true }
  }, [html, themeVersion])

  useEffect(() => {
    const root = rootRef.current
    if (!root) return
    const onClick = (event: MouseEvent) => {
      const button = (event.target as HTMLElement | null)?.closest<HTMLButtonElement>('[data-copy-code]')
      if (!button) return
      const code = button.closest('.mc-code-block, .mc-mermaid-block')?.querySelector('code')?.textContent ?? ''
      void navigator.clipboard?.writeText(code).then(() => {
        button.textContent = '已复制'
        setCopied(code.slice(0, 32))
        window.setTimeout(() => { button.textContent = '复制' }, 1600)
      }).catch(() => {})
    }
    root.addEventListener('click', onClick)
    return () => root.removeEventListener('click', onClick)
  }, [html])

  return (
    <div ref={rootRef} className={`mc-markdown ${className ?? ''}`}>
      <div className="mc-markdown-html" dangerouslySetInnerHTML={{ __html: html }} />
      {copied ? <span className="mc-sr-only" aria-live="polite">代码已复制</span> : null}
    </div>
  )
})
