import { useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { DISCLAIMER, DISCLAIMER_VERSION } from '../../../../src/disclaimer.js'
import { DISCLAIMER_EN } from '../disclaimer-en.mjs'
import { management } from '../management'
import { t, getLocale } from '../i18n.mjs'
import '../disclaimer.css'
import { hapticFeedback, useModalDialog } from './interaction/hooks'

/**
 * The disclaimer, shown once on the first console visit and reopenable from the
 * sidebar afterwards.
 *
 * It is not a gate: acknowledging writes a settings key, and the model lanes
 * work whether or not it has been read. The copy itself lives in
 * `src/disclaimer.js` so the plugin's settings page says exactly the same thing.
 */
export function DisclaimerDialog({ open, onClose }: { open: boolean; onClose(): void }) {
  const copy = getLocale() === 'en' ? DISCLAIMER_EN : DISCLAIMER
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const pending = useRef(false)
  const dialog = useRef<HTMLDialogElement>(null)
  const dismiss = async () => {
    if (pending.current) return
    pending.current = true
    setBusy(true); setError('')
    try {
      await management('/disclaimer/ack', {})
      hapticFeedback()
      onClose()
    } catch (reason) {
      setError(reason instanceof Error ? reason.message : t('err.saveFailed'))
    } finally { pending.current = false; setBusy(false) }
  }
  useModalDialog(dialog, open, () => { if (!busy) void dismiss() })
  if (!open) return null
  return createPortal(
    <dialog ref={dialog} className="ofm-disclaimer-dialog" aria-labelledby="ofm-disclaimer-title"
      aria-modal="true" aria-busy={busy || undefined}
      onCancel={event => { event.preventDefault(); if (!busy) void dismiss() }}>
      <header>
        <span className="ofm-disclaimer-eyebrow">OUR FREE MODEL</span>
        <h2 id="ofm-disclaimer-title">{copy.title}</h2>
        <p>{copy.subtitle}</p>
      </header>
      <div className="ofm-disclaimer-body">
        <p className="ofm-disclaimer-intro">{copy.intro}</p>
        {copy.sections.map((section: { id: string; heading: string; body: string }) => (
          <section key={section.id}>
            <h3>{section.heading}</h3>
            <p>{section.body}</p>
          </section>
        ))}
      </div>
      <footer>
        <span className="ofm-disclaimer-version">{t.format('dsc.version', { n: DISCLAIMER_VERSION })}</span>
        {error && <span className="ofm-disclaimer-error" role="alert">{error}</span>}
        <button type="button" className="primary" disabled={busy} onClick={() => void dismiss()}>
          {busy ? t('dsc.saving') : copy.accept}
        </button>
      </footer>
    </dialog>,
    document.body,
  )
}
