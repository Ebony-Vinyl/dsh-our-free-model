import { useId, useRef } from 'react'
import type { ReactNode } from 'react'
import { X } from 'lucide-react'
import { Button } from './ui'
import { t } from '../i18n.mjs'
import { useModalDialog } from './interaction/hooks'

export function WorkbenchDialog({ title, onClose, busy, children }: {
  title: string; onClose(): void; busy?: boolean; children: ReactNode
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const titleId = `wb-dialog-title-${useId()}`
  useModalDialog(dialog, true, () => { if (!busy) onClose() })
  return <dialog ref={dialog} className="wb-dialog" aria-labelledby={titleId} aria-modal="true" aria-busy={busy || undefined}
    onCancel={event => { event.preventDefault(); if (!busy) onClose() }}
    onClick={event => { if (event.target === event.currentTarget && !busy) onClose() }}>
    <header><h2 id={titleId}>{title}</h2><Button variant="ghost" size="icon" title={t('action.close')} aria-label={t('action.close')} disabled={busy} onClick={onClose}><X size={18} /></Button></header>
    {children}
  </dialog>
}
