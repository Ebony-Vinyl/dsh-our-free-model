import { useEffect, useRef } from 'react'
import type { ReactNode } from 'react'
import { X } from '../system/icons'
import { Button } from './ui'
import { t } from '../i18n.mjs'

export function WorkbenchDialog({ title, onClose, busy, className, children }: {
  title: string; onClose(): void; busy?: boolean; className?: string; children: ReactNode
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  useEffect(() => {
    dialog.current?.showModal()
    return () => { dialog.current?.close() }
  }, [])
  return <dialog ref={dialog} className={`wb-dialog${className ? ` ${className}` : ''}`} aria-labelledby="wb-dialog-title"
    onCancel={event => { event.preventDefault(); if (!busy) onClose() }}
    onClick={event => { if (event.target === event.currentTarget && !busy) onClose() }}>
    <header><h2 id="wb-dialog-title">{title}</h2><Button variant="ghost" size="icon" title={t('action.close')} aria-label={t('action.close')} disabled={busy} onClick={onClose}><X size={18} /></Button></header>
    {children}
  </dialog>
}
