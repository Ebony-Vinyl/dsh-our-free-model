import * as React from 'react'
import { createPortal } from 'react-dom'
import { hapticFeedback, useLatest } from './hooks'
import { getLocale, t } from '../../i18n.mjs'
import './interaction.css'

export type ToastOptions = {
  message: React.ReactNode; duration?: number; tone?: 'neutral' | 'success' | 'error'
  undo?: () => void | Promise<void>; undoLabel?: string; dismissLabel?: string
}
type ToastEntry = ToastOptions & { id: number }
type ToastContextValue = { toast: (options: ToastOptions | string) => number; dismiss: (id: number) => void }
const ToastContext = React.createContext<ToastContextValue | null>(null)
let nextToastId = 0

export function ToastProvider({ children }: { children: React.ReactNode }) {
  const [items, setItems] = React.useState<ToastEntry[]>([])
  const [host, setHost] = React.useState<HTMLElement | null>(null)
  React.useEffect(() => { setHost(document.body) }, [])
  const dismiss = React.useCallback((id: number) => setItems(current => current.filter(item => item.id !== id)), [])
  const toast = React.useCallback((options: ToastOptions | string) => {
    const id = ++nextToastId
    const entry = { ...(typeof options === 'string' ? { message: options } : options), id }
    setItems(current => [...current, entry].slice(-3))
    return id
  }, [])
  const context = React.useMemo(() => ({ toast, dismiss }), [toast, dismiss])
  return <ToastContext.Provider value={context}>{children}{host && createPortal(
    <div className="ofm-toast-region" role="region" aria-label={getLocale() === 'en' ? 'Notifications' : '通知'}>
      {items.map(item => <Toast key={item.id} item={item} dismiss={() => dismiss(item.id)} />)}
    </div>, host)}</ToastContext.Provider>
}

function Toast({ item, dismiss }: { item: ToastEntry; dismiss: () => void }) {
  const [pending, setPending] = React.useState(false)
  const [undoError, setUndoError] = React.useState('')
  const undoing = React.useRef(false)
  const mounted = React.useRef(true)
  const latest = useLatest(dismiss)
  const remaining = React.useRef(Math.max(0, item.duration ?? 5000))
  const started = React.useRef(0)
  const timer = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const reasons = React.useRef(new Set<string>())
  const node = React.useRef<HTMLDivElement>(null)
  const pause = (reason: string) => {
    reasons.current.add(reason)
    if (!started.current) return
    remaining.current = Math.max(0, remaining.current - (performance.now() - started.current))
    started.current = 0; clearTimeout(timer.current)
  }
  const resume = (reason: string) => {
    reasons.current.delete(reason)
    if (reasons.current.size || started.current || item.duration === 0) return
    started.current = performance.now()
    timer.current = setTimeout(() => latest.current(), remaining.current)
  }
  React.useEffect(() => {
    mounted.current = true; resume('mount')
    const visibility = () => document.hidden ? pause('hidden') : resume('hidden')
    visibility(); document.addEventListener('visibilitychange', visibility)
    return () => { mounted.current = false; clearTimeout(timer.current); started.current = 0; document.removeEventListener('visibilitychange', visibility) }
  }, [])
  const undo = async () => {
    if (undoing.current || !item.undo) return
    undoing.current = true; setPending(true); setUndoError(''); pause('undo')
    try { await item.undo(); hapticFeedback(); if (mounted.current) latest.current() }
    catch (error) {
      if (mounted.current) { setUndoError(error instanceof Error ? error.message : t('err.saveFailed')); pause('error') }
    } finally {
      undoing.current = false
      if (mounted.current) { setPending(false); resume('undo') }
    }
  }
  const dismissAndRestore = () => {
    if (node.current?.contains(document.activeElement)) {
      const sibling = node.current.nextElementSibling ?? node.current.previousElementSibling
      sibling?.querySelector<HTMLButtonElement>('button')?.focus({ preventScroll: true })
    }
    dismiss()
  }
  return <div ref={node} className={`ofm-toast ofm-toast-${item.tone ?? 'neutral'}`}
    onPointerEnter={() => pause('hover')} onPointerLeave={() => resume('hover')}
    onFocusCapture={() => pause('focus')} onBlurCapture={event => { if (!event.currentTarget.contains(event.relatedTarget)) resume('focus') }}>
    <div className="ofm-toast-message" role={item.tone === 'error' ? 'alert' : 'status'} aria-atomic="true"
      aria-live={item.tone === 'error' ? 'assertive' : 'polite'}>{item.message}{undoError && <span role="alert">{undoError}</span>}</div>
    {item.undo && <button type="button" disabled={pending} onClick={() => void undo()}>{item.undoLabel ?? (getLocale() === 'en' ? 'Undo' : '撤销')}</button>}
    <button type="button" className="ofm-toast-dismiss" aria-label={item.dismissLabel ?? t('action.close')} onClick={dismissAndRestore}>×</button>
  </div>
}

export function useToast() {
  const context = React.useContext(ToastContext)
  if (!context) throw new Error('useToast requires ToastProvider')
  return context
}
