import { useEffect, useMemo, useRef, useState } from 'react'
import type { DragEvent as ReactDragEvent, ChangeEvent } from 'react'
import { L } from './catalog'
import { WfIcon } from './icons'
import { MarkdownPreview } from './markdown-preview'
import type { Workflow } from './types'

const MAX_BYTES = 256 * 1024

function documentStats(markdown: string) {
  let headings = 0
  let tasksOpen = 0
  let tasksDone = 0
  let words = 0
  let inCode = false
  for (const line of markdown.split('\n')) {
    if (/^\s*```/.test(line)) { inCode = !inCode; continue }
    if (inCode) continue
    if (/^#{1,6}\s+/.test(line)) headings++
    if (/^\s*[-*+]\s+\[ \]\s+/.test(line)) tasksOpen++
    if (/^\s*[-*+]\s+\[[xX]\]\s+/.test(line)) tasksDone++
    words += line.trim() ? line.trim().split(/\s+/).length : 0
  }
  return { headings, tasksOpen, tasksDone, words, characters: markdown.length }
}

export function DocumentPanel({ workflow, busy, onDocumentChange, onAiGenerate, onOpenConvert }: {
  workflow: Workflow
  busy: string
  onDocumentChange(document: string): void
  onAiGenerate(): void
  onOpenConvert(): void
}) {
  const external = workflow.graph.document ?? ''
  const [draft, setDraft] = useState(external)
  const [fileName, setFileName] = useState('')
  const [error, setError] = useState('')
  const [dragging, setDragging] = useState(false)
  const draftRef = useRef(draft)
  const committedRef = useRef(external)
  const workflowIdRef = useRef(workflow.id)
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null)
  const fileInput = useRef<HTMLInputElement | null>(null)
  draftRef.current = draft

  useEffect(() => {
    if (workflowIdRef.current !== workflow.id) {
      workflowIdRef.current = workflow.id
      if (timer.current) { clearTimeout(timer.current); timer.current = null }
      committedRef.current = external
      setDraft(external)
      setFileName('')
      setError('')
      return
    }
    if (external !== committedRef.current) {
      committedRef.current = external
      setDraft(external)
      setFileName('')
    }
  }, [workflow.id, external])

  useEffect(() => () => {
    if (!timer.current) return
    clearTimeout(timer.current)
    const next = draftRef.current
    if (next !== committedRef.current) onDocumentChange(next)
  }, [])

  const commit = (next: string, immediate = false) => {
    setDraft(next)
    draftRef.current = next
    if (timer.current) { clearTimeout(timer.current); timer.current = null }
    if (immediate) {
      committedRef.current = next
      onDocumentChange(next)
      return
    }
    timer.current = setTimeout(() => {
      timer.current = null
      committedRef.current = next
      onDocumentChange(next)
    }, 450)
  }

  const importFile = async (file?: File | null) => {
    if (!file) return
    setError('')
    if (file.size > MAX_BYTES) { setError(L('Markdown 文件不能超过 256 KB。', 'Markdown file must be 256 KB or smaller.')); return }
    try {
      const text = await file.text()
      if (text.includes('\u0000')) throw new Error('binary')
      setFileName(file.name)
      commit(text.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n'), true)
    } catch {
      setError(L('无法读取这个文件，请选择 UTF-8 文本文档。', 'Could not read this file. Choose a UTF-8 text document.'))
    }
  }
  const onFileInput = (event: ChangeEvent<HTMLInputElement>) => {
    void importFile(event.target.files?.[0])
    event.target.value = ''
  }
  const onDrop = (event: ReactDragEvent<HTMLElement>) => {
    event.preventDefault()
    setDragging(false)
    void importFile(event.dataTransfer.files?.[0])
  }
  const stats = useMemo(() => documentStats(draft), [draft])

  return <section className={`wf-doc-workspace${dragging ? ' is-dragging' : ''}`} data-testid="wf-doc-workspace"
    onDragOver={event => { if (Array.from(event.dataTransfer.types).includes('Files')) { event.preventDefault(); setDragging(true) } }}
    onDragLeave={event => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setDragging(false) }}
    onDrop={onDrop}>
    <header className="wf-task-toolbar wf-doc-toolbar">
      <div className="wf-task-toolbar-main">
        <div className="wf-doc-title">
          <span className="wf-node-icon wf-tone-slate"><WfIcon name="fileCode" size={18} /></span>
          <div><strong>{L('工作流文档', 'Workflow document')}</strong></div>
        </div>
        {fileName && <span className="wf-doc-file"><WfIcon name="text" size={12} />{fileName}</span>}
      </div>
      <div className="wf-task-toolbar-actions">
        <input ref={fileInput} type="file" hidden accept=".md,.markdown,text/markdown,text/plain" onChange={onFileInput} />
        <button type="button" className="wf-btn" disabled={Boolean(busy)} onClick={() => fileInput.current?.click()}><WfIcon name="text" size={14} />{L('导入 MD', 'Import MD')}</button>
        <button type="button" className="wf-btn" disabled={Boolean(busy)} onClick={onOpenConvert}><WfIcon name="magic" size={14} />{L('文字转 Markdown', 'Text to Markdown')}</button>
        <button type="button" className="wf-btn wf-btn-ai" disabled={Boolean(busy)} onClick={onAiGenerate}>{busy === 'ai' ? <WfIcon name="loader" size={14} className="wf-spin" /> : <WfIcon name="sparkles" size={14} />}{L('AI 一键生成', 'AI build')}</button>
      </div>
    </header>
    <div className="wf-doc-stats">
      <span>{L('标题', 'Headings')} <strong>{stats.headings}</strong></span>
      <span>{L('待办项', 'Tasks open')} <strong>{stats.tasksOpen}</strong></span>
      <span>{L('已完成项', 'Tasks done')} <strong>{stats.tasksDone}</strong></span>
      <span>{L('字数', 'Words')} <strong>{stats.words}</strong></span>
      <span>{L('字符', 'Characters')} <strong>{stats.characters}</strong></span>
      <span className="wf-doc-drop-hint"><WfIcon name="text" size={12} />{L('也可以把 .md 文件拖到此处', 'Or drop a .md file here')}</span>
    </div>
    {error && <div className="wf-doc-error" role="alert"><WfIcon name="alert" size={14} />{error}</div>}
    <div className="wf-doc-split">
      <div className="wf-doc-pane">
        <div className="wf-doc-pane-head"><span>{L('Markdown 源文', 'Markdown source')}</span><span>{draft.length.toLocaleString()} / 262,144</span></div>
        <textarea className="wf-doc-editor" value={draft} maxLength={MAX_BYTES} spellCheck={false}
          placeholder={L('粘贴任务说明或需求，或点击上方导入 .md 文件。AI 会基于这里的文档拆解任务并生成工作流。', 'Paste requirements or import a .md file. AI uses this document to plan tasks and build the workflow.')}
          onChange={event => commit(event.target.value)} />
      </div>
      <div className="wf-doc-pane wf-doc-preview-pane">
        <div className="wf-doc-pane-head"><span>{L('实时预览', 'Live preview')}</span><span>Markdown</span></div>
        <div className="wf-doc-preview"><MarkdownPreview markdown={draft} /></div>
      </div>
    </div>
  </section>
}
