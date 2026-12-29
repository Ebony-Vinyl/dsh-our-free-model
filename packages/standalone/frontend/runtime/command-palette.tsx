import { useEffect, useId, useMemo, useRef, useState } from 'react'
import type { KeyboardEvent } from 'react'
import { Search, X } from '../system/icons'
import { t, getLocale } from '../i18n.mjs'
import { pageLabel } from '../components/shell'
import { preloadPage } from './pages'
import type { Host, Page, PluginPage } from '../types'

type Command = { id: string; label: string; keywords: string; navigate?: boolean; action(): void | Promise<void> }
const text = (zh: string, en: string) => getLocale() === 'en' ? en : zh
const normalize = (value: string) => value.toLocaleLowerCase().normalize('NFKC').trim()
const matches = (haystack: string, needle: string) => {
  let index = 0
  for (const character of haystack) if (character === needle[index]) index++
  return index === needle.length
}

export function CommandPalette({ host, pageIds, pluginPages, onCommunity, onDisclaimer }: { host: Host; pageIds: Page[]; pluginPages: PluginPage[]; onCommunity(): void; onDisclaimer(): void }) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [index, setIndex] = useState(0)
  const dialog = useRef<HTMLDialogElement>(null)
  const input = useRef<HTMLInputElement>(null)
  const returnFocus = useRef<HTMLElement | null>(null)
  const restoreFocus = useRef(true)
  const id = useId()
  const commands = useMemo<Command[]>(() => [
    ...pageIds.map(page => ({ id: `page:${page}`, label: pageLabel(page, pluginPages), keywords: page, navigate: true, action: () => {
      const stage = Array.from(document.querySelectorAll<HTMLElement>('[data-page-stage]')).find(element => element.dataset.pageStage === page)
      host.navigate(page)
      if (stage && !stage.hidden) (stage.querySelector<HTMLElement>('h1') ?? stage).focus({ preventScroll: true })
    } })),
    { id: 'action:refresh', label: text('刷新数据', 'Refresh data'), keywords: 'reload refresh sync 刷新 同步', action: host.refresh },
    { id: 'action:community', label: t('community.join'), keywords: 'qq community 交流群 加群', action: onCommunity },
    { id: 'action:disclaimer', label: t('nav.disclaimer'), keywords: 'help disclaimer 帮助 声明', action: onDisclaimer },
  ], [pageIds, pluginPages, host, onCommunity, onDisclaimer])
  const results = useMemo(() => {
    const needle = normalize(query)
    // Otherwise the two Qs in “Quota center quota” win the fuzzy match.
    if (needle === 'qq') return commands.filter(command => command.id === 'action:community')
    return needle ? commands.filter(command => matches(normalize(`${command.label} ${command.keywords}`), needle)) : commands
  }, [commands, query])
  const noResults = results.length === 0
  const shown = noResults ? commands.filter(command => ['page:overview', 'page:models', 'page:settings'].includes(command.id)) : results
  const selected = shown[Math.min(index, Math.max(0, shown.length - 1))]
  const close = () => setOpen(false)
  const execute = (command?: Command) => {
    if (!command) return
    restoreFocus.current = !command.navigate
    close()
    window.setTimeout(() => {
      try { void Promise.resolve(command.action()).catch(reason => host.error(reason)) }
      catch (reason) { host.error(reason as Error) }
    }, 0)
  }
  useEffect(() => {
    const toggle = (event: globalThis.KeyboardEvent) => {
      if (!(event.ctrlKey || event.metaKey) || event.altKey || event.key.toLowerCase() !== 'k' || event.isComposing) return
      const modal = document.querySelector('dialog[open], [role="dialog"][aria-modal="true"]')
      if (modal && modal !== dialog.current) return
      event.preventDefault()
      setOpen(value => !value)
    }
    window.addEventListener('keydown', toggle)
    return () => window.removeEventListener('keydown', toggle)
  }, [])
  useEffect(() => {
    if (!open || !dialog.current) return
    returnFocus.current = document.activeElement instanceof HTMLElement ? document.activeElement : null
    restoreFocus.current = true
    setQuery('')
    setIndex(0)
    const element = dialog.current
    const body = document.body
    const overflow = body.style.overflow
    const padding = body.style.paddingRight
    const width = window.innerWidth - document.documentElement.clientWidth
    body.style.overflow = 'hidden'
    if (width > 0) body.style.paddingRight = `${parseFloat(getComputedStyle(body).paddingRight) + width}px`
    if (!element.open) element.showModal()
    input.current?.focus({ preventScroll: true })
    const navigated = () => { restoreFocus.current = false; setOpen(false) }
    window.addEventListener('ofm:before-navigate', navigated)
    return () => {
      element.close()
      window.removeEventListener('ofm:before-navigate', navigated)
      body.style.overflow = overflow
      body.style.paddingRight = padding
      if (restoreFocus.current && returnFocus.current?.isConnected && !returnFocus.current.closest('[hidden], [inert]')) returnFocus.current.focus({ preventScroll: true })
    }
  }, [open])
  useEffect(() => {
    if (!open) return
    dialog.current?.querySelector('[aria-selected="true"]')?.scrollIntoView({ block: 'nearest' })
  }, [open, index, query])
  const keydown = (event: KeyboardEvent<HTMLDialogElement>) => {
    if (event.nativeEvent.isComposing) return
    if (event.key === 'Escape') { event.preventDefault(); close(); return }
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      setIndex(current => (current + (event.key === 'ArrowDown' ? 1 : -1) + shown.length) % Math.max(1, shown.length))
    }
    if (event.key === 'Enter' && event.target === input.current) { event.preventDefault(); execute(selected) }
    if (event.key === 'Tab') {
      const targets = Array.from(dialog.current?.querySelectorAll<HTMLElement>('input, button:not([disabled]), [tabindex="0"]') ?? [])
      const first = targets[0], last = targets.at(-1)
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
    }
  }
  return <>
    <button type="button" className="command-trigger" aria-haspopup="dialog" aria-controls={id} onClick={() => setOpen(true)}><Search size={15} aria-hidden="true" /><span>{text('搜索页面与操作', 'Search pages and actions')}</span><kbd>⌘ / Ctrl K</kbd></button>
    <dialog ref={dialog} id={id} className="command-dialog" aria-modal="true" aria-labelledby={`${id}-title`} onCancel={event => { event.preventDefault(); close() }} onClose={() => { if (!dialog.current?.open) close() }} onKeyDown={keydown} onClick={event => { if (event.target === event.currentTarget) { const rect = event.currentTarget.getBoundingClientRect(); if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) close() } }}>
      <h2 id={`${id}-title`} className="runtime-sr-only">{text('命令面板', 'Command palette')}</h2>
      <div className="command-search"><Search size={18} aria-hidden="true" /><input ref={input} type="text" role="combobox" aria-label={text('搜索页面与操作', 'Search pages and actions')} aria-autocomplete="list" aria-expanded={open} aria-controls={`${id}-results`} aria-activedescendant={selected ? `${id}-${selected.id}` : undefined} value={query} placeholder={text('输入页面或操作名称…', 'Type a page or action…')} onChange={event => { setQuery(event.target.value); setIndex(0) }} /><button type="button" className="command-close" aria-label={t('action.close')} onClick={close}><X size={18} /></button></div>
      {noResults && <p className="command-empty" role="status">{text('没有匹配项，请检查拼写或缩短关键词。也可以选择下列常用页面。', 'No matches. Check the spelling or use fewer words, or choose a suggested page below.')}</p>}
      <div id={`${id}-results`} className="command-results" role="listbox" aria-label={noResults ? text('推荐页面', 'Suggested pages') : text('搜索结果', 'Search results')}>{shown.map((command, row) => <div key={command.id} id={`${id}-${command.id}`} role="option" aria-selected={selected?.id === command.id} className="command-option" onPointerMove={() => setIndex(row)} onPointerDown={event => event.preventDefault()} onClick={() => execute(command)} onPointerEnter={() => { if (command.navigate) preloadPage(command.keywords) }}>{command.label}<span aria-hidden="true">↵</span></div>)}</div>
      <div className="command-hint">{text('↑ ↓ 选择 · Enter 执行 · Escape 关闭', '↑ ↓ Select · Enter Run · Escape Close')}</div>
    </dialog>
  </>
}
